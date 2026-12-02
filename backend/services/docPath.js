/**
 * Resolve a stored document `file_path` to a path that exists on THIS machine.
 *
 * Documents were originally generated on the Windows host, so the `documents`
 * table stores absolute Windows paths:
 *
 *   C:\apps\rental_messaging\backend\storage\documents\GEHPM-RCT-....pdf
 *
 * After migrating to the Linux/Coolify host the same file lives under
 * DOCUMENTS_DIR (/app/backend/storage/documents). Rewriting ~1,270 rows would
 * fix the VPS but break every local Windows run, so instead we resolve at read
 * time:
 *
 *   1. keep the stored path when it already exists (local Windows / new docs)
 *   2. otherwise fall back to DOCUMENTS_DIR/<basename> (Linux host)
 *   3. otherwise return the original path so callers fail exactly as before
 *
 * Nothing is written back to the database — receipt identity, filenames,
 * amounts and dates are never touched. Regenerating a document still persists
 * the fresh machine-native path as it always did.
 */
const fs = require('fs');
const path = require('path');

const DOCUMENTS_DIR = path.join(__dirname, '..', 'storage', 'documents');

/**
 * Basename that works for BOTH separators. `path.basename` is platform
 * specific: on Linux a backslash is an ordinary character, so a Windows path
 * would come back whole. Normalising first keeps this correct everywhere.
 */
function baseName(p) {
  const s = String(p).replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function safeExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch (_) {
    return false;
  }
}

/** Stored file_path -> real on-disk path (or the original when unresolved). */
function resolveDocPath(filePath) {
  if (!filePath) return filePath;
  if (safeExists(filePath)) return filePath;

  const base = baseName(filePath);
  if (base && base !== '.' && base !== '..') {
    const alt = path.join(DOCUMENTS_DIR, base);
    if (alt !== filePath && safeExists(alt)) return alt;
  }
  return filePath;
}

/** Convenience for the many `fs.existsSync(doc.file_path)` guards. */
function docFileExists(filePath) {
  return safeExists(resolveDocPath(filePath));
}

module.exports = { DOCUMENTS_DIR, resolveDocPath, docFileExists, baseName };
