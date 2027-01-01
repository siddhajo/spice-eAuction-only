/**
 * exports-pdf.js — PDF versions of all XLSX exports
 * Column structures match exports.js exactly, rendered as landscape A4 tables
 *
 * Three exports use specialized renderers (in auction-reports.js) instead of
 * the generic table renderer because their layouts don't fit a flat grid:
 *   - lot_slip      → carbon-copy slip with empty PRICE column
 *   - collection    → invoice register grouped by buyer state
 *   - trade_report  → BUYERS LIST FOR VERIFICATION with state subtotals
 *
 * Full File is too wide (27 columns) to render usably in PDF — that one is
 * XLSX-only. The dispatcher returns null for full_file PDFs; callers should
 * not request that combination, but if they do, the server returns an error.
 */

const PDFDocument = require('pdfkit');
const auctionReports = require('./auction-reports');
// Faint company-logo watermark shared by every PDF renderer in the app.
const { attachPdfkitWatermark, attachPdfkitWatermarkPath } = require('./pdf/watermark');
// The Disbursement Register's rows and columns are built ONCE, in exports.js,
// and used by both renderings — see planterDisbursementRows there for why the
// figures are read off the lot rather than recomputed. Safe as a top-level
// require: exports.js does not require this module back.
const {
  planterDisbursementRows, PLANTER_DISB_COLS, PLANTER_DISB_TOTAL_KEYS,
  dealerDisbursementRows,  DEALER_DISB_COLS,  DEALER_DISB_TOTAL_KEYS,
  tharaiListData,
  resolveTharaiBasis,
  checklistVisibleCols,
  lotVerificationData,  LOT_VERIF_COLS,  LOT_VERIF_TOTAL_KEYS,
  lotVerification2Data, LOT_VERIF2_COLS, LOT_VERIF2_TOTAL_KEYS,
  // Only the total keys are shared with the spreadsheet: the PDF prints the
  // Journals screen's own column labels (see COLS.sales_journal), but the two
  // must foot the same set of columns.
  SALES_JOURNAL_TOTAL_KEYS,
} = require('./exports');
const {
  fmtMoney, fmtQty, fmtPrice, fmtIndian,
  getCompanyHeader, drawCompanyHeader,
  formatDateForDisplay, fitText, drawFittedCell,
} = require('./report-formatters');

// `fitText` — the ellipsizing truncator every table cell here draws through —
// now lives in report-formatters.js and is imported above. A byte-identical
// second copy used to sit at this spot; once the shared one was imported the
// leftover made this file a duplicate `function fitText` declaration, which is
// a SyntaxError in module scope and stopped server.js from booting at all.
// Do not reintroduce a local copy.

