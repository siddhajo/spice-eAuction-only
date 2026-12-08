// SELLERS / BUYERS MASTER EXPORT → IMPORT OLD DATA, round trip.
//
// The master exports exist so an operator can pull their seller and buyer
// masters out and put them back — into a rebuilt install, a sister concern,
// or after a bad edit. That only works if the file the export WRITES is a
// file the importer can READ, with nothing dropped in between. Four separate
// faults broke that, and each has a test below:
//
//   1. The exports carried the company brand band — three merged rows that
//      push the column headers to row 4. Import Old Data reads row 1 as its
//      header row, so a branded file auto-mapped ZERO of 16 fields and
//      counted the band itself as data rows. Guarded by [headers] + the
//      round trip; `skipCompanyHeader: true` is what fixes it, so a
//      well-meant "make the exports look consistent" change breaks this.
//   2. Columns simply absent from the export — whatsapp/email on sellers,
//      and FIFTEEN on buyers including the whole consignee block. Guarded by
//      [columns], which reads the table schema rather than a hardcoded list,
//      so a column added to the DB later fails here until it is exported too.
//   3. The export spelled the account holder HOLDER_NM (a 10-char DBF limit)
//      while the importer and sellers-template.xlsx both say HOLDER_NAME.
//   4. Buyers dedup is keyed on (buyer, code), but the export emitted no
//      CODE column — so the key never mapped and a re-import inserted a
//      SECOND copy of every buyer instead of skipping it. Guarded by
//      [dedup], which imports the same file twice.
const os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const XLSX = require(path.join(ROOT, 'node_modules', 'xlsx'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'master-rt-'));
const PORT = 47393;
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
async function upload(url, file, fields) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(file)]), path.basename(file));
  for (const k of Object.keys(fields || {})) fd.append(k, fields[k]);
  const r = await fetch(B + url, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN }, body: fd });
  let d = null; try { d = await r.json(); } catch (_) {}
  return { status: r.status, d };
}
const listOf = async (kind) => {
  const d = (await api('GET', '/api/' + (kind === 'sellers' ? 'traders' : 'buyers'))).d;
  return Array.isArray(d) ? d : (d.rows || d.traders || d.buyers || []);
};

