/**
 * Product page optimization: A/B tests of the App Store product page (the icon,
 * screenshots and app previews), shown to a share of visitors.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/experiments.ts, MIT; see NOTICE).
 *
 * How Apple models a test (API v2; the old v1 tests owned by a version are
 * deprecated and not used here):
 *
 *   app ─< appStoreVersionExperiments (one test: an app + a platform)
 *            ─< appStoreVersionExperimentTreatments (up to three alternatives)
 *                 ─< appStoreVersionExperimentTreatmentLocalizations (one per language)
 *                      ─< asset library placements (the treatment's screenshots and videos,
 *                         see asc_create_placement in src/tools/media.ts)
 *
 * Two things the API does NOT offer, so these tools say so instead of
 * pretending: stopping a running test (web-only), and test results (they are
 * in App Analytics, in the App Store Connect website).
 */

import { z } from 'zod';
import { seg, type AscClient } from '../apple/client.js';
import { AscError, InputError } from '../apple/errors.js';
import { attributesOf, compact, includedIndex, relatedId, relatedIds, resourceOf, resourcesOf, type JsonApiResource, type Rec } from '../apple/jsonapi.js';
import { bullets, display, fmtDate, table } from '../utils/format.js';
import {
  appIdSchema,
  confirmShape,
  defineTool,
  DESTRUCTIVE,
  formatResult,
  idSchema,
  jsonApiBody,
  limitSchema,
  listResult,
  localeSchema,
  pageTokenSchema,
  platformSchema,
  previewResult,
  READ_ONLY,
  rel,
  requireSomething,
  resolveApp,
  responseFormatSchema,
  WRITE,
  writeResult,
} from './shared.js';

const EXPERIMENT_STATES = [
  'PREPARE_FOR_SUBMISSION',
  'READY_FOR_REVIEW',
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'ACCEPTED',
  'APPROVED',
  'REJECTED',
  'COMPLETED',
  'STOPPED',
] as const;

/** States in which the test sits on a review submission with Apple. */
const IN_REVIEW_STATES = new Set(['READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW']);

/** The version states Apple says a treatment can be applied to. */
const PROMOTABLE_VERSION_STATES = new Set(['READY_FOR_DISTRIBUTION', 'PREPARE_FOR_SUBMISSION']);

const MAX_TREATMENTS = 3;

const EXPERIMENTS = '/v2/appStoreVersionExperiments';
const TREATMENTS = '/v1/appStoreVersionExperimentTreatments';
const TREATMENT_LOCALIZATIONS = '/v1/appStoreVersionExperimentTreatmentLocalizations';

const optString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

// ---- Parameter factories (a new zod instance per use) -------------------------------

const experimentIdSchema = () => idSchema('Product page optimization test ID, from asc_list_experiments');
const treatmentIdSchema = () => idSchema('Treatment ID, from asc_get_experiment');
const trafficProportionSchema = () =>
  z
    .number()
    .int()
    .min(1)
    .max(100)
    .describe('Percent of the page\'s visitors shown a treatment instead of the original, split evenly between the treatments (30 with three treatments shows each to 10%)');

// =============================================================================
// Reading
// =============================================================================

interface TreatmentSummary {
  id: string;
  name?: string;
  appIconName?: string;
  /** When this treatment was applied to the product page, if it was. */
  promotedDate?: string;
  /** Language → treatment localization ID (what asc_create_placement takes as localization_id). */
  localizations?: Record<string, string>;
}

function summarizeTreatment(resource: JsonApiResource, localizations?: Map<string, JsonApiResource>): TreatmentSummary {
  const a = attributesOf(resource);
  const summary: TreatmentSummary = {
    id: resource.id,
    ...compact({ name: optString(a.name), appIconName: optString(a.appIconName), promotedDate: optString(a.promotedDate) }),
  };
  if (!localizations) return summary;
  const byLocale: Record<string, string> = {};
  for (const id of relatedIds(resource, 'appStoreVersionExperimentTreatmentLocalizations')) {
    const locale = optString(attributesOf(localizations.get(id)).locale);
    if (locale) byLocale[locale] = id;
  }
  return { ...summary, localizations: byLocale };
}

