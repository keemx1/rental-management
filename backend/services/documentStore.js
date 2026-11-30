/**
 * Document Store — generates and persists PDF documents (payment receipts,
 * tenant statements, invoices) into the documents registry + filesystem so the
 * Documents hub can list, download and share them.
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const { getPuppeteerLaunchOptions } = require('../config/puppeteerChrome');
const { getLogoBase64 } = require('./logo');
const { receiptDocumentName, statementDocumentName, maintenanceInvoiceDocumentName, workOrderDocumentName, invoiceDocumentName, exitInvoiceDocumentName, salaryInvoiceDocumentName, reimbursementInvoiceDocumentName, expenseInvoiceDocumentName, waterInvoiceDocumentName } = require('./docNames');
const store = require('../storage/store');

const DOCUMENTS_DIR = path.join(__dirname, '../storage/documents');

function ensureDir() {
  if (!fs.existsSync(DOCUMENTS_DIR)) {
    fs.mkdirSync(DOCUMENTS_DIR, { recursive: true });
  }
}

function readLogoBase64() {
  return getLogoBase64();
}

function renderTemplate(templateName, vars) {
  const templatePath = path.join(__dirname, `../templates/${templateName}`);
  let html = fs.readFileSync(templatePath, 'utf8');
  html = html.replace('{{logo_base64}}', readLogoBase64());
  for (const [key, value] of Object.entries(vars)) {
    html = html.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), () => styleDocValue(key, value));
  }
  return html;
}

// ─── GEHPM document formatting & emphasis rules ─────────────────────────────
// Designated styles (inline so every template + PDF honors them identically):
//   DOC_STYLE_PH   — all auto-populated placeholder values: bold dark-blue.
//   DOC_STYLE_PAY  — payment details (paybill/till/account blocks): bold black.
//   DOC_STYLE_MODE — payment mode values: red.
//   DOC_STYLE_NUM  — invoice / receipt numbers: red (priority over DOC_STYLE_PH).
//   DOC_STYLE_WARN — critical cautions / warnings: bold red.
// styleDocValue() wraps a substituted template value accordingly. Keys used
// inside attributes (status classes), pre-composed HTML blocks, the logo and
// empty values are never wrapped.
const DOC_STYLE_PH = 'font-weight:700;color:#1e40af';
const DOC_STYLE_PAY = 'font-weight:700;color:#000000';
const DOC_STYLE_MODE = 'color:#cc0000';
const DOC_STYLE_NUM = 'color:#cc0000';
const DOC_STYLE_WARN = 'font-weight:700;color:#cc0000';

const DOC_NUM_KEYS = new Set([
  'invoice_number', 'invoice_no', 'exit_number', 'mnt_number',
  'wtr_number', 'receipt_no', 'advanceNo',
]);
const DOC_PAY_KEYS = new Set(['house_paybill', 'payment_instructions']);
const DOC_NEVER_WRAP_KEYS = new Set([
  'logo_base64', 'status', 'status_class', 'priority_class', 'body_html',
  'allocation_html', 'payments_html', 'payments_section', 'paymentsSection',
  'overpayment_row', 'statusBadge', 'notesSection', 'mode_of_payment',
  'allocation_section_html', 'advance_coverage_html', 'advance_coverage_block',
]);

function escDocText(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function styleDocValue(key, value) {
  const text = String(value ?? '');
  if (!text) return '';
  if (DOC_NEVER_WRAP_KEYS.has(key)) return text;
  if (text.includes('<')) return text; // pre-composed HTML keeps its own styling
  if (DOC_NUM_KEYS.has(key)) return `<span style="${DOC_STYLE_NUM}">${escDocText(text)}</span>`;
  if (DOC_PAY_KEYS.has(key)) return `<span style="${DOC_STYLE_PAY}">${escDocText(text)}</span>`;
  return `<span style="${DOC_STYLE_PH}">${escDocText(text)}</span>`;
}

// ─── System-wide PDF print rules ────────────────────────────────────────────
// Every PDF in the system funnels through generatePdfToFile, so injecting
// here covers receipts, invoices, statements, letters, reports and all
// future document types automatically — no per-template changes needed.
//
// - table headers (thead) repeat on every printed page
// - table rows never split across pages
// - background colours/badges print exactly as shown
const PRINT_CSS =
  '<style data-gehm-print>' +
  '*{-webkit-print-color-adjust:exact;print-color-adjust:exact;}' +
  'thead{display:table-header-group;}' +
  'tfoot{display:table-footer-group;}' +
  'tr{break-inside:avoid;page-break-inside:avoid;}' +
  'h1,h2,h3{break-after:avoid-page;page-break-after:avoid;}' +
  '</style>';

function applyPrintStyles(html) {
  try {
    if (!html || typeof html !== 'string') return html;
    if (html.includes('</head>')) return html.replace('</head>', `${PRINT_CSS}</head>`);
    return PRINT_CSS + html;
  } catch (_) {
    return html;
  }
}

/**
 * Render HTML to a PDF file.
 * opts.landscape — wide, column-heavy reports (water bills, expense
 * registers...) print landscape so nothing needs shrinking to stay readable.
 */
async function generatePdfToFile(html, dir, filename, opts = {}) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const pdfPath = path.join(dir, filename);
  const browser = await puppeteer.launch(getPuppeteerLaunchOptions());
  try {
    const page = await browser.newPage();
    // Official softcopy stamp (global rule): per-template authorization-area
    // markers resolve here (or end-of-document fallback) — only finalized
    // PDFs pass through this path. Then the full-page watermark.
    const { applyStampWithFallback } = require('./officialStamp');
    await page.setContent(
      applyWatermark(applyStampWithFallback(applyPrintStyles(html))),
      { waitUntil: 'networkidle0' }
    );
    // Print-safe page margins: content never bleeds to the paper edge (most
    // printers and PDF readers clip full-bleed content). Long templates can
    // request a wider footer margin plus a native repeating footer; that is
    // how official letters reserve real per-page space instead of painting an
    // opaque fixed footer over flowing text.
    const pdfOptions = {
      path: pdfPath,
      format: 'A4',
      landscape: !!opts.landscape,
      printBackground: true,
      margin: opts.margin || { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' },
    };
    if (opts.footerTemplate) {
      pdfOptions.displayHeaderFooter = true;
      pdfOptions.headerTemplate = opts.headerTemplate || '<div></div>';
      pdfOptions.footerTemplate = opts.footerTemplate;
    }
    await page.pdf(pdfOptions);
  } finally {
    await browser.close();
  }
  return pdfPath;
}

// ─── System-wide GEHPM logo watermark ───────────────────────────────────────
// Every PDF in the system funnels through generatePdfToFile, so injecting
// here covers receipts, invoices, statements, letters, reports and all
// future document types automatically — no per-template changes needed.
//
// Technique: a fixed, centered, near-transparent logo layer. `position:
// fixed` makes Chromium repeat it on every printed page; negative z-index
// keeps it strictly behind all document content. Anything that prevents a
// clean injection (or a missing logo) skips silently — generation never breaks.
function applyWatermark(html) {
  try {
    if (!html || typeof html !== 'string' || !/<body[^>]*>/i.test(html)) return html;
    const logo = readLogoBase64();
    if (!logo) return html;
    const css =
      '<style>@media print,screen{' +
      '.gehm-watermark{position:fixed;top:0;bottom:0;left:0;right:0;margin:auto;' +
      'width:420px;height:420px;max-width:80vw;max-height:80vh;' +
      'background-image:url("' + logo + '");background-repeat:no-repeat;' +
      'background-position:center center;background-size:contain;' +
      'opacity:0.07;z-index:-1;pointer-events:none;}' +
      '}</style>';
    const withCss = /<\/head\s*>/i.test(html)
      ? html.replace(/<\/head\s*>/i, (m) => css + m)
      : css + html;
    return withCss.replace(/<body[^>]*>/i, (m) => m + '<div class="gehm-watermark" aria-hidden="true"></div>');
  } catch (_) {
    return html;
  }
}

function formatDate(iso, opts = {}) {
  if (!iso) return '';
  let d = iso;
  if (!(d instanceof Date)) d = new Date(iso + 'T12:00:00');
  if (Number.isNaN(d.getTime())) return String(iso);
  if (opts.monthFull) {
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  }
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatBillingPeriod(bp) {
  if (!bp) return '';
  const parts = String(bp).split('-');
  if (parts.length !== 2) return bp;
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, 15);
  if (Number.isNaN(d.getTime())) return bp;
  return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}

const KES = (v) => 'KES ' + Number(v || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 });
const kesNumber = (v) => Number(v || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 });

// One authoritative textual rendering of the stored coverage plan. FULL months
// are explicitly "FULLY PAID"; a remainder is explicitly "PARTIAL" with exact
// days and the paid-up-to date. No component is folded into rent.
function coverageBreakdown(e) {
  if (e?.breakdown) return String(e.breakdown);
  if (Array.isArray(e?.slots)) {
    return e.slots
      .filter((s) => Number(s.allocated || 0) > 0)
      .map((s) => `${s.label || s.key || 'Charge'} ${KES(s.allocated)}`)
      .join(' + ');
  }
  return '';
}

function buildAdvanceCoverageRows(coverage) {
  const months = Array.isArray(coverage?.months) ? coverage.months : [];
  return months.map((e) => {
    const status = e.full || e.status === 'FULL' || e.coverage_status === 'FULLY PAID'
      ? 'FULLY PAID'
      : 'PARTIAL';
    const dayPart = status === 'PARTIAL'
      ? ` · ${Number(e.days || 0)}/${Number(e.days_in_month || 0)} days · paid up to ${escDocText(store.formatMoneyDate(e.paid_up_to))}`
      : ` · paid up to ${escDocText(store.formatMoneyDate(e.paid_up_to))}`;
    const split = coverageBreakdown(e);
    // The ACTUAL split is part of the allocation truth: KES 25,200 must be seen
    // as rent 25,000 + garbage 200, never as an unexplained January advance.
    const splitLine = split
      ? `<div style="font-size:8.5px;color:#475569;margin-top:2px;">${escDocText(split)}</div>`
      : '';
    return `<tr><td>${escDocText(e.month || '')} — ${status}${dayPart}${splitLine}</td><td class="amt" style="text-align:right;">${KES(e.amount || 0)}</td></tr>`;
  }).join('');
}

function buildAdvanceCoverageText(coverage) {
  const months = Array.isArray(coverage?.months) ? coverage.months : [];
  if (!months.length) return '';
  return months.map((e) => e.display || `${e.month} — ${e.coverage_status || e.status} — ${KES(e.amount || 0)}`).join('; ');
}

