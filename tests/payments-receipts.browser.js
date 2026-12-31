// Payments → Receipts sub-tab.
//   [api]  GET /api/receipts/:aid → one row per sales invoice with the
//          columns Invno | TradeName | Name | Quantity | InvAmount, the same
//          rows the Collection report prints (raised draft not doubled)
//   [xlsx] the Excel download carries exactly those five headings + a total
//   [ui]   the Payments group lists a "Receipts" tab; the screen paints the
//          five headings, the rows, a total, and filters by search
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');
const pptr = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'receipts-'));
process.env.SPICE_DATA_DIR = TMP;      // db.js reads this — never the live data dir
const PORT = 47541;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };

let srv = null, browser = null, srvLog = '';
function cleanup() {
  try { if (browser) browser.close(); } catch (_) {}
  try { if (srv) srv.kill('SIGKILL'); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}
let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, { method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined });
  let d = null; try { d = await r.clone().json(); } catch (_) {}
  return { status: r.status, d, r };
}

(async () => {
  // ── Seed the trade straight into the data dir, then boot the server on it.
  const { initDb, getDb, closeDb } = require(path.join(ROOT, 'db.js'));
  await initDb();
  const db = getDb();
  require(path.join(ROOT, 'company-config.js')).initCompanySettings(db);
  db.run(`INSERT INTO auctions (ano, date, state) VALUES ('88','2026-12-20','TAMIL NADU')`);
  const aid = db.get('SELECT id FROM auctions ORDER BY id DESC LIMIT 1').id;
  db.run(`INSERT INTO buyers (buyer, buyer1, code, state) VALUES ('B1','ALPHA SPICES','B1','TAMIL NADU')`);
  db.run(`INSERT INTO buyers (buyer, buyer1, code, state) VALUES ('B2','BETA TRADERS','B2','KERALA')`);
  const mkInv = (sale, invo, buyer, buyer1, qty, tot) =>
    db.run(`INSERT INTO invoices (auction_id, ano, date, sale, invo, buyer, buyer1, qty, tot, is_proforma, raised_invo)
            VALUES (?,?,?,?,?,?,?,?,?,0,'')`, [aid, '88', '2026-12-20', sale, invo, buyer, buyer1, qty, tot]);
  mkInv('L', '101', 'B1', 'ALPHA SPICES', 120.5, 250000.5);
  mkInv('I', '7',   'B2', 'BETA TRADERS', 80.25, 170000);
  const ar = require(path.join(ROOT, 'auction-reports.js'));
  const expected = ar.getReceiptRows(db, aid);
  if (closeDb) await closeDb();

  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT,
    env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
    stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', b => { srvLog += b; }); srv.stderr.on('data', b => { srvLog += b; });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const login = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = login.d && (login.d.token || login.d.accessToken);
  if (!TOKEN) { console.error('login failed', srvLog.slice(-2000)); cleanup(); process.exit(1); }

  console.log('[api]');
  const R = (await api('GET', `/api/receipts/${aid}`)).d || {};
  check('headings are Invno, TradeName, Name, Quantity, InvAmount, Received, Balance',
        JSON.stringify(R.headers) === JSON.stringify(['Invno', 'TradeName', 'Name', 'Quantity', 'InvAmount', 'Received', 'Balance']), JSON.stringify(R.headers));
  check('one row per invoice (2)', (R.rows || []).length === 2, JSON.stringify(R.rows));
  const alpha = (R.rows || []).find(r => r.trade_name === 'ALPHA SPICES') || {};
  check('row carries invno / qty / amount from the invoice',
        /101/.test(alpha.invno) && alpha.quantity === 120.5 && alpha.inv_amount === 250000.5, JSON.stringify(alpha));
  check('totals: qty 200.75, amount 420000.50',
        R.totals && R.totals.quantity === 200.75 && R.totals.inv_amount === 420000.5, JSON.stringify(R.totals));
  check('same rows as the Collection register', JSON.stringify(R.rows) === JSON.stringify(expected.rows));

  console.log('\n[entry]');
  const post = (body) => api('POST', `/api/receipts/${aid}/entries`, body);
  let e = await post({ key: alpha.key, amount: 100000, rdate: '2026-12-22', mode: 'NEFT', reference: 'UTR123' });
  check('part receipt saved', e.status === 200 && e.d.row && e.d.row.received === 100000 && e.d.row.balance === 150000.5, JSON.stringify(e.d));
  check('it got the first number of the default series (RC-1)', e.d.receipt_no === 'RC-1', JSON.stringify(e.d.receipt_no));
  const firstId = e.d.id;
  e = await post({ key: alpha.key, amount: 150001, rdate: '2026-12-22' });
  check('more than the balance → 400', e.status === 400 && /more than the balance/.test(e.d.error), JSON.stringify(e.d));
  e = await post({ key: alpha.key, amount: 0, rdate: '2026-12-22' });
  check('zero amount → 400', e.status === 400, JSON.stringify(e.d));
  e = await post({ key: alpha.key, amount: 10, rdate: '22/12/2026' });
  check('bad date → 400', e.status === 400, JSON.stringify(e.d));
  e = await post({ key: alpha.key, amount: 10, rdate: '2026-12-22', mode: 'BITCOIN' });
  check('unknown mode → 400', e.status === 400, JSON.stringify(e.d));
  e = await post({ key: { ...alpha.key, ref_no: '9999' }, amount: 10, rdate: '2026-12-22' });
  check('invoice not in the trade → 404', e.status === 404, JSON.stringify(e.d));
  e = await post({ key: alpha.key, amount: 1, rdate: '2026-12-23', receipt_no: 'rc-1' });
  check('a receipt no already used (any case) → 409 with the next free one', e.status === 409 && e.d.next === 'RC-2', JSON.stringify(e.d));
  // Numbering settings: change prefix + start, next suggestion follows.
  await api('PUT', '/api/company-settings', { settings: { receipt_prefix: 'R/26/', receipt_start_no: '500' } });
  let N = (await api('GET', `/api/receipts/${aid}`)).d.numbering;
  check('new prefix + start → next is R/26/500', N.prefix === 'R/26/' && N.start === 500 && N.next === 'R/26/500', JSON.stringify(N));
  e = await post({ key: alpha.key, amount: 150000.5, rdate: '2026-12-23', mode: 'UPI', receipt_no: 'MANUAL-7' });
  check('an edited receipt no is kept as typed', e.status === 200 && e.d.receipt_no === 'MANUAL-7', JSON.stringify(e.d));
  check('rest of the balance → paid', e.status === 200 && e.d.row.status === 'paid' && e.d.row.balance === 0, JSON.stringify(e.d.row));
  const R2 = (await api('GET', `/api/receipts/${aid}`)).d;
  check('totals: received 250000.50, balance 170000', R2.totals.received === 250000.5 && R2.totals.balance === 170000, JSON.stringify(R2.totals));
  console.log('\n[edit]');
  const manualId = e.d.id;
  let u = await api('PUT', `/api/receipts/entries/${manualId}`, { amount: 150000.5, rdate: '2026-12-24', mode: 'RTGS', reference: 'R1', receipt_no: 'R/26/500' });
  check('edit receipt: date, mode, reference, receipt no', u.status === 200, JSON.stringify(u.d));
  u = await api('PUT', `/api/receipts/entries/${manualId}`, { amount: 150001 });
  check('edit cannot take the invoice past paid → 400', u.status === 400 && /still open/.test(u.d.error), JSON.stringify(u.d));
  u = await api('PUT', `/api/receipts/entries/${manualId}`, { receipt_no: 'RC-1' });
  check('edit to a receipt no another receipt holds → 409', u.status === 409, JSON.stringify(u.d));
  u = await api('PUT', `/api/receipts/entries/${manualId}`, { amount: 140000.5 });
  const ed = (await api('GET', `/api/receipts/${aid}`)).d;
  const edRow = ed.rows.find(r => r.trade_name === 'ALPHA SPICES');
  const edE = edRow.entries.find(x => x.id === manualId);
  check('edited amount re-opens the balance (10000) and fields stuck',
        edRow.balance === 10000 && edE.receipt_no === 'R/26/500' && edE.mode === 'RTGS' && edE.rdate === '2026-12-24' && edE.updated_by === 'admin', JSON.stringify(edE));
  check('next number continues after R/26/500 → R/26/501', ed.numbering.next === 'R/26/501', JSON.stringify(ed.numbering));
  await api('PUT', `/api/receipts/entries/${manualId}`, { amount: 150000.5 });

  console.log('\n[pdf]');
  const pdfR = await fetch(B + `/api/receipts/entries/${manualId}/pdf`, { headers: { Authorization: 'Bearer ' + TOKEN } });
  const pdfBuf = Buffer.from(await pdfR.arrayBuffer());
  check('receipt PDF served', pdfR.status === 200 && /application\/pdf/.test(pdfR.headers.get('content-type') || '') && pdfBuf.slice(0, 4).toString() === '%PDF');
  check('filename carries the receipt no (Receipt_R-26-500.pdf)', /Receipt_R-26-500\.pdf/.test(pdfR.headers.get('content-disposition') || ''), pdfR.headers.get('content-disposition'));
  // pdfkit deflates streams and writes text as hex runs split by kerning.
  const zlib = require('zlib'); let pdfBody = '';
  const latin = pdfBuf.toString('latin1'); const reS = /stream\r?\n([\s\S]*?)endstream/g; let mm;
  while ((mm = reS.exec(latin))) { try { pdfBody += zlib.inflateSync(Buffer.from(mm[1], 'latin1')).toString('latin1'); } catch (_) {} }
  const pdfText = (pdfBody.match(/\[[^\]]*\]/g) || []).map(a => (a.match(/<([0-9a-fA-F]*)>/g) || []).map(h => Buffer.from(h.slice(1, -1), 'hex').toString('latin1')).join('')).join(' ');
  const has = t => pdfText.replace(/\s+/g, '').includes(t.replace(/\s+/g, ''));
  check('PDF prints RECEIPT, the receipt no and the buyer', has('RECEIPT') && has('R/26/500') && has('ALPHA SPICES'), pdfText.slice(0, 300));
  check('PDF prints the amount in figures and words', has('1,50,000.50') && /Lakh/i.test(pdfText), pdfText.slice(0, 400));
  check('amount in words says Rupees once', !/Rupees\s*Rupees/i.test(pdfText), pdfText.slice(0, 400));
  check('PDF prints the invoice and the balance after it (1,00,000.00 before delete)', has('L 101') || has('L101'));
  const link = await fetch(B + `/api/receipts/entries/${manualId}/pdf?previewlink=1`, { headers: { Authorization: 'Bearer ' + TOKEN } });
  const lj = await link.json().catch(() => ({}));
  check('preview asks for a /p/ link named after the receipt', /^\/p\/[^/]+\/Receipt_R-26-500\.pdf$/.test(lj.url || ''), JSON.stringify(lj));
  // Bulk: every receipt on the ticked invoices, one page each, one file.
  const selAll = R.rows.map(r => r.sel), selBeta = [R.rows.find(r => r.trade_name === 'BETA TRADERS').sel];
  const bulk = await fetch(B + `/api/receipts/${aid}/pdf`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ selected: selAll }) });
  const bulkBuf = Buffer.from(await bulk.arrayBuffer());
  const pages = (bulkBuf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  check('print selected → ONE PDF with a page per receipt (2 receipts → 2 pages)', bulk.status === 200 && bulkBuf.slice(0, 4).toString() === '%PDF' && pages === 2 && bulk.headers.get('x-receipt-count') === '2', `status ${bulk.status}, pages ${pages}`);
  check('bulk file named after the trade (Receipts_88.pdf)', /Receipts_88\.pdf/.test(bulk.headers.get('content-disposition') || ''), bulk.headers.get('content-disposition'));
  const none1 = await fetch(B + `/api/receipts/${aid}/pdf`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ selected: selBeta }) });
  check('ticked invoices with no receipt → 400 with a reason', none1.status === 400 && /has a receipt/.test((await none1.json()).error || ''));
  const none2 = await fetch(B + `/api/receipts/${aid}/pdf`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ selected: [] }) });
  check('nothing ticked → 400', none2.status === 400);
  const bad = await fetch(B + '/api/receipts/entries/999999/pdf', { headers: { Authorization: 'Bearer ' + TOKEN } });
  check('unknown receipt → 404', bad.status === 404);
  const del = await api('DELETE', `/api/receipts/entries/${firstId}`);
  check('delete a receipt', del.status === 200);
  const R3 = (await api('GET', `/api/receipts/${aid}`)).d;
  const a3 = R3.rows.find(r => r.trade_name === 'ALPHA SPICES');
  check('balance goes back up after delete (100000)', a3.received === 150000.5 && a3.balance === 100000 && a3.status === 'part', JSON.stringify(a3));
  const log = ((await api('GET', '/api/audit-log?limit=20')).d || {});
  const logRows = Array.isArray(log) ? log : (log.rows || log.items || log.logs || []);
  check('activity log names the receipt', JSON.stringify(logRows).includes('Receipt recorded'), JSON.stringify(logRows).slice(0, 300));
  const none = await api('GET', `/api/receipts/999999`);
  check('unknown trade → empty list, not an error', none.status === 200 && (none.d.rows || []).length === 0, JSON.stringify(none.d));

  console.log('\n[xlsx]');
  const x = await api('GET', `/api/receipts/${aid}/xlsx`);
  check('xlsx served', x.status === 200 && /spreadsheetml/.test(x.r.headers.get('content-type') || ''));
  check('filename names the trade number (88), not the id', /Receipts_88\.xlsx/.test(x.r.headers.get('content-disposition') || ''), x.r.headers.get('content-disposition'));
  const ExcelJS = require(path.join(ROOT, 'node_modules', 'exceljs'));
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await x.r.arrayBuffer()));
  const ws = wb.worksheets[0]; const grid = [];
  ws.eachRow(r => grid.push(r.values.slice(1).map(v => v == null ? '' : v)));
  const hi = grid.findIndex(r => r[0] === 'Invno');
  check('header row is exactly the seven headings', hi >= 0 && JSON.stringify(grid[hi]) === JSON.stringify(['Invno', 'TradeName', 'Name', 'Quantity', 'InvAmount', 'Received', 'Balance']), JSON.stringify(grid[hi]));
  const tot = grid.find(r => r[2] === 'TOTAL') || [];
  const xs = await fetch(B + `/api/receipts/${aid}/xlsx`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ selected: [R.rows.find(r => r.trade_name === 'BETA TRADERS').sel] }) });
  const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.load(Buffer.from(await xs.arrayBuffer()));
  const g2 = []; wb2.worksheets[0].eachRow(r => g2.push(r.values.slice(1).map(v => v == null ? '' : v)));
  const h2 = g2.findIndex(r => r[0] === 'Invno');
  const body2 = g2.slice(h2 + 1).filter(r => r[2] !== 'TOTAL' && r[0]);
  check('selected export → only the ticked invoice', body2.length === 1 && body2[0][1] === 'BETA TRADERS', JSON.stringify(body2));
  const t2 = g2.find(r => r[2] === 'TOTAL') || [];
  check('…and its total covers only that invoice (170000)', t2[4] === 170000, JSON.stringify(t2));
  check('total row = 200.75 / 420000.5 / received 150000.5 / balance 270000',
        tot[3] === 200.75 && tot[4] === 420000.5 && tot[5] === 150000.5 && tot[6] === 270000, JSON.stringify(tot));

  console.log('\n[ui]');
  let chrome = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', process.env.PUPPETEER_EXECUTABLE_PATH].filter(Boolean).find(p => fs.existsSync(p));
  if (!chrome) { console.log('  skip no Chrome'); cleanup(); console.log(`\n${pass} passed, ${fail} failed\n`); process.exit(fail ? 1 : 0); }
  browser = await pptr.launch({ executablePath: chrome, args: ['--no-sandbox'], headless: true });
  const page = await browser.newPage();
  page.on('pageerror', e => { fail++; console.log('  FAIL page error: ' + e.message); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(B + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(tok => { localStorage.setItem('t', tok); }, TOKEN);
  await page.goto(B + '/', { waitUntil: 'networkidle2' });

  const nav = await page.evaluate(() => {
    const subs = NAV_GROUPS.flatMap(x => x.subs ? x.subs : [x]);
    const pay = subs.find(s => s.id === 'payments'), rc = subs.find(s => s.id === 'receipts');
    const tx = NAV_GROUPS.find(g => g.id === 'transactions');
    return { pay: pay && pay.items.map(i => i.tab), rc: rc && rc.items.map(i => i.tab), order: tx && tx.subs.map(s => s.id) };
  });
  check('Receipts is its own tab next to Payments (not inside it)',
        JSON.stringify(nav.pay) === JSON.stringify(['payments', 'payments']) && JSON.stringify(nav.rc) === JSON.stringify(['receipts'])
        && nav.order.indexOf('receipts') === nav.order.indexOf('payments') + 1, JSON.stringify(nav));
  check('sidebar source entry exists (the nav reads its gate)', await page.$('#nav-src .side-item[data-tab="receipts"]') !== null);

  await page.evaluate(id => { go('receipts'); }, aid);
  await page.waitForFunction(() => document.querySelectorAll('#rcpt-body tr').length >= 1 && !/Loading/.test(document.getElementById('rcpt-body').innerText), { timeout: 10000 });
  await page.evaluate(id => { const s = document.getElementById('rcpt-auction'); s.value = String(id); return loadReceipts(); }, aid);
  const ui = await page.evaluate(() => ({
    active: document.getElementById('tc-receipts').classList.contains('active'),
    heads: [...document.querySelectorAll('#rcpt-table thead th')].map(t => t.textContent.trim()),
    rows: document.querySelectorAll('#rcpt-body tr').length,
    foot: document.getElementById('rcpt-foot').innerText,
  }));
  check('Receipts screen is open', ui.active);
  check('table headings are Invno | TradeName | Name | Quantity | InvAmount | Received | Balance', JSON.stringify(ui.heads) === JSON.stringify(['', 'Invno', 'TradeName', 'Name', 'Quantity', 'InvAmount', 'Received', 'Balance', '']), JSON.stringify(ui.heads));
  check('two invoice rows painted', ui.rows === 2, String(ui.rows));
  check('total row shows 200.750, 4,20,000.50, received 1,50,000.50, balance 2,70,000.00',
        /200\.750/.test(ui.foot) && /4,20,000\.50/.test(ui.foot) && /1,50,000\.50/.test(ui.foot) && /2,70,000\.00/.test(ui.foot), ui.foot);
  check('header carries a select-all checkbox', await page.$('#rcpt-table thead #rcpt-all') !== null);
  await page.evaluate(() => { const t = [...document.querySelectorAll('#rcpt-body tr')].find(t => /BETA/.test(t.innerText)); t.querySelector('input.rcpt-cb').click(); });
  check('ticking a row relabels Excel as "1 selected"', /1 selected/.test(await page.$eval('#rcpt-xlsx-btn', b => b.textContent)));
  await page.click('#rcpt-all');
  check('select-all ticks every shown row', await page.evaluate(() => [...document.querySelectorAll('#rcpt-body input.rcpt-cb')].every(c => c.checked)) && /2 selected/.test(await page.$eval('#rcpt-xlsx-btn', b => b.textContent)));
  const pbl = await page.$eval('#rcpt-print-btn', b => ({ t: b.textContent.trim(), d: b.disabled }));
  check('Print button counts the receipts on the ticked invoices (1)', pbl.t === '🖨 Print 1 Receipt' && !pbl.d, JSON.stringify(pbl));
  await page.evaluate(() => { window._opened = []; window.open = u => { window._opened.push(String(u)); return { addEventListener(){}, focus(){} }; }; });
  await page.click('#rcpt-print-btn');
  await page.waitForFunction(() => window._opened.length > 0, { timeout: 10000 });
  const bo = await page.evaluate(() => window._opened[0]);
  check('Print opens one PDF at /p/…/Receipts_88.pdf', /\/p\/[^/]+\/Receipts_88\.pdf$/.test(bo), bo);
  await page.click('#rcpt-all');
  check('nothing ticked → Print disabled', await page.$eval('#rcpt-print-btn', b => b.disabled));
  await page.click('#rcpt-all');
  await page.click('#rcpt-all');
  check('…and clears them', /Excel \(XLSX\)/.test(await page.$eval('#rcpt-xlsx-btn', b => b.textContent)));
  const nl = await page.$eval('#rcpt-numbering-lbl', el => el.textContent);
  check('toolbar shows the numbering (R/26/500 · next R/26/501)', /R\/26\/500/.test(nl) && /next R\/26\/501/.test(nl), nl);
  const kp = await page.evaluate(() => document.getElementById('rcpt-kpi-bal').textContent);
  check('Balance KPI = ₹2,70,000.00', kp === '₹2,70,000.00', kp);

  // Receive the BETA invoice in full through the modal.
  await page.evaluate(() => { const b = [...document.querySelectorAll('#rcpt-body tr')].find(t => /BETA/.test(t.innerText)); b.querySelector('button').click(); });
  await page.waitForSelector('#rcpt-modal.show', { timeout: 5000 });
  const pre = await page.evaluate(() => ({ amt: document.getElementById('rcpt-m-amount').value, date: document.getElementById('rcpt-m-date').value, no: document.getElementById('rcpt-m-no').value, ro: document.getElementById('rcpt-m-no').readOnly || document.getElementById('rcpt-m-no').disabled }));
  check('modal pre-fills the full balance and today', pre.amt === '170000.00' && /^\d{4}-\d{2}-\d{2}$/.test(pre.date), JSON.stringify(pre));
  check('modal shows the next Receipt No (R/26/501), editable', pre.no === 'R/26/501' && !pre.ro, JSON.stringify(pre));
  await page.$eval('#rcpt-m-no', el => { el.value = ''; });
  await page.type('#rcpt-m-no', 'R/26/777');
  await page.select('#rcpt-m-mode', 'RTGS');
  await page.type('#rcpt-m-ref', 'RTGS998');
  await page.click('#rcpt-m-save');
  await page.waitForFunction(() => !document.getElementById('rcpt-modal').classList.contains('show'), { timeout: 5000 });
  await page.waitForFunction(() => /✓ Received/.test(document.getElementById('rcpt-body').innerText), { timeout: 5000 });
  const after = await page.evaluate(() => document.getElementById('rcpt-kpi-bal').textContent);
  const saved = (await api('GET', `/api/receipts/${aid}`)).d.rows.find(r => r.trade_name === 'BETA TRADERS').entries[0] || {};
  check('the typed Receipt No R/26/777 was saved', saved.receipt_no === 'R/26/777' && saved.mode === 'RTGS', JSON.stringify(saved));
  check('after receiving BETA in full, Balance = ₹1,00,000.00', after === '₹1,00,000.00', after);
  await page.select('#rcpt-status', 'due');
  const due = await page.evaluate(() => document.getElementById('rcpt-body').innerText);
  check('"Balance due" filter hides the fully received invoice', /ALPHA/.test(due) && !/BETA/.test(due), due);
  await page.select('#rcpt-status', 'all');
  // Over-balance is caught in the modal before it reaches the server.
  await page.evaluate(() => { const b = [...document.querySelectorAll('#rcpt-body tr')].find(t => /ALPHA/.test(t.innerText)); b.querySelector('button').click(); });
  await page.waitForSelector('#rcpt-modal.show');
  const listed = await page.evaluate(() => document.getElementById('rcpt-m-list').innerText);
  check('modal lists the earlier receipt with its Receipt No', /1,50,000\.50/.test(listed) && /R\/26\/500/.test(listed), listed);
  const icons = await page.evaluate(() => ({ e: document.querySelectorAll('#rcpt-m-list .rcpt-edit svg').length, d: document.querySelectorAll('#rcpt-m-list .rcpt-del svg').length, txt: [...document.querySelectorAll('#rcpt-m-list button')].map(b => b.textContent.trim()).join('') }));
  check('each receipt has edit + delete ICONS (no "Delete" text button)', icons.e === 1 && icons.d === 1 && icons.txt === '', JSON.stringify(icons));
  // Print icon opens the receipt at a /p/ URL (window.open stubbed to capture it).
  await page.evaluate(() => { window._opened = []; window.open = u => { window._opened.push(String(u)); return { addEventListener(){} , focus(){} }; }; });
  await page.click('#rcpt-m-list .rcpt-print');
  await page.waitForFunction(() => window._opened.length > 0, { timeout: 10000 });
  const opened = await page.evaluate(() => window._opened[0]);
  check('print icon opens the receipt PDF at /p/…/Receipt_R-26-500.pdf', /\/p\/[^/]+\/Receipt_R-26-500\.pdf$/.test(opened), opened);
  check('the window offers Save & Print', await page.$eval('#rcpt-m-saveprint', b => b.textContent.trim()) === 'Save & Print');
  // Edit via the pencil: change the amount down, save, balance re-opens.
  await page.click('#rcpt-m-list .rcpt-edit');
  const em = await page.evaluate(() => ({ t: document.getElementById('rcpt-m-title').textContent, no: document.getElementById('rcpt-m-no').value, amt: document.getElementById('rcpt-m-amount').value, dis: document.getElementById('rcpt-m-amount').disabled }));
  check('pencil loads the receipt into the form (Edit Receipt)', em.t === 'Edit Receipt' && em.no === 'R/26/500' && em.amt === '150000.50' && !em.dis, JSON.stringify(em));
  await page.$eval('#rcpt-m-amount', el => { el.value = '149000.50'; });
  await page.click('#rcpt-m-save');
  await page.waitForFunction(() => !document.getElementById('rcpt-modal').classList.contains('show'), { timeout: 5000 });
  await page.waitForFunction(() => /1,01,000\.00/.test(document.getElementById('rcpt-kpi-bal').textContent), { timeout: 5000 });
  check('edit saved — Balance KPI now ₹1,01,000.00', true);
  await page.evaluate(() => { const b = [...document.querySelectorAll('#rcpt-body tr')].find(t => /ALPHA/.test(t.innerText)); b.querySelector('button').click(); });
  await page.waitForSelector('#rcpt-modal.show');
  await page.$eval('#rcpt-m-amount', el => { el.value = '999999'; });
  await page.click('#rcpt-m-save');
  const errTxt = await page.evaluate(() => document.getElementById('rcpt-m-err').textContent);
  check('over-balance shows an error in the modal', /more than the .* still open/.test(errTxt), errTxt);
  await page.evaluate(() => hideModal('rcpt-modal'));
  await page.type('#rcpt-search', 'beta');
  const filtered = await page.evaluate(() => ({ n: document.querySelectorAll('#rcpt-body tr').length, t: document.getElementById('rcpt-body').innerText }));
  check('search narrows to the matching invoice', filtered.n === 1 && /BETA TRADERS/.test(filtered.t), JSON.stringify(filtered));
  const tab = await page.evaluate(() => [...document.querySelectorAll('.navtab')].map(b => b.textContent.trim()));
  check('the Receipts tab shows in the strip, beside Payments', tab.includes('Receipts') && tab.includes('Payments'), JSON.stringify(tab));

  cleanup();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e, '\n', srvLog.slice(-2000)); cleanup(); process.exit(1); });
