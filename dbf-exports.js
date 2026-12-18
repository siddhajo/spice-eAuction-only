/**
 * dbf-exports.js — DBF (FoxPro) format exports
 * 
 * Exports spice-config data in FoxPro-compatible DBF format so the legacy
 * application can continue to consume records during the transition period.
 * 
 * Field types:
 *   C = Character (text)
 *   N = Numeric
 *   D = Date
 *   L = Logical (boolean)
 * 
 * Key DBF rules learned from the previous chat:
 *   - LotNo, grade, pst_code, ppin, litre → store as TEXT (preserves leading zeros)
 *   - Date format: DD/MM/YYYY (string, not D type — FoxPro reads this)
 *   - Qty: 3 decimal places
 *   - Amount: 2 decimal places
 */

const { DBFFile } = require('dbffile');
const ExcelJS = require('exceljs');
const path = require('path');
const fs = require('fs');

const TMP_DIR = path.join(__dirname, 'data', 'tmp-dbf');
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

// Format date as DD/MM/YYYY string (FoxPro-friendly)
function fmtDate(d) {
  if (!d) return '';
  const s = String(d).trim();
  if (s.includes('/')) return s;
  // ISO format YYYY-MM-DD → DD/MM/YYYY
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return s;
}

// Safely trim string values to fit DBF field size
function fit(val, maxLen) {
  if (val === null || val === undefined) return '';
  return String(val).substring(0, maxLen);
}

// Round number to N decimals
function num(val, dec = 2) {
  const n = parseFloat(val);
  if (isNaN(n)) return 0;
  return parseFloat(n.toFixed(dec));
}

/**
 * Create a DBF file and write records to it
 * Returns a Buffer containing the DBF file contents
 */
async function writeDbfBuffer(fields, records) {
  const tmpFile = path.join(TMP_DIR, `export-${Date.now()}-${Math.random().toString(36).slice(2)}.dbf`);
  try {
    const dbf = await DBFFile.create(tmpFile, fields);
    if (records.length) await dbf.appendRecords(records);
    const buffer = fs.readFileSync(tmpFile);
    return buffer;
  } finally {
    // Cleanup temp file
    try { fs.unlinkSync(tmpFile); } catch(e) {}
  }
}

/**
 * Render the SAME field/record set the DBF writer uses into an .xlsx buffer.
 * The DBF `fields` array is the single source of truth, so the spreadsheet
 * columns always match the DBF columns one-for-one (no drift). Character
 * fields stay text (preserving leading zeros on LOT / GRADE / PIN etc.);
 * numeric fields carry the matching Indian-style number format.
 */
async function writeXlsxBuffer(sheetName, fields, records) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName || 'Sheet1');
  ws.columns = fields.map(f => {
    const numeric = f.type === 'N';
    const numFmt = f.decimalPlaces === 3 ? '#,##0.000'
      : f.decimalPlaces === 0 ? '#,##0'
      : '#,##0.00';
    return {
      header: f.name,
      key: f.name,
      width: Math.min(40, Math.max(8, (f.size || 10) + 2)),
      style: numeric
        ? { numFmt, alignment: { horizontal: 'right' } }
        : { alignment: { horizontal: 'left' } },
    };
  });
  const head = ws.getRow(1);
  head.font = { bold: true };
  head.alignment = { horizontal: 'center' };
  records.forEach(rec => ws.addRow(rec));
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  if (fields.length) {
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: fields.length } };
  }
  return wb.xlsx.writeBuffer();
}

// Emit the prepared field/record set in the requested format. `filters.format`
// of 'xlsx' produces a spreadsheet; anything else (the default) produces DBF.
function emit(format, sheetName, fields, records) {
  if (String(format || 'dbf').toLowerCase() === 'xlsx') {
    return writeXlsxBuffer(sheetName, fields, records);
  }
  return writeDbfBuffer(fields, records);
}

