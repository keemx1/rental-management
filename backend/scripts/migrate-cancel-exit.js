require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { query } = require('../config/database');

(async () => {
  // CANCEL EXIT / REINSTATE TENANCY (Phase 2): a cancelled exit keeps its
  // finalized exit invoice as a permanent record, but its settlement — final
  // rent charged and ALL exit deductions — is nullified. The flag below is
  // the single source of truth: every money consumer (house collection
  // expected charges, monthly report exits) excludes cancelled exits.
  for (const [col, def] of [
    ['exit_cancelled_at', 'TIMESTAMPTZ NULL'],
    ['exit_cancelled_by', 'VARCHAR(128) NULL'],
    ['exit_cancelled_reason', 'TEXT NULL'],
  ]) {
    const exists = (await query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'exit_invoices' AND column_name = $1`, [col]
    )).rows.length;
    if (!exists) {
      await query(`ALTER TABLE exit_invoices ADD COLUMN ${col} ${def}`);
      console.log('OK exit_invoices.' + col + ' added');
    } else {
      console.log('SKIP exit_invoices.' + col + ' exists');
    }
  }

  // Deposits are commonly recorded directly on the tenant account (imported
  // data) with NO separate deposit payment row. A reinstatement must still
  // restore them — the payment link is optional (linked when a genuine
  // deposit payment exists; never invented when it does not).
  try {
    const notNull = (await query(
      `SELECT 1 FROM pg_attribute
        WHERE attrelid = 'deposit_reinstatements'::regclass AND attname = 'original_payment_id'
          AND attnotnull`
    )).rows.length;
    if (notNull) {
      await query(`ALTER TABLE deposit_reinstatements ALTER COLUMN original_payment_id DROP NOT NULL`);
      console.log('OK deposit_reinstatements.original_payment_id is now nullable');
    } else {
      console.log('SKIP deposit_reinstatements.original_payment_id already nullable');
    }
  } catch (e) {
    console.log('SKIP deposit_reinstatements payment-link relaxation:', e.message);
  }

  // FULL DEPOSIT RESTORATION (Phase 3): when an exit + pending refund are
  // cancelled, the deposit side records the RESTORATION explicitly — the full
  // original deposit restored and every exit deduction voided (never retained
  // against the restored deposit). The original figures stay in the exit
  // settlement history + audit.
  for (const [col, def] of [
    ['deposit_restored_amount', 'NUMERIC(14,2) NULL'],
    ['deductions_voided_amount', 'NUMERIC(14,2) NULL'],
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
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
