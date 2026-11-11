import XLSX from 'xlsx';
import mongoose from 'mongoose';
import { GST_STATES } from './workOrderBilling.js';
import { recordAudit } from './audit.js';
import { withLock } from './locks.js';
import { badRequest } from '../utils/errors.js';

/**
 * Supplier master from Excel.
 *
 * Reads the supplier list exactly as the purchase team keeps it — the old system's export
 * (Slabname, Name, GSTNo, Supplier Code, ContactPerson, ContactNumber, EmailID, SupplierType,
 * AddressLine1–3, PanNo, PaymentTerm, AddedBy, Bank Account, IFS Code …) — and the cleaned
 * import master built from it (Supplier code, Supplier name, GSTIN, … Status).
 *
 * Every row is cleaned by the same rules, shown in a preview, and only then saved:
 *   - GSTIN checked with its check digit; an obvious typo (letter for digit, dropped leading 0)
 *     corrected only when the result is valid; "URP" = unregistered. State and GST state code
 *     come from the GSTIN; PAN from the GSTIN when the PAN column is blank or wrong.
 *   - Placeholders (*****, -, ABC, XYZ, 000, 123) are dropped, not imported.
 *   - Bank account kept as text. A 16+-digit number typed as a number in Excel may have lost its
 *     last digit, so it is not imported (enter it on the supplier). Remarks found in the account
 *     column go to Notes. IFSC checked; bank name read from it.
 *   - Payment terms kept as worded; "N Days …" → N days, "100% Advance" → 0 days + 100% advance,
 *     "As Per PO" / "CUSTOMIZED" → no fixed days (the PO's terms apply).
 *
 * Matching: GSTIN first, then supplier code, then name for an unregistered supplier. A supplier
 * already in the ERP is never overwritten — only its blank fields are filled — so the same file
 * uploaded twice changes nothing the second time.
 */

const M = (n) => mongoose.model(n);
const S = (v) => String(v ?? '').trim();
const CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const GST_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/;
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const PLACEHOLDER = /^[*\-._\s]*$|^(xyz|abc|na|n\/a|nil|none|null|test)$/i;

export const MSME_CATEGORIES = [
  'Non-MSME',
  'MSME-Manufacturing (Micro)', 'MSME-Manufacturing (Small)', 'MSME-Manufacturing (Medium)',
  'MSME-Trading (Micro)', 'MSME-Trading (Small)', 'MSME-Trading (Medium)',
  'MSME-Services (Micro)', 'MSME-Services (Small)', 'MSME-Services (Medium)',
];
export const TDS_SECTIONS = ['No deduction', '206AA', '194C (Company and Firms)', '194C (Individual/HUF)', '194J', '194Q', '194H', '194I'];

const BANKS = {
  HDFC: 'HDFC Bank', SBIN: 'State Bank of India', BARB: 'Bank of Baroda', UBIN: 'Union Bank of India', YESB: 'Yes Bank',
  ICIC: 'ICICI Bank', UTIB: 'Axis Bank', PUNB: 'Punjab National Bank', CNRB: 'Canara Bank', IDIB: 'Indian Bank',
  IBKL: 'IDBI Bank', KKBK: 'Kotak Mahindra Bank', INDB: 'IndusInd Bank', CBIN: 'Central Bank of India', BKID: 'Bank of India',
  PSIB: 'Punjab & Sind Bank', IOBA: 'Indian Overseas Bank', UCBA: 'UCO Bank', MAHB: 'Bank of Maharashtra', FDRL: 'Federal Bank',
  IDFB: 'IDFC First Bank', AUBL: 'AU Small Finance Bank', RATN: 'RBL Bank', KARB: 'Karnataka Bank', SIBL: 'South Indian Bank',
  DBSS: 'DBS Bank', HSBC: 'HSBC', SCBL: 'Standard Chartered', CITI: 'Citibank', ESFB: 'Equitas Small Finance Bank',
  JAKA: 'J&K Bank', KVBL: 'Karur Vysya Bank', TMBL: 'Tamilnad Mercantile Bank', CSBK: 'CSB Bank', DCBL: 'DCB Bank',
  HPSC: 'HP State Co-op Bank', KACE: 'Kangra Central Co-op Bank', ORBC: 'Oriental Bank of Commerce', SYNB: 'Syndicate Bank',
  SRCB: 'Saraswat Co-op Bank', COSB: 'Cosmos Co-op Bank',
};

/* ------------------------------------------------------------------ *
 * Field rules (pure)
 * ------------------------------------------------------------------ */

