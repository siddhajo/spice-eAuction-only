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
  e = await post({ key: alpha.key, amount: 150000.5, rdate: '2026-12-23', mode: 'UPI' });
  check('rest of the balance → paid', e.status === 200 && e.d.row.status === 'paid' && e.d.row.balance === 0, JSON.stringify(e.d.row));
  const R2 = (await api('GET', `/api/receipts/${aid}`)).d;
  check('totals: received 250000.50, balance 170000', R2.totals.received === 250000.5 && R2.totals.balance === 170000, JSON.stringify(R2.totals));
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
    const g = NAV_GROUPS.flatMap(x => x.subs ? x.subs : [x]).find(s => s.id === 'payments');
    return g ? g.items.map(i => i.label + ':' + i.tab) : null;
  });
  check('Payments group lists Payments, Advances, Receipts', JSON.stringify(nav) === JSON.stringify(['Payments:payments', 'Advances:payments', 'Receipts:receipts']), JSON.stringify(nav));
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
  check('table headings are Invno | TradeName | Name | Quantity | InvAmount | Received | Balance', JSON.stringify(ui.heads) === JSON.stringify(['Invno', 'TradeName', 'Name', 'Quantity', 'InvAmount', 'Received', 'Balance', '']), JSON.stringify(ui.heads));
  check('two invoice rows painted', ui.rows === 2, String(ui.rows));
  check('total row shows 200.750, 4,20,000.50, received 1,50,000.50, balance 2,70,000.00',
        /200\.750/.test(ui.foot) && /4,20,000\.50/.test(ui.foot) && /1,50,000\.50/.test(ui.foot) && /2,70,000\.00/.test(ui.foot), ui.foot);
  const kp = await page.evaluate(() => document.getElementById('rcpt-kpi-bal').textContent);
  check('Balance KPI = ₹2,70,000.00', kp === '₹2,70,000.00', kp);

  // Receive the BETA invoice in full through the modal.
  await page.evaluate(() => { const b = [...document.querySelectorAll('#rcpt-body tr')].find(t => /BETA/.test(t.innerText)); b.querySelector('button').click(); });
  await page.waitForSelector('#rcpt-modal.show', { timeout: 5000 });
  const pre = await page.evaluate(() => ({ amt: document.getElementById('rcpt-m-amount').value, date: document.getElementById('rcpt-m-date').value }));
  check('modal pre-fills the full balance and today', pre.amt === '170000.00' && /^\d{4}-\d{2}-\d{2}$/.test(pre.date), JSON.stringify(pre));
  await page.select('#rcpt-m-mode', 'RTGS');
  await page.type('#rcpt-m-ref', 'RTGS998');
  await page.click('#rcpt-m-save');
  await page.waitForFunction(() => !document.getElementById('rcpt-modal').classList.contains('show'), { timeout: 5000 });
  await page.waitForFunction(() => /✓ Received/.test(document.getElementById('rcpt-body').innerText), { timeout: 5000 });
  const after = await page.evaluate(() => document.getElementById('rcpt-kpi-bal').textContent);
  check('after receiving BETA in full, Balance = ₹1,00,000.00', after === '₹1,00,000.00', after);
  await page.select('#rcpt-status', 'due');
  const due = await page.evaluate(() => document.getElementById('rcpt-body').innerText);
  check('"Balance due" filter hides the fully received invoice', /ALPHA/.test(due) && !/BETA/.test(due), due);
  await page.select('#rcpt-status', 'all');
  // Over-balance is caught in the modal before it reaches the server.
  await page.evaluate(() => { const b = [...document.querySelectorAll('#rcpt-body tr')].find(t => /ALPHA/.test(t.innerText)); b.querySelector('button').click(); });
  await page.waitForSelector('#rcpt-modal.show');
  const listed = await page.evaluate(() => document.getElementById('rcpt-m-list').innerText);
  check('modal lists the earlier receipt on the invoice', /1,50,000\.50/.test(listed) && /UPI/.test(listed), listed);
  await page.$eval('#rcpt-m-amount', el => { el.value = '999999'; });
  await page.click('#rcpt-m-save');
  const errTxt = await page.evaluate(() => document.getElementById('rcpt-m-err').textContent);
  check('over-balance shows an error in the modal', /more than the balance/.test(errTxt), errTxt);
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
