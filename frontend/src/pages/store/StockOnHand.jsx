import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Boxes, CircleCheck, CircleSlash, TriangleAlert, ArrowDownToLine, ShieldCheck, Plus, Layers, ArrowDownRight, ArrowUpRight } from "lucide-react";
import { api, get } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { DataTable } from "../../components/DataTable.jsx";
import { GroupTabs } from "../../components/GroupTabs.jsx";
import { PageHeader, Drawer, StatusPill, fmtDate, fmtDateTime, fmtMoney, fmtNum, EmptyState } from "../../components/primitives.jsx";
import { StockBalances } from "../StockScreens.jsx";
import "../../styles/stock.css";

/**
 * Store › Stock on hand — one row per item (GET /inventory/stock-on-hand), every active item
 * included, so items with nothing in stock appear under Zero instead of being missing.
 *
 *   On hand    physical, every store       Reserved   held for released work orders
 *   Available  usable stores − reserved    Issued     everything gone out to use
 *
 * The figures are the balances the ledger keeps; nothing here edits them. "Stock check"
 * compares every balance with its ledger and reports differences (read only).
 */
const FILTERS = [
  { key: "all", label: "All items", icon: Boxes, tone: "all" },
  { key: "available", label: "Available", icon: CircleCheck, tone: "ok" },
  { key: "zero", label: "Zero stock", icon: CircleSlash, tone: "zero" },
  { key: "low", label: "Low stock", icon: TriangleAlert, tone: "low" },
  { key: "negative", label: "Negative", icon: TriangleAlert, tone: "neg" },
];
const HINT = {
  all: "Every active item, whether or not it has stock.",
  available: "Items with stock that can be issued now (available above 0).",
  zero: "Items with exactly 0 available — nothing to issue.",
  low: "Items with a reorder level whose available stock is below it.",
  negative: "A balance below zero, or more reserved than there is. These need correcting.",
};
const STATUS = { AVAILABLE: { label: "Available", tone: "ok" }, ZERO: { label: "Zero", tone: "neutral" }, NEGATIVE: { label: "Negative", tone: "alert" } };
const MOVE_LABEL = {
  OPENING: "Opening", RECEIPT: "GRN receipt", ISSUE: "Issue", TRANSFER_IN: "Transfer in", TRANSFER_OUT: "Transfer out", ADJUSTMENT: "Adjustment",
  PRODUCTION_CONSUME: "Issue to work order", PRODUCTION_OUTPUT: "Production output", SCRAP: "Scrap", RETURN_IN: "Return to store", RETURN_OUT: "Return to supplier",
  SALES_DELIVERY: "Dispatch", MRO_ISSUE: "MRO issue", GATE_PASS_OUT: "Gate pass out", GATE_PASS_IN: "Gate pass back",
};
const saveBlob = (blob, name) => { const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name }); document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };

export default function StockOnHand() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "batches" ? "batches" : "items";
  const filter = FILTERS.some((f) => f.key === params.get("filter")) ? params.get("filter") : "all";
  const [query, setQuery] = useState({ page: 1, limit: 50, q: params.get("q") || undefined });
  const [warehouse, setWarehouse] = useState(params.get("warehouse") || "");
  const [group, setGroup] = useState("");
  const [scope, setScope] = useState("materials");
  const [sort, setSort] = useState("name");
  const [openItem, setOpenItem] = useState(null);
  const [check, setCheck] = useState(null);
  const [checking, setChecking] = useState(false);
  const [exporting, setExporting] = useState(false);

  const qp = { ...query, filter, warehouse: warehouse || undefined, group: group || undefined, scope, sort };
  const { data, meta, loading, refreshing, error, reload } = useResource(view === "items" ? "/inventory/stock-on-hand" : null, qp,
    { skip: view !== "items", live: ["StockLedgerEntry", "Grn", "MaterialIssue", "StoreRequisition", "inventory"] });
  const { data: warehouses } = useResource("/masters/warehouses", { limit: 50 }, { skip: view !== "items" });
  const counts = meta?.counts || {};
  const totals = meta?.totals || {};

  const setFilter = (key) => { const n = new URLSearchParams(params); if (key === "all") n.delete("filter"); else n.set("filter", key); n.delete("view"); setParams(n, { replace: true }); setQuery((x) => ({ ...x, page: 1 })); };
  const setView = (v) => { const n = new URLSearchParams(params); if (v === "items") n.delete("view"); else n.set("view", v); setParams(n, { replace: true }); };

  const runCheck = async () => {
    setChecking(true);
    try { setCheck((await get("/inventory/reconciliation", { warehouse: warehouse || undefined })).data); } catch (e) { setCheck({ error: e.message || "The check did not run." }); } finally { setChecking(false); }
  };
  useEffect(() => { if (params.get("check") === "1") runCheck(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const exportCsv = async () => {
    setExporting(true);
    try {
      const res = await api.get("/inventory/stock-on-hand", { params: { ...qp, page: undefined, limit: undefined, format: "csv" }, responseType: "blob" });
      const name = /filename="([^"]+)"/.exec(res.headers?.["content-disposition"] || "")?.[1] || `stock-on-hand-${filter}.csv`;
      saveBlob(res.data instanceof Blob ? res.data : new Blob([res.data], { type: "text/csv" }), name);
    } finally { setExporting(false); }
  };

  const openRow = useCallback(row => setOpenItem(row._id), []);
  const columns = useMemo(() => [
    { key: "name", header: "Item", render: (r) => (
      <div className="soh-item">
        <span className="item-cell__name">{r.name || r.sku || "—"}</span>
        <span className="soh-item__meta">
          {r.sku && <span className="item-cell__code">{r.sku}</span>}
          {r.materialGroup && <span className="grp-tag"><b>{r.materialGroup.code}</b></span>}
        </span>
      </div>
    ) },
    { key: "status", header: "Status", render: (r) => (
      <span className="soh-status">
        <StatusPill value={STATUS[r.status]?.label || r.status} tone={STATUS[r.status]?.tone || "neutral"} />
        {r.low && <span className="pill pill--warn" title={`Reorder level ${fmtNum(r.reorderLevel, 3)}`}>Low</span>}
      </span>
    ) },
    { key: "onHand", header: "On hand", align: "right", mono: true, render: (r) => <span className={`soh-nowrap${r.onHand < 0 ? " soh-neg" : ""}`}>{fmtNum(r.onHand, 3)} <span className="muted">{r.uom}</span></span> },
    { key: "reserved", header: "Reserved", align: "right", mono: true, render: (r) => <span className="soh-nowrap">{r.reserved ? fmtNum(r.reserved, 3) : <span className="muted">—</span>}</span> },
    { key: "available", header: "Available", align: "right", mono: true, render: (r) => <strong className={`soh-nowrap${r.available < 0 ? " soh-neg" : r.available === 0 ? " muted" : ""}`}>{fmtNum(r.available, 3)}</strong> },
    { key: "reorderLevel", header: "Reorder at", align: "right", mono: true, render: (r) => <span className="soh-nowrap">{r.reorderLevel ? fmtNum(r.reorderLevel, 3) : <span className="muted">—</span>}</span> },
    { key: "onOrder", header: "On order", align: "right", mono: true, render: (r) => <span className="soh-nowrap">{r.onOrder ? fmtNum(r.onOrder, 3) : <span className="muted">—</span>}</span> },
    { key: "issued", header: "Issued", align: "right", mono: true, render: (r) => <span className="soh-nowrap">{r.issued ? fmtNum(r.issued, 3) : <span className="muted">—</span>}</span> },
    { key: "value", header: "Value", align: "right", mono: true, render: (r) => <span className="soh-nowrap">{fmtMoney(r.value)}</span> },
    { key: "stores", header: "Stores", render: (r) => (r.stores.length
      ? <span className="soh-stores">{r.stores.slice(0, 3).map((s) => <span key={s.warehouse?._id} className={`soh-store${s.quantity < 0 ? " is-neg" : ""}`} title={s.warehouse?.name}>{s.warehouse?.code} {fmtNum(s.quantity, 3)}</span>)}{r.stores.length > 3 && <span className="muted">+{r.stores.length - 3}</span>}</span>
      : <span className="muted">—</span>) },
    { key: "lastMovementAt", header: "Last moved", mono: true, render: (r) => <span className="soh-nowrap">{r.lastMovementAt ? fmtDate(r.lastMovementAt) : <span className="muted">never</span>}</span> },
  ], []);

  const allCount = Number(counts.all || 0);

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="Stock on hand"
        subtitle={view === "items"
          ? `${fmtNum(totals.items || 0, 0)} item${totals.items === 1 ? "" : "s"} · ${fmtMoney(totals.value || 0)} at moving average${warehouse ? " in this store" : ""}`
          : "Each batch in each store, in the order issues draw them (FIFO)."}
        actions={
          <div className="soh-actions">
            <button type="button" className="btn btn--sm" onClick={runCheck} disabled={checking}><ShieldCheck size={14} aria-hidden="true" /> {checking ? "Checking…" : "Stock check"}</button>
            {view === "items" && <button type="button" className="btn btn--sm" onClick={exportCsv} disabled={exporting}><ArrowDownToLine size={14} aria-hidden="true" /> {exporting ? "Exporting…" : "Export"}</button>}
            {can("inventory.create") && <Link className="btn btn--primary btn--sm" to="/inventory/movements/new"><Plus size={14} aria-hidden="true" /> Transfer / adjust / count</Link>}
          </div>
        }
      />

      {check && <StockCheck result={check} onClose={() => setCheck(null)} onOpenItem={(id) => setOpenItem(id)} />}

      <div className="soh-viewtabs" role="tablist" aria-label="View">
        <button type="button" role="tab" aria-selected={view === "items"} className={`tab${view === "items" ? " active" : ""}`} onClick={() => setView("items")}><Boxes size={14} aria-hidden="true" /> Items</button>
        <button type="button" role="tab" aria-selected={view === "batches"} className={`tab${view === "batches" ? " active" : ""}`} onClick={() => setView("batches")}><Layers size={14} aria-hidden="true" /> Batches (FIFO)</button>
      </div>

      {view === "batches" ? <StockBalances embedded /> : (
        <>
          <div className="soh-tiles" role="tablist" aria-label="Stock filter">
            {FILTERS.map((f) => {
              const Icon = f.icon;
              const n = counts[f.key];
              const pct = f.key !== "all" && allCount > 0 && n != null ? Math.round((Number(n) / allCount) * 100) : null;
              return (
                <button key={f.key} type="button" role="tab" aria-selected={filter === f.key} className={`soh-tile soh-tile--${f.tone}${filter === f.key ? " is-on" : ""}`} onClick={() => setFilter(f.key)} title={HINT[f.key]}>
                  <span className="soh-tile__top">
                    <span className="soh-tile__label"><Icon size={14} aria-hidden="true" /> {f.label}</span>
                    {pct != null && <span className="soh-tile__pct">{pct}%</span>}
                  </span>
                  <span className="soh-tile__n">{n == null ? "…" : fmtNum(n, 0)}</span>
                </button>
              );
            })}
          </div>
          <p className="soh-hint muted">{HINT[filter]}</p>
          <GroupTabs value={group} onChange={(g) => { setGroup(g || ""); setQuery((x) => ({ ...x, page: 1 })); }} />
          <DataTable
            columns={columns}
            rows={data || []}
            meta={meta}
            loading={loading}
            refreshing={refreshing}
            error={error}
            query={query}
            onQueryChange={(n) => setQuery({ ...query, ...n })}
            onReload={reload}
            onRowClick={openRow}
            searchPlaceholder="Item code or name"
            emptyTitle={filter === "negative" ? "No negative stock" : filter === "low" ? "Nothing is below its reorder level" : filter === "zero" ? "No item is at zero" : "No items"}
            emptyBody={filter === "negative" ? "Every balance is zero or more and nothing is reserved beyond stock." : "Change the filter or the search."}
            toolbar={<>
              <select className="select" aria-label="Store" style={{ width: "auto", height: 32 }} value={warehouse} onChange={(e) => { setWarehouse(e.target.value); setQuery((x) => ({ ...x, page: 1 })); }}>
                <option value="">All stores</option>
                {(warehouses || []).map((w) => <option key={w._id} value={w._id}>{w.code} — {w.name}</option>)}
              </select>
              <select className="select" aria-label="Items" style={{ width: "auto", height: 32 }} value={scope} onChange={(e) => { setScope(e.target.value); setQuery((x) => ({ ...x, page: 1 })); }}>
                <option value="materials">Item Master (materials)</option>
                <option value="products">Products (finished goods)</option>
                <option value="all">Everything</option>
              </select>
              <select className="select" aria-label="Sort" style={{ width: "auto", height: 32 }} value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="name">Sort: name</option>
                <option value="available">Sort: least available</option>
                <option value="value">Sort: highest value</option>
                <option value="issued">Sort: most issued</option>
                <option value="recent">Sort: last moved</option>
              </select>
            </>}
          />
        </>
      )}

      <ItemStockDrawer itemId={openItem} warehouse={warehouse} onClose={() => setOpenItem(null)} />
    </>
  );
}

