require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { query } = require('../config/database');

// PERMANENT FINALIZED-IDENTITY SNAPSHOT (v104).
// Run: node backend/scripts/migrate-finalized-identity.js (idempotent)
// Additive columns only. Backfills finalized exits/refunds from the tenancy
// archive (preferred), then the permanent invoice register, then the live
// tenant row. No financial figures, payment rows or refund statuses change.
const COLUMNS = [
  ['exit_invoices', 'tenant_name', 'VARCHAR(128) NULL'],
  ['exit_invoices', 'tenant_phone', 'VARCHAR(64) NULL'],
  ['exit_invoices', 'tenant_national_id', 'VARCHAR(64) NULL'],
  ['exit_invoices', 'tenant_move_in_date', 'DATE NULL'],
  ['deposit_refunds', 'tenant_name', 'VARCHAR(128) NULL'],
  ['deposit_refunds', 'tenant_phone', 'VARCHAR(64) NULL'],
  ['deposit_refunds', 'tenant_national_id', 'VARCHAR(64) NULL'],
];

(async () => {
  for (const [table, col, def] of COLUMNS) {
    const exists = (await query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`,
      [table, col]
    )).rows.length;
    if (!exists) {
      await query(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      console.log('OK ' + table + '.' + col + ' added');
    } else {
      console.log('SKIP ' + table + '.' + col + ' exists');
    }
  }

  const exits = await query(`SELECT id, exit_number, tenant_code FROM exit_invoices ORDER BY id`);
  for (const e of exits.rows) {
    const archive = await query(
      `SELECT tenant_name, phone_number, national_id, move_in_date::text AS move_in_date
         FROM tenancy_archive WHERE exit_invoice_number = $1 ORDER BY id DESC LIMIT 1`,
      [e.exit_number]
    );
    const reg = await query(
      `SELECT tenant_name FROM invoice_register WHERE invoice_number = $1 ORDER BY id DESC LIMIT 1`,
      [e.exit_number]
    );
    const live = await query(
      `SELECT name, phone_number, national_id, move_in_date::text AS move_in_date FROM tenants WHERE tenant_code = $1`,
      [e.tenant_code]
    );
    const a = archive.rows[0] || {};
    const g = reg.rows[0] || {};
    const t = live.rows[0] || {};
    await query(
      `UPDATE exit_invoices SET
         tenant_name = COALESCE(NULLIF(tenant_name, ''), NULLIF($2, ''), NULLIF($3, ''), NULLIF($4, '')),
         tenant_phone = COALESCE(NULLIF(tenant_phone, ''), NULLIF($5, ''), NULLIF($6, '')),
         tenant_national_id = COALESCE(NULLIF(tenant_national_id, ''), NULLIF($7, ''), NULLIF($8, '')),
         tenant_move_in_date = COALESCE(tenant_move_in_date, NULLIF($9, '')::date, NULLIF($10, '')::date)
       WHERE id = $1`,
      [e.id, a.tenant_name, g.tenant_name, t.name,
        a.phone_number, t.phone_number,
        a.national_id, t.national_id,
        a.move_in_date, t.move_in_date]
    );
  }

  const refunds = await query(`SELECT id, tenant_code, exit_invoice_id, archive_id FROM deposit_refunds ORDER BY id`);
  for (const r of refunds.rows) {
    const ei = await query(
      `SELECT tenant_name, tenant_phone, tenant_national_id FROM exit_invoices WHERE id = $1`,
      [r.exit_invoice_id]
    );
    const archive = await query(
      `SELECT tenant_name, phone_number, national_id FROM tenancy_archive WHERE id = $1`,
      [r.archive_id || -1]
    );
    const live = await query(
      `SELECT name, phone_number, national_id FROM tenants WHERE tenant_code = $1`,
      [r.tenant_code]
    );
    const i = ei.rows[0] || {};
    const a = archive.rows[0] || {};
    const t = live.rows[0] || {};
    await query(
      `UPDATE deposit_refunds SET
         tenant_name = COALESCE(NULLIF(tenant_name, ''), NULLIF($2, ''), NULLIF($3, ''), NULLIF($4, '')),
         tenant_phone = COALESCE(NULLIF(tenant_phone, ''), NULLIF($5, ''), NULLIF($6, ''), NULLIF($7, '')),
         tenant_national_id = COALESCE(NULLIF(tenant_national_id, ''), NULLIF($8, ''), NULLIF($9, ''), NULLIF($10, ''))
       WHERE id = $1`,
      [r.id, i.tenant_name, a.tenant_name, t.name,
        i.tenant_phone, a.phone_number, t.phone_number,
        i.tenant_national_id, a.national_id, t.national_id]
    );
  }

  console.log('OK finalized identity snapshot migration complete');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
