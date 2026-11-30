const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { requireAuthActive } = require('../middleware/auth');
const store = require('../storage/store');
const { buildAdvanceRentConfirmation, buildCreditBalanceConfirmation } = require('../services/messages');
const { generateResolutionReceipt } = require('../services/documentStore');
const whatsapp = require('../config/whatsapp');
const agreements = require('../services/tenantAgreements');
const { query } = require('../config/database');

// Agreement uploads land in memory (compressed client-side first),
// then stream straight to the private Supabase bucket.
const agreementUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1 },
});

async function getAgreementOwned(tenantCode, agreementId) {
  const res = await query('SELECT * FROM tenancy_agreements WHERE id = $1', [agreementId]);
  const row = res.rows[0] || null;
  if (!row) return { error: 'Agreement not found', status: 404 };
  if (row.tenant_code !== tenantCode) {
    // Tenant A can never reach tenant B's files, even with a guessed id.
    return { error: 'Agreement does not belong to this tenant', status: 403 };
  }
  return { row };
}

const router = express.Router();
router.use(requireAuthActive);

router.get('/', async (req, res) => {
  try {
    const tenants = await store.listTenants(req.query);
    res.json({ tenants });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list tenants' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ tenant });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get tenant' });
  }
});

router.post('/', async (req, res) => {
  try {
    const {
      name,
      phone_number,
      national_id,
      tenant_code,
      property_name,
      unit_label,
      house_id,
      rent_amount,
      deposit_amount,
      garbage_fee_amount,
      water_charge_amount,
      arrears,
      opening_advance_rent,
      agreement_charge,
      agreement_paid,
      rent_due_date,
      rent_due_time,
      status,
    } = req.body;
    if (!name || !phone_number || !tenant_code || !house_id || !rent_due_date || rent_amount == null) {
      return res.status(400).json({ error: 'name, phone_number, tenant_code, house_id, rent_amount, rent_due_date required' });
    }
    const openingArrears = Number(arrears || 0);
    const openingAdvance = Number(opening_advance_rent || 0);
    if (openingArrears > 0 && openingAdvance > 0) {
      return res.status(400).json({ error: 'A tenant cannot have both Opening Arrears and Opening Advance Rent at the same time.' });
    }
    const house = await store.getHouse(house_id);
    if (!house) return res.status(404).json({ error: 'House not found' });
    const tenantsList = await store.listTenants();
    const existing = tenantsList.find((t) => t.tenant_code === tenant_code);
    if (existing) return res.status(409).json({ error: 'Tenant code already exists' });
    const tenant = await store.createTenant({
      name,
      phone_number,
      national_id,
      tenant_code,
      property_name,
      unit_label,
      house_id,
      rent_amount,
      deposit_amount,
      garbage_fee_amount,
      water_charge_amount,
      arrears: openingArrears,
      opening_advance_rent: openingAdvance,
      agreement_charge,
      agreement_paid,
      rent_due_date,
      rent_due_time,
      status,
    });
    await store.logAudit({
      actor: req.user?.username,
      action: 'tenant_created',
      entityType: 'tenant',
      entityId: tenant.tenant_code,
      details: { opening_arrears: openingArrears, opening_advance_rent: openingAdvance },
    });
    // Trigger QR-linked WhatsApp welcome notification (non-blocking)
    try {
      const notifEngine = require('../whatsapp/NotificationEngine');
      const sm = require('../whatsapp/session-manager');
      const engine = new notifEngine(sm);
      engine.trigger('tenant_created', { tenant }).catch(() => {});
    } catch (_) {}
    res.status(201).json({ tenant });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create tenant' });
  }
});

