export function fileProblem(file) {
  if (!/\.(pdf|xlsx|xls|csv)$/i.test(file.name)) return 'Choose a PDF, Excel (.xlsx or .xls) or CSV annexure.';
  if (!file.size) return 'This file is empty. Save a complete copy and retry.';
  if (file.size > 32 * 1024 * 1024) return 'The annexure exceeds 32 MB. Compress it or export the complete schedule as Excel or CSV.';
  return '';
}

// Replace only fields that were filled from the previous source and left untouched.
export function mergeHeader(header, previous, incoming) {
  const next = { ...header };
  for (const key of Object.keys(header)) {
    if (!header[key] || header[key] === previous[key]) next[key] = incoming[key] || '';
  }
  return next;
}

// Match the server's decimal multiplication before comparing printed paise.
export function linePaise(quantity, rate) {
  const q = Number(quantity), r = Number(rate);
  if (![q,r].every(x => Number.isFinite(x) && x >= 0 && x <= 1e9)) return NaN;
  const scaled = (x, digits) => globalThis.BigInt(x.toFixed(digits).replace('.', ''));
  return Number((scaled(q,6)*scaled(r,12)+5000000000000000n)/10000000000000000n);
}

export function tenderProblem(files) {
  if (!files?.length || files.length>8) return 'Select one to eight tender documents.';
  const issue=files.map(fileProblem).find(Boolean);
  if (issue) return issue;
  if (files.reduce((n,f)=>n+f.size,0)>64*1024*1024) return 'Keep the combined tender under 64 MB.';
  return '';
}

export function progressFigures(p, today=new Date()){
  const percent=(amount,total)=>total>0?(amount*100/total).toFixed(1)+'%':'—';
  // Give each planned material line equal weight. Do not add kg, metres and pieces.
  const lines=p.points.flatMap(x=>x.materials||[]).filter(m=>m.planned>0);
  const fulfilled=lines.reduce((s,m)=>s+Math.min(1,(m.issued||0)/m.planned),0);
  const day=Date.parse(today.toLocaleDateString('sv-SE',{timeZone:'Asia/Kolkata'})+'T00:00:00Z');
  const days=p.completionDate?Math.round((Date.parse(p.completionDate.slice(0,10))-day)/86400000):null;
  return {materials:percent(fulfilled,lines.length),billing:percent(p.totalBilled,p.contractValue),
    completion:['COMPLETED','CLOSED'].includes(p.status)?'Completed':days===null?'No date':days<0?(-days)+' days overdue':days===0?'Due today':days+' days left'};
}

export function pendingDocuments(status,docs){
  const required=status==='AWARDED'?['PO','AGREEMENT']:
    status==='TESTING'?['TESTING','COMMISSIONING','COMPLETION_CERTIFICATE']:[];
  const latest=new Map();
  for(const d of docs){
    const key=d.kind+'|'+d.documentKey;
    if(!latest.has(key)||latest.get(key).revision<d.revision)latest.set(key,d);
  }
  const approved=new Set([...latest.values()].filter(d=>d.status==='APPROVED').map(d=>d.kind));
  return required.filter(kind=>!approved.has(kind));
}

// Compare the printed rate to amount / quantity with exact half-up rounding.
// Binary toFixed can round a decimal tie such as 301.955 down to 301.95.
export function matchesPrintedRate(quantity, paise, rate, digits) {
  if (!Number.isSafeInteger(paise) || paise < 0 || quantity <= 0 || quantity > 1e9 ||
      !Number.isFinite(quantity) || !Number.isFinite(rate) || rate < 0 || rate > 1e9 ||
      !Number.isInteger(digits) || digits < 0 || digits > 12) return false;
  const q = globalThis.BigInt(quantity.toFixed(6).replace('.', ''));
  if (!q) return false;
  const scaled = globalThis.BigInt(paise) * 10000n * 10n ** globalThis.BigInt(digits);
  return (scaled * 2n + q) / (2n * q) === globalThis.BigInt(rate.toFixed(digits).replace('.', ''));
}

export function awardBasisLabel(basis) {
  return basis === 'INCL_GST' ? 'Incl. GST' : basis === 'EXCL_GST' ? 'Excl. GST' : '';
}

export function boqTotalPaise(project) {
  return project?.taxComplete && Number.isSafeInteger(project.contractTax)
    ? project.contractValue + project.contractTax
    : null;
}

