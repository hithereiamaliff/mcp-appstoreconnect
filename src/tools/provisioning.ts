/**
 * Provisioning: bundle IDs (App IDs) and their capabilities, test devices, and
 * signing certificates.
 *
 * Adapted from mgcrea/mcp-appstore-connect (src/tools/bundleids.ts, devices.ts
 * and certificates.ts, MIT; see NOTICE). Changes: certificates are never
 * written to files (a get tool returns the public certificate as PEM text
 * instead); disabling a capability and revoking a certificate only preview
 * until confirm is true; a bundle ID can be named by its identifier; every ID in
 * a path is encoded.
 */

import { z } from 'zod';
import type { AscClient } from '../apple/client.js';
import { seg } from '../apple/client.js';
import { AscError, InputError } from '../apple/errors.js';
import { attributesOf, compact, flatten, isRecord, resourceOf, resourcesOf, type JsonApiResource, type Rec } from '../apple/jsonapi.js';
import { codeBlock, fmtDate } from '../utils/format.js';
import {
  confirmShape,
  defineTool,
  DESTRUCTIVE,
  formatResult,
  idSchema,
  jsonApiBody,
  limitSchema,
  listResult,
  pageTokenSchema,
  previewResult,
  READ_ONLY,
  rel,
  resourceResult,
  responseFormatSchema,
  WRITE,
  writeResult,
} from './shared.js';

// =============================================================================
// Bundle IDs and capabilities
// =============================================================================

const BUNDLE_PLATFORMS = ['IOS', 'MAC_OS', 'UNIVERSAL'] as const;

const bundleIdSchema = () =>
  z
    .string()
    .trim()
    .min(1)
    .max(155)
    .regex(/^\S+$/, 'No spaces')
    .describe("The bundle ID: its identifier ('com.example.app') or its resource ID from asc_list_bundle_ids");

/**
 * A bundle ID's resource ID. Identifiers (they contain a period) are looked up
 * with Apple's filter[identifier]; anything else is taken as the resource ID.
 */
async function resolveBundleId(client: AscClient, value: string): Promise<{ id: string; resource?: JsonApiResource }> {
  if (!value.includes('.')) return { id: value };
  const doc = await client.get('/v1/bundleIds', { 'filter[identifier]': value, limit: 200 });
  const match = resourcesOf(doc).find(r => String(attributesOf(r).identifier ?? '').toLowerCase() === value.toLowerCase());
  if (!match) throw new InputError(`No bundle ID "${value}" is registered on this team. asc_list_bundle_ids lists them.`);
  return { id: match.id, resource: match };
}

/** "Example App (com.example.app)", the way the developer website lists it. */
async function describeBundleId(client: AscClient, bundle: { id: string; resource?: JsonApiResource }): Promise<string> {
  let attrs = attributesOf(bundle.resource);
  if (!bundle.resource) {
    try {
      attrs = attributesOf(resourceOf(await client.get(`/v1/bundleIds/${seg(bundle.id)}`)));
    } catch {
      // Only used to word an error message: a second failure must not hide the first.
      return bundle.id;
    }
  }
  const name = typeof attrs.name === 'string' ? attrs.name : undefined;
  const identifier = typeof attrs.identifier === 'string' ? attrs.identifier : undefined;
  return name && identifier ? `${name} (${identifier})` : (identifier ?? name ?? bundle.id);
}

/**
 * Did Apple refuse the capability type itself (rather than its settings)? The
 * error's pointer says so precisely when present; the detail text, then the
 * bare code, are fallbacks.
 */
function isUnknownCapabilityType(error: AscError): boolean {
  return error.appleErrors.some(entry => {
    const pointer = entry.source?.pointer;
    if (pointer) return pointer.endsWith('/capabilityType');
    const detail = entry.detail ?? '';
    return detail ? detail.includes('capabilityType') : entry.code === 'ENTITY_ERROR.ATTRIBUTE.TYPE';
  });
}

/** A capability's settings as short text: "ICLOUD_VERSION: XCODE_6". */
function settingsText(settings: unknown): string {
  if (!Array.isArray(settings)) return '';
  return settings
    .filter(isRecord)
    .map(setting => {
      const enabled = Array.isArray(setting.options)
        ? setting.options.filter(isRecord).filter(option => option.enabled === true).map(option => String(option.key ?? option.name ?? '')).filter(Boolean)
        : [];
      return `${String(setting.key ?? setting.name ?? '')}${enabled.length ? `: ${enabled.join(', ')}` : ''}`;
    })
    .join('; ');
}

