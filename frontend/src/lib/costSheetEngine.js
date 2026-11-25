/**
 * Panel cost sheet — the costing desk's estimate for one panel (round 67).
 *
 * The same arithmetic as the costing department's workbook (MAIN LT PANEL / ATS PANEL / Summary):
 *
 *   Enclosure   sheet steel per vertical section from the panel's height and depth, the section's
 *               width, modules and gland depth and five sheet thicknesses, × steel density,
 *               rounded UP to whole kg per section; the base frame the same way. Amount = kg × ₹/kg.
 *   Busbars     phases × runs × width × thickness × length × density = kg; the price per set is
 *               ROUNDED UP to the rupee (density × ₹/kg × volume), × sets. The length is the widths
 *               of the sections the bar runs through + a multiple of the panel height + extra mm.
 *   Items       groups (an incomer, "18 × 100 A feeders", accessories …) of lines: list price ×
 *               quantity × (1 − discount). A line's quantity is per group unit × the group's count
 *               (× the number of vertical sections when it is "per section").
 *   Summary     raw material + labour (days × ₹/day) [+ other heads] = cost; price = cost × (1 +
 *               margin), rounded UP to the step (₹100 in the workbook); gain = price − cost.
 *
 * What the workbook got wrong cannot happen here: a line's quantity is its own (never the next
 * row's), a quantity without a price is reported, not dropped, and "gain %" is computed, not typed.
 *
 * PURE and dependency-free: the costing screen imports a byte-identical copy
 * (frontend/src/lib/costSheetEngine.js) for live totals; the server recomputes on save and is the
 * figure of record. test/costing/costSheet.test.js keeps the two copies identical.
 */

export const LIMITS = Object.freeze({ sections: 60, busbars: 40, groups: 80, linesPerGroup: 300, lines: 2000 });

export const DEFAULT_RATES = Object.freeze({ steelPerKg: 160, baseFramePerKg: 160, aluminiumPerKg: 500, copperPerKg: 1500 });
/** g/cm³. The workbook uses 2.8 for aluminium (pure EC-grade aluminium is 2.70) — kept, editable. */
export const DEFAULT_CONSTANTS = Object.freeze({ steelDensity: 7.86, aluminiumDensity: 2.8, copperDensity: 8.9 });
export const DEFAULT_THICKNESS = Object.freeze({ shell: 2, partition: 2, door: 2, shelf: 1.6, gland: 3 });
export const ROUND_STEPS = Object.freeze([0, 1, 10, 100, 1000]);

const toNum = (v, d = 0) => {
  if (v === '' || v == null) return d;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : d;
};
const clampNum = (v, lo, hi, d = 0) => Math.min(hi, Math.max(lo, toNum(v, d)));
const str = (v, max = 200) => (v == null ? '' : String(v).replace(/[\u0000-\u001f‪-‮]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** Like str(), but keeps line breaks: a bill-of-material description runs to several lines
    ("VCB 800 A …\n1 Nos 24 V DC closing coil"). Each line is trimmed; at most one blank line in a row. */
const mstr = (v, max = 600) => (v == null ? '' : String(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u202a-\u202e]/g, ' ')
  .split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max));
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
/** ROUNDUP(x, 0) without float noise: 4.000000000001 is 4, not 5. */
const ceil0 = (x) => Math.ceil(Math.round(x * 1e6) / 1e6);
const keyOf = (v, prefix, i) => {
  const k = str(v, 24).replace(/[^A-Za-z0-9_-]/g, '');
  return k || `${prefix}${i + 1}`;
};

/** Side-sheet factor and section partition by position, as the workbook's columns default them. */
export const sectionDefaults = (index) => (index === 0 ? { sideFactor: 2, sectionPartition: false } : index === 1 ? { sideFactor: 1, sectionPartition: true } : { sideFactor: 0.35, sectionPartition: true });

