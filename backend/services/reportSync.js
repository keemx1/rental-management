'use strict';

/**
 * Pre-export synchronisation gate for the Enhanced Monthly Report.
 *
 * The same report data drives every worksheet and the PDF twin. This module
 * checks that the derived data, the Excel workbook and the cross-sheet figures
 * still agree before a workbook or PDF is served. It is read-only: it FLAGS a
 * discrepancy and blocks the export rather than silently rewriting a figure.
 */

const {
  isCanonicalOrder,
  normaliseProperty,
  sortUnitRecords,
  unitToken,
} = require('./unitOrder');

const REQUIRED_SHEETS = [
  '1 Executive Summary',
  'Enhanced Monthly Report',
  'Payment History',
  '2 Rent Performance',
  '3 Commission',
  '4 Water Bills',
  '5 Occupied Units',
  '6 Vacant Units',
  '7 Work & Expenses',
  '8 Arrears',
  '9 Deposits & Charges',
  '10 Reconciliation',
];

const TOLERANCE = 0.02;
const num = (v) => {
  if (v && typeof v === 'object' && 'result' in v) return Number(v.result || 0);
  return Number(v || 0);
};
const close = (a, b, tol = TOLERANCE) => Math.abs(num(a) - num(b)) <= tol;
const formulaOf = (cell) => {
  const v = cell && cell.value;
  return v && typeof v === 'object' && v.formula ? String(v.formula) : '';
};
const resultOf = (cell) => {
  const v = cell && cell.value;
  if (v && typeof v === 'object' && v.formula) return 'result' in v ? Number(v.result || 0) : 0;
  return Number(v || 0);
};
const cellText = (cell) => {
  const v = cell && cell.value;
  if (v && typeof v === 'object') {
    if (v.formula) return String(v.formula);
    if (v.text) return String(v.text);
    if ('result' in v) return String(v.result);
  }
  return String(v == null ? '' : v);
};

function kpiValue(ws, label) {
  if (!ws) return null;
  let found = null;
  ws.eachRow({ includeEmpty: false }, (row) => {
    if (String(row.getCell(1).value || '').trim() === label) found = row.getCell(2).value;
  });
  return found;
}

function findRow(ws, predicate, startRow = 1) {
  if (!ws) return null;
  let found = null;
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (found !== null || n < startRow) return;
    if (predicate(row, n)) found = n;
  });
  return found;
}

function countDataRows(ws, firstRow, isData) {
  if (!ws) return 0;
  let count = 0;
  for (let n = firstRow; n <= ws.rowCount; n++) {
    if (isData(ws.getRow(n), n)) count++;
  }
  return count;
}

function recomputeFigures(data) {
  const units = data.units || [];
  const occupied = units.filter((u) => u.status !== 'VACANT' && u.status !== 'BOOKED');
  const vacant = units.filter((u) => u.status === 'VACANT');
  const booked = units.filter((u) => u.status === 'BOOKED');
  const sum = (key) => units.reduce((s, u) => s + Number(u[key] || 0), 0);
  const work = data.work_summary || [];
  const invoices = data.invoices_issued || [];
  return {
    occupied: occupied.length,
    vacant: vacant.length,
    booked: booked.length,
    rentsDue: occupied.reduce((s, u) => s + Number(u.rent_due || 0), 0),
    monthlyRent: sum('monthly_rent'),
    balanceBf: sum('balance_bf'),
    rentCollected: sum('rent_paid'),
    outstanding: units.reduce((s, u) => s + Math.max(0, Number(u.balance || 0)), 0),
    outstandingRaw: units.reduce((s, u) => s + Number(u.balance || 0), 0),
    advance: units.reduce((s, u) => s + Math.max(0, -Number(u.balance || 0)), 0),
    water: sum('water'),
    waterCollected: sum('water_collected'),
    garbage: sum('garbage'),
    garbageCollected: sum('garbage_collected'),
    penalty: sum('penalty'),
    penaltyCollected: sum('penalty_collected'),
    openingArrears: sum('opening_arrears'),
    openingAdvance: sum('opening_advance'),
    deposit: sum('deposit'),
    work: work.reduce((s, w) => s + Number(w.total_cost || 0), 0),
    invoices: invoices.reduce((s, i) => s + Number(i.amount || 0), 0),
    payments: units.reduce((s, u) => s + Number(u.payment_count || (u.payments || []).length), 0),
  };
}

