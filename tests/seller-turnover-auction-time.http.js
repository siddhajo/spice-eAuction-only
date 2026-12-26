// [turnover] GET /api/traders/:id/turnover — Sellers card "Turnover" tab.
//            Totals must equal the Pooler Register's own totals for the same
//            seller (trader_id) and FY range, since the tab links there.
// [time]     Auction Time set on the Auction form (auctions.start_time):
//            saved on create, kept by an edit that does not send it, cleared
//            by an explicit '', "2:30 PM" normalised to "14:30"; printed on
//            the thermal (ESC/POS) lot receipt.
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'turnover-'));
const PORT = 47512;
const B = `http://127.0.0.1:${PORT}`;
let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };
let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, { method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined });
  let d = null; const txt = await r.text(); try { d = JSON.parse(txt); } catch (_) { d = txt; }
  return { status: r.status, d };
}
const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT,
  env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', b => log += b); srv.stderr.on('data', b => log += b);
const cleanup = () => { try { srv.kill('SIGKILL'); } catch (_) {} try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} };

(async () => {
  for (let i = 0; i < 120; i++) { try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {} await new Promise(r => setTimeout(r, 250)); }
  TOKEN = (await api('POST', '/api/login', { username: 'admin', password: 'admin123' })).d.token;

  console.log('[time] auction time on create / edit');
  const c = await api('POST', '/api/auctions', { ano: '41', date: '2026-05-10', state: 'KERALA', auction_time: '14:30' });
  const A1 = c.d.id;
  check('create returns the time', c.d.auction_time === '14:30', JSON.stringify(c.d));
  const row = () => api('GET', '/api/auctions').then(r => (r.d || []).find(a => a.id === A1) || {});
  check('stored in start_time', (await row()).start_time === '14:30');
  await api('PUT', `/api/auctions/${A1}`, { ano: '41', date: '2026-05-10', state: 'KERALA' });
  check('an edit without the field keeps it', (await row()).start_time === '14:30');
  await api('PUT', `/api/auctions/${A1}`, { ano: '41', date: '2026-05-10', state: 'KERALA', auction_time: '2:30 PM' });
  check('"2:30 PM" is stored as 14:30', (await row()).start_time === '14:30');
  await api('PUT', `/api/auctions/${A1}`, { ano: '41', date: '2026-05-10', state: 'KERALA', auction_time: '' });
  check("an explicit '' clears it", (await row()).start_time === '');
  await api('PUT', `/api/auctions/${A1}`, { ano: '41', date: '2026-05-10', state: 'KERALA', auction_time: '09:05' });

  // Seller with lots in two FYs (2025-26 and 2026-27).
  const A0 = (await api('POST', '/api/auctions', { ano: '12', date: '2025-06-01', state: 'KERALA' })).d.id;
  const t = (await api('POST', '/api/traders', { name: 'TURNOVER PLANTER', tel: '9876543210' })).d.trader;
  for (const [aid, lot, qty, price] of [[A0, '1', 50, 2000], [A1, '1', 40.5, 2100], [A1, '2', 60.25, 2200]]) {
    await api('POST', `/api/auctions/${aid}/allocations`, { allocations: [{ branch: 'MAIN', from_no: 1, to_no: 50 }] });
    await api('POST', '/api/lots', { auction_id: aid, lot_no: lot, trader_id: t.id, name: t.name, qty, bags: 2, grade: '1', branch: 'MAIN' });
    const lots = (await api('GET', `/api/lots/${aid}`)).d || [];
    const l = lots.find(x => String(x.lot_no) === lot);
    await api('POST', '/api/lots/bulk-price', { items: [{ id: l.id, price }] });
    await api('POST', '/api/lots/calculate/' + aid, {});
  }

  console.log('\n[turnover]');
  const tv = (await api('GET', `/api/traders/${t.id}/turnover?fy=2026`)).d;
  check('FY 2026-27 runs 1 Apr 2026 – 31 Mar 2027 (no FY start set)', tv.from === '2026-04-01' && tv.to === '2027-03-31', JSON.stringify(tv));
  check('2 lots, qty 100.75', tv.lots === 2 && tv.qty === 100.75, JSON.stringify(tv));
  const reg = (await api('GET', `/api/registers/individual?kind=pooler&from=${tv.from}&to=${tv.to}&party=${encodeURIComponent(t.name)}&traderId=${t.id}`)).d;
  const p = (reg.parties || [])[0] || {};
  check('Total Qty equals the Pooler Register total', tv.qty === Math.round((p.summary.qty) * 1000) / 1000, `${tv.qty} vs ${p.summary && p.summary.qty}`);
  check('Total Bill Amount equals the Pooler Register total (and is non-zero)',
        tv.billamount > 0 && tv.billamount === Math.round(p.summary.billamount * 100) / 100, `${tv.billamount} vs ${p.summary && p.summary.billamount}`);
  check('per-name breakdown carries the name the register links to', tv.names.length === 1 && tv.names[0].name === t.name, JSON.stringify(tv.names));
  check('FY list offers both years, newest first', tv.fys.map(x => x.fy).join() === '2026,2025' && tv.fys[0].label === '2026-27', JSON.stringify(tv.fys));
  const tv25 = (await api('GET', `/api/traders/${t.id}/turnover?fy=2025`)).d;
  check('FY 2025-26 holds only the older lot', tv25.lots === 1 && tv25.qty === 50, JSON.stringify(tv25));
  await api('PUT', '/api/company-settings', { settings: { season_start: '2026-06-01' } });
  const tvJ = (await api('GET', `/api/traders/${t.id}/turnover?fy=2025`)).d;
  check('FY start from Settings (1 June) moves the window: FY 2025 = Jun 2025 – May 2026', tvJ.from === '2025-06-01' && tvJ.to === '2026-05-31' && tvJ.lots === 3, JSON.stringify(tvJ));
  check('unknown seller → 404', (await api('GET', '/api/traders/999999/turnover')).status === 404);

  console.log('\n[time] thermal receipt');
  const lot = ((await api('GET', `/api/lots/${A1}`)).d || [])[0];
  const esc = await fetch(`${B}/api/lots/${lot.id}/receipt.escpos?token=${TOKEN}`, { headers: { Authorization: 'Bearer ' + TOKEN } });
  const bytes = Buffer.from(await esc.arrayBuffer()).toString('latin1');
  // 58mm = 32 chars: "Auction #41" + "Date: 10/05/2026, 9:05 AM" is too long, so
  // the "Date:" label drops and the time stays IN the date field, same line.
  check('ESC/POS receipt prints the time with the date, on the Auction # line',
        /Auction #41 +10\/05\/2026, 9:05 AM/.test(bytes), bytes.slice(0, 400).replace(/[^\x20-\x7e\n]/g, '.'));
  check('…and no separate Auction Time line', !bytes.includes('Auction Time'));
  const lot0 = ((await api('GET', `/api/lots/${A0}`)).d || [])[0];
  const esc0 = Buffer.from(await (await fetch(`${B}/api/lots/${lot0.id}/receipt.escpos`, { headers: { Authorization: 'Bearer ' + TOKEN } })).arrayBuffer()).toString('latin1');
  check('no time set → the date prints alone', /Day: 01\/06\/2025\r?\n/.test(esc0) && !/01\/06\/2025,/.test(esc0), esc0.slice(0, 400).replace(/[^\x20-\x7e\n]/g, '.'));
  const pdf = await fetch(`${B}/api/lots/${lot.id}/receipt`, { headers: { Authorization: 'Bearer ' + TOKEN } });
  check('PDF receipt still renders (detailed)', pdf.status === 200 && (pdf.headers.get('content-type') || '').includes('pdf'));
  const pdfc = await fetch(`${B}/api/lots/${lot.id}/receipt?format=compact`, { headers: { Authorization: 'Bearer ' + TOKEN } });
  check('PDF receipt still renders (compact)', pdfc.status === 200);

  cleanup();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e, log.slice(-2000)); cleanup(); process.exit(1); });