// Wrap `text` into one or more lines fitting maxWidth. Breaks on word
// boundaries; falls back to character-level break for tokens wider than the
// column. Returns at least one line. Caller must set font/size on doc first.
function wrapText(doc, text, maxWidth) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return [''];
  if (doc.widthOfString(s) <= maxWidth) return [s];
  const words = s.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const probe = cur ? cur + ' ' + w : w;
    if (doc.widthOfString(probe) <= maxWidth) { cur = probe; continue; }
    if (cur) { lines.push(cur); cur = ''; }
    if (doc.widthOfString(w) > maxWidth) {
      let chunk = '';
      for (const ch of w) {
        if (doc.widthOfString(chunk + ch) <= maxWidth) chunk += ch;
        else { if (chunk) lines.push(chunk); chunk = ch; }
      }
      cur = chunk;
    } else {
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

// Preprocess rows for the table renderer.
// Options:
//   serialKey:    column key under which the per-row serial number should be
//                 stored. If set, every data row gets a sequential number.
//   groupByKey:   if set, rows are grouped by this field (preserving the
//                 caller's existing order *within* each group — caller is
//                 responsible for sorting beforehand if a particular group
//                 order is desired). Each group gets:
//                   - serials restart from 1 within the group
//                   - a subtotal row (sumKeys, marked _isSubtotal) appended
//                     after the last row of the group
//   subtotalKeys: list of numeric keys to sum into the subtotal row
//   subtotalLabelKey: key under which to put the subtotal label
//                     (e.g. "ABUDUL BASITH SUBTOTAL")
// `groupLabelKey` splits "what identifies a group" from "what the subtotal row
// is captioned with". Needed when the grouping key is a composite that must not
// be printed — e.g. the Dealer List groups on name+GSTIN (two dealers can share
// a name) but the subtotal must read "ACME TRADERS TOTAL", not "ACME|33AAA…".
// `subtotalRow: false` keeps the per-group SERIAL numbering but emits no
// subtotal row at all — the Dealer Lists want the dealer numbered once without
// a "<NAME> TOTAL" line closing the block. With no subtotal row to carry it,
// the serial moves onto the group's FIRST data row.
function preprocessRows(rows, opts) {
  const { serialKey, groupByKey, subtotalKeys = [], subtotalLabelKey, groupLabelKey,
          subtotalRow = true } = opts || {};
  if (!groupByKey) {
    // Simple serial numbering, no grouping.
    if (!serialKey) return rows.slice();
    return rows.map((r, i) => ({ ...r, [serialKey]: String(i + 1) }));
  }
  // Group while preserving caller's order. Caller should sort by groupByKey
  // first if they want all rows of one name to appear together.
  // Serial numbering: each unique group gets ONE serial number, placed on
  // the subtotal row (or, without one, on the group's first row). Every other
  // row of the group leaves the serial column blank.
  const out = [];
  let curKey = null;
  let curGroup = [];
  let groupNo = 0;
  function flushSubtotal() {
    if (!curGroup.length) return;
    if (!subtotalRow) return;
    const sub = { _isSubtotal: true };
    subtotalKeys.forEach(k => {
      sub[k] = curGroup.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    });
    if (subtotalLabelKey) {
      const label = groupLabelKey ? (curGroup[0] || {})[groupLabelKey] : curKey;
      sub[subtotalLabelKey] = `${label || ''} TOTAL`;
    }
    if (serialKey) sub[serialKey] = String(groupNo);
    out.push(sub);
  }
  rows.forEach((r) => {
    const k = r[groupByKey] || '';
    if (k !== curKey) {
      if (curKey !== null) flushSubtotal();
      curKey = k;
      curGroup = [];
      groupNo += 1;
    }
    curGroup.push(r);
    const stamped = { ...r };
    // Blank on per-row entries — unless there's no subtotal row to carry the
    // group serial, in which case the group's first row takes it.
    if (serialKey) stamped[serialKey] = (!subtotalRow && curGroup.length === 1) ? String(groupNo) : '';
    out.push(stamped);
  });
  if (curKey !== null) flushSubtotal();
  return out;
}

// ── Generic table-to-PDF renderer ───────────────────────────
// `autofit` defaults ON — see PDF_NO_AUTOFIT. Pass `false` explicitly for a
// table whose column widths are prescribed rather than chosen.
function renderTablePdf({ title, subtitle, columns, rows, totals, layout, companyHeader, summary,
                          autofit = true }) {
  // layout: 'portrait' (default) or 'landscape'. All exports default to
  // portrait per user preference. Override per-type via PDF_LAYOUT below
  // if a specific report ever needs landscape (e.g. very wide column sets).
  const pageLayout = layout === 'landscape' ? 'landscape' : 'portrait';
  const doc = new PDFDocument({ size: 'A4', layout: pageLayout, margin: 24 });
  // Faint company-logo watermark, from the header this renderer is already
  // handed — one call covers every generic table export. Stamped OVER the
  // finished page, which on this renderer is the whole point: the zebra row
  // fill and the header/subtotal bands are opaque, so a mark drawn underneath
  // showed up only in the unshaded gaps. The density travels in the header too
  // (watermarkOpacity) — see pdf/watermark.js.
  attachPdfkitWatermarkPath(doc, (companyHeader || {}).watermarkPath,
                                 (companyHeader || {}).watermarkOpacity);
  const buffers = [];
  doc.on('data', b => buffers.push(b));

  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const m = 24;
  const usableW = pageW - m * 2;

  const MIN_COL = 22;
  let colWidths;
  if (autofit && rows.length) {
    // ── Content-aware autofit ──
    // Measure the header + a sample of each column's cell strings at the body
    // font, size every column to its widest value (clamped), then scale the
    // set to exactly fill usableW. Keeps numbers on one line at full size and
    // stops text columns from cramping — a tidier, better-balanced table.
    const SAMPLE = Math.min(rows.length, 400);
    const CELL_PAD = 10;            // 3+3 text inset + a little breathing room
    const maxColW = usableW * 0.35; // no single column may hog the page
    const measured = columns.map((c) => {
      doc.font('Helvetica-Bold').fontSize(8);
      let w = doc.widthOfString(String(c.header || ''));
      doc.font('Helvetica').fontSize(8);
      for (let r = 0; r < SAMPLE; r++) {
        const row = rows[r];
        if (!row || row._isSection) continue;
        const v = row[c.key];
        if (v == null || v === '') continue;
        const cw = doc.widthOfString(String(v));
        if (cw > w) w = cw;
      }
      return Math.min(maxColW, Math.max(MIN_COL, w + CELL_PAD));
    });
    const sum = measured.reduce((s, w) => s + w, 0);
    if (sum <= usableW) {
      // Distribute the slack proportionally so the table fills the page width.
      const slack = usableW - sum;
      colWidths = measured.map(w => w + slack * (w / sum));
    } else {
      // Too wide for the page. Since nothing wraps any more, the excess has
      // to come out of some column — and it must not come out of the figures.
      // A number can only shrink its type, never be ellipsized, so squeezing
      // a money column just makes the figures unreadable. Text columns CAN
      // ellipsize, so they give first, down to MIN_TEXT_COL. Only if that
      // still isn't enough does the whole set scale.
      const MIN_TEXT_COL = 46;
      let excess = sum - usableW;
      colWidths = measured.slice();
      const givers = [];
      columns.forEach((c, i) => {
        if (!isNumericCol(c) && measured[i] > MIN_TEXT_COL) givers.push(i);
      });
      const pool = givers.reduce((s, i) => s + (measured[i] - MIN_TEXT_COL), 0);
      if (pool > 0) {
        const take = Math.min(excess, pool);
        for (const i of givers) colWidths[i] -= take * ((measured[i] - MIN_TEXT_COL) / pool);
        excess -= take;
      }
      if (excess > 0) {
        const rest = colWidths.reduce((s, w) => s + w, 0);
        const scale = usableW / rest;
        colWidths = colWidths.map(w => w * scale);
      }
    }
  } else {
    // Column widths proportional to exports.js width weights.
    // Scale so the sum matches usableW; enforce a small min and rescale.
    const totalWeight = columns.reduce((s, c) => s + (c.width || 12), 0);
    colWidths = columns.map(c => (c.width || 12) / totalWeight * usableW);
    // Bump narrow columns to MIN_COL, shrink wider cols proportionally to compensate
    const deficit = colWidths.reduce((s, w) => s + Math.max(0, MIN_COL - w), 0);
    if (deficit > 0) {
      const donatePool = colWidths.reduce((s, w) => s + Math.max(0, w - MIN_COL), 0);
      if (donatePool > 0) {
        colWidths = colWidths.map(w => {
          if (w < MIN_COL) return MIN_COL;
          const share = (w - MIN_COL) / donatePool;
          return w - deficit * share;
        });
      }
    }
  }
  colWidths = colWidths.map(w => Math.max(MIN_COL, Math.floor(w)));
  // Final correction so widths sum exactly to usableW
  const diff = usableW - colWidths.reduce((s, w) => s + w, 0);
  colWidths[colWidths.length - 1] = Math.max(MIN_COL, colWidths[colWidths.length - 1] + diff);

  const colX = [m];
  for (let i = 0; i < colWidths.length - 1; i++) colX.push(colX[i] + colWidths[i]);

  const ROW_H = 13;
  const HEAD_H = 16;
  let y;

  function isNumericCol(col) {
    const h = (col.header || '').toUpperCase();
    // COMMN / SAMP / INCL / SALE COST are the Disbursement Register's money
    // columns. Without them the cells still format as rupees (fmtCell treats
    // any number that way) but would sit LEFT-aligned in a table of
    // right-aligned figures.
    return /^(QTY|GROSS QTY|BAG|BAGS|PRICE|RATE|AMOUNT|BILL AMOUNT|BILL AMT|PURCHASE|PQTY|PRATE|PURAMT|CGST|SGST|IGST|GST|TCS|TOTAL|DISCOUNT|PAYABLE|ADVANCE|BALANCE|LITRE|LOTS|TDS|ASSESS_VALUE|VALUE|COST|SALE COST|NET|GUNNY|TRANSPORT|INSURANCE|CARDAMOM|CARDAMOM_COST|GUNNY_COST|ROUND|BILAMT|BILLAMOUNT|REFUND|COM|COMMN|SAMP|INCL|COMMISSION|DIST \(KM\)|DISTANCE|KM)$/.test(h);
  }

  function fmtCell(val, col) {
    if (val === null || val === undefined || val === '') return '';
    const h = (col.header || '').toUpperCase();
    // LOT must always render as text — values like '001' or '12A' lose
    // meaning if coerced through Number formatting. Stringify and bail
    // before any numeric branch can rewrite the value.
    if (h === 'LOT') return String(val);
    if (typeof val === 'number') {
      // Kilos / pure quantities: 3 decimals, Indian commas (1,100.000)
      if (h === 'QTY' || h === 'GROSS QTY' || h === 'PQTY' || h === 'LITRE' || h === 'KILOS' || h === 'QUANTITY') {
        return fmtQty(val);
      }
      // Bag counts and other non-decimal integers stay plain
      if (Number.isInteger(val) && (h === 'BAG' || h === 'BAGS' || h === 'LOTS')) {
        return String(val);
      }
      // Road distance, in kilometres — not money. Falling through to the
      // rupee branch below printed "70.00", which reads like an amount in a
      // table that already has one. The route table holds whole kilometres
      // and the Sales Invoice screen prints Number(v), so match that: whole
      // numbers plain, and a fractional route (if one is ever entered) kept
      // rather than silently rounded.
      if (h === 'DIST (KM)' || h === 'DISTANCE' || h === 'KM') {
        return String(Number(val));
      }
      // Everything else numeric is treated as rupees: 2 decimals, Indian commas.
      return fmtMoney(val);
    }
    return String(val);
  }

  // Track the top-Y of the table on each page so we can draw vertical column
  // separators (only inside data-row regions) and an outer border (around the
  // whole table including the totals strip) once the body section closes.
  // Without verticals, columns with right-aligned numbers next to left-aligned
  // text columns look jammed (e.g. PRICE 2163 right-edge sitting next to CODE
  // RSH left-edge). Without borders the table edges look ragged.
  let pageTableTop = null;
  // Y-bands of full-width section-banner rows on the current page. Column
  // verticals skip these so a party header (e.g. "ANKIT SPICES — GSTIN…")
  // reads as one clean banner instead of being chopped into cells. Reset
  // per page in drawHeader. Empty for every report that has no _isSection
  // rows, so the segmented draw below collapses to a single full-height line.
  let sectionBands = [];

  // Draw verticals through the data-row region only (header + rows), without
  // closing the outer border. Caller must still draw the outer border later.
  function drawDataVerticals() {
    if (pageTableTop === null) return;
    const top = pageTableTop, bottom = y;
    const bands = sectionBands.slice().sort((a, b) => a.top - b.top);
    for (let ci = 0; ci < colWidths.length - 1; ci++) {
      const vx = colX[ci] + colWidths[ci];
      // Draw in segments, skipping section-banner bands.
      let segTop = top;
      for (const band of bands) {
        if (band.bottom <= top || band.top >= bottom) continue;
        const bTop = Math.max(top, band.top), bBot = Math.min(bottom, band.bottom);
        if (bTop > segTop) doc.moveTo(vx, segTop).lineTo(vx, bTop).lineWidth(0.3).strokeColor('#888').stroke();
        segTop = bBot;
      }
      if (segTop < bottom) doc.moveTo(vx, segTop).lineTo(vx, bottom).lineWidth(0.3).strokeColor('#888').stroke();
    }
  }

  // Draw verticals + outer border for the whole table on this page. Used at
  // page breaks and at the very end of the report (after the totals strip).
  function closePageBorders(extraBottomY) {
    if (pageTableTop === null) return;
    const top = pageTableTop;
    const bottom = (extraBottomY !== undefined) ? extraBottomY : y;
    drawDataVerticals();
    doc.rect(m, top, usableW, bottom - top).lineWidth(0.5).strokeColor('#444').stroke();
    pageTableTop = null;
  }

  // Track where the data section ends on the current page so verticals stop
  // there but the outer border can extend to include the totals strip.
  let dataBottomY = null;

  function drawHeader(firstPage) {
    if (firstPage) {
      // Three-column brand band: company on left, report title centered,
      // subtitle pieces (trade no, date, etc.) right-aligned. The subtitle
      // string for these reports is e.g. "e-AUCTION No: 3 — Date: 15/04/2026",
      // so split it on " — " into separate meta lines.
      const metaLines = [];
      if (subtitle) {
        for (const part of String(subtitle).split(' — ')) {
          if (part.trim()) metaLines.push(part.trim());
        }
      }

      const afterY = drawCompanyHeader(doc, companyHeader || {}, {
        x: m, y: m, width: usableW,
        title: title,
        metaLines: metaLines,
      });
      y = afterY;
    } else {
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#000')
         .text(`${title} (continued)`, m, m, { width: usableW, align: 'left' });
      y = m + 18;
    }

    // Header labels sit on ONE line, like every other cell — the strip is a
    // fixed height instead of growing to whichever label wrapped worst.
    // Autofit already measures each header at this exact font and treats it
    // as the column's floor, so a label only shrinks on a table whose widths
    // are prescribed (PDF_NO_AUTOFIT) or one scaled down to fit the page.
    const HEAD_LINE_H = 10;
    const HEAD_PAD = 4;
    const headH = HEAD_LINE_H + HEAD_PAD * 2;

    pageTableTop = y;  // remember where this page's column-strip starts
    sectionBands = []; // section banners are per-page; reset on each header
    doc.rect(m, y, usableW, headH).fillAndStroke('#E8E4DD', '#999');
    // Vertical dividers between header cells — without these the header
    // strip looks like one big banner instead of distinct columns,
    // making it hard to tell where one column ends and the next begins.
    for (let ci = 1; ci < colX.length; ci++) {
      doc.moveTo(colX[ci], y).lineTo(colX[ci], y + headH)
         .lineWidth(0.5).strokeColor('#999').stroke();
    }
    columns.forEach((c, i) => {
      drawCell(c.header, i, y + HEAD_PAD,
               { bold: true, base: 8, align: isNumericCol(c) ? 'right' : 'left' });
    });
    y += headH;
  }

  // One cell, one line — see drawFittedCell in report-formatters.js for why
  // nothing here wraps. `figure` marks a cell holding a NUMBER: it gets the
  // lower floor, because a figure must shrink a long way before it is allowed
  // to lose digits. A column HEADER is a label even above a money column, so
  // it right-aligns with the figures beneath it but takes the text floor.
  function drawCell(text, ci, ty, { bold = false, base = 7.5, align = 'left', figure = false } = {}) {
    drawFittedCell(doc, text, colX[ci] + 3, ty, colWidths[ci] - 6, {
      align, base, floor: figure ? 4.5 : 6,
      font: bold ? 'Helvetica-Bold' : 'Helvetica',
    });
  }

  function drawRow(row, i, rowH, cells) {
    if (row._isSection) {
      // Full-width party banner (name + GSTIN + phone). Verticals skip this
      // band. Phone is what the office rings when a bill is queried, so it
      // rides the banner alongside GSTIN — same as the on-screen register.
      sectionBands.push({ top: y, bottom: y + rowH });
      doc.rect(m, y, usableW, rowH).fillAndStroke('#E8E4DD', '#999');
      const label = (row.label || '')
        + (row.gstin ? `      GSTIN: ${row.gstin}` : '')
        + (row.phone ? `      Ph: ${row.phone}` : '');
      doc.fillColor('#000').font('Helvetica-Bold').fontSize(8.5)
         .text(label, m + 5, y + 4.5, { width: usableW - 10, align: 'left', lineBreak: false });
      // Bottom rule so the banner is clearly separated from its rows.
      doc.moveTo(m, y + rowH).lineTo(m + usableW, y + rowH).lineWidth(0.3).strokeColor('#999').stroke();
      y += rowH;
      return;
    }
    if (row._isSubtotal) {
      // Subtotal row — full-width yellow strip styled like the grand total.
      doc.rect(m, y, usableW, rowH).fillAndStroke('#FFF3CD', '#E0B020');
      columns.forEach((c, ci) => {
        // A subtotal's label ("Total", "KERALA TOTAL") often sits in a numeric
        // column, so what makes a cell a figure here is the VALUE, not the
        // column: a number right-aligns and is never clipped, a label does not.
        const isFigure = isNumericCol(c) && typeof row[c.key] === 'number';
        drawCell(cells[ci], ci, y + 3,
                 { bold: true, align: isNumericCol(c) ? 'right' : 'left', figure: isFigure });
      });
      y += rowH;
      return;
    }
    // Inset the stripe fill 0.5pt from the top so it never paints over the
    // previous row's separator line — keeps every separator uniformly crisp.
    if (i % 2 === 1) doc.rect(m, y + 0.5, usableW, rowH - 0.5).fill('#F7F5F2');
    columns.forEach((c, ci) => {
      const numeric = isNumericCol(c);
      drawCell(cells[ci], ci, y + 3,
               { align: numeric ? 'right' : 'left', figure: numeric });
    });
    // Visible horizontal separator after every row. Matches the vertical
    // grid colour (#888) so the table reads as a clean grid; 0.5pt stays
    // crisp even where the next striped row's fill overlaps its lower half.
    doc.moveTo(m, y + rowH).lineTo(m + usableW, y + rowH).lineWidth(0.5).strokeColor('#888').stroke();
    y += rowH;
  }

  // Format each cell to its display string. Every row is the SAME height now
  // that nothing wraps, which is what makes the grid read as a grid — the old
  // measure grew a row to whichever cell wrapped worst, so one long name left
  // a double-height band across the page.
  const ROW_BODY_H = 16;   // one 10pt line + 3pt padding top and bottom
  function measureRow(row) {
    if (row._isSection) {
      return { rowH: 17, cells: columns.map(() => '') };
    }
    return {
      rowH: ROW_BODY_H,
      cells: columns.map((c) => String(fmtCell(row[c.key], c))),
    };
  }

  drawHeader(true);

  rows.forEach((row, i) => {
    const { rowH, cells } = measureRow(row);
    if (y + rowH > pageH - m - (totals ? 28 : 12)) {
      closePageBorders();
      doc.addPage();
      drawHeader(false);
    }
    drawRow(row, i, rowH, cells);
  });

  if (totals) {
    if (y + 28 > pageH - m) { closePageBorders(); doc.addPage(); drawHeader(false); }
    // Draw verticals through the data-row region only — they must stop before
    // the totals strip so column dividers don't cut through it.
    drawDataVerticals();
    y += 2;
    doc.rect(m, y, usableW, ROW_H + 2).fillAndStroke('#FFF3CD', '#E0B020');
    columns.forEach((c, ci) => {
      const val = totals[c.key];
      if (val === undefined || val === null || val === '') return;
      const text = fmtCell(val, c);
      // Same rule as the body: a figure shrinks rather than lose digits (a
      // truncated total is a wrong total), a label ellipsizes.
      const isFigure = isNumericCol(c) && typeof val === 'number';
      drawCell(text, ci, y + 4,
               { bold: true, base: 8, align: isNumericCol(c) ? 'right' : 'left', figure: isFigure });
    });
    y += ROW_H + 2;
    // Outer border now encloses data + totals; the verticals were drawn
    // already so closePageBorders should not draw them again. Inline the
    // outer border draw and reset pageTableTop.
    if (pageTableTop !== null) {
      doc.rect(m, pageTableTop, usableW, y - pageTableTop).lineWidth(0.5).strokeColor('#444').stroke();
      pageTableTop = null;
    }
  } else {
    // No totals — close verticals + outer border in one go on the final page
    closePageBorders();
  }

  // ── Separate summary container (optional) ──
  // A boxed block drawn under the main table with its OWN Particulars/Qty/
  // Amount columns + a full grid (column verticals + row horizontals), so a
  // breakdown (e.g. the Sales Journal sale-type ledger summary) reads as a
  // distinct little ledger instead of being stretched across the invoice
  // columns where the smaller values (gunny sales, etc.) get lost.
  if (summary && Array.isArray(summary.lines) && summary.lines.length) {
    const heads = summary.headers || ['Particulars', 'Qty', 'Amount'];
    const boxW = Math.min(usableW, 380);
    const bx = m;
    const titleH = 18, headH = 14, lineH = 13.5;
    const totalH = summary.total ? 18 : 0;
    const nL = summary.lines.length;
    const boxH = titleH + headH + nL * lineH + totalH;
    let sy = y + 16;
    if (sy + boxH > pageH - m - 20) { doc.addPage(); sy = m + 8; }
    // Column geometry (x-offsets from bx).
    const c1 = boxW * 0.52;   // Particulars | Qty divider
    const c2 = boxW * 0.74;   // Qty | Amount divider
    const PAD = 6;
    const xLabel = bx + PAD,        wLabel = c1 - 2 * PAD;
    const xQty   = bx + c1 + 2,     wQty   = (c2 - c1) - 6;
    const xVal   = bx + c2 + 2,     wVal   = (boxW - c2) - PAD - 2;
    const gridBottom = sy + titleH + headH + nL * lineH;

    // Title bar.
    doc.rect(bx, sy, boxW, titleH).fillAndStroke('#E8E4DD', '#444');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(9)
       .text(summary.title || 'Summary', bx + PAD, sy + 5, { width: boxW - 2 * PAD, lineBreak: false });
    // Header row.
    const hy = sy + titleH;
    doc.rect(bx, hy, boxW, headH).fillAndStroke('#F0EBE2', '#444');
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(8);
    doc.text(String(heads[0] || ''), xLabel, hy + 3, { width: wLabel, align: 'left', lineBreak: false });
    doc.text(String(heads[1] || ''), xQty,   hy + 3, { width: wQty, align: 'right', lineBreak: false });
    doc.text(String(heads[2] || ''), xVal,   hy + 3, { width: wVal, align: 'right', lineBreak: false });
    // Line rows.
    let ly = hy + headH;
    doc.font('Helvetica').fontSize(8.2).fillColor('#000');
    for (const ln of summary.lines) {
      doc.font('Helvetica').text(String(ln.label || ''), xLabel, ly + 2.5, { width: wLabel, align: 'left', lineBreak: false });
      if (ln.qty !== '' && ln.qty != null) doc.text(String(ln.qty), xQty, ly + 2.5, { width: wQty, align: 'right', lineBreak: false });
      doc.text(String(ln.value == null ? '' : ln.value), xVal, ly + 2.5, { width: wVal, align: 'right', lineBreak: false });
      ly += lineH;
    }
    // Total row (highlighted).
    if (summary.total) {
      doc.rect(bx, ly, boxW, totalH).fillAndStroke('#FFF3CD', '#E0B020');
      doc.fillColor('#000').font('Helvetica-Bold').fontSize(9)
         .text(String(summary.total.label || 'TOTAL'), xLabel, ly + 3.5, { width: c2 - 2 * PAD, align: 'left', lineBreak: false });
      doc.text(String(summary.total.value == null ? '' : summary.total.value), xVal, ly + 3.5, { width: wVal, align: 'right', lineBreak: false });
    }
    // ── Grid ──
    // Horizontal row separators (between every line row, under the header).
    doc.lineWidth(0.3).strokeColor('#999');
    for (let r = 0; r <= nL; r++) {
      const gy = hy + headH + r * lineH;
      doc.moveTo(bx, gy).lineTo(bx + boxW, gy).stroke();
    }
    // Vertical column separators — through the header + data rows only.
    doc.moveTo(bx + c1, hy).lineTo(bx + c1, gridBottom).stroke();
    doc.moveTo(bx + c2, hy).lineTo(bx + c2, gridBottom + totalH).stroke();
    // Outer border last, so it sits crisp over the grid.
    doc.rect(bx, sy, boxW, boxH).lineWidth(0.8).strokeColor('#444').stroke();
    y = sy + boxH;
  }

  doc.fillColor('#888').font('Helvetica').fontSize(7)
     .text(`Rows: ${rows.length}`, m, pageH - m - 10, { width: usableW, align: 'left' });
  // Footer credit — uses the configured company name passed in via
  // companyHeader so the label tracks settings instead of a hardcoded
  // brand string. Falls back to a neutral phrase if not provided.
  const _credit = (companyHeader && (companyHeader.tradeName || companyHeader.shortName || companyHeader.name))
    ? String(companyHeader.tradeName || companyHeader.shortName || companyHeader.name).trim()
    : '';
  doc.text(`Generated by ${_credit || 'Admin Console'}`, m, pageH - m - 10, { width: usableW, align: 'right' });

  return new Promise(resolve => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.end();
  });
}

function sumKeys(rows, keys) {
  const out = {};
  keys.forEach(k => { out[k] = rows.reduce((s, r) => s + (Number(r[k]) || 0), 0); });
  return out;
}

