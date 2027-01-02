import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { parsePaymentSchedule, createBillFromPoTerm } from '../../src/services/procurement/poPaymentTerms.js';
import { matchBill } from '../../src/services/procurementDesk.js';
import { groqCopilot, groqRespond } from '../../src/services/groqAI.js';
import { aiEnabled, aiProvider } from '../../src/services/aiService.js';
import { toolsFor, runTool } from '../../src/services/copilotTools.js';
import { NumberSeries } from '../../src/models/index.js';

const { ObjectId } = mongoose.Types;
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function makeQuery(run) {
  const p = {
    select: () => p,
    sort: () => p,
    limit: () => p,
    session: () => p,
    setOptions: () => p,
    lean: () => p,
    populate: () => p,
    then: (a, b) => Promise.resolve().then(run).then(a, b),
    catch: (b) => Promise.resolve().then(run).catch(b),
  };
  return p;
}

function fakeModel(rows) {
  const match = (doc, f = {}) => Object.entries(f).every(([k, c]) => {
    if (k === '$or') return (c || []).some((sub) => match(doc, sub));
    const v = doc?.[k];
    if (c instanceof RegExp) return c.test(String(v ?? ''));
    if (c && typeof c === 'object' && !(c instanceof ObjectId) && !(c instanceof Date)) {
      if ('$in' in c) return c.$in.some((x) => S(x) === S(v));
      if ('$nin' in c) return !c.$nin.some((x) => S(x) === S(v));
      if ('$ne' in c) return S(v) !== S(c.$ne);
      if ('$gt' in c) return Number(v) > c.$gt;
      if ('$gte' in c) return Number(v) >= c.$gte;
      if ('$lte' in c) return Number(v) <= c.$lte;
    }
    return S(v) === S(c);
  });
  return {
    rows,
    find: (f = {}) => makeQuery(() => rows.filter((r) => match(r, f)).map((r) => ({ ...r }))),
    findOne: (f = {}) => makeQuery(() => {
      const hit = rows.find((r) => match(r, f));
      return hit ? { ...hit } : null;
    }),
    findById: (id) => makeQuery(() => {
      const hit = rows.find((r) => S(r._id) === S(id));
      return hit ? { ...hit } : null;
    }),
    countDocuments: (f = {}) => makeQuery(() => rows.filter((r) => match(r, f)).length),
    updateOne: (f, u) => makeQuery(() => {
      const hit = rows.find((r) => match(r, f));
      if (hit && u.$set) Object.assign(hit, u.$set);
      return { modifiedCount: hit ? 1 : 0 };
    }),
    collection: {
      findOne: async (f = {}) => {
        const hit = rows.find((r) => match(r, f));
        return hit ? { ...hit } : null;
      },
    },
    aggregate: async (pipeline = []) => {
      const m = pipeline.find((s) => s.$match)?.$match || {};
      const g = pipeline.find((s) => s.$group)?.$group;
      const filtered = rows.filter((r) => match(r, m));
      if (!g) return filtered;
      const groups = new Map();
      const idKey = typeof g._id === 'string' && g._id.startsWith('$') ? g._id.slice(1) : null;
      for (const row of filtered) {
        const key = idKey ? (row[idKey] ?? null) : null;
        const k = String(key ?? '__null');
        if (!groups.has(k)) groups.set(k, { _id: key, count: 0, amount: 0, outstanding: 0 });
        const acc = groups.get(k);
        acc.count += 1;
        const amtExpr = g.amount?.$sum?.$ifNull?.[0];
        if (typeof amtExpr === 'string' && amtExpr.startsWith('$')) acc.amount += Number(row[amtExpr.slice(1)] || 0);
        const outExpr = g.outstanding?.$sum?.$ifNull?.[0];
        if (typeof outExpr === 'string' && outExpr.startsWith('$')) acc.outstanding += Number(row[outExpr.slice(1)] || 0);
      }
      return [...groups.values()];
    },
    create: async (docs) => {
      const list = Array.isArray(docs) ? docs : [docs];
      const created = list.map((d) => {
        const saved = { _id: new ObjectId(), ...d, createdAt: new Date() };
        rows.push(saved);
        return { ...saved, toObject: () => ({ ...saved }) };
      });
      return Array.isArray(docs) ? created : created[0];
    },
  };
}

