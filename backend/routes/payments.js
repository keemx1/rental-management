const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const ExcelJS = require('exceljs');
const { requireAuthActive, requireAdmin } = require('../middleware/auth');
const store = require('../storage/store');
const { generateAndStoreReceipt } = require('../services/documentStore');
const { sendPaymentConfirmation, buildPaymentConfirmation, sendNewTenancyConfirmation, buildNewTenancyConfirmation, buildSkipOverpaymentConfirmation } = require('../services/messages');
const whatsapp = require('../config/whatsapp');
const { streamWorkbook, sendExcelReport } = require('../services/excelStream');
const { resolveLogoPath, getLogoExtension } = require('../services/logo');
const { reportDocumentName, renameForDelivery } = require('../services/docNames');
const { formatWorksheet, addReportHeader, addSummarySection, formatKes } = require('../services/excelFormat');

const router = express.Router();
router.use(requireAuthActive);

const RECEIPT_GEN_TIMEOUT_MS = 60000;

// Receipt PDF permanence: every approval ensures exactly one linked receipt
// PDF (reused when already generated — approvals may retry), built from the
// FINAL approved payment/allocation data. Never recalculated separately.
async function ensureReceiptPdf(tenant, payment, allocation) {
  try {
    // Receipts are financial documents: never generate one for an incomplete
    // or non-existent tenancy (approval blocks it too — this is the belt).
    const invalid = await store.validateTenancyForFinancials(payment?.tenant_code || tenant?.tenant_code);
    if (invalid) {
      await store.logAudit({
        actor: 'system', action: 'receipt_blocked', entityType: 'payment',
        entityId: String(payment?.id || ''), details: { reason: invalid.error },
      }).catch?.(() => {});
      return null;
    }
    const existing = await store.findReceiptDocument(payment.id);
    if (existing && existing.file_path && fs.existsSync(existing.file_path)) return existing;
    const doc = await Promise.race([
      generateAndStoreReceipt(tenant, payment, allocation),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), RECEIPT_GEN_TIMEOUT_MS)),
    ]);
    if (!doc || doc === 'timeout') {
      console.error(`[Documents] Receipt PDF not ready for payment ${payment.id} (timeout or failure)`);
      return await store.findReceiptDocument(payment.id);
    }
    return doc;
  } catch (err) {
    console.error(`[Documents] Receipt ensure failed for payment ${payment.id}:`, err.message);
    return null;
  }
}

// Sends the receipt PDF together with the acknowledgement text. Honest,
// per-channel status — a text failure never blocks the PDF attempt, and a
// text fallback never counts as a delivered PDF.
async function sendReceiptPdf(tenant, payment, doc, allocation = null) {
  try {
    if (!doc || !doc.file_path || !fs.existsSync(doc.file_path)) {
      // One fresh attempt (e.g. the first generation timed out) before giving up.
      if (allocation !== null && allocation !== undefined) {
        doc = await ensureReceiptPdf(tenant, payment, allocation);
      }
    }
    if (!doc || !doc.file_path || !fs.existsSync(doc.file_path)) {
      return { status: 'Skipped', failureReason: 'no_pdf' };
    }
    const caption = `Payment receipt ${payment.receipt_number || ''} — KES ${Number(payment.amount || 0).toLocaleString('en-KE')} (${tenant.name || tenant.tenant_code || ''})`.trim();
    const r = await whatsapp.sendDocumentSmart(tenant.phone_number, doc.file_path, caption);
    if (r.status !== 'Sent') {
      return { status: 'Failed', messageId: r.messageId || null, failureReason: r.failureReason || 'pdf_error' };
    }
    return { status: 'Sent', messageId: r.messageId || null };
  } catch (err) {
    // A WhatsApp/transport failure must never fail the payment approval itself -
    // report an honest per-channel status (matches sendReceiptAndReport).
    return { status: 'Failed', messageId: null, failureReason: (err && err.message) || 'pdf send failed' };
  }
}

// Send the payment receipt and report the HONEST delivery status.
// Previous code fired the send without awaiting and always answered 'Sent',
// so agents saw "sent" for messages that never left (e.g. WA disconnected).
// This awaits the real result (bounded by SEND_TIMEOUT_MS); on timeout the
// first attempt keeps running in the background and we answer 'Pending'.
const SEND_TIMEOUT_MS = 10000;

async function sendReceiptAndReport(tenant, payment, allocation, isOnboarding) {
  const sender = isOnboarding ? sendNewTenancyConfirmation : sendPaymentConfirmation;
  try {
    const r = await Promise.race([
      sender(tenant, payment, allocation),
      new Promise((_, reject) => setTimeout(() => reject(new Error('send_timeout')), SEND_TIMEOUT_MS)),
    ]);
    return { status: (r && r.status) || 'Sent', failureReason: (r && r.failureReason) || null };
  } catch (err) {
    if (err && err.message === 'send_timeout') {
      return { status: 'Pending', failureReason: 'still sending in the background' };
    }
    return { status: 'Failed', failureReason: (err && err.message) || 'send failed' };
  }
}

// ─── Offline-first idempotency ──────────────────────────────────────────────
// Devices queue payments offline with a `client_txn_id` UUID. If the same
// upload arrives twice (retry after timeout, double sync), the second call
// must NOT create another payment. Returns a success payload for the
// already-recorded payment so the device can mark it SYNCED.
async function findReplayedOfflinePayment(clientTxnId) {
  if (!clientTxnId) return null;
  const existing = await store.findPaymentByClientTxnId(clientTxnId);
  if (!existing) return null;
  const tenant = await store.getTenant(existing.tenant_code);
  return {
    success: true,
    parsed: { mpesa_reference: existing.mpesa_reference, amount: Number(existing.amount) },
    payment: { ...existing, amount: Number(existing.amount), tenant_id: existing.tenant_code },
    tenant,
    whatsapp: { status: 'Already processed' },
    already_synced: true,
    payment_id: existing.id,
  };
}

router.get('/', async (req, res) => {
  try {
    const payments = await store.listPayments(req.query);
    res.json({ payments });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load payments' });
  }
});

// Live WhatsApp delivery status for an approved payment. The Baileys
// delivery-receipt callback upgrades message_logs.status (Sent -> Delivered
// -> Read); this endpoint surfaces the latest confirmed state so the UI can
// stop showing "Pending - awaiting delivery confirmation" automatically.
router.get('/:id/delivery-status', async (req, res) => {
  try {
    const delivery = await store.getPaymentDeliveryStatus(req.params.id);
    if (!delivery) return res.status(404).json({ error: 'Payment not found' });
    res.json({ delivery });
  } catch (err) {
    res.status(500).json({ error: 'Failed to read delivery status: ' + err.message });
  }
});