function buildAdvanceCoverageBlock(coverage) {
  const rows = buildAdvanceCoverageRows(coverage);
  if (!rows) return '';
  return `
    <div class="advance-coverage">
      <div style="font-weight:800;color:#1a4b8c;font-size:10px;letter-spacing:.04em;margin:6px 0 4px;">ADVANCE COVERAGE APPLIED</div>
      <table style="width:100%;border-collapse:collapse;">
        <thead><tr><th>Period</th><th style="text-align:right;">Actual amount allocated</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function buildAllocationHtml(allocation, payment, exactAmount = null) {
  const rows = [];
  const add = (label, value) => {
    const v = Number(value || 0);
    if (v > 0) rows.push(`<tr><td>${escDocText(label)}</td><td style="text-align: right;">${KES(v)}</td></tr>`);
  };

  if (!allocation) {
    // Only the CURRENT transaction's own amount may be shown. It is supplied
    // by the caller from the original payment row; never from a prior receipt.
    if (Number(exactAmount) > 0) add('Payment received', exactAmount);
    return rows.join('');
  }

  if (allocation.paymentType === 'deposit') {
    add('Deposit paid', allocation.depositSettled);
  } else {
    add('Agreement fee settled', allocation.agreementSettled);
    add('Deposit settled', allocation.depositSettled);
    add('Arrears settled', allocation.arrearsSettled);
    add('Penalties settled', allocation.penaltySettled);
    add('Maintenance settled', allocation.maintenanceSettled);
    add('Other charges settled', allocation.otherSettled);
    add('Garbage fee settled', allocation.garbageFeeSettled);
    add('Water charges settled', allocation.waterSettled);
    add('Rent settled', allocation.rentSettled);
  }

  // Audited slot-level coverage from THIS payment's saved resolution. Each
  // row shows the real month and the actual rent/garbage/water split.
  const plan = Array.isArray(allocation.advance_allocation)
    ? allocation.advance_allocation
    : (Array.isArray(allocation.advanceMonths) ? allocation.advanceMonths : []);
  for (const e of plan) {
    const status = e.full || e.status === 'FULL' || e.coverage_status === 'FULLY PAID'
      ? 'FULLY PAID'
      : 'PARTIAL';
    const days = status === 'PARTIAL' && e.days
      ? ` (${e.days}/${e.days_in_month} days, paid up to ${store.formatMoneyDate(e.paid_up_to)})`
      : (e.paid_up_to ? ` (paid up to ${store.formatMoneyDate(e.paid_up_to)})` : '');
    const parts = Array.isArray(e.slots)
      ? e.slots.filter((s) => Number(s.allocated) > 0).map((s) => `${s.label} ${KES(s.allocated)}`).join(' + ')
      : '';
    add(`Advance rent — ${e.month || ''} — ${status}${days}${parts ? ` — ${parts}` : ''}`, e.amount);
  }
  if (Number(allocation.creditCredited || 0) > 0) {
    add('Credited to tenant credit balance', allocation.creditCredited);
  }

  if (rows.length === 0 && Number(exactAmount) > 0) {
    add('Payment received', exactAmount);
  }
  return rows.join('');
}

// The Payment Allocation block is omitted entirely when the exact amount of
// the payment being processed cannot be established. That prevents a receipt
// from borrowing a previous receipt's amount or leaking {{amount_paid}}.
function buildAllocationSectionHtml(allocation, payment, exactAmount) {
  if (!Number.isFinite(Number(exactAmount)) || !(Number(exactAmount) > 0)) return '';
  const rows = buildAllocationHtml(allocation, payment, exactAmount);
  if (!rows) return '';
  return `
  <table>
    <thead>
      <tr>
        <th>Payment Allocation</th>
        <th style="text-align: right;">Amount</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>`;
}

// SECURITY DEPOSIT UTILIZATION summary — appended INSIDE the existing payment
// receipt template (no second receipt module/template). Ordinary receipts pass
// no utilization object and render no extra block.
function buildUtilizationSummaryHtml(u) {
  if (!u) return '';
  const e = (v) => escDocText(v ?? '—');
  const allocations = Array.isArray(u.allocations) ? u.allocations : [];
  const chargeRows = allocations.length
    ? allocations.map((a) => `<tr><td>${e(a.description || a.charge_type || 'Charge')}${a.reference ? ` (${e(a.reference)})` : ''}</td><td style="text-align:right;">${KES(a.amount || 0)}</td></tr>`).join('')
    : '<tr><td>Approved outstanding charges</td><td style="text-align:right;">' + KES(u.amount_applied || 0) + '</td></tr>';
  const statusLabel = u.fully_settled ? 'FULLY PAID' : 'PARTIALLY PAID';
  const statusColor = u.fully_settled ? '#166534' : '#92400e';
  const statusBg = u.fully_settled ? '#f0fdf4' : '#fffbeb';
  return `
    <div style="margin-top:10px;border:1px solid #0891b2;border-radius:6px;background:#ecfeff;padding:8px;">
      <div style="font-weight:800;color:#0e7490;font-size:11px;letter-spacing:.05em;margin-bottom:6px;">SECURITY DEPOSIT UTILIZATION</div>
      <table style="width:100%;border-collapse:collapse;font-size:10px;color:#164e63;">
        <tr><td style="padding:2px 0;">Receiving tenancy reference</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.tenancy_reference)}</td></tr>
        <tr><td style="padding:2px 0;">Receiving tenant</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.tenant_name)}</td></tr>
        <tr><td style="padding:2px 0;">Property / unit</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.property_name)} · ${e(u.unit)}</td></tr>
        <tr><td style="padding:2px 0;">Source refund / exit reference</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.source_reference)}</td></tr>
        <tr><td style="padding:2px 0;">Allocation date</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.allocation_date)}</td></tr>
        <tr><td style="padding:2px 0;">Internal transaction reference</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.transaction_reference)}</td></tr>
        <tr><td style="padding:2px 0;">Original deposit reference (preserved)</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.original_deposit_reference)}</td></tr>
        <tr><td style="padding:2px 0;">Original deposit date (preserved)</td><td style="padding:2px 0;text-align:right;font-weight:700;">${e(u.original_deposit_date)}</td></tr>
        <tr><td style="padding:2px 0;">Previous outstanding balance</td><td style="padding:2px 0;text-align:right;font-weight:700;">${KES(u.previous_outstanding || 0)}</td></tr>
        <tr><td style="padding:2px 0;">Amount applied from deposit</td><td style="padding:2px 0;text-align:right;font-weight:700;">${KES(u.amount_applied || 0)}</td></tr>
        <tr><td style="padding:2px 0;">Remaining balance</td><td style="padding:2px 0;text-align:right;font-weight:700;">${KES(u.remaining_balance || 0)}</td></tr>
      </table>
      <div style="font-weight:700;color:#0e7490;font-size:10px;margin-top:6px;">CHARGES APPLIED TO</div>
      <table style="width:100%;border-collapse:collapse;font-size:10px;color:#164e63;">${chargeRows}</table>
      <div style="margin-top:6px;padding:4px;border-radius:4px;text-align:center;font-weight:800;font-size:10px;color:${statusColor};background:${statusBg};border:1px solid ${statusColor};">${statusLabel}</div>
      <div style="margin-top:4px;font-size:9px;color:#0e7490;text-align:center;">Internal settlement of an existing security deposit — no cash, M-Pesa or bank collection.</div>
    </div>`;
}

function nextRentDue(tenant, allocation) {
  if (tenant?.rent_due_date) {
    return formatDate(tenant.rent_due_date, { monthFull: true });
  }
  const now = new Date();
  now.setMonth(now.getMonth() + 1);
  return `${now.getDate()} ${now.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}`;
}

function buildReceiptHtml(tenant, payment, allocation, creditSummary = null, finalBalanceOverride = null) {
  // AMOUNT PAID is STRICTLY this transaction's own amount, as stored on the
  // original payment row. No historical receipt, running total or accumulated
  // overpayment may contribute to this figure.
  const rawAmount = payment?.amount;
  const amount = Number(rawAmount);
  const exactAmount = Number.isFinite(amount) && amount > 0 ? amount : null;
  const propertyName = tenant?.linked_house_name || tenant?.property_name || '';
  const housePaybill = tenant?.house_id || tenant?.house_paybill_number || '';
  const unitLabel = tenant?.unit_label || tenant?.tenant_code || '';
  const mpesaRef = payment?.mpesa_reference || '—';
  const paymentType = payment?.payment_type === 'security_deposit_utilization' ? 'Security Deposit Utilization'
    : payment?.payment_type === 'deposit' ? 'Deposit'
      : payment?.payment_type === 'other' ? 'Other' : 'Rent';
  // No transaction amount, no Allocation block — never a historical amount or
  // an unresolved {{amount_paid}} placeholder.
  const allocationSectionHtml = buildAllocationSectionHtml(allocation, payment, exactAmount);

  // Rent period = billing_period (the rent cycle being paid), NOT payment_date
  const rentPeriod = payment?.billing_period
    ? formatBillingPeriod(payment.billing_period)
    : formatDate(payment?.payment_date || null, { monthFull: true });

  return renderTemplate('receipt.html', {
    date: formatDate(payment?.payment_date || null, { monthFull: true }),
    rent_period: rentPeriod,
    receipt_title: payment?.payment_type === 'security_deposit_utilization'
      ? 'PAYMENT RECEIPT — SECURITY DEPOSIT UTILIZATION'
      : 'PAYMENT RECEIPT',
    receipt_no: payment?.receipt_number || '',
    tenant_name: tenant?.name || '',
    unit_label: unitLabel,
    property_name: propertyName,
    house_paybill: housePaybill,
    tenant_phone: tenant?.phone_number || '—',
    tenant_national_id: tenant?.national_id || '—',
    tenant_code: tenant?.tenant_code || tenant?.id || '—',
    amount_paid: exactAmount != null ? kesNumber(exactAmount) : '—',
    payment_type: paymentType,
    payment_mode: payment?.payment_mode || '—',
    payment_status: payment?.status || 'Approved',
    mpesa_reference: mpesaRef,
    allocation_section_html: allocationSectionHtml,
    remaining_balance: KES(finalBalanceOverride != null ? finalBalanceOverride : (allocation?.remainingBalance ?? 0)),
    overpayment: KES(allocation?.overpayment ?? 0),
    next_due: nextRentDue(tenant, allocation),
    overpayment_summary_html: buildAccumulatedOverpaymentHtml(payment, allocation, creditSummary),
    utilization_summary_html: buildUtilizationSummaryHtml(payment?.utilization),
  });
}

// ── Dedicated OVERPAYMENT RECEIPT ────────────────────────────────────────────
// Normal rent receipts keep the existing template and wording untouched. This
// separate template is selected ONLY when a genuine receipt was wholly an
// overpayment on an already-settled cycle.
function isOverpaymentReceipt(payment, allocation) {
  if (!payment || (payment.payment_type && payment.payment_type !== 'rent')) return false;
  // A resolved receipt zeroes the allocation snapshot's open overpayment, but
  // the genuine transaction's overpayment_amount is preserved as history.
  const overpayment = Math.max(
    Number(allocation?.overpayment || 0),
    Number(allocation?.originalOverpayment || 0),
    Number(payment.overpayment_amount || 0)
  );
  if (!(overpayment > 0)) return false;
  const rentAmount = Number(allocation?.rentAmount || 0);
  const rentPaidBefore = Number(allocation?.rentPaidBefore || 0);
  const rentSettled = Number(allocation?.rentSettled || 0);
  const otherSettled = ['garbageFeeSettled', 'waterSettled', 'otherSettled',
    'arrearsSettled', 'penaltySettled', 'maintenanceSettled',
    'depositSettled', 'agreementSettled']
    .reduce((sum, key) => sum + Math.max(0, Number(allocation?.[key] || 0)), 0);
  // Wholly overpaid means THIS receipt settled no part of the cycle — neither
  // rent nor a configured charge. Mixed payments keep the NORMAL receipt even
  // when they also carried an overpayment.
  if (otherSettled > 0.005 || rentSettled > 0.005) return false;
  return rentAmount <= 0 || rentPaidBefore + 0.005 >= rentAmount;
}

function displayPaymentDate(payment) {
  const raw = payment?.payment_datetime || payment?.payment_date;
  if (!raw) return '';
  if (String(raw).includes('T')) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    }
  }
  return formatDate(raw, { monthFull: true });
}

async function buildOverpaymentReceiptHtml(tenant, payment, allocation, creditSummary) {
  const paidUpTo = await store.getRentPaidUpTo(tenant?.tenant_code || tenant?.id).catch(() => null);
  const period = String(payment?.billing_period || (payment?.payment_date || '')).slice(0, 7);
  const [year, monthNumber] = period.split('-');
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
  const currentOverpayment = Math.max(
    Number(allocation?.overpayment || 0),
    Number(payment?.overpayment_amount || 0)
  );
  const totalOverpaid = Number(creditSummary?.total_overpaid ?? currentOverpayment);
  const previousOverpayment = Math.max(0, Math.round((totalOverpaid - currentOverpayment) * 100) / 100);
  const creditBalance = Math.max(0, Number(tenant?.credit_balance || 0));
  const availableOverpayment = Math.max(0, Number(creditSummary?.available_overpaid ?? creditBalance));
  const paidUpToDate = paidUpTo?.paid_up_to
    ? formatDate(paidUpTo.paid_up_to, { monthFull: true })
    : (paidUpTo?.paid_up_to_month ? formatBillingPeriod(paidUpTo.paid_up_to_month) : '—');
  const nextDueDate = paidUpTo?.next_rent_due
    ? formatDate(paidUpTo.next_rent_due, { monthFull: true })
    : nextRentDue(tenant, allocation);
  // The plan saved on THIS payment is the only source for the coverage rows.
  // Later receipts, accumulated balances or a rebuilt marker never rewrite it.
  const currentPlan = Array.isArray(allocation?.advance_allocation)
    ? allocation.advance_allocation
    : [];
  const coverageBlock = buildAdvanceCoverageBlock({ months: currentPlan });

  return renderTemplate('overpayment_receipt.html', {
    date: displayPaymentDate(payment),
    receipt_no: payment?.receipt_number || '',
    tenant_name: tenant?.name || '',
    amount_received: kesNumber(payment?.amount),
    billing_month: months[Number(monthNumber) - 1] || '',
    billing_year: year || '',
    transaction_reference: payment?.mpesa_reference || '—',
    advance_paid_up_to_date: paidUpToDate,
    next_rent_due_date: nextDueDate,
    payment_date: displayPaymentDate(payment),
    property_name: tenant?.linked_house_name || tenant?.property_name || '',
    tenant_code: tenant?.unit_label || tenant?.tenant_code || '',
    previous_overpayment: kesNumber(previousOverpayment),
    advance_rent_allocated: kesNumber(currentOverpayment),
    available_overpayment: kesNumber(availableOverpayment),
    credit_balance: kesNumber(creditBalance),
    advance_coverage_block: coverageBlock,
    advance_coverage_text: buildAdvanceCoverageText({ months: currentPlan }),
  });
}

// ACCUMULATED OVERPAYMENT SUMMARY (PDF receipt) — display only, straight
// from the tenant's actual receipts + allocations:
//   current overpayment  = this payment's own overpayment (its receipt)
//   previous accumulated = combined − current
//   combined             = Σ overpayments across the tenant's receipts
//   already allocated    = combined − remaining (true consumed amount, so
//                          allocated credits are never double-counted)
//   remaining available  = tenant.credit_balance (net of allocations)
//   advance coverage     = advance_rent_balance + until-date, when set
function advanceCoverageDays(until) {
  if (!until) return '';
  const m = String(until).match(/^\d{4}-\d{2}-(\d{2})/);
  if (!m) return '';
  const day = Number(m[1]);
  return day <= 1 ? ' (whole month)' : ` (${day} days)`;
}

function buildAccumulatedOverpaymentHtml(payment, allocation, creditSummary) {
  try {
    if (!creditSummary || !creditSummary.has_activity) return '';
    const combined = Number(creditSummary.total_overpaid || 0);
    const current = Number(allocation?.overpayment ?? payment?.overpayment_amount ?? 0);
    if (!(combined > 0) && !(current > 0) && !(Number(creditSummary.advance_rent_balance) > 0)) return '';
    const previous = Math.max(0, Math.round((combined - current) * 100) / 100);
    const applied = Number(creditSummary.applied_overpaid ?? 0);
    const remaining = Number(creditSummary.available_overpaid ?? Math.max(0, combined - applied));
    const allocated = applied;
    const fmt = (v) => KES(v);
    const advanceLine = Number(creditSummary.advance_rent_balance) > 0
      ? `<tr><td>Advance rent coverage</td><td class="amt">${fmt(creditSummary.advance_rent_balance)}${creditSummary.advance_rent_until ? ` <span class="cov">paid up to ${escDocText(formatDate(creditSummary.advance_rent_until, { monthFull: true }))}${advanceCoverageDays(creditSummary.advance_rent_until)}</span>` : ''}</td></tr>`
      : '';
    const coverageText = buildAdvanceCoverageText(creditSummary.advance_coverage);
    const coverageLine = coverageText
      ? `<tr><td>Actual coverage applied</td><td class="amt">${escDocText(coverageText)}</td></tr>`
      : '';
    return `
      <div class="op-summary">
        <div class="op-title">ACCUMULATED OVERPAYMENT SUMMARY</div>
        <table class="op-table">
          <tr><td>Previous accumulated overpayment</td><td class="amt">${fmt(previous)}</td></tr>
          <tr><td>Current transaction overpayment</td><td class="amt">${fmt(current)}</td></tr>
          <tr class="tot"><td>Overpaid across receipts (incl. already applied)</td><td class="amt">${fmt(combined)}</td></tr>
          <tr><td>Amount already applied to rent/charges</td><td class="amt">${fmt(allocated)}</td></tr>
          <tr class="tot"><td>Overpayment available (reconciled)</td><td class="amt">${fmt(remaining)}</td></tr>
          ${advanceLine}${coverageLine}
        </table>
      </div>`;
  } catch (_) {
    return '';
  }
}

/**
 * Generate + persist a PDF payment receipt and record it in the documents hub.
 * Returns the stored document row (or null on failure).
 */
async function generateAndStoreReceipt(tenant, payment, allocation, creditSummaryOverride) {
  try {
    // Cumulative position AFTER this payment's approval/settlement (the
    // caller persists the payment + credits before requesting the receipt).
    // Internal deposit utilizations explicitly pass `null` so historical
    // overpayments are never implied by a non-cash settlement receipt.
    const creditSummary = creditSummaryOverride !== undefined
      ? creditSummaryOverride
      : await store.getOverpaymentConsolidation(
        tenant?.tenant_code || tenant?.id
      ).catch(() => null);
    const overpaymentReceipt = isOverpaymentReceipt(payment, allocation);
    const finalBalance = await store.getReceiptFinalBalance(tenant, payment, allocation).catch(() => null);
    const html = overpaymentReceipt
      ? await buildOverpaymentReceiptHtml(tenant, payment, allocation, creditSummary, finalBalance)
      : buildReceiptHtml(tenant, payment, allocation, creditSummary, finalBalance);
    // Regeneration keeps the ORIGINAL filename too — receipt identity is never
    // rewritten by a later template/document improvement.
    const existing = await store.findReceiptDocument(payment?.id);
    const filename = existing?.filename || receiptDocumentName({
      receiptNo: payment?.receipt_number,
      tenantName: tenant?.name,
      unitCode: tenant?.unit_label || tenant?.tenant_code,
    });
    ensureDir();
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
    const title = overpaymentReceipt
      ? `Overpayment Receipt ${payment?.receipt_number || ''}`.trim()
      : payment?.payment_type === 'security_deposit_utilization'
        ? `Payment Receipt — SECURITY DEPOSIT UTILIZATION ${payment?.receipt_number || ''}`.trim()
        : `Payment Receipt ${payment?.receipt_number || ''}`.trim();

    // Regeneration is idempotent: refresh the linked PDF in place instead of
    // creating a second document row for the same genuine payment/receipt.
    if (existing) {
      return await store.updateReceiptDocument(existing.id, {
        file_path: pdfPath,
        filename,
        amount: payment?.amount,
        title,
      });
    }

    return await store.createDocument({
      doc_type: 'receipt',
      doc_number: payment?.receipt_number,
      title,
      filename,
      file_path: pdfPath,
      tenant_code: tenant?.tenant_code || tenant?.id,
      house_paybill_number: tenant?.house_id || tenant?.house_paybill_number || null,
      property_name: tenant?.linked_house_name || tenant?.property_name || null,
      unit_label: tenant?.unit_label || null,
      amount: payment?.amount,
      doc_date: payment?.payment_date || null,
      payment_id: payment?.id ?? null,
    });
  } catch (err) {
    console.error('[Documents] Receipt generation failed:', err.message);
    return null;
  }
}

/**
 * Receipt allocation snapshot for a RESOLVED overpayment: the original
 * approved breakdown plus where the excess was finally placed — specific
 * future billing periods (advance rent) or the tenant credit balance.
 * The overpayment total resets to zero: once the resolution is saved,
 * nothing unresolved remains on the payment.
 */
function buildResolutionAllocation(payment, resolution) {
  let base = payment?.allocation_breakdown ?? null;
  if (typeof base === 'string') {
    try { base = JSON.parse(base); } catch (_) { base = null; }
  }
  if (!base || typeof base !== 'object') base = {};

  const isAdvance = resolution?.type === 'advance_rent';
  const months = isAdvance && Array.isArray(resolution.months)
    ? resolution.months.filter((m) => Number(m?.amount || 0) > 0)
    : [];
  const credited = !isAdvance ? Math.max(0, Number(resolution?.creditedAmount || 0)) : 0;

  return {
    ...base,
    paymentType: base.paymentType || (payment?.payment_type === 'deposit' ? 'deposit' : 'rent'),
    // The freshly resolved slot-level plan overrides any stale auto-plan saved
    // at approval time. Both keys are kept so every receipt renderer reads the
    // same audited month/amount/slot breakdown.
    advance_allocation: isAdvance && months.length ? months : undefined,
    advance_allocation_total: isAdvance && months.length
      ? roundMoneyFromDoc(months.reduce((s, m) => s + Number(m.amount || 0), 0))
      : undefined,
    advanceMonths: months.length ? months : undefined,
    creditCredited: credited > 0 ? credited : undefined,
    overpayment: 0,
    remainingBalance: Number(base.remainingBalance || 0),
  };
}

function roundMoneyFromDoc(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * Generate — or regenerate IN PLACE — the single receipt PDF of a payment so
 * it confirms a SAVED overpayment resolution (advance rent to specific future
 * billing periods, or a credit balance). Same template, branding, receipt
 * numbering and file name as the regular receipt; only the allocation rows
 * and the resolved credit total differ. The existing documents row is reused
 * so one payment keeps exactly one receipt. Never throws: a receipt failure
 * must not fail the resolution itself.
 */
async function generateResolutionReceipt(tenant, payment, resolution) {
  try {
    if (!payment || !tenant) return null;
    const allocation = buildResolutionAllocation(payment, resolution);
    const creditSummary = await store.getOverpaymentConsolidation(
      tenant?.tenant_code || tenant?.id
    ).catch(() => null);
    const overpaymentReceipt = isOverpaymentReceipt(payment, allocation);
    const finalBalance = await store.getReceiptFinalBalance(tenant, payment, allocation).catch(() => null);
    const html = overpaymentReceipt
      ? await buildOverpaymentReceiptHtml(tenant, payment, allocation, creditSummary)
      : buildReceiptHtml(tenant, payment, allocation, creditSummary, finalBalance);
    const existing = await store.findReceiptDocument(payment.id);
    const filename = existing?.filename || receiptDocumentName({
      receiptNo: payment?.receipt_number,
      tenantName: tenant?.name,
      unitCode: tenant?.unit_label || tenant?.tenant_code,
    });
    const title = overpaymentReceipt
      ? `Overpayment Receipt ${payment?.receipt_number || ''}`.trim()
      : payment?.payment_type === 'security_deposit_utilization'
        ? `Payment Receipt — SECURITY DEPOSIT UTILIZATION ${payment?.receipt_number || ''}`.trim()
        : `Payment Receipt ${payment?.receipt_number || ''}`.trim();
    ensureDir();
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    if (existing) {
      return await store.updateReceiptDocument(existing.id, {
        file_path: pdfPath,
        filename,
        amount: payment?.amount,
        title,
      });
    }
    return await store.createDocument({
      doc_type: 'receipt',
      doc_number: payment?.receipt_number,
      title,
      filename,
      file_path: pdfPath,
      tenant_code: tenant?.tenant_code || tenant?.id,
      house_paybill_number: tenant?.house_id || tenant?.house_paybill_number || null,
      property_name: tenant?.linked_house_name || tenant?.property_name || null,
      unit_label: tenant?.unit_label || null,
      amount: payment?.amount,
      doc_date: payment?.payment_date || null,
      payment_id: payment?.id ?? null,
    });
  } catch (err) {
    console.error('[Documents] Resolution receipt generation failed:', err.message);
    return null;
  }
}

/**
 * Copy an already-generated PDF (e.g. invoice) into the documents store and
 * record it in the hub. `srcPath` is the source file; `filename` is the
 * descriptive delivery name.
 */
async function storeGeneratedPdf({ srcPath, filename, doc_type, doc_number, title, tenant, house, amount, doc_date, reuse_invoice_doc }) {
  try {
    ensureDir();
    const target = path.join(DOCUMENTS_DIR, filename);
    fs.copyFileSync(srcPath, target);

    return await store.createDocument({
      doc_type,
      doc_number,
      title,
      filename,
      file_path: target,
      tenant_code: tenant?.tenant_code || tenant?.id || null,
      house_paybill_number: (house?.paybill_number) || tenant?.house_id || tenant?.house_paybill_number || null,
      property_name: (house?.house_name) || tenant?.linked_house_name || tenant?.property_name || null,
      unit_label: tenant?.unit_label || null,
      amount: amount != null ? amount : null,
      doc_date: doc_date || null,
      reuse_invoice_doc: reuse_invoice_doc === true,
    });
  } catch (err) {
    console.error('[Documents] Storing PDF failed:', err.message);
    return null;
  }
}

const CATEGORY_LABELS = { penalty: 'Penalty', maintenance: 'Maintenance', other: 'Other Charge', water: 'Water' };

function statementPaymentRows(payments, periodLabel) {
  if (!payments || !payments.length) {
    return `<tr><td colspan="5" class="empty-note">No payments recorded for ${periodLabel || 'this period'}.</td></tr>`;
  }
  return payments.map(p => `
    <tr>
      <td>${formatDate(p.payment_date)}</td>
      <td class="font-mono">${p.receipt_number || '—'}</td>
      <td class="font-mono">${p.mpesa_reference || '—'}</td>
      <td>${p.payment_type === 'deposit' ? 'Deposit' : (p.payment_type ? p.payment_type.charAt(0).toUpperCase() + p.payment_type.slice(1) : 'Rent')}</td>
      <td style="text-align: right;">KES ${KES(p.amount)}</td>
    </tr>
  `).join('');
}

function statementInvoiceRows(invoices, periodLabel) {
  if (!invoices || !invoices.length) {
    return `<tr><td colspan="6" class="empty-note">No charges / invoices recorded for ${periodLabel || 'this period'}.</td></tr>`;
  }
  return invoices.map(i => `
    <tr>
      <td class="font-mono">${i.invoice_number || '—'}</td>
      <td>${formatDate(i.invoice_date || i.created_at)}</td>
      <td>${i.description || ''}</td>
      <td>${CATEGORY_LABELS[i.category] || 'Charge'}</td>
      <td>${i.status || 'Pending'}</td>
      <td style="text-align: right;">KES ${KES(i.amount)}</td>
    </tr>
  `).join('');
}

function buildTenantStatementHtml(statement, statementNo, dateISO) {
  const s = statement.summary;
  const tenant = statement.tenant;
  const house = statement.house || {};

  const status = s.outstanding_balance > 0 ? 'ARREARS' : (s.advance_rent_until || s.credit_balance > 0 ? 'PAID IN ADVANCE' : 'UP TO DATE');
  const statusClass = s.outstanding_balance > 0 ? 'warn' : 'good';

  const creditParts = [];
  if (s.credit_balance > 0) creditParts.push(`Credit balance: KES ${KES(s.credit_balance)}`);
  if (s.paid_up_to) {
    creditParts.push(`Rent Paid Up To: ${formatDate(s.paid_up_to, { monthFull: true })}`);
  } else if (s.advance_rent_until) {
    creditParts.push(`Advance rent marker: ${formatDate(s.advance_rent_until, { monthFull: true })}`);
  }
  const creditLine = creditParts.length ? creditParts.join(' • ') : (s.advance_rent_balance > 0 ? `Advance rent balance: KES ${KES(s.advance_rent_balance)}` : 'No credit or advance rent on account');

  // ORIGINAL deposit payment identity (transaction code / receipt) — carried
  // on the statement so the reference follows the tenant everywhere.
  const depRef = s.deposit_reference || null;
  const depRefSuffix = depRef && (depRef.code || depRef.receipt_number)
    ? ` · ${[depRef.code ? `Txn ${depRef.code}` : null, depRef.receipt_number ? `Receipt ${depRef.receipt_number}` : null].filter(Boolean).join(' · ')}`
    : '';

  return renderTemplate('tenant_statement.html', {
    date: formatDate(dateISO, { monthFull: true }),
    statement_no: statementNo,
    tenant_name: tenant.name || '',
    unit_label: tenant.unit_label || tenant.tenant_code || '',
    property_name: tenant.property_name || '',
    house_paybill: house.paybill_number || tenant.id || '',
    rent_amount: KES(s.rent_amount),
    outstanding_balance: KES(s.outstanding_balance),
    deposit: `${KES(s.deposit_paid)} / ${KES(s.deposit_amount)}${depRefSuffix}`,
    status,
    status_class: statusClass,
    period_label: s.period_label || '',
    arrears: KES(s.arrears),
    rent_due: KES(s.rent_due != null ? s.rent_due : s.rent_amount),
    garbage_fee: KES(s.garbage_fee != null ? s.garbage_fee : s.garbage_fee_balance),
    pending_charges: KES(s.pending_charges),
    total_charges: KES(s.total_charges),
    total_payments: KES(s.total_payments),
    rent_paid_up_to: s.paid_up_to ? formatDate(s.paid_up_to, { monthFull: true }) : '—',
    next_due: s.next_rent_due_from_paid_up_to
      ? formatDate(s.next_rent_due_from_paid_up_to, { monthFull: true })
      : (tenant.rent_due_date ? formatDate(tenant.rent_due_date, { monthFull: true }) : '—'),
    credit_line: creditLine,
    advance_coverage_block: buildAdvanceCoverageBlock(s.advance_coverage),
    payments_html: statementPaymentRows(statement.payments, s.period_label),
    invoices_html: statementInvoiceRows(statement.invoices, s.period_label),
    payment_instructions: (house.payment_instructions || 'Kindly settle any outstanding balance at your earliest convenience.').replace(/\{\{TENANT_CODE\}\}/gi, tenant.tenant_code || ''),
  });
}

async function generateAndStoreTenantStatement(tenantCode, statementNo, period) {
  try {
    const statement = await store.getTenantStatement(tenantCode, period);
    if (!statement) return null;

    const filename = statementDocumentName({
      statementNo,
      tenantName: statement.tenant.name,
      houseName: statement.tenant.property_name,
      unitCode: statement.tenant.unit_label || statement.tenant.tenant_code,
    });
    ensureDir();
    const html = buildTenantStatementHtml(statement, statementNo, new Date().toISOString().slice(0, 10));
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    return await store.createDocument({
      doc_type: 'tenant_statement',
      doc_number: statementNo,
      title: `Tenant Statement ${statementNo}`,
      filename,
      file_path: pdfPath,
      tenant_code: statement.tenant.tenant_code,
      house_paybill_number: statement.house.paybill_number || null,
      property_name: statement.tenant.property_name || null,
      unit_label: statement.tenant.unit_label || null,
      amount: null,
      doc_date: new Date().toISOString().slice(0, 10),
    });
  } catch (err) {
    console.error('[Documents] Statement generation failed:', err.message);
    return null;
  }
}

function rentPaymentRows(payments) {
  if (!payments || !payments.length) {
    return '<tr><td colspan="5" class="empty-note">No payments recorded for this period.</td></tr>';
  }
  return payments.map(p => `
    <tr>
      <td>${formatDate(p.payment_date)}</td>
      <td>${p.receipt_number || '—'}</td>
      <td>${p.mpesa_reference || '—'}</td>
      <td>${p.payment_type === 'deposit' ? 'Deposit' : 'Rent'}</td>
      <td style="text-align: right;">KES ${KES(p.amount)}</td>
    </tr>
  `).join('');
}

function rentPendingRows(items) {
  if (!items || !items.length) {
    return '<tr><td colspan="5" class="empty-note">No outstanding charges.</td></tr>';
  }
  return items.map(i => `
    <tr>
      <td>${formatDate(i.invoice_date || i.created_at)}</td>
      <td>${i.invoice_number || '—'}</td>
      <td>${i.description || ''}</td>
      <td>${CATEGORY_LABELS[i.category] || 'Charge'}</td>
      <td style="text-align: right;">KES ${KES(i.amount)}</td>
    </tr>
  `).join('');
}

function buildRentInvoiceHtml(data, invoiceNo, dateISO) {
  const tenant = data.tenant || {};
  const house = data.house || {};
  const c = data.charges || {};
  const billing = data.billing || {};
  const paymentsSection = `
    <div class="section-label">Payment History ({{period_label}})</div>
    <table>
      <thead>
        <tr>
          <th>Date</th>
          <th>Receipt No</th>
          <th>M-PESA Reference</th>
          <th>Type</th>
          <th style="text-align: right;">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${rentPaymentRows(data.payments)}
      </tbody>
    </table>`;

  const pendingSection = `
    <div class="section-label">Outstanding Charges</div>
    <table>
      <thead>
        <tr>
          <th>Date</th>
          <th>Invoice No</th>
          <th>Description</th>
          <th>Category</th>
          <th style="text-align: right;">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${rentPendingRows(data.pending_items)}
      </tbody>
    </table>`;

  return renderTemplate('rent_invoice.html', {
    date: formatDate(dateISO, { monthFull: true }),
    invoice_no: invoiceNo,
    period_label: billing.period_label || '',
    from_date: billing.from_date || '',
    to_date: billing.to_date || '',
    tenant_name: tenant.name || '',
    unit_label: tenant.unit_label || tenant.tenant_code || '',
    property_name: tenant.property_name || '',
    house_paybill: house.paybill_number || tenant.id || '',
    opening_balance: KES(data.opening_balance).replace('KES ', ''),
    rent_charge: KES(c.rent).replace('KES ', ''),
    garbage_charge: KES(c.garbage).replace('KES ', ''),
    water_charge: KES(c.water).replace('KES ', ''),
    penalty_charge: KES(c.penalties).replace('KES ', ''),
    maintenance_charge: KES(c.maintenance).replace('KES ', ''),
    other_charge: KES(c.other).replace('KES ', ''),
    rent_due_date: tenant.rent_due_date ? formatDate(tenant.rent_due_date, { monthFull: true }) : '—',
    rent_paid_up_to: data.paid_up_to ? formatDate(data.paid_up_to, { monthFull: true }) : '—',
    next_rent_due: data.next_rent_due_from_paid_up_to
      ? formatDate(data.next_rent_due_from_paid_up_to, { monthFull: true })
      : (tenant.rent_due_date ? formatDate(tenant.rent_due_date, { monthFull: true }) : '—'),
    total_due: KES(data.total_due).replace('KES ', ''),
    payments_received: KES(data.payments_received).replace('KES ', ''),
    applied_credits: KES(data.applied_credits ?? (Number(data.credit_balance || 0) + Number(data.advance_rent || 0))).replace('KES ', ''),
    overpayment_row: (data.overpayment || 0) > 0
      ? `<tr><td>OVERPAYMENT / CREDIT</td><td style="color: #166534; font-weight: bold;">KES ${KES(data.overpayment).replace('KES ', '')}</td></tr>`
      : '',
    closing_balance: KES(data.closing_balance).replace('KES ', ''),
    payments_section: paymentsSection,
    advance_coverage_block: buildAdvanceCoverageBlock(data.advance_coverage),
    pending_section: pendingSection,
    payment_instructions: (house.payment_instructions || 'Kindly settle the closing balance at your earliest convenience.').replace(/\{\{TENANT_CODE\}\}/gi, tenant.tenant_code || ''),
  });
}

/**
 * Record an issued invoice in the permanent Invoice Register. Never fails the
 * generation flow — a register write error is logged and skipped so the PDF
 * itself is still returned. The returned document row gets `register_id`.
 */
async function registerInvoice(doc, data) {
  try {
    const register = await store.createInvoiceRegister(data);
    if (register && doc) doc.register_id = register.id;
  } catch (err) {
    console.error('[Invoice Register] Failed to record invoice:', err.message);
  }
  return doc;
}

async function generateAndStoreRentInvoice(tenantCode, billingPeriod, actor) {
  try {
    const data = await store.getRentInvoiceData(tenantCode, billingPeriod);
    if (!data) return null;

    const invoiceNo = await store.generateInvoiceNumber();
    const filename = invoiceDocumentName({
      invoiceNo,
      invoiceType: 'rent',
      tenantName: data.tenant.name,
      houseName: data.tenant.property_name,
      unitCode: data.tenant.unit_label,
    });
    ensureDir();
    const html = buildRentInvoiceHtml(data, invoiceNo, new Date().toISOString().slice(0, 10));
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    const doc = await store.createDocument({
      doc_type: 'rent_invoice',
      doc_number: invoiceNo,
      title: `Rent Invoice ${invoiceNo}`,
      filename,
      file_path: pdfPath,
      tenant_code: data.tenant.tenant_code,
      house_paybill_number: data.house.paybill_number || null,
      property_name: data.tenant.property_name || null,
      unit_label: data.tenant.unit_label || null,
      amount: data.total_due,
      doc_date: new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });

    return await registerInvoice(doc, {
      document_id: doc ? doc.id : null,
      invoice_number: invoiceNo,
      invoice_type: 'rent',
      generated_by: actor || null,
      tenant_code: data.tenant.tenant_code,
      tenant_name: data.tenant.name,
      property_name: data.tenant.property_name,
      house_paybill_number: data.house.paybill_number || null,
      unit_label: data.tenant.unit_label || null,
      amount: data.total_due,
    });
  } catch (err) {
    console.error('[Documents] Rent invoice generation failed:', err.message, err.stack);
    throw err;
  }
}

function exitInvoiceLinesRows(lines) {
  if (!lines || !lines.length) {
    return '<tr><td colspan="2" class="empty-note">No deductions recorded.</td></tr>';
  }
  return lines.map((l, idx) => {
    const cat = l.category ? l.category.charAt(0).toUpperCase() + l.category.slice(1) : '';
    const desc = l.description || l.label || '';
    const display = desc ? (cat ? `${cat}: ${desc}` : desc) : (cat || `Deduction ${idx + 1}`);
    return `
    <tr>
      <td>${display}</td>
      <td style="text-align: right;">KES ${KES(l.amount)}</td>
    </tr>`;
  }).join('');
}

function buildExitInvoiceHtml(invoice, tenant = {}, depositPayment = null) {
  const lines = parseItems(invoice.lines);

  const rentTreatment = invoice.rent_treatment || 'full_month';
  const rentCharged = Number(invoice.rent_charged_amount || 0);
  const depositPaid = Number(invoice.deposit_paid || 0);
  const waterCharges = Number(invoice.water_charges || 0);
  const refundableAmount = depositPaid + waterCharges;
  const deductionsTotal = Number(invoice.deductions_total || 0);
  const outstanding = Number(invoice.outstanding_balance || 0);
  const totalDeductions = outstanding + deductionsTotal;
  const netRefund = refundableAmount - totalDeductions;

  // Management decision labels
  const rentLabels = { full_month: 'Full Month Rent', pro_rated: 'Pro-rated / Overstayed Days', waived: 'Rent Waived' };
  let decisionHtml = '';
  if (invoice.status === 'Finalized' || rentTreatment !== 'full_month') {
    let d = '<div class="reason-box" style="border-color:#1a4b8c;background:#eef3fb;">';
    d += '<strong>Settlement Decision</strong><br>';
    d += `Rent Treatment: <strong>${rentLabels[rentTreatment] || rentTreatment}</strong>`;
    if (rentTreatment === 'waived') d += ' — KES 0 (excluded from settlement)';
    else if (rentCharged > 0) d += ` — KES ${KESNum(rentCharged)}`;
    if (invoice.pro_rated_days) d += ` (${invoice.pro_rated_days} days)`;
    d += '<br>';
    if (invoice.rent_treatment_reason) d += `<em>Reason: ${invoice.rent_treatment_reason}</em><br>`;
    if (invoice.settlement_decision_reason) d += `<em>Notes: ${invoice.settlement_decision_reason}</em>`;
    d += '</div>';
    decisionHtml = d;
  }

  // Build refundable items rows
  let refundableRows = '';
  refundableRows += `<tr><td>Deposit Paid</td><td style="text-align: right; color: #166534; font-weight: 600;">KES ${KESNum(depositPaid)}</td></tr>`;
  // ORIGINAL deposit payment identity (transaction code / receipt / date) —
  // permanently linked to the tenant and carried across restorations and unit
  // transfers (never regenerated).
  if (depositPayment) {
    const ref = [depositPayment.mpesa_reference ? `Txn ${depositPayment.mpesa_reference}` : null,
      depositPayment.receipt_number ? `Receipt ${depositPayment.receipt_number}` : null,
      depositPayment.payment_date ? `paid ${String(depositPayment.payment_date).slice(0, 10)}` : null]
      .filter(Boolean).join(' · ');
    refundableRows += `<tr><td>Original deposit transaction reference</td><td style="text-align: right;">${escDocText(ref || '—')}</td></tr>`;
  } else {
    refundableRows += `<tr><td>Original deposit transaction reference</td><td style="text-align: right;">— (recorded on tenant account)</td></tr>`;
  }
  refundableRows += `<tr><td>Water Charges (Refundable)</td><td style="text-align: right; color: #166534; font-weight: 600;">KES ${KESNum(waterCharges)}</td></tr>`;

  // Build deduction items rows
  const voided = !!invoice.exit_cancelled_at;
  let deductionRows = '';
  deductionRows += `<tr><td>Outstanding Balance (arrears, rent, penalties, garbage)</td><td style="text-align: right; font-weight: 600;">KES ${KESNum(outstanding)}</td></tr>`;
  if (lines && lines.length) {
    for (const l of lines) {
      const cat = l.category ? l.category.charAt(0).toUpperCase() + l.category.slice(1) : '';
      const desc = l.description || l.label || '';
      const display = desc ? (cat ? `${cat}: ${desc}` : desc) : (cat || 'Charge');
      deductionRows += `<tr><td>${display}${voided ? ' <em style="color:#b91c1c;">(VOID — exit cancelled)</em>' : ''}</td><td style="text-align: right; font-weight: 600;${voided ? ' text-decoration: line-through; color:#6b7280;' : ''}">KES ${KESNum(l.amount)}</td></tr>`;
    }
  }

  // CANCEL EXIT / REINSTATE TENANCY: the settlement (final rent + all exit
  // deductions) is nullified — the document stays as the preserved record of
  // a cancelled exit and is marked VOID.
  const voidBox = voided
    ? `<div class="reason-box" style="border-color:#b91c1c;background:#fef2f2;color:#7f1d1d;"><strong>⛔ EXIT CANCELLED — SETTLEMENT VOID</strong><br>The tenant withdrew the exit and the tenancy was reinstated${invoice.exit_cancelled_reason ? ` (${invoice.exit_cancelled_reason})` : ''}. All exit deductions and the final rent charged above are <strong>NULLIFIED</strong> and will not be charged. The original deposit has been restored in full.</div>`
    : '';

  return renderTemplate('exit_invoice.html', {
    date: formatDate(new Date(), { monthFull: true }),
    exit_number: invoice.exit_number || '',
    status: invoice.status || 'Draft',
    status_label: voided ? 'CANCELLED / VOID' : invoice.status === 'Finalized' ? 'FINALIZED' : 'DRAFT',
    tenant_name: invoice.tenant_name || tenant.name || '',
    unit_label: invoice.unit_label || tenant.unit_label || tenant.tenant_code || '',
    property_name: invoice.property_name || tenant.property_name || '',
    house_paybill: invoice.house_paybill_number || tenant.house_id || tenant.house_paybill_number || '—',
    national_id: invoice.tenant_national_id || tenant.national_id || '—',
    phone_number: invoice.tenant_phone || tenant.phone_number || '—',
    move_in_date: invoice.tenant_move_in_date || tenant.move_in_date
      ? formatDate(invoice.tenant_move_in_date || tenant.move_in_date, { monthFull: true }) : '—',
    move_out_date: invoice.move_out_date ? formatDate(invoice.move_out_date, { monthFull: true }) : '—',
    reason_box: voidBox + (invoice.reason
      ? `<div class="reason-box"><strong>Exit Reason:</strong> ${invoice.reason}</div>`
      : ''),
    decision_box: decisionHtml,
    refundable_rows: refundableRows,
    refundable_total: KESNum(refundableAmount),
    deduction_rows: deductionRows,
    deductions_total: KESNum(totalDeductions),
    lines_html: exitInvoiceLinesRows(lines),
    deposit_paid: KESNum(depositPaid),
    water_charges: KESNum(waterCharges),
    outstanding_balance: KESNum(outstanding),
    net_refund: KESNum(netRefund),
    final_settlement: KESNum(netRefund),
  });
}

async function generateAndStoreExitInvoice(id, actor) {
  try {
    const invoice = await store.getExitInvoice(id);
    if (!invoice) return null;
    const tenant = await store.getTenant(invoice.tenant_code);
    if (!tenant) return null;

    const filename = exitInvoiceDocumentName({
      exitNo: invoice.exit_number,
      tenantName: invoice.tenant_name || tenant.name,
      houseName: invoice.property_name || tenant.property_name,
      unitCode: invoice.unit_label || tenant.unit_label || invoice.tenant_code,
    });
    ensureDir();
    // The ORIGINAL deposit payment identity travels onto the settlement
    // document (linked to the tenant, never to a unit).
    const depositPayment = await store.getDepositPaymentFor(invoice.tenant_code).catch(() => null);
    const html = buildExitInvoiceHtml(invoice, tenant, depositPayment);
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    const doc = await store.createDocument({
      doc_type: 'exit_invoice',
      doc_number: invoice.exit_number,
      title: `Exit Invoice ${invoice.exit_number}`,
      filename,
      file_path: pdfPath,
      tenant_code: invoice.tenant_code,
      house_paybill_number: invoice.house_paybill_number || tenant.house_id || null,
      property_name: invoice.property_name || tenant.property_name || null,
      unit_label: invoice.unit_label || null,
      amount: invoice.final_settlement,
      doc_date: invoice.move_out_date || new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });

    return await registerInvoice(doc, {
      document_id: doc ? doc.id : null,
      invoice_number: invoice.exit_number,
      invoice_type: 'exit',
      generated_by: actor || null,
      tenant_code: invoice.tenant_code,
      tenant_name: invoice.tenant_name || tenant.name,
      property_name: invoice.property_name || tenant.property_name,
      house_paybill_number: invoice.house_paybill_number || tenant.house_id || null,
      unit_label: invoice.unit_label || tenant.unit_label || null,
      amount: invoice.final_settlement,
      move_out_date: invoice.move_out_date || null,
      deposit_paid: invoice.deposit_paid,
      deposit_refund: invoice.deposit_refund,
      deductions_total: invoice.deductions_total,
      final_refund: invoice.final_settlement,
      approved_by: invoice.finalized_by || null,
    });
  } catch (err) {
    console.error('[Documents] Exit invoice generation failed:', err.message);
    return null;
  }
}

function buildWaterInvoiceHtml(invoice) {
  const statusMap = { Draft: 'draft', Finalized: 'finalized', Sent: 'sent', Downloaded: 'finalized', 'Downloaded & Sent': 'finalized', Paid: 'paid', Void: 'void' };
  const statusClass = statusMap[invoice.status] || 'draft';

  const billingMonthDate = new Date(`${invoice.billing_month}-15T12:00:00`);
  const billingMonthLabel = billingMonthDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });

  const paymentMonthLabel = invoice.payment_month
    ? new Date(`${invoice.payment_month}-15T12:00:00`).toLocaleString('en-US', { month: 'long', year: 'numeric' })
    : '';

  const issueMonthLabel = new Date(invoice.created_at).toLocaleString('en-US', { month: 'long', year: 'numeric' });

  // Due date parts that accept Date objects (pg DATE columns arrive as local
  // midnight Date objects), ISO strings, and fall back to the GEHPM rule:
  // 5th of the payment month.
  const dueParts = (() => {
    const asParts = (d) => {
      if (d instanceof Date && !isNaN(d)) {
        return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
      }
      const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
      return null;
    };
    return asParts(invoice.due_date)
      || (invoice.payment_month ? asParts(`${invoice.payment_month}-05`) : null);
  })();

  const dueDateOrdinal = dueParts
    ? (() => {
        const { year, month, day } = dueParts;
        if (!day || !month || !year) return 'N/A';
        const ordinal = (n) => {
          if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
          switch (n % 10) {
            case 1: return `${n}st`;
            case 2: return `${n}nd`;
            case 3: return `${n}rd`;
            default: return `${n}th`;
          }
        };
        const monthName = ['', 'January','February','March','April','May','June','July','August','September','October','November','December'][month];
        return `${ordinal(day)} ${monthName} ${year}`;
      })()
    : 'N/A';

  const unitsUsed = Number(invoice.units_used);
  const ratePerUnit = Number(invoice.rate_per_unit);
  const waterBill = unitsUsed * ratePerUnit;
  // Water-only invoice: payable = current water bill + previous WATER arrears.
  const waterArrears = Number(invoice.water_arrears || 0);
  const totalCurrentCharges = waterBill;
  const totalPreviousOutstanding = waterArrears;
  const totalAmountPayable = totalCurrentCharges + totalPreviousOutstanding;

  const paymentTerms = `Water bill for ${billingMonthLabel}, issued in ${issueMonthLabel}, is due on or before ${dueDateOrdinal}. Please ensure payment is made using the payment details provided below.`;

  const unitLabel = invoice.unit_label || invoice.tenant_code || '';

  const house = invoice.house || {};
  const paymentMethod = (house.payment_method || 'paybill').toLowerCase();
  // Formatting rules: payment MODE red, payment DETAILS (numbers/accounts)
  // bold black. Labels stay unstyled.
  const modeSpan = (t) => `<span style="${DOC_STYLE_MODE}">${escDocText(t)}</span>`;
  const paySpan = (t) => `<span style="${DOC_STYLE_PAY}">${escDocText(t)}</span>`;
  let modeOfPayment = '';
  if (paymentMethod === 'paybill' && house.payment_paybill) {
    const acctFormat = house.account_number_format || '';
    const acctNumber = acctFormat.replace(/\{\{TENANT_CODE\}\}/gi, invoice.tenant_code || '');
    modeOfPayment = `${modeSpan('M-PESA Paybill')} ${paySpan(house.payment_paybill)}<br>Account Number: ${unitLabel}${acctNumber ? ' (' + paySpan(acctNumber) + ')' : ''}`;
  } else if (paymentMethod === 'till' && house.till_number) {
    modeOfPayment = `${modeSpan('M-PESA Till')} ${paySpan(house.till_number)}${house.till_name ? ' (' + escDocText(house.till_name) + ')' : ''}`;
  } else if (paymentMethod === 'bank') {
    modeOfPayment = `${modeSpan('Bank Transfer')}<br>Bank: ${escDocText(house.bank_name || 'N/A')}<br>Account Name: Gutenberg Elite Home & Property Managements<br>Account Number: ${paySpan(house.bank_account || 'N/A')}`;
  } else {
    modeOfPayment = `Payment via ${escDocText(house.payment_method || 'M-PESA')} — Contact management for payment details.`;
  }

  const defaultNotes = `Water charges for ${billingMonthLabel} are calculated from the recorded meter readings using the applicable water rate of KSh ${ratePerUnit.toLocaleString('en-US', { minimumFractionDigits: 2 })} per unit. Total consumption recorded is ${unitsUsed} units, resulting in a water bill of KSh ${waterBill.toLocaleString('en-US', { minimumFractionDigits: 2 })}. This invoice covers water charges only.`;

  const notesText = invoice.notes || defaultNotes;

  return renderTemplate('water_invoice.html', {
    wtr_number: invoice.wtr_number,
    tenant_name: invoice.tenant_name || '',
    property_name: invoice.property_name || '',
    unit_label: unitLabel,
    billing_month_label: billingMonthLabel,
    payment_month_label: paymentMonthLabel,
    due_date_label: dueDateOrdinal,
    date_issued: new Date(invoice.created_at).toISOString().slice(0, 10),
    previous_reading: Number(invoice.previous_reading).toFixed(2),
    current_reading: Number(invoice.current_reading).toFixed(2),
    units_used: unitsUsed.toFixed(2),
    rate_per_unit: ratePerUnit.toFixed(2),
    water_bill: waterBill.toLocaleString('en-US', { minimumFractionDigits: 2 }),
    total_current_charges: totalCurrentCharges.toLocaleString('en-US', { minimumFractionDigits: 2 }),
    water_arrears: waterArrears.toLocaleString('en-US', { minimumFractionDigits: 2 }),
    total_previous_outstanding: totalPreviousOutstanding.toLocaleString('en-US', { minimumFractionDigits: 2 }),
    total_amount_payable: totalAmountPayable.toLocaleString('en-US', { minimumFractionDigits: 2 }),
    total_amount: totalAmountPayable.toLocaleString('en-US', { minimumFractionDigits: 2 }),
    status: invoice.status,
    status_class: statusClass,
    payment_terms: paymentTerms,
    mode_of_payment: modeOfPayment,
    notes_text: notesText,
  });
}

async function generateAndStoreWaterInvoice(id, actor) {
  try {
    const invoice = await store.getWaterInvoice(id);
    if (!invoice) return null;

    if (invoice.house_paybill_number) {
      try { invoice.house = await store.getHouse(invoice.house_paybill_number); } catch (_) {}
    }

    const filename = waterInvoiceDocumentName({
      wtrNumber: invoice.wtr_number,
      tenantName: invoice.tenant_name,
      houseName: invoice.property_name,
      unitCode: invoice.unit_label,
    });
    ensureDir();
    const html = buildWaterInvoiceHtml(invoice);
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    const doc = await store.createDocument({
      doc_type: 'water_invoice',
      doc_number: invoice.wtr_number,
      title: `Water Invoice ${invoice.wtr_number}`,
      filename,
      file_path: pdfPath,
      tenant_code: invoice.tenant_code,
      house_paybill_number: invoice.house_paybill_number || null,
      property_name: invoice.property_name || null,
      unit_label: invoice.unit_label || null,
      amount: invoice.total_amount,
      doc_date: invoice.due_date || new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });

    return await registerInvoice(doc, {
      document_id: doc ? doc.id : null,
      invoice_number: invoice.wtr_number,
      invoice_type: 'water',
      generated_by: actor || null,
      tenant_code: invoice.tenant_code,
      tenant_name: invoice.tenant_name,
      property_name: invoice.property_name,
      house_paybill_number: invoice.house_paybill_number || null,
      unit_label: invoice.unit_label || null,
      amount: invoice.total_amount,
    });
  } catch (err) {
    console.error('[Documents] Water invoice generation failed:', err.message);
    return null;
  }
}

// ─── Water Bill Report (read-only reporting PDF) ────────────────────────────

function buildWaterBillReportHtml(report) {
  const fmt = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2 });
  const rowsHtml = (report.rows || []).map((r) => {
    const vacant = r.occupancy === 'Vacant';
    const note = vacant && r.usage_note
      ? `<div class="usage-note">${esc(r.usage_note)}</div>` : '';
    return `<tr class="${vacant ? 'vacant' : ''}">`
      + `<td><strong>${esc(r.unit || '')}</strong></td>`
      + `<td>${vacant ? '—' : esc(r.tenant_name || '')}</td>`
      + `<td>${vacant ? 'Vacant' + note : 'Occupied'}</td>`
      + `<td class="num">${Number(r.previous_reading || 0).toFixed(1)}</td>`
      + `<td class="num">${Number(r.current_reading || 0).toFixed(1)}</td>`
      + `<td class="num">${Number(r.consumption || 0).toFixed(1)}</td>`
      + `<td class="num">${Number(r.rate_per_unit || 0).toFixed(2)}</td>`
      + `<td class="num"><strong>${fmt(r.water_charge)}</strong></td>`
      + `</tr>`;
  }).join('') || '<tr><td colspan="8" style="text-align:center;">No units found.</td></tr>';
  const t = report.totals || {};
  const generated = new Date(report.generated_at || Date.now());
  const generatedDate = `${String(generated.getDate()).padStart(2, '0')} ${generated.toLocaleString('en-US', { month: 'long' })} ${generated.getFullYear()}`;
  return renderTemplate('water_bill_report.html', {
    property_name: report.property_name || '',
    billing_month_label: report.billing_month_label || '',
    water_rate_label: `KES ${Number(report.water_rate || 0).toFixed(2)} / unit`,
    generated_date: generatedDate,
    rows_html: rowsHtml,
    total_units: t.total_units ?? 0,
    occupied_units: t.occupied_units ?? 0,
    vacant_units: t.vacant_units ?? 0,
    total_consumption: Number(t.total_consumption || 0).toFixed(1),
    total_water_charges: fmt(t.total_water_charges),
  });
}

async function generateWaterBillReportPdf(report, actor) {
  try {
    const safe = (s) => String(s || 'property').replace(/[^a-zA-Z0-9-_]+/g, '_').slice(0, 40);
    const filename = `WATER-BILL-REPORT-${safe(report.property_name)}-${report.billing_month}.pdf`;
    ensureDir();
    const html = buildWaterBillReportHtml(report);
    // 8-column table: landscape keeps every column readable without shrinking.
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename, { landscape: true });
    return { file_path: pdfPath, filename };
  } catch (err) {
    console.error('[Documents] Water bill report generation failed:', err.message);
    return null;
  }
}

// ─── Enhanced Monthly Report PDF (twin of the Excel workbook) ────────────────
// Same data source (buildEnhancedMonthlyReport + deriveFigures), so figures
// always match the Excel download for the same period/property.

function buildEnhancedMonthlyReportHtml(data, f, meta = {}) {
  const fmt = (n) => KESNum(n);
  const pctLabel = (x) => (Number(x || 0) * 100).toFixed(1) + '%';

  const statusCell = (status) => {
    const cls = status === 'CLEARED' ? 'st-cleared'
      : status === 'PARTIALLY PAID' ? 'st-partial'
      : status === 'UNPAID' ? 'st-unpaid'
      : status === 'OVERPAYMENT' ? 'st-over' : '';
    return `<span class="st ${cls}">${esc(status || '')}</span>`;
  };

  const unitsRows = (data.units || []).map((u) => {
    const rowCls = u.status === 'VACANT' ? 'vacant' : u.status === 'BOOKED' ? 'booked' : '';
    const tenantName = u.status === 'VACANT' ? '<em>&mdash; VACANT &mdash;</em>' : esc(u.tenant_name || '');
    // Same order as the Excel Enhanced sheet: specified financial columns
    // first, tenant identity and Deposit retained afterwards (never in Due).
    return `<tr class="${rowCls}">`
      + `<td><strong>${esc(u.unit_number || '')}</strong></td>`
      + `<td class="num">${fmt(u.water)}</td>`
      + `<td class="num">${fmt(u.garbage)}</td>`
      + `<td class="num">${fmt(u.penalty)}</td>`
      + `<td class="num">${fmt(u.monthly_rent)}</td>`
      + `<td class="num">${fmt(u.balance_bf)}</td>`
      + `<td class="num">${fmt(u.rent_due)}</td>`
      + `<td class="num">${fmt(u.rent_paid)}</td>`
      + `<td>${esc(u.receipt_no || '').replace(/\n/g, '<br>')}</td>`
      + `<td>${esc(u.transaction_ref || '').replace(/\n/g, '<br>')}</td>`
      + `<td>${esc(u.payment_date || '').replace(/\n/g, '<br>')}</td>`
      + `<td class="num">${fmt(u.balance)}</td>`
      + `<td>${statusCell(u.status)}</td>`
      + `<td>${tenantName}</td>`
      + `<td>${esc(u.telephone || '')}</td>`
      + `<td class="num">${fmt(u.deposit)}</td>`
      + `</tr>`;
  }).join('') || '<tr><td colspan="16" class="empty-note">No unit records for this period.</td></tr>';

  const sum = (key) => (data.units || []).reduce((s, u) => s + Number(u[key] || 0), 0);
  const unitsTotals = `<tr class="totals">`
    + `<td>TOTALS (${(data.units || []).length} units)</td>`
    + `<td class="num">${fmt(sum('water'))}</td>`
    + `<td class="num">${fmt(sum('garbage'))}</td>`
    + `<td class="num">${fmt(sum('penalty'))}</td>`
    + `<td class="num">${fmt(sum('monthly_rent'))}</td>`
    + `<td class="num">${fmt(sum('balance_bf'))}</td>`
    + `<td class="num">${fmt(sum('rent_due'))}</td>`
    + `<td class="num">${fmt(sum('rent_paid'))}</td>`
    + `<td colspan="3"></td>`
    + `<td class="num">${fmt(sum('balance'))}</td>`
    + `<td></td>`
    + `<td colspan="2"></td>`
    + `<td class="num">${fmt(sum('deposit'))}</td>`
    + `</tr>`;

  const workRows = (data.work_summary || []).map((w) => `
    <tr>
      <td>${esc(w.wo_number || '')}</td>
      <td>${esc(w.unit || '')}</td>
      <td>${esc(w.tenant || '')}</td>
      <td>${esc(w.problem || '')}</td>
      <td>${esc(w.work_done || '')}</td>
      <td class="num">${fmt(w.material_cost)}</td>
      <td class="num">${fmt(w.labour_cost)}</td>
      <td class="num">${fmt(w.total_cost)}</td>
      <td>${esc(w.responsible_party || '')}</td>
      <td class="num">${fmt(w.amount_recovered)}</td>
      <td>${esc(w.status || '')}</td>
    </tr>`).join('') || '<tr><td colspan="11" class="empty-note">No work orders for this period.</td></tr>';
  const workList = data.work_summary || [];
  const workTotals = workList.length ? `<tr class="totals">`
    + `<td colspan="5">TOTAL</td>`
    + `<td class="num">${fmt(workList.reduce((s, w) => s + Number(w.material_cost || 0), 0))}</td>`
    + `<td class="num">${fmt(workList.reduce((s, w) => s + Number(w.labour_cost || 0), 0))}</td>`
    + `<td class="num">${fmt(workList.reduce((s, w) => s + Number(w.total_cost || 0), 0))}</td>`
    + `<td colspan="2"></td>`
    + `<td class="num">${fmt(workList.reduce((s, w) => s + Number(w.amount_recovered || 0), 0))}</td>`
    + `<td></td>`
    + `</tr>` : '';

  // ── Payment history (complete transaction log, static for PDF) ───────────
  // Every genuine payment behind the consolidated figures — actual date,
  // receipt, reference, amount and allocation. Mirrors the Excel Payment
  // History sheet so PDF and workbook always agree.
  const allPays = [];
  for (const u of (data.units || [])) {
    for (const p of (u.payments || [])) allPays.push({ u, p });
  }
  const paymentRows = allPays.map(({ u, p }) => `
    <tr>
      <td><strong>${esc(u.unit_number || '')}</strong></td>
      <td>${esc(u.tenant_name || '')}</td>
      <td>${esc(p.payment_date ? String(p.payment_date).slice(0, 10) : '')}</td>
      <td>${esc(p.receipt_number || '')}</td>
      <td>${esc(p.transaction_ref || '')}</td>
      <td class="num">${fmt(p.amount)}</td>
      <td class="num">${fmt(p.alloc_rent)}</td>
      <td class="num">${fmt(p.alloc_garbage)}</td>
      <td class="num">${fmt(p.alloc_water)}</td>
      <td class="num">${fmt(p.alloc_penalty)}</td>
      <td class="num">${fmt(p.alloc_deposit)}</td>
      <td class="num">${fmt(p.alloc_arrears)}</td>
      <td class="num">${fmt(p.charge_allocated)}</td>
      <td>${esc(p.payment_mode || '')}</td>
      <td>${esc(p.status || '')}</td>
      <td class="num">${fmt(p.qualifying_amount)}</td>
    </tr>`).join('') || '<tr><td colspan="16" class="empty-note">No payments recorded for this period.</td></tr>';
  const paymentTotals = allPays.length ? `<tr class="totals">`
    + `<td colspan="5">TOTAL (${allPays.length} payments)</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.amount || 0), 0))}</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.alloc_rent || 0), 0))}</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.alloc_garbage || 0), 0))}</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.alloc_water || 0), 0))}</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.alloc_penalty || 0), 0))}</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.alloc_deposit || 0), 0))}</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.alloc_arrears || 0), 0))}</td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.charge_allocated || 0), 0))}</td>`
    + `<td colspan="2"></td>`
    + `<td class="num">${fmt(allPays.reduce((s, { p }) => s + Number(p.qualifying_amount || 0), 0))}</td>`
    + `</tr>` : '';

  // Unit-record vs configured-units mismatch (single-property runs only) —
  // surfaces instead of silently showing inconsistent occupancy.
  const s = data.summary || {};
  const integrityNotes = [];
  if (s.configured_units != null && Number(s.configured_units) !== Number(s.total_units || 0)) {
    integrityNotes.push(`&#9888; Unit records vs configured: ${Number(s.total_units || 0)} records vs ${Number(s.configured_units)} configured units &mdash; investigate (see Unit Integrity Audit).`);
  }
  const sequenceIssues = (data.unit_sequence_audit && data.unit_sequence_audit.issues) || [];
  for (const issue of sequenceIssues.slice(0, 12)) {
    integrityNotes.push(`&#9888; ${esc(issue.type)}: ${esc(issue.property)} / ${esc(issue.unit)} &mdash; ${esc(issue.reason)}`);
  }
  if (sequenceIssues.length > 12) {
    integrityNotes.push(`&#9888; ${sequenceIssues.length - 12} further unit-sequence verification flags are available in the report data.`);
  }
  const integrityNote = integrityNotes.length
    ? `<div class="integrity-note">${integrityNotes.join('<br>')}</div>`
    : '';

  const generated = new Date(data.generated_at || Date.now());
  const generatedDate = `${String(generated.getDate()).padStart(2, '0')} ${generated.toLocaleString('en-US', { month: 'long' })} ${generated.getFullYear()}`;

  return renderTemplate('enhanced_monthly_report.html', {
    month_label: meta.monthLabel || data.period || '',
    property_label: meta.propertyLabel || '',
    total_units: s.total_units ?? 0,
    occupied_units: s.occupied_units ?? 0,
    vacant_units: s.vacant_units ?? 0,
    booked_units: s.booked_units ?? 0,
    occupancy_pct: pctLabel(f.occupancy),
    integrity_note: integrityNote,
    rent_expected: fmt(f.rentExpected),
    rent_collected: fmt(f.rentCollected),
    rent_outstanding: fmt(f.outstanding),
    rent_collection_pct: pctLabel(f.rentCollection),
    water_billed: fmt(f.waterBilled),
    water_collected: fmt(f.waterCollected),
    garbage_billed: fmt(f.garbageBilled),
    garbage_collected: fmt(f.garbageCollected),
    penalty_billed: fmt(f.penaltyBilled),
    penalty_collected: fmt(f.penaltyCollected),
    opening_arrears: fmt(f.openingArrears),
    opening_advance: fmt(f.openingAdvance),
    gross_collected: fmt(f.gross),
    commission_total: fmt(f.commissionTotal),
    work_expenses: fmt(f.woExpenses),
    net_income: fmt(f.net),
    units_rows_html: unitsRows,
    units_totals_html: unitsTotals,
    payment_rows_html: paymentRows,
    payment_totals_html: paymentTotals,
    work_rows_html: workRows,
    work_totals_html: workTotals,
    generated_date: generatedDate,
    generated_by: esc(meta.actor || 'system'),
    generated_time: generated.toLocaleString('en-KE'),
  });
}

