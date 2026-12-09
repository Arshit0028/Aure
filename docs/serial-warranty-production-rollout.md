# Production release acceptance checklist (PR 24)
Source: Aure Sales, Design & Warranty Update, 7 Dec 2026. Preserve existing enquiry, sales, approval, job, production, procurement and accounting routes. Individual sales performance is ADMIN/MANAGEMENT only per later user instruction.

## Before production
- Review GitHub Actions on the final head: backend syntax, full backend test command, both frontend builds. These are not live MongoDB or browser E2E certification.
- Use a disposable replica-set staging DB. For mail, the testers sign in with Google (their work address verified by an admin in Setup > Mail > Google addresses), so documents go out from their own Gmail — the ERP has no company mailbox (SMTP) since round 121; test all eight features: product picker/document references, new vendor upload/submission/approval/blocking and RFQ/PO enforcement, complete numbered technical header, coordinator scope and assignment/due date, private salesperson metrics, standard and panel quotation PDF, unit labels plus serial PDI/dispatch/invoice linkage, per-unit partial dispatch and warranty after closure.
- Test concurrent shipment/invoice selection, two orders with same SKU, split work orders, serial counts, short-close/cancel/returns/amendments, and cross-plant and cross-floor authorization. Review PDFs with many units.
- Back up DB and record current deployed SHA. Run setup:design-coordinator without --apply first, then apply in staging. Assign role, plant, floor in Setup > Access; do not grant design.approve merely for assignment.
- New vendor drafts are blocked from procurement. Legacy suppliers without a registration status are eligible in compatibility mode so a deployment does not halt buying. Verify their registration records and obtain approval; then set SUPPLIER_REGISTRATION_STRICT=on. No blanket auto-approval. Existing PO receipts and billing are not changed.
- Confirm structured warranty months agree with the actual customer contract. Existing approved terms must not be silently rewritten. New default template source uses actual dispatch; existing approved templates require their normal revision/approval workflow if they still say delivery.
- Check historical data with the migration before any live write. Run from backend with the approved environment. Never put credentials or customer manifests in Git.

## Historical reconciliation
```sh
npm run backfill:product-serials
npm run backfill:product-serials -- --manifest /secure/verified-serials.json
npm run backfill:product-serials -- --manifest /secure/verified-serials.json --database YOUR_VERIFIED_DB --apply
```
The first two commands are preview only. Apply only after backup, staging dry run, authorized review, and pausing affected workflows. The script flags historical WOs/shipments/invoices requiring evidence; it does not manufacture historical serials or dates. Example manifest shape (illustrative, replace every value with actual verified record):
```json
[{"orderNumber":"SO/2026/00001","warrantyMonths":12,"evidence":"Verified nameplate, dispatch and SO contract references","units":[{"number":"ACTUAL-NAMEPLATE","line":"SO_LINE_OBJECT_ID","workOrder":"WO_OBJECT_ID","shipment":"SHIPMENT_OBJECT_ID"}]}]
```
Re-run dry run and reconcile counts, actual gate-out dates and expiry. Historical invoice PDFs are not silently changed. The migration is not a production migration run by GitHub Actions.

## Known rollout limitations
New uploaded PDI reports record the serial numbers selected by the inspector; the original uploaded PDF is not rewritten. Actual nameplate printing is a plant operation. Historical evidence and assigned users are not available to the repository connector. Confirm SMTP delivery rather than treating queued email as delivered. Run full staging E2E before merging. Do not merge if CI fails or data reconciliation/permissions fail.