export const listBundleIds = defineTool({
  name: 'asc_list_bundle_ids',
  title: 'List bundle IDs (App IDs)',
  group: 'provisioning',
  description:
    'List the bundle IDs (App IDs) registered on the developer team: identifier, name, platform and resource ID. The ' +
    'resource ID (or the identifier itself) is what asc_get_bundle_id, asc_list_capabilities and ' +
    'asc_enable_capability take.',
  inputSchema: {
    identifier: z.string().trim().min(1).max(155).optional().describe("Only this identifier, e.g. 'com.example.app'"),
    platform: z.enum(BUNDLE_PLATFORMS).optional().describe("Only this platform: 'IOS', 'MAC_OS' or 'UNIVERSAL'"),
    limit: limitSchema(50, 200, 'bundle IDs'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(
      '/v1/bundleIds',
      compact({ 'filter[identifier]': args.identifier, 'filter[platform]': args.platform }),
      { limit: args.limit, cursor: args.page_token },
    );
    return listResult(args.response_format, {
      title: 'Bundle IDs',
      page,
      what: 'bundle IDs',
      key: 'bundle_ids',
      columns: [
        ['Name', row => row.name],
        ['Identifier', row => row.identifier],
        ['Platform', row => row.platform],
        ['Team prefix', row => row.seedId],
        ['Resource ID', row => row.id],
      ],
      empty: 'No bundle IDs match.',
    });
  },
});

export const getBundleId = defineTool({
  name: 'asc_get_bundle_id',
  title: 'Get a bundle ID',
  group: 'provisioning',
  description:
    'Get one bundle ID (App ID) by its identifier (com.example.app) or resource ID: its name, platform and team ' +
    'prefix. asc_list_capabilities shows what it has turned on.',
  inputSchema: {
    bundle_id: bundleIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const bundle = await resolveBundleId(client, args.bundle_id);
    const resource = bundle.resource ?? resourceOf(await client.get(`/v1/bundleIds/${seg(bundle.id)}`));
    const row = flatten(resource);
    return resourceResult(args.response_format, `Bundle ID ${String(row.identifier ?? bundle.id)}`, row, { first: ['id', 'name', 'identifier', 'platform', 'seedId'] });
  },
});

export const listCapabilities = defineTool({
  name: 'asc_list_capabilities',
  title: 'List the capabilities of a bundle ID',
  group: 'provisioning',
  description:
    'List the capabilities (App Services such as Push Notifications, iCloud, App Groups) turned on for a bundle ID, ' +
    'with their settings and the capability IDs asc_disable_capability needs. It also shows capabilities that can ' +
    'only be turned on in the developer website (WeatherKit and other newer ones), so it is the way to check them.',
  inputSchema: {
    bundle_id: bundleIdSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const bundle = await resolveBundleId(client, args.bundle_id);
    // No limit: Apple doesn't page this relationship and answers PARAMETER_ERROR.ILLEGAL to one. The list is short.
    const doc = await client.get(`/v1/bundleIds/${seg(bundle.id)}/bundleIdCapabilities`);
    const items = resourcesOf(doc);
    return listResult(args.response_format, {
      title: `Capabilities of bundle ID ${args.bundle_id}`,
      page: { doc, items },
      what: 'capabilities',
      columns: [
        ['Capability', row => row.capabilityType],
        ['Settings', row => settingsText(row.settings)],
        ['Capability ID', row => row.id],
      ],
      empty: 'No capabilities are turned on for this bundle ID.',
    });
  },
});

export const createBundleId = defineTool({
  name: 'asc_create_bundle_id',
  title: 'Register a bundle ID (App ID)',
  group: 'provisioning',
  description:
    'Register a new bundle ID (App ID) on the developer team, the first step before creating an app with it. The ' +
    'identifier is permanent: once registered it is used up for good, even if the App ID is deleted later, so check ' +
    'the spelling. A wildcard such as com.example.* is allowed for apps without special capabilities.',
  inputSchema: {
    identifier: z
      .string()
      .trim()
      .max(155)
      .regex(/^([A-Za-z0-9-]+\.)+([A-Za-z0-9-]+|\*)$/, "Use reverse-domain style, e.g. 'com.example.app' (or 'com.example.*')")
      .describe("The bundle ID, e.g. 'com.example.app'"),
    name: z.string().trim().min(1).max(255).describe('A readable name for the App ID, e.g. "Example App" (no special characters such as @ & * \' ")'),
    platform: z.enum(BUNDLE_PLATFORMS).default('UNIVERSAL').describe("Platform: 'IOS', 'MAC_OS' or 'UNIVERSAL' (default)"),
    seed_id: z.string().trim().regex(/^[A-Z0-9]{10}$/, 'A 10-character team prefix').optional().describe('Team prefix (App ID prefix); usually leave out and Apple picks it'),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const doc = await ctx.getClient().request('POST', '/v1/bundleIds', {
      body: jsonApiBody('bundleIds', { attributes: { identifier: args.identifier, name: args.name, platform: args.platform, seedId: args.seed_id } }),
    });
    const created = flatten(resourceOf(doc));
    return writeResult(`✅ Registered the bundle ID ${args.identifier} (resource ID ${String(created.id ?? '?')}).`, created);
  },
});

export const enableCapability = defineTool({
  name: 'asc_enable_capability',
  title: 'Turn on a capability for a bundle ID',
  group: 'provisioning',
  description:
    'Turn on a capability (App Service) for a bundle ID, e.g. PUSH_NOTIFICATIONS, ICLOUD, GAME_CENTER, ' +
    'ASSOCIATED_DOMAINS, APP_GROUPS. Existing provisioning profiles must be regenerated afterwards (Xcode does it ' +
    'with automatic signing). Only older capabilities can be set through Apple\'s API: newer ones (WeatherKit, ' +
    'Family Controls...) are website-only, and the error then says where to tick them.',
  inputSchema: {
    bundle_id: bundleIdSchema(),
    capability_type: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_]{2,60}$/, "A capability type such as 'PUSH_NOTIFICATIONS'")
      .describe("The capability, e.g. 'PUSH_NOTIFICATIONS', 'ICLOUD', 'APP_GROUPS', 'ASSOCIATED_DOMAINS'"),
    settings: z
      .array(z.record(z.string(), z.unknown()))
      .max(20)
      .optional()
      .describe('Optional capability settings, as Apple\'s CapabilitySetting objects (e.g. the iCloud version)'),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    const bundle = await resolveBundleId(client, args.bundle_id);
    let doc: unknown;
    try {
      doc = await client.request('POST', '/v1/bundleIdCapabilities', {
        body: jsonApiBody('bundleIdCapabilities', {
          attributes: { capabilityType: args.capability_type, settings: args.settings },
          relationships: { bundleId: rel('bundleIds', bundle.id) },
        }),
      });
    } catch (error) {
      // Apple answers a type its API can't set with a list of the ones it can, which reads as a typo.
      // Say instead that it is website-only, and where to tick it.
      if (error instanceof AscError && (error.kind === 'conflict' || error.kind === 'invalid_request') && isUnknownCapabilityType(error)) {
        const who = await describeBundleId(client, bundle);
        throw new AscError(
          error.kind,
          `Apple's API can't turn on ${args.capability_type} for ${who}: it is one of the capabilities that can only be set on ` +
            `the developer website. Tick it there: developer.apple.com → Certificates, Identifiers & Profiles → Identifiers → ` +
            `${who} → Capabilities (or App Services) → ${args.capability_type}, then check with asc_list_capabilities. ` +
            `(Apple said: ${error.message})`,
          error.status,
          error.appleErrors,
        );
      }
      throw error;
    }
    const created = flatten(resourceOf(doc));
    return writeResult(`✅ Turned on ${args.capability_type} for bundle ID ${args.bundle_id} (capability ID ${String(created.id ?? '?')}). Regenerate provisioning profiles that use this App ID.`, created);
  },
});

