import { normaliseCategory } from "../models/file.js";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import { env, isCloudinaryConfigured, allowNonCloudUploads } from "../config/env.js";
import { logger } from "../config/logger.js";
import { FileAsset } from "../models/index.js";
import { recordAudit } from "./audit.js";
import { badRequest } from "../utils/errors.js";

const LOCAL_DIR = path.resolve(process.cwd(), ".local-uploads");
const ALLOWED_MIME = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/tiff",
  "image/svg+xml",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "text/csv",
  "text/plain",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/octet-stream",
  "application/zip",
  "application/x-zip-compressed",
  "image/vnd.dwg",
  "image/x-dwg",
  "application/dwg",
  "application/x-dwg",
  "application/acad",
  "application/x-acad",
  "application/x-autocad",
  "application/autocad_dwg",
  "drawing/dwg",
  "application/dxf",
  "application/x-dxf",
  "image/vnd.dxf",
  "image/x-dxf",
  "drawing/dxf",
  "application/step",
  "model/step",
  "application/stp",
  "application/iges",
  "model/iges",
];
const ALLOWED_EXT = new Set([
  "pdf", "png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "svg",
  "xlsx", "xls", "csv", "txt", "doc", "docx",
  "dwg", "dxf", "step", "stp", "igs", "iges", "sldprt", "sldasm", "zip",
]);
const CAD_RAW_EXT = new Set([
  "dwg", "dxf", "step", "stp", "igs", "iges", "sldprt", "sldasm", "pdf", "zip", "svg", "tif", "tiff", "bmp",
]);
const RASTER_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const MAX_BYTES = 25 * 1024 * 1024;

if (isCloudinaryConfigured()) {
  cloudinary.config({
    cloud_name: env.cloudinary.cloudName,
    api_key: env.cloudinary.apiKey,
    api_secret: env.cloudinary.apiSecret,
    secure: true,
  });
} else {
  logger.warn(
    allowNonCloudUploads() ? "Cloudinary credentials missing — explicit non-production local file driver." : "Cloudinary credentials missing — new uploads will be refused.",
  );
}

export function validateFile(file) {
  if (!file) throw badRequest("No file received");
  if (!file.size || (file.buffer && !file.buffer.length))
    throw badRequest("The selected file is empty (0 bytes). Open or re-export it, then choose the saved file again.");
  if (file.size > MAX_BYTES)
    throw badRequest(
      `File is larger than the ${MAX_BYTES / 1024 / 1024}MB limit`,
    );
  const cleanMime = String(file.mimetype || "").trim().toLowerCase().split(";")[0].trim();
  const ext = path.extname(String(file.originalname || "")).replace(/^\./, "").toLowerCase();
  const mimeAllowed = Boolean(cleanMime) && ALLOWED_MIME.includes(cleanMime);
  /* Browsers on Windows/macOS often emit empty, generic, or vendor-specific MIME strings for CAD/drawing files (.dwg/.dxf/.step/.stp/.igs). */
  const extAllowed = ALLOWED_EXT.has(ext) && (!cleanMime || cleanMime === "application/octet-stream" || CAD_RAW_EXT.has(ext));
  if (!mimeAllowed && !extAllowed)
    throw badRequest(`File type ${file.mimetype || ext || "unknown"} is not accepted`);
}

export function resourceTypeFor(mimetype = "", filename = "") {
  const cleanMime = String(mimetype || "").trim().toLowerCase().split(";")[0].trim();
  const ext = path.extname(String(filename || "")).replace(/^\./, "").toLowerCase();
  if (CAD_RAW_EXT.has(ext)) return "raw";
  if (RASTER_IMAGE_MIME.has(cleanMime)) return "image";
  if (cleanMime.startsWith("video/")) return "video";
  return "raw";
}

