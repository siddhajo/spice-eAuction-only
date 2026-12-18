// DBF / XLSX exports (Export Center → DBF Exports) must carry every field the
// app stores — fixed 2026-12-18 after "few fields are missing":
//   • lots CROP was hard-coded blank; moisture / gross / sample weight /
//     gunny / refund / handling / bill amount were never exported
//   • purchases + bills BR came out blank (never stored) → taken from lots
//   • invoices lacked additional charge, TI count, lorry no, distance
//   • the Sellers / Buyers .dbf lacked what their .xlsx already had
//   • planter debit notes had no export at all
// Fake db: the exporters only call db.all(sql, params), so the test feeds
// rows directly and never touches a database.
const path = require('path'), fs = require('fs'), os = require('os');
const { DBF_EXPORTS } = require(path.join(__dirname, '..', 'dbf-exports'));
const { DBFFile } = require('dbffile');
const ExcelJS = require('exceljs');

let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };

const ROWS = {
  lots: [{ trade_no: '14', trade_date: '2026-12-01', lot_no: '007', crop: '2026', grade: '1', branch: 'KUMILY',
           name: 'RAMU', bags: 2, qty: 50.5, gross_wt: 53.4, sample_wt: 2.85, moisture: '6.8', gunny: 1,
           refund: 120.5, sertax: 30, bilamt: 1000, balance: 900 }],
  invoices: [{ ano: '14', date: '2026-12-01', invo: '5', buyer: 'AB', addl_name: 'FREIGHT', addl_chg: 250,
               no_ti: 2, lorry_no: 'KL69D9735', distance_km: 120, tot: 5000 }],
  purchases: [{ ano: '14', date: '2026-12-01', name: 'DEALER', invo: '3', br: '', lot_branch: 'KUMILY', lot_no: '007', total: 10 }],
  bills: [{ ano: '14', date: '2026-12-01', name: 'RAMU', bil: 9, br: '', lot_branch: 'PUTTADY', lot_no: '008', net: 10 }],
  traders: [{ name: 'RAMU', holder_name: 'RAMU', tan: 'BLRA12345C', user_id: 'U1', dob: '1980-05-04',
              whatsapp: '9876543210', email: 'r@example.com' }],
  buyers: [{ buyer: 'AB', buyer1: 'AB TRADERS', code: 'AB1', sbl: 'SBL9', email: 'ab@example.com', tdsq: 'Y',
             cbuyer1: 'AB GODOWN', cgstin: '33ABCDE1234F1Z5', cpan: 'ABCDE1234F' }],
  debit_notes: [{ ano: '14', date: '2026-12-01', name: 'DEALER', note_no: '1', total: 118 }],
  debit_notes_planter: [{ ano: '14', date: '2026-12-01', name: 'RAMU', note_no: '4', lot_no: '007', total: 59 }],
};

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbf-fields-'));
  const out = {};
  for (const [k, def] of Object.entries(DBF_EXPORTS)) {
    const db = { all: () => ROWS[k] || [] };
    const p = path.join(tmp, k + '.dbf');
    fs.writeFileSync(p, await def.fn(db, { format: 'dbf' }));
    const f = await DBFFile.open(p);
    out[k] = { fields: f.fields.map(x => x.name), rec: (await f.readRecords())[0] || {} };
    if (!['traders', 'buyers'].includes(k)) {
      const wb = new ExcelJS.Workbook(); await wb.xlsx.load(await def.fn(db, { format: 'xlsx' }));
      const xh = wb.worksheets[0].getRow(1).values.slice(1);
      check(`${k}: .xlsx has exactly the .dbf columns`, JSON.stringify(xh) === JSON.stringify(out[k].fields));
    }
  }
  const L = out.lots.rec;
  check('lots: CROP is the stored crop (was always blank)', L.CROP === '2026', JSON.stringify(L.CROP));
  check('lots: weights, moisture, gunny exported', L.GROSS_WT === 53.4 && L.SAMPLE_WT === 2.85 && L.MOISTURE === '6.8' && L.GUNNY === 1, JSON.stringify(L));
  check('lots: refund, handling, bill amount exported', L.REFUND === 120.5 && L.SERTAX === 30 && L.BILAMT === 1000);
  check('lots: the original CPA1 columns keep their order (new ones appended)',
        out.lots.fields.slice(0, 3).join() === 'ANO,DATE,LOT' && out.lots.fields.indexOf('BALANCE') < out.lots.fields.indexOf('GROSS_WT'));
  const I = out.invoices.rec;
  check('invoices: additional charge, TI count, lorry, distance',
        I.ADDL_NAME === 'FREIGHT' && I.ADDL_CHG === 250 && I.NO_TI === 2 && I.LORRY_NO === 'KL69D9735' && I.DIST_KM === 120, JSON.stringify(I));
  check('purchases: BR taken from the lots when not stored', out.purchases.rec.BR === 'KUMILY' && out.purchases.rec.LOT_NO === '007');
  check('bills: BR taken from the lots when not stored', out.bills.rec.BR === 'PUTTADY' && out.bills.rec.LOT_NO === '008');
  const T = out.traders.rec;
  check('sellers .dbf: TAN, USER_ID, DOB, WHATSAPP, EMAIL',
        T.TAN === 'BLRA12345C' && T.USER_ID === 'U1' && T.DOB === '04/05/1980' && T.WHATSAPP === '9876543210' && T.EMAIL === 'r@example.com', JSON.stringify(T));
  const Bu = out.buyers.rec;
  check('buyers .dbf: CODE, SBL, EMAIL, TDSQ + consignee block',
        Bu.CODE === 'AB1' && Bu.SBL === 'SBL9' && Bu.EMAIL === 'ab@example.com' && Bu.TDSQ === 'Y'
        && Bu.CBUYER1 === 'AB GODOWN' && Bu.CGSTIN === '33ABCDE1234F1Z5' && Bu.CPAN === 'ABCDE1234F', JSON.stringify(Bu));
  check('planter debit notes: a module exists, named DEBITP',
        DBF_EXPORTS.debit_notes_planter && DBF_EXPORTS.debit_notes_planter.name === 'DEBITP');
  check('planter debit notes: note no, lot no, total',
        out.debit_notes_planter.rec.NOTE_NO === '4' && out.debit_notes_planter.rec.LOT_NO === '007' && out.debit_notes_planter.rec.TOTAL === 59);
  check('every DBF field name fits the 10-character limit',
        Object.values(out).every(o => o.fields.every(n => n.length <= 10)));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
