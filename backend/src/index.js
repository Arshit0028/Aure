import { health } from "./services/apiHealth.js";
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
  /* Ensure National Project hierarchy roles (PROJECT_SUPERVISOR / PROJECT_MANAGER) exist automatically on deploy. */
  await import("./services/ensureSystemRoles.js")
    .then((m) => m.ensureSystemRoles())
    .then((r) => {
      if (r.created?.length || r.updated?.length) {
        logger.info({ created: r.created, updated: r.updated }, "system roles synced");
      }
    })
    .catch((err) => logger.warn({ err }, "system roles: sync skipped"));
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
  /* Round 117 cache: Redis when REDIS_URL is set (optional — without it each server process keeps
     its own), and a change stream so writes from anywhere clear it. Neither can stop the start. */
  const cache = await import("./services/cache.js");
  // The local cache is already available. A ready event invalidates active
  // namespaces before using Redis. Do not hold the HTTP listener for a retry.
  void cache.connectRedis().catch(() => null);
  cache.watchChanges().catch(() => {});
  const server = app.listen(env.port, () =>
    logger.info(`Factory ERP API listening on http://localhost:${env.port}`),
  );
  /* Idle keep-alive connections outlive the host's proxy (Render, Nginx: ~60 s), so the proxy never
     reuses a socket this server has just closed — the cause of random 502s under load. */
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  /* Round 118: uploads now come straight here (no forwarding host in between). Node gives a request
     5 minutes to arrive in full by default — a large workbook on a slow line could be cut off.
     30 minutes, the same as the browser allows a direct request. How long the answer takes was
     never limited. */
  server.requestTimeout = Number(process.env.REQUEST_RECEIVE_TIMEOUT_MS || 30 * 60_000);

  /*
   * Indexes the screens' queries need — AFTER the server is listening, and never awaited.
   *
   * This used to run before listen(). Creating an index is a round trip that only returns when
   * the build has finished, so on a hosted database that held the whole service down on every
   * start: a few seconds when the indexes already exist, and minutes on the first deploy, while
   * each one is built over real data in turn. The host sees a service that will not come up.
   *
   * It is work the server can do while it is already answering, so that is when it does it, a
   * few seconds in so it is not competing with the first requests of a fresh deploy.
   */
  setTimeout(() => {
    import("./models/performanceIndexes.js")
      .then((m) => m.ensurePerformanceIndexes())
      .then((r) => {
        if (r.made.length || r.have.length) logger.info({ created: r.made.length, alreadyThere: r.have.length, ms: r.ms }, "performance indexes checked");
        if (r.failed.length) logger.warn({ failed: r.failed.slice(0, 5) }, "some performance indexes were not created");
      })
      .catch((err) => logger.warn({ err }, "performance indexes: check skipped"));
  }, 8_000).unref();

  /*
   * Panel BOQ sheets out of the sales orders (round 117): an order punched from a BOQ before this
   * carries every panel's sheet inside its lines (~880 KB for 64 panels), and every screen that
   * reads the order reads all of it. Each is copied to its own document, read back, compared, and
   * only then taken off the line; nothing is lost if it stops half way, and the next start carries
   * on. A few seconds in, like the indexes. PANEL_SHEET_RELOCATE=off leaves them where they are
   * (they are read from either place).
   */
  /* Round 119: a biometric daily snapshot published but not yet copied for the HR screens (a restart
     half way) is finished now. Nothing happens without BIOMETRIC_SOURCE_ID. */
  if (process.env.BIOMETRIC_SOURCE_ID) {
    setTimeout(() => {
      import("./services/biometric/store.js")
        .then((m) => m.materialize(process.env.BIOMETRIC_SOURCE_ID, { log: (msg) => logger.info(msg) }))
        .catch((err) => logger.warn({ err: err?.message }, "biometric: daily snapshot copy skipped"));
    }, 12_000).unref();
  }

  if (String(process.env.PANEL_SHEET_RELOCATE || "on").toLowerCase() !== "off") {
    setTimeout(() => {
      import("./services/orderPanelSheets.js")
        .then((m) => m.relocateInline({ log: (msg) => logger.info(msg) }))
        .then((r) => { if (r.sheets || r.skipped) logger.info(r, "panel sheets moved out of the sales orders"); })
        .catch((err) => logger.warn({ err }, "panel sheets: move skipped — they stay on the order lines and are read from there"));
    }, 10_000).unref();
  }

  /*
   * Ask Cloudinary whether the three credentials actually work together, rather than only
   * whether all three are set. They can all be present and still be refused — a secret from
   * another cloud, or one that picked up a trailing space when it was pasted into the hosting
   * dashboard — and the first anyone knew of it was a quality engineer being shown a signature
   * hash while dispatch sat blocked behind a missing report. One request at startup, the answer
   * in the log and on /health.
   */
  import("./services/fileService.js")
    .then((m) => m.verifyCloudinaryCredentials())
    .catch((err) => logger.warn({ err }, "Cloudinary credential check skipped"));

  /* Follow-up reminders, every five minutes (each reminder is claimed once, so several
     processes are safe). The calendar screens also send any that are due when they load. */
  import("./services/followUps.js").then((m) => m.startReminderTimer()).catch((err) => logger.warn({ err }, "follow-up reminders not started"));
  /* Overdue returnable gate passes: Store and Accounts reminded at the configured interval. */
  import("./services/gatePassReminders.js").then((m) => m.startGatePassReminderTimer()).catch((err) => logger.warn({ err }, "gate pass reminders not started"));
  /* Shipments waiting on a desk (invoice, packing, clearance, gate, POD): that desk reminded, then management. DISPATCH_REMINDERS=off stops it. */
  import("./services/shipmentProcess.js").then((m) => m.startDispatchReminderTimer()).catch((err) => logger.warn({ err }, "dispatch step reminders not started"));
  /* Every open order's current step, sales to dispatch: its desk reminded, then management. ORDER_REMINDERS=off stops it. */
  import("./services/orderAutomation.js").then((m) => m.startOrderAutomationTimer()).catch((err) => logger.warn({ err }, "order step reminders not started"));

  import("./services/inquirySla.js").then(m => m.startInquiryReminderTimer()).catch(err => logger.warn({ err }, "inquiry SLA reminders not started"));

  import("./services/warrantyRegister.js").then(m=>m.startWarrantyReminderTimer()).catch(err=>logger.warn({err},"warranty reminders not started"));
  import("./modules/projects/bgReminders.js").then(m=>m.startProjectBgReminderTimer()).catch(err=>logger.warn({err},"project BG reminders not started"));
  import("./modules/finance/reminderEngine.js").then(m=>m.startFinanceReminderTimer()).catch(err=>logger.warn({err},"finance portal reminders not started"));
  /* Live updates. Optional: if it cannot start, the ERP runs exactly as before. */
  await attachRealtime(server, { origins: String(env.clientOrigin || "").split(",").map((s) => s.trim()).filter(Boolean) })
    .catch((err) => logger.warn({ err }, "realtime channel not started — screens fall back to polling"));

  const shutdown = (signal) => {
    logger.info({ signal }, "shutting down");
    health.drain();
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

