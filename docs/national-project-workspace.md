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

Attach original PDF, XLSX, XLS or CSV (32 MB). Excel/CSV can be read without
a provider key: select sheet, header, columns, last row and append rows from additional
sheets. The import is not tied to any worksheet or header naming convention.
Remove non-data rows, select WORK/PRODUCT/MATERIAL, preserve printed references
and independently check quantities/rates/amounts. Explicit material takeoff uses
a parent point and the **total planned material quantity**, not a work-unit
quantity or an inferred cement mix. If no takeoff is printed, create the project
without one and approve an engineered plan before issuing stock.

PDF extraction defaults to the bundled PDF.js text extraction and offline
Tesseract OCR. The locked OCR dependencies and real text/image-only smoke test run in every backend `npm ci`, including the production-only install. For diagnostic use only, `PROJECT_PDF_ENGINE=native` requires `poppler-utils` and `tesseract-ocr` in the runtime image (verify `pdfinfo`, `pdftotext`, `pdftoppm`, and `tesseract`).
The local review supports up to 60 pages per PDF (up to 24 scanned pages offline), processes one document at a time,
and fails closed rather than returning partial pages. Tables are provisional:
wrapped rows and scan OCR may misread printed values. The local option runs without a provider key. If local tools are unavailable, use a readable source Excel. OCR output is never
authoritative; the user must compare the complete schedule with the contract.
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
50 columns per source sheet, up to 1,000 reviewed lines (including takeoff). Split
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

## Accounting handoff and reminder verification

* Approved RA bills reconcile one-to-one to an existing posted National invoice
  on the linked sales order, with exactly equal pre-GST net and a posted,
  unreversed journal. The invoice is raised by the existing Accounts workflow,
  not by inventing tax/dispatch data from the project. A direct cash record can
  reconcile a matching posted receipt/payment journal or create a balanced
  National DRAFT journal with independently selected ledger accounts. Accounts
  remains responsible for review/authorization/posting. No duplicate event or
  automatic statutory posting. Draft creation and event linkage are atomic.
* BG expiry scanning runs hourly where National isolation is enabled;
  `PROJECT_BG_REMINDERS=off` disables it. The latest approved BG revision is
  evaluated at 30 days, 7 days, due today and expired, with one alert per
  recipient/revision/band. Only assigned, authorized National managers and
  configured approvers receive bell alerts. The bell filters project reminders
  by current plant; no cross-workspace mobile/websocket push or automatic
  external email. Closed-project scanning stops.
* CI uses two separate loopback MongoDB replica-set databases, synthetic
  accounts and actual Chromium. It never connects to the live Atlas cluster.
  New scenarios exercise the local text PDF parser, arbitrary Excel headings,
  master reuse, duplicate prevention, wrong plant denial, actual FIFO issue,
  MIS, expense and RA approval, payment idempotency, accounting drafts, BG
  reminders and closure. The default portable OCR runtime is pinned and installed by the normal backend npm ci; the production build fails if its real selectable-text and image-only PDF smoke tests fail. The separate offline dependency lock participates in the security gate. Other ERP modules' provider settings remain optional and require explicit consent.
* A project journal must be submitted through the existing Accounts approval workflow before posting. The authenticated CI regression checks the actual posting route, journal identity, exact balanced amounts, duplicate post refusal and wrong-plant denial. The project shows cancelled, rejected, missing and reversed accounting references without rewriting the source event.
* Master reuse requires exact identity, UOM and compatible classification: measured WORK uses an active non-manufactured/non-serialized service, PRODUCT a saleable non-service, and MATERIAL a stockable item. An incompatible existing record is flagged for review, never overwritten or cloned silently.
* BG expiry e-mail is disabled by explicit operator choice; the hourly plant-scoped in-app notification remains active. Enable a dedicated verified company mailbox only after separate authorization.
* Production deployment and live validation are separate release steps: verify backup/restore readiness and a dedicated test account, check the deployed build and smoke-test a synthetic contract without creating live master, stock, or accounting records. Do not load real National contracts into public CI fixtures.


## Whole-tender import
Selecting a PDF, Excel or CSV initiates a local whole-file draft. Excel headers are discovered throughout all worksheets; ruled PDF grids are deskewed, segmented into actual cells, and independently re-read for numeric fields. Selectable grids retain text-layer coordinates; scanned and mixed scanned pages use bounded offline OCR. Source coverage, raw source previews, ambiguous cells and candidate totals are visible. Dragging files or choosing local files keeps the extraction local. The optional Groq action is described below. Numbered captions and matching ruled continuation pages recover damaged headers; coverage and totals remain independently reviewable. Manual mapping remains an advanced fallback, not the default.