// ── Column defs — must match exports.js columns exactly ─────
const COLS = {
  lot_slip: [
    { header: 'STATE', key: 'state', width: 12 },
    { header: 'LOT', key: 'lot', width: 8 },
    { header: 'NAME', key: 'name', width: 30 },
    { header: 'GRADE', key: 'grade', width: 8 },
    { header: 'BAG', key: 'bag', width: 6 },
    { header: 'QTY', key: 'qty', width: 12 },
    { header: 'LITRE', key: 'litre', width: 10 },
  ],
  lot_slip_after: [
    { header: 'STATE', key: 'state', width: 12 },
    { header: 'LOT', key: 'lot', width: 8 },
    { header: 'NAME', key: 'name', width: 30 },
    { header: 'BAG', key: 'bag', width: 6 },
    { header: 'QTY', key: 'qty', width: 12 },
    { header: 'PRICE', key: 'price', width: 10 },
    { header: 'AMOUNT', key: 'amount', width: 14 },
    { header: 'CODE', key: 'code', width: 8 },
  ],
  lot_buyer: [
    { header: 'LOT',   key: 'lot',   width: 8  },
    { header: 'BUYER', key: 'buyer', width: 30 },
    { header: 'PLACE', key: 'place', width: 8  },
    { header: 'BAG',   key: 'bag',   width: 6  },
    { header: 'QTY',   key: 'qty',   width: 12 },
  ],
  // Post-auction verification sheet — see exportChecklist in exports.js for
  // what DUMMY (per-lot Price Entry tag), BUYER (short code) and SALE
  // (L / I / WD) hold.
  checklist: [
    { header: 'LOT',   key: 'lot',   width: 8  },
    { header: 'ALT CODE', key: 'dummy', width: 12 },
    { header: 'BUYER', key: 'buyer', width: 12 },
    { header: 'BAGS',  key: 'bag',   width: 7  },
    { header: 'QTY',   key: 'qty',   width: 12 },
    { header: 'SALE',  key: 'sale',  width: 8  },
  ],
  // Both verification sheets take their columns straight from the spreadsheet
  // — the two-up block pair and the buyer-code grouping ARE the layout, so
  // the PDF reproduces them rather than flattening to a single column run.
  lot_verification:   LOT_VERIF_COLS,
  lot_verification_2: LOT_VERIF2_COLS,
  // The JOURNALS SCREEN's own column labels — title case, not the
  // spreadsheet's caps headers. Both formats of this report are meant to be
  // the ones that screen produces: its "Export XLSX" already calls
  // /api/exports/sales-journal (SALES_JOURNAL_COLS), and its "Export PDF"
  // printed these labels by POSTing a spec to /api/report-pdf. That rendering
  // moved here so the Auction Desk and Auction Manager tiles hand out the
  // same document instead of a second one — the widths are the spec's own
  // (12 for numeric columns, 16 for text).
  sales_journal: [
    { header: 'Inv#',       key: 'invo',      width: 16 },
    { header: 'Trade Name', key: 'buyer1',    width: 16 },
    { header: 'Bags',       key: 'bag',       width: 12 },
    { header: 'Qty',        key: 'qty',       width: 12 },
    { header: 'Cardamom',   key: 'cardamom',  width: 12 },
    { header: 'Gunny',      key: 'gunny',     width: 12 },
    { header: 'Transport',  key: 'transport', width: 12 },
    { header: 'Insurance',  key: 'insurance', width: 12 },
    { header: 'CGST',       key: 'cgst',      width: 12 },
    { header: 'SGST',       key: 'sgst',      width: 12 },
    { header: 'IGST',       key: 'igst',      width: 12 },
    { header: 'TCS',        key: 'tcs',       width: 12 },
    { header: 'Round',      key: 'rund',      width: 12 },
    { header: 'Total',      key: 'total',     width: 12 },
  ],
  // The other two Journals-screen registers, on the same terms as
  // sales_journal above: these are the SCREEN's columns and labels, so the
  // Journals screen, the Auction Desk tile and the Auction Manager tile all
  // print one document rather than three variants of it. Widths follow the
  // same spec convention — 12 for a figure column, 16 for text.
  //
  // `date` arrives from getPurchaseJournal already rendered dd/mm/yyyy, which
  // is what the screen's fmtD() shows, so it needs no further formatting here.
  purchase_journal_dealer: [
    { header: 'Date',   key: 'date',       width: 16 },
    { header: 'Inv#',   key: 'invoice_no', width: 16 },
    { header: 'Name',   key: 'name',       width: 16 },
    { header: 'Place',  key: 'place',      width: 16 },
    { header: 'GSTIN',  key: 'gstin',      width: 16 },
    { header: 'Qty',    key: 'qty',        width: 12 },
    { header: 'Amount', key: 'amount',     width: 12 },
    { header: 'CGST',   key: 'cgst',       width: 12 },
    { header: 'SGST',   key: 'sgst',       width: 12 },
    { header: 'IGST',   key: 'igst',       width: 12 },
    { header: 'Total',  key: 'total',      width: 12 },
    { header: 'TDS',    key: 'tds',        width: 12 },
  ],
  purchase_journal_agri: [
    { header: 'Date',  key: 'date',    width: 16 },
    { header: 'Bill#', key: 'bill_no', width: 16 },
    { header: 'Name',  key: 'name',    width: 16 },
    { header: 'Place', key: 'place',   width: 16 },
    { header: 'State', key: 'state',   width: 16 },
    { header: 'CR',    key: 'cr',      width: 16 },
    { header: 'PAN',   key: 'pan',     width: 16 },
    { header: 'Qty',   key: 'qty',     width: 12 },
    { header: 'Cost',  key: 'cost',    width: 12 },
    { header: 'Net',   key: 'net',     width: 12 },
  ],
  lot_name: [
    { header: 'LOT',     key: 'lot',     width: 8  },
    { header: 'NAME',    key: 'name',    width: 28 },
    { header: 'PLACE',   key: 'place',   width: 8  },
    { header: 'BAG',     key: 'bag',     width: 6  },
    { header: 'QTY',     key: 'qty',     width: 12 },
    { header: 'PRICE',   key: 'price',   width: 10 },
    { header: 'CONTROL', key: 'control', width: 14 },
  ],
  lot_payment: [
    // Flat, LOT-ordered list. `lot2` repeats the lot number in the trailing
    // column so the wide row carries its lot marker on both edges. Matches the
    // attached "Lot | BR | Name | Qty | Rate | Bill Amt | Lot" layout.
    { header: 'LOT',      key: 'lot',  width: 8  },
    // Branch code — kept on ONE line (auto-shrinks instead of wrapping) even
    // when a branch name is longer than a short code like "NK".
    { header: 'BR',       key: 'br',   width: 6, nowrap: true },
    { header: 'NAME',     key: 'name', width: 28 },
    { header: 'QTY',      key: 'qty',  width: 12 },
    { header: 'RATE',     key: 'rate', width: 10 },
    { header: 'BILL AMT', key: 'cost', width: 16 },
    { header: 'LOT',      key: 'lot2', width: 8  },
  ],
  price_list: [
    { header: 'LOT', key: 'lot', width: 8 },
    { header: 'BAG', key: 'bag', width: 6 },
    { header: 'QTY', key: 'qty', width: 12 },
    { header: 'PRICE', key: 'price', width: 10 },
    { header: 'CODE', key: 'code', width: 8 },
    { header: 'BIDDER', key: 'bidder', width: 20 },
  ],
  price_list_before: [
    { header: 'AUCTION NO', key: 'ano',        width: 12 },
    { header: 'DATE',       key: 'date',       width: 12 },
    { header: 'LOT',        key: 'lot',        width: 10 },
    { header: 'BAG',        key: 'bag',        width: 8  },
    { header: 'QTY',        key: 'qty',        width: 14 },
    { header: 'PRICE',      key: 'price',      width: 10 },
    { header: 'CODE',       key: 'code',       width: 10 },
    { header: 'TRADE NAME', key: 'trade_name', width: 22 },
  ],
  bank_payment: [
    // PDF-only display columns — restructured for portrait so all data fits
    // without wrapping single-token values like "HDFC0001234" or 6-digit
    // PINs. The XLSX export in exports.js still has the full 9-column
    // bank-required schema (TransactionType, BeneIFSCode, BeneAcctNo,
    // BeneName, BeneAddLine1, BeneAddLine2, BeneAddLine3, Amount,
    // SendertoRcvrInfo) — only PDF combines address+city+pin for display.
    { header: 'SL.NO',    key: '_sn',              width: 6  },
    { header: 'TYPE',     key: 'transactionType',  width: 10 },
    { header: 'IFSC',     key: 'ifsc',             width: 18 },
    { header: 'A/C NO',   key: 'accountNo',        width: 22 },
    { header: 'NAME',     key: 'beneficiaryName',  width: 24 },
    { header: 'ADDRESS',  key: 'address_combined', width: 32 },
    { header: 'AMOUNT',   key: 'amount',           width: 16 },
    { header: 'REMARKS',  key: 'remarks',          width: 26 },
  ],
  pooler_register: [
    // STATE column dropped per user request; serial number shown per-name
    // (resets within each name group), with a subtotal row for each name.
    // PQTY / PRATE / PURAMT also dropped — those are post-purchase columns
    // that don't belong on the pooler ledger.
    { header: 'SL.NO',  key: '_sn',         width: 6  },
    { header: 'NAME',   key: 'poolername',  width: 28 },
    { header: 'BRANCH', key: 'br',          width: 12 },
    { header: 'LOT',    key: 'lot',         width: 7  },
    { header: 'QTY',    key: 'qty',         width: 12 },
    { header: 'GROSS QTY', key: 'gross_qty', width: 12 },
    { header: 'PRICE',  key: 'price',       width: 9  },
    { header: 'AMOUNT', key: 'amount',      width: 16 },
  ],
  full_file: [
    { header: 'STATE', key: 'state', width: 10 }, { header: 'LOT', key: 'lot_no', width: 8 },
    { header: 'CROP', key: 'crop', width: 8 }, { header: 'GRADE', key: 'grade', width: 8 },
    { header: 'CRPT', key: 'crpt', width: 8 }, { header: 'BRANCH', key: 'branch', width: 12 },
    { header: 'NAME', key: 'name', width: 24 }, { header: 'CR', key: 'cr', width: 18 },
    { header: 'PAN', key: 'pan', width: 12 }, { header: 'TEL', key: 'tel', width: 12 },
    { header: 'BAG', key: 'bags', width: 6 }, { header: 'QTY', key: 'qty', width: 10 },
    { header: 'PRICE', key: 'price', width: 10 }, { header: 'AMOUNT', key: 'amount', width: 12 },
    { header: 'CODE', key: 'code', width: 8 }, { header: 'BUYER', key: 'buyer', width: 12 },
    { header: 'BUYER1', key: 'buyer1', width: 16 }, { header: 'SALE', key: 'sale', width: 6 },
    { header: 'INVO', key: 'invo', width: 8 },
    { header: 'COM', key: 'com', width: 8 }, { header: 'CGST', key: 'cgst', width: 8 },
    { header: 'SGST', key: 'sgst', width: 8 }, { header: 'IGST', key: 'igst', width: 8 },
    { header: 'ADVANCE', key: 'advance', width: 10 }, { header: 'BALANCE', key: 'balance', width: 10 },
  ],
  collection: [
    { header: 'BRANCH', key: 'branch', width: 15 },
    { header: 'NAME', key: 'name', width: 30 },
    { header: 'CR', key: 'cr', width: 25 },
    { header: 'BAG', key: 'bag', width: 6 },
    { header: 'QTY', key: 'qty', width: 12 },
    { header: 'LITRE', key: 'litre', width: 10 },
    { header: 'GRADE', key: 'grade', width: 8 },
  ],
  dealer_list: [
    // STATE column dropped per user request; serial numbers the dealer, not
    // the row — one dealer can now occupy several rows, one per branch.
    { header: 'SL.NO', key: '_sn',   width: 6  },
    { header: 'NAME',  key: 'name',  width: 30 },
    { header: 'GSTIN', key: 'gstin', width: 18 },
    { header: 'BRANCH', key: 'branch', width: 16 },
    { header: 'LOTS',  key: 'lots',  width: 6  },
    { header: 'BAGS',  key: 'bags',  width: 6  },
    { header: 'QTY',   key: 'qty',   width: 12 },
    { header: 'GROSS QTY', key: 'gross_qty', width: 12 },
  ],
  // Dealer List rolled up strictly per party (name + GSTIN) with the amount.
  dealer_list_party_wise: [
    { header: 'SL.NO',  key: '_sn',   width: 6  },
    { header: 'STATE',  key: 'state',  width: 10 },
    { header: 'NAME',   key: 'name',   width: 28 },
    { header: 'GSTIN',  key: 'gstin',  width: 18 },
    { header: 'BRANCH', key: 'branch', width: 16 },
    { header: 'LOTS',   key: 'lots',   width: 6  },
    { header: 'BAGS',   key: 'bags',   width: 6  },
    { header: 'QTY',    key: 'qty',    width: 12 },
    { header: 'GROSS QTY', key: 'gross_qty', width: 12 },
    { header: 'AMOUNT', key: 'amount', width: 16 },
  ],
  // Pooler Register consolidated to one row per pooler.
  pooler_list_consolidated: [
    { header: 'SL.NO',      key: '_sn',        width: 6  },
    { header: 'NAME',       key: 'name',       width: 28 },
    { header: 'CR/GSTIN',   key: 'cr',         width: 18 },
    { header: 'LOTS',       key: 'lots',       width: 6  },
    { header: 'BAGS',       key: 'bags',       width: 6  },
    { header: 'QTY',        key: 'qty',        width: 12 },
    { header: 'GROSS QTY',  key: 'gross_qty',  width: 12 },
    { header: 'VALUE',      key: 'value',      width: 16 },
    { header: 'BILLAMOUNT', key: 'billamount', width: 16 },
  ],
  // Grade-1 planter counterpart to the Dealer List — CR registration number
  // in place of the GSTIN column.
  planter_list: [
    { header: 'SL.NO', key: '_sn',  width: 6  },
    { header: 'NAME',  key: 'name', width: 30 },
    { header: 'CR',    key: 'cr',   width: 25 },
    { header: 'LOTS',  key: 'lots', width: 6  },
    { header: 'BAGS',  key: 'bags', width: 6  },
    { header: 'QTY',   key: 'qty',  width: 12 },
    { header: 'GROSS QTY', key: 'gross_qty', width: 12 },
  ],
  sales_taxes: [
    { header: 'STATE', key: 'state', width: 10 }, { header: 'SALE', key: 'sale', width: 6 },
    { header: 'INVO', key: 'invo', width: 8 }, { header: 'TRADERNAME', key: 'tradername', width: 22 },
    { header: 'BAG', key: 'bag', width: 6 }, { header: 'QTY', key: 'qty', width: 10 },
    { header: 'CARDAMOM', key: 'cardamom_cost', width: 12 },
    { header: 'GUNNY', key: 'gunny_cost', width: 10 },
    { header: 'CGST', key: 'cgst', width: 10 }, { header: 'SGST', key: 'sgst', width: 10 },
    { header: 'IGST', key: 'igst', width: 10 }, { header: 'TCS', key: 'tcs', width: 8 },
    { header: 'TRANSPORT', key: 'transport', width: 10 },
    { header: 'INSURANCE', key: 'insurance', width: 10 },
    { header: 'TOTAL', key: 'total', width: 12 },
  ],
  // Disbursement Register — the column set is owned by exports.js so the two
  // renderings can never carry different headers or a different order.
  planter_disbursement: PLANTER_DISB_COLS,
  dealer_disbursement:  DEALER_DISB_COLS,
  payment: [
    // Serial number resets per pooler; each pooler gets a subtotal row.
    // PQTY / PRATE / PURAMT removed — they belong on bills, not the
    // payment summary. Money columns sized for Indian-format 7-digit
    // values like "1,73,31,966.50" without wrapping.
    { header: 'SL.NO',      key: '_sn',         width: 5  },
    { header: 'POOLERNAME', key: 'poolername',  width: 22 },
    { header: 'LOT',        key: 'lot',         width: 7  },
    { header: 'BAG',        key: 'bag',         width: 5  },
    { header: 'QTY',        key: 'qty',         width: 10 },
    { header: 'PRICE',      key: 'price',       width: 9  },
    { header: 'AMOUNT',     key: 'amount',      width: 14 },
    { header: 'COMMISSION', key: 'commission',  width: 12 },
    { header: 'PAYABLE',    key: 'payable',     width: 14 },
    { header: 'ADVANCE',    key: 'advance',     width: 11 },
    { header: 'DISCOUNT',   key: 'discount',    width: 11 },
  ],
  payment_party_wise: [
    // One row per party (seller), aggregated — mirrors the on-screen Payments
    // tab and the party-wise XLSX export. Landscape (see PDF_LAYOUT) so the
    // 12 money columns fit comfortably.
    { header: 'SL.NO',      key: '_sn',        width: 4  },
    { header: 'POOLERNAME', key: 'poolername', width: 20 },
    { header: 'LOTS',       key: 'lots',       width: 5  },
    { header: 'QTY',        key: 'qty',        width: 9  },
    { header: 'AMOUNT',     key: 'amount',     width: 11 },
    { header: 'PURCHASE',   key: 'purchase',   width: 11 },
    { header: 'COMMISSION', key: 'commission', width: 10 },
    { header: 'GST',        key: 'gst',        width: 8  },
    { header: 'TDS',        key: 'tds',        width: 7  },
    { header: 'NET',        key: 'net',        width: 10 },
    { header: 'ADVANCE',    key: 'advance',    width: 9  },
    { header: 'PAYABLE',    key: 'payable',    width: 11 },
    { header: 'DISCOUNT',   key: 'discount',   width: 8  },
  ],
  tally_purchase: [
    { header: 'NAME', key: 'name', width: 24 }, { header: 'ADD', key: 'add', width: 24 },
    { header: 'PLACE', key: 'place', width: 12 }, { header: 'GSTIN', key: 'gstin', width: 16 },
    { header: 'TEL', key: 'tel', width: 12 }, { header: 'LOT', key: 'lot', width: 8 },
    { header: 'BAG', key: 'bag', width: 6 }, { header: 'QTY', key: 'qty', width: 10 },
    { header: 'PRICE', key: 'price', width: 10 }, { header: 'AMOUNT', key: 'amount', width: 12 },
    { header: 'CGST', key: 'cgst', width: 10 }, { header: 'SGST', key: 'sgst', width: 10 },
    { header: 'IGST', key: 'igst', width: 10 }, { header: 'DISCOUNT', key: 'discount', width: 10 },
    { header: 'BILAMT', key: 'bilamt', width: 12 },
  ],
  tds_return: [
    { header: 'INVOICE', key: 'invoice', width: 10 },
    { header: 'DATE', key: 'date', width: 12 },
    { header: 'NAME', key: 'name', width: 30 },
    { header: 'PAN', key: 'pan', width: 12 },
    { header: 'ASSESS_VALUE', key: 'assess_value', width: 14 },
    { header: 'TDS', key: 'tds', width: 12 },
  ],
  // Per-party "individual" registers (cross-auction). Rendered via
  // renderIndividualRegisterPdf, not the generic getRowsForType path.
  pooler_individual: [
    { header: 'ANO',    key: 'tno',    width: 8  },
    { header: 'DATE',   key: 'date',   width: 14 },
    { header: 'LOT',    key: 'lot',    width: 8  },
    { header: 'QTY',    key: 'qty',    width: 14 },
    { header: 'RATE',   key: 'rate',   width: 12 },
    { header: 'VALUE',  key: 'value',  width: 18 },
    { header: 'REFUND', key: 'refund', width: 14 },
    { header: 'COMMISSION', key: 'commission', width: 16 },
    { header: 'GST',    key: 'gst',    width: 14 },
    { header: 'BILLAMOUNT', key: 'billamount', width: 18 },
  ],
  seller_individual: [
    { header: 'DATE',    key: 'date',    width: 14 },
    { header: 'ANO',     key: 'ano',     width: 8  },
    { header: 'INVO',    key: 'invo',    width: 8  },
    { header: 'QTY',     key: 'qty',     width: 14 },
    { header: 'INVOICE', key: 'invoice', width: 18 },
  ],
  merchant_individual: [
    { header: 'DATE',    key: 'date',    width: 14 },
    { header: 'TNO',     key: 'tno',     width: 8  },
    { header: 'INVO',    key: 'invo',    width: 8  },
    { header: 'RECP',    key: 'recp',    width: 8  },
    { header: 'QTY',     key: 'qty',     width: 14 },
    { header: 'INVOICE', key: 'invoice', width: 18 },
    { header: 'RECEIPT', key: 'receipt', width: 16 },
  ],
  // Purchase Register — lot-wise seller-side ledger (landscape).
  purchase_register: [
    { header: 'STATE',  key: 'state',  width: 12 },
    { header: 'TNO',    key: 'tno',    width: 5  },
    { header: 'DATE',   key: 'date',   width: 11 },
    { header: 'LOT',    key: 'lot',    width: 6  },
    { header: 'BRANCH', key: 'branch', width: 9  },
    { header: 'NAME',   key: 'name',   width: 22 },
    { header: 'PLACE',  key: 'place',  width: 12 },
    { header: 'GSTIN',  key: 'gstin',  width: 16 },
    { header: 'BAG',    key: 'bag',    width: 5  },
    { header: 'QTY',    key: 'qty',    width: 10 },
    { header: 'PRICE',  key: 'price',  width: 9  },
    { header: 'AMOUNT', key: 'amount', width: 13 },
    { header: 'REFUND', key: 'refund', width: 11 },
    { header: 'COMMISSION', key: 'commission', width: 12 },
    { header: 'CGST',   key: 'cgst',   width: 10 },
    { header: 'SGST',   key: 'sgst',   width: 10 },
    { header: 'IGST',   key: 'igst',   width: 10 },
    { header: 'BILLAMOUNT', key: 'billamount', width: 13 },
  ],
  // Godown Register — stored stock (landscape). Bags + weights only: a
  // godown entry has no price, buyer or tax, so there is no money column.
  // No TNO / DATE — stored stock is not tied to a trade. Kept in step with
  // the spreadsheet's columns in exports.js; the two are read side by side.
  godown_register: [
    { header: 'RECEIVED', key: 'received', width: 11 },
    { header: 'LOT',      key: 'lot',      width: 8  },
    { header: 'BRANCH',   key: 'branch',   width: 11 },
    { header: 'SELLER',   key: 'name',     width: 24 },
    { header: 'PLACE',    key: 'place',    width: 14 },
    { header: 'PHONE',    key: 'phone',    width: 12 },
    { header: 'GRADE',    key: 'grade',    width: 7  },
    { header: 'RECD BAGS', key: 'recd_bag',  width: 8  },
    { header: 'RECD WT',   key: 'recd_qty',  width: 11 },
    { header: 'MOVED BAGS',key: 'moved_bag', width: 9  },
    { header: 'MOVED WT',  key: 'moved_qty', width: 11 },
    { header: 'BAL BAGS',  key: 'bag',       width: 8  },
    { header: 'BAL WT',    key: 'qty',       width: 11 },
    { header: 'ADVANCE',   key: 'advance',   width: 12 },
  ],
  // Sales Register — invoice-wise (landscape).
  sales_register: [
    { header: 'STATE',  key: 'state',  width: 12 },
    { header: 'TNO',    key: 'tno',    width: 5  },
    { header: 'DATE',   key: 'date',   width: 11 },
    { header: 'SALE',   key: 'sale',   width: 5  },
    { header: 'INVO',   key: 'invo',   width: 7  },
    { header: 'TRADERNAME', key: 'tradername', width: 24 },
    { header: 'BIDDER', key: 'bidder', width: 9  },
    { header: 'BAG',    key: 'bag',    width: 5  },
    { header: 'QTY',    key: 'qty',    width: 10 },
    { header: 'AMOUNT', key: 'amount', width: 13 },
    { header: 'GUNNY',  key: 'gunny',  width: 10 },
    { header: 'TRANSPORT', key: 'lorry', width: 11 },
    { header: 'INSURANCE', key: 'ins',  width: 11 },
    { header: 'CGST',   key: 'cgst',   width: 10 },
    { header: 'SGST',   key: 'sgst',   width: 10 },
    { header: 'IGST',   key: 'igst',   width: 10 },
    { header: 'INVAMT', key: 'invamt', width: 13 },
  ],
  // Pending Sales Invoice Register — the Sales Register's columns plus the
  // AGE that makes it a chase list. Kept in step with the spreadsheet's
  // columns in exports.js; the two are read side by side.
  pending_sales_register: [
    { header: 'DAYS',   key: 'age_days', width: 6 },
    // No STATE, and ANO for the auction number — in step with exports.js
    // and the on-screen columns.
    { header: 'ANO',    key: 'tno',    width: 5  },
    { header: 'DATE',   key: 'date',   width: 11 },
    { header: 'SALE',   key: 'sale',   width: 5  },
    { header: 'PROFORMA', key: 'invo', width: 9  },
    { header: 'TRADERNAME', key: 'tradername', width: 24 },
    { header: 'BIDDER', key: 'bidder', width: 9  },
    // ALT CODE — the per-lot tag from Price Entry, beside the bidder it names.
    { header: 'ALT CODE', key: 'alt_code', width: 9 },
    { header: 'BAG',    key: 'bag',    width: 5  },
    { header: 'QTY',    key: 'qty',    width: 10 },
    { header: 'AMOUNT', key: 'amount', width: 13 },
    { header: 'GUNNY',  key: 'gunny',  width: 10 },
    { header: 'TRANSPORT', key: 'lorry', width: 11 },
    { header: 'INSURANCE', key: 'ins',  width: 11 },
    { header: 'CGST',   key: 'cgst',   width: 10 },
    { header: 'SGST',   key: 'sgst',   width: 10 },
    { header: 'IGST',   key: 'igst',   width: 10 },
    { header: 'INVAMT', key: 'invamt', width: 13 },
  ],
};

