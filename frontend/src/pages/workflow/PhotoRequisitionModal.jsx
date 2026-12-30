import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  Upload,
  Sparkles,
  Loader2,
  CheckCircle2,
  PlusCircle,
  AlertTriangle,
  ZoomIn,
  ZoomOut,
  RotateCw,
  Mail,
  UserCheck,
  RefreshCw,
  PackagePlus,
} from "lucide-react";
import { get, upload as uploadMultipart } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useToast } from "../../context/ToastContext.jsx";
import ItemPicker from "../../components/ItemPicker.jsx";
import {
  Modal,
  Field,
  Select,
  TextInput,
  TextArea,
  fmtNum,
} from "../../components/primitives.jsx";
import "../../styles/photoRequisition.css";

const PR_LINES = [
  { code: "TRANSFORMER", name: "Transformer", parent: "TRANSFORMER" },
  { code: "CSS", name: "CSS (Compact Sub-Station)", parent: "TRANSFORMER" },
  { code: "HT_PANEL", name: "HT Panel", parent: "TRANSFORMER" },
  { code: "LT_PANEL", name: "LT Panel", parent: "TRANSFORMER" },
  { code: "BUS_DUCT", name: "Bus Duct", parent: "TRANSFORMER" },
  { code: "MEDICAL", name: "Medical Equipment", parent: "MEDICAL" },
  { code: "POWDER_COATING", name: "Powder Coating", parent: null },
];

const METHOD_LABELS = {
  EXACT_SKU: "Exact SKU",
  CATALOGUE_NO: "Cat. No.",
  PLANT_ALIAS: "Plant alias",
  EXACT_NAME: "Exact name",
  TOKEN_MATCH: "Spec match",
  AI_SEMANTIC: "Groq AI match",
  MANUAL: "Picked",
  UNMATCHED: "New item",
};

const MAX_CANVAS_DIM = 2048;
const COMPRESS_ABOVE_BYTES = 1_600_000;

/** Extracts a finite numeric free stock figure from a number or { free, quantity, reserved } object. */
function safeFreeStock(val) {
  if (val == null || val === "") return null;
  if (typeof val === "object") {
    const f = Number(val.free);
    if (Number.isFinite(f)) return f;
    const q = Number(val.quantity);
    const r = Number(val.reserved || 0);
    return Number.isFinite(q) && Number.isFinite(r) ? q - r : null;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Downscales large phone camera photos cleanly on an offscreen canvas so Groq Vision
 * receives crisp legible text well under its 5 MB base64 ceiling while keeping small
 * crisp images untouched.
 */
async function preparePhotoFile(file) {
  if (!file) throw new Error("Choose a photo first.");
  if (!/^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.type || "")) {
    if (!/\.(jpe?g|png|webp|gif)$/i.test(file.name || "")) {
      throw new Error("Please select a JPG, PNG, or WebP photo.");
    }
  }
  if (file.size <= COMPRESS_ABOVE_BYTES && /^image\/(jpeg|png|webp)$/i.test(file.type || "")) {
    return file;
  }
  try {
    const imgUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Could not decode the selected image."));
        el.src = imgUrl;
      });
      const scale = Math.min(1, MAX_CANVAS_DIM / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round((img.width || 1) * scale));
      const h = Math.max(1, Math.round((img.height || 1) * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
      if (!blob || !blob.size) return file;
      const baseName = (file.name || "pr-photo").replace(/\.[^.]+$/, "");
      return new File([blob], `${baseName}.jpg`, { type: "image/jpeg" });
    } finally {
      URL.revokeObjectURL(imgUrl);
    }
  } catch {
    return file;
  }
}

