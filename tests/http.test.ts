/**
 * HTTP integration tests: starts the real http-server with a fake key service
 * and checks every auth path, write gating, read-only mode and the
 * operational endpoints. No request reaches Apple: asc_hello is called with
 * check_connection=false.
 */

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { ALL_TOOLS, selectTools } from '../src/index.js';
import { TEST_ISSUER_ID, TEST_KEY_ID, TEST_P8, TEST_P8_ONE_LINE } from './helpers.js';

const WRITE_KEY = 'usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const READ_KEY = 'usr_dddddddddddddddddddddddddddddddd';
const REVOKED_KEY = 'usr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const EMPTY_KEY = 'usr_cccccccccccccccccccccccccccccccc';
const BROKEN_KEY = 'usr_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const MCP_API_KEY = 'test-mcp-api-key';
const SERVER_TOKEN = 'internal-token';

const ALL_COUNT = ALL_TOOLS.length;
const READ_COUNT = selectTools(false).length;

let keyService: http.Server;
let mcp: ChildProcess;
let baseUrl = '';
let keyServiceCalls = 0;

before(async () => {
  // Fake mcp-key-service implementing the real /internal/resolve contract.
  keyService = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      keyServiceCalls++;
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== `Bearer ${SERVER_TOKEN}`) {
        res.statusCode = 403;
        res.end(JSON.stringify({ valid: false, error: 'Unauthorized' }));
        return;
      }
      const { key, server_id } = JSON.parse(body);
      assert.equal(server_id, 'app-store-connect');
      const apiKey = { asc_issuer_id: TEST_ISSUER_ID, asc_key_id: TEST_KEY_ID, asc_private_key: TEST_P8_ONE_LINE };
      const credentials: Record<string, Record<string, string>> = {
        [WRITE_KEY]: { ...apiKey, asc_default_app: 'com.example.app', asc_vendor_number: '85012345', asc_allow_writes: 'yes' },
        [READ_KEY]: apiKey,
        [EMPTY_KEY]: { asc_default_app: 'com.example.app' },
        [BROKEN_KEY]: { ...apiKey, asc_private_key: 'not a key' },
      };
      if (credentials[key]) {
        res.end(JSON.stringify({ valid: true, credentials: credentials[key], connector_id: 'app-store-connect' }));
      } else {
        res.statusCode = 401;
        res.end(JSON.stringify({ valid: false, error: 'Invalid, revoked, or suspended API key, or server not authorized' }));
      }
    });
  });
  await new Promise<void>(resolve => keyService.listen(0, '127.0.0.1', resolve));
  const ksPort = (keyService.address() as AddressInfo).port;

  const port = 20000 + Math.floor(Math.random() * 20000);
  baseUrl = `http://127.0.0.1:${port}`;
  mcp = spawn(process.execPath, ['--import', 'tsx', path.join('src', 'http-server.ts')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      MCP_API_KEY,
      KEY_SERVICE_URL: `http://127.0.0.1:${ksPort}/internal/resolve`,
      KEY_SERVICE_TOKEN: SERVER_TOKEN,
      ANALYTICS_DIR: mkdtempSync(path.join(tmpdir(), 'asc-analytics-')),
      PUBLIC_BASE_PATH: '/appstoreconnect',
      // Never pick up the developer's own credentials.
      ASC_ISSUER_ID: '',
      ASC_KEY_ID: '',
      ASC_PRIVATE_KEY: '',
      ASC_DEFAULT_APP: '',
      ASC_VENDOR_NUMBER: '',
      ASC_ALLOW_WRITES: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('http-server did not start');
});

after(async () => {
  mcp?.kill();
  await new Promise<void>(resolve => keyService.close(() => resolve()));
});

function rpc(method: string, params: Record<string, unknown> = {}) {
  return JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
}

async function post(urlPath: string, body: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  });
  const text = await res.text();
  let json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

const hello = rpc('tools/call', { name: 'asc_hello', arguments: { check_connection: false } });

