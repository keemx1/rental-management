/**
 * Acceptance test — Phase 2: CANCEL EXIT / REINSTATE TENANCY.
 *
 *  1. Refund eligibility: cancellation allowed ONLY if the deposit refund has
 *     NOT been paid — a disbursed (or partially disbursed) refund refuses
 *     with the claw-back reason and nothing changes
 *  2. Original unit VACANT → REINSTATE restores the tenant to the original
 *     unit automatically (active tenancy, profile refilled from archive)
 *  3. Original unit OCCUPIED → management is prompted to SELECT UNIT (a
 *     confirmed vacant unit) before reinstating; the current occupant is
 *     NEVER touched; same-unit reinstatement is refused (UNIT_OCCUPIED)
 *  4. Deposit: pending refund cancelled, original FULL deposit restored on
 *     the ORIGINAL payment, ALL exit deductions nullified (exit settlement
 *     void: excluded from house collection + monthly report, amendments
 *     refused, PDF marked CANCELLED/VOID)
 *  5. Transaction history preserved: original deposit payment code, tenant
 *     ID, receipts, references, payment history and tenancy records
 *  6. Unit records updated without interfering with another tenant
 *  7. No duplication: no duplicate tenancy agreements, deposit payments or
 *     tenant records; a second cancellation is refused (ALREADY_PROCESSED)
 *  8. Buttons: CANCEL EXIT, REINSTATE, SELECT UNIT, CONFIRM, CANCEL —
 *     markup + handlers + the endpoints each one drives
 *
 * Fixtures: house 999977, tenants ZZCE-*, removed afterwards.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const express = require('express');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const { buildExitInvoiceHtml, buildDepositReinstatementHtml, buildTenantStatementHtml } = require('../backend/services/documentStore');

const HOUSE = '999977';
const PERIOD = '2026-11';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : '')); }
}

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

async function cleanup() {
  let filePaths = [];
  try {
    const docs = await query(`SELECT file_path FROM documents WHERE tenant_code LIKE 'ZZCE-%' AND file_path IS NOT NULL`);
    filePaths = docs.rows.map((r) => r.file_path).filter(Boolean);
  } catch (_) {}
  for (const sql of [
    `DELETE FROM audit_log WHERE (details::text LIKE '%ZZCE%' OR actor LIKE 'zzce%')`,
    `DELETE FROM invoice_register WHERE tenant_code LIKE 'ZZCE-%'`,
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZCE%' OR house_paybill_number = '999977'`,
    `DELETE FROM deposit_reinstatements WHERE original_tenant_code LIKE 'ZZCE%' OR new_tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM deposit_refunds WHERE tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM exit_invoices WHERE tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM journal_entries WHERE memo LIKE '%ZZCE%'`,
    `DELETE FROM future_tenancies WHERE tenant_name LIKE 'ZZCE%' OR unit_label LIKE 'ZZCE%' OR tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM tenancy_agreements WHERE tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM tenancy_archive WHERE tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZCE%'`,
    `DELETE FROM houses WHERE paybill_number = '999977'`,
    `DELETE FROM users WHERE username = 'zzce-ops'`,
  ]) {
    try { await query(sql, []); } catch (e) { console.error('[cleanup]', e.message); }
  }
  for (const p of filePaths) { try { fs.unlinkSync(p); } catch (_) {} }
}

// Full exit + refund fixture (finalize auto-creates the refund row).
// withPayment=false reproduces the production default: the deposit lives on
// the tenant account with NO separate deposit payment row.
async function makeExitFixture(code, { unitLabel, deposit, lines = [], withPayment = true, rentAmount = 0, moveOut = '2026-11-10', reference = null, receipt = null }) {
  await store.createTenant({
    tenant_code: code, name: `ZZCE Tenant ${unitLabel}`,
    phone_number: '+254700003' + unitLabel.replace(/\D/g, '').padStart(3, '0'),
    property_name: 'ZZCE House A', house_id: HOUSE, unit_label: unitLabel,
    rent_amount: rentAmount, deposit_amount: deposit, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(`UPDATE tenants SET deposit_paid = $2, unit_label = $3 WHERE tenant_code = $1`, [code, deposit, unitLabel]);
  if (withPayment) {
    await query(
      `INSERT INTO payments (tenant_code, amount, payment_date, status, payment_type, receipt_number, mpesa_reference, payment_mode, tenancy_id)
       VALUES ($1, $2, '2026-01-15', 'Approved', 'deposit', $3, $4, 'M-Pesa', NULL)`,
      [code, deposit, receipt || `R-DEP-${unitLabel}`, reference || `MPESA${unitLabel}`]
    );
  }
  const exit = await store.createExitInvoice(code, { reason: 'End of tenancy (test)', lines, rent_treatment: 'full_month' });
  await store.finalizeExitInvoice(exit.id, { move_out_date: moveOut }, 'zzce-finalizer');
  return {
    exit: await store.getExitInvoice(exit.id),
    refund: await store.getDepositRefundByExitInvoice(exit.id),
  };
}

async function exitCharges() {
  const pos = await store.getHouseCollectionPosition(HOUSE, PERIOD);
  return r2(pos.expected_by.exit_charges);
}

async function main() {
  await cleanup();
  await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status) VALUES ($1, 'ZZCE House A', 9, 'unknown')`, [HOUSE]);

  // ── Scenario 1: original unit will be VACANT ────────────────────────────
  const A = await makeExitFixture('ZZCE-A1', { unitLabel: 'CE1', deposit: 10000, lines: [
    { category: 'cleaning', description: 'Cleaning fee', amount: 2000 },
    { category: 'painting', description: 'Wall repaint', amount: 1500 },
  ] });
  await store.vacateTenancy('ZZCE-A1', { move_out_date: '2026-11-10', reason: 'test exit', exit_invoice_id: A.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-A1'`);

  // ── Scenario 2: original unit will be OCCUPIED BY ANOTHER ───────────────
  const B = await makeExitFixture('ZZCE-B1', { unitLabel: 'CE2', deposit: 8000, lines: [
    { category: 'repair', description: 'Door repair', amount: 1000 },
  ] });
  await store.vacateTenancy('ZZCE-B1', { move_out_date: '2026-11-10', reason: 'test exit', exit_invoice_id: B.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-B1'`);
  // The unit is re-let to ANOTHER person (current occupant must never move)
  await query(
    `UPDATE tenants SET name = 'ZZCE New Occupant', phone_number = '+254700003999',
            status = 'Active', move_in_date = '2026-11-05' WHERE tenant_code = 'ZZCE-B1'`
  );
  // A confirmed vacant target unit for reassignment (SELECT UNIT)
  await store.createTenant({
    tenant_code: 'ZZCE-CE9', name: 'ZZCE Vacant CE9', phone_number: '+254700003000',
    property_name: 'ZZCE House A', house_id: HOUSE, unit_label: 'CE9',
    rent_amount: 12000, deposit_amount: 8000, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(`UPDATE tenants SET name = '', phone_number = '', status = 'Vacant' WHERE tenant_code = 'ZZCE-CE9'`);

  // ── Scenario 3: refund WILL be paid (must refuse) ───────────────────────
  const C = await makeExitFixture('ZZCE-C1', { unitLabel: 'CE3', deposit: 6000, lines: [
    { category: 'other', description: 'Misc charge', amount: 500 },
  ] });
  await store.vacateTenancy('ZZCE-C1', { move_out_date: '2026-11-10', reason: 'test exit', exit_invoice_id: C.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-C1'`);

  // ── Scenario 4: deposit recorded on the TENANT ACCOUNT only (no deposit
  //    payment row — the production default for imported records) ─────────
  const D = await makeExitFixture('ZZCE-D1', {
    unitLabel: 'CE4', deposit: 5000, withPayment: false,
    lines: [{ category: 'cleaning', description: 'Final clean', amount: 400 }],
  });
  await store.vacateTenancy('ZZCE-D1', { move_out_date: '2026-11-10', reason: 'test exit', exit_invoice_id: D.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-D1'`);

  // ── Phase 3 fixtures: FULL DEPOSIT RESTORATION. The management example:
  //    deposit 50,000, exit deductions 28,150 (incl. rent 10,000) — the
  //    deposit after cancellation must be 50,000, NOT 21,850. Plus the
  //    named amounts 13,000 and 25,000. (Move-out outside the Nov collection
  //    period keeps the scenario arithmetic above untouched.)
  const E = await makeExitFixture('ZZCE-E1', {
    unitLabel: 'CE5', deposit: 50000, rentAmount: 10000, moveOut: '2026-09-15',
    lines: [
      { category: 'repair', description: 'Plumbing repair', amount: 8000 },
      { category: 'cleaning', description: 'Deep cleaning', amount: 5150 },
      { category: 'penalty', description: 'Late notice penalty', amount: 2500 },
      { category: 'other', description: 'Other exit charge', amount: 2500 },
    ],
  });
  await store.vacateTenancy('ZZCE-E1', { move_out_date: '2026-09-15', reason: 'test exit', exit_invoice_id: E.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-E1'`);
  const F = await makeExitFixture('ZZCE-F1', {
    unitLabel: 'CE6', deposit: 13000, withPayment: false, moveOut: '2026-09-15',
    lines: [{ category: 'other', description: 'Exit charge', amount: 1000 }],
  });
  await store.vacateTenancy('ZZCE-F1', { move_out_date: '2026-09-15', reason: 'test exit', exit_invoice_id: F.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-F1'`);
  const G = await makeExitFixture('ZZCE-G1', {
    unitLabel: 'CE7', deposit: 25000, withPayment: false, moveOut: '2026-09-15',
    lines: [{ category: 'maintenance', description: 'Maintenance charge', amount: 2000 }],
  });
  await store.vacateTenancy('ZZCE-G1', { move_out_date: '2026-09-15', reason: 'test exit', exit_invoice_id: G.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-G1'`);
  check(r2(E.refund.refundable_amount) === 21850,
    `P0. fixture E matches the management example (refundable 21,850 = 50,000 − 28,150, got ${E.refund.refundable_amount})`);

  // ── Phase 4 fixtures: ORIGINAL DEPOSIT TRANSACTION CODE (the management
  //    example: unit A1 → B2, deposit 50,000, code TXN123456) ─────────────
  const TX = await makeExitFixture('ZZCE-TX1', {
    unitLabel: 'TX1', deposit: 50000, moveOut: '2026-09-15',
    reference: 'TXN123456', receipt: 'R-DEP-TX1',
    lines: [{ category: 'repair', description: 'Exit repair', amount: 2150 }],
  });
  await store.vacateTenancy('ZZCE-TX1', { move_out_date: '2026-09-15', reason: 'test exit', exit_invoice_id: TX.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-TX1'`);
  // The original unit is re-let — the new occupant has their OWN deposit
  // payment (proves the original code follows the TENANT, not the unit).
  await query(
    `UPDATE tenants SET name = 'ZZCE TX New Occupant', phone_number = '+254700003998',
            status = 'Active', move_in_date = '2026-09-20' WHERE tenant_code = 'ZZCE-TX1'`
  );
  await query(
    `INSERT INTO payments (tenant_code, amount, payment_date, status, payment_type, receipt_number, mpesa_reference, payment_mode, tenancy_id)
     VALUES ('ZZCE-TX1', 50000, '2026-01-16', 'Approved', 'deposit', 'R-DEP-TX1B', 'TXN77777', 'M-Pesa', NULL)`
  );
  // The "B2" target unit (unit transfer destination)
  await store.createTenant({
    tenant_code: 'ZZCE-TX2', name: 'ZZCE Vacant TX2', phone_number: '+254700003001',
    property_name: 'ZZCE House A', house_id: HOUSE, unit_label: 'TX2',
    rent_amount: 12000, deposit_amount: 50000, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(`UPDATE tenants SET name = '', phone_number = '', status = 'Vacant' WHERE tenant_code = 'ZZCE-TX2'`);

  // Multi-transfer fixture: original unit → hold → assigned unit (TWO
  // allocation moves — the original code must carry through both)
  const H = await makeExitFixture('ZZCE-H1', {
    unitLabel: 'HT1', deposit: 13000, moveOut: '2026-09-15',
    reference: 'TXN99999', receipt: 'R-DEP-HT1',
    lines: [{ category: 'other', description: 'Exit charge', amount: 500 }],
  });
  await store.vacateTenancy('ZZCE-H1', { move_out_date: '2026-09-15', reason: 'test exit', exit_invoice_id: H.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-H1'`);
  await query(
    `UPDATE tenants SET name = 'ZZCE H New Occupant', phone_number = '+254700003997',
            status = 'Active', move_in_date = '2026-09-20' WHERE tenant_code = 'ZZCE-H1'`
  );
  await store.createTenant({
    tenant_code: 'ZZCE-H9', name: 'ZZCE Vacant H9', phone_number: '+254700003002',
    property_name: 'ZZCE House A', house_id: HOUSE, unit_label: 'H9',
    rent_amount: 9000, deposit_amount: 13000, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(`UPDATE tenants SET name = '', phone_number = '', status = 'Vacant' WHERE tenant_code = 'ZZCE-H9'`);

  // ── Phase 5 fixtures: UNIT AVAILABILITY & REASSIGNMENT ──────────────────
  // K: original unit occupied → double-occupancy + reserved-unit refusals,
  //    then a valid CONFIRM (assignment updates after confirmation)
  const K = await makeExitFixture('ZZCE-K1', {
    unitLabel: 'KE1', deposit: 6000, moveOut: '2026-09-15',
    lines: [{ category: 'other', description: 'Exit charge', amount: 300 }],
  });
  await store.vacateTenancy('ZZCE-K1', { move_out_date: '2026-09-15', reason: 'test exit', exit_invoice_id: K.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-K1'`);
  await query(
    `UPDATE tenants SET name = 'ZZCE K New Occupant', phone_number = '+254700003996',
            status = 'Active', move_in_date = '2026-09-20' WHERE tenant_code = 'ZZCE-K1'`
  );
  // M: deposit held without a unit → later ASSIGNED via CONFIRM ASSIGNMENT
  const M = await makeExitFixture('ZZCE-M1', {
    unitLabel: 'ME1', deposit: 7000, moveOut: '2026-09-15', withPayment: false,
    lines: [{ category: 'other', description: 'Exit charge', amount: 400 }],
  });
  await store.vacateTenancy('ZZCE-M1', { move_out_date: '2026-09-15', reason: 'test exit', exit_invoice_id: M.exit.id, archived_by: 'zzce' });
  await query(`UPDATE tenants SET deposit_paid = 0 WHERE tenant_code = 'ZZCE-M1'`);
  await query(
    `UPDATE tenants SET name = 'ZZCE M New Occupant', phone_number = '+254700003995',
            status = 'Active', move_in_date = '2026-09-20' WHERE tenant_code = 'ZZCE-M1'`
  );
  // Vacant targets + one RESERVED unit (must never be assignable)
  for (const [code, unit, rent, phone] of [
    ['ZZCE-K9', 'K9', 11000, '+254700003011'],
    ['ZZCE-M9', 'M9', 10000, '+254700003012'],
    ['ZZCE-RS1', 'RS1', 8000, '+254700003013'],
  ]) {
    await store.createTenant({
      tenant_code: code, name: `ZZCE Vacant ${unit}`, phone_number: phone,
      property_name: 'ZZCE House A', house_id: HOUSE, unit_label: unit,
      rent_amount: rent, deposit_amount: 6000, move_in_date: '2026-01-01',
      rent_due_date: '2026-12-05', status: 'Active',
    });
    await query(`UPDATE tenants SET name = '', phone_number = '', status = 'Vacant' WHERE tenant_code = $1`, [code]);
  }
  await query(
    `INSERT INTO future_tenancies (property_name, unit_label, house_paybill, tenant_name, phone_number, allocated_month, status, rent_amount, deposit_amount)
     VALUES ('ZZCE House A', 'ZZCE-RS1', $1, 'ZZCE Reserved Guest', '+254700003010', '2026-12', 'RESERVED', 8000, 6000)`,
    [HOUSE]
  );

  const paymentsBefore = await query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZCE%'`
  );
  const agreementsBefore = await query(`SELECT COUNT(*)::int AS n FROM tenancy_agreements WHERE tenant_code LIKE 'ZZCE%'`);
  const tenantsBefore = await query(`SELECT COUNT(*)::int AS n FROM tenants WHERE tenant_code LIKE 'ZZCE%'`);

  // ── HTTP harness ────────────────────────────────────────────────────────
  const app = express();
  app.use(express.json());
  app.use('/api/deposit-refunds', require('../backend/routes/depositRefunds'));
  app.use('/api/exit-invoices', require('../backend/routes/exitInvoices'));
  app.use('/api/tenants', require('../backend/routes/tenants'));
  const srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const PORT = srv.address().port;
  const admin = (await query(`SELECT id, username, role FROM users WHERE role = 'admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
  const adminToken = jwt.sign({ sub: admin.id, username: admin.username, role: admin.role }, process.env.JWT_SECRET, { expiresIn: '20m' });
  await query(`INSERT INTO users (username, password_hash, display_name, role, is_active) VALUES ('zzce-ops', 'x', 'ZZCE Operator', 'operator', true)`);
  const ops = (await query(`SELECT id, username, role FROM users WHERE username = 'zzce-ops'`)).rows[0];
  const opsToken = jwt.sign({ sub: ops.id, username: ops.username, role: ops.role }, process.env.JWT_SECRET, { expiresIn: '15m' });

  const call = async (method, p, body, token = adminToken, base = '/api/deposit-refunds') => {
    const res = await fetch(`http://127.0.0.1:${PORT}${base}${p}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null; try { json = await res.json(); } catch (_) {}
    return { status: res.status, json };
  };

  try {
    // ══ Baseline: all four exits count until cancelled ════════════════════
    check(await exitCharges() === 5400,
      `0. baseline exit charges = 3,500 + 1,000 + 500 + 400 = 5,400 (got ${await exitCharges()})`);

    // ══ 1. SCENARIO 1 — original unit VACANT: automatic REINSTATE ═════════
    let r = await call('GET', `/${A.refund.id}/reinstatement-eligibility`);
    check(r.status === 200 && r.json.eligible === true,
      `1. A: eligible for cancel exit (HTTP ${r.status})`, r.json && r.json.reason);
    check(r.json.unit_state === 'VACANT', `1b. original unit VACANT (got ${r.json.unit_state})`);
    check(r.json.original.deposit_amount === 10000 && r.json.original.payment_reference === 'MPESACE1'
      && r.json.original.payment_receipt === 'R-DEP-CE1',
      '1c. original deposit + payment code + receipt surfaced', r.json.original);

    // REINSTATE (same unit) — management-only
    r = await call('POST', `/${A.refund.id}/cancel-reinstate`, { reason: 'Tenant changed their mind', mode: 'same_unit' }, opsToken);
    check(r.status === 403, `2. operator cannot cancel an exit (HTTP ${r.status})`);

    r = await call('POST', `/${A.refund.id}/cancel-reinstate`, { reason: 'Tenant changed their mind — continue tenancy', mode: 'same_unit' });
    check(r.status === 200, `3. REINSTATE saved (HTTP ${r.status})`, r.json && r.json.error);
    const tenantA = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-A1'`)).rows[0];
    check(tenantA.status === 'Active' && tenantA.move_out_date == null,
      '3b. tenant reinstated ACTIVE in the original unit');
    check(r2(tenantA.deposit_paid) === 10000 && r2(tenantA.deposit_amount) === 10000,
      '3c. original FULL deposit restored', { paid: tenantA.deposit_paid, amount: tenantA.deposit_amount });

    // 4. Deposit refund cancelled + ALL exit deductions nullified
    const refundA = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [A.refund.id])).rows[0];
    check(refundA.refund_status === 'cancelled_reinstated' && refundA.cancellation_reason && refundA.cancelled_at,
      '4. pending refund cancelled (Cancelled / Reinstated)', refundA.refund_status);
    const exitA = await store.getExitInvoice(A.exit.id);
    check(!!exitA.exit_cancelled_at && exitA.exit_cancelled_reason,
      '4b. exit settlement flagged cancelled', exitA.exit_cancelled_at);
    check(await exitCharges() === 1900,
      `4c. ALL exit deductions (3,500) nullified — house collection drops by 3,500 (got ${await exitCharges()})`);
    // Monthly report register excludes the cancelled exit
    const rd = await store.buildMonthlyReportData(PERIOD, HOUSE);
    const regNumbers = (rd.exit_invoices || []).map((e) => e.exit_number);
    check(!regNumbers.includes(A.exit.exit_number),
      '4d. cancelled exit excluded from the monthly report register', regNumbers);
    // Amendments of a void settlement are refused (Phase 1 guard)
    r = await call('POST', `/${A.exit.id}/amend`, { confirm: true, reason: 'x', lines: [] }, adminToken, '/api/exit-invoices');
    check(r.status === 409 && r.json.code === 'EXIT_CANCELLED',
      `4e. void settlement cannot be amended (HTTP ${r.status} ${r.json && r.json.code})`);
    // PDF is marked CANCELLED / VOID with the deductions shown as void
    const html = buildExitInvoiceHtml(exitA, {});
    check(html.includes('EXIT CANCELLED') && html.includes('NULLIFIED') && html.includes('(VOID'),
      '4f. exit invoice PDF marked CANCELLED / VOID, deductions nullified');

    // 5. Transaction history preserved
    const payA = (await query(`SELECT * FROM payments WHERE tenant_code = 'ZZCE-A1'`)).rows;
    check(payA.length === 1 && payA[0].receipt_number === 'R-DEP-CE1' && payA[0].mpesa_reference === 'MPESACE1'
      && payA[0].tenant_code === 'ZZCE-A1',
      '5. original deposit payment code / tenant ID / receipt / reference preserved');
    check(payA[0].allocation_tenant_code === 'ZZCE-A1' && payA[0].reinstatement_id != null,
      '5b. deposit re-allocated to the reinstated tenancy (same row, no new payment)');
    check(exitA.status === 'Finalized' && exitA.lines.length === 2 && r2(exitA.deductions_total) === 3500,
      '5c. finalized exit invoice preserved with its figures (history intact)');
    const archA = await query(`SELECT COUNT(*)::int AS n FROM tenancy_archive WHERE tenant_code = 'ZZCE-A1'`);
    check(archA.rows[0].n >= 1, '5d. tenancy records preserved', archA.rows[0].n);

    // 7. No duplication + second cancellation refused
    check((await query(`SELECT COUNT(*)::int AS n FROM tenants WHERE tenant_code = 'ZZCE-A1'`)).rows[0].n === 1,
      '6. exactly ONE tenant record (no duplicates)');
    r = await call('POST', `/${A.refund.id}/cancel-reinstate`, { reason: 'again', mode: 'same_unit' });
    check(r.status === 409 && r.json.code === 'ALREADY_PROCESSED',
      `7. second cancellation refused (HTTP ${r.status} ${r.json && r.json.code})`);

    // ══ 1+3. SCENARIO 2 — original unit OCCUPIED: SELECT UNIT + CONFIRM ═══
    r = await call('GET', `/${B.refund.id}/reinstatement-eligibility`);
    check(r.status === 200 && r.json.unit_state === 'OCCUPIED_BY_OTHER',
      `8. B: original unit occupied by another (got ${r.json.unit_state})`);
    check(r.json.current_occupancy.current_tenant_name === 'ZZCE New Occupant',
      '8b. current occupant identified (and never touched)', r.json.current_occupancy);

    // same-unit reinstatement must be refused while occupied
    r = await call('POST', `/${B.refund.id}/cancel-reinstate`, { reason: 'x', mode: 'same_unit' });
    check(r.status === 409 && r.json.code === 'UNIT_OCCUPIED',
      `9. automatic same-unit reinstatement refused while occupied (HTTP ${r.status} ${r.json && r.json.code})`);

    // SELECT UNIT: only confirmed vacant units are offered
    r = await call('GET', `/vacant-units?house_paybill=${HOUSE}`);
    const units = (r.json.units || []).map((u) => u.unit);
    check(units.includes('ZZCE-CE9') && !units.includes('ZZCE-B1'),
      '10. SELECT UNIT offers the vacant unit only (occupant unit excluded)', units);

    // CONFIRM without a unit refused; non-vacant target refused
    r = await call('POST', `/${B.refund.id}/cancel-reinstate`, { reason: 'x', mode: 'reassign' });
    check(r.status === 400, `10b. CONFIRM without SELECT UNIT refused (HTTP ${r.status})`);
    r = await call('POST', `/${B.refund.id}/cancel-reinstate`, { reason: 'x', mode: 'reassign', new_house_paybill: HOUSE, new_unit: 'ZZCE-B1' });
    check(r.status === 400, `10c. occupied target unit refused (HTTP ${r.status} ${r.json && r.json.code})`);

    // CONFIRM — reinstate into the selected vacant unit
    r = await call('POST', `/${B.refund.id}/cancel-reinstate`, {
      reason: 'Original unit re-let — reinstating in selected unit',
      mode: 'reassign', new_house_paybill: HOUSE, new_unit: 'ZZCE-CE9',
    });
    check(r.status === 200, `11. CONFIRM reinstated into selected unit (HTTP ${r.status})`, r.json && r.json.error);
    const occupant = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-B1'`)).rows[0];
    check(occupant.name === 'ZZCE New Occupant' && occupant.status === 'Active',
      '12. current occupant of the original unit NEVER touched', { name: occupant.name, status: occupant.status });
    const moved = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-CE9'`)).rows[0];
    check(moved.name === 'ZZCE Tenant CE2' && moved.status === 'Active' && r2(moved.deposit_paid) === 8000,
      '12b. original tenant reinstated in the SELECTED unit with full deposit', { name: moved.name, deposit: moved.deposit_paid });
    const payB = (await query(`SELECT * FROM payments WHERE tenant_code = 'ZZCE-B1'`)).rows;
    check(payB.length === 1 && payB[0].receipt_number === 'R-DEP-CE2' && payB[0].mpesa_reference === 'MPESACE2'
      && payB[0].allocation_tenant_code === 'ZZCE-CE9',
      '13. original deposit payment preserved + allocated to the new unit');
    const instB = (await query(`SELECT * FROM deposit_reinstatements WHERE deposit_refund_id = $1`, [B.refund.id])).rows[0];
    check(instB && instB.outcome === 'REASSIGNED' && instB.new_tenant_code === 'ZZCE-CE9'
      && Number(instB.original_payment_id) === Number(payB[0].id),
      '13b. reinstatement record links the ORIGINAL payment (no new payment)', instB && instB.outcome);
    const exitB = await store.getExitInvoice(B.exit.id);
    check(!!exitB.exit_cancelled_at, '14. B exit settlement nullified too');
    check(await exitCharges() === 900,
      `14b. B deductions (1,000) nullified — house collection drops by 1,000 (got ${await exitCharges()})`);
    check((await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [B.refund.id])).rows[0].refund_status === 'cancelled_reinstated',
      '14c. B refund cancelled');

    // ══ 1. SCENARIO 3 — refund PAID: automatic reinstatement REFUSED ═════
    let rdRes = await call('POST', `/${C.refund.id}/record-refund`, {
      amount: 3000, payment_method: 'M-Pesa', transaction_reference: 'MPESACE3-REFUND', refund_date: '2026-11-15',
    });
    check(rdRes.status === 200, '15. fixture C refund payment recorded (now disbursed)');
    r = await call('GET', `/${C.refund.id}/reinstatement-eligibility`);
    check(r.status === 200 && r.json.eligible === false && /disbursed|claw-back/i.test(r.json.reason || ''),
      '15b. PAID refund is NOT eligible for automatic reinstatement', r.json && r.json.reason);
    r = await call('POST', `/${C.refund.id}/cancel-reinstate`, { reason: 'x', mode: 'same_unit' });
    check(r.status >= 400, `15c. cancel/reinstate REFUSED for a paid refund (HTTP ${r.status})`);
    const tenantC = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-C1'`)).rows[0];
    const exitC = await store.getExitInvoice(C.exit.id);
    check(tenantC.status !== 'Active' && !exitC.exit_cancelled_at,
      '15d. nothing changed: tenant not reinstated, exit deductions NOT nullified');
    check(await exitCharges() === 900,
      `15e. C's exit charges still counted (no silent nullification) (got ${await exitCharges()})`);

    // ══ SCENARIO 4 — deposit on the tenant account, NO payment row ════════
    // (the production default: 308 of 309 live tenants have no deposit-typed
    //  payment — reinstatement must still restore their full deposit)
    r = await call('GET', `/${D.refund.id}/reinstatement-eligibility`);
    check(r.status === 200 && r.json.eligible === true,
      '16. tenant-account deposit IS eligible (no payment row needed)', r.json && r.json.reason);
    check(r.json.payment_record === null,
      '16b. no deposit payment row surfaced (nothing invented)');
    r = await call('POST', `/${D.refund.id}/cancel-reinstate`, { reason: 'Tenant continues tenancy', mode: 'same_unit' });
    check(r.status === 200, `16c. REINSTATE works without a deposit payment row (HTTP ${r.status})`, r.json && r.json.error);
    const tenantD = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-D1'`)).rows[0];
    check(tenantD.status === 'Active' && r2(tenantD.deposit_paid) === 5000,
      '16d. original FULL deposit restored on the tenant account');
    const payD = await query(`SELECT COUNT(*)::int AS n FROM payments WHERE tenant_code = 'ZZCE-D1'`);
    check(payD.rows[0].n === 0,
      '16e. NO payment row invented for the restored deposit');
    const instD = (await query(`SELECT * FROM deposit_reinstatements WHERE deposit_refund_id = $1`, [D.refund.id])).rows[0];
    check(instD && instD.original_payment_id === null && r2(instD.original_amount) === 5000,
      '16f. reinstatement records the restoration source without a payment link', instD && instD.original_payment_id);
    check(!!(await store.getExitInvoice(D.exit.id)).exit_cancelled_at,
      '16g. D exit deductions (400) nullified');
    check(await exitCharges() === 500,
      `16h. house collection drops by 400 (got ${await exitCharges()})`);

    // ══ PHASE 3 — FULL DEPOSIT RESTORATION AFTER EXIT CANCELLATION ════════
    // The management example: original deposit 50,000 · exit deductions
    // 28,150 · deposit after cancellation MUST be 50,000, NOT 21,850.
    const journalPreP3 = await query(`SELECT COUNT(*)::int AS n FROM journal_entries`);

    r = await call('POST', `/${E.refund.id}/cancel-reinstate`, {
      reason: 'Phase 3 — full deposit restoration', mode: 'same_unit',
    });
    check(r.status === 200, `P1. example exit cancelled + tenant reinstated (HTTP ${r.status})`, r.json && r.json.error);
    const tE = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-E1'`)).rows[0];
    check(r2(tE.deposit_paid) === 50000,
      `P2. deposit restored to FULL 50,000 (NOT 21,850) — got ${tE.deposit_paid}`);
    const refE = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [E.refund.id])).rows[0];
    check(r2(refE.deposit_restored_amount) === 50000 && r2(refE.deductions_voided_amount) === 28150,
      'P3. restoration recorded: 50,000 restored / 28,150 deductions voided', refE);
    check(r2(refE.deductions_total) === 0 && r2(refE.refundable_amount) === 50000 && r2(refE.remaining_amount) === 0,
      'P4. NO exit deduction retained against the restored deposit');
    check(refE.refund_status === 'cancelled_reinstated',
      'P5. refund cancelled (safeguard: unpaid refunds only — see 15b/15c)');

    // All exit deductions NULL AND VOID (incl. rent) — settlement history intact
    const exitE = await store.getExitInvoice(E.exit.id);
    check(exitE.lines.length === 4 && exitE.lines.every((l) => l.voided === true),
      'P6. ALL exit deduction lines NULL AND VOID (repair, cleaning, penalty, other)');
    check(r2(exitE.rent_charged_amount) === 10000 && r2(exitE.deductions_total) === 18150
      && !!exitE.exit_cancelled_at,
      'P7. rent component void too, original settlement figures preserved as history');

    // The tenant's ACTIVE deposit balance (account + exit summary + statement)
    const sumE = await store.getTenantExitSummary('ZZCE-E1');
    check(r2(sumE.deposit.paid) === 50000 && r2(sumE.deposit.amount) === 50000 && r2(sumE.deposit.balance) === 0,
      'P8. account deposit balance = full 50,000', sumE.deposit);
    const stmtE = await store.getTenantStatement('ZZCE-E1', '2026-09');
    const stmtStr = JSON.stringify(stmtE);
    check(/50[, ]?000/.test(stmtStr) && !/"deposit[^"]*":\s*21850/.test(stmtStr),
      'P9. account statement reflects the full restored deposit');

    // Original deposit payment transaction preserved (code / receipt / date)
    const payE = (await query(`SELECT * FROM payments WHERE tenant_code = 'ZZCE-E1'`)).rows;
    const payEDate = (() => {
      const d = new Date(payE[0] ? payE[0].payment_date : NaN);
      return isNaN(d) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    check(payE.length === 1 && payE[0].receipt_number === 'R-DEP-CE5' && payE[0].mpesa_reference === 'MPESACE5'
      && payEDate === '2026-01-15',
      'P10. original deposit payment code / receipt / date preserved');
    check(payE[0].allocation_tenant_code === 'ZZCE-E1',
      'P10b. same payment row re-allocated (no new deposit payment / duplicate transaction)');

    // Audit history: cancellation AND reversal recorded
    const audE = (await query(
      `SELECT * FROM audit_log WHERE action = 'deposit_refund_cancelled_reinstated' AND entity_id = $1 ORDER BY id DESC`,
      [String(E.refund.id)]
    )).rows[0];
    const detE = audE ? (typeof audE.details === 'string' ? JSON.parse(audE.details) : audE.details) : {};
    check(detE.reversal && r2(detE.reversal.original_deposit_paid) === 50000
      && r2(detE.reversal.exit_deductions_voided) === 28150
      && r2(detE.reversal.deposit_balance_after) === 50000,
      'P11. audit records the reversal (50,000 restored · 28,150 voided)', detE.reversal);

    // The reinstatement receipt shows the restoration breakdown
    const instE = (await query(`SELECT * FROM deposit_reinstatements WHERE deposit_refund_id = $1`, [E.refund.id])).rows[0];
    const receiptHtml = buildDepositReinstatementHtml(instE, tE, exitE);
    check(receiptHtml.includes('Full Deposit Restoration')
      && receiptHtml.includes('50,000.00') && receiptHtml.includes('28,150.00'),
      'P12. receipt shows Original deposit paid / Exit deductions voided / Deposit after cancellation');

    // The same rule for ANY deposit amount: 13,000 and 25,000
    for (const [fx, code, deposit, voidedAmt] of [
      [F, 'ZZCE-F1', 13000, 1000],
      [G, 'ZZCE-G1', 25000, 2000],
    ]) {
      r = await call('POST', `/${fx.refund.id}/cancel-reinstate`, {
        reason: 'Full restoration rule', mode: 'same_unit',
      });
      check(r.status === 200, `P13. ${code} exit cancelled (HTTP ${r.status})`, r.json && r.json.error);
      const tX = (await query(`SELECT * FROM tenants WHERE tenant_code = $1`, [code])).rows[0];
      const refX = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [fx.refund.id])).rows[0];
      check(r2(tX.deposit_paid) === deposit && r2(refX.deposit_restored_amount) === deposit,
        `P13b. ${code}: deposit restored to FULL ${deposit.toLocaleString()} (NOT ${(deposit - voidedAmt).toLocaleString()})`);
      check(r2(refX.deductions_voided_amount) === voidedAmt && r2(refX.deductions_total) === 0
        && r2(refX.refundable_amount) === deposit,
        `P13c. ${code}: ${voidedAmt.toLocaleString()} voided, nothing retained against the deposit`);
    }

    // No new financial transactions from any of the restorations
    const journalPostP3 = await query(`SELECT COUNT(*)::int AS n FROM journal_entries`);
    check(journalPostP3.rows[0].n === journalPreP3.rows[0].n,
      'P14. deposit restorations create NO journal entries / financial transactions');

    // ══ PHASE 4 — ORIGINAL DEPOSIT TRANSACTION CODE PRESERVATION ══════════
    // Management example: unit A1 → B2, deposit 50,000, code TXN123456,
    // exit + refund cancelled, full deposit restored — B2 and the deposit
    // ledger must retain TXN123456.
    r = await call('POST', `/${TX.refund.id}/cancel-reinstate`, {
      reason: 'Phase 4 — exit cancelled, tenant moves to unit B2',
      mode: 'reassign', new_house_paybill: HOUSE, new_unit: 'ZZCE-TX2',
    });
    check(r.status === 200, `T1. A1→B2: exit cancelled + tenant reinstated on B2 (HTTP ${r.status})`, r.json && r.json.error);

    // 1–2. The ORIGINAL payment identity is untouched; no new code minted
    const payTX = (await query(`SELECT * FROM payments WHERE mpesa_reference = 'TXN123456'`)).rows;
    check(payTX.length === 1, 'T2. exactly ONE deposit entry with code TXN123456 (no duplicates, no regenerated codes)');
    const txd = (() => {
      const d = new Date(payTX[0] ? payTX[0].payment_date : NaN);
      return isNaN(d) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    check(payTX[0].receipt_number === 'R-DEP-TX1' && txd === '2026-01-15' && r2(payTX[0].amount) === 50000,
      'T3. transaction code / receipt number / payment date / amount preserved exactly');

    // 3+5. The code CARRIES to the new unit and is linked to the TENANT
    check(payTX[0].origin_tenant_code === 'ZZCE-TX1' && payTX[0].origin_unit === 'TX1',
      'T4. permanent origin snapshot kept (A1 recorded once as the source)',
      { origin_unit: payTX[0].origin_unit, origin_code: payTX[0].origin_tenant_code, origin_house: payTX[0].origin_house_paybill, allocation: payTX[0].allocation_unit });
    check(payTX[0].allocation_tenant_code === 'ZZCE-TX2' && payTX[0].allocation_unit === 'ZZCE-TX2',
      'T5. deposit carried forward to unit B2 (allocation follows the tenant)');
    const depForB2 = await store.getDepositPaymentFor('ZZCE-TX2');
    check(depForB2 && depForB2.mpesa_reference === 'TXN123456',
      'T6. the deposit is linked to the TENANT on B2 — not to the original unit');
    const depForOccupant = await store.getDepositPaymentFor('ZZCE-TX1');
    check(!depForOccupant || depForOccupant.mpesa_reference !== 'TXN123456',
      'T7. the new occupant of A1 never inherits TXN123456 (no cross-tenant leak)');
    check(depForOccupant && depForOccupant.mpesa_reference === 'TXN77777',
      'T7b. the occupant sees only their own deposit code', depForOccupant && depForOccupant.mpesa_reference);

    // 3. FULL deposit restored on the new unit
    const tTX = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-TX2'`)).rows[0];
    check(r2(tTX.deposit_paid) === 50000, 'T8. B2 tenant account holds the full 50,000 deposit');

    // 4. The reference across every listed surface:
    // — Tenant profile
    r = await call('GET', '/ZZCE-TX2/profile', undefined, adminToken, '/api/tenants');
    const profRef = r.json && r.json.summary && r.json.summary.deposit_reference;
    check(r.status === 200 && profRef && profRef.code === 'TXN123456' && profRef.receipt_number === 'R-DEP-TX1',
      'T9. TENANT PROFILE carries the original transaction code', profRef);
    check((r.json.payments || []).some((p) => p.mpesa_reference === 'TXN123456'),
      'T9b. tenant profile PAYMENT HISTORY shows the original deposit entry');

    // — Deposit ledger / deposit refund records
    r = await call('GET', `/${TX.refund.id}`, undefined, adminToken, '/api/deposit-refunds');
    const drRef = r.json && r.json.refund;
    check(drRef && drRef.deposit_payment_reference === 'TXN123456' && drRef.deposit_payment_receipt === 'R-DEP-TX1',
      'T10. DEPOSIT LEDGER / REFUND RECORD carries the original transaction code', drRef && drRef.deposit_payment_reference);
    check(drRef && r2(drRef.deposit_restored_amount) === 50000,
      'T10b. deposit ledger shows the restored 50,000 against that same reference');

    // — Tenant account statement (data + PDF)
    const stmtTX = await store.getTenantStatement('ZZCE-TX2', '2026-09');
    check(stmtTX && stmtTX.summary.deposit_reference && stmtTX.summary.deposit_reference.code === 'TXN123456',
      'T11. ACCOUNT STATEMENT carries the original transaction code');
    const stmtHtmlTX = buildTenantStatementHtml(stmtTX, 'STMT-TX', '2026-09-30');
    check(stmtHtmlTX.includes('TXN123456') && stmtHtmlTX.includes('R-DEP-TX1'),
      'T11b. statement PDF shows Txn TXN123456 · Receipt R-DEP-TX1');

    // — Unit transfer records (reinstatement record + payment history link)
    const instTX = (await query(`SELECT * FROM deposit_reinstatements WHERE deposit_refund_id = $1`, [TX.refund.id])).rows[0];
    check(instTX && instTX.original_reference === 'TXN123456' && instTX.original_receipt_number === 'R-DEP-TX1'
      && Number(instTX.original_amount) === 50000 && instTX.new_unit === 'ZZCE-TX2'
      && Number(instTX.original_payment_id) === Number(payTX[0].id),
      'T12. UNIT TRANSFER RECORD preserves the original payment identity');
    const forPay = await call('GET', `/reinstatements/for-payments?ids=${payTX[0].id}`, undefined, adminToken, '/api/deposit-refunds');
    check(forPay.status === 200 && (forPay.json.reinstatements || []).some((x) => Number(x.original_payment_id) === Number(payTX[0].id)),
      'T12b. payment history links the restoration to the original deposit entry');

    // — Exit invoices & settlement history
    const exitTX = await store.getExitInvoice(TX.exit.id);
    const depPayTX = await store.getDepositPaymentFor('ZZCE-TX2');
    const exitHtmlTX = buildExitInvoiceHtml(exitTX, {}, depPayTX);
    check(exitHtmlTX.includes('TXN123456') && exitHtmlTX.includes('R-DEP-TX1'),
      'T13. EXIT INVOICE / settlement history carries the original transaction code');
    check(r2(exitTX.deductions_total) === 2150 && !!exitTX.exit_cancelled_at,
      'T13b. settlement history preserved (figures intact, void-flagged)');

    // — Financial reports & reconciliation (Deposits register)
    const regTX = await store.getDepositsAndNewTenants(HOUSE, '2026-01');
    const regRow = (regTX.deposits || []).find((d) => d.mpesa_reference === 'TXN123456');
    check(!!regRow && regRow.receipt_number === 'R-DEP-TX1',
      'T14. FINANCIAL REPORTS (deposits register) carry the original transaction code', regRow);

    // 6. Multi-transfer: original unit → hold → assigned unit (the code
    //    carries through EVERY transfer; identity never changes)
    r = await call('POST', `/${H.refund.id}/cancel-reinstate`, {
      reason: 'Phase 4 — hold deposit, no unit yet', mode: 'hold',
    });
    check(r.status === 200, `T15. deposit held (first transfer) (HTTP ${r.status})`, r.json && r.json.error);
    const instH = (await query(`SELECT * FROM deposit_reinstatements WHERE deposit_refund_id = $1`, [H.refund.id])).rows[0];
    r = await call('POST', `/reinstatements/${instH.id}/assign-unit`, {
      new_house_paybill: HOUSE, new_unit: 'ZZCE-H9',
    }, adminToken, '/api/deposit-refunds');
    check(r.status === 200, `T16. second transfer — unit assigned (HTTP ${r.status})`, r.json && r.json.error);
    const payH = (await query(`SELECT * FROM payments WHERE mpesa_reference = 'TXN99999'`)).rows[0];
    check(payH && payH.receipt_number === 'R-DEP-HT1' && r2(payH.amount) === 13000,
      'T17. identity intact after TWO transfers (code/receipt/amount unchanged)');
    check(payH.origin_tenant_code === 'ZZCE-H1' && payH.origin_unit === 'HT1',
      'T17b. original origin (A1-equivalent) recorded once, never overwritten');
    check(payH.allocation_tenant_code === 'ZZCE-H9' && payH.allocation_unit === 'ZZCE-H9',
      'T17c. code carried forward to the newly assigned unit');
    const depForH9 = await store.getDepositPaymentFor('ZZCE-H9');
    check(depForH9 && depForH9.mpesa_reference === 'TXN99999',
      'T17d. the assigned unit retains the original deposit reference');

    // 7. Duplicate deposit entries / codes prevented across the whole trail
    const trailCounts = await query(
      `SELECT COUNT(*)::int AS n, COUNT(DISTINCT mpesa_reference)::int AS codes
         FROM payments WHERE tenant_code LIKE 'ZZCE%' AND payment_type = 'deposit'`
    );
    const instCounts = await query(`SELECT COUNT(*)::int AS n, COUNT(DISTINCT deposit_refund_id)::int AS refunds FROM deposit_reinstatements WHERE original_tenant_code LIKE 'ZZCE%'`);
    check(trailCounts.rows[0].n === trailCounts.rows[0].codes,
      'T18. every deposit entry has a UNIQUE transaction code (no duplicates)', trailCounts.rows[0]);
    check(instCounts.rows[0].n === 8 && instCounts.rows[0].refunds === 8,
      'T18b. exactly ONE restoration record per cancelled refund (8 flows, 8 records)', instCounts.rows[0]);

    // ══ PHASE 5 — UNIT AVAILABILITY & TENANT REASSIGNMENT ═════════════════
    const idx = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../frontend/js/app.js'), 'utf8');
    // 1+3. available units ACROSS the existing properties (occupied and
    // reserved units are never offered)
    r = await call('GET', '/vacant-units-all');
    const allUnits = (r.json.units || []).map((u) => u.unit);
    check(r.status === 200 && allUnits.includes('ZZCE-K9') && allUnits.includes('ZZCE-M9'),
      'U1. SELECT UNIT lists available units ACROSS all properties', allUnits);
    check(!allUnits.includes('ZZCE-TX2') && !allUnits.includes('ZZCE-H9') && !allUnits.includes('ZZCE-K1'),
      'U2. occupied units are NEVER offered', allUnits);
    check(!allUnits.includes('ZZCE-RS1'),
      'U2b. RESERVED units are never offered', allUnits);

    // 3. original unit occupied → do not assign it; no double occupancy
    r = await call('POST', `/${K.refund.id}/cancel-reinstate`, {
      reason: 'x', mode: 'reassign', new_house_paybill: HOUSE, new_unit: 'ZZCE-TX2',
    });
    check(r.status === 400 && r.json.code === 'UNIT_NOT_VACANT',
      `U3. double occupancy prevented — an assigned unit is never re-assigned (HTTP ${r.status} ${r.json && r.json.code})`);
    r = await call('POST', `/${K.refund.id}/cancel-reinstate`, {
      reason: 'x', mode: 'reassign', new_house_paybill: HOUSE, new_unit: 'ZZCE-RS1',
    });
    check(r.status === 400,
      `U4. RESERVED unit refused before assignment (HTTP ${r.status} ${r.json && r.json.code})`);
    const refundKAfterRefusals = (await query(`SELECT refund_status FROM deposit_refunds WHERE id = $1`, [K.refund.id])).rows[0];
    check(refundKAfterRefusals.refund_status === 'pending',
      'U4b. nothing reinstated until a valid unit is confirmed');

    // 3. CONFIRM — the valid vacant unit is assigned after confirmation
    r = await call('POST', `/${K.refund.id}/cancel-reinstate`, {
      reason: 'Unit confirmed by management', mode: 'reassign', new_house_paybill: HOUSE, new_unit: 'ZZCE-K9',
    });
    check(r.status === 200, `U5. CONFIRM — valid vacant unit assigned (HTTP ${r.status})`, r.json && r.json.error);
    const tK = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-K9'`)).rows[0];
    check(tK.name === 'ZZCE Tenant KE1' && tK.status === 'Active' && r2(tK.deposit_paid) === 6000,
      'U6. new unit occupancy + tenant records updated automatically');
    const occK = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-K1'`)).rows[0];
    check(occK.name === 'ZZCE K New Occupant' && occK.status === 'Active',
      'U7. the other tenant on the original unit is never touched');

    // 5. original ID / deposit code / payment history preserved through the move
    const payK = (await query(`SELECT * FROM payments WHERE tenant_code = 'ZZCE-K1' AND payment_type = 'deposit'`)).rows;
    check(payK.length === 1 && payK[0].mpesa_reference === 'MPESAKE1'
      && payK[0].allocation_tenant_code === 'ZZCE-K9' && payK[0].origin_unit === 'KE1',
      'U8. original ID / deposit transaction code / payment history carried to the new unit');

    // 6. previous AND new unit assignment kept in the tenant's history
    const instK = (await query(`SELECT * FROM deposit_reinstatements WHERE deposit_refund_id = $1`, [K.refund.id])).rows[0];
    check(instK && instK.original_unit === 'KE1' && instK.new_unit === 'ZZCE-K9' && instK.outcome === 'REASSIGNED',
      'U9. previous and new unit assignment recorded in the tenant history');
    r = await call('GET', `/${K.refund.id}/reinstatement-eligibility`);
    check(r.json.reinstatement && r.json.reinstatement.original_unit === 'KE1'
      && r.json.reinstatement.new_unit === 'ZZCE-K9',
      'U9b. unit history surfaced for the UI unit-assignment panel');

    // Held deposit → later assignment (SELECT UNIT / CONFIRM ASSIGNMENT / CANCEL)
    r = await call('POST', `/${M.refund.id}/cancel-reinstate`, { reason: 'Held without unit', mode: 'hold' });
    check(r.status === 200, `U10. deposit held without a unit (HTTP ${r.status})`, r.json && r.json.error);
    const instM = (await query(`SELECT * FROM deposit_reinstatements WHERE deposit_refund_id = $1`, [M.refund.id])).rows[0];
    check(instM && instM.outcome === 'DEPOSIT_ONLY',
      'U10b. hold recorded — no unit assigned yet (assignment comes later)');
    r = await call('POST', `/reinstatements/${instM.id}/assign-unit`, { new_house_paybill: HOUSE, new_unit: 'ZZCE-TX2' }, adminToken, '/api/deposit-refunds');
    check(r.status === 409 && r.json.code === 'UNIT_NOT_VACANT',
      `U11. CONFIRM ASSIGNMENT refuses an occupied unit (HTTP ${r.status} ${r.json && r.json.code})`);
    r = await call('POST', `/reinstatements/${instM.id}/assign-unit`, { new_house_paybill: HOUSE, new_unit: 'ZZCE-RS1' }, adminToken, '/api/deposit-refunds');
    check(r.status === 409,
      `U11b. CONFIRM ASSIGNMENT refuses a reserved unit (HTTP ${r.status} ${r.json && r.json.code})`);
    r = await call('POST', `/reinstatements/${instM.id}/assign-unit`, { new_house_paybill: HOUSE, new_unit: 'ZZCE-M9' }, adminToken, '/api/deposit-refunds');
    check(r.status === 200, `U12. CONFIRM ASSIGNMENT — valid unit assigned (HTTP ${r.status})`, r.json && r.json.error);
    const tM = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZCE-M9'`)).rows[0];
    check(tM.name === 'ZZCE Tenant ME1' && tM.status === 'Active' && r2(tM.deposit_paid) === 7000,
      'U13. held tenant assigned with the full original deposit');
    const payM = await store.getDepositPaymentFor('ZZCE-M9');
    check(!payM || payM.mpesa_reference == null || payM.tenant_code === 'ZZCE-M1',
      'U13b. tenant-account deposit follows the tenant (no payment invented)');
    r = await call('POST', `/reinstatements/${instM.id}/assign-unit`, { new_house_paybill: HOUSE, new_unit: 'ZZCE-K9' }, adminToken, '/api/deposit-refunds');
    check(r.status === 409 && r.json.code === 'NOT_ELIGIBLE',
      `U14. duplicate unit assignment refused — one assignment per reinstatement (HTTP ${r.status} ${r.json && r.json.code})`);

    // 10. Buttons: SELECT UNIT / CONFIRM ASSIGNMENT / CANCEL + availability list
    for (const btn of ['btn-dr-assign-select', 'btn-dr-assign-confirm', 'btn-dr-assign-cancel',
      'ri-available-units', 'dr-unit-assign-panel', 'dr-assign-house', 'dr-assign-unit']) {
      check(idx.includes(`id="${btn}"`), `U15. markup present: ${btn}`);
    }
    check(idx.includes('CONFIRM ASSIGNMENT') && idx.includes('SELECT UNIT') && idx.includes('CANCEL'),
      'U15b. button labels: SELECT UNIT / CONFIRM ASSIGNMENT / CANCEL');
    for (const fn of ['loadRiAvailableUnits', 'renderDrUnitPanel', 'pickRiUnit', 'loadDrAssignHouses']) {
      check(appJs.includes(`function ${fn}`), `U15c. handler present: ${fn}`);
    }
    check(appJs.includes("btn-dr-assign-select')?.addEventListener")
      && appJs.includes("btn-dr-assign-confirm')?.addEventListener")
      && appJs.includes("btn-dr-assign-cancel')?.addEventListener"),
      'U15d. SELECT UNIT / CONFIRM ASSIGNMENT / CANCEL wired in app.js');
    check(appJs.includes('api.drAssignHeldUnit('),
      'U15e. CONFIRM ASSIGNMENT calls the real assign-unit endpoint method');

    // ══ Money + record invariants across the whole suite ══════════════════
    const paymentsAfter = await query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZCE%'`
    );
    check(paymentsAfter.rows[0].n === paymentsBefore.rows[0].n && paymentsAfter.rows[0].s === paymentsBefore.rows[0].s,
      '17. NO duplicate deposit payments (count + totals identical)',
      { before: paymentsBefore.rows[0], after: paymentsAfter.rows[0] });
    const agreementsAfter = await query(`SELECT COUNT(*)::int AS n FROM tenancy_agreements WHERE tenant_code LIKE 'ZZCE%'`);
    check(agreementsAfter.rows[0].n === agreementsBefore.rows[0].n,
      '17b. NO duplicate tenancy agreements');
    const tenantsAfter = await query(`SELECT COUNT(*)::int AS n FROM tenants WHERE tenant_code LIKE 'ZZCE%'`);
    check(tenantsAfter.rows[0].n === tenantsBefore.rows[0].n,
      '17c. NO duplicate tenant records', { before: tenantsBefore.rows[0].n, after: tenantsAfter.rows[0].n });

    // ══ 8. Buttons: markup + handlers + endpoints ═════════════════════════
    for (const btn of ['btn-ei-cancel-exit', 'btn-ri-same', 'btn-ri-select-unit', 'btn-ri-reassign', 'btn-ri-close']) {
      check(idx.includes(`id="${btn}"`), `18. button present: ${btn}`);
    }
    check(idx.includes('CANCEL EXIT / REINSTATE TENANCY') && idx.includes('REINSTATE')
      && idx.includes('SELECT UNIT') && idx.includes('CONFIRM') && idx.includes('CANCEL'),
      '18b. button labels: CANCEL EXIT / REINSTATE / SELECT UNIT / CONFIRM / CANCEL');
    for (const fn of ['openCancelExitFromEi', 'submitRi', 'openDrReinstateModal', 'onRiUnitChange']) {
      check(appJs.includes(`function ${fn}`), `18c. handler present: ${fn}`);
    }
    check(appJs.includes("btn-ei-cancel-exit')?.addEventListener")
      && appJs.includes("btn-ri-select-unit')?.addEventListener")
      && appJs.includes("btn-ri-same')?.addEventListener")
      && appJs.includes("btn-ri-reassign')?.addEventListener")
      && appJs.includes("btn-ri-close')?.addEventListener"),
      '18d. all five buttons wired in app.js');
  } catch (err) {
    check(false, 'suite crashed', err.stack || err.message);
  } finally {
    srv.close();
    await cleanup();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failures:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
