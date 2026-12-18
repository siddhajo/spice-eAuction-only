// Add / Edit Seller: the bank "Holder Name" follows the seller "Name".
//
//   [desktop] typing Name fills every holder box the operator has not typed
//             in; typing a holder never changes Name and stops that box
//             following; clearing it hands it back; a new row starts on Name;
//             Edit keeps a stored holder that differs from the name
//   [mobile]  the PWA's Add Seller does the same
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');
const pptr = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'holder-sync-'));
const PORT = 47457;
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

  // Types like an operator: real key events, so the inline oninput AND the
  // modal's uppercase-on-type listener both fire in their real order.
  async function typeInto(page, sel, text, clear = true) {
    await page.focus(sel);
    if (clear) {
      await page.$eval(sel, e => e.select());
      await page.keyboard.press('Backspace');
    }
    await page.type(sel, text);
  }

  // ══ DESKTOP ══
  const page = await browser.newPage();
  page.on('pageerror', e => { fail++; console.log('  FAIL page error: ' + e.message); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(B + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(tok => { localStorage.setItem('t', tok); }, TOKEN);
  await page.goto(B + '/', { waitUntil: 'networkidle2' });
  await page.evaluate(() => openTraderAdd());
  await page.waitForSelector('#t-banks-container .bank-holder', { visible: true, timeout: 15000 });
  const holders = () => page.evaluate(() => [...document.querySelectorAll('#t-banks-container .bank-holder')].map(h => h.value));
  const nameVal = () => page.$eval('#t-name', e => e.value);

  console.log('[desktop] Add Seller');
  await typeInto(page, '#t-name', 'ramu estate');
  check('typing Name fills Holder Name (upper-cased like the Name)', (await holders())[0] === 'RAMU ESTATE', JSON.stringify(await holders()));
  await typeInto(page, '#t-name', 'ramu estates');
  check('editing Name updates Holder Name again', (await holders())[0] === 'RAMU ESTATES', JSON.stringify(await holders()));
  await typeInto(page, '#t-banks-container .bank-holder', 'r kumar');
  check('editing Holder Name leaves Name alone', (await nameVal()) === 'RAMU ESTATES', await nameVal());
  await typeInto(page, '#t-name', 'ramu estate co');
  check('…and a typed holder is no longer overwritten by Name', (await holders())[0] === 'R KUMAR', JSON.stringify(await holders()));
  await page.evaluate(() => addBankRow());
  check('a new bank row starts on the current Name', (await holders())[1] === 'RAMU ESTATE CO', JSON.stringify(await holders()));
  await typeInto(page, '#t-banks-container .bank-holder', '', true);
  await typeInto(page, '#t-name', 'ramu');
  check('clearing a holder hands it back to Name', JSON.stringify(await holders()) === JSON.stringify(['RAMU', 'RAMU']), JSON.stringify(await holders()));

  console.log('[desktop] Edit Seller');
  const mk = await api('POST', '/api/traders', { name: 'SITA ESTATE', tel: '9876543210',
    banks: [
      { acctnum: '123456789012', ifsc: 'SBIN0001234', holder_name: 'SITA ESTATE', is_default: 1 },
      { acctnum: '223456789012', ifsc: 'SBIN0001234', holder_name: 'K SITA' },
    ] });
  const tid = mk.d && mk.d.trader && mk.d.trader.id;
  await page.evaluate(() => hideModal('trader-modal'));
  await page.evaluate(id => openTraderEdit(id), tid);
  await page.waitForFunction(() => document.querySelectorAll('#t-banks-container .bank-holder').length === 2, { timeout: 10000 });
  await page.waitForSelector('#t-name', { visible: true });
  await typeInto(page, '#t-name', 'sita estates');
  const eh = await holders();
  check('Edit: a holder that matched the name follows the edit', eh[0] === 'SITA ESTATES', JSON.stringify(eh));
  check('Edit: a different stored holder is kept', eh[1] === 'K SITA', JSON.stringify(eh));

  // ══ MOBILE ══
  console.log('[mobile] Add Seller');
  const m = await browser.newPage();
  m.on('pageerror', e => { fail++; console.log('  FAIL mobile page error: ' + e.message); });
  await m.setViewport({ width: 390, height: 844, isMobile: true });
  await m.goto(B + '/mobile', { waitUntil: 'domcontentloaded' });
  await m.evaluate(tok => { try { localStorage.setItem('t', tok); } catch (_) {} }, TOKEN);
  await m.goto(B + '/mobile', { waitUntil: 'networkidle2' });
  await m.evaluate(() => { openSellerModal('', ''); toggleSellerBanks(); });
  await m.waitForSelector('#ns-bank-rows .ns-bk-holder', { visible: true, timeout: 15000 });
  const mh = () => m.evaluate(() => [...document.querySelectorAll('#ns-bank-rows .ns-bk-holder')].map(h => h.value));
  await typeInto(m, '#ns-name', 'gopal farm');
  check('mobile: typing NAME fills HOLDER NAME', (await mh())[0] === 'GOPAL FARM', JSON.stringify(await mh()));
  await typeInto(m, '#ns-bank-rows .ns-bk-holder', 'gopalan');
  check('mobile: editing HOLDER leaves NAME alone', (await m.$eval('#ns-name', e => e.value)) === 'GOPAL FARM');
  await typeInto(m, '#ns-name', 'gopal farms');
  check('mobile: …and the typed holder is kept', (await mh())[0] === 'GOPALAN', JSON.stringify(await mh()));
  await m.evaluate(() => nsAddBankRow());
  check('mobile: a new row starts on NAME', (await mh())[1] === 'GOPAL FARMS', JSON.stringify(await mh()));

  cleanup();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e, '\n', srvLog.slice(-3000)); cleanup(); process.exit(1); });