function summarizeExperiment(resource: JsonApiResource | undefined, versions: Map<string, JsonApiResource>, treatments?: TreatmentSummary[]): Rec {
  if (!resource) return {};
  const a = attributesOf(resource);
  const controlVersionId = relatedId(resource, 'latestControlVersion');
  const control = controlVersionId ? versions.get(controlVersionId) : undefined;
  return {
    id: resource.id,
    ...compact({
      name: a.name,
      platform: a.platform,
      state: a.state,
      trafficProportion: a.trafficProportion,
      reviewRequired: a.reviewRequired,
      startDate: a.startDate ?? undefined,
      endDate: a.endDate ?? undefined,
      controlVersionId,
      controlVersionString: control ? attributesOf(control).versionString : undefined,
    }),
    ...(treatments ? { treatments } : {}),
  };
}

/** One test with every treatment and, per treatment, its localization IDs by language. */
async function readExperiment(client: AscClient, experimentId: string): Promise<Rec> {
  const experiment = await client.get(`${EXPERIMENTS}/${seg(experimentId)}`, {
    include: 'latestControlVersion',
    'fields[appStoreVersions]': 'versionString,appVersionState,platform',
  });
  const treatments = await client.get(`${EXPERIMENTS}/${seg(experimentId)}/appStoreVersionExperimentTreatments`, {
    include: 'appStoreVersionExperimentTreatmentLocalizations',
    'limit[appStoreVersionExperimentTreatmentLocalizations]': 50,
    limit: 10,
  });
  const localizations = includedIndex(treatments, 'appStoreVersionExperimentTreatmentLocalizations');
  return summarizeExperiment(
    resourceOf(experiment),
    includedIndex(experiment, 'appStoreVersions'),
    resourcesOf(treatments).map(t => summarizeTreatment(t, localizations)),
  );
}

/** Whether customers are seeing the test right now, as far as its dates say. */
function isRunning(attrs: Rec): boolean {
  return typeof attrs.startDate === 'string' && typeof attrs.endDate !== 'string' && attrs.state !== 'COMPLETED' && attrs.state !== 'STOPPED';
}

/** The treatments table shown by the get and create tools. */
function treatmentsTable(treatments: TreatmentSummary[]): string {
  return table(
    ['Treatment', 'Treatment ID', 'Icon', 'Applied on', 'Languages (localization IDs)'],
    treatments.map(t => [
      t.name,
      t.id,
      t.appIconName ?? 'same as the original',
      fmtDate(t.promotedDate),
      Object.entries(t.localizations ?? {})
        .map(([locale, id]) => `${locale}: ${id}`)
        .join(', '),
    ]),
  );
}

// =============================================================================
// Creating
// =============================================================================

/** The languages of the live version a test runs against (what the web UI defaults to). */
async function controlLocales(client: AscClient, experimentId: string): Promise<string[]> {
  const experiment = await client.get(`${EXPERIMENTS}/${seg(experimentId)}`, { include: 'latestControlVersion' });
  const versionId = relatedId(resourceOf(experiment), 'latestControlVersion');
  if (!versionId) {
    throw new InputError(
      'Apple gave the new test no live version to run against, so there are no languages to default to. The app needs a ' +
        'version live on the App Store on this platform; or pass locales explicitly.',
    );
  }
  const localizations = await client.get(`/v1/appStoreVersions/${seg(versionId)}/appStoreVersionLocalizations`, {
    'fields[appStoreVersionLocalizations]': 'locale',
    limit: 50,
  });
  return resourcesOf(localizations)
    .map(l => optString(attributesOf(l).locale))
    .filter((l): l is string => l !== undefined);
}

