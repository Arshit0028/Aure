import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import '../models/index.js';
import { auditOwners } from '../services/customerOwnershipAudit.js';

// Use the driver directly to avoid Mongoose index creation and default filters.
const client = new mongoose.mongo.MongoClient(process.env.MONGO_URI);
try {
  await client.connect();
  const report = await auditOwners(client.db(), mongoose.models, process.env);
  console.log(JSON.stringify(report, null, 2));
  if (report.review.length) process.exitCode = 2;
} finally {
  await client.close();
}
