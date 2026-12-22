# ERP performance baseline

Measured 21 December 2026 and reproduced 22 December 2026 against main at `9c989531422a9085539175acdcd3fb859fc5a29d`. Line references in this document use that revision. Node 24.24.0, npm 11.21.3, locked installs, no production credentials in the build. The repository is JavaScript and JSX, with no prior TypeScript project or ESLint script (package.json:6, frontend/package.json:9, backend/package.json:9). Release checks use Babel bindings, Node syntax checks and tests (.github/workflows/erp-release-verification.yml:19,36).

## Cold build

`npm run build` passed, including binding, workspace, credential and crawler checks. Vite 6.4.6 transformed 2,449 modules. A repeat build took 59.02 s and produced byte-identical entry sizes. Build time depends on CPU contention. The visualizer also completed on the same graph. Run `cd frontend && npx vite-bundle-visualizer --template raw-data --output /tmp/aure-bundle.json --open false` for module analysis. Count each generated index script and modulepreload once. Sum gzip at the Node default separately per file, excluding CSS, deferred chunks and response headers.

| Asset | Raw bytes | Gzip bytes |
| --- | ---: | ---: |
| React | 234441 | 75028 |
| Application entry | 211290 | 65390 |
| Motion | 114714 | 37893 |
| Axios | 60079 | 22567 |
| Icons | 55630 | 15969 |
| Other vendor | 41093 | 14710 |
| Initial JS, 6 files | 717247 | 231557 |
| Initial CSS, 1 file | 199851 | 36050 |
| Total JS, 218 files | 3420684 | 1115417 |

## Startup

Test a fresh tab on / with a valid session, selected NEMR plant, inventory.read only, no sessionStorage and completed onboarding. Count API requests through first dashboard load. Exclude static files, later socket polling, retries and optional direct-host probe. Login separately checks Google configuration (frontend/src/pages/Login.jsx:70). Auth is read in frontend/src/context/AuthContext.jsx:60, followed by sales permissions (:93), socket discovery (frontend/src/api/realtime.js:93) and HR (frontend/src/App.jsx:346). HR gates plant verification (frontend/src/components/PlantWorkspaceGate.jsx:9). Mounting the shell reads plants again (frontend/src/components/PlantSwitcher.jsx:24), division access (frontend/src/components/ModuleShell.jsx:1027), the bell (frontend/src/components/NotificationBell.jsx:119) and four desk queries (frontend/src/pages/Dashboard.jsx:282–311). Other roles, cached sessions and Google redirects differ.

## Atlas observations

Read-only NEMR Flex, AWS us-west-2. Performance Advisor returned zero slow logs and zero recommendations. These are eight source-selected candidates, not a measured ranking of all traffic. MongoDB executionStats with and without the scope predicates identifies five scan-heavy operations. The selected plant had six warehouses. Catalogue isolation adds the legacy plant OR (backend/src/tenancy/cataloguePolicy.js:4–6), stock middleware adds warehouse $in (backend/src/tenancy/plantScope.js:640–647,725). The connector can impose a find limit. Values below are keys / documents examined / execution ms, including cursor stage only where a pipeline is split. No customer or employee data is included.

| Query | Source under backend/src | Without scope | With scope |
| --- | --- | --- | --- |
| KPI reorder thresholds | modules/dashboard/routes.js:64 | COLLSCAN 0 / 3536 / 6 | plant_1 3237 / 3236 / 13 |
| Low-stock thresholds | modules/inventory/routes.js:202 | COLLSCAN 0 / 3536 / 3 | plant_1 3237 / 3236 / 9 |
| Reorder balance grouping | modules/purchase/routes.js:635 | COLLSCAN 0 / 4654 / 20 | warehouse_1 4654 / 4654 / 23 |
| Incoming ledger aging | modules/inventory/routes.js:214–221 | COLLSCAN 0 / 2791 / 193 | warehouse_1 2791 / 2791 / 172 |
| Dead stock, cutoff 2026-06-24 UTC | modules/inventory/routes.js:231–234 | COLLSCAN 0 / 4654 / 4 | stock_by_store 4649 / 4646 / 32 |
| Internal project list, first 30 | modules/projects/service.js:95 | — | plant_1_contractKey_1 + SORT 1 / 1 / 14 |
| Capacity, three open statuses | modules/dashboard/routes.js:147 | — | status_1 2 / 1 / 3 |
| Latest ten events | modules/dashboard/routes.js:172 | — | audit_recent 20 / 20 / 7 |

The scoped columns use IXSCAN. A plan name alone misses waste. Repeat using the same plant and warehouse set and compare examined vs returned. Do not disable tenant filters in application code. The internal project list projection was 5,736 BSON bytes for the one matched project before BG alerts, measured with $bsonSize. HTTP JSON differs.

## Ranked audit

