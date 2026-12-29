import crypto from "node:crypto";
import mongoose from "mongoose";
import { PurchaseComparison } from "../../models/purchaseComparison.js";
import { ITEM_TYPES } from "../../models/masters.js";
import { parseWorkbook, computeTotals, isZeroRateQuote } from "./parseSheet.js";
import { checkItemsHsn, cleanHsn } from "./hsnCheck.js";
import { identityOf, hasCatalogue, identityConflict, catalogueCandidates, blankIdentityPatch, catalogueKey } from "./catalogueIdentity.js";
import { approverNames, cleanHeading, lotHeadingOf, lotGroups, comparisonUnitProblems, MAX_LOT_LENGTH, MAX_APPROVERS, MAX_APPROVER_LENGTH } from "./lotMetadata.js";
import { nextNumber } from "../numberSeries.js";
import { recordAudit } from "../audit.js";
import { withLock } from "../locks.js";
import { withTransaction } from "../../config/db.js";
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
} from "../../utils/errors.js";

/**
 * Purchase comparison sheets — import, edit, award, approve, order.
 *
 *   import   the Excel comparative sheets are read (parseSheet.js) and shown before anything is
 *            saved: each supplier matched to the Supplier master or entered as new, each line matched
 *            to the Item Master or entered as a new item (name, unit, group, GST). On import the new
 *            suppliers and items are created — once, however many sheets name them — and each sheet
 *            becomes a comparison (DRAFT), with the file kept as its source
 *   edit     until the award is approved: rates, quantities, terms, lines, suppliers and the item and
 *            supplier behind each, every change in the history
 *   award    Purchase picks the supplier (a reason when it is not L1) and submits; the purchase manager
 *            (purchase.approve, someone other than the submitter) approves — the supplier is then
 *            approved for every item at its quoted rate (Item.approvedSuppliers) — or returns it
 *   order    an awarded comparison raises one purchase order to the awarded supplier, once
 *
 * The same sheet of the same file is not imported twice while its comparison is live.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? "");
const isId = (v) => mongoose.isValidObjectId(S(v));
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 500) =>
  v == null
    ? ""
    : String(v)
        .replace(/[\u0000-\u001f‪-‮]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
const has = (u, p) => Boolean(u?.permissionSet?.has?.(p));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const readLotHeading = (raw) => {
  if (raw != null && typeof raw !== "string") throw badRequest("A lot heading must be text.");
  const heading = cleanHeading(raw);
  if (heading.length > MAX_LOT_LENGTH) throw badRequest(`Lot headings must be at most ${MAX_LOT_LENGTH} characters.`);
  return heading || undefined;
};
function readApprovers(raw) {
  if (raw != null && typeof raw !== "string" && (!Array.isArray(raw) || raw.some(x => typeof x !== "string"))) throw badRequest("Approver names must be text.");
  const names = approverNames(raw);
  if (names.length > MAX_APPROVERS || names.some(n => n.length > MAX_APPROVER_LENGTH)) throw badRequest(`Enter up to ${MAX_APPROVERS} approver names, each at most ${MAX_APPROVER_LENGTH} characters.`);
  return names;
}
const sheetApprovers = c => approverNames(c.approvedByNames ?? c.approvedByName);
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/* ------------------------------------------------------------------------ *
 * Matching (pure, tested)
 * ------------------------------------------------------------------------ */

const NOISE = new Set([
  "m/s",
  "ms",
  "the",
  "pvt",
  "private",
  "ltd",
  "limited",
  "llp",
  "co",
  "company",
  "corp",
  "corporation",
  "inc",
  "and",
]);
/** A name reduced for comparing: case, punctuation and company suffixes ignored. */
export function normName(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/^\s*m\s*\/\s*s\b\.?/, " ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !NOISE.has(w))
    .join(" ");
}
const tokens = (s) =>
  new Set(
    normName(s)
      .split(" ")
      .filter((w) => w.length >= 2),
  );
/** Dice similarity of two names' words, 0..1. */
export function similarity(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let both = 0;
  for (const w of A) if (B.has(w)) both += 1;
  return (2 * both) / (A.size + B.size);
}

/**
 * Pure: the master record a sheet's name points at. Exact (same name once case, punctuation and
 * "Pvt Ltd" are ignored), else the closest by words; `sure` is the score taken without asking.
 */
export function matchName(
  name,
  candidates = [],
  {
    label = (c) => c.name,
    extra = () => false,
    threshold = 0.5,
    sure = 0.92,
  } = {},
) {
  const n = normName(name);
  if (!n) return { best: null, how: null, suggestions: [] };
  const exact =
    candidates.find((c) => normName(label(c)) === n) ||
    candidates.find((c) => extra(c, name));
  const scored = candidates
    .map((c) => ({ c, score: similarity(name, label(c)) }))
    .filter((x) => x.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (exact) return { best: exact, how: "EXACT", suggestions: scored };
  if (scored[0]?.score >= sure)
    return { best: scored[0].c, how: "SIMILAR", suggestions: scored };
  return { best: null, how: null, suggestions: scored };
}

const UOM_ALIASES = [
  [
    "NOS",
    "NO",
    "NO.",
    "NOS.",
    "PCS",
    "PC",
    "EA",
    "EACH",
    "NUMBER",
    "NUMBERS",
    "UNIT",
    "UNITS",
    "PIECE",
    "PIECES",
  ],
  ["MTR", "M", "MTRS", "METER", "METRE", "METERS", "METRES", "RMT"],
  ["KG", "KGS", "KILOGRAM", "KILOGRAMS"],
  ["SET", "SETS"],
  ["LTR", "L", "LITRE", "LITER", "LTRS"],
  ["PAIR", "PAIRS", "PR"],
  ["BOX", "BOXES"],
  ["ROLL", "ROLLS"],
  ["LOT", "LOTS"],
];
/** Pure: the Uom a sheet's unit means (NOS ≈ NO ≈ PCS …), or null. */
export function uomFor(code, uoms = []) {
  const c = String(code || "")
    .trim()
    .toUpperCase();
  if (!c) return null;
  const direct = uoms.find((u) => String(u.code).toUpperCase() === c);
  if (direct) return direct;
  const group = UOM_ALIASES.find((g) => g.includes(c));
  return group
    ? uoms.find((u) => group.includes(String(u.code).toUpperCase())) || null
    : null;
}

/** Pure: a GST tax for the rate (18 → the 18 % GST tax). */
export const taxFor = (pct, taxes = []) =>
  pct == null
    ? null
    : taxes.find((t) => Number(t.rate) === Number(pct) && t.type !== "NONE") ||
      null;

const keyOf = (fileHash, sheetName) => `${fileHash}:${sheetName}`;

/**
 * Pure: the content of a sheet as read — suppliers' names, each line's description and quantity and
 * every rate. The same comparison saved again (another file, the same figures) has the same key; a
 * changed rate or quantity makes a new one. Tested.
 */
export function contentKeyOf(sheet = {}) {
  const vendors = (sheet.vendors || []).map((v) => normName(v.name));
  const lines = (sheet.lines || []).map((l) => [
    normName(l.description),
    Number(l.quantity) || 0,
    ...(sheet.vendors || []).map((v) => {
      const q = (l.quotes || []).find((x) => x.vendor === v.key);
      return q?.rate != null && q.rate !== "" ? Number(q.rate) : null;
    }),
  ]);
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ vendors, lines }))
    .digest("hex");
}

/** Live (not cancelled) comparisons already holding one of these sheets, by file or by content. */
async function alreadyImported(pairs) {
  if (!pairs.length) return [];
  return PurchaseComparison.find({
    status: { $ne: "CANCELLED" },
    deletedAt: null,
    $or: [
      { "source.importKey": { $in: pairs.map((p) => p.importKey) } },
      { "source.contentKey": { $in: pairs.map((p) => p.contentKey) } },
    ],
  })
    .select(
      "number status source.importKey source.contentKey source.fileName source.sheetName",
    )
    .lean();
}
const matchOf = (live, p) =>
  live.find(
    (c) =>
      c.source?.importKey === p.importKey ||
      c.source?.contentKey === p.contentKey,
  ) || null;

/* ------------------------------------------------------------------------ *
 * Import: preview, then commit
 * ------------------------------------------------------------------------ */

async function masters() {
  const [suppliers, items, uoms, taxes, groups] = await Promise.all([
    M("Supplier")
      .find({ isActive: { $ne: false } })
      .select("code name gstin city contactPerson phone email paymentTerms")
      .lean(),
    M("Item")
      .find({ isProduct: { $ne: true }, isActive: { $ne: false } })
      .select("sku name uom materialGroup tax hsnSac type catalogueNo catalogueMake")
      .populate("uom", "code")
      .lean(),
    M("Uom").find({}).select("code name").sort({ code: 1 }).lean(),
    M("Tax").find({}).select("code name rate type").sort({ rate: 1 }).lean(),
    M("MaterialGroup")
      .find({ isActive: { $ne: false } })
      .select("code name codePrefix")
      .sort({ sortOrder: 1, code: 1 })
      .lean(),
  ]);
  return { suppliers, items, uoms, taxes, groups };
}

