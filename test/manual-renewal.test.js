import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { generateToken } from '../src/middleware/auth.js';
import * as billing from '../src/utils/serverBilling.js';

test('manual renewal advances exactly one configured billing cycle', () => {
  assert.equal(typeof billing.manualRenewalDate, 'function');
  assert.equal(billing.manualRenewalDate('2027-01-31', 'month'), '2027-02-28');
  assert.equal(billing.manualRenewalDate('2028-01-31', 'month'), '2028-02-29');
  assert.equal(billing.manualRenewalDate('2027-01-31', 'thirty_days'), '2027-03-02');
  assert.equal(billing.manualRenewalDate('2027-01-01', 'year'), '2028-01-01');
  assert.equal(billing.manualRenewalDate('2027-01-01', 'week'), '2027-01-08');
  assert.equal(billing.manualRenewalDate('2027-02-30', 'month'), null);
  assert.equal(billing.manualRenewalDate('', 'month'), null);
  assert.equal(billing.manualRenewalDate('2027-01-01', 'unknown'), null);
});

test('authenticated manual renewal is date-only, rejects stale or duplicate requests', async () => {
  const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("OK"); } }', d1Databases: { DB: 'manual-renewal-test' } });
  try {
    const db = await mf.getD1Database('DB');
    await db.prepare('CREATE TABLE servers (id TEXT PRIMARY KEY, expire_date TEXT, billing_cycle TEXT, auto_renewal TEXT, name TEXT, traffic_limit TEXT)').run();
    const id = '11111111-1111-4111-8111-111111111111';
    await db.prepare('INSERT INTO servers VALUES (?, ?, ?, ?, ?, ?)').bind(id, '2027-01-31', 'month', '0', 'keep', '200').run();
    const sys = { username: 'admin' };
    const env = { DB: db };
    const token = await generateToken(env, sys);
    const request = (data, authorized = true) => handleAdminAPI(new Request('https://monitor.example.com/admin/api', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorized ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ action: 'manual_renew', id, expected_expire_date: '2027-01-31', expected_billing_cycle: 'month', ...data })
    }), env, sys);
    assert.equal((await request({}, false)).status, 401);
    assert.equal((await request({ expected_billing_cycle: 'year' })).status, 409);
    const results = await Promise.all([request({}), request({})]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const success = results.find(r => r.status === 200);
    assert.equal((await success.json()).expire_date, '2027-02-28');
    const row = await db.prepare('SELECT * FROM servers WHERE id = ?').bind(id).first();
    assert.deepEqual(row, { id, expire_date: '2027-02-28', billing_cycle: 'month', auto_renewal: '0', name: 'keep', traffic_limit: '200' });
    assert.equal((await request({})).status, 409);
    await db.prepare("UPDATE servers SET auto_renewal='1' WHERE id=?").bind(id).run();
    assert.equal((await request({ expected_expire_date: '2027-02-28' })).status, 409);
    await db.prepare("UPDATE servers SET auto_renewal='0', expire_date='' WHERE id=?").bind(id).run();
    assert.equal((await request({ expected_expire_date: '' })).status, 400);
    assert.equal((await request({ id: '22222222-2222-4222-8222-222222222222' })).status, 404);
  } finally { await mf.dispose(); }
});