const TOTAL_KEYS = {
  lot_slip:        ['bag', 'qty'],
  lot_slip_after:  ['bag', 'qty', 'amount'],
  lot_buyer:       ['bag', 'qty'],
  checklist:       ['bag', 'qty'],
  lot_verification:   LOT_VERIF_TOTAL_KEYS,
  lot_verification_2: LOT_VERIF2_TOTAL_KEYS,
  // sales_journal is deliberately absent: the Journals screen prints its
  // "Total" as a highlighted row INSIDE the invoice table (see
  // getRowsForType) and suppresses the generic strip, so this matches it.
  //
  // The two purchase journals DO take the generic strip — that is what the
  // screen's own Export PDF drew for them (it footed every numeric column and
  // passed summary:null), unlike the Sales Journal's in-table Total row.
  purchase_journal_dealer: ['qty', 'amount', 'cgst', 'sgst', 'igst', 'total', 'tds'],
  purchase_journal_agri:   ['qty', 'cost', 'net'],
  lot_name:        ['bag', 'qty'],
  lot_payment:     ['qty', 'cost'],
  price_list:      ['bag', 'qty'],
  price_list_before: ['bag', 'qty'],
  bank_payment:    ['amount'],
  pooler_register: ['qty', 'gross_qty', 'amount'],
  full_file:       ['bags', 'qty', 'amount', 'cgst', 'sgst', 'igst', 'advance', 'balance'],
  collection:      ['bag', 'qty'],
  dealer_list:     ['lots', 'bags', 'qty', 'gross_qty'],
  dealer_list_party_wise:   ['lots', 'bags', 'qty', 'gross_qty', 'amount'],
  pooler_list_consolidated: ['lots', 'bags', 'qty', 'gross_qty', 'value', 'billamount'],
  planter_list:    ['lots', 'bags', 'qty', 'gross_qty'],
  sales_taxes:     ['bag', 'qty', 'cardamom_cost', 'gunny_cost', 'cgst', 'sgst', 'igst', 'tcs', 'transport', 'insurance', 'total'],
  payment:         ['bag', 'qty', 'amount', 'commission', 'payable', 'advance', 'discount'],
  payment_party_wise: ['lots', 'qty', 'amount', 'purchase', 'commission', 'gst', 'tds', 'net', 'advance', 'payable', 'discount'],
  tally_purchase:  ['bag', 'qty', 'amount', 'cgst', 'sgst', 'igst', 'discount', 'bilamt'],
  planter_disbursement: PLANTER_DISB_TOTAL_KEYS,
  dealer_disbursement:  DEALER_DISB_TOTAL_KEYS,
  tds_return:      ['assess_value', 'tds'],
  purchase_register: ['bag', 'qty', 'amount', 'refund', 'commission', 'cgst', 'sgst', 'igst', 'billamount'],
  sales_register:    ['bag', 'qty', 'amount', 'gunny', 'lorry', 'ins', 'cgst', 'sgst', 'igst', 'invamt'],
  // No total on DAYS — summing ages is a number that means nothing.
  pending_sales_register: ['bag', 'qty', 'amount', 'gunny', 'lorry', 'ins', 'cgst', 'sgst', 'igst', 'invamt'],
  godown_register:   ['recd_bag', 'recd_qty', 'moved_bag', 'moved_qty', 'bag', 'qty', 'advance'],
};

// Where the totals strip's "TOTAL" label goes, when the default — the first
// non-serial column — is too narrow to show it. Autofit sizes a column to its
// own values, so a 3-digit BILL column ellipsizes the label to "TO…".
const TOTAL_LABEL_KEY = {
  planter_disbursement: 'name',
};

