import mongoose from 'mongoose';

/**
 * Indexes the screens' own queries need (round 72).
 *
 * Every list in the ERP is "the newest first, filtered by status or party". With a few hundred
 * records any of them is quick; the shape that hurts arrives later, quietly:
 *
 *   - a sort with no index behind it is done in memory. MongoDB allows 32 MB for that and then
 *     refuses the query outright, so a list that is merely slow at ten thousand rows *fails* at a
 *     hundred thousand — and the screen shows an error nobody can explain;
 *   - the audit trail had no index at all on the field it is sorted by, so opening it read every
 *     row in the collection.
 *
 * Measured on a loaded copy (fifty thousand audit rows, twenty thousand journals, a hundred
 * thousand stock movements), these are the queries that were scanning or sorting in memory. Each
 * index below was added because an explain said so, not in case.
 *
 * They are created in the background and are safe to add to a live database: MongoDB keeps
 * answering while it builds. Creating one that already exists does nothing. A failure here is
 * logged and never stops the server — an index is a speed-up, not a correctness rule.
 */
const INDEXES = [
  /* The audit trail: read newest-first, and per record on a document's history panel. */
  ['AuditEvent', { createdAt: -1 }, { name: 'audit_recent' }],
  ['AuditEvent', { entityType: 1, entityId: 1, createdAt: -1 }, { name: 'audit_by_record' }],
  ['AuditEvent', { module: 1, createdAt: -1 }, { name: 'audit_by_module' }],

  /* Order, purchase and requisition lists: newest first, filtered by status. */
  ['SalesOrder', { date: -1, createdAt: -1 }, { name: 'so_recent' }],
  ['SalesOrder', { status: 1, date: -1 }, { name: 'so_status_recent' }],
  ['PurchaseOrder', { date: -1 }, { name: 'po_recent' }],
  ['PurchaseOrder', { status: 1, date: -1 }, { name: 'po_status_recent' }],
  ['MaterialRequest', { createdAt: -1 }, { name: 'mr_recent' }],
  ['MaterialRequest', { status: 1, createdAt: -1 }, { name: 'mr_status_recent' }],
  ['MaterialRequest', { 'assignment.to': 1, status: 1 }, { name: 'mr_assigned' }],
  ['WorkOrder', { status: 1, createdAt: -1 }, { name: 'wo_status_recent' }],
  ['WorkOrder', { productionStage: 1, requiredBy: 1 }, { name: 'wo_stage_due' }],
  ['Grn', { status: 1, date: -1 }, { name: 'grn_status_recent' }],

  /* Receivables and payables: what is open, oldest due first — the ageing and follow-up screens. */
  ['SalesInvoice', { status: 1, outstanding: 1, dueDate: 1 }, { name: 'ar_open_by_due' }],
  ['SalesInvoice', { customer: 1, status: 1, dueDate: 1 }, { name: 'ar_by_customer' }],
  ['SalesInvoice', { date: -1 }, { name: 'invoice_recent' }],
  ['VendorBill', { status: 1, outstanding: 1, dueDate: 1 }, { name: 'ap_open_by_due' }],
  ['VendorBill', { supplier: 1, status: 1 }, { name: 'ap_by_supplier' }],
  ['CustomerReceipt', { customer: 1, date: -1 }, { name: 'receipt_by_customer' }],
  ['SupplierPayment', { supplier: 1, date: -1 }, { name: 'payment_by_supplier' }],

  /* The ledger: the trial balance and every report read posted entries by date. */
  ['JournalEntry', { status: 1, date: 1 }, { name: 'je_posted_by_date' }],
  ['JournalEntry', { date: -1 }, { name: 'je_recent' }],
  ['JournalEntry', { 'lines.account': 1, date: 1 }, { name: 'je_by_account' }],
  ['JournalEntry', { 'lines.party': 1, date: 1 }, { name: 'je_by_party' }],

  /* Stock: a movement history is read per item and store, newest first. */
  ['StockLedgerEntry', { postedAt: -1 }, { name: 'stock_recent' }],
  /*
   * Stock on hand works out, for each item–store–batch, when it first came in and when it was
   * last issued, so it can say which batch the next issue draws from. It read every movement
   * ever posted to answer it — two hundred thousand documents fetched to produce forty-two rows.
   * These four fields in this order cover the whole query, so it is answered from the index and
   * no document is read at all.
   */
  ['StockLedgerEntry', { item: 1, warehouse: 1, batchNo: 1, postedAt: 1 }, { name: 'stock_fifo_position' }],
  /*
   * Stock on hand also totals what each item has ever been issued, returned and received, and
   * when it last moved. Same story: every movement read to produce one row an item. These five
   * fields cover that sum too, so it is answered from the index.
   *
   * Both of these grow with the movement history and will slow again as it grows — the lasting
   * answer is a running total kept on the item, which is a change to how stock is recorded and
   * is noted in the report rather than made here.
   */
  ['StockLedgerEntry', { item: 1, direction: 1, movementType: 1, quantity: 1, postedAt: 1 }, { name: 'stock_totals_by_item' }],
  ['StockBalance', { warehouse: 1, quantity: -1 }, { name: 'stock_by_store' }],

  /* Follow-ups and the dispatch desk. */
  ['PaymentFollowUp', { customer: 1, at: -1 }, { name: 'followup_by_customer' }],
  ['PaymentFollowUp', { nextFollowUpOn: 1 }, { name: 'followup_due' }],
  ['Shipment', { status: 1, createdAt: -1 }, { name: 'shipment_status_recent' }],
];

/**
 * Creates the ones that are missing. Called once at start-up, after the models are registered.
 * Returns what it did, for the log.
 */
export async function ensurePerformanceIndexes() {
  const started = Date.now();
  const made = [];
  const have = [];
  const failed = [];

  /* Group by collection, so each one is asked ONCE what it already has. Creating an index that
     is already there still costs a round trip, and on a hosted database twenty-nine of those is
     seconds of waiting to be told nothing needs doing. */
  const byModel = new Map();
  for (const [modelName, keys, opts] of INDEXES) {
    if (!byModel.has(modelName)) byModel.set(modelName, []);
    byModel.get(modelName).push([keys, opts]);
  }

  const shape = (keys) => Object.entries(keys).map(([k, v]) => `${k}:${v}`).join(',');

  for (const [modelName, wanted] of byModel) {
    const model = mongoose.models[modelName];
    if (!model) continue;
    let existing = new Set();
    try {
      for (const ix of await model.collection.indexes()) existing.add(shape(ix.key));
    } catch {
      /* A collection that does not exist yet has no indexes; create them and let it be made. */
    }
    for (const [keys, opts] of wanted) {
      if (existing.has(shape(keys))) { have.push(`${modelName}.${opts.name}`); continue; }
      try {
        await model.collection.createIndex(keys, { background: true, ...opts });
        made.push(`${modelName}.${opts.name}`);
      } catch (err) {
        const msg = String(err?.message || err);
        /* The same index under a name a model declared itself: the query is covered either way. */
        if (/already exists with a different name|same name.*different|IndexOptionsConflict/i.test(msg)) have.push(`${modelName}.${opts.name}`);
        else failed.push(`${modelName}.${opts.name}: ${msg.slice(0, 120)}`);
      }
    }
  }
  return { made, have, failed, ms: Date.now() - started };
}

export default { ensurePerformanceIndexes, INDEXES };
