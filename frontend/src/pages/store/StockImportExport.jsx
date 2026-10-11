import { useEffect, useRef, useState } from "react";
import {
  Download,
  Upload,
  FileSpreadsheet,
  TriangleAlert,
  CheckCircle2,
  XCircle,
  Lock,
} from "lucide-react";
import { api, get } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useStoreAccess } from "./storeAccess.js";
import {
  PageHeader,
  Panel,
  Field,
  Select,
  EmptyState,
  fmtMoney,
} from "../../components/primitives.jsx";

/**
 * Stock on hand, out to a spreadsheet and back.
 *
 * Three operations that look alike and are not:
 *
 *   Export        what is on hand now, and also the import template
 *   Item import   create or update raw materials from a supplier's list
 *   Opening stock set the starting balance, once, when the plant goes live
 *
 * The export doubles as the template on purpose. A storekeeper who wants to
 * correct twenty balances exports, edits one column and sends it back. A
 * separate "download blank template" button produces a file whose relationship
 * to the real data nobody is quite sure of, and the first thing anyone does
 * with it is export the real data to compare.
 *
 * ── Why opening stock is a different colour ───────────────────────────────
 *
 * It is not a correction and not a receipt. It asserts what was in the racks on
 * day one, every valuation the system ever computes sits on top of it, and
 * posting it twice doubles the stock. The server refuses any item that already
 * has ledger movement behind it, per item rather than per file, and this screen
 * shows that refusal per row rather than as one unhelpful failure.
 *
 * Nothing posts without a preview. The preview writes nothing; the commit
 * re-sends the same file. That means the file the operator approved is the file
 * that gets posted, with no server-side basket sitting around waiting to go
 * stale.
 */

const MODES = {
  items: {
    label: "Item master",
    blurb:
      "Creates raw materials that are not on the master yet and updates the ones that are. Safe to run more than once — a column your sheet leaves out is left alone rather than blanked.",
    previewUrl: "/store/stock/import/items/preview",
    commitUrl: "/store/stock/import/items",
    tone: "info",
  },
  opening: {
    label: "Opening stock",
    blurb:
      "Sets the starting balance for items that have never moved. This is a one-time initialisation: once an item has ledger history in a warehouse, its opening balance is fixed and a correction has to be posted as an adjustment instead.",
    previewUrl: "/store/stock/import/opening/preview",
    commitUrl: "/store/stock/import/opening",
    tone: "warn",
  },
};