// Extra columns that ALSO get a "TOTAL" label on the totals strip. Only the
// two-up verification sheet needs one: its right-hand block totals itself, so
// a single label on the far left would read as covering both halves. Matches
// what the spreadsheet writes into lot2. A key is labelled only when its block
// actually has rows — with an odd lot count the right block can be empty.
const TOTAL_LABEL_EXTRA = {
  lot_verification: ['lot2'],
};

// Per-type boxed summary block, drawn under the table by renderTablePdf.
// Only the Sales Journal has one: the sale-type ledger breakdown the Journals
// screen prints beneath its register. Values are pre-formatted here because
// the renderer draws summary cells verbatim (it has no column headers to
// infer a format from, unlike the table body).
const PDF_SUMMARY = {
  sales_journal: (db, auctionId, cfg, extra) => {
    const { getSalesJournalSummary } = require('./calculations');
    const s = getSalesJournalSummary(db, auctionId, extra.saleType, cfg);
    if (!s || !(s.lines || []).length) return null;
    const label = String(s.stateLabel || '').trim();
    return {
      title: `${label} — LEDGER SUMMARY`.trim(),
      lines: s.lines.map(ln => ({
        label: ln.label,
        qty: (ln.qty !== '' && ln.qty != null) ? fmtQty(ln.qty) : '',
        value: fmtMoney(ln.value),
      })),
      total: { label: `${label} TOTAL`.trim(), value: fmtMoney(s.stateTotal) },
    };
  },
};

const TITLES = {
  lot_slip:        'Lot Slip',
  lot_slip_after:  'Lot Slip (After Trade)',
  lot_buyer:       'Lot Buyer',
  checklist:       'Checklist',
  lot_verification:   'Lot Verification',
  lot_verification_2: 'Lot Verification II',
  sales_journal:      'Sales Journal',
  // Verbatim from the Journals screen's own _jrTitles map, so the printed
  // heading matches the screen the operator exported it from.
  purchase_journal_dealer: 'Dealer Purchase Journal',
  purchase_journal_agri:   'Agri Bill Journal',
  lot_name:        'Lot Name',
  lot_payment:     'Lot Payment',
  price_list:      'Price List',
  price_list_before: 'Price List (Before)',
  bank_payment:    'Bank Payment (RTGS/NEFT)',
  pooler_register: 'Pooler Register',
  full_file:       'Full File',
  collection:      'Collection / Lorry',
  dealer_list:     'Dealer List',
  dealer_list_party_wise:   'Dealer List (Party-wise)',
  pooler_list_consolidated: 'Pooler List consolidated (Party-wise)',
  planter_list:    'Planter List (Grade 1)',
  sales_taxes:     'Sales & Taxes',
  payment:         'Payment Summary',
  payment_party_wise: 'Payment Summary — Party-wise',
  tally_purchase:  'Tally Purchase',
  planter_disbursement: 'Disbursement Register',
  dealer_disbursement:  'Disbursement Register',
  tds_return:      'TDS Return',
  pooler_individual:   'Pooler Register',
  seller_individual:   'Sellers Individual',
  merchant_individual: 'Merchants Individual',
  purchase_register: 'Purchase Register',
  sales_register:  'Sales Register',
  pending_sales_register: 'Pending Sales Invoice Register',
  godown_register: 'Godown Register',
};

// Per-type page orientation override. Portrait is the default (set in
// renderTablePdf). Add a type here only if a specific report needs landscape
// because its column count is too high to fit comfortably in portrait.
const PDF_LAYOUT = {
  // Full file is a 28-column raw export (STATE, LOT, CROP, GRADE, CRPT,
  // BRANCH, NAME, CR, PAN, TEL, BAG, QTY, PRICE, AMOUNT, CODE, BUYER,
  // BUYER1, SALE, INVO, PQTY, PRATE, PURAMT, COM, CGST, SGST, IGST,
  // ADVANCE, BALANCE). Portrait is impossible — stays landscape.
  full_file: 'landscape',
  // 12 aggregated money columns — needs the wider landscape page.
  payment_party_wise: 'landscape',
  // 14 columns, eleven of them money running to eight figures — portrait
  // would shrink the rupee cells past readable.
  sales_journal: 'landscape',
  // Promoted 2026-09-02, when cells stopped wrapping. Wrapping had been
  // hiding how wide these three really are: a long name simply flowed onto a
  // second line. With one line per cell the same page has to be paid for in
  // clipped names instead, and in portrait these were the worst in the app —
  // 19% of bank_payment's cells ellipsized, 12% of the other two. Landscape
  // takes all three to none.
  //   bank_payment  8 columns, but four are long strings (IFSC, A/C NO,
  //                 NAME, ADDRESS) — an address does not fit a portrait share.
  //   tally_purchase 15 columns, five of them free text.
  //   sales_taxes    15 columns, TRADERNAME beside eleven money columns.
  bank_payment:   'landscape',
  tally_purchase: 'landscape',
  sales_taxes:    'landscape',
  // Both purchase journals carry wide text columns (name, place, GSTIN/PAN)
  // beside their money columns, and the screen's own Export PDF asked for
  // landscape for exactly that reason.
  purchase_journal_dealer: 'landscape',
  purchase_journal_agri:   'landscape',
  // 8-column party rollups with money columns — landscape avoids truncation.
  dealer_list_party_wise: 'landscape',
  pooler_list_consolidated: 'landscape',
  // Per-lot payment now carries seller-level Advance + Discount columns on top
  // of the money columns — landscape keeps the wide values from wrapping.
  payment: 'landscape',
  // 18 / 17 wide registers — portrait can't fit them.
  purchase_register: 'landscape',
  sales_register: 'landscape',
  pending_sales_register: 'landscape',
  // 12 columns, four of them free text (seller, place, phone, branch).
  godown_register: 'landscape',
  // Pooler register has 9 columns (Qty/Rate/Value + P_Qty/P_Rate/PurAmt);
  // portrait squeezes the money columns until values truncate. Go landscape.
  pooler_individual: 'landscape',
};

// Content-aware autofit is now the DEFAULT for every table PDF: each column
// is sized to its widest value (header + up to 400 sampled cells), clamped
// so no column takes more than 35% of the page, then scaled to fill the
// width exactly. It began as an opt-in for Lot Payment alone, which left
// every other report on fixed `width` weights that were guesses made before
// anyone knew how long a real seller's name would be — so long values wrapped
// or clipped while neighbouring columns sat half empty.
//
// Anything listed here opts back OUT and keeps its declared weights. Use it
// for a report whose column widths are prescribed by a form layout rather
// than chosen for readability.
const PDF_NO_AUTOFIT = new Set([]);
const PDF_AUTOFIT = { has: (type) => !PDF_NO_AUTOFIT.has(type) };

// Per-type row preprocessing: add a serial-number column, optionally group
// rows by a name field with a subtotal row inserted after each group. Keys
// here line up with the COLS definitions (e.g. `_sn` for the SL.NO column,
// `poolername` for group-by). See `preprocessRows` for semantics.
const ROW_PREPROCESS = {
  // Bank payment — flat sequential serial.
  bank_payment: {
    serialKey: '_sn',
  },
  // Pooler register — serial restarts per pooler name; subtotal of qty,
  // amount, pqty, puramt at the end of each pooler's rows.
  pooler_register: {
    serialKey: '_sn',
    groupByKey: 'poolername',
    subtotalKeys: ['qty', 'gross_qty', 'amount', 'pqty', 'puramt'],
    subtotalLabelKey: 'poolername',
  },
  // Dealer list — one row per BRANCH the dealer sold from. Per-dealer
  // "<NAME> TOTAL" rows were dropped per user request (subtotalRow:false), so
  // the SL.NO still numbers the DEALER — printed on their first branch row and
  // blank on any further ones. Grouped on the composite `_party` (name + GSTIN)
  // so two dealers who share a name don't collapse into one block.
  dealer_list: {
    serialKey: '_sn',
    groupByKey: '_party',
    groupLabelKey: 'name',
    subtotalRow: false,
  },
  // Party-wise rollup, broken out per branch under each party. Same
  // no-subtotal rule as the plain Dealer List above.
  dealer_list_party_wise: {
    serialKey: '_sn',
    groupByKey: '_party',
    groupLabelKey: 'name',
    subtotalRow: false,
  },
  pooler_list_consolidated: {
    serialKey: '_sn',
  },
  // Planter list — flat sequential serial (no grouping).
  planter_list: {
    serialKey: '_sn',
  },
  // Party-wise payment summary — one row per party already, just a flat serial.
  payment_party_wise: {
    serialKey: '_sn',
  },
  // Payment summary — serial restarts per pooler name; subtotal of bag, qty,
  // amount, pqty, puramt, discount, payable at the end of each pooler's rows.
  payment: {
    serialKey: '_sn',
    groupByKey: 'poolername',
    subtotalKeys: ['bag', 'qty', 'amount', 'pqty', 'puramt', 'discount', 'payable', 'advance'],
    subtotalLabelKey: 'poolername',
  },
  // Lot Payment is a FLAT, lot-ordered list (no place grouping) — it has no
  // ROW_PREPROCESS entry, so its rows render straight through with just the
  // grand-total row from TOTAL_KEYS.lot_payment.
};