test('parsePaymentSchedule parses multi-milestone PO payment terms and reconciles to exact paise', () => {
  const po = {
    grandTotal: 118000,
    paymentTerms: '30% advance with PO, 50% against delivery, 20% after 30 days',
    paymentTermDays: 30,
    approvedAt: new Date('2026-10-01T00:00:00Z'),
    expectedDate: new Date('2026-10-15T00:00:00Z'),
  };
  const schedule = parsePaymentSchedule(po);
  assert.equal(schedule.length, 3);
  assert.equal(schedule[0].percentage, 30);
  assert.equal(schedule[0].trigger, 'ADVANCE');
  assert.equal(schedule[0].amount, 35400);
  assert.equal(schedule[1].percentage, 50);
  assert.equal(schedule[1].trigger, 'ON_RECEIPT');
  assert.equal(schedule[1].amount, 59000);
  assert.equal(schedule[2].percentage, 20);
  assert.equal(schedule[2].trigger, 'CREDIT');
  assert.equal(schedule[2].creditDays, 30);
  assert.equal(schedule[2].amount, 23600);
  assert.equal(r2(schedule.reduce((s, m) => s + m.amount, 0)), 118000);
});

test('parsePaymentSchedule handles "balance" remainder, partial advance-only text, and odd paise rounding', () => {
  const s1 = parsePaymentSchedule({
    grandTotal: 100001.33,
    paymentTerms: '40% advance, balance against delivery',
    date: new Date('2026-10-01T00:00:00Z'),
  });
  assert.equal(s1.length, 2);
  assert.equal(s1[0].percentage, 40);
  assert.equal(s1[1].percentage, 60);
  assert.equal(r2(s1[0].amount + s1[1].amount), 100001.33, 'exact paise sum');

  const s2 = parsePaymentSchedule({
    grandTotal: 50000,
    paymentTerms: '25% advance',
    paymentTermDays: 45,
    date: new Date('2026-10-01T00:00:00Z'),
  });
  assert.equal(s2.length, 2);
  assert.equal(s2[0].percentage, 25);
  assert.equal(s2[1].percentage, 75);
  assert.equal(s2[1].creditDays, 45);
  assert.equal(r2(s2[0].amount + s2[1].amount), 50000);

  const s3 = parsePaymentSchedule({
    grandTotal: 25000,
    paymentTerms: '30 days credit from invoice',
    paymentTermDays: 30,
    date: new Date('2026-10-01T00:00:00Z'),
  });
  assert.equal(s3.length, 1);
  assert.equal(s3[0].percentage, 100);
  assert.equal(s3[0].trigger, 'CREDIT');
  assert.equal(s3[0].creditDays, 30);
});

