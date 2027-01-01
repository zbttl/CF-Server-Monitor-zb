import { calendar, readYesterday, TRAFFIC_TIMEZONE } from '../database/dailyTraffic.js';

const LOGIN = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPE = 'https://graph.microsoft.com/Files.ReadWrite.AppFolder offline_access';
const DEFAULT_CLIENT_ID = '8ff943b6-26b0-45eb-bc38-f82160bf94fc';
const VERIFICATION_URL = 'https://www.microsoft.com/link';
const encoder = new TextEncoder();
const TABLE = 'onedrive_archive';
const ready = new WeakSet();
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const MIN_INTERVAL = 5;

export class ArchiveError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function archiveConfiguration(env, site = {}) {
  try {
    // Prefer a dedicated Worker Secret. Reject malformed overrides rather
    // than falling back. Otherwise only accept the server-only 32-byte hex
    // format used by the monitor's persisted CSPRNG-generated JWT secret.
    if (env.ONEDRIVE_TOKEN_KEY !== undefined) {
      const root = bytes(env.ONEDRIVE_TOKEN_KEY);
      if (root.length !== 32 || new Set(root).size < 12) return null;
      return { material: root, keySource: 'dedicated' };
    }
    const secret = site.jwt_secret;
    if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/i.test(secret) ||
      /^(.{1,16})\1+$/.test(secret) || new Set(secret.toLowerCase()).size < 12) return null;
    const material = Uint8Array.from(secret.match(/../g), pair => parseInt(pair, 16));
    if (new Set(material).size < 20) return null;
    return { material, keySource: 'site_jwt' };
  } catch (_) { return null; }
}