export function blankSheet(title = '') {
  return normalizeSheet({
    title,
    enclosure: { include: true, description: 'Modular panel enclosure', make: '', height: 2100, depth: 800, sections: [{ width: 600, modules: 3, glandDepth: 300 }] },
    busbars: { include: true, lines: [] },
    groups: [{ code: 'A', title: 'Incomer', count: 1, lines: [] }],
    labour: { days: 0, ratePerDay: 5000 },
  });
}

/**
 * Normalises a sheet as typed or imported: numbers parsed, strings trimmed, defaults filled, keys
 * given, limits enforced. Throws Error (with .code SHEET_INVALID) on a structural problem.
 */
export function normalizeSheet(input = {}) {
  const fail = (m) => { const e = new Error(m); e.code = 'SHEET_INVALID'; e.status = 400; e.expose = true; throw e; };
  const s = input && typeof input === 'object' ? input : {};
  const rates = { ...DEFAULT_RATES };
  for (const k of Object.keys(DEFAULT_RATES)) rates[k] = clampNum(s.rates?.[k], 0, 1e7, DEFAULT_RATES[k]);
  const constants = { ...DEFAULT_CONSTANTS };
  for (const k of Object.keys(DEFAULT_CONSTANTS)) {
    constants[k] = clampNum(s.constants?.[k], 0, 30, DEFAULT_CONSTANTS[k]);
    if (!(constants[k] > 0)) constants[k] = DEFAULT_CONSTANTS[k];
  }

  const e = s.enclosure || {};
  const rawSections = Array.isArray(e.sections) ? e.sections : [];
  if (rawSections.length > LIMITS.sections) fail(`An enclosure takes at most ${LIMITS.sections} vertical sections.`);
  const seen = new Set();
  const uniq = (k) => { let x = k; let n = 2; while (seen.has(x)) x = `${k}_${n++}`; seen.add(x); return x; };
  const sections = rawSections.map((x, i) => {
    const d = sectionDefaults(i);
    return {
      key: uniq(keyOf(x?.key, 'S', i)),
      label: str(x?.label, 40),
      width: clampNum(x?.width, 0, 20000),
      modules: clampNum(x?.modules, 0, 100, 1),
      glandDepth: clampNum(x?.glandDepth, 0, 5000),
      sideFactor: clampNum(x?.sideFactor, 0, 10, d.sideFactor),
      sectionPartition: x?.sectionPartition == null ? d.sectionPartition : Boolean(x.sectionPartition),
    };
  });
  const thickness = { ...DEFAULT_THICKNESS };
  for (const k of Object.keys(DEFAULT_THICKNESS)) thickness[k] = clampNum(e.thickness?.[k], 0, 50, DEFAULT_THICKNESS[k]);
  const enclosure = {
    include: e.include !== false,
    description: mstr(e.description, 1200),
    make: str(e.make, 60),
    height: clampNum(e.height, 0, 10000),
    depth: clampNum(e.depth, 0, 10000),
    /** B — developed width of the base channel (75 + 40 + 40 in the workbook). */
    baseWidth: clampNum(e.baseWidth, 0, 2000, 155),
    /** The workbook's base-frame formula has no thickness term, i.e. 1 mm. Set the real one. */
    baseThickness: clampNum(e.baseThickness, 0, 50, 1),
    /** R and O of the workbook (extra base length, extra vertical partitions). */
    baseExtra: clampNum(e.baseExtra, 0, 10000),
    extraPartitions: clampNum(e.extraPartitions, 0, 50),
    /** F of the workbook (door / cover factor). */
    doorFactor: clampNum(e.doorFactor, 0.01, 50, 1),
    thickness,
    discountPct: clampNum(e.discountPct, 0, 100),
    sections,
  };
  const sectionKeys = new Set(sections.map((x) => x.key));

  const b = s.busbars || {};
  const rawBars = Array.isArray(b.lines) ? b.lines : [];
  if (rawBars.length > LIMITS.busbars) fail(`A sheet takes at most ${LIMITS.busbars} busbar lines.`);
  const barKeys = new Set();
  const busbars = {
    include: b.include !== false,
    lines: rawBars.map((x, i) => {
      let key = keyOf(x?.key, 'B', i);
      while (barKeys.has(key)) key = `${key}x`;
      barKeys.add(key);
      return {
        key,
        label: str(x?.label, 120) || `Busbar ${i + 1}`,
        material: String(x?.material || '').toUpperCase().startsWith('C') ? 'CU' : 'AL',
        phases: clampNum(x?.phases, 0, 10, 3),
        runs: clampNum(x?.runs, 0, 20, 1),
        width: clampNum(x?.width, 0, 1000),
        thickness: clampNum(x?.thickness, 0, 200),
        spanAll: Boolean(x?.spanAll),
        span: Array.isArray(x?.span) ? [...new Set(x.span.map((k) => String(k)).filter((k) => sectionKeys.has(k)))] : [],
        heightMultiple: clampNum(x?.heightMultiple, 0, 50),
        extraMm: clampNum(x?.extraMm, 0, 100000),
        qty: clampNum(x?.qty, 0, 100000, 1),
        discountPct: clampNum(x?.discountPct, 0, 100),
        make: str(x?.make, 60),
      };
    }),
  };

  const rawGroups = Array.isArray(s.groups) ? s.groups : [];
  if (rawGroups.length > LIMITS.groups) fail(`A sheet takes at most ${LIMITS.groups} groups.`);
  let lineCount = 0;
  const groupKeys = new Set();
  const groups = rawGroups.map((g, gi) => {
    let key = keyOf(g?.key, 'G', gi);
    while (groupKeys.has(key)) key = `${key}x`;
    groupKeys.add(key);
    const rawLines = Array.isArray(g?.lines) ? g.lines : [];
    if (rawLines.length > LIMITS.linesPerGroup) fail(`"${str(g?.title, 60) || `Group ${gi + 1}`}" has more than ${LIMITS.linesPerGroup} lines.`);
    lineCount += rawLines.length;
    if (lineCount > LIMITS.lines) fail(`A sheet takes at most ${LIMITS.lines} lines.`);
    const lineKeys = new Set();
    return {
      key,
      code: str(g?.code, 6),
      title: str(g?.title, 200) || `Group ${gi + 1}`,
      count: clampNum(g?.count, 0, 100000, 1),
      include: g?.include !== false,
      note: str(g?.note, 300),
      lines: rawLines.map((l, li) => {
        let lk = keyOf(l?.key, 'L', li);
        while (lineKeys.has(lk)) lk = `${lk}x`;
        lineKeys.add(lk);
        const item = /^[a-f0-9]{24}$/i.test(String(l?.item || '')) ? String(l.item) : null;
        return {
          key: lk,
          itemKey: str(l?.itemKey, 40),
          description: mstr(l?.description, 600),
          qtyPer: clampNum(l?.qtyPer, 0, 1e6),
          perSection: Boolean(l?.perSection),
          uom: str(l?.uom, 20) || 'Nos',
          make: str(l?.make, 80),
          catalogueNo: str(l?.catalogueNo, 60),
          listPrice: clampNum(l?.listPrice, 0, 1e9),
          discountPct: clampNum(l?.discountPct, 0, 100),
          item, itemSku: item ? str(l?.itemSku, 60) : '',
        };
      }),
    };
  });

  const labour = { days: clampNum(s.labour?.days, 0, 10000), ratePerDay: clampNum(s.labour?.ratePerDay, 0, 1e7) };
  return { title: str(s.title, 120), rates, constants, enclosure, busbars, groups, labour };
}

