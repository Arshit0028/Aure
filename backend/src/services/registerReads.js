// Only explicit register requests opt in. Full lists are still used by forms,
// exports and integrations. Never pass request fields to select() or populate().
const profiles = new Map([
  ['purchaseOrders', ['PurchaseOrder', 'number supplier date expectedDate grandTotal receiptStatus billingStatus status poType manual materialRequests materialRequest']],
  ['servicePurchaseOrders', ['PurchaseOrder', 'number supplier date expectedDate grandTotal receiptStatus billingStatus status salesOrder workOrder']],
  ['grns', ['Grn', 'number supplier warehouse date gateEntryNumber supplierDcNumber qcStatus status']],
  ['vendorBills', ['VendorBill', 'number supplierBillNo supplier date grandTotal outstanding match.status status']],
  ['shipments', ['Shipment', 'number customer date transporter vehicleNumber lrNumber status']],
  ['boms', ['Bom', 'number code item customerName customerCode salesOrderNumber version kind status']],
]);

export function registerRead(modelName, register, populate) {
  const profile = profiles.get(register);
  if (!profile || profile[0] !== modelName) return { populate };
  const fields = profile[1].split(' ');
  const projection = Object.fromEntries(fields.map(key => [key, 1]));
  if (modelName === 'Bom') {
    // Keep the whole component list in the detail response only.
    projection.componentCount = { $cond: [{ $isArray: '$components' }, { $size: '$components' }, 0] };
  }
  return { projection, populate: populate.filter(p => fields.includes(p.path)) };
}
