require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const crypto = require('crypto');
const { query } = require('../config/database');

// PER-TENANT / PER-TENANCY SETTLEMENT OWNERSHIP (v105).
// Run: node backend/scripts/migrate-tenant-tenancy-identity.js (idempotent)
//
// tenant_code is a reusable unit label. This additive migration introduces
// immutable tenant_id + tenancy_id ownership on live tenants, archived
// tenancies, exit invoices, deposit refunds and refund utilizations.
//
// It backfills identity links only. No payment, invoice amount, deduction,
// refund status, document or archive financial snapshot is modified.

const COLUMNS = [
  ['tenants', 'tenant_id', 'VARCHAR(64) NULL'],
  ['tenants', 'active_tenancy_id', 'VARCHAR(64) NULL'],
  ['tenancy_archive', 'tenant_id', 'VARCHAR(64) NULL'],
  ['tenancy_archive', 'tenancy_id', 'VARCHAR(64) NULL'],
  ['exit_invoices', 'tenant_id', 'VARCHAR(64) NULL'],
  ['exit_invoices', 'tenancy_id', 'VARCHAR(64) NULL'],
  ['deposit_refunds', 'tenant_id', 'VARCHAR(64) NULL'],
  ['deposit_refunds', 'tenancy_id', 'VARCHAR(64) NULL'],
  ['deposit_refund_utilizations', 'original_tenant_id', 'VARCHAR(64) NULL'],
  ['deposit_refund_utilizations', 'original_tenancy_id', 'VARCHAR(64) NULL'],
  ['deposit_refund_utilizations', 'destination_tenant_id', 'VARCHAR(64) NULL'],
  ['deposit_refund_utilizations', 'destination_tenancy_id', 'VARCHAR(64) NULL'],
];

const INDEXES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_tenants_tenant_id ON tenants (tenant_id) WHERE tenant_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_tenants_active_tenancy_id ON tenants (active_tenancy_id) WHERE active_tenancy_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_archive_tenancy_id ON tenancy_archive (tenancy_id) WHERE tenancy_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_exit_inv_tenant_id ON exit_invoices (tenant_id)`,
  `CREATE INDEX IF NOT EXISTS idx_exit_inv_tenancy_id ON exit_invoices (tenancy_id)`,
  `CREATE INDEX IF NOT EXISTS idx_dep_ref_tenant_id ON deposit_refunds (tenant_id)`,
  `CREATE INDEX IF NOT EXISTS idx_dep_ref_tenancy_id ON deposit_refunds (tenancy_id)`,
  `CREATE INDEX IF NOT EXISTS idx_dru_original_tenancy ON deposit_refund_utilizations (original_tenancy_id)`,
  `CREATE INDEX IF NOT EXISTS idx_dru_destination_tenancy ON deposit_refund_utilizations (destination_tenancy_id)`,
];

function newId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function hasColumn(table, column) {
  const r = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_name = $1 AND column_name = $2`,
    [table, column]
  );
  return r.rowCount > 0;
}

async function addColumns() {
  for (const [table, column, definition] of COLUMNS) {
    if (await hasColumn(table, column)) {
      console.log(`SKIP ${table}.${column} exists`);
    } else {
      await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      console.log(`ADD  ${table}.${column}`);
    }
  }
}

async function backfillLiveTenants() {
  const rows = (await query(`SELECT tenant_code FROM tenants WHERE tenant_id IS NULL OR active_tenancy_id IS NULL ORDER BY tenant_code`)).rows;
  for (const r of rows) {
    const tenantId = newId('TNT');
    const tenancyId = newId('TEN');
    await query(
      `UPDATE tenants
          SET tenant_id = COALESCE(tenant_id, $2),
              active_tenancy_id = COALESCE(active_tenancy_id, $3)
        WHERE tenant_code = $1`,
      [r.tenant_code, tenantId, tenancyId]
    );
    console.log(`TENANT ${r.tenant_code}: identity assigned`);
  }
}