/* ------------------------------------------------------------------------------------------- *
 * Calculation
 * ------------------------------------------------------------------------------------------- */

/** Sheet-steel kg of one vertical section (the workbook's row-3 formula, generalised). */
export function sectionSheetKg(enc, section, density = DEFAULT_CONSTANTS.steelDensity) {
  const H = enc.height; const W = enc.depth; const t = enc.thickness; const F = enc.doorFactor || 1;
  const L = section.width; const n = section.modules; const C = section.glandDepth;
  const mm3 = ((2 * L + section.sideFactor * H) * W * t.shell)
    + ((2 + enc.extraPartitions) * H * W * t.partition)
    + (L * H * F * t.door)
    + ((L * W * Math.max(0, n - 1) * (F + 1) / F + (section.sectionPartition ? H * W : 0)) * t.shelf)
    + (Math.max(0, L - 100) * C * t.gland);
  return ceil0(mm3 * density * 1e-6);
}

/** Base-frame kg of one vertical section (the workbook's row-4 formula, with a thickness). */
export function sectionBaseKg(enc, section, density = DEFAULT_CONSTANTS.steelDensity) {
  return ceil0(2 * (section.width + enc.depth + enc.baseExtra) * enc.baseWidth * enc.baseThickness * density * 1e-6);
}

