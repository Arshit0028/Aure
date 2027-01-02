/*
 * MUST stay the first import. It registers the plant-scope Mongoose plugin,
 * and global plugins apply only to models compiled after registration — the
 * models are compiled by imports further down this file.
 */
import { plantContext, scopedModels } from "./tenancy/plantScope.js";
/* Second, for the same reason: every model gets the cache's write hooks as it compiles. */
import "./services/cache.js";
import express from "express";
import { createHash } from "node:crypto";
import { health, installProbes } from "./services/apiHealth.js";
import helmet from "helmet";
import compression from "compression";
import { perfTiming } from "./services/perf.js";
import { directAddress } from "./services/directAddress.js";
import { createBiometricRouter } from "./modules/biometric/routes.js";
import cors from "cors";
import pinoHttp from "pino-http";
import crypto from "node:crypto";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { apiRouter } from "./modules/index.js";
import { sealedSecrets } from "./services/passwordSeal.js";
import documentVerifyRouter from "./modules/documentVerify/routes.js";
import deliveryChallansRouter from "./modules/deliveryChallans/routes.js";
import { apiLimiter } from "./middleware/rateLimit.js";
import { authenticate } from "./middleware/auth.js";
import { coverageSentinel } from "./middleware/authz.js";
import {
  corsOriginPolicy,
  sanitizeRequest,
  requireSafeContentType,
  noStore,
  authLimiter,
  writeLimiter,
} from "./middleware/security.js";
import installSalesV2 from "./salesV2.install.js";
import { installDocumentCentre } from "./modules/billing/install.js";
import { installShopfloor } from "./modules/shopfloor/install.js";
import plantAccessRouter from "./modules/plantAccess/routes.js";
import woCostingRouter from "./modules/woCosting/routes.js";
import o2cRouter from "./modules/o2c/routes.js";
import { installOrderFlow } from "./modules/orderFlow/routes.js";
import { comparisonsRouter } from "./modules/comparisons/routes.js";
import salesInvoicesRouter from "./modules/salesInvoices/routes.js";
import quotationAnnexuresRouter from "./modules/quotationAnnexures/routes.js";
import { installSalesLifecycle } from "./modules/salesLifecycle/install.js";
import { installProductCatalog } from "./modules/productCatalog/install.js";
import { installCosting } from "./modules/costing/install.js";
import { installBomEngineering } from "./modules/bomEngineering/install.js";
import { installProcurementControl } from "./modules/procurement/install.js";
import { installBusinessDocuments } from "./modules/businessDocuments/install.js";
import { productMediaRouter, mediaFileRouter } from "./modules/productMedia/routes.js";
import designLibraryRouter from "./modules/designLibrary/routes.js";
import nationalProjectsRouter from "./modules/projects/routes.js";
import financePortalRouter from "./modules/finance/routes.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { isCloudinaryConfigured, isOpenAIConfigured, isAnthropicConfigured, isGroqConfigured } from "./config/env.js";
import { cloudinaryStatus } from "./services/fileService.js";
import { installWebApp } from "./web/serveWebApp.js";
import { localFiles } from "./modules/files/routes.js";
import { config as googleConfig } from "./services/google/oauth.js";

/**
 * Mail (round 121): the ERP has no mailbox of its own. A document mail leaves from the
 * sender's own Gmail, so mail works only when Google sign-in is set up with Gmail sending
 * on; automatic notifications are the bell and the phone push, never a mail. Reported on
 * /health so that state is visible rather than inferred.
 */
const mailState = () => {
  const g = googleConfig();
  return g.enabled && g.gmailSend ? "per-user-gmail" : "off";
};

