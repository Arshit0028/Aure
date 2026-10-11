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

/** Plant wording over the defaults, field by field; blank fields fall back. */
export function quotationContent(plantContent = {}) {
  const out = { ...DEFAULT_QUOTATION_CONTENT };
  for (const [k, v] of Object.entries(plantContent || {})) {
    if (Array.isArray(v) ? v.filter((x) => String(x || '').trim()).length : String(v ?? '').trim()) {
      out[k] = Array.isArray(v) ? v.filter((x) => String(x || '').trim()) : v;
    }
  }
  return out;
}
