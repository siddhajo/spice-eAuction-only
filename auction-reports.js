/**
 * auction-reports.js — Specialized auction reports that don't fit the generic
 * column-based table renderer in exports-pdf.js. Each one mirrors a specific
 * FoxPro report layout the customer is replacing.
 *
 *   1. Lot Slip (PDF)         — pre-trade carbon-copy slip with LOT|BAG|QTY|PRICE
 *   2. Collection (XLSX+PDF)  — invoice register: INVO|TRADE NAME|NAME|QTY|VALUE
 *   3. Trade Report (XLSX+PDF)— BUYERS LIST FOR VERIFICATION grouped by state
 *
 * The XLSX path goes through a custom worksheet builder (not createExcelBuffer)
 * so we can emit headers/subtotals/group-rows that the generic builder can't.
 */

const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { attachPdfkitWatermark, attachPdfkitWatermarkPath } = require('./pdf/watermark');
const {
  fmtMoney, fmtQty, fmtPrice, formatInvoiceNo,
  getCompanyHeader, drawCompanyHeader,
  writeXlsxCompanyHeader, formatDateForDisplay, drawFittedCell, autofitColumns,
} = require('./report-formatters');
// Defensive identity resolver — see _company-identity-fallback.js for
// rationale. Decoupled from the destructure above so a stale
// report-formatters.js doesn't blank `getCompanyIdentity` to undefined.
const getCompanyIdentity = require('./_company-identity-fallback').resolve();
// getSettingsFlat returns the cfg object that getCompanyIdentity expects.
// Loaded lazily inside each report so the module load order doesn't matter.
function _loadSettings(db) {
  try { return require('./company-config').getSettingsFlat(db); }
  catch(_) { return {}; }
}
// Heading on the Collection report — Settings → Invoice Settings →
// "Collection Report Title". Blank falls back to the original COLLECTION.
function collectionTitle(db) {
  const t = String((_loadSettings(db) || {}).collection_report_title || '').trim();
  return t || 'COLLECTION';
}

// ── Number formatting ────────────────────────────────────────
// fmtMoney / fmtQty / fmtPrice come from report-formatters.js (Indian comma
// grouping; 2 decimals for rupees, 3 for kilos).
//
// Date formatting is driven by the operator's `date_format` Setting via
// a module-level cache. Each PDF / XLSX entry point calls
// `_loadDateFormat(db)` once at the top so the rest of the file can keep
// using the parameter-less `fmtDateDMY()` helper without threading cfg
// through every call site.
let _dateFormat = 'dd/mm/yyyy';
function _loadDateFormat(db) {
  try { _dateFormat = _loadSettings(db).date_format || 'dd/mm/yyyy'; }
  catch (_) { _dateFormat = 'dd/mm/yyyy'; }
}
function fmtDateDMY(iso) {
  return formatDateForDisplay(iso, _dateFormat);
}

// Manually truncate `text` so doc.widthOfString(out) <= maxWidth, appending an
// ellipsis when truncated. PDFKit 0.15's `lineBreak: false` + `ellipsis: true`
// is unreliable for long single tokens — we ellipsize ourselves so multi-word
// names like "EMPEROR SPICES PRIVATE LIMITED" never wrap into the next row.
// Caller must already have set the desired font/size on `doc` before invoking.
function fitText(doc, text, maxWidth) {
  const s = String(text == null ? '' : text);
  if (!s) return '';
  if (doc.widthOfString(s) <= maxWidth) return s;
  const ell = '…';
  const ellW = doc.widthOfString(ell);
  if (ellW >= maxWidth) return '';
  // Binary search for longest prefix that fits with the ellipsis appended.
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (doc.widthOfString(s.slice(0, mid)) + ellW <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo).trimEnd() + ell;
}

// Wrap `text` into one or more lines, each fitting within `maxWidth`. Tries
// to break on word boundaries; if a single token is wider than maxWidth, it
// breaks at character level so nothing ever overflows. Caller must have
// already set the desired font/size on `doc` before invoking. Returns an
// array of strings (one per line), at least one element.
function wrapText(doc, text, maxWidth) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return [''];
  if (doc.widthOfString(s) <= maxWidth) return [s];

  const words = s.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const probe = cur ? cur + ' ' + w : w;
    if (doc.widthOfString(probe) <= maxWidth) {
      cur = probe;
      continue;
    }
    // probe doesn't fit. Push current line (if any) and start fresh with w.
    if (cur) { lines.push(cur); cur = ''; }
    // If the word itself is too wide, break it at character level.
    if (doc.widthOfString(w) > maxWidth) {
      let chunk = '';
      for (const ch of w) {
        if (doc.widthOfString(chunk + ch) <= maxWidth) {
          chunk += ch;
        } else {
          if (chunk) lines.push(chunk);
          chunk = ch;
        }
      }
      cur = chunk;
    } else {
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

function getAuctionHeader(db, auctionId) {
  const a = db.get('SELECT id, ano, date, crop_type, state FROM auctions WHERE id = ?', [auctionId]);
  if (!a) throw new Error('Auction not found');
  return a;
}

// ════════════════════════════════════════════════════════════
// REPORT 1 — LOT SLIP (PDF carbon-copy, pre-trade)
// ════════════════════════════════════════════════════════════
//
// Mirrors LOT_SLIP.pdf. Two identical halves per page (carbon copy), 4 cols
// per half: LOT | BAG | QTY | PRICE — PRICE is intentionally blank because
// this slip is printed BEFORE the auction so the auctioneer can fill in
// hammer prices by hand. Total bags + qty at the end.

function getLotSlipPreRows(db, auctionId, state) {
  const where = state ? 'AND state = ?' : '';
  const params = state ? [auctionId, state] : [auctionId];
  return db.all(
    `SELECT lot_no AS lot, bags AS bag, qty FROM lots
     WHERE auction_id = ? ${where}
     ORDER BY CAST(lot_no AS INTEGER), lot_no`, params
  );
}

async function lotSlipPdf(db, auctionId, _cfg, extra) {
  _loadDateFormat(db);
  const auction = getAuctionHeader(db, auctionId);
  const rows = getLotSlipPreRows(db, auctionId, extra && extra.state);

  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 18 });
  attachPdfkitWatermark(doc, db, 'reports');   // faint company logo — see pdf/watermark.js
  const buffers = [];
  doc.on('data', b => buffers.push(b));

  const m = 18;
  // Wide gutter between the two halves so the page can be torn or cut down
  // the middle to give two physical copies (one for the auction office, one
  // for the seller). A dashed cut-line is drawn in the gutter as a guide.
  const gutter = 40;
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const halfW = (pageW - m * 2 - gutter) / 2;

  // 4 cols: LOT | BAG | QTY | PRICE
  const colW = [
    Math.floor(halfW * 0.20),
    Math.floor(halfW * 0.18),
    Math.floor(halfW * 0.30),
    0,
  ];
  colW[3] = halfW - colW[0] - colW[1] - colW[2];

  const ROW_H = 16;
  const HEAD_H = 18;
  const TOP_H = 50;
  const BODY_TOP = m + TOP_H;
  const BODY_MAX_Y = pageH - m - 8;
  const ROWS_PER_HALF = Math.floor((BODY_MAX_Y - BODY_TOP - HEAD_H) / ROW_H);
  const totalPages = Math.max(1, Math.ceil(rows.length / ROWS_PER_HALF));

  // Resolve company branding once. The lot-slip carbon-copy halves are
  // narrow, so the brand band uses a small (22pt) logo and skips the
  // multi-line address — only the company name fits.
  const companyHeader = getCompanyHeader(db);

  function drawHalfHeader(xOrigin, page) {
    // Compact company brand band (no title/meta — too narrow for three cols).
    const afterY = drawCompanyHeader(doc, companyHeader, {
      x: xOrigin, y: m, width: halfW,
      logoH: 22, logoW: 22, showAddress: false,
    });
    // Page / e-TRADE / Date metadata stacks beneath the brand band.
    doc.font('Helvetica').fontSize(8)
       .text(`Page: ${page}`, xOrigin, afterY, { width: halfW, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(9)
       .text(`e-AUCTION No:${auction.ano}`, xOrigin, afterY + 12, { width: halfW / 2, align: 'left' });
    doc.text(`Date:${fmtDateDMY(auction.date)}`, xOrigin + halfW / 2, afterY + 12, { width: halfW / 2, align: 'right' });

    const hy = BODY_TOP;
    doc.rect(xOrigin, hy, halfW, HEAD_H).fillAndStroke('#E8E4DD', '#444');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(9);
    const heads = ['LOT', 'BAG', 'QTY', 'PRICE'];
    let cx = xOrigin;
    heads.forEach((h, i) => {
      doc.text(h, cx + 2, hy + 5, { width: colW[i] - 4, align: 'center', lineBreak: false });
      cx += colW[i];
    });
  }

  function drawHalfRows(xOrigin, sliceRows, isLastPage) {
    let ry = BODY_TOP + HEAD_H;
    const tblTop = BODY_TOP;

    sliceRows.forEach((r, i) => {
      if (i % 2 === 1) doc.rect(xOrigin, ry, halfW, ROW_H).fill('#F7F5F2');
      doc.fillColor('#000').font('Helvetica').fontSize(9);
      const cells = [
        String(r.lot),
        String(r.bag || 0),
        fmtQty(r.qty),
        '', // PRICE intentionally blank
      ];
      let cx = xOrigin;
      cells.forEach((v, ci) => {
        const align = ci === 0 ? 'center' : 'right';
        doc.text(v, cx + 2, ry + 4, {
          width: colW[ci] - 4,
          align,
          lineBreak: false, ellipsis: true,
        });
        cx += colW[ci];
      });
      ry += ROW_H;
    });

    // Horizontal row separators — drawn AFTER all the stripe fills. Drawing
    // each line inside the loop let the NEXT row's grey fill paint over it,
    // which dropped every separator that sat above a striped row.
    doc.save();
    for (let i = 1; i <= sliceRows.length; i++) {
      const ly = BODY_TOP + HEAD_H + i * ROW_H;
      doc.moveTo(xOrigin, ly).lineTo(xOrigin + halfW, ly)
         .lineWidth(0.25).strokeColor('#999').stroke();
    }
    doc.restore();

    // Vertical column separators
    let vx = xOrigin;
    for (let ci = 0; ci < colW.length - 1; ci++) {
      vx += colW[ci];
      doc.moveTo(vx, tblTop).lineTo(vx, ry)
         .lineWidth(0.25).strokeColor('#888').stroke();
    }
    // Outer table border
    doc.rect(xOrigin, tblTop, halfW, ry - tblTop)
       .lineWidth(0.5).strokeColor('#444').stroke();

    // Grand total on the last page
    if (isLastPage) {
      const totBag = rows.reduce((s, r) => s + (Number(r.bag) || 0), 0);
      const totQty = rows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
      const ty = ry + 2;
      doc.rect(xOrigin, ty, halfW, ROW_H + 2).fillAndStroke('#FFF3CD', '#E0B020');
      doc.fillColor('#000').font('Helvetica-Bold').fontSize(9);
      // Distribute totals: 'Total' label in LOT col, then BAG, QTY (PRICE blank)
      const cells = ['Total', String(totBag), fmtQty(totQty), ''];
      let cx = xOrigin;
      cells.forEach((v, ci) => {
        const align = ci === 0 ? 'center' : 'right';
        doc.text(v, cx + 2, ty + 5, { width: colW[ci] - 4, align, lineBreak: false });
        cx += colW[ci];
      });
      // Verticals through the total row too
      let vx2 = xOrigin;
      for (let ci = 0; ci < colW.length - 1; ci++) {
        vx2 += colW[ci];
        doc.moveTo(vx2, ty).lineTo(vx2, ty + ROW_H + 2)
           .lineWidth(0.25).strokeColor('#E0B020').stroke();
      }
    }
  }

  for (let i = 0; i < totalPages; i++) {
    if (i > 0) doc.addPage();
    const slice = rows.slice(i * ROWS_PER_HALF, (i + 1) * ROWS_PER_HALF);
    const isLast = (i === totalPages - 1);
    drawHalfHeader(m, i + 1);
    drawHalfRows(m, slice, isLast);
    drawHalfHeader(m + halfW + gutter, i + 1);
    drawHalfRows(m + halfW + gutter, slice, isLast);

    // Vertical dashed cut-line down the middle of the gutter — a tearing
    // guide so the page can be split into two copies. A small "✂" hint at
    // the top makes the intent obvious at a glance.
    const cutX = m + halfW + gutter / 2;
    doc.save();
    doc.dash(3, { space: 3 });
    doc.moveTo(cutX, m).lineTo(cutX, pageH - m)
       .lineWidth(0.5).strokeColor('#888').stroke();
    doc.undash();
    doc.restore();
    doc.font('Helvetica').fontSize(10).fillColor('#888')
       .text('✂', cutX - 4, m - 12, { lineBreak: false });
  }

  return new Promise(resolve => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.end();
  });
}