function StockImportExportScreen() {
  const { can } = useAuth();
  const toast = useToast();
  const fileRef = useRef(null);

  const [mode, setMode] = useState("items");
  const [file, setFile] = useState(null);
  const [warehouse, setWarehouse] = useState("");
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  /* Only ever set by a deliberate click, never remembered between files. */
  const [force, setForce] = useState(false);

  const { data: warehouses } = useResourceSafe("/masters/warehouses");

  const access = useStoreAccess();
  const mayImport = access.mayImportItems;
  const mayPostOpening = access.mayPostOpeningStock;
  const cfg = MODES[mode];

  const reset = () => {
    setPreview(null);
    setResult(null);
    setForce(false);
  };

  const pick = (f) => {
    setFile(f);
    reset();
  };

  const exportStock = async () => {
    setBusy(true);
    try {
      const res = await api.get("/store/stock/export", {
        params: { warehouse: warehouse || undefined, includeZero: mode === "opening" },
        responseType: "blob",
      });
      /* The filename comes from Content-Disposition so the browser and the
         server agree; without the CORS exposedHeaders fix this falls back to
         the URL, which is how downloads end up named after an object id. */
      const disposition = res.headers["content-disposition"] || "";
      const named = /filename="?([^"]+)"?/.exec(disposition)?.[1];
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = named || "stock-on-hand.xlsx";
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err.message || "Could not export the stock sheet");
    } finally {
      setBusy(false);
    }
  };

  const send = async (url, extra = {}) => {
    const form = new FormData();
    form.append("file", file);
    if (warehouse) form.append("warehouse", warehouse);
    for (const [k, v] of Object.entries(extra)) form.append(k, String(v));

    const res = await api.post(url, form, {
      headers: { "Content-Type": "multipart/form-data" },
    });
    return res.data?.data;
  };

  const runPreview = async () => {
    if (!file) return;
    setBusy(true);
    setResult(null);
    try {
      setPreview(await send(cfg.previewUrl));
    } catch (err) {
      setPreview(null);
      toast.error(err.response?.data?.error?.message || err.message || "Could not read that sheet");
    } finally {
      setBusy(false);
    }
  };

  const commit = async () => {
    setBusy(true);
    try {
      const data = await send(cfg.commitUrl, mode === "opening" && force ? { force: true } : {});
      setResult(data);
      setPreview(null);
      toast.success(
        mode === "items"
          ? `${data.created.length} created, ${data.updated.length} updated`
          : `Opening stock posted for ${data.posted.length} item${data.posted.length === 1 ? "" : "s"}`,
      );
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "The import did not go through");
    } finally {
      setBusy(false);
    }
  };

  const blocked = preview?.rows?.filter((r) => r.action === "SKIP") || [];
  const ready = preview?.rows?.filter((r) => r.action !== "SKIP") || [];
  const tradingRows = preview?.rows?.filter((r) => r.hasHistory) || [];

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="Import and export stock"
        subtitle="Move the item master and opening balances through Excel."
        actions={
          <button className="btn btn--ghost" onClick={exportStock} disabled={busy}>
            <Download size={14} /> Export stock on hand
          </button>
        }
      />

      <div className="stack">
        <Panel title="What to import">
          <div className="import-modes">
            {Object.entries(MODES).map(([key, m]) => (
              <button
                key={key}
                className={`import-mode${mode === key ? " is-on" : ""}${key === "opening" ? " is-guarded" : ""}`}
                onClick={() => {
                  setMode(key);
                  reset();
                }}
                aria-pressed={mode === key}
              >
                <span className="import-mode__head">
                  {key === "opening" && <Lock size={13} aria-hidden="true" />}
                  {m.label}
                </span>
                <span className="import-mode__blurb">{m.blurb}</span>
              </button>
            ))}
          </div>

          {mode === "opening" && !mayPostOpening && (
            <div className="banner banner--info" role="note">
              You can prepare and preview an opening-stock file, but posting it needs{" "}
              <code className="mono-xs">inventory.post</code> — the same permission as any
              other action that writes to the ledger.
            </div>
          )}
        </Panel>

        <Panel title="The file">
          <div className="import-drop">
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xlsm,.xls,.csv"
              hidden
              onChange={(e) => pick(e.target.files?.[0] || null)}
            />
            <FileSpreadsheet size={22} aria-hidden="true" />
            <div className="import-drop__body">
              {file ? (
                <>
                  <strong>{file.name}</strong>
                  <span className="muted">{(file.size / 1024).toFixed(0)} KB</span>
                </>
              ) : (
                <>
                  <strong>No file chosen</strong>
                  <span className="muted">
                    Column names are matched loosely — "Part No", "Item Code" and "Material
                    Code" all read as the item code.
                  </span>
                </>
              )}
            </div>
            <button className="btn btn--ghost" onClick={() => fileRef.current?.click()}>
              <Upload size={14} /> {file ? "Choose another" : "Choose a file"}
            </button>
          </div>

          <div className="import-options">
            <Field
              label="Warehouse"
              hint={
                mode === "opening"
                  ? "Used for any row whose sheet does not name one."
                  : "Only affects the export."
              }
            >
              <Select
                value={warehouse}
                onChange={(e) => setWarehouse(e.target.value)}
                placeholder="All warehouses"
                options={(warehouses || []).map((w) => ({
                  value: w._id,
                  label: `${w.code} — ${w.name}`,
                }))}
              />
            </Field>

            <button
              className="btn btn--primary"
              onClick={runPreview}
              disabled={!file || busy || !mayImport}
            >
              {busy ? "Reading…" : "Preview"}
            </button>
          </div>
        </Panel>

        {preview && (
          <Panel
            title={`Preview — ${preview.summary.total} row${preview.summary.total === 1 ? "" : "s"}`}
            footer={
              <div className="import-commit">
                <div className="muted">
                  {mode === "items" ? (
                    <>
                      {preview.summary.create} to create, {preview.summary.update} to update,{" "}
                      {preview.summary.skip} blocked
                    </>
                  ) : (
                    <>
                      {preview.summary.post} to post
                      {preview.summary.totalValue > 0 && (
                        <> worth {fmtMoney(preview.summary.totalValue)}</>
                      )}
                      , {preview.summary.skip} blocked
                    </>
                  )}
                </div>
                <button
                  className="btn btn--primary"
                  onClick={commit}
                  disabled={
                    busy ||
                    !ready.length ||
                    (mode === "opening" && !mayPostOpening) ||
                    (mode === "opening" && tradingRows.length > 0 && !force)
                  }
                >
                  {busy
                    ? "Working…"
                    : mode === "items"
                      ? `Import ${ready.length} row${ready.length === 1 ? "" : "s"}`
                      : `Post ${ready.length} opening balance${ready.length === 1 ? "" : "s"}`}
                </button>
              </div>
            }
          >
            {mode === "opening" && tradingRows.length > 0 && (
              <div className="banner banner--warn" role="alert">
                <TriangleAlert size={15} aria-hidden="true" />
                <div>
                  <strong>
                    {tradingRows.length} of these items have already moved in that warehouse.
                  </strong>
                  <p>
                    An opening balance posted behind a history is not an opening balance — it is
                    an undocumented adjustment, and every valuation since becomes wrong. Post a
                    stock adjustment for those instead.
                  </p>
                  <label className="import-force">
                    <input
                      type="checkbox"
                      checked={force}
                      onChange={(e) => setForce(e.target.checked)}
                    />
                    <span>
                      Post them anyway. Only for a wrong file being corrected within minutes —
                      the override is recorded in the audit trail with your name on it.
                    </span>
                  </label>
                </div>
              </div>
            )}

            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th className="right">Row</th>
                    <th>Item</th>
                    <th>Matched</th>
                    {mode === "opening" ? (
                      <>
                        <th>Warehouse</th>
                        <th className="right">Quantity</th>
                        <th className="right">Rate</th>
                      </>
                    ) : (
                      <th>Type</th>
                    )}
                    <th>What happens</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.row} className={r.action === "SKIP" ? "is-muted" : ""}>
                      <td className="right cell-num">{r.row}</td>
                      <td>
                        <div className="mono-xs">{r.sku || "—"}</div>
                        <div className="muted" style={{ fontSize: 12 }}>{r.name}</div>
                      </td>
                      <td>
                        <span className="muted" style={{ fontSize: 12 }}>
                          {r.match.toLowerCase().replace(/_/g, " ")}
                        </span>
                      </td>
                      {mode === "opening" ? (
                        <>
                          <td className="mono-xs">{r.warehouse?.code || "—"}</td>
                          <td className="right cell-num">{r.quantity ?? "—"}</td>
                          <td className="right cell-num">{r.rate || 0}</td>
                        </>
                      ) : (
                        <td>{r.type}</td>
                      )}
                      <td>
                        {r.action === "SKIP" ? (
                          <span className="import-problem">
                            <XCircle size={12} aria-hidden="true" />
                            {r.problems[0]}
                          </span>
                        ) : (
                          <span className="import-ok">
                            <CheckCircle2 size={12} aria-hidden="true" />
                            {r.action === "CREATE"
                              ? "Create"
                              : r.action === "UPDATE"
                                ? "Update"
                                : "Post opening balance"}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {blocked.length > 0 && (
              <p className="muted" style={{ marginTop: 10, fontSize: 12.5 }}>
                Blocked rows are left alone. Fix them in the sheet and preview again — nothing
                is posted until you press the button below.
              </p>
            )}
          </Panel>
        )}

        {result && (
          <Panel title="Done">
            {mode === "items" ? (
              <EmptyState
                title={`${result.created.length} created, ${result.updated.length} updated`}
                body={
                  result.skipped
                    ? `${result.skipped} row${result.skipped === 1 ? " was" : "s were"} left alone. Fix them in the sheet and import again.`
                    : "Every row in the sheet went through."
                }
              />
            ) : (
              <EmptyState
                title={`Opening stock posted — ${result.reference}`}
                body={
                  `${result.posted.length} balance${result.posted.length === 1 ? "" : "s"} written to the ledger.` +
                  (result.forcedCount
                    ? ` ${result.forcedCount} posted over existing history by override.`
                    : "")
                }
              />
            )}
          </Panel>
        )}
      </div>
    </>
  );
}