test('createBillFromPoTerm auto-creates advance Vendor Bill from PO with 0% receipt, blocks duplicates/over-billing, and passes matchBill', async () => {
  const prevPo = mongoose.models.PurchaseOrder;
  const prevBill = mongoose.models.VendorBill;
  const prevAudit = mongoose.models.AuditEvent;
  const prevSeriesFindOne = NumberSeries.findOne;
  const prevSeriesFau = NumberSeries.findOneAndUpdate;

  try {
    const poId = new ObjectId();
    const supId = new ObjectId();
    const itemId = new ObjectId();
    const poStore = [{
      _id: poId,
      number: 'PO/2026/00099',
      status: 'APPROVED',
      receiptStatus: 'NOT_RECEIVED',
      supplier: { _id: supId, name: 'Apex Alloys', paymentTermDays: 30 },
      paymentTerms: '30% advance with PO, 70% against delivery',
      paymentTermDays: 30,
      supplyType: 'INTRA',
      date: new Date('2026-10-01T00:00:00Z'),
      approvedAt: new Date('2026-10-01T00:00:00Z'),
      subTotal: 100000,
      taxTotal: 18000,
      grandTotal: 118000,
      lines: [
        { _id: new ObjectId(), item: { _id: itemId, sku: 'SS-304', name: 'SS 304 Sheet', hsnSac: '7219' }, description: 'SS 304 Sheet', quantity: 100, rate: 1000, discountPct: 0, taxRate: 18 },
      ],
    }];
    const billStore = [];
    const auditStore = [];
    mongoose.models.PurchaseOrder = fakeModel(poStore);
    mongoose.models.VendorBill = fakeModel(billStore);
    mongoose.models.AuditEvent = fakeModel(auditStore);

    const series = { _id: new ObjectId(), documentType: 'VendorBill', prefix: 'VB', padding: 5, nextNumber: 1, resetPolicy: 'NEVER', lastResetKey: null };
    NumberSeries.findOne = async () => ({ ...series });
    NumberSeries.findOneAndUpdate = async (f, u) => {
      const prev = { ...series };
      if (u.$set) Object.assign(series, u.$set);
      if (u.$inc) series.nextNumber += u.$inc.nextNumber;
      return prev;
    };

    const actor = { _id: new ObjectId(), name: 'Purchase Officer' };
    const tx = (fn) => fn(null);

    // 1. Create 30% advance milestone bill (sendToAccounts: false to keep unit test self-contained)
    const bill = await createBillFromPoTerm({ poId: S(poId), milestoneIndex: 0, sendToAccounts: false, actor, tx });
    assert.equal(bill.billingMode, 'PO_PAYMENT_TERM');
    assert.equal(bill.grandTotal, 35400);
    assert.equal(bill.paymentTerm.milestoneIndex, 0);
    assert.equal(bill.paymentTerm.percentage, 30);
    assert.equal(bill.match.status, 'MATCHED');
    assert.equal(bill.grns.length, 0, 'PO payment-term bill requires no GRN links');

    // 2. Duplicate milestone 0 must be refused
    await assert.rejects(
      createBillFromPoTerm({ poId: S(poId), milestoneIndex: 0, sendToAccounts: false, actor, tx }),
      /already billed/i,
    );

    // 3. Over-PO billing (asking ₹90,000 when only ₹82,600 remains) must be refused
    await assert.rejects(
      createBillFromPoTerm({ poId: S(poId), amount: 90000, sendToAccounts: false, actor, tx }),
      /exceeds remaining unbilled PO balance/i,
    );

    // 4. matchBill re-check on PO_PAYMENT_TERM bill passes cleanly without GRN links
    const matched = await matchBill(S(bill._id));
    assert.equal(matched.status, 'MATCHED');
    assert.equal(matched.issues.length, 0);
  } finally {
    mongoose.models.PurchaseOrder = prevPo;
    mongoose.models.VendorBill = prevBill;
    mongoose.models.AuditEvent = prevAudit;
    NumberSeries.findOne = prevSeriesFindOne;
    NumberSeries.findOneAndUpdate = prevSeriesFau;
  }
});

