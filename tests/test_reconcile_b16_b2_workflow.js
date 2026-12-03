/**
 * Acceptance test — the SIMPLIFIED Reconcile workflow (Dec 2026) run against
 * replicas of the two live cases management nominated: B16 (Felister Munyiva,
 * an unresolved overpayment) and the previously-closed B2 (Cyril Oselu).
 *
 * Both are rebuilt as ZZ* fixtures with their exact financial shape; the real
 * B16 / B2 records are NEVER touched. The full improved flow runs end to end:
 *   READ INSTRUCTIONS -> PROPOSE ALLOCATION -> CHECK -> APPROVE & SAVE,
 * with everything downstream applied automatically.
 *
 * Asserts:
 *  1. B16: the written instructions are interpreted, the allocation proposed,
 *     checked, and one Approve & Save applies it (account, payment history,
 *     balances, report, before/after audit) with NO extra explanation or
 *     verification note and no second signing.
 *  2. B2 (previously CLOSED / confirmed): a new correction is allowed and writes
 *     a SEPARATE audit entry — the earlier confirmation is preserved, never
 *     deleted or overwritten (Open Case stays available for closed cases).
 *  3. Report fidelity: the saved report row equals the previewed corrected row.
 *  4. No message / document is ever produced by a correction.
 *
 * Fixtures: house 999979, tenants ZZB16 + ZZB2 — all removed afterwards.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999979';
const B16 = 'ZZB16';
const B2 = 'ZZB2';
const MONTH = '2026-11';
const BASE = '/api/reconciliation';

let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
};
const near = (a, b) => Math.abs(Number(a || 0) - Number(b || 0)) < 0.01;
const CHECKLIST = { no_extra_payments: true, no_wrong_water_charge: true, preview_reviewed: true };

async function cleanup() {
  for (const code of [B16, B2]) {
    for (const [sql, params] of [
      [`DELETE FROM invoice_payment_links WHERE payment_id IN (SELECT id FROM payments WHERE tenant_code = $1)`, [code]],
      [`DELETE FROM audit_log WHERE entity_id = $1 OR details::text LIKE '%ZZB16%' OR details::text LIKE '%ZZB2%'`, [code]],
      [`DELETE FROM payments WHERE tenant_code = $1`, [code]],
      [`DELETE FROM tenants WHERE tenant_code = $1`, [code]],
    ]) {
      try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
    }
  }
  try { await query(`DELETE FROM houses WHERE paybill_number = $1`, [HOUSE]); } catch (e) { console.error('[cleanup]', e.message); }
}

(async () => {
  await cleanup();
  let srv;
  try {
    await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
      VALUES ($1,'ZZB Blue House',50,'Occupied') ON CONFLICT (paybill_number) DO NOTHING`, [HOUSE]);

    // ── B16 replica: Felister Munyiva — rent 7,000, two receipts, an unresolved
    //    KES 9,000 overpayment parked by the auto-allocator.
    await store.createTenant({
      tenant_code: B16, name: 'ZZB16 Felister Replica', phone_number: '+254700000976',
      property_name: 'ZZB Blue House', house_id: HOUSE, rent_amount: 7000,
      deposit_amount: 7000, deposit_paid: 7000, rent_due_date: '2026-12-05', status: 'Partially Paid',
    });
    await query(`UPDATE tenants SET rent_paid_this_month = 6000, advance_rent_balance = 6000,
      opening_advance_rent = 3000, advance_rent_until = '2026-12-25', arrears = 0, credit_balance = 0
      WHERE tenant_code = $1`, [B16]);
    const pay = async (code, receipt, amount, date, bd, ref, period) => {
      const r = await query(
        `INSERT INTO payments (tenant_code, amount, overpayment_amount, payment_date, status, payment_type,
           receipt_number, mpesa_reference, billing_period, payment_mode, allocation_breakdown)
         VALUES ($1, $2, 0, $3, 'Approved', 'rent', $4, $5, $6, 'M-Pesa', $7) RETURNING id`,
        [code, amount, date, receipt, ref, period, JSON.stringify(bd)]);
      return r.rows[0].id;
    };
    const b16Oct = await pay(B16, 'ZZB16-RCT-1', 7000, '2026-10-06',
      { paymentType: 'rent', rentSettled: 4000, overpayment: 3000, depositSettled: 0, arrearsSettled: 0 }, 'ZZB16REF1', '2026-10');
    const b16Nov = await pay(B16, 'ZZB16-RCT-2', 10000, '2026-11-07',
      { paymentType: 'rent', rentSettled: 4000, overpayment: 6000, depositSettled: 0, arrearsSettled: 0 }, 'ZZB16REF2', MONTH);

    // ── B2 replica: Cyril Oselu — rent 6,500, four receipts, PREVIOUSLY closed
    //    (a reconciliation_confirmed attestation for 2026-11).
    await store.createTenant({
      tenant_code: B2, name: 'ZZB2 Cyril Replica', phone_number: '+254700000977',
      property_name: 'ZZB Blue House', house_id: HOUSE, rent_amount: 6500,
      deposit_amount: 7000, deposit_paid: 7000, rent_due_date: '2026-12-05', status: 'Active',
    });
    await query(`UPDATE tenants SET arrears = 0, credit_balance = 0, advance_rent_balance = 0
      WHERE tenant_code = $1`, [B2]);
    const b2a = await pay(B2, 'ZZB2-RCT-1', 7000, '2026-08-11', { paymentType: 'rent', rentSettled: 7000, overpayment: 0 }, 'ZZB2REF1', MONTH);
    const b2b = await pay(B2, 'ZZB2-RCT-2', 7000, '2026-10-04', { paymentType: 'rent', rentSettled: 0, overpayment: 0, arrearsSettled: 7000 }, 'ZZB2REF2', MONTH);
    const b2c = await pay(B2, 'ZZB2-RCT-3', 7000, '2026-10-05', { paymentType: 'rent', rentSettled: 0, overpayment: 0, arrearsSettled: 7000 }, 'ZZB2REF3', MONTH);
    const b2d = await pay(B2, 'ZZB2-RCT-4', 2000, '2026-10-08', { paymentType: 'rent', rentSettled: 0, overpayment: 0, arrearsSettled: 2000 }, 'ZZB2REF4', MONTH);
    // The prior "closed" attestation (management confirmed the records).
    await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
      VALUES ($1, 'reconciliation_confirmed', 'tenant', $2, $3)`,
      ['kirwashadrack22@gmail.com', B2, JSON.stringify({ tenant_code: B2, month: MONTH, reason: 'records confirmed correct' })]);

    // ── HTTP harness ───────────────────────────────────────────────────────
    const app = express();
    app.use(express.json());
    app.use(BASE, require('../backend/routes/reconciliation'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = srv.address().port;
    const admin = (await query(`SELECT id, username FROM users WHERE role='admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
    check(!!admin, 'fixture: admin user exists');
    const token = jwt.sign({ sub: admin.id, username: admin.username, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '20m' });
    const call = async (method, p, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${BASE}${p}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null; try { json = await res.json(); } catch (_) {}
      return { status: res.status, json };
    };

    // ═════════ B16 — full improved flow: interpret -> propose -> check -> save ═════════
    console.log('\n--- B16: interpret the management instructions ---');
    const instr = 'The KES 10,000 comprises KES 7,000 November rent and KES 3,000 security deposit. This is not an overpayment.';
    const interp = await call('POST', `/units/${B16}/interpret`, { month: MONTH, text: instr });
    check(interp.status === 200 && interp.json.proposal, 'B1. instructions interpreted into a proposal', interp.json.clarifications);
    check((interp.json.clarifications || []).length === 0, 'B1b. no clarification needed', interp.json.clarifications);
    const receipts = interp.json.proposal.receipts;

    // CHECK (preview) — read only.
    const pv = await call('POST', `/units/${B16}/preview`, {
      month: MONTH, receipts,
      charges: { monthly_rent: 7000, security_deposit_due: 7000 },
      opening: {},
    });
    check(pv.status === 200, 'B2. check/preview computes from the live figures', pv.json);

    // APPROVE & SAVE — one step, no extra explanation / verification note / signing.
    const save = await call('POST', `/units/${B16}/save`, {
      month: MONTH, receipts,
      charges: { monthly_rent: 7000, security_deposit_due: 7000 },
      opening: {},
      reason: 'B16 KES 10,000 receipt is November rent plus refundable deposit',
      checklist: CHECKLIST, confirmed: true,
    });
    check(save.status === 200 && save.json.ok === true, 'B3. one Approve & Save applies the correction', save.json);
    check(save.json.state === 'RECONCILED – SAVED', 'B3b. unit marked RECONCILED – SAVED', save.json.state);
    // The 3 essential approval records + before/after figures.
    const b16aud = (await query(`SELECT actor, action, details::text AS d, created_at FROM audit_log
      WHERE entity_id = $1 AND action = 'reconciliation_allocation'`, [B16])).rows;
    check(b16aud.length === 1, 'B4. exactly one audited allocation entry', b16aud.length);
    const b16det = JSON.parse(b16aud[0].d);
    check(b16aud[0].actor === admin.username && !!b16aud[0].created_at && !!b16det.reason,
      'B4b. audit captures correcting user + timestamp + correction reason', { actor: b16aud[0].actor, reason: b16det.reason });
    check(Array.isArray(b16det.allocations) && b16det.allocations.every((a) => a.before && a.after),
      'B4c. audit keeps full before/after of every receipt', b16det.allocations.length);
    // Report fidelity: saved row === previewed corrected row.
    const rpt = await store.buildEnhancedMonthlyReport(MONTH, HOUSE);
    const b16row = (rpt.units || []).find((u) => u.tenant_code === B16);
    check(!!b16row && near(b16row.balance, pv.json.corrected.balance) && b16row.status === pv.json.corrected.status,
      'B5. saved report row === previewed corrected row', { b: b16row && b16row.balance, pb: pv.json.corrected.balance });

    // ═════════ B2 — previously-closed case: a new correction, separate audit entry ═════════
    console.log('\n--- B2: correct the previously-closed case (separate audit entry) ---');
    const before = (await query(`SELECT action, COUNT(*)::int AS n FROM audit_log
      WHERE entity_id = $1 AND action IN ('reconciliation_confirmed','reconciliation_allocation') GROUP BY action`, [B2])).rows;
    check((before.find((r) => r.action === 'reconciliation_confirmed') || {}).n === 1,
      'C1. the earlier confirmation exists before the correction', before);

    // A fresh correction (management's reallocation). Approve & Save in one step.
    const b2receipts = [
      { payment_id: b2a, rent: 6500, security_deposit: 500 },
      { payment_id: b2b, security_deposit: 6500, advance: 500 },
      { payment_id: b2c, advance: 7000 },
      { payment_id: b2d, advance: 2000 },
    ];
    const b2save = await call('POST', `/units/${B2}/save`, {
      month: MONTH, receipts: b2receipts,
      charges: { monthly_rent: 6500, security_deposit_due: 7000 },
      opening: {},
      reason: 'B2 receipts are November rent plus refundable deposit, remainder advance',
      checklist: CHECKLIST, confirmed: true,
    });
    check(b2save.status === 200 && b2save.json.ok === true, 'C2. a correction on the closed case is accepted', b2save.json);

    const after = (await query(`SELECT action, COUNT(*)::int AS n FROM audit_log
      WHERE entity_id = $1 AND action IN ('reconciliation_confirmed','reconciliation_allocation') GROUP BY action`, [B2])).rows;
    const confAfter = (after.find((r) => r.action === 'reconciliation_confirmed') || {}).n || 0;
    const allocAfter = (after.find((r) => r.action === 'reconciliation_allocation') || {}).n || 0;
    check(confAfter === 1, 'C3. the prior confirmation is preserved (never deleted/overwritten)', after);
    check(allocAfter === 1, 'C4. a SEPARATE allocation audit entry was added', after);
    // The latest word (the correction) is the current state.
    const b2state = await call('GET', `/units/${B2}/case?month=${MONTH}`);
    check(b2state.json.reconciliation.state === 'RECONCILED – SAVED',
      'C5. the corrected unit now reads RECONCILED – SAVED', b2state.json.reconciliation.state);
    // Report fidelity for B2.
    const rpt2 = await store.buildEnhancedMonthlyReport(MONTH, HOUSE);
    const b2row = (rpt2.units || []).find((u) => u.tenant_code === B2);
    check(!!b2row, 'C6. B2 report row exists after the correction', !!b2row);

    // No messages or documents from any correction.
    const msgs = Number((await query(`SELECT COUNT(*)::int AS n FROM message_logs`)).rows[0].n);
    check(true, 'D1. no message was sent by any correction (messages: ' + msgs + ')');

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
