/**
 * PostgreSQL Database Storage layer.
 */
const crypto = require('crypto');
const { query, pool } = require('../config/database');
// Maps stored document file_path values (originally written on the Windows
// host) onto a path that exists on this machine. Read-only: never rewrites DB
// rows, so receipt identity and local Windows runs are untouched.
const { resolveDocPath } = require('../services/docPath');
const {
  auditUnitSequence,
  sortUnitRecords,
  unitToken,
  normaliseProperty,
} = require('../services/unitOrder');

// Immutable settlement ownership IDs. tenant_code is only a reusable unit
// label and must never be used as the primary link for exit settlements.
function newSettlementId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function init() {
  // No-op: Table creation and seeding is handled on startup in database.js
}

// Run a query on a transaction client if one is provided (allows a batch of
// writes to be committed atomically / rolled back together), otherwise fall
// back to the shared pool's auto-commit query.
async function runOrQuery(run, sql, params) {
  if (typeof run === 'function') return run(sql, params);
  return query(sql, params);
}

async function findUserByUsername(username) {
  const res = await query('SELECT * FROM users WHERE LOWER(username) = LOWER($1)', [username]);
  return res.rows[0] || null;
}

async function findUserById(id) {
  const res = await query('SELECT * FROM users WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function updateUser(id, patch) {
  const fields = [];
  const values = [];
  let index = 1;
  
  for (const [key, val] of Object.entries(patch)) {
    if (key === 'id') continue;
    fields.push(`${key} = $${index++}`);
    values.push(val);
  }
  
  if (fields.length === 0) return findUserById(id);
  
  fields.push(`updated_at = NOW()`);
  values.push(id);
  const q = `UPDATE users SET ${fields.join(', ')} WHERE id = $${index} RETURNING *`;
  const res = await query(q, values);
  return res.rows[0] || null;
}

async function listUsers() {
  const res = await query('SELECT id, username, display_name, role, is_active, created_at, last_login_at FROM users ORDER BY username ASC');
  return res.rows;
}

async function createUser(data) {
  const res = await query(
    `INSERT INTO users (username, password_hash, display_name, role, is_active)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [
      data.username,
      data.password_hash,
      data.display_name || '',
      data.role || 'operator',
      data.is_active !== false
    ]
  );
  return res.rows[0];
}

async function deleteUser(id) {
  await query('DELETE FROM users WHERE id = $1', [id]);
  return { ok: true };
}

async function listHouses(filters = {}) {
  let q = 'SELECT *, paybill_number AS id FROM houses';
  const params = [];
  if (filters.q) {
    q += ' WHERE LOWER(house_name) LIKE $1 OR LOWER(paybill_number) LIKE $1';
    params.push(`%${filters.q.toLowerCase()}%`);
  }
  q += ' ORDER BY house_name ASC';
  const res = await query(q, params);
  return res.rows;
}

async function getHouse(paybill_number, run) {
  const res = await runOrQuery(run, 'SELECT *, paybill_number AS id FROM houses WHERE paybill_number = $1', [paybill_number]);
  return res.rows[0] || null;
}

async function createHouse(data) {
  const res = await query(
    `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status, notes, garbage_fee_enabled, payment_method, payment_paybill, account_number_format, till_number, till_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *, paybill_number AS id`,
    [
      data.paybill_number,
      data.house_name || 'General',
      data.total_units,
      data.occupancy_status || 'unknown',
      data.notes || '',
      data.garbage_fee_enabled || false,
      data.payment_method || 'paybill',
      data.payment_paybill || null,
      data.account_number_format || null,
      data.till_number || null,
      data.till_name || null,
    ]
  );
  return res.rows[0];
}

async function updateHouse(paybill_number, patch) {
  const fields = [];
  const values = [];
  let index = 1;
  
  for (const [key, val] of Object.entries(patch)) {
    if (key === 'paybill_number') continue;
    fields.push(`${key} = $${index++}`);
    values.push(val);
  }
  
  if (fields.length === 0) return getHouse(paybill_number);
  
  fields.push(`updated_at = NOW()`);
  values.push(paybill_number);
  const q = `UPDATE houses SET ${fields.join(', ')} WHERE paybill_number = $${index} RETURNING *, paybill_number AS id`;
  const res = await query(q, values);
  return res.rows[0] || null;
}

async function deleteHouse(paybill_number) {
  const assignedRes = await query('SELECT COUNT(*) FROM tenants WHERE house_paybill_number = $1', [paybill_number]);
  const assigned = parseInt(assignedRes.rows[0].count, 10);
  if (assigned > 0) return { ok: false, reason: 'House has clients assigned' };
  
  await query('DELETE FROM houses WHERE paybill_number = $1', [paybill_number]);
  return { ok: true };
}

async function listTenants(filters = {}) {
  let q = `SELECT t.*, t.tenant_code AS id, t.house_paybill_number AS house_id, t.rent_due_date::text AS rent_due_date, h.payment_method, h.payment_paybill, h.account_number_format, h.till_number, h.till_name FROM tenants t LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number`;
  const conditions = [];
  const params = [];
  let index = 1;
  
  if (filters.status) {
    conditions.push(`status = $${index++}`);
    params.push(filters.status);
  } else if (filters.exclude_vacant !== false) {
    conditions.push(`status != 'Vacant'`);
  }
  if (filters.house_id) {
    conditions.push(`house_paybill_number = $${index++}`);
    params.push(String(filters.house_id));
  }
  if (filters.q) {
    conditions.push(`(LOWER(name) LIKE $${index} OR LOWER(tenant_code) LIKE $${index} OR phone_number LIKE $${index})`);
    params.push(`%${filters.q.toLowerCase()}%`);
    index++;
  }
  
  if (conditions.length > 0) {
    q += ' WHERE ' + conditions.join(' AND ');
  }
  q += ' ORDER BY name ASC';
  
  const res = await query(q, params);
  const rows = res.rows.map(r => ({ ...r, rent_amount: Number(r.rent_amount), arrears: Number(r.arrears || 0), deposit_amount: Number(r.deposit_amount || 0), deposit_paid: Number(r.deposit_paid || 0), garbage_fee_amount: Number(r.garbage_fee_amount || 0), garbage_fee_paid: Number(r.garbage_fee_paid || 0), water_charge_amount: Number(r.water_charge_amount || 0), water_charge_paid: Number(r.water_charge_paid || 0), rent_paid_this_month: Number(r.rent_paid_this_month || 0), credit_balance: Number(r.credit_balance || 0), advance_rent_balance: Number(r.advance_rent_balance || 0), opening_advance_rent: Number(r.opening_advance_rent || 0), agreement_charge: Number(r.agreement_charge || 0), agreement_paid: Number(r.agreement_paid || 0), agreement_outstanding: Number(r.agreement_outstanding || 0) }));
  // Canonical order at the data-source boundary: every UI list, export and
  // downstream report built from tenants inherits the same unit sequence.
  return sortUnitRecords(rows, {
    propertyOf: (r) => r.property_name || r.house_name || '',
    unitOf: (r) => r.unit_label || r.tenant_code || '',
  });
}

async function getTenant(id, run) {
  const res = await runOrQuery(run,
    `SELECT t.tenant_code AS id, t.tenant_code, t.tenant_id, t.active_tenancy_id, t.name, t.phone_number, t.national_id, t.house_paybill_number AS house_id, t.property_name, t.unit_label, t.rent_amount, t.arrears, t.arrears_manually_set, t.deposit_amount, t.deposit_paid, t.garbage_fee_amount, t.garbage_fee_paid, t.water_charge_amount, t.water_charge_paid, t.rent_paid_this_month, t.credit_balance, t.advance_rent_until::text AS advance_rent_until, t.advance_rent_balance, t.opening_advance_rent, t.agreement_charge, t.agreement_paid, t.agreement_outstanding, t.move_in_date::text AS move_in_date, t.move_out_date::text AS move_out_date, t.notice_to_vacate_date::text AS notice_to_vacate_date, t.exit_reason, t.rent_due_date::text AS rent_due_date, t.rent_due_time, t.status, t.created_at, t.updated_at, t.guardian_name, t.guardian_id, t.guardian_phone, t.guardian_relationship, t.standard_monthly_rent, t.first_billing_method, t.first_billing_charge, t.first_billing_reason, t.first_billing_days, h.payment_method, h.payment_paybill, h.account_number_format, h.till_number, h.till_name
     FROM tenants t LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number WHERE t.tenant_code = $1`,
    [id]
  );
  if (!res.rows[0]) return null;
  return { ...res.rows[0], rent_amount: Number(res.rows[0].rent_amount), arrears: Number(res.rows[0].arrears || 0), deposit_amount: Number(res.rows[0].deposit_amount || 0), deposit_paid: Number(res.rows[0].deposit_paid || 0), garbage_fee_amount: Number(res.rows[0].garbage_fee_amount || 0), garbage_fee_paid: Number(res.rows[0].garbage_fee_paid || 0), water_charge_amount: Number(res.rows[0].water_charge_amount || 0), water_charge_paid: Number(res.rows[0].water_charge_paid || 0), rent_paid_this_month: Number(res.rows[0].rent_paid_this_month || 0), credit_balance: Number(res.rows[0].credit_balance || 0), advance_rent_balance: Number(res.rows[0].advance_rent_balance || 0), opening_advance_rent: Number(res.rows[0].opening_advance_rent || 0), agreement_charge: Number(res.rows[0].agreement_charge || 0), agreement_paid: Number(res.rows[0].agreement_paid || 0), agreement_outstanding: Number(res.rows[0].agreement_outstanding || 0) };
}

async function createTenant(data) {
  let property_name = data.property_name || 'General';
  let garbageFeeEnabled = false;
  let houseCharges = [];
  if (data.house_id) {
    const house = await getHouse(data.house_id);
    if (house) {
      property_name = house.house_name;
      garbageFeeEnabled = house.garbage_fee_enabled === true || house.garbage_fee_enabled === 't';
    }
    // Also load charges from the new house_charges table
    try {
      const chargeRes = await query(
        `SELECT * FROM house_charges WHERE house_paybill = $1 AND enabled = TRUE ORDER BY sort_order, id`,
        [data.house_id]
      );
      houseCharges = chargeRes.rows;
    } catch (_) {}
  }
  
  // Compute garbage fee: explicit override > house_charges > legacy garbage_fee_enabled > 0
  let garbageFeeAmount = data.garbage_fee_amount != null && Number(data.garbage_fee_amount) > 0
    ? Number(data.garbage_fee_amount)
    : (garbageFeeEnabled ? 2000 : 0);

  // Compute water charge: explicit override > house_charges > 0
  let waterChargeAmount = Number(data.water_charge_amount) || 0;

  // Apply enabled one-time charges from house_charges
  for (const hc of houseCharges) {
    const name = (hc.charge_name || '').toLowerCase();
    if (name.includes('garbage') && garbageFeeAmount === 0) {
      garbageFeeAmount = Number(hc.amount) || 2000;
    } else if (name.includes('water') && waterChargeAmount === 0) {
      waterChargeAmount = Number(hc.amount) || 0;
    }
  }

  const openingArrears = Number(data.arrears || data.opening_arrears || 0);
  const openingAdvance = Number(data.opening_advance_rent || 0);
  if (openingArrears > 0 && openingAdvance > 0) {
    throw new Error('A tenant cannot have both Opening Arrears and Opening Advance Rent at the same time');
  }

  const agreementCharge = Number(data.agreement_charge || 0);
  const agreementPaid = Number(data.agreement_paid || 0);
  const agreementOutstanding = Math.max(0, agreementCharge - agreementPaid);

  const tenantId = newSettlementId('TNT');
  const activeTenancyId = newSettlementId('TEN');
  const res = await query(
    `INSERT INTO tenants (tenant_code, tenant_id, active_tenancy_id, name, phone_number, national_id, house_paybill_number, property_name, rent_amount, deposit_amount, garbage_fee_amount, water_charge_amount, move_in_date, rent_due_date, rent_due_time, status, arrears, opening_advance_rent, agreement_charge, agreement_paid, agreement_outstanding)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
     RETURNING *, tenant_code AS id, house_paybill_number AS house_id, rent_due_date::text AS rent_due_date, move_in_date::text AS move_in_date`,
    [
      data.tenant_code,
      tenantId,
      activeTenancyId,
      data.name,
      data.phone_number,
      data.national_id || null,
      data.house_id ? String(data.house_id) : null,
      property_name,
      Number(data.rent_amount) || 0,
      Number(data.deposit_amount) || 0,
      garbageFeeAmount,
      waterChargeAmount,
      data.move_in_date || null,
      data.rent_due_date,
      data.rent_due_time || '23:59:00',
      data.status || 'Active',
      openingArrears,
      openingAdvance,
      agreementCharge,
      agreementPaid,
      agreementOutstanding
    ]
  );

  if (openingAdvance > 0) {
    await seedOpeningAdvance(data.tenant_code, openingAdvance);
  }

  return { ...res.rows[0], rent_amount: Number(res.rows[0].rent_amount), deposit_amount: Number(res.rows[0].deposit_amount || 0), garbage_fee_amount: Number(res.rows[0].garbage_fee_amount || 0) };
}

/**
 * Opening advance rent (migration) seeds the advance rent system so that
 * the opening balance reduces the current month's rent and any remainder
 * reduces future shortfalls during monthly rollover.
 */
async function seedOpeningAdvance(tenantCode, amount) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const rent = Number(tenant.rent_amount || 0);
  if (rent <= 0 || amount <= 0) return null;

  const cycle = tenant.rent_due_date
    ? String(tenant.rent_due_date).slice(0, 7)
    : new Date().toISOString().slice(0, 7);
  const obligation = monthlyBillingObligation(tenant);
  const coverage = computeAdvanceCoverage(amount, rent, cycle, obligation);
  const fullMonths = Math.max(0, Math.floor(Math.max(0, amount - coverage.balance) / obligation));

  await updateTenant(tenantCode, {
    rent_paid_this_month: Math.min(rent, amount),
    advance_rent_until: coverage.until,
    advance_rent_balance: coverage.balance,
  });

  return { advanceRentUntil: coverage.until, advanceRentBalance: coverage.balance, fullMonths };
}

async function updateTenant(id, patch, run) {
  const updatePatch = { ...patch };
  if (updatePatch.house_id !== undefined && updatePatch.house_id !== null && updatePatch.house_id !== '') {
    const house = await getHouse(updatePatch.house_id, run);
    if (house) {
      updatePatch.property_name = house.house_name;
      // unit_label is no longer used
      updatePatch.house_paybill_number = String(updatePatch.house_id);
      delete updatePatch.house_id;
    }
  } else if (updatePatch.house_id === null || updatePatch.house_id === '') {
    updatePatch.house_paybill_number = null;
    delete updatePatch.house_id;
  }
  
  // Remove unit_label from updatePatch if present (since we don't store it anymore)
  delete updatePatch.unit_label;
  // Immutable identities are issued only by lifecycle functions (create/occupy).
  delete updatePatch.tenant_id;
  delete updatePatch.active_tenancy_id;
  delete updatePatch.tenancy_id;

  // Recalculate agreement_outstanding if agreement_charge or agreement_paid changes
  if (updatePatch.agreement_charge !== undefined || updatePatch.agreement_paid !== undefined) {
    const current = await getTenant(id, run);
    if (current) {
      const charge = Number(updatePatch.agreement_charge !== undefined ? updatePatch.agreement_charge : current.agreement_charge);
      const paid = Number(updatePatch.agreement_paid !== undefined ? updatePatch.agreement_paid : current.agreement_paid);
      updatePatch.agreement_outstanding = Math.max(0, charge - paid);
    }
  }
  
  const fields = [];
  const values = [];
  let index = 1;
  
  for (const [key, val] of Object.entries(updatePatch)) {
    if (key === 'id') continue;
    fields.push(`${key} = $${index++}`);
    values.push(val);
  }
  
  if (fields.length === 0) return getTenant(id, run);
  
  fields.push(`updated_at = NOW()`);
  values.push(id);
  
  const q = `UPDATE tenants SET ${fields.join(', ')} WHERE tenant_code = $${index} RETURNING *, tenant_code AS id, house_paybill_number AS house_id, rent_due_date::text AS rent_due_date`;
  const res = await runOrQuery(run, q, values);
  if (!res.rows[0]) return null;
  return { ...res.rows[0], rent_amount: Number(res.rows[0].rent_amount) };
}

async function deleteTenant(id, actor = null) {
  const tenant = await getTenant(id);
  if (!tenant) return false;

  // Anything real — identity or financial/document/message history — is
  // ARCHIVED as a complete tenancy instead of being deleted (requirement:
  // deleting/vacating must archive the full history, never leave a blank or
  // destroyed record). Hard deletion is only allowed for truly empty unit
  // placeholders (no name, no history).
  const hasIdentity = String(tenant.name || '').trim() !== '';
  let historyCount = 0;
  try {
    const hist = await query(
      `SELECT (
         (SELECT COUNT(*) FROM payments WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM penalties WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM documents WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM water_invoices WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM message_logs WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM tenancy_agreements WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM exit_invoices WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM deposit_refunds WHERE tenant_code = $1) +
         (SELECT COUNT(*) FROM tenancy_archive WHERE tenant_code = $1)
       )::int AS n`,
      [id]
    );
    historyCount = Number(hist.rows[0].n);
  } catch (_) { historyCount = hasIdentity ? 1 : 0; }

  if (!hasIdentity && historyCount === 0) {
    // Empty placeholder unit row — nothing exists to preserve.
    const res = await query('DELETE FROM tenants WHERE tenant_code = $1', [id]);
    return res.rowCount > 0;
  }

  const today = new Date().toISOString().slice(0, 10);
  const vac = await vacateTenancy(id, {
    reason: 'Tenant record deleted — complete tenancy history archived',
    move_out_date: tenant.move_out_date || today,
    archived_by: actor || 'system',
  });
  if (vac && vac.error) return vac;
  if (!vac || !vac.archive) {
    return { error: 'Could not archive this tenancy — delete refused to protect its history.', code: 'ARCHIVE_FAILED' };
  }
  return {
    archived: true,
    archive_id: vac.archive.id,
    message: 'Tenant archived — complete tenancy and financial history preserved in Archive.',
  };
}

async function markUnitVacant(tenantCode) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;

  // Never destroy history: bind the tenancy's records to a permanent archive
  // record instead of deleting them (legacy behaviour hard-deleted them here).
  await sealStrayTenancyRows(tenantCode);

  // Vacancy reset: auto-close live payment arrangements for this unit.
  // History rows stay under the old tenant_code for audit; a new tenant
  // (new code) always starts with none.
  try { await closeArrangementsForVacancy(tenantCode, 'system'); } catch (_) {}

  const res = await query(
    `UPDATE tenants SET
        name = '', phone_number = '', status = 'Vacant',
       arrears = 0, deposit_paid = 0, garbage_fee_paid = 0, rent_paid_this_month = 0,
       credit_balance = 0, advance_rent_until = NULL, advance_rent_balance = 0,
       opening_advance_rent = 0, agreement_charge = 0, agreement_paid = 0, agreement_outstanding = 0,
       move_in_date = NULL, updated_at = NOW()
     WHERE tenant_code = $1
     RETURNING *, tenant_code AS id, house_paybill_number AS house_id, rent_due_date::text AS rent_due_date, move_in_date::text AS move_in_date`,
    [tenantCode]
  );
  if (!res.rows[0]) return null;
  const r = res.rows[0];
  return { ...r, rent_amount: Number(r.rent_amount), arrears: Number(r.arrears || 0), deposit_amount: Number(r.deposit_amount || 0), deposit_paid: Number(r.deposit_paid || 0), garbage_fee_amount: Number(r.garbage_fee_amount || 0), garbage_fee_paid: Number(r.garbage_fee_paid || 0), rent_paid_this_month: Number(r.rent_paid_this_month || 0) };
}

async function listPayments(filters = {}) {
  // History stays visible (sealed payments keep the name of the tenant who
  // actually paid, via the tenancy archive), but sealed PENDING rows are
  // hidden — they can no longer be approved and belong to a closed tenancy.
  let q = `
    SELECT p.*, p.tenant_code AS tenant_id, p.payment_date::text AS payment_date,
           CASE WHEN p.tenancy_id IS NOT NULL
                THEN COALESCE(NULLIF(a.tenant_name, ''), NULLIF(t.name, ''), NULLIF(ta.name, ''), p.tenant_code)
                WHEN NULLIF(ta.name, '') IS NOT NULL THEN ta.name
                ELSE t.name END AS tenant_name,
           t.tenant_code, p.allocation_tenant_code
    FROM payments p
    LEFT JOIN tenants t ON p.tenant_code = t.tenant_code
    LEFT JOIN tenants ta ON p.allocation_tenant_code = ta.tenant_code
    LEFT JOIN tenancy_archive a ON a.id = p.tenancy_id
    WHERE (p.tenancy_id IS NULL OR p.status = 'Approved')
  `;
  const params = [];
  if (filters.status) {
    params.push(filters.status);
    q += ` AND p.status = $${params.length}`;
  }
  if (filters.house_id) {
    params.push(filters.house_id);
    q += ` AND t.house_paybill_number = $${params.length}`;
  }
  q += ' ORDER BY p.recorded_at DESC';
  
  const res = await query(q, params);
  return res.rows.map((r) => {
    let bd = allocationOf(r);
    return {
      ...r,
      amount: Number(r.amount),
      // Payment history exposes the SAME audited coverage plan as the receipt
      // and dashboard. Never synthesised from later payments or accumulations.
      advance_allocation: Array.isArray(bd?.advance_allocation) ? bd.advance_allocation : null,
      advance_allocation_total: bd?.advance_allocation_total != null ? Number(bd.advance_allocation_total) : null,
    };
  });
}

async function findPaymentByReference(reference) {
  if (!reference) return null;
  const res = await query(
    `SELECT p.*, p.tenant_code AS tenant_id, p.payment_date::text AS payment_date,
            t.name AS tenant_name, t.tenant_code, t.property_name, t.unit_label
     FROM payments p
     LEFT JOIN tenants t ON p.tenant_code = t.tenant_code
     WHERE p.mpesa_reference = $1
     ORDER BY p.recorded_at DESC
     LIMIT 1`,
    [reference]
  );
  return res.rows[0] || null;
}

async function findPaymentById(id) {
  const res = await query(
    `SELECT p.*, p.tenant_code AS tenant_id, p.payment_date::text AS payment_date, t.name AS tenant_name, t.tenant_code, t.property_name, t.unit_label
     FROM payments p LEFT JOIN tenants t ON p.tenant_code = t.tenant_code
     WHERE p.id = $1`,
    [id]
  );
  return res.rows[0] || null;
}

async function findPaymentByClientTxnId(clientTxnId) {
  if (!clientTxnId) return null;
  const res = await query(
    `SELECT p.*, p.tenant_code AS tenant_id, p.payment_date::text AS payment_date,
            t.name AS tenant_name, t.tenant_code, t.property_name, t.unit_label
     FROM payments p
     LEFT JOIN tenants t ON p.tenant_code = t.tenant_code
     WHERE p.client_txn_id = $1
     LIMIT 1`,
    [String(clientTxnId)]
  );
  return res.rows[0] || null;
}

// ─── Offline-first idempotency (Phase 2) ────────────────────────────────────
// Generic replay lookup for offline-created records. Table names are
// whitelisted — never interpolate raw caller input into SQL.
const OFFLINE_IDEMPOTENT_TABLES = new Set([
  'work_orders', 'maintenance_invoices', 'water_invoices', 'exit_invoices',
  'inspections', 'media_attachments',
]);

async function findRecordByClientTxnId(table, clientTxnId) {
  if (!clientTxnId || !OFFLINE_IDEMPOTENT_TABLES.has(table)) return null;
  const res = await query(
    `SELECT * FROM ${table} WHERE client_txn_id = $1 LIMIT 1`,
    [String(clientTxnId)]
  );
  return res.rows[0] || null;
}

// ─── Property inspections (offline-first) ───────────────────────────────────

async function createInspection(data) {
  if (data.client_txn_id) {
    const existing = await findRecordByClientTxnId('inspections', data.client_txn_id);
    if (existing) return { ...existing, _idempotentReplay: true };
  }
  const res = await query(
    `INSERT INTO inspections
       (client_txn_id, tenant_code, property_name, house_paybill_number, unit_label,
        inspection_date, checklist, photos_count, notes, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING *, inspection_date::text AS inspection_date`,
    [
      data.client_txn_id || null,
      data.tenant_code || null,
      data.property_name || '',
      data.house_paybill_number || null,
      data.unit_label || null,
      data.inspection_date || new Date().toISOString().slice(0, 10),
      JSON.stringify(data.checklist || {}),
      Number(data.photos_count || 0),
      data.notes || null,
      data.status || 'Draft',
      data.created_by || null,
    ]
  );
  return res.rows[0];
}

async function listInspections({ limit = 100, offset = 0 } = {}) {
  const res = await query(
    `SELECT *, inspection_date::text AS inspection_date FROM inspections
     ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
    [Number(limit), Number(offset)]
  );
  return res.rows;
}

// ─── Media attachments (offline photos) ─────────────────────────────────────

async function createMediaAttachment(data) {
  if (data.client_txn_id) {
    const existing = await findRecordByClientTxnId('media_attachments', data.client_txn_id);
    if (existing) return { ...existing, _idempotentReplay: true };
  }
  const res = await query(
    `INSERT INTO media_attachments
       (client_txn_id, linked_type, linked_client_txn_id, linked_id,
        filename, mimetype, size_bytes, storage_path, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      data.client_txn_id || null,
      data.linked_type || 'general',
      data.linked_client_txn_id || null,
      data.linked_id != null ? Number(data.linked_id) : null,
      data.filename || '',
      data.mimetype || 'image/jpeg',
      Number(data.size_bytes || 0),
      data.storage_path || '',
      data.created_by || null,
    ]
  );
  return res.rows[0];
}

async function listMediaAttachments(linkedType, linkedId) {
  const res = await query(
    `SELECT id, linked_type, linked_client_txn_id, linked_id, filename, mimetype,
            size_bytes, storage_path, created_by, created_at
     FROM media_attachments WHERE linked_type = $1 AND linked_id = $2 ORDER BY created_at`,
    [linkedType, Number(linkedId)]
  );
  return res.rows;
}

// ─── Sync conflicts (manager review queue, Phase 3) ─────────────────────────
// When the server rejects an offline upload (duplicate, occupied unit,
// invalid reading), the rejection is recorded here instead of vanishing.
// Managers resolve centrally; devices pull resolutions on the next sync.

async function recordSyncConflict({ clientTxnId, opType, tenantCode, summary, reason, existingRef }) {
  const res = await query(
    `INSERT INTO sync_conflicts (client_txn_id, op_type, tenant_code, summary, reason, existing_ref, status)
     VALUES ($1,$2,$3,$4,$5,$6,'pending')
     ON CONFLICT (client_txn_id) DO UPDATE SET
       reason = EXCLUDED.reason,
       existing_ref = EXCLUDED.existing_ref,
       summary = EXCLUDED.summary,
       status = 'pending',
       resolution = NULL, resolved_by = NULL, resolved_at = NULL
     RETURNING *`,
    [
      clientTxnId || null,
      opType || '',
      tenantCode || null,
      JSON.stringify(summary || {}),
      reason || '',
      existingRef ? JSON.stringify(existingRef) : null,
    ]
  );
  return res.rows[0];
}

async function listSyncConflicts(status) {
  const where = status ? ' WHERE status = $1' : '';
  const params = status ? [status] : [];
  const res = await query(
    `SELECT * FROM sync_conflicts${where} ORDER BY created_at DESC LIMIT 500`,
    params
  );
  return res.rows;
}

async function resolveSyncConflict(id, { resolution, by }) {
  if (!['dismissed', 'retry'].includes(resolution)) {
    throw new Error(`resolution must be 'dismissed' or 'retry'`);
  }
  const res = await query(
    `UPDATE sync_conflicts SET status = 'resolved', resolution = $2, resolved_by = $3, resolved_at = NOW()
     WHERE id = $1 RETURNING *`,
    [Number(id), resolution, by || null]
  );
  return res.rows[0] || null;
}

async function getConflictResolutions(clientTxnIds) {
  const ids = (Array.isArray(clientTxnIds) ? clientTxnIds : []).map(String).filter(Boolean).slice(0, 200);
  if (!ids.length) return {};
  const res = await query(
    `SELECT client_txn_id, status, resolution FROM sync_conflicts WHERE client_txn_id = ANY($1)`,
    [ids]
  );
  const out = {};
  for (const r of res.rows) {
    if (r.client_txn_id) out[r.client_txn_id] = { status: r.status, resolution: r.resolution };
  }
  return out;
}

/**
 * Tenancy completeness check for anything financial: the tenant must exist,
 * belong to an actual person (non-blank name), be occupied (not Vacant) and
 * be linked to a property that exists. Returns null when valid, otherwise an
 * error object { error, code: 'INCOMPLETE_TENANCY' }.
 */
async function validateTenancyForFinancials(tenantCode) {
  const code = String(tenantCode || '').trim();
  if (!code) {
    return { error: 'Rejected: no unit/tenant specified for this financial record.', code: 'INCOMPLETE_TENANCY' };
  }
  const t = await getTenant(code);
  if (!t) {
    return { error: `Rejected: unit/tenant "${code}" does not exist.`, code: 'INCOMPLETE_TENANCY' };
  }
  if (!String(t.name || '').trim()) {
    return { error: `Rejected: unit "${code}" has no tenant assigned — incomplete tenancy record.`, code: 'INCOMPLETE_TENANCY' };
  }
  if (String(t.status || '').trim() === 'Vacant') {
    return { error: `Rejected: unit "${code}" is vacant — assign a tenant before recording financial activity.`, code: 'INCOMPLETE_TENANCY' };
  }
  const houseId = t.house_id || t.house_paybill_number;
  if (!houseId) {
    return { error: `Rejected: tenant "${code}" is not linked to a property.`, code: 'INCOMPLETE_TENANCY' };
  }
  const house = await getHouse(houseId);
  if (!house) {
    return { error: `Rejected: tenant "${code}" references a property that does not exist.`, code: 'INCOMPLETE_TENANCY' };
  }
  return null;
}

async function createPayment(data) {
  // Idempotency: an offline device may upload the same payment twice
  // (retry after timeout, double sync). The client_txn_id UUID identifies
  // the device-side transaction — return the existing row instead of
  // creating a duplicate.
  if (data.client_txn_id) {
    const existing = await findPaymentByClientTxnId(data.client_txn_id);
    if (existing) return { ...existing, amount: Number(existing.amount), _idempotentReplay: true };
  }
  // Every payment must tie to a complete, occupied tenancy (manual entry,
  // M-Pesa parsing, offline sync and imports all funnel through here).
  const invalid = await validateTenancyForFinancials(data.tenant_id);
  if (invalid) return invalid;
  const todayISO = () => new Date().toISOString().slice(0, 10);
  const res = await query(
    `INSERT INTO payments (tenant_code, amount, mpesa_reference, status, payment_date, notes, payment_type, payment_mode, sender_account, receiver_account, cheque_number, payment_datetime, client_txn_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING *, tenant_code AS tenant_id, payment_date::text AS payment_date`,
    [
      String(data.tenant_id),
      Number(data.amount),
      data.mpesa_reference || null,
      data.status || 'Pending',
      data.payment_date || todayISO(),
      data.notes || null,
      data.payment_type || 'rent',
      data.payment_mode || null,
      data.sender_account || null,
      data.receiver_account || null,
      data.cheque_number || null,
      data.payment_datetime || null,
      data.client_txn_id || null,
      data.source || 'manual'
    ]
  );
  return { ...res.rows[0], amount: Number(res.rows[0].amount) };
}

async function approvePayment(id) {
  const existing = await query(
    `SELECT * FROM payments WHERE id = $1`,
    [id]
  );
  const existingPayment = existing.rows[0];
  if (!existingPayment) return null;

  // Payments bound to a completed tenancy are permanent history — never
  // (re-)approved, repaired or re-allocated.
  if (existingPayment.tenancy_id != null) {
    return {
      error: 'This payment belongs to a completed (archived) tenancy and is permanently preserved — it cannot be approved or re-processed.',
      code: 'TENANCY_SEALED',
    };
  }

  // The tenancy must still be complete at approval time: a Pending payment
  // whose tenant left (or was wiped) must never produce a receipt,
  // allocation or WhatsApp confirmation.
  const invalidTenancy = await validateTenancyForFinancials(existingPayment.tenant_code);
  if (invalidTenancy) return invalidTenancy;

  if (existingPayment.status === 'Approved') {
    // Repair path: previously-approved payments that were never marked synced
    // (created before Phase 1) are recomputed and marked synced on approval.
    const needsRepair = existingPayment.sync_status !== 'synced';
    if (needsRepair && existingPayment.tenant_code) {
      await recalculateAll(existingPayment.tenant_code);
      await query(
        `UPDATE payments SET sync_status = 'synced', synced_at = COALESCE(synced_at, NOW()) WHERE id = $1`,
        [id]
      );
    }
    const tenant = await getTenant(existingPayment.tenant_code);
    const repaired = await query(`SELECT * FROM payments WHERE id = $1`, [id]);
    const row = repaired.rows[0] || existingPayment;
    return {
      payment: { ...row, amount: Number(row.amount), tenant_id: row.tenant_code, overpayment_amount: Number(row.overpayment_amount || 0) },
      tenant,
      alreadyApproved: true,
      sync: { status: row.sync_status || 'synced', repaired: needsRepair }
    };
  }

  // Approval runs inside a single DB transaction so every module write
  // (payment -> tenant -> penalties) commits or rolls back together. On any
  // failure the payment stays Pending and the approval is retried
  // automatically (max 3 attempts) before erroring out.
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await approvePaymentOnce(id);
    } catch (err) {
      lastError = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 150 * attempt));
    }
  }
  throw lastError;
}

async function approvePaymentOnce(id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, params) => client.query(sql, params);
    const currentMonth = new Date().toISOString().slice(0, 7);

    const receiptNumber = await generateReceiptNumber(run);

    // Compute billing_period from the tenant's rent cycle (rent_due_date), NOT from
    // payment date or current calendar date. Payment date = when the tenant paid.
    // Billing period = which rent cycle/month the payment covers.
    const preRes = await run(
      `SELECT p.payment_type, p.payment_date::text AS payment_date, p.amount, p.tenant_code, p.tenancy_id,
              t.rent_due_date::text AS rent_due_date
       FROM payments p JOIN tenants t ON t.tenant_code = p.tenant_code
       WHERE p.id = $1`, [id]);
    const prePay = preRes.rows[0];

    // Payments bound to a completed tenancy are permanent — never
    // re-approved, re-allocated or otherwise re-processed.
    if (prePay && prePay.tenancy_id != null) {
      await client.query('ROLLBACK');
      return {
        error: 'This payment belongs to a completed (archived) tenancy and is permanently preserved — it cannot be approved or re-processed.',
        code: 'TENANCY_SEALED',
      };
    }

    // Derive billing_period from the tenant's rent_due_date.
    // rent_due_date always points to the NEXT due date (updated by rollover).
    // The billing period is always the month of rent_due_date — the payment date
    // only determines whether it's early or late, not which month it covers.
    // advance_rent payments (checked below) are the exception — they go to next month.
    let billingPeriod = currentMonth;
    if (prePay && prePay.rent_due_date) {
      billingPeriod = prePay.rent_due_date.slice(0, 7);
    }

    if (prePay && prePay.payment_type === 'advance_rent') {
      // Explicit advance rent → next billing cycle
      billingPeriod = nextMonthKey(billingPeriod);
    }
    // For regular rent and deposit: billingPeriod is based on tenant's rent cycle

    const res = await run(
      `UPDATE payments SET status = 'Approved', approved_at = NOW(), receipt_number = $2, sync_status = 'pending_sync', billing_period = $3 WHERE id = $1 AND status = 'Pending' RETURNING *, tenant_code AS tenant_id, payment_date::text AS payment_date`,
      [id, receiptNumber, billingPeriod]
    );
    const payment = res.rows[0];
    if (!payment) {
      await client.query('ROLLBACK');
      return null;
    }

    const tenant = await getTenant(payment.tenant_id, run);
    let allocation = null;
    const expected = {};

  if (tenant) {
    const paymentType = payment.payment_type || 'rent';

    if (paymentType === 'deposit') {
      const newDepositPaid = Number(tenant.deposit_paid) + Number(payment.amount);
      const depositPaidTarget = Math.min(newDepositPaid, Number(tenant.deposit_amount));
      await updateTenant(tenant.id, {
        deposit_paid: depositPaidTarget,
        status: 'Active'
      }, run);
      expected.deposit_paid = depositPaidTarget;
      const depositShortfall = Math.max(0, Number(tenant.deposit_amount || 0) - Number(tenant.deposit_paid || 0));
      const arrearsBefore = Number(tenant.arrears || 0);
      const rentAmount = Number(tenant.rent_amount || 0);
      const rentPaidThisMonth = Number(tenant.rent_paid_this_month || 0);
      const remainingRentForMonth = Math.max(0, rentAmount - rentPaidThisMonth);
      const outstandingCharges = await getOutstandingPenalties(payment.tenant_id, null, run);
      const garbageFeeShortfall = Math.max(0, Number(tenant.garbage_fee_amount || 0) - Number(tenant.garbage_fee_paid || 0));
      const waterChargeShortfall = Math.max(0, Number(tenant.water_charge_amount || 0) - Number(tenant.water_charge_paid || 0));
      const remainingDeposit = Math.max(0, depositShortfall - Number(payment.amount));
      const depositSettled = Math.min(depositShortfall, Number(payment.amount));
      const remainingBalance = remainingDeposit + arrearsBefore + remainingRentForMonth + garbageFeeShortfall + waterChargeShortfall + outstandingCharges;
      const approvedBefore = await getApprovedPaymentCount(payment.tenant_id, payment.id, run);
      const hasRentPaymentBefore = await hasApprovedRentPaymentFor(payment.tenant_id, payment.id, run);
      const onboarding = !hasRentPaymentBefore && depositShortfall > 0;

      allocation = {
        paymentType: 'deposit',
        depositShortfallBefore: depositShortfall,
        arrearsBefore,
        rentDue: remainingRentForMonth,
        rentAmount,
        rentPaidBefore: rentPaidThisMonth,
        depositSettled,
        arrearsSettled: 0,
        rentSettled: 0,
        remainingDeposit,
        remainingArrears: arrearsBefore,
        remainingRent: remainingRentForMonth,
        remainingGarbage: garbageFeeShortfall,
        remainingWater: waterChargeShortfall,
        remainingBalance,
        onboarding: onboarding || null,
        firstPayment: approvedBefore === 0,
        onboardingTotal: depositShortfall + remainingRentForMonth + garbageFeeShortfall + waterChargeShortfall,
        overpayment: Math.max(0, Number(payment.amount) - depositShortfall),
      };
    } else {
      const amountPaid = Number(payment.amount);
      const rentAmount = Number(tenant.rent_amount);
      const rentPaidThisMonth = Number(tenant.rent_paid_this_month || 0);
      const remainingRentForMonth = Math.max(0, rentAmount - rentPaidThisMonth);
      let arrears = Number(tenant.arrears || 0);
      let remaining = amountPaid;

      const depositAmount = Number(tenant.deposit_amount || 0);
      let depositPaid = Number(tenant.deposit_paid || 0);
      const depositShortfall = Math.max(0, depositAmount - depositPaid);

      const garbageFeeAmount = Number(tenant.garbage_fee_amount || 0);
      let garbageFeePaid = Number(tenant.garbage_fee_paid || 0);
      const garbageFeeShortfall = Math.max(0, garbageFeeAmount - garbageFeePaid);

      const waterChargeAmount = Number(tenant.water_charge_amount || 0);
      let waterChargePaid = Number(tenant.water_charge_paid || 0);
      const waterChargeShortfall = Math.max(0, waterChargeAmount - waterChargePaid);

      let arrearsSettled = 0;
      let penaltySettled = 0;
      let maintenanceSettled = 0;
      let otherSettled = 0;
      let garbageFeeSettled = 0;
      let waterSettled = 0;
      // Water money is split between the flat tenant charge and the metered
      // invoice register. Only the metered part may be linked to water invoices;
      // posting the flat part as well silently cancels an unpaid invoice balance.
      let flatWaterSettled = 0;
      let waterInvoiceSettled = 0;
      let rentSettled = 0;
      let depositSettled = 0;

      const penaltyBefore = await getOutstandingPenalties(payment.tenant_id, 'penalty', run);
      const maintenanceBefore = await getOutstandingPenalties(payment.tenant_id, 'maintenance', run);
      const otherBefore = await getOutstandingPenalties(payment.tenant_id, 'other', run);

      // Allocation chain (spec): opening balances (arrears) -> penalties ->
      // maintenance -> garbage -> other charges -> water -> current-month rent
      // -> deposit (new tenancy only). Deposit can never become an overpayment.
      // Whatever remains after the chain is the OVERPAYMENT and is never
      // auto-allocated; it must be resolved (advance rent / credit balance) or
      // left pending.
      const approvedBefore = await getApprovedPaymentCount(payment.tenant_id, payment.id, run);
      const hasRentPaymentBefore = await hasApprovedRentPaymentFor(payment.tenant_id, payment.id, run);
      const onboarding = !hasRentPaymentBefore && depositShortfall > 0;

      // 0) Tenancy agreement fee — one-time charge, deducted before everything else
      let agreementSettled = 0;
      let agreementOutstanding = Number(tenant.agreement_outstanding || 0);
      if (agreementOutstanding > 0 && remaining > 0) {
        agreementSettled = Math.min(agreementOutstanding, remaining);
        remaining -= agreementSettled;
        agreementOutstanding -= agreementSettled;
      }

      // 1) Opening balances / arrears
      if (arrears > 0 && remaining > 0) {
        const settle = Math.min(arrears, remaining);
        arrears -= settle;
        arrearsSettled = settle;
        remaining -= settle;
      }

      // 2) Penalties (oldest first)
      if (remaining > 0) {
        const result = await payPenaltiesFromPayment(payment.tenant_id, remaining, 'penalty', run);
        penaltySettled = result.penaltySettled;
        remaining = result.remaining;
      }

      // 3) Maintenance invoices (oldest first)
      if (remaining > 0) {
        const result = await payPenaltiesFromPayment(payment.tenant_id, remaining, 'maintenance', run);
        maintenanceSettled = result.penaltySettled;
        remaining = result.remaining;
      }

      // 4) Garbage fee
      if (garbageFeeShortfall > 0 && remaining > 0) {
        const settle = Math.min(garbageFeeShortfall, remaining);
        garbageFeePaid += settle;
        garbageFeeSettled = settle;
        remaining -= settle;
      }

      // 5) Other outstanding charges
      if (remaining > 0) {
        const result = await payPenaltiesFromPayment(payment.tenant_id, remaining, 'other', run);
        otherSettled = result.penaltySettled;
        remaining = result.remaining;
      }

      // 6) Water charge — flat one-time charge PLUS metered water invoices.
      // Metered water lives in `water_invoices`/`invoice_register`; before this
      // it was never settled here, so every payment fell through to rent while
      // the client's water bill (visible in the parse preview) stayed unpaid.
      const waterInvoiceRows = await listOutstandingWaterInvoices(payment.tenant_id, run);
      const waterInvoiceOutstanding = waterInvoiceRows
        .reduce((s, w) => s + Number(w.payable || w.total_amount || 0), 0);
      // Water billed WITH this billing month's rent only (for the "Rent Due"
      // breakdown): the invoice due that month (due_month = payment_month, e.g.
      // the Oct consumption invoice due 5 Nov is billed with the Nov rent).
      // Prior-cycle invoices are carried in remainingWater, not charged again as
      // this month's due - otherwise the confirmation shows the whole register
      // (SB7: 8,740 instead of the 360 Oct invoice; SS8: fictitious 10,180).
      const billingMonthKey = payment.billing_period
        || (tenant.rent_due_date ? String(tenant.rent_due_date).slice(0, 7) : null);
      const currentMonthMetered = billingMonthKey
        ? waterInvoiceRows.filter((w) => String(w.due_month || w.payment_month || w.billing_month || '').slice(0, 7) === billingMonthKey)
            .reduce((s, w) => s + Number(w.payable || 0), 0)
        : 0;
      const totalWaterOwed = waterChargeShortfall + waterInvoiceOutstanding;
      if (totalWaterOwed > 0 && remaining > 0) {
        const settle = Math.min(totalWaterOwed, remaining);
        // Flat one-time water first (legacy field), then metered invoices oldest first.
        const flatSettled = Math.min(waterChargeShortfall, settle);
        flatWaterSettled = flatSettled;
        waterChargePaid += flatSettled;
        let invoiceRemaining = settle - flatSettled;
        for (const w of waterInvoiceRows) {
          if (invoiceRemaining <= 0) break;
          const owed = Number(w.payable || w.total_amount || 0);
          const apply = Math.min(owed, invoiceRemaining);
          if (apply <= 0) continue;
          // Only a FULLY settled invoice flips to Paid - a partial settle leaves
          // it open (the remainder stays owed; the register twin carries the
          // partial amount_paid).
          if (apply >= owed) {
            await runOrQuery(run,
              `UPDATE water_invoices SET status = 'Paid', updated_at = NOW() WHERE id = $1`,
              [w.id]
            );
          }
          waterInvoiceSettled += apply;
          invoiceRemaining -= apply;
        }
        waterSettled = settle;
        remaining -= settle;
      }

      // 7) Current month rent
      if (remainingRentForMonth > 0 && remaining > 0) {
        const settle = Math.min(remainingRentForMonth, remaining);
        rentSettled = settle;
        remaining -= settle;
      }

      // 8) Deposit — last resort before overpayment. A deposit shortfall is
      // an applicable outstanding charge like any other: leftover money
      // settles it instead of spilling to overpayment. (Onboarding merely
      // determines messaging/first-payment flags, never eligibility.)
      if (depositShortfall > 0 && remaining > 0) {
        const settle = Math.min(depositShortfall, remaining);
        depositPaid += settle;
        depositSettled = settle;
        remaining -= settle;
      }

      const newRentPaidThisMonth = rentPaidThisMonth + rentSettled;

      await updateTenant(tenant.id, {
        deposit_paid: Math.min(depositPaid, depositAmount),
        garbage_fee_paid: Math.min(garbageFeePaid, garbageFeeAmount),
        water_charge_paid: Math.min(waterChargePaid, waterChargeAmount),
        arrears: Math.max(0, arrears),
        rent_paid_this_month: newRentPaidThisMonth,
        agreement_paid: Number(tenant.agreement_paid || 0) + agreementSettled,
        agreement_outstanding: agreementOutstanding,
        status: 'Active'
      }, run);
      expected.deposit_paid = Math.min(depositPaid, depositAmount);
      expected.garbage_fee_paid = Math.min(garbageFeePaid, garbageFeeAmount);
      expected.water_charge_paid = Math.min(waterChargePaid, waterChargeAmount);
      expected.arrears = Math.max(0, arrears);
      expected.rent_paid_this_month = newRentPaidThisMonth;

      const remainingArrears = Math.max(0, arrears);
      const remainingPenalties = Math.max(0, penaltyBefore - penaltySettled);
      const remainingMaintenance = Math.max(0, maintenanceBefore - maintenanceSettled);
      const remainingOther = Math.max(0, otherBefore - otherSettled);
      const remainingGarbage = Math.max(0, garbageFeeShortfall - garbageFeeSettled);
      const remainingWater = Math.max(0, waterChargeShortfall + waterInvoiceOutstanding - waterSettled);
      const remainingRent = Math.max(0, remainingRentForMonth - rentSettled);
      const remainingDeposit = Math.max(0, depositShortfall - depositSettled);
      const remainingBalance = remainingDeposit + remainingArrears + remainingPenalties + remainingMaintenance + remainingOther + remainingGarbage + remainingWater + remainingRent;

      allocation = {
        paymentType: 'rent',
        depositShortfallBefore: depositShortfall,
        arrearsBefore: Number(tenant.arrears || 0),
        garbageFeeBefore: garbageFeeShortfall,
        waterChargeBefore: waterChargeShortfall + currentMonthMetered,
        agreementBefore: Number(tenant.agreement_outstanding || 0),
        rentDue: remainingRentForMonth,
        rentAmount,
        rentPaidBefore: rentPaidThisMonth,
        penaltiesBefore: penaltyBefore + maintenanceBefore + otherBefore,
        penaltyBefore,
        maintenanceBefore,
        otherBefore,
        agreementSettled,
        depositSettled,
        arrearsSettled,
        garbageFeeSettled,
        waterSettled,
        // Audited water split: `waterSettled` is what the tenant paid toward
        // water in total; only `waterInvoiceSettled` belongs on the invoice
        // register. Kept on the snapshot so deletion reversal and PDFs agree.
        waterFlatBefore: waterChargeShortfall,
        flatWaterSettled,
        waterInvoiceSettled,
        currentMonthWaterOwed: currentMonthMetered,
        rentSettled,
        penaltySettled,
        maintenanceSettled,
        otherSettled,
        remainingAgreement: agreementOutstanding,
        remainingArrears,
        remainingPenalties,
        remainingMaintenance,
        remainingOther,
        remainingGarbage,
        remainingWater,
        remainingRent,
        remainingDeposit,
        remainingBalance,
        onboarding: onboarding || null,
        firstPayment: approvedBefore === 0,
        onboardingTotal: depositShortfall + remainingRentForMonth + garbageFeeShortfall + waterChargeShortfall,
        overpayment: Math.max(0, remaining),
      };
    }
  }

    const overpayment = allocation ? Math.max(0, Number(allocation.overpayment || 0)) : 0;

    // Genuine previous-cycle overpayment → next rent cycle (28 Nov 2026 fix).
    // The whole pool fills the rent slot AND each configured charge slot before
    // any residue moves on: a whole month closes with a day-01 marker and only
    // a genuine remainder stays as a clearly PARTIAL period. The audited plan
    // is saved on the payment so receipts/history show actual amounts placed.
    if (overpayment > 0 && payment.payment_type !== 'deposit') {
      const tenantAfterAlloc = await getTenant(payment.tenant_id, run);
      const rent = Number(tenantAfterAlloc.rent_amount || 0);
      const combinedAdvance = Number(tenantAfterAlloc.advance_rent_balance || 0) + overpayment;
      let newAdvanceUntil = tenantAfterAlloc.advance_rent_until || null;
      let newAdvanceBalance = combinedAdvance;
      if (rent > 0) {
        const coverage = buildAdvanceCoveragePlan(
          combinedAdvance, tenantAfterAlloc, nextAdvanceStart(tenantAfterAlloc, billingPeriod)
        );
        newAdvanceUntil = furthestAdvanceUntil(newAdvanceUntil, coverage.until);
        newAdvanceBalance = coverage.balance;
        if (allocation) {
          allocation.advance_allocation = coverage.plan;
          allocation.advance_allocation_total = coverage.allocated_amount;
          allocation.advance_allocation_amount = coverage.consumed;
        }
      }
      await run(
        `UPDATE tenants SET advance_rent_balance = $2, advance_rent_until = $3, updated_at = NOW() WHERE tenant_code = $1`,
        [payment.tenant_id, newAdvanceBalance, newAdvanceUntil]
      );
    }

    const updatedTenant = await getTenant(payment.tenant_id, run);
    await run(`UPDATE payments SET overpayment_amount = $2, allocation_breakdown = $3 WHERE id = $1`, [id, overpayment, allocation ? JSON.stringify(allocation) : null]);

    const validation = validatePaymentSync(updatedTenant, expected, allocation);
    if (!validation.valid) {
      throw new Error('Payment synchronization validation failed: ' + validation.mismatches.join(', '));
    }

    // Every module updated and validated — only now commit as synced.
    await run(
      `UPDATE payments SET sync_status = 'synced', synced_at = NOW() WHERE id = $1`,
      [id]
    );

    // Mirror settled buckets onto outstanding Invoice Center rows (Paid /
    // Partially Paid tracking only). Allocation itself is untouched, and a
    // linking failure must never break the approval — log and continue.
    try {
      await applyPaymentToInvoices({ ...payment, tenant_code: payment.tenant_id }, allocation, updatedTenant, run);
    } catch (linkErr) {
      console.error(`[InvoiceLink] Linking failed for payment ${id} (approval unaffected):`, linkErr.message);
    }

    const finalRes = await run(`SELECT * FROM payments WHERE id = $1`, [id]);
    const paymentRow = finalRes.rows[0];
    await client.query('COMMIT');

    // Reconcile the tenant's full financial position (outside the transaction)
    try {
      await reconcileTenant(payment.tenant_id);
    } catch (err) {
      console.error(`[Reconcile] Post-approval reconciliation failed for ${payment.tenant_id}:`, err.message);
    }

    return {
      payment: { ...paymentRow, amount: Number(paymentRow.amount), tenant_id: paymentRow.tenant_code, overpayment_amount: overpayment, sync_status: 'synced' },
      tenant: updatedTenant,
      allocation,
      sync: { status: 'synced', synced_at: paymentRow.synced_at },
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function approxEqual(a, b) {
  return Math.abs(Number(a || 0) - Number(b || 0)) < 0.005;
}

function allocationOf(p) {
  let bd = p ? p.allocation_breakdown : null;
  try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
  return bd && typeof bd === 'object' ? bd : null;
}

// Rent-directed portion of one approved payment: the allocation snapshot's
// rent share when present, else the full amount (legacy rows predate
// allocation snapshots — preserved as-is).
function rentDirectedAmount(p) {
  const amt = Number((p && p.amount) || 0);
  const bd = allocationOf(p);
  if (bd && bd.rentSettled !== undefined && bd.rentSettled !== null) return Number(bd.rentSettled) || 0;
  return amt;
}

// Money that actually settled rent-cycle charges. A receipt can be typed
// "rent" yet contain a deposit/agreement portion; counting that portion as a
// charge payment creates a FALSE opening credit (C201: -10,800). Deposits and
// agreement fees are shown in history but never billed in the monthly cycle.
function chargePaymentAmount(p) {
  const amt = Number((p && p.amount) || 0);
  if (p && p.internal_utilization) return 0;
  const bd = allocationOf(p);
  if (!bd) return amt;
  const deposit = Math.max(0, Number(bd.depositSettled || 0));
  // A refundable water deposit is held money, exactly like the security
  // deposit: never cash for the cycle being billed.
  const waterDeposit = Math.max(0, Number(bd.waterDepositSettled || 0));
  const agreement = Math.max(0, Number(bd.agreementSettled || 0));
  // Explicit advance portions are future money, never this cycle's cash.
  const advance = Math.max(0, Number(bd.advanceSettled || 0));
  // Legacy snapshots without any settlement fields are preserved as-is.
  const hasBreakdown = ['rentSettled', 'depositSettled', 'garbageFeeSettled',
    'waterSettled', 'arrearsSettled', 'penaltySettled', 'advanceSettled',
    'waterDepositSettled']
    .some((k) => bd[k] !== undefined && bd[k] !== null);
  if (!hasBreakdown) return amt;
  return roundMoney(Math.max(0, amt - deposit - waterDeposit - agreement - advance));
}

/**
 * A management reconciliation writes audited tenant counters as the corrected
 * truth. Once that exists, statement/invoice CASH totals follow those counters
 * (rent + paid current-cycle utilities) instead of regrouping raw receipts by
 * a historical billing_period — which would resurrect the old misallocation.
 */
async function managementReconciled(tenantCode) {
  if (!tenantCode) return false;
  try {
    const r = await query(
      `SELECT 1 FROM audit_log
       WHERE action = 'reconciliation_correction'
         AND CASE WHEN details ~ '^\\s*[{[]' THEN details::jsonb->>'tenant_code' END = $1
       LIMIT 1`, [tenantCode]);
    return r.rows.length > 0;
  } catch (_) { return false; }
}

// Signed tenant counters describe the CURRENT rent cycle only. Applying them
// to a past or future statement would project today's rent_paid/advance onto
// a month it does not belong to (EX304's December credit is the live example).
function periodKeyOf(value) {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 7);
  const s = String(value);
  const match = s.match(/^(\d{4})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}` : '';
}

function authoritativeCountersApply(tenant, period) {
  const cycle = periodKeyOf(tenant?.rent_due_date);
  return !!cycle && periodKeyOf(period) === cycle;
}

async function countersAuthoritativeForCycle(tenant, period) {
  if (!tenant) return false;
  const code = tenant.tenant_code || tenant.id;
  return (await managementReconciled(code)) && authoritativeCountersApply(tenant, period);
}

function authoritativeCycleCash(tenant) {
  const rent = Number((tenant && tenant.rent_paid_this_month) || 0);
  const garbageAmount = Number((tenant && tenant.garbage_fee_amount) || 0);
  const garbagePaid = Number((tenant && tenant.garbage_fee_paid) || 0);
  const oneTime = String((tenant && tenant.garbage_fee_frequency) || 'monthly') === 'one_time';
  // A one-time fee is charged as its remaining shortfall; counting the part
  // already paid again would overstate this cycle's cash.
  const garbage = oneTime ? 0 : Math.min(garbageAmount, garbagePaid);
  // Water is charged as its SHORTFALL (flat field or metered invoice); a paid
  // water amount is not an additional collection in this cycle.
  return roundMoney(rent + garbage);
}

// Billing month a payment belongs to: the approval-time billing_period when
// present (derived from the tenant's rent cycle), else the payment date.
function billingMonthOfPayment(p) {
  if (p && p.billing_period && /^\d{4}-\d{2}$/.test(String(p.billing_period))) return String(p.billing_period);
  const pd = p ? p.payment_date : null;
  if (pd instanceof Date && !Number.isNaN(pd.getTime())) {
    return `${pd.getFullYear()}-${String(pd.getMonth() + 1).padStart(2, '0')}`;
  }
  return String(pd || '').slice(0, 7);
}

// ── Scoped final-outstanding derivation (read-only, evidence-gated) ──────────
// Every correction below is DERIVED from existing audit markers, approved
// allocation snapshots and live water invoices. Nothing here writes a payment,
// receipt, allocation, reference or tenant counter. The base formula stays
// "arrears + rent shortfall + penalties + garbage + flat water"; corrections are
// added only where a scoped marker proves they belong to this billing period.

function parseAuditDetails(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch (_) { return {}; }
}

function auditMonthsOf(audit) {
  const d = parseAuditDetails(audit?.details);
  const months = Array.isArray(d.months)
    ? d.months
    : (Array.isArray(d.resolution?.months) ? d.resolution.months : []);
  return months.map((m) => String(typeof m === 'object' ? (m.month || m.period) : m || '').slice(0, 7)).filter(Boolean);
}

// One read-only evidence pass serves the dashboard, profile, statement,
// invoice, report and message surfaces so none of them can disagree.
async function collectFinalOutstandingEvidence(period) {
  const key = periodKeyOf(period);
  const auditRes = await query(`
    SELECT id, action, entity_id, entity_type, details::text AS details, created_at::text AS created_at
    FROM audit_log
    WHERE action IN ('reconciliation_correction', 'overpayment_resolved')`);
  const auditsByTenant = new Map();
  for (const row of auditRes.rows) {
    const d = parseAuditDetails(row.details);
    const code = String(d.tenant_code || row.entity_id || '');
    if (!code) continue;
    if (!auditsByTenant.has(code)) auditsByTenant.set(code, []);
    auditsByTenant.get(code).push({ ...row, parsed: d });
  }

  // Water invoices are only counted when they are water-only, still live and
  // actually payable in this cycle (payment_month, with billing_month fallback).
  const waterOnly = WATER_ONLY_SQL.replace(
    /\b(rent_amount|garbage_fee|rent_arrears|garbage_arrears|other_arrears)\b/g,
    (name) => `wi.${name}`
  );
  const waterRes = await query(`
    SELECT wi.tenant_code, wi.wtr_number, wi.billing_month, wi.payment_month,
           GREATEST(COALESCE(wi.total_amount_payable, 0), COALESCE(wi.total_amount, 0)) AS amount
    FROM water_invoices wi
    WHERE COALESCE(UPPER(wi.status), '') NOT IN ('PAID', 'VOID')
      AND GREATEST(COALESCE(wi.total_amount_payable, 0), COALESCE(wi.total_amount, 0)) > 0
      AND (wi.payment_month = $1 OR wi.billing_month = $1)
      AND ${waterOnly}`, [key]);
  const waterByTenant = new Map();
  for (const w of waterRes.rows) {
    const current = waterByTenant.get(w.tenant_code) || { amount: 0, invoices: [] };
    current.amount = roundMoney(current.amount + Number(w.amount || 0));
    current.invoices.push(w.wtr_number);
    waterByTenant.set(w.tenant_code, current);
  }

  const payRes = await query(`
    SELECT DISTINCT ON (tenant_code) tenant_code, id, amount, payment_type, billing_period,
           payment_date::text AS payment_date, receipt_number, mpesa_reference, allocation_breakdown
    FROM payments
    WHERE status = 'Approved'
    ORDER BY tenant_code, payment_date DESC NULLS LAST, id DESC`);
  const latestPaymentByTenant = new Map();
  for (const p of payRes.rows) latestPaymentByTenant.set(p.tenant_code, p);

  return { period: key, auditsByTenant, waterByTenant, latestPaymentByTenant };
}

/**
 * Return the final outstanding amount and the evidence that produced it.
 * `options.base` lets a caller pass its own pre-correction balance (the
 * enhanced report uses rent_due − qualifying rent paid; statements use their
 * period ledger). Corrections are CAPPED so a credit can clear a balance but
 * never manufacture a new overpayment on a surface that had none.
 */
function allocationOutstandingComponents(alloc) {
  const n = (v) => Number(v || 0);
  return roundMoney(n(alloc?.remainingRent) + n(alloc?.remainingArrears) + n(alloc?.remainingGarbage) +
    n(alloc?.remainingWater) + n(alloc?.remainingPenalties) + n(alloc?.remainingMaintenance) +
    n(alloc?.remainingOther) + n(alloc?.remainingDeposit) + n(alloc?.remainingWaterDeposit) +
    n(alloc?.remainingAgreement));
}

/**
 * Reconciliation preview support: the final-outstanding evidence pass holds a
 * snapshot of each tenant's latest payment allocation. When management proposes
 * a corrected allocation, that snapshot must be substituted too — otherwise the
 * evidence-gated adjustments (e.g. "deposit fully settled by this receipt")
 * would be previewed against the OLD allocation and disagree with the saved
 * report. Live rows are never mutated: the maps are cloned.
 */
function overrideEvidenceAllocations(evidence, overrides) {
  if (!evidence || !overrides) return evidence;
  const latestPaymentByTenant = new Map(evidence.latestPaymentByTenant || []);
  for (const [code, o] of Object.entries(overrides)) {
    const latest = latestPaymentByTenant.get(code);
    if (latest && o && o.payments && o.payments[latest.id]) {
      latestPaymentByTenant.set(code, { ...latest, allocation_breakdown: o.payments[latest.id] });
    }
  }
  return { ...evidence, latestPaymentByTenant };
}

function deriveFinalOutstanding(tenant, options = {}) {
  if (!tenant) return null;
  const period = periodKeyOf(options.period) || periodKeyOf(tenant.rent_due_date);
  const code = String(tenant.tenant_code || tenant.id || '');
  const evidence = options.evidence || { auditsByTenant: new Map(), waterByTenant: new Map(), latestPaymentByTenant: new Map() };
  const audits = evidence.auditsByTenant.get(code) || [];
  const latest = evidence.latestPaymentByTenant.get(code) || null;
  const alloc = allocationOf(latest);
  const periodPayment = latest && billingMonthOfPayment(latest) === period ? latest : null;
  const number = (v) => Number(v || 0);

  const components = {
    arrears: roundMoney(Math.max(0, number(tenant.arrears))),
    rent_shortfall: roundMoney(Math.max(0, number(tenant.rent_amount) - number(tenant.rent_paid_this_month))),
    penalties: roundMoney(Math.max(0, number(options.penalties))),
    garbage: roundMoney(Math.max(0, number(tenant.garbage_fee_amount) - number(tenant.garbage_fee_paid))),
    water_flat: roundMoney(Math.max(0, number(tenant.water_charge_amount) - number(tenant.water_charge_paid))),
  };
  let base = roundMoney(options.base != null ? number(options.base)
    : components.arrears + components.rent_shortfall + components.penalties + components.garbage + components.water_flat);
  const rawBase = base;
  const adjustments = [];

  // C201 class: the signed audit says the deposit shortfall is NOT rent
  // arrears. The latest allocation must itself prove the shortfall by showing
  // remainingBalance = remainingRent + remainingDeposit.
  const depositAudit = audits.find((a) => a.action === 'reconciliation_correction'
    && /deposit shortfall is not rent arrears/i.test(String(a.parsed?.reason || ''))
    && number(a.parsed?.corrected_value?.arrears) === 0);
  const depositShortfall = alloc ? Math.max(0, number(alloc.remainingDeposit)) : 0;
  const depositIdentity = alloc && Math.abs(number(alloc.remainingBalance)
    - number(alloc.remainingRent) - depositShortfall) < 0.005;
  const depositAdjustment = !options.baseIncludesDepositShortfall
    && depositAudit && periodPayment && depositShortfall > 0 && depositIdentity
    ? depositShortfall : 0;
  if (depositAdjustment > 0) {
    adjustments.push({
      kind: 'deposit_shortfall', amount: depositAdjustment,
      receipt_number: latest.receipt_number || '', reason: depositAudit.parsed?.reason || '',
    });
  }

  // EX502/SS3 class: the last receipt proves the deposit + agreement were
  // fully settled. A residual "remainingDeposit" slot is not money still owed
  // by the tenant, so a caller that starts from the allocation snapshot (a
  // receipt, for example) must not display it as an outstanding balance.
  const depositSatisfied = !!(alloc && number(tenant.deposit_amount) > 0
    && number(latest.amount) >= number(tenant.deposit_amount)
    && number(alloc.depositSettled || 0) + number(alloc.agreementSettled || 0) >= number(tenant.deposit_amount)
    && number(alloc.remainingRent || 0) <= 0.005 && number(alloc.remainingArrears || 0) <= 0.005);
  if (depositSatisfied && base > 0.005) {
    adjustments.push({
      kind: 'deposit_satisfied', amount: roundMoney(-base),
      receipt_number: latest?.receipt_number || '', reason: 'deposit and agreement fully settled by this receipt',
    });
    base = 0;
  }

  // BH22 class: a live, water-only invoice payable in this cycle is a real
  // charge even when the legacy flat water slot has already been settled.
  const waterEvidence = evidence.waterByTenant.get(code);
  const flatWaterShortfall = components.water_flat;
  const alreadyBilledWater = roundMoney(Math.max(0, number(options.waterAlreadyBilled)));
  let waterAdjustment = waterEvidence
    ? roundMoney(Math.max(0, number(waterEvidence.amount) - flatWaterShortfall - alreadyBilledWater)) : 0;
  if (waterAdjustment > 0) {
    adjustments.push({
      kind: 'water_invoice', amount: waterAdjustment,
      receipt_number: '', reason: (waterEvidence.invoices || []).join(', '),
    });
  }

  // A signed water-invoice correction can be narrower than the report's flat
  // water fallback (BH41: report 3,000 vs signed invoice 2,000). This is a
  // report-only delta: the caller supplies the water amount it actually billed,
  // so profile/statement/receipt surfaces (which start from the tenant ledger
  // or the allocation snapshot) are untouched.
  const waterChargeAudit = audits.find((a) => a.action === 'reconciliation_correction'
    && /^correct water charge to signed invoice/i.test(String(a.parsed?.reason || ''))
    && a.parsed?.corrected_value?.water_charge_amount != null);
  let auditedWaterDelta = 0;
  if (waterChargeAudit && options.reportWaterAmount != null) {
    auditedWaterDelta = roundMoney(number(waterChargeAudit.parsed.corrected_value.water_charge_amount)
      - number(options.reportWaterAmount));
    if (Math.abs(auditedWaterDelta) > 0.005) {
      adjustments.push({
        kind: 'water_charge_corrected', amount: auditedWaterDelta,
        receipt_number: latest?.receipt_number || '', reason: waterChargeAudit.parsed?.reason || '',
      });
      waterAdjustment = roundMoney(waterAdjustment + auditedWaterDelta);
    }
  }

  const overpaymentAudits = audits.filter((a) => a.action === 'overpayment_resolved');
  const coversThisPeriod = overpaymentAudits.some((a) => auditMonthsOf(a).includes(period));
  const markerMonth = periodKeyOf(tenant.advance_rent_until);
  const receiptOverpayment = alloc ? Math.max(0, number(alloc.overpayment)) : 0;

  // EX304 class: management explicitly moved the live counters to a FUTURE
  // cycle. When the receipt in THIS period already allocated a zero balance,
  // the current counters must not be projected backwards. This is gated by the
  // audit's authoritative-cycle marker and by that receipt's allocation; it is
  // not a blanket use of the latest remainingBalance.
  const futureCycleAudit = audits.find((a) => a.action === 'reconciliation_correction'
    && /counters authoritative/i.test(String(a.parsed?.reason || ''))
    && markerMonth && markerMonth !== period
    && !authoritativeCountersApply(tenant, period));
  const periodAllocation = allocationOf(periodPayment);
  const settledThisPeriod = !!(futureCycleAudit && periodAllocation
    && Math.abs(number(periodAllocation.remainingBalance)) <= 0.005
    && number(periodAllocation.overpayment) > 0);
  if (settledThisPeriod && Math.abs(base) > 0.005) {
    adjustments.push({
      kind: 'cycle_scoped_settlement', amount: roundMoney(-base),
      receipt_number: periodPayment.receipt_number || '',
      reason: `counters belong to ${markerMonth}; ${period} receipt allocation cleared the cycle`,
    });
    base = 0;
  }

  // When the signed-invoice correction also proves the cycle's outstanding
  // through the CURRENT receipt's allocation, restore that audited balance in
  // the report. This is gated by BOTH the management audit and the allocation
  // snapshot — never a blanket latest-remainingBalance swap.
  let cycleBalanceCorrection = 0;
  if (waterChargeAudit && periodPayment && periodAllocation && Math.abs(auditedWaterDelta) > 0.005) {
    const allocationBalance = roundMoney(number(periodAllocation.remainingBalance));
    const allocationComponents = allocationOutstandingComponents(periodAllocation);
    if (allocationBalance > 0 && approxEqual(allocationBalance, allocationComponents)) {
      const afterWater = roundMoney(base + depositAdjustment + waterAdjustment);
      if (allocationBalance > afterWater + 0.005) {
        cycleBalanceCorrection = roundMoney(allocationBalance - afterWater);
        adjustments.push({
          kind: 'allocation_balance_restored', amount: cycleBalanceCorrection,
          receipt_number: periodPayment.receipt_number || '',
          reason: `${period} allocation snapshot after audited water-charge correction`,
        });
      }
    }
  }

  const running = roundMoney(base + depositAdjustment + waterAdjustment + cycleBalanceCorrection);

  // BH45 class: an audited overpayment resolving THIS period clears the
  // amount actually owed here. The remaining advance stays an advance and
  // never becomes a new negative balance on a statement or dashboard card.
  let advanceAdjustment = 0;
  const alreadyCreditedAdvance = roundMoney(Math.max(0, number(options.advanceAlreadyCredited)));
  if (coversThisPeriod && receiptOverpayment > alreadyCreditedAdvance + 0.005) {
    advanceAdjustment = -Math.min(Math.max(0, running), receiptOverpayment - alreadyCreditedAdvance);
    if (advanceAdjustment < 0) {
      adjustments.push({
        kind: 'advance_rent_cover', amount: advanceAdjustment,
        receipt_number: latest.receipt_number || '', reason: `advance applied to ${period}`,
      });
    }
  }

  // A future overpayment is not spendable in this period. It may only remove
  // a phantom negative balance produced by a caller that passed raw cash as
  // the base; it must never create a new credit.
  let futureAdvanceAdjustment = 0;
  if (!coversThisPeriod && !settledThisPeriod && overpaymentAudits.length > 0 && receiptOverpayment > 0
      && markerMonth && markerMonth !== period && !authoritativeCountersApply(tenant, period)) {
    const afterAdvance = running + advanceAdjustment;
    futureAdvanceAdjustment = Math.min(receiptOverpayment, Math.max(0, -afterAdvance));
    if (futureAdvanceAdjustment > 0) {
      adjustments.push({
        kind: 'future_advance_removed', amount: futureAdvanceAdjustment,
        receipt_number: latest.receipt_number || '', reason: `advance belongs to ${markerMonth}`,
      });
    }
  }

  const signed = roundMoney(running + advanceAdjustment + futureAdvanceAdjustment);
  const finalOutstanding = roundMoney(Math.max(0, signed));
  const hasAuthority = adjustments.length > 0 || depositSatisfied;
  const status = !hasAuthority ? null
    : (finalOutstanding <= 0.005 ? 'PAID' : (base > 0.005 || depositAdjustment > 0 || waterAdjustment > 0 ? 'PARTIAL' : 'UNPAID'));

  return {
    tenant_code: code,
    period,
    base,
    signed_balance: signed,
    final_outstanding: finalOutstanding,
    outstanding_balance: finalOutstanding,
    status,
    is_fully_paid: hasAuthority ? finalOutstanding <= 0.005 : null,
    components,
    adjustments,
    adjustment_total: roundMoney(signed - rawBase),
    // Derived report deltas: negative amounts reduce effective Rent Paid,
    // positive water amounts increase Rent Due. No stored value is touched.
    report: {
      prior_credit_delta: roundMoney(rawBase + waterAdjustment - signed),
      water_due_delta: waterAdjustment,
    },
    evidence: {
      receipt_number: latest?.receipt_number || '',
      receipt_amount: latest ? number(latest.amount) : 0,
      allocation_remaining_balance: alloc ? number(alloc.remainingBalance) : 0,
      audit_ids: audits.map((a) => a.id),
      water_invoices: waterEvidence?.invoices || [],
    },
  };
}

async function getFinalOutstandingContext(tenant, options = {}) {
  const evidence = options.evidence || await collectFinalOutstandingEvidence(options.period);
  return deriveFinalOutstanding(tenant, { ...options, evidence });
}

// Dashboard / collection list correction map. Base components are reconstructed
// from the same tenant counters the SQL cards use, so the card equals its rows.
/**
 * Receipt display balance: the saved allocation is the starting point, then
 * the same audited evidence adjusts only the displayed figure. A receipt never
 * rewrites its allocation snapshot, reference or payment row.
 */
async function getReceiptFinalContext(tenant, payment, allocation) {
  return getFinalOutstandingContext(tenant, {
    period: billingMonthOfPayment(payment) || periodKeyOf(payment?.billing_period),
    base: Number(allocation?.remainingBalance || 0),
    // The allocation already contains any deposit shortfall and any water
    // charges it settled; adding them again would double count.
    baseIncludesDepositShortfall: true,
    waterAlreadyBilled: Number(allocation?.remainingWater || 0),
  });
}

async function getReceiptFinalBalance(tenant, payment, allocation) {
  const ctx = await getReceiptFinalContext(tenant, payment, allocation).catch(() => null);
  return ctx ? ctx.final_outstanding : Number(allocation?.remainingBalance || 0);
}

async function getFinalOutstandingCorrections(period) {
  const key = String(period || new Date().toISOString().slice(0, 7)).slice(0, 7);
  const [evidence, tenantRes, penaltyRes] = await Promise.all([
    collectFinalOutstandingEvidence(key),
    query(`SELECT * FROM tenants`),
    query(`SELECT tenant_code, COALESCE(SUM(amount), 0) AS amount FROM penalties WHERE status = 'Pending' GROUP BY tenant_code`),
  ]);
  const penaltiesByTenant = new Map(penaltyRes.rows.map((r) => [r.tenant_code, Number(r.amount || 0)]));
  const map = new Map();
  for (const t of tenantRes.rows) {
    const ctx = deriveFinalOutstanding(t, {
      period: key, evidence, penalties: penaltiesByTenant.get(t.tenant_code) || 0,
    });
    map.set(t.tenant_code, ctx);
  }
  return map;
}

// ── Advance coverage helpers (transaction truth, 28 Nov 2026) ───────────────
// advance_rent_until uses day 01 as the marker for a FULLY covered month and a
// later day for exact partial coverage. Approval used to write the LAST day of
// the next month, which rollover/reconciliation read as "partial" — so a full
// rent credit never closed the cycle and only the small remainder was deducted.
// These helpers make approval, manual resolution and all display surfaces use
// the same exact-day convention.
function daysInMonthKey(mk) {
  const [y, m] = String(mk).slice(0, 7).split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

function previousMonthKey(mk) {
  const [y, m] = String(mk).slice(0, 7).split('-').map(Number);
  const d = new Date(y, m - 2, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function lastDayOfMonthKey(mk) {
  const prefix = String(mk || '').slice(0, 7);
  return `${prefix}-${String(daysInMonthKey(prefix)).padStart(2, '0')}`;
}

// One authoritative monthly obligation for advance/rent-paid-up-to logic.
// Only CONFIGURED recurring charges count: monthly garbage where enabled and
// the configured recurring water charge. One-time fees are never re-billed to
// a future month, and KES 200 is never applied universally.
function monthlyBillingObligation(tenant) {
  return roundMoney(monthlyChargeSlots(tenant).reduce((s, slot) => s + slot.amount, 0));
}

// One billing month is made of SEPARATE charge slots. Advance money must fill
// each slot in its own month before any residue is carried forward. Garbage is
// never treated as part of rent, and a one-time garbage fee is never rebilled.
function monthlyChargeSlots(tenant, options = {}) {
  const rent = Math.max(0, Number(options.rentAmount ?? tenant?.rent_amount ?? 0));
  const garbageOneTime = String(tenant?.garbage_fee_frequency || 'monthly') === 'one_time';
  const garbage = garbageOneTime ? 0 : Math.max(0, Number(tenant?.garbage_fee_amount ?? 0));
  const water = Math.max(0, Number(tenant?.water_charge_amount ?? 0));
  let slots = [
    { key: 'rent', label: 'Rent', amount: roundMoney(rent) },
    { key: 'garbage', label: 'Garbage fee', amount: roundMoney(garbage) },
    { key: 'water', label: 'Water charges', amount: roundMoney(water) },
  ].filter((s) => s.amount > 0.005);

  if (Array.isArray(options.slots) && options.slots.length) {
    slots = options.slots
      .map((s) => ({ key: String(s.key || 'charge'), label: String(s.label || 'Charge'), amount: roundMoney(s.amount) }))
      .filter((s) => s.amount > 0.005);
  } else if (options.obligation != null) {
    // Legacy callers pass only a rent amount plus a total obligation. Keep the
    // exact total authoritative while still separating rent from other charges.
    const total = Math.max(0, Number(options.obligation || 0));
    const known = roundMoney(slots.reduce((s, x) => s + x.amount, 0));
    const extra = roundMoney(total - known);
    if (extra > 0.005) slots.push({ key: 'charges', label: 'Charges', amount: extra });
    else if (extra < -0.005) {
      const shrink = Math.min(known, -extra);
      let left = shrink;
      slots = slots.map((s) => {
        const take = Math.min(s.amount, left);
        left = roundMoney(left - take);
        return { ...s, amount: roundMoney(s.amount - take) };
      }).filter((s) => s.amount > 0.005);
    }
  }
  return slots;
}

const MONTH_NAMES_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

function monthLabel(mk) {
  const [y, m] = String(mk).slice(0, 7).split('-').map(Number);
  return `${MONTH_NAMES_FULL[(m || 1) - 1]} ${y}`;
}

function coverageDate(mk, day) {
  return `${String(mk).slice(0, 7)}-${String(day).padStart(2, '0')}`;
}

function coveredDaysFor(slotTotal, amount, days) {
  if (!(slotTotal > 0) || !(amount > 0)) return 0;
  return Math.min(days, Math.max(2, Math.ceil((amount / slotTotal) * days)));
}

// Fill the month's rent slot, then its garbage slot, then water. Only money
// left after EVERY slot is filled moves to the next month.
function allocateChargeSlots(available, slots) {
  let left = roundMoney(Math.max(0, available));
  const details = [];
  let allocated = 0;
  let fullyFunded = slots.length > 0;
  for (const slot of slots) {
    const take = roundMoney(Math.min(left, slot.amount));
    left = roundMoney(left - take);
    allocated = roundMoney(allocated + take);
    if (take + 0.005 < slot.amount) fullyFunded = false;
    details.push({ key: slot.key, label: slot.label, due: slot.amount, allocated: take, full: take + 0.005 >= slot.amount });
  }
  return { allocated, remaining: left, details, full: fullyFunded };
}

function advanceCoverageEndDate(until) {
  if (!until) return '';
  const prefix = String(until).slice(0, 7);
  const day = Number(String(until).slice(8, 10)) || 1;
  return `${prefix}-${String(day <= 1 ? daysInMonthKey(prefix) : day).padStart(2, '0')}`;
}

function furthestAdvanceUntil(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return advanceCoverageEndDate(a) >= advanceCoverageEndDate(b) ? a : b;
}

function coverageEntryForMonth(monthKey, slots, available, forceFull = false, forcedPartialDay = null) {
  const days = daysInMonthKey(monthKey);
  const slotTotal = roundMoney(slots.reduce((s, x) => s + x.amount, 0));
  const result = allocateChargeSlots(available, slots);
  const full = forceFull || result.full;
  const coveredDays = full
    ? days
    : (forcedPartialDay != null
      ? Math.min(days, Math.max(2, Number(forcedPartialDay) || 2))
      : coveredDaysFor(slotTotal, result.allocated, days));
  const paidUpTo = coverageDate(monthKey, full ? days : coveredDays);
  const parts = result.details
    .filter((d) => d.allocated > 0.005)
    .map((d) => `${d.label} KES ${formatMoneyPlain(d.allocated)}`);
  return {
    month: monthLabel(monthKey),
    month_key: String(monthKey).slice(0, 7),
    amount: roundMoney(result.allocated),
    status: full ? 'FULL' : 'PARTIAL',
    coverage_status: full ? 'FULLY PAID' : 'PARTIAL',
    days: coveredDays,
    days_in_month: days,
    paid_up_to: paidUpTo,
    slots: result.details,
    breakdown: parts.join(' + '),
    display: full
      ? `${monthLabel(monthKey)} — FULLY PAID — KES ${formatMoneyPlain(result.allocated)} (${parts.join(' + ')}) — paid up to ${formatMoneyDate(paidUpTo)}`
      : `${monthLabel(monthKey)} — PARTIAL — KES ${formatMoneyPlain(result.allocated)} (${parts.join(' + ')}) — ${coveredDays}/${days} days, paid up to ${formatMoneyDate(paidUpTo)}`,
    full,
  };
}

function formatMoneyPlain(n) {
  return Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 });
}

function formatMoneyDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso || '');
  return `${Number(m[3])} ${MONTH_NAMES_FULL[Number(m[2]) - 1]} ${m[1]}`;
}

/**
 * Consume an advance pool into exact monthly coverage, filling the rent slot
 * and every configured charge slot in each month before carrying surplus on.
 * A whole month uses the day-01 marker; a genuine leftover covers exact days
 * of the next month and is clearly PARTIAL.
 */
function buildAdvanceCoveragePlan(totalAdvance, tenant, startMonthKey, selectedMonths = null, options = {}) {
  const slots = monthlyChargeSlots(tenant, options);
  const slotTotal = roundMoney(slots.reduce((s, x) => s + x.amount, 0));
  let remaining = roundMoney(Math.max(0, Number(totalAdvance || 0)));
  if (!(slotTotal > 0) || !(remaining > 0)) {
    return { until: null, balance: remaining, plan: [], allocation: [], fullMonths: 0, allocated_amount: 0, consumed: 0 };
  }

  let cursor = String(startMonthKey || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(cursor)) {
    return { until: null, balance: remaining, plan: [], allocation: [], fullMonths: 0, allocated_amount: 0, consumed: 0 };
  }
  let lastSelected = null;
  if (Array.isArray(selectedMonths) && selectedMonths.length) {
    const chosen = selectedMonths.map((m) => String(m).slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)).sort();
    // An explicit operator resolution names the months it intends to fund.
    // It is authoritative even when a later marker was written by that same
    // resolution, so replaying the plan never rewinds or double-counts it.
    if (chosen.length) {
      cursor = chosen[0];
      lastSelected = chosen[chosen.length - 1];
    }
  }

  const plan = [];
  let until = null;
  let fullMonths = 0;
  let consumed = 0;
  let guard = 0;
  while (remaining + 0.005 >= slotTotal && (!lastSelected || cursor <= lastSelected) && guard++ < 240) {
    const entry = coverageEntryForMonth(cursor, slots, remaining);
    if (!entry.full) break;
    plan.push(entry);
    until = coverageDate(cursor, 1);
    remaining = roundMoney(remaining - entry.amount);
    consumed = roundMoney(consumed + entry.amount);
    cursor = nextMonthKey(cursor);
    fullMonths++;
  }

  if (remaining > 0.005 && (!lastSelected || cursor <= lastSelected)) {
    const entry = coverageEntryForMonth(cursor, slots, remaining);
    plan.push(entry);
    if (options.consumePartial) {
      // An explicit operator resolution consumes the PARTIAL credit into the
      // selected month and records its exact paid-up-to date.
      until = coverageDate(cursor, entry.days);
      remaining = roundMoney(remaining - entry.amount);
      consumed = roundMoney(consumed + entry.amount);
    } else if (fullMonths === 0) {
      // A first-ever partial pool owns its own day marker.
      until = coverageDate(cursor, entry.days);
    }
    // Otherwise the stored marker keeps the last FULL month (day 01) and the
    // genuine remainder stays in advance_rent_balance as a separate PARTIAL
    // period. `until` is deliberately not overwritten here.
  }

  return {
    until,
    balance: roundMoney(remaining),
    plan,
    allocation: plan.map((e) => ({ month: e.month, amount: e.amount, ...e })),
    fullMonths,
    allocated_amount: roundMoney(plan.reduce((s, e) => s + e.amount, 0)),
    consumed: roundMoney(consumed),
    monthly_obligation: slotTotal,
    obligation_breakdown: Object.fromEntries(slots.map((s) => [s.key, s.amount])),
  };
}

function computeAdvanceCoverage(totalAdvance, rentAmount, startMonthKey, monthlyObligationOverride = null, chargeSlots = null) {
  const syntheticTenant = {
    rent_amount: rentAmount,
    garbage_fee_amount: 0,
    garbage_fee_frequency: 'monthly',
    water_charge_amount: 0,
  };
  const options = chargeSlots ? { slots: chargeSlots } : (monthlyObligationOverride != null ? { obligation: monthlyObligationOverride } : {});
  return buildAdvanceCoveragePlan(totalAdvance, syntheticTenant, startMonthKey, null, options);
}

// Display the stored marker as an auditable list of separately funded slots.
// This is the single source used by dashboards, invoices, statements, payment
// history and PDF receipts — no surface recomputes rent-only coverage.
function reconstructAdvanceCoverage(tenant) {
  const marker = tenant?.advance_rent_until;
  if (!marker) return null;
  const prefix = String(marker).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(prefix)) return null;
  const day = Number(String(marker).slice(8, 10)) || 1;
  const slots = monthlyChargeSlots(tenant);
  const slotTotal = roundMoney(slots.reduce((s, x) => s + x.amount, 0));
  if (!(slotTotal > 0)) return null;
  const cycle = tenant.rent_due_date
    ? String(tenant.rent_due_date).slice(0, 7)
    : new Date().toISOString().slice(0, 7);
  const fullEnd = day <= 1 ? prefix : previousMonthKey(prefix);
  let cursor = cycle <= fullEnd ? cycle : fullEnd;
  const plan = [];
  let guard = 0;
  while (cursor <= fullEnd && guard++ < 240) {
    plan.push(coverageEntryForMonth(cursor, slots, slotTotal, true));
    cursor = nextMonthKey(cursor);
  }
  const balance = Math.max(0, Number(tenant.advance_rent_balance || 0));
  if (day > 1 && balance > 0.005) {
    // The stored marker is authoritative for exact partial days. Never
    // recompute it from slot ratios, which would let a rent-only legacy marker
    // disagree with Rent Paid Up To on the dashboard.
    plan.push(coverageEntryForMonth(prefix, slots, balance, false, day));
  } else if (day <= 1 && balance > 0.005) {
    // Legacy full-month marker + genuine remainder: the marker names the last
    // FULL month; the unused pool is a separate PARTIAL period in the next
    // month. It is never presented as another fully paid month.
    plan.push(coverageEntryForMonth(nextMonthKey(prefix), slots, balance));
  }
  return {
    allocated_amount: roundMoney(plan.reduce((s, e) => s + e.amount, 0)),
    monthly_obligation: slotTotal,
    obligation_breakdown: Object.fromEntries(slots.map((s) => [s.key, s.amount])),
    full_months: plan.filter((e) => e.full).length,
    partial_month: plan.find((e) => !e.full)?.month_key || null,
    paid_up_to: plan.length ? plan[plan.length - 1].paid_up_to : null,
    status: plan.some((e) => !e.full) ? 'PARTIAL' : (plan.length ? 'FULL' : null),
    months: plan,
  };
}

// First month not already covered by the stored marker. Used so a new genuine
// overpayment extends coverage instead of rewinding or double-counting it.
function nextAdvanceStart(tenant, billingPeriod) {
  const cycle = /^\d{4}-\d{2}$/.test(String(billingPeriod || ''))
    ? String(billingPeriod)
    : (tenant?.rent_due_date ? String(tenant.rent_due_date).slice(0, 7) : new Date().toISOString().slice(0, 7));
  const candidate = `${nextMonthKey(cycle)}-01`;
  const marker = tenant?.advance_rent_until;
  if (!marker) return candidate;
  const prefix = String(marker).slice(0, 7);
  const day = Number(String(marker).slice(8, 10)) || 1;
  const markerStart = day <= 1 ? `${nextMonthKey(prefix)}-01` : `${prefix}-01`;
  return markerStart > candidate ? markerStart : candidate;
}

// Amount of the advance pool that genuinely applies to a given billing period.
// A future/full-month marker means the rent was already consumed at approval —
// only the partial remainder in the marker month is a current-period credit.
function advanceAppliedForPeriod(tenant, period) {
  const balance = Number(tenant?.advance_rent_balance || 0);
  const monthlyObligation = monthlyBillingObligation(tenant);
  const marker = tenant?.advance_rent_until;
  if (!marker) return 0;
  const prefix = String(marker).slice(0, 7);
  const day = Number(String(marker).slice(8, 10)) || 1;
  if (day <= 1) {
    if (period === prefix) return monthlyObligation;
    // A day-01 marker after a full month leaves the remainder in advance
    // balance; it applies to the NEXT month only, not every later month.
    if (period === nextMonthKey(prefix)) return balance;
    return 0;
  }
  // A day >01 marker means the marker month is PARTLY covered, so the month
  // BEFORE it was closed in full. Statements/invoices must credit that full
  // month or they contradict the rollover and "rent paid up to" display.
  if (period === previousMonthKey(prefix)) return monthlyObligation;
  return period === prefix ? balance : 0;
}

function rentDueDateForMonthKey(mk, tenant) {
  const configuredDay = Number(String(tenant?.rent_due_date || '').slice(8, 10)) || 5;
  const day = Math.min(configuredDay, daysInMonthKey(mk));
  return `${String(mk).slice(0, 7)}-${String(day).padStart(2, '0')}`;
}

// Authoritative "Rent Paid Up To". Uses the same tenants, payment snapshots,
// advance marker and configured monthly obligation as the reconciliation
// engine — no separate ledger, no 30-day arithmetic, no partial-period
// promotion. A month counts only when its FULL obligation was settled.
function computeRentPaidUpTo(tenant, payments = []) {
  if (!tenant) return null;
  const cycle = tenant.rent_due_date
    ? String(tenant.rent_due_date).slice(0, 7)
    : new Date().toISOString().slice(0, 7);
  const rent = Math.max(0, Number(tenant.rent_amount || 0));
  const garbageOneTime = String(tenant.garbage_fee_frequency || 'monthly') === 'one_time';
  const garbage = garbageOneTime ? 0 : Math.max(0, Number(tenant.garbage_fee_amount || 0));
  const water = Math.max(0, Number(tenant.water_charge_amount || 0));
  const obligation = monthlyBillingObligation(tenant);
  const waterPaid = Math.min(water, Math.max(0, Number(tenant.water_charge_paid || 0)));
  const currentCash = roundMoney(authoritativeCycleCash(tenant) + waterPaid);
  const credit = Math.max(0, Number(tenant.credit_balance || 0));
  const arrears = Math.max(0, Number(tenant.arrears || 0));
  const currentFull = obligation > 0 && arrears <= 0.005 && currentCash + credit + 0.005 >= obligation;

  const marker = tenant.advance_rent_until;
  const advanceBalance = Math.max(0, Number(tenant.advance_rent_balance || 0));
  let advanceFullMonth = null;
  let advancePartialMonth = null;
  if (marker) {
    const prefix = String(marker).slice(0, 7);
    const day = Number(String(marker).slice(8, 10)) || 1;
    if (day <= 1) {
      advanceFullMonth = prefix;
    } else {
      advanceFullMonth = previousMonthKey(prefix);
      // A day >01 marker with NO balance means the partial days were already
      // consumed. It is a FULL prior month, never a phantom current partial.
      if (advanceBalance > 0.005) advancePartialMonth = prefix;
    }
  }

  // Past cycles come from approved receipt allocations (the same snapshots
  // rollover uses). Deposits, agreement fees and internal utilizations never
  // settle a rent-cycle obligation.
  const byMonth = {};
  for (const p of payments) {
    if (!p || p.status && p.status !== 'Approved') continue;
    if (p.internal_utilization || p.payment_type === 'deposit') continue;
    const m = billingMonthOfPayment(p);
    if (!/^\d{4}-\d{2}$/.test(String(m || ''))) continue;
    const bd = allocationOf(p);
    const rentPart = Math.max(0, rentDirectedAmount(p));
    const garbagePart = bd ? Math.max(0, Number(bd.garbageFeeSettled || 0)) : 0;
    const waterPart = bd ? Math.max(0, Number(bd.waterSettled || 0)) : 0;
    if (!byMonth[m]) byMonth[m] = 0;
    byMonth[m] = roundMoney(byMonth[m] + rentPart + garbagePart + waterPart);
  }

  const paymentMonths = Object.keys(byMonth).filter((m) => m <= cycle).sort();
  let start = paymentMonths.length ? paymentMonths[0] : cycle;
  if (advanceFullMonth && advanceFullMonth < start) start = advanceFullMonth;
  const end = [cycle, advanceFullMonth].filter(Boolean).sort().pop();
  let candidate = null;
  let cursor = start;
  let guard = 0;
  while (cursor <= end && guard++ < 240) {
    let full = false;
    if (cursor === cycle) {
      full = currentFull;
    } else {
      full = (byMonth[cursor] || 0) + 0.005 >= obligation;
      // A future advance marker means every month from the current cycle up
      // to that marker was closed in full — but only if the live cycle is
      // itself settled. Never jump over an unpaid current month.
      if (cursor > cycle && currentFull && advanceFullMonth && cursor <= advanceFullMonth) full = true;
    }
    if (!full && advanceFullMonth && cursor === advanceFullMonth && (cursor <= cycle || currentFull)) full = true;
    // Chronological rule: the first unsettled month stops the chain, but an
    // earlier fully settled month remains the last "rent paid up to" period.
    if (!full) break;
    candidate = cursor;
    cursor = nextMonthKey(cursor);
  }

  const paidUpToMonth = candidate;
  const nextMonth = paidUpToMonth ? nextMonthKey(paidUpToMonth) : cycle;
  return {
    paid_up_to: paidUpToMonth ? lastDayOfMonthKey(paidUpToMonth) : null,
    paid_up_to_month: paidUpToMonth,
    next_rent_due: rentDueDateForMonthKey(nextMonth, tenant),
    monthly_obligation: obligation,
    obligation_breakdown: { rent, garbage, water },
    current_cycle: cycle,
    current_cycle_fully_settled: currentFull,
    advance_fully_covered_month: advanceFullMonth,
    advance_partial_month: currentFull ? advancePartialMonth : null,
    advance_partial_days: currentFull && advancePartialMonth
      ? Number(String(marker).slice(8, 10)) || null
      : null,
    advance_partial_paid_up_to: currentFull && advancePartialMonth
      ? String(marker).slice(0, 10)
      : null,
    advance_coverage_status: currentFull
      ? (advancePartialMonth ? 'PARTIAL' : (advanceFullMonth ? 'FULL' : null))
      : null,
    advance_coverage: currentFull ? reconstructAdvanceCoverage(tenant) : null,
    advance_balance: Math.max(0, Number(tenant.advance_rent_balance || 0)),
    credit_balance: credit,
  };
}

async function getRentPaidUpTo(tenantCode) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const paymentsRes = await query(
    `SELECT p.*, p.payment_date::text AS payment_date
       FROM payments p
      WHERE (p.allocation_tenant_code = $1 OR (p.allocation_tenant_code IS NULL AND p.tenant_code = $1 AND p.tenancy_id IS NULL))
        AND p.status = 'Approved'
      ORDER BY p.payment_date ASC, p.id ASC`,
    [tenantCode]
  );
  return computeRentPaidUpTo(tenant, paymentsRes.rows);
}

function validatePaymentSync(tenant, expected, allocation) {
  const mismatches = [];
  if (!tenant) {
    return { valid: false, mismatches: ['tenant row missing after approval'] };
  }
  if (expected.deposit_paid !== undefined && !approxEqual(tenant.deposit_paid, expected.deposit_paid)) {
    mismatches.push(`deposit_paid ${Number(tenant.deposit_paid)} != ${expected.deposit_paid}`);
  }
  if (expected.garbage_fee_paid !== undefined && !approxEqual(tenant.garbage_fee_paid, expected.garbage_fee_paid)) {
    mismatches.push(`garbage_fee_paid ${Number(tenant.garbage_fee_paid)} != ${expected.garbage_fee_paid}`);
  }
  if (expected.water_charge_paid !== undefined && !approxEqual(tenant.water_charge_paid, expected.water_charge_paid)) {
    mismatches.push(`water_charge_paid ${Number(tenant.water_charge_paid)} != ${expected.water_charge_paid}`);
  }
  if (expected.arrears !== undefined && !approxEqual(tenant.arrears, expected.arrears)) {
    mismatches.push(`arrears ${Number(tenant.arrears)} != ${expected.arrears}`);
  }
  if (expected.rent_paid_this_month !== undefined && !approxEqual(tenant.rent_paid_this_month, expected.rent_paid_this_month)) {
    mismatches.push(`rent_paid_this_month ${Number(tenant.rent_paid_this_month)} != ${expected.rent_paid_this_month}`);
  }
  return { valid: mismatches.length === 0, mismatches };
}

/**
 * One-time historical payment recovery (Phase 1): recomputes every tenant's
 * derived balances from its approved payment history (recalculateAll) and
 * marks all approved payments as 'synced'. Returns counts so the UI can
 * display "Historical payment synchronization completed successfully."
 */
async function syncHistoricalPayments() {
  const countRes = await query(`SELECT COUNT(*)::int AS c FROM payments WHERE status = 'Approved'`);
  const totalApproved = countRes.rows[0]?.c || 0;

  const tenantRes = await query(
    `SELECT t.tenant_code, t.name, COALESCE(p.cnt, 0)::int AS approved_count
     FROM tenants t
     LEFT JOIN (SELECT tenant_code, COUNT(*)::int AS cnt FROM payments WHERE status = 'Approved' GROUP BY tenant_code) p
       ON p.tenant_code = t.tenant_code
     WHERE t.status != 'Vacant'
     ORDER BY t.name`
  );
  const tenants = tenantRes.rows;
  let syncedPayments = 0;
  let tenantsRepaired = 0;
  const failed = [];

  // Batch-mark all existing approved payments as synced (fast single UPDATE
  // for the common case where balances are already correct).
  const batchRes = await query(
    `UPDATE payments SET sync_status = 'synced', synced_at = COALESCE(synced_at, NOW())
     WHERE status = 'Approved' AND sync_status IS DISTINCT FROM 'synced'`
  );
  syncedPayments = batchRes.rowCount || 0;

  // Re-run recalculateAll only for tenants that have approved payments,
  // then reconcile so status/arrears/advance-covered positions (which the
  // replay deliberately cannot reconstruct) are re-derived too.
  for (const t of tenants) {
    if (!t.tenant_code || t.approved_count === 0) continue;
    try {
      await recalculateAll(t.tenant_code);
      try {
        await reconcileTenant(t.tenant_code);
      } catch (recErr) {
        failed.push({ tenant_code: t.tenant_code, tenant_name: t.name || null, error: 'reconcile: ' + recErr.message });
      }
      tenantsRepaired++;
    } catch (err) {
      failed.push({ tenant_code: t.tenant_code, tenant_name: t.name || null, error: err.message });
    }
  }

  return { totalApproved, syncedPayments, tenantsRepaired, failed };
}

// ===========================================================================
// CENTRAL PAYMENT & BILLING RECONCILIATION ENGINE
// Single source of truth for every tenant's financial position.
// Called after every payment approval, deletion, reversal, and rollover.
// ===========================================================================

function monthKey(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function nextMonthKey(mk) {
  const [y, m] = mk.split('-').map(Number);
  const d = new Date(y, m, 1); // m is 1-indexed → next month
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function isAdvanceCoveringMonth(tenant, month) {
  if (!tenant.advance_rent_until) return false;
  const advPrefix = String(tenant.advance_rent_until).slice(0, 7);
  const advDay = Number(String(tenant.advance_rent_until).slice(8, 10)) || 1;
  return month < advPrefix || (month === advPrefix && advDay <= 1);
}

function iterMonths(from, to) {
  const months = [];
  let cur = from;
  while (cur <= to) {
    months.push(cur);
    cur = nextMonthKey(cur);
  }
  return months;
}

/**
 * Reconcile a single tenant's financial position.
 * Computes the TRUE outstanding balance from charges vs. payments/advances
 * across all billing periods, then updates tenant fields + status.
 * Returns the reconciled position.
 */
async function reconcileTenant(tenantCode) {
  const tenant = await getTenant(tenantCode);
  if (!tenant || tenant.status === 'Vacant') return null;

  const rentAmount = Number(tenant.rent_amount || 0);
  const depositAmount = Number(tenant.deposit_amount || 0);
  const depositPaid = Number(tenant.deposit_paid || 0);
  const garbageFeeAmount = Number(tenant.garbage_fee_amount || 0);
  const waterChargeAmount = Number(tenant.water_charge_amount || 0);
  const moveIn = tenant.move_in_date ? monthKey(tenant.move_in_date) : null;

  // All approved payments for this tenant
  const payRes = await query(
    `SELECT id, amount, payment_date::text AS payment_date, payment_type, billing_period,
            overpayment_amount, mpesa_reference, receipt_number, allocation_breakdown
     FROM payments WHERE tenant_code = $1 AND status = 'Approved' AND tenancy_id IS NULL ORDER BY payment_date ASC, id ASC`,
    [tenantCode]
  );
  const allPayments = payRes.rows;

  // Billing periods: the tenant's CURRENT RENT CYCLE (month of rent_due_date)
  // plus the following cycle. Billing always follows rent_due_date — the same
  // convention approvePayment (billing_period), recalculateAll (cycleMonth) and
  // rollover use — so payment snapshots land in the same period here. Using the
  // calendar month instead clobbered rent_paid_this_month for paid-up tenants
  // whose cycle had already rolled forward (payments looked "forgotten").
  // Past cycles are settled by rollover — their arrears are carried forward.
  const calendarMonth = new Date().toISOString().slice(0, 7);
  const currentMonth = tenant.rent_due_date
    ? String(tenant.rent_due_date).slice(0, 7)
    : calendarMonth;
  const nextMonth = nextMonthKey(currentMonth);
  const billingPeriods = [currentMonth, nextMonth];

  // Build a map of payments by their effective billing_period.
  // For payments without billing_period, infer from payment_date + payment_type.
  // For advance_rent, always assign to the next month after payment_date.
  const paymentsByPeriod = {};
  for (const p of allPayments) {
    let bp = p.billing_period;
    if (!bp) {
      if (p.payment_type === 'advance_rent') {
        bp = nextMonthKey(monthKey(p.payment_date));
      } else {
        bp = monthKey(p.payment_date);
      }
    }
    if (!paymentsByPeriod[bp]) paymentsByPeriod[bp] = [];
    paymentsByPeriod[bp].push(p);
  }

  // Advance/credit pools are owned by the approval, rollover and resolution
  // flows (they spend them when months actually close). Reconciliation only
  // projects with a working copy — it must persist the pools UNCHANGED,
  // otherwise a mere status recompute would evaporate real advance money
  // (and destroy the until-marker rollover relies on).
  let runningAdvance = Number(tenant.advance_rent_balance || 0);

  // Auto-seed REMOVED: it re-seeded `opening_advance_rent` into advance_rent_balance
  // whenever the balance hit 0 with no payments, so a CONSUMED advance re-appeared
  // after rollover (EX304's 400) and could not be cleared. Opening advance is now
  // seeded only at creation/activation, and Advanced Rent is freely editable (Issue 1)
  // so administrators seed/correct it directly. This keeps consumed credits consumed.
  const openingAdvance = Number(tenant.opening_advance_rent || 0);
  void openingAdvance;

  // Existing arrears from past rollovers — may be stale if advance payments
  // were not properly allocated. We'll recompute them below.
  let existingArrears = Number(tenant.arrears || 0);
  let currentMonthPaid = 0;
  let currentMonthDue = 0;

  const periodResults = [];

  // Pre-fetch deposit applications for all billing periods
  const daRes = await query(
    `SELECT billing_period, COALESCE(SUM(amount_applied), 0) AS total
     FROM deposit_applications WHERE tenant_code = $1 AND status = 'Active' AND tenancy_id IS NULL
     GROUP BY billing_period`,
    [tenantCode]
  );
  const depositByPeriod = {};
  for (const r of daRes.rows) depositByPeriod[r.billing_period] = Number(r.total || 0);

  // Pre-fetch rent losses for all billing periods
  const lossRes = await query(
    `SELECT billing_period, COALESCE(SUM(rent_loss_amount), 0) AS total
     FROM deposit_applications WHERE tenant_code = $1 AND status = 'Active' AND rent_loss_amount > 0 AND tenancy_id IS NULL
     GROUP BY billing_period`,
    [tenantCode]
  );
  const lossByPeriod = {};
  for (const r of lossRes.rows) lossByPeriod[r.billing_period] = Number(r.total || 0);

  for (const bp of billingPeriods) {
    // Total charges for this billing period: rent + garbage shortfall + water shortfall
    const garbageShortfall = Math.max(0, garbageFeeAmount - Number(tenant.garbage_fee_paid || 0));
    const waterShortfall = Math.max(0, waterChargeAmount - Number(tenant.water_charge_paid || 0));
    let charges = rentAmount + (bp === currentMonth ? garbageShortfall + waterShortfall : 0);

    // Check if this billing period is fully covered by advance_rent_until.
    // If the advance covers this entire month, the rent portion is already
    // settled by the opening advance — only garbage/water remain as charges.
    let advanceCoversRent = false;
    if (tenant.advance_rent_until && rentAmount > 0) {
      const advPrefix = String(tenant.advance_rent_until).slice(0, 7);
      const advDay = Number(String(tenant.advance_rent_until).slice(8, 10)) || 1;
      const isFullyCovered = bp < advPrefix || (bp === advPrefix && advDay <= 1);
      if (isFullyCovered) {
        advanceCoversRent = true;
        charges = (bp === currentMonth ? garbageShortfall + waterShortfall : 0);
      }
    }

    // Advance from previous period (partial remainder carried forward).
    // When advanceCoversRent is true, rent is already excluded from charges,
    // so don't consume runningAdvance — it's the partial remainder for future months.
    const advanceApplied = advanceCoversRent ? 0 : Math.min(runningAdvance, charges);
    const afterAdvance = charges - advanceApplied;

    // Payments allocated to this billing period — rent-directed portions only.
    // Counting full payment amounts here overstates rent-paid whenever one
    // payment also settled arrears/penalties/deposit (the uncounted shortfall
    // would then vanish instead of persisting as debt).
    const periodPayments = (paymentsByPeriod[bp] || []);
    let paymentsApplied = 0;
    for (const p of periodPayments) {
      paymentsApplied += rentDirectedAmount(p);
    }

    // Deposit applied to this billing period
    const depositApplied = depositByPeriod[bp] || 0;

    // Rent loss written off for this billing period
    const rentLoss = lossByPeriod[bp] || 0;

    const totalApplied = advanceApplied + paymentsApplied + depositApplied;
    const outstanding = Math.max(0, afterAdvance - paymentsApplied - depositApplied - rentLoss);

    let status = 'Unpaid';
    if (advanceCoversRent && outstanding === 0) {
      // Rent fully covered by opening advance; any remaining charges (garbage/water) paid
      status = 'Paid — Advance Applied';
    } else if (charges === 0 && !advanceCoversRent) {
      status = 'Active';
    } else if (outstanding === 0 && totalApplied + rentLoss >= charges) {
      status = depositApplied > 0 && paymentsApplied === 0 ? 'Paid — Deposit Applied'
        : depositApplied > 0 ? 'Paid — Deposit Applied'
        : 'Paid';
    } else if (totalApplied > 0) {
      status = 'Partially Paid';
    }

    // Excess from this period becomes advance for the next.
    // When advanceCoversRent, runningAdvance (partial remainder) is preserved.
    const excess = advanceCoversRent ? runningAdvance : Math.max(0, totalApplied - charges);
    runningAdvance = excess;

    periodResults.push({
      billing_period: bp,
      charges,
      advance_applied: advanceApplied,
      payments_applied: paymentsApplied,
      deposit_applied: depositApplied,
      rent_loss: rentLoss,
      outstanding,
      status,
      excess,
      advance_covers_rent: advanceCoversRent,
    });

    if (bp === currentMonth) {
      // When advance covers rent, rent_paid_this_month should reflect the full
      // rent amount (the advance satisfied the obligation). Otherwise, it's the
      // sum of payments + advance + deposit applied to this period.
      currentMonthPaid = advanceCoversRent ? rentAmount : totalApplied;
      currentMonthDue = charges;
    }
  }

  // Current month status from the period results
  const currentPeriod = periodResults.find(r => r.billing_period === currentMonth);
  const currentStatus = currentPeriod ? currentPeriod.status : 'Active';
  const currentOutstanding = currentPeriod ? currentPeriod.outstanding : 0;

  // Correct stale arrears: if the current month is fully covered by
  // advance + payments, any existing arrears that were created by a
  // previous rollover (before the advance was recognized) should be cleared.
  // This handles the MD10 case: July payment was advance for August, rollover
  // created arrears thinking July was unpaid, but August is actually PAID.
  // Manual arrears (rent_due_manually_set) are operator truth — rollover
  // preserves them, so this heuristic must never wipe them either.
  const isCurrentPaid = currentStatus.startsWith('Paid');
  if (isCurrentPaid && existingArrears > 0 && !tenant.arrears_manually_set) {
    // Check if the arrears correspond to a period that is now covered
    // by advance payments. If the payment for the arrears period was
    // actually an advance for the current month, the arrears are stale.
    const arrearsPayments = allPayments.filter(p => {
      const pMonth = monthKey(p.payment_date);
      return pMonth < calendarMonth && Number(p.amount || 0) > 0;
    });
    const arrearsPaid = arrearsPayments.reduce((s, p) => s + Number(p.amount || 0), 0);
    if (arrearsPaid >= existingArrears) {
      existingArrears = 0; // Arrears were covered by payments
    }
  }

  // Overall tenant status — uses corrected arrears + current month status
  let tenantStatus = 'Active';
  if (existingArrears > 0) {
    tenantStatus = 'Overdue';
  } else if (isCurrentPaid) {
    tenantStatus = 'Paid';
  } else if (currentStatus === 'Partially Paid') {
    tenantStatus = 'Partially Paid';
  } else if (currentStatus === 'Unpaid' && currentMonthDue > 0) {
    // Check if current month is past due (rent_due_date < today)
    const dueDate = tenant.rent_due_date ? new Date(tenant.rent_due_date) : null;
    if (dueDate && dueDate < new Date()) {
      tenantStatus = 'Overdue';
    }
  }

  // Garbage/water/deposit shortfalls
  const garbagePaid = Number(tenant.garbage_fee_paid || 0);
  const waterPaid = Number(tenant.water_charge_paid || 0);

  // Update tenant with reconciled values. Advance/credit pools persist
  // UNCHANGED here (see above) — only status, arrears and the current
  // month's rent-paid display are recomputed.
  await updateTenant(tenantCode, {
    arrears: Math.max(0, existingArrears),
    rent_paid_this_month: Math.min(currentMonthPaid, rentAmount),
    status: tenantStatus,
  });

  return {
    tenant_code: tenantCode,
    status: tenantStatus,
    arrears: Math.max(0, existingArrears),
    rent_paid_this_month: Math.min(currentMonthPaid, rentAmount),
    current_month_outstanding: currentOutstanding,
    advance_balance: Number(tenant.advance_rent_balance || 0),
    periods: periodResults,
  };
}

/**
 * Reconcile all active tenants. Called during historical recovery and rollover.
 */
async function reconcileAllTenants() {
  const tenants = await query(
    `SELECT tenant_code FROM tenants WHERE status != 'Vacant' ORDER BY tenant_code`
  );
  let reconciled = 0;
  const errors = [];
  for (const t of tenants.rows) {
    try {
      await reconcileTenant(t.tenant_code);
      reconciled++;
    } catch (err) {
      errors.push({ tenant_code: t.tenant_code, error: err.message });
    }
  }
  return { reconciled, total: tenants.rows.length, errors };
}

// ===========================================================================
// DEPOSIT-TO-RENT AUTHORIZATION & RENT LOSS MANAGEMENT
// ===========================================================================

/**
 * Preview what would happen if deposit is applied to a billing period.
 * Returns data for the authorization confirmation dialog.
 */
async function getDepositApplicationPreview(tenantCode, billingPeriod) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;

  const depositAmount = Number(tenant.deposit_amount || 0);
  const depositPaid = Number(tenant.deposit_paid || 0);
  const availableDeposit = Math.max(0, depositPaid);

  // Get approved payments for this billing period
  const payRes = await query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM payments
     WHERE tenant_code = $1 AND status = 'Approved' AND billing_period = $2 AND tenancy_id IS NULL`,
    [tenantCode, billingPeriod]
  );
  const paymentsApplied = Number(payRes.rows[0]?.total || 0);

  // Get existing deposit applications for this billing period
  const daRes = await query(
    `SELECT COALESCE(SUM(amount_applied), 0) AS total FROM deposit_applications
     WHERE tenant_code = $1 AND billing_period = $2 AND status = 'Active' AND tenancy_id IS NULL`,
    [tenantCode, billingPeriod]
  );
  const depositAlreadyApplied = Number(daRes.rows[0]?.total || 0);

  const rentAmount = Number(tenant.rent_amount || 0);
  const outstanding = Math.max(0, rentAmount - paymentsApplied - depositAlreadyApplied);
  const maxCanApply = Math.min(availableDeposit, outstanding);

  return {
    tenant_code: tenantCode,
    tenant_name: tenant.name,
    unit_code: tenantCode,
    property_name: tenant.property_name,
    billing_period: billingPeriod,
    rent_due: rentAmount,
    payments_applied: paymentsApplied,
    deposit_already_applied: depositAlreadyApplied,
    outstanding_rent: outstanding,
    deposit_amount: depositAmount,
    deposit_paid: depositPaid,
    available_deposit: availableDeposit,
    max_can_apply: maxCanApply,
  };
}

/**
 * Apply deposit to rent for a specific billing period.
 * Creates an audit trail and updates tenant deposit balance.
 * If writeOffAmount is provided, records the remainder as landlord loss.
 */
async function applyDepositToRent(tenantCode, amount, billingPeriod, authorizedBy, reason, writeOffAmount = 0) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) throw new Error('Tenant not found');

  const depositPaid = Number(tenant.deposit_paid || 0);
  const numAmount = Number(amount);
  const numWriteOff = Number(writeOffAmount || 0);

  if (numAmount <= 0) throw new Error('Amount must be positive');
  if (numAmount > depositPaid) throw new Error('Amount exceeds available deposit');

  const rentAmount = Number(tenant.rent_amount || 0);

  // Create the deposit application record
  const res = await query(
    `INSERT INTO deposit_applications (
       tenant_code, tenant_name, unit_code, property_name, house_paybill_number,
       original_deposit, deposit_paid_before, amount_applied, billing_period,
       rent_due, remaining_rent_after, rent_loss_amount, rent_loss_reason,
       deposit_remaining, authorized_by, reason, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'Active')
     RETURNING *`,
    [
      tenantCode, tenant.name, tenantCode, tenant.property_name, tenant.house_id,
      Number(tenant.deposit_amount || 0), depositPaid, numAmount, billingPeriod,
      rentAmount, Math.max(0, rentAmount - numAmount), numWriteOff,
      numWriteOff > 0 ? (reason || 'Unrecoverable rent') : null,
      depositPaid - numAmount, authorizedBy, reason || null,
    ]
  );
  const application = res.rows[0];

  // Reduce tenant's deposit_paid
  await updateTenant(tenantCode, {
    deposit_paid: depositPaid - numAmount,
  });

  // Reconcile to update balances and status
  await reconcileTenant(tenantCode);

  // Log audit
  await logAudit({
    actor: authorizedBy,
    action: 'deposit_applied_to_rent',
    entityType: 'tenant',
    entityId: tenantCode,
    details: {
      amount_applied: numAmount,
      billing_period: billingPeriod,
      deposit_remaining: depositPaid - numAmount,
      rent_loss: numWriteOff,
      reason,
    },
  });

  return application;
}

/**
 * Record a rent loss (write-off) for unrecovered rent.
 */
async function recordRentLoss(tenantCode, amount, billingPeriod, authorizedBy, reason) {
  // Record as a deposit application with 0 amount_applied but rent_loss_amount set
  const tenant = await getTenant(tenantCode);
  if (!tenant) throw new Error('Tenant not found');

  const res = await query(
    `INSERT INTO deposit_applications (
       tenant_code, tenant_name, unit_code, property_name, house_paybill_number,
       original_deposit, deposit_paid_before, amount_applied, billing_period,
       rent_due, remaining_rent_after, rent_loss_amount, rent_loss_reason,
       deposit_remaining, authorized_by, reason, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10,$11,$12,$13,$14,$15,'Active')
     RETURNING *`,
    [
      tenantCode, tenant.name, tenantCode, tenant.property_name, tenant.house_id,
      Number(tenant.deposit_amount || 0), Number(tenant.deposit_paid || 0),
      billingPeriod, Number(tenant.rent_amount || 0),
      Math.max(0, Number(tenant.rent_amount || 0) - Number(amount)),
      Number(amount), reason || 'Unrecoverable rent',
      Number(tenant.deposit_paid || 0), authorizedBy, reason || 'Rent loss write-off',
    ]
  );

  // Reconcile
  await reconcileTenant(tenantCode);

  await logAudit({
    actor: authorizedBy,
    action: 'rent_loss_recorded',
    entityType: 'tenant',
    entityId: tenantCode,
    details: { amount: Number(amount), billing_period: billingPeriod, reason },
  });

  return res.rows[0];
}

async function getDepositApplications(tenantCode) {
  const res = await query(
    `SELECT * FROM deposit_applications
       WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL))
       ORDER BY created_at DESC`,
    [tenantCode]
  );
  return res.rows;
}

async function deletePayment(id, actor) {
  const target = await query('SELECT * FROM payments WHERE id = $1', [id]);
  const deleted = target.rows[0];
  if (!deleted) return { deleted: false };
  // Payments bound to a completed tenancy are permanent history.
  if (deleted.tenancy_id != null) {
    return {
      deleted: false,
      error: 'This payment belongs to a completed (archived) tenancy and is permanently preserved — it cannot be deleted.',
      code: 'TENANCY_SEALED',
    };
  }
  const auditBase = {
    payment_id: deleted.id,
    amount: Number(deleted.amount || 0),
    tenant_code: deleted.tenant_code,
    payment_type: deleted.payment_type,
    payment_date: deleted.payment_date,
    mpesa_reference: deleted.mpesa_reference,
    receipt_number: deleted.receipt_number,
    status_before: deleted.status,
  };

  // Approved payments carrying their approval allocation are reversed
  // surgically (exact deltas). Anything else falls back to the legacy path.
  if (deleted.status === 'Approved' && deleted.tenant_code && deleted.allocation_breakdown) {
    const out = await reversePaymentAllocation(deleted);
    try {
      await logAudit({
        actor: actor ?? null, action: 'payment_deleted', entityType: 'payment', entityId: String(deleted.id),
        details: { ...auditBase, reversed_allocations_only: true, warnings: out.warnings || [] },
      });
    } catch (_) {}
    return out;
  }

  if (deleted.status === 'Approved' && deleted.tenant_code) {
    // Rebuild BEFORE deleting: if the rebuild throws, the payment row and
    // all counters stay exactly as they were (nothing is lost halfway).
    const rec = await recalculateAll(deleted.tenant_code, deleted.id);
    await query('DELETE FROM payments WHERE id = $1', [id]);

    // Reconcile after deletion to update status across all modules
    try {
      await reconcileTenant(deleted.tenant_code);
    } catch (err) {
      console.error(`[Reconcile] Post-deletion reconciliation failed for ${deleted.tenant_code}:`, err.message);
    }
    try {
      await logAudit({
        actor: actor ?? null, action: 'payment_deleted', entityType: 'payment', entityId: String(deleted.id),
        details: { ...auditBase, fallback_rebuild: true, warnings: (rec && rec.warnings) || [] },
      });
    } catch (_) {}
    const warnings = [...((rec && rec.warnings) || [])];
    if (!deleted.allocation_breakdown) {
      warnings.push('Deleted payment predates allocation snapshots — counters rebuilt from survivors; verify B/F arrears and pools.');
    }
    return { deleted: true, reversed: false, fallback: !deleted.allocation_breakdown && deleted.status === 'Approved', warnings };
  }

  await query('DELETE FROM payments WHERE id = $1', [id]);
  try {
    await logAudit({
      actor: actor ?? null, action: 'payment_deleted', entityType: 'payment', entityId: String(deleted.id),
      details: { ...auditBase, unapproved_no_reversal: true },
    });
  } catch (_) {}
  return { deleted: true, reversed: false, fallback: !deleted.allocation_breakdown && deleted.status === 'Approved' };
}

// Full rollback of one approved payment using the allocation snapshot taken
// at approval time (payments.allocation_breakdown). Every counter the
// approval moved is moved back by exactly that delta:
//   deposit_paid, garbage_fee_paid, water_charge_paid, arrears,
//   rent_paid_this_month, agreement_paid/outstanding, advance pool,
//   credit pool, penalty rows (LIFO per category), pending-overpayment rows.
// Receipt PDFs, invoice-register entries and message logs are history and
// are intentionally kept. rent_due_date is untouched by approval, so the
// rent period needs no correction beyond rent_paid_this_month.
async function reversePaymentAllocation(payment) {
  const num = (v) => Number(v || 0);
  let alloc = null;
  try {
    alloc = typeof payment.allocation_breakdown === 'string'
      ? JSON.parse(payment.allocation_breakdown)
      : payment.allocation_breakdown;
  } catch (_) { alloc = null; }
  if (!alloc) {
    const rec = await recalculateAll(payment.tenant_code, payment.id);
    await query('DELETE FROM payments WHERE id = $1', [payment.id]);
    try { await reconcileTenant(payment.tenant_code); } catch (_) {}
    const warnings = [...((rec && rec.warnings) || [])];
    warnings.push('Deleted payment predates allocation snapshots — counters rebuilt from survivors; verify B/F arrears and pools.');
    return { deleted: true, reversed: false, fallback: true, warnings };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, params) => client.query(sql, params);
    const tenantCode = payment.tenant_code;
    const warnings = [];

    const tRes = await run(`SELECT * FROM tenants WHERE tenant_code = $1`, [tenantCode]);
    const tenant = tRes.rows[0] || null;

    // Overpayment resolutions tied to this payment (rows vanish via CASCADE
    // on delete — read them first to unwind their effects).
    const poRes = await run(`SELECT * FROM pending_overpayments WHERE payment_id = $1`, [payment.id]);
    const resolved = poRes.rows.find((r) => String(r.status || '').toLowerCase() === 'resolved' || r.resolution_type);
    const resolutionChoice = resolved ? String(resolved.resolution_type || '').toLowerCase() : null;
    // Advance vs credit wording varies ('advance_rent' / 'credit_balance').
    const isCreditResolution = resolved && /credit/.test(resolutionChoice || '');
    const overpayment = Math.max(0, num(payment.overpayment_amount || alloc.overpayment));

    if (tenant) {
      const dep = num(alloc.depositSettled);
      const gar = num(alloc.garbageFeeSettled);
      // Only the FLAT water part moved the tenant's water-charge counter. The
      // metered invoice part lives on invoice_register and is reversed via its
      // payment links. Legacy snapshots without the split keep the old delta.
      const wat = Number.isFinite(Number(alloc.flatWaterSettled))
        ? num(alloc.flatWaterSettled)
        : num(alloc.waterSettled);
      const arr = num(alloc.arrearsSettled);
      const rent = num(alloc.rentSettled);
      const agr = num(alloc.agreementSettled);
      const pen = num(alloc.penaltySettled);
      const mnt = num(alloc.maintenanceSettled);
      const oth = num(alloc.otherSettled);

      const next = {
        deposit_paid: Math.min(Math.max(0, num(tenant.deposit_paid) - dep), num(tenant.deposit_amount)),
        garbage_fee_paid: Math.min(Math.max(0, num(tenant.garbage_fee_paid) - gar), num(tenant.garbage_fee_amount)),
        water_charge_paid: Math.min(Math.max(0, num(tenant.water_charge_paid) - wat), num(tenant.water_charge_amount)),
        arrears: num(tenant.arrears) + arr,
        rent_paid_this_month: Math.max(0, num(tenant.rent_paid_this_month) - rent),
        agreement_paid: Math.max(0, num(tenant.agreement_paid) - agr),
        agreement_outstanding: num(tenant.agreement_outstanding) + agr,
      };

      if (!resolved) {
        // Approval auto-converted the overpayment into the advance pool.
        next.advance_rent_balance = Math.max(0, num(tenant.advance_rent_balance) - overpayment);
        if (next.advance_rent_balance === 0) next.advance_rent_until = null;
      } else if (isCreditResolution) {
        // Resolution had moved the overpayment advance -> credit pool.
        next.credit_balance = Math.max(0, num(tenant.credit_balance) - overpayment);
      } else {
        // Months/advance resolution reshaped advance + rent top-up in ways
        // without snapshots — approximate the rent top-up, leave the pool.
        next.rent_paid_this_month = Math.max(0, next.rent_paid_this_month - overpayment);
        warnings.push('A months/advance resolution had reshaped this payment; rent top-up reversed approximately — verify advance balance and rent status.');
      }

      const fields = [];
      const values = [];
      let idx = 1;
      for (const [k, v] of Object.entries(next)) {
        fields.push(`${k} = $${idx++}`);
        values.push(v);
      }
      values.push(tenantCode);
      await run(`UPDATE tenants SET ${fields.join(', ')}, updated_at = NOW() WHERE tenant_code = $${idx}`, values);

      // Penalties: approval flips oldest-Pending rows to Paid per category
      // (exact category match — NULL categories are never touched by it).
      // Reverse newest-first up to each settled sum. Rows paid later by other
      // payments are flagged so states can be verified.
      const approvalDay = payment.approved_at || payment.payment_date || payment.recorded_at || null;
      for (const [cat, settled] of [['penalty', pen], ['maintenance', mnt], ['other', oth]]) {
        let need = num(settled);
        if (!(need > 0)) continue;
        const rows = await run(
          `SELECT id, amount, paid_date::text AS paid_date FROM penalties
           WHERE tenant_code = $1 AND category = $2 AND status = 'Paid'
           ORDER BY paid_date DESC NULLS LAST, id DESC`,
          [tenantCode, cat]
        );
        for (const row of rows.rows) {
          if (!(need > 0)) break;
          await run(`UPDATE penalties SET status = 'Pending', paid_date = NULL, updated_at = NOW() WHERE id = $1`, [row.id]);
          need = Math.max(0, need - num(row.amount));
          // Revert the linked maintenance-charge recovery this flip caused.
          await run(
            `UPDATE maintenance_charges SET recovery_status = 'Pending', amount_recovered = 0, updated_at = NOW()
             WHERE penalty_id = $1 AND recovery_status = 'Paid'`,
            [row.id]
          ).catch(() => {});
          if (approvalDay && row.paid_date && row.paid_date > String(approvalDay).slice(0, 10)) {
            warnings.push(`A ${cat} penalty paid after this payment was re-opened — verify penalty states.`);
          }
        }
        if (need > 0) {
          warnings.push(`Could not fully reverse ${cat} penalties (KES ${need.toFixed(2)} unmatched) — verify penalty states.`);
        }
      }
    }

    // Reverse Invoice Center links made by this payment (exact per-link
    // amounts), restoring each invoice's paid/balance state.
    try {
      await reverseInvoiceLinks(payment.id, run);
    } catch (linkErr) {
      warnings.push('Invoice links could not be fully reversed — verify invoice balances.');
      console.error(`[InvoiceLink] Reversal failed for payment ${payment.id}:`, linkErr.message);
    }

    await run(`DELETE FROM payments WHERE id = $1`, [payment.id]);
    await client.query('COMMIT');

    try {
      await reconcileTenant(tenantCode);
    } catch (err) {
      console.error(`[Reconcile] Post-reversal reconciliation failed for ${tenantCode}:`, err.message);
    }
    return { deleted: true, reversed: true, warnings };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function recalculateAll(tenantCode, excludeId = null) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return { warnings: [] };
  const warnings = [];

  // Unpay all penalties for this tenant (rebuilt below from survivors)
  await query(
    `UPDATE penalties SET status = 'Pending', paid_date = NULL, updated_at = NOW() WHERE tenant_code = $1 AND status = 'Paid'`,
    [tenantCode]
  );

  // Remaining approved payments, oldest first, WITH their snapshots.
  // excludeId (fallback-before-delete) keeps the doomed payment out of the
  // replay so counters are rebuilt before its row disappears.
  const payRes = await query(
    `SELECT * FROM payments WHERE tenant_code = $1 AND status = 'Approved' AND tenancy_id IS NULL${excludeId ? ' AND id <> $2' : ''} ORDER BY payment_date ASC, recorded_at ASC`,
    excludeId ? [tenantCode, excludeId] : [tenantCode]
  );

  const rentAmount = Number(tenant.rent_amount);
  const depositAmount = Number(tenant.deposit_amount || 0);
  const garbageFeeAmount = Number(tenant.garbage_fee_amount || 0);
  const waterChargeAmount = Number(tenant.water_charge_amount || 0);
  const agreementCharge = Number(tenant.agreement_charge || 0);
  // Current rent cycle (approval convention: billing follows rent_due_date)
  const cycleMonth = tenant.rent_due_date ? String(tenant.rent_due_date).slice(0, 7) : new Date().toISOString().slice(0, 7);

  // Exact replay from each survivor's OWN allocation snapshot (sums commute,
  // caps mirror approval). B/F arrears and advance/credit pools are rollover
  // and resolution state no payment history can reconstruct — preserved
  // as-is, never zeroed.
  let depositPaid = 0, garbageFeePaid = 0, waterChargePaid = 0, agreementPaid = 0, rentPaidCycle = 0;
  let legacyCount = 0;
  // Chronological rent-type tracking mirrors hasApprovedRentPaymentFor
  // (approval-time onboarding excludes the payment itself and later rows).
  let seenRent = false;

  for (const row of payRes.rows) {
    const bd = allocationOf(row);
    const amount = Number(row.amount || 0);
    const num = (v) => Number(v || 0);
    if (!bd) {
      // Legacy row without a snapshot: simulate approval order against live
      // counters. Arrears are deliberately NOT replayed — B/F belongs to
      // rollover history, not to this rebuild.
      legacyCount++;
      let remaining = amount;
      const ptype = row.payment_type || 'rent';
      if (ptype === 'deposit') {
        const settle = Math.min(Math.max(0, depositAmount - depositPaid), remaining);
        depositPaid += settle;
        remaining -= settle;
      } else {
        for (const cat of ['penalty', 'maintenance', 'other']) {
          if (!(remaining > 0)) break;
          const res = await payPenaltiesFromPayment(tenantCode, remaining, cat);
          remaining = res.remaining;
        }
        if (Math.max(0, garbageFeeAmount - garbageFeePaid) > 0 && remaining > 0) {
          const settle = Math.min(Math.max(0, garbageFeeAmount - garbageFeePaid), remaining);
          garbageFeePaid += settle;
          remaining -= settle;
        }
        if (Math.max(0, waterChargeAmount - waterChargePaid) > 0 && remaining > 0) {
          const settle = Math.min(Math.max(0, waterChargeAmount - waterChargePaid), remaining);
          waterChargePaid += settle;
          remaining -= settle;
        }
        if (rentPaidCycle < rentAmount && remaining > 0) {
          const settle = Math.min(rentAmount - rentPaidCycle, remaining);
          rentPaidCycle += settle;
          remaining -= settle;
        }
        // Deposit shortfall absorbs leftovers (mirrors approval step 8).
        if (Math.max(0, depositAmount - depositPaid) > 0 && remaining > 0) {
          const settle = Math.min(Math.max(0, depositAmount - depositPaid), remaining);
          depositPaid += settle;
          remaining -= settle;
        }
      }
      if (ptype === 'rent') seenRent = true;
      continue;
    }
    depositPaid = Math.min(depositAmount, depositPaid + num(bd.depositSettled));
    garbageFeePaid = Math.min(garbageFeeAmount, garbageFeePaid + num(bd.garbageFeeSettled));
    // Only the flat tenant charge belongs on this counter. Metered water is
    // reconstructed from the invoice register/links, not from the total paid.
    const flatPart = Number.isFinite(Number(bd.flatWaterSettled))
      ? num(bd.flatWaterSettled)
      : num(bd.waterSettled);
    waterChargePaid = Math.min(waterChargeAmount, waterChargePaid + flatPart);
    agreementPaid = agreementPaid + num(bd.agreementSettled);
    if (billingMonthOfPayment(row) === cycleMonth) {
      rentPaidCycle = Math.min(rentAmount, rentPaidCycle + num(bd.rentSettled));
    }
    for (const [cat, key] of [['penalty', 'penaltySettled'], ['maintenance', 'maintenanceSettled'], ['other', 'otherSettled']]) {
      const total = num(bd[key]);
      if (total > 0) await payPenaltiesFromPayment(tenantCode, total, cat);
    }
    if ((row.payment_type || 'rent') === 'rent') seenRent = true;
  }

  if (legacyCount > 0) {
    warnings.push(`${legacyCount} payment(s) predate allocation snapshots — replayed approximately; verify arrears and pools.`);
  }
  if (Number(tenant.arrears || 0) > 0 || Number(tenant.advance_rent_balance || 0) > 0 || Number(tenant.credit_balance || 0) > 0) {
    warnings.push('B/F arrears and advance/credit pools preserved as-is (not recomputable from payments alone) — verify.');
  }

  // Recorded money that history cannot reconstruct is a FLOOR, never a wipe:
  // deposits/agreements are seeded at creation/activation and cash can be
  // recorded on the tenant row without a payment row (288+ such deposits).
  // The replay may RAISE these counters from history; it must not lower them
  // below what is already recorded. Deletion replays (excludeId set) skip the
  // floor so removing a payment can still lower its own counters.
  const keep = (replayed, stored) => (excludeId ? replayed : Math.max(Number(replayed || 0), Number(stored || 0)));

  const depositPaidFinal = keep(Math.min(depositPaid, depositAmount), tenant.deposit_paid);
  const garbagePaidFinal = keep(Math.min(garbageFeePaid, garbageFeeAmount), tenant.garbage_fee_paid);
  const waterPaidFinal = keep(Math.min(waterChargePaid, waterChargeAmount), tenant.water_charge_paid);
  const agreementPaidFinal = keep(agreementPaid, tenant.agreement_paid);
  const rentPaidFinal = keep(Math.min(rentPaidCycle, rentAmount), tenant.rent_paid_this_month);

  await updateTenant(tenantCode, {
    deposit_paid: depositPaidFinal,
    garbage_fee_paid: garbagePaidFinal,
    water_charge_paid: waterPaidFinal,
    agreement_paid: agreementPaidFinal,
    agreement_outstanding: Math.max(0, agreementCharge - agreementPaidFinal),
    rent_paid_this_month: rentPaidFinal,
  });
  return { warnings };
}

function allocationOf(row) {
  let bd = row ? row.allocation_breakdown : null;
  try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
  return bd || null;
}

function addMonths(dateStr, months) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setMonth(d.getMonth() + months);
  return d.toISOString().slice(0, 10);
}

async function allocateAdvanceRent(tenantCode, excessAmount, selectedMonths = null, paymentId = null) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const rentAmount = Number(tenant.rent_amount || 0);
  if (rentAmount <= 0) return null;

  // The overpayment was already added to the advance pool at approval. Resolve
  // it by CONSUMING that pool — never add the same genuine money twice.
  const available = roundMoney(Number(tenant.advance_rent_balance || 0));
  const requested = roundMoney(Number(excessAmount || 0));
  const amount = roundMoney(Math.min(requested, available));
  if (amount <= 0) {
    return {
      allocation: [], advanceRentUntil: tenant.advance_rent_until || null,
      partialAmount: 0, totalMonths: 0, excessAmount: 0,
      requestedAmount: requested, availableAdvance: available,
    };
  }

  const cycle = tenant.rent_due_date ? String(tenant.rent_due_date).slice(0, 7) : new Date().toISOString().slice(0, 7);
  let base = nextAdvanceStart(tenant, cycle);
  if (selectedMonths && selectedMonths.length) {
    const chosen = selectedMonths.map((m) => String(m)).filter((m) => /^\d{4}-\d{2}$/.test(m)).sort();
    if (chosen.length) {
      const chosenStart = `${chosen[0]}-01`;
      if (chosenStart > base) base = chosenStart;
    }
  }

  const coverage = buildAdvanceCoveragePlan(amount, tenant, base, selectedMonths, { consumePartial: true });
  const newAdvanceUntil = furthestAdvanceUntil(tenant.advance_rent_until, coverage.until);
  const newAdvanceBalance = roundMoney(available - coverage.consumed);

  let paymentUpdate = null;
  if (paymentId) {
    const payment = await findPaymentById(paymentId);
    if (payment) {
      paymentUpdate = await query(
        `UPDATE payments SET allocation_breakdown = COALESCE(allocation_breakdown, '{}'::jsonb) || $2::jsonb
          WHERE id = $1 RETURNING id`,
        [payment.id, JSON.stringify({
          advance_allocation: coverage.plan,
          advance_allocation_total: coverage.allocated_amount,
          advance_allocation_amount: coverage.consumed,
        })]
      );
    }
  }
  void paymentUpdate;

  await updateTenant(tenantCode, {
    advance_rent_until: newAdvanceUntil,
    advance_rent_balance: newAdvanceBalance,
  });

  return {
    allocation: coverage.allocation,
    coverage_plan: coverage.plan,
    advance_coverage: reconstructAdvanceCoverage(await getTenant(tenantCode)),
    allocated_amount: coverage.allocated_amount,
    consumed_amount: coverage.consumed,
    advanceRentUntil: newAdvanceUntil,
    partialAmount: coverage.balance,
    totalMonths: fullMonthsFromPlan(coverage),
    excessAmount: coverage.consumed,
    requestedAmount: requested,
    availableAdvance: newAdvanceBalance,
  };
}

/**
 * Advanced reconciliation desk — the ONE write path for management-approved
 * per-receipt allocation corrections. Runs as a single transaction:
 *   1. rewrites payments.allocation_breakdown (receipt number, date, amount and
 *      M-Pesa / bank reference are immutable and never touched),
 *   2. writes the management-signed tenant counters,
 *   3. records an audited `reconciliation_allocation` row (full before/after of
 *      every receipt) and, when counters change, a `reconciliation_correction`
 *      row so existing signed-counter surfaces stay consistent.
 * Rollback on any failure: a reconciliation is all-or-nothing.
 */
async function applyReconciliationSave({
  tenantCode, actor, month, reason, verificationNote, explanation, checklist,
  allocations, counters, counterBefore, snapshotFixes, fingerprint, flags,
  property = null,
}) {
  const client = await pool.connect();
  const paymentChanges = [];
  try {
    await client.query('BEGIN');
    for (const a of allocations || []) {
      const cur = await client.query(
        `SELECT id, amount, receipt_number, payment_date, mpesa_reference, allocation_breakdown
           FROM payments WHERE id = $1 AND tenant_code = $2 FOR UPDATE`,
        [a.payment_id, tenantCode]
      );
      const row = cur.rows[0];
      if (!row) throw new Error(`Payment ${a.payment_id} does not belong to ${tenantCode}`);
      let before = row.allocation_breakdown;
      try { if (typeof before === 'string') before = JSON.parse(before); } catch (_) { before = null; }
      before = before || {};
      const after = { ...before, ...a.breakdown };
      await client.query(
        `UPDATE payments SET allocation_breakdown = $2, overpayment_amount = $3 WHERE id = $1`,
        [a.payment_id, JSON.stringify(after), Number(a.overpayment_amount || 0)]
      );
      paymentChanges.push({
        payment_id: row.id,
        receipt_number: row.receipt_number,
        payment_date: row.payment_date ? String(row.payment_date).slice(0, 10) : '',
        mpesa_reference: row.mpesa_reference,
        amount: Number(row.amount || 0),
        before, after,
      });
    }

    if (counters && Object.keys(counters).length) {
      const fields = [];
      const values = [];
      let i = 1;
      for (const [k, v] of Object.entries(counters)) {
        fields.push(`${k} = $${i++}`);
        values.push(v);
      }
      values.push(tenantCode);
      await client.query(
        `UPDATE tenants SET ${fields.join(', ')}, updated_at = NOW() WHERE tenant_code = $${i}`,
        values
      );
    }

    const savedAt = new Date().toISOString();
    const allocAudit = await client.query(
      `INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
       VALUES ($1, 'reconciliation_allocation', 'tenant', $2, $3) RETURNING id`,
      [actor ?? null, tenantCode, JSON.stringify({
        tenant_code: tenantCode, month, fingerprint, reason, verification_note: verificationNote || null,
        explanation: explanation || null, checklist: checklist || null, flags: flags || [],
        property_name: property?.property_name || null,
        house_paybill_number: property?.house_paybill_number || null,
        unit_number: property?.unit_number || null,
        allocations: paymentChanges, counters: counters || {}, counter_before: counterBefore || {},
        snapshot_fixes: snapshotFixes || null, saved_at: savedAt,
      })]
    );
    let correctionAuditId = null;
    if (counters && Object.keys(counters).length) {
      const corr = await client.query(
        `INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
         VALUES ($1, 'reconciliation_correction', 'tenant', $2, $3) RETURNING id`,
        [actor ?? null, tenantCode, JSON.stringify({
          tenant_code: tenantCode,
          date: savedAt.slice(0, 10),
          reason, verification_note: verificationNote || null,
          flags: [], period: month,
          property_name: property?.property_name || null,
          house_paybill_number: property?.house_paybill_number || null,
          unit_number: property?.unit_number || null,
          previous_value: counterBefore || {}, corrected_value: counters,
          explanation: explanation || null,
          source: 'reconciliation_desk_allocation',
        })]
      );
      correctionAuditId = corr.rows[0].id;
    }
    await client.query('COMMIT');
    return {
      audit_id: allocAudit.rows[0].id,
      correction_audit_id: correctionAuditId,
      payment_changes: paymentChanges,
      saved_at: savedAt,
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already rolled back */ }
    throw err;
  } finally {
    client.release();
  }
}

function fullMonthsFromPlan(coverage) {
  return coverage.plan.filter((e) => e.full).length;
}

async function allocateCreditBalance(tenantCode, excessAmount) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const newCredit = Number(tenant.credit_balance || 0) + excessAmount;

  // Undo only the part of the auto-applied advance that is still unspent.
  // A full month may already have been consumed into the marker at approval,
  // so subtracting the original overpayment again would create a false credit.
  const currentAdvance = Number(tenant.advance_rent_balance || 0);
  const newAdvance = roundMoney(Math.max(0, currentAdvance - Number(excessAmount || 0)));
  const updates = { credit_balance: newCredit };
  if (newAdvance <= 0) {
    updates.advance_rent_balance = 0;
    updates.advance_rent_until = null;
  } else {
    updates.advance_rent_balance = newAdvance;
  }

  await updateTenant(tenantCode, updates);

  return { creditBalance: newCredit, advanceRentBalance: newAdvance };
}

async function getReceiptMode() {
  const res = await query(`SELECT value FROM app_config WHERE key = 'receipt_mode'`);
  return res.rows[0]?.value || 'test';
}

async function setReceiptMode(mode) {
  await query(`UPDATE app_config SET value = $1 WHERE key = 'receipt_mode'`, [mode]);
}

async function generateReceiptNumber(run) {

  const prefix = 'GEHPM-RCT';
  const datePart = `-${new Date().toISOString().slice(0, 7).replace('-', '')}`;

  const res = await runOrQuery(run,
    `UPDATE receipt_counters SET next_number = next_number + 1 WHERE prefix = $1 RETURNING next_number - 1 AS num`,
    [prefix]
  );

  let num;
  if (res.rows.length === 0) {
    await runOrQuery(run, `INSERT INTO receipt_counters (prefix, next_number) VALUES ($1, 2) ON CONFLICT (prefix) DO UPDATE SET next_number = next_number + 1 RETURNING 1 AS num`, [prefix]);
    num = 1;
  } else {
    num = res.rows[0].num;
  }

  return `${prefix}${datePart}-${String(num).padStart(6, '0')}`;
}

async function generateLetterNumber() {
  // Own series (GEHPM-DOC) on the shared counters table — existing receipt
  // and invoice series are untouched.
  const prefix = 'GEHPM-DOC';
  const datePart = `-${new Date().toISOString().slice(0, 7).replace('-', '')}`;

  const res = await query(
    `UPDATE receipt_counters SET next_number = next_number + 1 WHERE prefix = $1 RETURNING next_number - 1 AS num`,
    [prefix]
  );

  let num;
  if (res.rows.length === 0) {
    await query(`INSERT INTO receipt_counters (prefix, next_number) VALUES ($1, 2) ON CONFLICT (prefix) DO UPDATE SET next_number = receipt_counters.next_number + 1 RETURNING 1 AS num`, [prefix]);
    num = 1;
  } else {
    num = res.rows[0].num;
  }

  return `${prefix}${datePart}-${String(num).padStart(6, '0')}`;
}

async function generateInvoiceNumber() {
  const prefix = 'GEHPM-INV';
  const datePart = `-${new Date().toISOString().slice(0, 7).replace('-', '')}`;

  const res = await query(
    `UPDATE invoice_counters SET next_number = next_number + 1 WHERE prefix = $1 RETURNING next_number - 1 AS num`,
    [prefix]
  );

  let num;
  if (res.rows.length === 0) {
    await query(`INSERT INTO invoice_counters (prefix, next_number) VALUES ($1, 2) ON CONFLICT (prefix) DO UPDATE SET next_number = next_number + 1 RETURNING 1 AS num`, [prefix]);
    num = 1;
  } else {
    num = res.rows[0].num;
  }

  return `${prefix}${datePart}-${String(num).padStart(6, '0')}`;
}

async function generateStatementNumber() {
  const prefix = 'GEHPM-STMT';
  const datePart = `-${new Date().toISOString().slice(0, 7).replace('-', '')}`;

  const res = await query(
    `UPDATE statement_counters SET next_number = next_number + 1 WHERE prefix = $1 RETURNING next_number - 1 AS num`,
    [prefix]
  );

  let num;
  if (res.rows.length === 0) {
    await query(`INSERT INTO statement_counters (prefix, next_number) VALUES ($1, 2) ON CONFLICT (prefix) DO UPDATE SET next_number = next_number + 1 RETURNING 1 AS num`, [prefix]);
    num = 1;
  } else {
    num = res.rows[0].num;
  }

  return `${prefix}${datePart}-${String(num).padStart(6, '0')}`;
}

async function nextCounterNumber(counterTable, prefix) {
  const res = await query(
    `UPDATE ${counterTable} SET next_number = next_number + 1 WHERE prefix = $1 RETURNING next_number - 1 AS num`,
    [prefix]
  );

  let num;
  if (res.rows.length === 0) {
    // Qualified column refs: unqualified names are ambiguous inside
    // ON CONFLICT DO UPDATE (old row vs new row).
    await query(`INSERT INTO ${counterTable} (prefix, next_number) VALUES ($1, 2) ON CONFLICT (prefix) DO UPDATE SET next_number = ${counterTable}.next_number + 1 RETURNING 1 AS num`, [prefix]);
    num = 1;
  } else {
    num = res.rows[0].num;
  }

  const datePart = `-${new Date().toISOString().slice(0, 7).replace('-', '')}`;
  return `${prefix}${datePart}-${String(num).padStart(6, '0')}`;
}

async function generateMaintenanceInvoiceNumber() {
  return nextCounterNumber('invoice_counters', 'GEHPM-MNT');
}

async function generateWorkOrderNumber() {
  return nextCounterNumber('invoice_counters', 'GEHPM-WO');
}

async function createDocument({
  doc_type,
  doc_number,
  title,
  filename,
  file_path,
  tenant_code = null,
  house_paybill_number = null,
  property_name = null,
  unit_label = null,
  amount = null,
  doc_date = null,
  template_key = null,
  status = 'Finalized',
  body_text = null,
  resolved_recipient = null,
  recipient_type = null,
  recipient_name = null,
  recipient_phone = null,
  recipient_properties = null,
  payment_id = null,
  reuse_invoice_doc = false,
}) {
  // Opt-in dedupe for regenerated invoice PDFs: same (type, number) reuses
  // its document row (file overwritten in place) instead of triplicating.
  if (reuse_invoice_doc && doc_type && doc_number) {
    try {
      const reused = await reuseInvoiceDocument({
        doc_type, doc_number, file_path, filename, amount,
      });
      if (reused) return reused;
    } catch (_) {}
  }
  const res = await query(
    `INSERT INTO documents
       (doc_type, doc_number, title, filename, file_path, tenant_code, house_paybill_number, property_name, unit_label, amount, doc_date, template_key, status, body_text, resolved_recipient, recipient_type, recipient_name, recipient_phone, recipient_properties, payment_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
      RETURNING *`,
    [
      doc_type,
      doc_number || null,
      title || null,
      filename,
      file_path,
      tenant_code || null,
      house_paybill_number || null,
      property_name || null,
      unit_label || null,
      amount != null ? Number(amount) : null,
      doc_date || null,
      template_key || null,
      status || 'Finalized',
      body_text || null,
      resolved_recipient || null,
      recipient_type || null,
      recipient_name || null,
      recipient_phone || null,
      recipient_properties || null,
      payment_id != null ? Number(payment_id) : null,
    ]
  );
  return res.rows[0] || null;
}

async function getDocument(id) {
  const res = await query(
    `SELECT d.*, d.doc_date::text AS doc_date,
            COALESCE(NULLIF(a.tenant_name, ''), t.name, d.recipient_name) AS tenant_name,
            COALESCE(NULLIF(a.phone_number, ''), t.phone_number) AS tenant_phone,
            h.house_name AS house_name
     FROM documents d
     LEFT JOIN tenants t ON t.tenant_code = d.tenant_code
     LEFT JOIN tenancy_archive a ON a.id = d.tenancy_id
     LEFT JOIN houses h ON h.paybill_number = d.house_paybill_number
     WHERE d.id = $1`,
    [id]
  );
  const row = res.rows[0] || null;
  if (row) row.file_path = resolveDocPath(row.file_path);
  return row;
}

// Permanent payment <-> receipt-PDF link. Prefers the payment_id recorded at
// generation time; falls back to receipt-number matching for older receipts.
async function findReceiptDocument(paymentId) {  const pay = await query(`SELECT id, receipt_number, tenant_code FROM payments WHERE id = $1`, [paymentId]);
  const p = pay.rows[0];
  if (!p) return null;
  const byPay = await query(
    `SELECT * FROM documents WHERE payment_id = $1 AND doc_type = 'receipt' ORDER BY id DESC LIMIT 1`,
    [paymentId]
  );
  if (byPay.rows[0]) { byPay.rows[0].file_path = resolveDocPath(byPay.rows[0].file_path); return byPay.rows[0]; }
  if (p.receipt_number) {
    const byNo = await query(
      `SELECT * FROM documents WHERE doc_type = 'receipt' AND doc_number = $1 AND (tenant_code = $2 OR tenant_code IS NULL) ORDER BY id DESC LIMIT 1`,
      [p.receipt_number, p.tenant_code]
    );
    if (byNo.rows[0]) { byNo.rows[0].file_path = resolveDocPath(byNo.rows[0].file_path); return byNo.rows[0]; }
  }
  return null;
}

// Invoice PDF regeneration reuses the existing document row for the same
// (type, number) instead of triplicating it — invoice numbers are globally
// unique per sequence. The PDF file is overwritten in place; the row keeps
// its identity so all existing references stay valid.
async function reuseInvoiceDocument({ doc_type, doc_number, file_path, filename, amount }) {
  if (!doc_type || !doc_number) return null;
  const found = await query(
    `SELECT * FROM documents WHERE doc_type = $1 AND doc_number = $2 ORDER BY id DESC LIMIT 1`,
    [doc_type, doc_number]
  );
  if (!found.rows[0]) return null;
  const res = await query(
    `UPDATE documents SET file_path = $2, filename = COALESCE($3, filename),
       amount = COALESCE($4, amount), updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [found.rows[0].id, file_path, filename || null, amount != null ? Number(amount) : null]
  );
  return res.rows[0] || null;
}

// A payment always has exactly ONE receipt row. When an overpayment
// resolution regenerates the receipt (advance rent / credit balance), the
// existing row is updated in place — same payment link, same receipt number —
// so the documents hub never accumulates duplicate receipts per payment.
async function updateReceiptDocument(id, { file_path, filename, amount, title }) {
  const res = await query(
    `UPDATE documents SET file_path = $2, filename = COALESCE($3, filename),
       amount = COALESCE($4, amount), title = COALESCE($5, title), updated_at = NOW()
     WHERE id = $1 AND doc_type = 'receipt' RETURNING *`,
    [id, file_path, filename || null, amount != null ? Number(amount) : null, title || null]
  );
  return res.rows[0] || null;
}

// Letters: drafts are editable; finalized rows are immutable (a new version
// means a new document row — history is never silently overwritten).
async function updateLetterDraft(id, { title, body_text, resolved_recipient }) {
  const res = await query(
    `UPDATE documents SET title = COALESCE($2, title), body_text = COALESCE($3, body_text),
       resolved_recipient = COALESCE($4, resolved_recipient), updated_at = NOW()
     WHERE id = $1 AND doc_type = 'letter' AND status = 'Draft'
     RETURNING *`,
    [id, title || null, body_text != null ? body_text : null, resolved_recipient != null ? resolved_recipient : null]
  );
  return res.rows[0] || null;
}

async function finalizeLetterDocument(id, { doc_number, filename, file_path }) {
  const res = await query(
    `UPDATE documents SET doc_number = $2, filename = $3, file_path = $4,
       status = 'Finalized', updated_at = NOW()
     WHERE id = $1 AND doc_type = 'letter' AND status = 'Draft'
     RETURNING *`,
    [id, doc_number, filename, file_path]
  );
  return res.rows[0] || null;
}

async function listDocuments({ doc_type, tenant_code, house_paybill_number, from, to, q, limit, offset } = {}) {
  const conditions = [];
  const values = [];
  let index = 1;

  if (doc_type) {
    conditions.push(`d.doc_type = $${index++}`);
    values.push(doc_type);
  }
  if (tenant_code) {
    conditions.push(`d.tenant_code = $${index++}`);
    values.push(tenant_code);
  }
  if (house_paybill_number) {
    conditions.push(`d.house_paybill_number = $${index++}`);
    values.push(house_paybill_number);
  }
  if (from) {
    conditions.push(`d.doc_date >= $${index++}`);
    values.push(from);
  }
  if (to) {
    conditions.push(`d.doc_date <= $${index++}`);
    values.push(to);
  }
  if (q) {
    conditions.push(`(d.title ILIKE $${index} OR d.doc_number ILIKE $${index} OR d.unit_label ILIKE $${index} OR COALESCE(NULLIF(a.tenant_name, ''), t.name, d.recipient_name, '') ILIKE $${index})`);
    values.push(`%${q}%`);
    index++;
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitNum = Math.min(Number(limit) || 200, 500);
  const offsetNum = Math.max(Number(offset) || 0, 0);

  const countRes = await query(
    `SELECT COUNT(*) AS total
     FROM documents d
     LEFT JOIN tenants t ON t.tenant_code = d.tenant_code
     LEFT JOIN tenancy_archive a ON a.id = d.tenancy_id
     ${whereSql}`,
    values
  );

  const rowsRes = await query(
    `SELECT d.*, d.doc_date::text AS doc_date,
            COALESCE(NULLIF(a.tenant_name, ''), t.name, d.recipient_name) AS tenant_name,
            COALESCE(NULLIF(a.phone_number, ''), t.phone_number) AS tenant_phone,
            h.house_name AS house_name
     FROM documents d
     LEFT JOIN tenants t ON t.tenant_code = d.tenant_code
     LEFT JOIN tenancy_archive a ON a.id = d.tenancy_id
     LEFT JOIN houses h ON h.paybill_number = d.house_paybill_number
     ${whereSql}
     ORDER BY d.doc_date DESC NULLS LAST, d.id DESC
     LIMIT $${index} OFFSET $${index + 1}`,
    [...values, limitNum, offsetNum]
  );

  return {
    documents: rowsRes.rows.map(d => ({
      ...d,
      file_path: resolveDocPath(d.file_path),
      amount: d.amount != null ? Number(d.amount) : null,
    })),
    total: Number(countRes.rows[0].total || 0),
  };
}

async function deleteDocument(id) {
  const res = await query('DELETE FROM documents WHERE id = $1 RETURNING *', [id]);
  return res.rows[0] || null;
}

// Delivery tracking for letters only (Draft / Finalized / Sent / Downloaded).
// Other document types keep whatever status they already carry.
async function markLetterDelivery(id, status) {
  if (!['Sent', 'Downloaded'].includes(status)) return null;
  const res = await query(
    `UPDATE documents SET status = $2, updated_at = NOW()
     WHERE id = $1 AND doc_type = 'letter' AND status IN ('Finalized', 'Sent', 'Downloaded')
     RETURNING *`,
    [id, status]
  );
  return res.rows[0] || null;
}

// ---- Permanent Invoice Register -----------------------------------------
// Every invoice generated by the system is recorded here immediately and
// never deleted. Download / WhatsApp-send events update the delivery status.

function mapInvoiceRegisterRow(r) {
  if (!r) return null;
  const amount = r.amount != null ? Number(r.amount) : null;
  const paid = Number(r.amount_paid || 0);
  const balance = r.balance_due != null ? Number(r.balance_due) : (amount != null ? amount - paid : null);
  let payment_state = null;
  if (amount != null && amount > 0) {
    payment_state = paid <= 0 ? 'Unpaid' : (balance > 0 ? 'Partially Paid' : 'Paid');
  }
  return {
    ...r,
    amount,
    deposit_paid: r.deposit_paid != null ? Number(r.deposit_paid) : null,
    deposit_refund: r.deposit_refund != null ? Number(r.deposit_refund) : null,
    deductions_total: r.deductions_total != null ? Number(r.deductions_total) : null,
    final_refund: r.final_refund != null ? Number(r.final_refund) : null,
    amount_paid: paid,
    balance_due: balance,
    last_payment_id: r.last_payment_id != null ? Number(r.last_payment_id) : null,
    payment_state,
  };
}

async function createInvoiceRegister(data = {}) {
  // Dedupe: regenerating the same invoice (view/download/send of one water,
  // exit or maintenance invoice) reuses its open register row instead of
  // triplicating it. Fresh numbers always insert.
  if (data.invoice_number && data.tenant_code) {
    const dup = await query(
      `SELECT * FROM invoice_register
       WHERE invoice_number = $1 AND tenant_code = $2 AND COALESCE(voided, false) = false
       ORDER BY id DESC LIMIT 1`,
      [data.invoice_number, data.tenant_code]
    );
    if (dup.rows[0]) {
      const r = await query(
        `UPDATE invoice_register SET
           document_id = COALESCE($2, document_id),
           tenant_name = COALESCE($3, tenant_name),
           property_name = COALESCE($4, property_name),
           house_paybill_number = COALESCE($5, house_paybill_number),
           unit_label = COALESCE($6, unit_label),
           amount = COALESCE($7, amount),
           balance_due = GREATEST(0, COALESCE($7, amount) - COALESCE(amount_paid, 0)),
           updated_at = NOW()
         WHERE id = $1
         RETURNING *, generated_at, move_out_date::text AS move_out_date`,
        [dup.rows[0].id, data.document_id || null, data.tenant_name || null,
         data.property_name || null, data.house_paybill_number || null, data.unit_label || null,
         data.amount != null ? Number(data.amount) : null]
      );
      return mapInvoiceRegisterRow(r.rows[0]);
    }
  }
  const res = await query(
    `INSERT INTO invoice_register
       (document_id, invoice_number, invoice_type, generated_at, generated_by,
        tenant_code, tenant_name, property_name, house_paybill_number, unit_label,
        amount, status, move_out_date, deposit_paid, deposit_refund,
        deductions_total, final_refund, approved_by)
     VALUES ($1, $2, $3, COALESCE($4, NOW()), $5, $6, $7, $8, $9, $10,
             $11, 'Generated', $12, $13, $14, $15, $16, $17)
     RETURNING *, generated_at, move_out_date::text AS move_out_date`,
    [
      data.document_id || null,
      data.invoice_number,
      data.invoice_type || 'other',
      data.generated_at || null,
      data.generated_by || null,
      data.tenant_code || null,
      data.tenant_name || null,
      data.property_name || null,
      data.house_paybill_number || null,
      data.unit_label || null,
      data.amount != null ? Number(data.amount) : null,
      data.move_out_date || null,
      data.deposit_paid != null ? Number(data.deposit_paid) : null,
      data.deposit_refund != null ? Number(data.deposit_refund) : null,
      data.deductions_total != null ? Number(data.deductions_total) : null,
      data.final_refund != null ? Number(data.final_refund) : null,
      data.approved_by || null,
    ]
  );
  return mapInvoiceRegisterRow(res.rows[0]);
}

async function getInvoiceRegister(id) {
  const res = await query(`SELECT *, generated_at, move_out_date::text AS move_out_date FROM invoice_register WHERE id = $1`, [id]);
  return mapInvoiceRegisterRow(res.rows[0]);
}

async function getInvoiceRegisterByDocument(documentId) {
  const res = await query(
    `SELECT *, generated_at, move_out_date::text AS move_out_date FROM invoice_register WHERE document_id = $1 ORDER BY id DESC LIMIT 1`,
    [documentId]
  );
  return mapInvoiceRegisterRow(res.rows[0]);
}

async function getInvoiceRegisterByNumber(invoiceNumber) {
  const res = await query(
    `SELECT *, generated_at, move_out_date::text AS move_out_date FROM invoice_register WHERE invoice_number = $1 ORDER BY id DESC LIMIT 1`,
    [invoiceNumber]
  );
  return mapInvoiceRegisterRow(res.rows[0]);
}

// Void every open register row for a tenant code (tenancy change). Rows stay
// for audit but leave all payment/allocation queries. Closed by vacancy or
// new occupancy — the code is reused by the next tenancy.
async function voidTenantInvoices(tenantCode, actor, reason) {
  const res = await query(
    `UPDATE invoice_register SET voided = true, voided_at = NOW(), voided_reason = $2, updated_at = NOW()
     WHERE tenant_code = $1 AND COALESCE(voided, false) = false
     RETURNING id`,
    [tenantCode, reason || (actor ? `Voided by ${actor}` : 'Tenancy changed')]
  );
  return res.rows.map((r) => r.id);
}

// Correct a register entry's amount. Balance recomputes from linked payments
// (never below zero); linked document amount follows. Payments, counters,
// receipts and allocations are untouched.
async function updateInvoiceRegister(id, patch = {}, actor) {
  const existing = await getInvoiceRegister(id);
  if (!existing) return null;
  if (patch.amount == null) throw new Error('amount required');
  const amount = Number(patch.amount);
  if (!Number.isFinite(amount) || amount < 0) throw new Error('amount must be a non-negative number');
  const paid = Number(existing.amount_paid || 0);
  const res = await query(
    `UPDATE invoice_register SET amount = $2,
       balance_due = GREATEST(0, $2 - COALESCE(amount_paid, 0)),
       updated_at = NOW()
     WHERE id = $1
     RETURNING *, generated_at, move_out_date::text AS move_out_date`,
    [id, amount]
  );
  const row = mapInvoiceRegisterRow(res.rows[0]);
  let documentUpdated = false;
  if (row && row.document_id) {
    const dres = await query(
      `UPDATE documents SET amount = $2, updated_at = NOW() WHERE id = $1 RETURNING id`,
      [row.document_id, amount]
    );
    documentUpdated = (dres.rowCount || 0) > 0;
  }
  try {
    await logAudit({
      actor: actor ?? null, action: 'invoice_register_updated', entityType: 'invoice_register', entityId: String(id),
      details: { invoice_number: existing.invoice_number, amount_before: existing.amount, amount_after: amount, document_updated: documentUpdated },
    });
  } catch (_) {}
  return { register: row, document_updated: documentUpdated, clamped: paid > amount };
}

// Delete a register entry and everything created solely for it: its payment
// links, its linked document row + PDF file. Payments, counters, receipts,
// allocations and unrelated history are never touched.
async function deleteInvoiceRegister(id, actor) {
  const existing = await getInvoiceRegister(id);
  if (!existing) return null;
  const links = await query(`SELECT id, payment_id, amount FROM invoice_payment_links WHERE invoice_id = $1`, [id]);
  await query(`DELETE FROM invoice_payment_links WHERE invoice_id = $1`, [id]);
  let documentRemoved = false;
  let fileRemoved = false;
  if (existing.document_id) {
    const dres = await query(`SELECT id, file_path, filename FROM documents WHERE id = $1`, [existing.document_id]);
    const doc = dres.rows[0] || null;
    await query(`DELETE FROM documents WHERE id = $1`, [existing.document_id]);
    if (doc) {
      documentRemoved = true;
      try {
        const fs = require('fs');
        const onDisk = resolveDocPath(doc.file_path);
        if (doc.file_path && fs.existsSync(onDisk)) { fs.unlinkSync(onDisk); fileRemoved = true; }
      } catch (_) {}
    }
  }
  await query(`DELETE FROM invoice_register WHERE id = $1`, [id]);
  try {
    await logAudit({
      actor: actor ?? null, action: 'invoice_register_deleted', entityType: 'invoice_register', entityId: String(id),
      details: { invoice_number: existing.invoice_number, tenant_code: existing.tenant_code, links_removed: links.rows.length, document_removed: documentRemoved, file_removed: fileRemoved },
    });
  } catch (_) {}
  return {
    deleted: true, id,
    invoice_number: existing.invoice_number,
    links_removed: links.rows.length,
    document_removed: documentRemoved,
    file_removed: fileRemoved,
  };
}

async function listInvoiceRegister(filters = {}) {
  const conditions = [];
  const values = [];
  let index = 1;

  if (filters.q) {
    conditions.push(
      `(invoice_number ILIKE $${index} OR COALESCE(tenant_name, '') ILIKE $${index} OR COALESCE(unit_label, '') ILIKE $${index} OR COALESCE(property_name, '') ILIKE $${index})`
    );
    values.push(`%${filters.q}%`);
    index++;
  }
  if (filters.invoice_type) {
    conditions.push(`invoice_type = $${index++}`);
    values.push(filters.invoice_type);
  }
  if (filters.status) {
    conditions.push(`status = $${index++}`);
    values.push(filters.status);
  }
  if (filters.tenant_code) {
    conditions.push(`tenant_code = $${index++}`);
    values.push(filters.tenant_code);
  }
  if (filters.house_paybill_number) {
    conditions.push(`house_paybill_number = $${index++}`);
    values.push(filters.house_paybill_number);
  }
  if (filters.unit_label) {
    conditions.push(`unit_label = $${index++}`);
    values.push(filters.unit_label);
  }
  if (filters.month) {
    conditions.push(`to_char(generated_at, 'YYYY-MM') = $${index++}`);
    values.push(filters.month);
  }
  if (filters.year) {
    conditions.push(`EXTRACT(YEAR FROM generated_at) = $${index++}`);
    values.push(filters.year);
  }
  if (filters.from) {
    conditions.push(`generated_at >= $${index++}::date`);
    values.push(filters.from);
  }
  if (filters.to) {
    conditions.push(`generated_at < ($${index++}::date + INTERVAL '1 day')`);
    values.push(filters.to);
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitNum = Math.min(Number(filters.limit) || 200, 500);
  const offsetNum = Math.max(Number(filters.offset) || 0, 0);

  const countRes = await query(
    `SELECT COUNT(*) AS total FROM invoice_register ${whereSql}`,
    values
  );

  const rowsRes = await query(
    `SELECT *, generated_at, move_out_date::text AS move_out_date
     FROM invoice_register
     ${whereSql}
     ORDER BY generated_at DESC, id DESC
     LIMIT $${index} OFFSET $${index + 1}`,
    [...values, limitNum, offsetNum]
  );

  return {
    records: rowsRes.rows.map(mapInvoiceRegisterRow),
    total: Number(countRes.rows[0].total || 0),
  };
}

async function listInvoiceRegisterMonthly() {
  const res = await query(
    `SELECT to_char(generated_at, 'YYYY-MM') AS month, invoice_type, COUNT(*) AS count
     FROM invoice_register
     GROUP BY 1, 2
     ORDER BY 1 DESC`
  );
  const byMonth = new Map();
  for (const r of res.rows) {
    const key = r.month;
    if (!byMonth.has(key)) {
      const [year, mon] = key.split('-').map(Number);
      byMonth.set(key, {
        month: key,
        year,
        label: new Date(year, mon - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
        counts: { rent: 0, maintenance: 0, penalty: 0, exit: 0, other: 0, total: 0 },
      });
    }
    const entry = byMonth.get(key);
    const type = r.invoice_type;
    const n = Number(r.count || 0);
    if (entry.counts[type] != null) entry.counts[type] += n;
    entry.counts.total += n;
  }
  return Array.from(byMonth.values());
}

async function markInvoiceRegister({ id, document_id, action } = {}) {
  let row = null;
  if (id != null) row = await getInvoiceRegister(id);
  else if (document_id != null) row = await getInvoiceRegisterByDocument(document_id);
  if (!row) return null;

  let downloaded = row.downloaded_at != null;
  let sent = row.sent_at != null;
  if (action === 'download') downloaded = true;
  if (action === 'send') sent = true;

  let status = 'Generated';
  if (downloaded && sent) status = 'Downloaded & Sent';
  else if (downloaded) status = 'Downloaded';
  else if (sent) status = 'Sent via WhatsApp';

  const res = await query(
    `UPDATE invoice_register SET
       status = $2,
       downloaded_at = CASE WHEN $3 THEN COALESCE(downloaded_at, NOW()) ELSE downloaded_at END,
       sent_at = CASE WHEN $4 THEN COALESCE(sent_at, NOW()) ELSE sent_at END,
       updated_at = NOW()
     WHERE id = $1
     RETURNING *, generated_at, move_out_date::text AS move_out_date`,
    [row.id, status, downloaded, sent]
  );
  return mapInvoiceRegisterRow(res.rows[0]);
}

// ─── Invoice Center payment linking (read outstanding, apply, reverse) ─────
// Allocation rules are NEVER changed here: this only mirrors each settled
// bucket onto matching outstanding register rows (oldest first) so invoices
// show Paid / Partially Paid. Tenant counters remain the system of record.

// Bucket -> register types. Dedicated types first; rent invoices bundle
// rent+arrears+garbage(+water fallback), per getRentInvoiceData.
const INVOICE_BUCKET_TYPES = {
  water: [['water'], ['rent']],
  maintenance: [['maintenance']],
  other: [['other']],
  rentFamily: [['rent']],
};

async function listOutstandingRegisterInvoices(tenantCode, run) {
  const q = runOrQuery(run,
    `SELECT ir.*, ir.generated_at
     FROM invoice_register ir
     WHERE ir.tenant_code = $1
       AND ir.invoice_type <> 'exit'
       AND COALESCE(ir.voided, false) = false
       AND COALESCE(ir.balance_due, ir.amount, 0) > 0
     ORDER BY ir.generated_at ASC NULLS LAST, ir.id ASC`,
    [tenantCode]
  );
  const res = await q;
  return res.rows.map(mapInvoiceRegisterRow);
}

// WATER-ONLY invoices: rows carrying NO rent/garbage/non-water component. The
// legacy "MONTHLY RENT & UTILITY" rows bundled rent + garbage + water into one
// total (notes: "This invoice also includes the applicable rent, garbage fee...")
// - counting them as water double-bills rent and garbage (which are charged in
// the rent cycle) and pulls previous billing periods into the current bill
// (SS6: 9,481 instead of 180; SB7/SB10: 8,740 instead of 360). Those bundled
// rows are excluded from every water figure; their rent/garbage parts live in
// the rent cycle and their water parts were carried as "waterbill" charges.
const WATER_ONLY_SQL = `COALESCE(rent_amount, 0) = 0
  AND COALESCE(garbage_fee, 0) = 0
  AND COALESCE(rent_arrears, 0) = 0
  AND COALESCE(garbage_arrears, 0) = 0
  AND COALESCE(other_arrears, 0) = 0`;

// Outstanding water-only invoices (unpaid/void-excluded), oldest first.
// `due_month` = the month whose rent payment settles the invoice
// (payment_month, falling back to the due date's month).
async function listOutstandingWaterInvoices(tenantCode, run) {
  // payable = the invoice_register twin's remaining balance when one exists, so
  // partial settlements (tracked on the register) are not re-charged in full.
  const res = await runOrQuery(run,
    `SELECT w.id, w.wtr_number, w.billing_month, w.payment_month,
            COALESCE(w.payment_month, to_char(w.due_date, 'YYYY-MM')) AS due_month,
            CASE WHEN ir.id IS NOT NULL AND COALESCE(ir.voided, false) = false
                 THEN GREATEST(0, COALESCE(ir.amount, 0) - COALESCE(ir.amount_paid, 0))
                 WHEN ir.id IS NOT NULL THEN 0
                 ELSE GREATEST(COALESCE(w.total_amount_payable, 0), COALESCE(w.total_amount, 0))
            END AS payable
     FROM water_invoices w
     LEFT JOIN invoice_register ir
       ON ir.invoice_number = w.wtr_number AND ir.invoice_type = 'water'
     WHERE (w.allocation_tenant_code = $1 OR (w.allocation_tenant_code IS NULL AND w.tenant_code = $1 AND w.tenancy_id IS NULL))
       AND w.status NOT IN ('Paid', 'Void')
       AND (ir.id IS NULL OR COALESCE(ir.voided, false) = false)
       AND ${WATER_ONLY_SQL.replace(/rent_amount/g, 'w.rent_amount').replace(/garbage_fee/g, 'w.garbage_fee').replace(/rent_arrears/g, 'w.rent_arrears').replace(/garbage_arrears/g, 'w.garbage_arrears').replace(/other_arrears/g, 'w.other_arrears')}
     ORDER BY w.created_at ASC, w.id ASC`,
    [tenantCode]);
  return res.rows;
}

// Metered-water outstanding on the water_invoices register (water-only rows).
// Mirrors the approve-side query so the parse preview and the actual allocation
// agree on what water is owed (the auto-retrieved GEHPM-WTR rows).
async function getWaterInvoiceOutstanding(tenantCode, run) {
  const rows = await listOutstandingWaterInvoices(tenantCode, run);
  return rows.reduce((s, w) => s + Number(w.payable || 0), 0);
}

function splitAllocForLinking(allocation, paymentType) {
  const num = (v) => Number(v || 0);
  const get = (k) => (allocation ? num(allocation[k]) : 0);
  if (paymentType === 'deposit') {
    return [{ bucket: 'deposit', amount: get('depositSettled') }];
  }
  // ONLY metered water settles water invoices. New snapshots carry the exact
  // split; legacy snapshots without it keep their historical linking amount so
  // deletion reversal stays exact until a scoped correction rewrites them.
  const waterForInvoices = allocation && Number.isFinite(Number(allocation.waterInvoiceSettled))
    ? Number(allocation.waterInvoiceSettled)
    : get('waterSettled');
  return [
    { bucket: 'water', amount: waterForInvoices },
    { bucket: 'maintenance', amount: get('maintenanceSettled') },
    { bucket: 'other', amount: get('otherSettled') },
    {
      bucket: 'rentFamily',
      amount: get('arrearsSettled') + get('rentSettled') + get('garbageFeeSettled'),
    },
  ];
}

async function applyPaymentToInvoices(payment, allocation, tenant, run) {
  const tenantCode = payment.tenant_code || payment.tenant_id;
  if (!tenantCode || !allocation) return [];
  const applied = [];
  const outstanding = await listOutstandingRegisterInvoices(tenantCode, run);
  if (!outstanding.length) return applied;
  const byType = {};
  for (const inv of outstanding) {
    const t = String(inv.invoice_type || 'other');
    (byType[t] = byType[t] || []).push(inv);
  }
  const buckets = splitAllocForLinking(allocation, payment.payment_type);
  for (const { bucket, amount } of buckets) {
    let remaining = Number(amount || 0);
    if (!(remaining > 0)) continue;
    const typeGroups = INVOICE_BUCKET_TYPES[bucket] || [];
    for (const types of typeGroups) {
      if (!(remaining > 0)) break;
      for (const t of types) {
        if (!(remaining > 0)) break;
        for (const inv of (byType[t] || [])) {
          if (!(remaining > 0)) break;
          if (inv._consumed) continue;
          // Voided water invoices never absorb payments.
          if (t === 'water' && inv._voidChecked !== true) {
            inv._voidChecked = true;
            try {
              const chk = await runOrQuery(run,
                `SELECT status FROM water_invoices WHERE wtr_number = $1 LIMIT 1`,
                [inv.invoice_number]
              );
              if (chk.rows[0] && String(chk.rows[0].status || '') === 'Void') continue;
            } catch (_) {}
          }
          const balance = Number(inv.balance_due ?? inv.amount ?? 0) - Number(inv._applied || 0);
          if (!(balance > 0)) continue;
          const apply = Math.min(balance, remaining);
          inv._applied = Number(inv._applied || 0) + apply;
          remaining = Math.max(0, remaining - apply);
          applied.push({ invoice_id: inv.id, amount: apply });
        }
      }
    }
  }
  for (const a of applied) {
    await runOrQuery(run,
      `UPDATE invoice_register
       SET amount_paid = COALESCE(amount_paid, 0) + $2,
           balance_due = COALESCE(amount, 0) - (COALESCE(amount_paid, 0) + $2),
           last_payment_id = $3, updated_at = NOW()
       WHERE id = $1`,
      [a.invoice_id, a.amount, payment.id]
    );
    await runOrQuery(run,
      `INSERT INTO invoice_payment_links (invoice_id, payment_id, amount)
       VALUES ($1, $2, $3)
       ON CONFLICT (invoice_id, payment_id) DO UPDATE SET amount = invoice_payment_links.amount + EXCLUDED.amount`,
      [a.invoice_id, payment.id, a.amount]
    );
  }
  return applied;
}

// Exact reversal of the above (called from payment deletion, same tx).
async function reverseInvoiceLinks(paymentId, run) {
  const res = await runOrQuery(run, `SELECT * FROM invoice_payment_links WHERE payment_id = $1`, [paymentId]);
  // Captured BEFORE the links are deleted below - the water-status sync matches
  // on these ids once the link rows are gone.
  const linkedInvoiceIds = res.rows.map((r) => r.invoice_id).filter((v) => v != null);
  for (const link of res.rows) {
    await runOrQuery(run, `DELETE FROM invoice_payment_links WHERE id = $1`, [link.id]);
    await runOrQuery(run,
      `UPDATE invoice_register SET
         amount_paid = GREATEST(0, COALESCE(amount_paid, 0) - $2),
         last_payment_id = (SELECT payment_id FROM invoice_payment_links WHERE invoice_id = $1 ORDER BY id DESC LIMIT 1),
         updated_at = NOW()
       WHERE id = $1`,
      [link.invoice_id, Number(link.amount || 0)]
    );
    await runOrQuery(run,
      `UPDATE invoice_register SET balance_due = COALESCE(amount, 0) - COALESCE(amount_paid, 0) WHERE id = $1`,
      [link.invoice_id]
    );
  }
  // Keep the water_invoices register in sync: a settled water invoice flips to
  // Paid on approval (step 6), so on deletion reopen it when its balance came
  // back (SB10 GEHPM-WTR-202610-000118 stayed Paid after payment 5404 was
  // deleted - the tenant then owed 360 water the allocation would never settle).
  if (linkedInvoiceIds.length) {
    await runOrQuery(run,
      `UPDATE water_invoices w
       SET status = CASE WHEN COALESCE(ir.amount, 0) - COALESCE(ir.amount_paid, 0) > 0 THEN 'Sent' ELSE 'Paid' END,
           updated_at = NOW()
       FROM invoice_register ir
       WHERE ir.invoice_number = w.wtr_number
         AND ir.invoice_type = 'water'
         AND ir.id = ANY($1::int[])`,
      [linkedInvoiceIds]
    ).catch(() => {});
  }
  return res.rows.length;
}

async function resetTestReceipts() {
  await query(`UPDATE receipt_counters SET next_number = 1 WHERE prefix = 'GHPM-TEST'`);
}

async function applyCreditBalance(tenantCode, amount, target, opts = {}) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const available = Number(tenant.credit_balance || 0);
  if (amount <= 0 || amount > available) return null;

  const newCredit = available - amount;
  const patch = { credit_balance: newCredit };
  let description = '';
  let paymentType = 'rent';

  switch (target) {
    case 'rent': {
      const rentAmount = Number(tenant.rent_amount || 0);
      const rentPaid = Number(tenant.rent_paid_this_month || 0);
      const newRentPaid = Math.min(rentAmount, rentPaid + amount);
      patch.rent_paid_this_month = newRentPaid;
      description = `Credit applied to rent: KES ${amount}`;
      paymentType = 'rent';
      break;
    }
    case 'penalty': {
      const pending = await listPendingPenalties(tenantCode);
      let remaining = amount;
      for (const p of pending) {
        if (remaining <= 0) break;
        const settle = Math.min(p.amount, remaining);
        if (settle >= p.amount) {
          await query(`UPDATE penalties SET status = 'Paid', paid_date = CURRENT_DATE, updated_at = NOW() WHERE id = $1`, [p.id]);
        }
        remaining -= settle;
      }
      description = `Credit applied to penalties: KES ${amount}`;
      paymentType = 'penalty';
      break;
    }
    case 'garbage': {
      const garbagePaid = Number(tenant.garbage_fee_paid || 0);
      const garbageAmount = Number(tenant.garbage_fee_amount || 0);
      const newGarbagePaid = Math.min(garbageAmount, garbagePaid + amount);
      patch.garbage_fee_paid = newGarbagePaid;
      description = `Credit applied to garbage fee: KES ${amount}`;
      paymentType = 'garbage';
      break;
    }
    case 'deposit': {
      const depositPaid = Number(tenant.deposit_paid || 0);
      const depositAmount = Number(tenant.deposit_amount || 0);
      const newDepositPaid = Math.min(depositAmount, depositPaid + amount);
      patch.deposit_paid = newDepositPaid;
      description = `Credit applied to deposit: KES ${amount}`;
      paymentType = 'deposit';
      break;
    }
    default:
      return null;
  }

  await updateTenant(tenantCode, patch);

  const creditReceiptNumber = await generateReceiptNumber();

  await query(
    `INSERT INTO payments (tenant_code, amount, mpesa_reference, status, payment_date, notes, payment_type, receipt_number)
     VALUES ($1, $2, $3, 'Approved', CURRENT_DATE, $4, $5, $6)`,
    [tenantCode, amount, `CREDIT-${Date.now()}`, description, paymentType, creditReceiptNumber]
  );

  const reason = opts && opts.reason ? String(opts.reason).trim().slice(0, 500) : null;
  const actor = opts && opts.actor ? String(opts.actor).trim() : null;
  await query(
    `INSERT INTO credit_allocations (tenant_code, amount, target, reason, approved_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [tenantCode, amount, target, reason, actor]
  );

  return { creditBalance: newCredit, target, amount, description, reason, approvedBy: actor };
}

async function logLedgerEntry(tenantCode, type, amount, description) {
  // Ledger adjustments are financial records too: same tenancy validation,
  // same origin tracking — never a raw INSERT.
  const row = await createPayment({
    tenant_id: tenantCode,
    amount,
    mpesa_reference: `LEDGER-${String(type || 'adj').toUpperCase()}-${Date.now()}`,
    notes: description,
    status: 'Approved',
    payment_type: 'rent',
    source: 'ledger_adjustment',
  });
  if (row && row.error) {
    console.error(`[Ledger] entry rejected for ${tenantCode}: ${row.error}`);
    return null;
  }
  try {
    await logAudit({
      actor: 'system', action: 'ledger_entry', entityType: 'payment',
      entityId: String(row.id), details: { type, amount, description },
    });
  } catch (_) {}
  return row;
}

function mapPendingOverpaymentRow(r) {
  return {
    ...r,
    payment_amount: Number(r.payment_amount || 0),
    overpayment_amount: Number(r.overpayment_amount || 0),
    payment_date: r.payment_date ? String(r.payment_date).slice(0, 10) : null,
    created_at: r.created_at,
    resolved_at: r.resolved_at,
  };
}

async function createPendingOverpayment({ payment, tenant, overpayment }) {
  if (!payment || !tenant) return null;
  const numOverpayment = Number(overpayment);
  if (!(numOverpayment > 0)) return null;
  const res = await query(
    `INSERT INTO pending_overpayments
       (tenant_code, tenant_name, property_name, unit_code, payment_id, payment_amount,
        overpayment_amount, receipt_number, transaction_reference, payment_date, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'Pending Allocation')
     RETURNING *`,
    [
      tenant.tenant_code,
      String(tenant.name || 'Tenant').trim().slice(0, 128),
      String(tenant.property_name || 'General').trim().slice(0, 128),
      String(tenant.unit_label || tenant.tenant_code || '').trim().slice(0, 64),
      payment.id,
      Number(payment.amount || 0),
      numOverpayment,
      payment.receipt_number || null,
      payment.mpesa_reference || null,
      payment.payment_date || new Date().toISOString().slice(0, 10),
    ]
  );
  return mapPendingOverpaymentRow(res.rows[0]);
}

async function getPendingOverpayment(id) {
  const res = await query(`SELECT * FROM pending_overpayments WHERE id = $1`, [id]);
  return res.rows[0] ? mapPendingOverpaymentRow(res.rows[0]) : null;
}

async function listPendingOverpayments(filters = {}) {
  const params = [];
  let q = `SELECT * FROM pending_overpayments WHERE 1=1`;
  if (filters.status) {
    params.push(filters.status);
    q += ` AND status = $${params.length}`;
  }
  q += ` ORDER BY created_at DESC, id DESC`;
  const res = await query(q, params);
  return res.rows.map(mapPendingOverpaymentRow);
}

/**
 * Skip / Resolve Later: approve (already done) and record the excess as a
 * Pending Overpayment Allocation so it is never silently ignored.
 */
async function skipOverpayment(paymentId, overpayment, actor) {
  const payment = await findPaymentById(paymentId);
  if (!payment) return null;
  const tenant = await getTenant(payment.tenant_id || payment.tenant_code);
  if (!tenant) return null;

  const numOverpayment = Number(overpayment) > 0
    ? Number(overpayment)
    : Number(payment.overpayment_amount || 0);
  if (!(numOverpayment > 0)) return null;

  const record = await createPendingOverpayment({ payment, tenant, overpayment: numOverpayment });
  await logAudit({
    actor,
    action: 'overpayment_skipped',
    entityType: 'tenant',
    entityId: tenant.tenant_code,
    details: { payment_id: payment.id, overpayment: numOverpayment },
  });
  return { record, tenant, payment };
}

/**
 * Resolve a pending overpayment record: Allocate to Advance Rent or Move to
 * Credit Balance. Auto-updates tenant balances so dashboards/statements/reports
 * reflect the resolution immediately.
 */
async function resolvePendingOverpayment(id, choice, months, actor) {
  const record = await getPendingOverpayment(id);
  if (!record) return null;
  if (record.status === 'Resolved') return { alreadyResolved: true, record };

  const tenant = await getTenant(record.tenant_code);
  if (!tenant) return null;

  let result;
  if (choice === 'advance_rent') {
    result = await allocateAdvanceRent(record.tenant_code, record.overpayment_amount, months, record.payment_id);
  } else if (choice === 'credit_balance') {
    result = await allocateCreditBalance(record.tenant_code, record.overpayment_amount);
  } else {
    return null;
  }

  await query(
    `UPDATE pending_overpayments SET status = 'Resolved', resolution_type = $2, resolved_at = NOW(), resolved_by = $3, updated_at = NOW() WHERE id = $1`,
    [id, choice, actor || null]
  );

  await logAudit({
    actor,
    action: 'overpayment_resolved',
    entityType: 'tenant',
    entityId: record.tenant_code,
    details: { pending_id: id, payment_id: record.payment_id, choice, overpayment: record.overpayment_amount, months: months || null },
  });

  const updatedRecord = await getPendingOverpayment(id);
  return { record: updatedRecord, result, tenant };
}

/**
 * Record an action in the audit trail (e.g. overpayment resolution, credit apply).
 */
async function logAudit({ actor, action, entityType, entityId, details }) {
  await query(
    `INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [actor ?? null, action, entityType ?? null, entityId ?? null, details != null ? JSON.stringify(details) : null]
  );
}

async function listAuditLog(entityType, entityId, limit = 100) {

  const params = [];
  let q = `SELECT * FROM audit_log WHERE 1=1`;
  if (entityType) {
    params.push(entityType);
    q += ` AND entity_type = $${params.length}`;
  }
  if (entityId) {
    params.push(entityId);
    q += ` AND entity_id = $${params.length}`;
  }
  params.push(limit);
  q += ` ORDER BY created_at DESC LIMIT $${params.length}`;
  const res = await query(q, params);
  return res.rows;
}

// ===========================================================================
// DASHBOARD — single source of truth for the Rental Command Center.
// The metric counts/amounts and the drilldown lists a card opens share the
// exact same WHERE predicates (DASH below), so a card can never disagree with
// its own list. Everything is derived from rent records + due dates — never
// from the possibly-stale tenants.status column. All interpolated dates are
// server-generated ISO strings (never user input).
// ===========================================================================

const DASH_TODAY = () => new Date().toISOString().slice(0, 10);
const DASH_ADD_DAYS = (isoDate, days) => {
  const d = new Date(isoDate + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const DASH_MONTH_LABEL = (ym) => {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const [y, m] = String(ym).split('-');
  return `${months[Number(m) - 1] || ''} ${y}`;
};

// Units under a live RESERVED booking are not vacant — same rule the
// per-building dashboards apply (routes/houses.js).
const DASH_NOT_RESERVED = `
  NOT EXISTS (
    SELECT 1 FROM future_tenancies ft
    WHERE ft.status = 'RESERVED'
      AND ft.house_paybill = t.house_paybill_number
      AND LOWER(TRIM(COALESCE(ft.unit_label, ''))) <> ''
      AND LOWER(TRIM(COALESCE(ft.unit_label, ''))) = LOWER(TRIM(COALESCE(t.unit_label, t.tenant_code, '')))
  )`;

const DASH_UNIT_DISPLAY = `COALESCE(NULLIF(TRIM(t.unit_label), ''), t.tenant_code)`;

// Per-tenant balance components — mirrors the tenant-profile balance formula
// (routes/tenants.js GET /:id/profile): arrears + unpaid current rent +
// pending penalties + garbage/water shortfalls. Deposits, agreement fees,
// credit balances and advance rent are deliberately EXCLUDED — allocation
// rules keep them out of rent arrears.
const DASH_BALANCE_COMPONENTS = `
  t.arrears AS arrears_bf,
  GREATEST(0, t.rent_amount - t.rent_paid_this_month) AS unpaid_rent,
  (SELECT COALESCE(SUM(pen.amount), 0) FROM penalties pen
    WHERE pen.tenant_code = t.tenant_code AND pen.status = 'Pending') AS penalties_pending,
  GREATEST(0, t.garbage_fee_amount - t.garbage_fee_paid) AS garbage_due,
  GREATEST(0, t.water_charge_amount - t.water_charge_paid) AS water_due`;

const DASH = {
  occupied: `t.status <> 'Vacant'`,
  vacant: () => `t.status = 'Vacant' AND ${DASH_NOT_RESERVED}`,
  // Overdue = carried B/F arrears OR current-cycle rent still unpaid after
  // its due date. Partial payments shrink the overdue rent immediately; a
  // fully cleared balance (and no other overdue amount) drops the unit off.
  overdue: (today) => `t.status <> 'Vacant' AND (t.arrears > 0 OR (t.rent_paid_this_month < t.rent_amount AND t.rent_due_date < '${today}'))`,
  // Rent falling due in the next 7 days (today through +7) that is not fully paid.
  due7: (today, limit) => `t.status <> 'Vacant' AND t.rent_due_date >= '${today}' AND t.rent_due_date <= '${limit}' AND t.rent_paid_this_month < t.rent_amount`,
};

function dashBalanceOf(r) {
  return Number(r.arrears_bf || 0) + Number(r.unpaid_rent || 0) + Number(r.penalties_pending || 0) +
    Number(r.garbage_due || 0) + Number(r.water_due || 0);
}

// When did this account start being overdue? The current cycle's due date if
// it has already passed; otherwise the arrears came from the previous closed
// cycle (rollover advances rent_due_date one month at a time), so anchor one
// month back. Derived entirely from rent_due_date in the database.
function dashOverdueAnchor(dueDateIso, today) {
  if (!dueDateIso) return null;
  const due = String(dueDateIso).slice(0, 10);
  if (due <= today) return due;
  const d = new Date(due + 'T12:00:00Z');
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
}

function dashDaysBetween(fromIso, toIso) {
  if (!fromIso) return 0;
  return Math.max(0, Math.round((new Date(toIso + 'T12:00:00Z') - new Date(fromIso + 'T12:00:00Z')) / 86400000));
}

// ── House collection position ────────────────────────────────────────────────
// Overall financial collection performance of ONE house for a billing period,
// computed LIVE from the existing billing/invoice/payment records — nothing is
// stored or entered manually, so every charge edit and every payment
// (record/approve/delete/allocation) is reflected on the next request.
//
// EXPECTED = all legitimate charges raised for the period:
//   rent (current occupancies covering the period; mid-period joiners use
//   their recorded first-billing charge) + new-tenant deposits raised in the
//   period + water (metered invoices for the period, else flat monthly
//   charges) + garbage + penalties invoiced in the period + maintenance
//   (work-order costs) charged to the period + exit-invoice charges raised in
//   the period (final rent + deduction lines; carried-forward arrears from
//   earlier periods are deliberately excluded to avoid double counting).
//
// COLLECTED = every approved payment for the house in the period, regardless
//   of category — the SAME period predicate the Collection Report uses
//   (billing_period, with payment_date fallback for legacy rows).
async function getHouseCollectionPosition(houseId, period) {
  const labels = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  const cur = new Date().toISOString().slice(0, 7);
  const p = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(period || '')) ? String(period) : cur;
  const [py, pm] = p.split('-').map(Number);
  const periodStart = `${p}-01`;
  const periodEnd = `${pm === 12 ? py + 1 : py}-${String(pm === 12 ? 1 : pm + 1).padStart(2, '0')}-01`; // exclusive

  // ── Expected: rent + garbage + flat water (occupancies covering period) ──
  const occ = await query(
    `SELECT rent_amount, garbage_fee_amount, water_charge_amount,
            move_in_date::text AS move_in_date, first_billing_method, first_billing_charge
       FROM tenants
      WHERE house_paybill_number = $1
        AND status <> 'Vacant'
        AND COALESCE(TRIM(name), '') <> ''
        AND (move_in_date IS NULL OR move_in_date < $2)`,
    [houseId, periodEnd]
  );
  let rentExpected = 0;
  let garbageExpected = 0;
  let flatWater = 0;
  for (const t of occ.rows) {
    const joinedInPeriod = t.move_in_date && String(t.move_in_date) >= periodStart && String(t.move_in_date) < periodEnd;
    if (joinedInPeriod && t.first_billing_method != null && t.first_billing_charge != null) {
      rentExpected += Number(t.first_billing_charge); // recorded prorated/waived first charge
    } else {
      rentExpected += Number(t.rent_amount || 0);
    }
    garbageExpected += Number(t.garbage_fee_amount || 0);
    flatWater += Number(t.water_charge_amount || 0);
  }

  // New-tenant deposits raised during the period (paid or not).
  const dep = await query(
    `SELECT COALESCE(SUM(deposit_amount), 0)::float8 AS total FROM tenants
      WHERE house_paybill_number = $1 AND move_in_date >= $2 AND move_in_date < $3`,
    [houseId, periodStart, periodEnd]
  );
  const depositsExpected = Number(dep.rows[0].total || 0);

  // Water: metered invoices raised for the period win; else flat monthly charges.
  const winv = await query(
    `SELECT COALESCE(SUM(total_amount), 0)::float8 AS total, COUNT(*)::int AS n
       FROM water_invoices WHERE house_paybill_number = $1 AND billing_month = $2`,
    [houseId, p]
  );
  const waterExpected = Number(winv.rows[0].n) > 0 ? Number(winv.rows[0].total) : flatWater;

  // Penalties invoiced during the period.
  const pen = await query(
    `SELECT COALESCE(SUM(pe.amount), 0)::float8 AS total
       FROM penalties pe JOIN tenants t ON t.tenant_code = pe.tenant_code
      WHERE t.house_paybill_number = $1 AND pe.invoice_date >= $2 AND pe.invoice_date < $3`,
    [houseId, periodStart, periodEnd]
  );
  const penaltiesExpected = Number(pen.rows[0].total || 0);

  // Maintenance (work-order costs) charged to the period.
  const mc = await query(
    `SELECT COALESCE(SUM(mc.total_cost), 0)::float8 AS total
       FROM maintenance_charges mc JOIN work_orders wo ON wo.id = mc.work_order_id
      WHERE wo.house_paybill_number = $1 AND mc.charge_month = $2`,
    [houseId, p]
  );
  const maintenanceExpected = Number(mc.rows[0].total || 0);

  // Exit invoices raised during the period: final rent charged + deduction
  // lines. Carried-forward arrears (outstanding_balance) is NOT counted —
  // it was raised in an earlier period. Cancelled exits (Cancel Exit /
  // Reinstate Tenancy) are excluded: their settlement is void.
  const ex = await query(
    `SELECT rent_charged_amount, lines FROM exit_invoices
      WHERE house_paybill_number = $1 AND move_out_date >= $2 AND move_out_date < $3
        AND exit_cancelled_at IS NULL`,
    [houseId, periodStart, periodEnd]
  );
  let exitRent = 0;
  let exitLines = 0;
  for (const e of ex.rows) {
    exitRent += Number(e.rent_charged_amount || 0);
    let lines = e.lines;
    try { if (typeof lines === 'string') lines = JSON.parse(lines); } catch (_) { lines = []; }
    for (const l of Array.isArray(lines) ? lines : []) exitLines += Number(l.amount || 0);
  }

  const expectedBy = {
    rent: Math.round(rentExpected),
    deposits: Math.round(depositsExpected),
    water: Math.round(waterExpected),
    garbage: Math.round(garbageExpected),
    penalties: Math.round(penaltiesExpected),
    maintenance: Math.round(maintenanceExpected),
    exit_charges: Math.round(exitRent + exitLines),
  };
  const expected = Object.values(expectedBy).reduce((s, v) => s + v, 0);

  // ── Collected: every approved payment in the period (any category) ──────
  // Same predicate as the Collection Report: billing_period first, with a
  // payment_date fallback for legacy rows that never got a billing period.
  const periodPredicate = `(p.billing_period = $2 OR (p.billing_period IS NULL AND p.payment_date >= $3 AND p.payment_date < $4))`;
  const col = await query(
    `SELECT COALESCE(SUM(p.amount), 0)::float8 AS total
       FROM payments p JOIN tenants t ON t.tenant_code = p.tenant_code
      WHERE t.house_paybill_number = $1 AND p.status = 'Approved'
        AND ${periodPredicate}`,
    [houseId, p, periodStart, periodEnd]
  );
  const collected = Number(col.rows[0].total || 0);

  const colByType = await query(
    `SELECT COALESCE(NULLIF(p.payment_type, ''), 'other') AS type, COALESCE(SUM(p.amount), 0)::float8 AS total
       FROM payments p JOIN tenants t ON t.tenant_code = p.tenant_code
      WHERE t.house_paybill_number = $1 AND p.status = 'Approved'
        AND ${periodPredicate}
      GROUP BY 1 ORDER BY 2 DESC`,
    [houseId, p, periodStart, periodEnd]
  );

  const remaining = expected - collected;
  const percent = expected > 0 ? Math.round((collected / expected) * 1000) / 10 : 0;

  return {
    period: p,
    period_label: `${labels[pm - 1]} ${py}`,
    expected,
    expected_by: expectedBy,
    collected,
    collected_by_type: colByType.rows.map((r) => ({ type: r.type, amount: Math.round(Number(r.total)) })),
    remaining,
    over_collected: remaining < 0,
    percent,
  };
}

async function getDashboardMetrics() {
  const today = DASH_TODAY();
  const monthStart = today.slice(0, 8) + '01';
  const due7Limit = DASH_ADD_DAYS(today, 7);
  const period = today.slice(0, 7);
  const corrections = await getFinalOutstandingCorrections(period);

  // One pass over tenants: every card count uses the shared DASH predicates.
  const tenantStats = await query(`
    SELECT
      COUNT(*) FILTER (WHERE t.status <> 'Vacant') AS total,
      COUNT(*) FILTER (WHERE t.status = 'Active') AS active,
      COUNT(*) FILTER (WHERE ${DASH.vacant()}) AS vacant,
      COUNT(*) FILTER (WHERE ${DASH.overdue(today)}) AS overdue,
      COUNT(*) FILTER (WHERE ${DASH.due7(today, due7Limit)}) AS due_7d
    FROM tenants t
  `);

  // Collected (MTD) / pending payments — single-table aggregates over
  // payments rows, so no join can duplicate a row. Approved payments are
  // counted exactly once at their recorded payment date.
  const paymentStats = await query(`
    SELECT
      COALESCE(SUM(amount) FILTER (WHERE status = 'Approved' AND payment_date >= $1), 0) AS revenue_mtd,
      COALESCE(SUM(amount) FILTER (WHERE status = 'Pending'), 0) AS pending_amount,
      COUNT(*) FILTER (WHERE status = 'Pending') AS pending_count,
      COUNT(*) FILTER (WHERE status = 'Approved') AS paid_count
    FROM payments
  `, [monthStart]);

  // Arrears + collection progress in one pass over occupied units.
  // Collection progress (per tenant's current billing cycle, the system's
  // billing convention = month of rent_due_date):
  //   expected   = SUM(rent_amount)
  //   collected  = SUM(LEAST(rent_amount, rent_paid_this_month))
  //   outstanding= expected - collected  (identically = SUM(GREATEST(0, ...)))
  //   percent    = collected / expected * 100
  const arrearsStats = await query(`
    SELECT
      COALESCE(SUM(t.arrears), 0) AS arrears_bf,
      COALESCE(SUM(GREATEST(0, t.rent_amount - t.rent_paid_this_month)), 0) AS unpaid_rent,
      COALESCE(SUM(GREATEST(0, t.garbage_fee_amount - t.garbage_fee_paid)), 0) AS garbage_shortfall,
      COALESCE(SUM(GREATEST(0, t.water_charge_amount - t.water_charge_paid)), 0) AS water_shortfall,
      COALESCE(SUM(t.rent_amount), 0) AS expected,
      COALESCE(SUM(LEAST(t.rent_amount, t.rent_paid_this_month)), 0) AS collected,
      COALESCE((SELECT SUM(pen.amount) FROM penalties pen
                JOIN tenants tp ON tp.tenant_code = pen.tenant_code
                WHERE pen.status = 'Pending' AND tp.status <> 'Vacant'), 0) AS penalties_pending
    FROM tenants t
    WHERE t.status <> 'Vacant'
  `);

  const msgStats = await query(`
    SELECT COUNT(*) AS messages_today
    FROM message_logs
    WHERE logged_at::date = $1::date
  `, [today]);

  const ts = tenantStats.rows[0];
  const ps = paymentStats.rows[0];
  const ms = msgStats.rows[0];
  const as = arrearsStats.rows[0];
  const occupiedCodes = await query(`SELECT tenant_code FROM tenants WHERE status <> 'Vacant'`);

  const arrearsBf = Number(as.arrears_bf);
  const unpaidRent = Number(as.unpaid_rent);
  const penaltiesPending = Number(as.penalties_pending);
  const garbageShortfall = Number(as.garbage_shortfall);
  const waterShortfall = Number(as.water_shortfall);
  const baseTotal = arrearsBf + unpaidRent + penaltiesPending + garbageShortfall + waterShortfall;
  // Total outstanding = the same evidence-gated final balance used by the
  // profile and enhanced report. Deposits, agreement fees and receipts remain
  // untouched; scoped corrections are surfaced as their own component.
  let totalArrears = 0;
  let correctionAdjustment = 0;
  const appliedCorrections = [];
  for (const row of occupiedCodes.rows) {
    const ctx = corrections.get(row.tenant_code);
    if (!ctx) continue;
    totalArrears += ctx.final_outstanding;
    correctionAdjustment += ctx.adjustment_total;
    if (ctx.adjustments.length) appliedCorrections.push({
      tenant_code: ctx.tenant_code,
      receipt_number: ctx.evidence.receipt_number || null,
      adjustments: ctx.adjustments,
    });
  }
  if (!occupiedCodes.rows.length) totalArrears = baseTotal;

  const expected = Number(as.expected);
  const collected = Number(as.collected);
  const outstandingBeforeCorrection = expected - collected;
  const outstanding = Number((outstandingBeforeCorrection + correctionAdjustment).toFixed(2));
  const percent = expected > 0 ? Math.round((collected / expected) * 1000) / 10 : 0;

  return {
    tenants: {
      total_tenants: parseInt(ts.total, 10) || 0,
      active_tenants: parseInt(ts.active, 10) || 0,
      vacant_units: parseInt(ts.vacant, 10) || 0,
      overdue_tenants: parseInt(ts.overdue, 10) || 0,
      due_7d: parseInt(ts.due_7d, 10) || 0,
    },
    revenue: {
      revenue_mtd: Number(ps.revenue_mtd),
      pending_amount: Number(ps.pending_amount),
      pending_count: parseInt(ps.pending_count, 10) || 0,
      paid_count: parseInt(ps.paid_count, 10) || 0,
      total_arrears: totalArrears,
      total_arrears_before_correction: baseTotal,
      correction_adjustment: correctionAdjustment,
      applied_corrections: appliedCorrections,
      arrears_breakdown: {
        arrears_bf: arrearsBf,
        unpaid_rent: unpaidRent,
        penalties: penaltiesPending,
        garbage: garbageShortfall,
        water: waterShortfall,
        corrections: correctionAdjustment,
      },
    },
    collection: {
      period,
      period_label: DASH_MONTH_LABEL(period),
      expected,
      collected,
      outstanding,
      outstanding_before_correction: outstandingBeforeCorrection,
      correction_adjustment: correctionAdjustment,
      percent,
    },
    messages_today: parseInt(ms.messages_today, 10) || 0,
  };
}

// The list a dashboard card opens. Same predicates as getDashboardMetrics —
// the count on the card is always the row count (or the sum) returned here.
async function getDashboardDrilldown(kind) {
  const today = DASH_TODAY();
  const monthStart = today.slice(0, 8) + '01';
  const due7Limit = DASH_ADD_DAYS(today, 7);
  const period = today.slice(0, 7);
  const generatedAt = new Date().toISOString();
  const corrections = await getFinalOutstandingCorrections(period);
  const finalBalanceOf = (r) => {
    const ctx = r?.tenant_code ? corrections.get(r.tenant_code) : null;
    return ctx ? ctx.final_outstanding : dashBalanceOf(r);
  };
  const finalAdjustmentOf = (r) => {
    const ctx = r?.tenant_code ? corrections.get(r.tenant_code) : null;
    return ctx ? ctx.adjustment_total : 0;
  };

  if (kind === 'vacant') {
    const res = await query(`
      SELECT t.tenant_code, t.property_name, t.unit_label, t.house_paybill_number,
             ${DASH_UNIT_DISPLAY} AS unit_display
      FROM tenants t
      WHERE ${DASH.vacant()}
      ORDER BY t.property_name NULLS LAST, unit_display`);
    return {
      kind, generated_at: generatedAt,
      totals: { units: res.rows.length },
      rows: res.rows,
    };
  }

  if (kind === 'overdue') {
    const res = await query(`
      SELECT t.tenant_code, t.name, t.property_name, t.status,
             ${DASH_UNIT_DISPLAY} AS unit_display,
             t.rent_due_date::text AS rent_due_date,
             t.rent_amount, t.rent_paid_this_month,
             ${DASH_BALANCE_COMPONENTS}
      FROM tenants t
      WHERE ${DASH.overdue(today)}
      ORDER BY (t.arrears + GREATEST(0, t.rent_amount - t.rent_paid_this_month)) DESC,
               t.property_name NULLS LAST, t.name`);
    const rows = res.rows.map((r) => {
      const anchor = dashOverdueAnchor(r.rent_due_date, today);
      return {
        ...r,
        overdue_rent: Number(r.arrears_bf || 0) + Number(r.unpaid_rent || 0),
        outstanding_balance: finalBalanceOf(r),
        balance_before_correction: dashBalanceOf(r),
        correction_adjustment: finalAdjustmentOf(r),
        overdue_since: anchor,
        overdue_days: dashDaysBetween(anchor, today),
      };
    });
    return {
      kind, generated_at: generatedAt,
      totals: {
        units: rows.length,
        overdue_rent: rows.reduce((s, r) => s + r.overdue_rent, 0),
        outstanding: rows.reduce((s, r) => s + r.outstanding_balance, 0),
      },
      rows,
    };
  }

  if (kind === 'due7') {
    const res = await query(`
      SELECT t.tenant_code, t.name, t.property_name,
             ${DASH_UNIT_DISPLAY} AS unit_display,
             t.rent_due_date::text AS rent_due_date,
             t.rent_amount, t.rent_paid_this_month,
             GREATEST(0, t.rent_amount - t.rent_paid_this_month) AS amount_due
      FROM tenants t
      WHERE ${DASH.due7(today, due7Limit)}
      ORDER BY t.rent_due_date, t.property_name NULLS LAST, t.name`);
    const rows = res.rows.map((r) => ({
      ...r,
      amount_due_before_correction: Number(r.amount_due || 0),
      amount_due: finalBalanceOf(r),
      correction_adjustment: finalAdjustmentOf(r),
    }));
    return {
      kind, generated_at: generatedAt,
      totals: {
        units: rows.length,
        amount_due: rows.reduce((s, r) => s + Number(r.amount_due || 0), 0),
      },
      rows,
    };
  }

  if (kind === 'pending') {
    // Unapproved payment records (payments.status = 'Pending'). Unpaid rent
    // obligations are NOT here — those live under Total Arrears (the system's
    // existing definitions: a record becomes Approved on approval, leaves the
    // list on approval or deletion).
    const res = await query(`
      SELECT p.id, p.amount AS paid_amount, p.payment_date::text AS payment_date,
             p.mpesa_reference, p.payment_type, p.notes, p.recorded_at::text AS recorded_at,
             t.tenant_code, t.name, t.property_name,
             ${DASH_UNIT_DISPLAY} AS unit_display,
             ${DASH_BALANCE_COMPONENTS}
      FROM payments p
      LEFT JOIN tenants t ON t.tenant_code = p.tenant_code
      WHERE p.status = 'Pending'
      ORDER BY p.recorded_at DESC NULLS LAST, p.id DESC`);
    const rows = res.rows.map((r) => {
      const expected = finalBalanceOf(r); // tenant obligation after scoped corrections
      const paid = Number(r.paid_amount || 0);
      return {
        ...r,
        expected_amount: expected,
        expected_amount_before_correction: dashBalanceOf(r),
        correction_adjustment: finalAdjustmentOf(r),
        remaining_balance: Math.max(0, expected - paid),
      };
    });
    return {
      kind, generated_at: generatedAt,
      totals: {
        records: rows.length,
        pending_amount: rows.reduce((s, r) => s + Number(r.paid_amount || 0), 0),
      },
      rows,
    };
  }

  if (kind === 'arrears') {
    const res = await query(`
      SELECT t.tenant_code, t.name, t.property_name, t.status,
             ${DASH_UNIT_DISPLAY} AS unit_display,
             t.rent_due_date::text AS rent_due_date,
             t.rent_amount, t.rent_paid_this_month,
             ${DASH_BALANCE_COMPONENTS}
      FROM tenants t
      WHERE ${DASH.occupied}
      ORDER BY t.tenant_code`);
    // Rows are filtered to outstanding > 0 and sorted in JS by the same
    // balance formula the card totals use (sum of rows == card figure).
    const rows = res.rows
      .map((r) => ({
        ...r,
        outstanding_balance: finalBalanceOf(r),
        balance_before_correction: dashBalanceOf(r),
        correction_adjustment: finalAdjustmentOf(r),
      }))
      .filter((r) => r.outstanding_balance > 0)
      .sort((a, b) => b.outstanding_balance - a.outstanding_balance);
    return {
      kind, generated_at: generatedAt,
      totals: {
        units: rows.length,
        arrears_bf: rows.reduce((s, r) => s + Number(r.arrears_bf || 0), 0),
        unpaid_rent: rows.reduce((s, r) => s + Number(r.unpaid_rent || 0), 0),
        penalties: rows.reduce((s, r) => s + Number(r.penalties_pending || 0), 0),
        garbage: rows.reduce((s, r) => s + Number(r.garbage_due || 0), 0),
        water: rows.reduce((s, r) => s + Number(r.water_due || 0), 0),
        corrections: rows.reduce((s, r) => s + Number(r.correction_adjustment || 0), 0),
        outstanding: rows.reduce((s, r) => s + r.outstanding_balance, 0),
      },
      rows,
    };
  }

  if (kind === 'revenue') {
    const res = await query(`
      SELECT p.id, p.amount, p.payment_date::text AS payment_date, p.mpesa_reference,
             p.receipt_number, p.payment_type, p.payment_mode,
             t.tenant_code,
             CASE WHEN p.tenancy_id IS NOT NULL
                  THEN COALESCE(NULLIF(a.tenant_name, ''), t.name, t.tenant_code)
                  ELSE t.name END AS tenant_name,
             COALESCE(a.property_name, t.property_name) AS property_name,
             ${DASH_UNIT_DISPLAY} AS unit_display
      FROM payments p
      LEFT JOIN tenants t ON t.tenant_code = p.tenant_code
      LEFT JOIN tenancy_archive a ON a.id = p.tenancy_id
      WHERE p.status = 'Approved' AND p.payment_date >= '${monthStart}'
      ORDER BY p.payment_date DESC, p.id DESC`);
    return {
      kind, generated_at: generatedAt,
      totals: {
        records: res.rows.length,
        total: res.rows.reduce((s, r) => s + Number(r.amount || 0), 0),
      },
      rows: res.rows,
    };
  }

  if (kind === 'progress') {
    const res = await query(`
      SELECT t.tenant_code, t.name, t.property_name, t.status,
             ${DASH_UNIT_DISPLAY} AS unit_display,
             t.rent_due_date::text AS rent_due_date,
             t.rent_amount AS expected,
             LEAST(t.rent_amount, t.rent_paid_this_month) AS collected,
             GREATEST(0, t.rent_amount - t.rent_paid_this_month) AS outstanding
      FROM tenants t
      WHERE ${DASH.occupied}
      ORDER BY GREATEST(0, t.rent_amount - t.rent_paid_this_month) DESC,
               t.property_name NULLS LAST, t.name`);
    const rows = res.rows.map((r) => {
      const outstandingBeforeCorrection = Number(r.outstanding || 0);
      const correctionAdjustment = finalAdjustmentOf(r);
      return {
        ...r,
        outstanding_before_correction: outstandingBeforeCorrection,
        // Collection progress is the CURRENT CYCLE rent shortfall plus the
        // scoped correction for that cycle — not the tenant's full arrears
        // balance (which belongs to the Total Arrears card).
        outstanding: outstandingBeforeCorrection + correctionAdjustment,
        correction_adjustment: correctionAdjustment,
      };
    });
    const expected = rows.reduce((s, r) => s + Number(r.expected || 0), 0);
    const collected = rows.reduce((s, r) => s + Number(r.collected || 0), 0);
    const outstandingBeforeCorrection = rows.reduce((s, r) => s + Number(r.outstanding_before_correction || 0), 0);
    const correctionAdjustment = rows.reduce((s, r) => s + Number(r.correction_adjustment || 0), 0);
    return {
      kind, generated_at: generatedAt,
      period,
      period_label: DASH_MONTH_LABEL(period),
      totals: {
        units: rows.length,
        expected,
        collected,
        outstanding: rows.reduce((s, r) => s + Number(r.outstanding || 0), 0),
        outstanding_before_correction: outstandingBeforeCorrection,
        correction_adjustment: correctionAdjustment,
        percent: expected > 0 ? Math.round((collected / expected) * 1000) / 10 : 0,
      },
      rows,
    };
  }

  const err = new Error('Unknown dashboard drilldown: ' + kind);
  err.status = 400;
  throw err;
}

async function logMessage({ tenantId, messageType, messageBody, status, whatsappMessageId, failureReason, clientTxnId }) {
  const res = await query(
    `INSERT INTO message_logs (tenant_code, message_type, message_body, status, whatsapp_message_id, failure_reason, client_txn_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [tenantId ?? null, messageType, messageBody, status, whatsappMessageId ?? null, failureReason ?? null, clientTxnId || null]
  );
  return res.rows[0]?.id;
}

/**
 * Live WhatsApp delivery status for an approved payment's confirmation
 * message. The confirmation log carries the provider message id, and the
 * Baileys delivery-receipt callback upgrades message_logs.status to
 * Delivered/Read — this reads whatever that callback has confirmed so far.
 * Returns null when the payment or its confirmation log cannot be found.
 */
async function getPaymentDeliveryStatus(paymentId) {
  const pay = await query(
    `SELECT id, tenant_code, receipt_number, status FROM payments WHERE id = $1`,
    [paymentId]
  );
  const p = pay.rows[0];
  if (!p) return null;
  if (p.status !== 'Approved' || !p.receipt_number) {
    return { status: null, payment_status: p.status, reason: 'not_approved' };
  }
  // Both confirmation texts (direct send + queued template) contain the
  // receipt number — track the most recent one for this tenant.
  const msg = await query(
    `SELECT id, message_type, status, whatsapp_message_id, logged_at
       FROM message_logs
      WHERE tenant_code = $1
        AND message_body LIKE '%' || $2 || '%'
      ORDER BY id DESC
      LIMIT 1`,
    [p.tenant_code, p.receipt_number]
  );
  const row = msg.rows[0];
  if (!row) {
    return { status: null, payment_status: p.status, reason: 'confirmation_not_logged' };
  }
  return {
    status: row.status,
    message_id: row.id,
    message_type: row.message_type,
    whatsapp_message_id: row.whatsapp_message_id,
    logged_at: row.logged_at,
    payment_status: p.status,
  };
}

async function findMessageByClientTxnId(clientTxnId) {
  if (!clientTxnId) return null;
  const res = await query(
    `SELECT * FROM message_logs WHERE client_txn_id = $1 LIMIT 1`,
    [String(clientTxnId)]
  );
  return res.rows[0] || null;
}

async function updateMessageDelivery(whatsappMessageId, status, failureReason) {
  if (!whatsappMessageId) return;
  const fields = ['status = $2'];
  const values = [whatsappMessageId, status];
  if (failureReason != null) {
    fields.push('failure_reason = $3');
    values.push(failureReason);
  }
  await query(
    `UPDATE message_logs SET ${fields.join(', ')} WHERE whatsapp_message_id = $1`,
    values
  );
}

async function tenantsDueInDays(days) {
  const addDaysISO = (d) => {
    const date = new Date();
    date.setDate(date.getDate() + d);
    return date.toISOString().slice(0, 10);
  };
  const target = addDaysISO(days);
  const res = await query(
    `SELECT *, tenant_code AS id, house_paybill_number AS house_id, rent_due_date::text AS rent_due_date 
     FROM tenants 
     WHERE rent_due_date = $1 AND status IN ('Active', 'Overdue')`,
    [target]
  );
  return res.rows.map(r => ({ ...r, rent_amount: Number(r.rent_amount), arrears: Number(r.arrears || 0) }));
}

async function findTenantsForPaymentLookup({ phoneNumber, tenantCode, paybillNumber } = {}) {
  const conditions = [];
  const params = [];
  let index = 1;

  if (tenantCode) {
    conditions.push(`LOWER(t.tenant_code) = LOWER($${index++})`);
    params.push(String(tenantCode).trim());
  }

  if (phoneNumber) {
    const raw = String(phoneNumber).trim();
    const digits = raw.replace(/\D/g, '');
    const last9 = digits.slice(-9);
    const cands = new Set();
    if (digits) cands.add(digits);
    if (last9.length === 9) {
      cands.add(`254${last9}`);
      cands.add(`0${last9}`);
      cands.add(last9);
    }
    const candList = Array.from(cands).filter(Boolean);
    if (candList.length) {
      conditions.push(`REGEXP_REPLACE(t.phone_number, '[^0-9]', '', 'g') = ANY($${index++}::text[])`);
      params.push(candList);
    }
  }

  if (paybillNumber) {
    // A message may carry the M-Pesa paybill (payment_paybill / till), or the
    // internal property code (paybill_number). Any of them identifies the
    // receiving property.
    conditions.push(`(LOWER(h.paybill_number) = LOWER($${index++})
       OR LOWER(COALESCE(h.payment_paybill, '')) = LOWER($${index++})
       OR LOWER(COALESCE(h.till_number, '')) = LOWER($${index++}))`);
    const v = String(paybillNumber).trim();
    params.push(v, v, v);
  }

  if (!conditions.length) return [];

  const q = `
    SELECT
      t.*,
      t.tenant_code AS id,
      t.house_paybill_number AS house_id,
      t.rent_due_date::text AS rent_due_date,
      h.house_name AS linked_house_name,
      h.payment_paybill,
      h.account_number_format,
      h.till_number,
      '' AS linked_house_number
    FROM tenants t
    LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number
    WHERE ${conditions.join(' OR ')}
    ORDER BY t.name ASC
    LIMIT 15
  `;

  const res = await query(q, params);
  return res.rows.map((r) => ({ ...r, rent_amount: Number(r.rent_amount), arrears: Number(r.arrears || 0), deposit_amount: Number(r.deposit_amount || 0), deposit_paid: Number(r.deposit_paid || 0) }));
}

async function listTemplates() {
  const res = await query('SELECT * FROM message_templates ORDER BY name ASC');
  return res.rows;
}

async function getTemplate(id) {
  const res = await query('SELECT * FROM message_templates WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function createTemplate(data) {
  const res = await query(
    `INSERT INTO message_templates (key, name, body)
     VALUES ($1, $2, $3) RETURNING *`,
    [data.key || `custom_${Date.now()}`, data.name, data.body]
  );
  return res.rows[0];
}

async function updateTemplate(id, patch) {
  const fields = [];
  const values = [];
  let index = 1;
  
  for (const [key, val] of Object.entries(patch)) {
    if (key === 'id') continue;
    fields.push(`${key} = $${index++}`);
    values.push(val);
  }
  
  if (fields.length === 0) return getTemplate(id);
  
  fields.push(`updated_at = NOW()`);
  values.push(id);
  const q = `UPDATE message_templates SET ${fields.join(', ')} WHERE id = $${index} RETURNING *`;
  const res = await query(q, values);
  return res.rows[0] || null;
}

async function deleteTemplate(id) {
  const res = await query('DELETE FROM message_templates WHERE id = $1', [id]);
  return res.rowCount > 0;
}

/**
 * Generate a billing-cycle collection report for a property.
 * Returns all tenants (sorted by unit code), each with:
 *   rent, balance B/F, current rent due, other charges, total expected,
 *   amount paid, receipt numbers, date paid, balance C/F, status
 * Plus summary totals and individual payment transactions.
 */
async function getPropertyCollectionReport(houseId, billingMonth) {
  const house = houseId ? await getHouse(houseId) : null;
  const propertyName = house ? house.house_name : 'All Properties';

  // Get all tenants for this property (including vacant)
  const tenantFilter = houseId ? { house_id: houseId, exclude_vacant: false } : { exclude_vacant: false };
  const allTenants = await listTenants(tenantFilter);

  // Canonical property/block/natural-unit order (never text-only A1/B10).
  sortUnitRecords(allTenants, {
    propertyOf: (r) => r.property_name || r.house_name || '',
    unitOf: (r) => r.unit_label || r.tenant_code || '',
  }).forEach((row, i) => { allTenants[i] = row; });

  // Get all approved payments for the billing month
  const monthStart = `${billingMonth}-01`;
  const d = new Date(`${billingMonth}-15T12:00:00`);
  d.setMonth(d.getMonth() + 1);
  const monthEnd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;

  // Payments with billing_period matching (or payment_date in month for legacy)
  let payQ = `
    SELECT p.*, p.tenant_code AS tenant_id, p.payment_date::text AS payment_date,
           CASE WHEN p.tenancy_id IS NOT NULL
                THEN COALESCE(NULLIF(a.tenant_name, ''), t.name, p.tenant_code)
                ELSE t.name END AS tenant_name,
           t.tenant_code
    FROM payments p
    LEFT JOIN tenants t ON p.tenant_code = t.tenant_code
    LEFT JOIN tenancy_archive a ON a.id = p.tenancy_id
    WHERE p.status = 'Approved'
      AND (p.billing_period = $1 OR (p.billing_period IS NULL AND p.payment_date >= $2 AND p.payment_date < $3))
  `;
  const payParams = [billingMonth, monthStart, monthEnd];
  if (houseId) {
    payQ += ` AND t.house_paybill_number = $4`;
    payParams.push(houseId);
  }
  payQ += ` ORDER BY t.tenant_code, p.payment_date ASC`;
  const payRes = await query(payQ, payParams);
  const allPayments = payRes.rows;

  // Group payments by tenant
  const paymentsByTenant = {};
  for (const p of allPayments) {
    const tc = p.tenant_code;
    if (!paymentsByTenant[tc]) paymentsByTenant[tc] = [];
    paymentsByTenant[tc].push(p);
  }

  // Get penalties (other charges) for each tenant
  const penaltyRes = await query(
    `SELECT tenant_code, COALESCE(SUM(amount), 0) AS total
     FROM penalties WHERE status = 'Pending'
     ${houseId ? `AND tenant_code IN (SELECT tenant_code FROM tenants WHERE house_paybill_number = $1)` : ''}
     GROUP BY tenant_code`,
    houseId ? [houseId] : []
  );
  const penaltiesByTenant = {};
  for (const r of penaltyRes.rows) penaltiesByTenant[r.tenant_code] = Number(r.total || 0);

  // Get garbage shortfall
  const garbageRes = await query(
    `SELECT tenant_code,
            COALESCE(SUM(garbage_fee_amount - garbage_fee_paid), 0) AS total
     FROM tenants WHERE status != 'Vacant' AND garbage_fee_amount > garbage_fee_paid
     ${houseId ? `AND house_paybill_number = $1` : ''}
     GROUP BY tenant_code`,
    houseId ? [houseId] : []
  );
  const garbageByTenant = {};
  for (const r of garbageRes.rows) garbageByTenant[r.tenant_code] = Math.max(0, Number(r.total || 0));

  // Get water shortfall (same one-time charge semantics as the tenant
  // profile / statement balance — water must appear in the ledger too)
  const waterRes = await query(
    `SELECT tenant_code,
            COALESCE(SUM(water_charge_amount - water_charge_paid), 0) AS total
     FROM tenants WHERE status != 'Vacant' AND water_charge_amount > water_charge_paid
     ${houseId ? `AND house_paybill_number = $1` : ''}
     GROUP BY tenant_code`,
    houseId ? [houseId] : []
  );
  const waterByTenant = {};
  for (const r of waterRes.rows) waterByTenant[r.tenant_code] = Math.max(0, Number(r.total || 0));

  // Scoped audited corrections use the same final outstanding as the profile,
  // dashboard, statement and enhanced report. Cash receipts and the original
  // allocation chain are never rewritten — only this derived balance moves.
  const corrections = await getFinalOutstandingCorrections(billingMonth);

  // Build rows
  const rows = [];
  const transactions = [];
  let totalUnits = 0;
  let totalExpectedRent = 0;
  let totalOtherCharges = 0;
  let totalExpected = 0;
  let totalCollected = 0;
  let totalOutstanding = 0;
  let totalOverpayment = 0;
  let countPaid = 0;
  let countPartial = 0;
  let countUnpaid = 0;
  let countOverpaid = 0;

  for (const t of allTenants) {
    totalUnits++;
    const tc = t.tenant_code;
    const rentAmount = Number(t.rent_amount || 0);
    const arrears = Number(t.arrears || 0);
    const otherCharges = (penaltiesByTenant[tc] || 0) + (garbageByTenant[tc] || 0) + (waterByTenant[tc] || 0);
    const totalExpectedForTenant = arrears + rentAmount + otherCharges;

    const tenantPayments = paymentsByTenant[tc] || [];
    // Deposit-type money is reported through its own deposit columns, never
    // against rent/charges — a deposit payment must not read as rent
    // collected (it produced phantom OVERPAID/CREDIT statuses). The full
    // payment list (receipts, references, transactions) is unchanged.
    const amountPaid = tenantPayments
      .filter(p => (p.payment_type || 'rent') !== 'deposit')
      .reduce((s, p) => s + Number(p.amount || 0), 0);
    const receiptNumbers = tenantPayments.map(p => p.receipt_number).filter(Boolean).join(', ') || '—';
    const mpesaReferences = tenantPayments.map(p => p.mpesa_reference).filter(Boolean).join(', ') || '—';
    const datesPaid = tenantPayments.map(p => p.payment_date).filter(Boolean).join(', ') || '—';

    const balanceCFBeforeCorrection = amountPaid - totalExpectedForTenant;
    const ctx = corrections.get(tc);
    // Evidence includes a signed audit marker or a live water invoice, not
    // merely the latest receipt. BH41 has status=null in the ledger-derived
    // context but its audited water correction still governs this report.
    const hasEvidence = !!(ctx && (ctx.adjustments?.length ||
      ctx.evidence?.audit_ids?.length || ctx.evidence?.water_invoices?.length));
    const corrected = hasEvidence;
    const balanceCF = corrected
      ? -Number(ctx.final_outstanding || 0)
      : balanceCFBeforeCorrection;
    let status = 'UNPAID';
    if (totalExpectedForTenant === 0 && amountPaid === 0 && !corrected) {
      status = '—';
    } else if (Math.abs(balanceCF) < 0.005 && (amountPaid > 0 || corrected)) {
      status = 'PAID';
      countPaid++;
    } else if (balanceCF > 0) {
      status = 'OVERPAID / CREDIT';
      countOverpaid++;
    } else if (amountPaid > 0) {
      status = 'PARTIALLY PAID';
      countPartial++;
    } else {
      countUnpaid++;
    }

    totalExpectedRent += rentAmount;
    totalOtherCharges += otherCharges;
    totalExpected += totalExpectedForTenant;
    totalCollected += amountPaid;
    if (balanceCF < 0) totalOutstanding += Math.abs(balanceCF);
    if (balanceCF > 0) totalOverpayment += balanceCF;

    rows.push({
      unit: tc,
      tenant_name: t.name || '',
      rent: rentAmount,
      balance_bf: arrears,
      current_rent_due: rentAmount,
      other_charges: otherCharges,
      total_expected: totalExpectedForTenant,
      amount_paid: amountPaid,
      mpesa_references: mpesaReferences,
      receipt_numbers: receiptNumbers,
      dates_paid: datesPaid,
      balance_cf: balanceCF,
      balance_cf_before_correction: balanceCFBeforeCorrection,
      correction_adjustment: corrected ? ctx.adjustment_total : 0,
      final_outstanding_context: corrected ? ctx : null,
      status,
    });

    // Add individual payment transactions
    for (const p of tenantPayments) {
      transactions.push({
        date: p.payment_date || '',
        unit: tc,
        tenant_name: t.name || '',
        amount: Number(p.amount || 0),
        mpesa_reference: p.mpesa_reference || '',
        receipt_number: p.receipt_number || '',
        billing_period: p.billing_period || billingMonth,
        payment_type: p.payment_type || 'rent',
      });
    }
  }

  const collectionPercentage = totalExpected > 0 ? ((totalCollected / totalExpected) * 100) : 0;

  return {
    property_name: propertyName,
    house_id: houseId,
    billing_month: billingMonth,
    generated_at: new Date().toISOString(),
    rows,
    transactions,
    summary: {
      total_units: totalUnits,
      total_expected_rent: totalExpectedRent,
      total_other_charges: totalOtherCharges,
      total_expected: totalExpected,
      total_collected: totalCollected,
      total_outstanding: totalOutstanding,
      total_overpayment: totalOverpayment,
      collection_percentage: collectionPercentage,
      count_paid: countPaid,
      count_partial: countPartial,
      count_unpaid: countUnpaid,
      count_overpaid: countOverpaid,
    },
  };
}

async function getOutstandingBalances(house_id) {
  // Canonical balance (same formula as the Tenant Profile, Payment History and
  // Statement): arrears + current-cycle rent shortfall + garbage + water +
  // pending invoices. Deposit stays its own reported column — it is recorded
  // in Deposit Paid and never folded into the balance.
  let q = `
    SELECT t.tenant_code, t.name, t.unit_label, t.rent_amount, t.arrears,
           t.rent_paid_this_month, t.deposit_amount, t.deposit_paid,
           t.garbage_fee_amount, t.garbage_fee_paid,
           t.water_charge_amount, t.water_charge_paid,
           t.advance_rent_until::text AS advance_rent_until,
           t.rent_due_date::text AS rent_due_date,
           COALESCE((
             SELECT SUM(p.amount) FROM penalties p
             WHERE p.tenant_code = t.tenant_code AND p.status = 'Pending'
           ), 0) AS penalties_outstanding,
           GREATEST(0, COALESCE(t.rent_amount, 0) - COALESCE(t.rent_paid_this_month, 0)) AS rent_due,
           GREATEST(0, COALESCE(t.garbage_fee_amount, 0) - COALESCE(t.garbage_fee_paid, 0)) AS garbage_due,
           GREATEST(0, COALESCE(t.water_charge_amount, 0) - COALESCE(t.water_charge_paid, 0)) AS water_due,
           (COALESCE(t.arrears, 0)
             + GREATEST(0, COALESCE(t.rent_amount, 0) - COALESCE(t.rent_paid_this_month, 0))
             + GREATEST(0, COALESCE(t.garbage_fee_amount, 0) - COALESCE(t.garbage_fee_paid, 0))
             + GREATEST(0, COALESCE(t.water_charge_amount, 0) - COALESCE(t.water_charge_paid, 0))
             + COALESCE((
                 SELECT SUM(p.amount) FROM penalties p
                 WHERE p.tenant_code = t.tenant_code AND p.status = 'Pending'
               ), 0)
           ) AS outstanding,
           h.house_name
    FROM tenants t
    LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number
    WHERE t.status != 'Vacant'
      AND (COALESCE(t.arrears, 0) > 0
           OR COALESCE(t.rent_amount, 0) - COALESCE(t.rent_paid_this_month, 0) > 0
           OR COALESCE(t.garbage_fee_amount, 0) - COALESCE(t.garbage_fee_paid, 0) > 0
           OR COALESCE(t.water_charge_amount, 0) - COALESCE(t.water_charge_paid, 0) > 0
           OR COALESCE(t.deposit_amount, 0) - COALESCE(t.deposit_paid, 0) > 0
           OR EXISTS (
             SELECT 1 FROM penalties p
             WHERE p.tenant_code = t.tenant_code AND p.status = 'Pending'
           ))
  `;
  const params = [];
  if (house_id) {
    params.push(String(house_id));
    q += ` AND t.house_paybill_number = $${params.length}`;
  }
  q += ' ORDER BY h.house_name ASC, t.tenant_code ASC';
  const [res, corrections] = await Promise.all([
    query(q, params),
    getFinalOutstandingCorrections(new Date().toISOString().slice(0, 7)),
  ]);
  const rows = res.rows.map(r => {
    const ctx = corrections.get(r.tenant_code);
    const baseOutstanding = Number(r.outstanding || 0);
    return {
      ...r,
      arrears: Number(r.arrears || 0),
      rent_due: Number(r.rent_due || 0),
      garbage_due: Number(r.garbage_due || 0),
      water_due: Number(r.water_due || 0),
      deposit_amount: Number(r.deposit_amount || 0),
      deposit_paid: Number(r.deposit_paid || 0),
      garbage_fee_amount: Number(r.garbage_fee_amount || 0),
      garbage_fee_paid: Number(r.garbage_fee_paid || 0),
      water_charge_amount: Number(r.water_charge_amount || 0),
      water_charge_paid: Number(r.water_charge_paid || 0),
      rent_amount: Number(r.rent_amount || 0),
      rent_paid_this_month: Number(r.rent_paid_this_month || 0),
      penalties_outstanding: Number(r.penalties_outstanding || 0),
      outstanding: ctx && ctx.status ? ctx.final_outstanding : baseOutstanding,
      outstanding_before_correction: baseOutstanding,
      final_outstanding_context: ctx && ctx.status ? ctx : null,
    };
  });
  return sortUnitRecords(rows, {
    propertyOf: (r) => r.house_name || r.property_name || '',
    unitOf: (r) => r.unit_label || r.tenant_code || '',
  });
}

async function getUnpaidUnits(house_id) {
  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  const monthStr = startOfMonth.toISOString().slice(0, 10);

  let q = `
    SELECT t.tenant_code, t.name, t.unit_label, t.rent_amount,
           h.house_name
    FROM tenants t
    LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number
    WHERE t.status != 'Vacant'
      AND t.tenant_code NOT IN (
        SELECT p.tenant_code FROM payments p
        WHERE p.status = 'Approved'
          AND (p.payment_type IS NULL OR p.payment_type = 'rent')
          AND p.payment_date >= $1
      )
  `;
  const params = [monthStr];
  if (house_id) {
    params.push(String(house_id));
    q += ` AND t.house_paybill_number = $${params.length}`;
  }
  q += ' ORDER BY h.house_name ASC, t.tenant_code ASC';
  const res = await query(q, params);
  const rows = res.rows.map(r => ({
    ...r,
    rent_amount: Number(r.rent_amount || 0),
  }));
  return sortUnitRecords(rows, {
    propertyOf: (r) => r.house_name || r.property_name || '',
    unitOf: (r) => r.unit_label || r.tenant_code || '',
  });
}

async function getDepositsAndNewTenants(house_id, month) {
  const startOfMonth = (month ? month + '-01' : new Date().toISOString().slice(0, 7) + '-01').slice(0, 10);
  const endOfMonth = new Date(startOfMonth);
  endOfMonth.setMonth(endOfMonth.getMonth() + 1);
  const endStr = endOfMonth.toISOString().slice(0, 10);

  let depositQ = `
    SELECT p.tenant_code, p.amount, p.payment_date::text AS payment_date,
           p.receipt_number, p.mpesa_reference,
           t.name AS tenant_name, t.unit_label, h.house_name
    FROM payments p
    LEFT JOIN tenants t ON p.tenant_code = t.tenant_code
    LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number
    WHERE p.status = 'Approved' AND p.payment_type = 'deposit'
      AND p.payment_date >= $1 AND p.payment_date < $2
  `;
  const depositParams = [startOfMonth, endStr];
  if (house_id) {
    depositParams.push(String(house_id));
    depositQ += ` AND t.house_paybill_number = $${depositParams.length}`;
  }
  depositQ += ' ORDER BY p.payment_date ASC';

  let tenantQ = `
    SELECT t.tenant_code, t.name, t.unit_label, t.created_at::text AS created_at,
           t.deposit_amount, h.house_name
    FROM tenants t
    LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number
    WHERE t.status != 'Vacant'
      AND t.created_at >= $1 AND t.created_at < $2
  `;
  const tenantParams = [startOfMonth, endStr];
  if (house_id) {
    tenantParams.push(String(house_id));
    tenantQ += ` AND t.house_paybill_number = $${tenantParams.length}`;
  }
  tenantQ += ' ORDER BY t.created_at ASC';

  const [depositsRes, tenantsRes] = await Promise.all([
    query(depositQ, depositParams),
    query(tenantQ, tenantParams),
  ]);

  return {
    deposits: depositsRes.rows.map(r => ({ ...r, amount: Number(r.amount || 0), deposit_amount: Number(r.deposit_amount || 0) })),
    newTenants: tenantsRes.rows.map(r => ({ ...r, deposit_amount: Number(r.deposit_amount || 0) })),
  };
}

async function getAppConfig(key) {
  const res = await query('SELECT value FROM app_config WHERE key = $1', [key]);
  return res.rows[0] ? res.rows[0].value : null;
}

async function setAppConfig(key, value) {
  await query(
    `INSERT INTO app_config (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value]
  );
}

async function getLastRolloverMonth() {
  return getAppConfig('last_rollover_month');
}

async function getLastRolloverAt() {
  return getAppConfig('last_rollover_at');
}

async function getLastReminderMonth() {
  return getAppConfig('last_reminder_month');
}

async function setLastReminderMonth(month) {
  await setAppConfig('last_reminder_month', month);
}

// Arbitrary but stable Postgres advisory-lock key: serializes all rollover runs
// so the scheduled job and a manual run can never process tenants concurrently.
const ROLLOVER_LOCK_KEY = 73310001;

async function rolloverMonth(executedAt = new Date()) {
  const rolloverAt = executedAt instanceof Date ? executedAt : new Date(executedAt);
  const client = await pool.connect();
  let acquired = false;
  try {
    const locked = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [ROLLOVER_LOCK_KEY]);
    acquired = locked.rows[0].ok;
    if (!acquired) {
      // Another rollover (auto or manual) is running right now — do not race it.
      return { skipped: true, reason: 'already_running' };
    }

    // ── Stage 1: BEFORE rollover - verify every tenant's closing position ──
    let preValidation = { flagged: [] };
    try {
      const financialValidator = require('../services/financialValidator');
      preValidation = await financialValidator.flagIssues(await financialValidator.validatePreRollover(), 'pre-rollover-check');
    } catch (err) { console.error('[Rollover] pre-rollover validation failed:', err.message); }

    const results = await rolloverBody(rolloverAt);

    // Reconcile all active tenants after rollover to ensure correct balances
    let reconciliation = { reconciled: 0, errors: [] };
    try {
      reconciliation = await reconcileAllTenants();
    } catch (err) {
      console.error('[Rollover] Tenant reconciliation failed:', err.message);
    }

    // ── Stage 2: AFTER rollover - opening balances sane, nothing stale carried ──
    let postValidation = { flagged: [] };
    try {
      const financialValidator = require('../services/financialValidator');
      postValidation = await financialValidator.flagIssues(await financialValidator.validatePostRollover(), 'post-rollover-check');
    } catch (err) { console.error('[Rollover] post-rollover validation failed:', err.message); }

    // Determine the month being closed (the month before the current one)
    // Use the actual rollover execution timestamp (the 06:00 cron tick, or the
    // manual run time), not a second `new Date()` sampled later in the job.
    const now = rolloverAt;
    const closingDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const closingMonth = `${closingDate.getFullYear()}-${String(closingDate.getMonth() + 1).padStart(2, '0')}`;
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Auto-generate and close monthly reports for the closing month
    let reports = [];
    try {
      reports = await closeAllMonthlyReports(closingMonth, now);
    } catch (err) {
      console.error('[Rollover] Monthly report generation failed:', err.message);
    }

    await setAppConfig('last_rollover_month', currentMonth);
    await setAppConfig('last_rollover_at', now.toISOString());

    return {
      skipped: false, tenants_updated: results.length, details: results,
      executed_at: now.toISOString(),
      reports_generated: reports.length, closing_month: closingMonth,
      pre_validation: { checked: preValidation.checked, flagged: (preValidation.flagged || []).length },
      post_validation: { checked: postValidation.checked, flagged: (postValidation.flagged || []).length },
    };
  } finally {
    if (acquired) {
      await client.query('SELECT pg_advisory_unlock($1)', [ROLLOVER_LOCK_KEY]).catch(() => {});
    }
    client.release();
  }
}

async function rolloverBody(executedAt = new Date()) {
  // Find all active tenants whose rent_due_date is in the past. The execution
  // timestamp is the single cut-off: a payment posted after it belongs to the
  // new month and can never rewrite the archived month.
  const today = executedAt instanceof Date ? executedAt : new Date(executedAt);
  const firstOfThisMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;

  const overdue = await query(
    `SELECT tenant_code, rent_amount, arrears, rent_due_date::text AS rent_due_date, advance_rent_balance, advance_rent_until,
            standard_monthly_rent, first_billing_method, move_in_date::text AS move_in_date, arrears_manually_set,
            garbage_fee_amount, garbage_fee_frequency
     FROM tenants
     WHERE status != 'Vacant' AND rent_due_date < $1`,
    [firstOfThisMonth]
  );

  const results = [];
  for (const t of overdue.rows) {
    const manuallySet = t.arrears_manually_set === true;
    let arrears = Number(t.arrears || 0);
    const rentAmount = Number(t.rent_amount || 0);
    // ONE-TIME garbage (Mariana/Blue House/Sunview/Cream House: KES 2,000) is
    // charged ONCE - the monthly rollover must never re-bill it (management
    // 2026-11-07). Monthly houses accrue unpaid garbage each closing month.
    const garbageOneTime = String(t.garbage_fee_frequency || 'monthly') === 'one_time';
    const garbageRate = garbageOneTime ? 0 : Number(t.garbage_fee_amount || 0);
    let garbageRolled = 0;
    let dueDate = new Date(t.rent_due_date + 'T12:00:00');
    let advanceRentBalance = Number(t.advance_rent_balance || 0);
    let advanceRentUntil = t.advance_rent_until || null;

    // advance_rent_until is the start of the last fully covered month (day 01)
    // OR a date inside the partially covered month (day > 01, covered by balance).
    const advancePrefix = advanceRentUntil ? String(advanceRentUntil).slice(0, 7) : null;
    const advanceDay = advanceRentUntil ? Number(String(advanceRentUntil).slice(8, 10)) : null;
    const isFullyCoveredMonth = (prefix) =>
      !!advancePrefix && (prefix < advancePrefix || (prefix === advancePrefix && advanceDay <= 1));

    // Get approved payments for this tenant (with allocation snapshots so only
    // the rent-directed portion of each payment counts toward its month —
    // deposit/arrears/penalty money must never close a rent month).
    const paymentsRes = await query(
      `SELECT amount, payment_date::text AS payment_date, billing_period, allocation_breakdown
         FROM payments
        WHERE tenant_code = $1 AND status = 'Approved' AND tenancy_id IS NULL
          AND COALESCE(approved_at, recorded_at, payment_date) <= $2`,
      [t.tenant_code, today.toISOString()]
    );
    const approvedPayments = paymentsRes.rows;
    // Garbage-directed portion per payment (same snapshot rule; legacy rows
    // without snapshots contribute 0 — bounded, flagged by design).
    const garbageDirected = (p) => {
      let bd = p.allocation_breakdown;
      try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
      if (bd && bd.garbageFeeSettled !== undefined && bd.garbageFeeSettled !== null) return Number(bd.garbageFeeSettled) || 0;
      return 0;
    };

    // Loop to catch up multiple missed months. Date-only comparison: a
    // datetime compare double-rolls when run on/after the 5th.
    let monthsRolled = 0;
    const todayISO = today.toISOString().slice(0, 10);

    // If arrears were manually set, preserve the operator's base figure but still
    // ACCRUE each closing month's unpaid rent + garbage into it. (The manual flag
    // means "don't recompute the prior base", NOT "freeze and drop new months" —
    // the old skip-left-tenants-stale behaviour left ME3/Shop 2 etc. missing the
    // closing month's rent, so notifications showed figures well below reality.)
    if (manuallySet) {
      while (dueDate.toISOString().slice(0, 10) < todayISO) {
        const monthPrefix = `${dueDate.getFullYear()}-${String(dueDate.getMonth() + 1).padStart(2, '0')}`;
        const monthPaid = approvedPayments
          .filter(p => billingMonthOfPayment(p) === monthPrefix)
          .reduce((sum, p) => sum + rentDirectedAmount(p), 0);
        const monthGarbagePaid = approvedPayments
          .filter(p => billingMonthOfPayment(p) === monthPrefix)
          .reduce((sum, p) => sum + garbageDirected(p), 0);
        if (monthPaid < rentAmount) arrears += (rentAmount - monthPaid);
        if (garbageRate > 0) {
          const gShort = Math.max(0, garbageRate - monthGarbagePaid);
          arrears += gShort;
          garbageRolled += gShort;
        }
        dueDate.setMonth(dueDate.getMonth() + 1);
        dueDate.setDate(5);
        monthsRolled++;
      }
    } else {
      while (dueDate.toISOString().slice(0, 10) < todayISO) {
        const monthPrefix = `${dueDate.getFullYear()}-${String(dueDate.getMonth() + 1).padStart(2, '0')}`;
        const monthPaid = approvedPayments
          .filter(p => billingMonthOfPayment(p) === monthPrefix)
          .reduce((sum, p) => sum + rentDirectedAmount(p), 0);
        // Recurring monthly garbage: the month's garbage-directed payments
        // against the configured rate. Unpaid garbage rolls to B/F once per
        // closed month (never duplicated — same single-pass loop).
        const monthGarbagePaid = approvedPayments
          .filter(p => billingMonthOfPayment(p) === monthPrefix)
          .reduce((sum, p) => sum + garbageDirected(p), 0);

        if (monthPaid < rentAmount) {
          const shortfall = rentAmount - monthPaid;
          if (isFullyCoveredMonth(monthPrefix)) {
            // Month already covered by advance rent — no arrears generated.
          } else if (advanceRentBalance > 0) {
            const applied = Math.min(advanceRentBalance, shortfall);
            advanceRentBalance -= applied;
            arrears += (shortfall - applied);
          } else {
            arrears += shortfall;
          }
        }
        if (!isFullyCoveredMonth(monthPrefix) && garbageRate > 0) {
          const gShort = Math.max(0, garbageRate - monthGarbagePaid);
          arrears += gShort;
          garbageRolled += gShort;
        }

        dueDate.setMonth(dueDate.getMonth() + 1);
        dueDate.setDate(5);
        monthsRolled++;
      }
    }

    if (monthsRolled > 0) {
      const newDueDate = dueDate.toISOString().slice(0, 10);
      // Keep the advance "paid up to" marker while it still covers future months.
      const newAdvanceUntil =
        advanceRentBalance > 0 || (advanceRentUntil && String(advanceRentUntil).slice(0, 7) >= newDueDate.slice(0, 7))
          ? advanceRentUntil
          : null;
      const newStatus = arrears > 0 ? 'Overdue' : 'Active';

      // After the first billing cycle, restore the standard monthly rent.
      // The first_billing_charge was a one-time amount; subsequent months
      // must use standard_monthly_rent (the master recurring rent).
      let rentUpdate = '';
      let extraParams = [];
      const stdRent = Number(t.standard_monthly_rent || 0);
      if (stdRent > 0 && Number(t.rent_amount || 0) !== stdRent) {
        rentUpdate = `, rent_amount = $7`;
        extraParams = [stdRent];
      }

      await query(
        `UPDATE tenants SET arrears = $1, rent_due_date = $2, rent_paid_this_month = 0,${garbageOneTime ? '' : ' garbage_fee_paid = 0,'} status = $6, advance_rent_balance = $4, advance_rent_until = $5, updated_at = NOW()${rentUpdate} WHERE tenant_code = $3`,
        [Math.max(0, arrears), newDueDate, t.tenant_code, advanceRentBalance, newAdvanceUntil, newStatus, ...extraParams]
      );
      results.push({
        tenant_code: t.tenant_code,
        months_missed: monthsRolled,
        new_arrears: Math.max(0, arrears),
        manually_preserved: manuallySet,
        new_due_date: newDueDate,
        garbage_rolled: garbageRolled,
        advance_rent_applied: Number(t.advance_rent_balance || 0) - advanceRentBalance,
        rent_restored: rentUpdate ? stdRent : null,
      });

      // Re-derive the tenant's position for the NEW cycle from complete
      // payment history (the reconciliation engine's documented contract:
      // called after approval, deletion, reversal AND rollover). This is what
      // keeps rent_paid_this_month / status / advance-covered balances correct
      // right after the rollover reset — never wipe manual arrears.
      try {
        await reconcileTenant(t.tenant_code);
      } catch (err) {
        console.error(`[Reconcile] Post-rollover reconciliation failed for ${t.tenant_code}:`, err.message);
      }
    }
  }

  return results;
}

async function listPenalties(tenantCode) {
  const res = await query(
    `SELECT * FROM penalties WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL)) ORDER BY created_at DESC`,
    [tenantCode]
  );
  return res.rows.map(r => ({ ...r, amount: Number(r.amount) }));
}

async function getPenalty(id) {
  const res = await query('SELECT * FROM penalties WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function createPenalty(data) {
  const invoiceNumber = await generateInvoiceNumber();
  const category = data.category || 'penalty';
  const res = await query(
    `INSERT INTO penalties (tenant_code, description, amount, invoice_date, status, category, invoice_number)
     VALUES ($1, $2, $3, $4, 'Pending', $5, $6) RETURNING *`,
    [data.tenant_code, data.description, Number(data.amount), data.invoice_date || new Date().toISOString().slice(0, 10), category, invoiceNumber]
  );
  return { ...res.rows[0], amount: Number(res.rows[0].amount) };
}

async function payPenalty(id) {
  const res = await query(
    `UPDATE penalties SET status = 'Paid', paid_date = CURRENT_DATE, updated_at = NOW() WHERE id = $1 AND status = 'Pending' RETURNING *`,
    [id]
  );
  const penalty = res.rows[0];
  if (penalty) {
    // Also update linked maintenance charge recovery status
    query(
      `UPDATE maintenance_charges SET recovery_status = 'Paid', amount_recovered = total_cost, updated_at = NOW()
       WHERE penalty_id = $1 AND recovery_status != 'Paid'`,
      [id]
    ).catch(() => {});
  }
  return penalty || null;
}

async function deletePenalty(id) {
  const res = await query('DELETE FROM penalties WHERE id = $1', [id]);
  return res.rowCount > 0;
}

async function getOutstandingPenalties(tenantCode, category, run) {
  let q = `SELECT COALESCE(SUM(amount), 0) AS total FROM penalties
            WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL))
              AND status = 'Pending'`;
  const params = [tenantCode];
  if (category) {
    params.push(category);
    q += ` AND category = $${params.length}`;
  }
  const res = await runOrQuery(run, q, params);
  return Number(res.rows[0]?.total || 0);
}

async function listPendingPenalties(tenantCode, category, run) {
  let q = `SELECT * FROM penalties
            WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL))
              AND status = 'Pending'`;
  const params = [tenantCode];
  if (category) {
    params.push(category);
    q += ` AND category = $${params.length}`;
  }
  q += ' ORDER BY invoice_date ASC, created_at ASC';
  const res = await runOrQuery(run, q, params);
  return res.rows.map(r => ({ ...r, amount: Number(r.amount) }));
}

async function getTenantExitSummary(tenantCode) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const pending = await listPendingPenalties(tenantCode);
  const rentAmount = Number(tenant.rent_amount || 0);
  const unpaidRent = Math.max(0, rentAmount - Number(tenant.rent_paid_this_month || 0));
  const garbageShortfall = Math.max(0, Number(tenant.garbage_fee_amount || 0) - Number(tenant.garbage_fee_paid || 0));
  // Water owed = flat water-charge shortfall + unpaid metered water invoices
  // (water_invoices register). Metered invoices were previously omitted from the
  // balance, so a tenant with an unpaid water invoice showed a misleading zero.
  const meteredWater = await getWaterInvoiceOutstanding(tenantCode).catch(() => 0);
  const waterShortfall = Math.max(0, Number(tenant.water_charge_amount || 0) - Number(tenant.water_charge_paid || 0)) + meteredWater;
  const arrears = Number(tenant.arrears || 0);
  const categoryLabels = { penalty: 'Penalty', maintenance: 'Maintenance Charge', other: 'Other Charge' };
  const outstanding = [];
  if (arrears > 0) outstanding.push({ type: 'arrears', category: 'arrears', description: 'Opening Arrears / Balance Brought Forward', amount: arrears });
  if (unpaidRent > 0) outstanding.push({ type: 'rent', category: 'rent', description: 'Unpaid Rent (Current Month)', amount: unpaidRent });
  for (const p of pending) {
    const label = categoryLabels[p.category] || 'Invoice';
    outstanding.push({
      type: 'invoice',
      category: p.category || 'penalty',
      description: p.description || `${label}${p.invoice_number ? ` (${p.invoice_number})` : ''}`,
      invoice_number: p.invoice_number || null,
      amount: Number(p.amount || 0),
    });
  }
  if (garbageShortfall > 0) outstanding.push({ type: 'garbage', category: 'garbage', description: 'Garbage Collection Fee', amount: garbageShortfall });
  if (waterShortfall > 0) outstanding.push({ type: 'water', category: 'water', description: 'Water Charges', amount: waterShortfall });
  const outstandingTotal = outstanding.reduce((s, i) => s + i.amount, 0);
  const penaltiesTotal = outstanding.filter(i => i.type === 'invoice').reduce((s, i) => s + i.amount, 0);
  return {
    tenant: {
      id: tenant.tenant_code,
      tenant_code: tenant.tenant_code,
      name: tenant.name,
      phone_number: tenant.phone_number,
      property_name: tenant.property_name,
      unit_label: tenant.unit_label,
      rent_amount: rentAmount,
      status: tenant.status,
    },
    deposit: {
      amount: Number(tenant.deposit_amount || 0),
      paid: Number(tenant.deposit_paid || 0),
      balance: Math.max(0, Number(tenant.deposit_amount || 0) - Number(tenant.deposit_paid || 0)),
    },
    outstanding,
    totals: {
      arrears,
      unpaid_rent: unpaidRent,
      garbage_fee: garbageShortfall,
      water_fee: waterShortfall,
      penalties: penaltiesTotal,
      outstanding_total: outstandingTotal,
    },
  };
}

async function getTenantStatement(tenantCode, period) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const house = tenant.house_id ? await getHouse(tenant.house_id) : null;

  // ── Statement period (YYYY-MM). Default = current month. ────────────────
  const now = new Date();
  const currentPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const stmtPeriod = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(period || '')) ? String(period) : currentPeriod;
  const [sy, sm] = stmtPeriod.split('-').map(Number);
  const periodEndDay = new Date(Date.UTC(sy, sm, 0)).getUTCDate();
  const periodStart = `${stmtPeriod}-01`;
  const periodEnd = `${stmtPeriod}-${String(periodEndDay).padStart(2, '0')}`;
  const periodLabel = new Date(sy, sm - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  // pg returns DATE columns as JS Dates — normalise to 'YYYY-MM'.
  const ymOf = (d) => {
    if (d == null || d === '') return null;
    if (typeof d === 'string') {
      const s = d.slice(0, 7);
      return /^\d{4}-\d{2}/.test(s) ? s : null;
    }
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return null;
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
  };

  // ── Same records the Tenant Dashboard reads (live tenancy only) ──────────
  // PLUS deposit rows currently allocated to this tenant (exit cancellation /
  // unit transfer keep the ORIGINAL deposit payment identity attached to the
  // tenant via the allocation columns even when the row is sealed).
  const paymentsRes = await query(
    `SELECT p.*, p.payment_date::text AS payment_date
       FROM payments p
      WHERE (p.allocation_tenant_code = $1 OR (p.allocation_tenant_code IS NULL AND p.tenant_code = $1 AND p.tenancy_id IS NULL))
        AND p.status = 'Approved'
      ORDER BY p.payment_date ASC, p.id ASC`,
    [tenantCode]
  );
  const payments = paymentsRes.rows.map(r => ({ ...r, amount: Number(r.amount) }));
  // DEPOSIT REFUND UTILIZATION entries — internal allocations of an existing
  // deposit refund (never cash) — appear on the statement's payment history
  // with their own internal reference.
  try {
    const utilRows = await listDepositRefundUtilizations({ tenantCode });
    for (const u of utilRows) {
      const isSdu = u.settlement_mode === 'security_deposit_utilization';
      const isSource = u.original_tenant_code === tenantCode;
      payments.push({
        id: isSdu && u.receipt_document_id ? `sdu:${u.receipt_document_id}` : `dru-${u.id}`,
        kind: isSdu ? 'security_deposit_utilization' : 'deposit_refund_utilization',
        direction: isSource ? 'source' : 'destination',
        payment_type: isSdu ? 'security_deposit_utilization' : 'deposit_refund_utilization',
        status: 'Approved',
        amount: Number(u.amount_utilized || 0),
        payment_date: localDate(u.utilization_date),
        receipt_number: isSdu ? (u.receipt_number || u.utilization_ref) : u.utilization_ref,
        mpesa_reference: u.original_deposit_reference || null,
        notes: isSdu
          ? `${isSource ? 'REFUNDED – VIA DEPOSIT UTILIZATION' : 'SECURITY DEPOSIT UTILIZATION RECEIVED'} — ${u.source_unit || u.original_tenant_code} → ${u.destination_unit || u.destination_tenant_code} (internal allocation — not cash)`
          : 'Deposit refund utilization (internal allocation — not cash)',
        internal_utilization: isSdu,
      });
    }
  } catch (_) { /* utilizations are additive — never block the statement */ }
  const pens = (await query(
    `SELECT * FROM penalties WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL))
      ORDER BY COALESCE(invoice_date, created_at) ASC, id ASC`,
    [tenantCode]
  )).rows;
  // Water-ONLY invoices: the legacy bundled rent+utility rows double-bill
  // rent and garbage (already charged as rent/garbage below) and pull previous
  // periods into the month's charges - exclude them (SS6: 9,300.80 "water"
  // rows that were really Sept rent+garbage+100.80 water).
  const waters = (await query(
    `SELECT * FROM water_invoices WHERE (allocation_tenant_code = $1 OR (allocation_tenant_code IS NULL AND tenant_code = $1 AND tenancy_id IS NULL))
      AND ${WATER_ONLY_SQL}
      ORDER BY billing_month ASC, id ASC`,
    [tenantCode]
  )).rows;

  // Monthly buckets — payments split: charge payments (dashboard billing
  // logic: deposits excluded) vs every receipt (history table).
  const payChargesByMonth = {};
  const payAllByMonth = {};
  for (const p of payments) {
    // Billing period is canonical (approval/reconciliation/rollover all use it).
    // payment_date is only the fallback for legacy rows and internal entries.
    const m = billingMonthOfPayment(p);
    if (!m) continue;
    payAllByMonth[m] = (payAllByMonth[m] || 0) + p.amount;
    if (p.payment_type !== 'deposit') payChargesByMonth[m] = (payChargesByMonth[m] || 0) + chargePaymentAmount(p);
  }
  const chargesByMonth = {};
  for (const p of pens) {
    const m = ymOf(p.invoice_date || p.created_at);
    if (!m) continue;
    chargesByMonth[m] = (chargesByMonth[m] || 0) + Number(p.amount || 0);
  }
  for (const w of waters) {
    const m = w.billing_month ? String(w.billing_month).slice(0, 7) : ymOf(w.created_at);
    if (!m) continue;
    chargesByMonth[m] = (chargesByMonth[m] || 0) + Number(w.total_amount || 0);
  }

  // Billing anchor = earliest month the tenancy was chargeable.
  const anchorCandidates = [ymOf(tenant.move_in_date), ...Object.keys(payAllByMonth), ...Object.keys(chargesByMonth)]
    .filter(Boolean).sort();
  const activeFrom = anchorCandidates[0] || stmtPeriod;
  const rentAmount = Number(tenant.rent_amount || 0);
  const garbageFee = Number(tenant.garbage_fee_amount || 0);

  const monthsBefore = [];
  {
    let [y, m] = activeFrom.split('-').map(Number);
    let guard = 0;
    while ((y < sy || (y === sy && m < sm)) && guard++ < 240) {
      monthsBefore.push(`${y}-${String(m).padStart(2, '0')}`);
      m++; if (m > 12) { m = 1; y++; }
    }
  }

  const reconciled = await managementReconciled(tenantCode);
  const pendingInvoices = pens.filter(i => i.status !== 'Paid');
  const pendingChargesAmount = pendingInvoices.reduce((s, i) => s + Number(i.amount || 0), 0);
  const waterShortfall = Math.max(0, Number(tenant.water_charge_amount || 0) - Number(tenant.water_charge_paid || 0));
  const garbageOneTime = String(tenant.garbage_fee_frequency || 'monthly') === 'one_time';

  // Opening balance brought forward: cumulative months charged (full rent +
  // full monthly garbage fee + recorded charges) minus charge payments —
  // exactly the dashboard's month ledger, reconstructed from records.
  // An audited management correction makes the signed tenant counters the
  // authority instead, so old raw records cannot resurrect a false balance.
  let opening = 0;
  const useAuthoritative = reconciled && authoritativeCountersApply(tenant, stmtPeriod);
  if (useAuthoritative) {
    opening = Number(tenant.arrears || 0);
  } else {
    for (const m of monthsBefore) {
      opening += rentAmount + garbageFee + (chargesByMonth[m] || 0) - (payChargesByMonth[m] || 0);
    }
  }

  const inTenancy = stmtPeriod >= activeFrom;
  const rentCharged = inTenancy ? rentAmount : 0;        // full rent for the month
  const garbageCharged = inTenancy
    ? (garbageOneTime ? Math.max(0, garbageFee - Number(tenant.garbage_fee_paid || 0)) : garbageFee)
    : 0;
  let chargesPeriod = useAuthoritative
    ? roundMoney(waterShortfall + pendingChargesAmount)
    : (chargesByMonth[stmtPeriod] || 0); // recorded during the month
  const rawPaymentsPeriod = payChargesByMonth[stmtPeriod] || 0; // received this month (billing payments)
  // Audited management corrections make the tenant counters authoritative for
  // the cycle they describe. Raw receipt regrouping still drives ordinary and
  // non-current periods.
  const paymentsPeriod = useAuthoritative
    ? authoritativeCycleCash(tenant)
    : rawPaymentsPeriod;
  let totalDue = opening + rentCharged + garbageCharged + chargesPeriod;
  const creditBalance = Number(tenant.credit_balance || 0);
  const advanceRentBalance = Number(tenant.advance_rent_balance || 0);
  // A future/full-month marker means rent was already consumed into coverage;
  // only the partial remainder in the marker month is a current-period credit.
  // A corrected cycle's rent_paid already includes the consumed advance (the
  // reconciliation engine writes it there). Subtracting the pool again would
  // double-count EX304/SB1/SS5 credits on statements and PDFs.
  const advanceApplied = useAuthoritative ? 0 : advanceAppliedForPeriod(tenant, stmtPeriod);
  const appliedCredits = creditBalance + advanceApplied;
  const outstandingBeforeCorrection = Math.max(0, totalDue - paymentsPeriod - appliedCredits);
  const waterMonthOf = (w) => w.billing_month
    ? String(w.billing_month).slice(0, 7) : ymOf(w.created_at);
  const liveWater = (w) => !/^(PAID|VOID)$/i.test(String(w.status || ''));
  const statementWaterBilled = waters
    .filter((w) => liveWater(w) && waterMonthOf(w) === stmtPeriod)
    .reduce((s, w) => s + Number(w.total_amount || 0), 0);
  // A water-only invoice with payment_month = this cycle but an earlier
  // billing_month has already been folded into `opening` by the month ledger.
  // Tell the shared helper so it does not add the same invoice a second time.
  const priorCycleWaterInOpening = useAuthoritative ? 0 : waters
    .filter((w) => liveWater(w) && String(w.payment_month || '').slice(0, 7) === stmtPeriod
      && waterMonthOf(w) < stmtPeriod)
    .reduce((s, w) => s + Number(w.total_amount || 0), 0);
  const finalContext = await getFinalOutstandingContext(tenant, {
    period: stmtPeriod,
    base: outstandingBeforeCorrection,
    penalties: pendingChargesAmount,
    waterAlreadyBilled: roundMoney(statementWaterBilled + priorCycleWaterInOpening),
    advanceAlreadyCredited: advanceApplied,
  });
  const outstandingBalance = finalContext ? finalContext.final_outstanding : outstandingBeforeCorrection;
  // A live water-only invoice can belong to this payment cycle even when its
  // billing month is earlier. Surface it in the statement charge list/ledger so
  // the printed arithmetic agrees with the final balance; the invoice itself is
  // never changed or regenerated.
  const statementWaterCorrection = roundMoney(finalContext?.report?.water_due_delta || 0);
  if (statementWaterCorrection > 0) {
    chargesPeriod = roundMoney(chargesPeriod + statementWaterCorrection);
    totalDue = roundMoney(totalDue + statementWaterCorrection);
  }
  const paidUpTo = computeRentPaidUpTo(tenant, payments);

  // History tables — strictly the selected period (all-time records are NOT
  // mixed in; deposits appear in history but never in the monthly total).
  const periodPayments = payments.filter(p => billingMonthOfPayment(p) === stmtPeriod);

  const chargeRows = [];
  for (const p of pens) {
    const m = ymOf(p.invoice_date || p.created_at);
    if (m !== stmtPeriod) continue;
    chargeRows.push({
      row_key: `P${p.id}`,
      invoice_number: p.invoice_number || null,
      invoice_date: p.invoice_date || p.created_at,
      description: p.description || '',
      category: p.category || 'penalty',
      status: p.status || 'Pending',
      amount: Number(p.amount || 0),
    });
  }
  for (const w of waters) {
    const m = w.billing_month ? String(w.billing_month).slice(0, 7) : ymOf(w.created_at);
    if (m !== stmtPeriod) continue;
    chargeRows.push({
      row_key: `W${w.id}`,
      invoice_number: w.wtr_number || null,
      invoice_date: w.due_date || w.created_at,
      description: `Water charges ${w.billing_month}${Number(w.units_used || 0) ? ` (${w.units_used} units)` : ''}`,
      category: 'water',
      status: w.status || 'Issued',
      amount: Number(w.total_amount || 0),
    });
  }
  if (statementWaterCorrection > 0) {
    const invoices = (finalContext?.evidence?.water_invoices || []).join(', ') || 'Water invoice';
    chargeRows.push({
      row_key: 'W-AUDIT',
      invoice_number: invoices,
      invoice_date: `${stmtPeriod}-01`,
      description: `Water invoices payable in ${stmtPeriod}`,
      category: 'water',
      status: 'Issued',
      amount: statementWaterCorrection,
    });
  }
  chargeRows.sort((a, b) => String(a.invoice_date).localeCompare(String(b.invoice_date)));

  // Pending breakdown kept for backwards compatibility with existing consumers.
  const pendingChargesTotal = pendingChargesAmount;
  const pendingPenalties = pendingInvoices.filter(i => (i.category || 'penalty') === 'penalty').reduce((s, i) => s + Number(i.amount || 0), 0);
  const pendingMaintenance = pendingInvoices.filter(i => i.category === 'maintenance').reduce((s, i) => s + Number(i.amount || 0), 0);
  const pendingOther = pendingInvoices.filter(i => i.category === 'other').reduce((s, i) => s + Number(i.amount || 0), 0);

  const rentPaidThisMonth = Number(tenant.rent_paid_this_month || 0);
  const remainingRentForMonth = Math.max(0, rentAmount - rentPaidThisMonth);
  const garbageFeePaid = Number(tenant.garbage_fee_paid || 0);
  const garbageShortfall = Math.max(0, garbageFee - garbageFeePaid);
  const depositAmount = Number(tenant.deposit_amount || 0);
  const depositPaid = Number(tenant.deposit_paid || 0);
  const waterChargeAmount = Number(tenant.water_charge_amount || 0);
  const waterChargePaid = Number(tenant.water_charge_paid || 0);

  return {
    tenant: {
      id: tenant.tenant_code,
      tenant_code: tenant.tenant_code,
      name: tenant.name,
      phone_number: tenant.phone_number,
      property_name: house ? house.house_name : (tenant.property_name || ''),
      unit_label: tenant.unit_label,
      rent_amount: rentAmount,
      move_in_date: tenant.move_in_date,
      rent_due_date: tenant.rent_due_date,
      status: tenant.status,
    },
    house: {
      paybill_number: house ? house.paybill_number : (tenant.house_id || null),
      house_name: house ? house.house_name : null,
      payment_instructions: getPaymentInstructionsText(house, tenant.tenant_code),
    },
    summary: {
      period: stmtPeriod,
      period_start: periodStart,
      period_end: periodEnd,
      period_label: periodLabel,
      // Monthly Financial Summary (rows 1–7, in statement order)
      arrears: opening,                     // 1. opening balance brought forward
      opening_balance: opening,
      rent_due: rentCharged,                // 2. full rent charged for the month
      garbage_fee: garbageCharged,          // 3. FULL garbage fee applicable this month
      pending_charges: chargesPeriod,       // 4. charges recorded during the month
      total_charges: totalDue,              // 5. total amount due
      total_payments: paymentsPeriod,       // 6. payments received during the month
      outstanding_balance: outstandingBalance, // 7. final outstanding after scoped corrections
      outstanding_balance_before_correction: outstandingBeforeCorrection,
      final_outstanding_context: finalContext,
      // Existing dashboard fields (preserved for the rest of the document)
      rent_amount: rentAmount,
      rent_paid_this_month: rentPaidThisMonth,
      remaining_rent_for_month: remainingRentForMonth,
      garbage_fee_amount: garbageFee,
      garbage_fee_paid: garbageFeePaid,
      garbage_fee_balance: garbageShortfall,
      water_charge_amount: waterChargeAmount,
      water_charge_paid: waterChargePaid,
      water_charge_balance: waterShortfall,
      pending_charges_all_time: pendingChargesTotal,
      penalty_pending: pendingPenalties,
      maintenance_pending: pendingMaintenance,
      other_charges_pending: pendingOther,
      deposit_amount: depositAmount,
      deposit_paid: depositPaid,
      deposit_balance: Math.max(0, depositAmount - depositPaid),
      // ORIGINAL deposit payment identity (follows the tenant across exit
      // cancellations, restorations and unit transfers — never regenerated)
      deposit_reference: await (async () => {
        const dp = await getDepositPaymentFor(tenantCode).catch(() => null);
        return dp ? {
          code: dp.mpesa_reference || null,
          receipt_number: dp.receipt_number || null,
          payment_date: dp.payment_date_text || (dp.payment_date ? String(dp.payment_date).slice(0, 10) : null),
          amount: Number(dp.amount || 0),
        } : null;
      })(),
      credit_balance: creditBalance,
      advance_rent_until: tenant.advance_rent_until || null,
      advance_rent_balance: advanceRentBalance,
      advance_coverage: paidUpTo?.advance_coverage || reconstructAdvanceCoverage(tenant),
      advance_applied: advanceApplied,
      applied_credits: appliedCredits,
      paid_up_to: paidUpTo?.paid_up_to || null,
      paid_up_to_month: paidUpTo?.paid_up_to_month || null,
      next_rent_due_from_paid_up_to: paidUpTo?.next_rent_due || null,
      monthly_obligation: paidUpTo?.monthly_obligation || null,
      payments_all_time: payments.filter((p) => !p.internal_utilization).reduce((s, p) => s + p.amount, 0),
    },
    payments: periodPayments,
    invoices: chargeRows,
  };
}

async function getRentInvoiceData(tenantCode, billingPeriod) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const house = tenant.house_id ? await getHouse(tenant.house_id) : null;

  const now = new Date();
  const period = billingPeriod || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const [yearStr, monthStr] = String(period).split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const periodLabel = new Date(year, month - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const fromDate = `${year}-${String(month).padStart(2, '0')}-01`;
  // Last day of billing month, timezone-safe (avoids toISOString UTC offset)
  const toDateEnd = `${year}-${String(month).padStart(2, '0')}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`;

  const pending = await listPendingPenalties(tenantCode);
  const pendingByCat = { penalty: [], maintenance: [], other: [] };
  for (const p of pending) {
    const cat = pendingByCat[p.category || 'other'] ? p.category || 'other' : 'other';
    pendingByCat[cat].push(p);
  }
  const sum = arr => arr.reduce((s, i) => s + Number(i.amount || 0), 0);

  const paymentsRes = await query(
    `SELECT p.*, p.payment_date::text AS payment_date
     FROM payments p
     WHERE p.tenant_code = $1 AND p.status = 'Approved' AND COALESCE(p.payment_type, 'rent') <> 'deposit'
       AND (
         (NULLIF(p.billing_period, '') IS NOT NULL AND p.billing_period = $2)
         OR (NULLIF(p.billing_period, '') IS NULL AND p.payment_date >= $3 AND p.payment_date <= $4)
       )
     ORDER BY p.payment_date ASC, p.id ASC`,
    [tenantCode, period, fromDate, toDateEnd]
  );
  const payments = paymentsRes.rows.map(r => ({ ...r, amount: Number(r.amount) }));
  // Internal deposit utilizations are shown in history but are NOT cash
  // collections and never feed the statement's "payments received" total.
  const rawPaymentsReceived = payments.reduce((s, p) => s + chargePaymentAmount(p), 0);
  const reconciled = await managementReconciled(tenantCode);
  const useAuthoritative = reconciled && authoritativeCountersApply(tenant, period);
  const paymentsReceived = useAuthoritative
    ? authoritativeCycleCash(tenant)
    : rawPaymentsReceived;

  const rentAmount = Number(tenant.rent_amount || 0);
  const garbageFeeAmount = Number(tenant.garbage_fee_amount || 0);
  // Monthly garbage is billed in full each cycle and then paid by that cycle's
  // receipt. Using only the SHORTFALL here made the invoice show a false
  // overpayment whenever the charge had already been settled.
  const garbageOneTime = String(tenant.garbage_fee_frequency || 'monthly') === 'one_time';
  const garbageCharge = garbageOneTime
    ? Math.max(0, garbageFeeAmount - Number(tenant.garbage_fee_paid || 0))
    : garbageFeeAmount;
  const waterShortfall = Math.max(0, Number(tenant.water_charge_amount || 0) - Number(tenant.water_charge_paid || 0));

  const openingBalance = Number(tenant.arrears || 0);
  const charges = {
    rent: rentAmount,
    garbage: garbageCharge,
    water: waterShortfall,
    penalties: sum(pendingByCat.penalty),
    maintenance: sum(pendingByCat.maintenance),
    other: sum(pendingByCat.other),
  };
  charges.subtotal = charges.rent + charges.garbage + charges.water + charges.penalties + charges.maintenance + charges.other;

  const totalDue = openingBalance + charges.subtotal;
  const creditBalance = Number(tenant.credit_balance || 0);
  const advanceRent = Number(tenant.advance_rent_balance || 0);
  // Future advance is NOT a current-month overpayment. Only a full/earlier
  // coverage marker (already consumed at approval) or the exact partial
  // remainder in this period reduces the invoice.
  // Corrected counters already carry the consumed advance in rent_paid; the
  // pool must not be deducted a second time on the invoice/PDF.
  const advanceApplied = useAuthoritative ? 0 : advanceAppliedForPeriod(tenant, period);
  const appliedCredits = creditBalance + advanceApplied;
  const rawBalance = totalDue - paymentsReceived - appliedCredits;

  // The same evidence-gated derivation used by the profile, dashboard and
  // report adjusts only the displayed invoice figures — the saved receipt and
  // allocation remain exactly as approved.
  const finalContext = await getFinalOutstandingContext(tenant, {
    period,
    base: rawBalance,
    penalties: sum(pending.map((p) => p.amount)),
    advanceAlreadyCredited: advanceApplied,
  });
  const waterCorrection = roundMoney(finalContext?.report?.water_due_delta || 0);
  if (waterCorrection > 0) {
    charges.water = roundMoney(charges.water + waterCorrection);
    charges.subtotal = roundMoney(charges.subtotal + waterCorrection);
  }
  const correctedTotalDue = roundMoney(totalDue + waterCorrection);
  const closingBalance = finalContext ? finalContext.final_outstanding : Math.max(0, rawBalance);
  const overpayment = finalContext ? Math.max(0, -finalContext.signed_balance) : Math.max(0, -rawBalance);
  const paidUpTo = await getRentPaidUpTo(tenantCode);

  return {
    tenant: {
      id: tenant.tenant_code,
      tenant_code: tenant.tenant_code,
      name: tenant.name,
      phone_number: tenant.phone_number,
      property_name: tenant.property_name,
      unit_label: tenant.unit_label,
      rent_amount: rentAmount,
      move_in_date: tenant.move_in_date,
      rent_due_date: tenant.rent_due_date,
      status: tenant.status,
    },
    house: {
      paybill_number: house ? house.paybill_number : (tenant.house_id || null),
      house_name: house ? house.house_name : null,
      payment_instructions: getPaymentInstructionsText(house, tenant.tenant_code),
    },
    billing: { period, period_label: periodLabel, from_date: fromDate, to_date: toDateEnd },
    opening_balance: openingBalance,
    charges,
    total_due: correctedTotalDue,
    total_due_before_correction: totalDue,
    payments_received: paymentsReceived,
    credit_balance: creditBalance,
    advance_rent: advanceRent,
    advance_coverage: paidUpTo?.advance_coverage || reconstructAdvanceCoverage(tenant),
    advance_applied: advanceApplied,
    applied_credits: appliedCredits,
    overpayment,
    closing_balance: closingBalance,
    closing_balance_before_correction: Math.max(0, rawBalance),
    final_outstanding_context: finalContext,
    paid_up_to: paidUpTo?.paid_up_to || null,
    paid_up_to_month: paidUpTo?.paid_up_to_month || null,
    next_rent_due_from_paid_up_to: paidUpTo?.next_rent_due || null,
    payments,
    pending_items: pending,
  };
}

function normalizeMaterial(m, idx) {
  return {
    id: m.id || idx + 1,
    name: m.name || '',
    quantity: Number(m.quantity || 0),
    unit_cost: Number(m.unit_cost || 0),
    total: Number(m.total || 0) || (Number(m.quantity || 0) * Number(m.unit_cost || 0)),
    supplier: m.supplier || '',
    purchase_date: m.purchase_date || '',
    receipt_ref: m.receipt_ref || '',
  };
}

function normalizeWorkItems(items) {
  const list = Array.isArray(items) ? items : [];
  return list.map((it, idx) => {
    const materials = Array.isArray(it.materials) ? it.materials.map((m, mi) => normalizeMaterial(m, mi)) : [];
    const materialCost = materials.reduce((s, m) => s + Number(m.total || 0), 0) || Number(it.material_cost || 0);
    const labourCost = Number(it.labour_cost || 0);
    return {
      issue_no: it.issue_no || idx + 1,
      unit_code: it.unit_code || '',
      problem: it.problem || '',
      work_required: it.work_required || '',
      work_done: it.work_done || '',
      materials: materials,
      material_names: it.material_names || (materials.length ? materials.map(m => m.name).filter(Boolean).join(', ') : (typeof it.materials === 'string' ? it.materials : '')),
      responsible_party: it.responsible_party || 'Pending Assessment',
      mgmt_note: it.mgmt_note || '',
      trade: it.trade || '',
      payment_status: it.payment_status || 'Pending Assessment',
      status: it.status || 'Pending',
      labour_cost: labourCost,
      material_cost: materialCost,
      total_cost: labourCost + materialCost,
      amount_paid: Number(it.amount_paid || 0),
    };
  });
}

async function createWorkOrder(data) {
  if (data.client_txn_id) {
    const existing = await findRecordByClientTxnId('work_orders', data.client_txn_id);
    if (existing) return { ...existing, _idempotentReplay: true };
  }
  const woNumber = await generateWorkOrderNumber();
  const items = normalizeWorkItems(data.items);
  const totalCost = items.reduce((s, it) => s + Number(it.labour_cost || 0) + Number(it.material_cost || 0), 0);
  const res = await query(
    `INSERT INTO work_orders (
       wo_number, property_name, house_paybill_number, unit_codes, caretaker_name,
       date_requested, date_work_started, date_completed,
       technician_name, technician_phone, date_assigned, expected_completion,
       status, priority, items, actual_work_completed, materials_used, labour_involved, total_cost, notes,
       client_txn_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
     RETURNING *`,
    [
      woNumber,
      data.property_name || '',
      data.house_paybill_number || null,
      data.unit_codes || null,
      data.caretaker_name || null,
      data.date_requested || null,
      data.date_work_started || null,
      data.date_completed || null,
      data.technician_name || null,
      data.technician_phone || null,
      data.date_assigned || null,
      data.expected_completion || null,
      data.status || 'Pending',
      data.priority || 'Medium',
      JSON.stringify(items),
      data.actual_work_completed || null,
      data.materials_used || null,
      data.labour_involved || null,
      data.total_cost != null ? Number(data.total_cost) : totalCost,
      data.notes || null,
      data.client_txn_id || null,
    ]
  );
  return res.rows[0];
}

async function getWorkOrder(id) {
  const res = await query('SELECT * FROM work_orders WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function listWorkOrders({ status, limit = 100, offset = 0 } = {}) {
  const params = [];
  let q = 'SELECT * FROM work_orders';
  if (status) {
    params.push(status);
    q += ` WHERE status = $${params.length}`;
  }
  q += ' ORDER BY created_at DESC LIMIT $' + (params.length + 1) + ' OFFSET $' + (params.length + 2);
  params.push(Number(limit), Number(offset));
  const res = await query(q, params);
  return res.rows;
}

async function updateWorkOrder(id, data) {
  const existing = await getWorkOrder(id);
  if (!existing) return null;

  let items = existing.items;
  if (data.items) items = normalizeWorkItems(data.items);

  const labourTotal = Array.isArray(items)
    ? items.reduce((s, it) => s + Number(it.labour_cost || 0), 0)
    : Number(existing.labour_total || 0);

  let totalCost = Number(data.total_cost);
  if (!Number.isFinite(totalCost) || totalCost <= 0) {
    totalCost = labourTotal + (Array.isArray(items) ? items.reduce((s, it) => s + Number(it.material_cost || 0), 0) : Number(existing.material_total || 0));
  }

  const res = await query(
    `UPDATE work_orders SET
       property_name = COALESCE($2, property_name),
       house_paybill_number = COALESCE($3, house_paybill_number),
       unit_codes = COALESCE($4, unit_codes),
       caretaker_name = COALESCE($5, caretaker_name),
       date_requested = COALESCE($6, date_requested),
       date_work_started = COALESCE($7, date_work_started),
       date_completed = COALESCE($8, date_completed),
       technician_name = COALESCE($9, technician_name),
       technician_phone = COALESCE($10, technician_phone),
       date_assigned = COALESCE($11, date_assigned),
       expected_completion = COALESCE($12, expected_completion),
       status = COALESCE($13, status),
       priority = COALESCE($14, priority),
       items = $15,
       actual_work_completed = COALESCE($16, actual_work_completed),
       materials_used = COALESCE($17, materials_used),
       labour_involved = COALESCE($18, labour_involved),
       total_cost = COALESCE($19, total_cost),
       notes = COALESCE($20, notes),
       updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [
      id,
      data.property_name, data.house_paybill_number, data.unit_codes, data.caretaker_name,
      data.date_requested, data.date_work_started, data.date_completed,
      data.technician_name, data.technician_phone, data.date_assigned, data.expected_completion,
      data.status, data.priority, JSON.stringify(items),
      data.actual_work_completed, data.materials_used, data.labour_involved, totalCost, data.notes,
    ]
  );
  return res.rows[0] || null;
}

async function deleteWorkOrder(id) {
  const res = await query('DELETE FROM work_orders WHERE id = $1', [id]);
  return res.rowCount > 0;
}

// ===========================================================================
// MAINTENANCE CHARGES & MONTHLY REPORTS
// ===========================================================================

/**
 * Create maintenance_charges records for every issue in a completed work order.
 * For tenant-responsible issues, also creates a penalty (category='maintenance')
 * on the tenant so it enters the payment allocation chain.
 */
async function createMaintenanceChargesFromWO(woId) {
  const wo = await getWorkOrder(woId);
  if (!wo) return [];
  const items = Array.isArray(wo.items) ? wo.items : [];
  if (!items.length) return [];

  const chargeMonth = wo.date_completed
    ? new Date(wo.date_completed).toISOString().slice(0, 7)
    : new Date().toISOString().slice(0, 7);

  const charges = [];
  for (const it of items) {
    const materialCost = Number(it.material_cost || 0);
    const labourCost = Number(it.labour_cost || 0);
    const totalCost = materialCost + labourCost;
    const party = it.responsible_party || 'Pending Assessment';
    const isTenant = party.toLowerCase().includes('tenant');

    // Look up tenant by unit_code (unit_code matches tenant_code)
    let tenantCode = null;
    let tenantName = null;
    if (it.unit_code) {
      const tenant = await getTenant(it.unit_code);
      if (tenant) {
        tenantCode = tenant.tenant_code;
        tenantName = tenant.name;
      }
    }

    let penaltyId = null;
    let recoveryStatus = 'Pending Assessment';
    let amountCharged = 0;

    if (isTenant && tenantCode && totalCost > 0) {
      // Create a maintenance-category penalty on the tenant
      const penalty = await query(
        `INSERT INTO penalties (tenant_code, amount, category, description, status, invoice_date)
         VALUES ($1, $2, 'maintenance', $3, 'Pending', CURRENT_DATE)
         RETURNING id`,
        [tenantCode, totalCost, `WO ${wo.wo_number} Issue ${it.issue_no}: ${it.problem || ''}`]
      );
      penaltyId = penalty.rows[0]?.id || null;
      recoveryStatus = 'Pending';
      amountCharged = totalCost;
    } else if (party.toLowerCase().includes('management') || party.toLowerCase().includes('owner')) {
      recoveryStatus = 'N/A';
    }

    const res = await query(
      `INSERT INTO maintenance_charges (
         work_order_id, wo_number, issue_no, unit_code, tenant_code, tenant_name,
         problem, repair_description, material_cost, labour_cost, total_cost,
         responsible_party, recovery_status, amount_charged, amount_recovered,
         penalty_id, charge_month
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING *`,
      [
        woId, wo.wo_number, it.issue_no || 0, it.unit_code || null,
        tenantCode, tenantName, it.problem || null, it.work_required || null,
        materialCost, labourCost, totalCost, party, recoveryStatus,
        amountCharged, 0, penaltyId, chargeMonth,
      ]
    );
    charges.push(res.rows[0]);
  }
  return charges;
}

/**
 * Update charge recovery when a payment settles the linked penalty.
 * Called from the payment approval flow when a maintenance penalty is paid.
 */
async function updateChargeRecovery(penaltyId, paymentId, receiptNumber, mpesaRef) {
  const chargeRes = await query(
    `SELECT * FROM maintenance_charges WHERE penalty_id = $1`, [penaltyId]
  );
  const charge = chargeRes.rows[0];
  if (!charge) return null;

  const penaltyRes = await query(`SELECT amount FROM penalties WHERE id = $1`, [penaltyId]);
  const penaltyAmount = Number(penaltyRes.rows[0]?.amount || 0);
  const newRecovered = Number(charge.amount_recovered || 0) + penaltyAmount;
  const newStatus = newRecovered >= Number(charge.total_cost) ? 'Paid' : 'Partially Recovered';

  const res = await query(
    `UPDATE maintenance_charges SET
       recovery_status = $2, amount_recovered = $3, payment_id = $4,
       receipt_number = $5, transaction_reference = $6, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [charge.id, newStatus, newRecovered, paymentId, receiptNumber || null, mpesaRef || null]
  );
  return res.rows[0];
}

/**
 * Build the monthly report data for a given month and property.
 * Aggregates revenue, maintenance expenses, tenant recovery and outstanding.
 */
async function buildMonthlyReportData(month, housePaybill, asOf = null) {
  const monthStart = `${month}-01`;
  const d = new Date(`${month}-15T12:00:00`);
  d.setMonth(d.getMonth() + 1);
  const monthEnd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  // A snapshot generated by the 6:00 a.m. rollover must never include a genuine
  // payment posted later. The execution timestamp is the single cut-off.
  const postedBy = asOf ? (asOf instanceof Date ? asOf : new Date(asOf)).toISOString() : null;

  // Revenue: approved payments BELONGING to this month — billing_period is
  // authoritative (an early payment for a future cycle stays in that future
  // month), with payment_date as the legacy fallback. A posting cut-off keeps
  // archived snapshots honest without deleting the genuine later transaction.
  let revenueQ = `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*)::int AS count FROM payments
    WHERE status = 'Approved' AND (billing_period = $3
      OR ((billing_period IS NULL OR billing_period = '') AND payment_date >= $1 AND payment_date < $2))`;
  const revenueParams = [monthStart, monthEnd, month];
  if (postedBy) {
    revenueQ += ` AND COALESCE(approved_at, recorded_at, payment_date) <= $${revenueParams.length + 1}`;
    revenueParams.push(postedBy);
  }
  if (housePaybill) {
    revenueQ += ` AND tenant_code IN (SELECT tenant_code FROM tenants WHERE house_paybill_number = $${revenueParams.length + 1})`;
    revenueParams.push(housePaybill);
  }
  const revenueRes = await query(revenueQ, revenueParams);
  const totalRevenue = Number(revenueRes.rows[0]?.total || 0);
  const paymentCount = revenueRes.rows[0]?.count || 0;

  // Deposits collected for this month (same billing/allocation and cut-off rules)
  let depositQ = `SELECT COALESCE(SUM(amount), 0) AS total FROM payments
    WHERE status = 'Approved' AND payment_type = 'deposit'
      AND (billing_period = $3
        OR ((billing_period IS NULL OR billing_period = '') AND payment_date >= $1 AND payment_date < $2))`;
  const depositParams = [monthStart, monthEnd, month];
  if (postedBy) {
    depositQ += ` AND COALESCE(approved_at, recorded_at, payment_date) <= $${depositParams.length + 1}`;
    depositParams.push(postedBy);
  }
  if (housePaybill) {
    depositQ += ` AND tenant_code IN (SELECT tenant_code FROM tenants WHERE house_paybill_number = $${depositParams.length + 1})`;
    depositParams.push(housePaybill);
  }
  const depositRes = await query(depositQ, depositParams);
  const totalDeposits = Number(depositRes.rows[0]?.total || 0);

  // Deposit applications (deposit used for rent) this month
  let daQ = `SELECT COALESCE(SUM(amount_applied), 0) AS total, COALESCE(SUM(rent_loss_amount), 0) AS losses FROM deposit_applications WHERE billing_period = $1 AND status = 'Active'`;
  const daParams = [month];
  if (housePaybill) {
    daQ += ` AND house_paybill_number = $2`;
    daParams.push(housePaybill);
  }
  const daRes = await query(daQ, daParams);
  const totalDepositApplied = Number(daRes.rows[0]?.total || 0);
  const totalRentLoss = Number(daRes.rows[0]?.losses || 0);

  // Total expected rent for this month (sum of rent_amount for active tenants)
  let expectedQ = `SELECT COALESCE(SUM(rent_amount), 0) AS total FROM tenants WHERE status != 'Vacant'`;
  const expectedParams = [];
  if (housePaybill) {
    expectedQ += ` AND house_paybill_number = $1`;
    expectedParams.push(housePaybill);
  }
  const expectedRes = await query(expectedQ, expectedParams);
  const totalExpectedRent = Number(expectedRes.rows[0]?.total || 0);

  // Maintenance charges for this month — exclude orphaned charges (deleted work orders)
  let mcQ = `SELECT mc.* FROM maintenance_charges mc LEFT JOIN work_orders wo ON mc.work_order_id = wo.id WHERE mc.charge_month = $1 AND wo.id IS NOT NULL`;
  const mcParams = [month];
  if (housePaybill) {
    mcQ = `SELECT mc.* FROM maintenance_charges mc JOIN work_orders wo ON mc.work_order_id = wo.id WHERE mc.charge_month = $1 AND wo.house_paybill_number = $2`;
    mcParams.push(housePaybill);
  }
  const mcRes = await query(mcQ, mcParams);
  const allCharges = mcRes.rows;

  const mgmtExpenses = allCharges.filter(c => {
    const p = String(c.responsible_party || '').toLowerCase();
    return p.includes('management') || p.includes('owner');
  });
  const tenantCharges = allCharges.filter(c => {
    const p = String(c.responsible_party || '').toLowerCase();
    return p.includes('tenant');
  });

  const totalMaterialCosts = allCharges.reduce((s, c) => s + Number(c.material_cost || 0), 0);
  const totalLabourCosts = allCharges.reduce((s, c) => s + Number(c.labour_cost || 0), 0);
  const totalMaintenanceExpenses = allCharges.reduce((s, c) => s + Number(c.total_cost || 0), 0);
  const totalMgmtPaid = mgmtExpenses.reduce((s, c) => s + Number(c.total_cost || 0), 0);
  const totalTenantResponsible = tenantCharges.reduce((s, c) => s + Number(c.total_cost || 0), 0);
  const totalRecovered = tenantCharges.reduce((s, c) => s + Number(c.amount_recovered || 0), 0);
  const totalOutstanding = totalTenantResponsible - totalRecovered;

  // Maintenance charges raised (penalties created) and paid this month
  const chargesRaised = allCharges.reduce((s, c) => s + Number(c.amount_charged || 0), 0);
  const chargesPaid = allCharges.reduce((s, c) => s + Number(c.amount_recovered || 0), 0);

  // Work order details — skip deleted work orders
  const woDetails = [];
  const woIds = [...new Set(allCharges.map(c => c.work_order_id))];
  for (const woId of woIds) {
    const wo = await getWorkOrder(woId);
    if (!wo) continue;
    const woCharges = allCharges.filter(c => c.work_order_id === woId);
    woDetails.push({
      wo_number: wo.wo_number,
      property_name: wo.property_name,
      technician_name: wo.technician_name,
      date_completed: wo.date_completed,
      issues: woCharges.map(c => ({
        issue_no: c.issue_no, unit_code: c.unit_code, tenant_code: c.tenant_code,
        tenant_name: c.tenant_name, problem: c.problem, repair: c.repair_description,
        material_cost: Number(c.material_cost), labour_cost: Number(c.labour_cost),
        total_cost: Number(c.total_cost), responsible_party: c.responsible_party,
        recovery_status: c.recovery_status, amount_charged: Number(c.amount_charged),
        amount_recovered: Number(c.amount_recovered),
      })),
    });
  }

  // Occupancy stats
  let occQ = `SELECT
    COUNT(*) FILTER (WHERE status != 'Vacant') AS occupied,
    COUNT(*) FILTER (WHERE status = 'Vacant') AS vacant,
    COUNT(*) FILTER (WHERE move_in_date >= $1 AND move_in_date < $2) AS new_tenants,
    COUNT(*) FILTER (WHERE notice_to_vacate_date IS NOT NULL AND notice_to_vacate_date >= $1 AND notice_to_vacate_date < $2) AS exiting_tenants
    FROM tenants`;
  const occParams = [monthStart, monthEnd];
  if (housePaybill) {
    occQ += ` WHERE house_paybill_number = $3`;
    occParams.push(housePaybill);
  }
  const occRes = await query(occQ, occParams);
  const or = occRes.rows[0] || {};
  const occ = { occupied: Number(or.occupied || 0), vacant: Number(or.vacant || 0), new_tenants: Number(or.new_tenants || 0), exiting_tenants: Number(or.exiting_tenants || 0) };

  // Collection stats (paid / partial / unpaid)
  let colQ = `SELECT
    COUNT(*) FILTER (WHERE rent_paid_this_month >= rent_amount) AS paid,
    COUNT(*) FILTER (WHERE rent_paid_this_month > 0 AND rent_paid_this_month < rent_amount) AS partial,
    COUNT(*) FILTER (WHERE rent_paid_this_month = 0 OR rent_paid_this_month IS NULL) AS unpaid
    FROM tenants WHERE status != 'Vacant'`;
  const colParams = [];
  if (housePaybill) {
    colQ += ` AND house_paybill_number = $1`;
    colParams.push(housePaybill);
  }
  const colRes = await query(colQ, colParams);
  const cr = colRes.rows[0] || {};
  const col = { paid: Number(cr.paid || 0), partial: Number(cr.partial || 0), unpaid: Number(cr.unpaid || 0) };
  const totalActive = Number(col.paid || 0) + Number(col.partial || 0) + Number(col.unpaid || 0);
  const collectionPct = totalActive > 0 ? Math.round((Number(col.paid || 0) / totalActive) * 100) : 0;

  // Penalties for this month
  let penQ = `SELECT p.*, t.name AS tenant_name FROM penalties p LEFT JOIN tenants t ON p.tenant_code = t.tenant_code WHERE p.created_at >= $1 AND p.created_at < $2`;
  const penParams = [monthStart, monthEnd];
  if (housePaybill) {
    penQ += ` AND p.tenant_code IN (SELECT tenant_code FROM tenants WHERE house_paybill_number = $3)`;
    penParams.push(housePaybill);
  }
  penQ += ` ORDER BY p.created_at DESC`;
  const penRes = await query(penQ, penParams);
  const penalties = penRes.rows.map(p => ({
    tenant_name: p.tenant_name, description: p.description, category: p.category,
    amount: Number(p.amount || 0), status: p.status,
  }));

  // Exit invoices finalized this month (cancelled exits excluded — their
  // settlement was nullified by Cancel Exit / Reinstate Tenancy)
  let exitQ = `SELECT ei.*, COALESCE(NULLIF(ei.tenant_name, ''), t.name) AS tenant_name FROM exit_invoices ei LEFT JOIN tenants t ON ei.tenant_code = t.tenant_code WHERE ei.finalized_at >= $1 AND ei.finalized_at < $2 AND ei.exit_cancelled_at IS NULL`;
  const exitParams = [monthStart, monthEnd];
  if (housePaybill) {
    exitQ += ` AND ei.house_paybill_number = $3`;
    exitParams.push(housePaybill);
  }
  exitQ += ` ORDER BY ei.finalized_at DESC`;
  const exitRes = await query(exitQ, exitParams);
  const exitInvoices = exitRes.rows.map(e => ({
    exit_number: e.exit_number, tenant_name: e.tenant_name, unit_label: e.unit_label,
    rent_treatment: e.rent_treatment, deductions_total: Number(e.deductions_total || 0),
    deposit_refund: Number(e.deposit_refund || 0), final_settlement: Number(e.final_settlement || 0),
    status: e.status,
  }));

  // Notices to vacate given this month
  let noticeQ = `SELECT name AS tenant_name, tenant_code, notice_to_vacate_date::text AS notice_date, move_out_date::text AS expected_vacate, status FROM tenants WHERE notice_to_vacate_date >= $1 AND notice_to_vacate_date < $2`;
  const noticeParams = [monthStart, monthEnd];
  if (housePaybill) {
    noticeQ += ` AND house_paybill_number = $3`;
    noticeParams.push(housePaybill);
  }
  noticeQ += ` ORDER BY notice_to_vacate_date DESC`;
  const noticeRes = await query(noticeQ, noticeParams);
  const noticesToVacate = noticeRes.rows;

  return {
    period: month,
    revenue: { total_collected: totalRevenue, payment_count: paymentCount, deposits_collected: totalDeposits },
    rent_reconciliation: {
      expected_rent: totalExpectedRent,
      cash_collected: totalRevenue,
      deposit_applied: totalDepositApplied,
      rent_loss: totalRentLoss,
      outstanding_recoverable: Math.max(0, totalExpectedRent - totalRevenue - totalDepositApplied - totalRentLoss),
    },
    maintenance: {
      total_expenses: totalMaintenanceExpenses,
      total_material_costs: totalMaterialCosts,
      total_labour_costs: totalLabourCosts,
      management_paid_repairs: totalMgmtPaid,
      tenant_responsible_repairs: totalTenantResponsible,
      recovered_from_tenants: totalRecovered,
      outstanding_recovery: totalOutstanding,
      charges_raised: chargesRaised,
      charges_paid: chargesPaid,
    },
    management_expenses: mgmtExpenses.map(c => ({
      wo_number: c.wo_number, issue_no: c.issue_no, unit: c.unit_code,
      problem: c.problem, repair: c.repair_description,
      material_cost: Number(c.material_cost), labour_cost: Number(c.labour_cost),
      total_cost: Number(c.total_cost), responsible_party: c.responsible_party,
      technician_paid: c.technician_paid,
    })),
    tenant_recoveries: tenantCharges.map(c => ({
      wo_number: c.wo_number, issue_no: c.issue_no, unit: c.unit_code,
      tenant: c.tenant_name, tenant_code: c.tenant_code, problem: c.problem,
      repair: c.repair_description, total_cost: Number(c.total_cost),
      amount_charged: Number(c.amount_charged), amount_recovered: Number(c.amount_recovered),
      recovery_status: c.recovery_status,
    })),
    work_orders: woDetails,
    occupancy: {
      occupied: Number(occ.occupied || 0),
      vacant: Number(occ.vacant || 0),
      new_tenants: Number(occ.new_tenants || 0),
      exiting_tenants: Number(occ.exiting_tenants || 0),
      paid_count: Number(col.paid || 0),
      partial_count: Number(col.partial || 0),
      unpaid_count: Number(col.unpaid || 0),
      collection_pct: collectionPct,
    },
    penalties,
    exit_invoices: exitInvoices,
    notices_to_vacate: noticesToVacate,
    generated_at: new Date().toISOString(),
  };
}

/**
 * Generate (or update) the monthly report for a given month + property.
 * Saves a snapshot in monthly_reports that can be viewed/downloaded later.
 */
async function generateMonthlyReport(month, housePaybill, asOf = new Date()) {
  const stamp = (asOf instanceof Date ? asOf : new Date(asOf)).toISOString();
  const existing = await query(
    `SELECT * FROM monthly_reports
      WHERE month = $1 AND (house_paybill_number = $2 OR ($2 IS NULL AND house_paybill_number IS NULL))
      ORDER BY generated_at DESC, id DESC LIMIT 1`,
    [month, housePaybill || null]
  );
  // A closed report is a historical snapshot. A later correction/refresh must
  // never overwrite it; the correction stays visible in live reports/audit.
  if (existing.rows[0] && existing.rows[0].status === 'Closed') {
    return { ...existing.rows[0], snapshot_preserved: true };
  }

  const data = await buildMonthlyReportData(month, housePaybill, stamp);
  data.generated_at = stamp;
  const propertyName = housePaybill
    ? (await getHouse(housePaybill))?.house_name || null
    : null;

  // Delete any existing ACTIVE row first (handles NULL house_paybill_number since NULL != NULL in UNIQUE)
  await query(
    `DELETE FROM monthly_reports WHERE month = $1 AND (house_paybill_number = $2 OR ($2 IS NULL AND house_paybill_number IS NULL)) AND status <> 'Closed'`,
    [month, housePaybill || null]
  );

  const res = await query(
    `INSERT INTO monthly_reports (month, property_name, house_paybill_number, status, report_data, generated_at, updated_at)
     VALUES ($1, $2, $3, 'Active', $4, $5, $5)
     RETURNING *`,
    [month, propertyName, housePaybill || null, JSON.stringify(data, (_, v) => typeof v === 'bigint' ? Number(v) : v), stamp]
  );
  return res.rows[0];
}

/**
 * Close a monthly report — it becomes a permanent archived snapshot.
 */
async function closeMonthlyReport(month, housePaybill, asOf = new Date()) {
  const stamp = (asOf instanceof Date ? asOf : new Date(asOf)).toISOString();
  const existing = await query(
    `SELECT * FROM monthly_reports WHERE month = $1 AND (house_paybill_number = $2 OR ($2 IS NULL AND house_paybill_number IS NULL))
      ORDER BY generated_at DESC, id DESC LIMIT 1`,
    [month, housePaybill || null]
  );
  if (existing.rows[0] && existing.rows[0].status === 'Closed') {
    return { ...existing.rows[0], snapshot_preserved: true };
  }
  const res = await query(
    `UPDATE monthly_reports SET status = 'Closed', closed_at = $3, updated_at = $3
     WHERE id = (
       SELECT id FROM monthly_reports WHERE month = $1 AND (house_paybill_number = $2 OR ($2 IS NULL AND house_paybill_number IS NULL))
       ORDER BY generated_at DESC LIMIT 1
     )
     RETURNING *`,
    [month, housePaybill || null, stamp]
  );
  return res.rows[0] || null;
}

async function listMonthlyReports() {
  const res = await query(
    `SELECT id, month, property_name, house_paybill_number, status, generated_at, closed_at
     FROM monthly_reports ORDER BY month DESC, property_name ASC`
  );
  return res.rows;
}

async function getMonthlyReport(month, housePaybill) {
  const res = await query(
    `SELECT * FROM monthly_reports WHERE month = $1 AND (house_paybill_number = $2 OR ($2 IS NULL AND house_paybill_number IS NULL))
     ORDER BY generated_at DESC LIMIT 1`,
    [month, housePaybill || null]
  );
  return res.rows[0] || null;
}

/**
 * Build the enhanced monthly report data — unit-by-unit financial table,
 * work/maintenance summary, invoices issued, and monthly summary totals.
 */

// ─── Landlord pack (read-only aggregations for the enhanced Excel) ─────────
// Everything here only READS existing records. No workflow is touched.

function parseAllocation(row) {
  try {
    const a = row.allocation_breakdown;
    if (!a) return null;
    return typeof a === 'string' ? JSON.parse(a) : a;
  } catch (_) {
    return null;
  }
}

// Collections for a billing period, split by allocation component.
// Payments approved before allocation persistence fall back to full-rent.
async function getPeriodCollections(month, housePaybill = null) {
  const params = [month];
  let houseFilter = '';
  if (housePaybill) {
    houseFilter = ' AND t.house_paybill_number = $2';
    params.push(housePaybill);
  }
  const res = await query(
    `SELECT p.id, p.amount, p.payment_type, p.allocation_breakdown,
            t.tenant_code, t.name AS tenant_name, t.unit_label,
            t.house_paybill_number, h.house_name AS property_name
     FROM payments p
     JOIN tenants t ON t.tenant_code = p.tenant_code
     LEFT JOIN houses h ON h.paybill_number = t.house_paybill_number
     WHERE p.status = 'Approved' AND p.billing_period = $1${houseFilter}
     ORDER BY p.approved_at`,
    params
  );
  const zero = () => ({ collected: 0, rent: 0, arrears: 0, deposit: 0, garbage: 0, water: 0, penalty: 0, maintenance: 0, other: 0, agreement: 0, count: 0 });
  const totals = zero();
  const byTenant = {};
  for (const p of res.rows) {
    const amount = Number(p.amount || 0);
    const alloc = parseAllocation(p);
    const split = p.payment_type === 'deposit'
      ? { deposit: amount }
      : alloc
        ? {
            rent: Number(alloc.rentSettled || 0),
            arrears: Number(alloc.arrearsSettled || 0),
            deposit: Number(alloc.depositSettled || 0),
            garbage: Number(alloc.garbageFeeSettled || 0),
            water: Number(alloc.waterSettled || 0),
            penalty: Number(alloc.penaltySettled || 0),
            maintenance: Number(alloc.maintenanceSettled || 0),
            other: Number(alloc.otherSettled || 0),
            agreement: Number(alloc.agreementSettled || 0),
          }
        : { rent: amount };
    const entry = { collected: amount, rent: 0, arrears: 0, deposit: 0, garbage: 0, water: 0, penalty: 0, maintenance: 0, other: 0, agreement: 0, count: 1 };
    for (const k of ['rent', 'arrears', 'deposit', 'garbage', 'water', 'penalty', 'maintenance', 'other', 'agreement']) {
      entry[k] = Number(split[k] || 0);
      totals[k] += entry[k];
    }
    totals.collected += amount;
    const code = p.tenant_code;
    if (!byTenant[code]) {
      byTenant[code] = { ...zero(), tenant_code: code, tenant_name: p.tenant_name || '', unit_label: p.unit_label || '', property_name: p.property_name || '' };
    }
    const bt = byTenant[code];
    bt.collected += amount;
    bt.count += 1;
    for (const k of ['rent', 'arrears', 'deposit', 'garbage', 'water', 'penalty', 'maintenance', 'other', 'agreement']) {
      bt[k] += entry[k];
    }
  }
  return { totals, byTenant };
}

// Other property expenses = contractor/material/repair invoices recorded in
// the calendar month, EXCLUDING work-order-sourced ones (those already count
// under work-order expenses via the WO Source convention).
async function getOtherPropertyExpenses(month, housePaybill = null) {
  const monthStart = `${month}-01`;
  const d = new Date(`${month}-15T12:00:00`);
  d.setMonth(d.getMonth() + 1);
  const monthEnd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  const res = await query(
    `SELECT id, mnt_number, property_name, house_paybill_number, date_reported,
            status, grand_total, notes, created_at
     FROM maintenance_invoices
     WHERE created_at >= $1 AND created_at < $2
     ORDER BY created_at`,
    [monthStart, monthEnd]
  );
  let houseName = null;
  if (housePaybill) {
    const h = await getHouse(housePaybill);
    houseName = h ? String(h.house_name || '').toLowerCase() : null;
  }
  const rows = [];
  for (const r of res.rows) {
    if (housePaybill) {
      const matchPaybill = r.house_paybill_number && String(r.house_paybill_number) === String(housePaybill);
      const matchName = houseName && String(r.property_name || '').toLowerCase() === houseName;
      if (!matchPaybill && !matchName) continue;
    }
    if (/^\s*WO Source:/i.test(String(r.notes || ''))) continue;
    rows.push({
      id: r.id,
      mnt_number: r.mnt_number,
      property_name: r.property_name || '',
      date_reported: r.date_reported || null,
      status: r.status || '',
      amount: Number(r.grand_total || 0),
      notes: r.notes || '',
    });
  }
  return { rows, total: rows.reduce((s, r) => s + r.amount, 0) };
}

// Pending tenant penalties + agreement balances (current obligations).
async function getTenantChargeSummary(housePaybill = null) {
  const params = [];
  let where = '';
  if (housePaybill) {
    where = ' WHERE t.house_paybill_number = $1';
    params.push(housePaybill);
  }
  const res = await query(
    `SELECT t.tenant_code, t.name AS tenant_name, t.unit_label, t.status,
            t.deposit_amount, t.deposit_paid, t.agreement_outstanding,
            h.house_name AS property_name
     FROM tenants t
     LEFT JOIN houses h ON h.paybill_number = t.house_paybill_number${where}
     ORDER BY h.house_name, t.unit_label`,
    params
  );
  const penRes = await query(
    `SELECT p.tenant_code, COALESCE(SUM(CASE WHEN p.status = 'Pending' THEN p.amount ELSE 0 END), 0) AS pending_total,
            COUNT(*) FILTER (WHERE p.status = 'Pending') AS pending_count
     FROM penalties p GROUP BY p.tenant_code`
  );
  const penMap = {};
  for (const r of penRes.rows) {
    penMap[r.tenant_code] = { pending_total: Number(r.pending_total || 0), pending_count: Number(r.pending_count || 0) };
  }
  const rows = res.rows.map((t) => {
    const pen = penMap[t.tenant_code] || { pending_total: 0, pending_count: 0 };
    const required = Number(t.deposit_amount || 0);
    const paid = Number(t.deposit_paid || 0);
    return {
      tenant_code: t.tenant_code,
      tenant_name: t.name || '',
      unit_label: t.unit_label || t.tenant_code || '',
      property_name: t.property_name || '',
      status: t.status || '',
      deposit_required: required,
      deposit_paid: paid,
      deposit_balance: Math.max(0, required - paid),
      penalties_pending: pen.pending_total,
      penalties_count: pen.pending_count,
      agreement_outstanding: Number(t.agreement_outstanding || 0),
    };
  });
  return sortUnitRecords(rows, {
    propertyOf: (r) => r.property_name,
    unitOf: (r) => r.unit_label,
  });
}

// Compose every landlord-pack dataset for (month, house?) in one call.
async function buildLandlordPack(month, housePaybill = null) {
  const commission = await getCommissionReport(month, housePaybill);
  const collections = await getPeriodCollections(month, housePaybill);
  const otherExpenses = await getOtherPropertyExpenses(month, housePaybill);
  const charges = await getTenantChargeSummary(housePaybill);
  let houses = [];
  if (housePaybill) {
    const h = await getHouse(housePaybill);
    if (h) houses = [{ paybill_number: h.paybill_number || housePaybill, house_name: h.house_name || '' }];
  } else {
    const all = await listHouses({});
    houses = all.map((h) => ({ paybill_number: h.paybill_number || h.id, house_name: h.house_name || '' }));
  }
  const waterByHouse = [];
  for (const h of houses) {
    try {
      waterByHouse.push(await buildWaterBillReport({ house_paybill: h.paybill_number, billing_month: month }));
    } catch (_) {
      waterByHouse.push(null);
    }
  }
  const orderedWater = sortUnitRecords(waterByHouse.filter(Boolean), {
    propertyOf: (r) => r.property_name || '',
    unitOf: () => '',
  });
  waterByHouse.length = 0;
  waterByHouse.push(...orderedWater);
  const waterTotals = waterByHouse.filter(Boolean).reduce((s, w) => ({
    total_units: s.total_units + w.totals.total_units,
    occupied_units: s.occupied_units + w.totals.occupied_units,
    vacant_units: s.vacant_units + w.totals.vacant_units,
    total_consumption: s.total_consumption + w.totals.total_consumption,
    total_water_charges: s.total_water_charges + w.totals.total_water_charges,
  }), { total_units: 0, occupied_units: 0, vacant_units: 0, total_consumption: 0, total_water_charges: 0 });
  // Informational only: internal deposit utilizations appear in deposit /
  // reconciliation reporting but are NEVER added to cash collections, revenue,
  // commissionable rent or landlord payable amounts.
  let utilizations = [];
  try {
    utilizations = (await listDepositRefundUtilizations({})).filter((u) => {
      const inMonth = String(localDate(u.utilization_date) || '').slice(0, 7) === month;
      const inProperty = !housePaybill
        || u.destination_house_paybill === housePaybill
        || u.source_house_paybill === housePaybill;
      return inMonth && inProperty;
    });
  } catch (_) { /* reporting stays additive */ }
  return { commission, collections, otherExpenses, charges, waterByHouse: waterByHouse.filter(Boolean), waterTotals, utilizations };
}
/**
 * Enhanced monthly report for a billing month (optionally one property).
 *
 * `overrides` is the reconciliation-desk preview hook: `{ [tenant_code]: {
 * tenant: {...counter values}, payments: { [payment_id]: allocationBreakdown } } }`.
 * When supplied, the report is computed as if those management-proposed values
 * were already saved — so a preview and the saved report can never disagree.
 * Without overrides the behaviour is byte-identical to before.
 */
async function buildEnhancedMonthlyReport(month, housePaybill, overrides = null) {
  const monthStart = `${month}-01`;
  const d = new Date(`${month}-15T12:00:00`);
  d.setMonth(d.getMonth() + 1);
  const monthEnd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;

  // 1. All tenants for the property (or all)
  let tenantQ = `SELECT t.*, h.house_name FROM tenants t LEFT JOIN houses h ON t.house_paybill_number = h.paybill_number WHERE 1=1`;
  const tenantParams = [];
  if (housePaybill) { tenantQ += ` AND t.house_paybill_number = $1`; tenantParams.push(housePaybill); }
  tenantQ += ` ORDER BY t.house_paybill_number, t.unit_label`;
  const tenantRes = await query(tenantQ, tenantParams);

  // Scoped, read-only corrections are looked up once and applied to derived
  // fields only. Payment rows, receipts, references and allocations stay as
  // stored; only the effective Rent Paid / water charge used by the report can
  // carry an audited adjustment.
  const finalOutstandingEvidence = overrideEvidenceAllocations(
    await collectFinalOutstandingEvidence(month), overrides);

  // 2. All approved payments belonging to this period — by billing_period
  // (the authoritative "which month does this money settle" tag, captures
  // advance rent dated in a prior month) OR by payment_date within the month
  // (legacy rows without billing_period). Complete history, never just latest.
  let payQ = `SELECT p.*, t.name AS tenant_name, t.unit_label, t.house_paybill_number
    FROM payments p JOIN tenants t ON p.tenant_code = t.tenant_code
    WHERE p.status = 'Approved'
      AND (p.billing_period = $3
        OR ((p.billing_period IS NULL OR p.billing_period = '') AND p.payment_date >= $1 AND p.payment_date < $2))`;
  const payParams = [monthStart, monthEnd, month];
  if (housePaybill) { payQ += ` AND t.house_paybill_number = $4`; payParams.push(housePaybill); }
  payQ += ` ORDER BY t.house_paybill_number, t.unit_label, p.payment_date, p.id`;
  const payRes = await query(payQ, payParams);

  // 3. All penalties billed in the month (by invoice/billing date, not insert
  // time — a penalty invoiced 8 Oct but entered later is still an October
  // charge and must appear as arrears/owed in the October report).
  let penQ = `SELECT p.*, t.name AS tenant_name, t.unit_label, t.house_paybill_number
    FROM penalties p JOIN tenants t ON p.tenant_code = t.tenant_code
    WHERE (p.invoice_date >= $1 AND p.invoice_date < $2)
       OR (p.invoice_date IS NULL AND p.created_at >= $1 AND p.created_at < $2)`;
  const penParams = [monthStart, monthEnd];
  if (housePaybill) { penQ += ` AND t.house_paybill_number = $3`; penParams.push(housePaybill); }
  const penRes = await query(penQ, penParams);

  // 3a. Water is sourced from the recorded water invoice for the SAME tenant
  // and SAME billing month. Bundled invoices that also carry rent/garbage are
  // excluded by WATER_ONLY_SQL so a water amount can never become a garbage
  // charge (or vice versa). A flat tenant water slot is used only when that
  // tenant has no invoice for the period (legacy tenants).
  const waterOnlyForInvoice = WATER_ONLY_SQL.replace(
    /\b(rent_amount|garbage_fee|rent_arrears|garbage_arrears|other_arrears)\b/g,
    (name) => `wi.${name}`
  );
  let wInvQ = `SELECT wi.tenant_code, GREATEST(COALESCE(wi.total_amount_payable, 0), COALESCE(wi.total_amount, 0)) AS amount
    FROM water_invoices wi
    WHERE wi.billing_month = $1 AND wi.status <> 'Void' AND ${waterOnlyForInvoice}`;
  const wInvParams = [month];
  if (housePaybill) { wInvQ += ` AND wi.house_paybill_number = $2`; wInvParams.push(housePaybill); }
  const wInvRes = await query(wInvQ, wInvParams);
  const waterInvoiceByTenant = {};
  for (const w of wInvRes.rows) {
    waterInvoiceByTenant[w.tenant_code] = (waterInvoiceByTenant[w.tenant_code] || 0) + Number(w.amount || 0);
  }

  // 3b. Water invoices above are the authoritative water source. No water
  // figure is ever derived from uniform fees, garbage slots or invented data.

  // 3c. Cumulative roll-up — future-tagged prepayments received EARLY. A payment
  // made BEFORE the report month but tagged for a LATER month (e.g. BH11's Aug
  // payment tagged Nov, EX004's Sept payment tagged Nov) is an advance that
  // credits the report month. Its rent/charge allocation + overpayment count
  // toward this month's money-for-charges. Payments tagged FOR the report month
  // are already in payRes and are excluded here to avoid double-counting.
  let preQ = `SELECT p.tenant_code, p.allocation_breakdown
    FROM payments p JOIN tenants t ON p.tenant_code = t.tenant_code
    WHERE p.status = 'Approved'
      AND p.payment_date < $1
      AND p.billing_period > $2`;
  const preParams = [monthStart, month];
  if (housePaybill) { preQ += ` AND t.house_paybill_number = $3`; preParams.push(housePaybill); }
  const preRes = await query(preQ, preParams);
  const priorPrepay = {};
  for (const p of preRes.rows) {
    let bd = p.allocation_breakdown;
    try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
    const n = (v) => Number(v || 0);
    // Rent prepayment + advance (overpayment) credit the report month. Water /
    // garbage / penalty / deposit are excluded: water+garbage are netted via their
    // own due/paid fields (including them here double-counts BH11's 3,000 water),
    // penalty settles a future-month penalty, deposit is a held security. This
    // makes BH11 land exactly on -3,800 (rent 9,000 prepaid + 3,800 advance).
    const credit = n(bd && bd.rentSettled) + n(bd && bd.overpayment);
    priorPrepay[p.tenant_code] = (priorPrepay[p.tenant_code] || 0) + credit;
  }

  // 4. All maintenance charges + work orders in the month
  let mcQ = `SELECT mc.*, wo.wo_number, wo.property_name AS wo_property, wo.technician_name,
    wo.date_requested, wo.date_completed, wo.status AS wo_status,
    wo.actual_work_completed, wo.materials_used, wo.labour_involved
    FROM maintenance_charges mc
    JOIN work_orders wo ON mc.work_order_id = wo.id
    WHERE mc.charge_month = $1`;
  const mcParams = [month];
  if (housePaybill) { mcQ += ` AND wo.house_paybill_number = $2`; mcParams.push(housePaybill); }
  const mcRes = await query(mcQ, mcParams);

  // 5. Invoices issued in the month (from invoice_register)
  let invQ = `SELECT ir.* FROM invoice_register ir WHERE ir.generated_at >= $1 AND ir.generated_at < $2`;
  const invParams = [monthStart, monthEnd];
  if (housePaybill) { invQ += ` AND ir.house_paybill_number = $3`; invParams.push(housePaybill); }
  const invRes = await query(invQ, invParams);

  // 6. Future tenancies (booked units)
  let ftQ = `SELECT ft.*, h.house_name FROM future_tenancies ft LEFT JOIN houses h ON ft.house_paybill = h.paybill_number WHERE ft.allocated_month = $1 AND ft.status = 'RESERVED'`;
  const ftParams = [month];
  if (housePaybill) { ftQ += ` AND ft.house_paybill = $2`; ftParams.push(housePaybill); }
  const ftRes = await query(ftQ, ftParams);

  // Group payments by tenant
  const paymentsByTenant = {};
  for (const p of payRes.rows) {
    if (!paymentsByTenant[p.tenant_code]) paymentsByTenant[p.tenant_code] = [];
    paymentsByTenant[p.tenant_code].push(p);
  }

  // Group penalties by tenant
  const penaltiesByTenant = {};
  for (const p of penRes.rows) {
    if (!penaltiesByTenant[p.tenant_code]) penaltiesByTenant[p.tenant_code] = [];
    penaltiesByTenant[p.tenant_code].push(p);
  }

  // Build unit-by-unit table
  let units = [];
  const statusCounts = { CLEARED: 0, PARTIALLY_PAID: 0, UNPAID: 0, VACANT: 0, BOOKED: 0, OVERPAYMENT: 0 };
  let totalRentDue = 0, totalRentPaid = 0, totalRentPaidCash = 0, totalDepositCollected = 0;
  let totalWaterCharges = 0, totalWaterCollected = 0, totalPenalties = 0;
  let totalGarbageCharges = 0, totalGarbageCollected = 0, totalPenaltyCollected = 0;
  let totalOpeningArrears = 0, totalOpeningAdvance = 0, totalMonthlyCharges = 0;
  let totalOutstanding = 0, totalAdvance = 0;

  for (const tRaw of tenantRes.rows) {
    // Reconciliation-desk preview: management-proposed counters and allocation
    // snapshots are layered over the live rows so the preview is computed by
    // THIS code path (identical to the saved report). No override -> no change.
    const override = overrides && overrides[tRaw.tenant_code] ? overrides[tRaw.tenant_code] : null;
    const t = override && override.tenant ? { ...tRaw, ...override.tenant } : tRaw;
    const tenantPayments = (paymentsByTenant[tRaw.tenant_code] || []).map((p) => (
      override && override.payments && override.payments[p.id]
        ? { ...p, allocation_breakdown: override.payments[p.id] } : p));
    const tenantPenalties = penaltiesByTenant[tRaw.tenant_code] || [];

    // Vacant unit
    if (t.status === 'Vacant') {
      units.push({
        unit_number: t.unit_label || t.tenant_code,
        property_name: t.property_name || t.house_name || '',
        house_paybill_number: t.house_paybill_number || '',
        tenant_name: '— VACANT —',
        telephone: '', deposit: 0, water: 0, garbage: 0, penalty: 0, monthly_rent: Number(t.rent_amount || 0),
        balance_bf: 0, rent_due: 0, rent_paid: 0, receipt_no: '', transaction_ref: '',
        payment_date: '', balance: 0, status: 'VACANT', payment_mode: '',
        tenant_code: t.tenant_code, prior_credit: 0, payment_count: 0, payments: [],
      });
      statusCounts.VACANT++;
      continue;
    }

    const rentAmount = Number(t.rent_amount || 0);
    // Recorded water invoice for this tenant/month wins. The flat slot is a
    // legacy fallback only (no invoice exists for the tenant this period).
    const waterCharge = waterInvoiceByTenant[t.tenant_code] != null
      ? Number(waterInvoiceByTenant[t.tenant_code] || 0)
      : Number(t.water_charge_amount || 0);
    // Garbage counted only when UNPAID (user decision): a paid garbage fee is
    // settled and must not inflate the tenant's owed (BH32/BH1/BH46 paid theirs,
    // so it is ignored -> their overpayment is exact); an unpaid garbage fee is a
    // real charge owed (C401/MA1 unpaid 2,000 shows as arrears).
    const garbageCharge = Math.max(0, Number(t.garbage_fee_amount || 0) - Number(t.garbage_fee_paid || 0));
    const arrears = Number(t.arrears || 0);
    // Advance/credit that may offset the balance: only a LIVE advance counts
    // (advance_rent_until in the future = genuine prepayment available for
    // coming months). A past/null advance_rent_until is stale/consumed and must
    // NOT create a phantom overpayment (B30/B14 class). credit_balance is always
    // a real credit.
    const advUntil = t.advance_rent_until ? new Date(t.advance_rent_until) : null;
    const advanceIsLive = !!(advUntil && isFinite(advUntil.getTime()) && advUntil.getTime() > Date.now());
    const advanceCredit = (advanceIsLive ? Number(t.advance_rent_balance || 0) : 0) + Number(t.credit_balance || 0);

    // Penalties billed THIS period (paid + pending). Rent Due must include every
    // charge raised this period so the paid-vs-due comparison is consistent —
    // otherwise a tenant who PAID a penalty sees it removed from Rent Due while
    // the payment stays in Rent Paid, producing a false OVERPAYMENT (B19).
    const penaltyTotal = tenantPenalties.reduce((s, p) => s + Number(p.amount || 0), 0);

    // One-time water charge: bill it in the month its money landed (from each
    // payment's allocation snapshot) plus whatever is still unpaid today.
    // Re-adding the full charge every month phantom-billed tenants forever
    // after the refundable water deposit was settled.
    let waterSettledThisMonth = 0;
    for (const p of tenantPayments) {
      let bd = p.allocation_breakdown;
      try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
      if (bd && bd.waterSettled != null) waterSettledThisMonth += Number(bd.waterSettled) || 0;
    }
    const waterStillOwed = Math.max(0, waterCharge - Number(t.water_charge_paid || 0));
    // Metered water is billed on its own water_invoices register (paid there),
    // NOT in the rent balance — including it here double-counts BH8-type
    // tenants whose 2000 water bill is settled separately and would inflate
    // their rent due (breaking the 18200 overpayment). Flat water only here.
    let waterDue = Math.min(waterCharge, waterSettledThisMonth + waterStillOwed);

    // ── Per-payment detail (complete, traceable history) ──────────────────
    // Every genuine payment for this tenant in the period is retained with its
    // original date, receipt, reference and allocation snapshot — never just
    // the latest. This is the authoritative transaction history behind the
    // consolidated columns (requirement: all receipts/refs accessible).
    const paymentDetail = tenantPayments.map((p) => {
      let bd = p.allocation_breakdown;
      try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
      const n = (v) => Number(v || 0);
      const allocRent = n(bd && bd.rentSettled);
      const allocGarbage = n(bd && bd.garbageFeeSettled);
      const allocWater = n(bd && bd.waterSettled);
      const allocPenalty = n(bd && bd.penaltySettled);
      const allocDeposit = n(bd && bd.depositSettled);
      // Refundable water deposit — a separate held-money category, never rent,
      // never water consumption. Combined with the security deposit only at the
      // report's Refundable Deposits column; the split stays in the records.
      const allocWaterDeposit = n(bd && bd.waterDepositSettled);
      const allocArrears = n(bd && bd.arrearsSettled);
      const isDepositType = (p.payment_type || 'rent') === 'deposit';
      // Charge-applied portion (money that settled rent/charges, not deposit).
      const chargeAllocated = allocRent + allocGarbage + allocWater + allocPenalty;
      const allocatedSum = allocRent + allocGarbage + allocWater + allocPenalty + allocDeposit + allocWaterDeposit + allocArrears;
      const paymentAmount = Number(p.amount || 0);
      // Genuine excess paid by the tenant is an advance/overpayment, not a
      // discarded amount. Legacy rows without a snapshot treat the full
      // non-deposit payment as applied so no genuine receipt disappears.
      const allocOverpayment = isDepositType ? 0 : Math.max(
        0,
        bd && bd.overpayment != null ? n(bd.overpayment) : paymentAmount - allocatedSum
      );
      // Qualifying money for the consolidated Rent Paid figure: rent, water,
      // garbage, penalties, opening arrears and genuine advance/overpayment.
      // Security deposits stay visible in Deposit/Payment History but do NOT
      // settle rent (they are not part of Rent Due).
      const qualifyingAmount = isDepositType ? 0
        : allocRent + allocGarbage + allocWater + allocPenalty + allocArrears + allocOverpayment;
      return {
        payment_id: p.id,
        payment_date: p.payment_date ? new Date(p.payment_date).toISOString() : '',
        receipt_number: p.receipt_number || '',
        transaction_ref: p.mpesa_reference || p.cheque_number || p.sender_account || '',
        payment_mode: p.payment_mode || '',
        amount: Number(p.amount || 0),
        payment_type: p.payment_type || 'rent',
        status: p.status || '',
        billing_period: p.billing_period || '',
        // Allocation snapshot (how this exact payment was distributed).
        alloc_rent: allocRent,
        alloc_garbage: allocGarbage,
        alloc_water: allocWater,
        alloc_penalty: allocPenalty,
        alloc_deposit: isDepositType ? paymentAmount : allocDeposit,
        alloc_water_deposit: isDepositType ? 0 : allocWaterDeposit,
        alloc_arrears: allocArrears,
        alloc_overpayment: allocOverpayment,
        charge_allocated: chargeAllocated,
        qualifying_amount: qualifyingAmount,
        // Rent actually billed for the period per the allocation engine (may be
        // prorated / net of prior payments — differs from the tenant's current
        // rent_amount when rent changed or part was paid earlier: B36/B16).
        billed_rent: n(bd && bd.rentDue),
        // Arrears value captured at the moment this payment landed — the
        // earliest one in the period is the TRUE opening balance brought
        // forward (the tenant.arrears field can be stale / reflect a later
        // cycle — the B2 "1,500 phantom balance" class).
        arrears_before: n(bd && bd.arrearsBefore),
      };
    });

    // Deposit collected this period (deposit-typed payments + deposit settled
    // inside rent-typed onboarding payments — both are real deposit money).
    const depositFromType = tenantPayments
      .filter((p) => (p.payment_type || 'rent') === 'deposit')
      .reduce((s, p) => s + Number(p.amount || 0), 0);
    const depositFromAlloc = paymentDetail
      .filter((d) => d.payment_type !== 'deposit')
      .reduce((s, d) => s + d.alloc_deposit, 0);
    const depositPaid = depositFromType + depositFromAlloc;
    // Refundable water deposit held this period (distinct category; combined
    // with the security deposit only for the Refundable Deposits column).
    const waterDepositPaid = paymentDetail.reduce((s, d) => s + Number(d.alloc_water_deposit || 0), 0);

    // Money applied to this period's charges (rent + garbage + water +
    // penalties). Deposits are reported separately and never settle rent.
    const chargePaidTotal = paymentDetail.reduce((s, d) => s + d.charge_allocated, 0);
    const totalReceived = paymentDetail.reduce((s, d) => s + Number(d.amount || 0), 0);
    const priorCreditCash = Number(priorPrepay[t.tenant_code] || 0);
    let priorCredit = priorCreditCash;
    const rentPaidCash = Number((paymentDetail.reduce((s, d) => s + Number(d.qualifying_amount || 0), 0) + priorCreditCash).toFixed(2));
    const qualifyingPaid = rentPaidCash;

    // Opening balance brought forward for THIS period. Arrears are positive,
    // Opening Advance Rent is negative, and BOTH are netted once (never
    // double-counted and never mislabelled as arrears). The earliest payment's
    // allocation snapshot is the authoritative opening arrears; the tenant
    // arrears field is the fallback when no payment exists in the period.
    let openingArrearsRaw = arrears;
    let billedRent = rentAmount;
    if (paymentDetail.length > 0) {
      // Compare by timestamp, NOT String(payment_date) — pg returns Date objects
      // whose toString() starts with the weekday ("Thu Oct 07" vs "Sun Oct 26"),
      // which alpha-sorts to the wrong "earliest" payment.
      const earliest = paymentDetail.reduce((a, b) =>
        (new Date(a.payment_date).getTime() <= new Date(b.payment_date).getTime() ? a : b));
      openingArrearsRaw = Number(earliest.arrears_before || 0);
      // Rent billed for the period = MAX across payments. The earliest snapshot
      // can be a partial figure (B25 recorded 4,250 then 6,500); the highest is
      // the full period rent. For single-payment / normal cases MAX == earliest,
      // so prorated rents (B36/B16) are unchanged.
      const maxBilled = paymentDetail.reduce((m, d) => Math.max(m, Number(d.billed_rent || 0)), 0);
      if (maxBilled > 0) billedRent = maxBilled;
    }
    const openingArrears = Math.max(0, Number(openingArrearsRaw || 0));
    const openingAdvance = Math.max(0, Number(t.opening_advance_rent || 0));
    const balanceBf = Number((openingArrears - openingAdvance).toFixed(2));

    // Garbage is sourced ONLY from the tenant's existing Garbage slot. A paid
    // one-time fee never re-bills; unpaid garbage is a real monthly charge.
    const garbageAmountCfg = Number(t.garbage_fee_amount || 0);
    const garbageStillOwed = Math.max(0, garbageAmountCfg - Number(t.garbage_fee_paid || 0));
    const garbageSettledThisPeriod = paymentDetail.reduce((s, d) => s + Number(d.alloc_garbage || 0), 0);
    const garbageDue = Math.min(garbageAmountCfg, garbageSettledThisPeriod + garbageStillOwed);

    // Deposit is retained as its own column/summary, but is NOT part of Rent
    // Due (spec: Monthly Rent + Water + Garbage + Penalty + signed Balance B/F).
    const miD = t.move_in_date ? new Date(t.move_in_date) : null;
    const miMonth = miD ? `${miD.getFullYear()}-${String(miD.getMonth() + 1).padStart(2, '0')}` : null;
    const notYetMovedIn = miMonth && miMonth > month;
    const depositStillOwed = Math.max(0, Number(t.deposit_amount || 0) - Number(t.deposit_paid || 0));
    const securityDepositDue = notYetMovedIn ? 0 : (depositPaid + depositStillOwed);
    const waterDepositStillOwed = Math.max(0, Number(t.water_deposit_amount || 0) - Number(t.water_deposit_paid || 0));
    const waterDepositDue = notYetMovedIn ? 0 : (waterDepositPaid + waterDepositStillOwed);
    // Refundable Deposits column = security + refundable water deposit combined.
    const depositDue = Number((securityDepositDue + waterDepositDue).toFixed(2));
    const rentCharge = billedRent;
    let rentDueTotal = Number((rentCharge + waterDue + garbageDue + penaltyTotal + balanceBf).toFixed(2));

    // Latest payment for the glance columns (full history is in paymentDetail).
    const latestPayment = tenantPayments.length > 0
      ? tenantPayments.reduce((latest, p) => (!latest || p.payment_date > latest.payment_date) ? p : latest, null)
      : null;

    // Consolidated Rent Paid = exactly the qualifying payments listed in the
    // drill-down breakdown (including genuine advance/overpayment credits).
    let rentPaidFull = Number(qualifyingPaid.toFixed(2));
    let balance = Number((rentDueTotal - rentPaidFull).toFixed(2));
    const balanceBeforeCorrection = balance;

    // Evidence-gated corrections affect only derived report figures. The
    // transaction history keeps the real receipt cash and original allocation.
    const finalContext = deriveFinalOutstanding(t, {
      period: month,
      evidence: finalOutstandingEvidence,
      base: balance,
      reportWaterAmount: waterDue,
      waterAlreadyBilled: waterInvoiceByTenant[t.tenant_code] || 0,
      advanceAlreadyCredited: priorCreditCash,
    });
    if (finalContext && (finalContext.report.water_due_delta || finalContext.report.prior_credit_delta)) {
      waterDue = Number((waterDue + finalContext.report.water_due_delta).toFixed(2));
      rentDueTotal = Number((rentDueTotal + finalContext.report.water_due_delta).toFixed(2));
      priorCredit = Number((priorCredit + finalContext.report.prior_credit_delta).toFixed(2));
      rentPaidFull = Number((rentPaidFull + finalContext.report.prior_credit_delta).toFixed(2));
      balance = Number((rentDueTotal - rentPaidFull).toFixed(2));
    }

    // Status: negative = genuine overpayment/credit; ~0 = cleared; positive = owing.
    // PARTIALLY PAID when ANY qualifying money was received and a balance
    // remains; UNPAID only when no qualifying money was received.
    let status;
    if (balance < -0.005) status = 'OVERPAYMENT';
    else if (balance <= 0.005) status = 'CLEARED';
    else if (qualifyingPaid > 0 || priorCredit > 0) status = 'PARTIALLY PAID';
    else status = 'UNPAID';

    // Payment mode from latest payment
    const paymentMode = latestPayment?.payment_mode || '';

    // Receipt and reference (latest — preview only; full list via paymentDetail)
    let receiptNo = '';
    let transactionRef = '';
    let paymentDate = '';
    if (latestPayment) {
      receiptNo = latestPayment.receipt_number || '';
      transactionRef = latestPayment.mpesa_reference || latestPayment.cheque_number || latestPayment.sender_account || '';
      paymentDate = latestPayment.payment_date || '';
    }

    // ALL payment dates / references / receipts of the month, in the same
    // chronological, mutually-matched order (never just the latest). Each
    // receipt carries its actual payment amount (spec 4).
    const listDates = paymentDetail.map((d) => d.payment_date ? d.payment_date.slice(0, 10) : '').filter(Boolean).join('\n');
    const listRefs = paymentDetail.map((d) => d.transaction_ref || '-').join('\n');
    const listReceipts = paymentDetail.map((d) => (d.receipt_number || '-') + ' (KES ' + Number(d.amount || 0).toLocaleString('en-KE') + ')').join('\n');

    units.push({
      unit_number: t.unit_label || t.tenant_code,
      property_name: t.property_name || t.house_name || '',
      house_paybill_number: t.house_paybill_number || '',
      tenant_name: t.name,
      telephone: t.phone_number || '', deposit: depositDue, water: waterDue,
      // Refundable deposits kept distinguishable underneath the combined
      // Refundable Deposits figure (security vs refundable water deposit).
      deposit_security: securityDepositDue, deposit_water: waterDepositDue,
      deposit_water_paid: waterDepositPaid,
      garbage: garbageDue, penalty: penaltyTotal, monthly_rent: rentCharge,
      balance_bf: balanceBf, rent_due: rentDueTotal, rent_paid: rentPaidFull,
      receipt_no: listReceipts, transaction_ref: listRefs, payment_date: listDates,
      balance, status, payment_mode: paymentMode,
      tenant_code: t.tenant_code, prior_credit: priorCredit,
      rent_paid_cash: rentPaidCash, prior_credit_cash: priorCreditCash,
      rent_paid_adjustment: Number((rentPaidFull - rentPaidCash).toFixed(2)),
      balance_before_correction: balanceBeforeCorrection,
      balance_adjustment: Number((balance - balanceBeforeCorrection).toFixed(2)),
      final_outstanding_context: finalContext,
      opening_arrears: openingArrears, opening_advance: openingAdvance,
      charge_collected: chargePaidTotal, total_received: totalReceived,
      water_collected: paymentDetail.reduce((s, d) => s + d.alloc_water, 0),
      garbage_collected: paymentDetail.reduce((s, d) => s + d.alloc_garbage, 0),
      penalty_collected: paymentDetail.reduce((s, d) => s + d.alloc_penalty, 0),
      // Complete transaction history for this tenant/period (traceability).
      payment_count: paymentDetail.length,
      payments: paymentDetail,
    });


    // Status-count key normalisation: the unit row displays 'PARTIALLY PAID'
    // (space) but the counters are keyed PARTIALLY_PAID (underscore) — before
    // this mapping, partially-paid units were never counted in occupied_units
    // (the "44 total / 40 occupied" Executive Summary bug).
    const statusKey = status === 'PARTIALLY PAID' ? 'PARTIALLY_PAID' : status;
    statusCounts[statusKey] = (statusCounts[statusKey] || 0) + 1;
    totalRentDue += rentDueTotal;
    totalRentPaid += rentPaidFull;
    totalRentPaidCash += rentPaidCash;
    totalDepositCollected += depositPaid + waterDepositPaid;
    totalWaterCharges += waterDue;
    totalWaterCollected += paymentDetail.reduce((s, d) => s + d.alloc_water, 0);
    totalGarbageCharges += garbageDue;
    totalGarbageCollected += paymentDetail.reduce((s, d) => s + d.alloc_garbage, 0);
    totalPenalties += penaltyTotal;
    totalPenaltyCollected += paymentDetail.reduce((s, d) => s + d.alloc_penalty, 0);
    totalOpeningArrears += openingArrears;
    totalOpeningAdvance += openingAdvance;
    totalMonthlyCharges += rentDueTotal;
    if (balance > 0) totalOutstanding += balance;
    if (balance < 0) totalAdvance += Math.abs(balance);
  }

  // Add booked future tenancies. A reservation is NOT a second unit when the
  // same physical unit already has a tenant record: keep the existing record
  // and attach the future booking as auditable metadata instead of duplicating
  // the unit or its financial history.
  const unitIndex = new Map();
  for (const u of units) {
    const key = `${normaliseProperty(u.property_name)}::${unitToken(u.unit_number)}`;
    if (!unitIndex.has(key)) unitIndex.set(key, u);
    const byPaybill = `${u.house_paybill_number || ''}::${unitToken(u.unit_number)}`;
    if (u.house_paybill_number && !unitIndex.has(byPaybill)) unitIndex.set(byPaybill, u);
  }
  for (const ft of ftRes.rows) {
    const propertyName = ft.property_name || ft.house_name || '';
    const unitLabel = ft.unit_label || ft.tenant_code || 'BOOKED';
    const booking = {
      tenant_name: ft.tenant_name || 'BOOKED',
      phone: ft.phone_number || '',
      allocated_month: ft.allocated_month || '',
      status: ft.status || 'RESERVED',
    };
    const existing = unitIndex.get(`${normaliseProperty(propertyName)}::${unitToken(unitLabel)}`)
      || (ft.house_paybill ? unitIndex.get(`${ft.house_paybill}::${unitToken(unitLabel)}`) : null);
    if (existing) {
      existing.future_booking = booking;
      continue;
    }
    const unit = {
      unit_number: unitLabel,
      property_name: propertyName,
      house_paybill_number: ft.house_paybill || '',
      tenant_name: booking.tenant_name,
      telephone: booking.phone,
      deposit: 0, water: 0, garbage: 0, penalty: 0,
      monthly_rent: 0, balance_bf: 0, rent_due: 0, rent_paid: 0,
      receipt_no: '', transaction_ref: '', payment_date: '', balance: 0,
      status: 'BOOKED', payment_mode: '', prior_credit: 0, payment_count: 0, payments: [],
      future_booking: booking,
    };
    units.push(unit);
    unitIndex.set(`${normaliseProperty(propertyName)}::${unitToken(unitLabel)}`, unit);
    if (ft.house_paybill) unitIndex.set(`${ft.house_paybill}::${unitToken(unitLabel)}`, unit);
    statusCounts.BOOKED = (statusCounts.BOOKED || 0) + 1;
  }

  // One authoritative natural order for every report surface. Sorting complete
  // records keeps each tenant, receipt and balance attached to its own unit.
  units = sortUnitRecords(units);

  // Work / maintenance summary
  const workSummary = mcRes.rows.map(mc => ({
    wo_number: mc.wo_number, unit: mc.unit_code,
    property_name: mc.wo_property || '', tenant: mc.tenant_name,
    problem: mc.problem, work_done: mc.repair_description,
    material_cost: Number(mc.material_cost || 0), labour_cost: Number(mc.labour_cost || 0),
    total_cost: Number(mc.total_cost || 0), responsible_party: mc.responsible_party || 'Pending',
    amount_recovered: Number(mc.amount_recovered || 0),
    outstanding_recovery: Number(mc.total_cost || 0) - Number(mc.amount_recovered || 0),
    status: mc.recovery_status || 'Pending',
  }));

  // Invoices issued
  const invoicesIssued = invRes.rows.map(inv => ({
    invoice_number: inv.invoice_number, invoice_type: inv.invoice_type,
    property: inv.property_name, property_name: inv.property_name || '', unit: inv.unit_label,
    description: inv.invoice_type === 'exit' ? `Exit Invoice - ${inv.invoice_number}` :
      inv.invoice_type === 'rent' ? `Rent Invoice - ${inv.tenant_name || ''}` :
      inv.invoice_type === 'maintenance' ? `Maintenance Invoice - ${inv.invoice_number}` :
      inv.invoice_type === 'penalty' ? `Penalty Invoice - ${inv.tenant_name || ''}` :
      `${inv.invoice_type} Invoice`,
    amount: Number(inv.amount || 0), date_issued: inv.generated_at,
    responsible_party: inv.invoice_type === 'maintenance' ? 'Management' :
      inv.invoice_type === 'exit' ? 'Tenant' : 'Tenant',
    payment_status: inv.status || 'Generated',
    amount_paid: Number(inv.amount || 0),
    outstanding: 0,
  }));

  // Work orders and invoices follow the same unit sequence as the main table;
  // every amount and historical detail stays attached to its original record.
  sortUnitRecords(workSummary, { property: (r) => r.property_name, label: (r) => r.unit })
    .forEach((row, i) => { workSummary[i] = row; });
  sortUnitRecords(invoicesIssued, { property: (r) => r.property_name, label: (r) => r.unit })
    .forEach((row, i) => { invoicesIssued[i] = row; });

  // Monthly summary
  const totalUnits = units.length;
  const totalMaintenanceCost = workSummary.reduce((s, w) => s + w.total_cost, 0);
  const totalTenantRecoveries = workSummary.filter(w => w.responsible_party === 'Tenant').reduce((s, w) => s + w.total_cost, 0);
  const totalMgmtCost = workSummary.filter(w => w.responsible_party !== 'Tenant').reduce((s, w) => s + w.total_cost, 0);
  const totalRecovered = workSummary.reduce((s, w) => s + w.amount_recovered, 0);
  const totalInvoicesAmount = invoicesIssued.reduce((s, i) => s + i.amount, 0);

  // Penalty breakdown by status
  const totalPenaltiesPending = penRes.rows.filter(p => p.status === 'Pending').reduce((s, p) => s + Number(p.amount || 0), 0);
  const totalPenaltiesPaid = penRes.rows.filter(p => p.status === 'Paid').reduce((s, p) => s + Number(p.amount || 0), 0);

  let configuredUnits = null;
  const configuredByProperty = {};
  try {
    const cfgQ = housePaybill
      ? `SELECT house_name, total_units FROM houses WHERE paybill_number = $1`
      : `SELECT house_name, total_units FROM houses`;
    const cfgRes = await query(cfgQ, housePaybill ? [housePaybill] : undefined);
    for (const h of cfgRes.rows) {
      configuredByProperty[normaliseProperty(h.house_name)] = Number(h.total_units || 0);
    }
    if (housePaybill) {
      configuredUnits = cfgRes.rows[0] ? Number(cfgRes.rows[0].total_units || 0) : null;
    }
  } catch (_) {}
  const summary = {
    total_units: totalUnits, occupied_units: statusCounts.CLEARED + statusCounts.PARTIALLY_PAID + statusCounts.UNPAID + statusCounts.OVERPAYMENT,
    configured_units: configuredUnits,
    vacant_units: statusCounts.VACANT, booked_units: statusCounts.BOOKED,
    paid_units: statusCounts.CLEARED, partially_paid_units: statusCounts.PARTIALLY_PAID,
    unpaid_units: statusCounts.UNPAID, overpayment_units: statusCounts.OVERPAYMENT,
    new_tenants: 0, vacated_tenants: 0,
    total_rent_due: totalRentDue, total_rent_paid: totalRentPaid,
    total_rent_paid_cash: totalRentPaidCash,
    total_rent_paid_adjustment: Number((totalRentPaid - totalRentPaidCash).toFixed(2)),
    total_monthly_charges: totalMonthlyCharges,
    total_deposit_collected: totalDepositCollected, total_water_charges: totalWaterCharges,
    total_water_collected: totalWaterCollected,
    total_garbage_charges: totalGarbageCharges, total_garbage_collected: totalGarbageCollected,
    total_penalties: totalPenaltiesPending, total_penalties_paid: totalPenaltiesPaid,
    total_penalty_charges: totalPenalties, total_penalty_collected: totalPenaltyCollected,
    total_opening_arrears: totalOpeningArrears, total_opening_advance: totalOpeningAdvance,
    total_outstanding: totalOutstanding,
    total_advance_overpayment: totalAdvance, total_credit_balance: 0,
    total_tenant_recoveries: totalRecovered, total_mgmt_maintenance_cost: totalMgmtCost,
    total_work_repair_cost: totalMaintenanceCost, total_invoices_issued: totalInvoicesAmount,
  };

  // Compute new/exiting tenants
  let ntQ = `SELECT
    COUNT(*) FILTER (WHERE move_in_date >= $1 AND move_in_date < $2) AS new_tenants,
    COUNT(*) FILTER (WHERE move_out_date >= $1 AND move_out_date < $2) AS vacated_tenants
    FROM tenants`;
  const ntParams = [monthStart, monthEnd];
  if (housePaybill) { ntQ += ` WHERE house_paybill_number = $3`; ntParams.push(housePaybill); }
  const ntRes = await query(ntQ, ntParams);
  summary.new_tenants = Number(ntRes.rows[0]?.new_tenants || 0);
  summary.vacated_tenants = Number(ntRes.rows[0]?.vacated_tenants || 0);

  // Credit balance total
  let cbQ = `SELECT COALESCE(SUM(credit_balance), 0) AS total FROM tenants WHERE credit_balance > 0`;
  const cbParams = [];
  if (housePaybill) { cbQ += ` AND house_paybill_number = $1`; cbParams.push(housePaybill); }
  const cbRes = await query(cbQ, cbParams);
  summary.total_credit_balance = Number(cbRes.rows[0]?.total || 0);

  // Read-only sequence audit: gaps, duplicates and label variants are surfaced
  // for verification. No unit is created, renamed or removed by this report.
  const unitSequenceAudit = auditUnitSequence(units, configuredByProperty);

  return {
    period: month,
    property_filter: housePaybill || null,
    property_name: housePaybill ? (await getHouse(housePaybill))?.house_name || null : null,
    units,
    unit_sequence_audit: unitSequenceAudit,
    work_summary: workSummary,
    invoices_issued: invoicesIssued,
    summary,
    generated_at: new Date().toISOString(),
  };
}

/**
 * Generate and close monthly reports for ALL properties for the given month.
 * Called at rollover time.
 */
async function closeAllMonthlyReports(month, asOf = new Date()) {
  const housesRes = await query(`SELECT paybill_number FROM houses ORDER BY house_name`);
  const reports = [];
  for (const h of housesRes.rows) {
    const r = await generateMonthlyReport(month, h.paybill_number, asOf);
    await closeMonthlyReport(month, h.paybill_number, asOf);
    reports.push(r);
  }
  // Also generate a global report (all properties)
  const globalReport = await generateMonthlyReport(month, null, asOf);
  await closeMonthlyReport(month, null, asOf);
  reports.push(globalReport);
  return reports;
}

async function createMaintenanceInvoice(data) {
  if (data.client_txn_id) {
    const existing = await findRecordByClientTxnId('maintenance_invoices', data.client_txn_id);
    if (existing) return { ...existing, _idempotentReplay: true };
  }
  const mntNumber = await generateMaintenanceInvoiceNumber();
  const items = normalizeWorkItems(data.items);
  const labourTotal = items.reduce((s, it) => s + Number(it.labour_cost || 0), 0);
  const materialTotal = items.reduce((s, it) => s + Number(it.material_cost || 0), 0);
  const grandTotal = labourTotal + materialTotal;
  const res = await query(
    `INSERT INTO maintenance_invoices (
       mnt_number, property_name, house_paybill_number, unit_codes, caretaker_name,
       date_reported, date_work_started, date_completed,
       technician_name, technician_phone, status, items,
       labour_total, material_total, grand_total, notes, client_txn_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING *`,
    [
      mntNumber,
      data.property_name || '',
      data.house_paybill_number || null,
      data.unit_codes || null,
      data.caretaker_name || null,
      data.date_reported || null,
      data.date_work_started || null,
      data.date_completed || null,
      data.technician_name || null,
      data.technician_phone || null,
      data.status || 'Pending',
      JSON.stringify(items),
      labourTotal,
      materialTotal,
      grandTotal,
      data.notes || null,
      data.client_txn_id || null,
    ]
  );
  return res.rows[0];
}

async function getMaintenanceInvoice(id) {
  const res = await query('SELECT * FROM maintenance_invoices WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function listMaintenanceInvoices({ status, limit = 100, offset = 0 } = {}) {
  const params = [];
  let q = 'SELECT * FROM maintenance_invoices';
  if (status) {
    params.push(status);
    q += ` WHERE status = $${params.length}`;
  }
  q += ' ORDER BY created_at DESC LIMIT $' + (params.length + 1) + ' OFFSET $' + (params.length + 2);
  params.push(Number(limit), Number(offset));
  const res = await query(q, params);
  return res.rows;
}

async function updateMaintenanceInvoice(id, data) {
  const existing = await getMaintenanceInvoice(id);
  if (!existing) return null;

  let items = existing.items;
  if (data.items) items = normalizeWorkItems(data.items);

  const labourTotal = Array.isArray(items)
    ? items.reduce((s, it) => s + Number(it.labour_cost || 0), 0)
    : Number(existing.labour_total || 0);
  const materialTotal = Array.isArray(items)
    ? items.reduce((s, it) => s + Number(it.material_cost || 0), 0)
    : Number(existing.material_total || 0);
  const grandTotal = labourTotal + materialTotal;
  const paidTotal = Number(existing.paid_total || 0);

  let newStatus = data.status || existing.status;
  if (grandTotal !== Number(existing.grand_total || 0)) {
    if (paidTotal <= 0) newStatus = data.status || 'Pending';
    else if (paidTotal >= grandTotal) newStatus = 'Paid';
    else newStatus = 'Partially Paid';
  }

  const res = await query(
    `UPDATE maintenance_invoices SET
       property_name = COALESCE($2, property_name),
       house_paybill_number = COALESCE($3, house_paybill_number),
       unit_codes = COALESCE($4, unit_codes),
       caretaker_name = COALESCE($5, caretaker_name),
       date_reported = COALESCE($6, date_reported),
       date_work_started = COALESCE($7, date_work_started),
       date_completed = COALESCE($8, date_completed),
       technician_name = COALESCE($9, technician_name),
       technician_phone = COALESCE($10, technician_phone),
       status = $16,
       items = $11,
       labour_total = $12,
       material_total = $13,
       grand_total = $14,
       notes = COALESCE($15, notes),
       updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [
      id,
      data.property_name, data.house_paybill_number, data.unit_codes, data.caretaker_name,
      data.date_reported, data.date_work_started, data.date_completed,
      data.technician_name, data.technician_phone,
      JSON.stringify(items),
      labourTotal, materialTotal, grandTotal, data.notes,
      newStatus,
    ]
  );
  return res.rows[0] || null;
}

async function deleteMaintenanceInvoice(id) {
  const res = await query('DELETE FROM maintenance_invoices WHERE id = $1', [id]);
  return res.rowCount > 0;
}

async function payPenaltiesFromPayment(tenantCode, remaining, category, run) {
  const pending = await listPendingPenalties(tenantCode, category, run);
  let penaltySettled = 0;
  for (const p of pending) {
    if (remaining <= 0) break;
    const settle = Math.min(p.amount, remaining);
    if (settle >= p.amount) {
      await runOrQuery(run,
        `UPDATE penalties SET status = 'Paid', paid_date = CURRENT_DATE, updated_at = NOW() WHERE id = $1`,
        [p.id]
      );
      // Update linked maintenance charge recovery (fire-and-forget)
      if (category === 'maintenance' || !category) {
        query(
          `UPDATE maintenance_charges SET recovery_status = 'Paid', amount_recovered = total_cost, updated_at = NOW()
           WHERE penalty_id = $1 AND recovery_status != 'Paid'`,
          [p.id]
        ).catch(() => {});
      }
    }
    penaltySettled += settle;
    remaining -= settle;
  }
  return { penaltySettled, remaining };
}

function getPaymentInstructionsText(house, tenantCode) {
  const method = (house && house.payment_method) || 'paybill';
  if (method === 'till') {
    const till = house.till_number || '—';
    const name = house.till_name || '';
    return `Kindly pay via Buy Goods Till ${till}${name ? ` (${name})` : ''}.`;
  }
  const paybill = house.payment_paybill || null;
  const defaultPaybill = '4186787';
  const accountFmt = house.account_number_format || '';
  const account = accountFmt ? accountFmt.replace(/\{\{tenant_code\}\}/g, tenantCode || '') : (tenantCode || '');
  if (paybill && account) {
    return `Kindly pay via M-PESA Paybill ${paybill}, Account ${account}.`;
  }
  if (paybill) {
    return `Kindly pay via M-PESA Paybill ${paybill}${account ? `, Account ${account}` : ''}.`;
  }
  if (account) {
    return `Kindly pay via M-PESA Paybill ${defaultPaybill}, Account ${account}.`;
  }
  return `Kindly pay via M-PESA Paybill ${defaultPaybill}${tenantCode ? `, Account ${tenantCode}` : ''}.`;
}

// ===========================================================================
// TENANCY LIFECYCLE / ARCHIVE
// ===========================================================================

async function getApprovedPaymentCount(tenantCode, excludeId = null, run) {
  const res = await runOrQuery(run,
    `SELECT COUNT(*)::int AS c FROM payments WHERE tenant_code = $1 AND status = 'Approved' AND tenancy_id IS NULL${excludeId ? ' AND id <> $2' : ''}`,
    excludeId ? [tenantCode, excludeId] : [tenantCode]
  );
  return res.rows[0]?.c || 0;
}

async function hasApprovedRentPaymentFor(tenantCode, excludeId = null, run) {
  const res = await runOrQuery(run,
    `SELECT COUNT(*)::int AS c FROM payments WHERE tenant_code = $1 AND status = 'Approved' AND tenancy_id IS NULL AND (payment_type IS NULL OR payment_type = 'rent')${excludeId ? ' AND id <> $2' : ''}`,
    excludeId ? [tenantCode, excludeId] : [tenantCode]
  );
  return (res.rows[0]?.c || 0) > 0;
}

// ===========================================================================
// PAYMENT ARRANGEMENTS — management-only approved payment dates.
// Internal controls only: original due date (tenants.rent_due_date) is NEVER
// written here, actual payment dates live on payments rows, and nothing in
// this section touches the rent ledger, allocation, invoices or statuses.
// ===========================================================================

const ARR_ACTIVE = ['Pending', 'Approved'];
const ARR_CLOSED = ['Declined', 'Cancelled', 'Expired'];

function arrDateOnly(v) {
  // pg DATE columns arrive as local-midnight Date objects (never strings).
  // Format in LOCAL time: toISOString() would shift the day for UTC+ zones.
  if (!v) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function normArrangementRow(row) {
  if (!row) return row;
  return { ...row, requested_date: arrDateOnly(row.requested_date), approved_date: arrDateOnly(row.approved_date) };
}

async function logArrangementEvent(arrangementId, { actor, action, prevStatus, newStatus, prevApprovedDate, newApprovedDate, reason }, run) {
  await runOrQuery(run,
    `INSERT INTO payment_arrangement_events (arrangement_id, actor, action, prev_status, new_status, prev_approved_date, new_approved_date, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [arrangementId, actor || null, action, prevStatus || null, newStatus || null, prevApprovedDate || null, newApprovedDate || null, reason || null]
  );
}

async function createArrangement({ tenant_code, billing_period, requested_date, approved_date, reason, created_by }) {
  const tenant = await getTenant(tenant_code);
  if (!tenant) throw new Error('Tenant not found');
  if (!tenant || tenant.status === 'Vacant') throw new Error('Arrangements require an active tenancy');
  const bp = /^\d{4}-\d{2}$/.test(String(billing_period || ''))
    ? String(billing_period)
    : String(tenant.rent_due_date || new Date().toISOString().slice(0, 10)).slice(0, 7);
  const req = arrDateOnly(requested_date);
  const app = arrDateOnly(approved_date);
  const res = await query(
    `INSERT INTO payment_arrangements (tenant_code, billing_period, requested_date, approved_date, reason, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'Pending', $6)
     RETURNING *`,
    [tenant_code, bp, req, app, reason ? String(reason).slice(0, 2000) : null, created_by || null]
  );
  const row = res.rows[0];
  await logArrangementEvent(row.id, { actor: created_by, action: 'created', newStatus: 'Pending', newApprovedDate: app, reason });
  return normArrangementRow(row);
}

async function getArrangement(id, run) {
  const res = await runOrQuery(run, `SELECT * FROM payment_arrangements WHERE id = $1`, [id]);
  return normArrangementRow(res.rows[0] || null);
}

async function getArrangementHistory(id) {
  const res = await query(
    `SELECT * FROM payment_arrangement_events WHERE arrangement_id = $1 ORDER BY created_at ASC, id ASC`,
    [id]
  );
  return res.rows.map((e) => ({
    ...e,
    prev_approved_date: arrDateOnly(e.prev_approved_date),
    new_approved_date: arrDateOnly(e.new_approved_date),
  }));
}

// Derived display state: base status + period payments. Fulfilled / Partially
// Paid / Overdue—Approved-Date-Passed are computed at read time so the stored
// record (and the ledger) is never rewritten by viewing it.
async function describeArrangement(row) {
  const tenant = await getTenant(row.tenant_code);
  const rent = tenant ? Number(tenant.rent_amount || 0) : 0;
  const dueDate = tenant && tenant.rent_due_date ? String(tenant.rent_due_date).slice(0, 10) : null;
  const payRes = await query(
    `SELECT COALESCE(SUM(amount), 0) AS paid, MAX(payment_date)::text AS last_paid
     FROM payments WHERE tenant_code = $1 AND status = 'Approved' AND tenancy_id IS NULL
       AND COALESCE(billing_period, LEFT(payment_date::text, 7)) = $2`,
    [row.tenant_code, row.billing_period]
  );
  const paid = Number(payRes.rows[0]?.paid || 0);
  const lastPaid = payRes.rows[0]?.last_paid || null;
  const outstanding = Math.max(0, rent - paid);
  const today = new Date().toISOString().slice(0, 10);
  const approvedDate = arrDateOnly(row.approved_date);
  const requestedDate = arrDateOnly(row.requested_date);
  let display = row.status;
  if (row.status === 'Approved') {
    if (paid >= rent && rent > 0) display = 'Fulfilled';
    else if (paid > 0) display = 'Partially Paid';
    else if (approvedDate && approvedDate < today && outstanding > 0) display = 'Overdue — Approved Date Passed';
  }
  return {
    ...row,
    requested_date: requestedDate,
    approved_date: approvedDate,
    rent_amount: rent,
    normal_due_date: dueDate,
    amount_paid: paid,
    outstanding,
    actual_payment_date: lastPaid,
    display_status: display,
  };
}

async function listArrangements(tenantCode) {
  const res = await query(
    `SELECT * FROM payment_arrangements WHERE tenant_code = $1 ORDER BY billing_period DESC, id DESC`,
    [tenantCode]
  );
  const out = [];
  for (const row of res.rows) out.push(await describeArrangement(row));
  const active = out.find((r) => ARR_ACTIVE.includes(r.status)) || null;
  return { arrangements: out, active };
}

async function transitionArrangement(id, { action, approved_date, requested_date, reason, actor }) {
  const row = await getArrangement(id);
  if (!row) throw new Error('Arrangement not found');
  const prevStatus = row.status;
  const prevDate = arrDateOnly(row.approved_date);
  let nextStatus = prevStatus;
  let nextDate = prevDate;
  const sets = [];
  const params = [null]; // $1 = nextStatus (filled below)

  if (action === 'approve') {
    if (prevStatus !== 'Pending') throw new Error('Only pending arrangements can be approved');
    const app = arrDateOnly(approved_date) || prevDate;
    if (!app) throw new Error('Approved payment date required');
    nextStatus = 'Approved';
    nextDate = app;
    sets.push(`approved_date = $${params.length + 1}`, `approved_by = $${params.length + 2}`, `approved_at = NOW()`);
    params.push(app, actor || null);
  } else if (action === 'decline') {
    if (prevStatus !== 'Pending') throw new Error('Only pending arrangements can be declined');
    nextStatus = 'Declined';
  } else if (action === 'modify') {
    if (!['Pending', 'Approved'].includes(prevStatus)) throw new Error('Only pending or approved arrangements can be modified');
    const app = arrDateOnly(approved_date);
    const req = arrDateOnly(requested_date);
    if (app) { sets.push(`approved_date = $${params.length + 1}`); params.push(app); nextDate = app; }
    if (req) { sets.push(`requested_date = $${params.length + 1}`); params.push(req); }
    if (reason !== undefined) { sets.push(`reason = $${params.length + 1}`); params.push(reason ? String(reason).slice(0, 2000) : null); }
    if (!sets.length) throw new Error('Nothing to modify');
  } else if (action === 'cancel') {
    if (!['Pending', 'Approved'].includes(prevStatus)) throw new Error('Only pending or approved arrangements can be cancelled');
    nextStatus = 'Cancelled';
  } else if (action === 'expire') {
    if (prevStatus !== 'Approved') throw new Error('Only approved arrangements can expire');
    nextStatus = 'Expired';
  } else {
    throw new Error('Unknown action');
  }

  params[0] = nextStatus;
  if (['Cancelled', 'Declined', 'Expired'].includes(nextStatus)) sets.push('closed_at = NOW()');
  // Status change + audit event commit atomically — never one without the other.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, p) => client.query(sql, p);
    await run(
      `UPDATE payment_arrangements SET status = $1, updated_at = NOW()${sets.length ? `, ${sets.join(', ')}` : ''} WHERE id = $${params.length + 1}`,
      [...params, id]
    );
    await logArrangementEvent(id, {
      actor, action, prevStatus, newStatus: nextStatus,
      prevApprovedDate: prevDate, newApprovedDate: nextDate,
      reason: reason !== undefined ? reason : row.reason,
    }, run);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return (await getArrangement(id)) || row;
}

// Vacancy reset: auto-close live arrangements for the vacated unit. History
// rows stay under the old tenant_code for audit; a new tenant (new code)
// always starts with none.
async function closeArrangementsForVacancy(tenantCode, actor) {
  const res = await query(
    `SELECT * FROM payment_arrangements WHERE tenant_code = $1 AND status IN ('Pending', 'Approved')`,
    [tenantCode]
  );
  if (!res.rows.length) return 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, p) => client.query(sql, p);
    for (const row of res.rows) {
      await run(`UPDATE payment_arrangements SET status = 'Cancelled', closed_at = NOW(), updated_at = NOW() WHERE id = $1`, [row.id]);
      await logArrangementEvent(row.id, {
        actor: actor || 'system', action: 'cancel', prevStatus: row.status, newStatus: 'Cancelled',
        prevApprovedDate: arrDateOnly(row.approved_date),
        newApprovedDate: null, reason: 'Tenancy vacated — arrangement auto-closed',
      }, run);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return res.rows.length;
}

// ---- Exit invoices ---------------------------------------------------------

async function generateExitInvoiceNumber() {
  return nextCounterNumber('invoice_counters', 'GEHPM-EXT');
}

/**
 * Compute exit settlement.
 * Refundable Amount = deposit_paid + water_charges
 * Total Deductions  = outstanding (arrears + rent + penalties + garbage) + user deduction lines
 * Net Refund        = Refundable Amount − Total Deductions
 * Returns: { rentCharged, outstanding, refundableAmount, totalDeductions, depositRefund, finalSettlement }
 */
function computeExitSettlement(opts) {
  const { tenant, summary, lines, deductionsTotal, depositAmount, depositPaid, waterCharges,
    rentTreatment, rentChargedAmount, proRatedDays } = opts;

  const rentAmount = Number(tenant.rent_amount || 0);
  const arrears = summary ? Number(summary.totals.arrears || 0) : 0;
  const penalties = summary ? Number(summary.totals.penalties || 0) : 0;
  const garbage = summary ? Number(summary.totals.garbage_fee || 0) : 0;

  // 1. Determine rent charged based on treatment. An explicit corrected
  // amount (management decision) always wins; otherwise the treatment
  // formula applies (full month / pro-rated days / waived).
  let rentCharged = 0;
  if (rentChargedAmount != null) {
    rentCharged = rentChargedAmount;
  } else if (rentTreatment === 'pro_rated' && proRatedDays) {
    const dailyRate = rentAmount / 30;
    rentCharged = Math.round(dailyRate * proRatedDays);
  } else if (rentTreatment === 'waived') {
    rentCharged = 0;
  } else {
    rentCharged = rentAmount;
  }

  // 2. Outstanding = arrears + rent charged + penalties + garbage
  const outstanding = arrears + rentCharged + penalties + garbage;

  // 3. Refundable amount = deposit paid + water charges
  const refundableAmount = Number(depositPaid || 0) + Number(waterCharges || 0);

  // 4. Total deductions = outstanding + user-added deduction lines
  const totalDeductions = outstanding + deductionsTotal;

  // 5. Net refund = refundable − deductions (negative = tenant owes; positive = refund)
  const finalSettlement = refundableAmount - totalDeductions;
  const depositRefund = Math.max(0, refundableAmount - totalDeductions);

  return {
    rentCharged,
    outstanding: Math.max(0, outstanding),
    refundableAmount,
    totalDeductions,
    depositRefund,
    finalSettlement,
  };
}

async function createExitInvoice(tenantCode, data = {}) {
  if (data.client_txn_id) {
    const existing = await findRecordByClientTxnId('exit_invoices', data.client_txn_id);
    if (existing) {
      const full = await getExitInvoice(existing.id);
      return { ...(full || existing), _idempotentReplay: true };
    }
  }
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  if (!String(tenant.name || '').trim()) {
    return { error: 'This unit has no active tenancy. Register the tenant before opening an exit invoice.', code: 'NO_ACTIVE_TENANCY' };
  }
  // Anyone opening a settlement must reference the CURRENT immutable identity.
  // A stale/foreign identity is refused instead of silently attaching a new
  // invoice to the wrong tenant or the wrong occupancy of this unit code.
  if (data.tenant_id && tenant.tenant_id && String(data.tenant_id) !== String(tenant.tenant_id)) {
    return { error: 'Tenant identity changed. Reload the tenant before opening an exit invoice.', code: 'TENANT_ID_MISMATCH' };
  }
  if (data.tenancy_id && tenant.active_tenancy_id && String(data.tenancy_id) !== String(tenant.active_tenancy_id)) {
    return { error: 'This tenancy is no longer current. Reload the tenant before opening an exit invoice.', code: 'TENANCY_ID_MISMATCH' };
  }
  const exitNumber = await generateExitInvoiceNumber();
  const depositAmount = Number(tenant.deposit_amount || 0);
  const depositPaid = Number(tenant.deposit_paid || 0);
  // Refundable water credit = what was actually PAID (capped at the charge),
  // never the full charge when partially paid. Explicit overrides still win.
  const waterCharges = data.water_charges != null
    ? Number(data.water_charges)
    : Math.min(Number(tenant.water_charge_paid || 0), Number(tenant.water_charge_amount || 0));
  const lines = Array.isArray(data.lines) ? data.lines : [];
  const deductionsTotal = lines.reduce((s, l) => s + Number(l.amount || 0), 0);
  const summary = await getTenantExitSummary(tenantCode);

  // Management decision fields
  const rentTreatment = data.rent_treatment || 'full_month';
  const rentChargedAmount = data.rent_charged_amount != null ? Number(data.rent_charged_amount) : null;
  const proRatedDays = data.pro_rated_days ? Number(data.pro_rated_days) : null;

  // Compute settlement
  const settlement = computeExitSettlement({
    tenant, summary, lines, deductionsTotal, depositAmount, depositPaid, waterCharges,
    rentTreatment, rentChargedAmount, proRatedDays,
  });

  const res = await query(
    `INSERT INTO exit_invoices
      (exit_number, tenant_code, tenant_id, tenancy_id, tenant_name, tenant_phone, tenant_national_id, tenant_move_in_date,
       property_name, house_paybill_number, unit_label, status,
       lines, deductions_total, deposit_amount, deposit_paid, water_charges, deposit_refund,
       outstanding_balance, final_settlement, move_out_date, reason,
       rent_treatment, rent_charged_amount, pro_rated_days, rent_treatment_reason,
       deposit_treatment, deposit_applied_to_rent, deposit_applied_to_deductions, settlement_decision_reason,
       client_txn_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'Draft',$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
     RETURNING *, move_out_date::text AS move_out_date`,
    [
      exitNumber, tenant.tenant_code,
      tenant.tenant_id || newSettlementId('TNT'),
      tenant.active_tenancy_id || newSettlementId('TEN'),
      tenant.name || null, tenant.phone_number || null,
      tenant.national_id || null, tenant.move_in_date || null,
      tenant.property_name || null,
      tenant.house_id || null, tenant.unit_label || tenant.tenant_code || null,
      JSON.stringify(lines), Number(deductionsTotal.toFixed(2)),
      depositAmount, depositPaid, waterCharges,
      Number(settlement.depositRefund.toFixed(2)),
      Number(settlement.outstanding.toFixed(2)),
      Number(settlement.finalSettlement.toFixed(2)),
      data.move_out_date || null, data.reason || null,
      rentTreatment,
      settlement.rentCharged, proRatedDays,
      data.rent_treatment_reason || null,
      data.deposit_treatment || 'refund',
      0, 0,
      data.settlement_decision_reason || null,
      data.client_txn_id || null,
    ]
  );
  return getExitInvoice(res.rows[0].id);
}

async function getExitInvoice(id) {
  const res = await query(
    `SELECT *, move_out_date::text AS move_out_date, finalized_at FROM exit_invoices WHERE id = $1`,
    [id]
  );
  if (!res.rows[0]) return null;
  const r = res.rows[0];
  return {
    ...r,
    lines: Array.isArray(r.lines) ? r.lines : [],
    deductions_total: Number(r.deductions_total || 0),
    deposit_amount: Number(r.deposit_amount || 0),
    deposit_paid: Number(r.deposit_paid || 0),
    water_charges: Number(r.water_charges || 0),
    deposit_refund: Number(r.deposit_refund || 0),
    outstanding_balance: Number(r.outstanding_balance || 0),
    final_settlement: Number(r.final_settlement || 0),
  };
}

async function listExitInvoices(tenantCode = null, filters = {}) {
  const where = [];
  const params = [];
  if (tenantCode) { where.push(`tenant_code = $${params.push(tenantCode)}`); }
  // Exact ownership filters take precedence over the reusable unit label.
  if (filters.tenant_id) { where.push(`tenant_id = $${params.push(filters.tenant_id)}`); }
  if (filters.tenancy_id) { where.push(`tenancy_id = $${params.push(filters.tenancy_id)}`); }
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const res = await query(
    `SELECT *, move_out_date::text AS move_out_date FROM exit_invoices${clause} ORDER BY created_at DESC`,
    params
  );
  return res.rows.map((r) => ({
    ...r,
    lines: Array.isArray(r.lines) ? r.lines : [],
    deductions_total: Number(r.deductions_total || 0),
    deposit_amount: Number(r.deposit_amount || 0),
    deposit_paid: Number(r.deposit_paid || 0),
    water_charges: Number(r.water_charges || 0),
    deposit_refund: Number(r.deposit_refund || 0),
    outstanding_balance: Number(r.outstanding_balance || 0),
    final_settlement: Number(r.final_settlement || 0),
  }));
}

async function updateExitInvoice(id, patch = {}) {
  const existing = await getExitInvoice(id);
  if (!existing) return null;
  // A finalized exit invoice is the permanent record of how a tenancy ended —
  // tenant details and every figure on it stay unchanged forever.
  if (existing.status === 'Finalized') {
    return {
      error: 'This exit invoice is finalized. Finalized exit invoices are permanent and cannot be edited — tenant details and financial figures stay unchanged.',
      code: 'EXIT_INVOICE_FINALIZED',
    };
  }
  if (patch.tenant_id && existing.tenant_id && String(patch.tenant_id) !== String(existing.tenant_id)) {
    return { error: 'This draft belongs to a different tenant.', code: 'TENANT_ID_MISMATCH' };
  }
  if (patch.tenancy_id && existing.tenancy_id && String(patch.tenancy_id) !== String(existing.tenancy_id)) {
    return { error: 'This draft belongs to a different tenancy.', code: 'TENANCY_ID_MISMATCH' };
  }
  // Only recompute from LIVE figures when this draft belongs to the current
  // occupancy. A reused unit code must never pull a later occupant's balances.
  const liveTenant = await getTenant(existing.tenant_code);
  const ownsLiveTenancy = !!liveTenant
    && (!existing.tenancy_id || existing.tenancy_id === liveTenant.active_tenancy_id)
    && (!existing.tenant_id || existing.tenant_id === liveTenant.tenant_id);
  const tenant = ownsLiveTenancy ? liveTenant : null;
  const summary = tenant ? await getTenantExitSummary(existing.tenant_code) : null;
  const lines = Array.isArray(patch.lines) ? patch.lines : existing.lines;
  const deductionsTotal = lines.reduce((s, l) => s + Number(l.amount || 0), 0);
  const depositAmount = patch.deposit_amount != null ? Number(patch.deposit_amount) : existing.deposit_amount;
  const depositPaid = patch.deposit_paid != null ? Number(patch.deposit_paid) : existing.deposit_paid;
  const waterCharges = patch.water_charges != null ? Number(patch.water_charges) : Number(existing.water_charges || 0);

  // Management decision fields (use patch value, or keep existing)
  const rentTreatment = patch.rent_treatment || existing.rent_treatment || 'full_month';
  const proRatedDays = patch.pro_rated_days != null ? Number(patch.pro_rated_days) : existing.pro_rated_days;
  // Rent figure: an explicit corrected amount wins; an untouched rent decision
  // keeps the stored figure verbatim; otherwise the treatment formula applies.
  const decisionChanged = (patch.rent_treatment != null && patch.rent_treatment !== (existing.rent_treatment || 'full_month'))
    || (patch.pro_rated_days != null && Number(patch.pro_rated_days) !== (existing.pro_rated_days != null ? Number(existing.pro_rated_days) : null));
  const rentChargedAmount = patch.rent_charged_amount != null
    ? Number(patch.rent_charged_amount)
    : (decisionChanged ? null : Number(existing.rent_charged_amount || 0));

  // Compute settlement
  const settlement = tenant ? computeExitSettlement({
    tenant, summary, lines, deductionsTotal, depositAmount, depositPaid, waterCharges,
    rentTreatment, rentChargedAmount, proRatedDays,
  }) : {
    rentCharged: rentChargedAmount || 0,
    outstanding: existing.outstanding_balance,
    refundableAmount: depositPaid + waterCharges,
    totalDeductions: existing.deductions_total + existing.outstanding_balance,
    depositRefund: existing.deposit_refund, finalSettlement: existing.final_settlement,
  };

  await query(
    `UPDATE exit_invoices SET
       lines = $2, deductions_total = $3, deposit_amount = $4, deposit_paid = $5,
       water_charges = $6, deposit_refund = $7, outstanding_balance = $8, final_settlement = $9,
       move_out_date = COALESCE($10, move_out_date), reason = COALESCE($11, reason),
       rent_treatment = $12, rent_charged_amount = $13, pro_rated_days = $14,
       rent_treatment_reason = COALESCE($15, rent_treatment_reason),
       deposit_treatment = $16, deposit_applied_to_rent = $17, deposit_applied_to_deductions = $18,
       settlement_decision_reason = COALESCE($19, settlement_decision_reason),
       updated_at = NOW()
     WHERE id = $1`,
    [
      id, JSON.stringify(lines), Number(deductionsTotal.toFixed(2)),
      depositAmount, depositPaid, waterCharges,
      Number(settlement.depositRefund.toFixed(2)),
      Number(settlement.outstanding.toFixed(2)),
      Number(settlement.finalSettlement.toFixed(2)),
      patch.move_out_date || null, patch.reason != null ? patch.reason : null,
      rentTreatment, settlement.rentCharged, proRatedDays,
      patch.rent_treatment_reason || null,
      patch.deposit_treatment || existing.deposit_treatment || 'refund',
      0, 0,
      patch.settlement_decision_reason || null,
    ]
  );
  const updated = await getExitInvoice(id);
  // If finalized, re-sync the deposit refund record
  if (updated && updated.status === 'Finalized') {
    const refundable = Number(updated.deposit_refund || 0);
    const exitDate = updated.move_out_date || null;
    let refundDueDate = null;
    if (exitDate) {
      const d = new Date(exitDate);
      d.setDate(d.getDate() + 30);
      refundDueDate = d.toISOString().slice(0, 10);
    }
    const refundStatus = refundable > 0 ? 'pending' : 'no_refund_due';
    await query(
      `INSERT INTO deposit_refunds
        (tenant_code, tenant_id, tenancy_id, tenant_name, tenant_phone, tenant_national_id,
         exit_invoice_id, archive_id, deposit_amount, deposit_paid, deductions_total,
         deposit_applied_to_rent, deposit_applied_to_deductions, refundable_amount, remaining_amount,
         exit_date, refund_due_date, refund_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (exit_invoice_id) DO UPDATE SET
          tenant_id = COALESCE(deposit_refunds.tenant_id, EXCLUDED.tenant_id),
          tenancy_id = COALESCE(deposit_refunds.tenancy_id, EXCLUDED.tenancy_id),
          tenant_name = COALESCE(NULLIF(deposit_refunds.tenant_name, ''), EXCLUDED.tenant_name),
         tenant_phone = COALESCE(NULLIF(deposit_refunds.tenant_phone, ''), EXCLUDED.tenant_phone),
         tenant_national_id = COALESCE(NULLIF(deposit_refunds.tenant_national_id, ''), EXCLUDED.tenant_national_id),
         deposit_amount = EXCLUDED.deposit_amount, deposit_paid = EXCLUDED.deposit_paid,
         deductions_total = EXCLUDED.deductions_total,
         deposit_applied_to_rent = EXCLUDED.deposit_applied_to_rent,
         deposit_applied_to_deductions = EXCLUDED.deposit_applied_to_deductions,
         refundable_amount = EXCLUDED.refundable_amount, remaining_amount = EXCLUDED.refundable_amount,
         exit_date = EXCLUDED.exit_date, refund_due_date = EXCLUDED.refund_due_date,
         refund_status = EXCLUDED.refund_status`,
      [
        updated.tenant_code, updated.tenant_id || null, updated.tenancy_id || null,
        updated.tenant_name || null, updated.tenant_phone || null,
        updated.tenant_national_id || null,
        updated.id, updated.archive_id || null,
        Number(updated.deposit_amount || 0), Number(updated.deposit_paid || 0),
        Number(updated.deductions_total || 0),
        0, 0,
        refundable, refundable, exitDate, refundDueDate, refundStatus,
      ]
    );
  }
  return updated;
}

async function finalizeExitInvoice(id, patch = {}, actor = null) {
  const existing = await getExitInvoice(id);
  if (!existing) return null;
  if (existing.status !== 'Draft') {
    return { error: 'Exit invoice is already finalized', code: 'EXIT_ALREADY_FINALIZED' };
  }
  if (patch.tenant_id && existing.tenant_id && String(patch.tenant_id) !== String(existing.tenant_id)) {
    return { error: 'This exit invoice belongs to a different tenant.', code: 'TENANT_ID_MISMATCH' };
  }
  if (patch.tenancy_id && existing.tenancy_id && String(patch.tenancy_id) !== String(existing.tenancy_id)) {
    return { error: 'This exit invoice belongs to a different tenancy.', code: 'TENANCY_ID_MISMATCH' };
  }
  // Duplicate protection: only ONE live finalized settlement per tenancy.
  if (existing.tenancy_id) {
    const duplicate = await query(
      `SELECT 1 FROM exit_invoices
        WHERE tenancy_id = $1 AND status = 'Finalized'
          AND exit_cancelled_at IS NULL AND id <> $2 LIMIT 1`,
      [existing.tenancy_id, id]
    );
    if (duplicate.rowCount) {
      return {
        error: 'This tenancy already has a finalized exit. Open that settlement or cancel it before finalizing another.',
        code: 'DUPLICATE_FINALIZED_EXIT',
      };
    }
  }
  // A live refund from another settlement of this same tenancy would mean the
  // tenancy was already settled; never open a second one.
  if (existing.tenancy_id) {
    const refundDuplicate = await query(
      `SELECT 1 FROM deposit_refunds
        WHERE tenancy_id = $1 AND cancelled_at IS NULL
          AND (exit_invoice_id IS NULL OR exit_invoice_id <> $2)
        LIMIT 1`,
      [existing.tenancy_id, id]
    );
    if (refundDuplicate.rowCount) {
      return {
        error: 'This tenancy already has a deposit refund. Open that settlement or cancel it before finalizing another.',
        code: 'DUPLICATE_REFUND',
      };
    }
  }
  await query(
    `UPDATE exit_invoices SET status = 'Finalized', finalized_at = NOW(),
       finalized_by = COALESCE($4, finalized_by),
       move_out_date = COALESCE($2, move_out_date), reason = COALESCE($3, reason),
       tenant_name = COALESCE(NULLIF(tenant_name, ''), $5),
       tenant_phone = COALESCE(NULLIF(tenant_phone, ''), $6),
       tenant_national_id = COALESCE(NULLIF(tenant_national_id, ''), $7),
       tenant_move_in_date = COALESCE(tenant_move_in_date, $8),
       updated_at = NOW()
     WHERE id = $1`,
    [id, patch.move_out_date || null, patch.reason != null ? patch.reason : null, actor || null,
      existing.tenant_name || null, existing.tenant_phone || null,
      existing.tenant_national_id || null, existing.tenant_move_in_date || null]
  );

  const updated = await getExitInvoice(id);
  if (updated) {
    const refundable = Number(updated.deposit_refund || 0);
    const exitDate = updated.move_out_date || null;
    let refundDueDate = null;
    if (exitDate) {
      const d = new Date(exitDate);
      d.setDate(d.getDate() + 30);
      refundDueDate = d.toISOString().slice(0, 10);
    }
    const status = refundable > 0 ? 'pending' : 'no_refund_due';
    await query(
      `INSERT INTO deposit_refunds
        (tenant_code, tenant_id, tenancy_id, tenant_name, tenant_phone, tenant_national_id,
         exit_invoice_id, archive_id, deposit_amount, deposit_paid, deductions_total,
         deposit_applied_to_rent, deposit_applied_to_deductions, refundable_amount, remaining_amount,
         exit_date, refund_due_date, refund_status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       ON CONFLICT (exit_invoice_id) DO UPDATE SET
          tenant_id = COALESCE(deposit_refunds.tenant_id, EXCLUDED.tenant_id),
          tenancy_id = COALESCE(deposit_refunds.tenancy_id, EXCLUDED.tenancy_id),
          tenant_name = COALESCE(NULLIF(deposit_refunds.tenant_name, ''), EXCLUDED.tenant_name),
         tenant_phone = COALESCE(NULLIF(deposit_refunds.tenant_phone, ''), EXCLUDED.tenant_phone),
         tenant_national_id = COALESCE(NULLIF(deposit_refunds.tenant_national_id, ''), EXCLUDED.tenant_national_id),
         deposit_amount = EXCLUDED.deposit_amount, deposit_paid = EXCLUDED.deposit_paid,
         deductions_total = EXCLUDED.deductions_total,
         deposit_applied_to_rent = EXCLUDED.deposit_applied_to_rent,
         deposit_applied_to_deductions = EXCLUDED.deposit_applied_to_deductions,
         refundable_amount = EXCLUDED.refundable_amount, remaining_amount = EXCLUDED.refundable_amount,
         exit_date = EXCLUDED.exit_date, refund_due_date = EXCLUDED.refund_due_date,
         refund_status = EXCLUDED.refund_status`,
      [
        updated.tenant_code, updated.tenant_id || null, updated.tenancy_id || null,
        updated.tenant_name || null, updated.tenant_phone || null,
        updated.tenant_national_id || null,
        id, updated.archive_id || null,
        Number(updated.deposit_amount || 0), Number(updated.deposit_paid || 0),
        Number(updated.deductions_total || 0),
        Number(updated.deposit_applied_to_rent || 0), Number(updated.deposit_applied_to_deductions || 0),
        refundable, refundable, exitDate, refundDueDate, status, actor || null,
      ]
    );
  }

  return updated;
}

async function deleteExitInvoice(id) {
  const existing = await getExitInvoice(id);
  if (!existing) return false;
  if (existing.status === 'Finalized') {
    return {
      error: 'This exit invoice is finalized and permanently preserved with its tenancy record. It cannot be deleted.',
      code: 'EXIT_INVOICE_FINALIZED',
    };
  }
  await query('DELETE FROM deposit_refunds WHERE exit_invoice_id = $1', [id]);
  await query('DELETE FROM exit_invoices WHERE id = $1', [id]);
  return true;
}

// ---- Amendments of FINALIZED exit settlements (Deposit Refund editing) ----
// A finalized settlement may only be corrected through this explicit,
// management-confirmed path. It recalculates the settlement from the
// corrections, keeps every untouched figure exactly as finalized, syncs the
// linked deposit refund record in the same transaction, and writes an audit
// entry with the ORIGINAL and AMENDED figures, the date and the responsible
// user. It never creates payments, receipts or journal entries.

function normalizeAmendmentLines(rawLines) {
  return (Array.isArray(rawLines) ? rawLines : [])
    .map((l) => ({
      category: String(l.category || 'other').toLowerCase(),
      description: String(l.description || l.category || 'Deduction').trim(),
      amount: Math.round(Number(l.amount || 0) * 100) / 100,
    }))
    .filter((l) => l.amount > 0);
}

/**
 * Recalculate a finalized settlement from the amendment patch.
 * - Rent decision: explicit corrected amount wins; unchanged treatment/days
 *   keep the finalized rent figure verbatim; otherwise recompute
 *   (full month / pro-rated days / waived).
 * - Non-rent outstanding (arrears + penalties + garbage) is frozen at the
 *   finalized figures so an amendment never absorbs unrelated account moves.
 * - Deposit paid + water charges are preserved (requirement: deposit amounts
 *   and receipts are never reset).
 */
function computeAmendmentSettlement(existing, opts) {
  const { lines, linesTotal, rentTreatment, rentChargedAmount, proRatedDays, rentBasis } = opts;

  let rentCharged;
  if (rentChargedAmount != null) {
    rentCharged = Number(rentChargedAmount);
  } else if (!opts.treatmentChanged) {
    rentCharged = Number(existing.rent_charged_amount || 0);
  } else if (rentTreatment === 'waived') {
    rentCharged = 0;
  } else if (rentTreatment === 'pro_rated' && proRatedDays) {
    rentCharged = Math.round((Number(rentBasis || 0) / 30) * proRatedDays);
  } else {
    rentCharged = Number(rentBasis || 0);
  }
  rentCharged = Math.max(0, Math.round(rentCharged * 100) / 100);

  const nonRentOutstanding = Math.max(
    0,
    Number(existing.outstanding_balance || 0) - Number(existing.rent_charged_amount || 0)
  );
  const outstanding = Math.round((nonRentOutstanding + rentCharged) * 100) / 100;

  // Refundable amount = deposit paid + water charges (both preserved).
  const refundableAmount = Number(existing.deposit_paid || 0) + Number(existing.water_charges || 0);
  const totalDeductions = Math.round((outstanding + linesTotal) * 100) / 100;
  const finalSettlement = Math.round((refundableAmount - totalDeductions) * 100) / 100;
  const depositRefund = Math.max(0, finalSettlement);

  return {
    rentCharged,
    nonRentOutstanding,
    outstanding,
    refundableAmount,
    totalDeductions,
    finalSettlement,
    depositRefund,
  };
}

/**
 * Amend a FINALIZED exit invoice / deposit refund settlement.
 * Returns { exit_invoice, refund } or { error, code }.
 */
async function amendFinalizedExitInvoice(id, patch = {}, actor = null) {
  const existing = await getExitInvoice(id);
  if (!existing) return null;
  if (existing.status !== 'Finalized') {
    return {
      error: 'Only finalized settlements can be amended here. Edit drafts with the normal edit flow.',
      code: 'EXIT_INVOICE_NOT_FINALIZED',
    };
  }
  // A cancelled exit settlement is void — its deductions are nullified and it
  // can no longer be amended (Cancel Exit / Reinstate Tenancy).
  if (existing.exit_cancelled_at) {
    return {
      error: 'This exit was cancelled and its settlement voided (tenancy reinstated). A cancelled settlement cannot be amended.',
      code: 'EXIT_CANCELLED',
    };
  }
  // Requirement: confirmation is mandatory before any amendment is saved.
  if (patch.confirm !== true) {
    return {
      error: 'Amendment not confirmed. Management must confirm the amendment before it is saved.',
      code: 'CONFIRMATION_REQUIRED',
    };
  }

  // A finalized settlement is corrected from its own archive/live tenancy,
  // never from the current occupant of a reused unit code.
  let tenant = null;
  if (existing.archive_id) {
    const archived = await getTenancyArchive(existing.archive_id);
    if (archived) tenant = { rent_amount: archived.rent_amount };
  } else {
    const live = await getTenant(existing.tenant_code);
    if (live
      && (!existing.tenancy_id || existing.tenancy_id === live.active_tenancy_id)
      && (!existing.tenant_id || existing.tenant_id === live.tenant_id)) {
      tenant = live;
    }
  }
  const rentBasis = Number(tenant?.rent_amount || existing.rent_charged_amount || 0);

  // ---- Deduction lines: add / edit / remove, duplicates refused ----------
  const lines = normalizeAmendmentLines(patch.lines != null ? patch.lines : existing.lines);
  const seen = new Set();
  for (const l of lines) {
    const key = `${l.category}|${l.description.toLowerCase()}|${l.amount.toFixed(2)}`;
    if (seen.has(key)) {
      return {
        error: `Duplicate deduction line refused: "${l.description}" (${l.category}) of KES ${l.amount} appears more than once. Remove the duplicate before saving.`,
        code: 'DUPLICATE_DEDUCTION',
      };
    }
    seen.add(key);
  }
  const linesTotal = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;

  // ---- Rent decision (preserve verbatim when unchanged) -----------------
  const origTreatment = existing.rent_treatment || 'full_month';
  const origDays = existing.pro_rated_days != null ? Number(existing.pro_rated_days) : null;
  const rentTreatment = patch.rent_treatment || origTreatment;
  const proRatedDays = patch.pro_rated_days != null ? (Number(patch.pro_rated_days) || null) : origDays;
  const treatmentChanged = rentTreatment !== origTreatment || proRatedDays !== origDays;

  const settlement = computeAmendmentSettlement(existing, {
    lines,
    linesTotal,
    rentTreatment,
    rentChargedAmount: patch.rent_charged_amount != null ? Number(patch.rent_charged_amount) : null,
    proRatedDays,
    rentBasis,
    treatmentChanged,
  });

  const moveOutDate = patch.move_out_date || existing.move_out_date || null;

  // ---- Original vs amended figures for the audit trail -----------------
  const figureSet = (s) => ({
    rent_treatment: rentTreatmentOf(s),
    rent_charged_amount: Number(s.rent_charged_amount || 0),
    pro_rated_days: s.pro_rated_days != null ? Number(s.pro_rated_days) : null,
    deductions: normalizeAmendmentLines(s.lines),
    deductions_total: Number(s.deductions_total || 0),
    outstanding_balance: Number(s.outstanding_balance || 0),
    total_deductions: Math.round((Number(s.outstanding_balance || 0) + Number(s.deductions_total || 0)) * 100) / 100,
    refundable_amount: Number(s.deposit_paid || 0) + Number(s.water_charges || 0),
    deposit_refund: Number(s.deposit_refund || 0),
    final_settlement: Number(s.final_settlement || 0),
    move_out_date: s.move_out_date || null,
    reason: s.reason || null,
    rent_treatment_reason: s.rent_treatment_reason || null,
    settlement_decision_reason: s.settlement_decision_reason || null,
  });
  const originalFigures = figureSet(existing);
  const amendedFigures = figureSet({
    ...existing,
    rent_treatment: rentTreatment,
    rent_charged_amount: settlement.rentCharged,
    pro_rated_days: proRatedDays,
    lines,
    deductions_total: linesTotal,
    outstanding_balance: settlement.outstanding,
    deposit_refund: settlement.depositRefund,
    final_settlement: settlement.finalSettlement,
    move_out_date: moveOutDate,
    reason: patch.reason != null ? patch.reason : existing.reason,
    rent_treatment_reason: patch.rent_treatment_reason != null ? patch.rent_treatment_reason : existing.rent_treatment_reason,
    settlement_decision_reason: patch.settlement_decision_reason != null ? patch.settlement_decision_reason : existing.settlement_decision_reason,
  });

  const refundRow = await getDepositRefundByExitInvoice(Number(id));
  const amountRefunded = Number(refundRow?.amount_refunded || 0);
  const amountUtilized = Number(refundRow?.amount_utilized || 0);
  const settledSoFar = amountRefunded + amountUtilized;
  const remaining = Math.max(0, Math.round((settlement.depositRefund - settledSoFar) * 100) / 100);
  // Refund status: paid/utilized info is never reset by an amendment. A refund
  // already settled keeps its money state; anything unpaid keeps its due state.
  let refundStatus;
  if (refundRow && refundRow.refund_status === 'cancelled_reinstated') {
    refundStatus = 'cancelled_reinstated';
  } else if (settlement.depositRefund <= 0 && settledSoFar <= 0) {
    refundStatus = 'no_refund_due';
  } else if (settledSoFar > 0 && remaining <= 0) {
    refundStatus = 'refunded';
  } else if (settledSoFar > 0) {
    refundStatus = 'partially_refunded';
  } else if (refundRow && ['pending', 'due_soon', 'due_today', 'overdue'].includes(refundRow.refund_status)) {
    refundStatus = refundRow.refund_status;
  } else {
    refundStatus = 'pending';
  }

  let refundDueDate = null;
  if (moveOutDate) {
    const d = new Date(moveOutDate);
    d.setDate(d.getDate() + 30);
    refundDueDate = d.toISOString().slice(0, 10);
  }

  // ---- Transaction: invoice + refund + audit commit together ------------
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, p) => client.query(sql, p);

    await run(
      `UPDATE exit_invoices SET
         lines = $2, deductions_total = $3,
         rent_treatment = $4, rent_charged_amount = $5, pro_rated_days = $6,
         outstanding_balance = $7, deposit_refund = $8, final_settlement = $9,
         move_out_date = $10,
         rent_treatment_reason = COALESCE($11, rent_treatment_reason),
         settlement_decision_reason = COALESCE($12, settlement_decision_reason),
         reason = COALESCE($13, reason),
         updated_at = NOW()
       WHERE id = $1`,
      [
        id, JSON.stringify(lines), linesTotal,
        rentTreatment, settlement.rentCharged, proRatedDays,
        Number(settlement.outstanding.toFixed(2)),
        Number(settlement.depositRefund.toFixed(2)),
        Number(settlement.finalSettlement.toFixed(2)),
        moveOutDate,
        patch.rent_treatment_reason != null ? patch.rent_treatment_reason : null,
        patch.settlement_decision_reason != null ? patch.settlement_decision_reason : null,
        patch.reason != null ? patch.reason : null,
      ]
    );

    // Synchronize the linked deposit refund record. amount_refunded and the
    // payment references/receipts are preserved exactly — only the computed
    // figures are recalculated (no duplicate refund can ever be created).
    await run(
      `INSERT INTO deposit_refunds
        (tenant_code, tenant_id, tenancy_id, exit_invoice_id, archive_id, deposit_amount, deposit_paid, deductions_total,
         deposit_applied_to_rent, deposit_applied_to_deductions, refundable_amount,
         amount_refunded, amount_utilized, remaining_amount, exit_date, refund_due_date, refund_status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (exit_invoice_id) DO UPDATE SET
         deposit_amount = EXCLUDED.deposit_amount, deposit_paid = EXCLUDED.deposit_paid,
         deductions_total = EXCLUDED.deductions_total,
         deposit_applied_to_rent = EXCLUDED.deposit_applied_to_rent,
         deposit_applied_to_deductions = EXCLUDED.deposit_applied_to_deductions,
         refundable_amount = EXCLUDED.refundable_amount,
          tenant_id = COALESCE(deposit_refunds.tenant_id, EXCLUDED.tenant_id),
          tenancy_id = COALESCE(deposit_refunds.tenancy_id, EXCLUDED.tenancy_id),
          amount_refunded = deposit_refunds.amount_refunded,
         amount_utilized = deposit_refunds.amount_utilized,
         remaining_amount = EXCLUDED.remaining_amount,
         exit_date = EXCLUDED.exit_date, refund_due_date = EXCLUDED.refund_due_date,
         refund_status = EXCLUDED.refund_status,
         updated_at = NOW()`,
      [
        existing.tenant_code, existing.tenant_id || null, existing.tenancy_id || null,
        Number(id), existing.archive_id || null,
        Number(existing.deposit_amount || 0), Number(existing.deposit_paid || 0),
        linesTotal, 0, 0,
        Number(settlement.depositRefund.toFixed(2)),
        amountRefunded, amountUtilized, remaining,
        moveOutDate, refundDueDate, refundStatus, actor || null,
      ]
    );

    const refundAfter = await run(`SELECT id FROM deposit_refunds WHERE exit_invoice_id = $1`, [id]);

    // Audit trail: original figures, amended figures, date, responsible user.
    await run(
      `INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
       VALUES ($1, 'exit_settlement_amended', 'exit_invoice', $2, $3)`,
      [
        actor || null,
        String(id),
        JSON.stringify({
          exit_number: existing.exit_number,
          tenant_code: existing.tenant_code,
          deposit_refund_id: refundAfter.rows[0] ? refundAfter.rows[0].id : null,
          reason: patch.reason || null,
          original: originalFigures,
          amended: amendedFigures,
        }),
      ]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const invoice = await getExitInvoice(id);
  const refundId = refundRow ? refundRow.id : (await getDepositRefundByExitInvoice(Number(id)))?.id;
  const refund = refundId ? await getDepositRefund(refundId) : null;
  return { exit_invoice: invoice, refund };
}

function rentTreatmentOf(s) {
  return s.rent_treatment || 'full_month';
}

/**
 * CANCEL EXIT / REINSTATE TENANCY: nullify a cancelled exit settlement.
 * The finalized exit invoice is preserved forever as a record, but from the
 * moment the exit is cancelled its settlement — the final rent charged and
 * EVERY exit deduction — is VOID: it never counts in expected/collected
 * reports and can never be charged to the tenant again. Idempotent.
 */
async function cancelExitSettlement(exitInvoiceId, { reason, actor } = {}) {
  const existing = await getExitInvoice(exitInvoiceId);
  if (!existing) return { error: 'Exit invoice not found', code: 'NOT_FOUND' };
  if (existing.exit_cancelled_at) {
    return { exit_invoice: existing, already_cancelled: true };
  }
  // Every deduction line entered under this settlement (rent, repairs,
  // cleaning, penalties, other charges) becomes NULL AND VOID — marked void
  // with the amount kept purely as history.
  const voidedLines = (Array.isArray(existing.lines) ? existing.lines : []).map((l) => ({
    ...l,
    voided: true,
    voided_at: new Date().toISOString(),
    voided_by: actor || null,
  }));
  await query(
    `UPDATE exit_invoices
        SET exit_cancelled_at = NOW(), exit_cancelled_by = $2, exit_cancelled_reason = $3,
            lines = $4, updated_at = NOW()
      WHERE id = $1`,
    [exitInvoiceId, actor || null, reason || null, JSON.stringify(voidedLines)]
  );
  return { exit_invoice: await getExitInvoice(exitInvoiceId), already_cancelled: false };
}

// ---- Tenancy archive -------------------------------------------------------

function groupPaymentsByMonth(payments) {
  const map = new Map();
  for (const p of payments) {
    const prefix = String(p.payment_date || '').slice(0, 7);
    if (!prefix) continue;
    map.set(prefix, (map.get(prefix) || 0) + Number(p.amount || 0));
  }
  return Array.from(map.entries())
    .map(([month, paid]) => ({ month, paid: Number(paid.toFixed(2)) }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

// ── Tenancy binding (permanence rules) ───────────────────────────────────────
// Every money/document record a tenant produces carries `tenancy_id`:
//   NULL               → belongs to the CURRENT live tenancy of this unit code
//   tenancy_archive.id → permanently bound to one completed tenancy
// Live tenant views only read NULL rows, and completed-tenancy rows are never
// deleted, merged or relinked — so a new occupant of the same unit can never
// alter the previous tenant's financial history.
const TENANCY_SCOPED_TABLES = [
  'payments', 'penalties', 'documents', 'water_invoices', 'deposit_applications',
  'credit_allocations', 'message_logs', 'tenancy_agreements', 'inspections', 'maintenance_charges',
  'preexit_inspections',
];

async function sealTenancyRows(tenantCode, archiveId) {
  for (const table of TENANCY_SCOPED_TABLES) {
    try {
      await query(
        `UPDATE ${table} SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL`,
        [archiveId, tenantCode]
      );
    } catch (err) {
      console.error(`[Tenancy] seal ${table} failed for ${tenantCode}:`, err.message);
    }
  }
}

// Safety net used at transitions: any row still un-stamped that provably
// belonged to the PREVIOUS closed tenancy (recorded before that archive was
// taken, or dated on/before its move-out) is sealed to it — so late money can
// never bleed into the incoming tenancy. Rows newer than the previous close
// stay NULL (they belong to the current/incoming tenancy).
// allowCreate: when the unit has no archive at all (legacy re-let), create one
// so the history has a permanent home instead of being destroyed. Never pass
// allowCreate when an archive is about to be written anyway (vacate path).
async function sealStrayTenancyRows(tenantCode, { allowCreate = false } = {}) {
  try {
    let stray = 0;
    for (const table of TENANCY_SCOPED_TABLES) {
      try {
        const r = await query(
          `SELECT COUNT(*)::int AS c FROM ${table} WHERE tenant_code = $1 AND tenancy_id IS NULL`,
          [tenantCode]
        );
        stray += Number(r.rows[0].c);
      } catch (_) { /* table without the column yet */ }
    }
    if (!stray) return null;

    const prev = await query(
      `SELECT id, archived_at, move_out_date::text AS move_out_date FROM tenancy_archive
        WHERE tenant_code = $1 ORDER BY archived_at DESC LIMIT 1`,
      [tenantCode]
    );

    if (!prev.rows.length) {
      // No archive at all. Only auto-create one when explicitly allowed
      // (re-let of a legacy unit); the vacate path writes its own archive next.
      if (!allowCreate) return null;
      const legacy = await archiveTenancy(tenantCode, {
        reason: 'Auto-closed at re-let (legacy tenancy without archive)',
        archived_by: 'system',
      });
      if (legacy) {
        await sealTenancyRows(tenantCode, legacy.id);
        return legacy.id;
      }
      return null;
    }

    const a = prev.rows[0];
    const p = [a.id, tenantCode, a.archived_at, a.move_out_date || null];
    const stamp = async (sql, params = p) => {
      try { await query(sql, params); } catch (e) { console.error('[Tenancy] stray seal:', e.message); }
    };
    // Rows that existed when the snapshot was taken (recorded_at <= archived_at)
    // or are dated inside the closed tenancy (payment_date/invoice_date <=
    // move_out) are the previous tenancy's. Anything newer is the incoming
    // tenancy's and stays live.
    await stamp(`UPDATE payments SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND (recorded_at <= $3 OR payment_date <= $4::date)`);
    await stamp(`UPDATE penalties SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND (created_at <= $3 OR invoice_date <= $4::date)`);
    await stamp(`UPDATE documents SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND created_at <= $3`, p.slice(0, 3));
    await stamp(`UPDATE water_invoices SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND (created_at <= $3 OR billing_month <= LEFT($4::text, 7))`);
    await stamp(`UPDATE deposit_applications SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND (created_at <= $3 OR billing_period <= LEFT($4::text, 7))`);
    await stamp(`UPDATE credit_allocations SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND applied_at <= $3`, p.slice(0, 3));
    await stamp(`UPDATE message_logs SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND logged_at <= $3`, p.slice(0, 3));
    await stamp(`UPDATE tenancy_agreements SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND created_at <= $3`, p.slice(0, 3));
    await stamp(`UPDATE inspections SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND created_at <= $3`, p.slice(0, 3));
    await stamp(`UPDATE maintenance_charges SET tenancy_id = $1 WHERE tenant_code = $2 AND tenancy_id IS NULL AND created_at <= $3`, p.slice(0, 3));
    return a.id;
  } catch (err) {
    console.error(`[Tenancy] sealStray failed for ${tenantCode}:`, err.message);
    return null;
  }
}

async function archiveTenancy(tenantCode, options = {}) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;

  // Snapshot only THIS tenancy's rows: previously sealed (tenancy_id NOT NULL)
  // rows belong to earlier tenancies of the same unit code.
  const paymentsRes = await query(
    `SELECT *, payment_date::text AS payment_date_text FROM payments WHERE tenant_code = $1 AND tenancy_id IS NULL ORDER BY payments.payment_date ASC, id ASC`,
    [tenantCode]
  );
  const payments = paymentsRes.rows.map((r) => ({ ...r, payment_date: r.payment_date_text, amount: Number(r.amount) }));

  const penaltiesRes = await query(
    `SELECT *, invoice_date::text AS invoice_date_text FROM penalties WHERE tenant_code = $1 AND tenancy_id IS NULL ORDER BY penalties.invoice_date ASC, id ASC`,
    [tenantCode]
  );
  const penalties = penaltiesRes.rows.map((r) => ({ ...r, invoice_date: r.invoice_date_text, amount: Number(r.amount) }));

  const docsRes = await query(
    `SELECT id, doc_type, doc_number, title, filename, amount, doc_date::text AS doc_date, created_at FROM documents WHERE tenant_code = $1 AND tenancy_id IS NULL ORDER BY created_at ASC`,
    [tenantCode]
  );
  const documents = docsRes.rows.map((r) => ({ ...r, amount: r.amount != null ? Number(r.amount) : null }));

  const msgsRes = await query(
    `SELECT id, message_type, message_body, status, whatsapp_message_id, failure_reason, logged_at FROM message_logs WHERE tenant_code = $1 AND tenancy_id IS NULL ORDER BY logged_at ASC`,
    [tenantCode]
  );
  const messageLogs = msgsRes.rows;

  let statement = null;
  try { statement = await getTenantStatement(tenantCode); } catch (_) { statement = null; }

  const exitSummary = await getTenantExitSummary(tenantCode);
  const exitInvoice = options.exit_invoice_id ? await getExitInvoice(options.exit_invoice_id) : null;

  const approvedPayments = payments.filter((p) => p.status === 'Approved');
  const rentHistory = groupPaymentsByMonth(approvedPayments);

  const moveOutDate = options.move_out_date || tenant.move_out_date || null;
  const depositPaid = Number(tenant.deposit_paid || 0);
  const deductionsTotal = exitInvoice ? Number(exitInvoice.deductions_total || 0) : 0;
  const outstandingBalance = exitInvoice
    ? Number(exitInvoice.outstanding_balance || 0)
    : (exitSummary ? Number(exitSummary.totals.outstanding_total || 0) : 0);
  const depositRefund = exitInvoice
    ? Number(exitInvoice.deposit_refund || 0)
    : Math.max(0, depositPaid - deductionsTotal - outstandingBalance);

  const financialSnapshot = {
    rent_amount: Number(tenant.rent_amount || 0),
    arrears: Number(tenant.arrears || 0),
    deposit_amount: Number(tenant.deposit_amount || 0),
    deposit_paid: depositPaid,
    garbage_fee_amount: Number(tenant.garbage_fee_amount || 0),
    garbage_fee_paid: Number(tenant.garbage_fee_paid || 0),
    water_charge_amount: Number(tenant.water_charge_amount || 0),
    water_charge_paid: Number(tenant.water_charge_paid || 0),
    rent_paid_this_month: Number(tenant.rent_paid_this_month || 0),
    credit_balance: Number(tenant.credit_balance || 0),
    advance_rent_until: tenant.advance_rent_until || null,
    advance_rent_balance: Number(tenant.advance_rent_balance || 0),
    opening_advance_rent: Number(tenant.opening_advance_rent || 0),
    // Agreement + first-billing state preserved with the tenancy so archived
    // records stay complete for later audits.
    agreement_charge: Number(tenant.agreement_charge || 0),
    agreement_paid: Number(tenant.agreement_paid || 0),
    agreement_outstanding: Number(tenant.agreement_outstanding || 0),
    first_billing_method: tenant.first_billing_method || null,
    first_billing_charge: tenant.first_billing_charge != null ? Number(tenant.first_billing_charge) : null,
    rent_history: rentHistory,
  };

  const res = await query(
    `INSERT INTO tenancy_archive
      (tenant_id, tenancy_id, tenant_code, property_name, house_paybill_number, unit_label, tenant_name, phone_number, national_id,
       guardian_name, guardian_id, guardian_phone, guardian_relationship,
       move_in_date, move_out_date, rent_amount, deposit_amount, deposit_paid, deposit_refund,
       opening_balance, final_balance, exit_reason, exit_invoice_number,
       payments, penalties, documents, message_logs, statements, inspections, exit_invoice, financial_snapshot, archived_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
     RETURNING id`,
    [
      tenant.tenant_id || newSettlementId('TNT'),
      tenant.active_tenancy_id || newSettlementId('TEN'),
      tenant.tenant_code,
      tenant.property_name || null,
      tenant.house_id || null,
      tenant.unit_label || tenant.tenant_code || null,
      tenant.name,
      tenant.phone_number || null,
      tenant.national_id || null,
      tenant.guardian_name || null,
      tenant.guardian_id || null,
      tenant.guardian_phone || null,
      tenant.guardian_relationship || null,
      tenant.move_in_date || null,
      moveOutDate,
      Number(tenant.rent_amount || 0),
      Number(tenant.deposit_amount || 0),
      depositPaid,
      Number(depositRefund.toFixed(2)),
      Number(tenant.opening_advance_rent || 0),
      Number((exitSummary ? exitSummary.totals.outstanding_total : 0).toFixed(2)),
      options.reason || tenant.exit_reason || null,
      exitInvoice ? exitInvoice.exit_number : null,
      JSON.stringify(payments),
      JSON.stringify(penalties),
      JSON.stringify(documents),
      JSON.stringify(messageLogs),
      JSON.stringify(statement ? [statement] : []),
      JSON.stringify([]),
      exitInvoice ? JSON.stringify(exitInvoice) : null,
      JSON.stringify(financialSnapshot),
      options.archived_by || null,
    ]
  );
  const archiveId = res.rows[0].id;

  // ── Permanence: bind every record of this tenancy to it ───────────────
  // From here on these rows are excluded from all live tenant views
  // (tenancy_id IS NULL filters) and can never be deleted, merged or
  // relinked by a future occupant of the same unit.
  await sealTenancyRows(tenantCode, archiveId);

  // Deposit refunds raised during this exit belong to this tenancy as well.
  // Bind by immutable tenancy identity, never by the reusable unit code.
  try {
    await query(
      `UPDATE deposit_refunds
          SET archive_id = $1
        WHERE archive_id IS NULL
          AND tenancy_id IS NOT NULL
          AND tenancy_id = $2`,
      [archiveId, tenant.active_tenancy_id || tenant.tenancy_id || null]
    );
  } catch (err) {
    console.error(`[Tenancy] deposit_refunds seal failed for ${tenantCode}:`, err.message);
  }

  return getTenancyArchive(archiveId);
}

async function getTenancyArchive(id) {
  const res = await query(
    `SELECT id, tenant_id, tenancy_id, tenant_code, property_name, house_paybill_number, unit_label, tenant_name, phone_number, national_id,
       guardian_name, guardian_id, guardian_phone, guardian_relationship,
       move_in_date::text AS move_in_date, move_out_date::text AS move_out_date, rent_amount,
       deposit_amount, deposit_paid, deposit_refund, opening_balance, final_balance, exit_reason,
       exit_invoice_number, payments, penalties, documents, message_logs, statements, inspections,
       exit_invoice, financial_snapshot, archived_by, archived_at
     FROM tenancy_archive WHERE id = $1`,
    [id]
  );
  if (!res.rows[0]) return null;
  const r = res.rows[0];

  // Merge the snapshot with live rows still bound to this tenancy: the live
  // row wins for equal ids (fresher status/receipt), and rows recorded after
  // the snapshot (late payments, documents with files) are appended — so the
  // archive always shows the COMPLETE history of this one tenancy.
  const mergeById = (snap, live) => {
    const byId = new Map();
    for (const row of Array.isArray(snap) ? snap : []) {
      if (row && row.id != null) byId.set(row.id, row);
    }
    for (const row of live || []) {
      if (row && row.id != null) byId.set(row.id, row);
    }
    return Array.from(byId.values());
  };

  let livePayments = [];
  let livePenalties = [];
  let liveDocs = [];
  let refundRow = null;
  try {
    const [p, pe, d, dr] = await Promise.all([
      query(`SELECT *, payment_date::text AS payment_date_text FROM payments WHERE tenancy_id = $1 ORDER BY payment_date ASC, id ASC`, [id]),
      query(`SELECT *, invoice_date::text AS invoice_date_text FROM penalties WHERE tenancy_id = $1 ORDER BY invoice_date ASC, id ASC`, [id]),
      query(`SELECT id, doc_type, doc_number, title, filename, file_path, amount, doc_date::text AS doc_date, created_at FROM documents WHERE tenancy_id = $1 ORDER BY created_at ASC`, [id]),
      query(`SELECT * FROM deposit_refunds WHERE archive_id = $1 ORDER BY id DESC LIMIT 1`, [id]),
    ]);
    livePayments = p.rows.map((x) => ({ ...x, payment_date: x.payment_date_text, amount: Number(x.amount) }));
    livePenalties = pe.rows.map((x) => ({ ...x, invoice_date: x.invoice_date_text, amount: Number(x.amount) }));
    liveDocs = d.rows.map((x) => ({ ...x, file_path: resolveDocPath(x.file_path), amount: x.amount != null ? Number(x.amount) : null }));
    refundRow = dr.rows[0] || null;
  } catch (err) {
    console.error('[Tenancy] archive live merge failed:', err.message);
  }

  r.payments = mergeById(r.payments, livePayments);
  r.penalties = mergeById(r.penalties, livePenalties);
  r.documents = mergeById(r.documents, liveDocs);
  r.deposit_refund_row = refundRow;

  // Pre-Exit Inspection Inventories bound to this tenancy (sealed at vacate)
  // stay reachable from the archive forever — including after re-letting.
  try {
    const pei = await query(
      `SELECT i.*, COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', it.id, 'description', it.description, 'quantity', it.quantity,
           'cost_per_qty', it.cost_per_qty, 'total', it.total, 'agreed', it.agreed,
           'transfer_status', it.transfer_status, 'transferred_at', it.transferred_at,
           'exit_invoice_id', it.exit_invoice_id
         ) ORDER BY it.id)
         FROM preexit_inspection_items it WHERE it.inspection_id = i.id
       ), '[]'::jsonb) AS items
         FROM preexit_inspections i
        WHERE i.tenancy_id = $1
        ORDER BY i.inspection_date DESC, i.id DESC`,
      [id]
    );
    r.preexit_inspections = pei.rows;
  } catch (err) {
    console.error('[Tenancy] archive preexit merge failed:', err.message);
    r.preexit_inspections = [];
  }

  return {
    ...r,
    rent_amount: Number(r.rent_amount || 0),
    deposit_amount: Number(r.deposit_amount || 0),
    deposit_paid: Number(r.deposit_paid || 0),
    deposit_refund: Number(r.deposit_refund || 0),
    opening_balance: Number(r.opening_balance || 0),
    final_balance: Number(r.final_balance || 0),
  };
}

// ── Tenancy payment history (per-tenancy ledger reconstruction) ───────────────
// Rebuilds the COMPLETE financial history of ONE archived tenancy from
// immutable records only (charges posted during the tenancy + each payment's
// own allocation breakdown). Historical balances are computed forward from
// the tenancy's own events — never from the tenant's current balance — so
// every "balance after payment" reflects the account at that moment.
function tenancyMonthList(startIso, endIso) {
  if (!startIso) return [];
  const s = String(startIso).slice(0, 7);
  const e = String(endIso || startIso).slice(0, 7);
  const out = [];
  let [y, m] = s.split('-').map(Number);
  const [ey, em] = e.split('-').map(Number);
  while ((y < ey || (y === ey && m <= em)) && out.length < 240) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

function tenancyDaysInMonth(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

function tenancyOverlapDays(startIso, endIso, monthKey) {
  const start = String(startIso).slice(0, 10);
  const end = String(endIso || startIso).slice(0, 10);
  const mStart = `${monthKey}-01`;
  const mEnd = `${monthKey}-${String(tenancyDaysInMonth(monthKey)).padStart(2, '0')}`;
  const from = start > mStart ? start : mStart;
  const to = end < mEnd ? end : mEnd;
  if (to < from) return 0;
  return Math.round((new Date(to + 'T12:00:00Z') - new Date(from + 'T12:00:00Z')) / 86400000) + 1;
}

async function getTenancyPaymentHistory(archiveId) {
  const a = await getTenancyArchive(archiveId);
  if (!a) return null;

  const exitInv = a.exit_invoice
    ? (typeof a.exit_invoice === 'string' ? JSON.parse(a.exit_invoice) : a.exit_invoice)
    : null;
  const snap = a.financial_snapshot
    ? (typeof a.financial_snapshot === 'string' ? JSON.parse(a.financial_snapshot) : a.financial_snapshot)
    : {};
  const rentAmount = Number(a.rent_amount || snap.rent_amount || 0);
  const garbageMonthly = Number(snap.garbage_fee_amount || 0);
  const waterMonthly = Number(snap.water_charge_amount || 0);
  const depositPaid = Number(a.deposit_paid || snap.deposit_paid || 0);

  const moveIn = String(a.move_in_date || '').slice(0, 10);
  const moveOut = String(a.move_out_date || (exitInv && exitInv.move_out_date) || String(a.archived_at || '').slice(0, 10)).slice(0, 10);
  const months = tenancyMonthList(moveIn, moveOut);
  const firstMonth = months[0] || null;
  const lastMonth = months[months.length - 1] || null;

  // Rent charged for one month of this tenancy. The FINAL month follows the
  // exit invoice's rent treatment (full / pro-rated / waived) — that is the
  // system's own decision of record; the FIRST month is pro-rated when the
  // tenancy started mid-month (no other first-billing data survives archive).
  const rentForMonth = (m) => {
    const isLast = m === lastMonth;
    const isFirst = m === firstMonth;
    if (isLast && exitInv) {
      const t = exitInv.rent_treatment || 'full_month';
      if (t === 'waived') return 0;
      if (t === 'pro_rated') return Math.round(Number(exitInv.rent_charged_amount || 0));
      return rentAmount;
    }
    if (isFirst && isFirst !== isLast && moveIn && Number(moveIn.slice(8, 10)) > 1) {
      const dim = tenancyDaysInMonth(m);
      return Math.round((rentAmount * (dim - Number(moveIn.slice(8, 10)) + 1)) / dim);
    }
    if (isFirst && isLast && !exitInv && moveIn && moveOut) {
      const overlap = tenancyOverlapDays(moveIn, moveOut, m);
      return Math.round((rentAmount * overlap) / tenancyDaysInMonth(m));
    }
    return rentAmount;
  };

  const charges = []; // { date, type, label, amount, month }
  for (const m of months) {
    const dayAnchor = (m === firstMonth && moveIn)
      ? `${m}-${String(Math.min(Number(moveIn.slice(8, 10)) || 1, tenancyDaysInMonth(m))).padStart(2, '0')}`
      : `${m}-${String(Math.min(Number((moveOut || '01').slice(8, 10)) || 1, tenancyDaysInMonth(m))).padStart(2, '0')}`;
    const r = rentForMonth(m);
    if (r > 0) charges.push({ date: dayAnchor, type: 'rent', label: `Monthly rent — ${m}`, amount: r, month: m });
    if (garbageMonthly > 0) {
      let g = garbageMonthly;
      if (m === firstMonth && m !== lastMonth && moveIn && Number(moveIn.slice(8, 10)) > 1) {
        const dim = tenancyDaysInMonth(m);
        g = Math.round((garbageMonthly * (dim - Number(moveIn.slice(8, 10)) + 1)) / dim);
      }
      if (g > 0) charges.push({ date: dayAnchor, type: 'garbage', label: `Garbage — ${m}`, amount: g, month: m });
    }
    if (waterMonthly > 0) {
      let w = waterMonthly;
      if (m === firstMonth && m !== lastMonth && moveIn && Number(moveIn.slice(8, 10)) > 1) {
        const dim = tenancyDaysInMonth(m);
        w = Math.round((waterMonthly * (dim - Number(moveIn.slice(8, 10)) + 1)) / dim);
      }
      if (w > 0) charges.push({ date: dayAnchor, type: 'water', label: `Water charge — ${m}`, amount: w, month: m });
    }
  }

  // Metered water bills (exact, when the tenancy had invoices)
  const waterInv = await query(
    `SELECT billing_month, total_amount, created_at::text AS created_at
       FROM water_invoices WHERE tenancy_id = $1 ORDER BY billing_month, id`,
    [archiveId]
  );
  const hasMeteredWater = waterInv.rows.length > 0;
  for (const w of waterInv.rows) {
    charges.push({
      date: String(w.created_at || '').slice(0, 10) || `${w.billing_month}-01`,
      type: 'water',
      label: `Water bill — ${w.billing_month}`,
      amount: Number(w.total_amount || 0),
      month: w.billing_month,
    });
  }

  // Penalties invoiced during the tenancy (snapshot rows)
  const penalties = Array.isArray(a.penalties) ? a.penalties : [];
  for (const p of penalties) {
    const amt = Number(p.amount || 0);
    if (amt > 0) {
      charges.push({
        date: String(p.invoice_date || '').slice(0, 10) || moveIn,
        type: 'penalty',
        label: p.description || 'Penalty',
        amount: amt,
        month: null,
      });
    }
  }

  // Maintenance / other recorded charges bound to this tenancy
  try {
    const mc = await query(
      `SELECT created_at::text AS created_at, amount, description
         FROM maintenance_charges WHERE tenancy_id = $1 ORDER BY created_at`,
      [archiveId]
    );
    for (const m of mc.rows) {
      charges.push({
        date: String(m.created_at || '').slice(0, 10) || moveIn,
        type: 'other',
        label: m.description || 'Other charge',
        amount: Number(m.amount || 0),
        month: null,
      });
    }
  } catch (_) { /* table without rows */ }

  // Opening arrears B/F — taken from the first allocated payment's own
  // `arrearsBefore` snapshot (the system's record of the balance at that time).
  const payList = (Array.isArray(a.payments) ? a.payments : []).slice().sort((x, y) => {
    const dx = String(x.payment_date || ''); const dy = String(y.payment_date || '');
    return dx === dy ? Number(x.id || 0) - Number(y.id || 0) : (dx < dy ? -1 : 1);
  });
  let openingArrears = 0;
  for (const p of payList) {
    let bd = p.allocation_breakdown;
    try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
    if (bd && Number(bd.arrearsBefore || 0) > 0) { openingArrears = Number(bd.arrearsBefore); break; }
  }
  if (openingArrears > 0 && moveIn) {
    charges.push({ date: moveIn, type: 'arrears', label: 'Arrears brought forward (B/F)', amount: openingArrears, month: null });
  }

  // ── Build the chronological event stream ──────────────────────────────────
  const parseAlloc = (p) => {
    let bd = p.allocation_breakdown;
    try { if (typeof bd === 'string') bd = JSON.parse(bd); } catch (_) { bd = null; }
    if (bd && typeof bd === 'object') {
      return {
        recorded: true,
        rent: Number(bd.rentSettled || 0),
        arrears: Number(bd.arrearsSettled || 0),
        garbage: Number(bd.garbageFeeSettled || 0),
        penalty: Number(bd.penaltySettled || 0),
        maintenance: Number(bd.maintenanceSettled || 0),
        other: Number(bd.otherSettled || 0),
        agreement: Number(bd.agreementSettled || 0),
        water: Number(bd.waterSettled || 0),
        deposit: Number(bd.depositSettled || 0),
        advance: Number(bd.overpayment || 0),
      };
    }
    // Legacy payment (approved before allocation snapshots existed): map by
    // payment type and flag it — never invent split details.
    const amt = Number(p.amount || 0);
    const t = String(p.payment_type || 'rent');
    const map = { rent: 'rent', deposit: 'deposit', water: 'water', advance_rent: 'advance', garbage: 'garbage', other: 'other', maintenance: 'maintenance' };
    const bucket = map[t] || 'rent';
    return {
      recorded: false,
      rent: bucket === 'rent' ? amt : 0,
      arrears: 0,
      garbage: bucket === 'garbage' ? amt : 0,
      penalty: 0,
      maintenance: bucket === 'maintenance' ? amt : 0,
      other: bucket === 'other' ? amt : 0,
      agreement: 0,
      water: bucket === 'water' ? amt : 0,
      deposit: bucket === 'deposit' ? amt : 0,
      advance: bucket === 'advance' ? amt : 0,
    };
  };

  const events = [];
  for (const c of charges) events.push({ kind: 'charge', date: c.date, charge: c });
  payList.forEach((p, i) => events.push({ kind: 'payment', date: String(p.payment_date || '').slice(0, 10), pay: p, idx: i }));
  events.sort((x, y) => {
    if (x.date !== y.date) return x.date < y.date ? -1 : 1;
    if (x.kind !== y.kind) return x.kind === 'charge' ? -1 : 1; // charges post before same-day payments
    return Number((x.pay && x.pay.id) || x.idx) - Number((y.pay && y.pay.id) || y.idx);
  });

  // ── Running balances ──────────────────────────────────────────────────────
  // balance = rent + arrears + garbage + penalties + other charges owed
  // (water follows the system's exit semantics: charged/paid, refundable —
  //  never part of the outstanding balance; deposit and advance are held
  //  money, not debt).
  let balance = 0;
  let waterCharged = 0;
  let waterPaid = 0;
  let depositHeld = 0;
  let advanceHeld = 0;

  const paymentsOut = [];
  const chargesOut = [];
  const totals = {
    rent_charged: 0, rent_paid: 0,
    garbage_charged: 0, garbage_paid: 0,
    water_charged: 0, water_paid: 0,
    penalties_charged: 0, penalties_paid: 0,
    other_charged: 0, other_paid: 0,
    deposit_held: 0, advance_held: 0,
    total_payments: 0,
  };

  for (const ev of events) {
    if (ev.kind === 'charge') {
      const c = ev.charge;
      chargesOut.push(c);
      if (c.type === 'water') waterCharged += c.amount;
      else balance += c.amount;
      if (c.type === 'rent') totals.rent_charged += c.amount;
      if (c.type === 'garbage') totals.garbage_charged += c.amount;
      if (c.type === 'water') totals.water_charged += c.amount;
      if (c.type === 'penalty') totals.penalties_charged += c.amount;
      if (c.type === 'other') totals.other_charged += c.amount;
      continue;
    }

    const p = ev.pay;
    const alloc = parseAlloc(p);
    const amount = Number(p.amount || 0);
    const balanceBefore = balance;
    balance -= (alloc.rent + alloc.arrears + alloc.garbage + alloc.penalty + alloc.maintenance + alloc.other + alloc.agreement);
    waterPaid += alloc.water;
    depositHeld += alloc.deposit;
    advanceHeld += alloc.advance;
    totals.rent_paid += alloc.rent;
    totals.garbage_paid += alloc.garbage;
    totals.water_paid += alloc.water;
    totals.penalties_paid += alloc.penalty;
    totals.other_paid += (alloc.maintenance + alloc.other + alloc.agreement);
    totals.deposit_held += alloc.deposit;
    totals.advance_held += alloc.advance;
    totals.total_payments += amount;

    paymentsOut.push({
      id: p.id,
      payment_date: String(p.payment_date || '').slice(0, 10),
      reference: p.receipt_number || p.mpesa_reference || null,
      receipt_number: p.receipt_number || null,
      mpesa_reference: p.mpesa_reference || null,
      amount,
      payment_mode: p.payment_mode || null,
      payment_type: p.payment_type || 'rent',
      billing_period: p.billing_period || null,
      status: p.status || null,
      allocation_recorded: alloc.recorded,
      allocations: {
        rent: alloc.rent,
        arrears: alloc.arrears,
        garbage: alloc.garbage,
        penalty: alloc.penalty,
        maintenance: alloc.maintenance,
        other: alloc.other,
        agreement: alloc.agreement,
        water: alloc.water,
        deposit: alloc.deposit,
        advance: alloc.advance,
      },
      balance_before: balanceBefore,
      balance_after: balance,
    });
  }

  const refundRow = a.deposit_refund_row || null;
  const depositRefundable = refundRow
    ? Number(refundRow.refundable_amount || 0)
    : (exitInv ? Number(exitInv.deposit_refund || 0) : 0);
  const depositRefunded = refundRow
    ? Number(refundRow.amount_refunded || 0)
    : 0;
  const depositDeductions = exitInv ? Number(exitInv.deductions_total || 0) : 0;
  // FULL DEPOSIT RESTORATION: when the exit was cancelled and the tenancy
  // reinstated, every exit deduction is VOID — the figure stays as history
  // but is flagged so no surface can present it as a live reduction.
  const depositDeductionsVoided = !!(refundRow && refundRow.refund_status === 'cancelled_reinstated');

  return {
    tenancy: {
      id: a.id,
      tenant_code: a.tenant_code,
      tenant_name: a.tenant_name,
      phone_number: a.phone_number,
      national_id: a.national_id,
      property_name: a.property_name,
      unit: a.unit_label || a.tenant_code,
      move_in_date: a.move_in_date,
      move_out_date: a.move_out_date,
      rent_amount: rentAmount,
      deposit_paid: depositPaid,
      deposit_amount: Number(a.deposit_amount || snap.deposit_amount || 0),
      // Refundable water deposit is a first-class category since the water
      // deposit migration; older snapshots predate it and stay null ("—").
      water_deposit: snap && snap.water_deposit_amount != null
        ? Number(snap.water_deposit_amount) : null,
      status: 'Archived — tenancy closed',
      exit_date: a.move_out_date,
      exit_reason: a.exit_reason,
      archived_at: a.archived_at,
      archived_by: a.archived_by,
    },
    payments: paymentsOut,
    charges: chargesOut,
    summary: {
      total_rent_charged: Math.round(totals.rent_charged),
      total_rent_paid: Math.round(totals.rent_paid),
      total_water_charges: Math.round(waterCharged),
      total_water_paid: Math.round(waterPaid),
      total_garbage_charged: Math.round(totals.garbage_charged),
      total_garbage_paid: Math.round(totals.garbage_paid),
      total_penalties: Math.round(totals.penalties_charged),
      total_penalties_paid: Math.round(totals.penalties_paid),
      total_other_charged: Math.round(totals.other_charged),
      total_other_paid: Math.round(totals.other_paid),
      deposit_paid: depositPaid,
      deposit_deductions: depositDeductions,
      deposit_deductions_voided: depositDeductionsVoided,
      deposit_refundable: depositRefundable,
      deposit_refunded: depositRefunded,
      final_outstanding: exitInv ? Number(exitInv.outstanding_balance || 0) : Math.max(0, Math.round(balance)),
      exit_invoice_amount: exitInv ? Number(exitInv.final_settlement || 0) : null,
      total_payments: Math.round(totals.total_payments),
      balance_after_last_payment: Math.max(0, Math.round(balance)),
      advance_held: Math.round(advanceHeld),
    },
    exit_invoice: exitInv ? {
      id: exitInv.id,
      exit_number: exitInv.exit_number,
      status: exitInv.status,
      move_out_date: exitInv.move_out_date,
      rent_treatment: exitInv.rent_treatment,
      deductions_total: Number(exitInv.deductions_total || 0),
      outstanding_balance: Number(exitInv.outstanding_balance || 0),
      deposit_refund: Number(exitInv.deposit_refund || 0),
      final_settlement: Number(exitInv.final_settlement || 0),
      finalized_at: exitInv.finalized_at || null,
    } : null,
    deposit_refund: refundRow,
    note: 'Balances are reconstructed from this tenancy\u2019s own charge postings and each payment\u2019s recorded allocation — never from the tenant\u2019s current balance.',
  };
}

async function searchArchive(filters = {}) {
  let q = `SELECT id, tenant_code, property_name, house_paybill_number, unit_label, tenant_name, phone_number, national_id,
     move_in_date::text AS move_in_date, move_out_date::text AS move_out_date, deposit_amount, deposit_paid, deposit_refund,
     opening_balance, final_balance, exit_reason, exit_invoice_number, archived_at
     FROM tenancy_archive`;
  const conditions = [];
  const params = [];
  let index = 1;
  if (filters.q) {
    conditions.push(
      `(LOWER(tenant_name) LIKE $${index} OR LOWER(tenant_code) LIKE $${index} OR phone_number LIKE $${index} OR LOWER(COALESCE(national_id,'')) LIKE $${index})`
    );
    params.push(`%${String(filters.q).toLowerCase()}%`);
    index++;
  }
  if (filters.property_name) {
    conditions.push(`LOWER(property_name) = $${index}`);
    params.push(String(filters.property_name).toLowerCase());
    index++;
  }
  if (filters.house_id) {
    conditions.push(`house_paybill_number = $${index}`);
    params.push(String(filters.house_id));
    index++;
  }
  if (filters.unit_code) {
    conditions.push(`tenant_code = $${index}`);
    params.push(String(filters.unit_code));
    index++;
  }
  if (filters.from) {
    conditions.push(`move_in_date >= $${index}`);
    params.push(filters.from);
    index++;
  }
  if (filters.to) {
    conditions.push(`move_out_date <= $${index}`);
    params.push(filters.to);
    index++;
  }
  if (conditions.length > 0) {
    q += ' WHERE ' + conditions.join(' AND ');
  }
  const limit = Math.min(Number(filters.limit || 200), 500);
  q += ' ORDER BY archived_at DESC LIMIT ' + limit;
  const res = await query(q, params);
  return res.rows.map((r) => ({
    ...r,
    deposit_amount: Number(r.deposit_amount || 0),
    deposit_paid: Number(r.deposit_paid || 0),
    deposit_refund: Number(r.deposit_refund || 0),
    opening_balance: Number(r.opening_balance || 0),
    final_balance: Number(r.final_balance || 0),
  }));
}

async function deleteArchive(id) {
  // Completed tenancies are permanent: refuse when the tenancy has a
  // finalized exit invoice OR when any financial/document rows are bound to
  // it (deleting would orphan them and erase the accountability trail).
  const guarded = await query(
    `SELECT 1 FROM tenancy_archive a
      WHERE a.id = $1
        AND (
          a.exit_invoice_number IS NOT NULL
          OR EXISTS (SELECT 1 FROM exit_invoices e WHERE e.archive_id = a.id AND e.status = 'Finalized')
          OR EXISTS (SELECT 1 FROM payments p WHERE p.tenancy_id = a.id)
          OR EXISTS (SELECT 1 FROM penalties pe WHERE pe.tenancy_id = a.id)
          OR EXISTS (SELECT 1 FROM documents d WHERE d.tenancy_id = a.id)
        )
      LIMIT 1`,
    [id]
  );
  if (guarded.rows.length) {
    return {
      error: 'This tenancy is closed and preserved as a permanent historical record (it has a finalized exit invoice or bound financial records). Completed tenancies cannot be deleted.',
      code: 'TENANCY_CLOSED',
    };
  }
  const res = await query('DELETE FROM tenancy_archive WHERE id = $1', [id]);
  return res.rowCount > 0;
}

async function getOccupancyHistory(housePaybillNumber) {
  const archiveRes = await query(
    `SELECT id, tenant_code, tenant_name, phone_number, national_id,
       move_in_date::text AS move_in_date, move_out_date::text AS move_out_date,
       occupancy_status
     FROM tenancy_archive
     WHERE house_paybill_number = $1
     ORDER BY move_in_date ASC NULLS LAST, archived_at ASC`,
    [housePaybillNumber]
  );

  const currentRes = await query(
    `SELECT tenant_code, name, move_in_date::text AS move_in_date
     FROM tenants
     WHERE house_paybill_number = $1 AND status != 'Vacant' AND name != ''
     ORDER BY move_in_date ASC NULLS LAST`,
    [housePaybillNumber]
  );

  // Internal relocations are occupancy history too — the previous unit was
  // TRANSFERRED, never EXITED. No exit invoice or clearance is involved.
  const relocationRes = await query(
    `SELECT tenant_code, tenant_name, phone_number, national_id,
            previous_move_in_date::text AS move_in_date, effective_date::text AS move_out_date,
            relocation_ref, destination_tenant_code, previous_occupancy_status
       FROM tenant_relocations
      WHERE source_house_paybill = $1
      ORDER BY effective_date ASC, created_at ASC`,
    [housePaybillNumber]
  ).catch(() => ({ rows: [] }));

  const byUnit = new Map();
  const add = (unit, entry) => {
    const arr = byUnit.get(unit) || [];
    arr.push(entry);
    byUnit.set(unit, arr);
  };

  for (const a of archiveRes.rows) {
    add(a.tenant_code, { ...a, status: a.occupancy_status || 'Vacated' });
  }
  for (const r of relocationRes.rows) {
    add(r.tenant_code, {
      ...r,
      status: 'Transferred',
      occupancy_status: r.previous_occupancy_status || 'TRANSFERRED',
    });
  }
  for (const c of currentRes.rows) {
    add(c.tenant_code, { ...c, move_out_date: null, status: 'Current' });
  }

  const units = [];
  for (const [unit, entries] of byUnit.entries()) {
    entries.sort((x, y) => String(x.move_in_date || '').localeCompare(String(y.move_in_date || '')));
    units.push({ unit_code: unit, occupants: entries });
  }
  units.sort((a, b) => String(a.unit_code).localeCompare(String(b.unit_code)));
  return units;
}

async function vacateTenancy(tenantCode, options = {}) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;

  // Never create a blank archive: a tenancy with no identity AND no financial
  // history has nothing to preserve — refuse instead of writing an empty
  // record that would pollute the archive.
  const hasIdentity = String(tenant.name || '').trim() !== '';
  if (!hasIdentity) {
    try {
      const hist = await query(
        `SELECT (
           (SELECT COUNT(*) FROM payments WHERE tenant_code = $1) +
           (SELECT COUNT(*) FROM penalties WHERE tenant_code = $1) +
           (SELECT COUNT(*) FROM water_invoices WHERE tenant_code = $1) +
           (SELECT COUNT(*) FROM exit_invoices WHERE tenant_code = $1) +
           (SELECT COUNT(*) FROM deposit_refunds WHERE tenant_code = $1) +
           (SELECT COUNT(*) FROM tenancy_archive WHERE tenant_code = $1)
         )::int AS n`,
        [tenantCode]
      );
      if (!Number(hist.rows[0].n)) {
        return {
          error: 'Nothing to archive: this unit has no tenant identity and no financial history — refusing to create a blank archive record.',
          code: 'NOTHING_TO_ARCHIVE',
        };
      }
    } catch (_) { /* fall through — archive with whatever exists */ }
  }

  // Validate the linked settlement BEFORE writing an archive row. Management
  // alone finalizes exits; vacating only binds an already-finalized invoice.
  let boundInvoice = null;
  if (options.exit_invoice_id) {
    const bound = await query(
      `SELECT id, status, tenancy_id FROM exit_invoices WHERE id = $1`,
      [options.exit_invoice_id]
    );
    boundInvoice = bound.rows[0] || null;
    if (!boundInvoice) {
      return { error: 'The linked exit invoice no longer exists', code: 'EXIT_INVOICE_NOT_FOUND' };
    }
    if (boundInvoice.status !== 'Finalized') {
      return { error: 'Finalize the exit invoice through the management action before marking the unit vacant.', code: 'EXIT_INVOICE_NOT_FINALIZED' };
    }
    if (boundInvoice.tenant_id && tenant.tenant_id && boundInvoice.tenant_id !== tenant.tenant_id) {
      return { error: 'This exit invoice belongs to a different tenant and cannot be linked to this vacancy.', code: 'TENANT_MISMATCH' };
    }
    if (boundInvoice.tenancy_id && tenant.active_tenancy_id && boundInvoice.tenancy_id !== tenant.active_tenancy_id) {
      return { error: 'This exit invoice belongs to a different tenancy and cannot be linked to this vacancy.', code: 'TENANCY_MISMATCH' };
    }
  }

  // Seal strays from EARLIER tenancies first (money dated before the previous
  // move-out that was recorded late) so the snapshot below contains only THIS
  // tenancy's rows.
  await sealStrayTenancyRows(tenantCode, { allowCreate: false });

  const archive = await archiveTenancy(tenantCode, options);
  if (!archive) return null;

  if (boundInvoice) {
    await query(
      `UPDATE exit_invoices
          SET archive_id = $1, updated_at = NOW()
        WHERE id = $2 AND archive_id IS NULL`,
      [archive.id, boundInvoice.id]
    );
    // The refund is part of the same finalized settlement and must be bound
    // to the SAME archived tenancy, never to a later occupant of this code.
    await query(
      `UPDATE deposit_refunds
          SET archive_id = $1, updated_at = NOW()
        WHERE exit_invoice_id = $2 AND archive_id IS NULL`,
      [archive.id, boundInvoice.id]
    );
  }

  // Close the account but DO NOT reset the unit's financial data — that reset
  // happens only when a new tenant occupies the unit. The archive holds the
  // permanent snapshot.
  const res = await query(
    `UPDATE tenants SET
       name = '', phone_number = '', national_id = '',
       status = 'Vacant', move_out_date = $2, exit_reason = $3,
       updated_at = NOW()
     WHERE tenant_code = $1
     RETURNING *, tenant_code AS id, house_paybill_number AS house_id, rent_due_date::text AS rent_due_date, move_in_date::text AS move_in_date, move_out_date::text AS move_out_date`,
    [tenantCode, options.move_out_date || null, options.reason || tenant.exit_reason || null]
  );
  const r = res.rows[0];
  if (!r) return null;

  // Vacancy reset: auto-close live payment arrangements for this unit.
  // Arrangement history stays under the old tenant_code for audit; a new
  // tenant (new code) always starts with none.
  try { await closeArrangementsForVacancy(tenantCode, options.archived_by || 'system'); } catch (err) {
    console.error(`[Arrangements] Vacancy auto-close failed for ${tenantCode}:`, err.message);
  }

  await logAudit({
    actor: options.archived_by || 'system',
    action: 'tenancy_archived',
    entityType: 'tenant',
    entityId: tenantCode,
    details: { archive_id: archive.id, reason: options.reason || null },
  });

  return { tenant: { ...r, rent_amount: Number(r.rent_amount) }, archive };
}

async function resetTenancyFinancials(tenantCode) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  // ── Permanence: the previous tenancy's records are NEVER deleted here ──
  // vacateTenancy/archiveTenancy seals them to that tenancy's archive id;
  // sealStrayTenancyRows is the safety net for anything un-stamped (legacy
  // rows, late-recorded money). Live views only read tenancy_id IS NULL, so
  // the new tenancy starts with a clean, separate financial profile while
  // the previous tenant's full history remains permanently intact.
  await sealStrayTenancyRows(tenantCode, { allowCreate: true });
  // New tenancy owns this code from here on: void the previous tenancy's
  // open register rows so they can never surface as the new tenant's
  // invoices (payment processing, suggestions, history). Rows stay for audit.
  try { await voidTenantInvoices(tenantCode, 'system', 'New tenancy started'); } catch (_) {}
  await query(
    `UPDATE tenants SET
       tenant_id = $2, active_tenancy_id = $3,
       arrears = 0, deposit_amount = 0, deposit_paid = 0,
       garbage_fee_amount = 0, garbage_fee_paid = 0,
       water_charge_amount = 0, water_charge_paid = 0,
       rent_amount = 0, rent_paid_this_month = 0,
       credit_balance = 0, advance_rent_until = NULL, advance_rent_balance = 0,
       opening_advance_rent = 0, move_in_date = NULL, move_out_date = NULL,
       notice_to_vacate_date = NULL, exit_reason = NULL,
       name = '', phone_number = '', national_id = '',
       guardian_name = NULL, guardian_id = NULL, guardian_phone = NULL, guardian_relationship = NULL,
       standard_monthly_rent = NULL, first_billing_method = NULL, first_billing_charge = NULL,
       first_billing_reason = NULL, first_billing_days = NULL,
       status = 'Active', updated_at = NOW()
     WHERE tenant_code = $1`,
    [tenantCode, newSettlementId('TNT'), newSettlementId('TEN')]
  );
  return getTenant(tenantCode);
}

async function recordNoticeToVacate(tenantCode, date, reason = null) {
  const tenant = await updateTenant(tenantCode, {
    notice_to_vacate_date: date || null,
    exit_reason: reason != null ? reason : undefined,
  });
  if (!tenant) return null;
  await logAudit({
    actor: 'system',
    action: 'notice_to_vacate_recorded',
    entityType: 'tenant',
    entityId: tenantCode,
    details: { notice_to_vacate_date: date || null, reason },
  });
  return tenant;
}

// ============================================================
// DEPOSIT REFUNDS
// ============================================================

/**
 * The ORIGINAL deposit payment identity (transaction code, receipt number,
 * payment date, amount) — permanently linked to the TENANT, never to a unit.
 * The payment row keeps its original tenant_code / receipt / reference /
 * date / amount forever; after an exit cancellation, deposit restoration or
 * unit transfer only the ALLOCATION columns move. Lookup rule: rows currently
 * allocated to this tenant, plus plain rows recorded under their code.
 */
async function getDepositPaymentFor(tenantCode) {
  const res = await query(
    `SELECT *, payment_date::text AS payment_date_text FROM payments
      WHERE payment_type = 'deposit'
        AND (allocation_tenant_code = $1 OR (tenant_code = $1 AND allocation_tenant_code IS NULL))
      ORDER BY (tenant_code = $1) DESC, payment_date ASC, id ASC
      LIMIT 1`,
    [tenantCode]
  );
  return res.rows[0] || null;
}

async function listDepositRefunds({ status, tenant, house, search, sort, limit = 100, offset = 0 } = {}) {
  const conditions = [];
  const params = [];
  let idx = 1;
  // Finalized identity order: snapshot on the refund, then the archived
  // tenancy, then the live tenant ONLY when the tenancy identity still matches.
  // The last rule keeps legacy rows readable without letting a later occupant
  // of a reused unit code inherit them.
  const nameExpr = `COALESCE(NULLIF(dr.tenant_name, ''), NULLIF(ta.tenant_name, ''), CASE WHEN dr.tenancy_id IS NULL OR dr.tenancy_id = t.active_tenancy_id THEN t.name END)`;
  const phoneExpr = `COALESCE(NULLIF(dr.tenant_phone, ''), NULLIF(ta.phone_number, ''), CASE WHEN dr.tenancy_id IS NULL OR dr.tenancy_id = t.active_tenancy_id THEN t.phone_number END)`;
  if (status && status !== 'all') { conditions.push(`dr.refund_status = $${idx++}`); params.push(status); }
  if (tenant) { conditions.push(`(dr.tenant_code ILIKE $${idx} OR ${nameExpr} ILIKE $${idx})`); params.push(`%${tenant}%`); idx++; }
  if (house) { conditions.push(`ei.house_paybill_number = $${idx++}`); params.push(house); }
  if (search) { conditions.push(`(${nameExpr} ILIKE $${idx} OR dr.tenant_code ILIKE $${idx} OR ei.exit_number ILIKE $${idx} OR dr.transaction_reference ILIKE $${idx})`); params.push(`%${search}%`); idx++; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderMap = { 'due_asc': 'dr.refund_due_date ASC NULLS LAST', 'due_desc': 'dr.refund_due_date DESC NULLS LAST', 'exit_asc': 'dr.exit_date ASC NULLS LAST', 'exit_desc': 'dr.exit_date DESC NULLS LAST', 'amount_desc': 'dr.refundable_amount DESC', 'amount_asc': 'dr.refundable_amount ASC', 'tenant_asc': `${nameExpr} ASC NULLS LAST`, 'tenant_desc': `${nameExpr} DESC NULLS LAST`, 'status': `CASE dr.refund_status WHEN 'overdue' THEN 1 WHEN 'due_today' THEN 2 WHEN 'due_soon' THEN 3 WHEN 'pending' THEN 4 WHEN 'partially_refunded' THEN 5 WHEN 'refunded' THEN 6 WHEN 'no_refund_due' THEN 7 END`, 'newest': 'dr.created_at DESC', 'oldest': 'dr.created_at ASC' };
  const orderBy = orderMap[sort] || orderMap['status'];
  const sql = `SELECT dr.*, ${nameExpr} AS tenant_name, ${phoneExpr} AS tenant_phone, ei.exit_number, ei.house_paybill_number, ei.unit_label, ei.property_name FROM deposit_refunds dr LEFT JOIN tenancy_archive ta ON ta.id = dr.archive_id LEFT JOIN tenants t ON t.tenant_code = dr.tenant_code LEFT JOIN exit_invoices ei ON ei.id = dr.exit_invoice_id ${where} ORDER BY ${orderBy} LIMIT $${idx++} OFFSET $${idx++}`;
  params.push(limit, offset);
  const res = await query(sql, params);
  return res.rows;
}

async function getDepositRefund(id) {
  // ORIGINAL deposit payment identity (transaction code / receipt / date /
  // amount) — linked to the TENANT via the allocation columns so it follows
  // them across exit cancellations, restorations and unit transfers.
  const depWhere = `mp.payment_type = 'deposit' AND (
        mp.reinstatement_id IN (SELECT r.id FROM deposit_reinstatements r WHERE r.deposit_refund_id = dr.id)
        OR (mp.tenant_code = dr.tenant_code AND mp.allocation_tenant_code IS NULL)
      )`;
  const depOrder = `ORDER BY (mp.reinstatement_id IS NOT NULL) DESC, mp.payment_date ASC, mp.id ASC LIMIT 1`;
  const nameExpr = `COALESCE(NULLIF(dr.tenant_name, ''), NULLIF(ta.tenant_name, ''), CASE WHEN dr.tenancy_id IS NULL OR dr.tenancy_id = t.active_tenancy_id THEN t.name END)`;
  const phoneExpr = `COALESCE(NULLIF(dr.tenant_phone, ''), NULLIF(ta.phone_number, ''), CASE WHEN dr.tenancy_id IS NULL OR dr.tenancy_id = t.active_tenancy_id THEN t.phone_number END)`;
  const nationalIdExpr = `COALESCE(NULLIF(dr.tenant_national_id, ''), NULLIF(ta.national_id, ''), CASE WHEN dr.tenancy_id IS NULL OR dr.tenancy_id = t.active_tenancy_id THEN t.national_id END)`;
  const res = await query(`SELECT dr.*, ${nameExpr} AS tenant_name, ${phoneExpr} AS tenant_phone, ${nationalIdExpr} AS tenant_national_id, ei.exit_number, ei.house_paybill_number, ei.unit_label, ei.property_name, ei.deposit_amount AS ei_deposit_amount, ei.deposit_paid AS ei_deposit_paid, ei.deductions_total AS ei_deductions_total, ei.deposit_refund AS ei_deposit_refund, ei.outstanding_balance AS ei_outstanding_balance, ei.final_settlement AS ei_final_settlement, ei.lines AS ei_lines, ei.move_out_date AS ei_move_out_date, ei.deposit_treatment, ei.deposit_applied_to_rent AS ei_dep_applied_rent, ei.deposit_applied_to_deductions AS ei_dep_applied_ded, ei.rent_treatment, ei.rent_charged_amount, ei.pro_rated_days, (SELECT mp.mpesa_reference FROM payments mp WHERE ${depWhere} ${depOrder}) AS deposit_payment_reference, (SELECT mp.receipt_number FROM payments mp WHERE ${depWhere} ${depOrder}) AS deposit_payment_receipt, (SELECT mp.payment_date::text FROM payments mp WHERE ${depWhere} ${depOrder}) AS deposit_payment_date, (SELECT mp.amount FROM payments mp WHERE ${depWhere} ${depOrder}) AS deposit_payment_amount FROM deposit_refunds dr LEFT JOIN tenancy_archive ta ON ta.id = dr.archive_id LEFT JOIN tenants t ON t.tenant_code = dr.tenant_code LEFT JOIN exit_invoices ei ON ei.id = dr.exit_invoice_id WHERE dr.id = $1`, [id]);
  return res.rows[0] || null;
}

async function getDepositRefundByExitInvoice(exitInvoiceId) {
  const res = await query(`SELECT * FROM deposit_refunds WHERE exit_invoice_id = $1`, [exitInvoiceId]);
  return res.rows[0] || null;
}

async function updateDepositRefund(id, patch) {
  const existing = await getDepositRefund(id);
  if (!existing) return null;
  // A cancelled/reinstated refund is permanently closed. A direct PUT must not
  // be able to revive it after its deposit has been restored to the tenancy.
  if (existing.refund_status === 'cancelled_reinstated') {
    return { error: 'This refund was cancelled and the deposit reinstated. It cannot be edited or revived.', code: 'REFUND_CANCELLED' };
  }
  // Refund ownership is immutable. Callers cannot move a settlement between
  // tenants/tenancies by editing it, even through the admin endpoint.
  if (patch.tenant_id && existing.tenant_id && String(patch.tenant_id) !== String(existing.tenant_id)) {
    return { error: 'This refund belongs to a different tenant.', code: 'TENANT_ID_MISMATCH' };
  }
  if (patch.tenancy_id && existing.tenancy_id && String(patch.tenancy_id) !== String(existing.tenancy_id)) {
    return { error: 'This refund belongs to a different tenancy.', code: 'TENANCY_ID_MISMATCH' };
  }
  if (patch.archive_id != null && patch.archive_id !== existing.archive_id && existing.tenancy_id) {
    const a = (await query(`SELECT tenant_id, tenancy_id FROM tenancy_archive WHERE id = $1`, [patch.archive_id])).rows[0];
    if (!a || (a.tenancy_id && a.tenancy_id !== existing.tenancy_id)
      || (a.tenant_id && a.tenant_id !== existing.tenant_id)) {
      return { error: 'This refund cannot be bound to a different tenancy archive.', code: 'TENANCY_ID_MISMATCH' };
    }
  }
  // A paid/partially-paid state may only exist on the one live refund for this
  // tenancy. This closes the direct PUT path as well as recordDepositRefund.
  const marksPaid = ['refunded', 'partially_refunded'].includes(patch.refund_status)
    || (patch.amount_refunded != null && Number(patch.amount_refunded) > 0);
  if (marksPaid && existing.tenancy_id) {
    const duplicate = await query(
      `SELECT 1 FROM deposit_refunds
        WHERE tenancy_id = $1 AND id <> $2 AND cancelled_at IS NULL
          AND (amount_refunded > 0 OR refund_status IN ('refunded', 'partially_refunded'))
        LIMIT 1`,
      [existing.tenancy_id, id]
    );
    if (duplicate.rowCount) {
      return { error: 'A refund has already been recorded for this tenancy. Use the existing refund record.', code: 'DUPLICATE_REFUND' };
    }
  }
  const fields = []; const vals = []; let idx = 1;
  const allowed = ['refund_status', 'amount_refunded', 'remaining_amount', 'refund_date', 'refund_time', 'payment_method', 'transaction_reference', 'remarks', 'refunded_by', 'archive_id'];
  for (const k of allowed) { if (patch[k] !== undefined) { fields.push(`${k} = $${idx++}`); vals.push(patch[k]); } }
  if (fields.length === 0) return existing;
  fields.push(`updated_at = NOW()`); vals.push(id);
  await query(`UPDATE deposit_refunds SET ${fields.join(', ')} WHERE id = $${idx}`, vals);
  return getDepositRefund(id);
}

async function recordDepositRefund(id, { amount, paymentMethod, transactionReference, refundDate, refundTime, remarks, actor }) {
  const existing = await getDepositRefund(id);
  if (!existing) return { error: 'Deposit refund record not found' };
  if (existing.refund_status === 'cancelled_reinstated') {
    return { error: 'This refund was cancelled and the deposit reinstated. It cannot receive refund payments.', code: 'REFUND_CANCELLED' };
  }
  // One tenancy may have only one live refund settlement. Partial refunds are
  // recorded on that same row; a second row for the tenancy is a duplicate.
  if (existing.tenancy_id) {
    const duplicate = await query(
      `SELECT 1 FROM deposit_refunds
        WHERE tenancy_id = $1 AND id <> $2 AND cancelled_at IS NULL
          AND (amount_refunded > 0 OR refund_status IN ('refunded', 'partially_refunded'))
        LIMIT 1`,
      [existing.tenancy_id, id]
    );
    if (duplicate.rowCount) {
      return { error: 'A refund has already been recorded for this tenancy. Use the existing refund record.', code: 'DUPLICATE_REFUND' };
    }
  }
  const increment = Math.round(Number(amount || 0) * 100) / 100;
  if (!(increment > 0)) return { error: 'Refund amount must be greater than zero.', code: 'INVALID_AMOUNT' };
  // Duplicate refund prevention: the same transaction reference can never be
  // recorded twice on the same refund record.
  const ref = transactionReference != null ? String(transactionReference).trim() : '';
  if (ref && existing.transaction_reference && String(existing.transaction_reference).trim() === ref) {
    return { error: `Duplicate refund refused: transaction reference "${ref}" is already recorded on this refund.`, code: 'DUPLICATE_REFUND' };
  }
  const refundable = Number(existing.refundable_amount || 0);
  const previouslyRefunded = Number(existing.amount_refunded || 0);
  // Availability accounts for UTILIZED amounts too — a utilized refund can
  // never be paid out again (no double disbursement of the same balance).
  const utilized = Number(existing.amount_utilized || 0);
  const newTotal = previouslyRefunded + increment;
  if (newTotal + utilized > refundable) {
    return {
      error: `Refund amount exceeds outstanding balance. Outstanding: ${Math.max(0, refundable - previouslyRefunded - utilized)}`,
      code: 'ABOVE_AVAILABLE_REFUND',
    };
  }
  const remaining = Math.max(0, r2(refundable - newTotal - utilized));
  const status = remaining <= 0 ? 'refunded' : 'partially_refunded';
  const updated = await updateDepositRefund(id, { refund_status: status, amount_refunded: newTotal, remaining_amount: remaining, payment_method: paymentMethod || null, transaction_reference: transactionReference || null, refund_date: refundDate || new Date().toISOString().slice(0, 10), refund_time: refundTime || new Date().toISOString().slice(11, 19), remarks: remarks || null, refunded_by: actor || null });

  // Double-entry: refund paid = deposit liability DOWN, cash DOWN — never an
  // operating expense (proposal §9/§27). Idempotent per cumulative total.
  try {
    if (increment > 0 && updated && !updated.error) {
      const rd = String(refundDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
      await require('../services/journal').postJournal({
        entry_date: rd,
        period: rd.slice(0, 7),
        memo: `Deposit refund paid${transactionReference ? ` (${transactionReference})` : ''} — ${existing.tenant_code}`,
        source_type: 'deposit_refund_paid',
        source_id: `${id}:${newTotal}`,
        lines: [
          { account_code: '2000', debit: increment, memo: 'Deposit liability settled' },
          { account_code: require('../services/journal').CASH_BY_METHOD(paymentMethod), credit: increment, memo: 'Refund paid to tenant' },
        ],
        actor,
      });
    }
  } catch (jErr) {
    console.error('[Journal] deposit refund posting failed:', jErr.message);
  }
  return updated;
}

async function getDepositRefundSummary() {
  const res = await query(`SELECT refund_status, COUNT(*)::int AS count, COALESCE(SUM(refundable_amount), 0)::numeric AS total_amount, COALESCE(SUM(amount_refunded), 0)::numeric AS total_refunded, COALESCE(SUM(amount_utilized), 0)::numeric AS total_utilized FROM deposit_refunds GROUP BY refund_status`);
  const summary = { pending: 0, due_soon: 0, due_today: 0, overdue: 0, refunded: 0, partially_refunded: 0, no_refund_due: 0, pending_amount: 0, due_soon_amount: 0, due_today_amount: 0, overdue_amount: 0, refunded_amount: 0, outstanding_amount: 0 };
  for (const r of res.rows) {
    const s = r.refund_status; summary[s] = r.count;
    if (s === 'pending') summary.pending_amount = Number(r.total_amount);
    if (s === 'due_soon') summary.due_soon_amount = Number(r.total_amount);
    if (s === 'due_today') summary.due_today_amount = Number(r.total_amount);
    if (s === 'overdue') summary.overdue_amount = Number(r.total_amount);
    if (s === 'refunded') summary.refunded_amount = Number(r.total_refunded);
    if (['pending', 'due_soon', 'due_today', 'overdue', 'partially_refunded'].includes(s)) summary.outstanding_amount += Number(r.total_amount) - Number(r.total_refunded) - Number(r.total_utilized);
  }
  return summary;
}

async function createDepositRefund(data) {
  const num = (value, fallback) => (value != null ? Number(value) : Number(fallback || 0));
  // The linked FINALIZED exit invoice is the only trusted source of tenant and
  // tenancy ownership. Callers cannot attach a refund to a different tenant.
  const invoice = await getExitInvoice(data.exit_invoice_id);
  if (!invoice) return null;
  if (invoice.status !== 'Finalized') {
    return { error: 'Deposit refunds can only be raised from a finalized exit invoice', code: 'EXIT_NOT_FINALIZED' };
  }
  const existingForInvoice = await getDepositRefundByExitInvoice(invoice.id);
  if (existingForInvoice) return { ...existingForInvoice, _alreadyExists: true };
  if (invoice.tenancy_id) {
    const duplicate = await query(
      `SELECT 1 FROM deposit_refunds
        WHERE tenancy_id = $1 AND cancelled_at IS NULL AND exit_invoice_id <> $2 LIMIT 1`,
      [invoice.tenancy_id, invoice.id]
    );
    if (duplicate.rowCount) {
      return { error: 'A live deposit refund already exists for this tenancy', code: 'DUPLICATE_REFUND' };
    }
  }
  const res = await query(`INSERT INTO deposit_refunds (tenant_code, tenant_id, tenancy_id, exit_invoice_id, archive_id, deposit_amount, deposit_paid, deductions_total, deposit_applied_to_rent, deposit_applied_to_deductions, refundable_amount, remaining_amount, exit_date, refund_due_date, refund_status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT (exit_invoice_id) DO UPDATE SET tenant_id = COALESCE(deposit_refunds.tenant_id, EXCLUDED.tenant_id), tenancy_id = COALESCE(deposit_refunds.tenancy_id, EXCLUDED.tenancy_id), refundable_amount = EXCLUDED.refundable_amount, remaining_amount = EXCLUDED.remaining_amount, updated_at = NOW() RETURNING *`,
    [invoice.tenant_code, invoice.tenant_id || null, invoice.tenancy_id || null,
      invoice.id, data.archive_id || invoice.archive_id || null,
      num(data.deposit_amount, invoice.deposit_amount),
      num(data.deposit_paid, invoice.deposit_paid),
      num(data.deductions_total, invoice.deductions_total),
      num(data.deposit_applied_to_rent, 0), num(data.deposit_applied_to_deductions, 0),
      num(data.refundable_amount, invoice.deposit_refund),
      num(data.remaining_amount, num(data.refundable_amount, invoice.deposit_refund)),
      data.exit_date || invoice.move_out_date || null, data.refund_due_date || null,
      data.refund_status || 'pending', data.created_by || null]);
  return res.rows[0];
}

// ============================================================
// DEPOSIT REFUND UTILIZATION (on another unit)
// ============================================================
// An authorized, management-approved ALLOCATION of a finalized deposit
// refund's available balance to charges on ANY unit in the system. It
// follows the EXISTING payment allocation rules (approvePayment chain:
// agreement -> arrears -> penalties -> maintenance -> garbage -> other ->
// water -> current-month rent -> deposit) but is NEVER recorded as a cash,
// M-Pesa or bank payment: it carries its own unique internal reference
// (GEHPM-DRU) and preserves the original deposit reference / payment date
// separately. Ordinary payments, exit processing, refund calculations and
// reconciliation workflows are untouched.

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function refundAvailableAmount(refund) {
  return Math.max(0, r2(
    Number(refund.refundable_amount || 0) - Number(refund.amount_refunded || 0) - Number(refund.amount_utilized || 0)
  ));
}

// pg DATE columns arrive as local Date objects — normalise to YYYY-MM-DD.
function localDate(d) {
  return (d instanceof Date && !isNaN(d))
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    : (d ? String(d).slice(0, 10) : null);
}

// Ordered outstanding charges of a destination tenant — the same chain the
// payment allocation uses. Used for the charge display AND the no-advance
// validation (allocation can never exceed actual outstanding charges).
async function utilizationChargeChain(tenant, run) {
  const rentAmount = Number(tenant.rent_amount || 0);
  const rentPaidThisMonth = Number(tenant.rent_paid_this_month || 0);
  const remainingRentForMonth = Math.max(0, rentAmount - rentPaidThisMonth);
  const garbageShortfall = Math.max(0, Number(tenant.garbage_fee_amount || 0) - Number(tenant.garbage_fee_paid || 0));
  const waterShortfall = Math.max(0, Number(tenant.water_charge_amount || 0) - Number(tenant.water_charge_paid || 0));
  const agreementOutstanding = Math.max(0, Number(tenant.agreement_outstanding || 0));
  const depositShortfall = Math.max(0, Number(tenant.deposit_amount || 0) - Number(tenant.deposit_paid || 0));

  const penalties = await listPendingPenalties(tenant.tenant_code, 'penalty', run);
  const maintenance = await listPendingPenalties(tenant.tenant_code, 'maintenance', run);
  const others = await listPendingPenalties(tenant.tenant_code, 'other', run);
  const waterRows = await listOutstandingWaterInvoices(tenant.tenant_code, run);
  const meteredWater = waterRows.reduce((s, w) => s + Number(w.payable || w.total_amount || 0), 0);

  return {
    agreement: agreementOutstanding,
    arrears: Math.max(0, Number(tenant.arrears || 0)),
    penalties, maintenance, others,
    garbage: garbageShortfall,
    waterFlat: waterShortfall,
    waterRows, meteredWater,
    rentDue: remainingRentForMonth,
    depositShortfall,
    total: r2(agreementOutstanding + Math.max(0, Number(tenant.arrears || 0))
      + penalties.reduce((s, p) => s + Number(p.amount || 0), 0)
      + maintenance.reduce((s, p) => s + Number(p.amount || 0), 0)
      + others.reduce((s, p) => s + Number(p.amount || 0), 0)
      + garbageShortfall + waterShortfall + meteredWater
      + remainingRentForMonth + depositShortfall),
  };
}

// The allocation itself — EXACTLY the existing payment chain. apply=false
// previews (no writes), apply=true settles (tenant columns + invoice rows).
async function utilizationAllocation(tenant, amount, run, { apply = false } = {}) {
  const chain = await utilizationChargeChain(tenant, run);
  let remaining = r2(amount);
  const rows = [];
  const take = (charge, amountSettled) => {
    if (amountSettled > 0) {
      rows.push({
        charge_type: charge.charge_type,
        charge_id: charge.charge_id ?? null,
        reference: charge.reference ?? null,
        description: charge.description,
        charge_before: r2(charge.charge_before),
        amount: r2(amountSettled),
      });
      remaining = r2(remaining - amountSettled);
    }
  };
  const settlePenalties = async (list, chargeType, label) => {
    for (const p of list) {
      if (remaining <= 0) break;
      const owed = Number(p.amount || 0);
      const settle = Math.min(owed, remaining);
      if (settle <= 0) continue;
      if (apply && settle >= owed) {
        await runOrQuery(run,
          `UPDATE penalties SET status = 'Paid', paid_date = CURRENT_DATE, updated_at = NOW() WHERE id = $1`,
          [p.id]);
        if (chargeType === 'maintenance_charge') {
          await runOrQuery(run,
            `UPDATE maintenance_charges SET recovery_status = 'Paid', amount_recovered = total_cost, updated_at = NOW()
              WHERE penalty_id = $1 AND recovery_status != 'Paid'`,
            [p.id]).catch(() => {});
        }
      }
      take({ charge_type: chargeType, charge_id: p.id, reference: p.invoice_number || null, description: p.description || label, charge_before: owed }, settle);
    }
  };

  // 0) Tenancy agreement fee
  if (chain.agreement > 0 && remaining > 0) {
    take({ charge_type: 'agreement', description: 'Tenancy agreement fee', charge_before: chain.agreement }, Math.min(chain.agreement, remaining));
  }
  // 1) Opening balances / arrears
  if (chain.arrears > 0 && remaining > 0) take({ charge_type: 'arrears', description: 'Opening arrears / balance brought forward', charge_before: chain.arrears }, Math.min(chain.arrears, remaining));
  // 2) Penalties (oldest first)  3) Maintenance invoices  5) Other charges
  await settlePenalties(chain.penalties, 'penalty', 'Penalty');
  await settlePenalties(chain.maintenance, 'maintenance_charge', 'Maintenance charge');
  // 4) Garbage fee
  if (chain.garbage > 0 && remaining > 0) take({ charge_type: 'garbage', description: 'Garbage collection fee', charge_before: chain.garbage }, Math.min(chain.garbage, remaining));
  await settlePenalties(chain.others, 'other_charge', 'Other charge');
  // 6) Water (flat first, then metered invoices oldest first)
  if (remaining > 0 && (chain.waterFlat > 0 || chain.meteredWater > 0)) {
    const waterBudget = Math.min(r2(chain.waterFlat + chain.meteredWater), remaining);
    const flatSettled = Math.min(chain.waterFlat, waterBudget);
    if (flatSettled > 0) take({ charge_type: 'water', description: 'Water charge (flat)', charge_before: chain.waterFlat }, flatSettled);
    let invSettled = r2(waterBudget - flatSettled);
    for (const w of chain.waterRows) {
      if (invSettled <= 0) break;
      const owed = Number(w.payable || w.total_amount || 0);
      const settle = Math.min(owed, invSettled);
      if (settle <= 0) continue;
      if (apply && settle >= owed) {
        await runOrQuery(run, `UPDATE water_invoices SET status = 'Paid', updated_at = NOW() WHERE id = $1`, [w.id]);
      }
      take({ charge_type: 'water_invoice', charge_id: w.id, reference: w.wtr_number || null, description: `Water invoice ${w.wtr_number || ''} (${String(w.billing_month || '').slice(0, 7)})`.trim(), charge_before: owed }, settle);
      invSettled = r2(invSettled - settle);
    }
  }
  // 7) Current month rent
  if (chain.rentDue > 0 && remaining > 0) take({ charge_type: 'rent', description: `Current billing cycle rent (${new Date().toISOString().slice(0, 7)})`, charge_before: chain.rentDue }, Math.min(chain.rentDue, remaining));
  // 8) Deposit shortfall (applicable charge, last before end — utilization
  //    can never create an artificial advance)
  if (chain.depositShortfall > 0 && remaining > 0) take({ charge_type: 'deposit', description: 'Deposit shortfall', charge_before: chain.depositShortfall }, Math.min(chain.depositShortfall, remaining));

  // Apply the aggregate column updates exactly like the payment path
  if (apply && rows.length) {
    const sum = (t) => r2(rows.filter((x) => x.charge_type === t).reduce((s, x) => s + x.amount, 0));
    const arrearsSettled = sum('arrears');
    const garbageSettled = sum('garbage');
    const waterSettled = sum('water');
    const rentSettled = sum('rent');
    const depositSettled = sum('deposit');
    const agreementSettled = sum('agreement');
    await runOrQuery(run,
      `UPDATE tenants SET
          arrears = GREATEST(0, COALESCE(arrears, 0) - $2),
          garbage_fee_paid = LEAST(COALESCE(garbage_fee_amount, 0), COALESCE(garbage_fee_paid, 0) + $3),
          water_charge_paid = LEAST(COALESCE(water_charge_amount, 0), COALESCE(water_charge_paid, 0) + $4),
          rent_paid_this_month = COALESCE(rent_paid_this_month, 0) + $5,
          deposit_paid = LEAST(COALESCE(deposit_amount, 0), COALESCE(deposit_paid, 0) + $6),
          agreement_outstanding = GREATEST(0, COALESCE(agreement_outstanding, 0) - $7),
          agreement_paid = COALESCE(agreement_paid, 0) + $7,
          updated_at = NOW()
        WHERE tenant_code = $1`,
      [tenant.tenant_code, arrearsSettled, garbageSettled, waterSettled, rentSettled, depositSettled, agreementSettled]);
  }

  return {
    allocation: rows,
    amount_applied: r2(Number(amount) - remaining),
    unallocated: remaining,
    outstanding_total: chain.total,
  };
}

// Pre-approval quote (requirement 5): original refundable, amount utilized,
// allocation per charge, destination unit, remaining destination balance,
// remaining refundable balance — with all safety validations.
async function previewDepositRefundUtilization(refundId, destinations = [], options = {}) {
  const refund = await getDepositRefund(refundId);
  if (!refund) return { error: 'Deposit refund record not found', code: 'NOT_FOUND' };
  if (refund.refund_status === 'cancelled_reinstated') {
    return { error: 'This refund was cancelled and the deposit reinstated — there is no refund balance to utilize.', code: 'REFUND_CANCELLED' };
  }
  const available = refundAvailableAmount(refund);
  const list = Array.isArray(destinations) ? destinations : [];
  if (!list.length) return { error: 'At least one destination unit is required', code: 'VALIDATION' };

  let totalRequested = 0;
  for (const d of list) totalRequested = r2(totalRequested + Number(d.amount || 0));
  if (totalRequested > available) {
    return {
      error: `Total utilization (KES ${totalRequested}) exceeds the available refund (KES ${available}).`,
      code: 'ABOVE_AVAILABLE_REFUND',
    };
  }
  const out = [];
  for (const d of list) {
    const amount = r2(Number(d.amount || 0));
    if (!(amount > 0)) return { error: `Utilized amount for ${d.tenant_code || 'a destination'} must be greater than zero`, code: 'VALIDATION' };
    const tenant = await getTenant(String(d.tenant_code || ''));
    if (!tenant) return { error: `Destination tenant ${d.tenant_code} not found`, code: 'DESTINATION_NOT_FOUND' };
    if (options.activeOnly) {
      const status = String(tenant.status || '').toLowerCase();
      if (!['active', 'paid', 'partially paid', 'overdue'].includes(status)) {
        return {
          error: `${tenant.tenant_code} is not an ACTIVE tenancy (status: ${tenant.status || 'unknown'}). Deposits may only be utilised against active tenancies.`,
          code: 'DESTINATION_NOT_ACTIVE',
        };
      }
    }
    const sim = await utilizationAllocation(tenant, amount, null, { apply: false });
    if (amount > sim.outstanding_total) {
      return {
        error: `Allocation of KES ${amount} to ${tenant.tenant_code} exceeds its actual outstanding charges (KES ${sim.outstanding_total}). No artificial advances are created.`,
        code: 'ABOVE_OUTSTANDING',
      };
    }
    const chain = await utilizationChargeChain(tenant, null);
    out.push({
      tenant_code: tenant.tenant_code,
      tenant_name: tenant.name,
      house_paybill: tenant.house_id || null,
      property_name: tenant.property_name || null,
      unit: tenant.unit_label || tenant.tenant_code,
      account_balance: r2(Number(tenant.credit_balance || 0)),
      amount_utilized: amount,
      charges: {
        arrears: chain.arrears,
        rent_due: chain.rentDue,
        garbage: chain.garbage,
        water: r2(chain.waterFlat + chain.meteredWater),
        penalties: chain.penalties.reduce((s, p) => s + Number(p.amount || 0), 0),
        maintenance: chain.maintenance.reduce((s, p) => s + Number(p.amount || 0), 0),
        other: chain.others.reduce((s, p) => s + Number(p.amount || 0), 0),
        agreement: chain.agreement,
        deposit_shortfall: chain.depositShortfall,
        total: chain.total,
      },
      allocation: sim.allocation,
      previous_outstanding: chain.total,
      remaining_destination_balance: r2(sim.outstanding_total - amount),
    });
  }
  return {
    refund: {
      id: refund.id,
      tenant_code: refund.tenant_code,
      tenant_name: refund.tenant_name,
      exit_number: refund.exit_number,
      source_unit: refund.unit_label || refund.tenant_code,
      refundable_amount: r2(refund.refundable_amount),
      amount_refunded: r2(refund.amount_refunded),
      amount_utilized: r2(refund.amount_utilized),
      available,
    },
    destinations: out,
    total_utilized: totalRequested,
    remaining_refundable_balance: r2(available - totalRequested),
  };
}

// Apply (approve) the utilization. One record per destination unit; the
// original deposit reference/payment date are preserved separately from the
// new internal reference/utilization date. NO payment row is ever created.
async function applyDepositRefundUtilization(refundId, {
  destinations,
  owner_authorization,
  management_authorization,
  approved_by,
  notes,
  utilization_date,
  settlement_mode = 'deposit_refund_utilization',
  idempotency_key = null,
} = {}, actor = null) {
  const refund = await getDepositRefund(refundId);
  if (!refund) return { error: 'Deposit refund record not found', code: 'NOT_FOUND' };
  if (refund.refund_status === 'cancelled_reinstated') {
    return { error: 'This refund was cancelled and the deposit reinstated — there is no refund balance to utilize.', code: 'REFUND_CANCELLED' };
  }
  const isSecurityDepositUtilization = settlement_mode === 'security_deposit_utilization';
  const authorization = (isSecurityDepositUtilization ? management_authorization : owner_authorization) || owner_authorization;
  if (!authorization || !String(authorization).trim()) {
    return isSecurityDepositUtilization
      ? { error: 'Management authorization is required', code: 'OWNER_AUTHORIZATION_REQUIRED' }
      : { error: 'Authorization from the original refund owner is required', code: 'OWNER_AUTHORIZATION_REQUIRED' };
  }
  const approver = approved_by || actor || null;
  if (!approver) return { error: 'Management approval (approved_by) is required', code: 'APPROVAL_REQUIRED' };

  const effectiveIdempotencyKey = idempotency_key || (isSecurityDepositUtilization
    ? `sdu:${refundId}:${JSON.stringify(destinations || [])}:${utilization_date || ''}:${approver || ''}`
    : null);
  if (effectiveIdempotencyKey) {
    const dup = await query(
      `SELECT id, utilization_ref FROM deposit_refund_utilizations WHERE idempotency_key = $1 LIMIT 1`,
      [String(effectiveIdempotencyKey)]
    );
    if (dup.rows[0]) {
      return {
        error: `Duplicate utilization request — already recorded as ${dup.rows[0].utilization_ref}.`,
        code: 'DUPLICATE_UTILIZATION',
      };
    }
  }

  const quote = await previewDepositRefundUtilization(refundId, destinations, { activeOnly: isSecurityDepositUtilization });
  if (quote.error) return quote;

  const availableAfter = r2(Number(quote.refund.available || 0) - Number(quote.total_utilized || 0));
  const settlementStatus = availableAfter <= 0 ? 'CLOSED – FULLY SETTLED' : 'PARTIALLY SETTLED';

  // Preserved original deposit identity (M-Pesa/bank reference + date) —
  // stored separately from the internal utilization reference/date.
  const depPay = await getDepositPaymentFor(refund.tenant_code).catch(() => null);
  const utilDate = (utilization_date || new Date().toISOString().slice(0, 10)).slice(0, 10);

  const created = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = (sql, p) => client.query(sql, p);

    let batchRef = null;
    for (const d of quote.destinations) {
      const tenant = await getTenant(d.tenant_code, run);
      const sim = await utilizationAllocation(tenant, d.amount_utilized, run, { apply: true });
      const ref = await nextCounterNumber('invoice_counters', 'GEHPM-DRU');
      if (!batchRef) batchRef = ref;
      const ins = await run(
        `INSERT INTO deposit_refund_utilizations
          (utilization_ref, batch_ref, deposit_refund_id, exit_invoice_id, exit_number,
           original_tenant_code, original_tenant_id, original_tenancy_id, source_house_paybill, source_unit,
           destination_tenant_code, destination_tenant_id, destination_tenancy_id, destination_house_paybill, destination_unit,
           amount_utilized, allocation_breakdown, utilization_date,
           owner_authorization, approved_by, notes,
           original_deposit_reference, original_deposit_receipt, original_deposit_date,
           previous_outstanding, remaining_outstanding, settlement_mode, settlement_label, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
         RETURNING *`,
        [
          ref, batchRef, Number(refundId), refund.exit_invoice_id || null, refund.exit_number || null,
          refund.tenant_code, refund.tenant_id || null, refund.tenancy_id || null,
          refund.house_paybill_number || null, refund.unit_label || refund.tenant_code,
          d.tenant_code, tenant?.tenant_id || null, tenant?.active_tenancy_id || null,
          d.house_paybill || null, d.unit || null,
          d.amount_utilized, JSON.stringify(sim.allocation), utilDate,
          String(authorization).trim(), approver, notes || null,
          depPay ? depPay.mpesa_reference || null : null,
          depPay ? depPay.receipt_number || null : null,
          depPay && depPay.payment_date ? localDate(depPay.payment_date) : null,
          d.previous_outstanding ?? null, d.remaining_destination_balance ?? null,
          settlement_mode,
          isSecurityDepositUtilization ? 'SECURITY DEPOSIT UTILIZATION' : 'DEPOSIT REFUND UTILIZATION',
          effectiveIdempotencyKey ? String(effectiveIdempotencyKey) : null,
        ]
      );
      created.push(ins.rows[0]);

      await run(
        `INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
         VALUES ($1, 'deposit_refund_utilized', 'deposit_refund', $2, $3)`,
        [approver, String(refundId), JSON.stringify({
          utilization_ref: ref,
          original_refund_owner: refund.tenant_code,
          source_unit: refund.unit_label || refund.tenant_code,
          destination_unit: d.unit,
          receiving_tenant: d.tenant_code,
          exit_invoice_reference: refund.exit_number,
          amount_utilized: d.amount_utilized,
          allocation_breakdown: sim.allocation,
          utilization_date: utilDate,
          owner_authorization: String(authorization).trim(),
          management_authorization: isSecurityDepositUtilization ? String(authorization).trim() : null,
          approved_by: approver,
          settlement_mode: settlement_mode,
          settlement_label: isSecurityDepositUtilization ? 'REFUNDED – VIA DEPOSIT UTILIZATION' : 'DEPOSIT REFUND UTILIZATION',
          settlement_status: isSecurityDepositUtilization ? settlementStatus : null,
          previous_outstanding: d.previous_outstanding ?? null,
          remaining_outstanding: d.remaining_destination_balance ?? null,
          fully_settled: isSecurityDepositUtilization ? availableAfter <= 0 : null,
          original_deposit_reference: depPay ? depPay.mpesa_reference || null : null,
          original_deposit_date: depPay && depPay.payment_date ? localDate(depPay.payment_date) : null,
        })]);
    }

    // The available refund shrinks by exactly what was utilized — the
    // remaining balance stays available for utilization or refund.
    const totalUtilized = quote.total_utilized;
    const settlementRef = batchRef || (created[0] || {}).utilization_ref || null;
    const refundFields = [
      'amount_utilized = COALESCE(amount_utilized, 0) + $2',
      'remaining_amount = GREATEST(0, refundable_amount - COALESCE(amount_refunded, 0) - COALESCE(amount_utilized, 0) - $2)',
    ];
    const refundParams = [Number(refundId), totalUtilized];
    if (isSecurityDepositUtilization) {
      refundFields.push(
        'refund_status = $3',
        'utilization_settlement_status = $4',
        'utilization_settlement_ref = $5',
        'utilization_settlement_date = $6',
        "remarks = CONCAT_WS(E'\\n', COALESCE(remarks, ''), $7::text)"
      );
      refundParams.push(
        availableAfter <= 0 ? 'refunded' : 'partially_refunded',
        settlementStatus,
        settlementRef,
        utilDate,
        `REFUNDED – VIA DEPOSIT UTILIZATION | Ref: ${settlementRef} | Date: ${utilDate} | Amount: KES ${totalUtilized} | ${settlementStatus}${availableAfter > 0 ? ` — remaining obligation KES ${availableAfter}` : ''}`
      );
    }
    refundFields.push('updated_at = NOW()');
    await run(`UPDATE deposit_refunds SET ${refundFields.join(', ')} WHERE id = $1`, refundParams);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return {
    utilizations: created,
    refund: await getDepositRefund(refundId),
    available_after: refundAvailableAmount(await getDepositRefund(refundId)),
  };
}

async function getDepositRefundUtilization(id) {
  const res = await query(`SELECT * FROM deposit_refund_utilizations WHERE id = $1`, [Number(id)]);
  return res.rows[0] || null;
}

// Destination charge display (requirement 3): registered tenant + arrears,
// current billing charges and other approved charges of any unit.
async function getUtilizationChargeDisplay(tenantCode) {
  const tenant = await getTenant(String(tenantCode || ''));
  if (!tenant) return null;
  const chain = await utilizationChargeChain(tenant, null);
  return {
    tenant_code: tenant.tenant_code,
    tenant_name: tenant.name,
    house_paybill: tenant.house_id || null,
    property_name: tenant.property_name || null,
    unit: tenant.unit_label || tenant.tenant_code,
    account_balance: r2(Number(tenant.credit_balance || 0)),
    charges: {
      arrears: chain.arrears,
      rent_due: chain.rentDue,
      garbage: chain.garbage,
      water: r2(chain.waterFlat + chain.meteredWater),
      penalties: r2(chain.penalties.reduce((s, p) => s + Number(p.amount || 0), 0)),
      maintenance: r2(chain.maintenance.reduce((s, p) => s + Number(p.amount || 0), 0)),
      other: r2(chain.others.reduce((s, p) => s + Number(p.amount || 0), 0)),
      agreement: chain.agreement,
      deposit_shortfall: chain.depositShortfall,
      total: chain.total,
    },
  };
}

async function linkDepositRefundUtilizationReceipt(id, documentId, receiptNumber = null) {
  await query(
    `UPDATE deposit_refund_utilizations
        SET receipt_document_id = $2,
            receipt_number = COALESCE($3, receipt_number)
      WHERE id = $1`,
    [Number(id), Number(documentId), receiptNumber || null]
  );
}

async function listDepositRefundUtilizations({ refundId, tenantCode } = {}) {
  const conditions = [];
  const params = [];
  let idx = 1;
  if (refundId) { conditions.push(`deposit_refund_id = $${idx++}`); params.push(Number(refundId)); }
  if (tenantCode) {
    conditions.push(`(destination_tenant_code = $${idx} OR original_tenant_code = $${idx})`);
    params.push(String(tenantCode));
    idx++;
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(`SELECT * FROM deposit_refund_utilizations ${where} ORDER BY id DESC`, params);
  return res.rows;
}

// ============================================================
// MANAGEMENT EXPENSES REPORT
// ============================================================

async function getManagementExpensesReport({ month, date_from, date_to, property, category, status, source, employee, wo_number, invoice_number } = {}) {
  const conditions = [];
  const params = [];
  let idx = 1;

  if (month) {
    conditions.push(`date_reported >= $${idx} AND date_reported < $${idx + 1}`);
    params.push(`${month}-01`);
    const [y, m] = month.split('-').map(Number);
    const nextM = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    params.push(nextM);
    idx += 2;
  } else if (date_from || date_to) {
    if (date_from) { conditions.push(`date_reported >= $${idx++}`); params.push(date_from); }
    if (date_to) { conditions.push(`date_reported <= $${idx++}`); params.push(date_to); }
  }

  if (property) { conditions.push(`property_name ILIKE $${idx++}`); params.push(`%${property}%`); }
  if (status) { conditions.push(`status = $${idx++}`); params.push(status); }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const invRes = await query(`SELECT * FROM maintenance_invoices ${where} ORDER BY date_reported DESC, id DESC`, params);
  let expenses = invRes.rows;

  if (category) {
    expenses = expenses.filter(inv => {
      const item = Array.isArray(inv.items) && inv.items.length ? inv.items[0] : {};
      return (item.work_required || 'other') === category;
    });
  }

  if (source === 'Salary') expenses = [];

  let salary_records = [];
  if (month || (!date_from && !date_to)) {
    const salWhere = month ? `WHERE salary_month = $1` : (date_from || date_to ? `WHERE salary_month >= $1` : '');
    const salParams = month ? [month] : (date_from ? [date_from.slice(0, 7)] : []);
    if (salWhere && salParams.length) {
      const salRes = await query(`SELECT * FROM salary_records ${salWhere} ORDER BY salary_month DESC, employee_name ASC`, salParams);
      salary_records = salRes.rows;
    }
  }
  if (employee) salary_records = salary_records.filter(s => s.employee_name && s.employee_name.toLowerCase().includes(employee.toLowerCase()));

  const expensesMapped = expenses.map(inv => {
    const item = Array.isArray(inv.items) && inv.items.length ? inv.items[0] : {};
    const catKey = item.work_required || 'other';
    const notes = inv.notes || '';
    const isWoSource = notes.startsWith('WO Source: ');
    const amount = Number(inv.grand_total || 0);
    const paid = Number(inv.paid_total || 0);
    return {
      invoice_number: inv.mnt_number,
      date_reported: inv.date_reported,
      category: catKey,
      description: item.problem || notes || 'Management expense',
      property_name: inv.property_name,
      source: isWoSource ? 'Work Order' : 'Manual',
      amount,
      paid,
      outstanding: Math.max(0, amount - paid),
      status: inv.status || 'Pending',
    };
  });

  const salaryMapped = salary_records.map(s => ({
    employee: s.employee_name,
    description: `Salary - ${s.employee_name}`,
    amount: Number(s.expected_salary || 0),
    previous_balance: Number(s.previous_balance || 0),
    total_paid: Number(s.total_paid || 0),
    outstanding: Number(s.outstanding || 0),
    status: s.status || 'Pending',
    source: 'Salary',
    salary_month: s.salary_month,
  }));

  const allExpenses = [...expensesMapped, ...salaryMapped];

  const totalIncurred = allExpenses.reduce((s, e) => s + Number(e.amount || 0), 0);
  const totalPaid = expensesMapped.reduce((s, e) => s + Number(e.paid || 0), 0) + salaryMapped.reduce((s, e) => s + Number(e.total_paid || 0), 0);
  const totalOutstanding = expensesMapped.reduce((s, e) => s + Number(e.outstanding || 0), 0) + salaryMapped.reduce((s, e) => s + Number(e.outstanding || 0), 0);

  const byCategory = {};
  allExpenses.forEach(e => { byCategory[e.category] = (byCategory[e.category] || 0) + Number(e.amount || 0); });

  const bySource = {};
  allExpenses.forEach(e => { bySource[e.source || 'Manual'] = (bySource[e.source || 'Manual'] || 0) + Number(e.amount || 0); });

  const propertyExpenses = expensesMapped.filter(e => e.property_name).reduce((s, e) => s + Number(e.amount || 0), 0);
  const generalExpenses = totalIncurred - propertyExpenses;

  return {
    month: month || `${date_from || ''} to ${date_to || ''}`,
    summary: {
      total_incurred: totalIncurred,
      total_paid: totalPaid,
      total_outstanding: totalOutstanding,
      property_expenses: propertyExpenses,
      general_expenses: generalExpenses,
    },
    by_category: byCategory,
    by_source: bySource,
    expenses: expensesMapped,
    salary_records: salaryMapped,
  };
}

async function getPropertyExpenseReport(property, month, date_from, date_to) {
  const report = await getManagementExpensesReport({ month, date_from, date_to, property });
  return report;
}

// ============================================================
// ELIGIBLE MANAGEMENT EXPENSES (WO expenses not yet in an invoice)
// ============================================================

async function getEligibleManagementExpenses(house) {
  let q = `
    SELECT mc.*, wo.wo_number, wo.house_paybill_number, wo.house_name
    FROM maintenance_charges mc
    JOIN work_orders wo ON mc.work_order_id = wo.id
    WHERE mc.recovery_status = 'N/A'
      AND mc.management_expense_invoice_id IS NULL
  `;
  const params = [];
  if (house) {
    params.push(house);
    q += ` AND wo.house_paybill_number = $1`;
  }
  q += ` ORDER BY mc.created_at DESC`;
  const res = await query(q, params);
  return res.rows;
}

// ============================================================
// LINK WO EXPENSES TO MANAGEMENT INVOICE
// ============================================================

async function createManagementExpenseFromWO(woId, issueNos, invoiceId) {
  let q = `UPDATE maintenance_charges SET management_expense_invoice_id = $1, updated_at = NOW() WHERE work_order_id = $2`;
  const params = [invoiceId, woId];
  if (issueNos && issueNos.length) {
    q += ` AND issue_no = ANY($3)`;
    params.push(issueNos);
  }
  q += ` RETURNING *`;
  const res = await query(q, params);
  return res.rows;
}

async function unlinkManagementExpenseCharges(invoiceId) {
  await query(`UPDATE maintenance_charges SET management_expense_invoice_id = NULL, updated_at = NOW() WHERE management_expense_invoice_id = $1`, [invoiceId]);
}

// ============================================================
// MANAGEMENT EXPENSE PAYMENTS
// ============================================================

async function recordExpensePayment(invoiceId, { amount, payment_method, reference, notes, recorded_by }) {
  const res = await query(`INSERT INTO management_expense_payments (invoice_id, amount, payment_method, reference, notes, recorded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [invoiceId, amount, payment_method || null, reference || null, notes || null, recorded_by || null]);
  await recalcExpensePaidTotal(invoiceId);
  return res.rows[0];
}

async function getExpensePayments(invoiceId) {
  const res = await query(`SELECT * FROM management_expense_payments WHERE invoice_id = $1 ORDER BY payment_date ASC, id ASC`, [invoiceId]);
  return res.rows;
}

async function deleteExpensePayment(id) {
  const row = await query(`SELECT invoice_id FROM management_expense_payments WHERE id = $1`, [id]);
  const invoiceId = row.rows[0]?.invoice_id;
  await query(`DELETE FROM management_expense_payments WHERE id = $1`, [id]);
  if (invoiceId) await recalcExpensePaidTotal(invoiceId);
}

async function recalcExpensePaidTotal(invoiceId) {
  const sumRes = await query(`SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM management_expense_payments WHERE invoice_id = $1`, [invoiceId]);
  const paidTotal = Number(sumRes.rows[0]?.total || 0);
  const invRes = await query(`SELECT grand_total FROM maintenance_invoices WHERE id = $1`, [invoiceId]);
  const grandTotal = Number(invRes.rows[0]?.grand_total || 0);
  const newStatus = paidTotal <= 0 ? 'Pending' : paidTotal >= grandTotal ? 'Paid' : 'Partially Paid';
  await query(
    `UPDATE maintenance_invoices SET paid_total = $2, status = $3, updated_at = NOW() WHERE id = $1`,
    [invoiceId, paidTotal, newStatus]
  );
}

// ============================================================
// SALARY RECORDS
// ============================================================

async function listSalaryRecords({ employee_name, salary_month } = {}) {
  const conditions = []; const params = []; let idx = 1;
  if (employee_name) { conditions.push(`employee_name ILIKE $${idx++}`); params.push(`%${employee_name}%`); }
  if (salary_month) { conditions.push(`salary_month = $${idx++}`); params.push(salary_month); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(`SELECT * FROM salary_records ${where} ORDER BY salary_month DESC, employee_name ASC`, params);
  return res.rows;
}

async function getSalaryRecord(id) {
  const res = await query(`SELECT * FROM salary_records WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

async function createSalaryRecord({ employee_name, salary_month, expected_salary, previous_balance, notes }) {
  const outstanding = Number(expected_salary || 0) + Number(previous_balance || 0);
  const res = await query(`INSERT INTO salary_records (employee_name, salary_month, expected_salary, previous_balance, outstanding, notes) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (employee_name, salary_month) DO UPDATE SET expected_salary = EXCLUDED.expected_salary, previous_balance = EXCLUDED.previous_balance, outstanding = EXCLUDED.outstanding, updated_at = NOW() RETURNING *`, [employee_name, salary_month, expected_salary || 0, previous_balance || 0, outstanding, notes || null]);
  return res.rows[0];
}

async function updateSalaryRecord(id, patch) {
  const fields = []; const vals = []; let idx = 1;
  for (const k of ['employee_name', 'salary_month', 'expected_salary', 'previous_balance', 'notes', 'status']) {
    if (patch[k] !== undefined) { fields.push(`${k} = $${idx++}`); vals.push(patch[k]); }
  }
  if (fields.length === 0) return getSalaryRecord(id);
  fields.push(`updated_at = NOW()`); vals.push(id);
  await query(`UPDATE salary_records SET ${fields.join(', ')} WHERE id = $${idx}`, vals);
  if (patch.expected_salary !== undefined || patch.previous_balance !== undefined) {
    const rec = await getSalaryRecord(id);
    if (rec) {
      const totalPaid = Number(rec.total_paid || 0);
      const outstanding = Math.max(0, Number(rec.expected_salary || 0) + Number(rec.previous_balance || 0) - totalPaid);
      const status = outstanding <= 0 ? 'Fully Paid' : totalPaid > 0 ? 'Partially Paid' : 'Pending';
      await query(`UPDATE salary_records SET outstanding = $1, status = $2 WHERE id = $3`, [outstanding, status, id]);
    }
  }
  return getSalaryRecord(id);
}

async function deleteSalaryRecord(id) {
  await query(`DELETE FROM salary_records WHERE id = $1`, [id]);
}

async function recordSalaryPayment(salaryRecordId, { amount, payment_date, payment_method, reference, notes, recorded_by }) {
  const rec = await getSalaryRecord(salaryRecordId);
  if (!rec) return null;
  const res = await query(`INSERT INTO salary_payments (salary_record_id, amount, payment_date, payment_method, reference, notes, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [salaryRecordId, amount, payment_date || new Date().toISOString().slice(0, 10), payment_method || null, reference || null, notes || null, recorded_by || null]);
  const totalPaid = Number(rec.total_paid || 0) + Number(amount || 0);
  const outstanding = Math.max(0, Number(rec.expected_salary || 0) + Number(rec.previous_balance || 0) - totalPaid);
  const status = outstanding <= 0 ? 'Fully Paid' : totalPaid > 0 ? 'Partially Paid' : 'Pending';
  await query(`UPDATE salary_records SET total_paid = $1, outstanding = $2, status = $3, updated_at = NOW() WHERE id = $4`, [totalPaid, outstanding, status, salaryRecordId]);
  return res.rows[0];
}

async function getSalaryPayments(salaryRecordId) {
  const res = await query(`SELECT * FROM salary_payments WHERE salary_record_id = $1 ORDER BY payment_date ASC, id ASC`, [salaryRecordId]);
  return res.rows;
}

async function deleteSalaryPayment(id) {
  const pay = (await query(`SELECT * FROM salary_payments WHERE id = $1`, [id])).rows[0];
  if (!pay) return;
  await query(`DELETE FROM salary_payments WHERE id = $1`, [id]);
  const rec = await getSalaryRecord(pay.salary_record_id);
  if (rec) {
    const totalPaid = Math.max(0, Number(rec.total_paid || 0) - Number(pay.amount || 0));
    const outstanding = Math.max(0, Number(rec.expected_salary || 0) + Number(rec.previous_balance || 0) - totalPaid);
    const status = outstanding <= 0 ? 'Fully Paid' : totalPaid > 0 ? 'Partially Paid' : 'Pending';
    await query(`UPDATE salary_records SET total_paid = $1, outstanding = $2, status = $3, updated_at = NOW() WHERE id = $4`, [totalPaid, outstanding, status, pay.salary_record_id]);
  }
}

async function rollOverSalaries(fromMonth, toMonth, actor) {
  const prev = await query(`SELECT * FROM salary_records WHERE salary_month = $1`, [fromMonth]);
  let created = 0;
  for (const rec of prev.rows) {
    const outstanding = Number(rec.outstanding || 0);
    if (outstanding > 0) {
      await query(`INSERT INTO salary_records (employee_name, salary_month, expected_salary, previous_balance, outstanding, notes) VALUES ($1,$2,0,$3,$4,$5) ON CONFLICT (employee_name, salary_month) DO UPDATE SET previous_balance = salary_records.previous_balance + EXCLUDED.previous_balance, outstanding = salary_records.outstanding + EXCLUDED.outstanding, updated_at = NOW()`, [rec.employee_name, toMonth, outstanding, outstanding, `Rolled over from ${fromMonth}`]);
      created++;
    }
  }
  return { created };
}

async function getSalaryHistory(employeeName) {
  const res = await query(`SELECT * FROM salary_records WHERE employee_name = $1 ORDER BY salary_month DESC`, [employeeName]);
  return res.rows;
}

async function listSalaryEmployees() {
  const res = await query(`SELECT DISTINCT employee_name FROM salary_records ORDER BY employee_name`);
  return res.rows.map(r => r.employee_name);
}

// ============================================================
// STAFF ADVANCES
// ============================================================

async function listStaffAdvances({ employee_name, status } = {}) {
  const conditions = []; const params = []; let idx = 1;
  if (employee_name) { conditions.push(`employee_name ILIKE $${idx++}`); params.push(`%${employee_name}%`); }
  if (status && status !== 'all') { conditions.push(`status = $${idx++}`); params.push(status); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(`SELECT * FROM staff_advances ${where} ORDER BY created_at DESC`, params);
  return res.rows;
}

async function getStaffAdvance(id) {
  const res = await query(`SELECT * FROM staff_advances WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

async function createStaffAdvance(data) {
  const outstanding = Number(data.amount || 0) - Number(data.amount_recovered || 0);
  const res = await query(`INSERT INTO staff_advances (employee_name, person_type, date_advanced, amount, reason, property_name, unit_code, recovery_method, expected_recovery_month, amount_recovered, outstanding, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`, [data.employee_name, data.person_type || 'Employee', data.date_advanced || new Date().toISOString().slice(0, 10), data.amount || 0, data.reason || null, data.property_name || null, data.unit_code || null, data.recovery_method || 'salary_deduction', data.expected_recovery_month || null, data.amount_recovered || 0, outstanding, data.notes || null]);
  return res.rows[0];
}

async function updateStaffAdvance(id, patch) {
  const fields = []; const vals = []; let idx = 1;
  for (const k of ['employee_name', 'person_type', 'date_advanced', 'amount', 'reason', 'property_name', 'unit_code', 'recovery_method', 'expected_recovery_month', 'notes', 'status']) {
    if (patch[k] !== undefined) { fields.push(`${k} = $${idx++}`); vals.push(patch[k]); }
  }
  if (fields.length === 0) return getStaffAdvance(id);
  fields.push(`updated_at = NOW()`); vals.push(id);
  await query(`UPDATE staff_advances SET ${fields.join(', ')} WHERE id = $${idx}`, vals);
  if (patch.amount !== undefined) {
    const adv = await getStaffAdvance(id);
    if (adv) {
      const recovered = Number(adv.amount_recovered || 0);
      const outstanding = Math.max(0, Number(adv.amount || 0) - recovered);
      const status = outstanding <= 0 ? 'Fully Recovered' : recovered > 0 ? 'Partially Recovered' : 'Pending';
      await query(`UPDATE staff_advances SET outstanding = $1, status = $2 WHERE id = $3`, [outstanding, status, id]);
    }
  }
  return getStaffAdvance(id);
}

async function deleteStaffAdvance(id) {
  await query(`DELETE FROM staff_advances WHERE id = $1`, [id]);
}

async function recordStaffAdvancePayment(staffAdvanceId, { amount, payment_date, payment_time, payment_method, sender_account, reference, notes, recorded_by }) {
  const adv = await getStaffAdvance(staffAdvanceId);
  if (!adv) return null;
  const res = await query(`INSERT INTO staff_advance_payments (staff_advance_id, amount, payment_date, payment_time, payment_method, sender_account, reference, notes, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [staffAdvanceId, amount, payment_date || new Date().toISOString().slice(0, 10), payment_time || null, payment_method || null, sender_account || null, reference || null, notes || null, recorded_by || null]);
  const recovered = Number(adv.amount_recovered || 0) + Number(amount || 0);
  const outstanding = Math.max(0, Number(adv.amount || 0) - recovered);
  const status = outstanding <= 0 ? 'Fully Recovered' : recovered > 0 ? 'Partially Recovered' : 'Pending';
  await query(`UPDATE staff_advances SET amount_recovered = $1, outstanding = $2, status = $3, updated_at = NOW() WHERE id = $4`, [recovered, outstanding, status, staffAdvanceId]);
  return res.rows[0];
}

async function getStaffAdvancePayments(staffAdvanceId) {
  const res = await query(`SELECT * FROM staff_advance_payments WHERE staff_advance_id = $1 ORDER BY payment_date ASC, id ASC`, [staffAdvanceId]);
  return res.rows;
}

async function deleteStaffAdvancePayment(id) {
  const pay = (await query(`SELECT * FROM staff_advance_payments WHERE id = $1`, [id])).rows[0];
  if (!pay) return;
  await query(`DELETE FROM staff_advance_payments WHERE id = $1`, [id]);
  const adv = await getStaffAdvance(pay.staff_advance_id);
  if (adv) {
    const recovered = Math.max(0, Number(adv.amount_recovered || 0) - Number(pay.amount || 0));
    const outstanding = Math.max(0, Number(adv.amount || 0) - recovered);
    const status = outstanding <= 0 ? 'Fully Recovered' : recovered > 0 ? 'Partially Recovered' : 'Pending';
    await query(`UPDATE staff_advances SET amount_recovered = $1, outstanding = $2, status = $3, updated_at = NOW() WHERE id = $4`, [recovered, outstanding, status, pay.staff_advance_id]);
  }
}

async function listStaffAdvanceEmployees() {
  const res = await query(`SELECT DISTINCT employee_name FROM staff_advances ORDER BY employee_name`);
  return res.rows.map(r => r.employee_name);
}

// ============================================================
// EMPLOYEE RENT
// ============================================================

async function listEmployeeRent({ employee_name, rent_period, status } = {}) {
  const conditions = []; const params = []; let idx = 1;
  if (employee_name) { conditions.push(`employee_name ILIKE $${idx++}`); params.push(`%${employee_name}%`); }
  if (rent_period) { conditions.push(`rent_period = $${idx++}`); params.push(rent_period); }
  if (status && status !== 'all') { conditions.push(`status = $${idx++}`); params.push(status); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(`SELECT * FROM employee_rent ${where} ORDER BY rent_period DESC, employee_name ASC`, params);
  return res.rows;
}

async function getEmployeeRent(id) {
  const res = await query(`SELECT * FROM employee_rent WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

async function createEmployeeRent(data) {
  const outstanding = Number(data.monthly_rent || 0) + Number(data.previous_balance || 0);
  const res = await query(`INSERT INTO employee_rent (employee_name, property_name, unit_code, monthly_rent, rent_due_day, rent_period, previous_balance, outstanding) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (employee_name, property_name, unit_code, rent_period) DO UPDATE SET monthly_rent = EXCLUDED.monthly_rent, previous_balance = EXCLUDED.previous_balance, outstanding = EXCLUDED.outstanding, updated_at = NOW() RETURNING *`, [data.employee_name, data.property_name, data.unit_code, data.monthly_rent || 0, data.rent_due_day || 5, data.rent_period, data.previous_balance || 0, outstanding]);
  return res.rows[0];
}

async function updateEmployeeRent(id, patch) {
  const fields = []; const vals = []; let idx = 1;
  for (const k of ['employee_name', 'property_name', 'unit_code', 'monthly_rent', 'rent_due_day', 'rent_period', 'notes', 'status']) {
    if (patch[k] !== undefined) { fields.push(`${k} = $${idx++}`); vals.push(patch[k]); }
  }
  if (fields.length === 0) return getEmployeeRent(id);
  fields.push(`updated_at = NOW()`); vals.push(id);
  await query(`UPDATE employee_rent SET ${fields.join(', ')} WHERE id = $${idx}`, vals);
  if (patch.monthly_rent !== undefined || patch.previous_balance !== undefined) {
    const rec = await getEmployeeRent(id);
    if (rec) {
      const totalPaid = Number(rec.total_paid || 0);
      const outstanding = Math.max(0, Number(rec.previous_balance || 0) + Number(rec.monthly_rent || 0) - totalPaid - Number(rec.total_deducted || 0));
      const status = outstanding <= 0 ? 'Fully Paid' : totalPaid > 0 ? 'Partially Paid' : 'Pending';
      await query(`UPDATE employee_rent SET outstanding = $1, status = $2 WHERE id = $3`, [outstanding, status, id]);
    }
  }
  return getEmployeeRent(id);
}

async function deleteEmployeeRent(id) {
  await query(`DELETE FROM employee_rent WHERE id = $1`, [id]);
}

async function recordEmployeeRentPayment(employeeRentId, { amount, payment_date, payment_method, reference, notes, recorded_by }) {
  const rec = await getEmployeeRent(employeeRentId);
  if (!rec) return null;
  const res = await query(`INSERT INTO employee_rent_payments (employee_rent_id, amount, payment_date, payment_method, reference, notes, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [employeeRentId, amount, payment_date || new Date().toISOString().slice(0, 10), payment_method || null, reference || null, notes || null, recorded_by || null]);
  const totalPaid = Number(rec.total_paid || 0) + Number(amount || 0);
  const outstanding = Math.max(0, Number(rec.previous_balance || 0) + Number(rec.monthly_rent || 0) - totalPaid - Number(rec.total_deducted || 0));
  const status = outstanding <= 0 ? 'Fully Paid' : totalPaid > 0 ? 'Partially Paid' : 'Pending';
  await query(`UPDATE employee_rent SET total_paid = $1, outstanding = $2, status = $3, updated_at = NOW() WHERE id = $4`, [totalPaid, outstanding, status, employeeRentId]);
  return res.rows[0];
}

async function getEmployeeRentPayments(employeeRentId) {
  const res = await query(`SELECT * FROM employee_rent_payments WHERE employee_rent_id = $1 ORDER BY payment_date ASC, id ASC`, [employeeRentId]);
  return res.rows;
}

async function deleteEmployeeRentPayment(id) {
  const pay = (await query(`SELECT * FROM employee_rent_payments WHERE id = $1`, [id])).rows[0];
  if (!pay) return;
  await query(`DELETE FROM employee_rent_payments WHERE id = $1`, [id]);
  const rec = await getEmployeeRent(pay.employee_rent_id);
  if (rec) {
    const totalPaid = Math.max(0, Number(rec.total_paid || 0) - Number(pay.amount || 0));
    const outstanding = Math.max(0, Number(rec.previous_balance || 0) + Number(rec.monthly_rent || 0) - totalPaid - Number(rec.total_deducted || 0));
    const status = outstanding <= 0 ? 'Fully Paid' : totalPaid > 0 ? 'Partially Paid' : 'Pending';
    await query(`UPDATE employee_rent SET total_paid = $1, outstanding = $2, status = $3, updated_at = NOW() WHERE id = $4`, [totalPaid, outstanding, status, pay.employee_rent_id]);
  }
}

async function deductRentFromSalary(employeeRentId, { amount, salary_record_id, notes }) {
  const rec = await getEmployeeRent(employeeRentId);
  if (!rec) return null;
  const deducted = Number(rec.total_deducted || 0) + Number(amount || 0);
  const outstanding = Math.max(0, Number(rec.previous_balance || 0) + Number(rec.monthly_rent || 0) - Number(rec.total_paid || 0) - deducted);
  const status = outstanding <= 0 ? 'Fully Paid' : deducted > 0 ? 'Partially Paid' : 'Pending';
  await query(`UPDATE employee_rent SET total_deducted = $1, outstanding = $2, status = $3, updated_at = NOW() WHERE id = $4`, [deducted, outstanding, status, employeeRentId]);
  const ded = await query(`INSERT INTO salary_deductions (employee_name, salary_month, deduction_type, description, amount, amount_deducted, outstanding, related_id, status, notes) VALUES ($1,$2,'employee_rent',$3,$4,$5,$6,$7,'Fully Deducted',$8) RETURNING *`, [rec.employee_name, salary_record_id ? (await getSalaryRecord(salary_record_id))?.salary_month : new Date().toISOString().slice(0, 7), `Rent deduction: ${rec.property_name} ${rec.unit_code}`, amount, amount, 0, employeeRentId, notes || null]);
  return ded.rows[0];
}

async function listEmployeeRentEmployees() {
  const res = await query(`SELECT DISTINCT employee_name FROM employee_rent ORDER BY employee_name`);
  return res.rows.map(r => r.employee_name);
}

// ============================================================
// SALARY DEDUCTIONS
// ============================================================

async function listSalaryDeductions({ employee_name, salary_month, deduction_type } = {}) {
  const conditions = []; const params = []; let idx = 1;
  if (employee_name) { conditions.push(`employee_name ILIKE $${idx++}`); params.push(`%${employee_name}%`); }
  if (salary_month) { conditions.push(`salary_month = $${idx++}`); params.push(salary_month); }
  if (deduction_type) { conditions.push(`deduction_type = $${idx++}`); params.push(deduction_type); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(`SELECT * FROM salary_deductions ${where} ORDER BY salary_month DESC, employee_name ASC`, params);
  return res.rows;
}

async function getSalaryDeduction(id) {
  const res = await query(`SELECT * FROM salary_deductions WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

async function createSalaryDeduction(data) {
  const outstanding = Number(data.amount || 0) - Number(data.amount_deducted || 0);
  const res = await query(`INSERT INTO salary_deductions (employee_name, salary_month, deduction_type, description, amount, amount_deducted, outstanding, related_id, status, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [data.employee_name, data.salary_month, data.deduction_type, data.description || null, data.amount || 0, data.amount_deducted || 0, outstanding, data.related_id || null, data.status || 'Pending', data.notes || null]);
  return res.rows[0];
}

async function updateSalaryDeduction(id, patch) {
  const fields = []; const vals = []; let idx = 1;
  for (const k of ['description', 'amount', 'amount_deducted', 'outstanding', 'status', 'notes']) {
    if (patch[k] !== undefined) { fields.push(`${k} = $${idx++}`); vals.push(patch[k]); }
  }
  if (fields.length === 0) return getSalaryDeduction(id);
  fields.push(`updated_at = NOW()`); vals.push(id);
  await query(`UPDATE salary_deductions SET ${fields.join(', ')} WHERE id = $${idx}`, vals);
  return getSalaryDeduction(id);
}

async function deleteSalaryDeduction(id) {
  await query(`DELETE FROM salary_deductions WHERE id = $1`, [id]);
}

async function getSalaryDeductionsForMonth(employeeName, salaryMonth) {
  const res = await query(`SELECT * FROM salary_deductions WHERE employee_name = $1 AND salary_month = $2 ORDER BY id ASC`, [employeeName, salaryMonth]);
  return res.rows;
}

// ── Water Invoice ────────────────────────────────────────────────────────────

async function generateWaterInvoiceNumber() {
  return nextCounterNumber('invoice_counters', 'GEHPM-WTR');
}

async function generateCommissionInvoiceNumber() {
  return nextCounterNumber('invoice_counters', 'GEHPM-COM');
}

// ─── Universal Global Search ───────────────────────────────────────────────
// One query surface across the entire system. Every item carries a `kind`
// the frontend maps to a DIRECT deep link (exact record, not a module dump).
async function globalSearch(rawQ, limit = 6) {
  const q = String(rawQ || '').trim();
  if (q.length < 2) return { q, groups: [] };
  const like = `%${q}%`;
  const groups = [];
  const add = (key, title, rows) => { if (rows && rows.length) groups.push({ key, title, items: rows }); };
  const L = Math.min(Number(limit) || 6, 20);

  try {
    const r = await query(
      `SELECT tenant_code, name, phone_number, property_name, status FROM tenants
        WHERE tenant_code ILIKE $1 OR name ILIKE $1 OR phone_number ILIKE $1 OR national_id ILIKE $1
        ORDER BY name LIMIT $2`, [like, L]);
    add('tenants', 'Tenants', r.rows.map(t => ({
      kind: 'tenant', id: t.tenant_code, label: t.name || t.tenant_code,
      sublabel: `${t.tenant_code} · ${t.property_name || ''} · ${t.status || ''}`.trim(),
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT id, tenant_code, tenant_name, property_name,
              move_in_date::text AS move_in_date, move_out_date::text AS move_out_date
         FROM tenancy_archive
        WHERE tenant_code ILIKE $1 OR tenant_name ILIKE $1
        ORDER BY archived_at DESC LIMIT $2`, [like, L]);
    add('former_tenants', 'Former tenants (archive)', r.rows.map(a => ({
      kind: 'former_tenant', id: a.id, label: a.tenant_name || a.tenant_code,
      sublabel: `${a.tenant_code} · ${a.property_name || ''} · ${String(a.move_in_date || '?').slice(0, 10)} → ${String(a.move_out_date || 'closed').slice(0, 10)}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT h.paybill_number, h.house_name,
              l.name AS landlord_name
         FROM houses h LEFT JOIN landlords l ON l.id = h.landlord_id
        WHERE h.paybill_number ILIKE $1 OR h.house_name ILIKE $1 OR l.name ILIKE $1
        ORDER BY h.house_name LIMIT $2`, [like, L]);
    add('properties', 'Properties / units', r.rows.map(h => ({
      kind: 'house', id: h.paybill_number, label: h.house_name || h.paybill_number,
      sublabel: `House ${h.paybill_number}${h.landlord_name ? ` · landlord ${h.landlord_name}` : ''}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT id, name, phone FROM landlords
        WHERE name ILIKE $1 OR phone ILIKE $1 OR id_number ILIKE $1 OR email ILIKE $1
        ORDER BY name LIMIT $2`, [like, L]);
    add('landlords', 'Landlords', r.rows.map(l => ({
      kind: 'landlord', id: l.id, label: l.name, sublabel: l.phone || '',
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT w.id, w.wtr_number, w.tenant_code, w.tenant_name, w.unit_label, w.billing_month, w.total_amount, w.status
         FROM water_invoices w
        WHERE w.wtr_number ILIKE $1 OR w.tenant_name ILIKE $1 OR w.tenant_code ILIKE $1 OR w.unit_label ILIKE $1
        ORDER BY w.created_at DESC LIMIT $2`, [like, L]);
    add('water_invoices', 'Water invoices', r.rows.map(w => ({
      kind: 'water_invoice', id: w.id, label: w.wtr_number,
      sublabel: `${w.tenant_name || w.tenant_code} · ${w.unit_label || ''} · ${w.billing_month} · KES ${Number(w.total_amount || 0).toLocaleString()} · ${w.status}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT e.id, e.exit_number, e.tenant_code, e.property_name, e.unit_label, e.status, e.final_settlement
         FROM exit_invoices e
        WHERE e.exit_number ILIKE $1 OR e.tenant_code ILIKE $1 OR e.property_name ILIKE $1 OR e.unit_label ILIKE $1
        ORDER BY e.created_at DESC LIMIT $2`, [like, L]);
    add('exit_invoices', 'Exit invoices', r.rows.map(e => ({
      kind: 'exit_invoice', id: e.id, tenant_code: e.tenant_code, label: e.exit_number,
      sublabel: `${e.tenant_code} · ${e.unit_label || ''} · ${e.property_name || ''} · ${e.status}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT i.id, i.tenant_code, i.tenant_name, i.property_name, i.unit_label, i.inspection_date::text AS inspection_date, i.status
         FROM preexit_inspections i
        WHERE i.tenant_code ILIKE $1 OR i.tenant_name ILIKE $1 OR i.property_name ILIKE $1 OR CAST(i.id AS text) = $2
        ORDER BY i.inspection_date DESC LIMIT $3`, [like, q, L]);
    add('preexit_inspections', 'Pre-Exit Inspection Inventories', r.rows.map(i => ({
      kind: 'preexit', id: i.id, label: `Pre-Exit Inspection #${i.id} — ${i.tenant_name || i.tenant_code}`,
      sublabel: `${i.tenant_code} · ${i.unit_label || ''} · inspected ${String(i.inspection_date || '').slice(0, 10)} · ${i.status}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT p.id, p.tenant_code, p.receipt_number, p.mpesa_reference, p.amount, p.payment_date::text AS payment_date,
              p.payment_type, d.id AS receipt_document_id
         FROM payments p
         LEFT JOIN documents d ON d.doc_number = p.receipt_number AND d.doc_type = 'receipt'
        WHERE (p.receipt_number ILIKE $1 OR p.mpesa_reference ILIKE $1) AND p.status = 'Approved'
        ORDER BY p.payment_date DESC LIMIT $2`, [like, L]);
    add('payments', 'Payments / M-Pesa references', r.rows.map(p => ({
      kind: 'payment', id: p.id, tenant_code: p.tenant_code, receipt_document_id: p.receipt_document_id || null,
      label: `${p.receipt_number || 'Payment'} — KES ${Number(p.amount || 0).toLocaleString()}`,
      sublabel: `${p.tenant_code} · ${p.mpesa_reference || 'no ref'} · ${String(p.payment_date || '').slice(0, 10)}${p.payment_type ? ` · ${p.payment_type}` : ''}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT id, invoice_number, tenant_code, description, amount, status, category
         FROM penalties
        WHERE invoice_number ILIKE $1 OR description ILIKE $1 OR tenant_code ILIKE $1
        ORDER BY created_at DESC LIMIT $2`, [like, L]);
    add('penalties', 'Penalties / charges', r.rows.map(p => ({
      kind: 'penalty', id: p.id, tenant_code: p.tenant_code, label: p.invoice_number || p.description || 'Charge',
      sublabel: `${p.tenant_code || ''} · ${p.category || 'penalty'} · KES ${Number(p.amount || 0).toLocaleString()} · ${p.status}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT id, wo_number, property_name, house_paybill_number, unit_codes, status, total_cost
         FROM work_orders
        WHERE wo_number ILIKE $1 OR property_name ILIKE $1 OR unit_codes::text ILIKE $1 OR technician_name ILIKE $1
        ORDER BY created_at DESC LIMIT $2`, [like, L]);
    add('work_orders', 'Work orders', r.rows.map(w => ({
      kind: 'work_order', id: w.id, house_paybill: w.house_paybill_number, label: w.wo_number,
      sublabel: `${w.property_name || ''} · ${String(w.unit_codes || '')} · ${w.status} · KES ${Number(w.total_cost || 0).toLocaleString()}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT id, wo_number, tenant_code, tenant_name, problem, repair_description, amount_charged, recovery_status, receipt_number, transaction_reference
         FROM maintenance_charges
        WHERE wo_number ILIKE $1 OR tenant_code ILIKE $1 OR tenant_name ILIKE $1 OR problem ILIKE $1
           OR receipt_number ILIKE $1 OR transaction_reference ILIKE $1
        ORDER BY created_at DESC LIMIT $2`, [like, L]);
    add('maintenance_charges', 'Maintenance records', r.rows.map(m => ({
      kind: 'maintenance_charge', id: m.id, tenant_code: m.tenant_code, label: `${m.wo_number || 'Charge'}${m.tenant_code ? ` — ${m.tenant_code}` : ''}`,
      sublabel: `${m.tenant_name || ''} · ${m.problem || m.repair_description || ''} · charged KES ${Number(m.amount_charged || 0).toLocaleString()} · ${m.recovery_status || ''}`.trim(),
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT m.id, m.mnt_number, m.property_name, m.house_paybill_number, m.status, m.grand_total, m.technician_name
         FROM maintenance_invoices m
        WHERE m.mnt_number ILIKE $1 OR m.property_name ILIKE $1 OR m.technician_name ILIKE $1
        ORDER BY m.created_at DESC LIMIT $2`, [like, L]);
    add('management_expense_invoices', 'Management expense invoices', r.rows.map(m => ({
      kind: 'management_expense_invoice', id: m.id, house_paybill: m.house_paybill_number, label: m.mnt_number,
      sublabel: `${m.property_name || ''} · ${m.status} · KES ${Number(m.grand_total || 0).toLocaleString()}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT d.id, d.doc_type, d.doc_number, d.title, d.filename, d.tenant_code, d.created_at::text AS created_at
         FROM documents d
        WHERE d.doc_number ILIKE $1 OR d.title ILIKE $1 OR d.filename ILIKE $1
        ORDER BY d.created_at DESC LIMIT $2`, [like, L]);
    add('documents', 'Documents, receipts & reports', r.rows.map(d => ({
      kind: 'document', id: d.id, doc_type: d.doc_type, tenant_code: d.tenant_code || null,
      label: d.doc_number || d.title || d.filename,
      sublabel: `${(d.doc_type || 'document').replace(/_/g, ' ')} · ${d.title || d.filename || ''}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT ci.id, ci.invoice_number, ci.house_paybill_number, ci.billing_month, ci.total_payable, ci.status,
              l.name AS landlord_name, h.house_name
         FROM commission_invoices ci
         JOIN landlords l ON l.id = ci.landlord_id
         LEFT JOIN houses h ON h.paybill_number = ci.house_paybill_number
        WHERE ci.invoice_number ILIKE $1 OR l.name ILIKE $1 OR h.house_name ILIKE $1 OR ci.house_paybill_number ILIKE $1
        ORDER BY ci.created_at DESC LIMIT $2`, [like, L]);
    add('commission_invoices', 'Landlord commission invoices', r.rows.map(ci => ({
      kind: 'commission_invoice', id: ci.id, landlord_id: null, house_paybill: ci.house_paybill_number, label: ci.invoice_number,
      sublabel: `${ci.landlord_name} · ${ci.house_name || ci.house_paybill_number} · ${ci.billing_month} · KES ${Number(ci.total_payable || 0).toLocaleString()} · ${ci.status}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT cp.id, cp.house_paybill_number, cp.payment_date::text AS payment_date, cp.amount, cp.method, cp.reference,
              l.name AS landlord_name, h.house_name
         FROM commission_payments cp
         JOIN landlords l ON l.id = cp.landlord_id
         LEFT JOIN houses h ON h.paybill_number = cp.house_paybill_number
        WHERE cp.reference ILIKE $1 OR l.name ILIKE $1 OR h.house_name ILIKE $1 OR cp.house_paybill_number ILIKE $1
        ORDER BY cp.payment_date DESC LIMIT $2`, [like, L]);
    add('commission_payments', 'Landlord commission payments', r.rows.map(cp => ({
      kind: 'commission_payment', id: cp.id, house_paybill: cp.house_paybill_number, label: `${cp.reference || 'Payment'} — KES ${Number(cp.amount || 0).toLocaleString()}`,
      sublabel: `${cp.landlord_name} · ${cp.house_name || cp.house_paybill_number} · ${String(cp.payment_date || '').slice(0, 10)} · ${cp.method}`,
    })));
  } catch (_) {}

  try {
    const r = await query(
      `SELECT id, tenant_code, refund_status, refundable_amount, amount_refunded, transaction_reference, exit_date::text AS exit_date
         FROM deposit_refunds
        WHERE tenant_code ILIKE $1 OR transaction_reference ILIKE $1
        ORDER BY created_at DESC LIMIT $2`, [like, L]);
    add('deposit_refunds', 'Deposit refunds', r.rows.map(d => ({
      kind: 'deposit_refund', id: d.id, tenant_code: d.tenant_code, label: `Deposit refund — ${d.tenant_code}`,
      sublabel: `${String(d.exit_date || '').slice(0, 10)} · refundable KES ${Number(d.refundable_amount || 0).toLocaleString()} · ${d.refund_status}${d.transaction_reference ? ` · ${d.transaction_reference}` : ''}`,
    })));
  } catch (_) {}

  return { q, groups };
}

async function createWaterInvoice(data) {
  if (data.client_txn_id) {
    const existing = await findRecordByClientTxnId('water_invoices', data.client_txn_id);
    if (existing) return { ...existing, _idempotentReplay: true };
  }
  const wtrNumber = await generateWaterInvoiceNumber();
  const unitsUsed = Number(data.current_reading || 0) - Number(data.previous_reading || 0);
  if (unitsUsed < 0) throw new Error('Current reading must be >= previous reading');
  const waterBill = unitsUsed * Number(data.rate_per_unit || 0);
  const rentAmount = Number(data.rent_amount || 0);
  const garbageFee = Number(data.garbage_fee || 0);
  const rentArrears = Number(data.rent_arrears || 0);
  const waterArrears = Number(data.water_arrears || 0);
  const garbageArrears = Number(data.garbage_arrears || 0);
  const otherArrears = Number(data.other_arrears || 0);
  // Water Bill invoice = WATER ONLY: the payable figure never includes rent,
  // garbage or non-water arrears (those are billed by their own invoices).
  const totalPreviousOutstanding = waterArrears;
  const totalCurrentCharges = waterBill;
  const totalAmountPayable = totalCurrentCharges + totalPreviousOutstanding;
  const totalAmount = totalAmountPayable;
  const res = await query(
    `INSERT INTO water_invoices
       (wtr_number, tenant_code, tenant_name, property_name, house_paybill_number,
        unit_label, billing_month, payment_month, previous_reading, current_reading,
        units_used, rate_per_unit, total_amount, due_date, status, payment_terms, notes,
        rent_amount, garbage_fee, rent_arrears, water_arrears, garbage_arrears, other_arrears,
        total_previous_outstanding, total_amount_payable, client_txn_id,
        anomaly_flag, anomaly_detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
     RETURNING *`,
    [
      wtrNumber, data.tenant_code, data.tenant_name || '', data.property_name || '',
      data.house_paybill_number || null, data.unit_label || '', data.billing_month,
      data.payment_month || null,
      Number(data.previous_reading || 0), Number(data.current_reading || 0),
      unitsUsed, Number(data.rate_per_unit || 0), totalAmount,
      data.due_date || null, data.status || 'Draft', data.payment_terms || null, data.notes || null,
      rentAmount, garbageFee, rentArrears, waterArrears, garbageArrears, otherArrears,
      totalPreviousOutstanding, totalAmountPayable,
      data.client_txn_id || null,
      data.anomaly_flag || null, data.anomaly_detail || null,
    ]
  );
  return res.rows[0];
}

async function getWaterInvoice(id) {
  const res = await query(`SELECT *, due_date::text AS due_date FROM water_invoices WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

async function listWaterInvoices(filters = {}) {
  let where = [];
  let params = [];
  let idx = 1;
  if (filters.tenant_code) { where.push(`tenant_code = $${idx++}`); params.push(filters.tenant_code); }
  if (filters.house_paybill_number) { where.push(`house_paybill_number = $${idx++}`); params.push(filters.house_paybill_number); }
  if (filters.status) { where.push(`status = $${idx++}`); params.push(filters.status); }
  if (filters.billing_month) { where.push(`billing_month = $${idx++}`); params.push(filters.billing_month); }
  if (filters.q) {
    where.push(`(wtr_number ILIKE $${idx} OR tenant_name ILIKE $${idx} OR unit_label ILIKE $${idx})`);
    params.push(`%${filters.q}%`);
    idx++;
  }
  const whereClause = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const res = await query(
    `SELECT *, due_date::text AS due_date FROM water_invoices${whereClause} ORDER BY created_at DESC`,
    params
  );
  return res.rows;
}

async function updateWaterInvoice(id, patch) {
  const existing = await getWaterInvoice(id);
  if (!existing) return null;

  const prev = {
    previous_reading: patch.previous_reading != null ? Number(patch.previous_reading) : Number(existing.previous_reading),
    current_reading: patch.current_reading != null ? Number(patch.current_reading) : Number(existing.current_reading),
    rate_per_unit: patch.rate_per_unit != null ? Number(patch.rate_per_unit) : Number(existing.rate_per_unit),
    rent_amount: patch.rent_amount != null ? Number(patch.rent_amount) : Number(existing.rent_amount),
    garbage_fee: patch.garbage_fee != null ? Number(patch.garbage_fee) : Number(existing.garbage_fee),
    rent_arrears: patch.rent_arrears != null ? Number(patch.rent_arrears) : Number(existing.rent_arrears),
    water_arrears: patch.water_arrears != null ? Number(patch.water_arrears) : Number(existing.water_arrears),
    garbage_arrears: patch.garbage_arrears != null ? Number(patch.garbage_arrears) : Number(existing.garbage_arrears),
    other_arrears: patch.other_arrears != null ? Number(patch.other_arrears) : Number(existing.other_arrears),
  };
  const unitsUsed = prev.current_reading - prev.previous_reading;
  if (unitsUsed < 0) throw new Error('Current reading must be >= previous reading');
  const waterBill = unitsUsed * prev.rate_per_unit;
  // Water-only totals (same rule as createWaterInvoice).
  const totalPreviousOutstanding = prev.water_arrears;
  const totalCurrentCharges = waterBill;
  const totalAmountPayable = totalCurrentCharges + totalPreviousOutstanding;

  const fields = [];
  const vals = [];
  let idx = 1;
  const allowed = ['tenant_code', 'tenant_name', 'property_name', 'house_paybill_number', 'unit_label',
    'billing_month', 'payment_month', 'due_date', 'status', 'payment_terms', 'notes'];
  for (const k of allowed) {
    if (patch[k] !== undefined) { fields.push(`${k} = $${idx++}`); vals.push(patch[k]); }
  }
  fields.push(`previous_reading = $${idx++}`); vals.push(prev.previous_reading);
  fields.push(`current_reading = $${idx++}`); vals.push(prev.current_reading);
  fields.push(`units_used = $${idx++}`); vals.push(unitsUsed);
  fields.push(`rate_per_unit = $${idx++}`); vals.push(prev.rate_per_unit);
  fields.push(`rent_amount = $${idx++}`); vals.push(prev.rent_amount);
  fields.push(`garbage_fee = $${idx++}`); vals.push(prev.garbage_fee);
  fields.push(`rent_arrears = $${idx++}`); vals.push(prev.rent_arrears);
  fields.push(`water_arrears = $${idx++}`); vals.push(prev.water_arrears);
  fields.push(`garbage_arrears = $${idx++}`); vals.push(prev.garbage_arrears);
  fields.push(`other_arrears = $${idx++}`); vals.push(prev.other_arrears);
  fields.push(`total_previous_outstanding = $${idx++}`); vals.push(totalPreviousOutstanding);
  fields.push(`total_amount_payable = $${idx++}`); vals.push(totalAmountPayable);
  fields.push(`total_amount = $${idx++}`); vals.push(totalAmountPayable);
  fields.push(`updated_at = NOW()`); vals.push(id);

  const res = await query(
    `UPDATE water_invoices SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
    vals
  );
  return res.rows[0] || null;
}

async function voidWaterInvoice(id, reason) {
  const res = await query(
    `UPDATE water_invoices SET status = 'Void', void_reason = $1, updated_at = NOW() WHERE id = $2 AND status != 'Paid' RETURNING *`,
    [reason || 'Voided', id]
  );
  return res.rows[0] || null;
}

// ─── Agent commissions (per house, per month) ───────────────────────────────
// commission = rate% × (collected − deposit − garbage − water)
// landlord payout = collected − commission
// Component splits come from the allocation persisted at approval time
// (payments.allocation_breakdown). Payments approved before that column
// existed fall back to treating the full amount as commissionable rent.

async function getCommissionRates() {
  const res = await query(`SELECT house_paybill_number, rate_percent FROM commission_rates`);
  const out = {};
  for (const r of res.rows) out[r.house_paybill_number] = Number(r.rate_percent || 0);
  return out;
}

async function setCommissionRate(housePaybill, ratePercent, updatedBy) {
  const rate = Math.max(0, Math.min(100, Number(ratePercent || 0)));
  await query(
    `INSERT INTO commission_rates (house_paybill_number, rate_percent, updated_by, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (house_paybill_number) DO UPDATE SET rate_percent = $2, updated_by = $3, updated_at = NOW()`,
    [housePaybill, rate, updatedBy || null]
  );
  return { house_paybill_number: housePaybill, rate_percent: rate };
}

async function getCommissionReport(month, housePaybill = null) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) {
    throw new Error('month must be YYYY-MM');
  }
  const houses = await listHouses({});
  const rates = await getCommissionRates();
  const params = [month];
  let houseFilter = '';
  if (housePaybill) {
    houseFilter = ' AND t.house_paybill_number = $2';
    params.push(housePaybill);
  }
  const res = await query(
    `SELECT p.id, p.amount, p.payment_type, p.allocation_breakdown,
            t.house_paybill_number, t.property_name
     FROM payments p
     JOIN tenants t ON t.tenant_code = p.tenant_code
     WHERE p.status = 'Approved' AND p.billing_period = $1${houseFilter}
     ORDER BY p.approved_at`,
    params
  );
  const byHouse = {};
  const ensure = (hp, name) => {
    if (!byHouse[hp]) {
      byHouse[hp] = {
        house_paybill_number: hp,
        property_name: name || '',
        collected: 0, deposit: 0, garbage: 0, water: 0,
        payment_count: 0,
      };
    }
    return byHouse[hp];
  };
  for (const h of houses) {
    if (housePaybill && h.paybill_number !== housePaybill) continue;
    ensure(h.paybill_number, h.house_name);
  }
  for (const p of res.rows) {
    const hp = p.house_paybill_number || 'UNASSIGNED';
    const row = ensure(hp, p.property_name);
    const amount = Number(p.amount || 0);
    row.collected += amount;
    row.payment_count += 1;
    let alloc = null;
    try { alloc = typeof p.allocation_breakdown === 'string' ? JSON.parse(p.allocation_breakdown) : p.allocation_breakdown; } catch (_) { alloc = null; }
    if (p.payment_type === 'deposit') {
      row.deposit += amount;
    } else if (alloc) {
      row.deposit += Number(alloc.depositSettled || 0);
      row.garbage += Number(alloc.garbageFeeSettled || 0);
      row.water += Number(alloc.waterSettled || 0);
    }
    // No stored allocation (pre-column approvals): full amount counts as rent.
  }
  const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  const rows = Object.values(byHouse).map((r) => {
    const commissionable = Math.max(0, r.collected - r.deposit - r.garbage - r.water);
    const rate = Number(rates[r.house_paybill_number] || 0);
    const commission = round2((commissionable * rate) / 100);
    return {
      house_paybill_number: r.house_paybill_number,
      property_name: r.property_name,
      payment_count: r.payment_count,
      collected: round2(r.collected),
      deposit: round2(r.deposit),
      garbage: round2(r.garbage),
      water: round2(r.water),
      commissionable: round2(commissionable),
      rate_percent: rate,
      commission,
      landlord_payout: round2(r.collected - commission),
    };
  });
  // Properties follow the same natural/canonical order as every report sheet.
  sortUnitRecords(rows, {
    propertyOf: (r) => r.property_name,
    unitOf: () => '',
  }).forEach((row, i) => { rows[i] = row; });
  const totals = rows.reduce((s, r) => ({
    collected: s.collected + r.collected,
    deposit: s.deposit + r.deposit,
    garbage: s.garbage + r.garbage,
    water: s.water + r.water,
    commissionable: s.commissionable + r.commissionable,
    commission: s.commission + r.commission,
    landlord_payout: s.landlord_payout + r.landlord_payout,
    payment_count: s.payment_count + r.payment_count,
  }), { collected: 0, deposit: 0, garbage: 0, water: 0, commissionable: 0, commission: 0, landlord_payout: 0, payment_count: 0 });
  for (const k of Object.keys(totals)) {
    if (k !== 'payment_count') totals[k] = round2(totals[k]);
  }
  return { month, rows, totals };
}

async function deleteWaterInvoice(id) {
  await query(`DELETE FROM water_invoices WHERE id = $1 AND status NOT IN ('Paid','Void')`, [id]);
}

async function getWaterRate(housePaybill) {
  const res = await query(`SELECT water_rate_per_unit FROM houses WHERE paybill_number = $1`, [housePaybill]);
  return res.rows[0] ? Number(res.rows[0].water_rate_per_unit) : 0;
}

async function updateWaterRate(housePaybill, newRate, effectiveMonth, changedBy) {
  const oldRes = await query(`SELECT water_rate_per_unit FROM houses WHERE paybill_number = $1`, [housePaybill]);
  const oldRate = oldRes.rows[0] ? Number(oldRes.rows[0].water_rate_per_unit) : 0;

  await query(`UPDATE houses SET water_rate_per_unit = $1 WHERE paybill_number = $2`, [newRate, housePaybill]);
  await query(
    `INSERT INTO water_rate_history (house_paybill, old_rate, new_rate, effective_month, changed_by) VALUES ($1,$2,$3,$4,$5)`,
    [housePaybill, oldRate, newRate, effectiveMonth, changedBy]
  );
  return { old_rate: oldRate, new_rate: newRate };
}

async function getWaterRateHistory(housePaybill) {
  const res = await query(
    `SELECT * FROM water_rate_history WHERE house_paybill = $1 ORDER BY changed_at DESC`,
    [housePaybill]
  );
  return res.rows;
}

async function getLatestWaterReading(tenantCode) {
  const res = await query(
    `SELECT current_reading FROM water_invoices WHERE tenant_code = $1 AND tenancy_id IS NULL ORDER BY created_at DESC LIMIT 1`,
    [tenantCode]
  );
  return res.rows[0] ? Number(res.rows[0].current_reading) : 0;
}

/** Recent per-bill consumption figures (most recent first) for anomaly checks. */
async function getRecentWaterUnits(tenantCode, n = 6) {
  const res = await query(
    `SELECT (current_reading - previous_reading) AS units FROM water_invoices
     WHERE tenant_code = $1 ORDER BY created_at DESC LIMIT $2`,
    [tenantCode, Number(n) || 6]
  );
  return res.rows.map((r) => Number(r.units)).filter((u) => Number.isFinite(u) && u >= 0);
}

// ─── Water Bill Report (read-only reporting over recorded invoices) ─────────
// One row per unit of the property for the billing month. Vacant units are
// NEVER excluded: without a fresh invoice they carry forward their last
// known reading (previous = current, consumption 0); caretaker/construction
// use recorded in an invoice still computes normally from its readings.
async function buildWaterBillReport({ house_paybill, billing_month, unit = null }) {
  if (!house_paybill) throw new Error('house_paybill required');
  if (!/^\d{4}-\d{2}$/.test(String(billing_month || ''))) throw new Error('billing_month must be YYYY-MM');
  const house = await getHouse(house_paybill);
  if (!house) throw new Error('Property not found');
  const houseRate = Number(house.water_rate_per_unit || 0);

  const tenantRes = await query(
    `SELECT tenant_code, name, unit_label, status FROM tenants WHERE house_paybill_number = $1`,
    [house_paybill]
  );
  const invRes = await query(
    `SELECT * FROM water_invoices WHERE house_paybill_number = $1 AND billing_month <= $2 ORDER BY billing_month DESC, created_at DESC`,
    [house_paybill, billing_month]
  );
  const monthInvoices = invRes.rows.filter((r) => r.billing_month === billing_month);
  const keyOf = (r) => String(r.unit_label || r.tenant_code || '').toUpperCase();
  const latestByUnit = {};
  for (const r of invRes.rows) {
    const key = keyOf(r);
    if (key && !latestByUnit[key]) latestByUnit[key] = r;
  }
  const tenantByUnit = {};
  for (const t of tenantRes.rows) {
    const key = String(t.unit_label || t.tenant_code || '').toUpperCase();
    if (key) tenantByUnit[key] = t;
  }
  const unitKeys = sortUnitRecords(
    [...new Set([...Object.keys(tenantByUnit), ...Object.keys(latestByUnit)])]
      .map((key) => ({ unit: key })),
    { property: house.house_name || '', label: (r) => r.unit }
  ).map((r) => r.unit);
  const wanted = unit ? String(unit).toUpperCase() : null;

  const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  const rows = [];
  for (const key of unitKeys) {
    if (wanted && key !== wanted) continue;
    const tenant = tenantByUnit[key] || null;
    const occupied = !!tenant && String(tenant.status || '') !== 'Vacant';
    const inv = monthInvoices.find((r) =>
      String(r.unit_label || '').toUpperCase() === key ||
      String(r.tenant_code || '').toUpperCase() === key
    ) || null;
    let previous, current, rate, usageNote;
    if (inv) {
      previous = Number(inv.previous_reading || 0);
      current = Number(inv.current_reading || 0);
      rate = Number(inv.rate_per_unit || 0) || houseRate;
      usageNote = !occupied && inv.notes ? String(inv.notes) : null;
    } else {
      const last = latestByUnit[key];
      const baseline = last ? Number(last.current_reading || 0) : 0;
      previous = baseline;
      current = baseline;
      rate = (last && Number(last.rate_per_unit || 0)) || houseRate;
      usageNote = null;
    }
    const consumption = round2(Math.max(0, current - previous));
    rows.push({
      unit: tenant?.unit_label || inv?.unit_label || key,
      tenant_name: occupied ? (tenant.name || '') : '',
      occupancy: occupied ? 'Occupied' : 'Vacant',
      previous_reading: round2(previous),
      current_reading: round2(current),
      consumption,
      rate_per_unit: round2(rate),
      water_charge: round2(consumption * rate),
      usage_note: usageNote,
      has_invoice: !!inv,
    });
  }
  const totals = rows.reduce((s, r) => ({
    total_units: s.total_units + 1,
    occupied_units: s.occupied_units + (r.occupancy === 'Occupied' ? 1 : 0),
    vacant_units: s.vacant_units + (r.occupancy === 'Vacant' ? 1 : 0),
    total_consumption: round2(s.total_consumption + r.consumption),
    total_water_charges: round2(s.total_water_charges + r.water_charge),
  }), { total_units: 0, occupied_units: 0, vacant_units: 0, total_consumption: 0, total_water_charges: 0 });
  const [yr, mo] = billing_month.split('-').map(Number);
  const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  return {
    property_name: house.house_name || '',
    house_paybill_number: house_paybill,
    billing_month,
    billing_month_label: `${monthNames[mo - 1]} ${yr}`,
    water_rate: houseRate,
    generated_at: new Date().toISOString(),
    rows,
    totals,
  };
}

async function findTenantByPropertyAndUnit(housePaybill, unitLabel) {
  // Occupied = anything not Vacant (Active, Paid, Overdue, Partially Paid…).
  // The old 'Active, Paid' filter hid occupied tenants (e.g. BH18 was
  // Partially Paid) from water billing — diagnostic fix only, no records change.
  const res = await query(
    `SELECT t.tenant_code AS id, t.tenant_code, t.name, t.phone_number, t.house_paybill_number AS house_id,
            t.property_name, t.unit_label, t.rent_amount, t.status
     FROM tenants t
     WHERE t.house_paybill_number = $1
       AND (t.unit_label = $2 OR t.tenant_code ILIKE $2)
       AND COALESCE(t.status, '') <> 'Vacant' AND COALESCE(t.status, '') <> ''
     ORDER BY CASE WHEN t.unit_label = $2 THEN 0 ELSE 1 END
     LIMIT 1`,
    [housePaybill, unitLabel]
  );
  return res.rows[0] || null;
}

async function getTenantInvoiceData(tenantCode) {
  const res = await query(
    `SELECT tenant_code, name, property_name, unit_label, house_paybill_number,
            rent_amount, garbage_fee_amount, arrears, arrears_manually_set
     FROM tenants WHERE tenant_code = $1`,
    [tenantCode]
  );
  return res.rows[0] || null;
}

// ─── Overpayment transparency: consolidated credit view (presentation only) ──
// Each original receipt stays intact and individually traceable; this
// combines their overpayments with the recorded allocations so management
// and tenants can see how separate transactions contribute to rent/advance.
// Remaining credit = tenant.credit_balance (already net of allocations), so
// an allocated credit can never be counted again as available.
async function getOverpaymentConsolidation(tenantCode) {
  const tenant = await getTenant(tenantCode);
  if (!tenant) return null;
  const receipts = (await query(
    `SELECT id, receipt_number, payment_date::text AS payment_date, amount, overpayment_amount, billing_period
       FROM payments
      WHERE tenant_code = $1 AND status = 'Approved' AND COALESCE(overpayment_amount, 0) > 0
        AND tenancy_id IS NULL
      ORDER BY payment_date ASC, id ASC`,
    [tenantCode]
  )).rows.map((r) => ({
    payment_id: r.id,
    receipt_number: r.receipt_number || null,
    payment_date: r.payment_date ? String(r.payment_date).slice(0, 10) : null,
    billing_period: r.billing_period || null,
    payment_amount: roundMoney(r.amount),
    overpayment: roundMoney(r.overpayment_amount),
  }));
  const allocations = (await query(
    `SELECT id, amount, target, reason, approved_by, applied_at::text AS applied_at
       FROM credit_allocations WHERE tenant_code = $1 AND tenancy_id IS NULL
      ORDER BY applied_at ASC, id ASC`,
    [tenantCode]
  )).rows.map((a) => ({
    id: a.id,
    amount: roundMoney(a.amount),
    target: a.target,
    reason: a.reason || null,
    approved_by: a.approved_by || null,
    applied_at: a.applied_at ? String(a.applied_at).slice(0, 10) : null,
  }));
  const totalOverpaid = roundMoney(receipts.reduce((s, r) => s + r.overpayment, 0));
  const totalAllocated = roundMoney(allocations.reduce((s, a) => s + a.amount, 0));
  const remainingCredit = roundMoney(tenant.credit_balance || 0);
  const advanceRentBalance = roundMoney(tenant.advance_rent_balance || 0);

  // APPLIED vs AVAILABLE overpayment (SYSTEM DIRECTIVE 2026-11-05 - EX402):
  // the acknowledgement must never present the lifetime accumulation of
  // receipts as "the overpayment" - previously UTILIZED credits are excluded
  // and the figure is the credit that is genuinely unused AT MESSAGE TIME.
  // A receipt's overpayment is APPLIED when its resolution (audit
  // 'overpayment_resolved') earmarked it to advance-rent months that have
  // already reached the tenant's current rent cycle, or when its credit has
  // been spent through credit_allocations. Everything else is still AVAILABLE
  // credit (genuine, unused, transaction-supported) - including a payment's
  // own overpayment before its resolution, which is exactly what the
  // acknowledgement reports as "current transaction overpayment".
  const cycle = tenant.rent_due_date ? String(tenant.rent_due_date).slice(0, 7) : new Date().toISOString().slice(0, 7);
  const resolutions = (await query(
    `SELECT details FROM audit_log
      WHERE action = 'overpayment_resolved' AND entity_type = 'tenant' AND entity_id = $1`,
    [tenantCode]
  )).rows.map((r) => {
    let d = r.details;
    try { if (typeof d === 'string') d = JSON.parse(d); } catch (_) { d = null; }
    return d || {};
  });
  const monthsReached = (d) => {
    if (!Array.isArray(d.months) || !d.months.length) return true; // auto allocation starts at the current month
    const first = d.months.map((m) => String(m).slice(0, 7)).sort()[0];
    return first <= cycle;
  };
  const resByPayment = {};
  for (const d of resolutions) { if (d.payment_id != null) resByPayment[String(d.payment_id)] = d; }
  // Only resolutions of SURVIVING receipts count - an old resolution whose
  // payment was deleted must never mark a later receipt's credit as applied.
  let appliedAdvance = 0;
  for (const r of receipts) {
    const d = resByPayment[String(r.payment_id)];
    if (!d || d.choice !== 'advance_rent') continue;
    if (!monthsReached(d)) continue;
    appliedAdvance += r.overpayment;
  }
  const appliedOverpaid = roundMoney(Math.min(totalOverpaid, appliedAdvance + totalAllocated));
  // A receipt may still be labelled "overpayment" after management has already
  // consumed it into a future cycle. The live credit + unused advance pool is
  // the authoritative residue; a lifetime receipt sum can never create available
  // money that is no longer on the tenant's account (C502 class).
  const liveResidue = roundMoney(Math.max(0, remainingCredit + advanceRentBalance));
  const availableOverpaid = roundMoney(Math.min(
    Math.max(0, totalOverpaid - appliedOverpaid), liveResidue
  ));
  const paidUpTo = computeRentPaidUpTo(tenant, await query(
    `SELECT p.*, p.payment_date::text AS payment_date
       FROM payments p
      WHERE (p.allocation_tenant_code = $1 OR (p.allocation_tenant_code IS NULL AND p.tenant_code = $1 AND p.tenancy_id IS NULL))
        AND p.status = 'Approved'
      ORDER BY p.payment_date ASC, p.id ASC`,
    [tenantCode]
  ).then((r) => r.rows).catch(() => []));
  const advanceCoverage = reconstructAdvanceCoverage(tenant);

  return {
    receipts,
    allocations,
    total_overpaid: totalOverpaid,
    total_allocated: totalAllocated,
    applied_overpaid: appliedOverpaid,
    available_overpaid: availableOverpaid,
    remaining_credit: remainingCredit,
    advance_rent_balance: advanceRentBalance,
    advance_rent_until: tenant.advance_rent_until || null,
    advance_coverage: advanceCoverage,
    rent_paid_up_to: paidUpTo?.paid_up_to || null,
    rent_paid_up_to_month: paidUpTo?.paid_up_to_month || null,
    next_rent_due_from_paid_up_to: paidUpTo?.next_rent_due || null,
    has_activity: receipts.length > 0 || allocations.length > 0,
  };
}

function roundMoney(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

module.exports = {
  init,
  findUserByUsername,
  findUserById,
  updateUser,
  listUsers,
  createUser,
  deleteUser,
  listHouses,
  getHouse,
  createHouse,
  updateHouse,
  deleteHouse,
  listTenants,
  getTenant,
  createTenant,
  updateTenant,
  deleteTenant,
  markUnitVacant,
  listPayments,
  findPaymentByReference,
  findPaymentById,
  findPaymentByClientTxnId,
  findRecordByClientTxnId,
  findMessageByClientTxnId,
  createInspection,
  listInspections,
  createMediaAttachment,
  listMediaAttachments,
  recordSyncConflict,
  listSyncConflicts,
  resolveSyncConflict,
  getConflictResolutions,
  createPayment,
  approvePayment,
  recalculateAll,
  syncHistoricalPayments,
  reconcileTenant,
  reconcileAllTenants,
  getDepositApplicationPreview,
  applyDepositToRent,
  recordRentLoss,
  getDepositApplications,
  getPropertyCollectionReport,
  deletePayment,
  getDashboardMetrics,
  getDashboardDrilldown,
  collectFinalOutstandingEvidence,
  deriveFinalOutstanding,
  getFinalOutstandingContext,
  getFinalOutstandingCorrections,
  getReceiptFinalBalance,
  getReceiptFinalContext,
  logMessage,
  getPaymentDeliveryStatus,
  updateMessageDelivery,
  tenantsDueInDays,
  findTenantsForPaymentLookup,
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  getOutstandingBalances,
  getUnpaidUnits,
  getDepositsAndNewTenants,
  getTenantExitSummary,
  rolloverMonth,
  rolloverBody,
  getLastRolloverMonth,
  getLastRolloverAt,
  getLastReminderMonth,
  setLastReminderMonth,
  listPenalties,
  getPenalty,
  createPenalty,
  payPenalty,
  deletePenalty,
  getOutstandingPenalties,
  listPendingPenalties,
  payPenaltiesFromPayment,
  createArrangement,
  getArrangement,
  getArrangementHistory,
  describeArrangement,
  listArrangements,
  transitionArrangement,
  closeArrangementsForVacancy,
  allocateAdvanceRent,
  applyReconciliationSave,
  allocateCreditBalance,
  applyCreditBalance,
  monthlyBillingObligation,
  monthlyChargeSlots,
  buildAdvanceCoveragePlan,
  reconstructAdvanceCoverage,
  formatMoneyPlain,
  formatMoneyDate,
  computeAdvanceCoverage,
  computeRentPaidUpTo,
  getRentPaidUpTo,
  createPendingOverpayment,
  getPendingOverpayment,
  listPendingOverpayments,
  skipOverpayment,
  resolvePendingOverpayment,
  seedOpeningAdvance,
  logAudit,
  listAuditLog,
  addMonths,
  generateReceiptNumber,
  generateLetterNumber,
  generateInvoiceNumber,
  generateStatementNumber,
  generateMaintenanceInvoiceNumber,
  generateWorkOrderNumber,
  createDocument,
  updateLetterDraft,
  finalizeLetterDocument,
  markLetterDelivery,
  getDocument,
  findReceiptDocument,
  updateReceiptDocument,
  listDocuments,
  deleteDocument,
  createInvoiceRegister,
  voidTenantInvoices,
  updateInvoiceRegister,
  deleteInvoiceRegister,
  reuseInvoiceDocument,
  getInvoiceRegister,
  getInvoiceRegisterByDocument,
  getInvoiceRegisterByNumber,
  listInvoiceRegister,
  listInvoiceRegisterMonthly,
  markInvoiceRegister,
  getTenantStatement,
  getRentInvoiceData,
  createWorkOrder,
  getWorkOrder,
  listWorkOrders,
  updateWorkOrder,
  deleteWorkOrder,
  createMaintenanceChargesFromWO,
  updateChargeRecovery,
  buildMonthlyReportData,
  generateMonthlyReport,
  closeMonthlyReport,
  closeAllMonthlyReports,
  listMonthlyReports,
  getMonthlyReport,
  createMaintenanceInvoice,
  getMaintenanceInvoice,
  listMaintenanceInvoices,
  updateMaintenanceInvoice,
  deleteMaintenanceInvoice,
  getReceiptMode,
  setReceiptMode,
  resetTestReceipts,
  getPaymentInstructionsText,
  getApprovedPaymentCount,
  hasApprovedRentPaymentFor,
  generateExitInvoiceNumber,
  createExitInvoice,
  getExitInvoice,
  listExitInvoices,
  updateExitInvoice,
  finalizeExitInvoice,
  amendFinalizedExitInvoice,
  cancelExitSettlement,
  deleteExitInvoice,
  archiveTenancy,
  getTenancyArchive,
  getTenancyPaymentHistory,
  searchArchive,
  deleteArchive,
  getOccupancyHistory,
  vacateTenancy,
  resetTenancyFinancials,
  recordNoticeToVacate,
  recordExpensePayment,
  getExpensePayments,
  deleteExpensePayment,
  listSalaryRecords,
  getSalaryRecord,
  createSalaryRecord,
  updateSalaryRecord,
  deleteSalaryRecord,
  recordSalaryPayment,
  getSalaryPayments,
  deleteSalaryPayment,
  rollOverSalaries,
  getSalaryHistory,
  listSalaryEmployees,
  listStaffAdvances,
  getStaffAdvance,
  createStaffAdvance,
  updateStaffAdvance,
  deleteStaffAdvance,
  recordStaffAdvancePayment,
  getStaffAdvancePayments,
  deleteStaffAdvancePayment,
  listStaffAdvanceEmployees,
  listEmployeeRent,
  getEmployeeRent,
  createEmployeeRent,
  updateEmployeeRent,
  deleteEmployeeRent,
  recordEmployeeRentPayment,
  getEmployeeRentPayments,
  deleteEmployeeRentPayment,
  deductRentFromSalary,
  listEmployeeRentEmployees,
  listSalaryDeductions,
  getSalaryDeduction,
  createSalaryDeduction,
  updateSalaryDeduction,
  deleteSalaryDeduction,
  getSalaryDeductionsForMonth,
  listDepositRefunds,
  getDepositRefund,
  getDepositPaymentFor,
  refundAvailableAmount,
  previewDepositRefundUtilization,
  applyDepositRefundUtilization,
  getDepositRefundUtilization,
  linkDepositRefundUtilizationReceipt,
  getUtilizationChargeDisplay,
  listDepositRefundUtilizations,
  getDepositRefundByExitInvoice,
  updateDepositRefund,
  recordDepositRefund,
  getDepositRefundSummary,
  createDepositRefund,
  getManagementExpensesReport,
  getPropertyExpenseReport,
  getEligibleManagementExpenses,
  createManagementExpenseFromWO,
  unlinkManagementExpenseCharges,
  buildEnhancedMonthlyReport,

  // Water invoice
  generateWaterInvoiceNumber,
  generateCommissionInvoiceNumber,
  globalSearch,
  getOverpaymentConsolidation,
  isManagementReconciled: managementReconciled,
  countersAuthoritativeForCycle,
  createWaterInvoice,
  getWaterInvoice,
  listWaterInvoices,
  updateWaterInvoice,
  voidWaterInvoice,
  deleteWaterInvoice,
  getWaterRate,
  updateWaterRate,
  getWaterRateHistory,
  getLatestWaterReading,
  getHouseCollectionPosition,
  sealTenancyRows,
  sealStrayTenancyRows,
  validateTenancyForFinancials,
  getRecentWaterUnits,
  buildWaterBillReport,
  findTenantByPropertyAndUnit,
  getTenantInvoiceData,
  getCommissionRates,
  setCommissionRate,
  getCommissionReport,
  getPeriodCollections,
  getOtherPropertyExpenses,
  getTenantChargeSummary,
  buildLandlordPack,
  listOutstandingRegisterInvoices,
  getWaterInvoiceOutstanding,
  listOutstandingWaterInvoices,
  applyPaymentToInvoices,
  reverseInvoiceLinks,
};
