/**
 * Acceptance test — Enhanced Monthly Report (occupancy accuracy, live Excel
 * formulas, totals from records, PDF twin).
 *
 * Client requirements:
 *  1. Executive Summary occupancy accuracy: occupied = ALL non-Vacant unit
 *     records (never silently undercounted), vacant = Vacant records,
 *     Total = Occupied + Vacant + Booked; a configured-vs-records mismatch is
 *     surfaced as a warning row instead of being silently forced.
 *  2. Excel live formulas: Rent Due = Water+Garbage+Penalty+Rent+signed B/F,
 *     Balance = Rent Due − Rent Paid, totals over the DYNAMIC data range.
 *     Deposit is retained as its own column but excluded from Rent Due.
 *  3. Consolidated Rent Paid links to a per-payment breakdown whose applied
 *     amounts sum exactly to the main cell; Payment History keeps every row.
 *  4. PDF twin of the same report (landscape, valid PDF) from the same data.
 *
 * Fixtures: houses 999979 / 999980, tenants ZZEX*, fully removed afterwards.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const ExcelJS = require('exceljs');
const store = require('../backend/storage/store');
const { query } = require('../backend/config/database');
const { validateEnhancedReportSync } = require('../backend/services/reportSync');

const HOUSE_A = '999979';
const HOUSE_B = '999980';
const HOUSE_C = '999981';
const PERIOD = '2026-10';
const BASE = 'http://127.0.0.1:3003/api';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra ? ` -> ${JSON.stringify(extra)}` : '')); }
}

async function cleanup() {
  const stmts = [
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM penalties WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM water_invoices WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM maintenance_charges WHERE unit_code LIKE 'ZZEX%'`,
    `DELETE FROM work_orders WHERE house_paybill_number IN ($1, $2)`,
    `DELETE FROM deposit_refunds WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM exit_invoices WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM tenancy_archive WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM future_tenancies WHERE house_paybill IN ($1, $2, $3)`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZEX%'`,
    `DELETE FROM houses WHERE paybill_number IN ($1, $2, $3)`,
  ];
  for (const sql of stmts) {
    // Postgres rejects bind params on statements without $n placeholders —
    // only supply them where the SQL actually uses them.
    try { await query(sql, sql.includes('$1') ? [HOUSE_A, HOUSE_B, HOUSE_C] : undefined); } catch (_) {}
  }
}

async function makeToken() {
  const u = (await query(
    `SELECT id, username, role FROM users WHERE is_active IS DISTINCT FROM false
      ORDER BY (role = 'admin') DESC, id LIMIT 1`
  )).rows[0];
  return jwt.sign({ sub: u.id, username: u.username, role: u.role }, process.env.JWT_SECRET, { expiresIn: '15m' });
}

async function getBytes(token, url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, headers: res.headers };
}

/** Read an Executive Summary KPI: label in col A, value in col B. */
function kpiValue(ws, label) {
  let found = null;
  ws.eachRow({ includeEmpty: false }, (row) => {
    const l = String(row.getCell(1).value || '').trim();
    if (l === label) found = row.getCell(2).value;
  });
  return found;
}

function formulaOf(cell) {
  const v = cell && cell.value;
  return v && typeof v === 'object' && v.formula ? String(v.formula) : null;
}
function resultOf(cell) {
  const v = cell && cell.value;
  if (v && typeof v === 'object' && v.formula) {
    // ExcelJS omits cached zero results on serialization — a formula without
    // a result key recalculates to 0 when opened in Excel.
    return 'result' in v ? Number(v.result) : 0;
  }
  return Number(v);
}

/** Locate a MAIN data row (section 1 only) by unit label in column A. */
function findUnitRow(ws, unitLabel, tenantName) {
  let rowNum = null;
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (rowNum !== null || n < 7) return;
    if (String(row.getCell(1).value || '').trim() !== unitLabel) return;
    if (tenantName && String(row.getCell(15).value || '').trim() !== tenantName) return;
    rowNum = n;
  });
  return rowNum;
}

/** Locate the main totals row (column A) before the work section. */
function findTotalsRow(ws) {
  let rowNum = null;
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (rowNum !== null || String(row.getCell(1).value || '').trim() !== 'TOTALS') return;
    const secondRaw = row.getCell(2).value;
    const second = secondRaw && typeof secondRaw === 'object' && secondRaw.formula
      ? String(secondRaw.result == null ? 0 : secondRaw.result)
      : String(secondRaw || '').trim();
    if (second && !/^-?[\d,.]+$/.test(second)) return; // breakdown TOTAL header
    rowNum = n;
  });
  return rowNum;
}

