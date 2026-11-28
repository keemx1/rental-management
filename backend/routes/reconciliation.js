'use strict';

/**
 * Management-only reconciliation desk — /api/reconciliation.
 *
 * Every write is a SIGNED correction: it changes only whitelisted tenant
 * counters and records a `reconciliation_correction` audit row. That audit row
 * deliberately makes the signed counters authoritative for the matching rent
 * cycle (see store.js managementReconciled / authoritativeCountersApply).
 *
 * Previews are arithmetic only — nothing is written, no document is generated,
 * no message is sent. Tenants have no write path here: the whole router is
 * gated by requireAdmin.
 */

const express = require('express');
const { requireAuthActive, requireAdmin } = require('../middleware/auth');
const { query } = require('../config/database');
const store = require('../storage/store');

const router = express.Router();
router.use(requireAuthActive, requireAdmin);

const MONEY_FIELDS = [
  'arrears', 'rent_paid_this_month', 'advance_rent_balance', 'credit_balance',
  'garbage_fee_paid', 'water_charge_paid',
];
const DATE_FIELDS = ['advance_rent_until'];
const EDITABLE = [...MONEY_FIELDS, ...DATE_FIELDS, 'status'];
const KNOWN_STATUSES = new Set(['', 'Active', 'Paid', 'Partially Paid', 'Overdue', 'Vacant']);
const money = (v) => Math.round((Number(v) || 0) * 100) / 100;
const day = (v) => {
  if (!v) return null;
  if (v instanceof Date) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(v);
  }
  return String(v).slice(0, 10) || null;
};
const cycleOf = (tenant) => day(tenant?.rent_due_date)?.slice(0, 7) || null;

function parseBreakdown(value) {
  if (value && typeof value === 'object') return value;
  if (!value) return {};
  try { return JSON.parse(value); } catch (_) { return {}; }
}

// Same rule as store.chargePaymentAmount: deposit / agreement / explicit
// advance portions are not cash for the cycle being reconciled.
function cycleCashFromReceipts(rows) {
  let total = 0;
  for (const p of rows || []) {
    const amt = Number(p.amount || 0);
    const bd = parseBreakdown(p.allocation_breakdown);
    const has = ['rentSettled', 'depositSettled', 'garbageFeeSettled', 'waterSettled',
      'arrearsSettled', 'penaltySettled', 'advanceSettled']
      .some((k) => bd[k] !== undefined && bd[k] !== null);
    if (!has) { total += amt; continue; }
    total += Math.max(0, amt
      - Math.max(0, Number(bd.depositSettled || 0))
      - Math.max(0, Number(bd.agreementSettled || 0))
      - Math.max(0, Number(bd.advanceSettled || 0)));
  }
  return money(total);
}

function validatePatch(patch) {
  const errors = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return ['patch must be an object of signed tenant counters'];
  }
  // An empty patch is valid for a read-only preview; the write endpoint
  // rejects it separately because no counter would actually change.
  for (const k of Object.keys(patch)) {
    if (!EDITABLE.includes(k)) {
      errors.push(`${k} is not an editable reconciliation field`);
      continue;
    }
    if (MONEY_FIELDS.includes(k)) {
      const n = Number(patch[k]);
      if (!Number.isFinite(n) || n < 0) errors.push(`${k} must be a non-negative amount`);
      else patch[k] = money(n);
    }
    if (DATE_FIELDS.includes(k) && patch[k] !== null && patch[k] !== '') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(patch[k]))) errors.push(`${k} must be YYYY-MM-DD or null`);
    } else if (DATE_FIELDS.includes(k)) {
      patch[k] = null;
    }
    if (k === 'status') {
      const s = String(patch[k] ?? '');
      if (!KNOWN_STATUSES.has(s)) errors.push(`status "${s}" is not a recognised tenancy status`);
    }
  }
  return errors;
}

async function loadTenant(code) {
  const r = await query(`SELECT * FROM tenants WHERE tenant_code = $1`, [code]);
  return r.rows[0] || null;
}

