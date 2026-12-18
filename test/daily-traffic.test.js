import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import {
  advanceDay, calendar, collectDaily, readMonth, singleDay, validMonth
} from '../src/database/dailyTraffic.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { loadSiteSettings, saveSiteOptions, IMPORTABLE_SITE_FIELDS } from '../src/utils/settings.js';
import { billingUsage, dailyStatus, reportChunks, runDailyTraffic, sendDaily } from '../src/services/dailyTraffic.js';
import { GB } from '../src/utils/traffic.js';
import { buildAgentConfig } from '../src/utils/agentConfig.js';
import { normalizeReportTime, internationalSlots } from '../src/utils/monitorOptions.js';
import { handleDailyTrafficAPI } from '../src/handlers/dashboard.js';
import { saveMetricsHistory } from '../src/database/schema.js';
import { dailySeries, filterOldSlots, splitProbeRows } from '../src/frontend/utils/monitorViews.js';
import { createHistoryTableSql } from '../src/utils/historyFields.js';

const minute = 60000;
const zone = 'Asia/Shanghai';
const zero = Date.parse('2026-12-31T16:00:00Z');
const server = { id: 'a', name: 'A', history_partition_id: 1, timestamp: 0, interface: 'eth0', traffic_limit: '10' };
const settings = { notification_timezone: zone, notification_language: 'zh', daily_report: 'true', daily_report_time: '09:00', tg_bot_token: 'fixture' };
const sample = (offset, rx, tx, extra = {}) => ({
  timestamp: zero + offset * minute, net_rx: rx, net_tx: tx, boot_time: '1000000',
  net_rx_monthly: 2 * GB, net_tx_monthly: GB, ...extra
});
const step = (prev, m, s = server) => advanceDay(prev, s, m, calendar(m.timestamp, zone));

async function d1(t) {
  const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', d1Databases: { DB: 'daily-test' } });
  t.after(() => mf.dispose());
  return mf.getD1Database('DB');
}

test('local dates use calendar boundaries, not elapsed 24h across DST, leap year or new year', () => {
  assert.equal(calendar(zero, zone).day, '2027-01-01');
  assert.equal(calendar(zero, zone).yesterday, '2026-12-31');
  assert.equal(calendar(zero, zone).time, '00:00');
  assert.equal(calendar(Date.parse('2026-03-09T04:30:00Z'), 'America/New_York').yesterday, '2026-03-08');
  assert.equal(calendar(Date.parse('2024-03-01T00:00:00Z'), 'UTC').yesterday, '2024-02-29');
  assert.equal(validMonth('2026-13'), false);
  assert.equal(validMonth('2026-01/../../'), false);
  assert.equal(normalizeReportTime('24:60'), '09:00');
  assert.equal(normalizeReportTime('23:20'), '23:20');
});

test('known zero, unknown, partial, reboots and interface changes remain distinct', () => {
  const first = step(null, sample(120, 50, 10));
  assert.equal(singleDay(first).total, null);
  const idle = step(first, sample(125, 50, 10));
  assert.equal(singleDay(idle).total, 0);
  assert.equal(singleDay(idle).partial, true);
  assert.equal(step(idle, sample(120, 55, 11)), null);
  assert.equal(step(idle, sample(130, null, 15)), null);
  const before = step(idle, sample(130, 65, 16, { net_rx_monthly: 100 * GB }));
  assert.equal(singleDay(before).total, 21);
  const reset = step(before, sample(135, 1, 4));
  assert.equal(singleDay(reset).total, 21);
  const reboot = step(reset, sample(140, 20, 55, { boot_time: '2000000' }));
  assert.equal(singleDay(reboot).total, 21);
  const changed = step(reboot, sample(145, 501, 770, { boot_time: '2000000' }), { ...server, interface: 'eth1' });
  assert.equal(singleDay(changed).total, 21);
});

