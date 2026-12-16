import { useRef, useState } from "react";
import { useParams, Link } from "react-router-dom";
import {
  Upload,
  FileCheck2,
  ShieldCheck,
  TriangleAlert,
  Eye,
  EyeOff,
  Download,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api, post, UPLOAD_TIMEOUT_MS } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  PageHeader,
  Panel,
  Skeleton,
  EmptyState,
  StatusPill,
  Field,
  Select,
  TextInput,
  fmtDate,
} from "../../components/primitives.jsx";

/**
 * One inspection, and the reports that hang off it.
 *
 * Inspections were a generic CRUD list with no detail screen, so the
 * `attachments` array on the model had nowhere to be filled from. That is why
 * a PDI could exist as a policy and not as a document.
 *
 * ── Why the reports are typed ─────────────────────────────────────────────
 *
 * On a transformer the distinction is not cosmetic. A PDI is the document the
 * customer's inspector signs and dispatch has to carry; a routine test
 * certificate is a statutory record; a photo of the nameplate is neither.
 * A list of files called "attachments" makes dispatch open each one to find
 * out which is which, and dispatch is the worst place to be discovering that.
 *
 * ── Customer-facing is a separate decision ────────────────────────────────
 *
 * Some reports travel with the goods and some stay in the plant. It defaults
 * sensibly by type — a PDI nobody shared is a PDI nobody can produce at
 * handover — but it is shown per file and can be changed, because the
 * exception is real: a failed test filed for the record is not something to
 * send the customer.
 */

const REPORT_TYPES = [
  { value: "PDI", label: "PDI — pre-despatch inspection" },
  { value: "ROUTINE_TEST", label: "Routine test results" },
  { value: "ROUTINE_TEST_CERT", label: "Routine test certificate" },
  { value: "TYPE_TEST", label: "Type test report" },
  { value: "GUARANTEE", label: "Guarantee certificate" },
  { value: "PACKING_LIST", label: "Packing list" },
  { value: "OTHER", label: "Other" },
];

