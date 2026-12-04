// CROP RECEIPT — ONE SHARED SERIES, NEVER TWO LOTS ON ONE NUMBER.
//
// Each Lot Entry device seeds its Crop Receipt field from
// /api/crop-receipt/next once and then counts up on its own. Two phones that
// seeded at the same moment used to count up in parallel and save the same
// numbers (lot 060 at Nirappelkada and lot 131 at Anavilasam both on 3174).
// POST /api/lots now keeps a sent number only while it is free, and replaces a
// taken one with the next free number, reporting it in crpt_reassigned.
//
//   node tests/crop-receipt-unique.http.js
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'crpt-uniq-'));
const PORT = 47388;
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

const srv = spawn('node', [path.join(ROOT, 'server.js')], {
  cwd: ROOT, env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = ''; srv.stdout.on('data', b => srvLog += b); srv.stderr.on('data', b => srvLog += b);
const cleanup = () => {
  try { srv.kill('SIGKILL'); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
};

(async () => {
  for (let i = 0; i < 120; i++) { try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {} await new Promise(r => setTimeout(r, 250)); }
  TOKEN = ((await api('POST', '/api/login', { username: 'admin', password: 'admin123' })).d || {}).token;
  if (!TOKEN) { console.log('login failed\n' + srvLog.slice(-2000)); cleanup(); process.exit(1); }

  const AID = (await api('POST', '/api/auctions', { ano: '26', date: '2026-12-04', crop_type: 'VST' })).d.id;
  let n = 0;
  const lot = (branch, crpt) => api('POST', '/api/lots', {
    auction_id: AID, lot_no: String(++n), branch, name: 'SELLER ' + n, cr: 'CR.', bags: 5, qty: 100, grade: '1', crpt,
  });

  console.log('[A] two phones seeded from the same "next" number');
  const seed = (await api('GET', '/api/crop-receipt/next')).d.next;
  // Phone 1 at Nirappelkada and phone 2 at Anavilasam both start at 3174.
  const p1a = await lot('NIRAPPELKADA', '3174');
  check('the first save keeps the number it was sent', p1a.d.lot.crpt === '3174' && p1a.d.crpt_reassigned === null, JSON.stringify(p1a.d.lot && p1a.d.lot.crpt));
  const p2a = await lot('ANAVILASAM', '3174');
  check('the second phone does NOT get 3174 again', p2a.d.lot.crpt !== '3174', p2a.d.lot.crpt);
  check('...it gets the next free number, 3175', p2a.d.lot.crpt === '3175', p2a.d.lot.crpt);
  check('...and is told so', !!p2a.d.crpt_reassigned && p2a.d.crpt_reassigned.sent === '3174' && p2a.d.crpt_reassigned.saved === '3175', JSON.stringify(p2a.d.crpt_reassigned));
  // Phone 1 counts up locally to 3175 — now taken by phone 2.
  const p1b = await lot('NIRAPPELKADA', '3175');
  check('phone 1 counting into a taken number is moved on to 3176', p1b.d.lot.crpt === '3176', p1b.d.lot.crpt);

  console.log('[B] numbers nobody holds are kept as typed');
  const free = await lot('KARITHODU', '5000');
  check('a free number (even out of order) is kept', free.d.lot.crpt === '5000' && free.d.crpt_reassigned === null, free.d.lot.crpt);
  const after = await lot('KARITHODU', '3176');
  check('a clash after a jump goes to max+1 (5001)', after.d.lot.crpt === '5001', after.d.lot.crpt);

  console.log('[C] what is not part of the series is left alone');
  const blank = await lot('KARITHODU', '');
  check('a blank receipt stays blank', blank.d.lot.crpt === '' && blank.d.crpt_reassigned === null, JSON.stringify(blank.d.lot.crpt));
  const t1 = await lot('KARITHODU', 'RNS');
  const t2 = await lot('KARITHODU', 'RNS');
  check('free text is kept even when repeated', t1.d.lot.crpt === 'RNS' && t2.d.lot.crpt === 'RNS', `${t1.d.lot.crpt}/${t2.d.lot.crpt}`);

  console.log('[D] the whole trade has no repeated receipt number');
  const lots = (await api('GET', `/api/lots?auction_id=${AID}`)).d;
  const arr = Array.isArray(lots) ? lots : (lots && (lots.lots || lots.rows)) || [];
  const nums = arr.map(l => String(l.crpt || '')).filter(v => /\d$/.test(v));
  check('every numeric receipt is unique', nums.length >= 5 && new Set(nums).size === nums.length, JSON.stringify(nums));
  check('/api/crop-receipt/next continues after the highest (5002)', (await api('GET', '/api/crop-receipt/next')).d.next === '5002');
  void seed;

  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log(e.stack + '\n' + srvLog.slice(-2000)); cleanup(); process.exit(1); });