test('midnight counts a short interval once; long gaps never fill missing days', () => {
  const prev = step(null, sample(-5, 40, 10));
  const row = step(prev, sample(0, 48, 15));
  assert.equal(singleDay(row).total, 13);
  assert.equal(singleDay(row).partial, false);
  assert.equal(singleDay(row, true).partial, true);
  const gap = step(row, sample(1500, 3000, 15));
  assert.equal(singleDay(gap).total, null);
  const valid = step(gap, sample(1505, 3010, 19));
  assert.equal(singleDay(valid).total, 14);
  assert.equal(singleDay(valid).partial, true);
});

test('billing respects max, ul, dl and total, never guesses stale or unconfigured limits', () => {
  for (const [traffic_calc_type, used] of Object.entries({ total: 3, max: 2, dl: 2, ul: 1 })) {
    assert.deepEqual(billingUsage({ ...server, traffic_calc_type }, sample(0, 0, 0), zero),
      { used: used * GB, remaining: (10 - used) * GB });
  }
  assert.equal(billingUsage(server, sample(-180, 0, 0), zero).used, null);
  assert.equal(billingUsage(server, sample(0, 0, 0, { net_tx_monthly: null }), zero).used, null);
  assert.equal(billingUsage({ ...server, traffic_limit: '' }, sample(0, 1, 2), zero).remaining, null);
  assert.equal(billingUsage({ ...server, traffic_limit: 1 }, sample(0, 1, 2), zero).remaining, 0);
});

test('D1 stores a single bounded row per active server/day; missing counters stay null', async t => {
  const db = await d1(t);
  await db.prepare(createHistoryTableSql('metrics_history')).run();
  await saveMetricsHistory(db, 'a', 1, { net_tx: 0, net_rx_monthly: 0 }, '', zero);
  const m = await db.prepare('SELECT * FROM metrics_history').first();
  assert.equal(m.net_rx, null);
  assert.equal(m.net_tx_monthly, null);
  assert.equal(m.net_tx, 0);
  for (const [off, rx, tx] of [[-5,10,6],[0,35,9],[5,36,9],[5,52,37],[4,128,27],[15,38,20]]) {
    const entry = sample(off, rx, tx);
    await collectDaily(db, [server], new Map([['a', entry]]), zone, entry.timestamp);
  }
  const now = zero + 15 * minute;
  const result = await readMonth(db, server, zone, '2027-01', now);
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.rows[0], { day:'2027-01-01', rx:28, tx:14, total:42, partial:false });
  assert.equal((await readMonth(db, { ...server, timestamp: zero }, zone, '2027-01', now)).rows.length, 0);
  assert.equal((await readMonth(db, server, 'UTC', '2027-01', now)).rows.length, 0);
  assert.equal((await readMonth(db, server, zone, '2026-12', now)).rows[0].total, null);
});

test('report sends one aggregate yesterday digest, gated by opt-in, time and atomic per-date claim; no daily alerts', async t => {
  const db = await d1(t);
  const servers = [server, { ...server, id: 'b', name: 'No sample' }];
  const at = zero + 540 * minute;
  const latest = new Map([['a', sample(540, 73, 55)]]);
  const sent = [];
  const send = async (_, msg) => { sent.push(msg); };
  const run = (opts = settings, now = at) => sendDaily(db, opts, servers, latest, now, send);
  await run({ ...settings, daily_report: 'false' });
  await run({ ...settings, tg_bot_token: '' });
  await run(settings, at - minute);
  assert.equal(sent.length, 0);
  for (const [off, rx, tx] of [[-10, 20, 35],[-5, 26, 41]]) {
    const entry = sample(off, rx, tx);
    await collectDaily(db, servers, new Map([['a', entry]]), 'UTC', entry.timestamp);
  }
  await Promise.all([run(), run()]);
  await run(settings, at + minute);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /2026-12-31 \(UTC\)/);
  assert.match(sent[0], /No sample/);
  assert.match(sent[0], /12 B/);
  assert.match(sent[0], /3 GiB/);
  assert.match(sent[0], /7 GiB/);
  assert.doesNotMatch(sent[0], /阈值|超额|fixture/);
  assert.equal((await dailyStatus(db)).state, 'sent');
  await sendDaily(db, settings, servers, latest, at + 86400000, async () => 'fixture-secret');
  const status = await dailyStatus(db);
  assert.equal(status.state, 'failed');
  assert.doesNotMatch(JSON.stringify(status), /fixture-secret/);
});

