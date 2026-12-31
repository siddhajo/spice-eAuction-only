/**
 * db.js — SQL.js variant for cloud deploy (Railway etc.)
 *
 * Why: better-sqlite3 needs native compilation that's been failing on
 * Railway's build infra. sql.js is pure JavaScript — no native bindings,
 * no architecture issues, no compile step.
 *
 * Trade-off: sql.js holds the entire DB in memory and writes the whole
 * file on every commit. For a single-server Railway deployment this is
 * fine since concurrent writes within one Node process are sequential.
 * For multi-machine deploys, switch back to better-sqlite3.
 *
 * Compatibility: This wrapper preserves the same API server.js,
 * calculations.js, company-config.js, exports.js, etc. already use:
 *
 *   db.run(sql, params)           // INSERT/UPDATE/DELETE (params array or spread)
 *   db.get(sql, params)           // SELECT one row
 *   db.all(sql, params)           // SELECT many rows
 *   db.exec(sql)                  // multi-statement SQL
 *   db.prepare(sql).run(...args)  // prepared INSERT/UPDATE
 *   db.prepare(sql).get(...args)  // prepared SELECT one
 *   db.prepare(sql).all(...args)  // prepared SELECT many
 *   db.transaction(fn)            // returns a wrapped function
 */

const initSqlJs = require('sql.js');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// DB path: defaults to ./data/config.db (dev / standalone node).
// Electron packaging sets SPICE_DATA_DIR to %APPDATA%\SpiceConfig so the
// database survives app updates and doesn't sit inside the read-only
// installation folder.
const DB_DIR = process.env.SPICE_DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = path.join(DB_DIR, 'config.db');

let SQL = null;        // sql.js module instance (loaded once)
let rawDb = null;       // sql.js Database instance
let wrapped = null;     // our API wrapper
let pendingSave = null; // debounced fs.writeFile timer

/**
 * Persist the in-memory DB to disk. Debounced 200ms so a burst of writes
 * (e.g. invoice generation) only triggers one write.
 */
function scheduleSave() {
  if (pendingSave) clearTimeout(pendingSave);
  pendingSave = setTimeout(() => {
    pendingSave = null;
    if (!rawDb) return;
    try {
      const buf = Buffer.from(rawDb.export());
      const tmp = DB_PATH + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, DB_PATH);
    } catch (e) {
      console.error('[db] save failed:', e.message);
    }
  }, 200);
}

/**
 * Force-flush any pending save synchronously. Called on shutdown/close.
 */
function flushSave() {
  if (pendingSave) { clearTimeout(pendingSave); pendingSave = null; }
  if (!rawDb) return;
  try {
    const buf = Buffer.from(rawDb.export());
    const tmp = DB_PATH + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, DB_PATH);
  } catch (e) {
    console.error('[db] flush failed:', e.message);
  }
}

/**
 * Initialize the database. async/await is necessary because sql.js loads
 * its WASM module asynchronously.
 */