test('health, root and server card are public', async () => {
  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health.status, 'healthy');
  assert.equal(health.keyService, 'configured');
  const card = await (await fetch(`${baseUrl}/.well-known/mcp/server-card.json`)).json();
  assert.equal(card.transport.endpoint, '/appstoreconnect/mcp');
  assert.equal(card.tools.length, ALL_COUNT);
  assert.ok(card.tools.every((t: { name: string }) => t.name.startsWith('asc_')));
  assert.equal(card.tools.filter((t: { requiresWriteAccess: boolean }) => t.requiresWriteAccess).length, ALL_COUNT - READ_COUNT);
  const root = await (await fetch(`${baseUrl}/`)).json();
  assert.equal(root.endpoints.mcp, '/appstoreconnect/mcp/{usr_key}');
});

test('hosted key with writes allowed: all tools, and hello shows the key, default app and vendor number', async () => {
  const list = await post(`/mcp/${WRITE_KEY}`, rpc('tools/list'));
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.result.tools.length, ALL_COUNT);

  const res = await post(`/mcp/${WRITE_KEY}`, hello);
  assert.equal(res.status, 200, res.text);
  const text = res.json.result.content[0].text;
  assert.match(text, /hosted \(mcp-key-service\)/);
  assert.match(text, new RegExp(`API key ${TEST_KEY_ID}`));
  assert.match(text, /Default app:\*\* com\.example\.app/);
  assert.match(text, /Vendor number \(sales and finance reports\):\*\* 85012345/);
  assert.match(text, /Write tools:\*\* on/);
  assert.ok(!text.includes('PRIVATE KEY'), 'the private key never appears in an answer');
});

test('hosted key without writes gets read tools only; ?read_only=true hides writes for any key', async () => {
  const readOnly = await post(`/mcp/${READ_KEY}`, rpc('tools/list'));
  assert.equal(readOnly.json.result.tools.length, READ_COUNT);
  const helloText = (await post(`/mcp/${READ_KEY}`, hello)).json.result.content[0].text;
  assert.match(helloText, /Write tools:\*\* off/);

  const forced = await post(`/mcp/${WRITE_KEY}?read_only=true`, rpc('tools/list'));
  assert.equal(forced.json.result.tools.length, READ_COUNT);
  assert.ok(forced.json.result.tools.every((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint));
  const header = await post(`/mcp/${WRITE_KEY}`, rpc('tools/list'), { 'X-ASC-Read-Only': 'true' });
  assert.equal(header.json.result.tools.length, READ_COUNT);
});

test('hosted key via query, Bearer header or X-API-Key header', async () => {
  assert.equal((await post(`/mcp?api_key=${WRITE_KEY}`, rpc('tools/list'))).status, 200);
  assert.equal((await post('/mcp', rpc('tools/list'), { Authorization: `Bearer ${WRITE_KEY}` })).status, 200);
  assert.equal((await post('/mcp', rpc('tools/list'), { 'X-API-Key': WRITE_KEY })).status, 200);
  assert.equal((await post('/mcp', rpc('tools/list'), { Authorization: `Bearer ${REVOKED_KEY}` })).status, 403);
});

test('revoked keys are 403; a connection without an API key is 502; a broken key is explained by the tools', async () => {
  const revoked = await post(`/mcp/${REVOKED_KEY}`, rpc('tools/list'));
  assert.equal(revoked.status, 403);
  assert.equal(revoked.json.error.data.reason, 'invalid_key');
  assert.match(revoked.json.error.message, /mcpkeys\.techmavie\.digital/);
  const empty = await post(`/mcp/${EMPTY_KEY}`, rpc('tools/list'));
  assert.equal(empty.status, 502);
  assert.match(empty.json.error.message, /Re-save your App Store Connect connection/);
  const broken = await post(`/mcp/${BROKEN_KEY}`, hello);
  assert.equal(broken.status, 200);
  assert.match(broken.json.result.content[0].text, /private key could not be read.*Update your App Store Connect connection/s);
});

test('raw secrets in the URL and non-usr path keys are refused without calling the key service', async () => {
  const beforeCalls = keyServiceCalls;
  const raw = await post('/mcp?api_key=raw-secret', rpc('tools/list'));
  assert.equal(raw.status, 400);
  assert.equal(raw.json.error.data.reason, 'raw_key_not_supported');
  assert.equal((await post('/mcp/not-a-user-key', rpc('tools/list'))).status, 401);
  assert.equal(keyServiceCalls, beforeCalls);
  const none = await post('/mcp', rpc('tools/list'));
  assert.equal(none.status, 401);
  assert.equal(none.json.error.data.reason, 'missing_auth');
});

test('self-hosted mode needs MCP_API_KEY plus credential headers', async () => {
  const wrong = await post('/mcp', rpc('tools/list'), { 'X-API-Key': 'nope', 'X-ASC-Key-Id': TEST_KEY_ID });
  assert.equal(wrong.status, 401);
  const missing = await post('/mcp', rpc('tools/list'), { 'X-API-Key': MCP_API_KEY });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.data.reason, 'missing_config');

  const headers = {
    'X-API-Key': MCP_API_KEY,
    'X-ASC-Issuer-Id': TEST_ISSUER_ID,
    'X-ASC-Key-Id': TEST_KEY_ID,
    // Header values can't hold line breaks: send the .p8 as base64 (or on one line).
    'X-ASC-Private-Key': Buffer.from(TEST_P8).toString('base64'),
    'X-ASC-Default-App': '1234567890',
    'X-ASC-Vendor-Number': '85012345',
  };
  const ok = await post('/mcp', hello, headers);
  assert.equal(ok.status, 200, ok.text);
  const text = ok.json.result.content[0].text;
  assert.match(text, /self-hosted/);
  assert.match(text, new RegExp(`API key ${TEST_KEY_ID}`));
  assert.match(text, /Default app:\*\* 1234567890/);
  assert.equal((await post('/mcp', rpc('tools/list'), headers)).json.result.tools.length, READ_COUNT);
  assert.equal((await post('/mcp', rpc('tools/list'), { ...headers, 'X-ASC-Allow-Writes': 'yes' })).json.result.tools.length, ALL_COUNT);
  const oneLine = await post('/mcp', hello, { ...headers, 'X-ASC-Private-Key': TEST_P8_ONE_LINE });
  assert.match(oneLine.json.result.content[0].text, new RegExp(`API key ${TEST_KEY_ID}`));
});

