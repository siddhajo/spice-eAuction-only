/**
 * company-config.js — Replaces TOOL.DBF + DEPOTS.PRG + COMPANY.PRG
 * All company configuration stored as key-value pairs in SQLite.
 *
 * This build:
 *   - e-Auction only (business_mode locked).
 *   - Business state is a dropdown: TAMIL NADU or KERALA.
 *   - Every default value is BLANK; the user fills them in fresh.
 *     Numbers default to '0', strings to ''. No legacy seeded values.
 *   - Removed entirely: deduction1/deduction2/refund (Sample Refund Kgs),
 *     flag_disc_gst, tally_optional, tally_dispatch_from, tally_eway_enabled,
 *     tally_ship_to, tally_amazing_mode, tally_state_code_amazing,
 *     tally_ainv_prefix, tally_inv_prefix_sister, dispatched_through_asp,
 *     inv_prefix_sister, flag_sister.
 */

// Setting keys that must NEVER surface in the Settings UI, even if rows
// for them exist in the company_settings table (e.g. carried in via a
// settings import from another build). This app doesn't support the
// Grade-1 discount-into-P_Rate workflow or the legacy "Set Buyer bulk
// action" toggle, so the corresponding flags + the discount-inclusive
// pooler deduction rate are hidden from getAllSettings(). Filtering here
// (rather than deleting rows) is durable — re-importing those settings
// won't bring the controls back.
const HIDDEN_SETTING_KEYS = new Set([
  'flag_lot_set_buyer',      // Flags: "Lots → Set Buyer bulk action"
  'flag_discount_in_prate',  // Flags: "Roll Discount into P_Rate (Grade 1 only)"
  'deduction1_inclusive',    // Rates: "Deduction (Pooler) — discount-inclusive (Grade 1 only)"
  'default_auction_id',      // Internal: the admin-chosen default trade (set via the Auctions tab ⭐, not a typed setting)
  // WhatsApp usage/billing knobs — edited inline on the Usage & billing
  // card in Settings → Integrations, so they must not ALSO appear as raw
  // text boxes in the settings grid above it.
  'wa_free_allowance',
  'wa_billing_url',
]);

// ── Settings RETIRED into a single canonical key (2026-10-04) ────────────
// Every entry here was a second box for a number the app was already
// configured with somewhere else. The Tally screen carried its own Gunny
// Rate, GST Goods Rate, Insurance Rate, TCS/TDS Rate and five HSN/SAC codes,
// read ONLY by tally-xml.js and with no fallback to the Rates / HSN screens
// the invoices bill from. Nothing reconciled the two, and nothing on screen
// said which was live — so on the install this was found on, gunny was ₹150
// on the invoice and ₹200 in the books.
//
// Four more were worse than ambiguous: tally_transport_rate,
// tally_local_trans_rate, tally_local_ins_rate and tally_sample_kgs had NO
// reader anywhere in the codebase. Typing in them did nothing at all.
//
// key → the canonical setting it is now read from (or null = it did nothing):
const RETIRED_SETTING_KEYS = new Map([
  ['tally_gunny_rate',       'gunny_rate'],
  ['tally_gst_rate',         'gst_goods'],
  ['tally_insurance_rate',   'insurance'],
  // One box drove BOTH the TCS and the TDS ledger master, at one rate. They
  // are two different taxes, and the Rates screen already names both.
  ['tally_tcs_rate',         'tcs_tds'],
  ['tally_hsn_cardamom',     'hsn_cardamom'],
  ['tally_hsn_gunny',        'hsn_gunny'],
  ['tally_hsn_service',      'sac_service'],
  ['tally_hsn_transport',    'sac_transport'],
  ['tally_hsn_insurance',    'sac_insurance'],
  // Dead boxes — no reader, ever. Transport in the Tally XML has always come
  // from the amount the app computed off the Rates screen's `transport`.
  ['tally_transport_rate',   null],
  ['tally_local_trans_rate', null],
  ['tally_local_ins_rate',   null],
  ['tally_sample_kgs',       null],
]);
// Hidden rather than deleted, exactly like the block above: the rows stay in
// the table (so a value is still there to read if one of these ever has to be
// brought back, and a settings re-import cannot resurrect the control), they
// just stop rendering as editable boxes.
for (const k of RETIRED_SETTING_KEYS.keys()) HIDDEN_SETTING_KEYS.add(k);

