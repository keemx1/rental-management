const express = require('express');
const { requireAuthActive, requireAdmin } = require('../middleware/auth');
const store = require('../storage/store');
const reinstatement = require('../services/depositReinstatement');
const { generateAndStoreUtilizationReceipt, generateAndStoreReceipt } = require('../services/documentStore');

const router = express.Router();
router.use(requireAuthActive);

// Build an OFFICIAL payment receipt for an internal SECURITY DEPOSIT
// UTILIZATION. It reuses the existing receipt number sequence + template and
// deliberately has NO payment row (payment?.id is null, so documents.payment_id
// stays NULL). No new cash/M-Pesa/bank collection is ever created.
async function issueSecurityDepositUtilizationReceipt(rec) {
  const ownerTenant = await store.getTenant(rec.original_tenant_code);
  const destTenant = await store.getTenant(rec.destination_tenant_code);
  const refund = await store.getDepositRefund(rec.deposit_refund_id);
  const breakdown = typeof rec.allocation_breakdown === 'string'
    ? JSON.parse(rec.allocation_breakdown || '[]')
    : (Array.isArray(rec.allocation_breakdown) ? rec.allocation_breakdown : []);
  const sum = (type) => Math.round(breakdown
    .filter((x) => x.charge_type === type)
    .reduce((s, x) => s + Number(x.amount || 0), 0) * 100) / 100;
  const receiptNumber = await store.generateReceiptNumber();
  const utilDate = rec.utilization_date instanceof Date
    ? `${rec.utilization_date.getFullYear()}-${String(rec.utilization_date.getMonth() + 1).padStart(2, '0')}-${String(rec.utilization_date.getDate()).padStart(2, '0')}`
    : String(rec.utilization_date || new Date().toISOString().slice(0, 10)).slice(0, 10);

  const pseudoPayment = {
    id: null, // critical: never linked to a payments(id) row
    receipt_number: receiptNumber,
    amount: Number(rec.amount_utilized || 0),
    payment_date: utilDate,
    billing_period: utilDate.slice(0, 7),
    payment_type: 'security_deposit_utilization',
    payment_mode: 'INTERNAL — NO CASH',
    mpesa_reference: 'N/A — INTERNAL ALLOCATION',
    status: 'Approved',
    utilization: {
      tenancy_reference: destTenant?.tenant_code || rec.destination_tenant_code,
      tenant_name: destTenant?.name || rec.destination_tenant_code,
      property_name: destTenant?.property_name || ownerTenant?.property_name || rec.destination_house_paybill || '—',
      unit: rec.destination_unit || destTenant?.unit_label || '—',
      source_reference: refund?.exit_number || refund?.tenant_code || rec.original_tenant_code,
      allocation_date: utilDate,
      transaction_reference: rec.utilization_ref,
      original_deposit_reference: rec.original_deposit_reference || '—',
      original_deposit_date: rec.original_deposit_date instanceof Date
        ? String(rec.original_deposit_date).slice(0, 10)
        : String(rec.original_deposit_date || '—').slice(0, 10),
      previous_outstanding: Number(rec.previous_outstanding || 0),
      amount_applied: Number(rec.amount_utilized || 0),
      remaining_balance: Number(rec.remaining_outstanding || 0),
      allocations: breakdown,
      fully_settled: Number(rec.remaining_outstanding || 0) <= 0,
    },
  };
  const allocation = {
    paymentType: 'utilization',
    agreementSettled: sum('agreement'),
    depositSettled: sum('deposit'),
    arrearsSettled: sum('arrears'),
    penaltySettled: sum('penalty'),
    maintenanceSettled: sum('maintenance_charge'),
    otherSettled: sum('other_charge'),
    garbageFeeSettled: sum('garbage'),
    waterSettled: sum('water') + sum('water_invoice'),
    rentSettled: sum('rent'),
    remainingBalance: Number(rec.remaining_outstanding || 0),
    overpayment: 0,
  };
  const doc = await generateAndStoreReceipt(destTenant, pseudoPayment, allocation, null);
  if (doc && doc.id) {
    await store.linkDepositRefundUtilizationReceipt(rec.id, doc.id, receiptNumber);
    rec.receipt_document_id = doc.id;
    rec.receipt_number = receiptNumber;
  }
  return doc;
}