async function backfillArchive() {
  const rows = (await query(`SELECT id FROM tenancy_archive WHERE tenant_id IS NULL OR tenancy_id IS NULL ORDER BY id`)).rows;
  for (const r of rows) {
    await query(
      `UPDATE tenancy_archive
          SET tenant_id = COALESCE(tenant_id, $2),
              tenancy_id = COALESCE(tenancy_id, $3)
        WHERE id = $1`,
      [r.id, `TNT-A${r.id}`, `TEN-A${r.id}`]
    );
    console.log(`ARCHIVE ${r.id}: identity assigned`);
  }
}

async function backfillExitInvoices() {
  const rows = (await query(
    `SELECT id, tenant_code, archive_id, tenant_name, tenant_phone
       FROM exit_invoices
      WHERE tenant_id IS NULL OR tenancy_id IS NULL
      ORDER BY id`
  )).rows;
  // A legacy unit code can have several historical settlements. If a live
  // identity is claimed twice, the later row gets its own isolated identity
  // instead of being merged into a tenancy it does not belong to.
  const claimedTenancies = new Set();

  for (const r of rows) {
    let ids = null;

    if (r.archive_id) {
      const a = (await query(`SELECT tenant_id, tenancy_id FROM tenancy_archive WHERE id = $1`, [r.archive_id])).rows[0];
      if (a && a.tenant_id && a.tenancy_id) ids = a;
    }

    if (!ids) {
      const candidates = (await query(
        `SELECT tenant_id, tenancy_id, tenant_name, phone_number
           FROM tenancy_archive
          WHERE tenant_code = $1 AND tenant_id IS NOT NULL AND tenancy_id IS NOT NULL
          ORDER BY archived_at DESC, id DESC`,
        [r.tenant_code]
      )).rows;
      const name = String(r.tenant_name || '').trim().toLowerCase();
      const phone = String(r.tenant_phone || '').trim();
      ids = candidates.find((c) => (
        (name && String(c.tenant_name || '').trim().toLowerCase() === name) ||
        (phone && String(c.phone_number || '').trim() === phone)
      ));
    }

    if (!ids) {
      const live = (await query(
        `SELECT tenant_id, active_tenancy_id, name, phone_number
           FROM tenants WHERE tenant_code = $1`,
        [r.tenant_code]
      )).rows[0];
      const name = String(r.tenant_name || '').trim().toLowerCase();
      const phone = String(r.tenant_phone || '').trim();
      const liveMatches = live && live.tenant_id && live.active_tenancy_id
        && !claimedTenancies.has(live.active_tenancy_id) && (
          (!name && !phone) ||
          (name && String(live.name || '').trim().toLowerCase() === name) ||
          (phone && String(live.phone_number || '').trim() === phone)
        );
      if (liveMatches) ids = { tenant_id: live.tenant_id, tenancy_id: live.active_tenancy_id };
    }

    // Ambiguous legacy settlements get their own isolated identity rather than
    // being silently attached to a later occupant of the same unit code.
    if (!ids || claimedTenancies.has(ids.tenancy_id)) {
      ids = { tenant_id: newId('TNT-LEG'), tenancy_id: newId('TEN-LEG') };
    }
    claimedTenancies.add(ids.tenancy_id);

    await query(
      `UPDATE exit_invoices
          SET tenant_id = COALESCE(tenant_id, $2),
              tenancy_id = COALESCE(tenancy_id, $3)
        WHERE id = $1`,
      [r.id, ids.tenant_id, ids.tenancy_id]
    );
    console.log(`EXIT ${r.id}: identity linked`);
  }
}

async function backfillRefunds() {
  const rows = (await query(
    `SELECT id, tenant_code, exit_invoice_id, archive_id, tenant_name, tenant_phone
       FROM deposit_refunds
      WHERE tenant_id IS NULL OR tenancy_id IS NULL
      ORDER BY id`
  )).rows;

  for (const r of rows) {
    let ids = (await query(
      `SELECT tenant_id, tenancy_id FROM exit_invoices WHERE id = $1`,
      [r.exit_invoice_id]
    )).rows[0];

    if ((!ids || !ids.tenant_id || !ids.tenancy_id) && r.archive_id) {
      ids = (await query(`SELECT tenant_id, tenancy_id FROM tenancy_archive WHERE id = $1`, [r.archive_id])).rows[0];
    }

    if (!ids || !ids.tenant_id || !ids.tenancy_id) {
      ids = { tenant_id: newId('TNT-LEG'), tenancy_id: newId('TEN-LEG') };
    }

    await query(
      `UPDATE deposit_refunds
          SET tenant_id = COALESCE(tenant_id, $2),
              tenancy_id = COALESCE(tenancy_id, $3)
        WHERE id = $1`,
      [r.id, ids.tenant_id, ids.tenancy_id]
    );
    console.log(`REFUND ${r.id}: identity linked`);
  }
}