/* Request ids arrive from outside; accept only something that looks like one,
   so a client cannot inject newlines or a megabyte of text into every log line. */
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export function createApp() {
  const app = express();

  /* ----------------------------------------------------------------------------
     Transport and headers
     ------------------------------------------------------------------------- */
  /* Proxy hops in front of the API: 1 behind Render / Nginx; 2 when the web app's host
     (e.g. Vercel's /api rewrite) forwards to it. With too few, every user shares the proxy's
     IP and the sign-in rate limit locks the whole plant out together. */
  app.set("trust proxy", Math.max(0, Math.min(5, Number(process.env.TRUST_PROXY ?? 1) || 0)));
  app.disable("x-powered-by");
  /* API responses are never cached (noStore), so hashing every body for an ETag is pure CPU. */
  app.set("etag", false);

  /*
    helmet: HSTS, nosniff, frame-deny, no-referrer and a strict CSP for anything
    this server renders. Cross-origin resource policy is relaxed because the
    company logo and signature are served from here and drawn by the client on
    another origin in development.
  */
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
      referrerPolicy: { policy: "no-referrer" },
    }),
  );

  app.use(
    cors({
      origin: corsOriginPolicy(env.clientOrigin.split(",")),
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      /* X-Plant: the working plant the client sends on every request once one is picked. */
      allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Request-Id", "X-Plant"],
      maxAge: 600,
      /*
        A browser hands JavaScript only a handful of response headers unless the
        server names the rest here. Everything below is read by the client:

        - Idempotent-Replay   tells the UI a POST was a replay, not a new write.
        - Content-Disposition carries the filename for generated PDFs. Without
          it the purchase-order download silently saves as
          "purchase-order-<mongo id>.pdf" instead of "PO-2026-00042.pdf" — and
          silently is the problem. It works in development, because the Vite
          proxy makes the API same-origin and CORS never applies, so the fault
          only appears once the API is deployed on its own host.
        - X-Request-Id        lets a user quote the id from a failed request.
        - RateLimit-*         lets the UI say "wait N seconds" instead of guessing.
      */
      exposedHeaders: [
        "Idempotent-Replay",
        "Content-Disposition",
        "Content-Length",
        "X-Request-Id",
        "Retry-After",
        "RateLimit-Limit",
        "RateLimit-Remaining",
        "RateLimit-Reset",
      ],
    }),
  );

  /*
   * Compressed responses. Lists and reports are repetitive JSON and shrink to a fraction of
   * themselves: measured on a loaded database, the receivables desk is 616 kB and 39 kB
   * compressed. That is 577 kB saved for 2.6 ms of CPU, so it stays on by default — on a plant
   * network, or a phone on mobile data, the transfer costs far more than the CPU ever does.
   * COMPRESSION=off only where the host's edge is known to compress on the app's behalf; an edge
   * that does passes an already-compressed body through untouched, so leaving this on is the
   * safe way round.
   */
  if (String(process.env.COMPRESSION || "on").toLowerCase() !== "off") {
    app.use(compression({ level: 5, threshold: 1024 }));
  }

  /* ----------------------------------------------------------------------------
     Body parsing — bounded, and scrubbed before anything reads it
     ------------------------------------------------------------------------- */
  app.use(express.json({ limit: "2mb", strict: true }));
  app.use(express.urlencoded({ extended: true, limit: "2mb", parameterLimit: 200 }));

  app.use((req, res, next) => {
    const incoming = req.headers["x-request-id"];
    req.id = typeof incoming === "string" && REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
    res.setHeader("X-Request-Id", req.id);
    req.startedAt = Date.now();
    next();
  });
  /*
    Plant isolation: opens the per-request context the plant-scope plugin reads.
    Before every router, so every query any route makes is scoped to the plants
    the signed-in user may see (see tenancy/plantScope.js).
  */
  app.use(plantContext);
  /* What each request costs — time, database queries, CPU — as a Server-Timing header, per-route
     figures and a slow-request log (services/perf.js, Setup › Performance). */
  app.use(perfTiming);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.id,
      autoLogging: { ignore: (req) => req.url === "/health" || req.url.startsWith("/health/") || req.url.startsWith("/assets/") },
      /* REQUEST_LOG=problems keeps the log to what needs a look (errors, refusals, anything
         slower than a second) — at plant scale a line per request costs CPU and buries them. */
      customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        if (process.env.REQUEST_LOG === "problems" && Date.now() - (req.startedAt || 0) < 1000) return "silent";
        return "info";
      },
      /* Credentials never reach the log file. */
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "res.headers['set-cookie']"],
        censor: "[redacted]",
      },
    }),
  );

  /* Local-driver files are stored as /files/local/… — the address they are linked by — as well as
     /api/files/local/…; same hardened, read-only static handler. Cloudinary files never come here. */
  app.use("/files/local", localFiles);

  /*
   * /health is the first place to look when the app feels slow, so it says the two things that
   * decide that: how long a round trip to the database takes from this server, and whether
   * responses are being compressed. Both are invisible otherwise, and both have been guessed at.
   */
  installProbes(app);
  app.get("/health", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const db = await health.database();
    const { configured, verdict } = cloudinaryStatus();
    const {brandAsset}=await import("./services/pdf/officialBrand.js");
    const ms = Number(db?.pingMs ?? db?.roundTripMs ?? NaN);
    res.json({
      data: {
        status: db.state === "connected" ? "ok" : "degraded",
        uptime: Math.round(process.uptime()),
        release: { commit: process.env.RENDER_GIT_COMMIT || null, pdfLayout: "nemr-classic-20", officialHeader: Boolean(brandAsset("header")), watermarkLogo: Boolean(brandAsset("logo")) },
        database: db,
        /* What a round trip to the database costs from here. Everything a screen does is some
           number of these, so if this is high nothing else will feel quick. */
        databaseLatency: Number.isFinite(ms)
          ? {
            roundTripMs: ms,
            verdict: ms < 10 ? "same region — good"
              : ms < 40 ? "near — acceptable"
                : ms < 100 ? "far — every screen pays this several times over"
                  : "very far — this is the main reason the app feels slow",
          }
          : null,
        compression: {
          enabled: String(process.env.COMPRESSION || "on").toLowerCase() !== "off",
          setting: process.env.COMPRESSION || "(not set — defaults to on)",
          note: "Responses are compressed when the browser asks for it. Confirm with: curl -s -D - -o /dev/null -H 'Accept-Encoding: gzip' <this-url>/api/health | grep -i content-encoding",
        },
        /*
         * Not "is it set" but "does it work". Three credentials can all be present and still be
         * refused together — a secret from another cloud, or one that picked up a space when it
         * was pasted — and until now the only way to find that out was for somebody to try
         * attaching a report and be told the signature was invalid, with dispatch blocked behind
         * it. This says so outright, before anyone needs it.
         */
        fileStorage: { configured, verdict },
        integrations: {
          cloudinary: isCloudinaryConfigured()
            ? "configured"
            : "local-fallback",
          openai: isOpenAIConfigured() ? "configured" : "offline-mode",
          claude: isAnthropicConfigured() ? "configured" : "offline-mode",
          groq: isGroqConfigured() ? "configured" : "offline-mode",
          /* "per-user-gmail": each person sends from their own Gmail once an administrator has
             verified their address. "off": nobody can send mail (Google is not set up). */
          mail: mailState(),
        },
      },
      meta: null,
      error: null,
    });
  });

  /* ----------------------------------------------------------------------------
     Request hygiene for everything under /api

     - sanitizeRequest       strips $-operators and prototype keys (NoSQL
                             injection, prototype pollution).
     - requireSafeContentType rejects text/plain and form posts, which is how a
                             cross-site form would ride a signed-in session.
                             The customer portal is allowed urlencoded in case
                             a decision is ever submitted as a plain form.
     - noStore               no browser or proxy caches an API response.
     - authLimiter           failed sign-ins per account from an address, 20 per 15 minutes.
     ------------------------------------------------------------------------- */
  app.use("/api", sanitizeRequest());
  app.use("/api", requireSafeContentType({ allowUrlencodedPaths: ["/sales/portal", "/sales/public"] }));
  app.use("/api", noStore);
  /* Failed sign-ins and wrong current passwords, per account (refresh and logout are not guessable). */
  app.use("/api/auth", (req, res, next) => (req.method === "POST" && /^\/(login|change-password)\/?$/.test(req.path) ? authLimiter(req, res, next) : next()));
  /* Passwords arrive sealed from the browser (services/passwordSeal.js): opened here, before any
     route reads them — the User ID lookup, the login check, change-password and the admin user form. */
  app.use("/api/auth/login", sealedSecrets({ purpose: "login", fields: ["password"] }));
  app.use("/api/auth/change-password", sealedSecrets({ purpose: "change-password", fields: ["currentPassword", "newPassword"] }));
  app.use("/api/admin/users", sealedSecrets({ purpose: "user-password", fields: ["password"] }));

  /*
   * Where this server can be reached directly (round 118). When the web app is on another host
   * that forwards /api here (Vercel), that forwarding ends any request at 120 s and cannot carry
   * WebSockets. The browser asks this once and sends saves, uploads and the live channel straight
   * here instead. PUBLIC_API_URL names the address; on Render, RENDER_EXTERNAL_URL is used by
   * itself. DIRECT_API=off keeps everything on the forwarding host. Public: it is the address the
   * web host already forwards to.
   */
  /* Round 119: the OnTime biometric bridge delivers here, with its own token — before the general
     request limits, because the first sync sends the whole punch history in one go. */
  app.use("/api/biometric", createBiometricRouter());

  app.get("/api/meta/direct", (req, res) => {
    // Only the public host address may be revalidated. User data retains no-store.
    const body = { data: { url: directAddress() }, meta: null, error: null };
    const etag = createHash("sha256").update(JSON.stringify(body)).digest("base64url");
    res.removeHeader("Pragma");
    res.set({ "Cache-Control": "private, max-age=60, must-revalidate", ETag: `W/"${etag}"` });
    res.json(body);
  });

  /* ---------------------------------------------------------------------------
     Sales module v2.

     Placement is load-bearing and worth spelling out:

     - AFTER express.json(), or every POST body arrives undefined.
     - AFTER the request-id and logger middleware, so sales requests appear in
       the logs like everything else.
     - AFTER the sanitiser, so its bodies are scrubbed like every other body.
     - BEFORE the /api rate limiter. The tracking pixel fires once per email
       open from the customer's mail client, and a customer forwarding a
       quotation round an office could trip a shared-IP limit and silently lose
       open tracking. It is a 43-byte GIF; it does not need throttling.
     - BEFORE apiRouter. Express falls through a non-matching router, so v2
       claims the /api/sales paths it knows and anything else drops into your
       existing apiRouter untouched.
     - BEFORE notFoundHandler, or nothing here is ever reached.

     The call itself mounts two routers: the public one (tracking + the customer
     decision page) with no auth, and everything else behind `authenticate`.
     -------------------------------------------------------------------------- */
  /*
    Sales order lifecycle: after any successful change to an order, its work
    orders or its invoices, the order's state is re-derived from the facts.
    Pass-through listeners — mounted before every router they observe.
  */
  installSalesLifecycle(app);
  // Shared by legacy links, shop-floor booking and the production desk.
  const guardWrite = (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    return authenticate(req, res, error => {
      if (error) return next(error);
      import('./middleware/designHandover.js')
        .then(({ checkWrite }) => checkWrite(req))
        .then(() => next(), next);
    });
  };
  app.use([
    '/api/production/work-orders/:woId', '/api/workflow/work-orders/:woId',
    '/api/shopfloor/work-orders/:woId', '/api/bom-engineering/work-orders/:woId',
    '/api/workflow/orders/:soId', '/api/production/material-issues',
    '/api/production/entries', '/api/production/work-orders',
  ], guardWrite);

  /*
    Business documents — customer POs and client files on leads and orders
    (/api/business-documents), and the rule that an order cannot be confirmed
    without a PO or LOI on file. Before the sales and workflow routers.
  */
  installBusinessDocuments(app);

  /*
    Procure-to-pay control (/api/procurement): receipts checked against the PO,
    incoming QC before stock, short-close, three-way invoice match. Its checks
    sit in front of the /api/store and /api/purchase routes, so it goes here.
  */
  /* Purchase › Comparison sheets (/api/procurement/comparisons): Excel comparative sheets → suppliers,
     Item Master items, award approval and the purchase order. Before the procurement router. */
  app.use("/api/procurement/comparisons", comparisonsRouter);
  installProcurementControl(app);

  /* Product picker for quotations: cascading filters over the Product Master. */
  installProductCatalog(app);

  /* Costing & pricing (/api/costing): requests from sales, cost sheets, floor prices, price history. */
  installCosting(app);

  /* BOMs: create / edit standard BOMs, work-order BOM changes, profit per work order (admin + finance). */
  installBomEngineering(app);

  /*
    Product media files — read by <img> tags and PDF renderers, which cannot
    send a bearer token. Before the API rate limiter: a product list page loads
    a thumbnail per row and must not trip a shared-IP limit.
  */
  app.use("/api/media", mediaFileRouter);

  /*
    Sales invoices — BEFORE sales v2, which owns /api/sales/* and has no
    invoices route. Rate-limited like every other API route; each handler
    carries its own permission guard.
  */
  app.use("/api/sales/invoices", apiLimiter, writeLimiter, salesInvoicesRouter);

  /* Quotation annexures (PDF / Excel printed into the quotation) — also before sales v2. */
  app.use("/api/sales/quotations/:id/annexures", apiLimiter, writeLimiter, quotationAnnexuresRouter);

  installSalesV2(app, { authenticate, basePath: "/api/sales" });

  /*
     Coverage sentinel.

     Express has no hook that runs after a handler and can still change the
     outcome, so this cannot block an unguarded route, and pretending otherwise
     would be worse than not having it at all. What it does is make the gap
     impossible to miss: any mutating request that returned 2xx without an
     authorization decision having been recorded on `req.authz` is logged at
     error level with the route named, and in a non-production process it also
     prints the fix to the console.

     The point is the new route nobody guarded, three months from now, when the
     person adding it has forgotten that guards are not optional here.
  */
  app.use("/api", coverageSentinel);

  /* General request budget, then a tighter one for writes. */
  app.use("/api", apiLimiter, writeLimiter);

  /*
     Document centre — /api/billing (WO → finished goods → tax invoice → PDF)
     and /api/settings (company settings, brand assets, terms library).

     After the sentinel and limiters so it is covered by both, and before
     apiRouter so its paths are claimed first; anything it does not match falls
     through to apiRouter unchanged.
  */
  installDocumentCentre(app);

  /*
     Shop floor — /api/shopfloor (book production from the work order) and the
     completion rule in front of POST /api/production/work-orders/:id/complete:
     a work order completes at its full quantity, or is short-closed with a
     reason by a production manager. Must sit before apiRouter so the rule runs
     before the existing completion handler.
  */
  installShopfloor(app);

  /* Work-order cost: purchase states material rates, costing the other costs (/api/wo-costing). */
  app.use("/api/wo-costing", woCostingRouter);

  /* Order-to-cash control tower (/api/o2c): read-only — the SO journey, board and consolidated view. */
  app.use("/api/o2c", o2cRouter);

  /* Each department's own work on a sales order, at its own path: Sales (/api/sales/order-flow),
     Design (/api/design/orders), Production (/api/production/handovers), Quality, Dispatch and
     Accounts (receivables). Before apiRouter so these paths are claimed first (services/o2c). */
  installOrderFlow(app);

  /* Plant access — which plants each user may see (Setup › Access). */
  app.use("/api/plant-access", plantAccessRouter);

  /* Verify document: is this PDF exactly what the ERP issued? Public; compares bytes only (pdf/protect.js). */
  app.use("/api/document-verify", documentVerifyRouter);
  /* Finance › Delivery challans: manual, or linked to a gate pass, invoice or sales order (round 50). */
  app.use("/api/delivery-challans", deliveryChallansRouter);

  /* Product images, datasheets and drawings — before apiRouter, which owns the rest of /api/masters. */
  app.use("/api/masters/products/:id/media", productMediaRouter);
  app.use("/api/design/library", designLibraryRouter);

  app.use("/api/projects", nationalProjectsRouter);
  app.use("/api/finance", financePortalRouter);
  app.use("/api", apiRouter);

  /* The built web app, when WEB_DIST_DIR is set (one host for app + API). */
  installWebApp(app);

  app.use(notFoundHandler);
  app.use(errorHandler);

  /*
    One line at boot naming anything running in a degraded mode.

    These are all deliberate fallbacks rather than errors, which is exactly why
    they need announcing: nothing breaks, so nobody notices. The failure this
    prevents is a plant running for a fortnight wondering why approvers never
    received anything, with no error anywhere to explain it.
  */
  const degraded = [
    mailState() === "off" && "mail (Google sign-in with Gmail sending is not set up, so no mail can be sent)",
    !isCloudinaryConfigured() && "uploads (local disk)",
    !isOpenAIConfigured() && !isAnthropicConfigured() && "AI (offline mode)",
    process.env.NODE_ENV === "production" &&
      /localhost|127\.0\.0\.1/.test(env.clientOrigin) &&
      "CORS (CLIENT_ORIGIN still points at localhost in production)",
  ].filter(Boolean);

  /*
    Plant isolation self-check. A model with a `plant` field that compiled before
    the plugin was registered is NOT isolated — say so loudly at boot rather than
    discover it as a data leak.
  */
  const { scoped, missed } = scopedModels();
  if (missed.length) {
    logger.error({ missed }, "plant isolation NOT applied to these models — tenancy/plantScope.js must be imported before models compile");
  } else {
    logger.info({ scoped }, "plant isolation active");
  }
  if (process.env.PLANT_SCOPE_STRICT !== "true") {
    degraded.push("plant scope (users with no plant assignment still see every plant — set PLANT_SCOPE_STRICT=true once assigned)");
  }

  if (degraded.length) {
    logger.warn(
      { degraded },
      "running with fallbacks — set the env vars to enable",
    );
  }

  return app;
}

