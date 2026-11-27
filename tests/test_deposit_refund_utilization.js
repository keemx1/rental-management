/**
 * Acceptance test — DEPOSIT REFUND UTILIZATION ON ANOTHER UNIT.
 *
 *  1. APPLY REFUND TO ANOTHER UNIT: an admin can apply a finalized refund's
 *     available balance to ANY unit in the system (not restricted to the
 *     refund owner's units)
 *  2. Authorization from the original refund owner + management approval
 *     are required before processing
 *  3. Destination display: property, unit, registered tenant, arrears,
 *     current billing charges, other approved charges; one or MULTIPLE units
 *  4. Existing payment allocation rules followed exactly (agreement ->
 *     arrears -> penalties -> maintenance -> garbage -> other -> water ->
 *     current rent -> deposit); never duplicate payments, never artificial
 *     advances
 *  5. Pre-approval display: original refundable, amount utilized, allocation
 *     per charge, destination unit, remaining destination balance, remaining
 *     refundable balance; utilization above the refund OR above actual
 *     outstanding charges is prevented
 *  6. After approval: unique internal reference (DEPOSIT REFUND UTILIZATION)
 *     capturing owner, source unit, destination unit, receiving tenant, exit
 *     invoice reference, amount, allocation breakdown, utilization date and
 *     approval details
 *  7. Original M-Pesa/bank deposit reference + payment date preserved
 *     SEPARATELY from the internal reference/date; never recorded as a cash,
 *     M-Pesa or bank payment
 *  8. Destination Payment History, balances, invoices and statement updated
 *  9. Official receipt (downloadable) in the receiving tenant's name with
 *     amount, allocation breakdown, source/destination units, internal
 *     reference and utilization date; recorded in the tenant's Payment History
 *  10. Original finalized exit invoice, deductions, refund calculation and
 *     tenant records preserved; remaining refundable available for later
 *     utilization or refund
 *
 * Fixtures: house 999973, tenants ZZDU-*, removed afterwards.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const express = require('express');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const { buildDepositRefundUtilizationHtml } = require('../backend/services/documentStore');

const HOUSE = '999973';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : '')); }
}
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const ymd = (d) => {
  if (d == null) return null;
  const dt = d instanceof Date ? d : new Date(d);
  return isNaN(dt) ? String(d).slice(0, 10)
    : `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
};

async function cleanup() {
  let filePaths = [];
  try {
    const docs = await query(`SELECT file_path FROM documents WHERE tenant_code LIKE 'ZZDU-%' AND file_path IS NOT NULL`);
    filePaths = docs.rows.map((r) => r.file_path).filter(Boolean);
  } catch (_) {}
  for (const sql of [
    `DELETE FROM audit_log WHERE action IN ('deposit_refund_utilized') OR details::text LIKE '%ZZDU%'`,
    `DELETE FROM invoice_register WHERE tenant_code LIKE 'ZZDU-%'`,
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZDU%' OR house_paybill_number = '999973'`,
    `DELETE FROM deposit_refund_utilizations WHERE original_tenant_code LIKE 'ZZDU%' OR destination_tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM deposit_refunds WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM exit_invoices WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM journal_entries WHERE memo LIKE '%ZZDU%'`,
    `DELETE FROM penalties WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM water_invoices WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM tenancy_agreements WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM tenancy_archive WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZDU%'`,
    `DELETE FROM houses WHERE paybill_number = '999973'`,
    `DELETE FROM users WHERE username = 'zzdu-ops'`,
  ]) {
    try { await query(sql, []); } catch (e) { console.error('[cleanup]', e.message); }
  }
  for (const p of filePaths) { try { fs.unlinkSync(p); } catch (_) {} }
}

async function main() {
  await cleanup();
  await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status) VALUES ($1, 'ZZDU House', 9, 'unknown')`, [HOUSE]);

  // ── SOURCE: refund owner (finalized exit + deposit refund) ──────────────
  await store.createTenant({
    tenant_code: 'ZZDU-S1', name: 'ZZDU Refund Owner', phone_number: '+2547008880001',
    property_name: 'ZZDU House', house_id: HOUSE, unit_label: 'DU1',
    rent_amount: 0, deposit_amount: 20000, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(`UPDATE tenants SET deposit_paid = 20000, unit_label = 'DU1' WHERE tenant_code = 'ZZDU-S1'`);
  await query(
    `INSERT INTO payments (tenant_code, amount, payment_date, status, payment_type, receipt_number, mpesa_reference, payment_mode, tenancy_id)
     VALUES ('ZZDU-S1', 20000, '2026-01-15', 'Approved', 'deposit', 'R-DEP-DU1', 'TXNREF123', 'M-Pesa', NULL)`
  );
  const exitS = await store.createExitInvoice('ZZDU-S1', {
    reason: 'End of tenancy (test)', lines: [{ category: 'cleaning', description: 'Exit cleaning', amount: 1500 }],
    rent_treatment: 'full_month',
  });
  await store.finalizeExitInvoice(exitS.id, { move_out_date: '2026-09-15' }, 'zzdu');
  const refund = await store.getDepositRefundByExitInvoice(exitS.id);

  // ── DESTINATION 1: full charge chain ────────────────────────────────────
  await store.createTenant({
    tenant_code: 'ZZDU-D1', name: 'ZZDU Receiving One', phone_number: '+2547008880002',
    property_name: 'ZZDU House', house_id: HOUSE, unit_label: 'DU2',
    rent_amount: 5000, deposit_amount: 10000, move_in_date: '2026-06-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(
    `UPDATE tenants SET deposit_paid = 10000, unit_label = 'DU2', arrears = 3000,
            garbage_fee_amount = 200, garbage_fee_paid = 0,
            water_charge_amount = 300, water_charge_paid = 0,
            rent_paid_this_month = 0
      WHERE tenant_code = 'ZZDU-D1'`
  );
  await query(
    `INSERT INTO penalties (tenant_code, description, amount, invoice_date, status, category, invoice_number, tenancy_id)
     VALUES ('ZZDU-D1', 'Late payment penalty', 1000, '2026-11-01', 'Pending', 'penalty', 'PEN-DU-1', NULL)`
  );
  await query(
    `INSERT INTO penalties (tenant_code, description, amount, invoice_date, status, category, invoice_number, tenancy_id)
     VALUES ('ZZDU-D1', 'Door repair invoice', 800, '2026-11-02', 'Pending', 'maintenance', 'MNT-DU-1', NULL)`
  );
  await query(
    `INSERT INTO water_invoices (wtr_number, tenant_code, billing_month, units_used, total_amount, due_date, status, tenancy_id)
     VALUES ('WTR-DU-1', 'ZZDU-D1', '2026-10', 5, 500, '2026-11-05', 'Finalized', NULL)`
  );

  // ── DESTINATION 2: smaller charge set ───────────────────────────────────
  await store.createTenant({
    tenant_code: 'ZZDU-D2', name: 'ZZDU Receiving Two', phone_number: '+2547008880003',
    property_name: 'ZZDU House', house_id: HOUSE, unit_label: 'DU3',
    rent_amount: 2000, deposit_amount: 5000, move_in_date: '2026-06-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(
    `UPDATE tenants SET deposit_paid = 5000, unit_label = 'DU3', arrears = 500, rent_paid_this_month = 0
      WHERE tenant_code = 'ZZDU-D2'`
  );

  const paymentsBefore = await query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZDU%'`);
  const docsBefore = await query(`SELECT COUNT(*)::int AS n FROM documents WHERE tenant_code LIKE 'ZZDU%'`);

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
  await query(`INSERT INTO users (username, password_hash, display_name, role, is_active) VALUES ('zzdu-ops', 'x', 'ZZDU Operator', 'operator', true)`);
  const ops = (await query(`SELECT id, username, role FROM users WHERE username = 'zzdu-ops'`)).rows[0];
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
    // ══ 1. Available balance ═════════════════════════════════════════════
    check(refund && r2(refund.refundable_amount) === 18500,
      `1. finalized refund available (18,500 = 20,000 deposit − 1,500 deductions), got ${refund && refund.refundable_amount}`);

    // ══ 3. Destination charge display (any unit, any tenant) ═════════════
    let r = await call('POST', '/utilization-charges', { tenant_code: 'ZZDU-D1' });
    check(r.status === 200 && r.json.tenant_name === 'ZZDU Receiving One' && r.json.unit === 'DU2',
      '2. destination display: property / unit / registered tenant', r.json);
    const c1 = r.json.charges;
    check(r2(c1.arrears) === 3000 && r2(c1.rent_due) === 5000 && r2(c1.penalties) === 1000
      && r2(c1.maintenance) === 800 && r2(c1.garbage) === 200 && r2(c1.water) === 800 && r2(c1.total) === 10800,
      '3. arrears, current billing charges and other approved charges displayed', c1);

    // ══ 5. Pre-approval preview (allocation per charge, remaining) ════════
    r = await call('POST', `/${refund.id}/utilization-preview`, { destinations: [{ tenant_code: 'ZZDU-D1', amount: 4000 }] });
    check(r.status === 200, `4. preview generated (HTTP ${r.status})`, r.json && r.json.error);
    const q1 = r.json;
    const q1Alloc = q1.destinations[0].allocation.map((a) => `${a.charge_type}:${a.amount}`).join(' | ');
    check(q1Alloc === 'arrears:3000 | penalty:1000',
      '5. allocation follows the existing chain: ARREARS first, then penalties', q1Alloc);
    check(r2(q1.destinations[0].remaining_destination_balance) === 6800 && r2(q1.remaining_refundable_balance) === 14500,
      '6. remaining destination balance + remaining refundable balance displayed', q1);
    check(r2(q1.refund.refundable_amount) === 18500 && r2(q1.total_utilized) === 4000,
      '7. pre-approval summary shows original refundable and amount utilized');

    // Over the refund / over the destination charges are prevented
    r = await call('POST', `/${refund.id}/utilization-preview`, { destinations: [{ tenant_code: 'ZZDU-D1', amount: 50000 }] });
    check(r.status === 400 && r.json.code === 'ABOVE_AVAILABLE_REFUND',
      `8. utilization above the available refund prevented (HTTP ${r.status} ${r.json && r.json.code})`);
    r = await call('POST', `/${refund.id}/utilization-preview`, { destinations: [{ tenant_code: 'ZZDU-D1', amount: 18000 }] });
    check(r.status === 400 && r.json.code === 'ABOVE_OUTSTANDING',
      `9. allocation above actual outstanding charges prevented — no artificial advances (HTTP ${r.status} ${r.json && r.json.code})`);
    r = await call('POST', `/${refund.id}/apply-utilization`, { destinations: [{ tenant_code: 'ZZDU-D1', amount: 1000 }] });
    check(r.status === 400 && r.json.code === 'OWNER_AUTHORIZATION_REQUIRED',
      `10. owner authorization REQUIRED (HTTP ${r.status} ${r.json && r.json.code})`);
    r = await call('POST', `/${refund.id}/apply-utilization`, {
      destinations: [{ tenant_code: 'ZZDU-D1', amount: 1000 }], owner_authorization: 'x',
    }, opsToken);
    check(r.status === 403, `11. management approval REQUIRED — operators refused (HTTP ${r.status})`);

    // ══ 6+7+8+9. APPLY (single unit) ═════════════════════════════════════
    r = await call('POST', `/${refund.id}/apply-utilization`, {
      destinations: [{ tenant_code: 'ZZDU-D1', amount: 8300 }],
      owner_authorization: 'Owner confirmed in writing — authorization ref AUTH-99',
      notes: 'Phase verification',
    });
    check(r.status === 200, `12. utilization applied (HTTP ${r.status})`, r.json && r.json.error);
    const u1 = (r.json.utilizations || [])[0] || {};
    check(/^GEHPM-DRU-/.test(u1.utilization_ref || ''),
      `13. unique internal transaction reference generated (${u1.utilization_ref})`);
    check(u1.original_tenant_code === 'ZZDU-S1' && u1.source_unit === 'DU1'
      && u1.destination_tenant_code === 'ZZDU-D1' && u1.destination_unit === 'DU2'
      && u1.exit_number === exitS.exit_number && r2(u1.amount_utilized) === 8300
      && String(u1.owner_authorization || '').includes('AUTH-99') && u1.approved_by === admin.username
      && ymd(u1.utilization_date) === new Date().toISOString().slice(0, 10),
      '14. owner / source unit / destination / receiving tenant / exit ref / amount / date / approvals captured', u1);
    const u1Alloc = (typeof u1.allocation_breakdown === 'string' ? JSON.parse(u1.allocation_breakdown) : u1.allocation_breakdown || []);
    const u1Chain = u1Alloc.map((a) => a.charge_type).join(' > ');
    check(u1Chain === 'arrears > penalty > maintenance_charge > garbage > water > water_invoice > rent',
      '15. allocation breakdown per charge follows the existing chain', u1Chain);
    check(u1Alloc.reduce((s, a) => s + Number(a.amount || 0), 0) === 8300,
      '15b. allocation per charge sums exactly to the amount utilized');

    // 7. Original deposit reference preserved SEPARATELY; utilization not cash
    check(u1.original_deposit_reference === 'TXNREF123' && u1.original_deposit_receipt === 'R-DEP-DU1'
      && ymd(u1.original_deposit_date) === '2026-01-15',
      '16. original M-Pesa/bank deposit reference + payment date preserved separately');
    const paymentsAfter = await query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZDU%'`);
    check(paymentsAfter.rows[0].n === paymentsBefore.rows[0].n && paymentsAfter.rows[0].s === paymentsBefore.rows[0].s,
      '17. NOT recorded as a cash/M-Pesa/bank payment (payments untouched)',
      { before: paymentsBefore.rows[0], after: paymentsAfter.rows[0] });

    // 8. Destination balances + invoices updated exactly per the allocation
    const d1 = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZDU-D1'`)).rows[0];
    check(r2(d1.arrears) === 0 && r2(d1.rent_paid_this_month) === 2500
      && r2(d1.garbage_fee_paid) === 200 && r2(d1.water_charge_paid) === 300,
      '18. destination balances updated per the approved allocation', d1);
    const penRow = (await query(`SELECT status FROM penalties WHERE invoice_number = 'PEN-DU-1'`)).rows[0];
    const mntRow = (await query(`SELECT status FROM penalties WHERE invoice_number = 'MNT-DU-1'`)).rows[0];
    const wtrRow = (await query(`SELECT status FROM water_invoices WHERE wtr_number = 'WTR-DU-1'`)).rows[0];
    check(penRow.status === 'Paid' && mntRow.status === 'Paid' && wtrRow.status === 'Paid',
      '19. destination invoices settled (penalty / maintenance / water flipped to Paid)');

    // Refund bookkeeping: utilized tracked, remaining available
    const refundAfter1 = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [refund.id])).rows[0];
    check(r2(refundAfter1.amount_utilized) === 8300 && r2(refundAfter1.remaining_amount) === 10200,
      '20. refund tracks utilization; remaining refundable balance 10,200 kept available', refundAfter1);

    // 9. Official receipt in the receiving tenant's name
    const doc = (await query(`SELECT * FROM documents WHERE tenant_code = 'ZZDU-D1' AND doc_type = 'deposit_refund_utilization'`)).rows[0];
    check(!!doc && doc.doc_number === u1.utilization_ref && r2(doc.amount) === 8300
      && Number(u1.receipt_document_id) === Number(doc.id),
      '21. official receipt generated in the receiving tenant name + linked', doc && doc.doc_number);
    const dl = await fetch(`http://127.0.0.1:${PORT}/api/deposit-refunds/utilizations/${u1.id}/receipt`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    check(dl.status === 200 && dlBuf.slice(0, 4).toString() === '%PDF',
      `22. receipt downloadable (HTTP ${dl.status}, ${dlBuf.length} bytes)`);
    const receiptHtml = buildDepositRefundUtilizationHtml(u1, { name: 'ZZDU Refund Owner', property_name: 'ZZDU House' }, { name: 'ZZDU Receiving One', property_name: 'ZZDU House' }, refundAfter1);
    check(receiptHtml.includes('DEPOSIT REFUND UTILIZATION') && receiptHtml.includes(u1.utilization_ref)
      && receiptHtml.includes('TXNREF123') && receiptHtml.includes('DU1') && receiptHtml.includes('DU2')
      && receiptHtml.includes('8,300'),
      '23. receipt shows amount, allocation, source/destination units, internal ref + utilization date');

    // 8+9. Payment History + statement surfaces
    r = await call('GET', '/ZZDU-D1/profile', undefined, adminToken, '/api/tenants');
    const histRow = (r.json.payments || []).find((p) => p.kind === 'deposit_refund_utilization');
    check(!!histRow && histRow.receipt_number === u1.utilization_ref
      && r2(histRow.amount) === 8300 && histRow.mpesa_reference === 'TXNREF123',
      '24. destination PAYMENT HISTORY records the utilization + its receipt', histRow);
    const stmt = await store.getTenantStatement('ZZDU-D1', '2026-11');
    check(JSON.stringify(stmt).includes(u1.utilization_ref),
      '25. destination tenant statement updated with the utilization');

    // ══ 3. MULTIPLE units in one approval ═════════════════════════════════
    r = await call('POST', `/${refund.id}/apply-utilization`, {
      destinations: [
        { tenant_code: 'ZZDU-D2', amount: 2500 },
        { tenant_code: 'ZZDU-D1', amount: 2000 },
      ],
      owner_authorization: 'Owner confirmed — AUTH-100',
    });
    check(r.status === 200, `26. multi-unit utilization applied (HTTP ${r.status})`, r.json && r.json.error);
    const us = r.json.utilizations || [];
    check(us.length === 2 && us[0].utilization_ref !== us[1].utilization_ref
      && us[0].batch_ref === us[1].batch_ref,
      '27. one record per unit, unique internal references, shared batch');
    const d2 = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZDU-D2'`)).rows[0];
    check(r2(d2.arrears) === 0 && r2(d2.rent_paid_this_month) === 2000,
      '28. second destination settled (arrears first, then current billing)', d2);
    const refundAfter2 = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [refund.id])).rows[0];
    check(r2(refundAfter2.amount_utilized) === 12800 && r2(refundAfter2.remaining_amount) === 5700,
      '29. cumulative utilization tracked — remaining 5,700 still available', refundAfter2);

    // ══ 10. Remaining refundable usable for a later REFUND (and capped) ═══
    let rd = await call('POST', `/${refund.id}/record-refund`, {
      amount: 5700, payment_method: 'M-Pesa', transaction_reference: 'TXNREF123-R', refund_date: '2026-11-22',
    }, adminToken, '/api/deposit-refunds');
    check(rd.status === 200, `30. remaining balance refundable afterwards (HTTP ${rd.status})`, rd.json && rd.json.error);
    rd = await call('POST', `/${refund.id}/record-refund`, {
      amount: 100, payment_method: 'M-Pesa', transaction_reference: 'TXNREF123-R2',
    }, adminToken, '/api/deposit-refunds');
    check(rd.status === 400, `31. refund beyond the remaining balance refused — utilized amounts never re-payable (HTTP ${rd.status})`);

    // ══ 10. Original records preserved ════════════════════════════════════
    const exitAfter = await store.getExitInvoice(exitS.id);
    check(exitAfter.status === 'Finalized' && r2(exitAfter.deductions_total) === 1500
      && r2(exitAfter.deposit_refund) === 18500 && !exitAfter.exit_cancelled_at,
      '32. original finalized exit invoice, deductions and refund calculation preserved');
    const payS = (await query(`SELECT * FROM payments WHERE tenant_code = 'ZZDU-S1'`)).rows;
    check(payS.length === 1 && payS[0].mpesa_reference === 'TXNREF123' && payS[0].receipt_number === 'R-DEP-DU1',
      '33. original deposit transaction never deleted, rewritten or duplicated');

    // Audit trail (requirement 6 capture)
    const aud = (await query(`SELECT * FROM audit_log WHERE action = 'deposit_refund_utilized' ORDER BY id`)).rows;
    check(aud.length === 3, `34. audit entry per utilization record (${aud.length})`);
    const det = typeof aud[0].details === 'string' ? JSON.parse(aud[0].details) : aud[0].details;
    check(det.original_refund_owner === 'ZZDU-S1' && det.destination_unit === 'DU2'
      && det.exit_invoice_reference === exitS.exit_number && det.original_deposit_reference === 'TXNREF123'
      && Array.isArray(det.allocation_breakdown),
      '35. audit captures the full utilization record', Object.keys(det));

    // ══ Buttons & wiring ══════════════════════════════════════════════════
    const idx = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../frontend/js/app.js'), 'utf8');
    for (const btn of ['btn-dr-apply-refund', 'dru-modal', 'btn-dru-preview', 'btn-dru-apply', 'btn-dru-cancel', 'btn-dru-add-row', 'dru-owner-auth']) {
      check(idx.includes(`id="${btn}"`), `36. markup present: ${btn}`);
    }
    check(idx.includes('APPLY REFUND TO ANOTHER UNIT'), '36b. function labelled APPLY REFUND TO ANOTHER UNIT');
    for (const fn of ['openDruModal', 'renderDruQuote', 'collectDruDestinations', 'druRowTemplate']) {
      check(appJs.includes(`function ${fn}`), `36c. handler present: ${fn}`);
    }
    check(appJs.includes('api.druApply(') && appJs.includes('api.druPreview('),
      '36d. preview + apply wired to the real endpoints');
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