async function main() {
  await cleanup();

  // ── Fixtures ──────────────────────────────────────────────────────────────
  // House A: 4 unit records but configured total_units = 6 → the mismatch
  // must be surfaced (occupied never silently forced to the configured count).
  await query(
    `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
     VALUES ($1, 'ZZ Enhanced A', 6, 'unknown')`,
    [HOUSE_A]
  );
  // House B: records match configured (3 = 3) → no mismatch warning.
  await query(
    `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
     VALUES ($1, 'ZZ Enhanced B', 3, 'unknown')`,
    [HOUSE_B]
  );
  // House C: signed Balance B/F + garbage/no-garbage source fixtures.
  await query(
    `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
     VALUES ($1, 'ZZ Enhanced C', 3, 'unknown')`,
    [HOUSE_C]
  );

  const houseNames = { [HOUSE_A]: 'ZZ Enhanced A', [HOUSE_B]: 'ZZ Enhanced B', [HOUSE_C]: 'ZZ Enhanced C' };
  const mk = async (code, house, name, rent, status, water, arrears, unitLabel, dep) => {
    const t = await store.createTenant({
      tenant_code: code, name, phone_number: '+254700000411',
      property_name: houseNames[house],
      house_id: house, rent_amount: rent, garbage_fee_amount: 0,
      water_charge_amount: water || 0, deposit_amount: dep || 0,
      move_in_date: '2026-09-01', rent_due_date: '2026-10-05', status,
    });
    if (t && t.error) throw new Error(`createTenant ${code}: ${t.error}`);
    if (unitLabel) await query(`UPDATE tenants SET unit_label = $1 WHERE tenant_code = $2`, [unitLabel, code]);
    if (arrears) await query(`UPDATE tenants SET arrears = $1 WHERE tenant_code = $2`, [arrears, code]);
    return t;
  };

  await mk('ZZEXA-1', HOUSE_A, 'ZZEX Occupied Paid', 10000, 'Active', 0, 0, 'A1');
  await mk('ZZEXA-2', HOUSE_A, 'ZZEX Occupied Partial', 8000, 'Active', 0, 0, 'A2');
  await mk('ZZEXA-3', HOUSE_A, 'ZZEX Occupied Water', 7000, 'Active', 1500, 0, 'A3');
  await mk('ZZEXA-4', HOUSE_A, 'ZZEX Vacant Unit', 6000, 'Vacant', 0, 0, 'A4');
  await mk('ZZEXB-1', HOUSE_B, 'ZZEX B Paid With Deposit', 5000, 'Active', 0, 0, 'B1', 5000);
  // B2 = the B38 class (spec 2/5): deposit 7,000 due but UNPAID + a garbage
  // fee. The report must show the deposit and garbage as individually
  // sourced unpaid charges, not hide them in a combined figure.
  await mk('ZZEXB-2', HOUSE_B, 'ZZEX B Unpaid', 4000, 'Active', 0, 0, 'B2', 7000);
  await query(`UPDATE tenants SET garbage_fee_amount = 200 WHERE tenant_code = 'ZZEXB-2'`);
  // Multi-payment tenant: 12 genuine payments in the period (complete-history
  // requirement — every receipt/ref/date must be accessible, none hidden).
  await mk('ZZEXB-3', HOUSE_B, 'ZZEX B Many Payments', 12000, 'Active', 0, 0, 'B3');
  // Paid-penalty tenant (B19 class): rent 5000 + a 300 penalty that is PAID by
  // the payment — must NOT produce a false OVERPAYMENT.
  await mk('ZZEXA-5', HOUSE_A, 'ZZEX Paid Penalty', 5000, 'Active', 0, 0, 'A5');
  // Signed Balance B/F fixtures: C1 = +200 opening arrears with a recorded
  // 600 water invoice, 200 garbage slot and 200 penalty (the exact worked
  // example: 15000+600+200+200+200 = 16200). C2 = -3,000 opening advance rent
  // with its own water/garbage/penalty (15000+600+200+200-3000 = 13000).
  await mk('ZZEXC-1', HOUSE_C, 'ZZEX Signed Arrears', 15000, 'Active', 0, 200, 'C1');
  await mk('ZZEXC-2', HOUSE_C, 'ZZEX Signed Advance', 15000, 'Active', 0, 0, 'C2');
  await mk('ZZEXC-3', HOUSE_C, 'ZZEX No Garbage', 15000, 'Active', 0, 0, 'C3');
  await query(`UPDATE tenants SET garbage_fee_amount = 200, opening_advance_rent = 0 WHERE tenant_code = 'ZZEXC-1'`);
  await query(`UPDATE tenants SET opening_advance_rent = 3000, garbage_fee_amount = 200 WHERE tenant_code = 'ZZEXC-2'`);
  await query(`UPDATE tenants SET garbage_fee_amount = 0, opening_advance_rent = 0 WHERE tenant_code = 'ZZEXC-3'`);
  await query(
    `INSERT INTO water_invoices (wtr_number, tenant_code, tenant_name, property_name, house_paybill_number,
       unit_label, billing_month, units_used, total_amount, due_date, status)
     VALUES ('ZZW-C1', 'ZZEXC-1', 'ZZEX Signed Arrears', 'ZZ Enhanced C', $1, 'C1', $2, 6, 600, '2026-10-20', 'Sent'),
            ('ZZW-C2', 'ZZEXC-2', 'ZZEX Signed Advance', 'ZZ Enhanced C', $1, 'C2', $2, 6, 600, '2026-10-20', 'Sent')`,
    [HOUSE_C, PERIOD]
  );

  // Payments (payment_date must fall inside the report month — the enhanced
  // report selects payments by payment_date, not billing_period).
  const pay = async (tenant, amount, type, ref, payDate) => {
    const p = await store.createPayment({
      tenant_id: tenant, amount, payment_type: type, status: 'Pending',
      mpesa_reference: ref, client_txn_id: `zzex-${ref}`, payment_mode: 'M-Pesa', source: 'manual',
    });
    if (p && p.error) throw new Error(`payment ${ref}: ${p.error}`);
    const a = await store.approvePayment(p.id);
    if (!a || a.error) throw new Error(`approve ${ref}: ${a && a.error}`);
    if (payDate) await query(`UPDATE payments SET payment_date = $1 WHERE id = $2`, [payDate, p.id]);
    return p.id;
  };
  await pay('ZZEXA-1', 10000, 'rent', 'ZZE1', '2026-10-06');
  await pay('ZZEXA-2', 4000, 'rent', 'ZZE2', '2026-10-07');
  await pay('ZZEXB-1', 5000, 'deposit', 'ZZE3', '2026-10-08');
  await pay('ZZEXB-1', 5000, 'rent', 'ZZE4', '2026-10-08');
  // 12 payments of 1,000 each for ZZEXB-3 across the month (10th–21st Oct).
  for (let i = 1; i <= 12; i++) {
    const day = String(9 + i).padStart(2, '0');
    await pay('ZZEXB-3', 1000, 'rent', `ZZM${i}`, `2026-10-${day}`);
  }
  await store.createPenalty({ tenant_code: 'ZZEXA-2', description: 'ZZEX late fee', amount: 500, invoice_date: '2026-10-10' });
  // ZZEXA-5: 300 penalty, then a 5,300 payment (rent 5,000 + penalty 300) that
  // PAYS the penalty. Rent Due must still include the penalty so paid-vs-due
  // reconciles (no false OVERPAYMENT — the B19 bug).
  await store.createPenalty({ tenant_code: 'ZZEXA-5', description: 'ZZEX water', amount: 300, invoice_date: '2026-10-12' });
  await store.createPenalty({ tenant_code: 'ZZEXC-1', description: 'ZZEX C1 penalty', amount: 200, invoice_date: '2026-10-14' });
  await store.createPenalty({ tenant_code: 'ZZEXC-2', description: 'ZZEX C2 penalty', amount: 200, invoice_date: '2026-10-14' });
  await pay('ZZEXA-5', 5300, 'rent', 'ZZE5', '2026-10-15');
  // Genuine overpayment: 15,000 due + 18,000 paid must stay a visible 3,000
  // credit/OVERPAYMENT, never be discarded or disguised as an unpaid tenant.
  await pay('ZZEXC-3', 18000, 'rent', 'ZZE-C3', '2026-10-16');
  // The report selects penalties by created_at — backdate into the month.
  await query(`UPDATE penalties SET created_at = '2026-10-10 10:00:00' WHERE tenant_code LIKE 'ZZEX%'`);

  // ── 1. Occupancy accuracy at the source (never forced) ────────────────────
  const repA = await store.buildEnhancedMonthlyReport(PERIOD, HOUSE_A);
  check(repA.summary.occupied_units === 4,
    `1.1 house A occupied = all non-Vacant records (4) got ${repA.summary.occupied_units}`);
  check(repA.summary.vacant_units === 1,
    `1.2 house A vacant = Vacant records (1) got ${repA.summary.vacant_units}`);
  check(repA.summary.total_units === 5,
    `1.3 house A total = unit records (5), NOT configured count got ${repA.summary.total_units}`);
  check(Number(repA.summary.configured_units) === 6,
    `1.4 house A configured_units exposed for the mismatch warning (6) got ${repA.summary.configured_units}`);
  check(repA.summary.occupied_units + repA.summary.vacant_units + repA.summary.booked_units === repA.summary.total_units,
    `1.5 Total = Occupied + Vacant + Booked (${repA.summary.occupied_units}+${repA.summary.vacant_units}+${repA.summary.booked_units}=${repA.summary.total_units})`);

  const repB = await store.buildEnhancedMonthlyReport(PERIOD, HOUSE_B);
  check(repB.summary.occupied_units === 3 && repB.summary.vacant_units === 0 && repB.summary.total_units === 3,
    `1.6 house B occupancy 3/0/3 got ${repB.summary.occupied_units}/${repB.summary.vacant_units}/${repB.summary.total_units}`);
  check(Number(repB.summary.configured_units) === 3,
    '1.7 house B configured matches records (no warning expected)');

  const unitA = (repA.units || []).find((u) => u.unit_number === 'A1');
  check(!!unitA && unitA.status === 'CLEARED' && Number(unitA.rent_due) === 10000 && Number(unitA.balance) === 0,
    `1.8 A1 CLEARED rent_due 10000 balance 0 got ${unitA && JSON.stringify({ s: unitA.status, d: unitA.rent_due, b: unitA.balance })}`);
  const unitA2 = (repA.units || []).find((u) => u.unit_number === 'A2');
  check(!!unitA2 && unitA2.status === 'PARTIALLY PAID' && Number(unitA2.rent_due) === 8500 && Number(unitA2.balance) === 4500,
    `1.9 A2 penalty included (rent_due 8500, balance 4500) got ${unitA2 && JSON.stringify({ s: unitA2.status, d: unitA2.rent_due, b: unitA2.balance })}`);
  const unitA3 = (repA.units || []).find((u) => u.unit_number === 'A3');
  check(!!unitA3 && Number(unitA3.water) === 1500 && Number(unitA3.rent_due) === 8500,
    `1.10 A3 water charge flows into rent_due (water 1500, due 8500) got ${unitA3 && JSON.stringify({ w: unitA3.water, d: unitA3.rent_due })}`);
  const unitA4 = (repA.units || []).find((u) => u.unit_number === 'A4');
  check(!!unitA4 && unitA4.status === 'VACANT',
    `1.11 A4 reported VACANT got ${unitA4 && unitA4.status}`);
  const unitB1 = (repB.units || []).find((u) => u.unit_number === 'B1');
  // Deposit stays visible but is NOT part of Rent Paid or Rent Due.
  check(!!unitB1 && Number(unitB1.deposit) === 5000 && Number(unitB1.rent_due) === 5000,
    `1.12 B1 deposit retained but excluded from Rent Due (deposit 5000, due 5000) got ${unitB1 && JSON.stringify({ d: unitB1.deposit, due: unitB1.rent_due })}`);
  check(!!unitB1 && Number(unitB1.rent_paid) === 5000 && Number(unitB1.balance) === 0 && unitB1.status === 'CLEARED',
    `1.12b B1 only the qualifying 5000 rent settles the 5000 due (cleared) got ${unitB1 && JSON.stringify({ paid: unitB1.rent_paid, bal: unitB1.balance, s: unitB1.status })}`);
  // B38 class: unpaid deposit 7,000 stays visible; Rent Due is only the
  // specified charge components (garbage 200 + rent 4,000).
  const unitB2 = (repB.units || []).find((u) => u.unit_number === 'B2');
  check(!!unitB2 && Number(unitB2.deposit) === 7000 && Number(unitB2.garbage) === 200 && Number(unitB2.rent_due) === 4200
    && Number(unitB2.rent_paid) === 0 && Number(unitB2.balance) === 4200 && unitB2.status === 'UNPAID',
    `1.12c B2 deposit 7000 visible, Rent Due = garbage 200 + rent 4000 = 4200, UNPAID got ${unitB2 && JSON.stringify({ d: unitB2.deposit, g: unitB2.garbage, due: unitB2.rent_due, paid: unitB2.rent_paid, bal: unitB2.balance, s: unitB2.status })}`);

  // Multi-payment tenant B3: all 12 payments present with dates/receipts/refs.
  const unitB3 = (repB.units || []).find((u) => u.unit_number === 'B3');
  check(!!unitB3 && unitB3.payment_count === 12,
    `1.13 B3 retains ALL 12 payments (complete history) got ${unitB3 && unitB3.payment_count}`);
  check(!!unitB3 && Number(unitB3.rent_paid) === 12000 && Number(unitB3.balance) === 0 && unitB3.status === 'CLEARED',
    `1.14 B3 12x1000 = 12000 paid, cleared got ${unitB3 && JSON.stringify({ paid: unitB3.rent_paid, bal: unitB3.balance, s: unitB3.status })}`);
  check(!!unitB3 && unitB3.payments.every((p) => p.receipt_number && p.transaction_ref && p.payment_date),
    `1.15 B3 every payment has receipt + ref + date got ${unitB3 && unitB3.payments.filter((p) => p.receipt_number && p.transaction_ref && p.payment_date).length}/12`);
  const b3dates = new Set(unitB3.payments.map((p) => String(p.payment_date).slice(0, 10)));
  check(b3dates.size === 12,
    `1.16 B3 payments span 12 distinct original dates (not report date) got ${b3dates.size}`);

  // Paid-penalty must NOT produce a false OVERPAYMENT (B19 class): A5 paid a
  // 300 penalty via a 5,300 payment (rent 5,000 + penalty 300). Rent Due must
  // still include the penalty so paid == due -> CLEARED, not OVERPAYMENT.
  const unitA5 = (repA.units || []).find((u) => u.unit_number === 'A5');
  check(!!unitA5 && unitA5.status === 'CLEARED' && Number(unitA5.balance) === 0,
    `1.17 paid penalty -> CLEARED, no false overpayment got ${unitA5 && JSON.stringify({ s: unitA5.status, due: unitA5.rent_due, paid: unitA5.rent_paid, bal: unitA5.balance })}`);
  check(!!unitA5 && Number(unitA5.rent_due) === 5300 && Number(unitA5.rent_paid) === 5300,
    `1.18 A5 rent due 5300 (rent 5000 + paid penalty 300) == paid got ${unitA5 && JSON.stringify({ due: unitA5.rent_due, paid: unitA5.rent_paid })}`);

  // ── 1b. Signed Balance B/F, source mapping and garbage/no-garbage ──────────
  const repC = await store.buildEnhancedMonthlyReport(PERIOD, HOUSE_C);
  const unitC1 = (repC.units || []).find((u) => u.unit_number === 'C1');
  const unitC2 = (repC.units || []).find((u) => u.unit_number === 'C2');
  const unitC3 = (repC.units || []).find((u) => u.unit_number === 'C3');
  check(!!unitC1 && Number(unitC1.balance_bf) === 200 && Number(unitC1.opening_arrears) === 200
    && Number(unitC1.opening_advance) === 0,
    `1.19 C1 Opening Arrears shown as positive B/F 200 (no +) got ${unitC1 && JSON.stringify({ bf: unitC1.balance_bf, arr: unitC1.opening_arrears, adv: unitC1.opening_advance })}`);
  check(!!unitC1 && Number(unitC1.water) === 600,
    `1.20 C1 water comes from the tenant's 2026-10 water invoice (600) got ${unitC1 && unitC1.water}`);
  check(!!unitC1 && Number(unitC1.garbage) === 200 && Number(unitC1.penalty) === 200,
    `1.21 C1 garbage from Garbage slot (200) and penalty from penalties table (200) got ${unitC1 && JSON.stringify({ g: unitC1.garbage, p: unitC1.penalty })}`);
  check(!!unitC1 && Number(unitC1.monthly_rent) === 15000 && Number(unitC1.rent_due) === 16200,
    `1.22 C1 Rent Due = 15000+600+200+200+3000 = 16200 got ${unitC1 && JSON.stringify({ rent: unitC1.monthly_rent, due: unitC1.rent_due })}`);
  check(!!unitC2 && Number(unitC2.balance_bf) === -3000 && Number(unitC2.opening_advance) === 3000
    && Number(unitC2.opening_arrears) === 0,
    `1.23 C2 Opening Advance Rent shown as negative B/F -3000, never arrears got ${unitC2 && JSON.stringify({ bf: unitC2.balance_bf, arr: unitC2.opening_arrears, adv: unitC2.opening_advance })}`);
  check(!!unitC2 && Number(unitC2.water) === 600 && Number(unitC2.garbage) === 200 && Number(unitC2.penalty) === 200,
    `1.24 C2 charges come from its own sources (water 600, garbage 200, penalty 200) got ${unitC2 && JSON.stringify({ w: unitC2.water, g: unitC2.garbage, p: unitC2.penalty })}`);
  check(!!unitC2 && Number(unitC2.rent_due) === 13000,
    `1.25 C2 Rent Due = 15000+600+200+200-3000 = 13000 got ${unitC2 && unitC2.rent_due}`);
  check(!!unitC3 && Number(unitC3.water) === 0 && Number(unitC3.garbage) === 0 && Number(unitC3.penalty) === 0
    && Number(unitC3.rent_due) === 15000,
    `1.26 C3 has no applicable garbage/water/penalty charge (all 0, due 15000) got ${unitC3 && JSON.stringify({ w: unitC3.water, g: unitC3.garbage, p: unitC3.penalty, due: unitC3.rent_due })}`);
  check(!!unitC3 && Number(unitC3.rent_paid) === 18000 && Number(unitC3.balance) === -3000
    && unitC3.status === 'OVERPAYMENT' && Number(unitC3.opening_advance) === 0,
    `1.26b C3 genuine 3,000 overpayment preserved as a credit, not discarded got ${unitC3 && JSON.stringify({ paid: unitC3.rent_paid, bal: unitC3.balance, s: unitC3.status, adv: unitC3.opening_advance })}`);
  check((repC.units || []).length === 3 && repC.summary.total_opening_arrears === 200
    && repC.summary.total_opening_advance === 3000,
    `1.27 signed B/F fields are both reconciled once in totals (arrears 200, advance 3000) got ${JSON.stringify({ units: repC.units.length, arr: repC.summary.total_opening_arrears, adv: repC.summary.total_opening_advance })}`);

  // ── 2. Excel: Executive Summary occupancy + formulas + totals ─────────────
  const token = await makeToken();

  const exA = await getBytes(token, `${BASE}/monthly-reports/${PERIOD}/enhanced/excel`, { house_paybill: HOUSE_A });
  check(exA.status === 200 && exA.buf.slice(0, 2).toString() === 'PK',
    `2.1 house A enhanced Excel returned (HTTP ${exA.status})`);
  const wbA = new ExcelJS.Workbook();
  await wbA.xlsx.load(exA.buf);
  const execA = wbA.getWorksheet('1 Executive Summary');
  const mainA = wbA.getWorksheet('Enhanced Monthly Report');
  check(!!execA && !!mainA, `2.2 Executive Summary + Enhanced sheets present (${wbA.worksheets.length} sheets total)`);
  check(wbA.worksheets.length >= 10, `2.3 all landlord detail sheets present (${wbA.worksheets.length})`);

  // Sorting and cross-sheet agreement are part of report acceptance: every
  // worksheet must be built from the same ordered, reconciled unit records.
  const syncA = validateEnhancedReportSync(repA, wbA);
  check(syncA.ok, `2.3a full 12-sheet synchronisation gate passes for house A (${syncA.checks.length} checks)`, syncA.failures);
  if (mainA) {
    const orderedUnits = (repA.units || []).map((u) => String(u.unit_number || '').trim());
    const mainOrder = [];
    for (let n = 7; n <= mainA.rowCount; n++) {
      const label = String(mainA.getRow(n).getCell(1).value || '').trim();
      if (!label || label === 'TOTALS') break;
      mainOrder.push(label);
    }
    check(JSON.stringify(mainOrder) === JSON.stringify(orderedUnits),
      `2.3b main sheet row order matches the canonical report order (${mainOrder.join(',')})`);
    const perfA = wbA.getWorksheet('2 Rent Performance');
    const perfOrder = [];
    for (let n = 7; perfA && n <= perfA.rowCount; n++) {
      const label = String(perfA.getRow(n).getCell(1).value || '').trim();
      if (!label || label === 'TOTALS') break;
      perfOrder.push(label);
    }
    const occupiedOrder = (repA.units || [])
      .filter((u) => u.status !== 'VACANT' && u.status !== 'BOOKED')
      .map((u) => String(u.unit_number || '').trim());
    check(JSON.stringify(perfOrder) === JSON.stringify(occupiedOrder),
      `2.3c Rent Performance uses the same ordered occupied list (${perfOrder.join(',')})`);
  }

  if (execA) {
    check(Number(kpiValue(execA, 'Total units (records)')) === 5,
      `2.4 exec Total units (records) = 5 got ${kpiValue(execA, 'Total units (records)')}`);
    check(Number(kpiValue(execA, 'Occupied units')) === 4,
      `2.5 exec Occupied units = 4 (all non-Vacant) got ${kpiValue(execA, 'Occupied units')}`);
    check(Number(kpiValue(execA, 'Vacant units')) === 1,
      `2.6 exec Vacant units = 1 got ${kpiValue(execA, 'Vacant units')}`);
    check(Number(kpiValue(execA, 'Booked / reserved units')) === 0,
      `2.7 exec Booked / reserved units = 0 got ${kpiValue(execA, 'Booked / reserved units')}`);
    check(Math.abs(Number(kpiValue(execA, 'Occupancy % (occupied ÷ total records)')) - 0.8) < 0.001,
      `2.8 exec Occupancy % = 4/5 = 80% got ${kpiValue(execA, 'Occupancy % (occupied ÷ total records)')}`);
    const note = kpiValue(execA, '⚠ Configured units vs records');
    check(typeof note === 'string' && note.includes('6 configured') && note.includes('5 unit records'),
      `2.9 exec surfaces configured-vs-records mismatch (6 vs 5) got ${note}`);
  }

  if (mainA) {
    const ps = mainA.pageSetup || {};
    check(ps.paperSize === 9 && ps.orientation === 'landscape' && ps.fitToPage === true,
      `2.10 Enhanced sheet A4 landscape fit-to-page (${JSON.stringify({ p: ps.paperSize, o: ps.orientation, f: ps.fitToPage })})`);
    check(ps.printTitlesRow === '1:6',
      `2.11 Enhanced sheet repeats report title + table header rows 1:6 (got ${ps.printTitlesRow})`);

    const hdr6 = mainA.getRow(6);
    const expectedHeaders = ['Unit Number', 'Water (KES)', 'Garbage (KES)', 'Penalty (KES)',
      'Monthly Rent (KES)', 'Balance B/F (KES)', 'Rent Due (KES)', 'Rent Paid (KES)',
      'Receipt No.', 'Transaction Reference', 'Payment Date', 'Balance (KES)',
      'Status', 'Payments (expandable details)', 'Tenant Name', 'Telephone', 'Deposit (KES)'];
    check(expectedHeaders.every((h, i) => hdr6.getCell(i + 1).value === h),
      `2.12 header order matches the specification (got ${expectedHeaders.map((h, i) => hdr6.getCell(i + 1).value === h ? 'ok' : `col${i + 1}`).join(',')})`);

    const rA1 = findUnitRow(mainA, 'A1');
    check(rA1 === 7, `2.12b first data row is row 7 got ${rA1}`);
    if (rA1) {
      check(formulaOf(mainA.getRow(rA1).getCell(7)) === `SUM(B${rA1}:F${rA1})`,
        `2.13 Rent Due formula =SUM(B${rA1}:F${rA1}) got ${formulaOf(mainA.getRow(rA1).getCell(7))}`);
      check(Math.abs(resultOf(mainA.getRow(rA1).getCell(7)) - 10000) < 0.01,
        `2.14 Rent Due cached result 10000 got ${resultOf(mainA.getRow(rA1).getCell(7))}`);
      check(formulaOf(mainA.getRow(rA1).getCell(12)) === `G${rA1}-VALUE(H${rA1})`,
        `2.15 Balance formula =G${rA1}-VALUE(H${rA1}) got ${formulaOf(mainA.getRow(rA1).getCell(12))}`);
      check(Math.abs(resultOf(mainA.getRow(rA1).getCell(12)) - 0) < 0.01,
        `2.16 Balance cached result 0 got ${resultOf(mainA.getRow(rA1).getCell(12))}`);
    }

    const rA3 = findUnitRow(mainA, 'A3');
    if (rA3) {
      check(Number(mainA.getRow(rA3).getCell(2).value) === 1500,
        `2.17 A3 water cell B shows 1500 got ${mainA.getRow(rA3).getCell(2).value}`);
      check(Math.abs(resultOf(mainA.getRow(rA3).getCell(7)) - 8500) < 0.01,
        `2.18 A3 Rent Due 8500 (rent+water) got ${resultOf(mainA.getRow(rA3).getCell(7))}`);
    }

    const tA = findTotalsRow(mainA);
    check(!!tA, `2.19 totals row found (${tA})`);
    if (tA) {
      const lastRow = tA - 1; // totals row sits right after the last unit row
      check(formulaOf(mainA.getRow(tA).getCell(2)) === `SUM(B7:B${lastRow})`,
        `2.20 water totals =SUM(B7:B${lastRow}) dynamic range got ${formulaOf(mainA.getRow(tA).getCell(2))}`);
      check(Math.abs(resultOf(mainA.getRow(tA).getCell(2)) - 1500) < 0.01,
        `2.21 water total from records = 1500 got ${resultOf(mainA.getRow(tA).getCell(2))}`);
      check(formulaOf(mainA.getRow(tA).getCell(17)) === `SUM(Q7:Q${lastRow})`,
        `2.22 deposit totals =SUM(Q7:Q${lastRow}) got ${formulaOf(mainA.getRow(tA).getCell(17))}`);
      check(Math.abs(resultOf(mainA.getRow(tA).getCell(17)) - 0) < 0.01,
        `2.23 house A deposit total 0 (no deposit rows) got ${resultOf(mainA.getRow(tA).getCell(17))}`);
      check(formulaOf(mainA.getRow(tA).getCell(7)) === `SUM(G7:G${lastRow})`,
        `2.24 rent due totals =SUM(G7:G${lastRow}) got ${formulaOf(mainA.getRow(tA).getCell(7))}`);
      check(Math.abs(resultOf(mainA.getRow(tA).getCell(7)) - 32300) < 0.01,
        `2.25 rent due total 32,300 (10000+8500+8500+0+5300) got ${resultOf(mainA.getRow(tA).getCell(7))}`);
      check(Math.abs(resultOf(mainA.getRow(tA).getCell(8)) - 19300) < 0.01,
        `2.26 rent paid total 19,300 got ${resultOf(mainA.getRow(tA).getCell(8))}`);
      check(Math.abs(resultOf(mainA.getRow(tA).getCell(12)) - 13000) < 0.01,
        `2.27 balance total 13,000 got ${resultOf(mainA.getRow(tA).getCell(12))}`);
    }

    // Clickable consolidated amount + per-payment breakdown.
    let bdHeaderRow = null, bdTotalRow = null;
    mainA.eachRow({ includeEmpty: false }, (row, n) => {
      if (bdHeaderRow === null && String(row.getCell(1).value || '').trim() === 'Unit Number'
          && String(row.getCell(7).value || '').trim() === 'Applied to Rent Paid (KES)') bdHeaderRow = n;
      if (bdHeaderRow && n > bdHeaderRow && String(row.getCell(1).value || '').trim() === 'TOTAL') bdTotalRow = n;
    });
    check(!!bdHeaderRow && !!bdTotalRow,
      `2.28 Rent Paid breakdown section present (header ${bdHeaderRow}, total ${bdTotalRow})`);
    if (bdHeaderRow && bdTotalRow) {
      const bdApplied = {};
      let detailRows = 0, completeDetails = true;
      for (let n = bdHeaderRow + 1; n < bdTotalRow; n++) {
        const row = mainA.getRow(n);
        const unit = String(row.getCell(1).value || '').trim();
        if (!unit) continue;
        detailRows++;
        const date = String(row.getCell(3).value || '').trim();
        const receipt = String(row.getCell(4).value || '').trim();
        const ref = String(row.getCell(5).value || '').trim();
        const mode = String(row.getCell(6).value || '').trim();
        const applied = Number(row.getCell(7).value || 0);
        if (!date || !receipt || !ref || !mode || !isFinite(applied)) completeDetails = false;
        bdApplied[unit] = (bdApplied[unit] || 0) + applied;
      }
      check(detailRows > 0 && completeDetails,
        `2.29 every breakdown row has date/receipt/reference/method/amount (${detailRows} rows, complete=${completeDetails})`);
      check(Math.abs(resultOf(mainA.getRow(bdTotalRow).getCell(7)) - 19300) < 0.01,
        `2.30 breakdown total matches consolidated Rent Paid (got ${resultOf(mainA.getRow(bdTotalRow).getCell(7))})`);
      const rA1Row = rA1 ? mainA.getRow(rA1) : null;
      const paidCell = rA1Row && rA1Row.getCell(8);
      const paidFormula = formulaOf(paidCell) || '';
      check(/^HYPERLINK\("#'Enhanced Monthly Report'!A\d+",SUMIFS\(/.test(paidFormula),
        `2.31 clicking Rent Paid opens the breakdown while keeping the SUMIFS amount got ${paidFormula}`);
      check(rA1 && Math.abs((bdApplied['A1'] || 0) - resultOf(mainA.getRow(rA1).getCell(8))) < 0.01,
        `2.32 A1 breakdown applies exactly to the consolidated amount got ${bdApplied['A1']}`);
    }

    // Auto-formatting: ordinary columns 10, text columns retained, wrap enabled.
    let wrapCells = 0;
    mainA.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (c) => { if (c.alignment && c.alignment.wrapText) wrapCells++; });
    });
    check(wrapCells > 0, `2.33 text wrapping enabled (${wrapCells} cells)`);
    const widths = (mainA.columns || []).map((c) => Number(c.width));
    check(widths.length > 0 && widths.every((w) => isFinite(w) && w >= 5 && w <= 41)
      && [1, 2, 3, 4, 5, 6, 7, 8, 12, 13, 16, 17].every((i) => widths[i - 1] === 10),
      `2.34 ordinary columns are 10 units wide (${widths.join(',')})`);
    let noteFound = false, noteHeight = null;
    mainA.eachRow({ includeEmpty: false }, (row) => {
      const v = String(row.getCell(1).value || '');
      if (v.includes('No maintenance activity recorded for this month.')) {
        noteFound = true;
        noteHeight = row.height;
      }
    });
    check(noteFound && (noteHeight == null || noteHeight >= 15),
      `2.35 full no-maintenance message present with auto-height (height ${noteHeight})`);
  }

  // House B: DYNAMIC per-property ranges (3 rows → SUM(D7:D9))
  const exB = await getBytes(token, `${BASE}/monthly-reports/${PERIOD}/enhanced/excel`, { house_paybill: HOUSE_B });
  check(exB.status === 200, `2.30 house B enhanced Excel returned (HTTP ${exB.status})`);
  const wbB = new ExcelJS.Workbook();
  await wbB.xlsx.load(exB.buf);
  const execB = wbB.getWorksheet('1 Executive Summary');
  const mainB = wbB.getWorksheet('Enhanced Monthly Report');
  if (execB) {
    check(Number(kpiValue(execB, 'Occupied units')) === 3 && Number(kpiValue(execB, 'Vacant units')) === 0,
      `2.31 exec B occupancy 3/0 got ${kpiValue(execB, 'Occupied units')}/${kpiValue(execB, 'Vacant units')}`);
    check(kpiValue(execB, '⚠ Configured units vs records') == null,
      `2.32 exec B has NO mismatch warning (records match configured) got ${kpiValue(execB, '⚠ Configured units vs records')}`);
  }
  if (mainB) {
    const tB = findTotalsRow(mainB);
    check(!!tB && tB === 10, `2.37 house B totals row right after 3 data rows (row 10) got ${tB}`);
    if (tB) {
      check(formulaOf(mainB.getRow(tB).getCell(17)) === 'SUM(Q7:Q9)',
        `2.38 house B deposit totals use DYNAMIC range SUM(Q7:Q9) got ${formulaOf(mainB.getRow(tB).getCell(17))}`);
      check(Math.abs(resultOf(mainB.getRow(tB).getCell(17)) - 12000) < 0.01,
        `2.39 house B deposit total = 12,000 (B1 settled 5,000 + B2 due 7,000) got ${resultOf(mainB.getRow(tB).getCell(17))}`);
    }
    const rB1 = findUnitRow(mainB, 'B1');
    check(rB1 === 7 && formulaOf(mainB.getRow(rB1).getCell(7)) === 'SUM(B7:F7)',
      `2.40 B1 Rent Due formula SUM(B7:F7) got ${rB1 && formulaOf(mainB.getRow(rB1).getCell(7))}`);

    // ── Payment History sheet + drill-down + SUMIFS (complete history) ────
    const phB = wbB.getWorksheet('Payment History');
    check(!!phB, `5.1 Payment History worksheet present (${wbB.worksheets.length} sheets)`);
    if (phB) {
      // Every fixture payment in period appears (B1:2, B2:0, B3:12 = 14 rows)
      let phRows = 0, b3Rows = 0, hasAllRefs = true, distinctDates = new Set();
      phB.eachRow({ includeEmpty: false }, (row, n) => {
        if (n < 5) return; // skip title/header
        const unit = String(row.getCell(1).value || '').trim();
        const ref = String(row.getCell(5).value || '').trim();
        if (!unit) return;
        phRows++;
        if (unit === 'B3') { b3Rows++; if (!ref) hasAllRefs = false; distinctDates.add(String(row.getCell(3).value || '').slice(0, 10)); }
      });
      check(phRows === 14, `5.2 Payment History lists all 14 B-house payments got ${phRows}`);
      check(b3Rows === 12, `5.3 B3 all 12 payments listed got ${b3Rows}`);
      check(hasAllRefs, '5.4 every B3 payment row carries a transaction reference');
      check(distinctDates.size === 12, `5.5 B3 payments show 12 distinct original dates got ${distinctDates.size}`);
      // Qualifying column (Q) sums exactly to the consolidated rent paid.
      let qualifyingSum = 0;
      phB.eachRow({ includeEmpty: false }, (row, n) => {
        if (n < 5) return;
        if (String(row.getCell(1).value || '').trim() === 'B3') qualifyingSum += Number(row.getCell(17).value || 0);
      });
      check(Math.abs(qualifyingSum - 12000) < 0.01, `5.6 B3 qualifying Payment History column sums to 12000 got ${qualifyingSum}`);
    }
    const rB3 = findUnitRow(mainB, 'B3');
    if (rB3) {
      const paidCell = mainB.getRow(rB3).getCell(8); // H = consolidated Rent Paid
      const paidFormula = formulaOf(paidCell) || '';
      check(/^HYPERLINK\("#'Enhanced Monthly Report'!A\d+",SUMIFS\(/.test(paidFormula),
        `5.7 B3 Rent Paid amount opens its individual-payment breakdown got ${paidFormula}`);
      const detailCell = mainB.getRow(rB3).getCell(14); // N = Payments (expandable)
      const dv = detailCell.value;
      check(dv && typeof dv === 'object' && /Payment History/.test(dv.hyperlink || '') && /12 payment/.test(dv.text || ''),
        `5.8 expandable Payments cell links all 12 transactions got ${JSON.stringify(dv)}`);
      check(paidFormula.includes(`SUMIFS('Payment History'!$Q:$Q,'Payment History'!$A:$A,$A${rB3})`),
        `5.9 B3 Rent Paid SUMIFS over qualifying Payment History amounts got ${paidFormula}`);
      check(Math.abs(resultOf(paidCell) - 12000) < 0.01,
        `5.10 B3 Rent Paid SUMIFS result 12000 got ${resultOf(paidCell)}`);
    }
  }

  // All-properties run: totals still reconcile across both houses
  const exAll = await getBytes(token, `${BASE}/monthly-reports/${PERIOD}/enhanced/excel`, {});
  check(exAll.status === 200, `2.37 all-properties enhanced Excel returned (HTTP ${exAll.status})`);
  const wbAll = new ExcelJS.Workbook();
  await wbAll.xlsx.load(exAll.buf);
  const mainAll = wbAll.getWorksheet('Enhanced Monthly Report');
  const execAll = wbAll.getWorksheet('1 Executive Summary');
  if (execAll) {
    // All-properties includes the whole portfolio — assert internal
    // consistency (Total = Occupied + Vacant + Booked), not absolute counts.
    const tot = Number(kpiValue(execAll, 'Total units (records)'));
    const occ = Number(kpiValue(execAll, 'Occupied units'));
    const vac = Number(kpiValue(execAll, 'Vacant units'));
    const bkd = Number(kpiValue(execAll, 'Booked / reserved units') || 0);
    check(occ + vac + bkd === tot && tot > 0,
      `2.38 exec all-properties Total = O+V+B (${occ}+${vac}+${bkd}=${tot})`);
    check(occ >= 5 && vac >= 1,
      `2.39 exec all-properties includes fixture units (occupied >= 5, vacant >= 1) got ${occ}/${vac}`);
  } else check(false, '2.38 exec all-properties sheet present');
  if (mainAll) {
    const tAll = findTotalsRow(mainAll);
    if (tAll) {
      const lastAll = tAll - 1;
      check(formulaOf(mainAll.getRow(tAll).getCell(17)) === `SUM(Q7:Q${lastAll})`,
        `2.41 all-properties deposit totals dynamic SUM(Q7:Q${lastAll}) got ${formulaOf(mainAll.getRow(tAll).getCell(17))}`);
      check(resultOf(mainAll.getRow(tAll).getCell(17)) >= 5000,
        `2.42 all-properties deposit total includes fixture 5000 (got ${resultOf(mainAll.getRow(tAll).getCell(17))})`);
      check(resultOf(mainAll.getRow(tAll).getCell(2)) >= 1500,
        `2.43 all-properties water total includes fixture 1500 (got ${resultOf(mainAll.getRow(tAll).getCell(2))})`);
    }
    const rAllB1 = findUnitRow(mainAll, 'B1', 'ZZEX B Paid With Deposit');
    // (fixture row order across properties: A rows then B rows)
    const rAllA4 = findUnitRow(mainAll, 'A4');
    check(!!rAllB1 && !!rAllA4 && rAllA4 < rAllB1,
      `2.44 both properties in one sheet, A rows before B rows (A4=${rAllA4}, B1=${rAllB1})`);
    if (rAllB1) {
      check(formulaOf(mainAll.getRow(rAllB1).getCell(7)) === `SUM(B${rAllB1}:F${rAllB1})`,
        `2.45 B1 formula uses its OWN row (SUM(B${rAllB1}:F${rAllB1})) got ${formulaOf(mainAll.getRow(rAllB1).getCell(7))}`);
    }
  }

  // ── 3. PDF twin ───────────────────────────────────────────────────────────
  const pdfA = await getBytes(token, `${BASE}/monthly-reports/${PERIOD}/enhanced/pdf`, { house_paybill: HOUSE_A });
  check(pdfA.status === 200 && pdfA.buf.slice(0, 5).toString() === '%PDF-',
    `3.1 house A enhanced PDF returned (HTTP ${pdfA.status}, magic ${pdfA.buf.slice(0, 5).toString()}) ${pdfA.status !== 200 ? pdfA.buf.slice(0, 200).toString() : ''}`);
  if (pdfA.status === 200 && pdfA.buf.slice(0, 5).toString() === '%PDF-') {
    check(pdfA.buf.length > 4000, `3.2 non-trivial PDF size (${pdfA.buf.length} bytes)`);
    const m = pdfA.buf.toString('latin1').match(/MediaBox\s*\[\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)\s*\]/);
    if (m) {
      const w = parseFloat(m[1]), h = parseFloat(m[2]);
      check(w > h, `3.3 PDF is A4 landscape for the wide table (${w}x${h})`);
    } else check(false, '3.3 PDF MediaBox found');
    const disp = pdfA.headers.get('Content-Disposition') || '';
    check(disp.includes('.pdf') && disp.includes('attachment'),
      `3.4 PDF served as attachment (${disp})`);
  }

  const pdfAll = await getBytes(token, `${BASE}/monthly-reports/${PERIOD}/enhanced/pdf`, {});
  check(pdfAll.status === 200 && pdfAll.buf.slice(0, 5).toString() === '%PDF-',
    `3.5 all-properties enhanced PDF returned (HTTP ${pdfAll.status})`);

  // ── 4. Frontend: PDF button + API wired ───────────────────────────────────
  const idx = await (await fetch('http://127.0.0.1:3003/')).text();
  check(idx.includes('btn-download-enhanced-pdf'), '4.1 index.html serves the Download PDF button');
  check(/app\.js\?v=\d+/.test(idx), '4.2 versioned app.js loader served');
  const apiJs = await (await fetch('http://127.0.0.1:3003/js/api.js')).text();
  check(apiJs.includes('downloadEnhancedMonthlyReportPdf'), '4.3 api.js exposes downloadEnhancedMonthlyReportPdf');
  const appJs = await (await fetch('http://127.0.0.1:3003/js/app.js')).text();
  check(appJs.includes('btn-download-enhanced-pdf') && appJs.includes('GEHM_VERSION'),
    '4.4 app.js wires the PDF button (versioned build served)');

  // ── Cleanup ───────────────────────────────────────────────────────────────
  await cleanup();

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) {
    console.log('FAILURES:');
    failures.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('FATAL', err);
  process.exit(1);
});
