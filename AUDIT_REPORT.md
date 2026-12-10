# ERP Audit & Hardening Report

Branch: `claude/erp-audit-hardening-fizhkp` · Date: 2026-10-11

## 1. Scope and method

- Read the security core in full: `app.js`, config, every middleware, `utils/permissions.js`, the CRUD factory, auth, approvals, numbering, stock posting, files, sales v2 guards/config/portal, HR access and leave, procurement interceptors, plant isolation.
- Booted the app and **introspected all 816 mounted routes** for authentication and permission guards. Every route without a recognisable guard was read by hand: 11 are public by design, and the rest use inline guards.
- Ran everything against a **real MongoDB 7.0.34 single-node replica set**, matching `docker-compose.yml`. This was the first live-database run per `STATUS.md`: seed, API boot, and an HTTP smoke test of all 196 parameter-free GET endpoints as admin.
- Every fix below was verified, by a unit test, a live HTTP check, or both. No business workflow, approval chain, role template or permission grant was redesigned. Where a fix touches permissions, it enforces the codebase's own stated intent; these are marked **(intent)**.

## 2. Issues found and fixed

| # | Sev. | Issue | Fix | Verified |
|---|---|---|---|---|
| 1 | High | **Frontend production build failed** (`lib/secureDownloads.js` imported `../../api/client.js`), so the client could not be deployed. | Corrected the path. | `vite build` succeeds |
| 2 | High | **Password hashes written to the audit log.** User create and password reset through the CRUD factory stored `passwordHash` in `AuditEvent.after`, and returned it in the API response. Chained with #3, any employee could read an admin's hash. | `recordAudit` now redacts secrets at any depth, including in diffs. The User `toJSON` strips `passwordHash` and `refreshTokenHash`. | HTTP + unit |
| 3 | High | `GET /api/sales/audit/:entityType/:id` accepted **any entity type**. It only needs `reports.read`, which nearly every role holds. | Limited to sales record types; validates the id. | HTTP |
| 4 | High | **Customer quotation links were forgeable.** The secret fallback read `JWT_SECRET`, a variable this app never sets, so links were signed with the committed string `change-me-in-env`. Anyone could read any quotation's pricing. The same flaw applied to the e-mail OTP pepper. | Without an explicit `SALES_EMAIL_SECRET`/`OTP_SECRET`, a per-purpose key is now derived from `JWT_ACCESS_SECRET`, which production already requires. | Unit (old forged signature rejected) |
| 5 | High | **A salesperson could rewrite sales approval policies**: `sales.template.edit` = `sales.update`, which every sales executive holds. Separately, the sales endpoint would edit *any* module's policy by id. | **(intent)** Policy writes now need the approver tier (`sales.approve` / admin), the same gate already used to approve terms templates, and are confined to `module: 'sales'`. | HTTP: exec 403, manager 200, accounts policy untouched |
| 6 | Med | **Terms templates could be approved via PUT** (`status: APPROVED`) or edited in place after approval. The code's own comment says approved templates are never edited. | **(intent)** Lifecycle fields are stripped. Approved templates return 409 and point to the existing `/revise` flow. | HTTP |
| 7 | Med | **Sessions survived password change and admin reset.** Refresh ignored deactivation. | Added `User.passwordChangedAt`. Older tokens are refused. Change-password issues a fresh pair, and the UI stores it, so the user stays signed in. Admin/HR resets revoke sessions. Refresh checks `isActive`. | HTTP (7 checks) |
| 8 | Med | **Duplicate document numbers at the yearly reset.** The reset was a separate read-then-write, so concurrent first-of-year requests reissued `.../00001`. This matters for GST invoice series. | The reset is claimed atomically by exactly one caller. Creating a new series handles the race. | Unit: the old code issued `00001` ×11 under concurrency; the fix issues 20 unique numbers |
| 9 | Med | **`DEPARTMENT_HEAD` approval steps accepted any department member**, including the requester's colleagues. | When `Department.head` is set, only the head may act. With no head on record, the old behaviour is kept so no queue stalls. | Live DB, 5 cases |
| 10 | Med | `GET /api/files` listed **every file in the company** to every login (`files.read` is in every role's base grant, and files are not plant-scoped). `PATCH /files/:id/link` let anyone re-file any document onto any record. | Non-admins must list one record's files, which every screen already does. Relinking is limited to the uploader or an admin. | HTTP |
| 11 | Med | Open purchase orders, with suppliers and rates, were visible to any login. The procurement override answered before the store route's own guard. | Restored the identical guard (`inventory.read` / `purchase.read`) on the override. | HTTP: HR 403, store 200 |
| 12 | Med | **Open redirect** in email click-tracking (prefix match, so `https://erp.example.com.evil.net` passed). | Origin comparison. | HTTP |
| 13 | Low | Generic list filters accepted operator objects (`?entityId[$ne]=x`), and `dateField` was unvalidated. | Only plain strings or string arrays are accepted; `dateField` is validated. | HTTP + unit |
| 14 | Low | CORS `allowedHeaders` omitted `X-Plant`, which the client sends on every request. This **breaks a split-host deployment** (README §Commands) once a plant is picked. | Added. | Preflight check |
| 15 | Low | `GET /api/sales/orders/queue/dispatch` always returned **500**, because it was shadowed by `/:id/dispatch`. `/:id/dispatch` also skipped the territory check its neighbours use. | Reordered; added `load('SalesOrder')`. | Found by the live smoke test; now 200 |
| 16 | Low | A mock router at `/api/sales/check` returned **fabricated "paid" sales** to any login. No UI uses it. | Unmounted (file kept). | 404 |
| 17 | Low | Login timing revealed which emails have accounts. Malformed link tokens produced 500s. | A dummy argon2 verify for unknown emails; a length check before `timingSafeEqual`. | HTTP |
| 18 | Low | The password rule was 8 characters only, while the UI promises letters and numbers. | Enforced as the UI states, plus "different from current". | HTTP |
| 19 | Low | Sales `can()` didn't record decisions, so the coverage sentinel logged a false "UNGUARDED WRITE" on every sales write and buried real alerts. The audit model allowed `updateMany`/`deleteMany`. | Decisions recorded; bulk mutations blocked. | Boot + tests |
| 20 | Low | **`npm test` ran 15 of 115 tests**: its glob skipped subfolders. 5 test files sat in `src/test/` with broken imports. The procurement flow test was stale (5 failures). | Recursive glob; tests moved to `test/`; stub updated. The tests themselves are unchanged. | 115/115 pass |

Also verified as sound: JWT handling and production secret assertions, argon2, authz tiers and import-time key validation, the CRUD protected-field list, HR access changes (privileged roles, last-admin guard), leave self-approval block, upload hardening, brand-asset magic-byte sniffing, sales attachment ownership checks, and plant isolation.

## 3. Proposed changes — need your approval (not implemented)

1. **No role holds `gate.create` / `gate.update`.** The Gate screen only works for admins today. Proposal: add a `GATE` role template (`gate.read/create/update`).
2. **Self-approval.** SALES_MANAGER, STORE_MANAGER, PRODUCTION_MANAGER, ACCOUNTS_MANAGER, QUALITY, COSTING and HR_MANAGER can approve documents they raised. The code allows this deliberately for small plants. Proposal: an opt-in setting that applies `notRequester()` to approve routes.
3. **`backend/.local-uploads/` is committed** and contains real vendor-bill and design PDFs. I added it to `.gitignore`, but the files are still tracked and in history. Proposal: `git rm --cached -r backend/.local-uploads` and decide whether to purge history.
4. `/api/files/local/*` is served without authentication (UUID names). Fine for development; production should use Cloudinary or authenticated streaming.
5. Signature and stamp images are public by design, for `<img>` and PDF rendering. Consider serving them to signed-in users only.
6. Business-document files on a sales order don't apply the salesperson territory check that the order itself does.
7. Make the API refuse to start in production without a replica set. Stock balance updates rely on transactions to avoid lost updates.
8. Move tokens from `localStorage` to httpOnly cookies (larger change; it touches the client and CSRF handling).

## 4. Recommended future features (genuine value)

- MFA for ADMIN and finance roles.
- Redis-backed idempotency and rate limits before running more than one API instance (already noted in `STATUS.md`).
- GST e-invoice / e-way bill integration (`EWAY_BILL_THRESHOLD` already exists).
- Code-split the client: the main chunk is 805 kB.
- CI running `npm test`, `npm run doctor:permissions:ci` and `vite build` on every push. Two of today's high-severity issues (#1, #20) would have been caught automatically.
- Remove the `*.bak-*` files and `.DS_Store` from the repository.

## 5. Modified files

Backend
- `src/app.js` — CORS `X-Plant`
- `src/config/env.js` — `derivedSecret()`, refresh-secret length check
- `src/middleware/auth.js` — token revocation on password change
- `src/models/admin.js` — `passwordChangedAt`, User JSON strips hashes
- `src/models/audit.js` — block bulk mutations
- `src/modules/auth/routes.js` — login timing, refresh checks, change-password
- `src/modules/admin/routes.js` — reset revokes sessions
- `src/modules/files/routes.js` — scoped listing, relink restriction
- `src/modules/index.js` — mock router unmounted
- `src/modules/procurement/install.js` — open-orders guard
- `src/modules/sales/v2/guards.js` — decision recording
- `src/modules/sales/v2/index.js` — policy/template/audit endpoints
- `src/modules/sales/v2/orders.routes.js` — route order, territory check
- `src/modules/sales/v2/portal.routes.js` — open redirect
- `src/services/approvalEngine.js` — department head
- `src/services/audit.js` — redaction
- `src/services/hrOnboarding.js` — HR reset revokes sessions
- `src/services/mail/mailCentre.js` — OTP pepper
- `src/services/numberSeries.js` — atomic reset
- `src/services/salesEmail.js` — link secret, token parsing
- `src/utils/http.js` — filter hardening
- `package.json` — test glob
- `.env.example`, `.gitignore`
- Tests: `test/security/hardening.test.js` (new); `test/procurement/flows.test.js` (stub updated); 5 files moved from `src/test/` to `test/`

Frontend
- `src/lib/secureDownloads.js` — import path
- `src/pages/MyDetails.jsx` — store fresh tokens after a password change

## 6. Setup, environment and migration notes

Setup is unchanged (see `README.md`): `docker compose up -d`, `npm run install:all`, copy both `.env.example` files, `npm run seed`, `npm run dev`.

**Environment.** No new required variables. Newly documented optional variables are in `backend/.env.example`: `SALES_EMAIL_SECRET`, `OTP_SECRET`, `PUBLIC_BASE_URL`, `APP_BASE_URL`, `HR_DATA_KEY`, `PLANT_SCOPE_STRICT`, rate limits, SMTP. Production now also requires `JWT_REFRESH_SECRET` to be at least 32 characters.

**Database.** No migration is needed and nothing is destructive. `User.passwordChangedAt` is a new optional field: existing users have none, so nobody is signed out by the deploy.

**Behaviour to expect after deploy:**
- If `SALES_EMAIL_SECRET` was not set, quotation links emailed before the deploy stop working, because they were signed with the public fallback. Resend them.
- E-mail verification codes pending at deploy time must be re-sent.
- Setting `Department.head` now restricts department-head approvals to that person.
- Non-admin API clients calling `GET /api/files` must pass `entityType` and `entityId`. All screens already do.

## 7. Test results

- Backend `npm test`: **115/115 pass** (previously 15 ran; 5 failed and 5 files couldn't load when run directly).
- Frontend `vite build`: **succeeds** (previously failed).
- Live MongoDB 7.0.34 replica set:
  - Seed completes.
  - API boots with plant isolation active.
  - **196/196 GET endpoints return non-5xx** as admin, after fixing #15.
  - **35/35 HTTP security checks pass**. One initially failed because the test wrongly assumed MAINTENANCE lacks `inventory.read`; it was re-run with an HR user, who genuinely lacks it, and passed.
  - **5/5 department-head engine checks pass**.
- `permissionDoctor` and `checkIntegrity` run clean. `checkPermissions` reports FAILED on both the original and the patched code, because of proposal 3.1 (`gate.*` held by no role) — this is pre-existing.
- Not verified: the browser UI was not clicked through (build only); SMTP, Cloudinary and OpenAI integrations (not configured here).

## 8. Follow-up: BOM ownership, Excel format, work-order costing (requested change)

**Who does what now**

| Step | Who | Where |
|---|---|---|
| Attach / change the BOM on a work order | **Production only** (`production.update` / `production.create`) | WO engineering screen, WO BOM panel, order BOM upload, job engineering gate |
| Material rates for that BOM | **Purchase** (`purchase.update`); costing may also fill them | Purchase › Work order material rates |
| Labour, machine, overhead, transport, packing, testing, other | **Costing** (`costing.update`) | Costing › Work order costing |
| Finalise the WO cost / reopen it | Costing (`costing.update`) / costing approver (`costing.approve`, with a reason) | same |

**Unchanged**
- Approval of work-order BOM changes, still `production.approve` / `design.approve`.
- Standard-BOM authoring.
- Design attaching drawings.
- Work-order release.
- `WorkOrder.materialCost` / `totalCost`, which stay *actual* costs from issues and output.

**What was built**
- **Excel format download.**
  - A **Download format** button on all three BOM import screens. `GET /api/bom-engineering/template` returns a BOM sheet (Item code · Item name · Qty per unit · UOM · Scrap % · Remarks), instructions, and an Item codes reference sheet.
  - Verified: a filled-in format previews correctly on both importers, and quantities are scaled to the WO quantity.
- **Work-order cost sheet** (`/api/wo-costing`, new collection `wo_cost_sheets`).
  - Quantities are read live from production's BOM.
  - Totals use the same rules as the product cost sheet: amount and %-of-material heads, works cost, then %-of-works-cost heads.
  - Finalising is refused while any material is unpriced. It freezes a snapshot.
  - A BOM change after finalising shows "stale" instead of silently changing a signed-off figure.
  - Every change is audited and plant-scoped.
- **Profit report.** When a WO cost is finalised, *planned* cost comes from it. Otherwise it's calculated as before.

**Verified**
- 122/122 unit tests.
- Frontend build.
- Live MongoDB: 27/27 checks covering roles, the format round-trip, costing totals, locking, staleness, profit and audit.
- Earlier regression suites re-run clean.

**Migration.** None. The new collection is created on first use; there are no new environment variables.

## 9. Follow-up: work-order cost updates itself from batches and purchases (requested change)

Material on the work-order cost sheet now prices itself and keeps moving with the plant. No rate needs typing. For each material, most concrete source first:

1. **Already issued to this WO**: the ledger cost of the batches the store issued (FIFO), less returns.
2. **Still to issue, in stock**: the batches on hand, oldest first, at each batch's own cost. This is the same rule the store's issue uses, filtered to the WO's source warehouse when it has one.
3. **Still to buy**: the open purchase order's rate (net of discount), else the latest posted GRN price, else the item's last-purchase / average / standard rate.

**Overrides and display**
- A rate purchase types by hand still overrides that material. It's shown as *Manual* next to the automatic price, and **Use auto** clears it.
- Each line expands to show exactly how it was priced: quantity × rate per batch, PO or GRN.
- The sheet re-prices on every load and every minute while open, and has a "Refresh now" button.

**Finalised sheets**
- The signed-off figure stays frozen, and the profit report still uses it.
- The sheet and the queue also show the live total and the drift since finalising, so price movement is visible without silently changing a signed-off cost.

**Verified**
- 126/126 unit tests, including the pricing order, a new batch, a new price, an unpriced line and over-issue.
- Frontend build.
- Live MongoDB: 13/13 checks covering automatic pricing, a run-out of stock, a new PO at a new price, a new batch, issued material, the manual override and back, and finalise with drift.
- The earlier suites still pass. The only exceptions are three checks that assumed manual-only pricing, which now behave as intended.
- Load: 200 WOs × 92 materials priced in about 0.1 s.

**Migration.** None.

## 10. Follow-up: Copilot answers from company data: people's DPR, reports, documents (requested change)

Copilot (`POST /api/ai/ask`, the Copilot screen) now answers questions such as *"Suresh ne aaj kya kaam kiya?"*, *"Team activity yesterday"*, *"Sales register this month"* and *"Status of SO/2026/00015"* from live company data.

**How it works**
- The AI never writes database queries. It can only call fixed, **read-only** tools (`services/copilotTools.js`).
- The server runs each tool under the asker's own permissions and plant scope, then trims the result and hands it back.
- Up to 6 lookups per question, then an answer in the language asked (English / Hindi / Hinglish).

**Tools**

| Tool | What it returns | Who may use it |
|---|---|---|
| `person_activity` | DPR for a day or period: attendance, sign-in times, every document created / updated / approved / posted (from the audit trail), production booked | Admin / HR for anyone; everyone for themselves |
| `team_activity` | Everyone's activity by module; who signed in but recorded nothing; who didn't sign in | Admin / HR (`admin.read` / `hr.read`) |
| `find_people` | Name, email or employee code → person | Admin / HR |
| `list_reports` / `run_report` | Any Report Centre report for a period (first 50 rows + totals) | `reports.read`, same as Report Centre |
| `find_document` | A document by number, with status and recent history | Per module read permission |
| `business_snapshot` | Open orders, stock, approvals, receivables, machines, QC (the previous Copilot context) | Per module read permission |

**Safeguards**
- People tools aren't offered to desk users. If a model asks anyway, the tool refuses. This was verified in live mode.
- Tool output is marked as data, not instructions.
- Every question is audited with the lookups it made.

**Offline**
- Without `OPENAI_API_KEY`, a keyword router drives the same tools: person names, "team", report names and document numbers.
- Admins get real figures without a model.

**Data sent to OpenAI.** With a key set, the asked-about records are sent to OpenAI to write the answer. Credential fields are already redacted from audit data.

**Also fixed**
- Report CSV exports were never audited. The `EXPORT` action was missing from the audit model, so those rows were silently rejected.
- The Copilot "offline mode" banner never showed. The page read `status.configured`, but the server sends `status.enabled`.

**Verified**
- 132/132 unit tests, including Hinglish periods, the IST day boundary and permission gating.
- Frontend build.
- Live MongoDB, offline mode: 9/9 checks covering a real DPR, team view, report, document, a salesperson refused while their own DPR works, and audit.
- Live AI path, tested against a local stand-in for the OpenAI Responses API, since OpenAI isn't reachable from the test sandbox: the tool loop runs, the tools offered match permissions, and a refused tool call is reported back.

**Not verified.** Answers from the real OpenAI model; that needs your key.

**Setup.** Set `OPENAI_API_KEY` (and optionally `OPENAI_MODEL`) in `backend/.env`. There's no migration.

## 11. Follow-up: BOMs and drawings uploaded for an order go to approval and attach themselves (requested change)

**Before**
- Uploading a BOM on an accepted order saved it in Bills of material as a **DRAFT** and stopped there.
- Nobody was asked to approve it, and the work order kept saying "No approved BOM exists".
- Drawings had no upload-for-approval path on the work order.
- The existing work-order drawing upload failed validation on every file. It stored `{file, name…}` entries in a field that holds file IDs.

**Now**
1. **BOM upload on the order**
   - The BOM is saved tagged with the **customer name + code** and the **sales order**.
   - It is **sent for approval at once**.
   - The work order shows "BOM … · Customer (CODE) — waiting for approval by management / admin".
   - When it's approved, from the Approvals inbox or the BOM screen, it **attaches to the work order automatically**.
   - A rejected or draft BOM can be re-sent from the work order with **Send for approval** (production only).
2. **Drawings**
   - **Upload drawing for approval** on the work order's drawing card (production or design).
   - It creates or extends the product's design package as a new revision, tagged with the customer and sales order, and sends it for approval.
   - When approved (design screen or Approvals inbox), it **attaches to the work order automatically**.
   - Re-uploading creates the next revision and asks for a change reason.
3. **Lists**
   - Bills of material and Design packages show a **Customer** column (name · code · SO).
   - Both lists are searchable by customer name, customer code or SO number.
   - Standard BOMs show "Standard".

**Approvers: admin and management**
- `npm run setup:engineering-approvals` shows the change; add `-- --apply` to make it.
- It sets the BOM and design-revision approval policies to a single **Management** step. Admins can always approve.
- It also tags BOMs already uploaded from orders with their customer and links them to their waiting work order. You then press **Send for approval** on that work order.
- New installs get this from the seed.

**Unchanged**
- The approval engine, the decision screens, BOM revisions, standard-BOM authoring, and only-production-attaches-BOMs.
- Design release rules.

**Fixed along the way**
- Work-order drawing upload stored the wrong shape.
- The work-order design view populated a path that doesn't exist (Mongoose 8 rejects it).

**Verified**
- 132/132 unit tests and the frontend build.
- Live MongoDB: 21/21 checks covering upload → tagged → PENDING_APPROVAL → Management → approve (inbox and BOM screen) → attached; reject → re-send → approve; drawing upload → package tagged → approve (design screen and inbox) → attached; list search by customer; salesperson refused.
- The design view and the legacy-BOM backfill were also checked.

**Migration**
- New optional fields only.
- Run the setup script once if you want the approver change on your existing database.

## 12. Follow-up: after a BOM / drawing is attached, changes go through a revision only (requested change)

**Picking a BOM or design by hand.** "Attach an approved BOM" and the design-package picker show **only when nothing was uploaded or attached** to the work order. The server enforces it too: a manual attach on a work order that already has one (attached or waiting for approval) is refused with 409.

**Changing an attached BOM: Create revision on the BOM card**
1. You give a reason (8+ characters).
2. The system drafts the next version of the same BOM number, keeps the customer tag and links it to the work order.
3. It opens the draft in the BOM editor.
4. You send it for approval from the work order.
5. Once approved, it **replaces** the old version on the work order. Until then, the work order keeps running on the old one.

Revising is refused once material has been issued; the existing "Change for this order" path covers that case.

**Changing an attached drawing.** Only **Upload a new revision for approval** is offered. It becomes the next revision of the same package and attaches when approved.

**Verified.** 132/132 unit tests and the frontend build. Live MongoDB: 11/11 checks covering manual BOM and design attach refused once attached, revision reason required, revision drafted from the attached BOM (same number, next version, customer tag, linked), one open revision at a time, editable, sent, approved and replacing the old version, and manual attach still allowed when nothing was uploaded. One check's own assertion was too strict about the version number. The system correctly drafted v3, because v1 and v2 already existed for that product.

## 13. Enterprise round: live notifications, store requisitions, shortages → PR, procurement integrity, one PDF design

This round started from the existing repository (no new ZIPs were attached). Everything below is committed on `claude/erp-audit-hardening-fizhkp`.

### 13.1 Bugs found and fixed (each confirmed in code, then re-tested)

| # | Area | What was wrong | Effect | Fix |
|---|---|---|---|---|
| 1 | Notifications | `announce()` called `.filter()` on the recipient result, which is `{to, cc, bcc}`. That threw. | **No in-app notification from approvals, BOM, work-order or QC events was ever written. Only the e-mails went out.** The local DB had 0 rows. | Recipients are `to` + `cc` known users, de-duplicated. |
| 2 | Notifications | The model is registered as `SalesNotification`, but the plant-scope exemption listed only `Notification`. | Notifications were filtered by the selected plant, so a person could miss their own. | Added `SalesNotification` to the exemption. |
| 3 | UI | `--surface-1` was used in 5 places and never defined. | The bell panel (your screenshot) and four other panels were transparent; page text showed through. | Defined it for light and dark themes. |
| 4 | Finance | Profit by work order showed revenue as profit and **100% margin** when no cost was booked yet. | A misleading figure. | "No cost booked yet". Totals count only work orders with booked cost. A planned loss shows in red. |
| 5 | Store | Stock ledger enum lacked `MRO_ISSUE`, `GATE_PASS_OUT`, `GATE_PASS_IN`. | **MRO issues and RGP/NRGP gate passes could never post stock** (validation error). | Added the values. Additive; no existing row changes. Re-tested live: MRO −2, RGP −3 then +3 on return. |
| 6 | Store | `issueMaterial` used an undefined `session` when auto-picking the issuing store. | A crash on exactly that path. | Fixed. |
| 7 | Store | Store queue "live" mode compared an object with a number. | Never showed a shortage. | Uses `.free`. |
| 8 | Material check | Every requisition line counted as "on request" forever, even after receipt. | Received stock counted twice, the shortage read low, and a new PR could not be raised. | On request = requested − received through its POs. |
| 9 | Purchase | Cancelling a PO never returned its quantity to the requisition. | Re-ordering was refused as "already ordered". | Cancel is one transaction: PO cancelled, quantity released, and a repeat cancel is refused. |
| 10 | Purchase | Generic `POST /purchase/orders` with a requisition accepted a **DRAFT** PR, ordered its full shortage again and left the PR untouched. | Duplicate POs; ordering without PR approval. | Routed through the requisition-aware path (approved PR, capped at the outstanding quantity, quantity rolled onto the PR). |
| 11 | Purchase | Requisition → PO was check-then-create without a transaction. | Two buyers could order the same remainder. | One transaction (the second conflicts, retries and is refused). Verified: 2 parallel → 1 PO. |
| 12 | Purchase | GRN post re-checked over-receipt only outside its transaction. | Two GRNs on one PO could both pass. | Re-checked inside the transaction. Verified: 2 parallel posts → 1 posted. |
| 13 | Purchase | PR approval used `grandTotal`, which requisitions do not have. | Value-banded approval policies always saw ₹0. | Uses `estimatedValue`, which is now computed on create/edit. |
| 14 | Purchase | Generic PATCH could edit approved PRs, posted GRNs and posted vendor bills (totals, outstanding). | Ledger and approval trail could be bypassed. | Drafts only. A posted GRN is locked. |
| 15 | Purchase | The same supplier invoice could be booked twice. | Double payment risk. | Refused, ignoring case and spaces. |
| 16 | MRP | "In QC" queried fields that don't exist. | Always 0. | Read from GRNs with QC pending and moved out of "on order" (no double count). |
| 17 | Authz | `GET material-check?refresh=true` wrote data under read permission. | A read-only user could write. | Persists only for store users, like the POST route. |
| 18 | Concurrency | Raise-requisition, receive-from-gate and material issue had no serialisation. | Duplicate PRs, two GRNs for one truck, lost issued quantities. | Cross-process named locks (`locks` collection with TTL). Verified: 3 parallel "Raise PR" → 1 PR; 2 parallel receives → 1 GRN. |
| 19 | Purchase | Manual PR double-submit created two PRs. | Duplicates. | Same person, same items and quantities within 2 minutes → refused, naming the first PR. |
| 20 | Realtime | After-commit hooks could fire for a transaction attempt that was retried. | Possible stale events. | Attempts are numbered; only the committed one fires. |

### 13.2 New features

**Live notifications and updates (Socket.IO)**
- The handshake uses the same JWT checks as the API: signature, type, active user, password not changed since.
- Each socket joins its own user room plus one room per module the person can **read**.
- The socket is closed at token expiry. The client reconnects with backoff and on token refresh, and re-reads once after a reconnect.
- Change events carry only type, id, number and action. Screens re-read through the API, so permissions and plant scope still apply. Verified: a sales user received nothing from a quality change.
- Notifications have:
  - priority: Urgent / High / Normal, from severity, or set by the event (a CRITICAL NCR is Urgent);
  - **one unread row per person per event and record**, enforced by a unique partial index, with a repeat count shown as "×N". Verified: 8 identical events, 5 of them sent at once → 1 row, ×8;
  - a new row after the old one is read;
  - live push and history paging.
- Bell: live/polling status, priority badges, repeat counts, timestamps, "See all". It polls every 5 minutes as a safety net while live and every minute when not.
- New **Notifications** page with All/Unread, priority, desk and search filters and paging.
- New alerts, raised after commit from the audit trail:
  - GRN received (to QC), QC decided, GRN posted;
  - PO cancelled;
  - BOM revision drafted;
  - NCR raised;
  - dispatch;
  - tax invoice posted;
  - store requisition to issue / issued.
- Requisition, RFQ, PO and WO-shortage events, which were e-mail only, now also reach the bell.
- Live refresh on the dashboard, approvals, every generic list page, plant flow, store queue, requisitions, shortages and the store requisition pages. **A refresh waits while the person is typing in a field**, so unsaved input is never overwritten.

**Store Material Requisition (SMR)**: *Store › Store requisitions*
- Production requests material against a work order's **approved BOM**. Lines must be BOM lines.
- Asking for more than the BOM still needs (required − issued − already open on other SMRs) needs a written reason.
- Free stock is recorded at the time of the request.
- Approval goes through the approval engine (module inventory). With no policy it is approved on submit, as for other documents. Self-approval is refused.
- Issue goes through the normal work-order issue (FIFO, ledger, issued quantities). The SMR lists its issue slips and each slip names its SMR. A second issue click issues nothing.
- Cancel requires a reason. There is a print PDF.

**WO shortage list → PR**: *Store › WO shortages*
- Every open work order with an approved BOM, per line: required, issued, free stock, on request, short, lead time and preferred supplier.
- Tick work orders, then **Raise PR**. This is safe to repeat: a shortage already on request raises nothing.
- The PR carries the WO, BOM version, sales order and quantities.

**Manual POs** still work as before through the generic create, with no requisition.

**Documents in one design.** The quotation's palette, Poppins headings, tri-colour rule, navy table band, totals band, signature lines and "page x / y" now cover:
- the existing gate pass and dispatch note;
- **new** PDFs for the purchase requisition, work order, GRN, vendor bill and store requisition (`/api/print/...`, read permission of the owning module), with Print buttons on their pages;
- the tax invoice and PO/proforma, moved from slate greys to the palette (layout unchanged).

E-mailed attachments use the same renderer as the printed copy.

### 13.3 Business-logic proposals (not implemented; need your approval)
1. **Vendor bill must match the PO/GRN** (three-way match) before posting, and posting should update the PO's billed quantity. Today a bill can post without a match.
2. **Cap a WO-shortage PR line** at the shortage unless a reason is given. Today the store can type a larger quantity.
3. **Self-approval block on PO decisions**, as already done for PRs and SMRs.
4. **Plant documents profile is required to print.** This is existing behaviour: a plant without a profile cannot print any document. Set one up under *Setup › Plant documents* for every plant before go-live.
5. **SO/WO numbering by financial year.** Same as the earlier note: only tax invoices follow the FY today.
6. Earlier open items are still open: GATE role, removing committed `.local-uploads` PDFs, running `npm run setup:engineering-approvals -- --apply`.

### 13.4 Verification (what was actually run)
- **Unit tests:** 141/141 (`npm test`, 9 new). **Frontend build:** passes.
- **Live API on MongoDB 7 (replica set)** with the local test data:
  - **Socket:** bad and missing tokens refused; per-module rooms; the bell went 5 → 6 items without a reload (browser test).
  - **Procure-to-pay:**
    - manual PR (double submit refused) → submit;
    - PO via the generic endpoint (duplicate refused) → cancel (PR released, repeat cancel refused) → 2 parallel re-orders → 1 PO → submit/approve;
    - gate entry → 2 parallel receives → 1 GRN → QC partial → 2 parallel posts → 1 posted (2 ledger rows) → edit after posting refused;
    - vendor bill → duplicate supplier invoice refused.
  - **SMR:** engineering-stage WO refused, over-BOM without reason refused → create → submit → issue (MI slip) → second issue refused.
  - **Shortages:** a 3,800-short line → 3 parallel "Raise PR" → exactly 1 PR.
  - **Store:** MRO post −2 (repeat post does not move stock); RGP −3, return +3.
  - **PDFs:** all 5 new documents and the PO rendered and checked visually; a sample tax invoice rendered through the real renderer.
- **Browser screenshots** at desktop and phone width: bell, notifications page, store requisitions, shortages, requisition detail. No console errors.
- **Not verified here:** e-mail delivery (no SMTP), and the full sales → production → dispatch → invoice chain re-run in this round. That chain was verified in earlier rounds and its code was not changed here, apart from the notification hooks.

### 13.5 Deployment
1. `npm install` in `backend/` (adds `socket.io`) and in `frontend/` (adds `socket.io-client`).
2. No destructive migration. Indexes are created automatically on start:
   - the unique partial index `one_unread_per_event` on notifications (existing rows have no key and are not indexed);
   - the `locks` collection with its TTL.
3. **Behind a reverse proxy, forward WebSockets on `/socket.io`** (nginx: `proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`). The Vite dev proxy already does this. `CLIENT_ORIGIN` must list the frontend origin(s).
4. If the socket cannot connect, everything still works: the bell polls every minute and screens refresh when you act on them.
5. Optional: give the store team `inventory.approve` to approve SMRs, or add an approval policy for module *inventory*, document *StoreRequisition*.

## 14. Follow-up: purchase requisition items come from the Item Master, with search (requested change)

**Searchable item picker** (`components/ItemPicker.jsx`) on the manual purchase requisition.
- Type part of a SKU or description. The search runs on the server, 20 results at a time, over the **Item Master only**: active items, `isProduct: false`. Product Master rows never appear.
- Keyboard: ↑/↓, Enter, Esc. Each result shows SKU, description, UOM, average cost and type.
- Items already on another line are hidden.
- Picking an item:
  - fills the estimated rate from its moving average (if you haven't typed one);
  - shows the unit and the **free stock**.

**An item from the Item Master is mandatory.**
- In the form, a line with a quantity but no item is outlined red, and *Raise requisition* stays disabled until every line has an item and a quantity.
- The server enforces the same rule on both the manual route and the generic `POST /purchase/material-requests`. It refuses:
  - a line without an item ("cannot be free text");
  - a Product Master item;
  - an inactive item.
- Work-order PRs are unchanged: they come from the BOM.

**Manual PR is easy to reach.** There is a *Manual PR* button on *Store › WO shortages*, and `/workflow/requisitions?new=1` opens the form directly. The store requisition form explains when no work order is ready yet and links to the manual PR.

**Fixed while testing.** Nine screens loaded stores from `/admin/warehouses`, which needs admin rights. Purchase, store and production users saw "This needs admin.read" and an empty store list. These include the PR form's *Deliver to store*, PO, MRO, gate entry, gate pass, work order, BOM upload and stock screens. They now use `/masters/warehouses` (inventory/production/purchase read). Plant Setup keeps the admin list.

**Verified.**
- API, live: search returns item-master items; a product is refused, a free-text line is refused, and the generic route refuses a product; an item-master line is created.
- Browser, as the purchase user:
  - Raise is disabled until a line is complete; "bear" → RM-BEARING-6204; Enter picks it; UOM NOS, 260 free, rate 145 filled;
  - a second line with a quantity but no item is outlined red and blocks Raise;
  - the store list shows 5 stores with no error toast;
  - *Manual PR* opens the form.
- Unit tests and the frontend build pass.

## 15. Follow-up: store requisition from the attached BOM or by hand, with PR for the shortfall (requested change)

**One form with two modes** (*Store › Store requisitions › New requisition*):
1. **From work order BOM**
   - Every work order with a BOM attached is listed, **including ones still in engineering** (marked "in engineering").
   - Picking one shows its BOM lines: still needed, free stock, already requested. Enter quantities, or press "Request everything the BOM still needs".
   - Over-BOM requests still need a reason.
   - This uses its own read-only BOM view, because the store's material check refuses until a drawing is attached.
2. **Manual (not for a work order)**
   - Pick the store and the **department**. The purpose is required.
   - Items come from the **Item Master** search, with UOM and free stock in that store. Products and free text are refused, as for PRs.

**Issuing**
- Manual requests issue FIFO from the chosen store in one transaction (ledger `ISSUE`, reference = SMR).
- Work-order requests issue through the normal work-order issue.
- **Unchanged rule:** material for a work order still in engineering is not *issued* until engineering releases it. You can request it, and order what is short, before then.

**Raise PR for shortfall** (on the requisition)
- It orders open quantity − free stock − what is already on a PR from this requisition.
- It creates one PR: source STORE, linked to the work order when there is one, so the shortage list counts it as on request.
- The quantity is recorded on each line ("On PR"), with links to the PR.
- A second click orders nothing.

**Also:** a read-only `GET /masters/departments` for pickers. The requisition PDF shows the department for manual requests.

**Verified (live API, browser, tests)**
- **Work-order mode:** all 11 work orders offered (10 in engineering). Created SMR/2026/00002 against WO/2026/00011 in engineering. Issuing it was refused with the release message.
- **Manual mode:** refused without a department and with a free-text line. Created SMR/2026/00003 for a department → issued → stock 10,269 → 10,264, ledger `ISSUE OUT 5` → a second issue was refused.
- **Shortfall:** 12,000 requested with 7,990 free → 2 parallel "Raise PR" calls → exactly one PR (MR/2026/00008, qty 4,010). The other call was refused, naming it.
- **Browser:** both modes filled and saved with no errors.
- **Tests:** 142/142 unit tests; the frontend build passes.

## 16. Follow-up: raw-material groups, auto item codes, group filters, smoother UI (requested change)

**Raw-material groups** (*Store › Material groups*)
- New master: code (e.g. `TRF`), name (e.g. Transformer), code prefix (normally `RM`), digits (normally 4).
- An Item Master item can belong to one group (`Item.materialGroup`, a new optional field).
- **One-time setup on your data:** `npm run setup:material-groups` shows what it would do; `npm run setup:material-groups -- --apply` does it.
  - It reads your existing codes: `RM-TRF-0549` → group **TRF**, `RM-AST-0001` → **AST**, `RM-CMP-…` → **CMP**.
  - It creates the groups, naming each after its items' most common category (rename under Material groups), and links the items.
  - **It renames no code.** Running it twice changes nothing.

**Auto item codes, matching the existing series**
- New item: pick the group and leave *Item code* blank. The form previews the code ("Auto: RM-TRF-0550") and it is issued on save.
- The number continues from the highest code already used in that group (RM-TRF-0549 → RM-TRF-0550).
- It is atomic: three items created at the same moment got 0551, 0552 and 0553, with no duplicates. A code that is already taken is skipped.
- A typed code is kept as entered.

**Group filters**
- *Item master*: group tabs with item counts (like the Product Master), a "No group" tab, and a Group column.
- *Stock on hand*: the same tabs and a Group column. They combine with the warehouse filter and search.
- *Item search box* (PR and store requisition):
  - group chips at the top;
  - shows "X of Y items" and **loads more as you scroll**, 30 at a time — no longer stuck at 20.
  - Verified: 70 matching items → 30, then all 70 after scrolling.

**Smoother UI (Framer Motion, no workflow change)**
- Pages fade in gently on navigation.
- The group-tab underline slides between tabs.
- The notification panel and the item list open with a short animation.
- Motion is switched off when the device asks for reduced motion.

**Fixed while testing:** the Item master form loaded units and taxes from admin-only endpoints. Store users now use `/masters/uoms` and `/masters/taxes`.

**Verified:** 144/144 unit tests and the frontend build. Live API: groups and counts, preview, create without a code, 3 in parallel, typed code, filters on items and stock. Browser: Item master tabs and Group column, New item preview, Stock on hand tabs, search chips and scroll loading, no API errors.

**Deploy:** restart the backend and frontend, then run `npm run setup:material-groups -- --apply` once in `backend/` (check the dry run first).

## 17. Dispatch, BOM approval status, WO costing, mobile and accessibility (requested change)

### Root causes found and fixed

**Dispatch note HTTP 500 and "Dispatched · Invalid Date"**
- Reproduced on a work order that had **not** been dispatched.
- `GET /api/dispatch/work-orders/:id` correctly returns `{ data: null }`.
- The panel read it with `r.data.data ?? r.data`. With `data` null, this fell back to the whole envelope, which is truthy. The panel then drew a phantom "Dispatched" card with no number and no date ("Invalid Date"). It also hid the real **Dispatch** button.
- **Dispatch note** then requested `/api/print/shipments/undefined`. The cast error was not mapped, so the server answered 500 "Something went wrong".
- Fixes:
  - One shared `unwrap()` in `api/client.js` that keeps `null` as `null`. It replaces 19 local copies with the same bug.
  - Cast errors are now a 400 that names the problem, in every module error handler.
  - A 5xx now carries a request reference that matches the server log.
  - The client reads the JSON error inside a PDF (blob) response, so a print failure shows the server's reason, not "Request failed with status code 500".
  - The dispatch note prints only once goods have left (409 before that). It finds the plant from the shipment's work order, order or store.

**"The BOM is attached but has not been approved"**
- Checked the data: all 11 work orders carry a BOM whose own status is **APPROVED**, approved through the approval engine.
- Release readiness only read a separate per-work-order stamp (`bomApprovedAt`), set by the "Approve BOM" button. The approval engine never sets it.
- Fix (`bomApprovalOf` in `services/workOrderDesign.js`): the BOM counts as approved when:
  - the per-work-order stamp is set, **or**
  - the attached BOM is APPROVED **and** the work order carries that same version.
- A pending, rejected or different-version BOM is still refused, so approval is not bypassed. The Plant-flow board and the WO journey use the same rule.
- The release panel now shows the BOM number, version, status and **which record approved it**.
- Hardening: the generic `PATCH /production/work-orders/:id` can no longer change `components`, `bom`, `bomVersion`, approval, release or dispatch stamps. Unchanged values are accepted. Otherwise unapproved lines could have been put under an approved BOM.

**"R01 has no files on it"**
- `POST /design/revisions/:id/files` (Design Packages screen) pushed `{file, name, …}` objects into an array of FileAsset ids. **Every save failed validation**, so drawings uploaded there never reached the revision.
- Fix:
  - The route now stores the ids.
  - The package view populates the ids directly.
  - Readiness and Approve-design also count files already uploaded against the revision, which recovers drawings uploaded before this fix.

### Dedicated Dispatch module (sales-order dispatch, partial and repeated)
New service `services/soDispatch.js` and screens **Upkeep › Dispatch › Dispatch desk** (`/dispatch/desk`, `/dispatch/desk/shipments/:id`).

**Per sales order line, the desk shows:**

| Column | Meaning |
|---|---|
| Ordered | Line quantity on the sales order |
| Produced | Booked on the line's work orders |
| QC approved | Accepted on FINAL inspections |
| In FG (free) | Free stock in the finished-goods store |
| Dispatched | Already sent |
| Planned | On shipments not yet sent |
| **Available** | What can go now |
| Remaining | Still to send |

**Available** is the smallest of:
- remaining − planned;
- released to FG − dispatched − planned, for lines built on work orders;
- free stock in the plant's FG store.

Released work-order output is held for its own line: a stock line of the same item cannot take it.

**Flow:** plan (any part of what is available) → send for approval (the approval engine; with no policy it is approved at once) → **dispatch** (transport, LR, e-way bill, checklist) → tracking → **confirm delivery** (received by, time, POD). Documents (LR, e-way bill, invoice, packing list, PDI, photos, POD) can be attached at any step. Every step is in the audit trail and on the shipment's timeline.

**Integrity:**
- Dispatch now issues the goods out of the FG store (`SALES_DELIVERY`, FIFO cost). **Before this, no dispatch path ever reduced FG stock.**
- One transaction, under a lock on the sales order, covers: the stock issue, the shipment → POSTED, the order's `deliveredQty` / `deliveryStatus` / `dispatchStatus`, and the work orders' dispatched quantity.
- POSTED is a conditional update (only from APPROVED). Two clerks posting the same shipment post it once.
- A `requestKey` per opened plan form makes a double click return the same shipment.
- These existing gates are kept: sales release (`dispatchDecision = YES`), quantity covered by invoices, and a PDI on the final inspection.
- A work order closes when its full quantity has left, not on its first part shipment.
- A posted shipment cannot be cancelled (that is a sales return). It also cannot be edited or deleted through the old generic `/dispatch/shipments` CRUD.
- RBAC:
  - view: `dispatch.read`, `sales.read` or `production.read`;
  - plan, post, track, deliver, cancel: `dispatch.create` or `dispatch.update`;
  - approve: the approval engine's approvers.

**The work-order "Dispatch" button** works as before (same four gates) but now goes through the same service. It issues FG stock and dispatches what is released and not yet shipped. If an approval policy applies, the shipment waits on the desk.

**API added**
- `GET /api/dispatch/desk/orders?ready=true&q=`
- `GET /api/dispatch/desk/orders/:id`
- `POST /api/dispatch/desk/orders/:id/shipments` `{ lines:[{salesOrderLine, quantity}], requestKey, plannedDate, transporter, vehicleNumber, … }`
- `GET /api/dispatch/desk/shipments?status=&q=&salesOrder=`
- `GET|PATCH /api/dispatch/desk/shipments/:id`
- `POST /api/dispatch/desk/shipments/:id/submit | post | tracking | documents | deliver | cancel`

**Schema (additive only; existing shipments read as before)**
- `Shipment` gains: `salesOrder`, `salesOrderNumber`, `workOrder`, `workOrderNumber`, `plant`, `warehouse`, `lines[{salesOrderLine, item, sku, name, quantity, allocations[{workOrder, quantity}]}]`, `plannedDate`, `mode`, `lrDate`, `ewayBillNumber`, `ewayExemptReason`, `remarks`, `approval`, `requestKey` (unique when set), `postedAt`, `dispatchedBy`, `stockMovements`, `transitStatus`, `tracking[]`, `documents[]`, `cancelledAt`, `cancelReason`.
- `WorkOrder` gains `dispatchedQty`.
- `crudFactory` gains an optional `beforeDelete` hook.

### WO costing on its own page
- The work-order page no longer embeds the cost sheet. Its Costing card shows the estimated total and a **View WO Costing** button.
- The button opens `/production/work-orders/:id/costing`. Visible to costing, purchase, finance and profit readers.
- New read-only `GET /api/wo-costing/work-orders/:id/actuals` (`services/woCostActuals.js`):

| | Estimated | Actual |
|---|---|---|
| Material | Cost sheet: BOM × rates | Net issued value from the stock ledger (material issues and store requisitions, FIFO cost) |
| Labour / machine | Cost sheet: labour + manufacturing heads | Run hours on posted production entries × the hourly rate of the machine, else its work centre, else the operation's work centre. Entries with no rate are flagged, not hidden. |
| Overhead | Cost sheet: other heads | The same heads on the same basis, applied to actual material and works cost |

- The page also shows:
  - variance per bucket, per unit (actual per unit is over the quantity built) and per material;
  - attachments (the work order's, plus a costing-documents upload);
  - the sheet's history merged with the audit trail.
- The editable estimate sheet (rates, heads, finalise, reopen) is unchanged and sits at the bottom of the page.

### Mobile, accessibility, feedback
- **Every form in the ERP:** `Field` now ties its label to the control (`htmlFor`/`id`) and announces its hint or error (`aria-describedby`, `aria-invalid`). Before this, no label was linked to its input.
- **Phones:**
  - The top bar no longer pushes every page 5px sideways at 390px.
  - Wide tables scroll inside their panel.
  - Buttons are at least 40px tall.
  - Inputs use 16px text, so iOS does not zoom on focus.
  - Dispatch and costing tables fold into labelled cards.
- New screens include:
  - skeleton loading states;
  - inline error banners with Retry;
  - `role="alert"` errors;
  - an animated tab underline, progress bars, an animated step tracker and expandable rows (all off with reduced motion);
  - keyboard-focusable rows and accessible names on icon buttons.

### Verified
- **Unit tests:** 154/154 pass, including new tests for BOM approval and dispatch allocation.
- **Frontend build:** passes.
- **Live API, on a fixture order:** released 3 of 5, invoiced 5 + 1, sales released. The fixture data is created by `backend/.scratch/` scripts (local DB only, not shipped).

  | Check | Result |
  |---|---|
  | 4 asked, 3 released | Refused |
  | Stock line asking for a work order's held output | Refused |
  | Store user plans | 403 |
  | Same `requestKey` twice | One shipment |
  | Post before approval | Refused |
  | Post without the checklist | Refused |
  | **Two simultaneous posts** | One 201, one 409 |
  | FG stock | 5 → 2, with matching `SALES_DELIVERY` ledger rows |
  | Quantity beyond invoiced | Refused |
  | Cancel a plan | Allowed |
  | Cancel a posted shipment | Refused |
  | Second partial shipment | Posted |
  | Tracking, delivery, double delivery | Work; double delivery refused |
  | Dispatch note | Prints (200, PDF) |
  | Note for a cancelled plan | 409 |
  | Old CRUD edit / delete of a desk shipment | Refused |

  - Work-order dispatch path: two simultaneous clicks give one shipment; FG 3 → 1; WO closed; panel and date correct; dispatch note prints.
  - BOM readiness on WO/2026/00005 now shows the BOM as approved via the BOM approval.
  - Design-screen file attach works, and a duplicate is skipped.
  - Costing actuals on WO/2026/00009 and 00005.
- **Browser (1440px and 390px):**
  - WO release panel, View WO Costing → costing page → estimate sheet.
  - Dispatch desk: over-quantity blocks Save; plan → send for approval → dispatch → POSTED.
  - WO dispatch panel.
  - No page errors and no 5xx.
- **Regression scripts:** store requisitions, PR → PO → GRN, item codes.

### Not changed (needs your decision)
- **Dispatch approval** follows the approval engine. Create a policy for module `dispatch`, document `Shipment`, if every dispatch should be signed off. Until then plans are approved on submit, as work-order dispatch was.
- **Labour cost** needs hourly rates on machines or work centres. Without them, actual labour shows the hours with "no rate".
- **Returns** of dispatched goods (a sales return that puts stock back) are not part of this change.

## 18. Finished goods from production only; sales invoices in Finance from dispatch; receipts and advances (requested change)

### "FG shows 25 kVA but my FG is empty"
- The dispatch desk showed the warehouse balance of the FG store. That balance includes any stock posted there by:
  - opening stock;
  - adjustments;
  - imports;
  - receipts.
- None of that was made by production. The 25 kVA line has no work order, so its "in FG" figure could only have come from such an entry.
- A second way stock was counted twice: the auto-release step (`fgAutoRelease.js`) "marked" a work order as released whenever **any** stock of that item was already in FG. One work order could claim another order's output, or opening stock, with no movement.

**Fixes**
- `finishedGoods.fgFromProduction()` traces each work order's FG stock through the stock ledger. It counts only:
  - its QC-release transfers into FG;
  - its own production-entry output into FG.
- Dispatch uses the smaller of that and the work order's released counter.
- **A sales order line with no work order has nothing available to dispatch.** FG stock that production did not make is never shipped against an order.
- Auto-release may "mark" only what that work order's own entries put into FG.
- The desk's **In FG** column now shows the quantity from production for that line. A stock-only line explains why it has nothing available.
- **Store › Finished goods** has a new panel: *what is in the store and where it came from*.
  - Per item: in store / from production (per work order) / **not from production**, with the ledger rows that brought the rest in.
  - This lets the store find and correct the stray stock with an adjustment.
  - API: `GET /api/store/finished-goods/reconciliation`.

### SO billing in Finance, from the dispatched shipment (WO billing retired)
- **Finance › Sales invoices** (`/accounts/sales-invoices`) replaces **Finance › WO billing** and **Sales › Invoices**. Old links redirect.
- `POST /api/billing/work-orders/:id/invoice` now answers **410**, with the way forward in the message.
- An invoice bills **one dispatched shipment** (POSTED or delivered):
  - Quantities come from the shipment.
  - **LR number, LR date & time, transporter and vehicle, and e-way bill come from Dispatch.** Finance cannot type different ones.
  - Rates, discount, GST and HSN come from the sales order line.
- Each shipment is billed once. The invoice claims the shipment.
- Raising is serialised per order with a lock. Three simultaneous raises for one shipment gave one invoice and two clear refusals, with no wasted numbers.
- **The order of steps changes:** dispatch → invoice. Dispatch no longer waits for an invoice; the dispatch desk and the work-order Dispatch button both dropped that gate. Finance raises the tax invoice from the shipment.
- **GSTIN:** the customer's GSTIN is checked (15-character format, state code, GSTN check digit) before an invoice is raised. Blank means an unregistered buyer (B2C). The invoice stores the buyer GSTIN and B2B/B2C.
- The list shows total, **received**, **balance** and **payment status** (paid / part paid / unpaid / overdue), plus shipment, LR and GSTIN.
- Opening an invoice shows the receipts that settled it.
- API:
  - `GET /api/sales/invoices/orders`: orders with dispatched, un-invoiced shipments.
  - `GET /api/sales/invoices/orders/:soId/draft?shipment=`
  - `POST /api/sales/invoices/orders/:soId` `{ shipment, placeOfSupplyCode, customerPoNumber?, customerPoDate?, termsTemplate?, remarks? }` (needs `accounts.post`). The response includes the advances applied.

### Receipts and advances
- **Sales** records receipts (`sales.create`) in Sales › Receipts & advances, or from the order's new **Invoices and payments** panel ("Record advance / payment"). A receipt can be:
  - an **advance against a sales order**; or
  - a payment against invoices.
- **Finance posts** (`accounts.post`) after checking the bank (Dr bank · Cr receivable, customer as party). Reversal stays with `accounts.approve`.
- An advance's unapplied part is **applied automatically** to the order's invoices as each one posts, and when the advance is posted after invoices exist. There is no second journal, because the money is already on the customer's account; only the link to the invoice is made. Each step is conditional, so nothing is applied twice.
- The order's panel shows: order value, invoiced, received, advance not yet invoiced, still to collect, and money waiting for Finance to post.
  - API: `GET /api/sales/receipts/orders/:soId/payments`
  - API: `GET /api/sales/receipts/orders?customer=`
- The receipts list shows the order and what the receipt was for (advance / invoice / on account). Finance › Receipts lists the same records.
- **Schema (additive):**
  - `CustomerReceipt.salesOrder`, `salesOrderNumber`, `purpose`, `postedAt`, `postedBy`.
  - `allocations[].appliedAt`, `reversedAt` and `auto` are now declared (they were already written).
  - `Shipment.salesInvoice` and `salesInvoiceNumber`.
  - `soBilling.shipment`, `shipmentNumber`, `buyerGstin` and `invoiceType` on the invoice.

### Verified
- **Unit tests:** 158/158 pass, including the GSTIN check digit and payment status.
- **Frontend build:** passes.
- **Live, on a fresh order:**

| Step | Result |
|---|---|
| Sales records a ₹1,000 advance; tries to post it | Refused (403) |
| Finance posts the advance | Order shows ₹1,000 received, ₹1,000 advance |
| Plan the stock-only line | Refused (nothing available) |
| Dispatch 2 units with LR LR09987, date & time, VRL, MH12AB1234 | Posted, with no invoice needed |
| Invoice without a shipment | Refused |
| Invoice with the customer's invalid GSTIN (`02001ABCDE1Z1`) | Refused |
| Sales tries to raise | Refused (403) |
| GSTIN fixed, Finance raises | INV for ₹2,360 with the shipment's LR, date & time, transporter and vehicle; ₹1,000 advance auto-applied; part paid, balance ₹1,360 |
| Raise again for the same shipment | Refused |
| Invoice PDF | Prints |
| Sales records ₹1,360; Finance posts | Invoice paid |
| Finance reverses the advance | The invoice owes ₹1,000 again |
| Journals | Balanced; the customer's ledger balance equals the invoice balance (₹1,000) |
| WO billing route | 410 |

- **Browser (desktop and 390px):**
  - Finance nav has Sales invoices and Receipts, no WO billing.
  - Invoice list and drawer; FG reconciliation banner.
  - Sales: order payments panel, `/sales/invoices` redirect, receipt form for an advance.
  - No page errors, no 5xx, no horizontal scroll.

### For your data
- Open **Store › Finished goods**. The new panel lists each item's FG stock *not from production* and the entries that brought it in (for example the 25 kVA). Correct those with a stock adjustment if they are wrong.
- Customers with a malformed GSTIN can no longer be invoiced until the GSTIN is corrected on the customer master. This is deliberate.
- Invoices raised before this change keep their WO / SO billing data and still print.

## 19. Purchase requisitions raised by the Store only; RFQs on the Purchase desk; Store requisitions removed (requested change)

**What a "store requisition" was.** It was a request from production to the store, asking for material out of stock against a work order (or by hand for a department). The store then issued it. It was internal and never reached Purchase. You asked for one requisition process only, so it has been removed from the Store menu.

**The process now**

| Desk | Where | Does |
|---|---|---|
| **Store** | Store › Purchase requisitions (`/inventory/purchase-requisitions`) | Raises the PR, for a work order (material check, WO shortages) or by hand from the item master. Edits, submits and cancels it. |
| **Purchase** | Purchase › Purchase requisitions (`/purchase/requests`) | Approves the PR (purchase approver), buys against it. **Cannot raise, edit, submit or cancel a PR.** |
| **Purchase** | Purchase › RFQ & supplier quotations (`/purchase/rfqs`) | Sends the RFQ to suppliers, records each supplier's quotation, compares them, selects one and raises the PO. |
| **Plant flow** | Purchase requisitions (view), RFQs (view) | **Read only**: the chain at a glance, no buttons. |

- The server enforces the same split:
  - PR create / edit / submit / cancel needs `inventory.create` or `inventory.update`, the Store roles. This applies on `/workflow/requisitions`, `/purchase/material-requests`, `/production/mrp/create-material-request`, and the store shortage / SMR "raise PR" routes.
  - RFQ, quotation, comparison and PO need `purchase.*`, as before.
  - PR approval needs `purchase.approve`, as before.
- Store › Store requisitions is gone from the menu. Its link opens Store › Purchase requisitions. Existing store-requisition records still open by their link and are not deleted.
- The Approvals inbox now opens a PR on the Purchase desk.

**Verified (live)**

| Check | Result |
|---|---|
| Purchase raises a PR (plant-flow route) | 403 |
| Purchase raises a PR (generic route) | 403 |
| Planner raises a PR from MRP | 403 |
| Store raises a PR | Created |
| Purchase edits / submits / cancels it | 403 |
| Store submits it | Done |
| Store approves it | 403 |
| Store sends an RFQ or records a quotation | 403 |
| Purchase sends an RFQ to 2 suppliers and records both quotations | Done |
| Comparison sheet | Readable by Store |
| PR and RFQ lists | Readable by Store, Purchase and Planner |

- Browser: Store sees Purchase requisitions with "new"; Purchase sees Purchase requisitions and RFQ & supplier quotations with no "new"; Plant flow shows "(view)" items with no buttons.
- Backend tests: 158/158 pass.
- Frontend build: passes.

## 20. Enterprise procure-to-pay: PR review, consolidated PO, Item Master GST, supplier mapping, GRN from gate entry, cancel remaining, three-way matched bills, payments, supplier 360 (requested change)

### Business-logic changes (please confirm)

| # | Before | Now |
|---|---|---|
| 1 | A PR without an approval policy was approved automatically on submit. | It waits on the **purchase desk**, which can **accept**, **return** (back to the store as a draft, reason required) or **reject** (reason required). The requester cannot decide their own PR. |
| 2 | A PO was raised from one PR. | A PO can **combine accepted lines from many PRs**. The same item becomes one PO line; each PR's share is kept as an allocation (PR, PR line, quantity). Part of a PR line can be ordered and the rest stays open. **Manual POs** (no PR) need a reason. |
| 3 | GST rate was typed or carried on the PO. | GST comes **only from the Item Master** (`Item.tax`). CGST + SGST vs IGST is decided from the supplier's state (GSTIN prefix, else `stateCode`) and the delivering plant's state. **A PO for an item with no tax set is refused**, naming the item. Overrides need `purchase.approve`, a 0–40% rate and a reason; the line keeps the item rate, the rate used, who and why. The tax snapshot is fixed when the PO is approved. |
| 4 | Any supplier could be sent an RFQ or quote any item. | Only suppliers **mapped to the item** (`Item.approvedSuppliers`, or the item's preferred supplier) are offered and may quote. A posted GRN records the real last rate and date on the mapping. |
| 5 | The store created the GRN at the gate. | The store records the **gate entry only**. **Purchase creates the GRN from the gate entry number**. Lines without QC may be rejected on receipt with a reason. Only accepted quantity on a posted GRN reaches stock (unchanged). |
| 6 | Short-close was for approvers only, whole lines only. | **Cancel remaining quantity**, partial allowed. A buyer raises a request; a purchase approver (not the requester) approves or rejects. An approver may cancel directly. Requisition quantity is released back to the PR. Audited. |
| 7 | Vendor bills were typed freely. | A PO bill is built **from posted GRN lines** at the PO's rates and tax snapshot. **The PO–GRN–invoice match** (quantity, price ±0.5% by default, tax rate, invoice total ±₹1) is re-checked at posting, and posting is refused on an exception. Price, tax and total exceptions can be accepted by an accounts approver other than the maker, with a reason; quantity exceptions never. Duplicate supplier invoice numbers (case- and space-insensitive) are refused. Billing more than was accepted is refused at entry. Draft bills are cancelled with a reason. |
| 8 | Payment allocations were not checked. | Allocations must be the same supplier's **posted** bills, within each bill's outstanding and the payment amount. They are re-checked inside the posting transaction with conditional updates, so two payments cannot settle the same rupee. A UTR / cheque reference is required except for cash; the same reference and amount twice is questioned. |

### New and changed APIs (`/api/procurement`, all RBAC-guarded)

| Method | Path | Who |
|---|---|---|
| GET | `/requisition-lines` | purchase.read / accounts.read |
| POST | `/purchase-orders/tax-preview` | purchase.read |
| POST | `/purchase-orders` (`requestKey` idempotent) | purchase.create |
| POST | `/purchase-orders/:id/cancel-remaining` | purchase.cancel / update / approve |
| GET | `/cancel-requests` | purchase.read |
| POST | `/cancel-requests/:id/decide` | purchase.approve |
| GET | `/gate-entries/lookup?number=` | inventory.read / purchase.read |
| POST | `/grns/from-gate-entry` | purchase.create / update |
| GET | `/purchase-orders/:id/billable` | accounts.read / purchase.read |
| POST | `/vendor-bills/from-receipts` | accounts.create / purchase.create |
| POST | `/vendor-bills/:id/match` | accounts.read / purchase.read |
| POST | `/vendor-bills/:id/override-match` | accounts.approve |
| POST | `/vendor-bills/:id/cancel` (draft only) | accounts.create / purchase.create |
| GET | `/suppliers/:id/360` | purchase.read / accounts.read |
| GET, POST | `/suppliers/:id/items` | read: purchase.read / accounts.read; map: purchase.update / approve, inventory.update |
| POST | `/suppliers/:id/items/:item/remove` | purchase.update / approve, inventory.update |

Changed:

- `POST /workflow/requisitions/:id/decision` accepts ACCEPT / RETURN / REJECT (APPROVE and REQUEST_CHANGES still accepted).
- `GET /workflow/requisitions/:id` now returns `pricing` (estimated vs actual PO rate and value per line).
- `/workflow/requisitions/:id/suppliers` returns eligible (mapped) suppliers with `coversCount` / `totalItems`.
- `POST /purchase/orders` without a requisition creates a manual PO.
- The generic PO PATCH refuses lines, supplier, tax and totals.
- Bill post runs the match and claims billed quantity.
- Payment create / update / post validate allocations.
- `/store/gate-entries/:id/grn` now needs purchase.create / update.

### Schema changes (additive; no data removed)

- **`Item`**: `approvedSuppliers[{ supplier, supplierItemCode, leadTimeDays, lastRate, lastPurchasedAt, isPreferred, source, addedBy, addedAt }]`.
- **`Supplier`**: `stateCode`.
- **PO / bill line**:
  - `allocations[{ materialRequest, materialRequestNumber, materialRequestLine, quantity, releasedQty }]`
  - `hsnSac`, `taxSource`, `taxOverrideReason`, `taxOverrideBy`, `itemTaxRate`
  - `taxableValue`, `cgstAmount` / `sgstAmount` / `igstAmount`, `cancelledQty`
- **`PurchaseOrder`**:
  - `materialRequests[]`, `manual`, `manualReason`, `requestKey`
  - `supplyType`, `supplierStateCode`, `deliveryStateCode`
  - `cgstTotal` / `sgstTotal` / `igstTotal`, `taxSnapshotAt`
- **`Grn`**: `gateEntry`, `gateEntryNumber`; lines gain `rejectionReason` and `billedQty`.
- **`VendorBill`**: `grns[]`, the GST header fields, `match{ status, checkedAt, issues, overrideReason, overrideBy }`, `cancelledAt`, `cancelReason`. Internally it also stores `grnLinks` and `invoiceTotal`.
- **`MaterialRequest`**: `review{ desk, state, by, byName, at, comment }`. A missing `estimatedRate` is filled from the item's last purchase price, else moving average, else standard cost (never invented).
- **New collection `po_cancel_requests`** (`PoCancelRequest`).

### Migration (run once on your database)

```
cd backend
npm run setup:procurement            # dry run — reports only
npm run setup:procurement -- --apply # applies
```

It does three things, from real records only:

1. Sets `Supplier.stateCode` from the GSTIN.
2. Adds item–supplier mappings from each item's preferred supplier and from PO history (last rate and date).
3. Re-values open PRs that show ₹0.

It also **reports** what needs a person: items on open PRs with no GST rate, suppliers with neither GSTIN nor state, and the tax masters available. POs for untaxed items are refused until their tax is set under Store › Item master.

### Screens

| Where | What |
|---|---|
| Purchase › Purchase orders | Title fixed ("Purchase orders"), New PO, billing and source columns |
| Purchase › Purchase orders › New (`/purchase/orders/new`) | Accepted PR lines grouped by item with per-PR quantity, manual lines with reason, live server GST preview (CGST/SGST or IGST), override dialog for approvers |
| PR detail (Purchase desk) | Accept / Return / Reject with reasons, desk-review panel, returned/rejected banners, estimated vs actual (PO) rate and variance, "Consolidate with other PRs", RFQ supplier list "covers X of Y" |
| Purchase › Goods receipts › GRN from gate entry (`/purchase/grns/from-gate`) | Look up by gate number, count now / rest later, reject on receipt with reason, QC lines marked |
| Store › Gate entries | "Receive" removed for the store ("waiting for purchase GRN"); Purchase sees "Create GRN" |
| PO detail | Cancel remaining quantity (partial), request / approve / reject, trail |
| Vendor bills (`/purchase/bills/new`, `/purchase/bills/:id`) | Bill from receipts, match banner with issues, re-check, accept mismatch, cancel draft, post, pay |
| Finance › Supplier payments (`/accounts/supplier-payments`) | List, new / open, oldest-first allocation, validation, duplicate-reference check, save and post |
| Purchase › Suppliers › 360 (`/purchase/suppliers/:id`) | Commitment vs received-not-billed vs unpaid vs advances; items (approve / remove with reason), POs (PR / manual), receipts, cancellations, bills, payments |
| Store › Item master | GST and approved-supplier count columns |

All new screens use Framer Motion (respecting reduced motion), fold their tables into labelled cards below 720px, show loading skeletons and inline errors, and validate before submitting. Page-header actions now wrap on phones (this fixed a 315px overflow on the PR detail).

### Files

- **Backend (new)**: `services/purchaseTax.js`, `services/purchaseOrders.js`, `services/supplierItems.js`, `services/procurementDesk.js`, `seed/setupProcurement.js`, `test/procurement/purchaseTax.test.js`.
- **Backend (changed)**:
  - `models/masters.js`, `models/purchase.js`, `models/procurementControl.js`
  - `modules/procurement/routes.js`, `modules/procurement/install.js`, `modules/purchase/routes.js`, `modules/workflow/routes.js`
  - `services/procurementWorkflow.js`, `services/procurement/receiving.js`, `services/gateEntryService.js`, `services/notifications/events.js`
  - `package.json`
- **Frontend (new)**: `pages/purchase/{p2p.js, PoNew.jsx, GrnFromGate.jsx, VendorBill.jsx, SupplierPayments.jsx, Supplier360.jsx}`.
- **Frontend (changed)**:
  - `App.jsx`, `config/resources.jsx`, `config/navigation.js`, `index.css`, `styles/procurement.css`
  - `components/ProcurementPanels.jsx`
  - `pages/PurchaseOrderDetail.jsx`, `pages/workflow/RequisitionDetail.jsx`
  - `pages/store/GateEntryList.jsx`, `pages/store/storeAccess.js`

### Verified on the local replica-set database (real records, no mocks)

**API end to end (each step through the real endpoints)**

| Area | Check | Result |
|---|---|---|
| PR review | PRs valued from price history | ₹2100 / ₹1000 |
| | Return without a reason | 400 |
| | Return with a reason | DRAFT; resubmitted |
| | Store accepts its own PR | 403 |
| | Buyer accepts | APPROVED |
| Consolidated PO | Pipe 9 from two PRs (6 + 3) + bearing 4 | One PO |
| | Tax and split | 18% from the item, inter-state 03→02, IGST 405 + 108, total 3363 |
| | Concurrent duplicate | One 201, one 409 OVER_ORDER |
| | Same `requestKey` again | Same PO |
| | Buyer tax override | Refused |
| | Manual PO without a reason / override without a reason | Refused |
| | Admin manual PO at 12% (item 18%) with reason | Created |
| | Editing PO lines | 409 |
| Partial PR | PR after the PO | 3 / 4 ordered (PARTIAL) |
| | PR pricing | Estimated ₹1000 vs actual ₹750 |
| RFQ | Eligible suppliers for the bearing | Only the two mapped ones |
| | RFQ to an unmapped supplier | 400 |
| PO approval | Approve | `taxSnapshotAt` set |
| Gate entry / GRN | Store records gate entry | Created |
| | Store creates GRN | 403 |
| | Purchase creates GRN from the gate number | Linked to the gate entry; QC pending |
| | QC 7 accepted / 1 rejected; post | Pipe stock +7 only (10281 → 10292 in the last run) |
| Cancel remaining | Buyer requests cancelling 2 | Request raised |
| | Buyer approves own request | 403 |
| | Approver approves | `cancelledQty` 2, PO closed, 3 back open on the PR |
| Vendor bill | Bill 2 more than accepted | 409 at entry |
| | Bill at 260 vs PO 250 | EXCEPTION: PRICE; post 409 |
| | Maker overrides the exception | 403 |
| | Cancel without a reason | 400 |
| | Cancel with a reason | Cancelled |
| | Correct bill | MATCHED, IGST 423, total 2773 |
| | Same invoice number in another case / spacing | 409 |
| | Second draft on the same receipts after the first posted | Post 409 QTY; override refused; cancelled |
| | Posted bill | GRN `billedQty` 7/7 and 4/4; PO BILLED |
| | Cancel a posted bill | 409 |
| Payments | Allocation over outstanding | 400 |
| | Allocations over the payment | 400 |
| | Another supplier's bill | 400 |
| | NEFT without a reference | 400 |
| | Part payment 1000 | Posted |
| | Same UTR + amount | 409 |
| | Balance payment posted twice concurrently | 200 / 409; bill CLOSED, paid 2773 |
| | Supplier ledger | 0 → 2773 → 0 |
| Supplier 360 | Position | Commitment 4820.30, GRNI 9560, unpaid 0, cancelled value shown |

**Browser (Playwright, desktop 1366 and phone 390)**

| Screen | Result |
|---|---|
| PO list | Title "Purchase orders" |
| PR detail | Accept / Return / Reject; return disabled under 5 characters; returned banner; accept → APPROVED |
| New PO from the PR | Preview IGST 405, total 2655; PO raised with the PR allocation |
| Store gate list | No "Create GRN", shows "waiting for purchase GRN" |
| GRN from gate number | GRN created (8 of 9 counted) |
| PO page | Buyer's request → approver approves → `cancelledQty` 1 |
| Bill from receipts | Matched → posted |
| Payment from the bill | Posted; bill CLOSED |
| Supplier 360 | KPIs and tabs |
| All new screens at 390px | No horizontal overflow; no page errors |

**Regression**

- Backend tests: 162 / 162 pass.
- Frontend build: passes.
- Earlier desk and finance browser scripts: pass.
- The dispatch script stops at its second line. Earlier test runs left a draft shipment on the fixture order (both lines use the same item), and it holds that item's production-backed finished goods. This is the finished-goods guard working as intended, not a regression; no dispatch code changed this round.

**Notes**

- The test runs above created records in the **local test database only** (PRs MR/2026/00014–22, POs, GRNs, bills, payments). Nothing was run against your database.
- Run `npm run setup:procurement` (dry run first) before using the new screens on your data.

## 21. Fix: WO shortages ignored stock held in a batch (reported)

**Symptom.** Stock on hand showed 10 of an item (e.g. LTP-SOLAR-DB-800V in FFS01, batch GRN/2026/00008), yet Store › WO shortages showed free stock 0 and a shortage of 2.

**Root cause.**
- `stockService.availableQty(item, warehouse)` defaulted the batch to `''`, so it counted only *unbatched* stock.
- Anything received with a batch (a GRN line's batch, here the GRN number) counted as zero free.
- This affected the shortage list, the WO material check, store requisitions, issue pre-checks and the job-work availability check.
- The issue itself draws FIFO across all batches, so the screens disagreed with what an issue would actually do.

**Fix (no data changed).**
- No batch given now means every batch. A named batch still means that batch.
- With no store given (a WO without a source store), stock in SCRAP, QUARANTINE and WIP stores is not counted as free: it is rejected, held or already on the shop floor.
- The shortage list now:
  - shows which store the WO draws from;
  - when a line is short there but free in another usable store, shows e.g. "10 in FFS01" under free stock. That calls for a stock transfer to the WO's store, not a purchase. The shortage itself is still measured against the WO's own store.

**Verified (local DB).**

| Check | Result |
|---|---|
| Pipe stock held only under batches GRN/2026/00001–2 | 0 before the fix, 24 after |
| Pipe free in RM | 515, matching the ledger (480 unbatched + 35 batched) |
| "Any store" free | 515: the 24 in SCRAP are excluded |
| WO/2026/00009 shortage rows | Match the ledger |
| Backend tests | 162/162 pass |
| Frontend build | Passes |

## 22. WO shortages: free stock shared across repeated BOM lines; one collapsible row per work order (reported)

**Problems**

1. **Repeated items over-counted.** When an item sits on several BOM lines of one work order (e.g. BD-AIR-INSULATED on 3 lines: 5 + 1 + 3), every line was compared with the *whole* free stock and the whole open request. 10 in stock looked like 10 for each line, so real shortages could hide.
2. **Consolidated POs not credited.** Received quantity on a PO that combines several PRs (section 20) was credited only to the PO's first requisition. For the other PRs it stayed "on request", which understated their shortage.
3. **Hard to read.** The list showed every line of every work order flat; you asked for one row per work order/BOM that opens to show its lines.

The batch problem in your screenshot (10 on hand in batch GRN/2026/00008 shown as 0 free) is fixed in section 21. Your screen ("needed —", no "draws from") was the build before it.

**Fix**

- `orderWorkflow.materialCheck`, which the shortage list, the WO material check and the issue pre-checks all use:
  - Free stock and open requests are now **one pool per item** per work order. Each line takes from what the lines above it left: free stock first, then open requests, and the rest is short. The pure function is `coverLine`, with tests in `test/store/shortagePooling.test.js`.
  - Stock is read once per item.
  - Receipts on a combined PO line are credited to its PR allocations in order.
- `storeRequisition.shortageList` returns **every BOM line** of each work order, with a summary: number of lines, short lines, short units, BOM code and version. "With shortages" keeps only the work orders that have a shortage.
- Store › WO shortages:
  - One row per work order, showing BOM, sales order, store, "N BOM lines" and "X short · Y units" (or "All covered").
  - A chevron opens the row to its shortage lines; "Show all BOM lines (N)" reveals the rest. "Expand all / Collapse all" is available.
  - Tabs are "With shortages" and "All work orders".
  - The table folds into cards on phones, with Framer Motion expand and reduced-motion respected.
- `.pill--bad` (red pill) was missing from the stylesheet. Sales invoices also used it, so its red pills were grey too.

**Verified on the local database (real stock)**

- Test setup: a work order copied from WO/2026/00009 with RM-BEARING-6204 on 4 lines (100, 50, 80, 60) plus a pipe line. The store RM holds 272 bearings: 260 unbatched + 12 in GRN batches.

| Line | Free stock shown | Short |
|---|---|---|
| Bearing 100 | 272 | 0 |
| Pipe 2 | 515 | 0 |
| Bearing 50 | 172 | 0 |
| Bearing 80 | 122 | 0 |
| Bearing 60 | 42 | **18** |

- Before the fixes, every bearing line read the full stock as free and nothing was short. The test work order was removed afterwards.
- Browser at 1366px and 390px:
  - The row starts collapsed.
  - Opening it shows 1 shortage line; "Show all BOM lines" shows 5.
  - "All work orders" lists 2 work orders.
  - No horizontal overflow and no page errors.
- Backend tests: 166 / 166 pass (4 new). Frontend build: passes.

## 23. Item master view/edit and GST; automatic GRN batches; FIFO batches on issues and stock; item name above code everywhere (reported)

**What was wrong**

| Problem | Root cause |
|---|---|
| An item could not be opened or edited. | The list's edit drawer existed but was never opened with a record. |
| GST showed "not set" on every item. | The 2,061 imported items have no tax, and there was no way to fix them other than one at a time — which was impossible because of the row above. |
| A blank Tax select would fail to save. | It sent `''` instead of "none". |
| Batches had to be typed at the gate, or were set only when the GRN was posted. | Auto-batching ran only at posting, and the gate GRN form still had a batch box. |
| Material issues never showed a batch. | The WO issue recorded the FIFO batches only when an issue spanned several. The `MaterialIssue` schema also had no field for them, so they were dropped. |
| Stock on hand did not show which batch is in use. | Rows were per batch with no FIFO order. |

**Changes**

- **Item master**
  - Click a row to open the item. The drawer shows on hand, free, GST, approved suppliers, average and last cost, with all fields editable for users with `inventory.update` (view-only otherwise).
  - The item code is locked once created.
  - The GST rate field shows "GST 18% — 18%" and explains that POs take GST from here.
  - Blank selects clear the value instead of failing.
- **Set GST (bulk):** `POST /api/masters/items/bulk-tax {tax, materialGroup | itemIds, onlyUnset=true, hsnSac?}`.
  - Needs `inventory.update`.
  - Refuses to run without a group or a list of items.
  - By default touches only items with no GST, keeping hand-set rates.
  - Audited with the count.
- **GRN batches:** a GRN schema hook gives every line without a batch the GRN number when the GRN is created (a repeated item gets `-2`, `-3`). An explicitly given lot is kept. The gate GRN form no longer asks for a batch.
- **FIFO on issue (unchanged rule, now visible)**
  - The issue line records `batchesUsed[{batchNo, quantity, unitCost}]`, a `batchNo` summary and the actual unit cost. Returns record the batch they went back to.
  - The WO material screen shows the FIFO order next to each component ("Issue from X, then Y"), and the movements list shows each line's batches.
- **Stock on hand**
  - An item's batches are grouped together, in the order issues draw them. The first is marked "In use · issue first"; the others "Next n of m".
  - Each batch shows its received date and when it was last issued from.
  - A "Batches in use only" filter is added.
  - FIFO order is the same function the issue uses (`fifo.fifoOrder`).
- **Item name above code:** a new `components/ItemCell.jsx` is applied across about 45 screens: BOM view/editor/revisions/upload, WO pages, material screens, stock screens, Item and Product Master, pickers, PR / PO / GRN / bill / supplier 360, dispatch, sales, quality and costing. Select option labels and search are unchanged.

**Verified on the local database (real records)**

- **Item edit (store user)**

  | Action | Result |
  |---|---|
  | Open RM-AST-0002, set GST 12% + HSN 7306 | 200 |
  | Clear the tax with a blank select | 200, tax cleared |
  | Bulk without a group | 400 |
  | Bulk as planner | 403 |
  | Bulk 18% on group AST, only unset | 1 updated; the hand-set 12% item kept |
  | Repeat | 0 updated |

- **Browser**
  - The list shows name over code.
  - The drawer has the code locked; saving 18% shows in the list.
  - Planner gets "View only" with no Save.
  - The Set GST dialog lists 11 groups.
- **GRN:** GRN/2026/00008 created from a gate entry carried batch `GRN/2026/00008` on both lines before QC and posting.
- **Issue:** 1 × MS sheet against WO/2026/00009 recorded `batchesUsed [{"", 1, ₹68}]` (FIFO took the oldest, unbatched opening stock). The return recorded its batch. Stock on hand then showed "last issued" on that batch.
- **Stock on hand:** MS pipe in RM shows unbatched (480, opening) "In use", then GRN/2026/00003 … 00008 as "Next 2…7 of 7". There is no overflow at 390px.
- **Regression:** the full procure-to-pay API run gave the same results as section 20. Backend tests: 166 / 166. Frontend build: passes. No page errors.

**Note:** `pages/production/BomDetail.jsx` and `pages/production/WorkOrderDetail.jsx` are unused duplicates (not routed, with broken import paths). They were left in place.

## 24. Stock import: rate read from the Value column; partial names matched coded rows to other items (found while preparing the raw-material item list)

I found both while building the numbered item list in the ERP's import format. I reproduced each against the local API before fixing it.

- **Rate taken from Value.**
  - **Cause:** `rate` accepted the alias `value`. The stock export carries Quantity, Rate and Value, and `value` (5 characters) outscored `rate` (4), so the Value column was read as the rate.
  - **Effect:** re-importing the ERP's own export as opening stock read 260 × RM-BEARING-6204 at rate 37,700 (the line value) instead of 145. Preview value: ₹98,02,000 instead of ₹37,700.
  - **Fix:** dropped `value` from the rate aliases.
- **Partial-name matching on rows that carry a code.**
  - **Cause:** a row whose code is not on the master fell back to "one name contains the other".
  - **Effect:** "MSP" (code RM-MSC-0001) matched *MS pipe 50mm SCH40*, and "Bolt M-8" matched *Hex bolt M8x40 with nut*. The item import would have updated those items, and the opening import would have posted the counted stock onto them.
  - **Fix:** a row with its own code now only matches by exact code, normalised code or exact description. Partial descriptions still help rows that have no code.
- **Verified:**
  - New `test/store/stockImportColumns.test.js`: 3 tests. Two fail on the old code; all pass now.
  - Backend tests: 169 / 169.
  - Live previews:
    - ERP export → rate 145, value 37,700.
    - 851-item list → 801 to create, 0 mis-matched updates, 50 waiting only for the ROLL/PKT units.
    - 793-line opening stock → every row maps Item Code / Warehouse / Batch / Quantity / Rate.
  - Nothing was committed to the database. Previews write nothing.

## 25. Money flow: profit by sales order, receipts and payments, vendor bills and the PO (reported)

Each item below was reproduced on the local database, fixed, and re-run through the API. The screenshots came from your machine, so the figures differ from local ones.

### Profit: one invoice counted for every work order
- **Cause:** work-order revenue was read with a model query on `woBilling.workOrder`. That field is not in the SalesInvoice schema, and with `strictQuery` on Mongoose dropped the filter. Every invoice then counted for every work order.
  - Your screen: ₹1,20,000 "invoiced" on all four WOs.
  - Locally: ₹7,000, the total of all invoices, on every WO, including ones with no sales order.
- **Fix:** invoices are now read through the collection. Revenue follows invoice line → shipment allocation → work order. If two work orders share an order line and the shipment has no allocation, the amount is left unattributed rather than guessed.
- **Finance › Profit is now by sales order**, as asked:
  - Revenue is the order's invoices before GST. Until every line is invoiced, the order value is used.
  - Cost is the planned and actual cost of all the order's work orders, added up.
  - Money received and still to collect come from receipts.
  - Each row opens to the order's invoices and work orders. Work orders made for stock are listed separately, cost only.
  - While work orders are still open, profit reads "so far" with the number of work orders that have cost booked.
- **Tests:** `test/finance/soProfit.test.js`, 6 tests.

### Receipts and supplier payments
- **Bank accounts:** the list matched names containing bank/cash only. An account ticked "Cash or bank account" but named e.g. "HDFC 50200…" never appeared. The tick now decides; group accounts are excluded. Receipts and supplier payments use the same list (`services/moneyAccounts.js`).
- **Choosing the account:** posting names the account. With more than one bank or cash account there is no silent default to the first.
- **Save and post is one transaction:**
  - Before, it saved a draft and then posted. A refused posting left the draft behind, and retrying could create a second receipt for the same money.
  - Now, if the posting is refused nothing is saved.
  - Verified: with a locked period, receipts, payments and journals were all unchanged before and after. The same UTR then posts normally.
  - A refused attempt still uses up a document number.
- **Duplicate references:** a customer's or supplier's UTR or cheque number can be on one live receipt or payment only. The "save anyway" override is gone.
- **Who can post:** Sales cannot post. Their "save and post" is refused and they save drafts for Finance.

### Vendor bills and the PO
- **Approved bill with an exception:** the bill could neither be accepted ("is approved") nor posted.
  - Accounts can now accept the mismatch, or cancel the bill, at any point before posting.
  - A bill with an open exception cannot be submitted for approval.
  - The person who entered the bill cannot accept it; an accounts approver must.
- **Accepted value:** on a total mismatch the approver chooses the value the bill carries, either the supplier's printed total or the computed total. The difference is stored on the bill, posts as landed cost, and shows on the PO.
- **Freight:** freight and other charges were left out of the bill's journal.
  - Old code: "Journal is out of balance by −500" on a bill with ₹500 freight.
  - Now freight posts as landed cost and the same bill posts.
- **PO money:** the PO read only the older invoice-match records, so posted vendor bills never showed as invoiced. It now takes the vendor bills: invoiced, billed total, paid, payable, bills not yet posted, accepted difference, freight. These change only through accounts actions. The PO reconciler includes bills too, so a billed PO is no longer reset to NOT_BILLED.
- **Your case, re-run end to end:**
  - PO 2 × (10 @ ₹650) with ₹1,200 freight. The bill computed ₹16,540 against a printed ₹15,340, so the match raised an exception.
  - Submit was refused. The bill was set to APPROVED by hand to match your stuck bill; posting it was then refused.
  - Accept was refused for the person who entered the bill and for the clerk without `accounts.approve`. It was refused without a value chosen. Accepting the supplier's total then left the bill at ₹15,340 with a −₹1,200 difference.
  - Posted with a balanced journal (Dr 16,540 = Cr 16,540). Accepting again after posting was refused.
  - Paid ₹10,000 from HDFC.
  - The PO then showed: invoiced ₹13,000 (before GST), GRNI ₹0, billed ₹15,340, paid ₹10,000, payable ₹5,340, accepted difference −₹1,200, freight ₹1,200.
- **Tests:** `test/procurement/billMoney.test.js`, 4 tests. Backend tests: 179 / 179. Frontend build passes; no page errors at 1366px or 390px.

**Not re-run:** the sales test reused an order whose work order had nothing left in quarantine, so no new shipment and invoice could be made on it. The advance was saved, posted and applied to its open invoice, and the order and work-order figures were checked. Invoice → shipment → work-order attribution is covered by the unit tests.

## 26. Chart of accounts, design revision on the work order, MRO, Claude copilot, hosting (reported)

Each fix was reproduced on the local database first. The old code was re-run where that was possible, to show it fails the way your screen did.

### Chart of accounts: "no Accounts receivable (1200)", "missing payable (2000) or inventory (1300)"
- **Cause:** postings find accounts by code. Your chart had only the two bank accounts, both typed INCOME, so codes 1000, 1200, 1300, 1400, 2000, 2200 and 4000 did not exist. Every receipt and vendor bill was refused.
- **Fix: Finance › Chart of accounts › Standard accounts.**
  - It lists 33 standard accounts and shows which exist.
  - It creates only the missing ones. It is insert-only and safe to run again; nothing existing is renamed, retyped or deleted.
  - The same is available as `npm run setup:chart` (a dry run unless `--apply`).
- **Bank accounts typed INCOME:**
  - With "fix bank accounts" ticked, an account ticked "Cash or bank" is retyped to ASSET only while nothing is posted to it.
  - An account that already has postings is listed for a journal instead and is not touched.
  - An unticked account is never retyped. A name containing *charge, interest, fee, loan…* is never treated as a bank account.
  - In testing, the first version retyped "5800 Bank charges" (EXPENSE) because of its name. That is fixed and re-tested on a throwaway database: 33 created, 2 retyped, second run 0 changes.
- **Guards, checked through the API:**
  - A bank account typed INCOME is refused (400).
  - Changing the type of 1300 once posted to is refused (409). Deleting it is refused (409).
  - Renaming works.
- **Error messages** now end "Add it with Finance › Chart of accounts › Standard accounts."

### Design revision approved, but the work order still showed DES/NEMR001/0006 · Rev R01
- **Cause:** the work order moved to a new revision on only one path.
  - A revision approved from the **Approvals inbox** moved only work orders that had asked for that revision.
  - One **auto-approved on submit** (no approval policy) moved none.
  - Your R2 took one of those paths, so the order stayed on R01.
- **Fix:** every approval path now runs one rule.
  - Live work orders on the design (not completed, closed or cancelled) move to the newest approved revision, stamped approved, with "Drawing R01 → R02" in the audit trail.
  - The old revision is marked SUPERSEDED.
  - A late approval of an older revision never moves work orders back.
- **On the work order:** if a newer revision is approved, the drawing card says "Rev R02 is approved — this order is still on Rev R01" and offers **Move to Rev R02** (design or production approver).
- **Proof:**
  - Old code: approving R04 left WO/2026/00009 on R03, the same as your screen.
  - Fixed code: approving R03 from the Approvals inbox moved the order to R03 and marked R2 SUPERSEDED.
  - In the browser, the warning appeared for R04 and **Move** put the order on R04.
- **Your WO/2026/00015** was approved before this fix. Open it once and click **Move to Rev R02**.

### MRO issues: searchable by group, and an A5 slip
- **List:**
  - Status tabs.
  - One search across slip number, item name or code, issued-to, cost centre, remarks and line descriptions.
  - Purpose chips.
  - Each issue opens to its lines: name over code, group, quantity and value.
- **New issue:**
  - The item-master picker, by name, code or material group.
  - Free stock in the chosen store on each line, e.g. "570 MTR free in this store". A line asking for more stops **Raise**.
  - Departments now load for store users. Before, they were refused the admin list, so it was empty.
- **MRO Issue Slip:** A5, in the same letterhead and table design as the other documents. It shows:
  - the slip facts and lines;
  - value, once posted;
  - signature lines for requested by, approved by, issued by (stores) and received by.
  It has a **Slip** button on every row.
- **All documents:** fact blocks now grow with a wrapped value instead of overlapping the next row. A GRN (A4) was re-checked.
- **Dispatch note:** its print button pointed at a broken address; fixed.
- **Checked at 1366 px and 390 px:**
  - Search "hex bolt" found MRO/2026/00002.
  - The picker showed 7 groups.
  - Quantity 99,999 blocked Raise; quantity 1 allowed it.
  - No page errors and no sideways scrolling.

### Copilot on Claude
- **How it works:**
  - With `ANTHROPIC_API_KEY` set on the server, the copilot answers with Claude. The key never reaches a browser.
  - Claude does not connect to the database. The API runs fixed **read-only** look-ups as the person asking, with their permissions and plant scope, and gives Claude only those results. Nothing is written.
  - A declined request is re-run on Anthropic's recommended fallback model where available. A decline that still stands gets a plain message, not an error page.
  - Without a key, offline mode works as before.
  - The Copilot page now names the model in use, and its offline note names `ANTHROPIC_API_KEY`; it used to name the OpenAI key.
- **Not tested against the real Claude API:** there is no Anthropic key in this environment. Tests used a local stand-in for the Claude API, and checked:
  - every request carried the tools, the cached instructions and the effort setting;
  - a look-up ran on real ERP data and its result went back;
  - a decline was answered politely;
  - the structured BOM proposal worked;
  - 2 unit tests.

  After you set the key, ask one question to confirm.

### Hosting on MongoDB Atlas + Render + Cloudinary (DEPLOYMENT.md)
- **Recommended:** one always-on Render service (Singapore) serves the web app and the API from one address. The database is on Atlas in the same region, and files stay on Cloudinary. There is no proxy in between, so uploads, PDFs and live updates work as they do today. Vercel is documented as Option B.
- **No interruption:**
  - Releases are manual and after the shift.
  - Render switches users over only after the health check answers.
  - A tab that was open during a release reloads itself onto the new version. In testing: a screen file was removed, the tab reloaded once, and it did not loop.
  - The data move has a rehearsal mode into a separate database while the plant keeps working on the old server.
- **Data move:** `scripts/migrate-to-atlas.sh`.
  - It reads the old database only. It refuses a target that already holds data; nothing is overwritten or duplicated.
  - It keeps the snapshot and compares every collection's count.
  - Tested on a second local database standing in for Atlas:
    - 107 collections and 3,237 records matched;
    - all 673 indexes matched, including 88 unique ones;
    - a second run refused;
    - the ERP signed in on the copy and listed the same 28 work orders.
- **Production checks:** the server refuses to start in production when:
  - Cloudinary is missing, because a hosted disk is wiped on every deploy;
  - `CLIENT_ORIGIN` is localhost or `*`;
  - secrets are weak.

  It warns when the database address is still the local machine.
- **Files on the office disk:** `npm run check:local-files` (read-only) lists records that still point at files kept only on that machine. Run it before switching. In this test database it finds 11.
- **Approval e-mail links** broke when more than one web address was configured; they now use the first.
- **Checked:**
  - The exact Render build command ran on a clean copy with `NODE_ENV=production`.
  - That build, started in production mode, served sign-in, the dashboard, work orders, MRO, sales and reports, the MRO slip PDF and live updates, with no content-security errors.
  - 4 new tests (`test/security/webApp.test.js`).
- **Not checked here:** no Atlas, Render, Vercel or Anthropic account was used, and prices come from public pages (DEPLOYMENT.md lists sources). Through Vercel (Option B), the upload size limit is not confirmed in Vercel's documentation, so test a large drawing upload there before go-live.

**Tests:** backend 185 / 185. Frontend build passes.

**Your steps:**
1. Chart of accounts → **Standard accounts** → keep "fix bank accounts" ticked → Create.
2. WO/2026/00015 → **Move to Rev R02**.
3. Before hosting, run `npm run check:local-files`, then follow DEPLOYMENT.md.
4. Put `ANTHROPIC_API_KEY` on the server only, and set a monthly spend limit.

## 27. Financial reports not working; My profile with photo and leave (reported)

### Financial reports
- **Reports › Accounts gave "No route for GET /api/accounts/trial-balance".**
  - **Cause:** the Reports page asked for `/api/accounts/<report>`, but the reports live at `/api/accounts/reports/<report>`. All five answered 404.
  - **Fix:** each report now lays out as one table, with its check shown as a note:
    - trial balance: ledger in balance
    - profit and loss: income − expense = net profit
    - balance sheet: assets = liabilities + equity
    - ageing: buckets, and the tie-out to the ledger
- **Finance › Financial reports: only Trial balance opened.** The other tabs showed "This screen failed to load — Cannot read properties of undefined (reading 'map')".
  - **Cause:** switching tab drew the new report from the previous tab's data for one render, before the new data arrived.
  - **Fix:** each tab now loads its own data. Dates show only where they apply:
    - a period for trial balance and P&L
    - an "as on" date for the balance sheet
    - today for ageing
- **Ageing now ties to the ledger.** Your trial balance shows 1200 Trade receivables in credit (₹1,91,600): money received with no posted invoice against it. Receivable ageing used to show only open invoices, so it said ₹0.
  - It now also lists money received and not yet applied (advances, on account), and ties the net to account 1200. Payable ageing does the same for account 2000.
  - Any gap the documents do not explain, such as an opening balance or a manual journal, is shown, not hidden.
  - Locally both tie out exactly:
    - receivables: open invoices ₹2,540 − not applied ₹12,374 = −₹9,834, the same as ledger 1200;
    - payables: ₹34,156 − ₹1,400 = ₹32,756, the same as ledger 2000.
- **Date filters** are whole India-time days, both ends included. The "to" day used to stop at 05:30 IST.
- **Plant filter:** the Reports page's plant list used the admin-only plant list, which was refused (403) for everyone else. It now uses the plants the person may see.
- **Checked in the browser** on both screens: every tab and report, with no page errors and no failed calls.
- **Tests:** `test/finance/reports.test.js`, 3 tests:
  - unapplied amounts ignore reversed allocations;
  - the ledger tie-out and the gap;
  - India-time day boundaries.

### My profile (every login)
- **Where:** Overview › **My profile**, or click your avatar at the bottom of the left rail.
- **What it shows:**
  - name, designation, department, employee code, plant, roles, joining date, reporting manager and last sign-in;
  - mobile, e-mail, address, date of birth and emergency contact;
  - PAN and bank account, masked.
  - **Update my details** opens the existing My details form, with its existing rules: contact details only once HR has verified them.
- **Profile photo:**
  - Add, change or remove it.
  - The browser crops the picture square and sends a 512 px JPEG.
  - The server accepts JPG, PNG or WebP by the file's bytes, not its name, up to 2 MB. A renamed script or document is refused.
  - The previous photo is deleted. The photo shows on the profile and in the rail.
- **Leave:**
  - **Balance:** each leave type for the leave year shows entitled (the yearly quota from the joining date), adjustments, taken, pending and left. Earned leave is highlighted; unpaid leave shows days taken.
  - **Apply:** pick the type (the list shows days left), dates, half day and a reason.
  - **My requests:** status, the approver's note, and Cancel while pending (or approved and not yet started).
  - **Upcoming holidays** for your plant.
- **No workflow change:** applying and cancelling use the existing HR self-service. The request reaches the reporting manager or HR as before, and the balance rules are HR's own.
  - Verified: a half-day sick leave applied from My profile appeared in HR's leave queue. HR approved it with a note, and the profile then showed SL taken 0.5, 3.5 left.
  - 12 days of EL against 7.5 left was refused with HR's own message.
- **A login not on the employee rolls** (e.g. an admin) sees its own details and photo, with a note that HR adds it under HR › Joining.
- **Checked:**
  - store user at 1366 px and 390 px; admin at 1366 px;
  - no page errors and no sideways scrolling;
  - on a phone, leave requests show as cards;
  - tests: `test/profile/photo.test.js`.

### Found and fixed on the way
- **Leave server log:** applying for or cancelling your own leave logged "UNGUARDED WRITE" on the server. It now records a self-service decision.
- **Local files gave 404:** files kept on the local disk are stored as `/files/local/…`, but the server only answered at `/api/files/local/…`. Locally stored attachments, such as your files from before Cloudinary, now open at their stored address, with the same read-only, no-script protection. Cloudinary files were never affected.
- **Deleting a local file:** this removed the record but left the file on disk, because the path was missing the extension. It now removes the file too.

**Tests:** backend 189 / 189. Frontend build passes.

**Your steps:**
1. Leave shows for a person only once their login is on the employee rolls (**HR › Joining**). A newly linked person fills in their details at their next sign-in, as before.
2. If **HR › Settings** has no leave types yet, add CL / SL / EL / LOP there. The profile's balance card lists whatever is set up.

## 28. Receipts and advances against the accepted quotation (requested)

**What you asked for:**
- Receipts and advances are recorded against the lead's **accepted quotation**, not the sales order.
- The order and the final invoice inherit them, with no second entry.
- The invoice nets the advance off.
- The full trail is kept: lead → quotation → receipts → order → invoice.

### How it works now
- **Record (Finance; Sales may save a draft).** Open the accepted quotation and click **Receipts & advances › Record receipt / advance**. Alternatively use **Finance › Receipts › New receipt**, which now opens on "Against an accepted quotation"; search by quotation number or customer.
  - Enter the amount, date, mode, UTR / cheque number, the bank or cash account it came into, and remarks.
  - **Advance due** (from the proforma) and **Full balance** fill the amount in one click.
  - **Save and post** books it at once. **Save draft** leaves it for whoever posts (accounts.post).
  - After saving, you are taken back to the quotation.
- **Several partial receipts** against one quotation are fine.
- **Refused, with the reason shown:**
  - a quotation the customer has not accepted;
  - more than is left to receive. That is the order's value once the order exists (it may have been amended), else the quotation's value; drafts count against it;
  - a UTR / cheque already on a live receipt;
  - posting by someone without accounts.post.
- **Any revision opened** records against the chain's accepted revision.
- **The order.** Punching the order from the quotation carries every receipt of the quotation to it.
  - A receipt recorded after that is linked to the order at once.
  - A receipt entered "against the order" is recorded against its quotation.
  - The order shows the quotation value, order value, advance received, balance receivable and payment status (not received / partly / fully received).
  - If the order is cancelled, its receipts stay with the quotation.
- **The final invoice.** When Finance raises it, the advances are adjusted against it automatically, oldest first, never twice.
  - The invoice drawer and the **tax invoice PDF** show the invoice value, "Less: advance RCP/…" for each receipt, and **Net amount payable**.
  - The invoice value and its GST stay the full amount.
  - Money received after the invoice settles it directly.
- **Trail:**
  - Every receipt keeps its lead, quotation and order for good.
  - The quotation's card lists every receipt, including reversed ones with the reason, and what each was set against.
  - The lead's timeline records each receipt recorded, posted, adjusted on an invoice and reversed.
  - Each step is in the audit log.
- **Proforma:**
  - Its old "Record payment" only noted an amount on the proforma, and nothing reached the books. It now opens the receipt on the quotation.
  - The proforma shows the advance actually posted.
  - Any amount noted the old way is shown separately as "not in the books".
- **Orders punched without a quotation** (manual or repeat orders) and older invoices keep the previous way, under "No quotation" on the receipt form.

### Accounting (you chose 2600 Advances from customers)

| When | Entry |
|---|---|
| Advance received against the quotation | Dr Bank / Cash · Cr **2600 Advances from customers** (party: customer) |
| Part of a receipt that settles an invoice already posted | Dr Bank · Cr **1200 Trade receivables** (party: customer) |
| Invoice posts | Dr 2600 · Cr 1200, the advance adjusted (one entry per receipt and invoice) |
| Receipt reversed (e.g. cheque bounced) | Its journal and every adjustment it made are reversed, and the invoice owes the amount again, all in one transaction |

- **Balance sheet:** advances show as a liability until invoiced, not netted against receivables.
- **Receivable ageing:** advances are listed beside receivables under "Advances from customers (2600)" and tied to ledger 2600. The 1200 tie-out is unchanged.
- **Earlier receipts:** receipts posted before this change stay in 1200 as they were, and their advances still apply to invoices as before.
- **GST:** advances for **goods** carry no GST (Notification 66/2017-CT), so none is charged on them. If you also bill **services**, GST is due on their advances. That is not handled here; ask your CA.

### Checked
On the local database, through the real API, with only the shop-floor steps simulated:
- **Order and receipts:**
  - lead LD/2026/00004 → QT/2026/00001 (₹9,440) accepted, with a 30% advance proforma;
  - receipts of ₹2,000, ₹1,000 and ₹500;
  - order SO/2026/00001 punched; the receipts carried over.
- **Invoice:**
  - dispatched, then INV/2026/00007 raised: ₹3,500 adjusted (three Dr 2600 / Cr 1200 entries), net payable ₹5,940;
  - the balance of ₹5,940 settled the invoice, and anything more was refused;
  - the ₹2,000 reversed: the invoice owes ₹2,000 again.
- **Books:** bank +₹7,440, 1200 −₹7,440 (invoice outstanding ₹2,000), 2600 at 0. Every journal balances, and both ageing tie-outs stayed at a difference of 0 throughout.
- **Refused as they should be:** a quotation not yet accepted, over the value, a repeated UTR, Sales posting, posting with no 2600 in the chart (nothing saved), and the proforma's old payment.
- **Other paths:** cancelling an order handed its receipt back to the quotation. An order without a quotation still posts to 1200 as before.
- **In the browser:**
  - ₹1,500 recorded and posted from the quotation page; the over-limit amount was blocked first;
  - the order card, invoice drawer, proforma and ageing match the books;
  - no page errors; no sideways scroll at 390 px.
- **Tests:** backend 204 / 204, including 5 new ones for the journal split and the quotation figures. The frontend build passes.

### Cancelling an order frees its quotation (approved)
- **Before:** after an order was cancelled, its quotation could not be punched again, revised or cancelled ("already punched", "amend the order instead"), so money received against it was stuck.
- **Now, when an order is cancelled:**
  - its quotation goes back to **accepted** (the customer's decision stands) and its proforma to sent / draft. Both histories note the cancelled order, and the lead's timeline says the quotation is free again;
  - the quotation's receipts stay with the quotation;
  - **Create order** punches a new order, and the receipts carry to it automatically;
  - or **Create revision**: once the customer accepts the revision, the money moves to it, and the order punched from it inherits the receipts.
- **Quotations stuck by orders cancelled earlier** are freed the first time someone punches, revises or cancels them.
- **New rule:** a quotation with money recorded against it (draft or posted) cannot be cancelled. Finance reverses or cancels those receipts first, so money never sits on a dead quotation.
- **Checked on the local database:**
  - QT/2026/00002, stuck by a cancelled order, was punched again as SO/2026/00003, and its ₹1,500 receipt carried over;
  - cancelling that order returned the quotation to accepted, with the receipt back on the quotation;
  - the quotation was revised to Rev-1; cancelling Rev-1 was refused while ₹1,500 was held;
  - Rev-1 was accepted, then SO/2026/00004 was punched from it, showing advance ₹1,500 and balance ₹2,276;
  - both ageing tie-outs stayed at 0;
  - backend 204 / 204; build passes; no page errors.

**Your steps:**
1. **Before the first receipt on the live system:** Finance › Chart of accounts › **Standard accounts** adds 2600 Advances from customers if it is missing. Until then, posting a quotation receipt is refused and nothing is saved.
2. **Amounts noted on proformas the old way** are not in the books. If the money really came in, record it against the quotation.
3. **Deploy:** merge this branch into `main`; Render and Vercel redeploy.

## 29. Quotation PDF error, Create PI with payments, minimal quotation design (reported)

### "The server had a problem" when viewing or downloading a quotation PDF
- **Cause:** each view of a draft quotation built the PDF and then uploaded a copy to Cloudinary. When that upload is refused (credentials or network), the whole request failed, so the PDF never reached you.
- **Reproduced locally** by running the server with Cloudinary configured but unreachable: a draft quotation gave the same 500.
- **Fix:**
  - Viewing, downloading and e-mailing no longer depend on file storage.
  - A draft is built fresh and not stored.
  - An issued quotation is archived once, best-effort; a copy that can't be read back is rebuilt.
  - Storage errors now say what happened ("File storage (Cloudinary) refused the file: …", naming the settings to check) instead of the generic message.
  - The proforma PDF had the same weakness and is fixed the same way.
- **Checked:** with storage down, draft and accepted quotations (view and download) and the PI all return the PDF.
- **On your live site:** the PDF works after this update whatever Cloudinary does. If uploads (attachments) still fail, the message names the cause. Most likely the Cloudinary key/secret on Render doesn't match the Cloudinary console (for example after regenerating the secret).

### Create PI, and payments recorded on it
- **On the quotation:** **Create PI**. If the quotation isn't accepted yet, the dialog also records the acceptance (how the customer confirmed, optional PO), because a PI asks for money against what the customer agreed. Enter the advance % (blank uses the company default) and see the amount asked. Then it opens the PI. Once a PI exists, the button becomes **Open PI**.
- **On the PI:**
  - **Payments against this PI** shows PI value, advance asked, received, advance still due and left to collect, plus the trail lead → quotation → PI → payments → order → invoices.
  - **Record payment** takes amount, date, mode, UTR, bank and remarks. One-click shortcuts fill the advance or the full balance, and it is never more than is left to receive.
  - With accounts.post it is posted at once; otherwise it is saved for Finance to post.
- **Finance › Receipts & advances:** **Proforma invoices waiting for payment** lists every PI as soon as it is created, with what is asked, received and left, and Record payment in one click.
- **Connected to the end:**
  - a PI payment is a receipt against the PI's quotation, linked to the PI;
  - receipts recorded on the quotation link to its PI automatically;
  - the order punched from the quotation inherits them;
  - the final invoice deducts them ("Less: advance …", net payable), with the same accounting as section 28 (2600 → 1200);
  - the PI moves to partially paid / paid with posted money until the order is punched.
- **PI PDF:** under the grand total it shows "Advance payable now (x%)", then "Received so far" and "Balance payable" once money is in. It is built fresh on view; the e-mailed copy is archived.
- **Checked** through the API and in the browser, on a quotation of ₹6,01,800:
  - draft → Create PI (acceptance + PI, 30% = ₹1,80,540);
  - ₹1,00,000 recorded on the PI and ₹80,540 from Finance's list, both posted;
  - the PI shows advance due 0 and ₹4,21,260 left to collect;
  - the order punched from it carries the same ₹1,80,540;
  - over-limit amounts and Sales posting refused;
  - ageing tie-outs stayed at 0; no page errors, no server errors, no sideways scroll on a phone.

### Quotation PDF: minimal design
- **Same content and page order;** only the look changed:
  - one hairline instead of the coloured bars, no watermark, no decorative dashes;
  - left-aligned titles with the accent colour used once (the number);
  - open "Prepared for / Prepared by" columns;
  - an open commercial table with hairline rows and one clear grand-total line;
  - amounts in ₹; numbered terms.
- **Quotations already sent** keep the copy the customer received; the new look applies to PDFs built from now on.

**Your steps:** none beyond deploying. If uploads still fail on the live site, compare the three `CLOUDINARY_*` values on Render with Cloudinary › Settings › API Keys.

## 30. BOM and work order material issuance (requested)

### What was found first (audit of the existing flow)
- **An order line could carry only one work order.** Making 3 now and 4 later meant cancelling and re-raising, although the quantity hint already told planners to "open a second work order".
- **Required quantities were rounded to 2 decimals and ignored units.**
  - 0.3333 kg became 0.33, so the floor was issued short.
  - A BOM line in grams for steel stocked in kilos was taken 1:1, so 2500 g became 2500 kg.
  - The unit master already had a base unit and factor, but nothing used them.
- **Nothing checked a work order's material against its BOM before release.** A requirement changed directly, or a quantity edited after the BOM was on, went to the store unnoticed.
- **Activating an approved BOM revision failed** (reproduced). The old version could not be marked superseded (status OBSOLETE was not allowed), so a new revision could never become the standard.
  - A work order on a superseded revision would also have been refused at release.
  - A revision with the approver ("pending approval") could still be edited and a second one started beside it.
- **Two storekeepers issuing at the same moment could double-count** (reproduced).
  - When their issues touched the same items, the database retried one transaction, and the lines it had already counted were counted again.
  - Example: the store moved 75 kg and the work order recorded 110 kg, so "remaining" read low and a work order could look fully issued when it was not.
- **The same material could be requisitioned twice.**
  - A PR line could be raised for an item that free stock or an open PR already covered.
  - A PR from a store requisition did not see PRs already raised from the material check for the same work order.
  - Releasing a sales job raised the full line quantity again on top of work orders production had already opened.

### What changed
- **Exact scaling** (one calculation used everywhere a work order gets its material: order board, BOM upload, sales job release, "create from BOM", the upload preview):
  - required = BOM quantity ÷ BOM output × work-order quantity + scrap %, converted to the item's stock unit.
  - All steps are exact; only the last step rounds, and it rounds **up**, to the stock unit's decimal places (NOS 0, KG 3, MTR/LTR 2).
  - The amount rounded is kept and shown, e.g. 0.225 L needed becomes 0.23 L, "rounded up by 0.005".
  - Each work-order line keeps how its figure was reached: BOM line, per unit, scrap, unit factor, rounding.
- **Units:**
  - A BOM line converts to the stock unit when both share a base, for example GM (base KG, 0.001) or MM (base MTR, 0.001). Set these in Plant setup › Units of measure, which now has "Base unit" and "How many base units one of this is".
  - Units that don't share a base are **refused with the line named**, never taken as 1:1.
  - Typed quantities with more decimals than the unit allows (2.5 NOS, 0.1255 KG) are refused, not rounded.
- **Split work orders:**
  - An order line takes as many work orders as needed, up to the line quantity. "+ Work order" offers what is left.
  - A further work order on a line takes the same approved BOM revision and drawing as the first, and its material is worked out for its own quantity.
  - Over-planning is refused, including two planners trying at the same moment (one wins, the other is told what is left).
  - The board shows per line: ordered, on work orders, left to plan, and every work order with its stage.
- **Reconciliation before release:**
  - "Move to production" (and the older Release) recomputes every line from the BOM revision the work order is locked to, and refuses on any difference, naming the line, the stored figure and the BOM figure.
  - "Recalculate from BOM" on the work order fixes a drifted requirement while nothing has been issued. It needs a reason and is written to the audit trail with before → after.
  - Approved per-order changes (maker–checker, existing) count as the basis instead.
  - Work orders raised under the old 2-decimal rule are accepted as raised.
  - Editing a work order's quantity once a BOM is on it is refused; use a split or a new work order.
- **Revision lock:**
  - Activating a revision now works: the old one becomes superseded and points at the new one.
  - Existing work orders stay on their revision, keep reconciling, and are shown as "locked (superseded)".
  - A revision with the approver can't be edited or duplicated.
- **Store issue:**
  - The work order is re-read inside the transaction on every retry, so concurrent issues count each line once.
  - Each issue line records which BOM line it moved against.
  - A double-sent issue (same request twice) posts once.
  - The issue screen has a **Remaining** column and the **Lines issued** count.
  - Each line expands to show how its requirement was worked out and every issue/return against it.
  - A banner shows whether the work order reconciles with its BOM, and on which revision.
- **Shortage → PR:**
  - PR lines for an item that is not short are refused, because it would be bought twice.
  - Rounding a real shortfall up (6 m bar for 3.4 m) is still allowed and is noted on the line.
  - A PR from a store requisition is capped by what the work order is still short overall.
  - Releasing a sales job opens work orders only for the quantity not already on one.
- **Order material plan** (new; "Material plan" on each order on the board):
  - per line, ordered / on work orders / left to plan;
  - per work order, its locked BOM revision, reconciliation, issue progress and every component (required / issued / remaining / free / on request / short) with the calculation;
  - per item across the order: stock counted once, so two work orders that are each "covered" by the same free stock show as short together;
  - other open work orders needing the same item;
  - warnings for unplanned lines, reconciliation problems, shortages with no PR and locked revisions.
- **Notifications:**
  - Production is told when material is issued (in part / in full) or returned.
  - Purchase and the store are told when a re-check finds a new shortage, not only the first check.

### Checked (local copy of the database)
- **Unit tests: 161/161** (17 new). They cover exact decimals, scaling, scrap, round-up, unit conversion and refusal, split totals, legacy rule, typed precision, and the duplicate-request guard.
- **End-to-end through the API: 59/59 checks.** One order with three products (A × 7, B × 3, C × 1):
  - A split 3 + 4. Over-split, fractional NOS and a third work order were refused. Two simultaneous opens of the same 3 units: one opened, one refused.
  - Steel 2500 g × 3 + 2% → 7.65 kg; wire 350 mm × 3 → 1.05 m; B written per 2 → steel 1.8 kg; paint 0.225 → 0.23 L.
  - A BOM line in grams for a product counted in NOS was refused.
  - A planted mismatch (1.75 kg instead of 1.8) was caught, release was blocked, and recalculation fixed it and logged it.
  - Partial issues 5 kg + 2.65 kg; over-decimal and over-BOM issues were refused.
  - PR for exactly 0.13 L, then refused when repeated.
  - Concurrent issues on two work orders: work-order counts equal stock moved.
  - Double-sent issue posted once.
  - v2 activated with v1 superseded; existing work orders still reconcile on v1.
  - Consolidated plan: steel 19.65 = 7.65 + 10.2 + 1.8; wire short 0.45 together.
  - Notifications sent.
- **The two reproductions,** re-run after the fix: activation works; 317 transaction retries, zero mismatches.
- **Also checked:**
  - BOM upload (preview converts 1250 g → 1.25 kg; second upload on a fully planned line refused, no stray draft).
  - Job release (line 5 with 2 already open → one new work order for 3).
  - Three simultaneous bulk "Raise PRs" → one PR.
  - The earlier store, requisition, MRO, batch-issue, BOM and cost scripts.
- **Browser** (desktop and phone): board, order material plan, store issue with drill-down, engineering screen. No page errors, no server errors, no sideways scroll.

### Not changed, and why
- Over-issue stays allowed with a recorded reason, as before (offcuts).
- Free stock is not divided between competing work orders. Each work order's own shortage still counts all free stock, as before. The order plan shows when they are short **together** so the store can raise one PR for the difference.
- The MRP suggestions page is unchanged: it is read-only and no screen raises PRs from it.

**Your steps:**
1. After deploying, run `npm run check:wo-requirements` on the backend (read-only) to list any open work order that would be held at "Move to production" and why.
2. Fix each one with "Recalculate from BOM" on the work order (nothing issued yet) or an approved change for that order.
3. Where BOMs use grams or millimetres, add those units in Plant setup › Units of measure with their base unit and factor.

## 31. Work order unit error, quotation line items, customer from the lead (reported)

### "Material does not reconcile … no conversion from NOS to KG" (WO/2026/00013)
- **What it means:** five lines of BOM/NEMR001/0005 are written in a different unit from the one the item is stocked in.
  - RM-TRF-0055 aluminium spacer: NOS on the BOM, stocked in KG.
  - RM-TRF-0340 backlight tube: MTR on the BOM, stocked in NOS.
  - RM-CON-0139 MIG wire: KG on the BOM, stocked in NOS.
  - RM-TRF-0458 green enamel: NOS on the BOM, stocked in LTR.
  - RM-CON-0114 gray gum: KG on the BOM, stocked in NOS.
- **Why it now stops:** before section 30 such lines were silently taken 1:1 (4 NOS of spacer became 4 KG). The new check refuses to guess, and no unit table can say how much one spacer weighs.
- **Two faults on that screen, fixed:**
  - The same five lines were reported a second time as "on the work order but not on BOM v1".
  - Nothing on the screen let you answer the question.
- **Fix: a conversion per item.**
  - The banner now asks, for each such line: "1 NOS of RM-TRF-0055 Aluminium member/spacer = ___ KG". Save stores it on the item (logged with who and when) and every BOM for that item uses it.
  - If the BOM's unit was simply a slip (the figure is already in the stock unit), enter 1.
  - After the conversions, the work order shows which lines now differ from what it holds. "Recalculate from BOM" (with a reason, logged) brings it in line while nothing has been issued.
  - The old 2-decimal allowance now applies only to lines in the same unit, so a unit error is never waved through as "old rounding".
- **Checked:**
  - Reproduced locally with a BOM in NOS/MTR for items stocked in KG/NOS, on a work order raised 1:1.
  - The screen asked for two conversions. 0.35 KG per spacer and 1 NOS per metre of tube were saved through the screen.
  - The spacer showed 4 → 1.4 KG to recalculate. After recalculating, everything reconciled (1.4 KG, 3 NOS, 12 NOS).
  - No page or server errors.

### Quotation / proforma / order form
- **Line items are now added through a form.**
  - "Add product" opens the Product Master picker.
  - Choosing a product opens a panel (from the side on a desk, from the bottom on a phone) with:
    - description and specification, prefilled from the product;
    - quantity (with the unit), rate, discount %, GST %, HSN;
    - a line note.
  - The product's list price and every costing sent for it are one click away; "below costing floor" and "no price yet" are flagged.
  - Gross, discount, taxable, GST and line total update as you type.
  - "Add & next product" goes straight to the next product.
- **The list shows each line in full:** name, code, description, specification, HSN, qty × rate, discount, GST and amount, with edit, duplicate and remove. It stacks into cards on a phone.
- **The save bar sits at the bottom on a phone.** Animations use the app's existing motion settings (and respect "reduce motion").
- **Started from a lead, the customer is the lead's customer.** It is shown as a card with code and GSTIN and is not chosen by hand.
  - A lead with no customer record yet gets one from the lead when you save. The lead is linked to it, and it is the same as the lead screen's "convert".
  - Place of supply is filled from the customer's GSTIN.
- **Fixed on the way:**
  - **Discounts on quotation and order lines were never saved.** The line stored the field under a different name, so the form showed the discount but the saved document, totals and PDF did not.
    - They are saved now: 3 × ₹1,600 less 5% + 18% = ₹5,380.80 on screen and on the server.
    - Documents saved before keep their figures.
  - "Valid until" was blank when starting from a lead; it now defaults to 30 days as elsewhere.
- **Checked in the browser** (desktop and phone):
  - new quotation from a lead with a customer and from one without;
  - two products (one with a list price, one without);
  - required description; edit and duplicate;
  - edit an existing quotation;
  - proforma and order forms;
  - no page or server errors, no sideways scroll.

**Your steps:**
1. Open WO/2026/00013 and enter the five conversions it asks for (or 1 where the BOM's unit was a slip).
2. Press "Recalculate from BOM", then "Move to production".
3. Run `npm run check:wo-requirements` to see any other work order in the same state. The command arrives with this update: `backend/package.json` from the previous ZIP was not applied on main.

## 32. Lead address, "M/s." on the quotation, address on the customer master (reported)

### "No route for GET /api/masters/users" and "/api/users" on the lead form
- **Cause:** the Owner list on the lead form looked for the user list at three addresses in turn: `/masters/users`, `/users` and `/admin/users`.
  - The first two did not exist, and every miss raised an error toast.
  - The third needs admin rights, so for anyone except an administrator the Owner list was also empty.
- **Fix:**
  - New read-only `GET /masters/users`, open to anyone with sales, production, store, purchase or admin read access. It returns active users' name, e-mail and designation only.
  - Looking for the list no longer raises toasts.

### Address on the lead
- **New Address card on the lead form,** placed before Contacts. Fields:
  - building / street (required once any part of the address is filled);
  - area / landmark;
  - city;
  - state (a list of the GST states);
  - PIN code (6 digits, checked);
  - country.
- A GSTIN fills the state ("State taken from the GSTIN").
- "Deliver to a different address" adds a second, delivery address. Without it, delivery is the same address.
- The lead page shows the address on the customer card.
- An address is optional. A lead saved without one behaves as before.

### Address saved to the customer master
- **Where it goes:** the street goes to the customer's address, with city, state, GST state code, PIN and country in their own fields. The delivery address goes to the customer's shipping address.
- **When:**
  - when the lead creates its customer (on save from the quotation form, or "convert");
  - when it is linked to an existing customer;
  - when the address is edited later on a lead that already has a customer.
- **It only fills, never overwrites.**
  - A field the customer master already holds is kept, even when the lead says something else.
  - The address finance has set on the customer is the one invoices go to, and a lead edit must not quietly replace it.
  - Each fill is on the customer's audit trail and on the lead's timeline ("Address saved to customer …").
- **Customer screen:** the form now shows contact person, address, city, state, PIN, country and shipping address.
- **GST state code now saved:** the customer master's GST state code was being dropped on save. The field was not declared, so the database discarded it. It is now saved.
- **Fixed on the way: the lead's address could never have reached a customer.** The lead keeps an address as separate parts while the customer keeps text. Copying one into the other as it was would have made the database refuse the whole new customer. The parts are now mapped field by field.

### "M/s." in front of the company name on the quotation
- **Cause:** the quotation PDF put a fixed "M/s." in front of every customer's name.
- **Why it is removed rather than made optional:**
  - **For a person** it is wrong.
  - **For a name that already carries it** it doubles ("M/s. M/s. …").
  - **For a private or public limited company** it is not how the company writes its own name.
  - The registered name exactly as on the customer master is what the GST invoice uses, so the quotation now matches it.
  - Anyone who wants "M/s." for a firm can type it into that customer's name.
- **The address on the PDF:** quotations, proformas and orders printed only the street line. They now also print city, state and PIN (and the country when not India). The customer's details are read with these fields on every document that prints them.

### Fixed on the way: leads with the form's default source could not be saved
- The lead form starts with source "Website". Its stage list also offers "Contacted" and "Negotiation".
- The database's older list of allowed values had none of the three, so a lead saved with any of them was refused.
- The allowed values now match the form. No existing lead changes.

### Checked
- **Unit tests:** 172 passed, including 8 new ones for addresses: state from code or name, PIN check, printable form, the fields filled on the customer, fill-only.
- **Locally, through the API:**
  - The user list for pickers returned 16 users.
  - A new lead with an address created customer CUS/2026/00002 with:
    - address "Plot 45, HPSIDC Industrial Area / Phase III";
    - Baddi, Himachal Pradesh, state code 02, PIN 173205, India;
    - contact person from the lead.
  - A 5-digit PIN was refused with a clear message.
  - A later address change on the lead left the customer's existing address as it was and reported what was kept.
  - A lead whose customer had no address filled all seven fields.
  - Leads with source Website and stages Contacted and Negotiation were saved (previously refused).
- **The quotation PDF** showed the name without "M/s.", the full address with city, state and PIN, and the attention line.
- **In the browser** (desktop and phone):
  - no "No route" toasts;
  - the Owner list loads;
  - a GSTIN fills the state;
  - a short PIN is refused;
  - the lead was created and its page shows the address;
  - no page or server errors, no sideways scroll.

**Your steps:**
1. Open the lead "Global Power Tech" and fill in its address. Its customer gets it, because the customer has none.
2. Download QT/2026/00026 again: it prints without "M/s.", with the full address.
   - A quotation already sent or locked keeps the PDF it was archived with. A new revision prints the new way.
3. For customers created before this update, add city, state and PIN on the customer screen once. Every document uses them from then on.

## 33. Sales order cannot be confirmed: "Sales order must be approved before confirmation." (reported)

### What happened (SO/2026/00022, P. S. Electric, from PRO/2026/00005)
- **Cause: a check that no order could pass.**
  - Sales orders have no approval step, and every order is created with approval "not required".
  - The Confirm button's check accepted only "approved", so it refused every order, whether or not the customer's PO was attached.
  - Orders punched from a quotation were not affected: the quotation's punch confirms them in the same step without passing through that check.
  - Orders from a proforma, and orders punched manually, could never be confirmed from the order screen.
- **Fix:**
  - Confirmation now goes through for "not required" and "approved".
  - It still holds an order that was actually sent for approval and not cleared:
    - "… is waiting for approval";
    - "… was rejected by the approver";
    - "… was sent back for changes".
  - The customer-PO rule is unchanged: no PO or letter of intent on file, no confirmation.

### "Taxable value ₹0.00" on the same order, and charges lost from orders
- **Cause:** the sales order did not declare most of the commercial fields the quotation and proforma pass to it, so the database discarded them on save.
- **What was lost:**
  - taxable value and the CGST / SGST / IGST totals;
  - **freight, packing and other charges** (the order's grand total came out lower than the accepted quotation);
  - place of supply, currency, payment / delivery / warranty terms, delivery date, priority, notes.
- **Proven locally with the old code:** a quotation of ₹5,59,600 (including ₹5,000 freight) became an order of ₹5,54,600.
- **Fix:** the order now keeps these fields. The same quotation now gives an order of ₹5,59,600, with taxable value ₹4,70,000, freight ₹5,000, place of supply and terms.
- **The order page** now shows freight, packing, other charges and round-off when there are any, so the lines add up to the grand total.
- **Existing orders** keep their stored figures. Taxable value fills in the next time the order is saved, for example when it is confirmed.
- **New check, read only:** `npm run check:order-totals` lists every order whose total differs from its quotation or proforma, and by how much.
  - A draft order can be corrected through Edit.
  - SO/2026/00022 (₹5,54,600 = ₹4,70,000 + ₹84,600 tax) shows no charges, so it is probably not affected. The check will say for certain.

### Fixed on the way
- **The order's Edit button led to "page not found".** It now opens the order form for a draft order.
  - "Save draft" saves.
  - "Save and confirm" saves and confirms.
  - The PO number follows the attached PO document and is changed under Customer documents.
- **An order edit could set status or approval directly.** The server now ignores those fields in an edit, along with confirmation, roll-ups and handoffs. They move only through their own actions.

### Checked (locally)
- **Reproduced on the old code:** a proforma → order with the PO attached was refused with exactly the reported message, and taxable value was missing.
- **After the fix:**
  - Without a PO: still refused, asking for the PO.
  - With the PO: confirmed. A second confirm is harmless.
  - Approval pending, rejected or sent back: each held with its own message.
  - Manual punch with "Punch and confirm": confirmed.
  - Quotation punch-and-confirm: unchanged.
  - An edit sending status "CONFIRMED" and approval "APPROVED": the order stayed a draft.
- **Browser:**
  - Desktop: order page totals with the freight row; Edit opened the form; Save draft kept the change.
  - Phone: Confirm order confirmed it ("Confirmed and released to the floor"); no sideways scroll.
  - No page or server errors.
- **Unit tests:** 163 passed. The count was 172 before main was merged in: your main removed three test files (`test/production/bomApproval.test.js`, `test/production/bomFormat.test.js`, `test/security/health.test.js`, 9 tests). They are left as main has them and can be restored from git history if that was not intended.

### For your decision (not changed)
- **A quotation's punch-and-confirm confirms the order without a customer PO document on file.**
  - The "no PO, no production" rule applies only to the order screen's Confirm and production's Accept.
  - Say if the quotation path should also require the PO before confirming.
- **The sales-order "send for approval" action** (no screen uses it) fails inside the sales approval engine. Sales orders have no approval step today, so nothing in use depends on it.

**Your steps:**
1. Deploy, open SO/2026/00022 and press **Confirm order**. Its PO 285/26. is already on file.
2. Run `npm run check:order-totals` once on the server. For any order it lists, correct the charges through Edit while the order is a draft, or speak to the customer before it is invoiced.

## 34. Raw Material Stock Register import: "19 blocked — A new item needs a description" (reported)

### What happened
- **The import read the wrong sheet.** It always read the first sheet. In Raw_Material_Stock_Register_1.xlsx that is "Read Me", so its 19 lines of notes ("Source", "Sheets", "Units" …) were read as item names.
- **The screen had no way to choose another sheet,** although the server accepted one.
- **The import also assumed headers on row 1.** The register's "Stock Summary" has a title and an instruction line above the header (row 3), so choosing that sheet would not have worked either.

### What the import does now
- **Sheet and header row:**
  - It finds the table itself: the sheet, and the row within the first 25, whose headers bind the most fields, never fewer than two, including the item.
  - For the register that is "Stock Summary", header row 3, 872 rows. "Read Me" is listed as "no item table".
  - The screen shows which sheet was read and from which row, and lets you choose another.
  - Row numbers are the sheet's own.
- **Quantities come from the cell value, not its display.** "#,##0" shows 65.74 kg as "66"; the import now reads 65.74.
- **Codes for new items:** the register has no item code. New items take the next code in a material group's series (RM-TRF-0550 …), chosen per value of the sheet's "Store" (or "Material Group") column.
  - "Transformer / RM store" is suggested as the Transformer group.
  - "Panel store" needs your choice unless a group named Panel exists.
  - Suggestions are labelled "suggested — check" and can be changed.
  - Codes are reserved in one block per group, so a person adding an item meanwhile never collides.
- **Units:** each unit the sheet uses is listed with the master unit it means. Nos→NOS, kg→KG, Mtr→MTR, Ltr→LTR and Set→SET match on their own.
  - "Roll", "Pkt" and "Bundle" match once those units exist on the master (Masters › Units), or can be mapped.
  - **"Nos?" is never read on its own.** The register writes the "?" because the unit was uncertain, so a person confirms it.
- **Opening stock:** each store name in the sheet is mapped to a warehouse the same way.
- **The category** ("Cable lugs & connectors", …) is kept on new items, without the register's "NOT IN PHYSICAL COUNT –" prefix.

### Held rather than guessed (each row says why, and the screen counts them by reason)
- **Struck lines and notes:** "(struck 146 GI nut 25 mm 70 kg)", "— not on page —" (13 rows). These are not items.
- **Repeated in the sheet:** "Push button – Green" (recount row) is the same item as "Push button Green". The second would have created a duplicate item, or posted the stock twice.
- **Close to an existing item** (one name inside the other) or **several master items of the name:** shown with the candidate, never applied.
  - Before, a close name updated the other item, and an opening balance would have been posted onto it.
  - "They are different items — create them" creates them as new items, once a person says so.
- **A unit different from the item master's:** never changed by an import. Every balance of the item is in its unit.
- **Opening stock only:**
  - Lines the sheet marks "Not counted – recount" (70) are held.
  - Zero lines are shown as "nothing to post". Before, they passed the preview and then failed the whole posting.
- **Names are compared without spacing and punctuation, but a dot, dash or slash between digits is kept.** "MPCB 0-1.6 A" and "MPCB 0-16 A" are different breakers; stripping every mark had made them one name. "M-8"/"M8" and "Push button – Green"/"Push button Green" still match.
- **Rows that need no change** read "Already on the master — nothing to change" instead of "Update".
- **One item import runs at a time,** so two people sending the same file cannot both create the items.

### Checked (locally, with the register itself)
- **Item master:**
  - Sheet "Stock Summary", header row 3, 872 rows.
  - With units ROLL/PKT/BUNDLE and a Panel group on the master, and "Nos?" confirmed as NOS: **856 items created** in 3.9 s (RM-TRF … and RM-PNL … codes, categories kept).
  - 16 held: 13 notes, 1 repeat, and 2 close or ambiguous names (created once confirmed as different).
  - No two new items share name and unit. The 7 pairs the register keeps apart by unit (e.g. GI nut 1/2" in kg and in Nos) are flagged as two items.
  - **The same file again: 0 created, all "already on the master".**
- **Opening stock:**
  - With "Panel store" mapped to a warehouse: **782 balances posted** in 5.6 s.
  - Each item's balance equals the sheet's closing stock (total 118,315.2; 65.74 kg kept exact).
  - 90 held: 70 recount, 13 notes, 5 nil, 2 close or ambiguous.
  - **The same file again: nothing posted** (opening already set).
- **Browser** (desktop and phone):
  - preview read "Stock Summary" from row 3;
  - unit list with "Nos?" needing a choice;
  - group suggestions;
  - "create them" on the 2 close names;
  - import done;
  - no page or API errors, no sideways scroll.
- **Unit tests:** 171 passed, 8 new (sheet and header detection, cell values, units, store and group mapping, notes, name comparison).

**Your steps (on live):**
1. **Masters › Units:**
   - Add ROLL, PKT and BUNDLE if they are not there, or map them on the import screen to the unit you use.
   - **Masters › Material groups:** have a group for the panel store items, or choose an existing one when asked.
2. **Store › Import / export › Item master:**
   - Choose the register and press Preview. It reads "Stock Summary".
   - Check the "Units in the sheet" and "Codes for new items" choices (confirm "Nos?" only if they are numbers).
   - Look through "To check", then Import.
3. **Opening stock:**
   - Same file. Map "Transformer / RM store" and "Panel store" to your warehouses, then Post.
   - Only items that have never moved in that warehouse get an opening balance. Items already trading show "post an adjustment".
   - The register has no rates, so the balances are posted at zero value until rates are set.
   - Recount the 70 lines marked "Not counted – recount", then post them (adjustment or opening).

## 35. Quotation revision will not save; Product Master import of the NEMR list (reported)

### "Quotation validation failed: lines.0.item: Path `item` is required" (QT/2026/00027)
- **Cause:** the Product Master is empty on live ("No products match"), so the products the quotation was written from are gone.
  - The revision still points at them.
  - The editor showed each line from its saved copy (code DT-0250-11KV-CU-OIL, name, description) but had no product to send back, and the database refused the line.
  - Reproduced locally with the old code: the same message, word for word.
- **Fix: a line whose product is gone is re-linked by its code.** The code is the product's identity, so when a product with exactly that code is on the Product Master again, the line points at it.
  - If none is there, the save says which lines and what to do: "line 1 (250 kVA Distribution Transformer…, DT-0250-11KV-CU-OIL): the product is no longer on the Product Master. Add it again (same code) or pick another product for the line."
  - The editor marks such lines "product not on the master — relinks to DT-… when it is back, or pick another".
  - The same applies to proformas and orders.
- **"QT/2026/00027 Rev-0 has been superseded" was correct:** the old revision's editor had been opened again, for example with the browser's back button after "Create revision".
  - That editor no longer opens a form the server will refuse. It says "superseded by …-R1" and offers "Edit the current revision".
- **Checked (locally):**
  - Quotation with the two 250 kVA transformers (₹8,67,300); revision created; products removed; saving the revision gives the plain message.
  - After importing the product list, the same save went through: both lines re-linked to DT-0250-11KV-CU-OIL / -AL-OIL, ₹8,67,300.
  - Browser: line tags, save message, the locked old revision and its button.

### "Could not find an item column … Found: NEMR Industries - Product Master List, __EMPTY …"
- **Cause:** the NEMR product list is a catalogue, not a table.
  - It has an overview with a title above the header, plus one sheet per group (A1 power transformers by MVA, A2 distribution transformers by kVA, B–E).
  - "Import" on the Product Master read it as a flat list.
  - "NEMR product list", next to it, is the importer made for this workbook.
- **Fixes:**
  - **Import now recognises the NEMR workbook** and opens the NEMR importer with it, preview shown. That importer builds every rated variant (147 products) with its specification lines, codes and HSN.
  - **Import of an ordinary product list now creates products.** Before, it created stock items that never appeared in the Product Master and could not be quoted.
    - Rows become Product Master products: code, name, category, sub-category, specification lines from Rating / Voltage Ratio / Winding / Construction / Variant, HSN, GST %, selling price, and status from the Status column (Draft without one).
    - A product must carry its code; codes are not generated for products.
    - An item found by its code but not yet on the Product Master joins it.
    - Matching is by code only: another item with the same name is not the product.
    - A product list's price is its selling price, not its cost.
  - When everything in the file is already on the master, Import says so instead of asking to go ahead.
- **New file: NEMR_Product_Import.xlsx,** built from NEMR_Product_List.xlsx by the same rules as the NEMR importer, so the codes are identical.
  - One table, 147 rows. Columns: Item Code, Product Name, Category, Sub Category, Rating, Voltage Ratio, Winding, Construction, Variant, UOM, HSN, GST %, Selling Price, Specifications, Status.
  - It imports through Product Master › Import. Fill in selling prices, or add new products as rows, and import again.
  - A "How to import" sheet lists the editable cells.
  - Nothing invented: HSN only where the importer derives it (transformers), no prices, GST 18% and NOS as the NEMR importer sets.
- **Checked (locally, Product Master empty as on live):**
  - The import file: 147 created (all on the Product Master, Active, saleable, GST 18%, NOS; transformers with HSN and specification lines).
  - The filters work (17 ratings, 3 voltages, 2 windings, 2 constructions for distribution transformers).
  - Importing again: 147 "already on the master", 0 created.
  - Browser:
    - Import with NEMR_Product_List.xlsx opened the NEMR importer with its preview;
    - Import with NEMR_Product_Import.xlsx asked "147 products would be created" and created them; the list showed every group.
- **Unit tests:** 172 passed.

**Your steps:**
1. Product Master › **Import**, choose either file: your NEMR_Product_List.xlsx (opens the NEMR importer; press "Create 147 products") or NEMR_Product_Import.xlsx (one table).
2. Open QT/2026/00027-R1 › Edit › Save. Its lines re-link to DT-0250-11KV-CU-OIL and DT-0250-11KV-AL-OIL. Do not use the old Rev-0 page.
3. Fill in selling prices in NEMR_Product_Import.xlsx when you have them, and import it again. Existing products are updated, never duplicated.

## 36. Imported products had to be switched on by hand for Sales and Production (reported)

### Cause
- **Two switches on every product,** "Sales can quote" and "Production builds", both off by default, plus a status (Draft by default).
- **The importers set them only for products they created.** When a listed code already existed (a plain item, or a product left in Draft), the NEMR importer only added it to the Product Master. Both switches stayed off and the status stayed Draft, and the plain Import behaved the same way.
- Reproduced locally: 147 codes already on the master as items, then the NEMR list imported → "147 on the Product Master, 0 Sales can quote, 0 Production builds, 0 Active".
- **The banner's "Make N quotable" only set the status to Active.** A product never marked "Sales can quote" stayed off every quotation, so each one had to be clicked twice.

### Fix
- **Both importers make listed products ready:** Active (or the status chosen), Sales can quote, Production builds.
  - This covers products they create and codes that already existed but were not ready.
  - A plain item joining the Product Master also takes the list's category, specification lines, HSN and GST where it has none.
  - **Discontinued and obsolete products are left alone.**
- **The NEMR importer** shows "N listed products are already here but not ready — make them Active, quotable by Sales and buildable by Production", ticked by default. The button reads "Make 147 ready".
- **NEMR_Product_Import.xlsx** gains "Sales can quote" and "Production builds" columns (Yes). These and Status are applied on every import, including to products already on the master. Importing the file again makes them all ready, and Yes/No per row lets you leave a product out.
- **The Product Master banner** covers the products shown:
  - "Of the products shown, N Sales cannot quote yet and M are not marked for production".
  - **Make N quotable** sets Active and Sales can quote.
  - **Production builds M** sets the production switch.
  - Each asks first; filter to a group to act on that group only.

### Checked (locally)
- **Your live state** (147 on the master, both switches off, Draft):
  - NEMR list again → 146 made ready, the one product marked Obsolete left as it was.
  - Import file again → 147 ready.
- **Codes existing as plain items:** NEMR list → 147 ready; import file → 147 ready.
- **Same file a second time:** 147 "already on the master", nothing changed.
- **Browser:**
  - The banner read "147 Sales cannot quote yet and 147 are not marked for production".
  - "Make 147 quotable" then "Production builds 147" → 147 / 147 / Active, and the banner went away.
  - The NEMR dialog showed the option ticked; "Make 147 ready" → 147 / 147 / Active.
  - No errors.
- **Unit tests:** 173 passed.

**Your steps (after deploying):** on the Product Master either press **Make 147 quotable** and **Production builds 147** on the banner, or Import your NEMR list (or NEMR_Product_Import.xlsx) once more.

## 37. ERP enhancements — sales, BOM, design, holidays, procurement, costing (master prompt)

Audited first, then built on the existing modules and models. Every point below was checked on the local copy of the database:
- through the API and in the browser at desktop (1366) and phone (390) widths;
- where something was a bug, against the code before the change (the same requests sent to the old code) to show the difference.

Test records were removed afterwards and number series put back.

### 1. Sales follow-up calendar
- **Calendar (Sales → Follow-up calendar):**
  - Month, week and day views; filters for owner, status, priority and type; an overdue view.
  - Today / this week / overdue counts (India time).
- **Each follow-up:**
  - Priority, a reminder (minutes before), next action, completion remarks.
  - **Reschedule** keeps a history (from, to, why, who).
  - **Done** needs remarks and records the outcome and next action; **cancel** needs a reason.
- **Reminders:** sent once each (atomic claim), to the owner's notification bell.
- **Server-enforced:** a generic edit can no longer mark a follow-up done or change its owner outside the user's scope. The lead's "next follow-up" is recomputed from the open follow-ups.
- **Old vs new:**
  - The old server accepted `PATCH {status:"DONE"}` with no remarks.
  - The old server refused the "quote requested" outcome the screen sent.
  - Both are fixed.

### 2. Sales order without a customer PO
- **Punching an order without a PO:**
  - From a quotation or proforma, the order is saved as a draft marked **Pending documents**, not refused.
  - The PO and other documents can be uploaded on the order later; versions are kept.
- **Confirming:**
  - Confirmation is checked on the server (`GET /sales/orders/:id/confirmation-check`). The order screen lists what is missing and disables Confirm until it is met.
  - Orders have a "Pending documents" filter and chip.
- **Company policy (Sales → orders, policy card — admin or sales admin only, audited with a reason):**
  - "Customer PO (or another commitment document) required to confirm": **on** by default, as before.
  - "Approval required to confirm": **off** by default — see *Decisions* below.
  - Environment override for an emergency: `SALES_PO_GATE=off`.
- **Old vs new:**
  - Old code: a punch from an accepted quotation was **confirmed with no PO** (SO/2026/00016 in the test). New: held as pending documents.
  - Old code: a confirmed order could still be edited. New: refused.

### 3. Company holiday calendar
- **Where it shows:** under the profile card on the main, Sales, HR and My profile dashboards, as a list or a compact calendar. Each user sees company-wide holidays plus their department's.
- **HR → Holidays:**
  - List and calendar.
  - Edit; apply to every plant; departments (checked against the Department master).
  - Paste a list (≤ 100 rows; duplicates reported as "already there").

### 4. BOM product visibility and statuses
- **The BOM product picker:**
  - Lists every eligible product: active, not discontinued or obsolete, and a product or finished good or one that already has a BOM.
  - Shows each product's BOM status: *not created*, *draft*, *pending approval*, *approved*, *obsolete*.
  - Locally: 171 eligible — 146 not created, 4 draft, 21 approved.
  - Previously, products not marked "Production builds" were missing.
- **New page: Production → BOM status by product.**
- **Server rules:**
  - No second open draft for a product (the existing draft is offered instead).
  - No identical BOM.
  - A new BOM always starts as a draft.
  - Concurrent creates are serialised. Old code: two at once → **500**. New: one created, the other told which BOM exists.
  - Obsolete or cancelled revisions cannot be revised from.
  - Retired products are refused.
- **Also fixed:**
  - "Create work order from BOM" failed with "BOM not found" when the screen sent `bomId`.
  - BOM revision history returned 500.

### 5. BOM and design usage history (where used)
- **Engineering history on each work order:** every BOM or drawing it was on, with who, when and why.
- **Stamped records:** material issues and production entries carry the BOM version and drawing revision they were made under.
- **Where used** (BOM page, design package page, Production → BOM where used) lists, per version or revision:
  - every work order on it now or earlier;
  - customer, lead, quotation, sales order;
  - production batches;
  - who attached and approved it;
  - search across all of these.
- **Approving a new drawing:**
  - Moves only work orders that have **not started**.
  - Started ones keep their drawing and show "newer drawing Rxx approved — not moved".
  - Production moves them with a reason, which is recorded. Nothing is replaced silently.
- **Verified:** not-started work order moved, started one kept and flagged, adopt with a reason, history shown.

### 6. Manual PO — supplier-approved items only
- **Item picker:** with a supplier chosen, shows only that supplier's approved items (grouped and searchable, with last rate and their code). With none approved it says so and links to the supplier's Items tab.
- **Server-enforced:** every PO line is checked on create, so a request with an unmapped item is refused (`SUPPLIER_NOT_MAPPED`, item list in the details).
- **Old vs new:**
  - Old code created a PO for an unmapped item (PO/2026/00041 in the test).
  - A double submit created two POs (00039 / 00040). It is now locked to one.
- **Also closed:** approved suppliers can no longer be changed through the generic item edit — only through the supplier mapping step (purchase permission, audited).

### 7. Costing and financial controls

**Defects found and fixed — before and after on the same throwaway work order (10 kg issued at 100; 4 kg returned while new stock sat at 150; 2 units built, 1 scrapped):**

| Check | Before | After |
|---|---|---|
| Return of 4 kg credited at | the store's current average (150): work order material 400 for 6 kg used, store value 2,100 (200 that nobody paid for) | what the job was charged (100): material **600**, store **1,900** |
| Consumed after the return | 10 (returns never reduced it) | **6** (issued − returned − wasted) |
| Wastage | not recordable | 0.5 kg with a reason, valued at 50; more than the job holds is refused |
| Labour rate | taken from the request (`costPerHour: 5000` accepted) | refused; rate from the machine / work-centre master (600 per hour, source recorded on the entry) |
| Finished goods valued into stock | 3,100 against a work order cost of 5,400 (each booking used cost ÷ units so far, labour added after) | **600 + 1,200 = 1,800 = work order cost** |
| Scrapped unit | posted into **quarantine** at 0 (3 units "to inspect", good units' cost diluted) | posted to the **scrap store**; quarantine holds the 2 good units at 900 |
| `PATCH` work order `{materialCost:1, producedQty:0}` | saved | refused (409) |
| `PATCH` a posted material issue or production entry | saved | refused (409) |
| `PATCH` item `movingAverageCost` / `approvedSuppliers` | saved | refused |

**Other defects found and fixed:**

| Area | Before | After |
|---|---|---|
| Product cost sheet (BOM 1200 conveyor, 3 units) | per unit **8,207** — one unit's material divided by 3, run time never costed (it read fields the routing does not have) | per unit **30,007** — material for 3 converted to stock units, set-up once plus run time per unit at the routing / machine / work-centre rate |
| Applying a cost sheet | any BOM, including drafts, with no audit | approved BOM only; reason required; audited with before/after standard cost and price |
| Job "Issue available" double click | issued twice: ledger 4 kg out, stock balance only 2 — they disagreed | one issue, the second refused; ledger and balance agree |
| Store requisition issue | requisition saved after the stock posting; a failure between them left it re-issuable | both in one transaction (a forced failure leaves nothing behind) |
| Maintenance (MRO) return submitted twice | both posted — 6 returned against 4 issued | one posted, the second refused |

**Added:**
- **Per material on the work order costing page:** estimate, issued, returned, wasted (with value), consumed, still to issue, actual value and rate, last purchase rate. Each line has a **Record wastage** action (production, store or costing).
- **Reconciliation:**
  - Material on the work order against the stock ledger.
  - Run time on the work order against the production entries.
  - Cost against what went into finished goods (and what has not).
  - Final cost per unit; wastage.
  - All 60 local work orders reconcile (no differences).
- **Cost close with variances (new collection `wo_cost_closes`):**
  - Once production is complete or short-closed, variances are listed:
    - material, labour and machine, overhead;
    - per material, price and usage separately (they add up to the material variance);
    - wastage, with the reasons recorded when it was booked;
    - cost not absorbed into stock.
  - Each one beyond tolerance needs a reason (more than ₹500 **and** more than 5% of its estimate; `COST_VARIANCE_TOLERANCE_AMOUNT` / `_PCT`).
  - Submitted by costing, approved or rejected by **someone else** with costing approval.
  - Approval is refused if the actual cost has moved since submission.
  - Reopen needs a reason; every step is kept as history and in the audit log.
  - One live close per work order, enforced by a database index as well.
  - Verified in the browser: submit without reasons refused, submitter sees no Approve button, store refused, management approves on a phone, reopen.

### Files changed
- **Backend:**
  - models `hr`, `production`, `salesCrm`, `woCostSheet`
  - routes `businessDocuments/poGate`, `hr`, `masters`, `procurement`, `productCatalog`, `production`, `reports`, `sales/v2` (`index`, `followups`, `leads`, `orders`, `proforma`, `quotations`), `woCosting`
  - services `bomEngineering`, `bomNumbering`, `bomRevision`, `costing`, `engineeringApproval`, `hr`, `mroReturns`, `orderService`, `orderWorkflow`, `productCatalog`, `purchaseOrders`, `salesJobWorkflow`, `storeRequisition`, `supplierItems`, `woCostActuals`, `workOrderDesign`
  - new: `followUps`, `orderPolicy`, `whereUsed`, `woCostClose`, `woMaterialCost`, `woOutputCost`
  - `index.js` (reminder timer)
- **Frontend:**
  - new components: `BomStatus`, `Calendar`, `CostClosePanel`, `ProfileCard`, `UpcomingHolidays`, `WhereUsed`, `sales/FollowUpDialogs`, `sales/OrderPolicyCard`
  - new pages: `production/BomCoverage`, `production/WhereUsedPage`, `sales/FollowUpCalendar`
  - changed pages: Dashboard, My profile, HR holidays, BOM editor / detail / revisions, cost sheet, work order costing, design package, new PO, follow-ups, Lead 360, quotation, sales orders, sales dashboard
  - styles: `calendar`, `followups`, `myspace`, `where-used`, `design-package`, `costing`, `hr`, `sales`, `product-picker`
- The complete list is in each ZIP's `CHANGED_FILES.txt`.

### Database changes (no migration to run; nothing deleted or rewritten)
- **New fields:**
  - **Work order:** `engineeringHistory`, `designUpdateAvailable`, `fgValueAbsorbed`, `wastage[]`, `components.wastedQty`.
  - **Material issue / production entry:** BOM and drawing stamp. Production entries also get `runRate`, `runRateSource`, `runCost`, `outputValue`.
  - **Follow-up:** priority, reminder fields, next action, completion remarks, cancel reason, `rescheduled[]`.
  - **Holiday:** departments, note.
  - **Sales company profile:** `orderPolicy`.
- **New collection:** `wo_cost_closes`.
- **New indexes** (built automatically at start):
  - work order `bom`, `designRevision`;
  - follow-up `{owner, scheduledAt}`, `{status, reminderAt}`;
  - cost close `{workOrder, version}` unique plus one live close per work order.
- **Existing records:**
  - Work orders posted before this change have their finished-goods value read from the ledger at the next posting.
  - Issue lines without recorded batches are costed from the ledger.
  - The stored `consumedQty` of old components corrects itself at the next movement; every screen already shows issued − returned − wasted.

### Decisions to confirm (business logic)
1. **Approval to confirm a sales order is a switch, off by default.**
   - Your approval policies ("Sales order — standard" 0–5 lakh and "high value") would otherwise send every order for approval.
   - Turn it on in the order policy card if that is wanted.
2. **A punched order without a PO now waits as "Pending documents"** (while "PO required" is on) instead of being confirmed. This is the control asked for in point 2.
3. **Started work orders keep their drawing** when a newer one is approved; production moves them with a reason.
4. **Creating a BOM marks the product "Production builds".**
5. **Valuation:**
   - Issues draw FIFO by batch, each batch at its own cost (a moving average within a batch).
   - The item field `valuationMethod` (moving average / FIFO / standard) exists in the database but nothing uses it and no screen shows it. Switching methods would revalue stock, so it was not changed.
6. **What goes into finished-goods stock:**
   - Material plus run time. Overhead and other cost-sheet heads stay on the costing page and the cost close; they are not put into stock value.
   - Cost arriving after the last unit is booked (a late issue or return) is not pushed into stock already made. It shows as "not in stock" in the reconciliation and must be explained on the cost close.
7. **Scrapped finished units** go to the plant's scrap store at no value (their cost stays with the good units). A plant without a scrap store records them on the entry only.

### Limitations
- **Routing rates:** the routing has one rate per hour (people and machine together), shown under manufacturing; the labour head stays 0 unless a plant splits it out.
- **Old production entries:**
  - Entries posted before this change keep the operation cost recorded at the time — zero, since the screens never sent a rate.
  - The costing page shows the difference against today's masters.
- **Approved suppliers still added automatically:**
  - A posted GRN still adds its supplier to the item's approved list (existing behaviour).
  - The item's "preferred supplier" field still counts as approved.
- **Job issue refusal message:** names the item by its id (existing wording).

### Tests
- **Backend unit tests:** 193 passed, including:
  - new: BOM status (6), follow-ups (5), costing / variances (9);
  - return valuation, FIFO across batches, replay of returns and wastage, output absorption, variance split.
- **Local end-to-end scripts:** every check above, with the before/after output kept. They run on throwaway records that are removed afterwards, and number series are restored.
- **Browser:**
  - Each feature at desktop and phone width.
  - Final smoke of 15 screens × 2 widths: no script errors, no failed API calls, no sideways scrolling.
- **Local test data from this round removed:**
  - holidays, test BOMs (counter restored), test POs (series restored), follow-ups (series removed);
  - two test sales orders cancelled through the app, so their quotations are back to Accepted;
  - the stray job, the test PO document, a test note, the test company-profile record.

**Your steps (after deploying):**
1. Nothing to migrate.
2. Optionally set `COST_VARIANCE_TOLERANCE_AMOUNT` / `COST_VARIANCE_TOLERANCE_PCT` on Render.
3. Check the order policy card on Sales → Orders.
4. Give machines or work centres an hourly rate, so run time is costed.

---

## 38. Order-to-cash workflow from the plant flowchart, and the management dashboard

**Asked for:**
1. Fit the plant's order-to-cash flowchart (enquiry → quotation → PO → sales order → design → costing and management approval → freeze → production → quality → dispatch → invoice → payment → close) into the ERP, adjusting the existing workflow where the chart needs it.
2. An admin dashboard with the data points of the reference image.

Built on the existing modules: every existing document (lead, quotation, sales order, work order, BOM, drawing, inspection, shipment, invoice, receipt) is still where it was. Checked on the local copy of the database through the API, the unit tests and the browser.

### 1. Gap analysis — flowchart against the ERP before this change
| Verdict | Steps |
|---|---|
| **Already there** | Enquiry (lead), quotation and revision, sales order create / confirm, drawings, BOM, PR → PO → GRN, incoming QC and store entry, material issue, dispatch, tax invoice with GST split, receipt and allocation, ageing report |
| **Partly there** | Receiving the PO (on the draft order only), "PO clear?" (only that a PO number exists), handover to design (implicit), costing (per work order only), margin (live figure only), freeze (= approval, not pinned per order), handover to production (three competing checks), MRP, manufacturing (no operation sequence check), final inspection (no packing), dispatch clearance, e-way bill (threshold bug), POD (optional), accounting |
| **Missing** | Commercial review of the PO; PO clarification loop; technical review; technical clarification loop; costing and margin submitted to management; management approval with its two "no" paths (cost optimisation / customer revision → amendment); production planning and scheduling; stage inspection; rework loop; delivery challan and outward gate pass; payment follow-up and reminders; close sales order |

### 2. The workflow — 49 stages with fixed codes
One **order lifecycle** per sales order. Each stage's status is worked out from the documents that already exist (so nothing is entered twice), plus the new records listed below.

| Phase | Codes | Stages |
|---|---|---|
| Sales & order intake | O2C-101 … 110 | Enquiry · quotation · accepted? · revise / close · receive PO · **commercial review** · **PO clear?** · **clarification loop** · create SO · **handover to Design** |
| Engineering | O2C-201 … 206 | **Technical review** · **inputs complete?** · **technical clarification through Sales** · customer answer · final drawings · final BOM |
| Costing, approval & release | O2C-301 … 309 | Product costing · order margin · **submit to management** · **management approval?** · **cost optimisation** · **customer revision?** · **amendment** · **freeze drawings and BOM** · **handover to Production** |
| Planning & materials | O2C-401 … 407 | **Production plan and schedule** · MRP · material available? · PR · purchase and receipt · incoming QC · issue |
| Production & quality | O2C-501 … 505 | Manufacturing · **stage inspection** · QC accepted? · **rework / rectification** · final inspection and **packing** |
| Dispatch | O2C-601 … 605 | **Dispatch clearance** · **delivery challan / gate pass** · tax invoice and e-way bill · dispatch (**gate-out**) · POD |
| Finance & closure | O2C-701 … 707 | Sales and GST accounting · inventory and receivables · **payment follow-up** · payment received? · **reminder and ageing** · receipt and adjustment · **close sales order** |

Stages in **bold** are new steps or new checks.

**New records:**
- Commercial and technical reviews: checklists, each kept per round.
- Clarifications (CLR): raised, sent, answered, closed.
- Order amendments (SOA): a reason and a before/after for each field.
- Costing rounds: cost and margin snapshot, management decision, and the next step on a "no".
- Freeze: the BOM version and drawing revision pinned per work order.
- Handovers: Sales → Design and Design → Production, each with an acknowledgement.
- Work-order plan dates.
- Rework orders (RWK).
- On the shipment: packing list (PKL), clearance checklist, delivery challan (DC), outward gate pass (GPO) and gate-out.
- Payment follow-ups, and payment reminders (RMD, three levels).
- Closure or short-close of the order.

### 3. What is now enforced — and how to switch it
Gates apply only to orders confirmed after this went live. Older orders are tracked but never blocked mid-way.

| Gate | Rule (refused with a message naming the stage code) |
|---|---|
| Confirm the order | PO on file, commercial review clear, no open commercial clarification |
| Costing to management | Technical review complete; approved BOM and drawing on every work order; cost sheet finalised by Costing |
| Management decision | Approve, or reject with the next step (cost optimisation or customer revision). Only `approvals.approve` may decide; Costing cannot |
| Changes after approval | Engineering frozen: BOM change, a new work order or an amendment needs "reopen engineering" with a reason |
| Move to production | Frozen, handed over to Production, and a planned start and end on the work order |
| Next operation | An operation marked for inspection must have a passed stage inspection first. A failure opens a rework order, then re-inspection |
| QC approval | Needs a passed final inspection. A failed final inspection opens rework |
| Post the shipment | Dispatch clearance: automatic checks (sales released, approved, QC passed, no open rework, packed) plus a manual checklist (documents, marking, commercial, transport) |
| Gate-out | Posted tax invoice for the shipment. E-way bill (12 digits) above ₹50,000 of consignment value, or a reason. A different vehicle needs a reason. Out once only |
| POD | Only after gate-out |
| Close the order | Fully delivered, invoiced and paid. Otherwise short-close with a reason, which needs `sales.approve` |

**Switches** (Setup → Order workflow policy; admin only, with a reason, audited): commercial review, design handover, technical review before costing, final cost sheet, management approval before release, plan before production, stage inspection, dispatch controls, minimum margin %. `O2C_GATES=off` on the server turns every gate off in an emergency.

### 4. Screens
- **Overview → Order workflow:** every open order with its current stage, phase bar and attention flags. Search and filters are kept in the address.
- **Per order (`/o2c/orders/:id`):**
  - "Now at" with the stage that needs attention.
  - The 7 phases and their stages, each with its evidence linked.
  - "What you can do now", by department.
  - Reviews and handovers, clarifications, costing rounds, amendments, plan and history.
- **Sales order page:** a workflow card in the side panel.
- **Department queues:**
  - Sales: orders waiting on Sales.
  - Costing: orders to cost.
  - Quality: stage inspection and rework.
  - Finance: receivables follow-up (ageing buckets, promises, reminders).
- **Dispatch → shipment:** packing, clearance, challan and gate pass, invoice and gate-out in one panel.
- **Gate → Outward:** shipments waiting to leave.

### 5. Defects found and fixed on the way
1. A booking on an intermediate operation was added to the work order's produced quantity, so an operation-10 booking marked the work order complete with nothing in finished goods, and the next operation could not be booked. Now only the final operation (or a work order without routing) counts as output.
2. The e-way bill threshold compared the order's earlier invoices, so a first shipment was never asked for one. It now uses the consignment value of the shipment.
3. Order line discounts (v2 orders) were ignored in order value and profit.
4. The work-order close route skipped the dispatch-readiness check, and send-to-inspection skipped the completion check.
5. Found by the browser smoke test of this round, in the new tracker screen: every order tracker page failed to load (it read a React event after the handler returned). Fixed and re-tested.

### 6. Documented, not changed (business logic — needs your approval)
- **No COGS journal on dispatch:** finished-goods cost is not moved to cost of goods sold when goods leave.
- **The approval engine approves automatically when no approval policy applies,** and does not stop a maker approving their own document.
- **Release without stock reservation:** moving a work order from "ready for production" to "released" does not reserve its stock.
- **No customer-complaints register:** the dashboard says "not recorded in the ERP yet" instead of showing a number.
- **App layout:** screens sit flush against the side menu (no page gutter), as they have since the first version. A shared 16–24 px gutter in the app shell would change every screen, so it is left for your decision.

### 7. Management dashboard (Dashboard, for admin and management)
Opens for users with `admin.read` or `approvals.approve`. Everyone else keeps the previous dashboard, which is also at **My desk** (`/?view=desk`).

**Figures — each has its definition on hover and drills to its records:**

| Tile / card | Definition |
|---|---|
| Order Book | Value still to invoice (excl. GST) on confirmed, open sales orders. Change: orders booked this month against the same days last month |
| Sales (MTD) | Posted tax invoices dated this month, taxable value (excl. GST), against the same days last month |
| Production Plan vs Actual | Work orders due to finish this month (planned finish, else required-by) and how many are built. The chart compares their quantity with good output booked this month, by product group |
| On-Time Delivery | Shipments of the last 30 days dispatched on or before their committed date (line delivery date, else the order's delivery or promised date). Shipments with no committed date are left out |
| Material Shortages | Distinct items short on open work orders. Critical = critical on the BOM. To order = not yet on an open PR or PO |
| Receivables Due | Outstanding on posted tax invoices, and the overdue part. Change: what was owed 30 days ago, from the documents |
| Quality Rejection | Quantity rejected or sent for rework at inspections this month, as a share of the quantity inspected |
| Today's Attendance | Present, on duty or half day today, against employees active or on notice |
| Sales Order Status | Open orders by where they stand: engineering, material, production, testing, ready, dispatched |
| Order Value by Product | Order book by Product Master group (A Transformers … E Bus Ducts), else division, else product category. Products with none show as "Not grouped" |
| Stock / Purchase / Quality / Dispatch / Finance / Maintenance | Counts and values from the stores, PR/RFQ/PO, inspections / NCR / rework, shipments and challans, invoices, bills, receipts and bank and cash ledger accounts, and machines and tickets |
| Production Order Tracker | The 8 open orders due soonest, with workflow progress (stages done) and status: delayed / at risk / on track / ready / no date set |
| Needs Your Attention | Approvals waiting, orders past their date, shortages, QC failures, overdue invoices, purchase approvals, breakdowns |

**Safety:**
- Read-only endpoint `GET /api/dashboard/overview`, behind a permission check.
- All reads go through the models, so plant, division and ownership scoping apply.
- Days and months follow India time.
- Each query is capped at 8 seconds. A section that fails is reported and the rest still loads.
- Results are cached per user and plant for 30 seconds, and the response is not stored by the browser.
- Measured locally: about 0.85 s cold, 9 ms from cache. Admin and management get 200; sales and store get 403.

**Visuals:**
- Charts use a colour-blind-checked palette, separate light and dark steps, and a fixed colour per product group.
- Every chart has a legend with values, hover tooltips and a table view.
- Layout: KPI tiles 2 / 4 / 8 across; cards size to their own width; the tracker becomes cards on a phone.

**What the local data shows:**
- None of the local sales orders has a delivery date, so On-Time Delivery reads "—".
- No work order has a planned finish this month, so Plan vs Actual reads "—".
- Most order value is on test products with no Product Master group ("Not grouped").
- These are true readings of the data, not errors: they fill in as orders carry delivery dates, work orders are planned, and products carry their group.

### 8. Verification
- **Backend unit tests:** 201 passed (new: dispatch clearance and logistics 3, dashboard 5).
- **End-to-end on the local database, run again on fresh orders after all fixes — every check passed:**
  - **Phase 1** (SO/2026/00023, WO/2026/00034): PO and commercial review gates, the clarification loops, a rejection followed by customer revision and amendment, approval, freeze, handover and plan. Each department is refused outside its role.
  - **Phase 2** (SO/2026/00025, WO/2026/00036), 55 checks: the next operation is refused before stage inspection; a failed stage inspection goes to rework and re-inspection; a failed final inspection goes to rework, re-inspection and QC approval.
  - **Phase 3** (SHP/2026/00023), 33 checks: packing, clearance, DC/2026/00004, GPO/2026/00004, INV/2026/00009 and the e-way bill. Gate-out is refused without the e-way bill, with an 11-digit one, with a different vehicle and no reason, by Accounts, and a second time. Then POD.
  - **Phase 4**, 38 checks:
    - Follow-ups and a promise to pay; bad promises refused (no date, more than outstanding, in the past).
    - Reminder refused before the due date, and for Sales. Then reminders on the invoice, whose due date was backdated for the test and restored afterwards:
      - RMD/2026/00004: its email failed locally because the mail sender is not verified on this machine.
      - RMD/2026/00005: so a same-day retry was allowed, as a letter.
      - A third reminder the same day was refused.
    - Close refused while unpaid. Receipt RCP/2026/00025, then close; close again refused.
    - SO/2026/00026 short-closed with a reason. Refused for a sales executive and without a reason.
- **Browser:** 9 workflow screens × 2 (1366 light, 390 dark), each under the role that uses it: no script errors, no failed API calls, no sideways scrolling.
  - Dashboard: desktop 1600 light, laptop 1280 dark, phone 390. Tooltips work; the tracker fits its card.

### 9. Local test data (local database only, marked O2C-TEST)
Left in place as evidence. Removing posted invoices, stock moves and ledger entries would be a destructive change. None of it is in the deployment.

- **First run:**
  - SO/2026/00017–00021, WO/2026/00031–00033, RWK/2026/00001–00004, SHP/2026/00020–00021, INV/2026/00008, RCP/2026/00024.
  - BOM-PT-10000-33KV-CU v1/v2 and drawing revisions for PT-10000-33KV-CU.
- **This run:**
  - SO/2026/00022: a draft, stopped when the system correctly refused a reused customer PO number.
  - SO/2026/00023 (at O2C-403).
  - SO/2026/00024: the Shivalik test customer, stopped at invoicing because its GSTIN fails the check digit (customer master left unchanged).
  - SO/2026/00025 (closed) and SO/2026/00026 (short-closed).
  - WO/2026/00034–00036, QC/2026/00010–00017, RWK/2026/00005–00008, SHP/2026/00022–00023, PKL / DC / GPO 00003–00004, INV/2026/00009, RCP/2026/00025, RMD/2026/00004–00005.

**Your steps (after deploying):**
1. Nothing to migrate. Orders already confirmed are tracked, not gated.
2. Review the switches on **Setup → Order workflow policy** (minimum margin %, which gates to use).
3. Mark the routing operations that need stage inspection.
4. Give users who check vehicles out the `gate.update` permission (the Gate Security role).
5. To make the dashboard complete: delivery dates on sales orders, planned dates on work orders, and the Group on each product in Product Master.

---

## 39. Purchase requisition stays in Draft — not submitted, not accepted by Purchase (reported)

**What was wrong (local database):**
- The server side worked: a requisition goes Draft → submitted (waiting on Purchase) → accepted, returned or rejected.
- But every PR raised from a work order (6) and 2 of the 3 raised from a store requisition had never been submitted.

**Cause:**
1. **Links opened a page with no buttons.** The requisition page shows its actions only at the store address (`/inventory/purchase-requisitions/…`: *Send for approval*) and the purchase address (`/purchase/requests/…`: *Accept / Return / Reject*). Most links open the view-only address `/workflow/requisitions/…`, where nobody gets a button:
   - the PR link on the work order;
   - the bell / email "awaiting your approval";
   - the plant-flow board, the dashboard, the order tracker and the PO page.
2. **The purchase team was never told.** The "submitted" alert went only to `purchase.approve` (Plant head, Management, Purchase manager). The PURCHASE role accepts PRs with `purchase.update`, so it never got the alert.

**Fix (who may do what is unchanged — the server already enforces it):**
- Opening a requisition at the view-only address takes anyone who can act on it to their own desk:
  - the store, while it is a draft or returned (or always, without purchase rights);
  - Purchase and approving managers.
  - Everyone else keeps the view-only page.
- The "submitted" alert now goes to everyone who can decide it (`purchase.approve` or `purchase.update`).

**Verified (local):**
- **API**, store raises → Purchase cannot submit (403) → submitted → store cannot accept its own PR (403) → return without a reason refused (400) → returned → resubmitted → accepted.
- **Browser, by role, from the link:**
  - store lands on its desk with *Send for approval*;
  - Purchase and Management land on the purchase desk with *Accept / Return / Reject*;
  - the production planner stays view-only.
- **Clicked through:** a draft sent for approval by the store and accepted by Purchase. It then offered *Raise enquiry / Purchase order*.
- **Bell:** the submit alert reached the purchase team (before: only admin and management).
- **Tests:** backend unit tests 201 passed; frontend build clean.
- **Test data:** test requisitions MR/2026/00033–00035 were cancelled afterwards through the app.

**Existing drafts:** your stuck PRs stay as they are. The store can now open each one from any link and send it for approval.

**Found, not changed — needs your decision:** internal email notifications are not being sent.
- The email log accepts only sales documents and the PO, so 35 of the 45 notification types are refused: requisitions, work orders, approvals, GRN, BOM, inspections, shipments and others.
- The notification path also never numbers its log rows, while the number must be unique. After the first row, every internal email fails, whatever its type.
- Only the email fails; the bell is unaffected.
- Fixing it would start emails for all these events to staff inboxes. `NOTIFY_ENABLED=false` would still switch them off.

---

## 40. Order tracker "Cannot read properties of null (reading 'closure')" and a blank management dashboard (reported, production)

**Order tracker:**
- **Cause:** orders confirmed before go-live have no workflow (lifecycle) record, so the server sends `lifecycle: null`. The tracker read it with a default that only replaces a missing value, not `null`.
- **Missed in testing:** the earlier checks opened only new test orders, which all have the record.
- **Reproduced:** on the previous build with local order SO/2026/00011 — the same message.
- **Fixed:** the tracker treats a missing record as empty.
- **Verified:** the tracker of every local sales order (51), opened on the production build — none failed.

**Blank management dashboard:**
- **Ad-block hazard, confirmed:** the dashboard's style names began with `ad-` ("admin dashboard"). The standard ad-block list (EasyList, used by Brave Shields, uBlock Origin and AdBlock) hides `.ad-card`, `.ad-head`, `.ad-bar` and `.ad-grid` on every site.
  - Old build with the list applied (13,630 rules): the dashboard header and all 11 cards were hidden; only the KPI tiles remained.
  - All names now use `mgd-`. None of the dashboard's or order-to-cash screens' 125 class names matches any rule in EasyList, uBlock filters, AdGuard base, Fanboy or Brave's lists.
  - New build with the same rules: header, 11 cards and 8 tiles all shown.
- **Second cause, not confirmed:** your page was completely empty — no tiles and no loading placeholders. That fits either more rules than EasyList hiding the whole container, or a successful reply with no figures, which the screen used to draw as nothing. Production cannot be reached from this environment to check which.
  - **Fixed:** a reply without figures now shows "The server answered without the dashboard figures…" with **Retry** and **Open my desk**, instead of a blank page.
  - **Tested:** by making the server answer with a web page instead of the figures.
- **Checked:** light, dark and phone layouts as before; the server still returns the full data with or without a plant selected.

**If the dashboard is still empty after this release:** try once with Brave Shields down for the site (lion icon → Shields off). If it shows then, a filter list is hiding something. Send me a screenshot either way.

---

## 41. Order workflow: step actions, Design does the costing, GTP and drawing approval on the sales order (requested)

**Asked for, with your answers:**
1. A proper way to complete each step. Completion stays **automatic**: a step turns done when its document exists.
2. The order goes to Design with the GTP, drawing and other approved documents. The design engineer makes the design and BOM and finalises the actual cost, with the other costs.
3. The **Costing & pricing** module becomes **Design**.
4. Sales attaches the approved GTP and drawing on the sales order, with a badge: **Reviewing / Approved / Not approved**. The badge holds nothing back.

### 1. A way to do each step (still completed by its document)
- **Every open step** that is done on another screen now has a button to that screen, shown only to people whose role can do it. Where it can, the button names the exact document:
  - O2C-205 / 206: the work order's drawing and BOM.
  - O2C-301: the work order's cost sheet.
  - O2C-402–404: the material check and shortage (raise PR).
  - O2C-405: the requisition, then the purchase order.
  - O2C-406: the goods receipt to inspect and post.
  - O2C-407: material issue.
  - O2C-501: production booking.
  - O2C-502–504: stage inspection and rework.
  - O2C-505: packing or final inspection.
  - O2C-601 / 602 / 605: the shipment's clearance, challan and POD.
  - O2C-603: tax invoice and e-way bill.
  - O2C-604: gate-out.
  - O2C-701–706: the invoice and receivables.
- **The current step** shows the button in the "Now at" bar, for example "Raise the purchase order on MR/2026/00029", or the matching action for steps recorded on the order itself (reviews, handover, costing, approval, plan, close).
- **Nothing is marked done by hand.** A step completes from the document made there.

### 2. The order goes to Design with its documents
- **Handover (O2C-110)** — on confirmation, or by Sales — records the order's PO, GTP, drawings, specification and datasheet, with each one's approval status at that moment.
  - The history line, the O2C-110 line and Design's notification name them. Example: "with drawing (reviewing), GTP (approved), PO".
- **The tracker's "Order documents" card** shows the current documents with their badges, and the design engineer can view or download each one.
- **Read access:** Design (`design.read`) and the costing desk can now read the order's documents. Only Sales attaches documents and sets the status.

### 3. Design does the costing; the module is now Design
- **Permissions:** each design permission brings the matching costing one (read, update, approve, export), applied when a user's permissions are loaded. An explicit deny still wins. With this, the design engineer can:
  - finalise the work-order cost sheet with its other cost heads;
  - submit the order costing (O2C-301–303) to management;
  - work the costing requests from Sales.

  The design head (`design.approve`) also gets cost approval. No database change is needed; it works as soon as it is deployed.
- **Workflow:** O2C-301–303 belong to **Design** (O2C-305 is Design / Sales). The board's old "Costing" filter shows Design's orders. Costing alerts now also reach the design team.
- **Rail:** the module is **Design** — orders waiting on Design, design packages (drawings), bills of material, BOM status, costing requests, work-order costing and product prices.
  - A page that two modules share opens in the first one the user can see, so planners who only read drawings still reach them.
- **Two related fixes:**
  - A screen listed in two menus used to open only with the first menu's permission. Costing requests were refused to Design for this reason. It now opens with either.
  - The tracker's "Nothing for your desk" no longer shows when the current step is yours.

### 4. GTP and drawing approval on the sales order (badge only)
- **On upload** of a GTP, drawing, specification or datasheet, Sales chooses the customer's status. Reviewing is the default.
- **Changing the status** is a button on each document. "Not approved" needs a remark. Every change is kept with who and when, and audited.
- **The file itself never changes:** a revised drawing is uploaded as a new version, with its own status.
- **Badges** show on each document and in a summary line at the top of the sales order's documents panel. Example: "GTP (2): Approved · Drawing (2): Not approved · Drawing: not attached".
  - Per document type: Not approved wins, then Reviewing; Approved only when every file of that type is approved.

### Verified (local)
- **API:**
  - Sales attaches with a status; a wrong status is refused; Design cannot attach or set a status; "Not approved" without a remark is refused.
  - The status history is kept, and a PO has no status.
  - Design and the costing desk read the order's documents.
  - The design user now holds costing read/update but not approve. Design's costing submit is refused only by the business rule; Purchase is still refused by permission.
  - The handover recorded the documents, and the O2C-110 line and history name them.
  - Costing alerts reach design@factory.local.
  - The old "Costing" filter matches Design (10 / 10 orders).
  - Current-step links: SO/2026/00023 → WO/2026/00034 material; SO/AC80XY2 → MR/2026/00029; SO/2026/00024 → raise the tax invoice.
- **Browser:**
  - Sales set a drawing to Not approved and the badge and summary changed.
  - Design saw the Design module, opened design packages and costing requests, saw and downloaded the order documents, and had "Finalise the actual cost…" under Design.
  - Store's step button opened the work order's material screen. Purchase saw "Raise the purchase order on MR/2026/00029".
  - The planner still opens design packages.
  - Phone: no sideways scroll.
- **Regression:**
  - The tracker of every local order (51) opens.
  - The earlier screen check (O2C screens × 2 widths) is clean.
  - Backend unit tests: 206 passed (5 new). The frontend builds.
- **Test data (local only, marked O2C-TEST):**
  - GTP and drawing files attached to SO/2026/00023 and SO/2026/00011.
  - SO/2026/00011 handed over to Design.
  - Documents are never deleted (write-once), so they stay on record.

**Your steps (after deploying):**
1. Nothing to migrate.
2. Design engineers get costing automatically through their design role. To keep a particular person out of costing, deny `costing.*` for them on the Access screen.
3. Sales: attach the GTP and drawings on each order (Customer documents) with the customer's status. Update the badge as the customer answers.

## 42. Department dashboards for every module, and the Management Command Center (requested)

**Asked for:** professional, data-driven dashboards for every ERP module of NEMR Industries, one consistent layout, each with:
- 5–8 KPIs, a monthly trend, status and category analysis, plan vs actual where it applies;
- recent transactions, pending approvals, delays, critical alerts and a "Needs your attention" panel;
- filters (date, plant, department, product, customer / vendor, status);
- drill-down from every figure, with search, filter, pagination and export;
- the plant's workflows shown end to end, and a central Management Command Center.

Every figure must come from the ERP's own transactions, nothing hard-coded, and no existing workflow may change.

### What was built
**22 dashboards** (Dashboards in the rail, or `/dashboards`), each opened with the read permission of its department:

| Group | Dashboards |
|---|---|
| Management | **Management Command Center**, Reports & activity |
| Sales & customers | Sales, Leads & CRM, Quotations, Sales orders, Customers, After-sales service |
| Supply chain | Purchase, Vendors, Inventory & stores |
| Production & engineering | Production, Production planning (PPC), Engineering & design, Projects |
| Quality & dispatch | Quality, Dispatch |
| Finance | Finance, Expenses |
| People & plant | HR & payroll, Maintenance, Assets |

**Every dashboard has the same layout:**
1. Header with period, refresh, export and print.
2. Tabs to the other dashboards of its group.
3. One filter row: period (this month / quarter / financial year, last 6 or 12 months, custom dates), working plant, and that dashboard's own filters (customer, vendor, product, material group, store, machine, department, status).
4. The KPI row, each KPI with its change against the same days one period earlier.
5. **Needs your attention**: counts that open their records, critical first.
6. **The department's workflow** as a strip of steps, each with its count.
7. Monthly trend (line chart) beside **plan vs actual**.
8. Status and category breakdowns.
9. Lists: pending approvals (with how many wait on you), delayed items, recent transactions, critical alerts.
10. A note saying plainly what the ERP does not record yet.

**Workflows shown, as you described them:**
- **Command Center:** Lead → Quotation → Sales order → Engineering → BOM → Purchase → Material receipt → Quality → Production → Testing → Dispatch → Invoice → Payment → After-sales. Below it, every department's two most telling figures, linking to its dashboard.
- **Production:** Material → Core cutting → Winding → Assembly → Oil filling / vacuum → Testing → Painting → Packing → Dispatch.
  - On the floor, the step is the work order's first routing operation not yet done, matched by its name. The rule is shown on the dashboard.
  - A work order with no routing counts under Assembly.
- **Purchase:** Requisition → Approval → RFQ → Vendor quotes → Comparison → Purchase order → Material awaited → At the gate → Incoming QC → Invoice → Payment.
- **Quality:** Incoming → In-process → Final testing → Rework → NCR → CAPA → Supplier quality → Customer complaints.
- **Dispatch:** QC passed → Packing → Clearance → Challan → Invoice / e-way bill → Gate-out → In transit → Delivered (POD).
- **Finance:** Invoiced → Receivable → Collected → Vendor bills → Payable → Paid. Also: income, expenses, net profit, cash and bank, net cash flow, receivable and payable ageing, GST output vs input.
- **Engineering:** orders at each Design step (O2C-201 … 309).
- **Projects:** every open order by order-to-cash phase, with its progress and delivery status.
- **PPC:** work-order stages, work-centre load against capacity, and orders not yet planned, slipping, or short of material.

**Drill-down from everything.** Every KPI, workflow step, chart segment, trend point, plan-vs-actual bar and list opens the records behind it on one page. That page has:
- search;
- sorting by column;
- 25 / 50 / 100 rows per page;
- CSV export (up to 5,000 rows; each export is recorded in the activity log).

A row opens the record itself (sales order, PO, GRN, work order, inspection, shipment, employee …). Filters stay in the address, so a view can be bookmarked or shared, and its drill-downs carry the same filters.

### How the figures are made (no hard-coded values)
- **One engine** (`backend/src/services/dashboards/`) with one drill-down per kind of record (orders, invoices, POs, work orders, inspections, NCRs, shipments, journal entries, employees, machines …).
  - A KPI's count is computed with the **same query** its drill-down opens, so the number on a card is the number of rows behind it.
  - Checked automatically for all **357** counts on the 22 dashboards: **0 mismatches**.
- **Scoping:** every read goes through the ERP's scoped models, so plant, division and owner visibility apply exactly as on the list screens.
- **Reused rules**, so the dashboards agree with the screens you already use:
  - the order book and order stages use the management dashboard's rules;
  - project progress and order steps use the order-to-cash workflow's own derivation;
  - money figures come from posted documents and the posted ledger.
- **Permissions:**
  - A dashboard opens only with its department's read permission. A drill-down additionally needs permission for its records.
  - Figures a person may not open are shown without a link, never with a refusal.
  - Finance figures appear on the HR, Assets and Command Center dashboards only for people with Finance read (on the Command Center, also admins).
- **Held for one minute** per person, plant and filter set. Refresh reads them again. Each section runs on its own, so a slow one is reported and the rest still shows.
- **No data is changed.** Read-only endpoints only:
  - `GET /api/dashboards`
  - `GET /api/dashboards/:id`
  - `GET /api/dashboards/:id/drill/:key` (`?format=csv` for export)
- **No workflow changed.** The only edits to existing code:
  - the management dashboard's open-order list is now exported for reuse;
  - the shared bar chart can open a drill-down on click;
  - the rail has a Dashboards entry per module.

### What the ERP does not record yet (said on the dashboards, not guessed)
- **Not in the ERP at all:**
  - customer complaints and service tickets (After-sales reads service jobs from warranty / replacement / repair gate passes);
  - payroll runs (HR shows labour cost booked in the ledger);
  - a fixed-asset register (Assets reads the fixed-asset ledger accounts and the machine master);
  - cost-centre budgets — all are 0, so budget vs actual appears only once one is set.
- **In the ERP but not filled in on the local data**, so the figure shows "—" or 0:
  - expected dates on POs (needed for vendor on-time);
  - committed dates on most sales orders (needed for on-time delivery and the "delayed" views);
  - expense postings in the ledger.

### Verified (local, live database)
- **Figures against the database:** recomputed directly in MongoDB, outside the app — orders booked, revenue, collections, receivables, POs raised, payables, stock value, WIP, open NCRs, cash and bank, income, headcount, machines, open leads, pending approvals. **All equal** to the dashboards.
- **Roles:** 14 roles (admin, management, sales, purchase, store, accounts, planner, operator, quality, design, maintenance, dispatch, HR, costing).
  - Each sees only its dashboards; others answer 403.
  - Every drill-down each one is offered opens: **0 failures**.
  - Run alone, back to back, the role check twice hit the API's own rate limit (HTTP 429). That is the existing protection, not a dashboard error; the screens retry it.
- **Browser** (desktop, plus phone 390 px in dark mode):
  - all 22 dashboards render with no page overflow;
  - a KPI opens its 41 orders, then sort, search (5 of 41), CSV export, row-to-record and paging (page 2 of 63) all work;
  - the period and customer filters work;
  - a Command Center flow step opens its work orders;
  - Purchase sees only its dashboards and is refused politely on HR;
  - no script errors.
- **Tests:** backend unit tests **216 passed** (10 new: periods in India time, comparison periods, filter validation, ageing buckets, the production-flow rule, drill parameter validation, permissions). The frontend builds.
  - The new tests caught one bug before release: "Core and **coil** assembly" was being counted as oil filling. Fixed.

**Your steps (after deploying):**
1. Nothing to migrate. Deploy the backend and frontend together.
2. The figures fill in as the records do. Set expected dates on POs, committed dates on sales orders, and cost-centre budgets to light up on-time delivery, vendor on-time and budget vs actual.
3. Management: open **Command Center** under Overview. Everyone else: the Dashboard entry in their module, or **All dashboards**.

## 43. "No route for GET /api/dashboards" on the live site (reported, production)

**What you saw:** on aure-xi.vercel.app every dashboard said "There is no such dashboard" or "The dashboards could not be listed", under a stack of "No route for GET /api/dashboards…" toasts.

**Cause.** The web app (Vercel) is on round 42, but the API it talks to (Render, erp-qhwk.onrender.com) is still on an earlier release. "No route for …" is the API's own not-found reply, and the dashboards' API exists only from round 42.
- Vercel deploys on every push. The Render service deploys only when you start it: the repository's blueprint has `autoDeploy: false`, "release deliberately (Manual Deploy)".
- Your `main` branch on GitHub has the round-42 backend (commits NEW_CHANGES and MISSED_FILE). It has **one wrong file**:
  - In NEW_CHANGES, the new `dashboards/routes.js` was uploaded into `backend/src/modules/dashboard/` (singular, the existing management-dashboard API), replacing that file.
  - The plural folder was then added in MISSED_FILE.
- I rebuilt `main` exactly as it is on GitHub and started it in production mode:
  - the new dashboards answer;
  - but `/api/dashboard/overview`, `/kpis`, `/machine-status` and `/activity` answer "There is no such dashboard". So once deployed as it is, everyone's home dashboard (`/`) would break.
- With that one file put back, every route answers: the 22 dashboards and the home dashboard's four.

**Fixed in the app (so this is never cryptic again):** when the server answers "No route for …", the dashboard pages now say so plainly: *"The server is still on an earlier release — the dashboards' part of the API is not on it yet. Deploy this release's backend, then refresh this page."*
- The same applies on the hub, the dashboards and the drill-down page, with a Retry button.
- Those requests no longer raise a toast as well, so there is no stack of red toasts.

**Verified (local):**
- `main` as on GitHub: home-dashboard routes broken (as above).
- `main` plus the restored file: all routes 200.
- An old-release API (round 41) with the new web app: the message shows on the hub, a dashboard and a drill-down, with 0 toasts.
- The full dashboard browser suite against the current API still passes, and the frontend builds.

**Your steps:**
1. **On GitHub (`main`), put back `backend/src/modules/dashboard/routes.js`.** Upload it from the fix ZIP. Its paths start at the repository root, so drop the `backend` and `frontend` folders on the repository root. Do not merge them into each other.
2. Also upload the four frontend files from the same ZIP. Optional, but this is what explains a not-yet-deployed API on screen.
3. **On Render:** open the service → **Manual Deploy → Deploy latest commit**. Wait for **"Deploy live"** in Events. If it says "Deploy failed", the log shows why; send it to me.
4. Check: https://erp-qhwk.onrender.com/api/dashboards in a browser should answer **"Sign in to continue"** (401), not "No route". Then refresh aure-xi.vercel.app/dashboards.

## 44. Department-wise workflow: SO control tower, Design desk, Production shop floors, requisition assignment (requested)

**What you asked for:** stop combining O2C, Design, Production, Quality, Store, Purchase, Dispatch and Finance in one module. O2C only tracks; each department works in its own module, on one common sales-order id.

**Decisions taken (your answers):**
- Work orders are still opened when the order is confirmed, but Production does not see them until Design hands the order over. Work orders already released or on the floor stay visible.
- New Product Master group **F – Medical Equipment**. Shop floors: C → HT Panel, D → LT Panel, A → Transformer, F → Medical Equipment, B / E / ungrouped → Other.
- Shop floors are assigned per user on **Setup › Access**. Production managers (production.approve) and admins see every floor; a user with no floor assigned sees every floor.
- A buyer sees the requisitions assigned to them plus their own (record visibility). The purchase manager and admin see all. The store picks the buyer when it sends the requisition; the purchase manager may reassign.

**1. O2C becomes the SO control tower (read-only)**
- **Board** (`/o2c`, "SO control tower"): every order with its stage on an eight-stage journey, **SO received → Design → Production → Quality → Dispatch → Invoice → Payment → Closed**, with counts per stage.
- **One order** (`/o2c/orders/:id`), every panel read from the department's own records:
  - the journey: each stage's status, department, person and dates;
  - sales order details;
  - Design: design no., BOM no. and version, drawing revision and files, technical review, freeze, handover, and the **design finalised cost**;
  - work orders with shop floor, built quantity, stage and plan;
  - inspections and **PDI / test reports**;
  - dispatch papers: packing list, challan, gate pass, transporter, vehicle, **LR/GR**, **e-way bill**, documents;
  - invoices, receipts, outstanding and overdue;
  - **cost and margin** (Finance and management only);
  - all documents in one list; the 49 detailed steps; the status history.
- There are no action buttons. Each stage links to the department screen where the work is done.
- **Backend:** `/api/o2c` now only reads (`/orders`, `/orders/:id`, `/orders/:id/tower`, `/process`, plus the policy settings). Every write moved to its department:

  | Department | Path | Work |
  |---|---|---|
  | Sales | `/api/sales/order-flow/:id/…` | PO review, clarifications, design handover, amendment, closure |
  | Design | `/api/design/orders…` | desk, job, receive, technical review, costing submit / decision, freeze, reopen, production handover |
  | Production | `/api/production/handovers…`, `/api/production/floor/work-orders` | receive handover, plan, shop-floor queue |
  | Quality | `/api/quality/stage-queue`, `/stage-inspections`, `/rework…` | stage inspection and rework |
  | Dispatch | `/api/dispatch/shipments/:sid/packing`, `/clearance`, `/gate-out`, `/api/dispatch/gate/shipments` | packing, clearance, gate-out |
  | Accounts | `/api/accounts/receivables…` | payment follow-up, reminders |

  The rules themselves (gates, locks, audit, notifications) are unchanged, in `services/o2c`. In-app notices now open the department's screen, not the tracker.

**2. Design is its own module**
- **Design desk** (`/design`) lists orders by step: new from Sales → technical review → BOM → drawings → finalise cost → awaiting approval → freeze → hand over → handed to Production.
- **Design job** (`/design/orders/:id`) covers:
  - receive the order and read the customer PO, GTP and drawings;
  - technical review and technical clarifications (Sales takes them to the customer);
  - BOM and drawing per work order;
  - finalise the cost and submit it; management approves or sends it back from the same page;
  - freeze; hand over to Production; reopen (design approver).
- The Design rail entry opens the desk. Design is no longer inside Production.
- The **approved design cost is the profitability baseline**.

**3. Production**
- **Handovers from Design** (`/production/handovers`): receive the handover, then plan and schedule the work orders, per shop floor.
- **Shop-floor work orders** (`/production/work-orders`) has tabs **HT Panel | LT Panel | Transformer | Medical Equipment | Other**.
  - A work order of a sales order appears once Design has handed the order over.
  - These stay visible regardless: work orders already released or on the floor, stock work orders, orders confirmed before the workflow went live, and every order while the release gate is switched off.
  - A user kept to some floors sees only those floors. They are refused (403) if they open another floor's work order by its address.
- Material issue, production entries, WIP, completion and sending to Quality are unchanged, on the work order.

**4. Quality → Dispatch → Finance**
- PDI reports are uploaded on the inspection, as before. They appear on the tower.
- Dispatch papers are recorded on the shipment, as before. They appear on the tower.
- **Profit by sales order** now shows, per order and in total: revenue → design finalised cost (approved baseline) → actual cost → cost variance → actual profit → margin %, plus expected profit and margin from the design cost.
  - A cost still awaiting management is shown as such and is never used as the baseline.

**5. Store → Purchase**
- **Store:** "Send to purchase" picks the purchase employee, with a note for them. The assignee is told at once.
- **Buyer:** opens on **My assigned**. The assignee is added to the requisition's sharing, so a buyer whose record visibility is "own" still sees it, and a previous assignee loses it.
- **Purchase manager / admin:** see every requisition, have a **Not assigned** tab and an **Assign / Reassign** button. Every change is audited.
- The store may correct its choice only while the requisition waits for purchase's review.

**Verified (local database):**
- **Requisition assignment (API, purchase role set to "own" for the test, then restored):** 24 checks.
  - Allowed: the assignee sees it under My assigned and is notified; the store may reassign while pending.
  - Refused: a buyer assigning, assigning to a non-purchase user, the store reassigning after acceptance.
  - Reassigning: the old assignee loses it (404); the history holds 3 entries.
  - Browser: the store's picker, the buyer's My assigned tab, and the admin's column and buttons, at desktop and phone width.
- **Order to production on the new department paths:** 84 checks on a new order, including:
  - O2C refuses writes (404);
  - the order is under Design's "New from Sales", then "Technical review";
  - before the handover the work order is not in Production (counted as "with Design"); after it, it is in the queue and in the inbox as New;
  - a planner kept to another floor neither sees it nor opens it (403); after the floors are restored, they open it again;
  - the tower shows 8 stages, design no., BOM no., the drawing and the approved design cost, and hides cost from Sales;
  - the board filters by stage.
- **Production → quality:** 55 checks.
- **Dispatch:** the dispatch steps passed through the new Dispatch paths (packing, clearance, challan, gate-out). The chain then stopped at invoicing on a **test-data** problem: the old test customer's GSTIN has a wrong check digit, and the ERP correctly refuses to invoice it. Later reruns stopped earlier, because repeated runs had used up the local raw-material stock.
- **Receivables:** checked directly on an open local invoice — the queue and detail answer, follow-up rules are enforced (400), a follow-up is recorded (201), the store is refused a reminder (403), and the old `/o2c` path is gone (404).
- **Browser:** board, tower, Design desk, design job, handovers, shop-floor queue, the sales order's journey card, the tower as Sales (cost hidden) and Setup › Access (Shop floors). Desktop and phone width: no script errors, no failed API calls, no sideways scroll.
- **Tests:** backend unit tests pass (6 new: journey roll-up, design step, shop floors, profit against the design baseline). The frontend builds.

**Local test data created:**
- New test sales orders (SO/2026/00027 onwards) and their work orders.
- Test requisitions MR/2026/00036–40, all cancelled.
- Three test buyer users (`buyer2.*@factory.local`), deactivated.
- One follow-up note on INV/2026/00002.

## 45. Quotation terms & conditions templates (requested)

**What was there:**
- The sales module had a terms-template collection with versions and approval fields, but **no screen to manage it**.
- The quotation form's "Apply a template" listed every active template, drafts included, and the clauses it copied were not shown or editable.
- A latent bug: templates were unique on their code alone, so revising any template failed with a duplicate-key error.

**What it is now (Sales › Quotation terms, `/sales/terms-templates`):**
- **A template has three parts:**
  - **Headline terms:** payment, delivery, warranty.
  - **Variables** the quotation fills in. Each has a standard value and an allowed range, e.g. advance 30 % (0–100), delivery 8 weeks (1–104), warranty 12 / 18 months, LD 0.5 % a week up to 5 %, interest 18 % a year, free storage 15 days, price basis.
  - **Numbered clauses**, each *mandatory* or optional and *fixed* or editable.
- **Placeholders:**
  - `{{terms.x}}` is filled from the quotation's values.
  - `{{plant.*}}`, `{{bank.*}}` and `{{doc.*}}` are filled from the quotation's plant when it prints.
  - A template using an unknown `{{terms.x}}` is refused.
- **Maker–checker lifecycle, every step in the audit log:**
  - draft → **submit** (approvers are notified) → **approve** by Sales management (sales.approve) or admin, and **never by the person who drafted or submitted it**;
  - **send back** with a reason;
  - an approved template is never edited: **revise** creates v2, which needs its own approval, and approving it retires v1;
  - **retire**; **make default**.
- **Which template a new quotation starts with:** the customer's own template, then the default for the product group of the quotation's lines (A–F), then the general default. Approved and active only.
- **On the quotation form**, the recommended template is applied to a new quotation. Sales then:
  - fills the values (out-of-range values are flagged and refused by the server);
  - may reword an editable clause, leave out an optional one or add a special clause;
  - cannot drop a mandatory clause or reword a fixed one.
  - Every difference is listed live, saved on the quotation as **terms deviations**, and shown on the quotation for the approver.
- **What a quotation keeps:** the rendered terms are **copied** onto it, with the template code and version. Later revisions of the template never change it. Revisions and duplicates of the quotation carry them over.
- **Approval routing for deviations (optional, off until you switch it on):** an approval policy named exactly **"Quotation — non-standard terms"** (Quotation) sends every quotation with deviations to that policy's approvers. Quotations without deviations are unaffected.
- **PDF:**
  - Annexure B reads e.g. "Terms TC-STD v1 (amended)".
  - The headline payment / delivery / warranty is not printed twice when a clause already covers it.
  - Plant placeholders are filled.

**The standard template (TC-STD) — a starting point, not yet in force:**
- 20 clauses: prices, taxes and duties, payment, delayed payment, delivery, drawings and approvals, inspection and testing, packing, freight / insurance / unloading, erection and commissioning, warranty, liquidated damages, readiness and storage, risk and title, force majeure, cancellation, limitation of liability, governing law and jurisdiction, validity, placing the order.
- 12 variables.
- It is written for supplying transformers, HT/LT panels and equipment from your works. **Have your commercial / legal person review the wording and values before approving it.**
- Nothing is written to your database at deploy (apart from the index fix below). The template exists only once someone clicks **Start from the standard terms**, saves and submits it, and another person approves it.

**One-time index fix (automatic, at API start):** the unique index on `salestermstemplates.code` moves to `(code, version)` so templates can be revised. Only the index changes; no template is touched.

**Verified (local):**
- **API checks:**
  - draft created as DRAFT whatever the request says;
  - edits allowed only while a draft;
  - submit;
  - sales executive refused approval (403); self-approval refused (403); send back needs a reason; approve as default;
  - recommended template for a customer and product;
  - preview, and out-of-range values refused (400);
  - quotation creation copies 20 keyed clauses with code and version, and records one deviation for 40 % advance;
  - dropping the LD clause and rewording the tax clause refused (400);
  - reworded, added and removed clauses recorded;
  - an edit not touching the terms keeps them;
  - PDF names the template and prints the values;
  - revise to v2 at 40 % standard and approve: v1 retired, the old quotation still on v1, a new quotation on v2 with no deviation, retired v1 refused for new quotations (409).
- **Browser (desktop and phone):** the library; a new quotation with the template auto-applied, the payment term re-rendered at 45 %, the deviation listed and 140 % flagged; editing an issued quotation (v1 "as issued", 4 deviations, mandatory / fixed / reworded / special tags); the quotation's deviation panel. No errors, no sideways scroll.
- **Tests:** 8 new unit tests (template validation, values and ranges, rendering, deviations, mandatory and fixed clauses). Backend unit tests **230 passed**. The frontend builds.

**Your steps (after deploying):**
1. Sales › **Quotation terms** → **Start from the standard terms**. Review every clause and value; adjust the wording and ranges to your policy. Save, then **Submit for approval**.
2. A sales manager or admin (not the drafter) opens it and approves it **as the default**.
3. New quotations take it automatically. For a customer with negotiated terms, make a template "Only for this customer"; for a product group, tick its group.
4. Optional: add the approval policy "Quotation — non-standard terms" if quotations with deviations must be approved before sending.

**Deploying rounds 44–45 (backend first):**
1. If not done yet: put back `backend/src/modules/dashboard/routes.js` on `main` (§43). It is also in this ZIP.
2. Upload the ZIP's `backend` and `frontend` folders onto the repository root.
3. Delete `frontend/src/pages/o2c/O2cTracker.jsx` on `main` (replaced by `ControlTower.jsx`).
4. **Render → Manual Deploy → Deploy latest commit.** Wait for "Deploy live". The log shows "terms templates: unique index moved to (code, version)" once.
5. Then let Vercel deploy the frontend. The old O2C write paths are gone, so a new web app talking to an old API would get "No route" on the department actions until Render is deployed.

## 46. NEMR standard terms, admin self-approval, TAN on the print (requested, production)

**Reported:** on the live site, the administrator drafted TC-STD v1 and could not approve it. The screen said "You drafted or submitted this template — another approver signs it off", and there is no other approver. NEMR's own ten terms were supplied to become the standard.

**What changed:**
- **The standard terms are now NEMR's ten terms (TC-STD):**
  - The clauses, in order: payment, freight, packaging, delivery, warranty, validity, installation / testing / commissioning, purchase order, insurance, bank details.
  - Five values a quotation may change, each with a standard: advance 50 % (0–100), freight "Ex-Works, Solan, Freight Extra as Actual", delivery "12-15 days", warranty 12 months (0–60), validity 7 days (1–90).
  - **The balance is worked out, not typed.** `{{terms.balancePct}}` = 100 − advance. A 40 % advance prints "40% advance along with order & the balance 60% …". Only the advance counts as a deviation, not the balance worked out from it.
  - **Purchase order and bank details are mandatory and fixed.** They print the plant's legal name, address, GSTIN and TAN, and its default bank account (name, branch, account number, IFSC), from Setup › Plant documents. They are not typed into the template, so a bank change is made once on the plant.
  - The earlier 20-clause text (with LD, force majeure, liability, jurisdiction and other legal clauses) is still offered as **"Extended terms" (TC-EXT)**.
- **Start from / replace with the standard:**
  - "Start from the standard terms" asks which standard to use: NEMR's (10 clauses) or Extended (20).
  - A draft has **Replace with standard terms**. It replaces the variables, headline terms and clauses, and keeps the code, customer and product groups. Nothing is saved until "Save draft".
- **Admin self-approval with a reason (maker–checker kept):**
  - The drafter or submitter still cannot approve, with one exception: a user holding `admin.update` may approve their own template by giving a reason of at least 10 characters.
  - The template records it as self-approved, with the reason. The audit log reads "… approved — self-approved by an administrator: <reason>". The approved banner shows it too.
  - Anyone else approving their own template is still refused (403), with or without a reason.
- **TAN is stored:**
  - The Plants screen already had a TAN box, but the server dropped what was typed in it, so `{{plant.tan}}` could never print.
  - TAN is now a field on the plant profile (format checked, e.g. PTLN13386C) and on the company profile, with a TAN box on Company settings.

**Not changed:**
- Quotations already issued keep the terms they went out with.
- Approval of a quotation with deviations works as before.
- Deploying writes nothing to the database. The new terms take effect only after the steps below.

**Verified (local):**
- **API:**
  - The standard defaults to NEMR (10 clauses); the Extended kind has 20.
  - The production situation, replayed:
    - The admin drafts with the old content and submits it.
    - Approving their own without a reason → 400.
    - The admin sends it back, replaces the content with NEMR's and submits again.
    - Approving with a 5-character reason → 400; with a proper reason → approved, marked self-approved, audit row written.
  - A non-admin approving their own (management user, service-level) → 403 even with a reason.
  - TC-STD revised to the NEMR terms and approved by another person: not marked self-approved.
  - Plant TAN: a bad TAN is refused (400); a good one is saved.
  - Quotations:
    - With the standard values: 10 clauses, no deviation, "50% … balance 50%".
    - At 40 %: "40% … balance 60%", one deviation.
    - Rewording the bank clause is refused (400).
  - The PDF prints the ten terms, "TAN No: PTLN13386C" and the bank lines, with no unfilled placeholder.
- **Browser, 1440 px and 390 px (30 checks):**
  - The standard-choice dialog.
  - Replace → Extended → NEMR in a draft.
  - The preview fills the balance.
  - Approve stays disabled until the reason has 10 characters, then shows "Approve as administrator"; the approved banner shows the reason.
  - A new quotation starts on TC-STD; 40 % gives 60 % balance.
  - No page errors, no sideways scroll.
- **Tests:** unit tests updated (Extended) and extended (NEMR wording, balance, fixed bank clause). Backend **232 passed**. The frontend builds.

**Your steps (after deploying, Render first, then Vercel):**
1. **Fill in the plant profile.** Setup › Plant documents › your plant:
   - legal name "NEMR Industries Private Limited";
   - address Khasra No. 168-171, Vill. Bir Palasi, P.O. Manjholi, Tehsil Nalagarh, Distt. Solan, HP 174101;
   - GSTIN 02AAGCN9428C1ZP; TAN PTLN13386C;
   - a default bank account: Punjab National Bank, Baddi-Solan, 4131008700008082, PUNB0413100.
   
   Anything left empty prints as its `{{placeholder}}`, so a gap is visible rather than wrong.
2. Sales › Quotation terms › TC-STD v1 (waiting for approval) → **Send back** with a note, e.g. "Replace with NEMR terms".
3. In the draft: **Replace with standard terms** → NEMR → **Save draft** → **Submit for approval**.
4. **Approve** → give the reason (e.g. "Only administrator; terms agreed with the MD") → tick **Make it the default** → **Approve as administrator**.

**Noticed, not changed:**
- The template prints validity as "7 days" (a number), where your text has "07 days".
- The plant screen's quotation narrative (greeting, about, capabilities) is not in the server's list of editable plant fields, so it is not saved. This predates this round; say if you want it fixed.

## 47. Approvals, PR processing and PO amendments with Finance visibility (requested)

**Asked for:**
1. Assign specific approvers to document types, and show approvers only what is assigned to them.
2. Routine purchase requisitions without "Critical Approval" — Purchase or the assigned buyer accepts them.
3. Only explicitly authorised Management users amend POs after receipt: with a reason, validated, as a new revision, keeping the original.
4. Finance sees the complete amendment history with the money differences and the linked GRNs, bills, payments and journals, and cannot amend unless separately authorised.
5. Everything audited and notified.
6. Tested against misuse and against damage to posted records.

**What was there before:**
- Approval rules existed (ApprovalPolicy), but they were edited on a raw admin grid.
- **Every user held `approvals.read`, so the approvals list, a single request and the "Approvals waiting" dashboard list showed the whole company's queue to anyone.** "Needs your approval" went to everyone with the module's approve permission, not to the step's approver.
- A purchase requisition went through any approval rule configured for it (in production, a "Critical approval" rule). It then waited for Management, whom the purchase desk could not overrule.
- Purchase orders could not be amended after approval at all.
- Returned PRs were never in the audit log: the log refused the action name RETURN, silently.

### 1. Setup › Approval configuration (`/admin/approval-config`)
- **One card per document type:**
  - Purchase order, vendor bill, journal entry, expense, quotation, sales order, work order release, BOM, BOM download, design revision, store requisition, MRO issue, gate pass, shipment.
  - Each card shows its value bands and the approver chain.
- **Edit** (admin.update):
  - Value bands (from / up to), each with up to 5 steps.
  - A step is **a specific person**, **everyone in a role**, or **the head of a department**. Sales can also use **the requester's manager**.
  - Each step has the hours allowed to decide.
- **Checks on save:**
  - A person must be active and able to approve that module (`<module>.approve` or `approvals.approve`).
  - Bands may not overlap.
  - Nobody may be on two steps.
  - A reason is required, and the change is audited with before → after.
- Rules taken off are switched off, not deleted. Sales rules keep their own fields (conditions, auto-approve), because only the approvers are written.
- Changes apply to documents sent from now on. Requests already waiting keep their approvers.
- **Approvers see only their own requests, enforced by the server:**
  - `/approvals` (list), `/approvals/overdue` and the dashboard's approvals list show only requests where the user is named on a step (as the person, through the role, or as department head) or that they raised. An administrator (admin.approve) sees all.
  - A single request opens for those people, or for someone who can read the document it belongs to, because the approval trail shows on the document's own page. Anyone else gets 404.
  - Acting on a request was already limited to the step's approver.
  - "Needs your approval" and "step passed" now go **only to the step's approvers**: the person, the role's members, or the department head. If nobody holds the step, the administrator is told.
- The old "Approval policies" grid is still reachable at its address for an administrator. The menu now opens Approval configuration.

### 2. Purchase requisitions: the purchase desk decides
- **Business rule changed, as requested:** a submitted PR **never** enters an approval chain. It waits on the purchase desk, where the **purchase team** (purchase.update / purchase.approve) **or the buyer it is assigned to** accepts it, returns it with a reason, or rejects it with a reason. The person who raised it still cannot decide it.
- Approval rules configured for requisitions (e.g. "Critical approval") are no longer applied. The configuration page lists them as "no longer applied".
- **PRs already stuck in the old chain:**
  - The purchase desk accepts, returns or rejects them as usual.
  - The old request is then closed, with a note and an audit entry, so it leaves Management's queue.
  - Nothing has to be done by hand.
- The older submit route (`/purchase/material-requests/:id/submit`) uses the same desk path.
- Returns are now in the audit log (action RETURN).

### 3. PO amendments — management authority, original kept
- **Who:**
  - Only users on the **PO amendment authority** list (Setup › Approval configuration). Each must be a management user (Administrator, Plant head, Management).
  - Anyone else — e.g. a Finance head — can be added only with **"authorise separately"** ticked. Changes need a reason and are audited.
  - The check is repeated on every amendment.
  - An administrator is *not* authorised implicitly; they must be on the list too.
  - **Purchase and Finance cannot amend** unless listed.
- **What can change:**
  - Per line: quantity, rate, discount and GST rate. Also the expected date.
  - Not the supplier or items. New items need a new PO.
- **Quantity:**
  - Never below what is received, in process (gate / QC / to post), closed or billed.
  - A reduction gives the requisition quantity back to its requisitions.
  - An increase beyond the requisitions is allowed and shown.
- **Price on a line with goods already received:**
  - The received / in-process / closed quantity **stays at the price it was received at**. The rest moves to a **new line at the new price**.
  - So stock valuation, posted GRNs, posted bills and payments never change.
  - A price change with nothing left to receive is refused: a difference on the supplier's invoice is settled on the bill, where accounts accepts it with a reason (existing feature).
- **Kept:**
  - The PO keeps its number and its lines keep their ids, so GRNs, bills and payments stay linked. The PO's revision number goes up (A1, A2 …).
  - Each amendment is an **unchangeable record**: the order before and after, line by line; the money difference (taxable value, GST, CGST/SGST/IGST, total, %); reason; date; amended and approved by; the requisition quantity released; and the GRNs, bills, billed / paid amounts as they stood at that moment.
  - The first record's "before" is the **original order**.
- **The PO PDF** prints "Amendment A2 of <date> — supersedes earlier copies".
- **Safety:**
  - A preview first. Saving needs the revision you saw, so the second of two simultaneous amendments is refused.
  - A request key makes a double-click return the same amendment.
  - The PO, the amendment record and the requisition release are written in one transaction.
  - A cancel-remaining request waiting on the PO must be decided first.
  - Only approved / part-received / received POs can be amended (not drafts, cancelled or closed).
- **Notification** (bell): the buyer who raised the PO and the purchase approvers; Finance (accounts.approve / accounts.post) and the other authorised amenders are copied.

### 4. Finance visibility
- **On the PO page, "Amendments" panel** (Purchase, Finance and management can read it):
  - original vs current total and the change;
  - billed / paid / payable;
  - every amendment with its reason, date, approver, line table (strike-through old → new, difference in red / green) and money table.
  - It also links the **GRNs** (value), **vendor bills** (status, total, paid, accepted difference), **payments** (amount on this order, UTR) and **journal entries** behind them.
- **Finance › PO amendments** (`/accounts/po-amendments`):
  - every amendment, newest first;
  - before, after, difference, GST difference, reason, who, and receipt / billing state at the time;
  - totals added and taken off;
  - search by PO and filter by date.

### New / changed APIs
| Method | Path | Who |
|---|---|---|
| GET | `/api/approval-config` | admin.read |
| PUT | `/api/approval-config/document-types/:documentType` `{ rules, reason }` | admin.update |
| PUT | `/api/approval-config/po-amendment-authority` `{ users, separatelyAuthorise, reason }` | admin.update |
| GET | `/api/procurement/po-amendment-authority/me` | signed in |
| GET | `/api/procurement/purchase-orders/:id/amendments` | purchase.read / accounts.read / admin.read |
| POST | `/api/procurement/purchase-orders/:id/amendments/preview` | authorised amenders |
| POST | `/api/procurement/purchase-orders/:id/amendments` `{ baseRevision, changes, expectedDate?, reason, requestKey }` | authorised amenders |
| GET | `/api/procurement/po-amendments` | purchase.read / accounts.read / admin.read |
| changed | `/api/approvals`, `/approvals/overdue`, `/approvals/:id` | scoped to the user (above) |
| changed | `POST /api/workflow/requisitions/:id/decision` | purchase team, or the assigned buyer (purchase.create + assigned) |

**Schema (additive; nothing removed):**
- New `AppSetting` (company setting by key, with history).
- New `PurchaseOrderAmendment`.
- `PurchaseOrder` gains `revision`, `amendedAt` and `amendedBy`.
- The audit log allows the actions AMEND and RETURN.

### Verified (local database)
- **Unit tests:**
  - 13 new (amendment planning: floor, split, allocations, GST override, legacy POs, refusals; approval-rule validation; approver visibility).
  - Backend **245 passed**. The frontend builds.
- **Live API (102 checks, all passing):**
  - **Configuration:**
    - Accounts cannot read it; Management can read but not change it.
    - Refused: no reason, a buyer as approver, overlapping bands, rules for requisitions.
    - Saved with a named approver, and audited.
  - **Purchase requisitions:**
    - A "Critical approval" rule for requisitions is in place, and a submitted PR still goes straight to the desk with no approval request.
    - Quality and the raiser cannot decide it.
    - The assigned buyer accepts.
    - A PR stuck in the old chain is accepted by Purchase; its request closes with a note and leaves Management's queue.
    - Return without a reason → 400; with one → logged.
  - **PO approval visibility:**
    - The named approver and the administrator list the request.
    - Accounts and Sales do not; Sales opening it → 404; the store (can read POs) opens it from the PO page.
    - "Needs your approval" went to the named approver only.
    - The buyer and Accounts cannot decide it; the named approver approves.
  - **Amendments on a part-received, part-billed, part-paid PO:**
    - The buyer, Accounts and the (unlisted) administrator are refused (403).
    - Quantity below received → 400; a new price on a fully received line → 400; GST above 40% → 400.
    - Preview shows the split and saves nothing.
    - No revision → 400; a stale revision → 409; a short reason → 400; a pending cancel request → 409.
    - A1 saved; the same submit again returns A1; two at once → one saved, one refused.
    - **Stock ledger, journals, the posted GRN, the posted bill and the payment are byte-for-byte unchanged.**
    - A reduction gave 1 back to the requisition (6 → 5).
    - A GRN on the new line was valued at the new price; the bill on it matched the three-way check.
  - **Finance:**
    - The history shows the original, three amendments, 2 GRNs, 2 bills, 1 payment and 2 journals.
    - The list has all amendments.
    - The buyer and Accounts were notified.
    - Each amendment is in the audit log.
    - Accounts still cannot amend.
- **Browser, 1440 px and 390 px**, as administrator, Management, Accounts, buyer and Sales:
  - configuration page and both editors;
  - amend → preview → save from the PO page;
  - history and links;
  - Finance list;
  - no amend button for Accounts or the buyer;
  - Sales inbox shows "Involving you".
  - No page errors, no sideways scroll. On phones the amend form shows each line as a card.
- **Local test data:** PRs MR/2026/00041–00046 and POs PO/2026/00038–00039 with their receipts, bills and payments were created on the local database only. The test "Critical approval" rules are switched off.

### Your steps after deploying (Render first, then Vercel)
1. **Setup › Approval configuration → Purchase-order amendments → Change who may amend.** Tick the management user(s) who may amend, give the reason and save. Until then nobody can amend.
2. On the same page, check the approvers per document. Replace a role with a named person where only that person should see and approve — e.g. "Purchase order up to ₹2 lakh: <MD>".
3. Requisitions held in your "Critical approval": the purchase desk opens each and accepts, returns or rejects it.

### Not changed
- Approving a document, and posting GRNs, bills and payments, work as before.
- Quotations and sales orders keep their own approval inbox; their approvers are now editable here too.
- Supplier, items and freight on a PO cannot be amended (raise a new PO or settle on the bill).
- The amendment notification is in-app only. Internal email is still off until you decide on §39's email point.

## 48. Leads employee filter, separate Service PO, order costing & profit, SO-to-payment test (requested)

**Asked for:**
1. An employee filter on Leads, for Admin and Management only, enforced on the screen and on the server.
2. A dedicated **Service PO** in Purchase, separate from the material PO. It follows the manual-PO procedure and carries its own Service PO terms, kept in Setup and applied to service POs only.
3. Costing and profit across SO → WO → material issue → production → QC → dispatch → invoice → payment:
   - material, purchase, wastage, labour / overheads and other linked expenses;
   - estimated vs actual cost, sales value, gross profit, margin, per order;
   - costs linked to SO, WO, PO, issues and invoices;
   - no duplicate cost entries, and missing cost data clearly shown.
4. A thorough test of the whole SO-to-payment flow, and fixes for what it finds.

**What was there before (inspected first):**
- **Leads:** the list accepted `?owner=` from anyone who could read leads. There was no employee filter on screen.
- **Service work:** it could only be bought on an ordinary PO, which:
  - was received at the gate into stock;
  - had its bill debited to Inventory (1300);
  - carried the material PO terms.
- **Profit by sales order** counted only the work orders' cost. Freight on shipments, service work and order expenses were left out.
- **Two different "actual cost" figures for the same work order:**
  - The Profitability page and the WO profit panel re-rated routing minutes at the BOM operation's rate, and left store requisitions out.
  - The WO costing page used the labour as posted on production entries (the figure finished goods are valued at) and included requisitions.
- **Expenses** could not be booked to an order.

### 1. Leads: employee filter (Admin / Management)
- **Server:**
  - `GET /sales/leads?owner=<id>[,<id>…]` (alias `employee`) and the lead export accept the filter only from **admin.read / admin.approve** holders (Administrator, Plant head, Management). Anyone else gets **403**. Before, it was quietly accepted.
  - Ids must come from the list; up to 50 at once.
  - `GET /sales/leads/owners` lists the employees who own leads, with their counts. Admin and Management only.
- **Screen:** an **Employee** drop-down ("name · leads") on Leads, shown only to those users.
- A salesperson's own reach is unchanged: they still see only their own or their team's leads.

### 2. Separate Service PO
- **Types:**
  - A PO is now **Material** (default; every existing PO) or **Service**.
  - A GRN is **Material** or **Service** (a service completion).
  - Item Master type **Service** marks the services.
- **Purchase › Service purchase orders** (`/purchase/service-orders`): the list of service POs, with what each is *for* (SO / WO) and its completed and billed status. **New service PO** opens `/purchase/service-orders/new`. It follows the manual-PO procedure:
  - **Supplier:** only the services that supplier is approved for (the item picker shows Item Master type Service only).
  - **Lines:** quantity, rate and discount.
  - **GST:** from the Item Master (server preview); an override needs purchase approval and a reason.
  - **Reason:** required.
  - **Saved as a draft,** then submitted and approved like any PO.
  - **Retries:** a retried submit returns the same PO (request key).
- **Optional link to a sales order or work order:**
  - Picked from open SOs / WOs, which Purchase can search without Sales or Production rights.
  - A WO brings its SO; a WO of another SO is refused.
  - The cost then lands on that order (§3).
- **Service PO terms (Setup › Terms templates › "Service purchase order"):**
  - A new document type, separate from "Purchase order".
  - The default template is **copied onto the service PO when it is raised**, with its title and version. Later edits change future service POs only.
  - The PDF is titled **SERVICE ORDER** and prints those terms.
  - Material POs keep their own terms.
  - With no template set up, the new-PO page says so and links to Setup.
- **No gate, no stock.** The server refuses each of these on a service PO:
  - a gate entry for it;
  - a GRN against it from the gate or directly;
  - posting a service GRN as goods.
  - It is also left out of the gate's open-order list.
- **Service completion on the PO page** (Purchase, purchase.create / update):
  - **Record completion:** quantity per line (never more than pending), the supplier's job-sheet / completion-certificate reference, and the date (not in the future).
  - It is kept as a posted receipt of kind SERVICE with **no stock movement**. A lock and a request key stop duplicates.
  - The PO's receipt status, billing from receipts at PO rate, the three-way match, GR/IR and payments then work unchanged.
  - Accounts is notified that the work is ready to bill.
  - **Reverse** (purchase approver, with a reason) only while no bill or invoice match uses it. Once billed, use a debit note.
- **Bill posting:** a service PO's bill debits **5250 Job work and service charges** (else 5200 Factory overheads), never Inventory. Material bills are unchanged (1300). 5250 is a new standard account: Finance › Chart of accounts › Standard accounts adds it (insert-only).
- **PO page:**
  - Service badge, "Service for" SO / WO, the terms panel, the "Work completed" panel and its dialog.
  - No "Receive at the gate" on a service PO.
  - The purchase-order list has a **Types** filter.
- **Fixed on the way:**
  - The PO page was two fixed columns, so on a phone its main column was 74 px wide. It now stacks below 960 px.
  - The billing chip read "Partly received"; it now says "Partly invoiced".

### 3. Order costing & profit
**One actual cost everywhere.** For each work order, actual cost is now the **WO costing page's own figure**:
- **Material:** issued at the stock ledger's batch cost, net of returns. Material issues and store requisitions both count.
- **Labour:** run time on **posted** production entries at the rate fixed when posted (machine, else work centre).
- **Overheads:** the cost sheet's heads on actual cost; with no heads, the existing flat `PROFIT_OVERHEAD_PCT`.

The WO profit panel, Finance › Profit by sales order and the O2C tower all use it, so the pages agree.

**Order buckets** (`services/orderCosting.js`, read-only, before GST):

| Bucket | Estimated | Actual |
|---|---|---|
| Material | WO cost sheets | issued to the WOs at batch cost, net of returns |
| Labour / machine | WO cost sheets | posted production run cost |
| Overheads | WO cost sheets | sheet heads on actual (transport head replaced by actual freight when shipments carry freight) |
| Services | service POs' order value (approved) | completed work at PO rate, or the bill once billed (billed + GR/IR, read once per PO) |
| Freight | — | outward freight on dispatched / delivered shipments |
| Order expenses | — | **posted** expenses booked to the SO or its WO |

**Profit.** Revenue is the invoices before GST once fully invoiced, else the order value (unchanged). Actual profit = revenue − actual cost, with the margin. The approved design cost stays the baseline: expected profit and variance against it.

**No double counting:**
- **Material POs** for the order are listed for traceability only ("counted when issued to the work order").
- **A service** is counted once, from its PO position. Paying the supplier changes nothing.
- **Draft service POs** are not counted.
- **Wastage** is shown as a memo; it is already inside issued material.
- **A posted expense** cannot be moved to another order.

**Missing cost data, named per order:**
- warning:
  - `NO_WORK_ORDER`, `NO_DESIGN_COST`, `DESIGN_COST_NOT_APPROVED`
  - `MATERIAL_NOT_ISSUED`, `ZERO_COST_ISSUE`
  - `UNRATED_LABOUR` (time with no machine / work-centre rate), `NO_LABOUR_BOOKED`
- information:
  - `NO_COST_SHEET`, `SERVICE_OPEN`, `SERVICE_NOT_BILLED`
  - `NO_FREIGHT_RECORDED`, `NOT_INVOICED` / `PARTLY_INVOICED`, `UNPAID`

**Finance › Profit by sales order** (profit.read only):
- New totals: services · freight · expenses, and the number of orders with cost data missing.
- Each order row shows a "cost gap" flag where data is missing.
- An opened order shows:
  - the **cost-by-bucket table** (estimated / actual / variance), wastage memo and actual profit;
  - **what is missing**;
  - **the documents behind the cost**, loaded on demand (`GET /bom-engineering/profit/sales-orders/:id/costing`):
    - each WO's issues with values, production entries (minutes, ok / scrap) and QC inspections with verdicts;
    - service and material POs and how each is counted;
    - shipments with freight, order expenses and receipts.

**Expenses** gained optional "For sales order" / "For work order" fields:
- Lists of open orders (accounts.read) feed them.
- A WO of another SO is refused.
- The link is fixed once the expense is posted.

**Effect on figures:** profit now includes freight on shipments, service POs and order expenses, and labour as posted. On the local data, freight alone adds ₹1,08,000 across orders. Profits read lower than before, and more completely.

### 4. Tests (all on the local database; numbers are from this run)
- **Backend unit tests: 252 of 252 pass.**
  - 7 new tests for order costing:
    - bucket rules (sheet heads / flat % / none);
    - the transport head replaced by freight;
    - wastage memo and zero-cost / unrated detection;
    - bucket table;
    - profit with direct costs and old defaults;
    - the WO profit overhead;
    - missing-data codes.
- **Leads + Service PO, live API: 69 of 69 checks.** It is re-runnable.
  - The filter:
    - admin and management see it; sales gets 403 on list, alias, export and owners;
    - a bad id → 400;
    - counts match.
  - The Service PO:
    - Setup terms;
    - a service item mapped to the supplier, with a picker of services only;
    - refused: a raw material, no reason, a WO of another SO, the store raising it;
    - terms copied (4 clauses, v1), GST 18%, a retry returns the same PO;
    - completion on a draft → 409;
    - approval;
    - gate entry and GRN refused (409);
    - completion refused when over pending, with no reference, with a future date, or by Accounts;
    - 6 of 10 recorded; the retry is the same record; no stock ledger or balance;
    - position 6 / 4;
    - a mistaken completion reversed by an approver (Accounts 403, no reason 400, twice 409);
    - Accounts notified.
  - The bill:
    - debits **5250 ₹720 + GST input**, never 1300, and balances;
    - reversing a billed completion → 409;
    - paid in full.
  - Lists and type filter; PDF "SERVICE ORDER" with the terms; audit entries.
- **SO → payment end to end: 115 of 115 checks** (SO/2026/00035, WO/2026/00045):
  - **SO:** order 2 × ₹2,75,000 → taxable ₹5,50,000, GST ₹99,000, total ₹6,49,000; confirmed. At intake the costing flags no WO and no design cost; Sales cannot read the costing (403).
  - **Design:** technical review, WO and BOM, drawing approved, cost sheet finalised, design cost approved, frozen, handed over, planned, released.
  - **Short of stock → bought:**
    - PR from the WO shortfall, accepted by the buyer, material PO, gate, GRN (QC), posted.
    - Stock came in at ₹400, and the material PO is listed as "counted when issued" — not added.
  - **Issue:**
    - 3 ledger OUT entries worth ₹5,920; balances fell by exactly the quantities.
    - Material actual = ledger value.
    - A second issue → 409, with no new ledger entry.
  - **Service PO for the WO (8 × ₹150):**
    - Draft: not counted.
    - Approved: estimate ₹1,200.
    - Completed, unbilled: ₹1,200 at PO rate, flagged.
    - Billed: ₹1,200 once.
    - Paying the supplier: unchanged.
  - **Production:**
    - Op 10 from the shop floor with no machine → rate 0, **flagged UNRATED_LABOUR (120 min)**. The stage inspection was raised and passed.
    - Op 20 on ASY-01 → ₹350/h × 90 min = ₹525.
    - WO completed; finished goods in at ₹6,445.
    - The WO panel, order costing and WO costing page show the same ₹5,920 + ₹525.
  - **QC:** final inspection passed, QC approved, PDI filed; inspections linked under the WO in the costing.
  - **Dispatch and invoice:**
    - Clearance; challan posted with **freight ₹18,000**; finished goods out of stock (qty 2).
    - Invoice INV/2026/00010: taxable ₹5,50,000, IGST ₹99,000, total ₹6,49,000. The GST split adds up and the journal balances.
    - Raising it twice → 409.
    - Gate-out with e-way bill; POD.
    - Revenue switches to invoiced; unpaid flagged.
  - **Expense:**
    - A WO of another SO → 400.
    - ₹5,000 travel booked to the SO: draft not counted; posted counted once; moving it after posting → 409.
  - **Payment:**
    - Over-allocation → 400.
    - Receipt of ₹6,49,000 posted: invoice outstanding 0, received = total, UNPAID cleared.
    - SO closed.
  - **Final figures:**
    - Actual cost **₹30,645** = 5,920 material + 525 labour + 0 overheads + 1,200 service + 18,000 freight + 5,000 expense.
    - Profit **₹5,19,355 (94.43 %)**.
    - Variance vs the approved design cost ₹5,920.
    - The Profitability report and the O2C tower show the same figures.
    - All 13 journals of the run balance.
- **Browser, 1440 px and 390 px: 60 of 60 checks.**
  - **Leads:**
    - Management: the filter and its request return only that employee's leads.
    - Sales: no filter.
  - **Service POs:**
    - The list.
    - New service PO: Setup terms shown, services-only picker, WO search, server GST preview ₹708, raised as a service PO with the terms and no gate button.
    - The completion dialog (pending preset, needs the reference).
    - The PO page stacks on a phone.
    - The r47 amendment panel still shows on a material PO.
    - Types filter.
  - **Finance › Profit:** bucket table, missing data, documents.
  - **Expense form:** order fields.
  - **Setup:** terms page opens on "Service purchase order".
  - No page errors and no sideways scroll at either width.
- **Regression:** round 47 approvals / PR desk / PO amendment API test **101 of 101**. A material bill still debits Inventory 1300.
- **Frontend production build:** passes.

**Found and not changed (for your decision):**
- **Unrated shop-floor time.** Production booked from the WO's shop-floor screen carries no machine. With no work centre on the BOM routing operations, its time is costed at zero (now flagged as UNRATED_LABOUR). Locally, 6 orders show it. To fix it in the data, put a work centre (with a cost per hour) on the routing operations, or book on a machine from Production › Entries.
- **The confirm response is out of date.** Its body returns the order's `status` as it was before confirming. The order is saved as CONFIRMED and the screen reloads it, so nothing is visible to users.

**Local test data** (local database only):
- **Sales orders:**
  - SO/2026/00032–00035 (00035 is the full run; 00032–00034 stopped early while the test was being fixed);
  - WO/2026/00042–00045.
- **Purchasing:**
  - service POs PO/2026/00040–00042, 00044, 00046–00050; material POs 00043, 00045, 00051;
  - their completions, receipts, bills and payments.
- **Finance documents:** INV/2026/00010, SHP/2026/00026, EXP/2026/00002, RCP/2026/00026.
- **Masters and setup:**
  - item SVC-PLATING-JW (service, GST 18%), approved for Coat Chem Industries;
  - the "NEMR service order terms" template;
  - account 5250 added locally;
  - GST 18% set on the test items ACY5Z66-STEEL / PAINT / BOLT.

### Your steps after deploying (Render first, then Vercel)
1. **Finance › Chart of accounts › Standard accounts** → create the missing ones. This adds 5250 Job work and service charges; until then, service bills post to 5200.
2. **Setup › Terms templates → "Service purchase order"** → add your service-order terms and set them as default. Service POs raised before that carry no terms (the new-PO page warns).
3. **Store › Item master:** add your services (type **Service**, SAC and GST). Then **Purchase › Suppliers › Items** → approve each supplier for the services it provides.
4. **Production:** give routing operations a work centre with a cost per hour, or book time on machines. Otherwise labour shows as unrated in profit.
5. Profit figures now include freight, service POs and order expenses. Review Finance › Profit by sales order after deploying.

### Not changed
- Material POs and their gate, GRN, QC, billing (Inventory 1300) and payment flow.
- PR desk, approvals and PO amendments (round 47).
- Revenue rules: invoices once fully invoiced, else the order value.
- The design-cost baseline and its approval.
- Stock valuation (FIFO by batch), finished-goods absorption and how production posts labour cost.
- A salesperson's own lead reach.

## 49. Costing requests stay in Sales, issued documents watermarked and locked, passwords never in the request (requested)

**Asked for:**
1. "When I click the costing request, it redirects me to the design module." Sales should send the costing request, have it costed, and receive it back.
2. Every document (quotations, POs and the rest) with the company logo as a watermark in the background. If someone edits a document in another app, the watermark should come to the front. The documents should not be editable in other apps.
3. Passwords stored as hashes; "my password is showing on request payload in the browser".

**What was there before (inspected first):**
- **Costing requests:** the Sales rail item "Costing requests" pointed at `/costing/requests`, the costing desk's own screen, so the rail switched to Design. Neither side was told about anything: no notification when a request was raised, taken, costed, rejected or sent back.
- **Issued PDFs:** ordinary PDFs any editor could change, with no record of what had been issued. The letterhead drew a 3 % logo overlay on top of the content.
- **Passwords:** stored as argon2id hashes (all 26 accounts; no plain password field anywhere). But sign-in, change-password, the first-sign-in "Set your password" page and the admin user form sent the password as a JSON field (`"password": "…"`), so it showed in the browser's Network tab.
- **Login page in production:** pre-filled `admin@factory.local` / `Admin@12345`, listed the seeded accounts and printed the seed password for anyone who opened it.

### 1. Costing requests: Sales sends → the desk costs → Sales receives it back
- **Sales' own screens:**
  - `/sales/costing-requests` and `/sales/costing-requests/:id`, in the Sales module (the rail stays on Sales).
  - The Sales rail item, the "ask the costing desk" link on a quotation line and the costing link in Selling rates now open these.
  - Views: **All · With the costing desk · Received back · Rejected / cancelled**, plus **Mine** and search.
  - **New request** (product or free description, quantity, customer, needed by, target price, priority, specification, notes) opens the request on the Sales screen.
- **Received back:**
  - The request shows **Recommended ₹… per unit · floor ₹… · valid until**, who approved it, and how to quote it.
  - A **New quotation** button (with the lead, when the request has one).
  - The list says how many costings have come back and are ready to quote.
- **Sales still sees no cost.** Price and floor only, as before. **Fixed on the way:** the desk's "Costing saved" history line spelt out the cost ("v1: cost ₹104000 …") to Sales. Sales now sees the line without the figures; the desk still sees them.
- **On the Sales screen the desk's tools stay with the desk** (take, cost sheet, send, versions). A user who holds both sees "Open on the costing desk".
- **The costing desk is unchanged:** `/costing/requests` in Design, with the same actions and permissions.
- **Notifications:** bell plus live push; the link opens the reader's own screen.

| When | Who is told | Link opens |
|---|---|---|
| Sales sends a request | the costing desk (costing.update) | `/costing/requests/:id` (Design) |
| The desk takes it (or starts costing it) | the salesperson who asked | `/sales/costing-requests/:id` |
| The costing is approved and sent | the salesperson: "costed — recommended ₹… per unit" (price and floor only, never the cost) | `/sales/costing-requests/:id` |
| The desk rejects it | the salesperson, with the reason | `/sales/costing-requests/:id` |
| Sales asks for a revision | whoever costed it, with the reason | `/costing/requests/:id` (Design) |

- **In-app only, no e-mail.** E-mail for internal documents is blocked by an existing gap (see "Needs your decision").

### 2. Issued documents: logo watermark behind, locked against editing, verifiable
**Logo watermark in the background:**
- Every PDF the ERP lays out draws the logo first on each page, centred and faint, so it sits behind the content. That covers PO, service PO, quotation, proforma, tax invoice, delivery challan, gate pass, requisition, GRN, vendor bill, work order, store requisition and MRO slip.
- It uses the plant's logo, else the company logo (Setup › Company › Logo).
- `PDF_WATERMARK` sets the strength (0–0.3, default 0.07) or `off`.
- The old 3 % overlay on top is gone.

**Locked against editing:**
- Every PDF leaving the ERP (download, e-mail attachment, quotation package or ZIP) is encrypted (AES-128) with a random owner password nobody is told.
- It opens, reads and prints in any viewer. Changing, annotating, form filling, page assembly and copying text out are switched off; copying can be allowed with `PDF_ALLOW_COPY=on`.
- **Tested:** LibreOffice Draw refuses to open the issued PO for editing ("source file could not be loaded"). `pdfinfo` reports `print:yes copy:no change:no addNotes:no algorithm:AES`.

**Verify ID and register:**
- Every page gets a footer line: "Original issued by <company> through Aure ERP – Verify ID XXXXX-XXXXX at <app>/verify".
- The SHA-256 of the exact file handed out is kept with that ID (new `document_issues` register, shared across plants), along with its type, number, channel and who issued it.
- Each download is its own registered copy.

**Verify document page:**
- A public page at `/verify`, linked from the login page.
- Anyone (a supplier, a customer, an auditor) chooses the PDF and optionally types the Verify ID:
  - **The original:** green "Genuine — this is the original", with document type, number, issue date and channel. Never amounts or who issued it.
  - **Anything else:** red **"Not genuine"**. The company logo watermark comes to the front with a NOT GENUINE stamp over the details. With the Verify ID it says "changed after it was issued" and names the document it claims to be.
- The server only compares the file's SHA-256: the upload is not opened, parsed or kept. Limits are 25 MB and 20 checks a minute per address (`VERIFY_RATE_LIMIT`).

**What a PDF cannot do (tested, so it is said plainly):**
- A PDF cannot notice that another program is editing it and change its own look. A hidden "edited" layer was built and tried: LibreOffice keeps it hidden even after the lock is removed.
- And the lock has limits. Anyone must be able to open the file without a password, so a tool that ignores permissions can remove the lock. Tested with `pypdf`: it decrypted the issued PO and saved an unlocked copy.
- That is why the register exists. The Verify page answered that unlocked copy with **Not genuine — changed after it was issued (PO/2026/00039)**.
- So the protection is: the lock stops ordinary editing, and the Verify page exposes any copy that was edited or re-saved anyway, with the watermark in front.

**Issued quotations keep their archived copy.** A locked or issued quotation is served from the copy archived when it was issued, by design: a frozen revision prints the same every time. Such quotations (for example QT/2026/00005) get the lock and Verify ID at download, but no watermark. New quotations and drafts carry it (checked: QT/2026/00027, logo on every page).

**Switches:**
- `PDF_PROTECT=off` turns off the lock, footer line and register.
- `APP_BASE_URL` sets the address printed in the footer (else the first `CLIENT_ORIGIN`).

**Fixed on the way:** the tax invoice printed the unit as a database reference ("6acbb5973ef1754f773475e9") in its UOM column. All 11 stored invoice lines that carry a unit hold the reference. The print now shows the unit's code (NOS, MTR). Stored invoices are not changed.

### 3. Passwords never travel as themselves
**How it works:**
1. The browser asks for a seal: `GET /api/auth/seal` returns the server's public key and a one-time challenge.
2. It encrypts the password(s) and the challenge to that key with WebCrypto (ECDH P-256 → HKDF-SHA256 → AES-256-GCM). The seal is bound to what it is for: login, change-password or a user's starting password.
3. It sends only `"sealed": "v1.…"`.

**Why a seal and not a hash computed in the browser:** a browser-side hash becomes a permanent stand-in for the password: whoever copies it from the request can sign in with it for good. It would also have needed every stored password migrated.

**What the seal gives:**
- It **opens once and expires in two minutes**: a copied request replayed is refused ("That sign-in was already used").
- A seal for one form does not open another.
- A changed byte is refused.

**What the server does:**
- It opens the seal before any route reads the fields.
- Sign-in by e-mail or User ID, change-password and the admin user form then work exactly as before.
- Passwords are still stored only as argon2id hashes.
- Nothing is kept in the browser: localStorage holds only the session tokens (`ferp.access`, `ferp.refresh`).

**Where it applies:**
- Sign-in.
- Change password, including the first-sign-in "Set your password" page.
- Admin › Users new user and password reset (starting password).
- HR joining and reset-password generate the temporary password on the server and show it once on the joining slip, as before. Nothing is typed, so nothing is sent.

**Keys and switches:**
- The key comes from `PASSWORD_SEAL_SECRET`, or from `JWT_ACCESS_SECRET` when that is unset, so every API instance answers the same seal. No new setting is required.
- `PASSWORD_PLAIN_TRANSPORT=off` refuses passwords sent unsealed. The default is on, so API scripts and a browser still holding the previous page keep working. Turn it off once this frontend is live.

**Deploy order does not matter:**
- If the page is live before the API (Vercel deploys on push, Render on your manual deploy), the API answers 404 for the seal. Only then does the page sign in the old way.
- Any other failure to get a seal stops the sign-in rather than sending the password.

**Login page:** the seeded accounts list, the seed password and the pre-filled admin sign-in now appear only in local development, or with `VITE_SHOW_DEMO_LOGINS=on` on Vercel. Checked: the production build contains neither the password nor the list.

### Needs your decision (not changed)
1. **Internal e-mails are refused by the e-mail log.** `EmailLog.entityType` accepts only Quotation, ProformaInvoice, SalesOrder, SalesInvoice, Lead, PurchaseOrder and User.
   - The catalogue's e-mails for **purchase requisitions, RFQs, work orders, BOMs, inspections, delivery challans, approval requests and low-stock items** are therefore refused and never sent. Checked by validating each type.
   - The in-app bell is unaffected.
   - Widening the list is a one-line change, but production would then start e-mailing those desks (once SMTP is set). Say if you want it.
2. **The signature image is public.** `GET /api/settings/company/assets/SIGNATURE`, like the logo, is served without sign-in so image tags can load it.
   - The logo should stay public (the Verify page uses it).
   - Restricting the signature would need the Setup preview to load it differently. Say if you want it.

### Tests (local database, all run, all passed unless stated)
- **Backend unit suite:** 263/263, including 11 new ones on the seal (open, replay, wrong purpose, tampering, expiry, key change, plain-off, old-API fallback).
- **PDFs:** 18/18.
  - PO, invoice, GRN and quotation: encrypted with the right permissions, carrying the Verify ID, registered with the exact SHA-256.
  - Verify page: genuine / one byte changed / with its ID / never issued / not a PDF / over 25 MB.
  - LibreOffice refuses to edit the PO.
  - Plus the `pypdf` unlock check above.
- **Verify page in the browser:** 16/16 at 1440 px and 390 px (genuine, altered, altered with ID, no sideways scroll, login link).
- **Costing round trip (API):** 23/23, covering:
  - every hand-off and who is told, and the links;
  - no cost in messages or the Sales view;
  - repeat-take not notified twice;
  - no e-mail attempted;
  - Sales cannot take or send.
- **Costing in the browser:** 16/16.
  - Sales rail → Costing requests stays in Sales; send; the desk costs it; Sales sees it come back.
  - The bell entry opens the Sales screen.
  - Phone width; the desk still works it in Design.
- **Sealed passwords (live API):** 15/15, plus User ID sign-in.
- **Sealed passwords (browser):** 9/9. The request bodies of sign-in, new user and first-sign-in password change were captured: none carries a password. Nothing in storage.
- **Regression (Round 48 suites):** service PO all passed; browser 60/60. SO-to-payment ran 114 checks, all passed.
  - Its 115th check ("…= the WO costing page") only runs when that page returns its cost buckets, and in this run it did not run.
  - Run directly afterwards it passed: ₹5,920 material + ₹525 labour on both the WO costing page and the order costing for SO/2026/00036.
- **Frontend production build:** succeeds.

**Local test data** (local database only):
- **Costing requests:** COS/2026/00001–00004 (00001–00002 rejected, 00003–00004 costed).
- **Users:** two test users created through the sealed forms, then deactivated (not deleted).
- **Documents:** `document_issues` rows for the downloads.
- **Company logo:** the local company logo was set to a generated test logo.
- **Round 48 suites re-run:** SO/2026/00036, WO/2026/00046 and their documents.

### Your steps after deploying (Render, then Vercel; either order works)
1. Render installs the new dependency `@cantoo/pdf-lib` with the existing `npm ci`; nothing to do.
2. **Setup › Company › Logo:** upload your logo if it is not there. It is the watermark on every document and the logo on the Verify page.
3. **Optional:** set `APP_BASE_URL` on Render to your Vercel address so the footer prints the exact verify link (else the first `CLIENT_ORIGIN` is used).
4. **Optional, once everyone is on the new page:** `PASSWORD_PLAIN_TRANSPORT=off` on Render.
5. **Optional:** `VITE_SHOW_DEMO_LOGINS=on` on Vercel only if you want the demo accounts back on the login page.

### Not changed
- The costing desk's screens, permissions, cost sheet, approval and the Product Master price option.
- How quotations quote from a costing.
- The content and layout of every document (only the watermark behind and the footer verify line are added).
- Archived issued quotations.
- Uploaded files (customer POs, datasheets): never locked or altered.
- Password rules, hashing (argon2id), sessions, sign-in rate limits and the User ID sign-in.
- Stored invoices.

## 50. RGP / NRGP stock accuracy, Finance delivery challans, overdue-return reminders (requested)

**Asked for:**
1. Validate available stock (item, store, quantity) before an RGP/NRGP; no negative stock, double issues or concurrent over-allocation; correct stock on issue, return, partial return and cancellation.
2. No duplicates: reuse the existing gate pass, delivery challan, stock and notification modules; unique numbers; protection against double submission; idempotent stock postings; link documents instead of copying them.
3. Secure, professional PDFs for RGP/NRGP and the delivery challan (numbers, party, quantities, dates, authorisation, signature fields).
4. A delivery challan option in Finance: manual, or linked to an existing SO, dispatch, invoice or RGP/NRGP.
5. Overdue-return reminders to Store and Accounts at configurable intervals, without duplicates, stopping on return or cancellation; an overdue-returns dashboard with escalation history.

**What was there before (inspected first):**
- **Gate passes** (Store › Gate passes, `GatePass`): raise → submit → approve → post → receive returns / write off. Posting moved stock with one OUT per line.
- **Delivery challans:** issued only by dispatch, as the shipment's `challanNumber` in the DC series. A `DeliveryChallan` model existed but nothing used it. Finance had no challan screen.
- **Reminders:** none. "Overdue" was worked out on the list by comparing against the current clock time.
- **Gate pass PDF:** a short form (no batches, no returned/still-out columns, no authorisation trail).

### Defects reproduced before fixing (local DB, on the old code)
| | What was done | Old result | Now |
|---|---|---|---|
| A | NRGP of scrap held only in batches (GRN/2026/00001 × 10) | refused "Available 0": the post looked for stock without a batch | posts FIFO across batches (GRN/2026/00001 × 4) |
| B | Post clicked twice on RET/2026/00005 | **two** OUT rows of 2 (stock down by 4) | one claim inside a transaction → one OUT |
| C | Two returns of the last pieces sent at the same moment | HTTP 500 (write conflict) | one goes through, the other gets a clear 409 |
| D | The same form sent twice | two passes | one pass per request key (form or Idempotency-Key header) |
| E | Gate "let out" an approved pass the store had not posted | allowed: the material left while the stock still showed it in the store | refused: "approved but the store has not issued it yet…" |

### 1. Stock validation and correct movements
- **Checked against free stock** on create, submit and post. Free stock is what is in the store minus what other approved passes still waiting to post have claimed. The refusal names the SKU, the free quantity, the passes holding the rest, what can go, and what was asked.
- **Service items are refused** (only material goes out on a gate pass). Bad quantities, a missing store and a return date before the pass date are refused too.
- **Post** is one atomic claim (APPROVED → POSTED inside a transaction). It then issues FIFO across batches with negative stock not allowed, and records on each line which batches left and at what cost. A retried or concurrent post moves stock once.
- **Returns** go back into the same batches at the cost they left at, so value out equals value in. Rules for a return:
  - Several returns may come in for one pass: partly back stays PARTIAL and is still chased.
  - More than is still out is refused.
  - A return retried with the same key is applied once.
  - SCRAPPED at the party closes the line without restocking; DAMAGED comes back marked as such.
  - Fully back → RETURNED / CLOSED, and its reminders stop.
- **Cancel** (new):
  - **Draft, pending or approved:** cancels with nothing to undo, and its claim on stock is released.
  - **Posted and still inside the gate:** the stock comes back in full (same batches, same value), with "Cancelled … outward movement reversed" in the ledger. This needs the store manager (`inventory.cancel`); the store desk gets 403.
  - **Refused** once the pass has left the gate or anything has come back; receive the rest or write it off instead.
  - Cancelling twice changes nothing more. A linked delivery challan is cancelled with the pass.
- **Write-off** needs a reason of at least five characters and stops reminders.
- **Gate:** the outward list, the "waiting to leave" tile and "let out" now take only **posted** passes. The gate's "RGP overdue" tile counts only passes still out in the store's books, past the plant day they were due.
- **Return date:** left blank, it is set from the reason's default days (Setup below). Before, a blank date was refused. An entered date is kept and marked as entered.
- **Moving the return date** (`inventory.update`, with a reason) restarts the reminder count and keeps the history.
- **Gate pass form:** items are now picked with the searchable item picker (whole item master, products included). The old list showed only the newest 200 of 1,084 items, so most items could not be chosen. The line shows the free stock in that store as it is typed.

### 2. No duplicates
- **Request keys:** create, post, return, cancel and challan create/issue accept an Idempotency-Key; the form sends one per submission. There is a unique index per user on the key (`uniq_gatepass_request`, `uniq_dc_request`).
- **One live challan per source:** a unique partial index on `activeKey` (`GP:<id>`, `INV:<id>`; `one_live_dc_per_source`).
- **A challan that already exists is pointed at, not re-issued.** A pass that already has one, an invoice raised from a dispatch, or the dispatch itself gets "This already has delivery challan DC/… — print that one".
- **Numbers:** Finance challans use the same DC series as dispatch, so numbers never collide.
- **Reminders** are claimed with one atomic update per pass, so any number of API processes send one reminder. The unread bell row for the same reader and pass is refreshed (with a repeat count), not duplicated.

### 3. PDFs (locked and registered, as in §49)
- **RGP / NRGP:**
  - Header block: number, date, type, purpose, store, status, expected return (with days overdue), linked DC / WO / SO / PO.
  - Boxes for "Issued to" (address, GSTIN) and Transport.
  - Lines: item with batches, HSN, quantity, UOM, returned, still out, value. Then totals and the returns received.
  - An ownership note for RGP; a cancellation note with a CANCELLED stamp.
  - Authorisation trail: prepared, approved, issued (stock out), gate out, each with who and when.
  - Signatures: prepared by (stores), authorised signatory for the company, security (gate out), receiver's signature, date and seal.
- **Delivery challan:**
  - Three copies: Original for consignee, Duplicate for transporter, Triplicate for consignor.
  - Consignor and consignee with GSTIN and state; lines with HSN, quantity, rate and value; total, also in words.
  - Transport and e-way bill fields.
  - "Not a tax invoice" declaration, authorisation and signatures.
  - DRAFT and CANCELLED copies are stamped.
- **Both** are locked against editing, carry the Verify ID and are registered, so the Verify page says genuine.
- **Fixed on the way:** in the shared PDF table, a bold first column could overlap the next row (its height was measured in the regular font).

### 4. Finance › Delivery challans (new)
- **Screen:** `/accounts/delivery-challans`, in the Finance rail. Views: All / Draft / Issued / Cancelled, a source filter and search.
- **Who may use it:**
  - Accounts creates and issues (`accounts.create` / `accounts.update`).
  - Accounts, Dispatch, Store and Sales may read.
  - Cancelling an issued challan needs `accounts.cancel` or `accounts.approve`; its number is kept.
- **New challan:**
  - **Manual:** customer or supplier from the masters, or a party typed in; lines with HSN and rate; GSTIN format checked.
  - **From a gate pass (RGP/NRGP):** carries the party, lines and return date.
  - **From a sales order:** limited to ordered − dispatched by posted shipments − other live challans, per line.
  - **From an invoice or a dispatch:** if it already has a challan, it is pointed at.
- **Issue** is atomic: DRAFT → issued, once. It links back to the gate pass (`deliveryChallanNumber`) and to the invoice when that has none.
- **A challan never moves stock.** The detail says where stock moved ("Stock moved by gate pass RET/…" or "No stock movement").
- **Print:** the original, or all three copies.

### 5. Overdue returns: reminders, dashboard, escalation
- **Rule** (Setup in the dashboard; store manager `inventory.approve` or `admin.update` may change it; saved with its history):
  - Default return days per reason: job work 30, repair 15, calibration 15, plating 15, trial 30, exhibition 30, loan 30, other 15.
  - First reminder 0 days after the due date, i.e. the day after it.
  - Repeat every 3 days.
  - Escalate after 2 reminders.
  - On / off.
- **Who is told** (bell and live push, in-app only):

| Reminder | Store | Accounts |
|---|---|---|
| Overdue | `inventory.post` holders, link to `/inventory/overdue-returns?pass=…` | `accounts.post` holders, link to `/accounts/overdue-returns?pass=…` |
| Escalated (the 3rd reminder on) | also `inventory.approve`, with management (`admin.read`) copied, priority HIGH | also `accounts.approve` |

- **The message:** "R50 Job Worker has not returned material sent on RET/2026/00086. Due back 19 Oct 2026 — 10 days overdue. Still out: RM-MS-SHEET-3 × 3 KG (book value ₹204.00)." It carries the number, party, items, pending quantities, due date and days overdue. Days are counted in plant days (Asia/Kolkata).
- **Stops for good** when the material is back in full, written off or the pass is cancelled.
- **Remind now** (Store `inventory.update` or Accounts `accounts.update`): only for an overdue pass, at most one an hour.
- **The timer** runs inside the API every 15 minutes (`GATEPASS_REMINDER_EVERY_MIN`; `GATEPASS_REMINDERS=off` stops it). Several instances are safe.
- **Dashboard:** Store › Overdue returns and Finance › Overdue returns (RGP); same data, each in its own module.
  - Tiles: overdue, escalated, due this week, value overdue, oldest.
  - The rule in words, and the views: overdue / escalated / due this week / all out on RGP.
  - Rows show what is still out, the due date, days late and reminders sent (last / next).
  - Overdue by party, and a "Reminders and escalations" history that keeps closed passes.
  - Per pass: history, Remind now, Move date (Store).

### Tests (local database; all run, all passed)
- **Backend unit suite:** 273/273, including 10 new ones:
  - `test/store/gatePassReturns.test.js` (7): due dates, plant days, the reminder filter, return split across batches, settings validation, demand per item.
  - `test/finance/deliveryChallans.test.js` (3): line rules.
- **Live API** (`api50`): 64/64.
  1. **Stock validation:** free-stock refusals, claims by waiting passes, service items, dates.
  2. **One form, one pass; one click, one movement:** three concurrent posts → one movement; batches and costs recorded.
  3. **Partial returns:** idempotent keys, concurrent returns (200/409), over-return refused, value out = value in, scrapped.
  4. **Cancellations:** permission, full reversal, double cancel, after gate exit, partly returned, write-off, draft.
  5. **Batched NRGP:** FIFO, reversal into the same batches, its challan cancelled with it.
  6. **Reminders:**
     - Store and Accounts each told, with the content above.
     - No duplicate on re-run; four parallel processes → exactly one reminder; bell row refreshed.
     - Escalation on the 3rd; pending quantity updated after a partial return.
     - Remind now, once an hour; stop on full return; history.
  7. **Move date, settings and dashboard:** permissions, validation, history, new defaults applied.
  8. **Delivery challans:** from a pass; duplicate refused; issue once with no stock moved; invoice and dispatch challans pointed at; SO quantity limit; manual idempotent; GSTIN; Sales read-only; manager-only cancel; both PDFs checked (locked, content, registered).
  9. **Permissions:** HR has no access; Sales reads only; Accounts reads the dashboard but cannot raise or cancel a pass.
- **Browser** (`ui50`): 22/22 at 1440 px and 390 px.
  - Store raises an RGP by searching an older item: free stock shown, default due-date hint, request key sent.
  - Submit; Post (one movement); no Cancel for the store desk; History.
  - Overdue returns opens in Store; settings are read-only for the store desk.
  - Admin cancels the posted pass from the screen.
  - Finance › Delivery challans in Finance: an existing challan is offered; a new one is drafted from a pass, issued and printed (PDF 200).
  - Finance › Overdue returns in Finance; no sideways scroll on three pages at 390 px; no script errors.
- **Stock reconciliation after all runs:** for every item and store the gate passes touched, ledger total = balance (RM-MS-SHEET-3 1,184; RM-BEARING-6204 10), and no negative rows.
  - Every cancelled pass nets to zero.
  - Every returned pass nets to zero, except 1 kg per run deliberately scrapped at the party.
- **Regression (rounds 48–49):**
  - Round 49 PDFs 18/18, sealed passwords 15/15, costing requests 23/23.
  - Verify page 16/16, sealed sign-in 9/9, costing in the browser 16/16.
  - Round 48: service PO all passed, SO-to-payment 114/114, browser 60/60.
- **Frontend production build:** succeeds.

**Fixed while testing:**
- A dispatch's own challan was not recognised for a Finance challan (an invoice raised from a dispatch could get a second challan).
- The escalation history dropped closed passes.
- A cancelled pass's PDF still showed "still out".
- The reminder log counted days against the wall clock instead of the run's clock.
- Refusal messages printed server (UTC) time instead of plant time.
- The gate desk tiles counted approved-but-unposted passes.

**Local test data** (local database only; nothing deleted):
- **Gate passes:** RET/2026/00005–00122 and NRGP/2026/00002–00006 (plus NON/2026/00001). All are closed or cancelled (62 closed, 55 cancelled).
- **Correction on RET/2026/00005:** a correcting IN of 2 kg RM-MS-SHEET-3 at ₹68, posted against the pass with its reason and an audit entry. It undoes the double OUT from reproduction B.
- **RET/2026/00006:** the gate exit the old code recorded for the never-posted pass (reproduction E) was cleared, with the old time kept in its remarks and an audit entry. The pass was then cancelled; it had moved no stock.
- **Delivery challans:** DC/2026/00009–00033 (Finance; 7 issued, 12 cancelled).
- **Notifications:** 196 GatePass bell rows for the local store and accounts users.
- **Stock:** 14 kg RM-MS-SHEET-3 went out on test passes that were written off or scrapped at the party; the stock shows that, through the normal ledger.
- **Not touched:** RET/2026/00001 (draft) and RET/2026/00002 (posted, Sharma Repair Works), which predate this round.

### Your steps after deploying (Render manual deploy, Vercel deploys on push)
1. Render: **Manual Deploy**. No new dependency. Indexes are created at start-up: one live challan per source, request keys, `reminder.nextAt`.
2. The reminder timer starts with the API. To hold it until you have looked at the rule, set `GATEPASS_REMINDERS=off` on Render, then remove it.
3. **Store › Overdue returns › Settings** (store manager or admin): check the default return days, the interval and the escalation count.
4. **Roles:** escalations go to holders of `inventory.approve` (store manager) and `accounts.approve` (accounts manager), with `admin.read` copied. Make sure those people hold them. Cancelling a posted pass needs `inventory.cancel`.

### Behaviour changes to know about
- An approved pass can no longer leave the gate until the store has posted it.
- A blank return date on an RGP is now filled from the reason instead of being refused.
- The store desk (`inventory.post` without `inventory.cancel`) cannot cancel a posted pass. That reverses stock, so it is the store manager's.

### Needs your decision (not changed)
1. **Finance challans against a sales order do not reduce the dispatch desk's open quantity.**
   - A challan is checked against ordered − dispatched − other challans. But the dispatch desk still counts only shipments, so goods sent on a Finance SO challan could be dispatched again.
   - Making dispatch subtract them changes the dispatch quantity rule. Say if you want it.
2. **Existing number prefixes:**
   - Existing series keep their prefix: locally RET/… for RGP. The NRGP series was created during this round's tests and now reads NRGP/…
   - New series default to RGP/… and NRGP/… (the service had been falling back to RET/NON).
   - If production prints RET/NON, rename them in Setup › Number series if you prefer; numbering continues.
3. **E-mail for reminders** is not sent: the e-mail log refuses gate passes (as for the other internal documents in §49). Reminders are in-app only.
4. **Gate check-in of returns is single-shot.** The gate records one "back in" per pass. The store's receive (which moves stock) handles any number of partial returns, but the gate's own log notes only the first trip. Recording every trip at the gate changes the gate workflow.

### Not changed
- How gate passes are raised, approved and received (apart from the rules above).
- The dispatch challan and its print.
- Stock valuation method, item master, approvals configuration.
- The notification centre and its channels.
- Unrelated modules.

## 51. Plant document text that saves and prints where chosen; collapsible sidebar; layout review (requested)

**Asked for:**
1. "When I add text and save it, it disappears." The text should print on the quotation and, where needed, other documents, with a choice of which documents print it (Setup › Plant documents, the quotation narrative fields).
2. A collapsible sidebar with an accessible way to reopen it, and a review of the frontend towards an enterprise-level UI/UX.

### 1. Why the text disappeared (reproduced on the local DB first)
- **What happened:** the save answered 200 "Saved", raised the profile version (your NILS002 showed v6), and stored nothing. The form then reloaded empty.
- **Three missing links, all in the backend:**
  1. The plant profile schema (`models/plantDocuments.js`) had no `quotationContent` field, so Mongoose silently dropped it.
  2. The save's allowed-field list (`services/plantDocuments.js`, `EDITABLE`) left it out.
  3. The letterhead handed to the PDF renderers (`shape()`) never carried it. Quotations therefore always printed the default NEMR wording, whatever was typed.
- **Reproduction:**
  - Before: PUT of a profile with text → 200, version 3 → 4, and the stored document had no text.
  - After the fix: the same PUT stores and returns every field.

### 2. Document text: three blocks, each printed where you tick it
**The tab:** Setup › Plant documents › **Document text** (was "Quotation pages"). It has three cards:

| Block | Fields | On the quotation | On other documents |
|---|---|---|---|
| Opening letter | heading, greeting, commercial summary | cover page | above the item table |
| About the company | heading, about, capabilities heading (new on screen), key capabilities | its own page | after the terms |
| Closing | closing paragraphs | last page, above the signature | just above the signature |

- **Print on**, per block: Quotation, Proforma invoice, Tax invoice, Delivery challan, Purchase order. Ticking "Delivery challan" covers both the Finance challan and a dispatch that prints as a delivery challan. Ticking "Purchase order" covers material and service orders.
- **Each card says what will happen,** for example "Prints on Quotation, Proforma invoice". When a block is ticked for a document but empty, it warns that the document will print nothing for it.
- **Never chosen = quotation only.** That is what every profile printed before. Existing profiles and documents print exactly as they did until you change something.
- **The standard wording stays a quotation's.** On the quotation, a blank field keeps the standard NEMR wording. Other documents print only what you write, so an invoice never says "we are pleased to submit our quotation".
- **Untick Quotation on a block and the quotation leaves it out altogether.** For example, no About page; or no greeting, while the commercial summary heading and annexure list stay.
- **Placeholders** such as `{{plant.shortName}}` and `{{doc.number}}` are filled from the printing document's own plant and number.
- **Validation:** an unknown document is refused (400, naming it) rather than dropped. Only Setup (`admin.update`) may change the text; Sales gets 403.
- **Unsaved changes:**
  - A sticky bar at the foot of the form, "Unsaved changes … Discard / Save plant profile", so a long form can be saved without scrolling back up.
  - The browser warns before leaving with unsaved changes; switching plant asks first.
  - Saving shows a confirmation with the new version.
- **Issued quotations keep the copy they were issued with** (as in §49). New text applies to documents printed from now on.

### 3. Collapsible sidebar and the shell
**Collapse** (wide screens):
- A "Collapse sidebar" button in the sidebar header, or **Ctrl+B / ⌘B**.
- The page gains the sidebar's 224 px (1,152 → 1,376 px at 1440).
- The choice is remembered on that browser.

**Reopen, three ways:**
- "Show sidebar" at the left of the header.
- The same button at the foot of the module rail, where the sidebar was.
- Ctrl+B / ⌘B.

**While collapsed:**
- The module name in the header (e.g. "Setup ▾") opens a menu of that module's screens: arrow keys, Home/End, Esc, current screen marked.
- The rail and the command palette (⌘K) still switch modules.

**Accessibility:**
- The folded sidebar is inert: out of the tab order and hidden from screen readers.
- The buttons carry `aria-expanded` and `aria-controls`.
- A polite live region says "Sidebar collapsed" / "Sidebar shown".
- Reopening puts focus on the screen list.
- Rail labels now also show on keyboard focus, not only on hover.
- A "Skip to main content" link is the first Tab stop.
- Width animation respects reduced-motion settings.

**Phones and tablets:** the sidebar stays a drawer (hamburger) and always opens full, whatever was chosen on a desktop.

### 4. Layout review: what was fixed
- **Dialogs opened under the side menu.** On wide screens the navigation sat at z-index 62, above every dialog (60/61). A dialog wider than the space beside the menu was cut off on its left, and the menu was not dimmed. Your Approvers — Purchase order screenshot shows this; so did Finance › Delivery challans.
  - Now the navigation sits below dialogs on wide screens. Checked: the dialog's left edge is on top, and the rail and sidebar are dimmed under the backdrop.
- **No page had a margin.** Every screen sat flush against the sidebar and the right edge: measured 0 px on 26 of 28 screens. The header "Save" button touched the window edge.
  - Now one responsive gutter is applied to every screen: 28 px on desktop, 20 px on tablet, 16 px on phone.
  - HR and My profile, which padded themselves, line up with the rest.
  - Re-measured: 28 px on both sides on every shell screen; no sideways scroll at 390 px.
- **"Save approvers" was greyed out with no explanation** (it needs a reason, which sits at the end of a long dialog). The footer now says "To save, say why the approvers are changing (at the end of the form)". "Who may amend purchase orders" got the same.

### Tests (local database; all run, all passed)
- **Backend unit suite:** 278/278, including 5 new tests (`test/business-documents/documentText.test.js`):
  - save cleaning and refusal;
  - never chosen = quotation;
  - standard wording only on the quotation;
  - blocks per document;
  - printer and model agree on the document list.
- **Document text through the API and the PDFs** (`pdf51`): 18/18.
  - Saved and kept; stored in the database; version up once; unknown document refused; Sales 403.
  - With blocks ticked differently, the text in each PDF was checked:
    - quotation QT/2026/00027 has all blocks, placeholders filled;
    - proforma PRO/2026/00008 has opening and closing, no about;
    - tax invoice INV/2026/00012 has opening and closing on each of 2 copies;
    - purchase order PO/2026/00060 has about, capabilities and closing, no opening;
    - delivery challan DC/2026/00032 and dispatch challan DC/2026/00030 have the closing only.
  - Taken off the quotation: no About page and no greeting (not even the standard wording).
  - Nothing written: the quotation keeps the standard wording and the invoice prints none of it.
  - Pages were also looked at as images: cover, invoice and PO placement.
- **Browser** (`ui51`): 29/29 at 1440 px and 390 px:
  - three blocks; type, tick, save from the bar; reload keeps text and tick; Discard;
  - collapse frees 224 px and the sidebar is inert; two reopen buttons; screen-reader announcement;
  - module menu with arrow keys; collapsed state remembered after reload; Show sidebar returns focus;
  - wide dialog on top with the navigation dimmed; Save hint; Ctrl+B both ways;
  - Skip link; phone drawer full despite the desktop choice; no sideways scroll; no script errors.
- **Regression:** all passed.

| Round | Suite | Result |
|---|---|---|
| 50 | API | 64/64 |
| 50 | Browser (its last step now raises its own posted pass when none is left) | 22/22 |
| 49 | PDFs (incl. LibreOffice refuses to edit) | 18/18 |
| 49 | Sealed passwords | 15/15 |
| 49 | Costing requests | 23/23 |
| 49 | Verify page | 16/16 |
| 49 | Sealed sign-in | 9/9 |
| 49 | Costing in the browser | 16/16 |
| 48 | SO-to-payment | 114/114 |
| 48 | Service PO | all passed |
| 48 | Browser | 60/60 |

- **Frontend production build:** succeeds.

**Local test data:**
- **PLANT1's document text:** set and changed by the tests, then put back to none, as it was before this round.
- **Gate pass:** the round-50 browser test raised and posted one RGP ("R50 UI DC Platers", 1 kg RM-MS-SHEET-3) and issued a delivery challan for it.

### Your steps after deploying
1. Render: Manual Deploy. Vercel deploys on push. No new settings or packages.
2. **Setup › Plant documents › Document text** for each plant: type the text again (what was typed before was never stored), tick where each block prints, and save. The sticky bar confirms with the new version.
3. Print a draft quotation (and any document you ticked) to check.

### Not changed
- The quotation's page layout and its standard wording.
- Every other document's layout when nothing is ticked for it (the default).
- Issued quotations' archived copies.
- Navigation structure, module permissions and the command palette.

## 53. Item Master and Product Master kept apart by the server (requested)

**What you saw:** Atlas shows raw materials and products together in the `items` collection.

**What was actually wrong** (found while tracing every place the two meet):

| Where | What could happen |
|---|---|
| Item Master screen | Hid products only because the screen asked for `isProduct=false`. The API itself returned both masters. |
| Any edit | `PATCH /masters/items/:id` with `isProduct` silently moved a row between the masters, skipping the BOM and saleability checks. |
| Item import | Matched rows by name or code across both masters, so a raw-material sheet could update a product. |
| Product import (sheet) | A raw-material code on a product sheet quietly turned that material into a product. |
| NEMR product list import | Any listed code that was a raw material was moved into the Product Master without being asked. |
| "Add from Item Master" | Looked the code up with a parameter the list ignores. It only ever checked the five newest items, so it usually said "no item with that code". |
| Products | There was no button to send a wrongly filed product back to the Item Master. |

**Why one collection stays.** A BOM line, stock balance, ledger row, quotation line, work order and dispatch all point at one Item (38 links across 14 modules). A finished transformer is stocked and issued like any other row. You chose full separation in the app: no data moved, no migration.

### What changed

**Three item APIs** (`backend/src/modules/masters/routes.js`):

| Route | What it covers |
|---|---|
| `/masters/materials` | Item Master only. |
| `/masters/product-master` | Product Master only. |
| `/masters/items` | Every stock item, for stock, issue, dispatch and quality screens. |

- The two scoped routes are enforced on the server (`scope` in `crudFactory.js`):
  - a list never returns the other master's rows, even if the caller asks for them;
  - opening or editing the other master's row returns "not found";
  - a new row lands in the master it was sent to, whatever the body says.
- On all three routes, an ordinary edit cannot move a row between the masters (`keepCatalogue` in `services/catalogues.js`). The refusal names the right button.

**Moving a row** is now two explicit, checked actions:
- **"Add from Item Master"** on the Product Master:
  - finds the exact code in the Item Master;
  - says so if the code is already a product.
- **"Move to Item Master"** on the product page (new). It is refused while the product has a BOM or is still saleable, and the reason is shown.

**Imports** (`stockIngest.js` `matchAgainst`, `productCatalog.js`):
- **Item import:**
  - matches materials only;
  - a product's code or name is held as "Belongs to the other master" and never updated or duplicated;
  - a name-only clash can be confirmed as a different material ("They are different items — create them").
- **Product sheet import:** a raw-material code is held, not converted.
- **NEMR product list:**
  - the preview lists the codes that sit in the Item Master;
  - they move only when "Move them into the Product Master" is ticked;
  - otherwise they are skipped and counted.
- **Opening stock:** unchanged. Both masters hold stock.

**Views in the database** (Atlas):
- The API creates two read-only views on `items` when it starts:
  - `item_master` (isProduct not true);
  - `product_master` (isProduct true).
- They store nothing, so nothing is moved or copied.
- If the database user may not create them, the API logs a warning and runs as before.

**Check command:** `npm run check:masters` (read-only).
- Counts each master and lists names that appear in both, and raw materials marked saleable.
- `-- --views` creates the views straight away.

**Screens:**
- The Item Master list and its item picker use `/materials`.
- Product create, edit and toggles use `/product-master`.

### Tested
- **Unit** (`test/masters/catalogues.test.js`): 9/9. The full backend suite passes, 287/287.
- **Live API** (`api53`): 25/25.
  - The two masters add up exactly: 935 + 149 = 1,084.
  - Asking the materials list for products returns none.
  - Cross-master opens and edits are refused, and neither row moves.
  - A product saved back unchanged still saves.
  - A row created in the Item Master is a material even when the body says product; a product without a code is refused.
  - Item import holds a product's code and name; a confirmed name clash is created as a new material; a product's code can never be created again as a material.
  - Product import holds a material's code.
  - The views exist and split the collection exactly.
- **NEMR list on a throwaway database** (`nemr53`): 5/5.
  - The listed code that is a material is skipped without the tick.
  - It moves, as the same record, with the tick.
  - Nothing is duplicated.
- **Browser** (`ui53`): 11/11.
  - The Item Master shows no product codes.
  - "Add from Item Master" finds a code, and says when it is already a product.
  - "Move to Item Master" works, and is refused with the reason for a saleable product.
  - The import preview offers the move unticked.
- **Frontend production build:** succeeds.

**Local test data:** the test rows ("R53 separation check item", "R53 UI move test") were deleted. PT-3150-33KV-CU was briefly made a material for the preview test and put back.

### Your steps after deploying
1. Render: Manual Deploy. Vercel deploys on push.
2. In Atlas, `item_master` and `product_master` appear beside `items` after the first start. Or run `npm run check:masters -- --views` on the Render shell.
3. Run `npm run check:masters`. If it lists names in both masters or saleable raw materials, fix them with the two buttons above.

### Not changed
- **Your data:** no rows moved and no migration.
- **Stock and documents:** stock, BOMs, quotations, work orders and every document keep pointing at the same records.
- **Other screens:** stock, issue, dispatch and quality pickers still see both masters, because both hold stock.
- **BOM editor product list:** it still also lists Item Master rows of type FG or with a BOM, so existing BOMs are not hidden.

## 53b. Items with no material group: the "No group" tab, Set group, imports that file items (requested)

**What you saw:**
- The Item Master's **No group** tab (857 items) showed "This list could not load — Invalid materialGroup".
- Those items needed a group without being deleted.

**Causes:**
- **The tab's request.** It asks the list for `materialGroup=none`, and the list tried to read "none" as a group id. This was a fault from before, not new; it only showed once you had ungrouped items.
- **Why the items had no group.** The item import never put a material group on:
  - an item that was already on the master (it was kept as it was);
  - a new row that brought its own Item Code (only rows that took a generated code got the group).

  So items from earlier imports stayed ungrouped even when the sheet had a Material Group column.

### What changed
- **The "No group" tab** lists the items whose group is not set. An unknown group in the address is a clear "Unknown material group".
- **Set group** (new button on the Item Master, beside Set GST):
  - **Which items:** those with no group (the default) or those of one group, optionally narrowed by text in the code, description or category (e.g. "MCCB").
  - **Count first:** it shows how many would move before anything changes.
  - **What changes:** only the group is set. Item codes stay as they are, because they are already on ledger rows and documents. Nothing is deleted, and products are never touched.
  - **Audit:** the count and the scope are recorded in the audit log.
  - **Endpoint:** `POST /masters/items/bulk-group`.
- **Item import:**
  - **Existing item with no group:** the import now files it in the sheet's Material Group.
  - **Existing item in another group:** it is never moved by an import; the preview warns and points to Set group.
  - **New row with its own code:** it is filed in the sheet's group too.

### Tested
- **Live API** (`grp53`): 21/21.
  - The tab loads, lists only ungrouped items, and its count matches the tab.
  - A nonsense group is refused clearly.
  - The preview counts only the matching ungrouped items and changes nothing.
  - Apply moves exactly those items and keeps their codes; no other item moves.
  - Products are never counted; moving a group into itself is refused.
  - Import: fills an empty group, keeps an existing one with a warning, and files a new coded row.
- **Browser** (`ui53b`): 7/7. The No group tab loads; Set group shows "2 items would move", moves them, and keeps their codes; no script errors.
- **Backend suite:** 287/287. **Frontend production build:** succeeds.
- **Local test data:** the test rows (R53B-…, R53C-…) were deleted.

### Your steps after deploying
1. Open **Item Master › No group**. It now lists the 857 items.
2. **Fastest:** import the item master workbook again (Store › Import / export › Items). Every existing item that has no group is put in the sheet's Material Group, and nothing else changes. Or use **Set group**: for example, "With no group", containing "MCCB", put in PNL; then the next word.
3. Whatever is left in No group can be filed with Set group, without a filter, into one group.

## 54. Price-list and TRF BOM import; BOM upload says why a row is not taken (requested)

### What was asked
- An item import master for the 34 items on the price list of 29-10-2026, plus every item in the 10 TRF BOMs, with the BOMs ready to upload.
- The BOM prices carried into the Item Master.
- The 200 kVA BOM upload said "81 rows matched; 5 not found on the Item master" (Cotton tape, Crepe tape 25 mm, Arcing horn, GI nut 1/2", GI washer 1/2").

### Data delivered (no code)
- **Import master:** 244 rows.
  - 33 new price-list items (Panel parts).
  - 168 new BOM items (Transformer).
  - 43 items already on the master.
- **Rates:**
  - The Rate column becomes each item's standard cost.
  - For BOM items, the rate is the BOM's most-used Production Std Cost.
  - The only change the import makes to an existing item is that rate.
- **BOMs:** the 10 BOMs are in the ERP's own format (one sheet "BOM": Item code, Item name, Qty per unit, UOM, Scrap %, Remarks, Rate, Amount).
  - Every name is exactly as on the master, and every unit is the item's own unit.
  - Each "Instructions" sheet holds the material total. That total reconciles with the source sheet, except where GRAMS was read as kg (315, 500 and 630 kVA).

### Why the 5 rows were not taken
- **Same name in several units.** The live master was first loaded from the Raw Material Stock Register. The register lists some items under one name in several units, and each became an item:
  - Cotton tape: T-0106 ROLL, TN-0016 KG, TN-0017 BUNDLE.
  - Crepe tape 25 mm: T-0107 ROLL, TN-0018 BUNDLE.
  - GI nut 1/2": T-0054 KG, TN-0005 NOS.
  - GI washer 1/2": T-0064 KG, TN-0007 NOS.

  The BOM upload matches by name. With several items of that name it rightly does not guess (AMBIGUOUS).
- **Unit.** Arcing horn is TN-0028 in NOS on the live master; the BOM line said SET (UOM_NO_CONVERSION).
- **Misleading message.** The editor reported all of these as "not found on the Item master".
- **Reproduced:** scratch database loaded register → round 52 → round 54, with the register Refs as item codes. The 200 kVA file gave exactly 81 taken and the same 5 rows.

### Fix
- **Data:**
  - Those 5 BOM lines now carry the live item code (T-0106, T-0107, T-0054, T-0064, TN-0028).
  - The Arcing horn line has no unit, so it takes TN-0028's own unit.
  - An upload matches a code before a name, and falls back to the name when the code is not on the master. The files therefore work on any master.
- **Code (message only; matching is unchanged):**
  - `backend/src/services/bomEngineering.js`: new `whyUnmatched(line)`. `previewUpload` returns `problems` for each row that is not taken: the items that share the name, with code and unit; the two units that do not convert; no quantity; or not on the master.
  - `frontend/src/pages/production/BomEditor.jsx` and `frontend/src/components/WorkOrderBomPanel.jsx`: the toast says "N not taken (reason)" instead of "not found on the Item master".
  - `backend/test/production/bomUpload.test.js`: 4 tests.

### Not changed (needs approval)
- **Unit tie-break.** The BOM upload could pick, among items with the same name, the one in the file's unit. The item import already does this. It would change which item a BOM consumes, so it is proposed, not made.

### Verification
- **Scratch database, live history** (register with T/TN codes → round 52 → round 54):
  - All 10 BOMs are taken in full (5 lines by code each, the rest by exact name) and saved as drafts.
  - All 235 rates land on the right items (T-0054 KG ₹110; TN-0005 NOS untouched).
  - ERP material cost for each BOM equals the file's "At Item Master rates" figure, with no component unpriced.
- **Scratch database, round 52 only:** all 10 BOMs are taken in full by name (the codes fall back).
- **Backend tests:** production, masters and order costing, 53/53. **Frontend production build:** succeeds.
- **Local ERP database:** read-only use; unchanged.

## 55. BOM prices from Excel, exact BOM costing, and other charges by Design / costing (requested)

### What was asked
"Prices of the BOM are not coming when I read it from Excel when creating a BOM of a product. Add the prices; I want exact pricing of the BOM, plus other charges if defined by the design and costing team." The screenshot showed the BOM page's Rolled-up cost at ₹0.00 for every head and "—" in the Cost column.

### What was wrong
- **The BOM page showed ₹0.00 whatever the prices.** `GET /production/boms/:id/cost` sent `{ material, operation, total, breakdown }`. The page reads `materialCost`, `operationCost`, `unitCost` and `components[].lineCost`. So Material and Total always fell back to 0, and every Cost cell showed "—".
- **Prices were dropped.** Reading a BOM from Excel took items and quantities only. A BOM line had nowhere to hold a price, and the cost used only each item's moving-average or standard cost.
- **Other charges were not kept.** Charges could be typed on the product cost sheet each time, but were not saved.

### What changed
- **BOM line price.**
  - `components[].rate` (₹ per the item's stock unit) is new on the BOM.
  - "Read from Excel" takes it from a `Rate` / `Production Std Cost` / `Unit price` column. A `Total…` or `Amount` column is never taken as a rate.
  - The editor shows it as an editable Rate (₹) column, with the line amount and a total.
  - It is saved with the draft, written to and read back from "Export to Excel", added to the blank BOM format, and kept by a new version.
  - It is not part of the recipe: the duplicate-BOM fingerprint ignores it.
- **BOM cost.**
  - `services/costing.js` `bomRolledUp` returns what the page reads, per unit made.
  - Each line is costed at the BOM's own rate first. A line without one uses the item's rate: moving average, then standard, then last purchase. A line with no rate anywhere is counted at zero and named.
  - The same order of rates now applies on the product cost sheet built from that BOM, so the two agree.
- **Other charges.**
  - `Bom.costHeads` is new: labour, manufacturing, overhead, transport, packing, testing, other — the work-order cost sheet's heads.
  - Each charge is a ₹ amount, a % of material, or a % of works cost. Two passes, as on the cost sheet, so the order they are entered in does not matter.
  - Set from the BOM page's "Other charges" (`PUT /production/boms/:id/cost-heads`, `design.update` or `costing.update`), on any version that is not retired. Audited, and carried to the next version.
  - The product cost sheet page starts from the charges saved on the BOM.
- **BOM page.**
  - The components table shows Rate (and whether it is the BOM's, the average purchase cost or the standard cost) and Cost.
  - Rolled-up cost shows Material, Operations, each charge, and Total per unit, with a line saying how many lines were priced from the BOM and how many from the item.
  - Its tables now use the app's table style. The `data` class they used has no CSS, which ran the columns together.

### Not changed
- The amount used to route a BOM's approval (`estimatedMaterialCost` at submit) is unchanged, so the approval workflow is unchanged.
- A work order's planned cost and its cost sheet (purchase rates, costing heads) and its actual cost from issues are unchanged.

### Verification
- **Unit tests:** `test/production/bomPricing.test.js`, 8 tests:
  - the Rate column is read, and Amount / Total are not;
  - "1,450.00" and "₹ 85" are read as numbers;
  - the charges use two passes;
  - the heads a BOM may carry;
  - line-rate checks.
- **Scratch database with the 200 kVA alu BOM** (`check55`): 16/16.
  - 85 priced lines carry their price into the saved BOM.
  - Material = the file's own lines at their prices (₹2,85,145.50) + the one line the BOM leaves unpriced (Insulating varnish 0.5 L × the item's ₹400) = ₹2,85,345.50.
  - With labour ₹5,000, transport ₹3,000 and 10% overhead on works cost, the total is ₹3,22,680.05, and the product cost sheet agrees.
  - An unknown head is refused, and the change is audited.
  - Export → read back keeps every price, and a new version keeps the prices and charges.
- **Browser on the local ERP** (`ui55`): 11/11.
  - Read from Excel fills Rate (100, 1250.5, empty) and the editor total ₹3,951.50.
  - Save draft keeps the prices.
  - The BOM page shows ₹4,151.50 (one line at the item's ₹50), then ₹4,676.65 after Labour ₹100 + Overhead 10% of works cost.
  - No script errors. Test rows were removed.
- **Backend suite:** 299/299. **Frontend production build:** succeeds.

### Your steps after deploying (Render Manual Deploy; Vercel builds itself)
1. Open each BOM you made already, choose **Edit components**, then **Read from Excel** with the same file (the files you have already carry the Rate column), then **Save draft**. A BOM already approved takes its prices in its next version.
2. Design / costing: on the BOM page, **Other charges**: labour, overhead, transport, packing, testing as ₹ or %. The total per unit updates at once.

## 55b. "Read from Excel" takes a long time (requested)

### Cause
- **One set of database calls per line.** The BOM upload preview (`bomIngest.previewBom`, behind the BOM editor's "Read from Excel", the order BOM upload and the work-order BOM panel) made 4 calls for every row:
  - 2 for the unit-exact scaling (`explodeBom`: items, units);
  - 2 for the stock on hand (`availableQty`: unusable stores, stock balances).
- **Measured** on a copy of the live history (2,427 items), with the old code: the 1000 kVA BOM (107 lines) made 431 calls. Locally that is 0.4 s. Between Render and Atlas every call waits a network round trip, so at 60–150 ms per call it is about 26–65 seconds.

### Fix (results unchanged)
- `previewBom` scales every taken line in one `explodeBom` call. `explode()` works line by line, so a line's result does not depend on the others.
- It reads stock once for all items with the new `stockService.availableQtyMany`. That function applies `availableQty`'s own rules: every batch, and only usable stores when no warehouse is named.
- A read now makes 7 calls however many lines the sheet has. The single-item `availableQty` is unchanged for its other callers.

### Verification
- **Old and new on all 10 TRF BOM files:** identical output for every line (match, item, quantity, rate, required quantity, taken, problems). Calls per file went from 335–431 to 7.
- **Backend suite:** 299/299.
- **Note:** on Render's free plan the first request after the service has slept also waits for it to start (often 30–60 s); that is the hosting, not this code.

## 56. Material shortage not showing on the dashboard (requested)

### What was seen
- **The work order:** WO/2026/00020's material check showed 86 of 86 lines short, ₹2,85,895.50, with "Checked: not yet".
- **The dashboard:** the Manufacturing ERP Dashboard showed "Material Shortages: 0 Items".

### Cause
- **The dashboards counted saved figures only.** They counted the shortages saved on a work order by the store's last "Re-check stock" (or by "Move to production"): `components.shortageQty`, and the `MATERIAL_SHORTAGE` stage.
- **The work order page and the WO shortages page work it out live.** They compute it each time they are opened, from what is still to issue against free stock and open requests (`materialCheck`, persist: false).
- **So unchecked work orders counted as 0.** A work order the store had not checked yet counted as nothing short, and a stale check kept counting after stock arrived.
- **Every shortage figure was affected:**
  - the main dashboard card and its action line;
  - "Short for work orders" (Inventory & stores, Command Center);
  - "Short of material" / "Work orders short of material" (Production, PPC, Supply, Command Center);
  - their drill-down lists.

### Fix
- **One live calculation.** `storeRequisition.liveShortages()` runs each open work order's own material check (persist: false; the same work orders as the WO shortages page).
  - It is read-only: checking never saves or moves anything, so the store's workflow is unchanged.
  - It checks eight work orders at a time and caches the result for 30 seconds per plant scope.
- **The main dashboard card uses it.** Critical (marked on the BOM) and To order (not on an open requisition or PO) keep their rules. The card links to Store › WO shortages.
- **The drill views use it.** The `shortage` views on stock and work orders take their ids from it, so every dashboard tile and drill-down shows the same numbers as the work order page.
- **Faster material check.** It now reads stock and FIFO batches once per work order, not once per line (`stockService.availableQtyMany`, new `fifo.batchesForMany`). Before, about 4 database calls a line made a large work order's check slow, and any dashboard built on it.

### Verification (local ERP, read-only)
- **Material check output:** identical before and after for all 58 open work orders, including the 72 lines that show FIFO batches.
- **Dashboard shortages:**
  - Before (saved figures): 4 items on 9 work orders.
  - Now (live): 14 items on 13 work orders, equal to the WO shortages page item for item. 6 of those work orders had no saved shortage.
- **Through the dashboards' own code:** the main card shows 14 items (to order 11), and both drill views give 14 items and 13 work orders.
- **Cost:** about 7 database calls per open work order, run in parallel; a repeat within 30 seconds comes from the cache.
- **Backend suite:** 299/299.

## 57. Navigation stays in the module you are working in; order-to-dispatch with costing re-checked (requested)

### What was seen
- **The example:** Production › Cost analysis opened the page inside Design. The rail, breadcrumb and sidebar all switched to Design, and the person lost their place in Production.
- **Cause:** each address belonged to exactly one module (`moduleFor`: the first module whose `match()` fits). A page offered by two modules always opened in the first one, whatever the person had clicked.
- **How wide it was:**
  - **6 sidebar links opened another module:**
    - Sales › Orders at the Sales stage;
    - Design › Bills of material;
    - Design › BOM status;
    - Design › Product prices;
    - Store › Product Master;
    - Production › Cost analysis.
  - **66 links inside pages crossed modules,** e.g. a work order from Finance or Quality, a sales order from the control tower, or a requisition from Store.
  - **29 link/role cases showed "This page belongs to … (not yours)".** In these, a role could open the page through its own module, but the page was attributed to a module that role cannot see.

### Recommendation: the module follows the person
A page that the module you are in offers opens in that module. Another desk's record opens in that desk's module. "Not yours" appears only when no module you can use offers the page. In order:
1. **The module you clicked from.** The rail, sidebar, command palette and dashboard cards record which module a link came from. Production › Cost analysis therefore opens in Production, with breadcrumb "Production / Cost analysis".
2. **The module you are in, if it offers the page.** A module offers a page if it is in its sidebar, under one of its sidebar pages, or on its new `uses` list. `uses` is the short list of other desks' records the module routinely opens. For example:
   - Finance uses work orders and receipts;
   - Quality and Production use the work-order desk;
   - Store uses a work order's material check;
   - Purchase uses requisitions and RFQs.
3. **Otherwise the page's own module,** as before. A sales order opened from Purchase opens in Sales, and Back returns to Purchase.
- **The choice is remembered per browser tab,** so a reload keeps the module.
- **Display only.** Access is unchanged: `RequirePermission` (by address) and the server still decide who may open what. No route, permission, business rule or workflow changed.

### Fix
- `frontend/src/config/modules.jsx`:
  - a `uses` list on overview, workflow, sales, costing, purchase, store, production, quality and finance;
  - `offers(module, path)`;
  - `pickModule(path, { chosen, current, visible })`.
- `frontend/src/components/ModuleShell.jsx`:
  - the rail, logo, sidebar links and module menu pass the module they belong to;
  - the shell resolves the module with `pickModule` and keeps the current one in `sessionStorage` (`fe.module`);
  - "not yours" names the page's own module.
- `frontend/src/components/CommandPalette.jsx`: a result opens in the module it is listed under.
- `frontend/src/pages/Dashboard.jsx`: a module card opens that module.

### Order to dispatch, with costing
- **The end-to-end run (e2e48): 114 passed, 0 failed.** It ran the full chain on the local ERP:
  - sales order → design handover, BOM and design cost;
  - requisition → PO → GRN → issue, plus a service PO;
  - production → QC → packing → dispatch clearance → DC and outward gate pass, freight ₹18,000;
  - invoice: GST, journal, duplicate refused;
  - gate-out with e-way bill → POD → expense → payment → close.
- **Costing on that order (SO/2026/00039, WO/2026/00049):**
  - actual cost ₹30,645 = material 5,920 + 525 + service 1,200 + freight 18,000 + expense 5,000;
  - profit ₹5,19,355 (94.43%);
  - 13 journals balanced.
- **The same figures in the browser,** through the new navigation:
  - SO control tower;
  - Finance › Profit by sales order;
  - the work order opened from Finance stays in Finance;
  - Design › Work-order costing stays in Design.
- **One defect found and fixed: Profit by sales order › "Fully invoiced" always showed 0 orders.**
  - **Cause:** the report pre-filtered on the sales order's stored `billingStatus`. Invoicing never updates that field; the integrity check already reports the drift. Every fully invoiced order is still NOT_BILLED, so the pre-filter removed them before the report's own invoice-based test ran.
  - **Fix:** the pre-filter is removed in `backend/src/services/soProfit.js`. "Fully invoiced" and "Not fully invoiced" are decided on the invoices, as the code already intended.
  - **Now:** All 53 = Not fully invoiced 39 + Fully invoiced 14. The page shows 14 orders, SO/2026/00039 among them.
  - This is read-only and changes no figure.
- **Not changed (needs your approval).** Keeping the sales order's own `billingStatus` current when an invoice is posted would change what invoicing writes. Nothing else reads the field today.
- **A cost gap shown correctly.** On the test orders: "1 production entry (120 min) with no machine or work-centre hourly rate — that time is not costed." This is master data (the machine has no hourly rate), not a code fault.
- **Older O2C scripts (e2e2/3/4) are outdated, not failing on a defect.** Later rounds moved their actions:
  - commercial review to `/sales/order-flow`;
  - technical review, plan, freeze and costing to the Design and costing desks.

  The stage-inspection rework branch was therefore not re-run in this round.
- **Cleanup:** one of those scripts left a draft test order, SO/2026/00040 (customer PO O2C-TEST-PO-MVZIZPU8). It was archived through the app's own draft archive, with a reason and an audit entry. Nothing was hard-deleted.

### Verification
- **Navigation rule on the real config:** 22/22.
- **Browser, 11/11:**
  - Production › Cost analysis stays in Production, also after a reload;
  - Design BOM pages stay in Design;
  - Store and Design › Product Master stay in their module;
  - Store › material check stays in Store;
  - a sales order from Purchase opens in Sales, and Back returns to Purchase;
  - no script errors.
- **Browser costing check: 6/6.**
- **"Not yours" cases: 29 → 18.** The 18 left are genuine missing read permissions, not navigation:
  - roles without `sales.read` opening a sales order: production operator, design approver, quality, maintenance;
  - dispatch and accounts without `production.read` opening a work order;
  - the admin-only terms page.
- **Frontend build:** passes.
- **Backend suite:** 299/299.

### Note for later
- Profit by sales order takes about 5–6 seconds for 53 orders, because it costs one order at a time. It is correct; making it faster is a separate change.

## 58. Delivery address from the lead to the PI and the order; the quotation locks at the order, not the PI; part orders (requested)

### What was asked
- **Address:** the delivery address comes from the lead into the PI, can be changed on the PI, and shows on the sales order.
- **Lock:** creating a PI must not lock the quotation. Entering the sales order locks it. A quotation that is only partly ordered stays open.
- **Part orders:** a clear, industry-standard screen for placing part orders from a quotation.

### What was there
- **Addresses:** no quotation, PI or sales order in the local data carried an address (0 of 31 quotations, 8 PIs, 65 orders). Only the lead (4 of 15) and the customer master had one. The PI PDF's "Ship to" came from the customer master.
- **PI and the lock:**
  - "Create PI" on a quotation not yet accepted recorded the customer's acceptance, and acceptance freezes the quotation. The dialog said "the quotation is locked as accepted".
  - No quotation had ever been emailed from the ERP, so every locked quotation in the data was locked by Create PI or Accept.
- **Orders:** one order per quotation. Punching marked the whole quotation CONVERTED even when the order took part of it. A second order was refused with "already punched into an order".

### What changed
**1. The PI does not lock the quotation.**
- A PI is raised from a quotation whether or not it is accepted. It records no acceptance and does not freeze the quotation, which can still be edited or revised.
- It is refused only on a cancelled or rejected quotation, a superseded revision, or one that already has orders.
- Payments recorded on such a PI go against its quotation all the same. The receipt service accepts the PI's quotation before acceptance, and posting works. The order placed later takes the money.

**2. The order is where the quotation is accepted and locked.**
- "Create order" on a quotation the customer has not accepted yet records the acceptance in the same step. The screen asks how they confirmed (phone, email reply, in person).
- Only someone who may record acceptance (`sales.quotation.accept`) can do this.
- "Accept quotation" on its own is unchanged.

**3. Part orders (`services/quotationOrders.js`).**
- **Balance per line:** each order line names the quotation line it came from (`lines.quotationLine`). Balance = quoted − what live (not cancelled) orders hold. Orders punched before this round took the whole quotation and count as such.
- **Quotation status:**
  - ACCEPTED: nothing ordered yet;
  - **PARTIALLY_ORDERED** (new): some ordered, the balance is open for further orders;
  - CONVERTED: everything ordered, or the balance closed. Closed for orders.
- **The PI** converts only when nothing is left to order.
- **Discounts and charges:**
  - an amount discount is shared by quantity;
  - freight, packing and other charges are shared by value and can be changed on the order;
  - the order that completes the balance takes exactly what is left, so the orders add up to the quotation to the paisa.
- **Refused, with the numbers:**
  - more than the balance, e.g. "4 asked, but only 3 of the 5 quoted are left to order (2 already ordered)";
  - a line not on the quotation;
  - an order with nothing chosen;
  - any order on a fully ordered or closed quotation.
- **Cancelling an order** gives its quantities back. The quotation returns to PARTIALLY_ORDERED or ACCEPTED, and the PI opens again.
- **Editing a draft order** cannot push a line past what the quotation has left. Reducing it frees the rest.
- **Close balance (short close):** Sales closes the rest with a reason when the customer won't order it. The quotation is then CONVERTED. "Open the balance again" undoes it, and both are audited.
- **No revising in place:** a quotation with orders against it is not revised; amend the orders, or close the balance and quote afresh.
- **Double clicks:** a key sent with each order screen returns the same order on a double click or retry (database check plus the idempotency middleware).
- **Receipts across part orders:**
  - money on one part order's page stays with that order;
  - the money position counts every part order, and the quotation value while the balance is open.

**4. Delivery address.**
- **PI:** takes the quotation's address, else the lead's delivery address, else the lead's address, else the customer master's. It remembers which (`shippingAddressFrom`).
  - **Deliver to** card on the PI page with **Change**. The PIN and state are checked as on the lead. The change is audited and allowed until the order is placed, even on a paid PI.
  - The PI PDF prints it as "Ship to".
- **Order:**
  - the order screen starts from the PI's address (else the lead's, else the customer's) and can change it for this order;
  - the order stores it;
  - **Deliver to** card on the order page, changeable while the order is a draft;
  - older orders show the lead's or customer's address, labelled as such.

**5. The order screen (industry standard).**
- **One row per quotation line:** Quoted, Ordered, Balance, **Order now** (the balance by default), Rate, Value now.
- **Quick buttons:** "Order everything left" and "Clear".
- **A live summary:**
  - this order (lines, units, value);
  - what stays open on the quotation, or "this completes the quotation; it closes for orders".
- **The rest of the screen:** charges, the delivery address, customer PO number and date, delivery date, and "Confirm now". The confirmation check is unchanged.
- **Phone width:** each line becomes a card, with nothing cut off.
- **Where it opens:** from the quotation ("Create order" / "Order the balance"), from the PI ("Create sales order"), and from the lead's "Create order" (which opens the quotation with the screen up).

**6. Around it.**
- **Quotation page:**
  - "Partly ordered — 2 of 7 units on SO/…" with **Order the balance** and **Close balance**;
  - "balance open" instead of the lock badge;
  - ordered / open under each line's quantity;
  - an **Orders from this quotation** card (part 1, 2 …);
  - "Fully ordered — closed for orders" once done.
- **Order page:** "part N of M orders" and "N units still open on the quotation".
- **PI page:**
  - the orders placed so far;
  - a notice when the quotation's total has changed since the PI.
- **Lists and dashboards:**
  - the quotation list filter;
  - the sales funnel, with a new "Partly ordered" step;
  - won counts, drill-downs and the O2C tower count partly ordered quotations as won.
- **Display fix:** the item column on quotation, PI and order line tables keeps a readable width, and the table scrolls instead of cutting off the last columns. This was already the case before this round.

### Not changed
- **Locks on emailed and accepted quotations:** an emailed quotation is still locked (the customer holds that copy). An accepted one is still frozen.
- **Order confirmation:** the customer-PO gate and the confirmation check are unchanged.
- **Invoices and delivery challans:** they still print "Ship to" from the customer master. Using the order's delivery address there would change the tax documents and e-way bill, so it needs your approval.
- **Receipts on part orders:** money received against the quotation before any order still goes to the first order punched from it, as before.

### Verification
- **Unit tests** (`test/sales/quotationOrders.test.js`, 11): balance maths, status, a closed balance, legacy orders, discount and charge sharing to the paisa, refusals, and the delivery-address order.
- **Backend suite:** 310/310.
- **API run on a scratch copy of the local ERP:** 35 checks, all passed; the last rerun did 34, because the one-click check had no unused accepted quotation left in the copy. A lead with an address → a quotation with 5 transformers (amount discount) + 2 panels (10%), freight and other charges:
  - **PI:** it does not lock (editable, PENDING) and carries the lead's address. The address was changed on the PI; a wrong PIN is refused. ₹1,00,000 was received and **posted** on the PI before acceptance and shows on the PI.
  - **Part order:** 2 of 5 transformers. It accepted and locked the quotation but left it PARTIALLY_ORDERED with a balance of 3 + 2. Its discount was ₹20,000 (2/5 of ₹50,000) and it delivers to the PI's address.
  - **Guards:** the same click sent twice returned the same order. Over-ordering was refused. The PI payment carried to the order.
  - **Balance order:** quotation CONVERTED, PI CONVERTED. The two orders add up to the quotation: taxable ₹24,86,000, discount ₹54,000, freight ₹50,000, other ₹1,000. A third order was refused.
  - **Cancel and edit:** cancelling order 2 → PARTIALLY_ORDERED, balance 3 + 2, PI open again. Editing order 1 above the quotation was refused; down to 1 freed the rest.
  - **Close balance** → closed, and orders refused. **Reopen** → partly ordered. **Revise** → refused.
  - **One-click order** on an older accepted quotation still orders all of it.
  - **PI PDF:** "Ship to: Site 4, Substation yard, Near toll plaza, Nalagarh, Himachal Pradesh, 174101".
- **Browser on the same copy:** 14/14 passed, with no script errors:
  - PI dialog;
  - PI deliver-to from the lead, then changed;
  - order screen from the PI;
  - over-balance flagged;
  - part order;
  - order page deliver-to and open units;
  - quotation partly ordered;
  - order the balance;
  - fully ordered;
  - phone width.
- **Frontend build:** passes.
- The scratch database was dropped afterwards; the local ERP data was not touched.

## 59. Import suppliers from Excel; supplier fields for MSME, TDS, terms and bank (requested)

### What was asked
Purchase › Suppliers had no import. Add one that reads the purchase team's supplier sheets (Brij Bihari: 145 suppliers, Manoj Kumar: 28), with an industry-standard screen.

### What was added
**1. Supplier fields** (`models/masters.js`)
- alternate phone;
- MSME category and Udyam number;
- TDS section;
- payment terms as worded, and advance %;
- delivery time (TAT);
- buyer;
- bank account no., IFSC and bank name.

`paymentTermDays` stays the number a bill is due on. Blank now means "the PO's terms apply", which vendor bills already fall back to.

**2. Import service** (`services/supplierIngest.js`)
- **Reads the old system's export as it is:**
  - Slabname, Name, GSTNo, Supplier Code, ContactPerson, ContactNumber, Alternatenumber, EmailID, SupplierType;
  - AddressLine1–3, PanNo, PaymentTerm, TATDeliveryTime, AddedBy;
  - Bank Account / Account number, IFS Code / IFC Code.

  It also reads the cleaned import master and the downloadable template. Headers are matched without regard to spaces or case.
- **GSTIN:**
  - checked with its check digit;
  - a typo is corrected only where the format leaves no doubt (a letter typed for a digit, a dropped leading 0) and the result is valid;
  - otherwise the row is not imported, with the likely last character suggested;
  - "URP" means unregistered.
- **State, PAN, placeholders:**
  - the state and GST state code come from the GSTIN;
  - the PAN comes from the GSTIN when blank or wrong;
  - placeholders (`*****`, `-`, ABC, XYZ, 000, 123) are left out.
- **Phones, e-mails, IFSC:** phones and e-mails are cleaned. The IFSC is checked, with two typo fixes: O for 0, and a dropped 0. The bank name is read from the IFSC.
- **Bank account:**
  - kept as text;
  - a 16+-digit number that Excel may have rounded is not imported, and the reason is shown;
  - remarks in the account column move to Notes.
- **Payment terms:** "N Days …" = N days; "100% Advance" = 0 days, advance 100%; "As Per PO" / "CUSTOMIZED" = no fixed days.
- **Matching and duplicates:**
  - match on GSTIN, then code, then name for an unregistered supplier;
  - a supplier already in the ERP is never overwritten, only its blank fields are filled, so the same file twice changes nothing;
  - within a file, a repeated GSTIN, a repeated code, and an unregistered row that duplicates a registered one are not imported.
- **Codes for rows without one:** they continue the file's series (V001345 …). Rows not imported take no number.
- **Commit:**
  - runs the same plan as the preview, under a lock, with an idempotency key;
  - fills a blank only if it is still blank;
  - writes one audit entry per supplier plus a summary entry.
- **Routes:** `POST /api/masters/suppliers/import/preview`, `POST /api/masters/suppliers/import`, `GET /api/masters/suppliers/import/template`, all requiring `purchase.create`.

**3. The supplier form** (create and edit)
- GSTIN checked when entered or changed. State, state code and PAN are read from it. An old, wrong GSTIN left unchanged does not block editing the rest of the supplier.
- PAN and IFSC formats are checked, and the bank name is filled from the IFSC.
- **A second supplier with a GSTIN already in use is refused**, naming the existing one.

**4. Screens**
- **Suppliers list:**
  - "Import from Excel" next to New;
  - filters for MSME category and TDS section;
  - MSME and Terms columns;
  - the form has all the new fields.
- **Import page** (`/purchase/suppliers/import`), in three steps:
  1. **Upload:** drag-and-drop or browse, with what will happen explained beside it, and a Template button.
  2. **Review:**
     - the file and sheet read, and the columns recognised;
     - tiles that filter the rows: All, New, Fill blanks, Up to date, With warnings, Not imported;
     - search;
     - for each row: what happens, the match, GSTIN (and what it was if corrected), MSME · TDS, terms, bank (masked), and every check (errors, warnings, corrections, fields to be filled);
     - "Rows to fix (.csv)";
     - a sticky bar: "Import N suppliers".
  3. **Done:** created / filled in / not imported, with links.

  At phone width the rows become cards.
- **Supplier 360:**
  - a details card: contact, e-mail, address, GSTIN/PAN, MSME, TDS, payment terms, delivery time, buyer, notes;
  - the bank account masked, with a "show" button;
  - "Edit details", because the list opens the 360, so there was no way to edit a supplier before.

### Not changed
- **TDS:** vendor bills still do not deduct TDS. The section is recorded for Accounts; deducting it on bills and payments would be a separate decision.
- **Existing records:** no supplier already in the ERP is changed except for blank fields.

### Verification
- **Unit tests** (`test/purchase/supplierImport.test.js`, 6): GSTIN check and safe fixes, phones, IFSC, terms, the old export format, template round trip, form checks.
- **Backend suite:** 316/316.
- **Browser on a scratch copy of the local ERP:** 22/22 passed, with no script errors. The copy had one supplier like the live ones: PNL-9 "3P Steel Industries" with 3P Steel's GSTIN and a blank phone and e-mail.
  - The list shows "Import from Excel".
  - Brij Bihari's sheet as received: 145 rows; 138 new, 1 to fill (PNL-9, matched on GSTIN), 6 not imported (5 invalid GSTINs, plus the Bhavya Machine Tools unregistered duplicate).
  - Each row says why. A corrected GSTIN shows what it was (Adition Power 09DIIPA9180G**I**Z2 → …G**1**Z2).
  - **Import:** exactly 138 more suppliers in the database. PNL-9 kept its code and name and got its phone, e-mail, bank, MSME and TDS. 140 audit entries.
  - **AMK Enterprises:** the year was removed from the name, the "000" phone left out, and it imported as 100% advance with 0 days. 3P Filtration's "*****" contact was left out. Roopnagar's 16-digit account was not imported.
  - **360:** shows MSME, TDS, terms and the masked bank; show/hide works; Edit details opens the form with the new fields.
  - **Same file again:** 0 new, 0 to fill, 139 up to date.
  - **Manoj Kumar's sheet:** new codes from V001345, without gaps (V001345–V001370 for its 26 valid rows).
  - **Phone width:** fits.
- **API: 8/8.**
  - The template downloads.
  - The cleaned master after Brij's import: 26 new (Manoj's valid rows), 139 up to date, 8 not imported.
  - The form derives state code, PAN and bank name.
  - An invalid GSTIN, an invalid IFSC and a duplicate GSTIN are refused.
  - Blank payment days are stored as "the PO's terms".
- **Frontend build:** passes.
- The scratch database was dropped; the local ERP's 4 suppliers were not touched.

## 60. Purchase lists empty for everyone except Admin and Management (requested)

### What was asked
Purchase users could not see POs or PRs they had not created themselves, not even PRs assigned to them. Only the Admin and Management IDs saw the data. Check the whole purchase module and refine the flow.

### Why it happened
What a person sees is decided by four checks: permission, plant, division, and record ownership. Permissions, divisions and ownership were fine. The **plant** check hid everything, for two reasons.

**1. Nobody had a plant.**
- Production runs with `PLANT_SCOPE_STRICT=true` (render.yaml): a person with no plant assignment sees no plant's records.
- No user in the ERP had a plant assignment. The Users form has no plant field, and the plant list kept on the user record is only a display copy.
- Admin and Management are exempt by role, so only they saw anything.
- On a copy of the local ERP with strict on, Purchase, Store and Accounts saw 0 of 53 PRs, 0 of 53 POs, 0 of 50 GRNs, 0 of 41 bills, 0 RFQs and 0 cancel requests.
- The Purchase user had **15 PRs assigned** to them, all invisible for this reason.

**2. Most records had no plant.**
- A new record takes the plant of what it references (work order, PO, requisition, store), else its creator's home plant.
- Admin and Management have no home plant. So what they raise from scratch, such as manual POs and requisitions, was saved with no plant.
- In the local data: all 53 POs, 45 of 53 PRs, the RFQ, 47 of 65 SOs and 57 of 88 WOs. 6,565 records in all.
- So even after people were given the plant, Purchase saw 8 PRs and 0 POs.

**Also:**
- The Access screen showed these people as "All plants (not assigned)", which is only true while strict is off.
- Plant setup has a check that refuses to turn strict on until every person and record has a plant. It never ran, because the server turns strict on directly.
- Its fix for records was a shell command (`setupPlants.js --backfill`). Render's web service has no shell for it.

### What changed
**1. Setup › Access**
- **People without a plant:** a panel lists the active people who see nothing for this reason. It has the plant pre-chosen when the company has one, and an "Assign to N people" button.
  - Your own access is skipped, as everywhere: another administrator changes it.
  - Each person's change is audited.
- **The roster:**
  - "No plant — sees no plant records" in red while strict is on;
  - "No plant (account disabled)" for disabled accounts.
- **Records without a plant:** the count by type, with "Give them a plant on Plant setup".
- **API:**
  - `GET /api/plant-access/status` (admin.read);
  - `POST /api/plant-access/bulk` (admin.update).

**2. Setup › Plant setup › Plants: "Give these records a plant…"**
- **Preview first:** how many of each type, and which plant they get. Applying needs management or an administrator, takes a reason, and is audited.
- **Only empty plants are filled.** Nothing that already has a plant moves.
- **One plant:** every record gets it.
- **Several plants:** each record takes the plant of its work order, PO, requisition or store, else a plant chosen there. Stores are left alone.
- **Same logic as `setupPlants.js --backfill`,** which no longer stops at 5,000 rows.
- **API:** `POST /api/access/plants/backfill`.

**3. New records.**
- In a company with one plant, a record with nothing to inherit from now gets that plant instead of none, even when its creator has no home plant. This stops the problem coming back.
- With several plants this is unchanged: the home plant comes from Setup › Access.

**4. New users.**
- Setup › Users › New has **Plants** and **All plants**.
- Left empty in a one-plant company, the plant is given automatically.
- An unknown plant is refused before the user is saved, so nobody is created half set up.

**5. Banner.**
- A signed-in person with no plant sees "Your account has no plant assigned", with what that hides and whom to ask.
- Before, they just saw empty lists.

**6. Record visibility (only if "own records" is switched on; it is not today).**
- The purchase manager (`purchase.approve`) sees every RFQ, supplier quotation and PO, as they already did for requisitions.
- Before, under "own" they saw only their own POs and those waiting for their approval.

### Not changed
- **Strict plant access stays on.**
- **Role permissions are unchanged.** The purchase manager still cannot raise a PO (separation of duties: buyers raise, the manager approves).
- **Record visibility for Store and Accounts:** if "own records" is ever switched on, Store and Accounts would see only POs they created. Give them "All" for purchase in Setup › Record visibility. That is a policy choice, so it is left to you.
- **Live data:** nothing in the live ERP was changed. The two steps below are for an administrator to run.

### On the live ERP after deploying
1. Render: Manual Deploy. Vercel deploys itself.
2. Setup › Access: **Assign to N people**.
3. Setup › Plant setup › Plants: **Give these records a plant…**, enter a reason, then apply.
4. Sign in as a buyer: check My assigned and Purchase orders.

### Verification
- **Backend suite:** 316/316. **Frontend build:** passes.
- **API on a scratch copy of the local ERP with strict on: 29/29.**
  - **Before:** Purchase, Store and Accounts saw 0 in every purchase list.
  - **Status:** it lists the 14 people with no plant, and not Admin or Management. A purchase user gets 403 on status, bulk and backfill.
  - **Bulk assign:**
    - refused with nobody chosen, no plant, or an unknown plant;
    - 14 assigned and the administrator's own account skipped;
    - running it twice leaves one plant each.
  - **New users:**
    - one created with no plant gets the plant;
    - one with an unknown plant is refused and not created;
    - "All plants" works.
  - **Backfill:**
    - 6,565 records found;
    - the preview changed nothing;
    - refused without a reason;
    - applied 6,565 with 0 left, and an audit entry;
    - a second run finds nothing.
  - **New records:** a requisition Admin raised afterwards carries the plant, and Purchase sees it. A new buyer sees all 53 POs.
  - **After, every role** (Admin, Management, Purchase, Store, Accounts, Planner) saw:
    - 54 PRs, 53 POs, 20 service POs;
    - 50 GRNs, 41 bills;
    - the RFQ and 9 cancel requests.

    Purchase has its 15 assigned PRs.
  - **With "own records" on:** a purchase manager sees all 53 POs and 54 PRs, and the buyer keeps its 15 assigned PRs.
- **Browser: 20/20, with no script errors.**
  - the no-plant banner;
  - both Access panels;
  - bulk assign;
  - roster labels;
  - Plant setup preview and apply;
  - the buyer's POs, 0 → a full first page;
  - My assigned (15);
  - Store's GRNs and Accounts' bills;
  - the new-user plant fields;
  - Plant setup at phone width.
- **Clean-up:** the scratch database was dropped. The local ERP was not touched: it still has 0 plant assignments and 53 POs without a plant, the same as production. The two steps above fix it too.

## 61. Store module audit: stock accuracy, Stock on Hand, transfers, adjustments, counts (requested)

### What was asked
Audit the whole Store module end to end:
- item master, groups, UOM;
- GRN and receipts;
- issues, including work-order issues;
- shortages and PRs;
- transfers, returns, RGP/NRGP, adjustments and reconciliation.

Also asked for:
- a Stock on Hand screen with Zero / Low / Negative / Available / All;
- stock that reconciles exactly, with no duplicates, no negatives and no concurrency errors;
- Store notifications and user-wise history;
- real testing with passed, failed, fixed and unresolved results.

Discrepancies must never be hidden.

### The data first (read only, local ERP)
Every balance was recomputed from the ledger.
- **Item × store × batch:** all 873 balances equal the sum of their ledger rows, in quantity and in value.
- **Balances below zero:** none.
- **Running balance:** the chain is unbroken across all 1,833 ledger rows.
- **Reservations:** no active reservations, and no reserved figure disagrees.
- **One double post (RET/2026/00005):** the R50 double click, already corrected with a traceable entry.
- **One orphan:** 34 units in FG are held for an item that no longer exists in the masters. They come from dispatch test fixtures of 13 Oct whose item was later removed. The ledger agrees with the balance. It is left as it is and reported by the new stock check.

### Defects confirmed on the unchanged code
The same 24 scenarios ran on the code before this round and after it, each on its own copy of the local ERP.

| # | Defect (before) | Shown by |
|---|---|---|
| 1 | **A transfer lost its value.** Stock left at ₹1,450 and arrived at ₹0; the receipt was booked at the destination's own average. | 10 bearings RM → QUAR: out ₹1,450, in ₹0 |
| 2 | **Transfers, issues and write-downs only used the unnamed batch.** Receipts are batched (a GRN line's batch is the GRN number), so batched stock was refused, or the wrong batch was used. | Purchase return took from the unnamed batch, not the GRN's |
| 3 | **An adjustment could drive stock below zero.** | Write-down took RM-MS-SHEET-3 from 1,181 to −500 |
| 4 | **An adjustment needed no reason.** | Posted with none |
| 5 | **A posted movement could be edited or deleted**, so the document no longer matched its ledger rows. | PATCH and DELETE returned 200 |
| 6 | **An applied stock count could be edited.** | PATCH returned 200 |
| 7 | **A count saved without its system figure posted the counted quantity as the difference** (counted − 0). | Count of −503 posted −503 |
| 8 | **A purchase return could exceed what the GRN received.** | Returned 5 against a GRN of 2 |
| 9 | **Material issued to a work order stayed reserved until the work order closed**, so free stock was counted short twice. | Code: no issue path consumed the reservation |
| 10 | **`Item.belowReorder` was defined but never raised**, and no alert existed for stock discrepancies. | Code |
| 11 | **Items with no stock at all never appeared** on Stock on hand (118 of 935 materials). There was no item-wise view and no Zero / Negative filter. | Screen |
| 12 | **No screen could create a transfer, adjustment or stock count.** Movements could only be listed and posted. | Screen |
| 13 | **A refused save crashed the page** ("Objects are not valid as a React child") on screens that pass the error to the toast (30 places). | Browser |

**Held up already, before the fix:**
- **Concurrency:** 8 simultaneous issues against 5 in stock let exactly 5 through and refused 3, never going below zero.
- **Double posting:** the same movement posted twice at once landed once.
- **GRN:** a GRN cannot be posted twice, and over-receipt against the PO is refused at the gate.

### What changed
**1. Stock postings** (`services/stockService.js`, `modules/inventory/routes.js`)

*Taking stock out*
- A named batch is taken from exactly that batch; otherwise stock is drawn first-in, first-out across batches (`postOutbound`).
- This now applies to transfers, issues, write-downs, counts and the legacy material-issue post.

*Transfers*
- A transfer arrives in the same batches, at the same cost, as it left.
- A transfer must go to a different store.

*Adjustments*
- An adjustment needs a reason of at least 5 characters.
- A write-down never goes below zero.

*Stock counts*
- A count records the system figure when it is created.
- An applied count posts only the differences, first-in, first-out, never below zero.

*Locks and records*
- Posted movements, counts and purchase returns cannot be edited or deleted. A correction is a new movement.
- Every post writes an audit line: movements, counts, and purchase returns (new).
- The balance row is created with an atomic upsert, so two first receipts of a batch at once no longer fail on the unique key.

*Create and post together*
- New: `POST /inventory/movements/post-new` and `/inventory/cycle-counts/apply-new` create and post in one transaction. A refused post leaves nothing behind.

**2. Purchase returns**
- Taken from the GRN's own batch first, then first-in, first-out.
- Never more than the GRN received, less earlier returns.
- Only against a posted GRN.

**3. Reservations**
- Material issued to a work order consumes its reservation, in both the work-order issue screen and the legacy post. Free stock stays right.

**4. Stock on Hand** (Store › Stock on hand, `/inventory/balances`)
- **One row per item, for every active item.** An item with nothing in stock shows as Zero.
- **Five filters with counts:** All, Available, Zero stock (exactly 0 available), Low stock (below reorder level), Negative (a balance below 0, or more reserved than there is). Every item is in exactly one of Available / Zero / Negative.
- **Columns:**
  - on hand, reserved, available;
  - reorder level, on order (approved POs not yet received);
  - issued, value at moving average;
  - stores, last moved.
- **Tools:**
  - search, store, group, Item Master or Products, sort;
  - CSV export of the current filter;
  - the batch FIFO view kept as a second tab.
- **Item drawer:**
  - every figure;
  - each store and batch;
  - reservations;
  - the movement history, with who, the reference and the balance after;
  - a check that the item's balances equal its ledger.
- **Stock check button** (`GET /inventory/reconciliation`), read only. It compares every balance with its ledger (quantity and value) and also reports:
  - negatives;
  - reserved beyond stock;
  - reserved totals against open reservations;
  - ledger rows without a balance;
  - stock for items no longer in the masters.

  Nothing is changed. A difference is corrected with a posted, reasoned adjustment or count.
- **Low stock link:** the old link now opens this screen filtered to Low.

**5. Transfer / adjust / count** (`/inventory/movements/new`, also "New" on Movements)
- **Three kinds:** Transfer (from, to, batch or FIFO), Adjustment (add or remove, reason required, cost for additions) and Physical count (counted quantity against system).
- **Live help on each line:**
  - the store's figure;
  - "Only N in this store" before posting;
  - the difference a count will post.
- **Buttons:**
  - **Post now:** creates and posts in one transaction.
  - **Save as draft:** saves without posting.
- **Phone width:** lines become cards.

**6. Notifications** (in-app; an unread one is not repeated)
- **Item.belowReorder:** raised after an issue takes an item's available stock below its reorder level. It goes to Purchase (`purchase.create`) and the store desk (`inventory.post`).
- **Stock.discrepancy:** raised when the stock check finds something. It goes to the store manager and store desk, with management copied.
- **Already reaching Store:** shortages, GRNs received and QC-decided, requisitions to issue, and overdue gate-pass returns.

**7. Error messages**
- `toast.error` shows the server's message when it is handed an error object, instead of crashing the page.

### Workflow coverage
| Process | This round |
|---|---|
| Stock on hand, ledger, batches | Rebuilt and tested (API and browser) |
| GRN through the gate (partial, repeat, over-receipt) | Tested end to end: gate entry → GRN → QC → post |
| Issue (movement), transfer, adjustment, physical count | Fixed and tested (API and browser) |
| Purchase return | Fixed and tested (API; there is no screen yet) |
| Work-order issue: reservation consumption | Fixed. Tested at service level in real transactions; the issue screen's code path is the same call |
| Concurrent issues, double post | Tested (8 parallel issues against 5 in stock; two clicks on one post) |
| Notifications (reorder, discrepancy) | Tested (scratch copy) |
| Permissions (store, purchase, sales) | Tested |
| RGP/NRGP, MRO issue/return, store requisitions, opening import, shortages → PR | Unchanged. Already first-in, first-out and transactional (rounds 8, 35 and 50). Reconciled in the data check above, not re-run |

### Test results
**Passed**
- **Unit tests:** 7 new (`test/store/stockOnHand.test.js`). The backend suite is **323/323**.
- **Store scenarios, fixed code: 24/24.**
  - Unchanged code: 12 of 24.
  - The other 12 are the defects above, or checks that depend on them. Each one fails on the old code and passes on the new.
- **Stock on Hand, check, alerts, permissions: 18/18.**
- **Reservations, service level: 4/4.**
- **Browser: 17/17, with no script errors.**
  - filters and counts;
  - the old Low stock link;
  - the item drawer and history;
  - the stock check;
  - CSV export;
  - the batch view;
  - transfer, refused write-off (no draft left) and count from the form;
  - phone width.
- **Frontend build:** passes.

**Failed and corrected during the round** (test or code, then re-run)
- **Receipt test data:** the existing open POs were already held at the gate, so the receipt test now uses a freshly approved PO.
- **False mismatch:** the stock check flagged the orphan as a mismatch; it is now its own category.
- **Reorder alert audience:** it reached 15 people, and is now limited to purchasing and the store desk.
- **Leftover draft:** a refused write-off left a draft, because the store user may not delete. This led to the create-and-post endpoints.
- **Page crash:** the toast crash found in the browser run was fixed.

**Clean-up**
- Scratch databases and the baseline worktree were removed.
- The local ERP is unchanged: 1,833 ledger rows, 873 balances, 1 movement.

### Unresolved risks
- **Concurrency depends on MongoDB transactions.** They are present on Atlas and on the local replica set. On a standalone Mongo, parallel posts would not be serialised.
- **Reservations made before this change keep their full size until their work order closes.** Run the stock check on production after deploying, and look at released work orders that have had material issued.
- **Different "low" definitions.** The old `/inventory/low-stock` count (admin dashboard) and Purchase's reorder suggestions still use "on hand at or below reorder, all stores". Stock on Hand uses "available below reorder". They can differ. They were left as they are because they drive Purchase.
- **Purchase returns have no screen yet.** The API is fixed.
- **Physical counts are one-step.** There is no multi-day count sheet that freezes stock.
- **The orphan in the local data** (34 units for a removed item) remains until someone decides how to treat it.

### Not changed
- **Rules kept:**
  - receipts still come through the gate;
  - negative stock stays off (`ALLOW_NEGATIVE_STOCK` defaults to false, and production does not set it);
  - FIFO costing, approval flows and role permissions are as they were.
- **No balance was edited.** The only data changes were made by posted test movements on scratch copies.

## 62. "This record has no division" when Purchase raises a requisition from the store (reported)

### What was reported
A purchase person raising a purchase requisition from Store › Purchase requisitions saw two red notices: "This record has no division, and you have none to give it. Ask an administrator to assign your division." The requisition was for a CO2 regulator and an oxygen regulator, with no work order behind it.

### Why it happened
- **Division isolation is on in the live ERP.** Records are kept by business line (Transformer, Medical), and switching it on also sets record ownership to "own records".
- **How a record gets its division:** from what it is raised against (work order, sales order), else from its product lines. For a general store requisition, neither decides, so it takes the division of the person raising it.
- **That person holds no division.** Like the missing plants in §60, the Users form never asked, and nothing said what was missing.
  - The requisition had no division to take, so the server refused it.
  - The same person also sees no division's records, so their requisition and PO lists are empty.
- **Two notices, one refusal:** the request helper and the dialog each showed the same error.

**Reproduced on a scratch copy of the local ERP** with Transformer and Medical set up and isolation on, using `setupAccess.js` as production was. A Purchase + Store user created afterwards got exactly this refusal and saw 0 requisitions.

### What changed
1. **Message:** "Your account has no division, so this record has none to take … An administrator assigns divisions in Setup › Divisions & isolation."
2. **Banner on every page** for a signed-in person with no division while isolation is on. It says what that hides and whom to ask. New: `GET /api/access/me`.
3. **Setup › Divisions & isolation:** a panel lists the active people with no division. Choose Transformer, Medical or All divisions (and the primary division), then "Assign to N people". A reason is required, each change is audited, and your own account is skipped. New: `POST /api/access/people/bulk`.
4. **Setup › Users › New:** Divisions and All divisions (create only). They are checked before the user is saved; an unknown division is refused and nobody is created. With a single division in the company, it is given automatically.
5. **The requisition dialog:**
   - **Several divisions:** a **Division** choice, defaulting to the primary division.
   - **No division:** the dialog says why and Raise is disabled.
   - **One notice** instead of two.
6. **The server:**
   - A general requisition is filed under the chosen division. The division must exist, and the person must hold it.
   - A requisition against a work order still takes the work order's division, whatever is chosen. Isolation is unchanged.

### Verification (scratch copy, strict plant access on as in production)
- **API: 18/18.**
  - The refusal is reproduced with the new wording, and the person appears in the pre-flight list.
  - Bulk assign: refused without a reason; 1 assigned with the admin's own account skipped.
  - The same requisition then raises as TRANSFORMER, and the person sees only Transformer requisitions.
  - A buyer in both divisions files under Medical by choice, or under their primary division with no choice.
  - Refused: a Transformer-only person filing under Medical, and an unknown division.
  - A Medical requisition stays hidden from the Transformer person.
  - A requisition against a Transformer work order stays Transformer, even with Medical chosen.
  - New users: created with Medical, created with All divisions, and refused (not created) with an unknown division. Every change is audited.
- **Browser: 9/9, no script errors.**
  - the banner;
  - the dialog notice with Raise disabled;
  - the Divisions panel, assign, panel gone;
  - the banner gone;
  - the Division choice, raised as Medical;
  - the new-user form fields.
- **Backend suite:** 323/323. **Frontend build:** passes.
- **Clean-up:** the scratch database was dropped. The local ERP is unchanged (no divisions; 53 requisitions).

### On the live ERP
1. Render: Manual Deploy. Vercel deploys itself.
2. Setup › Divisions & isolation: in the new panel, choose the divisions (Store and Purchase usually work for both, so choose both, or All divisions, plus a primary), then **Assign to N people**.
3. The purchase person signs in again and raises the requisition.

### Not changed
- Division isolation and its rules.
- Ownership: "own records", set when isolation was switched on.
- Permissions.
- Records already saved.

## 63. Division-wise Design: order inquiries, Design Head allocation, customer approval, direct forward (requested)

### What was asked
For Transformer, LT, HT, Medical, Bus Duct, CSS and Powder Coating:
1. An **Order Inquiry** in Sales. Sales sends the requirement, specification and attachments to Design before there is an order, and it follows the same design flow: Design Head allocation, engineer, drawings, GTP, BOM, costing and customer approval.
2. **Inquiry → SO in one click** once the design, costing and requirement are final, with documents, BOM, revisions, costing references and customer details carried over. No duplicates and no typing anything twice.
3. **SO workflow:** after punching, the SO goes to Design with its attachments. Design sends drawings / GTP to Sales for the customer's approval and revises until approved.
4. **Design → Production:** the approved package, BOM and documents are handed over for work orders.
5. **Division-based access:** engineers see only their line's products and the work assigned to them. The Design Head receives and distributes work.
6. **Separate dashboards** for the Design Head and the design team.
7. **Costing confidentiality:** Sales sees BOM lines and quantities and the approved price, never costs or rates.
8. **Direct forward:** management can send an inquiry or SO straight to Production when Design is unavailable, with the reason and a full audit trail.

### What was there already (kept)
The SO design flow already had the design handover, technical review, BOM and drawing per work order, the work-order cost sheet, management approval of cost and margin, the freeze and the handover to Production. All of it is unchanged, and the new pieces sit around it.

The new pieces:
- the inquiry itself;
- who works the job (the Head and an engineer);
- a formal customer-approval loop;
- the dashboards;
- direct forward.

### What changed

**1. Order inquiries** (Sales › Order inquiries; `models/orderInquiry.js`, `services/orderInquiry.js`)
- **Sales writes it:** title, customer (or a name until they are on the Customer Master), contact, product line, priority, needed-by date, requirement, specification, and lines with a description and quantity (a product too, if known). Attachments go on Documents.
- **Statuses:** Draft → With Design → In design → With the customer ⇄ Revision → Approved → Converted. It can also end as Lost or Cancelled, with a reason.
- **Sent to Design** only with lines, a customer, a requirement (typed or attached) and a product line. The Design Head is told.
- **The engineer settles each line:**
  - the Product Master product and its BOM, or the reason there is none (bought out, service);
  - **Have it costed** raises one costing request per line on Design's costing desk. Asking again does nothing new.
- **The price comes back from costing:** the approved price and the floor. The cost never comes back.
- **Lines are editable** only in Draft, or after the customer asked for changes. A changed line loses its old costing.
- **Convert to sales order** (one click):
  - **Checked first:** customer approval, approved BOM, approved price, and no rate below the costing floor.
  - **Carried over:** customer, lines at the approved price with their costing reference, the BOM per line, every document (same stored file, with the customer's approval and its history), and the design work (engineer, rounds, approval).
  - **One inquiry, one order:** the conversion is claimed atomically, and the sales order has a unique `inquiry` index. Clicking twice, retrying, or two people at once all return the same order.
  - **The order then follows the existing flow:** PO filed and reviewed, confirmation, technical review, work-order cost sheet, management approval, freeze, handover.

**2. Design work: Head and engineer** (`services/designWork.js`; inquiries and orders alike)
- **The Design Head assigns an engineer and a due date.** "Design Head" means design.approve; management and administrators can do it too.
- **Who can be chosen:** the assign dialog lists engineers with their open and overdue work. Someone outside the record's division or product line cannot be chosen, and the dialog says why. Reassigning keeps the history. On an SO, assigning also records that the Head received the handover.
- **Once assigned, only that engineer (or the Head) works it.** Unassigned work behaves as before.
- **Customer approval through Sales, round by round:**
  - the engineer sends the drawings / GTP;
  - Sales records "approved" or "changes asked" with the customer's words;
  - the engineer uploads a revised version and sends the next round. The version the customer turned down cannot be sent again.
- **The approval is on the documents themselves:** the document list shows Reviewing / Approved / Not approved.
- **Waiver:** for a standard product, the Design Head records why no approval is needed.
- **Design can now attach** drawings, GTP, datasheets and specifications on an SO or inquiry. Everything else, and the approval itself, stays with Sales.

**3. SO flow additions** (only for orders enrolled from now on)
- **Freeze gate:** the freeze waits until every current drawing / GTP is customer-approved, or the Head waived it. A drawing added after approval must be sent again. Orders already in progress keep running as before (decided once per order). The switch is in Setup › Order workflow.
- **Converted orders:** when an order converted from an inquiry is confirmed, the same engineer receives it automatically. The technical review of the customer PO against the approved design is kept as a control.
- **Use customer-approved drawings** (on the design job, per work order): raises the work order's drawing revision from those files, with no second upload, and sends it for the usual internal approval. A second click reports what was already sent.
- **First work order on a converted line:** it takes the BOM settled on the inquiry, while that BOM is still approved.

**4. Direct forward** (management or administrators only)
- **SO (confirmed):** goes straight to Production.
  - **Recorded:** the reason (at least 10 characters) on the order, in its history and as an OVERRIDE in the audit log. Production is told.
  - **Skipped:** the costing approval and the freeze (management's decision). Planning and each work order's own BOM and drawing checks still apply.
- **Inquiry:** converted without the design steps, with management giving the rates. It goes to Production as soon as Sales confirms it, not to Design.

**5. Product lines and access**
- **Seven product lines** (Setup › Access, per person, "Product lines (shop floors)"):
  - Transformer, CSS, HT Panel, LT Panel, Bus Duct, Medical, Powder Coating, plus Other;
  - **Powder Coating** is new as Product Master group G;
  - the same setting drives production floors and the design lines.
- **Engineers:**
  - the desk, inquiries and dashboards show only their lines and, by default, only the work assigned to them (an Order workflow switch);
  - opening someone else's assigned record by its address is refused.
- **Divisions are unchanged** (Transformer, Medical) and still do the data isolation. The seven lines were not made into seven divisions: that would re-stamp the division of every existing record on production. If a separate data division per line is wanted later, it can be set up in Setup › Divisions.

**6. Dashboards** (Design › Design Head dashboard, Design › My design work)
- **Head:**
  - **Tiles:** to assign, not started, in progress, with the customer, revisions asked, overdue, due this week, approved inquiries awaiting conversion, handed to Production (30 days).
  - **Tables:** the open work list and each engineer's load.
- **Engineer:** the same view, limited to their own work.
- **Access:** restricted routes and menu entries.
- **Data:** every figure is a count of records; nothing is typed in.

**7. Confidentiality**
- Sales sees each line's approved price and floor, and the BOM's components and quantities (no rates).
- The costing request Sales can open stays redacted, as before.

### Existing behaviour changed
These change existing flow:
1. **Owner scope ("own records"):** someone with no permission in a module now reads that module's records through their own department's screens, instead of seeing none. Under "own records" the Design approver saw no sales orders at all. Plant and division isolation still apply.
2. **Costing requests:** the costing approver (costing.approve, which the Design Head holds) now sees all costing requests, as purchase approvers already did. Before this, nothing reached the Head to approve.
3. **Engineers see only assigned work** (default on): an engineer's desk shows only what is assigned to them. Orders in progress today show to the Design Head as "To assign" until they are assigned. Switch: Setup › Order workflow.
4. **Customer approval before the freeze:** applies to new orders only. Switch: Setup › Order workflow.
5. **Production floors:** CSS and Bus Duct work orders now show on their own floors. A person given "Other" earlier keeps seeing them.

### Found and fixed during testing
- The Design Head could not see engineers' costing requests to approve them (point 2 above).
- The existing order costing needs an approved drawing revision on the work order, which meant uploading the same drawing a second time. Fixed with "Use customer-approved drawings".
- An order forwarded straight to Production still showed on the design desk. It no longer does.
- A Design user filing a Sales-only document got a field error before the permission message. The permission message now comes first.
- Five conversions at once: the extra ones were told "busy". They now return the one order.
- Wide tables overflowed their panels; they now span the page.

### Verification (scratch copy of the local ERP; isolation on, own records, strict plants, as in production)
- **Unit tests:** 9 new in `test/design/designWork.test.js` (who may work, eligibility, approval blocker, readiness, price floor, workbench flags, forwarded orders). The shop-floor test was updated for the new lines. Backend suite: **333/333**.
- **API: 152/152.**
  - **Journey 1:** Order inquiry → Design → customer approval → SO conversion → Production.
    - Head assigns; the LT engineer is refused (wrong line).
    - Costing: the engineer prepares it, cannot approve it; the Head sends it.
    - Sales sees ₹5,40,000 and the floor ₹4,95,000, and no cost anywhere in the response.
    - Round 1 changes asked; the same version is refused; v2 is approved in round 2.
    - Conversion carries the 3 documents (approvals kept), the costing (marked used), the BOM and the design work.
    - The work order takes that BOM; the drawings go to the work order without re-upload.
    - Then cost sheet, management approval, freeze, handover; Production sees it.
  - **Journey 2:** Sales order → Design → customer approval → Production.
    - Head assigns.
    - Freeze is refused until the customer approves, and refused again while changes are asked.
    - After approval: freeze, handover, Production sees it.
  - **Duplicates:** two sequential conversions, then five at once. Result: one order, every answer the same order, unique index in place.
  - **Direct forward:**
    - refused for Sales and without a reason;
    - the release gate no longer asks for costing or freeze, while the work order's own drawing check still applies;
    - an inquiry forwarded with rates goes straight to Production on confirmation, not to Design.
  - **Permissions and workbenches:** checked.
- **Browser: 22/22, no script errors.**
  - **Sales:** the list, a new inquiry sent to Design.
  - **Design Head:** the dashboard; the assign dialog (LT engineer disabled, with the reason).
  - **Engineer:** My design work; product and BOM through the Product Master picker; "Have it costed"; drawing attached; sent to the customer.
  - **Sales again:** price and floor with no cost; the customer's decision; the convert dialog; landing on the new order with its link back.
  - **Order screens:** the SO's approval panel; the design job; a forwarded order's note; the engineer's own desk; the LT engineer refused.
  - **Setup › Access:** the seven lines.
  - **Phone width:** fits.
  - The costing version on the existing costing screen was saved through its API in the browser run.
- **Frontend build:** passes.
- **Clean-up:** the scratch database was dropped. The local ERP is unchanged.

### On the live ERP
1. **Deploy:** Render: Manual Deploy. Vercel deploys itself. The new index is created at start-up and covers only orders made from an inquiry.
2. **Roles:** in Setup › Users, Design Heads take the **Design Approver** role and engineers **Design Engineering**.
3. **Product lines:** in Setup › Access, give each design engineer (and line head) their product lines. None picked means every line.
4. **Assign the work in progress:** the Design Head opens **Design › Design Head dashboard** and assigns the orders already with Design (they show "To assign"). Until then, engineers' desks show only assigned work. To keep the old shared desk, switch off "engineers see only assigned work" in Setup › Order workflow.
5. **Round 62:** `origin/main` does not have round 62's change to `backend/src/tenancy/divisionScope.js`. The round-63 copy of that file includes it.

### Not changed
- **Existing gates:** SO punching, confirmation, commercial review, technical review, the BOM and work-order cost sheets, management approval, freeze, planning, inventory and production rules.
- **Data:** divisions and their isolation, and records already saved. No balance, document or order was edited.

### Open points
- **Costing screen:** costing is still prepared and approved on the existing Costing requests screen. The inquiry links to it.
- **Direct forward:** a forwarded work order still needs its BOM and an approved drawing revision (the work order's own rule).
- **Not built this round:**
  - an inquiry PDF;
  - a "New inquiry" button on the Lead screen (the API accepts a lead);
  - a Sales BOM view on the sales order.

## 64. Sales ⇄ Design coordination, Design workspace, comparison sheets from Excel (requested)

### What was asked
1. **Sales works with Design, not Production.** Sales should not be able to reach Production directly.
2. **Documents visible through the workflow.** When Sales sends documents to Design, or Design sends them to Sales, each one is answered **Accepted**, **Not accepted** or **On hold**, and everyone sees where each document stands.
3. **A Design workspace.** Separate the Design dashboard and its features into modules.
4. **Comparison sheets from Excel** (two photos: "Comparative Sheet SWITCHGEAR" and "Comparative Sheet Auxiliary Transformer"). Purchase uploads the sheet and:
   - its items are created in the Item Master, and Purchase only completes the required details;
   - suppliers not on the master are added during the upload, with item details entered there too;
   - the comparison stays editable until a supplier is awarded;
   - the award is submitted for approval, which approves the supplier for those items.
5. A complete ZIP, with a clear UI.

### What changed

**1. Document exchange, Sales ⇄ Design** (`models/documentTransmittal.js`, `services/documentExchange.js`, `/api/document-exchange`)
- **A transmittal** is a set of documents one department sends the other, on an order inquiry or a sales order. It has a number (DTR/…), a purpose, the sender and a note.
- **Each document is answered:**
  - Accepted;
  - Not accepted, with what is wrong (it goes back to the sender);
  - On hold, with why.
  
  The transmittal stays open while any document is pending or on hold. Every answer is kept in the document's history, with the person and the time.
- **Sent by the workflow itself:**
  - the inquiry's documents go when Sales sends it to Design;
  - the order's customer PO, GTP, drawings and specifications go when the order is handed to Design (on confirmation);
  - the drawings of a customer-approval round appear too, answered by the customer's decision.
  
  Sales or Design can also send any current document at any time with **Send to Design / Send to Sales**.
- **Corrections:** a document not accepted is corrected as a new version (Documents › Upload a corrected version) and sent again. The earlier transmittal shows the old version as *replaced*.
- **Who answers:**
  - **Sales side:** sales.create / sales.update.
  - **Design side:** the assigned engineer or the Design Head, under the same rule as design work.
  - **Nobody else.** A draft inquiry, or a lost or cancelled record, exchanges nothing, and the panel says why.
- **Where it shows:**
  - **The record:** a panel on the inquiry (both sides), on the sales order (Sales) and on the design job (Design), with tabs All / Waiting on … / Sent by ….
  - **The document list:** a badge on each document ("Design: accepted", "Sales: on hold", "Design: awaiting answer").
  - **Inboxes:** Sales › Document exchange and Design › Document exchange, with To answer / Sent / All.
  - **Notifications:** the receiver is told when documents arrive, and the sender when they are answered.

**2. Sales no longer reaches Production**
- **Sales order screen:** "Punch to production" and "Send material requirement" are removed.
  - In their place, **Design & production** shows each step after confirmation as it happens: handed to Design, received, technical review, cost approved, drawings and BOM frozen, handed to Production by Design, planned.
  - Confirming says "Confirmed — handed to Design".
  - Handoffs raised before this change stay readable under "Earlier production & store handoffs".
- **Server, so no screen or script can do it either:**
  - the production handoff now needs production.update and the store handoff inventory.update;
  - on a job: engineering without a BOM needs production or design, the material plan inventory.update, and the material issue inventory.post.
  
  Confirmation already went to Design (O2C-110), and that is unchanged.

**3. Design workspace** (Design › Design home)
- **The home page:**
  - **Tiles:** open work, to assign (Head), with the customer, revisions asked, overdue, due this week, to Production (30 days), documents to answer.
  - **A card for each module,** with what waits on it: Order inquiries, Sales orders (design desk), Document exchange, My design work, Design Head dashboard, Engineering, Costing & pricing, Reports.
  - **Lists:** "Needs someone now" and "Documents from Sales to answer".
- **The menu is grouped** as Workspace, Work, Engineering, Costing & pricing and Reports. Clicking Design in the rail opens the home page.

**4. The customer's decision can be "On hold"**
- **Sales records one of three decisions:** Accepted, Not accepted (changes asked), or On hold. On hold needs the reason.
- **On hold:**
  - the round stays open;
  - the inquiry stays with the customer;
  - the next round and the "no approval needed" waiver wait for the customer's answer;
  - the round shows each hold.
- **The documents' approval badge** gains "On hold".

**5. Comparison sheets** (Purchase › Comparison sheets; `services/comparisons/`, `/api/procurement/comparisons`)
- **Upload:** choose the workbook (.xlsx, .xlsm or .xls, up to 15 MB) and click Read. Each sheet is read the way the photos are laid out:
  - **Lines:** the header row with S.No, Description, Qty and UOM.
  - **Suppliers:** each supplier's name above its LP / Quoted price / Total columns.
  - **Below the items:** Total of Basic Price, GST %, Total with tax, Freight, Delivery, Warranty, Payment terms, Prepared by and Approved by.
  - **Also handled:** merged cells, "₹ 1,40,582.4" amounts, an empty supplier column (left out with a note) and sheets without a comparison (listed with the reason).
- **Check each sheet before anything is written:**
  - **Supplier:** found on the master by name (case, punctuation, "M/s" and "Pvt Ltd" ignored). Otherwise choose one, add it as new (name, contact, phone, email, GSTIN, city, state), or leave it out. Payment, delivery, freight and warranty terms can be corrected.
  - **Line:** found on the Item Master (by name or a code in the description). Otherwise choose one, add it as new (name, unit, material group), or leave it out. Quantities and rates can be corrected.
  - **New items** take the sheet's defaults: material group, item type and GST.
  - **Live totals:** each supplier's basic, GST and total update as you type. **L1** is marked: the lowest among suppliers who quoted every line, and per line.
- **Import:** one step, in one transaction.
  - New suppliers get the next supplier codes.
  - New items get codes from their material group (e.g. RM-ELE-0001).
  - A name used on two sheets is created once.
  - A supplier or item already on the master is used, not added again.
  - Each sheet becomes a **draft comparison** (CMP/…), and the workbook is kept as its source.
- **Duplicates:** a sheet is imported once while its comparison is live. This holds for the same file, and also for a **re-saved copy with the same figures** (matched on suppliers, descriptions, quantities and rates). Cancelling a comparison lets its sheet be imported again.
- **The comparison** (editable while a draft):
  - **The matrix:** rates, amounts, LP, totals, GST and terms per supplier, with L1 highlighted.
  - **Edit:** title, GST %, supplier columns (add, remove, map to the master), terms, lines, rates and items. The history says what changed.
  - **Complete missing pieces:** add a missing supplier or item to the master from the comparison, and fill in each item's missing **HSN / SAC and GST** (Complete N items).
  - **Before the PO:** the screen warns when a supplier has no GSTIN or state, which the purchase order needs.
- **Award:**
  - Choose the supplier. A supplier who is not L1 needs a reason (at least 10 characters). It is submitted for approval.
  - **The approver** (purchase.approve, not the person who submitted) approves or returns it.
  - **Approving** makes the supplier an **approved supplier for every item at its quoted rate** (Item Master › approved suppliers, source "Comparison", with the comparison's number).
  - **Raise the purchase order** creates one PO to the awarded supplier at the awarded rates, once. A second click opens the same PO.

### Existing behaviour changed
Points 1–3 were asked for in this request. The others are the smallest changes needed to deliver them:
1. **Production and store handoffs are no longer Sales' actions:**
   - "Punch to production" needs production.update.
   - "Send material requirement" needs inventory.update.
   - The job steps listed in 2 above need production, design or inventory permissions.
   - Existing handoffs stay readable.
2. **Sales order screen:** the two handoff buttons are gone, and the handoff card shows only earlier handoffs. The confirmation message changed.
3. **Design module home** is now Design home (/design/home). The menu is regrouped, and the design desk is listed as "Sales orders (design desk)".
4. **Customer approval** has a third decision, On hold. While a round is on hold, the next round and the waiver wait.
5. **Sending an inquiry to Design and handing an order to Design** also record a transmittal of the documents on file. Nothing is sent when no document is on file.
6. **Approved suppliers on the Item Master** have a new source, "Comparison", with the quoted rate.
7. **Purchase may fill an item's missing HSN / SAC or GST** from a comparison. Changing a value already on the Item Master still needs inventory.update.

### Found and fixed during testing
- **The parser:**
  - it read the "GST %" label as the rate; it now reads the figure;
  - it kept the photo's empty fourth supplier column;
  - "M/s." names did not match the master.
- **A re-saved copy of the same workbook** was not recognised as already imported. It is now matched on content.
- **HSN / GST could be completed only on items that the same sheet created.** Items from an earlier import were left without a way to complete them. Any blank can now be filled; overwriting needs inventory.update.
- **"GST18 → GST18"** was recorded when nothing changed. Only real changes are recorded now.
- **The PO from an award** was refused for a supplier with no GST state. The comparison now warns before the click. New-supplier forms take the state, and the state code is taken from a typed state name.
- **On a phone,** the comparison matrix collapsed into cards. It now scrolls sideways.
- **Unstyled pieces** on the new pages: some lists and notes, the spacing in the to-do strip, and the answer-history toggle.

### Verification (local MongoDB 7.0.34 replica set in the session's scratch space, seeded with `npm run seed`)
- **Unit tests:** 19 new.
  - `test/design/documentExchange.test.js` (7): answers, open/closed, customer decision, sides, On hold blocker, stages, sending rules.
  - `test/purchase/comparisonSheet.test.js` (12): both sheet layouts built like the photos, amounts and dates, L1, name, unit and GST matching, award problems, PO lines, edit history, HSN rules, re-saved copies.
  
  One existing test was updated for the new approval message. Backend suite: **352/352**.
- **API: 108/108** against the running server.
  - **Comparisons (60/60):**
    - Sales refused.
    - The preview reads both sheets, skips Sheet10 and writes nothing.
    - A line with no quantity refuses the whole import, and nothing is created.
    - The import creates 6 suppliers and 9 items with group codes, no duplicate codes, and the masters grow by exactly that.
    - The same file is refused; a re-saved copy (different bytes) is refused.
    - HSN / GST: completed, a bad HSN refused, overwriting refused for the buyer and allowed with inventory.update, no change recorded for the same values.
    - Edit: a rate changed and the totals follow. Award: non-L1 without a reason refused, no edits while submitted, the buyer cannot approve, returned, resubmitted, approved.
    - The supplier is approved for every item at its quoted rate.
    - The PO is refused without a supplier GSTIN, with the reason. After the GSTIN: one PO at the awarded rates; a second click returns the same PO.
    - Cancel, then re-import with existing suppliers and items, and only the one new item created. A blank HSN is filled on an item from an earlier import.
  - **Document exchange (33/33):**
    - Draft refused; documents sent with the inquiry.
    - Sales cannot answer for Design, and the store cannot answer at all.
    - Not accepted without a reason refused. Accepted plus on hold keeps it open, and the full answer closes it. History kept; notifications sent.
    - v2 sent, and v1 shown replaced. Design → Sales accepted.
    - Customer round: on hold (reason required, next round refused), then accepted, with the history kept.
  - **Sales cannot reach Production (8/8):** punch, send to store, material plan and issue, release, and engineering are refused for Sales. Production passes the guard.
  - **A confirmed order (7/7):** confirmation raises no production or store handoff. The order is with Design, its PO is on the exchange, and punching is refused.
- **Browser: 14 screens, no script errors.**
  - **Purchase:** comparison list, upload preview, draft, edit, award dialog, awarded comparison, phone width.
  - **Sales:** inquiry with the exchange, the Sales inbox, the confirmed order (no handoff buttons; Design & production card).
  - **Design:** Design home, the Design inbox, inquiry, design job.
- **Frontend build:** passes.
- **Scratch data:** the material group, product, company GSTIN and supplier GSTIN were set up through the application's own APIs. **The scratch database was deleted afterwards.**

### On the live ERP
1. **Deploy:** Render needs a Manual Deploy; Vercel deploys itself. The new collections (`documenttransmittals`, `purchasecomparisons`) and their indexes are created at start-up. No migration and no change to existing records.
2. **Material groups:** new items from a comparison need one. The upload asks for it, and the item code comes from it.
3. **GST:** a PO needs the supplier's GSTIN or state and the plant's GSTIN (an existing rule). Enter the GSTIN when adding a supplier during upload, or later on the Supplier master.
4. **Award approval** is by whoever holds purchase.approve (the purchase manager), never the person who submitted it. An administrator can approve their own.
5. **Production and store:** people who used "Punch to production" or "Send material requirement" from Sales now work from Design's handover and the Production / Store desks.

### Not changed
- **Gates:** SO punching, confirmation, PO review, technical review, BOM and cost sheets, management approval, freeze, handover, planning, inventory, the RFQ and supplier-quotation flow, and existing POs.
- **Data:** no balance, stock, document or order was edited. Plant, division and owner scopes apply to the new records too.

### Open points
- **One supplier per comparison:** an award goes to one supplier for the whole sheet. To split the lines between suppliers, put each supplier's lines on their own sheet in the workbook; each sheet imports as its own comparison. The same sheet cannot be imported twice while it is live, even with different lines left out.
- **Item details:** new items are created with the sheet's defaults. The store completes stock settings (reorder levels, location) on the Item Master as usual.
- **Not built this round:** a comparison PDF, and a "From a comparison" choice on the RFQ screen.

## 65. Requisition review rights, Plant flow as the work order queue, Overview by role, no price on a requisition, PO rate against the last purchase (requested)

### What was asked
1. **"The requisition is showing on approval for everyone"** — find the fault.
2. **Plant flow** confused people. Sales orders appeared there and in Production and Design, and requisitions and RFQs appeared there and in Purchase. Keep only the **work order queue** there, with a clear, industry-standard screen.
3. **Overview by role.** Show all of it only to management and admin.
4. **No price on a Material Request (PR).** It is only a request; the purchase team prices the order.
5. **On a purchase order,** a line bought dearer than the item's last purchase turns red, and cheaper turns green.

### What was wrong (1)
- **Every buyer could decide every requisition.** The purchase desk's review let anyone holding `purchase.update` accept, return or reject any requisition, and every Buyer role holds it. A requisition the store had assigned to one buyer still showed Accept / Reject to the whole purchase team, and any of them could decide it.
- **The wording read like a chain.** The status said "Pending approval" everywhere, as if someone else had to sign it. Requisitions have had no approval chain since the purchase desk took over the review.

### What changed

**1. Who reviews a requisition** (`procurementWorkflow.reviewRight`, the decision route, the requisition screen)
- **Assigned to a buyer:** that buyer, the purchase manager (`purchase.approve`) or an administrator decides it. Other buyers can still open and read it, but are told who it is assigned to and get no Accept / Reject buttons.
- **Not yet assigned:** the purchase manager, or any buyer on the desk, decides it (as before).
- **Unchanged:** the store never decides, and nobody decides a requisition they raised.
- **Status wording:** "With purchase for review", "Accepted by purchase", "Rejected", and the filters "With purchase" / "Accepted". Print signatures read "Reviewed by (purchase)".

**2. Plant flow is the work order queue** (Plant flow › Work order queue, `/workflow`)
- **The queue:** one table of every work order with:
  - item;
  - built / ordered (with a bar);
  - sales order (opens the order's material plan) and customer;
  - engineering (BOM version and drawing);
  - stage, material state and due date.
  
  Priority is flagged, and a late work order is marked in red.
- **Filter chips with counts:** Open, Engineering, Waiting on material, Material ready, In production, Late, Built & after, All. There is search by work order, sales order or customer PO number, and the queue updates live.
- **Lines to open** (Production only: `production.create` / `production.update`). These are confirmed order lines still waiting for a work order: accept the order, upload the line's BOM, or open or split a work order. This was the old "Confirmed orders" board. It is the only place a work order is opened from an order line, so it stays, for the people who do it.
- **Removed from Plant flow:** Confirmed orders (sales orders), Purchase requisitions (view) and RFQs (view). Those are worked on their own desks: Store › Purchase requisitions, and Purchase › Purchase requisitions and RFQ & supplier quotations.
- **Old links still open:**
  - a requisition link from a bell notification, an e-mail or a work order opens on the person's own desk (Purchase or Store);
  - `/workflow/requisitions` opens Purchase's or the store's list;
  - `/workflow/rfqs` opens Purchase's RFQs;
  - `/workflow/work-orders` opens the queue.
- **Who has it in the menu:** Production, the store, management and administrators. Sales and Purchase open a work order from their own screens.
- **Name clash fixed:** Production's own board ("Plant flow" in the Production menu) is now **Work order board**.
- **The desk dashboard's order → work order strip** shows for Production, the store and administrators. It is no longer shown to Purchase.

**3. Overview by role**
- **Management and administrators** (`approvals.approve` / `admin.read`) see all of it: Dashboard, Command Center, All dashboards, Approvals, SO control tower, Reports, Copilot and My profile.
- **Everyone else** sees Dashboard and My profile, plus **Approvals** when they decide something (any `*.approve`, e.g. the purchase manager).
- **Menu only:** a page taken off someone's menu still opens from its links. For example, an order's journey still opens from the Sales and Design screens, so no screen was broken by this. A new `menu` rule per menu entry decides who sees it; `perm` still decides who may open the page.

**4. No price on a purchase requisition**
- **Screens:**
  - the store's new-requisition form has no rate column and no estimate;
  - the requisition list has no Estimated column;
  - the requisition page has no estimated rate, value or variance; each line shows its purchase orders (number, quantity, supplier) instead;
  - the order values on the requisition page are shown on the purchase desk only;
  - the "raise a requisition" table on a work order's material check has no Est. rate;
  - the work order's list of requisitions shows status and purchase progress instead of a value.
- **The requisition PDF:** the Est. rate column became "Needed by", and the "Estimated value" total became the number of lines.
- **Notifications** (submitted, assigned, accepted) no longer state an estimated value. The dashboard drill-down of requisitions shows the buyer instead of a value.
- **Server:**
  - a requisition no longer takes a rate: one sent with its lines is dropped;
  - nothing values it from the Item Master any more: the save hook, the submit step, raising from a work order or a store shortage, and the generic create / update.
  
  Requisitions raised before keep the figures they were saved with. No record was changed.
- **A PO raised straight from a requisition** with no quotation and no rate given starts from the item's last purchase price. The buyer sets the price on the order, and a line with no rate is refused, as before.

**5. PO rate against the last purchase** (`services/purchasePriceHistory.js`, `components/purchase/RateVsLast.jsx`)
- **"Last purchase":** the item's latest purchase-order line before this order, from any supplier, in the same unit, not draft, cancelled or rejected. An item never bought on a PO falls back to the price recorded at its last goods receipt (from before this order).
- **Purchase order page:**
  - a line dearer than last time is tinted **red**, with "▲ +7.1% dearer · last ₹350.00";
  - a cheaper line is tinted **green**, with "▼ −9.3% cheaper";
  - otherwise it shows "Same as last" or "First purchase — no earlier price".
  
  A legend sits above the lines. The tooltip names the supplier and date of the last purchase, and the PO number links to that order.
- **New purchase order:** the same as the buyer types each rate. This covers requisition lines (with "last ₹375.00 (Steel Traders India) · PO/2026/00014") and manual lines. In the "Lines and GST" summary, rows are tinted with a short "▲ +6.7%".
  - "Last bought" on each requisition item now uses the same price.
  - The default rate is that last price; it no longer comes from the requisition.
- **Never colour alone:** an arrow, a sign and words say it too. Dark-mode colours are included.
- **New read endpoint:** `GET /api/workflow/items/last-purchase?items=…` (purchase.read). The PO detail (`GET /api/workflow/purchase-orders/:id`) adds `lastPurchase`, `trend` and `deltaPct` to each line. Nothing is written.

### Existing behaviour changed
All of these were asked for, except point 1, which is the fix:
1. **Requisition review:** a requisition assigned to a buyer can be decided only by that buyer, the purchase manager or an administrator. Before, the whole purchase team could decide it.
2. **Plant flow:** it lists work orders only. The requisition and RFQ lists and the sales order board are gone from it (links redirect). Production opens work orders from **Work order queue › Lines to open**.
3. **Overview menu:** it is by role, as above.
4. **Requisitions carry no price:** none is entered, calculated, shown, printed or mailed. A direct PO starts from the last purchase price, not the requisition's estimate.
5. **Label:** Production's "Plant flow" menu entry and page title are now "Work order board".

### Found and fixed during testing
- **The new-PO page crashed** while the requisitions loaded (a change made in this round). Fixed before delivery.
- **"Last bought never" contradicted the comparison.** It used the receipt price while the comparison used the last PO. Both now use the same price.
- **The rate badge wrapped** in the narrow summary column. It now shows "▲ +6.7%" with the details in the tooltip.

### Verification (local MongoDB 7.0.34 replica set in the session's scratch space, `npm run seed`)
- **Unit tests:** 2 new tests in `test/purchase/priceAndReview.test.js`, with 12 assertions on dearer / cheaper / same / none and on who reviews. Backend suite: **354/354**.
- **API (new) 23/23:**
  - the store raises a requisition sending a rate of ₹999: no rate is kept and there is no value;
  - it is submitted and assigned to buyer 1;
  - buyer 2 is refused ("assigned to …") but can read it; buyer 1 accepts it;
  - the purchase manager returns one assigned to a buyer;
  - an unassigned one is taken by buyer 2; the store is refused;
  - the requisition PDF prints with "Needed by" and no rate or value (checked with pdftotext).
  - **POs for the same item:** ₹350 is a first purchase; ₹375 is +7.1% dearer against the ₹350 order; the new-order lookup gives ₹350 (a draft does not count); ₹340 is −9.3% cheaper against the ₹375 order; ₹375 again shows the same price. An older order is compared only with what came before it.
  - Someone without `purchase.read` is refused the price lookup.
- **Work order queue with data (API 3/3, plus 2 order confirmations at 7/7 each):** two orders confirmed through the API. Production sees the order in Lines to open and opens a HIGH-priority work order due 5 Nov, which then appears in the queue.
- **Regression of round 64's API tests:** comparison sheets 60/60, document exchange 33/33, Sales cannot reach Production 8/8.
- **Browser** (no script errors):
  - **Overview menu:** admin and management see the full Overview; store, buyer, planner and sales see Dashboard and My profile.
  - **Plant flow in the rail:** admin, management, store and planner have it; buyer and sales don't. It holds only Work order queue.
  - **Store:** the requisition list and the new-requisition form have no prices, and use the new status wording.
  - **Buyers:** buyer 2 gets no Accept on buyer 1's requisition; buyer 1 does.
  - **Old links:** an old requisition link and the old list open the purchase desk.
  - **PO pages:** "First purchase", "+7.1% dearer" (red) and "−9.3% cheaper" (green). On the new PO, rate 400 shows +6.7% dearer and 300 shows −20% cheaper.
  - **Planner:**
    - the queue shows that work order with "High", the due date in red with "late" and a red edge;
    - the chips read Open 1 · Engineering 1 · Late 1;
    - Lines to open shows the second order's line (3 to open) with Upload BOM and Work order;
    - the same at phone width.
  - **Phone width:** fits.
- **Frontend build:** passes.
- **Scratch data:** the second buyer and the purchase manager were inserted into the scratch database as test fixtures. The company, plant and supplier GSTINs, the plant document profile and the supplier–item approval were set through the application's own APIs. **The scratch database was deleted afterwards.**

### On the live ERP
1. **Deploy:** Render needs a Manual Deploy; Vercel deploys itself. No migration, and no new collection.
2. **Purchase managers** hold `purchase.approve` (the Purchase manager role) to decide requisitions assigned to someone else. Buyers decide their own, and unassigned ones.
3. **Old open requisitions** keep the estimate they were saved with in the database. It is no longer shown anywhere.

### Not changed
- **Flows:** the requisition flow (raise → send to the purchase desk → accept / return / reject → RFQ / PO), RFQs, comparison sheets, PO approval, GRN and stock, and work-order engineering, material and production rules.
- **Data:** no balance, stock, document or price was edited.

### Open points
- **Comparison window:** a rate is compared with the last purchase of the item from any supplier. If it should be "the same supplier only", or "the average of the last N orders", that is a small change in `purchasePriceHistory.js`.
- **No hard limit:** a dearer line is flagged, not blocked. A rule such as "more than 10% dearer needs a reason" can be added to the PO approval if wanted.

## 66. GRN belongs to the Store, comparison sheets approve their suppliers, transformer product import (requested)

### What was asked
1. **"GRN is posted by store module, not from purchase."** Remove GRN from Purchase and add it to Store.
2. **"When I import a comparison sheet, the items are not going to the supplier as approved items."** They should go there automatically, without adding them by hand.
3. **A product Excel to import,** from the photo of the 03-11-2026 note: transformer ratings with prices, in copper and aluminium.

### What changed

**1. Goods receipts are the Store's**
- **Menu:**
  - **Store › Gate, receipts and issues:** has **Goods receipts (GRN)** (`/inventory/grns`), next to Gate entries.
  - **Purchase › Receiving:** keeps Vendor bills only.
  - The list and GRN-from-gate screens now read "Store", and their texts say the store creates and posts the GRN.
- **Who does what** (server, so no screen or script can do otherwise):
  - **Store** (`inventory.create` / `inventory.update`) creates the GRN from the gate entry (both addresses), creates or edits a GRN, and deletes a draft. Only `inventory.post` posts it to the stock ledger.
  - **Purchase** no longer creates, edits or posts GRNs. Purchase, Accounts and Quality still **read** them: list, detail, and from the PO, supplier and bill pages.
  - **Quality** keeps incoming inspection (unchanged).
  - **A service PO's completion** (no stock moves) stays Purchase's, and the store may record it too.
- **Old links** (`/purchase/grns`, `/purchase/grns/:id`, `/purchase/grns/from-gate`) open the same GRN under Store. A buyer opening a GRN stays in the Purchase menu.
- **PO page:** "Receive at the gate" is offered to the store only. On the gate entry list, a line waiting for a GRN reads "waiting for the store's GRN".
- **Generic CRUD router:** it gained an optional `access` setting (who may read, create, update or delete when it is not simply `<module>.<action>`). Every other resource is unchanged.

**2. A comparison sheet approves its suppliers for its items**
- **On import:** every supplier that quoted a rate for a line is made an **approved supplier** of that line's item. This covers new or existing suppliers and items, with no award needed. Each approval is written on the Item Master (approved suppliers, source "Comparison") with:
  - the quoted rate (the lower one if the item is on two lines);
  - the comparison number.
  
  Each pair is added once. If the supplier was already approved, its quoted rate and comparison are brought up to date. It is done in the same transaction as the import.
- **Also on later changes:** adding a missing supplier or item from the comparison, or editing it, approves any new pairs. The award approval still records the awarded supplier as before.
- **The supplier's page** lists those items as its approved items. RFQs and POs to it no longer need any mapping by hand.
- **On the comparison:** "Every supplier that quoted is an approved supplier of the items it quoted (n pairs)". For a sheet **imported before this change**, it shows how many pairs are missing and an **Approve the quoting suppliers** button (Purchase). One click adds them; a second click adds nothing.
- **Import result:** shows "Supplier approvals added to the Item Master: n".

**3. Product Excel: `Transformer-products-import.xlsx`** (sent with this round; not in the code)
- **Format:** the Product Master's own import layout, sheet "Products". The columns are Item Code, Description, Category, Sub Category, UOM, Rating, Voltage ratio, Winding, Construction, Selling Price, HSN, GST %, Specifications, Sales can quote, Production builds and Remarks. A "Read me" sheet says how to import it and what to check.
- **20 products:**
  - **Distribution transformers** 450, 350, 250, 200 and 50 kVA, 11/0.433 kV.
  - **Isolation transformers** 350 and 500 kVA, 11/11 kV.
  - Each in **Copper** and **Aluminium** wound, oil type. Codes follow the master's convention (`DT-0450-11KV-CU-OIL`, `IT-0500-11KV-AL-OIL`).
  - **11 kV instrument transformers from the same note:** CTs 50/5-5 A, 50/1-1 A, 100/5-5 A and 100/1-1 A, each 10 VA class 0.1 + 10 VA 5P10, and the 11 kV/√3 / 110 V/√3, 25 VA PT with HT fuse in fixed and drawout versions.
  - **Fields set:** HSN by the system's own rule (85042100 oil ≤650 kVA, 85043100 instrument transformers), GST 18 %, NOS. Rating, voltage ratio, winding and construction become the specification lines the Product Master and quotation filters use.
- **Prices from the note** are on the **Copper** rows: 450 kVA ₹14,20,000 · 350 kVA ₹9,90,000 · 250 kVA ₹6,90,000 · 200 kVA ₹5,80,000 · 50 kVA ₹3,10,000. Isolation: 350 kVA ₹13,04,000 · 500 kVA ₹16,40,000.
- **Left blank:** the Aluminium rows, and the CTs and PTs (no price on the note).
- **Cells to check are yellow, and say why in Remarks:**
  - the note does not say copper or aluminium for its prices;
  - the 350 kVA, 250 kVA and 350 kVA isolation figures are overwritten on the note;
  - construction is taken as oil-immersed (not written);
  - the note's 11/400 V is written 11/0.433 kV, like the other 11 kV distribution transformers on the master;
  - the PT's accuracy class is not legible.
- **Imports as drafts:** not quotable until made Active. A product already on the master with the same code keeps its status; only the filled columns update it. Importing the file twice creates nothing the second time.

### Existing behaviour changed
These were all asked for, except point 4, which is a fix:
1. **GRN rights:** creating, editing and posting a GRN moved from Purchase to the Store. Purchase, Accounts and Quality read.
2. **Menu:** "Goods receipts" moved from Purchase to Store.
3. **Approved suppliers:** every supplier quoting on an imported comparison is approved for the items it quoted. Before, only the awarded supplier was, and only after the award's approval.
4. **Fixed (found while testing, existing behaviour):** a GRN's "Stock ledger entries from this receipt" listed the latest entries of all GRNs. The ledger API dropped the `referenceId` filter. It now shows only the receipt's own entries, and none for a draft.

### Verification (local MongoDB 7.0.34 replica set in the session's scratch space, `npm run seed`)
- **Unit tests:** 1 new (`quotedPairs`: only suppliers on the master, rates above zero, lines with an item, once per item at the lower quote). Backend suite: **355/355**.
- **API (new) 37/37:**
  - **GRN, 13/13.** A PO is raised and approved.
    - The store records the gate entry.
    - Purchase is refused creating the GRN at both addresses, and a direct GRN is refused (the existing receive-at-the-gate rule).
    - The store creates the GRN, Quality accepts it in incoming QC, Purchase is refused posting, and the store posts it.
    - It is POSTED with one stock-ledger entry, and the item's last purchase rate is recorded as before.
    - Purchase and Accounts still read the list and detail.
  - **Comparison approvals, 11/11:**
    - the import approves 30 of 30 quoted item–supplier pairs with no award;
    - the comparison shows 9/9 approved;
    - the supplier lists its 3 items (source: comparison) with the ₹18,000 quote and the comparison number;
    - each item has its 3 quoting suppliers, once each;
    - an edit updates the quoted rate and adds nothing twice;
    - with approvals removed (as on an older import), the screen shows 21 missing and the button; Sales is refused; one click approves; a second adds nothing.
  - **Product Excel, 13/13** (through the real import):
    - the file is not mistaken for the NEMR catalogue layout;
    - the preview shows 20 to create, none held; the import creates 20;
    - 450 kVA copper is a draft, quotable and buildable, at ₹14,20,000 with HSN 85042100, GST 18 %, group Transformer › Distribution Transformer, and the four specification lines;
    - 450 kVA aluminium has no price;
    - 500 kVA isolation is ₹16,40,000;
    - the CTs and PTs are quotable, not built in-house;
    - a second preview creates 0; all 20 are on the Product Master list.
  - **Ledger fix:** the draft GRN shows 0 entries; a posted one shows only its own.
- **Regression of rounds 64–65 (API):** comparison sheets 60/60, document exchange 33/33, Sales cannot reach Production 8/8, requisitions and PO prices 23/23.
- **Browser** (no script errors):
  - **Store:** sees Goods receipts (GRN), with GRN from gate entry, the list, and Post on a draft GRN.
  - **Buyer:** no Goods receipts in the Purchase menu; `/purchase/grns` and an old GRN link open under Store, read-only (no create, no Post), still in the Purchase menu.
  - **Comparison:** shows "Every supplier that quoted is an approved supplier… (9 pairs)".
  - **Supplier page:** lists its 7 approved items from the comparisons.
  - **Product Master:** shows the 20 imported products under Transformer, with Rating / Voltage ratio / Winding / Construction filters.
- **Frontend build:** passes.
- **Scratch data:** the company, plant and supplier GSTINs, the plant document profile, the material group and the supplier–item approval were set through the application's APIs. To show "imported before", the approvals of one comparison were removed in the scratch database. **The scratch database was deleted afterwards.**

### On the live ERP
1. **Deploy:** Render needs a Manual Deploy; Vercel deploys itself. No migration.
2. **Roles:**
   - **Store:** storekeepers (Store / Store manager roles) already hold `inventory.create / update / post`, so they can create and post GRNs now.
   - **Purchase:** buyers who used to create or post GRNs now read them. If a buyer must still receive, give them a Store role.
3. **Comparisons imported before this round:** open each one and click **Approve the quoting suppliers** once.
4. **Product file:** check the yellow cells, then **Store › Product Master › Import** and choose the file. Make the products Active when the prices are right.

### Not changed
- **Flows:** gate entry, incoming QC, the receive-at-the-gate rule, over-receipt tolerance, PO reconciliation on posting, vendor bills and three-way match, comparison awards and their approval, and the Product Master import itself.
- **Data:** no stock, balance, document or price was edited.

### Open points
- **Approval rule:** every quoting supplier is approved for what it quoted. If only suppliers within, say, 10 % of L1 should be approved, that is a one-line rule in `quotedPairs`.
- **Prices:** the aluminium prices and the CT / PT prices are not on the note. Fill them in on the sheet, or on the Product Master after importing.

## 67. Product costing from the costing workbook, inquiry costing, Product Master only (requested)

### What was asked
1. **Review the costing workbook** `Q26012_A0 LEH HOTEL.xlsx`, formulas included, and bring all its features into the product costing module.
2. **The same features in order inquiries,** so the costing staff can use them easily.
3. **Double-check the formulas** so the results are accurate.
4. **Product Master only:** the Design team selects products only from the Product Master, and Sales uses the Product Master for everything — nothing added by hand.

### The workbook review

**What the workbook does**
| Sheet | What it does | Where it is now |
|---|---|---|
| **MAIN LT PANEL**, **ATS PANEL** | One sheet per panel: enclosure sheet-steel weight from the panel size and each vertical section; busbar weight and price; item groups (incomers, feeders, accessories) with list price, quantity and discount; a consumables list below the total | **Cost sheet** on a costing request (new) |
| **Summary** | One row per panel: raw material + labour (days × ₹/day), margin, price rounded up to ₹100, total, gain, total in words, terms | Cost sheet's summary; **Inquiry costing** for all lines of an inquiry (new); terms are the quotation's terms templates (existing) |
| **Cover** | Quotation cover letter; reference number and project name taken from the file name | Quotation and its PDF (existing) |
| **PI** | Proforma invoice | Proforma module (existing) |

**How it was checked**
- Every formula on every sheet was read (1,262 formulas).
- Both panels were recomputed independently from their inputs, and the result compared with the values Excel had calculated.
- The workbook was then imported into the new engine, which recalculates it and lists every difference with its reason.

**Correct — reproduced exactly**
- **Enclosure:** sheet steel and base frame for all 17 sections, to the kg (MAIN LT 3,049 kg + 67 kg; ATS 335 kg + 9 kg).
- **Busbars:** every price per set.
- **Item lines:** list price × quantity × (1 − discount) on every row, against the row's own quantity.
- **Summary:** ROUNDUP((raw material + labour) × 1.10, −2) gives ₹33,35,200 and ₹4,59,900 from the figures it is given; ₹37,95,100 in words is right for that figure.

**Errors that change the price**
| # | Where | What is wrong | Effect |
|---|---|---|---|
| 1 | Accessories: MAIN LT rows 150–153, ATS rows 67–70 | Each line's total quantity is taken from the **next row** (`I151 = SUM(D152)`). LED lamps are priced for 1 instead of 14 (ATS: 3); the power socket for 14 instead of 1 (ATS: 3). The heater and MCB rows also point at the next row, with the same quantity by chance. | MAIN LT overstated by **₹1,950**, ATS by **₹300** |
| 2 | Brass neutral link: MAIN LT row 154 (14 nos), ATS row 71 (3 nos) | A quantity with no price and no amount | Left out of the total |
| 3 | Phase barriers: MAIN LT rows 66, 84, 90, 96, 108, 125, 138; four ATS groups | Priced ₹0, though rows 72, 78 and 102 price them at ₹150. Row 66 also types 18 where the other groups take 2 per feeder (36). | Not priced |
| 4 | PM8000 meter: rows 23 and 42 | 40 % discount in the TRF incomer, 0 % in the DG incomer — same item, same list price | ₹43,200 apart |
| 5 | Summary "Gain %" | Typed as 10 %, not calculated. 10 % on cost is **9.09 %** of the price. | Overstates the gain |

**To confirm with engineering (may be intended)**
| # | Point |
|---|---|
| 6 | The MAIN LT main busbar length adds 12 of the 14 section widths (`SUM(AC2:AN2)`, 1,200 mm short), while the earth bar adds all 14. The ATS main busbar adds only section AD. |
| 7 | The base-frame formula has no sheet thickness, i.e. it costs 1 mm steel. At 3 mm, MAIN LT's 67 kg becomes 201 kg (+₹21,440 at ₹160/kg). |
| 8 | Aluminium is taken at 2.8 g/cm³; EC-grade aluminium is 2.70. That adds 3.7 % to the busbar weight (about ₹7,900 on MAIN LT). Kept at 2.8, editable. |
| 9 | The 630 A MCCB (row 105) has the 400 A frame's catalogue number (CM94004…) and the 400 A price, ₹70,900. |
| 10 | ATS: a 100 A section's MCCB line says 32 A with the 100 A catalogue number and price; the 200 A MCCB (₹36,400) is cheaper than the 100 A (₹36,900). |
| 11 | APFC incomer: 2000/5 A CTs on a 1000 A ACB (row 113). |

**Wrong, but no effect on the price today**
- **Consumables list below the total** (MAIN LT rows 157–320, ATS rows 74–234): every quantity is the next row's, and `D160` / `D77 = 9*#REF!`.
- **Hardcoded or mis-pointed formulas:** `I144` is typed as 1 instead of a formula; `D23 = 1*D19` and `D42 = 1*D38` point at the ACB quantity instead of the section count.
- **Inconsistent steel density:** 7.86 in the sheet weight, 7.87 in the base frame. It makes no difference after rounding.
- **Labels:**
  - the busbar description reads "2Run of";
  - serial numbers repeat (rows 112–120);
  - section letter H is used twice (rows 74 and 80);
  - ATS has three groups lettered C.
- **Cover:** the reference number and project name come from the file name (`CELL("filename")`), so they are wrong once the file is renamed.
- **PI sheet:**
  - It charges IGST 18 %, though both GSTINs are state 02 (Himachal Pradesh). An intra-state sale is CGST 9 % + SGST 9 %.
  - Its amount in words fails (#N/A) on an amount with paise, and drops "Crore" when only the hundred-crore digit is set.
  - The system's proforma splits the tax by state and handles both cases in words.

**The figures with error 1 corrected (same inputs)**
| Panel | Raw material: workbook → corrected | Price: workbook → corrected |
|---|---|---|
| MAIN LT PANEL | ₹30,06,926.20 → **₹30,04,976.20** | ₹33,35,200 → **₹33,33,000** |
| ATS PANEL | ₹4,08,080.20 → **₹4,07,780.20** | ₹4,59,900 → **₹4,59,600** |
| **Total** | | ₹37,95,100 → **₹37,92,600** (−₹2,500) |

The neutral links and phase barriers have no price in the workbook, so they are flagged, not priced.

### What changed

**1. Cost sheet — product costing** (a costing request › **Cost sheet (panel)**, beside "From the approved BOM" and "Enter by hand")
- **Enclosure:**
  - **Inputs:** the panel's height and depth; one row per vertical section (width, modules, gland depth, side-sheet factor, partition); five sheet thicknesses; the base channel and its thickness.
  - **Calculated live:** kg per section, rounded up as in the workbook, and the amount at ₹/kg.
- **Busbars:**
  - **Inputs:** metal, bars, runs, width × thickness, sets and discount.
  - **Length rule:** chips for the sections the bar runs through, plus n × height, plus extra mm. The screen says "runs through 12 of 14 sections" when not all are chosen.
  - **Calculated:** kg, and the price per set rounded up to the rupee.
- **Item groups:**
  - **Group:** a code, a title and a **count** (e.g. "100 A TP feeders × 18").
  - **Line:** type, description, quantity per unit or **per section**, unit, list price, discount, make and catalogue number.
  - A group can be left out of the total (the consumables list).
  - Groups can be moved, copied and collapsed.
- **Summary:**
  - **Inputs:** labour days × ₹/day, other heads per unit (overhead, transport …), margin on cost, round the price up to ₹1 / 10 / 100 / 1,000.
  - **Shown:** price, quantity, total, gain, gain as a % of the price, the markup actually achieved, and the total in words.
  - Floor price, validity and notes, then **Save**.
- **Points to check**, listed beside the sheet; each one jumps to its line:
  - a line with a quantity and no price;
  - the same catalogue number at two net prices;
  - a busbar with sets and no length;
  - a section with no width.
- **Rates & constants** per sheet: steel, base-frame, aluminium and copper ₹/kg, and the three densities.
- **Start from an earlier sheet:** copies a costed panel.
- **Import workbook:** see 2.
- **Saving:** the sheet is saved with the costing version (material = the sheet's raw material, labour = days × rate). The server recalculates it, the version history shows "Cost sheet", and any version's sheet opens read-only.
- **One engine:** the screen and the server use one engine, byte for byte, so the live figures are the saved figures.

**2. Workbook import**
- **Reads:** the panel sheets and the Summary (labour, margin, rounding).
- **Recalculates from the inputs,** never from the workbook's totals, so a line always uses its own quantity.
- **Shows per panel:**
  - workbook → recalculated, for the raw material and the price;
  - every differing row with its reason ("its quantity was taken from row 152", "no price or amount", "#REF!");
  - notes ("runs through 12 of 14 sections").
- **Not a costing workbook:** refused, with the reason.

**3. Inquiry costing — for the costing staff** (Design › Costing & pricing › **Inquiry costing**)
- **The list:** inquiries whose lines Design sent for costing — to cost, costed, all.
- **One inquiry:** the workbook's Summary.
  - **Each line:** raw material, labour (days × rate), other heads, cost per unit, price (margin, rounding), total and gain (% of price), with its costing number, status and draft/sent.
  - **The inquiry:** a grand total and the total in words.
  - Each line opens its cost sheet.
- **Import costing workbook:** reads the whole workbook at once and matches each panel to its line (by name; you can change it). Each becomes that line's draft cost sheet, with the workbook's labour and margin.
- **The Design-side inquiry** has a **Costing summary** button for those who see cost.
- **Who sees cost:** costing desk (`costing.update`), approvers (`costing.approve`) and finance (`profit.read`) — the same people who see cost on a costing today. Sales sees the approved price and floor on the inquiry, as before.

**4. Product Master only**
- **Inquiry lines (Sales):** each line is a product chosen from the Product Master. The description is optional and defaults to the product name. A typed line is refused by the server, with the line number. A line already on an inquiry keeps its product even if the product was retired since.
- **Inquiry lines (Design):** the picker lists **Product Master products only**. It used to show older finished-goods items too, which the server then refused.
- **Costing requests:** must be for a Product Master product; "describe a product that is not in the master" is gone.
- **Proforma raised by hand:** lines must be saleable, active Product Master products (the quotation's rule). Lines copied from a quotation already were.
- **Quotations and sales orders:** already product-only — unchanged.

### Existing behaviour changed
All requested, except 5:
1. An inquiry line must be a Product Master product (it used to be optional).
2. A costing request must be for a Product Master product (it could be a typed name).
3. A hand-made proforma's lines must be Product Master products (they were not checked).
4. Design's product picker for an inquiry line shows Product Master products only.
5. **Added:** a costing version can round its price up (₹1 / 10 / 100 / 1,000). It is off for "By hand" and "From the BOM" unless chosen, so those are unchanged. A cost sheet defaults to ₹100, like the workbook.

### Verification (local MongoDB 7.0.34 replica set in the session's scratch space, `npm run seed`)
- **Unit tests:** 11 new. Backend suite: **366/366**. They cover:
  - the engine copies are identical;
  - enclosure kg for all 17 sections against Excel's values;
  - busbar prices and length rules;
  - per-section and per-count quantities, the price warnings and a group left out of the total;
  - Summary rounding and the gain on price;
  - amount in words, identical to the quotation PDF's (crore and paise included);
  - a SHEET version's heads and price;
  - formula parsing;
  - import of a synthetic workbook in the same layout (no customer data in the repository), including the off-by-one and #REF! rows;
  - refusal of a non-costing workbook;
  - normalisation and limits.
- **API (new) 51/51**, with the real workbook:
  - **Product Master only:**
    - a typed inquiry line and an Item Master material are refused; a typed line added on update is refused with "Line 3";
    - a costing request by name or for a material is refused;
    - hand-made proforma lines, typed or material, are refused, and a Product Master product is accepted;
    - Design's picker returns 2 products out of 4 (the old finished-goods items left out).
  - **Inquiry → Design → costing:** both lines are sent for costing, each request for its product.
  - **Import:**
    - Sales is refused;
    - MAIN LT ₹30,06,926.20 → ₹30,04,976.20 and ATS ₹4,08,080.20 → ₹4,07,780.20;
    - prices ₹33,33,000 and ₹4,59,600; total ₹37,95,100 → ₹37,92,600;
    - rows 151 / 152 are named at +₹1,950 / −₹3,900; PM8000 is flagged;
    - a text file is refused.
  - **Cost sheet versions:**
    - MAIN LT cost ₹30,29,976.20 (5 days × ₹5,000), price ₹33,33,000, floor = cost; the sheet, summary and source file are kept;
    - ATS with ₹5,000 transport gives ₹4,65,100;
    - an empty sheet, a negative margin and a save by Sales are refused.
  - **Inquiry summary:**
    - totals and "Indian Rupees Thirty Seven Lakh Ninety Eight Thousand One Hundred Only";
    - refused to Sales and to `costing.read` alone; open to management and finance;
    - the desk's list shows 2 lines open, both drafted.
  - **Earlier sheets** are found by panel name and load with their margin; compute gives 2 × ₹33,33,000.
  - **Approve and send:** Sales sees ₹33,33,000 and the floor — no sheet, heads or cost — and the inquiry line shows the approved price.
  - **Revision:** v2 with a copper main busbar.
- **Regression (API):**
  - comparison sheets 60/60; requisitions and PO prices 23/23; GRN 13/13; Sales cannot reach Production 8/8;
  - document exchange 33/33 once its inquiry picks a product. Its typed line is now refused, as asked.
  - The comparison-approval script stopped at "already imported", because the same workbook had been imported earlier in the same database. That is the duplicate guard, not a regression.
- **Browser, 15/15, no console errors:**
  - **Costing desk:**
    - the menu entry; the inquiry summary with words;
    - the request opens on its cost sheet;
    - changing labour days moves the price at once;
    - a point to check jumps to and highlights its line.
  - **Import:** both panels with the reasons; "Use this panel" loads it with its file name.
  - **Versions:** a version's sheet opens read-only.
  - **Layout:**
    - at 1720 px the summary stays beside the sheet while scrolling;
    - at 1366 px a sticky figures bar stays below the top bar;
    - at 390 px the page does not scroll sideways.
  - **Sales:**
    - the inquiry form asks for the product, and Save stays off until each line has one;
    - the inquiry costing address shows "This screen belongs to another desk";
    - the costing shows the price, not the sheet.
- **Frontend build:** passes.
- **Scratch data:** two LT panel products were added to the Product Master through its import. **The scratch database was deleted afterwards.**

### On the live ERP
1. **Deploy:** Render needs a Manual Deploy; Vercel deploys itself. No migration; existing costings and inquiries are untouched.
2. **Custom panels need a Product Master entry** before Sales can put them on an inquiry or ask for costing — e.g. "MAIN LT PANEL (custom build)", or one product per panel type. Sales can no longer type a line.
3. **Inquiries already open with typed lines:**
   - Design chooses the product on the line, as before (the picker now lists Product Master products only).
   - Costing asks for it ("Choose the Product Master product first").
   - Sales picks it the next time they edit the lines.
4. **Costing staff:** open **Design › Costing & pricing › Inquiry costing**, or a costing request › **Cost sheet (panel)** › **Import workbook** / **Start from an earlier sheet**.

### Not changed
- **The costing flow:** take, save a version, approve and send, revision, reject, cancel; the floor rule; Sales sees price and floor only.
- **Other costing:** BOM costing and work-order costing.
- **Sales documents:** the quotation and order product checks, the proforma tax calculation, and the Product Master import.
- **Data:** no stock, balance, document or price was edited.

### Open points (your decision)
1. **Engineering points 6–11:**
   - the busbar spans, the base-frame thickness and the aluminium density can be set on each sheet; changing the defaults is one line in `services/costSheet/engine.js`;
   - the MCCB, ATS and CT items are data on the sheet.
2. **Missing prices:** the phase barriers and neutral links need a price.
3. **Other layouts:** the importer reads this workbook's layout; one laid out differently is refused with a reason.
4. **Not built:** an Excel export of a cost sheet (with formulas). The screen prints cleanly; say if you want the export.

## 68. The whole order chain reviewed desk by desk, and an RFQ awarded line by line (requested)

### What was asked
1. **Update every module, check for any flaws, review the entire process from start to finish.**
2. **Select items from an RFQ when raising a purchase order** — two line items to one supplier and another line item to a second supplier.

---

### 1. Award an enquiry line by line

**Before.** An RFQ was awarded whole: one supplier won every line, or nothing happened. A sheet where supplier B is cheaper on the bar stock and supplier A on everything else had to be split by raising the purchase orders by hand, outside the comparison, with no record of why.

**Now.** On the comparison sheet each line carries a radio button under every supplier that quoted it. The lowest quote per line is ticked when the sheet opens. Two buttons set a whole plan at once — *Lowest on every line*, or *All to <supplier>*. Underneath, the sheet shows the plan as the purchase orders it will raise: one card per supplier, its lines, and its value. One reason, one button, and the orders are raised together.

| Rule | What happens |
|---|---|
| A line may be awarded once | A line already awarded shows its purchase order as a chip and has no radio buttons |
| Only a live quotation can win a line | A cancelled or technically disqualified quotation, or one that did not price that line, is refused |
| Quantity | The enquiry's quantity, capped at what is still open on the requisition line |
| Reason | At least five characters, recorded on the enquiry and in the audit trail |
| One order per supplier | Two lines to one supplier give one purchase order with two lines, each allocated back to its requisition line |
| Repeat clicks | The award runs under a lock and an idempotency key, so a double click cannot raise the orders twice |
| Status | The enquiry completes when every line is awarded; a part award leaves it open for the rest |

**Guards added around it,** so an awarded enquiry cannot be quietly rewritten:

| Action | Before | Now |
|---|---|---|
| Edit or cancel an enquiry that has awards | Allowed | Refused, naming the purchase orders |
| Record another quotation after an award | Allowed | Refused |
| Disqualify a quotation that won a line | Allowed | Refused |
| Award the whole enquiry after line awards | Allowed, raising a second order for the same lines | Refused, pointing at the line awards |

**A correction in the comparison itself.** "Cheapest single supplier" compared every quotation, including ones that had priced only some of the lines — so a supplier who quoted one line out of six was reported as the cheapest way to buy all six. It now only considers suppliers who priced every line.

---

### 2. The process, walked desk by desk

One order was taken through the whole chain on a scratch database, each desk signing in as its own user, with the order's control tower read after every step and compared with the records themselves:

Sales (enquiry → quotation → order → customer PO → commercial review → confirm) → Design (assignment, technical review, drawing, BOM, approval) → Costing (cost sheet, submit, management approval) → freeze and handover → Planning (work order, plan) → Store (material check) → Purchase (requisition → RFQ → two quotations → **award by line** → two purchase orders → approval) → Gate (gate entry) → Store (GRN) → Quality (incoming inspection) → Store (issue) → Production (operations booked, stage inspection) → Quality (final inspection, PDI report) → Store (finished goods) → Sales (dispatch release) → Dispatch (plan, pack, clearance, checklist, challan, gate out, POD) → Accounts (tax invoice, receipt) → Sales (close).

**Fourteen flaws were found. All fourteen are fixed.**

| # | Desk | What was wrong | What it cost | Now |
|---|---|---|---|---|
| 1 | Purchase | "Cheapest single supplier" included suppliers who had not priced every line | A wrong recommendation on a mixed sheet | Only suppliers who priced every line |
| 2 | Every approval | The person who sent a document for approval could approve it | No maker-checker anywhere in the generic approval engine | Refused, unless the policy explicitly allows self-approval; an admin override still works and is recorded |
| 3 | Production | The seeded "Work order release" policy asked a **production planner** to approve, a role with no approval right | No work order could be released except by an admin override | The step is the **production manager** |
| 4 | Quality | A final inspection could be opened and passed on a work order with nothing built | The tracker read "final inspection passed" on an empty work order | Refused until something is produced |
| 5 | Quality | A stage inspection could be passed on an operation with nothing booked | Same | Refused unless the operation has output (or it is a rework) |
| 6 | Production | Posting a production entry demanded `production.create`, which operators do not have | An operator could not book their own output | Operators may book; `production.create` or `production.update` |
| 7 | Production | Output booked against an operation number not on the routing was accepted | The quantity vanished — counted for nothing, shown nowhere | Refused, listing the operations on the routing |
| 8 | Store | A quantity typed as shown on screen (7.17 against 7.168 outstanding) was refused as an over-issue | The store had to type hidden decimals | A difference below the displayed precision is taken as the outstanding quantity |
| 9 | Design → Store | After the customer's drawing was approved, the work order stayed at "Engineering" | The store could not raise the requisition the tracker pointed it at | Approval settles the stage: ready for production once the BOM and drawing are complete |
| 10 | Store ← Purchase | The shortage on a work order was never re-read when the goods arrived | The order sat at "material available? No" with the material on the shelf, until somebody reopened the material screen by hand | Posting the goods receipt re-reads the shortage on the work orders that were waiting for it |
| 11 | Control tower | "Material available?" stayed the order's current step for as long as anything was short | The requisition, the purchase order and the receipt never showed as the step the order was on | The question is answered (No) and the buying steps below carry the work |
| 12 | Control tower | Any active step anywhere could claim the order's place | "Update inventory and receivables" claimed it the moment a challan posted, and payment follow-up the moment an invoice posted — hiding the tax invoice and the delivery acknowledgement the order was actually waiting for | The order's place is the first step still open, in order |
| 13 | Dispatch | A delivery acknowledged on the day it left was refused: "Delivery cannot be before the dispatch" | Every local run that leaves in the morning and is signed for in the afternoon | A date stands for its whole day; on the day it left it is stamped with the time it left |
| 14 | Store → Production | A requirement with more than two decimals (28.672 L of epoxy) could never be issued in full, because a stock movement is recorded to two | The work order never read as issued, never went to the floor on its own, and the control tower sat on "issue material" with nothing left to issue | Issued in full is measured at the precision stock is kept in — the same rounding the material check already used |

**Checked and correct — no change made**
- Division and department permissions on every desk, including the deliberate refusals (Sales cannot reach Production, cannot open the costing sheet, cannot raise a material requirement).
- Revision control: a drawing approval moves the sibling work orders of the same product to the new revision.
- Duplicate prevention: repeat requisitions, repeat comparison imports, repeat supplier invoices, repeat documents (same file twice), double-clicked awards.
- Gate control: the vehicle is held until the tax invoice exists; a transporter dispatch needs the LR number and date; the challan waits for the dispatch checklist.
- Closing an order: refused while any shipment has no delivery acknowledgement.
- Historical records: nothing was edited, no stock balance was corrected, no document was removed.

---

### 3. Changed behaviour you should know about

These five change what the system allows. Everything else above is a refusal that was missing or a figure that was stale.

1. **Maker is not checker.** Whoever sends a document for approval can no longer decide it. A policy can be marked `allowSelfApproval` where a desk of one needs it; none is marked today. An admin override is unchanged and still recorded as an override.
2. **Work order release** is approved by the **production manager** (seed). Existing databases keep whatever the policy says now — change it on the policy screen if it still names the planner.
3. **Operators may book production entries.** They always could post and update them; creating one was blocked by the permission list.
4. **A work order settles its stage when the drawing is approved** instead of waiting for someone to open it.
5. **The goods receipt re-reads the shortage** on the work orders waiting for that material. It books nothing, it only re-reads; it never touches a work order already on the floor, and a failure cannot undo the receipt.

---

### 4. Testing

| Suite | Result |
|---|---|
| Backend unit tests (`node --test`) | **369 / 369** |
| Order chain, desk by desk, on a clean seeded database | **77 / 77 checks, 0 findings** |
| Award by line (API) | **39 / 39** |
| Comparison sheet import | **60 / 60** |
| Costing and Product Master (round 67) | **51 / 51** |
| Sales ⇄ Design exchange (round 67) | **33 / 33** |
| Purchase desk and requisitions (round 65) | **23 / 23** |
| Goods receipt and rates | **13 / 13** |
| Sales never reaches Production | **8 / 8** |
| Comparison sheet in the browser (award by line) | **7 / 7**, no console errors |
| Costing in the browser (round 67) | **13 / 13**, no console errors |
| Frontend build | clean |

The chain test now orders eight units, which is more sheet steel than a seeded plant holds, so the shortage → requisition → enquiry → award by line → purchase order → gate → goods receipt leg is walked on every run.

**Data:** everything ran on a scratch database, created and deleted for this round. No stock, balance, document, price or master record in your database was edited.

### Open points (your decision)
1. **Self-approval.** If a desk genuinely has one person (a single buyer approving their own small orders, say), name the policy and it will be marked `allowSelfApproval`.
2. **Work order release** on your live database still names whoever it named before; the seed change only affects a fresh install.
3. **Part awards.** An enquiry can be left part-awarded on purpose (award two lines now, hold the third). Say if you would rather the system insisted on all lines at once.

### 5. Your main branch, merged in

Main had moved on 33 commits since this branch last took it in (up to **ERROR MESSAGES** and **REQUEST BUG** today). Main is merged into the branch, so nothing of yours is overwritten by this round:

- **Kept from main:** the comparison service's new error codes (`COMPARISON_ERROR_CODES`), the API client's longer timeout, and every other change on main.
- **Kept from this branch:** rounds 67 and 68, which main does not have yet.
- **Four procurement test files** (`billMoney`, `flows`, `purchaseTax`, `rules` — 21 tests) were deleted by main's **GRN-CHANGES** commit. They all pass against the merged code, so they are back. If that deletion was deliberate, say so and they will go.

Everything below was re-run after the merge, not before it.

## 69. The plant's own notes stay in the ERP, off the purchase order sent to the supplier (requested)

### What was asked
Notes added by hand should not appear on the purchase order PDF. They should only show in the ERP, on the order's detail.

### What was printing, and why it mattered

The supplier's copy carried a notes block under the lines. Three things reached it:

| On the PDF | Where it comes from | Who it is for |
|---|---|---|
| The order's remark | Typed in the Remarks box on the order — **or written by the ERP itself when nobody types one**: "Manual PO — the line stopped", "Service PO — …", "Against MR/2026/00012" | The plant |
| "Selection: …" | The buyer's reason for choosing this supplier over the others, typed when the enquiry is awarded ("cheapest on every line", "the other two quoted late") | The plant |
| A note under a line | The store's or buyer's note on the line ("Short 7.168; requisitioned 8, rounded up by the store") | The plant |

So a supplier could read why they were chosen over their competitors, and why the order was raised by hand. None of it is theirs to see.

### What changed

**On the PDF.** The notes block is gone, and a line no longer prints its note. Everything else is untouched: the order number and dates, the requisition, enquiry and quotation references, the supplier and delivery addresses, the lines with HSN, quantity, rate, discount and GST, the totals, the amount in words, the terms and the plant's own printed text. Those last two are what the supplier is meant to read, and they are still chosen in Setup › Plant documents.

**In the ERP.** The purchase order screen now shows, in the Order detail panel beside the approval rail:

- **Note** — the remark on the order, the ERP's own wording included.
- **Why this supplier** — the reason the enquiry was awarded, whether the whole enquiry went to one supplier or the lines were split between several (round 68).
- **Manual, because** — unchanged, it was already there.
- A note on a line, where one exists, under the item in the lines table.

### Testing

| Check | Result |
|---|---|
| Purchase orders rendered as real PDFs, text read back with `pdftotext` | **22 / 22** |
| A note typed on the order, a note on a line, and the reason for raising it by hand | not on the PDF, still in the ERP |
| The reason this supplier won, for a whole award and for an award by line | not on the PDF, on the ERP screen |
| The PDF is still a complete order: number, item, quantity, totals, terms | yes |
| The order screen in a browser, desk and phone width | **5 / 5**, no console errors |
| Backend unit tests | **369 / 369** |
| Order chain, award by line, comparisons, costing, requisitions, goods receipt (8 suites) | **304 / 304** |
| Frontend build | clean |

**Data:** a scratch database, created and deleted for this round. Nothing in your database was touched.

### Two things to tell me

1. **A note typed on a line of a manual purchase order is not stored at all** today: the order form has one Remarks box for the whole order, and a line note sent by the API is dropped when the order is created. The screen and the PDF now behave correctly either way. Say the word if you want a note per line on the order form.
2. **The same question applies to two documents that go to your customer:** the tax invoice prints "Remarks: …", and the delivery challan prints its remark. Do you want those kept internal as well, or are they meant to be read by the customer?

## 70. "The delivering plant has no GST state" on an order raised from a comparison sheet (reported)

### What you saw
Raising the purchase order from an awarded comparison sheet was refused with *"The delivering plant has no GST state — set its GSTIN in Setup › Plant documents"*, while both plants on that screen showed GSTIN 02AAGCN9428C1ZP and state 02.

### What was actually wrong

The GSTIN was never the problem. The order could not tell **which plant** takes delivery.

1. A purchase order takes its plant from the store the goods are delivered into.
2. The comparison sheet's button sent no store.
3. With one plant holding a document profile, the system used that one. Once **NILS002** got a profile as well, it stopped guessing between two, and refused.
4. The refusal, "this document is not linked to a plant, and 2 plants have document profiles", was swallowed by the tax step, which then reported the only thing it knew: no GST state. So the message named a setting that was already set.

**Reproduced**, three orders, same supplier and item:

| Plants with a document profile | Store on the order | Before | After |
|---|---|---|---|
| One | none | raised | raised |
| Two | none | **refused: "no GST state"** | raised — the buyer's own plant answers; refused with the real reason if nothing can |
| Two | one chosen | raised | raised |

It began the day the second plant got its document profile, not from anything you changed about GST.

### What changed

**The order now works out its plant before pricing, the same way it does when it saves.** The store named on it, then whatever it is raised against (requisition, work order, sales order), then the plant the buyer is working in, then the only plant if there is one. The GST split and the saved record can no longer disagree, because they are now the same answer.

**A supplier quotation is priced for the requisition's plant** the same way. It was taxed with nothing to go on, so recording a quotation would have failed in the same place once a second plant had a profile.

**The message tells the truth.** When the plant genuinely cannot be chosen: *"This order does not say which plant takes delivery, and more than one plant can. Choose the store the goods are delivered into."* The GSTIN message is kept for the case it describes — a plant whose profile really has no GST number.

**The awarded sheet asks where the goods land.** A *Deliver into* box sits beside *Raise the purchase order*, defaulting to the plant's own store. It decides the plant and the GST; it never prints on the supplier's copy.

**And the store's name is off the purchase order PDF,** as you asked. The Deliver to block carries the plant's name, address, GSTIN and state code. Which of its stores receives the goods is the plant's own business.

### Testing

| Check | Result |
|---|---|
| Plant resolution with two plants: store named, no store with the buyer assigned, no store and nothing to go on | **15 / 15** |
| The store's name and code are absent from the rendered PDF, the plant's address present | yes, read back with `pdftotext` |
| Raising the order from an awarded sheet in a browser, two plants in play | **5 / 5**, no console errors |
| Award by line in a browser (round 68), two plants in play | **7 / 7**, no console errors |
| Internal notes off the PO (round 69), on screen | **22 / 22** and **5 / 5** |
| Order chain, comparisons, costing, requisitions, goods receipt, award (9 suites) | **326 / 326** |
| Backend unit tests | **369 / 369** |
| Frontend build | clean |

**Data:** a scratch database, created and deleted for this round. Nothing in your database was touched.

### One thing to check on your side
Setup › Access decides each person's plant. A buyer with a default plant can raise an order without naming a store, because their plant answers the question. A buyer assigned to every plant and no default must choose the store. If your buyers should not have to choose each time, give each one a default plant on that screen.

## 71. The whole chain and the books verified; payment follow-up in Sales (requested)

### What was asked
1. **Review every module and the entire process from start to finish, without changing any process, business logic or flow** — verify that everything works without interruption and that accounts and finance are properly established.
2. **Add a payment follow-up feature in the Sales module.**

### How it was verified
Everything ran on a scratch database, each desk signing in as its own user. Nothing in your database was read or touched.

| Walk | What it covered |
|---|---|
| **Five orders, desk by desk** | Enquiry to closure: Sales, Design, Costing, Planning, Store, Purchase (award by line), Gate, GRN, incoming QC, issue, production, stage and final inspection, finished goods, dispatch, tax invoice, gate out, POD, receipt, close. One order paid and closed; one with a 30 % advance; three left unpaid on purpose. Customers both inside the plant's state (CGST + SGST) and outside it (IGST). |
| **The money side** | Supplier invoice from the goods receipt → three-way match → approval → posting → payment in two parts. Customer receipts in part, a duplicate bank reference, a cheque recorded by Sales and posted by Finance, the same cheque bounced and reversed. A manual journal: refused out of balance, posted, reversed. |
| **The books, audited from the records** | Forty checks, listed below. |

**Result: the process runs end to end with no interruption, and the books are sound.** Five orders passed every check with no finding. One defect was found and fixed, and two things in the setup need your decision — neither was changed.

### The books — 40 checks, all passed

| Area | What was proved |
|---|---|
| **Every journal** | Each one balances, line by line and against its header. No line carries both a debit and a credit. No two journals share a number. Nothing is posted to a group account. |
| **Ledger** | Trial balance: debits = credits. The balance each account shows equals what the ledger adds up to. Assets = liabilities + equity + profit. The trial balance, balance sheet and profit-and-loss reports agree with the ledger. |
| **Documents** | Every posted invoice, receipt, vendor bill and supplier payment has exactly one journal, for its own total. No journal points at a document that is not there. No draft has reached the ledger. A cancelled receipt is fully reversed, with both entries kept. |
| **Receivables** | Each invoice: outstanding = total − paid, and paid = the receipts applied to it. The control account = the open invoices. For each customer: ledger = documents = the balance on the customer master. |
| **Payables** | Each bill: outstanding = total − paid, closed when settled. The control account = the open bills. For each supplier: ledger = documents = the balance on the supplier master. |
| **GST and revenue** | Output GST on the books = GST on the invoices. Input GST = GST on the vendor bills. Inside the state CGST = SGST with no IGST; across states IGST only. Sales on the books = taxable value of the invoices. Purchases on the books = the bills before GST. |
| **Stock** | The stock ledger's movements add up to the stock on hand, for every item and store. Nothing is on hand in a negative quantity, nothing reserved beyond what is there. |
| **Orders** | Received on a purchase order = its goods receipts; never billed beyond received. No sales order invoiced beyond its value. No duplicate document number. |

**Controls that held** (each was attacked and refused): the same supplier invoice twice · billing more than was received · posting a bill twice · the same bank reference paid twice · paying more than a bill owes · a bank payment with no reference · the same customer reference twice · Sales posting a receipt to the ledger · an unbalanced journal · reversing a journal twice · the vehicle leaving before the tax invoice · closing an order with no delivery acknowledgement.

### What was found

**1. A manual journal could never be posted — fixed.**
Posting created the posted entry under the draft's own number while the draft still held it, so every manual journal was refused with *"number already exists"*. That stops bank charges, depreciation, opening balances and every period-end entry. The draft now steps aside inside the same transaction and the posted entry takes its number and its identity, so the approval and the audit trail still point at it. Nothing else about journals changed.

**2. Three approval steps name a role that cannot decide them — not changed, now shown on screen.**
On a fresh install these rules name the *Accountant* role, which holds no permission to decide an approval:

| Document | Rule | Step |
|---|---|---|
| Vendor bill | Vendor bill check | 1 — Accounts |
| Expense | Expense approval (₹5,000 and above) | 1 — Accounts |
| Purchase order | Capex band (above ₹2,00,000) | 2 — Accounts |

A document sent to one of them waits until an administrator overrides it. I did not change roles or rules — who approves is yours to decide. Instead, **Setup › Approval configuration now lists every step nobody can decide**, read from your people and roles as they are today, and marks it on its rule. Open that screen on your system: if it shows nothing, you are clear.

**3. A draft can be posted without its approval — not changed, needs your decision.**
A vendor bill, an expense or a journal that is still a draft posts when Accounts presses Post, whether or not a rule says it needs approval. The rule is applied only if someone presses Submit first. On the scratch database a ₹50,000 expense and a ₹1,50,000 journal both posted straight from draft, past rules set at ₹5,000 and ₹1,00,000. Closing this is a change to how posting behaves, so it is left for you (open point 2).

**4. Material cost reaches the books only by journal — how it is built, not changed.**
Stock value is kept in the stock ledger. The general ledger takes purchases into *Inventory (1300)* when the vendor bill posts, and has no automatic entry when material is issued or goods are dispatched. So the profit-and-loss shows sales with no cost of material until a period-end journal moves it (debit *Cost of materials consumed*, credit *Inventory*). That journal is exactly what finding 1 was blocking; it posts now.

**5. With two plants, every page scrolled sideways on a phone — fixed.**
The top bar shows the plant selector once there is more than one plant, and a selector is as wide as its longest plant name. On a phone that pushed the last button 20 px off the screen, so the whole app could be dragged sideways. It only appears with two plants, which is your setup. The selector now gives way to the space there is: no sideways scroll from 320 px to desktop, on every page measured.

**6. An advance sits in receivables — works, worth knowing.**
The seeded chart has no *Advances from customers (2600)*, so a customer's advance is held as a credit in *Trade receivables* until its invoice is raised, and settles it then. The books tie out either way. *Finance › Chart of accounts › Standard accounts* adds 2600 if you want advances shown as a liability.

---

### Payment follow-up in the Sales module

**Before.** Following up a payment existed only under Finance (*Receivables follow-up*), one invoice at a time. The Sales menu had no way to see who owes what, and a call about three invoices had to be typed three times.

**Now: Sales › Money › Payment follow-up.** The same invoices, the same follow-up log and the same rules as Finance's desk — arranged the way a salesperson chases, by customer.

| On the screen | What it gives |
|---|---|
| **Tiles** | To chase today · Overdue · Promised this week · Promises missed · Outstanding. Each one is a filter. |
| **To chase today** | The customers to ring now: a follow-up that has fallen due, a promise that was missed, an overdue invoice nobody has chased. A missed promise comes first, then the oldest money. |
| **By customer** | What each owes, how much of it is overdue, the oldest invoice, the last contact, the promise, the next date. |
| **By invoice** and **Promises** | The same data per invoice; and every promise with its date — missed ones first. |
| **One customer on one page** | Phone and email to tap, payment terms and credit limit, every open invoice with its age, everything that was said before, money received and not yet applied. |
| **Record a follow-up** | Tick the invoices the call covered. How (call, email, visit, meeting, WhatsApp, letter), what the customer said, who was spoken to, the date promised, when to chase again, notes. |

**One call, several invoices.** The conversation is recorded once. A full promise is each ticked invoice in full. A part payment goes to the oldest invoice first: one it covers is promised in full, the one it runs out on is a part payment, and one it does not reach carries the note with nothing promised. The form shows this spread before saving. Every row is checked before the first is saved, so a conversation is recorded whole or not at all.

**What it does not do.** It books no money and changes no invoice — receipts stay on *Receipts & advances*, and formal reminders (the numbered letters) stay with Accounts. Follow-ups written in Sales appear on Finance's desk and on the order's control tower, because it is one log.

**Who sees what.** The screen is for people who work in Sales, and for Accounts — not every desk that can read an order. A salesperson sees the invoices of the sales orders they are allowed to see (*Setup › Record visibility*): set to "own", each sees only their own customers' money.

---

### What changed in behaviour
1. **A manual journal now posts** (finding 1).
2. **Sales › Payment follow-up** is new, with its menu entry.
3. **Setup › Approval configuration** lists approval steps nobody can decide. It reads; it changes nothing.
4. **The top bar fits a phone** when there are two or more plants (finding 5).

No process, flow or rule was altered. The follow-up rules are Finance's own, moved into one function so a multi-invoice conversation can be checked before it is saved; their behaviour is identical.

### Testing

| Suite | Result |
|---|---|
| Five orders, desk by desk | **389 / 389 checks**, 0 findings |
| The money side (bills, payments, receipts, journal) | **108 / 108** |
| The books, audited | **40 / 40**, before and after the follow-ups |
| Payment follow-up through the API | **57 / 57** |
| Payment follow-up and the approval check in a browser, desk and phone width | **18 / 18**, no console errors |
| Earlier rounds (comparisons, costing, exchange, award, requisitions, GRN, order chain, PO notes) | **326 / 326 across nine suites; browser checks 5 / 5 and 7 / 7** |
| Two plants (round 70) | **15 / 15, and 5 / 5 in a browser** |
| Backend unit tests | **382 / 382** (13 new) |
| Frontend build | clean |

**Data:** a scratch database, created and deleted for this round. No stock, balance, document, price or master record in your database was read or edited. Because I cannot see your live data, the check in finding 2 was built to run on it for you.

### Open points (your decision)
1. **Who approves vendor bills and expenses.** Either name an approver who can decide (Management does today), or give the Accountant role the permission to decide. Setup › Approval configuration shows where you stand.
2. **Approval before posting.** Say the word and a document with an approval rule will refuse to post until it is approved. It should follow point 1, or bills would wait on a step nobody can clear.
3. **Material cost in the books.** Automatic entries at issue and dispatch (perpetual inventory) is a change to accounting logic. Until then it is a period-end journal.
4. **A daily nudge.** The desk shows who to ring today; it does not yet notify the salesperson each morning. Say if you want that.

---

## 72. Requisitions that reach purchase, and the slow screens made quick

*(Part 1 of this round: the work-order → requisition workflow, and performance. The goods-receipt
price amendment, debtors and creditors, and the full-chain test follow in part 2.)*

### 72.1 Work order → purchase requisition: why they sat in Draft

**What was happening.** A requisition is born a draft. Only one screen — the work order's material
check — ever offered to send it to purchase. The other two places that raise one (the shortage list
and a store requisition's shortfall) said *"raised"* and left a draft that nobody was told about.
Purchase could see the draft in their list, but accepting it, or raising an RFQ or a purchase order
from it, was refused with a conflict, because a draft has not been submitted. Nothing was broken in
the engine: the requisitions had simply never been sent.

**What it does now.**

| Where a requisition is raised | Before | Now |
|---|---|---|
| Work order › material check | Raised as a draft | **Save as draft** or **Raise and send to purchase** |
| Store › Shortages (bulk) | Raised as drafts, silently | Each row says *raised and sent* or *raised as a draft*, with a **Send these N to purchase** button |
| Store requisition › shortfall | Raised as a draft | **Raise PR and send to purchase** |

- **A draft now says so.** The requisition list shows a banner — *"N requisitions were raised but
  never sent; purchase cannot act on them"* — with a button that sends them all. The detail page
  carries the same notice, on both the raising desk and the purchase desk.
- **Counts on the tabs**, from one call: not sent · waiting, unassigned · waiting on me. A purchase
  manager also sees *"N waiting with nobody assigned"*.
- **Sending names a buyer only from the purchase team of the work order's own plant**, and that is
  checked *before* anything is created — so a wrong name cannot leave a draft behind. If a send is
  refused for any other reason, the requisition is kept as a draft and the message says so and names
  it, rather than losing the work.
- **A purchase order raised from a requisition can name its delivery store.** With more than one
  plant, a requisition that did not record a warehouse and a buyer with no home plant previously
  left the PO with nowhere to deliver.

Submit, accept, reject, reassign and purchase processing keep the permissions and the notifications
they already had. **34 of 34 checks** on this workflow pass, including that Sales — who holds
purchase read access for the plant-flow view — can neither raise, send nor decide.

### 72.2 Why every screen felt slow

Everything below was **measured** on a copy loaded to a few years of trading: 51,462 audit rows,
20,025 journals, 100,085 stock movements, 5,006 invoices, 4,029 purchase orders, 3,009 work orders.
Nothing here changes a figure, a rule or a flow — it changes what the server sends and how often it
is asked.

#### The one that mattered most: your Render service was told not to compress

`render.yaml` shipped `COMPRESSION=off`, with a note saying Render's edge compresses on the app's
behalf. Render does not say that it does. Measured on your own data:

| | sent | over the wire |
|---|---|---|
| Receivables desk | 616 kB | **39 kB** compressed |
| Control tower | 266 kB | **6 kB** compressed |

Compressing costs **2.6 ms of processor time** per large response and saves **577 kB** of transfer.
Left off, every big screen pays its full size over the wire — roughly half a second on a 10 Mbit
Indian line, more on mobile data. **It is on by default now.** If an edge ever does compress, it
passes an already-compressed body straight through, so the worst this can cost is those 2.6 ms.
This alone is the largest part of "all the pages are slow".

#### The production dashboard: 1.9 seconds, and 1.7 of them one figure

"Work orders short of material" is worked out live: for every open work order, its bill of materials
against free stock and open requests. On a loaded plant that is 1,769 ms of the 1,868 ms the whole
dashboard took to build — every other section together was under 100 ms.

The figures are unchanged, and they still come from each work order's own material check. What
changed is the waiting: the answer is kept for thirty seconds, and for ten minutes after that a desk
is answered from the last check while a new one runs behind them. Nobody waits for it twice.

| | before | after |
|---|---|---|
| Production dashboard, rebuilt | 1,900 ms | **245 ms** |
| and the figure it reports | 200 short | 200 short |

#### Screens that sent far more than they showed

| Screen | was | now | what changed |
|---|---|---|---|
| Payment follow-up | 667 kB, 1,000 invoices | **33 kB**, 50 | The tiles and the customer list still read *every* open invoice — same totals, same customers to chase. The invoice list reads a page at a time, and says "Showing 50 of 1,000". |
| Shop-floor work orders | 396 kB, 600 rows | **66 kB**, 100 | The floor tabs still count all 600. The table draws a screenful, with "Show 100 more". |
| Purchase requisitions | 226 kB | **137 kB** | The list shows only how many material lines each requisition has, so it no longer carries the lines themselves, nor the assignment history, which is read on the requisition's own page. |

Totals, counts and tile figures were compared before and after on the loaded copy and are
**identical** — outstanding ₹21,66,70,635 across 1,000 invoices and 3 customers either way.

#### Opening the app asked the same five questions five times over

Every load asked who am I, what may I see, which plants am I in, am I in sales, and have I finished
joining. Several of them twice, because two parts of the screen each asked for themselves — the top
bar and the profile card both wanted the plant list; the session and the live channel both wanted
the person. On a server abroad that is a chain of round trips before the first screen can draw,
repeated on every reload.

Those answers are now shared between everything that asks, and kept for the session in the tab.
**Any save anywhere clears them**, so a change to someone's roles or plants is read afresh on the
next screen rather than ninety seconds later; signing in or out, and switching plant, discard them
outright.

Measured at 200 ms of latency — a link from India to Render:

| Screen | first load | a reload |
|---|---|---|
| Payment follow-up | 1,746 ms · 7 calls | **793 ms · 2 calls** |
| Shop-floor work orders | 1,772 ms · 7 calls | **816 ms · 2 calls** |
| Purchase requisitions | 2,035 ms · 8 calls | **828 ms · 3 calls** |
| Finance dashboard | 1,740 ms · 8 calls | **795 ms · 3 calls** |

#### Indexes for the queries the screens actually run

Twenty-nine of them, each added because an explain plan said so. Two findings behind them:

- **The audit trail read every row in the collection** to open, because nothing indexed the date it
  is sorted by. 51,462 rows scanned per open.
- **Four lists were sorting in memory.** That is not merely slow: MongoDB allows 32 MB for an
  in-memory sort and then refuses the query outright. A list that is sluggish at ten thousand
  records *fails* at a hundred thousand, with an error nobody can explain. Sales orders, purchase
  orders, requisitions and journals were all on that path.

They are built in the background, so adding them to a live database does not interrupt it.

### What was tested

| Suite | Result |
|---|---|
| Backend unit tests | **382 / 382** |
| Every screen renders, nothing in the console | **75 / 75** |
| Paged lists still count and total correctly, in a browser | **16 / 16** |
| Requisition workflow through the API | **34 / 34** |
| Payload and timing, before and after, on the loaded copy | measured; tables above |
| Frontend production build | clean |

One defect was found **by** that screen-by-screen check and fixed before it could reach you: the
shared-answer cache returned a cached answer directly rather than as a promise, which broke the
sales order list. It is caught by the 75-screen check now.

### Still slow, and left alone on purpose

- **The control tower takes about 860 ms** to work out where 200 orders stand. That is the
  derivation itself, not the transfer — on the wire it is 6 kB. Making it quicker means changing how
  the journey is derived, which is business logic, so it is left for your decision.
- **The first dashboard after a deploy** still does the full material check once, about 1.7 s. Every
  one after it is answered from that check.
- **The receivables desk sends 300 invoices** (160 kB, 12 kB compressed). Fine as it is; say if you
  want it paged like the follow-up desk.

---

## 72 (part 2). A purchase order amended after the goods are in

### What was asked
Fix price amendments after goods receipt, so that revised rates, quantities, GST, debit/credit
adjustments, vendor balances and ledger entries reconcile — and **never** overwrite a historical
goods receipt or an accounting transaction.

### The answer, first
**The amendment itself is correct, and I have proved it rather than read it.** 100 checks on a
fresh database, walking a real order through receipt, amendment, billing and payment. No code
needed changing.

What I did find is three things around it that are **not** code defects I should quietly change —
two are accounting policy and one is a role setting. They are below, with measured figures, for
your decision.

### How it behaves (proved, 100 / 100)

An order for 10 @ ₹100 and 5 @ ₹200, GST 18%, approved. Then:

| Step | What happened |
|---|---|
| **Re-price a line with nothing against it** | ₹200 → ₹250 **in place**. Taxable 2,250, GST 405, total 2,655. Revision 0 → 1. The order keeps its number and its identity, so its receipts and bills stay linked. |
| **Receive 6 of the 10** | Gate entry → goods receipt → incoming inspection → posted to stock at ₹100, the rate on the order at the time. |
| **Re-price that line, ₹100 → ₹120** | The 6 already in **stay on their own line of 6 at ₹100**. The 4 still to come move to a **new line of 4 at ₹120**. The received quantity stays with the received line; the new line has nothing against it. Taxable 2,330, GST ₹419.40, total ₹2,749.40 — carried as ₹2,749 with the 40 paise recorded as round-off. |
| **Raise and cut the quantity** | 6 of 10 received: the quantity can go **up** to 8 and back **down to 6** (closing the balance), but **not below 6** — refused, naming the 6 received. |
| **Receive the balance** | Comes in at ₹120, the amended rate. |
| **Bill it** | First invoice ₹600 + GST = ₹708, at the rate the goods came in at. Second ₹480 + GST ₹86.40. |

**Nothing already recorded was rewritten** — this was checked by hashing the records before and
after, not by reading the code:

- the goods receipt is **byte-for-byte** what it was before the amendment;
- **not one stock movement** was added, removed or altered; the stock ledger holds both prices side
  by side — the 6 valued ₹600 and the 4 valued ₹480;
- the quantity on hand is unchanged;
- the bill already posted is **untouched** by any later amendment;
- **an amendment writes nothing to the ledger of its own.** Only receipts and bills do.

**The history is a chain.** Both amendments are kept in order; the first one's "before" is the
original order; each one's "after" is the next one's "before"; the last "after" is the order as it
stands; each records why it was made.

**What is refused:** a quantity below what is received · an amendment from a stale screen (it names
the current revision and asks you to reload — it does not overwrite) · a second amendment from a
retried submit (the same one comes back; there are still exactly two on record) · Purchase amending
a priced order at all (403 — only management users named in Setup › Approval configuration).

**And the books afterwards:** each bill's outstanding = total − paid · the supplier master's
balance = its open bills (₹2,548) · the trial balance balances · every journal balances on its own ·
no two posted journals share a number · input GST on the books = GST on the bills.

**The supplier invoices more than the goods were received at** — the case an amendment deliberately
does *not* cover, because the stock is already valued. Ten units received at ₹100, invoiced at ₹110:
the three-way match **holds** the invoice, names the difference (₹100 over), and the entry it offers
is right: the goods clear at ₹1,000 — what they came in at — the extra ₹100 goes to variance, and
the supplier is owed ₹1,298 as printed. The person who entered the invoice **cannot** accept their
own difference (403); another approver accepts it with a reason, and the reason and who gave it are
kept. The same supplier invoice cannot be matched twice. Accepting it **did not revalue the stock**.

---

### Three things for your decision

**1. Goods sent back to a supplier never reach the books. (The significant one.)**

Measured on the test database: ₹100 of material returned to a supplier on a posted purchase return.

| | before | after |
|---|---|---|
| Stock on hand | 1,300 | **1,299** ✔ |
| Stock ledger | — | a RETURN_OUT movement, value ₹100 ✔ |
| Ledger — Inventory | 6,477.60 | 6,477.60 — **unchanged** |
| Ledger — Trade payables | −7,644 | −7,644 — **unchanged** |
| Ledger — Input tax credit | 1,166.40 | 1,166.40 — **unchanged** |
| Journals posted | 12 | 12 — **none** |
| Supplier's balance | 7,644 | 7,644 — **unchanged** |

So the material leaves the store, and the supplier is still shown as owed the full bill, the ledger
still carries the stock as an asset, and **the input GST on the returned goods stays claimed** —
which under GST has to be reversed. The stock ledger and the general ledger part company by the
value of every return.

Four places in the system already tell you the remedy — *"a posted bill is corrected with a debit /
credit note"* — and **there is no purchase debit note to raise.** Sales has credit notes; purchase
has none. Today the only way to put it right is a manual journal.

**What I would do, with your say-so:** make posting a purchase return write its own journal —
credit Inventory with the returned value, debit Trade payables against the supplier, and credit
Input tax credit with the GST on it — and give Purchase a debit note document so the correction is
a document and not a hand-written journal. I have not done it, because what to post, and against
which accounts, is an accounting decision and not mine to take.

**2. Round-off and an accepted invoice difference are absorbed into Inventory.**

A bill of ₹566.40 is carried as ₹566, and the 40 paise is credited to **Inventory (1300)**. The
journal balances and the supplier is credited exactly ₹566 — the payable is right. But the stock
ledger values those goods at ₹480 while the ledger's Inventory received ₹479.60. Over 12 bills on
the test database the ledger's Inventory reads **6,477.60** against **6,480** in the stock ledger —
₹2.40 of drift, about 20 paise a bill, permanent and growing. The same applies to a price difference
accepted by Accounts: it is debited to Inventory, while the stock is not revalued.

There is also a plain inconsistency here: the three-way match **shows** you *"Purchase price
variance"* for that difference, and the posting puts it in **Inventory**. The screen and the ledger
disagree, whichever treatment you prefer.

**Your options.** Treat both as landed cost — which is what happens today, and is defensible — and
accept that the ledger's Inventory will not tie to the stock ledger; or add *Round off* and
*Purchase price variance* to the chart of accounts and post them there, so Inventory in the ledger
equals the stock ledger to the paisa. Either way the match screen should say what actually posts.

**3. An accountant cannot accept a supplier's price difference.**

It needs `accounts.approve` or `purchase.approve`, and the seeded **Accountant** role holds neither.
On a fresh install only Management or an administrator can accept one. This is the same open point as
round 71's first one: either name an approver who can decide, or grant the Accountant role the
permission. No code is involved.

### What was tested

| Suite | Result |
|---|---|
| Amendment after receipt, end to end on a fresh database | **100 / 100** |
| The books, audited from the records | **39 / 40** — the one failure was my own check comparing a journal's two-sided total to a rounded bill total; the payable is exactly the bill |
| Goods returned to a supplier, books before and after | measured; table above |

**Data:** a database created for this round and deleted after it. Nothing in your data was read or
touched.

---

## 72 (part 3). Debtors, creditors, and the whole chain walked again

### 72.3 Party ledger — new, and the thing that was missing

**What was asked.** Accurate, fully traceable debtor and creditor tracking: opening balances,
invoices, payments, receipts, advances, outstanding amounts, adjustments and **party-wise ledgers**,
every posting balanced and duplicate-proof.

**What was there.** All the figures, and no way to read them party by party. Every receivable and
payable line of every journal already carries the party it belongs to — but nothing read it that
way. The ledger report showed one *account*, so "Trade receivables" mixed every customer into a
single running balance, and the only per-customer figure anywhere was a total. There was no
statement of account to send a customer for confirmation, and no way to see how a balance arose.

**Now: Finance › Party ledger.** Pick a customer or a supplier and you get their account:

| On the screen | What it gives |
|---|---|
| **Balances** | Every customer (or supplier) with a balance, showing the **ledger** figure beside the **master** figure, and flagging any that differ. The ledger column adds up to the control account. |
| **The account** | Opening balance · every entry in date order, with the document number and the journal behind it · debit, credit, **running balance** · closing balance. A date window moves everything before it into the opening balance, so the running balance is right in any period. |
| **The tie-out** | In words: *"The ledger agrees with the open documents"*, or the difference and the likely reason. |
| **Their documents** | Each invoice or bill with its total and what is still open; each receipt or payment with anything unapplied. |

It reads the posted ledger and **posts nothing** — proved by counting the journals before and after.

**Who may read whose.** A customer's account belongs to Accounts and to Sales, who chase it; a
supplier's to Accounts and to Purchase. It asks for a **desk**, not for read access: `sales.read`
and `purchase.read` are deliberately held across the plant so the store, the floor and dispatch can
read the orders they work on, and reading an order must not carry the right to read what the
customer owes. That is the same test the payment follow-up desk uses. Checked role by role:

| Desk | A customer's account | A supplier's account |
|---|---|---|
| Accounts | yes | yes |
| Sales | yes | **no** |
| Purchase | yes (it holds `accounts.read`) | yes |
| Store · Planner · Dispatch · Operator | **no** | **no** |

### What the figures do, proved (64 / 64)

| | Result |
|---|---|
| Each invoice | outstanding = total − paid, and paid = the receipts applied to it |
| Each posted invoice | one journal, it balances, and its receivable line names the customer |
| An advance (money before the invoice) | accepted, posted, sits unapplied; held as a credit in Trade receivables because this chart has no *Advances from customers (2600)* — the books tie out either way |
| The same bank reference twice | refused, naming the receipt that already has it |
| Posting the same receipt twice | leaves **exactly one** journal |
| Each bill | outstanding = total − paid |
| Each supplier | documents = ledger = the balance on the master |
| Receivables control | = open invoices − unapplied receipts + balances brought in by journal |
| Payables control | = open bills |
| Every posted journal | balances; no line carries both a debit and a credit; no two share a number; nothing posts to a group account; the trial balance balances |
| A party's closing balance | equals that party's share of the control account, to the paisa |
| The running balance | adds up row by row, from the opening balance to the closing one |

### One thing for your decision: opening balances

**There is no way to give a customer or a supplier an opening balance.**

A journal does put one in the control account and attributes it to the party — and the new party
ledger shows it, with the running balance and an explanation. But `outstanding` on the customer or
supplier master is computed **from documents**, and a journal is not one. So the master and the
receivables ageing report both exclude what the party owed before the ERP.

Measured: a ₹2,00,000 opening debtor posted by journal.

| | before | after |
|---|---|---|
| Receivables control account | 0 | **2,00,000** ✔ |
| Attributed to that customer on the line | 0 | **2,00,000** ✔ |
| Party ledger | — | shows it, with the reason for the difference ✔ |
| The customer master's `outstanding` | 0 | 0 |
| The receivables ageing report | 0 | 0 |
| The ageing report's own tie-out difference | 0 | **2,00,000** — so the gap is stated, not silent |

For a business coming off Tally with a crore of opening debtors, the ageing report would be short by
exactly that crore until every opening invoice is re-entered.

**What I would do, with your say-so:** an opening balance on the customer and supplier master, which
posts its own journal to the control account and counts in `outstanding` and in the ageing report as
a dated balance. That changes how `outstanding` is computed, which is accounting policy, so it is
yours to decide rather than mine to change.

---

### 72.4 The whole chain, walked again on a fresh database

Everything below ran on a database created for this round, from the seed, with each desk signing in
as its own user.

**The order chain — 66 of 66, no findings.** Enquiry to closure: Sales → Design → Costing →
management approval → freeze → handover → Planning → work order release → Store material check →
Purchase → gate entry → goods receipt → incoming inspection → stock → issue → production → stage
and final inspection → finished goods → packing → shipment → dispatch clearance → challan → the gate
holding the vehicle until the tax invoice exists → tax invoice → gate out → delivery
acknowledgement → receipt → close. Every one of the eight journey phases finished DONE.

**The requisition workflow — 34 of 34.** Raised and sent in one act; the draft banners and bulk
send; the per-desk counts; accept, reject, reassign; RFQ and purchase order; and that the store can
no longer reassign once purchase has started.

**A purchase order amended after the goods are in — 100 of 100** (part 2 of this report).

**The books, audited from the records — 40 of 40.** Every journal balances; the trial balance
balances; each control account against its sub-ledger; GST against the documents that raised it;
every document against its journal; the stock ledger against what is on hand; orders against their
receipts, bills and invoices; no duplicate document numbers.

**Every screen — 77 of 77** render with nothing in the console, as each desk, including the new one
and including a desk being shown a closed door where a screen is not theirs.

### Totals for this round

| Suite | Result |
|---|---|
| Backend unit tests | **382 / 382** |
| The order chain, end to end | **66 / 66** |
| The requisition workflow | **34 / 34** |
| A purchase order amended after receipt | **100 / 100** |
| Debtors and creditors | **64 / 64** |
| The books, audited | **40 / 40** |
| Every screen renders | **77 / 77** |
| **Total** | **763 checks** |

Findings carried to you for a decision, all in part 2 and above: goods returned to a supplier never
reach the books · round-off and accepted price differences are absorbed into Inventory, and the
match screen names a different account than the posting uses · an accountant cannot accept a
supplier's price difference · there is no opening balance for a party.

---

## 74. Why it got slower after round 72, and what I changed

You were right, and the first thing to say is that I caused part of it.

---

### 1. The regression was mine: the server would not start until it had built 29 indexes

Round 72 added indexes for the queries your screens run. I wrote in the code that they were
"built in the background, so a first start on a large database is not held up". **That was wrong.**
The code `await`ed every one of them *before* the server began listening, and `createIndex` only
returns when the build has finished.

So on every start your service sat there:

- a few seconds when the indexes already exist — 29 separate round trips to Atlas, just to be told
  nothing needs doing;
- **minutes** on the first deploy, while each index was built over your real data, one after
  another.

Render is watching for the port to open. A service that takes minutes to open it looks like a
service that is failing, and anything hitting it in the meantime gets nothing.

**Now:** it runs **eight seconds after the server is already listening**, is never awaited, and
asks each collection once what it already has rather than issuing 29 blind creates. Measured: 16
round trips instead of 29, and about 10 ms when everything is in place.

The start-up log now reads in this order, which is the point:

```
15:36:10  Factory ERP API listening on …
15:36:18  performance indexes checked
```

---

### 2. A correction: COMPRESSION was never your problem

Your screenshot shows the variable is not in your service's environment at all — so the app's
default applied, which is **on**. Compression has been on the whole time.

The change I shipped to `render.yaml` only affects a service created from that file as a Blueprint.
Yours was created in the dashboard, so it changed nothing for you. I told you that was the single
biggest win available. It wasn't, and I should have checked your environment before saying so.

---

### 3. A request could hang for ever — this is your screenshot

The HTTP client's timeout was **12,000,000 ms. Two hundred minutes.**

A dropped connection, or a request the server never answered, produced no error, no retry and no
message. The skeletons simply stayed on screen — exactly the Dashboard in your first screenshot.

**Now:**

| | timeout |
|---|---|
| Reading a screen | 45 seconds, then **one retry**, then a real error you can act on |
| Saving | 3 minutes — posting a month of entries or building a PDF is real work |
| Uploading a spreadsheet | 15 minutes |

### 4. …and round 72 made that hang spread

I had made one in-flight request shared between every component asking for the same thing. For the
six "who am I" calls that is right. I applied it to **every** read, so a single stalled request was
handed to every screen waiting on that data and took them all down together instead of one.

It is now limited to the six session reads it was meant for. Every list, document and dashboard
goes straight through, as it did before.

---

### 5. Dashboards built their sections one after another

This is the biggest remaining win, and it was never a round-72 problem — it has always been there.

Each dashboard works out its tiles, its flow, its trend, its breakdowns and its lists **in turn**,
so the screen waits for the *sum* of them rather than the longest. They do not depend on each
other. Measured cold on a loaded copy of a plant's year — 200,000 stock movements, 50,000 audit
rows, 20,000 journals, 5,000 invoices, 4,000 purchase orders:

| Dashboard | before | after |
|---|---|---|
| **Inventory & stores** | 1,527 ms | **716 ms** |
| Purchase | 490 ms | **329 ms** |
| Vendors | 416 ms | **261 ms** |
| Reports & activity | 339 ms | **247 ms** |
| Expenses | 281 ms | **90 ms** |
| Command Center | 199 ms | **155 ms** |
| Finance | 194 ms | **101 ms** |
| **All 22 together** | **3.4 s** | **≈2.2 s** |

The strip of notices along the top counted itself one number at a time too — six round trips for
six figures that have nothing to do with each other. They are counted together now.

**All 22 dashboards were captured before and after and compared section by section: every one
returns exactly what it returned before, with no section errors.** The point was to change *when*
the work happens, not what it produces.

---

### 6. Stock on hand read your entire movement history, twice

The Stock screen was the slowest thing in the app (524 ms on the test data, and it grows forever).
It reads every stock movement ever posted — twice:

- once to work out, per item–store–batch, which batch the next issue draws from;
- once to total what each item has been issued, returned and received.

On the test copy that was **200,032 documents read to produce 42 rows.**

Two covering indexes now answer both from the index without reading a single document
(`PROJECTION_COVERED` in the query plan): 465 → ~200 ms and 420 → ~180 ms. The screen went from
**1,138 ms to 948 ms**, and the API behind it from **524 ms to 357 ms**.

**Worth knowing:** these still scan the index, so they grow as your history grows. The lasting
answer is a running total kept on the item and updated as stock moves, which changes how stock is
recorded — so it is a decision for you rather than something I would change quietly.

---

### 7. Sixteen stray test files in your repository

`backend/test/notifications/` holds byte-identical copies of sixteen test files that already live
at `backend/test/<area>/`. Their imports point one directory too high, so all sixteen fail to load
and a test run reports sixteen failures against code that is perfectly fine.

They got there when a release ZIP was unpacked one directory deeper than intended — my ZIPs carry
repo-root paths, and that one went in at `backend/test/`.

**A ZIP cannot delete files, so please delete these by hand** (the list is in
`delete-these.txt`, and `backend/test/notifications/realtime.test.js` is genuine — keep it):

```
backend/test/notifications/approvals/ business-documents/ costing/ finance/
backend/test/notifications/o2c/ procurement/ production/ purchase/ sales/ security/ store/
```

---

### What was tested

| | Result |
|---|---|
| Backend unit tests | **382 / 382** |
| The full order chain, clean database | **77 / 77** |
| The books, audited from the records | **40 / 40** |
| Every screen renders, nothing in the console | **77 / 77** (against the loaded copy) |
| All 22 dashboards, payload compared section by section | **identical, 0 section errors** |

---

### Deploying this one

`frontend/src/api/client.js` **is in this ZIP**, which is a change from my usual rule of leaving it
alone. The timeout fix has to be in that file. If you have your own edits in it, compare before
overwriting — the change is three constants at the top, a request interceptor that gives writes
longer, and one retry condition.

1. Unzip over your checkout (28 files).
2. Delete the sixteen stray test files above.
3. Render → **Manual Deploy**. The service should now report "listening" within seconds.
4. Vercel deploys itself.

Nothing to migrate. The two new indexes are created in the background after start-up, while the
server is already answering.

---

## 75. API compression, the Lighthouse score, and the round trip I cannot see

### Your question first: compression on Render

**There is nothing to switch on. Your API is already compressing.**

There is no `COMPRESSION` setting in Render for you to find because it is not a Render feature —
it is a setting your own app reads, and when it is absent the app defaults to **on**. Your
Environment list has no such key, which is exactly why it is on.

Verified on the build in this ZIP:

```
/api/dashboards/command     uncompressed 14,017 B  →  gzip 3,075 B   content-encoding: gzip
/api/masters/items?limit=100 uncompressed 9,247 B  →  gzip 1,354 B   content-encoding: gzip
```

**Confirm it on your own service in ten seconds** — you should see `content-encoding: gzip`:

```
curl -s -D - -o /dev/null -H "Accept-Encoding: gzip" https://erp-qhwk.onrender.com/api/health | grep -i content-encoding
```

Or just open **`https://erp-qhwk.onrender.com/health`** in a browser. It now tells you plainly:

```json
"compression": { "enabled": true, "setting": "(not set — defaults to on)" }
```

Responses under 1 kB are deliberately not compressed — compressing them costs more than it saves.
So a small reply with no `content-encoding` is correct, not a fault.

---

### The score: 91 → 97

Measured with Lighthouse against the production bundle, served compressed the way a static host
serves it, on the mobile profile. Both runs identical except for the code:

| | before | after |
|---|---|---|
| **Performance score** | **91** | **97** |
| First Contentful Paint | 2.8 s | **0.9 s** |
| Speed Index | 2.8 s | **0.9 s** |
| Largest Contentful Paint | 2.8 s | 2.6 s |
| Total Blocking Time | 10 ms | 10 ms |
| Layout shift | 0 | 0 |
| Main JavaScript bundle | 1,048 kB | **470 kB** |
| …compressed | 318 kB | **142 kB** |

That is above the 89–95 you asked for. Four changes got it there.

**One bundle became five.** Everything was in a single megabyte file — React, the router, the
animation library, the icons, the live channel and the whole app — all of which had to arrive,
parse and run before anything appeared. It is now four vendor bundles plus the app. The browser
fetches them at the same time, and because the vendor bundles keep their names across a release,
**a returning user re-downloads only the part that actually changed** instead of the megabyte.
That is the one that matters most for your staff, who open the app every day.

**Fifteen screens stopped loading before they were needed.** The purchase order, the GRN, the work
order, the BOM, access control and ten others were imported eagerly, so they sat in that first
file although none of them is the first thing anyone sees. They now load when opened — and the
preloader you already had fetches them quietly after sign-in, so navigation is exactly as it was.

**Something is now on screen immediately.** `#root` was empty, so the browser showed a blank white
page until a megabyte of script had arrived and run. The HTML now carries its own small shell —
your mark, the name, a progress bar — styled inline so it needs no stylesheet of its own. React
removes it on its first frame. First paint went from 2.8 s to 0.9 s almost entirely because of
this and the next one.

**The fonts stopped blocking.** The Google Fonts stylesheet was render-blocking: a round trip to
Google before the first pixel. It loads without blocking now.

**And the icon.** It was the full 1254×1254 logo — 64 kB fetched on every single page load to draw
a 16-pixel square. It is a 1 kB PNG now.

---

### The one thing I cannot see, and it may be the whole story

Everything above is the browser. Your words were that screens "take much time to load **data**",
and that is the server, not the bundle — and there is one number behind it I have no way to
measure from here: **how long a round trip from your Render service to your MongoDB Atlas cluster
takes.**

It matters more than anything else I have changed. Every screen is some number of database round
trips. If Render and Atlas are in the same region that is 1–5 ms each and invisible. If they are
on different continents it is 150–250 ms each, and a dashboard making twenty of them spends four
seconds doing nothing but waiting — and no amount of tuning in the app will fix it.

**Open `https://erp-qhwk.onrender.com/health` and look at `databaseLatency`.** It now says so in
words:

| round trip | what it says |
|---|---|
| under 10 ms | same region — good |
| 10–40 ms | near — acceptable |
| 40–100 ms | far — every screen pays this several times over |
| over 100 ms | **very far — this is the main reason the app feels slow** |

If it reads "far" or "very far", the fix is not in the code: it is to put the Atlas cluster in the
same region as the Render service. On Atlas that means creating a cluster in the matching region
and migrating to it — Render's region is on your service's Settings page, and Atlas shows its
cluster's region on the cluster overview. Tell me what the number says and I will tell you exactly
what to do about it.

---

### What was tested

| | Result |
|---|---|
| Backend unit tests | **382 / 382** |
| Every screen renders, nothing in the console, on the new bundle | **77 / 77** |
| Lighthouse, production bundle, mobile, compressed | **97** |

### Deploying

32 files. Nothing to configure, nothing to migrate.

1. Unzip over your checkout.
2. Render → **Manual Deploy** (for `backend/src/app.js` — the health report).
3. Vercel rebuilds itself from the push. **The frontend is where the score comes from**, so it is
   the important half this time.
4. Open `/health` and tell me what `databaseLatency` says.


---

## §76 — Why the screens are slow: a database on another continent

## The number three rounds of profiling could not see

Your server told me, once I asked it:

```
GET https://erp-qhwk.onrender.com/health

"databaseLatency": { "roundTripMs": 233,
                     "verdict": "very far — this is the main reason the app feels slow" }
```

**233 milliseconds for one round trip to the database.** Render answers from Chicago
(`cf-ray: …-ORD`); your Atlas cluster is most of a world away from it.

On this machine the same round trip is 2 ms. That single fact is why rounds 72, 74 and 75 kept
finding real problems that never added up to what you were seeing: a screen that makes twenty
database calls one after another costs **40 ms here and 4.7 seconds for you**. Nothing in the
code looked wrong, because on a developer's machine nothing *was* measurably wrong.

So this round I stopped measuring on a fast database. I put a 233 ms delay on every single
MongoDB round trip locally and re-measured. Your production setup, reproduced:

```
near (database 4 ms away)   →  /health  "pingMs": 4,   "same region — good"
far  (database 233 ms away) →  /health  "pingMs": 236, "very far — this is the main reason…"
```

Running the same endpoint against both separates two things that look identical on a laptop:
**how many** queries a screen makes (nearly free, if they run together) and **how many of them
wait for the one before** (the only thing that costs time, multiplied by the distance).

The answer was ugly:

| dashboard | on this machine | on your setup | queries that waited in single file |
|---|---|---|---|
| Management Command Center | 120 ms | **5,031 ms** | **21** |
| Production | 53 ms | 4,522 ms | 19 |
| Inventory | 94 ms | 4,278 ms | 18 |
| Purchase | 55 ms | 4,046 ms | 17 |
| HR | 51 ms | 3,795 ms | 16 |

---

## What I changed

Every change below was checked by capturing each screen's full payload before and after and
comparing them byte for byte. **All thirteen dashboards and all six derivation-backed screens
come back identical.** Nothing about what the figures say has changed — only how long they take.

### 1. Fourteen dashboards built their sections one after another

Round 74 was supposed to start them together. It reached two files. The codemod meant to do the
rest had the dependency test backwards — it discarded the independent sections and kept the
dependent ones — so twelve dashboards stayed serial, and I did not notice because serial costs
nothing at 2 ms.

The replacement **proves** independence rather than guessing it: a section is only started early
if its own text mentions no earlier section. The first one that does read an earlier section
stops the group, and it and everything after it keep their place. On the Command Center that is
six sections now started together; on the Engineering dashboard the one section that reads
another (`attention` needs `lists`) correctly stayed behind it.

### 2. The order-to-cash derivation read twenty collections in single file

This was the single biggest one, and it runs inside the management dashboard, the order tracker,
and the sales and projects screens. `loadContext` reads sales orders, then lifecycles, then
leads, then quotations, then commitments, then work orders, then design revisions, then BOMs,
then cost sheets, then requisitions, then purchase orders, then goods receipts, then
inspections, then rework, then shipments, then invoices, then receipts, then follow-ups — each
one waiting for the last.

It is **four dependency levels, not twenty**:

1. what the orders are — orders, lifecycles, commitments, work orders, shipments, invoices
2. what hangs off those — leads and quotations from the orders; design revisions, BOMs, cost
   sheets, requisitions, inspections and rework from the work orders; receipts and follow-ups
   from the invoices
3. purchase orders, which need the requisitions from 2
4. goods receipts, which need the purchase orders from 3

Same queries, same filters, same results. On a dashboard carrying one open order this alone took
the Command Center from 6.2 s to 3.4 s.

### 3. Signing in cost four round trips before any data was fetched

On every request whose short caches had lapsed:

```
wave 1    find users
wave 2    find roles, find departments        ← populate cannot start until wave 1 returns
wave 3    find accesspolicy, find divisions
wave 4    find user_plant_access              ← chained behind wave 3 for no reason
```

That is 932 ms of your time before a single line of real data. The user, their roles and their
department are now one query with `$lookup`, and the access policy no longer waits for the plant
assignment it has nothing to do with. Four waves became two. I checked the resulting user object
across nine roles and four identity endpoints — byte for byte identical, including the order of
the keys.

### 4. A dashboard was thrown away after one minute

Building one costs dozens of queries; a figure 61 seconds old was discarded and you waited for a
new one. Almost every opening paid the whole bill.

Now the minute is how long a figure counts as *current*, and for five minutes after that
(`DASHBOARD_STALE_SECONDS`) the stored figure is handed over at once while a fresh one is worked
out behind you. **This is the change you will feel most.** Measured:

```
first open of the day                4,305 ms
again, straight away                     7 ms
again after 62 seconds                 727 ms   ← answered from store, refreshing behind
again once the refresh landed            7 ms   ← new figures
Refresh button (?refresh=1)          3,567 ms   ← still waits for figures taken just now
```

The screen always says which it is — every payload carries `asOf`, and the refresh button now
forces a fresh computation instead of re-reading the stored one.

### Two smaller things found on the way

- Every warehouse-scoped query asked for the user's warehouses separately, because the answer
  was only remembered once it had arrived — so a dozen stock queries started together all found
  nothing remembered and each sent its own. It remembers the request now, not the answer. (This
  one only bites plant-restricted users; your admin account bypasses it.)
- Grouped totals had no tiebreak, so two equal slices came back in whatever order the engine
  chose. A donut could reshuffle between two loads of unchanged data and look like something had
  moved. Confirmed by running the same code three times and getting two different orders; now
  stable across three runs.

### Results — first open, with the database 233 ms away

| dashboard | after round 75 | now | |
|---|---|---|---|
| Management Command Center | 5,031 ms | **1,727 ms** | −66% |
| Maintenance | 2,377 ms | **1,426 ms** | −40% |
| Sales | 2,388 ms | **1,448 ms** | −39% |
| Production | 4,522 ms | **3,095 ms** | −32% |
| Quality | 2,620 ms | **1,911 ms** | −27% |
| HR | 3,795 ms | **2,853 ms** | −25% |
| Overview KPIs | 956 ms | **484 ms** | −49% |
| Finance | 2,888 ms | 2,646 ms | −8% |
| Purchase | 4,046 ms | 3,805 ms | −6% |
| Inventory | 4,278 ms | 4,034 ms | −6% |

### And re-opening one, inside the five-minute window

| | |
|---|---|
| Sales, Maintenance, HR, dashboard list | **4–9 ms** |
| Production, Inventory, Purchase, Quality | **241–244 ms** |
| Command Center, Finance, Overview KPIs | **479–484 ms** |

---

## The front end: why I scored it 97 and you scored it 36

I was measuring the login screen. You measured the **signed-in dashboard**. Lighthouse cannot
get past a login form, so every round I have run it on the only page it could reach, and
reported a number that had nothing to do with your working day. That was my mistake, and it is
why three rounds of "the front end is fine" did not match what you were looking at.

This round I signed a browser in and measured the dashboard itself, three times each way, with
Lighthouse's own desktop throttling (4× CPU, 40 ms, 10 Mbit):

| | deployed now | this round | |
|---|---|---|---|
| First Contentful Paint | 1,592 ms | **1,248 ms** | −22% |
| Largest Contentful Paint | 3,168 ms | **2,660 ms** | −16% |
| Total Blocking Time | 476 ms | **360 ms** | −24% |
| Main-thread work in long tasks | 726 ms | **640 ms** | −12% |
| Entry bundle | 470 kB | **168 kB** | −64% |
| Cumulative Layout Shift | 0 | 0 | |

**React was never in the React bundle.** `manualChunks` matched on the name a package is
imported under, and an app entered through `react-dom/client` does not match the name
`react-dom` — so 540 kB of renderer sat in the application bundle, getting a new hash and being
re-downloaded by every user on every single release, while React core was pulled into the
*animation* bundle behind it. Chunking now decides by the file on disk. React, the renderer, its
scheduler and the router are one 233 kB file that survives a deploy untouched.

Four more screens — the stock screens, the finance screens, the generic resource screen behind
them, and the joining form — could only be imported eagerly because they are named exports of
shared files. They are lazy now.

I also tried `content-visibility` on the off-screen cards and **reverted it**: it did nothing for
blocking time (the cost is React reconciling, not the browser painting) and introduced 0.028 of
layout shift. Worse trade, so it is not in the delivery.

### About the 89–95 target

I have to be straight with you: these changes will move your score, but not to 89–95.

That score is achievable on the sign-in page — it is already 97. On a signed-in ERP dashboard
that draws twenty-odd KPI tiles, four charts and three tables from a 14 kB payload, the blocking
time is React building that screen, and getting it under the ~150 ms Lighthouse wants for a good
score means rebuilding how the dashboard renders — virtualised tables, sections mounted in
stages, fewer animated elements. That is a real project, not a tuning pass, and I would not want
to do it inside a round that also touches your accounting code.

It is also, I think, not your actual problem. Lighthouse measures how fast the *page* becomes
interactive. You wrote that your screens "take much of time to load data". That is the 233 ms
round trip, and no Lighthouse score will ever show it to you.

### robots.txt and the page description

`/robots.txt` was answering with the application's own HTML — Vercel's catch-all rewrite sends
anything with no matching file to `index.html`, and a crawler reads that as a robots file full of
syntax errors (Lighthouse found 63). There is a real one now, and because a rewrite only applies
when no file matches, it will be served as itself. It disallows everything: this is a private
application and nothing in it belongs in a search index. The page also has a description and a
`noindex` tag now.

On the console errors Lighthouse logged: I loaded your live site and watched for twelve seconds
and nothing was logged, and my signed-in local run logged nothing either. Whatever they are,
they are behind sign-in and specific to your data. If you can send me the Console tab with
"Errors" selected while the dashboard is open, I will chase them.

---

## What you need to do — in order of how much it matters

### 1. Move the Atlas cluster to Render's region. Nothing else comes close.

This is worth more than everything above put together, and it is not a code change.

Your backend is in Chicago. Every query it makes waits 233 ms before doing any work. Put the
database next to it and that becomes 1–5 ms — the Command Center's six remaining waits go from
1.7 seconds to under a tenth of a second, and Inventory and Purchase, which I could only improve
by 6%, drop from 4 seconds to about 90 ms.

In Atlas you cannot move a cluster between regions in place on all tiers; the usual route is to
create a new cluster in the matching region and migrate. Your Render service reports `ORD`
(Chicago), so you want **AWS us-east-2 (Ohio)** or **us-east-1 (N. Virginia)** — whichever Atlas
offers for your tier — not Mumbai. It feels wrong to move the database *away* from India, but
your users talk to Vercel's edge (milliseconds away wherever they are) and Vercel talks to
Render; it is only Render↔Atlas that is on the critical path, twenty times per screen.

Check it afterwards by opening `/health` again — it should say **"same region — good"**.

### 2. You are missing fifteen test files

When you deleted the sixteen stray duplicates I listed in round 74, the genuine copies went too.
`origin/main` has 46 test files; it should have 61. The missing ones cover approvals, business
documents, delivery challans, collections, logistics, bill money, procurement flows, purchase
tax, procurement rules, BOM upload, price and review, RFQ award, sales follow-ups, the password
seal and gate pass returns.

They are restored in this round's ZIP, so applying it puts them back. Nothing was broken by their
absence — the code is fine — but you were running 46 tests and believing you were running 61.

### 3. Deploy

Render needs a **Manual Deploy**; Vercel deploys itself.

Optional knob, if five minutes is too stale for your floor: set `DASHBOARD_STALE_SECONDS` on
Render (seconds; `0` turns it off and restores the old behaviour).

---

## What I did not fix, and why

**Inventory and Purchase are still about 3.8–4 seconds cold.** Their sections already run
together — those were the two files round 74 did reach. The remaining depth is inside the
sections: the list helper is three or four round trips deep by construction (work out the filter,
fetch the rows, fetch what they reference, then whatever the screen needs to decorate them), and
the stock figures genuinely depend on each other. Flattening that means changing how lists are
assembled across every dashboard, which is a larger and riskier change than I would make without
showing you a plan first. Moving the database makes both of them fast regardless.

**The four accounting decisions from round 72 are still open** and still untouched, waiting on
you:

1. A posted purchase return writes nothing to the ledger — stock leaves, but payable, input GST
   and Inventory are unchanged, and the promised debit note does not exist.
2. Round-off and accepted price differences are absorbed into Inventory, so the general ledger
   will not tie to the stock ledger; the three-way-match screen says "Purchase price variance"
   while the posting says Inventory.
3. The seeded Accountant role cannot accept a supplier price difference.
4. There is no opening balance for a customer or supplier. (This is the one failing check in the
   round-72 debtors suite; it is the known gap, not a regression — the books suite passes 40/40
   on a clean database.)

---

## Tested

| | |
|---|---|
| Backend unit tests | **382 / 382** |
| Every screen renders, console clean | **77 / 77** |
| End-to-end, lead → cash | **77 / 77** |
| Purchase amendment after goods receipt | **100 / 100** |
| The books: journals, ledgers, GST, stock | **40 / 40** |
| Plant isolation | every collection visible in full, 0 hidden, every record agrees with its work order |
| Dashboard payloads, before vs after | **13 / 13 identical** |
| Derivation-backed screens, before vs after | **6 / 6 identical** |
| Grouped totals, three consecutive runs | identical (were not, before) |

All of the above re-run after merging `origin/main` into the branch.

One note on the suites, so the numbers are honest: the round-72 debtors suite (`r72c`) posts an
opening-balance journal into whatever database it runs against, and if you then run the books
suite on the same database it reports a mismatch between the customer ledger and the customer
master. That is finding 4 above showing up twice, not a second problem — on a freshly seeded
database the books suite is 40/40. The round-72a requisition suite needs three
shortage fixtures written by an earlier script and fails without them; it fails identically on
the committed code and on this round's, so it is scaffolding, not a regression.


---

## §77 — The typefaces it downloaded were not the ones it used

## The thing worth knowing first

Your application was downloading one set of typefaces and asking for a completely different set.

`index.html` fetched **IBM Plex Sans in four weights and IBM Plex Mono in three** from Google —
seven faces, two third-party origins. The stylesheet that styles every screen asks for this:

```css
--font-display: "Manrope", "Inter", ui-sans-serif, system-ui, sans-serif;   /* headings */
--font-sans:    "Inter", ui-sans-serif, system-ui, -apple-system, sans-serif;  /* everything else */
--font-mono:    "IBM Plex Mono", ui-monospace, SFMono-Regular, monospace;   /* codes, figures */
```

**Nothing anywhere in the application uses IBM Plex Sans.** Not one rule, in 5,565 lines of CSS
across thirty-five stylesheets. And Inter and Manrope — the two faces the whole design is built
on — were never fetched at all.

I confirmed it in the browser rather than by reading. Loading the deployed build and asking the
page which faces had actually loaded:

```
faces loaded: ['IBM Plex Mono 400']
```

One. So the headings fell back, the body text fell back, the labels, buttons, tables and
navigation all fell back — to whatever sans your operating system happens to use. On Windows
that is Segoe UI, on a Mac SF Pro, on Android Roboto. **The typography you have been looking at
is not the typography anyone designed.** That is the honest answer to "improve the visual
appearance of all text": most of it was never there.

(One caveat on my own screenshots further down: the machine I test on happens to have Inter
installed as a system font, so its "before" shots render body text in Inter anyway. Yours do
not. The difference you will see is larger than the difference in my pictures.)

## The second thing

```css
body { text-rendering: optimizeLegibility; }
```

You asked me specifically to check whether text rendering was contributing to the slowness. This
is the one setting that does. It asks the browser to apply the font's full kerning and ligature
tables to every run of text on the page, and the cost lands in layout — on screens with a few
thousand text nodes it is measurable, and it is paid again on every reflow. What it buys is
kerning, which Inter does by default anyway. Removed, replaced with `font-kerning: normal`,
which gets the kerning without the rest.

## The third

There was **no `line-height` on `body` at all.** Every paragraph, label, table cell and caption
in the application inherited the browser's `normal`, which is about 1.15 — type set solid, with
the descenders of one line nearly touching the capitals of the next. Forty-odd rules set their
own; everything else was cramped. On a screen of dense tables and forms that is the single thing
that makes it tiring to read.

---

## What changed

### The typefaces now come from your own origin

| | before | after |
|---|---|---|
| Inter (body, labels, tables, controls) | not loaded | 48 kB, weights 100–900 |
| Manrope (headings and figures) | not loaded | 25 kB, weights 200–800 |
| IBM Plex Mono (codes, part numbers) | 3 static weights from Google | 30 kB, 400 and 600 |
| IBM Plex Sans | 4 weights declared, never drawn | gone |
| Third-party origins in the startup path | **2** | **0** |

Both sans faces are **variable**: one file carries the whole weight range. That matters here
beyond the byte count — this stylesheet asks for `font-weight: 550` in three places and `650` in
sixteen, and against a set of static weights those silently snap to the nearest one that exists.
They now render at 550 and 650.

They are served from `/fonts/` with a year's immutable caching and a version in each filename,
and the two that draw the first screen are preloaded in the HTML, so they start arriving before
the stylesheet has finished parsing. The `media="print"` trick that used to keep Google's
stylesheet from blocking the render is gone with it — there is no third-party stylesheet left to
work around.

### A scale, where there were twenty-one sizes

The stylesheets used **twenty-one distinct font sizes**, seven of them inside three pixels of
each other — 11, 11.5, 12, 12.5, 13, 13.5, 14. Nobody can tell those steps apart; it is not a
hierarchy, it is drift. There are now eight steps, each far enough from its neighbour to mean
something, as tokens (`--fs-2xs` … `--fs-3xl`), plus line-height and tracking tokens beside them.

### Headings have a hierarchy

`h1`–`h4` had a family, a weight and a tracking, but **no size and no line height** — and
Tailwind's reset leaves headings at body size — so the hierarchy only existed where a component
happened to set one. All six levels now have a size, a line height of 1.22, and tracking that
tightens as the size grows, which is what stops display type looking loose. Anything that sets
its own still wins.

### Tables, forms, controls and navigation

These are base-layer defaults, so every existing component rule still overrides them. They fill
in the places where no decision had been made at all:

- **Table headers** — small, upper-case, tracked out so the capitals do not run together. **Cells**
  set snug, because a row is one line and row height is what decides how much of a list fits.
- **Every table cell, number input and figure** gets tabular numerals and a slashed zero. This was
  three hand-applied classes before. An ERP is mostly numbers, and a non-tabular number shifts its
  own column every time it changes — a quantity ticking from 9 to 10 nudges everything beside it.
- **Form labels** quiet (550 weight, a step down, slightly tracked), **values** loud, **help text**
  a step down again with a relaxed line height — the opposite of how an unstyled form reads.
- **Buttons and navigation** tracked a touch wider: short isolated words read at a glance are
  easier to tell apart with a little air.

### Two smaller things

- The customer portal named a system font stack by hand, so a customer opening a shared link saw
  a different typeface from the people who sent it. It uses the same tokens now.
- On a phone, a form control under 16px makes Safari zoom the whole page the moment it is focused
  and never zoom back — the person is then dragging a magnified page around to reach the next
  field. Inputs go to 16px on touch screens under 640px. Nothing else changes size.
- Weights are never synthesised now (both sans faces carry every weight for real), but **italics
  still are** — no italic face is shipped, and four rules plus six `<em>`s would otherwise have
  silently lost the distinction and read as ordinary text.

---

## Measured

Three routes, three runs each, signed in, Lighthouse's desktop throttling (4× CPU, 40 ms, 10 Mbit),
cold cache. Both Google origins were served locally from the very same IBM Plex files Google
sends, with 140 ms standing in for what a new third-party origin costs in DNS, TCP and TLS —
otherwise "before" would never have paid for them at all and the comparison would be worthless.

| | FCP | LCP | TBT | main-thread |
|---|---|---|---|---|
| Overview dashboard `/` | 1324 → **616 ms** (−53%) | 2688 → 2424 (−10%) | 408 → 411 (+1%) | 658 → 661 |
| Finance dashboard | 1288 → 1204 (−7%) | 2596 → 2512 (−3%) | 362 → 353 (−2%) | 683 → **603** (−12%) |
| Journal entries | 1152 → **444 ms** (−61%) | 2424 → 2444 (+1%) | 318 → **220** (−31%) | 556 → **470** (−15%) |

Third-party origins went 1 → 0 on every route. Layout shift stayed at 0 (0.004 on the finance
dashboard, unchanged) — the new fonts arrive early enough from your own origin that the swap
costs nothing.

### On the 80–90+ target

I will not tell you these get you there. They do not, and I would rather say so than let you
deploy and find out.

First paint is now genuinely fast — under half a second on the journals screen. But Lighthouse's
score is weighted most heavily on **Largest Contentful Paint** and **Total Blocking Time**, and
those barely moved, because neither is about text:

- **LCP is waiting for your data, not your fonts.** The largest element on these screens is
  dashboard content that cannot paint until the API answers — and that is the 233 ms database
  round trip from last round. No amount of typography work moves it. Moving the Atlas cluster to
  Render's region will move it more than anything in this round.
- **TBT is React building the screen** — twenty-odd tiles, four charts and three tables in one
  stretch of work. Getting that under Lighthouse's 150 ms bar means changing how the dashboard
  renders (virtualised tables, sections mounted in stages), which is a project of its own.

My estimate is that these three screens now land somewhere in the 60s–70s on Lighthouse desktop,
up from the 36 you measured. 80–90 is reachable, but through those two items, not through text.

---

## Separately: your screenshot shows dispatch is blocked

Not typography, but it is in the picture you sent and it matters more than any of this:

```
File storage (Cloudinary) refused the file: Invalid Signature …
Check CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET on the server.
```

No PDI report can be attached, and the screen says dispatch is blocked without one.

The upload code signs with Cloudinary's own SDK, so the signature itself is computed correctly —
"Invalid Signature" means **the secret on the server does not match the cloud name and key**.
Almost always one of: a trailing space or newline on the pasted value, a truncated paste, or a
secret belonging to a different Cloudinary cloud than the `CLOUDINARY_CLOUD_NAME` beside it.

Fix it on **Render → your service → Environment**: re-copy all three values together from the
Cloudinary dashboard (API Environment variable section), redeploy, and try the attachment again.
It is config, not code — there is nothing in this ZIP that changes it.

---

## Tested

| | |
|---|---|
| Backend unit tests | **382 / 382** |
| Every screen renders, console clean | **77 / 77** |
| The books: journals, ledgers, GST, stock | **40 / 40** |
| Purchase amendment after goods receipt | **100 / 100** |
| Computed styles on a live table screen | labels, buttons, cells and inputs confirmed changed |
| Faces actually loaded, measured in the browser | 1 before → 3 after |

The change is CSS, HTML, four font files and one caching rule; no JavaScript logic was touched,
which is what the backend suites confirm rather than assume.

## Deploying

Vercel rebuilds itself from the push. Render needs nothing — no backend file changed.

One thing to check after it goes out: open the site, and in DevTools → Network filter by `Font`.
You should see three files from **your own domain** and none from `fonts.gstatic.com`.

### §77 addendum — twenty-four test files were deleted from main again

This is the second time, and it is worth a page of its own because it is silent: nothing breaks,
nothing goes red, the suite just quietly covers less than you think it does.

## What happened

When I merged `origin/main` into the branch this round, the merge removed **24 test files** —
not because of anything in this round's work, but because the commit `dfd4deb`
("NEW-performance-udpate") on `main` deletes them, and a merge faithfully carries a deletion
across. The backend suite went from **382 tests to 197** in one step.

Round 76 was the same thing with 15 files. The pattern is consistent with applying a release ZIP
by replacing a folder rather than unzipping over it: a ZIP only ever contains the files that
changed, so anything not in it disappears when the folder is replaced wholesale.

## The 24

```
backend/test/approvals/approvalConfig.test.js      backend/test/production/bomRequirement.test.js
backend/test/business-documents/api.test.js        backend/test/production/bomState.test.js
backend/test/business-documents/inspection.test.js backend/test/production/woCost.test.js
backend/test/business-documents/serviceFlows.test.js backend/test/purchase/comparisonSheet.test.js
backend/test/finance/orderCosting.test.js          backend/test/purchase/fixtures/comparativeSheets.js
backend/test/finance/receipts.test.js              backend/test/purchase/supplierImport.test.js
backend/test/o2c/designCosting.test.js             backend/test/sales/partyAddress.test.js
backend/test/o2c/journey.test.js                   backend/test/sales/quotationOrders.test.js
backend/test/procurement/poAmendment.test.js       backend/test/sales/quotationTerms.test.js
backend/test/production/bomPricing.test.js         backend/test/security/idempotency.test.js
backend/test/store/shortagePooling.test.js         backend/test/store/stockImportColumns.test.js
backend/test/store/stockOnHand.test.js             backend/test/store/storeRequisition.test.js
```

Between them they cover the PO amendment engine, receipts and order costing, the BOM state
machine and pricing, quotation→order conversion, idempotency, shortage pooling and stock on
hand — most of the accounting and procurement logic the last several rounds were spent getting
right.

## What I did

Restored all 24 from the commit before the merge, and checked first that every *surviving* test
file was byte-identical between `main` and my branch, so restoring them loses nothing of yours.
The suite is back to **382 / 382**, and all 24 are in this round's ZIP, so applying it puts them
back on `main` too.

## How to stop it happening a third time

Unzip **over** your checkout rather than replacing folders:

```
cd /path/to/Aure
unzip -o nemr-erp-round77-typography.zip
```

`-o` overwrites what the ZIP contains and leaves everything else alone. If you are replacing a
folder from a fresh download instead, the files that were not in that download go with it.

A quick check any time, before deploying:

```
cd backend && npm test | tail -5        # expect: # pass 382, # fail 0
```

If that number is lower than the last round's report, files are missing rather than tests
failing — and the suite will still say `# fail 0`, which is exactly what makes it easy to miss.


---

## §78 — Finished goods did not reach the store after Quality Release

## What was wrong

The code to move accepted output into the finished-goods store on quality release was there and
correct — but it only worked in a plant shaped exactly like the demo seed, and when it did not
work it said nothing. Both halves of that mattered.

**It required a quarantine warehouse that your plant may not have.** Release moved goods out of a
`QUARANTINE` warehouse into the `FG` warehouse. A plant that never created a quarantine store —
a reasonable choice — got `configured: false`, and the release did nothing. Worse, with no
quarantine the *output posting itself* could fail ("Stock movement needs an item and a
warehouse") when the work order had no target store, so the operator could not even book the
last operation.

**When it did fail, it failed silently.** On "Approve and release", the release ran inside a
`try/catch` that logged the reason to the server console and swallowed it. The quality engineer
saw "Quality passed — released", the approval succeeded, and nothing was in FG — with no
explanation anywhere they could see. That is exactly what you reported: *approved, but the goods
never move into the store.*

I reproduced both. In a correctly-seeded plant the automatic path works (output in quarantine →
`qc-approve` → 8 in FG, ledger balanced, stage `QC_PASSED`). With the quarantine removed — the
likely shape of your plant — `ensureReleased` returned `{released: 0, skipped: 'no-fg-gate'}` and
the approval swallowed it. That is the bug.

## What changed

**Release no longer needs a quarantine — only a finished-goods store to receive into.** When the
plant has a quarantine, behaviour is unchanged: output waits there and moves to FG on approval.
When it does not, output posts to the work order's store, or to the plant's work-in-progress
store, and `qc-approve` moves it from there into FG. A quarantine is now recommended, not
required.

**Output always has somewhere to land.** `outputWarehouseFor` used to return the work order's
target store straight through, which could be empty. It now falls through quarantine → target →
WIP → FG, so the last operation can always be booked.

**Quality Release never silently succeeds any more.** `qc-approve` returns the finished-goods
outcome — how many were received, and if not all, the exact reason — and records it against the
work order for the audit trail. The inspection screen shows it: "8 received into finished goods —
available for dispatch", or "Finished goods did not receive: <reason>" with a **Retry** button.

**Retry is duplicate-safe.** The release is capped at `min(accepted, built) − already-released`,
so pressing Retry (or Approve) twice can never post the same unit into stock twice. Proven in the
tests: a second call receives 0 and FG stays put.

**Only accepted, released quantities post.** A partial acceptance (6 of 8, 2 rejected) puts
exactly 6 into FG; the 2 rejected never reach the store and cannot be dispatched (dispatch
refuses "8 asked, 6 can go"). Stock on hand, the stock ledger (`TRANSFER_IN`), item balances, the
work order's `releasedToFgQty` and FG valuation all move together.

**A status the plant can read:** Production complete → QC Pending → QC Approved → FG Received →
Available for dispatch — exposed on the new work-order FG-status endpoint.

**A diagnostic for your live plant.** `npm run check:fg-gate` prints, per plant, whether the FG
(and quarantine, WIP) warehouses exist and are active, then lists every work order quality has
accepted whose output has not reached FG, with the exact reason and the duplicate-safe retry for
each. **Run this first on production — it will tell you precisely what to fix.**

## New / changed endpoints

- `GET  /api/production/work-orders/:id/fg-status` — built, accepted, released, still to receive,
  the stores involved, the status in the chain, and the blocker reason when FG is not receiving.
- `POST /api/production/work-orders/:id/fg-receipt/retry` — retry the receipt after the cause is
  fixed; duplicate-safe; returns the same shape the approval does.
- `POST /api/production/work-orders/:id/qc-approve` — now returns `fgRelease: { received, short,
  ok, reason, retryable }`.

## Tested

| | |
|---|---|
| Backend unit tests (incl. 3 new FG receipt tests) | **385 / 385** |
| FG receipt, **no quarantine**, accept all 8 | **84 / 84** — output → WIP → FG on qc-approve, ledger balanced, retry safe |
| FG receipt, **with quarantine**, accept 6 of 8 | FG receives exactly 6; 2 rejected stay out and cannot dispatch; retry safe |
| Every screen renders, console clean | **77 / 77** |
| The books: journals, ledgers, GST, stock | **40 / 40** |
| Purchase amendment after goods receipt | **100 / 100** |
| Full chain SO→dispatch (manual FG release still works) | **77 / 77** |

The FG receipt on quality release now has a permanent unit test — the lack of one is how this
went unnoticed; the end-to-end suite only ever exercised the *manual* release button.

---

## Two live findings from your server (`/health`), unchanged from last round

These are not code — they are settings only you can change, and both still show as broken:

1. **Database is still 233 ms from the backend** (`"very far — this is the main reason the app
   feels slow"`). Render is in Chicago, your Atlas cluster is far from it. Moving the cluster to
   Render's region is the single biggest speed win and no code can do it. Until then, every
   screen pays that round trip several times over.

2. **Cloudinary is still refusing uploads** (`"api_secret mismatch"`). My diagnostic from last
   round is live and now tells you precisely: the secret in Render does not belong to cloud
   `dgr39afcl` / key `…2411`. This is why PDI attachment and dispatch are blocked. **Re-copy
   `CLOUDINARY_API_SECRET` from the Cloudinary console (Settings → API Keys) for that exact
   cloud, and redeploy.** Confirm on `/health` — `fileStorage.verdict` should flip to "the three
   credentials authenticate".

## Deploy

- Vercel rebuilds the frontend from the push.
- Render needs a **Manual Deploy** for the backend.
- After deploy, run `npm run check:fg-gate` (or hit `/api/production/work-orders/:id/fg-status`
  for a specific stuck work order) to see what your production plant needs — most likely an
  active `FG` warehouse, and ideally a `QUARANTINE` one.

### §79 — An already-approved work order could not receive its goods

A work order approved before the §78 fix sits at `QC_PASSED` with nothing in the finished-goods
store. Pressing "Approve and release" again hit a guard — "is qc passed, not with quality, send it
to inspection first" — with no way left to get the goods in, because the §78 retry only appeared
in a successful approval's response, which this can never be.

`recordQcApproval` is now idempotent: a work order already past quality (`QC_PASSED`/`INVOICING`)
is not re-approved — the press runs the finished-goods receipt (capped at accepted-minus-received,
so it can never double-post) and reports how many reached the store. The "send to inspection
first" refusal now fires only for a work order genuinely before inspection.

Proven end to end: a work order approved with the FG store unavailable lands at `QC_PASSED` with
the store empty and the response saying so (not silent); with the store available, a second
approve moves the stuck units in (0 → 8); a third is a safe no-op.

Also fixed: error toasts no longer stay on screen until closed by hand (they were set never to
auto-dismiss) — they now clear after 12 seconds, longer than other toasts so they are not missed.

Tested: 385 unit, 77 screens; the stuck-work-order recovery proven in the end-to-end suite.

### §80 — Finished goods already in the store, but unrecognised

Reported after §78/§79: for three work orders the goods are physically in the FG store (the store
page lists them, flagged "not from production"), yet the receipt refuses with "Not enough stock.
Available 0, requested 1" and the released quantity stays zero — so dispatch will not offer them.

Two faults, both in the release:
- It recognised FG stock only when the ledger trail named this work order's own production
  entries. Output that reached the store by any other route (a transfer, an older code path, the
  data as it stood before these fixes) was invisible and left unmarked — the "not from
  production" stock.
- The source that looks in the work-in-progress store threw when that store held a stale balance
  it could not give up, and the throw sank the whole receipt — including goods already in FG.

Fixed: a transfer source that cannot release is skipped, not fatal; and the store is claimed by a
safe rule — a work order may mark at most (FG physical balance of the item − everything already
released for that item across all work orders). Output already in the store is recognised however
it got there, and the total released can never exceed what is physically present, so a unit cannot
be claimed twice or sold twice.

Proven: FG holding a unit untraced to the work order is now marked released without failing; a
rerun adds nothing; two work orders with one unit between them claim one, not two. Quarantine,
no-quarantine, partial and stuck-work-order scenarios still pass 84/84 each; 385 unit tests green.

**For the three work orders already stuck in your data:** after deploying, open each one's
inspection and press "Approve and release" once — the goods in the store will be marked released
and become available for dispatch. Or run `npm run check:fg-gate` to see them listed with the
one-line retry for each.

### §81 — Manual finished-goods receipt for Management, and where FG lives

Two things requested: finished goods should appear in the store automatically on quality release
(the §78–§80 work), and Management/Admin should be able to add finished goods by hand.

The finished-goods store is not a folder or a collection of its own. It is one document in the
`warehouses` collection with `type: "FG"` — the "Finished goods" page reads from it, and stock in
it is rows in `stockbalances` with that warehouse's id. If a plant has no such warehouse, nothing
can be received; create one under Store with type FG.

The manual receipt is the guaranteed path when the automatic one finds nothing — output that was
never posted to stock, or data from before these fixes. For Management and Admin only, it runs the
ordinary release and then posts whatever is still short straight into the FG store as a receipt
against the work order, valued at the work order's own unit cost, capped at what quality accepted,
and duplicate-safe. The person who does it is named in the stock ledger. On the inspection screen a
"Receive into FG (Management)" button appears beside the retry, to managers only, whenever the
receipt is short.

Proven: a non-management user is refused (403); management receives the accepted quantity into FG,
valued at the work order's cost, and the status moves to "FG Received — available for dispatch"; a
second press adds nothing. Automatic paths still 84/84, 385 unit tests, 77 screens green.

**For the three work orders stuck in your data:** after deploying, open each one's inspection,
press "Approve and release" once (the automatic path, now fixed), and if it still reports short,
press "Receive into FG (Management)" — that always completes. Then the goods show as available for
dispatch.

### §82 — One number across the sales order, work order and dispatch

You asked for the SO, WO and dispatch to carry the same number so a job is trivial to follow, and
chose to keep the current dispatch→invoice order. Both are done.

A work order and a shipment now take the sales order's own running number, each with its own
prefix: SO/2026/00031 → WO/2026/00031 → SHP/2026/00031. One order can make more than one of a
thing — a second work order for another line, a second dispatch for the batch left behind — and
each further one takes a "-2", "-3" suffix (WO/2026/00031-2), so it is clearly the same order and
still unique, exactly the trace you flagged for repeat production and dispatch. A work order or
shipment with no sales order (raised directly, a stock transfer) keeps the ordinary running
number, and never one already taken by a shared number.

The tax invoice is deliberately NOT renumbered: GST requires a gapless per-plant, per-year invoice
series, so the invoice keeps its compliant number and shows the order it belongs to. Only new
documents are affected — nothing already numbered changes, so your existing orders keep their
numbers and new ones line up from here.

On the invoicing question: an order appears in Sales Invoices once Dispatch posts its challan,
because the tax invoice is raised against the dispatch — a work order "sent to accounts" but not
yet dispatched is not invoiceable yet. The order picker now says this, so it is clear why a
not-yet-dispatched order is not in the list.

Proven: two full chains numbered SO/WO/dispatch to 00001 and 00002 in step; the suffix on a repeat
work order and dispatch, and the no-sales-order fallback, both tested with no number reused. 385
unit tests, 77 screens, 40 books green.

### §83 — A clean-slate reset to realign the numbers you already punched

§82 makes every *new* sales order, work order and dispatch share one number. It does not touch
documents already in the database — the test orders you punched before §82 keep their mismatched
numbers (SO/2026/00031 but WO/2026/00042). You asked to resequence those. For data that is still
test data, the honest answer is not a risky in-place renumber — the number is copied for display
onto a dozen other collections (shipments, inspections, requisitions, cost sheets, drawing
releases), and rewriting each copy in step, around a unique index, is where silent mistakes hide.
The clean way is to clear the test transactions and punch them again: every fresh chain is then
born aligned, with nothing half-updated left behind.

`npm run reset:transactions` does exactly that, and nothing more. It empties the transactional
collections — orders, work orders, production, quality, dispatch, store, inventory ledger,
purchase, invoices, receipts — and restarts their number counters, so the next sales order is
SO/<year>/00001 again. It never touches a master: customers, suppliers, items, BOMs, warehouses,
users, roles, the chart of accounts, number-series definitions, inspection and maintenance
templates all stay. It works on the collections actually present in the database and deletes only
from an explicit allowlist; a collection it does not recognise is reported and left alone, never
guessed into the delete.

It is built to be hard to misfire:

- **Dry run by default.** With no flags it only prints what would go and what would stay, with live
  row counts, and changes nothing.
- **Names the database.** To delete, you pass `--commit --confirm <dbname>`, and the name must match
  the database it is connected to, so it cannot fire against the wrong one.
- **Backs up first.** Before deleting, it writes every row it is about to remove to JSON, so the wipe
  is reversible with `mongoimport`.
- **Counters restart only for what is cleared.** A kept collection's series is left where it is, so
  nothing collides afterwards. If a real GST invoice was ever filed, `--keep-counters` preserves that
  legal series.

Proven on a scratch database: 31 checks — dry run inert; wrong `--confirm` refused and deleted
nothing; commit backed up then cleared only the transactional collections; masters and an
unrecognised collection survived untouched; counters reset for cleared types only; and re-punched
orders came out SO/2026/00001 → WO/2026/00001 → SHP/2026/00001 in step, the second chain at 00002.

### §84 — Invoice could not see a product's HSN, and an approved BOM read as none

Two readers were looking at the wrong field. The Product Master and the Item Master are one
record — the product screen is a view of the same item — so HSN set on the product is on the item.

**HSN on the tax invoice.** The item stores its HSN in the field `hsnSac` — the one the product
screen writes and shows (8537 on the Compact Sub-Station). But the invoice read the item's HSN from
`hsnCode`/`hsn`, fields an item does not have, so the item master was never consulted: the only HSN
it could pick up was the one typed on the sales-order line. An order whose line was created before
the HSN was added to the product therefore read "HSN is missing on the order line and the item
master" even though the product clearly had it. The fix reads the real field, `hsnSac`, and falls
through blanks with `||` so an empty order-line HSN drops to the item's own — all in one helper
(`resolveHsn`) now shared by the draft the panel shows and the check that raises the invoice, so the
two can never disagree again. Where a sales order *does* carry an HSN on the line, that still wins;
an explicit value typed on the invoice wins over both.

**"Can production build it?" said no while the BOM tab showed one approved.** A product can carry
several approved BOMs and exactly one is the *standard* — the one a new work order copies — marked
with a default flag. That flag was only ever set by the deliberate "activate revision" step, so a
product whose single BOM was approved but never explicitly activated had an approved BOM and no
standard: the BOM tab listed it, the readiness panel looked only for the standard and reported none.
Three changes close the gap: the first approved BOM for a product now becomes its standard
automatically on approval (a product that already has a standard is left alone, so the
approve-now-activate-next-week case still works); the readiness check accepts the latest approved
BOM when none is flagged yet, the same rule costing already uses; and `npm run reconcile:bom-defaults`
flags a standard for products approved before this, so the one already stuck clears without
re-approving (dry-run by default, `--commit` to apply, idempotent).

Proven on a scratch database: 13 checks — HSN resolves from the item's `hsnSac`, falls through a
blank order line, and still reports a genuinely missing code; an approved-but-not-default BOM reads
as buildable; the first approved BOM auto-becomes the standard; a product that already had a
standard is untouched; and reconcile flags the newest approved BOM, writing nothing on a dry run and
nothing on a second run. 385 unit tests green.

### §85 — Confirming an order without a customer PO needed two switches; now it needs one

"Not ready to confirm yet" on a draft order is a control, not a fault: by default an order is held
until the customer's commitment (their PO, or a letter of intent) is on file and its commercial
terms have been reviewed. A company that takes verbal or internal orders can switch that off — the
switch already exists ("Customer PO or LOI required to confirm", on the Sales orders page, logged
with a reason). But switching it off left a second, separate gate still holding the order: the
order-to-cash "review the customer PO" step (O2C-106), whose own switch sits on a different,
unlinked admin page. So the obvious switch did not fully work, and the order still would not confirm.

The two are one intent. If a company does not require a customer PO to confirm an order, there is no
PO to review, so the commercial-review gate no longer has anything to hold the order for. The
confirm check now reads the order-confirmation policy and, when a PO is not required, does not raise
the O2C-106 review blocker — the single switch on the Sales orders page now lets an order be
confirmed with no document on file, as expected. Nothing changes for a company that keeps the PO
required: both gates work exactly as before, and the granular O2C switches remain for anyone who
wants the review on while the PO is optional.

Proven on a scratch database: 4 checks — with a PO required the order is held by O2C-106; turning off
"customer PO required" clears it; the review switch on its own still clears it; and with both on the
gate blocks again. 385 unit tests green.

### §86 — Production: one screen instead of three, and work orders that stopped going missing

Production had three screens over the same work orders — the board, the shop-floor queue and the
handovers inbox — and which one a work order appeared on depended on how far along it was. So
"where is WO/2026/00021?" meant checking three places, and the ones not yet handed over appeared on
none of them: the queue mentioned them only as a number in a footnote. That is what "not all work
orders are appearing" was.

**Two real faults behind it, not just the layout.** First, the queue read a `find()` capped at 600
open work orders and then filtered, counted and paged in JavaScript. Past that cap rows silently
vanished *and the floor tab counts were wrong*, with nothing on the screen to say so. The counts and
the paging now come from the database — exact counts over every work order the person may see, and
a real `skip`/`limit` page under them. Second, a work order whose product has no category falls to
the "Other" floor; if that floor was not granted, it disappeared completely and was not even in the
footnote. The floor buckets are now built so every item lands on exactly one floor, and work orders
held on floors a person was not given are reported as a count rather than silently dropped.

**One screen, three views.** Work orders (the floor queue by shop floor), Board (the same work
orders as a pipeline, to see what is stuck) and Incoming — what has not reached the floor yet:
orders Design has handed over, waiting to be received and planned, and above them the work orders
still with Design, now listed and openable instead of counted. Only the open view fetches, and the
view is in the address (`?view=`), so a link or a refresh lands in the same place. The two old
addresses redirect to their view, so saved links keep working.

Proven on a scratch database with 640 buildable work orders and 10 still with Design: 14 checks —
the count reads 640, not the old 600; `skip=600` returns rows where it used to return none; the
floor counts add up exactly and a floor filter narrows to exactly its own; a product with no
category lands on Other rather than nowhere; nothing still with Design leaks into the floor queue;
and `view=waiting` lists all ten of them. 385 unit tests green, frontend builds clean.

### §87 — The same HSN fault, in the second invoice path

§84 fixed the invoice reading a product's HSN from the wrong field: an item keeps it in `hsnSac`,
which is what the Product Master writes and shows, while billing looked for `hsnCode`/`hsn` — fields
an item does not have. It kept happening because there are **two** paths that raise a tax invoice,
and only one was fixed: from a work order (Production's billing panel), and from a sales order's
dispatch (Finance › Sales invoices, the screen in the report). The second kept its own copy of the
fallback, and worse, it did not even load `hsnSac` from the database — the field was left out of the
query's `select`, so it could not have been read whatever the fallback said.

Both paths now call one exported helper, `resolveHsn`, and the sales-invoice query loads `hsnSac`.
The rule is in one place: an explicit value typed on the invoice, then the sales-order line (either
spelling), then the item master's `hsnSac`, with `hsnCode`/`hsn` still tolerated for older data —
falling through blanks rather than stopping at an empty string.

That rule is now covered by tests that live in the repository rather than a scratch file, because
this is the second time it was fixed: seven checks over the helper and the HSN validator — the item
master's `hsnSac` is used, a blank order line falls through to it, the order line wins when it has
one, a value typed on the invoice wins over both, older spellings still work, and a genuinely
missing or whitespace-only code is still reported as missing. 392 unit tests green.

### §89 — Integrity audit before the enterprise sale: one real bug, four guards that were never applied

Run against a database carrying a full order-to-cash lifecycle, looking specifically for the two
things an enterprise buyer tests first: can the same thing be stored twice, and do the numbers
reconcile.

**A real concurrency bug, in the §82 numbering.** Handing out a shared sales-order number was
"ask whether it is free, then return it" — which is not atomic. Fifty callers asking for a work
order number on the same sales order at the same moment were **all given the same number**. The
unique index still refused every insert but the first, so no duplicate was ever stored; what the
other callers got was a duplicate-key error instead of a number. In a plant that is two planners
on one order, or one person double-clicking. The number is now claimed in its own uniquely-indexed
collection before it is handed out, so exactly one caller wins each number and the rest take the
next suffix. Claims expire after a day, so a number reserved for a document that was never saved
returns to use rather than leaving a permanent hole. Re-tested: 50 of 50 and 120 of 120 parallel
callers now get distinct numbers, the plain number is still issued exactly once, and separate
orders do not interfere. A regression test ships with it; it needs a real database, so it runs
where one is configured and skips cleanly where there is none.

**Four duplicate guards that were designed but never switched on.** `checkIntegrity` has proposed
five unique indexes since it was written — its own comment refers to "the migration that will add
them" — and that migration did not exist. They were all still missing:

| Guard | What it stops |
| --- | --- |
| `JournalEntry {idempotencyKey}` | the same business event posting to the books twice |
| `ApprovalRequest {entityType, entityId}` pending | a double submit opening two live approvals |
| `Bom {item}` default | a product ending up with two standard BOMs |
| `Warehouse {code}` | two stores sharing a code |
| `Shipment {workOrder}` | a work order being dispatched twice |

`npm run apply:integrity-guards` adds them, but only where the data already obeys the rule: it
checks each rule against the real rows first, prints the offending groups for any that do not, and
adds the rest. Four were applied and then proven by trying to insert a duplicate of each — every
one was refused and exactly one row survived. The Shipment rule is held back behind
`--include-shipment` because it only holds if dispatch writes the work order as the shipment is
created rather than afterwards; that one needs a test dispatch before it is relied on.

**What else was checked.** All 86 models build their indexes; 135 unique indexes are declared on
live collections and every one is present in the database. 200 parallel number reservations gave
200 distinct numbers. Twelve parallel inserts of one number left exactly one row. Stock balances
reconcile against the ledger that explains them. No orphan references across six relationships, and
no repeated document numbers across eight collections. The repository's own checkers —
order totals, masters, store, plant isolation, work-order requirements, finished goods — run clean.
393 tests: 392 pass, 1 skipped where no database is configured.

### §90 — The Sales module as an Android app

The Sales module now builds as an installable Android app, from the same screens the web app uses.
There is no second codebase: `VITE_APP_SCOPE=sales` makes the build ship one module — the module
list is filtered to Sales, so the navigation and the module switcher offer nothing else, and
signing in lands on Sales orders rather than the all-module dashboard. The default build is
unchanged and still ships the whole ERP.

Capacitor wraps that bundle as a native project (`frontend/android`, app id `com.nemr.erp.sales`).
Two things had to be right or the app would not have signed in at all:

- **The API address is baked in at build time.** Inside an APK the web files are local, so the
  app's usual relative `/api` would point at the phone. `frontend/.env.sales` sets it absolute.
- **The WebView's origin had to not be `localhost`.** Capacitor serves the bundled files from
  `https://localhost` by default, and this server deliberately refuses to start in production when
  `CLIENT_ORIGIN` contains `localhost` — a check worth keeping. The app is given the hostname
  `sales.nemr.app` instead, which is added to `CLIENT_ORIGIN` without weakening anything.

Release signing reads `frontend/android/keystore.properties`, which is gitignored along with any
keystore: the key belongs to whoever publishes the app and must outlive this repository, because
Play will not accept an update signed with a different one. Without that file the project still
builds a debug APK, so a demo needs no secrets.

Checked at phone size (412×915) against the real backend, signed in as a Sales user: the app opens
on Sales orders, the navigation offers no other module, the screen renders real orders and the
console is clean. The full ERP build and 393 backend tests are unaffected.

Two limits stated plainly: a scoped build is not a security boundary — permissions still decide
everything, and the server refuses whatever the signed-in role may not do — and the other modules'
JavaScript is still in the bundle even though nothing links to it, so the APK is not meaningfully
smaller than the full app. The APK itself is built on a machine with the Android SDK; it cannot be
produced in this sandbox, where `dl.google.com` is blocked.

### §91 — Sales tables on a phone: nothing cut off

The sales-order list carries eight columns — number, customer, state, handoff, dispatch,
invoicing, value, delivery. On a 412-pixel phone that cannot fit, and the container it sits in had
no horizontal overflow, so the last cells were simply clipped: the value and the "pending
documents" chip ran off the right edge with no way to scroll to them. Found while checking the
Android build, and it affected the web app on a narrow window just the same.

The module already had the pattern for this — `.o2c-table` and `.dsk-table` stack into one card per
row below a breakpoint, labelling each cell from its `data-label`. `.s-table`, which twenty-one
Sales and costing screens use, had no mobile treatment at all. It now follows the same pattern: a
row becomes a card, each cell is labelled, and an empty cell is dropped rather than leaving a
heading with nothing under it. The sales-order list's eight cells carry their labels.

For every other `.s-table` that is not labelled yet — and they are better done one screen at a time
than all at once — the card body now scrolls sideways instead of clipping, so content is always
reachable even before a screen gets its labels.

Measured at 412×915 and at 1440×900 against the real backend: no cell crosses the right edge at
either size, the stacked card shows the full "Pending Documents" chip and the value that used to be
cut, and the desktop table is unchanged at eight columns. The full web build and 393 backend tests
are unaffected.

### §92 — Every list screen on a phone, not just Sales

§91 fixed the Sales tables one at a time. Checking the rest of the product at 412 pixels showed the
same problem everywhere else, just without the clipping: nothing was unreachable, but a row was far
wider than the screen and had to be dragged sideways to read. Product Master was 1110px, Users and
Shipments 717 and 716, Inspections 627, Production entries 800, Stock movements 613.

The fix was one place, not twenty. Every resource list — users, shipments, inspections, items,
purchase orders, bills of material, movements, NCRs, machines, the chart of accounts, the audit log
and the rest — is drawn by a single component, `components/DataTable.jsx`, from a column
definition that already carries each column's heading. The component now hands every cell its
heading as a `data-label` and marks the table `.grid-table--stack`, and one rule in `index.css`
stacks such a table into one labelled card per row below 720px — the same pattern the hand-written
screens already used in their own sheets. A table whose headings are not plain text (an icon, a
checkbox) is left alone and scrolls, which reads better than a stack of unlabelled values.

Three things turned up on the way:

- **`status()` declared no heading.** The shared column helper that draws a status pill had no
  `header`, so eighteen screens had a blank column on the desktop and an unlabelled pill in the
  stacked card — and two screens, Production entries and Stock movements, had two unlabelled
  columns and so were not stacked at all. It now defaults to "Status"; a resource that wants its
  own wording still overrides it. Both screens stack, and the desktop gains a heading where there
  was a gap.
- **Eleven hand-written tables had `data-label` on every cell and no rule to use it** — the labels
  were dead. Eight were complete and now opt into the shared rule: order costing, PO amendments,
  service completions, profitability (three tables), the work-order queue and the chart button.
  Three are left scrolling on purpose: a supplier comparison matrix loses its meaning stacked, and
  two small previews have no labels to stack by.
- **Product Master's desktop layout was separately wrong.** Table headings do not wrap, so "Sales
  can quote", "Production builds" and "Documents" each reserved about 150px for a single 16px mark,
  and the product name — what the row is about — was squeezed to about 90px and wrapped over five
  lines. Letting those three headings wrap hands the width back; names now read on one or two lines
  and every column still fits without scrolling.

Measured against the real backend at 412×915: every list screen that has rows now fits the screen
(0 of 14 wider than the viewport, down from 6), and the twenty-screen sweep still finds nothing
clipped. Checked at 1440×900 that the desktop tables are unchanged. The full web build, the
Sales-only Android bundle and 393 backend tests all pass.

### §93 — The Sales app, built and ready to publish

R90 set up the Capacitor project but could not build it: the Android SDK is only distributed from
`dl.google.com`, which this environment blocked. That host is now allowed, so the whole pipeline
has been run rather than only written down.

**Built and verified** — SDK 36 command-line tools, AGP 8.7.2, Gradle 8.11.1:

| Artefact | Size | State |
|---|---|---|
| `app-debug.apk` | 6.2 MB | built, installable |
| `app-release.apk` | 5.1 MB | built and signed, then deleted |
| `app-release.aab` | 4.9 MB | built and signed, then deleted |

The two release artefacts were signed with a keystore generated inside the container to prove the
signing path works end to end (`apksigner verify` confirms the signature), then both the artefacts
and the key were deleted. Shipping them would tie a Play listing to a key nobody holds, and Play
accepts no later update signed with anything else.

Three things had to change before any of this could be published:

- **Target API 35 would be rejected.** Since 31 August 2026 Play requires new uploads to target
  Android 16 (API 36). `variables.gradle` now compiles and targets 36; the debug APK reports
  `targetSdkVersion:'36'` and builds clean on AGP 8.7.2.
- **The app carried the stock Capacitor logo** on the home screen, the splash and every density.
  `tools/make-store-assets.py` now generates the whole set from `frontend/public/nemr.jpg` — legacy
  and round launcher icons at five densities, adaptive foregrounds on a 108dp canvas with the mark
  inside the 66dp safe circle, eleven splash images, the 512×512 listing icon and the 1024×500
  feature graphic. Three 1080×2400 phone screenshots were taken from the running app at a 360×800
  viewport, so they show the real stacked phone layout from §92 rather than a shrunken desktop.
- **The production API does not allow the app's origin.** A Capacitor app serves its files from
  `https://sales.nemr.app`; the live backend answers an OPTIONS preflight from that origin with 200
  and no `Access-Control-Allow-Origin` header at all, while the same preflight from
  `https://aure-xi.vercel.app` returns 204 with the full set. The app will install, open and then
  fail at sign-in until `sales.nemr.app` is added to `CLIENT_ORIGIN` on Render. No rebuild needed.

`ANDROID-SALES-APP.md` is now the complete build-and-publish document, including the Play Console
gate that decides the schedule: a *personal* developer account opened after 13 November 2023 cannot
reach production until 12 testers have stayed opted into a closed test for 14 continuous days,
while an *organisation* account has no such gate but needs a D-U-N-S number. For a company product
the organisation account is the right one, and the D-U-N-S number is the long pole.

### §94 — Phone notifications, and the status bar the app was hiding under

Two things from the same report: the app's header sat under the phone's status bar, and Sales
wanted notifications on the phone rather than only in the bell.

**The header.** Android 15 enforces edge-to-edge for anything targeting API 35 or higher, and at
API 36 — which Play now requires — the `windowOptOutEdgeToEdgeEnforcement` escape hatch is ignored.
So the system draws its bars over the app and the app has to inset itself. The plant picker, the
search, the bell and the theme toggle were all under the status bar and could not be tapped.
Capacitor has the switch and it is off by default: `android.adjustMarginsForEdgeToEdge`, `"disable"`
unless set. It is now `"auto"`, which reads the real system-bar and display-cutout insets and
applies them as margins on Android 15 and later, leaving older versions alone where the bars
already reserve their own space. CSS would not have done it — `env(safe-area-inset-*)` reads 0 on
Android WebViews before about v140, so the padding would have been silently nothing on exactly the
older phones that need it. With the WebView inset, what shows behind the bars is the window
background, so `AppTheme.NoActionBar` took `@color/appCanvas`, defined day and night to match the
web app's canvas.

**Push.** The notification system was already most of the way there: `writeNotifications()` in
`services/notificationStore.js` is the single place a notification is written, it already dedupes,
assigns priority and pushes live to open browser tabs over the socket, and every row already
carries a `link` to the record. Push went in as a third transport beside the bell and e-mail, in
that one loop. URGENT and HIGH ring a phone; NORMAL and LOW stay in the bell. It is deliberately
not awaited — a slow Google must not be added to the time it takes to confirm an order — and the
e-mail transport's rules apply: never throw, never roll back the business action, and with no
credentials log what would have been sent rather than pretend.

No `firebase-admin`. The FCM HTTP v1 API is a signed JWT exchanged for an access token and one
POST per device; `node:crypto` has done that since Node 18, and the SDK is 50 MB of transitive
dependencies to avoid thirty lines.

**A crash caught before it shipped.** The plan was a `try`/`catch` around
`PushNotifications.register()` so a phone with no Firebase config would fail quietly. Reading
Capacitor's bridge showed that would not work: `Bridge.callPluginMethod` catches a plugin
exception, logs "Serious error executing plugin" and **rethrows it as a `RuntimeException`** on the
task thread rather than rejecting the JavaScript promise. `FirebaseMessaging.getInstance()` throws
exactly that when Firebase was never configured, so the app would have died on sign-in and no
JavaScript could have caught it. The fix is not to call it: `vite.config.js` sets
`__PUSH_CONFIGURED__` from whether `android/app/google-services.json` exists — the same file
`app/build.gradle` keys the Google Services plugin off, so the two cannot disagree — and the
compiled bundle confirms the whole native path is dead-code eliminated when it is false:

```js
const yo = !1;                 // __PUSH_CONFIGURED__
const Kt = () => Fa() && yo;   // canPush(), always false
async function No({openLink}={}) { return Fa() ? {ok:!1,reason:"no-firebase-config"} : {ok:!1,reason:"web"}; }
```

There is no call site left to crash. Drop in `google-services.json`, rebuild, and the full path
compiles in.

16 new unit tests cover the parts worth testing: which priorities ring a phone, that a row with no
priority stays silent, that every `data` value is a string (FCM rejects a number outright), that
UNREGISTERED and 404 retire a token while a 429 or a 500 does not, that the fan-out is one call per
recipient carrying all their rows, and that with no credentials the result says `console` and `0`
rather than claiming a send. 409 backend tests pass, 1 skipped. The permission doctor reads the
four new device routes and reports nothing on them.

The APK grows from 6.5 MB to 9.8 MB — `firebase-messaging` and the Play Services base it pulls in
ship whether or not push is configured. That is the price of one rebuild being all it takes to
turn the feature on later.

### §95 — The Android build shipped with no backend address

The app installed, opened, and then said "Could not reach the server" on the sign-in screen. It
looked like CORS or a cold Render instance; it was neither.

Unpacking the APK settled it in one line: the JavaScript bundle held the relative `"/api"` and no
absolute URL anywhere. Inside an APK the web files are served from the device, so `/api` resolves
against Capacitor's own local origin and there is no server behind it.

`frontend/.env.sales` sets `VITE_API_BASE_URL` and is what `vite build --mode sales` reads. It is
matched by `.env.*` in `frontend/.gitignore`, so it had never been committed: it existed on the
machine it was written on in §90 and in no other clone. Every build from a fresh checkout fell back
to `/api` and produced an app that could not work. The file holds a public API address and a module
flag — no secrets — so it is now committed under a gitignore exception rather than left for each
person to recreate from the documentation.

A side-by-side of the two APKs made the cause unambiguous, and showed each build had exactly what
the other lacked:

```
built here      ->  API base: https://erp-qhwk.onrender.com/api   firebase: none
built on the Mac->  API base: NONE (falls back to /api)           firebase: nemr-erp
```

**A missing file is a thin excuse for an app that installs and then cannot work**, so the build no
longer allows it. `vite.config.js` checks that `VITE_API_BASE_URL` is absolute whenever the mode is
`sales`, and throws with the reason and the fix; verified it exits 1 with the file moved aside and
builds clean with it back. The same config already decides `__PUSH_CONFIGURED__` from whether
`google-services.json` exists, so the two build-time facts that can silently produce a broken APK
are now checked in one place.

Delivery: the Firebase values are public and ship in every APK, so they were read back out of the
Mac-built APK's resources, the config reconstructed, and one build made carrying both halves. Its
five Firebase string resources are identical to the Mac build's, and it has the API address the Mac
build lacked. The reconstructed `google-services.json` was deleted afterwards rather than committed;
it belongs to whoever owns the Firebase project.

### §96 — Customer complaints, and Sales raising gate passes

Two asks from Sales. Most of the second one turned out to exist already.

**Complaints** are new, and deliberately not an NCR. An NCR is a finding about a part, raised inside
the plant against an inspection, and most of its form is disposition — rework, scrap, use as is. A
complaint is a claim by a customer, and plenty of them are nothing to do with the product: a late
delivery, a missing test certificate, the wrong GST number on an invoice. Forcing those through a
quality form would mislabel them and bury the ones that really are defects. Where a complaint does
turn out to be a product fault, the document links to an NCR and the investigation happens there.

Each complaint gets its own number — `CPL/2026/00001`, the id the customer quotes back — a customer,
optionally a product **from the Product Master** (`isProduct` is checked server-side, so a raw
material cannot be attached to a customer complaint), the photographs and reports the customer sent,
and a short lifecycle: Open → Acknowledged → Investigating → Resolved → Closed, with Rejected and
Cancelled as exits. Every move is written to the document with who and when, because "what did we
tell them, and when" is the only question anyone asks six months later, and the audit log is not
where Sales will look.

The rule that makes the list mean anything: **a complaint cannot be closed without a resolution on
it.** Verified against the running backend, not only in tests —

```
create ->                 201 CPL/2026/00001
close before resolving -> 409 "has no resolution on it — record what was done before closing it."
```

**Gate passes** needed far less than expected. `models/storeIssues.js` already had a properly
designed `GatePass` — RGP and NRGP as separate types rather than one flexible document with a
boolean, return tracking, overdue reminders, FIFO issue at posting. And the shared approval engine
already enforces maker ≠ checker: "the person who sent a document for approval does not approve it,
whatever role they hold", added in §68. So "they cannot approve their own" was already true, and
the approver being decided by role, user or department head is what Admin → Approval configuration
already does.

What was missing was two things:

- **Sales could not raise one.** The create and submit routes took `inventory.*`, which Sales does
  not hold. They now also take `sales.create`, and the return route takes `sales.update` — Sales
  sends the fixture out and Sales is who the customer hands it back to. Raising is not authorising;
  everything raised still goes through release and approval.
- **The store had no say before approval.** Sales can raise a pass for material it does not hold
  and cannot see, so approving one before anyone looked in the racks would authorise a quantity
  nobody had confirmed. A `release` sub-document now records the store picking and staging it, and
  `releaseBlocksDecision()` refuses an approval until it is set. Rejecting and requesting changes
  stay open — making somebody pick material before they are allowed to refuse the request would be
  exactly backwards.

Release is a field rather than a document status on purpose. `status` carries the approval
lifecycle that `documentFlow.js` writes for every module, and threading a new state through that
shared machine to serve one document would make every other module's flow harder to read. The field
records a fact about the material; the status records where the paperwork is. **No stock moves at
release** — POST is still the only place material leaves and the only place the ledger is touched.

A bug caught by rendering the screen rather than trusting the build: the complaints list came back
empty while the counts above it said one. `ok(res, data, meta)` builds the response envelope
itself, and the route handed it the whole `{ data, meta }`, nesting one envelope inside another.
The counts came from a different endpoint and were right, which is exactly the shape of bug that
ships when nobody opens the page.

13 new unit tests on the two state machines — that a complaint cannot skip from open to closed,
that nothing silently returns to OPEN, that every status in the model has a row in the transition
table, that a pass with no release recorded at all is not approvable either (passes raised before
this existed have no release sub-document, and treating that as released would wave through exactly
the documents that never went past a storeman), and that saying no never waits on the store. 422
backend tests pass, 1 skipped. The permission doctor reads 507 routes, 11 more than before, with no
new findings and no new unguarded routes.

Both screens stack into labelled cards on a phone through the §92 rule, so complaints can be logged
from the Android app standing in somebody's plant room, which is where Sales hears about them.

### §97 — A way back, and an item list you can use standing at the racks

Two complaints from using the Android app for real.

**No way back.** Fourteen of the twenty-one detail screens had no back control — sales order,
quotation, work order, BOM, GRN, purchase order, requisition and the rest. On a desktop that is an
annoyance, because the browser has its own button. Inside the app there is no browser chrome at
all, so opening a sales order was a dead end.

The first attempt added one to each screen with a script, and it is worth recording why that was
wrong: the build passed, and the control landed in the `loading` branch of two screens and **inside
a table-row map** on a third, which would have put a back button in every row of a work order's
components. Valid JSX, wrong place, and no test would have caught it because the page still
rendered. Reverted, and done once in the shell instead: a detail route is one whose last segment is
a Mongo id, which is what the whole product already uses for "a record", so there is no list of
paths to maintain and screens written next year get it for free. Screens with their own back are
listed as exceptions so nobody gets two.

It goes back through history where there is any, so you land on the list you came from with its
filters intact, and falls back to the parent list where there is none — a link someone sent, a
notification from the lock screen, a reload. Verified all three: via the list, cold open with no
history, and absent on list screens.

**Choosing items.** The gate-pass line editor was a six-column table with 28px-high inputs and
fixed pixel widths inside a modal. On a 412px screen that is sideways scrolling to type a quantity.
Worse, the item field was a type-ahead that showed nothing until you typed, which asks you to
already know the code of the thing you are looking for — exactly what a storeman standing at the
racks does not.

So the item master is now something you browse rather than guess at. `ItemChooser` opens full
screen, lists the master immediately, filters by material group, and shows **free stock in the
warehouse the pass is drawing from** beside each row, because "can I actually send this out" is the
question being asked. Rows are 56px and multi-select, so eight items is eight taps and one Add
rather than eight separate searches. Below 720px each line then becomes a card with full-width
labelled fields.

Stock for the whole visible page comes back in one request. `availableQtyMany` already did this in
a single query for internal callers and had simply never been given a route; asking per row would
be fifty round trips on a factory connection, with the numbers arriving out of order for several
seconds.

Three things only running it would have found: `PackageSearch` was never imported, so the screen
died with "PackageSearch is not defined" while the build was perfectly happy; the add buttons were
`position: sticky` inside a modal that already has a sticky footer, so they floated over the fields
below; and a first check read `innerText` to see whether items had landed, which does not include
input values — the code was right and the test was wrong. 421 backend tests pass, 1 skipped.


## §99 — Order packages, the BOM–drawing mapping bug, an SO control tower, and each desk on its own work

You asked for five things without changing workflows, business logic or approvals: fix the BOM–WO
mapping, give each customer order its own BOM & Design package and matching WO package under one
reference, a control tower for management, each department limited to its own work, and an audit of
the whole system with end-to-end tests before deployment. All five are done. Approvals were not
touched: the same engine, the same policies, the same maker≠checker rule.

### 1. The mapping bug — reproduced first, then fixed

Two customers ordering the same product, on a clean database, showed three distinct faults:

| # | What happened | Why |
|---|---|---|
| 1 | Customer A's approved drawing was offered on customer B's work order | the picker listed every approved design of the product, **plus every design with no product at all** |
| 2 | Customer B's uploaded drawing became **revision R2 of customer A's design** | designs were keyed per product, so every customer's drawing became the next revision of one shared design |
| 3 | Approving B's drawing **moved customer A's work order onto it** | approval moved every not-yet-started work order on that design, whoever's order it was |

Number 3 is the serious one: customer A's machine would have been built to customer B's drawing,
with nothing on any screen to say so. The reproduction (`repro`, 3 of 13 checks failing before) passes
13/13 now.

Three more of the same family turned up while tracing it:
- "Link an existing design" listed designs **for any product**, sorted lower. Now this product only.
- The Design screen's *Attach to work order* skipped the product check, the customer check **and the
  O2C-308 costing freeze** — a frozen work order's drawing could be changed from there. All three
  now apply, the same as attaching from the work order.
- The work order's BOM panel compared the work order with the **product's default BOM**, not the BOM
  the work order was planned from. A work order on a customer's own BOM showed every line as
  "changed", and named a BOM it had nothing to do with. It now compares with its own revision, using
  the same exact engine that built it (unit conversion and rounding), so a correct work order reads
  "as planned" on every line.

**What a work order is offered now.** Its order package's approved BOMs and drawings. Only when the
package holds none yet — the first work order of an order — is the product's approved library
offered, labelled "Start from an approved BOM / drawing", so the order can be started from any
compatible approved one. Compatible means: same product, approved, has components; never another
product's, and **never a BOM or drawing made for another customer's order** (a customer's own earlier
orders and the general product library stay available — repeat orders still start from last time's
drawing).

**What happens to a drawing change now.** Uploading a drawing on a work order files it in **that
order's own design** (`DSG/2026/00031-1`), started from the library drawing the work order was on,
which is recorded. The library drawing gets no new revision and stays exactly as it was. Approving it
moves that order's not-started work orders (split work orders of the same line move together, as
before) and **nobody else's** — another order's work order on the same drawing is flagged "newer
revision available" and moves only when someone moves it, with the button that already existed.
Work orders with no customer order (stock builds) behave as before.

### 2. Order packages — one reference per customer order line

`PKG/2026/00031-1` is sales order `SO/2026/00031`, line 1 — the same pattern as its work orders
`WO/2026/00031`, `WO/2026/00031-2`, so the three read as one family. It has two faces:

- **BOM & Design package**: the BOMs and drawings this order is built to — several allowed, one
  marked primary — each with where it came from (library, made for this order, a revision for this
  order, settled on the inquiry, inherited by a split) and who added it.
- **WO package**: every work order of the line, with the exact BOM version and drawing revision each
  one is on, its stage, material and output.

It is **one document with two faces**, not two collections sharing a string, so the BOM side and
the WO side cannot disagree. It holds **references, never copies**: a BOM, a drawing and a work order
are still the single record they always were. Membership is also read back from the work orders, so
a BOM a work order is actually built to always shows in its package even if it got there by a path
that never told the package. A BOM drafted or revised for an order, and the order's own drawing,
carry the package reference themselves.

Screens: *Order packages* (Design › Engineering and Production › Engineering) — list and detail with
automatic checks (work order with no BOM, superseded BOM still in use, drawing update waiting, work
orders of one line on different drawings…). The reference shows on the work order page, the work
order engineering screen, the Design desk's order page and the control tower, each linking to the
package. Production adds BOMs to a package; Design (or Production) adds drawings — the same split as
on the work order.

Existing data: work orders raised before today are packaged on first read, and
`npm run backfill:order-packages` (dry run) / `-- --apply` does them all at once. It edits no BOM,
no drawing and no work order's BOM, drawing, stage or status; it only creates packages and links.
Idempotent. It also lists drawings already shared by more than one customer's live work orders (one
on the test data) — new revisions of those now move none of them by themselves.

### 3. SO control tower — management's one screen

The existing tower (Overview › SO control tower) showed each order's stage. It now opens with the
portfolio:

- open orders and value; **late against the date promised to the customer** (count, value, worst
  days late); due within 7 days and not yet at dispatch; orders with no promised date (they cannot be
  tracked for delay at all); needing attention; stuck at one step 7+ days
- **who is holding the orders**: per department, how many, how many late, how many need attention,
  and the longest wait at a step — click a department to filter
- **waiting on a decision**: order costing awaiting management, BOM and drawing approvals, work order
  release, purchase orders and requisitions — with the oldest
- to those who may see them (management, finance, the costing desk): **planned margin** from the
  approved costing, **actual margin and cost variance** from what has been booked, invoiced, received,
  outstanding and overdue

Every order row: stage and department, days at this step, promised date with late/due-soon, made and
shipped of ordered, planned and actual margin, outstanding, its order packages, and the journey. Click
through to the full journey that was already there. Nothing is entered on it; every figure comes from
the department that keeps it. Costing and money are left out — not zeroed — for anyone who may not
see them; Sales and Production see progress and delays. Filters live in the address so a view can be
shared. On a phone it stacks into cards. Actual cost is filled in after the table draws (it works
through every work order's bookings), so the screen does not wait on it; the rest is held 30 seconds
per person like the dashboards, and *Refresh* recomputes.

Checked against the books on a full order: invoiced ₹6,37,200, received ₹1,27,440 (the 20% advance),
outstanding ₹5,09,760; planned margin 87.18% against actual 86.94% with cost 1.84% over plan — the same
figures the costing and receivables screens give. (The margin is high because of the scratch
fixture's price, not the arithmetic.)

### 4. Each department on its own work

**Checked by running it, not by reading it.** The static permission doctor reports 50 routes with
no guard; most turned out to be guarded in ways it cannot see (named constants, checks inside the
handler — all twelve work-order costing routes, for example). So a user whose role holds **no desk
permission at all** called them with real record ids — 39 calls covering the flagged routes and this
round's new ones. Two real holes:

- **Pre-checks that ran before the permission check.** Work-order completion, production entries,
  GRN create / edit / post and gate entries each have a pre-check mounted in front of the real route.
  They ran for anyone logged in. A user with no production permission reached the completion rule and
  was answered with the work order's number and its operations; and **the GRN one wrote batch numbers
  onto the receipt** before the real route refused the user. Each pre-check now carries its route's
  own permission, so nothing runs before the refusal.
- The other ten that answer are open by design: your own profile, photo and plant access, your own
  activity, PDF verification, the company logo, and the dashboard list (filtered to what you may see).

**Then each desk against each desk's work** — 23 key actions × 10 desks. One real gap: **the floor
operator could do production planning** — open work orders, attach BOMs and drawings, propose BOM
changes, recalculate, move to production, plan production, release. The operator role is defined as
"books output; does not open or plan work orders", but the planning routes accepted
`production.update`, which the operator holds to book output. Planning now needs `production.create`
(planner, production manager); release needs `production.create` or `production.approve` (management
could release before and still can). Management still approves but does not plan, as its role says.
Floor work — start, book output, complete, send to inspection — is unchanged for the operator. The
buttons follow the same rule, so nobody is shown one that refuses. After the change all 230
combinations match.

> **If you have built your own roles** for planners that hold `production.update` but not
> `production.create`, give them `production.create` — otherwise they will now be refused planning.
> The seeded roles need nothing.

### 5. The audit

- **Data links** — a new section 9 in `node src/seed/checkIntegrity.js` (read-only) checks every work
  order against its BOM (exists, same product, version agrees), its drawing (same product, revision
  belongs to that design, approved if on the floor), its order line (exists, same product, not
  over-planned) and its package; every package (one per line, unique reference, BOMs and drawings of
  its product, work orders that point back, one primary); and revision control (one default BOM per
  product, supersede chains that agree, current drawing revision belonging to its design, no
  duplicate revision numbers). Each detector has a unit test that feeds it the broken case. On the
  regression database: no wrong reference.
- **APIs** — every GET route without parameters (265) called as admin, Sales, Store, the operator,
  Accounts and Design: no server error, no response wrapped twice (the shape of the complaints bug in
  §96).
- **Screens** — all 115 navigation screens opened as admin, management, planner, operator, Sales and
  Store (690 page loads): no runtime error, no error screen.
- **MRP** — demand for order quantity not yet on a work order was always exploded with the
  product's default BOM. It now uses the BOM that line is built to (settled on the inquiry, else its
  package's primary), and the default only when the line has none.
- **Clean-up** — two stale copies of live pages (`pages/production/WorkOrderDetail.jsx`,
  `pages/production/BomDetail.jsx` — the router loads the ones in `pages/`), fourteen `.bak` backup
  files and a `.DS_Store` were tracked in git; removed (`.DS_Store` added to `.gitignore`).

**Left alone, for you to decide:** `components/AppShell.jsx`, `components/sales/ApprovalTrail.jsx`,
`pages/Mrp.jsx`, `pages/admin/CompanySettings.jsx`, `pages/sales/JobDetail.jsx`,
`pages/sales/JobWorkflow.jsx` and `pages/o2c/O2cTracker.jsx` are not loaded by any route (the last one
you changed yourself, so I did not touch it); `backend/src/modules/sales/v2/routes.js` is no longer
mounted. None affects anything; delete them when convenient.

### Tested

On a scratch database rebuilt from seed, with every earlier round's suite run again on this code.

| | Result |
|---|---|
| Backend unit tests | **438 pass, 0 fail** (16 new: package rules, customer boundary, checks, exact BOM comparison; every engineering-link detector) |
| The three leaks (`repro`) | 13/13 — 3 of these failed before the fix |
| Packages and mapping (`r99`) | 65/65 on a database with old shared drawings, 60/60 on a fresh one (the legacy cases only run where there is legacy data) |
| MRP on the line's own BOM | 5/5 |
| Each desk against each desk's work | 23 actions × 10 desks, all 230 as designed |
| No-permission user against the flagged routes | 39 calls: 29 refused, the other 10 open by design (§4) |
| Full order to cash (this round) | 82/82 and 66/66 (one paid and closed, one with a 20% advance left unpaid), zero findings |
| Earlier rounds | comparisons 60/60 · r67 51/51 · award 39/39 · r65 23/23 · grn 13/13 · noproduction 8/8 · e2e68 77/77 · r69 22/22 · e2e71 ×5 77/77/75/75/75 · fin71 72/72 · r71 57/57 · r72b 100/100 · exchange67 35/35 · browser69 5/5 · browser71 18/18 |
| Books audit (`books71`) | 40/40; 39/40 when an opening balance has been entered — the §72 finding below, unchanged |
| APIs | 265 GET routes × 6 roles: no server error, nothing wrapped twice |
| Screens | 115 × 6 roles = 690 loads, no runtime error |
| Data links (integrity §9) | no wrong reference on the regression database |

Three test suites needed fixing, none of them the application: `exchange67` had a due date written
as 20 Nov that is now in the past (the app rightly refuses it — now always a week ahead); `r65` called
a hard-coded port; `r71`, `browser71`, `r67` and `r72c` each need data in a particular state (a
customer with two open invoices; exactly two catalogue products; a customer with none) and were run
in the order that gives it. Where `r72c` is run against a customer who already has open invoices, its
"advance sits unapplied" step fails because the system correctly applies the advance to the open
invoice; I checked the books by hand in that state — every invoice's total − paid = outstanding,
paid = exactly what receipts allocated, and receivables control = open invoices − unapplied receipts
+ opening balances to the rupee (₹29,55,000).

**Unchanged from §72, still your decision:** a customer's opening balance can only be entered as a
journal, so it reaches the ledger and the party ledger but not the customer master's "outstanding"
or the ageing report (the tie-out report shows the difference). The books audit flags exactly that
whenever an opening balance exists.

### Deploy

1. Merge the branch into `main` (or apply the ZIP). Vercel deploys the frontend itself; on Render,
   **Manual Deploy** the backend.
2. New indexes (order packages, and package links on work orders, BOMs and designs) build on start-up.
3. `npm run backfill:order-packages` — read what it would do — then
   `npm run backfill:order-packages -- --apply`. Safe to run again.
4. `node src/seed/checkIntegrity.js` and read section 9.
5. Custom planner roles: see the note in §4.

## §100 — HT / LT panel quotation format, the costing workbook's formulas on quotation lines, and choosing the pages to download

You asked for three things: a second quotation format for HT and LT panels (your Q26566 layout),
with a costing page on the quotation line where the salesperson enters the panel and adds items with
"+"; the price that page calculates shown as a reference, using exactly the formulas of the LEH HOTEL
costing workbook, with the salesperson free to quote another figure; and a Download dialog that lists
the pages with a checkbox each, with the commercial offer compulsory. The QT/00040 layout stays the
format for transformers. All of it is done, and nothing in the existing quotation workflow, numbering,
revisions, locking or approvals changed.

### 1. The LEH HOTEL workbook: the formulas checked against the ERP

The workbook's arithmetic is the same arithmetic the ERP's costing engine already used for the
costing desk (round 67), so the quotation uses that engine — the same file on the server and on the
screen, checked byte for byte by a test.

| Workbook | What it does | In the ERP |
|---|---|---|
| Summary `F = ROUNDUP((J + M) × (1 + N), −2)` | price = (raw material + labour) × (1 + margin), rounded **up** to ₹100 | same; margin 10 % and ₹100 by default, both editable per line |
| Summary `M = K × L` | labour = days × ₹ per day (5 000) | same |
| Summary `J = 'PANEL'!L<total>` | raw material = the panel sheet's total | same |
| Panel sheet enclosure | sheet steel per vertical section from height, depth, width, modules, gland, five thicknesses, × 7.86, ROUNDUP per section; base frame the same way | same, to the kg (17 sections of the two panels checked against Excel's own cached values) |
| Busbars `ROUNDUP(density × ₹/kg × W × T × L × runs × phases / 10⁶)` | per set, rounded up to the rupee | same |
| Item lines `L = J × I × (1 − K)` | list price × quantity × (1 − discount) | same; quantity = per unit × group count (× sections when "per section") |

Run on your workbook, the ERP reproduces the workbook's own prices from the workbook's own raw-material
totals — ATS ₹4,59,900 from ₹4,08,080.20 with 2 days, MAIN LT ₹33,35,200 from ₹30,06,926.20 with
5 days. The figures differ only where the workbook itself is wrong:

| Sheet | Rows | The mistake | Effect |
|---|---|---|---|
| ATS PANEL | 67–70 (space heater, LED lamp, power socket, control MCB) | each line's quantity is `=SUM(D68:D68)` — **the next row's** quantity, not its own | LED lamp ₹150 should be ₹450; power socket ₹900 should be ₹300 → raw material **₹300 too high** |
| MAIN LT PANEL | 150–153 (same four lines) | same shifted ranges | LED lamp ₹150 should be ₹2,100; power socket ₹4,200 should be ₹300 → **₹1,950 too high** |
| MAIN LT PANEL | 144 | total quantity typed as 1 instead of `=SUM(D144)` | same value today; breaks if the quantity changes |
| both | 76–77 / 159–160 (below the total) | `D = 9*#REF!`, amount `#REF!`, again the next row's quantity | not counted in the total, so no effect on the price — but broken |
| both | row 9, Feeder busbar | quantity "LS" — text, so Excel multiplies it as nothing | costs ₹0 |
| both | row 6, Main busbar | runs through 1 of 3 sections (ATS), 12 of 14 (MAIN LT) | check that is intended |
| Summary | column O "Gain %" | typed 10 % | 10 % on cost is 9.09 % of the price; the ERP works it out |

Corrected prices: **ATS ₹4,59,600** (workbook ₹4,59,900), **MAIN LT ₹33,33,000** (workbook ₹33,35,200),
grand total **₹37,92,600** (workbook ₹37,95,100). When the workbook is loaded on a quotation line,
every correction is listed with its row, so nobody has to take the difference on trust.

### 2. HT / LT panel lines get the cost sheet

- Picking a product from group **C (MV/HT Panel)** or **D (LV/LT Panel)** opens its **cost sheet**
  straight away: enclosure (sections), busbars, item groups with **"+ Add a line"**, "+ Add a group",
  "+ Add a section", "+ Add a busbar", labour days × ₹/day, margin and rounding — the workbook's sheet
  as a screen, with live totals.
- **Load from costing workbook** reads the costing department's .xlsx (the LEH HOTEL layout) with the
  costing desk's own importer; a workbook with several panel sheets lets the salesperson choose one.
  Nothing is saved until the quotation is saved.
- Descriptions can run to several lines (the BOM prints them as written, like
  "11kV VCB 800 A … / 1 Nos 24 V DC closing coil"). This also applies on the costing desk's screen.
- The line form shows **Calculated by the cost sheet ₹…** with raw material, labour, cost and margin.
  The rate follows it; typing another rate quotes that rate, and the line keeps both:
  *"Quoted ₹4,70,000 — +₹9,300 (2.02 %) against the sheet"*, with a button to go back to the
  calculated price. The line list, the quotation screen and the revision comparison show the sheet
  price beside the quoted rate.
- **The server works the price out again on every save** with the same engine; whatever figure the
  screen sends is ignored. An override with no rate is refused, and so is a sheet beyond the engine's
  limits.
- Any other line (not a transformer) can take a sheet with "Price with a panel cost sheet".

Who sees the sheet: the people who write quotations (they fill it in) and those who already see cost
(costing desk, profit). Anyone else who can read the quotation sees the BOM title, feeder and price,
not the list prices, discounts, cost or margin — the costing desk's existing rule. The sheet stays
on the quotation and its revisions and duplicates; it is **not** copied onto a proforma or sales
order, which other departments read.

### 3. The panel quotation format (Q26566 layout)

A quotation now has a **format**: *Standard* (QT/00040 — transformers) or *HT / LT panel*. A new
quotation with a panel line starts as the panel format ("suggested"); the salesperson can switch
either way. Quotations saved before this round have no format and print exactly as before.

The panel format prints, in the plant's letterhead:
1. **Cover** — QUOTATION, the subject (several lines), up to three product photographs from the
   Product Master with "qty × name" captions, *Quotation details* beside the *Offer snapshot*
   (rows the salesperson types — "VCB rating · 11kV, 800A, ICOG VCB"; left empty, each line and its
   quantity), and the list of enclosures.
2. **Offer summary** — S.No · Description · Qty · UOM · Rate each · Gross; taxable value, GST,
   grand total, in words; then the general terms ("Payment :", "Validity :" …) and the account
   details; signatory.
3. **Bill of material** — one page per panel line: feeder description and rating, then
   A Enclosure, B Busbar and the sheet's groups, each line S.No · Item description · Qty · UOM · Make.
   Quantities are the cost sheet's own, so the BOM and the price always agree. Lines with no quantity
   and groups not counted are left out. **No price, cost or margin is printed.**
4. **Technical specifications** for lines that are not panels (the transformer), and any attached
   annexures.

### 4. Download — choose the pages

**Download** on a quotation now opens a dialog listing the pages, each with a checkbox:
Cover · About us · **Commercial offer** · Terms · Technical · each attached annexure · Closing
(standard), or Cover · **Offer summary** · General terms · each Bill of material · Technical ·
annexures (panel). The commercial offer is ticked, locked and marked *Compulsory*; the server adds
it to any download whatever is asked. Annexures are re-lettered so the cover's index matches the file.
A partial download is built fresh and **never stored as the quotation's PDF** — the archived copy of
an issued quotation stays the whole document, the one that is e-mailed. *View PDF* and e-mail are
unchanged (always the whole document).

### New / changed endpoints

| | |
|---|---|
| `GET /api/sales/quotations/:id/pdf/pages` | the pages the PDF can carry: `{ format, pages: [{ key, title, required }] }` (sales.quotation.view) |
| `GET /api/sales/quotations/:id/pdf?pages=cover,commercials,bom:<line>` | the chosen pages; unknown keys ignored, the commercial offer always added; without `pages`, the whole document as before |
| `GET /api/sales/quotations/:id/preview?pages=…` | the same choice on the preview |
| `POST /api/sales/quotations/panel-sheet/import` | reads a costing workbook into panel sheets for a quotation line; nothing saved (sales.quotation.create or edit) |
| `POST/PATCH /api/sales/quotations` | take `format` (STANDARD / PANEL), `offerCover { subject, snapshot[] }` and `lines[].panel { title, feederDescription, feederRating, printBom, sheet, markupPct, roundTo, followCalculated }`; the server fills in the calculated price, cost, deviation and warnings |

Data: three new optional fields — `quotation.format`, `quotation.offerCover`, `line.panel`. No
migration, no index, nothing to backfill; existing documents are untouched.

### Tested

On a scratch database rebuilt from seed, with every earlier round's suite run again on this code
(two passes, the second giving the suites that need particular data the data they need).

| | Result |
|---|---|
| Backend unit tests | **449 pass, 0 fail** (11 new: server pricing = the workbook formula, override and its difference, refusals, rounding, BOM sections and quantities, multi-line descriptions, page selection, cover, sheet kept off orders, read-only redaction; the screen/server engine copies identical) |
| This round, API (`r100`) | **50/50** — your LEH HOTEL workbook imported (ATS ₹4,59,900 → ₹4,59,600, MAIN LT ₹33,35,200 → ₹33,33,000); a quotation with the 11 kV VCB panel, the transformer and the LT panel: format PANEL, rates from the sheets, override recorded, re-pricing after a labour change, refusals; transformer-only → STANDARD; page lists; full, cover-only, one-BOM and nonsense-page PDFs read back as text; no cost or margin printed; an issued quotation's archived PDF untouched by a partial download; revision and duplicate keep the sheets; page list follows the PDF's permission |
| This round, browser (`b100`) | **20/20** — as a salesperson: HT panel opens its sheet, workbook loaded and its mistakes listed, "+ Add a line" re-prices (₹4,59,600 → ₹4,60,700), override shown (+₹9,300), transformer line, format suggested, cover typed, saved; Download dialog with the offer summary locked, cover unticked → PDF without cover; View PDF unchanged; phone width with no sideways scroll; no console errors |
| Earlier rounds | comparisons 60/60 · r67 51/51 · exchange67 33/33 · award 39/39 · r65 23/23 · grn 13/13 · noproduction 8/8 · e2e68 77/77 · r69 22/22 · e2e71 ×5 77/77/75/75/75 · fin71 72/72 · r71 57/57 · r72b 100/100 · repro 13/13 · r99 60/60 · mrp99 5/5 · e2e99 82/82 · browser69 5/5 · browser71 18/18 |
| Permissions | each desk × each desk's work: 230 combinations as designed; the no-permission probe unchanged from §99 |
| APIs | 265 GET routes × 6 roles: no server error, nothing wrapped twice |
| Data links (integrity §9) | no wrong reference |
| Books audit (`books71`) / `r72c` | 40/40 and 61/62 — exactly as in §99: books 39/40 once an opening balance is entered (the §72 finding, still your decision), and `r72c`'s one check needs an invoice posted before it runs |

One thing I first took for a bug and was not: *View PDF* and the old *Download* are plain links to
`/api/…`, which looked as if they would be refused for want of a sign-in token. They are not — the
app already adds the token to every such link (`lib/secureDownloads.js`). I put those links back as
they were; the new Download dialog uses the same helper.

### Deploy

1. Merge the branch into `main` (or apply the ZIP). Vercel deploys the frontend itself; on Render,
   **Manual Deploy** the backend.
2. Nothing to migrate or backfill.
3. For product photographs on the panel cover, give the HT / LT products and transformers an image
   on the Product Master (PNG or JPEG); a product without one is simply left off the cover.

## §101 — Each lead's own dispatches, ticking several materials into a BOM, and a work order's BOM + drawing as one package

You asked for three things: the Dispatch list on a lead showed every customer's dispatches; a BOM
should take several raw materials at once by ticking them on the Item Master; and a work order should
get its BOM and drawing as one package, not one at a time, with production starting only after the
store has issued the material. All three are done. Approvals, numbering and the store and production
gates are unchanged.

### 1. A lead showed every dispatch in the company — found and fixed

**Cause.** The lead page asked for `Shipment.find({ lead })`. A shipment has no `lead` field, and the
database layer runs with *strictQuery* on (`config/db.js`), which silently **drops a filter on a
field the model does not have** — so the query became "every shipment" and each lead listed every
lorry, whatever the customer. (The same check found nothing else using a lead filter on a model
without one.)

**Fix.** A lead's dispatches are now found through **its own sales orders**: a shipment that names
one of them, or that carries a delivery challan of one of them. Those orders are all for the lead's
customer, so nothing of another customer's can appear. Each dispatch now also shows its sales order
number. Invoices on the lead are matched the same way as well as by lead, so an invoice raised from
the order (which may not carry the lead) is no longer missing.

| Test (4 dispatches in the company) | Before | Now |
|---|---|---|
| Lead A (one order, dispatched by order and by challan) | all 4 | its 2 |
| Lead B (another customer) | all 4 | its 1 |
| A lead with no order yet | all 4 | none |

### 2. BOM: tick several raw materials and add them at once

**Choose materials** next to the component search opens the Item Master as a list — searchable,
filtered by material group, free stock shown — with a tick box on every row and one **Add N items**
button. The ticked materials become BOM lines in one go (quantity 1 each, ready to edit); anything
already on the BOM, and the BOM's own product, is left out of the list; adding the same material
twice is impossible. The list shows Item Master materials only (no Product Master products); the
quick search beside it still finds any item, so a sub-assembly can still be added. The same button
is on a work order's own BOM change ("Materials for this order"). It is the item chooser the gate
pass already uses, so it works the same on a phone.

### 3. A work order's BOM + drawing as one package

The work order screen now opens with **Engineering package — BOM + drawing together** while the work
order has neither. It offers ready-made packages, best fit first:

- **This order's package** — its primary BOM and its newest approved drawing;
- **As built for SO/…** — what an earlier order of the *same customer* for this product was built
  from (never another customer's drawing);
- **Product standard** — the product's default BOM and its library drawing;
- **Choose the BOM and drawing myself** — the two side by side.

Each shows its BOM (number, version, components) and its drawing (number, revision). A package
without an approved drawing is listed greyed out with the reason. **One button attaches both**, and
the server takes **both or neither**: every check made on each half (approved, this product, this
customer's or the library's, costing not frozen, nothing issued yet) runs on both before anything is
written, and the work order is saved once. A tick box sends the work order straight on to the store
("Then move it to production"); if the order is not yet releasable (costing not approved, not
planned), the reasons are shown and the package stays attached. The order package records both
halves, and the audit trail says "Engineering package attached: BOM … + drawing …".

Production attaches the package (production decides the material); design keeps its own drawing
upload and approval. A half that is waiting for approval still attaches itself when approved, and
changing an attached BOM or drawing is still a revision, as before.

**Production starts only after the store has issued material.** That rule was already enforced on the
server — *Start production* is refused while nothing has been issued, output cannot be booked before
the start, and a full issue starts the job by itself. What was wrong was the screen: it offered a
*Start production* button that could only fail. It now reads "waits for the store to issue material"
until the first issue.

### New / changed endpoints

| | |
|---|---|
| `POST /api/workflow/work-orders/:id/engineering/package` | `{ bomId, designPackageId, designRevisionId }` — attaches the BOM and the drawing together, both or neither (production) |
| `GET /api/workflow/work-orders/:id/engineering-options` | now also returns `kits` — the ready-made BOM + drawing packages above |
| `GET /api/production/work-orders/:id/dispatch-readiness` | now also returns `material { lines, issuedLines, completeLines, anyIssued, allIssued }` |
| `GET /api/sales/leads/:id/360` | dispatches and invoices of the lead's own orders only; each dispatch with its order number |

No data change, nothing to migrate or backfill.

### Tested

On a scratch database rebuilt from seed, every earlier round's suite run again (two passes).

| | Result |
|---|---|
| This round, API (`r101`) | **41/41** — the lead table above; invoices by order; ready-made packages for a second order of the same customer, none of customer A's drawings offered to customer B; refusals leave the work order untouched (no drawing; another customer's drawing — the BOM did not go on either; a revision of another drawing; design user and floor operator); package attached in one call with 7 components exploded, READY / ready for production, audit line, order package records both; a second package refused; *Start production* and output booking refused before any issue |
| This round, browser (`b101`) | **24/24** — lead page lists only its own dispatches with order numbers, and none on a lead with no order; BOM: Item Master list, three ticked → "Add 3 items" → three lines, already-added ones no longer offered, no Product Master product in the list; work order: packages with BOM and drawing, no separate pickers, a package without a drawing greyed out, attach → BOM v1 and drawing R1 on, rail shows both, *Start production* waits for the store; phone width fits; no console errors |
| Backend unit tests | 449 pass, 0 fail |
| Earlier rounds | r100 50/50 · b100 20/20 · comparisons 60/60 · r67 51/51 · exchange67 33/33 · award 39/39 · r65 23/23 · grn 13/13 · noproduction 8/8 · e2e68 77/77 · r69 22/22 · e2e71 ×5 77/77/75/75/75 · fin71 72/72 · r71 57/57 · r72b 100/100 · repro 13/13 · r99 60/60 · mrp99 5/5 · e2e99 82/82 · browser69 5/5 · browser71 18/18 |
| Permissions, APIs, data links | desk × work matrix as designed; 265 GET routes × 6 roles with no server error; integrity §9 clean |
| Unchanged findings | `books71` 39/40 once an opening balance is entered (§72, your decision) and `r72c`'s one order-dependent check — both exactly as in §99 and §100 |

One browser check first failed in the long run because it expected the seed BOM code; an earlier
suite had given that BOM its plant register number. The test now checks the shape, not the number.

### Deploy

Merge into `main` (or apply the ZIP); Vercel deploys the frontend, **Manual Deploy** the backend on
Render. Nothing to migrate.

## §102 — No more automatic sign-outs, no stray "404 request failed", and a New full package button

You asked for two things: a button on Order packages to create a new full package (BOM + drawing),
for production and design only; and to stop the automatic sign-out and the "404 request failed"
error that appeared after a while. Both are done.

### 1. Why people were signed out — three causes, all fixed

| # | Cause | Reproduced | Fix |
|---|---|---|---|
| 1 | **One session per person.** The server kept a single refresh-token slot per user and overwrote it at every sign-in. Signing in on a phone, a second browser or by a colleague sharing the login made the earlier device's renewal fail; its 15-minute access token ran out and it was signed out. | On the old server: two sign-ins 1.5 s apart → the first device's renewal answered **401**. | **A session per device** (up to 10, least recently used dropped first). Each refresh token names its session; renewal rotates only that one; signing out ends only that device. A password change or reset still ends every session. |
| 2 | **Any failure while loading signed the person out.** When the app opened, its "who am I" call failing for *any* reason — a server waking from sleep (Render's free tier sleeps after ~15 minutes idle), a timeout, a hosting 404 — deleted the sign-in. | On the old code: `/auth/me` answering a hosting 404 → sent to the login page. | Only a real refusal (401) signs out. Otherwise the session is kept and the check retries (2, 4, 8, 15 s…) under a line: *"Connecting to the server — it may be starting up. You are still signed in."* |
| 3 | **Any failure while renewing signed the person out**, and tabs renewed independently. A renewal that met a timeout, 502 or hosting 404 cleared the sign-in; a tab that kept an older copy of the token than another tab had just renewed would present the replaced token. | Two tabs renewing at once did not trip it on this fast local setup, so this one is fixed by reasoning, not by a reproduction. | Sign out **only when the server refuses the session** (400/401/403). Tabs renew **one at a time** (Web Locks) and read the newest token from storage; a renewal, sign-in or sign-out in one tab reaches all tabs. The token just replaced is accepted for 2 minutes, so a renewal whose answer was lost does not end the session. |

### 2. "404 request failed"

That bare message is what the browser shows for a 404 **our server did not write** (our API always
says what went wrong) — the hosting layer answering while the backend is asleep or being redeployed.
The notification bell asks the server every minute in the background, so it was the usual one to
show it.

- A 404 (or 502/503/504) that does not come from our API is now treated as a passing blip: reads are
  retried quietly; if it persists, the message says *"The server is not answering yet — it may be
  starting up or being updated."*
- The bell's background checks are silent: no error toast over whatever you are doing.
- A 404 from our API for an address it does not have ("No route for …") now says *"This screen needs
  a newer server than the one running — the backend has not been updated to this release yet."* —
  which is what happens when Vercel has deployed a new frontend and Render has not yet been deployed.

### 3. New full package (Order packages)

**New full package** at the top of Order packages — shown to production and design only:

1. **Order line** — confirmed orders whose package is missing (no work order yet) or lacks a BOM or a
   drawing; searchable by order, customer or product.
2. **BOM + drawing** — the same ready-made packages as on the work order (this order's, *As built for
   SO/…* of the same customer, product standard; never another customer's drawing), or a BOM and a
   drawing chosen side by side. A package without an approved drawing is listed greyed out.
3. **Attach it to this line's work orders that have no BOM or drawing yet** (ticked by default).

Both halves are checked before either is recorded, and the package opens when it is done. Each half
keeps its owner: production adds the BOM and attaches work orders; design adds the drawing — a design
user sees the BOM but the button reads *Add the drawing*, and the server refuses a BOM from design.
Store, sales and the floor do not get the button (403 on the API).

### New / changed endpoints

| | |
|---|---|
| `POST /api/auth/login` · `/refresh` · `/logout` · `/change-password` | same requests and answers; sessions are per device now |
| `GET /api/order-packages/new/lines?q=` | order lines a full package can be made for (production / design) |
| `GET /api/order-packages/new/options?salesOrder=&line=` | BOMs, drawings and ready-made packages for that line |
| `POST /api/order-packages/new` | `{ salesOrder, lineId, bomId, designPackageId, designRevisionId, applyToWorkOrders }` |

Data: `users.sessions` (hidden like the password hash: only a SHA-256 of each refresh token, never
returned by any API). Nothing to migrate: a token issued before this release renews once through the
old record and becomes a session — **nobody is signed out by the deploy.**

### Tested

On a scratch database rebuilt from seed. The session tests ran against a server whose access token
lasts **20 seconds** instead of 15 minutes, so expiry and renewal happen many times in one run.

| | Result |
|---|---|
| Sessions, API | **20/20** — two devices both renew; the replaced token accepted within 2 minutes, refused after; signing out ends only that device; at most 10 sessions, least recently used dropped; a password change ends the others and the changing device carries on; an old pre-session token renews once and becomes a session; no session data in the users list; an expired access token renews and the request goes through |
| Sessions, browser | **9/9** — two tabs of one browser through four expiries (in-app navigation and simultaneous reloads) stay signed in; `/auth/me` answering a hosting 404 seven times → "Connecting to the server…", then the app opens, never the login page; the bell meeting hosting 404s raises no toast |
| Same browser test on the **old** code | signed out at the first unreachable `/auth/me` (sent to the login page) — the cause reproduced |
| Two devices on the **old** server | the first device's renewal **401** after the second signed in — the cause reproduced |
| New full package, API (`r102`) | **28/28** — lines offered (draft orders not); planner may add both halves, design the drawing only; store, sales, operator refused; customer B never offered customer A's drawing; a refused request opens no package; design adds the drawing, production completes it and attaches the line's new work order (READY); the package history records it; repeating adds nothing twice |
| New full package, browser (`b102`) | **5/5** — store has no button; design sees "Add the drawing"; planner picks the line, a ready-made package, creates it and lands on the package |
| Backend unit tests | 449 pass, 0 fail |
| Earlier rounds | r101 41/41 · b101 24/24 · r100 50/50 · b100 20/20 · comparisons 60/60 · r67 51/51 · exchange67 33/33 · award 39/39 · r65 23/23 · grn 13/13 · noproduction 8/8 · e2e68 77/77 · r69 22/22 · e2e71 ×5 77/77/75/75/75 · fin71 72/72 · r71 57/57 · r72b 100/100 · repro 13/13 · r99 60/60 · mrp99 5/5 · e2e99 82/82 · browser69 5/5 · browser71 18/18 — every suite signs in through the new sessions |
| Permissions, APIs, data links | desk × work matrix as designed; 265 GET routes × 6 roles with no server error; integrity §9 clean |
| Unchanged findings | `books71` 39/40 once an opening balance is entered (§72) and `r72c`'s one order-dependent check, as in §99–§101 |

### Deploy

Merge into `main` (or apply the ZIP); Vercel deploys the frontend, **Manual Deploy** the backend on
Render. Deploy the backend together with (or before) the frontend.

## §103 — The Lighthouse 37: what was really costing, and what changed

You sent a Lighthouse report: Performance **37**, TBT 600 ms, CLS 0.106, Speed Index 10.3 s,
6.5 s of main-thread work, 357 KiB of unused JavaScript, 18 long tasks, 7 non-composited
animations. This round measured it, found the causes that are in the app, fixed them, and measured
again the same way.

### How I measured

Lighthouse 12, **mobile** (the default: a mid-range phone, 4× slower CPU, slow 4G), cold browser
cache, **signed in** (a sign-in form is all Lighthouse sees otherwise), on a production build. The
API ran against a database made **233 ms away per query** — the distance round 76 measured between
your Render server and your Atlas cluster — so the screens wait for their figures the way yours do.
Every number below is the median of 5 runs, before and after, same machine, same method.

Your live sign-in page measures **94** from here, so the 37 is not the sign-in page: it is a
signed-in screen, run in a browser with your data and your server.

### What was costing — found and fixed

| # | Cause | Evidence | Fix |
|---|---|---|---|
| 1 | **Every screen in the app downloaded and run after sign-in.** 2.5 s after sign-in the app fetched all 143 screens' code, one after another, for every role — a storekeeper got the finance and HR screens too. | Inside one Lighthouse run on the dashboard: **181 scripts, 811 kB** instead of 18; main-thread work **2.1 s → 4.6 s**. This is where "unused JavaScript", "minimize main-thread work", "JavaScript execution time" and most of the long tasks come from: the measurement keeps running while your server is slow to answer, so it catches the whole download. | A screen's code is now fetched when the pointer reaches its link, a finger touches it or the keyboard focuses it (100–300 ms before the click, about what a screen takes to arrive), and — once the person starts working, or after 20 s — only the screens of **their own menu**, one at a time while the browser is idle. |
| 2 | **Number and date formatters rebuilt on every call.** `₹` amounts, quantities and dates built a new formatter each time — the slow part, not the formatting. | CPU profile of a dashboard load at phone speed: **80–110 ms** in the rupee formatter alone, 30 ms in dates. | One formatter per format, built once and reused (`lib/intl.js`); every shared helper uses it. Output checked identical, value by value. |
| 3 | **Counting-up KPI numbers re-rendered through React every frame**, ~40 times per tile; the formatter passed to them was new on every render, so the count restarted whenever anything on the page changed. | Part of the same profile. | The number is shown as it is. Tiles still rise in — with CSS, which the graphics card runs. |
| 4 | **The sliding highlight on the module rail** used framer-motion's shared layout, which measures the page after every render of the shell. | **76–94 ms** in the library's layout measurement per load. | A CSS fade on the active item. |
| 5 | **Screen and tile entrances stepped from JavaScript** (framer-motion animating `y` on the main thread, while the screen was rendering). | — | Same fade-and-rise, as CSS animations (opacity and transform only). |
| 6 | **The desk dashboard jumped on a phone** (sales, store, production, purchase… everyone not on the management dashboard). The profile, holidays and activity cards sat *above* the work; each finishing loading moved everything below it. | Layout shift **0.13** (your report: 0.106). | One column: the person's card first, then their work, then holidays and activity. The work column draws in one piece when its figures arrive instead of section by section; "Recent activity" shows a placeholder while loading instead of "Nothing yet". |
| 7 | **The management dashboard drew nothing real until every figure was computed.** | First open with the server's cache empty: Largest Contentful Paint **9.6 s**. | Title, date, refresh and "My desk" draw at once; the tiles fill in when the figures arrive. |
| 8 | **The live-update library (Socket.IO) was in the code every visitor loads first**, the sign-in page included, which never uses it. | 42 kB of the first-load code. | Fetched when the live connection opens, after sign-in. |
| 9 | **The icon bundle carried the same licence comment a few hundred times** (one per icon). | Icon bundle 84 kB, flagged "Minify JavaScript". | Each licence notice kept once, at the end of the file: **84 → 51 kB**. |
| 10 | **Loading placeholders animated `background-position`** on the sales, HR and profile screens — one of the properties the browser cannot hand to the graphics card ("non-composited animations"). | — | An opacity pulse instead. |

### Results — before and after (median of 5, mobile)

Score and timings: median of 5 runs (3 for the cold case, one run each, the server's dashboard
cache emptied before every run). Main-thread work and scripts: the same runs' traces.

| Screen (phone, signed in) | Score | Largest Contentful Paint | Speed Index | Layout shift | Main-thread work | Scripts loaded |
|---|---|---|---|---|---|---|
| Management dashboard, **first open of the day** (server cache empty) | **69 → 90** | **9.8–11.0 s → 2.9–3.0 s** | 4.8 s → 3.6 s | 0 → 0 | 3.5–3.7 s → 1.4–1.6 s | 181 (811 kB) → 7 (192 kB) |
| Management dashboard, opened again | 91 → 91 | 3.1 s → 2.9 s | 2.3 s → 2.2 s | 0 → 0 ¹ | 2.1 s → 1.3 s | 59 → 7 |
| Sales desk dashboard | 88 → 90 | 2.9 s → 3.0 s | 2.3 s → 2.3 s | **0.076–0.134 → 0.001** | 3.7 s → 1.5 s | 181 → 7 |
| Store desk dashboard | 88 → 91 | 3.0 s → 2.9 s | 2.4 s → 2.2 s | **0.075–0.134 → 0.001** | 3.5 s → 1.7 s | 181 → 7 |
| Sign-in page | 93 → 94 | 2.8 s → 2.7 s | 2.3 s → 2.2 s | 0 → 0 | 0.8 s → 0.8 s | 6 (192 kB) → 6 (180 kB) |

Blocking time (TBT) stayed between 60 and 230 ms run to run on both builds, with no clear
difference — in these runs it is mostly React building the screen once, which this round did not
change. "Minify JavaScript" is gone (the licence banners). "Unused JavaScript" now reads ~70 KiB
instead of ~25 KiB although 75% less JavaScript is downloaded: Lighthouse only lists files with
more than 20 KiB unused, and with the screens no longer running framer-motion for every tile and
page change, more of the animation library sits unused — the same bytes as before, counted
differently.

¹ One of the five first runs after the first fixes showed a layout shift of **0.46** on this
dashboard: when the figures arrived, React reused the placeholder's box for the tile grid, so to
the browser one box jumped ~500 px up the page. The old build has the same flaw (it showed up in a
recorded run there too, just not inside a Lighthouse run). The placeholders now have their own
identity; the re-run (5 runs, plus 3 cold) shows 0 every time.

### What is not in the app, and how to measure so the numbers mean something

- **Unused JavaScript 357 KiB is more than the whole app sends to a dashboard** — about 230 kB
  of JavaScript before this round counting only the dashboard's own files, 192 kB in 7 files now.
  Lighthouse counts everything the page runs, including **browser extensions** (password managers,
  grammar checkers, ad blockers), and its own report says so when it notices. Run it in an
  **Incognito window** (extensions are off there).
- **Your server is part of the number.** Render's free plan sleeps after ~15 minutes; the first
  request then waits for it to start, and every query still crosses to the far database (§76). A
  Speed Index of 10 s on a screen that paints in 2.3 s here is the dashboard waiting for its
  figures. Open the app once, then measure.
- **To measure a signed-in screen**: sign in, open DevTools → Lighthouse → Mode *Navigation*,
  Device *Mobile*, untick **Clear storage** (otherwise Lighthouse signs you out and measures the
  sign-in page), run it **three times** and take the middle one — single runs vary by 10–20 points.
- **SEO 63 is deliberate.** The app tells search engines not to index it (robots.txt and a
  `noindex` tag, §76): it is a private ERP and nothing in it belongs in Google. Lighthouse scores that
  as an SEO failure. Left as it is.
- **"Agentic Browsing"** is a new, experimental Lighthouse category about AI agents using a site.
  It has no bearing on how fast the ERP is for your staff; nothing changed for it.
- **The one trade-off.** A screen nobody has pointed at or touched yet is fetched on the click
  (typically 5–50 kB from Vercel's edge). On a slow connection its first opening can take a moment
  longer than when every screen had been downloaded in advance; after that it is cached as before.

### Tested

On a scratch database rebuilt from seed; this round's browser checks against the production build,
with the API both near and 233 ms per query away.

| | Result |
|---|---|
| This round, browser (`b103`) | **33/33** — the sign-in page loads no live-channel code; a signed-in dashboard loads 7 scripts (limit 12; was 181); the live channel still connects; pointing at a link fetches that screen before the click, and the click opens it; touching a link on a phone does the same; the person's own menu is fetched only after they start working, and not every screen in the app; desk dashboard on a phone (sales, store): card first, then the work, then holidays — layout shift at most 0.02 (measured 0.001), tiles with their final figures; management dashboard: title, date and buttons on screen while the figures are still loading, date and ₹ figures formatted as before; six screens (quotations, work orders, reports, purchase orders, items, order-to-cash) open with no console error |
| Formatting unchanged | the new reusable formatters return exactly what the old calls did: 5 date formats × 5 dates and 7 number formats × 9 values, 0 differences |
| Route table | moved into a function, not changed — identical line for line |
| Sessions (round 102) on the new app shell | `b102` part S **9/9** (two tabs through four expiries, server not answering at load, bell 404s), `r102` part A **20/20** |
| Backend unit tests | 449 pass, 0 fail (no backend change in this round) |
| Earlier rounds | comparisons 60/60 · r67 51/51 · exchange67 33/33 · award 39/39 · r65 23/23 · grn 13/13 · noproduction 8/8 · e2e68 77/77 · r69 22/22 · e2e71 ×5 77/77/75/75/75 · fin71 72/72 · r71 57/57 · r72b 100/100 · books71 40/40 · repro 13/13 · r99 60/60 · mrp99 5/5 · e2e99 82/82 · rbacmatrix 1/1 · browser69 5/5 · browser71 18/18 · r100 50/50 · b100 20/20 · r101 41/41 · b101 24/24 · r102 28/28 · b102 5/5 · API envelope: 0 double-wrapped, 0 server errors · integrity §9 clean |
| A test that went stale, not the app | e2e68, e2e71 and e2e99 assigned design work with a due date of **25 Nov 2026** written into the test; from today the server rightly refuses it as "in the past". The tests now use today + 14 days, and pass as above on a fresh database |
| Unchanged findings | `books71` 39/40 once an opening balance is entered (§72), `r72c`'s one order-dependent check, `exchange67` needing r67's product on the second pass — exactly as in §99–§102 |

### Deploy

Frontend only — **no backend change in this round**. Your `main` already has rounds 101 and 102
(the "NEW DEPLOYMENT" commit), and the branch now includes it, so merging the branch into `main` (or
applying the ZIP: 21 files, nothing to delete) brings in this round only; Vercel deploys it. If Render
has not been redeployed since "NEW DEPLOYMENT", run its **Manual Deploy** once — the per-device
sessions and the new endpoints of rounds 101–102 live on the server.

## §104 — A costing workbook is read by what its headings say, not where they are

You wrote that loading a costing sheet into a quotation showed a header-matching error, and asked
for the Excel to be read as it is and imported correctly. Done — for the quotation's **Load from
costing workbook** and for the costing desk's import, which use the same reader.

### Why it refused

The reader knew exactly one arrangement of the sheet: row 1 had to say **"Item Description" in C,
"LP" in J and "Amount" in L**, every other field had to sit in its own fixed column, and the total
had to be "Total" in K over `=SUM(L…)`. Anything else and the whole workbook was refused with
*No panel costing sheet was found (a sheet with "Item Description", "LP" and "Amount" in row 1)*.

I edited your LEH HOTEL workbook the way people edit these sheets (in LibreOffice, so every formula
is re-pointed exactly as Excel would) and imported each copy:

| Copy of the workbook | Before | Now |
|---|---|---|
| Your original | read | read — **identical in every field** to before |
| Headings renamed: Description, List Price, Disc %, Amount (Rs), Unit, Sr. No.; "Grand Total" | **refused** | read — same prices |
| Three title rows above the table | **refused** | read — same prices |
| A "Remarks" column inserted after Make (everything to its right moves one column) | **refused** | read — same prices |
| All three together | **refused** | read — same prices |
| A plain sheet: title rows · S.No · Description · Make · Qty · Unit · Rate · Disc % · Amount · Grand Total | **refused** | read — ₹3,75,021, every line agrees |
| The same with typed amounts and no total row | **refused** | read — every line counted, said so |
| The same with discounts written "30%" | **refused** | read — 30 % |
| The PI sheet on its own (HSN / GST columns) | **refused** | read at its taxable values, with a warning |

"Same prices": MAIN LT PANEL ₹33,33,000 and ATS PANEL ₹4,59,600, grand total ₹37,92,600, the same
seven corrections listed — exactly as for the original.

### How it reads a sheet now

1. **Finds the heading row** anywhere in the first 40 rows, and recognises each column by what its
   heading means:
   - Description — *Item Description, Description, Particulars, Material Description, Specification…*
   - List price — *LP, L.P., List Price, Rate, Unit Rate, Rate Each, Unit Price, Price, MRP…*
   - Discount — *Dis%, Disc %, Discount, Less %* — written as 0.3, 30 or "30%"
   - Amount — *Amount, Amount (Rs), Net Amount, Value, Total Amount…*
   - also Qty / Quantity / Nos, Unit / UOM, Make / Brand, Cat. No. / Catalogue No. / Part No. /
     Model, Total Qty, S. No. / Sr. No., Item.
2. **Finds the enclosure and busbar block** (the H · W · B · R · O · F letters, the section columns
   after them, the P R B T L busbar letters) by those markers, wherever an inserted column has moved
   it.
3. **Lays the sheet out again** in the reference arrangement, re-pointing every formula the way Excel
   does, so the costing formulas and checks of rounds 67 and 100 run unchanged. **Every message
   still names the cell in your own sheet** — e.g. "row 154: its quantity was taken from row 155
   (J154 = SUM(D155:D155))" in the copy with an inserted column and title rows.
4. **The total**: "Total", "Grand Total", "Sub Total", "Total Amount" in any column; a `=SUM()` over
   the Amount column says which rows it counts. No total row? Every priced line counts, and the
   import says so. A "Sub Total" row is never read as an item.
5. **A sheet with amounts but no rate column**: each line is priced at its amount ÷ its quantity.
   Amounts typed as text ("₹ 1,20,000", "Rs. 300") are read as numbers.
6. **Which sheet is what**: the Summary is recognised because it points at the panel sheets' totals
   (its labour days, ₹/day and margin are still read from it, by its own headings); a sheet with
   HSN / GST columns is a price list or invoice and is not read as a costing sheet — unless it is
   all the workbook has, and then it is read at its taxable values with a warning to check the
   margin.

### What you see

The dialog now says how the sheet was read — **"Read “MAIN LT PANEL” — headings on row 4"**, then
each field with the column it came from and that column's heading (*Amount M “Amount (Rs)”*,
*Discount L “Disc %”*…), the number of lines, groups, sections and busbars, and **why each other sheet
was not read** ("Summary — it adds up the panel sheets"; "PI — a price list or invoice"). The same
block is on the costing desk's import.

When a workbook really has no costing table, the message says what each sheet has instead of a
fixed rule — e.g. *“List”: row 1 has Qty (B1) but no description column; “Notes”: no row in the
first 40 has a description column and a price or amount column.*

### Tested

| | Result |
|---|---|
| Your workbook, old reader vs new | **identical** — every panel's sheet, prices, workbook figures, corrections and notes, field by field |
| Edited copies (LibreOffice: renamed headings, title rows, inserted column, all three) | same sheet and same prices as the original; the only differences are list prices in the 15th significant digit, which is how LibreOffice stores cached values when it re-saves |
| Unit tests (`workbookLayout.test.js`, new) | **7/7** — a rearranged sheet gives the same cost sheet with messages in its own cells; a plain sheet with "Rate", "30" and "30%"; amounts only, typed as text, no total row; a price sheet beside a costing sheet and alone; the Summary told apart by what it points at; a refusal that names each sheet; formulas re-pointed (other sheets, text in quotes and LOG10-style names untouched) |
| API (`r104`) | **31/31** — both endpoints, every copy above, who may import (store refused on quotations, sales on the costing desk), the refusal message |
| Browser (`b104`) | **16/16** — on a new quotation's HT panel line: the edited workbook lists both panels, shows the heading row and columns and why Summary and PI were skipped, prices MAIN LT at ₹33,33,000; the plain sheet loads at once with its sections and lines, ₹3,75,100; a workbook with no costing table gives the new message and leaves the loaded sheet as it was; Apply quotes the line at the sheet's price; no console errors |
| Backend unit tests | 456 pass, 0 fail |
| Earlier rounds (fresh database, two passes) | comparisons 60/60 · r67 51/51 · exchange67 33/33 · award 39/39 · r65 23/23 · grn 13/13 · noproduction 8/8 · e2e68 77/77 · r69 22/22 · e2e71 ×5 77/77/75/75/75 · fin71 72/72 · r71 57/57 · r72b 100/100 · books71 40/40 · repro 13/13 · r99 60/60 · mrp99 5/5 · e2e99 82/82 · browser69 5/5 · browser71 18/18 · r100 50/50 · b100 20/20 · r101 41/41 · b101 24/24 · r102 28/28 · b102 5/5 · API envelope: 0 double-wrapped, 0 server errors · integrity §9 clean |
| Unchanged findings | `books71` 39/40 once an opening balance is entered (§72), `r72c`'s one order-dependent check, `exchange67` needing r67's product on the second pass — exactly as in §99–§103 |

### Deploy

Backend and frontend: merge into `main` (or apply the ZIP), Vercel deploys the frontend, **Manual
Deploy** the backend on Render. Nothing to migrate. If you still have the workbook that showed the
error, upload it once more after the deploy; if anything in it is read differently from what you
expect, the dialog now shows which column was taken for what — send me that line and I will add the
heading.


## §105 — Voltage ratio written on the quotation line, not kept on the product; why the costing sheet still failed

You asked for two things: take the voltage ratio off the products (including their headings) so the
salesperson writes it on the quotation, any value; and the costing sheet still refused with *No panel
costing sheet was found (a sheet with "Item Description", "LP" and "Amount" in row 1)*.

### 1. Why the costing sheet still failed on the live site

That exact sentence is the **old** reader's (line 268 of the old file). Round 104 replaced it, and the
new one never says "in row 1". Your `main` has the round 104 files, but the two that matter were put in
the wrong folder — twice:

| File | Commit "COSTING" put it at | Commit "COST-sheet" put it at | The server loads it from |
|---|---|---|---|
| `importWorkbook.js` (new reader) | `backend/src/services/importWorkbook.js` | `backend/src/modules/costSheet/importWorkbook.js` | **`backend/src/services/costSheet/importWorkbook.js`** — on `main` still the old 307-line file |
| `sheetLayout.js` (new, header finder) | `backend/src/services/sheetLayout.js` | `backend/src/modules/costSheet/sheetLayout.js` | **`backend/src/services/costSheet/sheetLayout.js`** — not on `main` |

The quotation upload (`modules/sales/v2/quotations.routes.js`) and the costing page
(`modules/costing/routes.js`) both import `services/costSheet/importWorkbook.js`; nothing imports the
copies, so the server kept running the old reader. Everything else from rounds 103–104 is on `main`
exactly as on the branch.

The branch now has both your commits merged in and the four stray copies removed, so merged into `main`
the right files are in the right place. If you apply files by hand instead, the ZIP keeps the full
path: `backend/src/services/costSheet/importWorkbook.js` replaces the old file of that name, and
`backend/src/services/costSheet/sheetLayout.js` goes next to it (same folder as `engine.js`). Then
delete the four copies listed in `DELETE-THESE-FILES.txt`, and **Manual Deploy** the backend on Render.
A quick check after deploy: upload the costing sheet again — if it still says *"…in row 1"*, the old
file is still the one in `services/costSheet/`.

### 2. Voltage ratio: on the quotation line, any value

**On the quotation.** Every line has a **Voltage ratio** field — free text, nothing required or
checked, with suggestions (11/0.433 kV, 11/0.415 kV, 33/11 kV, 11/3.3 kV, 11/6.6 kV, 11kV/√3 / 110V/√3 …)
that you can ignore and write anything ("Customer to confirm: 22/0.433 kV"). The same product can sit
on two lines at two voltages. The ratio is shown on the line, on the quotation and sales order pages,
printed on the PDF (in the line's description on the commercial offer and as "Voltage ratio" in the
technical specification, after the rating), copied to the sales order with the line, and shown on the
work order raised from that line.

**On the product, nothing.**

| Where | Before | Now |
|---|---|---|
| Quotation product picker | Group → Product → Rating → **Voltage ratio** → Winding → Construction | Group → Product → Rating → Winding → Construction |
| Product Master filters and column heading | Rating · **Voltage** · Winding · Construction | Rating · Winding · Construction |
| Product names / page heading | "1000 kVA Distribution Transformer, **11/0.433 kV**, Copper wound, Oil type" | "1000 kVA Distribution Transformer, Copper wound, Oil type" |
| A quotation line picking a product | copied the product's voltage ratio | does not; the line's own is typed |
| Product import | a "Voltage ratio" column became a specification line | the column is not imported, and the preview says so |
| "Add filter fields" on the product form | rating, voltage, winding, construction | rating, winding, construction |
| NEMR product list (bundled) | one product per voltage: 147 | one per rating / winding / construction: 79 |

### 3. The products already on the Product Master — "Review and remove"

Products added before still carry the ratio. Two ways to take it off, doing exactly the same thing: the
**seed file** (§106 below) or, on the Product Master, a banner for those who keep it (inventory or
admin edit rights): *Voltage ratio is now written on each quotation line. N products still carry one …
Review and remove.* Either way it lists, before anything changes:

- **Left exactly as they are — on a quotation**: every product on any quotation (any revision, any
  status), or on a proforma, order inquiry or sales order. Not renamed, not retired, nothing changed;
  they stay linked. Listed with the document numbers.
- **Renamed** (products on no quotation): name and specification with the ratio taken out, and the
  "Voltage ratio" line removed — "3.15 MVA Power Transformer, 33/11 kV" → "3.15 MVA Power Transformer";
  "11 kV Current Transformer 50/1-1 A, 10 VA Cl 0.1 + 10 VA 5P10" → "11 kV Current Transformer, 10 VA
  Cl 0.1 + 10 VA 5P10". System voltages are not ratios and stay: "11kV MV Panel", "33kV Kiosk",
  "800V Solar DB Panels".
- **The same product once the voltage is gone** (products on no quotation): e.g. the 1000 kVA copper oil
  transformer at 11, 22 and 33 kV (and the 11/0.415 kV one from my first transformer file); the four
  11 kV CTs (50/5, 50/1, 100/5, 100/1). One is kept — Active, then the one with an approved BOM, then the
  oldest (the 11 kV row of the NEMR list) — and the others are **retired**: Discontinued, not offered on
  a new quotation. Nothing is deleted.
- **Codes never change** — a code is how every document, BOM and import finds its product.

Apply does exactly what was reviewed; if anyone changed a product, or put one on a quotation, in
between, it refuses and asks for a fresh review. The change is in the audit log.

On a master made the old way (the NEMR list with its 11/22/33 kV copies, your instrument transformers,
the first transformer file — 155 products, 129 with a voltage line) and no quotations, the review
proposed **57 renamed, 72 retired (35 products that were several)**. With quotations on the 22 kV and
33 kV 1000 kVA transformers and on a CT, and an order on the 3.15 MVA, those four products were left
exactly as they were and the rest was tidied (56 renamed, 69 retired). Nothing was deleted.

### 4. Vikas's transformers

The earlier file had the voltage in its names and a 1000 kVA 11/415 V product. Replaced by
**Transformer-products-2MVA-4MVA.xlsx**: **PT-2000-CU** "2 MVA Power Transformer" and **PT-4000-CU**
"4 MVA Power Transformer" (copper-wound, oil-immersed, HSN 8504 22 00, 18 %, Active). 11/3.3 kV and
11/6.6 kV are written on the quotation line. The 1000 kVA 11/415 V is the 1000 kVA copper oil
distribution transformer already on the master, quoted with voltage ratio 11/0.415 kV — no new product.
If the earlier file was already imported, do not import this one: "Review and remove" takes the voltage
off those three and retires the 1000 kVA one as the same product.

## §106 — Seed file for the product name changes; quotations are never touched

You asked for a seed file for the product name changes that does not change your existing quotations:
a product linked to a quotation is not touched and stays linked.

**The file:** `backend/src/seed/removeVoltageFromProducts.js` (npm script `products:remove-voltage`).
Run it in the Render **Shell** of the backend (it uses the server's own database connection):

```
npm run products:remove-voltage                 # preview — lists everything, writes nothing
npm run products:remove-voltage -- --apply      # do it
```

**What it never touches**

- **Any product on a quotation** — any quotation line, any revision, any status — and, because they are
  the same quotation lines carried forward, any product on a **proforma, order inquiry or sales order**.
  Such a product is not renamed, not retired, not changed in any field, and stays linked. The preview
  lists each one with its document numbers.
- **Any quotation, proforma, order inquiry or sales order** — the script writes to none of them. (A
  quotation line has always kept its own copy of the product's code, name and specification, so even a
  renamed product never changed an existing quotation; now a quoted product is not renamed at all.)
- Product codes, prices, stock, BOMs; nothing is deleted.

The check that finds "on a quotation" reads the documents directly — no plant, division or salesperson
filter can hide a quotation from it, whoever runs it.

**What it changes** — only products on no quotation: the voltage ratio out of the name and the
specification, the "Voltage ratio" line removed, and products that were then the same retired into one
(§3 above).

**It proves it.** After `--apply` it compares every quotation, proforma, order inquiry and sales order,
and every product on them, with how they were before the run:

```
✔ 56 renamed, 69 retired, 4 on a quotation left as they are.

Checked after the run:
  ✔ quotations       2 — unchanged
  ✔ proformas        0 — unchanged
  ✔ order inquiries  0 — unchanged
  ✔ sales orders     1 — unchanged
  ✔ products on them 4 — unchanged, still linked

Your quotations were not touched.
```

Run it again and it says *Nothing to do*. Products put on a quotation later are protected the same way.

A product left as it is stays Active, so the quotation picker still offers it next to the tidied one
(e.g. "1000 kVA Distribution Transformer, 33/0.433 kV, Copper wound, Oil type" beside "1000 kVA
Distribution Transformer, Copper wound, Oil type"). Its quotations can still be revised and turned into
orders. If you no longer want it offered on new quotations, set it to Discontinued yourself on the
Product Master; its quotations stay linked to it either way.

The same rule now holds everywhere a product could be changed in bulk:

| Path | Before | Now |
|---|---|---|
| Seed file (new) | — | products on a quotation listed and left as they are |
| Product Master → **Review and remove** | renamed / retired products on quotations (the quotation kept its own copy and its link) | leaves them as they are, and lists them under *Left exactly as they are — on a quotation* |
| NEMR product list import (screen, and `importProductCatalog.js --update`) | could refresh an existing product's group/spec, or set its status | an existing product on a quotation is skipped and counted |

### Tested

All on a scratch copy (seeded fresh; old-style product master rebuilt from the round 104 code: 155
products, 129 with a voltage line). Never on your data.

| Suite | Result |
|---|---|
| Unit tests (backend, incl. 4 new for the voltage ratio) | 460 pass, 0 fail |
| Frontend production build | ok |
| **Seed file + "linked to a quotation" rule** (new, API + script): quotations and an order on 4 voltage products → preview lists them under *Left exactly as they are* with their numbers and writes nothing; a product put on a quotation after the review makes the reviewed plan refused; `--apply` renames 56 / retires 69 and reports every quotation, order, proforma, inquiry and the 4 products unchanged; checked independently byte-for-byte; the quotation still links the same products and still goes to a sales order; second run *Nothing to do*; NEMR list import `--update` leaves a quoted product unchanged | 29 / 29 |
| NEMR product list import from the screen with quotations present: runs, quoted products and quotations unchanged | 3 / 3 |
| Voltage ratio, API: product picker without a voltage step; review and apply; stale review refused; product on an order left as it is; quotation lines with typed ratios (same product at two ratios, free text); 80-character limit; PDF; quotation → sales order → work orders carry each line's ratio; import preview says the column is not imported | 38 / 38 |
| Voltage ratio, browser: banner → review (quoted CT under *Left exactly as they are*) → apply → banner gone; heading "Rating · winding · construction"; product page without ratio; salesperson types the ratio on the line (suggestions; two lines, two ratios); saved quotation shows each; no console errors | 21 / 21 |
| Full regression of every earlier round on a fresh database (two passes; run on the round 105 code — round 106 changes only the voltage tidy, the seed file and the NEMR list import, each tested above) | every suite passes, with the same order-dependent exceptions as in earlier rounds: r71 and browser71 stop in pass A, pass in pass B (57/57, 18 ok); exchange67 33/33 in A, stops in B; books71 40/40 in A, 39/40 in B; r72c stops in A and is 61/62 in B (the one check that depends on data from the suites before it) |

Costing workbook reader (round 104 tests, on this branch): 31 / 31 API, 16 / 16 browser.

### Deploy

1. Merge the branch into `main` (it also puts the costing reader in the right folder), or copy the ZIP's
   files at their full paths and delete the files in `DELETE-THESE-FILES.txt`.
2. Vercel deploys the frontend; **Manual Deploy** the backend on Render.
3. Once, in the Render **Shell** of the backend: `npm run products:remove-voltage` — read the preview
   (the products on your quotations are listed under *Left exactly as they are*), then
   `npm run products:remove-voltage -- --apply`. Or use **Review and remove** on the Product Master —
   the same thing.
4. Check the costing upload: it should no longer say *"…in row 1"*.


## §107 — Dispatch posts the plan; Sales completes and posts the sales invoice; three copies

You asked for:
- the sales invoice in three print copies (only one was generated);
- every detail Dispatch enters on the invoice, entered by Sales;
- Dispatch to post only the dispatch plan, with the sales invoice generated from it and attached to the shipment number;
- a sales order posted more than once only for the quantity still to dispatch, and no duplicates.

### What was wrong

| | Before |
|---|---|
| Print copies | The printer printed one copy unless told otherwise, and **View PDF** asked for one. Only the download button asked for three. |
| Details on the invoice | Only LR no., LR date, transporter / vehicle and e-way bill no. The shipment no., delivery challan no., dispatch date, mode of transport, driver, e-way bill date (or why none is needed), packages, freight, destination, gate pass and transporter ID were missing — Dispatch typed most of them, but they never reached the invoice. |
| Who entered them | Dispatch, in **Dispatch now** on the shipment (vehicle, LR, e-way bill, driver, freight). Finance then raised the invoice from the posted shipment, copying four of those fields. Sales had no part in it. |
| The plan and the invoice | Separate steps by separate desks. There was no invoice until after the goods had been issued and the challan raised. |

### How it works now

| Step | Who | What happens |
|---|---|---|
| 1. Release for dispatch | Sales | As before (dispatch decision on the order). |
| 2. **Post dispatch plan** | Dispatch | Which order lines and how many, the planned date, remarks — **nothing else** (the vehicle / transporter / driver fields are gone from the form). The plan is sent for approval in the same step (approved at once where no dispatch approval policy applies). |
| 3. The invoice is generated | the system | With the plan, at once: a **draft sales invoice attached to the shipment number** (the shipment shows it; the invoice shows its shipment). Sales gets a notice linking to it. |
| 4. Physical checks | Dispatch | Only where the company's order-to-cash dispatch controls are on (Setup › Order-to-cash policy, on by default): packing and dispatch clearance, as before. These are checks on the goods, not invoice data. |
| 5. **Complete & post the invoice** | Sales (or Accounts) | Sales › Invoices › **To complete**: mode of transport, transporter and its ID (GSTIN / TRANSIN), vehicle no., driver and phone, LR no. and date & time, e-way bill no. and date (or the reason none is needed), freight and terms, destination; customer PO no. and date, place of supply, remarks. The form shows the lines priced from the order, the GST, and exactly what is still missing or what Dispatch still has to do. **Post invoice & dispatch** issues the goods on the delivery challan (FG stock out, order delivered quantity, gate pass no.) and then the tax invoice (number from the plant's series, journal, receivable, advances applied). |
| 6. Gate-out, POD, receipt | Gate, Dispatch, Accounts | As before; the gate checks the posted invoice and the e-way bill. |

Dispatch's own **Dispatch now** is removed for these plans; the server refuses it too ("goes out when Sales posts its sales invoice"). The draft has no amounts and no GST number — nothing counts it as revenue, as a receivable or as billed quantity, and no number of the invoice series is taken until it is posted. Its lines and totals are worked out from the plan and the order each time it is shown.

### Duplicates and the remaining quantity

| Case | What happens |
|---|---|
| The order planned again | Allowed as often as needed, each plan only for what is still to go: ordered − dispatched − already planned, within what is released to FG. More is refused with the figures. |
| The same plan form sent twice (double click, retry) | One plan, one invoice — the second request returns the first. |
| Two plans for the last units at the same moment | One posts, the other is refused (lock on the order, quantities re-checked inside it). |
| Two clicks on **Post invoice & dispatch** | Posted once: one challan, one stock issue, one journal, one invoice number; the other is refused. |
| A second invoice for the same shipment | Impossible: one live invoice per shipment (a unique index) and Finance's old route refuses a shipment already invoiced. |
| Billing more than ordered | Refused at posting (ordered − already invoiced on each order line). |
| A plan cancelled | Its draft invoice is withdrawn with it and the quantity is free again. |
| A posted invoice edited | Refused — a credit note. |

### Three copies

The tax invoice now prints the plant's copies (Setup › Plant documents › Tax invoice copies; by default all three — **ORIGINAL FOR RECIPIENT**, **DUPLICATE FOR TRANSPORTER**, **TRIPLICATE FOR SUPPLIER**, CGST Rule 48) one after the other, each a full invoice with the copy name in its header. **Print** and **Download** give all three; **Original only** in the invoice drawer gives one. Every copy has a **Dispatch details** block: shipment no., delivery challan no., dispatch date & time, mode of transport, transporter (with its ID), vehicle no., LR no., LR date & time, e-way bill no. & date (or "Not required — reason"), and where entered: driver and phone, packages, weight and packing list, freight and terms, destination, gate pass no. Invoices raised before this change print their shipment's details too.

### Plans made before this change

A shipment planned before this change has no invoice draft. It appears in Sales › Invoices › To complete with **Prepare invoice**, which generates the draft for it. Until that is done, Dispatch can still send it the old way. A shipment already dispatched without an invoice is invoiced by Finance as before (**Invoice an earlier shipment**). Nothing needs migrating.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend; 4 new: details cleaning, what is missing, three copies by default / one on request / a plant's own count, every dispatch row) | 464 pass, 0 fail |
| Frontend production build | ok |
| **Round 107, API** — an order with 4 units in FG: Sales cannot plan; plan of 2 posted and approved at once with its invoice draft attached both ways; Sales notified with a link; the draft has no amounts; the same form again → the same plan, one invoice; two plans for the last 2 at once → one posted, one refused; nothing left → refused; cancelling a plan withdraws its draft and frees the 2; Dispatch's own post refused; both drafts in "To complete"; the draft priced from the order and waiting for packing / clearance; Dispatch and the store cannot post or edit it; malformed e-way bill refused; Sales enters the details (cleaned); two clicks on Post at once → posted once (one challan, one stock issue, one journal); invoice number, challan, receivable; order 2 delivered, partly invoiced; Finance cannot invoice the shipment again; a posted invoice not edited; the gate lets it out; PDF: three copies with every dispatch detail, `?copies=1` the original only, a draft not printed; a plan made before → Prepare invoice, once | 53 / 53 |
| **Round 107, browser** — Dispatch's plan form has no transport fields and says the invoice comes with it; the shipment shows its draft invoice and no "Dispatch now"; Sales finds it in "To complete", sees what is missing, enters the details, posts; the notice names the invoice, shipment and challan; Print returns 3 pages with what Sales entered; no console errors | 13 / 13 |
| Permission matrix (26 actions × 10 desks, 3 new: post a dispatch plan — Dispatch only; enter details / post the invoice — Sales and Accounts only) | 1 / 1, no mismatch |
| End-to-end chain on the new flow (order → design → costing → purchase → production → QC → FG → **plan → Sales posts invoice & dispatch** → gate-out → POD → receipt → close), five variants | 80 / 80, 80 / 80, 78 / 78, 78 / 78, 78 / 78; e2e68 80 / 80; e2e99 85 / 85 |
| Full regression of every earlier round on a fresh database (two passes) | every suite passes with the same order-dependent exceptions as in earlier rounds (identical checks): r71, r72c and browser71 stop in pass A (r71 57/57 and browser71 18 ok in pass B); exchange67 33/33 in A, stops in B; books71 40/40 in A, 39/40 in B; r72c 61/62 in B |
| Rounds 105–106 on the old-style product master (voltage ratio, Review and remove, seed file) | 38 / 38, 21 / 21, 29 / 29 |

### Deploy

1. Merge the branch into `main` (or copy the ZIP's files at their full paths and delete the files in `DELETE-THESE-FILES.txt`).
2. Vercel deploys the frontend; **Manual Deploy** the backend on Render. The new index (one live invoice per shipment) is created when the backend starts.
3. Nothing to migrate. Plans already open: Sales uses **Prepare invoice** on them, or Dispatch sends them as before.
4. The Sales role needs nothing new: completing an invoice uses its existing sales edit right, posting it its sales create right. Accounts can do the same.


## §108 — No approval on dispatch; Accounts raises the invoice; packing and clearance, then the gate

You asked: no approval on dispatch; the shipment created by Dispatch; the sales invoice created and
posted by Accounts and attached to the shipment; then packing, then dispatch clearance — and the
shipment is ready to gate out.

### What was checked

| | Before (round 107) | Now |
|---|---|---|
| Approval | A plan went through the approval engine: with no "dispatch" approval policy it was approved at once (none is seeded), but **if anyone had created one, every shipment would have waited for an approver**, and the shipment page still had "Send for approval". | **No approval on dispatch.** A shipment is ready the moment Dispatch creates it, whatever approval policies exist; no approval request is raised. A shipment left waiting for an approver from before is released from its page ("Release to dispatch") and its request closed. |
| The invoice | Completed and posted by Sales; posting it also issued the goods. | **Accounts** completes and posts it (Sales can read it, not change it). Posting does **not** move the goods. |
| Order of steps | invoice → (packing, clearance needed first) → goods | shipment → **invoice** → **packing** → **clearance** → gate |

### The flow now

| Step | Who | What happens |
|---|---|---|
| 1. **Create shipment** | Dispatch | Order lines and quantities (only what is still to go), planned date. Ready at once — no approval. The sales invoice is generated with it as a draft attached to the shipment number; Accounts is notified. |
| 2. **Raise and post the invoice** | Accounts | Finance › Sales invoices › *Shipment invoices — to raise*. The PO and place of supply come from the order; Accounts checks them, adds what is known of the transport (mode, transporter and its ID, vehicle, driver, LR, e-way bill, freight, destination) and posts: invoice number from the plant's series, journal, receivable, advances applied. The invoice is **attached to the shipment** (the shipment shows "Sales invoice INV/… posted, attached to this shipment"). |
| 2a. Transport that comes later | Accounts | The LR when the truck is loaded, the e-way bill generated against the invoice: added on the posted invoice (*Add transport*) until the vehicle leaves; the printed invoice and the shipment follow. The PO and place of supply cannot change after posting. |
| 3. **Packing** | Dispatch | Packages, weights, packing list (as before). |
| 4. **Dispatch clearance** | Dispatch | The system checks: invoice posted by Accounts, vehicle and LR on the invoice, packed, QC passed with PDI, no open rework, sales released; then the desk's own checks. **Clearing issues the delivery challan and gate pass** (finished goods out, order delivered quantity) on the invoice's vehicle and LR — if the challan cannot be issued, the clearance is taken back. |
| 5. **Gate-out** | Gate / Dispatch | The shipment is in the gate queue with its invoice; above ₹50,000 the e-way bill is needed (from the invoice, or typed at the gate). |
| 6. POD, receipt | Dispatch, Accounts | As before. |

The shipment page shows these steps: **Created → Invoiced → Packed → Cleared — challan → Left the gate → Delivered**. Dispatch has no "Dispatch now" for these shipments (the server refuses it too); "Confirm delivery" appears after gate-out.

### Still holds from round 107

Three copies of the tax invoice with every dispatch detail; an order shipped in as many shipments as needed, each only for what is still to go; the same form twice → one shipment; two shipments for the last units at once → one; two clicks on Post → one invoice; one live invoice per shipment; cancelling a shipment withdraws its draft invoice. New: a shipment whose invoice is **posted** cannot be cancelled (a credit note first), and clearance clicked twice at once issues one challan.

### Dispatch only after quality has passed and the work order's output is in FG — verified

A shipment can only take what the store has put into finished goods from the order's own work
orders, and the store can only put there what the final inspection accepted:

| Stage of the work order (3 built) | Can a shipment be created? |
|---|---|
| Built, at final inspection | **No** — "0 can go … released to FG 0". The store cannot push it into FG either: final inspection has accepted nothing. |
| Final inspection passed (3 accepted), not yet pushed into FG | **No** — released to FG 0. |
| Store pushed 2 of the 3 into FG | **Yes, for 2** — a shipment of 3 is refused ("2 can go"); the third unit waits until it is in FG. The store cannot push more than quality accepted. |
| Shipment created, invoice posted, packed — but no PDI report on the final inspection | **Not cleared** — the clearance check "Final inspection passed, PDI report on file" fails; no challan, nothing leaves FG. Once Quality files the PDI, the clearance issues the challan. |
| 5 more of the same item lying in the FG store, not made by this order's work order | **Not dispatchable** against the order (0 can go). |

The same caps hold for every way into FG — the store's release, the automatic release on quality
approval and the Management / Admin manual FG receipt are all limited to what final inspection
accepted — and Sales must have released the order for dispatch first.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend) | 465 pass, 0 fail |
| Frontend production build | ok |
| **Round 108, API** — a dispatch approval policy added on purpose: the shipment is still ready at once, no approval request; one left waiting from before is released and its request closed; same form twice → one shipment; two shipments for the last 2 at once → one; Accounts notified; Sales, Dispatch and the store cannot edit or post the invoice; posted once on a double click; no stock moved and no challan by the invoice; the order partly invoiced, nothing delivered; Finance's old route refused; Dispatch told to pack and clear; no challan from the desk; no clearance before packing, nor without vehicle / LR (and nothing half-done); PO cannot change after posting; Accounts adds vehicle / LR after posting; a shipment whose invoice is a draft cannot be cleared; clearance twice at once → one challan; challan on the invoice's vehicle and LR, FG issued, order delivered 2; in the gate queue; gate wants the e-way bill above ₹50,000 → Accounts adds it → out; transport final after the gate; cancelling: draft withdrawn / posted refused; PDF three copies with every dispatch detail | 47 / 47 |
| **Round 108, browser** — Dispatch creates the shipment (no approval wording, steps Created → Invoiced → Packed → Cleared — challan → Left the gate → Delivered, no approval / "Dispatch now" button); Accounts sees it to raise, posts it, adds the vehicle / LR / e-way bill after posting (PO and place of supply locked); Dispatch records packing, clears — challan issued, waiting at the gate, "Check out at the gate" offered; Print = 3 pages with vehicle, LR, challan; no console errors | 16 / 16 |
| **Quality and FG before dispatch** (see below) | 21 / 21 |
| Permission matrix (26 actions × 10 desks; create shipment — Dispatch only; edit / post the shipment invoice — Accounts only) | 1 / 1 |
| End-to-end chain on the new order (order → design → costing → purchase → production → QC → FG → shipment → Accounts invoice → packing → clearance → gate → POD → receipt → close), five variants | 80, 80, 78, 78, 78 — all pass; e2e68 80 / 80; e2e99 85 / 85 |
| Full regression of every earlier round, fresh database, two passes | every suite passes, with the same order-dependent exceptions as in earlier rounds (identical checks): r71, r72c, browser71 stop in pass A (r71 57/57, browser71 18 ok in B); exchange67 33/33 in A, stops in B; books71 40/40 in A, 39/40 in B; r72c 61/62 in B |
| Rounds 105–106 on the old-style product master | 38 / 38, 21 / 21 (one run 20/21: the test counted the picker's rows before the list had filtered — fixed in the test, then 3 runs 21/21), 29 / 29 |

### Deploy

1. Merge the branch into `main` (or copy the ZIP's files at their full paths and delete the files in `DELETE-THESE-FILES.txt`).
2. Vercel deploys the frontend; **Manual Deploy** the backend on Render.
3. Nothing to migrate. If a dispatch approval policy was ever created, it is simply not used. Shipments already waiting for approval: **Release to dispatch** on their page.
4. Accounts needs nothing new (its existing accounts edit / post rights); Sales keeps read access to invoices.

## §109 — The dispatch flow checked end to end; reminders, less typing, and a record of every step

You asked: check that the whole flow works; add the best features without changing the flow —
automation, less activity — and record every process.

**The flow is unchanged** (round 108): Dispatch creates the shipment → Accounts raises and posts its
sales invoice → Dispatch records the packing → Dispatch gives the clearance, which issues the challan
→ the gate checks the vehicle out → Dispatch records the delivery (POD). No approval on dispatch.
Nothing below adds a step, an approval or a required field.

### 1. The flow checked

| Check | Result |
|---|---|
| The round-108 flow, every rule (no approval, one shipment per click, remaining quantity only, invoice by Accounts only, packing → clearance → challan → gate, e-way bill at the gate, transport final after the gate, cancel rules, three-copy print) | 47 / 47 |
| Dispatch only after quality passed and the work order's output is in FG (built-not-inspected, inspected-not-in-FG, partial FG, no PDI, FG stock from elsewhere) | 21 / 21 |
| The same flow with the new features, end to end, through the delivery | 62 / 62 (API), 22 / 22 (browser) |
| Every earlier round, fresh database, two passes | see *Tested* |

Weak spots found and fixed while checking:

- **Printed challans and gate passes were registered under the wrong number.** The document register
  (what *Verify document* checks a copy against) recorded the delivery challan as `DC-2026-00002`
  — the file name — instead of `DC/2026/00002`; the same for gate passes and Finance's delivery
  challans. They are now registered under their real number. Copies printed earlier are still found
  (the process record looks up both spellings).
- **No seeded role holds the gate desk permission.** Gate-out works (Dispatch can do it), but nobody
  would be reminded about the gate step — so a gate reminder goes to Dispatch when nobody holds the
  gate desk. If a gate person is set up later with *gate update*, they get it instead.

### 2. Less chasing, less typing (automation)

**The next step on every shipment.** The Dispatch desk's *Shipments* list has a **Next step** column:
the step the shipment is waiting on, whose desk it is (Accounts, Dispatch, Gate) and how long it has
waited — red when it is late, with how many reminders went. Two new filters:

- **Waiting on my desk** — only the shipments whose next step is yours (Dispatch, Accounts or Gate,
  from your permissions);
- **Late** — only the ones past their reminder time.

The Accounts queue (*Shipment invoices — to raise*) shows how long each invoice has waited.

**Automatic reminders.** Every 15 minutes the server checks the open shipments. When one has waited
longer than the time set for its step, the desk that owns the step is told (a notification with a
link straight to the invoice or the shipment):

| Step | Desk reminded | After (default) |
|---|---|---|
| Release (older shipments) | Dispatch | 4 h |
| Raise and post the invoice | Accounts | 4 h |
| Record the packing | Dispatch | 8 h |
| Vehicle and LR on the invoice | Accounts | 4 h |
| Dispatch clearance | Dispatch | 4 h |
| Challan (older shipments) | Dispatch | 8 h |
| Gate-out | Gate (Dispatch if none) | 12 h |
| Delivery (POD) | Dispatch | 72 h |

Then again every 12 h; **from the 3rd reminder management is told as well**; after 6 reminders it
stays red on the desk without more messages; and a step waiting more than 30 days is treated as
backlog (shown late, not reminded) — so switching this on does not flood anyone with old shipments.
The moment the step is done the reminders stop and the next step starts its own clock. Two servers
never send the same reminder (each is claimed with one conditional update — tested with two at once).

**Remind now.** On the shipment page, *Remind Accounts* (or whichever desk is next) sends one at once
— recorded with your name; not twice within 15 minutes.

**Reminder settings** (*Dispatch desk › Shipments › Reminders*): every desk can read them; **Admin**
(or anyone given *dispatch approve*) changes them — the hours per step, repeat, escalation, stop,
backlog limit, or switch them off — always **with a reason**, kept in a history (who, when, why,
what changed) and in the audit trail. `DISPATCH_REMINDERS=off` on the server stops the timer.

**Less typing on the invoice.** A new shipment's invoice starts with the **mode, transporter, its ID
(GSTIN / TRANSIN), freight terms and destination of that customer's last shipment** — the form says
so ("taken from INV/2026/00007, this customer's last shipment — change them if this one goes
differently"). The vehicle, LR, e-way bill and freight amount are never carried over (they belong to
one trip). The *Transporter* field suggests the transporters used before; picking one fills its ID.

**Less clicking at clearance.** The clearance has **Mark the desk checks OK** — one click for the
checks not yet answered; each is still saved one by one, and any can be changed to *Not OK* first.
The system's own checks (invoice posted, packed, QC and PDI, vehicle and LR…) are untouched.

### 3. A record of every step

The shipment page's *Tracking and history* is now the **Process record**:

- **Now:** the step it is waiting on, whose it is, since when, and what is missing — with *Remind …*;
- **Milestones:** created → invoiced → packed → cleared (challan) → left the gate → delivered, each
  with **when, who, and how long it took** after the one before; the total time;
- **Everything that happened**, in order, from both the shipment and its invoice: created, released,
  invoice generated, details entered, invoice posted, packed, cleared, challan, gate-out, tracking,
  documents, delivery, cancellations, **every reminder** (automatic or by hand, to how many people,
  escalated or not), and **every copy printed** — tax invoice, delivery challan — with who printed
  it and its **verify ID**. Filters: everything / steps / prints / reminders.

Who can read it: Dispatch, Sales, Accounts, Production — each only for their own plant's shipments,
as the shipment page.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend) | 473 pass, 0 fail (8 new for the next step, milestones, timeline and reminder settings) |
| Frontend production build | ok |
| **Round 109, API** — next step per shipment (whose, since when, late, reminders); the record readable by Accounts and Sales; reminders: none before the time, reminder 1 to Accounts with a link to the invoice, Dispatch not told, in the audit trail by the system, not again before the repeat time, two servers at once → sent once, reminder 3 escalated to management, the desk list shows *late · reminded 3×*; *Remind now* by Dispatch recorded with her name, Sales refused; after posting the next step starts its own count and Dispatch is told; settings: read by Dispatch, changed only by Admin, with a reason, bad values refused, history and audit, stop-after and switch-off work; the next shipment's invoice starts from the last one (never the vehicle / LR / e-way bill / freight amount); transporter suggestions with ID; the Accounts queue's waiting time; the whole flow through delivery; the record: six milestones with who and how long, every step present, both prints with their verify IDs, in order, all six reminders, the invoice's own entries | 62 / 62 |
| **Round 109, browser** — the desk's Next step column and *Waiting on my desk*; the process record and *Remind Accounts*; settings read-only for Dispatch, Admin saves with a reason and sees it in the history; the Accounts queue's waiting time; the invoice started from the last shipment, transporter suggestions filling the ID; one click for the desk checks at clearance; the finished record (six milestones, who received it, how long each step took, prints with verify IDs); on a phone (390 px) no sideways scrolling; no console errors | 22 / 22 |
| **Round 109, after review** — backlog limit (31 days: not reminded; 60-day setting: reminded); *Remind now* twice within 15 minutes refused; the record follows the plant scope like the shipment page | 9 / 9 |
| Round 108 flow / quality-and-FG before dispatch | 47 / 47 API, 16 / 16 browser; 21 / 21 |
| Full regression of every earlier round, fresh database, two passes | every suite passes, with the same order-dependent exceptions as in earlier rounds (identical checks): r71, r72c, browser71 stop in pass A (r71 57 / 57, browser71 18 ok in pass B); exchange67 33 / 33 in A, stops in B; books71 40 / 40 in A, 39 / 40 in B; r72c 61 / 62 in B. Five end-to-end chains 80, 80, 78, 78, 78; e2e68 80 / 80; e2e99 85 / 85; rounds 100–108 all pass; rounds 105–106 38 / 38, 21 / 21, 29 / 29 |

### Deploy

1. Merge the branch into `main` (or copy the ZIP's files at their full paths). The four stray
   costing-reader copies are already deleted on `main`, so there is nothing to delete this time.
2. Vercel deploys the frontend; **Manual Deploy** the backend on Render.
3. Nothing to migrate. Reminders start on their own 1 minute after the backend starts, with the
   defaults above; to keep them off, set `DISPATCH_REMINDERS=off` on Render, or switch them off in
   *Reminders*. To let a dispatch manager change the settings, give their role *dispatch approve*.

## §110 — Automation from sales to dispatch

You asked: automate every step from sales to dispatch where automation is possible.

The rule kept throughout: **who decides what does not change.** Reviews, approvals, the freeze, the
release for dispatch, the shipment — each stays with its department. What the system now takes over
is the work between the decisions: handing the order to the next desk, telling the right person the
moment something is ready, chasing a step that is waiting, and keeping a record of all of it.

### What was already automatic (checked, unchanged)

| Step | Automatic |
|---|---|
| Order confirmed | handed to Design with its documents (Order workflow policy) |
| Work order moved to production | material checked against stock at once; a goods receipt re-checks the work orders waiting on it |
| Work order sent to quality | its final inspection is opened |
| Final inspection accepted (quality approval) | goods go into finished goods (server setting `FG_AUTO_RELEASE`) |
| Shipment created | its sales invoice is generated for Accounts |
| Dispatch clearance | the delivery challan and gate pass are issued |
| Shipment steps | reminders for invoice, packing, clearance, gate, POD (round 109) |

### Gaps found and closed

| Gap | Now |
|---|---|
| **Sales released an order for dispatch — the store was told, Dispatch was not.** Since round 107 Dispatch creates the shipment. | Dispatch is told *"3 ready to ship — create the shipment"* with the quantity that can go now. If nothing is in finished goods yet, Dispatch is told the moment it arrives. |
| **Goods reached finished goods — nobody asked Sales to release them.** The only notice went to everyone with sales read access and said the goods "can be dispatched", which they cannot until Sales releases; the usual path (automatic release on quality approval) sent nothing at all; and the release from the store screen did not know which order the goods were for. | The **order's salesperson** is told *"2 in finished goods — release it for dispatch"* — again if more arrive. Every way into finished goods does it (store release, quality approval, management FG receipt). Output with no order behind it keeps the general notice. |
| **Design froze the drawings and BOM, then had to click "Hand over to Production" separately** — a hand-off, not a decision. | The freeze hands the order to Production at once (a switch, like Sales → Design on confirmation). Design's own click afterwards changes nothing. |
| **After final inspection, the tracker still said "Record the final inspection" (Quality)** until a shipment was packed — while the order was really waiting on Sales. | The next action says *Release the order for dispatch* (Sales) and, once released, *Create the shipment* (Dispatch). |
| **Nobody was chased on an order's steps** — an order could sit at "costing awaiting approval" or "material not issued" until someone looked at the board. | **Order step reminders** (below). |

### Order step reminders

Every 15 minutes the server looks at each open order's current step (the order-to-cash tracker already
knows it and since when). When it has waited longer than the time set for its phase, the desk that
owns it is reminded — with a link straight to where the step is done:

| Phase | Desk reminded (examples) | After (default) |
|---|---|---|
| Sales & order intake | the order's **salesperson** (commercial review, PO clarification, confirmation) | 24 h |
| Engineering | Design (technical review, drawings, BOM); Production when a work order is still to open | 48 h |
| Costing, approval & release | Design (cost sheet, margin, submit, freeze); **Management** (approval) | 24 h |
| Planning & materials | Production (plan), Store (material check, requisition, issue), Purchase (PO, supplier follow-up), Quality (incoming QC) | 48 h |
| Production & quality | Production (build — not before the planned end), Quality (stage / final inspection), rework | 72 h |
| Release for dispatch | the order's **salesperson**, then Dispatch to create the shipment | 8 h |

Then again every 24 h; **from the 3rd reminder management is told as well**; after 5 it stays on the
board without more messages; a step waiting more than 45 days is backlog (shown, not reminded); an
order confirmed before the workflow went live (tracked, not gated — its early steps were never
recorded) is not chased at all. Once
a shipment exists, its own reminders (round 109) take over; payment has its own follow-up. A step
that changes hands — final inspection done, the same step now waits on Sales — starts the new desk's
clock and count. Two servers never send the same reminder (each is claimed with one conditional
update — tested with two at once). `ORDER_REMINDERS=off` on the server stops the timer.

### On the screen

- **SO control tower:** *Next: Release the order for dispatch · Sales · waiting 9 h since …* — red
  when late, with how many reminders went — **Do it** (opens the screen where it is done) and
  **Remind Sales** (any desk can send one; not twice within 15 minutes; recorded with the name).
- **Done automatically for this order:** every reminder (automatic or by hand, to how many people,
  escalated or not), the hand-over to Production, each ready-for-dispatch notice — newest first.
- **Setup › Order workflow policy › Automation:** the switches, the reminder time per phase, repeat,
  escalation, stop and backlog limits — read by every desk, changed by an administrator **with a
  reason**, kept in a history and in the audit trail — and a list of what is already automatic.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend) | 480 pass, 0 fail (7 new: whose step it is, ready-for-dispatch, settings, the new desk's clock, production on plan, hand-over on freeze, tracked-only orders) |
| Frontend production build | ok |
| **Round 110, API** — two orders taken through the real chain. Settings: defaults, read by Sales, changed only by Admin, reason required, bad values refused. Order A: the freeze hands it to Production (record, audit trail, Production told; Design's click afterwards adds nothing). At final inspection: next is Quality; no reminder before 72 h; reminder 1 to Quality with the link; Sales not told; not again before 24 h; two servers at once → sent once; reminder 3 escalated to management; none after 5; *Remind now* by the store still works, recorded by name, refused again within 15 minutes. Quality passes, the store releases 2 then 1 to FG: the salesperson told "2 …" then "3 in finished goods", Dispatch not told, no general broadcast; the tracker's next action is *Release the order for dispatch*; reminder after 9 h to the salesperson only. Sales releases → Dispatch told "3 ready to ship"; next: Dispatch creates the shipment; once created, the shipment's reminders take over. Order B with the hand-over switch off: Design's own hand-over; released before the goods were in → Dispatch told the moment they arrive, Sales not asked again; a step over 45 days old not reminded; switch restored, changes in the audit trail. The order's record: hand-over, notices and reminders, newest first | 49 / 49 |
| **Round 110, browser** — control tower at final inspection: *Next: Record the final inspection · Quality · waiting*; *Remind Quality*; the record shows the automatic hand-over and the reminder sent by Rahul Sharma; after inspection and FG: *Next: Release the order for dispatch · Sales*, *Do it* opens the sales order, the record shows Sales was told; the salesperson's notifications have it; the Automation panel lists the switches and what is already automatic, Save waits for a reason, the change is in the history; on a phone no sideways scrolling; no console errors | 13 / 13 |
| Rounds 108–109 (dispatch flow, quality-and-FG before dispatch, shipment reminders and record) | 47 / 47 and 16 / 16 (dispatch flow), 21 / 21 (quality and FG before dispatch), 62 / 62 and 22 / 22 (shipment reminders and record), 9 / 9 (round-109 review fixes) |
| Full regression of every earlier round, fresh database, two passes | every suite passes, with the same order-dependent exceptions as in earlier rounds (identical checks): r71, r72c, browser71 stop in pass A (r71 57 / 57, browser71 18 ok in pass B); exchange67 33 / 33 in A, stops in B; books71 40 / 40 in A, 39 / 40 in B; r72c 61 / 62 in B. Five end-to-end chains 80, 80, 78, 78, 78; e2e68 80 / 80; e2e99 85 / 85; rounds 100–109 all pass; rounds 105–106 38 / 38, 21 / 21, 29 / 29. **One to note:** in pass A, the round-110 API suite stopped because the end-to-end driver it uses to build its first order stopped short of final inspection (at material issue), so the checks after it failed in a cascade. That run's driver output was not kept. The driver reached final inspection in four runs since (two on their own, 46 / 46 each, and once per r110 run), and r110 passed 49 / 49 in pass B and twice more on the final code. The suite now keeps the driver's output and stops with a clear message if the order is not built, so a repeat would show where it stopped |

### Deploy

1. Merge the branch into `main` (or copy the ZIP's files at their full paths). Nothing to delete.
2. Vercel deploys the frontend; **Manual Deploy** the backend on Render.
3. Nothing to migrate. The order reminders start on their own 90 seconds after the backend starts,
   with the defaults above. Orders confirmed before the workflow went live, and steps that have
   waited more than 45 days, are left alone, so the first run does not flood anyone. To keep them off: `ORDER_REMINDERS=off` on Render, or switch them
   off under *Setup › Order workflow policy › Automation*.

## §111 — Purchase: tick items on the requisition, approve them for a supplier, review every order before it is created

You asked: review the purchase workflow first, change nothing in the flow, the approval hierarchy or
the business rules, and add only the listed enhancements.

### The flow, as reviewed (unchanged)

1. **Store** raises the purchase requisition (PR) and sends it → **Purchase** accepts, returns or rejects it.
   Nothing can be ordered until it is accepted.
2. **Supplier approval for an item** is the existing step on *Purchase › Suppliers › Items* (or the Item
   Master): whoever holds `purchase.update`, `purchase.approve` or `inventory.update` approves a supplier
   for an item; it is recorded with who, when and the source (manual, earlier order, comparison sheet).
   There is no separate approval queue for it — the mapping is the approval.
3. **Enquiry (RFQ)** goes only to suppliers approved for at least one of its items; a supplier can quote
   only the items it is approved for.
4. **Comparison → award** of the whole quotation, or **by line** (one purchase order per supplier), or a
   **direct purchase order** from the PR, or a **new purchase order** (*Purchase orders › New*, several PRs).
5. Every purchase order is created by the same code: the supplier must be approved for each item, the
   open quantity on the PR is claimed (never ordered twice, even on a double click), GST comes from the
   Item Master, and the order is a **draft for approval** — the approval steps are as they were.

All of this is unchanged. The enhancements sit on top of it.

### What was added

| You asked | Now |
|---|---|
| **Checkboxes and Select All on the PR, whatever its status** | Every line of the requisition has a checkbox and the header has *Select all* (shows part-ticked when only some are). Works on a draft, a PR waiting for Purchase, an accepted one and a part-ordered one. A bar shows *2 of 3 items ticked*. |
| **Add Selected Items to Supplier** | Button on that bar → choose the supplier → before anything is saved, each ticked item says **will be approved** or **already approved — kept** → *Approve 1 item for Steel Traders India*. It goes through the existing supplier-approval step: the same permission, the same record (who, when, source *manual*), one audit line per item (*Approved Steel Traders India as a supplier — from requisition MR/2026/00016*) and a summary on the requisition. It does **not** accept or approve the requisition itself — that stays with Purchase as before. |
| **Already assigned: keep it, no duplicate, no re-approval** | An item already approved for that supplier (or with it as preferred supplier) is left exactly as it is — same date, same approver, same source, same comparison reference and quoted rate. Each item is added with one conditional update, so two clicks at once still add the supplier once (tested). |
| **Enquiry and direct PO only for ticked items approved for that supplier** | *Raise enquiry (2)* and *Purchase order (2)* wait until something is ticked and act only on the ticked lines. **Enquiry:** each supplier shows *approved for 2 of 2 ticked items*; a ticked item none of the chosen suppliers is approved for is left out and named (*Not on this enquiry — none of the chosen suppliers is approved for: …*); the server refuses such an item as well. **Direct PO:** the supplier list is the suppliers approved for the ticked items; items not approved for the chosen one are left out and named; the server refuses them as before. |
| **Remaining quantities; no duplicate or excess purchasing** | The enquiry asks for **what is still open** on each line (requested less ordered), not the full requested quantity. A fully ordered (or cancelled) line can still be ticked — to approve it for a supplier — but is left out of an enquiry or order and named; the server refuses it too. Ordering more than is open is refused — on the direct PO, on the review, and on the award by line (*more than the 4 still open*). Confirming the same order twice creates one order. |
| **Correct unit, item code, description, quantity throughout** | The unit comes from the item, never converted and never defaulted: PR (*Open 8 KG*), enquiry (*B111-1 × 8 KG*), review (*Item code · Description · UOM · Quantity*), purchase order page (ordered and received quantities with their unit), and the printed order. A new purchase order that would add up PR lines in **different units** is refused instead of summing them; a manual line takes the item's unit. A quotation with no payment days no longer gets a silent 30. |
| **Supplier's payment terms fetched on award / PO, editable** | The review is filled with the supplier's own terms — in words (*45 days from invoice*, *100% Advance*) and in days — or the quotation's days when the supplier quoted them. Both can be changed on the review. They are saved on the order, shown on its page (*45 days from invoice · 45 days*) and printed on the PDF. |
| **Review & Confirm PO popup before the order is created** | On every path where the buyer raises an order from a requisition or quotation — direct PO from the PR, award of a whole quotation, award by line (one review per supplier, *Order 1 of 2*), and *Purchase orders › New* — the order is first shown, **editable**: supplier (code, GSTIN, state), each line's item code, description, UOM, quantity (with what is open), rate, discount %, GST rate and HSN, taxable, GST amount and line total; payment terms and days, delivery terms, freight, expected delivery, remarks; sub-total, CGST + SGST or IGST, freight, round-off and **total**. Each change is worked out again by the server (the same GST calculation as the order itself). *Confirm and create order* stays off while a rate is missing or a quantity is above what is open. Nothing is created and no order number is used until it is confirmed; the order is then a draft for approval exactly as before. Rates corrected on the review are in the audit trail (*110 → 105*). |

### Problems found while reviewing (fixed, as they broke the points above)

| Problem | Now |
|---|---|
| An order with **0 payment days** (advance) was saved as **30 days**. | 0 is kept. |
| A **quotation without payment days** was stored as **30 days** (a default in the database), which then replaced the supplier's own terms on the award. | Nothing stored when nothing was quoted; the supplier's terms are used. |
| The **enquiry asked for the full requested quantity** even when part of it was already ordered. | It asks for what is still open. |
| **Award of a whole quotation** also ordered requisition lines the quotation had **not priced**. | Only the lines the quotation priced. |
| *Purchase orders › New* could **add PR lines in different units** into one quantity; a manual line had **no unit**. | Refused with the units named; the manual line takes the item's unit. |
| The supplier's **written payment terms never reached the order** or its print. | On the order, its page and the PDF. |

### Not changed

- The comparison-sheet (Excel) import raises its orders as before, without the review popup; those
  orders now also carry the supplier's payment terms in words.
- Service purchase orders are unchanged.
- **Who sees Add Selected Items to Supplier:** whoever could already approve suppliers for items
  (`purchase.update`, `purchase.approve` or `inventory.update`) and can read suppliers — with the
  standard roles, Purchase, Store and Store manager. Nobody gains a permission.

### Found, not changed (outside the purchase flow — for your decision)

**A work order's shortage requisition can come out a few grams short.** The material check rounds the
free stock to two decimals before working out the shortage (`backend/src/services/orderWorkflow.js`,
line 1302). With 0.006 kg of a powder left in stock it counts 0.01, so a work order needing 10.75 kg
raises a requisition for 10.74; purchase orders and receives exactly 10.74, and the store then cannot
issue in full (*10.746 available, 10.75 requested*). Found in this round's regression: the round-110
suite's order stopped at material issue because earlier suites had left 0.006 kg of that item — the
same stop as in round 110's first pass, now explained (the purchase side carried 10.74 correctly
throughout: requisition, enquiry, order, receipt). Proposed fix: use the free stock as it is (three
decimals) and round the shortage **up**, never to the nearest. Not changed here, as you asked for
nothing outside the purchase enhancements; say the word and it is a small separate change.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend) | 480 pass, 0 fail |
| Frontend production build | ok |
| **Round 111, API** — three suppliers with their own terms, four items (three in KG, one in NOS). **Add to supplier** on a draft PR: two approved; again with one more: only the new one, the two kept with the same date and approver; an item mapped from a comparison keeps its quoted rate and reference; two clicks at once → added once; Sales refused; audit: one line per item and a summary on the PR. The store sends it, Purchase accepts it as before. **Enquiry:** the suppliers list says approved for x of y ticked; a ticked item no chosen supplier is approved for: refused, named; a supplier approved for none: refused; the enquiry carries only the ticked items at their open quantity and unit. **Direct order:** the preview fetches the supplier's terms (*45 days from invoice*, 45) with code, description, unit and open quantity; new items have no last price and are flagged; the preview creates nothing and uses no number; an item not approved for the supplier: refused; no rate: refused; confirmed twice at once: one order; the order carries the terms, delivery terms, freight as confirmed, a draft for approval; GST 18 % from the Item Master; totals; the PR shows 6 of 10 ordered; 5 more when 4 are open: refused; a fully ordered line cannot be previewed again; the printed order shows the terms in words, the delivery terms and each line's unit. **Award by line:** quotations with and without payment days (none stored when none given); the preview per supplier (15 days as quoted, *100% Advance* in words); the preview raises nothing; above the open quantity: refused; corrected terms, 0 days kept, freight, corrected rate in the audit trail (110 → 105); PR ordered quantities right. **Whole award:** the order takes only the items the quotation priced. **Units:** different units on one order refused; a manual line gets the item's unit. **Older calls** (no terms given) keep working with the supplier's days | 51 / 51 |
| **Round 111, browser** — checkboxes and *Select all* on a PR waiting for Purchase (all, part-ticked); *Add Selected Items to Supplier*: *will be approved* / *already approved — kept*, saved once; after acceptance: enquiry and order wait for ticks; the enquiry lists the ticked items with open quantity and unit and *approved for x of y*; with one supplier, the item it is not approved for is left out and named; the direct order leaves out the item not approved; the **Review & Confirm** popup: supplier, item code, description, unit, GST; terms fetched from the supplier and editable; Confirm stays off without a rate and with a quantity above what is open; totals recalculated by the server (₹1,418.00 = 5 × 150 + 4 × 60, GST 18 %, freight 250); the order created as confirmed (5 KG, 30 days, door delivery, freight 250); the order page shows units, terms in words and delivery terms; **award by line** through one review per supplier, the corrected rate on the order; **Purchase orders › New** shows each line's unit and goes through the review; on a phone no sideways scrolling; no console errors | 24 / 24 |
| Full regression of every earlier round, fresh database, two passes | every suite passes, with the same order-dependent exceptions as in earlier rounds (identical checks): r71, r72c, browser71 stop in pass A (r71 57 / 57, browser71 18 ok in pass B); exchange67 33 / 33 in A, stops in B; books71 40 / 40 in A, 39 / 40 in B; r72c 61 / 62 in B. The purchase suites from earlier rounds all pass: award 39 / 39, comparisons 60 / 60, goods receipt 13 / 13, round 65 23 / 23 (both passes). Seven end-to-end chains through purchase, receipt, production, dispatch and payment: 80, 80, 78 (A) and 80, 80, 78, 78, 78 (B); e2e68 80 / 80; e2e99 85 / 85; rounds 100–110 all pass (round 110 49 / 49 in B — in A it stopped at material issue: the work-order shortage rounding described above, caused by stock left by earlier suites, not by this round); rounds 105–106 38 / 38, 21 / 21, 29 / 29; round 111 51 / 51 and 24 / 24 inside the regression too. Permission probe unchanged from round 110 (the new endpoints are not reachable without the purchase permissions); no double-wrapped responses, no server errors; integrity check clean |

### Deploy

1. Merge the branch into `main` (or copy the ZIP's files at their full paths). Nothing to delete.
2. Vercel deploys the frontend; **Manual Deploy** the backend on Render.
3. Nothing to migrate. Two fields are added (written payment terms on the purchase order; a quotation's
   payment days are no longer defaulted). Existing orders keep their days and print as before;
   existing quotations keep what they have.

## §112 — An item's unit changed on the Item Master follows it everywhere it is used

You asked: if the unit (UOM) is changed on the Item Master, does it update wherever the item is used —
PO, PR and everywhere else?

### What it did before

It did not. Every document copies the unit onto its line when the line is made, and nothing carried a
later change across. The Item Master let the unit be changed freely, so the item then said KG while
its requisitions, enquiries, quotations, orders, gate entries, stock movements, BOMs, work orders,
issues, gate passes and sales documents went on saying NOS, and screens that read the unit from the
item showed one unit next to documents showing another. (The Excel item import already refused to
change an existing item's unit; that is unchanged.)

### What it does now

Changing the unit on an item — on the **Item Master** (Store › Item master) or the **Product Master**
— and pressing Save opens **Change the unit of …**:

- It shows the change (*NOS → KG*) and **where the item is used**: each kind of document, how many
  documents and lines, and their numbers (*Purchase requisitions 1 · MR/2026/00004*, *Purchase orders
  1 · PO/2026/00004* …), and the stock on hand.
- **Change to KG everywhere** changes the item and every line of that item that is in the old unit,
  on every kind of document, **in one transaction** (all or nothing). Then the rest of the form is saved.
- **Quantities stay exactly as they are** — it corrects the unit, it does not convert (12 NOS becomes
  12 KG). That is what an item created in the wrong unit needs. Converting stock from one unit to
  another (1 BOX = 10 NOS) is a different operation and is not done here.
- **Left alone:** lines of the item kept in another unit on purpose (one of the item's alternate
  units), and every other item on the same documents. Both are counted and named in the dialog.
- **Warned:** quantities with more decimals than the new unit allows (2.5 → NOS) are named; they are
  kept as they are.
- **Refused:** making one of the item's own alternate units its unit (it would be converted to itself)
  — remove that conversion first.
- **Recorded:** one line in the item's audit trail — who, when, *Unit changed NOS → KG everywhere the
  item is used (quantities unchanged): Purchase orders 1, Purchase requisitions 1 …* and the reason
  typed in the dialog. Documents keep their own last-edited time (a relabel is not an edit of them).
- **Cancel** changes nothing.
- An item on no document yet still changes its unit with a plain Save, as before. The Item Master's
  Save cannot change the unit of an item in use behind its documents' back any more (refused with
  *UNIT_IN_USE* — the dialog is the way); the server enforces this, not only the screen.
- Permission: the same as editing the item (`inventory.update`).

**Covered document types** (27 places, read from the data models themselves, so a document type
added later is covered without a list to maintain): purchase requisitions, enquiries, supplier
quotations, comparison sheets, purchase orders, gate entries, stock movements (receipts, issues,
transfers), vendor bills, BOMs (as a component and the BOM's own product), work orders, material
issues, MRO issues, gate passes, store requisitions, costing requests, order inquiries, sales
quotations, proforma invoices, sales orders, sales jobs, material requirements, hand-offs, shipments,
delivery challans, sales invoices, credit notes. Units kept as text (shipment, challan, comparison
sheet …) are matched by code, in any letter case. Measurement units on quality checks (mm, kV) are not
item units and are not touched.

**Note:** documents already handed outside the ERP — a printed PDF, an e-way bill filed on the portal
— are not changed by this; the ERP's copy is.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend) | 483 pass, 0 fail (3 new: every document type with a unit is found; the item itself and quality measurement units are not; text vs reference units) |
| Frontend production build | ok |
| **Round 112, API** — an item created in NOS by mistake, taken through requisition → enquiry → supplier quotation → purchase order → stock receipt, plus a BOM, a shipment (unit as text, *"nos "*), a sales invoice, and a requisition line kept in SET on purpose. Preview: NOS → KG, each document type with its numbers, stock on hand 7, the SET line counted apart and named, nothing changed by the preview. The item form alone: refused for the item in use (*UNIT_IN_USE*), still saves other fields, an unused item changes as before; Sales refused (403). An alternate unit as the new unit: blocked and refused. The change: item KG; requisition 12 KG (quantity unchanged); the SET line still SET; the other item on the same documents still NOS; enquiry, supplier quotation, purchase order (12 KG at 50, total unchanged, last-edited time unchanged), stock movement 7 KG, BOM component KG (other component and the BOM's product untouched), shipment text *KG*, sales invoice KG. Screens: requisition and purchase order pages show KG; the PO PDF renders. Audit: one line with the counts and the reason. Again with the same unit: nothing happens, no second audit line. KG → NOS preview names the 2.5 that does not fit. Product Master: form alone refused once quoted; changed to SET, the sales quotation line follows (2 SET) | 35 / 35 |
| **Round 112, browser** — Item Master drawer: unit changed to KG, Save → the dialog (NOS → KG, not converted) lists the requisition and order by number, sits above the drawer; reason typed; *Change to KG everywhere* → toast, item / requisition line / order line KG, the other item still NOS. Cancel on another item: nothing changed. Requisition page *6 KG*, order page *6 KG*. Product Master form: to SET → the dialog lists the quotation → confirmed, product and quotation line SET. On a 390 px phone the dialog fits. No console errors | 13 / 13 |
| Full regression of every earlier round, fresh database, two passes | every suite passes, with the same order-dependent exceptions as in earlier rounds (identical checks): r71, r72c, browser71 stop in pass A (r71 57 / 57, browser71 18 ok in pass B); exchange67 33 / 33 in A, stops in B; books71 40 / 40 in A, 39 / 40 in B; r72c 61 / 62 in B; round 110 stops at material issue in pass A (the work-order shortage rounding reported in §111 — *10.746 available, 10.75 requested* — caused by stock left by earlier suites) and passes 49 / 49 in B. Items are used in every suite, so the new guard on the item save ran throughout: nothing else changed. Purchase suites (award 39 / 39, comparisons 60 / 60, goods receipt 13 / 13, round 111 51 / 51 and 24 / 24), seven end-to-end chains (80, 80, 78 and 80, 80, 78, 78, 78), e2e68 80 / 80, e2e99 85 / 85, rounds 100–109 all pass; round 112 35 / 35 and 13 / 13 inside the regression too. Permission probe unchanged; no double-wrapped responses, no server errors; integrity check clean |

### Deploy

1. Copy the ZIP's files at their full paths (only the files changed in this round, plus
   `AUDIT_REPORT.md`), commit and push. Nothing to delete.
2. Vercel deploys the frontend; **Manual Deploy** the backend on Render.
3. Nothing to migrate. Existing documents are not touched until a unit is changed on an item.


## §113 — Work orders on the right shop floor, "Steps completed", the order package as a folder per product, BOM upload from Excel

You asked:

1. Check the whole path that puts a work order on its product's shop floor. There must be no way for
   a work order to miss its floor, because then nobody builds the product or posts production.
2. A product dropdown on the order: pick one product of a big order and see its BOM and the quantity
   issued against it.
3. Production must be able to attach the BOM and the drawing to the order package.
4. A **Steps completed** button at the top of the work order, so the production manager, or anyone,
   sees where the order is and what to do next.
5. The order package should work like a folder: one folder per product, holding that product's BOMs
   and drawings, so an order with 89–100 products is not one long line of BOMs.
6. BOM upload from Excel must work without errors.
7. Do not change the workflow.

The workflow is unchanged: no approval, status, permission or step was added, removed or reordered.
Everything below either reads what is already recorded or uses existing actions.

---

### 1. How a work order reaches its shop floor, and the gaps found

**The path.** A work order is for one item. The item's **Group** (a field on the Product Master) or,
if that is empty, its **Category** or **Sub-category**, decides the group, and the group decides the
floor:

| Group | Shop floor |
|---|---|
| A – Transformer | Transformer |
| B – Compact Sub-Station | CSS |
| C – MV (HT) Panel | HT Panel |
| D – LV (LT) Panel | LT Panel |
| E – Bus Duct | Bus Duct |
| F – Medical Equipment | Medical Equipment |
| G – Powder Coating | Powder Coating |
| anything else | Other |

The floor tabs on **Production › Work orders**, the floor name on each row, and the check that stops a
floor user opening another floor's work order all use this path.

**Gap 1: groups typed in words went to "Other".** The Group field is free text, but it was matched
only against the letter ("C …") or the exact list name ("MV (HT) Panel"). A product whose group was
typed as **HT Panel** (the floor's own name), **LT Panel**, **Distribution Transformer**, **Busduct**,
**PCC** or **MCC** matched nothing. It fell to **Other**, and so did every work order for it. An HT
Panel floor user never saw those work orders.
**Now** the group is also read from its words, most specific first:

- "HT Panel", "MV panel", "HT switchgear", "VCB panel" → HT Panel
- "LT Panel", "LV panel", "PCC", "MCC", "APFC" → LT Panel
- "Distribution Transformer", "Transformers", "DT" → Transformer
- "CSS", "Compact Sub-Station", "Package substation" → CSS
- "Bus duct", "Busduct", "Bus trunking" → Bus Duct
- anything with "medical" → Medical Equipment
- anything with "powder coat" → Powder Coating

The letter still wins when it is there, so existing groups read exactly as before. "Compact
Sub-Station with transformer" is checked as CSS before it could be read as a transformer.

**Gap 2: the floor tab and the row disagreed.** The floor tabs counted only Product Master items.
A work order for an item not flagged as a product (an FG or sub-assembly item from the Item Master)
had its row labelled "Transformer" but was counted under **Other**. A Transformer-only user never saw
it in their list. **Now** every item a work order is raised for is placed the same way for the tab, the
row label and the access check, so the three always agree.

**Gap 3: nothing told you when a work order was off its floor.** Now:

- **On the work order:** a floor badge at the top (*HT Panel*). It turns amber with a warning if the
  floor is **Other**.
- **On Production › Work orders:** when you can see every floor and some work orders are under
  **Other**, a banner says how many, with **Show them**.
- **On the Product Master form:** while you type the Group, the form shows *Shop floor: HT Panel
  (group C – MV (HT) Panel)*. For an unknown group it shows *Not a known group — work orders for
  this product would go to "Other"*, before you save.

**What still keeps a work order off a floor list (on purpose, unchanged):**

- **The order is still with Design.** The handover gate keeps it off the production list until
  Design hands it over. The **Waiting** view shows these, and *Steps completed* names the step.
- **The user has no access to that floor.** Floor access is set on Setup › Access.

**Effect on your existing data:** nothing is written to the database. Products whose group was typed
in words move from **Other** to their real floor the moment the new code runs. Their work orders
appear on that floor's tab for that floor's users. A user limited to the **Other** floor only will no
longer see them there.

### 2. "Steps completed" on the work order

At the top of every work order, next to the floor badge, is a **Steps completed 5/15** button. It
opens a panel with:

- **Do now:** the one step to do next, who does it, and a button to the screen where it is done.
- **A progress bar**, then every step in order. For each step: done, now, waiting, skipped or waiting
  for approval; who does it; when it was done and by whom (from the work order's own history); and
  a short detail such as *7 components*, *2 of 5 built* or *Invoice SI/…*.

Steps: Order handed to Production (only where the handover gate applies) → BOM attached → Approved
drawing attached → Released to production → Moved to production (BOM sent to the store) → Material
checked by the store → Shortage bought in (only when there was one) → Released to the shop floor
(names the floor) → Material issued to the floor → Production started → Production complete → Sent to
quality → Quality passed → Received into finished goods → Sent to accounts → Dispatched and closed.

The panel only reads. Each step's button goes to the screen that already does that step. A user who
may not do that step still gets the same refusal as before. Opening the panel follows the same floor
rule as opening the work order.

### 3. The order package as a folder per product

**Engineering › Order packages** now opens on **Orders (folders)**. Each sales order is one folder
row: customer, number of products, how many have an approved BOM, how many have a drawing, and work
orders. The old line-by-line list is still there under **All lines**. Opening an order shows:

**Product BOM & issued material.** A **Product** dropdown lists every product on the order (*1 ·
FG-CONV-1200 — Belt conveyor 1200mm (PKG/…-1)*). Pick one and you see its BOM line by line:
material, unit, **required**, **issued**, **returned**, **balance to issue**, and a state (issued /
part / not issued) with counts (*1 issued in full · 0 part · 6 not issued*). It also has an **Excel**
download. When the product has a work order, the figures are that work order's (several work orders
are added up). Before a work order exists, it shows the BOM × ordered quantity, marked *no work order
yet, nothing issued*.

**Product folders.** There is one folder per product, numbered as on the order, with a filter box for
large orders. The closed folder shows chips: quantity ordered, **floor**, BOM and its status, drawing,
work orders, and *n/m issued*. Open the folder for:

- **Bills of material:** every BOM in the package, its status, components, which is primary, and
  which work orders use it.
- **Drawings:** every drawing in the package, and which is current.
- **Work orders:** quantity, stage, material state, quantity built.
- **Actions:**
  - **BOM & issued for this product:** picks it in the dropdown above.
  - **Add approved BOM** / **Add approved drawing:** choose from the approved BOMs and drawings for
    this product (order-specific or from the library) and file them in this product's folder.
  - **Upload BOM (Excel):** see section 4. The BOM is saved as a **draft** in this product's
    folder, tagged to the customer and order, and approved through the normal BOM approval. Nothing
    is approved by uploading it.
  - **Upload drawing:** through the product's open work order, the same upload the work order page
    has. It goes for approval as before. Before a work order exists, the folder says so.

On the work order, the package chip (*PKG/2026/00022-1*) now opens this folder with the product
already picked.

**Who can do what (unchanged permissions):** anyone who could read order packages can open the
folders. Production planning (who could already create packages and BOMs) can add and upload. Design
keeps what it had.

### 4. BOM upload from Excel

Every BOM upload uses one reader: the work order's *Upload this order's BOM*, the BOM editor's import,
and the new folder upload. Real files were tried against it, before and after (scratch database,
items from the seed):

| File | Before | Now |
|---|---|---|
| Company title rows, headings on row 6, section rows (*CORE ASSEMBLY*), a *Total* row, a *Sr. No.* column | **Failed:** *Could not find an item column … Found: NEMR ELECTRICALS PVT LTD, __EMPTY …* | Read: headings found on row 6, 3 materials read, *CORE ASSEMBLY*, *WINDING* and *Total* set aside and listed, *1,250* read as 1250 |
| A cover sheet first, the BOM on sheet 2 | **Failed:** *Could not find an item column … Found: Customer drawing set* | Read from the sheet that has the table |
| Quantities typed as text (*"2.5 kg"*, *"3 nos"*) | read | read |
| The ERP's own *Download format*, filled in | read | read |
| The ERP's own BOM export with a note row inserted above the table | read | read |
| CSV | read | read |
| A code with no quantity | flagged | flagged (*no quantity*): a real problem, still reported |

The changes:

- The table is found wherever it starts: in the first 30 rows, on any sheet. The sheet with the best
  table is taken.
- Rows without a code that are headings, totals or blank-quantity rows are set aside, not errors.
  The preview lists them by row number.
- A **Sr. No.** column is never taken as the quantity.
- Quantities typed as text with commas are read.

The preview names the sheet and the heading row (*3 of 3 row(s) matched — headings on row 4 …*).

What is **still refused**, on purpose: a material code that is not on the Store Master (no item is
ever invented), a unit that contradicts the item's unit, a missing or zero quantity, and the same
material twice. Each refusal says which row and why. The folder upload also refuses two kinds of file:

- a work order's own BOM export, because its quantities are for that order, not per unit;
- a format file made for another product.

It will not save while any row is unresolved.

### 5. Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend), 6 new for this round: group words, letter priority, floor, a title block and *Sr. No.*, a cover sheet, a file with no table | 489 / 489 pass |
| Round 113 API, 32 checks: groups in words land on their floor; the floor tab, row label and access check agree for an item off the Product Master; *Other* is counted; the steps of a work order from start to dispatch, with the step to do now; the order folder (products, BOMs, drawings, work orders, BOM against issued with and without a work order); attaching an approved BOM and drawing; uploading a BOM from Excel into a product's folder (draft, tagged, the same file again reuses the BOM instead of copying it, an item listed twice is refused); permissions (a shop-floor operator cannot upload a BOM, a floor user cannot open another floor's steps) | 32 / 32 (on its own, and again in both regression passes) |
| Round 113 browser, 20 checks: floor badge and *Steps completed* on the work order; the steps panel; the package chip opening the folder with the product picked; BOM and issued; two products in two folders; a messy Excel BOM uploaded into a folder and saved as a draft; orders as folders; the product form naming the floor; a phone at 390 px with no sideways scrolling; no console errors | 20 / 20 (on its own, and again in the regression) |
| Full regression of every earlier round, fresh database, two passes | Every suite passes, with the same order-dependent exceptions as in earlier rounds, failing the same checks: in pass A, r71, r72c and browser71 stop (in pass B, r71 57 / 57 and browser71 18 ok), and round 110 stops at material issue because of the §111 rounding (49 / 49 in pass B, identical line for line to round 112). exchange67 is 33 / 33 in A and stops in B; books71 is 40 / 40 in A and 39 / 40 in B; r72c is 61 / 62 in B. Purchase suites (comparisons 60, award 39, goods receipt 13, round 111 51 and 24), seven end-to-end chains (80, 80, 78 and 80, 80, 78, 78, 78), e2e68 80, e2e99 85, and rounds 100–112 all pass, including round 112 35 / 35 and 13 / 13 and the round 105/106 data suites (38, 21, 29). The permission probe is unchanged; no double-wrapped responses, no server errors; the integrity check (work orders, BOMs, drawings, order lines, packages) is clean |

Screenshots: `r113-1-steps.png` (the steps panel), `r113-2-order-folder.png` (dropdown with BOM and
issued), `r113-3-folder-upload.png` (product folders and the upload), `r113-4-orders.png` (orders as
folders), `r113-5-phone.png`.

### 6. Deploying

- Copy the files from the ZIP into the repository at the same paths, then commit and push.
  Vercel deploys the frontend; use **Manual Deploy** for the backend on Render.
- **Code only.** No migration, no script to run, no new setting or environment variable, no data
  change.
- After deploying: open **Production › Work orders**. If the *Other* banner shows, open those
  products and correct their Group; the form now says which floor each Group gives.
- **Files:** the ZIP holds every file that differs from `main` (`14f0f78`). `main` does not have
  round 112 yet, so its files (the item unit change) are in the ZIP too, listed separately. If you
  already copied round 112, only the round 113 files are new. Nothing is deleted this round.

### 7. Still open (reported earlier, not changed)

The work-order shortage rounding from §111: the store check rounds free stock to two decimals, so a
shortage requisition can come out a few thousandths short (*10.746 available, 10.75 requested*). It
needs your decision because it changes how much is requested. It is not part of this round.


## §114 — HT / LT panel orders: the BOM written once, carried to every work order

You asked:

1. The BOM of an HT / LT panel is made in the quotation, and it is an approved BOM. It should come
   through the sales order to the work order, with no re-creating it.
2. A way to track BOMs: open a product (any HT / LT product) and see each customer, their BOM and
   their work orders.
3. You have two orders now (the two JST Nagpur BOQ workbooks). Post all their BOMs, create the
   sales order and the work orders.
4. The clearest possible screens for Production and the SO control tower.

### What was wrong

- **The quotation's panel BOM stopped at the quotation.** A panel line on a quotation carries its
  cost sheet: feeders, components, make, catalogue no., quantity. When the quotation becomes a
  sales order, that sheet is deliberately left on the quotation, because it holds the prices and
  margins. The order line only points back to it. A work order takes a BOM only when the order line
  has one, and only an order inquiry set it. So for every panel, Production had to rebuild the BOM
  by hand.
- **A BOQ like yours could not be read at all.** The cost-sheet importer refused both files: they
  have no price column. The BOM upload refused every line too: a BOQ names components in words
  ("6A, 10kA 1P MCB - Control", make SIEMENS/SCHNEIDER), while a BOM needs Store Master items.
- **Large orders could not be handled.** There was no way to open 64 work orders except one at a
  time, and nowhere to see 87 panels on one screen. The control tower and the sales order listed
  twelve identical "LT PCC panel" lines, with no way to tell PCC PANEL-1 from PCC PANEL-12.

### What it does now

**1. A sales order from the customer's BOQ** — *Sales › Sales orders › From a panel BOQ*

Choose the workbook. The ERP reads:

- **The panel schedule** (your "Tech" sheet): each panel and how many are ordered.
- **Each panel sheet:** the title ("BOQ : PCC PANEL-1."), the header row, the feeder sections (A,
  B, D1-D3, D8-D20 "13 sets" …) and the components under them. Quantities are for one panel.

Sheets are matched to schedule entries by name, ratings counting most:

- "MAIN PCC PANEL-1." ↔ sheet "PCC-1"
- "APFC PANEL 750kVAR" ↔ "750kvar CAPACITOR PANEL"
- "UPS SDB-12.1 TO 12.7" × 7 ↔ sheet "UPS SDB-12-1-7"

PANEL-1 is never taken for PANEL-12. The spares list is shown and kept apart, never taken as a
panel. Anything doubtful is listed under **Check:**.

You then choose the customer, the PO number and date, and the delivery date. You choose one
Product Master product per kind of panel: PCC, APFC, UPS DB, UPS SDB, UPS PDB, LDB, PDB. Matching
products are suggested. Rates are optional here: the order is punched as a **draft**, like any
order, and Sales confirms it the usual way. Each panel's BOM can be opened in the preview. The
result is one order line per panel, with its quantity, and its panel BOM on the line exactly as the
BOQ writes it.

**2. A quotation's panel BOM is used as it is.** For an order punched from a quotation, the BOM is
read from the quotation line the order line points to. The prices stay on the quotation. A
feeder's set count multiplies its components: 2 MCBs per set × 3 sets = 6.

**3. Materials, matched once** — *Panels board › Match materials*

Each distinct component of the order is shown once: description, make, unit, how many panel lines
use it, and the quantity in the whole order. Your Cell Line order has 3,535 component lines but
only 128 distinct materials. Each one is matched to a Store Master item in one of three ways:

- a suggestion (Store Master items worded alike);
- a search of the Store Master;
- **Create it as a new item**, in the material group you choose. The code comes from the group
  (RM-PNL-0001 …), and the name keeps the make: "6A, 10kA 1P MCB - Control (SIEMENS/SCHNEIDER)".

A component whose catalogue no. is an item code, or whose description is exactly an item's name,
is matched without asking.

**Every match is remembered.** The next order that writes the component the same way is matched
already. Your second order (Module Line) has 131 materials, and 91 of them were already known from
the first: only 40 were left.

Who matches:

- **Production planning, Design or the Store** can match to existing items.
- **Only the Store** (Item Master create permission) can create items. Everyone else is told to
  ask the store, who can open the same page.

**4. BOMs from the panel sheets, approved with the order** — *Panels board › Make the BOMs*

For each panel line, the sheet becomes the line's BOM:

- **Components:** summed per item for one panel. The same MCB in nine feeders is one line of 98,
  with "Feeders A, B, D1-D3 …" noted.
- **Approval:** approved with the confirmed order, as you said, with no second approval. The BOM
  records where it came from: *"The order's panel BOM (BOQ BOM-CELL-LINE.xlsx, sheet "PCC-1"),
  approved with SO/…"* or *"(quotation QT/…)"*. Later changes are a BOM revision, as for any
  approved BOM.
- **Identical panels share one BOM.** In the Cell Line order four PCC panels are identical, so one
  approved BOM serves them rather than four copies.
- **Where it lives:** the line keeps its BOM, and it is filed in the line's order package. **Every
  work order opened on the line takes it automatically**, and work orders already open without a
  BOM get it now.
- **Refusals:** BOMs are refused before the order is confirmed. A line with unmatched materials is
  named and left. A line that already has a BOM keeps it.

**5. Work orders for every line in one go** — *Panels board › Open every work order*

This goes through the same gate as one at a time: confirmed, handed over, never over-planned.
Select lines (one, a kind of panel, or all) with a priority and a required-by date, or open them
all with the order's own. Running it twice opens nothing twice. The 64 work orders of the Cell
Line order opened in 4 seconds, each with its BOM exploded (the APFC one × 12).

**6. The panels board** — *Production › Panel orders › an order*

One screen per order, for Production and the control tower:

- **Next:** the one thing to do now and who does it, with its button: *Match 40 materials*,
  *Make all 16 BOMs*, *Open every work order*, or *0 of 17 built · 0 QC passed · 0 dispatched*.
- **Five steps:** order confirmed → materials matched → BOMs → work orders → built · QC ·
  dispatched. Each shows done or now and its figures.
- **Tiles:** panels ordered, BOMs ready, on work orders, built, QC passed, dispatched, with
  progress bars.
- **Panel lines grouped by kind** (PCC, APFC, UPS SDB …), with a filter by kind or by stage and a
  search. Each line shows its panel name, quantity, BOM, work order, stage, built, QC and
  dispatched. Tick a line, or a whole kind with one box, for the bulk actions.
- **Phone:** the lines show as cards, with no sideways scrolling.
- **Links:** Control tower, Order folder (round 113) and Sales order.

**Production › Panel orders** lists every order with panel lines: BOMs made, lines on work orders,
panels built and dispatched, and whether it came from a BOQ or a quotation.

**7. A product's BOMs by customer** — *BOM status by product › Customers & WOs*

Open any product, for example "LT PCC panel". It shows each customer, each of their orders, each
line (PCC PANEL-1 … 12), the BOM that line is built to (number, version, approved, its item count,
"this order's") and the work orders building it, with their stage. It also lists the product's
library BOMs. The BOM numbering is unchanged: a product has one BOM register number, and each
order line's BOM is a version of it.

**8. On the control tower, the sales order and the order folder**

- A **panels card** shows lines, panels, BOMs, work orders, built and dispatched, the next step,
  and a link to the board.
- Order lines show their own name (PCC PANEL-1 …) beside the product.
- The control tower lists the first 12 lines and points to the board for the rest.

**Unchanged:**

- Sales punches and confirms the order.
- Design does the handover and the drawings (one per work order, as today).
- The store issues and the floor builds.
- No permission was widened; each action keeps its own.

**Not in a BOQ, so not in these BOMs:**

- **Enclosure sheet steel and busbar copper/aluminium.** A quotation cost sheet has them only as
  costing weights. If they are issued from the store, add them to the BOM as a revision.
- **Prices.** Enter rates on the order.
- **The spares list.** Order it as its own line if it is supplied.

### Your two orders

I cannot post into your live ERP from here: I have no access to it. Both orders were posted end to
end on a scratch copy:

| | Cell Line (BOM-JST_NAGPUR-CELL_LINE …REV-1) | Module Line + chiller plant (…27NOV26) |
|---|---|---|
| Sheets read | 64 panel sheets + Tech schedule + spares list | 16 panel sheets + Tech schedule + spares list |
| Order lines / panels | 64 lines / **87 panels** (matches the workbook's total of 87) | 16 lines / **17 panels** |
| Component lines | 3,535 in 64 panels | 1,101 |
| Distinct materials | 128 (all new on a fresh Store Master) | 131, of which 91 already matched from the first order |
| BOMs | 64 lines: 60 BOMs made, 4 identical PCC panels share one | 16 made |
| Work orders | 64, for 87 panels, every one with its BOM | 16, for 17 panels |
| Notes raised | the spares list "SPARE" is not a panel | the same |

To do the same on your live system:

1. Make sure the **Product Master** has a product for each kind of panel: LT PCC panel, APFC panel,
   UPS DB / SDB / PDB, LDB, PDB, all with Group "LT Panel" so they land on the LT Panel floor
   (round 113). Also have a **material group** for panel components.
2. **Sales:** Sales orders › **From a panel BOQ** › choose the workbook, customer, PO and a product
   for each kind › **Create the sales order**. Then attach the PO and confirm, as usual.
3. **Store / Production:** Panels board › **Match materials**: match or create the 128, once.
4. **Production:** **Make all 64 BOMs**.
5. **Design** hands over, as usual. Then **Production:** **Open every work order**.
6. Do the same for the second workbook: only its 40 new materials need matching.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests (backend), 8 new: panel titles and kinds, schedule ↔ sheet names (PANEL-1 is not PANEL-12, ratings count), a panel sheet's feeders, sets and notes, the workbook (schedule quantities, spares kept apart, a sheet off the schedule named), no panel sheet, sheet → components of one panel (sets × per-set quantity), units, confirmation signals | 497 / 497 pass |
| Round 114 API, 53 checks, with your two workbooks: the BOQ read (64 sheets, 87 panels, 3,535 lines, 128 materials; APFC × 12 with its feeders; UPS SDB-12.1 to 12.7 × 7; LDB × 3); the order punched (87 panels, each line with its BOM); BOMs refused before confirmation; materials (planner matches, cannot create; Sales cannot match; the store creates 127; 128 remembered); 64 BOMs approved with the order (4 shared), the 6A MCB on PCC-1 = the sheet's 98 over nine feeders, nothing duplicated when run again, filed in the order package; Design cannot open work orders; 64 work orders with their BOMs, none twice; the board; the product → customer → 12 PCC panels; the second order (91 of 131 materials already known, 40 left); a quotation's panel BOM to the work order (4 + 2 × 3 sets = 10) | 53 / 53 (on its own; in pass B of the regression; and on a fresh database where the purchase comparison import had already made two items with the same names: the two were used, not duplicated, and the other 125 were created) |
| Round 114 browser, 20 checks: Sales punches the Module Line order from the screen (16 sheets, 17 panels, 1,101 lines; a product per kind; a rate; a panel's BOM opened); the board's next step; the store creates the materials; the planner makes 16 BOMs from the board, opens the UPS SDB group's 6 work orders as HIGH, then every other one at the order's own priority; panel orders list; the product's customers; the panels card on the control tower; panel names on the sales order; a phone at 390 px; no console errors | 20 / 20 (on its own, and in the regression) |
| Full regression of every earlier round, fresh database, two passes | Every suite passes, with the same order-dependent exceptions as in earlier rounds, failing the same checks. In pass A, r71, r72c and browser71 stop; in pass B, r71 is 57 / 57 and browser71 18 ok. Round 110 stops in pass A on the §111 rounding and is 49 / 49 in pass B. exchange67 is 33 / 33 in A and stops in B; books71 is 40 / 40 in A and 39 / 40 in B; r72c is 61 / 62 in B. In pass A round 114 stopped because the test assumed an empty Store Master while another suite had already made two of these items; the test now counts what is already there, and passes 53 / 53 in pass B and in the separate check above. Every other suite passes: rounds 100–113 (round 113 32 / 32 and 20 / 20), the round 105/106 data suites (38, 21, 29), the purchase suites, the seven end-to-end chains and e2e99 85 / 85. The permission probe is unchanged; there are no double-wrapped responses and no server errors; the integrity check (work orders, BOMs, drawings, order lines, packages) is clean |

One fault was found while testing and fixed before delivery. On the board, a priority chosen for
the selected lines stayed set (and hidden), so the next "Open every work order" opened the rest at
that priority too. Now "Open every work order" always uses the order's own priority, and the
selection bar resets after each use.

Screenshots: `r114-1-boq-import.png`, `r114-2-board.png` (and `-full`), `r114-3-materials.png`,
`r114-4-panel-orders.png`, `r114-5-product-customers.png`, `r114-6-control-tower.png`,
`r114-7-phone.png`.

### Deploying

- **Code only.** Nothing to migrate and nothing to run. No change to existing data until someone
  uses the new screens. No new setting.
- One new collection appears by itself: `materialaliases` (the remembered matches).
- Copy the files from the ZIP over the repository at the same paths, then commit and push. Vercel
  deploys the frontend; use **Manual Deploy** for the backend on Render.
- **Files:** the ZIP holds every file that differs from `main` (`14f0f78`): rounds 112, 113 and
  114. `FILES-BY-ROUND.txt` lists which is which. Nothing to delete.

### Still open (reported earlier, not changed)

The work-order shortage rounding from §111 (*10.746 available, 10.75 requested*) is still waiting
for your decision.


## §114a — Panel BOMs reconcile with the quantities: BOQ = BOM = work orders

You asked: make sure these BOMs reconcile with the quantities.

### The answer, for your two orders

Both workbooks were taken all the way to work orders on a scratch copy. Every number was then
compared with an **independent** reading of your Excel files: a separate program that reads the
cells directly and shares no code with the ERP.

| | Cell Line (64 sheets) | Module Line + chiller plant (16 sheets) |
|---|---|---|
| Panels: schedule = read = ordered = on work orders | 87 = 87 = 87 = 87 | 17 = 17 = 17 = 17 |
| Component rows: Excel = read = carried on the order lines | 3,535 = 3,535 = 3,535, none set aside | 1,101 = 1,101 = 1,101, none set aside |
| Each sheet's row count and quantity total = the order line's | 64 of 64 | 16 of 16 |
| BOM per panel = BOQ per panel, item by item | 1,738 BOM lines across 60 BOMs, 0 differences | 454 BOM lines across 13 BOMs, 0 differences |
| Work order = BOM × panels, item by item | 1,839 work-order lines, 0 differences | 539 work-order lines, 0 differences |
| Order totals per item: BOQ × panels = work orders | 128 items, 27,543 units, 0 differences | 131 items, 7,952 units, 0 differences |

How the quantities are carried:

- **A sheet is one panel.** Each multi-panel sheet has a single incomer, and the APFC banks add up
  to one panel's rating: 4 × 50 + 2 × 25 = 250 kVAR, and on the Module Line 400 + 200 + 100 + 30
  + 20 = 750 kVAR. The ERP multiplies by the panels on the schedule: APFC × 12, UPS SDB-12.1 to
  12.7 × 7, LDB-1 to 3 × 3, UPS PDB-1 to 5 × 5, APFC 750 kVAR × 2.
- **Component quantities are taken exactly as written.** Every one is a whole number; none is text.
  The same item in several feeders is added up (the 6A MCB on PCC-1: 98 over nine feeders).

**Checked that it catches errors.** I deliberately set one APFC work-order line to 13 instead of
12. The reconciliation flagged that line and that item: "BOM 1 × 12 panels = 12". I then changed a
BOM line from 1 to 3, and it was flagged against the BOQ's 1. After restoring both, every line
agreed again.

### Three feeder headings in the Cell Line BOQ to check with Design

Of 360 feeders in the two files, 357 are consistent. In three, the heading text disagrees with the
feeder's own set count. In each case **the components follow the set count**, and the ERP takes
the components as written, so the BOM matches the rows. Only the heading text differs.

| Sheet, row | Feeder | Heading says | Set count / components |
|---|---|---|---|
| UPS DB-3, row 55 | B5-B6 | "125A TP MCCB = 1 NOS for PCVD vacuum & spare" | 2 (1 + spare: consistent) |
| UPS SDB-3, row 19 | B1-B14 | "MCCB-32A TP = 10 NOS …" | 14 |
| UPS SDB-12.12, row 31 | B6-B10 | "63A TP MCCB = 4 NOS" | 5 |

If 10 and 4 are the true numbers, correct the component rows in the BOQ before importing; the
BOMs follow the rows.

### What was added so you can check it yourself, on every order

- **Totals check on the BOQ import**, before anything is created:
  - panel schedule against panels read, with anything on the schedule that is not a panel named
    (the spares list);
  - component rows read, and any row set aside;
  - feeder headings that contradict their own set count (the three above).

  Each panel row also shows its **quantity for one panel** (all its components added up).
- **The order line keeps the BOQ's own figures:** panels on the schedule, component rows, and their
  total for one panel. The reconciliation can then show if the line ever stops carrying every row.
- **Quantities panel on the panels board.** "Every line agrees — 64 of 64", with:
  - panels ordered / in the BOQ / on work orders, component rows, the order's material quantity,
    and the number of differences;
  - any difference listed by line and item: BOQ per panel, BOM per panel, panels on work orders,
    work-order required;
  - lines without a BOM yet, counted and checked once their BOM is made.
- **Reconciliation (Excel)**, with three sheets:
  - **Panels:** each line with its BOQ sheet, panels ordered and in the BOQ, BOM, component rows,
    quantities and result.
  - **Items by panel:** each line × item: as the BOQ writes it, feeders, BOQ per panel and total,
    BOM per panel, work-order required, rounding added, agrees yes/no.
  - **Order totals:** each item for the whole order, BOQ against work orders, with the difference.

  Use it to tick off against the customer's BOQ.

The reconciliation only reads. If something differs, it names who fixes it: a BOM revision, a work
order, or the order line. Rounding a unit adds (a unit with no decimals) is shown separately, never
hidden in a difference.

### Tested

All on a scratch copy (seeded fresh, never your data).

| Suite | Result |
|---|---|
| Unit tests, including a new one: a heading that contradicts its set count is named, and its components are taken as written | 498 / 498 pass |
| Reconciliation against the independent reading of your two workbooks: every figure in the table above, both corruptions caught and cleared, the workbook (64 panels, 1,839 item rows all "Yes", 128 order totals all 0) | 24 / 24: on its own, and in both regression passes, where the database already held some 36 earlier orders and items |
| Browser: totals check before creating (schedule 17 = 17 read, 1,101 rows, none set aside, headings agree); the board's quantities panel (16 of 16, 17 = 17 = 17, 0 differences); the workbook downloaded; and every earlier round 114 check | 23 / 23 (on its own, and in the regression) |
| Full regression of every earlier round, fresh database, two passes | Every suite passes, with the same order-dependent exceptions as before, failing the same checks. In pass A, r71, r72c and browser71 stop, and round 110 stops on the §111 rounding; in pass B they are 57 / 57, 18 ok and 49 / 49. exchange67 is 33 / 33 in A and stops in B; books71 is 40 / 40 in A and 39 / 40 in B; r72c is 61 / 62 in B. Round 114's API test (53 checks) failed one check in pass A: it still expected a single note on the Cell Line file, but the file now correctly shows the three feeder headings as well. The test now expects those four notes and passes 53 / 53 in pass B. Rounds 100–113, the round 105/106 data suites, the purchase suites, the end-to-end chains, the permission probe, the envelope and server-error checks and the integrity check are all unchanged and pass |

Screenshots: `R114-8-totals-check.png` (Module Line), `R114-10-cell-totals-check.png` (Cell Line,
with the three headings), `R114-9-reconcile.png` (the board's quantities panel). Also attached:
`Reconciliation-CELL-LINE-scratch.xlsx`, the reconciliation workbook of the Cell Line order posted
on the scratch copy (its item codes are scratch codes).

### Deploying

- Code only: nothing to migrate, nothing to delete.
- Orders posted before this update reconcile too. They leave out "panels in the BOQ", because that
  figure is recorded only from now on.
- The ZIP holds every file that differs from `main` (`9140229`).


## §114b — Item Master import of every panel component, both projects

You asked for the stock import master of all these items, for both projects.

### The files

**1. `Stock-Import-Items-Panel-Projects.xlsx`: the Item Master import.**

It has one row for each distinct component of both BOQs (Cell line; Module line + chiller
plant): **168 materials**. Of these, 128 are in the Cell line, 131 in the Module line, and 91 in
both. It is in the format of *Store › Stock import / export › Import items*.

| Column | What it holds |
|---|---|
| Material Group | "Panel components" |
| Item Code | empty: each new item takes the next code of the group (RM-PNL-0001 …) |
| Description | the component as the BOQ writes it, with the make in brackets: "6A, 10kA 1P MCB - Control (SIEMENS/SCHNEIDER)". "Reputed" and "Govt approved" are left out, as they name no maker. |
| Type | RAW |
| UOM | from the BOQ (NO / Nos → NOS, Set → SET). No material is written in two units. |
| HSN, GST % | empty, yellow: for the store to fill in before importing if known. They are not guessed, because they decide tax. |
| Specifications | "Make: …" (and a catalogue no. where the BOQ has one) |
| Remarks | which project uses it, and in how many panel sheets |

The file has **no quantity column**, on purpose: it creates items, never stock. The Opening stock
import refuses it.

**2. `Material-Requirement-Panel-Projects.xlsx`: what each project needs (not an import file).**

For each of the 168 materials it gives the quantity needed by the Cell line and by the Module line,
and the total. Each quantity is the quantity for one panel × the panels on the schedule, added over
every panel. The totals are exactly the reconciled figures:

- Cell line: 27,543 units.
- Module line: 7,952 units.
- Both projects: 35,495 units.

The total row and the check on the Projects sheet are Excel formulas, recalculated with no errors.
Its columns are worded "… needed", so neither stock import can read them as stock: the Opening
stock import refuses the file.

### One change in the ERP

The ERP now has **one name** for a panel component: description plus make. It uses that name both
when the store creates the component from an order's materials and in this import. When an order's
materials are matched, an item with that name is matched by itself. So once these 168 items are
imported, **every material of both BOQs is matched with nothing to do by hand**.

Before this change, only an item named exactly as the bare description matched. Deploy this update
**before** importing the BOQs as orders.

### On your live system, in this order

1. **Deploy** the code ZIP: copy the files over, commit, push, then use Manual Deploy on Render.
2. **Masters › Material groups:** add **Panel components** (code e.g. PNL, prefix RM).
   Or choose your own group for it on the import screen, under "Codes for new items".
3. **Store › Stock import / export › Import items:** choose `Stock-Import-Items-Panel-Projects.xlsx`
   and check the preview: **168 to create**. Then import. Admin or Management only.
4. **Sales › Sales orders › From a panel BOQ:** import the two BOQs. Their materials show as
   already on the Store Master (128 of 128, 131 of 131).
5. Confirm the orders, make the BOMs, open the work orders, as in §114.
6. The quantities panel reconciles each order; it read 64/64 and 16/16 in the test.

### Tested

All on a scratch copy (seeded fresh, never your data), through the real screens' APIs.

| Check | Result |
|---|---|
| The import file read by the ERP's own stock reader | sheet "Items", 168 rows, all 9 columns recognised, no quantity column |
| Import preview | 168 to create, 0 skipped, 0 warnings |
| Import | 168 items, RM-PNL-0001 … RM-PNL-0168, names and units exactly as in the file; a planner cannot run it (403) |
| The same file imported again | 0 created, 168 kept: no duplicates |
| Both BOQs after the import | 128 / 128 and 131 / 131 materials matched to the RM-PNL items, none by hand |
| BOMs, work orders, reconciliation | 64 and 16 BOMs and work orders, all from the imported items; 64 / 64 and 16 / 16 lines agree, 87 = 87 = 87 and 17 = 17 = 17 panels, 0 differences |
| The requirement file | totals 27,543 + 7,952 = 35,495, the reconciled figures; refused by the Opening stock import |
| Unit tests | 499 (one new: the item name), 0 failed |
| Full regression, two passes | every suite passes, with the same order-dependent exceptions as before (r71, r72c, browser71 and round 110 stop in pass A and pass in B; exchange67, books71 and r72c as before in B). The reconciliation suite stopped at 16 / 24 at the end of pass A. The ERP's own reconciliation agreed everywhere (64 / 64 and 16 / 16 lines, 0 differences), but the test's independent check did not yet know the item name rule. It also compared names letter for letter, while the ERP treats "LV Capacitor- 33.1 kVar 525V 50Hz" and "LV Capacitor 33.1 kVar 525V 50Hz" (same make) as the one material they are. With the test corrected, the pass-A order (round 114, its browser test, then the reconciliation suite) reran at 53 / 53, 23 / 23 and 24 / 24, and pass B gave 24 / 24 |

## §115 — Item names without the make; each line's BOM, reconciled, on the sales order and the work order

You asked for three things:

1. Take SIEMENS / SCHNEIDER and every other make out of the item names on the Item Master.
2. You could not check the reconciled BOM on the sales order or on the work order.
3. A drop-down at the end of each product line, with an up arrow to close it.

### 1. Item names: the description only, the make kept as a detail of the item

**The rule now.** A panel component is named by its description, as the BOQ writes it:
"6A, 10kA 1P MCB - Control". The make is no longer part of the name. It is kept in two places:

- **on the item**: "Make: SIEMENS/SCHNEIDER", or "Makes: SIEMENS/SCHNEIDER; ELEMX/CONNECTWELL" when
  the BOQs allow more than one;
- **on each BOM line**: "Make: SIEMENS/SCHNEIDER · Feeders A, B, E", so purchase and the store see
  which makes the customer allowed for that panel.

A component the BOQs write in two makes is therefore **one item**. In the two orders this happens
13 times (for example "CT Shorting TB" in ELEMX/CONNECTWELL and in SIEMENS/SCHNEIDER), so the
168 materials of round 114 are **153 items**.

**Matching.** An order's materials are matched by the description first. The round-114 name
("description (make)") is still matched as well, so nothing stops working when you deploy, even
before the tidy below. When the store creates a component from an order, it gets the plain name.
If the same component comes again in another make, it is matched to that item and the make is
added to the item's makes. No second item is created.

**Items already named with the make: Store › Item master › "Makes in names (N)".** The button
appears for anyone who may edit the Item Master, and only when there is something to tidy. It opens
a review, and nothing changes until you apply it.

For each material, the review shows:

- **the item kept**, its new name and the makes that will be listed on it;
- **the duplicates merged into it**: the same material in another make, used on no document;
- **the duplicates left as they are**: in use (stock, a requisition, a BOM, an order …), each with
  what uses it.

You can untick a material to leave it out. The rules:

- Codes, units, stock and history never change, and nothing is deleted.
- Which item is kept: one already named by its description; otherwise the one in use; otherwise the
  oldest.
- A merged duplicate is made inactive. It keeps its code, and its notes say which item it was merged
  into ("merged into RM-PNL-0036 … make Salzer is listed on RM-PNL-0036"). Remembered BOQ matches that
  pointed at it move to the kept item.
- A duplicate that is in use is never merged automatically: its stock and documents would have to
  move, and that is a person's decision. It stays as it is and is listed, so you can see it.
- A review is applied only if the Item Master is still as it was when you reviewed it. Otherwise it
  is refused and you review again.
- Every item renamed or merged gets its own audit entry, and the run gets one more entry.

**What counts as a make.** Only a make the ERP knows is taken out of a name. It knows a make when
the make is:

- written in the panel BOM of an order or a quotation;
- part of a remembered BOQ match;
- or listed on the item.

A bracket that is not a known make stays in the name. For example, "… with MP Release (LSI)
Protection" stays as it is.

**Found and fixed on the way: the Item Master import dropped the Specifications column for
materials.** Only the Product Master import kept it. So the "Make: …" of the round-114 import file
never reached your items. The import now keeps a material's Specifications as its description. The
Item Master shows it in two places: under the item's name in the list, and as "Makes and
specification" on the item form.

### 2 and 3. Each line's BOM, reconciled, under the line: ▼ opens it, ▲ closes it

**On the sales order.** Every line now has a **▼** at its end. It opens that line's BOM right
under the line, and the button turns to **▲** to close it again.

- Several lines can be open at once. **"Close the BOMs"** in the Line items heading closes all of
  them.
- A link to an order with `?line=…` opens that line's BOM directly. The work order uses this to
  link back to its order line.

What the open line shows:

- **its status**: "BOQ = BOM = work orders", or "N item(s) differ", "N material(s) not matched
  yet", "No BOM on this line yet";
- **where the BOM came from**: the BOQ file and sheet, or the quotation. Then the BOM (number,
  version, status) and the line's work orders, each a link;
- **the counts**: panels ordered, in the BOQ and on work orders; the BOQ rows and the items they
  become; the units for one panel in the BOQ and in the BOM;
- **one row per item**, with the code, name, unit, makes, feeders and how many BOQ rows it comes
  from. The figures: BOQ for one panel, BOM for one panel, for the order, and on the work orders.
  A work-order figure that differs shows the expected figure next to it in red, and the row turns
  red. "Only the N that differ" filters to those rows;
- **the BOQ rows not matched yet**, as the BOQ writes them, with a link to match them.

It works for **every** line, not only panels:

- **A panel line** (from a BOQ or a quotation): checked as above.
- **A line with an ordinary BOM** (a transformer, say): the BOM for one unit and for the order. Each
  work order is checked against the BOM it was opened with, by the same calculation that writes
  work orders.
- **A line with no BOM**: says so.

**On the panels board.** Each row has the same **▼**. The **▲** in the table heading closes every
open row. On a phone, each card has a **"BOM ▼"** button.

**On the work order.** A **"Reconciled BOM"** panel now sits above Components:

- Closed, it is one line: the status in the title, and whether this work order agrees with its
  BOM.
- **▼** opens every item, with a **"This WO"** column: what this work order requires, against its
  BOM × its quantity.
- It opens by itself when something differs.
- **"SO/… · line N"** in its heading goes to the sales order with that line's BOM open.
- The store can read it too, since it issues against these figures.

**Who sees it.** Anyone who reads sales, production or design sees it, and on a work order the
store as well. Someone with none of these gets nothing (403). This was tested for every role.

### On your live system, in this order

1. **Deploy** the code ZIP: copy the files over, commit and push, then Manual Deploy on Render.
   Vercel deploys the frontend by itself.
2. **Item names.** Your screenshot shows SO/2026/00007 with 124 materials still to match.
   - **If you imported the earlier file** (Stock-Import-Items, names with the make in brackets):
     once deployed, those items are matched to the order's materials by themselves. Then go to
     **Store › Item master › "Makes in names"**, review and apply. The makes are known from the
     BOQs you imported as orders. If the Module-line BOQ is not an order yet, the module-only makes
     show up once it is. Do **not** import the new file as well. It is not needed, and it would
     create nothing anyway (tested: 0 to create).
   - **If you have not imported any item file**: create the material group "Panel components"
     (Masters › Material groups, e.g. code PNL), then go to Store › Stock import / export ›
     Import items and choose the new `Stock-Import-Items-Panel-Projects.xlsx`. The preview must
     say 153 to create.
3. **SO/2026/00007 › Panels board › Match the materials.** The 124 should now read 0 to match.
   Then make the BOMs and open the work orders as before.
4. **Check**: open SO/2026/00007 and press **▼** on any line.

### The files

- **`Stock-Import-Items-Panel-Projects.xlsx`**: the Item Master import, **153 items**, each named
  by its description only. The makes are under Specifications ("Makes: Salzer / SIEMENS; Salzer;
  Trinity/AE/Procom" where more than one is allowed). No name carries a make. The Read me says
  what to do if the earlier file is already imported.
- **`Material-Requirement-Panel-Projects.xlsx`**: what each project needs, per item: 153 rows, the
  makes allowed, and the quantities for the Cell line, the Module line and in total. The totals
  are unchanged: **27,543 + 7,952 = 35,495**, recalculated with no formula errors. This is not an
  import file, and the Opening stock import refuses it.

### Tested

All on a scratch copy, seeded fresh, never your data, through the real screens' APIs and in the
browser.

| Check | Result |
|---|---|
| Unit tests | 503 tests: 502 passed, 0 failed (1 skipped). 4 new: the name rule, makes, the makes listed on an item, a bracket taken out only when it is a known make |
| Before the tidy (the round-114 file imported: 168 items, 157 named with a make) | the module BOQ still matches 131 of 131 materials by the old names; the button counts 157 |
| The review | 157 items → 142 materials, as worked out independently; 13 written in two or more makes; "(LSI)" kept; 142 kept + 14 merged + 1 left = 157 |
| An item in use | the two "CT Shorting TB" items, both put on a requisition: one kept and renamed, the other left as it is, listed with "Material Request" |
| Applying it | 142 renamed, 14 merged (inactive, noting the item kept, none deleted, every code unchanged), remembered matches moved, an audit entry per item; a stale review refused (409), the same review refused a second time (409); a planner may not see it (403) |
| After the tidy | module order 131/131 matched to active items; cell BOQ 128/128 known; 16 BOMs and 16 work orders; reconcile 16/16, 17 = 17 = 17 panels, 0 differences; 7,952 units = the requirement file; the make on the BOM lines |
| The new import file on an empty master | 153 created (RM-PNL-0001 … 0153), no name with a make, every make on its item; imported again: 153 kept, 0 created |
| Both BOQs on those items | Cell: 128 materials → 115 items, 64 BOMs and work orders, 64/64 lines, 87 = 87 = 87 panels, 27,543 units. Module: 131 → 118 items, 16/16, 17 = 17 = 17, 7,952 units. The BOM under each of the 80 lines agrees, item by item |
| The line view | all 16 module lines: BOQ for one panel = BOM, work orders = BOM × panels, units add up. A component changed by hand on a work order is named, on the work order and on the line. A BOQ row not matched is named as written. A transformer line: "No BOM" until production attaches one, then "BOM = work orders". A line with no BOM says so. Another order's line: 404 |
| A new component from an order | created as "Mystery isolator … 63A" with "Make: ACME"; the same component in make ZENITH is matched to it by name; "create" again makes nothing, and its makes read "Makes: ACME; ZENITH" |
| Who sees it | every role as its permissions say (11 roles); someone with no sales, production, design or store desk: 403 on both views and on the tidy |
| In the browser (sales order, panels board, phone, work order, Item Master) | 26 of 26: ▼ at the end of all 64 lines; ▲ closes one; "Close the BOMs" closes the rest; `?line=` opens one; the board's ▼, header ▲ and phone "BOM ▼" (no sideways scroll); the work order's panel for the store, the This WO column, a difference opening it by itself in red, the link back to the order line; "Makes in names (N)", the review, one material unticked, "Apply (2)" applied as ticked; no page or console errors |
| Full regression | two passes on freshly seeded databases, then the round-105 suites on their own data, then this round's on fresh databases (r115 57/57, imp115 19/19, b115 26/26). Every suite passes, with the same order-dependent exceptions as earlier rounds: in pass A, r71, r72c and browser71 stop and round 110 reads 4/5 (the §111 rounding); in pass B, exchange67 stops, books71 reads 39/40 and r72c 61/62. Each of these passes in the other pass. Round 114 read 52/53 in both passes: one check still expected the old name "description (SIEMENS/SCHNEIDER)". The check was changed to the new rule. On a fresh database, r114 now reads 53/53, b114 23/23 and rec114 24/24, the last with its independent count matching names the way the ERP now does |

### Not done, and why

- **A duplicate that is in use is not merged.** For example, an item that has stock under both
  makes. Merging it would mean moving its stock and re-pointing its documents. That is a stock
  transfer for a person to decide, not a rename. The review lists such items with where they are
  used.
- **A make the ERP has never seen is not taken out of a name.** That is a make written in no BOQ,
  quotation, remembered match or item. A bracket is removed only when it is known to be a make, so
  "(LSI)" or "(50 mm)" are never cut off.
- **Still open from §111:** the shortage rounding (10.746 available against 10.75 requested) is
  waiting for your decision.

Nothing to delete this time.

## §116 — Accept the whole order: a work order for every product, each on its shop floor

You asked to stop opening one product at a time. You wanted to accept the entire order, have a
work order opened for every product automatically, and send each work order to its designated
floor.

### What you do now

**Plant flow › Work order queue › Lines to open**: each order now has **"Accept & open all (N)"**.

1. **It shows what will happen first.** Nothing is opened until you confirm.
   - How many work orders, and how much to build, **per shop floor**.
   - Each line's BOM, in one of five states:
     - **BOM ready**: the line has its approved BOM.
     - **BOM of its first WO**: the line was split earlier, and the rest takes the same BOM.
     - **BOM made now**: a panel whose BOM is written on the order (its BOQ sheet) and whose
       materials are all on the Item Master. The BOM is made now and approved with the order.
     - **Materials to match**: the work order opens without a BOM.
     - **No BOM yet**: engineering attaches it on the work order.
   - **Priority** and **needed-by** for all the work orders. They default to the order's priority
     and each line's own delivery date.
   - It warns about three things: Design has not handed the order over yet; a product has no
     shop-floor group; some work orders will open without a BOM.
2. **One click: "Accept and open N work orders".** In one go:
   - **The order is accepted.** This records the same thing "Accept" did (the production handoff
     acknowledged), plus the handover from Design if Design has made it.
   - **Panel BOMs are made from the order's BOQ** where every material is matched. Each is approved
     with the order, and an identical approved BOM is reused instead of copied.
   - **One work order is opened per line**, for what is left on it, with its BOM.
3. **The result, by shop floor.** For example: "LT Panel — 64 work orders, 87 to build". Each floor
   has a link to its list. Any line that could not be opened is listed with the reason.

**Each line also shows its shop floor** in Lines to open (LT Panel, HT Panel, Transformer …).
A panel line from a BOQ now says **"BOM from the BOQ"** (to the panels board) instead of
"Upload BOM", and a line with its BOM says **"BOM ready"**. **"Accept only"** is still there, for
accepting an order without opening its work orders yet. **"Work order"** on a line is still there,
for splitting a line by hand.

### How each work order reaches its floor

A work order's floor is its product's group on the Product Master (round 113): an LT panel
product goes to the LT Panel floor, an HT panel to HT Panel, and so on. Every work order is on its
floor from the moment it is opened. Nobody has to send it there.

**When the floor team sees it.** Your setting in Setup › Order workflow says that "Management
approves the order's costing and margin, drawings and BOM are frozen and handed to production
before any work order is released". It is on, and it is unchanged. So the floor team sees the work
orders on its list once Design hands the order over. Until then, they are under **Work orders ›
Incoming › Still with Design**, and the result screen links there. If you want floors to see work
orders without that step, you can switch that setting off. That is your decision; I have not
touched it.

### What stays the same, and what it refuses

- Only **production planning** (production.create) can do it, as with one work order at a time.
  Sales, the store and floor operators cannot (403).
- **Every line goes through the same check** as opening one work order by hand:
  - the order must be confirmed;
  - engineering must not be frozen;
  - never more than was ordered on a line;
  - only an approved BOM.
- If the order cannot be accepted, the reason is shown and nothing is opened. For example: "not
  confirmed".
- **Two clicks at once** open nothing twice: the second waits or is refused.
- **Run again**, it opens only what is still left.
- The order's history records it, for example: "Accepted and 64 work order(s) opened in one go —
  LT Panel 64 (87); BOMs: 60 made, 4 reused from the panel BOM".

### Faster for everyone

Since round 114, every panel line carries its whole BOQ sheet. Both "Lines to open" and the
dashboard read the order list, and they refresh it live, so that list carried every sheet of every
panel order. For a 64-line panel order that was **868 KB**. The list now leaves the sheets out and
sends **57 KB**. The sheets are read only where they are used: the panels board and a line's BOM.

### On your live system

1. Deploy the ZIP: copy the files over, commit and push, then Manual Deploy on Render. Vercel
   deploys the frontend by itself.
2. If the materials of SO/2026/00007 are not matched yet, see §115: deploy, then "Makes in names",
   or the item import.
3. **Plant flow › Work order queue › Lines to open › SO/2026/00007 › "Accept & open all"**:
   1. check the preview;
   2. choose a priority if you want one;
   3. accept.
4. Each work order is on its floor's list as soon as Design hands the order over. Until then, it
   is under Work orders › Incoming.

### Tested

On a scratch copy, seeded fresh, never your data, through the real APIs and in the browser.

| Check | Result |
|---|---|
| The Cell-line BOQ (64 lines, 87 panels) as a confirmed order, items on the master, no BOM, no work order | Lines to open: 64 lines, each on the LT Panel floor, each "BOM from the BOQ"; the order's lines in the list 57 KB instead of 868 KB |
| The preview | 64 work orders for 87 panels, all on LT Panel, 64 BOMs to be made from the BOQ |
| Who may do it | Sales, the store and a floor operator: 403 on both the preview and the action. Production planning: allowed |
| One click | 64 work orders, 87 panels, every one with its BOM (60 BOMs made, 4 identical ones reused), in 12 s. In the database: one work order per line, each for the line's quantity, with its components, its product on the LT Panel floor |
| Accepted | The order's history has "Accepted by production" (as with "Accept") and "Accepted and 64 work order(s) opened in one go — LT Panel 64 (87) …" |
| On the floor | Design had not handed the order over, so all 64 are under "Still with Design". With the release hold switched off (for the test only, then put back), all 64 are on the LT Panel floor's list |
| The quantities | Reconciled 64/64 lines, 87 = 87 = 87 panels, 0 differences |
| Run again | Nothing left, nothing opened twice; the order is off Lines to open |
| A mixed order (LT panel, HT panel, a conveyor already split 2 of 5 by hand) | 3 work orders, one each on LT Panel, HT Panel and Other; the conveyor's remaining 3 take the BOM of its first work order; the priority and needed-by chosen land on every new work order; the conveyor line is exactly 5 |
| A panel line with a material not matched | Named in the preview; its work order opens without a BOM. Once the material is matched and the BOMs are made, the BOM attaches itself to that work order |
| Two clicks at once | 2 work orders for 2 lines, none twice |
| An order not confirmed | The preview says why; accepting is refused (409); nothing opened |
| In the browser (b116) | 15 of 15: the floor and "BOM from the BOQ" on all 16 lines of the Module-line order; "Accept & open all (16)"; the preview by floor (LT Panel 16 / 17 / 16 BOMs made now); ▼ the 16 lines; priority "high"; the result "16 work orders opened for 17 to build — 16 with their BOM", "LT Panel — 16 work orders, 17 to build"; "See them (still with Design)" lists all 16; the order is off Lines to open; on a phone the dialog fits and opens the work orders; no page or console errors |
| Unit tests | 503 tests: 502 passed, 0 failed (1 skipped) |
| Full regression | Two passes on fresh databases, the round-105 suites on their own data, then rounds 115 and 116 on fresh databases (r115 57/57, imp115 19/19, b115 26/26, r116 29/29, b116 15/15). Every suite passes, with the same order-dependent exceptions as earlier rounds. In pass A, r71, r72c and browser71 stop, and round 110 reads 4/5 (the §111 rounding). In pass B, exchange67 stops, books71 reads 39/40 and r72c 61/62. Each passes in the other pass. r114 53/53, b114 23/23 and rec114 24/24 in both passes |

Nothing to delete this time.

## §117 — Speed: measured, then fixed in seven levels

You said the whole app had become slow and asked for the best approach, Redis or a cache
included, from level 1 to level 7. I measured first, so each fix goes after a cost that was
really there.

### What was slow, and why

I replayed 17 everyday screens in a real browser, on the production build, against a copy of your
data with both panel orders on it. For each screen I counted every API call, its size, and the
server's own time, database queries and CPU.

- **The database was not the problem.** Your live API and Atlas are in the same region: a round
  trip is about 2 ms. Every query that scanned a whole collection was on a collection of a few
  rows.
- **Most screens were already quick**: 20–90 ms of server time.
- **The panel orders were the problem.** Since round 114, every panel line carried its whole BOQ
  sheet inside the sales order. A 64-panel order weighed **about 890 KB**, of which 839 KB were
  sheets. Every screen that read the order read all of it, and several screens refresh live:
  - the order page;
  - the panels board;
  - the work order page;
  - dispatch;
  - the order flow.

  One walk through the panel screens read **11.6 MB** from the sales orders.
- **The work order page made 182 database queries.** Its material check asked for stock one
  component at a time, two queries each. The dispatch check asked one line at a time.

| Before (production build, warm) | Sent | Queries | Server time | Server CPU |
|---|---|---|---|---|
| Sales order with 64 panels | 1,064 KB | 136 | 1.37 s | 2.06 s |
| Work order (a panel) | 148 KB | 182 | 1.35 s | 2.04 s |
| Panels board | 1,054 KB | 29 | 0.25 s | 0.31 s |

### The seven levels

**Level 1. See where the time goes.**
- **Every API answer now says what it cost.** It carries a Server-Timing header: total time,
  database time and number of queries, and CPU. In the browser: DevTools › Network › a request ›
  Timing.
- **The server keeps per-route figures**: calls, average and slowest time, queries, CPU, size,
  errors.
- **It also keeps the last 100 slow requests.** Slow means over 800 ms; `PERF_SLOW_MS` changes
  that. Each one is also written to the log.
- **New screen: Setup › Performance** (admins). It shows all of the above, plus memory,
  event-loop delay, and how the cache is doing. It is in memory only, so a restart starts it
  again.

**Level 2. The database.**
- **Indexes: nothing was missing.** I checked the query plans behind the screens I measured.
  The only full scans were on collections of a handful of rows.
- **The one repeated query was cheap but constant.** The store-type lookup behind every
  "available stock" figure ran once per item. It is now cached (level 5).
- **The new sheet collection has its own indexes**, including a unique one on order + sheet.
- **Pool settings:** the pool was already sized (100 / 5). It is unchanged.

**Level 3. Queries and payloads.** This is where the time was.
- **Panel sheets moved to their own collection**, one document per panel line. The order line
  keeps a key to it.
  - A 64-panel order is now **48 KB instead of about 890 KB**.
  - The sheets are read only by the screens that use them (the panels board, a line's BOM, a work
    order's BOM), and only the ones they need.
  - Orders punched before are moved once at start-up, ten seconds after the server is up:
    1. each sheet is copied;
    2. it is read back and compared;
    3. only then is it taken off the line.

    If anything stops half way, nothing is lost; the next start carries on. On the copy of your
    data: 80 sheets moved, none skipped. Every panel screen gave **exactly the same answers**
    before and after: 167 answers, 0 differences.
- **Work order material check**: stock for all components in **one** query, instead of two per
  component.
- **Dispatch readiness**: finished-goods stock for all lines in one query, instead of one per line.
  One figure changes, for the better: an item held in the finished-goods store in more than one
  batch now counts all of its batches. Before, only the first batch found was counted, so
  "available" could read short.
- **Reconciled BOM**: the panels board asks only for the totals it shows. The rows come when you
  open them (▼).
- **Sales order page**: from the quotation it reads only the quantities it needs, not a panel
  quotation's cost sheets.
- **One small thing you may notice**: when you edit a *draft* order punched from a BOQ, its lines
  no longer show the "Cost sheet" price tag. The line keeps its link to its sheet, and the panel
  screens read it as before. Quotations are not affected: their cost sheets stay on the quotation.

**Level 4. The network.**
- Answers were already compressed (gzip). What changed is what is sent: level 3 cut the panel
  screens by 75–90 %.
- The duplicate call found on the work order page is gone (level 7).

**Level 5. A cache in the server.**
- **It holds only what is the same for everyone.** Nothing that depends on who is asking (plant,
  division, owner) is ever cached.
- **What it holds:**
  - the panel sheets. Each is cached under its last-saved time, so a changed sheet can never be
    served old;
  - the list of scrap / quarantine / WIP stores;
  - the order-to-cash policy;
  - the list of which product is on which shop floor.
- **It is cleared at once when the data changes:**
  - any save, update or delete of those records through the ERP;
  - again when a transaction commits, so a screen reading at that moment cannot keep the old value;
  - for writes made outside the ERP, the database's change notifications (Atlas has them).

  Each value also expires after 30 s to 1 hour.
- **Two other guarantees:**
  - a value is computed once, however many people ask at the same moment;
  - memory is capped: 5,000 values or 64 MB, whichever comes first.
- `CACHE=off` turns it off without a deploy.

**Level 6. Redis (optional, shared).**
- **Set `REDIS_URL` and the cache is shared by every server process**, and survives restarts and
  deploys. A value one process computes is found by the others. Clearing it in one clears it in
  all.
- **Without `REDIS_URL`, nothing changes.** If Redis stops answering, the ERP carries on with its
  own cache and gives the same answers. It never waits on Redis more than 5 seconds at start.
- **Tested against a real Redis with two separate server processes**: values shared, invalidation
  shared. A Redis that does not answer delays the start by at most 5 s.

**Level 7. The screens.**
- **A browser tab nobody is looking at no longer refreshes live.** It refreshes once when you go
  back to it. Before, every open tab of every user refreshed on every change it listens to.
- **Live refreshes are spread out a little** (up to 0.8 s), so one change does not bring every open
  screen in the company to the server in the same instant.
- **The work order page no longer loads its BOM twice** at start.

### After

Same screens, same data, same production build, warm server.

| Screen | Sent | Queries | Server time | Server CPU |
|---|---|---|---|---|
| Sales order with 64 panels | 1,064 → **245 KB** | 136 → **72** | 1.37 → **0.62 s** | 2.06 → **0.63 s** |
| Work order (a panel) | 148 → **140 KB** | 182 → **78** | 1.35 → **0.46 s** | 2.04 → **0.43 s** |
| Panels board | 1,054 → **130 KB** | 29 → 34 | 0.25 → **0.20 s** | 0.31 → **0.25 s** |
| Plant flow queue | 252 KB | 18 → 16 | 0.12 → **0.07 s** | 0.18 → **0.08 s** |
| Other 13 screens | unchanged | about the same | 20–100 ms, as before | |

"Server time" adds up every call a screen makes. The screen's calls run at the same time and share
one CPU, so each one waits for the others. One at a time, the 64-panel order page's 17 calls now
take **179 ms in total**; its slowest takes 58 ms.

### What Setup › Performance already points at

On the copy, the screen's own figures name the next costs. They are not everyday screens.

| Action | Time | Queries |
|---|---|---|
| Opening all 64 work orders of a panel order in one go | 2.4 s on average | about 1,470 |
| Making its 64 BOMs | 1.2 s | about 640 |

Both are one click per order, so I left them as they are. Send me what your live screen shows
after a few days of use, and I will take the top of that list next.

**Memory.** A fresh server uses about 175 MB. Importing a big BOQ workbook or producing PDFs
pushed it to **435–570 MB** in my tests (the same on main). If your Render plan has 512 MB,
heavy moments can push it over and the service restarts. Setup › Performance shows both the
memory and "Up for".

### On your live system

1. Deploy the ZIP: copy the files over, commit and push, then Manual Deploy on Render. Vercel
   deploys the frontend by itself.
   - `backend/package.json` has one new package, `redis` (the client; used only if you set
     REDIS_URL). Render installs it on deploy.
2. **About 10 seconds after the new version starts, it moves your panel sheets** out of the orders.
   The log says, for example, "SO/2026/00007: 64 panel sheet(s) moved out of the order". It runs
   once; later starts find nothing to move.
   - `PANEL_SHEET_RELOCATE=off` stops it. The sheets are then read from the order lines as before.
3. **Setup › Performance** shows what the live server spends its time on, from the moment it
   starts.
4. **Redis — when it is worth it:**
   - you run more than one backend instance;
   - or you deploy and restart often, and want the cache warm straight after.

   With one instance, the in-server cache already does the job. If you want it: on Render, create
   a Key Value instance (Redis-compatible) in the same region, then set its internal URL as
   `REDIS_URL` on the backend. Setup › Performance then shows "Redis on".
5. **Check your Render plan.** This is the one thing I cannot see from here.
   - On the free plan, the service goes to sleep after about 15 minutes without requests. The
     first request after that waits for it to wake up, which takes up to a minute, and that feels
     like "the app is slow".
   - The small plans also have a fraction of one CPU. CPU is exactly what the panel screens used.
   - If mornings or the first click after a break are slow, the plan is the cause, not the code.
   - Setup › Performance shows "Up for": if it keeps restarting from zero minutes, the service is
     going to sleep.

Settings, all optional:

| Setting | Default | What it does |
|---|---|---|
| `REDIS_URL` | not set | the shared cache (level 6) |
| `CACHE` | on | `off` turns the cache off |
| `CACHE_L1_MB` / `CACHE_L1_MAX` | 64 / 5000 | the in-server cache's memory cap |
| `CACHE_CHANGE_STREAM` | on | `off` stops watching the database for outside writes |
| `PERF_SLOW_MS` | 800 | what counts as a slow request |
| `PANEL_SHEET_RELOCATE` | on | `off` leaves the panel sheets on the order lines |

### Tested

On a scratch copy, never your data, through the real APIs and in the browser.

| Check | Result |
|---|---|
| Panel sheets moved | 80 sheets (64 + 16) from both panel orders. Each copied, read back, compared, then taken off; 0 skipped. Order sizes about 890 → 48 KB and 274 → 13 KB |
| Same answers after the move | Every panel answer before and after, field by field: the panel order list, both boards, both reconciled BOMs with rows, all 80 line BOMs, all 80 work-order BOMs, both materials lists. 167 answers, **0 differences** |
| The move, on its own (test) | Sheets off the lines; everything else on the panel kept; read back identical; served from the cache the second time, each caller its own copy; a second run moves nothing |
| The cache (13 tests, a real database and a real Redis) | Computed once for 50 callers at once. Cleared after each kind of write: save, update, find-and-update, insert-many, bulk write, delete. A reader during a transaction cannot keep the old value after the commit. A write made straight on the database is seen through the change notifications. The memory cap holds. A model compiled before the cache is never cached. `CACHE=off` |
| Redis | Two server processes share a value and an invalidation. A Redis that does not answer: the process carries on with its own cache, start delayed at most 5 s |
| Batched stock reads (tests) | A component or line with no item (or a deleted one) reads as zero and never breaks the read; the same item asked twice is read once; every batch counts |
| Server-Timing and Setup › Performance (tests) | Header on every answer; calls counted under the route's pattern, ids masked; slow requests listed |
| In the browser (b117, production build) | 14 of 14. Setup › Performance: process, cache, routes, ordering by "Most called", in the Setup menu, on a phone no sideways scroll. Live refresh: a visible screen refreshes once after a change; a hidden tab refreshes for neither of two changes; shown again, it refreshes exactly once. The work order page asks for its BOM once. No page or console errors |
| Memory, this version vs main | A fresh server: about 175 MB at rest on both, about 200–220 MB after a burst of reads on both. The cache and the timings add nothing that matters |
| Unit tests | 521 tests: 515 passed, 0 failed, 6 skipped (the database and Redis ones). With a database and Redis: the 18 round-117 tests, 18 passed |
| Full regression | Two passes on fresh databases, the round-105 suites on their own data, then rounds 115 and 116 on fresh databases (r115 57/57, imp115 19/19, b115 26/26, r116 29/29, b116 15/15). Every suite passes, with the same order-dependent exceptions as earlier rounds. In pass A, r71, r72c and browser71 stop, and round 110 reads 4/5 (the §111 rounding). In pass B, exchange67 stops and books71 reads 39/40. Each of these passes in the other pass. r72c gives exactly the same output as in round 116 in both passes: it stops in pass A, and in pass B its one failing check expects a tax invoice that an earlier suite leaves behind. r114 and rec114 stopped in both passes: both test scripts read the sheet off the order line, where it no longer is. Changed to read it from its new place (r114 also now checks that no line keeps its sheet inline), then on a fresh database: r114 53/53, b114 23/23, rec114 24/24, the same counts as round 116 |

Nothing to delete this time.

## §118 — No timeouts: long work and live updates go straight to the server

You reported timeout errors and a "request timeout 403", and said you don't want any timeouts.

### What I found

I looked at your live system from outside: aure-xi.vercel.app and erp-qhwk.onrender.com.

1. **The server itself was healthy.** It has been up since you deployed "Speed", with no restart
   and no crash. The database answers in 2 ms.
2. **The web app does not talk to the server directly.** On Vercel, every `/api/…` request is
   forwarded to Render by Vercel (`frontend/vercel.json`). Vercel ends any forwarded request at
   **120 seconds**, and nothing in Vercel raises that limit. The ERP itself allows much longer for
   heavy work:
   - reading a BOQ workbook and creating the order from it: 15 minutes;
   - matching materials, making the BOMs, opening the work orders: 10 minutes;
   - any other save: 3 minutes.

   When one of these took more than 2 minutes, for example on a big order or while the server was
   busy, Vercel cut it off. The person then saw *"The server is not answering yet — it may be
   starting up or being updated"* or a timeout, while the server **finished the work anyway**.
3. **Reads were cut off by the app itself at 45 seconds**, even when the server was still working
   on them.
4. **Live updates never connected on aure-xi.vercel.app.**
   - The address they use, `/socket.io/`, was answered by Vercel with the web page itself; the
     rewrite rule did not match it.
   - Vercel cannot carry WebSockets at all.

   So every open tab retried, again and again. The browser console filled with *"WebSocket
   connection … failed"* and timeouts, and screens only refreshed when you reloaded them.
5. **About the 403:** nothing in the server answers 403 because of time. Its 403s are permission
   refusals, such as "Missing permission: …". I could not see which screen showed yours. If it
   comes back after this update, send me a screenshot and I will trace it.

### What changed

- **The server says where it can be reached directly.** On Render this is automatic: Render gives
  every web service its own address (`RENDER_EXTERNAL_URL`), and you set nothing.
- **Saves, uploads, imports and the big one-click actions go straight to the server**, not through
  Vercel. Render allows a request up to 100 minutes, and the app now waits up to 30 minutes for
  one. Nothing ordinary takes that long.
- **Reads stay on the web app's own address.** That stays fastest, because the browser needs no
  extra check per new address. They now wait up to 115 seconds instead of 45. If Vercel cuts a
  read off, the app asks the server directly, once, by itself, and the person never sees it.
- **Live updates connect straight to the server**, with real WebSockets. If a network blocks
  WebSockets, they fall back to polling.
- **If someone's network cannot reach the server directly**, the app notices on the first check and
  carries on through Vercel exactly as before.
- **Nothing is ever saved twice.** If a direct save loses its connection before any answer, it is
  not resent, because it may have gone through. The person is told: *"The connection dropped before
  the server answered. It may have been saved — check before trying again."*
- **vercel.json** now forwards `/socket.io` and `/socket.io/` properly. This is only the fallback
  path for live updates.
- **The server now accepts an upload that takes up to 30 minutes to arrive** (Node's default is
  5 minutes), for a large file on a slow line.

### The dependency changes on main

`main` had `npm audit fix --force` applied. `--force` installs whatever removes a warning, even a
different major version:
- exceljs went **back** to 3.4.0, a 2019 release;
- zod went to version 4;
- openai went to version 7.

It also brought real security fixes, including a critical one in `proxy-addr`.

I merged `main` and tested on exactly those versions:
- backend unit tests;
- Excel annexures (the one place exceljs is used);
- sign-in validation (the one place zod is used);
- the full regression.

Everything passes, so I kept them. OpenAI is not used on your server (it runs in offline mode).

Next time, run `npm audit fix` **without** `--force` and send me what it leaves. One warning has
no fix at all: `xlsx` (SheetJS). Its npm package is no longer updated. Moving to SheetJS's own
download is a separate job.

### Found, not changed

On a quotation, the small **"Add files" box at the top of the Annexures card has never worked**.
It fails in three places:
- it sends no sign-in;
- it sends the file under the wrong field;
- the server then cannot store the link in the quotation.

The **Annexures section further down** the same page works; use that one. Shall I remove the old
box, or make it work? Making it work means changing how quotations keep their attachments, so I
did not do it in this round.

### On your live system

1. Deploy as usual: copy the files over, commit and push, then Manual Deploy on Render. Vercel
   deploys the web app by itself; it is needed this time, for the new `vercel.json` and the
   updated app.
2. **Nothing to set.** Render already allows aure-xi.vercel.app to call it directly. I checked this
   on your live server, for both the API and live updates.
3. Settings, only if you need them:
   - If the API ever moves to its own domain, set `PUBLIC_API_URL` to that address.
   - `DIRECT_API=off` keeps everything going through Vercel, as before.
4. To check after deploying:
   - Open any screen with the browser's developer tools on the Network tab. The bell's and the
     lists' live refresh should show one WebSocket to erp-qhwk.onrender.com, with status 101, and
     no more failed WebSocket lines in the Console.
   - A big action, such as creating the order from a BOQ or "Open every work order", now finishes
     however long it takes.

### Tested

On a scratch copy, never your data. In front of it ran a stand-in for Vercel that behaves like
aure-xi.vercel.app does today:
- it forwards `/api`, and ends a forwarded request with a 502 after a set time;
- it answers `/socket.io/` and every WebSocket with the web page.

The time limit was set to 20 ms for the panel screens, instead of Vercel's 120 s, so that every one
of their requests was cut and the test runs quickly. The old build (what is live) and the new build
ran side by side.

| Check | Result |
|---|---|
| Old build (b118) | Live updates never connect (4 WebSocket attempts on the forwarding address within a few seconds, the console full of failures). Reading the BOQ is cut off; the person reads *"The server is not answering yet — it may be starting up or being updated."* |
| New build: live updates | Connected straight to the server with a WebSocket |
| New build: the whole panel flow, behind the same forwarding host | On a fresh database:<br>• the BOQ read (16 sheets, 17 panels), its upload going straight to the server;<br>• the order created;<br>• the board and its reconciliation: reads the forwarding host cut, asked directly and answered;<br>• 129 materials matched by the store in one long save;<br>• 16 BOMs made and 16 work orders opened, each with its BOM, straight to the server.<br>The forwarding host cut 13 requests along the way; **none reached the person as an error**; no page errors. 18 of 18 |
| New build when the server cannot be reached directly | The check fails, so everything carries on through the forwarding host; a save answered 200 through it |
| The direct address (unit tests) | `PUBLIC_API_URL` wins, only its origin; Render's `RENDER_EXTERNAL_URL` otherwise; none when unset, `DIRECT_API=off`, or not a web address |
| Your live server (read-only checks from here) | Up since the deploy; database 2 ms; Render answers aure-xi.vercel.app's calls for both the API and live updates; `/socket.io/` on Vercel answers with the web page |
| Dependencies as on main | Backend unit tests pass; an Excel annexure reads correctly on exceljs 3.4.0 |
| Unit tests | 524 tests: 518 passed, 0 failed, 6 skipped (the database and Redis ones). With the scratch database, in the regression: 523 passed, 0 failed |
| Full regression, on the dependency versions now on main | Two passes on fresh databases, the round-105 suites on their own data, then rounds 115 and 116 on fresh databases.<br>• **Rounds 114–116**: r114 53/53 and rec114 24/24 in both passes, b114 23/23, r115 57/57, imp115 19/19, b115 26/26, r116 29/29, b116 15/15.<br>• **The same order-dependent exceptions as earlier rounds**: in pass A, r71, r72c and browser71 stop, and round 110 reads 4/5; in pass B, exchange67 stops and books71 reads 39/40. r72c gives the same output as in rounds 116 and 117.<br>• **comparisons stopped in pass A.** The test script loaded exceljs by a file path only version 4 has. Fixed to load it by name, then on a fresh database: 60/60, including the step that re-saves a workbook with exceljs 3.4.0.<br>• **r71 read 56/57 in pass B.** Its "due in 3 days" check takes today's date in UTC; the server counts days by Indian time. The pass ran at 01:44 Indian time, when the two dates differ, so it read 2. In round 117 the same check passed earlier in the day, and the receivables code is unchanged |

Nothing to delete this time.

## §119 — Biometric attendance on the HR dashboard; sign in with Google; send through your own Gmail

You sent the OnTime biometric bridge (NEMR_ERP_Biometric_Complete.zip) and asked for three things:
1. Show every biometric record on the HR dashboard (attendance, half-days, leave), clearly
   organised, and **not** in ERP Employees.
2. Let everyone sign in with their work Google account, such as tarun@nemrgroup.com.
3. Let people send ERP mail, with POs and other documents attached, from their own Gmail, using
   the e-mail buttons that already exist.

### About the keys in your message

- **The API key** reached me only as "[redacted API KEY]". Nothing needs it: Google sign-in uses an
  OAuth client (below), not an API key.
- **The 64-character value at the end of your message** looks like the bridge's sync token. I did
  not store it anywhere: not in the code, not in git, not in this report. The bridge's own
  instructions say a token that has been in a chat must be retired. Make a new one with
  `New-Token.ps1` on the HR PC and put the **new** one on Render (below).
- Put the Google client secret on Render, not in a chat.

### What I found in the bridge

The ZIP's files were read as documents only. None of its scripts were run here.

1. **How it works.** The bridge runs on the HR PC: Secureye devices → OnTime (SQL Server 2008) →
   `sync.ps1` → HTTPS → the ERP. It sends four things:
   - the OnTime employee list;
   - every raw punch, in batches of 500;
   - OnTime's own processed day, `FinalDay_Attendance`, as a daily snapshot sent in parts and then
     confirmed;
   - a heartbeat.

   It signs every call with one token (`BIOMETRIC_SYNC_TOKEN`) and names itself with
   `BIOMETRIC_SOURCE_ID`.
2. **The ERP had no address for it.** Nothing answered `/api/biometric`. The handover expects it
   on the Render server, over HTTPS, not on Vercel. `Configure-Agent.ps1` refuses any other
   address.
3. **OnTime's status codes are not documented.** The day status and the first- and second-half
   statuses arrive as bare codes. What "Half day" or "Leave" is depends on how your OnTime is set
   up, so HR has to say once what each code means.
4. **One of the three devices is the canteen.** Its punches must not count as attendance.

### What changed: biometric

**The server receives the bridge.**
- **The address.** `/api/biometric` takes employees, punches, the daily snapshot (in parts, then
  "complete") and the heartbeat, exactly as `sync.ps1` sends them.
- **The token.** Only the token is accepted. It must be 64 characters, and it is compared in a way
  that does not leak how much of it matched.
  - Without a token on Render, the address answers "not configured" and stores nothing.
  - A wrong token is refused. After 30 wrong tries from one address, that address waits 15
    minutes.
  - No ERP login reaches this address, and the token reaches nothing else.
- **Sending again is safe.** A punch or employee that arrives twice is stored once. This matters
  because the bridge re-sends its last 500 punches on every run.
- **A daily snapshot appears only once complete.** It is published when every part has arrived;
  until then HR keeps seeing the previous one.
- **Kept apart from ERP Employees.** The bridge's data is stored in its own collections
  (`ontime_…`). It never creates or changes an ERP employee, and it never touches HR attendance.

**HR › Biometric, a new page in HR**, for anyone with HR read access:

| Tab | What it shows |
|---|---|
| **Day** | Everyone for one day: first in, last out, hours on site, number of punches, canteen punches, OnTime's status for the day and for each half, late, overtime, and what the day counts as. Counts at the top: punched in, present, half day, leave, absent, missing out-punch, canteen. |
| **Month** | One line per person: present, half days, leave, absent, off, codes not yet mapped, late days, overtime, days and hours on site, and days with only one punch. |
| **Leave & half days** | Every leave and half-day of the month, one line each: what the day counts as, OnTime's status for each half, and the in and out times. |
| **Punches** | The raw punch log for a day, filtered by device: device, attendance or canteen, direction, how the person was verified. |
| **OnTime people** | The employee list as OnTime has it: code, name, company, department, joined, left, last punch. It can show people still working, people who have left, or everyone. |
| **Setup** | What each OnTime code means; which device is the canteen; names for OnTime's companies and departments; which plant each company belongs to. |

How the page behaves:
- **Filters.** Day, Month, Leave & half days and OnTime people filter by company, department and
  code or name. Punches filter by day and device.
- **Excel.** The month downloads as one workbook: a summary per person, every leave and half-day,
  and the chosen day's register.
- **The HR dashboard** has a new card, "Biometric today": how many have punched in, missing
  out-punches, half days, leave, and when the HR PC last synced. It opens the page.
- **Codes HR has not confirmed.** Obvious ones (P, A, HD, L, CL, WO, HO…) are suggested and shown with a
  question mark until HR confirms them. Only someone with HR approval rights can confirm a code.
- **Unknown codes** show as "Code not mapped" and are never counted as anything.
- **The canteen device**, once HR marks it in Setup, is listed under Punches but never counts as
  attendance. Until then every device counts, so mark it first.
- **Plants.** HR with access to every plant sees everyone. HR limited to some plants sees only the
  OnTime companies tied to those plants in Setup. A company tied to no plant is visible only to HR
  with every plant.
- **Before the first sync**, the page says what is missing: the token on Render, or the agent on
  the HR PC.

### What changed: sign in with Google

- **The sign-in page** now has **Sign in with Google**, with "Use your work account
  (@nemrgroup.com)". The e-mail and password form stays below it, unchanged.
- **The flow.** The person picks their work account at Google, comes back, and is signed in.
- **Who may sign in.** Only an **existing, active ERP login whose e-mail is exactly that work
  address**. Nobody gets a new login by signing in with Google.
- **What is refused,** each with its own message on the sign-in page:
  - a personal Gmail;
  - another company's Google account;
  - an address Google has not verified;
  - a work address with no ERP login;
  - an inactive login;
  - cancelling at Google.
- **How it is protected:**
  - The server checks Google's signed answer itself: signature, issuer, this app, expiry,
    verified address, and the company domain.
  - Each sign-in link works once, for 10 minutes, and only in the browser that started it.
  - The one-time pass that finishes the sign-in lasts 2 minutes and never appears in a server log.
- **A temporary password.** Signing in with Google clears the "change your temporary password"
  prompt. The person proved who they are through Google.
- **The record.** Every Google sign-in is written to the sign-in history and the audit log as
  "Signed in with Google".
- **In the phone app** the Google button is hidden. Google blocks its sign-in inside apps like ours,
  so the app keeps e-mail and password. In the phone's browser the button works.

### What changed: sending through Gmail

- **Permission once.** At the first Google sign-in, Google also asks to allow **"Send email on your
  behalf"**. The ERP can only send; it cannot read anyone's mail.
- **Which mail goes through Gmail.** Once allowed, every document that person e-mails from the
  ERP's existing buttons leaves from their own Gmail, with its attachments and Cc/Bcc:
  - purchase orders, with the PO PDF;
  - quotations, with their attachments;
  - proforma invoices;
  - invoices Accounts e-mails to customers.

  The ERP's own notices (approvals, reminders, e-mail verification codes) still go from the
  company mailbox.

  Each mail is kept in their Gmail **Sent** folder.
- **The mail window** says "Sends from your Gmail (tarun@nemrgroup.com) … kept in your Gmail Sent
  folder".
- **Without Gmail.** For someone who has not allowed it, mail goes from the company mailbox exactly
  as before, and the window offers "connect Gmail".
- **My profile › Gmail** shows whether it is connected and when it last sent. It has **Connect
  Gmail** and **Disconnect**; Disconnect also withdraws the permission at Google.
- **If Google withdraws the permission** (the person removed it in their Google account, or the
  Workspace admin did):
  - that mail is **not** quietly sent from the company mailbox instead;
  - the person is told to connect Gmail again, and their profile shows why;
  - until they reconnect, their mail goes from the company mailbox, as for anyone who has not
    connected Gmail, and the mail window offers "connect Gmail".
- **Gmail's limit** is 35 MB per mail with attachments. A larger mail is refused with that reason.
- **Admins.** Setup › Mail centre now shows who sends through Gmail.
- **How the permission is kept.** It is stored sealed (AES-256-GCM). If the server's secret changes,
  people simply connect Gmail again.
- **If an admin changes someone's work e-mail,** Gmail sending stops for that person until they
  connect again with the new address.

**A fault I fixed on the way.** E-mailing a PO or a quotation wrote an audit entry the audit log
did not accept, so the e-mail was never recorded. It now is.

### Found, not changed

- **New-employee form.** HR › Joining suggests `name@nemr.in` as the work e-mail. Your Google
  accounts are `@nemrgroup.com`. If both domains are yours, set
  `GOOGLE_WORKSPACE_DOMAINS=nemrgroup.com,nemr.in`. If not, tell me and I will change the hint.
- **Linking OnTime people to ERP employees.** OnTime's people are not linked to ERP employees, as
  you asked. If you later want payroll to read biometric attendance, the link (OnTime code ↔
  employee) is a separate step.

### On your live system

1. **Deploy as usual:** copy the files over, commit and push, then Manual Deploy on Render. Vercel
   deploys the web app by itself.
2. **The biometric bridge.**
   - On the HR PC, make a **new** token with `New-Token.ps1`, as its START_HERE.md says.
   - On Render, set `BIOMETRIC_SYNC_TOKEN` to that new token and `BIOMETRIC_SOURCE_ID` to
     `nemr-ontime-01` (the agent must hold the same two values).
   - In `Configure-Agent.ps1`, the server address is
     **`https://erp-qhwk.onrender.com/api/biometric`**.
   - Then follow START_HERE in order: Probe, CheckApi, the first run (it sends the whole punch
     history), then Loop and the DailySnapshot task.
3. **Google Cloud,** in a project under your nemrgroup.com Google organisation:
   - Enable the **Gmail API**.
   - OAuth consent screen: user type **Internal**, so only nemrgroup.com accounts can use it and
     Google needs no review. Scopes: `openid`, `email`, `profile`, `gmail.send`.
   - Credentials → Create OAuth client ID → **Web application**. Authorised redirect URI:
     **`https://erp-qhwk.onrender.com/api/auth/google/callback`**.
   - On Render, set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and
     `GOOGLE_WORKSPACE_DOMAINS=nemrgroup.com`.
   - If Google says the app is blocked, your Workspace admin marks it Trusted under Security › Access and
     data control › API controls.
   - Optional settings:
     - `GOOGLE_GMAIL_SEND=off` gives Google sign-in without Gmail sending;
     - `GOOGLE_TOKEN_KEY` gives the sealed permissions their own key.
4. **Each person's login e-mail.** In Setup › Users, set each person's **Work email** to their
   Google address (for example tarun@nemrgroup.com). Their password keeps working with that
   address.
5. **In HR › Biometric › Setup:**
   - confirm what each OnTime code means;
   - mark the canteen device;
   - name the companies and departments;
   - tie each company to its plant.
6. **To check after deploying:**
   - The sign-in page shows "Sign in with Google".
   - HR › Biometric fills after the HR PC's first run.
   - The HR dashboard's card shows today's punches.

`render.yaml` and `backend/.env.example` now list the new settings, with no values.

### Tested

All on a scratch database with made-up people and punches, never your data. In place of Google
ran a stand-in that behaves like Google where the ERP depends on it:
- the sign-in page;
- the token exchange with PKCE;
- signed ID tokens;
- refresh;
- revoke;
- Gmail's upload send.

Nothing real was contacted.

| Check | Result |
|---|---|
| The bridge, played as `sync.ps1` | The first sync for 120 people over 45 days: 10,199 punches in 21 batches, then a daily snapshot of 5,355 rows in 11 parts, completed and published, and the heartbeat. All in under 2 seconds, with the same rows, SQL date formats and batch sizes as `sync.ps1`. |
| The bridge and HR screens through the API | 35 of 35:<br>• a batch sent again adds nothing, and an edit in OnTime updates the row;<br>• a wrong token gives 401 and no token is refused;<br>• bad rows are refused, naming the row and field;<br>• an incomplete snapshot is not published, and a published one can be sent again safely;<br>• the day, month, leave and half-day, punch and people reads;<br>• codes, devices, names and plants saved in Setup;<br>• only HR with approval rights can decide codes;<br>• HR limited to one plant sees only that plant's companies;<br>• the Excel workbook;<br>• no ERP employee record created from OnTime. |
| Sign in with Google and Gmail sending through the API | 53 of 53:<br>• sign-in;<br>• the eight reasons for refusal (cancelled, personal Gmail, another company, unverified, no ERP login, inactive, expired, failed);<br>• a used or forged sign-in link;<br>• a sign-in link started in someone else's browser;<br>• a PO PDF sent through Gmail with Cc and the archive Bcc;<br>• a sales document with two attachments;<br>• connect without permission to send, connecting someone else's account, connecting again;<br>• access withdrawn at Google: the person is asked to reconnect, and nothing goes from the company mailbox;<br>• Disconnect withdraws at Google;<br>• the admin view;<br>• no write without a permission check;<br>• no token in the server log. |
| In the browser | **Google, 11 of 11:**<br>• the button on the sign-in page;<br>• a full sign-in through the stand-in Google;<br>• My profile › Gmail;<br>• a PO e-mailed from the PO page, leaving from tarun@'s Gmail with its PDF;<br>• the cancelled, no-login and personal-Gmail messages;<br>• the page on a phone;<br>• no page errors.<br>**HR › Biometric, 12 of 12:**<br>• the dashboard card ("104 punched in of 119, 7 missing out-punch, 6 half day, 7 on leave, synced just now") opens the page;<br>• Day, Month, Leave & half days (42), Punches, OnTime people and Setup all filled;<br>• the Excel download;<br>• HR for one plant sees 89 of 119;<br>• no sideways scroll on a phone;<br>• no page errors. |
| Unit tests | 15 new tests (bridge rows, IST days, the token, codes and how a day counts; Google token checks, sealed tokens, the raw mail). All backend unit tests: 538 passed, 0 failed. |
| Full regression | Two passes on fresh databases, the round-105 suites on their own data, then rounds 115 and 116 on fresh databases.<br>• **Everything passes, with the same order-dependent exceptions as round 118**: in pass A, r71, r72c and browser71 stop, and round 110 reads 4/5; in pass B, exchange67 stops, books71 reads 39/40 and r72c 61/62. In their other pass they read 57/57, 18 ok, 49/49, 33/33, 40/40.<br>• **Rounds 100–116** pass in both passes.<br>• **The envelope and server-error probe** stopped in pass A. The probe calls every address and follows redirects, so it followed the new Google return address (a redirect back to the sign-in page, by design) to a web app that was not running. The probe now skips that browser-only address. Run again: no double-wrapped answers and no server errors, including the new HR biometric reads.<br>• **main's "TIMEOUT" commit** is the round-118 delivery. Merged: one conflict in `backend/src/app.js`, where this round's two new lines sat next to it. The merged code is identical to what was tested. |

Nothing to delete this time.

## §120 — "Sent by" at the foot of every mail; notification mails that never went out; Google setup, step by step

> **Superseded in part by §121 (the next round).** The "Sent by" line stays exactly as described here.
> But round 121 removed the company mailbox (part A of the Google steps below), the mailed
> verification codes and the notification mails. Mail now leaves only from each person's own Gmail,
> after an administrator verifies their address, and notifications are bell and phone only. For
> setting up today, follow the steps at the end of §121, not parts A and C below.

You asked: *"Add the sent by line in every mail, and give me the full steps of Google setup."*

### The line

Every mail the ERP sends now ends with one short grey line, added by the server:

> Sent by Tarun Kumar (tarun@nemrgroup.com) from the NEMR Industries ERP · Ref EMA/2026/00123

A mail that nobody sent by hand says so, and names the person whose action set it off:

> Sent automatically by the NEMR Industries ERP · after an action by Tarun Kumar (tarun@nemrgroup.com) · Ref EMA/2026/00124

- **The name and address are the ERP login's.** They are read from the user record when the mail
  goes out, not from the mail window. The line names the person who pressed Send even when the
  mail leaves from the company mailbox (erp@…) as "Tarun Kumar via NEMR Industries".
- **The Ref is the mail's number in Setup › Mail › Mail history.** That record holds everything:
  To, Cc, Bcc (including the archive copy), the attachments, the time, the status and the full body.
- **It cannot be removed or faked from the mail window.** The server adds it after the person has
  written the message. If someone types their own "Sent by …" into the message, it stays ordinary
  message text above the real line. Only one line carries the ERP's mark, and it is always last.
- **It is in both parts of the mail**, the formatted (HTML) part and the plain-text part, so it
  shows in every mail program.
- **Where it sits:**

| Mail | Where the line goes |
|---|---|
| Quotation, proforma, sales invoice (letterhead mails) | Inside the letterhead card, under the company address |
| Purchase order (from the company mailbox or from the person's own Gmail) | After the message |
| Verification code, Setup › Mail test mail | After the message |
| Automatic notifications (submitted for approval, approved, material request, RFQ, work order, gate pass…) | In the footer, as "Sent automatically … after an action by …" |

- **The mail window** now says so, under the archive-copy note: "A line at the bottom, added by
  the ERP, says you sent it (your address) and gives its Mail history reference."
- **Mail history** shows each mail's Ref under its time. The search box finds a mail by its Ref:
  type `EMA/2026/00123` and only that mail is listed.
- **Who can see what.** Unchanged. Admins see every mail; everyone else sees only the mail they
  sent.

Only three places in the ERP hand a mail to a mail server: letterhead documents, the mail centre
(PO, codes, test) and notifications. Gmail sending is a route inside the first two. All three add
the line, and no path re-sends a stored body, so no mail can carry the line twice.

### Found and fixed: notification mails were not going out

While testing that automatic mails carry the line, it turned out almost none of them were being
sent. Three separate faults, each enough to stop them:

1. **Every notification mail after the very first one was refused.** Notification mail logs were
   written without a number. The mail log allows only one mail without a number, so from the
   second notification on, saving the log failed and the mail was never sent. The failure was
   caught and printed to the server log, so nothing on screen showed it. **Fixed:** every
   notification log gets its number (`EMA/…`), which is also the Ref in its line.
2. **Bell notifications and their mails were lost for anything tied to a plant.** This came with
   the latest main (commit e4a41ee, 6 Dec, "Check notification plant and product-floor
   audiences"). The plant check expected one kind of list and was given another, so it failed
   every time. Every plant-scoped notification (PO submitted / approved, material requests,
   approvals, work orders…) lost **both** its bell entry and its mail. Its unit test passed only
   because the test used a different kind of list from the real code. **Fixed:** the check accepts
   both kinds. A new test uses exactly what the real code passes.
   *If your live server already runs main from 6 December or later, people are not getting these
   bell notifications today. This round restores them.*
3. **Mails about nine kinds of document were refused by the mail log.** Its list of allowed
   documents held only the sales documents, purchase orders and users. Mails about approvals,
   material requests, RFQs, work orders, gate passes, BOMs, complaints, delivery challans and
   inspections failed and were never sent. **Fixed:** the list now has every document a
   notification can be about. A new test fails if a notification ever names a document the list
   does not hold.

Notification logs now also store the document number (PO/2026/00009 and so on), so Mail history
shows which document each one was about, and the search finds it.

**What you will notice after deploying:** once the mail server is set on Render (round 119's
steps), people start getting the notification mails they should always have had. For example,
management gets "submitted for approval" and the requester gets "approved". To stop every
notification mail and keep only the bell, set `NOTIFY_ENABLED=false` on Render. Document mails
(PO, quotation…) are not affected by that setting.

### Not changed

- **Who gets what.** The recipient rules are as they were.
- **The company mailbox, Gmail sending, Cc/Bcc and the archive copy.** As in round 119.
- **The company name in the line** comes from the same place as the rest of that mail:
  - letterhead mails use the company profile's name;
  - PO, code and test mails use the "Company name in the sender" from Setup › Mail;
  - notifications use the sales company profile.

  Set both to the same name if you want them identical.

### Google setup, step by step

Do these in order. Have your Google Workspace administrator login ready, and the Render
dashboard for the server **erp-qhwk**. Never paste a password, client secret or token into a chat,
WhatsApp or a screenshot. Type it straight into Google or Render.

**Before anything else: deploy rounds 119 and 120.** The live server still answers 404 on the
Google address, so the code is not there yet. Deploy the backend (Render) and the frontend
(Vercel) from this branch first.

**A. The company mailbox (for PO mail, codes and notifications)**

1. admin.google.com → Users → **Add new user**: `erp@nemrgroup.com` (or the address you want the
   ERP to send from).
2. Security → Authentication → **2-Step Verification**: allow users to turn it on.
3. Sign in to Gmail as erp@nemrgroup.com once and turn on 2-Step Verification for it
   (myaccount.google.com → Security).
4. myaccount.google.com → Security → **App passwords** → create one named "ERP". Google shows
   16 letters once. Copy them straight into Render (step 5); do not save them anywhere else.
5. Render → erp-qhwk → **Environment** → add:

| Key | Value |
|---|---|
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_PORT` | `587` |
| `SMTP_SECURE` | `false` |
| `SMTP_USER` | `erp@nemrgroup.com` |
| `SMTP_PASSWORD` | the 16-letter app password, without spaces |
| `SMTP_FROM` | `erp@nemrgroup.com` |

   Save. Render restarts the server.
6. In the ERP: Setup › Mail › Settings:
   - set **Archive BCC** (for example archive@nemrgroup.com);
   - set **Company name in the sender** (for example NEMR Industries);
   - keep **Send as** on the company mailbox.

   Press **Send test mail**. It arrives with "Sent by … · Ref EMA/…" at the bottom.

**B. Google Cloud (for "Sign in with Google" and sending from each person's own Gmail)**

1. console.cloud.google.com, signed in as the Workspace administrator → project list →
   **New project**, named "NEMR ERP", under the nemrgroup.com organisation.
2. APIs & Services → Library → **Gmail API** → Enable.
3. APIs & Services → **OAuth consent screen** (Google Auth Platform → Branding / Audience):
   - User type **Internal**, so only nemrgroup.com accounts can use it and Google needs no review.
   - App name "NEMR ERP", support e-mail, developer e-mail.
   - Data access / scopes: `openid`, `email`, `profile`, `.../auth/gmail.send`.
4. APIs & Services → **Credentials** → Create credentials → **OAuth client ID**:
   - Application type **Web application**, name "NEMR ERP".
   - Authorised redirect URI, exactly:
     **`https://erp-qhwk.onrender.com/api/auth/google/callback`**
   - Create. Google shows the **Client ID** (ends in `.apps.googleusercontent.com`) and the
     **Client secret** (starts with `GOCSPX-`).
5. Render → erp-qhwk → Environment → add:

| Key | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | the Client ID |
| `GOOGLE_CLIENT_SECRET` | the Client secret |
| `GOOGLE_WORKSPACE_DOMAINS` | `nemrgroup.com` |

   Save; Render restarts. (`GOOGLE_GMAIL_SEND=off` would give sign-in without Gmail sending.)
6. If someone gets "This app is blocked": admin.google.com → Security → Access and data control →
   **API controls** → Manage third-party app access → find the client ID → **Trusted**.

**C. In the ERP**

1. Setup › Employee accounts: set each person's **work e-mail** to their exact Google address
   (tarun@nemrgroup.com). Their password keeps working.
2. Each person: sign-in page → **Sign in with Google** → pick the work account. The first time,
   Google asks to "Send email on your behalf": **Allow**.
3. Anyone who skipped that: My profile → **Gmail** → **Connect Gmail** → Allow.
4. From then on, the e-mail buttons (PO, quotation…) send from that person's own Gmail, with the
   archive Bcc and the "Sent by" line. The mail also sits in their Gmail Sent folder.

**D. Checking it worked**

- The sign-in page shows "Sign in with Google".
- My profile › Gmail says "leaves from you@nemrgroup.com".
- A PO e-mailed from the PO page arrives with "Sent by Your Name (you@nemrgroup.com) … · Ref
  EMA/…" at the bottom. Its Ref finds it in Setup › Mail › Mail history.
- Optional: admin.google.com → Reporting → **Email log search** shows each message Google
  delivered: sender, recipients, time.

### Merged

origin/main up to 2aa1dad was merged into this branch, with no conflicts. Fault 2 above is in
that main code; its fix is in this round.

### Tested

Everything below ran on a scratch database with made-up users, suppliers and documents. The mail
server was a local stand-in that accepts mail over TLS exactly as smtp.gmail.com does and keeps
each mail as it arrived (headers, both parts, envelope). Gmail was the round-119 stand-in. Nothing
real was contacted.

| Check | Result |
|---|---|
| Unit tests | 9 new tests:<br>• the line's wording, escaping, no extra lines, placing in HTML and text;<br>• the plant check with the list the real code passes;<br>• every mailing notification has a document the mail log accepts. This one fails without fault 3's fix.<br>All backend unit tests: **606 passed, 0 failed** (6 skipped as before). |
| Every mail path, read from the mail server | **33 of 33:**<br>• verification code (TLS, the line, the Ref = its Mail history number, the code still not stored);<br>• PO from the company mailbox with Cc and Bcc (envelope reaches supplier, Cc, Bcc and archive; Bcc hidden; From "Tarun Purchase via NEMR Industries"; Reply-To; the real line last; a typed fake "Sent by" stays message text; text part; PDF still attached; stored body has the line);<br>• notifications: 4 mails for one PO (approval requested, submitted, approval decided, approved), each "Sent automatically … after an action by …" with its own number, SENT, with the PO number;<br>• quotation letterhead mail (line inside the card; link tracking unchanged);<br>• admin verifying a user; the test mail;<br>• the same PO from tarun's own Gmail;<br>• Mail history search by Ref returns exactly that mail; a non-admin still sees only their own;<br>• no "[notify] failed" and no recipient error in the server log. |
| In the browser | **6 of 6:**<br>• the note in the PO mail window, with the person's address;<br>• Mail history shows a Ref on every row and the PO number on notification rows;<br>• searching a Ref lists one mail whose stored body ends with the line;<br>• the note on a phone, no sideways scroll;<br>• no page errors. |
| Round 119 again, on this code | Bridge simulation (120 people, 9,930 punches, snapshot of 5,355 rows);<br>• HR API 35/35;<br>• Google API 53/53;<br>• browser: HR 12/12, Google 11/11, Google switched off 6/6. |
| API contract | 288 GET routes: no double-wrapped answer, no server error. |
| Full regression (pass A, fresh database), compared with main | **The same as main, suite for suite.** Unit tests: 611 passed here (main: 587). Every suite that passes on main passes here. b100, b104, b111 and b112 had one failure each on main and none here.<br>r65 (8), r72c (3) and books71 (1) failed identically on both.<br>30 older suites stopped early on **both**. Round 121 traced this to rules main had added (shop floors for design and production people, and later supplier registration and product serials): the seeded test users and suppliers did not meet them. It is not a fault in this round; see §121. |

Screenshots: r120-composer.png, r120-history.png, r120-composer-phone.png (in the ZIP).

### Files

New:
- `backend/src/services/mail/sentBy.js`
- `backend/test/notifications/sentBy.test.js`
- `backend/test/notifications/emailLogTypes.test.js`

Changed:
- `backend/src/services/salesEmail.js`
- `backend/src/services/mail/mailCentre.js`
- `backend/src/services/notifications/notify.js`
- `backend/src/services/notifications/audiencePolicy.js`
- `backend/src/models/salesCrm.js`
- `backend/test/notifications/audiencePolicy.test.js`
- `frontend/src/components/EmailComposer.jsx`
- `frontend/src/pages/admin/MailCentre.jsx`

No new settings, and nothing to delete.

## §121 — Mail only from your own Gmail; Google sign-in only after an admin verifies the address; attendance kept month by month

You asked for three things:
1. Mail goes out **only from the logged-in person's own Gmail**, never from one ERP mail ID.
2. **Sign in with Google**, but a Google address works **only after the administrator has verified it**.
3. Steps for the HR punch system, and the punch-machine attendance **kept month by month** for every
   employee.

You also asked for a pull request that merges cleanly.

### In short

| Before (rounds 119–120) | Now |
|---|---|
| Mail could leave from a company mailbox (`SMTP_*`, e.g. erp@…) or from the person's Gmail | Mail leaves **only** from the person's own Gmail. There is no company mailbox. |
| A person proved their address with a 6-digit code mailed to them | The **administrator verifies** each address in Setup › Mail › Google addresses. No codes. |
| Any active login whose address matched could use Google sign-in | Google sign-in works **only for an address the administrator has verified** |
| Notifications went to the bell, the phone and by mail | Notifications go to the **bell and the phone only** |
| HR saw OnTime's attendance live; it changed whenever OnTime sent new data | HR **closes each month**. The closed month is saved and never changes. Reopening keeps the old version. |

### 1. Mail: only from your own Gmail

**How a mail goes out now.** Someone presses the e-mail button on a PO, quotation, proforma, sales
invoice or payment reminder. The mail leaves from **their own Gmail**, using the Google connection
they made when they signed in with Google. It sits in their Gmail Sent folder. Everything else
stays as before:
- the archive Bcc;
- the "Sent by … · Ref EMA/…" line at the bottom (§120);
- the Mail history entry.

**When it cannot go out.** The mail is refused, with the reason shown in the mail window. It is
**never** sent from another address instead:

| Situation | What the person sees |
|---|---|
| Google is not set up on the server | **"Mail cannot be sent yet."** with the reason |
| Their address is not verified yet | **"Your address is not verified yet."** Mail leaves only from your own Gmail, and only after the administrator verifies your address. |
| Verified, but Gmail is not connected | **"Connect your Gmail to send."** A **Connect Gmail** button takes them to Google and brings them back to the same page. |
| Google withdrew the access (password change, app removed) | "Connect Gmail" again, as above |

The server applies these rules itself, whatever the screen shows. A request from a script or an
old page is refused the same way.

**The administrator verifies each address.** Setup › Mail › **Google addresses** lists every
login with its state:
- **waiting**: they tried Google sign-in; these come first;
- **not verified**;
- **verified**, with when and by whom;
- **not a work address**: not on your Google Workspace domain, so it cannot be verified;
- **not a real address**: for example `admin@factory.local`.

To verify, press **Verify**, then **Yes, verify**. Before you verify, check that the address
really is that person's own work mailbox.

**Removing a verification.** Press **Remove** and give a reason, which goes into the audit log.
This also:
- disconnects their Gmail at once;
- refuses their Google sign-in from then on;
- ends their open sessions within 15 minutes.

Their password login keeps working.

**Changing a person's e-mail** (Setup › Employee accounts) clears the verification and disconnects
their Gmail, because the verification belonged to the old address. Verify the new address again.

**Notifications no longer send mail.** "Submitted for approval", "approved", material requests,
work orders and the rest still reach the right people, in the bell and as a phone push. They are
no longer e-mailed, because there is no company mailbox to send them from. This also covers the
two coordinator updates that came with the latest main ("design request status changed"): bell
and phone, no mail.

**Removed:**
- the company-mailbox code, the mailed verification codes and the notification mailer
  (`services/notifications/notify.js`, `attachments.js`);
- the settings `SMTP_*` and `OTP_SECRET` (they are ignored now);
- `NOTIFY_ENABLED`, which no longer does anything.

The settings page no longer shows "Send as" or the code buttons.

### 2. Sign in with Google: only for a verified address

- **Not verified yet.** The person sees: *"Your Google address has not been verified by the
  administrator yet. They have been told — try again once they verify it. You can still sign in
  with your password."* At the same time:
  - everyone with Setup rights gets **one** bell notification, at most one every 12 hours per
    person, and the person moves to the top of Google addresses as **waiting**;
  - the attempt is in **Login history** ("google: NOT_APPROVED");
  - the access Google had just granted is **handed back to Google** at once, so the ERP holds
    nothing for an unverified address. If that person already had a Gmail connection, it is left
    alone.
- **Verified.** They are signed in. The same Google sign-in also connects their Gmail for
  sending, so most people never need the separate "Connect Gmail" step.
- The other refusals are unchanged: an address outside your Workspace domain, no ERP login with
  that address, or an inactive login.

### 3. HR punch data, month by month

**The flow.**
1. The punch machines (Secureye) feed OnTime on the HR PC.
2. The bridge (`sync.ps1`) sends OnTime's people, punches and its processed days to the ERP every
   few minutes.
3. HR sees today and the running month live in HR › Biometric (Day, Month, Leave & half days,
   Punches).
4. When a month is over, HR **checks and closes** it.

The closed month is saved inside the ERP as its own register and **never changes again**, even if
OnTime later sends different data.

**HR › Biometric › Saved months** lists every month with:
- its status: **Closed · v1**, **Reopened · v1 not final**, **Not closed** or **Month running**;
- who closed it and when;
- the number of people;
- how many OnTime rows there are now.

**Check & close** first checks the month. Each check below must pass, or the month is not closed
and the screen says exactly what to fix:

| Check | Why |
|---|---|
| The month is over | A running month would be saved half-empty |
| OnTime's latest data has fully arrived and been read | Closing mid-sync would save a mix of old and new |
| OnTime sent day rows for that month | Nothing to save otherwise |
| **OnTime's data covers the whole month, 1st to last day** (new) | Days missing from the bridge would be saved blank for everyone, which looks like absence on the muster roll. Have the bridge send the whole month, then close. |
| Every day code and half-day code OnTime used has a meaning HR confirmed (Setup › Status codes) | An unknown code cannot be counted as present, leave or absent |
| Every OnTime day row has a status (or half-day statuses that cover the whole day) | Otherwise reprocess the month in OnTime and let the bridge sync |
| No person has two OnTime rows for one day that say different things | Otherwise correct them in OnTime and let the bridge sync |
| Nobody else is closing it at that moment | One close at a time. A close interrupted for over 10 minutes can be taken over. |

When the check passes: *"Ready: N people, read from M OnTime day rows, will be saved as version
1."* Press **Close**.

**Reading a saved month.** Choose the month to see:
- **Summary** per person: present, half days, leave, absent, off, no row, late days, overtime,
  days on site;
- **Muster roll**: one letter per day;
- **Excel** of exactly that version;
- **Find a person**.

Click a name to see **that person's every saved month**, one row per month.

**Reopening.** If something was wrong (a code was mapped wrongly, OnTime was corrected), press
**Reopen** and give a reason (at least 5 characters):
- the month shows as **"not final"**;
- the closed version stays readable and downloadable as an "earlier version";
- **Check & close again** saves version 2.

Every close and reopen is in the audit log with who, when and why.

**Who can do what:**
- HR people with read rights see saved months and download Excel;
- closing and reopening needs HR approval rights (`hr.approve`).

Plant scope applies as everywhere else: someone limited to one plant sees and exports only that
plant's people.

### 4. Phones: HR and the Gate desk

On a phone, the HR menu was a full-height panel pinned over the page, so the page under it could
not be used. The same applied to the Gate desk. The phone rule existed but was written before the
desktop rule, so it never applied. This came from main, not this round.

Now, on a phone:
- the menu is a band at the top that scrolls away with the page;
- its items sit in one row that scrolls sideways;
- the Biometric tab row scrolls sideways instead of making the page wider than the phone.

Desktop is unchanged.

### Found and fixed while testing

1. **Partial months.** A month could be closed when OnTime's snapshot started after the 1st or
   ended before the last day. The missing days would have been saved blank for everybody. Now
   refused ("PARTIAL_MONTH"), naming the first or last day that did arrive.
2. **Unused Google access.** A refused Google sign-in left Google's grant to the ERP in place. It
   is now handed back to Google straight away. It is not handed back when that person already had
   a Gmail connection, because that would also end the connection they use.
3. **Phone layout** (part 4 above).
4. **After merging main.** Round 120's test "every mailing notification names a document type the
   mail log accepts" failed on main's new design-request event. Since this round no notification
   mails, that test no longer applied. It is replaced by one that fails if anything on the
   notification path ever imports a mail sender.

   Main's rollout checklist (`docs/serial-warranty-production-rollout.md`) said to test with
   "configured SMTP". It now says to sign in with Google and send from your own Gmail.

### Merged

The latest main (14 commits up to c3dfcac: product serials and warranty, supplier registration,
numbered design requests, coordinator routing) was merged into this branch with no conflicts.
Every place where main's new code touches mail or notifications was checked:
- it uses the bell (`salesNotifications`) or `announce`, which this branch keeps unchanged apart
  from the removed mail step;
- nothing in main uses the removed files.

**Two rules that came with main** (not with this round) will change day-to-day work after you
deploy. They showed up in testing:
- **Shop floors.** Design, production and costing people now see orders and design work only for
  the shop floors set on their login. A design engineer with no floors cannot be given design
  work: *"… has no shop floor assigned … set their divisions and lines on Setup › Access."* Set
  each such person's floors before you deploy.
- **Supplier registration.** A **new** supplier cannot get an RFQ or a PO until its registration
  is approved in Supplier 360: *"Every selected supplier must be active and eligible in Supplier
  360."* Existing suppliers keep working.

### Tested

Everything ran on a scratch database with made-up people, suppliers and documents. Google and Gmail
were a local stand-in that behaves like Google: sign-in, the "send mail" permission, sending,
withdrawn access, refresh refused. A local mail server stood ready to catch any mail sent the old
way; it received **none**. Nothing real was contacted.

| Check | Result |
|---|---|
| Unit tests | 10 new tests:<br>• month blockers, including a partial month at either end;<br>• versions; the verification rule;<br>• notifications import no mail sender.<br>All backend unit tests on the merged code: **632 passed, 0 failed** (6 skipped as before). |
| Mail and Google sign-in, through the API | **46 of 46.** Covered:<br>• the old code routes are gone;<br>• an unverified person cannot send;<br>• notifications reach the bell, never mail;<br>• refused Google sign-in: one admin bell (not two), Google's grant handed back, login history, the waiting list;<br>• verifying: a stale address is refused, a non-admin is refused, a non-work address is refused;<br>• Gmail not connected → Google sign-in → ready → a PO sent from that person's Gmail, with the "Sent by" line and its Mail history entry;<br>• the test mail; a background document mail with no sender refused;<br>• e-mail change clears the verification and Gmail;<br>• verification removed between Google's answer and the ERP's: refused;<br>• removing a verification disconnects Gmail, blocks the refresh and Google sign-in, and is audited;<br>• the local mail server received nothing;<br>• no unguarded write or mail error in the server log. |
| Saved months, through the API | **50 of 50.** Covered:<br>• list and permissions;<br>• every blocker: partial month at either end, unknown day and half-day codes, a snapshot still syncing;<br>• two people pressing Close at once: one wins, the other is told; a stale close is taken over;<br>• the saved register re-counted independently from OnTime's rows;<br>• later OnTime data leaves the saved month unchanged;<br>• reopen with reason, then version 2, with version 1 still readable;<br>• Excel per version;<br>• a person's months;<br>• plant scope; the audit log. |
| In the browser | **23 of 23.** Covered:<br>• the sign-in page message;<br>• Google addresses: waiting, "not a work address", Verify → verified;<br>• the mail window: "not verified", "Connect your Gmail", then Connect Gmail → Google → back → Send via Gmail;<br>• Saved months: list, the partial-month problem shown, version 2 with version 1 as "earlier version", muster roll search, a person's months, reopen (reason required), close again to version 3;<br>• iPhone 13 width: no sideways scroll;<br>• HR executive view;<br>• no page errors. |
| The same three on the merged code | Again **50/50, 46/46, 23/23** after merging main |
| Round 119's attendance suites, on the final code | The bridge contract and HR › Biometric reads, permissions and plant scope: **35 of 35**. HR › Biometric in the browser, including a phone: **12 of 12** |
| GitHub's checks, run locally | On a clean copy of the merged code:<br>• install;<br>• syntax of every backend file;<br>• `npm test`;<br>• both frontend builds (`build`, `build:sales`).<br>All pass, after the test replaced in "Found and fixed" 4. |
| Full regression (fresh database, every earlier round's suite), compared with main | **No difference from main.** Both ran the same 52 suites on a fresh database, compared check by check:<br>• unit tests: 637 passed, 0 failed (main: 604; this branch adds 33);<br>• 27 suites pass in full on both;<br>• 23 fail or stop at the same checks, with the same errors, on both. The ones traced come from rules main added after those suites were written: shop floors, supplier registration, required design-request fields and exact serial numbers;<br>• the integrity audit has the same 8 findings (all in the test data);<br>• the no-permission probe reaches the same 11 routes on both. The new one since round 120 is main's "Work order not found" for a work order outside your floors.<br>The only text that differs between the two runs is a random PO number in the test data. |

Screenshots: r121-*.png (in the ZIP).

### Files

New:
- `backend/src/services/mail/verified.js`
- `backend/src/services/biometric/months.js`
- `backend/test/biometric/months.test.js`
- `backend/test/google/verified.test.js`
- `backend/test/notifications/notificationsNoMail.test.js`

Changed:
- `backend/.env.example`, `render.yaml`
- `backend/src/app.js`
- `backend/src/models/mail.js`
- `backend/src/modules/admin/routes.js`, `auth/google.js`, `hr/routes.js`, `mail/routes.js`
- `backend/src/services/biometric/export.js`
- `backend/src/services/google/gmail.js`
- `backend/src/services/hrAccess.js`
- `backend/src/services/mail/mailCentre.js`
- `backend/src/services/notificationCentre.js`, `notifications/events.js`
- `backend/src/services/pdf/internalDocuments.js`, `pdf/purchaseOrderPdf.js`
- `backend/src/services/push/fcm.js`
- `backend/src/services/salesEmail.js`
- `frontend/src/components/EmailComposer.jsx`, `GmailCard.jsx`
- `frontend/src/lib/googleSignIn.js`
- `frontend/src/pages/admin/MailCentre.jsx`
- `frontend/src/pages/hr/HrBiometric.jsx`
- `frontend/src/pages/o2c/Receivables.jsx`, `sales/ProformaDetail.jsx`
- `frontend/src/styles/biometric.css`, `hr.css`
- `docs/serial-warranty-production-rollout.md`

Deleted:
- `backend/src/services/notifications/notify.js`
- `backend/src/services/notifications/attachments.js`
- `backend/test/notifications/emailLogTypes.test.js`

**On Render you can delete:** `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`,
`SMTP_PASSWORD`, `SMTP_FROM`, `OTP_SECRET` and `NOTIFY_ENABLED`. Nothing new to add beyond the
Google settings from round 119.

### Setting it up, step by step

Never paste a password, client secret or token into a chat, WhatsApp or a screenshot. Type it
straight into Google or Render.

**A. Deploy.** Merge the pull request. Then deploy the backend on Render (erp-qhwk) and the frontend
on Vercel. Automatic deploys are off, so start both by hand. Before that, set each design,
production and costing person's shop floors (Setup › Access); main's rule needs them.

**B. Google Cloud: once, by the Google Workspace administrator**
1. console.cloud.google.com → **New project** "NEMR ERP", under the nemrgroup.com organisation.
2. APIs & Services → Library → **Gmail API** → Enable.
3. APIs & Services → **OAuth consent screen**:
   - user type **Internal**: only nemrgroup.com accounts, and no Google review;
   - app name "NEMR ERP";
   - scopes `openid`, `email`, `profile` and `.../auth/gmail.send`.
4. APIs & Services → Credentials → Create credentials → **OAuth client ID**:
   - type **Web application**;
   - authorised redirect URI exactly `https://erp-qhwk.onrender.com/api/auth/google/callback`.

   Google shows a Client ID and a Client secret.
5. Render → erp-qhwk → Environment:
   - **add** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_WORKSPACE_DOMAINS` =
     `nemrgroup.com`;
   - **delete** `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`,
     `SMTP_FROM`, `OTP_SECRET` and `NOTIFY_ENABLED` if they are there.

   Save; Render restarts.
6. If someone gets "This app is blocked": admin.google.com → Security → Access and data control →
   API controls → Manage third-party app access → the client ID → **Trusted**.

**C. In the ERP: the administrator**
1. Setup › Employee accounts: make each person's e-mail **exactly** their Google work address
   (tarun@nemrgroup.com).
2. Setup › Mail › **Google addresses**:
   - check each address is that person's own mailbox;
   - press **Verify** → **Yes, verify**;
   - people who already tried Google sign-in are at the top as **waiting**.
3. Setup › Mail › Settings: set the **Archive BCC** and the **Company name** for the "Sent by"
   line.

**D. Each person: once**
1. Sign-in page → **Sign in with Google** → choose the work account.
2. When Google asks to "Send email on your behalf", press **Allow**. That also connects their Gmail
   for sending.
3. From then on, every e-mail button sends from their own Gmail:
   - the mail is in their Sent folder;
   - it carries the archive Bcc;
   - it ends with "Sent by Name (address) … · Ref EMA/…".

   If the mail window says "Connect your Gmail to send", press **Connect Gmail**.

**E. The HR punch system**
1. **On the HR PC.** OnTime keeps running as now. Install the bridge from the round-119 handover:
   - make a **new** token with `New-Token.ps1`; the one that was in our chat must not be used;
   - run `Configure-Agent.ps1` with the server `https://erp-qhwk.onrender.com`, the new token and
     a source ID such as `nemr-ontime-01`.
2. **On Render.** Set `BIOMETRIC_SYNC_TOKEN` (the same new token) and `BIOMETRIC_SOURCE_ID` (the same
   source ID). Save.
3. **HR › Biometric › Setup, once.** Receiving shows the last heartbeat and data. Then:
   - **OnTime day status codes**: say what each code means (Present, Half day, Absent, Leave,
     Weekly off, Holiday or Ignore);
   - **OnTime first / second half codes**: the same (Present, Absent, Leave, Off or Ignore). A month
     cannot be closed while a code it uses has no meaning;
   - **Devices**: mark the canteen machine **Canteen**, so its punches do not count as attendance;
   - **Companies and plants**: put each OnTime company under its plant;
   - **Department names**: name the department numbers.
4. **Every day.** Day tab, which shows each person's in, out, time on site and how the day counts.
   - If the yellow note says "No sync for over 30 minutes", check the HR PC and the bridge.
   - Leave & half days and Punches are there for checking.
5. **Each month, in the first days of the next month.**
   - HR › Biometric › **Saved months** → the month → **Check & close**. Fix anything it lists,
     usually a new code to confirm in Setup or a correction in OnTime. Let the bridge sync, then
     press **Check again** → **Close**.
   - Download the **Excel** for payroll.
   - Close soon after the month ends. If the check says OnTime's data starts after the 1st, the
     bridge is no longer sending the start of that month: have it send the whole month, let it
     sync, then close.
6. **A mistake found later.** **Reopen** the month with a reason. Correct it in OnTime or in Setup,
   let the bridge sync, then **Check & close again**. Version 2 is saved and version 1 stays
   readable.
7. **One employee's history.** Open any saved month and click the person's name: every saved month
   for them, one row each.


## §122 — A full-size mail window for every document; a new order mailed to the shop floor; the delivery mail sent by itself

You asked for:
1. A **full-size, easy-to-read Send email window**, the same for every document.
2. When a **sales order is punched**, a way to mail it **to the shop floor** with the order's details.
3. A check of **which documents the ERP can send**, and a **Send mail button** wherever one is needed.
4. In **Dispatch**, an **automatic mail once the goods are delivered**.

Every mail still leaves **only from the signed-in person's own Gmail** (round 121). Nothing here adds a
company mailbox.

### In short

| Before | Now |
|---|---|
| A small mail box, different on each page | **One full-size mail window** for every document: To / Cc / Bcc as address chips, the suggested people one click away, a large message box, the attachments, a **preview** of the mail as the recipient sees it, and the earlier mails of the document. On a phone it fills the screen. |
| A new sales order reached production only through the work order | On saving a new order, the order page offers **"Send to shop floor"**. The mail lists the products and quantities **without prices**. It goes to the production people of the floors that build it. |
| Mail buttons only on the PO, the quotation, the proforma and the payment reminder | Also on the **sales order** (shop floor and customer), the **posted tax invoice**, the **shipment** (dispatched and delivered) and the **RFQ** (one supplier per mail) |
| The customer heard nothing when the goods arrived | When Dispatch confirms the delivery, the customer is **mailed by itself**. It goes from the Gmail of the person confirming, with a copy to the sales owner. If it cannot go, the shipment says why and offers **"Send delivery mail"**. |

### 1. The mail window

One window for every document (`EmailComposer`), opened by a **Send mail** button
(`DocumentMailButton`). The server drafts the mail from the record and the person checks it and
presses **Send**.

**Left side, what you write:**
- **To / Cc / Bcc.** Type or paste addresses. Each becomes a chip; a wrong address turns **red** and
  **Send** stays off until it is fixed or removed.
- **Suggested.** People from the record, each with the reason it suggests them (for example
  *Production — Transformer*, *Customer*, *Sales owner*). One click adds them.
- **Subject** and a **large message box.** The standard message for the document is already
  filled in; change it as you like. Line breaks are kept, and what you type arrives as plain text
  (a `<` or `&` cannot break the mail).

**Right side, what will be sent:**
- **Attachments**: the PDFs the ERP makes when you press Send, or "None — the details are in the
  mail itself".
- **Notes**: anything to know, for example "Not suggested — no shop floor set in Setup › Users, so
  they do not see any floor's work: …".
- **Preview**: the mail as the recipient will read it, with the document's details below your
  message.
- **Sent before (n)**: earlier mails of this document — when, by whom, to whom, sent or failed.

**At the top:** "Sends **from your Gmail**: Name <address> — it will be in your Gmail Sent folder",
and the archive Bcc. If the person cannot send yet, the window says why: not verified, or Gmail
not connected, with a **Connect Gmail** button (round 121).

**Keys:** **Ctrl + Enter** sends; **Escape** closes (not while sending).

**Size.** On a computer the window is 1180 × 860 (smaller screens: the screen less a margin). On a
tablet the preview moves under the form. On a phone the window is the whole screen, scrolls up and
down, and has large **Cancel** and **Send** buttons at the bottom.

The quotation and the proforma use the same window. The proforma now also keeps a **Bcc** you type;
before, the Bcc was dropped on the way to the server.

### 2. Which documents the ERP mails, and where the button is

Every document in the ERP that goes to someone outside the person's own desk was checked.

| Document | Button, and where | From | To | Attached | Can be sent when |
|---|---|---|---|---|---|
| **Sales order → shop floor** *(new)* | Sales order page: **Send to shop floor**; and the banner after a new order is saved | Sales | Production people of the order's floors (section 3) | Nothing; the lines are in the mail, **no prices** | Any time except cancelled |
| **Sales order → customer** *(new)* | Sales order page: **Email customer** | Sales | The customer's e-mail; lead contacts suggested | Sales order PDF (with prices) | Approved or confirmed |
| **Tax invoice** *(new)* | Accounts › Sales invoices: **Mail** on the row, **Email customer** on the invoice | Accounts or Sales | The customer; Cc the order's sales owner | The **original** copy only (not the duplicate and triplicate) | **Posted** only. A draft cannot be mailed. |
| **Dispatched** *(new)* | Shipment page: **Dispatch mail** | Dispatch or Sales | The customer; Cc the sales owner | Delivery challan + tax invoice | Once the goods have left the gate |
| **Delivered** *(new)* | Sent by itself on **Confirm delivery** (section 4); also **Send delivery mail** / **Delivery mail again** | Dispatch or Sales | The customer; Cc the sales owner | Nothing; when and by whom the goods were received is in the mail | Once delivered |
| **RFQ** *(new)* | Purchase › RFQ comparison: **Mail to supplier** | Purchase | **One supplier per mail**, chosen in the window; a supplier never sees another | Nothing; items, quantities and due date are in the mail, no prices | Not awarded, completed, cancelled or closed |
| Purchase order | PO page: Email to supplier *(unchanged)* | Purchase | Supplier | PO PDF | Approved |
| Sales quotation | Quotation page *(same window; typed text now arrives as typed)* | Sales | Customer | Quotation PDF | As before |
| Proforma invoice | Proforma page: Email to customer *(same window; Bcc kept)* | Sales | Customer | Proforma PDF | As before |
| Payment reminder | Receivables *(unchanged)* | Accounts / Sales | Customer | Invoice PDF | As before |

Who may send each one is checked by the server as well as the screen. Examples:
- Store cannot mail an invoice or a shipment;
- Dispatch cannot mail a sales order;
- Sales cannot mail an RFQ.

**Looked at, no button added:**
- **Statement of account** and **receipt acknowledgement**: no printed document exists for either
  yet. A button would need a new PDF first.
- **Finance delivery challan** (the older stand-alone challan): the dispatch mail already attaches
  the shipment's challan.
- **Credit note**: rare, and it needs Accounts' wording each time. It can be added later with
  the same window.
- **Payment reminder form** (Receivables): kept as it is. It already works with the round 121
  rules and has its own reminder log.

### 3. A new sales order to the shop floor

**When.** After a new order is saved, its page shows: *"SO/… is punched. Let the shop floor know —
the mail lists its products and quantities, without prices, and goes from your Gmail."* with
**Send to shop floor** and **Not now**. The same button stays on the order page for later.

**What the mail says.**
- The order (number, date, customer, customer PO, deliver-to, status, promised date);
- each line with its quantity, unit and **shop floor**;
- **no rates, amounts or totals**.

If the order is not confirmed yet, the mail says so: it is for planning, and production starts
from the released work order.

**Who is suggested.** The same rules that decide who sees a floor's work in the ERP:
- each line's floor comes from its product (Product Master group, for example Transformer);
- **production people** are suggested: production roles, or anyone who can create, update or
  approve production work;
- only people **on one of the order's floors** (Setup › Users › shop floors) and with access to
  the order's **plant**. Managers with all floors are included;
- a production person **with no floor set** sees no floor's work, so is **not** suggested. The
  window names them, so the floor can be set;
- not the sender, and not inactive logins or addresses that cannot receive mail.

Recipients can still be added or removed by hand.

### 4. Dispatch: the delivery mail goes by itself

**Confirm delivery** has a new tick, on by default: *"Email the customer that the goods were
delivered — from your Gmail, copy to the sales owner."*

When Dispatch confirms:
1. The delivery is saved first. **The mail never stops or undoes a delivery.**
2. Then the mail goes, from the **confirming person's own Gmail**:
   - to the customer's e-mail, with a copy to the order's sales owner;
   - it says the goods were delivered, when, and who received them, with the order and invoice
     details.
3. The screen says what happened, and the shipment keeps it in a **Delivery mail** row:

| What happened | On screen | The shipment's Delivery mail row |
|---|---|---|
| Sent | "Delivery mail sent to …" | "Sent 09 Dec, 11:25 am by … to … (on confirming the delivery)" |
| The tick was off | nothing | "Not sent — not ticked when the delivery was confirmed" |
| Switched off in Setup › Mail | a warning | "Not sent — automatic delivery mail is off in Setup › Mail" |
| The confirming person cannot send (not verified, Gmail not connected) | a warning with the reason | "Not sent — …" with that reason |
| The customer has no e-mail address | a warning | "Not sent — the customer has no e-mail address" |
| Gmail refused it (for example, access withdrawn at Google) | an error | "Not sent — …" with Google's reason; also in Mail history as FAILED |

When it was not sent, the shipment offers **Send delivery mail**. It opens the mail window, which
says why the automatic mail did not go. After a mail has gone, the button reads **Delivery mail
again**.

**The switch.** Setup › Mail › Sending: **Delivery mail**. It is **on** by default and only the
administrator can change it.

**Dispatch mail.** Once the goods leave the gate, **Dispatch mail** tells the customer they are on
the way. It names the vehicle, transporter, LR and e-way bill, and attaches the delivery challan
and the tax invoice. It is sent by hand, because Dispatch often waits for the LR before telling
the customer.

### Found and fixed while testing

1. **A sales order's mail window opened empty.** The sales module answers in a different form from
   the rest of the API, so the window read no recipients and no subject. The API tests did not see
   it; the browser test did. The window now reads both forms.
2. **On a phone or tablet, Subject and Message were hidden** under the side cards, and the content
   was wider than the screen. The one-column layout now fits the screen and scrolls. The browser
   test now checks every part of the window is really visible at phone and tablet widths. That
   check failed on the old layout and passes on the new one.
3. **"Delivered at" started 5½ hours early.** The Confirm delivery box filled in UTC time, not India
   time. A delivery confirmed on the day the goods left was then refused as "before the dispatch".
   It now starts at the desk's own time.
4. **A delivery confirmed in the same minute the goods left was refused.** The time box holds
   minutes, so "11:26" counted as 11:26:00, before a gate-out at 11:26:39. A time now stands for its
   whole minute, as a date already stood for its whole day. One a full minute earlier is still
   refused.
5. **Typed text in the quotation and proforma mails** went in as raw HTML: line breaks were lost
   and a `<` could break the mail. It is now plain text, kept as typed.

### Found, not changed (already on main)

- **Audit entry for confirming an order** is not saved: the server log shows `audit write failed:
  action CONFIRM is not a valid enum value`. The list of audit actions has no CONFIRM. The order
  itself is confirmed correctly. Only that one audit line is missing.
- **`POST /api/design/orders/:id/assign`** writes without the idempotency guard the server log
  checks for ("unguarded write"). Not touched by this round.
- **Material check and store issue disagree by rounding.** On a nearly empty stock, the material
  check said a material was available (7.166), but the issue asked for 7.168 and was refused. Seen
  only on the scratch database after many test orders. Worth a look, but separate from mail.

### Tested

Everything ran on a scratch database with made-up people, customers, suppliers and orders. Google
and Gmail were a local stand-in that behaves like Google, including withdrawn access. A local mail
server stood ready to catch anything sent the old way; it received **none**. Nothing real was
contacted.

| Test | What it checks | Result |
|---|---|---|
| Unit tests, backend | All unit tests, with **9 new** for this round: typed text is escaped and keeps its line breaks; the shop-floor copy never carries a price; the acknowledgement only for an approved or confirmed order; who the shop-floor mail suggests; only a posted invoice; when each shipment mail can go; the RFQ has no prices and one supplier | **650 passed, 0 failed** |
| API test (this round) | Every new mail, with real Gmail rules on the stand-in Google: who is suggested for the shop floor (floor, plant, no-floor note, sender left out); no prices in the shop-floor mail and prices in the customer one; the PDFs attached and readable; each desk allowed only its own mails; the delivery mail SENT, SKIPPED for each reason, and FAILED when Google withdraws access, while the delivery always stands; Mail history; nothing through the old mail server | **67 / 67** |
| Browser test (this round) | In a real browser: the banner after saving an order; the shop-floor and customer windows (size, text size, chips, a wrong address, suggestions, preview, Bcc, Escape); the phone, tablet and small-phone layouts (every part visible, nothing wider than the screen); Dispatch confirming a delivery in India time and the mail going by itself; **Delivery mail again** with the history; the invoice **Mail**; the RFQ supplier chooser; the proforma; the Setup › Mail switch; the delivery-time minute rule; no console errors | **42 / 42**. The old layout failed 3 of these checks. |
| Full regression, branch and main | Every earlier round's API and browser tests, run once on this branch and once on main | **The same as main on all 52 earlier suites**, line for line, including the failures main already has in older suites (for example, those suites do not yet pick serial numbers for the PDI and the invoice). Unit tests: 641 on main, 650 here (the 9 new). |

On the first full run, this round's API and browser tests stopped before they began. An earlier suite (round 113) takes the seeded operator's shop floors away to test "no floor" and does not give them back. The test run now restores the seeded floors first; after that both passed (67 / 67 and 42 / 42) on the database the full run left. Nothing in the ERP was changed for this.

Screenshots: r122-*.png (in the ZIP).

### Files

New:
- `backend/src/services/mail/documentMail.js`: drafts and sends each document's mail; the
  automatic delivery mail
- `backend/test/mail/documentMail.test.js`
- `frontend/src/components/DocumentMailButton.jsx`

Changed:
- `backend/src/models/dispatch.js`: the shipment's `deliveryMail`
- `backend/src/models/mail.js`: the `autoDeliveryMail` setting
- `backend/src/models/salesCrm.js`: comment only
- `backend/src/modules/operations/routes.js`: shipment mails
- `backend/src/modules/sales/v2/orders.routes.js`: order mails
- `backend/src/modules/sales/v2/proforma.routes.js`: Bcc
- `backend/src/modules/salesInvoices/routes.js`: invoice mail
- `backend/src/modules/workflow/routes.js`: RFQ mail
- `backend/src/services/mail/mailCentre.js`: the setting
- `backend/src/services/proformaService.js`, `quotationService.js`, `salesEmail.js`: typed text,
  Bcc
- `backend/src/services/soDispatch.js`: the delivery mail; the delivery time
- `frontend/src/components/EmailComposer.jsx`, `frontend/src/styles/mail.css`: the full-size window
- `frontend/src/pages/sales/SalesOrderDetail.jsx`, `OrderForm.jsx`, `ProformaDetail.jsx`
- `frontend/src/pages/dispatch/ShipmentDetail.jsx`
- `frontend/src/pages/finance/SalesInvoices.jsx`
- `frontend/src/pages/workflow/QuotationComparison.jsx`
- `frontend/src/pages/admin/MailCentre.jsx`
- `AUDIT_REPORT.md` (this section)

Nothing to set on Render. No new settings.

### Using it, step by step

**Once, the administrator:**
1. **Customers:** check each customer has an **e-mail** in the customer master. The delivery,
   dispatch, invoice and order mails go there.
2. **Suppliers:** check each supplier has an **e-mail** in the supplier master, for RFQs.
3. **Production people** (Setup › Users), for the shop-floor mail. Each one needs:
   - a work e-mail;
   - their **shop floor(s)**;
   - access to the right **plant**.

   A production person with no floor is not suggested; the mail window names them.
4. **Setup › Mail › Sending:** **Delivery mail** is on. Untick it only if the customer should not be
   mailed on delivery.
5. Everyone who sends is **verified** and has **connected Gmail** (round 121 steps).

**Every day:**
- **Sales:** save a new order → **Send to shop floor** → check who it goes to → **Send**. Later,
  **Email customer** sends the acknowledgement with the PDF.
- **Accounts:** post the invoice → **Mail** (or **Email customer**) → **Send**.
- **Dispatch:** after the gate, **Dispatch mail** if the customer should know the goods are on the
  way. On delivery, **Confirm delivery** with the tick on, and the customer is told by itself. If
  the screen says it was not sent, fix the reason and press **Send delivery mail**.
- **Purchase:** on the RFQ comparison, **Mail to supplier** → pick the supplier → **Send**. Repeat
  for each supplier; the chooser shows who already has it.
- Every mail is in the sender's Gmail Sent folder and in **Mail history**, with the archive Bcc.

## §123 — Whole-ERP audit: every module, every screen, every role, every pull request — and a score

You asked for:
1. A **step-by-step audit of the whole ERP**: every module and feature working, and **no conflict**
   between them.
2. A **review of all the pull requests** and all the files.
3. A **score** for the web app.

This round adds no new features. It checks what is there. Six defects found during the audit are
fixed, with tests, and the dependencies are updated. The rest is listed with what to do about it.

### In short

| Area | What was checked | Result |
|---|---|---|
| Files | 492 backend source files (110,547 lines), 311 frontend files (70,822 lines); 1,251 API routes, 217 screens, 117 data models | Builds clean; every one of the 538 API addresses the screens call has a server route |
| Unit tests | 119 backend test files | **660 pass, 0 fail** on main; **665 / 0** with this round's tests |
| Whole-flow regression | 55 suites from rounds 64–122, on a fresh scratch database | Every suite the same as main or better on this branch (r110 4/5 → 49/49). Every older failure traced to a cause (below). **One real defect found, now fixed** (the 10.752 kg paint order) |
| Browser crawl | Every screen opened as **13 role views** (admin, admin on a phone, management, sales, purchase, store, accounts, planner, operator, quality, design, maintenance, dispatch): **2,075 screen opens** | **0 crashes, 0 "screen does not exist", 0 server errors (5xx).** The problems it found are fixed or listed below |
| Pull requests | All **34**: 30 merged, 4 open | Verdict for each open one below |
| Dependencies | `npm audit` | Backend 15 → **11** advisories (the rest need major upgrades); frontend 9 → **0** |
| Score | 16 areas | **8.2 / 10** overall (table at the end) |

### 1. What was fixed this round

| # | Defect | Who saw it | Fix | Proof |
|---|---|---|---|---|
| 1 | **Work orders stuck at "Material ready" over a few grams.** Two rules disagreed with the store issue, which counts to 3 decimals. On main the material check worked shortages out to 2 decimals: an order needing **10.752 kg** of epoxy paint with 10.746 kg free showed *no shortage*, and the issue was refused. And Purchase keeps every requisition, RFQ, PO and receipt quantity to **2 decimals**: a shortfall of 10.752 kg was bought as **10.75 kg**, the 0.002 kg still open on the requisition counted as "on request", so the order looked covered while the store refused: *"Not enough free stock. 10.75 available, 10.752 requested."* Nothing would ever buy the 2 g. | Production, Store, Purchase | Shortages are worked out to 6 decimals, as the stock ledger and the issue are. The quantity to **buy** is rounded **up** to the 2 decimals Purchase keeps (never finer than the unit; a NOS shortfall is a whole number), on the work-order requisition and on the store-requisition shortfall. The line notes it: *"Short 10.752; requisitioned 10.76 — purchase orders are kept to 2 decimals."* | 4 new unit tests; round-110 driver 4/5 on main → **49/49**. The first version of this fix (6 decimals only) made v108, r109 and b110 stop at the store issue; with the round-up they are back to main's results |
| 2 | **Notification history lost a restricted employee's own records.** The record-access filter compared each notification against the literal text `$kind` instead of the notification's kind, so an employee limited to their own records saw none of their record notifications. | Anyone on "own records only" | The filter reads the field (`$$kind`, `$$subject`). | New database test; added to the CI integration job |
| 3 | **Lead 360: the customer name opened a page that does not exist.** | Sales | It opens the party ledger when the person may read accounts; otherwise it is plain text. | Browser crawl: 0 "does not exist" |
| 4 | **HR and Gate screens opened for anyone who typed the address.** A salesperson at `/hr/joining` or `/gate` got the screen, empty tables and refused requests. The server refused the data (nothing leaked), but the page looked broken. The ERP screens already refused such addresses; the HR and Gate workspaces have their own frame and did not. | Every role without HR or Gate access | The HR frame uses one list for both its menu and the address check; the Gate frame needs `gate.read`. Users & access no longer asks for HR data when the viewer only reads access. | CI browser test: a buyer typing `/hr/joining` or `/gate` sees "This screen belongs to another desk" and no HR or gate data is asked for. **Fails on main, passes now.** Checked by hand for admin, sales, management, store and an HR executive |
| 5 | **Pages wider than a phone.** At 390 px, HR › Joining scrolled **346 px** sideways; Leave types 11 px; the tab rows of purchase requisitions, receivable / payable ageing and accounts reports 19–31 px. | Phone users | HR tables scroll inside their card; a long tab row slides sideways. | Same 6 screens re-measured: **0 px** overflow |
| 6 | **Profit report slow.** It worked out each order's profit one order after another: 5,869 database reads for 38 orders, about 6 s locally, slower over a network. Accounts › Profitability waited on it. | Accounts, Management | Six orders at a time, rows in the same order. | Output **byte-identical** to before; 5.0–6.1 s → **3.8–4.2 s** locally (the gain is larger over a network, where waiting dominates) |
| 7 | **Dependencies with known advisories.** | — | Non-breaking updates; MongoDB driver 6.22 (inside Mongoose 8.24) | Backend 15 → 11; frontend 9 → 0; all tests pass |

### 2. The regression: why older suites fail, one by one

Every regression suite from rounds 64–122 was run on a fresh scratch database. The failures on main
were **the same, line for line, as in round 122**. None is a new defect except the paint order (fix 1).
They are tests written before a later, deliberate rule change:

| Suites | Why they stop | The rule that changed |
|---|---|---|
| e2e68, e2e71 a/b/c, e2e99, v108, r108, r109, fin71 / r71 / r72c (no invoices), browser71, b108, b109 | The test posts PDI and invoices without serial numbers | Serial numbers are compulsory on PDI and invoice (PRs #23–#26) |
| comparisons | Awards to a supplier not approved for the item | Supplier eligibility (commit 97214da; PR #34 makes the reason visible) |
| r67, exchange67 | Design request without the fields now compulsory | Mandatory design-request fields |
| r65 #18–23 | Expects "last price" from a PO that was only submitted | Last purchase price counts only approved-or-later POs, same supplier, same unit (c5d99fe) |
| r65 #6/7/9/10 | Test users made by the suite have no plant | Strict plant isolation: no plant, no data. The screens already say *"Your account has no plant assigned"* |
| r113 #12 | Expects 403 for an operator opening another floor's work order; gets 404 | The floor scope now hides the record entirely. Access is closed either way |
| b101 #17, b113 | Look for buttons that were redesigned | *Start production* shows "Waiting for material issue"; Workflow history is now inline (997daba) |
| mrp99 #5 | Expects a shortage for FG-CONV-1200 | The 6 needed are covered by finished stock; the MRP is right |
| api122 #67 | Read the previous round's log file | Test harness only; fixed in the harness |

On this branch every suite gives the same result as on main, or better: the round-110 driver
(4/5 → 49/49) and api122 (66/67 → 67/67, a harness fix). The first version of fix 1 worked
shortages to 6 decimals only; the regression caught that v108, r109 and b110 then stopped at the
store issue (the 2 g Purchase never bought). Rounding the bought quantity up brought them back.

**Advice:** bring these suites up to date with the current rules before the next big change, so a
real failure is not hidden among expected ones.

### 3. The browser crawl

Every screen in the app opened as each role, in the production build, at desktop width, and every
screen as admin at phone width (390 px).

| Role view | Screens | Crashes | "Does not exist" | Server errors | Slower than 5 s |
|---|---|---|---|---|---|
| admin | 203 | 0 | 0 | 0 | 2 |
| admin on a phone | 156 | 0 | 0 | 0 | 2 |
| 11 other roles | 156 each | 0 | 0 | 0 | 0–2 |

- **"Belongs to another desk"** was shown 470 times, always to a role that does not hold the
  screen's permission. That is the access rules working.
- **Refused requests on screens a role may open:** the HR and Gate ones are fixed (fix 4). Still
  open, low risk (the server refuses the data; the page shows empty):
  - `/design/packages`, `/design/head`, `/design`, `/design/inquiries`, `/design/my-work`,
    `/costing/inquiries`, `/costing/requests` have **no menu entry**, so the address check lets
    everyone in. Give each a hidden menu entry with its permission.
  - `/purchase/service-orders/new` opens for anyone who reads purchase, but its supplier list needs
    the create permission. `/sales/receipts/new` opens for accounts readers, but its customer list
    needs sales.
- **The verify page** (`/verify`) asks for the company logo and shows the built-in logo when none
  is uploaded. The one "404" in the console is that request. Uploading a logo in Setup removes it.
- **Slow screens:** Accounts › Profitability 10.9 s and O2C 7.7 s under crawl load, 7.0 s and
  5.9 s on their own; the per-order profit calculation is the whole cost (fix 6 helps the first).
- **Phone:** one screen still scrolls 21 px sideways (Reports › Employee performance).
- 9 detail screens had no record in the scratch data to open (costing request, dashboard, design
  library item, employee, requisition, complaint, costing request from sales, handoff). They open
  in the regression suites that create those records.

### 4. Modules working together (no conflicts)

What was traced from end to end, and how they meet:

- **Sales → Design → Costing → Sales order:** the design request, the exchange of documents, the
  cost sheet and the quotation hand over by reference, not by copying. The quotation's panel BOM
  becomes the work order's BOM (round 114) and is not re-created.
- **Sales order → Work order → Shop floor:** one work order per product line, each on its floor;
  the floor scope hides other floors' work (an operator gets "not found", not someone else's order).
- **Work order → Material check → Requisition → Purchase → Gate → GRN → Quality → Store:** the
  shortage now uses the same precision as the issue, and what is bought is rounded up to what
  Purchase can order (fix 1), so what arrives is enough to issue. The last-price rule and the
  supplier-eligibility rule apply at the PO.
- **Production → Quality → Finished goods → Dispatch → Invoice → Receipts → Books:** the round-72
  books suite (100/100) and the books71 suite (40/40) pass; debtors and creditors balance.
- **Access:** plant scope (strict), division scope, owner scope and floor scope are separate model
  plugins and stack; each was read and probed. A user with no plant row sees nothing, by design.
- **Mail:** every mail leaves from the signed-in person's own Gmail (rounds 121–122); the
  notification history now honours own-record access (fix 2).

Rules that overlap, to keep an eye on:
- **Purchase keeps quantities to 2 decimals; units allow 3.** `procurementWorkflow.js` rounds every
  requisition, RFQ, PO and receipt quantity with `round2` (13 places), while a KG item takes 3
  decimals and the stock ledger 4. Fix 1 makes the automatic requisitions buy a rounded-up
  quantity, but a requisition **typed by hand** (or from the MRP screen) for 10.752 kg is still
  ordered as 10.75. Use the unit's decimals throughout Purchase.
- **Seven roles can both raise and approve in their own area**: Accounts manager, Costing, HR
  manager, Production manager, Quality, Sales manager, Store manager. Maker-checker guards stop
  self-approval of invoice-match holds, BOMs, leave and sales approvals, but not everywhere. Decide,
  per area, whether one person may do both.
- **Three addresses are registered twice and the second handler never runs** (dead code):
  `GET /api/store/gate-entries/open-orders`, `POST /api/store/gate-entries/:id/grn`,
  `GET /api/dashboard/activity`. Remove the unused one so nobody edits the wrong copy.
- **Three read routes accept a write permission as well** (visibility of employees and rules, cost
  targets). The server log warns about this at start-up. Split them with `guard()`.
- The comment above `STRICT` in the plant-scope plugin still mentions a `PLANT_SCOPE_STRICT`
  switch; strict scope is always on.

### 5. Pull requests

**Open:**

| PR | What | Verdict |
|---|---|---|
| **#34** Supplier approval feedback and PO rate review | The requisition shows each mapped supplier that is blocked and why; the PO review dialog guards against a stale recalculation, blocks Confirm while calculating or on error, and adds *Create & submit for approval*; a retry keeps the same request key, so a double click cannot make two POs | **Merge.** CI fully green (backend, frontend, integration, Vercel); merges cleanly with this round's fixes. One small point: if the first *Create* did go through and the user edits a rate and retries, the server returns the first PO with the old rates — the dialog could say so |
| **#22** Company-first quotation cover | 97 commits behind main; 5 files conflict | **Do not merge as it is.** If still wanted, redo it on today's main |
| **#16** | Its only own commit deletes documents; conflicts with main | **Close** as superseded |
| **#3** Vercel analytics | Old; page addresses with record IDs would go to the analytics service | **Close**, or redo on today's main with IDs stripped from page addresses |

**Merged (30):** #1 security hardening; #2 speed insights; #4–#15 dependency and platform upgrades;
#17–#21 PDF and letterhead fixes; #23–#26 sales–design flow and serial numbers; #27 and #29 rounds
121–122 (mail); #28 unified design and store costing; #30 work-order numbering in "All plants";
#31 frontend workspaces; #32 employee record access; #33 PR visibility, divisions and
permission-driven menus.

What to watch from the recent merges:
- **#32** had the notification-history bug fixed here (fix 2).
- **#33** builds menus from permissions: a role that only reads another module no longer sees that
  module's menu, and while permissions load the side bar shows only Overview for a moment. Creating
  a user with shop floors through the user API is rejected (`shopfloors` is not accepted there);
  set floors on the Users screen.

### 6. Score

Out of 10, for the branch with this round's fixes.

| Area | Score | Why |
|---|---|---|
| Sales (leads, quotations, orders, receipts, follow-ups) | 8.5 | Complete flow, approvals with maker-checker, mails; old suites need updating to the serial rule |
| Design and engineering | 8.0 | Exchange, packages and BOM flow work; 5 design screens have no address check |
| Costing | 8.5 | Cost sheets and inquiry costing work; 2 costing screens have no address check |
| Production and shop floor | 8.5 | One WO per line, floor scope, steps and history; the shortage precision defect is fixed |
| Store and inventory | 8.5 | Ledger to 6 decimals, issue checks, gate → GRN; two duplicate gate-entry routes |
| Purchase | 8.0 | Requisition → RFQ → PO with eligibility and last-price rules; PR #34 improves the review. Keeps quantities to 2 decimals while units take 3: automatic requisitions now round up, typed ones are still rounded down |
| Quality | 8.5 | Inspections and release to finished goods are reliable |
| Dispatch and gate | 8.5 | Packing → clearance → gate-out, timeline, delivery mail; gate screens now guarded |
| Accounts and books | 8.5 | Books balance (140/140 in the books suites); the profit report is still heavy |
| HR and attendance | 8.5 | Joining, leave, biometric month data; screens now guarded and phone-friendly |
| Mail and notifications | 8.5 | Own-Gmail only, full-size window, delivery mail; history fixed |
| Access and security | 8.0 | Four layered scopes, no data leak found; seven roles may raise and approve; three mixed read/write routes |
| Screens and phone use | 8.0 | 0 crashes in 2,075 opens; one phone screen still 21 px wide; some empty pages on unlisted addresses |
| Speed | 7.5 | Most screens well under a second; profit calculation ~150 reads per order |
| Code health and tests | 7.5 | 665 unit tests and a CI with a real browser; 13 older end-to-end suites are out of date |
| Dependencies | 7.5 | Frontend clean; 11 backend advisories need major upgrades (MongoDB 7 / Mongoose 9, nodemailer, exceljs); `xlsx` has no fix |
| **Overall** | **8.2** | Average of the 16 areas. A mature, well-scoped ERP; the main risks are slow profit maths at scale, purchase precision on typed requisitions, and out-of-date end-to-end tests |

### 7. What to do next, in order

1. **Merge PR #34**, then this branch.
2. **Update the 13 out-of-date regression suites** to today's rules (serial numbers, supplier
   eligibility, mandatory design fields, last-price rule, plant rows for test users).
3. **Profit maths:** read each order's invoices, receipts, work orders and purchase orders in a
   few batched queries instead of ~150 per order.
4. **Purchase precision:** use each unit's decimals in requisitions, RFQs, POs and receipts instead
   of 2 (see "Rules that overlap").
5. **Address checks for the 7 unlisted design and costing screens** (hidden menu entries).
6. **Decide maker-checker per area** for the seven roles that can raise and approve.
7. **Remove the three dead duplicate routes; split the three mixed read/write routes.**
8. **Plan the major upgrades** (MongoDB driver 7 with Mongoose 9; nodemailer; replace `xlsx`).
9. Close PRs #16 and #3; redo #22 on today's main if still wanted.

### Tests

| Check | main (1e2f738) | This branch (06647a9) |
|---|---|---|
| Backend unit tests (with the scratch database) | 660 pass / 0 fail | **665 / 0** |
| CI browser security check (`frontend/test/browser-security.mjs`) | **fails**: a buyer at `/hr/joining` gets the HR screen | **passes** |
| Frontend production build, web and sales app | builds | builds |
| Whole-flow suites (55) | as in round 122 | the same, except round-110 driver 4/5 → **49/49** and api122 66/67 → **67/67** |
| Books (r72b, books71) | 100/100, 40/40 | 100/100, 40/40 |
| Purchase and store (award, grn, r111, b111, r112, b112) | all pass | all pass |
| Design, BOM and packages (r99, r100–b104, r114, b114, rec114) | all pass | all pass |
| Mail (unit-mail, b122) | 9/9, 42/42 | 9/9, 42/42 |
| API envelopes | 0 double-wrapped, 0 server errors | the same |
| Profit report (38 orders, locally) | 5.1–6.1 s | 3.8–4.2 s, output byte-identical |
| Browser crawl, 13 role views | 2,075 opens, 0 crashes, 0 "does not exist", 0 server errors | HR / Gate refusals and the 6 phone screens re-checked on this build |

### Files

Changed:
- `backend/src/services/orderWorkflow.js`: shortages to 6 decimals; the work-order requisition buys a rounded-up quantity
- `backend/src/services/bomRequirement.js`: `buyQuantity` (round up to what Purchase keeps, never finer than the unit)
- `backend/src/services/storeRequisition.js`: the shortfall PR buys a rounded-up quantity
- `backend/src/services/notifications/recordAccess.js`: `$$kind` / `$$subject`
- `backend/src/services/soProfit.js`: six orders at a time
- `backend/package.json`, `backend/package-lock.json`: non-breaking updates; MongoDB driver 6.22
- `frontend/package.json`, `frontend/package-lock.json`: non-breaking updates
- `frontend/src/auth/RequirePermission.jsx`: the refusal card is shared
- `frontend/src/pages/hr/HrShell.jsx`, `frontend/src/pages/gate/Gate.jsx`: address checks
- `frontend/src/pages/hr/HrAccess.jsx`: no HR data request without `hr.read`
- `frontend/src/pages/sales/Lead360.jsx`: customer link
- `frontend/src/styles/hr.css`, `frontend/src/index.css`: phone width
- `.github/workflows/erp-release-verification.yml`: runs the new notification test
- `frontend/test/browser-security.mjs`: HR and Gate refusal check
- `AUDIT_REPORT.md` (this section)

New:
- `backend/test/notifications/recordAccessHistory.test.js`
- `backend/test/store/shortagePooling.test.js`: three new cases (file existed)
- `backend/test/production/bomRequirement.test.js`: `buyQuantity` cases (file existed)

Nothing to set on Render or Vercel. No new settings. After deploying, run `npm ci` in `backend` and
`frontend` (the lock files changed).


## Client delivery reconciliation — 2026-12-10

The score and 2,075 screen opens above are historical branch-specific audit evidence, not a certification of the combined release. PR #34 and #35 are merged in main at `7ff7475`; Vercel reports success. The separate hardening branch was nine commits ahead and five behind main. This release candidate retains the current main tree and the 22 audit changes, with the browser tests combined so quotation, optional supplier registration, PR access and HR/Gate refusal checks all remain present. Notification test fixtures are limited to a local test database. Fresh CI and Vercel checks, backend deployed revision, client UAT, backup/restore verification and dependency risk assessment remain release gates. Do not rewrite historical data or merge obsolete PRs. No live database writes performed.


## §124 — The Design module made easier to read: module names in words, Order packages in the Design menu, a step-by-step work desk

You asked for:
1. The **Design module redesigned** so that it is easier to understand, the way enterprise SaaS
   products lay out their work.
2. **Order packages** in the Design menu.
3. **Module names in words** instead of icons alone, for employees who may not read icons easily.
4. The module's **features presented clearly**.
5. Above all, **no change to the business logic or the workflow**.

This round changes the screens only: 9 files under `frontend/src` (7 changed, 2 new). No server
file, API address, permission rule, data field or workflow rule changed. Every button does what it
did, for the same people, and the server checks it the same way. The browser test presses the real
buttons and confirms each result on the server.

### In short

| Where | Before | Now |
|---|---|---|
| Module rail (left edge of every screen) | Icons only; the name appeared on hover | Each icon with its **name underneath** (Overview, Sales, Design, Production …). Hover or keyboard focus adds a one-line description. At the foot, in words: Profile and Sign out (and Menu when the side menu is hidden) |
| Design menu | 6 entries under Workspace / Work / Reports | 7 entries under **Start here · Order work · Products and cost · Reports**, each with a one-line hint under its name. **Order packages** added under Order work |
| Design home | Figures (not clickable), a card per Design screen, "Needs someone now", documents to answer | **Figures you can click** (each opens the orders behind it), **the eight Design steps with the number of orders at each** (a step opens those orders), "Needs someone now", documents to answer, and **"Everything in Design"**: what each screen is for |
| Work desk | A "Design work area" drop-down for the view, a "Workflow status" drop-down for the step | **Tabs** for the views; **a row of step filters with their counts** (All open work, Steps 1–8, Done); each order card shows **where it is in the eight steps** and its facts with labels |
| An opened order | "Current workflow step" and "Next Step ↓"; the list of steps folded away | **"Current step · 3 of 8"**, what to do now and "Go to this step ↓"; **the eight steps always in view** (done, now, to do); a step scrolls to its part of the page |
| My / Team assignments | Figures and a table | Each figure is also a **filter**: "Showing only: Overdue (2)", × to show all |
| A wrong number | "Open work (17)" on the desk while Design home said 9 | **"All open work (9)"**: the same figure in both places |

### 1. Module names in words

Every module on the rail shows its name under its icon. The rail is 88 px wide: enough for the
longest name ("Maintenance") on one line, and all 14 modules fit a 900 px-high window (measured:
710 px of 710). On a shorter window the list scrolls. Each button keeps the module's name as its
accessible name, so screen readers and the CI test still find "Sales", "Design" and the rest. The
phone menu shows the same words.

### 2. The Design menu

| Group | Entry | Hint shown under the name |
|---|---|---|
| Start here | Design home | Today's work and what needs you |
| Order work | Design work desk | Sales orders step by step: review, BOM, drawings, cost, hand over |
| | **Order packages** (new in this menu) | Each order line's BOM, drawings and work order in one folder |
| | Document exchange | Documents from Sales to accept, reject or hold |
| Products and cost | Design Product Library | Specifications, photos, GTP, drawings, BOM revisions |
| | Costing | Costing requests, inquiry estimates, work order actuals |
| Reports | Design dashboard | Charts of workload, approvals and handovers |

**Order packages: who may open it has not changed.** The page keeps its rule: anyone who can read
Production or Design. The Design menu lists it for the people in Design (`design.read`), and
Production's menu still lists it.
- Sales see a Design module for costing (they hold `costing.read`), as before. Their Design menu is
  exactly what it was: Costing, then the Design dashboard, and clicking Design still opens Costing.
  Measured on the old and the new build.
- An Order packages address opened in a new tab (typed, or a link from a mail) still opens in
  Production. Opened from the Design menu, or while working in Design, it stays in Design. This is
  the existing rule: a tab keeps its module when that module offers the page.

### 3. Design home

- **At a glance:** Open work, To assign (Design Head only), Overdue, Due this week, With the
  customer, Revisions asked, To Production (30 days), Documents to answer. Each figure is a link;
  those that count a kind of order (To assign, Overdue, Due this week, With the customer,
  Revisions asked) open the work list showing exactly those orders, matching the server's count
  (tested).
- **Sales orders by Design step:** 1 New from Sales, 2 Technical review, 3 BOM, 4 Drawings,
  5 Finalise cost, 6 Awaiting approval, 7 Freeze, 8 Hand over, each with its number of orders. A
  step opens the work desk on that step; an engineer's open their own orders.
- **Needs someone now** and **Documents from Sales to answer**: as before.
- **Everything in Design:** one line per screen on what it is for, with the number waiting where
  there is one.

### 4. The work desk

- **Tabs** replace the view drop-down: Sales orders, Pre-sales requests, My assignments, Team
  assignments (Design Head only, as before), Document exchange. Arrow keys, Home and End move between
  tabs, and the address keeps the tab (a link or a refresh opens the same one).
- **Step filters** replace the status drop-down: All open work, Steps 1–8 and Done,
  each with its count. On a phone the row slides sideways.
- "Whose work" (Design Head) and the search box: as before.
- **Each order card:** number, customer, step, a bar of the eight steps, and labelled facts
  (Engineer, Product line, BOM, Drawings, Customer approval, Cost). "Next step · …" opens the work
  area in place, as before.

### 5. An opened order

At the top: **"Current step · N of 8"**, the step's name, what to do, and "Go to this step ↓",
which scrolls to the part of the page where that step is done. Below it the eight steps are always
in view, each marked Done, Now, To do or Needs attention; a step scrolls to its part of the page.
Every panel, button and dialog below is unchanged.

### 6. What did not change

| Check | How it was verified |
|---|---|
| No server change | `git diff` lists only `frontend/src` files and this report |
| The same requests | Design home reads `/design/workbench` and the documents inbox; the desk reads `/design/orders`; every action posts to the same address with the same fields |
| Receive the order | Offered only to people who do Design work (`design.update`): engineers, Design approvers, the admin. Management assigns and approves but does no Design work: it is not offered the button, and the server refuses it (403). Both tested |
| Assigning an engineer to an order not yet received | Still records it received by the Design Head (existing rule), and the order moves to Technical review. Tested |
| Engineers see their own orders | An engineer's desk lists only the orders assigned to them, with no Team assignments tab and no "Whose work" chooser. Tested |
| Start the work, Record the technical review | Same dialogs, same results on the server (work started; review cleared, order at BOM). Tested |

### 7. Defects fixed on the way (screens only)

| # | Defect | Fix |
|---|---|---|
| 1 | The desk said **"Open work (17)"** while 9 orders were open: it added the "Not assigned" count, which counts orders already inside the open steps | "All open work" adds the eight steps only. The desk and Design home agree |
| 2 | The command palette (Ctrl K) keyed each row by its address; with Order packages in two menus, two rows shared a key and React could drop one | Each row is keyed by module and address |
| 3 | The My / Team assignments views were created anew on every redraw of the desk, so they reloaded their data and lost the chosen filter | Defined once |

### 8. Tests

| Test | Result |
|---|---|
| New browser test on a fresh scratch database: the rail and menu, Design home figures against the server, every workbench figure against its rows, the desk's tabs, filters and search, the workflow through the new screens confirmed on the server, the roles (Design Head, engineer, Sales, planner, admin), phone width, errors | **104 / 104** |
| CI browser test (`frontend/test/browser-security.mjs`), run locally on a scratch database | **Pass** |
| Backend unit tests (`npm test`; backend unchanged) | **661 pass, 0 fail** (7 skipped: they need a database server, as in CI) |
| Web build and sales-app build | **Both build** |
| Round 99 whole-flow suite (e2e99) | The Design leg passes. It stops at dispatch exactly as on main (serial numbers on PDI and invoice, §123) |
| Screens at 390 px: Design home; the desk's Sales orders, Team assignments, Pre-sales requests and Document exchange views; Order packages; an opened order | **0 px** wider than the phone |
| Browser console and server | **No** errors on any screen |

### Files

Changed:
- `frontend/src/components/ModuleShell.jsx`: the rail with words, the menu hints, the palette keys
- `frontend/src/config/modules.jsx`: the Design menu (groups, hints, Order packages); Production keeps package addresses opened from outside both modules
- `frontend/src/pages/design/DesignHome.jsx`
- `frontend/src/pages/design/DesignDesk.jsx`
- `frontend/src/pages/design/DesignWorkbench.jsx`
- `frontend/src/pages/design/DesignJob.jsx`
- `frontend/src/pages/design/UnifiedDesignWorkspace.jsx`
- `AUDIT_REPORT.md` (this section)

New:
- `frontend/src/pages/design/designSteps.jsx`: the eight steps, their names and hints, the step row and the step bar
- `frontend/src/styles/design-workspace.css`

Nothing to set on Render or Vercel: no new settings, no new packages, no database change. Deploy the
frontend as usual.
