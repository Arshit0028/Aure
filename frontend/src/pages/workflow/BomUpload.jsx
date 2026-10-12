import { useRef, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import {
  Upload,
  FileSpreadsheet,
  AlertTriangle,
  CheckCircle2,
  HelpCircle,
  ArrowRight,
  X,
} from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import {
  PageHeader,
  Panel,
  Skeleton,
  Field,
  Select,
  TextInput,
  EmptyState,
  fmtNum,
  fmtDate,
} from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { downloadXlsx } from "../../lib/downloadXlsx.js";

/**
 * Upload a bill of materials, match it against the Store Master, commit.
 *
 * Three states, and the screen is only ever in one: choose a file, review the
 * match, done. Nothing is written until the review is clean — the extract call
 * reads the spreadsheet and resolves it against the master without touching the
 * database, so a planner can drop a file in and see what would happen.
 *
 * The review table is the whole point. An import that silently drops rows it
 * could not read is worse than one that refuses, because the BOM looks complete
 * and fails at the bench three weeks later. So every row is shown with how it
 * matched, unresolved rows are separated out at the top rather than buried in
 * order, and the commit button stays disabled until none are left.
 *
 * Rows matched on description rather than code are called out separately. They
 * look identical to a good match in a list and are the ones most likely to be
 * wrong.
 */

const MATCH_META = {
  EXACT_SKU: {
    label: "Code",
    tone: "good",
    hint: "Item code matched exactly.",
  },
  NORMALISED: {
    label: "Code ~",
    tone: "good",
    hint: "Matched once spaces and punctuation were ignored.",
  },
  MAPPED_BY_HAND: {
    label: "Mapped",
    tone: "good",
    hint: "You chose this item.",
  },
  EXACT_NAME: {
    label: "Name",
    tone: "warn",
    hint: "Matched on description, not on code — worth checking.",
  },
  PARTIAL_NAME: {
    label: "Name ~",
    tone: "warn",
    hint: "Description is similar, not identical. Check this one.",
  },
  AMBIGUOUS: {
    label: "Ambiguous",
    tone: "bad",
    hint: "Several items fit. Pick one.",
  },
  UNMATCHED: {
    label: "Not found",
    tone: "bad",
    hint: "Not on the Store Master. Map it, or add the item first.",
  },
  INVALID_QTY: {
    label: "Bad qty",
    tone: "bad",
    hint: "Quantity is missing or not a number. Fix the spreadsheet.",
  },
};

const TONE_CLASS = {
  good: "s-chip--good",
  warn: "s-chip--warn",
  bad: "s-chip--bad",
};

export default function BomUpload() {
  const { orderId, lineId } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const fileRef = useRef(null);

  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [overrides, setOverrides] = useState({}); // spreadsheet row -> item id
  const [warehouse, setWarehouse] = useState("");
  const [priority, setPriority] = useState("NORMAL");
  const [requiredBy, setRequiredBy] = useState("");
  const [busy, setBusy] = useState(false);

  const { data: orders, loading } = useResource("/workflow/orders", {
    limit: 100,
  });
  const { data: warehouses } = useResource("/masters/warehouses", { limit: 50 });
  const { data: items } = useResource(
    "/masters/items",
    { limit: 300 },
    { skip: !preview },
  );

  const order = (orders || []).find((o) => String(o._id) === String(orderId));
  const line = order?.lines?.find((l) => String(l._id) === String(lineId));

  if (loading) return <Skeleton height={340} />;
  if (!order || !line) {
    return (
      <EmptyState
        title="That order line is not on the board"
        body="It may have been cancelled, or a work order may already be open against it."
        action={
          <Link className="btn btn-signal" to="/workflow">
            Back to the board
          </Link>
        }
      />
    );
  }

  const quantity = Number(line.quantity || 1);

  /* Sends the file for extraction. Writes nothing — this is a dry run, and it is
     re-sent whenever an override changes so the shortage figures stay honest. */
  const extract = async (nextOverrides = overrides, chosen = file) => {
    if (!chosen) return;
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", chosen);
      form.append("quantity", String(quantity));
      if (warehouse) form.append("warehouse", warehouse);
      form.append("overrides", JSON.stringify(nextOverrides));

      const { data } = await api.post("/workflow/bom/extract", form, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      setPreview(data.data ?? data);
    } catch (err) {
      const message = err?.response?.data?.error?.message || err.message;
      toast.error(message || "Could not read that file");
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  const onPick = (chosen) => {
    if (!chosen) return;
    setFile(chosen);
    setOverrides({});
    extract({}, chosen);
  };

  const setOverride = (row, itemId) => {
    const next = { ...overrides };
    if (itemId) next[row] = itemId;
    else delete next[row];
    setOverrides(next);
    extract(next);
  };

  const commit = async () => {
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("lineId", lineId);
      form.append("quantity", String(quantity));
      form.append("overrides", JSON.stringify(overrides));
      if (warehouse) form.append("warehouse", warehouse);
      if (priority) form.append("priority", priority);
      if (requiredBy) form.append("requiredBy", requiredBy);

      const { data } = await api.post(`/workflow/orders/${orderId}/bom`, form, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      const result = data.data ?? data;
      toast.success(result.next || "BOM attached and work order opened");
      navigate(`/workflow/work-orders/${result.workOrder._id}`);
    } catch (err) {
      const message = err?.response?.data?.error?.message || err.message;
      toast.error(message || "Could not attach the BOM");
    } finally {
      setBusy(false);
    }
  };

  const s = preview?.summary;
  const unresolved = (preview?.lines || []).filter((l) => !l.resolved);
  const resolved = (preview?.lines || []).filter((l) => l.resolved);

  return (
    <>
      <PageHeader
        eyebrow={`${order.number} · ${order.customer?.name || ""}`}
        title="Attach a bill of materials"
        subtitle={`${line.item?.sku || ""} — ${line.item?.name || ""} · ${fmtNum(quantity, 0)} off`}
        actions={
          <>
            <Link className="btn btn-ghost" to="/workflow">
              Cancel
            </Link>
            <button
              className="btn btn-signal"
              disabled={busy || !preview || !s?.canCommit}
              title={
                s?.canCommit
                  ? ""
                  : "Every row must resolve to an item on the Store Master first"
              }
              onClick={commit}
            >
              Attach and open work order <ArrowRight size={14} />
            </button>
          </>
        }
      />

      {/* ------------------------------ Choose ------------------------------ */}
      {!preview && (
        <Panel title="The spreadsheet">
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              onPick(e.dataTransfer.files?.[0]);
            }}
            onClick={() => fileRef.current?.click()}
            style={{
              border: "1.5px dashed var(--line-strong, #d1d5db)",
              borderRadius: 12,
              padding: "38px 24px",
              textAlign: "center",
              cursor: "pointer",
            }}
          >
            <Upload size={22} style={{ opacity: 0.5 }} />
            <div style={{ fontWeight: 600, marginTop: 8 }}>
              {busy
                ? "Reading the file…"
                : "Drop the BOM here, or click to choose"}
            </div>
            <p className="hint" style={{ maxWidth: 460, margin: "8px auto 0" }}>
              .xlsx or .csv. Column names are worked out from the headers, so
              "Part No", "Item Code" and "Material Code" all work — as do "Qty",
              "Quantity" and "Qty / Unit". Nothing is saved until you have
              reviewed the match.
            </p>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              style={{ marginTop: 10 }}
              onClick={(e) => {
                e.stopPropagation();
                downloadXlsx(
                  `/bom-engineering/template${line.item?._id ? `?product=${line.item._id}` : ""}`,
                  "BOM-format.xlsx",
                ).catch((err) => toast.error(err.message || "Could not download the format"));
              }}
            >
              Download format (Excel)
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              hidden
              onChange={(e) => onPick(e.target.files?.[0])}
            />
          </div>
        </Panel>
      )}

      {/* ------------------------------ Review ------------------------------ */}
      {preview && (
        <div className="stack" style={{ gap: 14 }}>
          <Panel
            title={
              <>
                <FileSpreadsheet size={15} style={{ verticalAlign: -2 }} />{" "}
                {preview.file?.name}
              </>
            }
            actions={
              <button
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  setPreview(null);
                  setFile(null);
                  setOverrides({});
                }}
              >
                <X size={13} /> Choose another file
              </button>
            }
          >
            <div className="grid-kpi">
              <Kpi label="Rows read" value={s.rows} />
              <Kpi
                label="Matched"
                value={s.resolved}
                tone={s.resolved === s.rows ? "good" : undefined}
              />
              <Kpi
                label="Need attention"
                value={s.needsAttention}
                tone={s.needsAttention ? "bad" : "good"}
              />
              <Kpi
                label="Short on stock"
                value={s.shortages}
                tone={s.shortages ? "warn" : "good"}
              />
            </div>

            <p className="hint" style={{ marginTop: 10, marginBottom: 0 }}>
              Columns detected:{" "}
              {Object.entries(preview.file?.columns || {}).map(
                ([field, header]) => (
                  <span
                    key={field}
                    className="s-chip s-chip--sm s-chip--neutral"
                    style={{ marginRight: 5 }}
                  >
                    {field} ← {header}
                  </span>
                ),
              )}
            </p>
          </Panel>

          {s.needsAttention > 0 && (
            <Panel
              title={
                <>
                  <AlertTriangle
                    size={15}
                    style={{ verticalAlign: -2 }}
                    className="tone-risk"
                  />{" "}
                  {s.needsAttention} row(s) need a decision
                </>
              }
              padded={false}
            >
              <div style={{ padding: "10px 14px 0" }}>
                <p className="hint" style={{ marginTop: 0 }}>
                  Nothing is created automatically — the Store Master is the
                  authority on what this plant stocks. Map each row to an
                  existing item, or add the item to the master and upload again.
                </p>
              </div>
              <div className="table-wrap">
                <table className="grid-table">
                  <thead>
                    <tr>
                      <th>Row</th>
                      <th>From the file</th>
                      <th className="right">Qty</th>
                      <th>Why</th>
                      <th style={{ minWidth: 230 }}>Map to</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unresolved.map((l) => (
                      <tr key={l.row}>
                        <td className="cell-num muted">{l.row}</td>
                        <td>
                          <div className="cell-key">
                            {l.rawSku || <span className="muted">no code</span>}
                          </div>
                          <div className="muted" style={{ fontSize: 12 }}>
                            {l.rawName}
                          </div>
                        </td>
                        <td className="right cell-num">
                          {l.quantity > 0 ? (
                            fmtNum(l.quantity)
                          ) : (
                            <span className="tone-risk">—</span>
                          )}
                        </td>
                        <td>
                          <span
                            className={`s-chip ${TONE_CLASS[MATCH_META[l.match]?.tone] || "s-chip--neutral"}`}
                          >
                            {MATCH_META[l.match]?.label || l.match}
                          </span>
                          <div
                            className="muted"
                            style={{ fontSize: 11.5, marginTop: 2 }}
                          >
                            {l.message || MATCH_META[l.match]?.hint}
                          </div>
                        </td>
                        <td>
                          {l.match === "INVALID_QTY" ? (
                            <span className="muted">
                              Fix the quantity in the file and re-upload.
                            </span>
                          ) : (
                            <Select
                              value={overrides[l.row] || ""}
                              onChange={(e) =>
                                setOverride(l.row, e.target.value)
                              }
                              options={(l.candidates?.length
                                ? l.candidates
                                : items || []
                              ).map((i) => ({
                                value: i._id,
                                label: `${i.sku} — ${i.name}`,
                              }))}
                              placeholder={
                                l.candidates?.length
                                  ? `${l.candidates.length} candidate(s)`
                                  : "Search the master…"
                              }
                            />
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}

          {s.matchedOnDescription > 0 && (
            <div className="banner tone-warn">
              <HelpCircle size={16} />
              <div>
                <strong>
                  {s.matchedOnDescription} row(s) matched on description rather
                  than code.
                </strong>{" "}
                Those look the same as a good match in the list below but are
                the ones most likely to be wrong. They are marked <em>Name</em>.
              </div>
            </div>
          )}

          <Panel
            title={`Matched components (${resolved.length})`}
            actions={
              <div className="row" style={{ gap: 8 }}>
                <Select
                  value={warehouse}
                  onChange={(e) => {
                    setWarehouse(e.target.value);
                    extract(overrides);
                  }}
                  options={(warehouses || []).map((w) => ({
                    value: w._id,
                    label: `${w.code} — ${w.name}`,
                  }))}
                  placeholder="All stores"
                />
              </div>
            }
            padded={false}
          >
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Component</th>
                    <th>Match</th>
                    <th className="right">Per unit</th>
                    <th className="right">For {fmtNum(quantity, 0)}</th>
                    <th className="right">Free stock</th>
                    <th className="right">Short</th>
                  </tr>
                </thead>
                <tbody>
                  {resolved.map((l) => (
                    <tr key={l.row}>
                      <td>
                        <div className="cell-key">{l.item.sku}</div>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {l.item.name}
                          {l.rawSku &&
                            l.rawSku.toUpperCase() !==
                              l.item.sku.toUpperCase() && (
                              <>
                                {" "}
                                · file said{" "}
                                <span className="mono">{l.rawSku}</span>
                              </>
                            )}
                        </div>
                      </td>
                      <td>
                        <span
                          className={`s-chip ${TONE_CLASS[MATCH_META[l.match]?.tone] || "s-chip--neutral"}`}
                          title={MATCH_META[l.match]?.hint}
                        >
                          {MATCH_META[l.match]?.label || l.match}
                        </span>
                      </td>
                      <td className="right cell-num">
                        {fmtNum(l.perUnitQty)}
                        {l.scrapPct > 0 && (
                          <span className="muted">
                            {" "}
                            +{fmtNum(l.scrapPct, 0)}%
                          </span>
                        )}
                      </td>
                      <td className="right cell-num">
                        <strong>{fmtNum(l.requiredQty)}</strong>
                      </td>
                      <td className="right cell-num">{fmtNum(l.freeQty)}</td>
                      <td className="right cell-num">
                        {l.shortageQty > 0 ? (
                          <strong className="tone-risk">
                            {fmtNum(l.shortageQty)}
                          </strong>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Work order">
            <div className="field-row">
              <Field label="Priority">
                <Select
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                  options={["LOW", "NORMAL", "HIGH", "URGENT"].map((v) => ({
                    value: v,
                    label: v,
                  }))}
                />
              </Field>
              <Field label="Needed by">
                <TextInput
                  type="date"
                  value={requiredBy}
                  onChange={(e) => setRequiredBy(e.target.value)}
                />
              </Field>
            </div>

            <div
              className={`s-nudge ${s.canCommit ? "s-nudge--info" : "s-nudge--warn"}`}
            >
              {s.canCommit ? (
                <>
                  <CheckCircle2 size={14} style={{ verticalAlign: -2 }} /> Every
                  row resolved. Attaching writes the BOM as a{" "}
                  <strong>draft</strong> and opens the work order. The BOM still
                  needs approval before the work order can move to production —
                  the store cannot check material against an unapproved BOM.
                </>
              ) : (
                <>
                  {s.needsAttention} row(s) still unresolved. A BOM missing
                  components does not announce itself: the material check
                  passes, the work order reaches the floor, and the gap turns up
                  at the bench.
                </>
              )}
            </div>
          </Panel>
        </div>
      )}
    </>
  );
}

function Kpi({ label, value, tone }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div
        className={`kpi-value${tone === "bad" ? " tone-risk" : tone === "good" ? " tone-ok" : tone === "warn" ? " tone-warn" : ""}`}
      >
        {value}
      </div>
    </div>
  );
}