export function gstinValid(g) {
  if (!GST_RE.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = CH.indexOf(g[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return CH[(36 - (sum % 36)) % 36] === g[14];
}

/** { gstin, registered, correctedFrom, error } — a fix only where the format leaves no doubt. */
export function cleanGstin(raw) {
  const g = S(raw).replace(/\s+/g, '').toUpperCase();
  if (!g || ['URP', 'NA', 'N/A', 'UNREGISTERED', 'NIL', '-'].includes(g)) return { gstin: '', registered: false };
  if (gstinValid(g)) return { gstin: g, registered: true };
  const swap = { I: '1', O: '0', L: '1', S: '5', B: '8', Z: '2' };
  const safe = (b) => {
    const t = b.split('');
    let changed = b !== g;
    for (const i of [0, 1, 7, 8, 9, 10]) if (t[i] in swap) { t[i] = swap[t[i]]; changed = true; }
    if (t[12] === 'I' || t[12] === 'O') { t[12] = swap[t[12]]; changed = true; }
    const c = t.join('');
    return changed && gstinValid(c) ? c : null;
  };
  const bases = [g, ...(g.length === 14 && /^\d[A-Z]/.test(g) ? [`0${g}`] : [])];
  const found = new Set(bases.map(safe).filter(Boolean));
  if (found.size === 1) return { gstin: [...found][0], registered: true, correctedFrom: g };
  let hint = '';
  if (g.length === 15 && GST_RE.test(`${g.slice(0, 14)}0`)) {
    const last = [...CH].find((ch) => gstinValid(g.slice(0, 14) + ch));
    if (last) hint = ` (if the first 14 characters are right, the last should be ${last})`;
  }
  return { gstin: g, registered: true, error: `GSTIN ${g} is not a valid GSTIN${hint} — correct it from the supplier's invoice, or leave it blank for an unregistered supplier` };
}

export function cleanPhone(raw) {
  const s = S(raw);
  let d = s.replace(/\D/g, '');
  if (!d || /^0+$/.test(d) || ['123', '1234', '12345'].includes(d)) return { phone: '', dropped: Boolean(s) };
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return { phone: d };
  if (d.length === 10 && /^[6-9]/.test(d)) return { phone: d };
  return { phone: d, warning: `phone "${s}" has ${d.length} digits — a mobile number has 10` };
}

export function cleanIfsc(raw) {
  const s = S(raw).replace(/\s+/g, '').toUpperCase();
  if (!s) return { ifsc: '' };
  if (IFSC_RE.test(s)) return { ifsc: s };
  if (s.length === 11 && s[4] === 'O' && IFSC_RE.test(`${s.slice(0, 4)}0${s.slice(5)}`)) return { ifsc: `${s.slice(0, 4)}0${s.slice(5)}`, correctedFrom: s };
  if (/^[A-Z]{4}\d{6}$/.test(s)) return { ifsc: `${s.slice(0, 4)}0${s.slice(4)}`, correctedFrom: s };
  return { ifsc: '', error: `IFSC "${s}" is not valid (4 letters, 0, then 6 letters or digits)` };
}

/** Payment terms as worded → { paymentTerms, paymentTermDays, advancePercent }. */
export function readTerms(raw, daysRaw, advanceRaw) {
  const t = S(raw);
  const out = { paymentTerms: t || undefined };
  const days = S(daysRaw) !== '' && Number.isFinite(Number(daysRaw)) ? Math.round(Number(daysRaw)) : null;
  const adv = S(advanceRaw) !== '' && Number.isFinite(Number(advanceRaw)) ? Number(advanceRaw) : null;
  const m = t.match(/(\d+)\s*days?/i);
  if (days != null) out.paymentTermDays = days;
  else if (m) out.paymentTermDays = Number(m[1]);
  else if (/100\s*%\s*advance/i.test(t)) out.paymentTermDays = 0;
  else if (t) out.paymentTermDays = null; // "As Per PO", "CUSTOMIZED": the PO's terms apply
  /* 0% is "no advance": not recorded, so a file with 0 against credit terms does not count as new data. */
  if (adv != null) { if (adv > 0) out.advancePercent = Math.min(100, adv); }
  else if (/100\s*%\s*advance/i.test(t)) out.advancePercent = 100;
  else if (/(\d{1,3})\s*%\s*advance/i.test(t)) out.advancePercent = Number(t.match(/(\d{1,3})\s*%\s*advance/i)[1]);
  return out;
}

const STATE_BY_NAME = new Map(Object.entries(GST_STATES).map(([c, n]) => [n.toLowerCase(), c]));
const STATE_ALIAS = { 'delhi ncr': '07', 'new delhi': '07', 'chandigarh ut': '04', pb: '03', hp: '02', 'h.p': '02', 'h.p.': '02' };
export function stateCodeOf(name) {
  const k = S(name).toLowerCase().replace(/[,.]$/, '');
  if (!k || k === 'select') return '';
  return STATE_ALIAS[k] || STATE_BY_NAME.get(k) || '';
}
const STATE_WORDS = new Set([...STATE_BY_NAME.keys(), ...Object.keys(STATE_ALIAS), 'haryana', 'punjab']);
const titleCase = (s) => S(s).toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase());
const accountDigits = (v) => (typeof v === 'number' ? v.toLocaleString('fullwide', { useGrouping: false, maximumFractionDigits: 0 }) : S(v));

/* Column headers, compared without spaces / punctuation / case. */
const HEADERS = {
  status: ['status'],
  code: ['suppliercode', 'vendorcode', 'code', 'partycode'],
  name: ['name', 'suppliername', 'vendorname', 'partyname'],
  gstin: ['gstno', 'gstin', 'gstnumber', 'gst'],
  stateCode: ['gststatecode', 'statecode'],
  state: ['state', 'addressline3'],
  pan: ['panno', 'pan', 'pannumber'],
  contactPerson: ['contactperson', 'contactname', 'contact'],
  phone: ['contactnumber', 'phone', 'mobile', 'phoneno', 'mobileno'],
  alternatePhone: ['alternatenumber', 'alternatephone', 'altphone'],
  email: ['emailid', 'email', 'emailaddress'],
  line1: ['addressline1', 'address', 'address1'],
  line2: ['addressline2', 'address2'],
  city: ['city', 'town'],
  pincode: ['pincode', 'pin', 'postalcode'],
  msmeCategory: ['suppliertype', 'msmecategory', 'msme', 'msmetype'],
  udyamNumber: ['udyamnumber', 'udyam', 'udyamno', 'msmenumber'],
  tdsSection: ['slabname', 'tdssection', 'tds', 'tdsslab'],
  paymentTerms: ['paymentterm', 'paymentterms'],
  paymentTermDays: ['paymentdays', 'paymenttermdays', 'creditdays'],
  advancePercent: ['advance', 'advancepercent', 'advancepct'],
  bankAccountNumber: ['bankaccount', 'accountnumber', 'bankaccountno', 'accountno', 'bankaccountnumber'],
  bankIfsc: ['ifscode', 'ifccode', 'ifsc', 'ifsccode'],
  bankName: ['bank', 'bankname'],
  deliveryLeadTime: ['tatdeliverytime', 'deliverytimetat', 'deliverytime', 'leadtime'],
  buyerName: ['addedby', 'buyeraddedby', 'buyer'],
  notes: ['notes', 'remarks'],
};
const IGNORED = new Set(['whattocheck', 'missingaddlater', 'sourcesheet', 'sourcerow', 'gstregistration']);
const key = (h) => S(h).toLowerCase().replace(/[^a-z0-9]/g, '');
const FIELD_OF = new Map(Object.entries(HEADERS).flatMap(([f, hs]) => hs.map((h) => [h, f])));

/** Finds the supplier sheet and its header row. */
export function readWorkbook(buffer, { sheet } = {}) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  } catch {
    throw badRequest('That file could not be read as a spreadsheet. Save it as .xlsx and try again.');
  }
  const names = sheet ? [sheet] : [...wb.SheetNames].sort((a, b) => (/^suppliers?$/i.test(b) ? 1 : 0) - (/^suppliers?$/i.test(a) ? 1 : 0));
  for (const name of names) {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref']) continue;
    const grid = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true, blankrows: true });
    for (let r = 0; r < Math.min(grid.length, 12); r += 1) {
      const fields = {};
      grid[r].forEach((h, j) => {
        const f = FIELD_OF.get(key(h));
        if (f && fields[f] === undefined) fields[f] = j;
      });
      if (fields.name !== undefined && (fields.gstin !== undefined || fields.code !== undefined) && Object.keys(fields).length >= 3) {
        const unknown = grid[r].map((h, j) => ({ h: S(h), j })).filter(({ h, j }) => h && !Object.values(fields).includes(j) && !IGNORED.has(key(h))).map(({ h }) => h);
        const rows = [];
        for (let i = r + 1; i < grid.length; i += 1) {
          const cells = grid[i];
          if (!cells.some((c) => S(c) !== '')) continue;
          const raw = Object.fromEntries(Object.entries(fields).map(([f, j]) => [f, cells[j]]));
          rows.push({ row: i + 1, raw });
        }
        return {
          sheet: name, headerRow: r + 1, rows, unknownColumns: unknown,
          columns: Object.fromEntries(Object.entries(fields).map(([f, j]) => [f, S(grid[r][j])])),
          cleanedMaster: fields.city !== undefined && fields.status !== undefined,
        };
      }
    }
  }
  throw badRequest('No supplier list found: the sheet needs a header row with Name and GSTIN (or Supplier code) — for example the old system\'s export (Name, GSTNo, ContactPerson …) or the import template.');
}

