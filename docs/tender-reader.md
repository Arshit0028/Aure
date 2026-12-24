# Tender PDF review

Open **National → Projects → Tender reader** or use **Read a full tender PDF** on New project. Choose a provider and explicitly authorize sharing the text and any images that need OCR. The reader supports one to eight tender, award, and annexure PDFs up to 32 MiB each (64 MiB combined) per review, extracting works, BOQ lines, award prices, contract dates, corrigenda, and annexure cross-references. Use the separate project import for editable schedules, supplier records and signed project creation. Its existing safeguards and size limits still apply.

## Audit of main at 4e86fed

Paths below use B for `backend/src/modules/projects`, O for `backend/ocr` and F for `frontend/src/pages/projects`. File references in this table describe the original upload path.

| Stage | Evidence | Effect | Reader change and check |
| --- | --- | --- | --- |
| Upload | F/ProjectPreview.jsx:50, F/annexure.js:29, B/routes.js:24, B/tenderPackage.js:13 | Drag/drop is local. Tender project inspection and uploads accept up to 8 files (32 MiB each and 64 MiB per package, storing blobs above 15 MiB in GridFS). | B/reader/routes.js accepts one to eight PDFs (32 MiB each, 64 MiB total) with a separate consent flag. Check missing consent, duplicates and oversized files. |
| Parsing | O/package.json:9, O/extract.mjs:10, O/renderPage.mjs:6, B/pdfLocal.js:41 | Both workers use PDF.js 5.4.624. The optional native Poppler path extracts differently. PDFKit and pdf-lib serve other functions. No conflicting browser worker found. | O/tenderPage.mjs and B/reader/document.js (`openDocuments`) read single or multi-PDF packages across global page numbers while preserving document/local page citations. Test the same page at both scales. |
| Coverage | O/extract.mjs:14, O/extract.mjs:155, B/pdfLocal.js:85, B/tenderPackage.js:37 | A 24-page or 1 MiB text limit and one unreadable page can invalidate the package before assistance runs. The returned error loses the reason. | B/reader/run.js tracks every page across documents, resets chunk context across document boundaries and reports per-document failures. Test a failure at 50 of 105 and resume. |
| OCR | O/extract.mjs:19, O/extract.mjs:58, O/extract.mjs:71, O/extract.mjs:105, O/renderPage.mjs:20 | Raw PDF coordinates, English-only OCR and optional passes with ignored errors can obscure rotated, Hindi and table rows. | O/tenderPage.mjs derives visual rows and normalized boxes. Check 90° rotation, image-only pages, mixed images and garbled character order. |
| Groq text | B/tenderAssistant.js, B/reader/extraction.js | Multi-page packages and annexure/award details require complete coverage without exceeding token budgets. | B/reader/extraction.js splits each page into numbered chunks with preceding table context, extracts award figures/dates and annexures separately; B/tenderAssistant.js batches across all PDF pages. Check values on later pages and multiple PDFs. |
| Model and key | F/TenderChecks.jsx:4, B/tenderAssistant.js, B/groqReview.js | The frontend names an environment variable. No exposed key was found. The image model was hardcoded. | B/reader/provider.js chooses text and vision IDs independently (`GROQ_PROJECT_MODEL`, `GROQ_VISION_MODEL`), exposes `/api/projects/reader/capabilities` booleans for UI selection and keeps keys server-side. Confirm that each provider receives its own credentials and endpoint. |
| Limits and errors | B/groqReview.js, B/tenderAssistant.js | Scanned page limits, shared busy flags and schema decoder mismatches could reject valid pages. | B/reader/provider.js uses per-client rate-limit queuing (concurrency 4 for Groq via `GROQ_READER_CONCURRENCY`, pipelined scan lookahead in B/reader/run.js), retries 429/5xx using `retry-after` or `x-ratelimit-reset-*`, configures `qwen/` models with `reasoning_effort: 'none'` and `reasoning_format: 'hidden'`, and retries `400 json_validate_failed` with `json_object` + Zod validation. Test malformed, incomplete, oversized and rejected responses. |
| Resume | B/pdfReads.js:23, B/pdfReads.js:26 | Only complete results up to a shared memory budget survive briefly. | B/reader/checkpoints.js saves individual transcripts and records with expiry across the package digest. Check that changing the previous context reruns extraction. |
| Merge | B/tenderTables.js, B/tenderPackage.js | Metadata, descriptions and draft row counts are limited. Worksheet rows do not identify every source value. | B/reader/report.js checks literal evidence, reconciles BOQ sum against estimates and award prices, tracks supplied vs. missing annexures per package and preserves per-document subtotals and Excel columns. Compare wrapped rows, an incorrect product and a conflicting estimate. |
| Review | F/ProjectPreview.jsx:31, F/ProjectWorkspace.jsx:383, B/routes.js:94 | Progress covers upload. The iframe jumps to a page. Project export needs a saved record. | F/TenderReader.jsx highlights cited lines, lists per-document pills and missing annexure alerts, checks all five tabs, downloads the workbook with export permission and verifies that no project was created. |