// ════════════════════════════════════════════════════════════
// REPORT 1b/1c — LOT BUYER / LOT NAME (PDF carbon-copy)
// ════════════════════════════════════════════════════════════
//
// Same tear-down-the-middle carbon-copy layout as the lot slip, but with the
// buyer / seller-name column sets. `carbonCopySlipPdf` generalizes the lot-slip
// machinery (two identical halves, ruled rows, per-row separators, dashed cut
// line, grand-total strip) so all three slips share one tested renderer.
//
// `columns` is [{ header, key, w, align, fmt }] where `w` is a relative weight
// (the last column absorbs the rounding remainder so each row spans exactly
// halfW). `totalKeys` lists the numeric keys summed into the grand-total strip.
function carbonCopySlipPdf({ auction, rows, columns, totalKeys, companyHeader, baseFont }) {
  baseFont = baseFont || 9;
  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 18 });
  // No db here — the watermark comes resolved on the header, same as the
  // shared table renderer. See getCompanyHeader() / pdf/watermark.js.
  attachPdfkitWatermarkPath(doc, (companyHeader || {}).watermarkPath,
                                 (companyHeader || {}).watermarkOpacity);
  const buffers = [];
  doc.on('data', b => buffers.push(b));

  const m = 18;
  const gutter = 40;
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const halfW = (pageW - m * 2 - gutter) / 2;

  // Column widths from relative weights; the last column takes the remainder so
  // the row always spans exactly halfW.
  const totalWeight = columns.reduce((s, c) => s + (c.w || 1), 0);
  const colW = columns.map(c => Math.floor(halfW * ((c.w || 1) / totalWeight)));
  colW[colW.length - 1] = halfW - colW.slice(0, -1).reduce((s, v) => s + v, 0);

  const ROW_H = 16;
  const HEAD_H = 18;
  const TOP_H = 50;
  const BODY_TOP = m + TOP_H;
  const BODY_MAX_Y = pageH - m - 8;
  const ROWS_PER_HALF = Math.floor((BODY_MAX_Y - BODY_TOP - HEAD_H) / ROW_H);
  const totalPages = Math.max(1, Math.ceil(rows.length / ROWS_PER_HALF));

  function cellText(col, r) {
    if (col.fmt) return col.fmt(r[col.key], r);
    const v = r[col.key];
    return v == null ? '' : String(v);
  }

  // The slip's own wrapper around the shared cell renderer: it carries this
  // report's baseFont, its finer 0.25pt steps and its 5.5pt floor (the
  // carbon-copy halves are narrow, so values are worth shrinking harder for),
  // and it restores baseFont afterwards because the slip draws chrome between
  // cells. Named apart from the imported drawFittedCell so the two signatures
  // can't be confused.
  function drawSlipCell(fontName, text, x, y, w, align) {
    drawFittedCell(doc, text, x, y, w,
                   { align, font: fontName, base: baseFont, floor: 5.5, step: 0.25 });
    doc.fontSize(baseFont);
  }

  function drawHalfHeader(xOrigin, page) {
    // Compact company brand band (small logo, no address — too narrow).
    const afterY = drawCompanyHeader(doc, companyHeader, {
      x: xOrigin, y: m, width: halfW,
      logoH: 22, logoW: 22, showAddress: false,
    });
    doc.font('Helvetica').fontSize(8)
       .text(`Page: ${page}`, xOrigin, afterY, { width: halfW, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(9)
       .text(`e-AUCTION No:${auction.ano}`, xOrigin, afterY + 12, { width: halfW / 2, align: 'left' });
    doc.text(`Date:${fmtDateDMY(auction.date)}`, xOrigin + halfW / 2, afterY + 12, { width: halfW / 2, align: 'right' });

    const hy = BODY_TOP;
    doc.rect(xOrigin, hy, halfW, HEAD_H).fillAndStroke('#E8E4DD', '#444');
    doc.fillColor('#000');
    let cx = xOrigin;
    columns.forEach((col, i) => {
      drawSlipCell('Helvetica-Bold', col.header, cx + 2, hy + 5, colW[i] - 4, 'center');
      cx += colW[i];
    });
  }

  function drawHalfRows(xOrigin, sliceRows, isLastPage) {
    let ry = BODY_TOP + HEAD_H;
    const tblTop = BODY_TOP;

    sliceRows.forEach((r, i) => {
      if (i % 2 === 1) doc.rect(xOrigin, ry, halfW, ROW_H).fill('#F7F5F2');
      doc.fillColor('#000').font('Helvetica');
      let cx = xOrigin;
      columns.forEach((col, ci) => {
        const w = colW[ci] - 4;
        drawSlipCell('Helvetica', cellText(col, r), cx + 2, ry + 4, w, col.align || 'right');
        cx += colW[ci];
      });
      ry += ROW_H;
    });

    // Horizontal row separators — drawn AFTER all the stripe fills so the next
    // row's grey fill can't paint over the line (which dropped every separator
    // sitting above a striped row).
    doc.save();
    for (let i = 1; i <= sliceRows.length; i++) {
      const ly = BODY_TOP + HEAD_H + i * ROW_H;
      doc.moveTo(xOrigin, ly).lineTo(xOrigin + halfW, ly)
         .lineWidth(0.25).strokeColor('#999').stroke();
    }
    doc.restore();

    // Vertical column separators
    let vx = xOrigin;
    for (let ci = 0; ci < colW.length - 1; ci++) {
      vx += colW[ci];
      doc.moveTo(vx, tblTop).lineTo(vx, ry).lineWidth(0.25).strokeColor('#888').stroke();
    }
    // Outer table border
    doc.rect(xOrigin, tblTop, halfW, ry - tblTop).lineWidth(0.5).strokeColor('#444').stroke();

    // Grand total on the last page
    if (isLastPage && totalKeys && totalKeys.length) {
      const ty = ry + 2;
      doc.rect(xOrigin, ty, halfW, ROW_H + 2).fillAndStroke('#FFF3CD', '#E0B020');
      doc.fillColor('#000').font('Helvetica-Bold');
      let cx = xOrigin;
      columns.forEach((col, ci) => {
        const w = colW[ci] - 4;
        let txt = '';
        if (ci === 0) {
          txt = 'Total';
        } else if (totalKeys.includes(col.key)) {
          const sum = rows.reduce((s, r) => s + (Number(r[col.key]) || 0), 0);
          txt = col.fmt ? col.fmt(sum) : String(sum);
        }
        drawSlipCell('Helvetica-Bold', txt, cx + 2, ty + 5, w, col.align || 'right');
        cx += colW[ci];
      });
      let vx2 = xOrigin;
      for (let ci = 0; ci < colW.length - 1; ci++) {
        vx2 += colW[ci];
        doc.moveTo(vx2, ty).lineTo(vx2, ty + ROW_H + 2).lineWidth(0.25).strokeColor('#E0B020').stroke();
      }
    }
  }

  for (let i = 0; i < totalPages; i++) {
    if (i > 0) doc.addPage();
    const slice = rows.slice(i * ROWS_PER_HALF, (i + 1) * ROWS_PER_HALF);
    const isLast = (i === totalPages - 1);
    drawHalfHeader(m, i + 1);
    drawHalfRows(m, slice, isLast);
    drawHalfHeader(m + halfW + gutter, i + 1);
    drawHalfRows(m + halfW + gutter, slice, isLast);

    // Dashed cut-line down the gutter — tear the page into two copies.
    const cutX = m + halfW + gutter / 2;
    doc.save();
    doc.dash(3, { space: 3 });
    doc.moveTo(cutX, m).lineTo(cutX, pageH - m).lineWidth(0.5).strokeColor('#888').stroke();
    doc.undash();
    doc.restore();
    doc.font('Helvetica').fontSize(10).fillColor('#888')
       .text('✂', cutX - 4, m - 12, { lineBreak: false });
  }

  return new Promise(resolve => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.end();
  });
}

function getLotCarbonRows(db, auctionId, state, extraCols) {
  const where = state ? 'AND state = ?' : '';
  const params = state ? [auctionId, state] : [auctionId];
  return db.all(
    `SELECT lot_no AS lot, ${extraCols}
       FROM lots WHERE auction_id = ? ${where}
       ORDER BY CAST(lot_no AS INTEGER), lot_no`, params);
}

// Lot Buyer — carbon-copy slip: LOT | BUYER | PLACE | BAG | QTY
async function lotBuyerPdf(db, auctionId, _cfg, extra) {
  _loadDateFormat(db);
  const auction = getAuctionHeader(db, auctionId);
  const rows = getLotCarbonRows(db, auctionId, extra && extra.state,
    `COALESCE(NULLIF(buyer1,''), buyer) AS buyer, sale AS place, bags AS bag, qty`);
  const columns = [
    { header: 'LOT',   key: 'lot',   w: 0.14, align: 'center' },
    { header: 'BUYER', key: 'buyer', w: 0.40, align: 'left' },
    { header: 'PLACE', key: 'place', w: 0.12, align: 'center' },
    { header: 'BAG',   key: 'bag',   w: 0.12, align: 'right', fmt: v => String(Number(v) || 0) },
    { header: 'QTY',   key: 'qty',   w: 0.22, align: 'right', fmt: v => fmtQty(v) },
  ];
  return carbonCopySlipPdf({
    auction, rows, columns, totalKeys: ['bag', 'qty'],
    companyHeader: getCompanyHeader(db), baseFont: 8,
  });
}

// Lot Name — carbon-copy slip: LOT | NAME | BAG | QTY | PRICE | CONTROL
// (PLACE column dropped so the long seller NAME has room and isn't truncated.)
async function lotNamePdf(db, auctionId, _cfg, extra) {
  _loadDateFormat(db);
  const auction = getAuctionHeader(db, auctionId);
  const rows = getLotCarbonRows(db, auctionId, extra && extra.state,
    `name, bags AS bag, qty, price`);
  rows.forEach(r => { r.control = ''; });
  const columns = [
    { header: 'LOT',     key: 'lot',     w: 0.11, align: 'center' },
    { header: 'NAME',    key: 'name',    w: 0.42, align: 'left' },
    { header: 'BAG',     key: 'bag',     w: 0.10, align: 'right', fmt: v => String(Number(v) || 0) },
    { header: 'QTY',     key: 'qty',     w: 0.16, align: 'right', fmt: v => fmtQty(v) },
    { header: 'PRICE',   key: 'price',   w: 0.11, align: 'right', fmt: v => (Number(v) ? fmtPrice(v) : '') },
    { header: 'CONTROL', key: 'control', w: 0.10, align: 'center' },
  ];
  return carbonCopySlipPdf({
    auction, rows, columns, totalKeys: ['bag', 'qty'],
    companyHeader: getCompanyHeader(db), baseFont: 7.5,
  });
}

// ════════════════════════════════════════════════════════════
// REPORT 2 — COLLECTION (XLSX + PDF, invoice register)
// ════════════════════════════════════════════════════════════
//
// Mirrors COLLECTION.pdf. One row per sales invoice issued:
//   SALE+INVO | TRADE NAME (firm) | NAME (buyer) | QUANTITY | VALUE
// Grouped by buyer state — TAMIL NADU header etc. Total at the end.
//
// We pull from the `invoices` table (one row per invoice, sale='L'/'I').

