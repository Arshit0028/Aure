import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Paperclip } from "lucide-react";
import { get, post } from "../../api/client.js";
import { Field, PageHeader, Select, TextArea, TextInput } from "../../components/primitives.jsx";
import { FileUpload } from "../../components/FileUpload.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import "../../styles/complaints.css";

/**
 * One complaint, and what has been done about it.
 *
 * The actions offered change with the state, because a form that shows every
 * button at once is a form where people press the wrong one. The history is on
 * the page rather than behind a tab: "what did we tell them, and when" is the
 * only question anyone asks about a complaint six months later.
 */

const RESOLUTIONS = [
  ["REPAIRED", "Repaired"],
  ["REPLACED", "Replaced"],
  ["CREDIT_NOTE", "Credit note issued"],
  ["RETURN_ACCEPTED", "Return accepted"],
  ["SITE_VISIT_DONE", "Site visit done"],
  ["DOCUMENT_REISSUED", "Document reissued"],
  ["ADVICE_GIVEN", "Advice given"],
  ["NO_FAULT_FOUND", "No fault found"],
  ["WITHDRAWN_BY_CUSTOMER", "Withdrawn by the customer"],
  ["OTHER", "Something else"],
];

const titleCase = (s) => String(s || "").replace(/_/g, " ").toLowerCase();
const when = (d) => (d ? new Date(d).toLocaleString() : "");

