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
