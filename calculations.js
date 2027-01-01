/**
 * calculations.js — Core business logic
 * Replaces: GENERATE.PRG, parts of GSTKBILT/GSTKBILP/GSTBILP/PAYCHECK
 */

const { getSettingsFlat, getGSTRates } = require('./company-config');

/**
 * Extract the 2-digit state code from a seller's `cr` field.
 *
 * The `cr` column has accumulated several formats over the life of the
 * data — UI inputs, Excel imports, GST-portal lookups, and edge-case
 * manual entry all leave their fingerprints. We accept any of:
 *
 *   "GSTIN.32AAACG1234F1Z2"  → UI prefix
 *   "GSTIN 32AAACG1234F1Z2"  → no-dot variant
 *   "CR.32AAACG1234F1Z2"     → legacy seller-CR prefix (DBF-era)
 *   "CR 32AAACG1234F1Z2"     → no-dot variant
 *   "32AAACG1234F1Z2"        → already bare
 *   ""  / null / undefined   → "" (no GSTIN)
 *   "CR.001" / "CR/12"       → ""  (CR-only, no GSTIN payload)
 *
 * Returns the 2-digit state code from the GSTIN. If the value after
 * stripping prefixes doesn't start with 2 digits, returns "" (which
 * means "treat as unregistered → no GST"). Caller decides what to do
 * with that signal.
 */
function gstinStateCode(cr) {
  if (!cr) return '';
  let s = String(cr).trim().toUpperCase();
  // Strip every well-known prefix our data layer attaches to CR fields.
  // Without the CR. branch, Kerala sellers stored as "CR.32ABC…" got
  // tagged as unregistered and the calculator applied IGST on services
  // instead of the correct CGST+SGST split.
  if      (s.startsWith('GSTIN.')) s = s.substring(6);
  else if (s.startsWith('GSTIN '))  s = s.substring(6);
  else if (s.startsWith('GSTIN'))   s = s.substring(5);
  else if (s.startsWith('CR.'))     s = s.substring(3);
  else if (s.startsWith('CR '))     s = s.substring(3);
  s = s.trim();
  // GSTIN format: 2 digits (state) + 10-char PAN (5 letters + 4 digits + 1
  // letter) + 1 entity char + 'Z' + 1 checksum char = 15 chars total.
  // Validate the WHOLE shape, not just the leading two characters. Checking
  // only the first two digits misclassified CR registration numbers whose
  // value happens to start with two digits — e.g. "CR.21472/19" → "21472/19"
  // → returned "21" and tagged the (unregistered/planter) seller as a
  // registered dealer. That broke the Payments planter/dealer filter and any
  // intra/inter-state GST decision keyed off this state code. A full-format
  // match still detects a real GSTIN stored under a "CR." prefix.
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(s)) return '';
  return s.substring(0, 2);
}

// ── Sale type (L / I) derivation — SINGLE SOURCE OF TRUTH ────────────────
// The sale type on a sales transaction is a function of the BUYER's GST state
// vs the company's business state:
//   buyer GSTIN state == company state → 'L' (Local / intra-state)
//   buyer GSTIN state != company state → 'I' (Inter-state)
//   no / invalid GSTIN                 → '' (unknown — caller may default to 'L')
// Export ('E') is a manual classification that cannot be inferred from a GSTIN,
// so every caller PREFERS an explicit non-blank stored value and only falls
// back to this derivation when the stored value is blank. This mirrors the
// Buyers-tab live derivation in the UI so every surface (generation, import,
// reports, backfill) agrees. Company state code follows the same fixed mapping
// the UI uses: KERALA → 32, otherwise (Tamil Nadu) → 33.
function deriveSaleType(gstin, cfg) {
  const buyerState = gstinStateCode(gstin);
  if (!buyerState) return '';
  const biz = String((cfg && cfg.business_state) || '').toUpperCase();
  const companyState = biz === 'KERALA' ? '32' : '33';
  return buyerState === companyState ? 'L' : 'I';
}

// ── Seller party grade (Grade 1 planter vs Grade 2 registered dealer) ────
// SINGLE SOURCE OF TRUTH. A seller is GRADE 2 (registered dealer — eligible for
// a Purchase Invoice, dealer settlement terms, RD-purchase treatment) iff:
//     cr starts with "GSTIN"  AND  the SBL (stored in `aadhar`) is non-empty.
// Everything else is GRADE 1 (planter / agriculturist — Bill of Supply):
//   • cr starts with "GSTIN" but aadhar empty → Grade 1
//   • cr starts with "CR"                     → Grade 1 (even if it parses as a GSTIN)
//   • blank / anything else                   → Grade 1
// NOTE: this is DISTINCT from gstinStateCode(), which extracts the GST state
// code for the intra/inter-state (CGST/SGST vs IGST) decision — that must keep
// using the full-format GSTIN check and is intentionally left unchanged.
function isDealerSeller(cr, aadhar) {
  const c = String(cr == null ? '' : cr).trim().toUpperCase();
  const sbl = String(aadhar == null ? '' : aadhar).trim();
  return c.startsWith('GSTIN') && sbl !== '';
}
// SQL predicate for the SAME rule. Pass the column expressions so it works with
// table aliases, e.g. dealerSql('l.cr','l.aadhar'). Returns a boolean SQL expr;
// planter = NOT dealerSql(...).
function dealerSql(crCol = 'cr', aadharCol = 'aadhar') {
  return `(UPPER(TRIM(COALESCE(${crCol},''))) LIKE 'GSTIN%' AND TRIM(COALESCE(${aadharCol},'')) <> '')`;
}

// ── Previous "GSTIN dealer" rule (pre-SBL classification) ────────────────
// The isDealerSeller()/dealerSql() rule above (GSTIN + SBL) is now used ONLY
// on the Dashboard, the Current-Auction widget, Lot Entry (web + mobile) and
// the Spice Board e-Auction CSV. EVERYWHERE ELSE — invoicing, payments, bills
// of supply, dealer/planter lists, lot validation, and the Praman / Form-C
// reports — reverts to this older rule: a seller is a dealer purely on whether
// `cr` holds a full-format 15-char GSTIN. The SBL (aadhar) field is NOT
// considered here. This mirrors the long-standing Dealer-List behaviour.
function hasValidGstin(cr) {
  return gstinStateCode(cr) !== '';
}
// SQL predicate for the SAME "cr holds a valid GSTIN" rule. Faithfully
// replicates gstinStateCode()'s prefix-stripping (GSTIN./GSTIN /GSTIN/CR./CR )
// and full 15-char GSTIN shape so SQL-side filters agree with the JS helper.
// GLOB (not LIKE) does the character-class match; the value is UPPER()ed first
// so the [A-Z] classes line up. Planter = NOT hasValidGstinSql(...).
function hasValidGstinSql(crCol = 'cr') {
  const s = `UPPER(TRIM(COALESCE(${crCol},'')))`;
  const stripped =
    `TRIM(CASE ` +
      `WHEN ${s} LIKE 'GSTIN.%' THEN SUBSTR(${s},7) ` +
      `WHEN ${s} LIKE 'GSTIN %' THEN SUBSTR(${s},7) ` +
      `WHEN ${s} LIKE 'GSTIN%'  THEN SUBSTR(${s},6) ` +
      `WHEN ${s} LIKE 'CR.%'    THEN SUBSTR(${s},4) ` +
      `WHEN ${s} LIKE 'CR %'    THEN SUBSTR(${s},4) ` +
      `ELSE ${s} END)`;
  return `(${stripped} GLOB '[0-9][0-9][A-Z][A-Z][A-Z][A-Z][A-Z][0-9][0-9][0-9][0-9][A-Z][0-9A-Z]Z[0-9A-Z]')`;
}

// ── Dummy seller identity in GRADE classification (dashboard only) ───────
// A lot can carry a stand-in seller — lots.dummy_name / dummy_tel / dummy_cr
// / dummy_grade, set in bulk from the Lots tab (flag_lot_dummy_details). The
// values print INSTEAD of the real ones on the Spices Board surfaces, and the
// e-Auction CSV already decides its Planter/Dealer column from whichever CR
// actually prints — emitting "2" beside a dummy "CR." number would contradict
// itself (see eauctionCsv() in spice-board-reports.js).
//
// The DASHBOARD grades the same way, for the same reason: its Planter/Trader
// split and its Grade-2 / 25%-cap band exist to predict what the board will
// see, so a lot masked as a planter has to count as Grade 1 there even when
// its real seller is a GSTIN+SBL dealer. Everything that moves money — the
// purchase invoice, bill of supply, debit note, payments, Tally — keeps
// reading the real columns; the containment is the feature.
//
// So: the dummy CR REPLACES the real one for grading, per field (a blank
// dummy CR falls through to the real value, exactly as sellerIdentity() does),
// and a dummy CR that is not a GSTIN is Grade 1 / Planter outright — no
// GSTIN-shape test is applied to it, so a registration number that happens to
// parse as a GSTIN still grades as the planter it is presented as. This is the
// same test the Lots modal shows the operator when they pick a seller to copy
// (_lddGradeFor in public/index.html).
function effectiveGradeCrSql(crCol = 'cr', dummyCrCol = 'dummy_cr') {
  return `COALESCE(NULLIF(TRIM(COALESCE(${dummyCrCol},'')),''), ${crCol})`;
}
// "This lot is masked as a planter" — a dummy CR is set and it is not a GSTIN.
// Grade 1, whatever the real seller holds.
function dummyPlanterCrSql(dummyCrCol = 'dummy_cr') {
  const s = `UPPER(TRIM(COALESCE(${dummyCrCol},'')))`;
  return `(${s} <> '' AND ${s} NOT LIKE 'GSTIN%')`;
}

// "Is this lot masked at all?" — ANY of the four dummy columns non-blank, the
// same test the 🎭 DUMMY badge on the Lots table uses (a lot can be masked on
// its name alone). Pass the table name or alias the columns hang off.
function hasDummySellerSql(t = 'lots') {
  return '(' + ['dummy_name', 'dummy_tel', 'dummy_cr', 'dummy_grade']
    .map(c => `TRIM(COALESCE(${t}.${c},'')) <> ''`).join(' OR ') + ')';
}

// The grade LABEL a dashboard surface should file a lot under: its stored
// lots.grade ('1' / '2' / 'other'), unless a dummy identity is masking the
// seller — then it is derived from the dummy CR, with the seller's SBL (never
// dummied) completing the GSTIN+SBL dealer test, exactly as the e-Auction CSV's
// Planter/Dealer column is. Returns a SQL expression yielding '1', '2' or
// 'other'. `dummyOn` is flag_lot_dummy_details; off, the dummy columns are
// ignored outright and the stored label stands alone.
function lotGradeLabelSql({ gradeCol = 'grade', dummyCrCol = 'dummy_cr', aadharCol = 'aadhar', dummyOn = false } = {}) {
  const masked = dummyOn
    ? `WHEN TRIM(COALESCE(${dummyCrCol},'')) <> '' ` +
      `THEN CASE WHEN ${dealerSql(dummyCrCol, aadharCol)} THEN '2' ELSE '1' END `
    : '';
  return `CASE ${masked}WHEN TRIM(COALESCE(${gradeCol},'')) IN ('1','2') THEN TRIM(${gradeCol}) ELSE 'other' END`;
}

/**
 * Calculate purchase amounts for a lot (after trade).
 *
 * e-Auction only build — canonical inputs:
 *   Amount     = lot.amount (qty × price, already stored on the lot)
 *   Refund     = round( sb_refund (kg) × price )
 *   Commission = round( ( Amount + Refund ) × commission% / 100 )
 *   Handling   = round( Commission × hpc% / 100 )
 *   GST on services = (Commission + Handling) × gst_service
 *                     split intra/inter per seller GSTIN state
 *   Payable    = Amount + Refund − Commission − Handling − (CGST + SGST + IGST)
 *
 * The legacy split into pqty/prate/puramt is no longer used — every
 * formula now reads `lot.amount` directly. The pqty/prate/puramt
 * columns ARE still written (= qty / price / amount) so older SELECTs
 * and exports that referenced them keep working, but they're just
 * aliases now and don't introduce any rounding of their own.
 */
function calculateLot(lot, cfg) {
  const result = { ...lot };

  // ── Amount: qty × price, as stored on the lot ───────────
  // We use lot.amount directly (rather than recomputing qty × price)
  // because the lot's amount column is the canonical figure shown
  // throughout the app — commission/payable/discount should match
  // whatever the operator sees in the Lots table, not a re-rounded
  // variant of it. Falls back to qty × price when amount is missing
  // (e.g. fresh import before Calculate was run).
  const amount = Number(lot.amount) || (Number(lot.qty) || 0) * (Number(lot.price) || 0);

  // Legacy aliases — kept identical to qty / price / amount so any
  // downstream code that still reads pqty/prate/puramt continues to
  // resolve to the same numbers without their own rounding step.
  result.pqty   = Number(lot.qty)   || 0;
  result.prate  = Number(lot.price) || 0;
  result.puramt = amount;

  // ── Sample-bag refund: SB Sample Refund (kg) × price ──────
  // 2-decimal precision: 2664 × 2.85 = 7,592.40 (not 7,592.00).
  const sbRefundKg = Number(cfg.sb_refund) || 0;
  result.refund    = Math.round(sbRefundKg * (Number(lot.price) || 0) * 100) / 100;

  // ── Commission + Handling ─────────────────────────────────
  // Formula:  Commission = ( Amount + Refund ) × 1/100
  //   Commission rate defaults to 1% — `cfg.commission` is honoured as
  //   an override so existing installs can run a different rate, but
  //   the canonical formula is 1%. 2-decimal precision throughout.
  const commissionPct = Number(cfg.commission) > 0 ? Number(cfg.commission) : 1;
  const hpcPct        = Number(cfg.hpc)        || 0;
  result.com    = Math.round((amount + result.refund) * commissionPct / 100 * 100) / 100;
  result.sertax = Math.round(result.com * hpcPct / 100 * 100) / 100;

  // Mirror dual-storage columns for legacy SELECTs that still read isp_*/asp_*.
  result.isp_pqty   = result.pqty;
  result.isp_prate  = result.prate;
  result.isp_puramt = result.puramt;
  result.asp_pqty   = result.pqty;
  result.asp_prate  = result.prate;
  result.asp_puramt = result.puramt;

  // ── GST on services (commission + handling) ──────────────
  // Three classes of seller, in priority order:
  //   1. CR-tagged seller — `lot.cr` starts with "CR" (with or without
  //      "." / space), whether or not it carries a GSTIN payload after
  //      the prefix. These are local registered sellers in the company's
  //      own state; ALWAYS taxed as intra-state (CGST + SGST), per the
  //      business rule that any "CR.*" value indicates a same-state
  //      registered seller. This rule wins even when a GSTIN extracted
  //      from the payload would suggest a different state.
  //   2. Bare GSTIN seller — no CR prefix, a 2-digit state-code-bearing
  //      value (e.g. "32AERPA…"). State code drives intra/inter:
  //         • matches company state → CGST + SGST
  //         • differs from company  → IGST
  //   3. Unregistered seller — no CR prefix and no extractable GSTIN
  //      state. No GST is applied (they go on Bills of Supply).
  //
  // Company state is derived from the actual company GSTIN (kl_gstin /
  // tn_gstin), falling back to the business_state dropdown only when
  // no GSTIN is configured — a Kerala company left on the default
  // 'TAMIL NADU' setting would otherwise wrongly tag intra-state sales
  // as IGST.
  const crRaw         = String(lot.cr == null ? '' : lot.cr).trim().toUpperCase();
  const isCrTagged    = /^CR(\b|[.\s])/.test(crRaw);
  const sellerGstState = gstinStateCode(lot.cr);
  const companyGstin   = cfg.business_state === 'KERALA'     ? (cfg.kl_gstin || '')
                       : cfg.business_state === 'TAMIL NADU' ? (cfg.tn_gstin || '')
                       : (cfg.kl_gstin || cfg.tn_gstin || '');
  const companyGstState = gstinStateCode(companyGstin)
                       || (cfg.business_state === 'KERALA'     ? '32'
                         : cfg.business_state === 'TAMIL NADU' ? '33'
                         : String(cfg.tally_state_code || '33'));
  const isRegistered = isCrTagged || !!sellerGstState;
  const isIntra      = isCrTagged || (!!sellerGstState && sellerGstState === companyGstState);

  const svcRate = Number(cfg.gst_service) || 0;
  const half    = svcRate / 2;
  const taxBase = result.com + result.sertax;

  result.cgst = 0; result.sgst = 0; result.igst = 0;
  if (isRegistered && taxBase > 0 && svcRate > 0) {
    if (isIntra) {
      result.cgst = Math.round(taxBase * half    / 100 * 100) / 100;
      result.sgst = Math.round(taxBase * half    / 100 * 100) / 100;
    } else {
      result.igst = Math.round(taxBase * svcRate / 100 * 100) / 100;
    }
  }

  // advance = total tax on services (informational column)
  result.advance = result.cgst + result.sgst + result.igst;

  // ── Payable ──────────────────────────────────────────────
  //   Payable = round( Amount + Refund − Commission − Handling − (CGST+SGST+IGST) )
  //
  // Rounded to the NEAREST WHOLE RUPEE — the seller is settled in whole
  // rupees, and this is the figure every downstream consumer pays out on
  // (Payments screen, bank payment file, DBF exports, Tally, the PDFs). The
  // paise are dropped here rather than at each of those, so they all agree
  // on one number instead of each rounding its own way. Half-up via
  // Math.round: …124.50 → 125.
  //
  // `payableExact` keeps the unrounded figure for anything that needs to
  // show or reconcile the paise (e.g. a Round Off line on a voucher).
  // `balance` is kept as the legacy alias so existing queries don't
  // break, and `payable` is exposed as the canonical key for new code.
  const totalDeductions = result.com + result.sertax + result.cgst + result.sgst + result.igst;
  result.payableExact = Math.round((amount + result.refund - totalDeductions) * 100) / 100;
  result.payable = Math.round(result.payableExact);
  result.balance = result.payable;

  // ── Discount ─────────────────────────────────────────────
  //   Discount = round( Payable / 1000 × 14 × 0.65 )
  // Used by Spice Board export / reports as a derived field.
  // Gated on the per-lot Immediate Payment flag: the early-payment
  // discount is only earned when the seller is settled immediately, so
  // lots with immediate_payment = 0 (or unset) get discount = 0.
  const immediatePayment = Number(lot.immediate_payment) ? 1 : 0;
  result.discount = immediatePayment
    ? Math.round((result.payable / 1000) * 14 * 0.65)
    : 0;

  // ── DN Amount ────────────────────────────────────────────
  //   DN Amount = ( (Amount + Refund) × 1/100 ) + ( Commission × 0/100 )
  // Per spec, the second term contributes 0 — DN amount equals 1% of
  // (Amount + Refund). Stored as `dn_amount` so the Debit Note flow
  // can pick it up without recomputing.
  result.dn_amount = Math.round(((amount + result.refund) * 1 / 100
                                + result.com * 0 / 100) * 100) / 100;

  // Bill amount (for agriculturist bills) — equals Amount.
  result.bilamt = amount;

  return result;
}

/**
 * Calculate TDS under Section 194Q (TDS on Purchase of Goods).
 *
 * Per Section 194Q, a buyer whose turnover exceeds ₹10 cr in the prior FY
 * must deduct TDS at 0.1% of the purchase amount in EXCESS of ₹50 lakh
 * paid to a single seller in the current FY. Once the threshold is crossed,
 * TDS applies to every subsequent rupee bought from that seller for the
 * rest of the year.
 *
 * Inputs (must all be on the SAME basis — either all incl-GST or all
 *   excl-GST; the caller is responsible for keeping units consistent):
 *   purchaseAmount  — current trade's purchase amount (this voucher)
 *   priorPurchases  — sum of all prior purchases from the same seller in
 *                      the current FY (excluding this trade)
 *   cfg.tds_threshold     — usually 5000000 (₹50 L); configurable
 *   cfg.tds_purchase_rate — usually 0.1 (%); configurable, fall-back to
 *                            tcs_tds for back-compat with older configs
 *
 * Returns: TDS amount in rupees (rounded up to nearest paisa).
 */
function calculateTDS(purchaseAmount, priorPurchases, cfg) {
  const threshold = Number(cfg.tds_threshold) || 5000000;
  // Prefer the dedicated TDS-on-purchase rate; fall back to the legacy
  // shared tcs_tds setting if the new key isn't configured yet.
  const tdsRate = Number(cfg.tds_purchase_rate) || Number(cfg.tcs_tds) || 0.1;

  if (priorPurchases > threshold) {
    // Already crossed threshold this FY — TDS on the full new purchase
    return Math.ceil(purchaseAmount * tdsRate / 100);
  } else if ((priorPurchases + purchaseAmount) > threshold) {
    // This trade crosses the threshold — TDS only on the portion above
    const excess = priorPurchases + purchaseAmount - threshold;
    return Math.ceil(excess * tdsRate / 100);
  }
  return 0;
}

/**
 * Calculate TCS under Section 206C(1H) — TCS on Sale of Goods.
 * Threshold logic mirrors TDS-on-purchase: TCS applies to amounts in
 * EXCESS of ₹50 lakh per buyer per FY, then to every subsequent rupee.
 */
function calculateTCS(invoiceAmount, priorSales, cfg) {
  const threshold = Number(cfg.tds_threshold) || 5000000;
  const tcsRate = Number(cfg.tcs_tds) || 0.1;

  if (priorSales > threshold) {
    return Math.ceil(invoiceAmount * tcsRate / 100);
  } else if ((priorSales + invoiceAmount) > threshold) {
    const excess = priorSales + invoiceAmount - threshold;
    return Math.ceil(excess * tcsRate / 100);
  }
  return 0;
}

/**
 * Build sales invoice data for a buyer
 * Aggregates lots by buyer for a given auction
 * Sale type filter is optional — if lots don't have sale set yet, filter by buyer only
 */