/**
 * The treatment's localizations, created where missing. Read first: it isn't
 * documented whether Apple seeds a new treatment with localizations, and a
 * duplicate language would be refused.
 */
async function ensureLocalizations(client: AscClient, treatmentId: string, locales: string[]): Promise<Record<string, string>> {
  const existing = await client.get(`${TREATMENTS}/${seg(treatmentId)}/appStoreVersionExperimentTreatmentLocalizations`, { limit: 50 });
  const byLocale: Record<string, string> = {};
  for (const loc of resourcesOf(existing)) {
    const locale = optString(attributesOf(loc).locale);
    if (locale) byLocale[locale] = loc.id;
  }
  for (const locale of locales) {
    if (byLocale[locale]) continue;
    const created = await client.request('POST', TREATMENT_LOCALIZATIONS, {
      body: jsonApiBody('appStoreVersionExperimentTreatmentLocalizations', {
        attributes: { locale },
        relationships: { appStoreVersionExperimentTreatment: rel('appStoreVersionExperimentTreatments', treatmentId) },
      }),
    });
    const id = resourceOf(created)?.id;
    if (!id) throw new AscError('upstream', `Apple created the ${locale} localization of treatment ${treatmentId} but returned no ID.`);
    byLocale[locale] = id;
  }
  return byLocale;
}

// =============================================================================
// Tools
// =============================================================================

