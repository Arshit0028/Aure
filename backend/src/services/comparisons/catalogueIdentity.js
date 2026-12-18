// Catalogue identifiers are text, never SKU numbers, price values or fuzzy tokens.
export function catalogueText(value, max = 120) {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || /[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(value) || value.trim().length > max)
    throw new Error("Catalogue number/make must be literal text within the field length.");
  const t = value.trim();
  return /^(?:-|–|—|n\/?a)$/i.test(t) ? "" : t;
}
export const catalogueKey = v => String(v ?? "").trim().toUpperCase();
export const hasCatalogue = x => Boolean(x?.catalogueNo || x?.catalogueMake);
export function identityOf(x = {}) {
  return { catalogueNo: catalogueText(x.catalogueNo), catalogueMake: catalogueText(x.catalogueMake, 100) };
}
export function identityConflict(item, source) {
  for (const [field, label] of [["catalogueNo", "catalogue number"], ["catalogueMake", "make"]]) {
    if (item?.[field] && source?.[field] && catalogueKey(item[field]) !== catalogueKey(source[field]))
      return `Existing item ${item.sku || item.name || ""} has a different ${label} (${item[field]}).`;
  }
  return "";
}
export function catalogueCandidates(source, items) {
  if (!source?.catalogueNo) return [];
  return items.filter(i => catalogueKey(i.catalogueNo) === catalogueKey(source.catalogueNo)
    && (!source.catalogueMake || !i.catalogueMake || catalogueKey(i.catalogueMake) === catalogueKey(source.catalogueMake)));
}
export function blankIdentityPatch(item, source) {
  const patch = {};
  for (const f of ["catalogueNo", "catalogueMake"]) if (!item[f] && source[f]) patch[f] = source[f];
  return patch;
}
// Excel may have destroyed significant digits, or reinterpreted a code as a date.
export function readCatalogueCell(raw, cell, max = 120) {
  if (cell?.f || cell?.t === "e" || raw instanceof Date)
    return { value: "", review: "Catalogue cell is a formula, date or Excel error. Enter the original text." };
  if (raw == null || raw === "") return { value: "" };
  let value = raw;
  if (typeof raw === "number") {
    const formatted = cell?.w || String(raw);
    if (!Number.isSafeInteger(raw) || raw < 0 || String(raw).length > 15 || !/^\d+$/.test(formatted) || Number(formatted) !== raw)
      return { value: "", review: "Excel converted this catalogue number. Verify the original text (including leading zeros)." };
    value = formatted;
  }
  try { return { value: catalogueText(value, max) }; }
  catch { return { value: "", review: "Catalogue text is invalid or too long. Verify the source." }; }
}
