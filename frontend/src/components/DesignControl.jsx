import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Upload,
  FileText,
  Image as ImageIcon,
  Box,
  ShieldCheck,
  GitBranch,
  TriangleAlert,
  Rocket,
  CheckCircle2,
  Link2,
  Download,
  FileCode2,
} from "lucide-react";
import { api, get, post } from "../api/client.js";
import { openFileAsset } from "../lib/openFileAsset.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import {
  Panel,
  Skeleton,
  EmptyState,
  StatusPill,
  Field,
  TextArea,
  fmtDate,
} from "./primitives.jsx";

/**
 * Design control, on the work order.
 *
 * Engineering uploads a drawing here and never sees the word "package". A
 * DesignPackage is created or found behind it and the upload is filed as a
 * revision — which is what keeps revision history, approval records and
 * supersession working while the screen stays about this one work order.
 *
 * ── Why "used in" is the centre of this panel ─────────────────────────────
 *
 * It is the thing loose per-WO attachments cannot give you. On a floor building
 * the same 63 kVA transformer for four customers, the question before revising
 * a drawing is not "which work order is this attached to" — you already know,
 * you are looking at it — but **which work orders am I about to invalidate**.
 *
 * So the panel shows every work order on this design and which revision each is
 * running, and calls out the live ones sitting on a superseded drawing. That is
 * the list somebody has to walk before pressing approve.
 */

const KIND_ICON = { drawings: FileText, photos: ImageIcon, cadFiles: Box };

