import { useEffect, useState } from "react";
import { api, unwrap } from "../../api/client.js";
import { proformaApi } from "../../api/salesApi.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { money } from "./primitives.jsx";

const MODES = ["NEFT", "RTGS", "UPI", "CHEQUE", "BANK", "CASH"];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";

/**
 * A payment the customer made against a proforma invoice.
 *
 * It becomes a customer receipt against the accepted quotation the PI came from, linked to
 * the PI — so it carries to the order and is adjusted on the final invoice. Someone with
 * accounts.post saves and posts it in one step; anyone else saves a draft for Finance to post.
 * Never more than is left to receive.
 */
export default function RecordPaymentDialog({ proforma, position, onClose, onSaved }) {
  const { can } = useAuth();
  const canPost = can("accounts.post");
  const recordable = r2(position?.recordable ?? proforma.total);
  const suggested = position?.advanceDue > 0 ? Math.min(position.advanceDue, recordable) : "";
  const [accounts, setAccounts] = useState([]);
  const [f, setF] = useState({ amount: suggested ? String(suggested) : "", date: new Date().toISOString().slice(0, 10), mode: "NEFT", referenceNo: "", bankAccount: "", remarks: "" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);

  useEffect(() => {
    api.get("/sales/receipts/accounts").then((r) => {
      const list = unwrap(r) || [];
      setAccounts(list);
      if (list.length === 1) setF((x) => ({ ...x, bankAccount: list[0]._id }));
    }).catch(() => {});
  }, []);

  const amount = Number(f.amount);
  const tooMuch = amount > recordable + 0.5;
  const needRef = f.mode !== "CASH" && !f.referenceNo.trim();
  const ready = amount > 0 && !tooMuch && !needRef;

  const save = async (post) => {
    setBusy(true);
    setProblem(null);
    try {
      const res = await proformaApi.payment(proforma._id, { ...f, amount, bankAccount: f.bankAccount || undefined, post });
      onSaved?.(res?.data, post);
    } catch (e) {
      setProblem(`Nothing was saved. ${err(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal s-modal--wide" role="dialog" aria-modal="true" aria-labelledby="pay-title" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title" id="pay-title">Record payment against {proforma.number}</h3>
        <p className="s-muted" style={{ marginTop: -4 }}>
          PI {money(proforma.total)}
          {proforma.advanceAmount > 0 ? ` · advance asked ${money(proforma.advanceAmount)}` : ""}
          {position ? ` · received ${money(position.received)} · left to collect ${money(position.toCollect)}` : ""}
        </p>
        <form onSubmit={(e) => { e.preventDefault(); if (ready) save(canPost); }}>
          <div className="s-pay__form">
            <label className="s-field"><span>Amount received *</span>
              <input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} aria-invalid={tooMuch || undefined} autoFocus required />
              <small className={tooMuch ? "s-pay__bad" : "s-muted"}>
                {tooMuch ? `More than is left to receive — at most ${money(recordable)}.` : `Up to ${money(recordable)}.`}
                {position?.advanceDue > 0 && <> <button type="button" className="btn btn--ghost btn--sm" onClick={() => setF({ ...f, amount: String(Math.min(position.advanceDue, recordable)) })}>Advance {money(position.advanceDue)}</button></>}
                {recordable > 0 && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setF({ ...f, amount: String(recordable) })}>Full balance</button>}
              </small>
            </label>
            <label className="s-field"><span>Received on</span>
              <input type="date" value={f.date} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setF({ ...f, date: e.target.value })} />
            </label>
            <label className="s-field"><span>Mode</span>
              <select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>{MODES.map((m) => <option key={m}>{m}</option>)}</select>
            </label>
            <label className="s-field"><span>Reference {f.mode === "CASH" ? "(optional)" : "* (UTR / cheque no.)"}</span>
              <input value={f.referenceNo} onChange={(e) => setF({ ...f, referenceNo: e.target.value })} />
            </label>
            <label className="s-field"><span>Into account{canPost ? " *" : ""}</span>
              <select value={f.bankAccount} onChange={(e) => setF({ ...f, bankAccount: e.target.value })} disabled={!accounts.length}>
                <option value="">{accounts.length ? (canPost ? "Choose bank / cash…" : "Finance chooses when posting") : "No bank / cash account in the chart"}</option>
                {accounts.map((a) => <option key={a._id} value={a._id}>{a.code} {a.name}</option>)}
              </select>
            </label>
            <label className="s-field"><span>Remarks</span>
              <input value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} />
            </label>
          </div>
          {problem && <p className="s-pay__bad" role="alert">{problem}</p>}
          <p className="s-muted" style={{ fontSize: 12 }}>
            Recorded against {position?.quotation ? `quotation ${position.quotation.number}` : "the customer"} and this PI; the order and the final invoice inherit it.
          </p>
          <div className="s-modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            {canPost && <button type="button" className="btn btn--ghost" disabled={busy || !ready} onClick={() => save(false)}>Save draft</button>}
            <button type="submit" className="btn btn--primary" disabled={busy || !ready || (canPost && !f.bankAccount && accounts.length !== 1)}>
              {busy ? "Saving…" : canPost ? "Save and post" : "Save — Finance posts it"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
