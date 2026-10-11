import { useEffect, useState } from "react";
import {
  Truck,
  PauseCircle,
  XCircle,
  CheckCircle2,
  Paperclip,
  TriangleAlert,
} from "lucide-react";
import { get, post } from "../../api/client.js";
import { useToast } from "../../context/ToastContext.jsx";
import { useCan } from "../sales/primitives.jsx";
import {
  Panel,
  Field,
  TextInput,
  TextArea,
  Skeleton,
  fmtDate,
} from "../primitives.jsx";

/**
 * Whether goods actually leave, and on whose say-so.
 *
 * Production builds it, quality accepts it, the store releases it into finished
 * goods — and none of those three knows whether it should go out. The customer
 * may be holding the site, the advance may be unpaid, three orders may be
 * waiting to ship together. Sales knows, because Sales is on the phone.
 *
 * ── Why the blockers are listed rather than the button greyed out ─────────
 *
 * A disabled button teaches nobody anything. "Two lines have nothing in the
 * finished goods store yet" sends a salesperson to the right desk; a grey
 * rectangle sends them to whoever answers first. So the three gates —
 * confirmed, decided, physically available — are answered separately and shown
 * as sentences.
 *
 * ── Why HOLD is not the same as NO ────────────────────────────────────────
 *
 * A hold is temporary and expects to be lifted: the site is flooded, the
 * customer is away, the advance clears Thursday. NO is the order not shipping
 * as it stands. Collapsing them into one flag loses the difference, and the
 * difference is what the follow-up depends on.
 */

const OPTIONS = [
  {
    key: "YES",
    label: "Release for dispatch",
    icon: CheckCircle2,
    tone: "ok",
    blurb: "The store can ship this. They are told as soon as you save.",
  },
  {
    key: "HOLD",
    label: "Hold",
    icon: PauseCircle,
    tone: "warn",
    blurb: "Built and ready, but not going yet. Expects to be lifted.",
  },
  {
    key: "NO",
    label: "Do not dispatch",
    icon: XCircle,
    tone: "alert",
    blurb: "Not shipping as it stands.",
  },
];

export default function DispatchDecision({ orderId, onChanged }) {
  const toast = useToast();
  const can = useCan();
  const mayDecide = can("sales.dispatch.edit", "sales.order.edit");

  const [state, setState] = useState(null);
  const [choice, setChoice] = useState(null);
  const [reason, setReason] = useState("");
  const [plannedFor, setPlannedFor] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () =>
    get(`/sales/orders/${orderId}/dispatch`)
      .then(({ data }) => {
        setState(data);
        setChoice(null);
        setReason("");
        setInvoiceNumber(data.invoice?.number || "");
        setPlannedFor(
          data.decision?.plannedFor ? String(data.decision.plannedFor).slice(0, 10) : "",
        );
      })
      .catch((err) => toast.error(err.message || "Could not read the dispatch status"));

  useEffect(() => { if (orderId) load(); }, [orderId]);

  const save = async () => {
    setBusy(true);
    try {
      await post(`/sales/orders/${orderId}/dispatch-decision`, {
        decision: choice,
        reason: reason.trim() || undefined,
        plannedFor: plannedFor || undefined,
        invoiceNumber: invoiceNumber.trim() || undefined,
      });
      toast.success(
        choice === "YES" ? "Released — the store has been told" : `Dispatch set to ${choice.toLowerCase()}`,
      );
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(err.message || "Could not record the decision");
    } finally {
      setBusy(false);
    }
  };

  if (!state) return <Panel title="Dispatch"><Skeleton height={120} /></Panel>;

  const current = state.decision.value;
  const currentMeta = OPTIONS.find((o) => o.key === current);

  return (
    <Panel
      title="Dispatch"
      actions={
        <span className={`pill pill--${currentMeta?.tone || "neutral"}`}>
          {current === "PENDING" ? "Not decided" : currentMeta?.label}
        </span>
      }
    >
      {current !== "PENDING" && (
        <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>
          {state.decision.by ? `${state.decision.by} · ` : ""}
          {state.decision.at ? fmtDate(state.decision.at) : ""}
          {state.decision.reason ? ` — ${state.decision.reason}` : ""}
        </p>
      )}

      {state.blockers.length > 0 && (
        <div className="banner banner--warn" role="note">
          <TriangleAlert size={15} aria-hidden="true" />
          <div>
            {state.blockers.map((b, i) => (
              <p key={i} style={{ margin: i ? "4px 0 0" : 0 }}>{b}</p>
            ))}
          </div>
        </div>
      )}

      {state.stock.lines.length > 0 && (
        <table className="grid-table" style={{ marginBottom: 12 }}>
          <thead>
            <tr>
              <th>Line</th>
              <th className="right">Outstanding</th>
              <th className="right">In FG store</th>
            </tr>
          </thead>
          <tbody>
            {state.stock.lines.map((l, i) => (
              <tr key={i} className={l.short > 0 ? "is-muted" : ""}>
                <td>{l.description || "—"}</td>
                <td className="right cell-num">{l.outstanding}</td>
                <td className="right cell-num">
                  {l.inFgStore}
                  {l.short > 0 && (
                    <div style={{ fontSize: 12, color: "var(--color-amber-600)" }}>
                      {l.short} short
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {mayDecide ? (
        <>
          <div className="dispatch-options">
            {OPTIONS.map(({ key, label, icon: Icon, tone, blurb }) => (
              <button
                key={key}
                className={`dispatch-option is-${tone}${choice === key ? " is-on" : ""}`}
                onClick={() => setChoice(key)}
                aria-pressed={choice === key}
              >
                <span className="dispatch-option__head">
                  <Icon size={14} aria-hidden="true" /> {label}
                </span>
                <span className="dispatch-option__blurb">{blurb}</span>
              </button>
            ))}
          </div>

          {choice && (
            <div className="stack" style={{ marginTop: 12 }}>
              {choice === "YES" && (
                <>
                  <Field
                    label="Invoice number"
                    hint="Attached to the order, so the basis for the dispatch sits with the decision rather than only on the challan."
                  >
                    <TextInput
                      value={invoiceNumber}
                      onChange={(e) => setInvoiceNumber(e.target.value)}
                      placeholder="INV/2026/00123"
                    />
                  </Field>
                  <Field label="Planned for" hint="Your target, separate from the delivery date promised on the order.">
                    <TextInput
                      type="date"
                      value={plannedFor}
                      onChange={(e) => setPlannedFor(e.target.value)}
                    />
                  </Field>
                </>
              )}

              <Field
                label={choice === "YES" ? "Note (optional)" : "Reason"}
                hint={
                  choice === "HOLD"
                    ? "The first thing anyone chasing this order will ask."
                    : choice === "NO"
                      ? "Recorded against the order."
                      : "Anything the store should know before it goes."
                }
              >
                <TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>

              <div className="access-commit">
                <span className="muted">
                  {choice === "YES"
                    ? "The store's dispatch queue picks this up immediately."
                    : "Nothing ships until this is changed."}
                </span>
                <button
                  className="btn btn--primary"
                  onClick={save}
                  disabled={busy || (choice !== "YES" && !reason.trim())}
                >
                  <Truck size={14} /> {busy ? "Saving…" : "Record decision"}
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          Deciding whether an order dispatches needs <code className="mono-xs">sales.dispatch.edit</code>.
        </p>
      )}

      {state.invoice?.number && (
        <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
          <Paperclip size={12} aria-hidden="true" /> Invoice {state.invoice.number}
          {state.invoice.amount ? ` · ${state.invoice.amount}` : ""}
        </p>
      )}
    </Panel>
  );
}
