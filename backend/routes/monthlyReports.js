const express = require('express');
const { requireAuthActive } = require('../middleware/auth');
const store = require('../storage/store');
const ExcelJS = require('exceljs');
const { streamWorkbook } = require('../services/excelStream');
const { resolveLogoPath, getLogoExtension } = require('../services/logo');
const { finishSheet } = require('../services/excelFormat');
const { validateEnhancedReportSync } = require('../services/reportSync');

const router = express.Router();

/**
 * Read-only export gate. Nothing is rewritten to pass a check: a mismatch is
 * surfaced to the caller so stale/disconnected figures cannot be exported.
 */
function enforceReportSync(res, data, workbook = null) {
  const validation = validateEnhancedReportSync(data, workbook);
  if (validation.ok) return validation;
  console.error('[Enhanced Report Sync]', validation.failures.join(', '));
  if (!res.headersSent) {
    res.status(409).json({
      error: 'Enhanced report synchronization verification failed',
      failures: validation.failures,
      validation,
    });
  }
  return validation;
}

router.use(requireAuthActive);

// ─── Water Bill Report (read-only reporting over recorded invoices) ───────
// Never touches creation/approval flows — it only reads water_invoices.

router.get('/water/report', async (req, res) => {
  try {
    const data = await store.buildWaterBillReport({
      house_paybill: req.query.house_paybill,
      billing_month: req.query.billing_month,
      unit: req.query.unit || null,
    });
    res.json({ report: data });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to build water bill report' });
  }
});