async function initDb() {
  if (wrapped) return wrapped;

  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  // Load sql.js wasm runtime once
  if (!SQL) SQL = await initSqlJs();

  // Open existing DB or create empty one
  if (fs.existsSync(DB_PATH)) {
    const buf = fs.readFileSync(DB_PATH);
    rawDb = new SQL.Database(buf);
  } else {
    rawDb = new SQL.Database();
  }

  // Enable foreign keys
  rawDb.run("PRAGMA foreign_keys = ON;");

  wrapped = makeWrapper();

  // Save on process exit (best-effort)
  const onExit = () => { flushSave(); };
  process.on('SIGINT', onExit);
  process.on('SIGTERM', onExit);
  process.on('beforeExit', onExit);

  // ── LICENSE STATE ──────────────────────────────────────────
  // Single-row table (CHECK id = 1) holding the per-install license
  // state. On first boot, ./license.js inserts a row with a fresh
  // install_id and a 30-day trial expiry. The dev's signed tokens
  // bump expires_at when applied via /api/license/apply.
  //
  // active_token stores the most recently applied token verbatim so
  // an operator can copy it back out if they need to re-apply on a
  // restored backup, and so the dev can audit who has what.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS license_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    install_id TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    active_token TEXT
  )`);

  // ── SESSIONS ───────────────────────────────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    last_used_at TEXT DEFAULT (datetime('now','localtime')),
    -- Last REAL user interaction (mouse/key/touch/tab focus), reported by the
    -- client at most once a minute. Distinct from last_used_at, which every
    -- background poll touches — an open-but-abandoned screen keeps that fresh
    -- all day, so it can never answer "has this person walked away?". Drives
    -- the auto sign-out window (auto_logout_minutes). Also added via ALTER
    -- for older DBs in the migrations block below.
    last_active_at TEXT,
    device_label TEXT DEFAULT '',
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);

  // ── USERS ──────────────────────────────────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    -- Home branch/depot for non-admin users. When set, the mobile app and
    -- the desktop Lot Entry screen pre-select it and lock the branch
    -- dropdown so that operator can only book against their own depot.
    -- Always blank for admins (they work across every branch). Free text
    -- matching a br1..br9 value in company_settings — same convention as
    -- lots.branch and lot_allocations.branch.
    branch TEXT DEFAULT '',
    -- ── Account lock (admin toggle on the Users screen) ──────────────
    -- NULL = active. A timestamp = LOCKED: the account is refused at both
    -- login doors (desktop /api/login and the PWA's /api/auth/login) and
    -- any session token it still holds stops authenticating, so a lock
    -- takes effect immediately rather than at next sign-in. The password
    -- and every row the user created are untouched — this is the
    -- reversible alternative to deleting an account.
    -- locked_by records WHICH admin threw the switch, for the audit trail.
    locked_at TEXT DEFAULT NULL,
    locked_by TEXT DEFAULT '',
    token TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── PER-USER SCREEN OVERRIDES ──────────────────────────────
  // Which optional SCREENS a given user sees. The install-wide `flag_*`
  // settings in company_settings stay the DEFAULT; a row here overrides one
  // of them for one user, in either direction — so an install with the
  // Auction Manager off can still hand it to the one operator who wants it,
  // while everyone else keeps the Auction Desk.
  //
  // ABSENT means INHERIT. That is the whole reason overrides live in their
  // own rows rather than as columns on `users`: a user who has never been
  // configured follows the install, and keeps following it when an admin
  // later changes the install default. A nullable column could not tell
  // "never set" apart from "explicitly off".
  //
  // This is NOT a permission. Role capabilities (ROLE_PERMISSIONS) still
  // decide what a user may DO — a `user` role is refused the Auction Desk's
  // data by requireAuctionDesk no matter what is written here. This only
  // decides which screens are worth showing them.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS user_screen_flags (
    user_id INTEGER NOT NULL,
    flag_key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    updated_by TEXT DEFAULT '',
    PRIMARY KEY (user_id, flag_key),
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);

  // ── TRADERS (NAM.DBF — sellers/poolers) ────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS traders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    cr TEXT DEFAULT '',
    pan TEXT DEFAULT '',
    -- TAN (Tax Deduction & Collection Account No). Optional; surfaced in the
    -- Sellers form only when flag_tan is on. Column always exists so toggling
    -- the flag on later never loses data.
    tan TEXT DEFAULT '',
    tel TEXT DEFAULT '',
    aadhar TEXT DEFAULT '',
    padd TEXT DEFAULT '',
    ppla TEXT DEFAULT '',
    pin TEXT DEFAULT '',
    pstate TEXT DEFAULT '',
    pst_code TEXT DEFAULT '',
    ifsc TEXT DEFAULT '',
    acctnum TEXT DEFAULT '',
    holder_name TEXT DEFAULT '',
    -- Legacy "user id" carried in the source export (captured by Import Old
    -- Data → Sellers). Free text; NOT a foreign key to the app's users table.
    -- Column always exists so the import's dynamic INSERT never references a
    -- missing column.
    user_id TEXT DEFAULT '',
    whatsapp TEXT DEFAULT '',
    email TEXT DEFAULT '',
    -- Seller's date of birth. Optional free text (stored as entered, typically
    -- yyyy-mm-dd from the date picker). Captured in create/edit, the Sellers
    -- Excel import, and Import Old Data → Sellers.
    dob TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── TRADER BANKS ───────────────────────────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS trader_banks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trader_id INTEGER NOT NULL,
    bank_name TEXT DEFAULT '',
    branch TEXT DEFAULT '',
    acctnum TEXT NOT NULL,
    ifsc TEXT NOT NULL,
    holder_name TEXT DEFAULT '',
    account_type TEXT DEFAULT '',
    is_default INTEGER DEFAULT 0,
    FOREIGN KEY (trader_id) REFERENCES traders(id)
  )`);

  // ── BUYERS (SBL.DBF — buyers/dealers/traders) ──────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS buyers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    buyer TEXT NOT NULL,
    buyer1 TEXT DEFAULT '',
    code TEXT DEFAULT '',
    sbl TEXT DEFAULT '',
    add1 TEXT DEFAULT '',
    add2 TEXT DEFAULT '',
    pla TEXT DEFAULT '',
    pin TEXT DEFAULT '',
    state TEXT DEFAULT '',
    st_code TEXT DEFAULT '',
    gstin TEXT DEFAULT '',
    pan TEXT DEFAULT '',
    -- TAN (Tax Deduction & Collection Account No). Optional; surfaced in the
    -- Buyers form only when flag_tan is on.
    tan TEXT DEFAULT '',
    tel TEXT DEFAULT '',
    ti TEXT DEFAULT '',
    sale TEXT DEFAULT 'L',
    email TEXT DEFAULT '',
    tdsq TEXT DEFAULT '',
    cbuyer1 TEXT DEFAULT '',
    cadd1 TEXT DEFAULT '',
    cadd2 TEXT DEFAULT '',
    cpla TEXT DEFAULT '',
    cpin TEXT DEFAULT '',
    cstate TEXT DEFAULT '',
    cst_code TEXT DEFAULT '',
    cgstin TEXT DEFAULT '',
    -- Consignee SBL + PAN. The ship-to party is often a different legal
    -- entity from the buyer, so it carries its own statutory identifiers;
    -- the sales invoice's "Details of the Consignee (Shipped To)" block
    -- prints them alongside the consignee GSTIN.
    csbl TEXT DEFAULT '',
    cpan TEXT DEFAULT '',
    -- Buyer's date of birth. Optional free text (stored as entered,
    -- typically yyyy-mm-dd from the date picker), mirroring traders.dob.
    -- Read by the birthday-greetings engine; captured in create/edit and
    -- the Buyers Excel import.
    dob TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── AUCTIONS (trade sessions) ──────────────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS auctions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ano TEXT NOT NULL,
    date TEXT NOT NULL,
    crop_type TEXT DEFAULT '',
    state TEXT DEFAULT '',
    -- "Place of auction" as it prints on FORM-D for this trade. Set when the
    -- auction is created (the venue is known then, and it is the only thing
    -- about a trade that Form-D asks for and nothing else records), picked
    -- from the formd_places setting. Blank = fall back to the configured
    -- branch, exactly as before this column existed. See the resolution
    -- order in spice-board-reports.js, buildFormD().
    place TEXT DEFAULT '',
    start_time TEXT,
    end_time TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    -- Stamped by /api/price-check/verify when the operator has verified
    -- the auction's lots against an external price sheet AND cleared
    -- every code-level discrepancy. Acts as the green-light gate for
    -- calculate / invoice / purchase / bill / debit-note generation.
    -- Auto-cleared by any endpoint that mutates lot price or code.
    price_checked_at TEXT DEFAULT '',
    -- Set on the FIRST successful price-check verify; never cleared
    -- afterwards. Lets the gate distinguish "never verified" (hard
    -- block on transactions) from "verified once but now stale"
    -- (soft warning only — buttons stay clickable).
    price_checked_ever_at TEXT DEFAULT '',
    -- Stamped by /api/auctions/:id/validate-lots/confirm when the
    -- operator has validated the ENTERED lots (no duplicate lot numbers,
    -- every lot has a seller) AND acknowledged any warnings (sellers
    -- missing GSTIN / bank / PAN / phone). Acts as the green-light gate
    -- for PRICE IMPORT (auctions/import mode='price'). Auto-cleared by any
    -- endpoint that inserts/edits/deletes a lot, so re-validation is
    -- required after every change. Gated by the flag_lot_validation flag.
    lots_validated_at TEXT DEFAULT '',
    -- Main / holding depot for the trade — the target branch that "Close
    -- Depot" pushes a closed depot's remaining UN-BOOKED (free) lot numbers
    -- back to, so they can be re-allocated elsewhere. Chosen by the operator
    -- in Edit Allocations; blank until set. Must name a branch in the
    -- allocation set (validated on save).
    main_branch TEXT DEFAULT ''
  )`);

  // ── LOTS (CPA1.DBF — main lot data, before + after trade) ─
  wrapped.exec(`CREATE TABLE IF NOT EXISTS lots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER NOT NULL,
    lot_no TEXT NOT NULL,
    crop TEXT DEFAULT '',
    grade TEXT DEFAULT '',
    crpt TEXT DEFAULT '',
    branch TEXT DEFAULT '',
    state TEXT DEFAULT 'TAMIL NADU',
    trader_id INTEGER,
    name TEXT DEFAULT '',
    padd TEXT DEFAULT '',
    ppla TEXT DEFAULT '',
    ppin TEXT DEFAULT '',
    pstate TEXT DEFAULT '',
    pst_code TEXT DEFAULT '',
    cr TEXT DEFAULT '',
    pan TEXT DEFAULT '',
    tel TEXT DEFAULT '',
    aadhar TEXT DEFAULT '',
    bags INTEGER DEFAULT 0,
    litre TEXT DEFAULT '',
    qty REAL DEFAULT 0,
    gross_wt REAL DEFAULT 0,
    sample_wt REAL DEFAULT 0,
    moisture TEXT DEFAULT '',
    price REAL DEFAULT 0,
    -- Reserved / floor price entered at lot-entry time. Gated by
    -- flag_reserved_price on the client; the column always exists so
    -- toggling the flag later doesn't lose data. User types this
    -- per-lot (no auto-increment). Surfaces in column L of the
    -- e-Auction (Spices Board) CSV.
    reserved_price REAL DEFAULT 0,
    amount REAL DEFAULT 0,
    code TEXT DEFAULT '',
    -- Operator-facing dummy code, typed per lot in Price Entry. Used only
    -- to tag / filter lots while pricing; never reaches an invoice,
    -- voucher or statutory export. Also added via ALTER for older DBs in
    -- the migrations block below.
    dummy_code TEXT DEFAULT '',
    -- Dummy SELLER IDENTITY, set in bulk from the Lots tab. Unlike
    -- dummy_code (an internal tag) these four DO print — but only on the
    -- two Spices Board surfaces that carry the seller's identity to the
    -- regulator: the e-Auction portal CSV and Form C. Every other screen,
    -- invoice, voucher and export keeps using the real name/tel/cr/grade.
    -- Blank = "no dummy", so the real value is used. Also added via ALTER
    -- for older DBs in the migrations block below.
    dummy_name TEXT DEFAULT '',
    dummy_tel TEXT DEFAULT '',
    dummy_cr TEXT DEFAULT '',
    dummy_grade TEXT DEFAULT '',
    buyer TEXT DEFAULT '',
    buyer1 TEXT DEFAULT '',
    sale TEXT DEFAULT '',
    invo TEXT DEFAULT '',
    proforma_invo TEXT DEFAULT '',
    pqty REAL DEFAULT 0,
    prate REAL DEFAULT 0,
    puramt REAL DEFAULT 0,
    com REAL DEFAULT 0,
    sertax REAL DEFAULT 0,
    cgst REAL DEFAULT 0,
    sgst REAL DEFAULT 0,
    igst REAL DEFAULT 0,
    dcgst REAL DEFAULT 0,
    dsgst REAL DEFAULT 0,
    digst REAL DEFAULT 0,
    refud REAL DEFAULT 0,
    refund REAL DEFAULT 0,
    advance REAL DEFAULT 0,
    balance REAL DEFAULT 0,
    bilamt REAL DEFAULT 0,
    paid TEXT DEFAULT '',
    user_id TEXT DEFAULT '',
    bank_id INTEGER,
    -- Immediate-payment flag (per lot). When 1, the seller is settled
    -- immediately and the early-payment discount is calculated for the
    -- lot; when 0 the lot's discount is 0. Also added via ALTER for
    -- older DBs in the migrations block below.
    immediate_payment INTEGER DEFAULT 0,
    -- Lot RESERVATION flag (also added via ALTER for older DBs below). When 1
    -- the lot is a held/reserved entry: shown in a distinct colour, kept out
    -- of booked/invoice totals, and blocking that lot_no for other sellers.
    reserved INTEGER DEFAULT 0,
    -- GODOWN-ONLY entry flag (also added via ALTER for older DBs in the
    -- migrations block below). When 1 the row is not an auction booking at
    -- all: the seller handed the goods over for STORAGE under the godown
    -- utility. Such a row carries real bags/weight and a seller, numbers
    -- itself out of its own G-series (godown_lot_prefix) rather than the
    -- trade's allocation, and is excluded from every money and statutory
    -- reader exactly the way the reserved flag is — pricing, invoices,
    -- commission bills, payments, the Spices Board exports. The Godown
    -- Register (Reports -> Registers) is the one place it is counted.
    godown INTEGER DEFAULT 0,
    -- Record-lock columns (also added via ALTER for older DBs in the
    -- migrations block below). See POST /api/lots/lock in server.js for
    -- semantics. Defined here so fresh DBs get the columns + the
    -- idx_lots_locked index on the very first boot.
    locked_at TEXT DEFAULT NULL,
    locked_by TEXT DEFAULT NULL,
    -- Carry-forward marker (also added via ALTER for older DBs in the
    -- migrations block below). Holds the SOURCE auction id when this lot
    -- was carried forward from a previous auction's unsold lot (see
    -- POST /api/auctions/:id/carry-forward). NULL for normally-entered
    -- lots. Used for reporting + to make carry-forward idempotent (a lot
    -- number already present in the destination is skipped on re-run).
    carried_from_auction_id INTEGER DEFAULT NULL,
    -- Set when the lot is paid out via the lot-wise Payments screen's bank
    -- export (also added via ALTER for older DBs below). Local datetime string.
    -- A non-NULL value means "already paid": the row is badged "Paid on <date>",
    -- shown in a distinct colour, made non-selectable, and kept out of any
    -- further bank export so a lot can never be paid twice.
    paid_at TEXT DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (auction_id) REFERENCES auctions(id),
    FOREIGN KEY (trader_id) REFERENCES traders(id)
  )`);

  // ── INVOICES (INV.DBF — sales invoices) ────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER,
    ano TEXT NOT NULL,
    date TEXT NOT NULL,
    state TEXT DEFAULT '',
    sale TEXT DEFAULT 'L',
    invo TEXT NOT NULL,
    buyer TEXT DEFAULT '',
    buyer1 TEXT DEFAULT '',
    gstin TEXT DEFAULT '',
    place TEXT DEFAULT '',
    lot TEXT DEFAULT '',
    bag INTEGER DEFAULT 0,
    qty REAL DEFAULT 0,
    price REAL DEFAULT 0,
    amount REAL DEFAULT 0,
    gunny REAL DEFAULT 0,
    pava_hc REAL DEFAULT 0,
    ins REAL DEFAULT 0,
    cgst REAL DEFAULT 0,
    sgst REAL DEFAULT 0,
    igst REAL DEFAULT 0,
    tcs REAL DEFAULT 0,
    rund REAL DEFAULT 0,
    tot REAL DEFAULT 0,
    addl_chg REAL DEFAULT 0,
    addl_name TEXT DEFAULT '',
    -- Per-invoice "No Transport & Insurance" flag. When 1, this invoice
    -- carries no transport/insurance: pava_hc + ins are 0, the PDF hides
    -- both rows, and the Tally voucher skips both ledgers. Toggled from the
    -- Invoices tab (and settable at generation). Also added via ALTER for
    -- older DBs in the migrations block below.
    no_ti INTEGER DEFAULT 0,
    -- Proforma vs original tax invoice. is_proforma=1 rows are saved proforma
    -- documents, EXCLUDED from every statutory/analytical reader. raised_invo
    -- records the original number a proforma was later raised as (empty =
    -- still pending). See migrations block for the ALTERs on upgraded DBs.
    is_proforma INTEGER DEFAULT 0,
    raised_invo TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── PURCHASES (PURCHASE.DBF — purchase invoices for registered dealers)
  wrapped.exec(`CREATE TABLE IF NOT EXISTS purchases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER,
    ano TEXT NOT NULL,
    date TEXT NOT NULL,
    state TEXT DEFAULT '',
    br TEXT DEFAULT '',
    name TEXT DEFAULT '',
    add_line TEXT DEFAULT '',
    place TEXT DEFAULT '',
    gstin TEXT DEFAULT '',
    invo TEXT DEFAULT '',
    qty REAL DEFAULT 0,
    amount REAL DEFAULT 0,
    cgst REAL DEFAULT 0,
    sgst REAL DEFAULT 0,
    igst REAL DEFAULT 0,
    rund REAL DEFAULT 0,
    total REAL DEFAULT 0,
    tds REAL DEFAULT 0,
    -- ── Lot-wise document marker (flag_lotwise_purchase) ─────────────
    -- Empty/NULL lot_no = the classic SELLER-WISE row: one purchase
    -- invoice covering EVERY lot that dealer sold in the trade. That is
    -- what every row written before this feature is, and what rows keep
    -- being when the flag is off — so readers that don't care about the
    -- mode can ignore both columns and behave exactly as before.
    --
    -- Non-empty lot_no = a LOT-WISE row: this invoice covers exactly ONE
    -- lot, named here. lot_id pins the precise lots row so a reprint
    -- rebuilds the right single line even after a lot number is reused
    -- in a later trade (lot numbers are only unique within an auction).
    -- lot_id is nullable because a trade can be deleted and re-imported
    -- under fresh lot ids; lot_no + auction_id is the durable fallback.
    lot_no TEXT DEFAULT '',
    lot_id INTEGER DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── BILLS (BILL.DBF — bills of supply for unregistered/agriculturist)
  wrapped.exec(`CREATE TABLE IF NOT EXISTS bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ano TEXT NOT NULL,
    date TEXT NOT NULL,
    state TEXT DEFAULT '',
    br TEXT DEFAULT '',
    crpt TEXT DEFAULT '',
    bil INTEGER DEFAULT 0,
    name TEXT DEFAULT '',
    add_line TEXT DEFAULT '',
    pla TEXT DEFAULT '',
    pstate TEXT DEFAULT '',
    st_code TEXT DEFAULT '',
    crr TEXT DEFAULT '',
    pan TEXT DEFAULT '',
    qty REAL DEFAULT 0,
    cost REAL DEFAULT 0,
    igst REAL DEFAULT 0,
    net REAL DEFAULT 0,
    -- Per-lot snapshot (JSON) captured at generation time so the Bill of
    -- Supply PDF can always render the LOT NO / PRICE / VALUE columns even
    -- if the underlying lots are later edited, deleted, or re-imported.
    line_items TEXT DEFAULT '',
    -- ── Lot-wise document marker (flag_lotwise_bills) ────────────────
    -- Same contract as purchases.lot_no / lot_id: empty lot_no = the
    -- classic SELLER-WISE bill covering every lot that planter sold in
    -- the trade (what all pre-existing rows are); non-empty = a LOT-WISE
    -- bill covering exactly the one lot named here. Note this is about
    -- how many DOCUMENTS exist, not how many lines they carry —
    -- line_items above has always been per-lot within one bill.
    lot_no TEXT DEFAULT '',
    lot_id INTEGER DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── DEBIT NOTES ────────────────────────────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS debit_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ano TEXT NOT NULL,
    date TEXT NOT NULL,
    state TEXT DEFAULT '',
    name TEXT DEFAULT '',
    note_no TEXT DEFAULT '',
    amount REAL DEFAULT 0,
    cgst REAL DEFAULT 0,
    sgst REAL DEFAULT 0,
    igst REAL DEFAULT 0,
    total REAL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── DEBIT NOTES — PLANTER ──────────────────────────────────
  // Same schema as `debit_notes`, but scoped to PLANTER / agriculturist
  // sellers (sourced from the `bills` / bills-of-supply table) rather than
  // registered-dealer purchases. Kept in a separate table so the two DN
  // streams have independent trade-wise numbering and never collide.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS debit_notes_planter (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ano TEXT NOT NULL,
    date TEXT NOT NULL,
    state TEXT DEFAULT '',
    name TEXT DEFAULT '',
    note_no TEXT DEFAULT '',
    amount REAL DEFAULT 0,
    cgst REAL DEFAULT 0,
    sgst REAL DEFAULT 0,
    igst REAL DEFAULT 0,
    total REAL DEFAULT 0,
    -- ── Lot-wise document marker (flag_lotwise_dn_planter) ───────────
    -- Same contract as purchases/bills: empty lot_no = the classic
    -- SELLER-WISE planter DN covering the planter's whole grade-1 service
    -- charge for the trade (what all pre-existing rows are); non-empty =
    -- a LOT-WISE DN whose amount is the commission + handling on the ONE
    -- grade-1 lot named here. The DN PDF renders stored amounts, so this
    -- marker never changes how an existing row prints.
    lot_no TEXT DEFAULT '',
    lot_id INTEGER DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── ROUTE DISTANCES (e-way bill <DISTANCE> field) ──────────
  // Saved per (from_pin, to_pin) pair, normalised so the smaller PIN
  // is always stored first — that way A↔B and B↔A share one row. Used
  // by the To Tally → 🗺️ E-way Bill Distance UI: user looks up the
  // distance once on the NIC portal, types it in, and every invoice
  // between the same two PINs (this auction and all future ones) picks
  // it up automatically.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS route_distances (
    from_pin TEXT NOT NULL,
    to_pin TEXT NOT NULL,
    km INTEGER NOT NULL,
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (from_pin, to_pin)
  )`);

  // ── AUCTION RATES (per-trade snapshot of a rate in force) ─────
  //
  // A rate lives in company_settings as ONE current value, so changing it
  // changed it for every trade — including closed ones. The reported case:
  // gunny was ₹150 while trade 20 was billed, two invoices were left
  // unraised, the rate moved to ₹200 for trade 21, and those two leftovers
  // then billed gunny at 200 while their 90 siblings carried 150. One trade,
  // two rates, and the register no longer footed.
  //
  // So a rate is PINNED to the trade the first time an invoice is generated
  // for it (see pinAuctionRates), and every later build — a leftover invoice,
  // a re-print, a raise-original — reads the pin instead of the live setting.
  // The invariant: every invoice in one trade bills that rate identically,
  // whatever Settings says later.
  //
  // Key/value rather than a column per rate: only `gunny_rate` is pinned
  // today (the one reported), and pinning another is then one line in
  // PINNED_RATE_KEYS with no migration.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS auction_rates (
    auction_id INTEGER NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    pinned_at TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (auction_id, key)
  )`);

  // ── LOT ALLOCATIONS (per-trade per-branch lot-number ranges) ──
  // Each row reserves a contiguous range of lot numbers (e.g. 001-080)
  // for one branch within one trade. The Lot Entry workflow validates
  // every saved lot's lot_no against these ranges so two field-staff
  // users in different branches can't collide on the same lot number.
  // Ranges are inclusive on both ends and may have an optional alpha
  // prefix (e.g. A001-A080) — see parseLotNo() in server.js.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS lot_allocations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER NOT NULL,
    branch TEXT NOT NULL,
    start_lot TEXT NOT NULL,
    end_lot TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (auction_id) REFERENCES auctions(id)
  )`);

  // ── AUDIT LOG ──────────────────────────────────────────────
  wrapped.exec(`CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id INTEGER,
    details TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── SETTINGS HISTORY ───────────────────────────────────────
  // Append-only change log for selected Rates & Charges settings
  // (gunny_rate, transport, insurance, discount_pct, discount_days,
  // dealer_days). One row per value change, written by updateSettings()
  // in company-config.js. Surfaced in the Settings → Rates & Charges
  // panel: hovering/focusing a rate field shows its history below.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS settings_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    username TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_settings_history_key
    ON settings_history(key, id)`);

  // ── LOGIN HISTORY ──────────────────────────────────────────
  // Per-login tracking: IP, device type, username. Used by:
  //   - the desktop admin Users → Login History panel
  //   - the mobile bridge's /api/auth/login (writes a row each login)
  // Capped to last ~100 entries per user by the login handler.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS login_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    ip TEXT DEFAULT '',
    user_agent TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  )`);

  // ── SESSION ALERTS (concurrent-login notices) ─────────────
  // One row per "someone else signed in" notice, addressed to a user who
  // was ALREADY signed in at the time. Written by both login handlers
  // (/api/login and the mobile bridge's /api/auth/login), drained by the
  // /api/session-alerts poll on the desktop UI. Rows are per-recipient:
  // two admins online when a third signs in produce two rows.
  //
  // `kind` is 'admin_login' today; kept open so future notice types
  // (forced sign-out, licence change) can share the same poll+banner.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS session_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'admin_login',
    actor_username TEXT NOT NULL DEFAULT '',
    actor_role TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    device TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    acked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  )`);

  // ── IMPORT LOG (Task 8 — "Import Old Data") ───────────────
  // One row per import run (preview, dry-run, or actual import). Used
  // by the Import Old Data → History panel so the admin can audit
  // what was imported, when, by whom, and how many rows landed.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS import_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    module TEXT NOT NULL,
    filename TEXT DEFAULT '',
    dry_run INTEGER DEFAULT 0,
    total INTEGER DEFAULT 0,
    imported INTEGER DEFAULT 0,
    skipped INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    errors TEXT DEFAULT '',
    user_id INTEGER,
    username TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    -- JSON array of target-table primary key IDs created by this import.
    -- Drives the "Undo this import" action on the Import Old Data screen:
    -- to roll back, we DELETE rows in the target table whose id is in
    -- this list, snapshot the DB first, then stamp undone_at.
    inserted_ids TEXT DEFAULT '',
    undone_at TEXT DEFAULT '',
    -- JSON array of the rows this import skipped as duplicates, each
    -- { row, keys:{col:val,…}, reason }. Lets the Import Old Data screen
    -- show WHICH rows were skipped and WHY (intra-file repeat vs already
    -- in the DB) instead of only a bare count.
    skipped_details TEXT DEFAULT ''
  )`);

  // ── GRADE-2 BOOKING ALERTS ─────────────────────────────────
  // One row per fired alert. Existence of rows IS the per-auction state
  // machine: no 'manager' row for an auction → the manager alert can still
  // fire; a 'manager' row present + grade-2 weight has grown since → the
  // 'superior' escalation can fire. Each (auction_id, level) fires once.
  // `channels` is a JSON blob recording per-channel send status (inapp /
  // whatsapp / email). Written by grade2-alerts.js; surfaced in-app via
  // GET /api/grade2-alerts and acknowledged via POST /api/grade2-alerts/:id/ack.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS grade2_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER NOT NULL,
    level TEXT NOT NULL,                -- 'manager' | 'superior'
    grade2_weight REAL DEFAULT 0,
    total_weight REAL DEFAULT 0,
    ratio REAL DEFAULT 0,               -- grade2_weight / total_weight (0..1)
    threshold REAL DEFAULT 0,           -- threshold ratio in effect (0..1)
    lot_count INTEGER DEFAULT 0,
    message TEXT DEFAULT '',
    channels TEXT DEFAULT '',           -- JSON: { inapp, whatsapp, email } statuses
    acknowledged_at TEXT DEFAULT NULL,
    acknowledged_by TEXT DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (auction_id) REFERENCES auctions(id)
  )`);
  wrapped.exec(
    'CREATE INDEX IF NOT EXISTS idx_grade2_alerts_auction ON grade2_alerts(auction_id, level)'
  );

  // Records each lot-range reassignment so the tile UI can flag
  // recently-moved lots and admins can audit branch transfers.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS reassign_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER NOT NULL,
    from_branch TEXT NOT NULL,
    to_branch TEXT NOT NULL,
    start_lot TEXT NOT NULL,
    end_lot TEXT NOT NULL,
    user_id INTEGER,
    username TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // Mobile-operator requests to reassign a lot-number range between
  // branches. The operator raises a request from the field; an admin
  // approves (which performs the real reassignment via the same code
  // path as a direct admin reassign) or denies with a note. Status
  // flows pending -> approved | denied. seen_at is stamped once the
  // operator has viewed the decision (clears the in-app badge).
  wrapped.exec(`CREATE TABLE IF NOT EXISTS lot_reassign_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER NOT NULL,
    from_branch TEXT NOT NULL,
    to_branch TEXT NOT NULL,
    start_lot TEXT NOT NULL,
    end_lot TEXT NOT NULL,
    reason TEXT DEFAULT '',
    lots TEXT DEFAULT '',
    requester_user_id INTEGER,
    requester_username TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by_user_id INTEGER,
    decided_by_username TEXT DEFAULT '',
    decision_note TEXT DEFAULT '',
    decided_at TEXT DEFAULT NULL,
    seen_at TEXT DEFAULT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  // `lots` holds a JSON array of the exact (possibly disjoint) lot numbers
  // requested. Empty when the request used the legacy start/end range.
  // ALTER for DBs created before this column existed (idempotent).
  try { wrapped.exec("ALTER TABLE lot_reassign_requests ADD COLUMN lots TEXT DEFAULT ''"); } catch (_) {}
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_lot_reassign_requests_auction_status
    ON lot_reassign_requests(auction_id, status)`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_lot_reassign_requests_requester
    ON lot_reassign_requests(requester_user_id, status)`);

  // Forensic record of every "Delete All" wipe. Captures the operator,
  // the affected resource, how many rows actually went away, where the
  // pre-wipe backup landed, and the client IP — so a misclick can be
  // traced and recovered from the snapshot.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS delete_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    resource TEXT NOT NULL,
    deleted_count INTEGER DEFAULT 0,
    cascade_counts TEXT DEFAULT '',
    backup_path TEXT DEFAULT '',
    user_id INTEGER,
    username TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── GST LOOKUP API STATE (gstincheck.co.in credits cache) ──
  // Single-row cache (id pinned to 1) of the last-observed credit/quota
  // envelope from the GST lookup API. Refreshed opportunistically on every
  // real GSTIN lookup so the Settings → Integrations card + topbar pill can
  // render "X searches left" without burning a paid lookup. last_response_raw
  // stores the trimmed JSON envelope (minus the large `data` blob) for audit.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS gst_api_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    credits_remaining INTEGER,
    credits_total INTEGER,
    plan_expires_at TEXT,
    last_checked_at TEXT,
    last_response_raw TEXT
  )`);

  // ── GST LOOKUP API STATE, PER PROVIDER ─────────────────────
  // Supersedes the single-row cache above. Two services can answer a GSTIN
  // (gstincheck.co.in and gstinapi.in) and each sells its own credits, so
  // one shared row made the Settings card show the OTHER provider's balance
  // — and pointed "recharge" at a plan the operator had already topped up.
  // One row per provider id; the selected provider decides which is read.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS gst_provider_state (
    provider TEXT PRIMARY KEY,
    credits_remaining INTEGER,
    credits_total INTEGER,
    plan_expires_at TEXT,
    last_checked_at TEXT,
    last_http_status INTEGER,
    last_response_raw TEXT
  )`);
  // One-time carry-over: whatever the old single row holds was observed
  // through gstincheck (the only provider that existed when it was written).
  try {
    const legacy = wrapped.get('SELECT * FROM gst_api_state WHERE id = 1');
    const already = wrapped.get("SELECT provider FROM gst_provider_state WHERE provider = 'gstincheck'");
    if (legacy && !already) {
      wrapped.run(
        `INSERT INTO gst_provider_state
           (provider, credits_remaining, credits_total, plan_expires_at, last_checked_at, last_response_raw)
         VALUES ('gstincheck', ?, ?, ?, ?, ?)`,
        [legacy.credits_remaining, legacy.credits_total, legacy.plan_expires_at,
         legacy.last_checked_at, legacy.last_response_raw]
      );
    }
  } catch (_) { /* fresh DB — nothing to carry over */ }

  // ── WHATSAPP CLOUD API ─────────────────────────────────────
  // Single-row credential + template store (id pinned to 1). DB-side
  // fallback for the WhatsApp config; process.env values take priority at
  // read time (see _waConfig in server.js). Kept OUT of company_settings on
  // purpose — that table is exposed to the browser via the settings flat
  // endpoint, and the access token / app secret must never reach the client.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS whatsapp_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    access_token TEXT DEFAULT '',
    phone_id TEXT DEFAULT '',
    waba_id TEXT DEFAULT '',
    app_secret TEXT DEFAULT '',
    verify_token TEXT DEFAULT '',
    display_number TEXT DEFAULT '',
    tpl_document TEXT DEFAULT '',
    tpl_document_lang TEXT DEFAULT 'en',
    tpl_text TEXT DEFAULT '',
    tpl_text_lang TEXT DEFAULT 'en',
    -- Portal sign-in codes. This MUST be a template Meta approved in the
    -- AUTHENTICATION category — the other two here are UTILITY, and putting
    -- a one-time code through a utility template is the kind of
    -- category mismatch that gets an account reviewed. Blank = the portal
    -- cannot send codes over WhatsApp and says so rather than guessing.
    tpl_otp TEXT DEFAULT '',
    tpl_otp_lang TEXT DEFAULT 'en',
    -- Authentication templates carry a button (Meta requires one): 'copy'
    -- for a copy-code button, 'none' for a template approved without one.
    -- The button needs the code passed a SECOND time as its own component,
    -- so the shape has to be known before the send, not after it fails.
    tpl_otp_button TEXT DEFAULT 'copy',
    enabled INTEGER DEFAULT 1,
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  wrapped.exec("INSERT OR IGNORE INTO whatsapp_config (id) VALUES (1)");

  // Outbound/inbound message log. Every Cloud send inserts a row; the Meta
  // webhook later updates `status`/`error` by `wamid` as delivery receipts
  // arrive (sent → delivered → read, or failed). `ref_type`/`ref_id` tie a
  // message back to the purchase/invoice/debit-note it was sent for.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wamid TEXT DEFAULT '',
    direction TEXT NOT NULL DEFAULT 'out',
    phone TEXT DEFAULT '',
    msg_type TEXT DEFAULT '',
    caption TEXT DEFAULT '',
    status TEXT DEFAULT 'queued',
    error TEXT DEFAULT '',
    ref_type TEXT DEFAULT '',
    ref_id TEXT DEFAULT '',
    -- Last ten digits of the phone column, written at insert. The gate in
    -- wa-compliance.js keys every per-contact counter on it; see the
    -- migration of the same name for why it is persisted and not computed.
    phone_key TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // Inbound messages (replies) recorded from the webhook. Primarily a log;
  // also signals that a contact's 24h customer-service window is open.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS whatsapp_inbound (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wamid TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    body TEXT DEFAULT '',
    received_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── WHATSAPP CONSENT LEDGER ────────────────────────────────
  // Who has agreed to be messaged, who has asked us to stop, and — the part
  // Meta actually asks a business to be able to produce — WHERE each of
  // those came from.
  //
  // This table is the fix for the 2026-11-04 account disablement ("breach of
  // Terms of Acceptable Use"). Before it existed there was nowhere to record
  // an opt-in, so every send rested on the assumption that a phone number in
  // the master implied permission; and an inbound "STOP" was written to
  // whatsapp_inbound, read by nobody, and the greetings kept going. See
  // wa-compliance.js for the rules this table feeds.
  //
  // KEYED ON THE LAST TEN DIGITS, not the number as typed. The send log
  // holds 91 + ten, the masters mostly hold the bare ten, and an operator
  // entering an opt-out by hand types whatever they were read over the
  // phone — all three have to land on the same row or an opt-out is honoured
  // for one spelling of a number and ignored for another.
  //
  // The absence of a row is a THIRD state ("never asked") and is deliberately
  // never stored: writing it would make an untouched master look audited.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS wa_consent (
    phone_key TEXT PRIMARY KEY,                -- last 10 digits; see above
    phone TEXT DEFAULT '',                     -- as captured, for display
    status TEXT NOT NULL DEFAULT 'in',         -- 'in' | 'out'
    -- HOW MUCH an opt-out covers. 'all' (the default, and what a bare
    -- "STOP" means by Meta's own convention) silences every message,
    -- invoices included. 'marketing' is for the person who actually said
    -- "stop the birthday messages but keep sending my bills" — a real
    -- request, and one that a single total-silence setting could only
    -- answer by cutting them off from their own documents. Only an
    -- operator can record the narrower scope: no automatic reader is
    -- confident enough to infer it from words.
    scope TEXT NOT NULL DEFAULT 'all',         -- 'all' | 'marketing'
    -- HOW it was captured. 'reply' = the contact messaged us; 'button' = a
    -- template Stop tap; 'operator' = typed in from a call or a signed form;
    -- 'meta' = Meta refused a send because the user had stopped us;
    -- 'import' = a bulk legacy capture.
    source TEXT DEFAULT 'operator',
    basis TEXT DEFAULT '',                     -- the evidence, in words
    note TEXT DEFAULT '',                      -- what they actually said
    party_type TEXT DEFAULT '',                -- 'seller' | 'buyer' when known
    party_id INTEGER,
    -- First opt-in and LATEST opt-out are both kept. An auditor asks "since
    -- when did you have permission" and "when did you stop"; one column
    -- overwritten by the other loses whichever answer is needed.
    opted_in_at TEXT,
    opted_out_at TEXT,
    updated_by TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_wa_consent_status ON wa_consent(status)`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_wa_consent_party ON wa_consent(party_type, party_id)`);

  // ── WHATSAPP POLICY LOG ────────────────────────────────────
  // What the compliance gate DECIDED, as against what was sent. Deliberately
  // a separate table from whatsapp_messages, for two reasons:
  //
  //   • The send log answers "where does this document stand?", and readers
  //     resolve that by taking the NEWEST row per (ref_type, ref_id). In
  //     `warn` mode a message is allowed out despite a verdict against it,
  //     so writing that verdict to the send log would put a row newer than
  //     the real send in front of every reader and make a delivered invoice
  //     read as refused.
  //   • "Which rule fires most often, and against whom?" is the question
  //     this table exists to answer, and it wants a row per DECISION —
  //     including the ones that allowed the message through.
  //
  // An ENFORCED refusal still writes its own row to whatsapp_messages with
  // status 'blocked'; that one is the document's true latest state, because
  // nothing was sent. Only the reasoning lives here.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS wa_policy_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone_key TEXT DEFAULT '',                 -- last 10 digits, as wa_consent
    phone TEXT DEFAULT '',
    cls TEXT DEFAULT '',                       -- 'marketing' | 'utility' | 'service'
    code TEXT DEFAULT '',                      -- 'opted_out' | 'no_optin' | 'too_soon' | …
    reason TEXT DEFAULT '',                    -- the sentence shown to the operator
    -- 'enforce' = the send was refused; 'warn' = it went anyway and this row
    -- is the only record that it should not have.
    mode TEXT DEFAULT 'enforce',
    msg_type TEXT DEFAULT '',
    ref_type TEXT DEFAULT '',
    ref_id TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_wa_policy_at ON wa_policy_log(created_at)`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_wa_policy_code ON wa_policy_log(code, created_at)`);

  // ── BIRTHDAY GREETINGS (send-once ledger) ──────────────────
  // One row per greeting ATTEMPT, for sellers (`traders.id`) and buyers
  // (`buyers.id`). See birthday-greetings.js.
  //
  // The partial unique index below is the whole point of the table: it
  // makes "greeted at most once per party per calendar year" a database
  // guarantee rather than a convention, so a server restart, a second
  // operator, or a manual send racing the automatic sweep cannot
  // double-greet anyone. Because it is restricted to status='sent', a
  // FAILED attempt still records itself and leaves the year's slot open
  // for a retry.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS birthday_greetings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    party_type TEXT NOT NULL,                  -- 'seller' | 'buyer'
    party_id INTEGER NOT NULL,                 -- traders.id / buyers.id
    greet_year TEXT NOT NULL,                  -- 'YYYY' the greeting counts against
    greet_date TEXT DEFAULT '',                -- 'YYYY-MM-DD' the birthday fell on
    name TEXT DEFAULT '',                      -- snapshot; the master may be renamed
    phone TEXT DEFAULT '',
    mode TEXT DEFAULT 'manual',                -- 'auto' (daily sweep) | 'manual'
    -- Who pressed Send ('' for the unattended sweep). WhatsApp sends are
    -- deliberately outside the generic activity log (see auditMutations), so
    -- this ledger is the only place that answers "who greeted this party".
    sent_by TEXT DEFAULT '',
    status TEXT DEFAULT 'failed',              -- 'sent' | 'failed'
    wamid TEXT DEFAULT '',                     -- joins to whatsapp_messages for receipts
    error TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  wrapped.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_birthday_once
                  ON birthday_greetings(party_type, party_id, greet_year)
                  WHERE status = 'sent'`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_birthday_date
                  ON birthday_greetings(greet_date)`);

  // ── SELLER REMINDERS (cooldown ledger) ─────────────────────
  // One row per "you haven't booked in a while" attempt. See
  // seller-reminders.js.
  //
  // NOTE the difference from birthday_greetings above: a reminder RECURS,
  // so there is no unique index. The guard is a WINDOW — "when did we last
  // actually reach this seller?" — which is why only rows with
  // status='sent' are consulted: a failed attempt must not buy a seller
  // weeks of silence. The index is on (trader_id, status) because that
  // MAX(created_at) lookup runs once per candidate seller.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS seller_reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trader_id INTEGER NOT NULL,                -- traders.id
    name TEXT DEFAULT '',                      -- snapshot; the master may be renamed
    phone TEXT DEFAULT '',
    last_booked TEXT DEFAULT '',               -- auction date the reminder was based on
    days_since INTEGER,                        -- NULL for a never-booked seller
    mode TEXT DEFAULT 'manual',                -- 'auto' (daily sweep) | 'manual'
    sent_by TEXT DEFAULT '',                   -- operator; '' for the sweep
    status TEXT DEFAULT 'failed',              -- 'sent' | 'failed'
    wamid TEXT DEFAULT '',                     -- joins to whatsapp_messages for receipts
    error TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_seller_reminder_trader
                  ON seller_reminders(trader_id, status)`);

  // ── PAYMENT ADVANCES ───────────────────────────────────────
  // Per-seller, per-auction advance already paid to a seller. Entered on
  // the Payments tab's "Advance" column and deducted from the payable
  // (Payable = Net Amount − Advance). Keyed by UPPER(TRIM(name)) so it
  // survives minor name-casing differences and joins cleanly to the
  // lot-derived seller rollup in getPaymentSummary().
  wrapped.exec(`CREATE TABLE IF NOT EXISTS payment_advances (
    auction_id INTEGER NOT NULL,
    name_key TEXT NOT NULL,
    name TEXT NOT NULL,
    advance REAL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (auction_id, name_key)
  )`);

  // ── LOT ADVANCES ───────────────────────────────────────────
  // Per-LOT advance already paid out, recorded by "Pay Advance" on the
  // lot-wise Payments screen. Deliberately NOT the same store as
  // payment_advances above, which is the classic screen's per-SELLER figure:
  //
  //   • a lot-wise advance has to stay attributable to ONE lot, or the row
  //     cannot badge it and the lot's payable cannot be netted off;
  //   • the two screens would otherwise overwrite each other's number, and
  //     getBankPaymentData already skips the seller-level advance on
  //     lot-picked exports precisely because it can't be split across lots.
  //
  // lot_id is the PRIMARY KEY — one advance per lot, so every reader can join
  // 1:1 without fanning the lot rows out and doubling the sums. auction_id is
  // carried (denormalised from lots) so the per-trade reads never need a join.
  // bank_id names the account the advance actually WENT to, which need not be
  // the account the remaining balance will later be paid into; it is validated
  // against the lot's own trader on write (a trader_banks id belonging to
  // another seller would misroute money — see the bank-pin ownership rule).
  wrapped.exec(`CREATE TABLE IF NOT EXISTS lot_advances (
    lot_id INTEGER PRIMARY KEY,
    auction_id INTEGER NOT NULL,
    advance REAL DEFAULT 0,
    bank_id INTEGER,
    paid_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── BUYER RECEIPTS ─────────────────────────────────────────
  // Money RECEIVED from a buyer against a sales invoice (Payments → Receipts).
  // Many rows per invoice (part payments). The invoice is identified the way
  // the buyer knows it, NOT by invoices.id: a proforma is replaced by its
  // original when raised (new row, new id) but keeps printing the same PI
  // number, so a receipt taken against the draft must still land on the
  // original. ref_type 'PF' = proforma number (ref_no), 'IN' = an original
  // billed directly (sale + ref_no). buyer_key = UPPER(TRIM(invoices.buyer)).
  // See auction-reports.getReceiptRows for the matching.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS buyer_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id INTEGER NOT NULL,
    buyer_key TEXT NOT NULL,
    sale TEXT DEFAULT '',
    ref_type TEXT NOT NULL,
    ref_no TEXT NOT NULL,
    invno_label TEXT DEFAULT '',
    amount REAL NOT NULL,
    rdate TEXT NOT NULL,
    mode TEXT DEFAULT '',
    reference TEXT DEFAULT '',
    note TEXT DEFAULT '',
    created_by TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_buyer_receipts_auction ON buyer_receipts(auction_id)`);
  // Receipt number (prefix + running number, editable per receipt). Unique
  // install-wide, case-insensitive; legacy rows from before the column carry ''.
  try { wrapped.exec("ALTER TABLE buyer_receipts ADD COLUMN receipt_no TEXT DEFAULT ''"); } catch (_) {}
  try { wrapped.exec("ALTER TABLE buyer_receipts ADD COLUMN updated_by TEXT DEFAULT ''"); } catch (_) {}
  try { wrapped.exec("ALTER TABLE buyer_receipts ADD COLUMN updated_at TEXT DEFAULT ''"); } catch (_) {}
  try { wrapped.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_buyer_receipts_no
                        ON buyer_receipts(UPPER(TRIM(receipt_no))) WHERE TRIM(COALESCE(receipt_no,'')) <> ''`); } catch (_) {}

  // ── DELIVERY CHALLANS ISSUED ───────────────────────────────
  // One row per challan PRINTED (flag_delivery_chalan). Until this existed a
  // challan left no trace at all: the serial counter advanced and the PDF went
  // to the printer, so the office had a paper book and the app knew nothing —
  // there was no way to answer "which challans went out last week?" or to
  // reconcile the book against the lots that actually moved.
  //
  // Keyed on the challan NUMBER, not an autoincrement: the number IS the
  // document's identity, and re-printing a lost challan under its own number
  // must update that row rather than add a second one claiming the same
  // serial. (A typed-over number is a deliberate one-off — see
  // leConfirmChalan — and lands here under the number actually printed.)
  //
  // The despatch fields (vehicle, mode, receiver, time) are facts about the
  // consignment that are typed at print time and exist nowhere else, so they
  // are stored rather than re-derived. `lots` is the lot-number list the
  // challan covered, kept as text because a challan is a snapshot: the lots
  // may later be re-priced, re-allocated or deleted, and the gate pass still
  // said what it said.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS delivery_chalans (
    chalan_no TEXT PRIMARY KEY,
    serial INTEGER,
    auction_id INTEGER,
    date TEXT DEFAULT '',
    time TEXT DEFAULT '',
    branch TEXT DEFAULT '',
    veh TEXT DEFAULT '',
    mode TEXT DEFAULT '',
    receiver TEXT DEFAULT '',
    lot_count INTEGER DEFAULT 0,
    bags REAL DEFAULT 0,
    qty REAL DEFAULT 0,
    value REAL DEFAULT 0,
    lots TEXT DEFAULT '',
    created_by TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  // The register reads by date; a challan book is always consulted as a date
  // range ("what went out in October?").
  try { wrapped.exec(`CREATE INDEX IF NOT EXISTS idx_dc_date ON delivery_chalans(date)`); } catch (_) {}

  // ── GODOWN MOVEMENTS ───────────────────────────────────────
  // One row per release of stored stock into an auction (flag_godown). A
  // godown lot row holds what is IN STORE NOW — every move decrements its
  // bags/qty — so this table is both the history and the only place the
  // ORIGINAL received quantity can be recovered from (received = balance +
  // SUM(moved)). That split is deliberate: the lot row means "what is in the
  // godown", which is what every existing reader of a lot row would assume,
  // and nothing had to be taught a new rule to stay correct.
  //
  // src_lot_id   the godown entry stock left (stays, possibly at zero).
  // dest_lot_id  the auction lot created by the move. Kept so the register
  //              can name where stock went, and so a move can be undone.
  // advance_recovered  how much of the godown entry's outstanding advance
  //              rode along onto the new lot (lot_advances), recovered from
  //              that sale's payment. The operator chooses it per move — the
  //              proportional share is only the proposal.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS godown_movements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    src_lot_id INTEGER NOT NULL,
    dest_lot_id INTEGER,
    dest_auction_id INTEGER NOT NULL,
    dest_lot_no TEXT DEFAULT '',
    bags INTEGER DEFAULT 0,
    qty REAL DEFAULT 0,
    advance_recovered REAL DEFAULT 0,
    user_id TEXT DEFAULT '',
    moved_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (src_lot_id) REFERENCES lots(id),
    FOREIGN KEY (dest_auction_id) REFERENCES auctions(id)
  )`);

  // ── CUSTOMER PORTAL ────────────────────────────────────────
  // The self-service door at /my: a seller or buyer signs in with their own
  // phone number and downloads the documents raised in THEIR name. Four
  // tables, all owned by customer-portal.js.
  //
  // ── Why there is no UNIQUE on phone_key ──────────────────────────
  // One phone number may hold SEVERAL parties. That is a deliberate business
  // decision (2026-11-13): in this trade a household or a group of planters
  // commonly shares one handset, and the alternative — refusing the second
  // person until they produce their own number — would lock roughly half the
  // seller base out of their own paperwork. The master bears this out: of the
  // 1,288 sellers who hold a document, 601 sit on a number another seller
  // also uses.
  //
  // The cost is stated plainly so nobody has to rediscover it: whoever holds
  // the handset sees every party bound to it. The containment is that a link
  // is a DELIBERATE grant — nothing is visible until a row here says so, and
  // an admin can revoke any single link without touching the others.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS party_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- 'seller' → traders.id, 'buyer' → buyers.id. Kept as a kind+id pair
    -- rather than two nullable FK columns so one index serves both.
    party_kind TEXT NOT NULL,
    party_id INTEGER NOT NULL,
    -- Last TEN digits, the same normalisation whatsapp_messages.phone_key
    -- uses. Persisted rather than computed so the login lookup is an index
    -- hit and not a scan with five nested replace() calls.
    phone_key TEXT NOT NULL,
    -- 'active' | 'revoked'. Revoked rows are kept: who could once see what
    -- is exactly the question asked after a dispute.
    status TEXT NOT NULL DEFAULT 'active',
    -- 'seeded'  the one-time import from the phone on the master
    -- 'admin'   bound by hand on the Customer Access screen
    -- 'auto'    created when a document was raised for a party that had no
    --           link yet (see autoEnrol in customer-portal.js)
    -- 'claim'   bound by the party themselves (reserved; not yet built)
    source TEXT NOT NULL DEFAULT 'admin',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    created_by TEXT DEFAULT '',
    revoked_at TEXT DEFAULT NULL,
    revoked_by TEXT DEFAULT ''
  )`);

  // One row per OTP issued. `code_hash` rather than the code: this table is
  // in every backup that leaves the building, and a readable OTP column
  // would make the backup a skeleton key for the portal.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS party_otp (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone_key TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    consumed_at TEXT DEFAULT NULL,
    channel TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // Portal sessions are deliberately NOT rows in `sessions`. That table is
  // FK'd to users(id) and wired into checkDuplicateLogin, the idle
  // auto-logout window, login_history and the concurrent-admin notices —
  // putting customers through it would make them appear on the Users screen
  // and let one seller signing in bump another off.
  //
  // Keyed on the PHONE, not on a party: one number may hold several parties
  // (see party_links above), so the session authenticates a handset and the
  // party list is resolved per request from the live links. Revoking a link
  // therefore takes effect on the next request, not at next sign-in.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS party_sessions (
    token TEXT PRIMARY KEY,
    phone_key TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    last_used_at TEXT DEFAULT (datetime('now','localtime')),
    expires_at TEXT NOT NULL,
    device TEXT DEFAULT '',
    ip TEXT DEFAULT ''
  )`);

  // Every document a customer actually pulled. This is the audit trail that
  // answers "who downloaded that bill" — the one question a shared-handset
  // login makes it important to be able to answer.
  wrapped.exec(`CREATE TABLE IF NOT EXISTS party_downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone_key TEXT NOT NULL,
    party_kind TEXT NOT NULL,
    party_id INTEGER NOT NULL,
    doc_kind TEXT NOT NULL,
    doc_id INTEGER NOT NULL,
    doc_no TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);

  // ── INDEXES ────────────────────────────────────────────────
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_traders_name ON traders(name)',
    'CREATE INDEX IF NOT EXISTS idx_lots_auction ON lots(auction_id)',
    'CREATE INDEX IF NOT EXISTS idx_lots_lot ON lots(lot_no)',
    'CREATE INDEX IF NOT EXISTS idx_lots_name ON lots(name)',
    'CREATE INDEX IF NOT EXISTS idx_lots_buyer ON lots(buyer)',
    'CREATE INDEX IF NOT EXISTS idx_lots_sale ON lots(sale)',
    'CREATE INDEX IF NOT EXISTS idx_invoices_date ON invoices(date)',
    'CREATE INDEX IF NOT EXISTS idx_invoices_sale ON invoices(sale, invo)',
    'CREATE INDEX IF NOT EXISTS idx_purchases_date ON purchases(date)',
    'CREATE INDEX IF NOT EXISTS idx_purchases_name ON purchases(name)',
    'CREATE INDEX IF NOT EXISTS idx_bills_date ON bills(date)',
    'CREATE INDEX IF NOT EXISTS idx_bills_name ON bills(name)',
    'CREATE INDEX IF NOT EXISTS idx_buyers_buyer ON buyers(buyer)',
    'CREATE INDEX IF NOT EXISTS idx_buyers_buyer1 ON buyers(buyer1)',
    'CREATE INDEX IF NOT EXISTS idx_lot_alloc_auction ON lot_allocations(auction_id)',
    // Both directions are read per row on the Godown screens: by source (the
    // entry's own history + its moved total) and by destination (what a lot
    // was released from).
    'CREATE INDEX IF NOT EXISTS idx_godown_mv_src ON godown_movements(src_lot_id)',
    'CREATE INDEX IF NOT EXISTS idx_godown_mv_dest ON godown_movements(dest_lot_id)',
    'CREATE INDEX IF NOT EXISTS idx_login_history_user ON login_history(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_login_history_created ON login_history(created_at DESC)',
    // The session-alert poll runs every 15s per signed-in admin and only
    // ever asks for one user's unacked rows — index that exact predicate.
    'CREATE INDEX IF NOT EXISTS idx_session_alerts_inbox ON session_alerts(user_id, acked, id)',
    // Duplicate-login checks hit sessions by user on every login attempt.
    'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
    // Fast lookup for seller uniqueness checks (cr / tel / pan are the
    // de-dup keys used by the unified create-seller path).
    'CREATE INDEX IF NOT EXISTS idx_traders_cr  ON traders(cr)',
    'CREATE INDEX IF NOT EXISTS idx_traders_tel ON traders(tel)',
    'CREATE INDEX IF NOT EXISTS idx_traders_pan ON traders(pan)',
    // FK child-side index. SQLite auto-indexes the parent side of a FK
    // (traders.id is PK) but not the child column, so every DELETE FROM
    // traders triggers a full scan of trader_banks to check for orphans.
    // Without this, bulk seller deletion is O(N·M) — quadratic.
    'CREATE INDEX IF NOT EXISTS idx_trader_banks_trader ON trader_banks(trader_id)',
    // Webhook delivery-receipt updates look up the originating send by its
    // Meta message id; the send-log panel filters by recipient.
    'CREATE INDEX IF NOT EXISTS idx_wa_messages_wamid ON whatsapp_messages(wamid)',
    'CREATE INDEX IF NOT EXISTS idx_wa_messages_phone ON whatsapp_messages(phone)',
    'CREATE INDEX IF NOT EXISTS idx_payment_advances_auction ON payment_advances(auction_id)',
    // Every lot-advance read is "all advances in this trade" — the lot-wise
    // search, the bank export's deduction and the payments roll-up all scan
    // by auction_id, never by lot_id alone.
    'CREATE INDEX IF NOT EXISTS idx_lot_advances_auction ON lot_advances(auction_id)',
    // Portal login: "which parties does this handset open?" runs on every
    // single portal request, so it must be an index hit.
    'CREATE INDEX IF NOT EXISTS idx_party_links_phone ON party_links(phone_key, status)',
    // The Customer Access screen asks the reverse: "is this seller linked?"
    'CREATE INDEX IF NOT EXISTS idx_party_links_party ON party_links(party_kind, party_id, status)',
    // One active link per (party, phone) — binding the same pair twice is a
    // double-click, not a second grant. Partial so a revoked row can be
    // re-granted later without tripping it.
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_party_links_live
       ON party_links(party_kind, party_id, phone_key) WHERE status = 'active'`,
    'CREATE INDEX IF NOT EXISTS idx_party_otp_phone ON party_otp(phone_key, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_party_sessions_phone ON party_sessions(phone_key)',
    'CREATE INDEX IF NOT EXISTS idx_party_downloads_party ON party_downloads(party_kind, party_id, id DESC)',
  ];
  for (const idx of indexes) { try { wrapped.exec(idx); } catch (e) {} }

  // ── MIGRATIONS (for existing databases created before schema changes) ──
  const migrations = [
    // Per-user home branch. Existing installs get the column blank, which
    // means "no branch lock" — behaviour is unchanged until an admin
    // assigns one from Users → Branch.
    "ALTER TABLE users ADD COLUMN branch TEXT DEFAULT ''",
    // Account lock. Existing installs get NULL / '' — i.e. every account
    // stays active, so behaviour is unchanged until an admin locks someone
    // from Users → Lock.
    "ALTER TABLE users ADD COLUMN locked_at TEXT DEFAULT NULL",
    "ALTER TABLE users ADD COLUMN locked_by TEXT DEFAULT ''",
    // Per-import undo: existing DBs need the two new columns added so
    // the Undo button on the History panel can find inserted rows and
    // mark the entry as rolled back.
    "ALTER TABLE import_log ADD COLUMN inserted_ids TEXT DEFAULT ''",
    "ALTER TABLE import_log ADD COLUMN undone_at TEXT DEFAULT ''",
    // Per-row skipped-duplicate breakdown so the History panel can show
    // which rows were skipped and why (intra-file repeat vs already in DB).
    "ALTER TABLE import_log ADD COLUMN skipped_details TEXT DEFAULT ''",
    // Bank branch name — populated by the IFSC auto-lookup in seller edit.
    "ALTER TABLE trader_banks ADD COLUMN branch TEXT DEFAULT ''",
    // Current / Savings account type, captured in the seller bank details.
    "ALTER TABLE trader_banks ADD COLUMN account_type TEXT DEFAULT ''",
    // Price-check gate timestamp — see auctions schema for semantics.
    "ALTER TABLE auctions ADD COLUMN price_checked_at TEXT DEFAULT ''",
    "ALTER TABLE auctions ADD COLUMN price_checked_ever_at TEXT DEFAULT ''",
    'ALTER TABLE purchases ADD COLUMN auction_id INTEGER',
    'ALTER TABLE invoices ADD COLUMN auction_id INTEGER',
    'ALTER TABLE bills ADD COLUMN auction_id INTEGER',
    "ALTER TABLE bills ADD COLUMN line_items TEXT DEFAULT ''",
    'ALTER TABLE debit_notes ADD COLUMN auction_id INTEGER',
    "ALTER TABLE buyers ADD COLUMN code TEXT DEFAULT ''",
    "ALTER TABLE buyers ADD COLUMN cadd2 TEXT DEFAULT ''",
    "ALTER TABLE buyers ADD COLUMN email TEXT DEFAULT ''",
    "ALTER TABLE buyers ADD COLUMN tdsq TEXT DEFAULT ''",
    "ALTER TABLE buyers ADD COLUMN sbl TEXT DEFAULT ''",
    // Consignee SBL + PAN — added via ALTER so existing DBs gain them on
    // upgrade. Blank on every existing row, which is exactly "not supplied":
    // the invoice's Shipped-To block simply omits an identifier it has no
    // value for, so behaviour is unchanged until someone fills them in.
    "ALTER TABLE buyers ADD COLUMN csbl TEXT DEFAULT ''",
    "ALTER TABLE buyers ADD COLUMN cpan TEXT DEFAULT ''",
    // TAN (optional, gated by flag_tan) on sellers + buyers. Added via ALTER
    // for existing DBs so the feature works on upgrade without a rebuild.
    "ALTER TABLE traders ADD COLUMN tan TEXT DEFAULT ''",
    "ALTER TABLE buyers ADD COLUMN tan TEXT DEFAULT ''",
    // Legacy per-seller "user id" from the source export — captured by the
    // Sellers import. Added via ALTER so existing DBs gain the column on
    // upgrade; otherwise the import's dynamic INSERT (which lists every
    // module field as a column) would fail with "no such column: user_id".
    "ALTER TABLE traders ADD COLUMN user_id TEXT DEFAULT ''",
    // Discount GST columns (per-lot, when flag_disc_gst is ON)
    'ALTER TABLE lots ADD COLUMN dcgst REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN dsgst REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN digst REAL DEFAULT 0',
    // Reserved price — gated by flag_reserved_price on the client.
    // See lots schema for semantics. The leading control_price ADD
    // covers installs that briefly seeded that name (single dev cycle);
    // the UPDATE migrates any values; then reserved_price is added.
    'ALTER TABLE lots ADD COLUMN control_price REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN reserved_price REAL DEFAULT 0',
    'UPDATE lots SET reserved_price = control_price WHERE reserved_price = 0 AND control_price > 0',
    // Lot RESERVATION status (distinct from reserved_price above). When 1 the
    // lot is a "held" entry: shown in a reserved colour, kept out of
    // booked/invoice totals, and — because lot_no is unique per auction —
    // unavailable to other sellers. Cleared (→0) when converted to a booking.
    'ALTER TABLE lots ADD COLUMN reserved INTEGER DEFAULT 0',
    // Godown-only entry (storage, not an auction booking). See the lots
    // schema above for semantics. Added for older DBs so toggling
    // flag_godown on later finds the column already there.
    'ALTER TABLE lots ADD COLUMN godown INTEGER DEFAULT 0',
    // Last real user interaction on a session — see the sessions schema above.
    // NULL on existing rows, which the auto sign-out treats as "never reported"
    // and falls back to last_used_at for, so an older client keeps behaving
    // exactly as it does today.
    'ALTER TABLE sessions ADD COLUMN last_active_at TEXT',
    // ASP invoice traceability — when a lot is first invoiced as an ASP
    // sale (state=Kerala), `lots.invo` gets the ASP invoice number AND a
    // copy is preserved here. Then when the same lot is invoiced as an
    // ISP sale (state=Tamil Nadu) later, `lots.invo` is overwritten with
    // the ISP invoice number, but `lots.asp_invo` keeps the original ASP
    // ref. This lets the sales list show both numbers side-by-side.
    "ALTER TABLE lots ADD COLUMN asp_invo TEXT DEFAULT ''",
    // ── Dual-view planter calculation columns ─────────────────
    // calculateLot() chooses ISP vs ASP rules based on cfg.business_state,
    // then writes the active view into pqty/prate/puramt. The Tally URD
    // voucher needs ISP values regardless of which mode dad is currently in,
    // so we now ALWAYS persist BOTH calculations on every save:
    //   isp_pqty/isp_prate/isp_puramt → planter side as ISP would compute
    //   asp_pqty/asp_prate/asp_puramt → planter side as ASP would compute
    // The legacy pqty/prate/puramt columns continue to mirror whichever
    // matches the current business_state, so the existing UI / reports /
    // exports keep working unchanged. Reports that need a specific view
    // (like the URD Tally voucher) read the prefixed columns directly.
    'ALTER TABLE lots ADD COLUMN isp_pqty REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN isp_prate REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN isp_puramt REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN asp_pqty REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN asp_prate REAL DEFAULT 0',
    'ALTER TABLE lots ADD COLUMN asp_puramt REAL DEFAULT 0',
    // Per-lot bank pin — used by the mobile PWA workflow so a seller with
    // multiple bank accounts can have a specific one stamped on each lot.
    // Falls back to the trader's default bank (trader_banks.is_default=1)
    // for lots that don't pin one explicitly.
    'ALTER TABLE lots ADD COLUMN bank_id INTEGER',
    // Trader contact channels added in the mobile PWA workflow. Both
    // optional; whatsapp falls back to tel in the UI when blank.
    "ALTER TABLE traders ADD COLUMN whatsapp TEXT DEFAULT ''",
    "ALTER TABLE traders ADD COLUMN email TEXT DEFAULT ''",
    // Seller date of birth — create/edit, Sellers import, Import Old Data.
    "ALTER TABLE traders ADD COLUMN dob TEXT DEFAULT ''",
    // Buyer date of birth — same shape as traders.dob. Added for birthday
    // greetings; harmless on an install with the feature off.
    "ALTER TABLE buyers ADD COLUMN dob TEXT DEFAULT ''",
    // Operator behind a manual birthday greeting; blank for the daily sweep.
    "ALTER TABLE birthday_greetings ADD COLUMN sent_by TEXT DEFAULT ''",
    // ── Indexable recipient key on the send log ───────────────
    // The compliance gate asks three questions per send — "when did this
    // contact last get a marketing message", "how many have they had in 24h",
    // "has Meta ever delivered to this number" — and all three key on the
    // LAST TEN DIGITS, because the log stores 91 + ten while the masters hold
    // the bare ten. Computing that with substr(replace(...)) in the WHERE
    // clause cannot use an index, so a 250-row bulk run became 750 full scans
    // of the log. Persisting the key at insert time (see _waLog) makes all
    // three index lookups instead.
    "ALTER TABLE whatsapp_messages ADD COLUMN phone_key TEXT DEFAULT ''",
    // Backfill every row written before the column existed. Idempotent: the
    // WHERE clause only touches rows whose key is still blank.
    `UPDATE whatsapp_messages
        SET phone_key = substr(replace(replace(replace(replace(replace(IFNULL(phone,''),' ',''),'-',''),'+',''),'(',''),')',''), -10)
      WHERE (phone_key IS NULL OR phone_key = '') AND IFNULL(phone,'') <> ''`,
    // Created here rather than in the `indexes` list above: that list runs
    // BEFORE the migrations, so on an upgraded database the column does not
    // exist yet and the CREATE INDEX silently fails into the try/catch.
    'CREATE INDEX IF NOT EXISTS idx_wa_messages_key_at ON whatsapp_messages(phone_key, created_at)',
    // Scope of an opt-out; see the wa_consent DDL. Existing rows default to
    // 'all', which is the stricter reading and therefore the safe one.
    "ALTER TABLE wa_consent ADD COLUMN scope TEXT NOT NULL DEFAULT 'all'",
    // Distance for e-way bill <DISTANCE> field on ISP sales vouchers.
    // Populated manually per-invoice from the To Tally → 🗺️ E-way Bill
    // Distance UI: user looks up the value on NIC's Pin-to-Pin Distance
    // Search page (or Google Maps), pastes it here, clicks Save. Value
    // is then emitted verbatim on the next voucher regen.
    'ALTER TABLE invoices ADD COLUMN distance_km INTEGER',
    // Additional Charge — sum(cardamom) × cfg.addl_charge_value, sits
    // below the Round on/off line. addl_name carries the user-defined
    // ledger label (also used as the Tally ledger name in XML).
    "ALTER TABLE invoices ADD COLUMN addl_chg REAL DEFAULT 0",
    "ALTER TABLE invoices ADD COLUMN addl_name TEXT DEFAULT ''",
    // Per-invoice lorry / truck number. Set from the Invoices tab via a
    // bulk-action button; emitted into the e-way bill <VEHICLENUMBER>
    // (and BASICSHIPVESSELNO) fields when generating sales vouchers
    // so dad doesn't have to type it into Tally manually.
    'ALTER TABLE invoices ADD COLUMN lorry_no TEXT',
    // Drop legacy pincodes/pin_distances tables that supported the old
    // haversine auto-compute path. We replaced that with the manual-
    // override workflow (above), so these tables are now dead weight.
    // IF EXISTS makes this idempotent — fresh DBs have nothing to drop;
    // upgraded DBs shed the orphan tables on next restart.
    'DROP TABLE IF EXISTS pin_distances',
    'DROP TABLE IF EXISTS pincodes',
    // One-time data fix: backfill the denormalised seller columns on
    // lots that were entered via the mobile PWA before the POST /api/lots
    // handler started copying from `traders`. UPDATE..FROM isn't supported
    // by older SQLite builds bundled with sql.js, so we use correlated
    // subqueries. Idempotent — the WHERE clause only touches lots whose
    // denormalised column is empty (or NULL) AND a trader row exists.
    `UPDATE lots SET name = (SELECT name FROM traders WHERE traders.id = lots.trader_id)
       WHERE (name IS NULL OR name = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET cr = (SELECT cr FROM traders WHERE traders.id = lots.trader_id)
       WHERE (cr IS NULL OR cr = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET pan = (SELECT pan FROM traders WHERE traders.id = lots.trader_id)
       WHERE (pan IS NULL OR pan = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET tel = (SELECT tel FROM traders WHERE traders.id = lots.trader_id)
       WHERE (tel IS NULL OR tel = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET padd = (SELECT padd FROM traders WHERE traders.id = lots.trader_id)
       WHERE (padd IS NULL OR padd = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET ppla = (SELECT ppla FROM traders WHERE traders.id = lots.trader_id)
       WHERE (ppla IS NULL OR ppla = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET ppin = (SELECT pin FROM traders WHERE traders.id = lots.trader_id)
       WHERE (ppin IS NULL OR ppin = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET pstate = (SELECT pstate FROM traders WHERE traders.id = lots.trader_id)
       WHERE (pstate IS NULL OR pstate = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET pst_code = (SELECT pst_code FROM traders WHERE traders.id = lots.trader_id)
       WHERE (pst_code IS NULL OR pst_code = '') AND trader_id IS NOT NULL`,
    `UPDATE lots SET aadhar = (SELECT aadhar FROM traders WHERE traders.id = lots.trader_id)
       WHERE (aadhar IS NULL OR aadhar = '') AND trader_id IS NOT NULL`,
    // Per-lot record lock. When locked_at is set, the row becomes
    // uneditable for non-admins, both directly (PUT/DELETE /api/lots,
    // bulk lot mutations, calculate) and indirectly (sales invoice /
    // purchase / debit-note edit/delete/revert that would touch the lot).
    // Admins can always edit. Only an admin can clear the lock.
    // locked_by carries the username of whoever set the lock — purely
    // for audit/UI display; permission is decided from req.user.role.
    // The whole feature collapses to a no-op when flag_lot_lock is off.
    'ALTER TABLE lots ADD COLUMN locked_at TEXT DEFAULT NULL',
    'ALTER TABLE lots ADD COLUMN locked_by TEXT DEFAULT NULL',
    // Paid-out marker for the lot-wise Payments screen (see CREATE comment).
    'ALTER TABLE lots ADD COLUMN paid_at TEXT DEFAULT NULL',
    // Immediate-payment flag — drives whether the per-lot early-payment
    // discount is calculated (only computed for lots flagged 1).
    'ALTER TABLE lots ADD COLUMN immediate_payment INTEGER DEFAULT 0',
    // Lot-validation gate (flag_lot_validation). Stamped on a clean
    // "Validate Entered Lots" confirm; cleared by any lot insert/edit/
    // delete. Blocks price import (mode='price') until re-validated.
    "ALTER TABLE auctions ADD COLUMN lots_validated_at TEXT DEFAULT ''",
    // Per-invoice "No Transport & Insurance" flag — when 1 the invoice's
    // transport + insurance are 0 (hidden in PDF + Tally). See
    // buildSalesInvoice() and POST /api/invoices/:id/no-ti.
    'ALTER TABLE invoices ADD COLUMN no_ti INTEGER DEFAULT 0',
    // Per-auction "settlement discount applied" flag for the Payments tab.
    // Discount is display-only (never changes Payable) and opt-in: it stays
    // 0 until the operator clicks "Calculate All Discounts", which flips this
    // to 1 so getPaymentSummary + the statements/exports surface the
    // days-based settlement discount for every seller at once.
    'ALTER TABLE auctions ADD COLUMN discount_applied INTEGER DEFAULT 0',
    // Main / holding depot for "Close Depot" lot pushback (see the auctions
    // CREATE above). Added via ALTER for existing DBs so the feature works on
    // upgrade without a rebuild.
    "ALTER TABLE auctions ADD COLUMN main_branch TEXT DEFAULT ''",
    // Form-D "Place of auction", set per trade when the auction is created
    // (see the auctions CREATE above). Added via ALTER for existing DBs; the
    // '' default is the pre-existing behaviour, so an untouched install keeps
    // falling back to the configured branch.
    "ALTER TABLE auctions ADD COLUMN place TEXT DEFAULT ''",
    // Carry-forward marker: the source auction id an unsold lot was carried
    // from (see POST /api/auctions/:id/carry-forward). Added via ALTER for
    // existing DBs so the feature works on upgrade without a rebuild.
    'ALTER TABLE lots ADD COLUMN carried_from_auction_id INTEGER DEFAULT NULL',
    // Per-bag empty gunny weight stored at lot-entry time. The mobile Lot
    // Entry "Weight w/ Gunny" mode records the per-bag tare here so the edit
    // screen can reconstruct the gross-with-gunny figure (net = wt w/ gunny −
    // bags × gunny). Missing this column made the mobile lot save/update fail
    // with "table lots has no column named gunny" on upgraded DBs.
    'ALTER TABLE lots ADD COLUMN gunny REAL DEFAULT 0',
    // Invoice split group set during Price Entry. Lots with the same
    // (buyer, invoice_group) are billed together; a buyer's lots that carry
    // different groups fan out into separate sales invoices at generation.
    // 0 (the default) means "no split" — the buyer's whole set is one invoice.
    'ALTER TABLE lots ADD COLUMN invoice_group INTEGER DEFAULT 0',
    // Proforma vs original (tax) sales invoices. is_proforma=1 marks a saved
    // proforma document — it is EXCLUDED from every statutory/analytical
    // reader (Tally XML, GST journals, collection report, DBF, dashboards).
    // raised_invo, on a proforma row, records the original invoice number it
    // was later raised as (empty = still pending / not yet shipped).
    'ALTER TABLE invoices ADD COLUMN is_proforma INTEGER DEFAULT 0',
    "ALTER TABLE invoices ADD COLUMN raised_invo TEXT DEFAULT ''",
    // Proforma number stamped on a lot when a proforma is generated for it.
    // lots.invo stays the ORIGINAL-invoice gate; a priced lot with an empty
    // invo is still "pending original" regardless of any proforma.
    "ALTER TABLE lots ADD COLUMN proforma_invo TEXT DEFAULT ''",
    // Per-lot snapshot (JSON) of the line items an invoice was built from,
    // written at generation. The PDF normally rebuilds live from `lots` for
    // the freshest figures; this is what it falls back to when that rebuild
    // finds nothing — instead of collapsing to a single "—" summary row and
    // losing the LOT NO / RATE columns. Mirrors bills.line_items, which has
    // carried the same snapshot for Bills of Supply.
    "ALTER TABLE invoices ADD COLUMN line_items TEXT DEFAULT ''",
    // Free-text dummy code entered per lot in Price Entry. Purely an
    // operator-facing tag used to group / find lots while pricing — it is
    // not part of any invoice, voucher or statutory export.
    "ALTER TABLE lots ADD COLUMN dummy_code TEXT DEFAULT ''",
    // Dummy SELLER IDENTITY — substituted for the real name / phone /
    // CR-GSTIN / grade on the e-Auction (Spices Board) CSV and Form C
    // ONLY. Set in bulk from the Lots tab ("🎭 Dummy Details"). Blank on
    // a lot means "no dummy" and the real column is used, so adding these
    // changes nothing until an operator fills one in.
    "ALTER TABLE lots ADD COLUMN dummy_name TEXT DEFAULT ''",
    "ALTER TABLE lots ADD COLUMN dummy_tel TEXT DEFAULT ''",
    "ALTER TABLE lots ADD COLUMN dummy_cr TEXT DEFAULT ''",
    "ALTER TABLE lots ADD COLUMN dummy_grade TEXT DEFAULT ''",
    // ── Seller FK on the document tables ──────────────────────────────
    // These four tables identified their seller by NAME alone, and seller
    // names repeat: a real master holds 522 names shared by 2+ sellers
    // (MANIKANDAN ×19, MURUGAN ×22), each with their own GSTIN and bank
    // account. Every reader that resolved a seller from one of these rows
    // therefore had to guess, and a reprint of a duplicated name merged two
    // sellers' lots onto one document.
    //
    // `lots` already carries trader_id (→ traders.id, unique). These columns
    // let a document record WHICH seller it was raised for, so reprints and
    // reports stop guessing. Nullable on purpose: historical rows are
    // backfilled where the lots resolve unambiguously and left NULL where
    // they don't, and every reader falls back to the name when it is NULL.
    'ALTER TABLE purchases ADD COLUMN trader_id INTEGER',
    'ALTER TABLE bills ADD COLUMN trader_id INTEGER',
    'ALTER TABLE debit_notes ADD COLUMN trader_id INTEGER',
    'ALTER TABLE debit_notes_planter ADD COLUMN trader_id INTEGER',
    // Backfill those FKs from the lots each document was raised from.
    //
    // ONLY where the answer is certain: the lots behind one (trade, seller
    // name) must all point at the SAME trader. Where a duplicated name split
    // its lots across two masters the document is left NULL rather than
    // guessed at — every reader falls back to the name for those, exactly as
    // it did before, so a NULL is never worse than the old behaviour.
    //
    // Idempotent (`WHERE trader_id IS NULL`), so it is safe on every start and
    // picks up rows that become resolvable after a seller is corrected.
    //
    // The outer table is referenced by its FULL NAME, not an alias — sql.js
    // raises "no such column" on outer-ALIAS references inside a nested
    // subquery (same engine limitation noted in auction-reports.js).
    `UPDATE purchases SET trader_id = (
        SELECT MIN(l.trader_id) FROM lots l
         WHERE l.auction_id = purchases.auction_id
           AND UPPER(TRIM(l.name)) = UPPER(TRIM(purchases.name))
           AND l.trader_id IS NOT NULL)
      WHERE trader_id IS NULL AND auction_id IS NOT NULL
        AND (SELECT COUNT(DISTINCT l.trader_id) FROM lots l
              WHERE l.auction_id = purchases.auction_id
                AND UPPER(TRIM(l.name)) = UPPER(TRIM(purchases.name))
                AND l.trader_id IS NOT NULL) = 1`,
    `UPDATE bills SET trader_id = (
        SELECT MIN(l.trader_id) FROM lots l
         WHERE l.auction_id = bills.auction_id
           AND UPPER(TRIM(l.name)) = UPPER(TRIM(bills.name))
           AND l.trader_id IS NOT NULL)
      WHERE trader_id IS NULL AND auction_id IS NOT NULL
        AND (SELECT COUNT(DISTINCT l.trader_id) FROM lots l
              WHERE l.auction_id = bills.auction_id
                AND UPPER(TRIM(l.name)) = UPPER(TRIM(bills.name))
                AND l.trader_id IS NOT NULL) = 1`,
    `UPDATE debit_notes SET trader_id = (
        SELECT MIN(l.trader_id) FROM lots l
         WHERE l.auction_id = debit_notes.auction_id
           AND UPPER(TRIM(l.name)) = UPPER(TRIM(debit_notes.name))
           AND l.trader_id IS NOT NULL)
      WHERE trader_id IS NULL AND auction_id IS NOT NULL
        AND (SELECT COUNT(DISTINCT l.trader_id) FROM lots l
              WHERE l.auction_id = debit_notes.auction_id
                AND UPPER(TRIM(l.name)) = UPPER(TRIM(debit_notes.name))
                AND l.trader_id IS NOT NULL) = 1`,
    // debit_notes_planter has no auction_id — matched through `ano` instead.
    // TRIM both sides: single-digit trade numbers are space-padded in places.
    `UPDATE debit_notes_planter SET trader_id = (
        SELECT MIN(l.trader_id) FROM lots l JOIN auctions a ON a.id = l.auction_id
         WHERE TRIM(a.ano) = TRIM(debit_notes_planter.ano)
           AND UPPER(TRIM(l.name)) = UPPER(TRIM(debit_notes_planter.name))
           AND l.trader_id IS NOT NULL)
      WHERE trader_id IS NULL
        AND (SELECT COUNT(DISTINCT l.trader_id) FROM lots l JOIN auctions a ON a.id = l.auction_id
              WHERE TRIM(a.ano) = TRIM(debit_notes_planter.ano)
                AND UPPER(TRIM(l.name)) = UPPER(TRIM(debit_notes_planter.name))
                AND l.trader_id IS NOT NULL) = 1`,
    // ── Lot-wise document columns (flag_lotwise_* family) ─────────────
    // See the CREATE TABLE comment above for semantics. The important
    // property for upgrades: the DEFAULT is '' / NULL, so every existing
    // row is automatically stamped "seller-wise" — which is what it is.
    // No backfill runs and no historical document changes meaning.
    "ALTER TABLE purchases ADD COLUMN lot_no TEXT DEFAULT ''",
    'ALTER TABLE purchases ADD COLUMN lot_id INTEGER',
    "ALTER TABLE bills ADD COLUMN lot_no TEXT DEFAULT ''",
    'ALTER TABLE bills ADD COLUMN lot_id INTEGER',
    "ALTER TABLE debit_notes_planter ADD COLUMN lot_no TEXT DEFAULT ''",
    'ALTER TABLE debit_notes_planter ADD COLUMN lot_id INTEGER',
    // ── Invoice HOLD ("stopped") — set per lot in Price Entry ─────
    // The operator knows at pricing time that a lot must not be billed yet
    // (goods not shipped, a dispute, a buyer asking to wait). Before this
    // the only way to hold one back was to remember not to tick it, which a
    // Generate All run defeats. A held lot is skipped by EVERY path that
    // raises an original, and the hold is cleared from the same screen that
    // set it. 0 = normal, 1 = held, so every existing lot is normal.
    "ALTER TABLE lots ADD COLUMN invoice_hold INTEGER DEFAULT 0",
    // Backfill auction_rates for trades ALREADY billed, so a leftover invoice
    // raised after the setting moved still bills the rate its siblings did.
    // Without this the pin only protects trades billed from now on, and the
    // very case that prompted it — two unraised invoices in a closed trade —
    // would still come out at the new rate.
    //
    // The rate is read back off the FIRST invoice of the trade
    // (gunny / bags), not an average across them: on a trade the bug has
    // already split, an average is a number that was never charged to
    // anyone, while the first invoice is the rate that was in force when
    // billing started. Guarded with bag > 0 AND gunny > 0 so a
    // no-gunny trade pins nothing and keeps following the live setting.
    // OR IGNORE: a trade pinned at generation time is never overwritten.
    `INSERT OR IGNORE INTO auction_rates (auction_id, key, value)
     SELECT i.auction_id, 'gunny_rate', CAST(ROUND(i.gunny * 1.0 / i.bag, 2) AS TEXT)
       FROM invoices i
      WHERE i.auction_id IS NOT NULL AND i.bag > 0 AND i.gunny > 0
        AND i.id = (SELECT MIN(i2.id) FROM invoices i2
                     WHERE i2.auction_id = i.auction_id AND i2.bag > 0 AND i2.gunny > 0)`,
    // Portal sign-in codes over WhatsApp — see the whatsapp_config schema.
    "ALTER TABLE whatsapp_config ADD COLUMN tpl_otp TEXT DEFAULT ''",
    "ALTER TABLE whatsapp_config ADD COLUMN tpl_otp_lang TEXT DEFAULT 'en'",
    "ALTER TABLE whatsapp_config ADD COLUMN tpl_otp_button TEXT DEFAULT 'copy'",
    // ── invoices.buyer_id — the buyer side of the customer portal ──
    //
    // Every SELLER document already carries trader_id (bills, purchases and
    // both debit-note tables, 100% populated), so "whose document is this?"
    // has an exact answer on that side. Sales invoices never had the
    // equivalent: the buyer is a NAME plus a GSTIN, and party names repeat.
    // A portal that scoped on the name alone would hand one buyer another
    // buyer's invoices the first time two of them shared a name.
    //
    // The backfill is deliberately CONSERVATIVE — it writes an id only where
    // the match is unambiguous, and leaves the rest NULL:
    //   1. name + GSTIN both agree, and exactly one buyer matches
    //   2. failing that, name alone, and exactly one buyer carries that name
    // An invoice still NULL after this is simply never portal-visible. That
    // is the right failure: a document nobody can reach is a support call,
    // a document the wrong person can reach is a breach.
    'ALTER TABLE invoices ADD COLUMN buyer_id INTEGER',
    `UPDATE invoices SET buyer_id = (
        SELECT b.id FROM buyers b
         WHERE UPPER(TRIM(b.buyer)) = UPPER(TRIM(invoices.buyer))
           AND UPPER(TRIM(COALESCE(b.gstin,''))) = UPPER(TRIM(COALESCE(invoices.gstin,'')))
       )
      WHERE buyer_id IS NULL
        AND TRIM(COALESCE(buyer,'')) <> ''
        AND (SELECT COUNT(*) FROM buyers b
              WHERE UPPER(TRIM(b.buyer)) = UPPER(TRIM(invoices.buyer))
                AND UPPER(TRIM(COALESCE(b.gstin,''))) = UPPER(TRIM(COALESCE(invoices.gstin,'')))) = 1`,
    `UPDATE invoices SET buyer_id = (
        SELECT b.id FROM buyers b
         WHERE UPPER(TRIM(b.buyer)) = UPPER(TRIM(invoices.buyer))
       )
      WHERE buyer_id IS NULL
        AND TRIM(COALESCE(buyer,'')) <> ''
        AND (SELECT COUNT(*) FROM buyers b
              WHERE UPPER(TRIM(b.buyer)) = UPPER(TRIM(invoices.buyer))) = 1`,
  ];
  for (const m of migrations) {
    try { wrapped.exec(m); console.log('Migration applied:', m); }
    catch (e) { /* column already exists — ignore */ }
  }

  // ── Untie stored stock from trades (table rebuild) ────────────────
  //
  // A godown entry is stock in store: it sits there until some part of it is
  // released, which may be weeks and several trades later. It was keyed to
  // whichever trade happened to be open when it was booked, which made the
  // Godown Register filterable by a trade the goods had nothing to do with
  // and printed a TNO column that meant nothing.
  //
  // `lots.auction_id` is NOT NULL, and SQLite cannot relax a column
  // constraint in place — it needs the create-copy-swap dance. That is a
  // rebuild of the core table, so the rules here are strict:
  //
  //   • IDEMPOTENT. Runs only while the live schema still says NOT NULL, so a
  //     restart after a successful run is a no-op.
  //   • The new schema is DERIVED FROM THE LIVE ONE, never hand-written. This
  //     table has grown ~20 columns by ALTER over its life and installs sit at
  //     different points in that history; copying the real CREATE statement
  //     and editing one token keeps every column, default and foreign key
  //     exactly as this install has them. `INSERT INTO … SELECT *` is then
  //     safe because both tables have identical column order by construction.
  //   • VERIFIED. The row count is taken before and compared after, inside
  //     the transaction — a mismatch throws, which rolls the whole thing back
  //     and leaves the original table untouched.
  //   • foreign_keys is toggled OUTSIDE the transaction: SQLite silently
  //     ignores that pragma inside one, and the swap would then fail on the
  //     references other tables hold.
  //
  // Both `lots` and `lot_advances` need it: a godown entry is paid an advance
  // exactly like a booking is, so the advance row has no trade either.
  function relaxNotNull(table, column) {
    const cur = wrapped.get(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", [table]);
    const liveSql = (cur && cur.sql) || '';
    const NOT_NULL = new RegExp(`\\b${column}\\s+INTEGER\\s+NOT\\s+NULL\\b`, 'i');
    if (!liveSql || !NOT_NULL.test(liveSql)) return false;   // already relaxed
    const tmp = `${table}_rebuild`;
    const before = wrapped.get(`SELECT COUNT(*) AS c FROM ${table}`).c;
    const idx = (wrapped.all(
      "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL", [table]) || [])
      .map(r => r.sql);
    // One token changes: the NOT NULL comes off the column. Any foreign key
    // stays — it already permits NULL, which is exactly "no trade".
    const newSql = liveSql
      .replace(NOT_NULL, `${column} INTEGER`)
      .replace(new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["'\`[]?${table}["'\`\\]]?`, 'i'),
               `CREATE TABLE ${tmp}`);
    wrapped.exec('PRAGMA foreign_keys = OFF;');
    try {
      wrapped.exec('BEGIN');
      wrapped.exec(newSql);
      wrapped.exec(`INSERT INTO ${tmp} SELECT * FROM ${table}`);
      const copied = wrapped.get(`SELECT COUNT(*) AS c FROM ${tmp}`).c;
      if (Number(copied) !== Number(before)) {
        throw new Error(`${table}: row count mismatch — ${before} before, ${copied} copied`);
      }
      wrapped.exec(`DROP TABLE ${table}`);
      wrapped.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
      for (const sql of idx) wrapped.exec(sql);
      wrapped.exec('COMMIT');
      const after = wrapped.get(`SELECT COUNT(*) AS c FROM ${table}`).c;
      console.log(`Migration: ${table}.${column} is now nullable (${after} rows preserved, ${idx.length} indexes rebuilt)`);
      return true;
    } catch (e) {
      try { wrapped.exec('ROLLBACK'); } catch (_) {}
      try { wrapped.exec(`DROP TABLE IF EXISTS ${tmp}`); } catch (_) {}
      throw e;
    } finally {
      wrapped.exec('PRAGMA foreign_keys = ON;');
    }
  }

  try {
    relaxNotNull('lots', 'auction_id');
    relaxNotNull('lot_advances', 'auction_id');
    // Now that the column accepts it, cut stored stock loose. Separate from
    // the rebuild so it still runs on an install that was already rebuilt.
    const res = wrapped.run(
      'UPDATE lots SET auction_id = NULL WHERE COALESCE(godown,0) = 1 AND auction_id IS NOT NULL');
    const n = (res && (res.changes != null ? res.changes : res.rowsModified)) || 0;
    if (n) console.log(`Migration: untied ${n} godown entr${n === 1 ? 'y' : 'ies'} from their trade`);
    // …and the advances sitting against that stock, which have no trade either.
    wrapped.run(`UPDATE lot_advances SET auction_id = NULL
                  WHERE lot_id IN (SELECT id FROM lots WHERE COALESCE(godown,0) = 1)`);
  } catch (e) {
    // Never take the app down over this: every screen works with the column
    // as it was, so a failed rebuild degrades to the previous behaviour.
    console.error('Migration: could not untie godown stock —', e.message);
  }

  // Index on locked_at — used by the Lots tab list sort/filter and by
  // the cascade-lock helpers (lotsLockedFor*) that scan by auction +
  // buyer/seller with locked_at NOT NULL. Created here (after the
  // ALTERs ran) so upgrades to an existing DB still get the index
  // without depending on the column having been declared in CREATE.
  try { wrapped.exec('CREATE INDEX IF NOT EXISTS idx_lots_locked ON lots(locked_at)'); }
  catch (_) { /* index may already exist — ignore */ }

  // One-time data fix: strip the trailing zero-decimal Excel leaves on
  // plain-digit identifier columns. Buyer/Seller XLSX imports read a phone
  // (PIN, account, aadhar…) cell as a number and stored SheetJS' formatted
  // text — "9994159282.0" — into the DB. The importer now cleans this on the
  // way in, but rows imported before that (and re-imports skipped in append
  // mode as duplicates) keep the ".0". This heals them in place.
  //
  // Provably safe & idempotent: the substr(...) transform runs ONLY when the
  // integer part is entirely digits AND the fractional part is entirely
  // zeros, so real decimals ("12.5", "1234.30"), non-numeric text ("N/A")
  // and already-clean values are all left untouched. Once cleaned, the WHERE
  // matches nothing on subsequent startups.
  const zeroDecimalCols = [
    ['traders', 'tel'], ['traders', 'whatsapp'], ['traders', 'aadhar'],
    ['traders', 'pin'], ['traders', 'pst_code'], ['traders', 'acctnum'],
    ['buyers',  'tel'], ['buyers',  'pin'], ['buyers', 'st_code'],
    ['buyers',  'cpin'], ['buyers', 'cst_code'],
    ['lots',    'tel'], ['lots',    'ppin'], ['lots', 'aadhar'],
  ];
  for (const [tbl, col] of zeroDecimalCols) {
    try {
      wrapped.run(
        `UPDATE ${tbl}
            SET ${col} = substr(${col}, 1, instr(${col}, '.') - 1)
          WHERE ${col} LIKE '%.%'
            AND substr(${col}, 1, instr(${col}, '.') - 1) <> ''
            AND substr(${col}, 1, instr(${col}, '.') - 1) NOT GLOB '*[^0-9]*'
            AND substr(${col}, instr(${col}, '.') + 1) NOT GLOB '*[^0]*'`
      );
    } catch (_) { /* column may not exist on this DB — ignore */ }
  }

  // One-time data fix: DEALER debit-note totals stored to the PAISE on an
  // install that issues documents in whole rupees (`flag_round`). Planter DNs
  // are NOT in here — they round unconditionally (planterDebitNoteTotal).
  //
  // Every DN renderer derives its "Round Off" row as
  // `total − (amount + cgst + sgst + igst)`, so a total stored to the paise
  // pinned that row at 0.00 for ever and left paise on the Grand Total —
  // e.g. 73,116.96 printed where the note should read Round Off 0.04 and a
  // Grand Total of 73,117. Generation now stores the ISSUED total
  // (calculations.js → debitNoteTotal); this heals the rows written before
  // that so the register, the CSV and the printed note agree.
  //
  // Guarded three ways: it runs only when flag_round is on, only on rows
  // whose stored total is still exactly the paise-exact sum of their own
  // components (anything hand-adjusted is left alone), and only where that
  // sum actually has paise. Idempotent — after one pass nothing matches.
  try {
    const roundOn = wrapped.get(
      "SELECT value FROM company_settings WHERE key = 'flag_round'");
    if (roundOn && String(roundOn.value) === 'true') {
      {
        const tbl = 'debit_notes';
        const fix = wrapped.run(
          `UPDATE ${tbl}
              SET total = CAST(ROUND(COALESCE(amount,0) + COALESCE(cgst,0)
                                   + COALESCE(sgst,0) + COALESCE(igst,0)) AS REAL)
            WHERE ABS(COALESCE(total,0)
                      - ROUND(COALESCE(amount,0) + COALESCE(cgst,0)
                            + COALESCE(sgst,0) + COALESCE(igst,0), 2)) < 0.005
              AND ABS(ROUND(COALESCE(amount,0) + COALESCE(cgst,0)
                          + COALESCE(sgst,0) + COALESCE(igst,0), 2)
                      - ROUND(COALESCE(amount,0) + COALESCE(cgst,0)
                            + COALESCE(sgst,0) + COALESCE(igst,0))) >= 0.005`
        );
        if (fix && fix.changes > 0) {
          console.log(`Migration: rounded ${fix.changes} ${tbl} total(s) to whole rupees (flag_round is on) — Round Off now prints`);
        }
      }
    }
  } catch (_) { /* table may not exist on a fresh DB — ignore */ }

  // (REMOVED 2026-12-14: a startup backfill that lifted planter debit-note
  // totals UP to the next rupee. Planter notes now round to the NEAREST rupee
  // — calculations.js → planterDebitNoteTotal — and that backfill ran on every
  // startup, so it would have re-ceiled each newly generated note. Notes it
  // already lifted keep the total they were issued with.)

  // One-time data fix: legacy ASP-only lots (where invo==asp_invo) had their
  // `sale` field set during the old ASP-generation logic. The current logic
  // doesn't set it (so ISP can pick the right sale type per buyer). Clear
  // those legacy rows so they show up in ISP eligibility.
  // Idempotent: subsequent runs do nothing because the rows are already
  // cleared. Safe to run on a fresh DB (no rows match the WHERE).
  try {
    const fix = wrapped.run(
      `UPDATE lots SET sale = ''
       WHERE asp_invo IS NOT NULL AND asp_invo != ''
         AND invo = asp_invo
         AND sale IS NOT NULL AND sale != ''`
    );
    if (fix && fix.changes > 0) {
      console.log(`Migration: cleared sale on ${fix.changes} ASP-only lots so ISP eligibility works`);
    }
  } catch (e) { /* ignore — column may not exist on first run */ }

  // One-time data fix: legacy invoices were stamped with the auction's
  // state (TAMIL NADU/KERALA based on physical auction location), not the
  // business context state. Retag them so the sales list can correctly
  // distinguish ASP rows from ISP rows.
  //
  // Heuristic per invoice:
  //   - If the invoice's `invo` equals `lots.asp_invo` for any of its
  //     buyer/auction lots AND those lots' current `invo` differs from
  //     `asp_invo` → invoice was the ASP step (stamp KERALA).
  //   - Else if any of those lots have `asp_invo == invo == this invoice's
  //     invo` → ASP-only run (stamp KERALA).
  //   - Otherwise → ISP invoice (stamp TAMIL NADU).
  // Safe-by-default: only updates rows we can confidently classify.
  // Idempotent: re-running produces the same labels.
  try {
    const allInvs = wrapped.all('SELECT id, auction_id, buyer, invo FROM invoices');
    let aspCount = 0, ispCount = 0;
    for (const inv of allInvs) {
      const lotMatches = wrapped.all(
        `SELECT invo, asp_invo FROM lots
         WHERE auction_id = ? AND buyer = ?
           AND (invo = ? OR asp_invo = ?)`,
        [inv.auction_id, inv.buyer, inv.invo, inv.invo]
      );
      // Determine state: ASP if this invoice matches asp_invo on any lot,
      // ISP otherwise (lots have a different ISP invo and asp_invo links
      // back to this row).
      let isASP = false;
      for (const l of lotMatches) {
        if (l.asp_invo === inv.invo) { isASP = true; break; }
        // If lot's invo == this inv's invo AND lot's asp_invo is empty,
        // this is most likely an ISP-only invoice — but COULD be an ASP
        // run pre-asp_invo column. Default to ISP context (TN).
      }
      const newState = isASP ? 'KERALA' : 'TAMIL NADU';
      wrapped.run('UPDATE invoices SET state = ? WHERE id = ?', [newState, inv.id]);
      if (isASP) aspCount++; else ispCount++;
    }
    if (aspCount + ispCount > 0) {
      console.log(`Migration: retagged ${aspCount} invoices as KERALA (ASP) and ${ispCount} as TAMIL NADU (ISP) based on lot lineage`);
    }
  } catch (e) { /* table may not exist on fresh DB — ignore */ }

  const row = wrapped.get('SELECT COUNT(*) as cnt FROM users');
  if (!row || row.cnt === 0) {
    const hash = crypto.createHash('sha256').update('admin123').digest('hex');
    wrapped.run('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', ['admin', hash, 'admin']);
    console.log('Default admin created (admin / admin123)');
  }

  console.log('Database ready at', DB_PATH, '(better-sqlite3, WAL mode)');
  return wrapped;
}

/**
 * Normalize params so callers can pass either an array or spread arguments.
 * Accepts: fn('sql', [a, b, c])  OR  fn('sql', a, b, c)  OR  fn('sql')
 */
function normalizeParams(args) {
  if (args.length === 0) return [];
  if (args.length === 1 && Array.isArray(args[0])) return args[0];
  return args;
}

function makeWrapper() {
  // sql.js note: prepared statements need .free() to release memory.
  // We create-use-free per call to keep the API simple and match the
  // existing usage patterns (no long-lived prepared statements).

  /**
   * Run a SQL with bound params and return rows as objects.
   * Internal helper used by get/all.
   *
   * PERF: builds each row from getColumnNames() + get() rather than
   * getAsObject(). getAsObject() re-derives the column-name list from the
   * statement for EVERY row, which dominates query time on wide tables —
   * measured 13.0ms vs 3.9ms (3.3x) for one `SELECT * FROM lots` page
   * (396 rows x 75 cols), with 94% of the original time spent marshalling
   * rather than executing. The column names are fixed for the lifetime of a
   * statement, so hoisting them out of the loop is free. Verified identical
   * to getAsObject() across all 36 tables / 23,345 rows, including BLOB
   * (Uint8Array) and NULL cells.
   *
   * `limit` stops stepping early — see get(), which needs only row 0.
   */
  function execStatement(sql, params, limit) {
    const stmt = rawDb.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      const cols = stmt.getColumnNames();
      const n = cols.length;
      const cap = limit == null ? Infinity : limit;
      while (rows.length < cap && stmt.step()) {
        const vals = stmt.get();
        const row = {};
        for (let i = 0; i < n; i++) row[cols[i]] = vals[i];
        rows.push(row);
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  /**
   * Run an INSERT/UPDATE/DELETE/etc with bound params (no result rows).
   */
  function runStatement(sql, params) {
    const stmt = rawDb.prepare(sql);
    try {
      stmt.run(params);
    } finally {
      stmt.free();
    }
    // sql.js doesn't expose lastInsertRowid/changes per-statement easily.
    // Use the connection-level helpers.
    return {
      lastInsertRowid: rawDb.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0] ?? 0,
      changes: rawDb.getRowsModified(),
    };
  }

  return {
    /**
     * Execute multi-statement SQL (no params, no return).
     */
    exec(sql) {
      rawDb.exec(sql);
      scheduleSave();
    },

    /**
     * Run an INSERT/UPDATE/DELETE. Accepts params as array or spread.
     */
    run(sql, ...rest) {
      const params = normalizeParams(rest);
      const info = runStatement(sql, params);
      scheduleSave();
      return info;
    },

    /**
     * SELECT one row. Returns row object or null.
     */
    get(sql, ...rest) {
      const params = normalizeParams(rest);
      // PERF: stop after the first row. This used to materialize the WHOLE
      // result set and throw all but row 0 away, so a get() on an unLIMITed
      // query paid for every matching row (e.g. 396 lots marshalled to
      // return one). Same answer, bounded cost.
      const rows = execStatement(sql, params, 1);
      return rows[0] || null;
    },

    /**
     * SELECT many rows. Returns array (possibly empty).
     */
    all(sql, ...rest) {
      const params = normalizeParams(rest);
      return execStatement(sql, params);
    },

    /**
     * Prepare a statement. sql.js doesn't naturally cache prepared
     * statements across reuses (and freeing too early causes errors),
     * so we re-prepare on each call. Slower than better-sqlite3 but
     * functionally equivalent.
     */
    prepare(sql) {
      return {
        run(...args) {
          const info = runStatement(sql, args);
          scheduleSave();
          return info;
        },
        get(...args) {
          const rows = execStatement(sql, args);
          return rows[0] || null;
        },
        all(...args) {
          return execStatement(sql, args);
        }
      };
    },

    /**
     * Wrap a function in a transaction. Implements via BEGIN/COMMIT/ROLLBACK.
     */
    transaction(fn) {
      return function (...args) {
        rawDb.run("BEGIN");
        try {
          const result = fn(...args);
          rawDb.run("COMMIT");
          scheduleSave();
          return result;
        } catch (e) {
          rawDb.run("ROLLBACK");
          throw e;
        }
      };
    },

    // Escape hatch — only for code that needs the raw sql.js Database.
    get raw() { return rawDb; }
  };
}

function getDb() {
  if (!wrapped) throw new Error('Call initDb() first');
  return wrapped;
}

function closeDb() {
  flushSave();
  if (rawDb) {
    rawDb.close();
    rawDb = null;
    wrapped = null;
  }
}

/**
 * Replace the entire database from a buffer (used by /api/system/restore).
 * Validates that the buffer is a SQLite file (header magic), opens it as a
 * fresh sql.js Database, persists to disk, then swaps it in. Throws on any
 * error so the caller can surface a clean message — the existing DB is left
 * untouched on failure.
 */
async function replaceFromBuffer(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  // SQLite files start with "SQLite format 3\0" (16 bytes).
  const magic = buf.slice(0, 16).toString('utf8').replace(/\0+$/, '');
  if (magic !== 'SQLite format 3') {
    throw new Error('Uploaded file is not a valid SQLite database');
  }
  if (!SQL) SQL = await initSqlJs();
  // Sanity-check: must open without throwing.
  let test;
  try { test = new SQL.Database(buf); } catch (e) {
    throw new Error('SQLite file is corrupt or unreadable: ' + e.message);
  }
  // Quick integrity check
  try {
    const r = test.exec('PRAGMA integrity_check');
    const ok = r && r[0] && r[0].values && r[0].values[0] && r[0].values[0][0] === 'ok';
    if (!ok) throw new Error('integrity_check did not return "ok"');
  } catch (e) {
    test.close();
    throw new Error('Integrity check failed: ' + e.message);
  }
  // Flush any pending writes from the current DB before replacing it.
  flushSave();
  // Close the live DB and swap.
  if (rawDb) { try { rawDb.close(); } catch(_){} }
  rawDb = test;
  // Persist immediately so a crash right after restore doesn't lose it.
  try {
    const out = Buffer.from(rawDb.export());
    const tmp = DB_PATH + '.tmp';
    fs.writeFileSync(tmp, out);
    fs.renameSync(tmp, DB_PATH);
  } catch (e) {
    throw new Error('Failed to persist restored DB: ' + e.message);
  }
  return { ok: true, size: buf.length };
}

module.exports = { initDb, getDb, closeDb, flushSave, replaceFromBuffer, DB_PATH };
