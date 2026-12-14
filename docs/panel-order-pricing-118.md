# Round 118 — panel orders priced from the customer's price list, order-level PRs, sub-panel ranges

## Why

Checked against a real order (JST Nagpur Cell Line, Jupiter Renewable: 64 panel sheets, no panel
schedule, the price schedule as a separate PO document):

1. **Quantity bug.** `UPS SDB PANEL-12.1 TO 12.7` was punched as **1** panel instead of 7. The range
   was read with the decimals stripped ("12 TO 12"). The order came out at 81 panels for 87 ordered,
   and nothing warned. Fixed in `panelBoq.rangeQty` (sub-panels 12.1 … 12.7 → 7; a year range
   "2024-2026" is not a count; a range across parents "12.1 TO 13" counts nothing).
2. **Prices were typed by hand**, one per panel line (64 here), from the PO. Now the customer's
   price schedule prices the order.
3. **PRs were per work order only.** A 64-line order meant 64 trips to the material check. The
   store's bulk raise also capped silently at 50 work orders.

## What

**Price list reader** — `services/panelPrices.js` (pure, no database). It finds the price sheet by
its headings (Description · Rate each · Qty · Amount; "Description (as in PO)", "BOQ sheet",
"Status"). It reads money as typed (₹, Rs., /-, Indian commas). It reads the Grand total, Less
discount and Net total rows, then checks what a buyer would:

- rate × qty = amount on each line
- the lines against the grand total
- the quantities against the printed total quantity
- the discount: printed % against printed amount. The **amount decides**, so the order's net is the
  PO's net.

Matching price lines to panels is one to one, best match first:

- **SHEET** — the price line names the BOQ sheet. Taken.
- **EXACT** — `nameScore` 1. Taken.
- **CLOSE** — ≥ 0.8. Offered, and must be confirmed on screen.

`PANEL-1` never matches `PANEL-12`, and `12.1` never matches `12.10`.

**Punch from BOQ** (`/panel-orders/boq/preview`, `/boq/order`)

- An optional second file `prices` can be sent; a price sheet inside the BOQ workbook is also found.
- Each line takes the listed rate unless Sales types another.
- `lines.panel.price` records where the rate came from: `PRICE_LIST` (file / sheet / row / how), or
  `MANUAL` with the listed rate kept beside it. The server re-reads the file to decide this; it does
  not trust the screen.
- One discount % applies to every line, defaulting to the PO's effective %.
- A quantity the BOQ only assumed (no schedule, title or range) takes the price list's. Any other
  difference is named.
- A price line marked Removed starts unticked.

**Re-price an existing order** — `POST /panel-orders/orders/:id/prices/preview`, then
`POST /orders/:id/prices`.

- A draft is changed through `orderService.updateOrder`, the same path as the order screen.
- A confirmed order is changed through `o2c/amend.amendOrder`: numbered, a reason of at least 10
  characters, and back to Design for technical review.
- Invoiced and cancelled orders are refused.
- The `updatedAt` from the preview guards against overwriting a change made in between.
- Only lines that change are sent.
- Permission: `sales.order.edit`, the same as editing or amending.

**Order-level purchase requisitions** — `POST /panel-orders/orders/:id/requisitions`.

- One requisition per open work order of the order, or of the chosen lines. It goes through the
  store's own `raisePrsFromShortages` → `raiseRequisition`, so the per-work-order lock, the O2C
  release gates and the netting of free stock and open requisitions all still apply.
- Batched by 50 so none is dropped.
- Optionally sent to the purchase desk at once.
- Each work order's outcome is reported: sent / draft / nothing short / not raised (with reason).
- An unconfirmed order, or one with no open work order, is refused with what to do.
- Permission: `inventory.create` / `inventory.update`, as for the shortage list.

**Panels board** — the board now shows:

- the order value
- lines without a rate
- each line's value, rate, discount and price source
- each work order's PR chips
- a Purchase-requisitions step and tile
- an **Update prices** drawer (diff of current → listed → new, before → after value, the amendment
  reason when the order is confirmed)
- **Raise PRs**, for all lines or for the selected ones

**Frontend look.** The BOQ order screen and the panels board use an Apple-style theme scoped to
`.apl` (`styles/apple-panel-orders.css`), so nothing else changes:

- grouped inset cards, hairline separators, large titles, a segmented filter
- pill buttons and a frosted sticky summary bar (gross · discount · net before GST)
- a review sheet before the order is created
- Apple system colours in both the light and dark themes

The screen's arithmetic is in `lib/boqOrderPricing.js`, tested to match `salesTotals`.

## Data

`SalesOrder.lines.panel.price` (additive; older lines have none). No migration. No existing
document is rewritten.

## Tests

- `backend/test/production/r118.test.js` — 22 tests:
  - ranges
  - the reader, the checks, money formats and matching
  - the BOQ priced from the PO
  - the PO's net reproduced by the per-line discount
  - re-pricing a draft (edit), and a confirmed order (amendment, reason required)
  - stale preview, invoiced order, foreign line, nothing to change
  - PRs: 64 work orders → calls of 50 + 14, outcomes; refusals
  - the punch with listed / typed / removed lines

  The services the actions hand over to are stand-ins (`panelOrders.seams`).
- `frontend/test/boqOrderPricing.test.js` — 8 tests.
- Full backend suite: 699 tests, 0 failing. The frontend production build succeeds.

## Not verified here

No MongoDB was reachable from the build environment. The new actions were exercised with stubbed
models, not against a live replica set. Before release, try the following on staging:

- punch the JST Nagpur BOQ with its price schedule
- re-price a draft order and a confirmed order
- raise PRs for an order with more than 50 open work orders
