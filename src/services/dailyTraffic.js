import { GB, getTrafficUsageBytes, normalizeTrafficLimitGb } from '../utils/traffic.js';
import { counterBytes, normalizeReportTime } from '../utils/monitorOptions.js';
import { calendar, collectDaily, ensureDailyTables, readYesterday, TRAFFIC_TIMEZONE } from '../database/dailyTraffic.js';
import { getLatestMetricsForAllServers } from '../database/schema.js';
import { getAllServers } from '../utils/cache.js';
import { hasNotificationTarget, sendNotification } from './notification.js';

const messages = {
  zh: ['每日流量报告', '昨日', '本账期已用', '剩余', '部分', '未知'],
  'zh-TW': ['每日流量報告', '昨日', '本帳期已用', '剩餘', '部分', '未知'],
  en: ['Daily traffic', 'Yesterday', 'Cycle used', 'Left', 'partial', 'unknown'],
  es: ['Tráfico diario', 'Ayer', 'Uso del ciclo', 'Restante', 'parcial', 'desconocido'],
  fr: ['Trafic quotidien', 'Hier', 'Cycle utilisé', 'Restant', 'partiel', 'inconnu'],
  ja: ['日次通信量', '昨日', '期間使用量', '残り', '一部', '不明'],
  id: ['Lalu lintas harian', 'Kemarin', 'Pemakaian siklus', 'Sisa', 'sebagian', 'tidak diketahui']
};

export function billingUsage(server, m, now) {
  const rx = counterBytes(m?.net_rx_monthly);
  const tx = counterBytes(m?.net_tx_monthly);
  if (rx === null || tx === null || !Number.isFinite(m?.timestamp) || m.timestamp > now ||
      now - m.timestamp > 15 * 60000) return { used: null, remaining: null };
  const used = getTrafficUsageBytes(rx, tx, server.traffic_calc_type);
  const limit = normalizeTrafficLimitGb(server.traffic_limit) * GB;
  return { used, remaining: limit ? Math.max(0, limit - used) : null };
}

function size(bytes) {
  if (bytes == null) return '—';
  const level = Math.min(5, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${Number((bytes / 1024 ** level).toFixed(2))} ${['B','KiB','MiB','GiB','TiB','PiB'][level]}`;
}

export function reportChunks(rows, day, settings) {
  const [, yesterday, cycle, left, partial, unknown] = messages[settings.notification_language] || messages.en;
  const header = `${yesterday} · ${day} (${TRAFFIC_TIMEZONE})`;
  const chunks = [];
  let chunk = header;
  const ranked = [...rows].sort((a, b) => (b.day?.total ?? -1) - (a.day?.total ?? -1));
  for (const {name, day: d, billing} of ranked) {
    const label = String(name).replace(/[\r\n\t]/g, ' ').slice(0, 80);
    const usage = d?.total == null ? unknown :
      `↓ ${size(d.rx)} ↑ ${size(d.tx)} Σ ${size(d.total)}${d.partial ? ' (' + partial + ')' : ''}`;
    const line = `\n\n${label} · ${usage}\n${cycle} ${size(billing.used)} · ${left} ${size(billing.remaining)}`;
    if (chunk.length + line.length > 2900) {
      chunks.push(chunk);
      chunk = header;
    }
    chunk += line;
  }
  if (chunk !== header) chunks.push(chunk);
  return chunks;
}

export async function dailyStatus(db) {
  await ensureDailyTables(db);
  return db.prepare('SELECT day,state,attempted_at,delivered,chunks FROM traffic_daily_send ORDER BY attempted_at DESC LIMIT 1').first();
}

function due(settings, date) {
  return settings.daily_report === 'true' && hasNotificationTarget(settings)
    && date.time >= normalizeReportTime(settings.daily_report_time);
}

// Use the notification calendar to choose one report date per local day,
// but only read that date after its UTC day has closed.
function dueReportDate(settings, now) {
  const local = calendar(now, settings.notification_timezone);
  if (!due(settings, local)) return null;
  const utc = calendar(now, TRAFFIC_TIMEZONE);
  if (local.yesterday > utc.yesterday) return null;
  return { ...utc, yesterday: local.yesterday };
}

async function claimed(db, date) {
  await ensureDailyTables(db);
  return db.prepare('SELECT 1 FROM traffic_daily_send WHERE day=?').bind(date.yesterday).first();
}

// At most one attempt per report date, including concurrent cron invocations.
// An ambiguous network error may already have delivered a chunk: never replay
// it automatically. Save only counts/state, never provider errors or secrets.
export async function sendDaily(db, settings, servers, latest, now, send = sendNotification) {
  const date = dueReportDate(settings, now);
  if (!servers.length || !date) return;
  const days = await readYesterday(db, servers, date);
  const chunks = reportChunks(servers.map((s, i) => ({
    name: s.name || s.id, day: days[i], billing: billingUsage(s, latest.get(s.id), now)
  })), date.yesterday, settings);
  const lock = await db.prepare(`INSERT OR IGNORE INTO traffic_daily_send
    (day,state,attempted_at,chunks) VALUES (?,'sending',?,?)`).bind(date.yesterday, now, chunks.length).run();
  if (lock.meta?.changes !== 1) return;

  const [event] = messages[settings.notification_language] || messages.en;
  let delivered = 0;
  try {
    for (const chunk of chunks) {
      const error = await send(settings, chunk, { event, count: servers.length, emoji: '📊' });
      if (error) break;
      delivered++;
    }
  } catch {
    // Record the partial delivery below. Do not log provider URLs or tokens.
  }
  const state = delivered === chunks.length ? 'sent' : 'failed';
  await db.prepare('UPDATE traffic_daily_send SET state=?,delivered=? WHERE day=?')
    .bind(state, delivered, date.yesterday).run();
  if (state === 'failed') console.error('[Daily traffic] notification incomplete', date.yesterday, delivered, chunks.length);
}

export async function runDailyTraffic(db, settings, now, scheduledTime = now) {
  // Keep five-minute sampling on the UTC clock, even if notifications change.
  const collect = new Date(scheduledTime).getUTCMinutes() % 5 === 0;
  const date = dueReportDate(settings, now);
  const notify = date && !(await claimed(db, date));
  if (!collect && !notify) return;

  const servers = await getAllServers(db);
  if (!servers.length) return;
  const latest = await getLatestMetricsForAllServers(db);
  if (collect) await collectDaily(db, servers, latest, TRAFFIC_TIMEZONE, now);
  if (notify) await sendDaily(db, settings, servers, latest, now);
}
