const express = require('express');
const { requireAuthActive, requireAdmin } = require('../middleware/auth');
const store = require('../storage/store');
const whatsapp = require('../config/whatsapp');
const { generateAndStoreExitInvoice } = require('../services/documentStore');

const router = express.Router();
router.use(requireAuthActive);

router.get('/', async (req, res) => {
  try {
    const invoices = await store.listExitInvoices(req.query.tenant_code || null, {
      tenant_id: req.query.tenant_id || null,
      tenancy_id: req.query.tenancy_id || null,
    });
    res.json({ exit_invoices: invoices });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list exit invoices' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const invoice = await store.getExitInvoice(req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Exit invoice not found' });
    res.json({ exit_invoice: invoice });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get exit invoice' });
  }
});

// Opening and editing exit settlements is a management action. Drafts remain
// independent of previous finalized tenancies and are finalized explicitly.
router.post('/', requireAdmin, async (req, res) => {
  try {
    const { tenant_code, tenant_id, tenancy_id, lines, move_out_date, reason, outstanding_balance,
      rent_treatment, rent_charged_amount, pro_rated_days, rent_treatment_reason,
      water_charges, client_txn_id,
      deposit_treatment, deposit_applied_to_rent, deposit_applied_to_deductions, settlement_decision_reason } = req.body || {};
    if (!tenant_code) {
      return res.status(400).json({ error: 'tenant_code required' });
    }
    // Idempotent replay of an already-uploaded offline move-out settlement.
    if (client_txn_id) {
      const replay = await store.findRecordByClientTxnId('exit_invoices', client_txn_id);
      if (replay) {
        const full = await store.getExitInvoice(replay.id);
        return res.json({ exit_invoice: full || replay, already_synced: true });
      }
    }
    const invoice = await store.createExitInvoice(tenant_code, {
      tenant_id, tenancy_id,
      lines: Array.isArray(lines) ? lines : [],
      move_out_date, reason, outstanding_balance,
      rent_treatment, rent_charged_amount, pro_rated_days, rent_treatment_reason,
      water_charges: water_charges != null ? Number(water_charges) : undefined,
      client_txn_id: client_txn_id || null,
      deposit_treatment, deposit_applied_to_rent, deposit_applied_to_deductions, settlement_decision_reason,
    });
    if (invoice && invoice._idempotentReplay) {
      return res.json({ exit_invoice: invoice, already_synced: true });
    }
    if (!invoice) return res.status(404).json({ error: 'Tenant not found' });
    if (invoice.error) {
      const status = ['TENANT_ID_MISMATCH', 'TENANCY_ID_MISMATCH', 'NO_ACTIVE_TENANCY'].includes(invoice.code) ? 409 : 400;
      return res.status(status).json({ error: invoice.error, code: invoice.code });
    }
    await store.logAudit({
      actor: req.user?.username,
      action: 'exit_invoice_created',
      entityType: 'tenant',
      entityId: tenant_code,
      details: { exit_number: invoice.exit_number, lines: invoice.lines.length },
    });
    res.status(201).json({ exit_invoice: invoice });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create exit invoice: ' + err.message });
  }
});

router.put('/:id', requireAdmin, async (req, res) => {
  try {
    const { tenant_id, tenancy_id, lines, move_out_date, reason, outstanding_balance,
      rent_treatment, rent_charged_amount, pro_rated_days, rent_treatment_reason,
      water_charges,
      deposit_treatment, deposit_applied_to_rent, deposit_applied_to_deductions, settlement_decision_reason } = req.body || {};
    const patch = {
      tenant_id, tenancy_id,
      lines: lines !== undefined ? lines : undefined,
      move_out_date, reason, outstanding_balance,
      rent_treatment, rent_charged_amount, pro_rated_days, rent_treatment_reason,
      water_charges: water_charges != null ? Number(water_charges) : undefined,
      deposit_treatment, deposit_applied_to_rent, deposit_applied_to_deductions, settlement_decision_reason,
    };
    const invoice = await store.updateExitInvoice(req.params.id, patch);
    if (!invoice) return res.status(404).json({ error: 'Exit invoice not found' });
    if (invoice.error) {
      const status = ['EXIT_INVOICE_FINALIZED', 'TENANT_ID_MISMATCH', 'TENANCY_ID_MISMATCH'].includes(invoice.code) ? 409 : 400;
      return res.status(status).json({ error: invoice.error, code: invoice.code });
    }
    res.json({ exit_invoice: invoice });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update exit invoice: ' + err.message });
  }
});

// Amend a FINALIZED settlement (Deposit Refund editing, Phase 1).
// Management-only, confirmation required. Recalculates every dependent
// figure, syncs the linked deposit refund record and writes an audit entry
// with the original vs amended figures (see store.amendFinalizedExitInvoice).
router.post('/:id/amend', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await store.amendFinalizedExitInvoice(req.params.id, {
      confirm: body.confirm === true,
      reason: body.reason,
      lines: body.lines,
      rent_treatment: body.rent_treatment,
      rent_charged_amount: body.rent_charged_amount != null ? Number(body.rent_charged_amount) : null,
      pro_rated_days: body.pro_rated_days,
      rent_treatment_reason: body.rent_treatment_reason,
      settlement_decision_reason: body.settlement_decision_reason,
      move_out_date: body.move_out_date,
    }, req.user?.username);
    if (!result) return res.status(404).json({ error: 'Exit invoice not found' });
    if (result.error) {
      const status = ['EXIT_INVOICE_NOT_FINALIZED', 'CONFIRMATION_REQUIRED', 'DUPLICATE_DEDUCTION', 'EXIT_CANCELLED'].includes(result.code)
        ? 409 : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    res.json({ exit_invoice: result.exit_invoice, refund: result.refund });
  } catch (err) {
    res.status(500).json({ error: 'Failed to amend exit invoice: ' + err.message });
  }
});