export default function PhotoRequisitionModal({ open, onClose, onCreated }) {
  const toast = useToast();
  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);

  const [dragOver, setDragOver] = useState(false);
  const [photoFile, setPhotoFile] = useState(null);
  const [photoUrl, setPhotoUrl] = useState("");
  const [zoom, setZoom] = useState(1);
  const [rotate, setRotate] = useState(0);

  const [stage, setStage] = useState("upload"); // upload | scanning | review
  const [scanError, setScanError] = useState("");
  const [preview, setPreview] = useState(null);
  const [saving, setSaving] = useState(false);

  // Editable header + lines + purchaser dispatch state
  const [header, setHeader] = useState({
    requiredBy: "",
    priority: "NORMAL",
    warehouse: "",
    department: "",
    division: "",
    procurementDivision: "",
    remarks: "",
  });
  const [lines, setLines] = useState([]);
  const [submitToPurchase, setSubmitToPurchase] = useState(true);
  const [assignTo, setAssignTo] = useState("");
  const [buyerNote, setBuyerNote] = useState("");
  const [sendEmail, setSendEmail] = useState(true);
  const [showEmailOpts, setShowEmailOpts] = useState(false);
  const [emailCc, setEmailCc] = useState("");
  const [emailSubject, setEmailSubject] = useState("");
  const [emailBody, setEmailBody] = useState("");

  // Division isolation — matches manual RequisitionList rules
  const { data: access } = useResource(open ? "/access/me" : null, null, { skip: !open, quiet: true });
  const divisionChoices = access?.enforced ? access.choices || [] : [];
  const noDivision = Boolean(access?.enforced && !access.all && !(access.divisions || []).length);
  const pickDivision = divisionChoices.length > 0;
  const chosenDivision = divisionChoices.some((d) => d.code === header.division)
    ? header.division
    : divisionChoices.some((d) => d.code === access?.primary)
      ? access.primary
      : divisionChoices[0]?.code || "";
  const lineOptions = (access?.operationalDivisions || PR_LINES).filter((x) => !x.parent || x.parent === chosenDivision);
  const chosenLine = lineOptions.some((x) => x.code === header.procurementDivision) ? header.procurementDivision : "";

  const resetAll = useCallback(() => {
    setPhotoUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return "";
    });
    setPhotoFile(null);
    setZoom(1);
    setRotate(0);
    setStage("upload");
    setScanError("");
    setPreview(null);
    setLines([]);
    setHeader({
      requiredBy: "",
      priority: "NORMAL",
      warehouse: "",
      department: "",
      division: "",
      procurementDivision: "",
      remarks: "",
    });
    setSubmitToPurchase(true);
    setAssignTo("");
    setBuyerNote("");
    setSendEmail(true);
    setShowEmailOpts(false);
    setEmailCc("");
    setEmailSubject("");
    setEmailBody("");
  }, []);

  useEffect(() => {
    if (!open) resetAll();
  }, [open, resetAll]);

  const handlePhotoSelected = async (rawFile) => {
    if (!rawFile) return;
    setScanError("");
    try {
      const prepared = await preparePhotoFile(rawFile);
      setPhotoUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return URL.createObjectURL(prepared);
      });
      setPhotoFile(prepared);
      setZoom(1);
      setRotate(0);
      setStage("scanning");

      const fd = new FormData();
      fd.append("file", prepared, prepared.name || "pr-photo.jpg");
      const { data } = await uploadMultipart("/workflow/requisitions/photo/preview", fd, undefined, { silent: true });

      setPreview(data);
      const h = data.header || {};
      if ([0, 90, 180, 270].includes(Number(h.imageRotationNeeded))) {
        setRotate(Number(h.imageRotationNeeded));
      }
      const remarksParts = [
        h.referenceNo ? `Slip Ref: ${h.referenceNo}` : "",
        h.requestedByName ? `Requested by: ${h.requestedByName}` : "",
        h.department && !h.departmentId ? `Dept: ${h.department}` : "",
        h.remarks || "",
      ].filter(Boolean);

      setHeader((prev) => ({
        ...prev,
        requiredBy: h.requiredBy || "",
        priority: h.priority || "NORMAL",
        warehouse: data.reference?.warehouses?.length === 1 ? data.reference.warehouses[0]._id : "",
        department: h.departmentId || "",
        remarks: remarksParts.join(" · "),
      }));

      setLines(
        (data.lines || []).map((l, idx) => ({
          key: `ln-${idx}-${l.lineNo || idx}`,
          lineNo: l.lineNo || idx + 1,
          action: l.action || (l.match?.item ? "EXISTING" : "CREATE_NEW"),
          quantity: l.quantity > 0 ? String(l.quantity) : "",
          qtyRaw: l.qtyRaw || "",
          qtyConfidence: l.qtyConfidence || "medium",
          needsQtyReview: Boolean(l.needsQtyReview),
          qtyEdited: false,
          uomHint: l.uomHint || "NOS",
          remarks: l.remarks || "",
          rawText: l.rawText || "",
          extracted: l.extracted || {},
          match: l.match || { method: "UNMATCHED", confidence: 0, candidates: [], item: null },
          itemId: l.match?.item?._id || "",
          itemObj: l.match?.item ? { ...l.match.item, freeStock: safeFreeStock(l.match.item.freeStock) } : null,
          newItem: {
            name: l.newItemDraft?.name || l.extracted?.name || "",
            specifications: l.newItemDraft?.specifications || l.extracted?.specification || "",
            catalogueMake: l.newItemDraft?.catalogueMake || l.extracted?.make || "",
            catalogueNo: l.newItemDraft?.catalogueNo || l.extracted?.catalogueNo || "",
            materialGroup: l.newItemDraft?.materialGroup || "",
            type: l.newItemDraft?.type || "RAW",
            uom: l.newItemDraft?.uom || "",
            hsnSac: l.newItemDraft?.hsnSac || "",
            tax: l.newItemDraft?.tax || "",
          },
        })),
      );

      const buyers = data.reference?.buyers || [];
      if (buyers.length === 1) setAssignTo(buyers[0]._id);
      setSendEmail(Boolean(data.mailReady?.ready));
      setStage("review");
    } catch (err) {
      setScanError(err.message || "Groq AI could not read this photo. Try a clearer, well-lit image.");
      setStage("upload");
    }
  };

  const updateLine = (key, patch) => {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  };

  const updateNewItem = (key, patch) => {
    setLines((prev) =>
      prev.map((l) => (l.key === key ? { ...l, newItem: { ...l.newItem, ...patch } } : l)),
    );
  };

  const pickExistingItem = async (key, item) => {
    const cleanItem = item ? { ...item, freeStock: safeFreeStock(item.freeStock) } : null;
    updateLine(key, {
      action: "EXISTING",
      itemId: cleanItem?._id || "",
      itemObj: cleanItem,
      match: {
        ...(lines.find((x) => x.key === key)?.match || {}),
        method: "MANUAL",
        item: cleanItem,
      },
    });
    if (!cleanItem?._id) return;
    try {
      const { data } = await get(
        `/masters/items/${cleanItem._id}/availability`,
        header.warehouse ? { warehouse: header.warehouse } : undefined,
        { silent: true },
      );
      setLines((prev) =>
        prev.map((l) =>
          l.key === key && l.itemId === cleanItem._id
            ? { ...l, itemObj: { ...l.itemObj, freeStock: safeFreeStock(data) } }
            : l,
        ),
      );
    } catch { /* stock is informational */ }
  };

  const refData = preview?.reference || {};
  const buyers = refData.buyers || [];
  const selectedBuyer = useMemo(
    () => buyers.find((b) => String(b._id) === String(assignTo)) || null,
    [buyers, assignTo],
  );

  const summary = useMemo(() => {
    const active = lines.filter((l) => l.action !== "SKIP");
    const existing = active.filter((l) => l.action === "EXISTING");
    const createNew = active.filter((l) => l.action === "CREATE_NEW");
    const badQty = active.filter((l) => !(Number(l.quantity) > 0));
    const reviewQty = active.filter((l) => l.needsQtyReview);
    const missingItem = existing.filter((l) => !l.itemId);
    const incompleteNew = createNew.filter(
      (l) => !String(l.newItem?.name || "").trim() || !l.newItem?.uom || ((refData.groups || []).length > 0 && !l.newItem?.materialGroup),
    );
    return {
      activeCount: active.length,
      existingCount: existing.length,
      newCount: createNew.length,
      badQtyCount: badQty.length,
      reviewQtyCount: reviewQty.length,
      missingItemCount: missingItem.length,
      incompleteNewCount: incompleteNew.length,
      canSubmit:
        active.length > 0
        && badQty.length === 0
        && missingItem.length === 0
        && incompleteNew.length === 0
        && !noDivision,
    };
  }, [lines, refData.groups, noDivision]);

  const handleCommit = async () => {
    if (!summary.canSubmit) {
      if (summary.badQtyCount) toast.error("Check requested quantities — every active line needs a quantity greater than 0.");
      else if (summary.missingItemCount) toast.error("Select an Item Master item on every 'Match existing' line.");
      else if (summary.incompleteNewCount) toast.error("Every new item needs an Item Name, UOM, and Material Group.");
      else toast.error("Keep at least one item line to create the purchase requisition.");
      return;
    }

    setSaving(true);
    try {
      const payload = {
        requiredBy: header.requiredBy || undefined,
        priority: header.priority || "NORMAL",
        warehouse: header.warehouse || undefined,
        department: header.department || undefined,
        division: pickDivision ? chosenDivision || undefined : undefined,
        procurementDivision: chosenLine || undefined,
        remarks: header.remarks || undefined,
        submitToPurchase,
        assignTo: submitToPurchase && assignTo ? assignTo : undefined,
        buyerNote: submitToPurchase && buyerNote.trim() ? buyerNote.trim() : undefined,
        sendEmail: Boolean(submitToPurchase && sendEmail && selectedBuyer?.email),
        emailTo: selectedBuyer?.email ? [selectedBuyer.email] : undefined,
        emailCc: emailCc.trim() ? emailCc.split(/[,;\s]+/).filter(Boolean) : undefined,
        emailSubject: emailSubject.trim() || undefined,
        emailBody: emailBody.trim() || undefined,
        lines: lines.map((l) => ({
          lineNo: l.lineNo,
          action: l.action,
          quantity: Number(l.quantity),
          remarks: l.remarks || undefined,
          itemId: l.action === "EXISTING" ? l.itemId : undefined,
          newItem: l.action === "CREATE_NEW" ? l.newItem : undefined,
        })),
      };

      const fd = new FormData();
      if (photoFile) fd.append("file", photoFile, photoFile.name || "pr-photo.jpg");
      fd.append("payload", JSON.stringify(payload));

      const { data } = await uploadMultipart("/workflow/requisitions/photo/commit", fd, undefined, { silent: true });
      const mr = data?.requisition;
      const createdCount = (data?.createdItems || []).length;
      const pieces = [`${mr?.number || "Purchase requisition"} created`];
      if (createdCount) pieces.push(`${createdCount} new item${createdCount === 1 ? "" : "s"} added to Item Master`);
      if (data?.assignedTo?.name) pieces.push(`assigned to ${data.assignedTo.name}`);
      if (data?.mailStatus?.sent) pieces.push(`emailed to ${(data.mailStatus.to || []).join(", ")}`);
      toast.success(pieces.join(" · "));

      if (data?.mailStatus?.requested && !data?.mailStatus?.sent) {
        toast.warn("Requisition saved, but email was not sent", data.mailStatus.reason || "Use Email purchaser on the requisition page once Gmail is connected.");
      }
      if (data?.photoWarning) {
        toast.warn("Photo archive note", data.photoWarning);
      }

      onCreated?.(data);
    } catch (err) {
      toast.error(err.message || "Could not create the purchase requisition from this photo.");
    } finally {
      setSaving(false);
    }
  };

  const commitButtonLabel = () => {
    if (saving) return "Saving…";
    const parts = [];
    if (summary.newCount) parts.push(`Create ${summary.newCount} item${summary.newCount === 1 ? "" : "s"} &`);
    parts.push("Raise PR");
    if (submitToPurchase && selectedBuyer) {
      parts.push(sendEmail && selectedBuyer.email && preview?.mailReady?.ready ? "& email purchaser" : `& assign ${selectedBuyer.name.split(" ")[0]}`);
    } else if (submitToPurchase) {
      parts.push("& send to purchase");
    }
    return parts.join(" ");
  };

  return (
    <Modal
      open={open}
      onClose={() => !saving && onClose?.()}
      title="Scan Purchase Requisition photo (Groq AI)"
      width={stage === "review" ? 1240 : 680}
      footer={
        stage === "review" ? (
          <div className="prp-foot">
            <div className="prp-foot__meta">
              <b>{summary.activeCount}</b> line{summary.activeCount === 1 ? "" : "s"} ·{" "}
              {summary.existingCount} matched · {summary.newCount} new item{summary.newCount === 1 ? "" : "s"}
              {preview?.visionModel ? ` · Groq ${preview.visionModel}` : ""}
            </div>
            <div className="prp-foot__actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={saving}
                onClick={() => {
                  setStage("upload");
                  setScanError("");
                }}
              >
                <RefreshCw size={14} /> Different photo
              </button>
              <button type="button" className="btn btn-ghost" disabled={saving} onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-signal"
                disabled={saving || !summary.canSubmit}
                onClick={handleCommit}
              >
                {saving ? <Loader2 size={14} className="prp-spin" /> : <Sparkles size={14} />} {commitButtonLabel()}
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="btn btn-ghost" disabled={stage === "scanning"} onClick={onClose}>
            Cancel
          </button>
        )
      }
    >
      {/* Hidden inputs for gallery upload & direct mobile camera capture */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif"
        style={{ display: "none" }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) handlePhotoSelected(f);
        }}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        style={{ display: "none" }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) handlePhotoSelected(f);
        }}
      />

      {stage === "upload" && (
        <div>
          {scanError && (
            <div className="banner tone-alert" role="alert" style={{ marginBottom: 12 }}>
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{scanError}</span>
            </div>
          )}
          <div
            className={`prp-drop${dragOver ? " is-over" : ""}`}
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const f = e.dataTransfer?.files?.[0];
              if (f) handlePhotoSelected(f);
            }}
          >
            <div className="prp-drop__icon">
              <Camera size={24} />
            </div>
            <h3 className="prp-drop__title">Upload or snap a Purchase Requisition photo</h3>
            <p className="prp-drop__sub">
              Groq AI reads handwritten or printed store slips, checks exact requested quantities, matches items against your plant Item Master, prepares accurate new Item Master records for missing items, assigns a purchaser, and sends the ERP mail.
            </p>
            <div className="prp-drop__actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="btn btn-signal"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} /> Choose photo
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => cameraInputRef.current?.click()}
              >
                <Camera size={14} /> Take photo
              </button>
            </div>
            <p className="hint" style={{ marginTop: 14 }}>
              Supports JPG, PNG, WebP · Large camera photos are automatically optimized for crisp OCR reading.
            </p>
          </div>
        </div>
      )}

      {stage === "scanning" && (
        <div className="prp-scanning">
          {photoUrl && <img className="prp-scanning__thumb" src={photoUrl} alt="Selected requisition slip" />}
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 15 }}>
            <Loader2 size={18} className="prp-spin" /> Reading requisition photo with Groq AI…
          </div>
          <p className="hint" style={{ maxWidth: 440, margin: 0 }}>
            Extracting item names, technical specifications & requested quantities, matching against your plant Item Master, and preparing accurate specs & HSN codes for any new items.
          </p>
        </div>
      )}

      {stage === "review" && preview && (
        <div>
          {noDivision && (
            <div className="banner tone-alert" role="alert" style={{ marginBottom: 12 }}>
              Your account is not assigned to a division yet — ask an administrator to assign your division before raising a requisition.
            </div>
          )}

          {/* KPI Strip */}
          <div className="prp-kpis">
            <div className="prp-kpi">
              <div className="prp-kpi__label">Lines detected</div>
              <div className="prp-kpi__val">{summary.activeCount}</div>
            </div>
            <div className="prp-kpi prp-kpi--ok">
              <div className="prp-kpi__label">Matched in Master</div>
              <div className="prp-kpi__val">{summary.existingCount}</div>
            </div>
            <div className="prp-kpi prp-kpi--new">
              <div className="prp-kpi__label">Auto-create Items</div>
              <div className="prp-kpi__val">{summary.newCount}</div>
            </div>
            <div className={`prp-kpi${summary.badQtyCount || summary.reviewQtyCount ? " prp-kpi--warn" : ""}`}>
              <div className="prp-kpi__label">Qty double-check</div>
              <div className="prp-kpi__val">{summary.badQtyCount || summary.reviewQtyCount}</div>
            </div>
          </div>

          <div className="prp-layout">
            {/* LEFT: Zoomable photo viewer + PR Header */}
            <div className="prp-left">
              {photoUrl && (
                <div className="prp-viewer">
                  <div className="prp-viewer__bar">
                    <span>Original slip photo</span>
                    <div className="row" style={{ gap: 4 }}>
                      <button type="button" className="btn btn-ghost btn-sm" title="Zoom out" onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.25).toFixed(2)))}>
                        <ZoomOut size={13} />
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" title="Zoom in" onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}>
                        <ZoomIn size={13} />
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" title="Rotate 90°" onClick={() => setRotate((r) => (r + 90) % 360)}>
                        <RotateCw size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="prp-viewer__stage">
                    <img
                      src={photoUrl}
                      alt="Uploaded purchase requisition slip"
                      className="prp-viewer__img"
                      style={{ transform: `scale(${zoom}) rotate(${rotate}deg)` }}
                    />
                  </div>
                </div>
              )}

              <div className="prp-card">
                <h3 className="prp-card__title">Requisition details</h3>
                <div style={{ display: "grid", gap: 10 }}>
                  <div className="grid-2">
                    <Field label="Needed by">
                      <TextInput
                        type="date"
                        value={header.requiredBy}
                        onChange={(e) => setHeader((h) => ({ ...h, requiredBy: e.target.value }))}
                      />
                    </Field>
                    <Field label="Priority">
                      <Select
                        value={header.priority}
                        onChange={(e) => setHeader((h) => ({ ...h, priority: e.target.value }))}
                        options={["LOW", "NORMAL", "HIGH", "URGENT"]}
                        placeholder="Priority"
                      />
                    </Field>
                  </div>
                  <Field label="Deliver to store">
                    <Select
                      value={header.warehouse}
                      onChange={(e) => setHeader((h) => ({ ...h, warehouse: e.target.value }))}
                      options={(refData.warehouses || []).map((w) => ({ value: w._id, label: `${w.code} — ${w.name}` }))}
                      placeholder="Select store…"
                    />
                  </Field>
                  {pickDivision && (
                    <Field label="Division">
                      <Select
                        value={chosenDivision}
                        onChange={(e) => setHeader((h) => ({ ...h, division: e.target.value }))}
                        options={divisionChoices.map((d) => ({ value: d.code, label: d.name }))}
                        placeholder="Select division…"
                      />
                    </Field>
                  )}
                  <Field label="Product / process line">
                    <Select
                      value={chosenLine}
                      onChange={(e) => setHeader((h) => ({ ...h, procurementDivision: e.target.value }))}
                      options={lineOptions.map((x) => ({ value: x.code, label: x.name }))}
                      placeholder="Optional line…"
                    />
                  </Field>
                  {(refData.departments || []).length > 0 && (
                    <Field label="Department">
                      <Select
                        value={header.department}
                        onChange={(e) => setHeader((h) => ({ ...h, department: e.target.value }))}
                        options={(refData.departments || []).map((d) => ({ value: d._id, label: `${d.code ? `${d.code} — ` : ""}${d.name}` }))}
                        placeholder="Optional department…"
                      />
                    </Field>
                  )}
                  <Field label="Remarks">
                    <TextArea
                      rows={2}
                      value={header.remarks}
                      onChange={(e) => setHeader((h) => ({ ...h, remarks: e.target.value }))}
                      placeholder="Slip reference, job, or purpose"
                    />
                  </Field>
                </div>
              </div>
            </div>

            {/* RIGHT: Extracted items + Purchaser Assignment & Mail */}
            <div>
              <div className="prp-lines">
                {lines.map((line) => {
                  const qtyNum = Number(line.quantity);
                  const qtyBad = line.action !== "SKIP" && !(qtyNum > 0);
                  const qtyWarn = line.action !== "SKIP" && !qtyBad && line.needsQtyReview;
                  const freeVal = safeFreeStock(line.itemObj?.freeStock);
                  const unitLabel = line.action === "EXISTING"
                    ? (line.itemObj?.uom?.code || line.uomHint)
                    : ((refData.uoms || []).find((u) => String(u._id) === String(line.newItem?.uom))?.code || line.uomHint);

                  return (
                    <div
                      key={line.key}
                      className={`prp-line${line.action === "CREATE_NEW" ? " is-new" : ""}${qtyBad || qtyWarn ? " is-review" : ""}${line.action === "SKIP" ? " is-skip" : ""}`}
                    >
                      <div className="prp-line__head">
                        <span className="prp-line__num">#{line.lineNo}</span>
                        <span className="prp-line__raw" title={line.rawText}>
                          Read: <i>{line.rawText || line.extracted?.name}</i>
                        </span>
                        <div className="prp-seg" role="group" aria-label={`Line ${line.lineNo} action`}>
                          <button
                            type="button"
                            className={line.action === "EXISTING" ? "active" : ""}
                            onClick={() => updateLine(line.key, { action: "EXISTING" })}
                          >
                            Match existing
                          </button>
                          <button
                            type="button"
                            className={line.action === "CREATE_NEW" ? "active is-new" : ""}
                            onClick={() => updateLine(line.key, { action: "CREATE_NEW" })}
                          >
                            Create new item
                          </button>
                          <button
                            type="button"
                            className={line.action === "SKIP" ? "active" : ""}
                            onClick={() => updateLine(line.key, { action: "SKIP" })}
                          >
                            Skip
                          </button>
                        </div>
                      </div>

                      {line.action !== "SKIP" && (
                        <div className="prp-line__body">
                          <div>
                            {line.action === "EXISTING" ? (
                              <div>
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 8 }}>
                                  {line.itemObj ? (
                                    <>
                                      <span className="prp-badge prp-badge--ok">
                                        <CheckCircle2 size={12} /> {METHOD_LABELS[line.match?.method] || "Matched"}
                                      </span>
                                      <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>{line.itemObj.sku}</span>
                                      {freeVal !== null && (
                                        <span className="prp-badge prp-badge--muted">
                                          Free stock: {fmtNum(freeVal)} {line.itemObj.uom?.code || ""}
                                        </span>
                                      )}
                                      {line.itemObj.catalogueMake && (
                                        <span className="prp-badge prp-badge--muted">Make: {line.itemObj.catalogueMake}</span>
                                      )}
                                    </>
                                  ) : (
                                    <span className="prp-badge prp-badge--bad">Pick an item from Item Master</span>
                                  )}
                                </div>
                                <ItemPicker
                                  value={line.itemObj}
                                  onChange={(it) => pickExistingItem(line.key, it)}
                                  placeholder="Search Item Master by SKU, name, or catalogue no.…"
                                  invalid={!line.itemId}
                                />
                                {line.itemObj?.specifications && (
                                  <div className="hint" style={{ marginTop: 6 }}>
                                    Spec: {line.itemObj.specifications}
                                  </div>
                                )}
                                {(line.match?.candidates || []).length > 1 && (
                                  <div className="prp-sugs">
                                    {line.match.candidates
                                      .filter((c) => String(c.item?._id) !== String(line.itemId))
                                      .slice(0, 3)
                                      .map((c) => (
                                        <button
                                          key={c.item._id}
                                          type="button"
                                          className="prp-sug"
                                          onClick={() => pickExistingItem(line.key, c.item)}
                                        >
                                          <span className="mono">{c.item.sku}</span>
                                          <span>{c.item.name}</span>
                                          <span className="muted">({Math.round((c.score || 0) * 100)}%)</span>
                                        </button>
                                      ))}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <div>
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 8 }}>
                                  <span className="prp-badge prp-badge--new">
                                    <PackagePlus size={12} /> Auto-create in Item Master
                                  </span>
                                  <span className="hint" style={{ margin: 0 }}>
                                    Official SKU will be generated automatically from the Material Group
                                  </span>
                                </div>
                                <div className="prp-new-grid">
                                  <div className="prp-new-grid__full">
                                    <Field label="Item Name (clean ERP name — without make in brackets)">
                                      <TextInput
                                        value={line.newItem.name}
                                        onChange={(e) => updateNewItem(line.key, { name: e.target.value })}
                                        placeholder="e.g. MCB 16A 2P C-Curve 10kA"
                                      />
                                    </Field>
                                  </div>
                                  <div className="prp-new-grid__full">
                                    <Field label="Technical Specifications">
                                      <TextInput
                                        value={line.newItem.specifications}
                                        onChange={(e) => updateNewItem(line.key, { specifications: e.target.value })}
                                        placeholder="Voltage/current rating, dimensions, grade, standard, finish"
                                      />
                                    </Field>
                                  </div>
                                  <Field label="Make / Brand">
                                    <TextInput
                                      value={line.newItem.catalogueMake}
                                      onChange={(e) => updateNewItem(line.key, { catalogueMake: e.target.value })}
                                      placeholder="e.g. Siemens / Schneider / SKF"
                                    />
                                  </Field>
                                  <Field label="Catalogue / Part No.">
                                    <TextInput
                                      value={line.newItem.catalogueNo}
                                      onChange={(e) => updateNewItem(line.key, { catalogueNo: e.target.value })}
                                      placeholder="Optional part or model code"
                                    />
                                  </Field>
                                  <div className="prp-new-grid3">
                                    <Field label="Material Group *">
                                      <Select
                                        value={line.newItem.materialGroup}
                                        onChange={(e) => updateNewItem(line.key, { materialGroup: e.target.value })}
                                        options={(refData.groups || []).map((g) => ({ value: g._id, label: `${g.code} — ${g.name}` }))}
                                        placeholder="Pick group…"
                                      />
                                    </Field>
                                    <Field label="UOM *">
                                      <Select
                                        value={line.newItem.uom}
                                        onChange={(e) => updateNewItem(line.key, { uom: e.target.value })}
                                        options={(refData.uoms || []).map((u) => ({ value: u._id, label: `${u.code}${u.name ? ` — ${u.name}` : ""}` }))}
                                        placeholder="Unit…"
                                      />
                                    </Field>
                                    <Field label="Item Type">
                                      <Select
                                        value={line.newItem.type}
                                        onChange={(e) => updateNewItem(line.key, { type: e.target.value })}
                                        options={refData.itemTypes || ["RAW", "CONSUMABLE", "SPARE", "SERVICE", "ASSET"]}
                                        placeholder="Type"
                                      />
                                    </Field>
                                  </div>
                                  <Field label="HSN / SAC (4–8 digits)">
                                    <TextInput
                                      value={line.newItem.hsnSac}
                                      onChange={(e) => updateNewItem(line.key, { hsnSac: e.target.value.replace(/\D/g, "").slice(0, 8) })}
                                      placeholder="e.g. 8536"
                                    />
                                  </Field>
                                  <Field label="GST Tax">
                                    <Select
                                      value={line.newItem.tax}
                                      onChange={(e) => updateNewItem(line.key, { tax: e.target.value })}
                                      options={(refData.taxes || []).map((t) => ({ value: t._id, label: `${t.code} (${t.rate}%)` }))}
                                      placeholder="Optional GST…"
                                    />
                                  </Field>
                                </div>
                                {(line.match?.candidates || []).length > 0 && (
                                  <div className="prp-sugs">
                                    <span className="hint" style={{ alignSelf: "center", margin: 0 }}>Closest in master:</span>
                                    {line.match.candidates.slice(0, 3).map((c) => (
                                      <button
                                        key={c.item._id}
                                        type="button"
                                        className="prp-sug"
                                        title="Use this existing Item Master item instead of creating a new one"
                                        onClick={() => pickExistingItem(line.key, c.item)}
                                      >
                                        <PlusCircle size={12} />
                                        <span className="mono">{c.item.sku}</span>
                                        <span>{c.item.name}</span>
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            <div style={{ marginTop: 8 }}>
                              <TextInput
                                value={line.remarks}
                                onChange={(e) => updateLine(line.key, { remarks: e.target.value })}
                                placeholder="Line remarks (optional — machine, panel, or purpose)"
                              />
                            </div>
                          </div>

                          {/* Prominent Requested Quantity Box */}
                          <div className={`prp-qty-box${qtyBad ? " is-bad" : qtyWarn ? " is-warn" : ""}`}>
                            <div className="prp-qty-box__label">
                              <span>Requested Qty</span>
                              <span>{unitLabel}</span>
                            </div>
                            <TextInput
                              numeric
                              type="number"
                              min="0.001"
                              step="any"
                              value={line.quantity}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  quantity: e.target.value,
                                  needsQtyReview: false,
                                  qtyEdited: true,
                                })
                              }
                              placeholder="Qty"
                              aria-label={`Requested quantity for line ${line.lineNo}`}
                            />
                            <div className="prp-qty-box__hint">
                              {line.qtyRaw && <div>Slip read: <b>{line.qtyRaw}</b></div>}
                              {qtyBad ? (
                                <span style={{ color: "#be123c", fontWeight: 600 }}>Enter requested qty</span>
                              ) : qtyWarn ? (
                                <span style={{ color: "#b45309", fontWeight: 600 }}>Verify handwritten qty</span>
                              ) : line.qtyEdited ? (
                                <span style={{ color: "#2563eb", fontWeight: 600 }}>Confirmed by store</span>
                              ) : (
                                <span style={{ color: "#047857" }}>Clear reading</span>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Purchaser Assignment & ERP Mail Card */}
              <div className="prp-dispatch">
                <h3 className="prp-card__title">
                  <UserCheck size={14} /> Assign to Purchaser & Send ERP Mail
                </h3>

                <label className="prp-check" style={{ marginTop: 0 }}>
                  <input
                    type="checkbox"
                    checked={submitToPurchase}
                    onChange={(e) => setSubmitToPurchase(e.target.checked)}
                  />
                  <span>
                    <b>Submit to Purchase desk immediately</b>{" "}
                    <span className="muted">(uncheck only if you want to save as a Draft first)</span>
                  </span>
                </label>

                {submitToPurchase && (
                  <div style={{ marginTop: 12, display: "grid", gap: 10 }}>
                    <div className="grid-2">
                      <Field
                        label="Assign to Purchaser"
                        hint={selectedBuyer?.email ? `Email: ${selectedBuyer.email}` : selectedBuyer ? "This buyer has no email on file" : "Optional — or leave open for the Purchase desk"}
                      >
                        <Select
                          value={assignTo}
                          onChange={(e) => setAssignTo(e.target.value)}
                          options={buyers.map((b) => ({
                            value: b._id,
                            label: `${b.name}${b.email ? ` (${b.email})` : ""}`,
                          }))}
                          placeholder="Choose purchaser…"
                        />
                      </Field>
                      <Field label="Note for Purchaser">
                        <TextInput
                          value={buyerNote}
                          onChange={(e) => setBuyerNote(e.target.value)}
                          placeholder="e.g. Urgent requirement — please quote today"
                        />
                      </Field>
                    </div>

                    <label className="prp-check">
                      <input
                        type="checkbox"
                        checked={sendEmail && Boolean(selectedBuyer?.email)}
                        disabled={!selectedBuyer?.email}
                        onChange={(e) => setSendEmail(e.target.checked)}
                      />
                      <span>
                        <Mail size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                        <b>Send email to purchaser through ERP</b>{" "}
                        <span className="muted">
                          (attaches official PR PDF + scanned requisition photo
                          {preview?.mailReady?.fromAddress ? ` from ${preview.mailReady.fromAddress}` : ""})
                        </span>
                      </span>
                    </label>

                    {!preview?.mailReady?.ready && (
                      <div className="hint" style={{ color: "#b45309", marginLeft: 25 }}>
                        {preview?.mailReady?.message || "Connect your Gmail under My profile › Gmail to send mail directly. Your PR and purchaser assignment will still be saved."}
                      </div>
                    )}

                    {sendEmail && selectedBuyer?.email && (
                      <div style={{ marginLeft: 25 }}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setShowEmailOpts((v) => !v)}
                        >
                          {showEmailOpts ? "Hide email options" : "Customize CC / subject / message"}
                        </button>
                        {showEmailOpts && (
                          <div style={{ marginTop: 8, display: "grid", gap: 8 }}>
                            <div className="grid-2">
                              <Field label="CC (optional, comma separated)">
                                <TextInput
                                  value={emailCc}
                                  onChange={(e) => setEmailCc(e.target.value)}
                                  placeholder="manager@company.com"
                                />
                              </Field>
                              <Field label="Subject override (optional)">
                                <TextInput
                                  value={emailSubject}
                                  onChange={(e) => setEmailSubject(e.target.value)}
                                  placeholder="Auto-filled with PR number & priority"
                                />
                              </Field>
                            </div>
                            <Field label="Message note (optional)">
                              <TextArea
                                rows={2}
                                value={emailBody}
                                onChange={(e) => setEmailBody(e.target.value)}
                                placeholder="Leave blank to send the standard ERP Purchase Requisition email"
                              />
                            </Field>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
