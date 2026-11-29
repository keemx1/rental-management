/**
 * Scoped, dry-run-first repair for the flat-water/metered-water link defect.
 *
 * The old approval code linked the WHOLE water allocation to the metered water
 * register. The flat tenant charge therefore cancelled an unpaid invoice, and
 * later receipts in the same billing cycle saw zero water owed and sent that
 * money to rent. This script rebuilds the affected chain from the ORIGINAL
 * payment rows and saved allocation snapshots, corrects only the invoice links
 * and allocations for that chain, and regenerates only the PDFs whose rendered
 * allocation actually changed.
 *
 *   node backend/scripts/repair-water-invoice-links.js --tenant=BH41 --receipt=GEHPM-RCT-202611-005220
 *   node backend/scripts/repair-water-invoice-links.js --tenant=BH41 --receipt=GEHPM-RCT-202611-005220 --apply
 *
 * --apply is refused unless BOTH filters are explicit. No WhatsApp messages
 * are sent and no payment rows are created or deleted.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { pool, query } = require('../config/database');
const store = require('../storage/store');
const docs = require('../services/documentStore');
const audit = require('./audit-water-invoice-links');
const { extractPdfText } = require('../../tests/helpers/pdfText');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const arg = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const TENANT = arg('tenant');
const RECEIPT = arg('receipt');
const num = (v) => Number(v || 0);
const round = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const finite = (v) => v !== undefined && v !== null && Number.isFinite(Number(v));
const fmt = (v) => round(v).toLocaleString('en-KE', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const moneyText = (v) => Number(v || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 });

// Fields that actually appear in a normal receipt's allocation block. Used to
// avoid regenerating an unchanged PDF merely because audit metadata was added.
const RECEIPT_FIELDS = [
  'agreementSettled', 'depositSettled', 'arrearsSettled', 'penaltySettled',
  'maintenanceSettled', 'otherSettled', 'garbageFeeSettled', 'waterSettled',
  'rentSettled', 'remainingBalance', 'overpayment',
];
const receiptSignature = (bd) => JSON.stringify(RECEIPT_FIELDS.map((k) => round(num(bd?.[k]))));

function fail(message) {
  console.error('REFUSED: ' + message);
  process.exit(2);
}

// Recompute one subsequent allocation from the PREVIOUS CORRECTED snapshot.
// This mirrors the approval chain (agreement → arrears → penalties →
// maintenance → garbage → other → water → current rent → deposit) using only
// the carried-forward amounts actually stored on the prior payment.
function replayAllocation(before, amount, original) {
  const carried = (key) => Math.max(0, num(before?.[key]));
  let remaining = round(amount);

  const agreement = Math.min(carried('remainingAgreement'), remaining);
  remaining = round(remaining - agreement);
  const arrears = Math.min(carried('remainingArrears'), remaining);
  remaining = round(remaining - arrears);
  const penalties = Math.min(carried('remainingPenalties'), remaining);
  remaining = round(remaining - penalties);
  const maintenance = Math.min(carried('remainingMaintenance'), remaining);
  remaining = round(remaining - maintenance);
  const garbage = Math.min(carried('remainingGarbage'), remaining);
  remaining = round(remaining - garbage);
  const other = Math.min(carried('remainingOther'), remaining);
  remaining = round(remaining - other);

  const waterBefore = carried('remainingWater');
  const flatBefore = finite(before?.waterFlatBefore)
    ? Math.max(0, round(num(before.waterFlatBefore) - num(before.flatWaterSettled)))
    : 0;
  const meteredBefore = finite(before?.currentMonthWaterOwed)
    ? Math.max(0, round(num(before.currentMonthWaterOwed)))
    : Math.max(0, round(waterBefore - flatBefore));
  const water = Math.min(waterBefore, remaining);
  remaining = round(remaining - water);
  const flat = Math.min(flatBefore, water);
  const invoice = round(water - flat);
  const metered = Math.min(meteredBefore, invoice);

  const rentBefore = carried('remainingRent');
  const rent = Math.min(rentBefore, remaining);
  remaining = round(remaining - rent);
  const deposit = Math.min(carried('remainingDeposit'), remaining);
  remaining = round(remaining - deposit);
  const overpayment = round(remaining);

  const next = {
    ...(original || {}),
    paymentType: original?.paymentType || before?.paymentType || 'rent',
    depositShortfallBefore: round(carried('remainingDeposit')),
    arrearsBefore: round(carried('remainingArrears')),
    garbageFeeBefore: round(carried('remainingGarbage')),
    waterChargeBefore: round(flatBefore + metered),
    agreementBefore: round(carried('remainingAgreement')),
    rentDue: round(carried('remainingRent')),
    rentAmount: finite(original?.rentAmount) ? round(num(original.rentAmount)) : round(num(before?.rentAmount)),
    rentPaidBefore: round(num(before?.rentPaidBefore || 0) + num(before?.rentSettled || 0)),
    penaltiesBefore: round(carried('remainingPenalties') + carried('remainingMaintenance') + carried('remainingOther')),
    penaltyBefore: round(carried('remainingPenalties')),
    maintenanceBefore: round(carried('remainingMaintenance')),
    otherBefore: round(carried('remainingOther')),

    agreementSettled: round(agreement),
    depositSettled: round(deposit),
    arrearsSettled: round(arrears),
    penaltySettled: round(penalties),
    maintenanceSettled: round(maintenance),
    otherSettled: round(other),
    garbageFeeSettled: round(garbage),
    waterSettled: round(water),
    waterFlatBefore: round(flatBefore),
    flatWaterSettled: round(flat),
    waterInvoiceSettled: round(invoice),
    currentMonthWaterOwed: round(metered),
    rentSettled: round(rent),

    remainingAgreement: round(carried('remainingAgreement') - agreement),
    remainingDeposit: round(carried('remainingDeposit') - deposit),
    remainingArrears: round(carried('remainingArrears') - arrears),
    remainingPenalties: round(carried('remainingPenalties') - penalties),
    remainingMaintenance: round(carried('remainingMaintenance') - maintenance),
    remainingOther: round(carried('remainingOther') - other),
    remainingGarbage: round(carried('remainingGarbage') - garbage),
    remainingWater: round(waterBefore - water),
    remainingRent: round(rentBefore - rent),
    overpayment,
    onboardingTotal: round(carried('remainingDeposit') + carried('remainingRent') + carried('remainingGarbage') + flatBefore),
    firstPayment: original?.firstPayment ?? before?.firstPayment ?? false,
  };
  next.remainingBalance = round([
    next.remainingAgreement, next.remainingDeposit, next.remainingArrears,
    next.remainingPenalties, next.remainingMaintenance, next.remainingOther,
    next.remainingGarbage, next.remainingWater, next.remainingRent,
  ].reduce((s, v) => s + num(v), 0));
  return next;
}

function validateAllocation(bd, amount, label) {
  const settled = [
    'agreementSettled', 'depositSettled', 'arrearsSettled', 'penaltySettled',
    'maintenanceSettled', 'otherSettled', 'garbageFeeSettled', 'waterSettled',
    'rentSettled', 'overpayment',
  ].reduce((s, k) => s + num(bd?.[k]), 0);
  if (Math.abs(round(settled) - round(amount)) > 0.01) {
    fail(`${label}: allocation sums to ${fmt(settled)} but the original payment is ${fmt(amount)}`);
  }
  if (Math.abs(round(num(bd.flatWaterSettled) + num(bd.waterInvoiceSettled)) - round(num(bd.waterSettled))) > 0.01) {
    fail(`${label}: water split does not reconcile to waterSettled`);
  }
}

(async () => {
  if (!TENANT || !RECEIPT) fail('both --tenant and --receipt are required (dry-run or apply)');
  const found = await audit.candidates({ tenant: TENANT, receipt: RECEIPT });
  if (!found.length) {
    console.log(JSON.stringify({
      status: 'NO_CHANGE',
      message: 'No over-linked legacy water payment matches those exact filters.',
    }, null, 2));
    process.exit(0);
  }
  if (found.length !== 1) fail(`expected one candidate, found ${found.length}`);
  const target = found[0];

  const periodRows = (await query(
    `SELECT id, receipt_number, amount::text AS amount, payment_type, billing_period,
            approved_at, allocation_breakdown
       FROM payments
      WHERE tenant_code = $1 AND status = 'Approved' AND tenancy_id IS NULL
        AND billing_period = $2 AND id >= $3
      ORDER BY approved_at ASC, id ASC`,
    [TENANT, target.billing_period, target.payment_id]
  )).rows;
  if (!periodRows.length || Number(periodRows[0].id) !== target.payment_id) {
    fail('target payment is not the first approved payment in its billing-period chain');
  }
  if (periodRows.some((p) => finite(audit.parseBd(p.allocation_breakdown).overpayment)
      && num(audit.parseBd(p.allocation_breakdown).overpayment) > 0)) {
    fail('a chain payment carries an overpayment; advance-rent handling needs a separate scoped review');
  }
  if (periodRows.some((p) => Array.isArray(audit.parseBd(p.allocation_breakdown).advance_allocation))) {
    fail('a chain payment carries an advance plan; refuse to rewrite resolved history here');
  }

  const correctedTarget = audit.parseBd(target.allocation);
  correctedTarget.waterFlatBefore = round(target.flat_before);
  correctedTarget.flatWaterSettled = round(Math.min(target.flat_before, target.water_settled));
  correctedTarget.waterInvoiceSettled = round(target.expected_invoice_water);
  correctedTarget.currentMonthWaterOwed = round(target.metered_original);
  validateAllocation(correctedTarget, target.amount, `${target.receipt_number} (corrected)`);

  const chain = [{ row: periodRows[0], before: correctedTarget, after: correctedTarget, regenerate: false }];
  let previous = correctedTarget;
  for (const row of periodRows.slice(1)) {
    const before = audit.parseBd(row.allocation_breakdown);
    if (!Object.keys(before).length) fail(`payment ${row.id} has no allocation snapshot`);
    const after = replayAllocation(previous, num(row.amount), before);
    validateAllocation(after, num(row.amount), row.receipt_number || `payment ${row.id}`);
    chain.push({
      row,
      before,
      after,
      regenerate: receiptSignature(before) !== receiptSignature(after),
    });
    previous = after;
  }

  // Scoped register check: this repair only touches a single water-only
  // invoice in the affected billing period. Anything else needs human review.
  const invRes = await query(
    `SELECT w.id AS water_id, w.wtr_number, ir.id AS register_id,
            ir.amount::text AS amount, ir.amount_paid::text AS amount_paid,
            ir.balance_due::text AS balance_due
       FROM water_invoices w
       LEFT JOIN invoice_register ir
         ON ir.invoice_number = w.wtr_number AND ir.invoice_type = 'water'
      WHERE w.tenant_code = $1
        AND COALESCE(w.payment_month, to_char(w.due_date, 'YYYY-MM')) = $2
        AND COALESCE(w.rent_amount, 0) = 0 AND COALESCE(w.garbage_fee, 0) = 0
        AND COALESCE(w.rent_arrears, 0) = 0 AND COALESCE(w.garbage_arrears, 0) = 0
        AND COALESCE(w.other_arrears, 0) = 0
      ORDER BY w.id`,
    [TENANT, target.billing_period]
  );
  if (invRes.rows.length !== 1 || !invRes.rows[0].register_id) {
    fail(`expected one registered water invoice for ${TENANT}/${target.billing_period}, found ${invRes.rows.length}`);
  }
  const invoiceRow = invRes.rows[0];
  const affectedIds = chain.map((c) => Number(c.row.id));
  const stray = (await query(
    `SELECT l.id, l.payment_id, l.invoice_id, l.amount::text AS amount
       FROM invoice_payment_links l
       JOIN invoice_register ir ON ir.id = l.invoice_id
      WHERE ir.invoice_type = 'water' AND l.payment_id = ANY($1::int[])
        AND l.invoice_id <> $2`,
    [affectedIds, invoiceRow.register_id]
  )).rows;
  if (stray.length) fail('affected payments also link to another water invoice; inspect manually');

  const existingLinks = (await query(
    `SELECT id, payment_id, amount::text AS amount
       FROM invoice_payment_links
      WHERE invoice_id = $1 AND payment_id = ANY($2::int[])
      ORDER BY id`,
    [invoiceRow.register_id, affectedIds]
  )).rows;
  const currentByPayment = {};
  for (const l of existingLinks) currentByPayment[l.payment_id] = round(num(currentByPayment[l.payment_id]) + num(l.amount));
  const correctedByPayment = {};
  for (const c of chain) correctedByPayment[Number(c.row.id)] = round(num(c.after.waterInvoiceSettled));
  const linkDelta = affectedIds.reduce((s, id) => s + round(correctedByPayment[id] - (currentByPayment[id] || 0)), 0);
  const finalAmountPaid = round(num(invoiceRow.amount_paid) + linkDelta);
  if (finalAmountPaid < -0.005 || finalAmountPaid > round(num(invoiceRow.amount)) + 0.005) {
    fail(`corrected register payment ${fmt(finalAmountPaid)} is outside invoice amount ${fmt(invoiceRow.amount)}`);
  }
  const finalBalance = round(num(invoiceRow.amount) - finalAmountPaid);
  const lastLinkPayment = [...affectedIds].reverse().find((id) => num(correctedByPayment[id]) > 0) || null;

  const plan = {
    mode: APPLY ? 'APPLY' : 'DRY-RUN',
    tenant_code: TENANT,
    billing_period: target.billing_period,
    target_payment_id: target.payment_id,
    target_receipt: target.receipt_number,
    over_linked_water: fmt(target.over_linked),
    final_outstanding_balance: fmt(previous.remainingBalance),
    payments: chain.map((c) => ({
      payment_id: Number(c.row.id),
      receipt_number: c.row.receipt_number,
      original_amount: fmt(c.row.amount),
      water_before: fmt(c.before.waterSettled),
      water_after: fmt(c.after.waterSettled),
      rent_before: fmt(c.before.rentSettled),
      rent_after: fmt(c.after.rentSettled),
      remaining_before: fmt(c.before.remainingBalance),
      remaining_after: fmt(c.after.remainingBalance),
      invoice_link_before: fmt(currentByPayment[Number(c.row.id)] || 0),
      invoice_link_after: fmt(correctedByPayment[Number(c.row.id)] || 0),
      pdf_regeneration_required: c.regenerate,
    })),
    invoice_register: {
      invoice_number: invoiceRow.wtr_number,
      amount: fmt(invoiceRow.amount),
      amount_paid_before: fmt(invoiceRow.amount_paid),
      amount_paid_after: fmt(finalAmountPaid),
      balance_due_after: fmt(finalBalance),
      last_payment_id: lastLinkPayment,
    },
  };
  console.log(JSON.stringify(plan, null, 2));
  if (!APPLY) {
    console.log('\nDry run only. Re-run with --apply to write these exact scoped corrections.');
    process.exit(0);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, params) => client.query(sql, params);
    for (const c of chain) {
      await run(`UPDATE payments SET allocation_breakdown = $2 WHERE id = $1`,
        [c.row.id, JSON.stringify(c.after)]);
    }
    await run(`DELETE FROM invoice_payment_links WHERE invoice_id = $1 AND payment_id = ANY($2::int[])`,
      [invoiceRow.register_id, affectedIds]);
    for (const id of affectedIds) {
      const amt = num(correctedByPayment[id]);
      if (!(amt > 0)) continue;
      await run(
        `INSERT INTO invoice_payment_links (invoice_id, payment_id, amount) VALUES ($1, $2, $3)`,
        [invoiceRow.register_id, id, amt]
      );
    }
    await run(
      `UPDATE invoice_register
          SET amount_paid = $2, balance_due = $3, last_payment_id = $4, updated_at = NOW()
        WHERE id = $1`,
      [invoiceRow.register_id, finalAmountPaid, finalBalance, lastLinkPayment]
    );
    await run(
      `UPDATE water_invoices SET status = $2, updated_at = NOW() WHERE id = $1`,
      [invoiceRow.water_id, finalBalance <= 0.005 ? 'Paid' : 'Sent']
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  await store.reconcileTenant(TENANT);
  const freshTenant = await store.getTenant(TENANT);
  const generated = [];
  for (const c of chain.filter((x) => x.regenerate)) {
    const freshPayment = await store.findPaymentById(c.row.id);
    const freshBd = audit.parseBd(freshPayment?.allocation_breakdown);
    const doc = await docs.generateAndStoreReceipt(freshTenant, freshPayment, freshBd);
    if (!doc) fail(`PDF regeneration failed for ${c.row.receipt_number}`);
    const pdf = extractPdfText(doc.file_path).text;
    const expected = [
      ...(num(freshBd.waterSettled) > 0 ? ['Water charges settled', `KES ${moneyText(freshBd.waterSettled)}`] : []),
      ...(num(freshBd.rentSettled) > 0 ? ['Rent settled', `KES ${moneyText(freshBd.rentSettled)}`] : []),
      `KES ${moneyText(freshBd.remainingBalance)}`,
    ];
    if (!expected.every((fragment) => pdf.includes(fragment))) {
      fail(`${doc.doc_number} PDF does not show the corrected allocation: ${expected.join(' | ')}`);
    }
    generated.push({
      doc_number: doc.doc_number,
      filename: doc.filename,
      payment_id: Number(c.row.id),
      verified_fragments: expected,
    });
  }

  try {
    await store.logAudit({
      actor: 'repair-water-invoice-links',
      action: 'payment_allocation_repaired',
      entityType: 'payment',
      entityId: String(target.payment_id),
      details: {
        tenant_code: TENANT,
        receipt_number: target.receipt_number,
        over_linked_water: round(target.over_linked),
        corrected_payment_ids: affectedIds,
        regenerated_documents: generated.map((g) => g.doc_number),
      },
    });
  } catch (_) {}

  const remainingCandidates = await audit.candidates({ tenant: TENANT });
  const finalRows = (await query(
    `SELECT id, receipt_number, amount::text AS amount, allocation_breakdown
       FROM payments
      WHERE tenant_code = $1 AND billing_period = $2 AND status = 'Approved'
      ORDER BY id`,
    [TENANT, target.billing_period]
  )).rows;
  const timeline = finalRows.map((p) => {
    const bd = audit.parseBd(p.allocation_breakdown);
    return {
      payment_id: p.id,
      receipt_number: p.receipt_number,
      amount: fmt(p.amount),
      settled: round(['arrearsSettled', 'garbageFeeSettled', 'waterSettled', 'rentSettled', 'overpayment']
        .reduce((s, k) => s + num(bd[k]), 0)),
      remaining_balance: fmt(bd.remainingBalance),
      water_split: `${fmt(bd.flatWaterSettled)} flat + ${fmt(bd.waterInvoiceSettled)} metered`,
    };
  });

  console.log(JSON.stringify({
    status: 'REPAIRED',
    tenant_code: TENANT,
    reconciled_rent_paid_this_month: fmt(freshTenant.rent_paid_this_month),
    reconciled_water_charge_paid: fmt(freshTenant.water_charge_paid),
    reconciled_outstanding_balance: fmt(previous.remainingBalance),
    timeline,
    generated,
    remaining_audit_candidates: remainingCandidates.length,
  }, null, 2));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
