import { customerOwner } from './customerPlant.js';
import mongoose from 'mongoose';
import { customerFieldsFromLead, fillCustomerAddressFromLead } from './partyAddress.js';

/**
 * Keeps a lead and its customer record in step.
 *
 * A quotation is addressed to a Customer, not to a Lead — the customer carries the GSTIN,
 * the billing address, the credit limit and the receivable account. So an enquiry that never
 * becomes a customer record is a dead end: the salesperson gets as far as raising a
 * quotation and then has to stop and create a master in another screen.
 *
 * Creating one with the lead removes that step. The record starts as a prospect with a zero
 * credit limit, which is exactly what an unqualified enquiry is, and it hardens into a real
 * customer as the lead progresses. The alternative — creating it only on conversion — means
 * the quotation screen has nothing to point at during the part of the process where
 * quotations actually get written.
 */

/** Next free CUST-nnn, falling back to a timestamp if the series is unavailable. */
async function nextCustomerCode() {
  const Customer = mongoose.model('Customer');

  try {
    const { nextNumber } = await import('./numberSeries.js');
    const generated = await nextNumber('Customer');
    if (generated) return generated;
  } catch {
    // No series configured for Customer — derive one from what already exists.
  }

  if (Customer.schema.$plantScoped) return 'CUST-' + new mongoose.Types.ObjectId();
  const last = await Customer.findOne({ code: /^CUST-\d+$/ })
    .sort({ code: -1 })
    .select('code')
    .lean();

  const n = last ? Number(String(last.code).split('-')[1]) + 1 : 1;
  return `CUST-${String(n).padStart(3, '0')}`;
}

/**
 * Creates the customer record behind a lead, or links an existing one.
 *
 * Matching is by GSTIN first and name second: a GSTIN is unique to a legal entity, while a
 * name match is a guess. When a name matches an existing customer the lead is linked to it
 * rather than a near-duplicate being created, because two customers called "Shivalik Foods"
 * is a reconciliation problem nobody wants at invoice time.
 */
export async function ensureCustomerForLead({ lead, actor, session }) {
  const owner = customerOwner(lead.plant);
  if (lead.customer) {
    if (owner.plant && !await mongoose.model('Customer').exists({ _id: lead.customer, ...owner }).session(session || null))
      throw Object.assign(new Error('Choose a customer in the lead’s plant.'), { status: 409, statusCode: 409 });
    /* Already linked: still give the customer the lead's address where it has none. */
    const filled = await fillCustomerAddressFromLead({ lead, actor, session }).catch(() => ({ updated: [] }));
    return { customer: null, created: false, reason: 'already linked', addressFilled: filled.updated };
  }

  const Customer = mongoose.model('Customer');
  const name = lead.companyName || lead.title;
  if (!name) return { customer: null, created: false, reason: 'lead has no company name' };

  const primary = (lead.contacts || []).find((c) => c.isPrimary) || (lead.contacts || [])[0];

  /* ------------------------------ Match first ------------------------------ */

  let customer = null;
  if (lead.gstin) {
    customer = await Customer.findOne({ ...owner, gstin: lead.gstin }).session(session || null);
  }
  if (!customer && !owner.plant) {
    customer = await Customer.findOne({
      name: new RegExp(`^${String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
    });
  }

  let created = false;

  /* ------------------------------ Otherwise create -------------------------- */

  if (!customer) {
    const payload = {
      ...owner,
      code: await nextCustomerCode(),
      name,
      gstin: lead.gstin,
      email: primary?.email || lead.email,
      phone: primary?.phone || lead.phone,
      contactPerson: primary?.name || lead.contactName,
      /* Street, city, state, GST state code, PIN, country and the delivery address — in the
         customer master's own fields. The lead keeps an address object; copying it into the
         customer's text field as it was made Mongoose refuse the whole customer. */
      ...customerFieldsFromLead(lead),
      // A prospect has not earned credit yet. Finance raises this deliberately.
      creditLimit: 0,
      salesOwner: lead.owner || actor?._id,
      createdBy: actor?._id
    };

    const [doc] = await Customer.create(
      [Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined && v !== ''))],
      session ? { session } : {}
    );
    customer = doc;
    created = true;
  }

  await mongoose.model('Lead').updateOne(
    { _id: lead._id, ...owner },
    { $set: { customer: customer._id } },
    session ? { session } : {}
  );
  lead.customer = customer._id;

  /* An existing customer matched by GSTIN or name: fill only what it is missing. */
  let addressFilled = [];
  if (!created) addressFilled = (await fillCustomerAddressFromLead({ lead, actor, session }).catch(() => ({ updated: [] }))).updated;

  return { customer, created, addressFilled, reason: created ? 'created' : 'matched an existing customer' };
}

export default ensureCustomerForLead;