test('groqCopilot executes multi-step MongoDB tool calls, falls back on 404 model error, and strips <think> blocks', async () => {
  const prevKey = process.env.GROQ_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  const prevProvider = process.env.AI_PROVIDER;
  try {
    process.env.GROQ_API_KEY = 'gsk_test_key_12345';
    delete process.env.ANTHROPIC_API_KEY;
    process.env.AI_PROVIDER = 'groq';

    assert.equal(aiEnabled(), true);
    assert.equal(aiProvider().provider, 'groq');

    let callNo = 0;
    const seenModels = [];
    const fetchImpl = async (_url, init) => {
      callNo += 1;
      const body = JSON.parse(init.body);
      seenModels.push(body.model);

      // Call 1: simulate primary model 404 -> should fall back to next model cleanly
      if (callNo === 1) {
        return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'model_not_found' } }) };
      }
      // Call 2: model requests po_payment_terms tool
      if (callNo === 2) {
        assert.ok(Array.isArray(body.tools) && body.tools.length === 1);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: body.model,
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call_po_1',
                  type: 'function',
                  function: { name: 'po_payment_terms', arguments: JSON.stringify({ view: 'due' }) },
                }],
              },
            }],
          }),
        };
      }
      // Call 3: model receives tool result and gives final concise answer (with reasoning tags)
      const toolMsg = body.messages.find((m) => m.role === 'tool');
      assert.ok(toolMsg, 'tool result message sent back to Groq');
      assert.match(toolMsg.content, /PO\/2026\/00024/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          usage: { prompt_tokens: 120, completion_tokens: 40 },
          choices: [{
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: '<think>Checking due amount</think>PO/2026/00024 has ₹35,400 due for 30% advance.',
            },
          }],
        }),
      };
    };

    const used = [];
    const res = await groqCopilot({
      system: 'You are ERP Copilot.',
      question: 'Which PO payment terms are due?',
      tools: [{ name: 'po_payment_terms', description: 'Track PO payment terms', parameters: { type: 'object', properties: {} } }],
      runTool: async (name, args) => ({
        ok: true,
        json: JSON.stringify({ orders: [{ poNumber: 'PO/2026/00024', nextMilestone: { label: '30% advance', amount: 35400 } }], args }),
      }),
      user: { _id: '1', name: 'Admin' },
      used,
      fetchImpl,
    });

    assert.equal(res.offline, false);
    assert.equal(res.answer, 'PO/2026/00024 has ₹35,400 due for 30% advance.');
    assert.equal(used.length, 1);
    assert.equal(used[0].tool, 'po_payment_terms');
    assert.equal(used[0].ok, true);
    assert.ok(seenModels.length === 3 && seenModels[0] !== seenModels[1], 'fell back to next model on 404');

    // Structured JSON mode test
    const jsonRes = await groqRespond({
      system: 'Return JSON',
      input: 'Extract total',
      jsonSchema: { name: 'test', schema: { type: 'object', properties: { total: { type: 'number' } } } },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ model: 'llama-3.3-70b-versatile', choices: [{ message: { content: '{"total": 4200}' } }] }),
      }),
    });
    assert.deepEqual(jsonRes.data, { total: 4200 });
  } finally {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevKey;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    if (prevProvider === undefined) delete process.env.AI_PROVIDER; else process.env.AI_PROVIDER = prevProvider;
  }
});

test('copilotTools database tools enforce per-collection permissions and convert NationalProject paise to INR', async () => {
  const userWith = (...perms) => ({ _id: '000000000000000000000001', name: 'Tester', permissionSet: new Set(perms) });

  // Pure ai.read user gets no DB tools (preserves strict desk isolation)
  const bareNames = toolsFor(userWith('ai.read')).map((t) => t.name).sort();
  assert.deepEqual(bareNames, ['business_snapshot', 'find_document', 'person_activity']);

  // Buyer + Finance + Store user gets all DB tools
  const richNames = toolsFor(userWith('ai.read', 'purchase.read', 'accounts.read', 'inventory.read')).map((t) => t.name);
  for (const expected of ['database_overview', 'query_database', 'po_payment_terms', 'party_ledger_summary', 'inventory_lookup']) {
    assert.ok(richNames.includes(expected), `expected tool ${expected}`);
  }

  // Permission enforcement on runTool directly
  const deniedPo = await runTool('query_database', { collection: 'PurchaseOrder' }, userWith('ai.read', 'sales.read'));
  assert.match(deniedPo.error, /purchase\.read/);

  const deniedTerms = await runTool('po_payment_terms', {}, userWith('ai.read', 'inventory.read'));
  assert.match(deniedTerms.error, /purchase\.read/);

  // NationalProject paise -> INR conversion on query_database
  const prevProj = mongoose.models.NationalProject;
  try {
    mongoose.models.NationalProject = fakeModel([
      { _id: new ObjectId(), number: 'PRJ/2026/0001', name: 'Cleanroom Tender', clientName: 'K India', status: 'ACTIVE', contractValue: 25000000, totalExpense: 5000000 },
    ]);
    const out = await runTool('query_database', { collection: 'projects' }, userWith('ai.read', 'projects.read'));
    assert.equal(out.ok, true);
    assert.equal(out.data.collection, 'NationalProject');
    assert.equal(out.data.rows[0].contractValue, 250000);
    assert.equal(out.data.rows[0].totalExpense, 50000);
    assert.equal(out.data.summary.totalAmount, 250000);
  } finally {
    mongoose.models.NationalProject = prevProj;
  }
});

