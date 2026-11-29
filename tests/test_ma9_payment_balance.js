/**
 * Regression - MA9 / BRIAN  KIPLAGAT audited payment balance (29 Nov 2026).
 *
 * Payment 4220 (UK22W02GOY / GEHPM-RCT-202611-002695) is the ONLY source of
 * the KES 20,000 deduction. Its saved allocation is authoritative:
 *   arrears before KES 36,000 + November rent KES 8,500 = KES 44,500
 *   arrears settled KES 20,000 -> arrears KES 16,000 + rent KES 8,500
 *   outstanding KES 24,500.
 *
 * This suite is READ-ONLY. The broadcast check is dry_run:true and creates no
 * message logs; no payment, receipt or document is regenerated.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const store = require('../backend/storage/store');
const { query } = require('../backend/config/database');
const { extractPdfText } = require('./helpers/pdfText');

const TENANT = 'MA9';
const RECEIPT = 'GEHPM-RCT-202611-002695';
const REFERENCE = 'UK22W02GOY';
const PAYMENT_ID = 4220;
const BASE = 'http://127.0.0.1:3003/api';

let pass = 0;
let fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else {
    fail++;
    failures.push(label);
    console.log('FAIL ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  }
};
const num = (v) => Number(v || 0);
const round = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;

async function makeToken() {
  const u = (await query(
    `SELECT id, username, role FROM users WHERE is_active IS DISTINCT FROM false
      ORDER BY (role = 'admin') DESC, id LIMIT 1`
  )).rows[0];
  return jwt.sign({ sub: u.id, username: u.username, role: u.role }, process.env.JWT_SECRET, { expiresIn: '10m' });
}

(async () => {
  const messageCountBefore = Number((await query('SELECT COUNT(*)::int AS n FROM message_logs')).rows[0].n);
  const paymentCountBefore = Number((await query('SELECT COUNT(*)::int AS n FROM payments')).rows[0].n);
  const documentCountBefore = Number((await query('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n);

  // 1. Original payment identity — never rewritten, never duplicated.
  const p = (await query(
    `SELECT id, tenant_code, receipt_number, mpesa_reference, amount::text AS amount, status,
            billing_period, payment_type, sync_status, allocation_breakdown
       FROM payments WHERE id = $1`, [PAYMENT_ID]
  )).rows[0];
  check(!!p && p.tenant_code === TENANT && p.receipt_number === RECEIPT
    && String(p.mpesa_reference).toUpperCase() === REFERENCE
    && round(p.amount) === 20000 && p.status === 'Approved'
    && String(p.billing_period).slice(0, 7) === '2026-11'
    && p.payment_type === 'rent' && p.sync_status === 'synced',
  '1. payment 4220 keeps its exact reference, receipt, amount, period and Approved/synced status', p);

  const duplicates = (await query(
    `SELECT id, receipt_number, mpesa_reference, status
       FROM payments
      WHERE id <> $1 AND (receipt_number = $2 OR UPPER(COALESCE(mpesa_reference, '')) = $3)
      ORDER BY id`, [PAYMENT_ID, RECEIPT, REFERENCE]
  )).rows;
  check(duplicates.length === 0, '2. no second active row reuses the receipt or M-Pesa reference', duplicates);

  // 2. Saved allocation is the arithmetic proof: 44,500 - 20,000 = 24,500.
  const bd = typeof p?.allocation_breakdown === 'string'
    ? JSON.parse(p.allocation_breakdown) : (p?.allocation_breakdown || {});
  check(round(bd.arrearsBefore) === 36000 && round(bd.arrearsSettled) === 20000
    && round(bd.rentSettled) === 0 && round(bd.remainingArrears) === 16000
    && round(bd.remainingRent) === 8500 && round(bd.remainingBalance) === 24500,
  '3. saved allocation deducts KES 20,000 from KES 44,500 and leaves KES 24,500', bd);

  // 3. Original PDF is untouched and still reports the audited balance.
  const docRows = (await query(
    `SELECT id, doc_number, filename, payment_id, file_path
       FROM documents WHERE doc_number = $1 ORDER BY id`, [RECEIPT]
  )).rows;
  check(docRows.length === 1 && round(docRows[0].payment_id) === PAYMENT_ID
    && docRows[0].filename === 'GEHPM-RCT-202611-002695_BRIAN-KIPLAGAT_MA9.pdf',
  '4. exactly one receipt document remains linked to payment 4220', docRows);
  const pdf = extractPdfText(docRows[0].file_path).text;
  check(['PAYMENT RECEIPT', RECEIPT, REFERENCE, 'Arrears settledKES 20,000',
    'REMAINING BALANCEKES KES 24,500', 'GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS',
    'Official Stamp:'].every((f) => pdf.includes(f)),
  '5. original receipt PDF still shows the 20,000 arrears settlement and 24,500 balance', pdf.slice(0, 500));

  // 4. Tenant counters and dashboard balance.
  const tenant = await store.getTenant(TENANT);
  check(!!tenant && tenant.name === 'BRIAN  KIPLAGAT' && tenant.property_name === 'MARIANA HOUSE'
    && round(tenant.arrears) === 16000 && round(tenant.rent_paid_this_month) === 0
    && tenant.status === 'Overdue',
  '6. tenant counters are arrears 16,000 + unpaid rent 8,500 (Overdue)', tenant && {
    name: tenant.name, property: tenant.property_name, arrears: tenant.arrears,
    rent_paid: tenant.rent_paid_this_month, status: tenant.status,
  });

  const penalties = round(await store.getOutstandingPenalties(TENANT));
  const garbage = round(Math.max(0, num(tenant.garbage_fee_amount) - num(tenant.garbage_fee_paid)));
  const water = round(Math.max(0, num(tenant.water_charge_amount) - num(tenant.water_charge_paid)));
  const dashboardBalance = round(num(tenant.arrears)
    + Math.max(0, num(tenant.rent_amount) - num(tenant.rent_paid_this_month))
    + penalties + garbage + water);
  check(dashboardBalance === 24500, '7. dashboard balance is KES 24,500', { dashboardBalance, penalties, garbage, water });

  // 5. Statements and invoice agree.
  const statement = await store.getTenantStatement(TENANT, '2026-11');
  check(round(statement.summary.outstanding_balance) === 24500
    && round(statement.summary.opening_balance) === 16000
    && round(statement.summary.payments_all_time) === 20000,
  '8. November statement closes at KES 24,500 and still knows the KES 20,000 receipt', statement.summary);
  check((statement.payments || []).some((x) => round(x.id) === PAYMENT_ID
    && x.receipt_number === RECEIPT && round(x.amount) === 20000),
  '9. statement payment history shows the original receipt once', statement.payments);

  const invoice = await store.getRentInvoiceData(TENANT, '2026-11');
  // house.payment_instructions is a configured template that intentionally
  // keeps {{TENANT_CODE}} for runtime substitution; every rendered data field
  // must be resolved.
  const renderedInvoice = {
    ...invoice,
    house: { ...invoice.house, payment_instructions: '' },
  };
  check(round(invoice.opening_balance) === 16000 && round(invoice.closing_balance) === 24500
    && !JSON.stringify(renderedInvoice).includes('{{'),
  '10. rent invoice agrees with the statement and has no unresolved data placeholders', invoice);

  // 6. Audit trail records the scoped correction and the marker used by statements.
  const audits = (await query(
    `SELECT action, details::text AS details FROM audit_log
      WHERE entity_id IN ($1, $2) AND action IN ('payment_balance_repaired', 'reconciliation_correction')
      ORDER BY id`, [String(PAYMENT_ID), TENANT]
  )).rows.map((a) => ({ ...a, data: JSON.parse(a.details || '{}') }));
  check(audits.some((a) => a.action === 'payment_balance_repaired'
    && a.data.receipt_number === RECEIPT && a.data.mpesa_reference === REFERENCE)
    && audits.some((a) => a.action === 'reconciliation_correction'
      && a.data.tenant_code === TENANT),
  '11. audit trail carries the scoped repair and the signed-counter marker', audits);

  // 7. Live surfaces: tenant profile and rent-reminder preview (dry run only).
  const token = await makeToken();
  const headers = { Authorization: `Bearer ${token}` };
  const profileRes = await fetch(`${BASE}/tenants/${TENANT}/profile`, { headers });
  const profile = await profileRes.json();
  check(profileRes.status === 200 && round(profile.summary?.balance) === 24500
    && round(profile.summary?.arrears) === 16000 && round(profile.summary?.total_paid) === 20000
    && profile.summary?.counters_authoritative === true,
  '12. tenant profile API reports KES 24,500 with the single KES 20,000 payment', profile.summary);

  const reminderRes = await fetch(`${BASE}/broadcasts/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      target_type: 'tenant', tenant_id: TENANT, template_id: null,
      message_body: 'Balance KES {{outstanding_balance}} (arrears {{arrears}}, rent {{current_rent}}, paid {{payments_received}}).',
      channel: 'sms', dry_run: true,
    }),
  });
  const reminder = await reminderRes.json();
  const r = reminder.recipients?.[0];
  check(reminderRes.status === 200 && reminder.preview === true
    && round(r?.outstanding_balance) === 24500 && round(r?.arrears) === 16000
    && round(r?.current_rent) === 8500 && String(r?.sample_message).includes('24,500'),
  '13. rent-reminder DRY RUN previews KES 24,500 (16,000 arrears + 8,500 rent)',
  { status: reminderRes.status, body: reminder });

  // 8. Nothing was created or sent by this verification.
  const countsAfter = {
    messages: Number((await query('SELECT COUNT(*)::int AS n FROM message_logs')).rows[0].n),
    payments: Number((await query('SELECT COUNT(*)::int AS n FROM payments')).rows[0].n),
    documents: Number((await query('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n),
  };
  check(countsAfter.messages === messageCountBefore
    && countsAfter.payments === paymentCountBefore
    && countsAfter.documents === documentCountBefore,
  '14. verification created no payment, receipt or message log', {
    before: { messages: messageCountBefore, payments: paymentCountBefore, documents: documentCountBefore },
    after: countsAfter,
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log('Failed: ' + failures.join(' | ')); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