// Permanent payment <-> receipt-PDF link for Payment History View/Download.
// Reuses the linked receipt; regenerates from the stored final allocation
// when the file is missing. Never recalculates anything.
router.get('/:id/receipt', async (req, res) => {
  try {
    const doc = await store.findReceiptDocument(req.params.id);
    if (doc && doc.file_path && fs.existsSync(doc.file_path)) {
      return res.json({ document: doc });
    }
    const prow = await store.findPaymentById(req.params.id);
    if (!prow || prow.status !== 'Approved') {
      return res.status(404).json({ error: 'No receipt available for this payment' });
    }
    const tenant = await store.getTenant(prow.tenant_code);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    let allocation = prow.allocation_breakdown || null;
    try { if (typeof allocation === 'string') allocation = JSON.parse(allocation); } catch (_) { allocation = null; }
    const regen = await ensureReceiptPdf(tenant, prow, allocation);
    if (!regen || !regen.file_path || !fs.existsSync(regen.file_path)) {
      return res.status(404).json({ error: 'Receipt PDF could not be produced for this payment' });
    }
    res.json({ document: regen, regenerated: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load receipt: ' + err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const { tenant_id, amount, mpesa_reference, notes, payment_type, payment_mode, sender_account, receiver_account, cheque_number, payment_datetime, client_txn_id } = req.body;
    if (!tenant_id || amount == null) {
      return res.status(400).json({ error: 'tenant_id and amount required' });
    }
    const tenant = await store.getTenant(tenant_id);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }
    const payment = await store.createPayment({
      tenant_id,
      amount,
      mpesa_reference,
      notes,
      payment_type: payment_type || 'rent',
      status: 'Pending',
      payment_mode,
      sender_account,
      receiver_account,
      cheque_number,
      payment_datetime,
      client_txn_id: client_txn_id || null,
      source: req.body?.source || 'manual',
    });
    if (payment && payment.error) {
      return res.status(409).json({ error: payment.error, code: payment.code });
    }
    res.status(201).json({ payment });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record payment' });
  }
});

router.post('/:id/approve', async (req, res) => {
  try {
    const result = await store.approvePayment(req.params.id);
    if (!result) return res.status(404).json({ error: 'Payment not found' });
    if (result.error) return res.status(409).json({ error: result.error, code: result.code });
    if (result.alreadyApproved) {
      return res.json({ success: true, payment: result.payment, tenant: result.tenant, whatsapp: { status: 'Skipped' }, alreadyApproved: true, sync: result.sync });
    }

    // Double-entry (arrangement-aware): rent paid direct to landlords is
    // NEVER GEHPM cash/income; only GEHPM-held components post. Failures
    // never block approval — reconciliation flags missing postings.
    try {
      const hp = result.tenant?.house_paybill_number || result.tenant?.house_id || null;
      let arrangement = 'A';
      if (hp) {
        const hrow = (await require('../config/database').query(
          `SELECT financial_arrangement FROM houses WHERE paybill_number = $1`, [hp]
        )).rows[0];
        arrangement = hrow?.financial_arrangement || 'A';
      }
      await require('../services/journal').postPaymentApproval({
        payment: result.payment, allocation: result.allocation, arrangement, house_paybill: hp,
      });
    } catch (jErr) {
      console.error('[Journal] payment approval posting failed:', jErr.message);
    }

    // Receipt PDF permanence: generation starts immediately (from the final
    // approved data) and runs alongside the text acknowledgement.
    const receiptPromise = ensureReceiptPdf(result.tenant, result.payment, result.allocation);

    // Trigger QR-linked WhatsApp notification (non-blocking)
    try {
      const notifEngine = require('../whatsapp/NotificationEngine');
      const sm = require('../whatsapp/session-manager');
      const engine = new notifEngine(sm);
      engine.trigger('payment_received', {
        tenant: result.tenant,
        payment: result.payment,
        allocation: result.allocation,
      }).catch(() => {});
    } catch (_) {}

    const overpayment = result.allocation?.overpayment || 0;

    if (overpayment > 0) {
      const receiptDoc = await receiptPromise;
      // Every payment type gets BOTH the confirmation text and the PDF
      // receipt — advanced/overpayment included (workflow unchanged: the
      // overpayment is still flagged for resolution below).
      const isOnboarding = !!(result.allocation && result.allocation.onboarding);
      const wa = await sendReceiptAndReport(result.tenant, result.payment, result.allocation, isOnboarding);
      const pdf = await sendReceiptPdf(result.tenant, result.payment, receiptDoc, result.allocation);
      return res.json({
        success: true,
        payment: result.payment,
        tenant: result.tenant,
        allocation: result.allocation,
        overpayment,
        whatsapp: { ...wa, overpayment_resolution: 'Pending Overpayment Resolution' },
        pdf,
        receipt: receiptDoc ? { id: receiptDoc.id, doc_number: receiptDoc.doc_number, filename: receiptDoc.filename } : null,
        sync: result.sync,
      });
    }

    // New-tenancy onboarding message for the first payment after a fresh
    // occupancy while the deposit is still outstanding; otherwise the recurring
    // monthly rent confirmation. Awaited (bounded) so the response carries
    // the real delivery status instead of a blind 'Sent'.
    const isOnboarding = !!(result.allocation && result.allocation.onboarding);
    const [wa, receiptDoc] = await Promise.all([
      sendReceiptAndReport(result.tenant, result.payment, result.allocation, isOnboarding),
      receiptPromise,
    ]);
    // The PDF travels together with the acknowledgement text (honest status
    // for each channel; a text failure never blocks the PDF attempt).
    const pdf = await sendReceiptPdf(result.tenant, result.payment, receiptDoc, result.allocation);

    res.json({ success: true, payment: result.payment, tenant: result.tenant, allocation: result.allocation, whatsapp: wa, pdf, receipt: receiptDoc ? { id: receiptDoc.id, doc_number: receiptDoc.doc_number, filename: receiptDoc.filename } : null, newTenancy: isOnboarding || null, sync: result.sync });
  } catch (err) {
    res.status(500).json({ error: 'Failed to approve payment: ' + err.message });
  }
});

router.post('/sync-history', async (req, res) => {
  try {
    const result = await store.syncHistoricalPayments();
    res.json({
      success: true,
      message: 'Historical payment synchronization completed successfully.',
      ...result,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to synchronize historical payments: ' + err.message });
  }
});

router.post('/:id/skip-overpayment', async (req, res) => {
  try {
    const overpayment = Number(req.body?.overpayment || 0);
    const result = await store.skipOverpayment(req.params.id, overpayment, req.user?.username);
    if (!result) return res.status(400).json({ error: 'Payment not found or no overpayment to record' });

    // Basic confirmation: receipt number + transaction reference only. No
    // mention of the pending overpayment / credit balance / advance rent.
    const messageBody = buildSkipOverpaymentConfirmation(result.tenant, result.payment);

    let status = 'Sent';
    let failureReason = null;
    let whatsappMessageId = null;
    try {
      const r = await whatsapp.sendTextMessage(result.tenant.phone_number, messageBody);
      status = r.status;
      whatsappMessageId = r.messageId;
      failureReason = r.failureReason || (r.status === 'Failed' ? 'ack_error' : null);
    } catch (err) {
      status = 'Failed';
      failureReason = err.message;
      console.error(`[Payment] Skip confirmation failed for ${result.payment.id}:`, err.message);
    }
    await store.logMessage({
      tenantId: result.tenant.id,
      messageType: 'Payment Confirmation',
      messageBody,
      status,
      whatsappMessageId,
      failureReason,
    });

    res.json({
      success: true,
      pendingOverpayment: result.record,
      messageBody,
      whatsapp: { status },
      payment: result.payment,
      tenant: result.tenant,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to skip overpayment: ' + err.message });
  }
});

function parseMpesaMessage(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const amountMatch = text.match(/(\d[\d,]*(?:\.\d{1,2})?)\s*(?:Ksh|KES)/i) || text.match(/\b(?:Ksh|KES)\s*(\d[\d,]*(?:\.\d{1,2})?)/i);
  const phoneMatch = text.match(/\b(?:254|0)?7\d{8}\b/);
  const tenantCodeMatch = text.match(/\bT\d{3,}\b/i);
  const houseNumberMatch = text.match(/\b(?:house|unit)\s*[:\-]?\s*([A-Za-z0-9\-]+)\b/i);
  const accountNumberMatch = text.match(/#([A-Z0-9]+(?:-[A-Z0-9]+)*)/i);
  const paybillAccountMatch = text.match(/\b(?:L|T)?(\d{4,9})#([A-Z0-9-]+)/i);

  // Reference: try known patterns first, then fallback
  let mpesa_reference = null;
  const refDotMatch = text.match(/\bRef\.?\s*([A-Za-z0-9]{6,20})\b/i);
  const txIdMatch = text.match(/Transaction\s+(?:ID|No|Ref)[.:]*\s*([A-Za-z0-9]{6,20})\b/i);
  if (refDotMatch) {
    mpesa_reference = refDotMatch[1].toUpperCase();
  } else if (txIdMatch) {
    mpesa_reference = txIdMatch[1].toUpperCase();
  } else {
    const refMatch = text.match(/\b[A-Z0-9]{10,12}\b/);
    mpesa_reference = refMatch ? refMatch[0] : null;
  }

  const amount = amountMatch ? Number(String(amountMatch[1]).replace(/,/g, '')) : null;

  // Extract payment date from message — formats: DD/MM/YY, YYYY-MM-DD, DD/MM/YYYY, DD Mon YYYY
  let payment_date = null;
  let date_unparsed = null;
  const dateMatchYY = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2})\b/);
  const dateMatchYYYYSlash = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  // The strict ISO pattern is only accepted with a real month/day (a message can
  // carry "2026-25-12", which is not year-month-day at all).
  const isoRaw = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  const dateMatchYYYY = isoRaw && Number(isoRaw[2]) <= 12 && Number(isoRaw[3]) <= 31 ? isoRaw : null;
  const monthNames = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
  const dateMatchMon = text.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\b/i);
  if (dateMatchYYYY) {
    const [, y, m, d] = dateMatchYYYY;
    payment_date = `${y}-${m}-${d}`;
  } else if (dateMatchMon) {
    const [, d, mon, y] = dateMatchMon;
    payment_date = `${y}-${monthNames[mon.toLowerCase()]}-${d.padStart(2, '0')}`;
  } else if (dateMatchYYYYSlash) {
    // M-Pesa uses MM/DD/YYYY but some texts are DD/MM/YYYY - detect the order by
    // which part can be a month (>12 must be the day). Ambiguous -> MM/DD (M-Pesa).
    const [, a, b, y] = dateMatchYYYYSlash;
    const first = Number(a), second = Number(b);
    const m = (first > 12 && second <= 12) ? b : a;
    const d = (first > 12 && second <= 12) ? a : b;
    payment_date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  } else if (dateMatchYY) {
    const [, a, b, y2] = dateMatchYY;
    const first = Number(a), second = Number(b);
    const m = (first > 12 && second <= 12) ? b : a;
    const d = (first > 12 && second <= 12) ? a : b;
    const fullYear = Number(y2) < 100 ? 2000 + Number(y2) : Number(y2);
    payment_date = `${fullYear}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  } else {
    // Non-padded `YYYY-A-B` from this M-Pesa template is YEAR-DAY-MONTH —
    // confirmed against a live message: "2026-2-12" at 21:53 was the 2 December
    // payment. So the first part is the day and the second the month; the
    // year-month-day reading is only used when the day-first one is impossible
    // (a month greater than 12). Zero-padded dates stay ISO (branch above), and
    // if this reading ever lands outside the rent cycle the existing
    // payment_date_before_cycle / after_cycle warnings still demand a check.
    const loose = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
    if (loose) {
      const [, y, aRaw, bRaw] = loose;
      const a = Number(aRaw), b = Number(bRaw);
      const fmt = (m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const dayFirst = a >= 1 && a <= 31 && b >= 1 && b <= 12;
      const monthFirst = a >= 1 && a <= 12 && b >= 1 && b <= 31;
      if (dayFirst) payment_date = fmt(b, a);
      else if (monthFirst) payment_date = fmt(a, b);
      else date_unparsed = loose[0];
    }
  }

  let phone_number = phoneMatch ? phoneMatch[0] : null;
  if (phone_number) {
    const digits = phone_number.replace(/\D/g, '');
    const last9 = digits.slice(-9);
    phone_number = last9.length === 9 ? `254${last9}` : digits;
  }

  return {
    raw: text,
    amount,
    mpesa_reference,
    phone_number,
    payment_date,
    tenant_code: tenantCodeMatch ? tenantCodeMatch[0].toUpperCase() : null,
    house_number: houseNumberMatch ? houseNumberMatch[1] : null,
    paybill_number: paybillAccountMatch ? paybillAccountMatch[1] : null,
    accountNumber: accountNumberMatch ? accountNumberMatch[1] : null,
    date_unparsed,
  };
}

const parseMoney = (v) => Math.round((Number(v) || 0) * 100) / 100;

// An M-Pesa message carries the TRANSACTION date. It is not proof that the
// money belongs to the tenant's CURRENT rent cycle. Never silently present an
// older-dated or different-paybill transaction as a paid current cycle.
function parseVerificationWarnings(parsed, tenant, paybillMatches = []) {
  const warnings = [];
  if (!tenant) return warnings;
  const cycle = tenant.rent_due_date ? String(tenant.rent_due_date).slice(0, 7) : null;
  const paymentMonth = parsed.payment_date ? String(parsed.payment_date).slice(0, 7) : null;
  if (cycle && paymentMonth && paymentMonth < cycle) {
    warnings.push({
      code: 'payment_date_before_cycle', blocking: true,
      message: `Message date ${parsed.payment_date} predates the current ${cycle} rent cycle. Verify the owning tenancy/billing period before treating this as a current-cycle receipt.`,
    });
  } else if (cycle && paymentMonth && paymentMonth > cycle) {
    warnings.push({
      code: 'payment_date_after_cycle', blocking: true,
      message: `Message date ${parsed.payment_date} is after the current ${cycle} rent cycle. Confirm which billing period this receipt settles.`,
    });
  }
  if (!parsed.payment_date && parsed.date_unparsed) {
    warnings.push({
      code: 'payment_date_unparsed', blocking: false,
      message: `The message date "${parsed.date_unparsed}" could not be read. The receipt will be dated today — set the correct Transaction date before approval.`,
    });
  }
  if (parsed.paybill_number && !paybillMatches.some((m) => String(m.id || m.tenant_code) === String(tenant.id || tenant.tenant_code))) {
    // `872687#EX102`-style tokens are ACCOUNT numbers: this system registers the
    // receiving account as account_number_format '872687#{{TENANT_CODE}}' and the
    // M-Pesa paybill separately (payment_paybill). The digits before '#' are the
    // account prefix — never a paybill of their own — so they must not trigger a
    // paybill warning when they match the tenant's registered account format.
    const fmt = String(tenant.account_number_format || '');
    const accountPrefix = fmt.includes('#') ? fmt.split('#')[0].trim() : '';
    const isAccountToken = accountPrefix !== ''
      && String(parsed.paybill_number) === accountPrefix
      && String(parsed.accountNumber || '').trim().toUpperCase() === String(tenant.tenant_code || '').trim().toUpperCase();
    if (!isAccountToken) {
      warnings.push({
        code: 'paybill_mismatch', blocking: true,
        message: `Paybill ${parsed.paybill_number} in the message is not registered for ${tenant.tenant_code}. Verify the receiving account before approval.`,
      });
    }
  }
  return warnings;
}

function buildPaymentMessage(tenant, payment, pendingPenalties, waterInvoices = []) {
  const name = String(tenant.name || 'Tenant').trim().toUpperCase();
  const amount = Number(payment.amount || 0);
  const formattedAmount = amount.toLocaleString('en-KE', { maximumFractionDigits: 0 });
  const houseNo = tenant.unit_label || tenant.tenant_code || '';
  const houseName = tenant.linked_house_name || tenant.property_name || '';
  const ref = payment.mpesa_reference || '—';
  const rentAmount = Number(tenant.rent_amount || 0);
  const rentPaidBefore = Number(tenant.rent_paid_this_month || 0);
  const remainingRentForMonth = Math.max(0, rentAmount - rentPaidBefore);
  const currentArrears = Number(tenant.arrears || 0);
  const garbageFeeAmount = Number(tenant.garbage_fee_amount || 0);
  const garbageFeePaid = Number(tenant.garbage_fee_paid || 0);
  const garbageFeeShortfall = Math.max(0, garbageFeeAmount - garbageFeePaid);
  const depositAmount = Number(tenant.deposit_amount || 0);
  const depositPaid = Number(tenant.deposit_paid || 0);
  const depositShortfall = Math.max(0, depositAmount - depositPaid);
  const waterChargeAmount = Number(tenant.water_charge_amount || 0);
  const waterChargePaid = Number(tenant.water_charge_paid || 0);
  const waterChargeShortfall = Math.max(0, waterChargeAmount - waterChargePaid);
  // Metered water lives on the water_invoices register (the auto-retrieved
  // GEHPM-WTR rows) - WATER-ONLY invoices (legacy bundled rent+utility rows
  // double-bill rent/garbage and pull previous periods in; excluded). It must be
  // charged in the allocation too, else the preview retrieves the invoice but
  // never settles it (only the flat water charge was allocated). Matches the
  // approve-side totalWaterOwed.
  const waterRows = Array.isArray(waterInvoices) ? waterInvoices : [];
  const meteredWaterOutstanding = waterRows.reduce((s, w) => s + Number(w.payable || 0), 0);
  // Water billed WITH this billing month's rent only (due_month = payment_month,
  // e.g. the Oct consumption invoice due 5 Nov is billed with the Nov rent).
  const waterBillingKey = payment.billing_period
    || (tenant.rent_due_date ? String(tenant.rent_due_date).slice(0, 7) : null);
  const currentMonthMetered = waterBillingKey
    ? waterRows.filter((w) => String(w.due_month || w.payment_month || w.billing_month || '').slice(0, 7) === waterBillingKey)
        .reduce((s, w) => s + Number(w.payable || 0), 0)
    : 0;
  const totalWaterOwed = waterChargeShortfall + meteredWaterOutstanding;
  const currentWaterDue = waterChargeShortfall + currentMonthMetered;
  const allPenalties = pendingPenalties || [];
  const penaltyTotal = allPenalties.filter(p => (p.category || 'penalty') === 'penalty').reduce((s, p) => s + Number(p.amount || 0), 0);
  const maintenanceTotal = allPenalties.filter(p => p.category === 'maintenance').reduce((s, p) => s + Number(p.amount || 0), 0);
  const otherTotal = allPenalties.filter(p => p.category === 'other').reduce((s, p) => s + Number(p.amount || 0), 0);
  const totalPenalties = penaltyTotal + maintenanceTotal + otherTotal;

  let remaining = amount;
  let agreementSettled = 0;
  let depositSettled = 0;
  let arrearsSettled = 0;
  let garbageFeeSettled = 0;
  let waterSettled = 0;
  let rentSettled = 0;
  let penaltySettled = 0;
  let maintenanceSettled = 0;
  let otherSettled = 0;

  // A genuine previous-cycle overpayment (credit balance / unconsumed advance)
  // is real money already held for this tenant. The preview must include it or
  // it reports a false "fully paid" / wrong arrears (A302 class).
  const carriedCredit = parseMoney(
    Math.max(0, Number(tenant.credit_balance || 0))
    + Math.max(0, Number(tenant.advance_rent_balance || 0))
  );
  let creditRemaining = carriedCredit;
  let creditAgreementSettled = 0;
  let creditArrearsSettled = 0;
  let creditPenaltySettled = 0;
  let creditMaintenanceSettled = 0;
  let creditOtherSettled = 0;
  let creditGarbageSettled = 0;
  let creditWaterSettled = 0;
  let creditRentSettled = 0;
  let creditDepositSettled = 0;

  const agreementOutstanding = Number(tenant.agreement_outstanding || 0);
  if (agreementOutstanding > 0 && remaining > 0) {
    agreementSettled = Math.min(agreementOutstanding, remaining);
    remaining -= agreementSettled;
  }

  if (currentArrears > 0 && remaining > 0) {
    arrearsSettled = Math.min(currentArrears, remaining);
    remaining -= arrearsSettled;
  }

  if (penaltyTotal > 0 && remaining > 0) {
    penaltySettled = Math.min(penaltyTotal, remaining);
    remaining -= penaltySettled;
  }

  if (maintenanceTotal > 0 && remaining > 0) {
    maintenanceSettled = Math.min(maintenanceTotal, remaining);
    remaining -= maintenanceSettled;
  }

  if (otherTotal > 0 && remaining > 0) {
    otherSettled = Math.min(otherTotal, remaining);
    remaining -= otherSettled;
  }

  if (garbageFeeShortfall > 0 && remaining > 0) {
    garbageFeeSettled = Math.min(garbageFeeShortfall, remaining);
    remaining -= garbageFeeSettled;
  }

  if (totalWaterOwed > 0 && remaining > 0) {
    waterSettled = Math.min(totalWaterOwed, remaining);
    remaining -= waterSettled;
  }

  if (remainingRentForMonth > 0 && remaining > 0) {
    rentSettled = Math.min(remainingRentForMonth, remaining);
    remaining -= rentSettled;
  }

  if (depositShortfall > 0 && remaining > 0) {
    depositSettled = Math.min(depositShortfall, remaining);
    remaining -= depositSettled;
  }

  // Apply the carried credit to whatever the receipt left outstanding, using
  // the same settlement order. This is a preview only — no balances are moved.
  const creditSteps = [
    ['Agreement', agreementOutstanding - agreementSettled],
    ['Arrears', currentArrears - arrearsSettled],
    ['Penalty', penaltyTotal - penaltySettled],
    ['Maintenance', maintenanceTotal - maintenanceSettled],
    ['Other', otherTotal - otherSettled],
    ['Garbage', garbageFeeShortfall - garbageFeeSettled],
    ['Water', totalWaterOwed - waterSettled],
    ['Rent', remainingRentForMonth - rentSettled],
    ['Deposit', depositShortfall - depositSettled],
  ];
  for (const [bucket, outstanding] of creditSteps) {
    if (creditRemaining <= 0 || outstanding <= 0) continue;
    const applied = Math.min(parseMoney(outstanding), creditRemaining);
    creditRemaining = parseMoney(creditRemaining - applied);
    if (bucket === 'Agreement') creditAgreementSettled += applied;
    else if (bucket === 'Arrears') creditArrearsSettled += applied;
    else if (bucket === 'Penalty') creditPenaltySettled += applied;
    else if (bucket === 'Maintenance') creditMaintenanceSettled += applied;
    else if (bucket === 'Other') creditOtherSettled += applied;
    else if (bucket === 'Garbage') creditGarbageSettled += applied;
    else if (bucket === 'Water') creditWaterSettled += applied;
    else if (bucket === 'Rent') creditRentSettled += applied;
    else if (bucket === 'Deposit') creditDepositSettled += applied;
  }

  const futureAgreement = Math.max(0, agreementOutstanding - agreementSettled - creditAgreementSettled);
  const futureArrears = Math.max(0, currentArrears - arrearsSettled - creditArrearsSettled);
  const futurePenalties = Math.max(0, penaltyTotal - penaltySettled - creditPenaltySettled);
  const futureMaintenance = Math.max(0, maintenanceTotal - maintenanceSettled - creditMaintenanceSettled);
  const futureOther = Math.max(0, otherTotal - otherSettled - creditOtherSettled);
  const futureGarbage = Math.max(0, garbageFeeShortfall - garbageFeeSettled - creditGarbageSettled);
  const futureWater = Math.max(0, totalWaterOwed - waterSettled - creditWaterSettled);
  const futureRent = Math.max(0, remainingRentForMonth - rentSettled - creditRentSettled);
  const futureDeposit = Math.max(0, depositShortfall - depositSettled - creditDepositSettled);
  const futureOutstanding = futureAgreement + futureArrears + futurePenalties + futureMaintenance + futureOther + futureGarbage + futureWater + futureRent + futureDeposit;
  // "Rent Due for <month>" = the month's billing at FULL charge amounts
  // (rent + garbage + the water due with this month's rent) - what the tenant's
  // statement charges for the month - not what remains after earlier partial
  // payments this month.
  // Garbage display (management 2026-11-07): MONTHLY houses show the month's
  // fee (it is billed every month - the SB1 format); ONE-TIME houses
  // (Mariana/Blue House/Sunview/Cream House, KES 2,000) show only what is still
  // outstanding - a paid one-time fee must never re-appear in later months.
  const garbageFeeDue = String(tenant.garbage_fee_frequency || 'monthly') === 'one_time'
    ? garbageFeeShortfall : garbageFeeAmount;
  const totalDue = agreementOutstanding + depositShortfall + currentArrears + totalPenalties + garbageFeeDue + currentWaterDue + rentAmount;

  const fullMonths = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  let fullMonth, fullYear;
  if (payment.billing_period) {
    const [by, bm] = payment.billing_period.split('-').map(Number);
    fullMonth = fullMonths[bm - 1] || 'Unknown';
    fullYear = by || new Date().getFullYear();
  } else {
    // Fallback: derive from rent_due_date — billing period is always the month of rent_due_date
    if (tenant.rent_due_date) {
      const dueMonth = String(tenant.rent_due_date).slice(0, 7);
      const [fy, fm] = dueMonth.split('-').map(Number);
      fullMonth = fullMonths[fm - 1] || 'Unknown';
      fullYear = fy || new Date().getFullYear();
    } else {
      const fallbackDate = payment.payment_date ? new Date(payment.payment_date + 'T12:00:00') : new Date();
      fullMonth = fullMonths[fallbackDate.getMonth()];
      fullYear = fallbackDate.getFullYear();
    }
  }
  const now = fullMonths.indexOf(fullMonth) >= 0
    ? new Date(fullYear, fullMonths.indexOf(fullMonth), 1)
    : new Date();
  const nextDueMonth = new Date(now);
  nextDueMonth.setMonth(nextDueMonth.getMonth() + 1);
  const nextDue = `5th ${fullMonths[nextDueMonth.getMonth()]} ${nextDueMonth.getFullYear()}`;

  let msg = `Dear ${name}, your rent payment of KES ${formattedAmount} for the month of ${fullMonth} ${fullYear}`;
  if (houseNo) msg += ` for House No. ${houseNo}`;
  if (houseName) msg += `, ${houseName}`;
  msg += ` has been successfully received by GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS.`;

  const dueParts = [];
  if (agreementOutstanding > 0) dueParts.push(`Agreement Fee: KES ${agreementOutstanding.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (depositShortfall > 0) dueParts.push(`Deposit: KES ${depositShortfall.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (currentArrears > 0) dueParts.push(`Arrears: KES ${currentArrears.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (penaltyTotal > 0) dueParts.push(`Penalties: KES ${penaltyTotal.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (maintenanceTotal > 0) dueParts.push(`Maintenance Invoices: KES ${maintenanceTotal.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (otherTotal > 0) dueParts.push(`Other Charges: KES ${otherTotal.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (garbageFeeDue > 0) dueParts.push(`Garbage Fee: KES ${garbageFeeDue.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (currentWaterDue > 0) dueParts.push(`Water Charges: KES ${currentWaterDue.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  dueParts.push(`Monthly Rent: KES ${rentAmount.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  msg += ` Rent Due for ${fullMonth} ${fullYear} was KES ${totalDue.toLocaleString('en-KE', { maximumFractionDigits: 0 })} (${dueParts.join(', ')}).`;

  const allocParts = [];
  if (agreementSettled > 0) allocParts.push(`Agreement Fee: KES ${agreementSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (depositSettled > 0) allocParts.push(`Deposit: KES ${depositSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (arrearsSettled > 0) allocParts.push(`Arrears: KES ${arrearsSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (penaltySettled > 0) allocParts.push(`Penalties: KES ${penaltySettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (maintenanceSettled > 0) allocParts.push(`Maintenance Invoices: KES ${maintenanceSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (otherSettled > 0) allocParts.push(`Other Charges: KES ${otherSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (garbageFeeSettled > 0) allocParts.push(`Garbage Fee: KES ${garbageFeeSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (waterSettled > 0) allocParts.push(`Water Charges: KES ${waterSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (rentSettled > 0) allocParts.push(`Monthly Rent: KES ${rentSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  const creditParts = [];
  if (creditAgreementSettled > 0) creditParts.push(`Agreement Fee: KES ${creditAgreementSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditArrearsSettled > 0) creditParts.push(`Arrears: KES ${creditArrearsSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditPenaltySettled > 0) creditParts.push(`Penalties: KES ${creditPenaltySettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditMaintenanceSettled > 0) creditParts.push(`Maintenance Invoices: KES ${creditMaintenanceSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditOtherSettled > 0) creditParts.push(`Other Charges: KES ${creditOtherSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditGarbageSettled > 0) creditParts.push(`Garbage Fee: KES ${creditGarbageSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditWaterSettled > 0) creditParts.push(`Water Charges: KES ${creditWaterSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditRentSettled > 0) creditParts.push(`Monthly Rent: KES ${creditRentSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (creditDepositSettled > 0) creditParts.push(`Deposit: KES ${creditDepositSettled.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
  if (allocParts.length > 0) {
    msg += ` Your payment has been allocated as follows: ${allocParts.join(' and ')}.`;
  }
  if (creditParts.length > 0) {
    msg += ` Your carried credit of KES ${parseMoney(carriedCredit).toLocaleString('en-KE', { maximumFractionDigits: 0 })} has been applied as follows: ${creditParts.join(' and ')}.`;
  }

  if (futureOutstanding > 0) {
    const remParts = [];
    if (futureAgreement > 0) remParts.push(`Agreement Fee: KES ${futureAgreement.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futureDeposit > 0) remParts.push(`Deposit: KES ${futureDeposit.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futureArrears > 0) remParts.push(`Arrears: KES ${futureArrears.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futurePenalties > 0) remParts.push(`Penalties: KES ${futurePenalties.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futureMaintenance > 0) remParts.push(`Maintenance Invoices: KES ${futureMaintenance.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futureOther > 0) remParts.push(`Other Charges: KES ${futureOther.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futureGarbage > 0) remParts.push(`Garbage Fee: KES ${futureGarbage.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futureWater > 0) remParts.push(`Water Charges: KES ${futureWater.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    if (futureRent > 0) remParts.push(`Monthly Rent: KES ${futureRent.toLocaleString('en-KE', { maximumFractionDigits: 0 })}`);
    msg += ` Your remaining balance is KES ${futureOutstanding.toLocaleString('en-KE', { maximumFractionDigits: 0 })} (${remParts.join(', ')}).`;
  } else {
    msg += ` Your account is fully paid with no outstanding balance.`;
  }

  msg += ` Transaction Ref: ${ref}. Next rent due: ${nextDue}. Thank you.`;
  return msg;
}

function buildOnboardingPreview(tenant, amount) {
  const num = (v) => Number(v || 0);
  const depositShortfall = Math.max(0, num(tenant.deposit_amount) - num(tenant.deposit_paid));
  const rentDue = Math.max(0, num(tenant.rent_amount) - num(tenant.rent_paid_this_month));
  const garbageFeeBefore = Math.max(0, num(tenant.garbage_fee_amount) - num(tenant.garbage_fee_paid));
  const waterChargeBefore = Math.max(0, num(tenant.water_charge_amount) - num(tenant.water_charge_paid));
  const agreementOutstanding = num(tenant.agreement_outstanding);
  let remaining = num(amount);
  let agreementSettled = 0;
  let depositSettled = 0;
  let rentSettled = 0;
  let garbageFeeSettled = 0;
  let waterSettled = 0;
  if (agreementOutstanding > 0 && remaining > 0) { agreementSettled = Math.min(agreementOutstanding, remaining); remaining -= agreementSettled; }
  if (depositShortfall > 0 && remaining > 0) { depositSettled = Math.min(depositShortfall, remaining); remaining -= depositSettled; }
  if (rentDue > 0 && remaining > 0) { rentSettled = Math.min(rentDue, remaining); remaining -= rentSettled; }
  if (garbageFeeBefore > 0 && remaining > 0) { garbageFeeSettled = Math.min(garbageFeeBefore, remaining); remaining -= garbageFeeSettled; }
  if (waterChargeBefore > 0 && remaining > 0) { waterSettled = Math.min(waterChargeBefore, remaining); remaining -= waterSettled; }
  const otherSettled = remaining;
  const totalDue = agreementOutstanding + depositShortfall + rentDue + garbageFeeBefore + waterChargeBefore;
  return {
    agreementOutstanding,
    depositShortfallBefore: depositShortfall,
    rentDue,
    garbageFeeBefore,
    waterChargeBefore,
    agreementSettled,
    depositSettled,
    rentSettled,
    garbageFeeSettled,
    waterSettled,
    otherSettled,
    remainingAgreement: Math.max(0, agreementOutstanding - agreementSettled),
    remainingDeposit: Math.max(0, depositShortfall - depositSettled),
    remainingRent: Math.max(0, rentDue - rentSettled),
    remainingGarbage: Math.max(0, garbageFeeBefore - garbageFeeSettled),
    remainingWater: Math.max(0, waterChargeBefore - waterSettled),
    remainingOther: Math.max(0, otherSettled),
    remainingBalance: Math.max(0, totalDue - num(amount)),
    onboardingTotal: totalDue,
  };
}

router.post('/parse-message', async (req, res) => {
  try {
    const parsed = parseMpesaMessage(req.body?.raw_message);
    const matches = await store.findTenantsForPaymentLookup({
      phoneNumber: parsed.phone_number,
      tenantCode: parsed.accountNumber || parsed.tenant_code,
      paybillNumber: parsed.house_number,
    });

    // Tenant selection must be deterministic and use the CORRECT tenant's
    // active configuration (SB1 class, 2026-11-05): the lookup OR-matches
    // phone / account code / paybill and used to return the first match by
    // NAME - a shared sender phone could suggest a different unit and display
    // THAT unit's rent. An exact account-code match always wins; the name
    // order is only a fallback for phone-only messages.
    const codeKey = String(parsed.accountNumber || parsed.tenant_code || '').trim().toUpperCase();
    const exactMatch = codeKey
      ? matches.find((m) => String(m.tenant_code || '').trim().toUpperCase() === codeKey)
      : null;
    const suggestedTenant = exactMatch || matches[0] || null;
    const payDateStr = parsed.payment_date || new Date().toISOString().slice(0, 10);
    const previewPayment = {
      amount: parsed.amount,
      mpesa_reference: parsed.mpesa_reference,
      payment_date: payDateStr,
    };

    // Derive billing_period from tenant's rent_due_date.
    // The billing period is always the month of rent_due_date — the payment date
    // only determines whether it's early or late, not which month it covers.
    // A date/paybill that conflicts with this cycle is surfaced as a WARNING:
    // the operator must verify before approving (never silently retag it).
    if (suggestedTenant && suggestedTenant.rent_due_date) {
      previewPayment.billing_period = String(suggestedTenant.rent_due_date).slice(0, 7);
    }

    const paybillMatches = parsed.paybill_number
      ? await store.findTenantsForPaymentLookup({ paybillNumber: parsed.paybill_number })
      : [];
    const verification_warnings = parseVerificationWarnings(parsed, suggestedTenant, paybillMatches);

    let duplicate = null;
    if (parsed.mpesa_reference) {
      const existing = await store.findPaymentByReference(parsed.mpesa_reference);
      if (existing) {
        const plotName = existing.property_name || '—';
        const unitNo = existing.unit_label || existing.tenant_code || '—';
        duplicate = {
          tenant_name: existing.tenant_name,
          property_name: plotName,
          unit_number: unitNo,
          amount: existing.amount,
          payment_date: existing.payment_date,
          approved_at: existing.approved_at,
          status: existing.status,
          receipt_number: existing.receipt_number || null,
          mpesa_reference: existing.mpesa_reference,
        };
      }
    }

    // A duplicate must never regenerate a fresh "fully paid" confirmation.
    const generated_message = !duplicate && suggestedTenant && parsed.amount
      ? await (async () => {
          const hasRentPaymentBefore = await store.hasApprovedRentPaymentFor(suggestedTenant.id);
          const depositShortfall = Math.max(0, Number(suggestedTenant.deposit_amount || 0) - Number(suggestedTenant.deposit_paid || 0));
          if (!hasRentPaymentBefore && depositShortfall > 0) {
            return buildNewTenancyConfirmation(suggestedTenant, previewPayment, buildOnboardingPreview(suggestedTenant, parsed.amount));
          }
          return buildPaymentMessage(suggestedTenant, previewPayment, await store.listPendingPenalties(suggestedTenant.id), await store.listOutstandingWaterInvoices(suggestedTenant.tenant_code).catch(() => []));
        })()
      : null;

    res.json({
      parsed,
      matches,
      suggested_tenant: suggestedTenant,
      generated_message,
      duplicate,
      verification_warnings,
      requires_verification: verification_warnings.length > 0,
      outstanding_invoices: suggestedTenant
        ? await store.listOutstandingRegisterInvoices(suggestedTenant.tenant_code).catch(() => [])
        : [],
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to parse message' });
  }
});

router.post('/approve-from-message', async (req, res) => {
  try {
    const clientTxnId = req.body?.client_txn_id || null;
    // Idempotent replay: this offline transaction was already uploaded.
    if (clientTxnId) {
      const replay = await findReplayedOfflinePayment(clientTxnId);
      if (replay) return res.json(replay);
    }
    const parsed = parseMpesaMessage(req.body?.raw_message);
    let tenantId = req.body?.tenant_id;

    // If tenantId is not provided, try to find tenant by tenant code (from account number after #)
    if (!tenantId && parsed.accountNumber) {
      const matches = await store.findTenantsForPaymentLookup({
        tenantCode: parsed.accountNumber
      });
      if (matches.length > 0) {
        tenantId = matches[0].id;
      }
    }

    if (!tenantId) {
      return res.status(400).json({ error: 'tenant_id required (could not determine from house number)' });
    }
    if (parsed.amount == null) {
      return res.status(400).json({ error: 'Could not detect amount from message' });
    }

    if (parsed.mpesa_reference) {
      const existing = await store.findPaymentByReference(parsed.mpesa_reference);
      if (existing) {
        const plotName = existing.property_name || '—';
        const unitNo = existing.unit_label || existing.tenant_code || '—';
        // Offline sync rejection → manager review queue (Phase 3). Online
        // agents already see this 409 in the UI, so only offline uploads
        // (which carry a client_txn_id) are recorded as conflicts.
        if (clientTxnId) {
          await store.recordSyncConflict({
            clientTxnId,
            opType: 'payment_mpesa',
            tenantCode: existing.tenant_code,
            summary: {
              tenant_name: tenant?.name || null,
              amount: parsed.amount,
              mpesa_reference: parsed.mpesa_reference,
              payment_date: req.body?.payment_date || parsed.payment_date || null,
            },
            reason: `M-Pesa Reference ${parsed.mpesa_reference} is already used by ${existing.tenant_name || 'another tenant'} (${plotName} ${unitNo}, KES ${Number(existing.amount || 0).toLocaleString()}).`,
            existingRef: {
              payment_id: existing.id,
              tenant_name: existing.tenant_name,
              property_name: plotName,
              unit_number: unitNo,
              amount: Number(existing.amount || 0),
              payment_date: existing.payment_date,
              receipt_number: existing.receipt_number || null,
            },
          }).catch(() => {});
        }
        return res.status(409).json({
          error: 'Duplicate reference',
          message: `Approval Failed: M-Pesa Reference ${parsed.mpesa_reference} has already been used for an approved payment.`,
          conflict: !!clientTxnId,
          duplicate: {
            tenant_name: existing.tenant_name,
            property_name: plotName,
            unit_number: unitNo,
            amount: existing.amount,
            payment_date: existing.payment_date,
            approved_at: existing.approved_at,
            status: existing.status,
            receipt_number: existing.receipt_number || null,
            mpesa_reference: existing.mpesa_reference,
          },
        });
      }
    }

    const tenant = await store.getTenant(tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    // Parse date safely: the M-Pesa text yields MM/DD/YYYY (or ISO). Concatenating
    // 'T12:00:00' to a non-ISO string makes an Invalid Date and toISOString() throws
    // (the 500). Normalise to a real Date, fall back to null when unparseable.
    const parsedDate = (() => {
      const raw = req.body?.payment_date || parsed.payment_date;
      if (!raw) return null;
      const s = String(raw).trim();
      const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + 'T12:00:00') : new Date(s);
      return isNaN(d.getTime()) ? null : d;
    })();

    const payment = await store.createPayment({
      tenant_id: tenantId,
      amount: parsed.amount,
      mpesa_reference: parsed.mpesa_reference,
      notes: parsed.raw ? `Parsed from message: ${parsed.raw}` : null,
      status: 'Pending',
      payment_date: parsedDate ? parsedDate.toISOString().slice(0, 10) : (req.body?.payment_date || parsed.payment_date || undefined),
      payment_mode: 'M-Pesa',
      sender_account: parsed.phone_number || null,
      payment_datetime: parsedDate ? parsedDate.toISOString() : null,
      client_txn_id: clientTxnId,
      source: 'mpesa_parse',
    });
    if (payment && payment.error) {
      // Parsed messages must never create payments against incomplete or
      // non-existent tenancies — reject before anything else happens.
      return res.status(409).json({ error: payment.error, code: payment.code });
    }
    if (payment._idempotentReplay) {
      const replayTenant = await store.getTenant(payment.tenant_code);
      return res.json({
        success: true,
        parsed,
        payment: { ...payment, tenant_id: payment.tenant_code },
        tenant: replayTenant,
        whatsapp: { status: 'Already processed' },
        already_synced: true,
        payment_id: payment.id,
      });
    }

    const approved = await store.approvePayment(payment.id);
    if (approved && approved.error) {
      // Incomplete/absent tenancy at approval time: no receipt, no allocation,
      // no WhatsApp confirmation. The Pending payment stays for review.
      return res.status(409).json({ error: approved.error, code: approved.code, payment_id: payment.id });
    }
    if (!approved) {
      return res.status(500).json({ error: 'Failed to approve payment after creating it' });
    }

    // ── Stage 3: AFTER payment approval - flag (never silently fix) any
    //    allocation / balance inconsistency for correction.
    let postPayValidation = { flagged: [] };
    try {
      const financialValidator = require('../services/financialValidator');
      postPayValidation = await financialValidator.flagIssues(
        await financialValidator.validatePostPayment(approved.payment && approved.payment.id || payment.id), 'post-payment-check');
    } catch (err) { console.error('[Payment] post-payment validation failed:', err.message); }

    // Receipt PDF permanence: generation starts immediately (from the final
    // approved data) and runs alongside the text acknowledgement.
    const receiptPromise = ensureReceiptPdf(approved.tenant, approved.payment, approved.allocation);

    // Trigger QR-linked WhatsApp notification (non-blocking)
    try {
      const notifEngine = require('../whatsapp/NotificationEngine');
      const sm = require('../whatsapp/session-manager');
      const engine = new notifEngine(sm);
      engine.trigger('payment_received', {
        tenant: approved.tenant,
        payment: approved.payment,
        allocation: approved.allocation,
      }).catch(() => {});
    } catch (_) {}

    let whatsappResult = { status: 'Skipped' };

    if (approved.allocation && approved.allocation.overpayment > 0) {
      const receiptDoc = await receiptPromise;
      // Every payment type gets BOTH the confirmation text and the PDF
      // receipt — advanced/overpayment included.
      const isOnboarding = !!(approved.allocation && approved.allocation.onboarding);
      const wa = await sendReceiptAndReport(approved.tenant, approved.payment, approved.allocation, isOnboarding);
      const pdf = await sendReceiptPdf(approved.tenant, approved.payment, receiptDoc, approved.allocation);
      res.json({
        success: true,
        parsed,
        payment: approved.payment,
        tenant: approved.tenant,
        whatsapp: { ...wa, overpayment_resolution: 'Pending Overpayment Resolution' },
        overpayment: approved.allocation.overpayment,
        pdf,
        payment_id: approved.payment.id,
        receipt: receiptDoc ? { id: receiptDoc.id, doc_number: receiptDoc.doc_number, filename: receiptDoc.filename } : null,
      });
      return;
    }

    const isOnboarding = !!(approved.allocation && approved.allocation.onboarding);
    const paidUpToForMessage = await store.getRentPaidUpTo(approved.tenant.tenant_code).catch(() => null);
    const finalContextForMessage = await store
      .getReceiptFinalContext(approved.tenant, approved.payment, approved.allocation).catch(() => null);
    const generated_message = isOnboarding
      ? buildNewTenancyConfirmation(approved.tenant, approved.payment, approved.allocation)
      : buildPaymentConfirmation(approved.tenant, approved.payment, approved.allocation, paidUpToForMessage, finalContextForMessage);

    // Awaited (bounded) — the response carries the real delivery status.
    const [waResult, receiptDoc] = await Promise.all([
      sendReceiptAndReport(approved.tenant, approved.payment, approved.allocation, isOnboarding),
      receiptPromise,
    ]);
    // The PDF travels together with the acknowledgement text.
    const pdf = await sendReceiptPdf(approved.tenant, approved.payment, receiptDoc, approved.allocation);

    res.json({
      success: true,
      parsed,
      payment: approved.payment,
      tenant: approved.tenant,
      allocation: approved.allocation,
      whatsapp: waResult,
      pdf,
      receipt: receiptDoc ? { id: receiptDoc.id, doc_number: receiptDoc.doc_number, filename: receiptDoc.filename } : null,
      generated_message,
      newTenancy: isOnboarding || null,
    });
  } catch (err) {
    // Race: two simultaneous uploads with the same client_txn_id — the row
    // was created by the parallel request. Return it idempotently.
    if (err && err.code === '23505' && req.body?.client_txn_id) {
      try {
        const replay = await findReplayedOfflinePayment(req.body.client_txn_id);
        if (replay) return res.json(replay);
      } catch (_) {}
    }
    res.status(500).json({ error: 'Failed to approve payment from message', detail: err && err.message });
  }
});

router.post('/approve-cash-pesalink', async (req, res) => {
  try {
    const clientTxnId = req.body?.client_txn_id || null;
    // Idempotent replay of an already-uploaded offline transaction.
    if (clientTxnId) {
      const replay = await findReplayedOfflinePayment(clientTxnId);
      if (replay) return res.json(replay);
    }
    const { payment_mode, amount, payment_date, payment_time, tenant_code, tenant_id } = req.body;
    if (!amount || Number(amount) <= 0) {
      return res.status(400).json({ error: 'Valid amount is required' });
    }
    if (!payment_mode || !['Cash', 'Pesa Link'].includes(payment_mode)) {
      return res.status(400).json({ error: 'payment_mode must be Cash or Pesa Link' });
    }

    let tenantId = tenant_id;
    if (!tenantId && tenant_code) {
      const matches = await store.findTenantsForPaymentLookup({ tenantCode: tenant_code });
      if (matches.length > 0) tenantId = matches[0].id;
    }
    if (!tenantId) {
      return res.status(400).json({ error: 'Tenant not found. Provide tenant_code or tenant_id.' });
    }

    const tenant = await store.getTenant(tenantId);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const paymentDate = payment_date || new Date().toISOString().slice(0, 10);
    const paymentDateTime = payment_time
      ? new Date(`${paymentDate}T${payment_time}:00`).toISOString()
      : new Date(`${paymentDate}T12:00:00`).toISOString();

    const payment = await store.createPayment({
      tenant_id: tenantId,
      amount: Number(amount),
      mpesa_reference: null,
      notes: `${payment_mode} payment recorded manually`,
      status: 'Pending',
      payment_date: paymentDate,
      payment_mode,
      payment_datetime: paymentDateTime,
      client_txn_id: clientTxnId,
      source: 'manual',
    });
    if (payment && payment.error) {
      return res.status(409).json({ error: payment.error, code: payment.code });
    }
    if (payment._idempotentReplay) {
      const replayTenant = await store.getTenant(payment.tenant_code);
      return res.json({
        success: true,
        payment: { ...payment, tenant_id: payment.tenant_code },
        tenant: replayTenant,
        whatsapp: { status: 'Already processed' },
        already_synced: true,
        payment_id: payment.id,
      });
    }

    const approved = await store.approvePayment(payment.id);
    if (approved && approved.error) {
      return res.status(409).json({ error: approved.error, code: approved.code, payment_id: payment.id });
    }
    if (!approved) {
      return res.status(500).json({ error: 'Failed to approve payment' });
    }

    // Receipt PDF permanence: generation starts immediately (from the final
    // approved data) and runs alongside the text acknowledgement.
    const receiptPromise = ensureReceiptPdf(approved.tenant, approved.payment, approved.allocation);

    // Trigger QR-linked WhatsApp notification (non-blocking)
    try {
      const notifEngine = require('../whatsapp/NotificationEngine');
      const sm = require('../whatsapp/session-manager');
      const engine = new notifEngine(sm);
      engine.trigger('payment_received', {
        tenant: approved.tenant,
        payment: approved.payment,
        allocation: approved.allocation,
      }).catch(() => {});
    } catch (_) {}

    if (approved.allocation && approved.allocation.overpayment > 0) {
      const receiptDoc = await receiptPromise;
      // Every payment type gets BOTH the confirmation text and the PDF
      // receipt — advanced/overpayment included.
      const isOnboarding = !!(approved.allocation && approved.allocation.onboarding);
      const wa = await sendReceiptAndReport(approved.tenant, approved.payment, approved.allocation, isOnboarding);
      const pdf = await sendReceiptPdf(approved.tenant, approved.payment, receiptDoc, approved.allocation);
      return res.json({
        success: true,
        payment: approved.payment,
        tenant: approved.tenant,
        whatsapp: { ...wa, overpayment_resolution: 'Pending Overpayment Resolution' },
        overpayment: approved.allocation.overpayment,
        pdf,
        payment_id: approved.payment.id,
        receipt: receiptDoc ? { id: receiptDoc.id, doc_number: receiptDoc.doc_number, filename: receiptDoc.filename } : null,
      });
    }

    const isOnboarding = !!(approved.allocation && approved.allocation.onboarding);
    const paidUpToForMessage = await store.getRentPaidUpTo(approved.tenant.tenant_code).catch(() => null);
    const finalContextForMessage = await store
      .getReceiptFinalContext(approved.tenant, approved.payment, approved.allocation).catch(() => null);
    const generated_message = isOnboarding
      ? buildNewTenancyConfirmation(approved.tenant, approved.payment, approved.allocation)
      : buildPaymentConfirmation(approved.tenant, approved.payment, approved.allocation, paidUpToForMessage, finalContextForMessage);

    // Awaited (bounded) — the response carries the real delivery status.
    const [waCash, receiptDoc] = await Promise.all([
      sendReceiptAndReport(approved.tenant, approved.payment, approved.allocation, isOnboarding),
      receiptPromise,
    ]);
    // The PDF travels together with the acknowledgement text.
    const pdf = await sendReceiptPdf(approved.tenant, approved.payment, receiptDoc, approved.allocation);

    res.json({
      success: true,
      payment: approved.payment,
      tenant: approved.tenant,
      allocation: approved.allocation,
      whatsapp: waCash,
      pdf,
      receipt: receiptDoc ? { id: receiptDoc.id, doc_number: receiptDoc.doc_number, filename: receiptDoc.filename } : null,
      generated_message,
      newTenancy: isOnboarding || null,
    });
  } catch (err) {
    if (err && err.code === '23505' && req.body?.client_txn_id) {
      try {
        const replay = await findReplayedOfflinePayment(req.body.client_txn_id);
        if (replay) return res.json(replay);
      } catch (_) {}
    }
    res.status(500).json({ error: 'Failed to approve cash/pesalink payment: ' + err.message });
  }
});

router.post('/:id/resend-whatsapp', async (req, res) => {
  try {
    const paymentId = req.params.id;
    const payment = await store.findPaymentById(paymentId);
    if (!payment) return res.status(404).json({ error: 'Payment not found' });

    const tenant = await store.getTenant(payment.tenant_id || payment.tenant_code);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    // Build allocation summary reflecting current balances + this payment
    const rentPaidThisMonth = Number(tenant.rent_paid_this_month || 0);
    const remainingRentForMonth = Math.max(0, Number(tenant.rent_amount || 0) - rentPaidThisMonth);
    const penaltyBefore = await store.getOutstandingPenalties(tenant.tenant_code, 'penalty');
    const maintenanceBefore = await store.getOutstandingPenalties(tenant.tenant_code, 'maintenance');
    const otherBefore = await store.getOutstandingPenalties(tenant.tenant_code, 'other');
    const garbageFeeShortfall = Math.max(0, Number(tenant.garbage_fee_amount || 0) - Number(tenant.garbage_fee_paid || 0));

    let remaining = Number(payment.amount || 0);
    let arrearsSettled = 0;
    let penaltySettled = 0;
    let maintenanceSettled = 0;
    let otherSettled = 0;
    let garbageFeeSettled = 0;
    let rentSettled = 0;

    const settleFrom = (due) => {
      if (due <= 0 || remaining <= 0) return 0;
      const s = Math.min(due, remaining);
      remaining -= s;
      return s;
    };

    arrearsSettled = settleFrom(Number(tenant.arrears || 0));
    penaltySettled = settleFrom(penaltyBefore);
    maintenanceSettled = settleFrom(maintenanceBefore);
    otherSettled = settleFrom(otherBefore);
    garbageFeeSettled = settleFrom(garbageFeeShortfall);
    rentSettled = settleFrom(remainingRentForMonth);

    const allocation = {
      paymentType: 'rent',
      depositShortfallBefore: Math.max(0, Number(tenant.deposit_amount || 0) - Number(tenant.deposit_paid || 0)),
      arrearsBefore: Number(tenant.arrears || 0),
      garbageFeeBefore: garbageFeeShortfall,
      rentDue: remainingRentForMonth,
      rentAmount: Number(tenant.rent_amount || 0),
      rentPaidBefore: rentPaidThisMonth,
      penaltiesBefore: penaltyBefore + maintenanceBefore + otherBefore,
      penaltyBefore,
      maintenanceBefore,
      otherBefore,
      depositSettled: 0,
      arrearsSettled,
      garbageFeeSettled,
      rentSettled,
      penaltySettled,
      maintenanceSettled,
      otherSettled,
      remainingArrears: Math.max(0, Number(tenant.arrears || 0) - arrearsSettled),
      remainingPenalties: Math.max(0, penaltyBefore - penaltySettled),
      remainingMaintenance: Math.max(0, maintenanceBefore - maintenanceSettled),
      remainingOther: Math.max(0, otherBefore - otherSettled),
      remainingGarbage: Math.max(0, garbageFeeShortfall - garbageFeeSettled),
      remainingRent: Math.max(0, remainingRentForMonth - rentSettled),
      remainingDeposit: Math.max(0, Number(tenant.deposit_amount || 0) - Number(tenant.deposit_paid || 0)),
      remainingBalance: 0,
      overpayment: Math.max(0, remaining),
    };
    allocation.remainingBalance =
      allocation.remainingDeposit + allocation.remainingArrears + allocation.remainingPenalties + allocation.remainingMaintenance +
      allocation.remainingOther + allocation.remainingGarbage + allocation.remainingRent;

    const waResult = await sendPaymentConfirmation(tenant, payment, allocation);
    res.json({ success: true, whatsapp: waResult });
  } catch (err) {
    res.status(500).json({ error: 'Failed to resend WhatsApp: ' + err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const result = await store.deletePayment(req.params.id, req.user?.username);
    if (result && result.error) {
      return res.status(409).json({ error: result.error, code: result.code });
    }
    if (!result || !result.deleted) {
      return res.status(404).json({ error: 'Payment not found' });
    }
    res.json({ success: true, reversed: !!result.reversed, fallback: !!result.fallback, warnings: result.warnings || [] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete payment' });
  }
});

router.post('/send-report', async (req, res) => {
  try {
    const { phone_number, house_id, mode } = req.body;
    if (mode !== 'download' && !phone_number) {
      return res.status(400).json({ error: 'Phone number required' });
    }

    const payments = await store.listPayments(house_id ? { house_id } : {});
    const house = house_id ? await store.getHouse(house_id) : null;
    const docName = reportDocumentName({ type: 'Payment_Report', houseName: house ? house.house_name : '', date: new Date() });
    
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Payments Report');

    worksheet.columns = [
      { key: 'tenant', width: 25 },
      { key: 'house', width: 15 },
      { key: 'amount', width: 15 },
      { key: 'ref', width: 20 },
      { key: 'receipt', width: 22 },
      { key: 'date', width: 15 }
    ];

    // Row 1 for Logo (compact letterhead: 70pt keeps frozen headers usable)
    worksheet.insertRow(1, []);
    worksheet.mergeCells('A1:F1');
    worksheet.getRow(1).height = 70;

    const logoPath = resolveLogoPath();
    if (logoPath) {
      const imageId = workbook.addImage({
        filename: logoPath,
        extension: getLogoExtension(),
      });
      worksheet.addImage(imageId, {
        tl: { col: 1.8, row: 0.1 },
        ext: { width: 60, height: 60 }
      });
    }

    // Row 2 for Heading
    worksheet.insertRow(2, ['GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS PAYMENTS REPORT']);
    worksheet.mergeCells('A2:F2');
    worksheet.getCell('A2').font = { bold: true, size: 14 };
    worksheet.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
    worksheet.getRow(2).height = 24;

    // Row 3 Spacing
    worksheet.insertRow(3, []);

    // Row 4 Headers
    const headerRow = worksheet.insertRow(4, ['Tenant Name', 'House Number', 'Amount', 'M-PESA Reference', 'Receipt Number', 'Date Paid']);
    headerRow.font = { bold: true };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD3D3D3' } };

    let totalAmount = 0;
    payments.forEach(p => {
      worksheet.addRow({
        tenant: p.tenant_name || '',
        house: p.tenant_code || '',
        amount: p.amount,
        ref: p.mpesa_reference || '',
        receipt: p.receipt_number || '',
        date: p.payment_date
      });
      totalAmount += Number(p.amount) || 0;
    });

    worksheet.addRow([]);
    const totalRow = worksheet.addRow({ tenant: 'TOTAL PAID', house: '', amount: totalAmount, ref: '', receipt: '', date: '' });
    totalRow.font = { bold: true };

    // Auto-fit widths, wrapping, row heights, frozen header, A4 print setup.
    formatWorksheet(worksheet, { dataStartRow: 4, headerRowNum: 4, printLandscape: true, repeatHeaderRows: [4], moneyCols: [3] });

    if (mode === 'download') {
      return streamWorkbook(res, workbook, 'Payment_Report', 'Payment_Report', docName);
    }

    // Same generation + delivery pipeline as every other report send.
    await sendExcelReport(phone_number, workbook, docName, 'Here is the requested Excel payment report.');

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    if (err && err.reportStage === 'send') {
      return res.status(502).json({
        stage: 'send',
        error: 'Report was generated successfully, but WhatsApp delivery failed: ' + err.message,
      });
    }
    res.status(500).json({ stage: 'generate', error: 'Failed to generate and send report' });
  }
});

router.post('/reconcile', async (req, res) => {
  try {
    const tenantCode = req.body?.tenant_code || null;
    if (tenantCode) {
      const result = await store.reconcileTenant(tenantCode);
      res.json({ success: true, reconciliation: result });
    } else {
      const result = await store.reconcileAllTenants();
      res.json({ success: true, message: 'Historical reconciliation completed.', ...result });
    }
  } catch (err) {
    res.status(500).json({ error: 'Reconciliation failed: ' + err.message });
  }
});

router.all('/collection-report', async (req, res) => {
  try {
    const src = req.method === 'GET' ? req.query : (req.body || {});
    const house_id = src.house_id || null;
    const billing_month = src.billing_month || src.month || null;
    const mode = src.mode || (req.method === 'GET' ? 'download' : 'send');
    const phone_number = src.phone_number || null;
    if (!billing_month) return res.status(400).json({ error: 'billing_month required (YYYY-MM)' });
    if (mode !== 'download' && !phone_number) return res.status(400).json({ error: 'Phone number required for send mode' });

    const data = await store.getPropertyCollectionReport(house_id || null, billing_month);
    const docName = reportDocumentName({
      type: 'Collection_Report',
      houseName: data.property_name,
      date: new Date(billing_month + '-01'),
    });

    const FULL_MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const [by, bm] = billing_month.split('-').map(Number);
    const monthLabel = `${FULL_MONTHS[bm - 1]} ${by}`;

    const workbook = new ExcelJS.Workbook();

    // ===== SHEET 1: Collection Report =====
    const ws1 = workbook.addWorksheet('Collection Report', {
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    ws1.columns = [
      { key: 'unit', width: 10 },
      { key: 'tenant_name', width: 20 },
      { key: 'rent', width: 12 },
      { key: 'balance_bf', width: 12 },
      { key: 'current_rent', width: 13 },
      { key: 'other_charges', width: 12 },
      { key: 'total_expected', width: 14 },
      { key: 'amount_paid', width: 12 },
      { key: 'ref_code', width: 14 },
      { key: 'receipt', width: 18 },
      { key: 'date_paid', width: 12 },
      { key: 'balance_cf', width: 12 },
      { key: 'status', width: 14 },
    ];

    const logoPath = resolveLogoPath();
    const logoExt = getLogoExtension();
    let rowNum = addReportHeader(workbook, ws1, 'PAYMENT & RENT COLLECTION REPORT', 'M', logoPath, logoExt);

    // Metadata row
    const metaRow = ws1.insertRow(rowNum, [`Property: ${data.property_name}  |  Billing Month: ${monthLabel}  |  Report Generated: ${new Date().toLocaleString('en-KE')}`]);
    ws1.mergeCells(`A${rowNum}:M${rowNum}`);
    ws1.getCell(`A${rowNum}`).font = { size: 9, color: { argb: 'FF666666' } };
    ws1.getCell(`A${rowNum}`).alignment = { horizontal: 'center' };
    ws1.getRow(rowNum).height = 14;
    rowNum++;
    // No extra blank row — go straight to headers

    // Column headers
    const headerRow = ws1.insertRow(rowNum, [
      'House No.', 'Tenant Name', 'Rent (KES)', 'Balance B/F (KES)', 'Current Rent Due (KES)',
      'Other Charges (KES)', 'Total Expected (KES)', 'Amount Paid (KES)',
      'REF: CODE', 'Receipt No.', 'Date Paid', 'Balance C/F (KES)', 'Status'
    ]);
    headerRow.font = { bold: true, size: 9 };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD3D3D3' } };
    headerRow.alignment = { wrapText: true, vertical: 'middle' };
    headerRow.height = 16;
    const headerRowNum = rowNum;
    rowNum++;

    // Data rows
    for (const r of data.rows) {
      const row = ws1.insertRow(rowNum, [
        r.unit, r.tenant_name, r.rent, r.balance_bf, r.current_rent_due,
        r.other_charges, r.total_expected, r.amount_paid,
        r.mpesa_references || '—', r.receipt_numbers || '—', r.dates_paid || '—',
        r.balance_cf, r.status,
      ]);
      // Color status
      const statusCell = row.getCell(13);
      if (r.status === 'PAID') statusCell.font = { color: { argb: 'FF166534' } };
      else if (r.status === 'PARTIALLY PAID') statusCell.font = { color: { argb: 'FF92400E' } };
      else if (r.status === 'UNPAID') statusCell.font = { color: { argb: 'FFDC2626' } };
      else if (r.status.includes('OVERPAID')) statusCell.font = { color: { argb: 'FF1E40AF' } };
      rowNum++;
    }

    // Summary section — immediately after data (no extra blank rows)
    const s = data.summary;
    const entries = [
      ['Total Units:', s.total_units],
      ['Total Expected Rent:', `KES ${formatKes(s.total_expected_rent)}`],
      ['Total Other Charges:', `KES ${formatKes(s.total_other_charges)}`],
      ['Total Expected Collection:', `KES ${formatKes(s.total_expected)}`],
      ['Total Amount Collected:', `KES ${formatKes(s.total_collected)}`],
      ['Total Outstanding:', `KES ${formatKes(s.total_outstanding)}`],
      ['Total Overpayment/Credit:', `KES ${formatKes(s.total_overpayment)}`],
      ['Collection Percentage:', `${s.collection_percentage.toFixed(2)}%`],
    ];
    rowNum = addSummarySection(ws1, rowNum, `${monthLabel.toUpperCase()} COLLECTION SUMMARY`, entries, 'M');

    rowNum++; // single blank line between summary sections
    const statusEntries = [
      ['Fully Paid:', `${s.count_paid} tenants`],
      ['Partially Paid:', `${s.count_partial} tenants`],
      ['Unpaid:', `${s.count_unpaid} tenants`],
      ['Overpaid/Credit:', `${s.count_overpaid} tenants`],
    ];
    rowNum = addSummarySection(ws1, rowNum, 'COLLECTION STATUS SUMMARY', statusEntries, 'M');

    // Apply formatting: auto-fit, wrapping, frozen header, print titles,
    // readable financial number formats.
    formatWorksheet(ws1, {
      dataStartRow: headerRowNum,
      headerRowNum,
      printLandscape: true,
      repeatHeaderRows: [headerRowNum],
      moneyCols: [3, 4, 5, 6, 7, 8, 12],
    });

    // ===== SHEET 2: Payment Transactions =====
    const ws2 = workbook.addWorksheet('Payment Transactions', {
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1 },
    });
    ws2.columns = [
      { key: 'date', width: 12 },
      { key: 'unit', width: 10 },
      { key: 'tenant', width: 20 },
      { key: 'amount', width: 12 },
      { key: 'ref_code', width: 14 },
      { key: 'receipt', width: 18 },
      { key: 'billing_period', width: 12 },
      { key: 'type', width: 10 },
    ];

    ws2.insertRow(1, [`PAYMENT TRANSACTIONS — ${monthLabel} — ${data.property_name}`]);
    ws2.mergeCells('A1:H1');
    ws2.getCell('A1').font = { bold: true, size: 10 };
    ws2.getCell('A1').alignment = { horizontal: 'center' };
    ws2.getRow(1).height = 16;

    const txnHeader = ws2.insertRow(2, ['Date', 'House No.', 'Tenant Name', 'Amount (KES)', 'REF: CODE', 'Receipt No.', 'Billing Period', 'Type']);
    txnHeader.font = { bold: true, size: 9 };
    txnHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD3D3D3' } };
    txnHeader.alignment = { wrapText: true, vertical: 'middle' };
    txnHeader.height = 14;

    for (const txn of data.transactions) {
      ws2.addRow({
        date: txn.date,
        unit: txn.unit,
        tenant: txn.tenant_name,
        amount: txn.amount,
        ref_code: txn.mpesa_reference || '—',
        receipt: txn.receipt_number || '—',
        billing_period: txn.billing_period,
        type: txn.payment_type,
      });
    }

    formatWorksheet(ws2, { dataStartRow: 2, headerRowNum: 2, printLandscape: true, repeatHeaderRows: [2], moneyCols: [4] });

    if (mode === 'download') {
      return streamWorkbook(res, workbook, 'Collection_Report', 'Collection_Report', docName);
    }

    await sendExcelReport(phone_number, workbook, docName, `Here is the ${monthLabel} collection report for ${data.property_name}.`);
    res.json({ success: true, summary: data.summary });
  } catch (err) {
    console.error('[Reports] collection-report:', err);
    if (err && err.reportStage === 'send') {
      return res.status(502).json({
        stage: 'send',
        error: 'Report was generated successfully, but WhatsApp delivery failed: ' + err.message,
      });
    }
    res.status(500).json({ stage: 'generate', error: 'Failed to generate collection report: ' + err.message });
  }
});

// Reverse a FALSE tenant payment confirmation (authorized/admin only).
// The row is retained (status -> Reversed) and audited; every financial
// calculation (arrears sync, rent collections, landlord ledger) excludes it.
router.post('/:id/reverse-false', requireAdmin, async (req, res) => {
  try {
    const { reverseFalsePayment } = require('../services/landlordCommission');
    const result = await reverseFalsePayment(Number(req.params.id), {
      actor: req.user?.username,
      reason: req.body?.reason,
      recompute: req.body?.recompute !== false,
    });
    if (result.error) {
      const status = result.code === 'NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Reversal failed: ' + err.message });
  }
});

module.exports = router;
