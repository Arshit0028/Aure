import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2, Send, RefreshCw, Wrench, Search, ChevronDown, Building2, CircleAlert } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { get, post } from "../../api/client.js";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  Modal,
  Field,
  Select,
  TextInput,
  TextArea,
  EmptyState,
  fmtDate,
  fmtNum,
  fmtMoney,
} from "../../components/primitives.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import PrintButton from "../../components/PrintButton.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useStoreAccess } from "./storeAccess.js";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";

/**
 * MRO issues: material drawn for maintenance, repair and operations.
 *
 * Everything the store hands out that no bill of materials asked for — a bearing
 * for a breakdown, cutting fluid, gloves, a drill bit. It never comes back and
 * there is nothing to reconcile it against, which is exactly why it needs the
 * discipline the BOM path gets for free.
 *
 * Two rules the form enforces rather than suggests:
 *
 *   It must be charged to something — a machine, a department, a breakdown
 *   ticket or a cost centre. An MRO issue against nothing becomes a hole in the
 *   stock account that nobody can explain at year end, and "miscellaneous" is
 *   what every line becomes when the field is optional.
 *
 *   It is approved before it posts. A BOM issue is reconciled against production
 *   output; a consumable drawn "for maintenance" is reconciled against nothing
 *   at all, so the approval is the only check there is.
 *
 * Finding the item: type any part of its name or code, or narrow by material
 * group (the same picker as purchase orders). Each line shows what is free in
 * the chosen store, and a line asking for more than that is stopped before it
 * goes for approval rather than at the counter. Every issue prints as an A5
 * slip in the same layout as the other documents.
 */

const PURPOSES = [
  ["BREAKDOWN", "Breakdown repair"],
  ["PREVENTIVE", "Preventive maintenance"],
  ["CONSUMABLE", "Consumable"],
  ["TOOLING", "Tooling"],
  ["SAFETY", "Safety equipment"],
  ["HOUSEKEEPING", "Housekeeping"],
  ["OTHER", "Other"],
];
const PURPOSE_LABEL = Object.fromEntries(PURPOSES);

const TABS = [
  { key: "DRAFT,PENDING_APPROVAL", label: "Open" },
  { key: "APPROVED", label: "Ready to issue" },
  { key: "POSTED", label: "Issued" },
  { key: "", label: "All" },
];

const emptyLine = () => ({ key: Math.random().toString(36).slice(2), item: null, quantity: "", remarks: "", stock: null });
const blankForm = () => ({ purpose: "CONSUMABLE", machine: "", department: "", costCentre: "", warehouse: "", issuedToName: "", remarks: "", lines: [emptyLine()] });