/* Cloudinary's errors are plain objects; say what happened instead of "the server had a problem". */
function storageError(err) {
  const why = err?.message || err?.error?.message || String(err || 'unknown error');
  const unreachable = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(why);
  /*
   * "Invalid Signature" is worth separating out. It never means the file was wrong, the folder
   * was wrong or the account is out of space — the request was signed with a key that does not
   * belong to this cloud. In practice that is one of three things, and saying so saves the
   * person reading it from checking the other two.
   */
  if (/invalid signature/i.test(why)) {
    return Object.assign(new Error(
      `File storage (Cloudinary) rejected the signature, which means CLOUDINARY_API_SECRET on the server does not match CLOUDINARY_CLOUD_NAME "${env.cloudinary.cloudName || '(unset)'}" and CLOUDINARY_API_KEY. `
      + 'Re-copy all three together from the Cloudinary console (Settings › API Keys) into the server\'s environment and redeploy — a secret from a different cloud, or one short of a character, gives exactly this. '
      + 'Open /health to see whether the three now authenticate.',
    ), { status: 502, statusCode: 502, expose: true, code: 'STORAGE_BAD_CREDENTIALS' });
  }
  return Object.assign(new Error(unreachable
    ? `File storage (Cloudinary) could not be reached: ${why}. Try again in a minute.`
    : `File storage (Cloudinary) refused the file: ${why}. Check CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET on the server.`), {
    status: 502, statusCode: 502, expose: true, code: 'STORAGE_REFUSED',
  });
}

/*
 * Do the three credentials actually work?
 *
 * Having all three set is not the same as having three that belong together, and the difference
 * only showed up when somebody tried to attach a report — by which point dispatch was blocked
 * and the message on screen was a signature hash. This asks Cloudinary directly, once, and keeps
 * the answer for /health to report. It never puts a secret in the result.
 */
let credentialCheck = null;
export function cloudinaryStatus() {
  if (!isCloudinaryConfigured()) {
    return { configured: false, verdict: allowNonCloudUploads() ? 'not configured — non-production fallback enabled' : 'not configured — new uploads blocked' };
  }
  const base = { configured: true, cloudName: env.cloudinary.cloudName, apiKeyEnds: env.cloudinary.apiKey.slice(-4) };
  if (!credentialCheck) return { ...base, verdict: 'checking…' };
  if (credentialCheck.ok) return { ...base, verdict: 'the three credentials authenticate — uploads should work' };
  /* A host that could not be reached says nothing about whether the credentials are right, and
     reporting it as a rejection would send someone to re-copy three values that were fine. */
  if (credentialCheck.unreachable) {
    return { ...base, verdict: 'could not reach Cloudinary to check — this says nothing about the credentials', error: credentialCheck.why };
  }
  return {
    ...base,
    verdict: 'REFUSED — Cloudinary does not accept these three together, so no file can be attached',
    error: credentialCheck.why,
    fix: 'Re-copy CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET together from the Cloudinary console (Settings › API Keys) and redeploy.',
  };
}

export async function verifyCloudinaryCredentials() {
  if (!isCloudinaryConfigured()) return;
  try {
    await cloudinary.api.ping();
    credentialCheck = { ok: true };
    logger.info({ cloudName: env.cloudinary.cloudName }, 'Cloudinary credentials verified');
  } catch (err) {
    const why = err?.message || err?.error?.message || String(err);
    const unreachable = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(why);
    credentialCheck = { ok: false, why, unreachable };
    if (unreachable) {
      logger.warn({ err: why }, 'Cloudinary could not be reached for the credential check — this says nothing about whether the credentials are right.');
      return;
    }
    logger.error(
      { cloudName: env.cloudinary.cloudName, err: why },
      'Cloudinary REFUSED these credentials. No file can be attached until they are fixed, and '
      + 'dispatch is blocked wherever a report is required. Re-copy CLOUDINARY_CLOUD_NAME, '
      + 'CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET together from the Cloudinary console.',
    );
  }
}

const EXT_TO_MIME = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv",
  txt: "text/plain",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  dwg: "image/vnd.dwg",
  dxf: "application/dxf",
  step: "application/octet-stream",
  stp: "application/octet-stream",
  igs: "application/octet-stream",
  iges: "application/octet-stream",
  zip: "application/zip",
};

const MIME_TO_EXT = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "text/csv": "csv",
  "text/plain": "txt",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "image/vnd.dwg": "dwg",
  "application/dxf": "dxf",
  "image/vnd.dxf": "dxf",
  "application/zip": "zip",
};