async function generateEnhancedMonthlyReportPdf(data, f, meta = {}) {
  try {
    const safe = (s) => String(s || 'All_Properties').replace(/[^a-zA-Z0-9-_]+/g, '_').slice(0, 40);
    const filename = `ENHANCED-MONTHLY-REPORT-${data.period || ''}-${safe(data.property_name)}.pdf`;
    ensureDir();
    const html = buildEnhancedMonthlyReportHtml(data, f, meta);
    // 15-column unit table: landscape keeps every column readable.
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename, { landscape: true });
    return { file_path: pdfPath, filename };
  } catch (err) {
    console.error('[Documents] Enhanced monthly report PDF generation failed:', err.message);
    return null;
  }
}

function parseItems(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return [];
    }
  }
  return [];
}

function maintenanceItemsRows(items) {
  if (!items || !items.length) {
    return '<tr><td colspan="10" class="empty-note">No work items.</td></tr>';
  }
  return items.map((it, idx) => {
    const labour = Number(it.labour_cost || 0);
    const material = Number(it.material_cost || 0);
    return `
      <tr>
        <td>${idx + 1}</td>
        <td>${it.unit_code || ''}</td>
        <td>${it.problem || ''}<br><span style="color:#555;font-size:9px;">${it.work_required || ''}</span></td>
        <td>${it.work_done || ''}</td>
        <td>${it.materials || ''}</td>
        <td>${it.priority || 'Medium'}</td>
        <td>${it.status || 'Pending'}</td>
        <td style="text-align: right;">KES ${KES(labour)}</td>
        <td style="text-align: right;">KES ${KES(material)}</td>
        <td style="text-align: right;">KES ${KES(labour + material)}</td>
      </tr>
    `;
  }).join('');
}

