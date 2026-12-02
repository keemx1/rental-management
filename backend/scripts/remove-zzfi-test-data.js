/**
 * Remove the ZZFI test fixture created while exercising the deposit → exit →
 * refund flow. Dry-run by default; pass --apply to actually delete.
 *
 * Scope (verified by sweeping all 140 tenant/house/paybill/unit columns):
 *   tenants            ZZFI-U1  "ZZFI LATEST TENANT"
 *   houses             999979   "ZZFI House"
 *   payments           10095    ZZFI-DEP-1 deposit 5,000 Approved
 *   documents          5978     exit invoice PDF (Windows path)
 *                      5984     receipt PDF (VPS path)
 *   exit_invoices      1930     GEHPM-EXT-202612-001831
 *   deposit_refunds    2011     5,000 pending refund
 *   invoice_register   472      GEHPM-EXT-202612-001831 (already voided)
 *   tenancy_archive    1649
 *
 * NOT touched:
 *   audit_log          156 entries mentioning ZZFI are deliberately KEPT —
 *                      the audit trail stays intact.
 *   message_logs       none exist for ZZFI; WhatsApp was never involved.
 *
 * Nothing outside this fixture is modified. No real tenant, payment,
 * receipt or reference is affected.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const APPLY = process.argv.includes('--apply');
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('[zzfi-cleanup] DATABASE_URL is not set.');
  process.exit(1);
}

const pool = new Pool({
  connectionString,
  ssl: connectionString.includes('supabase.com') ? { rejectUnauthorized: false } : undefined,
});

// Children before parents so foreign keys are never violated.
const STEPS = [
  { table: 'invoice_register', where: 'id = 472', label: 'invoice_register 472 (GEHPM-EXT-202612-001831)' },
  { table: 'deposit_refunds', where: 'id = 2011', label: 'deposit_refunds 2011 (5,000 pending)' },
  { table: 'payments', where: 'id = 10095', label: 'payments 10095 (ZZFI-DEP-1)' },
  { table: 'exit_invoices', where: 'id = 1930', label: 'exit_invoices 1930' },
  { table: 'documents', where: 'id IN (5978, 5984)', label: 'documents 5978 + 5984 (2 PDFs)' },
  { table: 'tenancy_archive', where: 'id = 1649', label: 'tenancy_archive 1649' },
  { table: 'tenants', where: "tenant_code = 'ZZFI-U1'", label: 'tenants ZZFI-U1' },
  { table: 'houses', where: "paybill_number = '999979'", label: 'houses 999979 (ZZFI House)' },
];

const PDF_FILES = [
  // Generated on Windows before the migration.
  path.join(__dirname, '../../backend/storage/documents',
    'GEHPM-EXT-202612-001831_ZZFI-ORIGINAL-TENANT_ZZFI-HOUSE_ZZFI-U1.pdf'),
  // Generated on the VPS after the migration — lives in the Coolify volume.
  '/app/backend/storage/documents/ZZFI-DEP-1_ZZFI-LATEST-TENANT_ZZFI-U1.pdf',
];

async function main() {
  const client = await pool.connect();
  let deleted = 0;
  try {
    console.log(`\n[zzfi-cleanup] ${APPLY ? 'APPLY' : 'DRY RUN'} — nothing is deleted unless --apply is passed.\n`);
    if (APPLY) await client.query('BEGIN');

    for (const step of STEPS) {
      const before = await client.query(`SELECT count(*)::int AS n FROM ${step.table} WHERE ${step.where}`);
      const n = Number(before.rows[0].n);
      if (!n) {
        console.log(`  skip   ${step.label} (0 rows — already removed)`);
        continue;
      }
      if (APPLY) {
        // RETURNING 1 — tables here use different primary keys (tenants uses
        // tenant_code, houses uses paybill_number), so don't assume `id`.
        const res = await client.query(`DELETE FROM ${step.table} WHERE ${step.where} RETURNING 1`);
        console.log(`  deleted ${step.label} -> ${res.rowCount} row(s)`);
        deleted += res.rowCount;
      } else {
        console.log(`  WOULD DELETE ${step.label} -> ${n} row(s)`);
        deleted += n;
      }
    }

    if (APPLY) await client.query('COMMIT');

    // The audit trail is intentionally preserved.
    const audit = await client.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE details::text ILIKE '%ZZFI%'`
    );
    console.log(`\n  audit_log entries mentioning ZZFI: ${audit.rows[0].n} (KEPT deliberately)`);

    // PDF files on disk.
    console.log('\n  PDF files:');
    for (const f of PDF_FILES) {
      const isWindowsPath = /^[A-Za-z]:/.test(f);
      if (!isWindowsPath) {
        // Linux path = the Coolify volume on the VPS; unreachable from here.
        console.log(`    ON VPS (remove via SSH): ${f}`);
        continue;
      }
      const exists = fs.existsSync(f);
      if (!exists) { console.log(`    absent  ${f}`); continue; }
      if (APPLY) {
        fs.unlinkSync(f);
        console.log(`    deleted ${f}`);
      } else {
        console.log(`    WOULD DELETE ${f}`);
      }
    }

    console.log(`\n[zzfi-cleanup] ${APPLY ? 'Deleted' : 'Would delete'} ${deleted} database row(s).`);
    if (!APPLY) console.log('[zzfi-cleanup] Re-run with --apply to perform the deletion.');
  } catch (err) {
    // Never hand an open transaction back to the pool.
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

main()
  .then(() => pool.end())
  .catch((err) => {
    console.error('[zzfi-cleanup] Failed:', err.message);
    pool.end().finally(() => process.exit(1));
  });
