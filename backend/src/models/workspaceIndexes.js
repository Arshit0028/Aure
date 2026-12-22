// Explicit allowlist shared by the schemas and the additive, pre-deploy migration.
// The threshold predicates precede plant because the legacy catalogue includes null.
export const workspaceIndexes = {
  items: [
    ['active_reorder_plant', { isActive: 1, reorderLevel: 1, plant: 1 }],
    ['active_minimum_plant', { isActive: 1, minStock: 1, plant: 1 }],
  ],
  stockbalances: [
    ['stock_age_store', { lastMovementAt: 1, warehouse: 1, quantity: 1 }],
  ],
  nationalprojects: [
    ['project_plant_recent', { plant: 1, updatedAt: -1, _id: -1 }],
  ],
};

export function registerWorkspaceIndexes(schema, collection) {
  for (const [name, keys] of workspaceIndexes[collection]) schema.index(keys, { name });
}