async function backfillUtilizations() {
  const rows = (await query(
    `SELECT id, deposit_refund_id, original_tenant_code, destination_tenant_code
       FROM deposit_refund_utilizations
      WHERE original_tenant_id IS NULL OR original_tenancy_id IS NULL
         OR destination_tenant_id IS NULL OR destination_tenancy_id IS NULL
      ORDER BY id`
  )).rows;

  for (const r of rows) {
    const source = (await query(
      `SELECT tenant_id, tenancy_id FROM deposit_refunds WHERE id = $1`,
      [r.deposit_refund_id]
    )).rows[0] || {};
    const dest = (await query(
      `SELECT tenant_id, active_tenancy_id FROM tenants WHERE tenant_code = $1`,
      [r.destination_tenant_code]
    )).rows[0] || {};

    await query(
      `UPDATE deposit_refund_utilizations
          SET original_tenant_id = COALESCE(original_tenant_id, $2),
              original_tenancy_id = COALESCE(original_tenancy_id, $3),
              destination_tenant_id = COALESCE(destination_tenant_id, $4),
              destination_tenancy_id = COALESCE(destination_tenancy_id, $5)
        WHERE id = $1`,
      [
        r.id,
        source.tenant_id || newId('TNT-LEG'),
        source.tenancy_id || newId('TEN-LEG'),
        dest.tenant_id || null,
        dest.active_tenancy_id || null,
      ]
    );
    console.log(`UTILIZATION ${r.id}: identity linked`);
  }
}

async function createIndexes() {
  for (const sql of INDEXES) {
    await query(sql);
  }

  const duplicateExits = (await query(
    `SELECT tenancy_id, COUNT(*)::int AS n
       FROM exit_invoices
      WHERE tenancy_id IS NOT NULL AND status = 'Finalized' AND exit_cancelled_at IS NULL
      GROUP BY tenancy_id HAVING COUNT(*) > 1`
  )).rows;
  const duplicateRefunds = (await query(
    `SELECT tenancy_id, COUNT(*)::int AS n
       FROM deposit_refunds
      WHERE tenancy_id IS NOT NULL AND cancelled_at IS NULL
      GROUP BY tenancy_id HAVING COUNT(*) > 1`
  )).rows;

  if (duplicateExits.length === 0) {
    await query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_exit_finalized_per_tenancy
         ON exit_invoices (tenancy_id)
        WHERE tenancy_id IS NOT NULL AND status = 'Finalized' AND exit_cancelled_at IS NULL`
    );
  } else {
    console.warn(`WARN ${duplicateExits.length} tenancies have multiple live finalized exits; duplicate index skipped. Application guards still apply.`);
  }

  if (duplicateRefunds.length === 0) {
    await query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_refund_live_per_tenancy
         ON deposit_refunds (tenancy_id)
        WHERE tenancy_id IS NOT NULL AND cancelled_at IS NULL`
    );
  } else {
    console.warn(`WARN ${duplicateRefunds.length} tenancies have multiple live refunds; duplicate index skipped. Application guards still apply.`);
  }
}

(async () => {
  console.log('[migrate-tenant-tenancy-identity] starting');
  await addColumns();
  await backfillLiveTenants();
  await backfillArchive();
  await backfillExitInvoices();
  await backfillRefunds();
  await backfillUtilizations();
  await createIndexes();
  console.log('OK tenant/tenancy identity migration complete');
  process.exit(0);
})().catch((e) => {
  console.error('[migrate-tenant-tenancy-identity] FAILED:', e);
  process.exit(1);
});
