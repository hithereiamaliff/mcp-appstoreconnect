/**
 * asc_hello: how this connection is set up, and (optionally) whether Apple
 * accepts its API key. The first thing to call when something fails.
 */

import { z } from 'zod';
import { seg } from '../apple/client.js';
import { attributesOf, resourceOf } from '../apple/jsonapi.js';
import { SERVER_VERSION } from '../version.js';
import { bullets, plural } from '../utils/format.js';
import { defineTool, READ_ONLY, resolveApp, textResult } from './shared.js';

export const hello = defineTool({
  name: 'asc_hello',
  title: 'Check the App Store Connect connection',
  group: 'meta',
  description:
    'Check that the App Store Connect MCP server is reachable and see how this connection is set up: which API key it ' +
    'signs in with, whether write tools are on, the default app and the vendor number for reports. Unless ' +
    'check_connection is false, it also signs in to Apple and lists the apps the key can see, so a wrong key or a ' +
    'missing role shows up here. Call this first when another tool fails with a sign-in or permission error.',
  inputSchema: {
    check_connection: z.boolean().default(true).describe('Also sign in to Apple and list the apps the key can see (one or two API calls)'),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const writeTools = ctx.enabledTools.filter(tool => tool.annotations.readOnlyHint !== true).map(tool => tool.name);
    const lines = [
      `## App Store Connect MCP Server v${SERVER_VERSION}`,
      '',
      bullets([
        ['Status', 'operational'],
        ['Transport', ctx.transport === 'http' ? 'Streamable HTTP' : 'stdio (local)'],
        ['Connection mode', ctx.authMode],
        ['Signs in with', ctx.account ?? 'not configured'],
        [
          'Write tools',
          ctx.allowWrites
            ? `on (${plural(writeTools.length, 'tool')}; submitting for review, releasing, public replies and deletions still ask for confirm: true)`
            : `off: this connection can only read. To change versions, reply to reviews or manage TestFlight, ${
                ctx.transport === 'stdio'
                  ? 'set ASC_ALLOW_WRITES=true and restart the server'
                  : 'turn on "Allow Write Tools" for the connection (self-hosted: send X-ASC-Allow-Writes: yes)'
              }.`,
        ],
        ['Default app', ctx.defaultApp ?? 'none (pass app_id to each tool)'],
        ['Vendor number (sales and finance reports)', ctx.vendorNumber ?? 'none (the report tools need vendor_number)'],
        ['Tools available', String(ctx.enabledTools.length)],
        ['Time', new Date().toISOString()],
      ]),
    ];
    for (const warning of ctx.warnings ?? []) lines.push('', `⚠️ ${warning}`);

    if (ctx.connectionProblem) {
      lines.push('', '### Connection', '', `⚠️ ${ctx.connectionProblem}`);
      return textResult(lines.join('\n'));
    }
    if (!args.check_connection) return textResult(lines.join('\n'));

    const client = ctx.getClient();
    lines.push('', '### Connection check', '');

    try {
      const page = await client.page('/v1/apps', { 'fields[apps]': 'name,bundleId', sort: 'name' }, { limit: 20 });
      if (page.items.length === 0) {
        lines.push(
          '✅ Apple accepted the API key, but it can\'t see any app. Either the team has no apps yet, or the key\'s role is ' +
            'limited to apps it was not given access to (Users and Access → Integrations → App Store Connect API).',
        );
      } else {
        const count = page.total ?? page.items.length;
        lines.push(`✅ Apple accepted the API key. It can see ${plural(count, 'app')}:`, '');
        for (const app of page.items) {
          const attrs = attributesOf(app);
          lines.push(`- ${String(attrs.name ?? '(no name)')} \`${String(attrs.bundleId ?? '')}\` (Apple ID ${app.id})`);
        }
        if (count > page.items.length) lines.push(`- …and ${count - page.items.length} more (asc_list_apps lists them all)`);
      }
    } catch (error) {
      lines.push(`❌ ${error instanceof Error ? error.message : String(error)}`);
      return textResult(lines.join('\n'));
    }

    if (ctx.defaultApp) {
      try {
        const appId = await resolveApp(ctx, undefined);
        const app = resourceOf(await client.get(`/v1/apps/${seg(appId)}`, { 'fields[apps]': 'name,bundleId' }));
        lines.push('', `✅ Default app: ${String(attributesOf(app).name ?? appId)} (Apple ID ${appId}).`);
      } catch (error) {
        lines.push('', `❌ Default app "${ctx.defaultApp}": ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return textResult(lines.join('\n'));
  },
});

export const metaTools = [hello];
