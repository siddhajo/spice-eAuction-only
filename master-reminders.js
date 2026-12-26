/**
 * master-reminders.js — "update the other app too" reminders.
 *
 * The Auction app and the Trade app keep SEPARATE seller and buyer lists.
 * Nothing is synced. Instead, when a seller (or one of its bank accounts) or
 * a buyer is added, changed or deleted here, this app sends a short notice to
 * the other app, which shows it in its reminder inbox (the bell in the top
 * bar) until someone marks it done. The same file runs in both apps.
 *
 *   write here ──► triggers ──► mr_outbox ──(HTTPS, every few seconds)──►
 *       other app: POST /api/master-reminders/inbox ──► mr_inbox ──► bell
 *
 * WHY TRIGGERS. Sellers and buyers are written from many places (forms, the
 * phone app, Excel imports, lot entry, bulk delete, Fix Data). A trigger
 * sees every write, whoever made it, so no path can forget to notify.
 * They only record while the link is switched on (mr_link.enabled = 1).
 *
 * The link: Settings is the bell's "Link" panel (admins): the other app's
 * address and a shared secret typed the same in both apps. The other app
 * checks the secret on every notice; a wrong or missing one is refused.
 *
 * One open reminder per party: repeated changes to the same seller merge
 * into it (the changed fields add up, a count goes up), so a 2,000-row
 * import gives at most one reminder per seller, not one per write.
 */

'use strict';

const crypto = require('crypto');

// Column → plain label. Only these count as a change worth a reminder.
const SELLER_COLS = {
  name: 'name', cr: 'GSTIN/CR', pan: 'PAN', tan: 'TAN', tel: 'phone', whatsapp: 'WhatsApp', email: 'email',
  aadhar: 'Aadhar/SBL', padd: 'address', ppla: 'place', pin: 'PIN', pstate: 'state', user_id: 'user ID', dob: 'date of birth',
};
const BANK_COLS = { acctnum: 'bank account', ifsc: 'bank account', holder_name: 'bank account', bank_name: 'bank account' };
const BUYER_COLS = {
  buyer: 'buyer code', buyer1: 'name', code: 'code', sbl: 'SBL', add1: 'address', add2: 'address', pla: 'place', pin: 'PIN',
  state: 'state', gstin: 'GSTIN', pan: 'PAN', tan: 'TAN', tel: 'phone', ti: 'TI', sale: 'sale type', email: 'email',
  cbuyer1: 'consignee', cadd1: 'consignee', cadd2: 'consignee', cpla: 'consignee', cpin: 'consignee', cstate: 'consignee', cgstin: 'consignee',
};

const SEND_EVERY = 8000;
const BATCH = 200;
const KEEP_SENT_DAYS = 7;

function columnsOf(db, t) {
  try { return new Set(db.all(`PRAGMA table_info(${t})`).map(c => c.name)); } catch (_) { return new Set(); }
}

// "CASE WHEN OLD.a IS NOT NEW.a THEN 'a,' ELSE '' END || …" over the columns
// that exist in this install.
function changedExpr(cols, have) {
  const parts = Object.keys(cols).filter(c => have.has(c))
    .map(c => `CASE WHEN OLD."${c}" IS NOT NEW."${c}" THEN '${c},' ELSE '' END`);
  return parts.length ? parts.join(' || ') : `''`;
}

function ensureSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS mr_link (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    peer_url TEXT DEFAULT '', secret TEXT DEFAULT '', enabled INTEGER DEFAULT 0,
    last_ok_at TEXT, last_error TEXT DEFAULT '', last_error_at TEXT
  )`);
  db.run('INSERT OR IGNORE INTO mr_link (id) VALUES (1)');
  db.exec(`CREATE TABLE IF NOT EXISTS mr_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL, kind TEXT NOT NULL, op TEXT NOT NULL, name TEXT DEFAULT '', ref TEXT DEFAULT '',
    fields TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now','localtime')), sent_at TEXT
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_mr_outbox_unsent ON mr_outbox(sent_at, id)');
  db.exec(`CREATE TABLE IF NOT EXISTS mr_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    origin TEXT DEFAULT '', kind TEXT NOT NULL, name TEXT DEFAULT '', ref TEXT DEFAULT '',
    ops TEXT DEFAULT '', fields TEXT DEFAULT '', changes INTEGER DEFAULT 1,
    first_at TEXT, last_at TEXT, received_at TEXT DEFAULT (datetime('now','localtime')),
    done_at TEXT, done_by TEXT DEFAULT ''
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_mr_inbox_open ON mr_inbox(done_at, kind, name)');
  db.exec(`CREATE TABLE IF NOT EXISTS mr_seen (uid TEXT PRIMARY KEY)`);
  installTriggers(db);
}

// (Re)creates the triggers. Dropped first so a column added later is picked up.
function installTriggers(db) {
  const T = columnsOf(db, 'traders'), K = columnsOf(db, 'trader_banks'), Y = columnsOf(db, 'buyers');
  const on = `(SELECT enabled FROM mr_link WHERE id = 1) = 1`;
  const uid = `lower(hex(randomblob(12)))`;
  const ins = (kind, op, name, ref, fields) =>
    `INSERT INTO mr_outbox (uid, kind, op, name, ref, fields) VALUES (${uid}, '${kind}', '${op}', ${name}, ${ref}, ${fields});`;
  const stmts = [];
  const drop = (n) => stmts.push(`DROP TRIGGER IF EXISTS ${n}`);
  ['mr_trader_ins', 'mr_trader_upd', 'mr_trader_del', 'mr_bank_ins', 'mr_bank_upd', 'mr_bank_del',
   'mr_buyer_ins', 'mr_buyer_upd', 'mr_buyer_del'].forEach(drop);

  if (T.size) {
    const ref = (r) => (T.has('user_id') ? `COALESCE(NULLIF(TRIM(${r}.user_id),''), ${r}.cr, '')` : `COALESCE(${r}.cr,'')`);
    stmts.push(`CREATE TRIGGER mr_trader_ins AFTER INSERT ON traders WHEN ${on} BEGIN ${ins('seller', 'added', 'NEW.name', ref('NEW'), `''`)} END`);
    const ch = changedExpr(SELLER_COLS, T);
    stmts.push(`CREATE TRIGGER mr_trader_upd AFTER UPDATE ON traders WHEN ${on} AND (${ch}) <> '' BEGIN ${ins('seller', 'changed', 'NEW.name', ref('NEW'), ch)} END`);
    stmts.push(`CREATE TRIGGER mr_trader_del AFTER DELETE ON traders WHEN ${on} BEGIN ${ins('seller', 'deleted', 'OLD.name', ref('OLD'), `''`)} END`);
  }
  if (K.size && T.size) {
    const nm = (r) => `(SELECT name FROM traders WHERE id = ${r}.trader_id)`;
    const ref = (r) => `(SELECT ${T.has('user_id') ? `COALESCE(NULLIF(TRIM(user_id),''), cr, '')` : `COALESCE(cr,'')`} FROM traders WHERE id = ${r}.trader_id)`;
    // A new seller's own first account arrives with the seller: no second reminder.
    const fresh = `NOT EXISTS (SELECT 1 FROM mr_outbox WHERE sent_at IS NULL AND kind = 'seller' AND op = 'added' AND name = ${nm('NEW')})`;
    stmts.push(`CREATE TRIGGER mr_bank_ins AFTER INSERT ON trader_banks WHEN ${on} AND ${nm('NEW')} IS NOT NULL AND ${fresh} BEGIN ${ins('seller', 'changed', nm('NEW'), ref('NEW'), `'acctnum,'`)} END`);
    const ch = changedExpr(BANK_COLS, K);
    stmts.push(`CREATE TRIGGER mr_bank_upd AFTER UPDATE ON trader_banks WHEN ${on} AND (${ch}) <> '' BEGIN ${ins('seller', 'changed', nm('NEW'), ref('NEW'), `'acctnum,'`)} END`);
    stmts.push(`CREATE TRIGGER mr_bank_del AFTER DELETE ON trader_banks WHEN ${on} AND ${nm('OLD')} IS NOT NULL BEGIN ${ins('seller', 'changed', nm('OLD'), ref('OLD'), `'acctnum,'`)} END`);
  }
  if (Y.size) {
    const nm = (r) => `COALESCE(NULLIF(TRIM(${r}.buyer1),''), ${r}.buyer, '')`;
    const ref = (r) => `COALESCE(${r}.buyer, '')`;
    stmts.push(`CREATE TRIGGER mr_buyer_ins AFTER INSERT ON buyers WHEN ${on} BEGIN ${ins('buyer', 'added', nm('NEW'), ref('NEW'), `''`)} END`);
    const ch = changedExpr(BUYER_COLS, Y);
    stmts.push(`CREATE TRIGGER mr_buyer_upd AFTER UPDATE ON buyers WHEN ${on} AND (${ch}) <> '' BEGIN ${ins('buyer', 'changed', nm('NEW'), ref('NEW'), ch)} END`);
    stmts.push(`CREATE TRIGGER mr_buyer_del AFTER DELETE ON buyers WHEN ${on} BEGIN ${ins('buyer', 'deleted', nm('OLD'), ref('OLD'), `''`)} END`);
  }
  for (const s of stmts) db.exec(s);
}

// Field keys → their labels, de-duplicated, in a stable order.
function fieldLabels(kind, keys) {
  const map = kind === 'buyer' ? BUYER_COLS : Object.assign({}, SELLER_COLS, BANK_COLS);
  const out = [];
  for (const k of String(keys || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const l = map[k] || k;
    if (!out.includes(l)) out.push(l);
  }
  return out;
}
const mergeKeys = (a, b) => [...new Set(String(a || '').split(',').concat(String(b || '').split(',')).map(s => s.trim()).filter(Boolean))].join(',');

function secretOk(given, want) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(String(want || ''));
  return want && a.length === b.length && crypto.timingSafeEqual(a, b);
}
function normUrl(u) {
  const s = String(u || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\/[^\s/]+/i.test(s)) throw new Error('The other app\'s address must start with http:// or https://');
  return s;
}

function mountMasterReminders(app, deps) {
  const { getDb, requireView, requireUserManage, appLabel } = deps;
  const label = appLabel || 'Other app';
  // Tables and triggers are created on first use (ready() below): the
  // database is not open yet when the routes are mounted.

  // A restored backup can predate these tables / triggers: put them back.
  function ready(db) {
    try {
      if (!db.get(`SELECT 1 AS x FROM sqlite_master WHERE type = 'trigger' AND name = 'mr_trader_upd'`)) ensureSchema(db);
    } catch (e) { console.error('[master-reminders] schema:', e.message); }
    return db;
  }
  const link = (db) => ready(db).get('SELECT * FROM mr_link WHERE id = 1') || {};

  // ── Sending ─────────────────────────────────────────────────────────
  let sending = false;
  async function sendPending() {
    if (sending) return { skipped: true };
    sending = true;
    try {
      const db = getDb();
      const L = link(db);
      if (!Number(L.enabled) || !L.peer_url || !L.secret) return { sent: 0 };
      let sent = 0;
      for (;;) {
        const rows = db.all('SELECT * FROM mr_outbox WHERE sent_at IS NULL ORDER BY id LIMIT ?', [BATCH]);
        if (!rows.length) break;
        let r;
        try {
          r = await fetch(L.peer_url + '/api/master-reminders/inbox', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Master-Secret': L.secret },
            body: JSON.stringify({ from: label, items: rows.map(x => ({
              uid: x.uid, kind: x.kind, op: x.op, name: x.name, ref: x.ref, fields: x.fields, at: x.created_at })) }),
            signal: AbortSignal.timeout(15000),
          });
        } catch (e) {
          db.run(`UPDATE mr_link SET last_error = ?, last_error_at = datetime('now','localtime') WHERE id = 1`,
            [`Could not reach ${L.peer_url}: ${e.message}`]);
          break;
        }
        if (!r.ok) {
          let msg = `HTTP ${r.status}`;
          try { const j = await r.json(); if (j && j.error) msg += ` — ${j.error}`; } catch (_) {}
          db.run(`UPDATE mr_link SET last_error = ?, last_error_at = datetime('now','localtime') WHERE id = 1`, [msg]);
          break;
        }
        const ids = rows.map(x => x.id);
        db.run(`UPDATE mr_outbox SET sent_at = datetime('now','localtime') WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
        db.run(`UPDATE mr_link SET last_ok_at = datetime('now','localtime'), last_error = '' WHERE id = 1`);
        sent += rows.length;
        if (rows.length < BATCH) break;
      }
      db.run(`DELETE FROM mr_outbox WHERE sent_at IS NOT NULL AND sent_at < datetime('now','localtime','-${KEEP_SENT_DAYS} days')`);
      return { sent };
    } finally { sending = false; }
  }
  const timer = setInterval(() => { sendPending().catch(e => console.error('[master-reminders] send:', e.message)); }, SEND_EVERY);
  if (timer.unref) timer.unref();

  // ── Receiving (from the other app — no sign-in, the shared secret) ──
  app.post('/api/master-reminders/inbox', (req, res) => {
    const db = getDb();
    const L = link(db);
    if (!Number(L.enabled) || !L.secret) return res.status(403).json({ error: `Reminders are not switched on in ${label}` });
    if (!secretOk(req.get('X-Master-Secret'), L.secret)) return res.status(403).json({ error: 'Wrong link secret — type the same secret in both apps' });
    const from = String((req.body && req.body.from) || 'Other app').slice(0, 40);
    const items = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 1000) : [];
    let received = 0;
    for (const it of items) {
      const uid = String(it.uid || '');
      const kind = it.kind === 'buyer' ? 'buyer' : 'seller';
      const name = String(it.name || '').trim().slice(0, 200);
      if (!uid || db.get('SELECT 1 FROM mr_seen WHERE uid = ?', [uid])) continue;
      db.run('INSERT INTO mr_seen (uid) VALUES (?)', [uid]);
      const op = ['added', 'changed', 'deleted'].includes(it.op) ? it.op : 'changed';
      const at = String(it.at || '');
      const open = db.get(
        'SELECT * FROM mr_inbox WHERE done_at IS NULL AND origin = ? AND kind = ? AND UPPER(name) = UPPER(?) ORDER BY id DESC LIMIT 1',
        [from, kind, name]);
      if (open) {
        db.run(`UPDATE mr_inbox SET ops = ?, fields = ?, changes = changes + 1, last_at = ?, ref = COALESCE(NULLIF(?, ''), ref),
                  received_at = datetime('now','localtime') WHERE id = ?`,
          [mergeKeys(open.ops, op), mergeKeys(open.fields, it.fields), at, String(it.ref || ''), open.id]);
      } else {
        db.run('INSERT INTO mr_inbox (origin, kind, name, ref, ops, fields, first_at, last_at) VALUES (?,?,?,?,?,?,?,?)',
          [from, kind, name, String(it.ref || '').slice(0, 60), op, String(it.fields || ''), at, at]);
      }
      received++;
    }
    res.json({ ok: true, app: label, received });
  });

  // ── The bell ─────────────────────────────────────────────────────────
  const shape = (r) => ({
    id: r.id, origin: r.origin, kind: r.kind, name: r.name, ref: r.ref,
    ops: String(r.ops || '').split(',').filter(Boolean), fields: fieldLabels(r.kind, r.fields),
    changes: r.changes, first_at: r.first_at, last_at: r.last_at, done_at: r.done_at, done_by: r.done_by,
  });
  app.get('/api/master-reminders', requireView, (req, res) => {
    const db = getDb();
    const L = link(db);
    const open = db.all('SELECT * FROM mr_inbox WHERE done_at IS NULL ORDER BY received_at DESC, id DESC LIMIT 500').map(shape);
    const done = req.query.done === '1'
      ? db.all('SELECT * FROM mr_inbox WHERE done_at IS NOT NULL ORDER BY done_at DESC LIMIT 100').map(shape) : [];
    const pending = (db.get('SELECT COUNT(*) AS n FROM mr_outbox WHERE sent_at IS NULL') || {}).n || 0;
    res.json({
      app: label, open, done, openCount: open.length,
      link: { enabled: !!Number(L.enabled), configured: !!(L.peer_url && L.secret), last_ok_at: L.last_ok_at || null,
              last_error: L.last_error || '', last_error_at: L.last_error_at || null, pending: Number(pending) },
    });
  });
  app.post('/api/master-reminders/:id/done', requireView, (req, res) => {
    const db = getDb();
    const who = (req.user && (req.user.username || req.user.name)) || '';
    db.run(`UPDATE mr_inbox SET done_at = datetime('now','localtime'), done_by = ? WHERE id = ? AND done_at IS NULL`,
      [who, parseInt(req.params.id, 10) || 0]);
    res.json({ success: true });
  });
  app.post('/api/master-reminders/:id/undone', requireView, (req, res) => {
    getDb().run(`UPDATE mr_inbox SET done_at = NULL, done_by = '' WHERE id = ?`, [parseInt(req.params.id, 10) || 0]);
    res.json({ success: true });
  });

  // ── The link (admins) ────────────────────────────────────────────────
  app.get('/api/master-reminders/link', requireUserManage, (req, res) => {
    const L = link(getDb());
    res.json({ app: label, peer_url: L.peer_url || '', has_secret: !!L.secret, enabled: !!Number(L.enabled),
      last_ok_at: L.last_ok_at || null, last_error: L.last_error || '', last_error_at: L.last_error_at || null });
  });
  app.put('/api/master-reminders/link', requireUserManage, (req, res) => {
    const db = getDb();
    const b = req.body || {};
    let url;
    try { url = normUrl(b.peer_url); } catch (e) { return res.status(400).json({ error: e.message }); }
    const L = link(db);
    const secret = b.secret != null && String(b.secret).trim() !== '' ? String(b.secret).trim() : (L.secret || '');
    const enabled = b.enabled ? 1 : 0;
    if (enabled && (!url || !secret)) return res.status(400).json({ error: 'Enter the other app\'s address and a link secret first' });
    if (secret && secret.length < 8) return res.status(400).json({ error: 'Use a link secret of at least 8 characters' });
    db.run('UPDATE mr_link SET peer_url = ?, secret = ?, enabled = ?, last_error = \'\' WHERE id = 1', [url, secret, enabled]);
    res.json({ success: true });
  });
  // Ask the other app whether it accepts our secret (sends no reminders).
  app.post('/api/master-reminders/link/test', requireUserManage, async (req, res) => {
    const L = link(getDb());
    if (!L.peer_url || !L.secret) return res.status(400).json({ error: 'Save the other app\'s address and the link secret first' });
    try {
      const r = await fetch(L.peer_url + '/api/master-reminders/inbox', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Master-Secret': L.secret },
        body: JSON.stringify({ from: label, items: [] }), signal: AbortSignal.timeout(10000),
      });
      let j = null; try { j = await r.json(); } catch (_) {}
      if (!r.ok) return res.status(502).json({ error: (j && j.error) || `The other app answered HTTP ${r.status}` });
      res.json({ ok: true, peer: (j && j.app) || 'the other app' });
    } catch (e) {
      res.status(502).json({ error: `Could not reach ${L.peer_url}: ${e.message}` });
    }
  });
  app.post('/api/master-reminders/send-now', requireUserManage, async (req, res) => {
    try { res.json(await sendPending()); } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return { sendPending, installTriggers: () => installTriggers(getDb()) };
}

module.exports = { mountMasterReminders, ensureSchema, installTriggers, fieldLabels };
