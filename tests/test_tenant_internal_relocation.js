/**
 * INTERNAL RELOCATION / TRANSFER UNIT — scoped suite.
 * Fixtures: house 999958 ("ZZREL House"), 999959 ("ZZREL House 2"), tenants ZZREL-*.
 * Run: node tests/test_tenant_internal_relocation.js
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const relocation = require('../backend/services/tenantRelocation');

let pass = 0;
let fail = 0;
function check(cond, label) {
  if (cond) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label}`); }
}

async function cleanup() {
  const codes = ['ZZREL-A1', 'ZZREL-B1', 'ZZREL-C1'];
  const stepRun = async (sql, params) => { try { await query(sql, params); } catch (_) {} };
  await stepRun(`DELETE FROM tenant_relocation_entries WHERE relocation_id IN (SELECT id FROM tenant_relocations WHERE tenant_code LIKE 'ZZREL%' OR destination_tenant_code LIKE 'ZZREL%')`);
  await stepRun(`DELETE FROM tenant_relocations WHERE tenant_code LIKE 'ZZREL%' OR destination_tenant_code LIKE 'ZZREL%'`);
  await stepRun(`DELETE FROM audit_log WHERE entity_id LIKE 'GEHPM-REL%' OR details LIKE '%ZZREL%'`);
  for (const t of ['payments', 'penalties', 'water_invoices', 'documents', 'message_logs', 'exit_invoices', 'deposit_refunds', 'tenancy_archive', 'tenancy_agreements', 'deposit_applications', 'credit_allocations']) {
    await stepRun(`DELETE FROM ${t} WHERE tenant_code = ANY($1)`, [codes]);
  }
  await stepRun(`DELETE FROM tenants WHERE tenant_code LIKE 'ZZREL%'`);
  await stepRun(`DELETE FROM houses WHERE paybill_number IN ('999958','999959')`);
}

async function setup() {
  await query(`INSERT INTO houses (paybill_number, house_name, total_units) VALUES ('999958','ZZREL House',3), ('999959','ZZREL House 2',1) ON CONFLICT DO NOTHING`);
  await store.createTenant({
    name: 'ZZREL Tenant', phone_number: '254700000001', tenant_code: 'ZZREL-A1', house_id: '999958',
    rent_amount: 10000, deposit_amount: 20000, rent_due_date: '2026-12-05', move_in_date: '2026-01-05',
  });
  await query(`UPDATE tenants SET deposit_paid = 20000 WHERE tenant_code = 'ZZREL-A1'`);
  await query(`INSERT INTO payments (tenant_code, amount, mpesa_reference, status, payment_date, payment_type, receipt_number, source)
               VALUES ('ZZREL-A1', 20000, 'ZZREL-DEP-REF-1', 'Approved', '2026-01-05', 'deposit', 'ZZREL-RCT-1', 'manual')`);
  await query(`INSERT INTO tenants (tenant_code, name, phone_number, house_paybill_number, property_name, rent_due_date, status, rent_amount)
               VALUES ('ZZREL-B1', '', '', '999958', 'ZZREL House', '2026-12-05', 'Vacant', 0)`);
  await query(`INSERT INTO tenants (tenant_code, name, phone_number, house_paybill_number, property_name, rent_due_date, status, rent_amount)
               VALUES ('ZZREL-C1', '', '', '999959', 'ZZREL House 2', '2026-12-05', 'Vacant', 0)`);
}

async function expectError(promise, fragment) {
  try { await promise; return false; }
  catch (err) { return new RegExp(fragment, 'i').test(err.message); }
}

async function run() {
  console.log('Setup');
  await cleanup();
  await setup();
  const before = await query(`SELECT COUNT(*)::int AS n FROM message_logs`);
  const msgBefore = before.rows[0].n;
  const src = await store.getTenant('ZZREL-A1');
  const tenantIdBefore = src.tenant_id;
  const tenancyIdBefore = src.active_tenancy_id;
  check(!!tenantIdBefore && !!tenancyIdBefore, 'source tenancy has immutable identity');

  console.log('Preview — deposit lower with excess');
  const body = {
    tenant_code: 'ZZREL-A1', destination_tenant_code: 'ZZREL-B1', effective_date: '2026-12-01',
    new_rent: 12000, new_deposit_required: 15000, additional_rent_payable: 0,
    additional_deposit_payable: 0, agreed_adjustment: 0,
    utilizations: [
      { action: 'ALLOCATE TO ADVANCE RENT', amount: 3000 },
      { action: 'REFUND TO TENANT', amount: 2000 },
    ],
    management_authorization: 'Approved by management', remarks: 'Unit move',
    idempotency_key: 'ZZREL-test-1',
  };
  const preview = await relocation.buildPreview(body);
  check(preview.deposit.excess === 5000, 'excess deposit computed (5000)');
  check(preview.balances.excess_remaining === 0, 'excess fully utilised in preview');
  check(preview.rent.difference === 2000, 'rent increase shown (+2000)');

  console.log('Guards');
  check(await expectError(relocation.executeRelocation({ ...body, confirm: false }, 'mgr'), 'not confirmed'), 'unconfirmed execution refused');
  check(await expectError(relocation.buildPreview({ ...body, utilizations: [{ action: 'ALLOCATE TO ADVANCE RENT', amount: 6000 }] }), 'exceeds'), 'over-allocation refused');
  check(await expectError(relocation.buildPreview({ ...body, destination_tenant_code: 'ZZREL-A1' }), 'DIFFERENT'), 'same-unit transfer refused');
  check(await expectError(relocation.buildPreview({ ...body, destination_tenant_code: 'ZZREL-C1' }), 'same property'), 'cross-property transfer refused');
  check(await expectError(relocation.buildPreview({ ...body, utilizations: [{ action: 'SOMETHING ELSE', amount: 1 }] }), 'Unknown excess'), 'unknown excess action refused');

  console.log('Execute');
  const result = await relocation.executeRelocation({ ...body, confirm: true, actor: 'mgr' }, 'mgr');
  check(result.replayed === false, 'first execution is not a replay');
  check(/^GEHPM-REL-/.test(result.relocation_ref), 'relocation reference generated');
  check(result.entries.length >= 5, `adjustment history recorded (${result.entries.length} entries)`);
  check(result.entries.every((e) => /^GEHPM-REL-ENT-/.test(e.entry_ref)), 'every entry has a reference');

  const a = await store.getTenant('ZZREL-A1');
  const b = await store.getTenant('ZZREL-B1');
  check(a.status === 'Vacant', 'previous unit released to VACANT');
  check(b.status === 'Active' && b.name === 'ZZREL Tenant', 'destination unit OCCUPIED by same tenant');
  check(b.tenant_id === tenantIdBefore && b.active_tenancy_id === tenancyIdBefore, 'tenant_id + tenancy_id preserved');
  check(Number(b.rent_amount) === 12000, 'new rent applied');
  check(Number(b.deposit_paid) === 15000, 'deposit account = 20000 - 3000 - 2000');
  check(Number(b.advance_rent_balance) === 3000, 'excess moved to advance rent');
  check(!a.tenant_id && !a.active_tenancy_id, 'previous unit no longer owns the identity');

  const exits = await query(`SELECT COUNT(*)::int AS n FROM exit_invoices WHERE tenant_code LIKE 'ZZREL%'`);
  const refunds = await query(`SELECT COUNT(*)::int AS n FROM deposit_refunds WHERE tenant_code LIKE 'ZZREL%'`);
  check(exits.rows[0].n === 0 && refunds.rows[0].n === 0, 'no exit invoice or refund created');

  const msgAfter = (await query(`SELECT COUNT(*)::int AS n FROM message_logs`)).rows[0].n;
  check(msgAfter === msgBefore, 'no messages sent');

  const pay = await query(`SELECT tenant_code, allocation_tenant_code, receipt_number, mpesa_reference, amount FROM payments WHERE receipt_number = 'ZZREL-RCT-1'`);
  check(pay.rows[0].tenant_code === 'ZZREL-A1' && pay.rows[0].allocation_tenant_code === 'ZZREL-B1', 'original deposit keeps origin code; allocation follows tenant');
  check(pay.rows[0].mpesa_reference === 'ZZREL-DEP-REF-1' && Number(pay.rows[0].amount) === 20000, 'original deposit reference and amount untouched');

  const audit = await query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'tenant_internal_relocated' AND entity_id = $1`, [result.relocation_ref]);
  check(audit.rows[0].n === 1, 'audit entry written');

  console.log('Idempotency and duplicates');
  const replay = await relocation.executeRelocation({ ...body, confirm: true, actor: 'mgr' }, 'mgr');
  check(replay.replayed === true && replay.relocation_ref === result.relocation_ref, 'same request replays without new record');
  const count = (await query(`SELECT COUNT(*)::int AS n FROM tenant_relocations WHERE tenant_code = 'ZZREL-A1'`)).rows[0].n;
  check(count === 1, 'no duplicate relocation row');
  check(await expectError(relocation.buildPreview({ ...body, tenant_code: 'ZZREL-A1', tenant_id: null, destination_tenant_code: 'ZZREL-B1', idempotency_key: 'x' }), 'no active tenancy'), 'vacated unit cannot be relocated from (no active tenancy)');
  check(await expectError(relocation.buildPreview({ ...body, tenant_code: 'ZZREL-B1', tenant_id: null, destination_tenant_code: 'ZZREL-C1', idempotency_key: 'x2' }), 'same property'), 'cross-property move from active tenancy refused');
  const occupiedTarget = await store.getTenant('ZZREL-B1');
  await query(`UPDATE tenants SET status = 'Vacant' WHERE tenant_code = 'ZZREL-C1'`);
  await query(`UPDATE tenants SET name = 'Someone Else', status = 'Active' WHERE tenant_code = 'ZZREL-C1'`);
  check(await expectError(relocation.buildPreview({ ...body, tenant_code: 'ZZREL-B1', tenant_id: occupiedTarget.tenant_id, destination_tenant_code: 'ZZREL-C1', idempotency_key: 'x3' }), 'same property|occupied'), 'move into occupied unit refused');
  await query(`UPDATE tenants SET name = '', status = 'Vacant' WHERE tenant_code = 'ZZREL-C1'`);

  console.log('Second relocation (multiple moves)');
  const second = await relocation.executeRelocation({
    tenant_id: b.tenant_id, destination_tenant_code: 'ZZREL-A1', effective_date: '2027-01-01',
    new_rent: 12000, new_deposit_required: 15000, confirm: true, management_authorization: 'mgr',
    idempotency_key: 'ZZREL-test-2', utilizations: [],
  }, 'mgr');
  check(second.replayed === false, 'second move executes');
  const a2 = await store.getTenant('ZZREL-A1');
  check(a2.tenant_id === tenantIdBefore && a2.status === 'Active', 'identity returns to original unit row');
  const payAfter2 = await query(`SELECT tenant_code, allocation_tenant_code FROM payments WHERE receipt_number = 'ZZREL-RCT-1'`);
  check(payAfter2.rows[0].tenant_code === 'ZZREL-A1' && payAfter2.rows[0].allocation_tenant_code === 'ZZREL-A1', 'allocation follows tenant on later move');

  const hist = await store.getOccupancyHistory('999958');
  const b1 = hist.find((u) => u.unit_code === 'ZZREL-B1');
  check(b1 && b1.occupants.some((o) => o.occupancy_status === 'TRANSFERRED' || o.status === 'Transferred'), 'previous occupancy recorded as TRANSFERRED in history');

  console.log(`\n${pass} passed, ${fail} failed`);
}

run()
  .catch((err) => { fail++; console.error('ERROR', err); })
  .finally(async () => {
    await cleanup();
    process.exit(fail ? 1 : 0);
  });