export function unattachedScopePaise(project) {
  if (!Number.isSafeInteger(project?.awardValue)) return null;
  const boqGrand = boqTotalPaise(project);
  const comparable = project.awardTaxBasis === 'EXCL_GST' ? project.contractValue : (boqGrand ?? project.contractValue);
  return project.awardValue > comparable ? project.awardValue - comparable : null;
}

const normPointKey = v => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

export function nextPointCode(rows, prefix = '') {
  const used = new Set(rows.filter(r => !r.parent).map(r => normPointKey(r.point)));
  const last = [...rows].reverse().find(r => !r.parent && String(r.point || '').trim());
  if (last) {
    const m = String(last.point).trim().match(/^(.*?)(\d+)$/);
    if (m) {
      let n = Number(m[2]) + 1;
      while (used.has(normPointKey(m[1] + n))) n++;
      return m[1] + n;
    }
  }
  let n = rows.length + 1;
  while (used.has(normPointKey(prefix + n))) n++;
  return prefix + n;
}

export const SCOPE_PART_LABELS = Object.freeze({
  CIVIL: 'Civil Works',
  SUPPLY: 'Supply',
  ERECTION: 'Erection / Installation',
  SITC: 'Testing & Commissioning (SITC)',
  OM: 'O&M / Maintenance',
});

const SCOPE_PART_SUFFIX = Object.freeze({
  CIVIL: 'CIV',
  SUPPLY: 'SUP',
  ERECTION: 'ERC',
  SITC: 'SITC',
  OM: 'OM',
});

const SCOPE_ORDER = ['CIVIL', 'SUPPLY', 'ERECTION', 'SITC', 'OM'];

export function summarizeProjectScopeParts(points = [], awardBreakdown = []) {
  const byPart = new Map();
  const ensure = part => {
    if (!byPart.has(part)) {
      byPart.set(part, {
        part,
        label: SCOPE_PART_LABELS[part] || part,
        boqCount: 0,
        boqBasicPaise: 0,
        boqTaxPaise: 0,
        awardPaise: 0,
        annexures: [],
      });
    }
    return byPart.get(part);
  };
  for (const pt of points || []) {
    if (!pt?.scopePart || !SCOPE_ORDER.includes(pt.scopePart)) continue;
    const b = ensure(pt.scopePart);
    b.boqCount += 1;
    b.boqBasicPaise += Number.isSafeInteger(pt.amount) ? pt.amount : Math.round(Number(String(pt.amount || 0).replace(/,/g, '')) * 100);
    if (Number.isSafeInteger(pt.tax)) b.boqTaxPaise += pt.tax;
  }
  for (const item of awardBreakdown || []) {
    if (!item?.scopePart || !SCOPE_ORDER.includes(item.scopePart)) continue;
    const b = ensure(item.scopePart);
    b.awardPaise += Number.isSafeInteger(item.amount) ? item.amount : Math.round(Number(String(item.amount || 0).replace(/,/g, '')) * 100);
    if (item.annexure && !b.annexures.includes(item.annexure)) b.annexures.push(item.annexure);
  }
  if (!byPart.size) return null;
  return SCOPE_ORDER.filter(k => byPart.has(k)).map(k => byPart.get(k));
}

function cleanDocLabel(raw) {
  const base = String(raw || '').trim().replace(/\.[^.]+$/, '');
  const annex = base.match(/(?<![A-Za-z0-9])annexure[\s.:_-]*([ivxl]+|\d+)(?![A-Za-z0-9])/i);
  if (annex) return 'Annexure-' + annex[1].toUpperCase();
  return base || 'Main Schedule';
}

/**
 * Resolves the Annexure or uploaded source PDF identity for a BOQ point (works for both
 * newly imported projects carrying `point.annexure` AND existing projects via `S1`/`S2` docs).
 */
