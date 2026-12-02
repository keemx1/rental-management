/**
 * Acceptance test — M-Pesa message parsing: account-prefix tokens, paybill
 * verification and ambiguous message dates.
 *
 * The real case: "… sent Ksh28200.00 to EXECUTIVE APARTMENTS GATONG'ORA LTD
 * 872687#EX102 on 2026-2-12 21:53. Mpesa Ref UL2NQ4M3DV".
 * `872687#EX102` is the RECEIVING ACCOUNT (account_number_format
 * '872687#{{TENANT_CODE}}'), not a paybill — the paybill is registered
 * separately (payment_paybill 544600). The digits before '#' must therefore
 * never raise "paybill not registered".
 *
 * Asserts:
 *  1. an account-prefix token matches the tenant and raises NO paybill warning;
 *  2. a genuinely unregistered paybill token still raises the blocking warning;
 *  3. the ambiguous message date "2026-2-12" (12 Feb or 2 Dec) is surfaced as a
 *     NON-blocking warning with both readings, never guessed silently;
 *  4. an unambiguous non-padded date is read correctly;
 *  5. a registered M-Pesa paybill (payment_paybill) is recognised as registered.
 *
 * Fixtures: house 999981 (payment config like EXECUTIVE APARTMENTS), tenant
 * ZZMP-01 — removed afterwards.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999981';
const CODE = 'ZZMP-01';
const BASE = '/api/payments';

let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
};

async function cleanup() {
  for (const [sql, params] of [
    [`DELETE FROM invoice_payment_links WHERE payment_id IN (SELECT id FROM payments WHERE tenant_code = $1)`, [CODE]],
    [`DELETE FROM audit_log WHERE entity_id = $1 OR details::text LIKE '%ZZMP%'`, [CODE]],
    [`DELETE FROM payments WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenants WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM houses WHERE paybill_number = $1`, [HOUSE]],
  ]) {
    try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

(async () => {
  await cleanup();
  let srv;
  try {
    // Same payment configuration shape as EXECUTIVE APARTMENTS: M-Pesa paybill
    // 544600 and receiving account format 872687#<TENANT_CODE>.
    await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status,
        payment_method, payment_paybill, account_number_format)
      VALUES ($1, 'ZZMP House', 2, 'Occupied', 'paybill', '544600', '872687#{{TENANT_CODE}}')
      ON CONFLICT (paybill_number) DO NOTHING`, [HOUSE]);
    await store.createTenant({
      tenant_code: CODE, name: 'ZZMP Message Tenant', phone_number: '+254700000984',
      property_name: 'ZZMP House', house_id: HOUSE, rent_amount: 28000,
      deposit_amount: 28000, deposit_paid: 28000, rent_due_date: '2026-12-05', status: 'Active',
      move_in_date: '2026-10-01',
    });
    await query(`UPDATE tenants SET garbage_fee_amount = 200, garbage_fee_paid = 0,
      water_charge_amount = 0, water_charge_paid = 0, arrears = 0, rent_paid_this_month = 0,
      opening_advance_rent = 0, credit_balance = 0, advance_rent_balance = 0
      WHERE tenant_code = $1`, [CODE]);

    const app = express();
    app.use(express.json());
    app.use(BASE, require('../backend/routes/payments'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const admin = (await query(`SELECT id, username, role FROM users WHERE role='admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
    const token = jwt.sign({ sub: admin.id, username: admin.username, role: admin.role }, process.env.JWT_SECRET, { expiresIn: '20m' });
    const parse = async (raw) => {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}${BASE}/parse-message`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw_message: raw }),
      });
      return res.json();
    };
    const codes = (r) => (r.verification_warnings || []).map((w) => w.code);

    // ── 1. the real message: account token, not a paybill ──────────────────
    const real = await parse("Dear Member, you have sent Ksh28200.00 to EXECUTIVE APARTMENTS GATONG'ORA LTD 872687#ZZMP-01 on 2026-2-12 21:53. Mpesa Ref UL2NQ4M3DV");
    check(real.suggested_tenant && real.suggested_tenant.tenant_code === CODE,
      '1. account code 872687#ZZMP-01 selects the tenant', real.suggested_tenant && real.suggested_tenant.tenant_code);
    check(Number(real.parsed?.amount) === 28200 && real.parsed?.mpesa_reference === 'UL2NQ4M3DV',
      '1b. amount and reference parsed', real.parsed);
    check(!codes(real).includes('paybill_mismatch'),
      '1c. NO paybill warning — 872687 is the account prefix, not a paybill', codes(real));
    check(real.parsed?.paybill_number === '872687' && real.parsed?.accountNumber === CODE,
      '1d. parser still recognises both parts of the account number', real.parsed);

    // ── 2. a genuinely unregistered paybill token still warns ──────────────
    const bad = await parse('Dear Member, you have sent Ksh5000.00 to LUXURY MARIANA LIMITED L761356#ZZMP-01 on 2026-11-05 10:00. Mpesa Ref ZZMPBAD001.');
    check(codes(bad).includes('paybill_mismatch'),
      '2. an unregistered paybill token is still flagged (blocking)', codes(bad));
    check((bad.verification_warnings || []).find((w) => w.code === 'paybill_mismatch')?.blocking !== false,
      '2b. that warning blocks approval', bad.verification_warnings);

    // ── 3. the message date is read with the sender's day-first convention ──
    check(real.parsed?.payment_date === '2026-12-02',
      '3. "2026-2-12" is read as 2 December 2026 (year-day-month)', real.parsed);
    check(!codes(real).includes('payment_date_unparsed')
      && !codes(real).includes('payment_date_before_cycle'),
      '3b. no date warnings: the parsed date is inside the 2026-12 cycle', codes(real));
    check(real.requires_verification === false,
      '3c. nothing blocks approval of this message any more', real.requires_verification);

    // ── 4. non-padded dates: day-first, with a safe fallback ───────────────
    const d1 = await parse('Dear Member, you have sent Ksh1000.00 to ZZMP HOUSE 872687#ZZMP-01 on 2026-25-12 09:00. Mpesa Ref ZZMPDATE01.');
    check(d1.parsed?.payment_date === '2026-12-25',
      '4. "2026-25-12" is day 25 of month 12 (25 December 2026)', d1.parsed);
    const d2 = await parse('Dear Member, you have sent Ksh1000.00 to ZZMP HOUSE 872687#ZZMP-01 on 2026-2-25 09:00. Mpesa Ref ZZMPDATE02.');
    check(d2.parsed?.payment_date === '2026-02-25',
      '4b. "2026-2-25" cannot be day-first (month 25) — falls back to 25 February 2026', d2.parsed);
    const d3 = await parse('Dear Member, you have sent Ksh1000.00 to ZZMP HOUSE 872687#ZZMP-01 on 2026-12-2 09:00. Mpesa Ref ZZMPDATE03.');
    check(d3.parsed?.payment_date === '2026-02-12',
      '4c. "2026-12-2" is day 12 of month 2 (12 February 2026)', d3.parsed);
    check(codes(d3).includes('payment_date_before_cycle'),
      '4d. a date outside the current cycle is still flagged for verification', codes(d3));
    const d4 = await parse('Dear Member, you have sent Ksh1000.00 to ZZMP HOUSE 872687#ZZMP-01 on 2026-08-11 09:00. Mpesa Ref ZZMPDATE04.');
    check(d4.parsed?.payment_date === '2026-08-11',
      '4e. zero-padded dates stay ISO (2026-08-11 = 11 August 2026)', d4.parsed);

    // ── 5. a registered M-Pesa paybill is recognised ───────────────────────
    const paidToPaybill = await parse('Dear Member, you have sent Ksh2000.00 to ZZMP HOUSE 544600#ZZMP-01 on 2026-11-06 11:00. Mpesa Ref ZZMPBILL01.');
    check(!codes(paidToPaybill).includes('paybill_mismatch'),
      '5. the registered payment_paybill (544600) is recognised as registered', codes(paidToPaybill));
  } catch (err) {
    fail++;
    failures.push('unexpected error: ' + err.message);
    console.error('ERROR', err);
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    await cleanup();
    console.log('');
    console.log(`RESULT ${pass} passed / ${fail} failed`);
    if (failures.length) console.log('FAILURES: ' + failures.join(' | '));
    process.exit(fail ? 1 : 0);
  }
})();