export default function MroIssueList() {
  const [status, setStatus] = useState("DRAFT,PENDING_APPROVAL");
  const [purpose, setPurpose] = useState("");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState({});
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState(blankForm);
  const [formErr, setFormErr] = useState(null);

  /* Search as you type, without a request per keystroke. */
  useEffect(() => { const t = setTimeout(() => setSearch(q.trim()), 250); return () => clearTimeout(t); }, [q]);

  const { data: rows, loading, reload } = useResource("/store/mro-issues", { status: status || undefined, purpose: purpose || undefined, search: search || undefined, limit: 100 });
  const { data: warehouses } = useResource("/masters/warehouses", { limit: 50 }, { skip: !creating });
  const { data: machines } = useResource("/production/machines", { limit: 200 }, { skip: !creating });
  /* The plain list (store / production / maintenance can read it); /admin/departments needs admin.read. */
  const { data: departments } = useResource("/masters/departments", { limit: 200 }, { skip: !creating });

  const toast = useToast();
  const access = useStoreAccess();
  const mayRaise = access.mayRaiseMro;
  const mayPost = access.mayIssueMro;

  const setLine = (key, patch) => setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) }));

  /* Free stock of each picked item in the chosen store. */
  const stockKey = form.lines.map((l) => `${l.item?._id || ""}`).join(",") + `@${form.warehouse}`;
  useEffect(() => {
    if (!creating) return;
    form.lines.forEach((l) => {
      if (!l.item || !form.warehouse) { if (l.stock) setLine(l.key, { stock: null }); return; }
      get(`/inventory/availability/${l.item._id}`, { warehouse: form.warehouse }, { silent: true })
        .then(({ data }) => setLine(l.key, { stock: data }))
        .catch(() => setLine(l.key, { stock: { unknown: true } }));
    });
  }, [stockKey, creating]); // eslint-disable-line react-hooks/exhaustive-deps

  const charged = form.machine || form.department || form.costCentre;
  const picked = form.lines.filter((l) => l.item && Number(l.quantity) > 0);
  const over = picked.filter((l) => l.stock && !l.stock.unknown && Number(l.quantity) > Number(l.stock.free) + 1e-9);
  const problems = [
    !form.warehouse && "Choose the store the material comes from.",
    !charged && "Charge it to a machine, a department or a cost centre.",
    !picked.length && "Add at least one item with a quantity.",
    ...over.map((l) => `${l.item.name}: ${fmtNum(l.quantity)} asked, only ${fmtNum(l.stock.free)} free in this store.`),
  ].filter(Boolean);

  const run = async (fn, message) => {
    setBusy(true);
    try { await fn(); if (message) toast.success(message); reload(); }
    catch (err) { toast.error(err?.response?.data?.error?.message || err.message || "That did not work"); }
    finally { setBusy(false); }
  };

  const create = async () => {
    setBusy(true); setFormErr(null);
    try {
      const { data } = await post("/store/mro-issues", {
        purpose: form.purpose, machine: form.machine || undefined, department: form.department || undefined, costCentre: form.costCentre || undefined,
        warehouse: form.warehouse, issuedToName: form.issuedToName || undefined, remarks: form.remarks || undefined,
        lines: picked.map((l) => ({ item: l.item._id, quantity: Number(l.quantity), remarks: l.remarks || undefined })),
      }, { silent: true });
      setCreating(false); setForm(blankForm());
      toast.success(`${data.number} raised — send it for approval before the material moves`);
      reload();
    } catch (err) { setFormErr(err?.response?.data?.error?.message || err.message || "That did not work"); }
    finally { setBusy(false); }
  };

  const list = rows || [];
  const totals = useMemo(() => ({ value: list.reduce((t, m) => t + Number(m.totalValue || 0), 0) }), [list]);

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="MRO issues"
        subtitle="Consumables, spares and tooling drawn for upkeep rather than for a work order"
        actions={<>
          <button className="btn btn-ghost" onClick={reload} disabled={loading}><RefreshCw size={14} /> Refresh</button>
          {mayRaise && <button className="btn btn-signal" onClick={() => { setForm(blankForm()); setFormErr(null); setCreating(true); }}><Plus size={14} /> New MRO issue</button>}
        </>}
      />

      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            {TABS.map((t) => <button key={t.key || "all"} className={`chip${status === t.key ? " is-on" : ""}`} onClick={() => setStatus(t.key)}>{t.label}</button>)}
          </div>
          <label className="queue-search"><Search size={14} aria-hidden="true" /><span className="sr-only">Search</span>
            <input className="input" placeholder="Slip no., item, issued to, cost centre…" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
        </div>
        <div className="queue-views" style={{ padding: "0 14px 10px", flexWrap: "wrap" }}>
          <button className={`chip${!purpose ? " is-on" : ""}`} onClick={() => setPurpose("")}>Any purpose</button>
          {PURPOSES.map(([k, l]) => <button key={k} className={`chip${purpose === k ? " is-on" : ""}`} onClick={() => setPurpose(k)}>{l}</button>)}
          {list.length > 0 && <span className="muted cr-small">{list.length} issue{list.length === 1 ? "" : "s"} · {fmtMoney(totals.value)}</span>}
        </div>

        {loading && !rows && <Skeleton height={220} />}
        {rows && !list.length && (
          <div style={{ padding: 24 }}>
            <EmptyState title={search || purpose ? "Nothing matches" : "Nothing here"}
              body={search || purpose ? "Try another word, or clear the purpose filter." : "Material drawn against a work order goes through the BOM path instead. This screen is for everything else the store hands out."}
              action={mayRaise && !search ? <button className="btn btn-signal" onClick={() => setCreating(true)}>New MRO issue</button> : null} />
          </div>
        )}
        <ul className="dsk-orders">
          {list.map((m) => {
            const isOpen = Boolean(open[m._id]);
            return (
              <li key={m._id} className="dsk-order">
                <div className="dsk-order__head">
                  <button type="button" className="dsk-order__toggle" aria-expanded={isOpen} onClick={() => setOpen((o) => ({ ...o, [m._id]: !o[m._id] }))}>
                    <ChevronDown size={16} className={`dsk-chev${isOpen ? " is-open" : ""}`} aria-hidden="true" />
                    <span>
                      <b className="mono-xs">{m.number}</b>{" "}
                      <span className={`s-chip ${m.purpose === "BREAKDOWN" ? "s-chip--bad" : "s-chip--neutral"}`}>{PURPOSE_LABEL[m.purpose] || m.purpose}</span>
                      <div className="muted cr-small">
                        {fmtDate(m.date)} · {m.warehouse?.code || "—"} · {m.machine ? <><Wrench size={11} style={{ verticalAlign: -1 }} /> {m.machine.code} {m.machine.name}</> : m.department ? <><Building2 size={11} style={{ verticalAlign: -1 }} /> {m.department.name}</> : m.costCentre || "—"}
                        {m.issuedToName ? ` · to ${m.issuedToName}` : ""}
                      </div>
                    </span>
                  </button>
                  <span className="dsk-order__meta">
                    <span className="muted">{m.lines?.length || 0} item{m.lines?.length === 1 ? "" : "s"}</span>
                    <b>{fmtMoney(m.totalValue)}</b>
                    <StatusPill value={m.status} />
                    <PrintButton path={`mro-issues/${m._id}`} label="Slip" className="btn btn-sm btn-ghost" />
                    {m.status === "DRAFT" && mayRaise && (
                      <button className="btn btn-sm btn-signal" disabled={busy} onClick={() => run(() => post(`/store/mro-issues/${m._id}/submit`, {}, { silent: true }), "Sent for approval")}><Send size={12} /> Submit</button>
                    )}
                    {m.status === "APPROVED" && mayPost && (
                      <button className="btn btn-sm btn-signal" disabled={busy} onClick={() => run(() => post(`/store/mro-issues/${m._id}/post`, {}, { silent: true }), "Issued and stock updated")}>Issue and post</button>
                    )}
                  </span>
                </div>
                {isOpen && (
                  <div className="dsk-lines">
                    <div className="table-wrap"><table className="grid-table compact dsk-table">
                      <thead><tr><th>Item</th><th>Group</th><th className="num">Quantity</th><th className="num">Value</th><th>Note</th></tr></thead>
                      <tbody>{(m.lines || []).map((l) => (
                        <tr key={l._id}>
                          <td data-label="Item"><ItemCell item={l.item} /></td>
                          <td data-label="Group">{l.item?.materialGroup ? <span className="grp-tag"><b>{l.item.materialGroup.code}</b> {l.item.materialGroup.name}</span> : <span className="muted">—</span>}</td>
                          <td data-label="Quantity" className="num">{fmtNum(l.quantity)} {l.uom?.code || ""}</td>
                          <td data-label="Value" className="num">{m.status === "POSTED" ? fmtMoney(l.value) : "—"}</td>
                          <td data-label="Note" className="muted cr-small">{[l.batchNo && `batch ${l.batchNo}`, l.remarks].filter(Boolean).join(" · ") || "—"}</td>
                        </tr>
                      ))}</tbody>
                    </table></div>
                    {m.remarks && <p className="muted cr-small" style={{ margin: "6px 0" }}>{m.remarks}</p>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Panel>

      <Modal open={creating} onClose={() => setCreating(false)} title="Draw material for maintenance or operations"
        footer={<>
          <button className="btn" onClick={() => setCreating(false)}>Cancel</button>
          <button className="btn btn-signal" disabled={busy || problems.length > 0} onClick={create}>{busy ? "Raising…" : "Raise issue"}</button>
        </>}>
        <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>
          For material a BOM asks for, use the work order's material check instead — it nets the shortfall and keeps the consumption against the job.
        </div>

        <div className="field-row">
          <Field label="Purpose">
            <Select value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value })} options={PURPOSES.map(([value, label]) => ({ value, label }))} />
          </Field>
          <Field label="From store *">
            <Select value={form.warehouse} onChange={(e) => setForm({ ...form, warehouse: e.target.value })} options={(warehouses || []).map((w) => ({ value: w._id, label: `${w.code} — ${w.name}` }))} />
          </Field>
          <Field label="Issued to">
            <TextInput value={form.issuedToName} onChange={(e) => setForm({ ...form, issuedToName: e.target.value })} placeholder="Name on the slip" />
          </Field>
        </div>

        <div className="eyebrow" style={{ margin: "12px 0 4px" }}>Charge it to *</div>
        <p className="hint" style={{ marginTop: 0 }}>One of these is required. An issue charged to nothing cannot be accounted for later.</p>
        <div className="field-row">
          <Field label="Machine">
            <Select value={form.machine} onChange={(e) => setForm({ ...form, machine: e.target.value, department: "", costCentre: "" })} options={(machines || []).map((m) => ({ value: m._id, label: `${m.code} — ${m.name}` }))} />
          </Field>
          <Field label="Department">
            <Select value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value, machine: "", costCentre: "" })} options={(departments || []).map((d) => ({ value: d._id, label: `${d.code} — ${d.name}` }))} />
          </Field>
          <Field label="Cost centre">
            <TextInput value={form.costCentre} onChange={(e) => setForm({ ...form, costCentre: e.target.value, machine: "", department: "" })} />
          </Field>
        </div>

        <div className="eyebrow" style={{ margin: "14px 0 6px" }}>Material</div>
        <p className="hint" style={{ marginTop: 0 }}>Type part of the name or code, or pick a material group in the list.</p>
        <div className="mro-lines">
          {form.lines.map((l, idx) => {
            const free = l.stock && !l.stock.unknown ? Number(l.stock.free) : null;
            const tooMuch = free != null && Number(l.quantity) > free + 1e-9;
            return (
              <div key={l.key} className="mro-line">
                <div className="mro-line__item">
                  <ItemPicker value={l.item} onChange={(it) => setLine(l.key, { item: it, stock: null })} exclude={form.lines.filter((x) => x.key !== l.key && x.item).map((x) => String(x.item._id))} placeholder={`Item ${idx + 1} — search by name or code…`} />
                  {l.item && (
                    <div className="cr-small" style={{ marginTop: 4 }}>
                      {l.item.materialGroup?.code && <span className="grp-tag"><b>{l.item.materialGroup.code}</b> {l.item.materialGroup.name}</span>}{" "}
                      {!form.warehouse ? <span className="muted">choose the store to see stock</span>
                        : !l.stock ? <span className="muted">checking stock…</span>
                          : l.stock.unknown ? <span className="muted">stock not visible to you</span>
                            : <span className={free > 0 ? "muted" : "cr-late"}>{fmtNum(free)} {l.item.uom?.code || ""} free in this store</span>}
                    </div>
                  )}
                </div>
                <label className="mro-line__qty">
                  <span className="sr-only">Quantity</span>
                  <input className={`input num-input${tooMuch ? " is-invalid" : ""}`} type="number" min="0" step="any" inputMode="decimal" placeholder="Qty" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} aria-invalid={tooMuch || undefined} />
                  {l.item?.uom?.code && <span className="muted cr-small">{l.item.uom.code}</span>}
                </label>
                <input className="input mro-line__note" placeholder="Note" value={l.remarks} onChange={(e) => setLine(l.key, { remarks: e.target.value })} aria-label="Note" />
                {form.lines.length > 1 && (
                  <button className="btn btn-sm btn-ghost" aria-label="Remove line" onClick={() => setForm((f) => ({ ...f, lines: f.lines.filter((x) => x.key !== l.key) }))}><Trash2 size={13} /></button>
                )}
              </div>
            );
          })}
        </div>
        <button className="btn btn-sm btn-ghost" style={{ marginTop: 8 }} onClick={() => setForm((f) => ({ ...f, lines: [...f.lines, emptyLine()] }))}><Plus size={12} /> Add item</button>

        <Field label="Remarks">
          <TextArea rows={2} value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} />
        </Field>
        {problems.length > 0 && (form.warehouse || picked.length > 0) && <ul className="pc-issues">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        {formErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {formErr}</div>}
      </Modal>
    </>
  );
}
