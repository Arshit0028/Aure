import { loadLetterhead } from './companySettings.js';
import { pickPlant } from './plantDocuments.js';
import { quotationPageList } from './pdf/documentPdf.js';
import { orderedAnnexures, isMergeable } from './annexureService.js';

/**
 * The pages of a quotation PDF a salesperson can pick in the download dialog (round 100).
 *
 *   STANDARD  Cover · About us · Commercial offer · Terms · Technical · attached annexures · Closing
 *   PANEL     Cover · Offer summary · General terms · one bill of material per panel line ·
 *             Technical · attached annexures
 *
 * The commercial offer (the offer summary on the panel layout) is always printed: a quotation
 * without its prices is not a quotation, so the server adds it whatever the request says.
 */

export const REQUIRED = Object.freeze(['commercials']);

export async function pageList(quotation) {
  const lh = await loadLetterhead({ plant: pickPlant(quotation.plant, quotation.owner?.plant), documentLabel: quotation.number });
  const { format, pages } = await quotationPageList(quotation, lh);
  for (const a of orderedAnnexures(quotation)) {
    if (a.includeInPdf === false || !isMergeable(a.mimeType)) continue;
    pages.push({ key: `att:${a._id}`, title: a.name || 'Attached file', kind: 'attachment' });
  }
  return { format, pages: pages.map((p) => ({ ...p, required: REQUIRED.includes(p.key) })) };
}

/**
 * The chosen pages as a Set for the renderers, or null when every page is chosen (the full
 * document — the one archived and e-mailed). Unknown keys are ignored; required pages are added.
 * `requested` is "cover,commercials,bom:…" or an array.
 */
export function resolveSelection(pages, requested) {
  if (requested == null || requested === '') return null;
  const asked = (Array.isArray(requested) ? requested : String(requested).split(','))
    .map((x) => String(x).trim()).filter(Boolean);
  const known = new Set(pages.map((p) => p.key));
  const chosen = new Set(asked.filter((k) => known.has(k)));
  for (const k of REQUIRED) chosen.add(k);
  if (pages.every((p) => chosen.has(p.key))) return null;
  return chosen;
}

export default { pageList, resolveSelection, REQUIRED };