export function resolvePointAnnexure(point, docs = [], fallbackSourceName = '') {
  const src = String(point?.source || '').trim();
  const sMatch = src.match(/^(S\d+)\s*\/\s*/i);
  const srcKey = sMatch ? sMatch[1].toUpperCase() : '';
  const docByKey = srcKey
    ? (docs || []).find(d => String(d.documentKey || '').toUpperCase() === srcKey)
    : (docs || []).find(d => d.kind === 'ANNEXURE' && String(d.documentKey || '').toUpperCase() === 'DEFAULT');

  if (point?.annexure && String(point.annexure).trim()) {
    const label = cleanDocLabel(point.annexure);
    const matchingDoc =
      docByKey ||
      (docs || []).find(d => cleanDocLabel(d.name) === label || cleanDocLabel(d.documentKey) === label) ||
      null;
    return { key: label.toUpperCase(), label, docId: matchingDoc?._id || null, docName: matchingDoc?.name || '' };
  }

  if (docByKey) {
    const label = cleanDocLabel(docByKey.name);
    return { key: (srcKey || label).toUpperCase(), label, docId: docByKey._id || null, docName: docByKey.name || '' };
  }

  const fromSrc = src.match(/(?<![A-Za-z0-9])annexure[\s.:_-]*([ivxl]+|\d+)(?![A-Za-z0-9])/i);
  if (fromSrc) {
    const label = 'Annexure-' + fromSrc[1].toUpperCase();
    return { key: label.toUpperCase(), label, docId: null, docName: '' };
  }

  if (srcKey) {
    return { key: srcKey, label: `Document ${srcKey}`, docId: null, docName: '' };
  }

  const singleName = String(fallbackSourceName || '').split(',')[0]?.trim();
  const label = singleName ? cleanDocLabel(singleName) : 'Main BOQ';
  return { key: label.toUpperCase(), label, docId: docByKey?._id || null, docName: singleName || '' };
}

/**
 * Groups BOQ points by their Annexure / source PDF with accurate basic, tax, executed, and cost sums.
 */
export function buildAnnexureSummary(points = [], docs = [], fallbackSourceName = '') {
  const map = new Map();
  for (const pt of points || []) {
    if (pt?.parent) continue;
    const info = resolvePointAnnexure(pt, docs, fallbackSourceName);
    if (!map.has(info.key)) {
      map.set(info.key, {
        ...info,
        count: 0,
        boqBasicPaise: 0,
        boqTaxPaise: 0,
        executedPaise: 0,
        actualCostPaise: 0,
      });
    }
    const bucket = map.get(info.key);
    if (!bucket.docId && info.docId) {
      bucket.docId = info.docId;
      bucket.docName = info.docName;
    }
    const amt = Number.isSafeInteger(pt.amount)
      ? pt.amount
      : Number.isSafeInteger(pt.boqValue)
        ? pt.boqValue
        : Math.round((Number(String(pt.amount || 0).replace(/,/g, '')) || 0) * 100);
    const tax = Number.isSafeInteger(pt.tax) ? pt.tax : 0;
    const exec = Number.isSafeInteger(pt.executedValue)
      ? pt.executedValue
      : pt.executed != null && pt.rate != null
        ? linePaise(pt.executed, pt.rate)
        : 0;
    const cost = Number.isSafeInteger(pt.actualCost)
      ? pt.actualCost
      : (pt.materialCost || 0) + (pt.expenses || 0);
    bucket.count += 1;
    bucket.boqBasicPaise += Number.isFinite(amt) ? amt : 0;
    bucket.boqTaxPaise += Number.isFinite(tax) ? tax : 0;
    bucket.executedPaise += Number.isFinite(exec) ? exec : 0;
    bucket.actualCostPaise += Number.isFinite(cost) ? cost : 0;
  }
  return [...map.values()];
}

export function renumberDuplicatePoints(rows) {
  const used = new Set();
  const seen = new Set();
  for (const r of rows) {
    used.add(JSON.stringify([normPointKey(r.parent), normPointKey(r.point)]));
  }
  return rows.map(r => {
    const pt = String(r.point ?? '').trim();
    if (!pt) return r;
    const baseKey = JSON.stringify([normPointKey(r.parent), normPointKey(pt)]);
    if (!seen.has(baseKey)) {
      seen.add(baseKey);
      return r;
    }
    const scopeSuffix = r.scopePart && SCOPE_PART_SUFFIX[r.scopePart] ? SCOPE_PART_SUFFIX[r.scopePart] : '';
    let candidate = '';
    if (scopeSuffix) {
      const scoped = pt + '-' + scopeSuffix;
      const scopedKey = JSON.stringify([normPointKey(r.parent), normPointKey(scoped)]);
      if (!used.has(scopedKey) && !seen.has(scopedKey)) candidate = scoped;
    }
    if (!candidate) {
      let suffix = 2;
      candidate = pt + '-' + suffix;
      while (
        used.has(JSON.stringify([normPointKey(r.parent), normPointKey(candidate)])) ||
        seen.has(JSON.stringify([normPointKey(r.parent), normPointKey(candidate)]))
      ) {
        suffix++;
        candidate = pt + '-' + suffix;
      }
    }
    const nextKey = JSON.stringify([normPointKey(r.parent), normPointKey(candidate)]);
    seen.add(nextKey);
    used.add(nextKey);
    return {
      ...r,
      point: candidate,
      issues: (r.issues || []).filter(msg => !/Duplicate point reference/i.test(msg)),
    };
  });
}