const readableSize = (b) =>
  !b ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`;

export default function InspectionDetail() {
  const { id } = useParams();
  const { can, user } = useAuth();
  const toast = useToast();
  /* Management and Admin may force a finished-goods receipt when the automatic one cannot find
     the output — it can create FG stock, so it is theirs alone. Same roles as the stock
     import/opening-balance tools. */
  const myRoles = (user?.roles || []).map((r) => (typeof r === "string" ? r : r.code)).concat(user?.roleCodes || []);
  const isManager = myRoles.some((r) => ["ADMIN", "MANAGEMENT"].includes(String(r || "").toUpperCase()));
  const fileRef = useRef(null);

  const [type, setType] = useState("PDI");
  const [number, setNumber] = useState("");
  const [reportSerials,setReportSerials]=useState([]);
  const {data:serialChoices,meta:serialMeta,loading:serialLoading,error:serialError,reload:reloadSerials}=useResource(`/quality/inspections/${id}/product-serials`,null,{live:["ProductSerial"]});
  const [busy, setBusy] = useState(false);
  const [uploadError,setUploadError]=useState("");
  const [progress,setProgress]=useState(null);
  const serialRequired=["PDI","ROUTINE_TEST","ROUTINE_TEST_CERT","GUARANTEE"].includes(type);

  const mayUpload = can("quality.update");
  const { data, loading, reload: refresh } = useResource(`/quality/inspections/${id}`);

  /*
   * Approving quality used to show "released" no matter what the finished-goods store actually
   * did. The response now carries the FG outcome (received / short / blocked with a reason), so
   * the message tells the truth: how many reached the store, or why none did and that it can be
   * retried once the cause is fixed.
   */
  const [fgOutcome, setFgOutcome] = useState(null);
  const approve = async () => {
    setBusy(true);
    try {
      const res = await post(`/production/work-orders/${data.referenceId}/qc-approve`, {});
      const fg = res?.data?.fgRelease || res?.fgRelease;
      setFgOutcome(fg || null);
      if (fg && fg.ok && fg.received > 0) {
        toast.success(`${fg.received} received into finished goods — available for dispatch`);
      } else if (fg && fg.ok) {
        // already approved and everything accepted is already in the store
        toast.success(fg.reason || `${data.referenceNumber} is released`);
      } else if (fg) {
        toast.error(`Finished goods did not fully receive. ${fg.reason || ""}`);
      } else {
        toast.success(`Quality passed — ${data.referenceNumber} is released`);
      }
      refresh();
    } catch (err) {
      toast.error(err.message || "Could not record the approval");
    } finally {
      setBusy(false);
    }
  };

  const retryFg = async () => {
    setBusy(true);
    try {
      const res = await post(`/production/work-orders/${data.referenceId}/fg-receipt/retry`, {});
      const fg = res?.data || res;
      setFgOutcome(fg || null);
      if (fg?.ok) toast.success(`Finished goods received ${fg.received}`);
      else toast.error(fg?.reason || "Finished goods still could not be received");
      refresh();
    } catch (err) {
      toast.error(err.message || "Retry failed");
    } finally {
      setBusy(false);
    }
  };

  /* Management override: receive the accepted quantity into the FG store even when the automatic
     release found nothing to move. It posts the shortfall straight into the store, so it always
     completes — capped at what quality accepted, and recorded against the person who did it. */
  const manualFg = async () => {
    setBusy(true);
    try {
      const res = await post(`/production/work-orders/${data.referenceId}/fg-receipt/manual`, {
        reason: "Received manually from Quality",
      });
      const fg = res?.data || res;
      setFgOutcome(fg?.ok ? { ok: true, received: fg.received, reason: fg.reason } : fg);
      if (fg?.ok) toast.success(fg.reason || `Received ${fg.received} into finished goods`);
      else toast.error(fg?.reason || "Could not receive into finished goods");
      refresh();
    } catch (err) {
      toast.error(err.message || "Manual receipt failed");
    } finally {
      setBusy(false);
    }
  };

  const upload = async (file) => {
    if (!file || busy) return;
    setUploadError("");
    const problem = !file.size ? "The selected file is empty (0 bytes). Open and re-export the PDF, then select it again." : file.size>25*1024*1024 ? "File exceeds 25 MB. Compress or split it, then try again." : serialRequired&&serialChoices?.length&&!reportSerials.length ? "Confirm the serial numbers printed on this report first." : "";
    if(problem){setUploadError(problem);if(fileRef.current)fileRef.current.value="";return;}
    setBusy(true);setProgress(0);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("type", type);
      form.append("productSerials",JSON.stringify(reportSerials));
      if (number.trim()) form.append("number", number.trim());

      await api.post(`/quality/inspections/${id}/reports`, form, {
        silent:true, timeout:UPLOAD_TIMEOUT_MS, onUploadProgress:e=>setProgress(e.total?Math.round(e.loaded/e.total*100):null),
      });
      toast.success(`${type.replace(/_/g, " ")} attached`);
      setNumber("");setReportSerials([]);
      refresh();
    } catch (err) {
      setUploadError((err.message || "The upload did not go through")+(err.requestId?" · Reference "+err.requestId:""));
    } finally {
      setBusy(false);
      setProgress(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  if (loading && !data) return <Skeleton height={300} />;
  if (!data) {
    return (
      <EmptyState
        title="That inspection no longer exists"
        action={<Link className="btn btn--ghost" to="/quality/inspections">Back to inspections</Link>}
      />
    );
  }

  const reports = data.reports || [];
  const hasPdi = reports.some((r) => r.type === "PDI");
  const isFinal = data.stage === "FINAL";

  return (
    <>
      <PageHeader
        eyebrow="Quality"
        title={data.number}
        subtitle={[
          data.stage?.toLowerCase().replace(/_/g, " "),
          data.referenceNumber,
          data.item?.name,
          data.item?.sku,
        ].filter(Boolean).join(" · ")}
        actions={<StatusPill value={data.verdict || data.result || "PENDING"} />}
      />

      {/* The parameters first — they are the inspection. The reports and the
          result summary follow from them. */}
      <ParameterEntry key={data.status} inspection={data} onRecorded={refresh} />

      <div className="product-grid" style={{ marginTop: 16 }}>
        <div className="stack">
          <Panel title="Result">
            <dl className="fact-list">
              <div><dt>Stage</dt><dd>{data.stage}</dd></div>
              <div><dt>Date</dt><dd>{data.date ? fmtDate(data.date) : "—"}</dd></div>
              <div><dt>Inspected</dt><dd>{data.inspectedQty ?? "—"}</dd></div>
              <div><dt>Accepted</dt><dd>{data.acceptedQty ?? 0}</dd></div>
              <div><dt>Rejected</dt><dd>{data.rejectedQty ?? 0}</dd></div>
              <div><dt>Rework</dt><dd>{data.reworkQty ?? 0}</dd></div>
            </dl>
          </Panel>

          {/*
            The gate this screen exists to satisfy. Dispatch refuses a work
            order with no PDI, and saying so here — where the document is
            uploaded — beats saying it at the loading bay.
          */}
          {/*
            Approving from here. An inspector who has just signed the result
            should not have to go back to the work order to acknowledge it —
            and the approval refuses anyway unless the recorded verdict passed,
            so there is nothing to protect by making them travel.
          */}
          {isFinal && data.status === "POSTED" && data.referenceType === "WorkOrder" &&
            ["PASS", "PARTIAL"].includes(data.verdict) && can("quality.approve") && (
            <button
              className="btn btn--primary"
              disabled={busy}
              onClick={approve}
            >
              <ShieldCheck size={14} /> Approve and release {data.referenceNumber}
            </button>
          )}

          {/*
            What the finished-goods store actually did on approval. A plain "released" hid the
            case this screen exists to surface: quality passed but the goods never reached FG. When
            that happens the reason is shown and the receipt can be retried once it is fixed —
            retrying is safe, the release is capped at what is accepted and not yet received.
          */}
          {fgOutcome && !fgOutcome.ok && (
            <div className="banner banner--warn" style={{ marginTop: 10 }}>
              <span>
                Finished goods {fgOutcome.received > 0 ? `received ${fgOutcome.received}, but ` : "did not receive: "}
                {fgOutcome.reason}
              </span>
              {fgOutcome.retryable && (
                <button className="btn btn--sm" disabled={busy} onClick={retryFg} style={{ marginLeft: 8 }}>
                  Retry finished-goods receipt
                </button>
              )}
              {isManager && (
                <button className="btn btn--sm btn--primary" disabled={busy} onClick={manualFg} style={{ marginLeft: 8 }}>
                  Receive into FG (Management)
                </button>
              )}
            </div>
          )}
          {fgOutcome && fgOutcome.ok && fgOutcome.received > 0 && (
            <div className="banner banner--ok" style={{ marginTop: 10 }}>
              <ShieldCheck size={15} aria-hidden="true" />
              <span>{fgOutcome.received} received into finished goods — available for dispatch.</span>
            </div>
          )}

          {isFinal && (
            hasPdi ? (
              <div className="banner banner--ok">
                <ShieldCheck size={15} aria-hidden="true" />
                <span>PDI report attached. Dispatch can proceed once sales releases the order.</span>
              </div>
            ) : (
              <div className="banner banner--warn">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  No PDI report yet. Dispatch is blocked without one — the goods would arrive and
                  not be able to be handed over.
                </span>
              </div>
            )
          )}
        </div>

        <Panel
          title="Reports"
          actions={<span className="muted">{reports.length} attached</span>}
        >
          {reports.length === 0 ? (
            <EmptyState
              title="No reports yet"
              body="Test results, certificates and the PDI go here. They travel with the dispatch documents."
            />
          ) : (
            <ul className="report-list">
              {reports.map((r, i) => (
                <li key={r._id || i}>
                  <span className="report-list__icon"><FileCheck2 size={15} aria-hidden="true" /></span>
                  <span className="report-list__body">
                    <span className="report-list__type">
                      {(REPORT_TYPES.find((t) => t.value === r.type)?.label || r.type).split(" — ")[0]}
                      {r.number && <span className="mono-xs"> · {r.number}</span>}
                    </span>
                    <span className="report-list__name">{r.name}</span>
                    {r.serialNumbers?.length>0&&<span className="muted">Serials: {r.serialNumbers.join(", ")}</span>}
                    <span className="muted" style={{ fontSize: 11 }}>
                      {readableSize(r.size)}
                      {r.uploadedAt ? ` · ${fmtDate(r.uploadedAt)}` : ""}
                    </span>
                  </span>
                  <span
                    className={`report-list__share${r.shareWithCustomer ? " is-on" : ""}`}
                    title={r.shareWithCustomer
                      ? "Travels with the dispatch documents"
                      : "Internal — not sent to the customer"}
                  >
                    {r.shareWithCustomer ? <Eye size={13} /> : <EyeOff size={13} />}
                  </span>
                  {r.url && (
                    <a className="btn btn--ghost btn--sm" href={r.url} target="_blank" rel="noreferrer">
                      <Download size={12} /> Open
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}

          {mayUpload && (
            <div className="report-upload">
              <Field label="Report type">
                <Select
                  value={type}
                  onChange={(e) => {setType(e.target.value);setReportSerials([]);setUploadError("");}}
                  options={REPORT_TYPES}
                />
              </Field>
              <Field label="Report number" hint="Optional — the certificate's own reference.">
                <TextInput value={number} onChange={(e) => setNumber(e.target.value)} />
              </Field>

              {serialChoices?.length>0&&["PDI","ROUTINE_TEST","ROUTINE_TEST_CERT","GUARANTEE"].includes(type)&&<Field label="Serial numbers on the attached report"><p className="muted">Select the actual serials on the PDF once. Dispatch and invoice reuse these Quality-confirmed units.</p><button type="button" className="btn btn--sm" onClick={()=>setReportSerials(serialChoices.map(r=>r._id))}>All listed units are printed on this report</button>{serialChoices.map(r=><label key={r._id} style={{display:"block"}}><input type="checkbox" checked={reportSerials.includes(r._id)} onChange={()=>setReportSerials(v=>v.includes(r._id)?v.filter(x=>x!==r._id):[...v,r._id])}/> {r.number}</label>)}</Field>}
              {type === "PDI" && !isFinal && (
                <div className="banner banner--warn" role="note">
                  A PDI belongs on a final inspection; this one is{" "}
                  {data.stage?.toLowerCase().replace(/_/g, " ")}. The server will refuse it —
                  filing it here would put it where dispatch does not look.
                </div>
              )}

              {serialRequired&&serialMeta?.tracked&&!serialChoices?.length&&<div className="banner banner--warn" role="alert">This Work Order has no assigned serials yet. Ask Production to reconcile its existing serials; do not create new ones here. <button type="button" className="btn btn--sm" onClick={reloadSerials}>Refresh serials</button></div>}
              {serialRequired&&serialError&&<p role="alert">Serials could not load. <button type="button" className="btn btn--sm" onClick={reloadSerials}>Retry</button></p>}
              {uploadError&&<div className="banner banner--warn" role="alert">{uploadError}</div>}
              {progress!=null&&<div role="status"><progress max={100} value={progress}/> {progress===100?"Saving report…":progress+"% uploaded"}</div>}
              <input
                ref={fileRef}
                type="file"
                hidden
                accept=".pdf,.xlsx,.xls,.doc,.docx,.png,.jpg,.jpeg"
                onChange={(e) => upload(e.target.files?.[0])}
              />
              <button
                className="btn btn--primary"
                onClick={() => fileRef.current?.click()}
                disabled={busy || (type === "PDI" && !isFinal) || (serialRequired && (serialLoading || serialError || ((serialMeta?.tracked||serialChoices?.length>0)&&!reportSerials.length)))}
              >
                <Upload size={14} /> {busy ? "Uploading…" : "Choose report file"}
              </button>
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}

/* -------------------------------------------------------------------------- */

/**
 * The test parameters, and the readings against them.
 *
 * A measurement gets a number field and its limits beside it, so the
 * inspector sees whether a reading is inside before they save. A check —
 * vector group, withstand — gets pass and fail, because forcing a yes/no
 * test into a number is an encoding nobody reading the record later can undo.
 *
 * Nothing is saved as it is typed. The whole inspection is recorded at once,
 * because a signed inspection is one document, and one that was half-saved
 * across an afternoon is not something anyone should be able to sign.
 */
function ParameterEntry({ inspection, onRecorded }) {
  const toast = useToast();
  const locked = inspection.status === "POSTED";

  const [rows, setRows] = useState(() =>
    (inspection.results || []).map((r) => ({
      ...r,
      observed: r.observed ?? "",
      verdict: r.verdict || "PENDING",
    })),
  );
  const [qty, setQty] = useState({
    accepted: inspection.acceptedQty || "",
    rejected: inspection.rejectedQty || "",
    rework: inspection.reworkQty || "",
  });
  const [busy, setBusy] = useState(false);
  const [uploadError,setUploadError]=useState("");
  const [progress,setProgress]=useState(null);
  const serialRequired=["PDI","ROUTINE_TEST","ROUTINE_TEST_CERT","GUARANTEE"].includes(type);

  const set = (i, patch) => setRows((prev) => prev.map((r, n) => (n === i ? { ...r, ...patch } : r)));

  /* A live read on each numeric row, so a reading outside its limits shows
     before anyone presses save rather than after. */
  const liveVerdict = (r) => {
    if (r.kind === "CHECK") return r.verdict;
    if (r.observed === "" || r.observed == null) return "PENDING";
    if (r.lowerLimit == null && r.upperLimit == null) return "PASS";
    const v = Number(r.observed);
    return v >= (r.lowerLimit ?? -Infinity) && v <= (r.upperLimit ?? Infinity) ? "PASS" : "FAIL";
  };

  const pending = rows.filter((r) => liveVerdict(r) === "PENDING").length;
  const failing = rows.filter((r) => liveVerdict(r) === "FAIL");

  const record = async () => {
    setBusy(true);
    try {
      await post(`/quality/inspections/${inspection._id}/record`, {
        results: rows.map((r) => ({
          characteristic: r.characteristic,
          observed: r.kind === "NUMERIC" && r.observed !== "" ? Number(r.observed) : undefined,
          verdict: r.kind === "CHECK" ? r.verdict : undefined,
          remarks: r.remarks,
        })),
        acceptedQty: qty.accepted === "" ? undefined : Number(qty.accepted),
        rejectedQty: qty.rejected === "" ? undefined : Number(qty.rejected),
        reworkQty: qty.rework === "" ? undefined : Number(qty.rework),
      });
      toast.success("Inspection recorded");
      onRecorded?.();
    } catch (err) {
      toast.error(err.message || "Could not record the inspection");
    } finally {
      setBusy(false);
    }
  };

  const limitText = (r) => {
    if (r.kind === "CHECK") return "pass / fail";
    const u = r.unit ? ` ${r.unit}` : "";
    if (r.lowerLimit != null && r.upperLimit != null) return `${r.lowerLimit} – ${r.upperLimit}${u}`;
    if (r.lowerLimit != null) return `≥ ${r.lowerLimit}${u}`;
    if (r.upperLimit != null) return `≤ ${r.upperLimit}${u}`;
    return r.unit ? `reading in ${r.unit}` : "reading";
  };

  return (
    <Panel
      title="Test parameters"
      actions={
        <span className="muted">
          {rows.length - pending} of {rows.length} recorded
        </span>
      }
      footer={
        !locked && (
          <div className="access-commit">
            <span className="muted">
              {pending > 0
                ? `${pending} still to record — every parameter needs a result before this can be signed.`
                : failing.length > 0
                  ? `${failing.length} failing. Recording this will ${failing.some((r) => r.isCritical) ? "fail the lot — a critical test failed" : "reflect that in the verdict"}.`
                  : "Every parameter has a result."}
            </span>
            <button className="btn btn--primary" onClick={record} disabled={busy || pending > 0}>
              <ShieldCheck size={14} /> {busy ? "Recording…" : "Record inspection"}
            </button>
          </div>
        )
      }
    >
      {locked && (
        <div className="banner banner--info" role="note">
          Recorded and signed. A signed inspection is not edited — raise a re-inspection if the
          result needs to change.
        </div>
      )}

      <table className="grid-table insp-table">
        <thead>
          <tr>
            <th>Parameter</th>
            <th>Limit</th>
            <th className="right">Result</th>
            <th className="center">Verdict</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const v = liveVerdict(r);
            return (
              <tr key={r.characteristic} className={v === "FAIL" ? "is-over" : undefined}>
                <td>
                  <div>
                    {r.characteristic}
                    {r.isCritical && <span className="insp-critical" title="A failure here fails the whole lot">critical</span>}
                  </div>
                  {r.method && <div className="muted" style={{ fontSize: 11.5 }}>{r.method}</div>}
                </td>
                <td className="muted" style={{ fontSize: 12.5 }}>{limitText(r)}</td>
                <td className="right">
                  {r.kind === "CHECK" ? (
                    <div className="insp-toggle" role="group" aria-label={r.characteristic}>
                      {["PASS", "FAIL"].map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className={`insp-toggle__btn is-${opt.toLowerCase()}${r.verdict === opt ? " is-on" : ""}`}
                          onClick={() => set(i, { verdict: opt })}
                          disabled={locked}
                          aria-pressed={r.verdict === opt}
                        >
                          {opt === "PASS" ? "Pass" : "Fail"}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <input
                      className={`input num-input${v === "FAIL" ? " is-over" : ""}`}
                      style={{ width: 110, height: 28 }}
                      type="number"
                      step="any"
                      value={r.observed}
                      onChange={(e) => set(i, { observed: e.target.value })}
                      disabled={locked}
                      aria-invalid={v === "FAIL"}
                    />
                  )}
                </td>
                <td className="center"><StatusPill value={v} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="insp-qty">
        <Field label="Accepted" hint="Leave blank to accept the whole lot if every parameter passes.">
          <TextInput numeric value={qty.accepted} disabled={locked} onChange={(e) => setQty({ ...qty, accepted: e.target.value })} />
        </Field>
        <Field label="Rejected">
          <TextInput numeric value={qty.rejected} disabled={locked} onChange={(e) => setQty({ ...qty, rejected: e.target.value })} />
        </Field>
        <Field label="For rework">
          <TextInput numeric value={qty.rework} disabled={locked} onChange={(e) => setQty({ ...qty, rework: e.target.value })} />
        </Field>
      </div>
    </Panel>
  );
}
