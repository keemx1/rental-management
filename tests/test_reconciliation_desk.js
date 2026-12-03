/**
 * Acceptance test — management-only reconciliation desk (Dec 2026 simplification).
 *
 * 1. The desk is admin-only: operators cannot open it.
 * 2. The read-only Open Case preview still exposes the current signed counters,
 *    derived surfaces and verification flags — nothing is written.
 * 3. The old parallel "signed-counter correction" is REMOVED: /tenants/:code/correct
 *    and the patch what-if preview no longer exist. Approve & Save
 *    (POST /units/:code/save) is the single correction write path — there is no
 *    second signed correction and no extra correction screen.
 * 4. Signed counters remain authoritative for the matching rent cycle only.
 *
 * Fixtures: house 999972, tenant ZZDK-D1, removed afterwards. No messages,
 * no documents, no genuine tenant data touched.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999972';
const CODE = 'ZZDK-D1';
const OPS_USER = 'zzdk-ops';
const BASE = '/api/reconciliation';

let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : '')); }
};
const money = (v) => Number(v || 0);

async function cleanup() {
  for (const [sql, params] of [
    [`DELETE FROM invoice_payment_links WHERE payment_id IN (SELECT id FROM payments WHERE tenant_code = $1)`, [CODE]],
    [`DELETE FROM audit_log WHERE entity_id = $1 OR details::text LIKE '%ZZDK%'`, [CODE]],
    [`DELETE FROM payments WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenants WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM houses WHERE paybill_number = $1`, [HOUSE]],
    [`DELETE FROM users WHERE username = $1`, [OPS_USER]],
  ]) {
    try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

(async () => {
  await cleanup();
  let srv;
  try {
    await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
      VALUES ($1,'ZZDK House',2,'Occupied') ON CONFLICT (paybill_number) DO NOTHING`, [HOUSE]);

    await store.createTenant({
      tenant_code: CODE, name: 'ZZDK Desk Tenant', phone_number: '+254700000987',
      property_name: 'ZZDK House', house_id: HOUSE, rent_amount: 40000,
      deposit_amount: 40000, deposit_paid: 40000, rent_due_date: '2026-11-05', status: 'Paid',
    });
    await query(`UPDATE tenants SET rent_paid_this_month = 800, arrears = 0, credit_balance = 0,
      advance_rent_balance = 800, advance_rent_until = '2026-11-30',
      garbage_fee_amount = 200, garbage_fee_paid = 200,
      water_charge_amount = 0, water_charge_paid = 0, opening_advance_rent = 0
      WHERE tenant_code = $1`, [CODE]);

    // A genuine cycle receipt that does not reconcile to the signed counters —
    // the kind of gap the read-only preview must FLAG rather than silently absorb.
    await query(
      `INSERT INTO payments (tenant_code, amount, overpayment_amount, payment_date, status,
         payment_type, receipt_number, mpesa_reference, billing_period, payment_mode)
       VALUES ($1, 800, 800, '2026-11-06', 'Approved', 'rent', 'ZZDK-RCT-1', 'ZZDKMP1', '2026-11', 'M-Pesa')`,
      [CODE]
    );

    // ── HTTP harness ───────────────────────────────────────────────────────
    const app = express();
    app.use(express.json());
    app.use(BASE, require('../backend/routes/reconciliation'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = srv.address().port;
    const admin = (await query(`SELECT id, username, role FROM users WHERE role='admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
    check(!!admin, 'fixture: admin user exists');
    const adminToken = jwt.sign({ sub: admin.id, username: admin.username, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '20m' });
    await query(`INSERT INTO users (username, password_hash, display_name, role, is_active) VALUES ($1,'x','ZZDK Operator','operator',true)`, [OPS_USER]);
    const ops = (await query(`SELECT id, username, role FROM users WHERE username=$1`, [OPS_USER])).rows[0];
    const opsToken = jwt.sign({ sub: ops.id, username: ops.username, role: 'operator' }, process.env.JWT_SECRET, { expiresIn: '20m' });

    const call = async (method, p, body, token) => {
      const res = await fetch(`http://127.0.0.1:${port}${BASE}${p}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null; try { json = await res.json(); } catch (_) {}
      return { status: res.status, json };
    };

    // 1. Management-only gate.
    check((await call('GET', `/tenants/${CODE}/preview`, null, opsToken)).status === 403,
      '1. operator cannot open the reconciliation desk');

    // 2. Read-only Open Case preview (unchanged by the simplification).
    let r = await call('GET', `/tenants/${CODE}/preview`, null, adminToken);
    check(r.status === 200 && r.json.management_only === true && r.json.period === '2026-11',
      '2. admin preview shows the signed cycle', r.status);
    check(Array.isArray(r.json.flags) && r.json.flags.some((f) => f.code === 'receipt_variance'),
      '2b. unsupported receipt variance is flagged, not absorbed', r.json.flags);
    check(money(r.json.before.closing_balance) === 39200 && money(r.json.before.payments_received) === 1000,
      '2c. preview mirrors the current authoritative arithmetic', r.json.before);

    // 3. The parallel "signed correction" write path is gone.
    const gone = await call('POST', `/tenants/${CODE}/correct`,
      { patch: { arrears: 1 }, reason: 'signed management correction', confirmed: true }, adminToken);
    check(gone.status === 404 || gone.status === 405,
      '3. /tenants/:code/correct (second signed correction) is removed', gone.status);
    const gonePreview = await call('POST', `/tenants/${CODE}/preview`,
      { patch: { rent_paid_this_month: 40000 } }, adminToken);
    check(gonePreview.status === 404 || gonePreview.status === 405,
      '3b. the legacy patch what-if preview is removed', gonePreview.status);

    // 4. Signed counters are cycle-scoped: write the audit row the same way the
    //    Reconcile Desk save does, then assert the authority is cycle-limited.
    await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
      VALUES ($1, 'reconciliation_correction', 'tenant', $2, $3)`,
      [admin.username, CODE, JSON.stringify({ tenant_code: CODE, period: '2026-11', reason: 'desk fixture correction' })]);
    check((await store.countersAuthoritativeForCycle(await store.getTenant(CODE), '2026-12')) === false,
      '4. signed counters do not become authoritative for a different cycle');
    check((await store.countersAuthoritativeForCycle(await store.getTenant(CODE), '2026-11')) === true,
      '4b. signed counters are authoritative for the matching cycle');

    console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
    if (fail) console.log('FAILED: ' + failures.join(' | '));
  } catch (e) {
    console.error('STOPPED:', e);
    fail++;
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    await cleanup();
  }
  process.exit(fail ? 1 : 0);
})();
