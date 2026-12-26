import { api } from "../api/client.js";

const INLINE_EXT_RE = /\.(pdf|png|jpe?g|webp|gif)$/i;

function inferMimeFromName(name = "", fallback = "") {
  if (fallback && fallback !== "application/octet-stream" && fallback.includes("/")) return fallback;
  const n = String(name || "").toLowerCase();
  if (n.endsWith(".pdf")) return "application/pdf";
  if (n.endsWith(".png")) return "image/png";
  if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
  if (n.endsWith(".webp")) return "image/webp";
  if (n.endsWith(".gif")) return "image/gif";
  if (n.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (n.endsWith(".xls")) return "application/vnd.ms-excel";
  if (n.endsWith(".csv")) return "text/csv";
  return fallback || "application/octet-stream";
}

function safeDownloadName(name = "file", mimeType = "") {
  const clean = String(name || "file").trim() || "file";
  if (mimeType === "application/pdf" && !clean.toLowerCase().endsWith(".pdf")) return `${clean}.pdf`;
  return clean;
}

async function extractBlobError(blob) {
  try {
    const text = await blob.text();
    const parsed = JSON.parse(text);
    return parsed?.error?.message || parsed?.message || null;
  } catch {
    return null;
  }
}

/**
 * Opens or downloads a stored FileAsset through the authenticated backend download proxy
 * (`GET /api/files/:id/download`), preventing cross-origin Cloudinary 401/extensionless
 * downloads and broken HTML-saved-as-PDF errors.
 */
export async function openFileAsset(file, { download = false } = {}) {
  const fileId = file?.fileId || file?._id || null;
  const name = file?.name || file?.originalName || file?.filename || "file";
  const hintedMime = inferMimeFromName(name, file?.mimeType);
  const canInline = !download && (hintedMime === "application/pdf" || hintedMime.startsWith("image/") || INLINE_EXT_RE.test(name));

  if (!fileId) {
    if (file?.url) {
      window.open(file.url, "_blank", "noopener,noreferrer");
      return;
    }
    throw new Error("File link is unavailable.");
  }

  /* Open the tab synchronously for inline preview so popup blockers never intercept it. */
  const previewTab = canInline ? window.open("", "_blank") : null;
  try {
    const res = await api.get(`/files/${encodeURIComponent(String(fileId))}/download`, {
      params: canInline ? { inline: 1 } : undefined,
      responseType: "blob",
    });
    const rawBlob = res.data instanceof Blob ? res.data : new Blob([res.data]);
    const headerType = String(res.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (headerType === "application/json") {
      const msg = await extractBlobError(rawBlob);
      throw new Error(msg || "Could not download the file.");
    }
    const finalMime = inferMimeFromName(name, headerType || hintedMime);
    const typedBlob = rawBlob.type === finalMime ? rawBlob : new Blob([rawBlob], { type: finalMime });
    const blobUrl = URL.createObjectURL(typedBlob);

    if (canInline) {
      if (previewTab && !previewTab.closed) {
        previewTab.location.href = blobUrl;
      } else {
        window.open(blobUrl, "_blank", "noopener,noreferrer");
      }
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      return;
    }

    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = safeDownloadName(name, finalMime);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
  } catch (err) {
    if (previewTab && !previewTab.closed) previewTab.close();
    const blobErr = err?.response?.data instanceof Blob ? await extractBlobError(err.response.data) : null;
    throw new Error(blobErr || err?.response?.data?.error?.message || err?.message || "Could not open the file.");
  }
}

export default openFileAsset;