function workOrderItemsRows(items) {
  if (!items || !items.length) {
    return '<tr><td colspan="7" class="empty-note">No work items.</td></tr>';
  }
  return items.map((it, idx) => {
    const cost = Number(it.material_cost || 0) + Number(it.labour_cost || 0);
    return `
      <tr>
        <td>${idx + 1}</td>
        <td>${it.unit_code || ''}</td>
        <td>${it.problem || ''}<br><span style="color:#555;font-size:9px;">${it.work_required || ''}</span></td>
        <td>${it.work_done || ''}</td>
        <td>${it.materials || ''}</td>
        <td>${it.status || 'Pending'}</td>
        <td style="text-align: right;">KES ${KES(cost)}</td>
      </tr>
    `;
  }).join('');
}

function partyClass(p) {
  const s = String(p || '').toLowerCase();
  if (s.includes('tenant'))   return 'tenant';
  if (s.includes('management') || s.includes('owner')) return 'mgmt';
  if (s.includes('shared'))   return 'shared';
  return 'pending';
}

function KESNum(n) {
  return Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 });
}

/**
 * Group work-order items by unit_code and render as a series of cards,
 * each with a unit header and a table of issues (Issue | Responsible Party |
 * Cost).  This matches the professional unit-by-unit format requested by
 * management.
 */
