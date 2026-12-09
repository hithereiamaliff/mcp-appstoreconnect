/**
 * App information: the parts of the store listing that belong to the app
 * rather than to one version: the name, subtitle and privacy policy per
 * language, the categories, and the age rating questionnaire.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/appinfos.ts and
 * src/tools/categories.ts, MIT; see NOTICE).
 *
 * How Apple models it: each app has "app info" records. Usually there are two:
 * the live one (what the App Store shows) and, while a new version is being
 * prepared, an editable one where changes wait until that version is released.
 * Tools that need an app info take app_info_id, or pick the editable one of the
 * app when it is left out.
 */

import { z } from 'zod';
import { seg } from '../apple/client.js';
import { AscError, InputError } from '../apple/errors.js';
import { attributesOf, compact, flatten, relatedId, relatedIds, resourceOf, resourcesOf, type JsonApiResource } from '../apple/jsonapi.js';
import { bullets, display } from '../utils/format.js';
import {
  appIdSchema,
  defineTool,
  formatResult,
  idSchema,
  jsonApiBody,
  limitSchema,
  listResult,
  listText,
  pageTokenSchema,
  platformSchema,
  READ_ONLY,
  requireSomething,
  resolveApp,
  resourceResult,
  responseFormatSchema,
  UPDATE,
  writeResult,
  type ToolContext,
} from './shared.js';

// =============================================================================
// Which app info?
// =============================================================================

/** App info states that mean "this is what the store shows" (changes go to the other, editable record). */
const LIVE_INFO_STATES = new Set(['READY_FOR_DISTRIBUTION', 'READY_FOR_SALE', 'REPLACED_WITH_NEW_INFO', 'REPLACED_WITH_NEW_VERSION']);

/** Apple renamed appStoreState to state; read whichever is there. */
const infoState = (info: JsonApiResource | undefined) => String(attributesOf(info).state ?? attributesOf(info).appStoreState ?? '');

export interface ResolvedAppInfo {
  id: string;
  /** The record's state, when it was looked up (not when app_info_id was given). */
  state?: string;
  /** False when the app has no record being edited, so the live one was used. */
  editable: boolean;
}

export const appInfoIdSchema = () =>
  idSchema(
    'App info ID (asc_list_app_infos). Leave out to use the app info being edited for the next version (or the live one ' +
      'when nothing is being edited).',
  ).optional();

/**
 * The app info to work on: the given app_info_id, or else the app's editable
 * record (the one not yet live), or else the live record.
 */
export async function resolveAppInfo(ctx: ToolContext, appInfoId: string | undefined, appIdInput: string | undefined): Promise<ResolvedAppInfo> {
  if (appInfoId) return { id: appInfoId, editable: true };
  const appId = await resolveApp(ctx, appIdInput);
  const infos = resourcesOf(await ctx.getClient().get(`/v1/apps/${seg(appId)}/appInfos`, { limit: 20 }));
  if (!infos.length) throw new InputError(`App ${appId} has no app info records yet.`);
  const editable = infos.find(info => !LIVE_INFO_STATES.has(infoState(info)));
  const pick = editable ?? infos[0];
  return { id: pick.id, state: infoState(pick) || undefined, editable: Boolean(editable) };
}

/**
 * Run a change on an app info that was picked automatically. When the app has
 * no record being edited, Apple usually refuses changes; say why and what to do.
 */
async function onAppInfo<T>(info: ResolvedAppInfo, change: () => Promise<T>): Promise<T> {
  try {
    return await change();
  } catch (error) {
    if (!info.editable && error instanceof AscError && (error.kind === 'conflict' || error.kind === 'invalid_request')) {
      throw new AscError(
        error.kind,
        `${error.message} This app has no version in preparation, and Apple usually accepts changes to app information ` +
          'only together with one: start a version with asc_create_version, then try again.',
        error.status,
        error.appleErrors,
      );
    }
    throw error;
  }
}

/** "a_b_c" → "aBC": tool parameters are snake_case, Apple's attributes camelCase. */
const snakeToCamel = (name: string) => name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

// =============================================================================
// App info records and their text per language
// =============================================================================

