import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useProcurementDesk } from "./procurementDesk.js";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  Plus,
  Award,
  Ban,
  RotateCcw,
  FileText,
  TrendingDown,
  ShoppingCart,
  CheckCircle2,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import {
  recordQuotation,
  qualifyQuotation,
  selectQuotation,
  createPurchaseOrder,
  awardRfqLines,
  previewPurchaseOrder,
  previewAward,
} from "../../api/workflowApi.js";
import PoReviewDialog from "../../components/purchase/PoReviewDialog.jsx";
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
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import DocumentMailButton from "../../components/DocumentMailButton.jsx";
import "../../styles/comparison-sheet.css";

/**
 * The comparison sheet.
 *
 * Laid out per item rather than per supplier, because that is the decision being
 * made: "who is cheapest on this bar stock", not "whose total is smallest". The
 * two answers diverge whenever a supplier is keen on one line and dear on
 * another, and a totals-only view hides split awards completely — which is why
 * the summary reports both the cheapest single supplier and what the same
 * basket would cost split line by line.
 *
 * What is compared is the landed rate, net of discount. Tax is shown but not
 * ranked on: input credit makes it neutral between registered suppliers, and
 * ranking on it would quietly favour an unregistered one for the wrong reason.
 *
 * The recommendation is a recommendation. It counts line wins and breaks ties
 * on lead time, then supplier rating — which is what a buyer does by eye — and
 * it is never applied for them. Awarding needs a typed reason, because this
 * sheet is an audit document.
 */