const srv = spawn('node', [path.join(ROOT, 'server.js')], {
  cwd: ROOT, env: Object.assign({}, process.env, { SPICE_DATA_DIR: TMP, PORT: String(PORT), NODE_ENV: 'test' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = ''; srv.stdout.on('data', b => srvLog += b); srv.stderr.on('data', b => srvLog += b);
const cleanup = () => {
  try { srv.kill('SIGKILL'); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
};

// Every value distinct, and none equal to another field's value — a seed that
// reuses `name` for `holder_name` hides a fallback that silently substitutes
// one for the other.
const SELLER = {
  name: 'ALPHA PLANTER', cr: 'CR.1001', pan: 'ABCDE1234F', tan: 'CHEA12345B', tel: '9876543210',
  aadhar: '111122223333', padd: '12 HILL ROAD', ppla: 'BODI', pin: '625513',
  pstate: 'TAMIL NADU', pst_code: '33', user_id: 'UID-01', dob: '1980-01-31',
  whatsapp: '9876543211', email: 'alpha@example.com',
};
const BUYER = {
  buyer: 'B1', buyer1: 'ALPHA TRADERS', code: 'BC-1', sbl: 'SBL-777', add1: '5 MARKET ST',
  add2: 'NEAR TEMPLE', pla: 'KUMILY', pin: '685509', state: 'KERALA', st_code: '32',
  gstin: '32ABCDE1234F1Z5', pan: 'ABCDE1234F', tan: 'CHEA12345B', tel: '9000000001',
  ti: 'TI-9', sale: 'L', email: 'b1@example.com', tdsq: 'Y', dob: '1975-06-15',
  cbuyer1: 'ALPHA CONSIGNEE', cadd1: '9 PORT RD', cadd2: 'GODOWN 2', cpla: 'COCHIN',
  cpin: '682001', cstate: 'KERALA', cst_code: '32', cgstin: '32ZZZZE1234F1Z5',
  csbl: 'SBL-888', cpan: 'ZZZZE1234F',
};

(async () => {
  for (let i = 0; i < 160; i++) {
    try { const r = await fetch(B + '/api/health'); if (r.status < 500) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 250));
  }
  const lr = await api('POST', '/api/login', { username: 'admin', password: 'admin123' });
  TOKEN = lr.d && (lr.d.token || lr.d.accessToken);
  if (!TOKEN) { console.log('login failed\n' + srvLog.slice(-2000)); cleanup(); process.exit(1); }

  await api('POST', '/api/traders', SELLER);
  await api('POST', '/api/buyers', BUYER);

  for (const kind of ['sellers', 'buyers']) {
    const seed = kind === 'sellers' ? SELLER : BUYER;
    console.log(`\n[${kind}] export -> wipe -> import`);

    // What the create API actually stored. Comparing the round trip against
    // THIS (not against the seed) keeps the test honest: a field the create
    // endpoint ignores reads empty at both ends and would otherwise look
    // like it survived.
    const stored = (await listOf(kind))[0] || {};
    const testable = Object.keys(seed).filter(k => String(stored[k] ?? '') === String(seed[k]));
    check(`seeded row stored ${testable.length} of ${Object.keys(seed).length} fields`,
          testable.length >= Object.keys(seed).length - 3,
          'create API dropped: ' + Object.keys(seed).filter(k => !testable.includes(k)).join(', '));

    const r = await fetch(`${B}/api/master-exports/${kind}?format=xlsx`, { headers: { Authorization: 'Bearer ' + TOKEN } });
    const file = path.join(TMP, kind + '.xlsx');
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));

    // ══ [headers] the column headers must BE row 1 ════════════════
    const wb = XLSX.readFile(file);
    const grid = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
    const head = (grid[0] || []).map(c => String(c).trim()).filter(Boolean);
    check(`${kind}: headers are on row 1, not under a brand band`,
          head.length > 5 && /^(NAME|BUYER)$/i.test(String((grid[0] || [])[0] || '').trim()),
          `row 1 = ${JSON.stringify((grid[0] || []).slice(0, 4))}`);

    // ══ [columns] every data column reaches the sheet ═════════════
    // Driven off the live row, so a column added to the table later fails
    // here rather than going quietly missing from the export.
    const norm = s => String(s).toLowerCase().replace(/[\s\-/]+/g, '_');
    const out = new Set(head.map(norm));
    const skip = new Set(['id', 'created_at', 'banks', 'ifsc', 'acctnum', 'holder_name']);
    const absent = Object.keys(stored).filter(c => !skip.has(c) && !out.has(norm(c)));
    check(`${kind}: every data column is exported`, absent.length === 0, 'missing: ' + absent.join(', '));

    // ══ [roundtrip] the importer reads its own export ═════════════
    const pv = await upload('/api/import-old-data/preview', file, { module: kind });
    const mapping = (pv.d && pv.d.detectedMapping) || {};
    const unmapped = ((pv.d && pv.d.fields) || []).filter(f => !mapping[f]);
    check(`${kind}: every importable field auto-maps`, unmapped.length === 0, 'unmapped: ' + unmapped.join(', '));
    check(`${kind}: the duplicate key maps`, ((pv.d && pv.d.missingFields) || []).length === 0,
          'missing keyCols: ' + JSON.stringify(pv.d && pv.d.missingFields));
    check(`${kind}: the importer sees 1 row, not the brand band`, pv.d && pv.d.total === 1, `total=${pv.d && pv.d.total}`);

    // ══ [dedup] re-importing must skip, not duplicate ═════════════
    const again = await upload('/api/import-old-data/run', file, { module: kind, mapping: JSON.stringify(mapping) });
    check(`${kind}: re-importing the same file skips the existing row`,
          again.d && again.d.imported === 0 && again.d.skipped === 1,
          `imported:${again.d && again.d.imported} skipped:${again.d && again.d.skipped}`);
    check(`${kind}: …and no duplicate row was created`, (await listOf(kind)).length === 1,
          `${(await listOf(kind)).length} rows in the master`);

    // ══ [restore] wipe the master, rebuild it from the file ═══════
    for (const row of await listOf(kind)) await api('DELETE', '/api/' + (kind === 'sellers' ? 'traders' : 'buyers') + '/' + row.id);
    check(`${kind}: master emptied before the restore`, (await listOf(kind)).length === 0);

    const run = await upload('/api/import-old-data/run', file, { module: kind, mapping: JSON.stringify(mapping) });
    check(`${kind}: the export restores the master`, run.d && run.d.imported === 1,
          `imported:${run.d && run.d.imported} failed:${run.d && run.d.failed} ${JSON.stringify((run.d || {}).errors || []).slice(0, 200)}`);

    const back = (await listOf(kind))[0] || {};
    const lost = testable.filter(k => String(back[k] ?? '') !== String(stored[k] ?? ''));
    check(`${kind}: all ${testable.length} stored fields survived the round trip`, lost.length === 0,
          lost.map(k => `${k}: "${stored[k]}" -> "${back[k] ?? ''}"`).join('; '));

    // ══ [dedicated] the OTHER door into the same table ════════════
    // Sellers / Buyers each have their own importer behind the screen's
    // Import button, separate from Import Old Data and with its own column
    // map. It reads row 1 as the header too, and it has its own list of
    // accepted spellings — so the same export has to satisfy both. The
    // sellers INSERT used to omit whatsapp/email entirely, which dropped
    // them on every re-import no matter how good the file was.
    const dedicated = kind === 'sellers' ? '/api/traders/import' : '/api/buyers/import';
    for (const row of await listOf(kind)) await api('DELETE', '/api/' + (kind === 'sellers' ? 'traders' : 'buyers') + '/' + row.id);
    const dd = await upload(dedicated, file, { mode: 'append' });
    check(`${kind}: ${dedicated} restores the master too`, dd.d && dd.d.imported === 1,
          `imported:${dd.d && dd.d.imported} skipped:${dd.d && dd.d.skipped} total:${dd.d && dd.d.total}`);
    const back2 = (await listOf(kind))[0] || {};
    const lost2 = testable.filter(k => String(back2[k] ?? '') !== String(stored[k] ?? ''));
    check(`${kind}: …with all ${testable.length} fields intact`, lost2.length === 0,
          lost2.map(k => `${k}: "${stored[k]}" -> "${back2[k] ?? ''}"`).join('; '));
  }

  // ══ [template] the export and the blank template agree ═══════════
  // Both files feed the same importer, so a header spelled one way in one
  // and another way in the other means one of them silently fails to map —
  // which is how HOLDER_NM vs HOLDER_NAME survived unnoticed.
  console.log('\n[template] the export headers match the blank template');
  for (const [kind, tpl] of [['sellers', '/api/traders/template'], ['buyers', '/api/buyers/template']]) {
    const tr = await fetch(B + tpl, { headers: { Authorization: 'Bearer ' + TOKEN } });
    const tf = path.join(TMP, kind + '-template.xlsx');
    fs.writeFileSync(tf, Buffer.from(await tr.arrayBuffer()));
    const tg = XLSX.utils.sheet_to_json(XLSX.readFile(tf).Sheets[XLSX.readFile(tf).SheetNames[0]], { header: 1, defval: '' });
    const ti = tg.findIndex(rw => rw.some(c => /^(NAME|BUYER)$/i.test(String(c).trim())));
    const tplHead = (tg[ti] || []).map(c => String(c).trim()).filter(Boolean);
    const xg = XLSX.utils.sheet_to_json(XLSX.readFile(path.join(TMP, kind + '.xlsx')).Sheets[XLSX.readFile(path.join(TMP, kind + '.xlsx')).SheetNames[0]], { header: 1, defval: '' });
    const expHead = (xg[0] || []).map(c => String(c).trim()).filter(Boolean);
    // The export is a superset: the template only offers the fields an
    // operator fills in by hand. Every template header must appear in it,
    // spelled identically.
    const differ = tplHead.filter(h => !expHead.includes(h));
    check(`${kind}: every template header is spelled the same in the export`,
          differ.length === 0, 'template-only spellings: ' + differ.join(', '));
  }

  // ══ [legacy] files exported before HOLDER_NM was widened ═════════
  // Customers hold Sellers exports written with the DBF's 10-char
  // HOLDER_NM. Renaming the column to HOLDER_NAME must not strand them, so
  // both importers accept either spelling.
  console.log('\n[legacy] a HOLDER_NM file still imports its account holder');
  for (const [label, doImport] of [
    ['Import Old Data', (f) => upload('/api/import-old-data/run', f, { module: 'sellers' })],
    ['/api/traders/import', (f) => upload('/api/traders/import', f, { mode: 'append' })],
  ]) {
    for (const row of await listOf('sellers')) await api('DELETE', '/api/traders/' + row.id);
    const legacy = path.join(TMP, 'legacy-' + label.replace(/\W+/g, '') + '.xlsx');
    const wb2 = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([
      ['NAME', 'CR', 'PAN', 'HOLDER_NM'],
      ['LEGACY PLANTER', 'CR.2002', 'LEGAC1234F', 'LEGACY HOLDER'],
    ]), 'Sellers');
    XLSX.writeFile(wb2, legacy);
    const res = await doImport(legacy);
    const row = (await listOf('sellers'))[0] || {};
    check(`${label}: imports the legacy HOLDER_NM file`, res.d && res.d.imported === 1,
          `imported:${res.d && res.d.imported} skipped:${res.d && res.d.skipped}`);
    check(`${label}: …and maps HOLDER_NM to holder_name`,
          String(row.holder_name || '') === 'LEGACY HOLDER', `got "${row.holder_name}"`);
  }

  // ══ [banks] the one-to-many child rows ══════════════════════════
  // A seller may hold several accounts; traders.ifsc/acctnum/holder_name
  // carry only the default, so the rest ride on a second sheet. The owner is
  // identified by NAME + CR + USER_ID — never the name alone, because seller
  // names repeat and a bank attached to the wrong namesake is a payout into
  // someone else's account.
  console.log('\n[banks] a seller\'s accounts survive the round trip');
  for (const row of await listOf('sellers')) await api('DELETE', '/api/traders/' + row.id);
  const BANKED = {
    name: 'TWIN PLANTER', cr: 'CR.5001', user_id: 'UID-A', pan: 'AAAAA1111A',
    banks: [
      { bank_name: 'State Bank of India', branch: 'KUMILY', acctnum: '57060771549', ifsc: 'SBIN0070132', holder_name: 'TWIN PLANTER', account_type: 'Current', is_default: 1 },
      { bank_name: 'Canara Bank', branch: 'BODI', acctnum: '1005101006034', ifsc: 'CNRB0001005', holder_name: 'TWIN PLANTER', account_type: 'Savings', is_default: 0 },
    ],
  };
  // Same NAME, different CR and USER_ID — a different human being.
  const NAMESAKE = {
    name: 'TWIN PLANTER', cr: 'CR.5002', user_id: 'UID-B', pan: 'BBBBB2222B',
    banks: [{ bank_name: 'Federal Bank', branch: 'THENI', acctnum: '14260100007040', ifsc: 'FDRL0001426', holder_name: 'TWIN PLANTER TWO', account_type: 'Savings', is_default: 1 }],
  };
  await api('POST', '/api/traders', BANKED);
  await api('POST', '/api/traders', NAMESAKE);

  const br = await fetch(`${B}/api/master-exports/sellers?format=xlsx`, { headers: { Authorization: 'Bearer ' + TOKEN } });
  const bfile = path.join(TMP, 'sellers-banks.xlsx');
  fs.writeFileSync(bfile, Buffer.from(await br.arrayBuffer()));
  const bwb = XLSX.readFile(bfile);
  check('the sellers workbook carries a Banks sheet',
        bwb.SheetNames.some(n => /^banks$/i.test(n)), JSON.stringify(bwb.SheetNames));
  const bgrid = XLSX.utils.sheet_to_json(bwb.Sheets[bwb.SheetNames.find(n => /^banks$/i.test(n))], { header: 1, defval: '' });
  check('Banks headers are on row 1 too', String((bgrid[0] || [])[0]).trim() === 'NAME', JSON.stringify((bgrid[0] || []).slice(0, 4)));
  check('every bank row is exported', (bgrid.length - 1) === 3, `${bgrid.length - 1} rows`);
  check('…and each names its owner by NAME + CR + USER_ID',
        ['NAME', 'CR', 'USER_ID'].every(h => (bgrid[0] || []).includes(h)), JSON.stringify(bgrid[0]));

  // BOTH doors must restore the accounts, and restore them identically —
  // Import Old Data used to bring the sellers back without their banks, so
  // a master restored through that door silently lost every non-default
  // account and left the default ones unlinked.
  for (const [label, doImport] of [
    ['/api/traders/import', (f) => upload('/api/traders/import', f, { mode: 'append' })],
    ['Import Old Data', async (f) => {
      const pv = await upload('/api/import-old-data/preview', f, { module: 'sellers' });
      return upload('/api/import-old-data/run', f,
        { module: 'sellers', mapping: JSON.stringify((pv.d && pv.d.detectedMapping) || {}) });
    }],
  ]) {
    for (const row of await listOf('sellers')) await api('DELETE', '/api/traders/' + row.id);
    const r2 = await doImport(bfile);
    check(`${label}: restores both sellers and all 3 accounts`,
          r2.d && r2.d.imported === 2 && r2.d.banksImported === 3,
          `sellers:${r2.d && r2.d.imported} banks:${r2.d && r2.d.banksImported} skipped:${r2.d && r2.d.banksSkipped}`);
    const rs = await listOf('sellers');
    const cr = Object.fromEntries(rs.map(t => [t.cr, t]));
    const nb = async (id) => ((await api('GET', '/api/traders/' + id)).d || {}).banks || [];
    const one = await nb((cr['CR.5001'] || {}).id), two = await nb((cr['CR.5002'] || {}).id);
    check(`${label}: …2 accounts for one seller, 1 for the namesake`,
          one.length === 2 && two.length === 1, `${one.length} / ${two.length}`);
    check(`${label}: …the namesake's account is the right one`,
          two.length === 1 && two[0].acctnum === '14260100007040',
          JSON.stringify(two.map(b => b.acctnum)));
  }

  for (const row of await listOf('sellers')) await api('DELETE', '/api/traders/' + row.id);
  const bimp = await upload('/api/traders/import', bfile, { mode: 'append' });
  check('the import restores both sellers and their banks',
        bimp.d && bimp.d.imported === 2 && bimp.d.banksImported === 3,
        `sellers:${bimp.d && bimp.d.imported} banks:${bimp.d && bimp.d.banksImported} skipped:${bimp.d && bimp.d.banksSkipped}`);

  const restored = await listOf('sellers');
  const byCr = Object.fromEntries(restored.map(t => [t.cr, t]));
  const banksOf = async (id) => ((await api('GET', '/api/traders/' + id)).d || {}).banks || [];
  const b1 = await banksOf((byCr['CR.5001'] || {}).id);
  const b2 = await banksOf((byCr['CR.5002'] || {}).id);
  check('the two-account seller got both accounts', b1.length === 2, `${b1.length}`);
  check('the namesake got exactly their own one', b2.length === 1, `${b2.length}`);
  check('…and it is the right account, not the namesake\'s',
        b2.length === 1 && b2[0].acctnum === '14260100007040' && b2[0].ifsc === 'FDRL0001426',
        JSON.stringify(b2.map(b => b.acctnum)));
  check('the default bank is preserved',
        b1.filter(b => Number(b.is_default) === 1).length === 1 &&
        (b1.find(b => Number(b.is_default) === 1) || {}).acctnum === '57060771549',
        JSON.stringify(b1.map(b => `${b.acctnum}:${b.is_default}`)));
  check('bank_name / branch / account_type survive',
        b1.some(b => b.bank_name === 'Canara Bank' && b.branch === 'BODI' && b.account_type === 'Savings'),
        JSON.stringify(b1.map(b => `${b.bank_name}|${b.branch}|${b.account_type}`)));
  // Several exports read traders.acctnum/ifsc directly, so they must agree
  // with whichever bank is now default.
  const owner1 = (await api('GET', '/api/traders/' + (byCr['CR.5001'] || {}).id)).d || {};
  check('the legacy single-bank columns match the default bank',
        owner1.acctnum === '57060771549' && owner1.ifsc === 'SBIN0070132',
        `acctnum=${owner1.acctnum} ifsc=${owner1.ifsc}`);

  const bagain = await upload('/api/traders/import', bfile, { mode: 'append' });
  check('re-importing adds no duplicate banks',
        bagain.d && bagain.d.banksImported === 0 && bagain.d.banksSkipped === 3,
        `imported:${bagain.d && bagain.d.banksImported} skipped:${bagain.d && bagain.d.banksSkipped}`);
  check('…and the seller still has exactly 2 accounts',
        (await banksOf((byCr['CR.5001'] || {}).id)).length === 2);

  // ══ [namesake] one buyer code, two firms ════════════════════════
  // Buyer codes are reused: the live master has eight codes shared by two
  // firms each (BINOY is both KANDATHINKAL SPICES/KS and KOKO SPICES/KO).
  // (buyer, code) is what's actually unique, so both import doors must key
  // on the pair. /api/buyers/import keyed on `buyer` alone and skipped the
  // second firm every time — restoring a real master through that door lost
  // one buyer per collision, silently, reported only as "skipped".
  console.log('\n[namesake] two firms sharing one buyer code both survive');
  for (const [label, doImport] of [
    ['Import Old Data', (f) => upload('/api/import-old-data/run', f, { module: 'buyers' })],
    ['/api/buyers/import', (f) => upload('/api/buyers/import', f, { mode: 'append' })],
  ]) {
    for (const row of await listOf('buyers')) await api('DELETE', '/api/buyers/' + row.id);
    const twin = path.join(TMP, 'namesake-' + label.replace(/\W+/g, '') + '.xlsx');
    const wb3 = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb3, XLSX.utils.aoa_to_sheet([
      ['BUYER', 'BUYER1', 'CODE', 'GSTIN'],
      ['BINOY', 'KANDATHINKAL SPICES', 'KS', '32AAAAA1111A1Z1'],
      ['BINOY', 'KOKO SPICES PRIVATE LIMITED', 'KO', '32BBBBB2222B2Z2'],
    ]), 'Buyers');
    XLSX.writeFile(wb3, twin);

    const first = await doImport(twin);
    check(`${label}: both firms import under the shared code`,
          first.d && first.d.imported === 2, `imported:${first.d && first.d.imported} skipped:${first.d && first.d.skipped}`);
    const names = (await listOf('buyers')).map(b => b.buyer1).sort();
    check(`${label}: …and they are the two distinct firms`,
          names.length === 2 && names[0] !== names[1], JSON.stringify(names));

    // Re-importing must now skip BOTH, not re-insert either.
    const second = await doImport(twin);
    check(`${label}: re-import skips both rather than duplicating`,
          second.d && second.d.imported === 0 && second.d.skipped === 2,
          `imported:${second.d && second.d.imported} skipped:${second.d && second.d.skipped}`);
    check(`${label}: …leaving exactly 2 buyers`, (await listOf('buyers')).length === 2);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERROR: ' + (e && e.stack || e) + '\n' + srvLog.slice(-3000)); cleanup(); process.exit(1); });
