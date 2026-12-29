// Previously released work and make-to-stock jobs keep their existing controls.
export const ON_FLOOR = ['RELEASED', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED', 'CLOSED'];
export const BUILT_OR_BUILDING = ['IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];

export function awaitingHandover(wo, lifecycle) {
  return Boolean(wo.salesOrder && lifecycle && lifecycle.enforced !== false && !lifecycle.productionHandover?.at
    && !ON_FLOOR.includes(wo.status) && !BUILT_OR_BUILDING.includes(wo.productionStage));
}

export function queueFilters(query) {
  const result = {};
  for (const [param, field] of [['customer', 'customer'], ['product', 'item']]) {
    const value = query[param];
    if (value == null || value === '') continue;
    if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) {
      throw Object.assign(new Error(`Invalid ${param} filter.`), { status: 400, statusCode: 400, expose: true });
    }
    result[field] = value;
  }
  return result;
}

// Resolve options from the entire authorized result set, before pagination.
// Product choices follow the customer, while customers stay independently selectable.
export async function queueOptions(WorkOrder, Customer, Item, scope, customer) {
  const products = customer ? { $and: [scope, { customer }] } : scope;
  const [customers, items] = await Promise.all([
    WorkOrder.distinct('customer', scope).then(ids => Customer.find({ _id: { $in: ids.filter(Boolean) } }).select('name code').sort({ name: 1, _id: 1 }).lean()),
    WorkOrder.distinct('item', products).then(ids => Item.find({ _id: { $in: ids.filter(Boolean) } }).select('name sku').sort({ name: 1, _id: 1 }).lean()),
  ]);
  return { customers, products: items };
}