export const listExperiments = defineTool({
  name: 'asc_list_experiments',
  title: 'List product page tests',
  group: 'experiments',
  description:
    'List an app\'s product page optimization (A/B) tests: name, platform, state, share of traffic, start and end ' +
    'dates, the live version each runs against, and its treatments (with the date one was applied to the page, if ' +
    'any). asc_get_experiment gives the treatment localization IDs. Test results are not in Apple\'s API: they are in ' +
    'App Analytics in App Store Connect.',
  inputSchema: {
    app_id: appIdSchema(),
    platform: platformSchema().optional().describe("Only tests on this platform: 'IOS', 'MAC_OS', 'TV_OS' or 'VISION_OS' (filtered after reading)"),
    state: z.enum(EXPERIMENT_STATES).optional().describe('Only tests in this state, e.g. PREPARE_FOR_SUBMISSION, APPROVED or COMPLETED'),
    limit: limitSchema(50, 200, 'tests'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const page = await ctx.getClient().page(
      `/v1/apps/${seg(appId)}/appStoreVersionExperimentsV2`,
      compact({
        'filter[state]': args.state,
        include: 'appStoreVersionExperimentTreatments,latestControlVersion',
        'fields[appStoreVersions]': 'versionString,appVersionState,platform',
        'limit[appStoreVersionExperimentTreatments]': 10,
      }),
      { limit: args.limit, cursor: args.page_token },
    );
    const treatments = includedIndex(page.doc, 'appStoreVersionExperimentTreatments');
    const versions = includedIndex(page.doc, 'appStoreVersions');
    const rows = page.items
      // Apple's endpoint has no platform filter, so it is applied here, after the read.
      .filter(item => !args.platform || attributesOf(item).platform === args.platform)
      .map(item =>
        summarizeExperiment(
          item,
          versions,
          relatedIds(item, 'appStoreVersionExperimentTreatments').map(id => summarizeTreatment(treatments.get(id) ?? { type: 'appStoreVersionExperimentTreatments', id })),
        ),
      );
    return listResult(args.response_format, {
      title: `Product page tests of app ${appId}`,
      page,
      what: 'tests',
      key: 'experiments',
      rows,
      columns: [
        ['Name', row => row.name],
        ['Platform', row => row.platform],
        ['State', row => row.state],
        ['Traffic', row => (typeof row.trafficProportion === 'number' ? `${row.trafficProportion}%` : '')],
        ['Started', row => fmtDate(row.startDate)],
        ['Ended', row => fmtDate(row.endDate)],
        ['Runs against version', row => row.controlVersionString ?? row.controlVersionId],
        ['Treatments', row => (Array.isArray(row.treatments) ? (row.treatments as TreatmentSummary[]).map(t => t.name ?? t.id).join(', ') : '')],
        ['Test ID', row => row.id],
      ],
      notes: args.platform ? ['Apple can\'t filter tests by platform, so this page was filtered after reading (limit counts every platform).'] : [],
      empty: 'No product page tests found. asc_create_experiment creates one.',
    });
  },
});

export const getExperiment = defineTool({
  name: 'asc_get_experiment',
  title: 'Get a product page test',
  group: 'experiments',
  description:
    'Get one product page optimization test with every treatment and, per treatment, its localization ID for each ' +
    'language. Those IDs are what asc_create_placement and asc_list_placements take (surface ' +
    'appStoreVersionExperimentTreatmentLocalization) to put screenshots and videos on a treatment, or to see what it ' +
    'shows. Results are not in the API: see App Analytics in App Store Connect.',
  inputSchema: {
    experiment_id: experimentIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const experiment = await readExperiment(ctx.getClient(), args.experiment_id);
    const treatments = (experiment.treatments as TreatmentSummary[] | undefined) ?? [];
    return formatResult(
      args.response_format,
      () =>
        [
          `### Product page test ${display(experiment.name ?? args.experiment_id)}`,
          '',
          bullets([
            ['ID', experiment.id],
            ['Platform', experiment.platform],
            ['State', experiment.state],
            ['Traffic', typeof experiment.trafficProportion === 'number' ? `${experiment.trafficProportion}% of visitors` : undefined],
            ['Started', fmtDate(experiment.startDate)],
            ['Ended', fmtDate(experiment.endDate)],
            ['Runs against version', experiment.controlVersionString ?? experiment.controlVersionId],
          ]),
          '',
          `#### Treatments (${treatments.length})`,
          '',
          treatments.length ? treatmentsTable(treatments) : 'No treatments yet.',
          '',
          '_Results are not available through Apple\'s API: they are in App Analytics in App Store Connect._',
        ].join('\n'),
      () => experiment,
    );
  },
});

export const createExperiment = defineTool({
  name: 'asc_create_experiment',
  title: 'Create a product page test',
  group: 'experiments',
  description:
    'Create a product page optimization test with up to three treatments, each with a localization per language, and ' +
    'return the treatment localization IDs for asc_create_placement. Tests run against the live version (no new build ' +
    'for screenshots); languages default to that version\'s. If a step fails, the draft test is deleted again. Not ' +
    'started or submitted: add media, send it with asc_submit_items_for_review, then start it with asc_update_experiment.',
  inputSchema: {
    app_id: appIdSchema(),
    platform: platformSchema().default('IOS').describe("Platform of the test: 'IOS' (default; covers iPhone and iPad)"),
    name: z.string().trim().min(1).max(100).describe('Reference name of the test, shown in App Store Connect and App Analytics'),
    traffic_proportion: trafficProportionSchema(),
    treatments: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(100).describe("Treatment name, e.g. 'Dark background'"),
          app_icon_name: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe('Name of an alternate app icon that is in the live build, to test a different icon. Leave out to keep the icon.'),
        }),
      )
      .min(1)
      .max(MAX_TREATMENTS)
      .describe('One to three treatments, each shown instead of the original page'),
    locales: z
      .array(localeSchema("A language code, e.g. 'en-US'"))
      .min(1)
      .max(50)
      .optional()
      .describe("Languages to test, e.g. ['en-US', 'ms']. Defaults to every language of the live version. Visitors in other languages are not in the test."),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const appId = await resolveApp(ctx, args.app_id);
    const created = await client.request('POST', EXPERIMENTS, {
      body: jsonApiBody('appStoreVersionExperiments', {
        attributes: { name: args.name, platform: args.platform, trafficProportion: args.traffic_proportion },
        relationships: { app: rel('apps', appId) },
      }),
    });
    const experiment = resourceOf(created);
    if (!experiment) throw new AscError('upstream', 'Apple created the test but returned no ID. Check asc_list_experiments before trying again.');

    // Everything after this builds on a draft nobody has seen, so a failure deletes the draft
    // (Apple allows deleting a test until it starts) instead of leaving half a test behind.
    const treatments: TreatmentSummary[] = [];
    try {
      const locales = args.locales ?? (await controlLocales(client, experiment.id));
      for (const treatment of args.treatments) {
        const res = resourceOf(
          await client.request('POST', TREATMENTS, {
            body: jsonApiBody('appStoreVersionExperimentTreatments', {
              attributes: { name: treatment.name, appIconName: treatment.app_icon_name },
              relationships: { appStoreVersionExperimentV2: rel('appStoreVersionExperiments', experiment.id) },
            }),
          }),
        );
        if (!res) throw new AscError('upstream', `Apple created treatment "${treatment.name}" but returned no ID.`);
        treatments.push({ ...summarizeTreatment(res), localizations: await ensureLocalizations(client, res.id, locales) });
      }
    } catch (error) {
      const rolledBack = await client
        .request('DELETE', `${EXPERIMENTS}/${seg(experiment.id)}`)
        .then(() => true)
        .catch(() => false);
      const reason = error instanceof Error ? error.message : String(error);
      throw new AscError(
        error instanceof AscError ? error.kind : 'invalid_request',
        `Setting up the test's treatments failed: ${reason} ` +
          (rolledBack
            ? `The draft test ${experiment.id} was deleted again, so nothing is left behind.`
            : `Deleting the draft test ${experiment.id} failed too: delete it with asc_delete_experiment before trying again.`),
      );
    }

    const summary = summarizeExperiment(experiment, new Map(), treatments);
    return writeResult(
      [
        `✅ Created product page test "${args.name}" (ID ${experiment.id}) with ${treatments.length} treatment${treatments.length === 1 ? '' : 's'}. It is a draft: nothing is shown to customers yet.`,
        '',
        treatmentsTable(treatments),
        '',
        'Next: place each treatment\'s screenshots and videos with asc_create_placement (surface ' +
          'appStoreVersionExperimentTreatmentLocalization, localization_id from the table). A treatment without media for ' +
          'a device size shows the original page\'s. Then send the test to App Review with asc_submit_items_for_review and ' +
          'start it with asc_update_experiment (start: true) once Apple has accepted it.',
      ].join('\n'),
      summary,
    );
  },
});

