/**
 * The narrative pages of a quotation: greeting, summary, about, capabilities,
 * closing.
 *
 * Kept per plant (Setup › Plant documents › Quotation pages) so each plant's
 * quotation speaks for that plant. These defaults are NEMR's wording with the
 * plant's name as a placeholder, so even unedited they name the right plant.
 * Placeholders: see plantPlaceholders.js.
 */
export const DEFAULT_QUOTATION_CONTENT = {
  greetingTitle: 'Greetings from {{plant.shortName}}',
  greeting: [
    'We appreciate the opportunity to associate with your esteemed organization. At {{plant.legalName|upper}}, we are committed to delivering reliable engineering solutions with a strong focus on quality, technical integrity, and customer satisfaction.',
    'In line with your requirement, we are pleased to submit our quotation along with detailed technical specifications and commercial terms, reflecting our best pricing and sincere commitment to a long-term, trust-based association.',
  ],
  summary: 'We are delighted to submit our quotation for your esteemed consideration. The enclosed proposal comprehensively covers the commercial offer, technical specifications, and applicable terms and conditions, formulated to ensure clarity, transparency, and compliance.',
  aboutTitle: 'About {{plant.shortName}}',
  about: [
    '{{plant.legalName}} is a leading manufacturer of power and distribution transformers, established with a vision to deliver world-class electrical solutions. With state-of-the-art manufacturing facilities and a dedicated team of engineers, we specialise in designing, manufacturing, testing, and commissioning transformers ranging from 25 KVA to 10 MVA.',
    'Our products comply with IS/IEC standards and are backed by comprehensive quality assurance at every stage of production. We serve utilities, industrial establishments, and infrastructure projects across India with a commitment to reliability, efficiency, and customer satisfaction.',
  ],
  capabilitiesTitle: 'Key Capabilities:',
  capabilities: [
    'Power Transformers (up to 10 MVA, 33 KV class)',
    'Distribution Transformers (25 KVA to 2500 KVA)',
    'Special Purpose Transformers',
    'In-house testing laboratory with advanced diagnostic equipment',
    'ISO 9001:2015 certified manufacturing facility',
  ],
  closing: [
    'We trust that our proposal will meet your expectations in every respect. Should you require any further clarification, technical discussion, or customization, our team will be pleased to assist you promptly.',
    'We look forward to the opportunity of working together and building a long-term, mutually rewarding association. Assuring you of our best attention, commitment, and service excellence at all times.',
  ],
};

/* Which documents may carry the plant's narrative blocks (models/plantDocuments.js). */
export const NARRATIVE_DOCUMENTS = ['QUOTATION', 'PROFORMA_INVOICE', 'SALES_INVOICE', 'DELIVERY_CHALLAN', 'PURCHASE_ORDER'];
export const NARRATIVE_SECTIONS = ['opening', 'about', 'closing'];
/* The fields of each block, as the quotation lays them out. */
const SECTION_FIELDS = {
  opening: ['greetingTitle', 'greeting', 'summary'],
  about: ['aboutTitle', 'about', 'capabilitiesTitle', 'capabilities'],
  closing: ['closing'],
};
const TEXT_FIELDS = ['greetingTitle', 'summary', 'aboutTitle', 'capabilitiesTitle'];
const LIST_FIELDS = ['greeting', 'about', 'capabilities', 'closing'];

/** Never chosen → the quotation only, which is all a profile printed before the choice existed. */
export function printsOn(content, section, kind) {
  const list = content?.printOn?.[section];
  return (Array.isArray(list) ? list : ['QUOTATION']).includes(kind);
}

const listOf = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => String(x ?? '').trim()).filter(Boolean);

/**
 * What a save may store. Pure; exported for the tests.
 * Blank fields are left out (the quotation then uses the standard wording);
 * an unknown document in "print on" is refused rather than silently dropped.
 */
export function cleanNarrative(input) {
  if (input == null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('The document text must be an object.'), { status: 400 });
  const out = {};
  for (const k of TEXT_FIELDS) { const v = String(input[k] ?? '').trim(); if (v) out[k] = v; }
  for (const k of LIST_FIELDS) { const v = listOf(input[k]); if (v.length) out[k] = v; }
  if (input.printOn && typeof input.printOn === 'object') {
    out.printOn = {};
    for (const section of NARRATIVE_SECTIONS) {
      if (input.printOn[section] === undefined) continue;
      const kinds = [...new Set(listOf(input.printOn[section]).map((x) => x.toUpperCase()))];
      const bad = kinds.filter((x) => !NARRATIVE_DOCUMENTS.includes(x));
      if (bad.length) throw Object.assign(new Error(`"${bad.join(', ')}" cannot carry the ${section} text.`), { status: 400 });
      out.printOn[section] = kinds;
    }
  }
  return out;
}

/**
 * The quotation's narrative: plant wording over the defaults, field by field (blank fields fall
 * back), and a block the plant has taken off the quotation left out altogether.
 */
export function quotationContent(plantContent = {}) {
  const out = { ...DEFAULT_QUOTATION_CONTENT };
  for (const [k, v] of Object.entries(plantContent || {})) {
    if (k === 'printOn') continue;
    if (Array.isArray(v) ? v.filter((x) => String(x || '').trim()).length : String(v ?? '').trim()) {
      out[k] = Array.isArray(v) ? v.filter((x) => String(x || '').trim()) : v;
    }
  }
  for (const section of NARRATIVE_SECTIONS) {
    if (printsOn(plantContent, section, 'QUOTATION')) continue;
    for (const f of SECTION_FIELDS[section]) out[f] = Array.isArray(out[f]) ? [] : '';
  }
  return out;
}

/**
 * The blocks another document prints: only what the plant wrote (the standard wording is a
 * quotation's), only the blocks ticked for that document, placeholders filled. A block with
 * nothing in it is null.
 */
export function narrativeFor(plantContent, kind, fill = (t) => t) {
  const c = plantContent || {};
  const f = (t) => fill(String(t));
  const opening = printsOn(c, 'opening', kind) ? { title: c.greetingTitle ? f(c.greetingTitle) : '', paras: [...listOf(c.greeting), ...listOf(c.summary)].map(f) } : null;
  const about = printsOn(c, 'about', kind) ? { title: c.aboutTitle ? f(c.aboutTitle) : '', paras: listOf(c.about).map(f), listTitle: c.capabilitiesTitle ? f(c.capabilitiesTitle).replace(/:$/, '') : '', list: listOf(c.capabilities).map(f) } : null;
  const closing = printsOn(c, 'closing', kind) ? { title: '', paras: listOf(c.closing).map(f) } : null;
  const keep = (b) => (b && (b.paras.length || b.list?.length) ? b : null);
  return { opening: keep(opening), about: keep(about), closing: keep(closing) };
}
