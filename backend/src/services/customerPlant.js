import mongoose from 'mongoose';

const conflict = () => Object.assign(new Error('Customer ownership could not be verified for this plant.'), {
  code: 'CUSTOMER_PLANT_MISMATCH', status: 409, statusCode: 409, expose: true
});

export function customerOwner(plant) {
  if (!mongoose.models.Customer?.schema.$plantScoped) return {};
  const id = plant?._id || plant;
  if (!mongoose.isObjectIdOrHexString(id)) throw conflict();
  return { plant: new mongoose.Types.ObjectId(String(id)) };
}

// Pin the owner even in background jobs with no request context.
export function customerFilter(customer, plant) {
  return { _id: customer?._id || customer, ...customerOwner(plant) };
}

export async function adjustCustomerBalance(customer, plant, amount, options = {}) {
  const result = await mongoose.model('Customer').updateOne(
    customerFilter(customer, plant), { $inc: { outstanding: amount } }, options
  );
  if (result.matchedCount !== 1) throw conflict();
  return result;
}
