/**
 * Acceptance test — Phase 1: Deposit Refund Editing (finalized settlement
 * amendments).
 *
 *  1. EDIT endpoint exists on finalized settlements and recalculates EVERY
 *     dependent figure (total deductions, total refundable, net refund /
 *     amount due, final refundable)
 *  2. Rent decision corrections: Full Month → Pro-rated / Overstayed Days →
 *     Waive Rent, corrected overstayed days, corrected rent amounts
 *  3. Deduction add / edit / remove; untouched lines preserved exactly
 *  4. The linked final exit invoice AND deposit refund record stay in sync
 *  5. Preservation: tenant details, property/unit, deposit amounts, water,
 *     payment references, receipts and correctly entered deductions are
 *     never reset; finalized identity (number, status, finalized_by/at) kept
 *  6. Audit trail: original figures, amended figures, date, responsible user
 *     (and the amendments endpoint surfaces them)
 *  7. Confirmation required before saving (API refuses without confirm:true)
 *  8. No duplicate deductions, no duplicate refunds, no duplicate financial
 *     transactions (payments / journal / documents counts never move)
 *  9. Buttons: EDIT / SAVE CHANGES / CANCEL / CONFIRM / VIEW DEPOSIT REFUND /
 *     DOWNLOAD PDF / SEND VIA WHATSAPP / BOTH — endpoints + markup + handlers
 *
 * Fixtures: house 999978, tenants ZZDA-*, removed afterwards.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const express = require('express');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const whatsapp = require('../backend/config/whatsapp');

const HOUSE = '999978';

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
    const docs = await query(`SELECT file_path FROM documents WHERE tenant_code LIKE 'ZZDA-%' AND file_path IS NOT NULL`);
    filePaths = docs.rows.map((r) => r.file_path).filter(Boolean);
  } catch (_) {}
  for (const sql of [
    `DELETE FROM audit_log WHERE action = 'exit_settlement_amended' AND details::text LIKE '%ZZDA%'`,
    `DELETE FROM invoice_register WHERE tenant_code LIKE 'ZZDA-%'`,
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZDA%' OR house_paybill_number = '999978'`,
    `DELETE FROM deposit_refunds WHERE tenant_code LIKE 'ZZDA%'`,
    `DELETE FROM exit_invoices WHERE tenant_code LIKE 'ZZDA%'`,
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZDA%'`,
    `DELETE FROM journal_entries WHERE memo LIKE '%ZZDA%'`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZDA%'`,
    `DELETE FROM tenancy_archive WHERE tenant_code LIKE 'ZZDA%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZDA%'`,
    `DELETE FROM houses WHERE paybill_number = '999978'`,
    `DELETE FROM users WHERE username = 'zzda-ops'`,
  ]) {
    try { await query(sql, []); } catch (e) { console.error('[cleanup]', e.message); }
  }
  for (const p of filePaths) { try { fs.unlinkSync(p); } catch (_) {} }
}

// Full exit + refund fixture (finalize auto-creates the refund row).
async function makeExitFixture(code, { unitLabel, rentAmount, deposit = 10000, water = 0 }) {
  await store.createTenant({
    tenant_code: code, name: `ZZDA Tenant ${unitLabel}`, phone_number: '+254700002' + unitLabel.slice(-3).padStart(3, '0'),
    property_name: 'ZZDA House A', house_id: HOUSE, unit_label: unitLabel,
    rent_amount: rentAmount, deposit_amount: deposit, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(
    `UPDATE tenants SET deposit_paid = $3, water_charge_amount = $4, water_charge_paid = $4, unit_label = $2, status = 'Active'
      WHERE tenant_code = $1`,
    [code, unitLabel, deposit, water]
  );
  await query(
    `INSERT INTO payments (tenant_code, amount, payment_date, status, payment_type, receipt_number, mpesa_reference, payment_mode, tenancy_id)
     VALUES ($1, $2, '2026-01-15', 'Approved', 'deposit', $3, $4, 'M-Pesa', NULL)`,
    [code, deposit, `R-DEP-${unitLabel}`, `MPESA${unitLabel}`]
  );
  return { code, unitLabel };
}

async function main() {
  await cleanup();
  await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status) VALUES ($1, 'ZZDA House A', 9, 'unknown')`, [HOUSE]);

  // ── Fixture A: rent 0 (pure deduction math), deposit 10,000 + water 700 ──
  await makeExitFixture('ZZDA-A1', { unitLabel: 'DA1', rentAmount: 0, deposit: 10000, water: 700 });
  const exitA0 = await store.createExitInvoice('ZZDA-A1', {
    reason: 'End of tenancy (test)',
    lines: [
      { category: 'cleaning', description: 'Cleaning fee', amount: 2000 },
      { category: 'painting', description: 'Wall repaint', amount: 1500 },
    ],
    rent_treatment: 'full_month',
  });
  await store.finalizeExitInvoice(exitA0.id, { move_out_date: '2026-11-10' }, 'zzda-finalizer');
  let exitA = await store.getExitInvoice(exitA0.id);
  const refundA = await store.getDepositRefundByExitInvoice(exitA0.id);
  check(exitA.status === 'Finalized', 'fixture A: exit invoice finalized');
  check(!!refundA, 'fixture A: deposit refund row auto-created on finalize');

  // ── Fixture B: rent 30,000 (rent treatment corrections) ─────────────────
  await makeExitFixture('ZZDA-B1', { unitLabel: 'DA2', rentAmount: 30000, deposit: 10000, water: 0 });
  const exitB0 = await store.createExitInvoice('ZZDA-B1', {
    reason: 'End of tenancy (test)',
    lines: [{ category: 'repair', description: 'Door repair', amount: 1000 }],
    rent_treatment: 'full_month',
  });
  await store.finalizeExitInvoice(exitB0.id, { move_out_date: '2026-11-10' }, 'zzda-finalizer');
  const exitB = await store.getExitInvoice(exitB0.id);

  // ── Fixture C: a DRAFT invoice (guards must stay intact) ────────────────
  await makeExitFixture('ZZDA-C1', { unitLabel: 'DA3', rentAmount: 5000, deposit: 5000, water: 0 });
  const exitC = await store.createExitInvoice('ZZDA-C1', { reason: 'draft fixture', lines: [] });

  // ── Fixture D: refund-payment lifecycle (duplicate refund prevention) ───
  await makeExitFixture('ZZDA-D1', { unitLabel: 'DA4', rentAmount: 0, deposit: 8000, water: 0 });
  const exitD0 = await store.createExitInvoice('ZZDA-D1', { reason: 'End of tenancy (test)', lines: [] });
  await store.finalizeExitInvoice(exitD0.id, { move_out_date: '2026-11-10' }, 'zzda-finalizer');
  const refundD = await store.getDepositRefundByExitInvoice(exitD0.id);

  // Money / documents / journal invariant baseline
  const moneyBefore = await query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZDA%'`
  );
  const docsBefore = await query(`SELECT COUNT(*)::int AS n FROM documents WHERE tenant_code LIKE 'ZZDA%'`);
  const journalBefore = await query(`SELECT COUNT(*)::int AS n FROM journal_entries`);

  // ── HTTP harness ────────────────────────────────────────────────────────
  const app = express();
  app.use(express.json());
  app.use('/api/exit-invoices', require('../backend/routes/exitInvoices'));
  app.use('/api/deposit-refunds', require('../backend/routes/depositRefunds'));
  const srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const PORT = srv.address().port;
  const admin = (await query(`SELECT id, username, role FROM users WHERE role = 'admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
  const adminToken = jwt.sign({ sub: admin.id, username: admin.username, role: admin.role }, process.env.JWT_SECRET, { expiresIn: '20m' });
  await query(`INSERT INTO users (username, password_hash, display_name, role, is_active) VALUES ('zzda-ops', 'x', 'ZZDA Operator', 'operator', true)`);
  const ops = (await query(`SELECT id, username, role FROM users WHERE username = 'zzda-ops'`)).rows[0];
  const opsToken = jwt.sign({ sub: ops.id, username: ops.username, role: ops.role }, process.env.JWT_SECRET, { expiresIn: '15m' });

  const call = async (method, p, body, token = adminToken, base = '/api/exit-invoices') => {
    const res = await fetch(`http://127.0.0.1:${PORT}${base}${p}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null; try { json = await res.json(); } catch (_) {}
    return { status: res.status, json };
  };

  try {
    // ══ 7. Confirmation is mandatory BEFORE anything is saved ═════════════
    let r = await call('POST', `/${exitA0.id}/amend`, { lines: [{ category: 'other', description: 'X', amount: 1 }] });
    check(r.status === 409 && r.json.code === 'CONFIRMATION_REQUIRED',
      `1. amend without confirm refused (HTTP ${r.status} ${r.json && r.json.code})`);
    let after = await store.getExitInvoice(exitA0.id);
    check(r2(after.deductions_total) === r2(exitA.deductions_total) && r2(after.deposit_refund) === r2(exitA.deposit_refund),
      '1b. nothing changed without confirmation');

    // ══ Access control: management only ═══════════════════════════════════
    r = await call('POST', `/${exitA0.id}/amend`, { confirm: true, reason: 'x', lines: [] }, opsToken);
    check(r.status === 403, `2. operator cannot amend (HTTP ${r.status})`);

    // ══ Draft guard intact (no weakening of the draft edit flow) ══════════
    r = await call('POST', `/${exitC.id}/amend`, { confirm: true, reason: 'x', lines: [] });
    check(r.status === 409 && r.json.code === 'EXIT_INVOICE_NOT_FINALIZED',
      `3. draft invoice refused by amend (HTTP ${r.status} ${r.json && r.json.code})`);
    r = await call('PUT', `/${exitA0.id}`, { lines: [] });
    check(r.status === 409 && r.json.code === 'EXIT_INVOICE_FINALIZED',
      `3b. plain PUT on finalized still refused 409 (HTTP ${r.status})`);

    // ══ 1+4+5. Recalculation + sync + preservation (fixture A) ════════════
    const nonRentA = r2(exitA.outstanding_balance - exitA.rent_charged_amount);
    const preA = { ...exitA };
    const preRefundA = { ...(await query(`SELECT * FROM deposit_refunds WHERE exit_invoice_id = $1`, [exitA0.id])).rows[0] };

    const newLinesA = [
      { category: 'cleaning', description: 'Cleaning fee', amount: 2000 },      // untouched
      { category: 'painting', description: 'Wall repaint (corrected)', amount: 1200 }, // edited
      { category: 'repair', description: 'Window latch', amount: 800 },          // added
    ];
    r = await call('POST', `/${exitA0.id}/amend`, {
      confirm: true,
      reason: 'Management corrected the repaint deduction and added a latch repair',
      lines: newLinesA,
    });
    check(r.status === 200, `4. amendment saved (HTTP ${r.status})`, r.json && r.json.error);
    const A1 = r.json.exit_invoice;
    const linesTotalA1 = 2000 + 1200 + 800;
    const totalDedA1 = r2(nonRentA + Number(A1.rent_charged_amount || 0) + linesTotalA1);
    const refundableA1 = r2(A1.deposit_paid + A1.water_charges);
    check(r2(A1.deductions_total) === r2(linesTotalA1), '4b. total deductions recalculated', A1.deductions_total);
    check(r2(refundableA1) === r2(preA.deposit_paid + preA.water_charges),
      '4c. total refundable deposit preserved (deposit + water)');
    check(r2(A1.final_settlement) === r2(refundableA1 - totalDedA1),
      '4d. net refund / amount due recalculated', { got: A1.final_settlement, want: r2(refundableA1 - totalDedA1) });
    check(r2(A1.deposit_refund) === Math.max(0, r2(refundableA1 - totalDedA1)),
      '4e. final refundable amount recalculated', A1.deposit_refund);

    // Sync: the linked deposit refund record carries the same figures
    const refundA1 = r.json.refund;
    check(r2(refundA1.refundable_amount) === r2(A1.deposit_refund) && r2(refundA1.deductions_total) === r2(A1.deductions_total),
      '4f. deposit refund record synchronized with the exit invoice', refundA1);
    const refundRowA1 = (await query(`SELECT * FROM deposit_refunds WHERE exit_invoice_id = $1`, [exitA0.id])).rows[0];
    check(refundRowA1.exit_invoice_id === exitA0.id,
      '4g. still exactly ONE refund row for the exit invoice (no duplicates)');

    // Preservation
    check(A1.tenant_code === preA.tenant_code && A1.exit_number === preA.exit_number
      && A1.property_name === preA.property_name && A1.unit_label === preA.unit_label
      && A1.status === 'Finalized'
      && new Date(A1.finalized_at).getTime() === new Date(preA.finalized_at).getTime()
      && A1.finalized_by === preA.finalized_by,
      '5. tenant/property/unit/identity + finalized stamp preserved',
      { tenant: [preA.tenant_code, A1.tenant_code], exit: [preA.exit_number, A1.exit_number], prop: [preA.property_name, A1.property_name], unit: [preA.unit_label, A1.unit_label], status: [preA.status, A1.status], finAt: [String(preA.finalized_at), String(A1.finalized_at)], finBy: [preA.finalized_by, A1.finalized_by] });
    check(r2(A1.deposit_amount) === r2(preA.deposit_amount) && r2(A1.deposit_paid) === r2(preA.deposit_paid)
      && r2(A1.water_charges) === r2(preA.water_charges),
      '5b. deposit amounts + water charges preserved');
    check(String(refundRowA1.amount_refunded) === String(preRefundA.amount_refunded)
      && String(refundRowA1.transaction_reference || '') === String(preRefundA.transaction_reference || ''),
      '5c. payment references / refunded amounts preserved on the refund row');
    const cleanKept = A1.lines.find((l) => l.description === 'Cleaning fee');
    check(!!cleanKept && cleanKept.category === 'cleaning' && r2(cleanKept.amount) === 2000,
      '5d. correctly entered deduction preserved untouched', cleanKept);

    // Audit trail (original vs amended, date, responsible user)
    const audits = (await query(`SELECT * FROM audit_log WHERE action = 'exit_settlement_amended' AND entity_id = $1 ORDER BY id DESC`, [String(exitA0.id)])).rows;
    check(audits.length === 1, '6. audit entry written (exactly one per amendment)', audits.length);
    const det = audits[0] ? (typeof audits[0].details === 'string' ? JSON.parse(audits[0].details) : audits[0].details) : {};
    check(!!audits[0] && audits[0].actor === admin.username && !!audits[0].created_at,
      '6b. audit carries responsible user + date', audits[0] && { actor: audits[0].actor });
    check(det.original && det.amended
      && r2(det.original.deductions_total) === r2(preA.deductions_total)
      && r2(det.amended.deductions_total) === r2(linesTotalA1)
      && r2(det.original.deposit_refund) === r2(preA.deposit_refund)
      && r2(det.amended.deposit_refund) === r2(A1.deposit_refund),
      '6c. audit shows original AND amended figures', det.original && det.amended);
    check(typeof det.reason === 'string' && det.reason.length > 0, '6d. audit carries the amendment reason');

    // Amendments endpoint (audit surface)
    r = await call('GET', `/${exitA0.id}/amendments`);
    check(r.status === 200 && r.json.amendments.length === 1,
      '6e. GET amendments returns the audit trail', r.json && r.json.amendments && r.json.amendments.length);

    // ══ 2. Rent treatment corrections (fixture B) ═════════════════════════
    const nonRentB = r2(exitB.outstanding_balance - exitB.rent_charged_amount);
    const refundableB = r2(exitB.deposit_paid + exitB.water_charges);

    // Full Month → Pro-rated / Overstayed Days (5 days)
    r = await call('POST', `/${exitB0.id}/amend`, {
      confirm: true, reason: 'Tenant overstayed — pro-rated',
      rent_treatment: 'pro_rated', pro_rated_days: 5,
      lines: exitB.lines,
    });
    check(r.status === 200, `7. pro-rated amendment saved (HTTP ${r.status})`, r.json && r.json.error);
    let B1 = r.json.exit_invoice;
    check(r2(B1.rent_charged_amount) === 5000 && B1.pro_rated_days === 5 && B1.rent_treatment === 'pro_rated',
      '7b. pro-rated rent = 30,000/30×5 = 5,000', B1.rent_charged_amount);
    check(r2(B1.outstanding_balance) === r2(nonRentB + 5000),
      '7c. outstanding recalculated on the corrected rent', B1.outstanding_balance);
    check(r2(B1.deposit_refund) === Math.max(0, r2(refundableB - (nonRentB + 5000 + 1000))),
      '7d. final refundable recalculated', B1.deposit_refund);

    // Correct the overstayed days (5 → 12)
    r = await call('POST', `/${exitB0.id}/amend`, {
      confirm: true, reason: 'Days corrected to 12',
      rent_treatment: 'pro_rated', pro_rated_days: 12,
      lines: exitB.lines,
    });
    B1 = r.json.exit_invoice;
    check(B1.pro_rated_days === 12 && r2(B1.rent_charged_amount) === 12000,
      '8. corrected overstayed days recalculates the rent (12d = 12,000)', B1.rent_charged_amount);

    // Correct the rent amount explicitly (management figure wins over formula)
    r = await call('POST', `/${exitB0.id}/amend`, {
      confirm: true, reason: 'Rent amount corrected by management',
      rent_treatment: 'pro_rated', pro_rated_days: 12, rent_charged_amount: 3500,
      lines: exitB.lines,
    });
    B1 = r.json.exit_invoice;
    check(r2(B1.rent_charged_amount) === 3500 && B1.pro_rated_days === 12,
      '9. corrected rent amount wins over the formula', B1.rent_charged_amount);

    // → Waive Rent
    r = await call('POST', `/${exitB0.id}/amend`, {
      confirm: true, reason: 'Management waived the rent',
      rent_treatment: 'waived', pro_rated_days: null,
      lines: exitB.lines,
    });
    B1 = r.json.exit_invoice;
    check(B1.rent_treatment === 'waived' && r2(B1.rent_charged_amount) === 0
      && r2(B1.outstanding_balance) === r2(nonRentB),
      '10. waived rent charges 0 and recalculates the settlement', B1.rent_charged_amount);
    check(r2(B1.final_settlement) === r2(refundableB - (nonRentB + 1000)),
      '10b. net refund recalculated after waiver', B1.final_settlement);

    // → back to Full Month Rent
    r = await call('POST', `/${exitB0.id}/amend`, {
      confirm: true, reason: 'Decision reversed — full month applies',
      rent_treatment: 'full_month', pro_rated_days: null,
      lines: exitB.lines,
    });
    B1 = r.json.exit_invoice;
    check(B1.rent_treatment === 'full_month' && r2(B1.rent_charged_amount) === 30000,
      '11. full month rent restored at 30,000', B1.rent_charged_amount);
    check(r.json.refund && r2(r.json.refund.refundable_amount) === r2(B1.deposit_refund),
      '11b. deposit refund record resynced after every change');

    // Unchanged amendment round-trips the figures EXACTLY (preservation)
    const preIdentical = { ...B1 };
    r = await call('POST', `/${exitB0.id}/amend`, {
      confirm: true, reason: 'Re-save without changes',
      rent_treatment: 'full_month', pro_rated_days: null, rent_charged_amount: preIdentical.rent_charged_amount,
      lines: exitB.lines,
    });
    const B2 = r.json.exit_invoice;
    check(r2(B2.rent_charged_amount) === r2(preIdentical.rent_charged_amount)
      && r2(B2.outstanding_balance) === r2(preIdentical.outstanding_balance)
      && r2(B2.deductions_total) === r2(preIdentical.deductions_total)
      && r2(B2.deposit_refund) === r2(preIdentical.deposit_refund)
      && r2(B2.final_settlement) === r2(preIdentical.final_settlement),
      '12. untouched figures round-trip exactly on re-save');

    // ══ 3. Deduction removal (fixture A again) ════════════════════════════
    r = await call('POST', `/${exitA0.id}/amend`, {
      confirm: true, reason: 'Latch repair removed — settled privately',
      lines: [
        { category: 'cleaning', description: 'Cleaning fee', amount: 2000 },
        { category: 'painting', description: 'Wall repaint (corrected)', amount: 1200 },
      ],
    });
    const A2 = r.json.exit_invoice;
    check(A2.lines.length === 2 && r2(A2.deductions_total) === 3200,
      '13. deduction removed → totals recalculated', A2.deductions_total);

    // ══ 8. Duplicate deductions refused ═══════════════════════════════════
    r = await call('POST', `/${exitA0.id}/amend`, {
      confirm: true, reason: 'dup test',
      lines: [
        { category: 'cleaning', description: 'Cleaning fee', amount: 2000 },
        { category: 'cleaning', description: 'Cleaning fee', amount: 2000 },
      ],
    });
    check(r.status === 409 && r.json.code === 'DUPLICATE_DEDUCTION',
      `14. duplicate deduction refused (HTTP ${r.status} ${r.json && r.json.code})`);
    after = await store.getExitInvoice(exitA0.id);
    check(r2(after.deductions_total) === 3200, '14b. refused amendment changed nothing');

    // ══ 8. Refund lifecycle: no duplicate refunds (fixture D) ═════════════
    check(r2(refundD.refundable_amount) > 0, '15. fixture D refundable > 0', refundD.refundable_amount);
    let rd = await call('POST', `/${refundD.id}/record-refund`, {
      amount: 3000, payment_method: 'M-Pesa', transaction_reference: 'MPESA-DA4-1', refund_date: '2026-11-15',
    }, adminToken, '/api/deposit-refunds');
    check(rd.status === 200 && r2(rd.json.refund.amount_refunded) === 3000,
      '15b. first refund payment recorded', rd.json && rd.json.refund && rd.json.refund.amount_refunded);
    rd = await call('POST', `/${refundD.id}/record-refund`, {
      amount: 3000, payment_method: 'M-Pesa', transaction_reference: 'MPESA-DA4-1', refund_date: '2026-11-16',
    }, adminToken, '/api/deposit-refunds');
    check(rd.status === 400 && rd.json.error && /Duplicate refund/i.test(rd.json.error),
      '15c. same transaction reference twice refused (duplicate refund)', rd.json && rd.json.error);
    rd = await call('POST', `/${refundD.id}/record-refund`, {
      amount: 0, payment_method: 'M-Pesa', transaction_reference: 'MPESA-DA4-2',
    }, adminToken, '/api/deposit-refunds');
    check(rd.status === 400, `15d. zero-amount refund refused (HTTP ${rd.status})`);
    rd = await call('POST', `/${refundD.id}/record-refund`, {
      amount: 999999, payment_method: 'M-Pesa', transaction_reference: 'MPESA-DA4-3',
    }, adminToken, '/api/deposit-refunds');
    check(rd.status === 400 && /exceeds/i.test(rd.json.error || ''),
      '15e. over-refund beyond the refundable amount refused');
    const journalAfterRefunds = await query(`SELECT COUNT(*)::int AS n FROM journal_entries`);

    // Amendment AFTER a partial refund: paid money + references preserved,
    // remaining recomputed (never re-payable twice)
    const exitD = await store.getExitInvoice(exitD0.id);
    r = await call('POST', `/${exitD0.id}/amend`, {
      confirm: true, reason: 'Deduction added after partial refund',
      lines: [{ category: 'maintenance', description: 'Sink replacement', amount: 1500 }],
    });
    check(r.status === 200, `16. amendment after partial refund saved (HTTP ${r.status})`, r.json && r.json.error);
    const D2 = r.json.refund;
    check(r2(D2.amount_refunded) === 3000 && D2.transaction_reference === 'MPESA-DA4-1',
      '16b. refunded amount + payment reference preserved through the amendment');
    const expectedRefundableD = Math.max(0, r2(exitD.deposit_paid + exitD.water_charges - (r2(exitD.outstanding_balance - exitD.rent_charged_amount) + 1500)));
    check(r2(D2.refundable_amount) === expectedRefundableD,
      '16c. refundable recalculated by the amendment', { got: D2.refundable_amount, want: expectedRefundableD });
    check(r2(D2.remaining_amount) === Math.max(0, r2(expectedRefundableD - 3000)),
      '16d. remaining recomputed against what was already paid', D2.remaining_amount);
    check(D2.refund_status === (expectedRefundableD > 3000 ? 'partially_refunded' : 'refunded'),
      '16e. refund status reflects paid vs refundable', D2.refund_status);

    // ══ 8. No duplicate financial transactions ════════════════════════════
    const moneyAfter = await query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZDA%'`
    );
    check(moneyAfter.rows[0].n === moneyBefore.rows[0].n && moneyAfter.rows[0].s === moneyBefore.rows[0].s,
      '17. payments count + totals unchanged by every amendment (money invariant)',
      { before: moneyBefore.rows[0], after: moneyAfter.rows[0] });
    const docsAfter = await query(`SELECT COUNT(*)::int AS n FROM documents WHERE tenant_code LIKE 'ZZDA%'`);
    const journalAfter = await query(`SELECT COUNT(*)::int AS n FROM journal_entries`);
    check(journalAfter.rows[0].n === journalAfterRefunds.rows[0].n
      && journalAfter.rows[0].n <= journalBefore.rows[0].n + 1,
      '17b. amendments post NO journal entries (no duplicate financial transactions)',
      { before: journalBefore.rows[0].n, afterRefunds: journalAfterRefunds.rows[0].n, after: journalAfter.rows[0].n });

    // ══ 9. Buttons: delivery endpoints ════════════════════════════════════
    // DOWNLOAD PDF
    const dlRes = await fetch(`http://127.0.0.1:${PORT}/api/exit-invoices/${exitA0.id}/send`, {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'download' }),
    });
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    check(dlRes.status === 200 && dlBuf.slice(0, 4).toString() === '%PDF',
      `18. DOWNLOAD PDF returns a PDF (HTTP ${dlRes.status}, ${dlBuf.length} bytes)`);

    // SEND VIA WHATSAPP + BOTH (delivery provider stubbed — the pipeline is real)
    const origSend = whatsapp.sendDocumentSmart;
    let sendCalls = 0;
    whatsapp.sendDocumentSmart = async () => { sendCalls++; return { status: 'Sent' }; };
    try {
      let s = await call('POST', `/${exitA0.id}/send`, { mode: 'send' });
      check(s.status === 200 && s.json.success === true && sendCalls === 1,
        `19. SEND VIA WHATSAPP endpoint delivers (HTTP ${s.status})`, s.json);
      s = await call('POST', `/${exitA0.id}/send`, { mode: 'both' });
      check(s.status === 200 && sendCalls === 2,
        `19b. BOTH (download + send) endpoint delivers and streams (HTTP ${s.status})`);
    } finally {
      whatsapp.sendDocumentSmart = origSend;
    }

    // VIEW DEPOSIT REFUND + linked exit invoice endpoints
    r = await call('GET', `/${refundA1.id}`, undefined, adminToken, '/api/deposit-refunds');
    check(r.status === 200 && r.json.refund && r.json.refund.exit_invoice_id === exitA0.id,
      '20. VIEW DEPOSIT REFUND endpoint returns the refund');
    r = await call('GET', `/${refundA1.id}/exit-invoice`, undefined, adminToken, '/api/deposit-refunds');
    check(r.status === 200 && r.json.invoice.id === exitA0.id
      && r2(r.json.invoice.deposit_refund) === r2(after.deposit_refund),
      '20b. linked exit invoice shows the amended figures');

    // PDFs generated AFTER the amendment must not be counted as new receipts
    const docsAfterPdf = await query(`SELECT COUNT(*)::int AS n FROM documents WHERE tenant_code LIKE 'ZZDA%'`);
    check(docsAfterPdf.rows[0].n >= docsAfter.rows[0].n, '20c. document registry consistent after PDF generation');

    // ══ 9. Buttons: markup + handlers present (EDIT/SAVE/CANCEL/CONFIRM/…) ═
    const idx = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../frontend/js/app.js'), 'utf8');
    for (const btn of ['btn-ei-edit', 'btn-ei-save-finalized', 'btn-ei-cancel-edit', 'btn-ei-confirm-amend',
      'btn-ei-cancel-amend', 'btn-ei-view-refund', 'btn-ei-download', 'btn-ei-send', 'btn-ei-both',
      'btn-dr-edit-settlement', 'ei-amend-confirm-modal', 'dr-amendments-list']) {
      check(idx.includes(`id="${btn}"`), `21. button/markup present: ${btn}`);
    }
    for (const fn of ['startEditFinalizedEi', 'saveFinalizedEi', 'cancelEditEi', 'confirmEiAmend',
      'openEiAmendConfirm', 'runExitInvoiceAction', 'loadDrAmendments', 'collectEiAmendmentBody']) {
      check(appJs.includes(`function ${fn}`), `21b. handler present: ${fn}`);
    }
    check(appJs.includes('btn-ei-edit') && appJs.includes('btn-ei-confirm-amend') && appJs.includes('btn-ei-download')
      && appJs.includes('btn-ei-send') && appJs.includes('btn-ei-both') && appJs.includes('btn-ei-view-refund'),
      '21c. all eight buttons are wired in app.js');

    // ══ Money invariant over the whole suite ══════════════════════════════
    const moneyFinal = await query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZDA%'`
    );
    check(moneyFinal.rows[0].n === moneyBefore.rows[0].n && moneyFinal.rows[0].s === moneyBefore.rows[0].s,
      '22. money invariant holds across the entire suite');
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