No master or project is created merely by reading a document. The user reviews each source page, contract metadata, classifications, explicit material quantities and the independent printed subtotal/GST, then verifies master identities and confirms creation in the existing transaction. Blank, ambiguous or duplicate point references need correction; no quantity is invented from prose. For displayed rounded unit rates, the explicit printed-amount reconciliation is allowed only when the effective amount/quantity rate rounds to the original displayed rate and reproduces the printed paise exactly. The original displayed rate and reconciliation basis are retained on the project point and Excel export. Original PDF or workbook is preserved. Do not treat OCR as infallible. Limits are 32 MB per file (64 MB combined across up to 8 files; attachments above 15 MB are stored in GridFS), 1,000 reviewed lines, 30 workbook sheets, 1000 rows/50 columns per worksheet; PDF extraction supports up to 60 pages per file (up to 24 scanned pages offline without Groq Vision), with a bounded process and no network access. Split larger tenders by actual complete contractual package; there is no silent truncation.


### Assisted draft and final review

1. Set `GROQ_API_KEY` as a backend secret if external processing is permitted. Keep it out of Vite, the repository, client settings and logs. The default text model is `openai/gpt-oss-20b` (`GROQ_PROJECT_MODEL`) and the default vision model is `qwen/qwen3.8-27b` (`GROQ_VISION_MODEL`). Optional overrides for `openai/gpt-oss-*` use low reasoning effort, and `qwen/` models use non-thinking mode (`reasoning_effort: 'none'`, `reasoning_format: 'hidden'`).
2. Choose **Read with Groq** to send selected OCR text and candidate table headings for this package to Groq. Only that action requests assistance. The old consent flag has no effect. When adding documents, this includes retained PDFs. Keep sensitive or restricted tenders on the local path. Filtering obvious contact lines does not anonymize contract text.
3. If the selection contains multiple detected tender numbers, choose one contract. Explicitly include the unassigned files that belong to it. No mixed draft or inspection receipt is issued for that selection. Check the actual site and scope on the originals because OCR can miss a reference.
4. Bounded requests read excerpts concurrently (up to 8 batches of 12,000 characters) to suggest missing contract fields (project, client, tender/award/PO references, award total, award/completion dates), referenced annexures (cross-checked against uploaded filenames and non-award headings), and column positions for unsupported PDF grids. No PDF bytes, workbooks, masters, credentials or file names are included in the prompt. Quantity, price, unit and amount come from source cells. A recovered schedule requires independently reconciling printed totals and a layout review. Partial batch results are retained and errors, including a missing key or a timeout, leave the local draft available.
5. **Also read scanned PDF pages with Groq Vision** is enabled for the **Read with Groq** button and disabled on local buttons and drag-and-drop. When `GROQ_API_KEY` is configured on the server, scanned PDF pages (up to 60 pages per file) are rendered cleanly and read concurrently with Groq Vision (`qwen/qwen3.8-27b`), automatically running an arithmetic re-check on any page whose `quantity × rate` or numeric fields conflict, and falling back to local OCR if the key is missing or Groq fails. Discrepancies stay visible and prices are never silently altered.
6. A clean draft runs master review automatically. Check original totals, any reconciled rounded rates, source headings and award pages together. Confirm once and select **Create project & lock BOQ**. The same signed coverage and transactional master checks apply. Unknown pages, changed counts, unreadable lines, ambiguous values and formula caches still need individual attention. Adding or editing a BOQ line invalidates the previous master review.

## National project purchasing and source integrity
Project import carries a cryptographically signed inspection receipt binding source SHA-256, plant and source coverage. Every reviewed row must retain an original sheet/page reference. Changed recognized row counts and unrecognized pages require an explanation; detected subtotal/GST differences require a source correction note. This is evidence, not proof that every OCR digit is correct. The receipt, reconciled totals and reviewed master links are checked before a project transaction writes anything.

Project → Purchase orders opens the normal material/service PO forms with the project preselected. A purchase can be project-wide or against an exact BOQ point. The same forms are available from Purchase; National-only access, closed-project and cross-plant checks run on the server, and the immutable link is included in preview and final draft. Manual project purchases retain existing supplier mapping, Item Master GST, approval, receipts and vendor-bill workflow. Commitments appear separately from actual cost so no double counting of PO totals, stock issues and approved expenses occurs. A posted vendor bill from a linked PO cannot be booked to another project or point. Existing NEMR procurement is unchanged.


### Essential project import review
The priced schedule is not the project title. On a ruled scanned page the
portable reader additionally reads a bounded, uncut heading area, separately
from the extracted grid. Explicit work scope, client, tender/award/PO reference,
schedule, site and labelled dates populate project details when available.
Non-priced merged titles and captions do not become work. In a recovered layout
an ambiguous fragment without reliable measured evidence is kept in source
coverage, requiring the operator to explain it or add the missing measured
line. A real measured or incomplete priced row remains editable. Incompatible
or conflicting metadata must be checked against the original; no award amount,
GST, completion date or material quantity is invented.

The operator sees six essential BOQ columns; classification, SKU, GST,
takeoff parent, original source reference and detailed OCR diagnostics remain
available per line. Exact rounded-rate reconciliation is prepared for final review.
Conflicting readings still require verification. Project creation still
requires the independent subtotal, signed source coverage, master review and
final confirmation. This import does not change the project lifecycle, purchase,
inventory, accounting or plant authorization model.