const DEFAULTS = [
  // ── COMPANY (Primary - ISP) ────────────────────────────────
  { key: 'logo',             value: '', category: 'company',     label: 'Logo Code',                type: 'text' },
  // The SOFTWARE's own name, as against trade_name below, which is the
  // CUSTOMER's company. The two are different things and were conflated:
  // every screen showed the customer's name and the product had none, so
  // "Admin Console" stood in for it.
  //
  // Shown on the SCREENSAVER. Deliberately not on the top bar or the sign-in
  // card, which keep the customer's own name — that is what an operator wants
  // to see while working, and the product name earns its place on the one
  // screen nobody is working on.
  //
  // A setting rather than a constant so a reseller can badge it, and so
  // changing it never means a rebuild.
  { key: 'app_name',         value: 'SpiceFlow eAuction Suite', category: 'company', label: 'Application Name (this software)', type: 'text' },
  // The two lines UNDER the name on the screensaver. Settings, not constants,
  // for the same reason the name is: a reseller badges this without a rebuild,
  // and a changed phone number must not mean editing HTML.
  //
  // Blank either one and its line simply does not render — an install with no
  // support number must not show an empty row where one should be.
  { key: 'app_credit',       value: 'Powered by KJ & Co', category: 'company', label: 'Screensaver credit line', type: 'text' },
  // The SOFTWARE's mark, which is not the customer's logo: `logo-ispl.png`
  // is uploaded per install and belongs to the auction house, this one ships
  // with the build and belongs to the product. A path rather than an upload
  // so a reseller can point it at their own file without a rebuild; blank
  // shows no mark at all.
  { key: 'app_logo',         value: '/logo-app.svg', category: 'company', label: 'Application logo (path)', type: 'text' },
  { key: 'app_contact',      value: '9790745462 / 8248922434', category: 'company', label: 'Screensaver support number(s)', type: 'text' },
  // Shown beside the support number on the locked screen, each with its own
  // glyph. Blank prints no email row at all.
  { key: 'app_email',        value: '', category: 'company', label: 'Screensaver support email', type: 'text' },
  { key: 'trade_name',       value: '', category: 'company',     label: 'Trade Name',               type: 'text' },
  { key: 'legal_name',       value: '', category: 'company',     label: 'Legal Name Suffix',        type: 'text' },
  { key: 'short_name',       value: '', category: 'company',     label: 'Short Name',               type: 'text' },
  { key: 'pan',              value: '', category: 'company',     label: 'PAN',                      type: 'text' },
  { key: 'is_partnership',   value: 'false', category: 'company', label: 'Partnership Firm',        type: 'boolean' },
  { key: 'partnership_name', value: '', category: 'company',     label: 'Partnership Name / No.',   type: 'text' },
  { key: 'cin',              value: '', category: 'company',     label: 'CIN',                      type: 'text' },
  { key: 'fssai',            value: '', category: 'company',     label: 'FSSAI No.',                type: 'text' },
  { key: 'sbl',              value: '', category: 'company',     label: 'SBL No.',                  type: 'text' },
  { key: 'msme',             value: '', category: 'company',     label: 'MSME / Udyam No.',         type: 'text' },

  // ── ADDRESS (Kerala) ───────────────────────────────────────
  { key: 'kl_address1', value: '', category: 'address_kl', label: 'Address Line 1',  type: 'text' },
  { key: 'kl_address2', value: '', category: 'address_kl', label: 'Address Line 2',  type: 'text' },
  { key: 'kl_dispatch', value: '', category: 'address_kl', label: 'Dispatch Address', type: 'text' },
  // Dedicated dispatch-from PLACE / PIN / STATE for the Tally Sales-invoice
  // DISPATCHFROM* tags (e-invoice / e-way bill consignor). Kept separate from
  // the company's own Place / PIN / State below so the dispatch origin can
  // differ from the registered address.
  { key: 'kl_dispatch_place', value: '',       category: 'address_kl', label: 'Dispatch Place',  type: 'text' },
  { key: 'kl_dispatch_pin',   value: '',       category: 'address_kl', label: 'Dispatch PIN',    type: 'text' },
  { key: 'kl_dispatch_state', value: 'Kerala', category: 'address_kl', label: 'Dispatch State',  type: 'text' },
  { key: 'kl_place',    value: '', category: 'address_kl', label: 'Place / City',    type: 'text' },
  { key: 'kl_pin',      value: '', category: 'address_kl', label: 'PIN Code',        type: 'text' },
  { key: 'kl_state',    value: 'Kerala', category: 'address_kl', label: 'State',     type: 'text' },
  { key: 'kl_phone',    value: '', category: 'address_kl', label: 'Phone',           type: 'text' },
  { key: 'kl_email',    value: '', category: 'address_kl', label: 'Email',           type: 'text' },
  { key: 'kl_gstin',    value: '', category: 'address_kl', label: 'GSTIN',           type: 'text' },
  { key: 'kl_branch',   value: '', category: 'address_kl', label: 'Office Branch',   type: 'text' },

  // ── ADDRESS (Tamil Nadu) ───────────────────────────────────
  { key: 'tn_address1', value: '', category: 'address_tn', label: 'Address Line 1',   type: 'text' },
  { key: 'tn_address2', value: '', category: 'address_tn', label: 'Address Line 2',   type: 'text' },
  { key: 'tn_dispatch', value: '', category: 'address_tn', label: 'Dispatch Address', type: 'text' },
  { key: 'tn_place',    value: '', category: 'address_tn', label: 'Place / City',     type: 'text' },
  { key: 'tn_pin',      value: '', category: 'address_tn', label: 'PIN Code',         type: 'text' },
  { key: 'tn_state',    value: 'Tamil Nadu', category: 'address_tn', label: 'State',  type: 'text' },
  { key: 'tn_phone',    value: '', category: 'address_tn', label: 'Phone',            type: 'text' },
  { key: 'tn_email',    value: '', category: 'address_tn', label: 'Email',            type: 'text' },
  { key: 'tn_gstin',    value: '', category: 'address_tn', label: 'GSTIN',            type: 'text' },
  { key: 'tn_branch',   value: '', category: 'address_tn', label: 'Office Branch',    type: 'text' },

  // ── BRANCHES ───────────────────────────────────────────────
  { key: 'br1',      value: '', category: 'branches', label: 'Branch 1',        type: 'text' },
  { key: 'br2',      value: '', category: 'branches', label: 'Branch 2',        type: 'text' },
  { key: 'br3',      value: '', category: 'branches', label: 'Branch 3',        type: 'text' },
  { key: 'br4',      value: '', category: 'branches', label: 'Branch 4',        type: 'text' },
  { key: 'br5',      value: '', category: 'branches', label: 'Branch 5',        type: 'text' },
  { key: 'br6',      value: '', category: 'branches', label: 'Branch 6',        type: 'text' },
  { key: 'br7',      value: '', category: 'branches', label: 'Branch 7',        type: 'text' },
  { key: 'br8',      value: '', category: 'branches', label: 'Branch 8',        type: 'text' },
  { key: 'br9',      value: '', category: 'branches', label: 'Branch 9',        type: 'text' },
  { key: 'br1_tel',  value: '', category: 'branches', label: 'Branch 1 Mobile', type: 'text' },
  { key: 'br2_tel',  value: '', category: 'branches', label: 'Branch 2 Mobile', type: 'text' },
  { key: 'br3_tel',  value: '', category: 'branches', label: 'Branch 3 Mobile', type: 'text' },
  { key: 'br4_tel',  value: '', category: 'branches', label: 'Branch 4 Mobile', type: 'text' },
  { key: 'br5_tel',  value: '', category: 'branches', label: 'Branch 5 Mobile', type: 'text' },
  { key: 'br6_tel',  value: '', category: 'branches', label: 'Branch 6 Mobile', type: 'text' },
  { key: 'br7_tel',  value: '', category: 'branches', label: 'Branch 7 Mobile', type: 'text' },
  { key: 'br8_tel',  value: '', category: 'branches', label: 'Branch 8 Mobile', type: 'text' },
  // What each branch IS — "CARDAMOM COLLECTION CENTRE" — printed as the
  // heading of the address block under the company name on a Delivery
  // Challan. Its own field rather than the first line of the address,
  // because it is the counterpart of the receiver's NAME: the challan can
  // swap the two blocks over, and a heading buried in a textarea could not
  // change places with a name.
  { key: 'br1_head', value: '', category: 'branches', label: 'Branch 1 Centre Name', type: 'text' },
  { key: 'br2_head', value: '', category: 'branches', label: 'Branch 2 Centre Name', type: 'text' },
  { key: 'br3_head', value: '', category: 'branches', label: 'Branch 3 Centre Name', type: 'text' },
  { key: 'br4_head', value: '', category: 'branches', label: 'Branch 4 Centre Name', type: 'text' },
  { key: 'br5_head', value: '', category: 'branches', label: 'Branch 5 Centre Name', type: 'text' },
  { key: 'br6_head', value: '', category: 'branches', label: 'Branch 6 Centre Name', type: 'text' },
  { key: 'br7_head', value: '', category: 'branches', label: 'Branch 7 Centre Name', type: 'text' },
  { key: 'br8_head', value: '', category: 'branches', label: 'Branch 8 Centre Name', type: 'text' },
  { key: 'br9_head', value: '', category: 'branches', label: 'Branch 9 Centre Name', type: 'text' },

  // Each branch's own POSTAL ADDRESS, one line per line. Printed under that
  // heading on the Delivery Challan for goods leaving THAT branch — the
  // collection centre a consignment goes out from is a different place from
  // the registered office, and from every other branch. Blank falls back to
  // the install-wide `chalan_address`, then to the company's own address.
  { key: 'br1_addr', value: '', category: 'branches', label: 'Branch 1 Address', type: 'textarea' },
  { key: 'br2_addr', value: '', category: 'branches', label: 'Branch 2 Address', type: 'textarea' },
  { key: 'br3_addr', value: '', category: 'branches', label: 'Branch 3 Address', type: 'textarea' },
  { key: 'br4_addr', value: '', category: 'branches', label: 'Branch 4 Address', type: 'textarea' },
  { key: 'br5_addr', value: '', category: 'branches', label: 'Branch 5 Address', type: 'textarea' },
  { key: 'br6_addr', value: '', category: 'branches', label: 'Branch 6 Address', type: 'textarea' },
  { key: 'br7_addr', value: '', category: 'branches', label: 'Branch 7 Address', type: 'textarea' },
  { key: 'br8_addr', value: '', category: 'branches', label: 'Branch 8 Address', type: 'textarea' },
  { key: 'br9_addr', value: '', category: 'branches', label: 'Branch 9 Address', type: 'textarea' },

  // The SPICES BOARD e-auction centres, one per state. Not branches of this
  // firm — they are where the auction SAMPLES are sent, which is a delivery
  // challan of its own (Branch -> "Spices Board (TN)" / "(KL)"). Kept here
  // beside the branch addresses because they are the same kind of thing: a
  // place this office despatches goods to, written once and printed often.
  { key: 'spices_board_addr_tn', value: '', category: 'branches',
    label: 'Spices Board Address (TN)', type: 'textarea' },
  { key: 'spices_board_addr_kl', value: '', category: 'branches',
    label: 'Spices Board Address (KL)', type: 'textarea' },
  // The Board's GSTIN for each state. It goes in the consignee box of a
  // Spices Board delivery challan — and its leading two digits ARE the GST
  // state code, so the Code line on that challan is taken from here rather
  // than from a constant: a code that disagrees with the GSTIN printed beside
  // it is a defect on the face of the document.
  { key: 'spices_board_gstin_tn', value: '', category: 'branches',
    label: 'Spices Board GSTIN (TN)', type: 'text' },
  { key: 'spices_board_gstin_kl', value: '', category: 'branches',
    label: 'Spices Board GSTIN (KL)', type: 'text' },

  // ── RATES ──────────────────────────────────────────────────
  // deduction1 / deduction2 / refund (Sample Refund Kgs) intentionally REMOVED.
  // sb_refund retained — distinct from removed `refund` field.
  { key: 'commission',          value: '0', category: 'rates', label: 'Commission %',                                 type: 'number' },
  { key: 'hpc',                 value: '0', category: 'rates', label: 'Handling %',                                   type: 'number' },
  { key: 'sb_refund',           value: '0', category: 'rates', label: 'SB Sample Refund (Kgs)',                       type: 'number' },
  // Trader-sample deduction (Kgs) shown on the Commission Bill and subtracted
  // from the seller's NETT. 0 = feature off (no row, no effect).
  { key: 'sb_trader_sample',    value: '0', category: 'rates', label: 'Trader Sample (Kgs)',                          type: 'number' },
  // Extra grams added PER LOT to the Sample Refund stock line's ACTUALQTY (not
  // BILLEDQTY) in the RD purchase ("Sample Refund to Dealer") and URD purchase
  // ("Sample Refund to Planter") Tally vouchers. Lets the physically-received
  // quantity carry a small per-lot sample allowance over the billed quantity.
  // Entered in grams; converted to Kgs internally. Blank/0 = no adjustment.
  { key: 'sb_refund_actual_extra_g', value: '50', category: 'rates', label: 'Sample Refund ACTUALQTY Extra (grams per lot — RD/URD purchase XML)', type: 'number' },
  { key: 'gst_goods',           value: '0', category: 'rates', label: 'GST Goods Rate % — invoice + Tally',           type: 'number' },
  { key: 'gst_service',         value: '0', category: 'rates', label: 'GST Service Rate %',                           type: 'number' },
  { key: 'discount_gst',        value: '0', category: 'rates', label: 'Discount GST %',                               type: 'number' },
  { key: 'tcs_tds',             value: '0', category: 'rates', label: 'TCS Rate % (sales, 206C(1H))',                 type: 'number' },
  { key: 'tds_purchase_rate',   value: '0', category: 'rates', label: 'TDS on Purchase Rate % (Section 194Q)',        type: 'number' },
  { key: 'tds_threshold',       value: '0', category: 'rates', label: 'TDS / TCS Annual Threshold (₹)',               type: 'number' },
  { key: 'gunny_rate',          value: '0', category: 'rates', label: 'Gunny Rate (₹ per bag) — invoice + Tally',     type: 'number' },
  { key: 'transport',           value: '0', category: 'rates', label: 'Transport (₹/kg)',                             type: 'number' },
  { key: 'insurance',           value: '0', category: 'rates', label: 'Insurance Rate (₹/₹1000) — invoice + Tally',   type: 'number' },
  { key: 'local_transport',     value: '0', category: 'rates', label: 'Local Transport (₹/kg)',                       type: 'number' },
  { key: 'local_insurance',     value: '0', category: 'rates', label: 'Local Insurance (₹/₹1000)',                    type: 'number' },
  { key: 'discount_pct',        value: '0', category: 'rates', label: 'Discount %',                                   type: 'number' },
  { key: 'discount_days',       value: '0', category: 'rates', label: 'No. of Days for Discount',                     type: 'number' },
  { key: 'dealer_days',         value: '0', category: 'rates', label: 'No. of Days for Dealer',                       type: 'number' },
  { key: 'addl_charge_name',    value: '',  category: 'rates', label: 'Additional Charge — Name',                     type: 'text'   },
  { key: 'addl_charge_value',   value: '0', category: 'rates', label: 'Additional Charge — % of cardamom amount',     type: 'number' },

  // ── HSN / SAC CODES ────────────────────────────────────────
  { key: 'hsn_cardamom',  value: '', category: 'hsn', label: 'Cardamom HSN', type: 'text' },
  { key: 'hsn_gunny',     value: '', category: 'hsn', label: 'Gunny HSN',    type: 'text' },
  { key: 'sac_transport', value: '', category: 'hsn', label: 'Transport SAC', type: 'text' },
  { key: 'sac_insurance', value: '', category: 'hsn', label: 'Insurance SAC', type: 'text' },
  { key: 'sac_service',   value: '', category: 'hsn', label: 'Service SAC',   type: 'text' },

  // ── BANK DETAILS ───────────────────────────────────────────
  { key: 'bank_kl_name', value: '', category: 'bank', label: 'Kerala Bank Name',  type: 'text' },
  { key: 'bank_kl_acct', value: '', category: 'bank', label: 'Kerala Account No.', type: 'text' },
  { key: 'bank_kl_ifsc', value: '', category: 'bank', label: 'Kerala IFSC Code',   type: 'text' },
  { key: 'bank_tn_name', value: '', category: 'bank', label: 'TN Bank Name',       type: 'text' },
  { key: 'bank_tn_acct', value: '', category: 'bank', label: 'TN Account No.',     type: 'text' },
  { key: 'bank_tn_ifsc', value: '', category: 'bank', label: 'TN IFSC Code',       type: 'text' },
  // Bank Payment upload layout for THIS install's bank. Options map to the
  // profile keys in bank-formats.js; rendered as a dropdown (see the
  // bank_format special-case in public/index.html renderSettingsPanel).
  // Default 'rtgs_neft' reproduces the original hard-coded layout, so existing
  // installs are unaffected.
  { key: 'bank_format', value: 'rtgs_neft', category: 'bank', label: 'Bank Payment File Format', type: 'select' },

  // ── INVOICE PDF TEMPLATES (per-customer layout) ────────────
  // Each picks an HTML template under templates/<docType>/<key>.hbs, resolved
  // by pdf/invoice-templates.js. Default 'classic' reproduces the current
  // PDFKit layout, so installs that never change these are unaffected.
  // Engine: 'pdfkit' = existing hard-coded layout (default, unchanged for all
  // installs); 'html' = render via the HTML template selected below. Flip to
  // 'html' to serve the template-based PDF from the download button; revert
  // instantly by setting it back to 'pdfkit'.
  // Proforma-invoice series prefix, shown ONLY in the Collection report, the
  // Spices Board Buyer Statement and the Merchant (Tally) XML — never on the
  // actual invoice. Leads the whole token, ahead of the sale type, so "PI"
  // renders invoice 2009 as "PI/I-2009" (local: "PI/L-2009"). Applies to
  // every sale type. Blank = no prefix, reports read as before ("I 2009").
  // Renamed from `interstate_invoice_prefix` (was inter-state only) — see the
  // migration in ensureSettings() which carries the old value across.
  { key: 'proforma_invoice_prefix', value: '',          category: 'invoice', label: 'Proforma Invoice No Prefix (Collection / Buyer Stmt / Merchant XML)', type: 'text' },
  { key: 'collection_report_title', value: 'COLLECTION', category: 'invoice', label: 'Collection Report Title (heading printed on the Collection PDF / Excel)', type: 'text' },
  // Buyer receipts (Transactions → Receipts). The next number suggested is
  // max(used number in this prefix) + 1, never below the starting number;
  // the operator can overwrite it per receipt. Install-wide series.
  { key: 'receipt_prefix',   value: 'RC-', category: 'invoice', label: 'Receipt No Prefix (buyer receipts)', type: 'text' },
  { key: 'receipt_start_no', value: '1',   category: 'invoice', label: 'Receipt Starting No (buyer receipts)', type: 'number' },
  // Debit-note numbering — what prints on the DN PDF and goes out in the Tally
  // XML / e-invoice JSON, wrapped around the stored note number:
  //     <prefix><note_no><suffix>
  // Dealer and planter notes are configured separately since they're distinct
  // series. Leave BOTH blank (default) to keep the historical formats:
  // "111/26-27" on the PDF, "111/26-27/SE" (dealer) or "111/26-27/URD"
  // (planter) in Tally. Setting either field replaces that automatic tail
  // entirely, so the operator's format is what appears — {season} and {ano}
  // expand to the short season and the auction no, e.g. a suffix of
  // "/{season}/SE" reproduces the old Tally shape without retyping it yearly.
  { key: 'debit_note_prefix',          value: '', category: 'invoice', label: 'Debit Note No Prefix — Dealer (PDF / Tally XML)',  type: 'text' },
  { key: 'debit_note_suffix',          value: '', category: 'invoice', label: 'Debit Note No Suffix — Dealer (PDF / Tally XML)',  type: 'text' },
  { key: 'debit_note_planter_prefix',  value: '', category: 'invoice', label: 'Debit Note No Prefix — Planter (PDF / Tally XML)', type: 'text' },
  { key: 'debit_note_planter_suffix',  value: '', category: 'invoice', label: 'Debit Note No Suffix — Planter (PDF / Tally XML)', type: 'text' },
  // Bill-of-supply numbering — wraps the stored bill number (bills.bil) on the
  // three surfaces that quote it: the Bill of Supply PDF, the Commission Bill
  // PDF, and the URD (agriculturist) purchase voucher in the Tally XML:
  //     <prefix><bills.bil><suffix>
  // Both blank (the default) prints the bare number exactly as today. {season}
  // and {ano} expand the same way they do in the debit-note affixes, so a
  // prefix of "BOS/{season}/" renders bill 1748 as "BOS/26-27/1748".
  //
  // Unlike the debit-note affixes these ONLY wrap — each surface keeps the tail
  // it already builds. In particular the URD voucher still appends the season
  // AFTER the suffix ("1748/26-27" → "BOS-1748-A/26-27"), so putting {season}
  // in either affix makes the Tally number carry it twice. Multi-lot commission
  // bills likewise keep their per-page /1, /2 tail after the suffix.
  { key: 'bill_of_supply_prefix',      value: '', category: 'invoice', label: 'Bill of Supply No Prefix (BoS PDF / Commission Bill / URD Tally XML)', type: 'text' },
  { key: 'bill_of_supply_suffix',      value: '', category: 'invoice', label: 'Bill of Supply No Suffix (BoS PDF / Commission Bill / URD Tally XML)', type: 'text' },
  { key: 'sales_invoice_engine',      value: 'pdfkit',  category: 'invoice', label: 'Sales Invoice Engine (pdfkit/html)',    type: 'select' },
  { key: 'purchase_invoice_engine',   value: 'pdfkit',  category: 'invoice', label: 'Purchase Invoice Engine (pdfkit/html)', type: 'select' },
  { key: 'agri_bill_engine',          value: 'pdfkit',  category: 'invoice', label: 'Bill of Supply Engine (pdfkit/html)',   type: 'select' },
  { key: 'commission_bill_engine',    value: 'pdfkit',  category: 'invoice', label: 'Commission Bill Engine (pdfkit/html)',  type: 'select' },
  { key: 'debit_note_engine',         value: 'pdfkit',  category: 'invoice', label: 'Debit Note Engine (pdfkit/html)',       type: 'select' },
  { key: 'sales_invoice_template',    value: 'classic', category: 'invoice', label: 'Sales Invoice Layout',    type: 'select' },
  { key: 'purchase_invoice_template', value: 'classic', category: 'invoice', label: 'Purchase Invoice Layout', type: 'select' },
  { key: 'agri_bill_template',        value: 'classic', category: 'invoice', label: 'Bill of Supply Layout',   type: 'select' },
  { key: 'commission_bill_template',  value: 'classic', category: 'invoice', label: 'Commission Bill Layout',  type: 'select' },
  { key: 'debit_note_template',       value: 'letterhead', category: 'invoice', label: 'Debit Note Layout',    type: 'select' },
  // How strongly the company-logo watermark prints, as a percentage. The
  // default 7 is what the mark was tuned at; a pale or intricate logo often
  // needs more before it reads on paper, which is the whole reason this is a
  // setting and not a constant. Clamped 1–60 in pdf/watermark.js — past that
  // it stops being a watermark and starts competing with the text. 0 is not
  // "off": that is what flag_pdf_watermark is for.
  { key: 'pdf_watermark_density', value: '7', category: 'invoice', label: 'Watermark Density % (1–60)', type: 'number' },

  // ── SEASON ─────────────────────────────────────────────────
  { key: 'season',            value: '', category: 'season', label: 'Season Name',           type: 'text' },
  { key: 'season_short',      value: '', category: 'season', label: 'Season Short',          type: 'text' },
  { key: 'season_start',      value: '', category: 'season', label: 'FY Start Date',         type: 'date' },
  { key: 'season_end',        value: '', category: 'season', label: 'FY End Date',           type: 'date' },

  // ── INVOICE SETTINGS ───────────────────────────────────────
  // Sister Invoice Prefix (Other Ref.) and Dispatched Through (ASP) intentionally REMOVED.
  { key: 'inv_prefix',             value: '', category: 'invoice', label: 'Invoice Prefix',         type: 'text' },
  { key: 'separator',              value: '', category: 'invoice', label: 'Separator Symbol',       type: 'text' },
  { key: 'dispatched_through_isp', value: '', category: 'invoice', label: 'Dispatched Through',     type: 'text' },
  { key: 'dispatch_destination',   value: '', category: 'invoice', label: 'Dispatch Destination',   type: 'text' },
  // Dispatch From — the warehouse / godown address printed in the
  // "Dispatch From" cell on Sales Invoice PDFs and the Tally
  // DISPATCHFROMADDRESS block. Blank → invoice falls back to the
  // company's primary address (kl_address1 / tn_address1).
  { key: 'dispatch_from',          value: '', category: 'invoice', label: 'Dispatch From (Address)', type: 'text' },
  { key: 'duplicate_text',         value: '', category: 'invoice', label: 'Dummy Invoice Text',     type: 'text' },
  { key: 'signature_text',         value: '', category: 'invoice', label: 'Signature Label',        type: 'text' },

  // ── FEATURE FLAGS ──────────────────────────────────────────
  // Discount includes GST (flag_disc_gst) intentionally REMOVED.
  // Sister concern active (flag_sister) intentionally REMOVED.
  { key: 'flag_pooling',         value: 'false', category: 'flags', label: 'Pooling (Single State)',          type: 'boolean' },
  { key: 'flag_sample',          value: 'false', category: 'flags', label: 'Discount in Invoice',             type: 'boolean' },
  // Toggles visibility of Local Transport / Local Insurance rate fields under
  // Settings → Rates & Charges. Off = the rate fields are hidden in the UI.
  { key: 'flag_local_ti',        value: 'false', category: 'flags', label: 'Local Transport / Insurance',     type: 'boolean' },
  // Toggles visibility of Additional Charge — Name / % fields under Rates & Charges.
  { key: 'flag_addl_charges',    value: 'false', category: 'flags', label: 'Additional Charges',              type: 'boolean' },
  { key: 'flag_dispatch',        value: 'false', category: 'flags', label: 'Show Dispatch Address',           type: 'boolean' },
  { key: 'flag_ship',            value: 'false', category: 'flags', label: 'Show Ship To Address',            type: 'boolean' },
  { key: 'flag_hsn',             value: 'false', category: 'flags', label: 'Show HSN Codes',                  type: 'boolean' },
  { key: 'flag_bank',             value: 'false', category: 'flags', label: 'Bank Details in Invoice',         type: 'boolean' },
  // Show the seller's phone + bank account number on the Commission Bill
  // (Letterhead layout only). Off by default — some growers don't want their bank
  // details printed. Consumed by pdf/render-commission-html.js.
  { key: 'flag_commission_bank',  value: 'false', category: 'flags', label: 'Seller Phone & A/C on Commission Bill', type: 'boolean' },
  { key: 'flag_tds_purchase',    value: 'false', category: 'flags', label: 'TDS on Purchase Invoice',         type: 'boolean' },
  { key: 'flag_tds_sales',       value: 'false', category: 'flags', label: 'TDS on Sales Invoice',            type: 'boolean' },
  { key: 'flag_wgst',            value: 'false', category: 'flags', label: 'TDS on Full Invoice Amount',      type: 'boolean' },
  { key: 'flag_debit_note',      value: 'false', category: 'flags', label: 'Debit Note for Discount',         type: 'boolean' },
  { key: 'flag_debit_note_planter', value: 'false', category: 'flags', label: 'Debit Note for Discount — Planter', type: 'boolean' },
  // Merchants — adds a "Merchants" widget under Vouchers in the To Tally menu
  // that exports a consolidated Journal (debit each buyer, credit the
  // "Merchants" control ledger). Hidden via .feat-merchants when OFF; the
  // export endpoints also 403 while disabled.
  { key: 'flag_merchants',       value: 'false', category: 'flags', label: 'Merchants (Tally Journal)',       type: 'boolean' },
  // Lot-wise Payments screen — swaps the Payments tab from the seller-wise
  // roll-up to a lot-level worklist (search by seller / lot numbers, set the
  // bank account per lot, export the bank payment for exactly those lots).
  // OFF = the classic seller-wise screen, untouched. The two screens are
  // alternatives, not additions: the Payments sidebar entry stays a single
  // item and this flag decides which one it opens.
  { key: 'flag_lotwise_payments', value: 'false', category: 'flags', label: 'Lot-wise Payments Screen', type: 'boolean' },
  { key: 'flag_invoice_stripe',  value: 'false', category: 'flags', label: 'Alternate Row Stripe in Invoice', type: 'boolean' },
  // Faint company logo centred behind EVERY PDF this app prints — the invoice
  // family (sales invoice, purchase invoice, bill of supply, commission bill,
  // debit note) on both renderers, and every report / register / statement /
  // slip export. One switch for all of them: the value of the mark is that it
  // is everywhere, and a per-document matrix of toggles is a support call
  // waiting to happen. Default ON; turn it off for a customer whose
  // stationery already carries the mark, or whose logo is too dark to sit
  // under text. No logo file on disk = no watermark, flag or no flag.
  // `flag_invoice_watermark` is still honoured as a legacy alias. Thermal lot
  // receipts and the crop receipt are never stamped. See pdf/watermark.js.
  { key: 'flag_pdf_watermark', value: 'true', category: 'flags', label: 'Company Logo Watermark on PDFs', type: 'boolean' },

  // ── DASHBOARD WIDGETS ──────────────────────────────────────
  // Two heavy panels on the Dashboard, each switchable per install. OFF
  // removes the widget outright — not just its contents but the control
  // that opens it, and the fetch behind it: a disabled widget must not
  // cost a round trip on every dashboard load. Both default ON, which is
  // the behaviour every install had before the flags existed.
  //   • Auction Snapshot — the Booked/Sold/Withdrawn matrix and its
  //     Grade-2 cap band. The per-browser "Show / Hide" choice still works
  //     underneath this; the flag decides whether the choice exists.
  //   • Current Auction — the depot-wise panel under the headline tiles.
  // ── Customer portal (/my) ──────────────────────────────────────────────
  // Sellers and buyers signing in with their own phone number to download
  // their own documents. NOT a SCREEN_FLAGS entry: this is not a sidebar
  // screen an admin hands to a user, it is a door onto the public internet,
  // so it is install-wide and it ships OFF. Turning it on makes /my answer;
  // leaving it off makes /my a 404 and every /api/portal/* route a 404 too.
  //
  // Enrolment (Customer Access) stays reachable either way — an admin has to
  // be able to prepare, and to audit, without the door being open.
  { key: 'flag_customer_portal',     value: 'false', category: 'flags', label: 'Customer Portal (/my)',                type: 'boolean' },
  // How a portal sign-in code reaches the customer.
  //   log       — written to the server log only. TEST ONLY: it is what
  //               lets the feature be exercised before a real channel
  //               exists, and no customer can sign in through it.
  //   whatsapp  — the Cloud API sender. Needs the WhatsApp account to be
  //               live (Meta disabled it on 2026-11-04) and an approved
  //               AUTHENTICATION-category template, which is NOT one of the
  //               two templates whatsapp_config currently holds.
  // There is no SMS option because no SMS provider is integrated.
  { key: 'portal_otp_channel',       value: 'log',   category: 'flags', label: 'Portal sign-in code channel',         type: 'text' },
  // Covers the customer portal after a few quiet minutes. The office
  // screensaver exists because a machine sits on a lot grid in a room people
  // walk through; this one is for a PHONE left face-up on a bench showing a
  // season's earnings. Separate from `screensaver_minutes` so an install can
  // cover the counter without covering the customer, or the other way round.
  // 0 = never, matching the office default: a new cover appearing over
  // somebody's screen on upgrade would be a surprise, not a feature.
  { key: 'portal_screensaver_minutes', value: '0', category: 'flags', label: 'Customer portal screensaver (minutes; 0 = never)', type: 'number' },
  // The address a CUSTOMER types to reach the portal, printed on the lot
  // receipt so a seller leaves the depot knowing their bills are online.
  // It has to be typed in: the app only ever sees the host the OFFICE
  // reached it on, which on a LAN is an address no customer can open.
  // Blank, or the portal flag off, prints nothing.
  { key: 'portal_public_url',        value: '',      category: 'flags', label: 'Customer portal web address (printed on receipts)', type: 'text' },
  // Sign-in codes are counted on their OWN daily meter, not the shared
  // per-contact ceiling: a code is asked for by the person receiving it, and
  // sharing the invoice allowance means two mistyped codes lock a seller out
  // of his own documents until tomorrow. The portal's own throttle (3 per
  // number per 15 minutes) is the primary brake; this is the backstop.
  { key: 'wa_max_otp_per_day',       value: '10',    category: 'flags', label: 'Max sign-in codes per number per day', type: 'number' },
  { key: 'flag_dash_snapshot',       value: 'true', category: 'flags', label: 'Auction Snapshot on Dashboard',       type: 'boolean' },
  { key: 'flag_dash_current_auction',value: 'true', category: 'flags', label: 'Current Auction Widget on Dashboard', type: 'boolean' },
  // Quick Actions card on the Dashboard — eight shortcut tiles to screens the
  // sidebar already lists. OFF also hides the dashboard's OWN auction picker,
  // which is a second trade selector next to the one in the topbar; with the
  // card gone there is nothing left on that bar for it to ride on. Default ON
  // so no install loses the card on upgrade — a site that does not want it
  // switches this off once. Companion to the two widget flags above.
  { key: 'flag_dash_quick_actions',  value: 'true', category: 'flags', label: 'Quick Actions on Dashboard',          type: 'boolean' },

  // ── WATERMARK, PER DOCUMENT ────────────────────────────────
  // `flag_pdf_watermark` above is the master switch; these say WHICH
  // documents carry the mark when it is on. All default ON, so an upgrade
  // changes nothing — an install that wants the logo on the documents that
  // leave the building but not on its internal paper unticks the rest.
  // `pdf_watermark_reports` is one switch for every report, register,
  // statement, journal and bank file: an operator who wants those unmarked
  // wants all of them unmarked. See pdf/watermark.js (WATERMARK_KINDS).
  // Which date a generated invoice carries: the day it is RAISED ('today',
  // the shipping date) or the day of the AUCTION. Both Generate modals seed
  // their picker from this and still let the operator override per run.
  //
  // Default 'today' — the behaviour every install has had. A site that files
  // by auction day sets it to 'auction' once instead of remembering the
  // dropdown every time. It matters beyond the paper: the date flows into the
  // Tally vouchers (sales AND the Merchants journal), so an invoice raised the
  // morning after the auction posts under that later date, which reads as
  // "the Tally date is one day ahead of the auction".
  { key: 'invoice_date_source',  value: 'today', category: 'invoice', label: 'Invoice Date Source (today | auction)', type: 'text' },

  { key: 'pdf_watermark_sales_invoice',      value: 'true', category: 'invoice', label: 'Watermark: Sales Invoice',        type: 'boolean' },
  { key: 'pdf_watermark_purchase_invoice',   value: 'true', category: 'invoice', label: 'Watermark: Purchase Invoice',     type: 'boolean' },
  { key: 'pdf_watermark_bill_of_supply',     value: 'true', category: 'invoice', label: 'Watermark: Bill of Supply',       type: 'boolean' },
  { key: 'pdf_watermark_commission_bill',    value: 'true', category: 'invoice', label: 'Watermark: Commission Bill',      type: 'boolean' },
  { key: 'pdf_watermark_debit_note',         value: 'true', category: 'invoice', label: 'Watermark: Debit Note (Service)', type: 'boolean' },
  { key: 'pdf_watermark_debit_note_planter', value: 'true', category: 'invoice', label: 'Watermark: Debit Note — Planter', type: 'boolean' },
  { key: 'pdf_watermark_reports',            value: 'true', category: 'invoice', label: 'Watermark: Reports, Registers & Statements', type: 'boolean' },
  { key: 'flag_dummy',           value: 'false', category: 'flags', label: 'Allow Dummy Invoices',            type: 'boolean' },
  { key: 'flag_round',           value: 'false', category: 'flags', label: 'Round Invoice Amounts',           type: 'boolean' },
  { key: 'flag_export',          value: 'false', category: 'flags', label: 'Export Invoices',                 type: 'boolean' },
  { key: 'flag_whatsapp',        value: 'false', category: 'flags', label: 'WhatsApp Share Buttons',          type: 'boolean' },
  // Birthday Greetings — the "Birthdays" screen (under Master Data) plus the
  // optional automatic morning sweep. OFF by default, and OFF means inert:
  // the sidebar entry is hidden, every /api/birthdays route 403s, and the
  // sweep timer returns without reading a single party. The per-greeting
  // wording, who gets greeted and whether it auto-sends live in
  // Settings → Birthday Greetings. See birthday-greetings.js.
  { key: 'flag_birthday_greetings', value: 'false', category: 'flags', label: 'Birthday Greetings (WhatsApp)', type: 'boolean' },
  // Seller Reminders — the "Seller Reminders" screen (under Master Data)
  // plus the optional automatic sweep. OFF by default, and OFF means inert
  // exactly as for birthdays. The thresholds live in
  // Settings → Seller Reminders. See seller-reminders.js.
  { key: 'flag_seller_reminders', value: 'false', category: 'flags', label: 'Seller Booking Reminders (WhatsApp)', type: 'boolean' },
  // Price List Mapping — sister tool of the Lots → Price Import button.
  // When ON, a "Price List Mapping" item appears in the sidebar (under
  // Lots) and a quick-access "🗺 Price List Mapping" button shows up on
  // the Lots toolbar next to Price Import. When OFF, both surfaces are
  // hidden via the .feat-price-list-mapping CSS hide rule. Default ON
  // because most operators use the mapping flow; turning it OFF is for
  // installs that only ever generate prices from the original Praman
  // sheet without re-importing.
  { key: 'flag_price_list_mapping', value: 'true',  category: 'flags', label: 'Price List Mapping',           type: 'boolean' },
  // Print Selected Purchase — the purchase-side mirror PDF button on the
  // Sales tab toolbar. Default OFF because it only makes sense for the
  // ASP→ISP transfer flow; admins enable it explicitly when they need it.
  // The existing "ASP context" check (Kerala + e-Auction) stays as a
  // secondary gate on top of this flag.
  { key: 'flag_print_selected_purchase', value: 'false', category: 'flags', label: 'Print Selected Purchase (Sales tab)', type: 'boolean' },
  // Tally Purchase XML detail level — separate from the sales-side
  // `tally_detailed` flag so the user can toggle purchase / URD / debit
  // note vouchers independently. ON (default) emits one bill allocation
  // per lot ("ano/lotno/season") AND one inventory entry per lot. OFF
  // emits a single consolidated bill allocation ("ano/invno/season")
  // AND a single aggregate inventory entry. Same flag covers RD
  // purchase, URD purchase, and Debit Note vouchers.
  { key: 'tally_purchase_detailed', value: 'true', category: 'flags', label: 'Tally Purchase XML — Detailed (per-lot)', type: 'boolean' },
  // Purchase XML — leave <VOUCHERNUMBER> and <REFERENCE> EMPTY on the purchase
  // vouchers so the operator types them in Tally after the import. Everything
  // else about the voucher is unchanged, and the per-lot bill allocations keep
  // their own <ano>/<lot>/<season> refs. OFF (default) keeps the generated
  // numbers exactly as they are today.
  //
  // RD (registered dealer) and URD (agriculturist) are SEPARATE toggles: the
  // two vouchers post to different books and a site commonly hand-numbers one
  // series while keeping the other generated. They were a single flag until
  // this revision — see the carry-over migration in initCompanySettings().
  { key: 'tally_purchase_manual_voucherno_rd',  value: 'false', category: 'flags', label: 'Purchase XML (RD / Dealer) — Blank Voucher No / Reference (type in Tally)',      type: 'boolean' },
  { key: 'tally_purchase_manual_voucherno_urd', value: 'false', category: 'flags', label: 'Purchase XML (URD / Planter) — Blank Voucher No / Reference (type in Tally)',    type: 'boolean' },
  // Set Buyer Code bulk action on the Lots tab — when ON, a "👤 Set
  // Buyer Code" button appears next to "🗑 Delete Selected" once a
  // lot is ticked, opening a modal where the operator picks a buyer
  // code and applies it to every selected lot (with buyer / buyer1 /
  // sale auto-filled from the buyers master). Default OFF so the
  // button only appears when an admin explicitly enables it.
  { key: 'flag_bulk_set_buyer_code', value: 'false', category: 'flags', label: 'Bulk Set Buyer Code (Lots tab)', type: 'boolean' },
  // Dummy seller details on the Lots tab — when ON, a "🎭 Dummy Details"
  // button appears alongside the other bulk actions once a lot is ticked.
  // It sets a stand-in name / phone / CR / grade on the selection, which
  // then prints INSTEAD of the real values on the e-Auction (Spices Board)
  // CSV and Form C — and on nothing else. Default OFF.
  { key: 'flag_lot_dummy_details', value: 'false', category: 'flags', label: 'Alternate Seller (Lots tab → e-Auction CSV / Form C)', type: 'boolean' },
  // SHOW THE CONTROLS — a different question from "is the feature on", and
  // the two must not be conflated.
  //
  // flag_lot_dummy_details above decides whether a mask PRINTS: with it off
  // the e-Auction CSV and Form C revert to the real seller (see
  // sellerIdentity in spice-board-reports.js). That is right for an admin
  // retiring the feature, and wrong for the far commoner "I have finished
  // staging, hide the clutter" — which must change nothing the regulator
  // receives.
  //
  // So this one, and only this one, drives the 🎭 button, the Lots
  // alternate-seller filter, the bulk dialog and the ALT badge. Turning it
  // off leaves every stored mask printing exactly as before.
  // Default ON, and a MISSING key reads as ON, so an install that has never
  // reseeded keeps the controls it already had.
  { key: 'flag_alt_seller_controls', value: 'true', category: 'flags', label: 'Alternate Seller — show the controls (🎭 button, filter, ALT badge)', type: 'boolean' },
  // Price Entry's "⚡ Generate All Documents" — the one-click run that raises
  // sales invoices, purchases, bills of supply and debit notes for a whole
  // trade in a single pass. Default ON, unlike the other button flags here:
  // this one is NOT a new surface being introduced behind a switch, it is
  // existing behaviour being made optional, and defaulting it OFF would take
  // a working button away from every install on upgrade. Sites that want
  // documents raised per-tab instead turn it off. The switch also gates the
  // POST that does the work — see generate-transactions in server.js —
  // because a flag that only hides a button leaves the batch runner reachable.
  { key: 'flag_generate_all_docs', value: 'true', category: 'flags', label: 'Generate All Documents (Price Entry one-click run)', type: 'boolean' },
  // Auction Manager — an optional screen of its own, surfaced in the sidebar
  // when ON and hidden entirely (via .feat-auction-manager) when OFF.
  // Default OFF so it only appears where an admin asks for it.
  //
  // NOT the Auction Desk. The desk is the document hub and is gated by the
  // `auction_desk` ROLE capability in ROLE_PERMISSIONS (manager/admin), which
  // this flag does not touch — the two screens are independent.
  { key: 'flag_auction_manager', value: 'false', category: 'flags', label: 'Auction Manager (screen)', type: 'boolean' },
  // Auction Desk — the document hub, now on a switch of its own so the two
  // "one trade, one screen" views can be turned on independently of each
  // other. It is an EXISTING screen (and the default landing screen), so it
  // defaults ON for the same reason flag_insights does: an upgrade must not
  // silently take a screen away, least of all the one people land on.
  //
  // This flag is ON TOP OF the `auction_desk` ROLE capability in
  // ROLE_PERMISSIONS (manager/admin), not a replacement for it — the flag
  // says the install has the screen, the capability says this user may see
  // it, and both must hold. Turning it off also retires the "Back to
  // Auction Desk" pill, so nothing can route to a screen that isn't there.
  { key: 'flag_auction_desk',    value: 'true',  category: 'flags', label: 'Auction Desk (screen)',    type: 'boolean' },
  // Insights is an EXISTING screen being put behind a switch, so it defaults
  // ON — an upgrade must not silently take a screen away. Operators who
  // don't use it turn it off here. (Contrast flag_auction_manager above,
  // a NEW screen that defaults off and is opted into.)
  { key: 'flag_insights',        value: 'true',  category: 'flags', label: 'Insights (screen)',        type: 'boolean' },
  // Per-Auction Breakdown — same story as flag_insights: an existing screen
  // put behind a switch, so it defaults ON. Hides only the SCREEN; the
  // /api/stats payload it reads is shared with the Dashboard and is
  // deliberately NOT gated, or turning this off would empty the dashboard too.
  { key: 'flag_pertrade_breakdown', value: 'true', category: 'flags', label: 'Per-Auction Breakdown (screen)', type: 'boolean' },

  // Bills of Supply — which document the tab works with: the agriculturist
  // Purchase Bill (Bill of Supply) or the Commission Bill. Picks the bulk +
  // per-row actions to match:
  //   ON  (Purchase Bill)   → toolbar shows "🖨 Print Selected"; each row's
  //                           Actions column shows the PDF (View/Print) icon
  //                           for the Bill of Supply purchase bill.
  //   OFF (Commission Bill) → toolbar shows "🧾 Commission Bill Selected";
  //                           the PDF icon is hidden and replaced by a
  //                           Commission-Bill download icon on each row.
  // Default ON so the standard Bill of Supply purchase-bill flow is the
  // out-of-the-box behaviour; admins switch to commission bills explicitly.
  { key: 'flag_bos_purchase_bill', value: 'true', category: 'flags', label: 'Bills of Supply: Purchase Bill (off = Commission Bill)', type: 'boolean' },

  // ── LOT-WISE DOCUMENT MODE ────────────────────────────────────────
  // Chooses the GRANULARITY of a generated document, per module:
  //
  //   OFF (default) — SELLER-WISE. One document per seller per trade,
  //                   carrying every one of that seller's lots as line
  //                   items. This is the historical behaviour and is what
  //                   every already-generated document is.
  //   ON            — LOT-WISE. One document per LOT, each taking its own
  //                   number from the trade's series. The Generate modal
  //                   lists lots instead of sellers.
  //
  // These are generation-time switches only: flipping one never rewrites,
  // renumbers or reinterprets an existing document. Each row records the
  // mode it was created in (a non-empty `lot_no` column), so reprints and
  // reports stay correct across a toggle in either direction — a trade
  // invoiced seller-wise last month still reprints seller-wise after the
  // flag goes on.
  //
  // Deliberately four independent flags rather than one master switch, so
  // a site can adopt lot-wise one module at a time and roll a single
  // module back without disturbing the other three.
  { key: 'flag_lotwise_purchase',   value: 'false', category: 'flags', label: 'Lot-wise Purchase Invoices (off = Seller-wise)',   type: 'boolean' },
  { key: 'flag_lotwise_bills',      value: 'false', category: 'flags', label: 'Lot-wise Bills of Supply (off = Seller-wise)',     type: 'boolean' },
  { key: 'flag_lotwise_dn_planter', value: 'false', category: 'flags', label: 'Lot-wise Debit Notes — Planter (off = Seller-wise)', type: 'boolean' },

  // Price Check tab + transaction gate. When ON the operator gets the
  // Reports → Price Check tab, the gate banner, and a hard server-side
  // block on Calculate / Invoice / Purchase / Bill / Debit-Note
  // generation until verify clears for the active auction. When OFF
  // the tab is hidden, buttons are never disabled, and the gate is a
  // no-op (writes still happen). Default OFF so existing installs are
  // unaffected on upgrade.
  { key: 'flag_price_check',     value: 'false', category: 'flags', label: 'Price Check + transaction gate',  type: 'boolean' },

  // Lot record-lock. When ON: any user with lot_write can lock ticked
  // lots (badge appears, row tints amber); admin-only unlock. Locked
  // lots reject edit/delete/calculate by non-admins and cascade-block
  // edits on dependent sales invoices / purchases / debit notes whose
  // lots are locked. When OFF: every lock UI surface disappears, the
  // lock/unlock endpoints refuse with 404, and lock state on existing
  // rows is ignored so legacy locked rows don't silently freeze.
  // Default OFF so existing installs are unaffected on upgrade.
  { key: 'flag_lot_lock',        value: 'false', category: 'flags', label: 'Lot record lock',                 type: 'boolean' },

  // Reserved price — when ON, the Reserved Price input appears in Lot
  // Entry (desktop + mobile). User types the value per-lot; no auto-
  // increment (the field flows into column L of the e-Auction Spices
  // Board CSV). When OFF the input is hidden everywhere; the database
  // column always exists so toggling on later doesn't lose data.
  { key: 'flag_reserved_price',  value: 'false', category: 'flags', label: 'Reserved Price (Lot Entry)',      type: 'boolean' },
  // Immediate Payment + Reserve this Lot — the two Lot Entry checkboxes
  // (desktop + mobile). When OFF both controls are hidden everywhere; the
  // lots.immediate_payment / lots.reserved columns always exist so toggling
  // on later doesn't lose data, and existing reserved lots still render.
  { key: 'flag_immediate_reserve', value: 'false', category: 'flags', label: 'Immediate Payment & Reserve Lot (Lot Entry)', type: 'boolean' },

  // GODOWN UTILITY — storage service offered alongside the auction. When ON,
  // Lot Entry (desktop + mobile) grows a two-way Entry Type choice: "Book for
  // auction" (the normal path) or "Godown storage only". A godown entry is a
  // real receipt of goods — seller, bags, weight, branch — but it was never
  // put up for sale, so it numbers itself out of its own G-series
  // (godown_lot_prefix) instead of the trade's lot allocation, and every
  // money/statutory reader skips it the way it skips a reserved lot. The
  // Godown Register (Reports -> Registers) is where those rows are counted.
  // When OFF the choice is hidden everywhere and every entry is a booking;
  // the lots.godown column always exists, so rows recorded while it was on
  // keep their identity (and stay out of the auction) after it is switched
  // off. Default OFF so existing installs are unaffected on upgrade.
  { key: 'flag_godown',          value: 'false', category: 'flags', label: 'Godown Utility (Lot Entry)',      type: 'boolean' },

  // DELIVERY CHALLAN — the gate-pass printed when goods physically leave, from
  // Lot Entry's recent-entries panel over the lots the operator has ticked.
  // It is not an invoice and carries no tax: a vehicle, a rate, a bag count
  // and a serial number. Default ON because it is a print button on a panel
  // the operator is already using — nothing is created or numbered until it
  // is clicked, so an install that does not issue challans simply never
  // presses it (and can switch it off here).
  { key: 'flag_delivery_chalan', value: 'true',  category: 'flags', label: 'Delivery Challan (Lot Entry)',    type: 'boolean' },

  // TAN (Tax Deduction & Collection Account No) on sellers + buyers. When ON,
  // a TAN input shows in the Seller and Buyer add/edit forms and the value is
  // saved to traders.tan / buyers.tan. When OFF the input is hidden; the DB
  // column always exists so toggling on later doesn't lose data. Default OFF.
  { key: 'flag_tan',             value: 'false', category: 'flags', label: 'TAN field (Sellers + Buyers)',    type: 'boolean' },

  // Validate entered lots before price import — when ON, the "Validate
  // Lots" button shows in Lot Entry and price import is blocked until the
  // trade's entered lots are validated (no duplicate lots, every lot has a
  // seller; missing GSTIN/bank/PAN/phone are acknowledge-able warnings).
  // When OFF the button is hidden and the server-side import gate is a
  // no-op. Default OFF so existing installs are unaffected on upgrade.
  { key: 'flag_lot_validation',  value: 'false', category: 'flags', label: 'Validate lots before price import', type: 'boolean' },

  // Proforma sales invoices — the two-step "draft then raise" flow. When ON,
  // the Generate Invoice / Generate All modals grow a Document Type selector
  // (Original vs Proforma), proforma drafts get their own number series, the
  // Sales list gains an Original/Proforma/All filter plus the ⬆ Raise Original
  // action, and drafts are excluded from every statutory/analytical reader.
  // When OFF the app follows the OLD flow: every generated sales invoice is an
  // original tax invoice, no draft UI is shown anywhere, and the server refuses
  // proforma writes (403) + the raise-original endpoint (404). Existing
  // is_proforma rows stay in the DB and remain excluded from GST/Tally/reports
  // by the COALESCE(is_proforma,0)=0 filters, which are NOT flag-dependent — so
  // toggling off never leaks a draft into statutory output, and toggling back on
  // restores the drafts untouched. Default OFF so existing installs are
  // unaffected on upgrade.
  { key: 'flag_proforma_invoice', value: 'false', category: 'flags', label: 'Proforma Sales Invoice (draft → raise original)', type: 'boolean' },

  // ── CHECKLIST COLUMNS ──────────────────────────────────────
  // The post-auction verification sheet is LOT | DUMMY | BUYER | BAGS | QTY |
  // SALE, but not every desk wants all six: some read it against their own
  // pricing notes and need the DUMMY tag, others only care who took the lot
  // and find the extra column noise. These two switches drop a column from the
  // sheet, and BOTH formats honour them — the XLSX (exportChecklist) and the
  // PDF (exports-pdf's COLS.checklist) read the same keys, so the printed sheet
  // and the spreadsheet can never disagree about their columns.
  //
  // Default ON for both, because the sheet has always carried them: an existing
  // install upgrades to exactly the Checklist it prints today. Turning both off
  // still leaves LOT | BAGS | QTY | SALE — the lot and its figures are the
  // point of the sheet and are never dropped.
  { key: 'checklist_show_dummy', value: 'true', category: 'flags', label: 'Checklist: Alternate Code column', type: 'boolean' },
  { key: 'checklist_show_buyer', value: 'true', category: 'flags', label: 'Checklist: Buyer column', type: 'boolean' },

  // ── THARAI LIST: WHICH CODE THE BUYER COLUMN CARRIES ───────
  // The Tharai List totals bags and kilos per BUYER — INTER on one side,
  // LOCAL on the other. Which identifier names those rows is a house habit:
  // most desks read it by the buyer code stamped at price entry, but a desk
  // that prices against its own dummy tags wants the same totals grouped by
  // DUMMY CODE (lots.dummy_code) instead, so the sheet lines up with the notes
  // they are checking it against.
  //
  // Both bases are always available — this only picks the DEFAULT. A caller
  // can override per download with ?by=code / ?by=dummy on the export route.
  //
  // Default OFF (buyer code), so an existing install prints the sheet it
  // prints today. Both renderings come from the one tharaiListData(), so the
  // XLSX and the PDF can never disagree about which basis they used, and the
  // bag reconciliation (INTER + LOCAL + WD == the trade's bags) holds either
  // way — the grouping key changes, the lots counted do not.
  { key: 'tharai_dummy_code', value: 'false', category: 'flags', label: 'Tharai List: group by Alternate Code (not Buyer Code)', type: 'boolean' },

  // ── BACKUPS ────────────────────────────────────────────────
  // Per-install database backup settings. The scheduler is driven by
  // backup_auto_enabled + backup_interval_hours; the keep-count caps
  // how many .db.gz snapshots are retained on disk (older are pruned).
  // Manual snapshots can always be triggered via POST /api/system/backup-now
  // regardless of these flags.
  { key: 'backup_auto_enabled',   value: 'false', category: 'backups', label: 'Auto-backup enabled',         type: 'boolean' },
  { key: 'backup_interval_hours', value: '24',    category: 'backups', label: 'Auto-backup interval (hours)', type: 'number'  },
  { key: 'backup_keep_count',     value: '14',    category: 'backups', label: 'Max snapshots to retain',     type: 'number'  },

  // ── LOT ENTRY DEFAULTS ──────────────────────────────────────
  { key: 'sample_weight',      value: '0',     category: 'lot_entry', label: 'Default Sample Weight (kg)',         type: 'number'  },
  // Per-lot sample rates behind the dashboard trade-snapshot Stock tile:
  //   Stock = (lots × Sample Collection) − (lots × Free Sample).
  { key: 'sample_collection',  value: '0',     category: 'lot_entry', label: 'Default Sample Collection (kg)',     type: 'number'  },
  { key: 'free_sample',        value: '0',     category: 'lot_entry', label: 'Default Free Sample (kg)',           type: 'number'  },
  // Per-bag empty gunny weight. When > 0, Lot Entry surfaces the
  // "Weight w/ Gunny" + "Gunny Weight" fields and derives net weight as
  // weight_with_gunny − (bags × this value). 0/blank keeps the classic
  // direct net-weight entry.
  { key: 'default_gunny_weight', value: '0',   category: 'lot_entry', label: 'Default Gunny Weight (kg)',          type: 'number'  },
  // When ON, the mobile operator picks the Gunny Wt/Bag per lot (editable,
  // carried forward to consecutive lots, and stored on the lot so editing
  // reuses the saved value). When OFF, the global Default Gunny Weight above
  // is used for every lot.
  { key: 'user_gunny_weight',  value: 'false', category: 'lot_entry', label: 'User-driven Gunny Wt/Bag (mobile)',   type: 'boolean' },
  { key: 'show_moisture',      value: 'false', category: 'lot_entry', label: 'Show Moisture Column',               type: 'boolean' },
  { key: 'default_litre',      value: '',      category: 'lot_entry', label: 'Default Litre Weight',               type: 'text'    },
  // Pre-fills Moisture % on each new lot (desktop + mobile), like
  // default_litre. Blank = the box starts empty. Only shows when
  // show_moisture is on; with moisture_options set it pre-selects that value.
  { key: 'default_moisture',   value: '',      category: 'lot_entry', label: 'Default Moisture %',                 type: 'text'    },
  // Litre Weight / Moisture as a PICK LIST instead of a free-typed box.
  // Blank (the default) leaves both fields exactly as they were — a typed
  // number — so no existing install changes behaviour on upgrade. Fill one
  // in and that field turns into a dropdown on Lot Entry (desktop + mobile,
  // including the mobile Edit Lot sheet).
  //
  // Value format, in either field: values separated by commas or newlines,
  // and/or a RANGE written "min-max:step" (step optional, defaults to 1):
  //   310-600:10            → 310, 320, … 600   (the litre range in use here)
  //   6.1-7.5:0.1           → 6.1, 6.2, … 7.5   (the moisture range)
  //   310-600:10, 620, 650  → a range plus loose extras
  // Decimal places follow the numbers you type, so "6.1-7.5:0.1" lists one
  // decimal. A value already saved on a lot but missing from the list is
  // still shown when that lot is opened for edit — the list restricts what
  // can be picked, it never rewrites what was recorded.
  { key: 'litre_options',      value: '',      category: 'lot_entry', label: 'Litre Weight Dropdown Values',       type: 'text'    },
  { key: 'moisture_options',   value: '',      category: 'lot_entry', label: 'Moisture Dropdown Values',           type: 'text'    },
  { key: 'default_crop_type',  value: '',      category: 'lot_entry', label: 'Default Crop Type',                  type: 'text'    },
  // Crop Receipt No on the mobile Lot Entry form. When ON the CROP RCPT field
  // is shown; the first lot seeds from "Starting Crop Receipt No" (or the next
  // number after the highest already recorded), and each subsequent lot
  // auto-increments (+1, preserving zero-pad width). TEXT so leading zeros
  // like "01208" survive.
  { key: 'show_crop_receipt',     value: 'false', category: 'lot_entry', label: 'Show Crop Receipt No (mobile Lot Entry)', type: 'boolean' },
  { key: 'crop_receipt_start_no', value: '',      category: 'lot_entry', label: 'Starting Crop Receipt No',               type: 'text'    },
  // Seller field placement on the Lot Entry form (mobile + desktop). OFF =
  // seller search sits at the TOP of the form (default); ON = it drops below
  // the "Reserve this lot" section.
  { key: 'lot_entry_seller_at_bottom', value: 'false', category: 'lot_entry', label: 'Seller field at bottom of Lot Entry', type: 'boolean' },
  // Lot-number prefix for godown-only entries (flag_godown). Godown rows are
  // numbered <prefix><n> per trade — G001, G002 … — deliberately outside the
  // auction's allocated ranges, so storing goods never consumes a lot number
  // that a bidder could have bought. Blank falls back to 'G'.
  { key: 'godown_lot_prefix',    value: 'G',     category: 'lot_entry', label: 'Godown Entry Lot Prefix (e.g. G -> G001)', type: 'text' },
  // Per-field visibility for the auto-calculated (read-only) weight fields on
  // the mobile Lot Entry form. Both default ON.
  { key: 'mobile_show_sample_field', value: 'true', category: 'lot_entry', label: 'Mobile Lot Entry: show Sample field', type: 'boolean' },
  { key: 'mobile_show_gross_field',  value: 'true', category: 'lot_entry', label: 'Mobile Lot Entry: show Gross field',  type: 'boolean' },
  // Lot Receipt columns — the operator decides which columns print on the
  // lot receipt slip (both Full and Compact formats). Lot# always prints;
  // everything else is toggled here. Moisture is driven by "Show Moisture
  // Column" above so it isn't duplicated.
  { key: 'lot_receipt_show_grade',  value: 'false', category: 'lot_entry', label: 'Lot Receipt: Grade column',     type: 'boolean' },
  { key: 'lot_receipt_show_bags',   value: 'true',  category: 'lot_entry', label: 'Lot Receipt: Bags column',      type: 'boolean' },
  { key: 'lot_receipt_show_litre',  value: 'false', category: 'lot_entry', label: 'Lot Receipt: Litre column',     type: 'boolean' },
  { key: 'lot_receipt_show_net',    value: 'true',  category: 'lot_entry', label: 'Lot Receipt: Net Wt column',    type: 'boolean' },
  { key: 'lot_receipt_show_sample', value: 'true',  category: 'lot_entry', label: 'Lot Receipt: Sample Wt column', type: 'boolean' },
  { key: 'lot_receipt_show_gross',  value: 'true',  category: 'lot_entry', label: 'Lot Receipt: Gross Wt column',  type: 'boolean' },
  { key: 'lot_receipt_show_crpt',   value: 'false', category: 'lot_entry', label: 'Lot Receipt: Crop Receipt column', type: 'boolean' },
  // Moisture on the receipt used to piggyback on `show_moisture`, the Lot
  // Entry FIELD toggle — so an operator who captured moisture was forced to
  // print it. Now its own column switch like every sibling above. Seeded
  // from show_moisture on upgrade (see initCompanySettings) so no install
  // silently gains or loses the column.
  { key: 'lot_receipt_show_moisture', value: 'false', category: 'lot_entry', label: 'Lot Receipt: Moisture column', type: 'boolean' },
  // How the receipt's footer totals are laid out. Both styles carry exactly
  // the same figures — only the arrangement differs, and which one reads
  // better depends on the roll width and on the operator's eye:
  //   inline  — one wrapped line:  13 lot(s) | 66 Bag | Qty: 2930.800 kg | …
  //   stacked — label left / value right, one figure per line:
  //               24 lot(s)
  //               Total Bags            152
  //               Total Net     7004.900 kg
  // 'inline' is the default because it is what the desktop slip and the PDF
  // receipt already printed; 'stacked' is what the thermal ESC/POS path used,
  // and it is easier to read at a glance on a narrow roll.
  { key: 'lot_receipt_totals_style', value: 'inline', category: 'lot_entry', label: 'Lot Receipt: Totals layout (inline | stacked)', type: 'text' },
  // Mobile Lot Entry permissions. Both are UI gates on the operator's own
  // lots in the PWA ("My Lots"): edit shows the ✎ button, delete shows the
  // 🗑 row button AND the "Delete Selected" bulk action. They used to be one
  // switch (`edit_enabled` gated both) — split so a depot can be allowed to
  // correct a lot without being able to remove it.
  { key: 'edit_enabled',       value: 'false', category: 'lot_entry', label: 'Allow Lot Edits (non-admin)',        type: 'boolean' },
  { key: 'delete_enabled',     value: 'false', category: 'lot_entry', label: 'Allow Lot Deletes (non-admin)',      type: 'boolean' },
  { key: 'edit_timeout_sec',   value: '0',     category: 'lot_entry', label: 'Edit Timeout (sec; 0 = no limit)',    type: 'number'  },
  { key: 'lot_receipt_format', value: '',      category: 'lot_entry', label: 'Lot Receipt Format (compact|detailed)', type: 'text' },

  // ── DELIVERY CHALLAN (flag_delivery_chalan) ────────────────────────
  //
  // The printed document is "Form GST Delivery Challan", reproduced from the
  // customer's own stationery. Almost every line on it is the same on every
  // challan the office issues, so it lives here rather than being re-typed:
  // only the lorry, the rate, the bag count and the receiver change on the
  // day, and those are asked for at print time (pre-filled from these).
  //
  // The SERIAL is kept here, install-wide and NOT per trade, because a
  // challan is a gate pass: the book runs continuously through the year
  // whichever trade the goods came off, and a per-trade counter would
  // re-issue number 1 every auction. `chalan_next_no` is the number the NEXT
  // challan will carry; printing one advances it
  // (POST /api/delivery-chalan/claim-no), so two operators printing at the
  // same moment cannot be handed the same serial. Prefix and suffix wrap it
  // without being part of the counter — "RNS-" + 195 + "/26-27". Set the
  // number once at go-live to continue the paper book they already have.
  { key: 'chalan_next_no',   value: '1',  category: 'lot_entry', label: 'Delivery Challan: Next Serial No', type: 'number' },
  { key: 'chalan_prefix',    value: '',   category: 'lot_entry', label: 'Delivery Challan: Serial Prefix (e.g. RNS-)', type: 'text' },
  { key: 'chalan_suffix',    value: '',   category: 'lot_entry', label: 'Delivery Challan: Serial Suffix (e.g. /26-27)', type: 'text' },
  // Printed UNDER the company name, in place of the registered address. This
  // is the FALLBACK: the address actually used is the one on the BRANCH the
  // lots came from (Settings - Branches - "Branch N Address"), because a
  // consignment leaves a particular collection centre, not the firm in
  // general. This fills in for a branch with no address of its own, and
  // blank falls back again to the company's registered address.
  { key: 'chalan_heading',   value: '',   category: 'lot_entry',
    label: 'Delivery Challan: Fallback heading (used when the branch has none)', type: 'text' },
  { key: 'chalan_address',   value: '',   category: 'lot_entry',
    label: 'Delivery Challan: Fallback address block (used when the branch has none)', type: 'textarea' },
  // The consignment box, top right of the form.
  { key: 'chalan_transport_mode', value: 'By Road', category: 'lot_entry', label: 'Delivery Challan: Mode of Transport', type: 'text' },
  { key: 'chalan_place_of_supply', value: '', category: 'lot_entry', label: 'Delivery Challan: Place of Supply', type: 'text' },
  { key: 'chalan_veh_no',    value: '',   category: 'lot_entry', label: 'Delivery Challan: Default Vehicle No', type: 'text' },
  { key: 'chalan_rate',      value: '',   category: 'lot_entry', label: 'Delivery Challan: Default Rate (per kg)', type: 'number' },
  // "Details of Receiver" — who the goods are going TO. Usually the same
  // destination every time (the firm's own building, on a branch transfer),
  // so it is held here and pre-filled into the print form where it can be
  // changed for a one-off.
  { key: 'chalan_receiver_name',    value: '', category: 'lot_entry', label: 'Delivery Challan: Receiver Name', type: 'text' },
  { key: 'chalan_receiver_address', value: '', category: 'lot_entry',
    label: 'Delivery Challan: Receiver Address (one line each)', type: 'textarea' },
  { key: 'chalan_receiver_state',   value: '', category: 'lot_entry', label: 'Delivery Challan: Receiver State', type: 'text' },
  { key: 'chalan_receiver_code',    value: '', category: 'lot_entry', label: 'Delivery Challan: Receiver State Code', type: 'text' },
  { key: 'chalan_receiver_gstin',   value: '', category: 'lot_entry', label: 'Delivery Challan: Receiver GSTIN', type: 'text' },
  // The goods line's description. The HSN beside it is NOT a challan setting:
  // it reads `hsn_cardamom` (Settings - HSN), the canonical box every other
  // document already quotes — see the "one config, one box" rule.
  { key: 'chalan_goods_desc', value: 'CARDAMOM', category: 'lot_entry', label: 'Delivery Challan: Description of Goods (Cardamom)', type: 'text' },
  // The OTHER thing that travels on a challan: empty gunny going back to the
  // branch the cardamom came from. Same form, different goods — so it reads
  // the gunny HSN (`hsn_gunny`), is counted in BAGS at the per-bag
  // `gunny_rate` from Settings - Rates, and carries no sample line at all.
  { key: 'chalan_gunny_desc', value: 'GUNNY', category: 'lot_entry', label: 'Delivery Challan: Description of Goods (Gunny)', type: 'text' },
  // Kilos of sample PER LOT on a Spices Board challan. A different figure
  // from the one the Commission Bill deducts (`sb_refund` +
  // `sb_trader_sample`): that is what comes off the seller, while this is
  // what physically goes to the Board's auction centre. Blank falls back to
  // the bill's pair, which is what the challan used before this existed.
  { key: 'chalan_sb_sample_kg', value: '1.5', category: 'lot_entry',
    label: 'Delivery Challan: Sample per lot to Spices Board (kg)', type: 'number' },
  // Printed verbatim in the Remarks and Terms boxes at the foot.
  { key: 'chalan_remarks',   value: 'Auction Sample Not for Sales, Only for Auction Purpose',
    category: 'lot_entry', label: 'Delivery Challan: Remarks (Cardamom)', type: 'text' },
  // Remarks are PER GOODS TYPE. The cardamom one declares the auction samples
  // riding along; a gunny challan carries no samples, so repeating that line
  // on it would be a false statement on a GST document. Blank prints no
  // Remarks row at all.
  { key: 'chalan_gunny_remarks', value: '', category: 'lot_entry', label: 'Delivery Challan: Remarks (Gunny)', type: 'text' },

  { key: 'chalan_terms',     value: '',   category: 'lot_entry',
    label: 'Delivery Challan: Terms & Condition', type: 'textarea' },
  // Physical paper width of the lot-receipt slip, in millimetres. Thermal
  // receipt printers come in fixed roll widths (e.g. the HOP-HL58 is a 58mm
  // roll, common alternatives are 80mm and 76mm). When blank / 0 the slip
  // uses its built-in default page size (80mm for the compact slip, ~63mm
  // for the mobile thermal PDF) — which on a narrower 58mm printer overflows
  // the paper and the driver silently scales the slip onto an A4 sheet. Set
  // this to the printer's roll width (58 for the HOP-HL58) so both the
  // desktop print @page size and the mobile receipt PDF match the paper.
  // Height is always automatic — receipts grow down the continuous roll.
  { key: 'lot_receipt_width_mm', value: '',    category: 'lot_entry', label: 'Lot Receipt Paper Width (mm; blank = default. e.g. 58 for HOP-HL58 thermal)', type: 'number' },
  // The admin-designated default trade (auction id). Set via the ⭐ on the
  // Auctions tab; the mobile app pre-selects + highlights it. Hidden from
  // the Settings UI (see HIDDEN_SETTING_KEYS); blank = no default.
  { key: 'default_auction_id', value: '',      category: 'lot_entry', label: 'Default Trade (auction id)', type: 'text' },

  // ── BOOKING ALERTS (grade-2 concentration) ─────────────────
  // When grade-2 booked weight crosses `threshold_pct` of the TOTAL weight
  // booked so far in an auction, the depot manager gets a soft alert; any
  // further grade-2 booking after that escalates to the immediate superior.
  // Each level fires at most once per auction. See grade2-alerts.js for the
  // evaluation logic and POST /api/lots for the hook point.
  { key: 'grade2_alert_enabled',       value: 'false', category: 'alerts', label: 'Enable Grade-2 Booking Alerts',          type: 'boolean' },
  { key: 'grade2_alert_threshold_pct', value: '25',    category: 'alerts', label: 'Grade-2 Threshold (% of booked weight)', type: 'number'  },
  // Noise guard: don't evaluate until at least this many lots are booked, so
  // the very first grade-2 lot doesn't read as 100%. 0 = evaluate from lot 1.
  { key: 'grade2_alert_min_lots',      value: '4',     category: 'alerts', label: 'Minimum Lots Before Alerting',          type: 'number'  },
  // Depot manager — notified first (soft alert).
  { key: 'grade2_manager_name',        value: '',      category: 'alerts', label: 'Depot Manager — Name',                  type: 'text' },
  { key: 'grade2_manager_whatsapp',    value: '',      category: 'alerts', label: 'Depot Manager — WhatsApp (with country code)', type: 'text' },
  { key: 'grade2_manager_email',       value: '',      category: 'alerts', label: 'Depot Manager — Email',                 type: 'text' },
  // Immediate superior — notified on escalation.
  { key: 'grade2_superior_name',       value: '',      category: 'alerts', label: 'Immediate Superior — Name',             type: 'text' },
  { key: 'grade2_superior_whatsapp',   value: '',      category: 'alerts', label: 'Immediate Superior — WhatsApp (with country code)', type: 'text' },
  { key: 'grade2_superior_email',      value: '',      category: 'alerts', label: 'Immediate Superior — Email',            type: 'text' },

  // ── LOT-REASSIGN REQUEST ALERTS (mobile operator → admin) ──
  // When an operator requests a lot-range reassignment, a WhatsApp
  // template with Approve/Deny quick-reply buttons is sent to each
  // number below (comma-separated, with country code). Tapping a button
  // fires the Meta webhook, which approves/denies the request. Only
  // messages FROM one of these numbers are honoured.
  // Who actually moves the lots. OFF (default) = the request queue above:
  // the operator asks, an admin approves. ON = a mobile operator reassigns
  // straight away, with no request and no approval — the same server-side
  // safety rails still apply (a booked / reserved / entered / carried lot can
  // never move). Desk roles (manager, admin) are unaffected either way; this
  // only decides whether the PHONE can act on its own.
  { key: 'flag_mobile_reassign_direct', value: 'false', category: 'alerts', label: 'Reassign Requests — Let the mobile operator reassign directly (no admin approval)', type: 'boolean' },
  { key: 'reassign_alert_whatsapp',    value: '',      category: 'alerts', label: 'Reassign Requests — Admin WhatsApp number(s), comma-separated (with country code)', type: 'text' },
  { key: 'reassign_alert_tpl',         value: 'lot_reassign_approval', category: 'alerts', label: 'Reassign Requests — WhatsApp template name', type: 'text' },
  { key: 'reassign_alert_tpl_lang',    value: 'en',    category: 'alerts', label: 'Reassign Requests — WhatsApp template language code', type: 'text' },

  // ── BIRTHDAY GREETINGS ─────────────────────────────────────
  // Sellers carry `traders.dob`, buyers `buyers.dob`; both optional, and a
  // party without one is never greeted. The master switch is
  // `flag_birthday_greetings` in Feature Flags — these only shape a feature
  // that is already on. See birthday-greetings.js.
  { key: 'birthday_send_sellers', value: 'true',  category: 'birthdays', label: 'Greet Sellers', type: 'boolean' },
  { key: 'birthday_send_buyers',  value: 'true',  category: 'birthdays', label: 'Greet Buyers',  type: 'boolean' },
  // OFF = the Birthdays screen is a worklist and nothing leaves the app
  // until an operator presses Send. ON = the daily sweep sends by itself.
  { key: 'birthday_auto_send',    value: 'false', category: 'birthdays', label: 'Send automatically (no operator click)', type: 'boolean' },
  // Local hour the sweep may start at. It fires on the first tick at or
  // after this hour ON THE DAY ITSELF and never catches up a missed day.
  { key: 'birthday_send_hour',    value: '9',     category: 'birthdays', label: 'Auto-send from (hour, 0-23 local)', type: 'number' },
  // Blast guard. A bad DOB import (every row 01-01-1980) would otherwise
  // spend the whole 250-recipient/24h WhatsApp tier in one sweep and take
  // that day's invoice sends down with it.
  { key: 'birthday_max_per_day',  value: '50',    category: 'birthdays', label: 'Maximum greetings per day', type: 'number' },
  // A birthday greeting is unsolicited, so the contact's 24h service window
  // is shut and Meta will only deliver an APPROVED template. This one needs
  // exactly ONE body variable — the party's name. Meta classes greetings as
  // MARKETING, which is charged at the marketing rate, not the utility rate.
  { key: 'birthday_tpl',          value: 'birthday_greeting', category: 'birthdays', label: 'WhatsApp template name', type: 'text' },
  { key: 'birthday_tpl_lang',     value: 'en',    category: 'birthdays', label: 'WhatsApp template language code', type: 'text' },
  // Escape hatch for an account whose template is not approved yet: send the
  // wording below as a plain text message instead. It only reaches contacts
  // who messaged the business within the last 24h — everyone else fails.
  { key: 'birthday_free_text',    value: 'false', category: 'birthdays', label: 'Send as plain text instead of a template (only reaches contacts who messaged in the last 24h)', type: 'boolean' },
  // The wording. Tokens: {name} {first_name} {company}. Used verbatim for a
  // plain-text send; for a template send it is what the screen previews and
  // what the approved template body should say.
  { key: 'birthday_message',
    value: 'Dear {name}, wishing you a very happy birthday! \u{1F382} Warm regards, {company}',
    category: 'birthdays',
    label: 'Greeting wording (tokens: {name} {first_name} {company})',
    type: 'textarea' },

  // ── SELLER REMINDERS ───────────────────────────────────────
  // "You haven't booked with us in a while." The master switch is
  // `flag_seller_reminders` in Feature Flags; these shape who qualifies.
  //
  // The defaults are set from the live master (2026-09-30): 4,765 sellers,
  // of whom 1,682 have ever booked and 836 last booked 60+ days ago — but
  // 632 of those 836 came exactly ONCE. Auctions run about every 10 days,
  // so 60 days is roughly six missed trades. See seller-reminders.js for
  // the full breakdown and why each number is a separate knob.
  { key: 'reminder_after_days',   value: '60',  category: 'reminders', label: 'Remind after this many days without booking', type: 'number' },
  // Past this they have not lapsed, they have left — a message is cold
  // outreach rather than a nudge, and it is charged at the same rate.
  { key: 'reminder_until_days',   value: '180', category: 'reminders', label: 'Stop reminding after this many days (ignore sellers gone longer)', type: 'number' },
  // The most effective knob by far: 1 = everyone who ever booked (632 of
  // the 836 dormant sellers came exactly once); 2 = they came back at
  // least once; 4 = the regulars who really have lapsed (22 sellers).
  { key: 'reminder_min_auctions', value: '2',   category: 'reminders', label: 'Only sellers who booked at least this many auctions', type: 'number' },
  // Don't nag. Must comfortably exceed the auction cadence, or a seller
  // gets a second reminder before they have had a chance to act on the first.
  { key: 'reminder_cooldown_days', value: '45', category: 'reminders', label: 'Do not remind the same seller again within this many days', type: 'number' },
  // OFF by design. All 3,085 never-booked sellers on the live master were
  // created inside the same 60 days by one bulk import, so their
  // registration date says nothing about them — turning this on messages
  // the entire master tail on one morning.
  { key: 'reminder_include_never_booked', value: 'false', category: 'reminders', label: 'Also remind sellers who have NEVER booked (large — read the note above)', type: 'boolean' },
  { key: 'reminder_auto_send',    value: 'false', category: 'reminders', label: 'Send automatically (no operator click)', type: 'boolean' },
  { key: 'reminder_send_hour',    value: '10',  category: 'reminders', label: 'Auto-send from (hour, 0-23 local)', type: 'number' },
  // The blast guard. Unlike birthdays the backlog need not clear in a day —
  // a dormant seller is still dormant tomorrow — so this deliberately
  // drains the list a slice at a time.
  { key: 'reminder_max_per_day',  value: '50',  category: 'reminders', label: 'Maximum reminders per day', type: 'number' },
  // A reminder is unsolicited, so only an APPROVED template will be
  // delivered. This one takes THREE body variables, matching the default
  // wording below token for token: {{1}} seller name, {{2}} when they last
  // booked, {{3}} the next auction. Meta charges it at the MARKETING rate.
  { key: 'reminder_tpl',          value: 'seller_booking_reminder', category: 'reminders', label: 'WhatsApp template name. Its body needs THREE variables: {{1}} seller name, {{2}} when they last booked, {{3}} the next auction', type: 'text' },
  { key: 'reminder_tpl_lang',     value: 'en',  category: 'reminders', label: 'WhatsApp template language code', type: 'text' },
  { key: 'reminder_free_text',    value: 'false', category: 'reminders', label: 'Send as plain text instead of a template (only reaches sellers who messaged in the last 24h)', type: 'boolean' },
  { key: 'reminder_message',
    value: 'Dear {name}, we have not seen your lots since {last_booked}. Do send your produce for {next_auction}. Regards, {company}',
    category: 'reminders',
    label: 'Reminder wording. Tokens: {name} {first_name} {company} {last_booked} {days} {next_auction} {next_auction_no}. Keep {next_auction} after "for", not after "on" \u2014 with no auction scheduled it reads "our next auction".',
    type: 'textarea' },

  // ── LOGINS & SESSIONS ──────────────────────────────────────
  // `single_session` blocks a second sign-in while the same username is
  // already active anywhere (desktop or mobile). "Active" is judged by
  // `session_idle_minutes` — a session whose last request is older than
  // that no longer blocks, so a browser closed without logging out never
  // locks its own user out permanently. Admins can always clear a stuck
  // session immediately from Users → Sign out.
  { key: 'single_session',        value: 'true', category: 'security', label: 'Block a second login with the same username', type: 'boolean' },
  { key: 'session_idle_minutes',  value: '15',   category: 'security', label: 'Treat a session as inactive after (minutes)', type: 'number'  },
  // AUTO SIGN-OUT. Deliberately NOT the same knob as session_idle_minutes
  // above: that one decides when a stale session stops BLOCKING a re-login,
  // and it is a question about the username. This one signs a person out of
  // the screen in front of them, which is a question about an unattended
  // machine — a trade floor where anyone can walk up to a logged-in console.
  //
  // Idle means NO INTERACTION: the app polls in the background all day, so
  // "last request" would never go stale. The client reports real activity
  // (mouse, key, touch, tab focus) at most once a minute, the server stores
  // it on the session, and a session idle past this window is destroyed on
  // its next request. A warning counts down before it fires, so nobody loses
  // typing to it.
  //
  // 0 = never sign out, and that is the default: an install that never asked
  // for this must not start ejecting its operators on upgrade.
  { key: 'auto_logout_minutes',   value: '0',    category: 'security', label: 'Sign out after inactivity (minutes; 0 = never)', type: 'number'  },
  // ── Screensaver ───────────────────────────────────────────────────
  // The office machines sit on one screen all day — a priced lot grid, a
  // seller's bank details — in a room people walk through. The screensaver
  // covers that after a few quiet minutes and clears on the first key or
  // click.
  //
  // It is NOT the sign-out: auto_logout_minutes above still runs on its own
  // clock, and the sign-out warning draws OVER the screensaver (z-index 9999
  // against 9000) so a countdown can never be hidden behind it. Setting one
  // shorter than the other is fine and does the sensible thing either way.
  //
  // 0 = never, and that is the default: an install that never asked for this
  // must not start blanking screens on upgrade.
  { key: 'screensaver_minutes',   value: '0',    category: 'security', label: 'Screensaver after inactivity (minutes; 0 = never)', type: 'number'  },
  // Fireworks on the screensaver panel. On by default, but that costs an
  // install nothing: the screensaver itself is off until somebody sets the
  // minutes above, so nothing animates on an install that never asked.
  //
  // Switchable because this is taste, and because a machine driving a wall
  // display over remote desktop is better off with a still panel.
  { key: 'screensaver_fireworks', value: 'true', category: 'security', label: 'Screensaver: fireworks animation', type: 'boolean' },
  // Cross-notify concurrent admins: when an admin signs in while another
  // admin is already online, both are told. The one signing in sees it on
  // the login screen; the one already online gets a banner from the
  // /api/session-alerts poll.
  { key: 'admin_login_alert',     value: 'true', category: 'security', label: 'Notify admins when another admin signs in', type: 'boolean' },

  // ── SPICE BOARD REPORTS ────────────────────────────────────
  // Newline-separated list of Form-D "Place of auction" options. The
  // operator picks one from a dropdown when generating Form-D in the
  // Spice Board menu — that value overrides the branch-derived default.
  // Edit / add entries from Settings → Spice Board Reports (one place
  // per line; blank lines and surrounding whitespace are ignored).
  { key: 'formd_places',
    value: 'e-Auction Spices Park Puttady\ne-Auction Spices Board Bodinayakanur',
    category: 'spice_board',
    label: 'Form-D Place of Auction (one per line)',
    type: 'textarea' },

  // ── BUSINESS MODE ──────────────────────────────────────────
  // e-Auction only build. State is a dropdown: TAMIL NADU or KERALA.
  { key: 'business_mode',  value: 'e-Auction',  category: 'mode', label: 'Business Mode',  type: 'readonly' },
  { key: 'business_state', value: 'TAMIL NADU', category: 'mode', label: 'Business State', type: 'select'   },
  // Display-only date format. Stored in dd/mm/yyyy by default — the
  // canonical DB storage stays ISO yyyy-mm-dd regardless. Picking a
  // different value re-renders every date in the UI, exports, and PDFs.
  { key: 'date_format',    value: 'dd/mm/yyyy', category: 'mode', label: 'Date Format',    type: 'select'   },

  // ── SENSITIVE-FIELD MASKING (Business Mode → Privacy & Masking) ──
  // Mask bank account no., IFSC and phone wherever they're shown on
  // screen and on receipt/slip PDFs. Functional outputs — the bank
  // payment file, DBF, Tally XML and WhatsApp send targets — are NEVER
  // masked (they need the real values). Modes: none / last4 / last6 /
  // first4 / first6 / full (phone also offers first2last2).
  // mask_acct defaults to 'last4' because the lot-receipt renderer
  // already masked the seller account to last-4 unconditionally before
  // this setting existed; defaulting to 'none' would silently expose
  // full account numbers on upgrade. IFSC and phone were never masked,
  // so they default to 'none' (no change on upgrade — operator opts in).
  { key: 'mask_acct',  value: 'last4', category: 'mode', label: 'Mask Bank Account No.', type: 'select' },
  { key: 'mask_ifsc',  value: 'none',  category: 'mode', label: 'Mask IFSC Code',        type: 'select' },
  { key: 'mask_phone', value: 'none',  category: 'mode', label: 'Mask Phone Number',     type: 'select' },

  // ── INTEGRATIONS ───────────────────────────────────────────
  // GSTIN lookup. TWO providers are supported; `gst_api_provider` picks the
  // one the "Fetch from GSTIN" button calls, and each keeps its OWN key
  // (a key is issued by one provider and is meaningless to the other), so
  // switching back is just flipping this select — no re-typing.
  //
  //   gstincheck — sheet.gstincheck.co.in, key in the URL path. Credits carry
  //                a 1-YEAR expiry and the minimum purchase is 1,000.
  //   gstinapi   — www.gstinapi.in/v1, key in an x-api-key header. Credits do
  //                NOT expire, reports credits_remaining on every call, and
  //                answers with real HTTP codes (402 when out of credits).
  //
  // Default stays 'gstincheck' so an existing install keeps calling the
  // provider its key belongs to until someone deliberately switches.
  { key: 'gst_api_provider', value: 'gstincheck', category: 'integrations', label: 'GST Lookup Provider',        type: 'select' },
  { key: 'gst_api_key',    value: '', category: 'integrations', label: 'GST Lookup API Key (gstincheck.co.in)',   type: 'text' },
  { key: 'gst_api_key_gstinapi', value: '', category: 'integrations', label: 'GST Lookup API Key (gstinapi.in)',  type: 'text' },
  // Config-driven external link buttons shown in the top-right of the Lots
  // and To Tally screens. The button only appears when its URL has a value;
  // the optional label overrides the default "Open Link" caption.
  { key: 'link_lots_url',    value: '', category: 'integrations', label: 'Lots Screen — Top-right Link URL',       type: 'text' },
  { key: 'link_lots_label',  value: '', category: 'integrations', label: 'Lots Screen — Link Button Label',         type: 'text' },
  { key: 'link_tally_url',   value: '', category: 'integrations', label: 'To Tally Screen — Top-right Link URL',    type: 'text' },
  { key: 'link_tally_label', value: '', category: 'integrations', label: 'To Tally Screen — Link Button Label',     type: 'text' },
  // WhatsApp usage & billing. `wa_free_allowance` is Meta's free service-message
  // allowance per business phone number per month (1,000 at the time of writing) —
  // a SETTING, not a constant, because Meta has changed it before and nothing in
  // the API reports it. `wa_billing_url` overrides the Meta billing-hub deep link
  // the Recharge button opens (e.g. a reseller's own top-up page).
  // ── WHATSAPP COMPLIANCE ────────────────────────────────────
  // Added 2026-11-04 after Meta disabled this account for a breach of the
  // WhatsApp Business Terms of Acceptable Use. Every knob here is a RULE the
  // app had no concept of before — the guards that existed all concerned
  // Meta's throughput limits, which the app obeyed, rather than Meta's
  // permission rules, which it did not. See wa-compliance.js and
  // WHATSAPP-COMPLIANCE.md.
  //
  // `enforce` refuses a message the rules disallow. `warn` lets it go and
  // records what would have been refused, which is how an install sees its
  // own exposure before switching over — it is NOT a place to sit. `off`
  // restores the pre-ban behaviour and exists only for a support call.
  { key: 'wa_compliance_mode', value: 'enforce', category: 'wa_policy', label: 'WhatsApp policy rules', type: 'select' },
  // The panic switch. ON = nothing leaves over WhatsApp at all: no document,
  // no notice, no greeting, and both unattended sweeps return without
  // reading a party. This is what to turn on the moment Meta writes about
  // the account — a run started during a review is what turns a warning
  // into a disablement.
  { key: 'wa_sending_paused', value: 'false', category: 'wa_policy', label: 'PAUSE all WhatsApp sending (emergency stop)', type: 'boolean' },
  // One marketing message per contact per this many days, counted across
  // BOTH campaigns together. 30 is deliberate: a birthday is annual and a
  // dormant-seller reminder has a 45-day cooldown of its own, so a correctly
  // configured install never meets this ceiling — it is here to catch the
  // combination nobody checked, which is a seller getting a birthday wish
  // and a "we miss you" nudge in the same week.
  { key: 'wa_marketing_gap_days', value: '30', category: 'wa_policy', label: 'Minimum days between marketing messages to the same contact', type: 'number' },
  // Across ALL classes. A bulk run that sends one party their invoice, their
  // debit note and their payment notice in one morning is three messages,
  // and three is where a recipient starts reporting.
  { key: 'wa_max_per_contact_day', value: '3', category: 'wa_policy', label: 'Maximum WhatsApp messages to one contact per 24 hours', type: 'number' },
  // OFF, and it must stay off unless the consent genuinely exists on paper.
  // Turning it on treats every party already on the masters as having opted
  // in, which is precisely the assumption the account was disabled over. It
  // exists because an install that HAS collected written consent (a signed
  // registration form carrying a WhatsApp permission line) needs a way to
  // say so — and the basis box below is what makes that claim auditable.
  { key: 'wa_assume_legacy_optin', value: 'false', category: 'wa_policy', label: 'Treat existing sellers and buyers as already opted in (only with written consent on file)', type: 'boolean' },
  { key: 'wa_legacy_optin_basis', value: '', category: 'wa_policy', label: 'Where that consent is recorded (shown to Meta if the account is reviewed)', type: 'text' },
  // Meta's quality rating is the only warning a sender gets before
  // enforcement, and the whole lesson of the ban is that reading it late
  // costs the account. Both ON by default.
  { key: 'wa_stop_marketing_on_yellow', value: 'true', category: 'wa_policy', label: 'Pause greetings and reminders when Meta rates the number below green', type: 'boolean' },
  { key: 'wa_stop_all_on_red', value: 'true', category: 'wa_policy', label: 'Pause everything except replies when Meta rates the number RED', type: 'boolean' },
  // A number Meta has refused this many times in 90 days and never once
  // delivered to is wrong on the master, not unlucky. Each further attempt
  // is another mark against the sender.
  { key: 'wa_dead_number_fails', value: '3', category: 'wa_policy', label: 'Stop trying a number after this many refusals with no delivery ever', type: 'number' },

  { key: 'wa_free_allowance', value: '1000', category: 'integrations', label: 'WhatsApp Free Messages / Month', type: 'text' },
  { key: 'wa_billing_url',    value: '',     category: 'integrations', label: 'WhatsApp Recharge URL (override)', type: 'text' },

  // ── TALLY EXPORT ──────────────────────────────────────────
  // REMOVED tally toggles per spec: tally_optional, tally_dispatch_from,
  // tally_eway_enabled, tally_ship_to, tally_amazing_mode,
  // tally_state_code_amazing, tally_ainv_prefix.
  { key: 'tally_company_name', value: '', category: 'tally', label: 'Tally Company Name',                 type: 'text' },
  { key: 'tally_season',       value: '', category: 'tally', label: 'Season Suffix',                      type: 'text' },
  { key: 'tally_separator',    value: '', category: 'tally', label: 'Voucher Separator',                  type: 'text' },
  { key: 'tally_inv_prefix',   value: '', category: 'tally', label: 'Voucher Prefix',                     type: 'text' },
  { key: 'tally_state_code',   value: '', category: 'tally', label: 'Home GSTIN State Code (intra)',      type: 'text' },
  { key: 'tally_home_state',   value: '', category: 'tally', label: 'Home Place of Supply',               type: 'text' },
  { key: 'tally_urd_state',    value: '', category: 'tally', label: 'URD Purchase State (agriculturist)', type: 'text' },
  // Voucher type (VCHTYPE) for the purchase XML exports. Defaults to Tally's
  // built-in "Purchase"; set to a custom Tally voucher-type name (e.g.
  // "RD Purchase" / "URD Purchase") to import under that type instead.
  { key: 'tally_rd_purchase_vchtype',  value: 'Purchase', category: 'tally', label: 'RD Purchase Voucher Type (VCHTYPE)',  type: 'text' },
  { key: 'tally_urd_purchase_vchtype', value: 'Purchase', category: 'tally', label: 'URD Purchase Voucher Type (VCHTYPE)', type: 'text' },

  // Purchase-side party ledger-name suffixes. The purchase voucher, debit
  // note, and LEDGER master all derive the party name the same way (see
  // _rdPurchaseLedgerName / _urdPurchaseLedgerName in tally-xml.js), so these
  // MUST stay in sync — change them here, not in one place. The URD template
  // supports a {PAN} placeholder (replaced with the planter's PAN); when a
  // planter has no PAN on file, the RD suffix is used as the fallback.
  { key: 'tally_rd_ledger_suffix',  value: '-PURCHASE', category: 'tally', label: 'RD Party Ledger Suffix',           type: 'text' },
  { key: 'tally_urd_ledger_suffix', value: '-[{PAN}]',  category: 'tally', label: 'URD Party Ledger Suffix ({PAN})',  type: 'text' },

  // ── Voucher-REFERENCE tails ──────────────────────────────────────────
  // The trailing token welded onto a Tally voucher number / bill reference
  // AFTER the season, marking which series the document belongs to:
  //
  //     <doc no>/<season-short>/<tail>        e.g. "1748/26-27/URD"
  //
  // These used to be literals in tally-xml.js. Blank = no tail at all, so the
  // ref stops at the season ("1748/26-27"). A leading "/" is added for you —
  // enter just the token ("URD"), not "/URD".
  //
  // IMPORTANT: the value is part of the bill reference Tally ages against, so
  // changing it mid-season orphans every reference already sitting in Tally
  // under the old spelling. Change it at a season boundary.
  //
  // Defaults reproduce this build's existing output exactly: the URD PURCHASE
  // voucher carries no tail, while the debit notes keep their historical
  // URD (planter) / SE (dealer) tokens.
  { key: 'tally_urd_purchase_ref_suffix', value: '',    category: 'tally', label: 'URD Purchase Ref Tail (after season, e.g. "URD" — blank = none)', type: 'text' },
  // Leads the per-lot bill reference on the RD + URD purchase vouchers
  // (BILLALLOCATIONS NAME): blank → "14/093/26-27" (existing output); "A" →
  // "A14/093/26-27". Literal text, prepended as-is.
  { key: 'tally_purchase_bill_ref_prefix', value: '',   category: 'tally', label: 'Purchase Bill Ref Prefix — RD/URD (before the trade no, e.g. "A")', type: 'text' },
  { key: 'tally_dn_planter_ref_suffix',   value: 'URD', category: 'tally', label: 'Debit Note Ref Tail — Planter (after season)', type: 'text' },
  { key: 'tally_dn_dealer_ref_suffix',    value: 'SE',  category: 'tally', label: 'Debit Note Ref Tail — Dealer (after season)',  type: 'text' },

  // Mode toggles
  { key: 'tally_detailed',        value: 'false', category: 'tally', label: 'Detailed Inv (one inventory entry per lot)', type: 'boolean' },
  { key: 'tally_round_enabled',   value: 'false', category: 'tally', label: 'Round (Round On/Off ledger)',                 type: 'boolean' },
  { key: 'tally_tcs_enabled',     value: 'false', category: 'tally', label: 'TCS (apply on Sales when applicable)',        type: 'boolean' },
  { key: 'tally_tds_enabled',     value: 'false', category: 'tally', label: 'TDS (apply 194Q on RD Purchases)',            type: 'boolean' },
  { key: 'tally_dn_exempt',       value: 'false', category: 'tally', label: 'Exempted (Debit Note: skip GST tax ledgers)', type: 'boolean' },
  { key: 'tally_local_transport', value: 'false', category: 'tally', label: 'Local Transport (use local transport rate)',  type: 'boolean' },
  { key: 'tally_local_insurance', value: 'false', category: 'tally', label: 'Local Insurance (use local insurance rate)',  type: 'boolean' },

  // Sales Account Ledgers (Cardamom)
  { key: 'tally_sales_inter',  value: '', category: 'tally', label: 'Cardamom Inter-State Sales',     type: 'text' },
  { key: 'tally_sales_intra',  value: '', category: 'tally', label: 'Cardamom Local Sales',           type: 'text' },
  { key: 'tally_sales_export', value: '', category: 'tally', label: 'Cardamom Export Sales (Deemed)', type: 'text' },

  // Sales Account Ledgers (Gunny)
  { key: 'tally_gunny_inter',  value: '', category: 'tally', label: 'Gunny Interstate Sales', type: 'text' },
  { key: 'tally_gunny_intra',  value: '', category: 'tally', label: 'Gunny Local Sales',      type: 'text' },
  { key: 'tally_gunny_export', value: '', category: 'tally', label: 'Gunny Export Sales',     type: 'text' },

  // ── PARTY LEDGER PARENT GROUPS ───────────────────────────────────────
  // The Tally GROUP each party ledger master is created under — the
  // <PARENT> tag in the LEDGER XML. NOT an accounting ledger: nothing is
  // ever posted to these, they only say where the party files in Tally's
  // chart of accounts (Sundry Debtors, Sundry Creditors, or a sub-group).
  //
  // Sales parties split on the party GSTIN's state vs `tally_state_code`:
  // same state → intra, anything else → inter. Dealers (RD) and
  // agriculturists (URD) each take one group regardless of state.
  //
  // These replace the four `tally_dealer_sale_*` / `tally_purchase_dealer_*`
  // keys below, whose labels read like accounting ledgers ("Local Dealer
  // (sales-side)") even though the code only ever used them as parents —
  // so they got filled in with ledger names, and party masters imported
  // under a PARENT that is not a group at all. Blank here still falls back
  // to the old key, so an install that set them deliberately is unchanged.
  { key: 'tally_sales_party_parent_intra', value: '', category: 'tally', label: 'Sales Party Parent Group — same state', type: 'text' },
  { key: 'tally_sales_party_parent_inter', value: '', category: 'tally', label: 'Sales Party Parent Group — other states', type: 'text' },
  { key: 'tally_rd_party_parent',          value: '', category: 'tally', label: 'RD Party Parent Group (dealers)',        type: 'text' },

  // Dealer-Side Sales — LEGACY parent groups, superseded by the two
  // `tally_sales_party_parent_*` keys above. Read only when those are blank.
  { key: 'tally_dealer_sale_inter', value: '', category: 'tally', label: 'Interstate Dealer (sales-side, legacy parent)', type: 'text' },
  { key: 'tally_dealer_sale_intra', value: '', category: 'tally', label: 'Local Dealer (sales-side, legacy parent)',     type: 'text' },

  // RD Purchase ledgers
  { key: 'tally_purchase_dealer',            value: '', category: 'tally', label: 'Trade Purchase From Dealer (base)',            type: 'text' },
  // Interstate counterpart of the base purchase ledger above. Used in the RD
  // purchase voucher when the party GSTIN's state ≠ the company state; blank
  // falls back to the local base ledger.
  { key: 'tally_purchase_dealer_interstate', value: '', category: 'tally', label: 'Interstate Trade Purchase From Dealer (base)', type: 'text' },
  // LEGACY RD parent groups, superseded by `tally_rd_party_parent` above.
  // Read only when that is blank, and then still split intra / inter so an
  // install that set this pair on purpose keeps the behaviour it had.
  { key: 'tally_purchase_dealer_inter', value: '', category: 'tally', label: 'Interstate Dealer-Pur (legacy parent)',   type: 'text' },
  { key: 'tally_purchase_dealer_intra', value: '', category: 'tally', label: 'Local Dealer-Pur (legacy parent)',         type: 'text' },

  // Agriculturist & TDS-on-sales
  { key: 'tally_purchase_auction', value: '', category: 'tally', label: 'Purchase From Agriculturist (URD ledger)', type: 'text' },
  // Tally GROUP every agriculturist party ledger is created under. Distinct
  // from `tally_purchase_auction` above, which is the accounting ledger posted
  // INSIDE the URD voucher — this one is the party's parent group. The RD side
  // picks its parent per dealer (intra vs inter, from the GSTIN); planters are
  // flat, so one value covers them all. Blank → 'Planters', the value this
  // was hardcoded to before it became configurable.
  { key: 'tally_purchase_planter_parent', value: '', category: 'tally', label: 'URD Party Parent Group (planters)', type: 'text' },
  { key: 'tally_tds_paid_sales',   value: '', category: 'tally', label: 'TDS Paid on Sales',                         type: 'text' },

  // Tax Ledger Names
  { key: 'tally_cgst',       value: '', category: 'tally', label: 'CGST 2.5% (output)',         type: 'text' },
  { key: 'tally_sgst',       value: '', category: 'tally', label: 'SGST 2.5% (output)',         type: 'text' },
  { key: 'tally_igst',       value: '', category: 'tally', label: 'IGST 5% (output)',           type: 'text' },
  { key: 'tally_cgst_input', value: '', category: 'tally', label: 'INPUT CGST 2.5%',            type: 'text' },
  { key: 'tally_sgst_input', value: '', category: 'tally', label: 'INPUT SGST 2.5%',            type: 'text' },
  { key: 'tally_igst_input', value: '', category: 'tally', label: 'INPUT IGST 5%',              type: 'text' },
  { key: 'tally_tcs',        value: '', category: 'tally', label: 'TCS on Sale of Goods',       type: 'text' },
  { key: 'tally_tds_ledger', value: '', category: 'tally', label: 'TDS on Purchase of Goods',   type: 'text' },

  // Debit Note ledgers
  { key: 'tally_dn_discount',  value: '', category: 'tally', label: 'Commission (Debit Note ledger)',                type: 'text'   },
  { key: 'tally_dnp_discount', value: '', category: 'tally', label: 'Commission-Planter (Debit Note-Planter ledger)', type: 'text'   },
  { key: 'tally_dn_cgst',     value: '', category: 'tally', label: 'CGST 2.5% (Debit Note)',                type: 'text'   },
  { key: 'tally_dn_sgst',     value: '', category: 'tally', label: 'SGST 2.5% (Debit Note)',                type: 'text'   },
  { key: 'tally_dn_igst',     value: '', category: 'tally', label: 'IGST 5% (Debit Note)',                  type: 'text'   },
  { key: 'tally_dn_gst_rate', value: '0', category: 'tally', label: 'Debit Note GST Rate %',                type: 'number' },

  // Other operational ledgers
  { key: 'tally_sample_planter', value: '',     category: 'tally', label: 'Sample Refund to Planter', type: 'text'   },
  { key: 'tally_sample_dealer',  value: '',     category: 'tally', label: 'Sample Refund to Dealer',  type: 'text'   },
  { key: 'tally_sample_stock',   value: 'false',category: 'tally', label: 'Stock (sample refund)',    type: 'boolean'},
  { key: 'tally_round',          value: '',     category: 'tally', label: 'Round On/Off Ledger',      type: 'text'   },
  { key: 'tally_transport',      value: '',     category: 'tally', label: 'Transport Charges Ledger', type: 'text'   },
  { key: 'tally_insurance',      value: '',     category: 'tally', label: 'Insurance Charges Ledger', type: 'text'   },
  { key: 'tally_commission',            value: '', category: 'tally', label: 'Commission Ledger',                       type: 'text' },
  { key: 'tally_commission_interstate', value: '', category: 'tally', label: 'Commission Ledger InterState',             type: 'text' },
  { key: 'tally_commission_planter',    value: '', category: 'tally', label: 'Commission-Planter Ledger',               type: 'text' },
  { key: 'tally_cash_handling',         value: '', category: 'tally', label: 'Cash Handling Charges Ledger',            type: 'text' },
  { key: 'tally_cash_handling_planter', value: '', category: 'tally', label: 'Cash Handling Charges Ledger-Planter',     type: 'text' },

  // Tax / commercial rates.
  //
  // The rates this export PRINTS are not configured here — they are the same
  // ones the invoices bill with, on Settings → Rates and → HSN/SAC. Nine keys
  // that used to sit in this block (GST Goods, TCS/TDS, Gunny, Transport,
  // Local Transport, Insurance, Local Insurance, Sample Refund Kgs, and the
  // five tally_hsn_* codes) were RETIRED on 2026-10-04 — see RETIRED_SETTING_KEYS
  // below for what each one became. Only the two rates that genuinely have no
  // twin on the Rates screen remain.
  { key: 'tally_service_rate',     value: '0', category: 'tally', label: 'Service Rate % (DN/Discount)',    type: 'number' },
  { key: 'tally_export_rate',      value: '0', category: 'tally', label: 'Export GST Rate %',               type: 'number' },

  // Stock Item Names + HSN
  { key: 'tally_item_cardamom', value: '', category: 'tally', label: 'Stock Item — Cardamom', type: 'text' },
  { key: 'tally_item_gunny',    value: '', category: 'tally', label: 'Stock Item — Gunny',    type: 'text' },
  // Unit symbols emitted in the Tally XML (RATE / ACTUALQTY / BILLEDQTY). Must
  // match the unit defined on the stock item in Tally. Blank keeps the defaults
  // (cardamom "Kgs.", gunny "Nos.").
  { key: 'tally_unit_cardamom', value: '', category: 'tally', label: 'Unit — Cardamom (default Kgs.)', type: 'text' },
  { key: 'tally_unit_gunny',    value: '', category: 'tally', label: 'Unit — Gunny (default Nos.)',    type: 'text' },
  // The HSN / SAC codes come from Settings → HSN/SAC (hsn_cardamom, hsn_gunny,
  // sac_service, sac_transport, sac_insurance) — the same codes the invoice
  // prints. The five tally_hsn_* twins that used to live here are retired.

  // E-way bill DISTANCE estimation
  { key: 'distance_auto_enabled',    value: 'false', category: 'tally', label: 'Auto-fill <DISTANCE> from PIN coordinates', type: 'check'  },
  { key: 'distance_road_multiplier', value: '0',     category: 'tally', label: 'Road-distance multiplier',                  type: 'number' },
];

