/**
 * Acceptance test — permanent identity of finalized exit/refund records.
 *
 * A finalized tenancy must keep the tenant who actually lived there even
 * after the unit code is re-let. No document, refund list or statement may
 * copy the latest occupant's name into a finalized historical record.
 *
 * Fixtures: house 999979, tenant ZZFI-U1, removed afterwards.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const documentStore = require('../backend/services/documentStore');

const HOUSE = '999979';
const CODE = 'ZZFI-U1';
const ORIGINAL = 'ZZFI ORIGINAL TENANT';
const LATEST = 'ZZFI LATEST TENANT';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : '')); }
}

async function cleanup() {
  let filePaths = [];
  try {
    const docs = await query(`SELECT file_path FROM documents WHERE tenant_code = $1 AND file_path IS NOT NULL`, [CODE]);
    filePaths = docs.rows.map((r) => r.file_path).filter(Boolean);
  } catch (_) {}
  const deletes = [
    [`DELETE FROM audit_log WHERE details::text LIKE $1`, [`%${CODE}%`]],
    [`DELETE FROM invoice_register WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM documents WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM deposit_refunds WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM exit_invoices WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM payments WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM journal_entries WHERE memo LIKE $1`, [`%${CODE}%`]],
    [`DELETE FROM message_logs WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenancy_archive WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenants WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM houses WHERE paybill_number = $1`, [HOUSE]],
  ];
  for (const [sql, params] of deletes) {
    try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
  }
  for (const p of filePaths) { try { fs.unlinkSync(p); } catch (_) {} }
}

async function count(table, where, params = []) {
  const r = await query(`SELECT COUNT(*)::int AS n FROM ${table} ${where}`, params);
  return Number(r.rows[0].n);
}

async function main() {
  await cleanup();
  await query(
    `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
     VALUES ($1, 'ZZFI House', 4, 'unknown')`,
    [HOUSE]
  );

  await store.createTenant({
    tenant_code: CODE, name: ORIGINAL, phone_number: '254700009901', national_id: 'ZZFI-ID-1',
    property_name: 'ZZFI House', house_id: HOUSE, unit_label: 'ZZFI-U1',
    rent_amount: 0, deposit_amount: 5000, move_in_date: '2026-01-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await query(
    `UPDATE tenants SET deposit_paid = 5000 WHERE tenant_code = $1`, [CODE]
  );
  await query(
    `INSERT INTO payments (tenant_code, amount, payment_date, status, payment_type, receipt_number, mpesa_reference, payment_mode)
     VALUES ($1, 5000, '2026-01-15', 'Approved', 'deposit', 'ZZFI-DEP-1', 'ZZFIMPH1', 'M-Pesa')`,
    [CODE]
  );

  const exit0 = await store.createExitInvoice(CODE, {
    reason: 'Finalized identity test', lines: [], rent_treatment: 'full_month',
  });
  const finalized = await store.finalizeExitInvoice(exit0.id, { move_out_date: '2026-11-01' }, 'zzfi-admin');
  check(finalized.status === 'Finalized', 'fixture: exit invoice finalized');
  const refund0 = await store.getDepositRefundByExitInvoice(exit0.id);
  check(!!refund0, 'fixture: deposit refund auto-created');
  const generatedDoc = await documentStore.generateAndStoreExitInvoice(exit0.id, 'zzfi-admin');
  check(!!generatedDoc && !!generatedDoc.id, 'fixture: finalized exit PDF generated');

  const exitBefore = await store.getExitInvoice(exit0.id);
  const refundBefore = await store.getDepositRefund(refund0.id);
  check(exitBefore.tenant_name === ORIGINAL, 'exit invoice snapshots the original tenant name', exitBefore.tenant_name);
  check(refundBefore.tenant_name === ORIGINAL, 'deposit refund snapshots the original tenant name', refundBefore.tenant_name);
  check(exitBefore.tenant_phone === '254700009901', 'exit invoice snapshots original phone');
  check(exitBefore.tenant_national_id === 'ZZFI-ID-1', 'exit invoice snapshots original national id');

  const beforeCounts = {
    payments: await count('payments', 'WHERE tenant_code = $1', [CODE]),
    documents: await count('documents', 'WHERE tenant_code = $1', [CODE]),
    invoiceRegister: await count('invoice_register', 'WHERE tenant_code = $1', [CODE]),
    depositRefunds: await count('deposit_refunds', 'WHERE tenant_code = $1', [CODE]),
  };

  // Close the tenancy, then re-let the SAME unit code to a different person.
  const vacated = await store.vacateTenancy(CODE, { exit_invoice_id: exit0.id, move_out_date: '2026-11-01', reason: 'Test vacate', archived_by: 'zzfi-admin' });
  await store.resetTenancyFinancials(CODE);
  await store.updateTenant(CODE, {
    name: LATEST, phone_number: '254700009999', national_id: 'ZZFI-ID-2',
    rent_amount: 9000, deposit_amount: 9000, move_in_date: '2026-11-20', status: 'Active',
  });

  const live = await store.getTenant(CODE);
  check(live.name === LATEST, 'fixture: unit re-let to a different tenant', live.name);

  const exitAfter = await store.getExitInvoice(exit0.id);
  const refundAfter = await store.getDepositRefund(refund0.id);
  check(exitAfter.tenant_name === ORIGINAL, 'finalized exit keeps original name after re-let', exitAfter.tenant_name);
  check(exitAfter.archive_id === vacated.archive.id, 'finalized exit is bound to its own tenancy archive', { exitArchive: exitAfter.archive_id, archive: vacated.archive.id });
  check(refundAfter.tenant_name === ORIGINAL, 'finalized refund keeps original name after re-let', refundAfter.tenant_name);
  check(refundAfter.archive_id === vacated.archive.id, 'finalized refund is bound to its own tenancy archive', { refundArchive: refundAfter.archive_id, archive: vacated.archive.id });
  check(refundAfter.tenant_phone === '254700009901', 'finalized refund keeps original phone after re-let', refundAfter.tenant_phone);

  const byOriginal = await store.listDepositRefunds({ search: 'ZZFI ORIGINAL', limit: 20 });
  const byLatest = await store.listDepositRefunds({ search: 'ZZFI LATEST', limit: 20 });
  check(byOriginal.some((r) => r.id === refund0.id), 'refund searchable by its original tenant name');
  check(!byLatest.some((r) => r.id === refund0.id), 'refund NOT searchable by the latest occupant name');

  const storedDoc = await store.getDocument(generatedDoc.id);
  check(storedDoc && storedDoc.tenant_name === ORIGINAL, 'stored finalized document keeps original tenant name', storedDoc && storedDoc.tenant_name);
  const docsByOriginal = await store.listDocuments({ tenant_code: CODE, q: 'ZZFI ORIGINAL', limit: 50 });
  const docsByLatest = await store.listDocuments({ tenant_code: CODE, q: 'ZZFI LATEST', limit: 50 });
  check(docsByOriginal.documents.some((d) => d.id === generatedDoc.id), 'finalized document searchable by its original tenant name');
  check(!docsByLatest.documents.some((d) => d.id === generatedDoc.id), 'finalized document NOT searchable by the latest occupant name');

  const month = new Date().toISOString().slice(0, 7);
  const report = await store.buildMonthlyReportData(month, HOUSE);
  const reportExit = (report.exit_invoices || []).find((e) => e.exit_number === exitAfter.exit_number);
  check(reportExit && reportExit.tenant_name === ORIGINAL, 'monthly report keeps finalized exit original tenant name', reportExit);

  const html = documentStore.buildExitInvoiceHtml(exitAfter, live);
  check(html.includes(ORIGINAL), 'finalized exit PDF body keeps original tenant name');
  check(!html.includes(LATEST), 'finalized exit PDF body never copies latest tenant name');
  check(html.includes('254700009901'), 'finalized exit PDF keeps original phone');
  check(!html.includes('254700009999'), 'finalized exit PDF never copies latest phone');

  const draftRefusal = await store.updateExitInvoice(exit0.id, { reason: 'should fail' });
  check(draftRefusal && draftRefusal.code === 'EXIT_INVOICE_FINALIZED', 'plain edits still refuse finalized exits');
  const deleteRefusal = await store.deleteExitInvoice(exit0.id);
  check(deleteRefusal && deleteRefusal.code === 'EXIT_INVOICE_FINALIZED', 'deletes still refuse finalized exits');

  const afterCounts = {
    payments: await count('payments', 'WHERE tenant_code = $1', [CODE]),
    documents: await count('documents', 'WHERE tenant_code = $1', [CODE]),
    invoiceRegister: await count('invoice_register', 'WHERE tenant_code = $1', [CODE]),
    depositRefunds: await count('deposit_refunds', 'WHERE tenant_code = $1', [CODE]),
  };
  check(JSON.stringify(afterCounts) === JSON.stringify(beforeCounts),
    're-letting created no duplicate payments/documents/invoices/refunds', { beforeCounts, afterCounts });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { failures.forEach((f) => console.error('  - ' + f)); process.exitCode = 1; }
}

main().catch(async (e) => {
  console.error(e);
  process.exitCode = 1;
}).finally(async () => {
  await cleanup();
  setTimeout(() => process.exit(process.exitCode || 0), 50);
});
