import mongoose from "mongoose";
import { createApp } from "./app.js";
import { connectDb, supportsTransactions } from "./config/db.js";
import { env, assertProductionSecrets } from "./config/env.js";
import { logger } from "./config/logger.js";
import { attachRealtime } from "./services/realtime.js";

async function start() {
  /*
    Before anything else. A production process that signs tokens with the
    committed development secret is not degraded, it is compromised, and it will
    not tell you so on its own — every request works exactly as normal.
  */
  assertProductionSecrets();

  await connectDb();
  /* A database with no logins is almost always the wrong one (data not copied yet, or a
     different database name) — say so before anyone is tempted to seed over it. */
  const logins = await mongoose.connection.db.collection("users").estimatedDocumentCount().catch(() => null);
  if (logins === 0) {
    logger.warn(`Database "${mongoose.connection.name}" has no users. If your data is elsewhere, copy it first (backend/scripts/migrate-to-atlas.sh) — do not run the seed on a live company database.`);
  }
  /* Quotation terms templates: unique per (code, version) so a template can be revised. */
  await import("./services/quotationTerms.js")
    .then((m) => m.ensureTemplateIndexes())
    .then((r) => { if (r.dropped) logger.info({ dropped: r.dropped }, "terms templates: unique index moved to (code, version)"); })
    .catch((err) => logger.warn({ err }, "terms templates: index check skipped"));
  /* Read-only views item_master / product_master on `items`, so the database shows the two masters apart. */
  await import("./services/catalogues.js")
    .then((m) => m.ensureCatalogueViews(mongoose.connection.db, { warn: (msg) => logger.warn(msg) }))
    .then((done) => { if (done.length) logger.info({ views: done }, "master views ready"); })
    .catch((err) => logger.warn({ err }, "master views: check skipped"));
  /* Indexes the screens' queries need (round 72). Built in the background: the server answers
     while they build, so a first start on a large database is not held up. */
  await import("./models/performanceIndexes.js")
    .then((m) => m.ensurePerformanceIndexes())
    .then((r) => {
      if (r.made.length) logger.info({ count: r.made.length, alreadyCovered: r.have.length }, "performance indexes ready");
      if (r.failed.length) logger.warn({ failed: r.failed.slice(0, 5) }, "some performance indexes were not created");
    })
    .catch((err) => logger.warn({ err }, "performance indexes: check skipped"));
  const txn = await supportsTransactions();
  if (!txn) {
    logger.warn(
      "MongoDB is not running as a replica set — multi-document transactions are disabled. Use docker-compose for a transactional dev database.",
    );
  }
  const app = createApp();
  const server = app.listen(env.port, () =>
    logger.info(`Factory ERP API listening on http://localhost:${env.port}`),
  );
  /* Idle keep-alive connections outlive the host's proxy (Render, Nginx: ~60 s), so the proxy never
     reuses a socket this server has just closed — the cause of random 502s under load. */
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  /* Follow-up reminders, every five minutes (each reminder is claimed once, so several
     processes are safe). The calendar screens also send any that are due when they load. */
  import("./services/followUps.js").then((m) => m.startReminderTimer()).catch((err) => logger.warn({ err }, "follow-up reminders not started"));
  /* Overdue returnable gate passes: Store and Accounts reminded at the configured interval. */
  import("./services/gatePassReminders.js").then((m) => m.startGatePassReminderTimer()).catch((err) => logger.warn({ err }, "gate pass reminders not started"));

  /* Live updates. Optional: if it cannot start, the ERP runs exactly as before. */
  await attachRealtime(server, { origins: String(env.clientOrigin || "").split(",").map((s) => s.trim()).filter(Boolean) })
    .catch((err) => logger.warn({ err }, "realtime channel not started — screens fall back to polling"));

  const shutdown = (signal) => {
    logger.info({ signal }, "shutting down");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start().catch((err) => {
  logger.error({ err }, "failed to start");
  process.exit(1);
});
