import { normaliseCategory } from "../models/file.js";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import { env, isCloudinaryConfigured } from "../config/env.js";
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
    "Cloudinary credentials missing — falling back to the local file driver (.local-uploads). Not for production.",
  );
}

export function validateFile(file) {
  if (!file) throw badRequest("No file received");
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
  return Object.assign(new Error(unreachable
    ? `File storage (Cloudinary) could not be reached: ${why}. Try again in a minute.`
    : `File storage (Cloudinary) refused the file: ${why}. Check CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET on the server.`), {
    status: 502, statusCode: 502, expose: true, code: 'STORAGE_REFUSED',
  });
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
  const result = isCloudinaryConfigured()
    ? await uploadToCloudinary(file, folder)
    : await uploadLocal(file, folder);

  const asset = await FileAsset.create({
    publicId: result.public_id,
    secureUrl: result.secure_url,
    provider: isCloudinaryConfigured() ? "cloudinary" : "local",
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