/** One sheet row → supplier fields, with every correction and problem said. Pure. */
export function cleanRow(raw, { cleanedMaster = false } = {}) {
  const data = {};
  const problems = []; // { level: 'error' | 'warning' | 'info', field, message }
  const corrections = []; // { field, from, to, why }
  const warn = (field, message) => problems.push({ level: 'warning', field, message });
  const info = (field, message) => problems.push({ level: 'info', field, message });
  const notes = [];

  if (/^skip$/i.test(S(raw.status))) return { data, problems: [{ level: 'skip', field: 'status', message: 'Marked Skip in the file' }], corrections, skip: true };

  let name = S(raw.name).replace(/\s+/g, ' ');
  const year = name.match(/\s*-?\s*\(\s*20\d\d\s*-\s*\d{2,4}\s*\)\s*$/);
  if (year) { corrections.push({ field: 'name', from: name, to: name.slice(0, year.index).trim(), why: 'financial year removed from the name' }); name = name.slice(0, year.index).trim(); }
  if (!name) problems.push({ level: 'error', field: 'name', message: 'No supplier name' });
  data.name = name;

  const code = S(raw.code).toUpperCase().replace(/\s+/g, '');
  if (code) data.code = code;

  const g = cleanGstin(raw.gstin);
  if (g.error) problems.push({ level: 'error', field: 'gstin', message: g.error });
  if (g.correctedFrom) corrections.push({ field: 'gstin', from: g.correctedFrom, to: g.gstin, why: 'typo corrected — the result passes the GSTIN check digit; verify it' });
  if (!g.registered) info('gstin', 'Unregistered supplier (no GSTIN)');
  if (g.gstin && !g.error) data.gstin = g.gstin;
  const gstState = data.gstin ? data.gstin.slice(0, 2) : '';
  const sheetState = stateCodeOf(raw.state) || (S(raw.stateCode).padStart(2, '0') in GST_STATES ? S(raw.stateCode).padStart(2, '0') : '');
  data.stateCode = gstState || sheetState || undefined;
  data.state = data.stateCode ? GST_STATES[data.stateCode] : (S(raw.state) && S(raw.state).toLowerCase() !== 'select' ? titleCase(raw.state) : undefined);
  if (gstState && sheetState && gstState !== sheetState) warn('state', `address state ${GST_STATES[sheetState]} differs from the GSTIN's state ${GST_STATES[gstState]} — the GSTIN's is used for GST`);

  const panRaw = S(raw.pan).replace(/\s+/g, '').toUpperCase();
  const panGst = data.gstin ? data.gstin.slice(2, 12) : '';
  if (PAN_RE.test(panRaw)) {
    data.pan = panGst && panGst !== panRaw ? panGst : panRaw;
    if (panGst && panGst !== panRaw) warn('pan', `PAN ${panRaw} does not match the GSTIN — the GSTIN's PAN ${panGst} is used`);
  } else if (panGst) {
    data.pan = panGst;
    if (panRaw) corrections.push({ field: 'pan', from: panRaw, to: panGst, why: 'not a PAN — read from the GSTIN' });
  } else if (panRaw) warn('pan', `PAN "${panRaw}" is not a valid PAN — not imported`);

  const cp = S(raw.contactPerson);
  if (cp && !PLACEHOLDER.test(cp)) data.contactPerson = cp.replace(/\s+/g, ' ');
  const ph = cleanPhone(raw.phone);
  if (ph.phone) data.phone = ph.phone;
  if (ph.warning) warn('phone', ph.warning);
  const alt = cleanPhone(raw.alternatePhone);
  if (alt.phone && alt.phone !== data.phone) data.alternatePhone = alt.phone;
  const em = S(raw.email);
  if (em && !PLACEHOLDER.test(em)) {
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) data.email = em.toLowerCase();
    else warn('email', `"${em}" is not an e-mail address — not imported`);
  }

  const a1 = S(raw.line1).replace(/\s+/g, ' ');
  const a2raw = S(raw.line2).replace(/\s+/g, ' ').replace(/^,|,$/g, '').trim();
  let city = S(raw.city);
  let a2 = '';
  if (cleanedMaster || city) a2 = a2raw;
  else if (a2raw) {
    const low = a2raw.toLowerCase().replace(/[()]/g, ' ').trim();
    if (STATE_WORDS.has(low)) { /* the state, not a place */ } else if (!/\d/.test(a2raw) && a2raw.split(' ').length <= 3 && !a2raw.includes(',')) city = a2raw;
    else a2 = a2raw;
  }
  const address = [a1, a2].filter(Boolean).join(', ');
  if (address) data.billingAddress = address;
  if (city) data.city = titleCase(city);
  const pin = S(raw.pincode).replace(/\s+/g, '') || ((`${a1} ${a2raw}`).match(/(?<!\d)([1-9]\d{5})(?!\d)/) || [])[1] || '';
  if (pin) data.pincode = pin;
  data.country = 'IN';

  const msme = S(raw.msmeCategory);
  if (msme) data.msmeCategory = MSME_CATEGORIES.find((m) => m.toLowerCase() === msme.toLowerCase()) || msme;
  const udyam = S(raw.udyamNumber).toUpperCase();
  if (udyam) data.udyamNumber = udyam;
  const tds = S(raw.tdsSection);
  if (tds) data.tdsSection = TDS_SECTIONS.find((t) => t.toLowerCase() === tds.toLowerCase()) || tds;

  Object.assign(data, Object.fromEntries(Object.entries(readTerms(raw.paymentTerms, raw.paymentTermDays, raw.advancePercent)).filter(([, v]) => v !== undefined)));

  /* Bank: text only; a number Excel may have rounded is not trusted. */
  const accRaw = raw.bankAccountNumber;
  if (accRaw !== undefined && S(accRaw) !== '') {
    if (typeof accRaw === 'number') {
      const digits = accountDigits(accRaw);
      if (digits.length >= 16) warn('bankAccountNumber', `account no. ${digits} has 16+ digits and was typed as a number in Excel, which keeps only 15 — the last digit may be wrong, so it is not imported; enter it on the supplier from a cancelled cheque`);
      else data.bankAccountNumber = digits;
    } else {
      const s = S(accRaw).replace(/^'+|'+$/g, '');
      const nums = s.match(/\d{6,20}/g) || [];
      if (nums.length && /^[\d\s'\n,/;]+$/.test(s)) {
        data.bankAccountNumber = nums[0];
        if (nums.length > 1) { notes.push(`Second account ${nums.slice(1).join(', ')}`); warn('bankAccountNumber', 'two account numbers — the first is used, the other kept in Notes'); }
      } else {
        notes.push(s);
        corrections.push({ field: 'bankAccountNumber', from: s, to: '', why: 'a remark, not an account number — moved to Notes' });
      }
    }
  }
  const ifsc = cleanIfsc(raw.bankIfsc);
  if (ifsc.correctedFrom) corrections.push({ field: 'bankIfsc', from: ifsc.correctedFrom, to: ifsc.ifsc, why: 'typo corrected (an IFSC has 0 as its 5th character) — verify it' });
  if (ifsc.error) {
    warn('bankIfsc', `${ifsc.error} — bank details not imported`);
    delete data.bankAccountNumber;
  } else if (ifsc.ifsc) data.bankIfsc = ifsc.ifsc;
  if (data.bankAccountNumber && !data.bankIfsc) warn('bankIfsc', 'account number without an IFSC');
  const bank = S(raw.bankName) || (data.bankIfsc ? BANKS[data.bankIfsc.slice(0, 4)] : '');
  if (bank && (data.bankAccountNumber || data.bankIfsc)) data.bankName = bank;

  const tat = S(raw.deliveryLeadTime);
  if (tat) data.deliveryLeadTime = tat;
  const buyer = S(raw.buyerName);
  if (buyer) data.buyerName = titleCase(buyer);
  const n = S(raw.notes);
  if (n) notes.unshift(n);
  if (notes.length) data.notes = notes.join('; ').slice(0, 1000);

  return { data, problems, corrections };
}

