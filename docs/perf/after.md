# Verification and rollout

See [baseline.md](baseline.md) for the source revision, build inputs and ranked findings. Performance targets below are acceptance criteria. No production traffic was replayed and no production documents or indexes were changed.

## Register and startup follow-up

The original measurements below are for the workspace change at `62d32691`. The follow-up uses the same browser targets. Terser runs on production web builds only, with two workers. It adds build time. The packaged sales app retains esbuild.

| Local production JS | Main at 9c989531 | Workspace at 62d32691 | Register follow-up |
| --- | ---: | ---: | ---: |
| Initial bytes | 717,247 | 614,119 | 539,968 |
| Initial gzip bytes | 231,557 | 198,943 | 174,899 |
| Gzip bytes over all chunks | 1,115,417 | 1,155,555 | 1,142,936 |

The initial graph is the HTML entry plus module preloads. Login skips the protected navigation catalogue. Signed-in routes still fetch it. The combined size of all deferred and initial chunks remains above main. Test deep links as well as login. The current initial budget is 190 KiB gzip.

### Reproducing list reads

Run `node backend/scripts/benchmark-workspace.mjs --local-fixture --registers` from the repository root with a disposable MongoDB 7 replica set named `rs0` on loopback port 27017. This creates a fresh fixture database. It also checks that a page of stock matches the corresponding slice of the full export, including labels and totals.

| Synthetic page | Ordinary JSON bytes | Compact JSON bytes |
| --- | ---: | ---: |
| Purchase orders | 96,525 | 7,125 |
| Goods receipts | 96,275 | 4,525 |
| Vendor bills | 96,450 | 5,975 |
| Shipments | 96,400 | 4,650 |
| Bills of material | 96,525 | 4,200 |

These are uncompressed envelopes for 25 recent records with 40 repeated lines per record. The fixture uses two plants and 1,200 records per collection, 800 in the queried plant. The six first-page reads, including the design sales-order list, each examined 25 documents after indexing compared with 800 before. They no longer required a blocking sort. The separate exact count, offset pages and text searches can have different costs.

### Operational checks

The six register indexes are optional. Starting the server does not install them. With the intended database selected, `node scripts/create-indexes.ts --registers` only previews the plan. Compare the real scoped queries using execution statistics. Check existing index definitions, write load and storage before running the same command with `--apply`. The workspace migration without `--registers` retains its original scope. Repeating the register migration against the fixture found all six indexes already present.

Deploy the API and frontend from compatible revisions. Only the named register views request projections. Existing list clients, form detail loads and exports retain their ordinary contracts. Verify the service-order links, supplier search, receipt and billing statuses, BOM component count and stock totals in each plant. An application rollback can leave these non-unique indexes in place pending a usage review.

## Original workspace bundles and request order

| Measure | Main | Branch |
| --- | ---: | ---: |
| Initial JS, gzip bytes | 231557 | 198943 |
| Initial JS, raw bytes | 717247 | 614119 |
| Initial CSS, gzip bytes | 36050 | 29472 |
| Initial / all JS chunks | 6 / 218 | 6 / 239 |
| Login API requests | 1 | 1 |
| Inventory desk API requests | 13 | 12 |
| Dependent rounds through plant verification | 3 | 1 |
| Login mark, bytes | 65958 | 6322 |

The repeat production build transformed 2,505 modules. Initial JS fell by 32,614 gzip bytes (14.1%). The six compressed contributions were React 75,028, entry 35,695, Motion 37,893, network 22,567, vendor 11,791 and icons 15,969. CSS was 163,919 bytes raw. The initial graph excludes the deferred theme script, which is outside Vite assets on both builds.

Chromium ran the production graph against a browser-intercepted synthetic API. It verified that four outstanding reads expose no private navigation, project search coalesces typing, 20 of 300 ledger rows initially mount and row 300 is reachable. A deliberately oversized copy failed the budget. The single-assignment scenario used one navigation and sent X-Plant on every operational read. An unassigned employee never reached a private module. Management opened its overview. The desk override skipped the management chunk. For the regression test, set AURE_BROWSER_TOOLS to the directory with Playwright 1.51.1 installed and run `npm run test:workspace-speed` after the build. No production sign-in is needed.

After building, run `node frontend/scripts/checkBundle.mjs` to reproduce the entry count. The original budget was 256,000 bytes. The current build fails above 194,560 bytes or on missing entries. This is the HTML entry graph only. Subsequent module downloads are real costs. The visualizer showed 36,588 rendered bytes for ModuleShell, 31,164 for AdminDashboard and 18,886 for Login in the previous entry. Its vendor chunk also contained 17,241 rendered bytes of fflate (frontend/src/lib/termsImport.js:67). These are module diagnostics before final minification. Moving route-only code out of the entry can increase requests on a first deep link. Across all routes JavaScript increased from 1,115,417 to 1,155,555 gzip bytes. TanStack Query and Virtual are split into their own deferred chunks. The unused Speed Insights package was removed (frontend/package.json:26–44).

