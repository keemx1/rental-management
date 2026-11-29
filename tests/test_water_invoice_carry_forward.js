/**
 * Regression - water money split between the flat tenant charge and the metered
 * invoice register (29 Nov 2026).
 *
 * Root cause: approval allocated flat water + metered invoices, then linked the
 * WHOLE water amount to the invoice register. The flat portion cancelled an
 * unpaid metered balance, so later payments saw zero water owed and pushed the
 * money to rent (the BB41 KES 1,200 class). This test uses its own amounts and
 * tenant; no BB41 figure is copied.
 *
 * Verifies after every transaction:
 *  1. only the metered portion is linked to the register
 *  2. the unpaid invoice balance carries into the NEXT payment
 *  3. cumulative tenant counters, allocations and balances stay consistent
 *  4. the regenerated PDF receipts show the real per-transaction allocation
 *
 * Fixtures: house 888870, tenant ZZWCF01, removed afterwards. No sends.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const store = require('../backend/storage/store');
const docs = require('../backend/services/documentStore');
const { query } = require('../backend/config/database');
const { extractPdfText } = require('./helpers/pdfText');

const CODE = 'ZZWCF01';
const HOUSE = '888870';
const WTR = 'ZZWCF-WTR-202611-000001';
let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
};
const num = (v) => Number(v || 0);

async function cleanup() {
  for (const sql of [
    `DELETE FROM invoice_payment_links WHERE payment_id IN (SELECT id FROM payments WHERE tenant_code LIKE 'ZZWCF%')`,
    `DELETE FROM invoice_register WHERE tenant_code LIKE 'ZZWCF%'`,
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZWCF%'`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZWCF%'`,
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZWCF%'`,
    `DELETE FROM water_invoices WHERE tenant_code LIKE 'ZZWCF%'`,
    `DELETE FROM audit_log WHERE details::text LIKE '%ZZWCF%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZWCF%'`,
    `DELETE FROM houses WHERE paybill_number = $1`,
  ]) {
    try { await query(sql, sql.includes('$1') ? [HOUSE] : undefined); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

async function pay(amount, ref) {
  const p = await store.createPayment({
    tenant_id: CODE, amount, mpesa_reference: ref, payment_type: 'rent',
    status: 'Pending', payment_mode: 'M-Pesa', source: 'manual',
  });
  await query(`UPDATE payments SET billing_period = '2026-11' WHERE id = $1`, [p.id]);
  const approved = await store.approvePayment(p.id);
  const bd = approved.allocation || {};
  const tenant = await store.getTenant(CODE);
  const reg = (await query(
    `SELECT amount_paid, balance_due FROM invoice_register WHERE invoice_number = $1`, [WTR]
  )).rows[0];
  const link = (await query(
    `SELECT SUM(amount)::text AS total FROM invoice_payment_links WHERE payment_id = $1`, [p.id]
  )).rows[0];
  return { payment: approved.payment, allocation: bd, tenant, reg, linked: num(link.total) };
}

(async () => {
  await cleanup();
  await query(
    `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
     VALUES ($1, 'ZZWCF House', 2, 'unknown')`, [HOUSE]);
  await store.createTenant({
    tenant_code: CODE, name: 'ZZWCF Tenant', phone_number: '+254700000888',
    property_name: 'ZZWCF House', house_id: HOUSE,
    rent_amount: 12000, deposit_amount: 6000, deposit_paid: 6000,
    garbage_fee_amount: 300, rent_due_date: '2026-11-05', status: 'Active',
  });
  await query(
    `UPDATE tenants SET arrears = 100, deposit_amount = 6000, deposit_paid = 6000,
       garbage_fee_paid = 0, water_charge_amount = 1500, water_charge_paid = 0,
       rent_paid_this_month = 0
     WHERE tenant_code = $1`, [CODE]);

  await query(
    `INSERT INTO water_invoices (wtr_number, tenant_code, tenant_name, property_name, house_paybill_number,
       billing_month, payment_month, previous_reading, current_reading, units_used, rate_per_unit,
       total_amount, total_amount_payable, due_date, status, notes, rent_amount, garbage_fee)
     VALUES ($1, $2, 'ZZWCF Tenant', 'ZZWCF House', $3,
       '2026-10', '2026-11', 0, 3, 3, 300, 900, 900, '2026-11-05', 'Sent',
       'This invoice covers water charges only.', 0, 0)`, [WTR, CODE, HOUSE]);
  await query(
    `INSERT INTO invoice_register (invoice_number, invoice_type, tenant_code, tenant_name, property_name,
       house_paybill_number, amount, amount_paid, balance_due, status)
     VALUES ($1, 'water', $2, 'ZZWCF Tenant', 'ZZWCF House', $3, 900, 0, 900, 'Sent via WhatsApp')`,
    [WTR, CODE, HOUSE]);

  // Total charges 14,800; three payments 2,500 + 8,000 + 1,000 = 11,500.
  const p1 = await pay(2500, 'ZZWCFREF01');
  check(num(p1.allocation.arrearsSettled) === 100 && num(p1.allocation.garbageFeeSettled) === 300,
    '1. first payment settles arrears + garbage exactly');
  check(num(p1.allocation.flatWaterSettled) === 1500 && num(p1.allocation.waterInvoiceSettled) === 600
    && num(p1.allocation.waterSettled) === 2500 - 100 - 300,
  '1b. water split records flat 1,500 + metered 600', p1.allocation);
  check(p1.linked === 600, `1c. ONLY metered 600 is linked to the invoice register (got ${p1.linked})`);
  check(num(p1.reg.amount_paid) === 600 && num(p1.reg.balance_due) === 300,
    `1d. register keeps the 300 unpaid balance (got ${JSON.stringify(p1.reg)})`);
  check(num(p1.allocation.remainingBalance) === 12300 && num(p1.tenant.rent_paid_this_month) === 0,
    '1e. cumulative balance after payment 1 is 12,300',
    { remainingBalance: p1.allocation.remainingBalance, rentPaid: p1.tenant.rent_paid_this_month });

  const p2 = await pay(8000, 'ZZWCFREF02');
  check(num(p2.allocation.waterSettled) === 300 && num(p2.allocation.waterInvoiceSettled) === 300,
    '2. carried 300 water is settled by the SECOND payment', p2.allocation);
  check(num(p2.allocation.rentSettled) === 7700 && num(p2.allocation.remainingRent) === 4300,
    '2b. only the remainder goes to rent (7,700, leaving 4,300)', p2.allocation);
  check(p2.linked === 300, `2c. second payment links exactly 300 to water (got ${p2.linked})`);
  check(num(p2.reg.amount_paid) === 900 && num(p2.reg.balance_due) === 0,
    '2d. metered invoice is fully settled once');
  check(num(p2.allocation.remainingBalance) === 4300 && num(p2.tenant.rent_paid_this_month) === 7700,
    '2e. cumulative balance after payment 2 is 4,300',
    { remainingBalance: p2.allocation.remainingBalance, rentPaid: p2.tenant.rent_paid_this_month });

  const p3 = await pay(1000, 'ZZWCFREF03');
  check(num(p3.allocation.rentSettled) === 1000 && num(p3.allocation.waterSettled) === 0,
    '3. third payment is rent only', p3.allocation);
  check(num(p3.allocation.remainingBalance) === 3300 && num(p3.tenant.rent_paid_this_month) === 8700,
    '3b. final outstanding balance is 3,300 (14,800 charges - 11,500 paid)',
    { remainingBalance: p3.allocation.remainingBalance, rentPaid: p3.tenant.rent_paid_this_month });
  check(num(p3.tenant.water_charge_paid) === 1500 && num(p3.tenant.arrears) === 0
    && num(p3.tenant.garbage_fee_paid) === 300,
  '3c. tenant counters agree with the split (flat water 1,500, no arrears, garbage 300)');

  // PDFs must show the allocation of the transaction they receipt.
  for (const [label, result, fragments] of [
    ['2nd', p2, ['Water charges settled', 'KES 300', 'Rent settled', 'KES 7,700']],
    ['3rd', p3, ['Rent settled', 'KES 1,000']],
  ]) {
    const fresh = await store.findPaymentById(result.payment.id);
    const bd = typeof fresh.allocation_breakdown === 'string'
      ? JSON.parse(fresh.allocation_breakdown) : fresh.allocation_breakdown;
    const html = docs.buildReceiptHtml(p3.tenant, fresh, bd);
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    check(fragments.every((f) => text.includes(f)), `${label} receipt HTML shows the actual allocation`, text.slice(0, 500));
    const doc = await docs.generateAndStoreReceipt(p3.tenant, fresh, bd);
    const pdf = doc && extractPdfText(doc.file_path);
    const pdfText = pdf && pdf.text;
    check(!!pdfText && fragments.every((f) => pdfText.includes(f)), `${label} regenerated PDF shows the actual allocation`, pdfText && pdfText.slice(0, 500));
  }

  // Deletion must reverse only the flat tenant counter; metered water is
  // reversed from the invoice links (otherwise deleting a split payment would
  // wipe the flat charge twice and leave the register paid twice).
  const d3 = await store.deletePayment(p3.payment.id, 'regression');
  check(d3.deleted === true, '4. third payment deletes cleanly');
  let after = await store.getTenant(CODE);
  check(num(after.rent_paid_this_month) === 7700, '4b. deleting third payment reverses its 1,000 rent only');

  const d2 = await store.deletePayment(p2.payment.id, 'regression');
  check(d2.deleted === true, '5. second payment deletes cleanly');
  after = await store.getTenant(CODE);
  const reg2 = (await query(
    `SELECT amount_paid, balance_due FROM invoice_register WHERE invoice_number = $1`, [WTR]
  )).rows[0];
  check(num(after.rent_paid_this_month) === 0 && num(after.water_charge_paid) === 1500,
    '5b. deleting second payment reverses rent but leaves the flat water charge intact',
    { rent: after.rent_paid_this_month, water: after.water_charge_paid });
  check(num(reg2.amount_paid) === 600 && num(reg2.balance_due) === 300,
    '5c. deleting second payment restores the 300 metered balance', reg2);

  const d1 = await store.deletePayment(p1.payment.id, 'regression');
  check(d1.deleted === true, '6. first payment deletes cleanly');
  after = await store.getTenant(CODE);
  const reg1 = (await query(
    `SELECT amount_paid, balance_due FROM invoice_register WHERE invoice_number = $1`, [WTR]
  )).rows[0];
  check(num(after.water_charge_paid) === 0 && num(after.arrears) === 100
    && num(after.garbage_fee_paid) === 0,
  '6b. deleting first payment reverses the flat charge, arrears and garbage exactly',
  { water: after.water_charge_paid, arrears: after.arrears, garbage: after.garbage_fee_paid });
  check(num(reg1.amount_paid) === 0 && num(reg1.balance_due) === 900,
    '6c. deleting first payment restores the full metered invoice', reg1);

  await cleanup();
  console.log(`\n===============================\nRESULT: ${pass} passed, ${fail} failed`);
  if (failures.length) console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await cleanup(); } catch (_) {} process.exit(1); });