/* ------------------------------------------------------------------ *
 * Preview and commit
 * ------------------------------------------------------------------ */

const normName = (s) => S(s).toLowerCase().replace(/\b(m\/s|pvt|private|ltd|limited|llp|co|company)\b/g, '').replace(/[^a-z0-9]/g, '');
const FILLABLE = ['name', 'gstin', 'stateCode', 'state', 'pan', 'contactPerson', 'phone', 'alternatePhone', 'email', 'billingAddress', 'city', 'pincode',
  'msmeCategory', 'udyamNumber', 'tdsSection', 'paymentTerms', 'advancePercent', 'deliveryLeadTime', 'buyerName', 'notes'];
const BANK = ['bankAccountNumber', 'bankIfsc', 'bankName'];
const blank = (v) => v === undefined || v === null || S(v) === '';

/** The next free codes in the series the file (else the ERP) uses: V001345, V001346 … */
export function codeSeries(fileCodes, dbCodes) {
  const parse = (c) => { const m = S(c).match(/^([A-Z]+-?)(\d+)$/); return m ? { p: m[1], n: Number(m[2]), w: m[2].length } : null; };
  const tally = (list) => list.map(parse).filter(Boolean).reduce((a, x) => ({ ...a, [x.p]: (a[x.p] || 0) + 1 }), {});
  const pick = (t) => Object.entries(t).sort((a, b) => b[1] - a[1])[0]?.[0];
  const prefix = pick(tally(fileCodes)) || pick(tally(dbCodes)) || 'SUP-';
  const same = [...fileCodes, ...dbCodes].map(parse).filter((x) => x && x.p === prefix);
  const width = Math.max(prefix === 'SUP-' ? 3 : 6, ...same.map((x) => x.w));
  let next = Math.max(0, ...same.map((x) => x.n)) + 1;
  const taken = new Set([...fileCodes, ...dbCodes].map((c) => S(c).toUpperCase()));
  return () => {
    let c;
    do { c = `${prefix}${String(next).padStart(width, '0')}`; next += 1; } while (taken.has(c));
    taken.add(c);
    return c;
  };
}

