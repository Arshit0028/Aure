import { useEffect, useState } from "react";
import { Camera, Upload } from "lucide-react";
import { matchBill } from "./gateBillMatch.js";

export async function preparePhoto(file) {
  if (file.size > 20000000) throw new Error("Choose a photo under 20 MB.");
  if (file.size <= 3 * 1024 * 1024 && ["image/jpeg", "image/png"].includes(file.type)) return file;
  const bitmap = await window.createImageBitmap?.(file).catch(() => null);
  if (!bitmap) throw new Error("Use a JPEG or PNG photo.");
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const quality of [0.9, 0.76, 0.6]) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= 3 * 1024 * 1024) return new File([blob], "bill.jpg", { type: blob.type });
  }
  throw new Error("Take a closer, smaller photo of the bill.");
}

export default function GateBillPhoto({ scan, order, onPhoto, onRemove }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!scan?.file) return;
    const src = URL.createObjectURL(scan.file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [scan?.file]);
  const choose = e => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) onPhoto(file);
  };
  const bill = scan?.bill;
  const { labels } = bill ? matchBill(bill, order) : { labels: [] };
  return <section style={{ background: "var(--surface, transparent)", border: "1px solid var(--line)", padding: 14, borderRadius: 12 }}>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
      <strong style={{ marginRight: "auto" }}>Supplier bill</strong>
      {scan?.loading ? <span role="status">Reading bill and checking open POs…</span> : scan?.file ?
        <button type="button" className="btn btn--sm" onClick={onRemove}>Remove &amp; reset</button> :
        <>
          <label className="btn btn--sm"><Camera size={15}/> Take photo
            <input hidden type="file" accept="image/*" capture="environment" onChange={choose}/>
          </label>
          <label className="btn btn--primary btn--sm"><Upload size={15}/> Upload bill
            <input hidden type="file" accept="image/jpeg,image/png" onChange={choose}/>
          </label>
        </>}
    </div>
    {!scan?.file && <small className="hr-muted">One bill per PO · JPEG or PNG. Groq reads the photo for review. Nothing is logged until you confirm.</small>}
    {scan?.error && <p role="alert">{scan.error}</p>}
    {scan?.file && <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 12 }}>
      {url && <a href={url} target="_blank" rel="noreferrer"><img src={url} alt="Open full supplier bill" style={{ width: 120, maxHeight: 170, objectFit: "contain" }}/></a>}
      <div style={{ flex: "1 1 260px", minWidth: 0, overflowWrap: "anywhere" }}>
        <strong>{bill?.supplier || "Verify supplier"} · {bill?.poNumber || "PO number unreadable"}</strong>
        {!order && <p role="status">Select the matching open PO below. Check the supplier and PO number on the photo.</p>}
        {order && bill && ((bill.supplier && order.supplier !== bill.supplier) || (bill.poNumber && order.number !== bill.poNumber)) &&
          <p role="alert">The printed supplier or PO differs from your selection. Verify both before logging.</p>}
        {!bill?.lines.length ? <p>Enter the quantities from the bill below.</p> :
          <div style={{ maxHeight: 205, overflow: "auto" }}>
            <table className="grid-table"><thead><tr><th>Printed material</th><th>Qty</th><th>Initial match</th></tr></thead>
              <tbody>{bill.lines.map((l, i) => <tr key={i}><td>{l.description || l.sku || "Unreadable"}</td>
                <td>{l.quantity} {l.uom}</td><td>{labels[i]}</td></tr>)}</tbody>
            </table>
          </div>}
        <small>Compare every line with the photo. Correct quantities in the PO table below.</small>
      </div>
    </div>}
  </section>;
}
