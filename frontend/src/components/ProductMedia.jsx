import { useRef, useState } from "react";
import { ImagePlus, Star, Trash2, FileText, PencilRuler, Upload, Download } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { api } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import "../styles/document-centre.css";

/**
 * A product's images, datasheets and drawings — upload, order, remove.
 *
 * Fills the slots the Product Master already had (images, primaryImage,
 * datasheets, drawings), so the hero image above, the list thumbnail and the
 * document dots all update from the same data.
 *
 * Images are PNG/JPEG because quotation PDFs embed them; documents may also be
 * PDF. Types are re-checked on the server by the file's own bytes. Removing a
 * file detaches it from the product — quotations already issued keep showing it.
 */

const SLOTS = [
  { key: "datasheets", label: "Datasheets", icon: FileText, accept: "application/pdf,image/png,image/jpeg", max: 10 },
  { key: "drawings", label: "Drawings", icon: PencilRuler, accept: "application/pdf,image/png,image/jpeg", max: 10 },
];
const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round((n || 0) / 1024)} KB`);
const errorText = (err) => err?.response?.data?.error?.message || err?.response?.data?.message || err?.message || "That did not work.";

export default function ProductMedia({ productId, onChanged }) {
  const { can } = useAuth();
  const mayEdit = can("inventory.update");
  const { data, reload } = useResource(`/masters/products/${productId}/media`);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const imageInput = useRef(null);
  const docInputs = useRef({});

  const done = () => { reload(); onChanged?.(); };

  const run = async (key, fn) => {
    setBusy(key);
    setError(null);
    try { await fn(); done(); } catch (err) { setError(errorText(err)); } finally { setBusy(null); }
  };

  const upload = (slot, files, { accept, max }) => run(`up:${slot}`, async () => {
    for (const file of Array.from(files || [])) {
      if (!accept.split(",").includes(file.type)) throw new Error(`${file.name}: ${slot === "images" ? "use PNG or JPEG" : "use PDF, PNG or JPEG"}.`);
      if (file.size > max * 1024 * 1024) throw new Error(`${file.name} is over ${max} MB.`);
      const fd = new FormData();
      fd.append("file", file);
      await api.post(`/masters/products/${productId}/media/${slot}`, fd, { headers: { "Content-Type": "multipart/form-data" } });
    }
  }).finally(() => {
    if (slot === "images" && imageInput.current) imageInput.current.value = "";
    if (docInputs.current[slot]) docInputs.current[slot].value = "";
  });

  const images = data?.images || [];

  return (
    <div className="dc-panel" style={{ marginTop: 14 }}>
      {/* ------------------------------------------------------------ images */}
      <div>
        <div className="dc-step__head">
          <strong style={{ fontSize: 13 }}>Images</strong>
          {mayEdit && (
            <>
              <input ref={imageInput} type="file" accept="image/png,image/jpeg" multiple hidden
                onChange={(e) => upload("images", e.target.files, { accept: "image/png,image/jpeg", max: 2 })} />
              <button className="btn btn--ghost btn--sm" disabled={busy === "up:images"} onClick={() => imageInput.current?.click()}>
                <ImagePlus size={13} /> {busy === "up:images" ? "Uploading…" : "Add images"}
              </button>
            </>
          )}
        </div>
        {images.length === 0 ? (
          <div className="dc-step__meta">{mayEdit ? "PNG or JPEG, up to 2 MB each. The first becomes the main image." : "No images yet."}</div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(104px, 1fr))", gap: 10, marginTop: 8 }}>
            {images.map((img) => (
              <figure key={img._id} style={{ margin: 0, border: `2px solid ${img.primary ? "var(--iris-500, #6366f1)" : "var(--line, #e2e8f0)"}`, borderRadius: 10, overflow: "hidden", background: "#f8fafc" }}>
                <div style={{ aspectRatio: "1 / 1", display: "grid", placeItems: "center" }}>
                  <img src={img.url} alt={img.filename} loading="lazy" style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }} />
                </div>
                <figcaption style={{ display: "flex", gap: 4, justifyContent: "space-between", alignItems: "center", padding: "4px 6px", fontSize: 11 }}>
                  {img.primary ? <span className="dc-badge">Main</span> : mayEdit ? (
                    <button className="btn btn--ghost btn--sm" title="Make main image" disabled={busy === img._id}
                      onClick={() => run(img._id, () => api.post(`/masters/products/${productId}/media/${img._id}/primary`, {}))}>
                      <Star size={12} />
                    </button>
                  ) : <span />}
                  {mayEdit && (
                    <button className="btn btn--ghost btn--sm" title="Remove from product" disabled={busy === img._id}
                      onClick={() => run(img._id, () => api.delete(`/masters/products/${productId}/media/${img._id}`))}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </figcaption>
              </figure>
            ))}
          </div>
        )}
      </div>

      {/* ------------------------------------------------- datasheets, drawings */}
      {SLOTS.map(({ key, label, icon: Icon, accept, max }) => (
        <div key={key}>
          <div className="dc-step__head">
            <strong style={{ fontSize: 13 }}><Icon size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />{label}</strong>
            {mayEdit && (
              <>
                <input ref={(el) => { docInputs.current[key] = el; }} type="file" accept={accept} multiple hidden
                  onChange={(e) => upload(key, e.target.files, { accept, max })} />
                <button className="btn btn--ghost btn--sm" disabled={busy === `up:${key}`} onClick={() => docInputs.current[key]?.click()}>
                  <Upload size={13} /> {busy === `up:${key}` ? "Uploading…" : "Add"}
                </button>
              </>
            )}
          </div>
          {(data?.[key] || []).length === 0 ? (
            <div className="dc-step__meta">None yet{mayEdit ? ` — PDF, PNG or JPEG up to ${max} MB.` : "."}</div>
          ) : (
            <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0, display: "grid", gap: 4 }}>
              {data[key].map((f) => (
                <li key={f._id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                  <a href={f.url} target="_blank" rel="noopener noreferrer" style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.filename}</a>
                  <span className="dc-step__meta">{kb(f.size)}</span>
                  <a className="btn btn--ghost btn--sm" href={`${f.url}?download=1`} title="Download"><Download size={12} /></a>
                  {mayEdit && (
                    <button className="btn btn--ghost btn--sm" title="Remove from product" disabled={busy === f._id}
                      onClick={() => run(f._id, () => api.delete(`/masters/products/${productId}/media/${f._id}`))}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}

      {error && <div className="dc-error" role="alert">{error}</div>}
    </div>
  );
}
