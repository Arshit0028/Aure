# Draft PR · Vendor price books and panel quotations

Branch `feat/costing-price-books` starts from the supplied Aure archive at
`de046de0808215d72e24c8893c05b946d1b24fe9`. Compare with upstream before merging.
Keep this feature in staging until the release checks below pass.

## What changes

Costing workspace gains a Panel quotations tab. The new React view follows the
existing JSX conventions. It uses the authenticated Express router at
`/api/costing/pricing`. Select a plant before opening the tab. No existing
workbook or sales price calculation changes.

Administrators upload directly to private S3-compatible storage. A separate
Python service signs URLs and consumes BullMQ jobs. It downloads to disk,
checks SHA-256, reads pages with PyMuPDF, stores page previews and source spans,
and optionally asks an independent vision endpoint for a temperature-zero
reading. A missing or failed reading forces review. A vision-only candidate
can appear as a hint. Recovery requires the reviewer to mark a region containing
PDF words. No PDF bytes go through Vercel.

The independent reader receives the image and instructions only. Its price
object carries the exact printed cell as a string in `printed` and the column
heading in `basis`. The worker converts rupees to integer paise once, using
the same price format rules as PDF extraction. Old model-supplied paise fields,
ambiguous units and malformed prices require review. For MCBs the reader
copies the breaking capacity with its A or kA unit. The worker converts it to
kA separately from the row current. A missing MCB specification, including a
unit with no number, keeps the price reading but prevents automatic agreement.
Disagreements never change a source price.

Confirm every page after checking the image, including pages with zero candidates.
Review the diff before publishing. Use a consistent series name per make and
product line. Reusing a series marks missing primary items as removed. Numeric
prices take priority over unpriced references. Different amounts or bases require
a keep or replace decision. Publication uses MongoDB transactions and a plant
revision. Stored documents, reviews, history, snapshots and audit entries are in
the priceBooks, pricePages, priceRows, priceItems, priceVersions, priceHistory,
priceQuotes, priceExports and priceAudit collections.

The builder groups items by panel and feeder and ranks exact specifications
before partial matches. Missing specifications require an explicit override.
Manual items require a source note. Default discounts are entered by make per
session. The server checks the selected master revision and computes paise using
basis points, half-up per unit, then multiplies by quantity. Totals exclude GST.
Do not import tax-inclusive tables until the costing owner verifies their treatment.
Selecting a single make produces a BOQ. Comparative PDF and XLSX use the same grid.

## Accuracy report

These are selected, manually inspected fixture fields, with the Siemens values
supplied by the costing team. Each count compares deterministic extraction with
the expected value. No vision endpoint was configured. Every returned candidate
on the tested pages went to review. Auto-approved precision has no denominator.
The 99.5% target and 100% uncertainty detection across unseen rows remain unverified.

| Make | Physical PDF pages | Catalogue | Numeric price | Missing status | Auto-approved |
|---|---|---|---|---|---|
| Siemens | Installation 5, 9, 18, 29, 39, 48 and Distribution 32 | 8/8 | 6/6 | 2/2 | 0 |
| ABB | 120 | 32/32 | 32/32 | untested | 0 |
| Schneider | 17 | 32/32 | 32/32 | untested | 0 |
| L&K | 49 | 34/34 | 34/34 | untested | 0 |
| Havells | 10 | 34/34 | 34/34 | untested | 0 |

Siemens 5SL61017RC was stock at INR 732.00. The 5SL74408RC row inherited
10 kA from the exception. The MCCB reference on Installation page 48 and the
INR 12,090.00 row on Distribution page 32 were checked separately. The price
resolution rule passed an isolated unit test. End-to-end resolution in MongoDB
has yet to run. Most fields beyond catalogue and amount still need independent
benchmarks. Havells page 10 has configuration markers. Verify ordering variants
before use. The fixture checks printed values only.

## Phase 0

The seven unique documents have 1,248 pages. The second Siemens Control file
is byte-identical. Only Control pages 1 and 2 are 893 points wide. Page counts,
dimensions, word counts, replacement characters, preliminary classifications,
numeric column indicators and heading excerpts are in profiles. A zero-word
page requires visual inspection. There are 38 such pages. The Schneider metadata
title indicates 18 June, while the document says 10 June. ABB says 11 May,
Havells 1 April and all Siemens books 5 November 2026. L&K shows 15 August
2026 on the cover and also in a footer on physical page 49.

## Staging setup

1. Use a Mongo replica set and dedicated Redis. Set MONGODB_URI including the
   database name and REDIS_URL on the worker. Use the same ERP database.
