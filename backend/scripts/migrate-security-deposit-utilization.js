require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { query } = require('../config/database');

// SECURITY DEPOSIT UTILISATION ACROSS ACTIVE TENANCIES (v103).
// Additive columns only: v102 DEPOSIT REFUND UTILIZATION rows keep their
// defaults and behaviour. No new cash/payment rows are created.
const COLUMNS = [
  ['deposit_refunds', 'utilization_settlement_status', 'VARCHAR(32) NULL'],
  ['deposit_refunds', 'utilization_settlement_ref', 'VARCHAR(64) NULL'],
  ['deposit_refunds', 'utilization_settlement_date', 'DATE NULL'],
  ['deposit_refund_utilizations', 'receipt_number', 'VARCHAR(64) NULL'],
  ['deposit_refund_utilizations', 'settlement_mode', "VARCHAR(40) NOT NULL DEFAULT 'deposit_refund_utilization'"],
  ['deposit_refund_utilizations', 'settlement_label', "VARCHAR(64) NOT NULL DEFAULT 'DEPOSIT REFUND UTILIZATION'"],
  ['deposit_refund_utilizations', 'previous_outstanding', 'NUMERIC(14,2) NULL'],
  ['deposit_refund_utilizations', 'remaining_outstanding', 'NUMERIC(14,2) NULL'],
  ['deposit_refund_utilizations', 'idempotency_key', 'VARCHAR(128) NULL'],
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
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_dru_idempotency ON deposit_refund_utilizations (idempotency_key) WHERE idempotency_key IS NOT NULL`);
  console.log('OK security deposit utilization migration complete');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
