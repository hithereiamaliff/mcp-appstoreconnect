/**
 * Analytics tests: the four listing steps, the status walk and creating a
 * report request, against a fake App Store Connect. The report files live on
 * Amazon S3 and are never downloaded: the fake throws on any host but Apple's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_TOOLS } from '../src/index.js';
import { APP_ID, appleError, connect, CREDENTIALS, fakeApple, json, resource } from './helpers.js';

const S3_URL = 'https://asp-us-west-2.s3.us-west-2.amazonaws.com/segment-1.csv.gz?X-Amz-Signature=abc&X-Amz-Expires=300';

const request = (id: string, accessType: string, stopped = false) => resource('analyticsReportRequests', id, { accessType, stoppedDueToInactivity: stopped });
const report = (id: string, name: string, category: string) => resource('analyticsReports', id, { name, category });
const instance = (id: string, granularity: string, processingDate: string) => resource('analyticsReportInstances', id, { granularity, processingDate });

test('the analytics tools are read-only except creating a request', () => {
  const tools = ALL_TOOLS.filter(t => t.group === 'analytics');
  assert.deepEqual(tools.map(t => t.name), [
    'asc_list_analytics_report_requests',
    'asc_list_analytics_reports',
    'asc_list_analytics_report_instances',
    'asc_list_analytics_report_segments',
    'asc_get_analytics_status',
    'asc_create_analytics_report_request',
  ]);
  assert.deepEqual(tools.filter(t => !t.annotations.readOnlyHint).map(t => t.name), ['asc_create_analytics_report_request']);
  assert.equal(tools.find(t => t.name === 'asc_create_analytics_report_request')!.annotations.destructiveHint, false);
});

test('report requests, reports and instances are listed step by step, with IDs encoded in the path', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: () => json({ data: [request('req-1', 'ONGOING'), request('req-2', 'ONE_TIME_SNAPSHOT', true)], meta: { paging: { total: 2 } } }),
    'GET /v1/analyticsReportRequests/req/1/reports': () => json({ data: [report('r-1', 'App Store Downloads', 'COMMERCE')] }),
    'GET /v1/analyticsReports/r-1/instances': () => json({ data: [instance('i-1', 'DAILY', '2026-12-08')], links: { next: 'https://api.appstoreconnect.apple.com/v1/analyticsReports/r-1/instances?cursor=Mg' } }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const requests = await call('asc_list_analytics_report_requests', { access_type: 'ONGOING' });
  assert.equal(requests.isError, false, requests.text);
  assert.equal(apple.apiCalls()[0].query.get('filter[accessType]'), 'ONGOING');
  assert.match(requests.text, /\| req-1 \| ONGOING \| no \|/);
  assert.match(requests.text, /\| req-2 \| ONE_TIME_SNAPSHOT \| yes \|/);
  const requestsJson = await call('asc_list_analytics_report_requests', { response_format: 'json' });
  assert.equal(requestsJson.json.report_requests.length, 2);
  assert.equal(requestsJson.json.total, 2);

  const reports = await call('asc_list_analytics_reports', { report_request_id: 'req/1', category: 'COMMERCE', name: 'App Store Downloads', response_format: 'json' });
  assert.equal(reports.isError, false, reports.text);
  const reportsCall = apple.calls('GET', /reports$/)[0];
  assert.equal(reportsCall.rawPath, '/v1/analyticsReportRequests/req%2F1/reports', 'the ID is one encoded path segment');
  assert.equal(reportsCall.query.get('filter[category]'), 'COMMERCE');
  assert.equal(reportsCall.query.get('filter[name]'), 'App Store Downloads');
  assert.deepEqual(reports.json.reports, [{ id: 'r-1', name: 'App Store Downloads', category: 'COMMERCE' }]);

  const instances = await call('asc_list_analytics_report_instances', { report_id: 'r-1', granularity: 'DAILY', processing_date: '2026-12-08' });
  const instancesCall = apple.calls('GET', /instances$/)[0];
  assert.equal(instancesCall.query.get('filter[granularity]'), 'DAILY');
  assert.equal(instancesCall.query.get('filter[processingDate]'), '2026-12-08');
  assert.match(instances.text, /\| 2026-12-08 \| DAILY \| i-1 \|/);
  assert.match(instances.text, /page_token: "Mg"/);
  assert.equal((await call('asc_list_analytics_report_instances', { report_id: 'r-1', processing_date: '8 Dec' })).isError, true);
  await close();
});

test('report files are listed with their size and short-lived link, and never downloaded', async () => {
  const apple = fakeApple({
    'GET /v1/analyticsReportInstances/i-1/segments': () =>
      json({ data: [resource('analyticsReportSegments', 's-1', { checksum: 'abc123', sizeInBytes: 12_800, url: S3_URL })] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_list_analytics_report_segments', { instance_id: 'i-1' });
  assert.equal(md.isError, false, md.text);
  assert.match(md.text, /1\. \*\*s-1\*\*, 12\.5 KB compressed, checksum `abc123`: \[download link\]\(https:\/\/asp-us-west-2/);
  assert.match(md.text, /expire within minutes/);
  assert.match(md.text, /does not download them/);
  const js = await call('asc_list_analytics_report_segments', { instance_id: 'i-1', response_format: 'json' });
  assert.deepEqual(js.json.segments, [{ id: 's-1', sizeInBytes: 12_800, checksum: 'abc123', url: S3_URL }]);
  assert.match(js.json.note, /pre-signed Amazon S3/);
  assert.ok(apple.requests.every(r => r.host === 'api.appstoreconnect.apple.com'), 'only Apple\'s API was called');
  assert.equal(apple.requests.length, 2);
  await close();
});

test('the status walk: no request means nothing is collected', async () => {
  const apple = fakeApple({ [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: () => json({ data: [] }) });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const md = await call('asc_get_analytics_status');
  assert.match(md.text, /no analytics report requests/);
  assert.match(md.text, /asc_create_analytics_report_request/);
  const js = await call('asc_get_analytics_status', { response_format: 'json' });
  assert.deepEqual([js.json.requests, js.json.reports, js.json.instances], [0, 0, 0]);
  await close();
});

test('the status walk counts reports and instances, skips FRAMEWORK_USAGE and keeps going while nothing is found', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: () => json({ data: [request('req-1', 'ONGOING')] }),
    'GET /v1/analyticsReportRequests/req-1/reports': () =>
      json({
        data: [
          report('r-air', 'AirPlay Sessions', 'FRAMEWORK_USAGE'),
          report('r-eng', 'App Store Discovery and Engagement', 'APP_STORE_ENGAGEMENT'),
          report('r-dl', 'App Store Downloads', 'COMMERCE'),
          report('r-crash', 'App Crashes', 'APP_USAGE'),
        ],
      }),
    'GET /v1/analyticsReports/r-air/instances': () => json({ data: [] }),
    'GET /v1/analyticsReports/r-eng/instances': () => json({ data: [] }),
    'GET /v1/analyticsReports/r-dl/instances': () => json({ data: [instance('i-1', 'DAILY', '2026-12-01'), instance('i-2', 'DAILY', '2026-12-08')] }),
    'GET /v1/analyticsReports/r-crash/instances': () => json({ data: [instance('i-3', 'DAILY', '2026-11-20')] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const js = await call('asc_get_analytics_status', { max_reports_probed: 1, response_format: 'json' });
  assert.equal(js.isError, false, js.text);
  assert.equal(js.json.requests, 1);
  assert.deepEqual(js.json.access_types, ['ONGOING']);
  assert.equal(js.json.reports, 3);
  assert.equal(js.json.framework_usage_reports_left_out, 1);
  assert.equal(js.json.reports_probed, 2, 'the first report had nothing, so the walk went on, and stopped once data was found');
  assert.equal(js.json.instances, 2);
  assert.equal(js.json.earliest_instance_date, '2026-12-01');
  assert.equal(js.json.latest_instance_date, '2026-12-08');
  assert.deepEqual(js.json.by_category.COMMERCE, { reports: 1, instances: 2 });
  const notes = js.json.notes.join(' ');
  assert.match(notes, /PROCESSING dates/);
  assert.match(notes, /1 of 3 reports were not checked/);
  assert.match(notes, /no ONE_TIME_SNAPSHOT request/);
  assert.equal(apple.calls('GET', /r-air\/instances$/).length, 0, 'FRAMEWORK_USAGE reports are not checked');
  assert.equal(apple.calls('GET', /r-crash\/instances$/).length, 0);

  const md = await call('asc_get_analytics_status', { include_framework_usage: true });
  assert.match(md.text, /\| COMMERCE \| 1 \| 2 \|/);
  assert.match(md.text, /\| FRAMEWORK_USAGE \| 1 \| 0 \|/);
  await close();
});

test('a real zero: every report checked and none has instances', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: () => json({ data: [request('req-1', 'ONGOING'), request('req-2', 'ONE_TIME_SNAPSHOT')] }),
    'GET /v1/analyticsReportRequests/req-1/reports': () => json({ data: [report('r-1', 'App Store Downloads', 'COMMERCE')] }),
    'GET /v1/analyticsReportRequests/req-2/reports': () => json({ data: [report('r-2', 'App Store Downloads', 'COMMERCE')] }),
    'GET /v1/analyticsReports/r-1/instances': () => json({ data: [] }),
    'GET /v1/analyticsReports/r-2/instances': () => json({ data: [] }),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const js = await call('asc_get_analytics_status', { max_reports_probed: 1, response_format: 'json' });
  assert.equal(js.json.instances, 0);
  assert.equal(js.json.reports_probed, 2);
  assert.match(js.json.notes.join(' '), /real zero/);
  assert.ok(!js.json.notes.join(' ').includes('ONE_TIME_SNAPSHOT request'), 'a snapshot exists');
  await close();
});

test('creating a report request: sent once, and never a second active ONGOING one', async () => {
  let existing = [request('req-1', 'ONGOING')];
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: () => json({ data: existing }),
    'POST /v1/analyticsReportRequests': req => json({ data: { type: 'analyticsReportRequests', id: 'req-new', attributes: req.json.data.attributes } }, 201),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });

  const dup = await call('asc_create_analytics_report_request', { access_type: 'ONGOING' });
  assert.equal(dup.isError, false, dup.text);
  assert.match(dup.text, /already has an active ONGOING analytics report request \(ID req-1\)/);
  assert.equal(apple.writes().length, 0);

  const snapshot = await call('asc_create_analytics_report_request', { access_type: 'ONE_TIME_SNAPSHOT' });
  assert.match(snapshot.text, /✅ Created an analytics report request \(ONE_TIME_SNAPSHOT\)/);
  assert.match(snapshot.text, /"id": "req-new"/);
  const post = apple.calls('POST', /analyticsReportRequests$/)[0];
  assert.deepEqual(post.json, {
    data: { type: 'analyticsReportRequests', attributes: { accessType: 'ONE_TIME_SNAPSHOT' }, relationships: { app: { data: { type: 'apps', id: APP_ID } } } },
  });

  // A request Apple stopped for inactivity doesn't count: a new ONGOING one is created.
  existing = [request('req-1', 'ONGOING', true)];
  const restarted = await call('asc_create_analytics_report_request', { access_type: 'ONGOING' });
  assert.match(restarted.text, /✅ Created an analytics report request \(ONGOING\)/);
  assert.equal(apple.writes().length, 2);

  assert.equal((await call('asc_create_analytics_report_request', {})).isError, true, 'the access type must be chosen');
  await close();
});

test('a refused or failed creation is explained, and the tool is hidden without writes', async () => {
  const apple = fakeApple({
    [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: () => json({ data: [] }),
    'POST /v1/analyticsReportRequests': () => appleError(409, 'ENTITY_ERROR', 'You already have such an entity'),
  });
  const { call, close } = await connect({ fetchImpl: apple.fetch });
  const refused = await call('asc_create_analytics_report_request', { access_type: 'ONGOING' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Apple refused the change/);
  await close();

  const readOnly = await connect({ connection: { credentials: CREDENTIALS, defaultApp: APP_ID, allowWrites: false } });
  const names = (await readOnly.client.listTools()).tools.map(t => t.name);
  assert.ok(names.includes('asc_get_analytics_status'));
  assert.ok(!names.includes('asc_create_analytics_report_request'));
  await readOnly.close();
});
