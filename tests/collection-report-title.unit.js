// Collection report heading comes from Settings → Invoice Settings →
// "Collection Report Title" (collection_report_title); blank → COLLECTION.
// Runs on a throwaway data dir (db.js reads SPICE_DATA_DIR).
const os = require('os'), path = require('path'), fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'coll-title-'));
process.env.SPICE_DATA_DIR = TMP;
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function check(n, c, d) { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } }
(async () => {
  const { initDb, getDb } = require(path.join(ROOT, 'db.js'));
  await initDb();
  const db = getDb();
  require(path.join(ROOT, 'company-config.js')).initCompanySettings(db);
  const ar = require(path.join(ROOT, 'auction-reports.js'));
  const ExcelJS = require('exceljs');
  db.run("INSERT INTO auctions (ano, date) VALUES ('7', '2026-12-20')");
  const aid = db.get("SELECT id FROM auctions WHERE ano='7'").id;
  const setT = v => db.run("UPDATE company_settings SET value=? WHERE key='collection_report_title'", [v]);
  const row = db.get("SELECT value, category FROM company_settings WHERE key='collection_report_title'");
  check('setting seeded with default COLLECTION under Invoice Settings', row && row.value === 'COLLECTION' && row.category === 'invoice', JSON.stringify(row));

  async function xlsxText() {
    const out = await ar.collectionXlsx(db, aid);
    const buf = Buffer.isBuffer(out) ? out : (out && out.buffer) || out;
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
    const vals = []; wb.worksheets[0].eachRow(r => r.eachCell(c => vals.push(String(c.value))));
    return vals.join('|');
  }
  // pdfkit deflates each content stream and writes standard-font text as hex
  // glyph strings — inflate the streams and look for the title's hex.
  async function pdfHas(text) {
    const out = await ar.collectionPdf(db, aid);
    const buf = Buffer.isBuffer(out) ? out : (out && out.buffer) || out;
    const s = buf.toString('latin1'), zlib = require('zlib');
    const hex = Buffer.from(text, 'latin1').toString('hex');
    let body = '';
    const re = /stream\r?\n([\s\S]*?)endstream/g; let m;
    while ((m = re.exec(s))) { try { body += zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch (_) {} }
    // Kerning splits a word into a TJ array (<4441> 30 <494c59>): join just
    // the hex runs of each array so the word reads through.
    const joined = (body.match(/\[[^\]]*\]/g) || [])
      .map(a => (a.match(/<([0-9a-fA-F]*)>/g) || []).map(h => h.slice(1, -1)).join('')).join('|');
    return joined.toLowerCase().includes(hex) || body.includes(text);
  }
  check('default PDF heading is COLLECTION', await pdfHas('COLLECTION'));
  setT('DAILY STATEMENT');
  check('PDF heading uses the setting', await pdfHas('DAILY STATEMENT'));
  check('… and no longer prints COLLECTION', !(await pdfHas('COLLECTION')));
  // The XLSX writer prints the company band only (no report title), so the
  // setting has nothing to replace there — just make sure it still builds.
  check('XLSX still builds', (await xlsxText()).length > 0);
  setT('   ');
  check('blank setting falls back to COLLECTION', await pdfHas('COLLECTION'));
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed\n`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