function workOrderItemsGroupedHtml(items) {
  // Kept for backward compatibility; superseded by workOrderItemsRegisterHtml.
  return workOrderItemsRegisterHtml(items);
}

/**
 * Build the complete issue register table for the Work Order PDF.
 * Columns: Issue No. | Unit | Problem | Repair Required | Materials | Responsible Party | Material Cost | Labour Cost | Total Cost | Status
 * Issues are grouped visually by unit with a unit header row spanning all columns.
 */
function workOrderItemsRegisterHtml(items) {
  if (!items || !items.length) {
    return '<table><tr><td colspan="10" class="empty-note">No issues reported.</td></tr></table>';
  }

  let html = '<table>';
  html += '<thead><tr>';
  html += '<th style="width:30px">#</th>';
  html += '<th style="width:50px">Unit</th>';
  html += '<th>Problem</th>';
  html += '<th>Repair Required</th>';
  html += '<th>Materials</th>';
  html += '<th style="width:90px">Responsible Party</th>';
  html += '<th style="width:70px" class="cost-cell">Mat. Cost</th>';
  html += '<th style="width:65px" class="cost-cell">Labour</th>';
  html += '<th style="width:75px" class="cost-cell">Total Cost</th>';
  html += '<th style="width:70px">Status</th>';
  html += '</tr></thead>';
  html += '<tbody>';

  let currentUnit = '';
  for (const it of items) {
    const unit = String(it.unit_code || '').trim() || 'Unassigned';
    if (unit !== currentUnit) {
      currentUnit = unit;
      html += `<tr><td colspan="10" style="background:#e8eef6;font-weight:700;color:#1a4b8c;padding:6px 8px;font-size:11px;border-bottom:2px solid #1a4b8c;">${esc(unit)}</td></tr>`;
    }

    const matCost = Number(it.material_cost || 0);
    const labourCost = Number(it.labour_cost || 0);
    const totalCost = matCost + labourCost;
    const party = it.responsible_party || 'Pending Assessment';
    const status = it.status || 'Pending';
    const issueNo = it.issue_no || '';

    // Materials display: structured list or text fallback
    let matDisplay = '';
    if (Array.isArray(it.materials) && it.materials.length) {
      matDisplay = it.materials.map(m => {
        const qty = Number(m.quantity || 0);
        const name = esc(m.name || '');
        return qty > 1 ? `${name} (×${qty})` : name;
      }).filter(Boolean).join('<br>');
    } else if (it.material_names) {
      matDisplay = esc(it.material_names);
    } else if (typeof it.materials === 'string') {
      matDisplay = esc(it.materials);
    }

    html += '<tr>';
    html += `<td>${issueNo}</td>`;
    html += `<td>${esc(it.unit_code || '')}</td>`;
    html += `<td>${esc(it.problem || '')}</td>`;
    html += `<td>${esc(it.work_required || '')}</td>`;
    html += `<td class="materials-cell">${matDisplay || '—'}</td>`;
    const mgmtNote = it.mgmt_note ? `<br><span style="font-size:8.5px;color:#666;font-style:italic;">${esc(it.mgmt_note)}</span>` : '';
    html += `<td><span class="party-tag ${partyClass(party)}">${esc(party)}</span>${mgmtNote}</td>`;
    html += `<td class="cost-cell">${matCost > 0 ? KESNum(matCost) : '—'}</td>`;
    html += `<td class="cost-cell">${labourCost > 0 ? KESNum(labourCost) : '—'}</td>`;
    html += `<td class="cost-cell" style="font-weight:600;">${totalCost > 0 ? KESNum(totalCost) : '—'}</td>`;
    html += `<td><span class="status-tag ${statusClass(status)}">${esc(status)}</span></td>`;
    html += '</tr>';
  }

  html += '</tbody></table>';
  return html;
}

function statusClass(s) {
  const sl = String(s || '').toLowerCase();
  if (sl.includes('completed') || sl.includes('paid')) return 'completed';
  if (sl.includes('progress') || sl.includes('assigned') || sl.includes('approved')) return 'in-progress';
  if (sl.includes('charged')) return 'charged';
  return 'pending';
}

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function notesHtml(notes) {
  if (!notes) return '';
  return `
    <div class="note-box" style="border-color:#1a4b8c;background:#eef3fb;color:#1a4b8c;">
      <strong>Notes:</strong> ${notes}
    </div>`;
}

function buildMaintenanceInvoiceHtml(mnt) {
  const items = parseItems(mnt.items);
  const labourTotal = mnt.labour_total != null ? Number(mnt.labour_total) : items.reduce((s, it) => s + Number(it.labour_cost || 0), 0);
  const materialTotal = mnt.material_total != null ? Number(mnt.material_total) : items.reduce((s, it) => s + Number(it.material_cost || 0), 0);
  const grandTotal = mnt.grand_total != null ? Number(mnt.grand_total) : labourTotal + materialTotal;

  return renderTemplate('maintenance_invoice.html', {
    date: formatDate(new Date(), { monthFull: true }),
    mnt_number: mnt.mnt_number || '',
    property_name: mnt.property_name || '',
    house_paybill: mnt.house_paybill_number || '—',
    unit_codes: mnt.unit_codes || '—',
    caretaker_name: mnt.caretaker_name || '—',
    date_reported: formatDate(mnt.date_reported),
    date_work_started: formatDate(mnt.date_work_started),
    date_completed: formatDate(mnt.date_completed),
    status: mnt.status || 'Pending',
    items_html: maintenanceItemsRows(items),
    technician_name: mnt.technician_name || '—',
    technician_phone: mnt.technician_phone || '—',
    subtotal: KES(grandTotal).replace('KES ', ''),
    labour_total: KES(labourTotal).replace('KES ', ''),
    material_total: KES(materialTotal).replace('KES ', ''),
    grand_total: KES(grandTotal).replace('KES ', ''),
    notes_html: notesHtml(mnt.notes),
    payment_instructions: 'Settlement of this maintenance invoice is handled by property management. For enquiries contact the caretaker or management office.',
  });
}

async function generateAndStoreMaintenanceInvoice(id, actor) {
  try {
    const mnt = await store.getMaintenanceInvoice(id);
    if (!mnt) return null;

    const filename = maintenanceInvoiceDocumentName({
      mntNo: mnt.mnt_number,
      houseName: mnt.property_name,
      unitCodes: mnt.unit_codes,
    });
    ensureDir();
    const html = buildMaintenanceInvoiceHtml(mnt);
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    const doc = await store.createDocument({
      doc_type: 'maintenance_invoice',
      doc_number: mnt.mnt_number,
      title: `Maintenance Invoice ${mnt.mnt_number}`,
      filename,
      file_path: pdfPath,
      tenant_code: null,
      house_paybill_number: mnt.house_paybill_number || null,
      property_name: mnt.property_name || null,
      unit_label: mnt.unit_codes || null,
      amount: mnt.grand_total,
      doc_date: mnt.date_reported || new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });

    return await registerInvoice(doc, {
      document_id: doc ? doc.id : null,
      invoice_number: mnt.mnt_number,
      invoice_type: 'maintenance',
      generated_by: actor || null,
      tenant_code: null,
      tenant_name: null,
      property_name: mnt.property_name,
      house_paybill_number: mnt.house_paybill_number || null,
      unit_label: mnt.unit_codes || null,
      amount: mnt.grand_total,
    });
  } catch (err) {
    console.error('[Documents] Maintenance invoice generation failed:', err.message);
    return null;
  }
}

function buildWorkOrderHtml(wo) {
  const items = parseItems(wo.items);
  const totalMaterialCost = items.reduce((s, it) => s + Number(it.material_cost || 0), 0);
  const totalLabourCost = items.reduce((s, it) => s + Number(it.labour_cost || 0), 0);
  const totalCost = wo.total_cost != null
    ? Number(wo.total_cost)
    : totalMaterialCost + totalLabourCost;

  return renderTemplate('work_order.html', {
    date: formatDate(new Date(), { monthFull: true }),
    wo_number: wo.wo_number || '',
    property_name: wo.property_name || '',
    house_paybill: wo.house_paybill_number || '—',
    unit_codes: wo.unit_codes || '—',
    caretaker_name: wo.caretaker_name || '—',
    date_requested: formatDate(wo.date_requested),
    date_work_started: formatDate(wo.date_work_started),
    date_completed: formatDate(wo.date_completed),
    priority: wo.priority || 'Medium',
    priority_class: (wo.priority || 'Medium') === 'High' ? 'warn' : 'good',
    technician_name: wo.technician_name || '—',
    technician_phone: wo.technician_phone || '—',
    date_assigned: formatDate(wo.date_assigned),
    expected_completion: formatDate(wo.expected_completion),
    items_register_html: workOrderItemsRegisterHtml(items),
    total_material_cost: KESNum(totalMaterialCost),
    total_labour_cost: KESNum(totalLabourCost),
    total_cost: KESNum(totalCost),
    labour_involved: wo.labour_involved || '—',
    notes_html: notesHtml(wo.notes),
    payment_instructions: 'This work order authorizes the listed repairs. The corresponding maintenance invoice is raised on completion.',
  });
}

async function generateAndStoreWorkOrder(id) {
  try {
    const wo = await store.getWorkOrder(id);
    if (!wo) return null;

    const filename = workOrderDocumentName({
      woNo: wo.wo_number,
      houseName: wo.property_name,
      unitCodes: wo.unit_codes,
    });
    ensureDir();
    const html = buildWorkOrderHtml(wo);
    // 10-column issue register: landscape keeps every column legible.
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename, { landscape: true });

    return await store.createDocument({
      doc_type: 'work_order',
      doc_number: wo.wo_number,
      title: `Work Order ${wo.wo_number}`,
      filename,
      file_path: pdfPath,
      tenant_code: null,
      house_paybill_number: wo.house_paybill_number || null,
      property_name: wo.property_name || null,
      unit_label: (wo.unit_codes || '').slice(0, 64) || null,
      amount: wo.total_cost,
      doc_date: wo.date_requested || new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });
  } catch (err) {
    console.error('[Documents] Work order generation failed:', err.message);
    return null;
  }
}

function buildSalaryInvoiceHtml(record, payments) {
  const totalPayable = Number(record.expected_salary || 0) + Number(record.previous_balance || 0);
  const totalPaid = Number(record.total_paid || 0);
  const outstanding = Number(record.outstanding || 0);

  let paymentsSection = '';
  if (payments && payments.length) {
    paymentsSection = '<div class="section-label">Payment History</div><table><thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Reference</th><th>Notes</th></tr></thead><tbody>';
    payments.forEach(p => {
      paymentsSection += `<tr><td>${formatDate(p.payment_date)}</td><td>KES ${KESNum(p.amount)}</td><td>${p.payment_method || '—'}</td><td>${p.reference || '—'}</td><td>${p.notes || '—'}</td></tr>`;
    });
    paymentsSection += '</tbody></table>';
  }

  return renderTemplate('salary_invoice.html', {
    date: formatDate(new Date(), { monthFull: true }),
    invoice_number: `SAL-${(record.salary_month || '').replace('-', '')}-${(record.employee_name || 'EMP').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6)}`,
    employee_name: record.employee_name || '',
    salary_month: record.salary_month || '',
    previous_balance: KESNum(record.previous_balance || 0),
    expected_salary: KESNum(record.expected_salary || 0),
    total_payable: KESNum(totalPayable),
    total_paid: KESNum(totalPaid),
    outstanding: KESNum(outstanding),
    status: record.status || 'Pending',
    payments_section: paymentsSection,
  });
}

async function generateAndStoreSalaryInvoice(recordId, actor) {
  try {
    const record = await store.getSalaryRecord(recordId);
    if (!record) return null;
    const payments = await store.getSalaryPayments(recordId);

    const filename = salaryInvoiceDocumentName({
      employeeName: record.employee_name,
      salaryMonth: record.salary_month,
    });
    ensureDir();
    const html = buildSalaryInvoiceHtml(record, payments);
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    const invoiceNumber = `SAL-${(record.salary_month || '').replace('-', '')}-${(record.employee_name || 'EMP').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6)}`;

    const doc = await store.createDocument({
      doc_type: 'salary_invoice',
      doc_number: invoiceNumber,
      title: `Salary Invoice - ${record.employee_name} (${record.salary_month})`,
      filename,
      file_path: pdfPath,
      tenant_code: null,
      house_paybill_number: null,
      property_name: null,
      unit_label: null,
      amount: Number(record.expected_salary || 0) + Number(record.previous_balance || 0),
      doc_date: new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });

    return { filename, pdfPath, doc, invoice_number: invoiceNumber };
  } catch (err) {
    console.error('[Documents] Salary invoice generation failed:', err.message);
    return null;
  }
}

