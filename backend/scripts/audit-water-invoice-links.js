/**
 * Read-only audit of legacy payments where flat water and metered water
 * invoices were mixed. Before 2026-11-29 the whole `waterSettled` amount was
 * linked to the invoice register, so the flat tenant charge silently cancelled
 * an unpaid metered balance. Later payments then saw no water owed and pushed
 * that money to rent.
 *
 *   node backend/scripts/audit-water-invoice-links.js
 *   node backend/scripts/audit-water-invoice-links.js --tenant=BH41
 *   node backend/scripts/audit-water-invoice-links.js --receipt=GEHPM-RCT-202611-005220
 *
 * Never writes. Scoped corrections live in repair-water-invoice-links.js.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { query } = require('../config/database');

const args = process.argv.slice(2);
const arg = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const TENANT = arg('tenant');
const RECEIPT = arg('receipt');

const num = (v) => Number(v || 0);
const finite = (v) => v !== undefined && v !== null && Number.isFinite(Number(v));
const parseBd = (raw) => {
  try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || {}); } catch (_) { return {}; }
};

async function linkedWaterForPayment(paymentId) {
  const r = await query(
    `SELECT COALESCE(SUM(l.amount), 0)::text AS total,
            COUNT(*)::int AS links
       FROM invoice_payment_links l
       JOIN invoice_register ir ON ir.id = l.invoice_id
      WHERE l.payment_id = $1 AND ir.invoice_type = 'water'`, [paymentId]);
  return { total: num(r.rows[0].total), links: r.rows[0].links };
}

// Original current-cycle metered amount, not the (possibly over-linked)
// register balance. The water_invoices row itself is never reduced by links,
// so it is the safe source for the amount the approval snapshot saw.
async function currentCycleMeteredOriginal(tenantCode, billingPeriod) {
  if (!tenantCode || !billingPeriod) return 0;
  const r = await query(
    `SELECT COALESCE(SUM(GREATEST(COALESCE(total_amount_payable, 0), COALESCE(total_amount, 0))), 0)::text AS total
       FROM water_invoices
      WHERE tenant_code = $1
        AND COALESCE(payment_month, to_char(due_date, 'YYYY-MM')) = $2
        AND COALESCE(rent_amount, 0) = 0
        AND COALESCE(garbage_fee, 0) = 0
        AND COALESCE(rent_arrears, 0) = 0
        AND COALESCE(garbage_arrears, 0) = 0
        AND COALESCE(other_arrears, 0) = 0`,
    [tenantCode, String(billingPeriod).slice(0, 7)]
  );
  return num(r.rows[0].total);
}

async function candidates(options = {}) {
  const tenant = options.tenant || TENANT;
  const receipt = options.receipt || RECEIPT;
  const payments = (await query(
    `SELECT id, tenant_code, receipt_number, amount::text AS amount, billing_period,
            approved_at, allocation_breakdown
       FROM payments
      WHERE status = 'Approved' AND allocation_breakdown IS NOT NULL
      ORDER BY tenant_code, id`
  )).rows;
  const found = [];
  for (const p of payments) {
    if (tenant && p.tenant_code !== tenant) continue;
    if (receipt && p.receipt_number !== receipt) continue;
    const bd = parseBd(p.allocation_breakdown);
    const water = num(bd.waterSettled);
    if (water <= 0) continue;
    // New snapshots already carry the exact audited split.
    if (finite(bd.waterInvoiceSettled)) continue;

    const meteredOriginal = await currentCycleMeteredOriginal(p.tenant_code, p.billing_period);
    const flatBefore = finite(bd.waterFlatBefore)
      ? num(bd.waterFlatBefore)
      : Math.max(0, num(bd.waterChargeBefore) - meteredOriginal);
    const expectedInvoice = Math.max(0, water - Math.min(flatBefore, water));
    const linked = await linkedWaterForPayment(p.id);
    const overLinked = Math.round((linked.total - expectedInvoice) * 100) / 100;
    if (overLinked <= 0.01) continue;
    found.push({
      payment_id: p.id,
      tenant_code: p.tenant_code,
      receipt_number: p.receipt_number,
      billing_period: p.billing_period,
      amount: num(p.amount),
      water_settled: water,
      flat_before: flatBefore,
      metered_original: meteredOriginal,
      expected_invoice_water: expectedInvoice,
      linked_water: linked.total,
      over_linked: overLinked,
      links: linked.links,
      allocation: bd,
    });
  }
  return found;
}

if (require.main === module) {
  (async () => {
    const found = await candidates();
    console.log(JSON.stringify({
      mode: 'READ-ONLY AUDIT',
      candidates: found.map(({ allocation, ...rest }) => rest),
    }, null, 2));
    console.log(`\n${found.length} legacy payment(s) with over-linked flat water.`);
    console.log('No writes. Use repair-water-invoice-links.js with explicit --tenant/--receipt for a scoped correction.');
    process.exit(0);
  })().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = {
  num, finite, parseBd, linkedWaterForPayment, currentCycleMeteredOriginal, candidates,
};