/** The masters the comparison screens choose from (Purchase may not hold inventory.read). */
export async function reference() {
  const m = await masters();
  return {
    suppliers: m.suppliers
      .map((x) => ({
        _id: x._id,
        code: x.code,
        name: x.name,
        city: x.city || null,
        gstin: x.gstin || null,
      }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    uoms: m.uoms,
    taxes: m.taxes,
    groups: m.groups,
    itemTypes: ITEM_TYPES,
  };
}

const skuIn = (item, text) =>
  item.sku &&
  new RegExp(
    `(^|[^A-Z0-9-])${String(item.sku).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Z0-9-])`,
    "i",
  ).test(String(text || ""));

// All candidates are already scoped by the Item model to the active plant.
const sameUnit = (item, id) => S(item.uom?._id || item.uom) === S(id);
const readIdentity = (raw, where) => {
  try { return identityOf(raw); } catch (e) { throw badRequest(`${where}: ${e.message}`); }
};
function catalogueMatch(line, items, uom) {
  const byCode = catalogueCandidates(line, items);
  const exactName = items.filter(x => normName(x.name) === normName(line.description) || skuIn(x, line.description));
  const pool = byCode.length ? byCode : exactName;
  // Without a verified manufacturer, a code alone is insufficient across unrelated descriptions.
  const confirmedIdentity = candidate => exactName.includes(candidate) || (line.catalogueNo && line.catalogueMake && candidate.catalogueMake && catalogueKey(candidate.catalogueNo) === catalogueKey(line.catalogueNo) && catalogueKey(candidate.catalogueMake) === catalogueKey(line.catalogueMake));
  const best = pool.length === 1 && (!byCode.length || !exactName.length || exactName.every(x => S(x._id) === S(pool[0]._id))) && confirmedIdentity(pool[0]) && !identityConflict(pool[0], line) && sameUnit(pool[0], uom?._id) ? pool[0] : null;
  return { best, how: best ? "EXACT" : null, suggestions: pool.slice(0, 5).map(c => ({ c, score: 100 })),
    review: !best && pool.length ? "Catalogue identity or unit is ambiguous/conflicting. Select the correct item; do not overwrite the master." : "" };
}
function assertCatalogueMatch(item, source, items, uom, where) {
  if (!hasCatalogue(source)) return;
  const problem = identityConflict(item, source);
  if (problem) throw conflict(`${where}: ${problem} Choose the correct item.`);
  if (!sameUnit(item, uom)) throw conflict(`${where}: catalogue item unit differs from the sheet. Verify the unit.`);
  const peers = catalogueCandidates({ ...source, catalogueMake: source.catalogueMake || item.catalogueMake }, items)
    .filter(x => S(x._id) !== S(item._id));
  if (peers.length) throw conflict(`${where}: catalogue number also belongs to ${peers.map(x => x.sku).join(", ")}. Resolve the Item Master ambiguity first.`);
}
function sourceIdentity(line, source, where) {
  const id = readIdentity({
    catalogueNo: line.catalogueNo ?? source?.catalogueNo,
    catalogueMake: line.catalogueMake ?? source?.catalogueMake,
  }, where);
  if ((source?.catalogueReview || (source?.catalogueNo && catalogueKey(source.catalogueNo) !== catalogueKey(id.catalogueNo)) ||
    (source?.catalogueMake && catalogueKey(source.catalogueMake) !== catalogueKey(id.catalogueMake))) && line.catalogueReviewed !== true)
    throw badRequest(`${where}: verify the catalogue fields against the original workbook.`);
  return id;
}

/** What importing the file would do, sheet by sheet. Nothing is written. */
export async function previewImport({ buffer, fileName }) {
  if (!buffer?.length)
    throw badRequest("Attach the comparison workbook (.xlsx).");
  const { sheets, skipped } = parseWorkbook(buffer);
  if (!sheets.length)
    throw badRequest(
      `No comparison found in ${fileName || "the file"}: ${skipped.map((s) => `${s.sheetName} — ${s.reason}`).join("; ") || "it has no sheets"}.`,
    );
  const fileHash = crypto.createHash("sha256").update(buffer).digest("hex");
  const m = await masters();
  const keys = sheets.map((s) => ({
    importKey: keyOf(fileHash, s.sheetName),
    contentKey: contentKeyOf(s),
  }));
  const live = await alreadyImported(keys);
  const out = sheets.map((s) => {
    const totals = computeTotals(s);
    const tax = taxFor(s.gstPct, m.taxes);
    return {
      ...s,
      importKey: keyOf(fileHash, s.sheetName),
      alreadyImported: (() => {
        const c = matchOf(live, keys[sheets.indexOf(s)]);
        return c
          ? {
              _id: c._id,
              number: c.number,
              status: c.status,
              fileName: c.source?.fileName || null,
              sheetName: c.source?.sheetName || null,
            }
          : null;
      })(),
      totals,
      vendors: s.vendors.map((v) => {
        const hit = matchName(v.name, m.suppliers);
        return {
          ...v,
          action: hit.best ? "EXISTING" : "NEW",
          supplier: hit.best?._id || null,
          match: hit.best
            ? {
                _id: hit.best._id,
                code: hit.best.code,
                name: hit.best.name,
                how: hit.how,
              }
            : null,
          suggestions: hit.suggestions.map((x) => ({
            _id: x.c._id,
            code: x.c.code,
            name: x.c.name,
            city: x.c.city || null,
            score: Math.round(x.score * 100),
          })),
          newSupplier: {
            name: v.name,
            contactPerson: v.contactPerson || "",
            city: v.location || "",
            phone: "",
            email: "",
            gstin: "",
            paymentTerms: v.paymentTerms || "",
            deliveryLeadTime: v.delivery || "",
          },
        };
      }),
      lines: s.lines.map((l) => {
        const uom = uomFor(l.uom, m.uoms);
        const hit = hasCatalogue(l) || l.catalogueReview ? catalogueMatch(l, m.items, uom) : matchName(l.description, m.items, {
          extra: (c, name) => skuIn(c, name),
          threshold: 0.55,
        });
        return {
          ...l,
          catalogueConflict: hit.review || undefined,
          saveCatalogue: Boolean(hit.best && !l.catalogueReview && hasCatalogue(l) && Object.keys(blankIdentityPatch(hit.best, l)).length),
          action: hit.best || hit.review ? "EXISTING" : "NEW",
          item: hit.best?._id || null,
          match: hit.best
            ? {
                _id: hit.best._id,
                sku: hit.best.sku,
                name: hit.best.name,
                uom: hit.best.uom?.code || null,
                hsnSac: hit.best.hsnSac || null,
                catalogueNo: hit.best.catalogueNo,
                catalogueMake: hit.best.catalogueMake,
                how: hit.how,
              }
            : null,
          suggestions: hit.suggestions.map((x) => ({
            _id: x.c._id,
            sku: x.c.sku,
            name: x.c.name,
            hsnSac: x.c.hsnSac || null,
            catalogueNo: x.c.catalogueNo,
            catalogueMake: x.c.catalogueMake,
            score: Math.round(x.score * 100),
          })),
          newItem: {
            name: l.description.slice(0, 200),
            uom: uom?._id || null,
            type: "RAW",
            materialGroup: null,
            tax: tax?._id || null,
            hsnSac: l.sheetHsn || "",
          },
        };
      }),
    };
  });

  /* Automatically verify / suggest HSN codes via Groq AI for all uploaded lines (non-blocking). */
  const hsnInput = [];
  out.forEach((sheet, si) => {
    sheet.lines.forEach((line, li) => {
      hsnInput.push({
        key: `${si}:${li}`,
        description: line.description,
        catalogueNo: line.catalogueNo || line.match?.catalogueNo || "",
        catalogueMake: line.catalogueMake || line.match?.catalogueMake || "",
        uom: line.uom,
        currentHsn: line.match?.hsnSac || "",
        sheetHsn: line.sheetHsn || "",
      });
    });
  });
  let hsnSummary = { enabled: false, model: null, checked: 0, verified: 0, suggested: 0, mismatches: 0, unchecked: hsnInput.length, cached: 0, error: null };
  try {
    const hsnOut = await checkItemsHsn(hsnInput);
    hsnSummary = hsnOut.summary;
    out.forEach((sheet, si) => {
      sheet.lines.forEach((line, li) => {
        const check = hsnOut.results.get(`${si}:${li}`);
        if (!check) return;
        line.hsnCheck = check;
        const suggested = cleanHsn(check.suggestedHsn);
        if (suggested && !line.newItem.hsnSac) {
          line.newItem.hsnSac = suggested;
        }
        if (line.match && !line.match.hsnSac && suggested) {
          line.saveHsn = true;
          line.hsnSac = suggested;
        }
      });
    });
  } catch (e) {
    hsnSummary = { ...hsnSummary, enabled: true, error: e?.message || "Groq AI HSN check temporarily unavailable." };
  }

  return {
    fileName: fileName || null,
    fileHash,
    sheets: out,
    skipped,
    hsnSummary,
    reference: {
      uoms: m.uoms,
      taxes: m.taxes,
      groups: m.groups,
      itemTypes: ITEM_TYPES,
    },
  };
}

function readSupplierDraft(raw = {}, where) {
  const name = txt(raw.name, 200);
  if (name.length < 2)
    throw badRequest(`${where}: the new supplier needs a name.`);
  return {
    name,
    contactPerson: txt(raw.contactPerson, 120) || undefined,
    phone: txt(raw.phone, 40) || undefined,
    email: txt(raw.email, 120) || undefined,
    gstin: txt(raw.gstin, 20).toUpperCase() || undefined,
    city: txt(raw.city, 80) || undefined,
    state: txt(raw.state, 80) || undefined,
    billingAddress: txt(raw.billingAddress, 500) || undefined,
    paymentTerms: txt(raw.paymentTerms, 120) || undefined,
    deliveryLeadTime: txt(raw.deliveryLeadTime, 120) || undefined,
  };
}

async function readItemDraft(raw = {}, defaults = {}, ref, where) {
  const name = txt(raw.name, 300);
  if (name.length < 2) throw badRequest(`${where}: the new item needs a name.`);
  const uomId = S(raw.uom || defaults.uom);
  const uom =
    ref.uoms.find((u) => S(u._id) === uomId) || uomFor(raw.uom, ref.uoms);
  if (!uom) throw badRequest(`${where}: choose the unit of the new item.`);
  const groupId = S(raw.materialGroup || defaults.materialGroup);
  const group = ref.groups.find((g) => S(g._id) === groupId);
  if (!group)
    throw badRequest(
      `${where}: choose the material group of the new item — its code is made from the group (e.g. RM-ELE-0001).`,
    );
  const type = String(raw.type || defaults.type || "RAW").toUpperCase();
  if (!ITEM_TYPES.includes(type))
    throw badRequest(
      `${where}: item type must be one of ${ITEM_TYPES.join(", ")}.`,
    );
  const taxId = S(raw.tax || defaults.tax);
  const tax = taxId ? ref.taxes.find((t) => S(t._id) === taxId) : null;
  if (taxId && !tax) throw badRequest(`${where}: that GST rate was not found.`);
  const rawHsn = txt(raw.hsnSac || defaults.hsnSac, 16);
  const hsnSac = cleanHsn(rawHsn) || rawHsn.slice(0, 12) || undefined;
  return {
    name,
    uom: uom._id,
    materialGroup: group._id,
    type,
    tax: tax?._id,
    hsnSac,
    description: txt(raw.description, 1000) || undefined,
  };
}

function readQuotes(quotes, keys, where) {
  return (Array.isArray(quotes) ? quotes : [])
    .filter((q) => keys.has(String(q.vendor)))
    .map((q) => {
      const n = (v) => (v === "" || v == null ? undefined : Number(v));
      const out = {
        vendor: String(q.vendor),
        ...(q.offer ? {offer: txt(q.offer,260)} : {}),
        listPrice: n(q.listPrice),
        rate: n(q.rate),
        total: n(q.total),
      };
      if (q.included === true && out.rate === 0) {
        if (!out.offer || !/\bINCLUDED\b/i.test(out.offer) || out.total)
          throw badRequest(where + ': check the included item against the supplier offer.');
        out.included = true;
      }
      for (const k of ["listPrice", "rate", "total"])
        if (out[k] !== undefined && !(out[k] >= 0 && Number.isFinite(out[k])))
          throw badRequest(
            `${where}: ${k === "listPrice" ? "LP" : k} must be a number of zero or more.`,
          );
      return out;
    });
}

/**
 * Imports the sheets the buyer kept, as edited on the preview. Every sheet is checked before
 * anything is written; then, in one transaction, the new suppliers and items are created (once per
 * name across the file) and each sheet becomes a DRAFT comparison with the file as its source.
 */
export async function commitImport({ buffer, fileName, payload, actor }) {
  if (!buffer?.length)
    throw badRequest(
      "Attach the comparison workbook (.xlsx) again with the import.",
    );
  const chosen = (Array.isArray(payload?.sheets) ? payload.sheets : []).filter(
    (s) => s && s.include !== false,
  );
  if (!chosen.length) throw badRequest("Choose at least one sheet to import.");
  const fileHash = crypto.createHash("sha256").update(buffer).digest("hex");
  const parsed = new Map(
    parseWorkbook(buffer).sheets.map((s) => [s.sheetName, s]),
  );
  const parsedNames = new Set(parsed.keys());
  return withLock("import:comparison:catalogue", async () => {
    const ref = await masters();
    /* The same sheet — this file, or another copy with the same figures — is imported once while it is live. */
    const keys = chosen.map((s) => ({
      sheetName: s.sheetName,
      importKey: keyOf(fileHash, s.sheetName),
      contentKey: parsed.has(s.sheetName)
        ? contentKeyOf(parsed.get(s.sheetName))
        : null,
    }));
    const live = await alreadyImported(keys.filter((k) => k.contentKey));
    const dup = keys
      .map((k) => ({ k, c: matchOf(live, k) }))
      .filter((x) => x.c);
    if (dup.length)
      throw conflict(
        `Already imported: ${dup.map(({ k, c }) => `"${k.sheetName}" as ${c.number}${c.source?.importKey === k.importKey ? "" : ` (the same figures, from ${c.source?.fileName || "another file"})`}`).join(", ")}. Open it to edit, or cancel it to import the sheet again.`,
        { comparisons: dup.map((x) => x.c.number) },
      );

    /* Check everything first. */
    const plans = [];
    for (const s of chosen) {
      const where = `Sheet "${s.sheetName}"`;
      readApprovers(s.approvedByNames ?? s.approvedBy ?? parsed.get(s.sheetName)?.approvedByNames);
      if (!parsedNames.has(s.sheetName))
        throw badRequest(`${where} is not in this file.`);
      const vendors = (Array.isArray(s.vendors) ? s.vendors : []).filter(
        (v) => v.action !== "SKIP",
      );
      if (!vendors.length)
        throw badRequest(`${where}: keep at least one supplier.`);
      const keys = new Set(vendors.map((v) => String(v.key)));
      const vPlans = [];
      for (const v of vendors) {
        const w = `${where}, supplier "${txt(v.name, 80) || v.key}"`;
        if (v.action === "EXISTING") {
          const sup = ref.suppliers.find((x) => S(x._id) === S(v.supplier));
          if (!sup)
            throw badRequest(
              `${w}: choose the supplier from the master, or enter it as a new supplier.`,
            );
          vPlans.push({ v, supplier: sup });
        } else if (v.action === "NEW") {
          const draft = readSupplierDraft(v.newSupplier || { name: v.name }, w);
          const { normaliseSupplier, stateCodeOf } =
            await import("../supplierIngest.js");
          normaliseSupplier(draft);
          if (!draft.stateCode && draft.state)
            draft.stateCode = stateCodeOf(draft.state) || undefined;
          vPlans.push({ v, draft });
        } else
          throw badRequest(
            `${w}: choose an existing supplier, a new one, or leave it out.`,
          );
      }
      const lines = (Array.isArray(s.lines) ? s.lines : []).filter(
        (l) => l.action !== "SKIP",
      );
      if (!lines.length) throw badRequest(`${where}: keep at least one line.`);
      const lPlans = [];
      const sourceLines = parsed.get(s.sheetName).lines;
      const hasSourceCatalogue = sourceLines.some(x => hasCatalogue(x) || x.catalogueReview);
      const seenRows = new Set();
      for (const [i, l] of lines.entries()) {
        const w = `${where}, line ${l.sno || i + 1} ("${txt(l.description, 40)}")`;
        readLotHeading(l.lotHeading);
        const source = sourceLines.find(x => x.row === l.row);
        if (hasSourceCatalogue && (!source || seenRows.has(l.row)))
          throw badRequest(`${w}: re-read the workbook to preserve the catalogue source row.`);
        seenRows.add(l.row);
        const identity = sourceIdentity(l, source, w);
        const unit = uomFor(l.uom, ref.uoms)?._id;
        const quantity = Number(l.quantity);
        if (!(quantity > 0)) throw badRequest(`${w}: give the quantity.`);
        const quotes = readQuotes(l.quotes, keys, w);
        if (l.action === "EXISTING") {
          const item = ref.items.find((x) => S(x._id) === S(l.item));
          if (!item)
            throw badRequest(
              `${w}: choose the item from the Item Master, or enter it as a new item.`,
            );
          assertCatalogueMatch(item, identity, ref.items, unit, w);
          lPlans.push({ l, quantity, quotes, item, identity, unit, where: w });
        } else if (l.action === "NEW") {
          lPlans.push({
            l,
            quantity,
            quotes,
            identity, unit, where: w,
            draft: await readItemDraft(
              l.newItem || { name: l.description },
              s.defaults || {},
              ref,
              w,
            ),
          });
        } else
          throw badRequest(
            `${w}: choose an existing item, a new item, or leave the line out.`,
          );
      }
      plans.push({ s, vPlans, lPlans });
    }

    /* The source file, once. */
    const { store } = await import("../salesFiles.js");
    const asset = await store({
      buffer,
      filename: fileName || "comparison.xlsx",
      mimeType: XLSX_MIME,
      size: buffer.length,
      category: "purchase",
      folder: "comparisons",
      uploadedBy: actor?._id,
      user: actor,
    }).catch((e) => {
      console.warn(`[comparisons] source file not stored: ${e.message}`);
      return null;
    });

    const created = {
      suppliers: [],
      items: [],
      comparisons: [],
      approvals: { added: 0, refreshed: 0 },
      catalogueUpdates: [],
      hsnUpdates: [],
    };
    const reused = { suppliers: [], items: [] };
    // Preserve original choices if MongoDB retries a transaction.
    for (const p of plans) {
      for (const lp of p.lPlans) lp.originalItem = lp.item;
      for (const vp of p.vPlans) vp.originalSupplier = vp.supplier;
    }
    await withTransaction(async (session) => {
      created.catalogueUpdates.length = 0;
      created.hsnUpdates.length = 0;
      for (const p of plans) {
        for (const lp of p.lPlans) { lp.item = lp.originalItem; lp.created = false; }
        for (const vp of p.vPlans) { vp.supplier = vp.originalSupplier; vp.created = false; }
      }
      created.suppliers.length = 0;
      created.items.length = 0;
      created.comparisons.length = 0;
      reused.suppliers.length = 0;
      reused.items.length = 0;
      created.approvals = { added: 0, refreshed: 0 };
      const opt = session ? { session } : {};
      const { codeSeries } = await import("../supplierIngest.js");
      const { nextItemCode } = await import("../itemCodes.js");
      const allCodes = (
        await M("Supplier")
          .find({})
          .select("code")
          .session(session || null)
          .lean()
      ).map((x) => x.code);
      const nextCode = codeSeries([], allCodes);
      const supByName = new Map();
      const itemByName = new Map();
      const currentItems = await M("Item").find({ isProduct: { $ne: true } })
        .select("sku name uom catalogueNo catalogueMake hsnSac isActive").session(session || null).lean();
      const identityByItem = new Map();
      for (const p of plans) {
        for (const vp of p.vPlans) {
          if (vp.supplier) continue;
          const k = normName(vp.draft.name);
          if (supByName.has(k)) {
            vp.supplier = supByName.get(k);
            continue;
          }
          /* The same party already on the master (by GSTIN, or by name): used, not added again. */
          const twin =
            (vp.draft.gstin
              ? await M("Supplier")
                  .findOne({ gstin: vp.draft.gstin })
                  .session(session || null)
                  .select("code name")
                  .lean()
              : null) || ref.suppliers.find((x) => normName(x.name) === k);
          if (twin) {
            vp.supplier = twin;
            supByName.set(k, twin);
            reused.suppliers.push({
              _id: twin._id,
              code: twin.code,
              name: twin.name,
            });
            continue;
          }
          const [doc] = await M("Supplier").create(
            [
              {
                ...vp.draft,
                code: nextCode(),
                isActive: true,
                createdBy: actor?._id,
                notes: `Created from comparison sheet "${p.s.sheetName}" of ${fileName || "the import"}`,
              },
            ],
            opt,
          );
          vp.supplier = doc.toObject();
          vp.created = true;
          supByName.set(k, vp.supplier);
          created.suppliers.push({
            _id: doc._id,
            code: doc.code,
            name: doc.name,
          });
        }
        for (const lp of p.lPlans) {
          const { identity, where } = lp;
          const k = normName(lp.draft?.name);
          if (lp.item) {
            lp.item = currentItems.find(x => x.isActive !== false && S(x._id) === S(lp.item._id));
            if (!lp.item) throw conflict(`${where}: selected item is no longer available.`);
          } else {
            const byName = currentItems.filter(x => x.isActive !== false && normName(x.name) === k);
            const byCode = catalogueCandidates(identity, currentItems);
            if (hasCatalogue(identity) && (byCode.length > 1 || byName.length > 1 || (byCode.length && byName.length && S(byCode[0]._id) !== S(byName[0]._id))))
              throw conflict(`${where}: multiple existing item identities. Choose the correct master record.`);
            const twin = byCode[0] || itemByName.get(k) || byName[0];
            if (twin) {
              if (twin.isActive === false) throw conflict(`${where}: catalogue item ${twin.sku} is inactive. Review it in the Item Master.`);
              // An existing blank catalogue field is not permission to silently attach a new number.
              if (hasCatalogue(identity) && (Object.keys(blankIdentityPatch(twin, identity)).length || (normName(twin.name) !== k && !(identity.catalogueNo && identity.catalogueMake && twin.catalogueMake && catalogueKey(twin.catalogueMake) === catalogueKey(identity.catalogueMake)))))
                throw conflict(`${where}: ${twin.sku} already exists. Select it and confirm any blank catalogue fields to fill.`);
              lp.item = twin;
              reused.items.push({ _id: twin._id, sku: twin.sku, name: twin.name });
            }
          }
          if (lp.item) {
            assertCatalogueMatch(lp.item, identity, currentItems, lp.unit, where);
            const previous = identityByItem.get(S(lp.item._id)) || {};
            if (identityConflict(previous, identity)) throw conflict(`${where}: conflicting catalogue identity for the same item in this import.`);
            identityByItem.set(S(lp.item._id), { ...previous, ...Object.fromEntries(Object.entries(identity).filter(([, v]) => v)) });
            const patch = lp.l.saveCatalogue === true ? blankIdentityPatch(lp.item, identity) : {};
            if (Object.keys(patch).length) {
              const filter = { _id: lp.item._id, $and: Object.keys(patch).map(f => ({ $or: [{ [f]: { $exists: false } }, { [f]: null }, { [f]: "" }] })) };
              const result = await M("Item").updateOne(filter, { $set: { ...patch, updatedBy: actor?._id } }, { ...opt, runValidators: true });
              if (result.matchedCount !== 1) throw conflict(`${where}: catalogue fields changed; re-read the workbook.`);
              Object.assign(lp.item, patch);
              created.catalogueUpdates.push({ _id: lp.item._id, sku: lp.item.sku, ...patch });
            }
            const nextHsn = lp.l.saveHsn === true && !lp.item.hsnSac ? cleanHsn(lp.l.hsnSac) : "";
            if (nextHsn) {
              const hsnRes = await M("Item").updateOne(
                { _id: lp.item._id, $or: [{ hsnSac: { $exists: false } }, { hsnSac: null }, { hsnSac: "" }] },
                { $set: { hsnSac: nextHsn, updatedBy: actor?._id } },
                { ...opt, runValidators: true },
              );
              if (hsnRes.modifiedCount === 1) {
                lp.item.hsnSac = nextHsn;
                created.hsnUpdates.push({ _id: lp.item._id, sku: lp.item.sku, hsnSac: nextHsn });
              }
            }
            continue;
          }
          if (hasCatalogue(identity) && !sameUnit({uom: lp.draft.uom}, lp.unit))
            throw conflict(`${where}: new catalogue item unit differs from the sheet.`);
          const sku = await nextItemCode(lp.draft.materialGroup);
          const [doc] = await M("Item").create(
            [
              {
                ...lp.draft,
                ...Object.fromEntries(Object.entries(identity).filter(([, v]) => v)),
                sku,
                isProduct: false,
                isActive: true,
                createdBy: actor?._id,
                notes: `Created from comparison sheet "${p.s.sheetName}" of ${fileName || "the import"} — complete HSN, GST and stock settings in the Item Master`,
              },
            ],
            opt,
          );
          lp.item = doc.toObject();
          lp.created = true;
          itemByName.set(k, lp.item);
          currentItems.push(lp.item);
          identityByItem.set(S(lp.item._id), identity);
          created.items.push({ _id: doc._id, sku: doc.sku, name: doc.name });
        }
        const s = p.s;
        const vendors = p.vPlans.map(({ v, supplier, created: c }) => ({
          key: String(v.key),
          name: txt(v.name, 200) || supplier.name,
          supplier: supplier._id,
          supplierCode: supplier.code,
          supplierName: supplier.name,
          supplierCreated: Boolean(c),
          location: txt(v.location, 120) || undefined,
          contactPerson: txt(v.contactPerson, 120) || undefined,
          capacity: txt(v.capacity, 120) || undefined,
          gstPct:
            v.gstPct == null || v.gstPct === ""
              ? (s.gstPct ?? undefined)
              : Number(v.gstPct),
          freight: txt(v.freight, 120) || undefined,
          delivery: txt(v.delivery, 120) || undefined,
          warranty: txt(v.warranty, 120) || undefined,
          paymentTerms: txt(v.paymentTerms, 200) || undefined,
          sheetBasicTotal: v.sheetBasicTotal ?? undefined,
          sheetGst: v.sheetGst ?? undefined,
          sheetGrandTotal: v.sheetGrandTotal ?? undefined,
        }));
        const lines = p.lPlans.map(
          ({ l, quantity, quotes, item, identity, created: c }) => ({
            ...Object.fromEntries(Object.entries(identity).filter(([, v]) => v)),
            ...(Number.isInteger(l.row) ? { sourceRow: l.row } : {}),
            sno: txt(l.sno, 10) || undefined,
            lotHeading: readLotHeading(l.lotHeading),
            description: txt(l.description, 500),
            quantity,
            uom: txt(l.uom, 20).toUpperCase() || "NOS",
            item: item._id,
            itemSku: item.sku,
            itemName: item.name,
            itemCreated: Boolean(c),
            quotes,
          }),
        );
        const now = new Date();
        const [cmp] = await PurchaseComparison.create(
          [
            {
              number: await nextNumber("PurchaseComparison"),
              title: txt(s.title, 200) || s.sheetName,
              sheetDate: s.date ? new Date(s.date) : undefined,
              status: "DRAFT",
              gstPct:
                s.gstPct == null || s.gstPct === ""
                  ? undefined
                  : Number(s.gstPct),
              vendors,
              lines,
              notes: txt(s.notes, 2000) || undefined,
              preparedByName: txt(s.preparedBy, 120) || undefined,
              approvedByNames: readApprovers(s.approvedByNames ?? s.approvedBy ?? parsed.get(s.sheetName)?.approvedByNames),
              approvedByName: readApprovers(s.approvedByNames ?? s.approvedBy ?? parsed.get(s.sheetName)?.approvedByNames)[0] || undefined,
              source: {
                fileName: fileName || undefined,
                sheetName: s.sheetName,
                file: asset?._id,
                importKey: keyOf(fileHash, s.sheetName),
                contentKey: contentKeyOf(parsed.get(s.sheetName)),
                importedAt: now,
                importedBy: actor?._id,
                importedByName: nameOf(actor),
              },
              owner: actor?._id,
              createdBy: actor?._id,
              history: [
                {
                  at: now,
                  by: actor?._id,
                  byName: nameOf(actor),
                  action: "IMPORTED",
                  note: `From ${fileName || "the workbook"}, sheet "${s.sheetName}": ${vendors.length} supplier(s), ${lines.length} line(s)`,
                },
              ],
            },
          ],
          opt,
        );
        /* Every supplier that quoted an item is approved for it — no mapping by hand (round 66). */
        const ap = await approveQuotingSuppliers(cmp, { actor, session });
        created.approvals.added += ap.added;
        created.approvals.refreshed += ap.refreshed;
        created.comparisons.push({
          _id: cmp._id,
          number: cmp.number,
          title: cmp.title,
          sheetName: s.sheetName,
          approvalsAdded: ap.added,
        });
      }
    });
    for (const x of created.suppliers)
      await recordAudit({
        action: "CREATE",
        module: "purchase",
        entityType: "Supplier",
        entityId: x._id,
        entityNumber: x.code,
        actor,
        message: `Supplier ${x.name} created from a comparison sheet import (${fileName || "workbook"})`,
      }).catch(() => {});
    for (const x of created.items)
      await recordAudit({
        action: "CREATE",
        module: "inventory",
        entityType: "Item",
        entityId: x._id,
        entityNumber: x.sku,
        actor,
        message: `Item ${x.name} created from a comparison sheet import (${fileName || "workbook"})`,
      }).catch(() => {});
    for (const x of created.catalogueUpdates)
      await recordAudit({ action: "UPDATE", module: "inventory", entityType: "Item", entityId: x._id, entityNumber: x.sku, actor,
        message: `Filled blank catalogue fields from comparison import (${fileName || "workbook"}): ${x.catalogueNo || ""} ${x.catalogueMake || ""}` }).catch(() => {});
    for (const x of created.hsnUpdates)
      await recordAudit({ action: "UPDATE", module: "inventory", entityType: "Item", entityId: x._id, entityNumber: x.sku, actor,
        message: `Filled blank HSN/SAC (${x.hsnSac}) from comparison import (${fileName || "workbook"})` }).catch(() => {});
    for (const x of created.comparisons)
      await recordAudit({
        action: "CREATE",
        module: "purchase",
        entityType: "PurchaseComparison",
        entityId: x._id,
        entityNumber: x.number,
        actor,
        message: `Comparison ${x.number} imported from ${fileName || "workbook"}, sheet "${x.sheetName}"${x.approvalsAdded ? ` — ${x.approvalsAdded} supplier approval(s) added to the Item Master` : ""}`,
      }).catch(() => {});
    return { ...created, reused };
  }, { ttlMs: 120_000 });
}

/* ------------------------------------------------------------------------ *
 * Approved suppliers from a comparison (round 66)
 * ------------------------------------------------------------------------ */

/**
 * Pure: the item–supplier pairs a comparison quotes — each supplier on the master with a rate on a
 * line that has an Item Master item, once per pair (the lowest rate it quoted for that item). Tested.
 */
export function quotedPairs(c = {}) {
  const out = new Map();
  for (const l of c.lines || []) {
    if (!l.item) continue;
    for (const q of l.quotes || []) {
      const rate = Number(q.rate);
      if (!(rate > 0)) continue;
      const v = (c.vendors || []).find((x) => x.key === q.vendor);
      if (!v?.supplier) continue;
      const k = `${S(l.item)}:${S(v.supplier)}`;
      const prev = out.get(k);
      if (!prev || rate < prev.rate)
        out.set(k, { item: l.item, supplier: v.supplier, rate });
    }
  }
  return [...out.values()];
}

/**
 * Every supplier that quoted an item on the comparison becomes an approved supplier of that item
 * (Item Master › approved suppliers, source "Comparison", with the quoted rate and the comparison).
 * Already approved: the quoted rate and the comparison are brought up to date. Never twice.
 * Purchase no longer maps them by hand before an RFQ or a PO.
 */
async function approveQuotingSuppliers(c, { actor, session = null } = {}) {
  if (c.status === "CANCELLED") return { added: 0, refreshed: 0 };
  const opt = session ? { session } : {};
  const now = new Date();
  let added = 0;
  let refreshed = 0;
  for (const p of quotedPairs(c)) {
    const res = await M("Item").updateOne(
      { _id: p.item, "approvedSuppliers.supplier": p.supplier },
      {
        $set: {
          "approvedSuppliers.$[a].quotedRate": p.rate,
          "approvedSuppliers.$[a].quotedAt": now,
          "approvedSuppliers.$[a].comparison": c._id,
          "approvedSuppliers.$[a].comparisonNumber": c.number,
        },
      },
      { ...opt, arrayFilters: [{ "a.supplier": p.supplier }] },
    );
    if (res.matchedCount) {
      refreshed += 1;
      continue;
    }
    const push = await M("Item").updateOne(
      { _id: p.item, "approvedSuppliers.supplier": { $ne: p.supplier } },
      {
        $push: {
          approvedSuppliers: {
            supplier: p.supplier,
            quotedRate: p.rate,
            quotedAt: now,
            source: "COMPARISON",
            comparison: c._id,
            comparisonNumber: c.number,
            addedBy: actor?._id,
            addedAt: now,
          },
        },
      },
      opt,
    );
    if (push.modifiedCount) added += 1;
  }
  return { added, refreshed };
}

/** For a comparison imported before suppliers were approved on import: approve them now. */
export async function approveSuppliers({ id, actor }) {
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    if (c.status === "CANCELLED") throw conflict(`${c.number} is cancelled.`);
    const out = await approveQuotingSuppliers(c, { actor });
    if (out.added) {
      log(
        c,
        actor,
        "SUPPLIERS_APPROVED",
        `${out.added} item–supplier approval(s) added from the quotes`,
      );
      await c.save();
      await recordAudit({
        action: "UPDATE",
        module: "purchase",
        entityType: "PurchaseComparison",
        entityId: c._id,
        entityNumber: c.number,
        actor,
        message: `${out.added} supplier approval(s) added to the Item Master from the quotes`,
      }).catch(() => {});
    }
    return getComparison({ id, actor });
  });
}

