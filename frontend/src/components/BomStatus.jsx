/**
 * A product's BOM status, worded and coloured the same everywhere it is shown: the BOM
 * picker, the BOM editor and the BOM status list. The state comes from the server
 * (services/productCatalog.js bomStateOf): { status, approved, open, latest, versions }.
 */

export const BOM_STATUSES = [
  ["NOT_CREATED", "Not created", "neutral"],
  ["DRAFT", "Draft", "info"],
  ["PENDING_APPROVAL", "Pending approval", "pending"],
  ["APPROVED", "Approved", "ok"],
  ["OBSOLETE", "Obsolete", "bad"],
];
const BY = Object.fromEntries(BOM_STATUSES.map(([k, label, tone]) => [k, { label, tone }]));
const word = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

export function BomStatusPill({ state }) {
  const st = BY[state?.status || "NOT_CREATED"] || BY.NOT_CREATED;
  return <span className={`pill pill--${st.tone}`}>{st.label}</span>;
}

/** "v2 standard · v3 pending approval" — what the status pill alone cannot say. */
export function bomStateDetail(state) {
  if (!state || state.status === "NOT_CREATED") return "No BOM yet";
  const parts = [];
  if (state.approved) parts.push(`v${state.approved.version} ${state.approved.isDefault ? "standard" : "approved, not yet the standard"}`);
  if (state.open && state.open.version !== state.approved?.version) parts.push(`v${state.open.version} ${word(state.open.status === "REJECTED" ? "rejected — being reworked" : state.open.status)}`);
  if (state.status === "OBSOLETE") parts.push(`only replaced revisions (latest v${state.latest?.version})`);
  return parts.join(" · ");
}