Chromium, cold production build, same controlled user as baseline. The first wave is **auth/me + plant-access/me + sales/whoami + hr/me/onboarding**. Once identity resolves the realtime channel can request meta/direct. After verification the shell and desk request notifications/unread-count, access/me, hr/holidays/upcoming, dashboard/kpis, workflow/work-orders, workflow/orders and workflow/requisitions. Parallel order can vary. A deployment that advertises a direct origin can add a second reachability probe. Login requests auth/google/config. No speculative requests to unrelated ERP modules are required.

## Local executionStats and response sizes

A disposable MongoDB 7.0.24 replica set served 4,000 items, 4,000 balances and 90 projects. One warehouse, one plant, one balance of 3 per item. Every 20th item has reorder level 10. Items with index modulo 40 equal to 1 have minimum 10. Every 100th balance is old. Timings are omitted because compilation and tests shared the host. The original Atlas results are in the baseline. A read-only follow-up on Atlas for the same six warehouses matched the single qualifying reorder candidate before grouping. It examined **one key and one document** via item_1_warehouse_1_batchNo_1, compared with 4,654 keys and 4,654 documents via warehouse_1 before (42 ms vs 37 ms on the repeat observation, 21 ms vs 23 ms in the initial sample). This is a change in work, not a reliable latency estimate. No new Atlas index was installed.

| Query | Local plan before | Local plan after | Docs examined before → after | Rows |
| --- | --- | --- | ---: | ---: |
| Reorder, active threshold | COLLSCAN | IXSCAN | 4000 → 200 | 200 |
| Low stock, threshold OR minimum | COLLSCAN | OR with two IXSCANs | 4000 → 300 | 300 |
| Dead stock, selected warehouse | IXSCAN + FETCH | OR with IXSCAN | 4000 → 40 | 40 |
| Project cards | IXSCAN + blocking SORT | IXSCAN, no blocking sort | 90 → 30 | 30 |

The threshold fixture models the unscoped filter. For a plant-scoped baseline use the same actor and warehouse IDs before and after deployment. Reorder and low-stock balances now match only candidate IDs (backend/src/services/thresholdStock.js:15–21). Aging still processes all eligible batches for the count (backend/src/modules/inventory/routes.js:215–239). It needs a separate assessment on production distributions.

| Endpoint | Fixture | Before JSON bytes | After JSON bytes | Gzip before → after |
| --- | --- | ---: | ---: | ---: |
| /projects | 30 internal cards, 4800 repeated review characters per project | 153285 | 6135 | 1063 → 490 |
| /inventory/low-stock | 300 qualifying → 50 on page 1 | 37159 | 6226 | 2760 → 616 |
| /purchase/reorder-suggestions | 200 qualifying → 50 on page 1 | 29988 | 7530 | 1912 → 610 |
| /inventory/balances | 4,000 batch rows → 100 on page 1 | 2018125 | 47593 | 65668 → 2045 |

Measured the JSON envelope produced from service results, excluding HTTP headers, using the unchanged full contract and new opt-in variants on the same fixtures. Gzip varies with generated identifiers. The first-page comparison is not a reduction in the number of records available. Concatenate all pages to verify completeness. The read-only Atlas sample was one project, 5736 BSON bytes before and 408 after the equivalent card projection including site, excluding BG alerts and envelope. Production HTTP sizes remain to be measured.

To reproduce these measurements, start an empty disposable MongoDB 7 replica set named rs0 on loopback port 27017. From the repo root run `node backend/scripts/benchmark-workspace.mjs --local-fixture`. This creates a random test database on that local instance, checks for an empty database and runs the migration twice. Discard the test instance afterward. The fixture verifies ordered project IDs, page counts, material groups, FIFO ranks and a valuation of 60,000. The benchmark does not contact Atlas. Query plans and gzip bytes can vary by engine and generated ObjectIds.

## Change verification