/* ------------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------------ */

async function load(id) {
  if (!isId(id)) throw notFound("Comparison not found.");
  const c = await PurchaseComparison.findById(id);
  if (!c || c.deletedAt) throw notFound("Comparison not found.");
  return c;
}

const STATUS_WORD = {
  DRAFT: "Draft",
  SUBMITTED: "Award awaiting approval",
  AWARDED: "Awarded",
  CANCELLED: "Cancelled",
};

export async function getComparison({ id, actor }) {
  const c = (await load(id)).toObject();
  const totals = computeTotals(c);
  const itemIds = c.lines.map((l) => l.item).filter(Boolean);
  const items = new Map(
    (itemIds.length
      ? await M("Item")
          .find({ _id: { $in: itemIds } })
          .select(
            "sku name catalogueNo catalogueMake hsnSac tax uom materialGroup approvedSuppliers.supplier approvedSuppliers.quotedRate isActive",
          )
          .populate("uom", "code")
          .populate("tax", "code rate")
          .lean()
      : []
    ).map((i) => [S(i._id), i]),
  );
  const supIds = c.vendors.map((v) => v.supplier).filter(Boolean);
  const sups = new Map(
    (supIds.length
      ? await M("Supplier")
          .find({ _id: { $in: supIds } })
          .select("code name gstin city state stateCode isActive")
          .lean()
      : []
    ).map((x) => [S(x._id), x]),
  );
  const writer = has(actor, "purchase.create") || has(actor, "purchase.update");
  const pairs = quotedPairs(c);
  const unapproved = pairs.filter(
    (p) =>
      !(items.get(S(p.item))?.approvedSuppliers || []).some(
        (a) => S(a.supplier) === S(p.supplier),
      ),
  ).length;
  const approver = has(actor, "purchase.approve");
  const admin = has(actor, "admin.update");
  return {
    ...c,
    approvedByNames: sheetApprovers(c),
    statusLabel: STATUS_WORD[c.status],
    totals,
    vendors: c.vendors.map((v) => ({
      ...v,
      supplierInfo: v.supplier ? sups.get(S(v.supplier)) || null : null,
      computed: totals.vendors[v.key],
    })),
    lines: c.lines.map((l, i) => {
      const it = l.item ? items.get(S(l.item)) : null;
      return {
        ...l,
        l1: totals.lineL1[S(l._id)] ?? totals.lineL1[i] ?? null,
        itemInfo: it
          ? {
              _id: it._id,
              sku: it.sku,
              name: it.name,
              catalogueNo: it.catalogueNo,
              catalogueMake: it.catalogueMake,
              uom: it.uom?.code || null,
              hsnSac: it.hsnSac || null,
              tax: it.tax ? `${it.tax.code}` : null,
              taxId: it.tax?._id || null,
              needsDetails: !it.hsnSac || !it.tax,
              canComplete:
                c.status !== "CANCELLED" &&
                writer &&
                (!it.hsnSac || !it.tax || has(actor, "inventory.update")),
              approvedFor: (it.approvedSuppliers || []).map((a) =>
                S(a.supplier),
              ),
            }
          : null,
      };
    }),
    supplierApprovals: { quoted: pairs.length, unapproved },
    can: {
      approveSuppliers: writer && c.status !== "CANCELLED" && unapproved > 0,
      edit: writer && c.status === "DRAFT",
      overwriteItems: has(actor, "inventory.update"),
      submit: writer && c.status === "DRAFT",
      decide:
        c.status === "SUBMITTED" &&
        approver &&
        (admin || S(c.award?.submittedBy) !== S(actor?._id)),
      selfApprovalBlocked:
        c.status === "SUBMITTED" &&
        approver &&
        !admin &&
        S(c.award?.submittedBy) === S(actor?._id),
      purchaseOrder:
        c.status === "AWARDED" &&
        !c.purchaseOrder &&
        has(actor, "purchase.create"),
      cancel: writer && ["DRAFT", "SUBMITTED"].includes(c.status),
    },
  };
}

