/**
 * Acceptance test — management-only reconciliation desk.
 *
 * 1. The desk is admin-only: operators/tenants cannot preview or correct.
 * 2. Previews never write; they expose signed counters, derived surfaces and
 *    verification flags for unsupported variances.
 * 3. Corrections require a reason, explicit confirmation, and a verification
 *    note when flags exist.
 * 4. A correction writes an audited `reconciliation_correction` row carrying
 *    tenant_code + actor + before/after, which makes signed counters
 *    authoritative for the matching cycle only.
 * 5. Invalid/unsafe fields and amounts are rejected.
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
    // this is the kind of gap the desk must FLAG rather than silently absorb.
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
    check((await call('POST', `/tenants/${CODE}/correct`, { patch: { arrears: 1 }, reason: 'signed management correction', confirmed: true }, opsToken)).status === 403,
      '1b. operator cannot apply a correction');

    // 2. Read-only preview.
    let r = await call('GET', `/tenants/${CODE}/preview`, null, adminToken);
    check(r.status === 200 && r.json.management_only === true && r.json.period === '2026-11',
      '2. admin preview shows the signed cycle', r.status);
    check(Array.isArray(r.json.flags) && r.json.flags.some((f) => f.code === 'receipt_variance'),
      '2b. unsupported receipt variance is flagged, not absorbed', r.json.flags);
    check(r.json.requires_verification_note === true,
      '2c. flagged preview requires a verification note');
    check(money(r.json.before.closing_balance) === 39200 && money(r.json.before.payments_received) === 1000,
      '2d. preview mirrors the current authoritative arithmetic', r.json.before);

    // 3. What-if preview does not write.
    const patch = { rent_paid_this_month: 40000, advance_rent_balance: 0, advance_rent_until: null };
    r = await call('POST', `/tenants/${CODE}/preview`, { patch, reason: 'Signed November receipt covers full rent' }, adminToken);
    check(r.status === 200 && money(r.json.after.closing_balance) === 0,
      '3. what-if preview shows the corrected zero balance', r.status);
    const untouched = (await query(`SELECT rent_paid_this_month::text p, advance_rent_balance::text a FROM tenants WHERE tenant_code=$1`, [CODE])).rows[0];
    check(money(untouched.p) === 800 && money(untouched.a) === 800,
      '3b. preview made no database writes', untouched);

    // 4. Unsafe inputs are rejected.
    check((await call('POST', `/tenants/${CODE}/correct`, { patch: { deposit_paid: 999999 }, reason: 'signed management correction', confirmed: true }, adminToken)).status === 400,
      '4. non-reconciliation fields are rejected');
    check((await call('POST', `/tenants/${CODE}/correct`, { patch: { arrears: -5 }, reason: 'signed management correction', confirmed: true }, adminToken)).status === 400,
      '4b. negative amounts are rejected');
    check((await call('POST', `/tenants/${CODE}/correct`, { patch, reason: 'short', confirmed: true }, adminToken)).status === 400,
      '4c. a substantive reason is required');

    // 5. Flags block an unexplained correction.
    r = await call('POST', `/tenants/${CODE}/correct`, { patch, reason: 'Signed November receipt covers full rent', confirmed: true }, adminToken);
    check(r.status === 422 && r.json.flags?.some((f) => f.code === 'receipt_variance'),
      '5. flagged correction is held for verification', r.status);

    // 6. Signed correction.
    r = await call('POST', `/tenants/${CODE}/correct`, {
      patch, reason: 'Signed management correction: original receipt 800 plus 39,200 cleared rent',
      verification_note: 'Receipt ZZDKMP1 verified against bank statement; remaining rent cleared from audited November settlement.',
      confirmed: true,
    }, adminToken);
    check(r.status === 200 && r.json.ok === true, '6. audited correction applied', r.status);
    check(money(r.json.invoice.closing_balance) === 0 && money(r.json.statement.outstanding_balance) === 0,
      '6b. invoice and statement agree at zero', r.json);

    const audit = (await query(
      `SELECT * FROM audit_log WHERE action='reconciliation_correction' AND details::jsonb->>'tenant_code'=$1`, [CODE]
    )).rows.map((row) => ({ ...row, details: typeof row.details === 'string' ? JSON.parse(row.details) : row.details }));
    check(audit.length === 1 && audit[0].actor === admin.username
      && audit[0].details.previous_value.rent_paid_this_month === 800
      && audit[0].details.corrected_value.rent_paid_this_month === 40000
      && !!audit[0].details.verification_note,
    '6c. one audited correction records actor, reason, before/after and verification', audit.length);

    r = await call('GET', `/tenants/${CODE}/audit`, null, adminToken);
    check(r.status === 200 && r.json.corrections.length === 1,
      '6d. audit history is visible to management', r.status);

    // 7. Authority is cycle-scoped: another cycle must not inherit the counters.
    check((await store.countersAuthoritativeForCycle(await store.getTenant(CODE), '2026-12')) === false,
      '7. signed counters do not become authoritative for a different cycle');
    check((await store.countersAuthoritativeForCycle(await store.getTenant(CODE), '2026-11')) === true,
      '7b. signed counters are authoritative for the matching cycle');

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
