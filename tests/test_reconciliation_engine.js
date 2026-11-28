/**
 * Regression - system-wide rollover / advance reconciliation (28 Nov 2026).
 *
 * The recurring unit-by-unit defect: a genuine previous-month overpayment was
 * recorded as advance but marked to the LAST day of the next month. Rollover
 * and reconciliation only treat day 01 as a fully covered month, so the next
 * invoice still billed the tenant and only the tiny remainder was deducted.
 *
 * Verifies:
 *  1. Full-rent overpayment closes the next cycle and leaves no false advance
 *  2. Reconciliation marks that cycle Paid with no arrears
 *  3. Rent invoice/statement use billing_period, not payment_date, and never
 *     present a future advance as current-month overpayment
 *  4. A partial overpayment uses exact days, not a rounded month-end marker
 *  5. Manual resolution consumes the existing advance pool — never doubles it
 *
 * Fixtures: house 999977, tenants ZZRE-01/02/03. No sends.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999977';
let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
};

async function cleanup() {
  for (const sql of [
    `DELETE FROM invoice_payment_links WHERE payment_id IN (SELECT id FROM payments WHERE tenant_code LIKE 'ZZRE-%')`,
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZRE-%'`,
    `DELETE FROM deposit_applications WHERE tenant_code LIKE 'ZZRE-%'`,
    `DELETE FROM audit_log WHERE entity_id LIKE 'ZZRE-%' OR details::text LIKE '%ZZRE-%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZRE-%'`,
    `DELETE FROM houses WHERE paybill_number = $1`,
  ]) {
    try { await query(sql, sql.includes('$1') ? [HOUSE] : undefined); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

async function makeTenant(code, rent) {
  await store.createTenant({
    tenant_code: code, name: `ZZRE ${code}`, phone_number: '+254700000900',
    property_name: 'ZZRE House', house_id: HOUSE,
    rent_amount: rent, deposit_amount: 5000, deposit_paid: 5000,
    rent_due_date: '2026-10-05', status: 'Active',
  });
  await query(`UPDATE tenants SET rent_paid_this_month = 0, arrears = 0, credit_balance = 0,
    advance_rent_balance = 0, advance_rent_until = NULL, opening_advance_rent = 0,
    deposit_paid = 5000, garbage_fee_amount = 0, garbage_fee_paid = 0,
    water_charge_amount = 0, water_charge_paid = 0
    WHERE tenant_code = $1`, [code]);
}

async function approve(code, ref, amount) {
  const p = await store.createPayment({
    tenant_id: code, amount, mpesa_reference: ref, payment_type: 'rent',
    status: 'Pending', payment_mode: 'M-Pesa', source: 'manual', payment_date: '2026-10-16',
  });
  return store.approvePayment(p.id);
}

(async () => {
  await cleanup();
  await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
    VALUES ($1, 'ZZRE House', 3, 'unknown')`, [HOUSE]);

  // ── 1-3. EX403 class: one full rent + garbage overpayment in the old cycle ──
  await makeTenant('ZZRE-01', 10000);
  const full = await approve('ZZRE-01', 'ZZREFULL01', 20000);
  check(Number(full.allocation.overpayment) === 10000,
    `1. genuine overpayment retained on the receipt (got ${full.allocation.overpayment})`, full.allocation);
  let t = (await query(`SELECT advance_rent_balance, advance_rent_until::text AS advance_rent_until FROM tenants WHERE tenant_code = $1`, ['ZZRE-01'])).rows[0];
  check(Number(t.advance_rent_balance) === 0 && t.advance_rent_until === '2026-11-01',
    `1b. full month consumed into marker, no false advance (got ${t.advance_rent_balance} / ${t.advance_rent_until})`, t);

  // Simulate the monthly rollover into the covered cycle.
  await query(`UPDATE tenants SET rent_due_date = '2026-11-05' WHERE tenant_code = $1`, ['ZZRE-01']);
  const rec = await store.reconcileTenant('ZZRE-01');
  check(rec && rec.status === 'Paid' && Number(rec.rent_paid_this_month) === 10000 && Number(rec.arrears) === 0,
    `2. covered cycle is Paid with zero arrears (got ${rec && rec.status}/${rec && rec.rent_paid_this_month}/${rec && rec.arrears})`, rec);

  const inv = await store.getRentInvoiceData('ZZRE-01', '2026-11');
  check(Number(inv.advance_applied) === 10000 && Number(inv.closing_balance) === 0 && Number(inv.overpayment) === 0,
    `3. November invoice settles from advance, no false overpayment (got adv ${inv.advance_applied}, close ${inv.closing_balance}, over ${inv.overpayment})`, inv);
  check(inv.payments.length === 0 && Number(inv.payments_received) === 0,
    '3b. October cash is not falsely counted as November cash', inv.payments);

  const stmt = await store.getTenantStatement('ZZRE-01', '2026-11');
  check(Number(stmt.summary.advance_applied) === 10000 && Number(stmt.summary.outstanding_balance) === 0,
    `3c. November statement agrees with the invoice (got ${stmt.summary.advance_applied}/${stmt.summary.outstanding_balance})`, stmt.summary);
  check(stmt.payments.length === 0, '3d. statement history is period-scoped by billing_period', stmt.payments);

  // ── 4. Partial overpayment: exact days, never a rounded month-end date ─────
  await makeTenant('ZZRE-02', 7000);
  const partial = await approve('ZZRE-02', 'ZZREPART02', 8000);
  check(Number(partial.allocation.overpayment) === 1000,
    `4. partial overpayment preserved (got ${partial.allocation.overpayment})`, partial.allocation);
  t = (await query(`SELECT advance_rent_balance, advance_rent_until::text AS advance_rent_until FROM tenants WHERE tenant_code = $1`, ['ZZRE-02'])).rows[0];
  check(t.advance_rent_until === '2026-11-05' && Number(t.advance_rent_balance) === 1000,
    `4b. 1,000 covers exactly 5/30 days of November (got ${t.advance_rent_until}, ${t.advance_rent_balance})`, t);

  // ── 5. Resolving the same overpayment must not create money twice ──────────
  const resolved = await store.allocateAdvanceRent('ZZRE-02', 1000, ['2026-11']);
  t = (await query(`SELECT advance_rent_balance, advance_rent_until::text AS advance_rent_until FROM tenants WHERE tenant_code = $1`, ['ZZRE-02'])).rows[0];
  check(Number(t.advance_rent_balance) === 0 && resolved.advanceRentUntil === '2026-11-05',
    `5. manual resolution consumes the existing pool only (got ${t.advance_rent_balance}, ${resolved.advanceRentUntil})`, { t, resolved });

  await makeTenant('ZZRE-03', 10000);
  await approve('ZZRE-03', 'ZZREDUP003', 20000);
  const noop = await store.allocateAdvanceRent('ZZRE-03', 10000, ['2026-11']);
  t = (await query(`SELECT advance_rent_balance, advance_rent_until::text AS advance_rent_until FROM tenants WHERE tenant_code = $1`, ['ZZRE-03'])).rows[0];
  check(Number(t.advance_rent_balance) === 0 && Number(noop.excessAmount) === 0,
    `5b. already-consumed overpayment cannot be reallocated (got ${t.advance_rent_balance}, applied ${noop.excessAmount})`, { t, noop });

  // ── 6. EX403 class: full month + a tiny (<1 day) remainder ───────────────
  await makeTenant('ZZRE-04', 38000);
  const tinyRemainder = await approve('ZZRE-04', 'ZZRETINY04', 76200);
  check(Number(tinyRemainder.allocation.overpayment) === 38200,
    `6. full-rent overpayment preserved (got ${tinyRemainder.allocation.overpayment})`, tinyRemainder.allocation);
  t = (await query(`SELECT advance_rent_balance, advance_rent_until::text AS advance_rent_until FROM tenants WHERE tenant_code = $1`, ['ZZRE-04'])).rows[0];
  check(t.advance_rent_until === '2026-11-01' && Number(t.advance_rent_balance) === 200,
    `6b. whole November covered; 200 remains for December (got ${t.advance_rent_until}, ${t.advance_rent_balance})`, t);
  const dec = await store.getTenantStatement('ZZRE-04', '2026-12');
  check(Number(dec.summary.advance_applied) === 200,
    `6c. tiny remainder credits ONLY December (got ${dec.summary.advance_applied})`, dec.summary);
  const novAgain = await store.getTenantStatement('ZZRE-04', '2026-11');
  check(Number(novAgain.summary.advance_applied) === 38000 && Number(novAgain.summary.outstanding_balance) === 0,
    `6d. November remains fully covered once (got ${novAgain.summary.advance_applied}/${novAgain.summary.outstanding_balance})`, novAgain.summary);

  // ── 7. C201 class: deposit inside a rent-typed receipt is not rent money ────
  await makeTenant('ZZRE-05', 10000);
  await query(`UPDATE tenants SET deposit_paid = 0, garbage_fee_amount = 200 WHERE tenant_code = $1`, ['ZZRE-05']);
  const mixed = await approve('ZZRE-05', 'ZZREDEPOS05', 15200);
  check(Number(mixed.allocation.depositSettled) === 5000 && Number(mixed.allocation.rentSettled) === 10000,
    `7. receipt allocation keeps the deposit share separate (got dep ${mixed.allocation.depositSettled}, rent ${mixed.allocation.rentSettled})`, mixed.allocation);
  const octStmt = await store.getTenantStatement('ZZRE-05', '2026-10');
  check(Number(octStmt.summary.total_payments) === 10200 && Number(octStmt.summary.outstanding_balance) === 0,
    `7b. statement never turns deposit cash into a false credit (got payments ${octStmt.summary.total_payments}, balance ${octStmt.summary.outstanding_balance})`, octStmt.summary);
  const octInv = await store.getRentInvoiceData('ZZRE-05', '2026-10');
  check(Number(octInv.payments_received) === 10200 && Number(octInv.overpayment) === 0,
    `7c. rent invoice agrees with the statement (got ${octInv.payments_received}/${octInv.overpayment})`, octInv);

  await cleanup();
  console.log(`\n===============================\nRESULT: ${pass} passed, ${fail} failed`);
  if (failures.length) console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await cleanup(); } catch (_) {} process.exit(1); });