router.put('/:id', async (req, res) => {
  try {
    // The unit code permanently anchors every tenancy of this unit — never
    // allow it to change (changing it would relink the whole financial history).
    if (req.body.tenant_code !== undefined && String(req.body.tenant_code) !== String(req.params.id)) {
      return res.status(400).json({ error: "Unit/tenant code cannot be changed — it permanently anchors this tenancy's records." });
    }
    const allowed = [
      'name',
      'phone_number',
      'national_id',
      'tenant_code',
      'property_name',
      'unit_label',
      'house_id',
      'rent_amount',
      'deposit_amount',
      'deposit_paid',
      'guardian_name',
      'guardian_id',
      'guardian_phone',
      'guardian_relationship',
      'arrears',
      'arrears_manually_set',
      'garbage_fee_amount',
      'garbage_fee_paid',
      'water_charge_amount',
      'water_charge_paid',
      'move_in_date',
      'move_out_date',
      'notice_to_vacate_date',
      'exit_reason',
      'rent_due_date',
      'rent_due_time',
      'status',
      'opening_advance_rent',
      'agreement_charge',
      'agreement_paid',
    ];
    const patch = {};
    for (const k of allowed) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
    }
    if (patch.house_id !== undefined && patch.house_id !== null && patch.house_id !== '') {
      const house = await store.getHouse(patch.house_id);
      if (!house) return res.status(404).json({ error: 'House not found' });
    }

    // Advanced Rent (opening_advance_rent) is freely editable like Opening Balance -
    // administrators may enter, increase, reduce, correct or clear it at any time
    // (the old "record once then lock" protection is removed). The value commits on
    // Save and re-seeds the advance pools so the running balance reflects the edit.
    let advanceEdited = false;
    if (req.body.opening_advance_rent !== undefined) {
      const existingTenant = await store.getTenant(req.params.id);
      if (!existingTenant) return res.status(404).json({ error: 'Tenant not found' });
      const currentAdvance = Number(existingTenant.opening_advance_rent || 0);
      const newAdvance = Number(req.body.opening_advance_rent || 0);
      if (newAdvance !== currentAdvance) {
        if (newAdvance > 0) {
          const seeded = await store.seedOpeningAdvance(req.params.id, newAdvance);
          if (!seeded) return res.status(400).json({ error: 'Failed to apply opening advance rent. Make sure the rent amount is set.' });
        } else {
          // Cleared - reset the advance pools so no stale credit remains.
          await store.updateTenant(req.params.id, { advance_rent_until: null, advance_rent_balance: 0 });
        }
        patch.opening_advance_rent = newAdvance;
        try {
          await store.logAudit({
            actor: req.user ? req.user.username : 'system',
            action: 'opening_advance_edited',
            entityType: 'tenant',
            entityId: req.params.id,
            details: { from: currentAdvance, to: newAdvance, via: 'edit' },
          });
        } catch (auditErr) { /* non-fatal */ }
        advanceEdited = true;
      } else {
        delete patch.opening_advance_rent;
      }
    }

    const tenant = await store.updateTenant(req.params.id, patch);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    // SYSTEM RULE (2026-11-05, B30): once an advance/overpayment is edited -
    // corrected, removed or adjusted - every dependent calculation must reflect
    // it immediately. Re-derive rent_paid_this_month / status / balances from
    // the transaction history so the change reaches the tenant dashboard,
    // statement, rollover and reports at once (a utilized credit that was
    // merely hidden in the slot used to linger as phantom rent-paid and get
    // deducted again).
    if (advanceEdited) {
      try {
        await store.reconcileTenant(req.params.id);
      } catch (reErr) { /* non-fatal - counters stay as written */ }
    }
    res.json({ tenant });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update tenant' });
  }
});

router.patch('/:id/deposit', async (req, res) => {
  try {
    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    const depositAmount = Number(tenant.deposit_amount || 0);
    if (depositAmount <= 0) return res.status(400).json({ error: 'No deposit amount set for this tenant' });
    const newDepositPaid = Number(tenant.deposit_paid) >= depositAmount ? 0 : depositAmount;
    const updated = await store.updateTenant(req.params.id, { deposit_paid: newDepositPaid });
    res.json({ tenant: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to toggle deposit' });
  }
});

router.patch('/:id/vacant', async (req, res) => {
  try {
    // Lifecycle-aware vacate: snapshots the tenancy into the permanent archive
    // and closes the account. Financials are NOT reset here — they reset only
    // when the unit is occupied by a new tenant (Mark Occupied).
    const { exit_invoice_id, move_out_date, reason, archived_by } = req.body || {};
    const result = await store.vacateTenancy(req.params.id, {
      exit_invoice_id,
      move_out_date,
      reason,
      archived_by: archived_by || req.user?.username,
    });
    if (result && result.error) {
      return res.status(409).json({ error: result.error, code: result.code });
    }
    if (!result) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ tenant: result.tenant, archive: result.archive });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark unit as vacant: ' + err.message });
  }
});

router.post('/:id/notice-to-vacate', async (req, res) => {
  try {
    const { notice_date, reason } = req.body || {};
    if (!notice_date) {
      return res.status(400).json({ error: 'notice_date required' });
    }
    const tenant = await store.recordNoticeToVacate(req.params.id, notice_date, reason || null);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ tenant });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record notice to vacate: ' + err.message });
  }
});