const CATEGORIES = {
  mode:         { order: 0,    title: 'Business Mode',          icon: '⚙' },
  company:      { order: 1,    title: 'Company Details',         icon: '🏢' },
  address_kl:   { order: 2,    title: 'Address (Kerala)',        icon: '📍' },
  address_tn:   { order: 3,    title: 'Address (Tamil Nadu)',    icon: '📍' },
  branches:     { order: 5,    title: 'Branches & Contacts',     icon: '🏪' },
  rates:        { order: 6,    title: 'Rates & Charges',         icon: '💰' },
  hsn:          { order: 7,    title: 'HSN / SAC Codes',         icon: '🏷' },
  bank:         { order: 8,    title: 'Bank Details',            icon: '🏦' },
  season:       { order: 9,    title: 'Season / Financial Year', icon: '📅' },
  spice_board:  { order: 9.5,  title: 'Spice Board Reports',     icon: '📋' },
  invoice:      { order: 10,   title: 'Invoice Settings',        icon: '📄' },
  flags:        { order: 11,   title: 'Feature Flags',           icon: '🔧' },
  lot_entry:    { order: 11.5, title: 'Lot Entry Defaults',      icon: '📝' },
  alerts:       { order: 11.7, title: 'Booking Alerts',          icon: '🚨', description: 'Soft alerts when grade-2 bookings dominate an auction. When grade-2 weight exceeds the threshold percentage of the total weight booked so far, the depot manager is notified (in-app + WhatsApp); any further grade-2 booking after that escalates to the immediate superior. Each level fires once per auction.' },
  birthdays:    { order: 11.75, title: 'Birthday Greetings',       icon: '\u{1F382}', description: 'Wishes sellers and buyers a happy birthday over WhatsApp, read from the Date of Birth on each master record. Anybody without a date of birth, or without a phone number, is simply never greeted. Each party is greeted at most once per calendar year \u2014 a restart or a second operator cannot double-greet. Auto-send is off by default: with it off the Birthdays screen is a worklist the operator sends from. Turn the whole feature on or off with "Birthday Greetings (WhatsApp)" in Feature Flags.' },
  reminders:    { order: 11.77, title: 'Seller Reminders',        icon: '\u{1F514}', description: 'Nudges sellers who have not booked a lot in a while, over WhatsApp. A seller qualifies when their last booking falls inside the window below AND they have booked at least the minimum number of auctions \u2014 that second test is what separates a lapsed regular from somebody who came once and never returned, and on a typical master three quarters of the "dormant" list is the latter. Sellers already booked into a coming auction are never included. Auto-send is off by default: with it off the Seller Reminders screen is a worklist the operator sends from. Turn the whole feature on or off with "Seller Booking Reminders (WhatsApp)" in Feature Flags.' },
  wa_policy:    { order: 11.78, title: 'WhatsApp Compliance',    icon: '\u{1F6E1}', description: 'The rules that decide whether a WhatsApp message is allowed to leave, and the switch that stops every one of them at once. On 2026-11-04 Meta disabled this business\u2019s WhatsApp account for a breach of its Terms of Acceptable Use: messages had been going to numbers that arrived in a bulk master import, nobody had ever recorded an opt-in, and replies asking us to stop were logged and never read. These settings close that. A greeting or a reminder now needs an opt-in on record for that contact; an opt-out silences every kind of message to them including invoices; one marketing message per contact per month is the ceiling, counted across both campaigns; and when Meta rates the sending number below green, outreach pauses by itself. Who has opted in or out, and on what evidence, is kept in Settings \u2192 Integrations \u2192 Compliance \u2014 that tab is also where an opt-out taken over the phone is entered.' },
  security:     { order: 11.8, title: 'Logins & Sessions',       icon: '🔐', description: 'Controls concurrent sign-ins. With the block on, a username that is already active anywhere cannot be signed in again — the second person is told who holds the session. A session counts as active only while it has made a request within the idle window, so a browser closed without logging out frees the username by itself. Admins can also clear a stuck session at once from Users → Sign out.' },
  integrations: { order: 12,   title: 'Integrations',            icon: '🔌', description: 'Optional third-party services. A GST lookup key enables auto-fetching trade name and address when you enter a GSTIN — pick the provider (gstincheck.co.in or gstinapi.in) and paste its own key. The status card above the fields shows that provider’s credit balance and links straight to its recharge page, so a spent plan can be topped up without leaving the screen. The WhatsApp Business card lets you send invoices/notices straight from the app via Meta’s Cloud API.' },
  tally:        { order: 13,   title: 'To Tally',                icon: '📤' },
};