function getCollectionRows(db, auctionId) {
  // Each row in this report is ONE sales invoice. Earlier the SQL used
  // a LEFT JOIN buyers ... ON OR ... which fanned out duplicate output
  // rows whenever the buyers master held multiple rows matching one
  // invoice. We then tried a correlated subquery, but sql.js (the
  // SQLite WASM build used in production) raises "no such column:
  // i.buyer" on outer-alias references inside nested expressions —
  // engine limitation, not our SQL.
  //
  // Final fix: pull two flat result sets and join in JavaScript:
  //   1. all invoices for this auction (one row each — no fanout)
  //   2. all buyers (small master table — pulled once)
  // Then for each invoice pick the single best-matching buyer
  // (preferring code-match `buyers.buyer = invoices.buyer` over
  // name-match `buyers.buyer1 = invoices.buyer1`). Deterministic via
  // buyers.id ASC tiebreak.
  // Collection lists ORIGINALS plus any proforma that has NOT yet been raised.
  //
  // Per user request: with proformas run but nothing raised yet, the register
  // was empty — the drafts are the only documents the buyers hold at that
  // point, so the report has to show them. (Collection is the one reader that
  // does this; proformas stay excluded from the statutory ones — Tally XML,
  // GST journals, DBF, dashboards.)
  //
  // The `raised_invo = ''` half is what keeps the totals honest: once a draft
  // is raised, the ORIGINAL it became is already in this list, so counting the
  // draft as well would print the buyer twice and inflate QUANTITY / VALUE.
  // A fully-raised trade therefore reports exactly as it did before.
  //
  // Gated on flag_proforma_invoice. With the feature OFF the report is pinned
  // to originals exactly as before — which also honours the rule stated at the
  // PROFORMA FEATURE GATE in server.js: drafts written while the flag was on
  // must NOT reappear in reports once it is switched off.
  let cfgFlat = {};
  try { cfgFlat = require('./company-config').getSettingsFlat(db) || {}; } catch (_) {}
  const proformaOn = String(cfgFlat.flag_proforma_invoice || '').toLowerCase() === 'true'
                  || cfgFlat.flag_proforma_invoice === true;
  // A draft counts as superseded only when the original it claims to have
  // become actually EXISTS, for the SAME BUYER. `raised_invo` alone is not
  // proof: the stamp used to be written keyed on the draft number and the
  // trade, so a buyer's draft could be marked raised by a DIFFERENT buyer's
  // original that happened to share the number (trade 15: ERPL's drafts
  // 33/34/35 stamped from S KUMAR / VADIVEL / VASU's originals 30/31/32).
  // Dropping such a draft loses the quantity outright — no original replaces
  // it, because none was ever raised for that buyer — which is exactly how
  // 5,521.1 kg went missing from that register.
  //
  // The stamping is now buyer-scoped (see server.js), but rows written before
  // that carry the bad reference, so the report has to stand on its own feet:
  // it verifies the original rather than trusting the flag.
  //
  // The selection is made in JS rather than SQL: deciding it needs a
  // correlated look at the other invoice rows, and sql.js (the SQLite WASM
  // build used in production) raises "no such column: i.buyer" on outer-alias
  // references inside a subquery — the same engine limit that forced the
  // buyer join below into JavaScript.
  const allInvoices = db.all(
    `SELECT id, sale, invo, buyer, buyer1, bag, qty, amount, tot,
            COALESCE(is_proforma,0) AS is_proforma,
            TRIM(COALESCE(raised_invo,'')) AS raised_invo
       FROM invoices
      WHERE auction_id = ?
      ORDER BY sale, CAST(invo AS INTEGER), invo`,
    [auctionId]
  );
  // Every ORIGINAL in this trade, indexed on the identity of a document —
  // INVOICE NO + BUYER + SALE TYPE — plus a number+buyer index beside it.
  // A draft records the number it was raised as but NOT which series that
  // number belongs to, and the two can legitimately differ (drafted Local,
  // billed Inter-state). So the triple is tried first, and the pair answers
  // the sale-changed case. Requiring the triple outright would report a
  // genuinely-raised draft as still pending, and it would print beside its
  // own original — the buyer counted twice, and the trade's total inflated.
  const key3 = (sale, buyer, no) =>
    `${String(sale || '').trim().toUpperCase()}|${String(buyer || '').trim().toUpperCase()}|${String(no || '').trim()}`;
  const key2 = (buyer, no) =>
    `${String(buyer || '').trim().toUpperCase()}|${String(no || '').trim()}`;
  const originals3 = new Set(), originals2 = new Set();
  for (const r of allInvoices) {
    if (Number(r.is_proforma)) continue;
    originals3.add(key3(r.sale, r.buyer, r.invo));
    originals2.add(key2(r.buyer, r.invo));
  }
  const invoices = allInvoices.filter(r => {
    if (!Number(r.is_proforma)) return true;          // originals always
    if (!proformaOn) return false;                    // feature off → pinned to originals
    if (!r.raised_invo) return true;                  // nothing raised from it yet
    // Raised — but only believe it if that original is really here, under this
    // buyer's own name. Same series first, then any series for the sale-change
    // case. See the note above.
    return !(originals3.has(key3(r.sale, r.buyer, r.raised_invo))
          || originals2.has(key2(r.buyer, r.raised_invo)));
  });
  if (!invoices.length) return [];

  // Pull every buyer in the master table once. The buyers master is
  // typically <500 rows for a working set, so this is cheap.
  // `code` is pulled for the invoice-wise Auction Report's CODE column
  // (getInvoiceTradeReportData) — Collection itself does not print it.
  const buyers = db.all(`SELECT id, buyer, buyer1, code, sbl, state FROM buyers ORDER BY id`);

  // Index buyers by uppercase-trimmed `buyer` (code) and `buyer1`
  // (trade name) for O(1) lookup. First write wins (lowest id),
  // matching the ORDER BY id ASC tiebreak we'd want from a SQL
  // correlated subquery.
  const byCode = {}, byName = {};
  for (const b of buyers) {
    const code = String(b.buyer  || '').trim().toUpperCase();
    const name = String(b.buyer1 || '').trim().toUpperCase();
    if (code && byCode[code] == null) byCode[code] = b;
    if (name && byName[name] == null) byName[name] = b;
  }

  // Proforma invoice-number prefix (Collection only, per settings). Applies
  // to every sale type and leads the token — see formatInvoiceNo().
  const isPrefix = String(cfgFlat.proforma_invoice_prefix || '').trim();

  // Collection quotes the PROFORMA number — the one the buyer was sent at
  // shipment — in place of the original tax-invoice number. Map each raised
  // proforma back to the original it became (invoices.raised_invo), keyed on
  // sale+buyer+original number. Several drafts can fold into one original, so
  // the value is a list, printed comma-separated in invoice order.
  const proformaByInvoice = new Map();
  const allDrafts = db.all(
    `SELECT sale, buyer, invo, raised_invo
       FROM invoices
      WHERE auction_id = ? AND COALESCE(is_proforma,0) = 1
      ORDER BY CAST(invo AS INTEGER), invo`,
    [auctionId]
  );
  // The sale letter printed next to a draft number must be the DRAFT's own —
  // that is what the buyer holds. An operator can draft under one sale type
  // and bill under another (drafted Local, billed Inter-state), and taking
  // the letter from the invoice turned "PI/L-8" into "PI/I-8": a number that
  // appears on no document anywhere.
  const draftSaleByNo = new Map();
  for (const p of allDrafts) {
    draftSaleByNo.set(
      `${String(p.buyer || '').trim().toUpperCase()}|${String(p.invo || '').trim()}`,
      String(p.sale || '').trim().toUpperCase()
    );
  }
  const proformaRows = allDrafts.filter(p => String(p.raised_invo || '').trim() !== '');
  // Sale-agnostic index of the same rows, used only when the sale-keyed
  // lookup finds nothing (see the sale-change case below).
  const proformaByInvoiceAnySale = new Map();
  for (const p of proformaRows) {
    const buyerKey = String(p.buyer || '').trim().toUpperCase();
    const raised = String(p.raised_invo || '').trim();
    const no = String(p.invo || '').trim();
    const k = `${String(p.sale || '').trim().toUpperCase()}|${buyerKey}|${raised}`;
    if (!proformaByInvoice.has(k)) proformaByInvoice.set(k, []);
    proformaByInvoice.get(k).push(no);
    const k2 = `${buyerKey}|${raised}`;
    if (!proformaByInvoiceAnySale.has(k2)) proformaByInvoiceAnySale.set(k2, []);
    proformaByInvoiceAnySale.get(k2).push(no);
  }

  // `invoices.raised_invo` alone is not enough to answer "which draft did the
  // buyer actually receive for this invoice?". It is stamped on at most ONE
  // draft per original, and only when sale type and number line up, so two
  // everyday cases fell through and printed the bare original number:
  //
  //   • SPLIT — one draft shipped as several originals. The generate path
  //     stamps raised_invo only where it is still empty, so the 2nd, 3rd …
  //     original carries no back-reference at all.
  //   • SALE CHANGE — drafted Local, billed Inter-state (the Generate modal
  //     lets the operator pick a different sale type when raising). `sale`
  //     is part of the key, so the match misses.
  //
  // The LOTS are the ground truth: an original stamps lots.invo (lots.asp_invo
  // in Kerala/ASP) and the draft that covered those lots left lots.proforma_invo
  // behind, per lot. Index that by buyer + invoice number — sale-agnostic on
  // purpose, since the sale type is exactly what can differ. This is the same
  // source the Buyer Statement reads (spice-board-reports.js), so the two
  // reports now agree on which number a buyer was billed under.
  //
  // Lot stamps therefore WIN OUTRIGHT — raised_invo is consulted only for
  // invoices that have none (see the pick below). The two used to be unioned,
  // which printed phantom numbers: raised_invo survives on a draft that was
  // later re-issued, and because the draft and original series are numbered
  // independently, a stale "draft N was raised as original N" row gets pulled
  // into the cell for a completely unrelated original that happens to share
  // the number N. Real case: originals 5/6/21/22 whose lots carried drafts
  // 6/7/5/8 printed "PI/L-5, PI/L-6" and "PI/L-6, PI/L-7" — every extra number
  // was the invoice's own number reflected back off a stale draft row.
  const proformaByLots = new Map();
  const lotStamps = db.all(
    `SELECT buyer,
            TRIM(COALESCE(invo,''))          AS invo,
            TRIM(COALESCE(asp_invo,''))      AS asp_invo,
            TRIM(COALESCE(proforma_invo,'')) AS pf
       FROM lots
      WHERE auction_id = ? AND TRIM(COALESCE(proforma_invo,'')) != ''`,
    [auctionId]
  );
  for (const l of lotStamps) {
    const buyerKey = String(l.buyer || '').trim().toUpperCase();
    // A lot can be stamped by both sides of the ASP→ISP cycle; index under
    // each number so whichever invoice the report is printing finds it.
    for (const no of new Set([l.invo, l.asp_invo])) {
      if (!no) continue;
      const k = `${buyerKey}|${no}`;
      if (!proformaByLots.has(k)) proformaByLots.set(k, new Set());
      proformaByLots.get(k).add(l.pf);
    }
  }

  const out = invoices.map(i => {
    const iCode = String(i.buyer  || '').trim().toUpperCase();
    const iName = String(i.buyer1 || '').trim().toUpperCase();
    // Code match wins; fall back to name match for legacy invoices
    // that pre-date code stamping.
    const b = (iCode && byCode[iCode]) || (iName && byName[iName]) || null;
    const buyerName = b
      ? (b.buyer || b.sbl || i.buyer || '')
      : (i.buyer || '');
    // Proforma number(s) this invoice was raised from, if any — lowest first.
    // The lots decide whenever they carry a stamp: they are per-lot, rewritten
    // on every re-draft, and so cannot go stale. raised_invo is the fallback
    // for invoices whose lots have since been edited away (it is invoice-level,
    // one-shot, and survives a re-issue — see the note above the index).
    const buyerKey = String(i.buyer || '').trim().toUpperCase();
    const invoKey  = String(i.invo  || '').trim();
    const fromLots = [...(proformaByLots.get(`${buyerKey}|${invoKey}`) || [])];
    const fromRaised = fromLots.length ? [] : (proformaByInvoice.get(
      `${String(i.sale || '').trim().toUpperCase()}|${buyerKey}|${invoKey}`
    ) || proformaByInvoiceAnySale.get(`${buyerKey}|${invoKey}`) || []);
    const pfNos = [...new Set([...fromLots, ...fromRaised])].sort((a, b) => {
      const na = parseInt(a, 10), nb = parseInt(b, 10);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return String(a).localeCompare(String(b));
    });
    return {
      sale:        i.sale,
      invo:        i.invo,
      // Ready-to-print INVO cell.
      //   • Row IS a pending proforma  → its OWN number under the proforma
      //     prefix ("PI/I-8"). Nothing has been raised from it yet, so there is
      //     no original number to show — and the prefix is what distinguishes a
      //     draft line from a raised one at a glance.
      //   • Raised from a proforma     → that proforma's number, with the
      //     configured prefix ("PI/I-2009").
      //   • Billed directly            → the original number, legacy bare form
      //     ("I 2009").
      invo_label:  Number(i.is_proforma)
        ? formatInvoiceNo(isPrefix, i.sale, i.invo)
        : (pfNos.length
            ? pfNos.map(n => formatInvoiceNo(isPrefix, draftSaleByNo.get(`${buyerKey}|${n}`) || i.sale, n)).join(', ')
            : formatInvoiceNo('', i.sale, i.invo)),
      // Drives the print-order sort below. A draft's own number IS the number
      // the register prints, so it belongs here too.
      proforma_invo: Number(i.is_proforma) ? String(i.invo || '') : pfNos.join(', '),
      is_proforma:   Number(i.is_proforma) ? 1 : 0,
      trade_name:  i.buyer1 || '',
      buyer_name:  buyerName,
      qty:         i.qty,
      value:       i.tot,
      // Not printed by Collection (its five columns stop at VALUE). Carried
      // for the invoice-wise Auction Report, which prints the same documents
      // under the Auction Report's wider column set — BAG, the pre-tax
      // cardamom AMOUNT, and the bidder CODE. Reading them off the same row
      // Collection builds is what keeps the two registers agreeing on which
      // documents exist and what each one is worth.
      bag:         i.bag,
      amount:      i.amount,
      buyer_code:  (b && b.code) || '',
      buyer_state: (b && b.state) || '',
      // Not printed — keys the pending-draft filter below.
      buyer_key:   buyerKey,
    };
  });

  // ── Drop drafts that have ALREADY been shipped ──────────────────────────
  // A draft belongs in this register only while nothing has been raised from
  // it. The SQL above decides that on `invoices.raised_invo` alone, and that
  // flag is written by the generate path only where it can still match the
  // draft: same auction, same draft number, not yet stamped
  // (`UPDATE invoices SET raised_invo=? WHERE auction_id=? AND is_proforma=1
  //   AND COALESCE(raised_invo,'')='' AND invo=?` in server.js — note it is
  // scoped by neither buyer nor sale type). Two everyday sequences leave it
  // empty on a draft that HAS been raised:
  //   • two drafts share a number across sale series — the un-scoped UPDATE
  //     stamps whichever rows it reaches, so the buyer's own draft can be
  //     left unstamped while another buyer's is marked raised;
  //   • the draft was re-issued after its original was raised, so the flag
  //     went to the row that got deleted.
  // In both, the ORIGINAL is already in this register printing the SAME PI
  // number, quantity and value (its label comes from the lot stamps, which
  // never went away) — the draft printed a duplicate line right beside it and
  // doubled the section and grand totals.
  //
  // Two passes, neither of which can drop a draft that is genuinely pending:
  //
  //  1. LOTS — a lot still carrying the draft's number that also carries a
  //     real original number has been shipped. "Real" excludes an ASP-only
  //     stamp: in Kerala the ASP step writes invo AND asp_invo to the same
  //     number and the lot is still awaiting its ISP original, which is why
  //     the generate path counts `invo = asp_invo` as UN-invoiced
  //     (uninvoicedExpr in server.js). Treating that as shipped would delete
  //     a draft the buyer is still holding — and its value with it.
  //  2. LABELS — whatever an original in this very register already prints as
  //     its PI number cannot also print as a pending draft. This is what
  //     closes the Kerala case pass 1 leaves open: there the ASP invoice IS
  //     the original, and it prints the draft's number (proformaByLots
  //     indexes asp_invo too), so the collision is caught here instead.
  const shipped = new Set();
  for (const l of lotStamps) {
    if (!l.invo || l.invo === l.asp_invo) continue;
    shipped.add(`${String(l.buyer || '').trim().toUpperCase()}|${l.pf}`);
  }
  for (const r of out) {
    if (r.is_proforma) continue;
    for (const n of String(r.proforma_invo || '').split(',')) {
      const t = n.trim();
      if (t) shipped.add(`${r.buyer_key}|${t}`);
    }
  }
  const rowsOut = out.filter(r =>
    !(r.is_proforma && shipped.has(`${r.buyer_key}|${String(r.invo || '').trim()}`)));

  // Order by the invoice number the report actually PRINTS. The SQL above
  // sorts on `invoices.invo`, but the INVO cell shows the proforma number
  // wherever one exists (see invo_label), so a register sorted on the
  // original number came out visually shuffled — PI/I-4, PI/I-11, PI/I-7.
  // Sort on the leading printed number instead, numerically, with the
  // original number as tiebreak so rows without a proforma stay stable.
  const printedNo = (r) => String(r.proforma_invo || '').split(',')[0].trim() || String(r.invo || '').trim();
  const numOf = (s) => { const n = parseInt(s, 10); return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER; };
  rowsOut.sort((a, b) => {
    const pa = printedNo(a), pb = printedNo(b);
    return (numOf(pa) - numOf(pb))
        || pa.localeCompare(pb)
        || (numOf(a.invo) - numOf(b.invo))
        || String(a.invo || '').localeCompare(String(b.invo || ''));
  });
  return rowsOut;
}

// ── "Why is this shorter than the Auction Report?" ───────────────────────
// Collection is an INVOICE register: it can only list documents that have
// been issued. The Auction Report is computed from the LOTS, so it shows
// every buyer the moment a lot is priced, invoice or no invoice. The two
// therefore disagree by exactly the lots nobody has billed yet — and a
// register that just prints fewer rows reads as lost records rather than as
// work still to do.
//
// The gap is measured on QUANTITY, against the rows this register actually
// prints — no key-matching between lots and invoices, so nothing can be
// mis-attributed. Withdrawn / not-auctioned / reserved lots are not
// invoiceable and are excluded, so they can never read as a phantom
// shortfall.
//
// Two different things produce a gap, and they need different words:
//
//   WORK STILL TO DO   lots carrying no document number at all — nobody has
//                      billed them yet. Ordinary mid-trade state.
//   MISSING DOCUMENTS  lots stamped with an invoice or proforma number whose
//                      document is NOT in the register. The stamp says the
//                      buyer was billed; the register has nothing to show for
//                      it. That is a deleted / never-imported invoice row, and
//                      it is worth saying so plainly — the money is real and
//                      the paperwork is gone.
//
// Returns null when the register covers everything sold: a complete register
// says nothing, exactly as it always has.
//
// `opts.sibling` names the report that DOES show the missing quantity. It is
// "The Auction Report" for Collection, but the invoice-wise Auction Report
// carries this same note — and there the default sentence points the reader at
// the very sheet in their hands, so it names the buyer-wise twin instead.
function getCollectionCoverage(db, auctionId, rows, opts) {
  const sibling = (opts && opts.sibling) || 'The Auction Report';
  let sold;
  try {
    sold = db.get(
      `SELECT COUNT(*) AS lots, COALESCE(SUM(l.qty),0) AS qty,
              COUNT(DISTINCT UPPER(TRIM(COALESCE(l.buyer,'')))) AS buyers,
              SUM(CASE WHEN TRIM(COALESCE(l.invo,'')) = ''
                        AND TRIM(COALESCE(l.proforma_invo,'')) = ''
                       THEN 1 ELSE 0 END) AS unstamped
         FROM lots l
        WHERE l.auction_id = ? AND l.amount > 0
          AND (l.reserved IS NULL OR l.reserved = 0)
          AND COALESCE(l.godown,0) = 0
          AND UPPER(TRIM(COALESCE(l.code,''))) NOT IN ('WD','NA')`,
      [auctionId]);
  } catch (_) { return null; }   // old DB without one of these columns
  if (!sold || !Number(sold.lots)) return null;

  const soldQty = Number(sold.qty) || 0;
  const regQty  = (rows || []).reduce((s, r) => s + (Number(r.qty) || 0), 0);
  // A kilo of slack: the register's quantities come off the invoices, which
  // round per document.
  if (regQty >= soldQty - 1) return null;

  const missingQty = Math.max(0, soldQty - regQty);
  const stamped = Number(sold.lots) - Number(sold.unstamped || 0);
  const bits = [`NOT IN THIS REGISTER — ${fmtQty(missingQty)} kg of the ${fmtQty(soldQty)} kg sold in this trade`
              + ` has no invoice here.`];
  if (Number(sold.unstamped)) {
    bits.push(`${sold.unstamped} lot${Number(sold.unstamped) === 1 ? ' has' : 's have'} not been invoiced yet.`);
  }
  // Only worth saying when the register is genuinely short of its own stamps —
  // a fully-covered trade has stamped lots too.
  if (stamped > 0 && !(rows || []).length) {
    bits.push(`${stamped} lot${stamped === 1 ? '' : 's'} already carry an invoice or proforma number,`
            + ` but this trade has NO rows in the invoice register — those documents were deleted or never imported.`);
  }
  bits.push(`${sibling} is computed from the lots, so it still shows all of it.`);
  return { qty: missingQty, soldQty, regQty, unstamped: Number(sold.unstamped) || 0, stamped,
           text: bits.join(' ') };
}

function classifyByState(rows, auctionState) {
  // Group rows by buyer state. Auction's home state goes last (after any
  // out-of-state buyers — matches the FoxPro layout where TAMIL NADU comes
  // first only because it's the only state in this trade).
  const groups = new Map();
  const auctionSt = String(auctionState || '').trim().toUpperCase();
  for (const r of rows) {
    const st = (r.buyer_state || '').trim().toUpperCase() || auctionSt;
    if (!groups.has(st)) groups.set(st, []);
    groups.get(st).push(r);
  }
  return [...groups.entries()].sort(([a], [b]) => {
    // Auction's home state first
    if (a === auctionSt) return -1;
    if (b === auctionSt) return 1;
    return a.localeCompare(b);
  });
}

// Group rows by SALE TYPE for the Collection report: I (inter-state) first,
// then L (local), then any other/blank. The returned key doubles as the
// section header + "{key} TOTAL" label (see collectionXlsx / collectionPdf).
function classifyBySale(rows) {
  const LABELS = { I: 'INTER-STATE (I)', L: 'LOCAL (L)', E: 'EXPORT (E)' };
  const rank = (s) => {
    const t = String(s || '').trim().toUpperCase();
    return t === 'I' ? 0 : t === 'L' ? 1 : t === 'E' ? 2 : 3;
  };
  const groups = new Map();
  for (const r of rows) {
    const key = String(r.sale || '').trim().toUpperCase() || 'OTHER';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (rank(a) - rank(b)) || a.localeCompare(b))
    .map(([key, items]) => [LABELS[key] || key, items]);
}

