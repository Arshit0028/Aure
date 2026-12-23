# Costing price lists

Open **Design → Costing → Panel quotations → Price lists** with the import grant
and an active plant. Choose multiple PDFs and give each its make, list name and
effective date. Use the same list name only for a replacement edition. A new
edition can deactivate parts absent from that edition. The file hash prevents
reimporting identical bytes in the same plant. No price data is seeded.

## Review workflow

1. Each file is hashed, uploaded directly to the private bucket and queued.
   The worker checks the hash, loads each page (including page one), saves a
   preview and reports page counts and extraction issues. A hard preview
   failure blocks approval. Retry reads the stored file before any edits.
2. The reader groups PDF words into visual lines. It handles explicitly
   labelled columns, repeated reference/price pairs, pole matrices and the
   existing vendor layouts. Check merged headings and note scope manually.
   Scans and ambiguous pages can use one image per request. With OCR disabled
   the image remains available for manual review. OCR lines are approximate
   positions among transcribed rows. Low confidence and OCR disagreement
   never replace a text price.
3. Choose a row to highlight it. Use the original for every correction.
   Reject a bad row and mark the correct region if the printed price is
   outside its evidence. Where there is no text, transcribe the marked row
   and its line, record a reason and explicitly check the image. Prices
   are entered in rupees, stored in integer paise and never interpolated.
   Missing prices can stay unpriced. Missing part numbers need printed
   evidence or rejection. A shared part number across variants is flagged
   and cannot be published twice. Undo applies to unsaved field edits.
4. Confirm every page, including pages with no items. Check every duplicate,
   exclusion, effective date, tax note and price change before publishing.
   Only verified, non-rejected rows can be published. A review token guards
   against concurrent edits. Check the active plant before publishing.

The worker does not guarantee complete capture on unfamiliar layouts, multi-page
tables or scanned images. Keep unverified lists out of production. The reference
profiles below are historical data, not a measurement of the current reader.

## Historical accuracy report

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
   the API. On the worker only, set PRICE_AI_PROVIDER=groq, GROQ_API_KEY and
   PRICE_GROQ_MODEL to an image-capable model available on your account.
   Set PRICE_AI_PROVIDER=off to disable network OCR. The compatible transport
   retains VISION_URL, VISION_MODEL and VISION_KEY for self-hosted services.
   An optional OpenAI adapter reads OPENAI_API_KEY and PRICE_OPENAI_MODEL
   only when explicitly selected. There is no automatic provider failover.
   Enabling OCR transmits eligible page images to the selected provider.
   Do not put credentials in frontend config, Git, test files or logs.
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
python -m unittest discover -v
python golden.py "$PDF_DIR"
python check_vendors.py "$PDF_DIR"
python coverage_report.py "$PDF_DIR"
```

Use the isolated browser stack in the Costing price books workflow to test
the upload, approval, publication and existing comparison flow with synthetic
data. Rerun with the actual price lists in a separate private staging plant.
Check each printed row and matrix cell against its page. Record missed, extra
and wrongly priced rows per page. The existing golden tests cover selected
vendor functions only. Keep the source PDFs and credentials out of Git.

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
- Quote discounts are per draft. Check negotiated rates before issuing an
  offer. The comparison covers up to 500 rows and 30 makes per row.

## Needs from me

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
| Havells | 54 / 100 | 1,562 | 1,539 |\n
## Private PDF regression

Run `python check_originals.py "$PDF_DIR"` from this directory with Python 3.12.
It matches the seven original editions by SHA-256, ignores identical copies,
disables external OCR and exercises the production row reader. It checks the
original fixture pairs, row counts on selected printed tables, Schneider header
variants and unpriced Havells options. These are sampled checks. Do not infer
whole-book recall from them. Keep the original PDFs outside the repository.

## Catalogue rollout

With the existing ERP database environment, run
`node backend/src/modules/costing/createPriceIndexes.js` once before release.
It creates additive indexes and can be repeated. Catalogue search is limited to
published, active parts in the selected plant. Combine make, category, rating,
poles and kA to narrow the 100-row pages. Search accepts literal part numbers,
descriptions and series. History shows the proposed price alongside the prior
price and records when the prior price was kept. Check the effective date on
the current item. Unpriced rows remain visible for follow-up.

## Panel quotations

Choose a panel and section before adding a part. Select a variant or enter
a documented manual price in rupees. Confirm comparisons and select one make
per line. The other makes remain in the internal comparison. Incomplete primary
prices have no grand total. Integer quantities and two decimal places for
percentages are supported. Unit price after discount rounds half up to paise.
Add overhead on the discounted subtotal, divide by (1 − gross margin) and
apply GST last. Enter the applicable percentages explicitly. All start at zero.

Save creates R0. Open your own saved quotes in the active plant. Save R1
creates a successor, leaving prior prices untouched. Duplicate creates another
R0. Two users or tabs cannot create competing successors to the same version.
Manually remove and re-add a line to pick up a later published price.
