// Phone / email validation + Default Moisture % — end-to-end against a live
// server on a throwaway data dir.
//
//   [1] the rule itself (contact-validation.js): exactly 10 digits, blank OK
//   [2] Sellers: POST/PUT reject a short / long phone, a bad WhatsApp, a bad
//       email; an UPDATE that resends an unchanged legacy bad phone still saves
//   [3] Buyers: same for tel + email
//   [4] Lot dummy details: alternate phone
//   [5] Company settings: a changed phone / email setting is checked, an
//       unchanged one is not
//   [6] default_moisture exists and reaches the mobile /api/config
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-val-'));
const PORT = 47331;
const B = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n         ' + detail : '')); }
}

let TOKEN = '';
async function api(method, url, body) {
  const r = await fetch(B + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' },
      TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  return { status: r.status, d };
}

console.log('[1] the rule');
{
  const { phoneError, emailError, phoneListError } = require(path.join(ROOT, 'contact-validation'));
  check('9 digits rejected',  /exactly 10 digits \(you entered 9\)/.test(phoneError('987654321')));
  check('11 digits rejected', /exactly 10 digits \(you entered 11\)/.test(phoneError('98765432101')));
  check('10 digits accepted', phoneError('9876543210') === '');
  check('spaces ignored',     phoneError('98765 43210') === '');
  check('blank accepted',     phoneError('') === '' && phoneError(null) === '');
  check('letters rejected',   /digits only/.test(phoneError('98765abcde')));
  check('email ok',           emailError('a.b@example.com') === '');
  check('truncated email rejected', /incorrect/.test(emailError('someone@gm')));
  check('phone list: every entry checked', phoneListError('9790745462 / 8248922434') === ''
        && /"12345" is incorrect/.test(phoneListError('9790745462 / 12345')));

  console.log('\n[1b] updates only check NEW or CHANGED values');
  const { firstContactError } = require(path.join(ROOT, 'contact-validation'));
  const F = { tel: ['phone', 'Phone number'] };
  check('a stored legacy bad phone resent unchanged → allowed', firstContactError({ tel: '0' }, F, { tel: '0' }) === '');
  check('changing it to another bad value → rejected', /incorrect/.test(firstContactError({ tel: '123' }, F, { tel: '0' })));
  check('a create (no stored row) always checks', /incorrect/.test(firstContactError({ tel: '0' }, F)));
}

const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', b => { srvLog += b.toString(); });
srv.stderr.on('data', b => { srvLog += b.toString(); });
function cleanup() {
  try { srv.kill('SIGKILL'); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

(async () => {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const login = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = login.d && (login.d.token || login.d.accessToken);
  if (!TOKEN) { console.error('login failed', login.status, login.d, '\n', srvLog.slice(-3000)); cleanup(); process.exit(1); }

  console.log('\n[2] sellers');
  let r = await api('POST', '/api/traders', { name: 'SHORT PHONE', tel: '98765' });
  check('add seller with 5-digit phone → 400', r.status === 400 && /Phone number is incorrect/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('POST', '/api/traders', { name: 'LONG PHONE', tel: '987654321012' });
  check('add seller with 12-digit phone → 400', r.status === 400 && /you entered 12/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('POST', '/api/traders', { name: 'BAD WA', tel: '9876543210', whatsapp: '12345' });
  check('bad WhatsApp → 400', r.status === 400 && /WhatsApp number is incorrect/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('POST', '/api/traders', { name: 'BAD MAIL', tel: '9876543210', email: 'x@gm' });
  check('bad email → 400', r.status === 400 && /Email is incorrect/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('POST', '/api/traders', { name: 'GOOD SELLER', tel: '9876543210' });
  const tid = r.d && r.d.trader && r.d.trader.id;
  check('add seller with 10-digit phone → saved', (r.status === 200 || r.status === 201) && tid, JSON.stringify(r));
  r = await api('POST', '/api/traders', { name: 'NO PHONE' });
  check('add seller with no phone → saved (phone is optional)', (r.status === 200 || r.status === 201), JSON.stringify(r));
  r = await api('PUT', `/api/traders/${tid}`, { name: 'GOOD SELLER', tel: '987654321' });
  check('edit seller to 9-digit phone → 400', r.status === 400, JSON.stringify(r));

  // Resending the stored phone unchanged alongside another edit must save.
  // (The "unchanged legacy bad value" path is covered at unit level in [1b].)
  r = await api('PUT', `/api/traders/${tid}`, { name: 'GOOD SELLER', tel: '9876543210', ppla: 'KUMILY' });
  check('edit other fields, phone unchanged → saved', r.status === 200, JSON.stringify(r));

  console.log('\n[3] buyers');
  r = await api('POST', '/api/buyers', { buyer: 'BUY1', buyer1: 'BUYER ONE', tel: '12345' });
  check('add buyer with 5-digit phone → 400', r.status === 400 && /Phone number is incorrect/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('POST', '/api/buyers', { buyer: 'BUY1', buyer1: 'BUYER ONE', tel: '9876543210', email: 'bad@x' });
  check('add buyer with bad email → 400', r.status === 400 && /Email is incorrect/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('POST', '/api/buyers', { buyer: 'BUY1', buyer1: 'BUYER ONE', tel: '9876543210', email: 'buyer@example.com' });
  check('add valid buyer → saved', r.status === 200, JSON.stringify(r));
  const buyers = (await api('GET', '/api/buyers')).d;
  const bl = Array.isArray(buyers) ? buyers : (buyers && (buyers.rows || buyers.buyers || buyers.data)) || [];
  const bid = (bl.find(b => b.buyer === 'BUY1') || {}).id;
  r = await api('PUT', `/api/buyers/${bid}`, { buyer: 'BUY1', buyer1: 'BUYER ONE', tel: '98765432101', email: 'buyer@example.com' });
  check('edit buyer to 11-digit phone → 400', r.status === 400, JSON.stringify(r));
  r = await api('PUT', `/api/buyers/${bid}`, { buyer: 'BUY1', buyer1: 'BUYER ONE RENAMED', tel: '9876543210', email: 'buyer@example.com' });
  check('edit buyer, contacts unchanged → saved', r.status === 200, JSON.stringify(r));

  console.log('\n[4] lot dummy details');
  await api('PUT', '/api/company-settings', { settings: { flag_lot_dummy_details: 'true' } });
  r = await api('POST', '/api/lots/dummy-details/bulk', { ids: [999999], dummy_tel: '12345' });
  check('alternate phone 5 digits → 400', r.status === 400 && /Alternate phone is incorrect/.test(r.d && r.d.error), JSON.stringify(r));

  console.log('\n[5] company settings');
  r = await api('PUT', '/api/company-settings', { settings: { kl_phone: '12345' } });
  check('changed kl_phone 5 digits → 400', r.status === 400 && /Kerala address phone is incorrect/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('PUT', '/api/company-settings', { settings: { kl_email: 'nope' } });
  check('changed kl_email invalid → 400', r.status === 400, JSON.stringify(r));
  r = await api('PUT', '/api/company-settings', { settings: { app_contact: '9790745462 / 123' } });
  check('support number list with a bad entry → 400', r.status === 400 && /"123" is incorrect/.test(r.d && r.d.error), JSON.stringify(r));
  r = await api('PUT', '/api/company-settings', { settings: { kl_phone: '9747360094', kl_email: 'office@example.com' } });
  check('valid phone + email → saved', r.status === 200, JSON.stringify(r));
  const flat0 = (await api('GET', '/api/company-settings/flat')).d || {};
  r = await api('PUT', '/api/company-settings', { settings: { app_contact: flat0.app_contact, sample_weight: '0.1' } });
  check('re-sending an unchanged contact value with another setting → saved', r.status === 200, JSON.stringify(r));

  console.log('\n[6] default moisture');
  const flat = (await api('GET', '/api/company-settings/flat')).d || {};
  check('default_moisture setting exists (blank by default)', Object.prototype.hasOwnProperty.call(flat, 'default_moisture') && flat.default_moisture === '', JSON.stringify(flat.default_moisture));
  r = await api('PUT', '/api/company-settings', { settings: { default_moisture: '12.5' } });
  check('default_moisture saves', r.status === 200, JSON.stringify(r));
  const cfg = (await api('GET', '/api/config')).d || {};
  check('mobile /api/config carries defaultMoisture', cfg.defaultMoisture === '12.5', JSON.stringify(cfg.defaultMoisture));

  cleanup();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e, '\n', srvLog.slice(-3000)); cleanup(); process.exit(1); });