/**
 * Warehouses, whose absence must not take the screen down.
 *
 * The first version fired the fetch during render, guarded by a `tried` flag
 * it also set during render. Two things wrong with that: React may render a
 * component more than once before committing, so the request could go twice;
 * and setting state mid-render is the pattern that produces "Rendered more
 * hooks than during the previous render" once anything conditional joins it.
 *
 * A fetch is a side effect and belongs in useEffect. The `cancelled` flag
 * stops a late response setting state on an unmounted component — which is
 * the StrictMode double-mount problem this codebase has already been bitten
 * by once, in api/hooks.js.
 */
function useResourceSafe(url) {
  const [data, setData] = useState(null);

  useEffect(() => {
    let cancelled = false;
    get(url, { limit: 100 })
      .then((r) => { if (!cancelled) setData(r.data || []); })
      .catch(() => { if (!cancelled) setData([]); });
    return () => { cancelled = true; };
  }, [url]);

  return { data };
}

/* Item master and opening balances through Excel: admins and management only.
   The server refuses everyone else; this says so before anyone fills in a file. */
export default function StockImportExport(props) {
  const { user } = useAuth();
  const roles = (user?.roles || []).map((r) => (typeof r === "string" ? r : r.code)).concat(user?.roleCodes || []);
  if (!roles.some((r) => ["ADMIN", "MANAGEMENT"].includes(r))) {
    return (
      <div className="card" style={{ padding: 32, margin: 16, textAlign: "center" }}>
        <h2 style={{ marginTop: 0 }}>Import and export stock</h2>
        <p className="muted">Moving the item master and opening balances through Excel is limited to admins and management. Ask one of them to run it.</p>
      </div>
    );
  }
  return <StockImportExportScreen {...props} />;
}