// ── Per-trade rate pinning ───────────────────────────────────────────
//
// Which settings are frozen onto a trade the first time it is billed. A rate
// in company_settings is ONE current value, so editing it re-priced closed
// trades: gunny moved 150 → 200 between trade 20 and 21, and the two invoices
// still unraised in trade 20 then billed gunny at 200 while their 90 siblings
// carried 150.
//
// Only `gunny_rate` is pinned — the rate actually reported. Adding another is
// one line here plus the matching pin at generation; deliberately NOT applied
// to GST, where a statutory change SHOULD reach an invoice raised after it.
const PINNED_RATE_KEYS = ['gunny_rate'];

/**
 * cfg with this trade's pinned rates overlaid.
 *
 * Read-only and allocation-free when nothing is pinned, because it sits in
 * front of EVERY buildSalesInvoice call — previews and re-prints included,
 * which is the point: a re-print has to reproduce the invoice that was
 * stored, not re-price it at today's rate.
 */
function auctionRateCfg(db, auctionId, cfg) {
  const aid = Number(auctionId);
  if (!db || !Number.isFinite(aid) || aid <= 0) return cfg;
  let rows;
  try {
    rows = db.all(
      `SELECT key, value FROM auction_rates
        WHERE auction_id = ? AND key IN (${PINNED_RATE_KEYS.map(() => '?').join(',')})`,
      [aid, ...PINNED_RATE_KEYS]
    );
  } catch (_) {
    return cfg;   // table absent on a part-migrated DB — fall back to live cfg
  }
  if (!rows || !rows.length) return cfg;
  const out = { ...(cfg || {}) };
  for (const r of rows) {
    if (r && r.key != null && r.value !== null && r.value !== '') out[r.key] = r.value;
  }
  return out;
}

/**
 * Freeze this trade's rates, once. Called where invoices are CREATED, never
 * where they are previewed or re-printed — a preview must not decide what a
 * trade bills. INSERT OR IGNORE, so the first generation wins and every
 * later one is a no-op.
 */
function pinAuctionRates(db, auctionId, cfg) {
  const aid = Number(auctionId);
  if (!db || !Number.isFinite(aid) || aid <= 0) return;
  for (const key of PINNED_RATE_KEYS) {
    const v = cfg ? cfg[key] : undefined;
    if (v === undefined || v === null || String(v).trim() === '') continue;
    try {
      db.run('INSERT OR IGNORE INTO auction_rates (auction_id, key, value) VALUES (?,?,?)',
        [aid, key, String(v)]);
    } catch (_) { /* never block a generation on the pin */ }
  }
}

function buildSalesInvoice(db, auctionId, buyerCode, saleType, cfg, opts) {
  // Rates frozen to this trade win over the live setting. Applied HERE rather
  // than at the 12 call sites so a re-print, a leftover invoice and a
  // raise-original all price identically — and so a future caller cannot
  // forget it.
  cfg = auctionRateCfg(db, auctionId, cfg);
  // Per-invoice "No Transport & Insurance" switch. When true, this whole
  // invoice carries no transport/insurance — both come out 0 (and so drop
  // out of the PDF + Tally via their >0 guards). Set per invoice from the
  // Generate modal / the Invoices-tab toggle (invoices.no_ti).
  const noTI = !!(opts && opts.noTI);
  // Optional lot subset — when splitting one buyer's lots across several
  // invoices, the caller passes the specific lot numbers for THIS invoice.
  // When absent/empty we fall back to the default "all of the buyer's lots"
  // behaviour, so existing single-invoice callers are unaffected.
  const lotNos = (opts && Array.isArray(opts.lotNos))
    ? opts.lotNos.map(x => String(x)).filter(x => x.trim() !== '')
    : null;
  // An explicitly-provided but empty subset means "these zero lots" — return
  // no invoice rather than silently falling back to the whole buyer. (When
  // lotNos is absent entirely, lotNos is null and the full-buyer path runs.)
  if (lotNos && lotNos.length === 0) return null;
  // Get all lots for this buyer in this auction that have amounts
  // Don't filter by sale — we're ASSIGNING the sale type now
  const params = [auctionId, buyerCode, saleType];
  let lotFilter = '';
  if (lotNos && lotNos.length) {
    lotFilter = ` AND lot_no IN (${lotNos.map(() => '?').join(',')})`;
    params.push(...lotNos);
  }
  // HOLD guard. A lot the operator stopped in Price Entry is never billed by
  // a generation run — the whole point of the hold, and hiding the raise icon
  // alone would leave Generate All free to raise it anyway.
  //
  // Keyed off the SAME excludeInvoiced flag that marks a caller as a
  // generator. Re-print and preview paths don't pass it, so holding a lot can
  // never retro-edit an invoice already raised: the document keeps the lots
  // it was built from.
  const holdFilter = (opts && opts.excludeInvoiced) ? ` AND COALESCE(invoice_hold,0) = 0` : '';
  // Double-invoice guard (opt-in). Generation callers pass excludeInvoiced so
  // a lot that already carries a sales invoice can't be pulled onto a second
  // one. State-aware, mirroring the eligible-buyers rule so it never hides a
  // lot that legitimately still needs invoicing:
  //   - Kerala (ASP): eligible only when `invo` is empty.
  //   - Tamil Nadu (ISP): also eligible when the only invoice on the lot is
  //     its ASP one (invo == asp_invo) — that lot still needs its ISP invoice.
  // Reprint / no-TI-toggle / preview-of-existing callers DON'T pass the flag,
  // so they keep rebuilding from lots that already hold an invoice number.
  let invoFilter = '';
  if (opts && opts.excludeInvoiced) {
    const isASPState = String(cfg.business_state || '').toUpperCase() === 'KERALA';
    invoFilter = isASPState
      ? ` AND (invo IS NULL OR invo = '')`
      : ` AND (invo IS NULL OR invo = '' OR (asp_invo IS NOT NULL AND asp_invo != '' AND invo = asp_invo))`;
  }
  const lots = db.all(
    `SELECT * FROM lots WHERE auction_id = ? AND buyer = ? AND amount > 0
     AND (reserved IS NULL OR reserved = 0)
     AND COALESCE(godown,0) = 0
     AND (sale IS NULL OR sale = '' OR sale = ?)${lotFilter}${invoFilter}${holdFilter} ORDER BY lot_no`,
    params
  );
  
  if (!lots.length) return null;

  const gstGoods = cfg.gst_goods || 5;
  const companyState = cfg.business_state === 'KERALA' ? '32' : '33';
  
  // Get buyer details
  const buyer = db.get('SELECT * FROM buyers WHERE buyer = ?', [buyerCode]);
  const buyerState = buyer ? buyer.gstin.substring(0, 2) : companyState;
  const isInterState = buyerState !== companyState;

  let totalQty = 0, totalBags = 0, totalAmount = 0;
  const lineItems = [];

  for (const lot of lots) {
    totalBags += lot.bags;
    const calc = calculateLot(lot, cfg);
    const prate = calc.prate;
    const puramt = calc.puramt;

    totalQty += lot.qty;
    totalAmount += lot.amount;

    lineItems.push({
      lot: lot.lot_no, grade: lot.grade, bags: lot.bags, qty: lot.qty,
      price: lot.price, amount: lot.amount,
      prate: prate, puramt: puramt,
    });
  }

  // Gunny cost (HSN: jute bags)
  const gunnyCost = totalBags * (cfg.gunny_rate || 165);

  // Transport & Insurance rates depend on sale type:
  //   L (Local)        → local_transport / local_insurance
  //   I (Inter-state)  → buyer covers freight; T/I hidden from invoice
  //   E (Export)       → use inter-state rates (same interstate logistics)
  const pickRate = (...vals) => {
    for (const v of vals) {
      if (v === undefined || v === null || v === '') continue;
      const n = typeof v === 'number' ? v : parseFloat(v);
      if (!Number.isNaN(n)) return n;
    }
    return 0;
  };
  // Sale-type-driven rate selection:
  //   L (Local)       → local_transport / local_insurance config keys
  //   I (Inter-state) → transport / insurance config keys
  //   E (Export)      → zero (buyer covers freight; matches the
  //                      hideTransportInsurance render rule in invoice-pdf.js)
  // Anything else (legacy / blank) is treated as 'L' for safety.
  const st = String(saleType || '').toUpperCase();
  const isExport = (st === 'E');
  const isInter  = (st === 'I');
  const transportRate = isExport ? 0 : (isInter
    ? pickRate(cfg.transport, 2.5)
    : pickRate(cfg.local_transport, cfg.transport, 2.5));
  const insuranceRate = isExport ? 0 : (isInter
    ? pickRate(cfg.insurance, 0.75)
    : pickRate(cfg.local_insurance, cfg.insurance, 0.75));

  // Transport: ₹/kg (qty × rate). Forced to 0 when this invoice is marked
  // "No Transport & Insurance".
  const transportCost = noTI ? 0 : Math.round(totalQty * transportRate * 100) / 100;

  // Insurance: per ₹1000 of (cardamom + gunny + GST on those). Forced to 0
  // when this invoice is marked "No Transport & Insurance".
  //   insurance = ((cardamom_amount + gunny_cost) × (1 + gstGoods/100)) / 1000 × rate
  const subtotalGoods = totalAmount + gunnyCost;
  const gstOnGoods = subtotalGoods * gstGoods / 100;
  const insuranceCost = noTI ? 0 : Math.round((subtotalGoods + gstOnGoods) / 1000 * insuranceRate * 100) / 100;

  // Taxable value = cardamom + gunny + transport + insurance
  const taxableValue = subtotalGoods + transportCost + insuranceCost;

  // All four components get the SAME gstGoods rate (per user confirmation).
  let cgst = 0, sgst = 0, igst = 0;
  if (isInterState) {
    igst = Math.round(taxableValue * gstGoods / 100 * 100) / 100;
  } else {
    cgst = Math.round(taxableValue * (gstGoods / 2) / 100 * 100) / 100;
    sgst = Math.round(taxableValue * (gstGoods / 2) / 100 * 100) / 100;
  }

  const totalBeforeRound = taxableValue + cgst + sgst + igst;
  const roundDiff = Math.round(totalBeforeRound) - totalBeforeRound;
  const subtotalRounded = Math.round(totalBeforeRound);

  // Additional Charge — sum(cardamom) × cfg.addl_charge_value % .
  // The configured value is a PERCENTAGE (e.g. 2 means 2%). Sits BELOW the
  // Round on/off line and adds straight onto the grand total — does not
  // feed into GST or round-off math. When the percentage is 0 the charge
  // is fully skipped (no row, no XML ledger, no effect on grand total).
  const addlChargePct = Number(cfg.addl_charge_value) || 0;
  const addlCharge = addlChargePct > 0
    ? Math.round(totalAmount * addlChargePct) / 100
    : 0;
  const addlChargeName = addlCharge > 0 ? String(cfg.addl_charge_name || '').trim() : '';
  const grandTotalBeforeTds = addlCharge > 0
    ? Math.round((subtotalRounded + addlCharge) * 100) / 100
    : subtotalRounded;

  // ── TDS / TCS on Sales (Task 6) ──────────────────────────────
  // Two feature flags drive the column on the printed invoice and
  // the corresponding ledger in the Tally XML:
  //   - flag_tds_sales : show TDS column (mode = Taxable Amount × rate)
  //   - flag_wgst      : show TDS column (mode = Total Amount  × rate)
  // When BOTH flags are off → no TDS column, no XML ledger, no math.
  // Rate comes from `tcs_tds` (canonical) with `tds_purchase_rate`
  // as a back-compat fallback. Result is rounded to the nearest paisa
  // so it matches the rest of the invoice's 2-decimal precision.
  const tdsSalesFlag = String(cfg.flag_tds_sales).toLowerCase() === 'true';
  const tdsFullFlag  = String(cfg.flag_wgst).toLowerCase() === 'true';
  const tdsRate      = Number(cfg.tcs_tds) || Number(cfg.tds_purchase_rate) || 0;
  let tdsAmount = 0;
  let tdsMode   = '';
  if (tdsRate > 0 && (tdsSalesFlag || tdsFullFlag)) {
    if (tdsFullFlag) {
      // Mode B — applied on the full invoice value (incl. GST + round +
      // additional charge).
      tdsAmount = Math.round(grandTotalBeforeTds * tdsRate / 100 * 100) / 100;
      tdsMode   = 'full';
    } else {
      // Mode A — applied on the taxable amount only (cardamom + gunny +
      // transport + insurance, no GST).
      tdsAmount = Math.round(taxableValue * tdsRate / 100 * 100) / 100;
      tdsMode   = 'taxable';
    }
  }
  const grandTotal = tdsAmount > 0
    ? Math.round((grandTotalBeforeTds + tdsAmount) * 100) / 100
    : grandTotalBeforeTds;

  const _auc = db.get('SELECT ano FROM auctions WHERE id = ?', [auctionId]);
  return {
    buyer: buyer || {},
    saleType,
    auctionNo: _auc ? _auc.ano : '',
    lineItems,
    summary: {
      totalQty, totalBags, totalAmount,
      noTI,   // whether transport & insurance were skipped for this invoice
      gunnyCost, transportCost, insuranceCost,
      taxableValue, cgst, sgst, igst,
      roundDiff, subtotalRounded,
      addlCharge, addlChargeName,
      // TDS/TCS surface (zero when both flags are off)
      tdsRate, tdsAmount, tdsMode,
      grandTotal,
      isInterState
    }
  };
}

/**
 * Build purchase invoice data for a seller
 * Aggregates lots by seller for a given auction (registered dealers only)
 */
// `opts.traderId` / `opts.userId` identify WHICH seller when the name is
// shared. Two dealers can be registered under the same name with different
// GSTINs (real case: two "BASKARAN S", user ids P0002613 / P0003011). Keyed on
// the name alone this built ONE invoice covering both dealers' lots and filed
// it under whichever GSTIN came first — a ₹10,000 purchase from each became a
// single ₹21,000 invoice against one GSTIN, wrong for GST input and for 194Q
// TDS on both sides. The name stays the primary argument so existing callers
// keep working; when they can supply an id, the invoice narrows to that seller.
// ── Lot-wise mode (flag_lotwise_purchase) ────────────────────────────────
// `opts.lotId` / `opts.lotNo` narrow the invoice to a SINGLE lot. Supplying
// either switches this builder from "every lot this dealer sold in the trade"
// (seller-wise, the default and the historical behaviour) to "exactly this one
// lot" (lot-wise). Neither supplied → identical behaviour to before, so every
// existing caller is unaffected.
//
// lotId is preferred because it is exact; lotNo is the fallback for documents
// whose trade was deleted and re-imported under fresh lot ids. lotNo alone is
// only unique WITHIN an auction, which is fine — auctionId is already pinned.
//
// `opts.docNo` is the invoice number this document carries (or is about to be
// assigned). It is used solely to order the 194Q TDS accumulation below; see
// the comment there for why lot-wise mode needs it.
function buildPurchaseInvoice(db, auctionId, sellerName, cfg, opts) {
  opts = opts || {};
  const traderId = (opts.traderId != null && String(opts.traderId).trim() !== '')
    ? Number(opts.traderId) : null;
  // 'import' is the bulk importer's placeholder for "no USER_ID in the file",
  // not a seller key — narrowing on it would match every imported lot.
  const rawUid = String(opts.userId || '').trim();
  const userId = rawUid.toUpperCase() === 'IMPORT' ? '' : rawUid;
  let sellerSql = '', sellerArgs = [];
  if (Number.isFinite(traderId)) { sellerSql = ' AND trader_id = ?'; sellerArgs = [traderId]; }
  else if (userId) { sellerSql = " AND TRIM(COALESCE(user_id,'')) = ?"; sellerArgs = [userId]; }

  // Lot narrowing — appended to (not replacing) the seller filter, so a
  // lot-wise invoice still verifies the lot really belongs to the named
  // seller rather than trusting the lot id alone.
  const lotId = (opts.lotId != null && String(opts.lotId).trim() !== '')
    ? Number(opts.lotId) : null;
  const lotNo = String(opts.lotNo == null ? '' : opts.lotNo).trim();
  let lotSql = '', lotArgs = [];
  if (Number.isFinite(lotId) && lotId > 0) { lotSql = ' AND id = ?'; lotArgs = [lotId]; }
  else if (lotNo) { lotSql = ' AND TRIM(lot_no) = ?'; lotArgs = [lotNo]; }
  const isLotWise = !!lotSql;

  // A lot qualifies for a Purchase Invoice if it has a GSTIN-bearing seller —
  // i.e. cr is either "GSTIN.<15-char>" (legacy UI format) or a bare 15-char
  // GSTIN starting with 2 digits (Excel import format). We accept both.
  let lots = db.all(
    `SELECT * FROM lots
     WHERE auction_id = ? AND name = ? AND amount > 0${sellerSql}${lotSql}
       AND (reserved IS NULL OR reserved = 0)
     AND COALESCE(godown,0) = 0
       AND ${hasValidGstinSql('cr')}
     ORDER BY lot_no`,
    [auctionId, sellerName, ...sellerArgs, ...lotArgs]
  );

  // Re-import recovery: a lot-wise document pinned by lot_id whose trade was
  // deleted and re-imported has a dangling id. Fall back to the lot NUMBER
  // within the same auction+seller, which survives re-import. Without this a
  // reprint would silently drop to the stored-summary path and lose the lot
  // detail — the same failure recoverAgriBillByAno() guards against on bills.
  if (!lots.length && Number.isFinite(lotId) && lotNo) {
    lots = db.all(
      `SELECT * FROM lots
       WHERE auction_id = ? AND name = ? AND amount > 0${sellerSql}
         AND TRIM(lot_no) = ?
         AND (reserved IS NULL OR reserved = 0)
     AND COALESCE(godown,0) = 0
         AND ${hasValidGstinSql('cr')}
       ORDER BY lot_no`,
      [auctionId, sellerName, ...sellerArgs, lotNo]
    );
  }

  if (!lots.length) return null;

  const gstGoods = cfg.gst_goods || 5;
  const companyState = cfg.business_state === 'KERALA' ? '32' : '33';

  // Purchase invoice: TOTAL QTY column = sold qty + sample-refund qty.
  // Matches the same convention used by Bills of Supply so the column
  // means the same thing on both PDFs.
  const sbRefundKgPurchase = Number(cfg.sb_refund) || 0;
  let totalQty = 0, totalPuramt = 0, totalBags = 0, totalRefundQty = 0;
  const lineItems = [];

  for (const lot of lots) {
    const sellerState = gstinStateCode(lot.cr);
    const isInter = sellerState !== companyState;

    const baseQty   = (lot.pqty || lot.qty) || 0;
    const lineTotal = baseQty + sbRefundKgPurchase;
    // Line amount = Total Qty × price (qty + sample-bag refund kg).
    // Previously this was qty-only via lot.puramt — the sample-bag
    // refund kgs went uncharged. GST + grand total now scale with the
    // full delivered weight per the business rule.
    const lineAmount = Math.round(lineTotal * (Number(lot.price) || 0) * 100) / 100;

    const rcgst = isInter ? 0 : Math.round(lineAmount * (gstGoods / 2) / 100 * 100) / 100;
    const rsgst = isInter ? 0 : Math.round(lineAmount * (gstGoods / 2) / 100 * 100) / 100;
    const rigst = isInter ? Math.round(lineAmount * gstGoods / 100 * 100) / 100 : 0;

    totalQty       += lineTotal;
    totalRefundQty += sbRefundKgPurchase;
    totalPuramt    += lineAmount;
    totalBags      += lot.bags || 0;

    lineItems.push({
      lot: lot.lot_no, bags: lot.bags, grade: lot.grade,
      qty: lot.qty, pqty: lot.pqty,
      refundQty: sbRefundKgPurchase,
      totalQty:  lineTotal,
      price: lot.price, prate: lot.prate,
      // amount + puramt both report the Total-Qty-based line amount
      // so the PDF rows and downstream consumers stay in sync.
      amount: lineAmount, puramt: lineAmount,
      com: lot.com, sertax: lot.sertax,
      cgst: rcgst, sgst: rsgst, igst: rigst
    });
  }

  const firstLot = lots[0];
  const sellerState = gstinStateCode(firstLot.cr);
  const isInter = sellerState !== companyState;

  let totalCgst = 0, totalSgst = 0, totalIgst = 0;
  lineItems.forEach(li => { totalCgst += li.cgst; totalSgst += li.sgst; totalIgst += li.igst; });

  const totalBeforeRound = totalPuramt + totalCgst + totalSgst + totalIgst;
  const roundDiff = Math.round(totalBeforeRound) - totalBeforeRound;
  const grandTotal = Math.round(totalBeforeRound);

  // ── TDS calculation (Section 194Q) ──
  //
  // 1) GSTIN format compatibility: the purchases table may have rows with
  //    gstin in either form ("GSTIN.32AAA..." or bare "32AAA..."). We
  //    derive both candidates from the current lot's cr and match either.
  //
  // 2) Amount basis must match: this trade's amount and the running prior
  //    total must be on the SAME basis (both with-GST or both excl-GST),
  //    otherwise the threshold check is inconsistent. The `purchases.total`
  //    column = puramt + GST = grand total (with GST). So:
  //      • flag_wgst=true  → prior=SUM(total), current=grandTotal       ✓
  //      • flag_wgst=false → prior=SUM(amount), current=totalPuramt    ✓
  //    (`purchases.amount` is stored as the pre-GST puramt subtotal.)
  const cr = String(firstLot.cr || '').trim();
  const gstinPrefixed = cr.toUpperCase().startsWith('GSTIN.') ? cr : ('GSTIN.' + cr);
  const gstinBare     = cr.toUpperCase().startsWith('GSTIN.') ? cr.substring(6) : cr;
  //
  // 3) "Prior" means trades that come BEFORE this one, chronologically —
  //    it must NOT include this trade itself, nor any later one. This
  //    function runs twice per invoice: once at generate time (before the
  //    purchases row exists) and again on every PDF re-render (after it
  //    exists, and after later auctions have been invoiced). A plain
  //    "sum everything for this seller this FY" therefore gave a different
  //    answer each time. On a seller's first threshold-crossing trade the
  //    re-render counted the trade in its own `prior`, flipped to the
  //    already-crossed branch and charged TDS on the FULL amount instead
  //    of only the excess — so the PDF disagreed with the stored
  //    `purchases.tds` shown on screen by exactly threshold × rate
  //    (₹5,000 at 50 L / 0.1%). Ordering by (date, auction_id) is stable
  //    on re-render and matches how 194Q actually accumulates.
  //
  // 4) LOT-WISE mode needs a third ordering key. Seller-wise generation puts
  //    at most ONE purchase row per (dealer, auction), so ordering by
  //    (date, auction_id) totally orders a dealer's trades and "prior" is
  //    unambiguous. Lot-wise generation puts N rows there — one per lot —
  //    all sharing the same date AND the same auction_id. Under the
  //    two-key rule every one of those rows excludes all of its siblings,
  //    so each lot computes the same `prior` and each independently
  //    concludes it is the trade that crossed the 50 L threshold. A dealer
  //    crossing on a 5-lot trade would be charged the crossing-trade
  //    calculation five times over.
  //
  //    Within one auction the invoice NUMBER is the sequence in which the
  //    documents were raised, so it is the correct third key: a lot-wise
  //    row counts its same-auction siblings with a SMALLER invoice number
  //    as prior. That ordering is stable on re-render (the number is
  //    stored on the row) and is exactly how the numbers were handed out.
  //
  //    Applied ONLY in lot-wise mode. Seller-wise rows keep the original
  //    two-key rule untouched — the flag must not move a single rupee of
  //    TDS on documents raised the old way.
  const _auc = db.get('SELECT ano, date FROM auctions WHERE id = ?', [auctionId]);
  const aucId   = Number(auctionId);
  const aucDate = _auc ? _auc.date : '';
  const priorAmountCol = cfg.flag_wgst ? 'total' : 'amount';
  const docSeq = parseInt(String(opts.docNo == null ? '' : opts.docNo).trim(), 10);
  const useLotSeq = isLotWise && Number.isFinite(docSeq);
  const siblingSql = useLotSeq
    ? ` OR (date = ? AND COALESCE(auction_id, -1) = ?
            AND TRIM(COALESCE(lot_no,'')) <> ''
            AND CAST(invo AS INTEGER) < ?)`
    : '';
  const priorPurchases = db.get(
    `SELECT COALESCE(SUM(${priorAmountCol}),0) as total
       FROM purchases
      WHERE (gstin = ? OR gstin = ?) AND date >= ?
        AND (date < ? OR (date = ? AND COALESCE(auction_id, -1) < ?)${siblingSql})`,
    [gstinPrefixed, gstinBare, cfg.season_start || '2026-04-01',
     aucDate, aucDate, aucId,
     ...(useLotSeq ? [aucDate, aucId, docSeq] : [])]
  );
  const tdsAmount = cfg.flag_tds_purchase 
    ? calculateTDS(cfg.flag_wgst ? grandTotal : totalPuramt, priorPurchases ? priorPurchases.total : 0, cfg)
    : 0;
  const invoiceAmount = grandTotal - tdsAmount;

  return {
    // trader_id travels with the seller so the caller can stamp it on the
    // purchases row — that is what lets a reprint find the right master
    // later instead of re-guessing from a shared name.
    seller: { name: firstLot.name, address: firstLot.padd, place: firstLot.ppla,
              cr: firstLot.cr, pan: firstLot.pan, state: firstLot.pstate,
              trader_id: firstLot.trader_id != null ? firstLot.trader_id : null },
    auctionNo: _auc ? _auc.ano : '',
    // Lot-wise identity, echoed back so the caller can stamp purchases.lot_no
    // / lot_id without re-querying. Both null on a seller-wise build, which is
    // precisely what marks the stored row as seller-wise.
    lotWise: isLotWise,
    lotNo: isLotWise ? String(firstLot.lot_no || '') : '',
    lotId: isLotWise ? (firstLot.id != null ? firstLot.id : null) : null,
    lineItems,
    summary: {
      totalQty, totalRefundQty, totalBags, totalPuramt, totalCgst, totalSgst, totalIgst,
      roundDiff, grandTotal, tdsAmount, invoiceAmount, isInter
    }
  };
}

