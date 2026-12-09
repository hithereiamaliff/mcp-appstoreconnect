#!/usr/bin/env node
/**
 * Live smoke test against your real App Store Connect account, over stdio like
 * a real MCP client.
 *
 * Read-only: it starts the server with writes OFF, so no tool that changes
 * anything is even registered. It signs in, lists the apps, then runs the main
 * read tools against one app.
 *
 * Usage:
 *   npm run build
 *   npm run smoke      (API key from the environment or .env; see .env.sample)
 *   SMOKE_APP=com.example.app npm run smoke     test a specific app
 */

import { readFileSync, existsSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Minimal .env loader (no dependency); never prints values.
const KEYS = ['ASC_ISSUER_ID', 'ASC_KEY_ID', 'ASC_PRIVATE_KEY', 'ASC_PRIVATE_KEY_FILE', 'ASC_DEFAULT_APP', 'ASC_VENDOR_NUMBER', 'SMOKE_APP'];
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf-8').split(/\r?\n/)) {
    const match = /^\s*([A-Z_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match && KEYS.includes(match[1]) && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
}

if (!process.env.ASC_ISSUER_ID || !process.env.ASC_KEY_ID || !(process.env.ASC_PRIVATE_KEY || process.env.ASC_PRIVATE_KEY_FILE)) {
  console.error('Set ASC_ISSUER_ID, ASC_KEY_ID and ASC_PRIVATE_KEY_FILE (or ASC_PRIVATE_KEY) in the environment or .env.');
  process.exit(1);
}
if (!existsSync('dist/cli.js')) {
  console.error('Run "npm run build" first.');
  process.exit(1);
}

const env = { PATH: process.env.PATH ?? '', ASC_ALLOW_WRITES: 'false' };
for (const key of KEYS.slice(0, 6)) if (process.env[key]) env[key] = process.env[key];

const transport = new StdioClientTransport({ command: process.execPath, args: ['dist/cli.js'], env, stderr: 'inherit' });
const client = new Client({ name: 'smoke-test', version: '1.0.0' });
await client.connect(transport);

let failures = 0;
const names = new Set((await client.listTools()).tools.map(t => t.name));
console.log(`Connected: ${names.size} read-only tools\n`);

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { text: result.content.map(c => c.text).join('\n'), isError: Boolean(result.isError) };
}
async function check(label, name, args = {}, expect) {
  if (!names.has(name)) {
    console.log(`SKIP  ${label} (${name} is not available)`);
    return undefined;
  }
  const res = await call(name, args);
  const ok = !res.isError && (!expect || expect.test(res.text));
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) console.log(res.text.split('\n').slice(0, 15).map(l => `      ${l}`).join('\n'));
  return res;
}

await check('hello (signs in, lists apps)', 'asc_hello', {}, /Apple accepted the API key/);
const apps = JSON.parse((await call('asc_list_apps', { response_format: 'json' })).text);
console.log(`PASS  list_apps (${apps.count} apps)`);

const app = process.env.SMOKE_APP || process.env.ASC_DEFAULT_APP || apps.apps[0]?.id;
if (!app) {
  console.log('\nNo app to test with. Give the API key access to an app, then run again.');
  await client.close();
  process.exit(1);
}
console.log(`Testing with ${app}\n`);

await check('app with live and in-progress versions', 'asc_get_app', { app_id: app });
await check('every app\'s live version', 'asc_list_live_versions', { limit: 20 });
await check('versions', 'asc_list_versions', { app_id: app, limit: 5 });
await check('review submissions', 'asc_list_review_submissions', { app_id: app, limit: 5 });
await check('app info (names, categories, age rating)', 'asc_list_app_infos', { app_id: app });
await check('price schedule', 'asc_get_app_price_schedule', { app_id: app });
await check('in-app purchases', 'asc_list_in_app_purchases', { app_id: app, limit: 5 });
await check('builds', 'asc_list_builds', { app_id: app, limit: 5 });
await check('beta groups', 'asc_list_beta_groups', { app_id: app, limit: 5 });
await check('customer reviews', 'asc_list_customer_reviews', { app_id: app, limit: 5 });
await check('star rating (public lookup)', 'asc_get_rating_summary', { app_id: app });
await check('analytics status', 'asc_get_analytics_status', { app_id: app });
await check('analytics numbers (engagement, newest daily instance)', 'asc_get_analytics_report', { app_id: app, category: 'APP_STORE_ENGAGEMENT', max_rows: 5 });
await check('users', 'asc_list_users', { limit: 5 });
await check('bundle IDs', 'asc_list_bundle_ids', { limit: 5 });
if (process.env.ASC_VENDOR_NUMBER) {
  await check('sales report (yesterday or the latest available)', 'asc_get_sales_report', { max_rows: 5 });
} else console.log('SKIP  sales report (set ASC_VENDOR_NUMBER to test it)');

await client.close();
console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed (read-only).');
process.exit(failures ? 1 : 0);