const rx = (q) =>
  new RegExp(
    String(q)
      .slice(0, 60)
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "i",
  );
export async function listComparisons({ status, q, limit = 200 } = {}) {
  const base = { deletedAt: null };
  if (q)
    base.$or = [
      { number: rx(q) },
      { title: rx(q) },
      { "vendors.name": rx(q) },
      { "vendors.supplierName": rx(q) },
      { "lines.description": rx(q) },
    ];
  const f = {
    ...base,
    ...(status && status !== "ALL"
      ? { status: String(status).toUpperCase() }
      : {}),
  };
  const rows = await PurchaseComparison.find(f)
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(limit) || 200, 500))
    .select(
      "number title status sheetDate gstPct vendors.key vendors.name vendors.supplierName vendors.gstPct lines.quantity lines.quotes award.vendor award.supplierName award.basic purchaseOrderNumber source.fileName source.sheetName createdAt",
    )
    .lean();
  const grouped = await PurchaseComparison.aggregate([
    { $match: base },
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ]);
  const counts = Object.fromEntries(grouped.map((g) => [g._id, g.n]));
  counts.ALL = Object.values(counts).reduce((a, b) => a + b, 0);
  return {
    rows: rows.map((c) => {
      const t = computeTotals(c);
      const l1 = c.vendors.find((v) => v.key === t.l1);
      return {
        _id: c._id,
        number: c.number,
        title: c.title,
        status: c.status,
        statusLabel: STATUS_WORD[c.status],
        sheetDate: c.sheetDate || null,
        vendors: c.vendors.length,
        lines: c.lines.length,
        l1: l1
          ? { name: l1.supplierName || l1.name, basic: t.vendors[l1.key].basic }
          : null,
        award: c.award?.vendor
          ? { name: c.award.supplierName, basic: c.award.basic }
          : null,
        purchaseOrderNumber: c.purchaseOrderNumber || null,
        source: c.source || null,
        createdAt: c.createdAt,
      };
    }),
    counts,
  };
}