/** What importing the file would do, row by row. Nothing is written. */
export async function previewSuppliers({ buffer, sheet } = {}) {
  const book = readWorkbook(buffer, { sheet });
  const existing = await M('Supplier').find({}).select(`code name ${[...FILLABLE, ...BANK, 'paymentTermDays', 'isActive'].join(' ')}`).lean();
  const byGst = new Map(existing.filter((s) => s.gstin).map((s) => [S(s.gstin).toUpperCase(), s]));
  const byCode = new Map(existing.map((s) => [S(s.code).toUpperCase(), s]));
  const byName = new Map(existing.filter((s) => !s.gstin).map((s) => [normName(s.name), s]));

  const cleaned = book.rows.map((r) => ({ row: r.row, ...cleanRow(r.raw, { cleanedMaster: book.cleanedMaster }) }));
  const nextCode = codeSeries(cleaned.map((c) => c.data.code).filter(Boolean), existing.map((s) => s.code));

  const seenGst = new Map();
  const seenCode = new Map();
  const nameRows = new Map();
  for (const c of cleaned) {
    if (c.skip || !c.data.name) continue;
    const k = normName(c.data.name);
    nameRows.set(k, [...(nameRows.get(k) || []), c]);
  }
  const rows = [];
  for (const c of cleaned) {
    const out = { row: c.row, data: c.data, problems: [...c.problems], corrections: c.corrections, action: 'NEW', fill: [] };
    const error = (message, field = null) => out.problems.push({ level: 'error', field, message });
    if (c.skip) { out.action = 'SKIP'; rows.push(out); continue; }
    const d = c.data;
    /* in-file duplicates */
    if (d.gstin) {
      if (seenGst.has(d.gstin)) error(`same GSTIN as row ${seenGst.get(d.gstin)} — import one of them`, 'gstin');
      else seenGst.set(d.gstin, c.row);
    } else if (d.name) {
      const twin = (nameRows.get(normName(d.name)) || []).find((x) => x !== c && x.data.gstin);
      if (twin) error(`same supplier as row ${twin.row} (GSTIN ${twin.data.gstin}) — that row is imported, this unregistered one is not`, 'gstin');
    }
    /* match to the ERP */
    let match = (d.gstin && byGst.get(d.gstin)) || null;
    let how = match ? 'GSTIN' : null;
    if (!match && d.code && byCode.get(d.code)) {
      const s = byCode.get(d.code);
      if (s.gstin && d.gstin && S(s.gstin).toUpperCase() !== d.gstin) error(`code ${d.code} is already ${s.name} (GSTIN ${s.gstin}) in the ERP — give this supplier its own code`, 'code');
      else { match = s; how = 'code'; }
    }
    if (!match && !d.gstin && d.name && byName.get(normName(d.name))) { match = byName.get(normName(d.name)); how = 'name'; }
    if (match) {
      out.match = { _id: match._id, code: match.code, name: match.name, by: how };
      if (d.code && d.code !== S(match.code).toUpperCase()) out.problems.push({ level: 'info', field: 'code', message: `already in the ERP as ${match.code} — that code is kept` });
      const fill = FILLABLE.filter((f) => !blank(d[f]) && blank(match[f]));
      if (blank(match.bankAccountNumber) && blank(match.bankIfsc) && (!blank(d.bankAccountNumber) || !blank(d.bankIfsc))) fill.push(...BANK.filter((f) => !blank(d[f])));
      if (match.paymentTermDays == null && d.paymentTermDays != null) fill.push('paymentTermDays');
      out.fill = fill;
      out.action = fill.length ? 'UPDATE' : 'UNCHANGED';
    } else {
      /* A row that will not be imported takes no number, so the series has no gaps. */
      if (!d.code && !out.problems.some((p) => p.level === 'error')) { d.code = nextCode(); out.problems.push({ level: 'info', field: 'code', message: `new code ${d.code} (the file had none)` }); }
      if (seenCode.has(d.code)) error(`code ${d.code} is also on row ${seenCode.get(d.code)}`, 'code');
      else seenCode.set(d.code, c.row);
    }
    if (out.problems.some((p) => p.level === 'error')) out.action = 'ERROR';
    rows.push(out);
  }
  const count = (a) => rows.filter((r) => r.action === a).length;
  return {
    sheet: book.sheet, headerRow: book.headerRow, columns: book.columns, unknownColumns: book.unknownColumns,
    format: book.cleanedMaster ? 'Supplier import master' : 'Supplier list',
    counts: { rows: rows.length, new: count('NEW'), update: count('UPDATE'), unchanged: count('UNCHANGED'), skip: count('SKIP'), error: count('ERROR'), warnings: rows.filter((r) => r.problems.some((p) => p.level === 'warning')).length },
    rows,
  };
}

