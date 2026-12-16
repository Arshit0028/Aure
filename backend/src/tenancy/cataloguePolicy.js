/** Legacy NEMR catalogue remains exactly as stored. National must have explicit ownership. */
export const catalogueIsolationEnabled = () => process.env.NATIONAL_CATALOG_ISOLATION === 'true';
export const NATIONAL_CODE = 'NILS002';
export const LEGACY_CODE = 'NEMR001';
export const sid = value => String(value?._id || value || '');
export function catalogueFilter(working, legacy) {
  if (!working) return { _id: { $in: [] } };
  return sid(working) === sid(legacy) ? { $or: [{ plant: null }, { plant: working }] } : { plant: working };
}
export function ownsCatalogue(plant, working, legacy) {
  return Boolean(working) && (plant ? sid(plant) === sid(working) : sid(working) === sid(legacy));
}
export function nationalStockPairAllowed(itemPlant, warehousePlant, national, working) {
  if (!national) return true;
  const itemNational = sid(itemPlant) === sid(national);
  const warehouseNational = sid(warehousePlant) === sid(national);
  return (!itemNational && !warehouseNational) || (itemNational && warehouseNational && sid(working) === sid(national));
}
