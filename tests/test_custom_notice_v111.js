/**
 * Acceptance test — v111 Custom Notice (Blank Letterhead) five recipient
 * paths + reliable long-document pagination.
 *
 *  1. Tenant / Unit / Property keep the existing tenant_codes request shape
 *     and auto-resolve saved name, unit, property and WhatsApp number.
 *  2. Landlord uses the saved landlord list, shows its registered properties,
 *     and scopes one / more / all properties while the landlord stays the
 *     sole recipient (never the tenants).
 *  3. External Recipient takes only a manual name + WhatsApp number and
 *     creates no tenant, landlord, unit or property record.
 *  4. Preview, creation, PDF download, WhatsApp share and Documents Hub
 *     tracking all work for every path; share uses the saved/manual number.
 *  5. Every generated PDF keeps the GEHPM letterhead, logo watermark, footer,
 *     stamp and signature. A 3+ page notice contains every entered line in
 *     order, including the complete final ending, in the actual PDF text.
 *
 * Fixtures: houses 999971/999970, tenants ZZCN-*, landlord ZZCN Landlord.
 * The WhatsApp sender is stubbed — no live message is ever sent.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const express = require('express');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const whatsapp = require('../backend/config/whatsapp');
const { extractPdfText } = require('./helpers/pdfText');

const HOUSE_A = '999971';
const HOUSE_B = '999970';
const T1 = 'ZZCN-01';
const T2 = 'ZZCN-02';
const LL_PHONE = '+254700001770';
const T1_PHONE = '+254700001771';
const T2_PHONE = '+254700001772';
const EXT_RAW = '0712345679';
const EXT_NORMAL = '254712345679';
const END_MARKER = 'ZZCN-FINAL-END-9931';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else {
    fail++;
    failures.push(label);
    console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : ''));
  }
}

const sharedDocs = [];
whatsapp.sendDocumentSmart = async (phone, filePath, caption) => {
  sharedDocs.push({ phone, filePath, caption, exists: fs.existsSync(filePath) });
  return { status: 'Sent', messageId: 'V111-SHARE' };
};

async function cleanup() {
  let filePaths = [];
  try {
    const docs = await query(
      `SELECT file_path FROM documents
        WHERE tenant_code LIKE 'ZZCN-%' OR recipient_name LIKE 'ZZCN%'
           OR property_name IN ($1, $2) OR house_paybill_number IN ($1, $2)`,
      [HOUSE_A, HOUSE_B]
    );
    filePaths = docs.rows.map((r) => r.file_path).filter(Boolean);
  } catch (_) {}
  for (const sql of [
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZCN-%' OR recipient_name LIKE 'ZZCN%'
       OR property_name IN ('${HOUSE_A}', '${HOUSE_B}') OR house_paybill_number IN ('${HOUSE_A}', '${HOUSE_B}')`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZCN-%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZCN-%'`,
    `DELETE FROM houses WHERE paybill_number IN ($1, $2)`,
    `DELETE FROM landlords WHERE name LIKE 'ZZCN Landlord%'`,
    `DELETE FROM audit_log WHERE entity_id LIKE 'ZZCN%' OR details::text LIKE '%ZZCN%'`,
  ]) {
    try { await query(sql, sql.includes('$1') ? [HOUSE_A, HOUSE_B] : []); } catch (e) { console.error('[cleanup]', e.message); }
  }
  for (const p of filePaths) { try { fs.unlinkSync(p); } catch (_) {} }
}

async function makeToken() {
  const u = (await query(
    `SELECT id, username, role FROM users WHERE is_active IS DISTINCT FROM false
      ORDER BY (role = 'admin') DESC, id LIMIT 1`
  )).rows[0];
  return jwt.sign({ sub: u.id, username: u.username, role: u.role }, process.env.JWT_SECRET, { expiresIn: '20m' });
}

async function main() {
  await cleanup();
  await query(
    `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
      VALUES ($1, 'ZZCN House A', 4, 'unknown'), ($2, 'ZZCN House B', 4, 'unknown')`,
    [HOUSE_A, HOUSE_B]
  );
  await store.createTenant({
    tenant_code: T1, name: 'ZZCN Tenant One', phone_number: T1_PHONE,
    property_name: 'ZZCN House A', house_id: HOUSE_A,
    rent_amount: 10000, deposit_amount: 10000, move_in_date: '2026-09-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  await store.createTenant({
    tenant_code: T2, name: 'ZZCN Tenant Two', phone_number: T2_PHONE,
    property_name: 'ZZCN House B', house_id: HOUSE_B,
    rent_amount: 12000, deposit_amount: 12000, move_in_date: '2026-09-01',
    rent_due_date: '2026-12-05', status: 'Active',
  });
  // createTenant stores the property from the house record; set the distinct
  // unit labels explicitly so this fixture exercises real saved unit data.
  await query(`UPDATE tenants SET unit_label = 'CN1' WHERE tenant_code = $1`, [T1]);
  await query(`UPDATE tenants SET unit_label = 'CN2' WHERE tenant_code = $1`, [T2]);
  const ll = (await query(
    `INSERT INTO landlords (name, phone) VALUES ('ZZCN Landlord', $1) RETURNING id`, [LL_PHONE]
  )).rows[0];
  await query(`UPDATE houses SET landlord_id = $1 WHERE paybill_number IN ($2, $3)`, [ll.id, HOUSE_A, HOUSE_B]);

  const app = express();
  app.use(express.json());
  app.use('/api/documents', require('../backend/routes/documents'));
  app.use('/api/landlords', require('../backend/routes/landlords'));
  const srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const PORT = srv.address().port;
  const token = await makeToken();
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async (method, p, body, base = '/api/documents') => {
    const res = await fetch(`http://127.0.0.1:${PORT}${base}${p}`, {
      method, headers: auth, body: body ? JSON.stringify(body) : undefined,
    });
    let json = null; try { json = await res.json(); } catch (_) {}
    return { status: res.status, json };
  };
  const docCount = async () => Number((await query(
    `SELECT COUNT(*)::int AS n FROM documents
      WHERE tenant_code LIKE 'ZZCN-%' OR recipient_name LIKE 'ZZCN%'`
  )).rows[0].n);
  const baseNotice = {
    subject: 'Notice for {{RECIPIENT_NAME}}',
    body: 'Dear {{RECIPIENT_NAME}},\nThis notice confirms the record for {{PROPERTY_NAME}}.\nYours faithfully,\nGEHPM Management',
    notice_date: '2026-11-29',
  };

  try {
    // ── 0. Static five-option surface + safe print pagination ─────────────
    const idx = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../frontend/js/app.js'), 'utf8');
    const apiJs = fs.readFileSync(path.join(__dirname, '../frontend/js/api.js'), 'utf8');
    const letterTpl = fs.readFileSync(path.join(__dirname, '../backend/templates/letter.html'), 'utf8');
    for (const value of ['tenant', 'unit', 'property', 'landlord', 'external']) {
      check(idx.includes(`name="cn-recipient-type" value="${value}"`), `0. recipient option present: ${value}`);
    }
    check(idx.includes('id="cn-landlord-property-list"') && idx.includes('id="cn-external-name"')
      && idx.includes('id="cn-external-phone"') && idx.includes('id="btn-cn-preview"'),
    '0b. landlord scoping + external fields + preview are in the modal');
    check(appJs.includes('cnBuildPayload') && appJs.includes('customNoticePreview')
      && appJs.includes('cnRenderLandlordProperties') && appJs.includes('doc.recipient_phone'),
    '0c. frontend branches all five paths + share fallback');
    check(apiJs.includes('customNoticePreview'), '0d. preview API method exposed');
    check(/@media print[\s\S]*?\.page-footer\s*\{\s*display:\s*none\s*!important/.test(letterTpl),
      '0e. opaque fixed footer hidden in print (native reserved footer used)');

    // ── 1. Saved landlord list exposes associated properties ──────────────
    const llList = await call('GET', '/', null, '/api/landlords');
    const savedLl = (llList.json?.landlords || []).find((l) => l.id === ll.id);
    check(llList.status === 200 && !!savedLl && savedLl.properties.length === 2,
      '1. landlord list shows both associated properties', savedLl && savedLl.properties.map((p) => p.house_name));
    check(savedLl?.phone === LL_PHONE, '1b. saved landlord phone auto-retrieved');

    // ── 2. Tenant / Unit / Property legacy request path ───────────────────
    const before = await docCount();
    let r = await call('POST', '/letters/custom-notice/preview', {
      tenant_codes: [T1], ...baseNotice,
    });
    check(r.status === 200 && r.json.html.includes('ZZCN Tenant One')
      && r.json.html.includes('GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS'),
    '2. tenant preview renders official letterhead without saving', r.json && Object.keys(r.json));
    check((await docCount()) === before, '2b. preview created no document');

    r = await call('POST', '/letters/custom-notice', { tenant_codes: [T1], ...baseNotice });
    check(r.status === 201 && r.json.created === 1 && r.json.sent === 0,
      '3. tenant notice created (legacy tenant_codes only, nothing sent)', r.json);
    const tenantDoc = await store.getDocument(r.json.results[0].doc_id);
    check(tenantDoc.tenant_code === T1 && tenantDoc.recipient_type === 'tenant'
      && tenantDoc.recipient_phone === T1_PHONE && tenantDoc.body_text.includes('ZZCN Tenant One')
      && tenantDoc.body_text.includes('ZZCN House A'),
    '3b. tenant name/unit/property + saved phone persisted', tenantDoc && {
      t: tenantDoc.tenant_code, p: tenantDoc.recipient_phone, b: tenantDoc.body_text,
    });

    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'unit', tenant_codes: [T2], ...baseNotice,
    });
    check(r.status === 201 && r.json.created === 1, '4. unit number notice created', r.json);
    const unitDoc = await store.getDocument(r.json.results[0].doc_id);
    check(unitDoc.unit_label === 'CN2' && unitDoc.recipient_phone === T2_PHONE,
      '4b. unit notice auto-retrieves its tenant unit + saved phone', unitDoc && {
        u: unitDoc.unit_label, p: unitDoc.recipient_phone,
      });

    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'property', tenant_codes: [T1, T2], ...baseNotice,
    });
    check(r.status === 201 && r.json.created === 2, '5. property notice creates one document per tenant', r.json);
    const propertyDocs = await Promise.all(r.json.results.map((x) => store.getDocument(x.doc_id)));
    check(propertyDocs.every((d) => d.body_text.includes('ZZCN House A') || d.body_text.includes('ZZCN House B')),
      '5b. each property notice is individualized with that tenant property');

    // ── 3. Landlord: all / one / invalid property scope ───────────────────
    r = await call('POST', '/letters/custom-notice/preview', {
      recipient_type: 'landlord',
      recipients: [{ landlord_id: ll.id, property_scope: 'all' }],
      ...baseNotice,
    });
    check(r.status === 200 && r.json.html.includes('ZZCN Landlord')
      && r.json.html.includes('All registered properties'),
    '6. landlord preview keeps the landlord as recipient', r.json && r.json.error);

    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'landlord',
      recipients: [{ landlord_id: ll.id, property_scope: 'all' }],
      ...baseNotice,
    });
    check(r.status === 201 && r.json.created === 1, '7. landlord all-properties notice created', r.json);
    const landlordAll = await store.getDocument(r.json.results[0].doc_id);
    const allProps = JSON.parse(landlordAll.recipient_properties || '[]');
    check(landlordAll.tenant_code === null && landlordAll.recipient_type === 'landlord'
      && landlordAll.recipient_name === 'ZZCN Landlord' && landlordAll.recipient_phone === LL_PHONE
      && allProps.length === 2 && landlordAll.resolved_recipient.includes('ZZCN House A')
      && landlordAll.resolved_recipient.includes('ZZCN House B'),
    '7b. landlord-only recipient, saved phone, both properties listed', landlordAll && {
      t: landlordAll.tenant_code, n: landlordAll.recipient_name, p: allProps.length,
    });

    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'landlord',
      recipients: [{
        landlord_id: ll.id, property_scope: 'specific',
        property_paybill_numbers: [HOUSE_B],
      }],
      ...baseNotice,
    });
    const landlordOne = await store.getDocument(r.json?.results?.[0]?.doc_id);
    check(r.status === 201 && r.json.created === 1 && landlordOne
      && JSON.parse(landlordOne.recipient_properties || '[]').length === 1
      && landlordOne.resolved_recipient.includes('ZZCN House B')
      && !landlordOne.resolved_recipient.includes('ZZCN House A'),
    '8. landlord one-property scope lists only the selected property', r.json);

    const beforeBad = await docCount();
    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'landlord',
      recipients: [{
        landlord_id: ll.id, property_scope: 'specific',
        property_paybill_numbers: ['999970', '999971', 'NOT-OURS'],
      }],
      ...baseNotice,
    });
    check(r.status === 400 && (await docCount()) === beforeBad,
      '8b. a property outside this landlord is refused, no document created', r.json);

    // ── 4. External recipient: manual name + number, no synthetic records ─
    const externalBefore = {
      tenants: Number((await query(`SELECT COUNT(*)::int n FROM tenants WHERE name = 'ZZCN External Reader'`)).rows[0].n),
      landlords: Number((await query(`SELECT COUNT(*)::int n FROM landlords WHERE name = 'ZZCN External Reader'`)).rows[0].n),
      houses: Number((await query(`SELECT COUNT(*)::int n FROM houses WHERE house_name = 'ZZCN External Reader'`)).rows[0].n),
    };
    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'external',
      recipients: [{ name: 'ZZCN External Reader', phone_number: EXT_RAW }],
      ...baseNotice,
    });
    check(r.status === 201 && r.json.created === 1, '9. external recipient notice created', r.json);
    const externalDoc = await store.getDocument(r.json.results[0].doc_id);
    check(externalDoc.tenant_code === null && externalDoc.recipient_type === 'external'
      && externalDoc.recipient_name === 'ZZCN External Reader'
      && externalDoc.recipient_phone === EXT_NORMAL
      && externalDoc.resolved_recipient.includes('External Recipient')
      && externalDoc.resolved_recipient.includes(EXT_NORMAL),
    '9b. manual name/number stored, external block rendered', externalDoc && {
      t: externalDoc.tenant_code, p: externalDoc.recipient_phone, b: externalDoc.resolved_recipient,
    });
    const externalAfter = {
      tenants: Number((await query(`SELECT COUNT(*)::int n FROM tenants WHERE name = 'ZZCN External Reader'`)).rows[0].n),
      landlords: Number((await query(`SELECT COUNT(*)::int n FROM landlords WHERE name = 'ZZCN External Reader'`)).rows[0].n),
      houses: Number((await query(`SELECT COUNT(*)::int n FROM houses WHERE house_name = 'ZZCN External Reader'`)).rows[0].n),
    };
    check(JSON.stringify(externalBefore) === JSON.stringify(externalAfter) && externalAfter.tenants === 0,
      '9c. external recipient created no tenant, landlord, unit or property record', externalAfter);

    const beforeBadExt = await docCount();
    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'external',
      recipients: [{ name: 'ZZCN Bad Phone', phone_number: '123' }],
      ...baseNotice,
    });
    check(r.status === 400 && (await docCount()) === beforeBadExt,
      '9d. invalid manual WhatsApp number refused', r.json);

    // Unsafe/internal variables remain blocked on every path.
    r = await call('POST', '/letters/custom-notice', {
      tenant_codes: [T1], subject: baseNotice.subject,
      body: 'Balance: {{OUTSTANDING_BALANCE}}', notice_date: baseNotice.notice_date,
    });
    check(r.status === 400 && /not allowed/.test(r.json.error || ''),
      '9e. internal financial placeholders still blocked in custom notices', r.json);

    // ── 5. Share routing, download + Documents Hub tracking ───────────────
    const shareCases = [
      { doc: tenantDoc, phone: T1_PHONE, label: 'tenant saved number' },
      { doc: landlordAll, phone: LL_PHONE, label: 'landlord saved number' },
      { doc: externalDoc, phone: EXT_NORMAL, label: 'external manual number' },
    ];
    for (const c of shareCases) {
      const s = await call('POST', `/${c.doc.id}/share-whatsapp`, {});
      const sent = sharedDocs.find((x) => x.filePath === c.doc.file_path);
      check(s.status === 200 && sent && sent.phone === c.phone && sent.exists,
        `10. WhatsApp share uses ${c.label}`, { status: s.status, sent });
      const audits = await store.listAuditLog('document', String(c.doc.id), 10);
      const shareAudit = audits.find((a) => a.action === 'document_shared_whatsapp');
      const auditDetails = typeof shareAudit?.details === 'string'
        ? JSON.parse(shareAudit.details) : shareAudit?.details;
      check(auditDetails?.recipient_type === c.doc.recipient_type,
        `10b. share audit records recipient type: ${c.doc.recipient_type}`, auditDetails);
    }
    const dl = await fetch(`http://127.0.0.1:${PORT}/api/documents/${externalDoc.id}/download`, { headers: auth });
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    check(dl.status === 200 && dlBuf.slice(0, 4).toString() === '%PDF',
      '11. external notice PDF downloads with the official letterhead pipeline');
    const listed = await call('GET', '/?q=ZZCN%20External&limit=50');
    check(listed.status === 200 && (listed.json.documents || []).some((d) => d.id === externalDoc.id),
      '11b. Documents Hub search finds the external recipient by name', listed.json?.total);

    // ── 6. 3+ page text fidelity + unchanged visual design ────────────────
    const longLines = [];
    for (let i = 1; i <= 180; i++) {
      const kind = i % 7 === 0 ? `• Bullet point ${i}` : i % 5 === 0 ? `Heading ${i}: Compliance review`
        : `${i}. Numbered clause ${i} — the management record remains accurate and complete.`;
      longLines.push(kind);
    }
    longLines.push(`FINAL DECLARATION: ${END_MARKER} — end of notice.`);
    r = await call('POST', '/letters/custom-notice', {
      recipient_type: 'external',
      recipients: [{ name: 'ZZCN Long Reader', phone_number: '0712345688' }],
      subject: 'Detailed Pagination Acceptance Notice',
      body: longLines.join('\n'),
      notice_date: '2026-11-29',
    });
    check(r.status === 201 && r.json.created === 1, '12. 3+ page notice created', r.json);
    const longDoc = await store.getDocument(r.json.results[0].doc_id);
    const pdf = extractPdfText(longDoc.file_path);
    check(pdf.pages >= 3, `13. generated PDF has ${pdf.pages} pages (>= 3 required)`);
    const allLinesPresentInOrder = (() => {
      let cursor = -1;
      for (const line of longLines) {
        const needle = line.replace(/\s+/g, '');
        const at = pdf.text.replace(/\s+/g, '').indexOf(needle, cursor + 1);
        if (at < 0) return { ok: false, line };
        cursor = at;
      }
      return { ok: true };
    })();
    check(allLinesPresentInOrder.ok,
      '13b. every entered heading, numbered clause and bullet appears in order in the PDF text',
      allLinesPresentInOrder);
    check(pdf.text.includes(END_MARKER) && pdf.text.indexOf(END_MARKER) > pdf.text.indexOf(longLines[longLines.length - 2]),
      '13c. final ending is complete and remains the last entered line', pdf.text.slice(-260));
    check(pdf.pageTexts[pdf.pages - 1].includes('Official Stamp:')
      && pdf.pageTexts[pdf.pages - 1].includes('Signature:'),
    '13d. signature and stamp block are present on the final PDF page');
    check(pdf.text.includes('GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS')
      && pdf.text.includes('Find a Home. Leave the managements to Us.')
      && pdf.text.includes('Gutenberg Elite Home &Property managements')
      && pdf.text.includes('Official Stamp:')
      && pdf.text.includes('Signature:'),
    '14. letterhead, repeating footer, stamp and signature survive pagination');
    check(!pdf.text.includes('Page 0 of 0') && /Page\s*1\s*of\s*\d+/.test(pdf.text),
      '14b. native footer reports real page numbers on every page', pdf.text.slice(-260));
    const pdfBuf = fs.readFileSync(longDoc.file_path);
    const imageCount = (pdfBuf.toString('latin1').match(/\/Subtype\s*\/Image/g) || []).length;
    check(imageCount >= 2 && !pdf.text.includes('{{'),
      '14c. logo watermark/stamp images present and no raw placeholders remain', { imageCount });
    check(longDoc.body_text.split('\n').length === longLines.length,
      '14d. stored body is exactly the entered text (no omission, duplication or reordering)');

    console.log('\n(no real messages were sent — WhatsApp sender stubbed)');
  } finally {
    srv.close();
  }
}

main()
  .then(async () => {
    await cleanup();
    console.log(`\n===============================\nRESULT: ${pass} passed, ${fail} failed`);
    if (failures.length) console.log('FAILURES:\n - ' + failures.join('\n - '));
    process.exit(fail ? 1 : 0);
  })
  .catch(async (e) => {
    console.error(e);
    try { await cleanup(); } catch (_) {}
    process.exit(1);
  });