/** Imports what the preview showed: new suppliers created, blank fields of existing ones filled. */
export async function commitSuppliers({ buffer, sheet, actor, sourceFilename = 'suppliers.xlsx' } = {}) {
  return withLock('import:suppliers', async () => {
    const plan = await previewSuppliers({ buffer, sheet });
    const Supplier = M('Supplier');
    const created = [];
    const updated = [];
    const failed = [];
    for (const r of plan.rows) {
      try {
        if (r.action === 'NEW') {
          const doc = await Supplier.create({ ...r.data, isActive: true, createdBy: actor?._id });
          created.push({ row: r.row, _id: doc._id, code: doc.code, name: doc.name });
          await recordAudit({ action: 'CREATE', module: 'purchase', entityType: 'Supplier', entityId: doc._id, entityNumber: doc.code, actor, after: doc.toObject(), message: `Imported from ${sourceFilename} (row ${r.row})` }).catch(() => {});
        } else if (r.action === 'UPDATE') {
          const set = Object.fromEntries(r.fill.map((f) => [f, r.data[f]]));
          /* Filled only where still blank, so a change made while the preview was open is not overwritten. */
          const guard = Object.fromEntries(r.fill.map((f) => [f, { $in: [null, ''] }]));
          const res = await Supplier.updateOne({ _id: r.match._id, ...Object.fromEntries(Object.entries(guard).filter(([f]) => f !== 'paymentTermDays')) }, { $set: { ...set, updatedBy: actor?._id } });
          if (res.modifiedCount) {
            updated.push({ row: r.row, _id: r.match._id, code: r.match.code, name: r.match.name, fields: r.fill });
            await recordAudit({ action: 'UPDATE', module: 'purchase', entityType: 'Supplier', entityId: r.match._id, entityNumber: r.match.code, actor, changes: set, message: `Blank fields filled from ${sourceFilename} (row ${r.row}): ${r.fill.join(', ')}` }).catch(() => {});
          }
        }
      } catch (e) {
        failed.push({ row: r.row, name: r.data.name, message: e.code === 11000 ? `code ${r.data.code} is already used` : e.message });
      }
    }
    await recordAudit({
      action: 'IMPORT', module: 'purchase', entityType: 'Supplier', entityNumber: sourceFilename, actor,
      message: `Supplier import ${sourceFilename}: ${created.length} created, ${updated.length} updated, ${plan.counts.unchanged} unchanged, ${plan.counts.skip} skipped, ${plan.counts.error + failed.length} not imported`,
    }).catch(() => {});
    return { counts: { ...plan.counts, created: created.length, updated: updated.length, failed: failed.length }, created, updated, failed, notImported: plan.rows.filter((r) => r.action === 'ERROR').map((r) => ({ row: r.row, name: r.data.name, problems: r.problems.filter((p) => p.level === 'error').map((p) => p.message) })) };
  }, { busyMessage: 'Another supplier import is running — try again in a moment.' });
}

