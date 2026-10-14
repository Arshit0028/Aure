/**
 * Before moving to a hosted server: which records still point at files kept on
 * THIS machine's disk (backend/.local-uploads, served as /files/local/…)?
 *
 *   cd backend && node scripts/check-local-files.mjs
 *
 * A hosted server (Render) does not have this disk, so those files would stop
 * opening after the move. Uploads made since Cloudinary was connected live in
 * Cloudinary and are not listed. Read-only: it changes nothing.
 */
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import "dotenv/config";

const uri = process.env.MONGO_URI || "mongodb://localhost:27017/factory_erp";
const dir = path.resolve(process.cwd(), ".local-uploads");
const PREFIX = "/files/local/";

function collect(value, out) {
  if (typeof value === "string") { if (value.startsWith(PREFIX)) out.push(value); return; }
  if (Array.isArray(value)) { for (const v of value) collect(v, out); return; }
  if (value && typeof value === "object" && !(value instanceof mongoose.mongo.ObjectId) && !(value instanceof Date)) {
    for (const v of Object.values(value)) collect(v, out);
  }
}

const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 15000 }).asPromise();
let records = 0;
let files = 0;
let missing = 0;
try {
  for (const { name } of await conn.db.listCollections({}, { nameOnly: true }).toArray()) {
    if (name.startsWith("system.")) continue;
    let hits = 0;
    const urls = new Set();
    for await (const doc of conn.db.collection(name).find({})) {
      const found = [];
      collect(doc, found);
      if (found.length) { hits += 1; found.forEach((u) => urls.add(u)); }
    }
    if (!hits) continue;
    const absent = [...urls].filter((u) => !fs.existsSync(path.join(dir, decodeURIComponent(u.slice(PREFIX.length)))));
    console.log(`${name.padEnd(36)} ${String(hits).padStart(6)} record(s)  ${String(urls.size).padStart(6)} file(s)${absent.length ? `  (${absent.length} already missing on this disk)` : ""}`);
    records += hits;
    files += urls.size;
    missing += absent.length;
  }
} finally {
  await conn.close();
}

if (!records) {
  console.log("✔ No record points at a file on this machine's disk — nothing to move before going hosted.");
} else {
  console.log(`\n${records} record(s) point at ${files} file(s) in ${dir}${missing ? ` (${missing} not found there)` : ""}.`);
  console.log("These must move to Cloudinary before the switch, or they stop opening on the hosted server (see DEPLOYMENT.md › Files).");
}
