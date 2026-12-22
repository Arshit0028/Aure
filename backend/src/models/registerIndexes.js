// Optional, additive indexes for the first page of each plant's register.
// These are installed only by the explicit migration, never on application boot.
const newest = () => [['plant_register_recent', { plant: 1, createdAt: -1 }]];

export const registerIndexes = {
  purchaseorders: newest(),
  grns: newest(),
  vendorbills: newest(),
  shipments: newest(),
  boms: newest(),
  salesorders: [
    ['plant_design_orders_recent', { plant: 1, date: -1, createdAt: -1, _id: -1 }],
  ],
};
