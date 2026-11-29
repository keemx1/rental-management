/**
 * Regression - allocation truth across every tenant/property (29 Nov 2026).
 *
 * Verifies that one authoritative monthly-obligation/charge-slot model drives
 * advance coverage, receipts, statements, invoices and dashboards:
 *  1. Rent, garbage and water are separate slots; surplus only carries forward
 *     after EVERY slot in a month is filled
 *  2. Property-specific charges are never replaced by a universal KES 200
 *  3. FULL months and exact PARTIAL days are worded explicitly
 *  4. A PDF receipt's amount_paid comes only from the current transaction, and
 *     the allocation block is omitted when that amount is unavailable
 *  5. The repaired C502 / GEHPM-RCT-202611-005211 receipt shows December KES
 *     25,200 = rent 25,000 + garbage 200, with no phantom January advance
 *  6. C502 WhatsApp next-due derivation agrees with the authoritative marker
 *
 * Read-only: no payments, documents or messages are created or sent.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const store = require('../backend/storage/store');
const docs = require('../backend/services/documentStore');
const { buildPaymentConfirmation, appendCreditConsolidation } = require('../backend/services/messages');
const { extractPdfText } = require('./helpers/pdfText');

let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
};
const strip = (html) => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
// GEHM_STAMP* markers are intentional PDF-time substitutions, not unresolved
// data placeholders. Everything else must be substituted before delivery.
const noDataPlaceholder = (html) => !html
  .replace(/\{\{GEHM_STAMP_LINE\}\}/g, '')
  .replace(/\{\{GEHM_STAMP\}\}/g, '')
  .includes('{{');
const parseBd = (v) => (typeof v === 'string' ? JSON.parse(v) : (v || {}));

(async () => {
  // ── 1. Slot order + carry-forward ────────────────────────────────────────
  const propertyA = {
    rent_amount: 25000, garbage_fee_amount: 200, garbage_fee_frequency: 'monthly',
    water_charge_amount: 500, rent_due_date: '2026-11-05',
  };
  const slots = store.monthlyChargeSlots(propertyA);
  check(slots.map((s) => s.key).join(',') === 'rent,garbage,water',
    '1. charge slots are rent → garbage → water (got ' + slots.map((s) => s.key).join(',') + ')', slots);
  check(store.monthlyBillingObligation(propertyA) === 25700,
    `1b. obligation is the CONFIGURED total (got ${store.monthlyBillingObligation(propertyA)})`, slots);

  const exactTwoMonths = store.buildAdvanceCoveragePlan(51400, propertyA, '2026-11');
  check(exactTwoMonths.plan.length === 2 && exactTwoMonths.plan.every((e) => e.full),
    '2. exact two months are FULL, nothing spills into a third', exactTwoMonths.plan);
  check(exactTwoMonths.balance === 0 && exactTwoMonths.allocated_amount === 51400,
    `2b. no surplus remains after every slot is filled (got balance ${exactTwoMonths.balance})`, exactTwoMonths);
  const slotLabels = exactTwoMonths.plan[0].slots.map((s) => `${s.key}:${s.allocated}`).join(',');
  check(slotLabels === 'rent:25000,garbage:200,water:500',
    '2c. each slot receives its own amount, not a rent-only lump (got ' + slotLabels + ')', exactTwoMonths.plan[0].slots);

  const carry = store.buildAdvanceCoveragePlan(60000, propertyA, '2026-11');
  const partial = carry.plan[2];
  check(carry.plan.slice(0, 2).every((e) => e.full) && partial && partial.status === 'PARTIAL',
    '3. surplus carries forward into an explicit PARTIAL month', carry.plan);
  check(partial && partial.days === 11 && partial.paid_up_to === '2027-01-11'
    && partial.display.includes('PARTIAL') && partial.display.includes('11/31 days')
    && partial.display.includes('paid up to 11 January 2027'),
  '3b. PARTIAL wording states exact days and paid-up-to date', partial && partial.display);

  // ── 2. Multi-property truth: no universal garbage amount ─────────────────
  const propertyB = {
    rent_amount: 9000, garbage_fee_amount: 0, garbage_fee_frequency: 'monthly',
    water_charge_amount: 360, rent_due_date: '2026-11-05',
  };
  check(store.monthlyBillingObligation(propertyB) === 9360,
    `4. a second property's obligation is 9,000 rent + 360 water, not +200 garbage (got ${store.monthlyBillingObligation(propertyB)})`);
  const oneTime = { ...propertyA, garbage_fee_frequency: 'one_time' };
  check(store.monthlyChargeSlots(oneTime).some((s) => s.key === 'garbage') === false,
    '4b. a one-time fee is never re-billed into a future month', store.monthlyChargeSlots(oneTime));

  // ── 3. Explicit operator selection cannot invent an extra month ──────────
  const c502Like = { ...propertyA, garbage_fee_amount: 200, water_charge_amount: 0 };
  const chosen = store.buildAdvanceCoveragePlan(25200, c502Like, '2026-12', ['2026-12']);
  check(chosen.plan.length === 1 && chosen.plan[0].month_key === '2026-12' && chosen.balance === 0,
    '5. a selected-month resolution funds exactly that month', chosen.plan);
  check(chosen.plan[0].breakdown === 'Rent KES 25,000 + Garbage fee KES 200',
    '5b. actual split is rent 25,000 + garbage 200', chosen.plan[0].breakdown);
  check(!chosen.plan.some((e) => e.month_key === '2027-01'),
    '5c. no phantom January advance is created', chosen.plan);

  // ── 4. Stored marker reconstruction ──────────────────────────────────────
  const fullMarker = { ...c502Like, advance_rent_until: '2026-12-01', advance_rent_balance: 0 };
  const fullCov = store.reconstructAdvanceCoverage(fullMarker);
  check(fullCov && fullCov.full_months === 2 && !fullCov.partial_month && fullCov.status === 'FULL',
    '6. day-01 marker reconstructs two FULL months with no partial', fullCov);
  const partialMarker = { ...c502Like, advance_rent_until: '2027-01-08', advance_rent_balance: 4000 };
  const partialCov = store.reconstructAdvanceCoverage(partialMarker);
  check(partialCov && partialCov.status === 'PARTIAL' && partialCov.partial_month === '2027-01'
    && partialCov.months.at(-1).display.includes('8/31 days'),
  '6b. later-day marker reconstructs exact PARTIAL days', partialCov);

  // ── 5. Current transaction amount only; omit when unavailable ────────────
  const receiptTenant = { name: 'QA TENANT', tenant_code: 'ZZQA', unit_label: 'ZZQA', property_name: 'QA House' };
  const withAmount = docs.buildReceiptHtml(receiptTenant,
    { amount: 25200, receipt_number: 'ZZQA-1', payment_date: '2026-11-25', billing_period: '2026-11' },
    { rentSettled: 25200, remainingBalance: 0 });
  const withAmountText = strip(withAmount);
  check(withAmountText.includes('AMOUNT PAID KES 25,200'),
    '7. amount_paid is the CURRENT payment amount', withAmountText.slice(0, 700));
  check(withAmountText.includes('Payment Allocation'),
    '7b. allocation block is present when the exact amount is known');
  check(!withAmount.includes('{{amount_paid}}') && noDataPlaceholder(withAmount),
    '7c. no unresolved template placeholder leaks into the receipt');

  const noAmount = docs.buildReceiptHtml(receiptTenant,
    { receipt_number: 'ZZQA-2', payment_date: '2026-11-26', billing_period: '2026-11' },
    { rentSettled: 25000, remainingBalance: 0 });
  const noAmountText = strip(noAmount);
  check(noAmountText.includes('AMOUNT PAID KES —'),
    '8. missing current amount is shown as an em dash, never a prior receipt', noAmountText.slice(0, 500));
  check(!noAmountText.includes('Payment Allocation'),
    '8b. Payment Allocation is OMITTED entirely when the exact amount is unavailable');
  check(noDataPlaceholder(noAmount), '8c. no unresolved placeholder in the omitted-allocation receipt');

  // ── 6. Repaired C502 receipt + acknowledgement (read-only) ────────────────
  const c502Payment = await store.findPaymentById(8635);
  if (!c502Payment || c502Payment.receipt_number !== 'GEHPM-RCT-202611-005211') {
    check(false, '9. C502 source payment 8635 is available', c502Payment && c502Payment.receipt_number);
  } else {
    const bd = parseBd(c502Payment.allocation_breakdown);
    const plan = Array.isArray(bd.advance_allocation) ? bd.advance_allocation : [];
    check(plan.length === 1 && plan[0].month_key === '2026-12' && Number(plan[0].amount) === 25200,
      '9. C502 saves one audited December slot plan on THIS payment', plan);
    check(plan[0]?.breakdown === 'Rent KES 25,000 + Garbage fee KES 200',
      '9b. C502 saved split is exactly 25,000 rent + 200 garbage', plan[0]?.breakdown);

    const doc = await store.findReceiptDocument(c502Payment.id);
    check(doc && doc.doc_number === 'GEHPM-RCT-202611-005211',
      '10. receipt number/filename/row are preserved in place', doc && { id: doc.id, doc_number: doc.doc_number });
    if (doc && doc.file_path) {
      const pdf = extractPdfText(doc.file_path);
      const text = pdf.text;
      const coverage = text.slice(text.indexOf('ADVANCE COVERAGE APPLIED'), text.indexOf('For:'));
      check(text.includes('December 2026 — FULLY PAID') && text.includes('Rent KES 25,000 + Garbage fee KES 200')
        && text.includes('KES 25,200'),
      '10b. C502 PDF shows December 25,200 = 25,000 rent + 200 garbage', coverage);
      check(!coverage.includes('January 2027') && !coverage.includes('January advance'),
        '10c. C502 advance coverage has no phantom January period', coverage);
      check(!text.includes('{{') && !text.includes('{{amount_paid}}'),
        '10d. no unresolved placeholder in the C502 PDF');
      check(text.includes('GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS') && text.includes('Official Stamp'),
        '10e. letterhead, watermark and official stamp remain intact', text.slice(0, 260));
    }

    const tenant = await store.getTenant('C502');
    const paidUp = await store.getRentPaidUpTo('C502');
    const cons = await store.getOverpaymentConsolidation('C502');
    check(paidUp && paidUp.paid_up_to === '2026-12-31' && paidUp.next_rent_due === '2027-01-05',
      '11. authoritative paid-up-to is 31 Dec with next due 5 Jan', paidUp && { paid: paidUp.paid_up_to, next: paidUp.next_rent_due });
    check(Number(cons.available_overpaid || 0) === 0,
      `11b. consumed overpayment is not reported as available credit (got ${cons.available_overpaid})`, cons);

    const base = buildPaymentConfirmation(tenant, c502Payment, bd, paidUp);
    const ack = appendCreditConsolidation(base, cons, c502Payment, bd, paidUp);
    check(ack.includes('Next rent due: 5th January 2027') && ack.includes('Rent Paid Up To: 31 December 2026'),
      '12. WhatsApp next due and paid-up-to now agree', ack);
    check(!ack.includes('Next rent due: 5th December 2026'),
      '12b. stale December next-due wording is gone', ack);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('FAILED:\n' + failures.map((f) => ' - ' + f).join('\n'));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
