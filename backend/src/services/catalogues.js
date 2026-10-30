/**
 * The Item Master and the Product Master.
 *
 * Both live in the `items` collection, on purpose: a BOM line, a stock balance,
 * a ledger row, a quotation line and a work order all point at one Item, and a
 * finished transformer is stocked, issued and dispatched like any other row. Two
 * collections would mean two records for one thing, and every one of those
 * documents choosing between them.
 *
 * What keeps them apart is `isProduct`, and everything here exists so that the
 * flag is enforced by the server rather than remembered by each screen:
 *
 *   - the two scopes every master endpoint and import uses;
 *   - the rule that an ordinary edit never moves a row from one master to the
 *     other (that is POST /masters/items/:id/catalogue, which checks BOMs and
 *     saleability first);
 *   - two read-only views, `item_master` and `product_master`, so the database
 *     itself shows them apart (MongoDB Atlas lists them beside `items`).
 */
import { badRequest } from '../utils/errors.js';

/* `$ne: true` and not `false`: rows written before the flag existed have no field at all. */
export const MATERIALS = Object.freeze({ isProduct: { $ne: true } });
export const PRODUCTS = Object.freeze({ isProduct: true });

export const isProductRow = (item) => item?.isProduct === true;
export const masterName = (item) => (isProductRow(item) ? 'Product Master' : 'Item Master');

/**
 * An edit that would move a row between the masters is refused by name; one
 * that sends the flag back unchanged (a form saving the record it loaded) is fine.
 */
export function keepCatalogue(doc, body) {
  if (!body || !Object.hasOwn(body, 'isProduct')) return;
  if (Boolean(body.isProduct) !== isProductRow(doc)) {
    throw badRequest(
      isProductRow(doc)
        ? `${doc.sku} is in the Product Master. Taking it out is "Move to Item Master" on the product page, which checks its BOMs and saleability first.`
        : `${doc.sku} is in the Item Master. Moving it to the Product Master is done with "Add from Item Master" on the Product Master.`,
    );
  }
  delete body.isProduct;
}

export const CATALOGUE_VIEWS = Object.freeze([
  { name: 'item_master', pipeline: [{ $match: { isProduct: { $ne: true } } }] },
  { name: 'product_master', pipeline: [{ $match: { isProduct: true } }] },
]);

/**
 * Creates (or corrects) the two read-only views on `items`. They hold no data —
 * MongoDB evaluates them on read — so creating them moves and copies nothing.
 * Never fails startup: an account without the right to create collections gets
 * a warning, and the ERP runs exactly as before.
 */
export async function ensureCatalogueViews(db, log = console) {
  const existing = new Map((await db.listCollections({}, { nameOnly: false }).toArray()).map((c) => [c.name, c]));
  const done = [];
  for (const v of CATALOGUE_VIEWS) {
    const have = existing.get(v.name);
    try {
      if (!have) {
        await db.createCollection(v.name, { viewOn: 'items', pipeline: v.pipeline });
        done.push(`${v.name} created`);
      } else if (have.type !== 'view') {
        log.warn?.(`"${v.name}" exists as a collection, not a view — left as it is`);
      } else if (have.options?.viewOn !== 'items' || JSON.stringify(have.options?.pipeline) !== JSON.stringify(v.pipeline)) {
        await db.command({ collMod: v.name, viewOn: 'items', pipeline: v.pipeline });
        done.push(`${v.name} updated`);
      }
    } catch (err) {
      log.warn?.(`could not create the read-only view "${v.name}": ${err.message}`);
    }
  }
  return done;
}
