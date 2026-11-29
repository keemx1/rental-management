/**
 * v111 — Custom Notice recipient metadata (additive only).
 *
 * Landlord and External Recipient notices are saved as ordinary letter rows,
 * but they have no tenant code to supply a name/phone for the Documents Hub
 * share action. These nullable columns preserve the recipient identity that
 * was actually resolved at creation time — no tenant, landlord, unit or
 * property row is created for an external recipient.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const { query } = require('../config/database');

(async () => {
  try {
    await query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS recipient_type VARCHAR(24) NULL`);
    console.log('Column recipient_type added to documents.');
    await query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS recipient_name TEXT NULL`);
    console.log('Column recipient_name added to documents.');
    await query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS recipient_phone TEXT NULL`);
    console.log('Column recipient_phone added to documents.');
    await query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS recipient_properties TEXT NULL`);
    console.log('Column recipient_properties added to documents.');
    await query(`CREATE INDEX IF NOT EXISTS idx_documents_recipient_type ON documents (recipient_type)`);
    console.log('Custom-notice recipient index created.');
  } catch (e) {
    console.error('Migration failed:', e.message);
    process.exitCode = 1;
  } finally {
    process.exit(0);
  }
})();
