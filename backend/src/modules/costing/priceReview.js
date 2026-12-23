import { check, makes, validate } from './pricing.js';

function field(value, max = 160) {
  check(typeof value === 'string' && value.trim().length <= max, 'Check price list fields');
  return value.trim();
}

export function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

export function metadata(input) {
  const name = field(input.name, 255);
  const series = field(input.listName ?? input.series);
  const make = field(input.make, 80);
  check(make && !/[:$.\s]/.test(make[0]) && !/[:\p{Cc}]/u.test(make)
    && !Object.hasOwn(Object.prototype, make), 'Enter a valid make');
  check(series && /\.pdf$/i.test(name), 'Enter a price-list name and choose a PDF');
  check(validDate(input.effective), 'Enter a valid effective date');
  return {
    name, series, listName: series, requestedEffective: input.effective, effective: input.effective,
    make: makes.find(m => m.toLowerCase() === make.toLowerCase()) || make,
  };
}

function codeOf(display) {
  return display.trim().replace(/(?:\d\)|@|¹⁾)$/, '').replace(/[\s.^-]/g, '').toUpperCase();
}

function printedPrices(raw) {
  return raw.split(/\s+/).map(s => s.replace(/^₹/, '')).filter(s =>
    /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d\d|\.-)?$/.test(s)
  ).map(s => {
    const [whole, fraction] = s.replaceAll(',', '').split('.');
    return Number(whole + (fraction && fraction !== '-' ? fraction : '00'));
  });
}

// Accept only mutable fields. Provenance and price-cell evidence come from storage.
export function reviewedRow(row, edit) {
  if (edit.reject === true) return { status: 'rejected' };
  const display = field(edit.display);
  const code = codeOf(display);
  const { type, basis, paise } = edit.price ?? {};
  const price = { type, basis, paise };
  const category = field(edit.category);
  const source = { ...row.source };
  const reason = field(edit.reason ?? '', 500);
  const attributes = edit.attributes;
  check(attributes && typeof attributes === 'object' && Object.keys(attributes).length <= 40
    && Object.keys(attributes).every(k => !Object.hasOwn(Object.prototype, k)), 'Check variant fields');
  check([true, false, null].includes(edit.stock), 'Check stock status');
  check([null, '', 'LP', 'MRP'].includes(basis), 'Check price basis');
  if (source.method === 'manual') {
    check(Number.isSafeInteger(edit.line) && edit.line > 0, 'Enter the visible line number');
    source.raw = field(edit.transcript, 2000);
    source.line = edit.line;
  }
  check(code && codeOf(source.raw).includes(code), 'The part number must appear in the selected row');
  if (row.price.paise !== paise || row.display !== display || row.price.basis !== basis || row.price.type !== type) {
    check(reason, 'Explain the correction before approving this page');
    if (type === 'LIST') {
      check(printedPrices(source.printed ?? source.raw).includes(paise),
        'Price not in the selected source. Mark the correct row on the page instead.');
    }
  }
  if (source.method === 'ocr' || source.method === 'manual') {
    check(edit.imageChecked === true, 'Check the marked row against the original image');
  }
  const update = { status: 'verified', display, code, category, attributes, price, source,
    stock: edit.stock, pack: edit.pack == null ? null : field(String(edit.pack)) };
  for (const k of ['series', 'unit', 'description', 'gstNote', 'footnote']) {
    update[k] = field(edit[k] ?? row[k] ?? '', 2000);
  }
  validate({ ...row, ...update });
  return update;
}

export function selection(book, page, rect) {
  check(Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite) && page?.size);
  const [left, top, right, bottom] = rect;
  check(left >= 0 && top >= 0 && right <= page.size[0] && bottom <= page.size[1]
    && right - left > 2 && bottom - top > 2, 'Mark a visible row inside the page');
  const words = page.words.filter(([x, y, x1, y1]) => left <= (x+x1)/2 && (x+x1)/2 <= right
    && top <= (y+y1)/2 && (y+y1)/2 <= bottom);
  check(words.length < 100 && new Set(words.map(w => w[5])).size <= 1, 'Select just one printed row');
  return { file: book.name, book: book._id, page: page.page, size: page.size,
    method: words.length ? 'text' : 'manual', line: words[0]?.[5] ?? null,
    bbox: rect, raw: words.map(w => w[4]).join(' ') };
}