/* ------------------------------------------------------------------------ *
 * Editing (until the award is approved)
 * ------------------------------------------------------------------------ */

function assertDraft(c) {
  if (c.status !== "DRAFT")
    throw conflict(
      `${c.number} is ${STATUS_WORD[c.status].toLowerCase()} — it is edited while it is a draft${c.status === "SUBMITTED" ? " (the approver can return it)" : ""}.`,
    );
}
const log = (c, actor, action, note) =>
  c.history.push({
    at: new Date(),
    by: actor?._id,
    byName: nameOf(actor),
    action,
    note: note ? txt(note, 1000) : undefined,
  });

/** Pure: what changed between two versions of a comparison, in words (for the history). Tested. */
export function describeChanges(before, after) {
  const out = [];
  if (before.title !== after.title) out.push("title");
  if (String(before.notes ?? "") !== String(after.notes ?? "")) out.push("notes changed");
  if (String(before.gstPct ?? "") !== String(after.gstPct ?? "")) out.push("sheet GST changed");
  if (String(before.sheetDate ?? "") !== String(after.sheetDate ?? "")) out.push("sheet date changed");
  if (String(before.preparedByName ?? "") !== String(after.preparedByName ?? "")) out.push("printed preparer changed");
  if (JSON.stringify(sheetApprovers(before)) !== JSON.stringify(sheetApprovers(after))) out.push("printed approver names changed");
  const bv = new Map(before.vendors.map((v) => [v.key, v]));
  const av = new Map(after.vendors.map((v) => [v.key, v]));
  const addedV = after.vendors.filter((v) => !bv.has(v.key)).map((v) => v.name);
  const removedV = before.vendors
    .filter((v) => !av.has(v.key))
    .map((v) => v.name);
  if (addedV.length) out.push(`supplier added: ${addedV.join(", ")}`);
  if (removedV.length) out.push(`supplier removed: ${removedV.join(", ")}`);
  const remapped = after.vendors
    .filter((v) => bv.has(v.key) && S(bv.get(v.key).supplier) !== S(v.supplier))
    .map((v) => v.name);
  if (remapped.length)
    out.push(`supplier master changed for ${remapped.join(", ")}`);
  const terms = after.vendors
    .filter(
      (v) =>
        bv.has(v.key) &&
        ["gstPct", "freight", "delivery", "warranty", "paymentTerms"].some(
          (k) => String(bv.get(v.key)[k] ?? "") !== String(v[k] ?? ""),
        ),
    )
    .map((v) => v.name);
  if (terms.length) out.push(`terms changed for ${terms.join(", ")}`);
  const bl = new Map(before.lines.map((l) => [S(l._id), l]));
  const kept = after.lines.filter((l) => l._id && bl.has(S(l._id)));
  const added = after.lines.length - kept.length;
  const removed = before.lines.length - kept.length;
  if (added) out.push(`${added} line(s) added`);
  if (removed) out.push(`${removed} line(s) removed`);
  let rates = 0;
  let qty = 0;
  let items = 0;
  let lots = 0;
  let descriptions = 0;
  let catalogues = 0;
  for (const l of kept) {
    const b = bl.get(S(l._id));
    if (Number(b.quantity) !== Number(l.quantity)) qty += 1;
    if (S(b.item) !== S(l.item)) items += 1;
    if (lotHeadingOf(b.lotHeading) !== lotHeadingOf(l.lotHeading)) lots += 1;
    if (["catalogueNo", "catalogueMake"].some(k => String(b[k] ?? "") !== String(l[k] ?? ""))) catalogues++;
    if (["description", "sno", "uom"].some(k => String(b[k] ?? "") !== String(l[k] ?? ""))) descriptions += 1;
    const key = (q) =>
      (q || [])
        .map((x) => `${x.vendor}:${x.rate ?? ""}:${x.listPrice ?? ""}:${x.offer || ""}:${!!x.included}`)
        .sort()
        .join("|");
    if (key(b.quotes) !== key(l.quotes)) rates += 1;
  }
  if (rates) out.push(`rates changed on ${rates} line(s)`);
  if (qty) out.push(`quantity changed on ${qty} line(s)`);
  if (items) out.push(`item changed on ${items} line(s)`);
  if (lots) out.push(`lot heading changed on ${lots} line(s)`);
  if (catalogues) out.push(`catalogue identity changed on ${catalogues} line(s)`);
  if (descriptions) out.push(`description, serial or unit changed on ${descriptions} line(s)`);
  return out;
}

