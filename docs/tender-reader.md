# Tender PDF review

Open **National → Projects → Tender reader** or use **Read a full tender PDF** on New project. Choose a provider and explicitly authorize sharing the text and any images that need OCR. The reader supports one PDF up to 32 MiB per review. Use the separate project import for editable schedules, supplier records and signed project creation. Its existing safeguards and size limits still apply.

## Audit of main at 4e86fed

Paths below use B for `backend/src/modules/projects`, O for `backend/ocr` and F for `frontend/src/pages/projects`. File references in this table describe the original upload path.

| Stage | Evidence | Effect | Reader change and check |
| --- | --- | --- | --- |
| Upload | F/ProjectPreview.jsx:28, F/ProjectWorkspace.jsx:185, B/routes.js:22, B/tenderPackage.js:13 | Drag/drop is local. The optional assisted draft is limited to 5 MiB each and 16 MiB per package. | B/reader/routes.js:63 accepts one larger PDF with a separate consent flag. Check missing consent and oversized files. |
| Parsing | O/package.json:9, O/extract.mjs:10, O/renderPage.mjs:6, B/pdfLocal.js:41 | Both workers use PDF.js 5.4.624. The optional native Poppler path extracts differently. PDFKit and pdf-lib serve other functions. No conflicting browser worker found. | O/tenderPage.mjs:46 uses the installed PDF.js for both reading and display. Test the same page at both scales. |
| Coverage | O/extract.mjs:14, O/extract.mjs:155, B/pdfLocal.js:85, B/tenderPackage.js:37 | A 24-page or 1 MiB text limit and one unreadable page can invalidate the package before assistance runs. The returned error loses the reason. | B/reader/run.js:15 tracks every page. Test a failure at 50 of 105 and resume. |
| OCR | O/extract.mjs:19, O/extract.mjs:58, O/extract.mjs:71, O/extract.mjs:105, O/renderPage.mjs:20 | Raw PDF coordinates, English-only OCR and optional passes with ignored errors can obscure rotated, Hindi and table rows. | O/tenderPage.mjs:13 derives visual rows and normalized boxes. Check 90° rotation, image-only pages, mixed images and garbled character order. |
| Groq text | B/tenderAssistant.js:48, B/tenderAssistant.js:53, B/tenderAssistant.js:57, B/tenderAssistant.js:63 | Only the first two page excerpts plus selected headers reach the assistant. | B/reader/extraction.js:41 splits each page into numbered chunks with preceding table context. Check a value on the last page. |
| Model and key | F/TenderChecks.jsx:4, B/tenderAssistant.js:148, B/groqReview.js:34 | The frontend names an environment variable. No exposed key was found. The image model was hardcoded. Groq listed both defaults when audited. | B/reader/provider.js:5 chooses text and vision IDs independently. Confirm that each provider receives its own credentials and endpoint. |
| Limits and errors | B/groqReview.js:48, B/groqReview.js:91, B/groqReview.js:101, B/groqReview.js:129, B/tenderAssistant.js:163 | Six scanned pages, a global busy flag and short deadlines restrict cross-checking. Invalid JSON and outages can look alike. | B/reader/provider.js:27 queues requests and retries 429/5xx. Test malformed, incomplete, oversized and rejected responses. |
| Resume | B/pdfReads.js:23, B/pdfReads.js:26 | Only complete results up to a shared memory budget survive briefly. | B/reader/checkpoints.js:12 saves individual transcripts and records with expiry. Check that changing the previous context reruns extraction. |
| Merge | B/tenderTables.js:93, B/tenderTables.js:218, B/tenderTables.js:366, B/tenderPackage.js:110 | Metadata, descriptions and draft row counts are limited. Worksheet rows do not identify every source value. | B/reader/report.js checks literal evidence, numbers display rows, keeps conflicting values and verifies arithmetic. Compare wrapped rows, an incorrect product and a conflicting estimate. |
| Review | F/ProjectPreview.jsx:31, F/ProjectWorkspace.jsx:383, B/routes.js:94 | Progress covers upload. The iframe jumps to a page. Project export needs a saved record. | F/TenderReader.jsx:16 highlights cited lines. Check all five tabs, download the workbook with export permission and verify that no project was created. |

## Deployment

- Backend only. Use a new secret in `TENDER_OPENAI_API_KEY`. The reader can also use the existing `OPENAI_API_KEY` if it is already shared with the ERP assistant. Never place either in Vite or a tracked file. OpenAI uses Responses with `store:false`. Set `TENDER_OPENAI_MODEL` and `TENDER_OPENAI_VISION_MODEL` to override the `gpt-6-luna` defaults.
- Groq is a separate, explicit choice. It uses `GROQ_API_KEY`, `GROQ_PROJECT_MODEL` (default `openai/gpt-oss-20b`) and `GROQ_VISION_MODEL` (default `qwen/qwen3.8-27b`). No automatic provider switch. Check [Groq models](https://console.groq.com/docs/models), [rate limits](https://console.groq.com/docs/rate-limits) and [OpenAI model capabilities](https://developers.openai.com/api/docs/models/gpt-6-luna) before changing IDs.
- Deploy the backend before the browser. The authenticated National plant route requires `projects.import`. Excel also requires `projects.export`. MongoDB must permit the TTL index on `tenderreaderpages.expiresAt`. No manual backfill. Existing projects, masters and inventory remain unchanged.
- A private temporary PDF and the in-memory password support previews until close, replacement, eviction or 30 minutes of inactivity after completion. MongoDB stores page text, coordinates and records for 24 hours, scoped by account, plant, file digest, provider and models. TTL deletion is asynchronous. Close review removes the preview and keeps the checkpoints. Only upload files approved under the organization's document and provider retention policies.
- Jobs and temporary files are process-local. Run on one API instance or use sticky routing. A restart or lost instance requires reselecting the same PDF and provider to recover the saved pages. A user can have one active read and a process can handle two. A single provider call contains at most one JPEG, capped at 3.5 MB raw and 5 MB request size. Page rendering targets 200 DPI within 4,500 pixels per edge and 12 megapixels. Oversized pages and reviews exceeding the 24 MiB working budget require splitting.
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
