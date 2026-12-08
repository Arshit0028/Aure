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