async function collectionXlsx(db, auctionId) {
  _loadDateFormat(db);
  const auction = getAuctionHeader(db, auctionId);
  const rows = getCollectionRows(db, auctionId);
  const groups = classifyBySale(rows);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Collection');
  ws.columns = [
    { width: 12 }, { width: 30 }, { width: 24 }, { width: 14 }, { width: 18 },
  ];

  // Brand band: logo (60×60) + company name + address (left), title
  // centered, trade meta right. Was a hand-rolled 2-row text merge with
  // no logo and inconsistent alignment vs other exports — replaced with
  // the same writer every other XLSX uses, so all exports look the
  // same and the Trade Name set in Settings flows through correctly.
  const companyHeader = getCompanyHeader(db);
  writeXlsxCompanyHeader(wb, ws, companyHeader, {
    colCount: 5,
    title: collectionTitle(db),
    metaLines: [
      `e-AUCTION No: ${auction.ano}`,
      `Date: ${fmtDateDMY(auction.date)}`,
    ],
  });

  // Column titles sit UNDER the sale-type strip, once per section — the strip
  // is the section's heading, so it leads (same order as the PDF).
  function addColHeaderRow() {
    const head = ws.addRow(['INVO', 'TRADE NAME', 'NAME', 'QUANTITY', 'VALUE']);
    head.font = { bold: true };
    head.height = 20;
    head.eachCell(c => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8E4DD' } };
      c.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
      // Single-line headers — autofitColumns() below sizes each column to at
      // least its own label, so nothing needs to stack.
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false };
    });
  }

  let gQty = 0, gValue = 0;
  groups.forEach(([state, items]) => {
    const sec = ws.addRow([state || 'OTHER']);
    ws.mergeCells(`A${sec.number}:E${sec.number}`);
    sec.font = { bold: true, size: 10 };
    sec.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
    sec.alignment = { horizontal: 'left' };
    addColHeaderRow();

    let sQty = 0, sValue = 0;
    items.forEach(it => {
      const r = ws.addRow([
        it.invo_label || `${it.sale || ''} ${it.invo || ''}`.trim(),
        it.trade_name || '',
        it.buyer_name || '',
        Number(it.qty) || 0,
        Number(it.value) || 0,
      ]);
      r.getCell(4).numFmt = '#,##0.000';
      r.getCell(4).alignment = { horizontal: 'right' };
      r.getCell(5).numFmt = '#,##,##0.00';
      r.getCell(5).alignment = { horizontal: 'right' };
      sQty += Number(it.qty) || 0;
      sValue += Number(it.value) || 0;
    });
    // Per-state subtotal, closing each section before the next state header.
    const sub = ws.addRow(['', '', `${state || 'OTHER'} TOTAL`, sQty, sValue]);
    sub.font = { bold: true };
    sub.getCell(3).alignment = { horizontal: 'right' };
    sub.getCell(4).numFmt = '#,##0.000';
    sub.getCell(5).numFmt = '#,##,##0.00';
    sub.eachCell((c) => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F0EA' } };
      c.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
    });
    gQty += sQty;
    gValue += sValue;
  });

  const tot = ws.addRow(['', '', 'GRAND TOTAL', gQty, gValue]);
  tot.font = { bold: true };
  tot.getCell(3).alignment = { horizontal: 'right' };
  tot.getCell(4).numFmt = '#,##0.000';
  tot.getCell(5).numFmt = '#,##,##0.00';
  tot.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
    c.border = { top: { style: 'thin' }, bottom: { style: 'double' } };
  });

  // What this register does NOT cover, if anything — below the total, so the
  // money above it stays exactly what was invoiced. See getCollectionCoverage.
  const cover = getCollectionCoverage(db, auctionId, rows);
  if (cover) {
    ws.addRow([]);
    const note = ws.addRow([cover.text]);
    ws.mergeCells(`A${note.number}:E${note.number}`);
    note.font = { bold: true, size: 10, color: { argb: 'FF92400E' } };
    note.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
    note.height = 30;
    note.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
  }

  // Size every column to what was written — these two sheets build their own
  // worksheet rather than going through createExcelBuffer, so they were the
  // only XLSX exports left with hand-guessed widths.
  try { autofitColumns(ws); } catch (_) {}
  return wb.xlsx.writeBuffer();
}

// ── RECEIPTS (Payments → Receipts) ────────────────────────────────────────
// The money to be RECEIVED from buyers for a trade: one row per sales invoice,
// headed Invno | TradeName | Name | Quantity | InvAmount. Rows are the
// Collection register's own (getCollectionRows), so the two never disagree on
// which invoices exist, which number the buyer holds, or what each is worth.
const RECEIPT_HEADERS = ['Invno', 'TradeName', 'Name', 'Quantity', 'InvAmount', 'Received', 'Balance'];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Which document a register row is, in the terms a receipt is stored under.
// A row that prints proforma number(s) is the PF document(s) — several drafts
// can fold into one original, so a receipt taken against any of them counts.
function receiptRefOf(r) {
  const pf = String(r.proforma_invo || '').split(',').map(x => x.trim()).filter(Boolean);
  return pf.length
    ? { ref_type: 'PF', ref_nos: pf, sale: r.sale || '' }
    : { ref_type: 'IN', ref_nos: [String(r.invo || '').trim()], sale: r.sale || '' };
}
function receiptMatches(ref, buyerKey, e) {
  if (String(e.buyer_key || '') !== buyerKey || e.ref_type !== ref.ref_type) return false;
  if (!ref.ref_nos.includes(String(e.ref_no || '').trim())) return false;
  // An original billed directly is only unique within its sale series.
  return ref.ref_type === 'PF' || String(e.sale || '') === String(ref.sale || '');
}
function getReceiptRows(db, auctionId) {
  let entries = [];
  try {
    entries = db.all(`SELECT id, COALESCE(receipt_no,'') AS receipt_no, buyer_key, sale, ref_type, ref_no,
                             invno_label, amount, rdate, mode, reference, note, created_by, created_at,
                             COALESCE(updated_by,'') AS updated_by, COALESCE(updated_at,'') AS updated_at
                        FROM buyer_receipts WHERE auction_id = ? ORDER BY rdate, id`, [auctionId]);
  } catch (_) { entries = []; }
  const used = new Set();
  const rows = getCollectionRows(db, auctionId).map(r => {
    const ref = receiptRefOf(r);
    const buyerKey = r.buyer_key || '';
    const mine = entries.filter(e => !used.has(e.id) && receiptMatches(ref, buyerKey, e));
    mine.forEach(e => used.add(e.id));
    const inv = Number(r.value) || 0;
    const received = r2(mine.reduce((a, e) => a + (Number(e.amount) || 0), 0));
    const balance = r2(inv - received);
    return {
      invno:      r.invo_label || `${r.sale || ''} ${r.invo || ''}`.trim(),
      trade_name: r.trade_name || '',
      name:       r.buyer_name || '',
      quantity:   Number(r.qty) || 0,
      inv_amount: inv,
      received,
      balance,
      status:     received <= 0 ? 'pending' : (balance > 0.5 ? 'part' : 'paid'),
      sale:       r.sale || '',
      // The bare original number — the Merchants register keys receipts on it.
      invo_no:    String(r.invo || '').trim(),
      is_proforma: r.is_proforma ? 1 : 0,
      // What the client posts back to record a receipt against this row.
      key: { buyer_key: buyerKey, sale: ref.sale, ref_type: ref.ref_type, ref_no: ref.ref_nos[0] },
      // One string per row — what the client sends back to export a selection.
      sel: [ref.ref_type, ref.sale, ref.ref_nos[0], buyerKey].join('|'),
      entries: mine,
    };
  });
  // Receipts whose invoice is no longer in the register (reverted / deleted).
  // Never silently dropped: listed so the money is still accounted for.
  const orphans = entries.filter(e => !used.has(e.id));
  const totals = rows.reduce((t, r) => {
    t.quantity += r.quantity; t.inv_amount += r.inv_amount; t.received += r.received; t.balance += r.balance;
    return t;
  }, { count: rows.length, quantity: 0, inv_amount: 0, received: 0, balance: 0 });
  totals.quantity = Math.round(totals.quantity * 1000) / 1000;
  totals.inv_amount = r2(totals.inv_amount); totals.received = r2(totals.received); totals.balance = r2(totals.balance);
  totals.paid = rows.filter(r => r.status === 'paid').length;
  totals.part = rows.filter(r => r.status === 'part').length;
  totals.pending = rows.filter(r => r.status === 'pending').length;
  return { headers: RECEIPT_HEADERS, rows, totals, orphans };
}

// `selected` (optional) — list of row `sel` strings; when given, ONLY those
// rows are written and the total covers just them.
async function receiptsXlsx(db, auctionId, selected) {
  _loadDateFormat(db);
  const auction = getAuctionHeader(db, auctionId);
  let { rows, totals } = getReceiptRows(db, auctionId);
  if (Array.isArray(selected) && selected.length) {
    const want = new Set(selected.map(String));
    rows = rows.filter(r => want.has(r.sel));
    totals = rows.reduce((t, r) => { t.quantity += r.quantity; t.inv_amount += r.inv_amount; t.received += r.received; t.balance += r.balance; return t; },
      { quantity: 0, inv_amount: 0, received: 0, balance: 0 });
    totals.quantity = Math.round(totals.quantity * 1000) / 1000;
    for (const k of ['inv_amount', 'received', 'balance']) totals[k] = r2(totals[k]);
  }
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Receipts');
  ws.columns = [{ width: 14 }, { width: 30 }, { width: 24 }, { width: 14 }, { width: 18 }, { width: 18 }, { width: 18 }];
  writeXlsxCompanyHeader(wb, ws, getCompanyHeader(db), {
    colCount: 7,
    title: 'RECEIPTS',
    metaLines: [`e-AUCTION No: ${auction.ano}`, `Date: ${fmtDateDMY(auction.date)}`],
  });
  const head = ws.addRow(RECEIPT_HEADERS);
  head.font = { bold: true };
  head.eachCell(c => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8E4DD' } };
    c.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  for (const r of rows) {
    const x = ws.addRow([r.invno, r.trade_name, r.name, r.quantity, r.inv_amount, r.received, r.balance]);
    x.getCell(4).numFmt = '#,##0.000';
    for (const c of [5, 6, 7]) x.getCell(c).numFmt = '#,##,##0.00';
  }
  const t = ws.addRow(['', '', 'TOTAL', totals.quantity, totals.inv_amount, totals.received, totals.balance]);
  t.font = { bold: true };
  t.getCell(3).alignment = { horizontal: 'right' };
  t.getCell(4).numFmt = '#,##0.000';
  for (const c of [5, 6, 7]) t.getCell(c).numFmt = '#,##,##0.00';
  t.eachCell(c => { c.border = { top: { style: 'thin' }, bottom: { style: 'double' } }; });
  try { autofitColumns(ws); } catch (_) {}
  return wb.xlsx.writeBuffer();
}

// ── RECEIPT PDF (one buyer receipt) ───────────────────────────────────────
// A5 landscape money receipt for ONE buyer_receipts row: company band, Receipt
// No + date, "received with thanks from <buyer> the sum of Rupees … by <mode>
// towards invoice <no>", then the invoice's position after this receipt
// (invoice amount / received to date / balance) and the signatory block.
// Returns { buffer, filename }. Throws 'Receipt not found' for a bad id.
// Draw ONE receipt on the doc's current page. `ctx` carries what a run of
// receipts shares: the auction header + register rows per auction (cached),
// the company header and amountToWords.
function _drawReceiptPage(doc, db, e, ctx) {
  if (!ctx.byAuction.has(e.auction_id)) {
    ctx.byAuction.set(e.auction_id, { auction: getAuctionHeader(db, e.auction_id), rows: getReceiptRows(db, e.auction_id).rows });
  }
  const { auction, rows } = ctx.byAuction.get(e.auction_id);
  const row = rows.find(r => (r.entries || []).some(x => x.id === e.id)) || null;
  // Received up to and INCLUDING this receipt (entries are in date, id order),
  // so a reprint of an early part-payment shows the position as it was then.
  let toDate = Number(e.amount) || 0;
  if (row) {
    toDate = 0;
    for (const x of row.entries) { toDate += Number(x.amount) || 0; if (x.id === e.id) break; }
  }
  toDate = r2(toDate);
  const invAmt = row ? row.inv_amount : null;
  const party = row ? (row.trade_name || row.name) : (e.buyer_key || '');
  const partySub = row && row.trade_name && row.name && row.name !== row.trade_name ? row.name : '';
  const companyHeader = ctx.companyHeader;
  const words = ctx.amountToWords(Number(e.amount) || 0);

  const m = 28, W = doc.page.width - m * 2;
  let y = drawCompanyHeader(doc, companyHeader, {
    x: m, y: m, width: W, title: 'RECEIPT',
    metaLines: [`Receipt No: ${e.receipt_no || '—'}`, `Date: ${fmtDateDMY(e.rdate)}`],
  });
  y += 6;
  doc.lineWidth(0.8).moveTo(m, y).lineTo(m + W, y).stroke('#000');
  y += 14;

  // Body sentence — the legal content of a receipt.
  const modeTxt = [e.mode, e.reference ? `Ref: ${e.reference}` : ''].filter(Boolean).join(' · ');
  doc.fillColor('#000').font('Helvetica').fontSize(10.5);
  doc.text('Received with thanks from ', m, y, { continued: true, width: W, lineGap: 4 })
     .font('Helvetica-Bold').text(party + (partySub ? ` (${partySub})` : ''), { continued: true })
     .font('Helvetica').text(' the sum of ', { continued: true })
     .font('Helvetica-Bold').text(`${/^rupees\b/i.test(words) ? '' : 'Rupees '}${words} Only`, { continued: true })
     .font('Helvetica').text(modeTxt ? ` by ${modeTxt}` : '', { continued: true })
     .text(' towards Invoice No ', { continued: true })
     .font('Helvetica-Bold').text(e.invno_label || (row && row.invno) || e.ref_no, { continued: true })
     .font('Helvetica').text(` of e-Auction No ${String(auction.ano || '').trim()} dated ${fmtDateDMY(auction.date)}.`);
  y = doc.y + 8;
  if (e.note) { doc.font('Helvetica-Oblique').fontSize(9).text(`Note: ${e.note}`, m, y, { width: W }); y = doc.y + 6; }

  // Amount box (left) + invoice position (right).
  y += 4;
  const boxW = 190, boxH = 34;
  doc.lineWidth(1.2).rect(m, y, boxW, boxH).stroke('#000');
  doc.font('Helvetica').fontSize(8).fillColor('#444').text('AMOUNT RECEIVED', m + 8, y + 5);
  doc.font('Helvetica-Bold').fontSize(15).fillColor('#000').text(`Rs. ${fmtMoney(e.amount)}`, m + 8, y + 15, { width: boxW - 16 });
  if (invAmt != null) {
    const px = m + boxW + 24, pw = W - boxW - 24, lw = pw - 110;
    const line = (label, val, bold, dy) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor('#000')
         .text(label, px, y + dy, { width: lw }).text(`Rs. ${fmtMoney(val)}`, px + lw, y + dy, { width: 110, align: 'right' });
    };
    line('Invoice amount', invAmt, false, 0);
    line('Received to date (incl. this receipt)', toDate, false, 12);
    doc.lineWidth(0.5).moveTo(px, y + 24).lineTo(px + pw, y + 24).stroke('#000');
    line('Balance due', r2(invAmt - toDate), true, 27);
  }
  y += boxH + 30;

  // Signatory block, pinned near the bottom.
  const sigY = Math.max(y, doc.page.height - m - 44);
  const forName = (companyHeader && (companyHeader.name || companyHeader.companyName)) || '';
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#000')
     .text(`For ${forName}`, m + W / 2, sigY, { width: W / 2, align: 'right' });
  doc.font('Helvetica').fontSize(8.5)
     .text('Authorised Signatory', m + W / 2, sigY + 32, { width: W / 2, align: 'right' });
  doc.font('Helvetica').fontSize(7.5).fillColor('#555')
     .text(e.mode === 'Cheque' || e.mode === 'DD' ? 'Subject to realisation of the instrument.' : '', m, sigY + 32, { width: W / 2 });
}

// Render receipts (buyer_receipts rows, in the given order) into ONE PDF, one
// A5-landscape page each. Returns the Buffer.
async function _renderReceipts(db, entries) {
  _loadDateFormat(db);
  const ctx = { byAuction: new Map(), companyHeader: getCompanyHeader(db), amountToWords: require('./amount-words').amountToWords };
  const doc = new PDFDocument({ size: 'A5', layout: 'landscape', margin: 28, autoFirstPage: false });
  const bufs = []; doc.on('data', b => bufs.push(b));
  const done = new Promise(res => doc.on('end', () => res(Buffer.concat(bufs))));
  attachPdfkitWatermark(doc, db, 'reports');   // faint company logo — see pdf/watermark.js
  for (const e of entries) {
    doc.addPage({ size: 'A5', layout: 'landscape', margin: 28 });
    _drawReceiptPage(doc, db, e, ctx);
  }
  doc.end();
  return done;
}

