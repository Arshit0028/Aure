# Build status

Written plainly so you know what you are picking up.

## Verified in this environment

- `npm test` — **15 unit tests pass** (ledger balancing, document totals, permission expansion)
- `node -e "import('./backend/src/app.js')"` — API builds, all 17 routers mount, full module graph imports
- `npx vite build` in `frontend/` — **production build succeeds**, 2032 modules, ~579 kB JS

Not verified: nothing has been run against a live MongoDB. The seed script and all
posting flows are unexercised end to end. Expect to shake out runtime bugs on
first `npm run seed`.

## Backend — implemented

| Area | State |
|---|---|
| Auth | Argon2 hashing, JWT access + refresh with rotation, login history, forced password change |
| Permissions | `<module>.<action>` model, 12 role templates, user-level grants and denials, denials win |
| Approval engine | Policy resolution by module / document / value band / department / role / user, multi-step chains, SLA due dates, approve / reject / request-changes / cancel / admin override, outcome mirrored onto the business document |
| Stock | Immutable ledger, running balances, moving-average valuation, negative-stock guard, reservations, cycle counts, batch tracking |
| Accounting | Debit = credit enforced pre-post, fiscal period locks, idempotent posting, reversal not mutation, trial balance / P&L / balance sheet / ageing |
| Sales | Lead → quotation (revisions) → order → challan → invoice → receipt; credit-limit check; challan posts stock; invoice posts the AR journal |
| Purchase | MR → RFQ → supplier quotation → PO → GRN (posts stock) → vendor bill → payment; reorder suggestions |
| Production | BOM versioning, CSV/XLSX import, BOM costing, work-order release gate, material issue/return, production entries moving FG into stock, MRP netting, job cards |
| Design control | Packages, revisions, comments, two-step approval; approved revision freezes and supersedes its predecessor |
| Quality | Inspection plans with characteristics, inspections writing accepted/rejected back to the GRN, NCRs with corrective action |
| Maintenance | Preventive schedules, breakdown tickets flipping machine status, downtime capture, MTBF/MTTR |
| Dispatch | Shipments with a completion checklist that blocks dispatch |
| Files | Cloudinary with local-disk fallback, MIME and size validation, signed upload params |
| AI | OpenAI Responses API wrapper with deterministic offline mode: ask, document extraction, BOM proposal, production risk, purchase comparison |
| Audit | Append-only event log with field-level diffs; update and delete blocked at schema level |
| Reports | 15 endpoints across sales, stock, production, quality, maintenance, GST and supplier performance |

## Frontend — implemented

18 page modules on React 19 + React Router 7 + Framer Motion:

- **Shell** — permission-filtered sidebar, ⌘K command palette, page transitions
- **Dashboard** — live KPI tiles, work-centre load, machine status, activity feed
- **Approvals** — queue, decision drawer, approval timeline
- **Detail screens** — sales order, purchase order, GRN, work order (release / issue material / book output), BOM, design package
- **Stock screens** — ledger, balances, low stock, reorder suggestions, MRP planner
- **Finance** — journals, financial reports
- **Reports**, **Copilot**, **Plant setup**
- **ResourcePage** — config-driven list/CRUD for ~25 further resources from `config/resources.jsx`

### One wrinkle worth knowing

Four later pages (BOM detail, MRP, reports, copilot) were written against a
different import barrel than the rest of the app. `components/ui.jsx` and
`auth/AuthContext.jsx` are thin re-export shims that reconcile the two so there
is still one implementation of each control. Worth collapsing when convenient —
it is cosmetic, not structural.

## Outstanding

### Known gaps
- **OCR is not wired.** `/api/ai/extract-document` calls the model but no OCR
  provider is connected for scanned images. Marked TODO in source.
- **Idempotency keys are in memory.** Correct for one process, wrong for a
  multi-instance deployment. Swap the Map in `middleware/idempotency.js` for Redis.
- **GST return filing** is a summary report only — no filing integration.
- Master-data CRUD comes from a `crudRouter` factory: real permissions and audit,
  but no per-entity business rules.
- No integration tests against a live database — unit tests only.
- Client bundle is one 579 kB chunk; code-split before production.

### Documents from the spec not yet written
`ARCHITECTURE.md`, `DATABASE_MODEL_MAP.md`, `PERMISSION_MATRIX.md`,
`APPROVAL_WORKFLOW.md`, `DEPLOYMENT_CHECKLIST.md`, `TEST_STRATEGY.md`.

## Suggested next steps

1. `docker compose up -d && npm run seed` and fix whatever the first real
   database run surfaces.
2. Integration tests around the three flows that touch money and stock: GRN
   posting, invoice posting, work-order release.
3. Replace the in-memory idempotency store before any multi-instance deploy.
4. Collapse the `ui.jsx` shim into `primitives.jsx`.
