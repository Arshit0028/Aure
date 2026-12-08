# Industrial serial numbering
New generated serials use PLANT_CODE/YYYY/MM/SO_SEQUENCE/UNIT_SEQUENCE (IST order date; unit sequence across entire SO). The existing serial _id, item/line mapping, WO, inspection, invoice, shipment and warranty links stay intact. Once established, the prefix is frozen; the sequence includes voided records. Custom SO numbers retain their full escaped identity when they cannot safely be reduced to a standard suffix.

## Existing data
Run from repository root or backend. Preview first:
```sh
npm run migrate:serial-format -- --order SO/2026/00010
```
Only previously auto-generated, allocated, unpublished serials with no assignment, shipment, historical evidence or downstream references qualify. A human must confirm physical labels and external documents have not been issued. Backup the database and pause affected workflows before apply. Use the actual database name printed by preview:
```sh
npm run migrate:serial-format -- --order SO/2026/00010 --database YOUR_DB --confirm-unissued --apply
```
Remove --order only after reviewing all orders. The migration is transactional per SO, records the old number as previousNumber and leaves internal IDs and warranty dates untouched. Existing assigned, dispatched, voided and verified historical serials are protected and should not be silently relabelled. Review any protected or conflict records manually. Re-running the preview will not reassign converted numbers. No production migration is performed by CI.

## Automatic assignment
New SOs reserve one serial per eligible manufactured unit on initial save, independently of SO confirmation. Draft edits reconcile unused allocations; retired numbers are not reused. A new SO-linked WO takes the next unused serials for its exact line in the same transaction as WO creation. Same SKU on multiple lines requires an explicit line. Standalone stock WOs and non-unit/service lines do not invent an SO reference. Existing untracked historical orders need verified reconciliation, and cancelled/issued units are not automatically recycled.

After backup and a verified dry run, reconcile old eligible SOs with backfill:product-serials and renumber unpublished allocations with migrate:serial-format **before** assigning them to existing WOs. Preview `npm run backfill:wo-serials` (optionally `-- --wo WO/...`); apply `npm run backfill:wo-serials -- --database YOUR_DB --confirm-unissued --apply` only when physical labels have not been issued, production is paused and proposed mapping is reviewed. Existing started or documented WOs require manual reconciliation. Preview candidates for multiple WOs can overlap, so check final transactional assignment counts after apply; no unit is assigned twice.

## Repair pre-production legacy orders
A legacy SO with zero serial records and only unstarted, draft planning WOs can now be reconciled in one transaction. Dry run: `npm run backfill:product-serials -- --order-id YOUR_SO_ID`. Verify database name, expected unit count and planned WO count. After backup, verify no external labels were issued, pause affected workflows, then apply: `npm run backfill:product-serials -- --order-id YOUR_SO_ID --database YOUR_DB --confirm-unissued --apply`. Existing documents and production evidence still require manual reconciliation. No generated warranty date is inferred. Explicitly selected missing orders and zero eligible units return review errors.
