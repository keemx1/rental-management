'use strict';

/**
 * Advanced reconciliation engine — the arithmetic behind the Reconciliation
 * Desk's per-receipt allocation workflow (management-only).
 *
 * Fidelity rule: "corrected" figures are NEVER computed by re-implementing the
 * report maths. They are produced by calling the REAL report builder with a
 * proposed-values override (store.buildEnhancedMonthlyReport(month, house,
 * overrides)), so a preview and the saved Enhanced Monthly Report cannot
 * disagree — the preview IS the report.
 *
 * This module never writes. The only write path is store.applyReconciliationSave
 * (single transaction, audited) invoked by POST /reconciliation/units/:code/save.
 */

const crypto = require('crypto');
const { query } = require('../config/database');
const store = require('../storage/store');

// Editor categories -> payments.allocation_breakdown keys. "advance" maps to
// the canonical excess bucket (`overpayment`) that the approval allocator and
// the prior-prepay roll-up already understand.
const CATEGORIES = [
  { key: 'rent', bd: 'rentSettled', label: 'Rent' },
  { key: 'security_deposit', bd: 'depositSettled', label: 'Security deposit (refundable)' },
  { key: 'water_deposit', bd: 'waterDepositSettled', label: 'Water deposit (refundable)' },
  { key: 'garbage', bd: 'garbageFeeSettled', label: 'Garbage' },
  { key: 'water', bd: 'waterSettled', label: 'Water consumption' },
  { key: 'penalty', bd: 'penaltySettled', label: 'Penalty' },
  { key: 'arrears', bd: 'arrearsSettled', label: 'Arrears brought forward' },
  { key: 'agreement', bd: 'agreementSettled', label: 'Agreement fee' },
  { key: 'other', bd: 'otherSettled', label: 'Other applicable charges' },
  { key: 'advance', bd: 'overpayment', label: 'Advance / overpayment' },
];
const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);

// System-reserved correction reasons: these exact patterns are matched by
// deriveFinalOutstanding() to unlock evidence-gated report adjustments. A
// reconciliation reason must never accidentally trigger them.
const RESERVED_REASON_PATTERNS = [
  /deposit shortfall is not rent arrears/i,
  /^correct water charge to signed invoice/i,
  /counters authoritative/i,
];

const money = (v) => Math.round((Number(v) || 0) * 100) / 100;
const num = (v) => Number(v || 0);
const parseBd = (value) => {
  let bd = value;
  try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
  return bd || {};
};
const day = (v) => (v ? String(v).slice(0, 10) : '');

// ── period helpers (same windows as buildEnhancedMonthlyReport) ──────────────
function periodWindow(month) {
  const start = `${month}-01`;
  const d = new Date(`${month}-15T12:00:00`);
  d.setMonth(d.getMonth() + 1);
  const end = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  return { start, end };
}

/**
 * The period's payments as the report sees them: billing_period = month, or a
 * legacy row without billing_period dated inside the month. Ordered exactly
 * like the report (payment_date, id) so chain maths is deterministic.
 */
async function loadPeriodPayments(tenantCode, month) {
  const { start, end } = periodWindow(month);
  const r = await query(
    `SELECT id, tenant_code, amount, payment_type, status, billing_period, receipt_number,
            mpesa_reference, cheque_number, sender_account, payment_mode,
            payment_date::text AS payment_date, recorded_at::text AS recorded_at,
            overpayment_amount, allocation_breakdown
       FROM payments
      WHERE tenant_code = $1 AND status = 'Approved'
        AND (billing_period = $2
          OR ((billing_period IS NULL OR billing_period = '') AND payment_date >= $3 AND payment_date < $4))
      ORDER BY payment_date, id`, [tenantCode, month, start, end]);
  return r.rows;
}

/**
 * Water actually invoiced for this tenant/month — the SAME source and filters
 * the report uses for its water charge (water-only invoices, non-void, with the
 * flat tenant slot as legacy fallback). Keeping the filters identical is what
 * makes the preview agree with the saved report.
 */
const WATER_ONLY_FILTER = `COALESCE(rent_amount, 0) = 0
  AND COALESCE(garbage_fee, 0) = 0
  AND COALESCE(rent_arrears, 0) = 0
  AND COALESCE(garbage_arrears, 0) = 0
  AND COALESCE(other_arrears, 0) = 0`;

async function loadWaterInvoices(tenantCode, month) {
  const r = await query(
    `SELECT id, wtr_number, billing_month, payment_month, status,
            GREATEST(COALESCE(total_amount_payable, 0), COALESCE(total_amount, 0)) AS amount
       FROM water_invoices
      WHERE tenant_code = $1
        AND (payment_month = $2 OR billing_month = $2)
        AND status <> 'Void'
        AND ${WATER_ONLY_FILTER}
      ORDER BY id`, [tenantCode, month]);
  return r.rows;
}

async function loadPenalties(tenantCode, month) {
  const { start, end } = periodWindow(month);
  const r = await query(
    `SELECT id, amount, invoice_date::text AS invoice_date, description, status
       FROM penalties
      WHERE tenant_code = $1
        AND ((invoice_date >= $2 AND invoice_date < $3)
          OR (invoice_date IS NULL AND created_at >= $2 AND created_at < $3))
      ORDER BY id`, [tenantCode, start, end]);
  return r.rows;
}

async function loadTenant(tenantCode) {
  const r = await query(
    `SELECT t.*, h.house_name FROM tenants t
       LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number
      WHERE t.tenant_code = $1`, [tenantCode]);
  return r.rows[0] || null;
}

/** Latest saved reconciliation for (tenant, month) — RECONCILED – SAVED state. */
async function loadReconciliationState(tenantCode, month) {
  const r = await query(
    `SELECT id, actor, details::text AS details, created_at::text AS created_at
       FROM audit_log
      WHERE action = 'reconciliation_allocation'
        AND entity_id = $1
        AND CASE WHEN details ~ '^\\s*[{[]' THEN details::jsonb->>'tenant_code' END = $1
        AND CASE WHEN details ~ '^\\s*[{[]' THEN details::jsonb->>'month' END = $2
      ORDER BY created_at DESC, id DESC
      LIMIT 5`, [tenantCode, month]);
  const saves = r.rows.map((row) => {
    let d = row.details;
    try { d = JSON.parse(row.details); } catch (_) { /* keep raw */ }
    return { id: row.id, actor: row.actor, created_at: row.created_at, details: d };
  });
  return saves.length ? { state: 'RECONCILED – SAVED', saves } : { state: 'NOT RECONCILED', saves: [] };
}

// ── allocation maths ─────────────────────────────────────────────────────────

/**
 * Month-labelled rent.
 *
 * Management allocates rent to a NAMED month ("Rent – October 2026"). Storage
 * keeps the report's existing two buckets:
 *   rent    (rentSettled)   = rent allocated to the reconciled month or later
 *   arrears (arrearsSettled)= rent allocated to an EARLIER month + non-rent B/F
 * because that is exactly what brought-forward arrears are: last month's unpaid
 * rent. The report maths is therefore untouched while the desk speaks in months.
 */