export function busbarLength(bar, enc) {
  const widths = enc.sections.filter((x) => bar.spanAll || bar.span.includes(x.key)).reduce((t, x) => t + x.width, 0);
  return r3(widths + bar.heightMultiple * enc.height + bar.extraMm);
}

const netRate = (listPrice, discountPct) => listPrice * (1 - discountPct / 100);

/**
 * Computes a normalised sheet. `pricing`: { quantity, markupPct, roundTo, otherHeads } — other
 * heads are per-unit amounts (overhead, transport …) the costing version adds to the sheet.
 */
export function computeSheet(sheetIn, pricing = {}) {
  const sheet = sheetIn && sheetIn.enclosure && Array.isArray(sheetIn.groups) && sheetIn.rates && sheetIn.constants ? sheetIn : normalizeSheet(sheetIn);
  const { rates, constants, enclosure: enc, busbars, groups, labour } = sheet;
  const warnings = [];
  const sectionCount = enc.sections.length;

  /* Enclosure */
  const sections = enc.sections.map((x) => ({ key: x.key, sheetKg: sectionSheetKg(enc, x, constants.steelDensity), baseKg: sectionBaseKg(enc, x, constants.steelDensity) }));
  const sheetKg = sections.reduce((t, x) => t + x.sheetKg, 0);
  const baseKg = sections.reduce((t, x) => t + x.baseKg, 0);
  const enclosureSheetAmount = r2(rates.steelPerKg * sheetKg * (1 - enc.discountPct / 100));
  const enclosureBaseAmount = r2(rates.baseFramePerKg * baseKg * (1 - enc.discountPct / 100));
  const enclosureAmount = enc.include ? r2(enclosureSheetAmount + enclosureBaseAmount) : 0;
  if (enc.include) {
    if (!sectionCount) warnings.push({ code: 'NO_SECTIONS', where: 'enclosure', message: 'The enclosure has no vertical sections — add them, or leave the enclosure out.' });
    if (!(enc.height > 0) || !(enc.depth > 0)) warnings.push({ code: 'NO_SIZE', where: 'enclosure', message: 'Give the panel height and depth.' });
    enc.sections.forEach((x, i) => { if (!(x.width > 0)) warnings.push({ code: 'SECTION_WIDTH', where: `section:${x.key}`, message: `Section ${i + 1} has no width.` }); });
    if (sectionCount && !(rates.steelPerKg > 0)) warnings.push({ code: 'NO_RATE', where: 'rates', message: 'No sheet-steel rate (₹/kg).' });
  }

  /* Busbars */
  const bars = busbars.lines.map((bar) => {
    const lengthMm = busbarLength(bar, enc);
    const density = bar.material === 'CU' ? constants.copperDensity : constants.aluminiumDensity;
    const rate = bar.material === 'CU' ? rates.copperPerKg : rates.aluminiumPerKg;
    const mm3 = bar.phases * bar.runs * bar.width * bar.thickness * lengthMm;
    const weightKg = r3(density * mm3 / 1e6);
    const unitPrice = ceil0(density * rate * mm3 / 1e6);
    const amount = r2(unitPrice * bar.qty * (1 - bar.discountPct / 100));
    const spanned = bar.spanAll ? sectionCount : enc.sections.filter((x) => bar.span.includes(x.key)).length;
    if (busbars.include && bar.qty > 0 && !(lengthMm > 0)) warnings.push({ code: 'BUSBAR_LENGTH', where: `busbar:${bar.key}`, message: `${bar.label}: ${bar.qty} set(s) with no length.` });
    if (busbars.include && bar.qty > 0 && lengthMm > 0 && !(bar.width > 0 && bar.thickness > 0)) warnings.push({ code: 'BUSBAR_SIZE', where: `busbar:${bar.key}`, message: `${bar.label}: give the bar width and thickness.` });
    return { key: bar.key, lengthMm, spanned, weightKg, totalKg: r3(weightKg * bar.qty), unitPrice, amount, description: busbarDescription(bar) };
  });
  const busbarAmount = busbars.include ? r2(bars.reduce((t, x) => t + x.amount, 0)) : 0;
  const busbarKg = { AL: 0, CU: 0 };
  busbars.lines.forEach((bar, i) => { if (busbars.include) busbarKg[bar.material] = r3(busbarKg[bar.material] + bars[i].totalKg); });

  /* Item groups */
  const byCatalogue = new Map();
  const groupOut = groups.map((g) => {
    const lines = g.lines.map((l) => {
      const qty = r3(l.qtyPer * g.count * (l.perSection ? sectionCount : 1));
      const amount = r2(l.listPrice * qty * (1 - l.discountPct / 100));
      if (g.include && qty > 0 && !(l.listPrice > 0)) warnings.push({ code: 'NO_PRICE', where: `line:${g.key}:${l.key}`, message: `${g.title} › ${l.description || l.itemKey || 'a line'}: ${qty} ${l.uom} with no price.` });
      if (g.include && qty > 0 && l.listPrice > 0 && l.catalogueNo) {
        const k = l.catalogueNo.toUpperCase();
        const net = r2(netRate(l.listPrice, l.discountPct));
        const seenAt = byCatalogue.get(k) || [];
        seenAt.push({ net, listPrice: l.listPrice, discountPct: l.discountPct, group: g.title, where: `line:${g.key}:${l.key}` });
        byCatalogue.set(k, seenAt);
      }
      return { key: l.key, qty, amount, net: r2(netRate(l.listPrice, l.discountPct)) };
    });
    const amount = r2(lines.reduce((t, x) => t + x.amount, 0));
    return { key: g.key, amount, lines, counted: g.include };
  });
  for (const [cat, seen] of byCatalogue) {
    const nets = [...new Set(seen.map((x) => x.net))];
    if (nets.length > 1) {
      warnings.push({
        code: 'PRICE_MISMATCH', where: seen.map((x) => x.where).join(' '),
        message: `${cat} is priced differently on the sheet: ${seen.map((x) => `₹${x.listPrice.toLocaleString('en-IN')} less ${x.discountPct}% in ${x.group}`).join('; ')}.`,
      });
    }
  }
  const itemsAmount = r2(groupOut.filter((g) => g.counted).reduce((t, g) => t + g.amount, 0));

  /* Summary */
  const rmCost = r2(enclosureAmount + busbarAmount + itemsAmount);
  const labourAmount = r2(labour.days * labour.ratePerDay);
  const otherHeads = r2(Math.max(0, toNum(pricing.otherHeads)));
  const unitCost = r2(rmCost + labourAmount + otherHeads);
  const markupPct = clampNum(pricing.markupPct, -99, 1000);
  const roundTo = ROUND_STEPS.includes(toNum(pricing.roundTo)) ? toNum(pricing.roundTo) : 0;
  const quantity = clampNum(pricing.quantity, 0, 1e7, 1) || 1;
  const unitPrice = roundUp(unitCost * (1 + markupPct / 100), roundTo);
  const total = r2(unitPrice * quantity);
  const totalCost = r2(unitCost * quantity);
  const gain = r2(total - totalCost);

  return {
    enclosure: { sections, sheetKg, baseKg, sheetAmount: enclosureSheetAmount, baseAmount: enclosureBaseAmount, amount: enclosureAmount, counted: enc.include },
    busbars: { lines: bars, amount: busbarAmount, kg: busbarKg, counted: busbars.include },
    groups: groupOut,
    sectionCount,
    rmCost, labour: labourAmount, otherHeads, unitCost, markupPct, roundTo,
    unitPrice, quantity, total, totalCost, gain,
    /** Gain as a share of the selling price — 10 % on cost is 9.09 % of price. */
    gainPctOnPrice: total > 0 ? r2((gain / total) * 100) : 0,
    /** The markup actually achieved after rounding the price up. */
    effectiveMarkupPct: unitCost > 0 ? r2((unitPrice / unitCost - 1) * 100) : 0,
    totalInWords: amountInWordsIN(total),
    warnings,
  };
}

