// URD (agriculturist) purchase Tally voucher: the per-lot payable "New Ref"
// must REUSE the whole-rupee payable calculateLot() already rounded and stored
// (lots.balance), not re-derive it at 2 decimals — so the voucher agrees with
// the Lots table and the amount actually paid. The commission back-charge
// absorbs the delta, so the bill allocations still sum EXACTLY to the party
// AMOUNT. Pure-function test: generURDPurchaseXML(rows, cfg) needs no DB.
const path = require('path');
const { generURDPurchaseXML } = require(path.join(__dirname, '..', 'tally-xml.js'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n         ' + detail : '')); }
}

const cfg = {
  tally_purchase_detailed: 'true', tally_round_enabled: 'true',
  season_code: '2026-27', season_short: '26-27', gst_goods: '5',
};

// One lot. Gross goods = 1000; commission 875.30 → exact payable 124.70, which
// calculateLot rounds to the whole rupee 125 and stores in lots.balance.
// The OLD voucher printed 124.70; the fix must print 125.
function row(balance) {
  return {
    date: '2026-08-10', ano: '14', voucherNum: '799', name: 'RAMU PLANTER',
    address: 'ADDR', place: 'PLACE', pin: '',
    amounttot: 1000, qtytot: 10, refundtot: 0, comhandtot: 875.30,
    lots: [{
      lot: '201', bag: 5, qty: 10, rate: 100, amount: 1000, bilamt: 1000,
      refund: 0, com: 875.30, sertax: 0, cgst: 0, sgst: 0, igst: 0,
      balance,   // the stored rounded payable (null → legacy fallback path)
    }],
  };
}

// Pull every BILLALLOCATIONS {NAME, AMOUNT} from the (single) voucher.
function billAllocs(xml) {
  const out = [];
  const re = /<BILLALLOCATIONS\.LIST>\s*<NAME>([\s\S]*?)<\/NAME>[\s\S]*?<AMOUNT>([\s\S]*?)<\/AMOUNT>/g;
  let m; while ((m = re.exec(xml))) out.push({ name: m[1], amount: Number(m[2]) });
  return out;
}
// Party ledger AMOUNT (the first LEDGERENTRIES AMOUNT is the party debit).
function partyAmount(xml) {
  const m = xml.match(/<ISPARTYLEDGER>Yes<\/ISPARTYLEDGER>[\s\S]*?<AMOUNT>([\s\S]*?)<\/AMOUNT>/)
        || xml.match(/<LEDGERENTRIES\.LIST>[\s\S]*?<AMOUNT>([\s\S]*?)<\/AMOUNT>/);
  return m ? Number(m[1]) : null;
}

// ── [1] Reuses the stored whole-rupee balance ──
console.log('[1] Per-lot "New Ref" payable reuses lots.balance (whole rupee)');
const xml = generURDPurchaseXML([row(125)], cfg);
const allocs = billAllocs(xml);
const lotAlloc = allocs.find(a => a.name.includes('/201/'));   // NAME = "14/201/2026-27"
check('a per-lot New Ref for lot 201 is present', !!lotAlloc, JSON.stringify(allocs));
check('its amount is the ROUNDED payable 125 (not the 2-decimal 124.70)',
      lotAlloc && lotAlloc.amount === 125, lotAlloc && `got ${lotAlloc.amount}`);
check('the old 2-decimal 124.70 does NOT appear as a lot payable',
      !allocs.some(a => a.amount === 124.7), JSON.stringify(allocs.map(a => a.amount)));

// ── [2] Voucher still balances: allocations sum to the party AMOUNT ──
console.log('\n[2] Bill allocations still sum to the party AMOUNT');
const pAmt = partyAmount(xml);
const allocSum = Math.round(allocs.reduce((s, a) => s + a.amount, 0) * 100) / 100;
check('party AMOUNT is the rounded gross goods (1000)', pAmt === 1000, `got ${pAmt}`);
check('Σ bill allocations === party AMOUNT (commission back-charge absorbs the delta)',
      allocSum === pAmt, `Σallocs ${allocSum} vs party ${pAmt}`);

// ── [3] Legacy fallback (no stored balance) rounds the SAME way ──
console.log('\n[3] Fallback (balance missing) rounds to the same whole rupee');
const xml2 = generURDPurchaseXML([row(null)], cfg);
const alloc2 = billAllocs(xml2).find(a => a.name.includes('/201/'));
check('fallback still yields the whole-rupee 125 (r2→r0, matching calculateLot)',
      alloc2 && alloc2.amount === 125, alloc2 && `got ${alloc2.amount}`);

// ── [4] Configurable "A" prefix on the per-lot bill reference NAME ──
console.log('\n[4] tally_purchase_bill_ref_prefix leads the per-lot bill ref');
const uNo = (billAllocs(generURDPurchaseXML([row(125)], cfg)).find(x => x.name.includes('/201/')) || {}).name;
check('default (blank) → "14/201/2026-27" (unchanged)', uNo === '14/201/2026-27', `got ${uNo}`);
const uA = (billAllocs(generURDPurchaseXML([row(125)], { ...cfg, tally_purchase_bill_ref_prefix: 'A' })).find(x => x.name.includes('/201/')) || {}).name;
check('prefix "A" → "A14/201/2026-27"', uA === 'A14/201/2026-27', `got ${uA}`);

// ── [5] With the planter's debit note, SE IS the note's figure ──
// Goods 1000.40 → party 1000; payable 125 → derived SE 875. The note is
// 741.82 + 66.76 + 66.76 = 875.34 → 875 … make it 875.60 → 876 so the gap
// (₹1) shows: SE must read 876, the party becomes 125 + 876 = 1001, and the
// Round Off ledger takes 1001 − 1000.40 = 0.60.
console.log('\n[5] SE ref = the planter\'s debit note total; Round Off takes the gap');
function roundOff(xml) {
  const i = xml.indexOf('<LEDGERNAME>Round Off</LEDGERNAME>');
  if (i < 0) return 0;
  return Number(/<AMOUNT>(-?[\d.]+)<\/AMOUNT>/.exec(xml.slice(i))[1]);
}
const dnRow = { ...row(125), amounttot: 1000.40,
  lots: [{ ...row(125).lots[0], amount: 1000.40, bilamt: 1000.40 }],
  debitNotes: [{ amount: 742.00, cgst: 66.80, sgst: 66.80, igst: 0, total: 876 }] };   // 875.60 → 876
const x5 = generURDPurchaseXML([dnRow], cfg);
const a5 = billAllocs(x5);
const se5 = a5.find(a => a.name === '799/26-27');
check('SE ref carries the debit note figure 876 (not the derived 875)', se5 && se5.amount === 876, JSON.stringify(a5));
check('lot payable untouched (125)', (a5.find(a => a.name.includes('/201/')) || {}).amount === 125, JSON.stringify(a5));
const p5 = partyAmount(x5);
check('party AMOUNT = Σ payables + note = 1001', p5 === 1001, `got ${p5}`);
check('Σ allocations === party AMOUNT', Math.round(a5.reduce((s, a) => s + a.amount, 0) * 100) / 100 === p5);
check('Round Off ledger balances the voucher (−0.60 against 1000.40 of goods)',
      Math.abs(p5 + roundOff(x5) - 1000.40) < 0.005, `party ${p5}, round off ${roundOff(x5)}`);

// Two lot-wise notes: each rounds on its own, as its own Tally voucher does.
const two = { ...dnRow, debitNotes: [
  { amount: 400.20, cgst: 36.02, sgst: 36.02, igst: 0, total: 472 },    // 472.24 → 472
  { amount: 341.80, cgst: 30.76, sgst: 30.76, igst: 0, total: 403 } ] }; // 403.32 → 403
const se2 = billAllocs(generURDPurchaseXML([two], cfg)).find(a => a.name === '799/26-27');
check('two lot-wise notes → SE = 472 + 403 = 875 (each note rounded separately)', se2 && se2.amount === 875, JSON.stringify(se2));

// Tally rounding off: the stored note total still goes in, and Round Off
// still posts so the voucher balances.
const xOff = generURDPurchaseXML([dnRow], { ...cfg, tally_round_enabled: 'false' });
const pOff = partyAmount(xOff);
check('rounding off → SE is the stored note total (876) and the voucher still balances',
      (billAllocs(xOff).find(a => a.name === '799/26-27') || {}).amount === 876
      && Math.abs(pOff + roundOff(xOff) - 1000.40) < 0.005, `party ${pOff}, ro ${roundOff(xOff)}`);

// No note → unchanged behaviour.
const xNo = generURDPurchaseXML([{ ...dnRow, debitNotes: null }], cfg);
check('no debit note → derived SE, party stays the rounded goods (1000)',
      partyAmount(xNo) === 1000 && (billAllocs(xNo).find(a => a.name === '799/26-27') || {}).amount === 875);

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
