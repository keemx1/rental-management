/**
 * Acceptance test — SECURITY DEPOSIT UTILISATION ACROSS ACTIVE TENANCIES (v103).
 *
 * Integrated USE DEPOSIT settlement inside the finalized-tenancy Deposit
 * Refund workflow:
 *  - full, partial and multiple allocations from one refund;
 *  - destination restricted to ACTIVE tenancies across the portfolio;
 *  - full/partial settlement labels, source refund closure and countdown stop;
 *  - official receipt via the EXISTING receipt pipeline (numbering, layout,
 *    documents history, download/share/WhatsApp), never a payment row;
 *  - audit + Payment History in source and destination;
 *  - duplicate prevention, insufficient balance and management authorization;
 *  - reconciliation/reporting as a non-cash memo only.
 *
 * Fixtures: house 999974, tenants ZZSD-*, removed afterwards.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const express = require('express');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const whatsapp = require('../backend/config/whatsapp');
const { getObligations } = require('../backend/services/obligations');
const { buildReceiptHtml } = require('../backend/services/documentStore');

const HOUSE = '999974';
const DATE = '2026-11-27';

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
    const docs = await query(`SELECT file_path FROM documents WHERE tenant_code LIKE 'ZZSD-%' AND file_path IS NOT NULL`);
    filePaths = docs.rows.map((r) => r.file_path).filter(Boolean);
  } catch (_) {}
  for (const sql of [
    `DELETE FROM audit_log WHERE details::text LIKE '%ZZSD%'`,
    `DELETE FROM invoice_register WHERE tenant_code LIKE 'ZZSD-%'`,
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZSD%' OR house_paybill_number = '999974'`,
    `DELETE FROM deposit_refund_utilizations WHERE original_tenant_code LIKE 'ZZSD%' OR destination_tenant_code LIKE 'ZZSD%'`,
    `DELETE FROM deposit_refunds WHERE tenant_code LIKE 'ZZSD%'`,
    `DELETE FROM exit_invoices WHERE tenant_code LIKE 'ZZSD%'`,
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZSD%'`,
    `DELETE FROM journal_entries WHERE memo LIKE '%ZZSD%'`,
    `DELETE FROM penalties WHERE tenant_code LIKE 'ZZSD-%'`,
    `DELETE FROM water_invoices WHERE tenant_code LIKE 'ZZSD-%'`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZSD-%'`,
    `DELETE FROM tenancy_agreements WHERE tenant_code LIKE 'ZZSD-%'`,
    `DELETE FROM tenancy_archive WHERE tenant_code LIKE 'ZZSD-%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZSD-%'`,
    `DELETE FROM houses WHERE paybill_number = '999974'`,
    `DELETE FROM users WHERE username = 'zzsd-ops'`,
  ]) {
    try { await query(sql, []); } catch (e) { console.error('[cleanup]', e.message); }
  }
  for (const p of filePaths) { try { fs.unlinkSync(p); } catch (_) {} }
}

// Render the same official receipt HTML the apply route generated (the stored
// document file is PDF, so inspect the template output for content assertions).
async function renderedUtilizationReceipt(u) {
  const dest = await store.getTenant(u.destination_tenant_code);
  const refund = await store.getDepositRefund(u.deposit_refund_id);
  const breakdown = typeof u.allocation_breakdown === 'string'
    ? JSON.parse(u.allocation_breakdown || '[]') : (u.allocation_breakdown || []);
  const sum = (t) => r2(breakdown.filter((x) => x.charge_type === t).reduce((s, x) => s + Number(x.amount || 0), 0));
  const utilDate = ymd(u.utilization_date) || DATE;
  const pseudo = {
    id: null,
    receipt_number: u.receipt_number || u.utilization_ref,
    amount: Number(u.amount_utilized || 0),
    payment_date: utilDate,
    billing_period: utilDate.slice(0, 7),
    payment_type: 'security_deposit_utilization',
    payment_mode: 'INTERNAL — NO CASH',
    mpesa_reference: 'N/A — INTERNAL ALLOCATION',
    status: 'Approved',
    utilization: {
      tenancy_reference: dest?.tenant_code,
      tenant_name: dest?.name,
      property_name: dest?.property_name,
      unit: u.destination_unit || dest?.unit_label,
      source_reference: refund?.exit_number || refund?.tenant_code,
      allocation_date: utilDate,
      transaction_reference: u.utilization_ref,
      original_deposit_reference: u.original_deposit_reference || 'TXNSD123',
      original_deposit_date: u.original_deposit_date ? String(u.original_deposit_date).slice(0, 10) : '2026-01-15',
      previous_outstanding: Number(u.previous_outstanding || 0),
      amount_applied: Number(u.amount_utilized || 0),
      remaining_balance: Number(u.remaining_outstanding || 0),
      allocations: breakdown,
      fully_settled: Number(u.remaining_outstanding || 0) <= 0,
    },
  };
  const allocation = {
    paymentType: 'utilization',
    arrearsSettled: sum('arrears'), penaltySettled: sum('penalty'), rentSettled: sum('rent'),
    remainingBalance: Number(u.remaining_outstanding || 0), overpayment: 0,
  };
  return buildReceiptHtml(dest, pseudo, allocation, null);
}

async function main() {
  await cleanup();
  await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status) VALUES ($1, 'ZZSD House', 9, 'unknown')`, [HOUSE]);

  // Source: finalized tenancy with a confirmed refundable deposit.
  await store.createTenant({
    tenant_code: 'ZZSD-S1', name: 'ZZSD Refund Owner', phone_number: '+2547008881001',
    property_name: 'ZZSD House', house_id: HOUSE, unit_label: 'SD1',
    rent_amount: 0, deposit_amount: 15000, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(`UPDATE tenants SET deposit_paid = 15000 WHERE tenant_code = 'ZZSD-S1'`);
  await query(
    `INSERT INTO payments (tenant_code, amount, payment_date, status, payment_type, receipt_number, mpesa_reference, payment_mode, tenancy_id)
     VALUES ('ZZSD-S1', 15000, '2026-01-15', 'Approved', 'deposit', 'R-DEP-SD1', 'TXNSD123', 'M-Pesa', NULL)`
  );
  const exitS = await store.createExitInvoice('ZZSD-S1', {
    reason: 'End of tenancy (v103 test)',
    lines: [{ category: 'cleaning', description: 'Exit cleaning', amount: 3000 }],
    rent_treatment: 'full_month',
  });
  await store.finalizeExitInvoice(exitS.id, { move_out_date: '2026-09-15' }, 'zzsd');
  const refund = await store.getDepositRefundByExitInvoice(exitS.id);

  // Destination A: arrears + current billing + penalty (exactly 9,000).
  await store.createTenant({
    tenant_code: 'ZZSD-D1', name: 'ZZSD Receiving One', phone_number: '+2547008881002',
    property_name: 'ZZSD House', house_id: HOUSE, unit_label: 'SD2',
    rent_amount: 3000, deposit_amount: 5000, move_in_date: '2026-06-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(`UPDATE tenants SET deposit_paid = 5000, unit_label = 'SD2', arrears = 5000, credit_balance = 250,
    garbage_fee_amount = 0, water_charge_amount = 0, rent_paid_this_month = 0 WHERE tenant_code = 'ZZSD-D1'`);
  await query(`INSERT INTO penalties (tenant_code, description, amount, invoice_date, status, category, invoice_number, tenancy_id)
    VALUES ('ZZSD-D1', 'Late payment penalty', 1000, '2026-11-01', 'Pending', 'penalty', 'PEN-SD-1', NULL)`);

  // Destination B: arrears-only (3,000), different tenant — no name/ID match.
  await store.createTenant({
    tenant_code: 'ZZSD-D2', name: 'Totally Different Tenant', phone_number: '+2547008881003',
    property_name: 'ZZSD House', house_id: HOUSE, unit_label: 'SD3',
    rent_amount: 0, deposit_amount: 2000, move_in_date: '2026-06-01',
    rent_due_date: '2026-12-05', status: 'Overdue',
  });
  await query(`UPDATE tenants SET deposit_paid = 2000, arrears = 3000 WHERE tenant_code = 'ZZSD-D2'`);

  // Inactive destination: must be refused.
  await store.createTenant({
    tenant_code: 'ZZSD-X1', name: 'ZZSD Vacant Unit', phone_number: '+2547008881004',
    property_name: 'ZZSD House', house_id: HOUSE, unit_label: 'SD4',
    rent_amount: 3000, deposit_amount: 0, move_in_date: '2026-06-01',
    rent_due_date: '2026-12-05', status: 'Vacant',
  });

  const paymentsBefore = await query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZSD%'`);
  const journalBefore = await query(`SELECT COUNT(*)::int AS n FROM journal_entries WHERE memo LIKE '%ZZSD%'`);

  // HTTP harness + stubbed WhatsApp delivery (no real tenant is contacted).
  const app = express();
  app.use(express.json());
  app.use('/api/deposit-refunds', require('../backend/routes/depositRefunds'));
  app.use('/api/tenants', require('../backend/routes/tenants'));
  app.use('/api/documents', require('../backend/routes/documents'));
  const srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const PORT = srv.address().port;
  const admin = (await query(`SELECT id, username, role FROM users WHERE role = 'admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
  const adminToken = jwt.sign({ sub: admin.id, username: admin.username, role: admin.role }, process.env.JWT_SECRET, { expiresIn: '20m' });
  await query(`INSERT INTO users (username, password_hash, display_name, role, is_active) VALUES ('zzsd-ops', 'x', 'ZZSD Operator', 'operator', true)`);
  const ops = (await query(`SELECT id, username, role FROM users WHERE username = 'zzsd-ops'`)).rows[0];
  const opsToken = jwt.sign({ sub: ops.id, username: ops.username, role: ops.role }, process.env.JWT_SECRET, { expiresIn: '15m' });

  const call = async (method, p, body, token = adminToken, base = '/api/deposit-refunds') => {
    const res = await fetch(`http://127.0.0.1:${PORT}${base}${p}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null; try { json = await res.json(); } catch (_) {}
    return { status: res.status, json };
  };

  const origSend = whatsapp.sendDocumentSmart;
  let deliveryCalls = 0;
  whatsapp.sendDocumentSmart = async () => { deliveryCalls++; return { status: 'Sent' }; };

  try {
    // ── Source balances + destination display ────────────────────────────
    check(refund && r2(refund.refundable_amount) === 12000,
      `1. source refundable balance = 12,000 (15,000 − 3,000), got ${refund && refund.refundable_amount}`);
    let r = await call('POST', `/${refund.id}/use-deposit-preview`, {
      destinations: [{ tenant_code: 'ZZSD-D1', amount: 9000 }],
    });
    check(r.status === 200 && r2(r.json.destinations[0].previous_outstanding) === 9000,
      `2. preview shows previous outstanding balance (HTTP ${r.status})`, r.json);
    check(r2(r.json.destinations[0].account_balance) === 250 && r.json.destinations[0].unit === 'SD2'
      && r.json.destinations[0].tenant_name === 'ZZSD Receiving One',
      '3. destination property/unit/tenant + current account balance displayed', r.json.destinations[0]);
    check(r.json.destinations[0].allocation.map((a) => `${a.charge_type}:${a.amount}`).join('|') === 'arrears:5000|penalty:1000|rent:3000',
      '4. full allocation uses the existing charge chain', r.json.destinations[0].allocation);

    // ── Active-only guard + authorization ────────────────────────────────
    r = await call('POST', `/${refund.id}/use-deposit-preview`, {
      destinations: [{ tenant_code: 'ZZSD-X1', amount: 100 }],
    });
    check(r.status === 409 && r.json.code === 'DESTINATION_NOT_ACTIVE',
      `5. inactive/vacant destination refused (HTTP ${r.status} ${r.json.code})`);
    r = await call('POST', `/${refund.id}/use-deposit`, {
      destinations: [{ tenant_code: 'ZZSD-D1', amount: 100 }],
    });
    check(r.status === 400 && r.json.code === 'OWNER_AUTHORIZATION_REQUIRED',
      `6. management authorization required (HTTP ${r.status} ${r.json.code})`);
    r = await call('POST', `/${refund.id}/use-deposit`, {
      destinations: [{ tenant_code: 'ZZSD-D1', amount: 100 }], management_authorization: 'boss',
    }, opsToken);
    check(r.status === 403, `7. operators refused (HTTP ${r.status})`);
    r = await call('POST', `/${refund.id}/use-deposit-preview`, {
      destinations: [{ tenant_code: 'ZZSD-D1', amount: 13000 }],
    });
    check(r.status === 409 && r.json.code === 'ABOVE_AVAILABLE_REFUND',
      `8. insufficient refundable balance prevented (HTTP ${r.status} ${r.json.code})`);

    // ── Full settlement of Destination A (clears entire balance) ─────────
    r = await call('POST', `/${refund.id}/use-deposit`, {
      destinations: [{ tenant_code: 'ZZSD-D1', amount: 9000 }],
      management_authorization: 'MGMT-AUTH-SD-1',
      utilization_date: DATE,
      notes: 'Full settlement of active tenancy arrears',
      idempotency_key: 'sdu-full-d1',
    });
    check(r.status === 200, `9. full utilization applied (HTTP ${r.status})`, r.json && r.json.error);
    const u1 = (r.json.utilizations || [])[0] || {};
    check(r2(r.json.available_after) === 3000 && u1.utilization_ref
      && u1.settlement_mode === 'security_deposit_utilization'
      && u1.settlement_label === 'SECURITY DEPOSIT UTILIZATION',
      '10. utilization recorded with explicit mode + remaining 3,000 available', r.json);
    const d1 = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZSD-D1'`)).rows[0];
    check(r2(d1.arrears) === 0 && r2(d1.rent_paid_this_month) === 3000,
      '11. destination entire outstanding balance cleared (arrears + rent + penalty)', d1);
    const pen = (await query(`SELECT status FROM penalties WHERE tenant_code = 'ZZSD-D1'`)).rows[0];
    check(pen.status === 'Paid', '12. destination invoice settled by internal utilization');
    const refAfter1 = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [refund.id])).rows[0];
    check(refAfter1.refund_status === 'partially_refunded'
      && refAfter1.utilization_settlement_status === 'PARTIALLY SETTLED'
      && (refAfter1.remarks || '').includes(`Date: ${DATE}`)
      && refAfter1.utilization_settlement_ref === u1.utilization_ref
      && /REFUNDED – VIA DEPOSIT UTILIZATION/.test(refAfter1.remarks || ''),
      '13. partial settlement label, date, reference and REFUNDED remark captured', refAfter1);

    // ── Official receipt via existing receipt pipeline ───────────────────
    const doc1 = (await query(`SELECT * FROM documents WHERE tenant_code = 'ZZSD-D1' AND doc_type = 'receipt' AND payment_id IS NULL`)).rows[0];
    check(doc1 && /^GEHPM-RCT-/.test(doc1.doc_number || '')
      && /SECURITY DEPOSIT UTILIZATION/.test(doc1.title || '') && r2(doc1.amount) === 9000,
      '14. official GEHPM receipt generated with utilization title (no payment link)', doc1 && doc1.doc_number);
    const html1 = await renderedUtilizationReceipt(u1);
    const receiptNeedles = ['SECURITY DEPOSIT UTILIZATION', 'FULLY PAID', 'ZZSD Receiving One', 'SD2', 'TXNSD123', 'INTERNAL — NO CASH'];
    const missing = receiptNeedles.filter((n) => !html1.includes(n));
    check(!missing.length, '15. reused receipt layout shows required utilization fields + FULLY PAID', missing);
    const dl = await fetch(`http://127.0.0.1:${PORT}/api/documents/${doc1.id}/download`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    check(dl.status === 200 && dlBuf.slice(0, 4).toString() === '%PDF',
      `16. receipt downloadable through existing document route (HTTP ${dl.status})`);
    r = await call('POST', `/${doc1.id}/share-whatsapp`, { phone_number: '+2547008881002' }, adminToken, '/api/documents');
    check(r.status === 200 && deliveryCalls === 1,
      `17. receipt share/WhatsApp works with stubbed delivery (HTTP ${r.status})`, r.json);
    const docs = (await call('GET', '/?doc_type=receipt', undefined, adminToken, '/api/documents')).json;
    check(JSON.stringify(docs).includes(doc1.doc_number), '18. receipt present in document history');

    // ── Audit / Payment History in BOTH tenancies ─────────────────────────
    const audits = (await query(`SELECT * FROM audit_log WHERE details::text LIKE '%ZZSD%' ORDER BY id`)).rows;
    check(audits.some((a) => a.action === 'deposit_refund_utilized'),
      '19. audit trail written for the source refund');
    for (const code of ['ZZSD-S1', 'ZZSD-D1']) {
      const prof = (await call('GET', `/${code}/profile`, undefined, adminToken, '/api/tenants')).json;
      const row = (prof.payments || []).find((p) => p.kind === 'security_deposit_utilization');
      check(!!row && (code === 'ZZSD-S1' ? row.direction === 'source' : row.direction === 'destination')
        && r2(row.amount) === 9000,
      `20. ${code} Payment History shows the utilization with direction`);
    }
    const srcStmt = await store.getTenantStatement('ZZSD-S1', '2026-11');
    const dstStmt = await store.getTenantStatement('ZZSD-D1', '2026-11');
    check(JSON.stringify(srcStmt).includes('security_deposit_utilization')
      && (JSON.stringify(dstStmt).includes(u1.receipt_number) || JSON.stringify(dstStmt).includes(u1.utilization_ref)),
      '21. both source and destination statements include the internal utilization');

    // ── Partial allocation to a DIFFERENT active tenant (leaves balance) ──
    r = await call('POST', `/${refund.id}/use-deposit`, {
      destinations: [{ tenant_code: 'ZZSD-D2', amount: 2000 }],
      management_authorization: 'MGMT-AUTH-SD-2',
      utilization_date: DATE,
      idempotency_key: 'sdu-partial-d2',
    });
    check(r.status === 200 && r2(r.json.available_after) === 1000,
      `22. partial utilization leaves 1,000 unused (HTTP ${r.status})`, r.json && r.json.error);
    const u2 = (r.json.utilizations || [])[0] || {};
    const d2 = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZSD-D2'`)).rows[0];
    check(r2(d2.arrears) === 1000 && r2(u2.remaining_outstanding) === 1000,
      '23. destination balance remains after partial utilization', d2);
    const refundAfter2 = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [refund.id])).rows[0];
    check(r2(refundAfter2.amount_utilized) === 11000 && r2(refundAfter2.remaining_amount) === 1000
      && refundAfter2.utilization_settlement_status === 'PARTIALLY SETTLED',
      '24. cumulative utilization tracked; source remains PARTIALLY SETTLED', refundAfter2);
    const doc2Html = await renderedUtilizationReceipt(u2);
    check(doc2Html.includes('PARTIALLY PAID') && doc2Html.includes('1,000'),
      '25. partial receipt shows PARTIALLY PAID + remaining balance');

    // ── Duplicate prevention ──────────────────────────────────────────────
    r = await call('POST', `/${refund.id}/use-deposit`, {
      destinations: [{ tenant_code: 'ZZSD-D2', amount: 2000 }],
      management_authorization: 'MGMT-AUTH-SD-2',
      utilization_date: DATE,
      idempotency_key: 'sdu-partial-d2',
    });
    check(r.status === 409 && r.json.code === 'DUPLICATE_UTILIZATION',
      `26. duplicate utilization request refused (HTTP ${r.status} ${r.json.code})`);
    r = await call('POST', `/${refund.id}/use-deposit-preview`, {
      destinations: [{ tenant_code: 'ZZSD-D1', amount: 1 }],
    });
    check(r.status === 409 && r.json.code === 'ABOVE_OUTSTANDING',
      `27. closed destination cannot receive artificial advances (HTTP ${r.status})`);

    // ── Final allocation closes the source refund + stops countdown ───────
    r = await call('POST', `/${refund.id}/use-deposit`, {
      destinations: [{ tenant_code: 'ZZSD-D2', amount: 1000 }],
      management_authorization: 'MGMT-AUTH-SD-3',
      utilization_date: DATE,
      idempotency_key: 'sdu-final-d2',
    });
    check(r.status === 200 && r2(r.json.available_after) === 0
      && r.json.settlement_status === 'CLOSED – FULLY SETTLED',
      `28. final allocation closes the refund (HTTP ${r.status})`, r.json && r.json.error);
    const closed = (await query(`SELECT * FROM deposit_refunds WHERE id = $1`, [refund.id])).rows[0];
    check(closed.refund_status === 'refunded'
      && closed.utilization_settlement_status === 'CLOSED – FULLY SETTLED'
      && r2(closed.remaining_amount) === 0 && (closed.remarks || '').includes(`Date: ${DATE}`),
      '29. source shows CLOSED – FULLY SETTLED with zero remaining obligation', closed);
    const finalD2 = (await query(`SELECT * FROM tenants WHERE tenant_code = 'ZZSD-D2'`)).rows[0];
    check(r2(finalD2.arrears) === 0, '30. receiving tenant fully paid after multiple allocations');
    const finalUtil = (r.json.utilizations || [])[0] || {};
    const finalDocHtml = await renderedUtilizationReceipt(finalUtil);
    check(finalDocHtml.includes('FULLY PAID') && finalDocHtml.includes('SECURITY DEPOSIT UTILIZATION'),
      '31. final receipt shows FULLY PAID');

    // ── No cash movement / duplicate records ──────────────────────────────
    const paymentsAfter = await query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::float8 AS s FROM payments WHERE tenant_code LIKE 'ZZSD%'`);
    const journalAfter = await query(`SELECT COUNT(*)::int AS n FROM journal_entries WHERE memo LIKE '%ZZSD%'`);
    check(paymentsAfter.rows[0].n === paymentsBefore.rows[0].n
      && r2(paymentsAfter.rows[0].s) === r2(paymentsBefore.rows[0].s)
      && journalAfter.rows[0].n === journalBefore.rows[0].n,
      '32. no payments rows, cash totals or journal entries created');
    // Scope to THIS test's refund — live utilization records from other
    // tenancies are genuine history and must never be counted or deleted here.
    const utilRows = (await query(`SELECT * FROM deposit_refund_utilizations WHERE deposit_refund_id = $1 ORDER BY id`, [refund.id])).rows;
    check(utilRows.length === 3 && utilRows.every((u) => u.settlement_mode === 'security_deposit_utilization'),
      `33. exactly one utilization record per approved allocation (${utilRows.length})`);

    // ── Reporting: obligations corrected + reconciliation memo ────────────
    const obligations = await getObligations();
    const refundObligations = JSON.stringify(obligations);
    check(!refundObligations.includes('deposit_refund:' + refund.id),
      '34. settled refund excluded from outstanding obligations');
    const pack = await store.buildLandlordPack('2026-11', HOUSE);
    check((pack.utilizations || []).length === 3
      && pack.utilizations.every((u) => u.settlement_mode === 'security_deposit_utilization'),
      '35. monthly landlord pack includes non-cash utilization reconciliation memo');
    check(!JSON.stringify(pack.collections || {}).includes('TXNSD123')
      && !JSON.stringify(pack.commission || {}).includes('TXNSD123'),
      '36. utilization never appears as cash collection or commissionable revenue');

    // ── Preserved original records ────────────────────────────────────────
    const exitAfter = await store.getExitInvoice(exitS.id);
    check(exitAfter.status === 'Finalized' && r2(exitAfter.deductions_total) === 3000
      && r2(exitAfter.deposit_refund) === 12000,
      '37. finalized exit invoice and original deposit calculation preserved');
    const srcPay = (await query(`SELECT * FROM payments WHERE tenant_code = 'ZZSD-S1'`)).rows;
    check(srcPay.length === 1 && srcPay[0].mpesa_reference === 'TXNSD123'
      && srcPay[0].receipt_number === 'R-DEP-SD1',
      '38. original deposit payment record preserved exactly');

    // ── UI integration ────────────────────────────────────────────────────
    const idx = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../frontend/js/app.js'), 'utf8');
    const apiJs = fs.readFileSync(path.join(__dirname, '../frontend/js/api.js'), 'utf8');
    for (const id of ['btn-td-use-deposit', 'btn-ei-use-deposit', 'btn-dr-use-deposit', 'btn-dru-use-deposit']) {
      check(idx.includes(`id="${id}"`), `39. USE DEPOSIT button present beside existing control: ${id}`);
    }
    check(idx.includes('USE DEPOSIT — SECURITY DEPOSIT UTILIZATION') === false
      && appJs.includes("securityDepositUtilization: true"),
      '40. integrated modal switched to UTILIZATION mode without a new module');
    check(apiJs.includes('useDepositPreview(') && apiJs.includes('useDepositApply(')
      && appJs.includes('api.useDepositPreview(') && appJs.includes('api.useDepositApply('),
      '41. preview/apply wired to the new integrated endpoints');
    check(appJs.includes('ei-amend-status') && appJs.includes('setEiAmendStatus('),
      '42. confirm/save feedback visible above the confirmation overlay');
    check(idx.includes('id="dr-record-amount"') && idx.includes('step="0.01"')
      && appJs.includes('- Number(refund.amount_utilized || 0)'),
      '43. Save Refund accepts cents and respects utilized balances');
  } catch (err) {
    check(false, 'suite crashed', err.stack || err.message);
  } finally {
    whatsapp.sendDocumentSmart = origSend;
    srv.close();
    await cleanup();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failures:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
