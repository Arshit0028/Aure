import { useEffect, useState } from "react";
import { LayoutGrid, List } from "lucide-react";
import { api } from "../../api/client.js";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel } from "../../components/primitives.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import "../../styles/easy-workspace.css";

/**
 * Cost analysis — standard against actual.
 *   Purchase price variance   every posted receipt priced against the item's standard
 *   BOM cost                  a BOM at standard and at the latest purchase prices
 *   Work order cost           actual (issues, oldest batch first at its own cost) vs standard
 *   Batch trace               where a batch came from and where it went
 * Adverse (costs more) is red; favourable is green.
 */
import { unwrap } from "../../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const inr = (n) => (n == null ? "—" : `₹${Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const num = (n) => (n == null ? "—" : Number(n).toLocaleString("en-IN", { maximumFractionDigits: 3 }));
const RED = "var(--alert, #b91c1c)";
const GREEN = "var(--ok, #15803d)";
const tone = (kind) => (kind === "ADVERSE" ? RED : kind === "FAVOURABLE" ? GREEN : undefined);
const signed = (v) => (v > 0 ? `+${inr(v)}` : inr(v));
function Var({ v }) {
  if (!v || v.kind === "NONE") return <span className="muted">—</span>;
  return <span style={{ color: tone(v.kind), fontWeight: 600 }}>{signed(v.impact ?? v.perUnit)}{v.pct != null ? ` (${v.pct > 0 ? "+" : ""}${v.pct}%)` : ""}</span>;
}
const TABS = [["PPV", "Purchase price variance"], ["BOM", "BOM cost"], ["WO", "Work order cost"], ["TRACE", "Batch trace"]];