export default function DesignControl({ workOrderId, onChanged }) {
  const { can } = useAuth();
  const toast = useToast();
  const fileRef = useRef(null);

  const [design, setDesign] = useState(null);
  const [readiness, setReadiness] = useState(null);
  const [changeReason, setChangeReason] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [busy, setBusy] = useState(false);
  /* Adopting a design that already exists. Without this, a drawing created on
     the Design Packages screen could only be linked from that end — which is
     the screen this panel exists to make unnecessary. */
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState(null);

  const mayUpload = can("design.create", "design.update", "production.create");
  const mayApproveDesign = can("design.approve", "production.approve");
  const mayApproveBom = can("production.approve", "design.approve");

  const load = () =>
    Promise.all([
      get(`/production/work-orders/${workOrderId}/design`),
      get(`/production/work-orders/${workOrderId}/release-readiness`),
    ])
      .then(([d, r]) => { setDesign(d.data); setReadiness(r.data); })
      .catch((err) => toast.error(err.message || "Could not read the design control"));

  useEffect(() => { if (workOrderId) load(); }, [workOrderId]);

  const upload = async (files) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      const form = new FormData();
      for (const f of files) form.append("files", f);
      if (changeReason.trim()) form.append("changeReason", changeReason.trim());

      /* Do NOT manually override Content-Type: the browser/Axios attaches the exact multipart boundary automatically. */
      const { data } = await api.post(`/production/work-orders/${workOrderId}/designs`, form);
      const out = data?.data || {};
      const statusText = out.approved ? " · approved & attached" : " · attached to WO";
      const pkgText = out.orderPackage?.synced && out.orderPackage?.ref
        ? ` · Order Package ${out.orderPackage.ref} auto-updated`
        : out.orderPackage?.synced
          ? " · Order Package auto-updated"
          : "";
      toast.success(`${out.files || files.length} file(s) uploaded to ${out.revision || "revision"}${statusText}${pkgText}`);
      setChangeReason("");
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "The upload did not go through");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const openPicker = async () => {
    setPicking(true);
    try {
      const { data } = await get(`/production/work-orders/${workOrderId}/design/candidates`);
      setCandidates(data || []);
    } catch (err) {
      toast.error(err.message || "Could not list the existing designs");
      setPicking(false);
    }
  };

  const linkExisting = async (pkgId) => {
    setBusy(true);
    try {
      await post(`/production/work-orders/${workOrderId}/design/link`, { package: pkgId });
      toast.success("Design linked to this work order & synced to Order Package");
      setPicking(false);
      setCandidates(null);
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(err.message || "Could not link that design");
    } finally {
      setBusy(false);
    }
  };

  const act = async (url, label) => {
    setBusy(true);
    try {
      await post(url, {});
      toast.success(label);
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(err.message || "That did not go through");
    } finally {
      setBusy(false);
    }
  };

  if (!design) return <Panel title="Design & drawings"><Skeleton height={160} /></Panel>;

  const rev = design.currentRevision;
  const others = (design.usedIn || []).filter((w) => String(w._id) !== String(workOrderId));
  /* A newer drawing was approved while this order was in production: it stays on its own until moved here. */
  const self = (design.usedIn || []).find((w) => String(w._id) === String(workOrderId));
  const moveToNewer = async () => {
    const reason = window.prompt(`Move this work order to drawing ${self.newerRevisionWaiting}? Say why — it is kept in the work order's history.`);
    if (!reason || reason.trim().length < 3) return;
    setBusy(true);
    try {
      await post(`/production/work-orders/${workOrderId}/design/adopt-approved`, { reason: reason.trim() });
      toast.success(`Now on drawing ${self.newerRevisionWaiting}`);
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(err.message || "That did not go through");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      {self?.newerRevisionWaiting && (
        <div className="banner banner--warn" role="note">
          <TriangleAlert size={15} aria-hidden="true" />
          <div>
            <strong>Drawing {self.newerRevisionWaiting} was approved while this order was in production.</strong>
            <p style={{ margin: "3px 0 0" }}>
              It stays on {self.revisionNo || "its drawing"} — the one it is being built to — until someone moves it.
              {can("design.update", "design.approve", "production.approve") && (
                <> <button type="button" className="btn btn--sm" disabled={busy} onClick={moveToNewer}>Move to {self.newerRevisionWaiting}</button></>
              )}
            </p>
          </div>
        </div>
      )}
      <Panel
        title="Design & drawings"
        actions={
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="woa-sync-pill">Auto-attaches &amp; syncs Order Package</span>
            {design.package && <span className="muted mono-xs">{design.package.code}</span>}
          </div>
        }
      >
        {!design.package ? (
          <EmptyState
            title="No drawing attached yet"
            body="Drop or upload PDF, CAD (DWG / DXF / STEP), or image drawings below — they attach straight to this work order and update the Order Package automatically."
          />
        ) : (
          <>
            <div className="design-rev">
              <span className="design-rev__no">{rev?.revisionNo || "—"}</span>
              <StatusPill value={rev?.status || "DRAFT"} />
              {design.package.item && (
                <span className="muted mono-xs">{design.package.item.sku}</span>
              )}
            </div>

            {(design.revisions || []).slice(0, 1).map((r) => (
              <div key={r._id} className="design-files">
                {r.changeReason && (
                  <p className="muted" style={{ fontSize: 12.5, margin: "0 0 8px" }}>
                    {r.changeReason}
                  </p>
                )}
                <FileGrid files={r.files} />
              </div>
            ))}
          </>
        )}

        {mayUpload && (
          <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
            {rev?.status === "APPROVED" && (
              <Field
                label="Revision note (optional)"
                hint={`${rev.revisionNo} is approved. Uploading opens the next revision automatically and syncs the Order Package.`}
              >
                <TextArea
                  rows={2}
                  value={changeReason}
                  onChange={(e) => setChangeReason(e.target.value)}
                  placeholder="e.g. Updated GA dimensions after customer sign-off"
                />
              </Field>
            )}
            <div
              className={`woa-dropzone${dragActive ? " is-drag" : ""}`}
              onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const dropped = Array.from(e.dataTransfer?.files || []);
                if (dropped.length) upload(dropped);
              }}
            >
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                accept=".pdf,.xlsx,.xls,.doc,.docx,.dwg,.dxf,.step,.stp,.igs,.iges,.png,.jpg,.jpeg,.webp,.zip"
                onChange={(e) => upload(Array.from(e.target.files || []))}
              />
              <div className="woa-dropzone__copy">
                <span className="woa-dropzone__icon"><Upload size={18} /></span>
                <div>
                  <strong>Drop drawings here or browse files</strong>
                  <span>PDF, AutoCAD (DWG / DXF), 3D STEP/IGES, Excel, Word, or photos — auto-attaches to WO &amp; Order Package.</span>
                </div>
              </div>
              <div className="woa-dropzone__actions">
                <button type="button" className="btn btn--primary btn--sm" onClick={() => fileRef.current?.click()} disabled={busy}>
                  <Upload size={13} /> {busy ? "Uploading & syncing…" : "Upload drawing"}
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={openPicker} disabled={busy}>
                  <Link2 size={13} /> Link existing
                </button>
              </div>
            </div>
          </div>
        )}
      </Panel>

      {picking && (
        <Panel
          title="Link an existing design"
          actions={<button className="btn btn--ghost btn--sm" onClick={() => { setPicking(false); setCandidates(null); }}>Cancel</button>}
        >
          {!candidates ? (
            <Skeleton height={100} />
          ) : candidates.length === 0 ? (
            <EmptyState
              title="No designs on file yet"
              body="Upload the drawing here instead — the revision history is created for you."
            />
          ) : (
            <ul className="design-candidates">
              {candidates.map((c) => (
                <li key={c._id}>
                  <button className="design-candidate" onClick={() => linkExisting(c._id)} disabled={busy}>
                    <span className="design-candidate__head">
                      <span className="mono-xs">{c.code}</span>
                      {c.forThisProduct && <span className="pill pill--info">this product</span>}
                      <StatusPill value={c.status} />
                    </span>
                    <span className="design-candidate__title">{c.title}</span>
                    <span className="muted" style={{ fontSize: 11.5 }}>
                      {c.item?.sku ? `${c.item.sku} · ` : "no product · "}
                      {c.currentRevision?.revisionNo || "no revision"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}

      {/* ── Where this design is used ───────────────────────────────────── */}
      {design.package && (
        <Panel
          title="Where this design is used"
          actions={<span className="muted">{(design.usedIn || []).length} work order(s)</span>}
        >
          {design.stale?.length > 0 && (
            <div className="banner banner--warn" role="note">
              <TriangleAlert size={15} aria-hidden="true" />
              <div>
                <strong>{design.stale.length} live work order(s) are on an older revision.</strong>
                <p style={{ margin: "3px 0 0" }}>
                  {design.stale.map((w) => `${w.number} (${w.revisionNo})`).join(", ")} — revising
                  this drawing does not change what they were released against, but somebody
                  should decide whether they ought to be.
                </p>
              </div>
            </div>
          )}

          <table className="grid-table">
            <thead>
              <tr>
                <th>Work order</th>
                <th>Customer</th>
                <th>Revision</th>
                <th>Stage</th>
                <th className="center">Approved</th>
              </tr>
            </thead>
            <tbody>
              {(design.usedIn || []).map((w) => (
                <tr key={w._id} className={String(w._id) === String(workOrderId) ? "is-self" : ""}>
                  <td>
                    <Link className="mono" to={`/production/work-orders/${w._id}`}>{w.number}</Link>
                    {String(w._id) === String(workOrderId) && (
                      <span className="pill pill--info" style={{ marginLeft: 6 }}>this one</span>
                    )}
                  </td>
                  <td className="muted">{w.customerName || "—"}</td>
                  <td>
                    <span className="mono-xs">{w.revisionNo || "—"}</span>
                    {!w.onCurrentRevision && w.revisionNo && (
                      <span className="muted" style={{ fontSize: 11.5, marginLeft: 6 }}>superseded</span>
                    )}
                  </td>
                  <td className="muted" style={{ fontSize: 12.5 }}>
                    {(w.stage || "").toLowerCase().replace(/_/g, " ")}
                  </td>
                  <td className="center">
                    {w.approved
                      ? <CheckCircle2 size={14} style={{ color: "var(--color-emer-600)" }} aria-label="approved" />
                      : <span className="muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {others.length === 0 && (
            <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
              Only this work order so far. Another work order for the same product will pick up
              this same design and its revision history automatically.
            </p>
          )}
        </Panel>
      )}

      {/* ── Release ─────────────────────────────────────────────────────── */}
      <Panel title="Release to production">
        {readiness?.canRelease ? (
          <div className="banner banner--ok">
            BOM and design are both approved. This work order can go to the floor.
          </div>
        ) : (
          <div className="banner banner--warn" role="note">
            <TriangleAlert size={15} aria-hidden="true" />
            <div>
              {(readiness?.blockers || []).map((b, i) => (
                <p key={i} style={{ margin: i ? "4px 0 0" : 0 }}>{b}</p>
              ))}
            </div>
          </div>
        )}

        {readiness?.bom?.attached > 0 && (
          <dl className="kv" style={{ margin: "10px 0 0" }}>
            <dt>BOM</dt>
            <dd>
              {readiness.bom.bomNumber || "attached"}{readiness.bom.version != null ? ` v${readiness.bom.version}` : ""} · {readiness.bom.attached} components ·{" "}
              {readiness.bom.approved
                ? <span className="pill pill--ok">Approved{readiness.bom.approvedVia === "BOM_APPROVAL" ? " (BOM approval)" : " (for this work order)"}{readiness.bom.approvedAt ? ` · ${new Date(readiness.bom.approvedAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}` : ""}</span>
                : <span className="pill pill--warn">{(readiness.bom.bomStatus || "not approved").toLowerCase().replace(/_/g, " ")}</span>}
              {readiness.bom.revisionPending && <span className="muted" style={{ marginLeft: 6 }}>· a revision is out for approval</span>}
            </dd>
            {readiness?.design?.required && (
              <>
                <dt>Design</dt>
                <dd>
                  {readiness.design.revisionNo || "—"} · {readiness.design.files} file{readiness.design.files === 1 ? "" : "s"} ·{" "}
                  {readiness.design.approved ? <span className="pill pill--ok">Approved</span> : <span className="pill pill--warn">{(readiness.design.revisionStatus || "not approved").toLowerCase().replace(/_/g, " ")}</span>}
                </dd>
              </>
            )}
          </dl>
        )}

        <div className="design-actions">
          {mayApproveBom && !readiness?.bom?.approved && readiness?.bom?.attached > 0 && (
            <button
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => act(`/production/work-orders/${workOrderId}/bom/approve`, "BOM approved")}
            >
              <ShieldCheck size={14} /> Approve BOM ({readiness.bom.attached} components)
            </button>
          )}

          {mayApproveDesign && readiness?.design?.files > 0 && !readiness?.design?.approved && (
            <button
              className="btn btn--ghost"
              disabled={busy}
              onClick={() => act(`/production/work-orders/${workOrderId}/design/approve`, "Design approved")}
            >
              <ShieldCheck size={14} /> Approve design {readiness.design.revisionNo}
            </button>
          )}

          <button
            className="btn btn--primary"
            disabled={busy || !readiness?.canRelease}
            onClick={() => act(`/production/work-orders/${workOrderId}/release`, "Released to production")}
          >
            <Rocket size={14} /> Release to production
          </button>
        </div>

        {design.package && (
          <Link
            className="btn btn--ghost btn--sm"
            style={{ marginTop: 10 }}
            to={`/design/packages/${design.package._id}`}
          >
            <GitBranch size={13} /> Revision history
          </Link>
        )}
      </Panel>
    </div>
  );
}

/* -------------------------------------------------------------------------- */

const KIND_META = {
  DRAWING: { icon: FileText, label: "Drawing" },
  CAD: { icon: FileCode2, label: "CAD" },
  PHOTO: { icon: ImageIcon, label: "Photo" },
};

const readableSize = (bytes) => {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

/**
 * The files on a revision.
 *
 * Images get a thumbnail because that is the fastest way to confirm a drawing
 * is the right one. Everything else gets an icon by kind — a CAD file cannot be
 * previewed in a browser and pretending otherwise produces a grey rectangle
 * that reads as a loading failure.
 *
 * Every tile opens the file. Nothing here deletes: an approved revision is
 * frozen, and a draft one is changed by uploading a replacement rather than by
 * removing evidence of what was there.
 */
function FileGrid({ files = [] }) {
  const toast = useToast();
  const [openingId, setOpeningId] = useState(null);

  if (!files.length) {
    return (
      <p className="muted" style={{ fontSize: 13, margin: 0 }}>
        No files on this revision yet.
      </p>
    );
  }

  const handleOpen = async (f, { download = false } = {}) => {
    const key = `${f.fileId || f._id}:${download ? "dl" : "view"}`;
    setOpeningId(key);
    try {
      await openFileAsset(f, { download });
    } catch (err) {
      toast.error(err?.message || "Could not open this file.");
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <ul className="file-grid">
      {files.map((f) => {
        const meta = KIND_META[f.kind] || KIND_META.DRAWING;
        const Icon = meta.icon;
        const hasTarget = Boolean(f.fileId || f._id || f.url);
        const busy = openingId === `${f.fileId || f._id}:view` || openingId === `${f.fileId || f._id}:dl`;
        return (
          <li key={f._id} style={{ display: "grid", gap: 4 }}>
            <button
              type="button"
              className="file-tile"
              style={{ textAlign: "left", cursor: hasTarget ? "pointer" : "default", width: "100%" }}
              disabled={!hasTarget || busy}
              onClick={() => hasTarget && handleOpen(f, { download: false })}
              title={f.isPdf ? `Open ${f.name}` : `Open or download ${f.name}`}
            >
              <span className="file-tile__preview">
                {f.previewable && f.url ? (
                  <img src={f.url} alt="" loading="lazy" />
                ) : (
                  <Icon size={20} aria-hidden="true" />
                )}
              </span>
              <span className="file-tile__name" title={f.name}>{f.name}</span>
              <span className="file-tile__meta">
                {meta.label}
                {f.size ? ` · ${readableSize(f.size)}` : ""}
                {!hasTarget && " · unavailable"}
                {busy && " · loading…"}
              </span>
              {f.uploadedBy && (
                <span className="file-tile__by">{f.uploadedBy}</span>
              )}
            </button>
            {hasTarget && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={busy}
                onClick={() => handleOpen(f, { download: true })}
                style={{ justifyContent: "center", fontSize: 11.5 }}
              >
                <Download size={12} /> Download
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