/**
 * Generate payment summary for sellers (PAYCHECK.PRG equivalent)
 */
// ── Seller identity in SQL ───────────────────────────────────────────────
// Which seller a lot belongs to, in order of how much the key can be trusted:
//
//   1. trader_id — the real foreign key into `traders`. Unique per master row,
//      so it is the only thing that separates two sellers who share a name.
//   2. user_id   — the Sellers-screen User ID, for lots that carry one.
//      NOTE the 'import' guard: the bulk lot importer defaults this column to
//      the literal string 'import' when the file has no USER_ID, and on a real
//      database that is EVERY row. Treating it as an identity would key every
//      such lot alike, so it is explicitly discarded.
//   3. name      — last resort, for legacy lots with neither. Same grouping
//      these installs have always had.
const SELLER_KEY_SQL = (a) => `COALESCE(
    CASE WHEN ${a}.trader_id IS NOT NULL THEN 'id:' || ${a}.trader_id END,
    CASE WHEN UPPER(TRIM(COALESCE(${a}.user_id,''))) IN ('', 'IMPORT')
         THEN NULL ELSE 'uid:' || TRIM(${a}.user_id) END,
    'name:' || UPPER(TRIM(${a}.name)))`;

// Does this DB carry the per-lot advance store? `lot_advances` is created by
// initDb, so on any current install the answer is yes — but the money readers
// below must not blow up on a partially-migrated one, and a table check is far
// cheaper than wrapping every query in a fallback. Result is per-db, cached on
// the handle so a report that calls several of these pays for it once.
function hasLotAdvances(db) {
  if (db.__hasLotAdvances === undefined) {
    try {
      db.__hasLotAdvances = !!db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lot_advances'");
    } catch (_) { db.__hasLotAdvances = false; }
  }
  return db.__hasLotAdvances;
}

// Per-seller total of the advances paid against individual lots ("Pay Advance"
// on the lot-wise Payments screen). Keyed by the same seller identity the
// payment roll-ups group on, so the figure it returns can be subtracted from
// their payable.
//
// The scope MUST match the caller's own lot set or the deduction over- or
// under-states: getBankPaymentData drops lots already paid out (`onlyUnpaid`),
// getPaymentSummary counts them, both can be narrowed to one state, and
// `includeUnpriced` says whether lots still awaiting a price are in the set.
//
// The join is 1:1 (lot_advances.lot_id is the PRIMARY KEY), so nothing fans out
// and no SUM is doubled — the same trap the seller-wise aggregate above hit.
function lotAdvancesBySeller(db, auctionId, opts) {
  if (!hasLotAdvances(db)) return {};
  opts = opts || {};
  const out = {};
  try {
    // The amount > 0 filter is no longer free. An advance CAN now be recorded
    // on a lot that is not priced yet — that is when the seller is normally
    // paid one, right after lot entry — so this has to follow the caller's own
    // lot set exactly: including those rows against a priced-only roll-up would
    // net an advance off a payable that does not contain the lot it was paid
    // on, and excluding them from a roll-up that DOES list unpriced lots would
    // hide money already out of the door.
    let sql = `SELECT ${SELLER_KEY_SQL('l')} AS seller_key, COALESCE(SUM(la.advance), 0) AS adv
                 FROM lot_advances la JOIN lots l ON l.id = la.lot_id
                WHERE la.auction_id = ? AND l.auction_id = ?
                  AND (l.paid IS NULL OR l.paid = '')`;
    const params = [auctionId, auctionId];
    if (!opts.includeUnpriced) sql += ' AND l.amount > 0';
    if (opts.onlyUnpaid) sql += ' AND l.paid_at IS NULL';
    if (opts.state) { sql += ' AND l.state = ?'; params.push(opts.state); }
    sql += ` GROUP BY ${SELLER_KEY_SQL('l')}`;
    for (const r of db.all(sql, params) || []) out[String(r.seller_key || '')] = Number(r.adv) || 0;
  } catch (_) { /* treat as no advances rather than failing the export */ }
  return out;
}

// ── TDS (194Q) per LOT ───────────────────────────────────────────────────
// TDS on purchase is withheld by US from what we pay the seller, so it comes
// off the payable — and the figure lives on the PURCHASE INVOICE
// (`purchases.tds`), not on the lots. Every payable surface needs it at lot
// granularity: the lot-wise Payments screen pays per lot, its seller-wise (RD)
// view sums a seller's lots, and the bank export can be handed any subset of
// them. One share per lot makes all of those add up to the same money.
//
// Two shapes of purchase row, because the office can raise either:
//   • LOT-WISE (purchases.lot_no / lot_id set — flag_lotwise_purchase) — the
//     row already IS one lot's invoice, so its TDS is attributed directly.
//     Nothing is estimated.
//   • SELLER-WISE (no lot_no) — one invoice covers the seller's whole trade,
//     so its TDS is spread across that seller's priced lots in proportion to
//     lot amount, with the remainder on the last lot so the shares sum EXACTLY
//     to the invoice's TDS. This is the same allocation the Payments lot-
//     selection modal has always used (see _payLotsState in index.html), kept
//     identical on purpose: two screens quoting different TDS for one lot is
//     how an operator loses trust in both.
//
// A share is fixed per lot, so any subset's TDS is just the sum of its lots'
// shares — which is what lets a part-paid seller's bank line carry the right
// portion instead of the whole invoice's.
//
// Returns { byLot: {lotId: tds}, bySellerKey: {seller_key: tds} }. Empty maps
// when nothing is withheld (flag_tds_purchase off ⇒ every purchases.tds is 0),
// so callers need no flag check of their own.
function tdsByLot(db, auctionId) {
  const byLot = {}, bySellerKey = {};
  let rows = [];
  try {
    rows = db.all(
      `SELECT name, trader_id, TRIM(COALESCE(lot_no,'')) AS lot_no, lot_id,
              COALESCE(tds,0) AS tds
         FROM purchases
        WHERE auction_id = ? AND COALESCE(tds,0) <> 0`,
      [auctionId]) || [];
  } catch (_) { return { byLot, bySellerKey }; }
  if (!rows.length) return { byLot, bySellerKey };

  // Every priced lot in the trade, with the identity the rest of the payment
  // code groups on. Read once — the allocation below needs the whole set.
  const lots = db.all(
    `SELECT id, TRIM(COALESCE(lot_no,'')) AS lot_no, name, trader_id,
            COALESCE(amount,0) AS amount, ${SELLER_KEY_SQL('lots')} AS seller_key
       FROM lots
      WHERE auction_id = ? AND amount > 0
      ORDER BY CAST(lot_no AS INTEGER), lot_no`,
    [auctionId]) || [];
  const add = (lotId, key, v) => {
    if (!v) return;
    if (lotId != null) byLot[lotId] = (byLot[lotId] || 0) + v;
    if (key) bySellerKey[key] = (bySellerKey[key] || 0) + v;
  };

  // Index the lots by the two things a purchase row can name them by.
  const byLotNo = new Map();
  for (const l of lots) if (l.lot_no) byLotNo.set(l.lot_no, l);
  const byId = new Map(lots.map(l => [l.id, l]));
  // Seller buckets, keyed the way a purchase row identifies its seller:
  // trader_id when it carries one (two same-named dealers stay apart — see
  // namesake parties), else the upper-cased name for rows raised before
  // purchases.trader_id existed.
  const byTrader = new Map(), byName = new Map();
  for (const l of lots) {
    if (l.trader_id != null) {
      if (!byTrader.has(l.trader_id)) byTrader.set(l.trader_id, []);
      byTrader.get(l.trader_id).push(l);
    }
    const n = String(l.name || '').trim().toUpperCase();
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(l);
  }

  for (const r of rows) {
    const tds = Number(r.tds) || 0;
    if (!tds) continue;
    // LOT-WISE row: attribute to the one lot it invoices. lot_id first (it
    // pins the row even if the lot was renumbered), lot_no as the fallback.
    const direct = (r.lot_id != null && byId.get(r.lot_id)) || (r.lot_no && byLotNo.get(r.lot_no));
    if (direct) { add(direct.id, direct.seller_key, tds); continue; }
    // SELLER-WISE row: spread across that seller's priced lots.
    const mine = (r.trader_id != null && byTrader.get(r.trader_id))
      || byName.get(String(r.name || '').trim().toUpperCase())
      || [];
    if (!mine.length) continue;
    const sum = mine.reduce((a, l) => a + (Number(l.amount) || 0), 0);
    let alloc = 0;
    mine.forEach((l, i) => {
      // Remainder on the LAST lot, so the shares sum to the invoice's TDS to
      // the paisa however the proportions round.
      const v = (i === mine.length - 1)
        ? Math.round((tds - alloc) * 100) / 100
        : (sum > 0 ? Math.round((tds * (Number(l.amount) || 0) / sum) * 100) / 100 : 0);
      alloc += (i === mine.length - 1) ? 0 : v;
      add(l.id, l.seller_key, v);
    });
  }
  return { byLot, bySellerKey };
}

function getPaymentSummary(db, auctionId, state, cfg, includeUnpriced) {
  // Per-seller, per-auction payment roll-up for the Payments tab (and the
  // lot-selection modal + payment statement, which must agree with it).
  //   Net Amount = Σ lots.balance  (Amount + Refund − Commission − Handling − GST)
  //   Advance    = per-seller advance already paid (payment_advances table)
  //   LotAdvance = advances paid against individual lots (lot_advances table,
  //                written by the lot-wise screen's Pay Advance)
  //   Payable    = Net − Advance − LotAdvance
  //   Discount   = early-payment settlement discount on immediate-payment lots;
  //                DISPLAY-ONLY (opt-in via auctions.discount_applied) — it does
  //                NOT change Payable.
  // Debit notes are NOT part of this — they are separate documents and do not
  // change the Payments payable (see the note before the settlement-discount
  // block below). The query also pulls per-seller GST sums so the tab can
  // show a "GST 18% (CGST+SGST+IGST)" column.
  // Sellers are identified by USER ID — two masters can share a name (two
  // "BASKARAN S", user ids P0002613 / P0003011) and grouping on the name
  // alone rolled them into one row, hiding that they are different people
  // with different bank accounts. Falls back to the name for legacy lots
  // imported before `lots.user_id` was captured, so those group as before.
  const sellerKeySql = SELLER_KEY_SQL('l');
  let query = `SELECT l.name, l.cr, MAX(l.aadhar) AS aadhar,
    -- Seller phone. Display-only; nothing computes from it.
    --
    -- lots.tel is a snapshot taken when the lot was BOOKED, so it is blank for
    -- every lot imported without a phone and stale for any number added or
    -- corrected in the master afterwards. Fall back to the seller master so
    -- the number shown is the one the office actually has.
    MAX(COALESCE(NULLIF(TRIM(COALESCE(l.tel,'')), ''),
                 (SELECT NULLIF(TRIM(COALESCE(t.tel,'')), '') FROM traders t WHERE t.id = l.trader_id),
                 '')) AS tel,
    -- Every number this seller can be found BY, as one haystack for the
    -- Payments search box: the lot snapshot, the master's phone and its
    -- WhatsApp number. Searching had only the snapshot, so a seller whose
    -- number lives on their master record but not on the lot was unfindable.
    MAX(TRIM(COALESCE(l.tel,'')) || ' ' ||
        COALESCE((SELECT TRIM(COALESCE(t.tel,'')) || ' ' || TRIM(COALESCE(t.whatsapp,''))
                    FROM traders t WHERE t.id = l.trader_id), '')) AS tel_search,
    ${sellerKeySql} AS seller_key,
    MAX(l.trader_id) AS trader_id,
    TRIM(COALESCE(l.user_id,'')) AS user_id,
    SUM(l.qty) as total_qty, SUM(l.amount) as total_amount,
    SUM(l.pqty) as total_pqty, SUM(l.prate) as avg_prate,
    SUM(l.puramt) as total_puramt,
    SUM(l.refund) as lot_discount,
    SUM(COALESCE(l.com,0)) as total_commission,
    SUM(COALESCE(l.cgst,0)) as total_cgst,
    SUM(COALESCE(l.sgst,0)) as total_sgst,
    SUM(COALESCE(l.igst,0)) as total_igst,
    SUM(l.balance) as total_payable,
    SUM(CASE WHEN COALESCE(l.immediate_payment,0)=1 THEN l.balance ELSE 0 END) as immediate_payable,
    COUNT(*) as lot_count,
    -- How many DESTINATION accounts this seller's lots resolve to — which is
    -- what the "multiple banks" badge is really asking, and it must agree with
    -- the bank export or the badge sends the operator off to split a file that
    -- comes out as one line anyway.
    --
    -- Counting raw bank_ids got this wrong twice over. A pin is not proof of a
    -- destination: the row it names can have been deleted, or left behind by a
    -- seller correction and so belong to somebody else — both fall back to the
    -- default. And a pin naming the seller's OWN default is the same
    -- destination as no pin at all, not a second account.
    --
    -- So resolve each lot the way getBankPaymentData's resolveDest does —
    -- owned pin, else the seller's default account, else the legacy
    -- traders.acctnum — and count the distinct answers.
    COUNT(DISTINCT COALESCE(
      (SELECT tb.acctnum FROM trader_banks tb
        WHERE tb.id = l.bank_id AND tb.trader_id = l.trader_id),
      (SELECT tb.acctnum FROM trader_banks tb
        WHERE tb.trader_id = l.trader_id ORDER BY tb.is_default DESC, tb.id LIMIT 1),
      (SELECT tr.acctnum FROM traders tr WHERE tr.id = l.trader_id),
      '')) AS bank_dest_count,
    MAX(COALESCE(l.immediate_payment,0)) AS any_immediate,
    SUM(COALESCE(l.immediate_payment,0)) AS immediate_lot_count
    FROM lots l WHERE l.auction_id = ?`;
  // Normally only priced lots (amount > 0) count toward the Payments roll-up.
  // `includeUnpriced` relaxes that so sellers whose lots aren't priced yet
  // still appear — lets the operator pre-enter advances BEFORE price import.
  // Their money columns come out 0 (flagged `unpriced` below); exports keep
  // the strict amount>0 filter, so this never leaks into bank/XLSX output.
  if (!includeUnpriced) query += ' AND l.amount > 0';
  const params = [auctionId];
  if (state) { query += ' AND l.state = ?'; params.push(state); }
  query += ` GROUP BY ${sellerKeySql}, l.name, l.cr ORDER BY l.state, l.name`;
  const sellers = db.all(query, params);

  // TDS (u/s 194Q) is held on the purchase invoice — one row per seller per
  // auction in `purchases` — not on the lots. Pull it per seller name so the
  // Payments tab can show a "TDS" column alongside the lot-derived figures.
  // Keyed by trader_id where the purchase carries one, so two same-named
  // dealers get their own TDS instead of one seeing the other's. Falls back to
  // the name for purchases raised before purchases.trader_id existed.
  const tdsRows = db.all(
    `SELECT name, trader_id, SUM(COALESCE(tds,0)) AS tds
       FROM purchases WHERE auction_id = ? GROUP BY trader_id, name`,
    [auctionId]) || [];
  const tdsByName = {}, tdsByTrader = {};
  tdsRows.forEach(r => {
    const v = Number(r.tds) || 0;
    if (r.trader_id != null) tdsByTrader[r.trader_id] = (tdsByTrader[r.trader_id] || 0) + v;
    const k = String(r.name || '').trim().toUpperCase();
    tdsByName[k] = (tdsByName[k] || 0) + v;
  });

  // Per-seller advance already paid (Payments tab "Advance" column). Deducted
  // from the payable: Payable = Net Amount − Advance. Keyed case-insensitively
  // by seller name (same key as the lot rollup / TDS map above).
  const advByName = {};
  const advAtByName = {};
  try {
    const advRows = db.all(
      'SELECT name_key, advance, updated_at FROM payment_advances WHERE auction_id = ?',
      [auctionId]) || [];
    advRows.forEach(r => {
      const k = String(r.name_key || '').trim().toUpperCase();
      // `name_key` is the seller identity: 'id:<trader_id>' for rows written
      // since advances became id-keyed, the bare uppercase name before that.
      advByName[k] = Number(r.advance) || 0;
      advAtByName[k] = r.updated_at || '';   // when the advance was recorded
    });
  } catch (_) { /* table missing on very old DBs — treat as no advances */ }

  // Advances paid against INDIVIDUAL lots, from the lot-wise Payments screen.
  // A separate store from the per-seller column above (see db.js) and reported
  // as its own field, so the editable "Advance" cell keeps showing exactly the
  // number that was typed into it — but both come off the payable, or this
  // screen would ask for money that has already gone out.
  const lotAdvBySellerKey = lotAdvancesBySeller(db, auctionId, { state, includeUnpriced });

  // Per-lot TDS shares, rolled up per seller — see tdsByLot(). Used both to
  // report the TDS column and to deduct it from the payable.
  const tdsShareBySellerKey = tdsByLot(db, auctionId).bySellerKey;

  // Settlement discount is display-only and opt-in per auction: it stays 0
  // until the operator clicks "Calculate All Discounts" (auctions.discount_applied
  // = 1). When off, every seller's Discount reads 0 on-screen and in exports.
  let discountApplied = 0;
  try {
    const a = db.get('SELECT discount_applied FROM auctions WHERE id = ?', [auctionId]);
    discountApplied = a && Number(a.discount_applied) === 1 ? 1 : 0;
  } catch (_) { discountApplied = 0; }

  // Debit notes are intentionally NOT read here. They are separate
  // documents and no longer affect the Payments payable — the on-screen
  // list, the lot-selection modal, and the bank/XLSX exports all show the
  // same clean net (lots.balance, less the early-payment settlement
  // discount below). Previously this subtracted each seller's debit-note
  // total from Net, which made the screen disagree with the modal.
  // Days-based settlement discount (Payments tab + statement). Pooler vs
  // dealer is inferred from the seller's `cr`: a cr carrying a GSTIN →
  // registered dealer (uses `dealer_days`); anything else → pooler (uses
  // `discount_days`). `discount_pct` is applied directly (₹ per 1000 per
  // day — no ÷100), matching the existing debit-note discount convention.
  const discPct    = Number(cfg && cfg.discount_pct)  || 0;
  const poolerDays = Number(cfg && cfg.discount_days) || 0;
  const dealerDays = Number(cfg && cfg.dealer_days)   || 0;

  return sellers.map(s => {
    const lotDisc = Number(s.lot_discount) || 0;
    const cgst = Number(s.total_cgst) || 0;
    const sgst = Number(s.total_sgst) || 0;
    const igst = Number(s.total_igst) || 0;
    // Net amount = sum of each lot's Payable (lots.balance). No debit-note
    // adjustment — the days-based settlement discount below is taken off THIS.
    const netAmount = Number(s.total_payable) || 0;
    // Previous rule: dealer purely on a valid GSTIN in `cr` (SBL ignored).
    const isDealer = hasValidGstin(s.cr);
    const days = isDealer ? dealerDays : poolerDays;
    // Display-only settlement discount, opt-in per auction via
    // "Calculate All Discounts" (discount_applied). This is the "for ALL
    // sellers at once" mode: the days-based discount is computed on each
    // seller's FULL net amount, not just their immediate-payment lots — so
    // every seller gets a figure even when no lots are flagged immediate.
    // Never affects Payable.
    const sellerDiscount = discountApplied
      ? Math.round(netAmount / 1000 * days * discPct)
      : 0;
    // Advance already paid to this seller (deducted from Payable below).
    const advKey = (s.trader_id != null && advByName[`ID:${s.trader_id}`] != null)
      ? `ID:${s.trader_id}` : String(s.name || '').trim().toUpperCase();
    const advance = advByName[advKey] || 0;
    // Advance paid lot-by-lot on the lot-wise screen for this same seller.
    const lotAdvance = lotAdvBySellerKey[String(s.seller_key || '')] || 0;
    // Unpriced = this seller has no priced lots yet (all amounts still 0),
    // i.e. price import hasn't run. Only possible when includeUnpriced is set.
    // The UI shows "—" for the money columns and keeps just Advance editable.
    const unpriced = (Number(s.total_amount) || 0) <= 0;
    // TDS withheld on this seller's purchase invoice(s). Prefer the per-lot
    // shares — they are scoped to the lots this roll-up actually covers, so a
    // state-filtered or priced-only view does not deduct TDS for lots it is
    // not showing. Falls back to the whole-invoice figure keyed by identity
    // then name, for a seller whose lots the share map could not reach.
    const tdsDeduct = (tdsShareBySellerKey[String(s.seller_key || '')] != null)
      ? tdsShareBySellerKey[String(s.seller_key || '')]
      : ((s.trader_id != null && tdsByTrader[s.trader_id] != null)
          ? tdsByTrader[s.trader_id]
          : (tdsByName[String(s.name || '').trim().toUpperCase()] || 0));
    return {
      ...s,
      unpriced,
      // Per-seller commission (lots.com) — shown in the Payments "Commission"
      // column. Independent of discount; does not affect payable.
      total_commission: Number(s.total_commission) || 0,
      total_tax: cgst + sgst + igst,
      // TDS deducted on this seller's purchase invoice (194Q). Subtracted
      // from total_payable below — see the note there.
      tds: tdsDeduct,
      // Purchase = sale amount + sample-bag refund (the base commission is
      // charged on), summed per seller.
      purchase_value: (Number(s.total_amount) || 0) + lotDisc,
      // Seller classification + the new days-based settlement discount.
      seller_type: isDealer ? 'dealer' : 'pooler',
      net_amount: netAmount,
      seller_discount: sellerDiscount,
      // Whether the display-only settlement discount has been applied for this
      // auction. Lets the UI/statement distinguish "0 discount" from "not yet
      // calculated" and drives the reference line on the payment statement.
      discount_applied: discountApplied,
      // Advance already paid — user-entered per seller on the Payments tab.
      advance,
      // When the advance was recorded (payment_advances.updated_at) — drives
      // the "Advance paid on {date}" badge in the Advance column.
      advance_at: advAtByName[advKey] || '',
      // Advance recorded per LOT (lot-wise Payments → Pay Advance). Reported
      // separately from `advance` above so the editable per-seller cell is not
      // silently inflated by it; both are netted off total_payable below.
      lot_advance: lotAdvance,
      // True when this seller's lots point at more than one bank account
      // (or a mix of tagged + untagged). Drives the "multiple banks" badge
      // on the Payments table so the user knows to export each account's
      // lots separately via the per-seller lot picker.
      multipleBanks: Number(s.bank_dest_count || 0) > 1,
      // Final payable = net amount − every advance already paid, per-seller
      // and per-lot alike — and less the TDS we withhold under 194Q, which is
      // money that goes to the government rather than to the seller. The
      // Purchases screen has always shown Payable = Total − TDS; this screen
      // used to show TDS as a column and not deduct it, so the two disagreed
      // about what the seller is owed. The bank export deducts the same
      // figure (getBankPaymentData), so the file pays what this says.
      //
      // `tdsDeduct` is 0 for every planter — TDS lives on RD purchase
      // invoices, and a Bill of Supply raises none — so this needs no
      // dealer/planter test of its own, and no flag check: with
      // flag_tds_purchase off every purchases.tds is 0.
      //
      // Clamped at 0 so advances plus TDS exceeding the net can never emit a
      // negative payable. The settlement discount stays display-only and is
      // intentionally NOT subtracted.
      total_payable: Math.max(0, netAmount - advance - lotAdvance - tdsDeduct),
    };
  });
}

