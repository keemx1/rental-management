'use strict';

/**
 * INTERNAL RELOCATION / TRANSFER UNIT
 *
 * Management-controlled movement of an EXISTING tenancy between two units of
 * the same property. This is deliberately NOT an exit:
 *   - no exit invoice, refund, final clearance, termination or profile closure
 *   - no WhatsApp / SMS message
 *   - no new payment, receipt or duplicate reference
 *   - original financial records keep their tenant_code, receipt, reference
 *     and date; only allocation metadata follows the tenant
 *
 * The immutable tenant_id + active_tenancy_id move from the old unit row to
 * the vacant destination row. tenant_relocations is the permanent bridge
 * between the two occupancies and every money decision is recorded as a
 * tenant_relocation_entries row with its own reference and audit trail.
 */

const { pool, query } = require('../config/database');
const store = require('../storage/store');

const EXCESS_ACTIONS = Object.freeze({
  'ALLOCATE TO ADVANCE RENT': {
    category: 'excess_deposit',
    account: 'advance_rent_balance',
    direction: 'credit',
  },
  'ALLOCATE TO OUTSTANDING RENT': {
    category: 'excess_deposit',
    account: 'arrears',
    direction: 'credit',
  },
  'ALLOCATE TO OTHER APPROVED CHARGES': {
    category: 'excess_deposit',
    account: 'approved_charges',
    direction: 'credit',
  },
  'RETAIN AS SECURITY DEPOSIT CREDIT': {
    category: 'excess_deposit',
    account: 'deposit_paid',
    direction: 'retain',
  },
  'REFUND TO TENANT': {
    category: 'excess_deposit',
    account: 'tenant_refund',
    direction: 'refund',
  },
  'OTHER MANAGEMENT-APPROVED ADJUSTMENT': {
    category: 'excess_deposit',
    account: 'management_adjustment',
    direction: 'informational',
  },
});