// ── RECEIPT PDF (one buyer receipt) ───────────────────────────────────────
// A5 landscape money receipt: company band, Receipt No + date, "received with
// thanks from <buyer> the sum of Rupees … by <mode> towards invoice <no>", the
// invoice's position after this receipt, and the signatory block.
// Returns { buffer, filename }. Throws (status 404) for a bad id.
async function receiptPdf(db, receiptId) {
  const e = db.get('SELECT * FROM buyer_receipts WHERE id = ?', [receiptId]);
  if (!e) { const err = new Error('Receipt not found'); err.status = 404; throw err; }
  const safe = String(e.receipt_no || `receipt-${e.id}`).replace(/[^A-Za-z0-9._-]+/g, '-');
  return { buffer: await _renderReceipts(db, [e]), filename: `Receipt_${safe}.pdf` };
}

// Every receipt on the ticked invoice rows of one trade (row `sel` strings, as
// the Receipts list sends them), in list order then receipt order, in ONE PDF.
// Throws (status 400) when the selection holds no receipt at all.
async function receiptsPdfForRows(db, auctionId, selected) {
  const want = new Set((selected || []).map(String));
  const { rows } = getReceiptRows(db, auctionId);
  const entries = [];
  for (const r of rows) if (want.has(r.sel)) for (const x of r.entries || []) entries.push(x.id);
  if (!entries.length) { const err = new Error('None of the selected invoices has a receipt yet.'); err.status = 400; throw err; }
  const full = entries.map(id => db.get('SELECT * FROM buyer_receipts WHERE id = ?', [id])).filter(Boolean);
  const auction = getAuctionHeader(db, auctionId);
  return { buffer: await _renderReceipts(db, full), count: full.length,
           filename: `Receipts_${String(auction.ano || '').trim() || 'trade'}.pdf` };
}

async function collectionPdf(db, auctionId) {
  _loadDateFormat(db);
  const auction = getAuctionHeader(db, auctionId);
  const rows = getCollectionRows(db, auctionId);
  const groups = classifyBySale(rows);

  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 24 });
  attachPdfkitWatermark(doc, db, 'reports');   // faint company logo — see pdf/watermark.js
  const buffers = [];
  doc.on('data', b => buffers.push(b));

  const m = 24;
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const usableW = pageW - m * 2;

  // Cols: INVO | TRADE NAME | NAME | QTY | VALUE
  // Portrait A4 → ~547pt usable. Long firm names like "PERFECT CARDAMOM AND
  // SPICES MARKETING COMPANY PVT LTD" wrap to multiple lines via wrapText
  // (drawDataRow grows the row height to fit the tallest cell).
  const colW = [
    Math.floor(usableW * 0.10),  // INVO
    Math.floor(usableW * 0.30),  // TRADE NAME
    Math.floor(usableW * 0.30),  // NAME
    Math.floor(usableW * 0.13),  // QUANTITY
    0,                           // VALUE absorbs rounding (~17%)
  ];
  colW[4] = usableW - colW[0] - colW[1] - colW[2] - colW[3];
  const colX = [m];
  for (let i = 0; i < colW.length - 1; i++) colX.push(colX[i] + colW[i]);

  const ROW_H = 16;
  const HEAD_H = 18;
  const SECT_H = 16;
  let y;
  let pageStartY;
  // Own page counter. `doc.bufferedPageRange().count` was used here and always
  // read 1: the document is not created with `bufferPages`, so addPage()
  // flushes (and empties) the page buffer before pushing the new page — every
  // page printed "Page: 1". Same counter the Trade Report uses.
  let pageNum = 0;
  // Sale-type section currently being printed, repeated at the top of every
  // page it spills onto. null while nothing is open (grand total).
  let curSection = null;

  // Segment tracking — verticals only inside data segments, never through
  // full-width section header strips or the Total row strip.
  const dataSegments = [];   // per-page segments
  let curSegStart = null;

  function startSegment() { if (curSegStart === null) curSegStart = y; }
  function closeSegment() {
    if (curSegStart === null) return;
    if (y > curSegStart + 0.5) {
      const segs = dataSegments[dataSegments.length - 1];
      segs.push({ top: curSegStart, bottom: y });
    }
    curSegStart = null;
  }

  // Resolve company branding once (logo + name + address) for use across pages
  const companyHeader = getCompanyHeader(db);

  function drawTopHeader() {
    pageNum += 1;
    // Three-column brand band: company on left, "Collection" centered,
    // trade meta right-aligned. The page number changes per page.
    const afterY = drawCompanyHeader(doc, companyHeader, {
      x: m, y: m, width: usableW,
      title: collectionTitle(db),
      metaLines: [
        `e-AUCTION No: ${auction.ano}`,
        `Date: ${fmtDateDMY(auction.date)}`,
        `Page: ${pageNum}`,
      ],
    });
    y = afterY;
    pageStartY = y;
    dataSegments.push([]);
  }

  function drawColHeader() {
    const headTop = y;
    doc.rect(m, y, usableW, HEAD_H).fillAndStroke('#E8E4DD', '#444');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(9.5);
    const heads = ['INVO', 'TRADE NAME', 'NAME', 'QUANTITY', 'VALUE'];
    heads.forEach((h, i) => {
      const align = (i === 0) ? 'center' : (i <= 2 ? 'left' : 'right');
      doc.text(fitText(doc, h, colW[i] - 8), colX[i] + 4, y + 5, {
        width: colW[i] - 8, align, lineBreak: false,
      });
    });
    y += HEAD_H;
    curSegStart = headTop;  // header strip + following data rows = one segment
  }

  // Sale-type strip. It is the section's title, so it leads and the column
  // titles sit UNDER it: brand band → "INTER-STATE (I)" → INVO / TRADE NAME /
  // … → rows. Draws at the current y — callers guarantee the room.
  function drawSectionStrip(label) {
    closeSegment();  // section header is NOT in a data segment
    doc.rect(m, y, usableW, SECT_H).fillAndStroke('#FFF3CD', '#9A6700');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(10);
    doc.text(label, m + 6, y + 4, { width: usableW - 12, align: 'left', lineBreak: false });
    y += SECT_H;
  }

  // The page break every row writer uses. Re-lays the running heads in print
  // order, repeating the section strip so a section continued onto the next
  // page still carries its own heading above the column titles.
  function newPage() {
    finishPage();
    doc.addPage();
    drawTopHeader();
    if (curSection) drawSectionStrip(curSection);
    drawColHeader();
  }

  // Open a sale-type section. Needs room for the strip, the column titles and
  // at least one row, otherwise the two heads would strand at the page foot.
  function beginSection(label) {
    curSection = null;  // a break here must not repeat the section just closed
    if (y + SECT_H + HEAD_H + ROW_H > pageH - m - 12) {
      finishPage(); doc.addPage(); drawTopHeader();
    }
    curSection = label;
    drawSectionStrip(label);
    drawColHeader();
  }

  // Totals strip — full-width band used for both the per-state subtotal and
  // the closing grand total. Closes the current data segment first so the
  // column verticals never run through it (same rule as section headers).
  function drawTotalRow(label, qty, value, opts) {
    const strong = !!(opts && opts.strong);
    if (y + ROW_H + 4 > pageH - m - 12) newPage();
    closeSegment();
    doc.rect(m, y, usableW, ROW_H + 4)
       .fillAndStroke(strong ? '#FFF3CD' : '#F3F0EA', strong ? '#E0B020' : '#BBB');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(strong ? 10 : 9);
    doc.text(label, colX[1] + 4, y + 6, { width: colW[1] + colW[2] - 8, align: 'right', lineBreak: false });
    doc.text(fmtQty(qty),     colX[3] + 4, y + 6, { width: colW[3] - 8, align: 'right', lineBreak: false });
    doc.text(fmtMoney(value), colX[4] + 4, y + 6, { width: colW[4] - 8, align: 'right', lineBreak: false });
    y += ROW_H + 4;
  }

  function drawDataRow(it, idx) {
    doc.font('Helvetica').fontSize(9);
    const invoDisplay = it.invo_label || `${it.sale || ''} ${it.invo || ''}`.trim();
    const cells = [invoDisplay, it.trade_name || '', it.buyer_name || '',
                   fmtQty(it.qty), fmtMoney(it.value)];
    const aligns = ['center', 'left', 'left', 'right', 'right'];

    // One line per cell, so every row is the same height — see drawFittedCell
    // in report-formatters.js. This used to grow the row to whichever cell
    // wrapped worst, which left a taller band wherever one buyer had a long
    // trade name.
    const LINE_H = 12;
    const PAD_TOP = 4, PAD_BOT = 4;
    const rowH = LINE_H + PAD_TOP + PAD_BOT;

    if (y + rowH > pageH - m - 12) newPage();
    startSegment();
    if (idx % 2 === 1) doc.rect(m, y, usableW, rowH).fill('#F7F5F2');

    cells.forEach((v, ci) => {
      drawFittedCell(doc, v, colX[ci] + 4, y + PAD_TOP, colW[ci] - 8, {
        align: aligns[ci], base: 9,
        // Qty and value are the last two columns; they may not lose digits.
        floor: ci >= 3 ? 5 : 6,
      });
    });
    doc.moveTo(m, y + rowH).lineTo(m + usableW, y + rowH)
       .lineWidth(0.25).strokeColor('#CCC').stroke();
    y += rowH;
  }

  // Draw verticals (only inside data segments) + outer border for current page.
  function finishPage() {
    if (pageStartY === null || pageStartY === undefined) return;
    closeSegment();
    const top = pageStartY;
    const bottom = y;
    const segs = dataSegments[dataSegments.length - 1] || [];
    for (let ci = 0; ci < colW.length - 1; ci++) {
      const vx = colX[ci] + colW[ci];
      segs.forEach(s => {
        doc.moveTo(vx, s.top).lineTo(vx, s.bottom).lineWidth(0.3).strokeColor('#888').stroke();
      });
    }
    doc.rect(m, top, usableW, bottom - top).lineWidth(0.5).strokeColor('#444').stroke();
    pageStartY = null;
  }

  drawTopHeader();

  let gQty = 0, gValue = 0;
  let rowIdx = 0;
  groups.forEach(([state, items]) => {
    beginSection(state || 'OTHER');
    let sQty = 0, sValue = 0;
    items.forEach(it => {
      drawDataRow(it, rowIdx++);
      sQty += Number(it.qty) || 0;
      sValue += Number(it.value) || 0;
    });
    drawTotalRow(`${state || 'OTHER'} TOTAL`, sQty, sValue);
    gQty += sQty;
    gValue += sValue;
  });

  // Grand total belongs to no section — a break here must not reprint one.
  curSection = null;
  drawTotalRow('GRAND TOTAL', gQty, gValue, { strong: true });

  // What this register does NOT cover, if anything. Below the total, so the
  // money above it stays exactly what was invoiced, and outside any data
  // segment so the column verticals do not run through it.
  const cover = getCollectionCoverage(db, auctionId, rows);
  if (cover) {
    closeSegment();
    doc.font('Helvetica-Bold').fontSize(8.5);
    const lines = wrapText(doc, cover.text, usableW - 16);
    const boxH = lines.length * 11 + 10;
    if (y + boxH + 8 > pageH - m - 12) newPage();
    y += 6;
    doc.rect(m, y, usableW, boxH).fillAndStroke('#FFFBEB', '#FDE68A');
    doc.fillColor('#92400E').font('Helvetica-Bold').fontSize(8.5);
    lines.forEach((ln, i) => {
      doc.text(ln, m + 8, y + 5 + i * 11, { width: usableW - 16, align: 'left', lineBreak: false });
    });
    doc.fillColor('#000');
    y += boxH;
  }

  finishPage();

  return new Promise(resolve => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.end();
  });
}

// ════════════════════════════════════════════════════════════
// REPORT 3 — TRADE REPORT (XLSX + PDF, BUYERS LIST FOR VERIFICATION)
// ════════════════════════════════════════════════════════════
//
// Mirrors TRADE_REPORT.pdf. Per buyer-code in the auction:
//   SALE | BIDDER (short name) | TRADE NAME (firm) | BAG | QUANTITY | AMOUNT | INV.AMOUNT | CODE
// Grouped by state — INTER-STATE states first (alphabetically), the auction's
// own state and its local sales LAST — with subtotals:
//   - INTER-STATE SALES (within state)
//   - INTRA STATE SALES (within state)
//   - <state> STATE TOTAL
//   - GRAND TOTAL
// Plus a footer block with TOTAL ARRIVALS / WITHDRAWN / SOLD / NOT e-AUCTIONED
// counts and MAX/MIN/AVERAGE prices and COST OF CARDAMOM.

// State-group order for the Auction Report — INTER-STATE first, home state
// (the local sales) last, everything alphabetical inside each half.
//
// Grouping is by BUYER state, and the sale letter is derived from it: a buyer
// outside the auction's own state is 'I', everyone else 'L'. So the home-state
// group IS the local block and every other group is inter-state, which makes
// "inter-state before local" a question of where the home state sorts. It used
// to sort FIRST, so the report opened with the local block; the customer reads
// it the other way round — inter-state first, then local (I before L, the
// order the sale letters themselves fall in).
//
// Shared by the buyer-wise and invoice-wise builders so the two variants of
// the same report can never disagree about their own running order.
function sortReportStates(stateGroups, auctionState) {
  return [...stateGroups.entries()].sort(([a], [b]) => {
    // The home state is the local block: it goes last, whatever its name.
    const homeA = a === auctionState ? 1 : 0;
    const homeB = b === auctionState ? 1 : 0;
    if (homeA !== homeB) return homeA - homeB;
    return a.localeCompare(b);
  });
}

function getTradeReportData(db, auctionId, opts) {
  opts = opts || {};
  // Optional branch filter — when set, every per-buyer aggregate and the
  // stats footer restrict to lots from that branch.
  const branchFilter = String(opts.branch || '').trim();
  const auction = getAuctionHeader(db, auctionId);

  // One row per buyer code, summed across all lots.
  // INV.AMOUNT comes from the invoices table (sum of `tot` per buyer).
  // We join on buyers master to get state and full buyer info.
  //
  // Column mapping (matches user's data convention):
  //   TRADE NAME ← b.buyer1     (firm/trade name as user stores it —
  //                                "EMPEROR SPICES PRIVATE LIMITED",
  //                                "MAR TRADERS", "VARDHAN TRADING COMPANY")
  //   BIDDER     ← b.buyer / l.buyer (the buyer / proprietor short name, e.g.
  //                                "SALIM ASA", "TOMY AJT"). NOT b.sbl — that
  //                                column holds a spice-board / licence number
  //                                ("CS/M179/274/23-24") — and NOT the short code.
  //
  // Rows are ordered by BIDDER ascending — the ORDER BY repeats the same
  // COALESCE chain as the `bidder` alias so the printed column and the sort
  // key can never drift apart. Falls back to l.code so blank bidders keep a
  // stable place instead of clumping at the top.
  const rows = db.all(`
    SELECT
      l.code                                                  AS code,
      COALESCE(NULLIF(b.buyer, ''),
               NULLIF(l.buyer, ''),
               '')                                            AS bidder,
      COALESCE(b.buyer1, l.buyer1, '')                        AS trade_name,
      COALESCE(b.state,  '')                                  AS state,
      COALESCE(b.gstin,  '')                                  AS gstin,
      COALESCE(l.sale,   '')                                  AS lot_sale,
      SUM(l.bags)                                             AS bag,
      SUM(l.qty)                                              AS qty,
      SUM(l.amount)                                           AS amount
    FROM lots l
    LEFT JOIN buyers b
      ON UPPER(TRIM(b.code))  = UPPER(TRIM(l.code))
      OR UPPER(TRIM(b.buyer)) = UPPER(TRIM(l.buyer))
    WHERE l.auction_id = ?
      AND l.amount > 0
      ${branchFilter ? 'AND UPPER(TRIM(l.branch)) = UPPER(TRIM(?))' : ''}
    GROUP BY l.code, b.buyer, b.buyer1, b.state, b.gstin, l.sale
    ORDER BY UPPER(COALESCE(NULLIF(b.buyer, ''), NULLIF(l.buyer, ''), l.code)), l.code
  `, branchFilter ? [auctionId, branchFilter] : [auctionId]);

  // INV.AMOUNT is derived per buyer-row from the same components the sales
  // invoice uses, so the trade report reconciles with issued invoices even
  // before any invoice is generated. Formula (per buyer code):
  //   cardamomGunny = Σ amount + (Σ bags × gunny_rate)
  //   transport     = Σ qty × transport_rate                          (inter-state only, else 0)
  //   insurance     = ((cardamomGunny + cardamomGunny × gst_goods%) / 1000) × insurance_rate
  //                                                                    (inter-state only, else 0)
  //   GST           = (cardamomGunny + transport + insurance) × gst_goods%
  //   INV.AMOUNT    = round(cardamomGunny + transport + insurance + GST)  → nearest rupee
  const cfg           = _loadSettings(db);
  const gstGoods      = Number(cfg.gst_goods)  || 5;
  const gunnyRate     = Number(cfg.gunny_rate) || 165;
  // Inter-state transport / insurance rates (same config keys the sales
  // invoice uses for I-type sales).
  const transportRate = Number(cfg.transport)  || 2.5;
  const insuranceRate = Number(cfg.insurance)  || 0.75;

  // Stamp each buyer-row with a uniform sale code (I/L) then its INV.AMOUNT.
  const auctionState = String(auction.state || '').trim().toUpperCase();
  rows.forEach(r => {
    const buyerSt = String(r.state || '').trim().toUpperCase();
    // Inter-state if buyer state ≠ auction state. Empty buyer state defaults
    // to intra-state (matches the FoxPro fallback).
    r.sale = (buyerSt && buyerSt !== auctionState) ? 'I' : 'L';

    const isInter       = r.sale === 'I';
    const cardamomGunny = (Number(r.amount) || 0) + (Number(r.bag) || 0) * gunnyRate;
    const transport     = isInter ? (Number(r.qty) || 0) * transportRate : 0;
    const insurance     = isInter
      ? ((cardamomGunny + cardamomGunny * gstGoods / 100) / 1000) * insuranceRate
      : 0;
    const gst           = (cardamomGunny + transport + insurance) * gstGoods / 100;
    r.inv_amount = Math.round(cardamomGunny + transport + insurance + gst);
  });

  // Group by buyer-state (column on the report). Within each state, split into
  // inter-state vs intra-state sub-buckets for the section subtotals.
  const stateGroups = new Map();
  for (const r of rows) {
    const st = (r.state || '').trim().toUpperCase() || auctionState;
    if (!stateGroups.has(st)) stateGroups.set(st, { inter: [], intra: [] });
    if (r.sale === 'I') stateGroups.get(st).inter.push(r);
    else                stateGroups.get(st).intra.push(r);
  }
  // Inter-state states first, the home state's own local block last.
  const sortedStates = sortReportStates(stateGroups, auctionState);

  // Statistics for the footer — same branch filter applies.
  const stats = getTradeStats(db, auctionId, branchFilter);

  return { auction, sortedStates, stats };
}