export function inferFileMeta({ originalName, mimeType, format, buffer } = {}) {
  const rawName = String(originalName || "file").replace(/[\r\n]/g, " ").trim() || "file";
  const nameExt = path.extname(rawName).replace(/^\./, "").toLowerCase();
  const fmtExt = String(format || "").replace(/^\./, "").toLowerCase();
  const cleanMime = String(mimeType || "").trim().toLowerCase().split(";")[0].trim();

  let detectedMime = "";
  let detectedExt = "";
  if (Buffer.isBuffer(buffer) && buffer.length >= 4) {
    const headStr = buffer.subarray(0, Math.min(buffer.length, 1024)).toString("latin1");
    if (headStr.includes("%PDF-")) {
      detectedMime = "application/pdf";
      detectedExt = "pdf";
    } else if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
      detectedMime = "image/png";
      detectedExt = "png";
    } else if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      detectedMime = "image/jpeg";
      detectedExt = "jpg";
    } else if (headStr.startsWith("GIF8")) {
      detectedMime = "image/gif";
      detectedExt = "gif";
    }
  }

  const ext = detectedExt || nameExt || fmtExt || MIME_TO_EXT[cleanMime] || "";
  const resolvedMime =
    detectedMime ||
    (cleanMime && cleanMime !== "application/octet-stream" && cleanMime.includes("/") ? cleanMime : "") ||
    EXT_TO_MIME[ext] ||
    "application/octet-stream";

  let filename = rawName.replace(/[\\/]+/g, "_");
  if (ext && !filename.toLowerCase().endsWith(`.${ext}`)) {
    filename = `${filename}.${ext}`;
  }
  return { ext, mimeType: resolvedMime, filename };
}

function looksLikeErrorPage(buffer, expectPdf) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return true;
  const head = buffer.subarray(0, Math.min(buffer.length, 1024)).toString("latin1");
  if (expectPdf) {
    return !head.includes("%PDF-");
  }
  const trimmed = head.trimStart().toLowerCase();
  if (trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) return true;
  return false;
}

function normalisePdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return buffer;
  const probe = buffer.subarray(0, Math.min(buffer.length, 1024)).toString("latin1");
  const idx = probe.indexOf("%PDF-");
  if (idx > 0) return buffer.subarray(idx);
  return buffer;
}

export function buildCloudinaryPublicId(originalName, mimetype) {
  const { ext } = inferFileMeta({ originalName, mimeType: mimetype });
  const base = path.basename(String(originalName || "file"), path.extname(String(originalName || "")));
  const safeStem = base
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "file";
  const suffix = crypto.randomBytes(4).toString("hex");
  const resourceType = resourceTypeFor(mimetype || "application/octet-stream", originalName);
  /*
   * Cloudinary raw uploads via upload_stream ignore use_filename and strip extensions unless
   * public_id explicitly carries the extension — which caused PDFs to be stored extensionless
   * and served as application/octet-stream (unopenable when downloaded).
   */
  if (resourceType === "raw" && ext) return `${safeStem}_${suffix}.${ext}`;
  return `${safeStem}_${suffix}`;
}

async function uploadToCloudinary(file, folder) {
  const resourceType = resourceTypeFor(file.mimetype, file.originalname);
  const publicId = buildCloudinaryPublicId(file.originalname, file.mimetype);
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        public_id: publicId,
        filename_override: file.originalname,
        resource_type: resourceType,
        overwrite: false,
      },
      (err, result) => (err ? reject(storageError(err)) : resolve(result)),
    );
    stream.end(file.buffer);
  });
}

async function uploadLocal(file, folder) {
  const dir = path.join(LOCAL_DIR, folder);
  await fs.mkdir(dir, { recursive: true });
  const id = crypto.randomUUID();
  const ext = path.extname(file.originalname) || "";
  const filename = `${id}${ext}`;
  await fs.writeFile(path.join(dir, filename), file.buffer);
  return {
    public_id: `${folder}/${id}`,
    secure_url: `/files/local/${folder}/${filename}`,
    resource_type: resourceTypeFor(file.mimetype, file.originalname),
    format: ext.replace(".", ""),
    bytes: file.size,
  };
}

/**
 * Uploads a buffer and persists only metadata + URL in Mongo.
 * The app server never keeps a permanent copy when Cloudinary is configured.
 */