2. Set PRICE_BUCKET, AWS_DEFAULT_REGION and AWS credentials through workload
   identity or secret injection. Set S3_ENDPOINT for compatible stores. Restrict
   bucket access, permit PUT and GET from the ERP origin via CORS and configure
   lifecycle retention with the costing owner. Keep original evidence.
3. Set a strong shared PRICE_SECRET on Express and worker. Set PRICE_WORKER
   on Express to the private HTTPS worker root. Restrict network access to
   the API. Provide VISION_URL for an approved chat completions endpoint,
   VISION_MODEL and VISION_KEY to the worker only. Enabling vision transmits
   eligible page images to that provider. Confirm data handling first.
4. Build with `docker build -t aure-prices workers/prices` from the repository
   root and deploy on a long-running container host. Port 8000 serves the
   authenticated worker command API. Configure one process per container.
5. Review the existing grantCosting seed before running it. It also grants legacy
   permissions. Assign COSTING_ADMIN for import and publish or COSTING_USER for
   quotes. The pricing endpoints check costing.import and costing.post.
6. Use an isolated test plant. Run the tests below, then validate concurrency,
   tenant isolation, large uploads, worker restart and version rollback.

## Verification

From the root run `node --test backend/test/costing/pricing.test.js`.
In workers/prices install requirements and run the following using a directory
containing exactly the eight supplied PDFs with their original filenames.

```sh
python -m unittest -v test_local
python golden.py "$PDF_DIR"
python check_vendors.py "$PDF_DIR"
python coverage_report.py "$PDF_DIR"
```

Node pricing tests and Python local tests passed. The XLSX was reopened and
checked for net totals, exclusions and evidence. JSX parsed successfully.
Full frontend build, integration with storage, Redis, Mongo and vision, and
browser PDF output remain untested. No UI screenshots were captured.
The local Chromium launcher points to a missing binary. Browser installation
returned HTTP 403.

The Playwright scenario writes two small test documents to a test plant and
publishes them. Set ISOLATED_TEST_PLANT=yes only on an empty disposable plant,
COSTING_TEST_URL to the workspace URL ending in /costing/workspace?view=pricing,
and ADMIN_STORAGE_STATE to a private authenticated Playwright storage-state
file with that plant selected. Run `python e2e.py` in the worker image. The
scenario captures two reviews and a comparison, then reads the resulting PDF.
Keep test credentials outside Git.

## Outstanding work before production

- Complete family parsers, per-block count validation, side-by-side and merged
  cell checks, configurable suffix and kit handling, and vector or image stock
  detection. Some price lines are missed. Some inferred candidates are false
  positives. Every page still needs manual review. Exact dual eligibility is
  restricted to a subset of Siemens MCBs. A page confirmation can accept
  incorrect candidates if reviewers overlook them.
- Measure field-level accuracy and recall against independent held-out samples
  including Control, merged Havells rows, bare references, ambiguous glyphs,
  stock, HSN, configurations and tax basis. Cross-check every exclusion.
- Verify import retries, page review at scale, stale or removed cross-file
  prices, large transaction limits, and source retention. Exercise full browser
  workflow and attach real screenshots before review.
- The first iteration uses a fixed make catalogue, embedded quote lines and
  free-text panel and feeder names. It has no separate section editor,
  persistent negotiated discount master or quote history browser.

## Needs from me

The repository owner needs to connect GitHub with branch and PR write access.
The deployment owner needs to provide an isolated staging stack and approved
vision endpoint. Costing needs to confirm series names, tax basis, discount
defaults and unresolved ordering templates before live publication.

## First deterministic scan

The initial sweep ran across all physical pages before the final spaced-fuse
change. It bypassed runtime classification and vision. Counts include possible
duplicates and false positives and cannot establish precision or recall.

| Book | Pages with candidates / total | Candidates | Numeric |
|---|---|---|---|
| Siemens Installation | 25 / 60 | 896 | 714 |
| Siemens Control | 69 / 120 | 1,314 | 1,193 |
| Siemens Distribution | 56 / 108 | 2,596 | 2,104 |
| ABB | 135 / 396 | 2,833 | 2,582 |
| Schneider | 98 / 308 | 2,192 | 2,175 |
| L&K | 90 / 156 | 3,103 | 3,041 |
| Havells | 54 / 100 | 1,562 | 1,539 |

## Offline handoff

Unzip the handoff outside the repo. From an Aure clone containing the base
commit, use the absolute bundle path in the commands below. The bundle includes
commits since the archive base. The patch is an alternative for code review.
The changed-files directory is a snapshot of the touched paths only.

```sh
git bundle verify /path/to/Aure-costing.bundle
git fetch /path/to/Aure-costing.bundle refs/heads/feat/costing-price-books
git switch -c feat/costing-price-books FETCH_HEAD
```
