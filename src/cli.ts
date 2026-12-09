#!/usr/bin/env node

/**
 * App Store Connect MCP Server - local stdio entry point.
 *
 * Usage (e.g. in Claude Desktop / Claude Code / Cursor config):
 *   command: npx, args: ["-y", "github:hithereiamaliff/mcp-appstoreconnect"]
 *   env: { "ASC_ISSUER_ID": "69a6de7a-...", "ASC_KEY_ID": "2X9R4HXF34",
 *          "ASC_PRIVATE_KEY_FILE": "C:/keys/AuthKey_2X9R4HXF34.p8" }
 *
 * Credentials (all three are needed):
 *   ASC_ISSUER_ID            the Issuer ID (a UUID)
 *   ASC_KEY_ID               the Key ID (10 characters)
 *   ASC_PRIVATE_KEY_FILE     path to the AuthKey_XXXXXXXXXX.p8 file, or
 *   ASC_PRIVATE_KEY          its contents (line breaks may be "\n", or base64 of the file)
 *   (APP_STORE_CONNECT_ISSUER_ID, APP_STORE_CONNECT_KEY_ID, APP_STORE_CONNECT_P8_PATH and
 *    APP_STORE_CONNECT_P8 are accepted too, so a config made for mgcrea's server still works.)
 * Optional:
 *   ASC_DEFAULT_APP          app used when a tool call leaves out app_id (Apple ID or bundle ID)
 *   ASC_VENDOR_NUMBER        vendor number for the sales and finance report tools
 *   ASC_ALLOW_WRITES=true    enable the tools that change App Store Connect
 *
 * This mode runs on your own machine, so reading the key file from a path is
 * fine here. The tools themselves never read or write local files, in either mode.
 */

import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createAscServer } from './index.js';
import type { CredentialFields } from './apple/auth.js';
import { nonEmpty, parseBoolean } from './config.js';
import { SERVER_VERSION } from './version.js';

function readKeyFile(path: string, variable: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    console.error(`Could not read ${variable} (${path}): ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

/** The first non-empty variable of a list. */
function env(...names: string[]): { value?: string; name?: string } {
  for (const name of names) {
    const value = nonEmpty(process.env[name]);
    if (value) return { value, name };
  }
  return {};
}

/** Credentials from environment variables, as documented above. */
function credentialFieldsFromEnv(): { fields: CredentialFields; source: string } {
  const issuer = env('ASC_ISSUER_ID', 'APP_STORE_CONNECT_ISSUER_ID');
  const keyId = env('ASC_KEY_ID', 'APP_STORE_CONNECT_KEY_ID');
  const inline = env('ASC_PRIVATE_KEY', 'APP_STORE_CONNECT_P8');
  const file = env('ASC_PRIVATE_KEY_FILE', 'APP_STORE_CONNECT_P8_PATH');
  const privateKey = inline.value ?? (file.value ? readKeyFile(file.value, file.name!) : undefined);
  if (!issuer.value && !keyId.value && !privateKey) return { fields: {}, source: 'none' };
  return {
    fields: { issuerId: issuer.value, keyId: keyId.value, privateKey },
    source: `${issuer.name ?? 'no issuer'}, ${keyId.name ?? 'no key ID'}, ${inline.name ?? file.name ?? 'no private key'}`,
  };
}

async function main(): Promise<void> {
  // stdout is reserved for the MCP protocol, so all logging goes to stderr.
  const { fields, source } = credentialFieldsFromEnv();
  const allowWrites = parseBoolean(process.env.ASC_ALLOW_WRITES ?? process.env.APP_STORE_CONNECT_ALLOW_WRITES, false);
  if (source === 'none') {
    console.error(
      'Warning: no App Store Connect API key configured. Set ASC_ISSUER_ID, ASC_KEY_ID and ASC_PRIVATE_KEY_FILE (or ' +
        'ASC_PRIVATE_KEY). Tools will return an error until then.',
    );
  }

  const server = createAscServer({
    connection: {
      credentials: fields,
      defaultApp: env('ASC_DEFAULT_APP').value,
      vendorNumber: env('ASC_VENDOR_NUMBER', 'APP_STORE_CONNECT_VENDOR_NUMBER').value,
      allowWrites,
    },
    transport: 'stdio',
    authMode: `local CLI (${source})`,
    credentialHint: 'Fix the ASC_* variables in the server\'s environment and restart it.',
    setupHint: 'Set ASC_ISSUER_ID, ASC_KEY_ID and ASC_PRIVATE_KEY_FILE (or ASC_PRIVATE_KEY) and restart the server.',
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`App Store Connect MCP Server v${SERVER_VERSION} running on stdio (credentials: ${source}, writes ${allowWrites ? 'on' : 'off'})`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
