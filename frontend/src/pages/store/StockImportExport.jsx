import { useEffect, useRef, useState } from "react";
import ItemCell from "../../components/ItemCell.jsx";
import {
  Download,
  Upload,
  FileSpreadsheet,
  TriangleAlert,
  CheckCircle2,
  XCircle,
  Lock,
  Info,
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

/* The person's answers to what the sheet could not say for itself: which master
   unit a sheet unit means, which group numbers new items, which warehouse a
   store name is, and which "close to an existing item" rows are new items. */
const NO_CHOICES = { units: {}, groups: {}, warehouses: {}, asNew: [] };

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
  const [sheet, setSheet] = useState("");
  const [choices, setChoices] = useState(NO_CHOICES);
  const [show, setShow] = useState("all");

  const { data: warehouses } = useResourceSafe("/masters/warehouses");
  const { data: uomList } = useResourceSafe("/masters/uoms");
  const { data: groupList } = useResourceSafe("/masters/material-groups");

  const access = useStoreAccess();
  const mayImport = access.mayImportItems;
  const mayPostOpening = access.mayPostOpeningStock;
  const cfg = MODES[mode];

  const reset = () => {
    setPreview(null);
    setResult(null);
    setForce(false);
    setSheet("");
    setChoices(NO_CHOICES);
    setShow("all");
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

  const send = async (url, extra = {}, { sheet: s = sheet, choices: c = choices } = {}) => {
    const form = new FormData();
    form.append("file", file);
    if (warehouse) form.append("warehouse", warehouse);
    /* The same sheet and choices the preview showed go with the commit. */
    if (s) form.append("sheet", s);
    form.append("mapping", JSON.stringify(c));
    for (const [k, v] of Object.entries(extra)) form.append(k, String(v));

    const res = await api.post(url, form, {
      headers: { "Content-Type": "multipart/form-data" },
    });
    return res.data?.data;
  };

  const runPreview = async (next = {}) => {
    if (!file) return;
    const s = next.sheet ?? sheet;
    const c = next.choices ?? choices;
    setBusy(true);
    setResult(null);
    try {
      const data = await send(cfg.previewUrl, {}, { sheet: s, choices: c });
      setPreview(data);
      setSheet(data?.sheet || "");
    } catch (err) {
      setPreview(null);
      toast.error(err.response?.data?.error?.message || err.message || "Could not read that sheet");
    } finally {
      setBusy(false);
    }
  };

  /* Each answer re-reads the sheet, so the preview always shows what will happen. */
  const choose = (kind, value, id) => {
    const c = { ...choices, [kind]: { ...choices[kind], [value]: id || undefined } };
    setChoices(c);
    runPreview({ choices: c });
  };
  const createAsNew = (rows) => {
    const c = { ...choices, asNew: [...new Set([...choices.asNew, ...rows])] };
    setChoices(c);
    runPreview({ choices: c });
  };
  const pickSheet = (name) => {
    setChoices(NO_CHOICES);
    runPreview({ sheet: name, choices: NO_CHOICES });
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
  const ready = preview?.rows?.filter((r) => ["CREATE", "UPDATE", "POST"].includes(r.action)) || [];
  const flagged = preview?.rows?.filter((r) => r.warnings?.length) || [];
  const tradingRows = preview?.rows?.filter((r) => r.hasHistory) || [];
  const shown = (preview?.rows || []).filter((r) =>
    show === "ready" ? ["CREATE", "UPDATE", "POST"].includes(r.action)
      : show === "held" ? r.action === "SKIP"
        : show === "check" ? r.warnings?.length
          : true);
  /* Rows held only because they resemble an item already on the master, by reason. */
  /* Rows held only because a similar row exists — on this master, or by name on the other one. */
  const similarRows = (code) => (preview?.rows || []).filter((r) => r.action === "SKIP" && r.reason === code && r.problems.length === 1 && (code !== "OTHER_MASTER" || r.via === "name")).map((r) => r.row);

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
                      {preview.summary.create} to create, {preview.summary.update} to update
                      {preview.summary.keep > 0 && <>, {preview.summary.keep} already on the master</>},{" "}
                      {preview.summary.skip} held
                    </>
                  ) : (
                    <>
                      {preview.summary.post} to post
                      {preview.summary.totalValue > 0 && (
                        <> worth {fmtMoney(preview.summary.totalValue)}</>
                      )}
                      , {preview.summary.skip} held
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
            <ImportSource preview={preview} busy={busy} onSheet={pickSheet} />

            <ImportMapping
              mode={mode}
              preview={preview}
              busy={busy}
              uoms={uomList || []}
              groups={groupList || []}
              warehouses={warehouses || []}
              onChoose={choose}
            />

            {preview.reasons?.length > 0 && (
              <div className="import-reasons" role="note">
                <strong>Why rows are held</strong>
                <ul>
                  {preview.reasons.map((x) => (
                    <li key={x.code}>
                      <span className="import-reasons__count">{x.count}</span> {x.label}
                      {mode === "items" && ["CLOSE", "AMBIGUOUS", "OTHER_MASTER"].includes(x.code) && similarRows(x.code).length > 0 && (
                        <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => createAsNew(similarRows(x.code))}>
                          They are different items — create {similarRows(x.code).length === 1 ? "it" : "them"}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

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

            <div className="import-filter" role="tablist" aria-label="Rows to show">
              {[
                ["all", "All", preview.rows.length],
                ["ready", "Ready", ready.length],
                ["held", "Held", blocked.length],
                ["check", "To check", flagged.length],
              ].map(([key, label, n]) => (
                <button
                  key={key}
                  role="tab"
                  aria-selected={show === key}
                  className={`chip${show === key ? " is-on" : ""}`}
                  onClick={() => setShow(key)}
                >
                  {label} <span className="muted">{n}</span>
                </button>
              ))}
            </div>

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
                      <>
                        <th>Unit</th>
                        <th>Type</th>
                        <th className="right">Current cost (₹)</th>
                        <th className="right">File cost (₹)</th>
                      </>
                    )}
                    <th>What happens</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.row} className={r.action === "SKIP" ? "is-muted" : ""}>
                      <td className="right cell-num">{r.row}</td>
                      <td>
                        <ItemCell
                          name={r.name}
                          sku={r.sku || (r.codeFrom ? `${r.codeFrom.prefix}-${r.codeFrom.code}-…` : "")}
                        />
                      </td>
                      <td>
                        <span className="muted" style={{ fontSize: 12 }}>
                          {r.match.toLowerCase().replace(/_/g, " ")}
                        </span>
                      </td>
                      {mode === "opening" ? (
                        <>
                          <td className="mono-xs">{r.warehouse?.code || "—"}</td>
                          <td className="right cell-num">
                            {r.quantity ?? "—"} <span className="muted">{r.uom}</span>
                          </td>
                          <td className="right cell-num">{r.rate || 0}</td>
                        </>
                      ) : (
                        <>
                          <td className="mono-xs">{r.uom?.code || r.sheetUom || "—"}</td>
                          <td>{r.type}</td>
                          <td className="right cell-num">{r.currentStandardCost == null ? "—" : Number(r.currentStandardCost).toLocaleString("en-IN", { maximumFractionDigits: 4 })}</td>
                          <td className="right cell-num" style={{ fontWeight: r.changes?.includes("standardCost") ? 700 : 400, color: r.changes?.includes("standardCost") ? "var(--primary)" : undefined }}>{(r.proposedStandardCost ?? r.fields?.standardCost) == null ? "—" : Number(r.proposedStandardCost ?? r.fields?.standardCost).toLocaleString("en-IN", { maximumFractionDigits: 4 })}</td>
                        </>
                      )}
                      <td>
                        {r.action === "SKIP" ? (
                          <span className={r.reason === "ZERO" ? "import-note" : "import-problem"}>
                            {r.reason === "ZERO" ? <Info size={12} aria-hidden="true" /> : <XCircle size={12} aria-hidden="true" />}
                            {r.problems[0]}
                          </span>
                        ) : (
                          <span className="import-ok">
                            <CheckCircle2 size={12} aria-hidden="true" />
                            {r.action === "CREATE"
                              ? r.codeFrom
                                ? `Create — next code in ${r.codeFrom.prefix}-${r.codeFrom.code}`
                                : "Create"
                              : r.action === "UPDATE"
                                ? `Update ${r.changes?.join(", ")}`
                                : r.action === "KEEP"
                                  ? "Already on the master — nothing to change"
                                  : "Post opening balance"}
                          </span>
                        )}
                        {r.warnings?.map((w) => (
                          <span key={w} className="import-warn">
                            <TriangleAlert size={12} aria-hidden="true" /> {w}
                          </span>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {blocked.length > 0 && (
              <p className="muted" style={{ marginTop: 10, fontSize: 12.5 }}>
                Held rows are left alone. Answer the choices above, or fix them in the sheet and
                preview again — nothing is written until you press the button below.
              </p>
            )}
          </Panel>
        )}

        {result && (
          <Panel title="Done">
            {mode === "items" ? (
              <EmptyState
                title={`${result.created.length} created, ${result.updated.length} updated${result.kept ? `, ${result.kept} already on the master` : ""}`}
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

/** Which sheet was read, where its table starts, and the other sheets to choose from. */
function ImportSource({ preview, busy, onSheet }) {
  const sheets = preview.sheets || [];
  return (
    <div className="import-source">
      <Field
        label="Sheet"
        hint={`Table found on row ${preview.headerRow} of "${preview.sheet}" — ${preview.rows.length} row${preview.rows.length === 1 ? "" : "s"} under it.`}
      >
        <select className="select" value={preview.sheet} disabled={busy} onChange={(e) => onSheet(e.target.value)}>
          {sheets.map((s) => (
            <option key={s.name} value={s.name} disabled={!s.suitable}>
              {s.name}
              {s.suitable ? ` — ${s.rows} rows` : " — no item table"}
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
}

const VIA = {
  EXACT: ["same", "import-tag--ok"],
  ALIAS: ["same unit", "import-tag--ok"],
  MAPPED: ["your choice", "import-tag--ok"],
  SUGGESTED: ["suggested — check", "import-tag--warn"],
  DEFAULT: ["default", "import-tag--ok"],
};

/**
 * What the sheet could not say for itself: the master unit behind each of its
 * units, the material group that numbers new items, the warehouse behind each
 * store name. Suggestions are shown as suggestions; a choice re-reads the sheet.
 */
function ImportMapping({ mode, preview, busy, uoms, groups, warehouses, onChoose }) {
  const m = preview.mapping || {};
  const sections = [];
  if (m.units?.length) {
    sections.push({
      key: "units",
      title: "Units in the sheet",
      hint: "Each unit the sheet uses, and the unit on the master it means. A unit written with a \"?\" is never read on its own.",
      rows: m.units.map((u) => ({ value: u.value, label: u.value, rows: u.rows, id: u.uom?._id || "", via: u.via, uncertain: u.uncertain })),
      options: uoms.map((u) => ({ value: u._id, label: `${u.code} — ${u.name}` })),
      empty: "Choose the unit…",
    });
  }
  if (mode === "items" && m.groups?.length) {
    sections.push({
      key: "groups",
      title: "Codes for new items",
      hint: m.groupColumn
        ? `New items have no code in the sheet. Each takes the next code in a material group's series, chosen by its "${m.groupColumn}".`
        : "New items have no code in the sheet. Each takes the next code in the material group's series.",
      rows: m.groups.map((g) => ({ value: g.value, label: g.label, rows: g.rows, id: g.group?._id || "", via: g.via })),
      options: groups.map((g) => ({ value: g._id, label: `${g.codePrefix || "RM"}-${g.code} — ${g.name}` })),
      empty: "Choose the material group…",
    });
  }
  if (mode === "opening" && m.warehouses?.length) {
    sections.push({
      key: "warehouses",
      title: "Stores in the sheet",
      hint: "The warehouse each store name in the sheet means.",
      rows: m.warehouses.map((w) => ({ value: w.value, label: w.value, rows: w.rows, id: w.warehouse?._id || "", via: w.via })),
      options: warehouses.map((w) => ({ value: w._id, label: `${w.code} — ${w.name}` })),
      empty: "Choose the warehouse…",
    });
  }
  if (!sections.length) return null;

  return (
    <div className="import-map">
      {sections.map((sec) => (
        <div key={sec.key} className="import-map__section">
          <div className="import-map__head">
            <strong>{sec.title}</strong>
            <span className="muted">{sec.hint}</span>
          </div>
          <ul className="import-map__list">
            {sec.rows.map((r) => {
              const [tag, tone] = r.id ? VIA[r.via] || VIA.MAPPED : r.uncertain ? ["uncertain — choose", "import-tag--bad"] : ["needs a choice", "import-tag--bad"];
              return (
                <li key={r.value} className="import-map__row">
                  <span className="import-map__value">
                    <b>{r.label}</b> <span className="muted">{r.rows} row{r.rows === 1 ? "" : "s"}</span>
                  </span>
                  <select
                    className="select"
                    aria-label={`${sec.title}: ${r.label}`}
                    value={r.id}
                    disabled={busy}
                    onChange={(e) => onChoose(sec.key, r.value, e.target.value)}
                  >
                    <option value="">{sec.empty}</option>
                    {sec.options.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                  <span className={`import-tag ${tone}`}>{tag}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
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