async function correctionHistory(code) {
  const r = await query(
    `SELECT id, actor, action, entity_id, details, created_at
       FROM audit_log
      WHERE action = 'reconciliation_correction'
        AND CASE WHEN details ~ '^\\s*[{[]' THEN details::jsonb->>'tenant_code' END = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 50`, [code]
  );
  return r.rows.map((row) => {
    let details = row.details;
    try { details = JSON.parse(row.details); } catch (_) { /* keep raw text */ }
    return { ...row, details };
  });
}

/**
 * Verification flags are NOT adjustments. They point management at evidence
 * that must be checked before a signed counter may be changed. An apply that
 * still has flags requires an explicit verification_note.
 */
async function verificationFlags(tenant, patch = {}) {
  const merged = { ...tenant, ...patch };
  const flags = [];
  const period = cycleOf(tenant);
  if (!period) flags.push({ code: 'no_cycle', message: 'No rent cycle is set on this tenancy.' });

  const receipts = period
    ? (await query(
      `SELECT amount, allocation_breakdown FROM payments
        WHERE tenant_code=$1 AND status='Approved' AND billing_period=$2`,
      [tenant.tenant_code, period]
    )).rows
    : [];
  const rawCash = cycleCashFromReceipts(receipts);
  const signedRent = money(merged.rent_paid_this_month);
  if (rawCash && Math.abs(rawCash - signedRent - money(merged.garbage_fee_paid || 0)) > 1) {
    flags.push({
      code: 'receipt_variance',
      message: `Signed rent + garbage (${money(signedRent + money(merged.garbage_fee_paid))}) differs from cycle receipts (${rawCash}) by ${money(Math.abs(rawCash - signedRent - money(merged.garbage_fee_paid)))}. Check the original receipts before signing.`,
      raw_cycle_receipts: rawCash,
      signed_cycle_cash: money(signedRent + money(merged.garbage_fee_paid)),
    });
  }
  if (money(merged.advance_rent_balance) > 0 && !day(merged.advance_rent_until)) {
    flags.push({ code: 'advance_without_coverage', message: 'Advance balance has no coverage date.' });
  }
  if (money(merged.advance_rent_balance) > 0 && day(merged.advance_rent_until)
      && day(merged.advance_rent_until) < new Date().toISOString().slice(0, 10)) {
    flags.push({ code: 'stale_advance_coverage', message: 'Advance coverage date is in the past.' });
  }
  if (money(merged.credit_balance) > 0 && money(merged.arrears) > 0) {
    flags.push({ code: 'credit_and_arrears', message: 'A credit balance and arrears are both set — confirm which one is authoritative.' });
  }
  const unresolved = receipts.reduce((s, p) => s + Math.max(0, Number(p.overpayment_amount || 0)), 0);
  if (unresolved > 0 && money(merged.credit_balance) === 0 && money(merged.advance_rent_balance) === 0) {
    flags.push({ code: 'unresolved_overpayment', message: `Cycle receipts carry ${money(unresolved)} of overpayment with no credit/advance record. Verify before clearing.`, amount: money(unresolved) });
  }
  if (patch.rent_paid_this_month !== undefined && money(patch.rent_paid_this_month) > money(tenant.rent_amount)) {
    flags.push({ code: 'rent_over_capped', message: 'Rent paid exceeds the signed monthly rent; confirm which part is future advance.' });
  }
  return flags;
}

/**
 * Preview the corrected cycle arithmetically. This mirrors the authoritative
 * branch of getRentInvoiceData / getTenantStatement without touching the DB.
 */