test('clients that send a minimal Accept header still work', async () => {
  const res = await post(`/mcp/${WRITE_KEY}`, rpc('tools/list'), { accept: 'application/json' });
  assert.equal(res.status, 200, res.text);
});

test('GET and DELETE on /mcp return 405 (stateless server)', async () => {
  assert.equal((await fetch(`${baseUrl}/mcp/${WRITE_KEY}`)).status, 405);
  assert.equal((await fetch(`${baseUrl}/mcp`, { method: 'DELETE' })).status, 405);
});

test('analytics needs the MCP_API_KEY and never contains user keys or raw paths', async () => {
  const upper = await post(`/MCP/${WRITE_KEY}`, rpc('tools/list'));
  assert.equal(upper.status, 200, upper.text);
  await post(`/mcp/${WRITE_KEY}`, hello);
  await fetch(`${baseUrl}/sse/usr_typo_key_should_not_be_stored`);
  await fetch(`${baseUrl}/wp-login.php`);

  assert.equal((await fetch(`${baseUrl}/analytics`)).status, 401);
  const res = await fetch(`${baseUrl}/analytics`, { headers: { 'X-API-Key': MCP_API_KEY } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(!body.includes('usr_'), 'analytics must not contain usr_ keys');
  assert.ok(!body.includes('wp-login'), 'unknown paths must not be stored verbatim');
  assert.ok(body.includes('/mcp/:userKey'));
  assert.ok(body.includes('asc_hello'), 'tool calls are counted');
  assert.equal((await fetch(`${baseUrl}/analytics/dashboard`)).status, 200);
});

test('OAuth discovery and unknown routes return JSON 404s; invalid JSON is a parse error', async () => {
  const oauth = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/appstoreconnect/mcp`);
  assert.equal(oauth.status, 404);
  assert.equal((await oauth.json()).error, 'oauth_metadata_not_supported');
  assert.equal((await fetch(`${baseUrl}/nope`)).status, 404);
  const parse = await post(`/mcp/${WRITE_KEY}`, '{not json');
  assert.equal(parse.status, 400);
  assert.equal(parse.json.error.code, -32700);
});