router.post('/water/pdf', async (req, res) => {
  try {
    const { generateWaterBillReportPdf } = require('../services/documentStore');
    const data = await store.buildWaterBillReport({
      house_paybill: req.body?.house_paybill,
      billing_month: req.body?.billing_month,
      unit: req.body?.unit || null,
    });
    const pdf = await generateWaterBillReportPdf(data, req.user?.username);
    if (!pdf) return res.status(500).json({ error: 'Failed to generate water bill report PDF' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${pdf.filename}"`);
    return res.sendFile(pdf.file_path);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to generate water bill report PDF' });
  }
});

router.post('/water/send', async (req, res) => {
  try {
    const { house_paybill, billing_month, unit, phone } = req.body || {};
    if (!phone) return res.status(400).json({ error: 'phone required' });
    const { generateWaterBillReportPdf } = require('../services/documentStore');
    const data = await store.buildWaterBillReport({ house_paybill, billing_month, unit: unit || null });
    const pdf = await generateWaterBillReportPdf(data, req.user?.username);
    if (!pdf) return res.status(500).json({ error: 'Failed to generate water bill report PDF' });

    const caption = `Hello, please find attached the Water Bill Report for ${data.property_name} (${data.billing_month_label}).`;
    let waStatus = 'Failed';
    let waReason = null;
    try {
      const { sendDocumentSmart } = require('../config/whatsapp');
      const r = await sendDocumentSmart(phone, pdf.file_path, caption);
      waStatus = r.status;
      waReason = r.failureReason || (r.status === 'Failed' ? 'provider could not deliver the PDF' : null);
    } catch (err) {
      waStatus = 'Failed';
      waReason = err.message;
    }
    await store.logMessage({
      tenantId: null,
      messageType: 'Water Bill Report',
      messageBody: waStatus === 'Sent'
        ? `Water bill report sent successfully (${data.property_name}, ${data.billing_month_label})`
        : `Failed to send water bill report: ${waReason || 'unknown error'}`,
      status: waStatus,
      failureReason: waReason,
    });
    if (waStatus !== 'Sent') {
      return res.status(502).json({ error: 'WhatsApp delivery failed: ' + (waReason || 'could not deliver the PDF') });
    }
    res.json({ success: true, message: 'Water bill report sent via WhatsApp' });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to send water bill report' });
  }
});

// List all monthly reports
router.get('/', async (req, res) => {
  try {
    const reports = await store.listMonthlyReports();
    res.json({ reports });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list monthly reports: ' + err.message });
  }
});

// Get enhanced monthly report (unit-by-unit financial detail)
router.get('/:month/enhanced', async (req, res) => {
  try {
    const { month } = req.params;
    const housePaybill = req.query.house_paybill || null;
    const data = await store.buildEnhancedMonthlyReport(month, housePaybill);
    const validation = enforceReportSync(res, data);
    if (!validation.ok) return;
    res.json({ report: data, sync_validation: validation });
  } catch (err) {
    console.error('[Enhanced Report]', err);
    res.status(500).json({ error: 'Failed to generate enhanced report: ' + err.message });
  }
});

// Download enhanced monthly report as Excel
router.post('/:month/enhanced/excel', async (req, res) => {
  try {
    const { month } = req.params;
    const housePaybill = req.body?.house_paybill || null;
    const data = await store.buildEnhancedMonthlyReport(month, housePaybill);
    // Landlord pack: read-only datasets for the additional sheets.
    // Existing workflows and the sheet below are untouched.
    const pack = await store.buildLandlordPack(month, housePaybill);

    const workbook = new ExcelJS.Workbook();

    { // Sheet 1: Executive Summary (new — existing sheets below unchanged).
      const LS = require('../services/landlordSheets');
      const _mn = ['January','February','March','April','May','June','July','August','September','October','November','December'];
      const [_y, _m] = month.split('-');
      LS.buildExecutiveSummarySheet(
        workbook, data, pack,
        `${_mn[parseInt(_m, 10) - 1]} ${_y}`,
        data.property_name ? ` - ${data.property_name}` : ' - All Properties'
      );
    }

    const ws = workbook.addWorksheet('Enhanced Monthly Report', {
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:6' },
    });

    // Column order follows the management specification. Tenant identity and
    // Deposit columns are retained (after the specified columns) so no existing
    // data column is lost; Deposit does NOT enter Rent Due.
    const lastCol = 'Q';
    ws.columns = [
      { key: 'unit', width: 10 },      // A Unit Number
      { key: 'water', width: 10 },     // B
      { key: 'garbage', width: 10 },   // C
      { key: 'penalty', width: 10 },   // D
      { key: 'rent', width: 10 },      // E
      { key: 'bf', width: 10 },        // F
      { key: 'due', width: 10 },       // G
      { key: 'paid', width: 10 },      // H
      { key: 'receipt', width: 20 },   // I
      { key: 'ref', width: 20 },       // J
      { key: 'date', width: 12 },      // K
      { key: 'balance', width: 10 },   // L
      { key: 'status', width: 14 },    // M
      { key: 'payments', width: 22 },  // N
      { key: 'tenant', width: 24 },    // O
      { key: 'phone', width: 12 },     // P
      { key: 'deposit', width: 10 },   // Q
    ];

    const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const [yr, mo] = month.split('-');
    const monthLabel = `${monthNames[parseInt(mo, 10) - 1]} ${yr}`;
    const propLabel = data.property_name ? ` - ${data.property_name}` : ' - All Properties';

    // Logo
    ws.insertRow(1, []);
    ws.mergeCells(`A1:${lastCol}1`);
    ws.getRow(1).height = 120;
    const logoPath = resolveLogoPath();
    if (logoPath) {
      const imageId = workbook.addImage({ filename: logoPath, extension: getLogoExtension() });
      ws.addImage(imageId, { tl: { col: 7.4, row: 0.1 }, ext: { width: 100, height: 100 } });
    }

    // Title
    ws.insertRow(2, [`GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS - ENHANCED MONTHLY REPORT${propLabel}`]);
    ws.mergeCells(`A2:${lastCol}2`);
    ws.getCell('A2').font = { bold: true, size: 13 };
    ws.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(2).height = 28;

    ws.insertRow(3, [`Period: ${monthLabel}`]);
    ws.mergeCells(`A3:${lastCol}3`);
    ws.getCell('A3').font = { size: 11, italic: true };
    ws.getCell('A3').alignment = { horizontal: 'center' };
    ws.getRow(3).height = 20;
    ws.insertRow(4, []);

    // ─── SECTION 1: Unit-by-Unit Financial Table ───
    ws.insertRow(5, ['DETAILED UNIT-BY-UNIT FINANCIAL TABLE']);
    ws.mergeCells(`A5:${lastCol}5`);
    ws.getCell('A5').font = { bold: true, size: 12 };
    ws.getRow(5).height = 22;

    const hdr = ws.addRow([
      'Unit Number', 'Water (KES)', 'Garbage (KES)', 'Penalty (KES)',
      'Monthly Rent (KES)', 'Balance B/F (KES)', 'Rent Due (KES)', 'Rent Paid (KES)',
      'Receipt No.', 'Transaction Reference', 'Payment Date', 'Balance (KES)',
      'Status', 'Payments (expandable details)', 'Tenant Name', 'Telephone', 'Deposit (KES)',
    ]);
    hdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    hdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
    hdr.height = 20;
    hdr.eachCell(c => { c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });

    // Data rows with LIVE Excel formulas: Monthly Rent Due = SUM(rent
    // components), Balance = Rent Due − Rent Paid. Ranges are dynamic per
    // property (first data row 7 → last populated row).
    const firstDataRow = 7;
    let lastDataRow = firstDataRow - 1;
    // Key by position, not by unit label: the same label can legitimately
    // exist in two properties, and every row must keep its own drill-down.
    const mainRowByIndex = new Map();
    const rentPaidFormulaByRow = new Map();
    for (const [unitIndex, u] of data.units.entries()) {
      const r = ws.addRow([
        u.unit_number,
        Number(u.water || 0), Number(u.garbage || 0), Number(u.penalty || 0),
        Number(u.monthly_rent || 0), Number(u.balance_bf || 0),
        Number(u.rent_due || 0), Number(u.rent_paid || 0),
        u.receipt_no, u.transaction_ref, u.payment_date || '',
        Number(u.balance || 0), u.status, '',
        u.tenant_name, u.telephone || '', Number(u.deposit || 0),
      ]);
      lastDataRow = r.number;
      const n = r.number;
      mainRowByIndex.set(unitIndex, n);
      // Rent Due = Water + Garbage + Penalty + Monthly Rent + signed B/F.
      // Deposit is preserved in column Q but is deliberately excluded.
      r.getCell(7).value = { formula: `SUM(B${n}:F${n})`, result: Number(u.rent_due || 0) };
      r.getCell(7).numFmt = '#,##0.##';
      // Rent Paid = the qualifying amount shown in the drill-down breakdown
      // (Payment History column Q), plus signed prior credits / scoped audited
      // corrections. Never counts a security deposit as rent or rewrites a
      // stored receipt.
      const priorCredit = Number(u.prior_credit || 0);
      const creditPart = priorCredit > 0 ? `+${priorCredit}` : priorCredit < 0 ? `-${Math.abs(priorCredit)}` : '';
      const paidFormula = `SUMIFS('Payment History'!$Q:$Q,'Payment History'!$A:$A,$A${n})` + creditPart;
      rentPaidFormulaByRow.set(n, paidFormula);
      r.getCell(8).value = { formula: paidFormula, result: Number(u.rent_paid || 0) };
      r.getCell(8).numFmt = '#,##0.##';
      // VALUE() keeps the balance numeric whether Rent Paid is a plain SUMIFS
      // or the clickable HYPERLINK(SUMIFS(...)) written after the breakdown.
      r.getCell(12).value = { formula: `G${n}-VALUE(H${n})`, result: Number(u.balance || 0) };
      r.getCell(12).numFmt = '#,##0.##';
      r.getCell(17).numFmt = '#,##0.##';
      r.eachCell(c => { c.font = { size: 9 }; c.alignment = { vertical: 'middle' }; });
      // Receipt/Reference/Date carry ALL of the month's payments (chronological,
      // matched line-by-line) — wrapped so every entry stays visible.
      for (const cc of [9, 10, 11]) r.getCell(cc).alignment = { wrapText: true, vertical: 'top' };
      const sc = r.getCell(13);
      if (u.status === 'CLEARED') sc.font = { bold: true, color: { argb: 'FF16A34A' }, size: 9 };
      else if (u.status === 'PARTIALLY PAID') sc.font = { bold: true, color: { argb: 'FFF59E0B' }, size: 9 };
      else if (u.status === 'UNPAID') sc.font = { bold: true, color: { argb: 'FFDC2626' }, size: 9 };
      else if (u.status === 'VACANT') r.eachCell(c => { c.font = { size: 9, italic: true, color: { argb: 'FF94A3B8' } }; });
      else if (u.status === 'BOOKED') r.eachCell(c => { c.font = { size: 9, italic: true, color: { argb: 'FF6366F1' } }; });
      else if (u.status === 'OVERPAYMENT') sc.font = { bold: true, color: { argb: 'FF2563EB' }, size: 9 };
    }

    // Totals row — SUM formulas over the actual data range (dynamic per
    // property; formula columns summed from their computed results, so
    // nothing is double-counted). Falls back to plain numbers when the
    // property has no unit rows (avoiding an invalid empty SUM range).
    const hasRows = lastDataRow >= firstDataRow;
    const sumCol = (colLetter, key) => hasRows
      ? {
          formula: `SUM(${colLetter}${firstDataRow}:${colLetter}${lastDataRow})`,
          result: data.units.reduce((s, u) => s + Number(u[key] || 0), 0),
        }
      : data.units.reduce((s, u) => s + Number(u[key] || 0), 0);
    const totalsRow = ws.addRow([
      'TOTALS',
      sumCol('B', 'water'), sumCol('C', 'garbage'), sumCol('D', 'penalty'),
      sumCol('E', 'monthly_rent'), sumCol('F', 'balance_bf'), sumCol('G', 'rent_due'),
      hasRows
        ? {
            formula: `SUMPRODUCT(IFERROR(VALUE(H${firstDataRow}:H${lastDataRow}),0))`,
            result: data.units.reduce((s, u) => s + Number(u.rent_paid || 0), 0),
          }
        : data.units.reduce((s, u) => s + Number(u.rent_paid || 0), 0),
      '', '', '',
      sumCol('L', 'balance'),
      '', '', '', '',
      sumCol('Q', 'deposit'),
    ]);
    totalsRow.font = { bold: true, size: 9 };
    for (let ci = 2; ci <= 8; ci++) totalsRow.getCell(ci).numFmt = '#,##0';
    totalsRow.getCell(12).numFmt = '#,##0';
    totalsRow.getCell(17).numFmt = '#,##0';
    ws.addRow([]);

    // ─── SECTION 2: Work Done During the Month ───
    const workRow = ws.addRow([]);
    const workTitleRow = ws.addRow(['WORK DONE DURING THE MONTH']);
    ws.mergeCells(`A${workTitleRow.number}:${lastCol}${workTitleRow.number}`);
    ws.getCell(`A${workTitleRow.number}`).font = { bold: true, size: 12 };
    ws.getRow(workTitleRow.number).height = 22;

    const wHdr = ws.addRow([
      'WO No', 'Unit', 'Tenant', 'Problem Reported', 'Work Done',
      'Material Cost', 'Labour Cost', 'Total Cost', 'Responsible Party',
      'Amount Recovered', 'Outstanding Recovery', 'Status', '', '', '', '', '',
    ]);
    wHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    wHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD97706' } };
    wHdr.height = 20;
    wHdr.eachCell(c => { c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });

    if (data.work_summary.length === 0) {
      ws.addRow(['No maintenance activity recorded for this month.', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']);
    } else {
      for (const w of data.work_summary) {
        ws.addRow([
          w.wo_number, w.unit, w.tenant, w.problem, w.work_done,
          w.material_cost || null, w.labour_cost || null, w.total_cost || null,
          w.responsible_party, w.amount_recovered || null, w.outstanding_recovery || null, w.status,
          '', '', '', '', '',
        ]);
      }
    }
    ws.addRow([]);

    // ─── SECTION 3: Invoices Issued During the Month ───
    const invTitleRow = ws.addRow(['INVOICES ISSUED DURING THE MONTH']);
    ws.mergeCells(`A${invTitleRow.number}:${lastCol}${invTitleRow.number}`);
    ws.getCell(`A${invTitleRow.number}`).font = { bold: true, size: 12 };
    ws.getRow(invTitleRow.number).height = 22;

    const iHdr = ws.addRow([
      'Invoice No', 'Invoice Type', 'Property/Unit', 'Description', 'Amount (KES)',
      'Date Issued', 'Responsible Party', 'Payment Status', 'Amount Paid', 'Outstanding Amount',
      '', '', '', '', '', '', '',
    ]);
    iHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    iHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7C3AED' } };
    iHdr.height = 20;
    iHdr.eachCell(c => { c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });

    if (data.invoices_issued.length === 0) {
      ws.addRow(['No invoices issued during this month.', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']);
    } else {
      for (const inv of data.invoices_issued) {
        ws.addRow([
          inv.invoice_number, inv.invoice_type, inv.property ? `${inv.property}${inv.unit ? ' / ' + inv.unit : ''}` : (inv.unit || ''),
          inv.description, inv.amount || null,
          inv.date_issued ? new Date(inv.date_issued).toISOString().slice(0, 10) : '',
          inv.responsible_party, inv.payment_status, inv.amount_paid || null, inv.outstanding || null,
          '', '', '', '', '', '', '',
        ]);
      }
    }
    ws.addRow([]);

    // ─── SECTION 4: Monthly Summary ───
    const sumTitleRow = ws.addRow(['MONTHLY SUMMARY / TOTALS']);
    ws.mergeCells(`A${sumTitleRow.number}:${lastCol}${sumTitleRow.number}`);
    ws.getCell(`A${sumTitleRow.number}`).font = { bold: true, size: 12 };
    ws.getRow(sumTitleRow.number).height = 22;

    const s = data.summary;
    const summaryData = [
      ['Total Units', s.total_units, '', 'Total Monthly Charges', s.total_monthly_charges],
      ['Occupied Units', s.occupied_units, '', 'Total Rent Due', s.total_rent_due],
      ['Vacant Units', s.vacant_units, '', 'Total Rent Paid/Collected', s.total_rent_paid],
      ['Booked Units', s.booked_units, '', 'Total Deposit Collected', s.total_deposit_collected],
      ['Paid Units', s.paid_units, '', 'Total Water Charges', s.total_water_charges],
      ['Partially Paid Units', s.partially_paid_units, '', 'Total Water Collected', s.total_water_collected],
      ['Unpaid Units', s.unpaid_units, '', 'Total Garbage Charges', s.total_garbage_charges],
      ['Overpayment Units', s.overpayment_units, '', 'Total Garbage Collected', s.total_garbage_collected],
      ['New Tenants', s.new_tenants, '', 'Penalties (Pending)', s.total_penalties],
      ['Vacated Tenants', s.vacated_tenants, '', 'Penalties (Paid)', s.total_penalties_paid || 0],
      ['', '', '', 'Penalties Collected', s.total_penalty_collected],
      ['', '', '', 'Opening Arrears B/F', s.total_opening_arrears],
      ['', '', '', 'Opening Advance B/F (−)', -(s.total_opening_advance || 0)],
      ['', '', '', 'Total Outstanding Balance', s.total_outstanding],
      ['', '', '', 'Total Advance/Overpayment', s.total_advance_overpayment],
      ['', '', '', 'Total Credit Balance', s.total_credit_balance],
      ['', '', '', 'Total Tenant Recoveries', s.total_tenant_recoveries],
      ['', '', '', 'Total Mgmt Maintenance Cost', s.total_mgmt_maintenance_cost],
      ['', '', '', 'Total Work/Repair Cost', s.total_work_repair_cost],
      ['', '', '', 'Total Invoices Issued', s.total_invoices_issued],
    ];
    for (const row of summaryData) {
      const r = ws.addRow(row);
      r.getCell(1).font = { bold: true, size: 10 };
      r.getCell(2).font = { size: 10 };
      r.getCell(2).numFmt = '#,##0';
      r.getCell(4).font = { bold: true, size: 10 };
      r.getCell(5).font = { size: 10 };
      r.getCell(5).numFmt = '#,##0';
    }

    // ─── UNIT SEQUENCE VERIFICATION (read-only flags) ─────────────────────
    // Missing/extra/variant records are surfaced for verification. Nothing is
    // created, renamed, merged or deleted to make a sequence look complete.
    const sequenceIssues = (data.unit_sequence_audit && data.unit_sequence_audit.issues) || [];
    if (sequenceIssues.length) {
      const seqTitle = ws.addRow(['UNIT SEQUENCE VERIFICATION — REVIEW FLAGS']);
      ws.mergeCells(`A${seqTitle.number}:${lastCol}${seqTitle.number}`);
      ws.getCell(`A${seqTitle.number}`).font = { bold: true, size: 11, color: { argb: 'FFB45309' } };
      for (const issue of sequenceIssues) {
        const r = ws.addRow([`⚠ ${issue.type}`, `${issue.property} / ${issue.unit}`, issue.reason]);
        r.getCell(1).font = { bold: true, size: 9, color: { argb: 'FFB45309' } };
        r.getCell(2).font = { size: 9 };
        r.getCell(3).font = { size: 9 };
      }
    } else {
      const r = ws.addRow(['Unit sequence verification', 'OK — all registered units follow the canonical order.']);
      r.getCell(1).font = { bold: true, size: 9, color: { argb: 'FF16A34A' } };
    }

    // ─── RENT PAID BREAKDOWN (click the consolidated amount) ──────────────
    // Every individual qualifying payment is listed with its applied amount,
    // actual payment date, receipt, reference and method. SUM of this section
    // equals the consolidated Rent Paid cell exactly. Full cash history
    // (including deposits) remains on the Payment History sheet.
    const breakdownAnchorByIndex = new Map();
    const breakdownTitle = ws.addRow(['RENT PAID BREAKDOWN — INDIVIDUAL PAYMENTS']);
    ws.mergeCells(`A${breakdownTitle.number}:N${breakdownTitle.number}`);
    ws.getCell(`A${breakdownTitle.number}`).font = { bold: true, size: 12 };
    ws.getRow(breakdownTitle.number).height = 22;
    const bdHdr = ws.addRow([
      'Unit Number', 'Tenant Name', 'Payment Date', 'Receipt No.', 'Transaction Reference',
      'Payment Method', 'Applied to Rent Paid (KES)', 'Actual Payment Amount (KES)',
      'Payment ID', 'Billing Period', '', '', '', '', '', '', '',
    ]);
    bdHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    bdHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    bdHdr.eachCell(c => { c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });
    const breakdownFirstRow = bdHdr.number + 1;
    let breakdownLastRow = breakdownFirstRow - 1;
    for (const [unitIndex, u] of data.units.entries()) {
      for (const p of (u.payments || [])) {
        const applied = Number(p.qualifying_amount || 0);
        if (Math.abs(applied) < 0.005) continue; // deposit-only row stays in Payment History
        const r = ws.addRow([
          u.unit_number, u.tenant_name,
          p.payment_date ? String(p.payment_date).slice(0, 10) : '',
          p.receipt_number || '', p.transaction_ref || '', p.payment_mode || '',
          applied, Number(p.amount || 0), p.payment_id || '', p.billing_period || '',
          '', '', '', '', '', '', '',
        ]);
        breakdownLastRow = r.number;
        r.getCell(7).numFmt = '#,##0.##';
        r.getCell(8).numFmt = '#,##0.##';
        if (!breakdownAnchorByIndex.has(unitIndex)) breakdownAnchorByIndex.set(unitIndex, r.number);
      }
      // Signed prior credits are posted as explicit breakdown rows: a genuine
      // advance is positive, while an evidence-gated removal of a false opening
      // credit is negative. The rows therefore sum to the effective Rent Paid
      // shown in column H, and every adjustment remains auditable.
      const priorCredit = Number(u.prior_credit || 0);
      if (Math.abs(priorCredit) > 0.005) {
        const isCredit = priorCredit > 0;
        const evidence = isCredit ? 'BALANCE B/F CREDIT'
          : (u.final_outstanding_context?.adjustments || [])
            .map((a) => a.receipt_number || a.reason || a.kind).filter(Boolean).join(' / ')
            || 'AUDITED CREDIT ADJUSTMENT';
        const r = ws.addRow([
          u.unit_number, u.tenant_name,
          isCredit ? 'Prior period' : 'Audited adjustment',
          evidence, '-', isCredit ? 'Advance / credit' : 'Audit adjustment',
          priorCredit, priorCredit, '', month,
          '', '', '', '', '', '', '',
        ]);
        breakdownLastRow = r.number;
        r.getCell(7).numFmt = '#,##0.##';
        r.getCell(8).numFmt = '#,##0.##';
        if (!breakdownAnchorByIndex.has(unitIndex)) breakdownAnchorByIndex.set(unitIndex, r.number);
      }
    }
    if (breakdownLastRow < breakdownFirstRow) {
      ws.addRow(['No qualifying rent payments recorded for this month.']);
      breakdownLastRow = breakdownFirstRow;
    }
    const breakdownTotal = ws.addRow([
      'TOTAL', '', '', '', '', '',
      { formula: `SUM(G${breakdownFirstRow}:G${breakdownLastRow})`,
        result: Number(data.summary.total_rent_paid || 0) },
      null, '', '', '', '', '', '', '', '', '',
    ]);
    breakdownTotal.font = { bold: true, size: 9 };
    breakdownTotal.getCell(7).numFmt = '#,##0.##';

    // Clicking the consolidated Rent Paid amount opens this tenant's breakdown.
    // A HYPERLINK() formula keeps the amount live (SUMIFS over Payment History
    // column Q) while making the displayed number itself clickable. ExcelJS can
    // serialise a hyperlink OR a formula per cell, never both; HYPERLINK gives
    // us both behaviours in the one cell.
    for (const [unitIndex, u] of data.units.entries()) {
      const mainRow = mainRowByIndex.get(unitIndex);
      const anchor = breakdownAnchorByIndex.get(unitIndex);
      if (!mainRow || !anchor) continue;
      const paidCell = ws.getRow(mainRow).getCell(8);
      const paidFormula = rentPaidFormulaByRow.get(mainRow);
      if (!paidFormula) continue;
      paidCell.value = {
        formula: `HYPERLINK("#'Enhanced Monthly Report'!A${anchor}",${paidFormula})`,
        result: Number(u.rent_paid || 0),
      };
      paidCell.font = { size: 9, color: { argb: 'FF2563EB' }, underline: true };
    }

    // Professional layout pass: ordinary 10-unit columns, wide text columns
    // retained, overflow into empty neighbours, wrap and auto-height when a
    // neighbour is populated, A4 landscape print setup.
    finishSheet(ws, {
      headerRowNum: 6,
      dataStartRow: firstDataRow,
      landscape: true,
      repeatHeaders: false,
      maxColWidth: 40,
      moneyCols: [2, 3, 4, 5, 6, 7, 8, 12, 17],
      standardWidth: 10,
      wideColumns: [9, 10, 11, 14, 15],
    });

    // ─── PAYMENT HISTORY SHEET (complete, traceable transaction log) ───────
    // One row per genuine payment for the period — every date, receipt,
    // reference and allocation. The consolidated Rent Paid on the main sheet
    // links here (clickable drill-down); nothing is hidden behind "latest".
    const ph = workbook.addWorksheet('Payment History', {
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    const phCols = [
      { key: 'u', width: 12 }, { key: 't', width: 24 }, { key: 'd', width: 13 },
      { key: 'r', width: 24 }, { key: 'x', width: 18 }, { key: 'a', width: 13 },
      { key: 'rent', width: 13 }, { key: 'garb', width: 13 }, { key: 'wat', width: 12 },
      { key: 'pen', width: 12 }, { key: 'dep', width: 13 }, { key: 'arr', width: 12 },
      { key: 'chg', width: 14 }, { key: 'mode', width: 12 }, { key: 'st', width: 12 },
      { key: 'bp', width: 12 }, { key: 'qualifying', width: 14 },
    ];
    ph.columns = phCols;
    ph.addRow(['PAYMENT HISTORY — EVERY GENUINE TRANSACTION FOR THE PERIOD']);
    ph.mergeCells('A1:Q1');
    ph.getCell('A1').font = { bold: true, size: 13, color: { argb: 'FF1E40AF' } };
    ph.getCell('A1').alignment = { horizontal: 'center' };
    ph.addRow([`Period: ${monthLabel}${propLabel}`]);
    ph.mergeCells('A2:Q2');
    ph.getCell('A2').font = { italic: true, size: 11 };
    ph.getCell('A2').alignment = { horizontal: 'center' };
    ph.addRow([]);
    const phHdr = ph.addRow([
      'Unit No', 'Tenant Name', 'Payment Date', 'Receipt No.', 'Transaction Ref',
      'Amount (KES)', '→ Rent', '→ Garbage', '→ Water', '→ Penalties',
      '→ Deposit', '→ Arrears', 'Charge Applied', 'Mode', 'Status', 'Billing Period',
      '→ Rent Paid (KES)',
    ]);
    phHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    phHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    phHdr.height = 20;
    phHdr.eachCell(c => { c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });
    const phFirstDataRow = 5;

    // Anchor (first Payment History row) per unit for the drill-down links.
    const phAnchorByIndex = new Map();
    let phTotal = 0;
    for (const [unitIndex, u] of data.units.entries()) {
      const pays = u.payments || [];
      if (pays.length === 0) continue;
      for (const p of pays) {
        const r = ph.addRow([
          u.unit_number, u.tenant_name,
          p.payment_date ? new Date(p.payment_date).toISOString().slice(0, 10) : '',
          p.receipt_number, p.transaction_ref, p.amount || null,
          p.alloc_rent || null, p.alloc_garbage || null, p.alloc_water || null,
          p.alloc_penalty || null, p.alloc_deposit || null, p.alloc_arrears || null,
          p.charge_allocated || null, p.payment_mode, p.status, p.billing_period,
          Number(p.qualifying_amount || 0),
        ]);
        if (!phAnchorByIndex.has(unitIndex)) phAnchorByIndex.set(unitIndex, r.number);
        phTotal++;
      }
    }
    if (phTotal === 0) ph.addRow(['No payments recorded for this period.']);
    finishSheet(ph, {
      headerRowNum: 4,
      dataStartRow: phFirstDataRow,
      landscape: true,
      repeatHeaders: true,
      maxColWidth: 40,
      moneyCols: [6, 7, 8, 9, 10, 11, 12, 13, 17],
      standardWidth: 10,
      wideColumns: [2, 4, 5],
    });

    // ─── EXPANDABLE PAYMENT DETAILS (column N) ─────────────────────────────
    // One clickable link per tenant to EVERY genuine transaction in Payment
    // History. The consolidated amount itself links to the breakdown section.
    for (const [unitIndex, u] of data.units.entries()) {
      const rowNum = mainRowByIndex.get(unitIndex);
      if (!rowNum) continue;
      const anchor = phAnchorByIndex.get(unitIndex);
      const cell = ws.getRow(rowNum).getCell(14);
      if (anchor) {
        cell.value = {
          text: `${u.payment_count || (u.payments || []).length} payment(s) →`,
          hyperlink: `#'Payment History'!A${anchor}`,
        };
        cell.font = { size: 9, color: { argb: 'FF2563EB' }, underline: true };
      } else {
        cell.value = 'No payments';
        cell.font = { size: 9, italic: true, color: { argb: 'FF94A3B8' } };
      }
      cell.alignment = { vertical: 'middle' };
    }

    { // Sheets 3–10: landlord detail sheets (new — existing sheet above unchanged).
      const LS = require('../services/landlordSheets');
      const fig = LS.deriveFigures(data, pack);
      LS.buildRentPerformanceSheet(workbook, data, pack);
      LS.buildCommissionSheet(workbook, pack);
      LS.buildWaterSheet(workbook, pack, monthLabel);
      LS.buildOccupiedSheet(workbook, data);
      LS.buildVacantSheet(workbook, data, pack);
      LS.buildWorkExpensesSheet(workbook, data, pack);
      LS.buildArrearsSheet(workbook, data);
      LS.buildDepositsSheet(workbook, pack);
      LS.buildReconciliationSheet(workbook, data, pack, fig, monthLabel, propLabel);
    }

    // Verify every worksheet and cross-sheet total BEFORE streaming the file.
    const sync = enforceReportSync(res, data, workbook);
    if (!sync.ok) return;

    // Save & stream
    const today = new Date().toISOString().slice(0, 10);
    const safeProp = (data.property_name || 'All').replace(/[^A-Za-z0-9]/g, '_');
    const filename = `Enhanced_Monthly_Report_${safeProp}_${month}_${today}.xlsx`;
    streamWorkbook(res, workbook, 'Enhanced_Monthly_Report', 'Enhanced_Monthly_Report', filename);
  } catch (err) {
    console.error('[Enhanced Report Excel]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to generate enhanced report Excel' });
  }
});

// Download enhanced monthly report as PDF (twin of the Excel workbook —
// same data source + deriveFigures, so figures always match).
router.post('/:month/enhanced/pdf', async (req, res) => {
  try {
    const { month } = req.params;
    const housePaybill = req.body?.house_paybill || null;
    const data = await store.buildEnhancedMonthlyReport(month, housePaybill);
    const sync = enforceReportSync(res, data);
    if (!sync.ok) return;
    const pack = await store.buildLandlordPack(month, housePaybill);
    const { deriveFigures } = require('../services/landlordSheets');
    const f = deriveFigures(data, pack);
    const { generateEnhancedMonthlyReportPdf } = require('../services/documentStore');
    const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const [yr, mo] = month.split('-');
    const monthLabel = `${monthNames[parseInt(mo, 10) - 1]} ${yr}`;
    const propertyLabel = data.property_name ? ` - ${data.property_name}` : ' - All Properties';
    const pdf = await generateEnhancedMonthlyReportPdf(data, f, {
      monthLabel, propertyLabel, actor: req.user?.username || 'system',
    });
    if (!pdf) return res.status(500).json({ error: 'Failed to generate enhanced report PDF' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${pdf.filename}"`);
    return res.sendFile(pdf.file_path);
  } catch (err) {
    console.error('[Enhanced Report PDF]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to generate enhanced report PDF: ' + err.message });
  }
});

// Download standard monthly report as Excel
router.post('/:month/excel', async (req, res) => {
  try {
    const { month } = req.params;
    const housePaybill = req.body?.house_paybill || null;

    // Build the report data fresh (same as refresh)
    const rd = await store.buildMonthlyReportData(month, housePaybill);
    const propertyName = housePaybill ? (await store.getHouse(housePaybill))?.house_name || null : null;

    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet('Monthly Report', {
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:3' },
    });

    const lastCol = 'I';
    ws.columns = [
      { key: 'a', width: 20 }, { key: 'b', width: 30 }, { key: 'c', width: 16 },
      { key: 'd', width: 16 }, { key: 'e', width: 16 }, { key: 'f', width: 16 },
      { key: 'g', width: 16 }, { key: 'h', width: 16 }, { key: 'i', width: 16 },
    ];

    const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const [yr, mo] = month.split('-');
    const monthLabel = `${monthNames[parseInt(mo, 10) - 1]} ${yr}`;
    const propLabel = propertyName ? ` - ${propertyName}` : ' - All Properties';

    // Logo
    ws.insertRow(1, []);
    ws.mergeCells(`A1:${lastCol}1`);
    ws.getRow(1).height = 120;
    const logoPath = resolveLogoPath();
    if (logoPath) {
      const imageId = workbook.addImage({ filename: logoPath, extension: getLogoExtension() });
      ws.addImage(imageId, { tl: { col: 3.5, row: 0.1 }, ext: { width: 100, height: 100 } });
    }

    ws.insertRow(2, [`GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS - MONTHLY REPORT${propLabel}`]);
    ws.mergeCells(`A2:${lastCol}2`);
    ws.getCell('A2').font = { bold: true, size: 13 };
    ws.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(2).height = 28;

    ws.insertRow(3, [`Period: ${monthLabel}`]);
    ws.mergeCells(`A3:${lastCol}3`);
    ws.getCell('A3').font = { size: 11, italic: true };
    ws.getCell('A3').alignment = { horizontal: 'center' };
    ws.getRow(3).height = 20;
    ws.insertRow(4, []);

    const money = (n) => 'KES ' + Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 });

    // ─── Revenue ───
    const rev = rd.revenue || {};
    ws.insertRow(5, ['REVENUE SUMMARY']);
    ws.mergeCells(`A5:${lastCol}5`);
    ws.getCell('A5').font = { bold: true, size: 12 };
    ws.addRow(['Revenue Collected', rev.total_collected || 0, '', 'Payments', rev.payment_count || 0]);
    ws.addRow(['Deposits Collected', rev.deposits_collected || 0, '', '', '']);
    ws.addRow([]);

    // ─── Occupancy ───
    const occ = rd.occupancy || {};
    const occRow = ws.addRow([]);
    const occTitle = ws.addRow(['OCCUPANCY & COLLECTION STATUS']);
    ws.mergeCells(`A${occTitle.number}:${lastCol}${occTitle.number}`);
    ws.getCell(`A${occTitle.number}`).font = { bold: true, size: 12 };
    ws.addRow(['Occupied', occ.occupied || 0, '', 'Paid', occ.paid_count || 0]);
    ws.addRow(['Vacant', occ.vacant || 0, '', 'Partially Paid', occ.partial_count || 0]);
    ws.addRow(['New Tenants', occ.new_tenants || 0, '', 'Unpaid', occ.unpaid_count || 0]);
    ws.addRow(['Exiting', occ.exiting_tenants || 0, '', 'Collection %', `${occ.collection_pct || 0}%`]);
    ws.addRow([]);

    // ─── Management Expenses ───
    const mgmt = rd.management_expenses || [];
    const mgmtTitle = ws.addRow(['MANAGEMENT EXPENSES']);
    ws.mergeCells(`A${mgmtTitle.number}:${lastCol}${mgmtTitle.number}`);
    ws.getCell(`A${mgmtTitle.number}`).font = { bold: true, size: 12 };
    const mgmtHdr = ws.addRow(['WO No', 'Issue', 'Unit', 'Problem', 'Material', 'Labour', 'Total', 'Party', '']);
    mgmtHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    mgmtHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD97706' } };
    for (const e of mgmt) {
      ws.addRow([e.wo_number, e.issue_no, e.unit, e.problem, e.material_cost, e.labour_cost, e.total_cost, e.responsible_party, '']);
    }
    if (mgmt.length === 0) ws.addRow(['No management expenses this month', '', '', '', '', '', '', '', '']);
    ws.addRow([]);

    // ─── Tenant Recoveries ───
    const tenant = rd.tenant_recoveries || [];
    const tenantTitle = ws.addRow(['TENANT RECOVERIES']);
    ws.mergeCells(`A${tenantTitle.number}:${lastCol}${tenantTitle.number}`);
    ws.getCell(`A${tenantTitle.number}`).font = { bold: true, size: 12 };
    const tenantHdr = ws.addRow(['WO No', 'Unit', 'Tenant', 'Problem', 'Total', 'Recovered', 'Outstanding', 'Status', '']);
    tenantHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    tenantHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
    for (const e of tenant) {
      ws.addRow([e.wo_number, e.unit, e.tenant, e.problem, e.total_cost, e.amount_recovered, e.total_cost - e.amount_recovered, e.recovery_status, '']);
    }
    if (tenant.length === 0) ws.addRow(['No tenant recoveries this month', '', '', '', '', '', '', '', '']);
    ws.addRow([]);

    // ─── Penalties ───
    const penalties = rd.penalties || [];
    const penTitle = ws.addRow(['PENALTY INVOICES']);
    ws.mergeCells(`A${penTitle.number}:${lastCol}${penTitle.number}`);
    ws.getCell(`A${penTitle.number}`).font = { bold: true, size: 12 };
    const penHdr = ws.addRow(['Tenant', 'Description', 'Category', 'Amount', 'Status', '', '', '', '']);
    penHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    penHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDC2626' } };
    for (const p of penalties) {
      ws.addRow([p.tenant_name, p.description, p.category, p.amount, p.status, '', '', '', '']);
    }
    if (penalties.length === 0) ws.addRow(['No penalties this month', '', '', '', '', '', '', '', '']);
    ws.addRow([]);

    // ─── Exit Invoices ───
    const exits = rd.exit_invoices || [];
    const exitTitle = ws.addRow(['EXIT INVOICES']);
    ws.mergeCells(`A${exitTitle.number}:${lastCol}${exitTitle.number}`);
    ws.getCell(`A${exitTitle.number}`).font = { bold: true, size: 12 };
    const exitHdr = ws.addRow(['Exit No', 'Tenant', 'Unit', 'Rent Treatment', 'Deductions', 'Deposit Refund', 'Final', 'Status', '']);
    exitHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    exitHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7C3AED' } };
    for (const e of exits) {
      ws.addRow([e.exit_number, e.tenant_name, e.unit_label, e.rent_treatment, e.deductions_total, e.deposit_refund, e.final_settlement, e.status, '']);
    }
    if (exits.length === 0) ws.addRow(['No exit invoices this month', '', '', '', '', '', '', '', '']);
    ws.addRow([]);

    // ─── Notices to Vacate ───
    const notices = rd.notices_to_vacate || [];
    const noticeTitle = ws.addRow(['NOTICES TO VACATE']);
    ws.mergeCells(`A${noticeTitle.number}:${lastCol}${noticeTitle.number}`);
    ws.getCell(`A${noticeTitle.number}`).font = { bold: true, size: 12 };
    const noticeHdr = ws.addRow(['Tenant', 'Unit', 'Notice Date', 'Expected Vacate', 'Status', '', '', '', '']);
    noticeHdr.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
    noticeHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0EA5E9' } };
    for (const n of notices) {
      ws.addRow([n.tenant_name, n.tenant_code, n.notice_date, n.expected_vacate, n.status, '', '', '', '']);
    }
    if (notices.length === 0) ws.addRow(['No notices to vacate this month', '', '', '', '', '', '', '', '']);

    // Layout pass: auto-fit, wrapping, row heights, money number formats,
    // A4 landscape with logo + report name + period repeated per page.
    finishSheet(ws, {
      dataStartRow: 5,
      landscape: true,
      repeatHeaders: false,
      moneyCols: [2, 4, 5, 6, 7],
    });

    const today = new Date().toISOString().slice(0, 10);
    const safeProp = (propertyName || 'All').replace(/[^A-Za-z0-9]/g, '_');
    const filename = `Monthly_Report_${safeProp}_${month}_${today}.xlsx`;
    streamWorkbook(res, workbook, 'Monthly_Report', 'Monthly_Report', filename);
  } catch (err) {
    console.error('[Standard Report Excel]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to generate standard report Excel' });
  }
});

// Get a specific monthly report
router.get('/:month', async (req, res) => {
  try {
    const { month } = req.params;
    const housePaybill = req.query.house_paybill || null;
    const report = await store.getMonthlyReport(month, housePaybill);
    if (!report) return res.status(404).json({ error: 'Report not found for this month' });
    res.json({ report });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get monthly report: ' + err.message });
  }
});

// Generate/refresh a monthly report (without closing it)
router.post('/:month/refresh', async (req, res) => {
  try {
    const { month } = req.params;
    const housePaybill = req.body?.house_paybill || null;
    const report = await store.generateMonthlyReport(month, housePaybill);
    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate monthly report: ' + err.message });
  }
});

// Close a monthly report (make it permanent)
router.post('/:month/close', async (req, res) => {
  try {
    const { month } = req.params;
    const housePaybill = req.body?.house_paybill || null;
    const report = await store.closeMonthlyReport(month, housePaybill);
    if (!report) return res.status(404).json({ error: 'Report not found' });
    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ error: 'Failed to close monthly report: ' + err.message });
  }
});

// Create maintenance charges from a completed work order
router.post('/charges/from-wo/:woId', async (req, res) => {
  try {
    const charges = await store.createMaintenanceChargesFromWO(Number(req.params.woId));
    res.json({ success: true, charges, count: charges.length });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create maintenance charges: ' + err.message });
  }
});

// List maintenance charges for a month
router.get('/:month/charges', async (req, res) => {
  try {
    const { month } = req.params;
    const { pool } = require('../config/database');
    const res2 = await pool.query(
      `SELECT mc.*, wo.property_name
       FROM maintenance_charges mc
       LEFT JOIN work_orders wo ON mc.work_order_id = wo.id
       WHERE mc.charge_month = $1
       ORDER BY mc.wo_number, mc.issue_no`,
      [month]
    );
    res.json({ charges: res2.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list charges: ' + err.message });
  }
});

module.exports = router;