// ── LOTS (CPA1.DBF structure) ─────────────────────────────────
// Accepts a unified `filters` object { auctionId, ano, from, to } so lots
// can be exported trade-wise (exact auction by id, or by ano) OR date-wise.
// Backward-compatible: a bare id/string still works as a trade-wise filter.
async function exportLotsDbf(db, filters = {}) {
  if (filters === null || typeof filters !== 'object') filters = { auctionId: filters };
  let where = '1=1';
  const params = [];
  if (filters.auctionId) { where += ' AND l.auction_id = ?'; params.push(filters.auctionId); }
  else if (filters.ano)  { where += ' AND TRIM(a.ano) = TRIM(?)'; params.push(filters.ano); }
  if (filters.from && filters.to) { where += ' AND a.date BETWEEN ? AND ?'; params.push(filters.from, filters.to); }
  const rows = db.all(`
    SELECT l.*, a.ano as trade_no, a.date as trade_date
    FROM lots l JOIN auctions a ON a.id = l.auction_id
    WHERE ${where} ORDER BY a.date, l.lot_no
  `, params);

  const fields = [
    { name: 'ANO',      type: 'C', size: 10 },
    { name: 'DATE',     type: 'C', size: 10 },
    { name: 'LOT',      type: 'C', size: 10 },
    { name: 'CROP',     type: 'C', size: 10 },
    { name: 'GRADE',    type: 'C', size: 10 },
    { name: 'CRPT',     type: 'C', size: 10 },
    { name: 'BR',       type: 'C', size: 30 },
    { name: 'STATE',    type: 'C', size: 20 },
    { name: 'NAME',     type: 'C', size: 50 },
    { name: 'PADD',     type: 'C', size: 80 },
    { name: 'PPLA',     type: 'C', size: 30 },
    { name: 'PPIN',     type: 'C', size: 10 },
    { name: 'PSTATE',   type: 'C', size: 20 },
    { name: 'PST_CODE', type: 'C', size: 10 },
    { name: 'CR',       type: 'C', size: 40 },
    { name: 'PAN',      type: 'C', size: 14 },
    { name: 'TEL',      type: 'C', size: 20 },
    { name: 'AADHAR',   type: 'C', size: 20 },
    { name: 'BAG',      type: 'N', size: 6, decimalPlaces: 0 },
    { name: 'LITRE',    type: 'C', size: 10 },
    { name: 'QTY',      type: 'N', size: 12, decimalPlaces: 3 },
    { name: 'PRICE',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'AMOUNT',   type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'CODE',     type: 'C', size: 10 },
    { name: 'BUYER',    type: 'C', size: 10 },
    { name: 'BUYER1',   type: 'C', size: 50 },
    { name: 'SALE',     type: 'C', size: 2 },
    { name: 'INVO',     type: 'C', size: 10 },
    { name: 'PQTY',     type: 'N', size: 12, decimalPlaces: 3 },
    { name: 'PRATE',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'PURAMT',   type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'COM',      type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'CGST',     type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'SGST',     type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'IGST',     type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'ADVANCE',  type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'BALANCE',  type: 'N', size: 14, decimalPlaces: 2 },
    // Appended 2026-12-18 — stored on the lot but never exported. Kept AFTER
    // the CPA1 columns so a FoxPro reader keyed on the old layout is
    // undisturbed.
    { name: 'GROSS_WT', type: 'N', size: 12, decimalPlaces: 3 },
    { name: 'SAMPLE_WT',type: 'N', size: 10, decimalPlaces: 3 },
    { name: 'MOISTURE', type: 'C', size: 10 },
    { name: 'GUNNY',    type: 'N', size: 10, decimalPlaces: 3 },
    { name: 'REFUND',   type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'SERTAX',   type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'BILAMT',   type: 'N', size: 14, decimalPlaces: 2 },
  ];

  const records = rows.map(r => ({
    ANO: fit(r.trade_no, 10),
    DATE: fmtDate(r.trade_date),
    LOT: fit(r.lot_no, 10),
    CROP: fit(r.crop, 10),
    GRADE: fit(r.grade, 10),
    CRPT: fit(r.crpt, 10),
    BR: fit(r.branch, 30),
    STATE: fit(r.state, 20),
    NAME: fit(r.name, 50),
    PADD: fit(r.padd, 80),
    PPLA: fit(r.ppla, 30),
    PPIN: fit(r.ppin, 10),
    PSTATE: fit(r.pstate, 20),
    PST_CODE: fit(r.pst_code, 10),
    CR: fit(r.cr, 40),
    PAN: fit(r.pan, 14),
    TEL: fit(r.tel, 20),
    AADHAR: fit(r.aadhar, 20),
    BAG: parseInt(r.bags) || 0,
    LITRE: fit(r.litre, 10),
    QTY: num(r.qty, 3),
    PRICE: num(r.price, 2),
    AMOUNT: num(r.amount, 2),
    CODE: fit(r.code, 10),
    BUYER: fit(r.buyer, 10),
    BUYER1: fit(r.buyer1, 50),
    SALE: fit(r.sale, 2),
    INVO: fit(r.invo, 10),
    PQTY: num(r.pqty, 3),
    PRATE: num(r.prate, 2),
    PURAMT: num(r.puramt, 2),
    COM: num(r.com, 2),
    CGST: num(r.cgst, 2),
    SGST: num(r.sgst, 2),
    IGST: num(r.igst, 2),
    ADVANCE: num(r.advance, 2),
    BALANCE: num(r.balance, 2),
    GROSS_WT: num(r.gross_wt, 3),
    SAMPLE_WT: num(r.sample_wt, 3),
    MOISTURE: fit(r.moisture, 10),
    GUNNY: num(r.gunny, 3),
    REFUND: num(r.refund, 2),
    SERTAX: num(r.sertax, 2),
    BILAMT: num(r.bilamt, 2),
  }));

  return emit(filters.format, 'CPA1', fields, records);
}