/**
 * Generate bank payment data (BANKPAY.PRG — RTGS/NEFT format).
 * Used by both the "after discount" Bank Payment export (default) and
 * the "Bank Payment (Before)" export when `opts.before === true`.
 */
// Format a raw GROUP_CONCAT(lot_no) string into a clean, de-duped,
// numerically-sorted comma list for the bank payment REMARKS column
// (e.g. "12,13,14"). Returns '' when there are no lots.
function formatLotList(raw) {
  if (!raw) return '';
  const uniq = [...new Set(String(raw).split(',').map(s => s.trim()).filter(Boolean))];
  const allNumeric = uniq.every(x => /^\d+$/.test(x));
  uniq.sort(allNumeric ? (a, b) => Number(a) - Number(b) : undefined);
  return uniq.join(',');
}

// Sort key for `opts.orderByLot` — a bank row covers one or more lots, so it
// sorts on the SMALLEST lot it pays for. Numeric lot numbers order numerically
// and ahead of non-numeric ones, which fall to the end ordered as text; a row
// with no lots at all sorts last. Returns [number, text] compared in order.
function lotSortKey(lotList) {
  let num = Infinity, txt = null;
  for (const x of String(lotList || '').split(',')) {
    const t = x.trim();
    if (!t) continue;
    if (/^\d+$/.test(t)) { const n = Number(t); if (n < num) num = n; }
    else if (txt === null || t < txt) txt = t;
  }
  return [num, txt === null ? '' : txt];
}

// ── Shared money-routing helpers ─────────────────────────────────────
// Two bank files are produced from the same sellers: the payable one
// (getBankPaymentData) and the advance one (getAdvanceBankPaymentData). They
// must agree about WHO a seller is and WHICH account their money lands in —
// a divergence there does not produce a wrong-looking sheet, it pays the
// right money into the wrong account. So both go through the helpers below
// rather than each carrying its own copy of the rules.

// Stamp each aggregate row with its seller's master record: trader_id, the
// bank columns held on `traders` (legacy single-bank installs) and the
// address/phone the bank file prints.
//
// Resolution order is trader_id → user_id → name, and it matters: two sellers
// can share a name (two "BASKARAN S", user ids P0002613 / P0003011, different
// accounts), so the name is the last resort and never the first. 'IMPORT' is
// the importer's placeholder in user_id, not a key. A name lookup keeps the
// lowest id so it stays deterministic when the name IS duplicated.
function attachSellerMaster(db, rows) {
  const traderById = {}, traderByUserId = {}, traderByName = {};
  for (const t of db.all(
    `SELECT id, name, user_id, ifsc, acctnum, holder_name, padd, ppla, pin, tel
       FROM traders ORDER BY id`)) {
    traderById[t.id] = t;
    const uid = String(t.user_id || '').trim().toUpperCase();
    const nm  = String(t.name    || '').trim().toUpperCase();
    if (uid && traderByUserId[uid] == null) traderByUserId[uid] = t;
    if (nm  && traderByName[nm]    == null) traderByName[nm]    = t;
  }
  rows.forEach(p => {
    const rawUid = String(p.user_id || '').trim().toUpperCase();
    const uid = rawUid === 'IMPORT' ? '' : rawUid;
    const t = (p.lot_trader_id != null && traderById[p.lot_trader_id])
           || (uid && traderByUserId[uid])
           || traderByName[String(p.name || '').trim().toUpperCase()]
           || null;
    p.trader_id = t ? t.id : null;
    p.t_ifsc    = t ? t.ifsc        : '';
    p.t_acctnum = t ? t.acctnum     : '';
    p.t_holder  = t ? t.holder_name : '';
    p.t_tel     = t ? t.tel         : '';
    p.padd      = t ? t.padd        : '';
    p.ppla      = t ? t.ppla        : '';
    p.pin       = t ? t.pin         : '';
  });
  return rows;
}

// Where a seller's money actually lands.
//
//   bankFor(p, bankId)      the account a pinned bank_id ACTUALLY authorises,
//                           or null meaning "follow the seller's default"
//   resolveDest(p, bank)    the ifsc / acctnum / holder finally written
//
// The ownership test in bankFor is the point. `trader_banks` ids are RECYCLED:
// syncTraderBanks (server.js) deletes and re-inserts a seller's bank rows on
// every save, so a bank_id stamped at lot-entry (or advance) time can now name
// a row that has been handed to a DIFFERENT seller. Trusting it paid one
// seller's lots into another's account — a real case: three lots of
// ELAICHIROYAL PRIVATE LIMITED (₹17.5L) carried bank_id 38, which by then
// belonged to THAMARASSERIYIL SPICES POINT. An id the seller does not own is
// therefore treated as no pin at all, so the money falls back to their own
// default. Same guard the mobile receipt query carries (mobile-bridge.js,
// "AND tb.trader_id = t.id") and the Payments screen's bank-status check.
//
// The per-seller fallback chain when there is no usable pin:
//   1. trader_banks default (is_default = 1)
//   2. trader_banks first row
//   3. traders.ifsc/acctnum — legacy single-bank
function bankDestinations(db) {
  const bankByTraderId = {};
  try {
    for (const b of db.all(`
      SELECT trader_id, ifsc, acctnum, holder_name, is_default, id
        FROM trader_banks
       ORDER BY trader_id, is_default DESC, id ASC
    `)) {
      // First row per trader_id wins (already sorted by is_default DESC).
      if (bankByTraderId[b.trader_id] == null) bankByTraderId[b.trader_id] = b;
    }
  } catch (_) { /* trader_banks may not exist on partial migrations */ }

  // Loaded on first use — a whole-seller export never pins an account and
  // shouldn't pay for the scan.
  let bankById = null;
  const loadBanks = () => {
    if (bankById) return bankById;
    bankById = {};
    try {
      for (const b of db.all('SELECT id, trader_id, ifsc, acctnum, holder_name FROM trader_banks')) {
        bankById[b.id] = b;
      }
    } catch (_) { /* leave empty — every pin then falls back to the default */ }
    return bankById;
  };

  return {
    bankFor(p, bankId) {
      if (bankId == null) return null;
      const b = loadBanks()[bankId];
      if (!b) return null;                                  // row since deleted
      if (p.trader_id == null || b.trader_id !== p.trader_id) return null;
      return b;
    },
    resolveDest(p, routedBank) {
      const tb = p.trader_id != null ? bankByTraderId[p.trader_id] : null;
      return {
        ifsc:     (routedBank && routedBank.ifsc)        || (tb && tb.ifsc)        || p.t_ifsc    || '',
        acctnum:  (routedBank && routedBank.acctnum)     || (tb && tb.acctnum)     || p.t_acctnum || '',
        holderNm: (routedBank && routedBank.holder_name) || (tb && tb.holder_name) || p.t_holder  || p.name,
      };
    },
  };
}

// One output row of a bank file, in the shape every bank-format profile's
// columns read (see bank-formats.js).
//
//   rawAmount  pre-round; `flag_round` decides whether whole rupees are written
//   lotList    the lots this row pays for, or '' for a whole-seller row. Blank
//              keeps the REMARKS free of a "for lots …" clause, as it always
//              has been on unfiltered exports.
//   rowLots    what PARTICULARS prints — the picked lots, or all of them
//   kind       the word in REMARKS: 'PAYMENT' for the payable file, 'ADVANCE'
//              for the advance one, so a bank statement says which is which
function buildBankPaymentRow(p, rawAmount, o) {
  const amount = o.roundAmounts ? Math.round(rawAmount) : rawAmount;
  const ano = o.auction ? o.auction.ano : '';
  const kind = o.kind || 'PAYMENT';
  return {
    transactionType: rawAmount >= 200000 ? 'RTGS' : 'NEFT',
    // Firm's own account that funds are debited from. Kerala account per
    // config; same value on every row (single debit account for the batch).
    debitAccount: (o.cfg && o.cfg.bank_kl_acct) || '',
    // Beneficiary account type (SB/CA) is not stored per seller — left
    // blank for the user to fill before upload.
    accountType: '',
    ifsc: o.dest.ifsc,
    accountNo: o.dest.acctnum,
    beneficiaryName: o.dest.holderNm,
    address1: p.padd || '',
    address2: p.ppla || '',
    pin: p.pin || '',
    amount,
    remarks: `${ano} ${p.name} ${kind} ${rawAmount.toFixed(2)} Credited`
      + (o.lotList ? ` for lot${o.lotList.includes(',') ? 's' : ''} ${o.lotList}` : ''),
    holderName: o.dest.holderNm,
    // Seller phone + CR carried for presentation-only bank formats (e.g. the
    // HDFC A/C sheet's Phone column). `cr` is the leading candidate for that
    // format's "Particulars" column.
    phone: p.t_tel || '',
    cr: p.cr || '',
    // Particulars — Auction No + space + lot no(s) (e.g. "A10 024").
    particulars: `${ano} ${o.rowLots}`.trim(),
    // Internal only — the orderByLot sort reads it and it is stripped before
    // the rows are returned, so no bank format can accidentally print it.
    _lotList: o.rowLots,
  };
}

