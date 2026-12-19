import mongoose from 'mongoose';
import { NATIONAL_CODE, LEGACY_CODE } from '../tenancy/cataloguePolicy.js';

// Resolve actual active plant IDs rather than trusting category text or a request header.
export async function shopfloorPlantIds() {
  if (!mongoose.models.Plant || mongoose.connection.readyState !== 1) return {};
  const plants = await mongoose.models.Plant.collection.find(
    { code: { $in: [NATIONAL_CODE, LEGACY_CODE] }, isActive: { $ne: false } },
    { projection: { _id: 1, code: 1 } }
  ).toArray();
  return { national: plants.find(p => p.code === NATIONAL_CODE)?._id,
    nemr: plants.find(p => p.code === LEGACY_CODE)?._id };
}
