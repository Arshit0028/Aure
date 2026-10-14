import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import { logger } from "../config/logger.js";

/**
 * Optional: this server also serves the built web app (frontend/dist), so one
 * host carries both. Every /api call, PDF, download and live update is then
 * same-origin — no proxy in between to cap upload sizes or drop websockets.
 *
 * Off unless WEB_DIST_DIR names a build folder holding index.html; without it
 * nothing here runs and the API behaves exactly as before.
 *
 *   /assets/*   hashed files, cached for a year (a release changes the names)
 *   any other GET outside /api, /files, /socket.io, /health → index.html,
 *               never cached, so a release reaches every browser on next load
 */

/* The web page's own policy — helmet's default (for API responses) would block the app's
   inline theme script, Google Fonts and Cloudinary images. Inline scripts are allowed by hash
   only, so nothing injected into the page can run. */
function pagePolicy(html) {
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`);
  return [
    "default-src 'self'",
    `script-src 'self' ${inline.join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://res.cloudinary.com",
    "connect-src 'self' https://api.cloudinary.com",
    "frame-src 'self' blob: data:",
    "object-src 'self' blob:",
    "worker-src 'self' blob:",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}

export function installWebApp(app, dir = process.env.WEB_DIST_DIR) {
  if (!dir) return null;
  const root = path.resolve(dir);
  const indexFile = path.join(root, "index.html");
  if (!fs.existsSync(indexFile)) {
    logger.warn({ root }, "WEB_DIST_DIR has no index.html — the web app is not served from here (build it with npm run build in frontend/)");
    return null;
  }
  const html = fs.readFileSync(indexFile, "utf8");
  const csp = pagePolicy(html);

  app.use("/assets", express.static(path.join(root, "assets"), { index: false, immutable: true, maxAge: "365d" }));
  app.use(express.static(root, {
    index: false,
    maxAge: "1h",
    setHeaders: (res, file) => {
      if (path.basename(file) === "index.html") res.set({ "Content-Security-Policy": csp, "Cache-Control": "no-cache" });
    },
  }));
  /* A missing /assets file stays a 404 (a stale tab then reloads onto the new release). */
  app.get(/^\/(?!(?:api|files|socket\.io|health|assets)(?:\/|$))/, (req, res) => {
    res.set({ "Content-Security-Policy": csp, "Cache-Control": "no-cache" });
    res.type("html").send(html);
  });
  logger.info({ root }, "serving the web app from this server");
  return { root };
}