/** ROUNDUP(x, -2) for step 100; step 0 = to the paisa. */
export function roundUp(x, step = 0) {
  const v = Number(x) || 0;
  if (!step) return r2(v);
  return r2(Math.ceil(Math.round((v / step) * 1e6) / 1e6) * step);
}

export function busbarDescription(bar) {
  const metal = bar.material === 'CU' ? 'copper' : 'aluminium';
  const runs = bar.runs === 1 ? '1 run' : `${bar.runs} runs`;
  return `${bar.label}: ${runs} of ${bar.width}×${bar.thickness} mm ${metal}, ${bar.phases} ${bar.phases === 1 ? 'bar' : 'bars'}`;
}

/** The figures a costing version stores beside the sheet (lists and the inquiry summary read these). */
export function sheetSummary(result, sheet) {
  return {
    title: sheet.title || '',
    rmCost: result.rmCost, labour: result.labour, enclosure: result.enclosure.amount, busbars: result.busbars.amount,
    items: r2(result.groups.filter((g) => g.counted).reduce((t, g) => t + g.amount, 0)),
    sheetKg: result.enclosure.sheetKg, baseKg: result.enclosure.baseKg, busbarKg: result.busbars.kg,
    sections: result.sectionCount, groups: sheet.groups.length, lines: sheet.groups.reduce((t, g) => t + g.lines.length, 0),
    labourDays: sheet.labour.days, labourRate: sheet.labour.ratePerDay,
    warnings: result.warnings.length,
  };
}