test('EmailLog schema accepts VendorBill, FinancialObligation, NationalProject and UPLOADED_ATTACHMENT and PO payment-term bill inherits po.plant', async () => {
  const { EmailLog } = await import('../../src/models/salesCrm.js');
  for (const entityType of ['VendorBill', 'FinancialObligation', 'NationalProject']) {
    const doc = new EmailLog({
      number: `EMA/TEST/${entityType}`,
      entityType,
      entityId: new ObjectId(),
      entityNumber: 'REF-001',
      to: ['accounts@nemrgroup.com'],
      subject: `Test ${entityType} mail`,
      attachments: [{ filename: 'proof.jpg', size: 1234, source: 'UPLOADED_ATTACHMENT' }],
    });
    await doc.validate();
  }

  // Verify createBillFromPoTerm stamps plant from PO so Accounts email handoff never rejects missing plant
  const prevPo = mongoose.models.PurchaseOrder;
  const prevBill = mongoose.models.VendorBill;
  const prevAudit = mongoose.models.AuditEvent;
  const prevSeriesFindOne = NumberSeries.findOne;
  const prevSeriesFau = NumberSeries.findOneAndUpdate;
  try {
    const plantId = new ObjectId();
    const poId = new ObjectId();
    const supId = new ObjectId();
    const itemId = new ObjectId();
    mongoose.models.PurchaseOrder = fakeModel([{
      _id: poId,
      plant: plantId,
      number: 'PO/2027/00101',
      status: 'APPROVED',
      receiptStatus: 'NOT_RECEIVED',
      supplier: { _id: supId, name: 'Thermal Tech', paymentTermDays: 30 },
      paymentTerms: '40% advance with PO, 60% against delivery',
      paymentTermDays: 30,
      supplyType: 'INTRA',
      date: new Date('2027-01-01T00:00:00Z'),
      approvedAt: new Date('2027-01-01T00:00:00Z'),
      subTotal: 100000,
      taxTotal: 18000,
      grandTotal: 118000,
      lines: [
        { _id: new ObjectId(), item: { _id: itemId, sku: 'CU-01', name: 'Copper Winding', hsnSac: '7408' }, description: 'Copper Winding', quantity: 10, rate: 10000, discountPct: 0, taxRate: 18 },
      ],
    }]);
    mongoose.models.VendorBill = fakeModel([]);
    mongoose.models.AuditEvent = fakeModel([]);
    const series = { _id: new ObjectId(), documentType: 'VendorBill', prefix: 'VB', padding: 5, nextNumber: 42, resetPolicy: 'NEVER', lastResetKey: null };
    NumberSeries.findOne = async () => ({ ...series });
    NumberSeries.findOneAndUpdate = async (f, u) => {
      const prev = { ...series };
      if (u.$inc) series.nextNumber += u.$inc.nextNumber;
      return prev;
    };
    const bill = await createBillFromPoTerm({
      poId: S(poId),
      milestoneIndex: 0,
      sendToAccounts: false,
      actor: { _id: new ObjectId(), name: 'Buyer' },
      tx: (fn) => fn(null),
    });
    assert.equal(S(bill.plant), S(plantId), 'payment-term VendorBill must inherit PO plant');
  } finally {
    mongoose.models.PurchaseOrder = prevPo;
    mongoose.models.VendorBill = prevBill;
    mongoose.models.AuditEvent = prevAudit;
    NumberSeries.findOne = prevSeriesFindOne;
    NumberSeries.findOneAndUpdate = prevSeriesFau;
  }
});

