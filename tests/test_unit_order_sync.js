/**
 * Regression suite — canonical unit ordering and cross-sheet synchronisation.
 *
 * Read-only against production data except for a temporary API download; no
 * tenant, payment, receipt or message is created or changed.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const ExcelJS = require('exceljs');
const store = require('../backend/storage/store');
const { query } = require('../backend/config/database');
const {
  auditUnitSequence,
  isCanonicalOrder,
  sortUnitRecords,
} = require('../backend/services/unitOrder');
const { validateEnhancedReportSync } = require('../backend/services/reportSync');

const BASE = 'http://127.0.0.1:3003/api';
const PERIOD = '2026-11';
const HOUSE_BLUE = '198';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra ? ` -> ${JSON.stringify(extra)}` : '')); }
}

const labels = (records) => records.map((r) => r.unit_number || r.unit);
const rec = (property, unit, extra = {}) => ({ property_name: property, unit_number: unit, ...extra });

async function makeToken() {
  const u = (await query(
    `SELECT id, username, role FROM users WHERE is_active IS DISTINCT FROM false
      ORDER BY (role = 'admin') DESC, id LIMIT 1`
  )).rows[0];
  return jwt.sign({ sub: u.id, username: u.username, role: u.role }, process.env.JWT_SECRET, { expiresIn: '15m' });
}

async function main() {
  // ── Pure ordering rules (complete records move together) ──────────────────
  const blue = [
    rec('BLUE HOUSE', 'B10', { tenant_name: 'Tenant 10', balance: 1000 }),
    rec('BLUE HOUSE', 'B2', { tenant_name: 'Tenant 2', balance: 2000 }),
    rec('BLUE HOUSE', 'B1', { tenant_name: 'Tenant 1', balance: 3000 }),
    rec('BLUE HOUSE', 'B9', { tenant_name: 'Tenant 9', balance: 4000 }),
  ];
  const blueSorted = sortUnitRecords(blue);
  check(JSON.stringify(labels(blueSorted)) === JSON.stringify(['B1', 'B2', 'B9', 'B10']),
    `1.1 B10 sorts after B9 and B2 (natural number order) got ${labels(blueSorted).join(',')}`);
  check(blueSorted.every((r) => r.balance === blue.find((o) => o.unit_number === r.unit_number).balance
    && r.tenant_name === blue.find((o) => o.unit_number === r.unit_number).tenant_name),
  '1.2 sorting keeps every tenant and balance attached to its unit');

  const sunrise = sortUnitRecords([
    rec('SUNRISE APARTMENT', 'SB8'),
    rec('SUNRISE APARTMENT', 'SB10'),
    rec('SUNRISE APARTMENT', 'SB8 STAIRS'),
    rec('SUNRISE APARTMENT', 'SB9'),
  ]);
  check(JSON.stringify(labels(sunrise)) === JSON.stringify(['SB8 STAIRS', 'SB8', 'SB9', 'SB10']),
    `1.3 SB8 STAIRS precedes SB8, then SB9/SB10 got ${labels(sunrise).join(',')}`);

  const luxuryWithout = sortUnitRecords([
    rec('LUXURY APARTMENT', 'C602'),
    rec('LUXURY APARTMENT', 'C601'),
    rec('LUXURY APARTMENT', 'GAO1'),
  ]);
  check(JSON.stringify(labels(luxuryWithout)) === JSON.stringify(['GAO1', 'C601', 'C602']),
    `1.4 GAO1 keeps the GA01 slot and C602 follows C601 when registered got ${labels(luxuryWithout).join(',')}`);
  const optionalAudit = auditUnitSequence(
    [rec('LUXURY APARTMENT', 'GAO1'), rec('LUXURY APARTMENT', 'C601')],
    { 'LUXURY APARTMENT': 41 }
  );
  check(!optionalAudit.issues.some((i) => i.type === 'MISSING_UNIT' && i.unit === 'C602'),
    '1.5 unregistered C602 is never invented into the register');
  check(optionalAudit.issues.some((i) => i.type === 'LABEL_VARIATION' && i.unit === 'GAO1'),
    '1.6 GAO1 is kept but flagged for verification');

  const bluegum = labels(sortUnitRecords([
    rec('BLUEGUM APARTMENTS', 'BH50'),
    rec('BLUEGUM APARTMENTS', 'BH10'),
    rec('BLUEGUM APARTMENTS', 'BH49'),
    rec('BLUEGUM APARTMENTS', 'BH2'),
  ]));
  check(JSON.stringify(bluegum) === JSON.stringify(['BH2', 'BH10', 'BH49', 'BH50']),
    `1.7 BH49 is the last actual unit; an unexpected BH50 still sorts naturally got ${bluegum.join(',')}`);

  const executive = sortUnitRecords([
    rec('EXECUTIVE APARTMENTS', 'EX802'),
    rec('EXECUTIVE APARTMENTS', 'MANAGEMENT'),
    rec('EXECUTIVE APARTMENTS', 'EX701'),
    rec('EXECUTIVE APARTMENTS', 'EX001'),
  ]);
  check(labels(executive)[0] === 'MANAGEMENT' && labels(executive)[labels(executive).length - 1] === 'EX802',
    '1.8 MANAGEMENT stays visible without displacing the final registered unit');
  const executiveAudit = auditUnitSequence(executive, { 'EXECUTIVE APARTMENTS': 49 });
  check(executiveAudit.issues.some((i) => i.type === 'NON_UNIT_RECORD' && i.unit === 'MANAGEMENT'),
    '1.9 MANAGEMENT is flagged as a non-unit account, never deleted');
  check(executiveAudit.issues.some((i) => i.type === 'MISSING_UNIT' && i.unit === 'EX706'),
    '1.10 missing EX706 is flagged for verification, never created');

  const sunriseAudit = auditUnitSequence(
    [rec('SUNRISE APARTMENT', 'SB8 STAIRS'), rec('SUNRISE APARTMENT', 'SB8'), rec('SUNRISE APARTMENT', 'SB12-R')],
    { 'SUNRISE APARTMENT': 29 }
  );
  check(sunriseAudit.issues.some((i) => i.type === 'EXTRA_UNIT' && i.unit === 'SB12-R'),
    '1.11 SB12-R is preserved and flagged as an extra registered record');
  const duplicateAudit = auditUnitSequence(
    [rec('BLUE HOUSE', 'B1'), rec('BLUE HOUSE', 'B1')],
    { 'BLUE HOUSE': 44 }
  );
  check(duplicateAudit.issues.some((i) => i.type === 'DUPLICATE_UNIT' && i.unit === 'B1'),
    '1.12 duplicate unit records are flagged, never merged');

  // ── Live report ordering and full-data reconciliation ────────────────────
  const report = await store.buildEnhancedMonthlyReport(PERIOD, null);
  check(report.units.some((u) => u.property_name === 'BLUE HOUSE' && u.unit_number === 'B9')
    && report.units.some((u) => u.property_name === 'BLUE HOUSE' && u.unit_number === 'B10'),
  '2.1 the live register contains both B9 and B10');
  const blueUnits = report.units.filter((u) => u.property_name === 'BLUE HOUSE').map((u) => u.unit_number);
  check(blueUnits.indexOf('B9') < blueUnits.indexOf('B10'),
    '2.2 the live report places B9 before B10');

  const houseAudits = {};
  for (const h of (await query('SELECT paybill_number, house_name FROM houses ORDER BY house_name')).rows) {
    houseAudits[h.house_name] = (await store.buildEnhancedMonthlyReport(PERIOD, h.paybill_number)).unit_sequence_audit;
  }
  check(houseAudits['EXECUTIVE APARTMENTS']?.issues.some((i) => i.type === 'MISSING_UNIT' && i.unit === 'EX706'),
    '2.3 the served Executive report flags missing EX706');
  check(houseAudits['SUNRISE APARTMENT']?.issues.some((i) => i.type === 'EXTRA_UNIT' && i.unit === 'SB12-R'),
    '2.4 the served Sunrise report flags extra SB12-R');
  check(houseAudits['LUXURY APARTMENT']?.issues.some((i) => i.type === 'LABEL_VARIATION' && i.unit === 'GAO1'),
    '2.5 the served Luxury report flags GAO1 without renaming it');

  const dataSync = validateEnhancedReportSync(report);
  check(dataSync.ok, '2.6 every report-derived total reconciles before export', dataSync.failures);
  check(dataSync.checks.length >= 25,
    `2.7 validation covers at least 25 checks (got ${dataSync.checks.length})`);

  // ── Served registration/list views use the same order ───────────────────
  const token = await makeToken();
  const tenantListRes = await fetch(`${BASE}/tenants`, { headers: { Authorization: `Bearer ${token}` } });
  const tenantList = tenantListRes.ok ? (await tenantListRes.json()).tenants || [] : [];
  check(tenantListRes.ok && isCanonicalOrder(tenantList, {
    propertyOf: (r) => r.property_name || r.house_name || '',
    unitOf: (r) => r.unit_label || r.tenant_code || '',
  }), '2.8 tenant registration/list view is canonically ordered');
  const futureListRes = await fetch(`${BASE}/future-tenancies`, { headers: { Authorization: `Bearer ${token}` } });
  const futureList = futureListRes.ok ? (await futureListRes.json()).future_tenancies || [] : [];
  check(futureListRes.ok && isCanonicalOrder(futureList, {
    propertyOf: (r) => r.property_name || '',
    unitOf: (r) => r.unit_label || r.tenant_code || '',
  }), '2.9 future-tenancy registration/list view is canonically ordered');

  // ── Served workbook: same order and all 12 sheets agree ──────────────────
  const res = await fetch(`${BASE}/monthly-reports/${PERIOD}/enhanced/excel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ house_paybill: HOUSE_BLUE }),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  check(res.status === 200 && buf.slice(0, 2).toString() === 'PK',
    `3.1 served enhanced Excel returned (HTTP ${res.status})`);
  if (res.status === 200) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const blueReport = await store.buildEnhancedMonthlyReport(PERIOD, HOUSE_BLUE);
    const workbookSync = validateEnhancedReportSync(blueReport, wb);
    check(workbookSync.ok, '3.2 served workbook passes the full cross-sheet sync gate', workbookSync.failures);
    check(wb.worksheets.length === 12, `3.3 all 12 worksheets preserved (got ${wb.worksheets.length})`);
    const main = wb.getWorksheet('Enhanced Monthly Report');
    const rowOf = (unit) => {
      for (let n = 7; n <= main.rowCount; n++) {
        if (String(main.getRow(n).getCell(1).value || '').trim() === unit) return n;
      }
      return -1;
    };
    check(rowOf('B9') > 0 && rowOf('B10') > rowOf('B9'),
      `3.4 workbook row order places B10 after B9 (${rowOf('B9')} -> ${rowOf('B10')})`);
    const perf = wb.getWorksheet('2 Rent Performance');
    check(perf && String(perf.getRow(7).getCell(1).value || '').trim() === 'B1',
      '3.5 Rent Performance starts from the same canonical first unit');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('Failures:\n- ' + failures.join('\n- '));
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