export const disableCapability = defineTool({
  name: 'asc_disable_capability',
  title: 'Turn off a capability of a bundle ID',
  group: 'provisioning',
  description:
    'Turn off a capability of a bundle ID (capability ID from asc_list_capabilities). Provisioning profiles using it ' +
    'become invalid, and new builds lose the feature (e.g. push notifications or iCloud stop working). Turning it ' +
    'back on later needs its settings again. Without confirm: true this only previews.',
  inputSchema: {
    capability_id: idSchema('The capability ID from asc_list_capabilities'),
    ...confirmShape('turn this capability off'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    if (!args.confirm) {
      return previewResult(`Turn off capability ${args.capability_id}`, [
        `The capability with ID \`${args.capability_id}\` would be turned off for its bundle ID.`,
        '',
        '- Provisioning profiles that use this App ID become invalid and must be regenerated.',
        '- New builds lose the feature (for example push notifications, iCloud or App Groups stop working).',
        '- Turning it back on later needs its settings again (asc_enable_capability).',
      ]);
    }
    await ctx.getClient().request('DELETE', `/v1/bundleIdCapabilities/${seg(args.capability_id)}`);
    return writeResult(`✅ Turned off capability ${args.capability_id}. Regenerate provisioning profiles that use this App ID.`);
  },
});

// =============================================================================
// Devices
// =============================================================================

/** UDIDs: 40 hex characters (older iPhones), 8+16 hex with a hyphen (newer ones), or a UUID (Macs). */
const UDID_PATTERN = /^([0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export const listDevices = defineTool({
  name: 'asc_list_devices',
  title: 'List registered devices',
  group: 'provisioning',
  description:
    'List the test devices registered on the developer team for development and ad hoc builds: name, model, ' +
    'platform, UDID, status (enabled or disabled) and when it was added. Filter by status, platform or UDID (to check ' +
    'whether one device is registered).',
  inputSchema: {
    status: z.enum(['ENABLED', 'DISABLED']).optional().describe("Only 'ENABLED' or 'DISABLED' devices"),
    platform: z.enum(['IOS', 'MAC_OS']).optional().describe("Only 'IOS' (iPhone, iPad, Apple Watch, Apple TV, Vision Pro) or 'MAC_OS' devices"),
    udid: z.string().trim().regex(UDID_PATTERN, 'A device UDID').optional().describe('Only the device with this UDID'),
    limit: limitSchema(50, 200, 'devices'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(
      '/v1/devices',
      compact({ 'filter[status]': args.status, 'filter[platform]': args.platform, 'filter[udid]': args.udid }),
      { limit: args.limit, cursor: args.page_token },
    );
    return listResult(args.response_format, {
      title: 'Registered devices',
      page,
      what: 'devices',
      columns: [
        ['Name', row => row.name],
        ['Model', row => row.model ?? row.deviceClass],
        ['Platform', row => row.platform],
        ['Status', row => row.status],
        ['UDID', row => row.udid],
        ['Added', row => fmtDate(row.addedDate)],
        ['Device ID', row => row.id],
      ],
      empty: 'No devices match.',
    });
  },
});

export const registerDevice = defineTool({
  name: 'asc_register_device',
  title: 'Register a test device',
  group: 'provisioning',
  description:
    'Register a device by its UDID so it can install development and ad hoc builds (after its provisioning profile is ' +
    'regenerated). Apple allows 100 devices of each kind per membership year, and a registration uses up its slot ' +
    'until the year resets even if the device is later disabled. Devices can\'t be deleted, only disabled on the ' +
    'developer website, so check the UDID first (asc_list_devices).',
  inputSchema: {
    name: z.string().trim().min(1).max(50).describe("A label for the device, e.g. \"Aliff's iPhone 16\""),
    udid: z.string().trim().regex(UDID_PATTERN, 'A UDID: 40 hex characters, 8+16 hex characters with a hyphen, or a Mac UUID').describe('The device UDID'),
    platform: z.enum(['IOS', 'MAC_OS']).default('IOS').describe("'IOS' (default: iPhone, iPad, Apple Watch, Apple TV, Vision Pro) or 'MAC_OS'"),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const doc = await ctx.getClient().request('POST', '/v1/devices', {
      body: jsonApiBody('devices', { attributes: { name: args.name, udid: args.udid, platform: args.platform } }),
    });
    const device = flatten(resourceOf(doc));
    return writeResult(`✅ Registered "${args.name}" (device ID ${String(device.id ?? '?')}). Regenerate the development or ad hoc provisioning profile to include it.`, device);
  },
});

// =============================================================================
// Certificates
// =============================================================================

const certificateTypeSchema = (description: string) =>
  z.string().trim().regex(/^[A-Z0-9_]{3,64}$/, "A certificate type such as 'DISTRIBUTION'").describe(description);

const CERTIFICATE_TYPES_TEXT =
  "Apple's certificate type, e.g. 'DEVELOPMENT', 'DISTRIBUTION', 'IOS_DEVELOPMENT', 'IOS_DISTRIBUTION', " +
  "'MAC_APP_DISTRIBUTION', 'MAC_INSTALLER_DISTRIBUTION', 'DEVELOPER_ID_APPLICATION' (Mac apps outside the App Store), " +
  "'PASS_TYPE_ID'";

/** The certificate and CSR bodies are kilobytes of base64: left out of lists, shown on request. */
function withoutBlobs(row: Rec): Rec {
  const { certificateContent, csrContent, ...rest } = row;
  return compact({ ...rest, certificate_content: certificateContent !== undefined ? '(left out: asc_get_certificate with include_content)' : undefined, csr_content: csrContent !== undefined ? '(left out)' : undefined });
}

/** Apple's base64 DER certificate as PEM text, ready to save as a .pem or .cer file. */
export function certificatePem(base64Der: string): string {
  const body = base64Der.replace(/\s+/g, '');
  return `-----BEGIN CERTIFICATE-----\n${(body.match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----`;
}

export const listCertificates = defineTool({
  name: 'asc_list_certificates',
  title: 'List signing certificates',
  group: 'provisioning',
  description:
    'List the signing certificates on the developer team: name, type, platform, serial number and expiry date. Check ' +
    'here before creating one: some types are limited per team (Developer ID, distribution), and an existing ' +
    'certificate is better exported from the Mac that holds its private key than replaced. The certificate bodies ' +
    'are left out; asc_get_certificate returns one.',
  inputSchema: {
    certificate_type: certificateTypeSchema(`Only this type. ${CERTIFICATE_TYPES_TEXT}`).optional(),
    display_name: z.string().trim().min(1).max(255).optional().describe('Only certificates with this display name'),
    limit: limitSchema(50, 200, 'certificates'),
    page_token: pageTokenSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const page = await ctx.getClient().page(
      '/v1/certificates',
      compact({ 'filter[certificateType]': args.certificate_type, 'filter[displayName]': args.display_name }),
      { limit: args.limit, cursor: args.page_token },
    );
    return listResult(args.response_format, {
      title: 'Signing certificates',
      page,
      what: 'certificates',
      rows: page.items.map(item => withoutBlobs(flatten(item))),
      columns: [
        ['Name', row => row.displayName ?? row.name],
        ['Type', row => row.certificateType],
        ['Platform', row => row.platform],
        ['Serial number', row => row.serialNumber],
        ['Expires', row => fmtDate(row.expirationDate)],
        ['Certificate ID', row => row.id],
      ],
      empty: 'No certificates match.',
    });
  },
});

export const getCertificate = defineTool({
  name: 'asc_get_certificate',
  title: 'Get a signing certificate',
  group: 'provisioning',
  description:
    'Get one signing certificate: name, type, serial number and expiry, and with include_content the certificate ' +
    'itself as PEM text (public, safe to share; save it as a .cer or .pem file). It is only the public half: it ' +
    'can\'t sign anything without the private key made with its signing request, which stays on the Mac that made ' +
    'it. Nothing is written to disk.',
  inputSchema: {
    certificate_id: idSchema('The certificate ID from asc_list_certificates'),
    include_content: z.boolean().default(false).describe('Also return the certificate itself (PEM text, a few kilobytes)'),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const row = flatten(resourceOf(await ctx.getClient().get(`/v1/certificates/${seg(args.certificate_id)}`)));
    const content = typeof row.certificateContent === 'string' && row.certificateContent ? row.certificateContent : undefined;
    const pem = args.include_content && content ? certificatePem(content) : undefined;
    const summary = withoutBlobs(row);
    return formatResult(
      args.response_format,
      () => {
        const lines = [`### Certificate ${String(row.displayName ?? row.name ?? args.certificate_id)}`, ''];
        for (const [label, key] of [
          ['Certificate ID', 'id'],
          ['Type', 'certificateType'],
          ['Platform', 'platform'],
          ['Serial number', 'serialNumber'],
        ] as const) {
          if (row[key]) lines.push(`- **${label}:** ${String(row[key])}`);
        }
        if (row.expirationDate) lines.push(`- **Expires:** ${fmtDate(row.expirationDate)}`);
        if (args.include_content) lines.push('', pem ? codeBlock(pem) : 'Apple returned no certificate content.');
        return lines.join('\n');
      },
      () => compact({ ...summary, certificate_pem: pem }),
    );
  },
});

export const createCertificate = defineTool({
  name: 'asc_create_certificate',
  title: 'Create a signing certificate',
  group: 'provisioning',
  description:
    'Create a signing certificate from a certificate signing request (CSR). Make the CSR first on the Mac that will ' +
    'sign (Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority, saved to ' +
    'disk), then paste the .certSigningRequest text here. Its private key stays on that Mac: never paste a private ' +
    'key. Some types are limited per team; asc_list_certificates shows what exists. Returns the new certificate as PEM.',
  inputSchema: {
    certificate_type: certificateTypeSchema(CERTIFICATE_TYPES_TEXT),
    csr_content: z
      .string()
      .trim()
      .min(100)
      .max(20_000)
      .describe('The whole CSR text, including the "-----BEGIN CERTIFICATE REQUEST-----" and END lines'),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    if (/PRIVATE KEY/.test(args.csr_content)) {
      throw new InputError(
        'This looks like a private key, not a certificate signing request. Never share a private key: send only the CSR ' +
          '(the text between "-----BEGIN CERTIFICATE REQUEST-----" and "-----END CERTIFICATE REQUEST-----").',
      );
    }
    if (!/-----BEGIN (NEW )?CERTIFICATE REQUEST-----/.test(args.csr_content)) {
      throw new InputError('csr_content must be the CSR text, starting with "-----BEGIN CERTIFICATE REQUEST-----".');
    }
    const doc = await ctx.getClient().request('POST', '/v1/certificates', {
      body: jsonApiBody('certificates', { attributes: { certificateType: args.certificate_type, csrContent: args.csr_content } }),
    });
    const row = flatten(resourceOf(doc));
    const content = typeof row.certificateContent === 'string' && row.certificateContent ? row.certificateContent : undefined;
    const lines = [
      `✅ Created a ${args.certificate_type} certificate (ID ${String(row.id ?? '?')}${row.expirationDate ? `, expires ${fmtDate(row.expirationDate)}` : ''}).`,
    ];
    if (content) {
      lines.push('', 'Save this as a .cer file on the Mac that made the CSR and double-click it to add it to the keychain:', '', codeBlock(certificatePem(content)));
    }
    return writeResult(lines.join('\n'), withoutBlobs(row));
  },
});

export const revokeCertificate = defineTool({
  name: 'asc_revoke_certificate',
  title: 'Revoke a signing certificate',
  group: 'provisioning',
  description:
    'Revoke a signing certificate. This can\'t be undone and is not just cleanup: provisioning profiles using it stop ' +
    'working, and software signed with it may stop being trusted (Developer ID apps that were not notarized). Revoke ' +
    'only an expired, lost or compromised certificate. Without confirm: true this only previews which certificate it is.',
  inputSchema: {
    certificate_id: idSchema('The certificate ID from asc_list_certificates'),
    ...confirmShape('revoke this certificate'),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const client = ctx.getClient();
    if (!args.confirm) {
      const row = flatten(resourceOf(await client.get(`/v1/certificates/${seg(args.certificate_id)}`)));
      return previewResult(`Revoke certificate ${args.certificate_id}`, [
        `- **Name:** ${String(row.displayName ?? row.name ?? '')}`,
        `- **Type:** ${String(row.certificateType ?? '')}`,
        `- **Serial number:** ${String(row.serialNumber ?? '')}`,
        `- **Expires:** ${fmtDate(row.expirationDate)}`,
        '',
        'Revoking can\'t be undone: provisioning profiles that use it stop working, and builds or Mac apps signed with it may stop being trusted.',
      ]);
    }
    await client.request('DELETE', `/v1/certificates/${seg(args.certificate_id)}`);
    return writeResult(`✅ Revoked certificate ${args.certificate_id}.`);
  },
});

export const provisioningTools = [
  listBundleIds,
  getBundleId,
  listCapabilities,
  createBundleId,
  enableCapability,
  disableCapability,
  listDevices,
  registerDevice,
  listCertificates,
  getCertificate,
  createCertificate,
  revokeCertificate,
];
