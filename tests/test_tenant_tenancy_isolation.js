/**
 * Acceptance test — immutable per-tenant / per-tenancy exit settlements.
 *
 * 1. tenant_code is only a reusable unit label; a later occupant never inherits,
 *    reopens or blocks an earlier tenant's finalized exit/refund.
 * 2. Every exit invoice and refund carries immutable tenant_id + tenancy_id,
 *    including after archive and re-let.
 * 3. A Draft cannot be finalized by vacating; management finalizes explicitly.
 * 4. Duplicate finalization/refund protection is per TENANCY, not per unit code.
 * 5. Only admins may create/edit/finalize exits and record/edit refunds.
 * 6. Management can open an independent new invoice with exact identity checks.
 *
 * Fixtures: house 999980, tenant ZZTT-U1, removed afterwards.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999980';
const CODE = 'ZZTT-U1';
const TENANT_A = 'ZZTT TENANT A';
const TENANT_B = 'ZZTT TENANT B';
const OPS_USER = 'zztt-ops';
const EXIT_BASE = '/api/exit-invoices';
const REFUND_BASE = '/api/deposit-refunds';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else {
    fail++; failures.push(label);
    console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : ''));
  }
}

const one = async (sql, params = []) => (await query(sql, params)).rows[0];
const count = async (table, where, params = []) =>
  Number((await query(`SELECT COUNT(*)::int AS n FROM ${table} ${where}`, params)).rows[0].n);

async function cleanup() {
  const deletes = [
    [`DELETE FROM audit_log WHERE details::text LIKE $1 OR entity_id LIKE $1`, ['%ZZTT%']],
    [`DELETE FROM invoice_register WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM documents WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM deposit_refund_utilizations WHERE deposit_refund_id IN (SELECT id FROM deposit_refunds WHERE tenant_code = $1)`, [CODE]],
    [`DELETE FROM deposit_refunds WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM exit_invoices WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM journal_entries WHERE memo LIKE $1 OR source_id::text LIKE $1`, ['%ZZTT%']],
    [`DELETE FROM payments WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM penalties WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM preexit_inspections WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenancy_agreements WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM water_invoices WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM documents WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM message_logs WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenancy_archive WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenants WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM houses WHERE paybill_number = $1`, [HOUSE]],
    [`DELETE FROM users WHERE username = $1`, [OPS_USER]],
  ];
  for (const [sql, params] of deletes) {
    try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

async function seedDeposit(receipt, reference, amount, date) {
  await query(
    `INSERT INTO payments (tenant_code, amount, payment_date, status, payment_type, receipt_number, mpesa_reference, payment_mode)
     VALUES ($1,$2,$3,'Approved','deposit',$4,$5,'M-Pesa')`,
    [CODE, amount, date, receipt, reference]
  );
  await query(`UPDATE tenants SET deposit_paid = $2 WHERE tenant_code = $1`, [CODE, amount]);
}

async function main() {
  await cleanup();
  let srv = null;
  try {
    await query(
      `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
       VALUES ($1, 'ZZ Tenancy Isolation House', 4, 'unknown')`,
      [HOUSE]
    );

    // ── Tenant A: first occupancy of this unit code ─────────────────────────
    const A = await store.createTenant({
      tenant_code: CODE, name: TENANT_A, phone_number: '254700000801', national_id: 'ZZTT-ID-A',
      property_name: 'ZZ Tenancy Isolation House', house_id: HOUSE,
      rent_amount: 8000, deposit_amount: 5000, move_in_date: '2026-01-01',
      rent_due_date: '2026-12-05', status: 'Active',
    });
    check(!!A && !!A.tenant_id && !!A.active_tenancy_id, 'fixture: tenant A has immutable IDs');
    await seedDeposit('ZZTT-DEP-A', 'ZZTTMPA1', 5000, '2026-01-05');

    const draftA = await store.createExitInvoice(CODE, {
      tenant_id: A.tenant_id, tenancy_id: A.active_tenancy_id,
      rent_treatment: 'waived',
      lines: [{ category: 'cleaning', description: 'A cleaning', amount: 100 }],
      reason: 'Tenant A moved out',
    });
    check(!!draftA && !draftA.error && draftA.status === 'Draft', 'fixture: A draft created', draftA && draftA.error);
    check(draftA.tenant_id === A.tenant_id && draftA.tenancy_id === A.active_tenancy_id,
      'A draft is owned by A tenant_id + tenancy_id',
      { draft: [draftA.tenant_id, draftA.tenancy_id], live: [A.tenant_id, A.active_tenancy_id] });

    const vacateDraft = await store.vacateTenancy(CODE, {
      exit_invoice_id: draftA.id, move_out_date: '2026-10-31', reason: 'premature', archived_by: 'zztt-admin',
    });
    check(vacateDraft && vacateDraft.code === 'EXIT_INVOICE_NOT_FINALIZED',
      'vacating cannot auto-finalize a Draft', vacateDraft && vacateDraft.code);
    const liveAfterRefusal = await store.getTenant(CODE);
    check(liveAfterRefusal && liveAfterRefusal.status === 'Active' && liveAfterRefusal.name === TENANT_A,
      'refused vacate left A active and untouched');

    const exitA = await store.finalizeExitInvoice(draftA.id, { move_out_date: '2026-10-31' }, 'zztt-admin');
    check(exitA && exitA.status === 'Finalized', 'fixture: A exit finalized', exitA && exitA.error);
    const refundA0 = await store.getDepositRefundByExitInvoice(exitA.id);
    check(!!refundA0 && refundA0.tenant_id === A.tenant_id && refundA0.tenancy_id === A.active_tenancy_id,
      'A refund is owned by the same immutable IDs as its exit',
      refundA0 && { tenant_id: refundA0.tenant_id, tenancy_id: refundA0.tenancy_id });

    const paidA = await store.recordDepositRefund(refundA0.id, {
      amount: Number(refundA0.refundable_amount), paymentMethod: 'Cash',
      transactionReference: 'ZZTT-A-REFUND-1', refundDate: '2026-11-01', actor: 'zztt-admin',
    });
    check(paidA && paidA.refund_status === 'refunded', 'fixture: A refund completed', paidA && paidA.error);

    const vacA = await store.vacateTenancy(CODE, {
      exit_invoice_id: exitA.id, move_out_date: '2026-10-31', reason: 'A exit', archived_by: 'zztt-admin',
    });
    check(!!vacA && !!vacA.archive, 'fixture: A tenancy archived');
    check(vacA.archive.tenant_id === A.tenant_id && vacA.archive.tenancy_id === A.active_tenancy_id,
      'A archive keeps A immutable IDs');
    const exitAAfter = await store.getExitInvoice(exitA.id);
    const refundAAfter = await store.getDepositRefund(refundA0.id);
    check(exitAAfter.archive_id === vacA.archive.id && refundAAfter.archive_id === vacA.archive.id,
      'A exit AND refund bind to the same archive',
      { exit: exitAAfter.archive_id, refund: refundAAfter.archive_id, archive: vacA.archive.id });

    const aRefundBefore = {
      amount_refunded: Number(refundAAfter.amount_refunded),
      transaction_reference: refundAAfter.transaction_reference,
      final_settlement: Number(exitAAfter.final_settlement),
      tenant_name: refundAAfter.tenant_name,
    };

    // ── Tenant B: same unit code, entirely new immutable identity ───────────
    await store.resetTenancyFinancials(CODE);
    const B = await store.updateTenant(CODE, {
      name: TENANT_B, phone_number: '254700000802', national_id: 'ZZTT-ID-B',
      rent_amount: 8000, deposit_amount: 8000, move_in_date: '2026-11-01',
      rent_due_date: '2026-12-05', status: 'Active',
    });
    check(B.tenant_id !== A.tenant_id && B.active_tenancy_id !== A.active_tenancy_id,
      're-letting issues a NEW tenant_id + tenancy_id',
      { A: [A.tenant_id, A.active_tenancy_id], B: [B.tenant_id, B.active_tenancy_id] });
    await seedDeposit('ZZTT-DEP-B', 'ZZTTMPB1', 8000, '2026-11-01');

    const stale = await store.createExitInvoice(CODE, {
      tenant_id: A.tenant_id, tenancy_id: A.active_tenancy_id,
      rent_treatment: 'waived', lines: [],
    });
    check(stale && ['TENANT_ID_MISMATCH', 'TENANCY_ID_MISMATCH'].includes(stale.code),
      'stale archived identity cannot open a new settlement', stale && stale.code);

    const draftB = await store.createExitInvoice(CODE, {
      tenant_id: B.tenant_id, tenancy_id: B.active_tenancy_id,
      rent_treatment: 'waived',
      lines: [{ category: 'repairs', description: 'B repair', amount: 250 }],
      reason: 'Tenant B moved out',
    });
    const draftB2 = await store.createExitInvoice(CODE, {
      tenant_id: B.tenant_id, tenancy_id: B.active_tenancy_id,
      rent_treatment: 'waived', lines: [], reason: 'B duplicate draft',
    });
    check(!!draftB && !draftB.error && !!draftB2 && !draftB2.error, 'fixture: two independent B drafts created',
      { b: draftB && draftB.error, b2: draftB2 && draftB2.error });
    check(draftB.tenant_id === B.tenant_id && draftB.tenancy_id === B.active_tenancy_id,
      'B draft belongs only to B identity');

    // ── HTTP harness: authority + explicit finalize ─────────────────────────
    const app = express();
    app.use(express.json());
    app.use(EXIT_BASE, require('../backend/routes/exitInvoices'));
    app.use(REFUND_BASE, require('../backend/routes/depositRefunds'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = srv.address().port;
    const admin = await one(`SELECT id, username, role FROM users WHERE role = 'admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`);
    check(!!admin, 'fixture: admin user exists');
    const adminToken = jwt.sign({ sub: admin.id, username: admin.username, role: admin.role }, process.env.JWT_SECRET, { expiresIn: '20m' });
    await query(`INSERT INTO users (username, password_hash, display_name, role, is_active) VALUES ($1,'x','ZZTT Operator','operator',true)`, [OPS_USER]);
    const ops = await one(`SELECT id, username, role FROM users WHERE username = $1`, [OPS_USER]);
    const opsToken = jwt.sign({ sub: ops.id, username: ops.username, role: ops.role }, process.env.JWT_SECRET, { expiresIn: '15m' });
    const call = async (method, p, body, token, base) => {
      const res = await fetch(`http://127.0.0.1:${port}${base}${p}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null; try { json = await res.json(); } catch (_) {}
      return { status: res.status, json };
    };

    let r = await call('POST', '/', { tenant_code: CODE, rent_treatment: 'waived', lines: [] }, opsToken, EXIT_BASE);
    check(r.status === 403, 'operator cannot create an exit settlement', r.status);
    r = await call('PUT', `/${draftB.id}`, { lines: [] }, opsToken, EXIT_BASE);
    check(r.status === 403, 'operator cannot edit an exit settlement', r.status);
    r = await call('POST', `/${draftB.id}/finalize`, {}, opsToken, EXIT_BASE);
    check(r.status === 403, 'operator cannot finalize an exit', r.status);

    r = await call('PUT', `/${draftB.id}`, { tenancy_id: A.active_tenancy_id, lines: [] }, adminToken, EXIT_BASE);
    check(r.status === 409 && r.json.code === 'TENANCY_ID_MISMATCH',
      'admin cannot reassign a draft to the previous tenancy', r.status, r.json);
    r = await call('POST', `/${draftB.id}/finalize`,
      { tenant_id: A.tenant_id, tenancy_id: A.active_tenancy_id }, adminToken, EXIT_BASE);
    check(r.status === 409 && r.json.code === 'TENANT_ID_MISMATCH',
      'admin cannot finalize B settlement under A identity', r.status, r.json);

    r = await call('POST', `/${draftB.id}/finalize`, {
      tenant_id: B.tenant_id, tenancy_id: B.active_tenancy_id, move_out_date: '2026-11-20',
    }, adminToken, EXIT_BASE);
    check(r.status === 200 && r.json.exit_invoice.status === 'Finalized',
      'A finalized exit does NOT block B finalization on the same unit code', r.status, r.json);
    const exitB = r.json.exit_invoice;
    check(exitB.tenant_id === B.tenant_id && exitB.tenancy_id === B.active_tenancy_id,
      'B finalized exit is owned by B immutable IDs',
      { exit: [exitB.tenant_id, exitB.tenancy_id], live: [B.tenant_id, B.active_tenancy_id] });
    check(exitB.tenant_name === TENANT_B, 'B finalized exit snapshots B name', exitB.tenant_name);

    r = await call('POST', `/${draftB2.id}/finalize`, {
      tenant_id: B.tenant_id, tenancy_id: B.active_tenancy_id,
    }, adminToken, EXIT_BASE);
    check(r.status === 409 && r.json.code === 'DUPLICATE_FINALIZED_EXIT',
      'second finalized exit per TENANCY is refused', r.status, r.json);

    const refundB0 = await store.getDepositRefundByExitInvoice(exitB.id);
    check(!!refundB0 && refundB0.tenant_id === B.tenant_id && refundB0.tenancy_id === B.active_tenancy_id,
      'B refund is owned by B immutable IDs', refundB0 && { tenant_id: refundB0.tenant_id, tenancy_id: refundB0.tenancy_id });

    r = await call('PUT', `/${refundB0.id}`, { remarks: 'operator tamper' }, opsToken, REFUND_BASE);
    check(r.status === 403, 'operator cannot edit a refund', r.status);
    r = await call('POST', `/${refundB0.id}/record-refund`, {
      amount: 100, payment_method: 'Cash', transaction_reference: 'ZZTT-B-REFUND-1',
    }, opsToken, REFUND_BASE);
    check(r.status === 403, 'operator cannot record a refund', r.status);

    r = await call('POST', `/${refundB0.id}/record-refund`, {
      amount: Number(refundB0.refundable_amount), payment_method: 'Cash',
      transaction_reference: 'ZZTT-B-REFUND-1', refund_date: '2026-11-21',
    }, adminToken, REFUND_BASE);
    check(r.status === 200 && r.json.refund.refund_status === 'refunded',
      'admin records B refund independently of A refund', r.status, r.json);
    const bRefundAmount = Number(r.json.refund.amount_refunded);

    r = await call('POST', `/${refundB0.id}/record-refund`, {
      amount: 1, payment_method: 'Cash', transaction_reference: 'ZZTT-B-REFUND-1',
    }, adminToken, REFUND_BASE);
    check(r.status === 400 && r.json.code === 'DUPLICATE_REFUND',
      'duplicate refund reference is refused', r.status, r.json);
    r = await call('POST', `/${refundB0.id}/record-refund`, {
      amount: 999999, payment_method: 'Cash', transaction_reference: 'ZZTT-B-REFUND-2',
    }, adminToken, REFUND_BASE);
    check(r.status === 400 && r.json.code === 'ABOVE_AVAILABLE_REFUND',
      'refund above available balance is refused', r.status, r.json);

    const repeatRefund = await store.createDepositRefund({ exit_invoice_id: exitB.id });
    check(repeatRefund && repeatRefund._alreadyExists && Number(repeatRefund.id) === Number(refundB0.id),
      'standalone refund creation never duplicates the finalized exit refund');
    check(await count('deposit_refunds', 'WHERE tenancy_id = $1', [B.active_tenancy_id]) === 1,
      'exactly one live refund for B tenancy');
    check(await count('deposit_refunds', 'WHERE tenancy_id = $1', [A.active_tenancy_id]) === 1,
      'exactly one preserved refund for A tenancy');

    // ── Previous tenant's money and identity stay untouched ────────────────
    const exitAFinal = await store.getExitInvoice(exitA.id);
    const refundAFinal = await store.getDepositRefund(refundA0.id);
    const refundBFinal = await store.getDepositRefund(refundB0.id);
    check(exitAFinal.tenant_name === TENANT_A
      && Number(exitAFinal.final_settlement) === aRefundBefore.final_settlement,
    'A finalized exit figures/identity unchanged after B settlement',
      { name: exitAFinal.tenant_name, settlement: exitAFinal.final_settlement });
    check(refundAFinal.tenant_name === TENANT_A
      && Number(refundAFinal.amount_refunded) === aRefundBefore.amount_refunded
      && refundAFinal.transaction_reference === aRefundBefore.transaction_reference,
    'A completed refund preserved verbatim after B refund',
      { name: refundAFinal.tenant_name, amount: refundAFinal.amount_refunded, ref: refundAFinal.transaction_reference });
    check(Number(refundBFinal.amount_refunded) === bRefundAmount && refundBFinal.tenant_name === TENANT_B,
      'B refund amount/identity intact after duplicate refusals');

    const byCode = await store.listExitInvoices(CODE);
    const onlyA = await store.listExitInvoices(CODE, { tenancy_id: A.active_tenancy_id });
    const onlyB = await store.listExitInvoices(CODE, { tenancy_id: B.active_tenancy_id });
    check(byCode.some((e) => Number(e.id) === Number(exitA.id)) && byCode.some((e) => Number(e.id) === Number(exitB.id)),
      'unit code remains a shared LABEL for both historical settlements');
    check(onlyA.some((e) => Number(e.id) === Number(exitA.id)) && !onlyA.some((e) => Number(e.id) === Number(exitB.id)),
      'exact A tenancy filter returns only A exit');
    check(onlyB.some((e) => Number(e.id) === Number(exitB.id)) && !onlyB.some((e) => Number(e.id) === Number(exitA.id)),
      'exact B tenancy filter returns only B exit');
    const searchA = await store.listDepositRefunds({ search: TENANT_A, limit: 50 });
    const searchB = await store.listDepositRefunds({ search: TENANT_B, limit: 50 });
    check(searchA.some((x) => Number(x.id) === Number(refundA0.id)) && !searchA.some((x) => Number(x.id) === Number(refundB0.id)),
      'A refund searchable by A name only');
    check(searchB.some((x) => Number(x.id) === Number(refundB0.id)) && !searchB.some((x) => Number(x.id) === Number(refundA0.id)),
      'B refund searchable by B name only');

    // ── A cancelled/reinstated refund can never be revived by direct edit ───
    await store.resetTenancyFinancials(CODE);
    const C = await store.updateTenant(CODE, {
      name: 'ZZTT TENANT C', phone_number: '254700000803', national_id: 'ZZTT-ID-C',
      rent_amount: 8000, deposit_amount: 5000, move_in_date: '2026-11-22',
      rent_due_date: '2026-12-05', status: 'Active',
    });
    await seedDeposit('ZZTT-DEP-C', 'ZZTTMPC1', 5000, '2026-11-22');
    const draftC = await store.createExitInvoice(CODE, {
      tenant_id: C.tenant_id, tenancy_id: C.active_tenancy_id,
      rent_treatment: 'waived', lines: [], reason: 'C exit',
    });
    const exitC = await store.finalizeExitInvoice(draftC.id, { move_out_date: '2026-11-23' }, 'zztt-admin');
    const refundC = await store.getDepositRefundByExitInvoice(exitC.id);
    await query(
      `UPDATE deposit_refunds
          SET refund_status = 'cancelled_reinstated', cancelled_at = NOW(), cancelled_by = $2
        WHERE id = $1`,
      [refundC.id, 'zztt-admin']
    );
    r = await call('PUT', `/${refundC.id}`, {
      refund_status: 'refunded', amount_refunded: 100, transaction_reference: 'ZZTT-C-REVIVAL',
    }, adminToken, REFUND_BASE);
    check(r.status === 409 && r.json.code === 'REFUND_CANCELLED',
      'cancelled/reinstated refund cannot be revived by direct edit', r.status, r.json);
    const refundCAfter = await store.getDepositRefund(refundC.id);
    check(refundCAfter.refund_status === 'cancelled_reinstated' && Number(refundCAfter.amount_refunded) === 0,
      'refused revival leaves the cancelled refund closed',
      { status: refundCAfter.refund_status, amount: refundCAfter.amount_refunded });

    // ── Frontend exposes an explicit NEW path and exact invoice links ───────
    const indexHtml = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../frontend/js/app.js'), 'utf8');
    const apiJs = fs.readFileSync(path.join(__dirname, '../frontend/js/api.js'), 'utf8');
    check(indexHtml.includes('id="btn-ei-new"'), 'explicit + NEW EXIT INVOICE button exists');
    check(appJs.includes('forceNewDraft: true'), 'NEW button forces a fresh draft');
    check(appJs.includes('openExitInvoiceModal(refund.tenant_code, refund.exit_invoice_id)'),
      'refund detail links its EXACT exit invoice, not an arbitrary unit invoice');
    check(apiJs.includes('listExitInvoices(tenant_code = null, filters = {})'),
      'exit invoice API accepts immutable identity filters');
  } catch (err) {
    check(false, 'suite crashed', err.stack || err.message);
  } finally {
    if (srv) srv.close();
    await cleanup();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    failures.forEach((f) => console.error('  - ' + f));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