export const listAppInfos = defineTool({
  name: 'asc_list_app_infos',
  title: 'List app info records',
  group: 'appinfo',
  description:
    "List an app's app info records, which hold what doesn't change per version: categories, age rating, and (per " +
    'language, see asc_list_app_info_localizations) name, subtitle and privacy policy. There is usually a live record ' +
    'and, while a new version is prepared, an editable one: changes go to the editable one and appear when that ' +
    'version is released. Shows each record\'s state, age rating, categories and app_info_id.',
  inputSchema: {
    app_id: appIdSchema(),
    limit: limitSchema(20, 200, 'app info records'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const appId = await resolveApp(ctx, args.app_id);
    const page = await ctx
      .getClient()
      .page(`/v1/apps/${seg(appId)}/appInfos`, { include: 'primaryCategory,secondaryCategory' }, { limit: args.limit, cursor: args.page_token });
    const rows = page.items.map(info => ({
      ...flatten(info),
      editable: !LIVE_INFO_STATES.has(infoState(info)),
      primaryCategory: relatedId(info, 'primaryCategory') ?? null,
      secondaryCategory: relatedId(info, 'secondaryCategory') ?? null,
    }));
    return listResult(args.response_format, {
      title: `App info records of app ${appId}`,
      page,
      what: 'app info records',
      key: 'app_infos',
      rows,
      columns: [
        ['State', row => row.state ?? row.appStoreState],
        ['Editable', row => row.editable],
        ['Age rating', row => row.appStoreAgeRating],
        ['Primary category', row => row.primaryCategory],
        ['Secondary category', row => row.secondaryCategory],
        ['App info ID (app_info_id)', row => row.id],
      ],
      notes: ['Changes go to the editable record and reach the store with the next version. With no editable record, start a version first (asc_create_version).'],
    });
  },
});

export const listAppInfoLocalizations = defineTool({
  name: 'asc_list_app_info_localizations',
  title: 'List app names and subtitles per language',
  group: 'appinfo',
  description:
    "List the app's name, subtitle and privacy policy URL in each language, with the localization IDs that " +
    'asc_update_app_info_localization takes. These are per app, not per version (the description, keywords and ' +
    '"What\'s New" are per version: see the version localization tools). Uses the app info being edited unless ' +
    'app_info_id names another.',
  inputSchema: {
    app_id: appIdSchema(),
    app_info_id: appInfoIdSchema(),
    limit: limitSchema(50, 200, 'languages'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const info = await resolveAppInfo(ctx, args.app_info_id, args.app_id);
    const page = await ctx.getClient().page(`/v1/appInfos/${seg(info.id)}/appInfoLocalizations`, {}, { limit: args.limit, cursor: args.page_token });
    return listResult(args.response_format, {
      title: `Names and subtitles (app info ${info.id}${info.state ? `, ${info.state}` : ''})`,
      page,
      what: 'localizations',
      columns: [
        ['Language', row => row.locale],
        ['Name', row => row.name],
        ['Subtitle', row => row.subtitle],
        ['Privacy policy URL', row => row.privacyPolicyUrl],
        ['Localization ID', row => row.id],
      ],
      extraJson: { app_info_id: info.id, ...(info.state ? { app_info_state: info.state } : {}) },
    });
  },
});

export const getAppInfoLocalization = defineTool({
  name: 'asc_get_app_info_localization',
  title: 'Get an app name and subtitle for one language',
  group: 'appinfo',
  description:
    "Get one language's app name, subtitle, privacy policy URL, privacy choices URL and (Apple TV only) privacy policy " +
    'text, by the localization ID from asc_list_app_info_localizations. This is not a version localization ID.',
  inputSchema: {
    localization_id: idSchema('App info localization ID (asc_list_app_info_localizations)'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const row = flatten(resourceOf(await ctx.getClient().get(`/v1/appInfoLocalizations/${seg(args.localization_id)}`)));
    return resourceResult(args.response_format, `App info localization ${String(row.locale ?? args.localization_id)}`, row, {
      first: ['locale', 'name', 'subtitle', 'privacyPolicyUrl', 'privacyChoicesUrl', 'privacyPolicyText'],
    });
  },
});

export const updateAppInfoLocalization = defineTool({
  name: 'asc_update_app_info_localization',
  title: 'Update an app name or subtitle',
  group: 'appinfo',
  description:
    "Change one language's app name (30 characters), subtitle (30 characters, weighs heavily in App Store search), " +
    'privacy policy URL or privacy choices URL. Only the fields you pass change. The change goes live with the next ' +
    'version, and Apple refuses a name change while that version is in review.',
  inputSchema: {
    localization_id: idSchema('App info localization ID (asc_list_app_info_localizations)'),
    name: z.string().trim().min(2).max(30).optional().describe('App name shown on the App Store (2 to 30 characters)'),
    subtitle: z.string().trim().max(30).optional().describe('Subtitle shown under the name (at most 30 characters)'),
    privacy_policy_url: z.string().trim().url().max(2048).optional().describe('URL of the privacy policy (stored by Apple; this server never opens it)'),
    privacy_choices_url: z
      .string()
      .trim()
      .url()
      .max(2048)
      .optional()
      .describe('URL where people manage their privacy choices (stored by Apple; this server never opens it)'),
    privacy_policy_text: z.string().max(4000).optional().describe('Privacy policy text, for Apple TV apps only'),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const attributes = {
      name: args.name,
      subtitle: args.subtitle,
      privacyPolicyUrl: args.privacy_policy_url,
      privacyChoicesUrl: args.privacy_choices_url,
      privacyPolicyText: args.privacy_policy_text,
    };
    requireSomething(attributes, 'name, subtitle, privacy_policy_url, privacy_choices_url or privacy_policy_text');
    const doc = await ctx.getClient().request('PATCH', `/v1/appInfoLocalizations/${seg(args.localization_id)}`, {
      body: jsonApiBody('appInfoLocalizations', { id: args.localization_id, attributes }),
    });
    const locale = attributesOf(resourceOf(doc)).locale;
    return writeResult(
      `✅ Updated app info localization ${args.localization_id}${typeof locale === 'string' ? ` (${locale})` : ''}. The change goes live with the next version.`,
      { id: args.localization_id, ...compact(attributes) },
    );
  },
});

// =============================================================================
// Categories
// =============================================================================

const categoryIdSchema = (description: string) =>
  z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9_]+$/, "Use a category ID such as 'PRODUCTIVITY' or 'GAMES_PUZZLE' (asc_list_app_categories)")
    .describe(description);

export const listAppCategories = defineTool({
  name: 'asc_list_app_categories',
  title: 'List App Store categories',
  group: 'appinfo',
  description:
    'List the App Store categories (with their subcategories) an app can be filed under, and the category IDs that ' +
    'asc_set_app_categories takes. Categories differ by platform (Developer Tools exists on macOS only), so pass the ' +
    'platform you are submitting for.',
  inputSchema: {
    platform: platformSchema().optional().describe("Only categories available on this platform: 'IOS', 'MAC_OS', 'TV_OS' or 'VISION_OS'"),
    limit: limitSchema(200, 200, 'categories'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    // exists[parent]=false keeps the top level; subcategories come along as included resources.
    const page = await ctx.getClient().page(
      '/v1/appCategories',
      compact({ 'filter[platforms]': args.platform, 'exists[parent]': 'false', include: 'subcategories', 'limit[subcategories]': 50 }),
      { limit: args.limit, cursor: args.page_token },
    );
    const rows = page.items.map(category => ({
      id: category.id,
      platforms: attributesOf(category).platforms ?? [],
      subcategories: relatedIds(category, 'subcategories'),
    }));
    return listResult(args.response_format, {
      title: `App Store categories${args.platform ? ` (${args.platform})` : ''}`,
      page,
      what: 'categories',
      rows,
      columns: [
        ['Category ID', row => row.id],
        ['Platforms', row => (Array.isArray(row.platforms) ? row.platforms.join(', ') : row.platforms)],
        ['Subcategories', row => (Array.isArray(row.subcategories) ? row.subcategories.join(', ') : '')],
      ],
    });
  },
});

export const setAppCategories = defineTool({
  name: 'asc_set_app_categories',
  title: 'Set the app categories',
  group: 'appinfo',
  description:
    "Set the app's primary category (required before the first submission: Apple refuses a submission without one), " +
    'its optional secondary category and subcategories (only some categories, such as Games, have them). Only the ' +
    'categories you pass change; pass null to clear a secondary category or subcategory. Category IDs come from ' +
    'asc_list_app_categories. Set once per app, not per release; it goes live with the next version.',
  inputSchema: {
    app_id: appIdSchema(),
    app_info_id: appInfoIdSchema(),
    primary_category: categoryIdSchema("The app's main category, e.g. 'PRODUCTIVITY'").optional(),
    primary_subcategory_one: categoryIdSchema('First subcategory of the primary category').nullable().optional(),
    primary_subcategory_two: categoryIdSchema('Second subcategory of the primary category').nullable().optional(),
    secondary_category: categoryIdSchema('Optional second category; null removes it').nullable().optional(),
    secondary_subcategory_one: categoryIdSchema('First subcategory of the secondary category').nullable().optional(),
    secondary_subcategory_two: categoryIdSchema('Second subcategory of the secondary category').nullable().optional(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const wanted: Record<string, string | null | undefined> = {
      primaryCategory: args.primary_category,
      primarySubcategoryOne: args.primary_subcategory_one,
      primarySubcategoryTwo: args.primary_subcategory_two,
      secondaryCategory: args.secondary_category,
      secondarySubcategoryOne: args.secondary_subcategory_one,
      secondarySubcategoryTwo: args.secondary_subcategory_two,
    };
    requireSomething(wanted, 'primary_category, secondary_category or a subcategory');
    const info = await resolveAppInfo(ctx, args.app_info_id, args.app_id);
    // Only the categories passed are sent. null is sent as null: Apple's way of saying "no category here".
    const relationships: Record<string, { type: string; id: string } | null> = {};
    for (const [name, id] of Object.entries(wanted)) {
      if (id === undefined) continue;
      relationships[name] = id === null ? null : { type: 'appCategories', id };
    }
    await onAppInfo(info, () =>
      ctx.getClient().request('PATCH', `/v1/appInfos/${seg(info.id)}`, { body: jsonApiBody('appInfos', { id: info.id, relationships }) }),
    );
    const changes = Object.entries(relationships).map(([name, target]) => `${name} → ${target ? target.id : 'none'}`);
    return writeResult(`✅ Set the categories of app info ${info.id}: ${listText(changes)}. They go live with the next version.`, {
      app_info_id: info.id,
      ...Object.fromEntries(Object.entries(relationships).map(([name, target]) => [name, target ? target.id : null])),
    });
  },
});

// =============================================================================
// Age rating
// =============================================================================

/** How often something appears: Apple's answer scale for most content questions. */
const frequency = (what: string) =>
  z
    .enum(['NONE', 'INFREQUENT_OR_MILD', 'FREQUENT_OR_INTENSE', 'INFREQUENT', 'FREQUENT'])
    .optional()
    .describe(`How often the app contains ${what}: NONE, INFREQUENT_OR_MILD or FREQUENT_OR_INTENSE (some questions use INFREQUENT / FREQUENT)`);

/** A yes/no question. */
const yesNo = (question: string) => z.boolean().optional().describe(question);

/** The content questions (Apple's attribute names, camelCase); kidsAgeBand and the overrides are settings, not questions. */
const QUESTION_ATTRIBUTES = [
  'socialMedia',
  'socialMediaAgeRestricted',
  'sharedLocation',
  'datingAndRelationships',
  'userGeneratedContent',
  'messagingAndChat',
  'ageAssurance',
  'parentalControls',
  'unrestrictedWebAccess',
  'advertising',
  'alcoholTobaccoOrDrugUseOrReferences',
  'contests',
  'gambling',
  'gamblingSimulated',
  'lootBox',
  'gunsOrOtherWeapons',
  'healthOrWellnessTopics',
  'medicalOrTreatmentInformation',
  'profanityOrCrudeHumor',
  'sexualContentOrNudity',
  'sexualContentGraphicAndNudity',
  'horrorOrFearThemes',
  'matureOrSuggestiveThemes',
  'violenceCartoonOrFantasy',
  'violenceRealistic',
  'violenceRealisticProlongedGraphicOrSadistic',
];

/** Questions Apple has started requiring (from mgcrea's notes, API 4.6). */
const REQUIRED_NOTE =
  'Apple requires socialMedia to be answered before it accepts a new version (from September 2026), and sharedLocation ' +
  'and datingAndRelationships on submissions from 16 November 2026 and on every app by 12 January 2027.';

export const getAgeRatingDeclaration = defineTool({
  name: 'asc_get_age_rating_declaration',
  title: 'Get the age rating answers',
  group: 'appinfo',
  description:
    "Read the app's age rating questionnaire: the answers behind its rating (violence, user-generated content, social " +
    'features, messaging, gambling...) and the declaration ID that asc_update_age_rating_declaration takes. Lists the ' +
    'questions not answered yet, which block submissions. One declaration per app info, not per release.',
  inputSchema: {
    app_id: appIdSchema(),
    app_info_id: appInfoIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const info = await resolveAppInfo(ctx, args.app_info_id, args.app_id);
    const declaration = resourceOf(await ctx.getClient().get(`/v1/appInfos/${seg(info.id)}/ageRatingDeclaration`));
    const answers = attributesOf(declaration);
    const unanswered = QUESTION_ATTRIBUTES.filter(name => name in answers && answers[name] === null);
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Age rating answers (declaration ${declaration?.id ?? 'unknown'})`, '', `_App info ${info.id}${info.state ? ` (${info.state})` : ''}_`, ''];
        // null on a question means "not answered"; on a setting (kidsAgeBand, overrides) it just means "none".
        const shown = (name: string, value: unknown) => (value === null ? (QUESTION_ATTRIBUTES.includes(name) ? 'not answered' : 'none') : display(value));
        lines.push(bullets(Object.entries(answers).map(([name, value]) => [name, shown(name, value)] as [string, unknown])));
        lines.push('', unanswered.length ? `⚠️ Not answered yet: ${unanswered.join(', ')}. ${REQUIRED_NOTE}` : 'Every question has an answer.');
        return lines.join('\n');
      },
      () => ({ declaration_id: declaration?.id ?? null, app_info_id: info.id, answers, unanswered, ...(unanswered.length ? { note: REQUIRED_NOTE } : {}) }),
    );
  },
});

export const updateAgeRatingDeclaration = defineTool({
  name: 'asc_update_age_rating_declaration',
  title: 'Answer the age rating questions',
  group: 'appinfo',
  description:
    'Answer age rating questions. Only the answers you pass change, so one missing question can be filled in alone. ' +
    'Apple recomputes the public rating from the answers, so a wrong answer can change the rating or where the app may ' +
    'be sold: answer from what the app really does. Leave out declaration_id to use the app info being edited. ' +
    'Apple now requires social_media, shared_location and dating_and_relationships.',
  inputSchema: {
    declaration_id: idSchema('Age rating declaration ID (asc_get_age_rating_declaration). Leave out to look it up from the app.').optional(),
    app_id: appIdSchema(),
    app_info_id: appInfoIdSchema(),
    social_media: yesNo('Can people share, amplify or interact with user-generated content through a social feed or similar?'),
    social_media_age_restricted: yesNo('Are the social features age-restricted?'),
    shared_location: yesNo('Can people share their real-world location with another person or group?'),
    dating_and_relationships: yesNo('Does the app enable dating or relationships between real people, or a romantic or sexual virtual companion?'),
    user_generated_content: yesNo('Does the app show content created by its users?'),
    messaging_and_chat: yesNo('Does the app offer messaging or chat?'),
    age_assurance: yesNo('Does the app check the age of its users?'),
    parental_controls: yesNo('Does the app offer parental controls?'),
    unrestricted_web_access: yesNo('Does the app give unrestricted access to the web?'),
    advertising: yesNo('Does the app show advertising?'),
    gambling: yesNo('Does the app offer real-money gambling?'),
    loot_box: yesNo('Does the app sell loot boxes?'),
    health_or_wellness_topics: yesNo('Does the app cover health or wellness topics?'),
    alcohol_tobacco_or_drug_use_or_references: frequency('alcohol, tobacco or drug use or references'),
    contests: frequency('contests'),
    gambling_simulated: frequency('simulated gambling'),
    guns_or_other_weapons: frequency('guns or other weapons'),
    medical_or_treatment_information: frequency('medical or treatment information'),
    profanity_or_crude_humor: frequency('profanity or crude humor'),
    sexual_content_or_nudity: frequency('sexual content or nudity'),
    sexual_content_graphic_and_nudity: frequency('graphic sexual content and nudity'),
    horror_or_fear_themes: frequency('horror or fear themes'),
    mature_or_suggestive_themes: frequency('mature or suggestive themes'),
    violence_cartoon_or_fantasy: frequency('cartoon or fantasy violence'),
    violence_realistic: frequency('realistic violence'),
    violence_realistic_prolonged_graphic_or_sadistic: frequency('prolonged, graphic or sadistic realistic violence'),
    kids_age_band: z
      .enum(['FIVE_AND_UNDER', 'SIX_TO_EIGHT', 'NINE_TO_ELEVEN'])
      .nullable()
      .optional()
      .describe('Kids Category age band; null takes the app out of the Kids Category'),
    age_rating_override: z
      .enum(['NONE', 'NINE_PLUS', 'THIRTEEN_PLUS', 'SIXTEEN_PLUS', 'SEVENTEEN_PLUS', 'UNRATED'])
      .optional()
      .describe("Raise the computed rating (NONE keeps Apple's computed rating)"),
    age_rating_override_v2: z
      .enum(['NONE', 'NINE_PLUS', 'THIRTEEN_PLUS', 'SIXTEEN_PLUS', 'EIGHTEEN_PLUS', 'UNRATED'])
      .optional()
      .describe('Current-generation rating override, which uses 18+ instead of 17+'),
    korea_age_rating_override: z.enum(['NONE', 'FIFTEEN_PLUS', 'NINETEEN_PLUS']).optional().describe('Rating override for South Korea'),
    developer_age_rating_info_url: z
      .string()
      .trim()
      .max(2048)
      .regex(/^https?:\/\/\S+$/, 'Use a web address starting with https://')
      .nullable()
      .optional()
      .describe(
        'Optional page on your website that explains why the app has the age rating it has (stored by Apple and shown ' +
          'on the App Store; this server never opens it). null removes it.',
      ),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const { declaration_id, app_id, app_info_id, ...answers } = args;
    const attributes = Object.fromEntries(Object.entries(answers).filter(([, value]) => value !== undefined).map(([name, value]) => [snakeToCamel(name), value]));
    requireSomething(attributes, 'at least one answer (for example social_media)');

    const client = ctx.getClient();
    let info: ResolvedAppInfo | undefined;
    let declarationId = declaration_id;
    if (!declarationId) {
      info = await resolveAppInfo(ctx, app_info_id, app_id);
      declarationId = resourceOf(await client.get(`/v1/appInfos/${seg(info.id)}/ageRatingDeclaration`))?.id;
      if (!declarationId) throw new InputError(`App info ${info.id} has no age rating declaration.`);
    }
    const id = declarationId;
    const change = () => client.request('PATCH', `/v1/ageRatingDeclarations/${seg(id)}`, { body: jsonApiBody('ageRatingDeclarations', { id, attributes }) });
    const doc = info ? await onAppInfo(info, change) : await change();
    const after = attributesOf(resourceOf(doc));
    const stillOpen = QUESTION_ATTRIBUTES.filter(name => name in after && after[name] === null);
    return writeResult(
      `✅ Saved ${Object.keys(attributes).length} age rating answer(s) on declaration ${id}.` +
        (stillOpen.length ? `\n\n⚠️ Still not answered: ${stillOpen.join(', ')}.` : ''),
      { declaration_id: id, ...attributes },
    );
  },
});

export const appInfoTools = [
  listAppInfos,
  listAppInfoLocalizations,
  getAppInfoLocalization,
  updateAppInfoLocalization,
  listAppCategories,
  setAppCategories,
  getAgeRatingDeclaration,
  updateAgeRatingDeclaration,
];