/* ------------------------------------------------------------------ *
 * Template and the form's own save
 * ------------------------------------------------------------------ */

export const TEMPLATE_COLUMNS = [
  ['Supplier code', 'V001400', 'Blank = next code in the series'],
  ['Supplier name', 'Shivalik Switchgear Pvt Ltd', 'Required'],
  ['GSTIN', '02AABCS1234K1Z5', 'Blank or URP for an unregistered supplier; state and PAN are read from it'],
  ['PAN', '', 'Read from the GSTIN when blank'],
  ['Contact person', 'Rakesh Kumar', ''],
  ['Phone', '9816012345', '10 digits'],
  ['Alternate phone', '', ''],
  ['Email', 'accounts@shivalikswitchgear.in', ''],
  ['Address line 1', 'Plot 12, EPIP Phase II', ''],
  ['Address line 2', 'Jharmajri', ''],
  ['City', 'Baddi', ''],
  ['State', 'Himachal Pradesh', 'Only needed without a GSTIN'],
  ['PIN code', '173205', ''],
  ['MSME category', 'MSME-Manufacturing (Small)', MSME_CATEGORIES.join(' / ')],
  ['Udyam number', '', 'UDYAM-XX-00-0000000'],
  ['TDS section', 'No deduction', TDS_SECTIONS.join(' / ')],
  ['Payment terms', '45 Days from the Date of Invoice', 'As agreed: "N Days from the Date of Invoice", "100% Advance", "As Per PO"'],
  ['Payment days', '', 'Blank = read from the terms'],
  ['Advance %', '', ''],
  ['Bank account no.', '50200012345678', 'Type it as text (start with \') so Excel keeps every digit'],
  ['IFSC', 'HDFC0001234', ''],
  ['Bank', '', 'Read from the IFSC when blank'],
  ['Delivery time (TAT)', '7 days', ''],
  ['Buyer (added by)', 'Brij Bihari', ''],
  ['Notes', '', ''],
];