export default function CostAnalysis() {
  const toast = useToast();
  const [tab, setTab] = useState("PPV");
  const [viewMode, setViewMode] = useState("cards");
  const [ppv, setPpv] = useState(null);
  const [days, setDays] = useState(90);
  const [boms, setBoms] = useState([]);
  const [bomId, setBomId] = useState("");
  const [bom, setBom] = useState(null);
  const [wos, setWos] = useState([]);
  const [woId, setWoId] = useState("");
  const [wo, setWo] = useState(null);
  const [batch, setBatch] = useState("");
  const [trace, setTrace] = useState(null);

  useEffect(() => { api.get("/cost-analysis/purchase-variances", { params: { days } }).then((r) => setPpv(unwrap(r))).catch((e) => toast.error(err(e))); }, [days]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    api.get("/production/boms", { params: { limit: 200, status: "APPROVED" } }).then((r) => setBoms(unwrap(r) || [])).catch(() => {});
    api.get("/cost-analysis/work-orders").then((r) => setWos(unwrap(r) || [])).catch(() => {});
  }, []);
  useEffect(() => { if (bomId) api.get(`/cost-analysis/boms/${bomId}`).then((r) => setBom(unwrap(r))).catch((e) => toast.error(err(e))); }, [bomId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (woId) api.get(`/cost-analysis/work-orders/${woId}`).then((r) => setWo(unwrap(r))).catch((e) => toast.error(err(e))); }, [woId]); // eslint-disable-line react-hooks/exhaustive-deps

  const viewToggle = (
    <div className="prod-view-toggle" role="group" aria-label="View layout">
      <button type="button" className={viewMode === "cards" ? "is-on" : ""} onClick={() => setViewMode("cards")}><LayoutGrid size={13} /> Cards</button>
      <button type="button" className={viewMode === "list" ? "is-on" : ""} onClick={() => setViewMode("list")}><List size={13} /> Table</button>
    </div>
  );

  return (
    <>
      <PageHeader eyebrow="Costing" title="Cost analysis" subtitle="Standard against actual — purchase prices, BOMs, work orders and batches. Red costs more than standard; green costs less." />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {TABS.map(([k, l]) => <button key={k} className={`chip${tab === k ? " is-on" : ""}`} onClick={() => setTab(k)}>{l}</button>)}
        </div>
        {tab !== "TRACE" && viewToggle}
      </div>

      {tab === "PPV" && (
        <Panel title="Receipts priced against standard" padded={false}>
          <div className="ca-toolbar">
            <div className="ca-toolbar__left">
              <label className="ca-inline-select">
                <span>Last</span>
                <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                  {[30, 90, 180, 365].map((d) => <option key={d} value={d}>{d} days</option>)}
                </select>
              </label>
              {ppv && (
                <div className="ca-kpis">
                  <span className="ca-kpi-chip">Adverse <strong style={{ color: RED }}>{inr(ppv.summary.adverse)}</strong></span>
                  <span className="ca-kpi-chip">Favourable <strong style={{ color: GREEN }}>{inr(ppv.summary.favourable)}</strong></span>
                  <span className="ca-kpi-chip">Net <strong style={{ color: ppv.summary.net > 0 ? RED : ppv.summary.net < 0 ? GREEN : undefined }}>{signed(ppv.summary.net)}</strong></span>
                </div>
              )}
            </div>
          </div>
          {ppv && !ppv.rows.length ? (
            <p className="muted" style={{ padding: 14 }}>No posted receipts of items with a standard cost in this period.</p>
          ) : viewMode === "cards" ? (
            <div className="prod-card-grid">
              {(ppv?.rows || []).map((r, i) => (
                <article key={i} className="prod-card">
                  <div className="prod-card__head">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 650, fontSize: 13.5, overflowWrap: "anywhere" }}>{r.item?.name || "—"}</div>
                      <div className="mono-xs muted">{r.item?.sku}</div>
                    </div>
                    <span className="prod-card__floor" style={{ color: tone(r.kind), fontWeight: 700 }}>{signed(r.impact)}</span>
                  </div>
                  <div className="prod-card__meta">
                    <span className="mono-xs">GRN {r.grn}</span>
                    {r.batchNo && <span className="mono-xs">Batch {r.batchNo}</span>}
                    {(r.po || r.supplier) && <span>{[r.po, r.supplier].filter(Boolean).join(" · ")}</span>}
                  </div>
                  <div className="prod-card__metrics prod-card__metrics--4">
                    <div className="prod-card__metric"><small>Qty</small><strong>{num(r.qty)}</strong></div>
                    <div className="prod-card__metric"><small>Standard</small><strong>{inr(r.standard)}</strong></div>
                    <div className="prod-card__metric"><small>Paid</small><strong style={{ color: tone(r.kind) }}>{inr(r.actual)}</strong></div>
                    <div className="prod-card__metric"><small>Per unit</small><strong style={{ color: tone(r.kind) }}>{signed(r.perUnit)}{r.pct != null ? ` (${r.pct > 0 ? "+" : ""}${r.pct}%)` : ""}</strong></div>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <div className="table-wrap"><table className="grid-table">
              <thead><tr><th>Item</th><th>GRN</th><th>PO · supplier</th><th>Batch</th><th className="right">Qty</th><th className="right">Standard</th><th className="right">Paid</th><th className="right">Per unit</th><th className="right">Impact</th></tr></thead>
              <tbody>{(ppv?.rows || []).map((r, i) => (
                <tr key={i}>
                  <td><ItemCell item={r.item} /></td><td className="mono-xs">{r.grn}</td><td className="muted">{[r.po, r.supplier].filter(Boolean).join(" · ") || "—"}</td><td className="mono-xs">{r.batchNo || "—"}</td>
                  <td className="right">{num(r.qty)}</td><td className="right">{inr(r.standard)}</td><td className="right" style={{ color: tone(r.kind) }}>{inr(r.actual)}</td>
                  <td className="right" style={{ color: tone(r.kind) }}>{signed(r.perUnit)}{r.pct != null ? ` (${r.pct > 0 ? "+" : ""}${r.pct}%)` : ""}</td>
                  <td className="right" style={{ color: tone(r.kind), fontWeight: 600 }}>{signed(r.impact)}</td>
                </tr>))}</tbody>
            </table></div>
          )}
        </Panel>
      )}

      {tab === "BOM" && (
        <Panel title="BOM: standard vs live purchase estimate">
          <select className="input" value={bomId} onChange={(e) => setBomId(e.target.value)}><option value="">Choose an approved BOM…</option>{boms.map((b) => <option key={b._id} value={b._id}>{b.number || b.code} v{b.version} · {b.item?.name}</option>)}</select>
          {bom && <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 10, margin: "12px 0" }}>
              {[["Material", bom.totals.material.standard, bom.totals.material.actual], ["Labour (routing)", bom.totals.labour, bom.totals.labour], [`Overhead ${bom.overheadPct}%`, bom.totals.overhead.standard, bom.totals.overhead.actual], ["Total cost", bom.totals.total.standard, bom.totals.total.actual]].map(([l, a, b]) => (
                <div key={l} className="card" style={{ padding: 10 }}><div className="muted" style={{ fontSize: 12 }}>{l}</div><div>Standard {inr(a)}</div><div style={{ color: b > a ? RED : b < a ? GREEN : undefined, fontWeight: 600 }}>Estimate {inr(b)}</div></div>
              ))}
            </div>
            {viewMode === "cards" ? (
              <div className="prod-card-grid" style={{ padding: 0 }}>
                {bom.lines.map((l) => (
                  <article key={l.item._id} className="prod-card">
                    <div className="prod-card__head">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 650, fontSize: 13.5 }}>{l.item?.name || "—"}</div>
                        <div className="mono-xs muted">{l.item?.sku} · {num(l.qty)} {l.item?.uom}</div>
                      </div>
                      <span className="prod-card__floor" style={{ color: tone(l.kind), fontWeight: 700 }}>{l.kind === "NONE" ? "—" : signed(l.impact)}</span>
                    </div>
                    <div className="prod-card__metrics">
                      <div className="prod-card__metric"><small>Standard</small><strong>{inr(l.standard)}</strong></div>
                      <div className="prod-card__metric"><small>Latest receipt</small><strong style={{ color: tone(l.kind) }}>{inr(l.actual)}</strong></div>
                    </div>
                    {l.reason && <div className="muted" style={{ fontSize: 12 }}>{l.reason}</div>}
                  </article>
                ))}
              </div>
            ) : (
              <div className="table-wrap"><table className="grid-table">
                <thead><tr><th>Component</th><th className="right">Qty / unit</th><th className="right">Standard</th><th className="right">Latest receipt rate</th><th className="right">Variance</th><th className="right">Impact</th><th>Why</th></tr></thead>
                <tbody>{bom.lines.map((l) => (
                  <tr key={l.item._id}><td><ItemCell item={l.item} /></td><td className="right">{num(l.qty)} {l.item.uom}</td><td className="right">{inr(l.standard)}</td>
                    <td className="right" style={{ color: tone(l.kind) }}>{inr(l.actual)}</td><td className="right"><Var v={{ ...l, impact: l.perUnit }} /></td>
                    <td className="right" style={{ color: tone(l.kind), fontWeight: 600 }}>{l.kind === "NONE" ? "—" : signed(l.impact)}</td><td className="muted" style={{ fontSize: 12 }}>{l.reason}</td></tr>))}</tbody>
              </table></div>
            )}
          </>}
        </Panel>
      )}

      {tab === "WO" && (
        <Panel title="Work order: actual against standard">
          <select className="input" value={woId} onChange={(e) => setWoId(e.target.value)}><option value="">Choose a work order…</option>{wos.map((w) => <option key={w._id} value={w._id}>{w.number} · {w.product} · {w.quantity}</option>)}</select>
          {wo && <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 10, margin: "12px 0" }}>
              <div className="card" style={{ padding: 10 }}><div className="muted" style={{ fontSize: 12 }}>Material</div><div>Standard {inr(wo.totals.material.standard)}</div><div style={{ color: wo.totals.material.actual > wo.totals.material.standard ? RED : GREEN, fontWeight: 600 }}>Actual {inr(wo.totals.material.actual)}</div></div>
              <div className="card" style={{ padding: 10 }}><div className="muted" style={{ fontSize: 12 }}>Price variance</div><div style={{ color: wo.totals.priceVariance > 0 ? RED : wo.totals.priceVariance < 0 ? GREEN : undefined, fontWeight: 600 }}>{signed(wo.totals.priceVariance)}</div></div>
              <div className="card" style={{ padding: 10 }}><div className="muted" style={{ fontSize: 12 }}>Usage variance</div><div style={{ color: wo.totals.usageVariance > 0 ? RED : wo.totals.usageVariance < 0 ? GREEN : undefined, fontWeight: 600 }}>{signed(wo.totals.usageVariance)}</div></div>
              <div className="card" style={{ padding: 10 }}><div className="muted" style={{ fontSize: 12 }}>Total production cost</div><div>Standard {inr(wo.totals.total.standard)}</div><div style={{ color: tone(wo.totals.variance.kind), fontWeight: 600 }}>Actual {inr(wo.totals.total.actual)} <Var v={wo.totals.variance} /></div></div>
              <div className="card" style={{ padding: 10 }}><div className="muted" style={{ fontSize: 12 }}>Per unit · wastage</div><div>{inr(wo.totals.perUnit.actual)} / unit</div><div style={{ color: wo.totals.wastage.scrapUnits || wo.totals.wastage.materialOverUsed ? RED : undefined }}>{wo.totals.wastage.scrapUnits} scrapped · {inr(wo.totals.wastage.materialOverUsed)} over-used</div></div>
            </div>
            {viewMode === "cards" ? (
              <div className="prod-card-grid" style={{ padding: 0 }}>
                {wo.lines.map((l) => (
                  <article key={l.item._id} className="prod-card">
                    <div className="prod-card__head">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 650, fontSize: 13.5 }}>{l.item?.name || "—"}</div>
                        <div className="mono-xs muted">{l.item?.sku}</div>
                      </div>
                      <Var v={l.price} />
                    </div>
                    <div className="prod-card__metrics prod-card__metrics--4">
                      <div className="prod-card__metric"><small>Req.</small><strong>{num(l.required)}</strong></div>
                      <div className="prod-card__metric"><small>Issued</small><strong style={{ color: tone(l.usage.kind) }}>{num(l.issued)}</strong></div>
                      <div className="prod-card__metric"><small>Std rate</small><strong>{inr(l.standardRate)}</strong></div>
                      <div className="prod-card__metric"><small>Actual</small><strong style={{ color: tone(l.price.kind) }}>{inr(l.actualRate)}</strong></div>
                    </div>
                    {l.batches?.length > 0 && (
                      <div className="muted" style={{ fontSize: 11.5, overflowWrap: "anywhere" }}>
                        {l.batches.map((b) => `${b.batchNo} ${num(b.qty)}@${inr(b.unitCost)} · ${b.origin?.status === "VERIFIED" ? b.origin.supplier?.name || "Verified supplier" : b.origin?.status || "UNKNOWN"}`).join(" · ")}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            ) : (
              <div className="table-wrap"><table className="grid-table">
                <thead><tr><th>Component</th><th className="right">Required</th><th className="right">Issued</th><th className="right">Std rate</th><th className="right">Actual rate</th><th className="right">Price var.</th><th className="right">Usage var.</th><th>Batches (oldest first)</th></tr></thead>
                <tbody>{wo.lines.map((l) => (
                  <tr key={l.item._id}><td><ItemCell item={l.item} /></td><td className="right">{num(l.required)}</td><td className="right" style={{ color: tone(l.usage.kind) }}>{num(l.issued)}</td>
                    <td className="right">{inr(l.standardRate)}</td><td className="right" style={{ color: tone(l.price.kind) }}>{inr(l.actualRate)}</td>
                    <td className="right"><Var v={l.price} /></td><td className="right" style={{ color: tone(l.usage.kind), fontWeight: 600 }}>{l.usage.kind === "NONE" ? "—" : signed(l.usage.impact)}</td>
                    <td className="muted" style={{ fontSize: 12 }}>{l.batches.map((b) => `${b.batchNo} ${num(b.qty)}@${inr(b.unitCost)} · ${b.origin?.status==='VERIFIED'?b.origin.supplier?.name||'Verified supplier':b.origin?.status||'UNKNOWN'}`).join(" · ") || "—"}</td></tr>))}</tbody>
              </table></div>
            )}
            <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>{wo.note}</p>
          </>}
        </Panel>
      )}

      {tab === "TRACE" && (
        <Panel title="Batch trace">
          <div style={{ display: "flex", gap: 8 }}>
            <input className="input" placeholder="Batch number (a GRN number for receipts)" value={batch} onChange={(e) => setBatch(e.target.value)} />
            <button className="btn" disabled={!batch.trim()} onClick={() => api.get("/cost-analysis/batch-trace", { params: { batchNo: batch.trim() } }).then((r) => setTrace(unwrap(r))).catch((e) => toast.error(err(e)))}>Trace</button>
          </div>
          {trace && (trace.length ? (
            <div className="table-wrap" style={{ marginTop: 10 }}><table className="grid-table">
              <thead><tr><th>When</th><th>Item</th><th>Movement</th><th className="right">Qty</th><th className="right">Cost</th><th>Document</th><th>Work order</th><th className="right">Left</th></tr></thead>
              <tbody>{trace.map((t, i) => <tr key={i}><td>{new Date(t.at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</td><td className="mono-xs">{t.item}</td>
                <td style={{ color: t.direction === "IN" ? GREEN : undefined }}>{t.direction} · {String(t.movement || "").toLowerCase().replace(/_/g, " ")}</td><td className="right">{num(t.qty)}</td><td className="right">{inr(t.unitCost)}</td><td className="mono-xs">{t.document}</td><td className="mono-xs">{t.workOrder || "—"}</td><td className="right">{num(t.balanceAfter)}</td></tr>)}</tbody>
            </table></div>) : <p className="muted" style={{ marginTop: 10 }}>No movements for that batch.</p>)}
        </Panel>
      )}
    </>
  );
}