// The Auction Report's footer block — TOTAL ARRIVALS / WITHDRAWN / SOLD /
// NOT e-AUCTIONED, plus MAX / MIN / AVERAGE price and COST OF CARDAMOM.
//
// Always computed from the LOTS, never from the rows above it. The footer
// describes the TRADE — what arrived, what sold, what it fetched — and that
// is the same answer whether the body of the report is listing buyers or
// invoices. Deriving it from the printed rows instead would make the
// invoice-wise variant under-report the trade for as long as any lot is
// still unbilled, which is precisely the state the report is read in.
function getTradeStats(db, auctionId, branchFilter) {
  branchFilter = String(branchFilter || '').trim();
  const allLots = db.all(
    `SELECT bags, qty, price, amount, code FROM lots WHERE auction_id = ?` +
      (branchFilter ? ' AND UPPER(TRIM(branch)) = UPPER(TRIM(?))' : ''),
    branchFilter ? [auctionId, branchFilter] : [auctionId]
  );
  // Lot state lives in `code`: 'WD' = withdrawn (pulled before sale), a real
  // buyer code = sold, '' = not auctioned. Withdrawal zeroes the amount, so a
  // WD lot would otherwise fall into NOT e-AUCTIONED below — pull it out first
  // so it lands in the WITHDRAWN bucket instead. (Same convention as the
  // SOLD/WD split in server.js.)
  const isWD = l => String(l.code || '').trim().toUpperCase() === 'WD';
  const withdrawn = allLots.filter(isWD);
  const sold = allLots.filter(l => !isWD(l) && Number(l.amount) > 0);
  const notSold = allLots.filter(l => !isWD(l) && !(Number(l.amount) > 0));
  const sumLots = (xs, k) => xs.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const stats = {
    arrivals_qty:  sumLots(allLots, 'qty'),
    arrivals_bags: sumLots(allLots, 'bags'),
    arrivals_lots: allLots.length,
    withdrawn_qty: sumLots(withdrawn, 'qty'),
    withdrawn_bags: sumLots(withdrawn, 'bags'),
    withdrawn_lots: withdrawn.length,
    sold_qty:      sumLots(sold, 'qty'),
    sold_bags:     sumLots(sold, 'bags'),
    sold_lots:     sold.length,
    not_qty:       sumLots(notSold, 'qty'),
    not_bags:      sumLots(notSold, 'bags'),
    not_lots:      notSold.length,
    cost:          sumLots(sold, 'amount'),
    max_price:     sold.length ? Math.max(...sold.map(l => Number(l.price) || 0)) : 0,
    min_price:     sold.length ? Math.min(...sold.map(l => Number(l.price) || 0)) : 0,
    avg_price:     0,
  };
  if (stats.sold_qty > 0) stats.avg_price = stats.cost / stats.sold_qty;
  return stats;
}

// ── AUCTION REPORT, INVOICE-WISE ─────────────────────────────────────────
// The same report, one row per INVOICE instead of one row per buyer code.
//
// Why it exists: the buyer-wise Auction Report is computed from the lots and
// DERIVES its INV.AMOUNT from the sales-invoice formula, so it can be read
// before a single invoice has been generated. That is its strength and its
// limit — the figure is an estimate of what the buyer will be billed, and it
// carries no invoice number, so it cannot be checked against the documents
// actually issued. This variant answers the other question: what has been
// BILLED, per document.
//
// Rows come from getCollectionRows — the Collection register's own row
// builder, reused whole rather than reimplemented. That is the point of
// "similar to Collection": the two reports list exactly the same set of
// documents and print the same number for each, so they can never disagree
// about what was invoiced. Everything Collection resolves comes with it —
// originals plus proformas nothing has been raised from yet, drafts dropped
// once shipped, and the proforma number substituted for the original wherever
// the buyer holds a draft.
//
// What changes from the buyer-wise report:
//   SALE column → INVO. The sale letter is already inside the printed invoice
//     label ("I 2009", "PI/L-8"), so the column set stays eight wide and the
//     renderer is shared rather than forked. The INTER/INTRA split still keys
//     on the sale type, but takes it from the INVOICE — the document's own
//     letter is what was billed, which is not always what the buyer's state
//     would imply (an operator can bill a neighbouring-state buyer Local).
//   AMOUNT / INV.AMOUNT are READ off the invoice (amount / tot) instead of
//     being recomputed, so they are the printed document's own figures.
//
// `opts.branch` is deliberately NOT honoured here: invoices carry no branch,
// so a branch filter could narrow the footer but not the rows, and the report
// would quietly describe two different populations at once.
function getInvoiceTradeReportData(db, auctionId, opts) {
  opts = opts || {};
  const auction = getAuctionHeader(db, auctionId);
  const auctionState = String(auction.state || '').trim().toUpperCase();

  const collRows = getCollectionRows(db, auctionId);
  const rows = collRows.map(r => ({
    // Printed in the first column, in place of the bare sale letter.
    invo_label:  r.invo_label || '',
    sale:        String(r.sale || '').trim().toUpperCase(),
    bidder:      r.buyer_name || '',
    trade_name:  r.trade_name || '',
    state:       r.buyer_state || '',
    bag:         Number(r.bag) || 0,
    qty:         Number(r.qty) || 0,
    amount:      Number(r.amount) || 0,
    inv_amount:  Number(r.value) || 0,
    code:        r.buyer_code || '',
    is_proforma: r.is_proforma ? 1 : 0,
  }));

  // Group by buyer state exactly as the buyer-wise report does — then split
  // each state into its inter- and intra-state documents, and run the groups
  // through the SAME order (inter-state first, home state last).
  const stateGroups = new Map();
  for (const r of rows) {
    const st = (r.state || '').trim().toUpperCase() || auctionState;
    if (!stateGroups.has(st)) stateGroups.set(st, { inter: [], intra: [] });
    if (r.sale === 'I') stateGroups.get(st).inter.push(r);
    else                stateGroups.get(st).intra.push(r);
  }
  const sortedStates = sortReportStates(stateGroups, auctionState);

  // Same shortfall note Collection carries, for the same reason: this report
  // can only list documents that exist, while the footer beneath it counts
  // every lot sold. Without the note the two read as a contradiction rather
  // than as billing still to do. Measured on the rows actually printed.
  const coverage = getCollectionCoverage(db, auctionId, rows,
    { sibling: 'The buyer-wise Auction Report' });

  return { auction, sortedStates, stats: getTradeStats(db, auctionId, ''), coverage };
}

async function tradeReportXlsx(db, auctionId, opts) {
  _loadDateFormat(db);
  // Two row sources, one renderer. The invoice-wise variant lists documents
  // instead of buyers, but the layout, grouping, subtotals and footer are the
  // report's identity — forking the renderer would let the two drift apart.
  // The only structural difference is the first column: SALE for the
  // buyer-wise report, INVO for the invoice-wise one (the sale letter already
  // rides inside the printed invoice label, so the column count is unchanged).
  const invoiceWise = !!(opts && opts.invoiceWise);
  const { auction, sortedStates, stats, coverage } = invoiceWise
    ? getInvoiceTradeReportData(db, auctionId, opts)
    : getTradeReportData(db, auctionId, opts);
  const col1Head  = invoiceWise ? 'INVO' : 'SALE';
  const col1Of    = r => (invoiceWise ? (r.invo_label || '') : r.sale);
  const title     = invoiceWise
    ? 'BUYERS LIST FOR VERIFICATION (INVOICE-WISE)'
    : 'BUYERS LIST FOR VERIFICATION';

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(invoiceWise ? 'AuctionReportInvoice' : 'AuctionReport');
  ws.columns = [
    // Wide enough for a prefixed proforma number ("PI/I-2009") in the
    // invoice-wise variant; autofitColumns() trims it back if nothing is.
    { width: invoiceWise ? 14 : 6 },   // SALE / INVO
    { width: 22 },  // BIDDER
    { width: 26 },  // TRADE NAME
    { width: 6 },   // BAG
    { width: 12 },  // QUANTITY
    { width: 16 },  // AMOUNT
    { width: 16 },  // INV.AMOUNT
    { width: 8 },   // CODE
  ];

  // Brand band: logo + company on left, "BUYERS LIST FOR VERIFICATION"
  // centered, trade meta on right. Replaces the previous text-only
  // 3-row merge that had no logo and showed `identity.name` only when
  // `company_name` was set (now reads `trade_name` via getCompanyHeader).
  const companyHeader = getCompanyHeader(db);
  const headerStartRow = writeXlsxCompanyHeader(wb, ws, companyHeader, {
    colCount: 8,
    title,
    metaLines: [
      `e-AUCTION No: ${auction.ano}`,
      `DATE: ${fmtDateDMY(auction.date)}`,
    ],
  });

  // Column-header row sits where the brand band reserved space.
  const head = ws.getRow(headerStartRow);
  [col1Head, 'BIDDER', 'TRADE NAME', 'BAG', 'QUANTITY', 'AMOUNT', 'INV.AMOUNT', 'CODE']
    .forEach((label, i) => { head.getCell(i + 1).value = label; });
  head.font = { bold: true };
  head.height = 20;
  head.eachCell(c => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8E4DD' } };
    c.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
    // Single-line headers — see the note on the Collection sheet above.
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false };
  });

  function emitRow(r) {
    const row = ws.addRow([
      col1Of(r),
      r.bidder || '',
      r.trade_name || '',
      Number(r.bag) || 0,
      Number(r.qty) || 0,
      Number(r.amount) || 0,
      Number(r.inv_amount) || 0,
      r.code || '',
    ]);
    row.getCell(4).alignment = { horizontal: 'right' };
    row.getCell(5).alignment = { horizontal: 'right' };
    row.getCell(5).numFmt = '#,##0.000';
    row.getCell(6).alignment = { horizontal: 'right' };
    row.getCell(6).numFmt = '#,##,##0.00';
    row.getCell(7).alignment = { horizontal: 'right' };
    row.getCell(7).numFmt = '#,##,##0.00';
  }

  function emitSubtotal(label, items) {
    const sumKey = k => items.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    const tot = ws.addRow([
      '', label, '',
      sumKey('bag'), sumKey('qty'), sumKey('amount'), '', '',
    ]);
    ws.mergeCells(`B${tot.number}:C${tot.number}`);
    tot.font = { bold: true };
    tot.getCell(5).numFmt = '#,##0.000';
    tot.getCell(6).numFmt = '#,##,##0.00';
    tot.eachCell((c) => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
      c.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
    });
    return { bag: sumKey('bag'), qty: sumKey('qty'), amount: sumKey('amount') };
  }

  let gBag = 0, gQty = 0, gAmt = 0;
  sortedStates.forEach(([state, group]) => {
    const stateRow = ws.addRow([state]);
    ws.mergeCells(`A${stateRow.number}:H${stateRow.number}`);
    stateRow.font = { bold: true, size: 11 };
    stateRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
    stateRow.alignment = { horizontal: 'left' };

    let stBag = 0, stQty = 0, stAmt = 0;
    if (group.inter.length) {
      group.inter.forEach(emitRow);
      const t = emitSubtotal('INTER-STATE SALES', group.inter);
      stBag += t.bag; stQty += t.qty; stAmt += t.amount;
    }
    if (group.intra.length) {
      group.intra.forEach(emitRow);
      const t = emitSubtotal('INTRA STATE SALES', group.intra);
      stBag += t.bag; stQty += t.qty; stAmt += t.amount;
    }
    // State total
    const stRow = ws.addRow(['', `${state} STATE TOTAL`, '', stBag, stQty, stAmt, '', '']);
    ws.mergeCells(`B${stRow.number}:C${stRow.number}`);
    stRow.font = { bold: true };
    stRow.getCell(5).numFmt = '#,##0.000';
    stRow.getCell(6).numFmt = '#,##,##0.00';
    stRow.eachCell((c) => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
      c.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
    });
    gBag += stBag; gQty += stQty; gAmt += stAmt;
  });

  // Grand total
  const grand = ws.addRow(['', 'GRAND TOTAL', '', gBag, gQty, gAmt, '', '']);
  ws.mergeCells(`B${grand.number}:C${grand.number}`);
  grand.font = { bold: true, size: 11 };
  grand.getCell(5).numFmt = '#,##0.000';
  grand.getCell(6).numFmt = '#,##,##0.00';
  grand.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF3CD' } };
    c.border = { top: { style: 'double' }, bottom: { style: 'double' } };
  });

  // What this register does NOT cover, if anything — invoice-wise only, and
  // below the total so the money above it stays exactly what was invoiced.
  // The footer that follows counts every lot sold, so without this the reader
  // is left to guess why the two do not meet. See getCollectionCoverage.
  if (coverage) {
    ws.addRow([]);
    const note = ws.addRow([coverage.text]);
    ws.mergeCells(`A${note.number}:H${note.number}`);
    note.font = { bold: true, size: 10, color: { argb: 'FF92400E' } };
    note.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
    note.height = 30;
    note.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
  }

  // ── Stats footer — two clean tabular blocks ──
  // Replaces the previous single-line prose rows ("TOTAL ARRIVALS Kgs. xxx
  // Bags. xxx Lot. xxx" packed into one merged cell) with proper tables
  // so values land in their own columns and align with the numeric data
  // above. The 8-column worksheet is partitioned:
  //   Block A (cols A–D): Quantity stats  | LABEL | Kgs | Bags | Lot |
  //   Block B (cols F–H): Price stats           | METRIC | Rs. |
  // A blank gutter column (E) separates the two blocks.
  ws.addRow([]);

  // Helper to set a cell — minimal repetition.
  const setCell = (rowNum, col, value, opts = {}) => {
    const c = ws.getCell(`${col}${rowNum}`);
    c.value = value;
    if (opts.font)      c.font = opts.font;
    if (opts.fill)      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
    if (opts.align)     c.alignment = opts.align;
    if (opts.numFmt)    c.numFmt = opts.numFmt;
    if (opts.border)    c.border = opts.border;
  };
  const HDR_FILL = 'FFE8E4DD';     // same as column-header strip above
  const HDR_FONT = { bold: true, size: 10 };
  const HDR_ALIGN = { horizontal: 'center', vertical: 'middle' };
  const HDR_BORDER = { top: { style: 'thin' }, bottom: { style: 'thin' } };
  const CELL_BORDER = { top: { style: 'hair' }, bottom: { style: 'hair' },
                        left: { style: 'hair' }, right: { style: 'hair' } };
  const NUM_ALIGN  = { horizontal: 'right', vertical: 'middle' };
  const TEXT_ALIGN = { horizontal: 'left',  vertical: 'middle' };

  // Block-A header row
  const aHdr = ws.addRow([]);
  setCell(aHdr.number, 'A', '',     { font: HDR_FONT, fill: HDR_FILL, align: HDR_ALIGN, border: HDR_BORDER });
  setCell(aHdr.number, 'B', 'Kgs',  { font: HDR_FONT, fill: HDR_FILL, align: HDR_ALIGN, border: HDR_BORDER });
  setCell(aHdr.number, 'C', 'Bags', { font: HDR_FONT, fill: HDR_FILL, align: HDR_ALIGN, border: HDR_BORDER });
  setCell(aHdr.number, 'D', 'Lot',  { font: HDR_FONT, fill: HDR_FILL, align: HDR_ALIGN, border: HDR_BORDER });
  // Block-B header (same row): price metrics
  setCell(aHdr.number, 'F', 'Metric', { font: HDR_FONT, fill: HDR_FILL, align: HDR_ALIGN, border: HDR_BORDER });
  setCell(aHdr.number, 'G', 'Rs.',    { font: HDR_FONT, fill: HDR_FILL, align: HDR_ALIGN, border: HDR_BORDER });
  ws.mergeCells(`G${aHdr.number}:H${aHdr.number}`);

  // Pair the four quantity rows with the four price rows side-by-side.
  const qtyStats = [
    ['TOTAL ARRIVALS', stats.arrivals_qty,  stats.arrivals_bags,  stats.arrivals_lots],
    ['WITHDRAWN',      stats.withdrawn_qty, stats.withdrawn_bags, stats.withdrawn_lots],
    ['SOLD',           stats.sold_qty,      stats.sold_bags,      stats.sold_lots],
    ['NOT e-AUCTIONED',    stats.not_qty,       stats.not_bags,       stats.not_lots],
  ];
  const priceStats = [
    ['MAXIMUM',          stats.max_price],
    ['MINIMUM',          stats.min_price],
    ['AVERAGE',          stats.avg_price],
    ['COST OF CARDAMOM', stats.cost],
  ];
  for (let i = 0; i < 4; i++) {
    const r = ws.addRow([]);
    const [lbl, kg, bg, lt] = qtyStats[i];
    setCell(r.number, 'A', lbl, { font: { bold: true }, align: TEXT_ALIGN, border: CELL_BORDER });
    setCell(r.number, 'B', Number(kg) || 0, { align: NUM_ALIGN, numFmt: '#,##0.000', border: CELL_BORDER });
    setCell(r.number, 'C', Number(bg) || 0, { align: NUM_ALIGN, numFmt: '#,##0',     border: CELL_BORDER });
    setCell(r.number, 'D', Number(lt) || 0, { align: NUM_ALIGN, numFmt: '#,##0',     border: CELL_BORDER });

    const [pLbl, pVal] = priceStats[i];
    setCell(r.number, 'F', pLbl, { font: { bold: true }, align: TEXT_ALIGN, border: CELL_BORDER });
    setCell(r.number, 'G', Number(pVal) || 0, { align: NUM_ALIGN, numFmt: '#,##,##0.00', border: CELL_BORDER });
    ws.mergeCells(`G${r.number}:H${r.number}`);
  }

  // Size every column to what was written — these two sheets build their own
  // worksheet rather than going through createExcelBuffer, so they were the
  // only XLSX exports left with hand-guessed widths.
  try { autofitColumns(ws); } catch (_) {}
  return wb.xlsx.writeBuffer();
}