function getBankPaymentData(db, auctionId, cfg, opts) {
  opts = opts || {};
  const useBefore = !!opts.before;
  // Identity keys ('id:<trader_id>') from the Payments tab's tracked export.
  // When present they take precedence over the name filter — ticking one of
  // two same-named sellers must export only that one.
  const sellerKeyFilter = (Array.isArray(opts.sellerKeys) && opts.sellerKeys.length)
    ? new Set(opts.sellerKeys.map(k => String(k).trim().toUpperCase()))
    : null;
  const sellersFilter = (Array.isArray(opts.sellers) && opts.sellers.length)
    ? new Set(opts.sellers.map(s => String(s).trim().toUpperCase()))
    : null;
  // Per-seller lot-picks + already-exported exclusions (Payments tab's
  // tracked-export flow). Each is { sellerName: ['lot_no', ...] }, keyed
  // case-insensitively. lots → keep ONLY these lots; excludeLots → skip
  // these (already shipped in a prior export, so don't re-pay them).
  const _upMap = (m) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
    const o = {}; let any = false;
    for (const k of Object.keys(m)) {
      const arr = Array.isArray(m[k]) ? m[k].map(x => String(x).trim()).filter(Boolean) : [];
      if (arr.length) { o[String(k).trim().toUpperCase()] = arr; any = true; }
    }
    return any ? o : null;
  };
  const lotPicks    = _upMap(opts.lots);
  const excludeLots = _upMap(opts.excludeLots);
  const hasLotFilter = !!(lotPicks || excludeLots);
  // Seller identity and account routing — shared with the advance bank file so
  // the two can never disagree about where a seller's money goes.
  const dests = bankDestinations(db);
  // Bank Payment lists every seller in the trade with a non-zero
  // payable (or non-zero pre-discount amount in 'before' mode) — both
  // registered dealers AND unregistered (URD/agriculturist) farmers.
  // The earlier WHERE clause filtered to URD-only by excluding rows
  // whose `cr` looked like a GSTIN. That came from the legacy FoxPro
  // BANKPAY.PRG which only handled farmers — but the e-Auction flow pays
  // every seller via RTGS/NEFT, so all sellers must be included.
  // Result was: registered dealers had IFSC + acctnum on file, but the
  // SQL excluded them and returned empty rows, so the export was blank.
  //
  // Bank details come from `traders` (single-bank legacy) or
  // `trader_banks` (multi-bank). The LEFT JOIN to traders pulls
  // address/IFSC; we then COALESCE with trader_banks default for
  // sellers who maintain multiple bank accounts.
  // The seller is identified by USER ID, not by name. Two different sellers
  // can carry the same name (real case: two "BASKARAN S", user ids P0002613
  // and P0003011, different phones and different bank accounts) and keying on
  // the name conflated them in two separate ways:
  //
  //   • the LEFT JOIN matched BOTH master rows, so every lot fanned out into
  //     two result rows and the SUMs came out DOUBLED — a two-lot ₹20,000
  //     trade exported as a single ₹40,000 payment;
  //   • whichever master row the join happened to land on supplied the
  //     phone / IFSC / account for BOTH sellers, so one seller's money was
  //     routed into the other's account.
  //
  // Fix: aggregate with NO join (nothing to fan out), grouped by the lot's
  // own seller identity, then resolve the master row per group in JS. The
  // identity falls back to the name for legacy lots imported before
  // `lots.user_id` was captured, so those installs group exactly as before.
  const sellerKeySql = SELLER_KEY_SQL('l');
  let payments = db.all(
    `SELECT l.state, l.name, l.cr,
      ${sellerKeySql} AS seller_key,
      MAX(l.trader_id) AS lot_trader_id,
      TRIM(COALESCE(l.user_id,'')) AS user_id,
      SUM(l.puramt) as puramt, SUM(l.refund) as advance, SUM(l.balance) as payable,
      GROUP_CONCAT(l.lot_no) AS lot_nos
    FROM lots l
    WHERE l.auction_id = ? AND l.amount > 0
      AND (l.paid IS NULL OR l.paid = '')
      -- Already paid out via the lot-wise Payments export → never include it in
      -- ANY bank-payment file again (guards against a double payment from
      -- either the seller-wise or the lot-wise screen).
      AND l.paid_at IS NULL
    GROUP BY ${sellerKeySql}, l.name, l.cr
    ORDER BY l.state, l.name`,
    [auctionId]
  );

  // Resolve each group's master row — see attachSellerMaster for why the
  // trader_id → user_id → name order is not negotiable.
  attachSellerMaster(db, payments);
  if (sellerKeyFilter) {
    payments = payments.filter(p => sellerKeyFilter.has(String(p.seller_key || '').trim().toUpperCase()));
  } else if (sellersFilter) {
    payments = payments.filter(p => sellersFilter.has(String(p.name || '').trim().toUpperCase()));
  }

  // Per-seller advance already paid — deducted from the bank payout so the
  // exported amount matches the Payments tab's Payable (Net − Advance). Applied
  // only to whole-seller rows; partial (lot-picked) exports pay the picked lots
  // at face value since a seller-level advance can't be split across lots.
  const advanceByName = {};
  try {
    const advRows = db.all('SELECT name_key, advance FROM payment_advances WHERE auction_id = ?', [auctionId]) || [];
    advRows.forEach(r => { advanceByName[String(r.name_key || '').trim().toUpperCase()] = Number(r.advance) || 0; });
    // 'ID:<trader_id>' keys are exact — no same-name ambiguity to guard against.
  } catch (_) { /* table missing on old DBs — no advances */ }

  // Advances paid against INDIVIDUAL lots (lot-wise Payments → Pay Advance).
  // Unlike the per-seller advance above these CAN be split across lots — that
  // is the whole point of them — so they come off lot-picked exports too, and
  // the lot-picked branch below re-reads them per bank group rather than using
  // this per-seller roll-up. Scoped to the unpaid lots this export covers.
  const lotAdvBySellerKey = lotAdvancesBySeller(db, auctionId, { onlyUnpaid: true });
  const useLotAdv = hasLotAdvances(db);

  // TDS (194Q) withheld from what we pay the seller. It comes off the bank
  // payout for the same reason it comes off the on-screen Payable: the money
  // goes to the government, not to the seller, and a file that pays the gross
  // would pay out the TDS as well. Held per LOT so a lot-picked export carries
  // only the picked lots' share — see tdsByLot().
  //
  // Unlike the per-seller advance there is no same-name guard to apply: a
  // share is attached to a specific lot, so it can only ever be counted once.
  const _tds = tdsByLot(db, auctionId);
  const tdsByLotId = _tds.byLot;
  const tdsBySellerKey = _tds.bySellerKey;

  const auction = db.get('SELECT * FROM auctions WHERE id = ?', [auctionId]);
  const roundAmounts = cfg.flag_round;

  // Build one bank-payment output row for seller `p`. `rawAmount` is the
  // pre-round amount, `lotList` the formatted lot numbers for REMARKS, and
  // `routedBank` (or null → seller-default fallback chain) the destination.
  // The lots the row pays for are the picked subset when the caller filtered,
  // otherwise every lot the seller has in this trade.
  const buildRow = (p, rawAmount, lotList, routedBank) =>
    buildBankPaymentRow(p, rawAmount, {
      lotList: lotList || '',
      rowLots: lotList || formatLotList(p.lot_nos || ''),
      dest: dests.resolveDest(p, routedBank),
      auction, cfg, roundAmounts, kind: 'PAYMENT',
    });

  // `payment_advances` is keyed by NAME, so when one name covers two sellers
  // the advance cannot be attributed to either. Deducting it from both would
  // pay out less than is owed, so it is applied to the first group only —
  // the trade still settles exactly Payable − Advance in total.
  const groupsPerName = {};
  payments.forEach(p => {
    const n = String(p.name || '').trim().toUpperCase();
    groupsPerName[n] = (groupsPerName[n] || 0) + 1;
  });
  const advanceTaken = {};

  let result = payments.flatMap(p => {
    // 'before' uses puramt — pre-discount, useful when paying suppliers
    // before the deduction policy is applied. 'after' (default) uses
    // payable = puramt − discount − GST.
    const nameUpper = String(p.name || '').trim().toUpperCase();
    // Picks/exclusions arrive keyed by seller identity from the Payments tab,
    // or by name from older callers. Identity wins so a same-named seller's
    // picks are never applied to this one.
    const skUpper    = String(p.seller_key || '').trim().toUpperCase();
    const picksArr   = lotPicks    ? (lotPicks[skUpper]    || lotPicks[nameUpper])    : null;
    const excludeArr = excludeLots ? (excludeLots[skUpper] || excludeLots[nameUpper]) : null;
    if (!((picksArr && picksArr.length) || (excludeArr && excludeArr.length))) {
      // No lot filter for this seller → one seller-level row, default bank.
      // Deduct any advance already paid so the payout equals the on-screen
      // Payable (Net − Advance). Clamp at 0 so an advance ≥ payable never
      // produces a negative bank line.
      // An id-keyed advance belongs to exactly this seller — take it as is.
      // Only the legacy name-keyed fallback needs the once-only guard, because
      // one such row cannot be attributed between two same-named sellers.
      const idKey = (p.lot_trader_id != null) ? `ID:${p.lot_trader_id}` : null;
      let adv = 0;
      if (idKey && advanceByName[idKey] != null) {
        adv = advanceByName[idKey];
      } else {
        adv = advanceByName[nameUpper] || 0;
        if (adv && groupsPerName[nameUpper] > 1) {
          if (advanceTaken[nameUpper]) adv = 0;
          else advanceTaken[nameUpper] = true;
        }
      }
      // Lot advances are attributable to exactly one seller, so unlike the
      // legacy name-keyed row above there is no same-name guard to apply.
      const lotAdv = lotAdvBySellerKey[String(p.seller_key || '')] || 0;
      // Whole-seller row ⇒ the seller's whole TDS. 'before' mode pays the
      // pre-discount purchase amount, but the TDS was still withheld, so it
      // comes off both modes — as the advance does.
      const tds = tdsBySellerKey[String(p.seller_key || '')] || 0;
      const base = Math.max(0, (useBefore ? (p.puramt || 0) : (p.payable || 0)) - adv - lotAdv - tds);
      return [buildRow(p, base, '', null)];
    }
    // Re-sum balance/puramt over ONLY the picked (and not-excluded) lots
    // so the bank row pays exactly what's being settled now. Group the
    // covered lots BY bank account so a selection that spans multiple banks
    // produces one payment line per bank (NULL bank_id = untagged lots,
    // grouped together and routed to the seller-default account).
    // Scope to THIS seller by the same identity the aggregate grouped on —
    // matching on the name alone would pull a same-named seller's lots into
    // this row (and into theirs), paying both lots twice over.
    const params = [auctionId, p.seller_key];
    let extra = '';
    if (picksArr && picksArr.length)    { extra += ` AND l.lot_no IN (${picksArr.map(() => '?').join(',')})`;     for (const x of picksArr)   params.push(String(x)); }
    if (excludeArr && excludeArr.length){ extra += ` AND l.lot_no NOT IN (${excludeArr.map(() => '?').join(',')})`; for (const x of excludeArr) params.push(String(x)); }
    // Advance already paid against the picked lots, summed alongside them.
    // The join is 1:1 on lot_advances' PRIMARY KEY, so it cannot fan the lot
    // rows out and double the payable — the failure this aggregate was
    // rewritten to avoid. Omitted entirely on a DB without the table.
    const groups = db.all(
      `SELECT l.bank_id AS bank_id,
              COALESCE(SUM(l.balance),0) AS payable, COALESCE(SUM(l.puramt),0) AS puramt,
              ${useLotAdv ? 'COALESCE(SUM(la.advance),0)' : '0'} AS lot_advance,
              GROUP_CONCAT(l.lot_no) AS lot_nos,
              -- Lot ids of this group, so the TDS shares of exactly these
              -- lots can be summed below. Summing the seller's whole TDS here
              -- would withhold the entire invoice's TDS from a part payment.
              GROUP_CONCAT(l.id) AS lot_ids
         FROM lots l${useLotAdv ? ' LEFT JOIN lot_advances la ON la.lot_id = l.id' : ''}
        WHERE l.auction_id = ? AND l.amount > 0
          AND (l.paid IS NULL OR l.paid = '') AND ${sellerKeySql} = ?${extra}
        GROUP BY l.bank_id`,
      params
    ) || [];
    // This group's TDS = the shares of the lots it covers. Additive by
    // construction, so the groups of a seller sum to that seller's TDS when
    // every lot is picked, and to less when only some are.
    const tdsOf = (g) => String(g.lot_ids || '')
      .split(',')
      .map(s => Number(String(s).trim()))
      .filter(n => Number.isFinite(n))
      .reduce((a, id) => a + (tdsByLotId[id] || 0), 0);
    // Net of the advance in both modes: the money is out of the door either
    // way, so paying the full figure again would pay it twice. Clamped per
    // group so an advance larger than its own group's total never eats into
    // another bank account's line.
    const amtOf = g => Math.max(0,
      (useBefore ? (Number(g.puramt) || 0) : (Number(g.payable) || 0))
        - (Number(g.lot_advance) || 0) - tdsOf(g));

    // Bucket the covered lots by the account they will ACTUALLY be paid into,
    // not by the raw bank_id they carry. Several distinct bank_ids routinely
    // resolve to ONE destination — a stale id, an untagged lot, and a lot
    // pinned to the seller's own default account all end up at that default —
    // and keying the split on the raw id emitted a separate line for each, so
    // the same account appeared several times in one payment file (the same
    // seller above exported as 4 lines, 3 of them into the identical account).
    // Keying on the resolved destination merges those back into one line while
    // still splitting genuinely different accounts.
    const buckets = new Map();
    for (const g of groups) {
      // bankFor applies the ownership test — a pin naming an account this
      // seller does not own is treated as no pin at all.
      const bank = dests.bankFor(p, g.bank_id);
      const d = dests.resolveDest(p, bank);
      const key = `${String(d.ifsc).trim().toUpperCase()}|${String(d.acctnum).trim()}`;
      let b = buckets.get(key);
      if (!b) { b = { bank, amount: 0, lots: [] }; buckets.set(key, b); }
      // A bucket first reached by fallback carries a null router; adopt the
      // first explicit pin that lands in it. Both resolve to this same
      // account, so this only preserves the operator's stated intent.
      else if (b.bank == null && bank != null) b.bank = bank;
      b.amount += amtOf(g);
      if (g.lot_nos) b.lots.push(g.lot_nos);
    }
    // One row per destination. A single bucket means every covered lot pays
    // into one account — the merged row, exactly as before.
    return [...buckets.values()].map(b =>
      buildRow(p, b.amount, formatLotList(b.lots.join(',')), b.bank));
  });
  // When lot-filtering is active, drop rows that net to zero — a seller
  // whose remaining (un-exported) lots all net to zero shouldn't appear.
  if (hasLotFilter) result = result.filter(r => Number(r.amount) > 0);
  // Lot-wise Payments exports what the operator sees, in the order they see it:
  // that screen lists lots ascending, so the bank sheet does too. Every other
  // caller keeps the seller-wise `ORDER BY l.state, l.name` above untouched.
  // A row can cover several lots, so it sorts on its smallest one; the original
  // index breaks ties so equal keys stay in their seller-wise order.
  if (opts.orderByLot) {
    result = result
      .map((r, i) => ({ r, i, k: lotSortKey(r._lotList) }))
      .sort((a, b) =>
        (a.k[0] - b.k[0]) ||
        (a.k[1] < b.k[1] ? -1 : a.k[1] > b.k[1] ? 1 : 0) ||
        (a.i - b.i))
      .map(x => x.r);
  }
  result.forEach(r => { delete r._lotList; });
  return result;
}

/**
 * Bank file for the ADVANCES recorded against individual lots (lot_advances,
 * written by the lot-wise Payments screen's Pay Advance). Same row shape and
 * same bank-format profile as getBankPaymentData — this is the sheet you send
 * the bank to actually MOVE the advance money, so it has to be uploadable
 * exactly like the payable one.
 *
 * ── What it pays ───────────────────────────────────────────────────
 * The advance itself, not the payable: one line per seller per destination
 * account, amounting to the sum of the advances on the lots it covers.
 * Nothing is netted or deducted — the payable file already deducts these
 * same advances, which is what stops the money going out twice.
 *
 * ── Which lots ─────────────────────────────────────────────────────
 * Only lots that carry an advance, and only while they are unpaid. Once a lot
 * is settled its advance has already come off that payment, so re-exporting
 * it here would pay the advance a second time.
 *
 * ── Where the money goes ───────────────────────────────────────────
 * `lot_advances.bank_id` is the account the operator said the advance was
 * paid into, so it routes the line — subject to the same ownership test as
 * every other payment (see bankDestinations). A lot with no account recorded,
 * or one naming an account its seller does not own, falls back to the
 * seller's default. Lines are then bucketed by the RESOLVED destination, so
 * several lots landing in one account produce one line rather than several.
 *
 * opts: { sellers, sellerKeys, lots, orderByLot } — the same filters the
 * payable export takes, so the screen can hand both the identical selection.
 */
function getAdvanceBankPaymentData(db, auctionId, cfg, opts) {
  opts = opts || {};
  cfg = cfg || {};
  if (!hasLotAdvances(db)) return [];

  const sellerKeyFilter = (Array.isArray(opts.sellerKeys) && opts.sellerKeys.length)
    ? new Set(opts.sellerKeys.map(k => String(k).trim().toUpperCase()))
    : null;
  const sellersFilter = (Array.isArray(opts.sellers) && opts.sellers.length)
    ? new Set(opts.sellers.map(s => String(s).trim().toUpperCase()))
    : null;
  // { sellerName|sellerKey: ['lot_no', …] } — keep ONLY these lots.
  const lotPicks = (() => {
    const m = opts.lots;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
    const o = {}; let any = false;
    for (const k of Object.keys(m)) {
      const arr = Array.isArray(m[k]) ? m[k].map(x => String(x).trim()).filter(Boolean) : [];
      if (arr.length) { o[String(k).trim().toUpperCase()] = new Set(arr); any = true; }
    }
    return any ? o : null;
  })();

  const sellerKeySql = SELLER_KEY_SQL('l');
  // One row per advanced lot — the grouping is done in JS because it keys on
  // the RESOLVED destination account, which SQL cannot see.
  // GODOWN mode pays the advances sitting against STORED STOCK instead of a
  // trade's lots. Same file, same bank format, same seller resolution — the
  // only difference is which rows are in scope, because stored stock carries
  // no trade (auction_id NULL on both the lot and its advance) and so cannot
  // be reached by the per-trade scoping below.
  //
  // Deliberately one function rather than a parallel copy: the account
  // resolution, the seller-master join and the bank layout are the parts that
  // matter and must not drift between the two files the office hands the bank.
  const godownMode = !!opts.godown;
  const scopeSql = godownMode
    ? `COALESCE(l.godown,0) = 1 AND l.auction_id IS NULL`
    : `la.auction_id = ? AND l.auction_id = ?`;
  const scopeParams = godownMode ? [] : [auctionId, auctionId];
  let rows = db.all(
    `SELECT ${sellerKeySql} AS seller_key, l.name, l.cr,
            l.trader_id AS lot_trader_id, TRIM(COALESCE(l.user_id,'')) AS user_id,
            l.lot_no, la.advance AS advance, la.bank_id AS adv_bank_id
       FROM lot_advances la JOIN lots l ON l.id = la.lot_id
      WHERE ${scopeSql}
        AND la.advance > 0
        AND (l.paid IS NULL OR l.paid = '')
        AND l.paid_at IS NULL
      ORDER BY l.name, CAST(l.lot_no AS INTEGER), l.lot_no`,
    scopeParams) || [];

  if (sellerKeyFilter) {
    rows = rows.filter(r => sellerKeyFilter.has(String(r.seller_key || '').trim().toUpperCase()));
  } else if (sellersFilter) {
    rows = rows.filter(r => sellersFilter.has(String(r.name || '').trim().toUpperCase()));
  }
  if (lotPicks) {
    rows = rows.filter(r => {
      const picks = lotPicks[String(r.seller_key || '').trim().toUpperCase()]
                 || lotPicks[String(r.name || '').trim().toUpperCase()];
      // A seller with no picks at all is not part of this export — the caller
      // named the lots, so anything unnamed is deliberately out.
      return picks ? picks.has(String(r.lot_no || '').trim()) : false;
    });
  }
  if (!rows.length) return [];

  // The master row carries the account details and the address the file
  // prints, and it is per SELLER — resolve it once per seller, not per lot.
  const bySeller = new Map();
  for (const r of rows) {
    const key = String(r.seller_key || '');
    let s = bySeller.get(key);
    if (!s) {
      s = { seller_key: key, name: r.name, cr: r.cr,
            lot_trader_id: r.lot_trader_id, user_id: r.user_id, lots: [] };
      bySeller.set(key, s);
    }
    // The first lot's trader_id stands in for the seller, matching how the
    // payable export takes MAX(l.trader_id) over the group.
    if (s.lot_trader_id == null && r.lot_trader_id != null) s.lot_trader_id = r.lot_trader_id;
    s.lots.push(r);
  }
  const sellers = [...bySeller.values()];
  attachSellerMaster(db, sellers);

  const dests = bankDestinations(db);
  const auction = db.get('SELECT * FROM auctions WHERE id = ?', [auctionId]);
  const roundAmounts = cfg.flag_round;

  let result = sellers.flatMap(p => {
    // Bucket this seller's advanced lots by the account they actually land in.
    const buckets = new Map();
    for (const r of p.lots) {
      const bank = dests.bankFor(p, r.adv_bank_id);
      const d = dests.resolveDest(p, bank);
      const key = `${String(d.ifsc).trim().toUpperCase()}|${String(d.acctnum).trim()}`;
      let b = buckets.get(key);
      if (!b) { b = { bank, dest: d, amount: 0, lots: [] }; buckets.set(key, b); }
      else if (b.bank == null && bank != null) { b.bank = bank; b.dest = dests.resolveDest(p, bank); }
      b.amount += Number(r.advance) || 0;
      b.lots.push(String(r.lot_no || ''));
    }
    return [...buckets.values()]
      .filter(b => b.amount > 0)
      .map(b => {
        const lotList = formatLotList(b.lots.join(','));
        return buildBankPaymentRow(p, b.amount, {
          // Always name the lots: an advance file is always about specific
          // lots, never a whole seller's trade.
          lotList, rowLots: lotList,
          dest: b.dest, auction, cfg, roundAmounts, kind: 'ADVANCE',
        });
      });
  });

  if (opts.orderByLot) {
    result = result
      .map((r, i) => ({ r, i, k: lotSortKey(r._lotList) }))
      .sort((a, b) =>
        (a.k[0] - b.k[0]) ||
        (a.k[1] < b.k[1] ? -1 : a.k[1] > b.k[1] ? 1 : 0) ||
        (a.i - b.i))
      .map(x => x.r);
  }
  result.forEach(r => { delete r._lotList; });
  return result;
}

/**
 * TDS return data (TDSRETU.PRG equivalent)
 */
function getTDSReturnData(db, fromDate, toDate, orderBy) {
  const order = orderBy === 'party' ? 'name' : 'date, invo';
  // PAN extraction. The gstin column holds either:
  //   "GSTIN.32AAHCE4551A1Z8" (21 chars, with prefix — most common)
  //   "32AAHCE4551A1Z8"       (15 chars, bare GSTIN)
  // Strip the optional "GSTIN." prefix first, then take chars 3-12 of
  // the bare GSTIN to get the 10-char PAN ("AAHCE4551A").
  return db.all(
    `SELECT invo as invoice, date, name,
      SUBSTR(
        CASE WHEN UPPER(SUBSTR(COALESCE(gstin,''), 1, 6)) = 'GSTIN.'
             THEN SUBSTR(gstin, 7)
             ELSE COALESCE(gstin,'') END,
        3, 10
      ) as pan,
      amount as assess_value, tds
    FROM purchases
    WHERE date BETWEEN ? AND ? AND tds > 0
    ORDER BY ${order}`,
    [fromDate, toDate]
  );
}

/**
 * Build Agriculturist Bill of Supply (GSTKBILP/GSTBILP equivalent)
 * For sellers WITHOUT GSTIN — agricultural produce from farmers.
 * No GST charged (exempt/reverse charge).
 * 
 * Returns: { seller, lineItems, summary } if successful
 *          { error, detail } object if no data (to help debug)
 */
// `opts.traderId` / `opts.userId` pick ONE seller when the name is shared —
// see the note on buildPurchaseInvoice. Without it two same-named planters
// were billed on a single Bill of Supply.
function buildAgriBill(db, auctionId, sellerName, cfg, opts) {
  const trimmedName = String(sellerName || '').trim();
  if (!trimmedName) return { error: 'Seller name is empty' };
  opts = opts || {};
  const traderId = (opts.traderId != null && String(opts.traderId).trim() !== '')
    ? Number(opts.traderId) : null;
  // 'import' is the bulk importer's placeholder for "no USER_ID in the file",
  // not a seller key — narrowing on it would match every imported lot.
  const rawUid = String(opts.userId || '').trim();
  const userId = rawUid.toUpperCase() === 'IMPORT' ? '' : rawUid;
  let sellerSql = '', sellerArgs = [];
  if (Number.isFinite(traderId)) { sellerSql = ' AND trader_id = ?'; sellerArgs = [traderId]; }
  else if (userId) { sellerSql = " AND TRIM(COALESCE(user_id,'')) = ?"; sellerArgs = [userId]; }

  // ── Lot-wise mode (flag_lotwise_bills) ─────────────────────────────
  // opts.lotId / opts.lotNo narrow the bill to a SINGLE lot. Neither supplied
  // → unchanged seller-wise behaviour, so existing callers are unaffected.
  // See buildPurchaseInvoice for why lotId is preferred and lotNo is the
  // re-import fallback.
  const lotId = (opts.lotId != null && String(opts.lotId).trim() !== '')
    ? Number(opts.lotId) : null;
  const lotNo = String(opts.lotNo == null ? '' : opts.lotNo).trim();
  let lotSql = '', lotArgs = [];
  if (Number.isFinite(lotId) && lotId > 0) { lotSql = ' AND id = ?'; lotArgs = [lotId]; }
  else if (lotNo) { lotSql = ' AND TRIM(lot_no) = ?'; lotArgs = [lotNo]; }
  const isLotWise = !!lotSql;

  // First check: any lots at all for this seller (case-insensitive)?
  let allLots = db.all(
    `SELECT * FROM lots WHERE auction_id = ? AND UPPER(TRIM(name)) = UPPER(?)${sellerSql}${lotSql} ORDER BY lot_no`,
    [auctionId, trimmedName, ...sellerArgs, ...lotArgs]
  );

  // Re-import recovery — a stale lot_id falls back to the lot NUMBER, which
  // survives a delete-and-reimport of the trade. Without this a lot-wise
  // bill's PDF would drop to the stored snapshot and lose live pricing.
  if (!allLots.length && Number.isFinite(lotId) && lotNo) {
    allLots = db.all(
      `SELECT * FROM lots WHERE auction_id = ? AND UPPER(TRIM(name)) = UPPER(?)${sellerSql} AND TRIM(lot_no) = ? ORDER BY lot_no`,
      [auctionId, trimmedName, ...sellerArgs, lotNo]
    );
  }

  if (!allLots.length) {
    return { error: isLotWise
      ? `Lot ${lotNo || lotId} not found for seller "${trimmedName}" in this auction.`
      : `No lots found for seller "${trimmedName}" in this auction. Check the exact spelling.` };
  }

  // Registered-dealer lots aren't eligible for a Bill of Supply; planter lots
  // are. Previous rule: dealer purely on a valid GSTIN in `cr` (SBL ignored),
  // so any GSTIN-bearing seller is a dealer regardless of SBL.
  const withGstin = allLots.filter(l => hasValidGstin(l.cr));
  const withoutGstin = allLots.filter(l => !hasValidGstin(l.cr));

  if (withGstin.length && !withoutGstin.length) {
    return { error: `Seller "${trimmedName}" is a registered dealer (GSTIN ${withGstin[0].cr}). Use Generate Purchase Invoice instead — Bills of Supply are only for non-GSTIN planters.` };
  }

  // Filter to agri-eligible lots with amount > 0 (reserved lots are held, not
  // booked, so they never appear on a bill).
  const lots = withoutGstin.filter(l => (l.amount || 0) > 0 && !Number(l.reserved));

  if (!lots.length) {
    if (withoutGstin.length) {
      return { error: `Seller "${trimmedName}" has ${withoutGstin.length} lot(s) but none have amount > 0. Set prices on the lots first (or click Calculate All).` };
    }
    return { error: `No eligible lots for "${trimmedName}"` };
  }

  // Bills of Supply: TOTAL QTY column = sold qty + sample-refund qty
  // (the kgs retained by the company as sample bags). sb_refund is the
  // config-driven kg-per-lot value used by every other report. Stamped
  // on each line so the PDF can render "Qty" and "Total Qty" distinctly.
  const sbRefundKg = Number(cfg.sb_refund) || 0;
  let totalQty = 0, totalPuramt = 0, totalRefundQty = 0;
  const lineItems = [];

  for (const lot of lots) {
    const baseQty   = (lot.pqty || lot.qty) || 0;
    const lineTotal = baseQty + sbRefundKg;
    // Line amount = Total Qty × price (qty + sample-bag refund kg).
    // Previously this was qty-only via lot.puramt — the sample-bag
    // refund kgs went uncharged on the Bill of Supply.
    const lineAmount = Math.round(lineTotal * (Number(lot.price) || 0) * 100) / 100;
    totalQty       += lineTotal;
    totalRefundQty += sbRefundKg;
    totalPuramt    += lineAmount;
    lineItems.push({
      lot: lot.lot_no, qty: lot.qty, pqty: lot.pqty,
      refundQty: sbRefundKg,
      totalQty: lineTotal,
      price: lot.price, prate: lot.prate,
      amount: lineAmount, puramt: lineAmount,
      com: lot.com, sertax: lot.sertax
    });
  }

  const firstLot = lots[0];
  const roundDiff = cfg.flag_round ? Math.round(totalPuramt) - totalPuramt : 0;
  const netAmount = Math.round(totalPuramt);

  return {
    seller: {
      name: firstLot.name,
      address: firstLot.padd,
      place: firstLot.ppla,
      pin: firstLot.ppin,
      state: firstLot.pstate,
      st_code: firstLot.pst_code,
      cr: firstLot.cr,
      pan: firstLot.pan,
      aadhar: firstLot.aadhar,
      tel: firstLot.tel,
      // See the note in buildPurchaseInvoice — stamped onto bills.trader_id.
      trader_id: firstLot.trader_id != null ? firstLot.trader_id : null,
    },
    // Lot-wise identity, echoed back so the caller can stamp bills.lot_no /
    // lot_id. Both blank on a seller-wise build — which is what marks the
    // stored row seller-wise.
    lotWise: isLotWise,
    lotNo: isLotWise ? String(firstLot.lot_no || '') : '',
    lotId: isLotWise ? (firstLot.id != null ? firstLot.id : null) : null,
    lineItems,
    summary: {
      totalQty, totalRefundQty, totalPuramt,
      roundDiff, netAmount,
      cgst: 0, sgst: 0, igst: 0,
      tax: 0
    }
  };
}

