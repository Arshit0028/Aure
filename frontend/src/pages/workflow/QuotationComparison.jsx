import { Fragment, useState } from "react";
import { useProcurementDesk } from "./procurementDesk.js";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  Plus,
  Award,
  Ban,
  RotateCcw,
  FileText,
  TrendingDown,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import {
  recordQuotation,
  qualifyQuotation,
  selectQuotation,
  createPurchaseOrder,
} from "../../api/workflowApi.js";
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

  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  /* Recording quotations, qualifying, selecting and ordering is the purchase desk's work. */
  const { desk, prBase } = useProcurementDesk();
  const mayBuy = desk === "purchase" && can("purchase.create", "purchase.update", "admin.update");

  if (loading || !data) return <Skeleton height={360} />;

  const { columns, rows, summary, requisition } = data;
  const awarded = columns.find((c) => c.selected);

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

  const orderFromAward = () =>
    run(
      () =>
        createPurchaseOrder(requisition._id, {
          supplierQuotation: awarded.quotationId,
        }),
      ({ data: po }) => navigate(`/purchase/orders/${po._id}`),
    );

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
            {mayBuy && !awarded && (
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
          {summary.recommended && !awarded && (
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

          {summary.savingIfSplit > 0 && (
            <div className="banner tone-warn" style={{ marginBottom: 14 }}>
              Splitting the award line by line would cost{" "}
              {fmtMoney(summary.totalIfSplitByLine)} before tax against{" "}
              {fmtMoney(summary.cheapestSingleSupplier?.grandTotal)} from the
              cheapest single supplier — a difference of{" "}
              {fmtMoney(summary.savingIfSplit)}. Worth it only if two deliveries
              and two sets of paperwork are worth less than that.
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
                    <tr key={String(row.lineId)}>
                      <td>
                        <div className="cell-key">{row.item?.sku}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {row.item?.name}
                        </div>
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
                              className="right cell-num"
                              style={{
                                borderLeft: "1px solid var(--line, #e5e7eb)",
                                opacity: dim ? 0.45 : 1,
                                fontWeight: cell.isLowest ? 700 : 400,
                                color: cell.isLowest
                                  ? "var(--color-emerald-700, #047857)"
                                  : undefined,
                              }}
                            >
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

                {mayBuy && !awarded && (
                  <div className="row" style={{ marginTop: 10, gap: 6 }}>
                    {c.technicallyQualified ? (
                      <>
                        <button
                          className="btn btn-sm btn-signal"
                          onClick={() => {
                            setAward(c.quotationId);
                            setReason("");
                          }}
                        >
                          <Award size={13} /> Award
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
                <td className="cell-key">{l.item?.sku || l.description}</td>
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
