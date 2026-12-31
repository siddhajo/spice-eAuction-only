// Buyer receipts matching (auction-reports.getReceiptRows):
//   [basic]    received / balance / status per invoice; totals
//   [series]   an original billed directly matches on sale + number — a
//              receipt on L-7 must not pay I-7 of the same buyer
//   [proforma] a receipt taken against a DRAFT carries to the ORIGINAL once
//              it is raised (new invoices row, same PI number)
//   [orphan]   a receipt whose invoice vanished is reported, not dropped
const os = require('os'), path = require('path'), fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'buyer-rcpt-'));
process.env.SPICE_DATA_DIR = TMP;   // never the live data dir
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };

(async () => {
  const { initDb, getDb } = require(path.join(ROOT, 'db.js'));
  await initDb();
  const db = getDb();
  require(path.join(ROOT, 'company-config.js')).initCompanySettings(db);
  const ar = require(path.join(ROOT, 'auction-reports.js'));
  db.run(`INSERT INTO auctions (ano, date, state) VALUES ('5','2026-12-01','TAMIL NADU')`);
  const aid = db.get('SELECT id FROM auctions ORDER BY id DESC LIMIT 1').id;
  db.run(`INSERT INTO buyers (buyer, buyer1, code, state) VALUES ('B1','ALPHA SPICES','B1','TAMIL NADU')`);
  const inv = (sale, invo, qty, tot, pf = 0, raised = '') => db.run(
    `INSERT INTO invoices (auction_id, ano, date, sale, invo, buyer, buyer1, qty, tot, is_proforma, raised_invo)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [aid, '5', '2026-12-01', sale, invo, 'B1', 'ALPHA SPICES', qty, tot, pf, raised]);
  const rcpt = (ref_type, ref_no, sale, amount) => db.run(
    `INSERT INTO buyer_receipts (auction_id, buyer_key, sale, ref_type, ref_no, amount, rdate) VALUES (?,?,?,?,?,?,?)`,
    [aid, 'B1', sale, ref_type, ref_no, amount, '2026-12-05']);

  console.log('[basic] + [series]');
  inv('L', '7', 10, 10000);
  inv('I', '7', 20, 20000);
  rcpt('IN', '7', 'L', 4000);
  let R = ar.getReceiptRows(db, aid);
  const L7 = R.rows.find(r => r.sale === 'L'), I7 = R.rows.find(r => r.sale === 'I');
  check('L-7: received 4000, balance 6000, part', L7.received === 4000 && L7.balance === 6000 && L7.status === 'part', JSON.stringify(L7));
  check('I-7 (same number, other series) untouched', I7.received === 0 && I7.status === 'pending', JSON.stringify(I7));
  check('key identifies the row (IN / sale / number)', L7.key.ref_type === 'IN' && L7.key.sale === 'L' && L7.key.ref_no === '7');
  rcpt('IN', '7', 'L', 6000);
  R = ar.getReceiptRows(db, aid);
  check('second part payment → paid, balance 0', R.rows.find(r => r.sale === 'L').status === 'paid' && R.rows.find(r => r.sale === 'L').balance === 0);
  check('totals: invoiced 30000, received 10000, balance 20000',
        R.totals.inv_amount === 30000 && R.totals.received === 10000 && R.totals.balance === 20000, JSON.stringify(R.totals));

  console.log('\n[proforma]');
  db.run(`UPDATE company_settings SET value='true' WHERE key='flag_proforma_invoice'`);
  db.run(`INSERT INTO lots (auction_id, lot_no, name, qty, amount, price, code, buyer, buyer1, sale, proforma_invo)
          VALUES (?,'1','PLANTER',5,5000,1000,'B1','B1','ALPHA SPICES','L','33')`, [aid]);
  inv('L', '33', 5, 5250, 1, '');
  R = ar.getReceiptRows(db, aid);
  const draft = R.rows.find(r => r.is_proforma);
  check('pending draft is listed with a PF key', draft && draft.key.ref_type === 'PF' && draft.key.ref_no === '33', JSON.stringify(draft && draft.key));
  rcpt('PF', '33', 'L', 2000);
  // Raise the original: lot gets its number, original row written, draft stamped.
  db.run(`UPDATE lots SET invo='501' WHERE auction_id=? AND lot_no='1'`, [aid]);
  db.run(`UPDATE invoices SET raised_invo='501' WHERE auction_id=? AND is_proforma=1`, [aid]);
  inv('L', '501', 5, 5250, 0, '');
  R = ar.getReceiptRows(db, aid);
  const orig = R.rows.find(r => r.key.ref_type === 'PF' && r.key.ref_no === '33');
  check('draft gone, original now carries the PI number', !R.rows.some(r => r.is_proforma) && orig && !orig.is_proforma, JSON.stringify(R.rows.map(r => [r.invno, r.is_proforma])));
  check('the ₹2000 taken on the draft is on the original (balance 3250)', orig && orig.received === 2000 && orig.balance === 3250, JSON.stringify(orig));
  check('no orphans', R.orphans.length === 0, JSON.stringify(R.orphans));

  console.log('\n[orphan]');
  db.run(`DELETE FROM invoices WHERE auction_id=? AND sale='I'`, [aid]);
  rcpt('IN', '7', 'I', 500);
  R = ar.getReceiptRows(db, aid);
  check('receipt on a deleted invoice is reported as an orphan', R.orphans.length === 1 && R.orphans[0].amount === 500, JSON.stringify(R.orphans));
  check('…and not counted in the totals', R.totals.received === 12000, JSON.stringify(R.totals));

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed\n`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