/**
 * List agri-eligible sellers for an auction
 * (sellers without GSTIN who have lots with amount > 0)
 */
function listAgriSellers(db, auctionId) {
  // An "agri seller" is a planter — i.e. a seller WITHOUT a valid GSTIN in
  // `cr` (previous rule; SBL/aadhar not considered). CR-coded and blank-cr
  // sellers qualify; any GSTIN-bearing seller does not.
  // Grouped by the seller's identity, not just the name: two planters can
  // share a name, and grouping on the name alone put both on ONE Bill of
  // Supply. trader_id is the real key; user_id covers lots imported before
  // the FK existed; the name is the last resort so legacy rows still group
  // exactly as before. The id/user id travel back so the caller can bill the
  // right one.
  return db.all(
    `SELECT name, MAX(trader_id) AS trader_id,
            CASE WHEN UPPER(TRIM(COALESCE(MAX(user_id),''))) IN ('','IMPORT')
                 THEN '' ELSE TRIM(MAX(user_id)) END AS user_id,
            COUNT(*) as lot_count, SUM(qty) as total_qty, SUM(amount) as total_amount
     FROM lots
     WHERE auction_id = ?
       AND NOT ${hasValidGstinSql('cr')}
       AND amount > 0
     GROUP BY COALESCE(trader_id, -1), UPPER(TRIM(name))
     -- Case-insensitive alphabetical. A plain ORDER BY name uses SQLite's
     -- binary collation, which files every lowercase name after every
     -- uppercase one ("Anil" landing below "ZZZ"). This order is also the
     -- numbering scheme for Bills of Supply: /api/bills/generate-all walks
     -- this list and hands out bill numbers as it goes.
     ORDER BY UPPER(TRIM(name))`,
    [auctionId]
  );
}

// Convert YYYY-MM-DD (SQLite date) → dd/mm/yyyy for display in
// journal exports. Falls through unchanged if the input doesn't match.
function _ddmmyyyy(d) {
  if (!d) return '';
  const s = String(d);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return s;
}

// ── PROFORMA MODE for the Sales Journal (flag_proforma_invoice) ──────────
//
// OFF (the default) — the journal is the ORIGINAL tax-invoice register it has
// always been: raised originals only, bare "I 2009" numbers, drafts excluded.
//
// ON — the journal follows the document the BUYER holds, matching Collection,
// the Buyer Statement and the Merchants XML:
//   • the invoice-number cell quotes the PROFORMA number ("PI/L-8"), falling
//     back to the bare original for invoices billed with no draft behind them;
//   • PENDING drafts (nothing raised from them yet) are listed as rows of their
//     own. Once a draft is raised, the original it became is already in the row
//     set, so counting both would double the buyer.
//
// NOTE the consequence of that second rule: unbilled drafts carry their value —
// and their GST — into the register, so the journal and its ledger summary no
// longer foot to the GST returns for the trade. That is intentional here (a
// register of what the buyers hold), and it is exactly why the SALES VOUCHERS
// Tally export does NOT do this — posting a draft there would create output-tax
// entries for a tax invoice that was never issued. Keep the two apart.
//
// `_proformaMode` resolves the flag + prefix once. Callers may pass a cfg they
// already loaded; otherwise it reads settings itself.
function _proformaMode(db, cfg) {
  const c = cfg || getSettingsFlat(db);
  const on = String((c && c.flag_proforma_invoice) || '').toLowerCase() === 'true'
    || (c && c.flag_proforma_invoice) === true;
  return { on, prefix: String((c && c.proforma_invoice_prefix) || '').trim() };
}

// Row filter shared by the journal and its ledger summary, so the summary
// always totals exactly the rows the journal printed.
//
// When the proforma flow is ON, the journal looks at PROFORMA invoices ONLY —
// never originals. A raised proforma keeps its row (is_proforma=1), so this is
// the complete picture of what was sold, and it never mixes the two streams.
// Mixing them was the source of the duplicate lines: a draft billed directly
// (rather than via "Raise Original") left both a pending draft AND its original
// in the journal, both printing under the same "PI/L-nn" number. Reading only
// is_proforma=1 removes that class of duplicate outright.
//
// When the flow is OFF (default) there are no proforma rows, so the journal
// reads the originals (is_proforma=0), exactly as before.
function _journalProformaSql(on) {
  return on
    ? `COALESCE(is_proforma,0) = 1`
    : `COALESCE(is_proforma,0) = 0`;
}

// ── Register order ───────────────────────────────────────────────────────
// The journal is ordered by the invoice number it PRINTS: sale letter first,
// then the number NUMERICALLY —
//     PI/I-1, PI/I-2, PI/I-20, PI/L-1, PI/L-10
// Two things were wrong with ordering on the stored `invo` text in SQL:
//   • TEXT collation puts "10" ahead of "2", so PI/I-10 printed above PI/I-2;
//   • in proforma mode the printed cell is the DRAFT's number, which is
//     numbered independently of the original behind it — so the register was
//     sorted on a number it never shows.
// The draft also carries its OWN sale letter (a lot can be drafted Local and
// billed Inter-state), which is why the letter is read off the printed cell
// rather than off `row.sale`.
//
// Splits print as "PI/L-8, PI/L-9" — the first number positions the row.
// A cell with no number at all sorts last rather than jumping to the top.
function _invoCellSortKey(cell) {
  const first = String(cell == null ? '' : cell).split(',')[0].trim();
  const digits = (first.match(/(\d+)\s*$/) || [])[1];
  const letter = (first.match(/([A-Za-z])\s*[-\s]\s*\d+\s*$/) || [])[1] || '';
  return {
    letter: letter.toUpperCase(),
    num: digits ? parseInt(digits, 10) : Number.MAX_SAFE_INTEGER,
    raw: first.toUpperCase(),
  };
}
// Stable: rows whose keys tie keep the SQL order (date, sale, invo).
function _byInvoCell(cellOf) {
  return (a, b) => {
    const ka = _invoCellSortKey(cellOf(a)), kb = _invoCellSortKey(cellOf(b));
    if (ka.letter !== kb.letter) return ka.letter < kb.letter ? -1 : 1;
    if (ka.num !== kb.num) return ka.num - kb.num;
    return ka.raw.localeCompare(kb.raw);
  };
}

/**
 * Sales Journal (JOUR.PRG)
 * Trade-wise sales invoice register. Filters invoices by auction id
 * (resolved via auctions.ano so old invoices with a NULL auction_id
 * still match by ano). Dates rendered dd/mm/yyyy.
 *
 * With flag_proforma_invoice on, the register lists PROFORMA invoices only —
 * `invo` prints the draft number under the proforma prefix ("PI/L-8"), and
 * originals are not included at all (see _journalProformaSql).
 *
 * Rows come out in printed-invoice-number order — see _invoCellSortKey().
 */
function getSalesJournal(db, auctionId, saleType, cfg) {
  const auction = db.get('SELECT id, ano FROM auctions WHERE id = ?', [auctionId]);
  if (!auction) return [];
  const pf = _proformaMode(db, cfg);
  let query = `SELECT date, sale, invo, buyer, buyer1, gstin, place,
      bag, qty, amount as cardamom, gunny, pava_hc as transport, ins as insurance,
      cgst, sgst, igst, tcs, rund, tot as total,
      COALESCE(is_proforma,0) AS is_proforma
    FROM invoices WHERE (auction_id = ? OR ano = ?) AND ${_journalProformaSql(pf.on)}`;
  const params = [auction.id, auction.ano];
  if (saleType) { query += ' AND sale = ?'; params.push(saleType); }
  query += ' ORDER BY date, sale, invo';
  const rows = db.all(query, params);
  if (!pf.on) {
    // Untouched legacy shape — no is_proforma column leaks into the response.
    // The number prints in its own cell with the sale letter beside it, so the
    // sort key is built from the two together.
    return rows
      .map(({ is_proforma, ...r }) => ({ ...r, date: _ddmmyyyy(r.date) }))
      .sort(_byInvoCell(r => `${r.sale || ''} ${r.invo || ''}`));
  }
  const idx = require('./proforma-refs').buildProformaIndex(db, auction.id);
  return rows
    .map(r => {
      const { is_proforma, ...rest } = r;
      return {
        ...rest,
        date: _ddmmyyyy(r.date),
        // The printed cell. `invo_raw` keeps the stored number for anything that
        // still needs to key off it (drill-through, reconciliation).
        invo: idx.labelFor(r, pf.prefix),
        invo_raw: r.invo,
        is_proforma: Number(is_proforma) ? 1 : 0,
      };
    })
    // Ordered on the proforma cell the register prints, not on invo_raw.
    .sort(_byInvoCell(r => r.invo));
}

/**
 * Sales Journal ledger summary — the sale-type-wise breakdown printed under
 * the journal (as in the reference COLLECTION report): Cardamom & Gunny sales
 * split by Export / Inter-State / Local, then IGST/CGST/SGST, Transport,
 * Insurance, the sample-sale ⇄ trader-discount pair, TCS/TDS, and the state
 * grand total. Ledger labels carry the business-state prefix (KL / TN).
 *
 * NOTE: "Sales Through Sample" and "Discount to Traders" are a matched pair
 * derived from the auction's sample refund (Σ lots.refund) since the invoices
 * table stores no discount column — adjust the source here if your books use a
 * different figure. They net to zero so they never move the grand total.
 */
function getSalesJournalSummary(db, auctionId, saleType, cfg) {
  const auction = db.get('SELECT id, ano FROM auctions WHERE id = ?', [auctionId]);
  if (!auction) return null;
  // Same row filter as getSalesJournal — with flag_proforma_invoice on, the
  // pending drafts printed above are totalled here too, so the ledger summary
  // foots to the register it sits under.
  let q = `SELECT sale, bag, qty, amount AS cardamom, gunny, pava_hc AS transport,
             ins AS insurance, cgst, sgst, igst, tcs, tot AS total
           FROM invoices WHERE (auction_id = ? OR ano = ?)
             AND ${_journalProformaSql(_proformaMode(db, cfg).on)}`;
  const params = [auction.id, auction.ano];
  if (saleType) { q += ' AND sale = ?'; params.push(saleType); }
  const rows = db.all(q, params);

  // Per sale type: q = cardamom kilos, v = cardamom value, g = gunny value,
  // gq = gunny QUANTITY. Gunny is billed per bag (Tally unit "Nos."), so the
  // gunny lines' quantity is the bag count — the cardamom kilos would be
  // meaningless there. Was previously left blank on the gunny rows.
  const bt = { E: { q: 0, v: 0, g: 0, gq: 0 }, I: { q: 0, v: 0, g: 0, gq: 0 }, L: { q: 0, v: 0, g: 0, gq: 0 } };
  let igst = 0, cgst = 0, sgst = 0, transport = 0, insurance = 0, tcs = 0, total = 0;
  for (const r of rows) {
    const t = String(r.sale || 'L').toUpperCase();
    const b = bt[t] || (bt[t] = { q: 0, v: 0, g: 0, gq: 0 });
    b.q += Number(r.qty) || 0;
    b.v += Number(r.cardamom) || 0;
    b.g += Number(r.gunny) || 0;
    b.gq += Number(r.bag) || 0;
    igst += Number(r.igst) || 0; cgst += Number(r.cgst) || 0; sgst += Number(r.sgst) || 0;
    transport += Number(r.transport) || 0; insurance += Number(r.insurance) || 0;
    tcs += Number(r.tcs) || 0; total += Number(r.total) || 0;
  }
  const refRow = db.get('SELECT COALESCE(SUM(refund),0) AS refund FROM lots WHERE auction_id = ?', [auction.id]);
  const sampleVal = Number(refRow && refRow.refund) || 0;

  const isKL = String((cfg && cfg.business_state) || '').toUpperCase() === 'KERALA';
  const P = isKL ? 'KL' : 'TN';
  const stateLabel = isKL ? 'KERALA' : 'TAMIL NADU';
  const n = (x) => Math.round((Number(x) || 0) * 100) / 100;

  const lines = [
    { label: `${P}-Export Cardamom Sales`,   qty: n(bt.E.q), value: n(bt.E.v) },
    { label: `${P}-Inter-State Card Sales`,  qty: n(bt.I.q), value: n(bt.I.v) },
    { label: `${P}-Local Cardamom Sales`,    qty: n(bt.L.q), value: n(bt.L.v) },
    { label: `${P}-Sales Through Sample`,    qty: '',        value: n(sampleVal) },
    // Gunny quantity = bags (only shown when that sale type actually billed
    // gunny, so a zero-gunny trade doesn't sprout a stray bag count).
    { label: `${P}-Export Gunny Sales`,      qty: bt.E.g ? n(bt.E.gq) : '', value: n(bt.E.g) },
    { label: `${P}-Inter-State Gunny Sales`, qty: bt.I.g ? n(bt.I.gq) : '', value: n(bt.I.g) },
    { label: `${P}-Local Gunny Sales`,       qty: bt.L.g ? n(bt.L.gq) : '', value: n(bt.L.g) },
    { label: `${P}-IGST`,                    qty: '',        value: n(igst) },
    { label: `${P}-CGST`,                    qty: '',        value: n(cgst) },
    { label: `${P}-SGST`,                    qty: '',        value: n(sgst) },
    { label: `${P}-Transporting Charge`,     qty: '',        value: n(transport) },
    { label: `${P}-Insurance`,               qty: '',        value: n(insurance) },
    { label: `Discount to Traders`,          qty: '',        value: n(-sampleVal) },
    { label: `${P}-TCS`,                     qty: '',        value: n(tcs) },
    { label: `${P}-TDS`,                     qty: '',        value: 0 },
  ];
  return { prefix: P, stateLabel, lines, stateTotal: n(total) };
}

/**
 * Purchase Journal (PUJOUR.PRG / PPUJOUR.PRG)
 * Trade-wise purchase invoice register. Dates rendered dd/mm/yyyy.
 * type: 'dealer' (registered) or 'agri' (agriculturist bills)
 */
function getPurchaseJournal(db, auctionId, type) {
  const auction = db.get('SELECT id, ano FROM auctions WHERE id = ?', [auctionId]);
  if (!auction) return [];
  if (type === 'agri') {
    // bills table only has `ano`, not auction_id, so match by ano alone.
    const rows = db.all(
      `SELECT date, bil as bill_no, name, add_line as address, pla as place, pstate as state,
        crr as cr, pan, qty, cost, igst, net
      FROM bills WHERE ano = ? ORDER BY date, bil`,
      [auction.ano]
    );
    return rows.map(r => ({ ...r, date: _ddmmyyyy(r.date) }));
  }
  // Dealer purchases — match either by auction_id (newer rows) or ano (legacy).
  const rows = db.all(
    `SELECT date, invo as invoice_no, name, add_line as address, place, state,
      gstin, qty, amount, cgst, sgst, igst, rund, total, tds
    FROM purchases WHERE (auction_id = ? OR ano = ?) ORDER BY date, invo`,
    [auction.id, auction.ano]
  );
  return rows.map(r => ({ ...r, date: _ddmmyyyy(r.date) }));
}

/**
 * Debit Note calculation
 *
 * IMPORTANT: Debit notes are issued AGAINST PURCHASES — they record a
 * discount/adjustment we've negotiated with a registered dealer (the
 * supplier). The instrument is buyer-side: the buyer (us) issues it to
 * the seller. So the source row is always a `purchases` record, NOT a
 * sales invoice. An earlier version queried the `invoices` table by
 * mistake, allowing DNs to be created against sales transactions —
 * that's wrong and is fixed here.
 *
 * Lookup is by purchase invoice number (`purchases.invo`). When a
 * `saleType` arg is passed it's ignored — purchases don't carry sale
 * type the way sales invoices do — but we accept it positionally so
 * legacy callers (e.g. older /api/debit-notes/generate) don't break.
 */
/**
 * Debit-note grand total, honouring "Round Invoice Amounts" (`flag_round`).
 *
 * `amount + GST` to the paise is the taxable truth; whether the DOCUMENT is
 * ISSUED in whole rupees is a company setting. That distinction matters here
 * because every DN renderer derives its "Round Off" row as
 * `total − (amount + cgst + sgst + igst)` — so a total stored to the paise
 * pins Round Off at 0.00 for ever and leaves paise on the Grand Total, which
 * is exactly the bug this exists to prevent. Both DN tables store the ISSUED
 * total, so the register, the CSV and the printed note always agree.
 *
 * Returns { preRound, total, roundOff }; roundOff is what the document shows.
 */
function debitNoteTotal(amount, cgst, sgst, igst, cfg) {
  const preRound = Math.round(
    (Number(amount || 0) + Number(cgst || 0) + Number(sgst || 0) + Number(igst || 0)) * 100) / 100;
  // getSettingsFlat hands booleans back as real booleans, but callers that
  // read the raw settings row get the string "true" — accept both.
  const v = cfg ? cfg.flag_round : false;
  const round = v === true || v === 1 || v === 'true' || v === '1';
  const total = round ? Math.round(preRound) : preRound;
  return { preRound, total, roundOff: Math.round((total - preRound) * 100) / 100 };
}

/**
 * Planter debit-note grand total — ALWAYS rounded to the NEAREST whole rupee.
 *
 * Rounded UP (ceil) from 2026-10-01 until 2026-12-14; switched to nearest so
 * every debit note — dealer and planter, printed, stored, Tally XML and
 * e-invoice — follows one rule. It still does not consult `flag_round`: the
 * planter note is always issued in whole rupees.
 *
 * Same contract as debitNoteTotal(): the ISSUED total is what gets stored,
 * because every DN renderer derives its "Round Off" row as
 * `total − (amount + cgst + sgst + igst)`.
 *
 * Returns { preRound, total, roundOff } — roundOff is in [-0.50, +0.50).
 */
function planterDebitNoteTotal(amount, cgst, sgst, igst) {
  const preRound = Math.round(
    (Number(amount || 0) + Number(cgst || 0) + Number(sgst || 0) + Number(igst || 0)) * 100) / 100;
  // Round the PAISE-ROUNDED sum, not the raw float, so binary drift can't
  // tip a value across the .50 boundary.
  const total = Math.round(preRound);
  return { preRound, total, roundOff: Math.round((total - preRound) * 100) / 100 };
}

