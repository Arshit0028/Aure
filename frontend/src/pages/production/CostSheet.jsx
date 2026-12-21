import { useLive } from "../../api/hooks.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Calculator, ShieldCheck, TriangleAlert, Plus, X } from "lucide-react";
import { get, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import {
  PageHeader,
  Panel,
  Field,
  TextInput,
  Select,
  Skeleton,
  EmptyState,
  fmtMoney,
} from "../../components/primitives.jsx";

/**
 * What a product costs to make, and what it should sell for.
 *
 * ── The separation this screen exists to hold ─────────────────────────────
 *
 *   BOM        engineering owns it
 *   Cost       derived from the BOM plus rates — nobody types it
 *   Margin     management owns it; a policy, not a calculation
 *   Price      cost + margin, computed, then frozen on approval
 *   Quotation  sales adjusts the line rate freely; nothing writes back here
 *
 * Every ERP that lets cost and price touch ends up with a salesperson who can
 * move a margin by editing a BOM. So this screen computes and shows; the only
 * thing it writes is the published price, and that takes `production.approve`.
 *
 * ── Why the confidence panel is not a footnote ────────────────────────────
 *
 * A cost sheet that silently treats an unpriced component as free produces a
 * number that looks precise and is not, and it is the number somebody quotes a
 * crore against. The server reports which components had no rate anywhere and
 * whether the BOM has routing; this puts that in front of the total rather than
 * under it, and refuses to publish a price from an incomplete sheet.
 */

const BASIS_OPTIONS = [
  { value: "AMOUNT", label: "Flat amount" },
  { value: "PCT_OF_MATERIAL", label: "% of material" },
  { value: "PCT_OF_WORKS_COST", label: "% of works cost" },
];

const DEFAULT_HEADS = [
  { key: "overhead", label: "Factory overhead", basis: "PCT_OF_WORKS_COST", value: 0 },
  { key: "transport", label: "Transport / freight", basis: "AMOUNT", value: 0 },
  { key: "packing", label: "Packing", basis: "AMOUNT", value: 0 },
  { key: "testing", label: "Testing & certification", basis: "AMOUNT", value: 0 },
];

export default function CostSheet() {
  const { id: bomId } = useParams();
  const { can } = useAuth();
  const toast = useToast();

  const [sheet, setSheet] = useState(null);
  const [loading, setLoading] = useState(true);
  const [quantity, setQuantity] = useState(1);
  const [marginPct, setMarginPct] = useState(0);
  const [heads, setHeads] = useState(DEFAULT_HEADS);
  const [publishing, setPublishing] = useState(false);

  const mayPublish = can("production.approve");

  const generation = useRef(0);
  const compute = useMemo(
    () => async () => {
      const request = ++generation.current;
      setLoading(true);
      try {
        const { data } = await post(`/production/boms/${bomId}/cost-sheet`, {
          quantity: Number(quantity) || 1,
          additional: heads.filter((h) => Number(h.value) > 0),
          marginPct: Number(marginPct) || 0,
        });
        if (request === generation.current) setSheet(data);
      } catch (err) {
        if (request !== generation.current) return;
        toast.error(err.message || "Could not build the cost sheet");
        setSheet(null);
      } finally {
        if (request === generation.current) setLoading(false);
      }
    },
    [bomId, quantity, heads, marginPct],
  );

  /* Start from the other charges Design / costing saved on the BOM, when it has any. */
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    let live = true;
    setSeeded(false);
    get(`/production/boms/${bomId}`, undefined, { silent: true })
      .then((r) => {
        const saved = r.data?.costHeads || [];
        if (live && saved.length) setHeads(saved.map((h) => ({ key: h.key, label: h.label, basis: h.basis, value: h.value })));
      })
      .catch(() => {})
      .finally(() => { if (live) setSeeded(true); });
    return () => { live = false; };
  }, [bomId]);

  useEffect(() => {
    if (seeded) compute();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bomId, seeded]);

  useLive(["PurchaseOrder", "Grn", "StockBalance", "StockLedgerEntry", "Bom", "WorkOrder"], () => {
    if (seeded && !publishing) compute();
  });

  const publish = async () => {
    setPublishing(true);
    try {
      const { data } = await post(`/production/boms/${bomId}/cost-sheet/apply`, {
        quantity: Number(quantity) || 1,
        additional: heads.filter((h) => Number(h.value) > 0),
        marginPct: Number(marginPct) || 0,
        reason: `Cost sheet approved at ${marginPct}% markup`,
      });
      toast.success(`${data.product} now lists at ${fmtMoney(data.sellingPrice)}`);
    } catch (err) {
      toast.error(err.message || "Could not publish the price");
    } finally {
      setPublishing(false);
    }
  };

  const setHead = (i, patch) =>
    setHeads((h) => h.map((row, idx) => (idx === i ? { ...row, ...patch } : row)));

  if (loading && !sheet) {
    return (
      <>
        <PageHeader eyebrow="Production" title="Cost sheet" />
        <Panel><Skeleton height={320} /></Panel>
      </>
    );
  }

  if (!sheet) {
    return (
      <>
        <PageHeader eyebrow="Production" title="Cost sheet" />
        <Panel>
          <EmptyState
            title="Nothing to cost"
            body="This product has no approved BOM, so there is no structure to cost against. Engineering has to create one and get it approved first."
          />
        </Panel>
      </>
    );
  }

  const s = sheet.summary;
  const c = sheet.confidence;

  return (
    <>
      <PageHeader
        eyebrow="Production"
        title={`Cost sheet — ${sheet.product?.name || ""}`}
        subtitle={`${sheet.bom.code} v${sheet.bom.version} · ${sheet.product?.sku || ""}`}
      />

      {/* Provenance first, not last. The reader decides whether to trust the
          total before they read it, not after they have quoted from it. */}
      <div className={`banner banner--${c.complete ? "ok" : "warn"}`} role="note">
        {!c.complete && <TriangleAlert size={15} aria-hidden="true" />}
        <span>{c.note}</span>
      </div>

      <div className="cost-layout">
        <div className="stack">
          <Panel title="Raw material" padded={false}>
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Component</th>
                    <th className="right">BOM qty</th>
                    <th className="right">Scrap</th>
                    <th className="right" title="For the quantity costed, in the stock unit, scrap allowance included">Needed</th>
                    <th className="right">Rate</th>
                    <th>Source</th>
                    <th className="right">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {sheet.material.lines.map((l, i) => (
                    <tr key={i} className={l.rateSource === "NONE" ? "is-muted" : ""}>
                      <td>
                        <ItemCell name={l.name} sku={l.sku} />
                      </td>
                      <td className="right cell-num">{l.bomQty} {l.bomUom || l.uom}{l.bomOutputQty > 1 ? <span className="muted"> / {l.bomOutputQty}</span> : null}</td>
                      <td className="right cell-num muted">{l.scrapPct ? `${l.scrapPct}%` : "—"}</td>
                      <td className="right cell-num">{l.effectiveQty == null ? <span className="pill pill--warn pill--tiny" title="The BOM line's unit cannot be converted to the stock unit">no unit conversion</span> : <>{l.effectiveQty} {l.uom}</>}</td>
                      <td className="right cell-num">{l.rate || <span className="muted">no rate</span>}</td>
                      <td>
                        <span className={`pill pill--${l.rateSource === "MOVING_AVERAGE" ? "ok" : l.rateSource === "NONE" ? "warn" : "neutral"} pill--tiny`}>
                          {l.rateDetail || l.rateSource.toLowerCase().replace(/_/g, " ")}
                        </span>
                      </td>
                      <td className="right cell-num">{l.problem || !l.rate ? "—" : fmtMoney(l.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          {sheet.operations.lines.length > 0 && (
            <Panel title="Routing time" padded={false}>
              <div className="table-wrap">
                <table className="grid-table">
                  <thead>
                    <tr>
                      <th>Operation</th>
                      <th className="right">Minutes</th>
                      <th className="right">Rate / hour</th>
                      <th className="right">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.operations.lines.map((o, i) => (
                      <tr key={i}>
                        <td>{o.name}</td>
                        <td className="right cell-num">{o.minutes}</td>
                        <td className="right cell-num">{o.rate ? <>{fmtMoney(o.rate)} <span className="muted mono-xs">{o.rateSource}</span></> : <span className="muted">no rate</span>}</td>
                        <td className="right cell-num">{fmtMoney(Number(o.labour || 0) + Number(o.machine || 0))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}

          <Panel
            title="Other costs"
            actions={
              <button
                className="btn btn--ghost btn--sm"
                onClick={() => setHeads((h) => [...h, { key: "other", label: "", basis: "AMOUNT", value: 0 }])}
              >
                <Plus size={13} /> Add a head
              </button>
            }
          >
            <div className="cost-heads">
              {heads.map((h, i) => (
                <div key={i} className="cost-head">
                  <TextInput
                    value={h.label}
                    placeholder="What is it"
                    onChange={(e) => setHead(i, { label: e.target.value })}
                  />
                  <Select
                    value={h.basis}
                    options={BASIS_OPTIONS}
                    onChange={(e) => setHead(i, { basis: e.target.value })}
                  />
                  <TextInput
                    numeric
                    value={h.value}
                    onChange={(e) => setHead(i, { value: e.target.value })}
                  />
                  <button className="btn btn--ghost btn--sm" onClick={() => setHeads((x) => x.filter((_, idx) => idx !== i))}>
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
            <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
              A percentage of works cost is applied after the flat heads, so the answer does not
              depend on the order you typed them in.
            </p>
          </Panel>
        </div>

        {/* ---------------------------- Summary ---------------------------- */}
        <Panel
          title="Summary"
          footer={
            <button
              className="btn btn--primary"
              onClick={publish}
              disabled={!mayPublish || publishing || !c.complete}
              style={{ width: "100%" }}
            >
              <ShieldCheck size={14} />
              {publishing ? "Publishing…" : "Approve and publish price"}
            </button>
          }
        >
          <div className="stack">
            <Field label="Quantity" hint="Setup time is spread across this many units.">
              <TextInput numeric value={quantity} onChange={(e) => setQuantity(e.target.value)} />
            </Field>

            <Field
              label="Markup %"
              hint="On cost, not on price — a 20% markup is a 16.7% margin. The two get confused and it is worth 4–5% on a large order."
            >
              <TextInput numeric value={marginPct} onChange={(e) => setMarginPct(e.target.value)} />
            </Field>

            <button className="btn btn--ghost" onClick={compute} disabled={loading} style={{ width: "100%" }}>
              <Calculator size={14} /> {loading ? "Working…" : "Recalculate"}
            </button>

            <dl className="cost-summary">
              <div><dt>Material</dt><dd>{fmtMoney(s.material)}</dd></div>
              <div><dt>Labour</dt><dd>{fmtMoney(s.labour)}</dd></div>
              <div><dt>Manufacturing</dt><dd>{fmtMoney(s.manufacturing)}</dd></div>
              <div><dt>Other heads</dt><dd>{fmtMoney(s.additional)}</dd></div>
              <div className="is-subtotal"><dt>Works cost</dt><dd>{fmtMoney(s.worksCost)}</dd></div>
              <div className="is-total"><dt>Total cost</dt><dd>{fmtMoney(s.totalCost)}</dd></div>
              <div><dt>Margin at {s.markupPct}%</dt><dd>{fmtMoney(s.marginAmount)}</dd></div>
              <div className="is-price"><dt>Selling price</dt><dd>{fmtMoney(s.derivedPrice)}</dd></div>
            </dl>

            {quantity > 1 && (
              <dl className="cost-summary">
                <div><dt>Per unit cost</dt><dd>{fmtMoney(s.unitCost)}</dd></div>
                <div className="is-price"><dt>Per unit price</dt><dd>{fmtMoney(s.unitPrice)}</dd></div>
              </dl>
            )}

            {!mayPublish && (
              <p className="muted" style={{ fontSize: 12.5 }}>
                Publishing a price needs <code className="mono-xs">production.approve</code> — what a
                product sells for is a management decision, not a calculation anyone can save.
              </p>
            )}
          </div>
        </Panel>
      </div>
    </>
  );
}