## Deployment

- Backend only. Use a new secret in `TENDER_OPENAI_API_KEY`. The reader can also use the existing `OPENAI_API_KEY` if it is already shared with the ERP assistant. Never place either in Vite or a tracked file. OpenAI uses Responses with `store:false`. Set `TENDER_OPENAI_MODEL` and `TENDER_OPENAI_VISION_MODEL` to override the `gpt-6-luna` defaults.
- Groq is a separate, explicit choice on the API, and `TenderReader.jsx` inspects `GET /api/projects/reader/capabilities` so it defaults to Groq automatically when OpenAI is unconfigured and `GROQ_API_KEY` is set. It uses `GROQ_API_KEY`, `GROQ_PROJECT_MODEL` (default `openai/gpt-oss-20b`) and `GROQ_VISION_MODEL` (default `qwen/qwen3.8-27b`, with `reasoning_effort: 'none'` and `reasoning_format: 'hidden'`). `/health` reports `integrations.groq` (`configured` / `offline-mode`). Check [Groq models](https://console.groq.com/docs/models), [rate limits](https://console.groq.com/docs/rate-limits) and [OpenAI model capabilities](https://developers.openai.com/api/docs/models/gpt-6-luna) before changing IDs.
- Deploy the backend before the browser. The authenticated National plant route requires `projects.import`. Excel also requires `projects.export`. MongoDB must permit the TTL index on `tenderreaderpages.expiresAt`. No manual backfill. Existing projects, masters and inventory remain unchanged.
- A private temporary PDF and the in-memory password support previews until close, replacement, eviction or 30 minutes of inactivity after completion. MongoDB stores page text, coordinates and records for 24 hours, scoped by account, plant, file digest, provider and models. TTL deletion is asynchronous. Close review removes the preview and keeps the checkpoints. Only upload files approved under the organization's document and provider retention policies.
- Jobs and temporary files are process-local. Run on one API instance or use sticky routing. A restart or lost instance requires reselecting the same PDFs and provider to recover the saved pages. A user can have one active read and a process can handle two. A single provider call contains at most one JPEG, capped at 3.5 MB raw and 5 MB request size. Page rendering targets 200 DPI within 4,500 pixels per edge and 12 megapixels. Oversized pages and reviews exceeding the 24 MiB working budget require splitting.
- Roll back the UI before the API. Keep the TTL index so stored results expire. No ERP data reversal is needed.

## Acceptance checks

Run from the repository root with the existing dependencies installed.

```sh
npm run lint
npm run typecheck
npm run build
npm run test:frontend
npm test
node --test backend/test/projects/readerProvider.test.js backend/test/projects/tenderReader.test.js
node frontend/test/tender-reader.mjs
```

The browser test accepts the release workflow's external Playwright directory in `AURE_BROWSER_TOOLS`. Provider responses in automated tests are fixtures. The 105-page PDF, rotated page, image-only and mixed documents, encrypted PDF, damaged file and Excel workbook are generated at test time. The amount on P105-L2 is 1,20,000.00. A failed page 50 should cause that page and page 51 to be reprocessed. The arithmetic fixture retains a printed 380 despite an expected product of 375.

Before relying on results, use an approved non-sensitive tender with the selected live model. Check Hindi marks, units, printed item numbers, split descriptions, deadline times and amendments against the highlighted pages. Hide or revoke credentials only through the provider dashboard. Test an interrupted session and a second account. Review every failed page and unresolved issue. A literal match verifies that text is on a cited line. It cannot establish that a label was interpreted correctly or all relevant facts were extracted.