export default function ComplaintDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  const mayAct = can("sales.update", "quality.update", "admin.update");

  const [c, setC] = useState(null);
  const [users, setUsers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState(null); // 'assign' | 'resolve' | 'close' | 'reject'
  const [form, setForm] = useState({});

  const load = useCallback(async () => {
    try {
      const { data } = await get(`/complaints/${id}`);
      setC(data);
    } catch (err) {
      toast.error(err);
    }
  }, [id, toast]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    get("/admin/users", { limit: 300 }).then((r) => setUsers(r?.data || [])).catch(() => setUsers([]));
  }, []);

  const act = async (path, body, message) => {
    setBusy(true);
    try {
      await post(`/complaints/${id}/${path}`, body, { silent: true });
      toast.success(message);
      setPanel(null);
      setForm({});
      await load();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  if (!c) return <p className="muted" style={{ padding: 20 }}>Loading…</p>;

  const open = ["OPEN", "ACKNOWLEDGED", "INVESTIGATING"].includes(c.status);

  return (
    <div className="cmp-page">
      <button className="btn btn-ghost btn-sm" onClick={() => navigate("/sales/complaints")}>
        <ArrowLeft size={14} /> All complaints
      </button>

      <PageHeader
        eyebrow={`Complaint · ${titleCase(c.category)}`}
        title={c.number}
        subtitle={c.title}
        actions={
          <span className={`pill pill--st-${String(c.status).toLowerCase()}`}>{titleCase(c.status)}</span>
        }
      />

      <div className="cmp-detail">
        <section className="panel">
          <div className="panel-body">
            <dl className="cmp-facts">
              <div><dt>Customer</dt><dd>{c.customer?.name || "—"}</dd></div>
              <div><dt>Who complained</dt><dd>{c.contactName || "—"}{c.contactPhone ? ` · ${c.contactPhone}` : ""}</dd></div>
              <div><dt>Product</dt><dd>{c.product ? `${c.product.sku} · ${c.product.name}` : "Not about a product"}</dd></div>
              <div><dt>Serial</dt><dd>{c.productSerial || "—"}</dd></div>
              <div><dt>Severity</dt><dd><span className={`pill pill--sev-${String(c.severity).toLowerCase()}`}>{titleCase(c.severity)}</span></dd></div>
              <div><dt>Reached us by</dt><dd>{titleCase(c.channel)}</dd></div>
              <div><dt>Complained on</dt><dd>{new Date(c.complainedOn).toLocaleDateString()}</dd></div>
              <div><dt>Order</dt><dd>{c.salesOrderNumber || "—"}</dd></div>
              <div><dt>Invoice</dt><dd>{c.invoiceNumber || "—"}</dd></div>
              <div><dt>Owner</dt><dd>{c.assignedTo?.name || <span className="cmp-unowned">nobody yet</span>}</dd></div>
              {c.dueOn && <div><dt>Answer by</dt><dd>{new Date(c.dueOn).toLocaleDateString()}</dd></div>}
            </dl>

            <h3 className="cmp-h3">What they told us</h3>
            <p className="cmp-body">{c.description}</p>

            {c.investigationNote && (
              <>
                <h3 className="cmp-h3">What we found</h3>
                <p className="cmp-body">{c.investigationNote}</p>
              </>
            )}

            {c.resolution?.action && (
              <>
                <h3 className="cmp-h3">What we did</h3>
                <p className="cmp-body">
                  <b>{titleCase(c.resolution.action)}</b> — {c.resolution.note}
                  {c.resolution.rootCause && <><br /><span className="muted">Root cause: {c.resolution.rootCause}</span></>}
                </p>
              </>
            )}

            {c.rejectedReason && (
              <>
                <h3 className="cmp-h3">Not accepted</h3>
                <p className="cmp-body">{c.rejectedReason}</p>
              </>
            )}
          </div>
        </section>

        <aside className="cmp-side">
          {mayAct && (
            <section className="panel">
              <div className="panel-head"><h2>What next</h2></div>
              <div className="panel-body cmp-actions">
                {open && (
                  <button className="btn btn-sm" onClick={() => setPanel("assign")} disabled={busy}>
                    {c.assignedTo ? "Reassign" : "Assign an owner"}
                  </button>
                )}
                {["OPEN", "ACKNOWLEDGED"].includes(c.status) && (
                  <button className="btn btn-sm" onClick={() => act("investigate", {}, "Investigation started")} disabled={busy}>
                    Start investigating
                  </button>
                )}
                {["ACKNOWLEDGED", "INVESTIGATING"].includes(c.status) && (
                  <button className="btn btn-sm btn-signal" onClick={() => setPanel("resolve")} disabled={busy}>
                    Record what we did
                  </button>
                )}
                {c.status === "RESOLVED" && (
                  <button className="btn btn-sm btn-signal" onClick={() => setPanel("close")} disabled={busy}>
                    Close it
                  </button>
                )}
                {["RESOLVED", "CLOSED", "REJECTED"].includes(c.status) && (
                  <button className="btn btn-sm" onClick={() => act("investigate", {}, "Reopened")} disabled={busy}>
                    Reopen — they came back
                  </button>
                )}
                {open && (
                  <button className="btn btn-sm btn-ghost" onClick={() => setPanel("reject")} disabled={busy}>
                    Not our fault
                  </button>
                )}
              </div>
            </section>
          )}

          <section className="panel">
            <div className="panel-head"><h2><Paperclip size={13} aria-hidden="true" /> Reports and photos</h2></div>
            <div className="panel-body">
              <FileUpload
                category="complaint"
                entityType="Complaint"
                entityId={c._id}
                existing={c.attachments || []}
                onUploaded={async (files) => {
                  await act("attachments", { fileIds: (files || []).map((f) => f._id || f.id) }, "Attached");
                }}
              />
            </div>
          </section>

          <section className="panel">
            <div className="panel-head"><h2>History</h2></div>
            <div className="panel-body">
              <ol className="cmp-timeline">
                {(c.events || []).slice().reverse().map((e, i) => (
                  <li key={i}>
                    <b>{titleCase(e.action)}</b>
                    <span className="muted"> · {e.byName || "someone"} · {when(e.at)}</span>
                    {e.note && <div className="cmp-small">{e.note}</div>}
                  </li>
                ))}
              </ol>
            </div>
          </section>
        </aside>
      </div>

      {panel === "assign" && (
        <Panel title="Who is answering this?" onClose={() => setPanel(null)} busy={busy}
          onSubmit={() => act("assign", { assignedTo: form.assignedTo, dueOn: form.dueOn || undefined, note: form.note }, "Assigned")}>
          <Field label="Owner" required>
            <Select
              value={form.assignedTo || ""}
              onChange={(e) => setForm({ ...form, assignedTo: e.target.value })}
              required
              placeholder="Choose…"
              options={users.map((u) => ({ value: u._id, label: u.name }))}
            />
          </Field>
          <Field label="Answer by" hint="What you promised the customer">
            <TextInput type="date" value={form.dueOn || ""} onChange={(e) => setForm({ ...form, dueOn: e.target.value })} />
          </Field>
          <Field label="Note">
            <TextArea rows={2} value={form.note || ""} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </Field>
        </Panel>
      )}

      {panel === "resolve" && (
        <Panel title="What did we do about it?" onClose={() => setPanel(null)} busy={busy}
          onSubmit={() => act("resolve", form, "Resolution recorded")}>
          <Field label="What was done" required>
            <Select
              value={form.action || ""}
              onChange={(e) => setForm({ ...form, action: e.target.value })}
              required
              placeholder="Choose…"
              options={RESOLUTIONS.map(([value, label]) => ({ value, label }))}
            />
          </Field>
          <Field label="What you told the customer" required hint="This is the part that gets read later">
            <TextArea rows={4} value={form.note || ""} onChange={(e) => setForm({ ...form, note: e.target.value })} required />
          </Field>
          <Field label="Root cause" hint="Why it happened, where you know">
            <TextInput value={form.rootCause || ""} onChange={(e) => setForm({ ...form, rootCause: e.target.value })} />
          </Field>
          <Field label="Credit note number" hint="Only if money moved">
            <TextInput value={form.creditNoteNumber || ""} onChange={(e) => setForm({ ...form, creditNoteNumber: e.target.value })} />
          </Field>
        </Panel>
      )}

      {panel === "close" && (
        <Panel title="Close the complaint" onClose={() => setPanel(null)} busy={busy}
          onSubmit={() => act("close", { note: form.note, customerSatisfied: form.customerSatisfied === "yes" }, "Closed")}>
          <Field label="Was the customer happy with it?">
            <Select
              value={form.customerSatisfied || ""}
              onChange={(e) => setForm({ ...form, customerSatisfied: e.target.value })}
              placeholder="Not asked"
              options={[{ value: "yes", label: "Yes" }, { value: "no", label: "No" }]}
            />
          </Field>
          <Field label="Closing note">
            <TextArea rows={3} value={form.note || ""} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </Field>
        </Panel>
      )}

      {panel === "reject" && (
        <Panel title="Why is this not accepted?" onClose={() => setPanel(null)} busy={busy}
          onSubmit={() => act("reject", { reason: form.reason }, "Recorded")}>
          <Field label="Reason" required hint="The customer will be told this, so write it as you would say it">
            <TextArea rows={3} value={form.reason || ""} onChange={(e) => setForm({ ...form, reason: e.target.value })} required />
          </Field>
        </Panel>
      )}
    </div>
  );
}

function Panel({ title, children, onClose, onSubmit, busy }) {
  return (
    <div className="cmp-modal" role="dialog" aria-modal="true" aria-label={title}>
      <form
        className="cmp-modal__box"
        onSubmit={(e) => { e.preventDefault(); onSubmit(); }}
      >
        <header className="cmp-modal__head"><h2>{title}</h2></header>
        {children}
        <footer className="cmp-modal__actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-signal" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        </footer>
      </form>
    </div>
  );
}
