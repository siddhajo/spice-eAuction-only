// "UPDATE THE OTHER APP TOO" REMINDERS (master-reminders.js).
//
// Two copies of this app stand in for the Auction app and the Trade app, each
// with its own data folder, linked to each other with a shared secret. The
// seller / buyer lists stay separate — only reminders travel:
//
//   [off]     no link → writes record nothing, the inbox refuses notices
//   [link]    save + test the link; a wrong secret is refused
//   [seller]  added → one reminder in the other app; later edits merge into
//             it; an unchanged re-save sends nothing; a bank change counts
//   [buyer]   a buyer change reaches the other app's bell too
//   [done]    marked done → the next change opens a fresh reminder
//   [delete]  deleting a seller is reported
//   [back]    the other direction works the same
//   [bulk]    60 quick sellers → 60 reminders, delivered in batches
//   [down]    other app unreachable → kept, error shown, delivered later
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PA = 47561, PB = 47562;
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '\n         ' + JSON.stringify(detail).slice(0, 600) : '')); }
}
const procs = [], dirs = [];
let logs = { A: '', B: '' };
function start(tag, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-' + tag + '-'));
  dirs.push(dir);
  const p = spawn('node', [path.join(ROOT, 'server.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { SPICE_DATA_DIR: dir, PORT: String(port), NODE_ENV: 'test' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', b => { logs[tag] += b; }); p.stderr.on('data', b => { logs[tag] += b; });
  procs.push(p);
  return p;
}
function cleanup() {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch (_) {} }
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}
function client(port) {
  const base = `http://127.0.0.1:${port}`;
  const c = { token: '' };
  c.api = async (method, url, body, headers) => {
    const r = await fetch(base + url, { method, headers: Object.assign({ 'Content-Type': 'application/json' },
      c.token ? { Authorization: 'Bearer ' + c.token } : {}, headers || {}), body: body ? JSON.stringify(body) : undefined });
    let d = null; try { d = await r.json(); } catch (_) {}
    return { status: r.status, d };
  };
  c.wait = async () => {
    for (let i = 0; i < 200; i++) {
      try { const r = await fetch(base + '/api/health'); if (r.status < 500) return; } catch (_) {}
      await new Promise(r => setTimeout(r, 250));
    }
  };
  c.up = async () => {
    await c.wait();
    const l = await c.api('POST', '/api/login', { username: 'admin', password: 'admin123' });
    c.token = l.d && l.d.token;
    if (!c.token) throw new Error('login failed on ' + port + ': ' + JSON.stringify(l));
  };
  c.inbox = async () => (await c.api('GET', '/api/master-reminders?done=1')).d;
  c.flush = async () => (await c.api('POST', '/api/master-reminders/send-now')).d;
  return c;
}

(async () => {
  start('A', PA); start('B', PB);
  const A = client(PA), B = client(PB);
  await A.up(); await B.up();

  console.log('\n[off] nothing travels until the link is on');
  let r = await A.api('POST', '/api/traders', { name: 'EARLY SELLER', tel: '9000000001', ppla: 'BODI' });
  check('a seller is added with the link off', r.status === 201 || r.status === 200, r);
  let ib = await A.inbox();
  check('…and nothing waits to be sent', ib && ib.link && ib.link.pending === 0 && ib.link.enabled === false, ib && ib.link);
  r = await B.api('POST', '/api/master-reminders/inbox', { from: 'X', items: [] }, { 'X-Master-Secret': 'whatever-secret' });
  check('an app with reminders off refuses notices', r.status === 403, r);

  console.log('\n[link] set up both sides');
  const SECRET = 'spice-link-secret-1';
  r = await A.api('PUT', '/api/master-reminders/link', { peer_url: 'ftp://nope', secret: SECRET, enabled: true });
  check('a bad address is refused', r.status === 400, r);
  r = await A.api('PUT', '/api/master-reminders/link', { peer_url: `http://127.0.0.1:${PB}`, secret: 'short', enabled: true });
  check('a short secret is refused', r.status === 400, r);
  r = await A.api('PUT', '/api/master-reminders/link', { peer_url: `http://127.0.0.1:${PB}/`, secret: SECRET, enabled: true });
  check('A saves its link to B', r.status === 200, r);
  r = await B.api('PUT', '/api/master-reminders/link', { peer_url: `http://127.0.0.1:${PA}`, secret: 'a-different-secret', enabled: true });
  r = await A.api('POST', '/api/master-reminders/link/test');
  check('a mismatched secret fails the test, with a reason', r.status === 502 && /secret/i.test(r.d.error), r);
  await B.api('PUT', '/api/master-reminders/link', { peer_url: `http://127.0.0.1:${PA}`, secret: SECRET, enabled: true });
  r = await A.api('POST', '/api/master-reminders/link/test');
  check('the link test passes once both secrets match', r.status === 200 && r.d.ok, r);
  const cfg = (await A.api('GET', '/api/master-reminders/link')).d;
  check('the secret is never sent back to the screen', cfg && cfg.has_secret === true && !('secret' in cfg), cfg);
  check('the address is stored without a trailing slash', cfg && cfg.peer_url === `http://127.0.0.1:${PB}`, cfg);

  console.log('\n[seller] added, then edited — one reminder');
  r = await A.api('POST', '/api/traders', { name: 'RAVI PLANTER', tel: '9790744441', ppla: 'BODIMETTU', user_id: 'P0001',
    banks: [{ bank_name: 'HDFC', ifsc: 'HDFC0000111', acctnum: '111111111111', holder_name: 'RAVI PLANTER', is_default: 1 }] });
  const ravi = r.d && r.d.trader;
  check('A adds a seller', ravi && ravi.id, r);
  await A.flush();
  ib = await B.inbox();
  const rv = (ib.open || []).filter(x => x.name === 'RAVI PLANTER');
  check('B gets one open reminder for it', rv.length === 1, ib.open);
  check('…saying "Seller added in Trade/Auction"', rv[0] && rv[0].kind === 'seller' && rv[0].ops.includes('added') && rv[0].origin, rv[0]);
  check('…with the user ID to find it by', rv[0] && rv[0].ref === 'P0001', rv[0]);
  check("the early seller (added while off) never shows up", !(ib.open || []).some(x => x.name === 'EARLY SELLER'), ib.open.map(x => x.name));
  const bl = (await B.api('GET', '/api/traders?search=RAVI')).d;
  const blRows = Array.isArray(bl) ? bl : ((bl && (bl.traders || bl.rows || bl.items)) || []);
  check("B's own seller list is untouched (nothing is synced)", !blRows.some(t => t.name === 'RAVI PLANTER'), blRows.map(t => t.name));

  r = await A.api('PUT', `/api/traders/${ravi.id}`, Object.assign({}, ravi, { tel: '9790744499',
    banks: [{ bank_name: 'HDFC', ifsc: 'HDFC0000111', acctnum: '111111111111', holder_name: 'RAVI PLANTER', is_default: 1 }] }));
  check('A changes the phone number', r.status === 200, r);
  await A.flush();
  ib = await B.inbox();
  const rv2 = (ib.open || []).filter(x => x.name === 'RAVI PLANTER');
  check('still ONE reminder, now "added + changed"', rv2.length === 1 && rv2[0].ops.includes('changed') && rv2[0].changes === 2, rv2);
  check('…listing the phone as changed', rv2[0] && rv2[0].fields.includes('phone'), rv2[0]);

  const pendBefore = (await A.inbox()).link.pending;
  r = await A.api('PUT', `/api/traders/${ravi.id}`, Object.assign({}, ravi, { tel: '9790744499',
    banks: [{ bank_name: 'HDFC', ifsc: 'HDFC0000111', acctnum: '111111111111', holder_name: 'RAVI PLANTER', is_default: 1 }] }));
  const pendAfter = (await A.inbox()).link.pending;
  check('re-saving without a change sends nothing', pendBefore === 0 && pendAfter === 0, [pendBefore, pendAfter]);

  r = await A.api('PUT', `/api/traders/${ravi.id}`, Object.assign({}, ravi, { tel: '9790744499',
    banks: [{ bank_name: 'SBI', ifsc: 'SBIN0000999', acctnum: '999999999999', holder_name: 'RAVI PLANTER', is_default: 1 }] }));
  await A.flush();
  ib = await B.inbox();
  const rv3 = (ib.open || []).find(x => x.name === 'RAVI PLANTER');
  check('a new bank account is reported as "bank account"', rv3 && rv3.fields.includes('bank account'), rv3);

  console.log('\n[buyer]');
  r = await A.api('POST', '/api/buyers', { buyer: 'B101', buyer1: 'KERALA SPICE EXPORTS', pla: 'KOCHI', state: 'KERALA', gstin: '32ABCDE1234F1Z5' });
  check('A adds a buyer', r.status === 200 || r.status === 201, r);
  await A.flush();
  ib = await B.inbox();
  const by = (ib.open || []).find(x => x.kind === 'buyer');
  check('B gets a buyer reminder by name', by && by.name === 'KERALA SPICE EXPORTS' && by.ref === 'B101', ib.open);

  console.log('\n[done] mark done, then a new change opens a new reminder');
  r = await B.api('POST', `/api/master-reminders/${rv3.id}/done`);
  ib = await B.inbox();
  check('marked done → off the open list, on the done list with who did it', !ib.open.some(x => x.id === rv3.id) &&
        ib.done.some(x => x.id === rv3.id && x.done_by === 'admin'), ib);
  await A.api('PUT', `/api/traders/${ravi.id}`, Object.assign({}, ravi, { ppla: 'CUMBUM', tel: '9790744499',
    banks: [{ bank_name: 'SBI', ifsc: 'SBIN0000999', acctnum: '999999999999', holder_name: 'RAVI PLANTER', is_default: 1 }] }));
  await A.flush();
  ib = await B.inbox();
  const fresh = ib.open.filter(x => x.name === 'RAVI PLANTER');
  check('the next change is a fresh open reminder (place)', fresh.length === 1 && fresh[0].id !== rv3.id && fresh[0].fields.includes('place'), fresh);
  r = await B.api('POST', `/api/master-reminders/${rv3.id}/undone`);
  ib = await B.inbox();
  check('"Undo" puts a done reminder back on the open list', ib.open.some(x => x.id === rv3.id), ib.open.map(x => x.id));

  console.log('\n[delete]');
  const tmp = (await A.api('POST', '/api/traders', { name: 'GONE SELLER', tel: '9000000777', ppla: 'THENI' })).d.trader;
  await A.api('DELETE', `/api/traders/${tmp.id}`);
  await A.flush();
  ib = await B.inbox();
  const gone = ib.open.find(x => x.name === 'GONE SELLER');
  check('a seller added then deleted shows "added + deleted"', gone && gone.ops.includes('deleted'), gone);

  console.log('\n[back] B → A works the same');
  await B.api('POST', '/api/traders', { name: 'MANI PLANTER', tel: '9790744442', ppla: 'BODI' });
  await B.flush();
  const ia = await A.inbox();
  check('A gets the reminder from B', ia.open.some(x => x.name === 'MANI PLANTER' && x.ops.includes('added')), ia.open);

  console.log('\n[bulk] many quick changes');
  for (let i = 0; i < 60; i++) await A.api('POST', '/api/traders', { name: 'BULK SELLER ' + i, tel: '91' + String(10000000 + i), ppla: 'BODI' });
  const t0 = Date.now();
  const fl = await A.flush();
  const ms = Date.now() - t0;
  ib = await B.inbox();
  check('60 new sellers → 60 reminders in B', ib.open.filter(x => /^BULK SELLER /.test(x.name)).length === 60, [fl, ib.open.length]);
  console.log(`         (60 changes delivered in ${ms} ms)`);

  console.log('\n[down] the other app is unreachable');
  // A normal stop (SIGTERM): the app saves its database on the signal. Give
  // it a moment to write, then make sure it is gone.
  const exited = new Promise(r => procs[1].once('exit', r));
  procs[1].kill('SIGTERM');
  await new Promise(r => setTimeout(r, 1000));
  try { procs[1].kill('SIGKILL'); } catch (_) {}
  await exited;
  await A.api('POST', '/api/traders', { name: 'WHILE DOWN', tel: '9000000888', ppla: 'BODI' });
  await A.flush();
  const ia2 = await A.inbox();
  check('the change waits, and the problem is shown', ia2.link.pending === 1 && /reach/i.test(ia2.link.last_error), ia2.link);
  // B comes back on the same data folder.
  const dirB = dirs[1];
  const p2 = spawn('node', [path.join(ROOT, 'server.js')], { cwd: ROOT,
    env: Object.assign({}, process.env, { SPICE_DATA_DIR: dirB, PORT: String(PB), NODE_ENV: 'test' }), stdio: ['ignore', 'pipe', 'pipe'] });
  p2.stdout.on('data', b => { logs.B += b; }); p2.stderr.on('data', b => { logs.B += b; });
  procs.push(p2);
  await B.wait();   // same session as before the restart (one session per user)
  await A.flush();
  ib = await B.inbox();
  const ia3 = await A.inbox();
  check('…and is delivered when it is back', ib.open.some(x => x.name === 'WHILE DOWN') && ia3.link.pending === 0 && !ia3.link.last_error, [ia3.link, ib.open.length]);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log(Object.entries(logs).map(([k, v]) => k + ':\n' + v.split('\n').filter(l => /error|Error|master/.test(l)).slice(-15).join('\n')).join('\n'));
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); console.log(logs.A.slice(-1500), logs.B.slice(-1500)); cleanup(); process.exit(1); });
