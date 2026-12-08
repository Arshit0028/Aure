# Production stability — review branch
Base: f577ec82a4d99738a3a424ba6f478c7883030c9d

This change does not alter stock posting, historical plant ownership, employee assignments or accounting. No live database was accessed.

The reported chunk returned HTTP 200 with JavaScript content type when checked by the operator. A transient network failure or a dependent chunk failure remains possible. The existing Vite preload event triggered automatic reload even during background prefetch; this change removes that unsafe behavior and offers clear recovery only when an active route fails. HTML entry cache revalidation is explicit; hashed assets retain their existing immutable policy. Verify actual cache headers on a Vercel preview; the SPA fallback was deliberately left unchanged.

The production list shows server-provided floor scope, distinguishes unknown/unassigned from all authorized floors, labels current-page counts rather than claiming global totals, shows fractional quantities, and presents next actions as review steps, not authority to post. Empty floor scope returns immediately. The frontend session cache now ignores obsolete in-flight responses when populating its cache.

## Before merge
- Run backend npm ci and npm test against an isolated test database, including integration tests with two plants and distinct floor employees.
- Run frontend npm ci, node --test test/productionPresentation.test.js, npm run build.
- Preview: test assigned, unassigned and management accounts; verify no cross-plant/floor list, detail, search, export or write access. Verify dashboard/board counts and handovers, including mixed-floor orders; no full authorization audit is claimed here.
- Preview: test a deployment while a tab is open; background prefetch failure must not reload unsaved forms. Active route failure must show readable recovery; reload should load current release. Inspect all failed dependent requests and HTML/asset cache headers.
- Verify stock ledger, material issues, reserves, WO costing, finished goods and invoices reconcile before rollout. No data migration is required for these changes.
- Remaining risks: product master changes can reclassify existing work orders; persistent floor snapshots and mixed-floor order handover need a carefully reviewed migration/design. Shared master-data valuation and all raw database access paths still require independent review. No live performance or full build was executed in this review.