function buildDebitNote(db, invoiceNo, saleType, discount, cfg) {
  // Resolve by purchno (`purchases.invo`). Most-recent wins if duplicates
  // exist (legacy / re-used numbers across years) — matches /generate-bulk.
  const inv = db.get(
    `SELECT * FROM purchases
      WHERE invo = ?
      ORDER BY date DESC, id DESC
      LIMIT 1`,
    [String(invoiceNo)]
  );
  if (!inv) return null;

  // GST rate for the discount itself. The DN is a service charge
  // (discount-as-credit-note), which uses the discount_gst setting
  // (typically 18%) — NOT the goods rate (gst_goods, 5% for cardamom).
  // Earlier code used gst_goods, producing wrong tax on every DN.
  const gstRate = Number(cfg.discount_gst) || Number(cfg.gst_service) || 18;

  // Sale-type-driven GST split. For DNs (which credit the DEALER), the
  // inter/intra classification depends on the dealer's GSTIN state vs
  // the company's GSTIN state — NOT on the buyer-facing lots.sale tag.
  //   1. Caller-supplied saleType wins ('L'/'I'/'E').
  //   2. Dealer GSTIN vs company GSTIN — authoritative.
  //   3. Source purchase's own GST split (igst > 0 ⇒ inter).
  //   4. Last resort: dominant lots.sale tag.
  function _stateCodeFromCr(s) {
    let c = String(s || '').trim().toUpperCase();
    if (c.startsWith('GSTIN.')) c = c.slice(6);
    else if (c.startsWith('GSTIN')) c = c.slice(5);
    return /^\d{2}/.test(c) ? c.slice(0, 2) : '';
  }
  let resolvedSale = String(saleType || '').trim().toUpperCase();
  if (resolvedSale !== 'L' && resolvedSale !== 'I' && resolvedSale !== 'E') {
    // Compare dealer GSTIN vs company GSTIN. Pull company state from
    // the actual configured GSTIN — tally_state_code defaults to '33'
    // even on Kerala installs so it isn't safe by itself.
    const bizState = String(cfg.business_state || '').toUpperCase();
    const companyGstinCandidates = bizState === 'KERALA'
      ? [cfg.kl_gstin, cfg.tn_gstin, cfg.gstin]
      : [cfg.tn_gstin, cfg.kl_gstin, cfg.gstin];
    let companyStateCode = '';
    for (const g of companyGstinCandidates) {
      const code = _stateCodeFromCr(g);
      if (code) { companyStateCode = code; break; }
    }
    if (!companyStateCode) {
      companyStateCode = String(cfg.tally_state_code
        || (bizState === 'KERALA' ? '32' : '33'));
    }
    const dealerStateCode = _stateCodeFromCr(inv.cr || inv.gstin);
    if (dealerStateCode) {
      resolvedSale = (dealerStateCode === companyStateCode) ? 'L' : 'I';
    }
  }
  // Backup: source purchase's own GST split.
  if (resolvedSale !== 'L' && resolvedSale !== 'I' && resolvedSale !== 'E') {
    if ((Number(inv.igst) || 0) > 0) resolvedSale = 'I';
    else if ((Number(inv.cgst) || 0) > 0 || (Number(inv.sgst) || 0) > 0) resolvedSale = 'L';
  }
  // Last resort — lots.sale dominant tag.
  if (resolvedSale !== 'L' && resolvedSale !== 'I' && resolvedSale !== 'E') {
    try {
      const r = db.get(
        `SELECT UPPER(TRIM(COALESCE(sale,''))) AS s, COUNT(*) AS n
           FROM lots
          WHERE auction_id = (SELECT id FROM auctions WHERE ano = ? LIMIT 1)
            AND name = ? AND amount > 0
          GROUP BY s
          ORDER BY n DESC, s
          LIMIT 1`,
        [String(inv.ano || ''), inv.name || '']
      );
      resolvedSale = (r && r.s) ? String(r.s).toUpperCase() : '';
    } catch (_) { /* fall through */ }
  }
  const isInter = (resolvedSale === 'I' || resolvedSale === 'E');

  const amount = Math.round(discount * 100) / 100;
  let cgst = 0, sgst = 0, igst = 0;

  // flag_disc_gst removed — discount is always treated as pre-tax;
  // GST is added on top.
  if (isInter) igst = Math.round(amount * gstRate / 100 * 100) / 100;
  else {
    cgst = Math.round(amount * (gstRate / 2) / 100 * 100) / 100;
    sgst = Math.round(amount * (gstRate / 2) / 100 * 100) / 100;
  }

  const { total } = debitNoteTotal(amount, cgst, sgst, igst, cfg);

  // Return shape mirrors the original (callers read `invoice.ano`,
  // `invoice.buyer`, etc.). Re-aliases so a purchase row works as the
  // `invoice` field without callers needing to change.
  // Map purchase fields → invoice-like fields:
  //   purchases.name  → buyer / buyer1 (party = the dealer we're crediting)
  //   purchases.state → state
  //   purchases.ano   → ano (trade number, used for DN date lookup)
  return {
    invoice: {
      ano:    inv.ano,
      state:  inv.state,
      buyer:  inv.name,
      buyer1: inv.name,
      invo:   inv.invo,
      // Carry intra/inter state of source so downstream code that reads
      // inv.igst > 0 still works.
      igst:   inv.igst,
      cgst:   inv.cgst,
      sgst:   inv.sgst,
    },
    amount, cgst, sgst, igst, total,
  };
}

/**
 * Purchase Register (lot-wise)
 * One row PER LOT — the seller-side purchase detail. Unlike the Purchase
 * Journal (one row per dealer invoice / agri bill), this is the raw lot
 * ledger: STATE, TNO, DATE, LOT, BRANCH, NAME, PLACE, GSTIN, BAG, QTY,
 * PRICE, AMOUNT, PQTY, PRATE, PURAMT, DISCOUNT, GST5, PAYABLE.
 *
 * DISCOUNT = refund, GST5 = stored GST-on-discount (`advance`), PAYABLE =
 * balance (GST already netted). In auction mode `advance` is the discount,
 * so GST5 → 0.
 *
 * Withdrawn lots (code = 'WD') ARE included even though withdrawal zeroes
 * their price/amount, so the register accounts for every lot in the auction —
 * they appear with their real BAG/QTY but zero money columns (the only
 * zero-AMOUNT rows here, since unsold lots with no code stay excluded).
 *
 * Scope: a specific auction (opts.auctionId) OR a date range across auctions
 * (opts.from/opts.to over the auction date). Auction wins when both given.
 */