export async function updateComparison({ id, body = {}, actor }) {
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    assertDraft(c);
    const before = c.toObject();
    if (body.title !== undefined) {
      const t = txt(body.title, 200);
      if (t.length < 2) throw badRequest("Give the comparison a title.");
      c.title = t;
    }
    if (body.notes !== undefined) c.notes = txt(body.notes, 2000) || undefined;
    if (body.preparedByName !== undefined) c.preparedByName = txt(body.preparedByName, 120) || undefined;
    if (body.approvedByNames !== undefined) {
      c.approvedByNames = readApprovers(body.approvedByNames);
      c.approvedByName = c.approvedByNames[0] || undefined;
    }
    if (body.gstPct !== undefined) {
      const g =
        body.gstPct === "" || body.gstPct == null
          ? undefined
          : Number(body.gstPct);
      if (g !== undefined && !(g >= 0 && g <= 100))
        throw badRequest("GST % is between 0 and 100.");
      c.gstPct = g;
    }
    if (body.sheetDate !== undefined)
      c.sheetDate = body.sheetDate ? new Date(body.sheetDate) : undefined;
    if (body.vendors !== undefined) {
      if (!Array.isArray(body.vendors) || !body.vendors.length)
        throw badRequest("Keep at least one supplier.");
      const keys = new Set();
      const ids = body.vendors.map((v) => v.supplier).filter(Boolean);
      const sups = new Map(
        (ids.length
          ? await M("Supplier")
              .find({ _id: { $in: ids.filter(isId) } })
              .select("code name isActive")
              .lean()
          : []
        ).map((x) => [S(x._id), x]),
      );
      c.vendors = body.vendors.map((v, i) => {
        const key = txt(v.key, 10) || `V${i + 1}`;
        if (keys.has(key))
          throw badRequest("Two supplier columns share a key.");
        keys.add(key);
        const sup = v.supplier ? sups.get(S(v.supplier)) : null;
        if (v.supplier && !sup)
          throw badRequest(
            `"${txt(v.name, 60)}": that supplier was not found in the master.`,
          );
        const prior = before.vendors.find((x) => x.key === key) || {};
        const g =
          v.gstPct === "" || v.gstPct == null ? undefined : Number(v.gstPct);
        if (g !== undefined && !(g >= 0 && g <= 100))
          throw badRequest(`"${txt(v.name, 60)}": GST % is between 0 and 100.`);
        return {
          ...prior,
          key,
          name: txt(v.name, 200) || sup?.name || prior.name,
          supplier: sup?._id,
          supplierCode: sup?.code,
          supplierName: sup?.name,
          supplierCreated:
            sup && S(sup._id) === S(prior.supplier)
              ? prior.supplierCreated
              : false,
          location: txt(v.location, 120) || undefined,
          contactPerson: txt(v.contactPerson, 120) || undefined,
          gstPct: g,
          freight: txt(v.freight, 120) || undefined,
          delivery: txt(v.delivery, 120) || undefined,
          warranty: txt(v.warranty, 120) || undefined,
          paymentTerms: txt(v.paymentTerms, 200) || undefined,
          remarks: txt(v.remarks, 500) || undefined,
        };
      });
    }
    const vendorKeys = new Set(c.vendors.map((v) => v.key));
    if (body.lines !== undefined) {
      if (!Array.isArray(body.lines) || !body.lines.length)
        throw badRequest("Keep at least one line.");
      const ids = body.lines.map((l) => l.item).filter(isId);
      const items = new Map(
        (ids.length
          ? await M("Item")
              .find({ _id: { $in: ids }, isProduct: { $ne: true } })
              .select("sku name catalogueNo catalogueMake")
              .lean()
          : []
        ).map((x) => [S(x._id), x]),
      );
      c.lines = body.lines.map((l, i) => {
        const where = `Line ${l.sno || i + 1}`;
        const description = txt(l.description, 500);
        if (description.length < 2)
          throw badRequest(`${where}: describe the item.`);
        const quantity = Number(l.quantity);
        if (!(quantity > 0)) throw badRequest(`${where}: give the quantity.`);
        const item = l.item ? items.get(S(l.item)) : null;
        if (l.item && !item)
          throw badRequest(`${where}: that item is not in the Item Master.`);
        const prior = l._id
          ? before.lines.find((x) => S(x._id) === S(l._id))
          : null;
        const identity = readIdentity({ catalogueNo: l.catalogueNo ?? prior?.catalogueNo, catalogueMake: l.catalogueMake ?? prior?.catalogueMake }, where);
        if (item && identityConflict(item, identity)) throw conflict(`${where}: ${identityConflict(item, identity)}`);
        return {
          ...identity,
          ...(prior?.sourceRow ? { sourceRow: prior.sourceRow } : {}),
          ...(prior?._id ? { _id: prior._id } : {}),
          sno: txt(l.sno, 10) || String(i + 1),
          lotHeading: l.lotHeading === undefined ? prior?.lotHeading : readLotHeading(l.lotHeading),
          description,
          quantity,
          uom: txt(l.uom, 20).toUpperCase() || "NOS",
          item: item?._id,
          itemSku: item?.sku,
          itemName: item?.name,
          itemCreated:
            item && prior && S(prior.item) === S(item._id)
              ? prior.itemCreated
              : false,
          quotes: readQuotes(l.quotes, vendorKeys, where),
        };
      });
    } else {
      for (const l of c.lines)
        l.quotes = l.quotes.filter((q) => vendorKeys.has(q.vendor));
    }
    const seenCatalogue = new Map();
    for (const l of c.lines) if (l.item && hasCatalogue(l)) {
      const k = S(l.item), prior = seenCatalogue.get(k) || {};
      if (identityConflict(prior, l)) throw conflict("The same item has conflicting catalogue identities in this comparison.");
      seenCatalogue.set(k, { ...prior, ...Object.fromEntries(Object.entries(identityOf(l)).filter(([, v]) => v)) });
    }
    const changes = describeChanges(before, c.toObject());
    if (!changes.length) return getComparison({ id, actor });
    log(c, actor, "EDITED", changes.join("; "));
    await c.save();
    await approveQuotingSuppliers(c, { actor });
    await recordAudit({
      action: "UPDATE",
      module: "purchase",
      entityType: "PurchaseComparison",
      entityId: c._id,
      entityNumber: c.number,
      actor,
      message: `${c.number} edited: ${changes.join("; ")}`,
    }).catch(() => {});
    return getComparison({ id, actor });
  });
}

/** A supplier not on the master yet, created from the comparison and put on its column. */
export async function createSupplierFor({ id, key, body = {}, actor }) {
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    assertDraft(c);
    const v = c.vendors.find((x) => x.key === key);
    if (!v) throw notFound("That supplier column is not on this comparison.");
    const draft = readSupplierDraft(
      { name: v.name, ...body },
      `Supplier "${v.name}"`,
    );
    const { normaliseSupplier, codeSeries, stateCodeOf } =
      await import("../supplierIngest.js");
    normaliseSupplier(draft);
    if (!draft.stateCode && draft.state)
      draft.stateCode = stateCodeOf(draft.state) || undefined;
    const twin = draft.gstin
      ? await M("Supplier")
          .findOne({ gstin: draft.gstin })
          .select("code name")
          .lean()
      : null;
    if (twin)
      throw conflict(
        `GSTIN ${draft.gstin} is already ${twin.name} (${twin.code}) — choose it instead.`,
      );
    const code = codeSeries(
      [],
      (await M("Supplier").find({}).select("code").lean()).map((x) => x.code),
    )();
    const doc = await M("Supplier").create({
      ...draft,
      code,
      isActive: true,
      createdBy: actor?._id,
      notes: `Created from comparison ${c.number}`,
    });
    Object.assign(v, {
      supplier: doc._id,
      supplierCode: doc.code,
      supplierName: doc.name,
      supplierCreated: true,
    });
    log(
      c,
      actor,
      "SUPPLIER_CREATED",
      `${doc.name} (${doc.code}) created for column "${v.name}"`,
    );
    await c.save();
    await approveQuotingSuppliers(c, { actor });
    await recordAudit({
      action: "CREATE",
      module: "purchase",
      entityType: "Supplier",
      entityId: doc._id,
      entityNumber: doc.code,
      actor,
      message: `Supplier ${doc.name} created from comparison ${c.number}`,
    }).catch(() => {});
    return getComparison({ id, actor });
  });
}

/** An item not on the Item Master yet, created from the comparison and put on its line. */
export async function createItemFor({ id, lineId, body = {}, actor }) {
  return withLock("import:comparison:catalogue", () => withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    assertDraft(c);
    const line = c.lines.id(lineId);
    if (!line) throw notFound("That line is not on this comparison.");
    const ref = await masters();
    const draft = await readItemDraft(
      { name: line.description, ...body },
      {},
      ref,
      `Line ${line.sno || ""}`.trim(),
    );
    const identity = readIdentity({ catalogueNo: body.catalogueNo ?? line.catalogueNo, catalogueMake: body.catalogueMake ?? line.catalogueMake }, "Item");
    const candidates = hasCatalogue(identity) ? await M("Item").find({ isProduct: { $ne: true } }).select("sku name catalogueNo catalogueMake").lean() : ref.items;
    if (hasCatalogue(identity) && !sameUnit({ uom: draft.uom }, uomFor(line.uom, ref.uoms)?._id))
      throw conflict("Catalogue item unit differs from the comparison line.");
    const twin = catalogueCandidates(identity, candidates)[0] || ref.items.find(
      (x) => normName(x.name) === normName(draft.name),
    );
    if (twin)
      throw conflict(
        `The Item Master already has "${twin.name}" (${twin.sku}) — choose it instead.`,
      );
    const { nextItemCode } = await import("../itemCodes.js");
    const doc = await M("Item").create({
      ...draft,
      ...identity,
      sku: await nextItemCode(draft.materialGroup),
      isProduct: false,
      isActive: true,
      createdBy: actor?._id,
      notes: `Created from comparison ${c.number}`,
    });
    Object.assign(line, {
      ...identity,
      item: doc._id,
      itemSku: doc.sku,
      itemName: doc.name,
      itemCreated: true,
    });
    log(
      c,
      actor,
      "ITEM_CREATED",
      `${doc.sku} ${doc.name} created for line ${line.sno || ""}`,
    );
    await c.save();
    await approveQuotingSuppliers(c, { actor });
    await recordAudit({
      action: "CREATE",
      module: "inventory",
      entityType: "Item",
      entityId: doc._id,
      entityNumber: doc.sku,
      actor,
      message: `Item ${doc.name} created from comparison ${c.number}`,
    }).catch(() => {});
    return getComparison({ id, actor });
  }), { ttlMs: 120_000 });
}

