require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { query } = require('../config/database');

(async () => {
  // DEPOSIT REFUND UTILIZATION ON ANOTHER UNIT (final enhancement):
  // an authorized, management-approved allocation of a finalized deposit
  // refund's available balance to charges on ANY unit. It is an INTERNAL
  // transaction (unique GEHPM-DRU reference) — never a cash/M-Pesa/bank
  // payment — and it preserves the original deposit reference and payment
  // date separately from the utilization reference and date.
  await query(`
    CREATE TABLE IF NOT EXISTS deposit_refund_utilizations (
      id SERIAL PRIMARY KEY,
      utilization_ref VARCHAR(64) UNIQUE NOT NULL,
      batch_ref VARCHAR(64) NULL,
      deposit_refund_id INTEGER NOT NULL,
      exit_invoice_id INTEGER NULL,
      exit_number VARCHAR(64) NULL,
      original_tenant_code VARCHAR(64) NOT NULL,
      source_house_paybill VARCHAR(32) NULL,
      source_unit VARCHAR(64) NULL,
      destination_tenant_code VARCHAR(64) NOT NULL,
      destination_house_paybill VARCHAR(32) NULL,
      destination_unit VARCHAR(64) NULL,
      amount_utilized NUMERIC(14, 2) NOT NULL DEFAULT 0,
      allocation_breakdown JSONB NULL,
      utilization_date DATE NOT NULL,
      owner_authorization TEXT NOT NULL,
      approved_by VARCHAR(128) NOT NULL,
      notes TEXT NULL,
      original_deposit_reference VARCHAR(128) NULL,
      original_deposit_receipt VARCHAR(64) NULL,
      original_deposit_date DATE NULL,
      receipt_document_id INTEGER NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_dru_refund ON deposit_refund_utilizations (deposit_refund_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_dru_destination ON deposit_refund_utilizations (destination_tenant_code)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_dru_original ON deposit_refund_utilizations (original_tenant_code)`);

  for (const [col, def] of [
    ['amount_utilized', 'NUMERIC(14,2) NOT NULL DEFAULT 0'],
  ]) {
    const exists = (await query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'deposit_refunds' AND column_name = $1`, [col]
    )).rows.length;
    if (!exists) {
      await query(`ALTER TABLE deposit_refunds ADD COLUMN ${col} ${def}`);
      console.log('OK deposit_refunds.' + col + ' added');
    } else {
      console.log('SKIP deposit_refunds.' + col + ' exists');
    }
  }
  console.log('OK deposit_refund_utilizations ready');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