export const updateExperiment = defineTool({
  name: 'asc_update_experiment',
  title: 'Rename, re-weight or start a product page test',
  group: 'experiments',
  description:
    'Rename a product page test, change its share of traffic, or start it (start: true). Start it once its treatments\' ' +
    'media are approved (send them with asc_submit_items_for_review). Starting shows the treatments to customers, ' +
    'can\'t be undone, and the test runs up to 90 days. Stopping a test is not in Apple\'s API: it is web-only, and a ' +
    'stopped test can\'t restart. Previews unless confirm is true.',
  inputSchema: {
    experiment_id: experimentIdSchema(),
    name: z.string().trim().min(1).max(100).optional().describe('New reference name'),
    traffic_proportion: trafficProportionSchema().optional().describe('New percent of visitors shown a treatment (1 to 100), split evenly between the treatments'),
    start: z.boolean().default(false).describe("true starts the test: customers start seeing the treatments. It can't be undone."),
    ...confirmShape('change the test (and start it, if start is true)'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const attributes = { name: args.name, trafficProportion: args.traffic_proportion, started: args.start ? true : undefined };
    requireSomething(attributes, 'name, traffic_proportion or start: true');
    const client = ctx.getClient();
    const path = `${EXPERIMENTS}/${seg(args.experiment_id)}`;

    if (!args.confirm) {
      const current = attributesOf(resourceOf(await client.get(path)));
      const changes: unknown[][] = [];
      if (args.name !== undefined) changes.push(['Name', current.name, args.name]);
      if (args.traffic_proportion !== undefined) changes.push(['Traffic', `${display(current.trafficProportion)}%`, `${args.traffic_proportion}%`]);
      if (args.start) changes.push(['Running', current.startDate ? `started ${fmtDate(current.startDate)}` : 'not started', 'started now']);
      return previewResult(`Change product page test ${display(current.name ?? args.experiment_id)} (${display(current.state)})`, [
        table(['Setting', 'Now', 'After'], changes),
        ...(args.start
          ? ['', '⚠️ Starting shows the treatments to customers and can\'t be undone. The test runs up to 90 days; stopping it is only possible in App Store Connect on the web.']
          : []),
      ]);
    }

    const doc = await client.request('PATCH', path, { body: jsonApiBody('appStoreVersionExperiments', { id: args.experiment_id, attributes }) });
    const summary = summarizeExperiment(resourceOf(doc), new Map());
    return writeResult(`✅ Updated product page test ${display(summary.name ?? args.experiment_id)}${args.start ? ': it has started.' : '.'}`, summary);
  },
});

export const deleteExperiment = defineTool({
  name: 'asc_delete_experiment',
  title: 'Delete a product page test',
  group: 'experiments',
  description:
    'Delete a product page test that has not started, with its treatments. Apple only deletes a test before it starts, ' +
    'so a started test is refused (stopping one is web-only). A test that is in review is refused too: withdraw its ' +
    'review submission first (asc_cancel_review_submission). Can\'t be undone. Previews unless confirm is true.',
  inputSchema: {
    experiment_id: experimentIdSchema(),
    ...confirmShape('delete the test and its treatments'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const path = `${EXPERIMENTS}/${seg(args.experiment_id)}`;
    const attrs = attributesOf(resourceOf(await client.get(path)));
    const state = optString(attrs.state);
    if (typeof attrs.startDate === 'string') {
      throw new InputError(
        `Test ${args.experiment_id} started on ${fmtDate(attrs.startDate)}, and Apple only deletes a test before it starts.` +
          (isRunning(attrs) ? ' Stopping a running test is only possible in App Store Connect on the web (Product Page Optimization → the test → Stop Test).' : ''),
      );
    }
    if (state && IN_REVIEW_STATES.has(state)) {
      throw new InputError(`Test ${args.experiment_id} is ${state}, so it is on a review submission. Withdraw that with asc_cancel_review_submission first, then delete the test.`);
    }
    if (!args.confirm) {
      return previewResult(`Delete product page test ${display(attrs.name ?? args.experiment_id)}`, [
        bullets([
          ['State', state],
          ['Platform', attrs.platform],
        ]),
        '',
        'The test and its treatments (with their placements) would be deleted. This can\'t be undone.',
      ]);
    }
    await client.request('DELETE', path);
    return writeResult(`✅ Deleted product page test ${display(attrs.name ?? args.experiment_id)}.`);
  },
});

export const applyTreatment = defineTool({
  name: 'asc_apply_treatment',
  title: 'Apply a winning treatment to the product page',
  group: 'experiments',
  description:
    'Apply a test treatment\'s screenshots and app previews to a version\'s product page (never its icon). It can\'t be ' +
    'undone, only one treatment per test can be applied, and applying one while the test runs stops the test for ' +
    'good. The version must be live (READY_FOR_DISTRIBUTION) or being prepared, on the test\'s platform. Those rules ' +
    'are checked first. One version per call. Previews unless confirm is true.',
  inputSchema: {
    treatment_id: treatmentIdSchema(),
    version_id: idSchema('The App Store version whose product page takes the treatment: the live one or one being prepared (asc_list_versions)'),
    ...confirmShape('apply the treatment to the product page'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const treatment = resourceOf(await client.get(`${TREATMENTS}/${seg(args.treatment_id)}`, { include: 'appStoreVersionExperimentV2' }));
    const experimentId = relatedId(treatment, 'appStoreVersionExperimentV2');
    if (!experimentId) {
      throw new InputError(`Treatment ${args.treatment_id} belongs to no current (v2) test; it may be from an old v1 test, which this server doesn't handle. Apply it in App Store Connect on the web.`);
    }
    const experimentAttrs = attributesOf(resourceOf(await client.get(`${EXPERIMENTS}/${seg(experimentId)}`)));
    const siblings = resourcesOf(await client.get(`${EXPERIMENTS}/${seg(experimentId)}/appStoreVersionExperimentTreatments`, { limit: 10 }));
    const applied = siblings.find(t => typeof attributesOf(t).promotedDate === 'string');
    const version = attributesOf(resourceOf(await client.get(`/v1/appStoreVersions/${seg(args.version_id)}`, { 'fields[appStoreVersions]': 'versionString,appVersionState,platform' })));

    const problems = [
      applied ? `treatment ${applied.id} of this test was already applied on ${fmtDate(attributesOf(applied).promotedDate)}, and Apple allows one per test` : undefined,
      !PROMOTABLE_VERSION_STATES.has(String(version.appVersionState))
        ? `version ${display(version.versionString)} is ${display(version.appVersionState)}; a treatment can only be applied to a version that is READY_FOR_DISTRIBUTION (live) or PREPARE_FOR_SUBMISSION`
        : undefined,
      version.platform !== undefined && experimentAttrs.platform !== undefined && version.platform !== experimentAttrs.platform
        ? `the version is ${display(version.platform)} and the test is ${display(experimentAttrs.platform)}`
        : undefined,
    ].filter((p): p is string => p !== undefined);
    if (problems.length) throw new InputError(`This treatment can't be applied: ${problems.join('; ')}. Nothing was changed.`);

    const running = isRunning(experimentAttrs);
    const summary = {
      treatment_id: args.treatment_id,
      treatment_name: attributesOf(treatment).name,
      experiment_id: experimentId,
      version_id: args.version_id,
      version: version.versionString,
      stops_running_test: running,
    };

    if (!args.confirm) {
      return previewResult(`Apply treatment ${display(summary.treatment_name ?? args.treatment_id)} to version ${display(version.versionString)}`, [
        bullets([
          ['Test', `${display(experimentAttrs.name ?? experimentId)} (${display(experimentAttrs.state)})`],
          ['Version state', version.appVersionState],
          ['Stops the running test', running ? 'yes, for good' : 'no (the test is not running)'],
        ]),
        '',
        'The checks passed. Applying copies the treatment\'s screenshots and app previews (not its icon) onto this version\'s product page. It can\'t be undone.',
      ]);
    }

    await client.request('POST', '/v1/appStoreVersionPromotions', {
      body: jsonApiBody('appStoreVersionPromotions', {
        relationships: {
          appStoreVersion: rel('appStoreVersions', args.version_id),
          appStoreVersionExperimentTreatment: rel('appStoreVersionExperimentTreatments', args.treatment_id),
        },
      }),
    });
    return writeResult(
      `✅ Applied treatment ${display(summary.treatment_name ?? args.treatment_id)} to version ${display(version.versionString)}: its screenshots and previews are now that version's (the icon was not applied).` +
        (running ? ' The test was running and is now stopped.' : '') +
        ' asc_list_placements on the version\'s languages shows the result.',
      { ...summary, applied: true },
    );
  },
});

export const experimentTools = [listExperiments, getExperiment, createExperiment, updateExperiment, deleteExperiment, applyTreatment];
