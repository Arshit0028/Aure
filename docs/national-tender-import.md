# National project tenders

Open **National Enterprises (NILS002) → Projects → New project**. The first plant keeps its panel order workflow. Existing projects keep their stored BOQ codes and tax settings. No backfill is needed.

## Import and reconcile

1. Select the original PDF, XLSX, XLS or CSV files together in the annexure field. The app accepts up to eight documents, 32 MB each and 64 MB combined. Use one file when the schedule is self-contained. A PDF read supports up to 60 pages per file (up to 24 scanned pages offline without Groq Vision). The combined project allows up to 1,000 draft lines.
2. The project preview opens automatically after inspection. Edit details to correct the suggested header, use Manage files to open mapping and extraction notes, or select Review BOQ. Missing annexures do not block preview. The preview exists only on this page until confirmation. Check the source list, coverage and award references. An award may refer to annexures that are separate files. Missing-name warnings are suggestions based on recognized text and filenames. Compare the actual award to each schedule. Never add an award summary to the individual lines it summarizes.
3. Review the detected draft by file. Open the original page to verify references, units, quantities, printed rates and amounts. If headers are unfamiliar, open advanced mapping, select the sheet or page and map columns. Remove any duplicated rows before validating. Enter missing lines from the original. A damaged scan can leave unrecognized lines or section headings in the draft.
4. Multi-file points and material parents use file prefixes such as S1-12. Keep the S1 / source prefix for per-file GST. Verify each material parent, especially if the takeoff is on a different file. Link unpriced supplies only when the point and quantity are known. Leave quantities described as “as required” in the reference document until confirmed.
5. Confirm a printed amount only when the effective rate rounds back to the displayed rate. Verify the independent base subtotal and GST. Choose GST rounding by file when the contract rounds each annexure separately. If GST is missing, verify it against the contract before treating the subtotal as tax-inclusive. Check completeness before locking.
6. Validate the proposed National masters and confirm creation. Original package files remain separate internal records. A single-file project retains its original approved annexure behavior. File selection and inspection alone do not post to the ledger. Extraction stays on the ERP server. Review page coverage and explain any source corrections before creating the project.

## Project controls

| Area | Operating rule |
| --- | --- |
| Project header | Verify client, tender, award, PO, site, dates and any linked sales order. Use the contractual notification date when calculating deadlines. |
| Contract documents | Record award, PO, BG and agreement separately. An award attachment cannot substitute for approved PO and agreement. Configure expiry dates for bank guarantees. |
| Technical approvals | Submit GTP and drawing revisions for independent approval. Execution uses approved references. |
| BOQ | Use reasoned revisions for changes after lock. Check imported descriptions against source documents. |
| Materials | Approve material plans before posting partial issues. Retrieve the material issue slip from Activity. |
| Expenses | Assign managers, budgets and expense evidence by point. Use posted vendor links for payments already tracked in Accounts. |
| Excess | Above-limit quantities need a reason and approval. An excess request alone moves no inventory and records no execution. Re-submit the actual quantity after approval. |
| Billing | Compare executed, previously billed and current quantities. Verify gross, bill discount and net value. The final bill must reconcile outstanding execution. |
| Completion | Approve the current testing, commissioning and completion certificate revisions before completing the project. |
| Closure | Record post-completion expenses before final admin closure. Resolve outstanding approvals and complete final billing first. |
| Roles | Set optional revision, excess, expense and final-bill approvers in Approval policy. Use eligible National users with approval permission. General approvers apply when no override is set. Requesters cannot self-approve. |
| Reports | Review executed value, net billing vs base BOQ, cost vs budget, completion timing and material fulfilment. The material percentage averages capped fulfilment across planned lines to avoid summing unlike units. Export the full registers to Excel and the project summary to PDF. |

## Release verification

Run the repository's release verification with locked dependencies, OCR self-test, replica-set MongoDB and Chromium. Check upload limits at the reverse proxy as well as the API. Test a single file, a mixed package, the original-file checksums after creation and isolation from the first plant. Verify both OCR engines on representative scans. Keep document approval and production posting separate from parser testing.
