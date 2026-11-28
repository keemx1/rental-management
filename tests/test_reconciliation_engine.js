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

  // ── 8. Audited management corrections are authoritative on every surface ────
  await makeTenant('ZZRE-06', 10000);
  await query(`UPDATE tenants SET arrears = 500, rent_paid_this_month = 6000,
    garbage_fee_amount = 200, garbage_fee_paid = 200,
    water_charge_amount = 180, water_charge_paid = 180
    WHERE tenant_code = $1`, ['ZZRE-06']);
  await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
    VALUES ('test', 'reconciliation_correction', 'tenant', 'ZZRE-06',
      jsonb_build_object('tenant_code', 'ZZRE-06', 'reason', 'unit test'))`);
  const inv06 = await store.getRentInvoiceData('ZZRE-06', '2026-10');
  check(Number(inv06.opening_balance) === 500 && Number(inv06.payments_received) === 6200
      && Number(inv06.closing_balance) === 4500,
    `8. corrected invoice follows signed counters (got ${inv06.opening_balance}/${inv06.payments_received}/${inv06.closing_balance})`, inv06);
  const stmt06 = await store.getTenantStatement('ZZRE-06', '2026-10');
  check(Number(stmt06.summary.opening_balance) === 500 && Number(stmt06.summary.total_payments) === 6200
      && Number(stmt06.summary.outstanding_balance) === 4500,
    `8b. corrected statement agrees with the invoice (got ${stmt06.summary.opening_balance}/${stmt06.summary.total_payments}/${stmt06.summary.outstanding_balance})`, stmt06.summary);

  // ── 9. EX403 class after correction: re-tagged receipt is visible once ────
  await makeTenant('ZZRE-07', 38000);
  await query(`UPDATE tenants SET garbage_fee_amount = 200 WHERE tenant_code = $1`, ['ZZRE-07']);
  await approve('ZZRE-07', 'ZZREOCT07', 38200);
  const over07 = await approve('ZZRE-07', 'ZZRECORR07', 38200);
  check(Number(over07.allocation.overpayment) === 38200,
    `9. second full receipt is a genuine overpayment before correction (got ${over07.allocation.overpayment})`, over07.allocation);
  await query(`UPDATE payments SET billing_period = '2026-11', allocation_breakdown = $2
    WHERE id = $1`, [over07.payment.id, JSON.stringify({
      rentSettled: 38000, garbageFeeSettled: 200, overpayment: 0,
      originalOverpayment: 38200, reconciledToPeriod: '2026-11',
    })]);
  await query(`UPDATE tenants SET rent_due_date = '2026-11-05', rent_paid_this_month = 38000,
    garbage_fee_paid = 200, advance_rent_balance = 0, advance_rent_until = NULL, status = 'Paid'
    WHERE tenant_code = $1`, ['ZZRE-07']);
  await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
    VALUES ('test', 'reconciliation_correction', 'tenant', 'ZZRE-07',
      jsonb_build_object('tenant_code', 'ZZRE-07', 'reason', 'unit test'))`);
  await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
    VALUES ('test', 'overpayment_resolved', 'tenant', 'ZZRE-07',
      jsonb_build_object('payment_id', $1::text, 'choice', 'advance_rent',
        'overpayment', 38200, 'months', jsonb_build_array('2026-11')))`,
    [over07.payment.id]);
  const inv07 = await store.getRentInvoiceData('ZZRE-07', '2026-11');
  const stmt07 = await store.getTenantStatement('ZZRE-07', '2026-11');
  const cons07 = await store.getOverpaymentConsolidation('ZZRE-07');
  check(Number(inv07.closing_balance) === 0 && Number(inv07.overpayment) === 0
      && inv07.payments.length === 1 && Number(stmt07.summary.outstanding_balance) === 0
      && Number(cons07.available_overpaid) === 0,
    `9b. corrected October credit settles November once on every surface (got inv ${inv07.closing_balance}/${inv07.overpayment}, stmt ${stmt07.summary.outstanding_balance}, payments ${inv07.payments.length}, available ${cons07.available_overpaid})`,
    { inv: inv07, stmt: stmt07.summary, cons: cons07 });

  // ── 10. A501 class: signed 35,200 rent obligation yields 3,800 ────────────
  await makeTenant('ZZRE-08', 35200);
  await query(`UPDATE tenants SET rent_paid_this_month = 31400, garbage_fee_amount = 200,
    garbage_fee_paid = 200 WHERE tenant_code = $1`, ['ZZRE-08']);
  await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
    VALUES ('test', 'reconciliation_correction', 'tenant', 'ZZRE-08',
      jsonb_build_object('tenant_code', 'ZZRE-08', 'reason', 'unit test'))`);
  const inv08 = await store.getRentInvoiceData('ZZRE-08', '2026-10');
  const stmt08 = await store.getTenantStatement('ZZRE-08', '2026-10');
  check(Number(inv08.closing_balance) === 3800 && Number(stmt08.summary.outstanding_balance) === 3800,
    `10. corrected A501-class balance is 3,800 (got ${inv08.closing_balance}/${stmt08.summary.outstanding_balance})`,
    { inv: inv08, stmt: stmt08.summary });

  // ── 11. SA5 class: 2,200 deposit shortfall is a carried receivable ────────
  await makeTenant('ZZRE-09', 12000);
  await query(`UPDATE tenants SET rent_paid_this_month = 11900, garbage_fee_amount = 200,
    garbage_fee_paid = 200, deposit_paid = 9800, arrears = 2200, arrears_manually_set = true
    WHERE tenant_code = $1`, ['ZZRE-09']);
  await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
    VALUES ('test', 'reconciliation_correction', 'tenant', 'ZZRE-09',
      jsonb_build_object('tenant_code', 'ZZRE-09', 'reason', 'unit test'))`);
  const inv09 = await store.getRentInvoiceData('ZZRE-09', '2026-10');
  const stmt09 = await store.getTenantStatement('ZZRE-09', '2026-10');
  check(Number(inv09.closing_balance) === 2300 && Number(stmt09.summary.outstanding_balance) === 2300,
    `11. corrected SA5-class balance is 2,300 (got ${inv09.closing_balance}/${stmt09.summary.outstanding_balance})`,
    { inv: inv09, stmt: stmt09.summary });

  // ── 12. A corrected cycle never subtracts consumed advance twice ──────────
  await makeTenant('ZZRE-10', 10000);
  await query(`UPDATE tenants SET rent_paid_this_month = 1000, garbage_fee_amount = 200,
    garbage_fee_paid = 200, advance_rent_balance = 1000, advance_rent_until = '2026-10-05'
    WHERE tenant_code = $1`, ['ZZRE-10']);
  await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
    VALUES ('test', 'reconciliation_correction', 'tenant', 'ZZRE-10',
      jsonb_build_object('tenant_code', 'ZZRE-10', 'reason', 'unit test'))`);
  const inv10 = await store.getRentInvoiceData('ZZRE-10', '2026-10');
  const stmt10 = await store.getTenantStatement('ZZRE-10', '2026-10');
  check(Number(inv10.advance_applied) === 0 && Number(inv10.closing_balance) === 9000
      && Number(stmt10.summary.outstanding_balance) === 9000,
    `12. consumed advance is not deducted twice (got adv ${inv10.advance_applied}, close ${inv10.closing_balance}/${stmt10.summary.outstanding_balance})`,
    { inv: inv10, stmt: stmt10.summary });

  // ── 13. EX304 class: exact December marker, authoritative only in December ─
  await makeTenant('ZZRE-11', 40000);
  await query(`UPDATE tenants SET rent_due_date = '2026-12-05', rent_paid_this_month = 800,
    garbage_fee_amount = 200, garbage_fee_paid = 200, advance_rent_balance = 800,
    advance_rent_until = '2026-12-02' WHERE tenant_code = $1`, ['ZZRE-11']);
  await query(`INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
    VALUES ('test', 'reconciliation_correction', 'tenant', 'ZZRE-11',
      jsonb_build_object('tenant_code', 'ZZRE-11', 'reason', 'unit test'))`);
  const inv11 = await store.getRentInvoiceData('ZZRE-11', '2026-12');
  const stmt11 = await store.getTenantStatement('ZZRE-11', '2026-12');
  check(Number(inv11.closing_balance) === 39200 && Number(stmt11.summary.outstanding_balance) === 39200,
    `13. December credit is applied once, not projected onto other cycles (got ${inv11.closing_balance}/${stmt11.summary.outstanding_balance})`,
    { inv: inv11, stmt: stmt11.summary });

  // ── 14. Cream reference: 1,000 at 7,000 covers exact December days ────────
  await makeTenant('ZZRE-12', 7000);
  await query(`UPDATE tenants SET rent_due_date = '2026-11-05' WHERE tenant_code = $1`, ['ZZRE-12']);
  await approve('ZZRE-12', 'ZZRECREAM12', 8000);
  t = (await query(`SELECT advance_rent_until::text AS advance_rent_until, advance_rent_balance
    FROM tenants WHERE tenant_code = $1`, ['ZZRE-12'])).rows[0];
  check(t.advance_rent_until === '2026-12-05' && Number(t.advance_rent_balance) === 1000,
    `14. 1,000 exact December coverage is 5 days, not a rounded month (got ${t.advance_rent_until}/${t.advance_rent_balance})`, t);

  await cleanup();
  console.log(`\n===============================\nRESULT: ${pass} passed, ${fail} failed`);
  if (failures.length) console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await cleanup(); } catch (_) {} process.exit(1); });