async function getRowsForType(db, type, auctionId, cfg, extra) {
  // SB Sample Refund (Kgs) — added back per lot to form Gross Qty on the
  // dealer/pooler lists. Read the same way as the XLSX exports so PDF and
  // Excel reconcile.
  const sbRefund = Number((require('./company-config').getSettingsFlat(db) || {}).sb_refund) || 0;
  switch (type) {
    case 'lot_slip':
      return db.all(
        `SELECT state, lot_no as lot, name, grade, bags as bag, qty, litre
         FROM lots WHERE auction_id = ? ${extra.state ? 'AND state = ?' : ''}
         ORDER BY lot_no`, extra.state ? [auctionId, extra.state] : [auctionId]);

    case 'lot_slip_after':
      return db.all(
        `SELECT state, lot_no as lot, name, bags as bag, qty, price, amount, code
         FROM lots WHERE auction_id = ? ${extra.state ? 'AND state = ?' : ''}
         ORDER BY lot_no`, extra.state ? [auctionId, extra.state] : [auctionId]);

    case 'lot_buyer':
      return db.all(
        `SELECT lot_no AS lot,
                COALESCE(NULLIF(buyer1,''), buyer) AS buyer,
                sale AS place,
                bags AS bag, qty
           FROM lots WHERE auction_id = ? ORDER BY lot_no`, [auctionId]);

    // Must stay identical to exportChecklist's query in exports.js so the
    // PDF and the XLSX list the same lots in the same order.
    case 'checklist':
      return db.all(
        `SELECT lot_no AS lot,
                COALESCE(dummy_code,'') AS dummy,
                code AS buyer,
                bags AS bag,
                qty,
                CASE WHEN UPPER(TRIM(COALESCE(sale,''))) = 'W' THEN 'WD'
                     ELSE UPPER(TRIM(COALESCE(sale,''))) END AS sale
           FROM lots WHERE auction_id = ? ORDER BY lot_no`, [auctionId]);

    // Built by exports.js so the PDF deals the lots into the same two blocks
    // (and the same buyer codes) as the spreadsheet.
    case 'lot_verification':
      return lotVerificationData(db, auctionId).rows;

    // Carries its per-code "<CODE> Total" rows through as _isSubtotal, which
    // the renderer already draws as a strip — the same block structure the
    // sheet is read by.
    case 'lot_verification_2':
      return lotVerification2Data(db, auctionId).rows;

    // The invoice register, closed by a highlighted "Total" row — the same
    // shape the Journals screen's Export PDF builds. The rows come from the
    // very call that screen's table is drawn from (getSalesJournal, via
    // /api/journals/sales) and that its spreadsheet is built from, with the
    // same cfg, so all three agree about proforma mode. The sale-type ledger
    // breakdown is NOT appended here — it is a boxed block below the table,
    // supplied through PDF_SUMMARY.
    case 'sales_journal': {
      const calc = require('./calculations');
      const rows = calc.getSalesJournal(db, auctionId, extra.saleType, cfg);
      if (!rows.length) return rows;
      const total = { _isSubtotal: true, buyer1: 'Total' };
      for (const k of SALES_JOURNAL_TOTAL_KEYS) {
        total[k] = rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
      }
      return [...rows, total];
    }

    // The dealer and agriculturist purchase registers, from the same call the
    // Journals screen's table is drawn from (/api/journals/purchase) and the
    // same one exportPurchaseJournal builds its spreadsheet from — so the
    // screen, the sheet and the print can never list different purchases.
    // Totals come from the generic strip (see TOTAL_KEYS), not from a row
    // appended here.
    case 'purchase_journal_dealer':
      return require('./calculations').getPurchaseJournal(db, auctionId, 'dealer');

    case 'purchase_journal_agri':
      return require('./calculations').getPurchaseJournal(db, auctionId, 'agri');

    case 'lot_name': {
      const rows = db.all(
        `SELECT lot_no AS lot, name, sale AS place,
                bags AS bag, qty, price
           FROM lots WHERE auction_id = ? ORDER BY lot_no`, [auctionId]);
      rows.forEach(r => { r.control = ''; });
      return rows;
    }

    case 'lot_payment':
      // Must stay in lock-step with exportLotPayment's query in exports.js so
      // the PDF and the XLSX list the same lots, in the same lot-number order,
      // with the same columns (incl. the trailing repeated lot as `lot2`).
      //
      // BILL AMT = `lots.balance`, the seller's PAYABLE (amount + refund less
      // commission, handling and GST) — NOT `amount`, which is the gross
      // qty × price. See the note on exportLotPayment for the full formula.
      return db.all(
        `SELECT lot_no AS lot, branch AS br, name, qty, price AS rate,
                balance AS cost, lot_no AS lot2
           FROM lots WHERE auction_id = ?
           ORDER BY CAST(lot_no AS INTEGER), lot_no`, [auctionId]);

    case 'price_list':
      return db.all(
        `SELECT lot_no as lot, bags as bag, qty, price, code, buyer as bidder
         FROM lots WHERE auction_id = ? ORDER BY lot_no`, [auctionId]);

    case 'price_list_before': {
      // Denormalise ano + date onto each row so the printed sheet stays
      // intelligible without the meta header. CODE and TRADE NAME are
      // left blank for buyers to fill in by hand during the pre-trade walk.
      const lots = db.all(
        `SELECT a.ano AS ano, a.date AS date,
                l.lot_no AS lot, l.bags AS bag, l.qty AS qty
           FROM lots l
           JOIN auctions a ON a.id = l.auction_id
          WHERE l.auction_id = ?
          ORDER BY l.lot_no`, [auctionId]);
      // Render date using the operator's configured `date_format`.
      const dateFmt = (cfg && cfg.date_format) || 'dd/mm/yyyy';
      return lots.map(r => ({
        ...r,
        date: formatDateForDisplay(r.date, dateFmt),
        code: '',
        trade_name: '',
      }));
    }

    case 'bank_payment': {
      const { getBankPaymentData } = require('./calculations');
      const rows = getBankPaymentData(db, auctionId, cfg);
      // For PDF display, combine address1 + address2 (city) + pin into a
      // single ADDRESS column. The underlying data still has the original
      // separate fields (used by XLSX export for the bank-required format).
      return rows.map(r => ({
        ...r,
        address_combined: [r.address1, r.address2, r.pin]
          .filter(s => s != null && String(s).trim() !== '').join(', '),
      }));
    }

    case 'pooler_register': {
      const rows = db.all(
        `SELECT state, lot_no as lot, name as poolername, branch as br, qty, price, amount
         FROM lots WHERE auction_id = ? AND amount > 0 ORDER BY name`, [auctionId]);
      for (const r of rows) r.gross_qty = (Number(r.qty) || 0) + sbRefund;
      return rows;
    }

    case 'full_file':
      return db.all(`SELECT * FROM lots WHERE auction_id = ? ORDER BY lot_no`, [auctionId]);

    case 'collection':
      return db.all(
        `SELECT branch, name, cr, bags as bag, qty, litre, grade
         FROM lots WHERE auction_id = ? ORDER BY branch, name`, [auctionId]);

    case 'dealer_list': {
      // Pre-auction snapshot — NO amount>0 gate (lots aren't priced yet), and
      // matches the XLSX exportDealerList exactly: strict GSTIN via
      // hasValidGstinSql, exclude reserved lots, clean the GSTIN prefix.
      const { hasValidGstinSql } = require('./calculations');
      // One row per dealer PER BRANCH. Branch is normalised to '—' when the
      // lot carries none, so an unbranched lot still lands on a visible row
      // instead of silently merging into the neighbouring branch.
      const rows = db.all(
        `WITH cleaned AS (
           SELECT state, name, lot_no, bags, qty,
                  NULLIF(TRIM(COALESCE(branch,'')),'') AS branch,
                  UPPER(TRIM(CASE
                    WHEN LOWER(SUBSTR(TRIM(cr),1,5)) = 'gstin'
                      THEN LTRIM(SUBSTR(TRIM(cr),6), '. :-')
                    ELSE TRIM(cr) END)) AS gstin
             FROM lots
            WHERE auction_id = ? AND COALESCE(reserved,0) = 0 AND COALESCE(godown,0) = 0
              AND ${hasValidGstinSql('cr')}
         )
         SELECT state, name, gstin, COALESCE(branch,'—') AS branch,
                COUNT(lot_no) as lots, SUM(bags) as bags, SUM(qty) as qty
           FROM cleaned GROUP BY state, name, gstin, branch
          -- Case-insensitive alphabetical by dealer name; must match the XLSX
          -- twin in exports.js so both formats list dealers in one order.
          ORDER BY UPPER(TRIM(name)), gstin, state, branch`, [auctionId]);
      for (const r of rows) {
        r.gross_qty = (Number(r.qty) || 0) + (Number(r.lots) || 0) * sbRefund;
        r._party = `${r.name || ''}|${r.gstin || ''}`;
      }
      return rows;
    }

    case 'dealer_list_party_wise':
      // Same GSTIN-cleaning rule as the XLSX exportDealerListPartyWise, so PDF
      // and Excel reconcile. Grouped strictly per party (name + GSTIN) + amount.
      {
        const rows = db.all(
          `WITH cleaned AS (
             SELECT state, name, lot_no, bags, qty, amount,
                    NULLIF(TRIM(COALESCE(branch,'')),'') AS branch,
                    UPPER(TRIM(
                      CASE
                        WHEN LOWER(SUBSTR(TRIM(cr),1,5)) = 'gstin'
                          THEN LTRIM(SUBSTR(TRIM(cr),6), '. :-')
                        ELSE TRIM(cr)
                      END
                    )) AS gstin
               FROM lots
              WHERE auction_id = ? AND amount > 0
           )
           SELECT state, name, gstin, COALESCE(branch,'—') AS branch,
                  COUNT(lot_no) as lots, SUM(bags) as bags, SUM(qty) as qty,
                  SUM(amount) as amount
             FROM cleaned
            WHERE LENGTH(gstin) = 15 AND gstin NOT GLOB '*[^0-9A-Z]*'
            GROUP BY name, gstin, branch
            ORDER BY UPPER(TRIM(name)), gstin, branch`, [auctionId]);
        for (const r of rows) {
          r.gross_qty = (Number(r.qty) || 0) + (Number(r.lots) || 0) * sbRefund;
          r._party = `${r.name || ''}|${r.gstin || ''}`;
        }
        return rows;
      }

    case 'pooler_list_consolidated': {
      const rows = db.all(
        `SELECT name, MAX(cr) as cr,
                COUNT(lot_no) as lots, SUM(bags) as bags, SUM(qty) as qty,
                SUM(amount) as value, SUM(bilamt) as billamount
           FROM lots WHERE auction_id = ? AND amount > 0
          GROUP BY name ORDER BY name`, [auctionId]);
      for (const r of rows) r.gross_qty = (Number(r.qty) || 0) + (Number(r.lots) || 0) * sbRefund;
      return rows;
    }

    case 'planter_list': {
      // Grade-1 planter list — pre-trade, so NO amount>0 gate. CR prefix
      // stripped to mirror the Dealer List's cleaned GSTIN column.
      const rows = db.all(
        `WITH cleaned AS (
           SELECT name, bags, qty, lot_no,
                  TRIM(CASE
                    WHEN LOWER(SUBSTR(TRIM(cr),1,3)) = 'cr.'
                      THEN LTRIM(SUBSTR(TRIM(cr),4), '. :-')
                    ELSE TRIM(cr)
                  END) AS cr
             FROM lots
            WHERE auction_id = ? AND TRIM(COALESCE(grade,'')) = '1'
         )
         SELECT name, cr, COUNT(lot_no) as lots, SUM(bags) as bags, SUM(qty) as qty
           FROM cleaned GROUP BY name, cr ORDER BY name`, [auctionId]);
      // Same gross rule as the XLSX form (exports.js exportPlanterList) and
      // as the Dealer List above — net qty + one SB Sample Refund per lot.
      for (const r of rows) r.gross_qty = (Number(r.qty) || 0) + (Number(r.lots) || 0) * sbRefund;
      return rows;
    }

    case 'sales_taxes':
      return db.all(
        // `bag`, not `bags` — invoices spells it singular (db.js:386). Same
        // fix as the XLSX path in exports.js; the two queries are duplicates.
        `SELECT state, sale, invo, buyer1 as tradername, bag, qty,
          amount as cardamom_cost, gunny as gunny_cost,
          cgst, sgst, igst, tcs, pava_hc as transport, ins as insurance, tot as total
         FROM invoices WHERE ano = (SELECT ano FROM auctions WHERE id = ?)
         ORDER BY sale, invo`, [auctionId]);

    case 'payment': {
      // Payment Summary shows COMMISSION (lots.com) — matches the
      // Payments-tab change from Discount to Commission. Seller-level Advance
      // (deducted from Payable) and display-only Discount come from
      // getPaymentSummary and are emitted once per seller (first lot row).
      const _rows = db.all(
        `SELECT name as poolername, lot_no as lot, bags as bag, qty, price, amount,
          com as commission, balance as payable
         FROM lots WHERE auction_id = ? AND amount > 0
         ORDER BY state, name`, [auctionId]);
      const { getPaymentSummary } = require('./calculations');
      const _summ = getPaymentSummary(db, auctionId, extra && extra.state, cfg) || [];
      const _adv = {}, _disc = {};
      _summ.forEach(s => {
        const k = String(s.name || '').trim().toUpperCase();
        _adv[k]  = Number(s.advance) || 0;
        _disc[k] = Number(s.seller_discount) || 0;
      });
      const _seen = new Set();
      return _rows.map(r => {
        const k = String(r.poolername || '').trim().toUpperCase();
        const first = !_seen.has(k);
        if (first) _seen.add(k);
        return { ...r, advance: first ? (_adv[k] || 0) : 0, discount: first ? (_disc[k] || 0) : 0 };
      });
    }

    case 'payment_party_wise': {
      // Aggregated per-party rollup — reuse the same source as the Payments
      // tab and the XLSX party-wise export so all three agree (incl. TDS).
      const { getPaymentSummary } = require('./calculations');
      const rows = getPaymentSummary(db, auctionId, extra && extra.state, cfg) || [];
      return rows.map(r => ({
        poolername: r.name || '',
        lots:       Number(r.lot_count) || 0,
        qty:        Number(r.total_qty) || 0,
        amount:     Number(r.total_amount) || 0,
        purchase:   Number(r.purchase_value) || 0,
        commission: Number(r.total_commission) || 0,
        gst:        Number(r.total_tax) || 0,
        tds:        Number(r.tds) || 0,
        net:        Number(r.net_amount) || 0,
        advance:    Number(r.advance) || 0,
        payable:    Number(r.total_payable) || 0,
        discount:   Number(r.seller_discount) || 0,
      }));
    }

    case 'tally_purchase': {
      const mode = (cfg && cfg.business_mode || 'e-Auction').toLowerCase();
      const discountCol = (mode === 'auction') ? 'advance' : 'refund';
      return db.all(
        // ADD is a SQLite keyword — the alias must be quoted. Same fix as
        // the XLSX path in exports.js; the two queries are duplicates.
        `SELECT name, padd as "add", ppla as place, cr as gstin, tel,
          lot_no as lot, bags as bag, pqty as qty, prate as price, puramt as amount,
          cgst, sgst, igst, ${discountCol} as discount, puramt as bilamt
         FROM lots WHERE auction_id = ? AND amount > 0
          AND cr NOT LIKE 'GSTIN.%'
         ORDER BY name`, [auctionId]);
    }

    // Straight through to the shared builder — no query of its own, so the
    // PDF cannot list a different set of lots from the spreadsheet.
    case 'planter_disbursement':
      return planterDisbursementRows(db, auctionId, cfg);

    case 'dealer_disbursement':
      return dealerDisbursementRows(db, auctionId, cfg);

    case 'tds_return': {
      const { getTDSReturnData } = require('./calculations');
      return getTDSReturnData(db, extra.from, extra.to, 'invoice');
    }

    case 'purchase_register': {
      const { getPurchaseRegister } = require('./calculations');
      const mode = (cfg && cfg.business_mode) || 'e-Auction';
      return getPurchaseRegister(db, {
        auctionId: auctionId || (extra && extra.auctionId) || null,
        from: extra && extra.from, to: extra && extra.to, mode,
      });
    }

    case 'godown_register': {
      const { getGodownRegister } = require('./calculations');
      return getGodownRegister(db, {
        auctionId: auctionId || (extra && extra.auctionId) || null,
        from: extra && extra.from, to: extra && extra.to,
        party: extra && extra.party, traderId: extra && extra.traderId,
        branch: extra && extra.branch,
      });
    }

    case 'sales_register': {
      const { getSalesRegister } = require('./calculations');
      return getSalesRegister(db, {
        auctionId: auctionId || (extra && extra.auctionId) || null,
        from: extra && extra.from, to: extra && extra.to,
        saleType: extra && extra.saleType,
      });
    }
    case 'pending_sales_register': {
      const { getPendingSalesRegister } = require('./calculations');
      return getPendingSalesRegister(db, {
        auctionId: auctionId || (extra && extra.auctionId) || null,
        from: extra && extra.from, to: extra && extra.to,
        // The party filter is the buyer CODE — the PDF has to carry it or a
        // one-buyer screen would print as every buyer.
        buyerCode: extra && extra.buyerCode,
      });
    }

    default:
      throw new Error(`Unknown export type: ${type}`);
  }
}

// Summary-row builders for the per-party registers — mirror the XLSX
// INDIVIDUAL_REG_DEFS so PDF and XLSX show the same TOTAL / Sold / Withdrawn /
// Closing Balance lines. Each returns rows flagged `_isSubtotal` so the
// generic renderer styles them as yellow strips.
const INDIVIDUAL_PDF_SUMMARY = {
  pooler_individual: (s) => ([
    { _isSubtotal: true, tno: 'Total',     qty: s.qty,     value: s.value, refund: s.refund, commission: s.commission, gst: s.gst, billamount: s.billamount },
    { _isSubtotal: true, tno: 'Sold',      qty: s.soldQty, value: s.soldValue },
    { _isSubtotal: true, tno: 'Withdrawn', qty: s.wdQty,   value: s.wdValue },
  ]),
  seller_individual: (s) => ([
    { _isSubtotal: true, date: 'Total',           qty: s.qty, invoice: s.invoice },
    { _isSubtotal: true, date: 'Closing Balance', invoice: s.closing },
  ]),
  merchant_individual: (s) => ([
    { _isSubtotal: true, date: 'Total',           qty: s.qty, invoice: s.invoice, receipt: s.receipt },
    { _isSubtotal: true, date: 'Closing Balance', invoice: s.closing },
  ]),
};
const INDIVIDUAL_PDF_GRANDKEYS = {
  pooler_individual: { keys: ['qty', 'value', 'refund', 'commission', 'gst', 'billamount'], label: 'tno' },
  seller_individual: { keys: ['qty', 'invoice'], label: 'date' },
  merchant_individual: { keys: ['qty', 'invoice', 'receipt'], label: 'date' },
};

async function renderIndividualRegisterPdf(db, type, extra) {
  const { getPoolerRegister, getSellerRegister, getMerchantRegister } = require('./calculations');
  // The party identity travels through so a shared name prints ONE person's
  // rows, matching the on-screen register. Passed as-is, not `|| null`: ''
  // is a real pick (no seller master / unregistered buyer), not "unspecified".
  const opts = {
    from: extra.from || null, to: extra.to || null, party: extra.party || null,
    traderId: (extra.traderId === undefined ? null : extra.traderId),
    gstin: (extra.gstin === undefined ? null : extra.gstin),
    status: extra.status || '',
    refs: extra.refs || null,
  };
  const data = type === 'seller_individual' ? getSellerRegister(db, opts)
             : type === 'merchant_individual' ? getMerchantRegister(db, opts)
             : getPoolerRegister(db, opts);
  const summaryFn = INDIVIDUAL_PDF_SUMMARY[type];
  // Flatten parties into one row list: section banner → rows → summary lines.
  const rows = [];
  data.parties.forEach((p) => {
    rows.push({ _isSection: true, label: p.name, gstin: p.gstin, phone: p.phone });
    p.rows.forEach(r => rows.push(r));
    summaryFn(p.summary).forEach(r => rows.push(r));
  });
  // Grand total strip across every party.
  const gk = INDIVIDUAL_PDF_GRANDKEYS[type];
  let totals = null;
  if (data.parties.length) {
    totals = {};
    gk.keys.forEach(k => {
      totals[k] = data.parties.reduce((s, p) => s + (Number(p.summary[k]) || 0), 0);
    });
    totals[gk.label] = 'GRAND TOTAL';
  }
  const subtitle = (opts.from && opts.to) ? `Period: ${opts.from} to ${opts.to}` : 'All dates';
  return renderTablePdf({
    title: TITLES[type] || type,
    subtitle,
    columns: COLS[type],
    rows,
    totals,
    layout: PDF_LAYOUT[type],
    companyHeader: getCompanyHeader(db),
  });
}

