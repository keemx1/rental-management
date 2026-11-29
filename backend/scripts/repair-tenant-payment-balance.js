/**
 * Scoped repair for an approved payment whose saved allocation is correct but
 * whose tenant counters drifted afterwards (manual/rollover arrears edits can
 * resurrect money the receipt already settled).
 *
 * Example (dry run first):
 *   node backend/scripts/repair-tenant-payment-balance.js \
 *     --tenant=MA9 --receipt=GEHPM-RCT-202611-002695 --reference=UK22W02GOY
 *   node backend/scripts/repair-tenant-payment-balance.js \
 *     --tenant=MA9 --receipt=GEHPM-RCT-202611-002695 --reference=UK22W02GOY --apply
 *
 * --apply is refused unless all three filters are explicit. The payment row,
 * receipt number, M-Pesa reference, document row and PDF are NEVER rewritten.
 * No WhatsApp message is sent. Only the tenant's reconciled counters and the
 * audited-correction markers are restored so dashboards, payment history,
 * statements, invoices and rent reminders agree with the original receipt.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { pool, query } = require('../config/database');
const store = require('../storage/store');
const { extractPdfText } = require('../../tests/helpers/pdfText');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const arg = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const TENANT = arg('tenant');
const RECEIPT = arg('receipt');
const REFERENCE = arg('reference');
const num = (v) => Number(v || 0);
const round = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const fmt = (v) => round(v).toLocaleString('en-KE', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const parseBd = (raw) => {
  try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || {}); } catch (_) { return {}; }
};

function fail(message) {
  console.error('REFUSED: ' + message);
  process.exit(2);
}

async function buildPlan(options = {}) {
  const tenantCode = options.tenant || TENANT;
  const receipt = options.receipt || RECEIPT;
  const reference = options.reference || REFERENCE;
  if (!tenantCode || !receipt || !reference) {
    fail('both --tenant, --receipt and --reference are required (dry-run or apply)');
  }

  const matches = (await query(
    `SELECT id, tenant_code, receipt_number, mpesa_reference, amount::text AS amount, status,
            billing_period, payment_date, approved_at, payment_type, tenancy_id,
            allocation_breakdown
       FROM payments
      WHERE tenant_code = $1 AND receipt_number = $2 AND UPPER(mpesa_reference) = UPPER($3)
      ORDER BY id`, [tenantCode, receipt, reference]
  )).rows;
  if (matches.length !== 1) fail(`expected one payment for ${tenantCode}/${receipt}/${reference}, found ${matches.length}`);
  const p = matches[0];
  if (p.status !== 'Approved') fail(`payment ${p.id} is ${p.status}, not Approved`);
  if (Number(p.amount) !== 20000) fail(`payment ${p.id} amount is ${fmt(p.amount)}, not KES 20,000.00`);
  if (String(p.billing_period).slice(0, 7) !== '2026-11') fail(`payment ${p.id} billing period is ${p.billing_period}, not 2026-11`);
  if (p.tenancy_id !== null) fail(`payment ${p.id} is attached to a tenancy; scope must be reviewed manually`);

  const duplicates = (await query(
    `SELECT id, tenant_code, receipt_number, mpesa_reference, amount::text AS amount
       FROM payments
      WHERE id <> $1 AND (receipt_number = $2 OR UPPER(COALESCE(mpesa_reference, '')) = UPPER($3))
      ORDER BY id`, [p.id, receipt, reference]
  )).rows;
  if (duplicates.length) fail(`duplicate receipt/reference rows exist: ${JSON.stringify(duplicates)}`);

  const tenant = await store.getTenant(tenantCode);
  if (!tenant) fail(`tenant ${tenantCode} not found`);

  const bd = parseBd(p.allocation_breakdown);
  const settled = ['agreementSettled', 'depositSettled', 'arrearsSettled', 'penaltySettled',
    'maintenanceSettled', 'otherSettled', 'garbageFeeSettled', 'waterSettled', 'rentSettled',
    'overpayment'].reduce((s, k) => s + num(bd[k]), 0);
  if (Math.abs(round(settled) - round(p.amount)) > 0.01) {
    fail(`allocation sums to ${fmt(settled)} but the payment is ${fmt(p.amount)}`);
  }
  const arrearsSettled = round(num(bd.arrearsSettled));
  if (!(arrearsSettled > 0)) fail('saved allocation has no arrears component; use a different repair flow');
  if (round(num(bd.rentSettled)) !== 0) fail('saved allocation already settles current rent; this scoped repair is not applicable');

  const docRows = (await query(
    `SELECT id, doc_number, filename, payment_id, file_path
       FROM documents WHERE doc_number = $1 ORDER BY id`, [receipt]
  )).rows;
  if (docRows.length !== 1 || Number(docRows[0].payment_id) !== Number(p.id)) {
    fail(`expected one document row linked to payment ${p.id} for ${receipt}`);
  }
  const doc = docRows[0];
  const pdf = extractPdfText(doc.file_path).text;
  const requiredFragments = [
    'PAYMENT RECEIPT', receipt, reference, 'KES KES 20,000',
    'Arrears settledKES 20,000', 'REMAINING BALANCEKES KES 24,500',
    'GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS', 'Official Stamp:',
  ];
  const missing = requiredFragments.filter((f) => !pdf.includes(f));
  if (missing.length) fail(`original receipt PDF is not the audited 24,500 receipt: ${missing.join(' | ')}`);
  if (round(num(bd.remainingBalance)) !== 24500) fail('saved allocation does not match the audited remaining balance');

  const targetArrears = round(num(bd.arrearsBefore) - arrearsSettled);
  const targetRentPaid = round(num(bd.rentSettled));
  const penalties = round(await store.getOutstandingPenalties(tenantCode));
  const garbageShortfall = round(Math.max(0, num(tenant.garbage_fee_amount) - num(tenant.garbage_fee_paid)));
  const waterShortfall = round(Math.max(0, num(tenant.water_charge_amount) - num(tenant.water_charge_paid)));
  const targetBalance = round(targetArrears + Math.max(0, num(tenant.rent_amount) - targetRentPaid)
    + penalties + garbageShortfall + waterShortfall);
  if (targetBalance !== 24500) {
    fail(`rebuilt balance is ${fmt(targetBalance)}, not the audited KES 24,500.00`);
  }

  const beforeBalance = round(num(tenant.arrears) + Math.max(0, num(tenant.rent_amount) - num(tenant.rent_paid_this_month))
    + penalties + garbageShortfall + waterShortfall);

  let targetStatus = 'Active';
  if (targetArrears > 0) targetStatus = 'Overdue';
  else if (num(tenant.rent_amount) > 0 && targetRentPaid >= num(tenant.rent_amount)) targetStatus = 'Paid';
  else if (targetRentPaid > 0) targetStatus = 'Partially Paid';

  const auditRows = (await query(
    `SELECT id, action, created_at FROM audit_log
      WHERE action = 'reconciliation_correction'
        AND CASE WHEN details ~ '^\\s*[{[]' THEN details::jsonb->>'tenant_code' END = $1
      ORDER BY id`, [tenantCode]
  )).rows;

  return {
    mode: APPLY ? 'APPLY' : 'DRY-RUN',
    tenant_code: tenantCode,
    payment_id: Number(p.id),
    receipt_number: p.receipt_number,
    mpesa_reference: p.mpesa_reference,
    amount: round(p.amount),
    billing_period: p.billing_period,
    document: { id: Number(doc.id), doc_number: doc.doc_number, filename: doc.filename, payment_id: Number(doc.payment_id) },
    allocation: {
      arrears_before: round(num(bd.arrearsBefore)),
      arrears_settled: arrearsSettled,
      rent_settled: targetRentPaid,
      remaining_balance: round(num(bd.remainingBalance)),
    },
    before: {
      arrears: round(num(tenant.arrears)),
      rent_paid_this_month: round(num(tenant.rent_paid_this_month)),
      status: tenant.status,
      dashboard_balance: beforeBalance,
    },
    after: {
      arrears: targetArrears,
      rent_paid_this_month: targetRentPaid,
      status: targetStatus,
      dashboard_balance: targetBalance,
    },
    already_correct: beforeBalance === targetBalance
      && round(num(tenant.arrears)) === targetArrears
      && round(num(tenant.rent_paid_this_month)) === targetRentPaid
      && auditRows.length > 0,
    audited_correction_marker_present: auditRows.length > 0,
    penalties,
    garbage_shortfall: garbageShortfall,
    water_shortfall: waterShortfall,
  };
}

async function applyRepair(plan) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE tenants
          SET arrears = $2, rent_paid_this_month = $3, status = $4, updated_at = NOW()
        WHERE tenant_code = $1`,
      [plan.tenant_code, plan.after.arrears, plan.after.rent_paid_this_month, plan.after.status]
    );
    await client.query(
      `INSERT INTO audit_log (actor, action, entity_type, entity_id, details, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, NOW())`,
      ['repair-tenant-payment-balance', 'payment_balance_repaired', 'payment',
        String(plan.payment_id), JSON.stringify({
          tenant_code: plan.tenant_code,
          receipt_number: plan.receipt_number,
          mpesa_reference: plan.mpesa_reference,
          before: plan.before,
          after: plan.after,
        })]
    );
    // Statements and rent invoices follow signed management corrections via
    // this marker; without it the raw ledger reconstructs a different figure.
    await client.query(
      `INSERT INTO audit_log (actor, action, entity_type, entity_id, details, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, NOW())`,
      ['repair-tenant-payment-balance', 'reconciliation_correction', 'tenant',
        plan.tenant_code, JSON.stringify({
          tenant_code: plan.tenant_code,
          reason: 'Restore counters to the audited original receipt allocation; no payment or receipt changed.',
          source_payment_id: plan.payment_id,
          receipt_number: plan.receipt_number,
          mpesa_reference: plan.mpesa_reference,
          arrears: plan.after.arrears,
          rent_paid_this_month: plan.after.rent_paid_this_month,
          outstanding_balance: plan.after.dashboard_balance,
        })]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await store.reconcileTenant(plan.tenant_code);
}

async function verify(plan, messageCountBefore) {
  const tenant = await store.getTenant(plan.tenant_code);
  const balance = round(num(tenant.arrears)
    + Math.max(0, num(tenant.rent_amount) - num(tenant.rent_paid_this_month))
    + round(await store.getOutstandingPenalties(plan.tenant_code))
    + round(Math.max(0, num(tenant.garbage_fee_amount) - num(tenant.garbage_fee_paid)))
    + round(Math.max(0, num(tenant.water_charge_amount) - num(tenant.water_charge_paid))));
  const statement = await store.getTenantStatement(plan.tenant_code, plan.billing_period);
  const invoice = await store.getRentInvoiceData(plan.tenant_code, plan.billing_period);
  const messageCountAfter = Number((await query('SELECT COUNT(*)::int AS n FROM message_logs')).rows[0].n);
  return {
    dashboard_balance: balance,
    statement_outstanding: round(statement.summary.outstanding_balance),
    invoice_closing_balance: round(invoice.closing_balance),
    tenant: {
      arrears: round(num(tenant.arrears)),
      rent_paid_this_month: round(num(tenant.rent_paid_this_month)),
      status: tenant.status,
    },
    payment_unchanged: (await query(
      `SELECT id, receipt_number, mpesa_reference, amount::text AS amount, status
         FROM payments WHERE id = $1`, [plan.payment_id]
    )).rows[0],
    document_unchanged: (await query(
      `SELECT id, doc_number, filename, payment_id FROM documents WHERE doc_number = $1`,
      [plan.receipt_number]
    )).rows[0],
    messages_sent_during_repair: messageCountAfter - messageCountBefore,
  };
}

(async () => {
  const plan = await buildPlan();
  console.log(JSON.stringify(plan, null, 2));
  if (!APPLY) {
    console.log('\nDry run only. Re-run with --apply to write this exact scoped correction.');
    process.exit(0);
  }
  if (plan.already_correct) {
    console.log('\nNo change: tenant counters and audited-correction marker are already correct.');
    process.exit(0);
  }
  const messageCountBefore = Number((await query('SELECT COUNT(*)::int AS n FROM message_logs')).rows[0].n);
  await applyRepair(plan);
  const result = await verify(plan, messageCountBefore);
  if (result.dashboard_balance !== 24500 || result.statement_outstanding !== 24500
      || result.invoice_closing_balance !== 24500 || result.messages_sent_during_repair !== 0) {
    fail('post-repair verification failed: ' + JSON.stringify(result));
  }
  console.log('\n' + JSON.stringify({ status: 'REPAIRED', verification: result }, null, 2));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

module.exports = { buildPlan, applyRepair, verify };