| Reason | Branch source | Check |
| --- | --- | --- |
| Coalesce cold connections and allow retry after failure | backend/src/config/db.js:23–62 | Run backend/test/perf/workspaceIndexes.test.js. Confirm the configured ceiling bounds the minimum. |
| Share index definitions and avoid drops | backend/src/models/workspaceIndexes.js:3–18, scripts/create-indexes.ts:11–47 | Preview, apply twice on staging. Expect four present on repeat. |
| Reduce independent database waits | backend/src/modules/plantAccess/routes.js:35, backend/src/modules/dashboard/routes.js:147–151,176–177 | Compare plant assignments, capacity minutes and activity IDs for the same employee. Check zero and excessive limits. |
| Bound stock reports, batch candidate IDs and suppliers | backend/src/services/thresholdStock.js:7–38, backend/src/modules/inventory/routes.js:210–250, backend/src/modules/purchase/routes.js:635 | Run backend/test/perf/listReads.test.js and compare totals and suggested quantities across pages. |
| Trim card metadata and group guarantees once | backend/src/modules/projects/service.js:91–109 | Compare IDs, expense totals and BG expiry alerts with and without view=cards, including a viewer. |
| Keep spreadsheet serialization off the main event loop | backend/src/modules/projects/routes.js:97–110, backend/src/modules/projects/workbook.js:7–31 | Open XLSX and compare tabs, dates and rupee amounts. Test both purchase permission states. |
| Revalidate only public host discovery | backend/src/app.js:149–150,294–300 | Send If-None-Match to /api/meta/direct and expect 304. Authenticated GETs keep no-store. Check Content-Encoding on a large JSON response. |
| Draw neutral chrome immediately and share fresh verification | frontend/index.html:28–54, frontend/src/context/AuthContext.jsx:58–69, frontend/src/context/WorkspaceContext.jsx:10–28, frontend/src/components/PlantWorkspaceGate.jsx:10–41 | Stall all four calls. Check no private links appear. Reject a plant, retry and switch users. |
| Split remaining pages and remove menu sweep | frontend/src/App.jsx:51–86,893–935, frontend/vite.config.js:113–129 | Check production Network for route imports only on intent or navigation, and no export library before DOCX import. |
| Bound startup retries and reserve logo space | frontend/src/api/client.js:21,83,280–298, frontend/src/pages/Login.jsx:127,249 | Simulate offline and 503, verify session retained. Check intrinsic logo dimensions and both breakpoints. |
| Deduplicate and refresh project cards | frontend/src/api/projectCards.js:7–53, frontend/src/pages/purchase/ProjectPoLink.jsx:10–16 | Hover and open Projects. Verify the same list serves the PO picker, stale focus refresh and write invalidation. No token or response persisted. |
| Limit live rows and typed requests | frontend/src/components/DataTable.jsx:30–40,91–104,138–143, frontend/src/components/VirtualRows.jsx:5–22, frontend/src/pages/StockScreens.jsx:144,169 | Scroll a 300-row fixture to the last row and type a search burst. Test keyboard and mobile controls. |
| Guard entry size | frontend/scripts/checkBundle.mjs:6–24, frontend/package.json:21 | Run npm run build. Inflate a throwaway copy of a JS entry and check nonzero exit. |
| Limit batch transfers while retaining whole-store totals | backend/src/modules/inventory/routes.js:141–152, backend/src/services/stockService.js:342–364,393–397, backend/src/services/batchPage.js:5–24, frontend/src/pages/StockScreens.jsx:77–140, frontend/src/pages/store/StockOnHand.jsx:64 | Run backend/test/perf/batchPage.test.js. Check group, warehouse, cleared search and in-use filtering. Compare every page with the unpaged contract. |
| Skip a redundant reload only on a first, restricted single-plant entry | frontend/src/components/PlantWorkspaceGate.jsx:18–41, frontend/test/workspace-speed.mjs:63–96 | Verify one document request, scoped data calls, no operational reads with zero assignments and a clean reload on a real change. |
| Only load the dashboard needed by the role and plant | frontend/src/App.jsx:64–65,330–344,927–935, frontend/src/pages/Dashboard.jsx:265 | Check desk, management, ?view=desk and National separately. |
| Make checks repeatable | package.json:17–26, scripts/check-modules.mjs:1–20, backend/scripts/benchmark-workspace.mjs:8–22,73–163 | Root development dependencies pin the compiler and Node types for the only TypeScript file. Use npm run lint and npm run typecheck, then run the fixture above. |

## Automated checks

Install root, frontend and backend lockfiles with npm ci in each package. Use Node 22.18+ for the migration. Verification used Node 24.24.0.

- `npm run lint` runs the existing JSX binding check and syntax diagnostics on server and tool modules. `npm run typecheck` compiles the TypeScript migration with strict checks and no emit. The app itself is JavaScript/JSX.
- `npm run build` includes workspace checks, credential checks and the bundle budget. `npm run test:frontend` ran 161 JS tests. `npm run test:workspace-speed` ran eight production Chromium scenarios (frontend/test/workspace-speed.mjs:16–137), including token renewal during search.
- The workspace run of `npm test` covered 894 backend cases, eight of which require services. All 17 infrastructure tests including those eight passed against local MongoDB and Redis. A run under concurrent build load exceeded the Redis startup test's 7 s threshold (backend/test/perf/cache.test.js:252–256). The integration run passed the original assertion. No timing limit was changed.
- A conditional GET returned 304 after 200 on /api/meta/direct. An unauthenticated /api/auth/me returned 401 with no-store. A client explicitly requesting no-cache can force a full 200 response. Use the release integration commands in .github/workflows/erp-release-verification.yml:49–88 for authenticated checks with synthetic accounts. See the PR for run-specific results.

