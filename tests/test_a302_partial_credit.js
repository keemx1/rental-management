/**
 * Regression - A302 class: an M-Pesa message dated in an older cycle plus a
 * carried overpayment must never be previewed as "fully paid" in the current
 * cycle. The carried credit is real money and must appear in the preview; a
 * conflicting date/paybill must be flagged for verification; a duplicate
 * reference must never regenerate a fresh confirmation.
 *
 * Fixtures: house 999991, tenant ZZAP-A1. No messages are sent, no documents
 * are generated, and no genuine tenant data is touched.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999991';
const CODE = 'ZZAP-A1';
let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : '')); }
};

async function cleanup() {
  for (const [sql, params] of [
    [`DELETE FROM payments WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM audit_log WHERE entity_id = $1 OR details::text LIKE '%${CODE}%'`, [CODE]],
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
    await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
      VALUES ($1, 'ZZAP House', 2, 'unknown')`, [HOUSE]);
    await store.createTenant({
      tenant_code: CODE, name: 'ZZAP A302 Class', phone_number: '+254700000991',
      property_name: 'ZZAP House', house_id: HOUSE,
      rent_amount: 35000, deposit_amount: 35000, deposit_paid: 35000,
      garbage_fee_amount: 200, garbage_fee_paid: 0,
      rent_due_date: '2026-11-05', status: 'Partially Paid',
    });
    await query(`UPDATE tenants SET rent_paid_this_month = 0, arrears = 0, credit_balance = 0,
      deposit_paid = deposit_amount,
      advance_rent_balance = 1200, advance_rent_until = '2026-11-01',
      garbage_fee_amount = 200, garbage_fee_paid = 0, opening_advance_rent = 0
      WHERE tenant_code = $1`, [CODE]);
    // An established tenancy: the parse preview must use the normal payment
    // confirmation path, not the new-tenancy/onboarding one.
    await query(`INSERT INTO payments (tenant_code, amount, mpesa_reference, status, payment_date,
      payment_type, payment_mode, billing_period, receipt_number)
      VALUES ($1, 1000, 'ZZAPPRIOR', 'Approved', '2026-11-01', 'rent', 'M-Pesa', '2026-11', 'ZZAP-RCT-0')`, [CODE]);

    const app = express();
    app.use(express.json());
    app.use('/api/payments', require('../backend/routes/payments'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = srv.address().port;
    const admin = (await query(`SELECT id, username, role FROM users WHERE role='admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
    const token = jwt.sign({ sub: admin.id, username: admin.username, role: admin.role }, process.env.JWT_SECRET, { expiresIn: '20m' });
    const parse = async (raw) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/payments/parse-message`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw_message: raw }),
      });
      return res.json();
    };

    const raw = 'Dear Member, you have sent Ksh25000.00 to LUXURY MARIANA LIMITED L761356#ZZAP-A1 on 2026-08-11 16:18. Mpesa Ref ZZAPAUG11.';
    const r = await parse(raw);
    check(r.parsed?.payment_date === '2026-08-11', '1. explicit M-Pesa date is parsed, not replaced by the current cycle', r.parsed);
    check(r.suggested_tenant?.tenant_code === CODE, '2. exact account code selects the tenant even with an unregistered paybill', r.suggested_tenant && r.suggested_tenant.tenant_code);
    check(Array.isArray(r.verification_warnings) && r.verification_warnings.some((w) => w.code === 'payment_date_before_cycle'),
      '3. older transaction date is flagged, not silently retagged', r.verification_warnings);
    check(r.verification_warnings.some((w) => w.code === 'paybill_mismatch'),
      '4. unregistered message paybill is flagged', r.verification_warnings);
    check(r.requires_verification === true, '5. flagged preview requires verification');

    const msg = r.generated_message || '';
    check(msg.includes('Rent Due for November 2026 was KES 35,200'), '6. full cycle billing is still shown', msg);
    check(msg.includes('Monthly Rent: KES 24,800'), '7. receipt settles garbage + 24,800 rent', msg);
    check(msg.includes('carried credit of KES 1,200 has been applied'), '8. carried overpayment is included in the preview', msg);
    check(msg.includes('remaining balance is KES 9,000'), '9. preview shows the real KES 9,000 arrears', msg);
    check(!msg.includes('fully paid with no outstanding balance'), '10. preview never falsely claims the cycle is fully paid', msg);

    // Once the genuine transaction exists, re-parsing must NOT mint another
    // "fully paid" acknowledgement for the same reference.
    await query(`INSERT INTO payments (tenant_code, amount, mpesa_reference, status, payment_date,
      payment_type, payment_mode, billing_period, receipt_number)
      VALUES ($1, 25000, 'ZZAPAUG11', 'Approved', '2026-08-11', 'rent', 'M-Pesa', '2026-11', 'ZZAP-RCT-1')`, [CODE]);
    const again = await parse(raw);
    check(!!again.duplicate && again.duplicate.mpesa_reference === 'ZZAPAUG11',
      '11. duplicate reference is reported from the genuine receipt', again.duplicate);
    check(again.generated_message === null, '12. duplicate never regenerates a confirmation', again.generated_message);

    const appJs = require('fs').readFileSync(require('path').join(__dirname, '../frontend/js/app.js'), 'utf8');
    check(appJs.includes('Verification required before approval') && appJs.includes('result.verification_warnings'),
      '13. frontend disables approval while verification warnings are present');
  } finally {
    if (srv) srv.close();
  }
  await cleanup();
  console.log(`\n===============================\nRESULT: ${pass} passed, ${fail} failed`);
  if (failures.length) console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await cleanup(); } catch (_) {} process.exit(1); });
