import mongoose from 'mongoose';
import { NATIONAL_CODES, NEMR_CODES, resolveWorkspaceIds } from '../tenancy/plantCodes.js';

// Never cache an alias across requests. Renaming a plant keeps its ID and
// must not leave a process with a stale ownership map.
export async function shopfloorPlantIds(store) {
  if (!mongoose.models.Plant || mongoose.connection.readyState !== 1) return {};
  if (store?.workspaceOwners) return store.workspaceOwners;
  const lookup = mongoose.models.Plant.collection.find(
    { code: { $in: [...NATIONAL_CODES, ...NEMR_CODES] }, isActive: { $ne: false } },
    { projection: { _id: 1, code: 1 } }
  ).toArray().then(resolveWorkspaceIds);
  if (store) store.workspaceOwners = lookup;
  return lookup;
}