test('message size bounded for large fleets and no raw credentials in body', () => {
  const rows = Array.from({length:180},(_,i)=> ({name: 'server ' + i, day: null, billing: { used:null, remaining:null }}));
  const chunks = reportChunks(rows, '2026-12-31', settings);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(str => str.length < 3300 && !str.includes('fixture')));
  assert.match(chunks.join('\n'), /server 179/);
});

test('monthly API respects site, hidden server, traffic visibility and date validation', async t => {
  const DB = await d1(t);
  await DB.prepare('CREATE TABLE servers (id TEXT PRIMARY KEY, is_hidden INTEGER, history_partition_id INTEGER)').run();
  await DB.prepare("INSERT INTO servers VALUES ('hidden',1,2),('visible',0,1)").run();
  const sys = { is_public: 'true', show_tf: 'true', notification_timezone: 'UTC' };
  const run = (query, settings = sys) => handleDailyTrafficAPI(new Request('https://example.test/api/traffic/daily?' + query), {DB}, settings);
  assert.equal((await run('id=hidden')).status,404);
  assert.equal((await run('id=visible&month=2026-17')).status,400);
  assert.notEqual((await run('id=visible', { ...sys, is_public:'false' })).status,200);
  assert.notEqual((await run('id=visible', { ...sys, show_tf:'false' })).status,200);
  const visible = { ...server, id: 'visible' };
  for (const [off, rx] of [[-10, 20],[-5, 27]]) {
    const entry = sample(off, rx, 0);
    await collectDaily(DB, [visible], new Map([['visible', entry]]), 'UTC', entry.timestamp);
  }
  const response = await run('id=visible&month=2026-12', { ...sys, notification_timezone: zone });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.zone, 'UTC');
  assert.equal(data.rows[0].total, 7);
});

test('international slots are opt-in and bounded; no extra targets, no reduction of domestic coverage', () => {
  assert.deepEqual(internationalSlots(undefined), []);
  const config = { custom_ct:'ct.example.com', node_1:'jp.example.com', node_3:'hk.example.com', international_nodes:['custom_ct','node_1','node_8','node_1','node_3'] };
  assert.deepEqual(internationalSlots(config.international_nodes), ['node_1','node_3']);
  const current = buildAgentConfig({node_3:'0'}, config, 7);
  assert.equal(current.node_1, config.node_1);
  assert.equal(current.node_3, '');
  assert.equal(current.custom_ct, config.custom_ct);
  assert.equal(buildAgentConfig({}, config, 6).node_1, undefined);
});

test('daily bar series leaves holes, respects leap dates and excludes future days', () => {
  const rows = [{ day:'2024-02-01', rx:0,tx:0,total:0 },{ day:'2024-02-03', rx:7,tx:3,total:10 }];
  const view = dailySeries({month:'2024-02',today:'2024-02-03',rows});
  assert.equal(view.length,3);
  assert.equal(view[0].total,0);
  assert.equal(view[1].total,null);
  assert.equal(view[2].txHeight,30);
  assert.equal(view[2].rxHeight,70);
  assert.equal(dailySeries({month:'2024-02',today:'2024-04-01',rows}).length,29);
});

test('international group is independent of domestic display limit and does not relabel earlier samples', () => {
  const since = { node_1:zero };
  const rows = ['ct','cu','cm','bd','node_1','node_2'].map(key => ({key}));
  const grouped = splitProbeRows(rows, since, 3);
  assert.deepEqual(grouped.local.map(v=>v.key), ['ct','cu','cm']);
  assert.deepEqual(grouped.international.map(v=>v.key), ['node_1']);
  const history = [{timestamp:zero-1,ping_ct:5,ping_node_1:2,loss_node_1:98}, {timestamp:zero,ping_node_1:3,loss_node_1:0}];
  const filtered = filterOldSlots(history, since);
  assert.equal(filtered[0].ping_ct,5);
  assert.equal(filtered[0].ping_node_1,undefined);
  assert.equal(filtered[0].loss_node_1,undefined);
  assert.equal(filtered[1].ping_node_1,3);
  assert.equal(filtered[1].loss_node_1,0);
  assert.equal(history[0].loss_node_1,98);
});