| Issue | Location (file:line) | Evidence | Impact | Effort |
| --- | --- | --- | --- | --- |
| 1. Boot overlay and sequential gates | frontend/index.html:28,39–52, frontend/src/App.jsx:331,346,508, frontend/src/components/PlantWorkspaceGate.jsx:9 | Blocking theme script, full-screen placeholder and three consecutive checks before mounting. Single-plant assignment also reloads the page. | High | M |
| 2. Plant fetch duplicated, early route decisions | frontend/src/components/PlantSwitcher.jsx:17–37, frontend/src/App.jsx:359–366 | Fresh gate bypasses cache, consumers then read a separate cache, initially null. A National user can start an unnecessary dashboard. | High | M |
| 3. Stock totals read entire warehouse set | backend/src/modules/inventory/routes.js:202–207, backend/src/modules/purchase/routes.js:634–646, backend/src/models/masters.js:169 | One qualifying item in the unscoped sample yet 4,654 balances grouped. Full items and all matching suppliers read. | High | M |
| 4. Eager routes and speculative menu downloads | frontend/src/App.jsx:1,58,68–70,93,943–964, frontend/vite.config.js:113–125 | Login, dashboard and shell share the entry. Up to 40 screens warmed on first interaction or timer. Catch-all vendor pulls deferred packages forward. | High | M |
| 5. Broad inventory reports | backend/src/modules/inventory/routes.js:214–235, backend/src/models/inventory.js:36,50 | Aging joins every batch. Dead stock scans quantity then checks age and populates both references. No page controls. | High | M |
| 6. Synchronous workbook | backend/src/modules/projects/routes.js:94–110 | Up to 10,000 events, multiple sheets assembled and compressed in the HTTP process. | Med | M |
| 7. Full project metadata, in-memory repeated filters | backend/src/modules/projects/service.js:91–97, backend/src/models/nationalProject.js:28, frontend/src/pages/projects/ProjectWorkspace.jsx:86–94 | Source review metadata is unused on cards. BG rows filtered once per project. Existing status index cannot satisfy unfiltered ordering. | Med | S |
| 8. Capacity and activity | backend/src/modules/dashboard/routes.js:144–173, backend/src/modules/plantAccess/routes.js:35–36 | Sequential independent reads, complete WO and centre objects. Activity limit zero removes Mongo limit. | Med | S |
| 9. Large tables and typing | frontend/src/components/DataTable.jsx:40–55,94–112, frontend/src/pages/StockScreens.jsx:152,175, frontend/src/pages/projects/ProjectWorkspace.jsx:54–74 | Motion row and cell tree per result, submit-only common search, project search 250 ms. | Med | M |
| 10. Cold connection fan-in | backend/src/index.js:17,57,82, backend/src/config/db.js:23–37 | Render connects once before listen, not once per request. No shared in-flight promise, pool 5–100 per process, 20 s server selection. | Med | S |
| 11. Static and API caching | frontend/vercel.json:4–6,45–78, backend/src/app.js:89,149,272,293–296 | Immutable assets and HTML revalidation, compression already installed. Discovery is public but inherits no-store and has no ETag. | Low | S |
| 12. Asset delivery | frontend/index.html:26–28, frontend/src/index.css:50–75, frontend/src/pages/Login.jsx:126,248 | Variable fonts self-hosted with swap. Login uses a 65,958-byte JPEG for small logos without intrinsic dimensions. | Low | S |
| 13. Geography drift | render.yaml:14–16, frontend/vercel.json:3–23 | Blueprint says Singapore. Active erp-qhwk Render service and Atlas both report Oregon. No Vercel API function to relocate. | Low | S |

## Follow-up observations on the same baseline

| Issue | Location (file:line) | Evidence | Impact | Effort |
| --- | --- | --- | --- | --- |
| 5a. Stock by batch | frontend/src/pages/StockScreens.jsx:80–95, backend/src/services/stockService.js:342–357,387 | Every balance and nested group is sent before browser sorting. Each FIFO group is copied again for every additional row. In the 4,000-balance fixture the full envelope is 2,018,125 bytes. | High | M |
| 4a. Management code on a non-management desk | frontend/src/pages/Dashboard.jsx:20,270–276, frontend/src/pages/dashboard/AdminDashboard.jsx:12 | The role condition controls rendering, but the chart implementation is statically imported. | Med | S |

Repeat read-only executionStats on 22 December with the same six NEMR warehouses used 3,237 keys and 3,236 documents for each threshold query (8 and 7 ms), 4,654 and 4,654 for reorder grouping (37 ms), 2,791 and 2,791 for incoming ledger (190 ms), and 4,649 and 4,646 for dead stock (20 ms). Same cutoff as above. The plant predicate is from the enabled catalogue-isolation scenario. These are spot measurements, not a production percentile. See after.md for replay instructions.

## Existing protections and boundaries

- Routes already use React.lazy and intent prefetch (frontend/src/App.jsx:24–37,111–194,925–942), with errors and Suspense contained in the shell (frontend/src/components/ModuleShell.jsx:967–972). Manual chunks and production tree shaking already exist. No moment, full lodash, chart engine, PDF or xlsx dependency in frontend/package.json:23–47. Backend PDF libraries have separate consumers. No console.log calls found in frontend/src.
- The auth provider memoizes its value (frontend/src/context/AuthContext.jsx:137) and navigation uses memoized filtering (frontend/src/components/ModuleShell.jsx:818). Session deduplication and live invalidation exist (frontend/src/api/sessionCache.js:29–48,126–166, frontend/src/api/hooks.js:22–40). Avoid replacing permission checks with stale background data. Existing read retry and token renewal are in frontend/src/api/client.js:232–323.
- The dashboard already runs independent tiles concurrently (backend/src/modules/dashboard/routes.js:43). Mongoose populate batches references. No per-row database query was found in the selected list handlers. Project BG processing is repeated CPU work. Stock-on-hand still loads all scoped items and balances before calculating filtered totals and paging (backend/src/services/stockOnHand.js:131–160). Moving pagination ahead of those totals would change counts.

Chromium 134, production assets with a local synthetic API (150 ms per response). The selected desk fired **13** API requests. Order was auth/me → {meta/direct, hr/me/onboarding, sales/whoami} → plant-access/me → {notifications/unread-count, plant-access/me, access/me, hr/holidays/upcoming, dashboard/kpis, workflow/work-orders, workflow/orders, workflow/requisitions}. UpcomingHolidays.jsx:29 supplies the holiday request. Login fired one auth/google/config request. No clock comparisons under concurrent builds. The original Redis fallback test at backend/test/perf/cache.test.js:252–256 failed its 7 s threshold once under contention and passed in isolation.