/**
 * Automatically preserves genuine repeated tender line numbers (without data loss) while
 * leaving OCR-damaged scan ambiguities (`otherPoint` / `referenceCheck`) visible for verification.
 */
export function autoResolveDuplicatePoints(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return { rows, fixed: 0 };
  const groups = new Map();
  for (const r of rows) {
    const pt = String(r.point ?? '').trim();
    if (!pt) continue;
    const key = JSON.stringify([normPointKey(r.parent), normPointKey(pt)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const safeDupKeys = new Set();
  for (const [key, list] of groups.entries()) {
    if (list.length < 2) continue;
    if (list.some(r => r.otherPoint || r.referenceCheck)) continue;
    safeDupKeys.add(key);
  }
  if (!safeDupKeys.size) return { rows, fixed: 0 };

  const used = new Set(rows.map(r => JSON.stringify([normPointKey(r.parent), normPointKey(r.point)])));
  const seen = new Set();
  let fixed = 0;
  const next = rows.map(r => {
    const pt = String(r.point ?? '').trim();
    if (!pt) return r;
    const baseKey = JSON.stringify([normPointKey(r.parent), normPointKey(pt)]);
    if (!safeDupKeys.has(baseKey)) return r;
    if (!seen.has(baseKey)) {
      seen.add(baseKey);
      return {
        ...r,
        issues: (r.issues || []).filter(msg => !/Duplicate point reference/i.test(msg)),
      };
    }
    const scopeSuffix = r.scopePart && SCOPE_PART_SUFFIX[r.scopePart] ? SCOPE_PART_SUFFIX[r.scopePart] : '';
    let candidate = '';
    if (scopeSuffix) {
      const scoped = pt + '-' + scopeSuffix;
      const scopedKey = JSON.stringify([normPointKey(r.parent), normPointKey(scoped)]);
      if (!used.has(scopedKey) && !seen.has(scopedKey)) candidate = scoped;
    }
    if (!candidate) {
      let suffix = 2;
      candidate = pt + '-' + suffix;
      while (
        used.has(JSON.stringify([normPointKey(r.parent), normPointKey(candidate)])) ||
        seen.has(JSON.stringify([normPointKey(r.parent), normPointKey(candidate)]))
      ) {
        suffix++;
        candidate = pt + '-' + suffix;
      }
    }
    const nextKey = JSON.stringify([normPointKey(r.parent), normPointKey(candidate)]);
    seen.add(nextKey);
    used.add(nextKey);
    fixed++;
    return {
      ...r,
      point: candidate,
      issues: (r.issues || []).filter(msg => !/Duplicate point reference/i.test(msg)),
    };
  });
  return { rows: next, fixed };
}

export function duplicateRowAt(rows, index) {
  const orig = rows[index];
  if (!orig) return rows;
  const used = new Set(rows.map(r => JSON.stringify([normPointKey(r.parent), normPointKey(r.point)])));
  const base = String(orig.point || index + 1).trim();
  let suffix = 2;
  let candidate = base + '-' + suffix;
  while (used.has(JSON.stringify([normPointKey(orig.parent), normPointKey(candidate)]))) {
    suffix++;
    candidate = base + '-' + suffix;
  }
  const copy = {
    ...orig,
    point: candidate,
    scanConflict: false,
    scanChoices: undefined,
    referenceCheck: false,
    referenceHint: undefined,
    issues: [],
  };
  return [...rows.slice(0, index + 1), copy, ...rows.slice(index + 1)];
}