async function tradeReportPdf(db, auctionId, opts) {
  _loadDateFormat(db);
  // See the note in tradeReportXlsx — same two row sources, same one renderer.
  const invoiceWise = !!(opts && opts.invoiceWise);
  const { auction, sortedStates, stats, coverage } = invoiceWise
    ? getInvoiceTradeReportData(db, auctionId, opts)
    : getTradeReportData(db, auctionId, opts);
  const col1Head = invoiceWise ? 'INVO' : 'SALE';
  const col1Of   = r => (invoiceWise ? (r.invo_label || '') : r.sale);
  const title    = invoiceWise
    ? 'BUYERS LIST FOR VERIFICATION (INVOICE-WISE)'
    : 'BUYERS LIST FOR VERIFICATION';

  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 18 });
  attachPdfkitWatermark(doc, db, 'reports');   // faint company logo — see pdf/watermark.js
  const buffers = [];
  doc.on('data', b => buffers.push(b));

  const m = 18;
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const usableW = pageW - m * 2;

  // Cols: SL.NO | SALE/INVO | BIDDER | TRADE NAME | BAG | QTY | AMOUNT | INV.AMOUNT | CODE
  //
  // ── Widths are MEASURED, not guessed ──────────────────────────────────
  // They used to be fixed fractions of the page, and they sized TRADE NAME
  // for names shorter than the customer's: "SPICEMANNA EVERGREEN EXPORTS
  // PRIVATE LIMITED" wants 228pt and was given 92, so it came out clipped to
  // "SPICEMANNA EVERGREEN EX…" — while AMOUNT and INV.AMOUNT each sat on
  // ~24pt of slack, sized for figures wider than any this trade prints.
  //
  // Every column is now measured once, over everything the report will
  // actually print — its own header, every data row, and the figures on the
  // subtotal / state-total / grand-total strips (which run wider than any
  // single row: one trade's bags total 1,473 where no lot exceeds 243).
  //
  // The figure columns then take exactly what they need and the two NAME
  // columns divide what is left. That is the priority rule renderTablePdf
  // already applies app-wide: text gives first, because only text can
  // ellipsize — a clipped figure is a wrong number, a shrunk name is still
  // the name. With the customer's four trades this fits every bidder and
  // every trade name in full, in both variants, with no ellipsis at all.
  //
  // Measured per report, not per page: a column that changed width from one
  // page to the next would be worse than a narrow one.
  const BASE = 8.5;           // the size drawDataRow starts at
  const TEXT_FLOOR = 6;       // …and the size it will shrink to before cutting
  const CELL_PAD = 8;         // 4pt each side, as every drawFittedCell call uses
  const measure = (v, size, font) => {
    doc.font(font || 'Helvetica').fontSize(size);
    return doc.widthOfString(String(v == null ? '' : v));
  };
  const widest = (vals, size, font) =>
    vals.reduce((mx, v) => Math.max(mx, measure(v, size, font)), 0);

  const allRows = [];
  sortedStates.forEach(([, g]) => { allRows.push(...g.inter, ...g.intra); });

  // The figures the total strips will print, in the bold face they print in.
  const totBag = [], totQty = [], totAmt = [];
  const pushTotals = (items) => {
    const sum = k => items.reduce((t, r) => t + (Number(r[k]) || 0), 0);
    totBag.push(String(sum('bag')));
    totQty.push(fmtQty(sum('qty')));
    totAmt.push(fmtMoney(sum('amount')));
  };
  sortedStates.forEach(([, g]) => {
    if (g.inter.length) pushTotals(g.inter);
    if (g.intra.length) pushTotals(g.intra);
    pushTotals([...g.inter, ...g.intra]);          // state total
  });
  pushTotals(allRows);                             // grand total

  // A column is never narrower than its own (bold) title, nor than the widest
  // value it holds. Total figures are measured at 10pt bold — the largest the
  // strips use — so a grand total never has to shrink either.
  // The +1 is not decoration: a column sized to EXACTLY its header width loses
  // the fraction to rounding below and the header itself comes back ellipsized
  // ("S.NO" → "S…."), which is a silly way to lose a title.
  //
  // Total figures are measured at BASE bold, not at the 10pt the grand-total
  // strip starts from. The strips print ONE row each and shrink to fit
  // (totalFig, floor 5pt); sizing a money column for its grand total at 10pt
  // cost ~13pt that all 250 data rows below it did not need — and that width
  // comes straight out of TRADE NAME, where it is the difference between a
  // firm's full name and a cut one. A grand total set a half-point smaller
  // than its heading is not a cost worth paying for that.
  const figNeed = (head, rowVals, totVals) => {
    const h = measure(head, BASE, 'Helvetica-Bold');
    const v = Math.max(widest(rowVals, BASE), widest(totVals || [], BASE, 'Helvetica-Bold'));
    // The +1 guards the HEADER only, and only where the header is what makes
    // the column its width — spending it on every column would take points
    // out of TRADE NAME for nothing.
    return Math.max(h + 1, v) + CELL_PAD;
  };
  // Defensive cap: a malformed invoice label or buyer code must not be able to
  // eat the page out from under the names.
  const cap = (v) => Math.min(v, usableW * 0.16);

  const figs = [
    { head: 'S.NO',       w: figNeed('S.NO', allRows.map((_, i) => String(i + 1))) },
    { head: col1Head,     w: cap(figNeed(col1Head, allRows.map(col1Of))) },
    { head: 'BAG',        w: figNeed('BAG',        allRows.map(r => String(r.bag || 0)), totBag) },
    { head: 'QUANTITY',   w: figNeed('QUANTITY',   allRows.map(r => fmtQty(r.qty)),      totQty) },
    { head: 'AMOUNT',     w: figNeed('AMOUNT',     allRows.map(r => fmtMoney(r.amount)), totAmt) },
    { head: 'INV.AMOUNT', w: figNeed('INV.AMOUNT', allRows.map(r => fmtMoney(r.inv_amount))) },
    { head: 'CODE',       w: cap(figNeed('CODE',   allRows.map(r => r.code || ''))) },
  ];
  // The width each figure column may never go below: its own header. The
  // header strip draws with fitText, which TRUNCATES rather than shrinks, so a
  // report that rescued the names by cutting "QUANTITY" to "QUANT…" would have
  // fixed nothing.
  figs.forEach(c => { c.min = measure(c.head, BASE, 'Helvetica-Bold') + 1 + CELL_PAD; });

  const hdrB  = measure('BIDDER', BASE, 'Helvetica-Bold');
  const rawB  = widest(allRows.map(r => r.bidder || ''), BASE);
  const rawT  = widest(allRows.map(r => r.trade_name || ''), BASE);

  // ── When the names are starved, the FIGURES give ──────────────────────
  // What the two names need to show in FULL at their smallest readable size,
  // plus a couple of points for the integer rounding below — without that
  // allowance the arithmetic lands a half-point short and cuts a name that
  // had all but fitted, which is exactly how the longest firm name in the
  // customer's trade 17 was still being clipped.
  const ROUND_ALLOW = 2;
  const nameNeed = (rawB + rawT) * TEXT_FLOOR / BASE + CELL_PAD * 2 + ROUND_ALLOW;
  let figSum = figs.reduce((t, c) => t + Math.ceil(c.w), 0);
  if (usableW - figSum < nameNeed) {
    // Take the shortfall from the figure columns, in proportion to the slack
    // each holds above its own header. A figure column may shrink; what it may
    // never do is drop a digit, and drawFittedCell takes figures down to 5pt
    // before it would (drawDataRow passes floor 5 for columns 4..7). A money
    // value set a point smaller is still exact — a firm name cut short is not.
    // This is the app's "text gives first" priority, applied after text has
    // already given everything it has.
    const slack = figs.reduce((t, c) => t + Math.max(0, c.w - c.min), 0);
    const take  = Math.min(slack, nameNeed - (usableW - figSum));
    if (take > 0 && slack > 0) {
      figs.forEach(c => { c.w -= take * Math.max(0, c.w - c.min) / slack; });
      figSum = figs.reduce((t, c) => t + Math.ceil(c.w), 0);
    }
  }

  // What the two name columns have to share, and what each wants at full size.
  const rest = Math.max(120, usableW - figSum);
  // The two name columns shrink TOGETHER, by one factor: `scale` is the
  // fraction of BASE at which both longest names fit side by side in what is
  // left. Capped at 1 — never set a name larger than the table around it —
  // and floored where drawFittedCell would start ellipsizing anyway, since
  // width bought below that buys nothing.
  //
  // Continuous on purpose. This started as three branches — both at full
  // size, else both at the 6pt floor, else share out — and one trade missed
  // the middle branch by a THIRD OF A POINT, fell into the last, and cut a
  // firm name that had all but fitted. A cliff that steep in a layout rule is
  // a bug waiting for the next customer's data.
  const scale = Math.max(TEXT_FLOOR / BASE,
                Math.min(1, (rest - CELL_PAD * 2) / Math.max(1, rawB + rawT)));
  const wBidder = Math.max(rawB * scale, hdrB) + CELL_PAD;

  // Round UP, never down: a column rounded down by a fraction of a point
  // ellipsizes the very value it was measured to hold. TRADE NAME is then
  // given what is genuinely LEFT, rather than its own rounded-up share minus
  // everyone else's rounding — that arithmetic quietly charged it the other
  // eight columns' round-ups (~4pt) on top of its own.
  // Round UP, never down: a column rounded down by a fraction of a point
  // ellipsizes the very value it was measured to hold. TRADE NAME then takes
  // what is genuinely LEFT — it is the column with the most to gain, and the
  // `rest` above was computed from these same integers, so it is not charged
  // the other columns' round-ups a second time.
  const f = figs.map(c => Math.max(1, Math.ceil(c.w)));
  const bW = Math.max(1, Math.ceil(wBidder));
  const colW = [
    f[0], f[1], bW,
    Math.max(40, usableW - figSum - bW),   // TRADE NAME
    f[2], f[3], f[4], f[5], f[6],
  ];
  const colX = [m];
  for (let i = 0; i < colW.length - 1; i++) colX.push(colX[i] + colW[i]);

  const ROW_H = 14;
  const HEAD_H = 18;
  const SECT_H = 16;
  let y;
  let pageStartY;
  let pageNum = 0;

  // Segment tracking — verticals only inside column-header + data-row regions,
  // never through full-width section headers, subtotal strips, state-total
  // strips, or the grand-total strip.
  const dataSegments = [];   // per-page list of {top, bottom} segments
  let curSegStart = null;

  function startSegment() { if (curSegStart === null) curSegStart = y; }
  function closeSegment() {
    if (curSegStart === null) return;
    if (y > curSegStart + 0.5) {
      const segs = dataSegments[dataSegments.length - 1];
      segs.push({ top: curSegStart, bottom: y });
    }
    curSegStart = null;
  }

  // Resolve company branding once (logo + name + address) for use across pages
  const companyHeader = getCompanyHeader(db);

  function drawTopHeader() {
    pageNum += 1;
    // Three-column brand band: company on left, "BUYERS LIST FOR VERIFICATION"
    // centered, trade meta right-aligned. Page number updates per page.
    const afterY = drawCompanyHeader(doc, companyHeader, {
      x: m, y: m, width: usableW,
      title,
      metaLines: [
        `e-AUCTION No: ${auction.ano}`,
        `Date: ${fmtDateDMY(auction.date)}`,
        `Page: ${pageNum}`,
      ],
    });
    y = afterY;
    pageStartY = y;
    dataSegments.push([]);
  }

  function drawColHeader() {
    const headTop = y;
    doc.rect(m, y, usableW, HEAD_H).fillAndStroke('#E8E4DD', '#444');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(8.5);
    const heads = ['S.NO', col1Head, 'BIDDER', 'TRADE NAME', 'BAG', 'QUANTITY', 'AMOUNT', 'INV.AMOUNT', 'CODE'];
    const aligns = ['center', 'center', 'left', 'left', 'center', 'right', 'right', 'right', 'center'];
    heads.forEach((h, i) => {
      doc.text(fitText(doc, h, colW[i] - 8), colX[i] + 4, y + 5, {
        width: colW[i] - 8, align: aligns[i], lineBreak: false,
      });
    });
    y += HEAD_H;
    curSegStart = headTop;
  }

  // Draws verticals + outer table border on the current page.
  function finishPage() {
    if (pageStartY === null || pageStartY === undefined) return;
    closeSegment();
    const top = pageStartY, bottom = y;
    // Draw verticals only inside data segments (header strip + lot rows)
    const segs = dataSegments[dataSegments.length - 1] || [];
    for (let ci = 0; ci < colW.length - 1; ci++) {
      const vx = colX[ci] + colW[ci];
      segs.forEach(s => {
        doc.moveTo(vx, s.top).lineTo(vx, s.bottom).lineWidth(0.3).strokeColor('#888').stroke();
      });
    }
    // Outer table border still spans the whole page table area
    doc.rect(m, top, usableW, bottom - top).lineWidth(0.5).strokeColor('#444').stroke();
    pageStartY = null;
  }

  function ensureRoom(needed) {
    if (y + needed > pageH - m - 12) {
      finishPage(); doc.addPage(); drawTopHeader(); drawColHeader();
    }
  }

  function drawStateRow(label) {
    ensureRoom(SECT_H + ROW_H);
    closeSegment();  // section header is NOT in a data segment
    doc.rect(m, y, usableW, SECT_H).fillAndStroke('#FFF3CD', '#9A6700');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(10);
    doc.text(label, m + 6, y + 4, { width: usableW - 12, align: 'left', lineBreak: false });
    y += SECT_H;
  }

  function drawDataRow(r, idx) {
    doc.font('Helvetica').fontSize(8.5);
    const cells = [
      String(idx + 1),         // SL.NO
      col1Of(r),               // SALE letter, or the printed invoice number
      r.bidder || '',
      r.trade_name || '',
      String(r.bag || 0),
      fmtQty(r.qty),
      fmtMoney(r.amount),
      fmtMoney(r.inv_amount),
      r.code || '',
    ];
    const aligns = ['center', 'center', 'left', 'left', 'center', 'right', 'right', 'right', 'center'];

    // One line per cell — uniform row height, nothing wrapped. The font gives
    // before the value does; see drawFittedCell in report-formatters.js.
    const LINE_H = 11;
    const PAD_TOP = 3, PAD_BOT = 3;
    const rowH = LINE_H + PAD_TOP + PAD_BOT;

    ensureRoom(rowH);
    startSegment();
    if (idx % 2 === 1) doc.rect(m, y, usableW, rowH).fill('#F7F5F2');

    cells.forEach((v, ci) => {
      drawFittedCell(doc, v, colX[ci] + 4, y + PAD_TOP, colW[ci] - 8, {
        align: aligns[ci], base: 8.5,
        // Columns 4..7 are bag / qty / amount / inv amount — figures, which
        // shrink further rather than lose digits.
        floor: (ci >= 4 && ci <= 7) ? 5 : 6,
      });
    });
    doc.moveTo(m, y + rowH).lineTo(m + usableW, y + rowH)
       .lineWidth(0.2).strokeColor('#CCC').stroke();
    y += rowH;
  }

  // A figure on a TOTAL strip can be wider than the column that holds it: BAG
  // is sized for a per-row bag count, and a four-digit trade total overflowed
  // it and came out truncated to "1…" — a digit short of the real figure, with
  // nothing to say so. Figures shrink to fit rather than lose digits, which is
  // the rule the data rows already follow (drawFittedCell, and the app-wide
  // export rule behind it). fitText stays for the LABELS, where ellipsizing a
  // word is the right answer.
  const totalFig = (v, ci, ty, size) =>
    drawFittedCell(doc, v, colX[ci] + 4, ty, colW[ci] - 8, {
      align: ci === 4 ? 'center' : 'right',
      font: 'Helvetica-Bold', base: size, floor: 5,
    });

  function drawSubtotal(label, items, color) {
    ensureRoom(ROW_H + 2);
    closeSegment();  // subtotal strip is NOT in a data segment
    doc.rect(m, y, usableW, ROW_H + 2).fillAndStroke(color || '#E6F4EA', '#5A8F62');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(9);
    const sum = k => items.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    // Label spans SL.NO + SALE + BIDDER + TRADE NAME (cols 0..3)
    const labelW = colW[0] + colW[1] + colW[2] + colW[3] - 8;
    doc.text(fitText(doc, label, labelW), colX[0] + 4, y + 4, {
      width: labelW, align: 'left', lineBreak: false,
    });
    totalFig(String(sum('bag')),      4, y + 4, 9);
    totalFig(fmtQty(sum('qty')),      5, y + 4, 9);
    totalFig(fmtMoney(sum('amount')), 6, y + 4, 9);
    y += ROW_H + 2;
    return { bag: sum('bag'), qty: sum('qty'), amount: sum('amount') };
  }

  drawTopHeader();
  drawColHeader();

  let gBag = 0, gQty = 0, gAmt = 0;
  sortedStates.forEach(([state, group]) => {
    drawStateRow(state);
    // Serial number (and zebra striping) restart at the beginning of each
    // state so the rows count Tamil Nadu 1..N independently of Kerala 1..M.
    let rowIdx = 0;
    let stBag = 0, stQty = 0, stAmt = 0;
    if (group.inter.length) {
      group.inter.forEach(r => drawDataRow(r, rowIdx++));
      const t = drawSubtotal('INTER-STATE SALES', group.inter, '#E6F4EA');
      stBag += t.bag; stQty += t.qty; stAmt += t.amount;
    }
    if (group.intra.length) {
      group.intra.forEach(r => drawDataRow(r, rowIdx++));
      const t = drawSubtotal('INTRA STATE SALES', group.intra, '#E6F4EA');
      stBag += t.bag; stQty += t.qty; stAmt += t.amount;
    }
    // State total (use a slightly different colour) — also full-width strip,
    // so close the data segment first.
    ensureRoom(ROW_H + 2);
    closeSegment();
    doc.rect(m, y, usableW, ROW_H + 2).fillAndStroke('#FFF3CD', '#9A6700');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(9);
    const stLabelW = colW[0] + colW[1] + colW[2] + colW[3] - 8;
    doc.text(fitText(doc, `${state} STATE TOTAL`, stLabelW), colX[0] + 4, y + 4, {
      width: stLabelW, align: 'left', lineBreak: false,
    });
    totalFig(String(stBag),   4, y + 4, 9);
    totalFig(fmtQty(stQty),   5, y + 4, 9);
    totalFig(fmtMoney(stAmt), 6, y + 4, 9);
    y += ROW_H + 2;
    gBag += stBag; gQty += stQty; gAmt += stAmt;
  });

  // Grand total — full-width strip, so close segment first
  ensureRoom(ROW_H + 4);
  closeSegment();
  doc.rect(m, y, usableW, ROW_H + 4).fillAndStroke('#FFF3CD', '#7A4400');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(10);
  const gtLabelW = colW[0] + colW[1] + colW[2] + colW[3] - 8;
  doc.text(fitText(doc, 'GRAND TOTAL', gtLabelW), colX[0] + 4, y + 5, {
    width: gtLabelW, align: 'left', lineBreak: false,
  });
  totalFig(String(gBag),   4, y + 5, 10);
  totalFig(fmtQty(gQty),   5, y + 5, 10);
  totalFig(fmtMoney(gAmt), 6, y + 5, 10);
  y += ROW_H + 4;

  finishPage();

  // ── What this register does NOT cover (invoice-wise only) ──────
  // Sits between the grand total and the footer for a reason: the total above
  // is what was invoiced, the footer below counts every lot sold, and this is
  // the sentence that explains the gap between them. Collection carries the
  // same note for the same reason — see getCollectionCoverage.
  if (coverage) {
    doc.font('Helvetica-Bold').fontSize(8.5);
    const noteW = usableW - 16;
    const noteH = doc.heightOfString(coverage.text, { width: noteW }) + 12;
    if (y + 10 + noteH > pageH - m) { doc.addPage(); y = m; }
    y += 10;
    doc.rect(m, y, usableW, noteH).fillAndStroke('#FFFBEB', '#F59E0B');
    doc.fillColor('#92400E')
       .text(coverage.text, m + 8, y + 6, { width: noteW, align: 'left' });
    y += noteH;
  }

  // ── Footer: stats summary as two clean tables ──────────────────
  // Left  table — INVENTORY: STATUS | KGS | BAGS | LOTS  (4 rows)
  // Right table — PRICE STATS: METRIC | RS              (3 rows)
  // Bottom — COST OF CARDAMOM full-width, prominent.
  const FOOT_GAP        = 16;
  const FOOT_HEAD_H     = 18;
  const FOOT_ROW_H      = 16;
  const FOOT_COST_H     = 20;
  const FOOT_BLOCK_H    = FOOT_HEAD_H + FOOT_ROW_H * 4 + FOOT_COST_H + 8;

  if (y + FOOT_GAP + FOOT_BLOCK_H > pageH - m) { doc.addPage(); y = m; }
  y += FOOT_GAP;

  // Left & right tables share the page width with a small gutter
  const gutter = 12;
  const leftW  = Math.floor((usableW - gutter) * 0.62);
  const rightW = usableW - gutter - leftW;
  const leftX  = m;
  const rightX = m + leftW + gutter;

  // Left INVENTORY table: STATUS (45%) | KGS (22%) | BAGS (16%) | LOTS (17%)
  const lcW = [
    Math.floor(leftW * 0.45),
    Math.floor(leftW * 0.22),
    Math.floor(leftW * 0.16),
    0,
  ];
  lcW[3] = leftW - lcW[0] - lcW[1] - lcW[2];
  const lcX = [leftX];
  for (let i = 0; i < lcW.length - 1; i++) lcX.push(lcX[i] + lcW[i]);

  // Header strip
  doc.rect(leftX, y, leftW, FOOT_HEAD_H).fillAndStroke('#E8E4DD', '#444');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(9);
  ['STATUS', 'KGS', 'BAGS', 'LOTS'].forEach((h, i) => {
    const align = i === 0 ? 'left' : (i === 1 ? 'right' : 'center');
    doc.text(h, lcX[i] + 6, y + 5, { width: lcW[i] - 12, align, lineBreak: false });
  });
  let ly = y + FOOT_HEAD_H;

  function leftRow(label, kgs, bags, lots, idx) {
    if (idx % 2 === 1) doc.rect(leftX, ly, leftW, FOOT_ROW_H).fill('#F7F5F2');
    doc.fillColor('#000').font('Helvetica').fontSize(9);
    doc.text(label, lcX[0] + 6, ly + 4, { width: lcW[0] - 12, align: 'left', lineBreak: false });
    doc.text(kgs,   lcX[1] + 6, ly + 4, { width: lcW[1] - 12, align: 'right', lineBreak: false });
    doc.text(bags,  lcX[2] + 6, ly + 4, { width: lcW[2] - 12, align: 'center', lineBreak: false });
    doc.text(lots,  lcX[3] + 6, ly + 4, { width: lcW[3] - 12, align: 'center', lineBreak: false });
    doc.moveTo(leftX, ly + FOOT_ROW_H).lineTo(leftX + leftW, ly + FOOT_ROW_H)
       .lineWidth(0.25).strokeColor('#CCC').stroke();
    ly += FOOT_ROW_H;
  }
  leftRow('TOTAL ARRIVALS',  fmtQty(stats.arrivals_qty),  String(stats.arrivals_bags), String(stats.arrivals_lots), 0);
  leftRow('WITHDRAWN',       fmtQty(stats.withdrawn_qty), String(stats.withdrawn_bags), String(stats.withdrawn_lots), 1);
  leftRow('SOLD',            fmtQty(stats.sold_qty),      String(stats.sold_bags),     String(stats.sold_lots), 2);
  leftRow('NOT e-AUCTIONED',     fmtQty(stats.not_qty),       String(stats.not_bags),      String(stats.not_lots), 3);

  // Vertical column separators inside the left table
  for (let ci = 0; ci < lcW.length - 1; ci++) {
    const vx = lcX[ci] + lcW[ci];
    doc.moveTo(vx, y).lineTo(vx, ly).lineWidth(0.3).strokeColor('#888').stroke();
  }
  doc.rect(leftX, y, leftW, ly - y).lineWidth(0.5).strokeColor('#444').stroke();

  // Right PRICE STATS table: METRIC (50%) | RS (50%)
  const rcW = [Math.floor(rightW * 0.5), 0];
  rcW[1] = rightW - rcW[0];
  const rcX = [rightX, rightX + rcW[0]];

  doc.rect(rightX, y, rightW, FOOT_HEAD_H).fillAndStroke('#E8E4DD', '#444');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(9);
  doc.text('PRICE',  rcX[0] + 6, y + 5, { width: rcW[0] - 12, align: 'left',  lineBreak: false });
  doc.text('Rs.',    rcX[1] + 6, y + 5, { width: rcW[1] - 12, align: 'right', lineBreak: false });
  let ry2 = y + FOOT_HEAD_H;

  function priceRow(label, val, idx) {
    if (idx % 2 === 1) doc.rect(rightX, ry2, rightW, FOOT_ROW_H).fill('#F7F5F2');
    doc.fillColor('#000').font('Helvetica').fontSize(9);
    doc.text(label, rcX[0] + 6, ry2 + 4, { width: rcW[0] - 12, align: 'left',  lineBreak: false });
    doc.text(val,   rcX[1] + 6, ry2 + 4, { width: rcW[1] - 12, align: 'right', lineBreak: false });
    doc.moveTo(rightX, ry2 + FOOT_ROW_H).lineTo(rightX + rightW, ry2 + FOOT_ROW_H)
       .lineWidth(0.25).strokeColor('#CCC').stroke();
    ry2 += FOOT_ROW_H;
  }
  priceRow('MAXIMUM', fmtMoney(stats.max_price), 0);
  priceRow('MINIMUM', fmtMoney(stats.min_price), 1);
  priceRow('AVERAGE', fmtMoney(stats.avg_price), 2);
  // Pad with empty row so right table aligns with left's 4 rows
  if (ry2 < ly) {
    doc.rect(rightX, ry2, rightW, ly - ry2).fill('#F7F5F2');
    ry2 = ly;
  }

  // Verticals + outer for right table
  for (let ci = 0; ci < rcW.length - 1; ci++) {
    const vx = rcX[ci] + rcW[ci];
    doc.moveTo(vx, y).lineTo(vx, ry2).lineWidth(0.3).strokeColor('#888').stroke();
  }
  doc.rect(rightX, y, rightW, ry2 - y).lineWidth(0.5).strokeColor('#444').stroke();

  y = Math.max(ly, ry2) + 8;

  // Cost of cardamom — full-width prominent strip
  doc.rect(m, y, usableW, FOOT_COST_H).fillAndStroke('#FFF3CD', '#9A6700');
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(11);
  doc.text('COST OF CARDAMOM', m + 8, y + 5, { width: usableW * 0.55, align: 'left', lineBreak: false });
  doc.text(`Rs. ${fmtMoney(stats.cost)}`, m + usableW * 0.55, y + 5, {
    width: usableW * 0.45 - 8, align: 'right', lineBreak: false,
  });
  y += FOOT_COST_H;

  return new Promise(resolve => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.end();
  });
}

module.exports = {
  // Lot slip — PDF only (XLSX stays in exports.js)
  lotSlipPdf,
  // Lot buyer / lot name — carbon-copy PDF (XLSX stays in exports.js)
  lotBuyerPdf,
  lotNamePdf,
  // Collection — both formats
  collectionXlsx,
  collectionPdf,
  // Payments → Receipts (invoice-wise money due from buyers)
  getReceiptRows,
  receiptsXlsx,
  receiptPdf,
  receiptsPdfForRows,
  // Trade report — both formats. `opts.invoiceWise` switches both renderers
  // from the buyer-wise rows (from the lots) to the invoice-wise ones (the
  // documents issued) — see getInvoiceTradeReportData.
  tradeReportXlsx,
  tradeReportPdf,
  // Row builders, exposed so tests can assert the two registers agree without
  // parsing a workbook back out again.
  __test: { getCollectionRows, getCollectionCoverage, getTradeStats,
            getTradeReportData, getInvoiceTradeReportData },
};
