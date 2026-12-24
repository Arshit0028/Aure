// Evidence is deliberately separate from permission to migrate.
export function assessOwner(customer, evidence, validPlants) {
  const links = new Set(evidence);
  if (customer.plant) links.add(String(customer.plant));
  if (!links.size) return 'NO_EVIDENCE';
  if ([...links].some(id => !validPlants.has(id))) return 'UNKNOWN_PLANT';
  if (links.size !== 1) return 'SPLIT_OR_CONFLICT';
  return customer.plant ? 'ASSIGNED' : 'REVIEW_SINGLE_PLANT';
}

export async function auditOwners(db, models, env) {
  const plants = new Map();
  for await (const p of db.collection('plants').find({}, {projection:{code:1,isActive:1}})) {
    const key = 'ACCOUNTS_EMAIL_' + p._id;
    plants.set(String(p._id), {code:p.code, active:p.isActive !== false, key, configured:Boolean(env[key]?.trim()), assigned:0, review:0});
  }
  if (!plants.size) throw new Error('No plants found. Verify the named database.');
  const byCustomer = new Map();
  const scans = Object.values(models)
    .filter(m => m.schema.path('customer')?.options?.ref === 'Customer')
    .map(m => [m.collection.name, [], '$customer']);
  scans.push(['journalentries', [{$unwind:'$lines'}, {$match:{'lines.partyType':'Customer'}}], '$lines.party']);
  for (const [collection, stages, field] of scans) {
    const pipeline = [...stages, {$match:{[field.slice(1)]:{$ne:null}}},
      {$group:{_id:{id:field, plant:'$plant'}}}];
    for await (const {_id} of db.collection(collection).aggregate(pipeline, {allowDiskUse:true})) {
      const id = String(_id.id);
      if (!byCustomer.has(id)) byCustomer.set(id, new Set());
      byCustomer.get(id).add(String(_id.plant || 'missing'));
    }
  }
  const review = [];
  for await (const c of db.collection('customers').find({}, {projection:{plant:1,outstanding:1}})) {
    const id = String(c._id);
    const links = byCustomer.get(id) || new Set();
    const status = assessOwner(c, links, plants);
    if (status === 'ASSIGNED') plants.get(String(c.plant)).assigned++;
    else {
      if (c.plant) links.add(String(c.plant));
      for (const key of links) if (plants.has(key)) plants.get(key).review++;
      review.push({id, status, plants:[...links], hasBalance:Number(c.outstanding || 0)!==0});
    }
    byCustomer.delete(id);
  }
  for (const [id, links] of byCustomer) review.push({id,status:'MISSING_MASTER',plants:[...links]});
  return {plants:[...plants.values()], review};
}