function validateEnhancedReportSync(data, workbook = null) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  const units = Array.isArray(data.units) ? data.units : [];
  const summary = data.summary || {};
  const f = recomputeFigures(data);
  const audit = data.unit_sequence_audit || { ok: true, issues: [] };
  const issues = Array.isArray(audit.issues) ? audit.issues : [];

  // 1–4: canonical unit arrangement and verification flags.
  add('unit_order_canonical', isCanonicalOrder(units), `${units.length} unit records in canonical property/block/natural order`);
  add('unit_sequence_audit_present', Array.isArray(audit.issues), `${issues.length} verification flag(s)`);
  add('unit_identifiers_complete', units.every((u) => u && String(u.unit_number || '').trim() && String(u.property_name || '').trim()),
    'every unit record keeps its property and unit label');
  const seenUnits = new Set();
  let duplicateUnits = 0;
  for (const u of units) {
    const key = `${normaliseProperty(u.property_name)}::${unitToken(u.unit_number)}`;
    if (seenUnits.has(key)) duplicateUnits++;
    seenUnits.add(key);
  }
  add('no_duplicate_unit_records', duplicateUnits === 0, `${duplicateUnits} duplicate property/unit keys`);

  // 5–9: per-unit arithmetic, signed carry-forward and source-safe amounts.
  const occupiedUnitsData = units.filter((u) => u.status !== 'VACANT' && u.status !== 'BOOKED');
  add('rent_due_identity', occupiedUnitsData.every((u) => close(
    u.rent_due,
    Number(u.water || 0) + Number(u.garbage || 0) + Number(u.penalty || 0) + Number(u.monthly_rent || 0) + Number(u.balance_bf || 0)
  )), 'Rent Due = Water + Garbage + Penalty + Monthly Rent + signed Balance B/F (vacant units show 0)');
  add('balance_identity', units.every((u) => close(u.balance, Number(u.rent_due || 0) - Number(u.rent_paid || 0))),
    'Balance = Rent Due − qualifying Rent Paid');
  add('balance_bf_identity', units.every((u) => close(
    u.balance_bf, Number(u.opening_arrears || 0) - Number(u.opening_advance || 0)
  )), 'signed B/F = Opening Arrears − Opening Advance Rent');
  add('balance_bf_signs', units.every((u) => Number(u.opening_arrears || 0) >= 0 && Number(u.opening_advance || 0) >= 0
    && (Number(u.balance_bf || 0) >= 0 || Number(u.opening_advance || 0) > 0)),
  'arrears positive, advance negative, never conflated');
  add('charge_amounts_source_safe', units.every((u) => [u.water, u.garbage, u.penalty, u.rent_due, u.rent_paid, u.balance]
    .every((v) => Number.isFinite(Number(v || 0)) && Number(v || 0) >= -Number.MAX_SAFE_INTEGER)),
  'all charge/payment/balance amounts are finite numeric values');

  // 10–15: complete transaction history and live drill-down agreement.
  add('payment_history_complete', units.every((u) => Number(u.payment_count || 0) === (u.payments || []).length),
    'every individual payment is retained');
  const paymentIds = [];
  for (const u of units) for (const p of (u.payments || [])) paymentIds.push(String(p.payment_id || p.receipt_number || p.transaction_ref || ''));
  add('payment_ids_unique', new Set(paymentIds.filter(Boolean)).size === paymentIds.filter(Boolean).length,
    `${paymentIds.length} payment rows, no duplicate identity`);
  add('payment_identity_lines', units.every((u) => {
    const payments = u.payments || [];
    const count = Number(u.payment_count || payments.length);
    if (!count) return true;
    const lines = (value) => String(value || '').split('\n').filter(Boolean).length;
    return lines(u.receipt_no) === count
      && lines(u.transaction_ref) === count
      && lines(u.payment_date) === payments.filter((p) => p.payment_date).length;
  }), 'receipt/reference/date cells list every individual payment on its own line');
  const cashRentPaid = (u) => Number(u.rent_paid_cash ?? u.rent_paid);
  const cashPriorCredit = (u) => Number(u.prior_credit_cash ?? u.prior_credit);
  add('rent_paid_breakdown_identity', units.every((u) => close(
    cashRentPaid(u),
    (u.payments || []).reduce((s, p) => s + Number(p.qualifying_amount || 0), 0) + cashPriorCredit(u)
  )), 'consolidated cash Rent Paid equals the exact breakdown total; audited corrections stay separate');
  add('status_consistent', units.every((u) => {
    if (u.status === 'VACANT' || u.status === 'BOOKED') return true;
    const bal = Number(u.balance || 0);
    const paid = Number(u.rent_paid || 0);
    const expected = bal < -0.005 ? 'OVERPAYMENT'
      : bal <= 0.005 ? 'CLEARED'
        : (paid > 0 ? 'PARTIALLY PAID' : 'UNPAID');
    return u.status === expected;
  }), 'CLEARED / PARTIALLY PAID / OVERPAYMENT reflect the real balance');
  add('final_outstanding_context_traceable', units.every((u) => {
    if (u.status === 'VACANT' || u.status === 'BOOKED') return true;
    const ctx = u.final_outstanding_context;
    return !!ctx && close(ctx.signed_balance, u.balance)
      && close(ctx.final_outstanding, Math.max(0, Number(u.balance || 0)));
  }), 'scoped corrections remain traceable to receipt/allocation/audit evidence');
  add('work_invoice_order_canonical', isCanonicalOrder(data.work_summary || [], {
    propertyOf: (r) => r.property_name || '',
    unitOf: (r) => r.unit || '',
  }) && isCanonicalOrder(data.invoices_issued || [], {
    propertyOf: (r) => r.property_name || r.property || '',
    unitOf: (r) => r.unit || '',
  }), 'work orders and invoices follow the same unit sequence');

  // 16–25: every summary/dashboard figure is recomputed from the same records.
  const summaryChecks = [
    ['summary_total_units', 'total_units', units.length],
    ['summary_occupied_units', 'occupied_units', f.occupied],
    ['summary_vacant_units', 'vacant_units', f.vacant],
    ['summary_booked_units', 'booked_units', f.booked],
    ['summary_rent_due', 'total_rent_due', f.rentsDue],
    ['summary_rent_paid', 'total_rent_paid', f.rentCollected],
    ['summary_monthly_charges', 'total_monthly_charges', f.rentsDue],
    ['summary_water_charges', 'total_water_charges', f.water],
    ['summary_water_collected', 'total_water_collected', f.waterCollected],
    ['summary_garbage_charges', 'total_garbage_charges', f.garbage],
    ['summary_garbage_collected', 'total_garbage_collected', f.garbageCollected],
    ['summary_penalty_charges', 'total_penalty_charges', f.penalty],
    ['summary_penalty_collected', 'total_penalty_collected', f.penaltyCollected],
    ['summary_opening_arrears', 'total_opening_arrears', f.openingArrears],
    ['summary_opening_advance', 'total_opening_advance', f.openingAdvance],
    ['summary_outstanding', 'total_outstanding', f.outstanding],
    ['summary_advance_overpayment', 'total_advance_overpayment', f.advance],
    ['summary_work_cost', 'total_work_repair_cost', f.work],
    ['summary_invoice_amount', 'total_invoices_issued', f.invoices],
  ];
  for (const [name, key, expected] of summaryChecks) {
    add(name, close(summary[key], expected), `${key}: ${num(summary[key])} vs ${num(expected)}`);
  }
  add('summary_occupancy_identity', Number(summary.occupied_units || 0) + Number(summary.vacant_units || 0) + Number(summary.booked_units || 0) === units.length,
    'Total = Occupied + Vacant + Booked');

  if (!workbook) {
    const failures = checks.filter((c) => !c.ok).map((c) => c.name);
    return { ok: failures.length === 0, checks, failures, warnings: issues };
  }

  // 26–: workbook cross-sheet agreement, checked immediately before export.
  const sheetNames = workbook.worksheets.map((ws) => ws.name);
  add('workbook_sheets_present', REQUIRED_SHEETS.every((n) => sheetNames.includes(n)),
    `${REQUIRED_SHEETS.filter((n) => sheetNames.includes(n)).length}/${REQUIRED_SHEETS.length} preserved sheets`);
  const main = workbook.getWorksheet('Enhanced Monthly Report');
  const exec = workbook.getWorksheet('1 Executive Summary');
  const perf = workbook.getWorksheet('2 Rent Performance');
  const occupiedWs = workbook.getWorksheet('5 Occupied Units');
  const vacantWs = workbook.getWorksheet('6 Vacant Units');
  const arrears = workbook.getWorksheet('8 Arrears');
  const history = workbook.getWorksheet('Payment History');

  const totalsRow = findRow(main, (row) => String(row.getCell(1).value || '').trim() === 'TOTALS'
    && Number.isFinite(resultOf(row.getCell(2))), 7);
  const lastDataRow = totalsRow ? totalsRow - 1 : 6;
  add('main_data_row_count', !!totalsRow && lastDataRow - 6 === units.length,
    `${Math.max(0, lastDataRow - 6)} rows vs ${units.length} unit records`);
  add('main_unit_sequence', !!totalsRow && units.every((u, i) => String(main.getRow(7 + i).getCell(1).value || '').trim() === String(u.unit_number || '').trim()),
    'Excel row order is identical to the report data order');
  add('main_rent_due_formulas', !!totalsRow && units.every((u, i) => {
    const n = 7 + i;
    return formulaOf(main.getRow(n).getCell(7)) === `SUM(B${n}:F${n})`;
  }), 'Rent Due stays a live SUM formula on every row');
  add('main_rent_paid_formulas', !!totalsRow && units.every((u, i) => {
    const n = 7 + i;
    const formula = formulaOf(main.getRow(n).getCell(8));
    return formula.includes(`SUMIFS('Payment History'!$Q:$Q,'Payment History'!$A:$A,$A${n})`);
  }), 'Rent Paid stays a live SUMIFS/HYPERLINK amount on every row');
  add('main_balance_formulas', !!totalsRow && units.every((u, i) => {
    const n = 7 + i;
    return formulaOf(main.getRow(n).getCell(12)) === `G${n}-VALUE(H${n})`;
  }), 'Balance stays a live formula on every row');
  add('main_cached_amounts', !!totalsRow && units.every((u, i) => {
    const row = main.getRow(7 + i);
    return close(resultOf(row.getCell(7)), u.rent_due)
      && close(resultOf(row.getCell(8)), u.rent_paid)
      && close(resultOf(row.getCell(12)), u.balance);
  }), 'cached results equal the report data for every row');

  if (totalsRow) {
    const expectedTotals = [
      ['B', 'water'], ['C', 'garbage'], ['D', 'penalty'], ['E', 'monthly_rent'],
      ['F', 'balance_bf'], ['G', 'rent_due'], ['L', 'balance'], ['Q', 'deposit'],
    ];
    add('totals_formulas_dynamic', expectedTotals.every(([col]) =>
      formulaOf(main.getRow(totalsRow).getCell(col === 'Q' ? 17 : col.charCodeAt(0) - 64)) === `SUM(${col}7:${col}${lastDataRow})`),
    'totals use the dynamic data range, not fixed stale figures');
    const totalValues = {
      water: summary.total_water_charges,
      garbage: summary.total_garbage_charges,
      penalty: summary.total_penalty_charges,
      monthly_rent: f.monthlyRent,
      balance_bf: f.balanceBf,
      rent_due: summary.total_rent_due,
      balance: f.outstandingRaw,
      deposit: f.deposit,
    };
    add('totals_cached_match_summary', expectedTotals.every(([col, key]) => {
      const cellNo = col === 'Q' ? 17 : col.charCodeAt(0) - 64;
      return close(resultOf(main.getRow(totalsRow).getCell(cellNo)), totalValues[key]);
    }), 'totals row cached results reconcile with the source records');
  } else {
    add('totals_formulas_dynamic', false, 'totals row missing');
    add('totals_cached_match_summary', false, 'totals row missing');
  }

  const bdHeader = findRow(main, (row) => String(row.getCell(1).value || '').trim() === 'Unit Number'
    && String(row.getCell(7).value || '').trim() === 'Applied to Rent Paid (KES)', totalsRow || 7);
  const bdTotal = bdHeader ? findRow(main, (row) => String(row.getCell(1).value || '').trim() === 'TOTAL', bdHeader + 1) : null;
  add('breakdown_section_present', !!bdHeader && !!bdTotal, 'individual-payment breakdown present');
  if (bdHeader && bdTotal) {
    let bdSum = 0;
    let bdDetailRows = 0;
    let complete = true;
    for (let n = bdHeader + 1; n < bdTotal; n++) {
      const row = main.getRow(n);
      if (!String(row.getCell(1).value || '').trim()) continue;
      bdDetailRows++;
      const applied = num(row.getCell(7).value);
      bdSum += applied;
      if (!String(row.getCell(3).value || '').trim() || !String(row.getCell(4).value || '').trim()) complete = false;
    }
    const effectiveTotal = num(summary.total_rent_paid ?? summary.total_rent_paid_cash);
    add('breakdown_total_matches', close(bdSum, effectiveTotal) && close(resultOf(main.getRow(bdTotal).getCell(7)), effectiveTotal),
      `breakdown ${bdSum} vs effective Rent Paid ${effectiveTotal}`);
    add('breakdown_details_complete', bdDetailRows > 0 && complete, `${bdDetailRows} individual payment line(s)`);
  } else {
    add('breakdown_total_matches', false, 'breakdown section missing');
    add('breakdown_details_complete', false, 'breakdown section missing');
  }

  const phTotal = findRow(history, (row) => String(row.getCell(1).value || '').trim() === 'TOTAL', 5);
  add('payment_history_sheets_present', !!history, 'Payment History worksheet preserved');
  if (history) {
    const phRows = countDataRows(history, 5, (row) => {
      const unit = String(row.getCell(1).value || '').trim();
      return !!unit && !unit.startsWith('No payments');
    });
    let qualifyingSum = 0;
    for (let n = 5; n <= history.rowCount; n++) qualifyingSum += num(history.getRow(n).getCell(17).value);
    add('payment_history_row_count', phRows === f.payments, `${phRows} rows vs ${f.payments} recorded payments`);
    const cashTotal = num(summary.total_rent_paid_cash ?? summary.total_rent_paid);
    const priorCreditCash = units.reduce((s, u) => s + num(u.prior_credit_cash ?? 0), 0);
    add('payment_history_qualifying_sum', close(qualifyingSum + priorCreditCash, cashTotal),
      `${qualifyingSum} payments + ${priorCreditCash} prior credit vs cash ${cashTotal}`);
  } else {
    add('payment_history_row_count', false, 'worksheet missing');
    add('payment_history_qualifying_sum', false, 'worksheet missing');
  }

  add('executive_summary_kpis', !!exec
    && close(kpiValue(exec, 'Total units (records)'), summary.total_units)
    && close(kpiValue(exec, 'Occupied units'), summary.occupied_units)
    && close(kpiValue(exec, 'Vacant units'), summary.vacant_units)
    && close(kpiValue(exec, 'Total monthly charges (Rent Due)'), summary.total_monthly_charges)
    && close(kpiValue(exec, 'Total rent collected'), summary.total_rent_paid)
    && close(kpiValue(exec, 'Outstanding tenant balances'), summary.total_outstanding),
  'Executive Summary uses the same report-derived figures');

  const perfTotals = findRow(perf, (row) => String(row.getCell(1).value || '').trim() === 'TOTALS', 6);
  add('rent_performance_totals', !!perfTotals
    && close(perf.getRow(perfTotals).getCell(4).value, f.rentsDue)
    && close(perf.getRow(perfTotals).getCell(5).value, summary.total_rent_paid)
    && close(perf.getRow(perfTotals).getCell(6).value, summary.total_outstanding),
  'Rent Performance follows the same due/paid/balance figures');

  const occupiedUnits = units.filter((u) => u.status !== 'VACANT' && u.status !== 'BOOKED');
  const vacantUnits = units.filter((u) => u.status === 'VACANT');
  const sheetUnits = (ws) => {
    const out = [];
    for (let n = 7; n <= (ws ? ws.rowCount : 6); n++) {
      const label = String((ws || { getRow: () => ({ getCell: () => null }) }).getRow(n).getCell(1).value || '').trim();
      if (!label || label.startsWith('No ') || label === 'TOTAL' || label === 'TOTALS') continue;
      out.push(label);
    }
    return out;
  };
  const occupiedLabels = sheetUnits(occupiedWs);
  const vacantLabels = sheetUnits(vacantWs);
  add('occupied_vacant_lists_sync',
    occupiedLabels.length === f.occupied && vacantLabels.length === f.vacant,
  'Occupied/Vacant lists come from the same ordered unit records');
  add('occupied_sheet_order', occupiedLabels.every((label, i) => label === String(occupiedUnits[i]?.unit_number || '').trim()),
    'Occupied Units follows the canonical unit sequence');
  add('vacant_sheet_order', vacantLabels.every((label, i) => label === String(vacantUnits[i]?.unit_number || '').trim()),
    'Vacant Units follows the canonical unit sequence');
  add('rent_performance_order', sheetUnits(perf).slice(0, occupiedUnits.length)
    .every((label, i) => label === String(occupiedUnits[i]?.unit_number || '').trim()),
  'Rent Performance follows the canonical unit sequence');

  const paymentLabels = [];
  for (const u of units) for (const p of (u.payments || [])) paymentLabels.push(String(u.unit_number || '').trim());
  add('payment_history_order', history
    && paymentLabels.every((label, i) => String(history.getRow(5 + i).getCell(1).value || '').trim() === label),
  'Payment History preserves the canonical unit order of every transaction');

  const arrearsTotalRow = findRow(arrears, (row) => String(row.getCell(6).value || '').trim() === 'TOTAL', 6);
  add('arrears_total_sync', !f.outstanding || (!!arrearsTotalRow && close(arrears.getRow(arrearsTotalRow).getCell(7).value, f.outstanding)),
  'Arrears total equals outstanding balances from the unit table');
  const arrearsLabels = sheetUnits(arrears);
  const expectedArrearsLabels = units.filter((u) => u.status !== 'VACANT' && u.status !== 'BOOKED' && Number(u.balance || 0) > 0).map((u) => String(u.unit_number || '').trim());
  add('arrears_sheet_order', arrearsLabels.length === expectedArrearsLabels.length
    && arrearsLabels.every((label, i) => label === expectedArrearsLabels[i]),
  'Arrears sheet follows the canonical unit sequence');

  const recon = workbook.getWorksheet('10 Reconciliation');
  const reconValue = (label) => kpiValue(recon, label);
  add('reconciliation_totals_sync', !!recon
    && close(reconValue('Qualifying rent collections'), summary.total_rent_paid)
    && close(reconValue('Outstanding tenant balances'), f.outstanding)
    && close(kpiValue(recon, 'Monthly charges billed (Rent Due total)'), summary.total_monthly_charges)
    && close(reconValue('NET AMOUNT PAYABLE TO LANDLORD'), kpiValue(exec, 'NET AMOUNT PAYABLE TO LANDLORD')),
  'Reconciliation is driven by the same report totals');

  if (issues.length) {
    const searchable = [exec, main].filter(Boolean).map((ws) => {
      let text = '';
      ws.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell({ includeEmpty: false }, (cell) => { text += ` ${cellText(cell)}`; });
      });
      return text;
    }).join(' ');
    add('sequence_flags_surfaced', issues.some((i) => searchable.includes(String(i.type || ''))),
      `${issues.length} verification flag(s) shown before export`);
  } else {
    add('sequence_flags_surfaced', true, 'no flags to surface');
  }

  const failures = checks.filter((c) => !c.ok).map((c) => c.name);
  return {
    ok: failures.length === 0,
    checks,
    failures,
    warnings: issues,
    sheet_names: sheetNames,
  };
}

module.exports = {
  REQUIRED_SHEETS,
  validateEnhancedReportSync,
};
