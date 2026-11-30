/**
 * Confirmed corrections (management, 1 Dec 2026) — priority 1.
 *  - BH45: stored advance balance 14,200 -> 0 (covers November; coverage date 30 Nov kept).
 *  - EX502: deposit paid 26,000 -> 27,500 and receipt GEHPM-RCT-202611-005203 allocation
 *           deposit settlement 26,000 -> 27,500 so the receipt reconciles to its amount.
 *  - B5: stored advance balance 0 -> 3,250 and marker 2026-12-01 -> 2026-12-16 (December
 *        covered 3,250 of 6,500 from receipt GEHPM-RCT-202611-006005 only). The receipt's
 *        advance allocation is rewritten to the same plan. The October credit is not reused.
 * Receipts, amounts, dates and references are never changed.
 * Dry run by default. Run: node backend/scripts/correct-priority1-confirmed.js [--apply]
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { pool, query } = require('../config/database');
const store = require('../storage/store');

const APPLY = process.argv.includes('--apply');

async function main() {
  const b5Plan = store.computeAdvanceCoverage(3250, 6500, '2026-12');
  if (!b5Plan || Math.abs(b5Plan.allocated_amount - 3250) > 0.005 || b5Plan.until !== '2026-12-16') {
    throw new Error('B5 coverage plan did not match the expected December partial (3,250 to 16 Dec)');
  }

  const changes = [];
  const bh = (await query(`SELECT advance_rent_balance, advance_rent_until::text AS until FROM tenants WHERE tenant_code = 'BH45'`)).rows[0];
  changes.push({ tenant: 'BH45', field: 'advance_rent_balance', from: Number(bh.advance_rent_balance), to: 0 });

  const ex = (await query(`SELECT deposit_paid, deposit_amount FROM tenants WHERE tenant_code = 'EX502'`)).rows[0];
  changes.push({ tenant: 'EX502', field: 'deposit_paid', from: Number(ex.deposit_paid), to: 27500 });

  const b5 = (await query(`SELECT advance_rent_balance, advance_rent_until::text AS until FROM tenants WHERE tenant_code = 'B5'`)).rows[0];
  changes.push({ tenant: 'B5', field: 'advance_rent_balance', from: Number(b5.advance_rent_balance), to: 3250 });
  changes.push({ tenant: 'B5', field: 'advance_rent_until', from: String(b5.until), to: '2026-12-16' });

  console.log(APPLY ? 'APPLYING' : 'DRY RUN (no changes)');
  for (const c of changes) console.log(`  ${c.tenant.padEnd(6)} ${c.field.padEnd(20)} ${c.from} -> ${c.to}`);
  if (!APPLY) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE tenants SET advance_rent_balance = 0, updated_at = NOW() WHERE tenant_code = 'BH45'`);
    await client.query(`UPDATE tenants SET deposit_paid = 27500, updated_at = NOW() WHERE tenant_code = 'EX502'`);
    await client.query(`UPDATE tenants SET advance_rent_balance = 3250, advance_rent_until = '2026-12-16', updated_at = NOW() WHERE tenant_code = 'B5'`);

    const ex502 = (await client.query(`SELECT id, allocation_breakdown FROM payments WHERE receipt_number = 'GEHPM-RCT-202611-005203'`)).rows[0];
    const a502 = typeof ex502.allocation_breakdown === 'string' ? JSON.parse(ex502.allocation_breakdown) : ex502.allocation_breakdown;
    a502.depositSettled = 27500;
    await client.query(`UPDATE payments SET allocation_breakdown = $2 WHERE id = $1`, [ex502.id, JSON.stringify(a502)]);

    const b5r = (await client.query(`SELECT id, allocation_breakdown FROM payments WHERE receipt_number = 'GEHPM-RCT-202611-006005'`)).rows[0];
    const ab5 = typeof b5r.allocation_breakdown === 'string' ? JSON.parse(b5r.allocation_breakdown) : b5r.allocation_breakdown;
    ab5.advance_allocation = b5Plan.plan || b5Plan.months;
    ab5.advance_allocation_total = 3250;
    ab5.advance_allocation_amount = b5Plan.consumed;
    await client.query(`UPDATE payments SET allocation_breakdown = $2 WHERE id = $1`, [b5r.id, JSON.stringify(ab5)]);

    for (const c of changes) {
      await client.query(
        `INSERT INTO audit_log (actor, action, entity_type, entity_id, details) VALUES ('system', 'priority1_confirmed_correction', 'tenant', $1, $2)`,
        [c.tenant, JSON.stringify({ field: c.field, from: c.from, to: c.to, authority: 'management confirmation 1 Dec 2026' })]
      );
    }
    await client.query('COMMIT');
    console.log('COMMITTED');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

main().then(() => process.exit(0)).catch((err) => { console.error('FAILED:', err.message); process.exit(1); });