async function ensure(db) {
  if (ready.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
    installation TEXT NOT NULL, client_id TEXT, tokens TEXT, requested_at INTEGER,
    pending_id TEXT, pending_client TEXT, pending_session TEXT, pending_code TEXT,
    pending_until INTEGER, pending_interval INTEGER, poll_next INTEGER, poll_until INTEGER,
    lease TEXT, lease_until INTEGER, last_day TEXT, last_zone TEXT, last_result TEXT,
    last_error TEXT, last_attempt INTEGER
  )`).run();
  await db.prepare(`INSERT OR IGNORE INTO ${TABLE}(id,installation) VALUES(1,?)`)
    .bind(crypto.randomUUID()).run();
  ready.add(db);
}
const row = (db) => db.prepare(`SELECT * FROM ${TABLE} WHERE id=1`).first();
const update = (db, sql, args = []) => db.prepare(`UPDATE ${TABLE} SET ${sql}`).bind(...args).run();
const clearPending = `pending_id=NULL,pending_client=NULL,pending_session=NULL,pending_code=NULL,
  pending_until=NULL,pending_interval=NULL,poll_next=NULL,poll_until=NULL`;

function base64(bytes) { return btoa(String.fromCharCode(...bytes)); }
function bytes(value) { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
function base64Url(value) { return base64(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function random(size) { return crypto.getRandomValues(new Uint8Array(size)); }
const digest = async text => base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));

async function key(config, installation) {
  const root = await crypto.subtle.importKey('raw', config.material, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(installation),
    info: encoder.encode('cfsm/onedrive-archive/v2/' + config.keySource)
  }, root, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(config, installation, clientId, purpose, value) {
  const iv = random(12);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(clientId + ':' + purpose) },
    await key(config, installation), encoder.encode(value)
  );
  return base64(iv) + '.' + base64(new Uint8Array(encrypted));
}
async function unseal(config, installation, clientId, purpose, combined) {
  try {
    const [nonce, payload] = combined.split('.');
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes(nonce), additionalData: encoder.encode(clientId + ':' + purpose) },
      await key(config, installation), bytes(payload)
    );
    return new TextDecoder().decode(data);
  } catch (_) { throw new ArchiveError('credential_unavailable'); }
}

export async function archiveStatus(env, site, now = Date.now()) {
  const config = archiveConfiguration(env, site);
  if (!config) return { configured: false, connected: false, enabled: false };
  await ensure(env.DB);
  const r = await row(env.DB);
  if (r.pending_id && r.pending_until <= now) {
    await update(env.DB, clearPending + ' WHERE id=1 AND pending_id=? AND pending_until<=?', [r.pending_id, now]);
  }
  return {
    configured: true, connected: !!r.tokens, enabled: !!r.enabled,
    clientId: r.client_id === DEFAULT_CLIENT_ID ? null : r.client_id,
    lastDay: r.last_day, lastZone: r.last_zone, lastResult: r.last_result,
    lastError: r.last_error, lastAttempt: r.last_attempt
  };
}

export async function startArchiveConnection(env, config, session, requestedClient = null, now = Date.now()) {
  const clientId = requestedClient === null || requestedClient === '' ? DEFAULT_CLIENT_ID : requestedClient;
  if (typeof clientId !== 'string' || !UUID.test(clientId)) throw new ArchiveError('invalid_client_id');
  await ensure(env.DB);
  const pending = await row(env.DB);
  const id = base64Url(random(18));
  const sessionHash = await digest(session);
  const claimed = await update(env.DB, `pending_id=?,pending_client=?,pending_session=?,pending_code=NULL,poll_next=NULL,poll_until=NULL,
    pending_interval=NULL,pending_until=?,requested_at=? WHERE id=1 AND (requested_at IS NULL OR requested_at<=?)`,
    [id, clientId, sessionHash, now + 30_000, now, now - 30_000]);
  if (!claimed.meta.changes) throw new ArchiveError('device_rate_limit');
  try {
    const response = await call(LOGIN + '/devicecode', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, scope: SCOPE })
    });
    const data = await providerJson(response, 'device_start_failed');
    if (!response.ok || !/^[A-Z0-9-]{4,16}$/.test(data?.user_code || '') ||
        typeof data?.device_code !== 'string' || !data.device_code || data.device_code.length > 8192 ||
        !Number.isFinite(data?.expires_in) || data.expires_in <= 0) throw new ArchiveError('device_start_failed');
    const requestedInterval = Number(data.interval ?? MIN_INTERVAL);
    if (!Number.isFinite(requestedInterval) || requestedInterval > 900) throw new ArchiveError('device_start_failed');
    const interval = Math.max(MIN_INTERVAL, Math.ceil(requestedInterval));
    const expiresIn = Math.floor(Math.min(data.expires_in, 900));
    // Never return provider text, links, or device_code; the private admin
    // view links to one fixed Microsoft page and displays only its own short code.
    const saved = await update(env.DB, `pending_code=?,pending_until=?,pending_interval=?,poll_next=?
      WHERE id=1 AND pending_id=? AND pending_session=?`, [
      await seal(config, pending.installation, clientId, 'device', data.device_code),
      now + expiresIn * 1000, interval, now + interval * 1000, id, sessionHash]);
    if (!saved.meta.changes) throw new ArchiveError('device_cancelled');
    return { userCode: data.user_code, verificationUrl: VERIFICATION_URL, expiresIn, pollAfter: interval };
  } catch (error) {
    await update(env.DB, clearPending + ' WHERE id=1 AND pending_id=?', [id]);
    throw error;
  }
}

async function providerJson(response, fallback) {
  try { return await response.json(); } catch (_) { throw new ArchiveError(fallback); }
}

const call = async (url, init) => {
  try {
    // Workers on the deployed compatibility date do not support redirect: 'error'.
    // Manual mode still prevents OAuth secrets and Graph credentials being forwarded.
    const response = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(12_000) });
    if (response.status >= 300 && response.status < 400) throw new ArchiveError('network_error');
    return response;
  } catch (_) { throw new ArchiveError('network_error'); }
};

async function token(clientId, grant) {
  const response = await call(LOGIN + '/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, ...grant })
  });
  const data = await providerJson(response, 'token_failed');
  if (!response.ok) {
    const expected = ['authorization_pending','slow_down','authorization_declined','expired_token','bad_verification_code'];
    const issue = data?.error === 'invalid_grant' ? 'reconnect_required' :
      expected.includes(data?.error) ? data.error : 'token_failed';
    throw new ArchiveError(issue);
  }
  if (typeof data?.access_token !== 'string' || !data.access_token || typeof data?.refresh_token !== 'string' || !data.refresh_token) {
    throw new ArchiveError('token_failed');
  }
  return { access: data.access_token, refresh: data.refresh_token };
}

async function graph(path, access, options = {}) {
  return call(GRAPH + path, {
    ...options,
    headers: { ...options.headers, Authorization: 'Bearer ' + access, Accept: 'application/json' }
  });
}

async function appFolder(access) {
  const response = await graph('/me/drive/special/approot?$select=id,folder', access);
  if (!response.ok) throw new ArchiveError(response.status === 401 || response.status === 403 ? 'folder_permission' : 'folder_failed');
  let data;
  try { data = await response.json(); } catch (_) { throw new ArchiveError('folder_failed'); }
  if (!data?.folder || typeof data.id !== 'string' || !data.id) throw new ArchiveError('folder_failed');
  return data.id;
}

async function installationFolder(access, installation) {
  if (!UUID.test(installation)) throw new ArchiveError('folder_failed');
  const root = await appFolder(access);
  const name = 'CF-Server-Monitor-' + installation.replace(/-/g, '');
  const parent = '/me/drive/items/' + encodeURIComponent(root);
  const getFolder = async () => {
    const response = await graph(parent + ':/' + name + ':?$select=id,name,folder', access);
    if (response.status === 404) return null;
    if (!response.ok) throw new ArchiveError('folder_failed');
    const data = await providerJson(response, 'folder_failed');
    if (!data?.folder || data.name !== name || typeof data.id !== 'string' || !data.id) throw new ArchiveError('folder_failed');
    return data.id;
  };
  const existing = await getFolder();
  if (existing) return existing;
  const created = await graph(parent + '/children', access, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' })
  });
  if (created.status === 409 || created.status === 412) {
    const winner = await getFolder();
    if (winner) return winner;
  }
  if (created.status !== 201) throw new ArchiveError('folder_failed');
  const data = await providerJson(created, 'folder_failed');
  if (!data?.folder || data.name !== name || typeof data.id !== 'string' || !data.id) throw new ArchiveError('folder_failed');
  return data.id;
}

export async function pollArchiveConnection(env, config, session, now = Date.now()) {
  await ensure(env.DB);
  const sessionHash = await digest(session);
  const pending = await row(env.DB);
  const { pending_id: id, pending_client: clientId, installation } = pending;
  if (!id || pending.pending_session !== sessionHash) throw new ArchiveError('no_pending_device');
  if (pending.pending_until <= now) {
    await update(env.DB, clearPending + ' WHERE id=1 AND pending_id=?', [id]);
    throw new ArchiveError('expired_token');
  }
  if (!pending.pending_code) return { result: 'pending', pollAfter: MIN_INTERVAL };
  const wait = Math.max(pending.poll_next || 0, pending.poll_until || 0);
  if (wait > now) return { result: 'pending', pollAfter: Math.ceil((wait - now) / 1000) };
  const interval = pending.pending_interval;
  const claim = await update(env.DB, `poll_until=?,poll_next=? WHERE id=1 AND pending_id=?
    AND pending_session=? AND pending_until>? AND poll_next<=? AND (poll_until IS NULL OR poll_until<=?)`,
    [now + 60_000, now + interval * 1000, id, sessionHash, now, now, now]);
  if (!claim.meta.changes) return { result: 'pending', pollAfter: interval };
  try {
    const device = await unseal(config, installation, clientId, 'device', pending.pending_code);
    const result = await token(clientId, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device });
    // Validate minimum-scope access before accepting the new connection.  The
    // installation subfolder is only created on explicit/manual or enabled export.
    await appFolder(result.access);
    const saved = await update(env.DB, clearPending + `,client_id=?,tokens=?,enabled=0,last_day=NULL,last_zone=NULL,
      last_result=NULL,last_error=NULL,last_attempt=NULL,lease=NULL,lease_until=NULL WHERE id=1 AND pending_id=?`,
    [clientId, await seal(config, installation, clientId, 'refresh', result.refresh), id]);
    if (!saved.meta.changes) throw new ArchiveError('device_cancelled');
    return { result: 'connected' };
  } catch (error) {
    const issue = error instanceof ArchiveError ? error.code : 'archive_failed';
    if (['authorization_pending', 'slow_down', 'network_error'].includes(issue)) {
      const next = issue === 'slow_down' ? interval + 5 : interval;
      await update(env.DB, 'poll_until=NULL,poll_next=?,pending_interval=? WHERE id=1 AND pending_id=?',
        [now + next * 1000, next, id]);
      return { result: 'pending', pollAfter: next };
    }
    await update(env.DB, clearPending + ' WHERE id=1 AND pending_id=?', [id]);
    throw error;
  }
}

export async function changeArchive(env, action, session) {
  await ensure(env.DB);
  if (action === 'cancel') {
    await update(env.DB, clearPending + ' WHERE id=1 AND pending_session=?', [await digest(session)]);
  } else if (action === 'disconnect') {
    await update(env.DB, clearPending + `,enabled=0,client_id=NULL,tokens=NULL,lease=NULL,lease_until=NULL,last_error=NULL WHERE id=1`);
  } else if (action === 'pause') {
    await update(env.DB, 'enabled=0 WHERE id=1');
  } else if (action === 'enable') {
    const result = await update(env.DB, 'enabled=1 WHERE id=1 AND tokens IS NOT NULL');
    if (!result.meta.changes) throw new ArchiveError('not_connected');
  }
}

function labels(value) {
  let s = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');
  if (/^[\s\p{Cf}]*[=+\-@＝＋－＠]/u.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
const numeric = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
export function trafficArchiveCSV(servers, days, date) {
  return '\ufeff' + [
    'date,timezone,server,rx_bytes,tx_bytes,total_bytes,coverage',
    ...servers.map((server, index) => {
      const d = days[index];
      const values = [numeric(d?.rx), numeric(d?.tx), numeric(d?.total)];
      return [date.yesterday, labels(date.zone), labels(server.name), ...values, values.includes('') ? 'unknown' : d.partial ? 'partial' : 'complete'].join(',');
    })
  ].join('\r\n') + '\r\n';
}

export async function putArchiveFile(access, folder, day, body) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ArchiveError('invalid_date');
  const file = 'daily-traffic-' + day + '.csv';
  const item = '/me/drive/items/' + encodeURIComponent(folder) + ':/' + file + ':';
  async function existingFile() {
    const existing = await graph(item + '?$select=name,file', access);
    if (existing.status === 404) return false;
    if (existing.ok) {
      let data;
      try { data = await existing.json(); } catch (_) { throw new ArchiveError('upload_failed'); }
      if (data?.file && data.name === file) return true;
    }
    throw new ArchiveError('upload_failed');
  }
  // Avoid touching an existing file even if a provider ignores conditional PUT.
  if (await existingFile()) return 'already_exists';
  const url = item + '/content?@microsoft.graph.conflictBehavior=fail';
  const response = await graph(url, access, {
    method: 'PUT', headers: { 'Content-Type': 'text/csv; charset=utf-8', 'If-None-Match': '*' }, body
  });
  if (response.status === 201) return 'uploaded';
  if ((response.status === 409 || response.status === 412) && await existingFile()) return 'already_exists';
  throw new ArchiveError('upload_failed');
}

export async function runOneDriveArchive(env, site, now = Date.now(), scheduledTime = now, manual = false) {
  const config = archiveConfiguration(env, site);
  if (!config) return 'unconfigured';
  const date = calendar(now, TRAFFIC_TIMEZONE);
  if (date.time < '00:20') {
    if (manual) throw new ArchiveError('day_closing');
    return 'not_due';
  }
  const clock = calendar(scheduledTime, date.zone).time;
  if (!manual && (date.time > '04:30' || !['00', '30'].includes(clock.slice(3)))) return 'not_due';
  await ensure(env.DB);
  const current = await row(env.DB);
  if (current.pending_id && current.pending_until <= now) {
    await update(env.DB, clearPending + ' WHERE id=1 AND pending_id=? AND pending_until<=?', [current.pending_id, now]);
  }
  if (!current.enabled && !manual) return 'disabled';
  if (!current.tokens) {
    if (manual) throw new ArchiveError('not_connected');
    return 'not_connected';
  }
  if (current.last_day === date.yesterday && current.last_zone === date.zone) return current.last_result;
  const lease = base64Url(random(18));
  const claim = await update(env.DB, `lease=?,lease_until=?,last_attempt=?,last_error=NULL
    WHERE id=1 AND tokens=? AND (lease_until IS NULL OR lease_until<?)
      AND (last_day IS NULL OR last_day<>? OR last_zone<>?) AND (enabled=1 OR ?=1)`,
  [lease, now + 2 * 60_000, now, current.tokens, now, date.yesterday, date.zone, manual ? 1 : 0]);
  if (!claim.meta.changes) return 'busy';
  try {
    const { results: servers } = await env.DB.prepare(
      'SELECT id,name,history_partition_id,timestamp FROM servers ORDER BY sort_order,id'
    ).all();
    if (!servers.length) throw new ArchiveError('no_servers');
    const summaries = await readYesterday(env.DB, servers, date);
    const refresh = await unseal(config, current.installation, current.client_id, 'refresh', current.tokens);
    const result = await token(current.client_id, { grant_type: 'refresh_token', refresh_token: refresh, scope: SCOPE });
    const saved = await update(env.DB, 'tokens=? WHERE id=1 AND lease=? AND (enabled=1 OR ?=1)',
      [await seal(config, current.installation, current.client_id, 'refresh', result.refresh), lease, manual ? 1 : 0]);
    if (!saved.meta.changes) return 'cancelled';
    const folder = await installationFolder(result.access, current.installation);
    const stillActive = await row(env.DB);
    if (stillActive.lease !== lease || (!manual && !stillActive.enabled)) return 'cancelled';
    const delivery = await putArchiveFile(result.access, folder, date.yesterday, trafficArchiveCSV(servers, summaries, date));
    await update(env.DB,
      'last_day=?,last_zone=?,last_result=?,last_error=NULL WHERE id=1 AND lease=?',
      [date.yesterday, date.zone, delivery, lease]);
    return delivery;
  } catch (error) {
    const issue = error instanceof ArchiveError ? error.code : 'export_failed';
    await update(env.DB,
      'last_error=?,enabled=CASE WHEN ?=1 THEN 0 ELSE enabled END WHERE id=1 AND lease=?',
      [issue, ['reconnect_required', 'credential_unavailable', 'folder_permission'].includes(issue) ? 1 : 0, lease]);
    if (manual) throw new ArchiveError(issue);
    return issue;
  } finally {
    await update(env.DB, 'lease=NULL,lease_until=NULL WHERE id=1 AND lease=?', [lease]);
  }
}
