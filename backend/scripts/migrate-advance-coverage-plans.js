/**
 * Backfill the audited slot-level advance plan on legacy overpayment receipts.
 *
 * New approvals and manual resolutions save `advance_allocation` on the payment
 * itself. Older rows predate that field, so their PDFs fall back to generic
 * wording. This migration reconstructs ONLY from data already present on the
 * original payment + its recorded resolution audit; it never changes a tenant
 * balance, advances marker, receipt number, payment amount or message log.
 *
 * Dry run by default. Pass --apply to write payment snapshots.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { query } = require('../config/database');
const store = require('../storage/store');

const apply = process.argv.includes('--apply');
const argValue = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const onlyTenant = argValue('tenant');
const onlyReceipt = argValue('receipt');
const onlyPayment = argValue('payment');

function parseJson(v, fallback = null) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (_) { return fallback; }
}

function nextMonthKey(key) {
  const m = String(key || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]), 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function startMonthFor(payment) {
  const billing = String(payment.billing_period || '').slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(billing)) return nextMonthKey(billing);
  const paid = String(payment.payment_date || '').slice(0, 7);
  return /^\d{4}-\d{2}$/.test(paid) ? nextMonthKey(paid) : null;
}

async function main() {
  const rows = (await query(
    `SELECT p.id, p.tenant_code, p.receipt_number, p.amount, p.overpayment_amount,
            p.billing_period, p.payment_date::text AS payment_date,
            p.allocation_breakdown
       FROM payments p
      WHERE p.status = 'Approved'
        AND p.tenancy_id IS NULL
        AND COALESCE(p.overpayment_amount, 0) > 0
        AND COALESCE(p.allocation_breakdown->'advance_allocation', 'null'::jsonb) = 'null'::jsonb
      ORDER BY p.id`
  )).rows;

  let eligible = 0;
  let written = 0;
  const skipped = [];

  for (const payment of rows) {
    if (onlyTenant && payment.tenant_code !== onlyTenant) continue;
    if (onlyReceipt && payment.receipt_number !== onlyReceipt) continue;
    if (onlyPayment && String(payment.id) !== String(onlyPayment)) continue;
    const bd = parseJson(payment.allocation_breakdown, {}) || {};
    const audits = (await query(
      `SELECT details FROM audit_log
        WHERE action = 'overpayment_resolved'
          AND entity_type = 'tenant'
          AND entity_id = $1
          AND details::text LIKE '%' || $2 || '%'`,
      [payment.tenant_code, String(payment.id)]
    )).rows.map((r) => parseJson(r.details, {}) || {});
    const resolution = audits.find((d) => String(d.payment_id) === String(payment.id)
      && d.choice === 'advance_rent');
    if (!resolution) continue;

    const tenant = await store.getTenant(payment.tenant_code);
    if (!tenant) { skipped.push({ id: payment.id, reason: 'tenant missing' }); continue; }

    const amount = Math.max(
      Number(bd.originalOverpayment || 0),
      Number(bd.overpayment || 0),
      Number(payment.overpayment_amount || 0)
    );
    if (!(amount > 0)) { skipped.push({ id: payment.id, reason: 'zero amount' }); continue; }

    const months = Array.isArray(resolution.months)
      ? resolution.months.map((m) => String(m).slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)).sort()
      : [];
    const start = months[0] || startMonthFor(payment);
    if (!start) { skipped.push({ id: payment.id, reason: 'no start month' }); continue; }

    const plan = store.buildAdvanceCoveragePlan(
      amount, tenant, start, months.length ? months : null,
      { consumePartial: true, rentAmount: Number(bd.rentAmount || tenant.rent_amount || 0) }
    );
    if (!plan.plan.length) { skipped.push({ id: payment.id, reason: 'empty plan' }); continue; }

    eligible++;
    console.log(`${apply ? 'APPLY' : 'DRY '} payment ${payment.id} ${payment.receipt_number || ''} `
      + `${payment.tenant_code}: KES ${amount} → ${plan.plan.map((e) => `${e.month_key} ${e.coverage_status} KES ${e.amount}`).join(', ')}`);

    if (!apply) continue;
    const nextBd = {
      ...bd,
      advance_allocation: plan.plan,
      advance_allocation_total: plan.allocated_amount,
      advance_allocation_amount: plan.consumed,
    };
    await query(
      `UPDATE payments SET allocation_breakdown = $2::jsonb WHERE id = $1`,
      [payment.id, JSON.stringify(nextBd)]
    );
    written++;
  }

  console.log(`\n${apply ? 'APPLIED' : 'DRY RUN'}: ${eligible} eligible, ${written} written, ${skipped.length} skipped`);
  if (skipped.length) console.log(JSON.stringify(skipped.slice(0, 20), null, 2));
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