router.post('/:id/occupy', async (req, res) => {
  try {
    // Mark Occupied: clears the previous tenancy's live financial rows (kept in
    // the archive) and registers the new tenant on the same unit code.
    const {
      name, phone_number, national_id, rent_amount, deposit_amount,
      garbage_fee_amount, water_charge_amount, move_in_date, rent_due_date,
      rent_due_time, opening_advance_rent, arrears,
      guardian_name, guardian_id, guardian_phone, guardian_relationship,
      standard_monthly_rent, first_billing_method, first_billing_charge,
      first_billing_reason, first_billing_days,
    } = req.body || {};
    if (!name || !phone_number || !rent_due_date || rent_amount == null) {
      return res.status(400).json({ error: 'name, phone_number, rent_amount, rent_due_date required' });
    }
    const clientTxnId = req.body?.client_txn_id || null;
    const moveInDate = move_in_date || new Date().toISOString().slice(0, 10);
    // Offline move-in safety (Phase 3) — checked BEFORE the destructive reset:
    // - same move-in uploaded twice → idempotent success (already applied).
    // - unit now actively occupied by someone else → 409 + manager conflict.
    // Online calls (no client_txn_id) keep the existing overwrite behaviour.
    if (clientTxnId) {
      const current = await store.getTenant(req.params.id);
      if (!current) return res.status(404).json({ error: 'Tenant not found' });
      const sameIdentity =
        current.status === 'Active' &&
        String(current.name || '') === String(name || '') &&
        String(current.phone_number || '') === String(phone_number || '') &&
        String(current.move_in_date || '') === String(moveInDate);
      if (sameIdentity) {
        return res.status(201).json({ tenant: current, already_synced: true });
      }
      if (current.status === 'Active' && (current.name || current.phone_number)) {
        await store.recordSyncConflict({
          clientTxnId,
          opType: 'tenant_occupy',
          tenantCode: current.tenant_code,
          summary: { name, phone_number, move_in_date: moveInDate, rent_amount: Number(rent_amount) || 0 },
          reason: `Unit is already actively occupied by ${current.name || 'another tenant'} (moved in ${current.move_in_date || 'unknown date'}). The offline move-in for ${name} was NOT applied.`,
          existingRef: {
            tenant_name: current.name,
            phone_number: current.phone_number,
            move_in_date: current.move_in_date,
            status: current.status,
          },
        }).catch(() => {});
        return res.status(409).json({
          error: 'Unit already occupied',
          message: `Move-in rejected: unit is already occupied by ${current.name || 'another tenant'}. A manager must review this conflict.`,
          conflict: true,
          existing_ref: { tenant_name: current.name, move_in_date: current.move_in_date },
        });
      }
    }
    const tenant = await store.resetTenancyFinancials(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const openingArrears = Number(arrears || 0);
    const openingAdvance = Number(opening_advance_rent || 0);
    if (openingArrears > 0 && openingAdvance > 0) {
      return res.status(400).json({ error: 'A tenant cannot have both Opening Arrears and Opening Advance Rent at the same time.' });
    }

    const stdRent = standard_monthly_rent != null ? Number(standard_monthly_rent) : Number(rent_amount);
    const firstCharge = first_billing_charge != null ? Number(first_billing_charge) : null;

    const updated = await store.updateTenant(req.params.id, {
      name,
      phone_number,
      national_id: national_id || null,
      guardian_name: guardian_name || null,
      guardian_id: guardian_id || null,
      guardian_phone: guardian_phone || null,
      guardian_relationship: guardian_relationship || null,
      rent_amount: Number(rent_amount) || 0,
      standard_monthly_rent: stdRent,
      first_billing_method: first_billing_method || null,
      first_billing_charge: firstCharge,
      first_billing_reason: first_billing_reason || null,
      first_billing_days: first_billing_days ? Number(first_billing_days) : null,
      deposit_amount: Number(deposit_amount) || 0,
      garbage_fee_amount: Number(garbage_fee_amount) || 0,
      water_charge_amount: Number(water_charge_amount) || 0,
      move_in_date: move_in_date || new Date().toISOString().slice(0, 10),
      rent_due_date,
      rent_due_time: rent_due_time || '23:59:00',
      status: 'Active',
      arrears: openingArrears,
      opening_advance_rent: openingAdvance,
    });

    if (openingAdvance > 0) {
      await store.seedOpeningAdvance(req.params.id, openingAdvance);
    }

    await store.logAudit({
      actor: req.user?.username,
      action: 'tenancy_started',
      entityType: 'tenant',
      entityId: req.params.id,
      details: {
        name,
        move_in_date: move_in_date || null,
        rent_amount: Number(rent_amount) || 0,
        standard_monthly_rent: stdRent,
        first_billing_method: first_billing_method || null,
        first_billing_charge: firstCharge,
        deposit_amount: Number(deposit_amount) || 0,
        guardian_name: guardian_name || null,
        opening_arrears: openingArrears,
        opening_advance_rent: openingAdvance,
      },
    });

    const fresh = await store.getTenant(req.params.id);
    res.status(201).json({ tenant: fresh });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark unit as occupied: ' + err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const result = await store.deleteTenant(req.params.id, req.user?.username);
    if (result && result.error) {
      return res.status(409).json({ error: result.error, code: result.code });
    }
    if (result && result.archived) {
      // Deletion of a real tenant = complete tenancy archived (never destroyed).
      return res.json({ success: true, archived: true, archive_id: result.archive_id, message: result.message });
    }
    if (!result) {
      return res.status(404).json({ error: 'Tenant not found' });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete tenant' });
  }
});

router.post('/import', async (req, res) => {
  try {
    const { file_base64, house_id } = req.body;
    if (!file_base64) return res.status(400).json({ error: 'No file provided' });

    const base64Data = file_base64.replace(/^data:.*?;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const worksheet = workbook.worksheets[0];

    const rawHouses = await store.listHouses({});
    const houseMap = new Map();
    for (const h of rawHouses) {
      houseMap.set(h.house_name.toLowerCase().trim(), h.id); // paybill_number
    }

    const today = new Date();
    const defaultDueDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-05`;

    let successCount = 0;
    let skipCount = 0;
    const errors = [];

    const rowCount = worksheet.rowCount;
    if (rowCount < 2) return res.status(400).json({ error: 'Spreadsheet seems empty' });

    let headerRowIdx = 1;
    let hIdx = -1, nIdx = -1, pIdx = -1, tIdx = -1;
    for (let r = 1; r <= Math.min(rowCount, 5); r++) {
      const rowValues = Array.from(worksheet.getRow(r).values || []);
      const headers = rowValues.map(v => String(v || '').toLowerCase().trim());
      
      nIdx = headers.findIndex(v => v && (v.includes('client') || v.includes('name')));
      tIdx = headers.findIndex(v => v && (v.includes('tenant') || v.includes('unit') || v.includes('code')));
      pIdx = headers.findIndex(v => v && (v.includes('phone') || v.includes('whatsapp')));
      
      if (nIdx !== -1 && tIdx !== -1 && pIdx !== -1) {
        headerRowIdx = r;
        hIdx = headers.findIndex(v => v && v.includes('house'));
        break;
      }
    }

    if (nIdx === -1 || tIdx === -1 || pIdx === -1) {
      return res.status(400).json({ error: 'Missing required columns. Please ensure headers have "name", "phone", and "tenant"' });
    }

    let fallbackHouseId = house_id;
    if (hIdx === -1 && !fallbackHouseId) {
      const cellA1 = String(worksheet.getCell('A1').value || '').trim();
      const matchedHouse = rawHouses.find(h => cellA1.toLowerCase().includes(h.house_name.toLowerCase().trim()));
      if (matchedHouse) {
        fallbackHouseId = matchedHouse.id;
      } else {
        return res.status(400).json({ error: 'Spreadsheet lacks a House column. Try importing from a specific House Dashboard.' });
      }
    }

    for (let i = headerRowIdx + 1; i <= rowCount; i++) {
      const row = worksheet.getRow(i);
      const houseName = hIdx !== -1 ? String(row.getCell(hIdx).value || '').trim() : '';
      const clientName = String(row.getCell(nIdx).value || '').trim();
      let phone = String(row.getCell(pIdx).value || '').trim();
      const tenantCode = String(row.getCell(tIdx).value || '').trim();

      if (!clientName || !phone || !tenantCode) continue;

      let finalHouseId = fallbackHouseId;
      if (houseName) {
        finalHouseId = houseMap.get(houseName.toLowerCase());
        if (!finalHouseId) {
          skipCount++;
          errors.push(`Row ${i}: House "${houseName}" not found. Skipped.`);
          continue;
        }
      }

      phone = phone.replace(/[^0-9]/g, '');
      if (phone.startsWith('0')) {
        phone = '254' + phone.slice(1);
      } else if (!phone.startsWith('254')) {
        phone = '254' + phone;
      }

      const existing = await store.getTenant(tenantCode);
      if (existing) {
        skipCount++;
        errors.push(`Row ${i}: Tenant code "${tenantCode}" already exists. Skipped.`);
        continue;
      }

      await store.createTenant({
        tenant_code: tenantCode,
        name: clientName,
        phone_number: phone,
        house_id: finalHouseId,
        rent_amount: 0,
        rent_due_date: defaultDueDate,
        status: 'Active'
      });
      successCount++;
    }

    res.json({ success: true, successCount, skipCount, errors });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Import failed: ' + err.message });
  }
});

router.get('/:id/profile', async (req, res) => {
  try {
    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const house = tenant.house_id ? await store.getHouse(tenant.house_id) : null;
    const allPayments = await store.listPayments();
    // The tenant's own live rows PLUS deposit rows allocated to them (exit
    // cancellation / unit transfer keep the ORIGINAL deposit payment identity
    // attached to the tenant via the allocation columns).
    const payments = allPayments
      .filter(p => (p.tenant_code === tenant.tenant_code && (p.tenancy_id == null)) || p.allocation_tenant_code === tenant.tenant_code)
      .slice(0, 50);
    // DEPOSIT REFUND UTILIZATION entries — internal allocations of an
    // existing deposit refund (never cash) — shown in the tenant's Payment
    // History with their own internal reference + receipt.
    try {
      const utilRows = await store.listDepositRefundUtilizations({ tenantCode: tenant.tenant_code });
      for (const u of utilRows) {
        const isSdu = u.settlement_mode === 'security_deposit_utilization';
        const isSource = u.original_tenant_code === tenant.tenant_code;
        payments.push({
          id: isSdu && u.receipt_document_id ? `sdu:${u.receipt_document_id}` : `dru-${u.id}`,
          kind: isSdu ? 'security_deposit_utilization' : 'deposit_refund_utilization',
          direction: isSource ? 'source' : 'destination',
          payment_type: isSdu ? 'security_deposit_utilization' : 'deposit_refund_utilization',
          status: 'Approved',
          amount: Number(u.amount_utilized || 0),
          payment_date: u.utilization_date instanceof Date
            ? `${u.utilization_date.getFullYear()}-${String(u.utilization_date.getMonth() + 1).padStart(2, '0')}-${String(u.utilization_date.getDate()).padStart(2, '0')}`
            : String(u.utilization_date || '').slice(0, 10),
          receipt_number: isSdu ? (u.receipt_number || u.utilization_ref) : u.utilization_ref,
          mpesa_reference: u.original_deposit_reference || null,
          notes: isSdu
            ? `${isSource ? 'REFUNDED – VIA DEPOSIT UTILIZATION' : 'SECURITY DEPOSIT UTILIZATION RECEIVED'} — ${u.source_unit || u.original_tenant_code} → ${u.destination_unit || u.destination_tenant_code} · ${u.settlement_label || ''} (internal allocation, not cash)`
            : `Deposit refund utilization — ${u.source_unit || u.original_tenant_code} → ${u.destination_unit || u.destination_tenant_code} (internal allocation, not cash)`,
          settlement_status: u.settlement_mode === 'security_deposit_utilization'
            ? (Number(u.remaining_outstanding || 0) <= 0 ? 'FULLY PAID' : 'PARTIALLY PAID')
            : null,
          receipt_document_id: u.receipt_document_id || null,
          tenant_name: tenant.name,
          tenant_code: tenant.tenant_code,
        });
      }
    } catch (_) { /* utilizations are additive — never block the profile */ }

    const approvedPayments = payments.filter(p => p.status === 'Approved');
    const approvedRentPayments = approvedPayments.filter(p => !p.payment_type || p.payment_type === 'rent');
    const approvedDepositPayments = approvedPayments.filter(p => p.payment_type === 'deposit');
    const pendingPayments = payments.filter(p => p.status === 'Pending');

    const totalPaid = approvedRentPayments.reduce((sum, p) => sum + Number(p.amount), 0);
    const pendingAmount = pendingPayments.reduce((sum, p) => sum + Number(p.amount), 0);
    const rentAmount = Number(tenant.rent_amount || 0);
    const arrears = Number(tenant.arrears || 0);
    const rentPaidThisMonth = Number(tenant.rent_paid_this_month || 0);
    const remainingRentForMonth = Math.max(0, rentAmount - rentPaidThisMonth);
    const penaltiesOutstanding = await store.getOutstandingPenalties(tenant.tenant_code);
    const penaltyOnly = await store.getOutstandingPenalties(tenant.tenant_code, 'penalty');
    const maintenanceOutstanding = await store.getOutstandingPenalties(tenant.tenant_code, 'maintenance');
    const otherOutstanding = await store.getOutstandingPenalties(tenant.tenant_code, 'other');

    // Get maintenance charges from work orders for this tenant
    const { pool } = require('../config/database');
    const mcRes = await pool.query(
      `SELECT mc.*, wo.wo_number AS wo_number_ref
       FROM maintenance_charges mc
       LEFT JOIN work_orders wo ON mc.work_order_id = wo.id
       WHERE mc.tenant_code = $1 AND mc.tenancy_id IS NULL
       ORDER BY mc.created_at DESC LIMIT 20`,
      [tenant.tenant_code]
    );
    const maintenanceCharges = mcRes.rows;
    const depositAmount = Number(tenant.deposit_amount || 0);
    const depositPaid = Number(tenant.deposit_paid || 0);
    const garbageFeeAmount = Number(tenant.garbage_fee_amount || 0);
    const garbageFeePaid = Number(tenant.garbage_fee_paid || 0);
    const garbageShortfall = Math.max(0, garbageFeeAmount - garbageFeePaid);
    const waterChargeAmount = Number(tenant.water_charge_amount || 0);
    const waterChargePaid = Number(tenant.water_charge_paid || 0);
    const waterShortfall = Math.max(0, waterChargeAmount - waterChargePaid);
    const depositShortfall = Math.max(0, depositAmount - depositPaid);
    const baseBalance = arrears + remainingRentForMonth + penaltiesOutstanding + garbageShortfall + waterShortfall;
    const profilePeriod = String(req.query.period || new Date().toISOString().slice(0, 7)).slice(0, 7);
    const finalContext = await store.getFinalOutstandingContext(tenant, {
      period: profilePeriod,
      penalties: penaltiesOutstanding,
    });
    const balance = finalContext ? finalContext.final_outstanding : baseBalance;

    const currentMonth = new Date().toISOString().slice(0, 7);
    const currentMonthPaid = approvedRentPayments
      .filter(p => p.payment_date && p.payment_date.startsWith(currentMonth))
      .reduce((sum, p) => sum + Number(p.amount), 0);

    let paymentStatus = 'Not Paid';
    if (finalContext?.status === 'PAID') paymentStatus = 'Fully Paid';
    else if (finalContext?.status === 'PARTIAL') paymentStatus = 'Partial';
    else if (rentPaidThisMonth >= rentAmount && rentAmount > 0) paymentStatus = 'Fully Paid';
    else if (rentPaidThisMonth > 0) paymentStatus = 'Partial';
    else if (arrears > 0) paymentStatus = 'Arrears';
    const paymentPercent = rentAmount > 0 ? Math.round((rentPaidThisMonth / rentAmount) * 100) : 0;

    // ORIGINAL deposit payment identity (transaction code / receipt / date) —
    // permanently linked to the TENANT across exit cancellations, deposit
    // restorations and unit transfers (never regenerated).
    const depositPayment = await store.getDepositPaymentFor(tenant.tenant_code).catch(() => null);
    // Reminders must not subtract a future advance a second time when a signed
    // management correction already put it into rent_paid_this_month.
    const countersAuthoritative = await store.countersAuthoritativeForCycle(tenant, tenant.rent_due_date);
    const paidUpTo = await store.getRentPaidUpTo(tenant.tenant_code).catch(() => null);

    res.json({
      tenant,
      house,
      payments,
      totalPaid,
      pendingAmount,
      summary: {
        payment_status: paymentStatus,
        balance_status: finalContext?.status || null,
        payment_percent: paymentPercent,
        balance,
        balance_before_correction: baseBalance,
        final_outstanding_context: finalContext,
        arrears,
        rent_amount: rentAmount,
        rent_paid_this_month: rentPaidThisMonth,
        remaining_rent_for_month: remainingRentForMonth,
        penalties_outstanding: penaltiesOutstanding,
        penalty_outstanding: penaltyOnly,
        maintenance_outstanding: maintenanceOutstanding,
        other_charges_outstanding: otherOutstanding,
        total_paid: totalPaid,
        total_pending: pendingAmount,
        payment_count: payments.length,
        deposit_amount: depositAmount,
        deposit_paid: depositPaid,
        deposit_shortfall: depositShortfall,
        deposit_status: depositAmount > 0 ? (depositPaid >= depositAmount ? 'Paid' : 'Unpaid') : 'N/A',
        deposit_reference: depositPayment ? {
          code: depositPayment.mpesa_reference || null,
          receipt_number: depositPayment.receipt_number || null,
          payment_date: depositPayment.payment_date_text || (depositPayment.payment_date ? String(depositPayment.payment_date).slice(0, 10) : null),
          amount: Number(depositPayment.amount || 0),
        } : null,
        garbage_fee_amount: garbageFeeAmount,
        garbage_fee_paid: garbageFeePaid,
        garbage_fee_shortfall: garbageShortfall,
        garbage_fee_status: garbageFeeAmount > 0 ? (garbageFeePaid >= garbageFeeAmount ? 'Paid' : 'Unpaid') : 'N/A',
        water_charge_amount: waterChargeAmount,
        water_charge_paid: waterChargePaid,
        water_charge_shortfall: waterShortfall,
        water_charge_status: waterChargeAmount > 0 ? (waterChargePaid >= waterChargeAmount ? 'Paid' : 'N/A') : 'N/A',
        credit_balance: Number(tenant.credit_balance || 0),
        advance_rent_until: tenant.advance_rent_until || null,
        advance_rent_balance: Number(tenant.advance_rent_balance || 0),
        advance_coverage: paidUpTo?.advance_coverage || store.reconstructAdvanceCoverage(tenant),
        monthly_obligation: paidUpTo?.monthly_obligation ?? store.monthlyBillingObligation(tenant),
        obligation_breakdown: paidUpTo?.obligation_breakdown || store.monthlyChargeSlots(tenant),
        rent_paid_up_to: paidUpTo?.paid_up_to || null,
        rent_paid_up_to_month: paidUpTo?.paid_up_to_month || null,
        next_rent_due_from_paid_up_to: paidUpTo?.next_rent_due || null,
        rent_paid_up_to_details: paidUpTo || null,
        counters_authoritative: countersAuthoritative,
        advance_in_counters: countersAuthoritative ? Number(tenant.advance_rent_balance || 0) : 0,
      },
      maintenanceCharges,
      overpayment_consolidation: await store.getOverpaymentConsolidation(tenant.tenant_code).catch(() => null),
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load tenant profile: ' + err.message });
  }
});

router.post('/:id/send-message', async (req, res) => {
  try {
    const { message, client_txn_id, channel } = req.body;
    if (!message) {
      return res.status(400).json({ error: 'message required' });
    }
    // Delivery channel: whatsapp (default) | sms | both.
    const chan = ['whatsapp', 'sms', 'both'].includes(channel) ? channel : 'whatsapp';
    const wantsWa = chan === 'whatsapp' || chan === 'both';
    const wantsSms = chan === 'sms' || chan === 'both';

    // Idempotent replay: an offline notice already delivered on sync.
    if (client_txn_id) {
      const replay = await store.findMessageByClientTxnId(client_txn_id);
      if (replay) {
        return res.json({ success: true, channel: chan, whatsapp: { status: replay.status || 'Sent' }, already_synced: true });
      }
    }
    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const whatsapp = require('../config/whatsapp');
    const { normalizePhone } = require('../whatsapp/phone');
    const smsService = require('../services/smsBytewave');

    const wa = { status: 'Skipped', failureReason: null, whatsappMessageId: null };
    if (wantsWa) {
      let status = 'Sent';
      let failureReason = null;
      let whatsappMessageId = null;
      try {
        const result = await whatsapp.sendTextMessage(tenant.phone_number, message);
        status = result.status;
        whatsappMessageId = result.messageId;
        failureReason = result.failureReason || (result.status === 'Failed' ? 'ack_error' : null);
      } catch (err) {
        status = 'Failed';
        failureReason = err.message;
      }
      wa.status = status;
      wa.failureReason = failureReason;
      wa.whatsappMessageId = whatsappMessageId;
      await store.logMessage({
        tenantId: tenant.id,
        messageType: 'Custom Message',
        messageBody: message,
        status,
        whatsappMessageId,
        failureReason,
        clientTxnId: client_txn_id || null,
      });
    }

    const sms = { status: 'Skipped', failureReason: null };
    if (wantsSms) {
      // SMS not configured at all and it is the ONLY channel -> clear 400.
      let settings = null;
      try { settings = await smsService.getSmsSettings(); } catch (_) { settings = null; }
      if (!settings || !settings.api_token) {
        if (chan === 'sms') {
          return res.status(400).json({ error: 'SMS is not configured — save the SMS API token in SMS Settings first.' });
        }
        sms.status = 'Failed';
        sms.failureReason = 'SMS not configured (save the SMS API token in SMS Settings)';
      } else {
        try {
          const to = normalizePhone(tenant.phone_number);
          const result = await smsService.sendSms({ to, message });
          sms.status = 'Sent';
          sms.smsId = (result && result.data && (result.data.uid || result.data.id)) || null;
        } catch (err) {
          sms.status = 'Failed';
          sms.failureReason = err.message || 'SMS send failed';
        }
        // SMS history (visible in the SMS tab of Messages — type starts with 'SMS')
        await store.logMessage({
          tenantId: tenant.id,
          messageType: 'SMS Custom Message',
          messageBody: message,
          status: sms.status,
          whatsappMessageId: sms.smsId || null,
          failureReason: sms.failureReason,
          clientTxnId: client_txn_id || null,
        });
      }
    }

    const requested = [wantsWa ? wa : null, wantsSms ? sms : null].filter(Boolean);
    const anyFailed = requested.some((c) => c.status === 'Failed');
    const allSent = requested.every((c) => c.status === 'Sent');
    if (!allSent && requested.every((c) => c.status === 'Failed')) {
      return res.status(502).json({
        error: `All channels failed: ${requested.map((c) => `${c.status}${c.failureReason ? ' (' + c.failureReason + ')' : ''}`).join('; ')}`,
        channel: chan, whatsapp: wa, sms,
      });
    }
    res.json({ success: allSent, channel: chan, whatsapp: wa, sms });
  } catch (err) {
    if (err && err.code === '23505' && req.body?.client_txn_id) {
      try {
        const replay = await store.findMessageByClientTxnId(req.body.client_txn_id);
        if (replay) {
          return res.json({ success: true, whatsapp: { status: replay.status || 'Sent' }, already_synced: true });
        }
      } catch (_) {}
    }
    res.status(500).json({ error: 'Failed to send message: ' + err.message });
  }
});

router.post('/:id/resolve-overpayment', async (req, res) => {
  try {
    const { payment_id, choice, overpayment, months } = req.body;
    if (!payment_id || !['advance_rent', 'credit_balance'].includes(choice)) {
      return res.status(400).json({ error: 'payment_id and choice (advance_rent|credit_balance) required' });
    }

    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const payment = await store.findPaymentById(payment_id);
    if (!payment) return res.status(404).json({ error: 'Payment not found' });

    const numOverpayment = Number(req.body.overpayment || 0) > 0
      ? Number(req.body.overpayment)
      : Number(payment.overpayment_amount || 0);
    if (numOverpayment <= 0) return res.status(400).json({ error: 'overpayment amount required' });

    let result;
    let messageBody;

    if (choice === 'advance_rent') {
      result = await store.allocateAdvanceRent(tenant.tenant_code, numOverpayment, months, payment_id);
      messageBody = buildAdvanceRentConfirmation(tenant, payment, result);
    } else {
      result = await store.allocateCreditBalance(tenant.tenant_code, numOverpayment);
      const updatedTenant = await store.getTenant(tenant.tenant_code);
      messageBody = buildCreditBalanceConfirmation(updatedTenant, payment, numOverpayment, result);
    }

    await store.logAudit({
      actor: req.user?.username,
      action: 'overpayment_resolved',
      entityType: 'tenant',
      entityId: tenant.tenant_code,
      details: { payment_id, choice, overpayment: numOverpayment, months: months || null },
    });

    const updatedTenant = await store.getTenant(tenant.tenant_code);

    // Allocation saved → regenerate the payment's receipt PDF in place (same
    // template, branding and receipt number) so the downloadable receipt
    // confirms the future billing periods credited, or the credit balance.
    const receiptDoc = await generateResolutionReceipt(
      updatedTenant,
      payment,
      choice === 'advance_rent'
        ? { type: 'advance_rent', months: (result && result.allocation) || [] }
        : { type: 'credit_balance', creditedAmount: numOverpayment }
    );

    // Actually SEND the resolution confirmation (previously it was only
    // built and returned — the tenant never received anything).
    const { sendCustomText } = require('../services/messages');
    const wa = await sendCustomText(
      updatedTenant,
      messageBody,
      choice === 'advance_rent' ? 'Advance Rent Confirmation' : 'Credit Balance Confirmation'
    );
    res.json({
      success: true,
      tenant: updatedTenant,
      choice,
      result,
      messageBody,
      whatsapp: wa,
      receipt: receiptDoc ? { id: receiptDoc.id, doc_number: receiptDoc.doc_number, filename: receiptDoc.filename } : null,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to resolve overpayment: ' + err.message });
  }
});

router.post('/:id/apply-credit', async (req, res) => {
  try {
    const { target, amount, reason } = req.body;
    const numAmount = Number(amount);
    if (!target || !numAmount || numAmount <= 0) {
      return res.status(400).json({ error: 'target and positive amount required' });
    }

    const result = await store.applyCreditBalance(req.params.id, numAmount, target, {
      reason: reason || null,
      actor: req.user?.username || null,
    });
    if (!result) {
      return res.status(400).json({ error: 'Insufficient credit balance or invalid target' });
    }

    await store.logAudit({
      actor: req.user?.username,
      action: 'credit_applied',
      entityType: 'tenant',
      entityId: req.params.id,
      details: { target, amount: numAmount, reason: reason || null },
    });

    const updatedTenant = await store.getTenant(req.params.id);
    res.json({ success: true, tenant: updatedTenant, result });
  } catch (err) {
    res.status(500).json({ error: 'Failed to apply credit: ' + err.message });
  }
});

// Deposit-to-Rent Authorization
router.get('/:id/deposit-preview', async (req, res) => {
  try {
    const billingPeriod = req.query.billing_period;
    if (!billingPeriod) return res.status(400).json({ error: 'billing_period required' });
    const preview = await store.getDepositApplicationPreview(req.params.id, billingPeriod);
    if (!preview) return res.status(404).json({ error: 'Tenant not found' });
    res.json({ preview });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get preview: ' + err.message });
  }
});

router.post('/:id/apply-deposit', async (req, res) => {
  try {
    const { amount, billing_period, reason, write_off_amount } = req.body;
    if (!amount || !billing_period) {
      return res.status(400).json({ error: 'amount and billing_period required' });
    }
    const authorizedBy = req.user?.username || 'System';
    const application = await store.applyDepositToRent(
      req.params.id, Number(amount), billing_period, authorizedBy, reason || null, Number(write_off_amount || 0)
    );
    const tenant = await store.getTenant(req.params.id);
    res.json({ success: true, application, tenant });
  } catch (err) {
    res.status(500).json({ error: 'Failed to apply deposit: ' + err.message });
  }
});

router.post('/:id/record-loss', async (req, res) => {
  try {
    const { amount, billing_period, reason } = req.body;
    if (!amount || !billing_period) {
      return res.status(400).json({ error: 'amount and billing_period required' });
    }
    const authorizedBy = req.user?.username || 'System';
    const loss = await store.recordRentLoss(req.params.id, Number(amount), billing_period, authorizedBy, reason || null);
    res.json({ success: true, loss });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record loss: ' + err.message });
  }
});

router.get('/:id/deposit-applications', async (req, res) => {
  try {
    const apps = await store.getDepositApplications(req.params.id);
    res.json({ applications: apps });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list applications: ' + err.message });
  }
});

// ─── Signed tenancy agreements (Supabase Storage, per-tenant isolated) ─────

router.get('/:id/agreements', async (req, res) => {
  try {
    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    const result = await query(
      `SELECT id, tenant_code, filename, mimetype, size_bytes, uploaded_by, created_at
       FROM tenancy_agreements WHERE tenant_code = $1 ORDER BY created_at DESC`,
      [tenant.tenant_code]
    );
    res.json({ agreements: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list agreements' });
  }
});

router.post('/:id/agreements', (req, res) => {
  agreementUpload.single('file')(req, res, async (uploadErr) => {
    try {
      if (uploadErr) {
        const tooBig = uploadErr.code === 'LIMIT_FILE_SIZE';
        return res.status(tooBig ? 413 : 400).json({
          error: tooBig ? 'File exceeds the 12 MB limit' : 'Upload failed: ' + uploadErr.message,
        });
      }
      const tenant = await store.getTenant(req.params.id);
      if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ error: 'Attach a PDF, JPG or PNG file' });
      }
      const stored = await agreements.uploadAgreement({
        tenantCode: tenant.tenant_code,
        buffer: req.file.buffer,
        mimetype: req.file.mimetype,
        originalName: req.file.originalname,
      });
      const saved = await query(
        `INSERT INTO tenancy_agreements (tenant_code, file_path, filename, mimetype, size_bytes, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, tenant_code, filename, mimetype, size_bytes, uploaded_by, created_at`,
        [
          tenant.tenant_code, stored.path,
          String(req.file.originalname || 'agreement').slice(0, 255),
          stored.mimetype, stored.size,
          req.user?.username || null,
        ]
      );
      res.status(201).json({ agreement: saved.rows[0] });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to upload agreement' });
    }
  });
});

router.get('/:id/agreements/:agreementId/preview', async (req, res) => {
  try {
    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    const { row, error, status } = await getAgreementOwned(tenant.tenant_code, req.params.agreementId);
    if (error) return res.status(status).json({ error });
    const url = await agreements.signedPreviewUrl(row.file_path);
    res.json({ url, filename: row.filename, mimetype: row.mimetype, expires_in: agreements.PREVIEW_TTL_SECONDS });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create preview link' });
  }
});

router.delete('/:id/agreements/:agreementId', async (req, res) => {
  try {
    const tenant = await store.getTenant(req.params.id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    const { row, error, status } = await getAgreementOwned(tenant.tenant_code, req.params.agreementId);
    if (error) return res.status(status).json({ error });
    try {
      await agreements.deleteAgreementFile(row.file_path);
    } catch (storageErr) {
      console.error('[Agreements] bucket delete failed:', storageErr.message);
    }
    await query('DELETE FROM tenancy_agreements WHERE id = $1', [row.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete agreement' });
  }
});

module.exports = router;
