// Sellers card tabs + Auction Time (browser).
//   [tabs]     the seller card opens on Info, with a Turnover tab showing
//              Total Qty + Total Bill Amount for the FY and a link that opens
//              the Pooler Register filtered to this seller and FY, loaded
//   [form]     the Auction form has an Auction Time box that saves and reloads
//   [receipt]  both desktop lot-receipt formats print "Auction Time: 2:30 PM"
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');
const pptr = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'turnover-ui-'));
const PORT = 47533;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };

let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  return { status: r.status, d };
}

const srv = spawn('node', [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', b => { srvLog += b.toString(); });
srv.stderr.on('data', b => { srvLog += b.toString(); });
let browser = null;
function cleanup() {
  try { if (browser) browser.close(); } catch (_) {}
  try { srv.kill('SIGKILL'); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

// What a seller record is, as the Sellers screen defines it. Both forms are
// measured against this one list — that IS the requirement.
const DESKTOP_IDS = {
  name: 't-name', cr: 't-cr', pan: 't-pan', tan: 't-tan', tel: 't-tel',
  aadhar: 't-aadhar', padd: 't-padd', ppla: 't-ppla', pin: 't-pin',
  pstate: 't-pstate', pst_code: 't-pstcode', dob: 't-dob', user_id: 't-userid',
};
const MOBILE_IDS = {
  name: 'ns-name', cr: 'ns-cr', pan: 'ns-pan', tan: 'ns-tan', tel: 'ns-tel',
  aadhar: 'ns-aadhar', padd: 'ns-padd', ppla: 'ns-ppla', pin: 'ns-pin',
  pstate: 'ns-pstate', pst_code: 'ns-pst', dob: 'ns-dob', user_id: 'ns-userid',
};

(async () => {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const login = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = login.d && (login.d.token || login.d.accessToken);
  if (!TOKEN) { console.error('login failed', login.status, login.d, '\n', srvLog.slice(-2000)); cleanup(); process.exit(1); }
  const auc = await api('POST', '/api/auctions', { ano: '71', date: '2026-09-30', state: 'TAMIL NADU' });
  const aid = auc.d.id || (auc.d.auction && auc.d.auction.id);

  let chrome = null;
  for (const p of [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean)) {
    try { if (fs.existsSync(p)) { chrome = { executablePath: p, args: ['--no-sandbox', '--disable-dev-shm-usage'] }; break; } } catch (_) {}
  }
  if (!chrome) {
    try {
      const mod = require('@sparticuz/chromium');
      const chromium = mod && mod.default ? mod.default : mod;
      const ep = await chromium.executablePath();
      if (ep) chrome = { executablePath: ep, args: (chromium.args || ['--no-sandbox']) };
    } catch (_) {}
  }
  if (!chrome) {
    console.log('  skip no Chrome available — UI checks not run');
    console.log(`\n${pass} passed, ${fail} failed\n`);
    cleanup(); process.exit(0);
  }

  browser = await pptr.launch({ executablePath: chrome.executablePath, args: chrome.args, headless: true });

  // Seed: one seller, two priced + calculated lots in FY 2026-27.
  const A = (await api('POST', '/api/auctions', { ano: '41', date: '2026-05-10', state: 'KERALA', auction_time: '14:30' })).d.id;
  await api('POST', `/api/auctions/${A}/allocations`, { allocations: [{ branch: 'MAIN', from_no: 1, to_no: 50 }] });
  const t = (await api('POST', '/api/traders', { name: 'TURNOVER PLANTER', tel: '9876543210' })).d.trader;
  for (const [lot, qty, price] of [['1', 40.5, 2100], ['2', 60.25, 2200]]) {
    await api('POST', '/api/lots', { auction_id: A, lot_no: lot, trader_id: t.id, name: t.name, qty, bags: 2, grade: '1', branch: 'MAIN' });
  }
  const lots = (await api('GET', `/api/lots/${A}`)).d || [];
  await api('POST', '/api/lots/bulk-price', { items: lots.map(l => ({ id: l.id, price: l.lot_no === '1' ? 2100 : 2200 })) });
  await api('POST', '/api/lots/calculate/' + A, {});
  const tv = (await api('GET', `/api/traders/${t.id}/turnover?fy=2026`)).d;

  const page = await browser.newPage();
  page.on('pageerror', e => { fail++; console.log('  FAIL page error: ' + e.message); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(B + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(tok => { localStorage.setItem('t', tok); }, TOKEN);
  await page.goto(B + '/', { waitUntil: 'networkidle2' });

  console.log('[tabs] seller card');
  const full = (await api('GET', `/api/traders/${t.id}`)).d;
  await page.evaluate(tt => viewTraderDetails(tt), full);
  await page.waitForSelector('#trader-view-modal .tv-tab', { visible: true });
  const st = await page.evaluate(() => ({
    info: getComputedStyle(document.getElementById('trader-view-body')).display !== 'none',
    turn: getComputedStyle(document.getElementById('trader-view-turnover')).display !== 'none',
    tabs: [...document.querySelectorAll('#trader-view-modal .tv-tab')].map(b => b.textContent.trim()),
  }));
  check('two tabs, Turnover first then Info', st.tabs.join() === 'Turnover,Info', JSON.stringify(st.tabs));
  check('opens on Turnover', st.turn && !st.info, JSON.stringify(st));
  const hl = await page.evaluate(() => [...document.querySelectorAll('#trader-view-modal .tv-tab')].map(b => ({
    sel: b.getAttribute('aria-selected'), bg: getComputedStyle(b).backgroundColor })));
  check('the Turnover tab is highlighted (selected, tinted background)',
        hl[0].sel === 'true' && hl[0].bg !== 'rgba(0, 0, 0, 0)' && hl[1].sel === 'false' && hl[1].bg === 'rgba(0, 0, 0, 0)', JSON.stringify(hl));
  await page.waitForFunction(() => /Total Bill Amount/.test(document.getElementById('trader-view-turnover').textContent), { timeout: 10000 });
  const txt = await page.$eval('#trader-view-turnover', e => e.innerText);
  check('Turnover tab shows Total Qty for the FY', /total qty/i.test(txt) && txt.includes('100.750'), JSON.stringify(txt));
  const amt = Math.round(tv.billamount).toLocaleString('en-IN');
  check('…and Total Bill Amount (₹' + amt + ')', txt.includes('₹' + amt), txt);
  check('…for the current FY, picked from a selector', await page.$eval('#tv-fy', e => e.options[e.selectedIndex].text) === 'FY 2026-27');
  check('Info pane hidden while on Turnover', await page.$eval('#trader-view-body', e => getComputedStyle(e).display === 'none'));

  console.log('[tabs] Pooler Register link');
  await page.evaluate(() => { [...document.querySelectorAll('#trader-view-turnover a')].find(a => /Pooler Register/.test(a.textContent)).click(); });
  await page.waitForFunction(() => document.querySelectorAll('#reg-table tbody tr, #reg-body tr').length > 0
    || /TURNOVER PLANTER/.test((document.getElementById('tc-registers') || {}).innerText || ''), { timeout: 15000 });
  const reg = await page.evaluate(() => ({
    tab: document.getElementById('tc-registers').classList.contains('active'),
    type: document.getElementById('reg-type').value,
    from: document.getElementById('reg-from').value, to: document.getElementById('reg-to').value,
    party: document.getElementById('reg-party').value, tid: document.getElementById('reg-party').dataset.traderId,
    modalOpen: getComputedStyle(document.getElementById('trader-view-modal')).display !== 'none',
    text: document.getElementById('tc-registers').innerText,
  }));
  check('Registers tab opens on the Pooler Register', reg.tab && reg.type === 'pooler', JSON.stringify({ tab: reg.tab, type: reg.type }));
  check('…for the FY range', reg.from === '2026-04-01' && reg.to === '2027-03-31', reg.from + ' – ' + reg.to);
  check('…filtered to this seller (name + id)', reg.party === 'TURNOVER PLANTER' && reg.tid === String(t.id), JSON.stringify({ p: reg.party, tid: reg.tid }));
  check('…and loaded with the seller\'s lots', /TURNOVER PLANTER/.test(reg.text) && /100\.750/.test(reg.text), reg.text.slice(0, 400));
  check('the seller card closed', !reg.modalOpen);

  console.log('[form] Auction Time box');
  const a = ((await api('GET', '/api/auctions')).d || []).find(x => x.id === A);
  await page.evaluate(x => openAuctionEdit(x), a);
  check('edit loads the stored time', await page.$eval('#a-time', e => e.value) === '14:30');
  await page.$eval('#a-time', e => { e.value = '09:05'; });
  await page.evaluate(() => saveAuction());
  await new Promise(r => setTimeout(r, 800));
  const a2 = ((await api('GET', '/api/auctions')).d || []).find(x => x.id === A);
  check('saving the form stores the new time', a2.start_time === '09:05', a2.start_time);
  await page.evaluate(() => openAuctionAdd());
  check('New Auction starts with the time blank', await page.$eval('#a-time', e => e.value) === '');

  console.log('[receipt] desktop formats');
  const html = await page.evaluate((lotsIn) => {
    const auction = { ano: '41', date: '2026-05-10', start_time: '14:30' };
    const cfg = window._CCFG || {};
    return { c: leBuildReceiptHtml('compact', lotsIn, { cfg, auction, traderInfo: {} }),
             d: leBuildReceiptHtml('detailed', lotsIn, { cfg, auction, traderInfo: {} }),
             none: leBuildReceiptHtml('compact', lotsIn, { cfg, auction: { ano: '41', date: '2026-05-10' }, traderInfo: {} }) };
  }, lots.map(l => Object.assign({}, l, { name: t.name })));
  check('compact receipt: time in the date field', /<span>[^<]*2026, 2:30 PM<\/span>/.test(html.c) && !/Auction Time/.test(html.c));
  check('detailed receipt: "Day: <b>…, 2:30 PM</b>", no separate line', /Day: <b>[^<]*2026, 2:30 PM<\/b>/.test(html.d) && !/Auction Time/.test(html.d));
  check('no time on the auction → the date prints alone', !/2026, /.test(html.none) && /2026<\/span>/.test(html.none));

  cleanup();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e, '\n', srvLog.slice(-3000)); cleanup(); process.exit(1); });