/* The read-only stock check: what disagrees with the ledger, and nothing changed. */
function StockCheck({ result, onClose, onOpenItem }) {
  if (result.error) return <div className="banner banner--alert" role="alert">{result.error}</div>;
  const groups = [
    ["quantity", "Balance differs from the ledger", (x) => `ledger ${fmtNum(x.ledger, 3)} · balance ${fmtNum(x.balance, 3)} (${x.difference > 0 ? "+" : ""}${fmtNum(x.difference, 3)})`],
    ["value", "Value differs from the ledger", (x) => `ledger ${fmtMoney(x.ledger)} · balance ${fmtMoney(x.balance)}`],
    ["negative", "Below zero", (x) => `balance ${fmtNum(x.balance, 3)}`],
    ["overReserved", "Reserved beyond stock", (x) => `reserved ${fmtNum(x.reserved, 3)} of ${fmtNum(x.balance, 3)}`],
    ["reservedMismatch", "Reserved total does not match open reservations", (x) => `on balance ${fmtNum(x.reservedOnBalance, 3)} · open ${fmtNum(x.openReservations, 3)}`],
    ["missingBalance", "Ledger rows with no balance", (x) => `ledger ${fmtNum(x.ledger, 3)}`],
    ["orphan", "Stock held for an item no longer in the masters", (x) => `${x.warehouse} · ${fmtNum(x.balance, 3)}`],
  ].filter(([k]) => (result[k] || []).length);
  return (
    <section className={`soh-check ${result.ok ? "is-ok" : "is-bad"}`} aria-label="Stock check">
      <div className="soh-check__head">
        <strong>{result.ok ? <><CircleCheck size={15} aria-hidden="true" /> Stock check: every balance agrees with the ledger</> : <><TriangleAlert size={15} aria-hidden="true" /> Stock check: {result.issues} thing{result.issues === 1 ? "" : "s"} to look at</>}</strong>
        <span className="muted">{fmtNum(result.balances, 0)} balances checked · {fmtDateTime(result.checkedAt)}</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={onClose}>Close</button>
      </div>
      {!result.ok && (
        <>
          <p className="muted soh-check__note">Nothing was changed. Correct a real difference with a reasoned adjustment or a physical count, so the correction is on the ledger too.</p>
          {groups.map(([k, title, fmt]) => (
            <div key={k} className="soh-check__group">
              <h4>{title} <span className="muted">({result[k].length})</span></h4>
              <ul>
                {result[k].slice(0, 8).map((x, i) => (
                  <li key={i}>
                    {x.itemId && k !== "orphan" ? <button type="button" className="soh-link" onClick={() => onOpenItem(x.itemId)}>{x.item || x.itemId}</button> : <span>{x.item || x.itemId}</span>}
                    {x.warehouse && k !== "orphan" && <span className="muted"> · {x.warehouse}{x.batchNo ? ` · ${x.batchNo}` : ""}</span>}
                    <span className="mono-xs"> — {fmt(x)}</span>
                  </li>
                ))}
                {result[k].length > 8 && <li className="muted">and {result[k].length - 8} more</li>}
              </ul>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

function ItemStockDrawer({ itemId, warehouse, onClose }) {
  const { data: d, loading } = useResource(itemId ? `/inventory/stock-on-hand/${itemId}` : null, { warehouse: warehouse || undefined }, { skip: !itemId });
  const [tab, setTab] = useState("stores");
  useEffect(() => { setTab("stores"); }, [itemId]);
  const figures = useMemo(() => (d ? [
    ["On hand", fmtNum(d.onHand, 3), d.onHand < 0], ["Usable", fmtNum(d.usable, 3)], ["Reserved", fmtNum(d.reserved, 3)], ["Available", fmtNum(d.available, 3), d.available < 0, true],
    ["Reorder level", d.reorderLevel ? fmtNum(d.reorderLevel, 3) : "—"], ["On order", d.onOrder ? fmtNum(d.onOrder, 3) : "—"],
    ["Issued", fmtNum(d.issued, 3)], ["Returned", fmtNum(d.returned, 3)], ["Received", fmtNum(d.received, 3)],
    ["Avg cost", fmtMoney(d.avgCost)], ["Value", fmtMoney(d.value)], ["Last moved", d.lastMovementAt ? fmtDate(d.lastMovementAt) : "never"],
  ] : []), [d]);
  return (
    <Drawer open={Boolean(itemId)} onClose={onClose} width={760}
      title={d ? `${d.item.sku} — ${d.item.name}` : "Item stock"}
      subtitle={d ? [d.item.materialGroup?.code, d.item.uom, STATUS[d.status]?.label, d.low ? "below reorder level" : null].filter(Boolean).join(" · ") : ""}>
      {loading && !d ? <p className="muted">Loading…</p> : !d ? null : (
        <div className="soh-detail">
          <div className={`soh-ledgercheck ${d.ledgerCheck.ok ? "is-ok" : "is-bad"}`}>
            {d.ledgerCheck.ok
              ? <><CircleCheck size={14} aria-hidden="true" /> Balances agree with the ledger ({d.movements} movement{d.movements === 1 ? "" : "s"}).</>
              : <><TriangleAlert size={14} aria-hidden="true" /> {d.ledgerCheck.mismatches.length} balance(s) differ from the ledger: {d.ledgerCheck.mismatches.map((m) => `${m.warehouse}${m.batchNo ? ` ${m.batchNo}` : ""} ledger ${fmtNum(m.ledger, 3)} vs ${fmtNum(m.balance, 3)}`).join("; ")}</>}
            {d.negativeReason && <div className="soh-neg">{d.negativeReason}</div>}
          </div>
          <dl className="soh-figs">
            {figures.map(([k, v, neg, strong]) => <div key={k} className={strong ? "is-key" : ""}><dt>{k}</dt><dd className={neg ? "soh-neg" : ""}>{v}</dd></div>)}
          </dl>
          <div className="soh-viewtabs" role="tablist">
            {[["stores", `Stores & batches (${d.batches.length})`], ["history", `History (${d.history.length}${d.movements > d.history.length ? ` of ${d.movements}` : ""})`], ["reservations", `Reservations (${d.reservations.length})`]].map(([k, l]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tab${tab === k ? " active" : ""}`} onClick={() => setTab(k)}>{l}</button>
            ))}
          </div>
          {tab === "stores" && (d.batches.length ? (
            <div className="table-wrap"><table className="table soh-mini">
              <thead><tr><th>Store</th><th>Batch</th><th className="num">Quantity</th><th className="num">Reserved</th><th className="num">Avg cost</th><th className="num">Value</th><th>Last moved</th></tr></thead>
              <tbody>{d.batches.map((b, i) => <tr key={i}><td className="mono-xs">{b.warehouse}</td><td className="mono-xs">{b.batchNo || "unbatched"}</td><td className={`num${b.quantity < 0 ? " soh-neg" : ""}`}>{fmtNum(b.quantity, 3)}</td><td className="num">{b.reserved ? fmtNum(b.reserved, 3) : "—"}</td><td className="num">{fmtMoney(b.avgCost)}</td><td className="num">{fmtMoney(b.value)}</td><td>{fmtDate(b.lastMovementAt)}</td></tr>)}</tbody>
            </table></div>
          ) : <EmptyState title="Nothing in stock" body="No store holds this item." />)}
          {tab === "history" && (d.history.length ? (
            <div className="table-wrap"><table className="table soh-mini">
              <thead><tr><th>When</th><th>Movement</th><th className="num">Qty</th><th>Store · batch</th><th className="num">Balance after</th><th>Reference</th><th>By</th></tr></thead>
              <tbody>{d.history.map((h) => (
                <tr key={h._id} title={h.remarks || ""}>
                  <td className="mono-xs">{fmtDateTime(h.postedAt)}</td>
                  <td>{MOVE_LABEL[h.movementType] || h.movementType}</td>
                  <td className="num" style={{ color: h.direction === "IN" ? "var(--ok)" : "var(--alert)" }}>{h.direction === "IN" ? <ArrowDownRight size={11} aria-hidden="true" /> : <ArrowUpRight size={11} aria-hidden="true" />} {fmtNum(h.quantity, 3)}</td>
                  <td className="mono-xs">{h.warehouse}{h.batchNo ? ` · ${h.batchNo}` : ""}</td>
                  <td className="num">{fmtNum(h.balanceAfter, 3)}</td>
                  <td className="mono-xs">{h.referenceNumber || h.referenceType}</td>
                  <td>{h.postedBy || <span className="muted">system</span>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          ) : <EmptyState title="No movements" body="This item has never moved." />)}
          {tab === "reservations" && (d.reservations.length ? (
            <ul className="soh-res">{d.reservations.map((r) => <li key={r._id}><b>{r.referenceNumber || r.referenceType}</b> <span className="muted">reserved {fmtNum(r.quantity, 3)} · issued {fmtNum(r.consumed, 3)} · still held {fmtNum(r.open, 3)} · since {fmtDate(r.createdAt)}</span></li>)}</ul>
          ) : <EmptyState title="Nothing reserved" body="No released work order is holding this item." />)}
        </div>
      )}
    </Drawer>
  );
}