function getPurchaseRegister(db, opts = {}) {
  const mode = String(opts.mode || 'e-Auction').toLowerCase();
  const discountCol = (mode === 'auction') ? 'advance' : 'refund';
  const gstCol = (mode === 'auction') ? '0' : 'advance';
  let q = `SELECT l.state AS state, a.ano AS tno, a.date AS date, l.lot_no AS lot,
      l.branch AS branch, l.name AS name, l.ppla AS place, l.cr AS gstin,
      l.bags AS bag, l.qty AS qty, l.price AS price, l.amount AS amount,
      l.pqty AS pqty, l.prate AS prate, l.puramt AS puramt,
      l.${discountCol} AS discount, l.${gstCol} AS gst5, l.balance AS payable,
      l.refund AS refund, l.com AS commission, l.cgst AS cgst, l.sgst AS sgst,
      l.igst AS igst, l.bilamt AS billamount
    FROM lots l JOIN auctions a ON a.id = l.auction_id
    WHERE (l.amount > 0 OR UPPER(TRIM(COALESCE(l.code,''))) = 'WD')`;
  const params = [];
  if (opts.auctionId) { q += ' AND l.auction_id = ?'; params.push(opts.auctionId); }
  else if (opts.from && opts.to) { q += ' AND a.date BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
  q += ' ORDER BY l.state, a.ano, CAST(l.lot_no AS INTEGER), l.lot_no';
  const rows = db.all(q, params);
  return rows.map(r => ({ ...r, date: _ddmmyyyy(r.date) }));
}

/**
 * Delivery Challan Register
 * ───────────────────────────────────────────────────────────────
 * The challan book, as a report: one row per challan ISSUED, newest serial
 * last, so it reads like the paper book it reconciles against.
 *
 * Read from `delivery_chalans`, which is written when a challan prints
 * (POST /api/delivery-chalan/record). A challan is a snapshot of a despatch —
 * the vehicle, the receiver and the lots as they were at the gate — so the
 * row is reported as stored and nothing is re-derived from the lots, which
 * may since have been re-priced, re-allocated or deleted.
 *
 * Scope: a specific trade (opts.auctionId) OR a date range over the CHALLAN's
 * own date (opts.from/opts.to), auction winning when both are given — the
 * same rule every other register here follows. The date is stored as the
 * operator entered it at print time; rows whose date does not parse are kept
 * and sort last rather than being dropped, because a challan that went out is
 * part of the book whatever its date cell says.
 */
function getDeliveryChalanRegister(db, opts = {}) {
  let q = `SELECT chalan_no, serial, auction_id, date, time, branch, veh, mode,
                  receiver, lot_count, bags, qty, value, lots, created_at,
                  (SELECT a.ano FROM auctions a WHERE a.id = delivery_chalans.auction_id) AS tno
             FROM delivery_chalans`;
  const where = [], params = [];
  if (opts.auctionId) { where.push('auction_id = ?'); params.push(Number(opts.auctionId)); }
  else if (opts.from && opts.to) { where.push('date BETWEEN ? AND ?'); params.push(opts.from, opts.to); }
  if (where.length) q += ` WHERE ${where.join(' AND ')}`;
  // Serial order, not date order: the book is numbered, and a gap in the
  // numbers is the thing an auditor looks for. Challans typed in by hand carry
  // no serial, so they fall to the end on their number instead.
  q += ` ORDER BY CASE WHEN serial IS NULL THEN 1 ELSE 0 END, serial, chalan_no`;
  let rows = [];
  try { rows = db.all(q, params) || []; } catch (_) { return []; }
  return rows.map(r => ({
    ...r,
    tno: r.tno == null ? '' : r.tno,
    date: _ddmmyyyy(r.date),
    bags: Number(r.bags) || 0,
    qty: Number(r.qty) || 0,
    value: Number(r.value) || 0,
    lot_count: Number(r.lot_count) || 0,
  }));
}

/**
 * Godown Register (stored stock)
 * ───────────────────────────────────────────────────────────────
 * The one reader that looks FOR godown rows (lots.godown = 1) instead of
 * excluding them. A godown entry is goods taken in for STORAGE, never put up
 * for sale, so it has no price, no buyer and no invoice — the register is a
 * stock sheet, not a money report: who brought what, how much of it, into
 * which depot, and when.
 *
 * One row per godown entry: TNO, DATE, LOT, BRANCH, SELLER, PLACE, PHONE,
 * GRADE, BAGS, NET WT, GROSS WT. Totals are bags + both weights.
 *
 * Scope mirrors the other two lot registers: a specific auction (auctionId)
 * OR a date range across auctions, plus an optional single seller — by
 * trader_id, never by name, because planter names repeat.
 *
 * `receivedAt` is the row's own created_at date, which for a godown entry is
 * the day the goods actually came in; a.date is the trade it was recorded
 * against and can be days earlier.
 */
function getGodownRegister(db, opts = {}) {
  // `bag`/`qty` on the row are the BALANCE — a godown lot row is decremented
  // as stock is released into auctions (see godown_movements in db.js). The
  // received figure is the balance plus everything that has left, so a sheet
  // that reads Received − Moved = Balance reconciles on every line.
  // NO trade columns and no JOIN to auctions. Stored stock is not tied to a
  // trade (a godown row carries auction_id NULL), so a JOIN would drop every
  // untied entry and a TNO column would print blank down the sheet.
  //
  // ADVANCE is the money already paid against the stock still in store — the
  // reason an operator reads this sheet next to the bank file. It comes from
  // lot_advances keyed on the godown row, the same store the lot-wise
  // Payments screen writes.
  let q = `SELECT l.created_at AS received,
      l.lot_no AS lot, l.branch AS branch, l.name AS name, l.ppla AS place,
      l.tel AS phone, l.grade AS grade, l.bags AS bag, l.qty AS qty,
      l.gross_wt AS gross_wt, l.trader_id AS trader_id,
      (SELECT COALESCE(SUM(m.bags),0) FROM godown_movements m WHERE m.src_lot_id = l.id) AS moved_bag,
      (SELECT COALESCE(SUM(m.qty), 0) FROM godown_movements m WHERE m.src_lot_id = l.id) AS moved_qty,
      (SELECT COALESCE(adv.advance,0) FROM lot_advances adv WHERE adv.lot_id = l.id) AS advance
    FROM lots l
    WHERE COALESCE(l.godown,0) = 1`;
  const params = [];
  // The date window is the entry's OWN received date. It used to be the
  // trade's date, which an untied entry does not have — and which was the
  // wrong date anyway: goods arrive on the day they arrive, not on the day of
  // whatever trade happened to be open. date() strips the time component so a
  // stamp of "2026-10-26 14:05:00" still falls inside a to-date of 2026-10-26.
  // opts.auctionId is deliberately IGNORED: stored stock carries no trade, so
  // scoping this sheet by one would return nothing (or, for a legacy row that
  // still carries a trade, an arbitrary subset). The window is always the
  // entry's own received date.
  if (opts.from && opts.to) { q += ' AND date(l.created_at) BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
  // Namesake planters: the identity wins when the picker committed one. An
  // EMPTY traderId is a real pick — the rows carrying no seller master.
  if (opts.traderId !== undefined && opts.traderId !== null) {
    if (String(opts.traderId) === '') q += ' AND l.trader_id IS NULL';
    else { q += ' AND l.trader_id = ?'; params.push(parseInt(opts.traderId, 10)); }
  } else if (opts.party) {
    q += ' AND UPPER(TRIM(COALESCE(l.name,\'\'))) = UPPER(TRIM(?))'; params.push(opts.party);
  }
  if (opts.branch) { q += ' AND UPPER(TRIM(COALESCE(l.branch,\'\'))) = UPPER(TRIM(?))'; params.push(opts.branch); }
  // Default is EVERY entry, so the sheet reconciles over the period. `openOnly`
  // narrows it to what is still physically in store.
  if (opts.openOnly) q += ' AND (COALESCE(l.qty,0) > 0 OR COALESCE(l.bags,0) > 0)';
  q += ' ORDER BY l.branch, l.lot_no';
  const rows = db.all(q, params);
  return rows.map(r => {
    const bag = Number(r.bag) || 0, qty = Number(r.qty) || 0;
    const movedBag = Number(r.moved_bag) || 0, movedQty = Number(r.moved_qty) || 0;
    return {
      ...r,
      bag, qty, moved_bag: movedBag, moved_qty: movedQty,
      advance: Math.round((Number(r.advance) || 0) * 100) / 100,
      recd_bag: bag + movedBag,
      recd_qty: Math.round((qty + movedQty) * 1000) / 1000,
      // No `date` — that was the TRADE's date, and stored stock has no trade.
      // RECEIVED (below) is the date that means something here.
      // created_at is a local datetime string ("2026-10-11 09:14:02") — the
      // register shows the date half only.
      received: _ddmmyyyy(String(r.received || '').split(' ')[0]),
    };
  });
}

/**
 * Sales Register (invoice-wise)
 * One row PER INVOICE: STATE, TNO, DATE, SALE, INVO, TRADERNAME, BIDDER,
 * BAG, QTY, AMOUNT, LORRY, GUNNY, IGST, CGST, SGST, INS, INVAMT.
 * LORRY = freight charge (pava_hc); INVAMT = invoice grand total (tot).
 *
 * Scope: a specific auction (matched by auction_id OR ano for legacy rows)
 * OR a date range across auctions. Optional saleType filter.
 */
function getSalesRegister(db, opts = {}) {
  let q = `SELECT i.state AS state, i.ano AS tno, i.date AS date, i.sale AS sale,
      i.invo AS invo, i.buyer1 AS tradername, i.buyer AS bidder,
      i.bag AS bag, i.qty AS qty, i.amount AS amount,
      i.pava_hc AS lorry, i.gunny AS gunny, i.igst AS igst, i.cgst AS cgst,
      i.sgst AS sgst, i.ins AS ins, i.tot AS invamt
    FROM invoices i`;
  const params = [];
  // Proformas never appear in the sales register — originals only.
  const where = ['COALESCE(i.is_proforma,0) = 0'];
  if (opts.auctionId) {
    const a = db.get('SELECT id, ano FROM auctions WHERE id = ?', [opts.auctionId]);
    if (a) { where.push('(i.auction_id = ? OR i.ano = ?)'); params.push(a.id, a.ano); }
    else { where.push('i.auction_id = ?'); params.push(opts.auctionId); }
  } else if (opts.from && opts.to) {
    where.push('i.date BETWEEN ? AND ?'); params.push(opts.from, opts.to);
  }
  if (opts.saleType) { where.push('i.sale = ?'); params.push(opts.saleType); }
  if (where.length) q += ' WHERE ' + where.join(' AND ');
  q += ' ORDER BY i.state, i.ano, i.date, i.sale, i.invo';
  const rows = db.all(q, params);
  return rows.map(r => ({ ...r, date: _ddmmyyyy(r.date) }));
}

/**
 * ALT CODE for a list of invoice-shaped rows, in place.
 *
 * `lots.dummy_code` is the free-text tag an operator puts on a lot in Price
 * Entry, and the same value the Checklist and Tharai List print under "ALT
 * CODE". It is NOT `buyers.code` (the buyer master's short alias) — the two
 * genuinely differ, because this one is set per trade: the buyer ERPL carries
 * ER, ERP and ERJ on three different invoices.
 *
 * It lives on the LOT, so it is resolved through the invoice's lots. The
 * linkage matches invoiceLotNos(): an ORIGINAL stamps `lots.invo`, while a
 * PROFORMA stamps `lots.proforma_invo` and deliberately leaves `lots.invo`
 * empty — so a draft keyed on `invo` finds nothing and shows blank. `pick`
 * tells this function which of the two a given row is.
 *
 * Batched per trade rather than per row (one query per auction, buyers
 * chunked), and NULL is excluded on BOTH sides: SQL never matches NULL with
 * `=`, but a JS Map keyed on String(invo) would collapse NULL to '' and let
 * an invoice inherit a code from an unrelated lot. See the asp_invo block in
 * server.js, which is where that rule was first paid for.
 *
 * An invoice's lots carry at most ONE distinct code in practice (checked: 130
 * invoices with exactly one, 54 with none, never more). Distinct values are
 * still joined rather than one picked arbitrarily, so if a trade ever does mix
 * them the row shows that instead of hiding it.
 *
 * @param pick (row) => { auctionId, buyer, invo, proforma } — proforma truthy
 *        selects lots.proforma_invo as the linking column.
 */
function hydrateAltCodes(db, rows, pick) {
  const key = (...parts) => parts.map((v) => String(v)).join('\u0000');
  const byKey = new Map();            // key(auction, buyer, col, invo) -> Set(code)
  const buyersByAuction = new Map();  // auction -> Set(buyer)
  const ref = new Map();              // row -> picked identity
  for (const r of rows) {
    const id = pick(r) || {};
    ref.set(r, id);
    // A row that could never match under SQL's NULL rules.
    if (id.auctionId == null || id.buyer == null || id.invo == null) continue;
    if (!buyersByAuction.has(id.auctionId)) buyersByAuction.set(id.auctionId, new Set());
    buyersByAuction.get(id.auctionId).add(id.buyer);
  }
  try {
    for (const [aid, buyerSet] of buyersByAuction) {
      const all = [...buyerSet];
      for (let i = 0; i < all.length; i += 400) {
        const buyers = all.slice(i, i + 400);
        const found = db.all(
          `SELECT buyer, invo, proforma_invo, TRIM(dummy_code) AS dummy_code FROM lots
            WHERE auction_id = ? AND buyer IN (${buyers.map(() => '?').join(',')})
              AND dummy_code IS NOT NULL AND TRIM(dummy_code) != ''`,
          [aid, ...buyers]
        );
        for (const f of found) {
          if (f.buyer == null) continue;   // cannot be matched by `buyer = ?`
          // One lot can back an original AND a draft, so index both columns.
          for (const [col, val] of [['invo', f.invo], ['proforma_invo', f.proforma_invo]]) {
            if (val == null) continue;     // NULL never matched under `= ?`
            const k = key(aid, f.buyer, col, val);
            if (!byKey.has(k)) byKey.set(k, new Set());
            byKey.get(k).add(f.dummy_code);
          }
        }
      }
    }
  } catch (e) {
    // dummy_code is added by migration; an older DB must not break the list.
    console.warn('[alt-code] hydration failed:', e.message);
  }
  for (const r of rows) {
    const id = ref.get(r) || {};
    if (id.auctionId == null || id.buyer == null || id.invo == null) { r.alt_code = ''; continue; }
    const col = id.proforma ? 'proforma_invo' : 'invo';
    const hit = byKey.get(key(id.auctionId, id.buyer, col, id.invo));
    r.alt_code = hit ? [...hit].filter(Boolean).join(', ') : '';
  }
  return rows;
}

/**
 * Pending Sales Invoice Register — proforma drafts still awaiting their
 * original, ACROSS ALL TRADES.
 *
 * The question it answers is "what have we quoted but not yet billed?", and
 * that is never a one-trade question: drafts accumulate across trades and the
 * oldest are the ones worth chasing. So this reads by DATE RANGE by default,
 * the way the per-party registers do, rather than per trade — though an
 * explicit trade still narrows it when someone wants just that one.
 *
 * PENDING is the same test the Sales Invoices list's "Pending" filter uses:
 * a proforma (is_proforma=1) with no original raised against it yet
 * (raised_invo blank). A draft that HAS been raised is finished business and
 * belongs in the ordinary Sales Register.
 *
 * AGE (days since the draft's date) is the column this exists for — it is
 * what turns a list into a worklist. Computed in SQL off the IST clock
 * (ist.js pins the process), so it matches the dates printed beside it.
 */
function getPendingSalesRegister(db, opts = {}) {
  let q = `SELECT i.state AS state, i.ano AS tno, i.date AS date, i.sale AS sale,
      i.invo AS invo, i.buyer1 AS tradername, i.buyer AS bidder,
      i.auction_id AS auction_id,
      i.bag AS bag, i.qty AS qty, i.amount AS amount,
      i.pava_hc AS lorry, i.gunny AS gunny, i.igst AS igst, i.cgst AS cgst,
      i.sgst AS sgst, i.ins AS ins, i.tot AS invamt,
      CAST(julianday('now','localtime') - julianday(i.date) AS INTEGER) AS age_days
    FROM invoices i`;
  const params = [];
  // The whole point: drafts with no original raised against them.
  const where = ['COALESCE(i.is_proforma,0) = 1', "TRIM(COALESCE(i.raised_invo,'')) = ''"];
  if (opts.auctionId) {
    const a = db.get('SELECT id, ano FROM auctions WHERE id = ?', [opts.auctionId]);
    if (a) { where.push('(i.auction_id = ? OR i.ano = ?)'); params.push(a.id, a.ano); }
    else { where.push('i.auction_id = ?'); params.push(opts.auctionId); }
  } else if (opts.from && opts.to) {
    where.push('i.date BETWEEN ? AND ?'); params.push(opts.from, opts.to);
  }
  if (opts.saleType) { where.push('i.sale = ?'); params.push(opts.saleType); }
  // Party = the BUYER. Matched on the buyer CODE when one is given, because
  // buyer trade names repeat and a name match would sweep in a namesake —
  // the same rule the other party filters follow. The name is the fallback
  // for a caller that only has one.
  if (opts.buyerCode) {
    where.push('UPPER(TRIM(COALESCE(i.buyer,\'\'))) = UPPER(TRIM(?))');
    params.push(opts.buyerCode);
  } else if (opts.party) {
    where.push('UPPER(TRIM(COALESCE(i.buyer1,\'\'))) = UPPER(TRIM(?))');
    params.push(opts.party);
  }
  q += ' WHERE ' + where.join(' AND ');
  // OLDEST FIRST — the opposite of the sales register's filing order, because
  // this is read as a chase list and the longest-outstanding draft is the one
  // that matters. Trade and number break ties so the order is stable.
  q += ' ORDER BY i.date ASC, i.ano, CAST(i.invo AS INTEGER), i.invo';
  const rows = db.all(q, params);
  // ALT CODE — the per-lot tag, the same column the Sales Invoices list shows.
  // It is how the office recognises a draft at a glance, so the chase list
  // needs it too. Every row here is a proforma by construction (is_proforma=1
  // is in the WHERE), hence the constant `proforma: true` linkage.
  hydrateAltCodes(db, rows, (r) => ({
    auctionId: r.auction_id, buyer: r.bidder, invo: r.invo, proforma: true,
  }));
  return rows.map(r => ({
    ...r,
    age_days: Math.max(0, Number(r.age_days) || 0),
    date: _ddmmyyyy(r.date),
  }));
}

// ═══════════════════════════════════════════════════════════════
// PER-PARTY "INDIVIDUAL" REGISTERS (cross-auction, date-range)
// ───────────────────────────────────────────────────────────────
// Three party-statement registers that span MULTIPLE auctions within a
// date range (unlike the lot/invoice registers above which are per-auction
// OR a flat date-range list). Each returns { kind, parties: [...] } where
// every party carries its own rows + summary totals so the export layer
// can render one section/page per party (with an optional single-party
// filter). Rows are returned pre-sorted by party so callers can group in
// one pass.
//   • Pooler   — the seller's own lots (lots table). Sold = amount>0.
//   • Seller   — purchase invoices raised TO the pooler (purchases table),
//                summarised per auction. INVO = count of invoices.
//   • Merchant — sales invoices raised to the buyer (invoices table), one
//                row per invoice. RECEIPT has no data source yet (no
//                receipts table) so it renders 0 / blank; closing balance
//                therefore equals the invoice total.
function _groupRegister(rows, summaryFn) {
  const parties = [];
  let cur = null;
  for (const r of rows) {
    const name = r.party || '';
    // Break on the seller's identity where the query supplies one: two
    // poolers can share a name, and grouping on the name alone merged their
    // lots — and their bill totals — into a single party (and a single
    // certificate). Registers whose query selects no trader_id behave exactly
    // as before, grouping on the name.
    const tid = (r.trader_id === undefined) ? null : r.trader_id;
    // Merchants have no seller FK on the invoice, so they supply their own
    // identity column (trade name + GSTIN). party_key is whatever the query
    // says identity is; it falls back to trader_id, which is what the pooler
    // and seller registers select.
    const key = (r.party_key === undefined) ? tid : r.party_key;
    if (!cur || cur.name !== name || cur.party_key !== key) {
      cur = { name, trader_id: tid, party_key: key, gstin: '', phone: '', rows: [] };
      parties.push(cur);
    }
    if (!cur.gstin && r.gstin) cur.gstin = String(r.gstin).trim();
    // Phone is a party attribute too — rows carry a denormalised copy (a
    // register whose query doesn't select one just leaves this blank).
    // First non-empty wins.
    if (!cur.phone && r.phone) cur.phone = String(r.phone).trim();
    // The party + gstin + phone live on the group, not on each row.
    const { party, gstin, phone, trader_id, party_key, ...rest } = r;
    cur.rows.push(rest);
  }
  for (const p of parties) p.summary = summaryFn(p.rows);
  return parties;
}
const _num = (v) => Number(v) || 0;
const _sum = (rows, k) => rows.reduce((s, r) => s + _num(r[k]), 0);

// Pooler Register — one row per lot the pooler put up, across all auctions
// in range. TNo | Date | Lot | Qty | Rate | Value | P_Qty | P_Rate | PurAmt.
// Withdrawn lots (code 'WD') ARE included so the register reconciles the
// full lot list; the summary breaks the totals into Sold vs Withdrawn.
function getPoolerRegister(db, opts = {}) {
  let q = `SELECT a.ano AS tno, a.date AS date, l.lot_no AS lot, l.name AS party,
      l.trader_id AS trader_id,
      l.cr AS gstin, l.tel AS phone, l.qty AS qty, l.price AS rate, l.amount AS value,
      l.refund AS refund, l.com AS commission,
      (COALESCE(l.cgst,0) + COALESCE(l.sgst,0) + COALESCE(l.igst,0)) AS gst,
      -- Bill amount = the lot's Payable (lots.balance), so the register's
      -- BILLAMOUNT matches the payable shown on the Lots screen.
      l.balance AS billamount,
      l.pqty AS pqty, l.prate AS prate, l.puramt AS puramt,
      UPPER(TRIM(COALESCE(l.code,''))) AS code
    FROM lots l JOIN auctions a ON a.id = l.auction_id
    WHERE 1=1`;
  const params = [];
  if (opts.from && opts.to) { q += ' AND a.date BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
  if (opts.party) { q += ' AND UPPER(TRIM(l.name)) = UPPER(?)'; params.push(String(opts.party).trim()); }
  // Narrow to ONE pooler when the caller knows which — the name alone can
  // match two masters (the Certificate must not certify a namesake's lots,
  // and the register must not list both people's lots under one heading).
  const _tid = Number(opts.traderId);
  if (Number.isFinite(_tid) && _tid > 0) { q += ' AND l.trader_id = ?'; params.push(_tid); }
  // '' is an explicit pick of the entry with no seller master — narrowing to
  // the unlinked lots, not to every namesake. null/undefined = no id given.
  else if (opts.party && opts.traderId === '') { q += ' AND l.trader_id IS NULL'; }
  q += ' ORDER BY l.name, l.trader_id, a.date, a.ano, CAST(l.lot_no AS INTEGER), l.lot_no';
  const rows = db.all(q, params).map(r => ({ ...r, date: _ddmmyyyy(r.date) }));
  const parties = _groupRegister(rows, (rs) => {
    const isWd = (r) => String(r.code || '').trim().toUpperCase() === 'WD';
    const qty = _sum(rs, 'qty');
    const value = _sum(rs, 'value');
    const pqty = _sum(rs, 'pqty');
    const puramt = _sum(rs, 'puramt');
    const refund = _sum(rs, 'refund');
    const commission = _sum(rs, 'commission');
    const gst = _sum(rs, 'gst');
    const billamount = _sum(rs, 'billamount');
    const sold = rs.filter(r => !isWd(r) && _num(r.value) > 0);
    const wd = rs.filter(isWd);
    const soldQty = sold.reduce((s, r) => s + _num(r.qty), 0);
    const soldValue = sold.reduce((s, r) => s + _num(r.value), 0);
    const wdQty = wd.reduce((s, r) => s + _num(r.qty), 0);
    const wdValue = wd.reduce((s, r) => s + _num(r.value), 0);
    return { qty, value, pqty, puramt, refund, commission, gst, billamount, soldQty, soldValue, wdQty, wdValue };
  });
  return { kind: 'pooler', parties };
}

// Seller Register ("SELLERS INDIVIDUAL") — purchase invoices to the pooler,
// summarised per auction. DATE | ANO | INVO(count) | QTY | INVOICE.
function getSellerRegister(db, opts = {}) {
  let q = `SELECT p.name AS party, p.trader_id AS trader_id, MAX(p.gstin) AS gstin,
      p.ano AS ano, p.date AS date,
      COUNT(*) AS invo, SUM(p.qty) AS qty,
      SUM(CASE WHEN COALESCE(p.total,0) > 0 THEN p.total ELSE p.amount END) AS invoice
    FROM purchases p WHERE 1=1`;
  const params = [];
  if (opts.from && opts.to) { q += ' AND p.date BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
  if (opts.party) { q += ' AND UPPER(TRIM(p.name)) = UPPER(?)'; params.push(String(opts.party).trim()); }
  // Same namesake rule as the Pooler Register: two dealers can share a name,
  // so the committed seller identity narrows to one of them.
  const _tid = Number(opts.traderId);
  if (Number.isFinite(_tid) && _tid > 0) { q += ' AND p.trader_id = ?'; params.push(_tid); }
  else if (opts.party && opts.traderId === '') { q += ' AND p.trader_id IS NULL'; }
  // trader_id leads the ORDER BY so each seller's rows arrive contiguously —
  // _groupRegister breaks on a change of (name, trader_id), and interleaved
  // rows would open a fresh group every time the two namesakes alternate.
  q += ' GROUP BY p.trader_id, p.name, p.ano, p.date ORDER BY p.name, p.trader_id, p.date, p.ano';
  const rows = db.all(q, params).map(r => ({ ...r, date: _ddmmyyyy(r.date) }));
  const parties = _groupRegister(rows, (rs) => {
    const invoice = _sum(rs, 'invoice');
    return { qty: _sum(rs, 'qty'), invoice, closing: invoice };
  });
  return { kind: 'seller', parties };
}

// Merchant Register ("MERCHANTS INDIVIDUAL") — sales invoices to the buyer,
// one row per invoice. DATE | TNo | INVO | RECP | QTY | INVOICE | RECEIPT.
//
// Since 2026-12-31 (user request) every receipt taken on the Receipts screen
// (buyer_receipts) is a row of its own too, dated the day the money came in:
//   ABSAL SPICES 01/09/2026 14 50 —     386.800 13,14,264.00         0.00
//   ABSAL SPICES 30/09/2026 14 50 RC-1  386.800  1,14,264.00 12,00,000.00
// The receipt row repeats the invoice's TNo / INVO / QTY, carries the receipt
// number in RECP, and its INVOICE cell is what is STILL DUE on that invoice
// after this receipt (the user's layout). Those two cells are a restatement,
// not new business, so the party's Total Qty and Total Invoice count invoice
// rows only — Closing Balance stays invoices − receipts.
//
// Which invoice a receipt belongs to is decided by auction-reports
// getReceiptRows — the Receipts screen's own matcher (proforma number carried
// to the original, sale series, buyer) — so the register can never hang a
// receipt on a different invoice than the screen shows it against. A receipt
// whose invoice is still a pending proforma has no row here (the register
// lists originals only); it appears once the original is raised.
function _merchantReceiptsByInvoice(db) {
  let aids = [];
  try { aids = db.all('SELECT DISTINCT auction_id AS aid FROM buyer_receipts').map(r => r.aid); }
  catch (_) { return null; }                       // table not there yet
  if (!aids.length) return null;
  const { getReceiptRows } = require('./auction-reports');
  const out = new Map();
  for (const aid of aids) {
    let rows = [];
    try { rows = getReceiptRows(db, aid).rows || []; } catch (_) { rows = []; }
    for (const r of rows) {
      if (r.is_proforma || !(r.entries && r.entries.length)) continue;
      const k = `${aid}|${String(r.sale || '').trim().toUpperCase()}|${String(r.key && r.key.buyer_key || '')}|${r.invo_no}`;
      out.set(k, { inv_amount: Number(r.inv_amount) || 0, entries: r.entries });
    }
  }
  return out;
}
function getMerchantRegister(db, opts = {}) {
  const receiptsBy = _merchantReceiptsByInvoice(db);
  // With receipts in play the date range is applied per ROW below, not to the
  // invoice query: a September receipt against an August invoice belongs in a
  // September register even though its invoice does not.
  const ranged = !!(opts.from && opts.to);
  let q = `SELECT i.buyer1 AS party, i.gstin AS gstin,
      UPPER(TRIM(COALESCE(i.gstin,''))) AS party_key,
      i.ano AS tno, i.date AS date,
      i.invo AS invo, '' AS recp, i.qty AS qty, i.tot AS invoice, 0 AS receipt,
      i.auction_id AS _aid, i.sale AS _sale, UPPER(TRIM(COALESCE(i.buyer,''))) AS _buyer
    FROM invoices i WHERE 1=1 AND COALESCE(i.is_proforma,0) = 0`;
  const params = [];
  if (ranged && !receiptsBy) { q += ' AND i.date BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
  if (opts.party) { q += ' AND UPPER(TRIM(i.buyer1)) = UPPER(?)'; params.push(String(opts.party).trim()); }
  // Merchants get the namesake treatment too, but invoices carry no buyer FK —
  // the identity available on the row is the trade name + GSTIN, and two real
  // merchants sharing a trade name are registered under different GSTINs.
  // '' is a real key (the unregistered buyers), so only null/undefined means
  // "no identity supplied". Two UNregistered namesakes stay merged — nothing
  // on the invoice tells them apart.
  if (opts.party && opts.gstin != null) {
    q += " AND UPPER(TRIM(COALESCE(i.gstin,''))) = ?";
    params.push(String(opts.gstin).trim().toUpperCase());
  }
  q += " ORDER BY i.buyer1, i.gstin, i.date, i.ano, CAST(NULLIF(i.invo,'') AS INTEGER), i.invo";
  const invRows = db.all(q, params);
  // `ref` names the invoice a row belongs to (auction | sale series | invo) —
  // the key the WhatsApp statement uses to print exactly the ticked invoices.
  // `buyer` is the buyer code, the phone lookup's unique key.
  const refOf = (r) => `${r._aid}|${String(r._sale || '').trim().toUpperCase()}|${String(r.invo || '').trim()}`;
  const strip = ({ _aid, _sale, _buyer, _iso, ...rest }) => rest;
  const refs = opts.refs == null ? null
    : new Set((Array.isArray(opts.refs) ? opts.refs : String(opts.refs).split(',')).map(x => String(x).trim()).filter(Boolean));
  // Pending / Received filter (opts.status). An invoice is RECEIVED once its
  // receipts — all of them, whatever the date range — cover it in full, and
  // PENDING while any balance is still due (unpaid or part-paid). Its receipt
  // rows go wherever the invoice goes. Anything else means "all".
  const status = ['pending', 'received'].includes(String(opts.status || '').toLowerCase())
    ? String(opts.status).toLowerCase() : '';
  const hitFor = (r) => receiptsBy && receiptsBy.get(`${r._aid}|${String(r._sale || '').trim().toUpperCase()}|${r._buyer}|${String(r.invo || '').trim()}`);
  const keep = (r) => {
    if (refs && !refs.has(refOf(r))) return false;
    if (!status) return true;
    const hit = hitFor(r);
    const due = hit ? hit.inv_amount : (Number(r.invoice) || 0);
    const paid = hit ? hit.entries.reduce((a, e) => a + (Number(e.amount) || 0), 0) : 0;
    const settled = paid > 0 && Math.round((due - paid) * 100) <= 0;
    return status === 'received' ? settled : !settled;
  };
  let rows;
  if (!receiptsBy) {
    rows = invRows.filter(keep).map(r => strip({ ...r, kind: 'invoice', ref: refOf(r), buyer: r._buyer, date: _ddmmyyyy(r.date) }));
  } else {
    const inRange = (iso) => !ranged || (String(iso || '') >= opts.from && String(iso || '') <= opts.to);
    const all = [];
    invRows.forEach((r, seq) => {
      if (!keep(r)) return;
      all.push({ ...r, kind: 'invoice', ref: refOf(r), buyer: r._buyer, _iso: String(r.date || ''), _seq: seq, _sub: 0 });
      const hit = hitFor(r);
      if (!hit) return;
      let paid = 0;
      hit.entries.forEach((e, n) => {
        paid += Number(e.amount) || 0;
        all.push({
          party: r.party, gstin: r.gstin, party_key: r.party_key,
          tno: r.tno, date: e.rdate, invo: r.invo, recp: e.receipt_no || '',
          // Blank: the quantity belongs to the invoice row, not its receipts.
          qty: null,
          invoice: Math.round((hit.inv_amount - paid) * 100) / 100,
          receipt: Number(e.amount) || 0,
          kind: 'receipt', receipt_id: e.id, ref: refOf(r), buyer: r._buyer,
          _iso: String(e.rdate || ''), _seq: seq, _sub: n + 1,
        });
      });
    });
    // Party first (the SQL order), then by date so a receipt sits where it
    // happened in the ledger; on the same day the invoice comes first.
    const pk = (r) => `${r.party || ''}\u0000${r.gstin || ''}`;
    const firstSeq = new Map();
    all.forEach(r => { const k = pk(r); if (!firstSeq.has(k)) firstSeq.set(k, r._seq); });
    rows = all
      .filter(r => inRange(r._iso))
      .sort((a, b) => (firstSeq.get(pk(a)) - firstSeq.get(pk(b)))
        || (a._iso < b._iso ? -1 : a._iso > b._iso ? 1 : 0)
        || ((a.kind === 'receipt') - (b.kind === 'receipt'))
        || (a._seq - b._seq) || (a._sub - b._sub))
      .map(r => { const { _seq, _sub, ...x } = r; return strip({ ...x, date: _ddmmyyyy(r.date) }); });
  }
  const parties = _groupRegister(rows, (rs) => {
    const inv = rs.filter(r => r.kind !== 'receipt');
    const invoice = _sum(inv, 'invoice');
    const receipt = _sum(rs, 'receipt');
    return { qty: _sum(inv, 'qty'), invoice, receipt, closing: invoice - receipt };
  });
  return { kind: 'merchant', parties };
}

// Distinct party names for the picker dropdown, scoped to the same source
// table + date range as the matching register.
// Returns [{ name, phone }] for the party dropdown of each individual
// register. Phone lets the UI show it alongside the name and filter on it:
//   • pooler   → lots.tel (denormalised onto the lot)
//   • seller   → traders.tel (matched on name)
//   • merchant → buyers.tel (matched on trade name buyer1)
// MAX(NULLIF(TRIM(..),'')) picks a non-empty phone when a party spans rows.
function listRegisterParties(db, opts = {}) {
  const kind = String(opts.kind || '').toLowerCase();
  const params = [];
  let q;
  if (kind === 'merchant') {
    // One entry per trade name + GSTIN. The buyers join carries the GSTIN too:
    // matching on the trade name alone pulled a namesake's phone in, the same
    // way the seller join used to.
    q = `SELECT i.buyer1 AS name, UPPER(TRIM(COALESCE(i.gstin,''))) AS gstin,
                MAX(NULLIF(TRIM(b.tel),'')) AS phone
         FROM invoices i
         LEFT JOIN buyers b
           ON UPPER(TRIM(b.buyer1)) = UPPER(TRIM(i.buyer1))
          AND UPPER(TRIM(COALESCE(b.gstin,''))) = UPPER(TRIM(COALESCE(i.gstin,'')))
         WHERE COALESCE(i.buyer1,'') != '' AND COALESCE(i.is_proforma,0) = 0`;
    if (opts.from && opts.to) { q += ' AND i.date BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
    q += " GROUP BY i.buyer1, UPPER(TRIM(COALESCE(i.gstin,''))) ORDER BY i.buyer1, i.gstin";
  } else if (kind === 'seller') {
    // Joined on the purchase's seller FK, falling back to a single-row name
    // match. The old bare name join matched EVERY same-named master, so two
    // dealers collapsed into one contact carrying a namesake's number.
    // trader_id travels back so the picker can offer the two namesakes as two
    // choices and the register can honour the one that was picked — without
    // it the dropdown showed two identical, interchangeable rows.
    q = `SELECT p.name AS name, p.trader_id AS trader_id,
                MAX(NULLIF(TRIM(t.tel),'')) AS phone
         FROM purchases p
         LEFT JOIN traders t
           ON t.id = COALESCE(p.trader_id,
                (SELECT t2.id FROM traders t2
                  WHERE UPPER(TRIM(t2.name)) = UPPER(TRIM(p.name))
                  ORDER BY t2.id LIMIT 1))
         WHERE COALESCE(p.name,'') != ''`;
    if (opts.from && opts.to) { q += ' AND p.date BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
    q += ' GROUP BY p.trader_id, p.name ORDER BY p.name';
  } else {
    // One entry per seller IDENTITY, not per name: two poolers can share a
    // name, and merging them here meant the picker offered a single entry
    // whose register (and Certificate) covered both people's lots. trader_id
    // travels back so the caller can name exactly one of them.
    q = `SELECT l.name AS name, l.trader_id AS trader_id,
                MAX(NULLIF(TRIM(l.tel),'')) AS phone
         FROM lots l JOIN auctions a ON a.id = l.auction_id
         WHERE COALESCE(l.name,'') != ''`;
    if (opts.from && opts.to) { q += ' AND a.date BETWEEN ? AND ?'; params.push(opts.from, opts.to); }
    q += ' GROUP BY l.name, l.trader_id ORDER BY l.name';
  }
  return db.all(q, params).map(r => ({
    name: r.name, phone: r.phone || '',
    // Whichever identity this kind has: trader_id for pooler/seller, gstin for
    // merchant. Both travel so the picker can commit one and the register can
    // filter on it. null = this kind has no identity to offer.
    trader_id: (r.trader_id == null ? null : r.trader_id),
    gstin: (r.gstin == null ? null : r.gstin),
  }));
}

module.exports = {
  hydrateAltCodes,
  auctionRateCfg, pinAuctionRates, PINNED_RATE_KEYS, getPendingSalesRegister,

  calculateLot,
  calculateTDS,
  tdsByLot,
  calculateTCS,
  buildSalesInvoice,
  buildPurchaseInvoice,
  buildAgriBill,
  buildDebitNote,
  debitNoteTotal,
  planterDebitNoteTotal,
  listAgriSellers,
  getPaymentSummary,
  getBankPaymentData,
  getAdvanceBankPaymentData,
  formatLotList,
  getTDSReturnData,
  getSalesJournal,
  getSalesJournalSummary,
  getPurchaseJournal,
  getPurchaseRegister,
  getDeliveryChalanRegister,
  getSalesRegister,
  getGodownRegister,
  getPoolerRegister,
  getSellerRegister,
  getMerchantRegister,
  listRegisterParties,
  gstinStateCode,
  deriveSaleType,
  isDealerSeller,
  dealerSql,
  effectiveGradeCrSql,
  dummyPlanterCrSql,
  hasDummySellerSql,
  lotGradeLabelSql,
  hasValidGstin,
  hasValidGstinSql,
};