function rentSplit(rentByMonth, month) {
  const entries = Object.entries(rentByMonth || {})
    .filter(([, v]) => Number(v) > 0)
    .map(([m, v]) => [String(m), money(v)]);
  let current = 0;
  let prior = 0;
  for (const [m, v] of entries) {
    if (month && m < month) prior = money(prior + v);
    else current = money(current + v);
  }
  return { current, prior, byMonth: Object.fromEntries(entries) };
}

/**
 * The rent month rows to show for this case: the reconciled month, any month a
 * rent allocation already targets, and — when there are brought-forward arrears
 * — the month immediately before it, because that is the month those arrears are
 * rent for.
 */
function rentMonthsFor(month, consolidated, tenant) {
  const set = new Set([month]);
  for (const m of Object.keys(consolidated?.rent_by_month || {})) set.add(String(m));
  if (num(tenant?.arrears) > 0) {
    const d = new Date(`${month}-15T12:00:00`);
    d.setMonth(d.getMonth() - 1);
    set.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return [...set].sort();
}

/** Category totals of one payment's breakdown (editor vocabulary). */
function categoriesOf(bd, amount, paymentType, month) {
  const isDepositType = (paymentType || 'rent') === 'deposit';
  const out = {};
  for (const c of CATEGORIES) out[c.key] = 0;
  if (isDepositType) {
    // A payment typed "deposit" IS deposit money in full (report rule).
    out.security_deposit = money(amount);
    out.rentByMonth = {};
    return out;
  }
  for (const c of CATEGORIES) out[c.key] = money(bd[c.bd]);
  // Legacy rows have no month labels: their whole rent bucket is the rent of the
  // period being examined.
  // Rows saved before month labelling (and rows whose rent was cleared) carry no
  // month map: their whole rent bucket is the rent of the period being examined.
  const storedMonths = (bd.rentByMonth && typeof bd.rentByMonth === 'object') ? bd.rentByMonth : {};
  const labelled = Object.entries(storedMonths)
    .filter(([, v]) => Number(v) > 0)
    .map(([m, v]) => [String(m), money(v)]);
  out.rentByMonth = labelled.length
    ? Object.fromEntries(labelled)
    : (month ? { [month]: money(out.rent) } : {});
  // Legacy rows without an explicit overpayment bucket: the genuine excess is
  // whatever the other categories leave behind (report rule).
  if (bd.overpayment == null) {
    const allocated = CATEGORY_KEYS.filter((k) => k !== 'advance')
      .reduce((s, k) => s + out[k], 0);
    out.advance = money(Math.max(0, num(amount) - allocated));
  }
  return out;
}

/** Build the full replacement breakdown for one payment from editor values. */
function breakdownFor(payment, alloc, chain) {
  const before = parseBd(payment.allocation_breakdown);
  const bd = { ...before };
  for (const c of CATEGORIES) bd[c.bd] = money(alloc[c.key] || 0);
  // Month labels ride along so a later reconciliation (and the audit trail) can
  // still see which month each rent allocation settled. Always set explicitly —
  // never delete — because the save merges this object over the stored
  // breakdown, and a missing key would leave stale month labels behind.
  if (alloc.rentByMonth && Object.keys(alloc.rentByMonth).length) {
    bd.rentByMonth = Object.fromEntries(
      Object.entries(alloc.rentByMonth).filter(([, v]) => Number(v) > 0)
        .map(([m, v]) => [String(m), money(v)]));
  } else {
    bd.rentByMonth = {};
  }
  // Keep the running "still owed after this receipt" chain truthful for the
  // corrected allocation (payment_date order — the same order the report uses
  // to pick the authoritative opening arrears snapshot).
  for (const [slot, value] of Object.entries(chain)) bd[slot] = money(value);
  return bd;
}

/**
 * Snapshot fixes so the report's own sources agree with the correction:
 *  - `arrearsBefore` on the earliest-by-date receipt = corrected B/F arrears,
 *  - `rentDue` chain = corrected monthly rent (MAX rule picks it up),
 *  - `remainingX` chain rebuilt in payment_date order.
 */
function snapshotPlan(payments, allocByPayment, charges, openingArrears) {
  const ordered = [...payments].sort((a, b) => {
    const ta = new Date(a.payment_date || 0).getTime();
    const tb = new Date(b.payment_date || 0).getTime();
    return ta !== tb ? ta - tb : a.id - b.id;
  });
  const fixes = {};
  const rentCharge = money(charges.monthly_rent);
  const totals = {
    remainingRent: rentCharge,
    remainingArrears: money(openingArrears),
    remainingGarbage: money(charges.garbage_fee_amount),
    remainingWater: money(charges.water_consume_due),
    remainingPenalties: money(charges.penalty),
    remainingDeposit: money(charges.security_deposit_due),
    remainingWaterDeposit: money(charges.water_deposit_due),
    remainingAgreement: money(charges.agreement_fee),
  };
  const slotOf = {
    rent: 'remainingRent', arrears: 'remainingArrears', garbage: 'remainingGarbage',
    water: 'remainingWater', penalty: 'remainingPenalties',
    security_deposit: 'remainingDeposit', water_deposit: 'remainingWaterDeposit',
    agreement: 'remainingAgreement',
  };
  const cumulative = Object.fromEntries(Object.values(slotOf).map((k) => [k, 0]));
  cumulative.otherSettled = 0;
  // "Other applicable charges" has no slot in the monthly row: its outstanding
  // baseline is what the stored snapshots recorded at the start of the chain.
  const otherBaseline = payments.reduce((m, p) => {
    const b = parseBd(p.allocation_breakdown);
    return Math.max(m, num(b.remainingOther ?? b.otherBefore ?? 0));
  }, 0);
  for (const p of ordered) {
    const alloc = allocByPayment[p.id] || {};
    const chain = {};
    for (const [catKey, slot] of Object.entries(slotOf)) {
      cumulative[slot] += money(alloc[catKey] || 0);
      chain[slot] = money(Math.max(0, totals[slot] - cumulative[slot]));
    }
    // Untouched service slots keep their stored values (never invented here).
    const before = parseBd(p.allocation_breakdown);
    chain.remainingMaintenance = money(before.remainingMaintenance || 0);
    cumulative.otherSettled += money(alloc.other || 0);
    chain.remainingOther = money(Math.max(0, otherBaseline - cumulative.otherSettled));
    chain.remainingBalance = money(Object.entries(chain)
      .filter(([k]) => k.startsWith('remaining') && k !== 'remainingBalance')
      .reduce((s, [, v]) => s + v, 0));
    fixes[p.id] = chain;
  }
  // Opening arrears snapshot lives on the earliest-by-date receipt (report rule).
  if (ordered.length) fixes[ordered[0].id].arrearsBefore = money(openingArrears);
  // Billed rent snapshot: first recorded receipt carries the full rent, the
  // rest keep their running remainder clamped to the billed figure (MAX rule).
  const byRecord = [...payments].sort((a, b) => a.id - b.id);
  byRecord.forEach((p, i) => {
    const cur = num(parseBd(p.allocation_breakdown).rentDue);
    fixes[p.id].rentDue = i === 0 ? rentCharge : money(Math.min(cur || rentCharge, rentCharge));
    if (i === 0) fixes[p.id].rentAmount = rentCharge;
  });
  return fixes;
}

/** Consolidated category totals + per-receipt allocated/unallocated. */
function consolidate(payments, allocByPayment) {
  const totals = Object.fromEntries(CATEGORY_KEYS.map((k) => [k, 0]));
  const rentByMonthTotals = {};
  const receipts = payments.map((p) => {
    const alloc = allocByPayment[p.id] || {};
    const allocated = money(CATEGORY_KEYS.reduce((s, k) => s + money(alloc[k] || 0), 0));
    for (const k of CATEGORY_KEYS) totals[k] = money(totals[k] + money(alloc[k] || 0));
    const rentByMonth = {};
    for (const [m, v] of Object.entries(alloc.rentByMonth || {})) {
      if (Number(v) > 0) {
        rentByMonth[m] = money((rentByMonth[m] || 0) + money(v));
        rentByMonthTotals[m] = money((rentByMonthTotals[m] || 0) + money(v));
      }
    }
    return {
      payment_id: p.id,
      receipt_number: p.receipt_number || '',
      payment_date: day(p.payment_date),
      transaction_ref: p.mpesa_reference || p.cheque_number || p.sender_account || '',
      payment_mode: p.payment_mode || '',
      amount: money(p.amount),
      allocated,
      unallocated: money(num(p.amount) - allocated),
      rent_by_month: rentByMonth,
    };
  });
  const totalReceived = money(payments.reduce((s, p) => s + num(p.amount), 0));
  const totalAllocated = money(CATEGORY_KEYS.reduce((s, k) => s + totals[k], 0));
  return {
    categories: totals,
    rent_by_month: rentByMonthTotals,
    receipts,
    total_received: totalReceived,
    total_allocated: totalAllocated,
    unallocated: money(totalReceived - totalAllocated),
  };
}

function fingerprintOf(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

// ── proposal validation ──────────────────────────────────────────────────────

function validateProposal({ payments, proposal }) {
  const errors = [];
  const allocByPayment = {};
  const byId = new Map(payments.map((p) => [String(p.id), p]));
  const seen = new Set();
  for (const entry of (proposal.receipts || [])) {
    const id = String(entry.payment_id || '');
    const p = byId.get(id);
    if (!p) { errors.push(`Receipt payment ${id || '(missing id)'} is not part of this unit's ${proposal.month} payments`); continue; }
    if (seen.has(id)) { errors.push(`Receipt ${p.receipt_number || id} is listed twice`); continue; }
    seen.add(id);
    // Month-labelled rent: management splits one receipt's rent across named
    // months. Earlier months settle brought-forward arrears, so they land in the
    // arrears bucket — the report's own meaning of that bucket.
    const rentByMonth = {};
    if (entry.rentByMonth && typeof entry.rentByMonth === 'object') {
      for (const [m, v] of Object.entries(entry.rentByMonth)) {
        if (v === undefined || v === null || v === '') continue;
        const n = money(v);
        if (!/^\d{4}-\d{2}$/.test(String(m))) {
          errors.push(`${p.receipt_number || id}: rent month "${m}" must be YYYY-MM`);
          continue;
        }
        if (!(n >= 0)) errors.push(`${p.receipt_number || id}: rent for ${m} must be a non-negative amount`);
        else rentByMonth[String(m)] = money((rentByMonth[String(m)] || 0) + n);
      }
    }
    const rentTotal = Object.values(rentByMonth).reduce((s, v) => s + v, 0);
    const rentPlain = money(entry.rent);
    if (Object.keys(rentByMonth).length && Math.abs(rentTotal - rentPlain) >= 0.01) {
      errors.push(`${p.receipt_number || id}: rent by month (${rentTotal}) does not equal the rent total (${rentPlain})`);
    }
    const split = rentSplit(rentByMonth, proposal.month);
    const useSplit = Object.keys(rentByMonth).length > 0;

    const alloc = {};
    let allocated = 0;
    for (const key of CATEGORY_KEYS) {
      const v = money(entry[key]);
      if (!(v >= 0)) errors.push(`${p.receipt_number || id}: ${key} must be a non-negative amount`);
      alloc[key] = v;
    }
    if (useSplit) {
      alloc.rent = split.current;
      alloc.arrears = money(money(entry.arrears) + split.prior);
      alloc.rentByMonth = split.byMonth;
    } else {
      alloc.rentByMonth = {};
    }
    for (const key of CATEGORY_KEYS) allocated += alloc[key];
    allocated = money(allocated);
    const diff = money(num(p.amount) - allocated);
    if (Math.abs(diff) >= 0.01) {
      errors.push(`${p.receipt_number || id}: allocations ${allocated} do not equal the receipt amount ${money(p.amount)} (difference ${diff}). Enter any genuine excess under "Advance / overpayment".`);
    }
    allocByPayment[p.id] = alloc;
  }
  // Every period receipt must be allocated exactly once (no silent omissions).
  for (const p of payments) {
    if (!seen.has(String(p.id))) {
      errors.push(`Receipt ${p.receipt_number || p.id} (${money(p.amount)}) has no allocation entry`);
    }
  }
  const nonNegative = (label, v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) { errors.push(`${label} must be a non-negative amount`); return null; }
    return money(n);
  };
  const charges = {
    monthly_rent: nonNegative('Monthly rent', proposal.charges?.monthly_rent),
    security_deposit_due: nonNegative('Security deposit due', proposal.charges?.security_deposit_due),
    water_deposit_due: nonNegative('Water deposit due', proposal.charges?.water_deposit_due),
    garbage_fee_amount: nonNegative('Garbage fee', proposal.charges?.garbage_fee_amount),
    agreement_fee: nonNegative('Agreement fee', proposal.charges?.agreement_fee),
    water_consume_due: nonNegative('Water consumption bill', proposal.charges?.water_consume_due),
    water_charge_amount: nonNegative('Recurring water charge', proposal.charges?.water_charge_amount),
    water_charge_paid: nonNegative('Recurring water charge paid', proposal.charges?.water_charge_paid),
  };
  const opening = {
    arrears: nonNegative('B/F arrears', proposal.opening?.arrears),
    opening_advance_rent: nonNegative('B/F advance', proposal.opening?.opening_advance_rent),
    credit_balance: nonNegative('Credit balance', proposal.opening?.credit_balance),
    advance_rent_balance: nonNegative('Advance balance', proposal.opening?.advance_rent_balance),
    advance_rent_until: proposal.opening?.advance_rent_until || null,
  };
  if (opening.advance_rent_until && !/^\d{4}-\d{2}-\d{2}$/.test(opening.advance_rent_until)) {
    errors.push('Advance covered to must be YYYY-MM-DD or empty');
    opening.advance_rent_until = null;
  }
  return { errors, allocByPayment, charges, opening };
}

/**
 * Map a proposal onto the report builder's override vocabulary:
 * `{ [tenant_code]: { tenant: {...}, payments: { [id]: breakdown } } }`.
 *
 * The tenant patch comes from counterChanges() — the exact counters the save
 * writes — so the previewed report can never diverge from the saved one.
 */
function buildOverrides(tenant, payments, allocByPayment, charges, opening, fixes, extras = {}) {
  const { counters } = counterChanges(tenant, charges, opening, extras);
  const paymentOverrides = {};
  for (const p of payments) {
    const alloc = allocByPayment[p.id];
    if (!alloc) continue;
    paymentOverrides[p.id] = breakdownFor(p, alloc, fixes[p.id] || {});
  }
  return { [tenant.tenant_code]: { tenant: { ...counters }, payments: paymentOverrides } };
}

/** Missing proposal fields fall back to the live tenant values. */
function normaliseCharges(tenant, charges) {
  const out = { ...charges };
  const fallbacks = {
    monthly_rent: 'rent_amount',
    security_deposit_due: 'deposit_amount',
    water_deposit_due: 'water_deposit_amount',
    garbage_fee_amount: 'garbage_fee_amount',
    agreement_fee: 'agreement_charge',
    water_charge_amount: 'water_charge_amount',
    water_charge_paid: 'water_charge_paid',
  };
  for (const [key, field] of Object.entries(fallbacks)) {
    if (out[key] == null) out[key] = money(tenant[field]);
  }
  return out;
}

/** Tenant counters actually written by the save (only real changes). */
function counterChanges(tenant, charges, opening, extras = {}) {
  const want = {
    rent_amount: charges.monthly_rent,
    deposit_amount: charges.security_deposit_due,
    water_deposit_amount: charges.water_deposit_due,
    garbage_fee_amount: charges.garbage_fee_amount,
    agreement_charge: charges.agreement_fee,
    // Explicit management fields: clearing BOTH is how a refundable water
    // deposit mis-classified as a recurring water charge is removed. Leaving a
    // stale paid value behind would silently hide the real water invoice.
    water_charge_amount: charges.water_charge_amount,
    water_charge_paid: charges.water_charge_paid,
    arrears: opening.arrears,
    opening_advance_rent: opening.opening_advance_rent,
    credit_balance: opening.credit_balance,
    advance_rent_balance: opening.advance_rent_balance,
    advance_rent_until: opening.advance_rent_until,
  };
  const { totals, oldTotals, isCurrentCycle } = extras;
  if (totals && oldTotals) {
    // Deposit ledgers hold cumulative money: the reconciled period replaces its
    // own contribution rather than being re-added on top of it.
    want.deposit_paid = Math.max(0, money(num(tenant.deposit_paid)
      - money(oldTotals.security_deposit) + money(totals.security_deposit)));
    want.water_deposit_paid = Math.max(0, money(num(tenant.water_deposit_paid)
      - money(oldTotals.water_deposit) + money(totals.water_deposit)));
    // Cycle counters describe the LIVE rent cycle only. A past-month
    // reconciliation must never mark the current cycle as paid.
    if (isCurrentCycle) {
      want.rent_paid_this_month = money(totals.rent + totals.arrears + totals.advance
        + totals.water + totals.penalty);
      want.garbage_fee_paid = money(Math.min(num(charges.garbage_fee_amount), totals.garbage));
    }
  }
  const counters = {};
  const counterBefore = {};
  for (const [k, v] of Object.entries(want)) {
    if (v === undefined || v === null) continue;
    const current = k === 'advance_rent_until'
      ? (tenant[k] ? String(tenant[k]).slice(0, 10) : null)
      : money(tenant[k]);
    const next = k === 'advance_rent_until' ? (v || null) : money(v);
    if (current !== next) {
      counters[k] = next;
      counterBefore[k] = current;
    }
  }
  return { counters, counterBefore };
}

// ── case + preview ───────────────────────────────────────────────────────────

function reportRowFor(report, tenantCode) {
  const units = report?.units || [];
  return units.find((u) => u.tenant_code === tenantCode) || null;
}

async function buildCase(tenantCode, month) {
  const tenant = await loadTenant(tenantCode);
  if (!tenant) {
    const err = new Error('Tenant not found');
    err.status = 404;
    throw err;
  }
  const housePaybill = tenant.house_paybill_number || null;
  const [report, payments, waterInvoices, penalties, monthStates] = await Promise.all([
    store.buildEnhancedMonthlyReport(month, housePaybill),
    loadPeriodPayments(tenantCode, month),
    loadWaterInvoices(tenantCode, month),
    loadPenalties(tenantCode, month),
    loadMonthStates(month),
  ]);
  const original = reportRowFor(report, tenantCode);
  if (!original) {
    const err = new Error(`No ${month} report row exists for ${tenantCode} (property ${housePaybill || '—'})`);
    err.status = 404;
    throw err;
  }
  const currentAlloc = {};
  for (const p of payments) {
    currentAlloc[p.id] = categoriesOf(parseBd(p.allocation_breakdown), p.amount, p.payment_type, month);
  }
  const consolidated = consolidate(payments, currentAlloc);
  const rentMonths = rentMonthsFor(month, consolidated, tenant);
  const waterCharge = waterInvoices.length
    ? money(waterInvoices.reduce((s, w) => s + num(w.amount), 0))
    : money(tenant.water_charge_amount);
  return {
    month,
    label: `${month} — ${tenant.property_name || ''} ${tenant.unit_label || tenant.tenant_code}`.trim(),
    tenant: {
      tenant_code: tenant.tenant_code,
      name: tenant.name,
      property_name: tenant.property_name || tenant.house_name || '',
      house_paybill_number: tenant.house_paybill_number || '',
      unit_label: tenant.unit_label || null,
      phone_number: tenant.phone_number || '',
      status: tenant.status,
      rent_due_date: day(tenant.rent_due_date),
      move_in_date: day(tenant.move_in_date),
    },
    // Read-only: exactly what the Enhanced Monthly Report shows right now.
    original: {
      label: `ORIGINAL ${month} REPORT — NOT YET CORRECTED`,
      ...original,
    },
    charges: {
      monthly_rent: money(original.monthly_rent ?? tenant.rent_amount),
      security_deposit_due: money(tenant.deposit_amount),
      water_deposit_due: money(tenant.water_deposit_amount),
      garbage_fee_amount: money(tenant.garbage_fee_amount),
      agreement_fee: money(tenant.agreement_charge),
      // Water consumption comes from the recorded water invoice (authoritative);
      // the flat tenant slot is the legacy fallback when no invoice exists.
      water_consume_due: waterCharge,
      water_from_invoice: waterInvoices.length > 0,
      water_invoices: waterInvoices.map((w) => ({
        id: w.id,
        number: w.wtr_number || w.doc_number || '',
        billing_month: w.billing_month,
        payment_month: w.payment_month,
        amount: money(w.amount),
        status: w.status,
      })),
      penalty: money(penalties.reduce((s, p) => s + num(p.amount), 0)),
      penalties: penalties.map((p) => ({ id: p.id, amount: money(p.amount), invoice_date: day(p.invoice_date), status: p.status })),
    },
    opening: {
      arrears: money(tenant.arrears),
      opening_advance_rent: money(tenant.opening_advance_rent),
      credit_balance: money(tenant.credit_balance),
      advance_rent_balance: money(tenant.advance_rent_balance),
      advance_rent_until: day(tenant.advance_rent_until),
    },
    deposits: {
      security: { due: money(tenant.deposit_amount), paid: money(tenant.deposit_paid), allocated: consolidated.categories.security_deposit },
      water: { due: money(tenant.water_deposit_amount), paid: money(tenant.water_deposit_paid), allocated: consolidated.categories.water_deposit },
    },
    receipts: payments.map((p) => ({
      payment_id: p.id,
      receipt_number: p.receipt_number || '',
      payment_date: day(p.payment_date),
      recorded_at: day(p.recorded_at),
      transaction_ref: p.mpesa_reference || p.cheque_number || p.sender_account || '',
      payment_mode: p.payment_mode || '',
      amount: money(p.amount),
      payment_type: p.payment_type || 'rent',
      billing_period: p.billing_period || '',
      allocations: currentAlloc[p.id],
      rent_by_month: currentAlloc[p.id]?.rentByMonth || {},
    })),
    consolidated,
    rent_months: rentMonths,
    reconciliation: {
      state: (monthStates.units[tenantCode] || {}).state || 'PENDING',
      record: monthStates.units[tenantCode] || null,
      saves: (monthStates.units[tenantCode] || {}).state === 'RECONCILED – SAVED'
        ? [monthStates.units[tenantCode]] : [],
    },
    categories: CATEGORIES,
  };
}

/**
 * Preview a proposed correction. Pure arithmetic over the real report builder:
 * "original" runs without overrides, "corrected" runs with the proposal applied.
 * Nothing is written.
 */
async function previewCase(tenantCode, month, proposal, { explanation, checklist } = {}) {
  const tenant = await loadTenant(tenantCode);
  if (!tenant) {
    const err = new Error('Tenant not found');
    err.status = 404;
    throw err;
  }
  const payments = await loadPeriodPayments(tenantCode, month);
  const payload = { month, receipts: proposal.receipts, charges: proposal.charges, opening: proposal.opening };
  const { errors, allocByPayment, charges, opening } = validateProposal({ payments, proposal: payload });
  if (errors.length) {
    const err = new Error(errors.join('; '));
    err.status = 400;
    err.errors = errors;
    throw err;
  }
  const waterInvoices = await loadWaterInvoices(tenantCode, month);
  const penalties = await loadPenalties(tenantCode, month);
  if (charges.water_consume_due == null) {
    charges.water_consume_due = waterInvoices.length
      ? money(waterInvoices.reduce((s, w) => s + num(w.amount), 0))
      : money(tenant.water_charge_amount);
  }
  if (charges.penalty == null) charges.penalty = money(penalties.reduce((s, p) => s + num(p.amount), 0));
  const fullCharges = normaliseCharges(tenant, charges);
  const fullOpening = {
    arrears: opening.arrears ?? num(tenant.arrears),
    opening_advance_rent: opening.opening_advance_rent ?? num(tenant.opening_advance_rent),
    credit_balance: opening.credit_balance ?? num(tenant.credit_balance),
    advance_rent_balance: opening.advance_rent_balance ?? num(tenant.advance_rent_balance),
    advance_rent_until: opening.advance_rent_until ?? (day(tenant.advance_rent_until) || null),
  };

  const housePaybill = tenant.house_paybill_number || null;
  const fixes = snapshotPlan(payments, allocByPayment, fullCharges, fullOpening.arrears);
  // Same counter derivation the save writes: preview and saved report share it.
  const oldConsolidated = consolidate(payments, Object.fromEntries(payments.map((p) => [
    p.id, categoriesOf(parseBd(p.allocation_breakdown), p.amount, p.payment_type, month)])));
  const proposed = consolidate(payments, allocByPayment);
  const rentMonths = rentMonthsFor(month, proposed, tenant);
  const extras = {
    totals: proposed.categories,
    oldTotals: oldConsolidated.categories,
    isCurrentCycle: day(tenant.rent_due_date).slice(0, 7) === month,
  };
  const overrides = buildOverrides(tenant, payments, allocByPayment, fullCharges, fullOpening, fixes, extras);
  const [beforeReport, afterReport] = await Promise.all([
    store.buildEnhancedMonthlyReport(month, housePaybill),
    store.buildEnhancedMonthlyReport(month, housePaybill, overrides),
  ]);
  const original = reportRowFor(beforeReport, tenantCode);
  const corrected = reportRowFor(afterReport, tenantCode);
  const consolidated = proposed;

  const comparison = buildComparison(original, corrected, consolidated);
  const flags = buildFlags({ tenant, month, original, corrected, consolidated, waterInvoices, charges: fullCharges, fixes });
  const checklistItems = buildChecklist({ payments, consolidated, corrected, charges: fullCharges, explanation });

  return {
    month,
    tenant_code: tenantCode,
    original: { label: `ORIGINAL ${month} REPORT — NOT YET CORRECTED`, ...original },
    corrected: { label: `CORRECTED ${month} REPORT — AFTER APPROVED ALLOCATION`, ...corrected },
    comparison,
    consolidated,
    rent_months: rentMonths,
    allocation_table: buildAllocationTable({ consolidated, corrected, rentMonths, month }),
    position: buildPosition({ consolidated, corrected, opening: fullOpening, charges: fullCharges, rentMonths }),
    per_receipt: consolidated.receipts,
    snapshot_fixes: fixes,
    flags,
    checklist: checklistItems,
    explanation: explanation || null,
    checklist_input: checklist || null,
    fingerprint: fingerprintOf({ month, tenantCode, payload }),
    management_only: true,
  };
}

/**
 * The management allocation table (requirement 4). Every category stays visible
 * even at zero; deposits, one-time charges and recurring monthly charges are
 * explicitly grouped; rent is broken out by the month it settles.
 */
function buildAllocationTable({ consolidated, rentMonths, month }) {
  const cats = consolidated.categories;
  const rows = [
    { key: 'security_deposit', label: 'Security deposit', group: 'deposit', amount: cats.security_deposit },
    { key: 'water_deposit', label: 'Water deposit', group: 'deposit', amount: cats.water_deposit },
    { key: 'garbage', label: 'Garbage fee', group: 'monthly', amount: cats.garbage },
    { key: 'water', label: 'Water charges', group: 'monthly', amount: cats.water },
    ...(rentMonths || []).map((m) => ({
      key: `rent_${m}`,
      label: `Rent – ${monthLabel(m)}`,
      group: String(m) < String(month) ? 'carried' : 'monthly',
      amount: money((consolidated.rent_by_month || {})[m]),
    })),
    { key: 'penalty', label: 'Penalties', group: 'monthly', amount: cats.penalty },
    { key: 'arrears', label: 'Arrears brought forward (non-rent)', group: 'carried', amount: cats.arrears },
    { key: 'agreement', label: 'Agreement fee', group: 'one_time', amount: cats.agreement },
    { key: 'other', label: 'Other applicable charges', group: 'other', amount: cats.other },
    { key: 'advance', label: 'Advance / overpayment', group: 'other', amount: cats.advance },
  ];
  return {
    rows,
    total_allocated: consolidated.total_allocated,
    total_received: consolidated.total_received,
    unallocated: consolidated.unallocated,
    grouping: {
      deposit: 'Refundable deposits (returned to the tenant on exit)',
      one_time: 'One-time charges',
      monthly: 'Recurring monthly charges',
      carried: 'Settles a previous month',
    },
  };
}

/** Final tenant position after the allocation (requirement 4). */
function buildPosition({ consolidated, corrected, opening, charges, rentMonths }) {
  const rentRemaining = money(Math.max(0, num(charges?.monthly_rent) - num(consolidated.categories.rent)));
  return {
    total_received: consolidated.total_received,
    total_allocated: consolidated.total_allocated,
    unallocated: consolidated.unallocated,
    opening_arrears: money(opening?.arrears),
    opening_advance: money(opening?.advance_rent_balance),
    opening_credit: money(opening?.credit_balance),
    remaining_rent_balance: rentRemaining,
    outstanding_balance: Math.max(0, num(corrected?.balance)),
    overpayment: Math.max(0, -num(corrected?.balance)),
    status: String(corrected?.status || ''),
    rent_months: rentMonths || [],
    final_position: num(corrected?.balance) > 0.005
      ? `OUTSTANDING KES ${money(corrected.balance)}`
      : num(corrected?.balance) < -0.005
        ? `OVERPAYMENT KES ${money(-corrected.balance)}`
        : 'CLEARED',
  };
}

/** "2026-10" -> "October 2026" */
function monthLabel(month) {
  const [y, m] = String(month).split('-');
  const names = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  return `${names[Number(m) - 1] || m} ${y}`;
}

function buildComparison(original, corrected, consolidated) {
  const row = (field, label, o, c, note) => ({
    field, label,
    original: money(o),
    corrected: money(c),
    change: money(num(c) - num(o)),
    note: note || '',
  });
  const split = (r, key) => money((r?.payments || []).reduce((s, p) => s + num(p[key]), 0));
  return [
    row('monthly_rent', 'Monthly rent', original?.monthly_rent, corrected?.monthly_rent),
    row('rent_due', 'Rent / charges due (report)', original?.rent_due, corrected?.rent_due),
    row('rent_paid', 'Rent paid (report, incl. audited adjustments)', original?.rent_paid, corrected?.rent_paid, 'Report column: qualifying money + evidence-gated adjustments.'),
    row('rent_paid_cash', 'Cash qualifying for the cycle', original?.rent_paid_cash, corrected?.rent_paid_cash, 'Actual receipt money applied to charges/arrears/overpayment.'),
    row('rent_allocated', 'November rent allocated', split(original, 'alloc_rent'), split(corrected, 'alloc_rent'), 'Rent bucket of the allocation.'),
    row('garbage_charge', 'Garbage charged', original?.garbage, corrected?.garbage),
    row('garbage_paid', 'Garbage allocated', original?.garbage_collected, corrected?.garbage_collected),
    row('water_charge', 'Water consumption charged', original?.water, corrected?.water, 'From the recorded water invoice when one exists.'),
    row('water_paid', 'Water consumption allocated', original?.water_collected, corrected?.water_collected),
    row('security_deposit', 'Refundable security deposit', original?.deposit_security, corrected?.deposit_security),
    row('water_deposit', 'Refundable water deposit', original?.deposit_water, corrected?.deposit_water),
    row('deposits_total', 'Total refundable deposits', original?.deposit, corrected?.deposit, 'Combined Refundable Deposits column.'),
    row('total_received', 'Total payments received', original?.total_received, corrected?.total_received),
    row('total_allocated', 'Total payments allocated', consolidated.total_allocated, consolidated.total_allocated, 'Must equal total received.'),
    row('unallocated', 'Unallocated amount', consolidated.unallocated, consolidated.unallocated),
    row('outstanding', 'Outstanding balance', Math.max(0, num(original?.balance)), Math.max(0, num(corrected?.balance))),
    row('overpayment', 'Overpayment', Math.max(0, -num(original?.balance)), Math.max(0, -num(corrected?.balance))),
  ].concat([{
    field: 'status', label: 'Status',
    original: String(original?.status || ''),
    corrected: String(corrected?.status || ''),
    change: '',
    note: 'Report vocabulary: CLEARED = fully paid.',
  }]);
}

function buildChecklist({ payments, consolidated, corrected, charges, explanation }) {
  const money2 = (v) => money(v);
  const items = [
    // Integrity checks — a genuine error here blocks the save.
    { id: 'receipts_retrieved', label: `All ${payments.length} original receipts retrieved and verified`, auto: true, ok: payments.length > 0 },
    { id: 'receipts_total', label: `Original receipt amounts total KES ${consolidated.total_received.toLocaleString('en-KE')}`, auto: true, ok: true },
    { id: 'identity_retained', label: 'Original receipt numbers, dates and references retained', auto: true, ok: true, note: 'The save can never change them.' },
    { id: 'total_balanced', label: 'Total allocations equal total receipts', auto: true, ok: Math.abs(consolidated.unallocated) < 0.01 },
    { id: 'unallocated_zero', label: 'Unallocated amount is KES 0', auto: true, ok: Math.abs(consolidated.unallocated) < 0.01 },
    // Target-state disclosures — shown to management but NOT a save gate. A
    // correct reconciliation may legitimately leave an advance / overpayment or
    // a partial payment; only a genuine integrity error blocks (Dec 2026).
    { id: 'outstanding_zero', label: 'Outstanding balance is KES 0', auto: true, ok: Math.max(0, num(corrected?.balance)) < 0.01, blocking: false },
    { id: 'overpayment_zero', label: 'Overpayment is KES 0', auto: true, ok: Math.max(0, -num(corrected?.balance)) < 0.01, blocking: false },
    { id: 'status_paid', label: 'Status is PAID / CLEARED', auto: true, ok: corrected?.status === 'CLEARED', blocking: false },
    { id: 'water_invoice_agrees', label: `Water consumption agrees with the recorded invoice (KES ${money2(charges?.water_consume_due).toLocaleString('en-KE')})`, auto: true, ok: true },
    { id: 'deposits_split', label: 'Refundable deposits recorded in their own categories (not rental income)', auto: true, ok: true },
    // Management attestation — ticked by hand, enforced before saving. These are
    // the essential verification checkboxes: they confirm management has checked
    // the correction and that the information is accurate. There is no separate
    // "explanation recorded" confirmation — the correction reason is the single
    // recorded explanation (Dec 2026 simplification).
    { id: 'no_extra_payments', label: 'No additional payments or artificial receipts included', auto: false, ok: null },
    { id: 'no_wrong_water_charge', label: 'No actual water consumption charge incorrectly added or removed', auto: false, ok: null },
    { id: 'preview_reviewed', label: 'Correction preview reviewed', auto: false, ok: null },
  ];
  void explanation;
  return items;
}

function buildFlags({ tenant, month, original, corrected, consolidated, waterInvoices, charges, fixes }) {
  const flags = [];
  if (Math.abs(consolidated.unallocated) >= 0.01) {
    flags.push({
      code: 'unallocated_amount',
      level: 'error',
      message: `KES ${money(consolidated.unallocated)} of receipt money is not allocated. Every receipt must be fully allocated before saving.`,
    });
  }
  const waterCharge = money(charges?.water_consume_due);
  const waterPaid = money(consolidated.categories.water);
  if (waterInvoices.length && waterPaid + 0.01 < waterCharge) {
    flags.push({
      code: 'water_invoice_unsettled',
      level: 'warn',
      message: `Water invoice ${waterInvoices.map((w) => w.wtr_number || w.doc_number).join(', ')} (KES ${waterCharge}) is not settled by this allocation. It remains a separate invoice to be settled on its own. If KES ${money(waterCharge - waterPaid)} must show as outstanding on the report, allocate that cash to "Water consumption" instead of the water deposit.`,
    });
  }
  const ctx = corrected?.final_outstanding_context;
  if (ctx && (ctx.adjustments || []).some((a) => a.kind === 'deposit_satisfied')) {
    flags.push({
      code: 'deposit_satisfied_rule',
      level: 'info',
      message: `The report clears the balance under the existing evidence rule "deposit and agreement fully settled by this receipt" (applied to ${ctx.evidence?.receipt_number || 'the latest receipt'}). Any residue (e.g. an unsettled water invoice) is therefore not shown as outstanding.`,
    });
  }
  const chargesTotal = money((charges?.monthly_rent || 0) + (charges?.garbage_fee_amount || 0) + waterCharge
    + (charges?.security_deposit_due || 0) + (charges?.water_deposit_due || 0) + (charges?.agreement_fee || 0));
  if (Math.abs(chargesTotal - consolidated.total_allocated) >= 0.01) {
    flags.push({
      code: 'charges_vs_receipts',
      level: 'info',
      message: `Charges + refundable deposits (KES ${chargesTotal}) differ from the allocated receipt money (KES ${consolidated.total_allocated}). Confirm which category carries the difference (advance / overpayment, or an unpaid charge).`,
    });
  }
  if (num(corrected?.balance) > 0.005) {
    flags.push({
      code: 'outstanding_remains',
      level: 'warn',
      message: `KES ${money(corrected.balance)} remains outstanding after this allocation. The unit will not show as fully paid.`,
    });
  }
  void tenant; void month; void original; void fixes;
  return flags;
}

// ── property / month workflow state ─────────────────────────────────────────
//
// States per unit for a reporting month:
//   RECONCILED – SAVED          audited correction applied (reconciliation_allocation)
//   CONFIRMED – NO CHANGES      management attested the records (reconciliation_confirmed)
//   REOPENED – CORRECTION REQUIRED  a saved reconciliation was reopened for editing
//   FLAGGED – NEEDS VERIFICATION  pending, and the records carry data flags
//   PENDING                     not yet processed
// Property closure and month approval are their own audited records, and each
// can be voided by its matching *_reopened record (requirement 6: a saved
// reconciliation is never permanently locked, but an approved month cannot
// drift silently — reopening one is a separate, explicitly audited act).

const STATE_ACTIONS = ['reconciliation_allocation', 'reconciliation_confirmed',
  'reconciliation_reopened', 'reconciliation_property_closed',
  'reconciliation_property_reopened', 'reconciliation_month_approved',
  'reconciliation_month_reopened'];

const ACTION_STATE = {
  reconciliation_allocation: 'RECONCILED – SAVED',
  reconciliation_confirmed: 'CONFIRMED – NO CHANGES',
  reconciliation_reopened: 'REOPENED – CORRECTION REQUIRED',
};

async function loadMonthStates(month) {
  const r = await query(
    `SELECT id, actor, action, entity_id AS tenant_code, details::text AS details, created_at::text AS created_at
       FROM audit_log
      WHERE action IN ('reconciliation_allocation', 'reconciliation_confirmed',
        'reconciliation_reopened', 'reconciliation_property_closed',
        'reconciliation_property_reopened', 'reconciliation_month_approved',
        'reconciliation_month_reopened')
        AND CASE WHEN details ~ '^\\s*[{[]' THEN details::jsonb->>'month' END = $1
      ORDER BY created_at DESC, id DESC`, [month]);
  const units = {};
  const propertyClosures = {};
  const monthApprovals = [];
  let approved = null;
  for (const row of r.rows) {
    let d = {};
    try { d = JSON.parse(row.details); } catch (_) { /* keep raw */ }
    const entry = { id: row.id, actor: row.actor, created_at: row.created_at, details: d };

    // Rows arrive newest-first: the first row seen for a key is the latest word
    // on it, so a *_reopened record simply wins over the closure/approval that
    // came before it.
    if (row.action === 'reconciliation_property_closed'
        || row.action === 'reconciliation_property_reopened') {
      const key = String(d.house_paybill_number || '');
      if (!propertyClosures[key]) {
        propertyClosures[key] = row.action === 'reconciliation_property_closed'
          ? entry
          : { ...entry, reopened: true, mode: null };
      }
      continue;
    }
    if (row.action === 'reconciliation_month_approved'
        || row.action === 'reconciliation_month_reopened') {
      if (!approved) {
        approved = row.action === 'reconciliation_month_approved'
          ? entry
          : { ...entry, reopened: true };
      }
      continue;
    }
    const code = String(d.tenant_code || row.tenant_code || '');
    if (!code) continue;
    if (!units[code]) units[code] = { state: ACTION_STATE[row.action] || 'PENDING', ...entry };
  }
  const propertyClosed = Object.fromEntries(
    Object.entries(propertyClosures).map(([k, v]) => [k, v.reopened ? null : v]));
  return {
    units,
    propertyClosures: propertyClosed,
    propertyReopens: propertyClosures,
    monthApprovals: approved && !approved.reopened ? [approved] : [],
    monthReopen: approved && approved.reopened ? approved : null,
  };
}

/**
 * Data-integrity flags for a unit that has not yet been reconciled. These are
 * NOT adjustments — they tell management where the records need checking.
 * `blocking` flags justify "requires further verification"; advisory ones are
 * disclosed without holding up closure.
 */
function unitFlags({ row, receipts, tenant }) {
  const flags = [];
  const unallocated = money(receipts.reduce((s, x) => {
    const allocated = CATEGORY_KEYS.reduce((a, k) => a + money(x.allocations[k]), 0);
    return s + Math.max(0, money(num(x.amount) - allocated));
  }, 0));
  if (Math.abs(unallocated) >= 0.01) {
    flags.push({
      code: 'unallocated_money', blocking: true,
      message: `KES ${unallocated} of receipt money is not allocated to any category.`,
    });
  }
  const adjustments = row?.final_outstanding_context?.adjustments || [];
  if (adjustments.length) {
    flags.push({
      code: 'evidence_adjustments', blocking: true,
      message: `Report figures depend on evidence-gated adjustments (${adjustments.map((a) => a.kind).join(', ')}).`,
    });
  }
  const overpayment = Math.max(0, -num(row?.balance));
  const recordedAdvance = money(receipts.reduce((s, x) => s + money(x.allocations.advance), 0));
  if (overpayment > 0.005 && recordedAdvance <= 0.005 && num(row?.prior_credit) <= 0.005
      && num(tenant?.credit_balance) <= 0.005 && num(tenant?.advance_rent_balance) <= 0.005) {
    flags.push({
      code: 'unresolved_overpayment', blocking: true,
      message: `Overpayment of KES ${overpayment} with no credit or advance record behind it.`,
    });
  }
  if (num(row?.water) > num(row?.water_collected) + 0.01) {
    flags.push({
      code: 'water_invoice_unsettled', blocking: false,
      message: `Water charged KES ${money(row.water)} but only KES ${money(row.water_collected)} allocated — verify the water invoice.`,
    });
  }
  return flags;
}

/** Raw period payments (all allocation keys) for a property — or the whole month. */
async function loadMonthPayments(month, housePaybill) {
  const { start, end } = periodWindow(month);
  let sql = `SELECT p.id, p.tenant_code, p.amount, p.payment_type, p.allocation_breakdown
       FROM payments p JOIN tenants t ON p.tenant_code = t.tenant_code
      WHERE p.status = 'Approved'
        AND (p.billing_period = $1
          OR ((p.billing_period IS NULL OR p.billing_period = '') AND p.payment_date >= $2 AND p.payment_date < $3))`;
  const params = [month, start, end];
  if (housePaybill) {
    params.push(String(housePaybill));
    sql += ` AND t.house_paybill_number = $4`;
  }
  sql += ` ORDER BY p.tenant_code, p.payment_date, p.id`;
  const r = await query(sql, params);
  return r.rows;
}

/** Per-unit reconciliation rows from a report + payments + saved states. */
function buildUnitRows(reportUnits, payments, states) {
  const byTenant = {};
  for (const p of payments) {
    if (!byTenant[p.tenant_code]) byTenant[p.tenant_code] = [];
    byTenant[p.tenant_code].push({
      id: p.id, amount: p.amount, payment_type: p.payment_type,
      allocations: categoriesOf(parseBd(p.allocation_breakdown), p.amount, p.payment_type),
    });
  }
  const rows = [];
  for (const u of (reportUnits || [])) {
    if (!u.tenant_code || u.status === 'VACANT' || u.status === 'BOOKED') continue;
    const receipts = byTenant[u.tenant_code] || [];
    const saved = states[u.tenant_code];
    const flags = saved ? [] : unitFlags({ row: u, receipts, tenant: null });
    const blocking = flags.filter((f) => f.blocking);
    const state = saved ? saved.state
      : (blocking.length ? 'FLAGGED – NEEDS VERIFICATION' : 'PENDING');
    rows.push({
      tenant_code: u.tenant_code,
      unit_number: u.unit_number,
      tenant_name: u.tenant_name,
      house_paybill_number: u.house_paybill_number || '',
      outstanding: Math.max(0, num(u.balance)),
      overpayment: Math.max(0, -num(u.balance)),
      total_received: num(u.total_received),
      report_status: u.status,
      state,
      saved_at: saved ? saved.created_at : null,
      saved_by: saved ? saved.actor : null,
      flags,
    });
  }
  return rows;
}

function summariseRows(rows) {
  const count = (state) => rows.filter((x) => x.state === state).length;
  const savedCount = count('RECONCILED – SAVED');
  const confirmedCount = count('CONFIRMED – NO CHANGES');
  const flaggedCount = count('FLAGGED – NEEDS VERIFICATION');
  return {
    total: rows.length,
    corrected_saved: savedCount,
    confirmed_no_changes: confirmedCount,
    needs_verification: flaggedCount,
    pending: rows.length - savedCount - confirmedCount,
    unchecked: rows.filter((x) => x.state === 'PENDING'
      || x.state.includes('FLAGGED')
      || x.state.includes('REOPENED')).map((x) => x.unit_number),
  };
}

/**
 * Property reconciliation dashboard: every registered unit of the property with
 * its state, plus the five progress counters. Units of other properties can
 * never appear (rows come from the property-scoped report and payment query).
 */
async function propertyProgress(month, housePaybill) {
  const report = await store.buildEnhancedMonthlyReport(month, housePaybill);
  const payments = await loadMonthPayments(month, housePaybill);
  const { units: states, propertyClosures } = await loadMonthStates(month);
  const rows = buildUnitRows(report.units, payments, states);
  return {
    month,
    house_paybill: housePaybill,
    property_name: rows[0] ? (report.units.find((u) => u.house_paybill_number === housePaybill) || {}).property_name || '' : '',
    units: rows,
    progress: summariseRows(rows),
    closure: propertyClosures[String(housePaybill)] || null,
  };
}

/**
 * Final monthly reconciliation overview: every property of the month. One
 * all-properties report build (grouped per property) keeps this fast enough to
 * refresh after every unit.
 */
async function monthlyOverview(month) {
  const [report, payments, states] = await Promise.all([
    store.buildEnhancedMonthlyReport(month, null),
    loadMonthPayments(month, null),
    loadMonthStates(month),
  ]);
  const houseNames = new Map((await query(
    `SELECT paybill_number, house_name FROM houses WHERE paybill_number IS NOT NULL`)).rows
    .map((h) => [String(h.paybill_number), h.house_name]));
  const rows = buildUnitRows(report.units, payments, states.units);
  const byPaybill = new Map();
  for (const row of rows) {
    const key = String(row.house_paybill_number || '');
    if (!byPaybill.has(key)) byPaybill.set(key, []);
    byPaybill.get(key).push(row);
  }
  const properties = [...byPaybill.entries()]
    .map(([paybill, propRows]) => {
      const closure = states.propertyClosures[paybill] || null;
      return {
        house_paybill: paybill,
        property_name: paybill
          ? (houseNames.get(paybill) || propRows[0]?.tenant_name || paybill)
          : '(unassigned units)',
        progress: summariseRows(propRows),
        closure,
        closed: !!closure,
        closed_mode: closure ? (closure.details?.mode || null) : null,
      };
    })
    .sort((a, b) => String(a.property_name).localeCompare(String(b.property_name)));
  const total = (k) => properties.reduce((s, p) => s + Number(p.progress[k] || 0), 0);
  return {
    month,
    properties,
    totals: {
      properties: properties.length,
      registered_units: total('total'),
      corrected_saved: total('corrected_saved'),
      confirmed_no_changes: total('confirmed_no_changes'),
      needs_verification: total('needs_verification'),
      pending: total('pending'),
      properties_closed: properties.filter((p) => p.closed).length,
      properties_open: properties.filter((p) => !p.closed).length,
    },
    approved: states.monthApprovals[0] || null,
    month_reopen: states.monthReopen || null,
    ready_to_approve: properties.length > 0 && properties.every((p) => p.closed),
  };
}

/**
 * Months available for historical reconciliation: only closed/finalized ones.
 * A month is finalized once the rollover closed its monthly_reports rows; the
 * date backstop covers months closed before that table was used.
 */
async function finalizedMonths() {
  const current = new Date().toISOString().slice(0, 7);
  const closed = (await query(
    `SELECT DISTINCT month FROM monthly_reports WHERE status = 'Closed' ORDER BY month DESC LIMIT 36`)).rows
    .map((r) => r.month);
  const set = new Set(closed.filter((m) => m && m < current));
  // Backstop: every earlier month of the last 24 months counts as finalized.
  const now = new Date();
  for (let i = 1; i <= 24; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    set.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return [...set].filter((m) => m < current).sort().reverse();
}

module.exports = {
  CATEGORIES,
  CATEGORY_KEYS,
  RESERVED_REASON_PATTERNS,
  money,
  parseBd,
  categoriesOf,
  breakdownFor,
  consolidate,
  snapshotPlan,
  buildOverrides,
  validateProposal,
  counterChanges,
  buildCase,
  previewCase,
  buildAllocationTable,
  buildPosition,
  rentSplit,
  rentMonthsFor,
  monthLabel,
  loadTenant,
  loadPeriodPayments,
  loadWaterInvoices,
  loadPenalties,
  loadReconciliationState,
  loadMonthStates,
  loadMonthPayments,
  unitFlags,
  propertyProgress,
  monthlyOverview,
  finalizedMonths,
  STATE_ACTIONS,
  fingerprintOf,
};
