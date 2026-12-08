// SPICE BOARD REPORTS — the Preview and Print path.
//
// Regression guard. The screen's Preview embeds the report PDF in an iframe
// and Print opens it in a tab; both go through two small helpers in
// index.html — `_sbPdfUrl()` builds the export URL, `_sbPdfLink()` trades it
// for a parked `/p/<id>/<Real Name>.pdf` link. A merge once dropped BOTH
// while leaving every call site in place, so `sbLoadPreview()` threw a
// ReferenceError the instant it reached them.
//
// What made that expensive to spot: the caption above the frame is written
// BEFORE the throw, from a different endpoint. So the screen showed
// "Buyers Statement — Auction No: 25 · …" over an empty box and looked like
// a report with no rows, not like broken code. Excel and PDF kept working
// (they call `sbDownload()`, which touches neither helper), which pointed
// the search at the reports rather than at the preview.
//
// Hence two halves below. [wiring] is the one that would have caught it —
// the bug was never server-side. [preview] pins the link contract the
// iframe depends on: a mint that needs auth, and a parked link that does
// NOT (an iframe sends no Authorization header).
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-preview-'));
const PORT = 47391;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };

let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, {
    method, headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  return { status: r.status, d };
}
// Deliberately WITHOUT an Authorization header — this is how the iframe and
// the print tab fetch a parked link.
async function anon(url) {
  const r = await fetch(B + url);
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()),
           type: r.headers.get('content-type') || '',
           disp: r.headers.get('content-disposition') || '' };
}

const srv = spawn('node', [path.join(ROOT, 'server.js')], {
  cwd: ROOT, env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = ''; srv.stdout.on('data', b => srvLog += b); srv.stderr.on('data', b => srvLog += b);
const cleanup = () => {
  try { srv.kill('SIGKILL'); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
};

// Every type the screen's report dropdown offers. A new <option> there
// without an entry here is the gap this list exists to make obvious.
const REPORTS = ['buyers_statement', 'form_d', 'form_d1', 'form_c', 'litre_weight'];

// Two depots and two buyers, priced — enough that every report has rows to
// render. An empty trade would still mint a link, which is exactly the
// assertion that must not be allowed to pass vacuously.
const LOTS = [
  { lot_no: '001', branch: 'ANAVILASAM',   name: 'SELLER ONE',   cr: 'CR.9001', qty: 100, bags: 10, price: 500, amount: 50000, code: 'B1', buyer: 'BUYER ONE' },
  { lot_no: '002', branch: 'ANAVILASAM',   name: 'SELLER TWO',   cr: 'CR.9002', qty:  80, bags:  8, price: 450, amount: 36000, code: 'B2', buyer: 'BUYER TWO' },
  { lot_no: '003', branch: 'NIRAPPELKADA', name: 'SELLER THREE', cr: 'CR.9003', qty:  60, bags:  6, price: 600, amount: 36000, code: 'B1', buyer: 'BUYER ONE' },
];

(async () => {
  for (let i = 0; i < 160; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const lr = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = lr.d && (lr.d.token || lr.d.accessToken);
  if (!TOKEN) { console.log('login failed\n' + srvLog.slice(-2000)); cleanup(); process.exit(1); }

  const AID = (await api('POST', '/api/auctions', { ano: '25', date: '2026-12-04', state: 'KERALA', crop_type: 'VST' })).d.id;
  for (const l of LOTS) {
    await api('POST', '/api/lots', Object.assign({ auction_id: AID, grade: '1', crop: 'CARDAMOM', buyer1: l.buyer }, l));
  }

  // ══ [wiring] the Preview / Print helpers exist ═══════════════════
  // index.html is one 2.5MB file with no module boundaries, so a call site
  // whose function went missing fails only when an operator presses the
  // button. These are the names sbLoadPreview() and sbPrint() reach for.
  console.log('\n[wiring] every helper the Preview path calls is defined');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const defined = (fn) => new RegExp(
    `(?:async\\s+)?function\\s+${fn}\\s*\\(|(?:const|let|var)\\s+${fn}\\s*=`).test(html);
  for (const fn of ['_sbPdfUrl', '_sbPdfLink', '_sbClearPreviewUrl', '_pdfPreviewHref', '_openPdfInTab']) {
    const called = new RegExp(`(?<![\\w$.])${fn}\\s*\\(`).test(html);
    check(`${fn}() is defined, not just called`, defined(fn),
          called ? 'called but never defined — Preview/Print will throw a ReferenceError' : 'neither defined nor called');
  }
  check('Preview asks for a /p/ link, not a blob',
        /_sbPdfLink\s*\(\s*\)/.test(html) && /previewlink=1/.test(html),
        'the iframe must load a named link so Save offers the real filename');

  // ══ [preview] the link contract the iframe depends on ════════════
  console.log('\n[preview] each report mints a parked PDF link');
  for (const rpt of REPORTS) {
    const mint = await api('GET', `/api/spice-board-reports/${rpt}/export?auctionId=${AID}&format=pdf&previewlink=1`);
    const url = mint.d && mint.d.url;
    check(`${rpt} returns a link`, mint.status === 200 && /^\/p\/[0-9a-f]+\/.+\.pdf$/.test(String(url)),
          `HTTP ${mint.status} ${JSON.stringify(mint.d).slice(0, 160)}`);
    if (!url) continue;

    // The iframe carries no Authorization header; the parked link must serve
    // without one, or the preview pane renders the login error as a PDF.
    const got = await anon(url);
    check(`…${rpt} link serves without an auth header`, got.status === 200, `HTTP ${got.status}`);
    check(`…${rpt} is a real PDF`, got.buf.slice(0, 4).toString() === '%PDF', got.buf.slice(0, 8).toString('hex'));
    check(`…${rpt} served inline as application/pdf`,
          /application\/pdf/.test(got.type) && /^inline/.test(got.disp), `${got.type} | ${got.disp}`);
    // The filename in the path is what the viewer's Save offers — the whole
    // reason Preview uses a link instead of a blob URL.
    check(`…${rpt} link carries the report's real filename`,
          /filename="[^"]+\.pdf"/.test(got.disp) && !/blob/i.test(got.disp), got.disp);
    check(`…${rpt} has more than an empty page`, got.buf.length > 1200, `${got.buf.length} bytes`);
  }

  // ══ [print] and the direct export still works ════════════════════
  // sbPrint() and sbDownload() hit the same URL without previewlink=1.
  console.log('\n[print] the same URL without previewlink returns the bytes');
  const direct = await anon(`/api/spice-board-reports/form_c/export?auctionId=${AID}&format=pdf`);
  check('minting a report still requires auth', direct.status === 401 || direct.status === 403,
        `HTTP ${direct.status} — an unauthenticated export would leak the trade`);

  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERROR: ' + (e && e.stack || e) + '\n' + srvLog.slice(-3000)); cleanup(); process.exit(1); });
