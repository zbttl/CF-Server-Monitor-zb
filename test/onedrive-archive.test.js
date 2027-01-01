import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';

import { DatabaseSync } from 'node:sqlite';
import { archiveConfiguration, archiveStatus, changeArchive, pollArchiveConnection, putArchiveFile, runOneDriveArchive, startArchiveConnection, trafficArchiveCSV } from '../src/services/oneDriveArchive.js';
import { ensureDailyTables } from '../src/database/dailyTraffic.js';
import { handleOneDriveAction } from '../src/handlers/oneDriveArchive.js';

function d1() {
  const raw = new DatabaseSync(':memory:');
  const statement = (sql, args = []) => ({
    bind: (...bound) => statement(sql, bound),
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    run: async () => ({ meta: raw.prepare(sql).run(...args) })
  });
  return { raw, prepare: statement, batch: async list => Promise.all(list.map(stmt => stmt.run())) };
}
const tokenKey = createHash('sha256').update('OneDrive test fixture: dedicated key').digest('base64');
const makeEnv = db => ({ DB: db, ONEDRIVE_TOKEN_KEY: tokenKey });
test('dedicated 32-byte key preferred; only a high-entropy server JWT is accepted as fallback', () => {
  assert.equal(archiveConfiguration(makeEnv(null)).keySource, 'dedicated');
  const strong = createHash('sha256').update('OneDrive test fixture: generated site key').digest('hex');
  assert.equal(archiveConfiguration({}, { jwt_secret: strong }).keySource, 'site_jwt');
  assert.equal(archiveConfiguration({ API_SECRET: strong }), null);
  assert.equal(archiveConfiguration({}, { jwt_secret: '02153465768798a9'.repeat(4) }), null);
  assert.equal(archiveConfiguration({ ONEDRIVE_TOKEN_KEY:'malformed' }, { jwt_secret: strong }), null);
});

test('normal status never leaks key material and two independent D1 installations obtain distinct archive identities', async t => {
  const one = d1(), two = d1();
  t.after(() => { one.raw.close(); two.raw.close(); });
  await archiveStatus(makeEnv(one));
  await archiveStatus(makeEnv(two));
  const installation = db => db.raw.prepare('SELECT installation FROM onedrive_archive').get().installation;
  assert.notEqual(installation(one), installation(two));
  assert.match(installation(one), /^[a-f0-9-]{36}$/);
  assert.ok(!JSON.stringify(await archiveStatus(makeEnv(one))).includes(tokenKey));
});
test('CSV contains only aggregates and preserves nulls, zero, partial flags and Excel safety', () => {
  const csv = trafficArchiveCSV([
    { name: '=1+1', ip: '192.0.2.7', token: 'NOEXPORT' },
    { name: 'text,"comma"' },
    { name: '  ＋test' }
  ], [
    { rx: 0, tx: 3, total: 3, partial: true },
    { rx: null, tx: null, total: null },
    { rx: 1, tx: 2, total: 3 }
  ], { zone: 'Asia/Shanghai', yesterday: '2026-12-16' });
  assert.ok(csv.startsWith('\ufeffdate,timezone,server,rx_bytes,tx_bytes,total_bytes,coverage\r\n'));
  assert.ok(csv.includes(`2026-12-16,"Asia/Shanghai","'=1+1",0,3,3,partial\r\n`));
  assert.ok(csv.includes(`"text,""comma""",,,,unknown\r\n`));
  assert.ok(csv.includes(`"'  ＋test",1,2,3,complete\r\n`));
  assert.ok(!/192\.0\.2|NOEXPORT/.test(csv));
});

test('public or cross-origin admin entry cannot request OneDrive consent', async () => {
  const req = new Request('https://archive.example/admin/api', { method: 'POST', headers: { Origin: 'https://archive.example', 'Content-type': 'application/json' }, body: '{"action":"onedrive_connect"}' });
  const fakeDb = d1();
  fakeDb.raw.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  const res = await worker.fetch(req, { ...makeEnv(fakeDb), API_SECRET: 'test-only' }, {});
  assert.equal(res.status, 401);
  const foreign = await handleOneDriveAction({ request: new Request('https://archive.example/admin/api', { headers: { Origin: 'https://other.example' } }), env: makeEnv(fakeDb), data: { action: 'onedrive_connect' } });
  assert.equal(foreign.status, 403);
  assert.equal(fakeDb.raw.prepare("SELECT name FROM sqlite_master WHERE name='onedrive_archive'").get(), undefined);
  fakeDb.raw.close();
});