export async function uploadFile({
  file,
  category: requested = "general",
  entityType,
  entityId,
  user,
  notes,
}) {
  /*
   * Normalised BEFORE anything is uploaded.
   *
   * The bytes go to Cloudinary first and the FileAsset record second, so a
   * category the enum refuses used to leave a file sitting in Cloudinary with
   * no record pointing at it — uploaded, billed for, and unreachable — while
   * the user saw a 422. An unknown label now files under `general` rather
   * than failing an upload over what folder it goes in.
   */
  const category = normaliseCategory(requested);
  validateFile(file);
  const folder = `factory-erp/${category}`;
  const configured = isCloudinaryConfigured();
  if (!configured && !allowNonCloudUploads()) throw Object.assign(new Error("Cloudinary storage is not configured. No file was saved. Contact the administrator."), { status: 503, statusCode: 503, expose: true, code: "STORAGE_NOT_CONFIGURED" });
  const result = configured ? await uploadToCloudinary(file, folder) : await uploadLocal(file, folder);
  const meta = inferFileMeta({
    originalName: file.originalname,
    mimeType: file.mimetype,
    format: result.format,
    buffer: file.buffer,
  });

  const asset = await FileAsset.create({
    publicId: result.public_id,
    secureUrl: result.secure_url,
    provider: configured ? "cloudinary" : "local",
    resourceType: result.resource_type,
    format: result.format || meta.ext || undefined,
    mimeType: meta.mimeType,
    bytes: result.bytes,
    originalName: file.originalname,
    category,
    folder,
    entityType,
    entityId,
    uploadedBy: user?._id,
    checksum: crypto.createHash("sha256").update(file.buffer).digest("hex"),
    notes,
  });

  await recordAudit({
    action: "UPLOAD",
    module: "files",
    entityType: entityType || "FileAsset",
    entityId: asset._id,
    actor: user,
    message: `Uploaded ${file.originalname} to ${folder}`,
  });

  return asset;
}

/**
 * Reads the verified bytes of a stored FileAsset (Cloudinary or local).
 *
 * For Cloudinary assets — including legacy PDFs uploaded without an extension or blocked by
 * Cloudinary's public PDF delivery policy — falls back automatically to server-signed
 * `private_download_url` / signed CDN URLs so users never receive a 401/HTML error page
 * saved as a broken `.pdf`.
 */