async function previewSurfaces(tenant, patch = {}) {
  const merged = { ...tenant, ...patch };
  const period = cycleOf(tenant);
  if (!period) return null;
  const current = await store.getRentInvoiceData(tenant.tenant_code, period);
  const statement = await store.getTenantStatement(tenant.tenant_code, period);

  const rentAmount = money(merged.rent_amount);
  const garbageAmount = money(merged.garbage_fee_amount);
  const garbagePaid = money(merged.garbage_fee_paid);
  const waterAmount = money(merged.water_charge_amount);
  const waterPaid = money(merged.water_charge_paid);
  const oneTime = String(merged.garbage_fee_frequency || 'monthly') === 'one_time';

  const charges = {
    rent: rentAmount,
    garbage: oneTime ? Math.max(0, garbageAmount - garbagePaid) : garbageAmount,
    water: Math.max(0, waterAmount - waterPaid),
    penalties: money(current.charges?.penalties),
    maintenance: money(current.charges?.maintenance),
    other: money(current.charges?.other),
  };
  charges.subtotal = charges.rent + charges.garbage + charges.water
    + charges.penalties + charges.maintenance + charges.other;

  const openingBalance = money(merged.arrears);
  const totalDue = money(openingBalance + charges.subtotal);
  const paymentsReceived = money(money(merged.rent_paid_this_month)
    + (oneTime ? 0 : Math.min(garbageAmount, garbagePaid)));
  const creditBalance = money(merged.credit_balance);
  const raw = money(totalDue - paymentsReceived - creditBalance);
  return {
    period,
    opening_balance: openingBalance,
    charges,
    total_due: totalDue,
    payments_received: paymentsReceived,
    credit_balance: creditBalance,
    advance_balance: money(merged.advance_rent_balance),
    advance_applied: 0,
    advance_rent_until: day(merged.advance_rent_until),
    closing_balance: Math.max(0, raw),
    overpayment: Math.max(0, -raw),
    current_outstanding: money(statement.summary?.outstanding_balance),
    current_closing_balance: money(current.closing_balance),
    authority_applies: cycleOf(tenant) === period,
  };
}

async function sendPreview(res, tenant, patch, reason, verificationNote, auditHistory) {
  const errors = validatePatch(patch);
  if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
  if (reason && String(reason).trim().length < 10) {
    return res.status(400).json({ error: 'reason must be at least 10 characters' });
  }
  const flags = await verificationFlags(tenant, patch);
  // A GET preview carries no patch, but the desk still needs every signed
  // counter to populate its form. A POST preview only reports the fields the
  // manager actually proposes to change.
  const fields = Object.keys(patch).length ? Object.keys(patch) : EDITABLE;
  const before = Object.fromEntries(fields.map((k) => [k,
    k === 'advance_rent_until' ? day(tenant[k]) : (k === 'status' ? tenant[k] : money(tenant[k]))]));
  const changed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => {
    const old = before[k];
    return old !== (k === 'advance_rent_until' ? day(v) : v);
  }));
  return res.json({
    tenant: {
      tenant_code: tenant.tenant_code, name: tenant.name,
      property_name: tenant.property_name, unit_label: tenant.unit_label,
      status: tenant.status, rent_amount: money(tenant.rent_amount),
      rent_due_date: day(tenant.rent_due_date),
    },
    period: cycleOf(tenant),
    previous: before,
    proposed: changed,
    before: await previewSurfaces(tenant, {}),
    after: await previewSurfaces(tenant, patch),
    flags,
    requires_verification_note: flags.length > 0,
    verification_note: verificationNote || null,
    reason: reason || null,
    management_only: true,
    audit_history: auditHistory || await correctionHistory(tenant.tenant_code),
  });
}

// ── tenant lookup (read-only) ───────────────────────────────────────────────
router.get('/tenants', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ tenants: [] });
    const r = await query(
      `SELECT tenant_code, name, property_name, unit_label, status,
              rent_amount::text AS rent_amount, rent_due_date::text AS rent_due_date
         FROM tenants
        WHERE tenant_code ILIKE $1 OR name ILIKE $1
        ORDER BY tenant_code
        LIMIT 25`, [`%${q}%`]
    );
    res.json({ tenants: r.rows.map((t) => ({ ...t, rent_due_date: day(t.rent_due_date) })) });
  } catch (err) {
    res.status(500).json({ error: 'Tenant lookup failed: ' + err.message });
  }
});