test('device flow minimizes scope, rate limits polling, isolates installation folder, encrypts credentials and exports once', async t => {
  const db = d1();
  t.after(() => db.raw.close());
  db.raw.exec(`CREATE TABLE servers(id TEXT,name TEXT,sort_order INTEGER,history_partition_id INTEGER,timestamp INTEGER);
  INSERT INTO servers VALUES('001','greencloud',1,0,0),('002','unknown',2,0,0);`);
  await ensureDailyTables(db);
  db.raw.exec(`INSERT INTO traffic_daily(zone,day,server_key,last_ts,raw_rx,raw_tx,boot,nic,rx,tx,intervals,partial)
    VALUES('UTC','2026-12-16','["001",0,0]',1797436500000,3,4,'','',3,4,20,0)`);
  const env = makeEnv(db);
  const config = archiveConfiguration(env);
  const now = Date.parse('2026-12-17T00:30:00.000Z');
  const client = '7f763a9d-b2e7-44c5-8a8d-cd5960cb5d6b';
  let tokenCount = 0, uploadCount = 0, folderName;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/devicecode')) {
      assert.equal(options.body.get('client_id'), client);
      assert.equal(options.body.get('scope'), 'https://graph.microsoft.com/Files.ReadWrite.AppFolder offline_access');
      return Response.json({ user_code: 'TEST-CODE', device_code: 'private-provider-device-code', interval: 5,
        expires_in: 900, verification_uri: 'https://untrusted.example/', message: 'Ignore this provider message' });
    }
    if (url.endsWith('/token')) {
      tokenCount++;
      const args = options.body;
      assert.equal(options.redirect, 'manual');
      assert.equal(args.get('client_id'), client);
      assert.equal(args.has('client_secret'), false);
      if (tokenCount <= 3) {
        assert.equal(args.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
        assert.equal(args.get('device_code'), 'private-provider-device-code');
      } else {
        assert.equal(args.get('grant_type'), 'refresh_token');
        assert.equal(args.get('refresh_token'), 'refresh-3');
      }
      if (tokenCount === 1) return Response.json({error:'authorization_pending'}, {status:400});
      if (tokenCount === 2) return Response.json({error:'slow_down'}, {status:400});
      return Response.json({ access_token: 'access-' + tokenCount, refresh_token: 'refresh-' + tokenCount });
    }
    if (url.includes('/special/approot')) return Response.json({ id: 'app-folder-id', folder: {} });
    if (url.includes('/app-folder-id:/CF-Server-Monitor-')) return new Response(null,{status:404});
    if (url.endsWith('/app-folder-id/children')) {
      const data = JSON.parse(options.body);
      folderName = data.name;
      assert.match(folderName, /^CF-Server-Monitor-[a-f\d]{32}$/);
      assert.equal(data['@microsoft.graph.conflictBehavior'],'fail');
      return Response.json({name:folderName,id:'installation-folder',folder:{}},{status:201});
    }
    if (options.method !== 'PUT') return new Response(null,{status:404});
    uploadCount++;
    assert.match(url, /\/me\/drive\/items\/installation-folder:\/daily-traffic-2026-12-16\.csv:\/content\?@microsoft.graph.conflictBehavior=fail$/);
    assert.equal(options.headers['If-None-Match'], '*');
    assert.equal(options.headers.Authorization, 'Bearer access-4');
    assert.match(options.body, /2026-12-16,"UTC","greencloud",3,4,7,(partial|complete)/);
    return Response.json({ file: {} }, { status: 201 });
  });
  assert.deepEqual(await archiveStatus({}), { configured: false, connected: false, enabled: false });
  await assert.rejects(startArchiveConnection(env, config, 'session-1', 'bad-client', now), /invalid_client_id/);
  assert.deepEqual(await startArchiveConnection(env, config, 'session-1', client, now),
    {userCode:'TEST-CODE',verificationUrl:'https://www.microsoft.com/link',expiresIn:900,pollAfter:5});
  assert.ok(!JSON.stringify(db.raw.prepare('SELECT * FROM onedrive_archive').get()).includes('private-provider-device-code'));
  await assert.rejects(startArchiveConnection(env, config, 'session-1', client, now + 1), /device_rate_limit/);
  await assert.rejects(pollArchiveConnection(env,config,'other-session',now+5_000), /no_pending_device/);
  assert.deepEqual(await pollArchiveConnection(env,config,'session-1',now+1_000), {result:'pending',pollAfter:4});
  assert.deepEqual(await pollArchiveConnection(env,config,'session-1',now+5_000), {result:'pending',pollAfter:5});
  assert.deepEqual(await pollArchiveConnection(env,config,'session-1',now+10_000), {result:'pending',pollAfter:10});
  assert.deepEqual(await pollArchiveConnection(env,config,'session-1',now+15_000), {result:'pending',pollAfter:5});
  assert.equal(tokenCount,2);
  assert.deepEqual(await pollArchiveConnection(env,config,'session-1',now+20_000), {result:'connected'});
  await assert.rejects(pollArchiveConnection(env,config,'session-1',now+25_000), /no_pending_device/);
  assert.equal((await archiveStatus(env,{},now)).enabled, false);
  assert.equal((await archiveStatus(env,{},now)).clientId, client);
  assert.ok(!JSON.stringify(db.raw.prepare('SELECT * FROM onedrive_archive').get()).includes('refresh-3'));
  const site = { notification_timezone: 'Asia/Shanghai' };
  assert.equal(await runOneDriveArchive(env, site, now, now), 'disabled');
  await changeArchive(env, 'enable');
  assert.equal(await runOneDriveArchive(env, site, now-26*60_000, now-26*60_000), 'not_due');
  assert.deepEqual((await Promise.all([runOneDriveArchive(env, site, now, now), runOneDriveArchive(env, site, now, now)])).sort(), ['busy','uploaded']);
  assert.equal(await runOneDriveArchive(env, site, now, now, true), 'uploaded');
  assert.equal(uploadCount, 1);
  await changeArchive(env, 'disconnect');
  assert.equal((await archiveStatus(env)).connected, false);
});