test('D1 settings opt in explicitly, preserve grouping cutoffs and collect from persisted counters without notifications', async t => {
  clearAllCaches();
  t.after(clearAllCaches);
  const db = await d1(t);
  await db.prepare('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)').run();
  await db.prepare('CREATE TABLE servers (id TEXT PRIMARY KEY, history_partition_id INTEGER, sort_order INTEGER)').run();
  await db.prepare("INSERT INTO servers VALUES ('a', 1, 0)").run();
  await db.prepare(createHistoryTableSql('metrics_history')).run();
  await saveSiteOptions(db, { jwt_secret: 'x'.repeat(32), notification_timezone: zone });
  const defaults = await loadSiteSettings(db);
  assert.equal(defaults.daily_report, 'false');
  assert.equal(defaults.daily_report_time, '09:00');
  assert.deepEqual(defaults.international_nodes, []);
  assert.ok(!IMPORTABLE_SITE_FIELDS.includes('daily_report'), 'imports must not initiate external notifications');
  const options = await saveSiteOptions(db, { international_nodes: ['custom_ct','node_2'], node_2:'jp.example.com', daily_report_time:'07:05' });
  const cutoff = options.international_since.node_2;
  assert.ok(cutoff > 0);
  const updated = await saveSiteOptions(db, { node_2_name:'Japan' });
  assert.equal(updated.international_since.node_2, cutoff);
  assert.equal(updated.daily_report_time, '07:05');
  assert.deepEqual(updated.international_nodes, ['node_2']);
  for (const [off, rx, tx] of [[0, 10, 10],[5, 17, 14]]) {
    const m = sample(off,rx,tx);
    await saveMetricsHistory(db,'a',1,m,'',m.timestamp);
    clearAllCaches();
    await runDailyTraffic(db, updated, m.timestamp);
  }
  const result = await readMonth(db, server, 'UTC', '2026-12', zero + 5 * minute);
  assert.equal(result.rows[0]?.total, 11);
  assert.equal((await readMonth(db, server, zone, '2027-01', zero + 5 * minute)).rows.length, 0);
  assert.equal(await dailyStatus(db),null);
});

test('daily report sorts by yesterday total, not billing usage, with unknowns last', () => {
  const rows = [
    {name: 'unknown', day: null, billing: {used: 99999}},
    {name: 'zero', day: {rx: 0, tx: 0, total: 0}, billing: {used: 5000}},
    {name: 'middle', day: {rx: 10, tx: 2, total: 12}, billing: {used: 500}},
    {name: 'top', day: {rx: 5, tx: 100, total: 105, partial: true}, billing: {used: 0}},
    {name: 'tie', day: {rx: 0, tx: 12, total: 12}, billing: {used: 0}}
  ];
  const report = reportChunks(rows, '2026-12-31', settings).join('\n');
  assert.deepEqual([...report.matchAll(/^([a-z]+) · /gm)].map(m => m[1]), ['top', 'middle', 'tie', 'zero', 'unknown']);
  assert.equal(rows[0].name, 'unknown');
});

test('an early local send time waits for the intended UTC day to close', async t => {
  const db = await d1(t);
  const sent = [];
  const at = Date.parse('2027-01-01T16:30:00Z'); // Jan 2 00:30 in Beijing
  const run = now => sendDaily(db, { ...settings, daily_report_time: '00:30' }, [server], new Map(), now,
    async (_, msg) => { sent.push(msg); });
  await run(at);
  assert.equal(sent.length, 0);
  await run(Date.parse('2027-01-02T00:00:00Z'));
  assert.match(sent[0], /昨日 · 2027-01-01 \(UTC\)/);
  assert.equal((await dailyStatus(db)).day, '2027-01-01');
});
