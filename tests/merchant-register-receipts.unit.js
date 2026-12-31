// Merchants register carries a row per buyer receipt (calculations.getMerchantRegister):
//   [layout]  the user's example — invoice 01/09 for 13,14,264; receipt 30/09
//             for 12,00,000 → a new row: same TNo/INVO/QTY, RECP = receipt no,
//             INVOICE = 1,14,264 (still due), RECEIPT = 12,00,000
//   [totals]  Total Qty / Total Invoice count invoice rows only; closing = inv − rcpt
//   [series]  a receipt on L-50 does not land on I-50 of the same buyer
//   [range]   a September receipt on an August invoice shows in a September register
//   [proforma] a receipt taken on a draft shows only once the original exists
const os = require('os'), path = require('path'), fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'merch-rcpt-'));
process.env.SPICE_DATA_DIR = TMP;   // never the live data dir
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };

(async () => {
  const { initDb, getDb } = require(path.join(ROOT, 'db.js'));
  await initDb();
  const db = getDb();
  require(path.join(ROOT, 'company-config.js')).initCompanySettings(db);
  const { getMerchantRegister } = require(path.join(ROOT, 'calculations.js'));
  db.run(`INSERT INTO auctions (ano, date, state) VALUES ('14','2026-09-01','TAMIL NADU')`);
  const aid = db.get('SELECT id FROM auctions ORDER BY id DESC LIMIT 1').id;
  db.run(`INSERT INTO buyers (buyer, buyer1, code, state, gstin) VALUES ('AB','ABSAL SPICES','AB','TAMIL NADU','33AAAAA0000A1Z5')`);
  const inv = (sale, invo, qty, tot, date = '2026-09-01', pf = 0) => db.run(
    `INSERT INTO invoices (auction_id, ano, date, sale, invo, buyer, buyer1, gstin, qty, tot, is_proforma)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [aid, '14', date, sale, invo, 'AB', 'ABSAL SPICES', '33AAAAA0000A1Z5', qty, tot, pf]);
  const rcpt = (ref_type, ref_no, sale, amount, rdate, no) => db.run(
    `INSERT INTO buyer_receipts (auction_id, buyer_key, sale, ref_type, ref_no, amount, rdate, receipt_no) VALUES (?,?,?,?,?,?,?,?)`,
    [aid, 'AB', sale, ref_type, ref_no, amount, rdate, no]);
  const reg = (o = {}) => getMerchantRegister(db, o).parties;

  console.log('[no receipts] register unchanged');
  inv('L', '50', 386.8, 1314264);
  let P = reg();
  check('one invoice row, no receipt rows', P.length === 1 && P[0].rows.length === 1 && P[0].rows[0].receipt === 0, JSON.stringify(P));

  console.log('\n[layout]');
  rcpt('IN', '50', 'L', 1200000, '2026-09-30', 'RC-1');
  P = reg();
  const rows = P[0].rows;
  check('two rows: invoice then receipt', rows.length === 2 && rows[0].kind === 'invoice' && rows[1].kind === 'receipt', JSON.stringify(rows));
  const r = rows[1];
  check('receipt row dated 30/09/2026', r.date === '30/09/2026', r.date);
  check('same TNo / INVO / QTY as the invoice', r.tno === '14' && String(r.invo) === '50' && Number(r.qty) === 386.8, JSON.stringify(r));
  check('RECP = receipt number', r.recp === 'RC-1', r.recp);
  check('INVOICE = still due 1,14,264', r.invoice === 114264, String(r.invoice));
  check('RECEIPT = 12,00,000', r.receipt === 1200000, String(r.receipt));
  check('invoice row keeps RECEIPT 0', rows[0].receipt === 0 && rows[0].invoice === 1314264);

  console.log('\n[totals]');
  const s = P[0].summary;
  check('Total Qty counts the invoice once (386.8)', Math.abs(s.qty - 386.8) < 1e-9, String(s.qty));
  check('Total Invoice 13,14,264 (not + the balance)', s.invoice === 1314264, String(s.invoice));
  check('Total Receipt 12,00,000; Closing 1,14,264', s.receipt === 1200000 && s.closing === 114264, JSON.stringify(s));
  rcpt('IN', '50', 'L', 100000, '2026-10-05', 'RC-2');
  P = reg();
  check('second receipt: balance runs down to 14,264', P[0].rows[2] && P[0].rows[2].invoice === 14264 && P[0].rows[2].recp === 'RC-2', JSON.stringify(P[0].rows[2]));

  console.log('\n[series]');
  inv('I', '50', 10, 50000, '2026-09-02');
  P = reg();
  const i50 = P[0].rows.filter(x => x.kind === 'receipt');
  check('receipts stay on L-50 only (2 receipt rows)', i50.length === 2, JSON.stringify(P[0].rows));
  check('I-50 sorted between by date, receipts after it', P[0].rows.map(x => x.date).join(',') === '01/09/2026,02/09/2026,30/09/2026,05/10/2026', P[0].rows.map(x => x.date).join(','));

  console.log('\n[range]');
  P = reg({ from: '2026-09-15', to: '2026-09-30' });
  check('September-15..30 shows just the receipt row', P.length === 1 && P[0].rows.length === 1 && P[0].rows[0].kind === 'receipt', JSON.stringify(P));
  P = reg({ from: '2026-09-01', to: '2026-09-02' });
  check('1..2 Sept shows the two invoices, no receipts', P[0].rows.length === 2 && P[0].rows.every(x => x.kind === 'invoice'), JSON.stringify(P[0].rows));
  P = reg({ party: 'ABSAL SPICES', gstin: '33AAAAA0000A1Z5' });
  check('party filter keeps its receipt rows', P.length === 1 && P[0].rows.filter(x => x.kind === 'receipt').length === 2);

  console.log('\n[proforma]');
  db.run(`UPDATE company_settings SET value='true' WHERE key='flag_proforma_invoice'`);
  db.run(`INSERT INTO lots (auction_id, lot_no, name, qty, amount, price, code, buyer, buyer1, sale, proforma_invo)
          VALUES (?,'9','PLANTER',5,5000,1000,'AB','AB','ABSAL SPICES','L','70')`, [aid]);
  inv('L', '70', 5, 5250, '2026-09-03', 1);
  rcpt('PF', '70', 'L', 2000, '2026-09-20', 'RC-3');
  P = reg();
  check('receipt on a pending draft: no row yet', !P[0].rows.some(x => x.recp === 'RC-3'));
  db.run(`UPDATE lots SET invo='501' WHERE auction_id=? AND lot_no='9'`, [aid]);
  db.run(`UPDATE invoices SET raised_invo='501' WHERE auction_id=? AND is_proforma=1`, [aid]);
  inv('L', '501', 5, 5250, '2026-09-25');
  P = reg();
  const pr = P[0].rows.find(x => x.recp === 'RC-3');
  check('…once raised it sits under original 501, balance 3250', pr && String(pr.invo) === '501' && pr.invoice === 3250, JSON.stringify(pr));

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed\n`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
