# Sales–Design coordination — incremental implementation

This change extends OrderInquiry, BusinessDocument and existing Sales v2 reports. It does not replace inquiry conversion, quotation ordering, existing customer drawing approvals or the BOM/work-order gates.

- Sales records customer acceptance/rejection against a fingerprint of the currently approved line costing versions, products, quantities and prices.
- Sales requests a technical document with a deadline; assigned Design staff submit a current file revision already in the inquiry document register; Sales reviews it internally or requests a revision. Existing customer approval remains the authority for production.
- Admin, Management and the configured COORDINATOR or SALES_COORDINATOR roles (with sales.read and existing record scope) can see a read-only open document-request queue. Configure roles and scope in the existing admin UI; this PR grants no new data access automatically.
- Confidential salesperson performance is available on Sales dashboard only to ADMIN and MANAGEMENT. It uses existing tenant/owner scoping and the sales report permission.
- Existing inquiry-to-SO conversion is untouched.

## Remaining work before full rollout

- Link inquiry-origin quotations through the existing quotation revision and partial-order services. Existing inquiry conversion is one-inquiry/one-order while quotations can be part-ordered; reconcile these semantics, receipt allocation and retry safety before adding a create-quotation action.
- Confirm late documents after Sales Order conversion, approved work-order revision mapping, and existing transmittal/approval carry-forward with integration tests.
- Expand the coordinator queue to costing requests and customer holds; implement configurable SLA reminders/escalation using the existing job and notification infrastructure.
- Add management target, invoice revenue, division/customer drill-down, time-to-conversion and delay attribution metrics after their business definitions are confirmed.
- Run backend tests, frontend build, permission and workflow regression tests against a staging database. No production data migration or deployment is included.
