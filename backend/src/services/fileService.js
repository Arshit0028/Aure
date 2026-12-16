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
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "text/csv",
  "text/plain",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/octet-stream",
  "image/vnd.dwg",
  "application/dxf",
  "image/vnd.dxf",
];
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
  if (!ALLOWED_MIME.includes(file.mimetype))
    throw badRequest(`File type ${file.mimetype} is not accepted`);
}

function resourceTypeFor(mimetype) {
  if (mimetype.startsWith("image/")) return "image";
  if (mimetype.startsWith("video/")) return "video";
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

async function uploadToCloudinary(file, folder) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: resourceTypeFor(file.mimetype),
        use_filename: true,
        unique_filename: true,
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
    resource_type: resourceTypeFor(file.mimetype),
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

  const asset = await FileAsset.create({
    publicId: result.public_id,
    secureUrl: result.secure_url,
    provider: configured ? "cloudinary" : "local",
    resourceType: result.resource_type,
    format: result.format,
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