function initCompanySettings(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'company',
      label TEXT NOT NULL DEFAULT '',
      field_type TEXT NOT NULL DEFAULT 'text'
    );
  `);

  const insert = db.prepare(
    'INSERT OR IGNORE INTO company_settings (key, value, category, label, field_type) VALUES (?, ?, ?, ?, ?)'
  );
  // `delete_enabled` was split out of `edit_enabled` (one switch used to gate
  // both edit and delete in the mobile app). Seed it from the current
  // `edit_enabled` BEFORE the defaults land, so an install that already
  // allowed edits keeps allowing deletes exactly as it did — the split
  // changes what the operator can configure, not what they can do today.
  // Same split, same reason: the lot receipt's moisture column used to be
  // driven by `show_moisture` (the Lot Entry field toggle). Seed the new
  // column switch from it so an install that printed moisture yesterday
  // still prints it today, and one that didn't still doesn't.
  const _mstRow    = db.prepare("SELECT value FROM company_settings WHERE key = 'lot_receipt_show_moisture'").get();
  const _showMstRow = db.prepare("SELECT value FROM company_settings WHERE key = 'show_moisture'").get();
  if (!_mstRow && _showMstRow) {
    insert.run('lot_receipt_show_moisture', String(_showMstRow.value || 'false'), 'lot_entry',
      'Lot Receipt: Moisture column', 'boolean');
  }
  const _delRow  = db.prepare("SELECT value FROM company_settings WHERE key = 'delete_enabled'").get();
  const _editRow = db.prepare("SELECT value FROM company_settings WHERE key = 'edit_enabled'").get();
  if (!_delRow && _editRow) {
    insert.run('delete_enabled', String(_editRow.value || 'false'), 'lot_entry',
      'Allow Lot Deletes (non-admin)', 'boolean');
  }

  const seed = db.transaction(() => {
    for (const d of DEFAULTS) insert.run(d.key, d.value, d.category, d.label, d.type);
  });
  seed();

  // Also refresh label/category for existing rows so renames in DEFAULTS
  // (e.g. shorter labels) propagate to installs that already seeded earlier.
  const refresh = db.prepare(
    'UPDATE company_settings SET category = ?, label = ?, field_type = ? WHERE key = ?'
  );
  const refreshAll = db.transaction(() => {
    for (const d of DEFAULTS) refresh.run(d.category, d.label, d.type, d.key);
  });
  refreshAll();

  // Drop every key that is no longer permitted by this build. Includes
  // the legacy sister/ASP carryovers AND the new removals from this rev:
  // deduction1/deduction2/refund, flag_disc_gst, tally_optional,
  // tally_dispatch_from, tally_eway_enabled, tally_ship_to,
  // tally_amazing_mode, tally_state_code_amazing, tally_ainv_prefix.
  const REMOVED_KEYS = [
    // Removed in this revision
    'deduction1', 'deduction2', 'refund',
    'flag_disc_gst',
    'tally_optional', 'tally_dispatch_from', 'tally_eway_enabled',
    'tally_ship_to', 'tally_amazing_mode',
    'tally_state_code_amazing', 'tally_ainv_prefix',
    'inv_prefix_sister', 'flag_sister',
    // Spice Board licence + place — dropped; Form C / D / Buyers
    // Statement now use the company's SBL No. and the active state's
    // Office Branch for the licence / place fields respectively. The
    // season_start_year / season_end_year keys were briefly seeded
    // alongside; reverted too.
    'eauction_licence', 'spice_board_licence', 'auction_place', 'business_place',
    'season_start_year', 'season_end_year',
    // Praman Lot Code — removed in this revision. The fallback chain
    // (short_name → first word of trade_name) was always good enough,
    // and the user-facing field added clutter to the Tally panel
    // without any operational benefit.
    'praman_company',
    // Default Rows Per Page — briefly seeded as a server-side default
    // for the pager. Reverted; the per-browser localStorage dropdown
    // in the pager footer is the only control now.
    'default_page_size',
    // Renamed to flag_reserved_price in the same dev cycle.
    'flag_control_price',
    // Inherited from earlier cleanups
    'asp_profit', 'isp_profit',
    'asp_profit_pooler', 'asp_profit_dealer',
    'isp_profit_pooler', 'isp_profit_dealer',
    'dispatched_through', 'dispatched_through_asp',
    'commission_bill', 'memorandum_text',
    'flag_tnpa', 'flag_rtds_inv', 'flag_eway',
    's_logo', 's_company', 's_short_name', 's_address1', 's_address2',
    's_phone', 's_email', 's_gstin', 's_cin', 's_pan', 's_fssai', 's_sbl',
    'tally_asp_company_name',
    'tally_amazing_mode',
    // NOTE: tally_commission / tally_cash_handling / tally_cash_handling_planter
    // were previously removed but are now ACTIVE service ledgers (see DEFAULTS).
    'tally_chc_planter', 'tally_unit_rate',
    // Commission/handling GST settings — added when these ledgers posted into
    // the purchase vouchers, then dropped when that voucher wiring was removed.
    'tally_commission_gst_rate', 'tally_service_cgst', 'tally_service_sgst', 'tally_service_igst',
    'tally_dispatch_company', 'tally_dispatch_address', 'tally_dispatch_place',
    'tally_dispatch_pin', 'tally_dispatch_state', 'tally_dispatch_gstin',
  ];
  const drop = db.prepare('DELETE FROM company_settings WHERE key = ?');
  for (const k of REMOVED_KEYS) drop.run(k);

  // Drop legacy preset tables.
  try { db.exec('DROP TABLE IF EXISTS company_presets'); } catch (e) {}
  try { db.exec('DROP TABLE IF EXISTS company_preset_meta'); } catch (e) {}

  // Force business_mode to 'e-Auction' regardless of any stale value.
  db.prepare("UPDATE company_settings SET value = 'e-Auction' WHERE key = 'business_mode'").run();
  // Migrate any stale 'BOTH' value left over from the previous revision.
  // A valid TAMIL NADU or KERALA value is preserved as-is.
  db.prepare(
    "UPDATE company_settings SET value = 'TAMIL NADU' WHERE key = 'business_state' AND value = 'BOTH'"
  ).run();
  // Also normalise any blank/unknown business_state to 'TAMIL NADU' so
  // the dropdown always opens on a valid option.
  db.prepare(
    "UPDATE company_settings SET value = 'TAMIL NADU' WHERE key = 'business_state' AND value NOT IN ('TAMIL NADU','KERALA')"
  ).run();

  // One-time migration for the new flag-gated fields. The flag defaults to
  // 'false' for fresh installs, but existing installs may already have
  // non-zero values configured for these fields — auto-flip the flag ON in
  // that case so the UI doesn't suddenly hide a value the user is using.
  // Only runs when the flag is still at its 'false' default.
  function autoEnableFlagIfAnyValue(flagKey, valueKeys) {
    const flag = db.prepare('SELECT value FROM company_settings WHERE key = ?').get(flagKey);
    if (!flag || String(flag.value).toLowerCase() === 'true') return;
    const hasValue = valueKeys.some(k => {
      const r = db.prepare('SELECT value FROM company_settings WHERE key = ?').get(k);
      if (!r) return false;
      const v = String(r.value || '').trim();
      return v && v !== '0' && v !== '0.0' && v !== '0.00';
    });
    if (hasValue) {
      db.prepare("UPDATE company_settings SET value = 'true' WHERE key = ?").run(flagKey);
    }
  }
  autoEnableFlagIfAnyValue('flag_local_ti',     ['local_transport', 'local_insurance']);
  autoEnableFlagIfAnyValue('flag_addl_charges', ['addl_charge_name', 'addl_charge_value']);

  // ── Retired Tally rate/HSN twins → the one canonical key ──────────────
  // See RETIRED_SETTING_KEYS. Two rules, and the order matters:
  //
  //   1. canonical is EMPTY and the retired twin has a value  → carry it over.
  //      An install that only ever filled in the Tally box would otherwise
  //      lose that number the moment the box stopped being read.
  //   2. both have a value and they DISAGREE  → the canonical one wins (it is
  //      what every invoice was already billed at), and we say so on stdout.
  //      Silently changing what a site books is not something to do quietly.
  //
  // "Empty" for a number setting means blank OR '0': getSettingsFlat turns an
  // empty number box into 0, so 0 is how an unset rate actually reads.
  try {
    const selOne = db.prepare('SELECT value FROM company_settings WHERE key = ?');
    const setOne = db.prepare('UPDATE company_settings SET value = ? WHERE key = ?');
    const blank = (v) => {
      const t = String(v == null ? '' : v).trim();
      return t === '' || t === '0' || t === '0.0' || t === '0.00';
    };
    const carried = [], clashed = [];
    for (const [oldKey, newKey] of RETIRED_SETTING_KEYS) {
      if (!newKey) continue;                       // dead box — nothing to carry
      const o = selOne.get(oldKey), n = selOne.get(newKey);
      if (!o || !n) continue;                      // one side absent on this DB
      if (blank(o.value)) continue;                // nothing worth carrying
      if (blank(n.value)) {
        setOne.run(String(o.value), newKey);
        carried.push(`${newKey} = ${o.value} (from ${oldKey})`);
      } else if (String(o.value).trim() !== String(n.value).trim()
                 && Number(o.value) !== Number(n.value)) {
        clashed.push(`${oldKey}=${o.value} -> now using ${newKey}=${n.value}`);
      }
    }
    if (carried.length) {
      console.log('Migration: carried retired Tally setting(s) onto their canonical key —');
      for (const c of carried) console.log('  ' + c);
    }
    if (clashed.length) {
      console.log('NOTICE: retired Tally setting(s) disagreed with the rate the invoices use.');
      console.log('        The invoice rate now applies to the Tally export too:');
      for (const c of clashed) console.log('  ' + c);
    }
  } catch (_) { /* pre-seed DB or missing rows — nothing to reconcile */ }

  // The 'rns' layout id was renamed to the generic 'letterhead' (RNS is a
  // specific company name). Rewrite any stored *_template setting still pointing
  // at 'rns' so those installs keep the same layout instead of silently
  // falling back to their doc-type default.
  db.prepare(
    "UPDATE company_settings SET value = 'letterhead' WHERE value = 'rns' AND key IN " +
    "('sales_invoice_template','purchase_invoice_template','agri_bill_template'," +
    "'commission_bill_template','debit_note_template')"
  ).run();

  // `interstate_invoice_prefix` → `proforma_invoice_prefix`. The prefix now
  // applies to every sale type (not just inter-state) and leads the token
  // ("PI/I-2009"), so the key was renamed to match. Carry a configured old
  // value across — but never clobber a value already set on the new key —
  // then drop the stale row so Settings shows only the new field.
  const _oldPfx = db.prepare("SELECT value FROM company_settings WHERE key = 'interstate_invoice_prefix'").get();
  if (_oldPfx && String(_oldPfx.value || '').trim()) {
    db.prepare(
      "UPDATE company_settings SET value = ? WHERE key = 'proforma_invoice_prefix' AND TRIM(COALESCE(value,'')) = ''"
    ).run(String(_oldPfx.value).trim());
  }
  db.prepare("DELETE FROM company_settings WHERE key = 'interstate_invoice_prefix'").run();

  // `tally_purchase_manual_voucherno` (one switch over BOTH purchase vouchers)
  // → `_rd` + `_urd`. An install that had the single flag ON was blanking the
  // voucher number on both exports, so carry the value onto both new keys —
  // never clobbering one an operator has already set — then drop the stale row
  // so Settings shows only the two new toggles.
  const _oldMvn = db.prepare("SELECT value FROM company_settings WHERE key = 'tally_purchase_manual_voucherno'").get();
  if (_oldMvn && String(_oldMvn.value).toLowerCase() === 'true') {
    db.prepare(
      "UPDATE company_settings SET value = 'true' WHERE value = 'false' AND key IN " +
      "('tally_purchase_manual_voucherno_rd','tally_purchase_manual_voucherno_urd')"
    ).run();
  }
  db.prepare("DELETE FROM company_settings WHERE key = 'tally_purchase_manual_voucherno'").run();

  console.log('Company settings ready (%d defaults)', DEFAULTS.length);
}

function getSetting(db, key) {
  const r = db.prepare('SELECT value FROM company_settings WHERE key = ?').get(key);
  return r ? r.value : null;
}

function getSettingBool(db, key) {
  const v = getSetting(db, key);
  return v === 'true' || v === '1';
}

function getSettingNum(db, key) {
  return parseFloat(getSetting(db, key)) || 0;
}

function getAllSettings(db) {
  const rows = db.prepare('SELECT key, value, category, label, field_type FROM company_settings ORDER BY rowid').all();
  const grouped = {};
  for (const r of rows) {
    // Suppress retired/unsupported settings so they never render in the
    // Settings UI even when present in the DB (e.g. via a settings import).
    if (HIDDEN_SETTING_KEYS.has(r.key)) continue;
    if (!grouped[r.category]) grouped[r.category] = [];
    grouped[r.category].push(r);
  }
  return grouped;
}

// Rates & Charges settings whose every value change is recorded in the
// settings_history table so the Settings UI can show a per-field history.
const TRACKED_HISTORY_KEYS = new Set([
  'gunny_rate', 'transport', 'insurance',
  'discount_pct', 'discount_days', 'dealer_days',
]);

function updateSettings(db, settings, opts = {}) {
  const username = opts.username || '';
  const upd = db.prepare('UPDATE company_settings SET value = ? WHERE key = ?');
  const sel = db.prepare('SELECT value FROM company_settings WHERE key = ?');
  const hist = db.prepare(
    'INSERT INTO settings_history (key, old_value, new_value, username) VALUES (?,?,?,?)'
  );
  const batch = db.transaction((items) => {
    let n = 0;
    for (const [k, v] of Object.entries(items)) {
      const nv = String(v);
      // Record a history row only when a tracked rate actually changes.
      if (TRACKED_HISTORY_KEYS.has(k)) {
        const row = sel.get(k);
        const ov = row ? String(row.value) : null;
        if (ov !== nv) hist.run(k, ov, nv, username);
      }
      upd.run(nv, k);
      n++;
    }
    return n;
  });
  return batch(settings);
}

function getSettingHistory(db, key, limit = 20) {
  if (!TRACKED_HISTORY_KEYS.has(key)) return [];
  return db.prepare(
    `SELECT key, old_value, new_value, username, created_at
       FROM settings_history WHERE key = ? ORDER BY id DESC LIMIT ?`
  ).all(key, limit);
}

function getSettingsFlat(db) {
  const rows = db.prepare('SELECT key, value, field_type FROM company_settings').all();
  const flat = {};
  for (const r of rows) {
    if (r.field_type === 'boolean') flat[r.key] = r.value === 'true';
    else if (r.field_type === 'number') flat[r.key] = parseFloat(r.value) || 0;
    else flat[r.key] = r.value;
  }
  return flat;
}

function getGSTRates(db) {
  const g = getSettingNum(db, 'gst_goods');
  return { cgst: g / 2, sgst: g / 2, igst: g, service: getSettingNum(db, 'gst_service'), tcs: getSettingNum(db, 'tcs_tds') };
}

// ── Screens that can be turned on or off PER USER ─────────────────────
// Every entry is an existing install-wide flag above. The install value is
// the DEFAULT; `user_screen_flags` may override any of these for one user in
// either direction, so a site can keep the Auction Manager off by default and
// still hand it to the one operator who works from it.
//
// ── What may go in this list ─────────────────────────────────────────
// ONLY a flag that decides SCREEN VISIBILITY and nothing else. The test is
// whether any server route gates on it: if one does, a per-user "on" would
// hand somebody the screen and then refuse its data, which is worse than not
// offering the choice. Everything below is client-side only, except
// flag_auction_manager, whose one route was changed to ask screenOnFor().
//
// Three flags were in this list on 2026-09-02 and were REMOVED on 09-03,
// because each gates document/export ENDPOINTS on the install value:
//   flag_merchants          — not a screen at all. It is one export card in
//                             the To Tally menu (the consolidated Merchants
//                             Journal); /api/tally/export/merchants 403s on
//                             the install flag.
//   flag_debit_note         — the Debit Notes screen, but ALSO the Tally
//   flag_debit_note_planter   voucher exports and the Auction Desk catalog
//                             entries, all gated on the install flag.
// Beyond the broken plumbing, whether a business raises debit notes or files
// the Merchants journal is an install-wide accounting decision, not a
// per-person preference — two operators disagreeing about it would produce
// an inconsistent set of books. Same reason the lot-wise DOCUMENT flags
// (flag_lotwise_purchase / _bills / _dn_planter) are not here: they change
// how a document is built and numbered, not who can see a screen.
//
// ── One-way entries (`installGates: true`) ──────────────────────────
// A flag whose OFF state means "this feature is not part of the app" — the
// install value is a CEILING, not just a default: a per-user override may
// take the feature away from somebody, never hand it to them on a site that
// has it switched off. flag_lot_dummy_details is the case this exists for:
// the install flag also decides whether a mask PRINTS on the Spices Board
// return, and that answer has to be the same for everybody (the regulator
// gets one document, not one per downloader). Granting the controls to a user
// on an install that has the feature off would let them stage masks that
// nothing would ever use.
//
// `label` is what the per-user panel shows. `note` is an optional line under
// the radios, for a flag whose OFF state is not simply "hidden".
// `requiresCapability` names a ROLE capability the screen needs on top of the
// flag; the panel says so rather than letting an admin switch on a screen
// that a viewer still cannot reach.
const SCREEN_FLAGS = [
  { key: 'flag_auction_desk',       label: 'Auction Desk', requiresCapability: 'auction_desk' },
  { key: 'flag_auction_manager',    label: 'Auction Manager' },
  { key: 'flag_insights',           label: 'Insights' },
  { key: 'flag_pertrade_breakdown', label: 'Per-Auction Breakdown' },
  { key: 'flag_price_list_mapping', label: 'Price List Mapping' },
  // A CHOOSER, not a hide/show: the Payments tab is always there, this picks
  // which of its two screens the user gets. Spelled out in `note` so "Off"
  // is not read as "this user has no Payments screen".
  { key: 'flag_lotwise_payments',   label: 'Payments — lot-wise',
    note: 'On = the lot-wise worklist · Off = the classic seller-wise screen. The Payments tab is always present either way.' },
  // WHO MAY MASK A SELLER, not whether a mask prints. See installGates above:
  // the Spices Board surfaces and the dashboard grade figures keep reading the
  // INSTALL flag, so every user's e-Auction CSV and Form C come out identical
  // — this only decides who gets the 🎭 controls and the dummy write.
  { key: 'flag_lot_dummy_details',  label: 'Alternate Seller', installGates: true,
    requiresCapability: 'lot_write',
    note: 'Who may set a stand-in seller on a lot (the 🎭 button, the Lots dummy filter and the bulk write). Whether a mask actually prints on the e-Auction CSV / Form C stays site-wide — so the Board return reads the same for every user.' },
];
const SCREEN_FLAG_KEYS = new Set(SCREEN_FLAGS.map(f => f.key));

// The install default for one screen flag, as a boolean. Mirrors how
// applyFeatureFlags() reads these client-side: a MISSING key follows the
// shipped DEFAULTS entry, so an install that has never reseeded its settings
// doesn't silently lose a screen that ships on.
function screenFlagDefault(cfg, key) {
  const raw = cfg ? cfg[key] : undefined;
  if (raw === undefined || raw === null || raw === '') {
    const d = DEFAULTS.find(x => x.key === key);
    return d ? String(d.value).toLowerCase() === 'true' : false;
  }
  return String(raw).toLowerCase() === 'true' || raw === true;
}

module.exports = { DEFAULTS, CATEGORIES, RETIRED_SETTING_KEYS, initCompanySettings, getSetting, getSettingBool, getSettingNum, getAllSettings, updateSettings, getSettingHistory, getSettingsFlat, getGSTRates,
  SCREEN_FLAGS, SCREEN_FLAG_KEYS, screenFlagDefault };