// ── current state + audit history (read-only) ───────────────────────────────
router.get('/tenants/:code/preview', async (req, res) => {
  try {
    const tenant = await loadTenant(req.params.code);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    return await sendPreview(res, tenant, {}, null, null, await correctionHistory(tenant.tenant_code));
  } catch (err) {
    console.error('[reconciliation] preview failed:', err);
    res.status(500).json({ error: 'Preview failed: ' + err.message });
  }
});

// ── what-if preview: no writes, no messages, no documents ───────────────────
router.post('/tenants/:code/preview', async (req, res) => {
  try {
    const tenant = await loadTenant(req.params.code);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    const { patch, reason, verification_note } = req.body || {};
    return await sendPreview(res, tenant, patch, reason, verification_note);
  } catch (err) {
    console.error('[reconciliation] preview failed:', err);
    res.status(500).json({ error: 'Preview failed: ' + err.message });
  }
});

// ── correction history (read-only) ──────────────────────────────────────────
router.get('/tenants/:code/audit', async (req, res) => {
  try {
    if (!(await loadTenant(req.params.code))) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ corrections: await correctionHistory(req.params.code) });
  } catch (err) {
    res.status(500).json({ error: 'Audit history failed: ' + err.message });
  }
});

// ── signed correction (the ONLY write path) ─────────────────────────────────
router.post('/tenants/:code/correct', async (req, res) => {
  try {
    const tenant = await loadTenant(req.params.code);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    const { patch, reason, verification_note, confirmed } = req.body || {};

    const errors = validatePatch(patch);
    if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
    const trimmedReason = String(reason || '').trim();
    if (trimmedReason.length < 10) return res.status(400).json({ error: 'A reason of at least 10 characters is required' });
    if (confirmed !== true) return res.status(400).json({ error: 'confirmed:true is required before a signed correction' });

    const before = Object.fromEntries(Object.keys(patch).map((k) => [k,
      k === 'advance_rent_until' ? day(tenant[k]) : (k === 'status' ? tenant[k] : money(tenant[k]))]));
    const changed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => before[k] !==
      (k === 'advance_rent_until' ? day(v) : v)));
    if (!Object.keys(changed).length) return res.status(400).json({ error: 'No counter would change — nothing to correct' });

    const flags = await verificationFlags(tenant, changed);
    if (flags.length && !String(verification_note || '').trim()) {
      return res.status(422).json({
        error: 'This correction has verification flags. Record verification_note referencing the supporting records.',
        flags,
      });
    }

    const changes = await sendPreviewInternal(tenant, changed, trimmedReason, verification_note, flags);
    await store.updateTenant(tenant.tenant_code, changed);
    const audit = await store.logAudit({
      actor: req.user?.username || 'system',
      action: 'reconciliation_correction',
      entityType: 'tenant',
      entityId: tenant.tenant_code,
      details: {
        tenant_code: tenant.tenant_code,
        date: new Date().toISOString().slice(0, 10),
        reason: trimmedReason,
        verification_note: String(verification_note || '').trim() || null,
        flags,
        period: cycleOf(tenant),
        previous_value: before,
        corrected_value: changed,
        preview: changes,
      },
    });

    const period = cycleOf(tenant);
    const [invoice, statement, history] = await Promise.all([
      store.getRentInvoiceData(tenant.tenant_code, period),
      store.getTenantStatement(tenant.tenant_code, period),
      correctionHistory(tenant.tenant_code),
    ]);
    res.json({
      ok: true,
      tenant_code: tenant.tenant_code,
      period,
      corrected_value: changed,
      invoice: {
        closing_balance: money(invoice.closing_balance),
        overpayment: money(invoice.overpayment),
        payments_received: money(invoice.payments_received),
      },
      statement: { outstanding_balance: money(statement.summary?.outstanding_balance) },
      flags,
      audit_history: history,
      audit_id: audit?.id || null,
    });
  } catch (err) {
    res.status(500).json({ error: 'Correction failed: ' + err.message });
  }
});

async function sendPreviewInternal(tenant, patch, reason, verificationNote, flags) {
  const surfaces = await previewSurfaces(tenant, patch);
  return {
    reason,
    verification_note: verificationNote || null,
    flags,
    after: surfaces,
  };
}

module.exports = router;