// ── THARAI LIST ──────────────────────────────────────────────────────
// Bespoke, not renderTablePdf: the two sides sit SIDE BY SIDE. Stacking
// them as two sections would be less code, but the point of the office's
// sheet is that a whole trade's buyers fit on one page you take in at a
// glance — ~18 inter and ~33 local buyers stacked run past the bottom of
// an A4 and lose exactly that.
//
// Both sides come from tharaiListData in exports.js, the same function the
// spreadsheet uses, so the two renderings cannot disagree.
async function renderTharaiListPdf(db, auctionId, cfg, extra) {
  // Buyer code or dummy code — the install's default, overridable per
  // download with ?by=. Same resolver the spreadsheet uses.
  const d = tharaiListData(db, auctionId, {
    byDummy: resolveTharaiBasis(cfg, extra && extra.by) });
  const a = db.get('SELECT ano, date FROM auctions WHERE id = ?', [auctionId]) || {};
  let dateFmt = 'dd/mm/yyyy';
  try { dateFmt = require('./company-config').getSettingsFlat(db).date_format || dateFmt; }
  catch (_) { /* settings unavailable — fall back to the default */ }

  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 24 });
  attachPdfkitWatermark(doc, db, 'reports');   // faint company logo — see pdf/watermark.js
  const buffers = [];
  doc.on('data', b => buffers.push(b));

  const m = 24;
  const usableW = doc.page.width - m * 2;
  const pageBottom = doc.page.height - m;

  let y = drawCompanyHeader(doc, getCompanyHeader(db) || {}, {
    x: m, y: m, width: usableW,
    title: 'Tharai List',
    metaLines: [
      a.ano ? `e-AUCTION No: ${a.ano}` : '',
      a.date ? `Date: ${formatDateForDisplay(a.date, dateFmt)}` : '',
    ].filter(Boolean),
  });

  // Two equal tables with a gutter between them. Each is BUYER / QTY / BAGS.
  //
  // FACE. The sheet was set in 8pt, which is a size you lean in to read. It
  // is checked against the Checklist across a desk, often by someone holding
  // the printout at arm's length, so it is set in 11pt with the row pitch
  // opened to match. The reference trade's 33 local buyers still land on one
  // page at this size — that one-page property is the whole point of the
  // side-by-side layout, and it is what caps how far the face can go.
  const GUT = 18;
  const tableW = (usableW - GUT) / 2;
  const COL = [0.34, 0.42, 0.24];               // buyer / qty / bags
  const FS = 11;                                // body + header face
  const ROW_H = 16, HEAD_H = 20;

  // One side, drawn from `top`, returning the y it finished at. Called once
  // per side per page so both sides advance in step and the page break is
  // taken on whichever side is longer.
  const drawSide = (side, x, top, from, count) => {
    // Each side stops at ITS OWN last buyer. The two lists are different
    // lengths — 18 inter against 33 local on the reference trade — and
    // padding the shorter one to match drew fifteen empty ruled rows under
    // it, which the office's sheet does not have.
    const n = Math.max(0, Math.min(count, side.rows.length - from));
    if (n <= 0) return top;

    const w = COL.map(f => tableW * f);
    const cx = [x, x + w[0], x + w[0] + w[1]];
    let yy = top;

    doc.rect(x, yy, tableW, HEAD_H).fillAndStroke('#E8E4DD', '#999');
    doc.font('Helvetica-Bold').fontSize(FS).fillColor('#000');
    // The side's name rides in its own header rather than only on its total
    // row, so a page carrying one side's overflow still says which side it
    // is. The spreadsheet heads its columns the same way.
    [`${side.label} ${d.codeLabel.toUpperCase()}`, 'Qty', 'Bags'].forEach((h, i) => {
      doc.text(h, cx[i] + 3, yy + (HEAD_H - FS) / 2,
        { width: w[i] - 6, align: i === 0 ? 'left' : 'right', lineBreak: false });
    });
    yy += HEAD_H;

    const tableTop = yy;
    doc.font('Helvetica').fontSize(FS);
    for (let i = from; i < from + n; i++) {
      const r = side.rows[i];
      const ty = yy + (ROW_H - FS) / 2;
      // A code carrying a lot stopped in Price Entry gets an amber band. The
      // figures are untouched — a stopped lot was still sold and still
      // arrived, so it stays inside its side's totals and the bag
      // reconciliation still foots. Drawn BEFORE the text, and the same tint
      // the spreadsheet uses, so the two renderings read alike.
      if (r.held) {
        doc.rect(x, yy, tableW, ROW_H).fillAndStroke('#FEF3C7', '#FEF3C7');
      }
      doc.fillColor('#000')
         .text(String(r.code), cx[0] + 3, ty, { width: w[0] - 6, lineBreak: false })
         .text(fmtQty(r.qty),  cx[1] + 3, ty, { width: w[1] - 6, align: 'right', lineBreak: false })
         .text(String(r.bags), cx[2] + 3, ty, { width: w[2] - 6, align: 'right', lineBreak: false });
      doc.moveTo(x, yy + ROW_H).lineTo(x + tableW, yy + ROW_H)
         .lineWidth(0.3).strokeColor('#CCC').stroke();
      yy += ROW_H;
    }

    // The side's own total, on its last page only.
    const last = from + n >= side.rows.length;
    if (last) {
      doc.rect(x, yy, tableW, ROW_H + 2).fillAndStroke('#F2EFE9', '#999');
      const ty = yy + (ROW_H + 2 - FS) / 2;
      doc.font('Helvetica-Bold').fontSize(FS).fillColor('#000')
         .text(side.label,             cx[0] + 3, ty, { width: w[0] - 6, lineBreak: false })
         .text(fmtQty(side.qty),       cx[1] + 3, ty, { width: w[1] - 6, align: 'right', lineBreak: false })
         .text(String(side.bags),      cx[2] + 3, ty, { width: w[2] - 6, align: 'right', lineBreak: false });
      yy += ROW_H + 2;
    }

    // Column verticals + outer border, drawn once the extent is known.
    for (let i = 1; i < cx.length; i++) {
      doc.moveTo(cx[i], tableTop - HEAD_H).lineTo(cx[i], yy).lineWidth(0.3).strokeColor('#888').stroke();
    }
    doc.rect(x, tableTop - HEAD_H, tableW, yy - tableTop + HEAD_H)
       .lineWidth(0.6).strokeColor('#666').stroke();
    return yy;
  };

  const inter = { rows: d.inter, label: 'INTER', bags: d.tally.I.bags, qty: d.tally.I.qty };
  const local = { rows: d.local, label: 'LOCAL', bags: d.tally.L.bags, qty: d.tally.L.qty };

  // Page the two sides together: however many rows fit below the header,
  // both sides draw that many before we break.
  const longest = Math.max(inter.rows.length, local.rows.length);
  let drawn = 0;
  while (drawn < longest || drawn === 0) {
    const room = Math.floor((pageBottom - y - HEAD_H - (ROW_H + 2) - 4) / ROW_H);
    const take = Math.max(1, Math.min(room, longest - drawn));
    const yL = drawSide(inter, m,                    y, drawn, take);
    const yR = drawSide(local, m + tableW + GUT,     y, drawn, take);
    y = Math.max(yL, yR);
    drawn += take;
    if (drawn < longest) { doc.addPage(); y = m; }
  }

  // The reconciliation box: this sheet's reason for existing is that these
  // three bag counts add up to the trade's own, so it is stated rather than
  // left to be worked out. UNCLASSIFIED appears only when a lot has no sale
  // type yet — otherwise the line would read "0" on every healthy trade.
  const lines = [
    ['INTER', inter.bags], ['LOCAL', local.bags], ['WD', d.tally.W.bags],
  ];
  if (d.tally.other.bags) lines.push(['UNCLASSIFIED', d.tally.other.bags]);
  // Memo line — see the spreadsheet's box for why STOPPED sits outside the
  // INTER/LOCAL/WD arithmetic that foots to TOTAL.
  if (d.stopped && d.stopped.bags) lines.push(['STOPPED', d.stopped.bags]);

  const LINE_H = 18;
  const boxH = 20 + lines.length * LINE_H + 22;
  if (y + boxH + 8 > pageBottom) { doc.addPage(); y = m; }
  y += 10;
  const boxW = 230, VALW = 62;
  doc.rect(m, y, boxW, boxH).fillAndStroke('#FAF8F4', '#999');
  doc.font('Helvetica-Bold').fontSize(FS).fillColor('#000')
     .text('BAGS', m + 8, y + 5, { width: boxW - 16, lineBreak: false });
  let ly = y + 22;
  doc.font('Helvetica').fontSize(FS);
  for (const [k, v] of lines) {
    doc.fillColor('#000')
       .text(k, m + 8, ly + 3, { width: boxW - VALW - 16, lineBreak: false })
       .text(String(v), m + boxW - VALW - 8, ly + 3, { width: VALW, align: 'right', lineBreak: false });
    ly += LINE_H;
  }
  doc.moveTo(m, ly).lineTo(m + boxW, ly).lineWidth(0.6).strokeColor('#999').stroke();
  doc.font('Helvetica-Bold').fontSize(FS)
     .text('TOTAL', m + 8, ly + 4, { width: boxW - VALW - 16, lineBreak: false })
     .text(String(d.totalBags), m + boxW - VALW - 8, ly + 4, { width: VALW, align: 'right', lineBreak: false });

  doc.end();
  return new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
    doc.on('error', reject);
  });
}

async function exportPdf(db, type, auctionId, cfg, extra = {}) {
  if (type === 'tharai_list') {
    return renderTharaiListPdf(db, auctionId, cfg, extra);
  }
  if (type === 'pooler_individual' || type === 'seller_individual' || type === 'merchant_individual') {
    return renderIndividualRegisterPdf(db, type, extra);
  }
  // Specialized renderers — these don't use the generic table layout.
  if (type === 'lot_slip') {
    return auctionReports.lotSlipPdf(db, auctionId, cfg, extra);
  }
  if (type === 'lot_buyer') {
    return auctionReports.lotBuyerPdf(db, auctionId, cfg, extra);
  }
  if (type === 'lot_name') {
    return auctionReports.lotNamePdf(db, auctionId, cfg, extra);
  }
  if (type === 'collection') {
    return auctionReports.collectionPdf(db, auctionId);
  }
  if (type === 'trade_report') {
    return auctionReports.tradeReportPdf(db, auctionId, extra || {});
  }
  if (type === 'trade_report_invoice') {
    return auctionReports.tradeReportPdf(db, auctionId, { ...(extra || {}), invoiceWise: true });
  }
  if (type === 'full_file') {
    throw new Error('Full File is XLSX-only — PDF version is not supported (too many columns to fit on a page).');
  }

  let columns = COLS[type];
  if (!columns) throw new Error(`No PDF column def for type: ${type}`);
  // The Checklist's ALT CODE / BUYER columns are per-install switches. Narrow OUR
  // spec through exports.js's shared rule — the same call the XLSX makes — so a
  // site that hides a column hides it in both formats while each keeps its own
  // widths. COLS.checklist stays the full six-column spec; this never mutates it.
  if (type === 'checklist') columns = checklistVisibleCols(columns, cfg);

  let rows = await getRowsForType(db, type, auctionId, cfg, extra);

  // Per-type row preprocessing: serial numbers + group-by-name subtotals.
  const ppCfg = ROW_PREPROCESS[type];
  if (ppCfg) {
    rows = preprocessRows(rows, ppCfg);
  }

  const totalKeys = TOTAL_KEYS[type] || [];
  const totals = totalKeys.length && rows.length ? (() => {
    const t = sumKeys(rows.filter(r => !r._isSubtotal), totalKeys);
    // Place "TOTAL" in the first non-serial column so the label is visible.
    // If column[0] is the SL.NO column, the label goes in column[1] instead.
    // TOTAL_LABEL_KEY overrides both for a report whose first column is too
    // narrow to hold the word: autofit sizes that column to its own short
    // values, and the label comes out ellipsized to "TO…".
    const forced = TOTAL_LABEL_KEY[type];
    const labelCol = forced ? columns.find(c => c.key === forced)
                   : (columns[0] && columns[0].key === '_sn') ? columns[1] : columns[0];
    if (labelCol) t[labelCol.key] = 'TOTAL';
    for (const k of TOTAL_LABEL_EXTRA[type] || []) {
      if (rows.some(r => r[k] !== '' && r[k] != null)) t[k] = 'TOTAL';
    }
    return t;
  })() : null;

  let subtitle = '';
  if (type === 'tds_return') {
    subtitle = `Period: ${extra.from || ''} to ${extra.to || ''}`;
  } else if ((type === 'purchase_register' || type === 'sales_register' || type === 'pending_sales_register' || type === 'godown_register') && !auctionId) {
    subtitle = (extra.from && extra.to) ? `Period: ${extra.from} to ${extra.to}` : 'All auctions';
  } else if (auctionId) {
    const auction = db.get('SELECT ano, date, crop_type FROM auctions WHERE id = ?', [auctionId]);
    if (auction) {
      const dateFmt = (cfg && cfg.date_format) || 'dd/mm/yyyy';
      const d = auction.date ? formatDateForDisplay(auction.date, dateFmt) : '';
      // Two clean meta lines, joined by " — " so renderTablePdf can split
      // them back into separate right-side rows. The crop type (ISP/ASP) is
      // omitted — the active preset is already obvious from the logo and
      // company name in the brand block.
      subtitle = `e-AUCTION No: ${auction.ano} — Date: ${d}`;
      if (extra.state) subtitle += ` — State: ${extra.state}`;
      // The register is scoped by the Sale Type filter and drops the SALE
      // column because of it — so the scope has to be stated on the page,
      // exactly as the spreadsheet says it in its meta lines.
      if (type === 'sales_journal' && extra.saleType) subtitle += ` — Type: ${extra.saleType}`;
    }
  }

  return renderTablePdf({
    title: TITLES[type] || type,
    subtitle,
    columns,
    rows,
    totals,
    summary: PDF_SUMMARY[type] ? PDF_SUMMARY[type](db, auctionId, cfg, extra) : null,
    layout: PDF_LAYOUT[type],
    autofit: PDF_AUTOFIT.has(type),
    companyHeader: getCompanyHeader(db),
  });
}