/** Pure: the HSN / SAC and GST a buyer completes on an item, checked. Tested. */
export function readItemDetails(raw = {}, taxes = []) {
  const out = {};
  if (raw.hsnSac !== undefined) {
    const h = String(raw.hsnSac || "").replace(/\s+/g, "");
    if (!/^\d{4,8}$/.test(h)) throw badRequest("HSN / SAC is 4 to 8 digits.");
    out.hsnSac = h;
  }
  if (raw.tax !== undefined) {
    const t = taxes.find((x) => S(x._id) === S(raw.tax));
    if (!t) throw badRequest("Choose the GST rate from the tax master.");
    out.tax = t._id;
  }
  if (!Object.keys(out).length)
    throw badRequest("Give the HSN / SAC or the GST rate.");
  return out;
}

/**
 * The details an item on the comparison still needs (HSN / SAC, GST), completed from it. A buyer
 * fills in what is missing; a value already on the Item Master is changed there (inventory.update),
 * so a buyer never rewrites the store's records. Only what changed is saved and recorded.
 */
export async function completeItemDetails({ id, lineId, body = {}, actor }) {
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    if (c.status === "CANCELLED") throw conflict(`${c.number} is cancelled.`);
    const line = c.lines.id(lineId);
    if (!line?.item) throw notFound("That line has no Item Master item yet.");
    const ref = await masters();
    const given = readItemDetails(body, ref.taxes);
    const before = await M("Item")
      .findById(line.item)
      .select("sku name hsnSac tax")
      .lean();
    if (!before) throw notFound("That item is no longer on the Item Master.");
    const set = {};
    if (given.hsnSac !== undefined && given.hsnSac !== (before.hsnSac || ""))
      set.hsnSac = given.hsnSac;
    if (given.tax !== undefined && S(given.tax) !== S(before.tax))
      set.tax = given.tax;
    if (!Object.keys(set).length) return getComparison({ id, actor });
    const overwrites = [
      set.hsnSac && before.hsnSac && "HSN / SAC",
      set.tax && before.tax && "GST",
    ].filter(Boolean);
    if (overwrites.length && !has(actor, "inventory.update"))
      throw forbidden(
        `${before.sku} already has its ${overwrites.join(" and ")} on the Item Master — change it there (inventory.update). Here the missing details are filled in.`,
      );
    await M("Item").updateOne(
      { _id: line.item },
      { $set: { ...set, updatedBy: actor?._id } },
    );
    const taxCode = (t) =>
      ref.taxes.find((x) => S(x._id) === S(t))?.code || "—";
    const words = [
      set.hsnSac && `HSN/SAC ${before.hsnSac || "blank"} → ${set.hsnSac}`,
      set.tax &&
        `GST ${before.tax ? taxCode(before.tax) : "blank"} → ${taxCode(set.tax)}`,
    ]
      .filter(Boolean)
      .join(", ");
    log(c, actor, "ITEM_DETAILS", `${before.sku}: ${words}`);
    await c.save();
    await recordAudit({
      action: "UPDATE",
      module: "inventory",
      entityType: "Item",
      entityId: before._id,
      entityNumber: before.sku,
      actor,
      message: `${before.sku} completed from comparison ${c.number}: ${words}`,
    }).catch(() => {});
    return getComparison({ id, actor });
  });
}

/**
 * Run Groq AI HSN verification on every line of a saved comparison without
 * mutating any master data — returns advisory checks the buyer can review/apply.
 */
export async function checkComparisonHsn({ id }) {
  const c = (await load(id)).toObject();
  const itemIds = c.lines.map((l) => l.item).filter(Boolean);
  const items = new Map(
    (itemIds.length
      ? await M("Item").find({ _id: { $in: itemIds } }).select("sku name hsnSac catalogueNo catalogueMake").lean()
      : []
    ).map((x) => [S(x._id), x]),
  );
  const input = c.lines.map((l, idx) => {
    const it = l.item ? items.get(S(l.item)) : null;
    return {
      key: S(l._id) || String(idx),
      description: l.description,
      catalogueNo: l.catalogueNo || it?.catalogueNo || "",
      catalogueMake: l.catalogueMake || it?.catalogueMake || "",
      uom: l.uom,
      currentHsn: it?.hsnSac || "",
    };
  });
  const out = await checkItemsHsn(input);
  return {
    comparisonId: c._id,
    summary: out.summary,
    lines: c.lines.map((l, idx) => {
      const k = S(l._id) || String(idx);
      const it = l.item ? items.get(S(l.item)) : null;
      return {
        lineId: l._id,
        itemId: l.item || null,
        sku: it?.sku || l.itemSku || null,
        currentHsn: it?.hsnSac || null,
        hsnCheck: out.results.get(k) || null,
      };
    }),
  };
}

/* ------------------------------------------------------------------------ *
 * Award → approval → supplier approved for the items → purchase order
 * ------------------------------------------------------------------------ */

/** Pure: why this supplier cannot be awarded yet, or []. Tested. */
export function awardProblems(c, vendorKey) {
  const v = (c.vendors || []).find((x) => x.key === vendorKey);
  if (!v) return ["Choose the supplier to award."];
  const out = [];
  if (!v.supplier)
    out.push(
      `"${v.name}" is not on the Supplier master — choose it or create it first.`,
    );
  const noItem = (c.lines || []).filter((l) => !l.item);
  if (noItem.length)
    out.push(
      `${noItem.length} line(s) have no Item Master item: ${noItem
        .slice(0, 3)
        .map((l) => `"${l.description.slice(0, 40)}"`)
        .join(", ")}.`,
    );
  const bids = (c.lines || []).map(l => l.quotes?.find(q => q.vendor === vendorKey));
  const noRate = (c.lines || []).filter((_, i) => {
    const q = bids[i];
    return !(q?.rate > 0 || (q?.included && q.rate === 0 && q.offer) || isZeroRateQuote(q));
  });
  if (!noRate.length && !bids.some(q => q?.rate > 0)) out.push('At least one priced line is required.');
  if (noRate.length)
    out.push(
      `${v.name} has no rate for ${noRate.length} line(s): ${noRate
        .slice(0, 3)
        .map((l) => `"${l.description.slice(0, 40)}"`)
        .join(", ")} — remove them or award another supplier.`,
    );
  if (!noItem.length && !noRate.length) out.push(...comparisonUnitProblems(c.lines));
  return out;
}

export async function submitAward({ id, vendor, reason, confirmedIncluded, termsTemplate, termsVersion, actor }) {
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    assertDraft(c);
    if (c.lines.some(l => l.quotes.some(q => q.vendor === vendor && q.included)) && confirmedIncluded !== true)
      throw badRequest("Review and confirm the included accessories before submitting the award.");
    const problems = awardProblems(c, vendor);
    if (problems.length) throw conflict(problems.join(" "), { problems });
    const t = computeTotals(c);
    const v = c.vendors.find((x) => x.key === vendor);
    const why = txt(reason, 1000);
    if (t.l1 && t.l1 !== vendor && why.length < 10) {
      const l1 = c.vendors.find((x) => x.key === t.l1);
      throw badRequest(
        `${l1.supplierName || l1.name} is L1 at ₹${t.vendors[t.l1].basic.toLocaleString("en-IN")} — say why ${v.supplierName || v.name} is awarded instead (at least 10 characters).`,
      );
    }
    // Validate template type/version using the existing PO policy before saving the
    // award. Store the reviewed clauses, not a live template reference.
    const { orderTerms } = await import("../purchaseOrders.js");
    const terms = await orderTerms(false, termsTemplate, termsVersion);
    const termsSelection = terms ? { template: terms.template, code: terms.code, title: terms.title, version: terms.version, clauses: terms.clauses } : { version: 0, clauses: [] };
    const now = new Date();
    c.award = {
      vendor,
      supplier: v.supplier,
      supplierName: v.supplierName || v.name,
      basic: t.vendors[vendor].basic,
      gst: t.vendors[vendor].gst,
      total: t.vendors[vendor].total,
      l1Vendor: t.l1 || undefined,
      l1Basic: t.l1 ? t.vendors[t.l1].basic : undefined,
      reason: why || undefined,
      termsSelection,
      submittedBy: actor?._id,
      submittedByName: nameOf(actor),
      submittedAt: now,
    };
    c.status = "SUBMITTED";
    log(
      c,
      actor,
      "AWARD_SUBMITTED",
      `${c.award.supplierName} at ₹${c.award.basic.toLocaleString("en-IN")} + GST${t.l1 === vendor ? " (L1)" : ` — not L1: ${why}`} · PO terms: ${termsSelection.title || "No template"} (v${termsSelection.version})`,
    );
    await c.save();
    await recordAudit({
      action: "UPDATE",
      module: "purchase",
      entityType: "PurchaseComparison",
      entityId: c._id,
      entityNumber: c.number,
      actor,
      message: `Award to ${c.award.supplierName} submitted for approval (₹${c.award.basic})`,
    }).catch(() => {});
    try {
      const { notify, usersWithPermission } =
        await import("../salesNotifications.js");
      const to = (await usersWithPermission("purchase.approve"))
        .map((u) => u._id)
        .filter((x) => S(x) !== S(actor?._id));
      await notify({
        recipients: to,
        type: "COMPARISON_AWARD",
        severity: "WARNING",
        module: "purchase",
        title: `${c.number}: award to ${c.award.supplierName} awaits your approval`,
        body: `${c.title} — ₹${c.award.basic.toLocaleString("en-IN")} + GST, ${c.lines.length} item(s). Approving approves ${c.award.supplierName} for these items at the quoted rates.`,
        entityType: "PurchaseComparison",
        entityId: c._id,
        entityNumber: c.number,
        link: `/purchase/comparisons/${c._id}`,
      });
    } catch {
      /* the list still shows it */
    }
    return getComparison({ id, actor });
  });
}