router.get('/', async (req, res) => {
  try {
    const { status, tenant, house, search, sort, limit, offset } = req.query;
    const refunds = await store.listDepositRefunds({
      status, tenant, house, search, sort,
      limit: limit ? parseInt(limit) : 100,
      offset: offset ? parseInt(offset) : 0,
    });
    res.json({ refunds });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list deposit refunds' });
  }
});

// Standalone creation is management-only and always derives ownership from the
// linked finalized exit invoice. Callers cannot choose a tenant/tenancy here.
router.post('/', requireAdmin, async (req, res) => {
  try {
    const refund = await store.createDepositRefund(req.body || {});
    if (!refund) return res.status(404).json({ error: 'Finalized exit invoice not found' });
    if (refund.error) {
      const status = ['DUPLICATE_REFUND', 'EXIT_NOT_FINALIZED'].includes(refund.code) ? 409 : 400;
      return res.status(status).json({ error: refund.error, code: refund.code });
    }
    await store.logAudit({
      actor: req.user?.username,
      action: 'deposit_refund_created',
      entityType: 'deposit_refund',
      entityId: String(refund.id),
      details: { exit_invoice_id: refund.exit_invoice_id, tenancy_id: refund.tenancy_id },
    });
    res.status(201).json({ refund });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create deposit refund: ' + err.message });
  }
});

router.get('/summary', async (req, res) => {
  try {
    const summary = await store.getDepositRefundSummary();
    res.json({ summary });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load summary' });
  }
});

// ── Cancel Refund / Reinstate Deposit (enhancement §4-§14) ─────────────────
// Declared BEFORE '/:id' so 'vacant-units' is not captured as an id.

router.get('/vacant-units', async (req, res) => {
  try {
    const hp = req.query.house_paybill;
    if (!hp) return res.status(400).json({ error: 'house_paybill is required' });
    res.json(await reinstatement.vacantUnits(hp));
  } catch (err) {
    res.status(500).json({ error: 'Failed to list vacant units: ' + err.message });
  }
});

// Available units ACROSS all existing properties (SELECT UNIT list).
router.get('/vacant-units-all', async (req, res) => {
  try {
    res.json({ units: await reinstatement.allVacantUnits() });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list available units: ' + err.message });
  }
});

// ── DEPOSIT REFUND UTILIZATION (apply a finalized refund's available
//    balance to charges on ANY unit — internal allocation, never cash) ─────
router.post('/:id/utilization-preview', requireAdmin, async (req, res) => {
  try {
    const result = await store.previewDepositRefundUtilization(req.params.id, (req.body || {}).destinations || []);
    if (result.error) {
      const status = result.code === 'NOT_FOUND' || result.code === 'DESTINATION_NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to preview utilization: ' + err.message });
  }
});

router.post('/:id/apply-utilization', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await store.applyDepositRefundUtilization(req.params.id, {
      destinations: body.destinations || [],
      owner_authorization: body.owner_authorization,
      approved_by: body.approved_by || req.user?.username,
      notes: body.notes,
      utilization_date: body.utilization_date,
    }, req.user?.username);
    if (result.error) {
      const status = result.code === 'NOT_FOUND' || result.code === 'DESTINATION_NOT_FOUND' ? 404
        : result.code === 'REFUND_CANCELLED' || result.code === 'ABOVE_AVAILABLE_REFUND' || result.code === 'ABOVE_OUTSTANDING' ? 409
        : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    // Official receipt per destination (in the receiving tenant's name)
    for (const rec of result.utilizations) {
      try {
        const ownerTenant = await store.getTenant(rec.original_tenant_code);
        const destTenant = await store.getTenant(rec.destination_tenant_code);
        const refund = await store.getDepositRefund(rec.deposit_refund_id);
        const doc = await generateAndStoreUtilizationReceipt(rec, ownerTenant, destTenant, refund, req.user?.username);
        if (doc && doc.id) {
          await store.linkDepositRefundUtilizationReceipt(rec.id, doc.id);
          rec.receipt_document_id = doc.id;
        }
      } catch (e) {
        console.error('[DRU] utilization receipt failed:', e.message);
      }
    }
    res.json({ utilizations: result.utilizations, refund: result.refund, available_after: result.available_after });
  } catch (err) {
    res.status(500).json({ error: 'Failed to apply deposit refund utilization: ' + err.message });
  }
});