// ── SALES INVOICES (INV.DBF structure) ────────────────────────
async function exportInvoicesDbf(db, filters = {}) {
  let query = 'SELECT * FROM invoices WHERE 1=1 AND COALESCE(is_proforma,0) = 0';
  const params = [];
  if (filters.ano) { query += ' AND TRIM(ano) = TRIM(?)'; params.push(filters.ano); }
  if (filters.from && filters.to) { query += ' AND date BETWEEN ? AND ?'; params.push(filters.from, filters.to); }
  query += ' ORDER BY date, sale, invo';
  const rows = db.all(query, params);

  const fields = [
    { name: 'ANO',     type: 'C', size: 10 },
    { name: 'DATE',    type: 'C', size: 10 },
    { name: 'STATE',   type: 'C', size: 20 },
    { name: 'SALE',    type: 'C', size: 2 },
    { name: 'INVO',    type: 'C', size: 10 },
    { name: 'BUYER',   type: 'C', size: 10 },
    { name: 'BUYER1',  type: 'C', size: 50 },
    { name: 'GSTIN',   type: 'C', size: 20 },
    { name: 'PLACE',   type: 'C', size: 30 },
    { name: 'BAG',     type: 'N', size: 6, decimalPlaces: 0 },
    { name: 'QTY',     type: 'N', size: 12, decimalPlaces: 3 },
    { name: 'AMOUNT',  type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'GUNNY',   type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'PAVA_HC', type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'INS',     type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'CGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'SGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'IGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'TCS',     type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'RUND',    type: 'N', size: 8, decimalPlaces: 2 },
    { name: 'TOT',     type: 'N', size: 14, decimalPlaces: 2 },
    // Appended 2026-12-18 — printed on the invoice, missing from the file.
    { name: 'ADDL_NAME', type: 'C', size: 40 },
    { name: 'ADDL_CHG',  type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'NO_TI',     type: 'N', size: 4, decimalPlaces: 0 },
    { name: 'LORRY_NO',  type: 'C', size: 20 },
    { name: 'DIST_KM',   type: 'N', size: 8, decimalPlaces: 0 },
  ];

  const records = rows.map(r => ({
    ANO: fit(r.ano, 10),
    DATE: fmtDate(r.date),
    STATE: fit(r.state, 20),
    SALE: fit(r.sale, 2),
    INVO: fit(r.invo, 10),
    BUYER: fit(r.buyer, 10),
    BUYER1: fit(r.buyer1, 50),
    GSTIN: fit(r.gstin, 20),
    PLACE: fit(r.place, 30),
    BAG: parseInt(r.bag) || 0,
    QTY: num(r.qty, 3),
    AMOUNT: num(r.amount, 2),
    GUNNY: num(r.gunny, 2),
    PAVA_HC: num(r.pava_hc, 2),
    INS: num(r.ins, 2),
    CGST: num(r.cgst, 2),
    SGST: num(r.sgst, 2),
    IGST: num(r.igst, 2),
    TCS: num(r.tcs, 2),
    RUND: num(r.rund, 2),
    TOT: num(r.tot, 2),
    ADDL_NAME: fit(r.addl_name, 40),
    ADDL_CHG: num(r.addl_chg, 2),
    NO_TI: parseInt(r.no_ti) || 0,
    LORRY_NO: fit(r.lorry_no, 20),
    DIST_KM: parseInt(r.distance_km) || 0,
  }));

  return emit(filters.format, 'INV', fields, records);
}

// ── PURCHASES (PURCHASE.DBF structure) ────────────────────────
async function exportPurchasesDbf(db, filters = {}) {
  // purchases.br is never written, so BR came out blank on every row. The
  // depot lives on the lots: the voucher's own lot when it is lot-wise,
  // otherwise this dealer's lots in the trade.
  let query = `SELECT p.*, COALESCE(
      (SELECT l.branch FROM lots l WHERE l.auction_id = p.auction_id
          AND TRIM(COALESCE(p.lot_no,'')) <> '' AND l.lot_no = p.lot_no LIMIT 1),
      (SELECT GROUP_CONCAT(DISTINCT l.branch) FROM lots l WHERE l.auction_id = p.auction_id
          AND UPPER(TRIM(l.name)) = UPPER(TRIM(p.name)) AND TRIM(COALESCE(l.branch,'')) <> '')
    ) AS lot_branch FROM purchases p WHERE 1=1`;
  const params = [];
  if (filters.ano) { query += ' AND TRIM(ano) = TRIM(?)'; params.push(filters.ano); }
  if (filters.from && filters.to) { query += ' AND date BETWEEN ? AND ?'; params.push(filters.from, filters.to); }
  query += ' ORDER BY date, invo';
  const rows = db.all(query, params);

  const fields = [
    { name: 'ANO',     type: 'C', size: 10 },
    { name: 'DATE',    type: 'C', size: 10 },
    { name: 'STATE',   type: 'C', size: 20 },
    { name: 'BR',      type: 'C', size: 30 },
    { name: 'NAME',    type: 'C', size: 50 },
    { name: 'ADD_LINE',type: 'C', size: 80 },
    { name: 'PLACE',   type: 'C', size: 30 },
    { name: 'GSTIN',   type: 'C', size: 40 },
    { name: 'INVO',    type: 'C', size: 10 },
    { name: 'QTY',     type: 'N', size: 12, decimalPlaces: 3 },
    { name: 'AMOUNT',  type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'CGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'SGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'IGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'RUND',    type: 'N', size: 8, decimalPlaces: 2 },
    { name: 'TOTAL',   type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'TDS',     type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'LOT_NO',  type: 'C', size: 10 },   // lot-wise vouchers only
  ];

  const records = rows.map(r => ({
    ANO: fit(r.ano, 10),
    DATE: fmtDate(r.date),
    STATE: fit(r.state, 20),
    BR: fit(r.br || r.lot_branch, 30),
    NAME: fit(r.name, 50),
    ADD_LINE: fit(r.add_line, 80),
    PLACE: fit(r.place, 30),
    GSTIN: fit(r.gstin, 40),
    INVO: fit(r.invo, 10),
    QTY: num(r.qty, 3),
    AMOUNT: num(r.amount, 2),
    CGST: num(r.cgst, 2),
    SGST: num(r.sgst, 2),
    IGST: num(r.igst, 2),
    RUND: num(r.rund, 2),
    TOTAL: num(r.total, 2),
    TDS: num(r.tds, 2),
    LOT_NO: fit(r.lot_no, 10),
  }));

  return emit(filters.format, 'PURCHASE', fields, records);
}

// ── BILLS of SUPPLY (BILL.DBF structure) ──────────────────────
async function exportBillsDbf(db, filters = {}) {
  // Same BR gap as purchases — see exportPurchasesDbf.
  let query = `SELECT b.*, COALESCE(
      (SELECT l.branch FROM lots l WHERE l.auction_id = b.auction_id
          AND TRIM(COALESCE(b.lot_no,'')) <> '' AND l.lot_no = b.lot_no LIMIT 1),
      (SELECT GROUP_CONCAT(DISTINCT l.branch) FROM lots l WHERE l.auction_id = b.auction_id
          AND UPPER(TRIM(l.name)) = UPPER(TRIM(b.name)) AND TRIM(COALESCE(l.branch,'')) <> '')
    ) AS lot_branch FROM bills b WHERE 1=1`;
  const params = [];
  if (filters.ano) { query += ' AND TRIM(ano) = TRIM(?)'; params.push(filters.ano); }
  if (filters.from && filters.to) { query += ' AND date BETWEEN ? AND ?'; params.push(filters.from, filters.to); }
  query += ' ORDER BY date, bil';
  const rows = db.all(query, params);

  const fields = [
    { name: 'ANO',     type: 'C', size: 10 },
    { name: 'DATE',    type: 'C', size: 10 },
    { name: 'STATE',   type: 'C', size: 20 },
    { name: 'BR',      type: 'C', size: 30 },
    { name: 'CRPT',    type: 'C', size: 10 },
    { name: 'BIL',     type: 'N', size: 8, decimalPlaces: 0 },
    { name: 'NAME',    type: 'C', size: 50 },
    { name: 'ADD_LINE',type: 'C', size: 80 },
    { name: 'PLA',     type: 'C', size: 30 },
    { name: 'PSTATE',  type: 'C', size: 20 },
    { name: 'ST_CODE', type: 'C', size: 10 },
    { name: 'CRR',     type: 'C', size: 20 },
    { name: 'PAN',     type: 'C', size: 14 },
    { name: 'QTY',     type: 'N', size: 12, decimalPlaces: 3 },
    { name: 'COST',    type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'IGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'NET',     type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'LOT_NO',  type: 'C', size: 10 },   // lot-wise bills only
  ];

  const records = rows.map(r => ({
    ANO: fit(r.ano, 10),
    DATE: fmtDate(r.date),
    STATE: fit(r.state, 20),
    BR: fit(r.br || r.lot_branch, 30),
    CRPT: fit(r.crpt, 10),
    BIL: parseInt(r.bil) || 0,
    NAME: fit(r.name, 50),
    ADD_LINE: fit(r.add_line, 80),
    PLA: fit(r.pla, 30),
    PSTATE: fit(r.pstate, 20),
    ST_CODE: fit(r.st_code, 10),
    CRR: fit(r.crr, 20),
    PAN: fit(r.pan, 14),
    QTY: num(r.qty, 3),
    COST: num(r.cost, 2),
    IGST: num(r.igst, 2),
    NET: num(r.net, 2),
    LOT_NO: fit(r.lot_no, 10),
  }));

  return emit(filters.format, 'BILL', fields, records);
}

// ── TRADERS / SELLERS (NAM.DBF structure) ─────────────────────
async function exportTradersDbf(db) {
  const rows = db.all('SELECT * FROM traders ORDER BY name');

  const fields = [
    { name: 'NAME',       type: 'C', size: 50 },
    { name: 'CR',         type: 'C', size: 40 },
    { name: 'PAN',        type: 'C', size: 14 },
    { name: 'TEL',        type: 'C', size: 20 },
    { name: 'AADHAR',     type: 'C', size: 20 },
    { name: 'PADD',       type: 'C', size: 80 },
    { name: 'PPLA',       type: 'C', size: 30 },
    { name: 'PIN',        type: 'C', size: 10 },
    { name: 'PSTATE',     type: 'C', size: 20 },
    { name: 'PST_CODE',   type: 'C', size: 10 },
    { name: 'IFSC',       type: 'C', size: 15 },
    { name: 'ACCTNUM',    type: 'C', size: 25 },
    { name: 'HOLDER_NM',  type: 'C', size: 50 },
    // Appended 2026-12-18 — the Excel export (exportSellersXlsx) already
    // carried these; the .dbf did not.
    { name: 'TAN',        type: 'C', size: 14 },
    { name: 'USER_ID',    type: 'C', size: 20 },
    { name: 'DOB',        type: 'C', size: 10 },
    { name: 'WHATSAPP',   type: 'C', size: 20 },
    { name: 'EMAIL',      type: 'C', size: 60 },
  ];

  const records = rows.map(r => ({
    NAME: fit(r.name, 50),
    CR: fit(r.cr, 40),
    PAN: fit(r.pan, 14),
    TEL: fit(r.tel, 20),
    AADHAR: fit(r.aadhar, 20),
    PADD: fit(r.padd, 80),
    PPLA: fit(r.ppla, 30),
    PIN: fit(r.pin, 10),
    PSTATE: fit(r.pstate, 20),
    PST_CODE: fit(r.pst_code, 10),
    IFSC: fit(r.ifsc, 15),
    ACCTNUM: fit(r.acctnum, 25),
    HOLDER_NM: fit(r.holder_name, 50),
    TAN: fit(r.tan, 14),
    USER_ID: fit(r.user_id, 20),
    DOB: fmtDate(r.dob),
    WHATSAPP: fit(r.whatsapp, 20),
    EMAIL: fit(r.email, 60),
  }));

  return writeDbfBuffer(fields, records);
}

// ── BUYERS / DEALERS (SBL.DBF structure) ──────────────────────
async function exportBuyersDbf(db) {
  const rows = db.all('SELECT * FROM buyers ORDER BY buyer');

  const fields = [
    { name: 'BUYER',    type: 'C', size: 10 },
    { name: 'BUYER1',   type: 'C', size: 50 },
    { name: 'ADD1',     type: 'C', size: 80 },
    { name: 'ADD2',     type: 'C', size: 80 },
    { name: 'PLA',      type: 'C', size: 30 },
    { name: 'PIN',      type: 'C', size: 10 },
    { name: 'STATE',    type: 'C', size: 20 },
    { name: 'ST_CODE',  type: 'C', size: 10 },
    { name: 'GSTIN',    type: 'C', size: 20 },
    { name: 'PAN',      type: 'C', size: 14 },
    { name: 'TEL',      type: 'C', size: 20 },
    { name: 'TI',       type: 'C', size: 20 },
    { name: 'SALE',     type: 'C', size: 2 },
    // Appended 2026-12-18 — the Excel export (exportBuyersXlsx) already
    // carried these; the .dbf did not. Consignee (Shipped To) is its own
    // party with its own identifiers.
    { name: 'TAN',      type: 'C', size: 14 },
    { name: 'CODE',     type: 'C', size: 10 },
    { name: 'SBL',      type: 'C', size: 20 },
    { name: 'EMAIL',    type: 'C', size: 60 },
    { name: 'TDSQ',     type: 'C', size: 5 },
    { name: 'DOB',      type: 'C', size: 10 },
    { name: 'CBUYER1',  type: 'C', size: 50 },
    { name: 'CADD1',    type: 'C', size: 80 },
    { name: 'CADD2',    type: 'C', size: 80 },
    { name: 'CPLA',     type: 'C', size: 30 },
    { name: 'CPIN',     type: 'C', size: 10 },
    { name: 'CSTATE',   type: 'C', size: 20 },
    { name: 'CST_CODE', type: 'C', size: 10 },
    { name: 'CGSTIN',   type: 'C', size: 20 },
    { name: 'CSBL',     type: 'C', size: 20 },
    { name: 'CPAN',     type: 'C', size: 14 },
  ];

  const records = rows.map(r => ({
    BUYER: fit(r.buyer, 10),
    BUYER1: fit(r.buyer1, 50),
    ADD1: fit(r.add1, 80),
    ADD2: fit(r.add2, 80),
    PLA: fit(r.pla, 30),
    PIN: fit(r.pin, 10),
    STATE: fit(r.state, 20),
    ST_CODE: fit(r.st_code, 10),
    GSTIN: fit(r.gstin, 20),
    PAN: fit(r.pan, 14),
    TEL: fit(r.tel, 20),
    TI: fit(r.ti, 20),
    SALE: fit(r.sale, 2) || 'L',
    TAN: fit(r.tan, 14),
    CODE: fit(r.code, 10),
    SBL: fit(r.sbl, 20),
    EMAIL: fit(r.email, 60),
    TDSQ: fit(r.tdsq, 5),
    DOB: fmtDate(r.dob),
    CBUYER1: fit(r.cbuyer1, 50),
    CADD1: fit(r.cadd1, 80),
    CADD2: fit(r.cadd2, 80),
    CPLA: fit(r.cpla, 30),
    CPIN: fit(r.cpin, 10),
    CSTATE: fit(r.cstate, 20),
    CST_CODE: fit(r.cst_code, 10),
    CGSTIN: fit(r.cgstin, 20),
    CSBL: fit(r.csbl, 20),
    CPAN: fit(r.cpan, 14),
  }));

  return writeDbfBuffer(fields, records);
}

// ── DEBIT NOTES ───────────────────────────────────────────────
async function exportDebitNotesDbf(db, filters = {}) {
  let query = 'SELECT * FROM debit_notes WHERE 1=1';
  const params = [];
  if (filters.ano) { query += ' AND TRIM(ano) = TRIM(?)'; params.push(filters.ano); }
  if (filters.from && filters.to) { query += ' AND date BETWEEN ? AND ?'; params.push(filters.from, filters.to); }
  query += ' ORDER BY date, note_no';
  const rows = db.all(query, params);

  const fields = [
    { name: 'ANO',     type: 'C', size: 10 },
    { name: 'DATE',    type: 'C', size: 10 },
    { name: 'STATE',   type: 'C', size: 20 },
    { name: 'NAME',    type: 'C', size: 50 },
    { name: 'NOTE_NO', type: 'C', size: 10 },
    { name: 'AMOUNT',  type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'CGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'SGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'IGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'TOTAL',   type: 'N', size: 14, decimalPlaces: 2 },
  ];

  const records = rows.map(r => ({
    ANO: fit(r.ano, 10),
    DATE: fmtDate(r.date),
    STATE: fit(r.state, 20),
    NAME: fit(r.name, 50),
    NOTE_NO: fit(r.note_no, 10),
    AMOUNT: num(r.amount, 2),
    CGST: num(r.cgst, 2),
    SGST: num(r.sgst, 2),
    IGST: num(r.igst, 2),
    TOTAL: num(r.total, 2),
  }));

  return emit(filters.format, 'DEBIT', fields, records);
}

// ── PLANTER DEBIT NOTES ───────────────────────────────────────
// debit_notes_planter had no export at all. Same columns as the dealer
// file, plus LOT_NO for lot-wise notes.
async function exportDebitNotesPlanterDbf(db, filters = {}) {
  let query = 'SELECT * FROM debit_notes_planter WHERE 1=1';
  const params = [];
  if (filters.ano) { query += ' AND TRIM(ano) = TRIM(?)'; params.push(filters.ano); }
  if (filters.from && filters.to) { query += ' AND date BETWEEN ? AND ?'; params.push(filters.from, filters.to); }
  query += ' ORDER BY date, CAST(note_no AS INTEGER), note_no';
  const rows = db.all(query, params);

  const fields = [
    { name: 'ANO',     type: 'C', size: 10 },
    { name: 'DATE',    type: 'C', size: 10 },
    { name: 'STATE',   type: 'C', size: 20 },
    { name: 'NAME',    type: 'C', size: 50 },
    { name: 'NOTE_NO', type: 'C', size: 10 },
    { name: 'LOT_NO',  type: 'C', size: 10 },
    { name: 'AMOUNT',  type: 'N', size: 14, decimalPlaces: 2 },
    { name: 'CGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'SGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'IGST',    type: 'N', size: 12, decimalPlaces: 2 },
    { name: 'TOTAL',   type: 'N', size: 14, decimalPlaces: 2 },
  ];

  const records = rows.map(r => ({
    ANO: fit(r.ano, 10),
    DATE: fmtDate(r.date),
    STATE: fit(r.state, 20),
    NAME: fit(r.name, 50),
    NOTE_NO: fit(r.note_no, 10),
    LOT_NO: fit(r.lot_no, 10),
    AMOUNT: num(r.amount, 2),
    CGST: num(r.cgst, 2),
    SGST: num(r.sgst, 2),
    IGST: num(r.igst, 2),
    TOTAL: num(r.total, 2),
  }));

  return emit(filters.format, 'DEBITP', fields, records);
}

// ── Registry for easy routing ─────────────────────────────────
// Every transactional module supports BOTH trade/auction-wise and date-wise
// filtering (auctionWise + dateWise). Master data (traders, buyers) is
// exported in full with no filter.
const DBF_EXPORTS = {
  lots:         { fn: exportLotsDbf,        name: 'CPA1',     auctionWise: true, dateWise: true, label: 'Lots (CPA1.DBF)' },
  invoices:     { fn: exportInvoicesDbf,    name: 'INV',      auctionWise: true, dateWise: true, label: 'Sales Invoices (INV.DBF)' },
  purchases:    { fn: exportPurchasesDbf,   name: 'PURCHASE', auctionWise: true, dateWise: true, label: 'Purchases (PURCHASE.DBF)' },
  bills:        { fn: exportBillsDbf,       name: 'BILL',     auctionWise: true, dateWise: true, label: 'Bills of Supply (BILL.DBF)' },
  traders:      { fn: exportTradersDbf,     name: 'NAM',      label: 'Sellers (NAM.DBF)' },
  buyers:       { fn: exportBuyersDbf,      name: 'SBL',      label: 'Buyers (SBL.DBF)' },
  debit_notes:  { fn: exportDebitNotesDbf,  name: 'DEBIT',    auctionWise: true, dateWise: true, label: 'Debit Notes' },
  debit_notes_planter: { fn: exportDebitNotesPlanterDbf, name: 'DEBITP', auctionWise: true, dateWise: true, label: 'Debit Notes — Planter' },
};

module.exports = {
  DBF_EXPORTS,
  exportLotsDbf,
  exportInvoicesDbf,
  exportPurchasesDbf,
  exportBillsDbf,
  exportTradersDbf,
  exportBuyersDbf,
  exportDebitNotesDbf,
  exportDebitNotesPlanterDbf,
};