export async function decideAward({ id, decision, note, actor }) {
  if (!has(actor, "purchase.approve"))
    throw forbidden(
      "The purchase manager approves an award (purchase.approve).",
    );
  const d = String(decision || "").toUpperCase();
  if (!["APPROVE", "REJECT"].includes(d))
    throw badRequest("Approve the award, or return it.");
  const why = txt(note, 1000);
  if (d === "REJECT" && why.length < 5)
    throw badRequest("Say why the award is returned (at least 5 characters).");
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    if (c.status !== "SUBMITTED")
      throw conflict(
        `${c.number} is ${STATUS_WORD[c.status].toLowerCase()} — there is no award waiting.`,
      );
    if (
      S(c.award?.submittedBy) === S(actor?._id) &&
      !has(actor, "admin.update")
    )
      throw forbidden(
        "You submitted this award — another approver decides it.",
      );
    const now = new Date();
    Object.assign(c.award, {
      decision: d === "APPROVE" ? "APPROVED" : "REJECTED",
      decisionNote: why || undefined,
      decidedBy: actor?._id,
      decidedByName: nameOf(actor),
      decidedAt: now,
    });
    if (d === "REJECT") {
      c.status = "DRAFT";
      log(c, actor, "AWARD_RETURNED", why);
      await c.save();
    } else {
      const problems = awardProblems(c, c.award.vendor);
      if (problems.length)
        throw conflict(
          `The comparison changed since it was submitted: ${problems.join(" ")}`,
        );
      const supplier = c.award.supplier;
      await withTransaction(async (session) => {
        const opt = session ? { session } : {};
        // Match the import policy for the single supplier reference price.
        // The actual PO always takes each individual rate from the award.
        const awarded = c.vendors.filter(v => v.key === c.award.vendor);
        for (const l of quotedPairs({ lines: c.lines, vendors: awarded })) {
          const rate = l.rate;
          const set = {
            "approvedSuppliers.$[a].quotedRate": rate,
            "approvedSuppliers.$[a].quotedAt": now,
            "approvedSuppliers.$[a].comparison": c._id,
            "approvedSuppliers.$[a].comparisonNumber": c.number,
          };
          const res = await M("Item").updateOne(
            { _id: l.item, "approvedSuppliers.supplier": supplier },
            { $set: set },
            { ...opt, arrayFilters: [{ "a.supplier": supplier }] },
          );
          if (!res.matchedCount) {
            await M("Item").updateOne(
              { _id: l.item },
              {
                $push: {
                  approvedSuppliers: {
                    supplier,
                    quotedRate: rate,
                    quotedAt: now,
                    source: "COMPARISON",
                    comparison: c._id,
                    comparisonNumber: c.number,
                    addedBy: actor?._id,
                    addedAt: now,
                  },
                },
              },
              opt,
            );
          }
        }
        c.status = "AWARDED";
        log(
          c,
          actor,
          "AWARDED",
          `${c.award.supplierName} approved for ${c.lines.length} item(s) at the quoted rates${why ? ` — ${why}` : ""}`,
        );
        await c.save(opt);
      });
    }
    await recordAudit({
      action: d === "APPROVE" ? "APPROVE" : "REJECT",
      module: "purchase",
      entityType: "PurchaseComparison",
      entityId: c._id,
      entityNumber: c.number,
      actor,
      message:
        d === "APPROVE"
          ? `Award to ${c.award.supplierName} approved — supplier approved for ${c.lines.length} item(s)`
          : `Award returned: ${why}`,
    }).catch(() => {});
    try {
      const { notify } = await import("../salesNotifications.js");
      await notify({
        recipients: [c.award.submittedBy],
        type: "COMPARISON_AWARD",
        severity: d === "APPROVE" ? "SUCCESS" : "WARNING",
        module: "purchase",
        title: `${c.number}: award ${d === "APPROVE" ? "approved" : "returned"}`,
        body:
          d === "APPROVE"
            ? `${c.award.supplierName} is approved for the items — raise the purchase order from the comparison.`
            : why,
        entityType: "PurchaseComparison",
        entityId: c._id,
        entityNumber: c.number,
        link: `/purchase/comparisons/${c._id}`,
      });
    } catch {
      /* shown on the comparison */
    }
    return getComparison({ id, actor });
  });
}

// Preserve each quoted row, including paise rounding, description and receipt identity.
export function awardScope(c) {
  const problems = comparisonUnitProblems(c.lines);
  if (problems.length) throw conflict(problems.join(" "));
  const lines = [], includedScope = [], skippedZeroRate = [];
  for (const {heading, rows} of lotGroups(c.lines)) for (const {line} of rows) {
    const bid = line.quotes.find(q => q.vendor === c.award.vendor);
    const description = [line.description, bid?.offer].filter(Boolean).join(' — ');
    if (bid?.included && bid.rate === 0 && bid.offer) {
      includedScope.push([heading, description, line.quantity + ' ' + line.uom].filter(Boolean).join(' · '));
      continue;
    }
    if (isZeroRateQuote(bid)) {
      skippedZeroRate.push({
        lineId: line._id,
        sno: line.sno,
        description: line.description,
        quantity: Number(line.quantity || 0),
        uom: line.uom,
        ...(heading ? { lotHeading: heading } : {}),
      });
      continue;
    }
    if (!(bid?.rate > 0)) throw conflict('A comparison line has no awarded price.');
    // Only an explicitly labelled code from the winning offer belongs on
    // this PO. A repeated item may have a different accessory on each line.
    const offer = String(bid.offer || '').trim();
    const supplierCode = offer.match(/(?:^| · )Cat\. ([^·\r\n]{1,120})$/)?.[1]?.trim();
    const catalogueNo = supplierCode || line.catalogueNo;
    lines.push({ item:line.item, ...(catalogueNo ? {catalogueNo} : {}), description, quantity:Number(line.quantity), rate:Number(bid.rate),
      ...(heading ? { lotHeading:heading } : {}) });
  }
  if (!lines.length) throw conflict('At least one priced line is required.');
  return { lines, includedScope, skippedZeroRate };
}

export function poLinesOf(c) { return awardScope(c).lines; }

export async function raisePurchaseOrder({ id, body = {}, actor }) {
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    if (c.status !== "AWARDED")
      throw conflict(
        `${c.number} is ${STATUS_WORD[c.status].toLowerCase()} — a purchase order is raised once the award is approved.`,
      );
    if (c.purchaseOrder)
      return {
        purchaseOrder: { _id: c.purchaseOrder, number: c.purchaseOrderNumber },
        created: false,
      };
    const { createPurchaseOrder } = await import("../purchaseOrders.js");
    const v = c.vendors.find((x) => x.key === c.award.vendor);
    const locked = c.award?.termsSelection;
    if (locked && (body.termsTemplate !== undefined || body.termsVersion !== undefined) &&
      (S(body.termsTemplate) !== S(locked.template) || body.termsVersion !== locked.version)) {
      throw conflict("The PO must use the terms approved with this award.");
    }
    const { lines, includedScope, skippedZeroRate } = awardScope(c);
    const po = await createPurchaseOrder({
      supplier: c.award.supplier,
      ...(!locked ? { termsTemplate: body.termsTemplate, termsVersion: body.termsVersion } : {}),
      lines,
      manualReason: `As awarded on comparison ${c.number} (${c.title})`,
      requestKey: `cmp:${S(c._id)}`,
      expectedDate: body.expectedDate || undefined,
      warehouse: body.warehouse || undefined,
      remarks: `Comparison ${c.number}${v?.paymentTerms ? ` · payment ${v.paymentTerms}` : ""}${v?.delivery ? ` · delivery ${v.delivery}` : ""}${v?.freight ? ` · freight ${v.freight}` : ""}`,
      actor,
    }, {
      comparisonAward: true, includedScope,
      ...(locked ? { comparisonTerms: locked.version === 0 ? null : locked.toObject() } : {}),
    });
    c.purchaseOrder = po._id;
    c.purchaseOrderNumber = po.number;
    const skippedNote = skippedZeroRate.length
      ? ` (${skippedZeroRate.length} zero-rate item(s) excluded from PO)`
      : "";
    log(
      c,
      actor,
      "PO_RAISED",
      `Purchase order ${po.number} raised to ${c.award.supplierName}${skippedNote}`,
    );
    await c.save();
    await recordAudit({
      action: "UPDATE",
      module: "purchase",
      entityType: "PurchaseComparison",
      entityId: c._id,
      entityNumber: c.number,
      actor,
      message: `Purchase order ${po.number} raised from the award${skippedNote}`,
    }).catch(() => {});
    return {
      purchaseOrder: { _id: po._id, number: po.number },
      created: true,
      skippedZeroRateCount: skippedZeroRate.length,
    };
  });
}

export async function cancelComparison({ id, reason, actor }) {
  const why = txt(reason, 500);
  if (why.length < 5)
    throw badRequest(
      "Say why the comparison is cancelled (at least 5 characters).",
    );
  return withLock(`cmp:${S(id)}`, async () => {
    const c = await load(id);
    if (!["DRAFT", "SUBMITTED"].includes(c.status))
      throw conflict(
        `${c.number} is ${STATUS_WORD[c.status].toLowerCase()} — it can no longer be cancelled.`,
      );
    c.status = "CANCELLED";
    c.cancelReason = why;
    log(c, actor, "CANCELLED", why);
    await c.save();
    await recordAudit({
      action: "CANCEL",
      module: "purchase",
      entityType: "PurchaseComparison",
      entityId: c._id,
      entityNumber: c.number,
      actor,
      message: `${c.number} cancelled: ${why}`,
    }).catch(() => {});
    return getComparison({ id, actor });
  });
}

export async function sourceFile({ id }) {
  const c = await load(id);
  if (!c.source?.file)
    throw notFound("The original workbook is not stored for this comparison.");
  const { readBuffer, get } = await import("../salesFiles.js");
  const meta = await get(c.source.file).catch(() => null);
  return {
    buffer: await readBuffer(c.source.file),
    name: c.source.fileName || meta?.filename || `${c.number}.xlsx`,
    mimeType: meta?.mimeType || XLSX_MIME,
  };
}

export default {
  reference,
  previewImport,
  commitImport,
  getComparison,
  approveSuppliers,
  quotedPairs,
  listComparisons,
  updateComparison,
  createSupplierFor,
  createItemFor,
  completeItemDetails,
  checkComparisonHsn,
  readItemDetails,
  contentKeyOf,
  submitAward,
  decideAward,
  raisePurchaseOrder,
  cancelComparison,
  sourceFile,
  normName,
  similarity,
  matchName,
  uomFor,
  taxFor,
  describeChanges,
  awardProblems,
  awardScope,
  poLinesOf,
};