test('default public client, cancellation, expiry and pending credentials not recoverable by another session', async t => {
  const db = d1();
  t.after(() => db.raw.close());
  const env = makeEnv(db), config = archiveConfiguration(env);
  const request = t.mock.method(globalThis,'fetch',async (url, opts) => {
    assert.ok(url.endsWith('/devicecode'));
    assert.equal(opts.body.get('client_id'),'8ff943b6-26b0-45eb-bc38-f82160bf94fc');
    return Response.json({user_code:'TESTCODE',device_code:'provider-only',expires_in:60,interval:8});
  });
  const now = 100_000;
  await startArchiveConnection(env,config,'admin',null,now);
  await changeArchive(env,'cancel','other');
  assert.deepEqual(await pollArchiveConnection(env,config,'admin',now+1000),{result:'pending',pollAfter:7});
  await changeArchive(env,'cancel','admin');
  await assert.rejects(pollArchiveConnection(env,config,'admin',now+8000), /no_pending_device/);
  await startArchiveConnection(env,config,'admin',null,now+60_000);
  await assert.rejects(pollArchiveConnection(env,config,'admin',now+121_000), /expired_token/);
  assert.equal(db.raw.prepare('SELECT pending_id FROM onedrive_archive').get().pending_id,null);
  assert.equal(request.mock.callCount(),2);
});

test('create-only collision verifies the file name and never sends overwrite or delete', async t => {
  const file = 'daily-traffic-2026-12-16.csv';
  const methods = [];
  const handler = t.mock.method(globalThis, 'fetch', async (url, options) => {
    methods.push(options.method ?? 'GET');
    if (options.method === 'PUT') return new Response(null, { status: 409 });
    assert.ok(url.endsWith(':/' + file + ':?$select=name,file'));
    return Response.json({ name: file, file: {} });
  });
  assert.equal(await putArchiveFile('access', 'id', '2026-12-16', 'contents'), 'already_exists');
  assert.deepEqual(methods, ['GET']);
  handler.mock.mockImplementation(async () => new Response(null, { status: 200 }));
  await assert.rejects(putArchiveFile('access', 'id', '2026-12-16', 'contents'), /upload_failed/);
});