// ── USE DEPOSIT — SECURITY DEPOSIT UTILISATION ACROSS ACTIVE TENANCIES ──────
// Integrated into the finalized-tenancy Deposit Refund workflow. Same
// allocation chain + official receipt pipeline as ordinary receipts; the only
// destination allowed is an ACTIVE tenancy and only management may settle.
router.post('/:id/use-deposit-preview', requireAdmin, async (req, res) => {
  try {
    const result = await store.previewDepositRefundUtilization(
      req.params.id, (req.body || {}).destinations || [], { activeOnly: true }
    );
    if (result.error) {
      const status = ['NOT_FOUND', 'DESTINATION_NOT_FOUND'].includes(result.code) ? 404
        : ['ABOVE_AVAILABLE_REFUND', 'ABOVE_OUTSTANDING', 'DESTINATION_NOT_ACTIVE'].includes(result.code) ? 409 : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to preview security deposit utilization: ' + err.message });
  }
});

router.post('/:id/use-deposit', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await store.applyDepositRefundUtilization(req.params.id, {
      destinations: body.destinations || [],
      management_authorization: body.management_authorization,
      approved_by: body.approved_by || req.user?.username,
      notes: body.notes,
      utilization_date: body.utilization_date,
      settlement_mode: 'security_deposit_utilization',
      idempotency_key: body.idempotency_key,
    }, req.user?.username);
    if (result.error) {
      const status = ['NOT_FOUND', 'DESTINATION_NOT_FOUND'].includes(result.code) ? 404
        : ['REFUND_CANCELLED', 'ABOVE_AVAILABLE_REFUND', 'ABOVE_OUTSTANDING', 'DESTINATION_NOT_ACTIVE', 'DUPLICATE_UTILIZATION'].includes(result.code) ? 409 : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    const receipts = [];
    for (const rec of result.utilizations) {
      try {
        const doc = await issueSecurityDepositUtilizationReceipt(rec);
        if (doc) receipts.push({ utilization_id: rec.id, document_id: doc.id, receipt_number: rec.receipt_number });
      } catch (e) {
        console.error('[USE DEPOSIT] receipt generation failed:', e.message);
      }
    }
    res.json({
      utilizations: result.utilizations,
      refund: result.refund,
      available_after: result.available_after,
      receipts,
      settlement_status: result.refund?.utilization_settlement_status || null,
      settlement_reference: result.refund?.utilization_settlement_ref || null,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to apply security deposit utilization: ' + err.message });
  }
});

router.get('/:id/utilizations', async (req, res) => {
  try {
    res.json({ utilizations: await store.listDepositRefundUtilizations({ refundId: req.params.id }) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list utilizations: ' + err.message });
  }
});

// Destination charge display (requirement 3): registered tenant, arrears,
// current billing charges and other approved charges of any unit.
router.post('/utilization-charges', requireAdmin, async (req, res) => {
  try {
    const tenantCode = String((req.body || {}).tenant_code || '');
    const display = await store.getUtilizationChargeDisplay(tenantCode);
    if (!display) return res.status(404).json({ error: 'Destination tenant not found' });
    res.json(display);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load destination charges: ' + err.message });
  }
});

router.get('/utilizations/:utilId/receipt', async (req, res) => {
  try {
    const rec = await store.getDepositRefundUtilization(req.params.utilId);
    if (!rec) return res.status(404).json({ error: 'Utilization record not found' });
    if (!rec.receipt_document_id) return res.status(404).json({ error: 'Receipt not generated for this utilization' });
    const doc = await store.getDocument ? await store.getDocument(rec.receipt_document_id) : null;
    if (!doc || !doc.file_path) return res.status(404).json({ error: 'Receipt document not found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${doc.filename || 'utilization-receipt.pdf'}"`);
    res.sendFile(doc.file_path, (err) => {
      if (err && !res.headersSent) res.status(500).json({ error: 'Failed to stream receipt' });
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load receipt: ' + err.message });
  }
});

router.get('/houses-options', async (req, res) => {
  try {
    res.json({ houses: await reinstatement.listHousesForReassignment() });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list properties: ' + err.message });
  }
});

router.get('/reinstatements/for-payments', async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map((n) => Number(n)).filter(Boolean);
    res.json({ reinstatements: await reinstatement.reinstatementsForPayments(ids) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load reinstatements: ' + err.message });
  }
});

router.get('/:id/reinstatement-eligibility', async (req, res) => {
  try {
    const result = await reinstatement.eligibility(req.params.id);
    if (result.error) return res.status(result.code === 'NOT_FOUND' ? 404 : 400).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Eligibility check failed: ' + err.message });
  }
});

router.post('/:id/cancel-reinstate', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await reinstatement.cancelAndReinstate(req.params.id, {
      reason: body.reason,
      mode: body.mode,
      new_house_paybill: body.new_house_paybill,
      new_unit: body.new_unit,
      actor: req.user?.username,
    });
    if (result.error) {
      const status = ['ALREADY_PROCESSED', 'UNIT_OCCUPIED'].includes(result.code) ? 409
        : result.code === 'NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Cancel/reinstate failed: ' + err.message });
  }
});

router.post('/reinstatements/:reinstatementId/assign-unit', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await reinstatement.assignHeldUnit(req.params.reinstatementId, {
      new_house_paybill: body.new_house_paybill,
      new_unit: body.new_unit,
      actor: req.user?.username,
    });
    if (result.error) {
      const status = ['UNIT_NOT_VACANT', 'NOT_ELIGIBLE'].includes(result.code) ? 409
        : result.code === 'NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ error: result.error, code: result.code });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Unit assignment failed: ' + err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const refund = await store.getDepositRefund(req.params.id);
    if (!refund) return res.status(404).json({ error: 'Deposit refund not found' });
    res.json({ refund });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get deposit refund' });
  }
});

router.get('/:id/exit-invoice', async (req, res) => {
  try {
    const refund = await store.getDepositRefund(req.params.id);
    if (!refund) return res.status(404).json({ error: 'Deposit refund not found' });
    const invoice = await store.getExitInvoice(refund.exit_invoice_id);
    if (!invoice) return res.status(404).json({ error: 'Exit invoice not found' });
    res.json({ invoice });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get exit invoice' });
  }
});

// Recording an actual deposit refund is a management-only financial action.
router.post('/:id/record-refund', requireAdmin, async (req, res) => {
  try {
    const { amount, payment_method, transaction_reference, refund_date, refund_time, remarks } = req.body || {};
    const result = await store.recordDepositRefund(req.params.id, {
      amount: Number(amount || 0),
      paymentMethod: payment_method,
      transactionReference: transaction_reference,
      refundDate: refund_date,
      refundTime: refund_time,
      remarks,
      actor: req.user?.username,
    });
    if (result.error) {
      // Preserve the established API contract: record-refund validation errors
      // are 400. The code field still distinguishes duplicate/cancelled/over-
      // payment cases for the UI and audit trail.
      return res.status(400).json({ error: result.error, code: result.code });
    }
    await store.logAudit({
      actor: req.user?.username,
      action: 'deposit_refund_recorded',
      entityType: 'deposit_refund',
      entityId: String(req.params.id),
      details: { amount, payment_method, transaction_reference },
    });
    res.json({ refund: result });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record refund: ' + err.message });
  }
});

router.put('/:id', requireAdmin, async (req, res) => {
  try {
    const refund = await store.updateDepositRefund(req.params.id, req.body);
    if (!refund) return res.status(404).json({ error: 'Deposit refund not found' });
    if (refund.error) return res.status(409).json({ error: refund.error, code: refund.code });
    await store.logAudit({
      actor: req.user?.username,
      action: 'deposit_refund_updated',
      entityType: 'deposit_refund',
      entityId: String(req.params.id),
      details: req.body,
    });
    res.json({ refund });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update deposit refund' });
  }
});

module.exports = router;