export default function QuotationComparison() {
  const { id } = useParams();
  const { data, loading, reload } = useResource(
    `/workflow/rfqs/${id}/comparison`,
  );
  const { data: rfq } = useResource(`/workflow/rfqs/${id}`);

  const [quoteOpen, setQuoteOpen] = useState(false);
  const [quote, setQuote] = useState({
    supplier: "",
    leadTimeDays: "",
    validUntil: "",
    paymentTermDays: "",
    supplierRefNo: "",
    freight: "",
    rates: {},
  });
  const [award, setAward] = useState(null); // quotationId
  const [reason, setReason] = useState("");
  const [disqualify, setDisqualify] = useState(null);
  const [busy, setBusy] = useState(false);
  /* Award by line (round 68): the supplier chosen for each line — the lowest to start with. */
  const [pick, setPick] = useState({});
  const [splitReason, setSplitReason] = useState("");
  const [raised, setRaised] = useState(null); // the orders the last award raised
  /* Round 111: the order(s) under Review & Confirm — { kind: 'whole' | 'split', drafts, previews? }. */
  const [review, setReview] = useState(null);
  const [reviewErr, setReviewErr] = useState(null);
  const reviewKey = useRef(`aw-${Date.now()}-${Math.random().toString(36).slice(2)}`);

  useEffect(() => {
    const rows = data?.rows || [];
    setPick((cur) => {
      const next = { ...cur };
      for (const row of rows) {
        if (row.award) { delete next[String(row.lineId)]; continue; }
        if (!next[String(row.lineId)] && row.lowest) next[String(row.lineId)] = String(row.lowest.quotationId);
      }
      return next;
    });
  }, [data]);

  /* The orders the current choices would raise: one per supplier, with its lines and amount. */
  const plan = useMemo(() => {
    const rows = data?.rows || [];
    const cols = data?.columns || [];
    const groups = new Map();
    for (const row of rows) {
      if (row.award) continue;
      const qid = pick[String(row.lineId)];
      if (!qid) continue;
      const cell = row.cells.find((c) => String(c.quotationId) === qid);
      const col = cols.find((c) => String(c.quotationId) === qid);
      if (!cell?.quoted || !col?.technicallyQualified) continue;
      const g = groups.get(qid) || { quotationId: qid, column: col, lines: [], amount: 0 };
      g.lines.push({ row, cell });
      g.amount += Number(cell.extended || 0);
      groups.set(qid, g);
    }
    const open = rows.filter((r) => !r.award);
    const chosen = [...groups.values()].reduce((t, g) => t + g.lines.length, 0);
    const lowestEverywhere = open.every((r) => !r.lowest || pick[String(r.lineId)] === String(r.lowest.quotationId));
    return { groups: [...groups.values()], open: open.length, chosen, lowestEverywhere, total: [...groups.values()].reduce((t, g) => t + g.amount, 0) };
  }, [data, pick]);

  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  /* Recording quotations, qualifying, selecting and ordering is the purchase desk's work. */
  const { desk, prBase } = useProcurementDesk();
  const mayBuy = desk === "purchase" && can("purchase.create", "purchase.update", "admin.update");

  if (loading || !data) return <Skeleton height={360} />;

  const { columns, rows, summary, requisition } = data;
  /* Awarded whole, to one supplier (the older path). */
  const awarded = data.rfq.selectedQuotation ? columns.find((c) => String(c.quotationId) === String(data.rfq.selectedQuotation)) : null;
  /* Awarded by line: some or all lines have gone to their winners' orders. */
  const byLine = rows.filter((r) => r.award);
  const openRows = rows.filter((r) => !r.award);
  const awardedOrders = [...new Map(byLine.map((r) => [String(r.award.purchaseOrder), r.award])).values()];

  const notYetQuoted = (rfq?.suppliers || []).filter(
    (s) => !columns.some((c) => String(c.supplier?._id) === String(s._id)),
  );

  const run = async (fn, onDone) => {
    setBusy(true);
    try {
      const out = await fn();
      onDone?.(out);
      reload();
    } catch (err) {
      toast.error(err.message || "That did not work");
    } finally {
      setBusy(false);
    }
  };

  const saveQuote = () =>
    run(
      () =>
        recordQuotation(id, {
          supplier: quote.supplier,
          leadTimeDays: quote.leadTimeDays
            ? Number(quote.leadTimeDays)
            : undefined,
          validUntil: quote.validUntil || undefined,
          paymentTermDays: quote.paymentTermDays
            ? Number(quote.paymentTermDays)
            : undefined,
          supplierRefNo: quote.supplierRefNo || undefined,
          freight: quote.freight ? Number(quote.freight) : 0,
          lines: (rfq?.lines || [])
            .map((l) => ({
              rfqLine: l._id,
              quantity: l.quantity,
              rate: Number(quote.rates[l._id]?.rate || 0),
              discountPct: Number(quote.rates[l._id]?.discountPct || 0),
              taxRate: Number(quote.rates[l._id]?.taxRate || 0),
            }))
            .filter((l) => l.rate > 0),
        }),
      () => {
        setQuoteOpen(false);
        setQuote({
          supplier: "",
          leadTimeDays: "",
          validUntil: "",
          paymentTermDays: "",
          supplierRefNo: "",
          freight: "",
          rates: {},
        });
      },
    );

  const doAward = () =>
    run(
      () => selectQuotation(award, { reason }),
      () => {
        setAward(null);
        setReason("");
      },
    );

  const doDisqualify = () =>
    run(
      () =>
        qualifyQuotation(disqualify.quotationId, { qualified: false, reason }),
      () => {
        toast.success("Marked technically unacceptable");
        setDisqualify(null);
        setReason("");
      },
    );

  const requalify = (quotationId) =>
    run(
      () => qualifyQuotation(quotationId, { qualified: true }),
      () => toast.success("Back in the comparison"),
    );

  /* Whole award: the order is built from the quotation (its priced lines) and reviewed first. */
  const orderFromAward = () =>
    run(
      () => previewPurchaseOrder(requisition._id, { supplierQuotation: awarded.quotationId }),
      ({ data: po }) => { setReviewErr(null); reviewKey.current = `aw-${Date.now()}-${Math.random().toString(36).slice(2)}`; setReview({ kind: "whole", drafts: [{ key: "whole", po, subtitle: `quotation ${awarded.number} · against ${requisition?.number || ""}` }] }); },
    );

  const pickLowest = () => setPick((cur) => { const n = { ...cur }; for (const r of openRows) if (r.lowest) n[String(r.lineId)] = String(r.lowest.quotationId); return n; });
  const pickAll = (quotationId) => setPick((cur) => { const n = { ...cur }; for (const r of openRows) { const cell = r.cells.find((c) => String(c.quotationId) === String(quotationId)); if (cell?.quoted) n[String(r.lineId)] = String(quotationId); } return n; });
  const splitChoices = () => plan.groups.flatMap((g) => g.lines.map(({ row }) => ({ lineId: row.lineId, quotationId: g.quotationId })));
  /* Award by line: one order per winning supplier, each reviewed before any is raised. */
  const doSplitAward = () =>
    run(
      () => previewAward(id, { lines: splitChoices(), reason: splitReason }),
      ({ data: out }) => {
        setReviewErr(null);
        setReview({ kind: "split", previews: out.previews, drafts: out.previews.map((p) => ({ key: String(p.quotationId), po: p.po, subtitle: `quotation ${p.quotationNumber}` })) });
      },
    );

  const confirmReview = async (edited) => {
    setBusy(true); setReviewErr(null);
    try {
      if (review.kind === "whole") {
        const [e] = edited;
        const po = review.drafts[0].po;
        const { data } = await createPurchaseOrder(requisition._id, {
          supplierQuotation: awarded.quotationId,
          lines: po.lines.flatMap((l, k) => (l.allocations || []).map((a) => ({ requisitionLine: a.materialRequestLine, quantity: l.allocations.length === 1 ? e.lines[k].quantity : a.quantity, rate: e.lines[k].rate, discountPct: e.lines[k].discountPct }))),
          ...e.header,
          requestKey: reviewKey.current,
        });
        setReview(null);
        navigate(`/purchase/orders/${data._id}`);
        return;
      }
      /* Split: per quotation, the confirmed terms and, per enquiry line, quantity, rate and discount. */
      const orders = edited.map((e) => {
        const p = review.previews.find((x) => String(x.quotationId) === e.key);
        return {
          quotationId: e.key, ...e.header,
          lines: p.po.lines.flatMap((l, k) => (l.allocations || []).map((a) => {
            const enq = p.lines.find((x) => String(x.requisitionLine) === String(a.materialRequestLine));
            return enq ? { lineId: enq.lineId, quantity: l.allocations.length === 1 ? e.lines[k].quantity : a.quantity, rate: e.lines[k].rate, discountPct: e.lines[k].discountPct } : null;
          }).filter(Boolean)),
        };
      });
      const { data: out } = await awardRfqLines(id, { lines: splitChoices(), reason: splitReason, orders });
      setReview(null);
      setSplitReason("");
      setRaised(out?.purchaseOrders || []);
      toast.success(`${(out?.purchaseOrders || []).length} purchase order(s) raised: ${(out?.purchaseOrders || []).map((p) => p.number).join(", ")}`);
      reload();
    } catch (err) {
      setReviewErr(err.message || "The order could not be created.");
    } finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader
        eyebrow="Comparison sheet"
        title={data.rfq.number}
        subtitle={
          `${summary.responded} of ${summary.invited} suppliers replied` +
          (summary.awaiting ? ` · ${summary.awaiting} outstanding` : "") +
          (requisition?.number ? ` · against ${requisition.number}` : "") +
          (data.rfq.dueDate
            ? ` · replies due ${fmtDate(data.rfq.dueDate)}`
            : "")
        }
        actions={
          <>
            <StatusPill value={data.rfq.status} />
            {requisition?._id && (
              <Link
                className="btn btn-ghost"
                to={`${prBase}/${requisition._id}`}
              >
                Requisition
              </Link>
            )}
            {/* Round 122: the enquiry to each supplier, one mail per supplier, from the buyer's own Gmail. */}
            {mayBuy && !awarded && !["COMPLETED", "CANCELLED", "CLOSED"].includes(data.rfq.status) && (
              <DocumentMailButton
                path={`/workflow/rfqs/${data.rfq._id}/mail`}
                label="Mail to supplier"
                className="btn btn-ghost"
                title="Send this enquiry to a supplier — one mail per supplier"
              />
            )}
            {mayBuy && !awarded && data.rfq.status !== "COMPLETED" && (
              <button
                className="btn btn-ghost"
                onClick={() => setQuoteOpen(true)}
              >
                <Plus size={14} /> Record a quotation
              </button>
            )}
            {mayBuy && awarded && (
              <button
                className="btn btn-signal"
                disabled={busy}
                onClick={orderFromAward}
              >
                <FileText size={14} /> Raise purchase order
              </button>
            )}
          </>
        }
      />

      {columns.length === 0 && (
        <EmptyState
          title="No quotations yet"
          body="Record what each supplier came back with. The comparison builds itself as they arrive, so you can compare two while waiting on the third."
          action={
            mayBuy ? (
              <button
                className="btn btn-signal"
                onClick={() => setQuoteOpen(true)}
              >
                Record a quotation
              </button>
            ) : null
          }
        />
      )}

      {columns.length > 0 && (
        <>
          {byLine.length > 0 && (
            <div className="banner tone-ok" style={{ marginBottom: 14 }}>
              <Award size={16} />
              <div>
                <strong>{byLine.length === rows.length ? "Every line awarded" : `${byLine.length} of ${rows.length} lines awarded`}</strong>
                {" — "}
                {awardedOrders.map((a, i) => (
                  <Fragment key={String(a.purchaseOrder)}>
                    {i > 0 ? ", " : ""}
                    <Link to={`/purchase/orders/${a.purchaseOrder}`}>{a.purchaseOrderNumber}</Link>
                    {" "}({columns.find((c) => String(c.quotationId) === String(a.quotationId))?.supplier?.name || "—"})
                  </Fragment>
                ))}
                .{data.rfq.awardReason ? ` Reason: ${data.rfq.awardReason}` : ""}
                {raised?.length > 0 && <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>Raised as drafts — open each order to check it and send it for approval.</div>}
              </div>
            </div>
          )}

          {summary.recommended && !awarded && byLine.length === 0 && (
            <div className="banner tone-info" style={{ marginBottom: 14 }}>
              <TrendingDown size={16} />
              <div>
                <strong>Suggested: {summary.recommended.supplier?.name}</strong>{" "}
                — {summary.recommended.reason} Total{" "}
                {fmtMoney(summary.recommended.grandTotal)}.
                <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                  A suggestion, not a decision. Award it yourself below, with a
                  reason.
                </div>
              </div>
            </div>
          )}

          {awarded && (
            <div className="banner tone-ok" style={{ marginBottom: 14 }}>
              <Award size={16} />
              <div>
                <strong>Awarded to {awarded.supplier?.name}</strong> (
                {awarded.number}) — {fmtMoney(awarded.grandTotal)}.
                {data.rfq.selectionReason
                  ? ` Reason: ${data.rfq.selectionReason}`
                  : ""}
              </div>
            </div>
          )}

          {summary.savingIfSplit > 0 && !awarded && byLine.length === 0 && (
            <div className="banner tone-warn" style={{ marginBottom: 14 }}>
              Splitting the award line by line would cost{" "}
              {fmtMoney(summary.totalIfSplitByLine)} before tax against{" "}
              {fmtMoney(summary.cheapestSingleSupplier?.grandTotal)} from the
              cheapest single supplier — a difference of{" "}
              {fmtMoney(summary.savingIfSplit)}. Worth it only if two deliveries
              and two sets of paperwork are worth less than that. Choose the
              supplier for each line below.
            </div>
          )}

          {/* ------------------------- The sheet ------------------------- */}
          <Panel title="Rate comparison" padded={false}>
            <div className="table-wrap">
              <table className="grid-table tabular">
                <thead>
                  <tr>
                    <th rowSpan={2} style={{ minWidth: 200 }}>
                      Item
                    </th>
                    <th rowSpan={2} className="right">
                      Qty
                    </th>
                    {columns.map((c) => (
                      <th
                        key={String(c.quotationId)}
                        colSpan={2}
                        className={c.technicallyQualified ? "" : "muted"}
                        style={{
                          textAlign: "center",
                          borderLeft: "1px solid var(--line, #e5e7eb)",
                        }}
                      >
                        <div>{c.supplier?.name || "—"}</div>
                        <div
                          className="muted"
                          style={{ fontSize: 11, fontWeight: 400 }}
                        >
                          {c.number}
                          {c.leadTimeDays != null
                            ? ` · ${c.leadTimeDays}d`
                            : ""}
                          {!c.technicallyQualified ? " · disqualified" : ""}
                          {c.selected ? " · awarded" : ""}
                        </div>
                      </th>
                    ))}
                    <th rowSpan={2} className="right">
                      Spread
                    </th>
                  </tr>
                  <tr>
                    {columns.map((c) => (
                      <Fragment key={String(c.quotationId)}>
                        <th
                          className="right"
                          style={{
                            borderLeft: "1px solid var(--line, #e5e7eb)",
                          }}
                        >
                          Rate
                        </th>
                        <th className="right">Amount</th>
                      </Fragment>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={String(row.lineId)} className={row.award ? "qc-awarded" : ""}>
                      <td>
                        <ItemCell item={row.item} />
                        {row.award && (
                          <div className="qc-chip" title={`Awarded ${fmtDate(row.award.awardedAt)}`}>
                            <CheckCircle2 size={12} /> {row.award.supplier?.name || "Awarded"} ·{" "}
                            <Link to={`/purchase/orders/${row.award.purchaseOrder}`}>{row.award.purchaseOrderNumber}</Link>
                          </div>
                        )}
                      </td>
                      <td className="right cell-num">
                        {fmtNum(row.quantity)} {row.uom || ""}
                      </td>
                      {row.cells.map((cell) => {
                        const col = columns.find(
                          (c) =>
                            String(c.quotationId) === String(cell.quotationId),
                        );
                        const dim = !col?.technicallyQualified;
                        return (
                          <Fragment key={String(cell.quotationId)}>
                            <td
                              className={`right cell-num${row.award && String(row.award.quotationId) === String(cell.quotationId) ? " qc-won" : ""}`}
                              style={{
                                borderLeft: "1px solid var(--line, #e5e7eb)",
                                opacity: dim ? 0.45 : 1,
                                fontWeight: cell.isLowest ? 700 : 400,
                                color: cell.isLowest
                                  ? "var(--color-emerald-700, #047857)"
                                  : undefined,
                              }}
                            >
                              {mayBuy && !awarded && !row.award && cell.quoted && !dim && (
                                <input
                                  type="radio"
                                  className="qc-pick"
                                  name={`pick-${row.lineId}`}
                                  checked={pick[String(row.lineId)] === String(cell.quotationId)}
                                  onChange={() => setPick((cur) => ({ ...cur, [String(row.lineId)]: String(cell.quotationId) }))}
                                  aria-label={`${col?.supplier?.name || "this supplier"} for ${row.item?.name || "this line"}`}
                                />
                              )}
                              {cell.quoted ? (
                                fmtNum(cell.landedRate)
                              ) : (
                                <span className="muted">—</span>
                              )}
                              {cell.quoted && cell.discountPct > 0 && (
                                <div className="muted" style={{ fontSize: 10 }}>
                                  {fmtNum(cell.rate)} less{" "}
                                  {fmtNum(cell.discountPct)}%
                                </div>
                              )}
                            </td>
                            <td
                              className="right cell-num"
                              style={{
                                opacity: dim ? 0.45 : 1,
                                fontWeight: cell.isLowest ? 700 : 400,
                              }}
                            >
                              {cell.quoted ? (
                                fmtMoney(cell.extended)
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          </Fragment>
                        );
                      })}
                      <td className="right cell-num">
                        {row.spreadPct > 0 ? (
                          <span
                            className={
                              row.spreadPct > 15 ? "tone-risk" : "muted"
                            }
                          >
                            {fmtNum(row.spreadPct, 1)}%
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={2}>
                      <strong>Sub total</strong>
                    </td>
                    {columns.map((c) => (
                      <td
                        key={String(c.quotationId)}
                        colSpan={2}
                        className="right cell-num"
                        style={{ borderLeft: "1px solid var(--line, #e5e7eb)" }}
                      >
                        {fmtMoney(c.subTotal)}
                      </td>
                    ))}
                    <td />
                  </tr>
                  <tr>
                    <td colSpan={2} className="muted">
                      Tax and freight
                    </td>
                    {columns.map((c) => (
                      <td
                        key={String(c.quotationId)}
                        colSpan={2}
                        className="right cell-num muted"
                        style={{ borderLeft: "1px solid var(--line, #e5e7eb)" }}
                      >
                        {fmtMoney((c.taxTotal || 0) + (c.freight || 0))}
                      </td>
                    ))}
                    <td />
                  </tr>
                  <tr>
                    <td colSpan={2}>
                      <strong>Landed total</strong>
                    </td>
                    {columns.map((c) => (
                      <td
                        key={String(c.quotationId)}
                        colSpan={2}
                        className="right cell-num"
                        style={{ borderLeft: "1px solid var(--line, #e5e7eb)" }}
                      >
                        <strong>{fmtMoney(c.grandTotal)}</strong>
                      </td>
                    ))}
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          </Panel>

          {/* ------------------------- Award by line ------------------------- */}
          {mayBuy && !awarded && openRows.length > 0 && (
            <Panel
              title={
                <>
                  <ShoppingCart size={15} /> Award by line — {byLine.length ? `${openRows.length} line(s) still open` : "choose the supplier for each line"}
                </>
              }
              actions={
                <div className="row" style={{ gap: 6 }}>
                  <button type="button" className={`btn btn-sm${plan.lowestEverywhere ? " btn-ghost" : ""}`} onClick={pickLowest}>Lowest on every line</button>
                  {columns.filter((c) => c.technicallyQualified).map((c) => (
                    <button key={String(c.quotationId)} type="button" className="btn btn-sm btn-ghost" onClick={() => pickAll(c.quotationId)}>All to {c.supplier?.name || c.number}</button>
                  ))}
                </div>
              }
            >
              <p className="hint" style={{ marginTop: 0 }}>
                Tick the supplier for each line in the sheet above. One purchase order is raised per supplier, as a draft against {requisition?.number || "the requisition"}; each then goes for approval as usual. The reason is kept on the enquiry.
              </p>
              {plan.groups.length === 0 ? (
                <p className="muted">No line has a supplier chosen yet.</p>
              ) : (
                <div className="qc-plan">
                  {plan.groups.map((g) => (
                    <div key={g.quotationId} className="qc-order">
                      <div className="qc-order__head">
                        <strong>{g.column.supplier?.name || "—"}</strong>
                        <span className="muted"> · {g.column.number}{g.column.leadTimeDays != null ? ` · ${g.column.leadTimeDays}d` : ""}</span>
                        <span className="qc-order__sum">{fmtMoney(g.amount)} <small className="muted">before tax</small></span>
                      </div>
                      <ul className="qc-order__lines">
                        {g.lines.map(({ row, cell }) => (
                          <li key={String(row.lineId)}>
                            <span>{row.item?.name || row.item?.sku || "Line"}</span>
                            <span className="cell-num muted">{fmtNum(row.quantity)} {row.uom || ""} × {fmtNum(cell.landedRate)} = {fmtMoney(cell.extended)}</span>
                            {!cell.isLowest && row.lowest && <span className="tone-risk" style={{ fontSize: 11 }}> not the lowest ({fmtNum(row.lowest.landedRate)})</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
              <div className="field-row" style={{ alignItems: "flex-end", marginTop: 10 }}>
                <Field label="Why these suppliers" hint="Required — the comparison sheet is an audit document.">
                  <TextArea rows={2} value={splitReason} onChange={(e) => setSplitReason(e.target.value)} placeholder="Lowest on the bar stock; the paint only from the approved coater." />
                </Field>
                <button
                  type="button"
                  className="btn btn-signal"
                  disabled={busy || !plan.groups.length || splitReason.trim().length < 5}
                  onClick={doSplitAward}
                >
                  <ShoppingCart size={14} /> Raise {plan.groups.length || ""} purchase order{plan.groups.length === 1 ? "" : "s"}{plan.chosen < plan.open ? ` (${plan.chosen} of ${plan.open} lines)` : ""}
                </button>
              </div>
            </Panel>
          )}

          {/* ------------------------- Supplier cards ------------------------- */}
          <div className="grid-3" style={{ marginTop: 14 }}>
            {columns.map((c) => (
              <Panel
                key={String(c.quotationId)}
                title={c.supplier?.name || "—"}
                actions={
                  c.selected ? (
                    <span className="s-chip s-chip--good">Awarded</span>
                  ) : !c.technicallyQualified ? (
                    <span className="s-chip s-chip--bad">Disqualified</span>
                  ) : null
                }
              >
                <dl className="kv">
                  <dt>Quotation</dt>
                  <dd className="mono">{c.number}</dd>
                  <dt>Their ref</dt>
                  <dd>{c.supplierRefNo || "—"}</dd>
                  <dt>Lead time</dt>
                  <dd>
                    {c.leadTimeDays != null ? `${c.leadTimeDays} days` : "—"}
                  </dd>
                  <dt>Payment terms</dt>
                  <dd>
                    {c.paymentTermDays != null
                      ? `${c.paymentTermDays} days`
                      : "—"}
                  </dd>
                  <dt>Valid until</dt>
                  <dd>{fmtDate(c.validUntil)}</dd>
                  <dt>On-time record</dt>
                  <dd>
                    {c.supplier?.onTimeDeliveryPct != null
                      ? `${c.supplier.onTimeDeliveryPct}%`
                      : "—"}
                  </dd>
                  <dt>Reject rate</dt>
                  <dd>
                    {c.supplier?.qualityRejectPct != null
                      ? `${c.supplier.qualityRejectPct}%`
                      : "—"}
                  </dd>
                  <dt>
                    <strong>Landed total</strong>
                  </dt>
                  <dd className="cell-num">
                    <strong>{fmtMoney(c.grandTotal)}</strong>
                  </dd>
                </dl>
                {c.disqualifiedReason && (
                  <p className="hint tone-risk">{c.disqualifiedReason}</p>
                )}

                {mayBuy && !awarded && byLine.length === 0 && (
                  <div className="row" style={{ marginTop: 10, gap: 6 }}>
                    {c.technicallyQualified ? (
                      <>
                        <button
                          className="btn btn-sm btn-signal"
                          title="Award every line to this supplier (one order)"
                          onClick={() => {
                            setAward(c.quotationId);
                            setReason("");
                          }}
                        >
                          <Award size={13} /> Award whole
                        </button>
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => {
                            setDisqualify(c);
                            setReason("");
                          }}
                        >
                          <Ban size={13} /> Disqualify
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn btn-sm btn-ghost"
                        disabled={busy}
                        onClick={() => requalify(c.quotationId)}
                      >
                        <RotateCcw size={13} /> Requalify
                      </button>
                    )}
                  </div>
                )}
              </Panel>
            ))}
          </div>
        </>
      )}

      {/* --------------------------- Record a quotation --------------------------- */}
      <Modal
        open={quoteOpen}
        onClose={() => setQuoteOpen(false)}
        title="Record a supplier quotation"
        footer={
          <>
            <button className="btn" onClick={() => setQuoteOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !quote.supplier}
              onClick={saveQuote}
            >
              Save quotation
            </button>
          </>
        }
      >
        <Field
          label="Supplier"
          hint="Only suppliers this enquiry went to. Adding one now would misrepresent who was asked."
        >
          <Select
            value={quote.supplier}
            onChange={(e) => setQuote({ ...quote, supplier: e.target.value })}
            options={notYetQuoted.map((s) => ({
              value: s._id,
              label: `${s.code} — ${s.name}`,
            }))}
            placeholder={
              notYetQuoted.length
                ? "Select…"
                : "Everyone invited has already quoted"
            }
          />
        </Field>

        <div className="field-row">
          <Field label="Their reference">
            <TextInput
              value={quote.supplierRefNo}
              onChange={(e) =>
                setQuote({ ...quote, supplierRefNo: e.target.value })
              }
            />
          </Field>
          <Field label="Lead time (days)">
            <TextInput
              numeric
              type="number"
              value={quote.leadTimeDays}
              onChange={(e) =>
                setQuote({ ...quote, leadTimeDays: e.target.value })
              }
            />
          </Field>
          <Field label="Valid until">
            <TextInput
              type="date"
              value={quote.validUntil}
              onChange={(e) =>
                setQuote({ ...quote, validUntil: e.target.value })
              }
            />
          </Field>
        </div>

        <div className="eyebrow" style={{ margin: "14px 0 6px" }}>
          Rates
        </div>
        <table className="grid-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="right">Qty</th>
              <th className="right">Rate</th>
              <th className="right">Disc %</th>
              <th className="right">Tax %</th>
            </tr>
          </thead>
          <tbody>
            {(rfq?.lines || []).map((l) => (
              <tr key={l._id}>
                <td><ItemCell name={l.item?.name || l.description} sku={l.item?.sku} /></td>
                <td className="right cell-num">{fmtNum(l.quantity)}</td>
                {["rate", "discountPct", "taxRate"].map((f) => (
                  <td className="right" key={f}>
                    <input
                      className="input num-input"
                      style={{ width: 90, height: 28 }}
                      type="number"
                      min="0"
                      step="any"
                      value={quote.rates[l._id]?.[f] ?? ""}
                      onChange={(e) =>
                        setQuote((q) => ({
                          ...q,
                          rates: {
                            ...q.rates,
                            [l._id]: { ...q.rates[l._id], [f]: e.target.value },
                          },
                        }))
                      }
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>

        <Field
          label="Freight"
          hint="Charged on the whole order rather than per line."
        >
          <TextInput
            numeric
            type="number"
            value={quote.freight}
            onChange={(e) => setQuote({ ...quote, freight: e.target.value })}
          />
        </Field>
      </Modal>

      <PoReviewDialog open={Boolean(review)} drafts={review?.drafts || []} busy={busy} error={reviewErr}
        onClose={() => { if (!busy) { setReview(null); setReviewErr(null); } }} onConfirm={confirmReview} />

      {/* -------------------------------- Award -------------------------------- */}
      <Modal
        open={Boolean(award)}
        onClose={() => setAward(null)}
        title="Award this enquiry"
        footer={
          <>
            <button className="btn" onClick={() => setAward(null)}>
              Cancel
            </button>
            <button
              className="btn btn-signal"
              disabled={busy || !reason.trim()}
              onClick={doAward}
            >
              Award
            </button>
          </>
        }
      >
        <Field
          label="Why this supplier"
          hint="Required, and carried onto the printed purchase order. Six months from now this is the only record of the reasoning."
        >
          <TextArea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Lowest on three of four lines; 10-day lead time against 21."
          />
        </Field>
      </Modal>

      {/* ----------------------------- Disqualify ------------------------------ */}
      <Modal
        open={Boolean(disqualify)}
        onClose={() => setDisqualify(null)}
        title={`Disqualify ${disqualify?.supplier?.name || ""}`}
        footer={
          <>
            <button className="btn" onClick={() => setDisqualify(null)}>
              Cancel
            </button>
            <button
              className="btn btn-danger"
              disabled={busy || !reason.trim()}
              onClick={doDisqualify}
            >
              Disqualify
            </button>
          </>
        }
      >
        <p className="hint" style={{ marginTop: 0 }}>
          A cheap quote for the wrong grade is not a quote. Disqualified
          quotations stay on the sheet, greyed out, and stop distorting the
          lowest-rate comparison.
        </p>
        <Field label="Reason">
          <TextArea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Offered EN9 against an EN8 specification."
          />
        </Field>
      </Modal>
    </>
  );
}