## Deployment

1. Install backend dependencies with `npm ci --prefix backend`. Use Node 22.18+ and a secure environment with MONGO_URI including the intended database, or explicitly set DB_NAME. Run `node scripts/create-indexes.ts` to preview. The script expects existing collections. Review conflicts and capacity. Run `node scripts/create-indexes.ts --apply` during a quiet interval, then preview again. Only the four listed indexes are in scope. Existing Mongoose autoIndex remains enabled, so deploy the migration first.
2. Repeat the read-only plans below. Deploy API to the active Render service. Default maximum pool 30, minimum 0, selection 10000 ms. Override with MONGO_POOL_SIZE, MONGO_POOL_MIN and MONGO_SELECTION_MS if measured concurrency or connection limits require it.
3. Deploy frontend to Vercel. Assets and HTML headers already appear in frontend/vercel.json:45–78. The API is a rewrite, no Vercel function. Confirm the live Render and Atlas regions before considering a coordinated Mumbai relocation. The separate Singapore blueprint is not the active service.
4. Roll back in reverse commit order. Revert the list UI before rolling back opt-in pagination, and restore the previous web build before the API. Revert the connection commit to restore previous pool defaults. Leave additive indexes in place. No data reversal is necessary.

## Staging checks

Use the authorized plant and warehouse IDs available in your staging session. The queries below assume `plant` is an ObjectId and `warehouses` contains only its authorized warehouse ObjectIds. Use the explicit National plant or legacy catalogue predicate as appropriate. For a new stock balance query also include the qualifying item IDs in the initial match. Compare the winning plan, totalDocsExamined, totalKeysExamined, nReturned and latency.

```js
const catalogue = { $or: [{ plant }, { plant: null }] } // legacy plant only
const stock = { warehouse: { $in: warehouses } }
db.items.find({ ...catalogue, isActive:true, reorderLevel:{ $gt:0 } }, {reorderLevel:1}).explain("executionStats")
db.items.find({ $and:[catalogue,{ isActive:true, $or:[{reorderLevel:{$gt:0}},{minStock:{$gt:0}}] }] }).explain("executionStats")
db.stockbalances.explain("executionStats").aggregate([{ $match:stock },{ $group:{_id:"$item",qty:{$sum:"$quantity"}} }])
db.stockledgerentries.explain("executionStats").aggregate([
  {$match:{...stock,direction:"IN"}},
  {$group:{_id:{item:"$item",batch:"$batchNo"},qty:{$sum:"$signedQuantity"},lastIn:{$max:"$postedAt"}}},
  {$match:{qty:{$gt:0}}},
  {$lookup:{from:"items",localField:"_id.item",foreignField:"_id",as:"item"}},
  {$unwind:"$item"},
  {$project:{sku:"$item.sku",name:"$item.name",batchNo:"$_id.batch",qty:1,lastIn:1}}
])
db.stockbalances.find({...stock,quantity:{$gt:0},$or:[{lastMovementAt:{$lt:ISODate("2026-06-24T00:00:00Z")}},{lastMovementAt:null}]}).explain("executionStats")
db.nationalprojects.find({plant}).sort({updatedAt:-1,_id:-1}).limit(30).explain("executionStats")
```

- Chrome DevTools Network, Disable cache and Slow 4G. Record three cold loads each for login, a selected plant, a chooser and a National account. Inspect initiators, retries, compressed bytes and duplicate calls. Sign out then use a different employee on the same browser. Verify restricted navigation and data.
- Lighthouse mobile, three runs per page in a clean profile. Record medians, target LCP under 2.5 s, TBT under 200 ms and CLS under 0.1. Use real-user measurements to confirm p75.
- Compare Vercel Observability routing and asset timings with Render API request durations and Server-Timing over matching periods. Vercel function durations only apply if functions are actually deployed. Target list endpoint p95 below 500 ms. Check pool pressure, Atlas examined counts, memory during concurrent reports and errors.
- In staging, exercise password and Google login, onboarding, project search, page changes, material request assignment, PO creation with and without a project, BOM quantities and approvals, production, inspection, PDI, dispatch and invoice views. Verify sign-out and offline recovery. Do not post test transactions in production.