function buildReimbursementInvoiceHtml(invoice, payments) {
  const totalPaid = Number(invoice.total_paid || 0);
  const outstanding = Number(invoice.outstanding || 0);
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const firstItem = items.length ? items[0] : {};
  const dynamicData = firstItem.materials ? (typeof firstItem.materials === 'string' ? JSON.parse(firstItem.materials || '{}') : firstItem.materials) : {};

  let paymentsSection = '';
  if (payments && payments.length) {
    paymentsSection = '<div class="section-label">Payment History</div><table><thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Reference</th><th>Notes</th></tr></thead><tbody>';
    payments.forEach(p => {
      paymentsSection += `<tr><td>${formatDate(p.payment_date)}</td><td>KES ${KESNum(p.amount)}</td><td>${p.payment_method || '—'}</td><td>${p.reference || '—'}</td><td>${p.notes || '—'}</td></tr>`;
    });
    paymentsSection += '</tbody></table>';
  }

  const staffName = dynamicData['mnt-person'] || firstItem.work_done || 'Staff';
  const purpose = firstItem.problem || 'Staff reimbursement';
  const totalOriginal = items.reduce((s, it) => s + Number(it.labour_cost || 0) + Number(it.material_cost || 0), 0);

  // Build per-plot expenses table
  let plotExpensesTable = '';
  if (items.length > 1) {
    let rows = '';
    items.forEach(it => {
      const mat = it.materials ? (typeof it.materials === 'string' ? JSON.parse(it.materials || '{}') : it.materials) : {};
      const plotName = mat.plot_name || mat.plot_paybill || it.unit_code || '—';
      const desc = mat.plot_description || it.problem || '—';
      const amt = Number(it.labour_cost || 0) + Number(it.material_cost || 0);
      rows += `<tr><td>${plotName}</td><td>${desc}</td><td style="text-align:right;">KES ${KESNum(amt)}</td></tr>`;
    });
    rows += `<tr style="font-weight:700;background:#f0f0ff;"><td colspan="2" style="text-align:right;">TOTAL</td><td style="text-align:right;">KES ${KESNum(totalOriginal)}</td></tr>`;
    plotExpensesTable = '<div style="margin-bottom:12px;"><div style="font-weight:700;font-size:12px;color:#1a4b8c;margin-bottom:6px;">PLOT EXPENSES BREAKDOWN</div><table><thead><tr><th>Plot / Property</th><th>Description</th><th style="text-align:right;">Amount (KES)</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  return renderTemplate('reimbursement_invoice.html', {
    date: formatDate(new Date(), { monthFull: true }),
    invoice_number: invoice.mnt_number || 'REIMB-000',
    employee_name: staffName,
    expense_date: formatDate(invoice.date_reported),
    property_name: invoice.property_name || 'All Properties',
    purpose: purpose,
    original_amount: KESNum(totalOriginal),
    previous_outstanding: KESNum(totalOriginal - totalPaid),
    total_paid: KESNum(totalPaid),
    outstanding: KESNum(outstanding),
    status: invoice.status || 'Pending Reimbursement',
    plot_expenses_table: plotExpensesTable,
    payments_section: paymentsSection,
  });
}

async function generateAndStoreReimbursementInvoice(invoiceId, actor) {
  try {
    const invoice = await store.getMaintenanceInvoice(invoiceId);
    if (!invoice) return null;
    const payments = await store.getExpensePayments(invoiceId);

    const filename = reimbursementInvoiceDocumentName({
      invoiceNo: invoice.mnt_number,
      employeeName: (invoice.items && invoice.items[0] ? (invoice.items[0].work_done || 'staff') : 'staff'),
    });
    ensureDir();
    const html = buildReimbursementInvoiceHtml(invoice, payments);
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    const doc = await store.createDocument({
      doc_type: 'reimbursement_invoice',
      doc_number: invoice.mnt_number,
      title: `Reimbursement Invoice ${invoice.mnt_number}`,
      filename,
      file_path: pdfPath,
      tenant_code: null,
      house_paybill_number: null,
      property_name: invoice.property_name || null,
      unit_label: null,
      amount: invoice.grand_total,
      doc_date: invoice.date_reported || new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });

    return { filename, pdfPath, doc, invoice_number: invoice.mnt_number };
  } catch (err) {
    console.error('[Documents] Reimbursement invoice generation failed:', err.message);
    return null;
  }
}

const MGMT_CATEGORY_LABELS = {
  petty_cash: 'Petty Cash',
  office_purchase: 'Office Purchase',
  administration: 'Administration',
  staff_reimbursement: 'Staff Reimbursement',
  property_maintenance: 'Property Maintenance',
  salary: 'Salary',
  other: 'Other Management Expense',
};

function buildExpenseInvoiceHtml(invoice, payments) {
  const item = Array.isArray(invoice.items) && invoice.items.length ? invoice.items[0] : {};
  const dynamicData = item.materials ? (typeof item.materials === 'string' ? JSON.parse(item.materials || '{}') : item.materials) : {};
  const category = item.work_required || 'other';
  const categoryLabel = MGMT_CATEGORY_LABELS[category] || category;
  const description = item.problem || 'Management expense';
  const totalAmount = Number(invoice.grand_total || 0);
  const totalPaid = Number(invoice.total_paid || 0) || 0;
  const outstanding = totalAmount - totalPaid;
  const source = (invoice.notes || '').startsWith('WO Source: ') ? 'Work Order' : 'Manual';
  const woRef = source === 'Work Order' ? (invoice.notes || '').replace('WO Source: ', '').split(' ')[0] : '';

  // Build dynamic fields HTML
  let dynamicFieldsHtml = '';
  const fieldEntries = Object.entries(dynamicData).filter(([k, v]) => v && k !== 'mnt-notes');
  if (fieldEntries.length) {
    dynamicFieldsHtml = fieldEntries.map(([k, v]) => {
      const label = k.replace(/^mnt-/, '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      return `<div class="info-box"><div class="label">${label}</div><div class="value">${escapeHtml ? v : v}</div></div>`;
    }).join('');
  }

  // Payments section
  let paymentsSection = '';
  if (payments && payments.length) {
    paymentsSection = '<div style="margin-top:12px;font-size:11px;font-weight:700;color:#1a4b8c;text-transform:uppercase;">Payment History</div><table><thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Reference</th><th>Notes</th></tr></thead><tbody>';
    payments.forEach(p => {
      paymentsSection += `<tr><td>${formatDate(p.payment_date)}</td><td>KES ${KESNum(p.amount)}</td><td>${p.payment_method || '—'}</td><td>${p.reference || '—'}</td><td>${p.notes || '—'}</td></tr>`;
    });
    paymentsSection += '</tbody></table>';
  }

  // Notes section
  let notesSection = '';
  const notes = dynamicData['mnt-notes'] || invoice.notes || '';
  if (notes) {
    notesSection = `<div style="margin-top:8px;padding:6px;border:1px solid #e5e7eb;border-radius:4px;font-size:10px;color:#555;"><strong>Notes:</strong> ${notes}</div>`;
  }

  return renderTemplate('expense_invoice.html', {
    date: formatDate(new Date(), { monthFull: true }),
    invoice_number: invoice.mnt_number || 'EXP-000',
    invoice_title: `${categoryLabel.toUpperCase()} INVOICE`,
    category: categoryLabel,
    expense_date: formatDate(invoice.date_reported),
    property_name: invoice.property_name || 'All Properties',
    source: woRef ? `Work Order (${woRef})` : source,
    dynamic_fields_html: dynamicFieldsHtml,
    total_amount: KESNum(totalAmount),
    total_paid: KESNum(totalPaid),
    outstanding: KESNum(outstanding),
    status: invoice.status || 'Pending',
    payments_section: paymentsSection,
    notes_section: notesSection,
  });
}

async function generateAndStoreExpenseInvoice(invoiceId, actor) {
  try {
    const invoice = await store.getMaintenanceInvoice(invoiceId);
    if (!invoice) return null;
    const payments = await store.getExpensePayments(invoiceId);

    const item = Array.isArray(invoice.items) && invoice.items.length ? invoice.items[0] : {};
    const category = item.work_required || 'other';

    const filename = expenseInvoiceDocumentName({
      invoiceNo: invoice.mnt_number,
      category,
    });
    ensureDir();
    const html = buildExpenseInvoiceHtml(invoice, payments);
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);

    const doc = await store.createDocument({
      doc_type: 'expense_invoice',
      doc_number: invoice.mnt_number,
      title: `${MGMT_CATEGORY_LABELS[category] || category} Invoice ${invoice.mnt_number}`,
      filename,
      file_path: pdfPath,
      tenant_code: null,
      house_paybill_number: null,
      property_name: invoice.property_name || null,
      unit_label: null,
      amount: invoice.grand_total,
      doc_date: invoice.date_reported || new Date().toISOString().slice(0, 10),
      reuse_invoice_doc: true,
    });

    return { filename, pdfPath, doc, invoice_number: invoice.mnt_number };
  } catch (err) {
    console.error('[Documents] Expense invoice generation failed:', err.message);
    return null;
  }
}