/* ------------------------------------------------------------------------------------------- *
 * Amount in words — Indian system (crore, lakh, thousand), rupees and paise.
 * Same wording as the quotation PDF's amountInWords (services/pdf/documentPdf.js).
 * ------------------------------------------------------------------------------------------- */

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
function upTo99(n) { return n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`; }
function upTo999(n) {
  const h = Math.floor(n / 100); const rest = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', rest ? upTo99(rest) : ''].filter(Boolean).join(' ');
}
function indian(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 1e7); n %= 1e7;
  const lakh = Math.floor(n / 1e5); n %= 1e5;
  const thousand = Math.floor(n / 1e3); n %= 1e3;
  if (crore) parts.push(`${crore >= 100 ? indian(crore) : upTo999(crore)} Crore`);
  if (lakh) parts.push(`${upTo99(lakh)} Lakh`);
  if (thousand) parts.push(`${upTo99(thousand)} Thousand`);
  if (n) parts.push(upTo999(n));
  return parts.join(' ');
}
export function amountInWordsIN(amount) {
  const v = Math.round(Math.abs(Number(amount) || 0) * 100);
  const rupees = Math.floor(v / 100); const paise = v % 100;
  return `Indian Rupees ${indian(rupees)}${paise ? ` and ${upTo99(paise)} Paise` : ''} Only`;
}

export default { normalizeSheet, computeSheet, blankSheet, sectionSheetKg, sectionBaseKg, busbarLength, busbarDescription, roundUp, amountInWordsIN, sheetSummary, sectionDefaults, LIMITS, DEFAULT_RATES, DEFAULT_CONSTANTS, DEFAULT_THICKNESS, ROUND_STEPS };
