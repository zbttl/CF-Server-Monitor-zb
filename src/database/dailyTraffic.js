import { counterBytes } from '../utils/monitorOptions.js';

// Persist a stable day boundary independently of notification preferences.
export const TRAFFIC_TIMEZONE = 'UTC';

const MINUTE = 60_000;
const MAX_GAP = 15 * MINUTE;
const DAY_MS = 86400000;
const serverKey = s => JSON.stringify([s.id, Number(s.history_partition_id || 0), Number(s.timestamp || 0)]);

// Compile the IANA formatter once per zone in this isolate. Calendar arithmetic
// happens on the local date string, not on 24-hour offsets across DST.
let currentZone, clock;
export function calendar(timestamp, zone) {
  if (!clock || zone !== currentZone) {
    clock = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit'
    });
    currentZone = zone;
  }
  const p = Object.fromEntries(clock.formatToParts(timestamp).map(({type, value}) => [type, value]));
  const day = `${p.year}-${p.month}-${p.day}`;
  const previous = new Date(Date.parse(day) - DAY_MS).toISOString().slice(0, 10);
  return { zone, day, yesterday: previous, time: `${p.hour}:${p.minute}` };
}

export const validMonth = month => /^\d{4}-(0[1-9]|1[0-2])$/.test(month);

const initialized = new WeakSet();
export async function ensureDailyTables(db) {
  if (initialized.has(db)) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS traffic_daily (
      zone TEXT NOT NULL, day TEXT NOT NULL, server_key TEXT NOT NULL,
      last_ts INTEGER NOT NULL, raw_rx REAL NOT NULL, raw_tx REAL NOT NULL,
      boot TEXT, nic TEXT, rx REAL NOT NULL, tx REAL NOT NULL, intervals INTEGER NOT NULL,
      partial INTEGER NOT NULL, PRIMARY KEY (zone, day, server_key)
    ) WITHOUT ROWID`),
    db.prepare(`CREATE TABLE IF NOT EXISTS traffic_daily_send (
      day TEXT PRIMARY KEY, state TEXT NOT NULL, attempted_at INTEGER NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0, chunks INTEGER NOT NULL
    )`)
  ]);
  initialized.add(db);
}

// Assign a short crossing interval to its end day, exactly once. Counters
// before the first baseline, during a reset or spanning a missing day are
// never attributed to an arbitrary day. Zero is meaningful only with a pair.
export function advanceDay(prev, server, metrics, date) {
  const raw_rx = counterBytes(metrics?.net_rx);
  const raw_tx = counterBytes(metrics?.net_tx);
  const last_ts = Number(metrics?.timestamp);
  if (raw_rx === null || raw_tx === null || !Number.isFinite(last_ts) ||
      last_ts <= 0 || (prev && prev.last_ts >= last_ts)) return null;

  const same = prev?.day === date.day;
  const boot = String(metrics.boot_time || '');
  const nic = String(server.interface || '');
  const gap = prev ? last_ts - prev.last_ts : Infinity;
  const canBridge = prev && (same || (prev.day === date.yesterday && gap <= MAX_GAP));
  const changed = prev && ((boot && prev.boot && boot !== prev.boot) || nic !== prev.nic);
  const valid = canBridge && !changed && raw_rx >= prev.raw_rx && raw_tx >= prev.raw_tx;
  const incomplete = (same && prev.partial) || gap > MAX_GAP || !valid;
  return {
    zone: date.zone, day: date.day, server_key: serverKey(server),
    last_ts, raw_rx, raw_tx, boot, nic,
    rx: (same ? prev.rx : 0) + (valid ? raw_rx - prev.raw_rx : 0),
    tx: (same ? prev.tx : 0) + (valid ? raw_tx - prev.raw_tx : 0),
    intervals: (same ? prev.intervals : 0) + (valid ? 1 : 0),
    partial: incomplete ? 1 : 0
  };
}

export function singleDay(row, closed = false) {
  if (!row) return null;
  const partial = !!row.partial || (closed && calendar(row.last_ts, row.zone).time < '23:45');
  const measured = row.intervals > 0;
  return {
    day: row.day, rx: measured ? row.rx : null, tx: measured ? row.tx : null,
    total: measured ? row.rx + row.tx : null, partial
  };
}

function upsert(db, row) {
  return db.prepare(`INSERT INTO traffic_daily
    (zone,day,server_key,last_ts,raw_rx,raw_tx,boot,nic,rx,tx,intervals,partial)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(zone,day,server_key) DO UPDATE SET
      last_ts=excluded.last_ts, raw_rx=excluded.raw_rx, raw_tx=excluded.raw_tx,
      boot=excluded.boot, nic=excluded.nic, rx=excluded.rx, tx=excluded.tx,
      intervals=excluded.intervals, partial=excluded.partial
    WHERE excluded.last_ts > traffic_daily.last_ts`).bind(
    row.zone, row.day, row.server_key, row.last_ts, row.raw_rx, row.raw_tx,
    row.boot, row.nic, row.rx, row.tx, row.intervals, row.partial
  );
}

export async function collectDaily(db, servers, latest, zone, now) {
  await ensureDailyTables(db);
  const date = calendar(now, zone);
  const {results} = await db.prepare(`SELECT * FROM traffic_daily
    WHERE zone=? AND day BETWEEN ? AND ? ORDER BY day`).bind(zone, date.yesterday, date.day).all();
  const previous = new Map(results.map(row => [row.server_key, row]));
  const writes = [];
  for (const s of servers) {
    const m = latest.get(s.id);
    if (!m || !Number.isFinite(m.timestamp) || m.timestamp > now || now - m.timestamp > MAX_GAP) continue;
    const row = advanceDay(previous.get(serverKey(s)), s, m, calendar(m.timestamp, zone));
    if (row) writes.push(upsert(db, row));
  }
  if (date.time === '00:10') {
    const cutoff = new Date(Date.parse(date.day) - 400 * DAY_MS).toISOString().slice(0, 10);
    writes.push(db.prepare('DELETE FROM traffic_daily WHERE day < ?').bind(cutoff));
    writes.push(db.prepare('DELETE FROM traffic_daily_send WHERE day < ?').bind(cutoff));
  }
  for (let i = 0; i < writes.length; i += 25) await db.batch(writes.slice(i, i + 25));
}

export async function readMonth(db, server, zone, selectedMonth, now = Date.now()) {
  await ensureDailyTables(db);
  const today = calendar(now, zone).day;
  const month = selectedMonth || today.slice(0, 7);
  // Equality on all three primary-key columns: at most 31 lookups,
  // not a range scan over every server in the requested month.
  const dates = Array.from({ length: 31 }, (_, i) => month + '-' + String(i + 1).padStart(2, '0'));
  const {results} = await db.prepare(`SELECT day,zone,rx,tx,intervals,partial,last_ts
    FROM traffic_daily WHERE zone=? AND day IN (${dates.map(() => '?').join(',')}) AND server_key=?
    ORDER BY day DESC`).bind(zone, ...dates, serverKey(server)).all();
  return { today, zone, month, rows: results.map(row => singleDay(row, row.day !== today)) };
}

export async function readYesterday(db, servers, date) {
  await ensureDailyTables(db);
  const {results} = await db.prepare('SELECT * FROM traffic_daily WHERE zone=? AND day=?')
    .bind(date.zone, date.yesterday).all();
  const rows = new Map(results.map(row => [row.server_key, row]));
  return servers.map(server => singleDay(rows.get(serverKey(server)), true));
}