function buildManagementExpensesReportHtml(report) {
  const summary = report.summary || {};
  const expenses = report.expenses || [];
  const byCategory = report.by_category || {};
  const bySource = report.by_source || {};
  const salaryRecords = report.salary_records || [];

  // Category boxes
  const categoryBoxes = Object.entries(byCategory).map(([cat, amt]) =>
    `<div class="cat-box"><div class="cat-label">${cat}</div><div class="cat-value">KES ${Number(amt).toLocaleString('en-US', { minimumFractionDigits: 2 })}</div></div>`
  ).join('');

  // Property summary
  let propertySummarySection = '';
  if (summary.property_expenses > 0 || summary.general_expenses > 0) {
    propertySummarySection = `<div class="section-label">Property vs General</div>
    <div style="display:flex;gap:20px;margin-bottom:12px;font-size:11px;">
      <div><strong>Property Expenses:</strong> KES ${Number(summary.property_expenses || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</div>
      <div><strong>General/Office Expenses:</strong> KES ${Number(summary.general_expenses || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</div>
    </div>`;
  }

  // Expenses table
  let expensesHtml = '';
  let hasExpenses = false;
  if (expenses.length) {
    hasExpenses = true;
    expensesHtml = expenses.map(e => {
      const date = e.date_reported ? String(e.date_reported).slice(0, 10) : (e.date_month || '—');
      const srcBadge = e.source === 'Work Order' ? 'WO' : e.source === 'Salary' ? 'Salary' : 'Manual';
      return `<tr><td>${date}</td><td>${e.invoice_number || '—'}</td><td>${e.category || '—'}</td><td>${(e.description || '—').slice(0, 40)}</td><td>${e.property_name || e.employee || '—'}</td><td>${srcBadge}</td><td style="text-align:right">KES ${Number(e.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</td><td>${e.status || '—'}</td></tr>`;
    }).join('');
  }

  // Salary section
  let salarySection = '';
  if (salaryRecords.length) {
    salarySection = `<div class="section-label">Salary Records</div><table><thead><tr><th>Employee</th><th style="text-align:right">Expected</th><th style="text-align:right">Prev. Balance</th><th style="text-align:right">Paid</th><th style="text-align:right">Outstanding</th><th>Status</th></tr></thead><tbody>`;
    salaryRecords.forEach(s => {
      salarySection += `<tr><td>${s.employee || s.description || '—'}</td><td style="text-align:right">KES ${Number(s.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</td><td style="text-align:right">${s.previous_balance > 0 ? 'KES ' + Number(s.previous_balance).toLocaleString('en-US', { minimumFractionDigits: 2 }) : '—'}</td><td style="text-align:right;color:#059669">KES ${Number(s.total_paid || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</td><td style="text-align:right;color:${s.outstanding > 0 ? '#dc2626' : '#059669'}">${s.outstanding > 0 ? 'KES ' + Number(s.outstanding).toLocaleString('en-US', { minimumFractionDigits: 2 }) : '—'}</td><td>${s.status || '—'}</td></tr>`;
    });
    salarySection += '</tbody></table>';
  }

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    @import url('https://fonts.googleapis.com/css2?family=Roboto:wght@400;500;700&display=swap');
    body{font-family:'Roboto',sans-serif;margin:0;padding:22px;color:#333;background:white;font-size:11px}
    .header{display:flex;align-items:center;margin-bottom:10px}.header img{width:90px;object-fit:contain}
    .header-content{flex:1;text-align:center;padding-left:16px}
    .company-title{font-size:16px;font-weight:700;color:#1a4b8c;margin:0 0 3px 0}
    .company-slogan{font-size:9px;font-style:italic;color:#666;margin:0 0 3px 0}
    .company-details{font-size:9px;color:#555}
    .separator-bar{height:3px;background:#e31837;width:100%;margin:10px 0;position:relative}
    .separator-bar::after{content:'';position:absolute;top:3px;left:30%;right:0;height:3px;background:#111}
    .inv-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
    .inv-title{font-size:16px;font-weight:700;color:#1a4b8c}
    .inv-date{font-weight:700;font-size:12px}
    .inv-no-bar{display:inline-block;background:#e9f1fd;border:1px solid #bfd6f5;color:#1e3a8a;font-weight:700;font-size:12px;padding:5px 12px;border-radius:4px;margin-bottom:10px}
    .summary-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:14px}
    .summary-box{border:1px solid #dee2e6;border-radius:6px;padding:8px 10px;text-align:center}
    .summary-box .label{font-weight:700;font-size:9px;color:#666;text-transform:uppercase;margin-bottom:2px}
    .summary-box .value{font-size:14px;font-weight:700}
    .cyan{color:#0891b2}.green{color:#059669}.red{color:#dc2626}
    .section-label{font-size:12px;font-weight:700;color:#1a4b8c;margin:12px 0 6px 0;text-transform:uppercase;border-bottom:2px solid #1a4b8c;padding-bottom:3px}
    table{width:100%;border-collapse:collapse;margin-bottom:12px}
    th{background:#1a4b8c;color:white;text-align:left;padding:5px;font-size:10px}
    td{padding:4px 5px;border:1px solid #dee2e6;font-size:10px}
    tr:nth-child(even) td{background:#f8f9fa}
    .cat-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}
    .cat-box{border:1px solid #e5e7eb;border-radius:4px;padding:6px 8px;text-align:center}
    .cat-box .cat-label{font-size:9px;color:#666;text-transform:uppercase}
    .cat-box .cat-value{font-size:12px;font-weight:700;color:#333}
    .footer-bar{height:3px;background:#e31837;width:100%;margin:12px 0 6px 0;position:relative}
    .footer-bar::after{content:'';position:absolute;top:3px;left:30%;right:0;height:3px;background:#111}
    .footer-text{text-align:center;font-size:11px;color:#1a4b8c;font-weight:700}
    .footer-slogan{text-align:center;font-size:9px;font-style:italic;color:#555}
    .no-activity{text-align:center;color:#888;padding:10px;font-style:italic}
  </style></head><body>
  <div class="header"><img src="${readLogoBase64()}" alt="Logo"><div class="header-content"><h1 class="company-title">GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS</h1><p class="company-slogan">Find a Home. Leave the Management to Us</p><p class="company-details">Dealers in: Rent management, property and General Consultancy<br>Located in Ruiru, Juja | Tel: +254 702 705 821 | Email: jujaview@gmail.com</p></div></div>
  <div class="separator-bar"></div>
  <div class="inv-header"><div class="inv-title">MANAGEMENT EXPENSES REPORT</div><div class="inv-date"><span style="${DOC_STYLE_PH}">${escDocText(formatDate(new Date(), { monthFull: true }))}</span></div></div>
  <span class="inv-no-bar">REPORT PERIOD: <span style="${DOC_STYLE_PH}">${escDocText(report.month || 'All Time')}</span></span>
  <div class="summary-grid">
    <div class="summary-box"><div class="label">Total Incurred</div><div class="value cyan"><span style="${DOC_STYLE_PH}">KES ${Number(summary.total_incurred || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</span></div></div>
    <div class="summary-box"><div class="label">Total Paid</div><div class="value green"><span style="${DOC_STYLE_PH}">KES ${Number(summary.total_paid || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</span></div></div>
    <div class="summary-box"><div class="label">Outstanding</div><div class="value red"><span style="${DOC_STYLE_PH}">KES ${Number(summary.total_outstanding || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</span></div></div>
    <div class="summary-box"><div class="label">Total Expenses</div><div class="value"><span style="${DOC_STYLE_PH}">${expenses.length}</span></div></div>
  </div>
  ${propertySummarySection}
  <div class="section-label">Expenses by Category</div>
  <div class="cat-grid">${categoryBoxes || '<div class="no-activity">No category data</div>'}</div>
  <div class="section-label">Full Expense List</div>
  ${hasExpenses ? `<table><thead><tr><th>Date</th><th>Invoice #</th><th>Category</th><th>Description</th><th>Property</th><th>Source</th><th style="text-align:right">Amount</th><th>Status</th></tr></thead><tbody>${expensesHtml}</tbody></table>` : '<div class="no-activity">No expenses recorded for this period.</div>'}
  ${salarySection}
  <div style="margin:6px 0;line-height:1.5;">
    <div>For: GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS</div>
    <div>{{GEHM_STAMP_LINE}}</div>
  </div>
  <div class="footer-bar"></div>
  <div class="footer-text">Gutenberg Elite Home & Property Managements</div>
  <div class="footer-slogan">Find a Home. Leave the Management to Us</div>
  </body></html>`;
}

async function generateAndStoreManagementExpensesReport(reportData, actor) {
  try {
    const filename = `Management-Expenses-Report_${(reportData.month || 'all').replace(/[^A-Za-z0-9]/g, '-')}.pdf`;
    ensureDir();
    const html = buildManagementExpensesReportHtml(reportData);
    // Wide expense/salary tables: landscape keeps headings and figures clear.
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename, { landscape: true });

    const doc = await store.createDocument({
      doc_type: 'management_expenses_report',
      doc_number: `MER-${Date.now()}`,
      title: `Management Expenses Report — ${reportData.month || 'All Time'}`,
      filename,
      file_path: pdfPath,
      tenant_code: null,
      house_paybill_number: null,
      property_name: null,
      unit_label: null,
      amount: reportData.summary?.total_incurred || 0,
      doc_date: new Date().toISOString().slice(0, 10),
    });

    return { filename, pdfPath, doc };
  } catch (err) {
    console.error('[Documents] Management expenses report generation failed:', err.message);
    return null;
  }
}

// ============================================================
// STAFF ADVANCE INVOICE (Phase 6)
// ============================================================

function buildStaffAdvanceHtml(advance, payments) {
  const fs = require('fs');
  const path = require('path');
  const templatePath = path.join(__dirname, '..', 'templates', 'staff_advance_invoice.html');
  let html = fs.readFileSync(templatePath, 'utf8');
  html = html.replace('{{logo_base64}}', readLogoBase64());
  const formatKes = (v) => `KES ${Number(v || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  const statusBadge = (s) => {
    const cls = s === 'Fully Recovered' ? 'status-full' : s === 'Written Off' ? 'status-pending' : 'status-partial';
    return `<span class="status-badge ${cls}">${s || 'Pending'}</span>`;
  };
  const advanceNo = `ADV-${String(advance.id).padStart(5, '0')}`;
  const replacements = {
    '{{generatedDate}}': new Date().toLocaleDateString('en-KE', { year: 'numeric', month: 'long', day: 'numeric' }),
    '{{advanceNo}}': advanceNo,
    '{{employeeName}}': advance.employee_name || '',
    '{{personType}}': advance.person_type || 'Employee',
    '{{propertyName}}': advance.property_name || '—',
    '{{unitCode}}': advance.unit_code || '—',
    '{{dateAdvanced}}': advance.date_advanced ? new Date(advance.date_advanced).toLocaleDateString('en-KE') : '',
    '{{reason}}': advance.reason || '—',
    '{{recoveryMethod}}': (advance.recovery_method || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
    '{{expectedRecovery}}': advance.expected_recovery_month || '—',
    '{{amountAdvanced}}': formatKes(advance.amount),
    '{{amountRecovered}}': formatKes(advance.amount_recovered),
    '{{outstandingBalance}}': formatKes(advance.outstanding),
  };
  for (const [key, val] of Object.entries(replacements)) {
    html = html.split(key).join(styleDocValue(key.replace(/^\{\{|\}\}$/g, ''), val));
  }
  html = html.replace('{{{statusBadge}}}', statusBadge(advance.status));

  let paymentsHtml = '';
  if (payments && payments.length) {
    paymentsHtml = '<table><thead><tr><th>Date</th><th>Method</th><th>From</th><th>Ref</th><th style="text-align:right">Amount</th></tr></thead><tbody>';
    for (const p of payments) {
      const dt = p.payment_date ? new Date(p.payment_date).toLocaleDateString('en-KE') : '';
      const tm = p.payment_time ? ' ' + p.payment_time.slice(0, 5) : '';
      paymentsHtml += `<tr><td>${dt}${tm}</td><td>${p.payment_method || ''}</td><td>${p.sender_account || ''}</td><td>${p.reference || ''}</td><td style="text-align:right;font-weight:600;">${formatKes(p.amount)}</td></tr>`;
    }
    paymentsHtml += '</tbody></table>';
  } else {
    paymentsHtml = '<p style="color:#6c757d;font-style:italic;font-size:11px;">No recovery payments recorded yet.</p>';
  }
  html = html.replace('{{paymentsSection}}', paymentsHtml);

  if (advance.notes) {
    html = html.replace('{{notesSection}}', `<div class="section-label">Notes</div><div class="note-box" style="text-align:left;color:#333;background:#f8f9fa;border-color:#dee2e6;">${advance.notes}</div>`);
  } else {
    html = html.replace('{{notesSection}}', '');
  }
  return html;
}

async function generateAndStoreStaffAdvanceInvoice(advanceId) {
  const { query } = require('../config/database');
  const { staffAdvanceInvoiceDocumentName } = require('./docNames');
  try {
    const advRes = await query('SELECT * FROM staff_advances WHERE id = $1', [advanceId]);
    const advance = advRes.rows[0];
    if (!advance) throw new Error('Staff advance not found');
    const payRes = await query('SELECT * FROM staff_advance_payments WHERE staff_advance_id = $1 ORDER BY payment_date ASC', [advanceId]);
    const payments = payRes.rows;
    const html = buildStaffAdvanceHtml(advance, payments);
    const filename = staffAdvanceInvoiceDocumentName(advance.employee_name);
    ensureDir();
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
    const doc = await storeGeneratedPdf({ srcPath: pdfPath, filename, doc_type: 'staff_advance_invoice', doc_number: filename, title: `Staff Advance Invoice — ${advance.employee_name}`, reuse_invoice_doc: true });
    return { filename, pdfPath, doc };
  } catch (err) {
    console.error('[Documents] Staff advance invoice generation failed:', err.message);
    return null;
  }
}

// ============================================================
// EMPLOYEE RENT INVOICE (Phase 6)
// ============================================================

function buildEmployeeRentHtml(rent, payments) {
  const fs = require('fs');
  const path = require('path');
  const templatePath = path.join(__dirname, '..', 'templates', 'employee_rent_invoice.html');
  let html = fs.readFileSync(templatePath, 'utf8');
  const formatKes = (v) => `KES ${Number(v || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  const statusBadge = (s) => {
    const cls = s === 'Fully Paid' ? 'status-full' : s === 'Partially Paid' ? 'status-partial' : 'status-pending';
    return `<span class="status-badge ${cls}">${s || 'Pending'}</span>`;
  };
  const dueDay = rent.rent_due_day || 5;
  const period = rent.rent_period || '';
  const dueDateStr = period ? `${period}-${String(dueDay).padStart(2, '0')}` : '';
  const replacements = {
    '{{generatedDate}}': new Date().toLocaleDateString('en-KE', { year: 'numeric', month: 'long', day: 'numeric' }),
    '{{employeeName}}': rent.employee_name || '',
    '{{propertyUnit}}': `${rent.property_name || ''} / ${rent.unit_code || ''}`,
    '{{rentPeriod}}': rent.rent_period || '',
    '{{rentDueDate}}': dueDateStr,
    '{{monthlyRent}}': formatKes(rent.monthly_rent),
    '{{previousBalance}}': formatKes(rent.previous_balance),
    '{{monthlyRentVal}}': formatKes(rent.monthly_rent),
    '{{totalPaid}}': formatKes(rent.total_paid),
    '{{totalDeducted}}': formatKes(rent.total_deducted),
    '{{outstanding}}': formatKes(rent.outstanding),
  };
  for (const [key, val] of Object.entries(replacements)) {
    html = html.split(key).join(styleDocValue(key.replace(/^\{\{|\}\}$/g, ''), val));
  }
  html = html.replace('{{{statusBadge}}}', statusBadge(rent.status));

  let paymentsHtml = '';
  if (payments && payments.length) {
    paymentsHtml = '<table><thead><tr><th>Date</th><th>Method</th><th>Reference</th><th style="text-align:right">Amount</th></tr></thead><tbody>';
    for (const p of payments) {
      paymentsHtml += `<tr><td>${p.payment_date ? new Date(p.payment_date).toLocaleDateString('en-KE') : ''}</td><td>${p.payment_method || ''}</td><td>${p.reference || ''}</td><td style="text-align:right;font-weight:600;">${formatKes(p.amount)}</td></tr>`;
    }
    paymentsHtml += '</tbody></table>';
  } else {
    paymentsHtml = '<p style="color:#94a3b8;font-style:italic;">No payments recorded yet.</p>';
  }
  html = html.replace(/{{#if payments\.length}}[\s\S]*?{{\/if}}/, paymentsHtml);
  html = html.replace(/\{\{#each payments\}\}[\s\S]*?\{\{\/each\}\}/, '');

  if (rent.notes) {
    html = html.replace(/{{#if notes}}[\s\S]*?{{\/if}}/, `<div class="section-title">Notes</div><p style="font-size:13px;color:#475569;">${rent.notes}</p>`);
  } else {
    html = html.replace(/{{#if notes}}[\s\S]*?{{\/if}}/, '');
  }
  return html;
}

async function generateAndStoreEmployeeRentInvoice(rentId) {
  const { query } = require('../config/database');
  const { employeeRentInvoiceDocumentName } = require('./docNames');
  try {
    const rentRes = await query('SELECT * FROM employee_rent WHERE id = $1', [rentId]);
    const rent = rentRes.rows[0];
    if (!rent) throw new Error('Employee rent not found');
    const payRes = await query('SELECT * FROM employee_rent_payments WHERE employee_rent_id = $1 ORDER BY payment_date ASC', [rentId]);
    const payments = payRes.rows;
    const html = buildEmployeeRentHtml(rent, payments);
    const filename = employeeRentInvoiceDocumentName(rent.employee_name, rent.rent_period);
    ensureDir();
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
    const doc = await storeGeneratedPdf({ srcPath: pdfPath, filename, doc_type: 'employee_rent_invoice', doc_number: filename, title: `Employee Rent — ${rent.employee_name} (${rent.rent_period})`, reuse_invoice_doc: true });
    return { filename, pdfPath, doc };
  } catch (err) {
    console.error('[Documents] Employee rent invoice generation failed:', err.message);
    return null;
  }
}

// ─── Documents Hub letters (templates) ──────────────────────────────────────

// Native Puppeteer footer for official letters. It is byte-for-byte the same
// visible footer as letter.html (bars, wording, colours and "Page X of Y"),
// but Chromium reserves the bottom margin for it on EVERY page. The old
// position:fixed copy is hidden in print so it can never paint over body text.
const LETTER_FOOTER_TEMPLATE =
  '<div style="box-sizing:border-box;width:100%;padding:0 22px 10px 22px;font-family:Roboto,Arial,sans-serif;">' +
    '<div style="height:3px;width:100%;background:#e31837;position:relative;">' +
      '<div style="position:absolute;top:3px;left:30%;right:0;height:3px;background:#111;"></div>' +
    '</div>' +
    '<div style="text-align:center;font-size:10px;font-weight:700;color:#1a4b8c;line-height:1.25;margin-top:6px;">Gutenberg Elite Home &amp;Property managements</div>' +
    '<div style="text-align:center;font-size:8px;font-style:italic;color:#666;line-height:1.25;">Find a Home. Leave the managements to Us.</div>' +
    '<div style="text-align:right;font-size:8px;color:#888;line-height:1.25;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>' +
  '</div>';

function buildLetterHtml({ subject, recipientBlock, dateLine, refNo, bodyHtml, senderName, senderTitle }) {
  // Pre-assigned authorized signature: image marker resolves here and the
  // printed name becomes the holder's (not the generating operator's).
  // Unconfigured → byte-identical legacy behavior.
  const { applySignatureMarkers, getActiveSignature } = require('./officialSignature');
  const sig = getActiveSignature();
  const html = renderTemplate('letter.html', {
    subject: subject || '',
    recipient_block: recipientBlock || '',
    date_line: dateLine || '',
    ref_no: refNo || '',
    body_html: bodyHtml || '',
    sender_name: (sig ? sig.holderName : senderName) || 'Management',
    sender_title: senderTitle || 'Property Manager',
  });
  return applySignatureMarkers(html);
}

async function generateLetterPdfFile({ docNumber, subject, recipientBlock, bodyHtml, senderName, senderTitle, templateKey, dateLine }) {
  const safeKey = String(templateKey || 'letter').replace(/[^a-zA-Z0-9-_]+/g, '_').slice(0, 30);
  const filename = `${docNumber}_${safeKey}.pdf`;
  ensureDir();
  const html = buildLetterHtml({
    subject, recipientBlock,
    dateLine: dateLine || new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' }),
    refNo: docNumber,
    bodyHtml, senderName, senderTitle,
  });
  // 22 mm bottom margin reserves the repeating official footer on every
  // page. No body line can be hidden beneath it, regardless of how many pages
  // a detailed notice spans.
  const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename, {
    margin: { top: '10mm', bottom: '22mm', left: '10mm', right: '10mm' },
    footerTemplate: LETTER_FOOTER_TEMPLATE,
  });
  return { file_path: pdfPath, filename };
}

// ─── Landlord commission invoice + per-property statement ───────────────────
function buildCommissionInvoiceHtml(invoice, landlord, house) {
  const monthLabel = (() => {
    const [y, m] = String(invoice.billing_month || '').split('-').map(Number);
    if (!y || !m) return invoice.billing_month || '';
    return new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  })();
  const fmtK = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const payableClass = Number(invoice.total_payable) > 0 ? 'warn' : 'good';
  return renderTemplate('commission_invoice.html', {
    invoice_number: invoice.invoice_number,
    invoice_date: new Date(invoice.created_at).toISOString().slice(0, 10),
    due_date: invoice.due_date
      ? new Date(invoice.due_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' })
      : 'As per agreement',
    landlord_name: landlord?.name || '',
    landlord_phone: landlord?.phone || '—',
    property_name: house?.house_name || invoice.house_paybill_number,
    house_paybill: invoice.house_paybill_number,
    billing_month_label: monthLabel,
    rent_collected: fmtK(invoice.rent_collected),
    commission_rate: Number(invoice.commission_rate || 0).toFixed(2),
    commission_amount: fmtK(invoice.commission_amount),
    previous_balance: fmtK(invoice.previous_balance),
    payments_applied: fmtK(invoice.payments_applied),
    current_amount_payable: fmtK(invoice.total_payable),
    total_outstanding_balance: fmtK(invoice.total_payable),
    payable_class: payableClass,
    payment_instructions: (() => {
      const method = String(invoice.payment_method || '').toLowerCase();
      const number = invoice.payment_number || '';
      const account = invoice.payment_account_name || landlord?.name || 'LANDLORD';
      const bank = invoice.payment_bank_name || '';
      const tail = ` - quote invoice ${invoice.invoice_number}. Bank transfers are also accepted; contact management for details.`;
      if (method === 'till') {
        return `Payment Method: Buy Goods Till ${number || '123456'} (Gutenberg Elite), Account Name: ${account}${tail}`;
      }
      if (method === 'send_money') {
        return `Payment Method: M-PESA Send Money to ${number || landlord?.mpesa_number || ''} (${account})${tail}`;
      }
      if (method === 'bank') {
        return `Payment Method: Bank Transfer${bank ? ` - ${bank}` : ''}, Account Number: ${number || landlord?.bank_account || ''}, Account Name: ${account}${tail}`;
      }
      return `Payment Method: M-PESA Paybill ${number || '4086873'} (Gutenberg Elite), Account Number: ${account}${tail}`;
    })(),
    GEHM_STAMP_LINE: '{{GEHM_STAMP_LINE}}',
    date: new Date(invoice.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' }),
  });
}

async function generateAndStoreCommissionInvoice(invoiceId, actor) {
  const invoice = await require('../storage/store').getCommissionInvoiceById
    ? await require('../storage/store').getCommissionInvoiceById(invoiceId)
    : (await require('../config/database').query(`SELECT * FROM commission_invoices WHERE id = $1`, [invoiceId])).rows[0];
  if (!invoice) return null;
  const db = require('../config/database');
  const landlord = (await db.query(`SELECT * FROM landlords WHERE id = $1`, [invoice.landlord_id])).rows[0] || null;
  const house = (await db.query(`SELECT * FROM houses WHERE paybill_number = $1`, [invoice.house_paybill_number])).rows[0] || null;
  const html = buildCommissionInvoiceHtml(invoice, landlord, house);
  const safeHouse = String(invoice.house_paybill_number || '').replace(/[^A-Za-z0-9_-]+/g, '');
  const filename = `COMMISSION-INVOICE-${invoice.invoice_number}-${safeHouse}.pdf`;
  ensureDir();
  const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
  const doc = await store.createDocument({
    doc_type: 'commission_invoice',
    doc_number: invoice.invoice_number,
    title: `Landlord Commission Invoice ${invoice.invoice_number} — ${landlord?.name || ''} (${house?.house_name || invoice.house_paybill_number})`,
    filename,
    file_path: pdfPath,
    house_paybill_number: invoice.house_paybill_number,
    property_name: house?.house_name || null,
    amount: Number(invoice.total_payable || 0),
    doc_date: new Date(invoice.created_at).toISOString().slice(0, 10),
    reuse_invoice_doc: true,
  });
  if (doc && doc.id) {
    await db.query(`UPDATE commission_invoices SET document_id = $1, updated_at = NOW() WHERE id = $2`, [doc.id, invoice.id]);
    invoice.document_id = doc.id;
  }
  return doc;
}

function buildCommissionStatementHtml(ledger, asOfDate) {
  const fmtK = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = (d) => {
    if (!d) return '—';
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return String(d).slice(0, 10);
    return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  };
  const rows = (ledger.events || []).map((e) => {
    if (e.type === 'invoice') {
      const monthLabel = e.billing_month || '';
      return `<tr>
        <td>${fmtDate(e.date)}</td>
        <td class="font-mono">${escDocText(e.invoice_number)}<br><span class="muted">${escDocText(monthLabel)}</span></td>
        <td class="num">${fmtK(e.commission)}</td>
        <td class="num">—</td>
        <td class="ref">previous balance ${fmtK(e.previous_balance)} → payable ${fmtK(e.total_payable)}</td>
        <td class="num bal">${fmtK(e.balance)}</td>
      </tr>`;
    }
    return `<tr>
      <td>${fmtDate(e.date)}</td>
      <td class="muted">Payment received</td>
      <td class="num">—</td>
      <td class="num">${fmtK(e.amount)}</td>
      <td class="ref">${escDocText([e.method, e.reference].filter(Boolean).join(' · '))}</td>
      <td class="num bal">${fmtK(e.balance)}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="6" class="empty-note">No commission activity recorded for this property yet.</td></tr>`;

  return renderTemplate('commission_statement.html', {
    landlord_name: ledger.landlord?.name || 'Unassigned',
    property_name: ledger.house?.house_name || ledger.house?.paybill_number || '',
    house_paybill: ledger.house?.paybill_number || '',
    rate_percent: Number(ledger.rate_percent || 0).toFixed(2),
    as_of_date: asOfDate,
    rows_html: rows,
    total_commission: fmtK(ledger.summary.total_commission),
    total_paid: fmtK(ledger.summary.total_paid),
    outstanding: fmtK(ledger.summary.outstanding),
    date: asOfDate,
  });
}

async function generateAndStoreCommissionStatement(housePaybill) {
  const ledgerMod = require('./landlordCommission');
  const ledger = await ledgerMod.getLedger(housePaybill);
  if (!ledger) return null;
  const asOf = new Date().toISOString().slice(0, 10);
  const html = buildCommissionStatementHtml(ledger, asOf);
  const safeHouse = String(housePaybill || '').replace(/[^A-Za-z0-9_-]+/g, '');
  const filename = `COMMISSION-STATEMENT-${safeHouse}-${asOf}.pdf`;
  ensureDir();
  const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
  const doc = await store.createDocument({
    doc_type: 'commission_statement',
    doc_number: `COMSTMT-${housePaybill}`,
    title: `Commission Statement — ${ledger.house?.house_name || housePaybill}`,
    filename,
    file_path: pdfPath,
    house_paybill_number: housePaybill,
    property_name: ledger.house?.house_name || null,
    amount: ledger.summary.outstanding,
    doc_date: asOf,
    reuse_invoice_doc: true,
  });
  return doc;
}

// ─── Landlord rent remittance statement (payable TO the landlord) ──────────
function buildRemittanceStatementHtml(rem, landlordName, asOfDate) {
  const fmtK = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = (d) => {
    if (!d) return '—';
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return String(d).slice(0, 10);
    return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  };
  const rows = (rem.events || []).map((e) => {
    if (e.type === 'net') {
      return `<tr>
        <td>${fmtDate(e.date)}</td>
        <td class="muted">${escDocText(e.billing_month)}</td>
        <td>Net remittance — rent ${fmtK(e.rent_collected)} − commission ${fmtK(e.commission_earned)}${Number(e.other_deductions) ? ` − deductions ${fmtK(e.other_deductions)}` : ''}</td>
        <td class="num">${fmtK(e.amount)}</td>
        <td class="ref">—</td>
        <td class="num bal">${fmtK(e.balance)}</td>
      </tr>`;
    }
    return `<tr>
      <td>${fmtDate(e.date)}</td>
      <td class="muted">${escDocText(e.billing_month || '')}</td>
      <td>Payment to landlord</td>
      <td class="num">− ${fmtK(e.amount)}</td>
      <td class="ref">${escDocText([e.method, e.reference].filter(Boolean).join(' · '))}</td>
      <td class="num bal">${fmtK(e.balance)}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="6" class="empty-note">No remittance activity recorded for this property yet.</td></tr>`;

  return renderTemplate('landlord_remittance_statement.html', {
    landlord_name: landlordName || 'Unassigned',
    property_name: rem.house?.house_name || rem.house?.paybill_number || '',
    house_paybill: rem.house?.paybill_number || '',
    rate_percent: Number(rem.rate_percent || 0).toFixed(2),
    agreed_day: rem.remittance_day ? String(rem.remittance_day) : 'Not set',
    next_agreed_date: rem.next_agreed_date || '—',
    as_of_date: asOfDate,
    rows_html: rows,
    total_net: fmtK(rem.summary.total_net),
    total_paid: fmtK(rem.summary.total_paid),
    outstanding: fmtK(rem.summary.outstanding),
    date: asOfDate,
  });
}

async function generateAndStoreRemittanceStatement(housePaybill) {
  const ledgerMod = require('./landlordCommission');
  const rem = await ledgerMod.remittanceLedger(housePaybill);
  if (!rem) return null;
  const landlordName = rem.landlord_name || (rem.house?.landlord_id
    ? (await require('../config/database').query(`SELECT name FROM landlords WHERE id = $1`, [rem.house.landlord_id])).rows[0]?.name
    : null);
  const asOf = new Date().toISOString().slice(0, 10);
  const html = buildRemittanceStatementHtml(rem, landlordName, asOf);
  const safeHouse = String(housePaybill || '').replace(/[^A-Za-z0-9_-]+/g, '');
  const filename = `LANDLORD-REMITTANCE-STATEMENT-${safeHouse}-${asOf}.pdf`;
  ensureDir();
  const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
  // Versioned documents: every generation is preserved so an original and a
  // corrected statement can BOTH be retrieved later (audit requirement).
  const prior = (await require('../config/database').query(
    `SELECT COUNT(*)::int AS n FROM documents WHERE doc_number LIKE $1`,
    [`REMITSTMT-${housePaybill}-v%`]
  )).rows[0].n;
  const doc = await store.createDocument({
    doc_type: 'remittance_statement',
    doc_number: `REMITSTMT-${housePaybill}-v${prior + 1}`,
    title: `Landlord Remittance Statement — ${rem.house?.house_name || housePaybill}`,
    filename,
    file_path: pdfPath,
    house_paybill_number: housePaybill,
    property_name: rem.house?.house_name || null,
    amount: rem.summary.outstanding,
    doc_date: asOf,
    reuse_invoice_doc: false,
  });
  return doc;
}

// ─── Deposit reinstatement receipt (confirmation — NOT a new payment) ───────
function buildDepositReinstatementHtml(inst, tenantNow, exitInv) {
  const fmt = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = (d) => {
    if (!d) return '—';
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return String(d).slice(0, 10);
    return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  };
  const isReassign = inst.outcome === 'REASSIGNED';
  const isHold = inst.outcome === 'DEPOSIT_ONLY';
  const description = isReassign ? 'Deposit Reinstatement / Transfer to New Unit'
    : isHold ? 'Deposit Reinstatement — Deposit Held (No Unit Yet)'
      : 'Deposit Reinstatement';
  const currentProperty = isReassign || isHold
    ? (tenantNow?.property_name || inst.new_house_paybill || '—')
    : (inst.original_house_paybill || '—');
  const currentUnit = isReassign || isHold ? (tenantNow?.tenant_code || inst.new_unit || '—') : (inst.original_unit || '—');
  const reassignBlock = isReassign ? `
    <div class="alloc-row new"><span>Current allocation</span><b>${escDocText(currentProperty)} · Unit ${escDocText(currentUnit)} · KES ${fmt(inst.deposit_restored)}${inst.new_rent ? ` (rent KES ${fmt(inst.new_rent)})` : ''} · allocated ${fmtDate(new Date())}</b></div>` : '';
  const holdBlock = isHold ? `
    <div class="alloc-row new"><span>Deposit held on account</span><b>KES ${fmt(inst.deposit_restored)} — no unit assigned yet (profile ${escDocText(String(inst.new_tenant_code || ''))})</b></div>` : '';

  return renderTemplate('deposit_reinstatement.html', {
    receipt_no: `REINST-${inst.id}`,
    date: fmtDate(inst.reinstated_at),
    // FULL DEPOSIT RESTORATION breakdown (the deposit balance after an exit
    // cancellation is ALWAYS the full original deposit — exit deductions are
    // voided, never deducted again).
    restoration_original_deposit: `KES ${fmt(inst.deposit_restored)}`,
    restoration_deductions_voided: `KES ${fmt(Math.max(0, Number(inst.deposit_restored || 0) - Number(inst.refundable_amount || 0)))}`,
    restoration_deposit_after: `KES ${fmt(Number(tenantNow?.deposit_paid || inst.deposit_restored || 0))}`,
    tenant_name: tenantNow?.name || inst.original_tenant_name || '',
    original_tenant_code: inst.original_tenant_code,
    current_tenant_code: tenantNow?.tenant_code || '—',
    original_property: inst.original_house_paybill || '—',
    original_unit: inst.original_unit || '—',
    current_property: currentProperty,
    current_unit: currentUnit,
    deposit_amount: `KES ${fmt(inst.deposit_restored)}`,
    original_reference: inst.original_reference || '—',
    original_receipt: inst.original_receipt_number || '—',
    original_payment_date: fmtDate(inst.original_payment_date),
    original_payment_method: inst.original_payment_method || '—',
    reinstatement_date: fmtDate(inst.reinstated_at),
    refund_invoice_number: inst.refund_invoice_number || (exitInv?.exit_number || '—'),
    transaction_description: description,
    deposit_balance_after: `KES ${fmt(Number(tenantNow?.deposit_paid || 0))}`,
    origin_row: `<div class="alloc-row"><span>Original payment source (permanent)</span><b>${escDocText(inst.original_house_paybill || '—')} · Unit ${escDocText(inst.original_unit || '—')} · KES ${fmt(inst.original_amount)} · ref ${escDocText(inst.original_reference || '—')} · ${fmtDate(inst.original_payment_date)} · ${escDocText(inst.original_payment_method || '—')}</b></div>`,
    allocation_row: (isReassign || isHold ? `<div class="alloc-row new"><span>Current allocation</span><b>${escDocText(currentProperty)} · Unit ${escDocText(currentUnit)} · KES ${fmt(inst.deposit_restored)}</b></div>`
      : `<div class="alloc-row"><span>Current allocation</span><b>${escDocText(currentProperty)} · Unit ${escDocText(currentUnit)} · KES ${fmt(inst.deposit_restored)}</b></div>`),
    reassign_extra: reassignBlock,
    hold_extra: holdBlock,
    reason: escDocText(inst.reason || ''),
    actor: escDocText(inst.actor || 'management'),
    GEHM_STAMP_LINE: '{{GEHM_STAMP_LINE}}',
  });
}

async function generateAndStoreDepositReinstatement(inst, tenantNow, exitInv) {
  try {
    const html = buildDepositReinstatementHtml(inst, tenantNow, exitInv);
    const unit = String(inst.new_unit || inst.original_unit || '').replace(/[^A-Za-z0-9_-]+/g, '') || 'unit';
    const date = new Date(inst.reinstated_at).toISOString().slice(0, 10);
    const filename = `DEPOSIT-REINSTATEMENT-${unit}-${date}.pdf`;
    ensureDir();
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
    const doc = await store.createDocument({
      doc_type: 'deposit_reinstatement',
      doc_number: `REINST-${inst.id}`,
      title: `Deposit Reinstatement — ${tenantNow?.name || inst.original_tenant_name || ''} (${unit})`,
      filename,
      file_path: pdfPath,
      tenant_code: tenantNow?.tenant_code || inst.original_tenant_code,
      house_paybill_number: inst.new_house_paybill || inst.original_house_paybill || null,
      property_name: tenantNow?.property_name || null,
      unit_label: unit,
      amount: Number(inst.deposit_restored || 0),
      doc_date: date,
      payment_id: inst.original_payment_id, // links to the ORIGINAL deposit payment
      reuse_invoice_doc: true,
    });
    return doc;
  } catch (err) {
    console.error('[Documents] Deposit reinstatement receipt failed:', err.message);
    return null;
  }
}

// ─── Deposit Refund Utilization receipt (internal allocation — NOT cash) ────
function buildDepositRefundUtilizationHtml(rec, ownerTenant, destTenant, refund) {
  const fmt = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtDate = (d) => {
    if (!d) return '—';
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return String(d).slice(0, 10);
    return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  };
  let breakdown = [];
  try {
    breakdown = typeof rec.allocation_breakdown === 'string'
      ? JSON.parse(rec.allocation_breakdown) : (rec.allocation_breakdown || []);
  } catch (_) { breakdown = []; }
  const typeLabels = {
    agreement: 'Agreement fee', arrears: 'Arrears', penalty: 'Penalty',
    maintenance_charge: 'Maintenance', garbage: 'Garbage fee', other_charge: 'Other charge',
    water: 'Water (flat)', water_invoice: 'Water invoice', rent: 'Current billing rent',
    deposit: 'Deposit shortfall',
  };
  const allocationRows = breakdown.map((b) => `
    <tr>
      <td>${escDocText(typeLabels[b.charge_type] || b.charge_type || 'Charge')}</td>
      <td>${escDocText(b.description || b.reference || '—')}${b.reference ? ` <em>(${escDocText(b.reference)})</em>` : ''}</td>
      <td class="num">KES ${fmt(b.amount)}</td>
    </tr>`).join('') || '<tr><td colspan="3">No allocation rows.</td></tr>';

  const destBalanceAfter = Number(destTenant ? (destTenant.arrears || 0) : 0);
  const balanceRows = `
    <div class="alloc-row"><span>Original refundable amount</span><b>KES ${fmt(refund ? refund.refundable_amount : 0)}</b></div>
    <div class="alloc-row"><span>Amount utilized (this receipt)</span><b>KES ${fmt(rec.amount_utilized)}</b></div>
    <div class="alloc-row"><span>Remaining refundable balance</span><b>KES ${fmt(refund ? Math.max(0, Number(refund.refundable_amount || 0) - Number(refund.amount_refunded || 0) - Number(refund.amount_utilized || 0)) : 0)}</b></div>
    <div class="alloc-row new"><span>Destination unit after allocation</span><b>${escDocText(rec.destination_unit || '—')} — remaining balance KES ${fmt(destBalanceAfter)}</b></div>`;

  return renderTemplate('deposit_refund_utilization.html', {
    logo_base64: '{{logo_base64}}',
    utilization_ref: rec.utilization_ref,
    utilization_date: fmtDate(rec.utilization_date),
    amount_utilized: `KES ${fmt(rec.amount_utilized)}`,
    destination_unit: escDocText(rec.destination_unit || '—'),
    owner_name: escDocText(ownerTenant?.name || rec.original_tenant_code || ''),
    owner_code: escDocText(rec.original_tenant_code || ''),
    source_property: escDocText(ownerTenant?.property_name || rec.source_house_paybill || '—'),
    source_unit: escDocText(rec.source_unit || '—'),
    exit_number: escDocText(rec.exit_number || '—'),
    original_refundable: `KES ${fmt(refund ? refund.refundable_amount : 0)}`,
    original_deposit_reference: escDocText(rec.original_deposit_reference || '— (recorded on tenant account)'),
    original_deposit_receipt: escDocText(rec.original_deposit_receipt || '—'),
    original_deposit_date: rec.original_deposit_date ? fmtDate(rec.original_deposit_date) : '—',
    dest_name: escDocText(destTenant?.name || rec.destination_tenant_code || ''),
    dest_code: escDocText(rec.destination_tenant_code || ''),
    dest_property: escDocText(destTenant?.property_name || rec.destination_house_paybill || '—'),
    dest_unit: escDocText(rec.destination_unit || '—'),
    allocation_rows: allocationRows,
    balance_rows: balanceRows,
    owner_authorization: escDocText(rec.owner_authorization || '—'),
    approved_by: escDocText(rec.approved_by || '—'),
    actor: escDocText(rec.approved_by || '—'),
    GEHM_STAMP_LINE: '{{GEHM_STAMP_LINE}}',
  });
}

async function generateAndStoreUtilizationReceipt(rec, ownerTenant, destTenant, refund, actor) {
  try {
    const html = buildDepositRefundUtilizationHtml(rec, ownerTenant, destTenant, refund);
    const unit = String(rec.destination_unit || rec.destination_tenant_code || '').replace(/[^A-Za-z0-9_-]+/g, '') || 'unit';
    const date = rec.utilization_date instanceof Date
      ? `${rec.utilization_date.getFullYear()}-${String(rec.utilization_date.getMonth() + 1).padStart(2, '0')}-${String(rec.utilization_date.getDate()).padStart(2, '0')}`
      : String(rec.utilization_date || '').slice(0, 10);
    const filename = `DEPOSIT-REFUND-UTILIZATION-${rec.utilization_ref}-${unit}-${date}.pdf`;
    ensureDir();
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
    const doc = await store.createDocument({
      doc_type: 'deposit_refund_utilization',
      doc_number: rec.utilization_ref,
      title: `Deposit Refund Utilization — ${destTenant?.name || rec.destination_tenant_code} (${unit})`,
      filename,
      file_path: pdfPath,
      tenant_code: rec.destination_tenant_code,
      house_paybill_number: rec.destination_house_paybill || null,
      property_name: destTenant?.property_name || null,
      unit_label: unit,
      amount: Number(rec.amount_utilized || 0),
      doc_date: date,
      payment_id: null, // an internal utilization is NEVER a payment
      reuse_invoice_doc: true,
    });
    return doc;
  } catch (err) {
    console.error('[Documents] Deposit refund utilization receipt failed:', err.message);
    return null;
  }
}

// ─── Monthly Financial Report (Phase 1 P2) ────────────────────────────────
async function generateMonthlyFinancialReportPdf(report, actor) {
  try {
    const fmt = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const row = (label, value) => `<tr><td>${escDocText(label)}</td><td class="num">${value}</td></tr>`;
    const incomeRows = (report.income.rows || []).map((r) => row(`${r.code} ${r.name}`, `KES ${fmt(r.earned)}`)).join('') || '<tr><td colspan="2" class="empty">No posted income this month.</td></tr>';
    const expRows = (report.expenditure.rows || []).map((r) => row(`${r.code} ${r.name}`, `KES ${fmt(r.incurred)}`)).join('') || '<tr><td colspan="2" class="empty">No posted expenditure this month.</td></tr>';
    const propRows = (report.properties || []).map((p) => `<tr>
      <td>${escDocText(p.house_name || p.house_paybill)} (${escDocText(p.house_paybill)})</td>
      <td>${p.arrangement === 'A' ? 'A — direct to landlord' : 'B — via GEHPM'}</td>
      <td class="num">KES ${fmt(p.collected)}</td>
      <td class="num">KES ${fmt(p.commission_earned)}</td>
      <td class="num">KES ${fmt(p.commission_received)}</td>
      <td class="num">KES ${fmt(p.commission_outstanding)}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="empty">No property collections this month.</td></tr>';
    const discRows = (report.discrepancies || []).map((d) => `<tr><td>${escDocText(d.type)}</td><td colspan="2">${escDocText(d.message)}</td></tr>`).join('')
      || '<tr><td colspan="2">No discrepancies flagged.</td></tr>';
    const html = renderTemplate('monthly_financial_report.html', {
      period: report.month,
      generated_at: report.generated_at ? new Date(report.generated_at).toLocaleString() : new Date().toLocaleString(),
      opening_status_class: report.opening_balances.configured ? 'ok' : 'warn',
      tb_class: report.trial_balance ? (report.trial_balance.balanced ? 'ok' : 'warn') : 'warn',
      opening_status: report.opening_balances.configured
        ? `Cash ${fmt(report.opening_balances.cash)} · M-Pesa ${fmt(report.opening_balances.mpesa)} · Bank ${fmt(report.opening_balances.bank)} (as of ${escDocText(report.opening_balances.as_of)})`
        : 'NOT CONFIGURED — enter verified opening balances before relying on closing figures.',
      income_commission_earned: fmt(report.income.commission_earned),
      income_other_earned: fmt(report.income.other_income_earned),
      income_total_earned: fmt(report.income.total_earned),
      income_commission_received: fmt(report.income.commission_received),
      income_total_received: fmt(report.income.total_received),
      income_receivable: fmt(report.income.commission_receivable),
      income_rows: incomeRows,
      exp_incurred: fmt(report.expenditure.incurred_total),
      exp_paid: fmt(report.expenditure.paid_total),
      exp_rows: expRows,
      cash_movement: fmt(report.cash.movement_total),
      cash_closing: report.cash.closing
        ? `Cash ${fmt(report.cash.closing.cash)} · M-Pesa ${fmt(report.cash.closing.mpesa)} · Bank ${fmt(report.cash.closing.bank)}`
        : (report.cash.note || 'Not available'),
      property_rows: propRows,
      landlord_remitted: fmt(report.landlord_remitted),
      tenant_arrears: fmt(report.tenants.arrears),
      tenant_credits: fmt(report.tenants.credits),
      tenant_deposits: fmt(report.tenants.deposit_liabilities),
      tenant_unallocated: fmt(report.tenants.unallocated_payments),
      tenant_refunds: fmt(report.tenants.refunds_due),
      discrepancy_rows: discRows,
      tb_status: report.trial_balance
        ? (report.trial_balance.balanced ? `Balanced (Dr ${fmt(report.trial_balance.total_debit)} = Cr ${fmt(report.trial_balance.total_credit)})` : 'NOT BALANCED — investigate')
        : 'No postings for this period',
      actor: escDocText(actor || 'management'),
      GEHM_STAMP_LINE: '{{GEHM_STAMP_LINE}}',
      date: new Date().toISOString().slice(0, 10),
    });
    const filename = `GEHPM-MONTHLY-${report.month}.pdf`;
    ensureDir();
    const pdfPath = await generatePdfToFile(html, DOCUMENTS_DIR, filename);
    const doc = await store.createDocument({
      doc_type: 'monthly_financial_report',
      doc_number: `MFR-${report.month}`,
      title: `Monthly Financial Report ${report.month}`,
      filename, file_path: pdfPath, amount: null, doc_date: `${report.month}-01`,
      reuse_invoice_doc: true,
    });
    return { filename, file_path: pdfPath, document: doc };
  } catch (err) {
    console.error('[Documents] Monthly financial report failed:', err.message);
    return null;
  }
}

module.exports = {
  DOCUMENTS_DIR,
  renderTemplate,
  applyPrintStyles,
  DOC_STYLE_PH,
  DOC_STYLE_PAY,
  DOC_STYLE_MODE,
  DOC_STYLE_NUM,
  DOC_STYLE_WARN,
  escDocText,
  styleDocValue,
  buildReceiptHtml,
  isOverpaymentReceipt,
  buildOverpaymentReceiptHtml,
  buildUtilizationSummaryHtml,
  generateAndStoreReceipt,
  generateResolutionReceipt,
  storeGeneratedPdf,
  buildTenantStatementHtml,
  generateAndStoreTenantStatement,
  generatePdfToFile,
  buildRentInvoiceHtml,
  generateAndStoreRentInvoice,
  buildMaintenanceInvoiceHtml,
  generateAndStoreMaintenanceInvoice,
  buildWorkOrderHtml,
  generateAndStoreWorkOrder,
  buildExitInvoiceHtml,
  generateAndStoreExitInvoice,
  buildSalaryInvoiceHtml,
  generateAndStoreSalaryInvoice,
  buildReimbursementInvoiceHtml,
  generateAndStoreReimbursementInvoice,
  buildExpenseInvoiceHtml,
  generateAndStoreExpenseInvoice,
  buildManagementExpensesReportHtml,
  generateAndStoreManagementExpensesReport,
  buildStaffAdvanceHtml,
  generateAndStoreStaffAdvanceInvoice,
  buildEmployeeRentHtml,
  generateAndStoreEmployeeRentInvoice,
  buildWaterInvoiceHtml,
  generateAndStoreWaterInvoice,
  buildCommissionInvoiceHtml,
  generateAndStoreCommissionInvoice,
  buildCommissionStatementHtml,
  generateAndStoreCommissionStatement,
  buildRemittanceStatementHtml,
  generateAndStoreRemittanceStatement,
  buildDepositReinstatementHtml,
  generateAndStoreDepositReinstatement,
  buildDepositRefundUtilizationHtml,
  generateAndStoreUtilizationReceipt,
  generateMonthlyFinancialReportPdf,
  buildWaterBillReportHtml,
  generateWaterBillReportPdf,
  generateEnhancedMonthlyReportPdf,
  buildLetterHtml,
  generateLetterPdfFile,
  applyWatermark,
};