// Amendment audit trail (original vs amended figures, date, responsible user).
router.get('/:id/amendments', async (req, res) => {
  try {
    const rows = await store.listAuditLog('exit_invoice', String(req.params.id), 100);
    res.json({ amendments: rows.filter((r) => r.action === 'exit_settlement_amended') });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load amendment history: ' + err.message });
  }
});

// Manual finalization is a management-only action. Drafts stay Draft until
// this endpoint is called; vacating a unit can never finalize one.
router.post('/:id/finalize', requireAdmin, async (req, res) => {
  try {
    const { move_out_date, reason, tenant_id, tenancy_id } = req.body || {};
    const invoice = await store.finalizeExitInvoice(req.params.id,
      { move_out_date, reason, tenant_id, tenancy_id }, req.user?.username);
    if (!invoice) return res.status(404).json({ error: 'Exit invoice not found' });
    if (invoice.error) {
      const status = ['EXIT_ALREADY_FINALIZED', 'DUPLICATE_FINALIZED_EXIT', 'DUPLICATE_REFUND', 'TENANT_ID_MISMATCH', 'TENANCY_ID_MISMATCH'].includes(invoice.code) ? 409 : 400;
      return res.status(status).json({ error: invoice.error, code: invoice.code });
    }
    await store.logAudit({
      actor: req.user?.username,
      action: 'exit_invoice_finalized',
      entityType: 'tenant',
      entityId: invoice.tenant_code,
      details: { exit_number: invoice.exit_number },
    });
    res.json({ exit_invoice: invoice });
  } catch (err) {
    res.status(500).json({ error: 'Failed to finalize exit invoice: ' + err.message });
  }
});

router.delete('/:id', requireAdmin, async (req, res) => {
  try {
    const ok = await store.deleteExitInvoice(req.params.id);
    if (ok && ok.error) return res.status(409).json({ error: ok.error, code: ok.code });
    if (!ok) return res.status(404).json({ error: 'Exit invoice not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete exit invoice' });
  }
});

router.post('/:id/send', async (req, res) => {
  try {
    const mode = req.body.mode || 'download';
    const invoice = await store.getExitInvoice(req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Exit invoice not found' });
    if (invoice.status !== 'Finalized') {
      return res.status(400).json({ error: 'Exit invoice must be finalized before downloading or sending.' });
    }

    const tenant = await store.getTenant(invoice.tenant_code);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const doc = await generateAndStoreExitInvoice(invoice.id, req.user?.username);
    if (!doc) return res.status(500).json({ error: 'Failed to generate exit invoice PDF' });

    const mark = (action) => {
      if (doc.register_id) store.markInvoiceRegister({ id: doc.register_id, action }).catch(() => {});
    };

    const caption = `Hello ${tenant.name}, please find attached your exit invoice ${invoice.exit_number} for unit ${invoice.unit_label || invoice.tenant_code}.`;

    if (mode === 'download') {
      mark('download');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${doc.filename}"`);
      res.setHeader('X-Exit-Number', invoice.exit_number);
      return res.sendFile(doc.file_path, err => {
        if (err && !res.headersSent) res.status(500).json({ error: 'Failed to stream exit invoice PDF' });
      });
    }

    try {
      const waResult = await whatsapp.sendDocumentSmart(tenant.phone_number, doc.file_path, caption);
      if (waResult.status !== 'Sent') throw new Error(waResult.failureReason || 'provider could not deliver the document');
      await store.logMessage({
        tenantId: tenant.tenant_code,
        messageType: 'Exit Invoice',
        messageBody: `Exit invoice PDF sent successfully (${invoice.exit_number})`,
        status: 'Sent',
      });
      mark('send');
    } catch (err) {
      await store.logMessage({
        tenantId: tenant.tenant_code,
        messageType: 'Exit Invoice',
        messageBody: 'Failed to send Exit invoice PDF',
        status: 'Failed',
      });
      return res.status(500).json({ error: 'WhatsApp delivery failed: ' + err.message });
    }

    if (mode === 'both') {
      mark('download');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${doc.filename}"`);
      res.setHeader('X-Exit-Number', invoice.exit_number);
      return res.sendFile(doc.file_path, err => {
        if (err && !res.headersSent) res.status(500).json({ error: 'Failed to stream exit invoice PDF' });
      });
    }

    res.json({ success: true, message: 'Exit invoice sent successfully', exit_number: invoice.exit_number });
  } catch (err) {
    res.status(500).json({ error: 'Exit invoice operation failed: ' + err.message });
  }
});

module.exports = router;