// ── Pooler Certificate ───────────────────────────────────────
// A free-form printable certificate (NOT a table) attesting that a pooler
// registered cardamom lots with us over a date range and was paid a total
// bill amount. Modelled on the sample the user supplied: company letterhead,
// issue date top-right, centered "CERTIFICATE" title, a single body
// paragraph with the pooler's name + address + period + amount (in figures
// and words), and a signature block.
//
// Scope: opts.party selects a single pooler; otherwise one page per pooler
// with lots in range (batch). Requires opts.from + opts.to.
async function renderPoolerCertificatePdf(db, cfg, opts = {}) {
  const { getPoolerRegister } = require('./calculations');
  const { amountToWords } = require('./amount-words');
  if (!opts.from || !opts.to) {
    throw new Error('Certificate needs a From and To date — set the date range first.');
  }
  // traderId narrows to ONE pooler when the picker knew which — without it a
  // shared name certifies both people's lots on separate pages.
  const data = getPoolerRegister(db, {
    from: opts.from, to: opts.to,
    party: opts.party || null,
    // As-is, not `|| null`: '' pins the pooler who has no seller master.
    traderId: (opts.traderId === undefined ? null : opts.traderId),
  });
  const parties = (data.parties || []).filter(p => Number(p.summary && p.summary.billamount) !== 0 || (p.rows && p.rows.length));
  if (!parties.length) throw new Error('No poolers found for the selected period.');

  const header = getCompanyHeader(db);
  const dateFmt = (cfg && cfg.date_format) || 'dd/mm/yyyy';
  const issueDate = formatDateForDisplay(_todayIso(), dateFmt);
  const fromDisp = formatDateForDisplay(opts.from, dateFmt);
  const toDisp   = formatDateForDisplay(opts.to, dateFmt);

  const doc = new PDFDocument({ size: 'A4', margin: 48 });
  attachPdfkitWatermark(doc, db, 'reports');   // faint company logo — see pdf/watermark.js
  const buffers = [];
  doc.on('data', b => buffers.push(b));

  parties.forEach((p, idx) => {
    if (idx > 0) doc.addPage();
    const left = doc.page.margins.left;
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // Letterhead — full company name centred across the whole page width so a
    // long legal name wraps naturally instead of being ellipsized. (The shared
    // drawCompanyHeader packs name+logo+address into a narrow left column and
    // truncates with "…" when the name is long — fine for wide table reports,
    // wrong for a certificate that has the whole page to use.)
    let hy = doc.page.margins.top;
    if (header && header.logoPath) {
      try { doc.image(header.logoPath, left + (width - 46) / 2, hy, { fit: [46, 46] }); hy += 52; }
      catch (_) { /* logo optional */ }
    }
    doc.font('Helvetica-Bold').fillColor('#000');
    let nameSize = 15; doc.fontSize(nameSize);
    // Shrink only if the name would spill past two lines at this size — it
    // still wraps (never truncates) if it's longer than that.
    while (nameSize > 11 && doc.heightOfString(header.name || '', { width, align: 'center' }) > nameSize * 2.4) {
      nameSize -= 0.5; doc.fontSize(nameSize);
    }
    doc.text(header.name || '', left, hy, { width, align: 'center' });
    let ay = doc.y + 2;
    if (header && header.address1) {
      doc.font('Helvetica').fontSize(9).fillColor('#444').text(header.address1, left, ay, { width, align: 'center' });
      ay = doc.y;
    }
    const ruleY = ay + 6;
    doc.moveTo(left, ruleY).lineTo(left + width, ruleY).lineWidth(0.75).strokeColor('#333').stroke();

    // Issue date, top-right below the rule.
    let y = ruleY + 14;
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#000');
    doc.text(`Date: ${issueDate}`, left, y, { width, align: 'right' });

    // Title.
    y += 34;
    const titleText = 'CERTIFICATE';
    doc.font('Helvetica-Bold').fontSize(16);
    const tW = doc.widthOfString(titleText);
    const tX = left + (width - tW) / 2;
    doc.text(titleText, tX, y);
    doc.moveTo(tX, y + 20).lineTo(tX + tW, y + 20).lineWidth(1).strokeColor('#000').stroke();

    // Body paragraph. The key facts — name (PAN), address, from/to dates, and
    // the amount in figures + words — are rendered in BOLD via continued runs.
    y += 54;
    const name = String(p.name || '').trim();
    const pan  = _poolerPan(db, name, p.trader_id);
    const addr = _poolerAddress(db, name, p.trader_id);
    const billamt = Math.round(Number(p.summary && p.summary.billamount) || 0);
    const amtFig = _fmtRupeesWhole(billamt);
    const amtWords = amountToWords(billamt); // e.g. "Rupees Fourteen Lakh …"

    const nameWithPan = pan ? `${name} (PAN: ${pan})` : name;
    const pOpts = { width, align: 'left', lineGap: 6, continued: true };
    doc.fontSize(12).fillColor('#000');
    const run = (txt, bold) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').text(txt, pOpts);
    // First run sets the paragraph origin; the rest continue inline.
    doc.font('Helvetica').text('This is to certify that ', left, y, pOpts);
    run(nameWithPan, true);
    if (addr) { run(', a cardamom Planter/Dealer and a resident of ', false); run(addr, true); }
    else      { run(', a cardamom Planter/Dealer', false); }
    run(' has registered Cardamom lots at our end during the period from ', false);
    run(fromDisp, true);
    run(' to ', false);
    run(toDisp, true);
    run(' and received payment, totally to the tune of Rs. ', false);
    run(`${amtFig}/-`, true);
    run(' (', false);
    run(`${amtWords} Only`, true);
    doc.font('Helvetica').text(') as reported in annexure.',
      { width, align: 'left', lineGap: 6, continued: false });

    // ── Annexure: lot-wise details table ──
    // The certificate paragraph says "as reported in annexure"; this IS that
    // annexure. One row per lot the pooler put up in the period, with a bold
    // TOTAL. Paginates when a pooler has more lots than fit on the page.
    y = doc.y + 24;
    // Lots that carry neither a price nor a bill amount (unsold, withdrawn,
    // still unpriced) are left OUT of the certificate: it attests to payment
    // received, and a row reading "0 / 0" attests to nothing. They contribute
    // nothing to the bill total either, so the annexure still foots to the
    // figure in the paragraph above. The Pooler Register itself keeps showing
    // them — it has to reconcile the full lot list.
    const rows = (Array.isArray(p.rows) ? p.rows : [])
      .filter(r => (Number(r.rate) || 0) !== 0 || (Number(r.billamount) || 0) !== 0);
    // Column layout: proportional widths that sum to `width`.
    const annCols = [
      { key: 'tno',        label: 'ANO',         w: 0.11, align: 'right' },
      { key: 'date',       label: 'Date',        w: 0.16, align: 'left'  },
      { key: 'lot',        label: 'Lot',         w: 0.11, align: 'right' },
      { key: 'qty',        label: 'Qty',         w: 0.18, align: 'right', fmt: fmtQty   },
      { key: 'rate',       label: 'Rate',        w: 0.18, align: 'right', fmt: fmtMoney },
      // Bill Amount rounded to the nearest rupee (no paise) so the annexure
      // matches the whole-rupee figure in the certificate paragraph above.
      { key: 'billamount', label: 'Bill Amount', w: 0.26, align: 'right', fmt: (n) => fmtIndian(n, 0) },
    ];
    const annX = [];
    { let cx = left; for (const c of annCols) { annX.push(cx); cx += c.w * width; } }
    const ROW_H = 15;
    const bottomLimit = () => doc.page.height - doc.page.margins.bottom - 90; // leave room for signature

    const drawAnnCell = (text, ci, ry, opts2 = {}) => {
      const c = annCols[ci];
      const cw = c.w * width;
      doc.font(opts2.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).fillColor('#000');
      doc.text(fitText(doc, text == null ? '' : String(text), cw - 8), annX[ci] + 4, ry + 4, {
        width: cw - 8, align: c.align, lineBreak: false,
      });
    };
    const drawAnnHeader = (ry) => {
      doc.rect(left, ry, width, ROW_H).fillAndStroke('#E8E4DD', '#999');
      annCols.forEach((c, ci) => drawAnnCell(c.label, ci, ry, { bold: true }));
      return ry + ROW_H;
    };

    // Annexure title + header.
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#000')
       .text('Annexure — Lot-wise details', left, y);
    y += 18;
    y = drawAnnHeader(y);

    let tQty = 0, tVal = 0, tBill = 0;
    for (const r of rows) {
      if (y + ROW_H > bottomLimit()) {
        doc.addPage();
        y = doc.page.margins.top;
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#000')
           .text(`Annexure (continued) — ${name}`, left, y);
        y += 18;
        y = drawAnnHeader(y);
      }
      annCols.forEach((c, ci) => {
        const raw = r[c.key];
        const val = c.fmt ? c.fmt(Number(raw) || 0) : raw;
        drawAnnCell(val, ci, y);
      });
      doc.rect(left, y, width, ROW_H).lineWidth(0.3).strokeColor('#ccc').stroke();
      tQty += Number(r.qty) || 0; tVal += Number(r.value) || 0; tBill += Number(r.billamount) || 0;
      y += ROW_H;
    }
    // TOTAL row.
    if (y + ROW_H > bottomLimit()) { doc.addPage(); y = doc.page.margins.top; }
    doc.rect(left, y, width, ROW_H).fillAndStroke('#FFF3CD', '#999');
    drawAnnCell('TOTAL', 1, y, { bold: true });           // Date column (ANO is now first)
    drawAnnCell(fmtQty(tQty),    3, y, { bold: true });   // Qty column
    drawAnnCell(fmtIndian(tBill, 0), 5, y, { bold: true });  // Bill Amount total — whole rupees

    y += ROW_H;

    // Signature block, bottom-right of the current (last) page. If the table
    // ended too low, push it onto a fresh page so it never overlaps.
    let sigY = doc.page.height - doc.page.margins.bottom - 70;
    if (y > sigY - 10) { doc.addPage(); sigY = doc.page.height - doc.page.margins.bottom - 70; }
    // Full company name — shrink the font so a long legal name stays on one
    // right-aligned line instead of wrapping or truncating.
    const forStr = `For ${header && header.name ? header.name : ''}`.trim();
    let sigSize = 11; doc.font('Helvetica-Bold').fillColor('#000').fontSize(sigSize);
    while (sigSize > 8 && doc.widthOfString(forStr) > width) { sigSize -= 0.5; doc.fontSize(sigSize); }
    doc.text(forStr, left, sigY, { width, align: 'right' });
    doc.font('Helvetica').fontSize(10)
       .text('Authorised Signatory', left, sigY + 44, { width, align: 'right' });
  });

  doc.end();
  return new Promise(resolve => {
    doc.on('end', () => resolve(Buffer.concat(buffers)));
  });
}

// Today's date as an ISO yyyy-mm-dd string. Kept local so certificate issue
// date matches the app's date-display formatting via formatDateForDisplay.
function _todayIso() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// Whole-rupee Indian grouping (no decimals) — matches the certificate sample
// "Rs. 14,96,926/-".
function _fmtRupeesWhole(n) {
  const digits = String(Math.abs(Math.round(Number(n) || 0)));
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${rest},${last3}`;
}

// Compose a pooler's postal address from the traders master (padd + place +
// state). Returns '' when the pooler isn't in the master or has no address.
function _poolerAddress(db, name, traderId) {
  if (!name) return '';
  let t = null;
  // `traderId` (when the register supplied one) pins WHICH pooler this is —
  // two can share a name, and a name-only lookup takes whichever row comes
  // first, putting a namesake's address on the certificate.
  const tid = Number(traderId);
  const hasTid = Number.isFinite(tid) && tid > 0;
  // Prefer the lot's denormalised address — it's captured at lot entry and
  // always matches the pooler in this register (the traders name-lookup can
  // miss on spelling/spacing differences). Note lots uses `ppin` for the PIN.
  try {
    t = hasTid
      ? db.get(
          "SELECT padd, ppla, ppin AS pin FROM lots WHERE trader_id = ? " +
          "AND (COALESCE(TRIM(padd),'')<>'' OR COALESCE(TRIM(ppla),'')<>'' OR COALESCE(TRIM(ppin),'')<>'') " +
          "ORDER BY id LIMIT 1", [tid])
      : db.get(
          "SELECT padd, ppla, ppin AS pin FROM lots WHERE UPPER(TRIM(name)) = UPPER(?) " +
          "AND (COALESCE(TRIM(padd),'')<>'' OR COALESCE(TRIM(ppla),'')<>'' OR COALESCE(TRIM(ppin),'')<>'') " +
          "ORDER BY id LIMIT 1", [String(name).trim()]);
  } catch (e) { t = null; }
  // Fall back to the traders master — by id where we have one.
  if (!t) {
    try {
      t = hasTid
        ? db.get('SELECT padd, ppla, pin FROM traders WHERE id = ? LIMIT 1', [tid])
        : db.get('SELECT padd, ppla, pin FROM traders WHERE UPPER(TRIM(name)) = UPPER(?) ORDER BY id LIMIT 1', [String(name).trim()]);
    } catch (e) { t = null; }
  }
  if (!t) return '';
  // Certificate address = address + place + "-" + pin. State is intentionally
  // omitted; place and pin are joined with a hyphen (e.g. "CUMBUM-625516").
  const placePin = [t.ppla, t.pin].map(s => String(s || '').trim()).filter(Boolean).join('-');
  // Strip any trailing comma/space on the stored address so joining with the
  // place doesn't produce a doubled comma (e.g. "…STREET,, CUMBUM-625516").
  const addr = String(t.padd || '').trim().replace(/[,\s]+$/, '');
  const parts = [addr, placePin].filter(Boolean);
  return parts.join(', ');
}

// PAN of a pooler (mirrors _poolerAddress): by trader id where the register
// supplied one, else by name. A PAN on a certificate names a specific person,
// so the id path matters more here than anywhere else on the document.
function _poolerPan(db, name, traderId) {
  const tid = Number(traderId);
  if (Number.isFinite(tid) && tid > 0) {
    try {
      const t = db.get('SELECT pan FROM traders WHERE id = ? LIMIT 1', [tid]);
      if (t && String(t.pan || '').trim()) return String(t.pan).trim();
      // Master has no PAN on file — the lot's denormalised copy may.
      const l = db.get("SELECT pan FROM lots WHERE trader_id = ? AND COALESCE(TRIM(pan),'')<>'' ORDER BY id LIMIT 1", [tid]);
      if (l) return String(l.pan || '').trim();
    } catch (e) { /* fall through to the name lookup */ }
  }
  if (!name) return '';
  try {
    const t = db.get('SELECT pan FROM traders WHERE UPPER(TRIM(name)) = UPPER(?) ORDER BY id LIMIT 1', [String(name).trim()]);
    return t ? String(t.pan || '').trim() : '';
  } catch (e) { return ''; }
}

module.exports = { exportPdf, TITLES, COLS, ROW_PREPROCESS, PDF_AUTOFIT, PDF_NO_AUTOFIT,
                   renderTablePdf, renderPoolerCertificatePdf };