export async function readFileAsset(assetOrId, { fetchImpl = globalThis.fetch } = {}) {
  const asset = typeof assetOrId === "object" && assetOrId?.secureUrl
    ? assetOrId
    : await FileAsset.findById(assetOrId).lean();
  if (!asset) {
    throw Object.assign(new Error("That file is no longer on record."), { status: 404, statusCode: 404, expose: true, code: "NOT_FOUND" });
  }

  const initialMeta = inferFileMeta({
    originalName: asset.originalName,
    mimeType: asset.mimeType,
    format: asset.format,
  });
  const expectPdf = initialMeta.mimeType === "application/pdf" || initialMeta.ext === "pdf";

  if (asset.provider === "local") {
    const relative = String(asset.secureUrl || "").replace(/^\/files\/local\//, "");
    if (!relative) throw badRequest("That file has no path on record.");
    const full = path.resolve(LOCAL_DIR, decodeURIComponent(relative));
    if (!full.startsWith(LOCAL_DIR + path.sep)) {
      throw badRequest("That file path is not inside the upload directory.");
    }
    let buf;
    try {
      buf = await fs.readFile(full);
    } catch {
      throw Object.assign(new Error(`The stored file is missing from disk: ${relative}`), { status: 404, statusCode: 404, expose: true, code: "NOT_FOUND" });
    }
    const cleanBuf = expectPdf ? normalisePdfBuffer(buf) : buf;
    const meta = inferFileMeta({
      originalName: asset.originalName,
      mimeType: asset.mimeType,
      format: asset.format,
      buffer: cleanBuf,
    });
    return { buffer: cleanBuf, mimeType: meta.mimeType, filename: meta.filename, size: cleanBuf.length, asset };
  }

  /* Cloudinary delivery: try direct secureUrl first, then signed private_download_url & signed CDN fallbacks. */
  const candidates = [];
  const pushUrl = (url) => {
    if (url && !candidates.includes(url)) candidates.push(url);
  };
  pushUrl(asset.secureUrl);

  if (asset.publicId && isCloudinaryConfigured()) {
    const expiresAt = Math.floor(Date.now() / 1000) + 180;
    const primaryRt = asset.resourceType || "raw";
    const rts = primaryRt === "image" ? ["image", "raw"] : [primaryRt, "image"];
    const hasExtInId = /\.[a-z0-9]{1,8}$/i.test(asset.publicId);
    const idExt = hasExtInId ? asset.publicId.split(".").pop().toLowerCase() : "";
    const fmts = [...new Set([
      ...(primaryRt === "raw" && !hasExtInId ? [""] : []),
      initialMeta.ext,
      idExt,
      asset.format ? String(asset.format).toLowerCase() : "",
      "",
    ].filter((x) => x !== undefined && x !== null))];

    for (const rt of rts) {
      for (const deliveryType of ["upload", "authenticated"]) {
        for (const fmt of fmts) {
          try {
            pushUrl(cloudinary.utils.private_download_url(asset.publicId, fmt, {
              resource_type: rt,
              type: deliveryType,
              expires_at: expiresAt,
            }));
          } catch { /* try next candidate */ }
        }
        try {
          pushUrl(cloudinary.url(asset.publicId, {
            resource_type: rt,
            type: deliveryType,
            sign_url: true,
            secure: true,
          }));
        } catch { /* try next candidate */ }
      }
    }
  }

  let lastStatus = 0;
  let sawHtmlOrCorrupt = false;
  for (const url of candidates) {
    try {
      const res = await fetchImpl(url, {
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(30_000) : undefined,
      });
      if (!res.ok) {
        lastStatus = res.status;
        await res.body?.cancel?.().catch(() => {});
        continue;
      }
      const rawBuf = Buffer.from(await res.arrayBuffer());
      if (!rawBuf.length) continue;
      if (looksLikeErrorPage(rawBuf, expectPdf)) {
        sawHtmlOrCorrupt = true;
        continue;
      }
      const cleanBuf = expectPdf ? normalisePdfBuffer(rawBuf) : rawBuf;
      const meta = inferFileMeta({
        originalName: asset.originalName,
        mimeType: asset.mimeType,
        format: asset.format,
        buffer: cleanBuf,
      });
      return { buffer: cleanBuf, mimeType: meta.mimeType, filename: meta.filename, size: cleanBuf.length, asset };
    } catch {
      /* try next candidate */
    }
  }

  if (lastStatus === 401 || lastStatus === 403) {
    throw Object.assign(
      new Error("File storage (Cloudinary) refused to deliver the stored file. For PDFs, verify Cloudinary › Settings › Security › Allow delivery of PDF and ZIP files, or re-upload the drawing."),
      { status: 502, statusCode: 502, expose: true, code: "STORAGE_REFUSED" },
    );
  }
  if (sawHtmlOrCorrupt && expectPdf) {
    throw Object.assign(
      new Error("The stored file could not be verified as a valid PDF. Please re-upload the drawing PDF."),
      { status: 502, statusCode: 502, expose: true, code: "STORAGE_CORRUPT" },
    );
  }
  throw Object.assign(
    new Error(`Could not fetch the stored file${lastStatus ? ` (${lastStatus})` : ""}.`),
    { status: 502, statusCode: 502, expose: true, code: "STORAGE_UNAVAILABLE" },
  );
}

export async function destroyFile(assetId, user) {
  const asset = await FileAsset.findById(assetId);
  if (!asset) throw badRequest("File not found");
  if (asset.provider === "cloudinary" && isCloudinaryConfigured()) {
    await cloudinary.uploader.destroy(asset.publicId, {
      resource_type: asset.resourceType,
    });
  } else if (asset.provider === "local") {
    /* publicId carries no extension; the file on disk is named as its URL says
       (…/<id>.<ext>). Only ever inside the upload folder. */
    const rel = String(asset.secureUrl || "").replace(/^\/files\/local\//, "");
    const full = path.resolve(LOCAL_DIR, decodeURIComponent(rel));
    if (rel && full.startsWith(LOCAL_DIR + path.sep)) await fs.rm(full, { force: true }).catch(() => {});
  }
  await FileAsset.deleteOne({ _id: asset._id });
  await recordAudit({
    action: "DELETE",
    module: "files",
    entityType: "FileAsset",
    entityId: asset._id,
    actor: user,
    message: `Deleted ${asset.originalName}`,
  });
  return true;
}

/**
 * Signature for browser-direct uploads. Prefer this over proxying large CAD files
 * through the API server.
 */
export function signedUploadParams({ category: requested = "general" }) {
  const category = normaliseCategory(requested);
  if (!isCloudinaryConfigured())
    return { enabled: false, reason: "Cloudinary is not configured" };
  const timestamp = Math.round(Date.now() / 1000);
  const folder = `factory-erp/${category}`;
  const signature = cloudinary.utils.api_sign_request(
    { timestamp, folder },
    env.cloudinary.apiSecret,
  );
  return {
    enabled: true,
    timestamp,
    folder,
    signature,
    apiKey: env.cloudinary.apiKey,
    cloudName: env.cloudinary.cloudName,
  };
}

export const LOCAL_UPLOAD_DIR = LOCAL_DIR;
