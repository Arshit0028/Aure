# Sales–Design coordination — rollout and verification

This PR extends existing inquiry, quotation, Sales Order, work-order document and approval services without replacing standalone quotation partial ordering or engineering gates.

## Integration

- Sales records customer costing acceptance against exact versions and quantities, then creates a linked quotation draft using the existing quotation engine. The link persists through revisions. A unique root and the existing unique SalesOrder.inquiry reference prevent parallel conversion. Linked quotations require a full order (the existing one-inquiry/one-SO contract); standalone quotations retain partial ordering.
- At order creation the accepted quotation and approved inquiry are validated; the source inquiry, line BOM references and quote receipt linkage travel through the existing punch service. Customer documents and design approval history use the existing idempotent carry-forward service; a failed carry must be retried before confirmation. Documents retain source version and approval. The original inquiry remains the history.
- Work orders automatically display/download current approved technical documents from their linked Sales Order using a WO-scoped read endpoint. This is an order-level reference, not a substitute for product-specific engineering revision approval; the existing drawings-to-work-order release action remains authoritative.
- The coordinator queue includes costing/design work and explicit document requests. Automated overdue reminders use the existing order automation settings (repeat interval, escalation threshold, cap and age limit); the scheduler starts with the API and can be disabled using INQUIRY_REMINDERS=off. Notification recipient resolution checks plant and floor.
- ADMIN and MANAGEMENT alone can view individual salesperson analytics; additional target, invoice revenue and delay attribution metrics remain outside this change.

## Required pre-merge verification

Use a disposable replica-set test database, never production data. Run backend tests and frontend build; then verify:
1. Create inquiry; send to Design; assign engineer; complete costing; reject and accept the exact latest costing.
2. Create quotation twice; verify one root; edit commercial terms; revise and send. Change costing and confirm the old quotation cannot be sent or converted.
3. Request GTP and drawing with deadline; submit, reject, upload new version and accept internally; confirm only technical customer-approved files qualify.
4. Attempt partial conversion of linked quote (blocked); standalone quote partial conversion still works. Place full accepted quotation; repeat concurrently; verify exactly one order and linked quote, inquiry, line BOM and receipt records.
5. Verify SO customer-approved document status/source version and design history, retry on a simulated carry failure, then confirm. Verify WO order-document list and download; a different plant/floor and unapproved or superseded doc must be refused. Confirm existing design revision, BOM approval and release rules still work.
6. Test reminder due date, repeated scans from multiple processes, escalation recipients, resolution and configuration switches.
7. Verify ordinary Sales/Design users cannot access individual performance API and coordinator visibility stays within assigned scope.

The full application build and database/browser E2E suite require a runnable checkout and staging data. The three pure policy suites were run on Node v22.16.0 using six files whose Git blob hashes matched the PR: seven tests passed, zero failed. They cover costing revisions, request transitions, role rules, quotation line identity, full conversion and reminder timing. These are not database/browser E2E tests. The PR must remain draft until checks and staging scenarios are verified.