const ALLOCATED_TABLES = Object.freeze([
  'payments',
  'penalties',
  'documents',
  'water_invoices',
  'tenancy_agreements',
  'deposit_applications',
  'credit_allocations',
  'message_logs',
  'inspections',
  'maintenance_charges',
  'preexit_inspections',
]);

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function readMoney(value, label, { allowNegative = false } = {}) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${label} must be a valid amount`);
  if (!allowNegative && n < 0) throw new Error(`${label} cannot be negative`);
  return roundMoney(n);
}

function readDate(value, label) {
  const s = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`${label} is required (YYYY-MM-DD)`);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new Error(`${label} is not a valid calendar date`);
  }
  return s;
}

function normaliseAction(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, ' ');
}

async function findSourceTenant(tenantId, tenantCode) {
  if (!tenantId && !tenantCode) throw new Error('tenant_id is required');
  const res = await query(
    `SELECT * FROM tenants
      WHERE ($1::text IS NOT NULL AND tenant_id = $1)
         OR ($2::text IS NOT NULL AND tenant_code = $2)
      ORDER BY ($1::text IS NOT NULL AND tenant_id = $1) DESC, tenant_code ASC
      LIMIT 1`,
    [tenantId || null, tenantCode || null]
  );
  const tenant = res.rows[0] || null;
  if (!tenant) throw new Error('Source tenant not found');
  return tenant;
}

async function assertOpenTenancy(tenant) {
  if (String(tenant.status || '').toLowerCase() === 'vacant' || !String(tenant.name || '').trim()) {
    throw new Error('The source unit has no active tenancy to relocate');
  }
  if (!tenant.tenant_id || !tenant.active_tenancy_id) {
    throw new Error('This tenancy has no immutable settlement identity — relocation refused');
  }
  const exitRes = await query(
    `SELECT id FROM exit_invoices
      WHERE tenancy_id = $1 AND status = 'Finalized' AND exit_cancelled_at IS NULL
      LIMIT 1`,
    [tenant.active_tenancy_id]
  );
  if (exitRes.rows.length) {
    throw new Error('This tenancy already has a finalized exit — internal relocation is not available');
  }
  const refundRes = await query(
    `SELECT id FROM deposit_refunds
      WHERE tenancy_id = $1 AND cancelled_at IS NULL
      LIMIT 1`,
    [tenant.active_tenancy_id]
  );
  if (refundRes.rows.length) {
    throw new Error('This tenancy has a live deposit refund — cancel/reinstate it before relocating');
  }
}

async function getDestinationTenant(code, source) {
  const clean = String(code || '').trim();
  if (!clean) throw new Error('destination_tenant_code is required');
  const res = await query('SELECT * FROM tenants WHERE tenant_code = $1', [clean]);
  const dest = res.rows[0] || null;
  if (!dest) throw new Error(`Destination unit "${clean}" does not exist`);
  if (clean === source.tenant_code) throw new Error('Select a DIFFERENT destination unit');
  if (String(dest.status || '').toLowerCase() !== 'vacant') {
    throw new Error(`Destination unit "${clean}" is already occupied`);
  }
  if (String(dest.house_paybill_number || '') !== String(source.house_paybill_number || '')) {
    throw new Error('Internal relocation is only allowed between units of the same property');
  }
  if (String(dest.name || '').trim()) {
    throw new Error(`Destination unit "${clean}" still has a tenant identity — refuse to create duplicate occupancy`);
  }
  const reserved = await query(
    `SELECT id FROM future_tenancies WHERE tenant_code = $1 AND status = 'RESERVED' LIMIT 1`,
    [clean]
  );
  if (reserved.rows.length) {
    throw new Error(`Destination unit "${clean}" is reserved — cancel the reservation before relocating`);
  }
  return dest;
}

function normaliseUtilisations(input, excess) {
  const raw = Array.isArray(input) ? input : [];
  const items = raw.map((row, index) => {
    const action = normaliseAction(row && (row.action || row.category));
    const config = EXCESS_ACTIONS[action];
    if (!config) {
      throw new Error(`Unknown excess deposit action "${String(action || '')}" at entry ${index + 1}`);
    }
    const amount = readMoney(row && row.amount, `Excess deposit entry ${index + 1} amount`);
    if (amount <= 0) throw new Error(`Excess deposit entry ${index + 1} amount must be greater than zero`);
    return {
      action,
      category: config.category,
      financial_account: config.account,
      direction: config.direction,
      amount,
      notes: row && row.notes ? String(row.notes).slice(0, 1000) : null,
      approved_by: row && row.approved_by ? String(row.approved_by).slice(0, 128) : null,
    };
  });
  const total = roundMoney(items.reduce((sum, i) => sum + i.amount, 0));
  if (total > excess) {
    throw new Error(`Total excess deposit utilisation (KES ${total.toFixed(2)}) exceeds the available excess (KES ${excess.toFixed(2)})`);
  }
  if (excess > 0 && items.length === 0) {
    throw new Error('Management must choose how the available excess deposit is utilised');
  }
  if (excess === 0 && items.length > 0) {
    throw new Error('There is no excess deposit to utilise');
  }
  let remaining = excess;
  for (const item of items) {
    item.previous_excess = roundMoney(remaining);
    remaining = roundMoney(remaining - item.amount);
    item.remaining_excess = remaining;
  }
  return { items, total, remaining };
}

async function buildPreview(input) {
  const source = await findSourceTenant(input && input.tenant_id, input && input.tenant_code);
  await assertOpenTenancy(source);
  const destination = await getDestinationTenant(input && input.destination_tenant_code, source);
  const house = source.house_paybill_number ? await store.getHouse(source.house_paybill_number) : null;

  const effectiveDate = readDate(input && input.effective_date, 'effective_date');
  const newRent = readMoney(input && input.new_rent, 'new_rent');
  const newDepositRequired = readMoney(input && input.new_deposit_required, 'new_deposit_required');
  const additionalRentPayable = readMoney(input && input.additional_rent_payable, 'additional_rent_payable');
  const additionalDepositPayable = readMoney(input && input.additional_deposit_payable, 'additional_deposit_payable');
  const agreedAdjustment = readMoney(input && input.agreed_adjustment, 'agreed_adjustment', { allowNegative: true });

  const summary = await store.getTenantExitSummary(source.tenant_code);
  const outstandingBefore = roundMoney(summary && summary.totals ? summary.totals.outstanding_total : 0);
  const arrearsBefore = roundMoney(summary && summary.totals ? summary.totals.arrears : source.arrears || 0);
  const previousDepositPaid = roundMoney(source.deposit_paid || 0);
  const previousRent = roundMoney(source.rent_amount || 0);
  const previousDepositRequired = roundMoney(source.deposit_amount || 0);
  const excess = roundMoney(Math.max(0, previousDepositPaid - newDepositRequired));
  const shortfall = roundMoney(Math.max(0, newDepositRequired - previousDepositPaid));

  const utilisation = normaliseUtilisations(input && input.utilizations, excess);
  const sumByAccount = (account) => roundMoney(
    utilisation.items
      .filter((i) => i.financial_account === account)
      .reduce((s, i) => s + i.amount, 0)
  );

  const toAdvance = sumByAccount('advance_rent_balance');
  const toOutstanding = sumByAccount('arrears');
  const toCharges = sumByAccount('approved_charges');
  const refunded = sumByAccount('tenant_refund');
  const retained = sumByAccount('deposit_paid');
  const toOther = sumByAccount('management_adjustment');
  const advanceBefore = roundMoney(source.advance_rent_balance || 0);
  const creditBefore = roundMoney(source.credit_balance || 0);
  const positiveAdjustment = roundMoney(Math.max(0, agreedAdjustment));
  const negativeAdjustment = roundMoney(Math.max(0, -agreedAdjustment));

  let arrearsAfter = roundMoney(
    arrearsBefore + additionalRentPayable + positiveAdjustment - negativeAdjustment - toOutstanding - toCharges
  );
  let creditAfter = roundMoney(creditBefore);
  if (arrearsAfter < 0) {
    creditAfter = roundMoney(creditAfter - arrearsAfter);
    arrearsAfter = 0;
  }
  const advanceAfter = roundMoney(advanceBefore + toAdvance);
  const depositPaidAfter = roundMoney(
    Math.max(0, previousDepositPaid - toAdvance - toOutstanding - toCharges - refunded - toOther)
  );
  const outstandingAfter = roundMoney(
    Math.max(0, outstandingBefore + additionalRentPayable + agreedAdjustment - toOutstanding - toCharges)
  );

  return {
    source: {
      tenant_code: source.tenant_code,
      tenant_id: source.tenant_id,
      active_tenancy_id: source.active_tenancy_id,
      name: source.name,
      phone_number: source.phone_number,
      house_paybill_number: source.house_paybill_number,
      property_name: source.property_name,
      rent_amount: previousRent,
      deposit_amount: previousDepositRequired,
      deposit_paid: previousDepositPaid,
      move_in_date: source.move_in_date || null,
      arrears: arrearsBefore,
      outstanding_total: outstandingBefore,
      advance_rent_balance: advanceBefore,
      credit_balance: creditBefore,
    },
    destination: {
      tenant_code: destination.tenant_code,
      house_paybill_number: destination.house_paybill_number,
      property_name: destination.property_name,
      status: destination.status,
    },
    property: house ? { paybill_number: house.paybill_number, house_name: house.house_name } : null,
    effective_date: effectiveDate,
    rent: {
      previous: previousRent,
      new: newRent,
      difference: roundMoney(newRent - previousRent),
    },
    deposit: {
      previous_required: previousDepositRequired,
      new_required: newDepositRequired,
      difference: roundMoney(newDepositRequired - previousDepositRequired),
      previous_paid: previousDepositPaid,
      excess,
      shortfall,
      paid_after: depositPaidAfter,
    },
    payable: {
      additional_rent_payable: additionalRentPayable,
      additional_deposit_payable: additionalDepositPayable,
      agreed_adjustment: agreedAdjustment,
    },
    balances: {
      outstanding_before: outstandingBefore,
      outstanding_after: outstandingAfter,
      arrears_after: arrearsAfter,
      advance_balance_before: advanceBefore,
      advance_balance_after: advanceAfter,
      credit_balance_after: creditAfter,
      excess_utilized: utilisation.total,
      excess_refunded: refunded,
      excess_retained: retained,
      excess_remaining: utilisation.remaining,
    },
    utilizations: utilisation.items,
    notice: 'INTERNAL RELOCATION — NOT A TENANT EXIT. No exit invoice, refund, final clearance or message will be created.',
  };
}

async function nextReference(client, prefix) {
  const datePart = `-${new Date().toISOString().slice(0, 7).replace('-', '')}`;
  const updated = await client.query(
    `UPDATE invoice_counters SET next_number = next_number + 1 WHERE prefix = $1 RETURNING next_number - 1 AS num`,
    [prefix]
  );
  let num;
  if (updated.rows.length) {
    num = Number(updated.rows[0].num);
  } else {
    const inserted = await client.query(
      `INSERT INTO invoice_counters (prefix, next_number) VALUES ($1, 2)
       ON CONFLICT (prefix) DO UPDATE SET next_number = invoice_counters.next_number + 1
       RETURNING 1 AS num`,
      [prefix]
    );
    num = Number(inserted.rows[0].num);
  }
  return `${prefix}${datePart}-${String(num).padStart(6, '0')}`;
}

async function insertEntry(client, data) {
  await client.query(
    `INSERT INTO tenant_relocation_entries (
       relocation_id, entry_ref, sequence, category, action, financial_account,
       amount, direction, opening_outstanding, closing_outstanding,
       opening_deposit, closing_deposit, opening_advance, closing_advance,
       previous_excess, remaining_excess, approved_by, notes
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, $12, $13, $14,
       $15, $16, $17, $18
     )`,
    [
      data.relocation_id,
      data.entry_ref,
      data.sequence,
      data.category,
      data.action,
      data.financial_account,
      data.amount,
      data.direction,
      data.opening_outstanding,
      data.closing_outstanding,
      data.opening_deposit,
      data.closing_deposit,
      data.opening_advance,
      data.closing_advance,
      data.previous_excess,
      data.remaining_excess,
      data.approved_by || null,
      data.notes || null,
    ]
  );
}

async function executeRelocation(input, actor) {
  if (!input || input.confirm !== true) {
    throw new Error('Relocation not confirmed. Management must explicitly confirm before it is executed');
  }
  const authorization = String(input.management_authorization || '').trim();
  if (!authorization) throw new Error('Management authorization is required');
  const idempotencyKey = String(input.idempotency_key || '').trim();
  if (!idempotencyKey) throw new Error('idempotency_key is required');

  const existing = await query(
    `SELECT id, relocation_ref FROM tenant_relocations WHERE idempotency_key = $1 LIMIT 1`,
    [idempotencyKey]
  );
  if (existing.rows.length) {
    const full = await getRelocation(existing.rows[0].id);
    return { ...full, replayed: true };
  }

  const preview = await buildPreview(input);
  const source = await findSourceTenant(input.tenant_id, input.tenant_code);
  const destination = await getDestinationTenant(input.destination_tenant_code, source);
  const sourceCode = source.tenant_code;
  const destCode = destination.tenant_code;
  const housePaybill = String(source.house_paybill_number || '');
  const actorName = String(actor || input.actor || 'system').slice(0, 128);

  let relocationRef = null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const lockedSource = await client.query('SELECT * FROM tenants WHERE tenant_code = $1 FOR UPDATE', [sourceCode]);
    const lockedDest = await client.query('SELECT * FROM tenants WHERE tenant_code = $1 FOR UPDATE', [destCode]);
    if (!lockedSource.rows[0] || !lockedDest.rows[0]) throw new Error('Source or destination unit disappeared during relocation');
    if (String(lockedDest.rows[0].status || '').toLowerCase() !== 'vacant') {
      throw new Error(`Destination unit "${destCode}" is already occupied`);
    }
    if (String(lockedSource.rows[0].status || '').toLowerCase() === 'vacant') {
      throw new Error('The source tenancy is no longer active');
    }

    // Release unique identity claims before moving them to the destination row.
    await client.query(
      `UPDATE tenants SET tenant_id = NULL, active_tenancy_id = NULL, updated_at = NOW() WHERE tenant_code = $1`,
      [destCode]
    );
    await client.query(
      `UPDATE tenants SET
         tenant_id = NULL, active_tenancy_id = NULL, name = '', phone_number = '', national_id = '',
         status = 'Vacant', arrears = 0, deposit_paid = 0, garbage_fee_paid = 0,
         rent_paid_this_month = 0, credit_balance = 0, advance_rent_until = NULL,
         advance_rent_balance = 0, opening_advance_rent = 0,
         agreement_charge = 0, agreement_paid = 0, agreement_outstanding = 0,
         guardian_name = NULL, guardian_id = NULL, guardian_phone = NULL, guardian_relationship = NULL,
         move_out_date = $2::date, notice_to_vacate_date = NULL,
         exit_reason = 'INTERNAL_RELOCATION_TRANSFERRED',
         last_relocation_ref = NULL, last_relocation_date = NULL,
         updated_at = NOW()
       WHERE tenant_code = $1`,
      [sourceCode, preview.effective_date]
    );

    relocationRef = await nextReference(client, 'GEHPM-REL');
    const insertRel = await client.query(
      `INSERT INTO tenant_relocations (
         relocation_ref, tenant_id, tenancy_id, tenant_code, destination_tenant_code,
         tenant_name, phone_number, national_id, source_house_paybill,
         destination_house_paybill, source_property, destination_property,
         source_unit, destination_unit, previous_rent, new_rent, rent_difference,
         previous_deposit_required, new_deposit_required, deposit_difference,
         previous_deposit_paid, additional_rent_payable, additional_deposit_payable,
         agreed_adjustment, excess_deposit, excess_utilized, excess_refunded,
         excess_retained, excess_remaining, outstanding_before, outstanding_after,
         deposit_paid_after, advance_balance_before, advance_balance_after,
         effective_date, remarks, management_authorization, status,
         previous_occupancy_status, previous_move_in_date, created_by, idempotency_key
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
         $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42
       ) RETURNING *`,
      [
        relocationRef,
        source.tenant_id,
        source.active_tenancy_id,
        sourceCode,
        destCode,
        source.name,
        source.phone_number || '',
        source.national_id || null,
        housePaybill || null,
        housePaybill,
        source.property_name,
        destination.property_name,
        sourceCode,
        destCode,
        preview.rent.previous,
        preview.rent.new,
        preview.rent.difference,
        preview.deposit.previous_required,
        preview.deposit.new_required,
        preview.deposit.difference,
        preview.deposit.previous_paid,
        preview.payable.additional_rent_payable,
        preview.payable.additional_deposit_payable,
        preview.payable.agreed_adjustment,
        preview.deposit.excess,
        preview.balances.excess_utilized,
        preview.balances.excess_refunded,
        preview.balances.excess_retained,
        preview.balances.excess_remaining,
        preview.balances.outstanding_before,
        preview.balances.outstanding_after,
        preview.deposit.paid_after,
        preview.balances.advance_balance_before,
        preview.balances.advance_balance_after,
        preview.effective_date,
        input.remarks ? String(input.remarks).slice(0, 4000) : null,
        authorization,
        'Completed',
        'TRANSFERRED',
        source.move_in_date || null,
        actorName,
        idempotencyKey,
      ]
    );
    const relocationId = insertRel.rows[0].id;

    // Move the immutable identity and live account to the destination unit.
    await client.query(
      `UPDATE tenants SET
         tenant_id = $2, active_tenancy_id = $3, name = $4, phone_number = $5, national_id = $6,
         house_paybill_number = $7, property_name = $8, unit_label = $9,
         rent_amount = $10, standard_monthly_rent = $10, arrears = $11,
         arrears_manually_set = $12, deposit_amount = $13, deposit_paid = $14,
         garbage_fee_amount = $15, garbage_fee_paid = $16,
         water_charge_amount = $17, water_charge_paid = $18,
         rent_paid_this_month = $19, credit_balance = $20,
         advance_rent_until = $21, advance_rent_balance = $22, opening_advance_rent = $23,
         agreement_charge = $24, agreement_paid = $25, agreement_outstanding = $26,
         rent_due_date = $27, rent_due_time = $28, status = 'Active',
         move_in_date = $29, move_out_date = NULL, notice_to_vacate_date = NULL, exit_reason = NULL,
         guardian_name = $30, guardian_id = $31, guardian_phone = $32, guardian_relationship = $33,
         first_billing_method = $34, first_billing_charge = $35, first_billing_reason = $36,
         first_billing_days = $37, garbage_fee_frequency = $38,
         last_relocation_ref = $39, last_relocation_date = $40::date,
         updated_at = NOW()
       WHERE tenant_code = $1`,
      [
        destCode,
        source.tenant_id,
        source.active_tenancy_id,
        source.name,
        source.phone_number || '',
        source.national_id || null,
        source.house_paybill_number,
        source.property_name,
        destCode,
        preview.rent.new,
        preview.balances.arrears_after,
        source.arrears_manually_set === true,
        preview.deposit.new_required,
        preview.deposit.paid_after,
        source.garbage_fee_amount || 0,
        source.garbage_fee_paid || 0,
        source.water_charge_amount || 0,
        source.water_charge_paid || 0,
        source.rent_paid_this_month || 0,
        preview.balances.credit_balance_after,
        source.advance_rent_until || null,
        preview.balances.advance_balance_after,
        source.opening_advance_rent || 0,
        source.agreement_charge || 0,
        source.agreement_paid || 0,
        source.agreement_outstanding || 0,
        source.rent_due_date,
        source.rent_due_time || '23:59:00',
        source.move_in_date || null,
        source.guardian_name || null,
        source.guardian_id || null,
        source.guardian_phone || null,
        source.guardian_relationship || null,
        source.first_billing_method || null,
        source.first_billing_charge || 0,
        source.first_billing_reason || null,
        source.first_billing_days || null,
        source.garbage_fee_frequency || 'monthly',
        relocationRef,
        preview.effective_date,
      ]
    );

    // Allocation metadata follows the tenant. Original tenant_code, receipt,
    // reference and date are NEVER rewritten.
    for (const table of ALLOCATED_TABLES) {
      if (table === 'payments') {
        await client.query(
          `UPDATE payments SET
             origin_house_paybill = COALESCE(origin_house_paybill, $4),
             origin_unit = COALESCE(origin_unit, tenant_code),
             origin_tenant_code = COALESCE(origin_tenant_code, tenant_code),
             allocation_house_paybill = $4, allocation_unit = $2,
             allocation_tenant_code = $2, allocation_date = $3::date
           WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL))`,
          [sourceCode, destCode, preview.effective_date, housePaybill || null]
        );
      } else {
        await client.query(
          `UPDATE ${table} SET
             allocation_tenant_code = $2, allocation_unit = $3, allocation_date = $4::date
           WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL))`,
          [sourceCode, destCode, destCode, preview.effective_date]
        );
      }
    }

    // Complete adjustment history. Every entry has its own reference, opening
    // and closing balances, and the approval that authorised it.
    let sequence = 0;
    let runningOutstanding = preview.balances.outstanding_before;
    let runningDeposit = preview.deposit.previous_paid;
    let runningAdvance = preview.balances.advance_balance_before;
    let runningExcess = preview.deposit.excess;

    const addEntry = async (entry) => {
      sequence += 1;
      const entryRef = await nextReference(client, 'GEHPM-REL-ENT');
      await insertEntry(client, {
        relocation_id: relocationId,
        entry_ref: entryRef,
        sequence,
        category: entry.category || 'relocation',
        action: entry.action,
        financial_account: entry.financial_account || 'tenancy',
        amount: entry.amount || 0,
        direction: entry.direction || 'informational',
        opening_outstanding: entry.opening_outstanding ?? runningOutstanding,
        closing_outstanding: entry.closing_outstanding ?? runningOutstanding,
        opening_deposit: entry.opening_deposit ?? runningDeposit,
        closing_deposit: entry.closing_deposit ?? runningDeposit,
        opening_advance: entry.opening_advance ?? runningAdvance,
        closing_advance: entry.closing_advance ?? runningAdvance,
        previous_excess: entry.previous_excess ?? runningExcess,
        remaining_excess: entry.remaining_excess ?? runningExcess,
        approved_by: entry.approved_by || actorName,
        notes: entry.notes || null,
      });
    };

    await addEntry({
      category: 'occupancy',
      action: 'INTERNAL_RELOCATION',
      financial_account: 'tenancy',
      direction: 'informational',
      notes: `${sourceCode} → ${destCode}; previous occupancy recorded as TRANSFERRED (not exited). Original tenant identity ${source.tenant_id} / ${source.active_tenancy_id} preserved.`,
    });
    await addEntry({
      category: 'rent',
      action: 'RENT_REVIEW',
      financial_account: 'rent_amount',
      amount: preview.rent.difference,
      direction: 'informational',
      notes: `Previous rent KES ${preview.rent.previous.toFixed(2)} → new rent KES ${preview.rent.new.toFixed(2)} (management-entered).`,
    });
    await addEntry({
      category: 'deposit',
      action: 'DEPOSIT_REQUIREMENT_REVIEW',
      financial_account: 'deposit_amount',
      amount: preview.deposit.difference,
      direction: 'informational',
      notes: `Previous required deposit KES ${preview.deposit.previous_required.toFixed(2)} → new required deposit KES ${preview.deposit.new_required.toFixed(2)}.`,
    });

    if (preview.payable.additional_rent_payable > 0) {
      const before = runningOutstanding;
      runningOutstanding = roundMoney(runningOutstanding + preview.payable.additional_rent_payable);
      await addEntry({
        category: 'management_payable',
        action: 'ADDITIONAL_RENT_PAYABLE',
        financial_account: 'arrears',
        amount: preview.payable.additional_rent_payable,
        direction: 'charge',
        opening_outstanding: before,
        closing_outstanding: runningOutstanding,
        notes: 'Management-entered additional rent payable — not an automatic increase.',
      });
    }
    if (preview.payable.additional_deposit_payable > 0) {
      await addEntry({
        category: 'management_payable',
        action: 'ADDITIONAL_DEPOSIT_PAYABLE',
        financial_account: 'deposit_amount',
        amount: preview.payable.additional_deposit_payable,
        direction: 'charge',
        notes: 'Management-entered additional deposit payable — recorded only, never auto-collected.',
      });
    }
    if (preview.payable.agreed_adjustment !== 0) {
      const before = runningOutstanding;
      runningOutstanding = roundMoney(
        Math.max(0, runningOutstanding + preview.payable.agreed_adjustment)
      );
      await addEntry({
        category: 'management_adjustment',
        action: 'AGREED_FINANCIAL_ADJUSTMENT',
        financial_account: preview.payable.agreed_adjustment > 0 ? 'arrears' : 'credit_balance',
        amount: Math.abs(preview.payable.agreed_adjustment),
        direction: preview.payable.agreed_adjustment > 0 ? 'charge' : 'credit',
        opening_outstanding: before,
        closing_outstanding: runningOutstanding,
        notes: `Signed management adjustment: ${preview.payable.agreed_adjustment > 0 ? 'charge' : 'credit'} KES ${Math.abs(preview.payable.agreed_adjustment).toFixed(2)}.`,
      });
    }

    for (const item of preview.utilizations) {
      const beforeOutstanding = runningOutstanding;
      const beforeDeposit = runningDeposit;
      const beforeAdvance = runningAdvance;
      const beforeExcess = runningExcess;
      if (item.financial_account === 'advance_rent_balance') {
        runningAdvance = roundMoney(runningAdvance + item.amount);
      }
      if (item.financial_account === 'arrears' || item.financial_account === 'approved_charges') {
        runningOutstanding = roundMoney(Math.max(0, runningOutstanding - item.amount));
      }
      if (['advance_rent_balance', 'arrears', 'approved_charges', 'tenant_refund', 'management_adjustment'].includes(item.financial_account)) {
        runningDeposit = roundMoney(Math.max(0, runningDeposit - item.amount));
      }
      runningExcess = item.remaining_excess;
      await addEntry({
        category: item.category,
        action: item.action,
        financial_account: item.financial_account,
        amount: item.amount,
        direction: item.direction,
        opening_outstanding: beforeOutstanding,
        closing_outstanding: runningOutstanding,
        opening_deposit: beforeDeposit,
        closing_deposit: runningDeposit,
        opening_advance: beforeAdvance,
        closing_advance: runningAdvance,
        previous_excess: beforeExcess,
        remaining_excess: runningExcess,
        approved_by: item.approved_by || actorName,
        notes: item.notes,
      });
    }

    await client.query(
      `INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
       VALUES ($1, 'tenant_internal_relocated', 'tenant_relocation', $2, $3)`,
      [
        actorName,
        relocationRef,
        JSON.stringify({
          tenant_id: source.tenant_id,
          tenancy_id: source.active_tenancy_id,
          source_unit: sourceCode,
          destination_unit: destCode,
          previous_occupancy_status: 'TRANSFERRED',
          exit_created: false,
          message_sent: false,
          payment_created: false,
        }),
      ]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const result = await getRelocationByReference(relocationRef);
  return { ...result, replayed: false };
}

async function getRelocation(idOrRef) {
  const res = await query(
    `SELECT * FROM tenant_relocations WHERE id::text = $1 OR relocation_ref = $1 LIMIT 1`,
    [String(idOrRef)]
  );
  if (!res.rows[0]) return null;
  const entries = await query(
    `SELECT * FROM tenant_relocation_entries WHERE relocation_id = $1 ORDER BY sequence ASC, id ASC`,
    [res.rows[0].id]
  );
  return { ...res.rows[0], entries: entries.rows };
}

async function getRelocationByReference(ref) {
  return getRelocation(ref);
}

async function listRelocations({ tenant_id, tenancy_id, tenant_code, limit = 100 } = {}) {
  const conditions = [];
  const params = [];
  if (tenant_id) { params.push(String(tenant_id)); conditions.push(`tenant_id = $${params.length}`); }
  if (tenancy_id) { params.push(String(tenancy_id)); conditions.push(`tenancy_id = $${params.length}`); }
  if (tenant_code) { params.push(String(tenant_code)); conditions.push(`(tenant_code = $${params.length} OR destination_tenant_code = $${params.length})`); }
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
  const q = `SELECT * FROM tenant_relocations${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $${params.length}`;
  const res = await query(q, params);
  return res.rows;
}

async function availableUnits(tenantId, tenantCode) {
  const source = await findSourceTenant(tenantId, tenantCode);
  const res = await query(
    `SELECT t.tenant_code, t.property_name, t.rent_amount, t.deposit_amount, t.house_paybill_number,
            h.house_name, h.total_units
       FROM tenants t LEFT JOIN houses h ON h.paybill_number = t.house_paybill_number
      WHERE t.house_paybill_number = $1
        AND t.tenant_code <> $2
        AND LOWER(COALESCE(t.status, '')) = 'vacant'
        AND COALESCE(TRIM(t.name), '') = ''
        AND NOT EXISTS (
          SELECT 1 FROM future_tenancies f
           WHERE f.tenant_code = t.tenant_code AND f.status = 'RESERVED'
        )
      ORDER BY t.tenant_code ASC`,
    [source.house_paybill_number, source.tenant_code]
  );
  return {
    house_paybill_number: source.house_paybill_number,
    property_name: source.property_name,
    source_tenant_code: source.tenant_code,
    units: res.rows,
  };
}

module.exports = {
  EXCESS_ACTIONS,
  buildPreview,
  executeRelocation,
  getRelocation,
  getRelocationByReference,
  listRelocations,
  availableUnits,
};
