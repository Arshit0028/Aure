# National projects — deployment and operating guide

This is a new, additive National Industries (NILS002) workspace implementing the
project lifecycle from the supplied Project Module report. It does not change
existing Sales, manufacturing WO, BOM, procurement, accounting or Store posting
business rules. No production migration or seed is performed by this PR.

## Scope and access

* The operational shell requires one authorized working plant. A user assigned
  to one active plant enters it automatically. A multi-plant user chooses a
  workspace; switch from the rail via **Plant**, not a topbar records filter.
  The topbar is a read-only plant code. The shell reloads on switching, including
  other tabs, and sends the fixed X-Plant header until reload. HR/gate experiences
  remain unchanged. Existing server access grants remain unchanged.
* Every project endpoint authenticates, checks the National catalogue rollout,
  requires exactly the selected National plant, checks permissions, and queries
  explicit plant ownership. The Projects node is not rendered in NEMR. No
  First Plant product, movement, document or finance row is changed.
* Admin can use the new module after deployment. Assign the new project roles
  or granular projects.* permissions via Setup to **National** users only:
  project manager (create/review/administer), point manager (assigned BOQ points),
  approver (independent), Store (plus existing inventory.post), Accounts (plus
  existing accounts.post/read for linking existing records), project viewer
  (assigned per project, approved client documents and commercial progress
  only; internal costs are redacted). Project approval role and optionally
  configured approver list govern document, excess, revision and RA decisions.
  Final closure requires an independent administrator. No automatic role grant
  or reassignment is performed on the live database.

## Contract import

Attach original PDF, XLSX, XLS or CSV (5 MB). Excel/CSV can be read without
an AI key: select sheet, header, columns, last row and append rows from additional
sheets. The import is not tied to any worksheet or header naming convention.
Remove non-data rows, select WORK/PRODUCT/MATERIAL, preserve printed references
and independently check quantities/rates/amounts. Explicit material takeoff uses
a parent point and the **total planned material quantity**, not a work-unit
quantity or an inferred cement mix. If no takeoff is printed, create the project
without one and approve an engineered plan before issuing stock.

PDF extraction is optional (explicit consent) via the existing configured
Anthropic or OpenAI provider and requires a supported PDF-capable model.
Without an enabled provider, or if the extraction is incomplete, enter reviewed
rows manually or attach an Excel source. AI output is never authoritative;
the user must compare the complete schedule with the contract and confirm.
No tax, material quantities or source costs are invented. GST is optional and
independently reconciled; choose contract tax-rate group rounding or line rounding
to match the awarded document. This is a contract snapshot, not a tax invoice.

Master matching is by compatible explicit National SKU or exact normalized
name and unit (not fuzzy). Ambiguous/incompatible candidates block.
Existing saleable FG products are valid project references and are not converted
to SERVICE, because Projects do not release manufacturing WOs. New explicit
WORK is a nonmanufactured SERVICE, PRODUCT is a saleable FG, MATERIAL a RAW
item; stable National namespaced keys identify new masters, with global SKU
uniqueness checked. Explicit GST for a new item requires one active matching
tax master. The operator reviews every create/reuse choice. Import recomputes
the source SHA-256, row amounts, master review token and independent totals in
a transaction before creating the project, missing masters and original
attachment. Unique client/award/PO/package and same-file source-selection keys
protect against repeated punches. Size limits: 30 sheets, up to 1,000 rows and
50 columns per source sheet, up to 500 reviewed lines (including takeoff). Split
large schedules into independently reconciled packages.

## Execution and cash flow

1. Tendering → Awarded (record award/PO). Awarded → In progress after approved
   PO and agreement. GTP/drawing identities use the same stable document
   reference for newer revisions; execution sees only latest approved revision
   per document identity. The BG register alerts on current approved BGs due
   within 30 days, including expired. This is an in-app indicator, not email/cron.
2. Assign point managers and explicit cost budgets; imported BOQ is locked.
   Request and approve a BOQ revision (old/new quantities, rates, reason);
   completed/billed quantity cannot be reduced. RA bill lines retain historic
   rates and amounts.
3. Store issue uses existing FIFO/unreserved-stock validation and immutable
   StockLedgerEntry actual valuation inside the same transaction as point
   counters and MIS. PDF MIS and issue register reference actual ledger rows.
   Serialized materials require existing serial-specific Store workflow (not
   supported by this project posting action). No material is issued by mixing
   incompatible work/stock UOMs. Above-plan issue or executed quantity is blocked
   until an independent project approver approves the cumulative excess.
4. Point expense evidence is private and required, with point manager
   assignment. Amount above policy threshold queues independent approval.
   Existing posted ERP finance expense or homogeneous posted vendor bill can
   be linked once (exact National ownership). Posted supplier payment allocations
   are read live from the existing Accounts records; a stock procurement bill
   is cash only, and issued-stock actual valuation is the project cost. Mixed
   stock/service bills must be separately allocated by Accounts before linking;
   no guessed allocation or duplicated material cost. Direct expense and cash
   evidence represent project tracking only, not journals or tax invoices.
5. RA bill uses incremental authorized executed quantity times the locked rate,
   cumulative billed check and independent sign-off, with optional flat/percent
   discount. RA values are pre-GST contractual billing tracking; statutory GST
   invoices, journal entries and advances remain in the existing Accounts module.
6. Testing → Completed only with approved testing, commissioning and completion
   certificate. After expenses allowed while completed. Final RA requires
   completed status. Closure requires approved final RA bill and no pending
   approvals, then locks all project actions/documents. Corrective post-closure
   changes are not silently allowed.
7. Export XLSX: BOQ status, actual store issues, expense register, RA history,
   money flow and project summary. All sums use integer paise; original BOQ
   quantity/rate precision and the chosen tax rounding basis are preserved.

## Rollout and validation

Deploy to a test environment with a replica set and enabled catalogue
isolation first. Verify generated indexes for NationalProject, NationalProjectEvent,
NationalProjectDocument and existing global Item.sku before entering live projects.
Do not run a blanket seed or copy catalogue data between plants. Verify
project-role grants and separate viewing/approval users; verify old workflows
through both plants. Unit coverage checks exact money, Indian grouping,
master identity, takeoff, excess, discount and lifecycle. Authenticated
integration, browser tests, PDF provider/OCR smoke tests, and actual test
stock issue/payment/RA closure must pass in staging before production rollout.
