import mongoose from "mongoose";
import { makeSchema, model } from "./base.js";

const { Schema } = mongoose;

/*
 * Where a file belongs.
 *
 * Widened. Sales, BOM extraction and the stock imports were written against
 * categories this list never had — quotations, proforma, boms, imports — and
 * every one of those uploads was refused by the enum. Nothing noticed while
 * the storage adapter was broken, because nothing reached this far; once it
 * was fixed, each of them started failing validation instead.
 */
export const FILE_CATEGORIES = [
  "invoices",
  "vendor-bills",
  "grn",
  "designs",
  "work-orders",
  "qc",
  "maintenance",
  "dispatch",
  "users",
  "expenses",
  "general",
  "quotations",
  "proforma",
  "boms",
  "imports",
  "sales",
];

/*
 * The names callers actually use, mapped onto the canonical ones.
 *
 * `design` and `quality` read naturally at a call site and were passed by the
 * work-order design upload and the PDI upload — but the list says `designs`
 * and `qc`. Aliasing here rather than renaming the enum keeps existing assets
 * in their existing Cloudinary folders.
 */
export const CATEGORY_ALIASES = {
  design: "designs",
  drawing: "designs",
  drawings: "designs",
  quality: "qc",
  inspection: "qc",
  inspections: "qc",
  quotation: "quotations",
  bom: "boms",
  import: "imports",
  workorder: "work-orders",
  "work-order": "work-orders",
};

/** A category the enum will accept, whatever the caller called it. */
export function normaliseCategory(value) {
  const raw = String(value || "general")
    .trim()
    .toLowerCase();
  const mapped = CATEGORY_ALIASES[raw] || raw;
  return FILE_CATEGORIES.includes(mapped) ? mapped : "general";
}

export const FileAsset = model(
  "FileAsset",
  makeSchema({
    publicId: { type: String, index: true },
    secureUrl: { type: String, required: true },
    provider: {
      type: String,
      enum: ["cloudinary", "local"],
      default: "cloudinary",
    },
    resourceType: { type: String, default: "raw" },
    format: String,
    mimeType: String,
    bytes: Number,
    originalName: String,
    category: {
      type: String,
      enum: FILE_CATEGORIES,
      default: "general",
      index: true,
    },
    folder: String,
    entityType: { type: String, index: true },
    entityId: { type: Schema.Types.ObjectId, index: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: "User" },
    checksum: String,
    notes: String,
  }),
);
