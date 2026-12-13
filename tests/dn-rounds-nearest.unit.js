// Debit notes round to the NEAREST rupee in Tally and in the e-invoice —
// dealer (RD Service) AND planter (URD) alike. (They rounded UP from
// 2026-10-30 until 2026-12-13; switched back so the dealer voucher agrees with
// the RD Purchase voucher's SE bill reference, which has always used r0.)
//
// THE TRAP THIS TEST EXISTS FOR: the rounding must be taken from the
// COMPONENTS, not from `row.total`. The stored total is already rounded (dealer
// to nearest under flag_round, planter UP by planterDebitNoteTotal()), so
// rounding it again just passes the stored figure through. Every row below
// carries a whole-rupee stored total, the way the database actually holds
// them, so a builder that read row.total would fail here.
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { generDebitNoteXML, buildDebitNoteIrpJson } = require(path.join(ROOT, 'tally-xml'));

let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? '\n         ' + d : '')); } };

const CFG = {
  tally_round_enabled: true, tally_state_code: '33',
  tally_dn_gst_rate: 18, season_short: '26-27',
  trade_name: 'HOUSE', kl_gstin: '33AAAAA0000A1Z5',
};
const HOME_GSTIN = '33BBBBB0000B1Z5';   // same state code ⇒ intra ⇒ CGST+SGST

// 10740.81 + 966.67 + 966.67 = 12674.15 → nearest is 12674 (round DOWN).
const DEALER_DOWN = {
  ano: '20', date: '2026-10-07', name: 'DEALER A', partyGstin: HOME_GSTIN,
  refundtot: 10740.81, cgsttot: 966.67, sgsttot: 966.67, igsttot: 0,
  total: 12674, voucherNum: '215',
};
// 9576.95 + 861.93 + 861.93 = 11300.81 → nearest is 11301 (round UP).
const DEALER_UP = {
  ano: '20', date: '2026-10-07', name: 'DEALER B', partyGstin: HOME_GSTIN,
  refundtot: 9576.95, cgsttot: 861.93, sgsttot: 861.93, igsttot: 0,
  total: 11301, voucherNum: '213',
};
// Exact rupees: nothing to round, and the Round Off line must stay away.
const DEALER_EXACT = {
  ano: '20', date: '2026-10-07', name: 'DEALER C', partyGstin: HOME_GSTIN,
  refundtot: 10000, cgsttot: 900, sgsttot: 900, igsttot: 0,
  total: 11800, voucherNum: '216',
};
// Planter: 1000.40 + 90.04 + 90.04 = 1180.48 → nearest 1180, even though the
// stored (ceiled) total is 1181.
const PLANTER = {
  ano: '20', date: '2026-10-07', name: 'PLANTER D', planter: true,
  refundtot: 1000.40, cgsttot: 90.04, sgsttot: 90.04, igsttot: 0,
  total: 1181, voucherNum: '9',
};

// The party ledger's AMOUNT is the voucher's grand total, carried negative.
function partyTotal(xml, ledgerName) {
  const re = new RegExp(
    '<LEDGERNAME>' + ledgerName + '[^<]*</LEDGERNAME>[\\s\\S]*?<ISPARTYLEDGER>Yes</ISPARTYLEDGER>\\s*<AMOUNT>(-?[0-9.]+)</AMOUNT>');
  const m = re.exec(xml);
  return m ? -Number(m[1]) : null;
}
function roundOffOf(xml, ledgerName) {
  const vch = xml.split('<VOUCHER ').find(v => v.includes('<LEDGERNAME>' + ledgerName)) || '';
  const m = /<LEDGERNAME>[^<]*ROUND[^<]*<\/LEDGERNAME>[\s\S]*?<AMOUNT>(-?[0-9.]+)<\/AMOUNT>/i.exec(vch);
  return m ? Number(m[1]) : 0;
}

console.log('[voucher] dealer and planter notes round to the nearest rupee');
{
  const xml = generDebitNoteXML([DEALER_DOWN, DEALER_UP, DEALER_EXACT, PLANTER], CFG, { companyName: 'X' });

  check('dealer: paise under .50 round DOWN',
    partyTotal(xml, 'DEALER A') === 12674,
    `got ${partyTotal(xml, 'DEALER A')}, want 12674 (components 12674.15)`);
  check('...and the Round Off ledger carries -0.15',
    Math.abs(Math.abs(roundOffOf(xml, 'DEALER A')) - 0.15) < 0.005, String(roundOffOf(xml, 'DEALER A')));

  check('dealer: paise of .50 or more round UP',
    partyTotal(xml, 'DEALER B') === 11301, String(partyTotal(xml, 'DEALER B')));

  check('dealer: exact rupees are left alone',
    partyTotal(xml, 'DEALER C') === 11800, String(partyTotal(xml, 'DEALER C')));
  check('...and raise no Round Off line at all',
    roundOffOf(xml, 'DEALER C') === 0, String(roundOffOf(xml, 'DEALER C')));

  check('planter: rounds to nearest from its components, not the ceiled stored total',
    partyTotal(xml, 'PLANTER D') === 1180, String(partyTotal(xml, 'PLANTER D')));
}

console.log('\n[switch] tally_round_enabled still governs whether it rounds');
{
  const xml = generDebitNoteXML([DEALER_UP], { ...CFG, tally_round_enabled: false }, { companyName: 'X' });
  check('rounding off ⇒ the stored total goes out untouched',
    partyTotal(xml, 'DEALER B') === 11301, String(partyTotal(xml, 'DEALER B')));
}

// The e-invoice and the voucher describe ONE document and must agree.
console.log('\n[e-invoice] the IRP JSON agrees with the voucher');
{
  for (const row of [DEALER_DOWN, DEALER_UP]) {
    const xml = generDebitNoteXML([row], CFG, { companyName: 'X' });
    const [doc] = buildDebitNoteIrpJson([row], CFG, { companyName: 'X' });
    check(`${row.name}: an e-invoice was built`, !!doc);
    if (!doc) continue;
    check(`${row.name}: TotInvVal matches the voucher (${partyTotal(xml, row.name)})`,
      doc.ValDtls.TotInvVal === partyTotal(xml, row.name),
      `IRP ${doc.ValDtls.TotInvVal} vs voucher ${partyTotal(xml, row.name)}`);
    check(`${row.name}: RndOffAmt within ±0.50`,
      Math.abs(doc.ValDtls.RndOffAmt) <= 0.5, String(doc.ValDtls.RndOffAmt));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