/** A blank import file: the columns, one example row, and what each column takes. */
export function templateWorkbook() {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([TEMPLATE_COLUMNS.map((c) => c[0]), TEMPLATE_COLUMNS.map((c) => c[1])]);
  ws['!cols'] = TEMPLATE_COLUMNS.map((c) => ({ wch: Math.max(14, c[0].length + 2, Math.min(34, S(c[1]).length + 2)) }));
  for (const col of ['A', 'C', 'D', 'F', 'G', 'M', 'T', 'U']) { const cell = ws[`${col}2`]; if (cell) { cell.t = 's'; cell.z = '@'; } }
  XLSX.utils.book_append_sheet(wb, ws, 'Suppliers');
  const help = XLSX.utils.aoa_to_sheet([
    ['Column', 'What it takes'],
    ...TEMPLATE_COLUMNS.map((c) => [c[0], c[2] || '']),
    [],
    ['The old system\'s export (Slabname, Name, GSTNo, Supplier Code, ContactPerson, ContactNumber, EmailID, SupplierType, AddressLine1–3, PanNo, PaymentTerm, AddedBy, Bank Account, IFS Code) can be uploaded as it is.'],
    ['Delete the example row before uploading. Suppliers already in the ERP are matched on GSTIN and only their blank fields are filled.'],
  ]);
  help['!cols'] = [{ wch: 22 }, { wch: 110 }];
  XLSX.utils.book_append_sheet(wb, help, 'How to fill');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * The supplier form's save (crudRouter hooks): GSTIN checked when it is changed, state code and
 * PAN read from it, IFSC checked, the bank's name read from the IFSC.
 */
export function normaliseSupplier(body, existing = null) {
  if (Object.hasOwn(body, 'gstin')) {
    const g = S(body.gstin).replace(/\s+/g, '').toUpperCase();
    const changed = !existing || g !== S(existing.gstin).toUpperCase();
    if (g && changed && !gstinValid(g)) throw badRequest(`GSTIN ${g} is not valid (15 characters with a check digit) — check it against the supplier's invoice.`);
    body.gstin = g || undefined;
    if (g && gstinValid(g)) {
      body.stateCode = g.slice(0, 2);
      if (!S(body.state) || changed) body.state = GST_STATES[body.stateCode];
      if (!S(body.pan ?? existing?.pan)) body.pan = g.slice(2, 12);
    }
  }
  if (Object.hasOwn(body, 'pan') && S(body.pan)) {
    body.pan = S(body.pan).toUpperCase();
    if (!PAN_RE.test(body.pan)) throw badRequest(`PAN ${body.pan} is not valid (5 letters, 4 digits, 1 letter).`);
  }
  if (Object.hasOwn(body, 'bankIfsc') && S(body.bankIfsc)) {
    body.bankIfsc = S(body.bankIfsc).replace(/\s+/g, '').toUpperCase();
    if (!IFSC_RE.test(body.bankIfsc)) throw badRequest(`IFSC ${body.bankIfsc} is not valid (4 letters, 0, then 6 letters or digits).`);
    if (!S(body.bankName ?? existing?.bankName)) body.bankName = BANKS[body.bankIfsc.slice(0, 4)] || undefined;
  }
  if (Object.hasOwn(body, 'bankAccountNumber')) body.bankAccountNumber = S(body.bankAccountNumber).replace(/\s+/g, '') || undefined;
  if (Object.hasOwn(body, 'paymentTermDays') && S(body.paymentTermDays) === '') body.paymentTermDays = null;
  if (Object.hasOwn(body, 'advancePercent') && S(body.advancePercent) === '') body.advancePercent = undefined;
  return body;
}

export default { previewSuppliers, commitSuppliers, templateWorkbook, normaliseSupplier, cleanRow, cleanGstin, readWorkbook };