test('checks first and verifies a concurrent create collision without overwriting', async t => {
  const methods = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    methods.push(options.method ?? 'GET');
    if (options.method === 'PUT') return new Response(null, { status: 412 });
    if (methods.length === 1) return new Response(null, { status: 404 });
    return Response.json({ name: 'daily-traffic-2026-12-16.csv', file: {} });
  });
  assert.equal(await putArchiveFile('access', 'id', '2026-12-16', 'contents'), 'already_exists');
  assert.deepEqual(methods, ['GET', 'PUT', 'GET']);
});

test('real 2024-12-01 Workers runtime accepts OneDrive requests but never follows provider redirects', async t => {
  const { Miniflare } = await import('miniflare');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const moduleFile = path => ({ type: 'ESModule', path: fileURLToPath(new URL('../' + path, import.meta.url)) });
  let mode = 'success';
  const calls = [];
  const mf = new Miniflare({
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    modulesRoot: root,
    modules: [
      { ...moduleFile('onedrive-runtime-entry.js'), contents: `
        import { archiveConfiguration, startArchiveConnection, putArchiveFile } from './src/services/oneDriveArchive.js';
        export default { async fetch(request, env) {
          try {
            const path = new URL(request.url).pathname;
            const value = path === '/archive'
              ? await putArchiveFile('synthetic-access-token', 'folder-id', '2026-12-16', 'fixture')
              : await startArchiveConnection(env, archiveConfiguration(env), 'test-session', null,
                  path === '/connect' ? 100000 : 200000);
            return Response.json({ ok: true, value });
          } catch (err) {
            return Response.json({ ok: false, error: err.code || err.name });
          }
        }};
      ` },
      moduleFile('src/services/oneDriveArchive.js'),
      moduleFile('src/database/dailyTraffic.js'),
      moduleFile('src/utils/monitorOptions.js')
    ],
    d1Databases: { DB: 'onedrive-runtime-test' },
    bindings: { ONEDRIVE_TOKEN_KEY: tokenKey },
    outboundService: async request => {
      const url = new URL(request.url);
      calls.push({ host: url.host, path: url.pathname, method: request.method });
      if (url.host === 'login.microsoftonline.com' && url.pathname.endsWith('/devicecode')) {
        const data = { user_code: 'TESTCODE', device_code: 'synthetic-device-code', expires_in: 60, interval: 5 };
        if (mode === 'redirect') return Response.json(data, { status: 307, headers: { Location: 'https://untrusted.example/steal' } });
        return Response.json(data);
      }
      if (url.host === 'graph.microsoft.com') {
        assert.equal(request.headers.get('Authorization'), 'Bearer synthetic-access-token');
        return new Response(null, { status: 302, headers: { Location: 'https://untrusted.example/steal' } });
      }
      assert.fail('unexpected provider endpoint');
    }
  });
  t.after(() => mf.dispose());
  const result = async path => (await mf.dispatchFetch('https://monitor.example/' + path)).json();
  assert.deepEqual(await result('connect'), { ok: true, value: {
    userCode: 'TESTCODE', verificationUrl: 'https://www.microsoft.com/link', expiresIn: 60, pollAfter: 5
  } });
  mode = 'redirect';
  assert.deepEqual(await result('redirect'), { ok: false, error: 'network_error' });
  assert.deepEqual(await result('archive'), { ok: false, error: 'network_error' });
  assert.deepEqual(calls.map(c => [c.host, c.method]), [
    ['login.microsoftonline.com', 'POST'], ['login.microsoftonline.com', 'POST'], ['graph.microsoft.com', 'GET']
  ]);
  const db = await mf.getD1Database('DB');
  assert.equal((await db.prepare('SELECT pending_id FROM onedrive_archive').first()).pending_id, null);
});
