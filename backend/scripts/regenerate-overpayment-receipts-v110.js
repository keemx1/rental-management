/**
 * v110 — regenerate genuine OVERPAYMENT RECEIPT PDFs in place.
 *
 * Management-only document refresh. No payment, tenant balance, allocation,
 * receipt number or filename is changed; no message is sent. Existing document
 * rows are updated through store.updateReceiptDocument so each payment keeps
 * exactly ONE receipt link. Rows previously labelled as overpayment receipts
 * but actually carrying a mixed rent payment are restored to the NORMAL
 * template in the same audited pass.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const fs = require('fs');
const { query } = require('../config/database');
const store = require('../storage/store');
const { isOverpaymentReceipt, generateAndStoreReceipt } = require('../services/documentStore');

(async () => {
  // V110_ONLY_TITLED=1 limits the pass to documents already carrying the new
  // title (used for a final refresh after helper changes); the default also
  // restores mixed receipts that were previously mislabelled.
  const onlyTitled = process.env.V110_ONLY_TITLED === '1';
  const rows = (await query(
    `SELECT p.*, p.payment_date::text AS payment_date
       FROM payments p
       JOIN documents d ON d.payment_id = p.id AND d.doc_type = 'receipt'
      WHERE p.status = 'Approved'
        AND p.tenancy_id IS NULL
        AND (d.title ILIKE 'Overpayment Receipt%'
          OR (NOT $1 AND (
            COALESCE(p.overpayment_amount, 0) > 0
            OR p.allocation_breakdown::text LIKE '%"overpayment"%'
            OR p.allocation_breakdown::text LIKE '%"originalOverpayment"%'
          )))
      ORDER BY p.payment_date ASC, p.id ASC`,
    [onlyTitled]
  )).rows;

  let regenerated = 0;
  let restored = 0;
  let skipped = 0;
  let failed = 0;
  const touched = [];

  for (const payment of rows) {
    const tenant = await store.getTenant(payment.tenant_code);
    if (!tenant) { skipped++; continue; }
    const allocation = payment.allocation_breakdown || {};
    const overpaymentReceipt = isOverpaymentReceipt(payment, allocation);
    const before = await store.findReceiptDocument(payment.id);
    if (!before) { skipped++; continue; }
    // A few legacy PDF paths are held open by desktop viewers. Puppeteer cannot
    // overwrite those in place on Windows; move the old file aside so the
    // SAME filename is written fresh, then remove the backup on success.
    const target = before.file_path;
    const backup = `${target}.v110-bak`;
    let movedAside = false;
    if (target && fs.existsSync(target)) {
      try { fs.renameSync(target, backup); movedAside = true; } catch (_) {}
    }
    try {
      const creditSummary = await store.getOverpaymentConsolidation(tenant.tenant_code);
      const doc = await generateAndStoreReceipt(tenant, payment, allocation, creditSummary);
      const after = await store.findReceiptDocument(payment.id);
      if (!doc || !after || Number(after.id) !== Number(before.id)) {
        throw new Error('receipt document was not updated in place');
      }
      if (movedAside && fs.existsSync(backup)) fs.unlinkSync(backup);
      if (overpaymentReceipt) regenerated++; else restored++;
      touched.push({
        tenant_code: tenant.tenant_code,
        receipt_number: payment.receipt_number,
        payment_id: payment.id,
        document_id: after.id,
        amount: Number(payment.amount),
        template: overpaymentReceipt ? 'overpayment' : 'normal',
      });
    } catch (err) {
      if (movedAside && fs.existsSync(backup) && !fs.existsSync(target)) {
        try { fs.renameSync(backup, target); } catch (_) {}
      }
      failed++;
      console.error(`[v110] FAILED ${payment.receipt_number}: ${err.message}`);
    }
  }

  await query(
    `INSERT INTO audit_log (actor, action, entity_type, entity_id, details, created_at)
     VALUES ('system-v110', 'overpayment_receipt_regenerated', 'document', 'bulk', $1, NOW())`,
    [JSON.stringify({
      reason: 'Dedicated overpayment receipt template + authoritative Rent Paid Up To added; existing PDFs refreshed in place. Mixed rent receipts restored to the normal template. No payment, balance, allocation or receipt identity changed; no message sent.',
      regenerated, restored, skipped, failed, touched,
    })]
  );

  console.log(JSON.stringify({ scanned: rows.length, regenerated, restored, skipped, failed, touched }, null, 2));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
