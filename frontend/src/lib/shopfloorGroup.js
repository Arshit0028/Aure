/**
 * Which shop floor a product's Group puts it on (round 113) — the same reading the server does
 * (backend/src/services/productCatalog.js groupFromText + services/shopfloors.js), so the product
 * form can say it before saving: "HT Panel" → HT Panel floor; an unknown group → "Other", off
 * every floor's work-order list.
 */
const norm = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const GROUPS = [
  { letter: "A", name: "Transformer", floor: "Transformer" },
  { letter: "B", name: "Compact Sub-Station", floor: "CSS (Compact Sub-Station)" },
  { letter: "C", name: "MV (HT) Panel", floor: "HT Panel" },
  { letter: "D", name: "LV (LT) Panel", floor: "LT Panel" },
  { letter: "E", name: "Bus Duct", floor: "Bus Duct" },
  { letter: "F", name: "Medical Equipment", floor: "Medical Equipment" },
  { letter: "G", name: "Powder Coating", floor: "Powder Coating" },
];
const WORDS = [
  { letter: "B", exact: ["css"], has: ["compactsubstation", "compactsubstn", "packagesubstation", "unitsubstation"] },
  { letter: "C", exact: [], has: ["htpanel", "mvpanel", "htswitchgear", "mvswitchgear", "htswitchboard", "mvswitchboard", "vcbpanel"] },
  { letter: "D", exact: ["pcc", "mcc", "apfc", "pccpanel", "mccpanel", "apfcpanel"], has: ["ltpanel", "lvpanel", "ltswitchgear", "lvswitchgear", "ltswitchboard", "lvswitchboard"] },
  { letter: "E", exact: [], has: ["busduct", "bustrunking", "busway"] },
  { letter: "F", exact: [], has: ["medical"] },
  { letter: "G", exact: [], has: ["powdercoat"] },
  { letter: "A", exact: ["dt"], has: ["transformer"] },
];

/** { name, floor } for the words typed as a product's Group, or null (→ "Other"). */
export function floorOfGroup(text, national = false) {
  const n = norm(text);
  if (!n) return null;
  if (national && ["ss","stainlesssteel"].includes(n)) return { name:"SS", floor:"SS" };
  if (national && ["cleanroom","cleanrooms"].includes(n)) return { name:"Clean Room", floor:"Clean Room" };
  const named = GROUPS.find((g) => norm(g.name) === n || norm(`${g.name}s`) === n);
  if (named) return named;
  const w = WORDS.find((x) => x.exact.includes(n) || x.has.some((h) => n.includes(h)));
  return w ? GROUPS.find((g) => g.letter === w.letter) : null;
}

