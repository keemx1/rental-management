'use strict';
/**
 * Migration — refundable water deposit as a first-class category.
 *
 * Adds tenants.water_deposit_amount / tenants.water_deposit_paid so a refundable
 * WATER deposit is distinguishable from the refundable security deposit
 * (tenants.deposit_amount / deposit_paid). The Enhanced Monthly Report shows the
 * COMBINED figure in its Refundable Deposits column and keeps the split in the
 * records (report row fields deposit_security / deposit_water).
 *
 * Additive only: no existing column, row or behaviour is changed. Safe to run
 * repeatedly (schema.sql also carries these statements for fresh installs).
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { query } = require('../config/database');

(async () => {
  const statements = [
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS water_deposit_amount DECIMAL(10,2) NOT NULL DEFAULT 0`,
    `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS water_deposit_paid DECIMAL(10,2) NOT NULL DEFAULT 0`,
  ];
  for (const sql of statements) {
    await query(sql);
    console.log('  OK:', sql.replace(/ALTER TABLE tenants ADD COLUMN IF NOT EXISTS /, ''));
  }
  console.log('[migrate-water-deposits] done');
  process.exit(0);
})().catch((err) => {
  console.error('[migrate-water-deposits] FAILED:', err.message);
  process.exit(1);
});
