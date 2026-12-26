import mongoose from 'mongoose';
import { NationalProject as Project, NationalProjectEvent as Event } from '../../models/nationalProject.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { digest, identity, text, number, paise, unit } from './policy.js';

const M = name => mongoose.model(name);
const same = (a, b) => String(a?._id || a) === String(b?._id || b);
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';
const FALLBACK_MODELS = [
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'qwen/qwen3-32b',
  'qwen/qwen3.8-27b',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
];
const MODEL_CACHE_TTL_MS = 15 * 60 * 1000;
const workingModelCache = new Map();

export function candidateGroqModels() {
  const configured = [
    process.env.GROQ_MATERIALS_MODEL,
    process.env.GROQ_PROJECT_MODEL,
    process.env.GROQ_TEXT_MODEL,
    ...FALLBACK_MODELS,
  ];
  const out = [];
  for (const raw of configured) {
    const m = String(raw || '').trim();
    if (m && !out.includes(m)) out.push(m);
  }
  return out;
}

const DEFAULT_MODEL = () => candidateGroqModels()[0];

function isModelUnavailableError(status, detail) {
  if (status === 404) return true;
  if (status !== 400 && status !== 403) return false;
  return /model_not_found|model_decommissioned|does not exist|do not have access|decommissioned|not supported|deprecated/i.test(String(detail || ''));
}

function isJsonFormatError(status, detail) {
  return status === 400 && /response_format|json_validate_failed|json_object|structured output/i.test(String(detail || ''));
}

function modelSpecificOptions(model) {
  const opts = {};
  if (model.startsWith('openai/gpt-oss-')) opts.reasoning_effort = 'low';
  else if (model.startsWith('qwen/')) {
    opts.reasoning_effort = 'none';
    opts.reasoning_format = 'hidden';
  }
  return opts;
}

function rankDiscoveredChatModel(id) {
  const s = String(id || '').toLowerCase();
  if (!s || /whisper|tts|orpheus|playai|guard|safeguard|embed|rerank|moderation|prompt-guard|compound-beta-mini/.test(s)) return -1;
  if (s.includes('gpt-oss-20b')) return 100;
  if (s.includes('gpt-oss-120b')) return 95;
  if (s.includes('qwen3')) return 90;
  if (s.includes('llama-4')) return 85;
  if (s.includes('llama-3.3')) return 80;
  if (s.includes('llama-3.1')) return 75;
  if (s.includes('kimi') || s.includes('deepseek')) return 70;
  return 50;
}

async function discoverLiveGroqModels(apiKey, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(GROQ_MODELS_URL, {
      method: 'GET',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => null);
    const list = Array.isArray(data?.data) ? data.data : [];
    return list
      .filter(m => m && m.active !== false && rankDiscoveredChatModel(m.id) > 0)
      .sort((a, b) => rankDiscoveredChatModel(b.id) - rankDiscoveredChatModel(a.id))
      .map(m => String(m.id).trim());
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

const UOM_DEFAULTS = {
  NOS: ['Numbers', 0], PCS: ['Pieces', 0], SET: ['Set', 0], BAG: ['Bag', 0], BAGS: ['Bags', 0],
  LOT: ['Lot', 3], L: ['Lot / Litre (L)', 3], JOB: ['Job / Lump Sum', 3],
  PAIR: ['Pair', 0], BOX: ['Box', 0], PKT: ['Packet', 0], DRUM: ['Drum', 0], ROLL: ['Roll', 0],
  MTR: ['Metre', 3], KM: ['Kilometre', 3], SQM: ['Square Metre', 3], CUM: ['Cubic Metre', 3],
  KG: ['Kilogram', 3], MT: ['Metric Tonne', 3], LTR: ['Litre', 3], HR: ['Hour', 2], DAY: ['Day', 2],
};

function uomInfo(code) {
  const hit = UOM_DEFAULTS[code];
  return hit ? { name: hit[0], decimals: hit[1] } : { name: code, decimals: 3 };
}

export function rawMaterialSku(name, uom) {
  return 'NILS002-RM-' + digest(['RAW_MATERIAL', identity(name), identity(uom)]).slice(0, 20).toUpperCase();
}

function parseJsonObject(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* strip fences */ }
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch { /* fall through */ } }
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start >= 0 && end > start) { try { return JSON.parse(s.slice(start, end + 1)); } catch { /* fall through */ } }
  return null;
}

/** Pure normalizer: validates Groq JSON output and resolves matches against National Store Item Master. */
export function normalizeMaterialSuggestions(parsed, requestedPoints, storeItems = []) {
  const bySku = new Map();
  const byName = new Map();
  for (const item of storeItems) {
    if (item.sku) bySku.set(identity(item.sku), item);
    if (item.name) {
      const key = identity(item.name);
      if (!byName.has(key)) byName.set(key, item);
    }
  }
  const byCode = new Map();
  for (const entry of Array.isArray(parsed?.points) ? parsed.points : []) {
    const code = identity(entry?.code || entry?.point);
    if (code && !byCode.has(code)) byCode.set(code, entry);
  }

  return requestedPoints.map(pt => {
    const codeKey = identity(pt.code || pt.point);
    const hit = byCode.get(codeKey) || {};
    const rawMode = identity(hit.recommendedMode || hit.executionMode || 'IN_HOUSE');
    const recommendedMode = ['IN_HOUSE', 'SUBCONTRACT', 'MIXED'].includes(rawMode) ? rawMode : 'IN_HOUSE';
    const modeReason = String(hit.modeReason || hit.reason || '').trim().slice(0, 260);
    const seenMat = new Set();
    const materials = [];

    for (const m of Array.isArray(hit.materials) ? hit.materials : []) {
      const name = String(m?.name || m?.description || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      const rawUom = unit(m?.uom || m?.unit || '');
      const qty = Number(String(m?.quantity ?? m?.qty ?? '').replace(/,/g, ''));
      if (!name || !rawUom || rawUom.length > 30 || !Number.isFinite(qty) || qty <= 0 || qty > 1e9) continue;
      const dedupe = identity(name) + '|' + rawUom;
      if (seenMat.has(dedupe)) continue;
      seenMat.add(dedupe);

      const skuMatch = m?.matchedSku ? bySku.get(identity(m.matchedSku)) : null;
      const nameMatch = byName.get(identity(name)) || null;
      const matched = skuMatch || (nameMatch && (!nameMatch.uom?.code || nameMatch.uom.code === rawUom) ? nameMatch : null);
      const roundedQty = Number(qty.toFixed(3));
      if (!(roundedQty > 0)) continue;

      materials.push({
        name: matched ? matched.name : name,
        uom: matched?.uom?.code || rawUom,
        quantity: roundedQty,
        basis: String(m?.basis || m?.note || 'Groq engineering takeoff').trim().slice(0, 240),
        itemId: matched ? String(matched._id) : null,
        sku: matched ? matched.sku : rawMaterialSku(name, rawUom),
        isExisting: Boolean(matched),
      });
      if (materials.length >= 12) break;
    }

    return {
      pointId: pt._id ? String(pt._id) : null,
      code: pt.code || pt.point,
      description: pt.description,
      recommendedMode,
      modeReason,
      materials,
    };
  });
}

async function requestGroqOnce({ model, systemPrompt, userPayload, apiKey, fetchImpl, useJsonFormat = true }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetchImpl(GROQ_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0.15,
        max_completion_tokens: 6000,
        ...modelSpecificOptions(model),
        ...(useJsonFormat ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(userPayload) },
        ],
      }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return { ok: false, status: response.status, detail, headers: response.headers };
    }
    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content;
    const parsed = parseJsonObject(content);
    if (!parsed || !Array.isArray(parsed.points)) {
      return { ok: false, status: 502, parseFailed: true, detail: 'unreadable JSON structure' };
    }
    return { ok: true, parsed, model };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw Object.assign(new Error('Groq AI material estimation timed out. Select fewer points or retry.'), { status: 504, expose: true });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callGroqMaterials({ pointsBatch, catalogueSummary, apiKey, preferredModel, fetchImpl = fetch }) {
  const systemPrompt = [
    'You are a senior Indian EPC, Civil, Electrical Substation, Stainless Steel & Clean Room project quantity surveyor.',
    'Analyze each BOQ point and return STRICT JSON ONLY matching:',
    '{"points":[{"code":"string","recommendedMode":"IN_HOUSE|SUBCONTRACT|MIXED","modeReason":"short rationale","materials":[{"name":"raw material name","uom":"KG|MT|BAG|CUM|SQM|MTR|NOS|LTR|SET|LOT","quantity":12.5,"matchedSku":"exact SKU from catalogue or null","basis":"brief engineering formula"}]}]}',
    'Rules:',
    '1. Recommend IN_HOUSE for civil/erection/fabrication work executed with own raw materials, SUBCONTRACT for specialized turnkey equipment/testing/bought-out packages typically given on vendor PO, and MIXED when both site materials and specialized vendor work apply.',
    '2. Estimate realistic, practical raw material takeoffs (cement bags, TMT steel, coarse sand, aggregate, GI strip, earthing rods, XLPE cables, glands, lugs, hardware, SS 304/316 sheets, HEPA filters, silicone sealant, etc.) scaled to the exact BOQ quantity and unit.',
    '3. Whenever a material matches an item in the provided National Store Catalogue, copy its exact SKU into "matchedSku" and use its unit.',
    '4. For pure SUBCONTRACT points where vendor supplies everything, "materials" may be [] or only owner-supplied free-issue materials.',
    '5. Never fabricate prices or rates. Output valid JSON only.'
  ].join('\n');

  const userPayload = {
    boqPoints: pointsBatch.map(p => ({
      code: p.code || p.point,
      kind: p.kind || 'WORK',
      uom: p.uom,
      quantity: p.quantity,
      description: String(p.description || '').slice(0, 420),
    })),
    nationalStoreCatalogue: catalogueSummary,
  };

  const queue = [];
  const pushUnique = m => { const s = String(m || '').trim(); if (s && !queue.includes(s)) queue.push(s); };
  if (preferredModel) pushUnique(preferredModel);
  for (const m of candidateGroqModels()) pushUnique(m);

  let discovered = false;
  let lastError = null;
  for (let idx = 0; idx < queue.length; idx++) {
    const model = queue[idx];
    let res = await requestGroqOnce({ model, systemPrompt, userPayload, apiKey, fetchImpl, useJsonFormat: true });
    if (!res.ok && isJsonFormatError(res.status, res.detail)) {
      res = await requestGroqOnce({ model, systemPrompt, userPayload, apiKey, fetchImpl, useJsonFormat: false });
    }
    if (!res.ok && res.status === 429) {
      const retrySec = Number(res.headers?.get?.('retry-after')) || 1.5;
      const waitMs = Math.max(500, Math.min(4000, Math.round(retrySec * 1000)));
      await new Promise(resolve => setTimeout(resolve, waitMs));
      res = await requestGroqOnce({ model, systemPrompt, userPayload, apiKey, fetchImpl, useJsonFormat: true });
    }
    if (res.ok) return { parsed: res.parsed, model };

    lastError = res;
    if (res.status === 401) {
      throw Object.assign(new Error('Groq API key was rejected (HTTP 401). Check GROQ_API_KEY in Render environment settings.'), { status: 502, expose: true });
    }
    if (isModelUnavailableError(res.status, res.detail)) {
      // If we are about to exhaust our static candidates, ask Groq for live chat models on this account.
      if (!discovered && idx === queue.length - 1) {
        discovered = true;
        const live = await discoverLiveGroqModels(apiKey, fetchImpl);
        for (const m of live.slice(0, 3)) pushUnique(m);
      }
      continue;
    }
    if (res.parseFailed) {
      throw Object.assign(new Error('Groq AI returned an unreadable material takeoff structure. Retry or enter materials manually.'), { status: 502, expose: true });
    }
    throw Object.assign(
      new Error(`Groq AI returned HTTP ${res.status}${res.detail ? ': ' + String(res.detail).slice(0, 180) : ''}`),
      { status: 502, expose: true }
    );
  }

  throw Object.assign(
    new Error(`No active Groq text model was accessible for your API key (last status HTTP ${lastError?.status || 404}). Set GROQ_MATERIALS_MODEL or GROQ_PROJECT_MODEL in Render to an enabled model from your Groq console.`),
    { status: 502, expose: true }
  );
}

/** Suggests execution mode and raw material takeoff using GROQ_API_KEY for up to 60 BOQ points per request. */
export async function suggestRawMaterials({ plant, points, fetchImpl = fetch }) {
  const apiKey = String(process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) {
    return {
      available: false,
      model: DEFAULT_MODEL(),
      reason: 'GROQ_API_KEY is not configured on the server. Add it in Render environment settings to enable AI material takeoff.',
      suggestions: [],
    };
  }
  const cleanPoints = (Array.isArray(points) ? points : [])
    .filter(p => p && String(p.description || '').trim() && Number(String(p.quantity ?? '').replace(/,/g, '')) > 0)
    .slice(0, 60);
  if (!cleanPoints.length) throw badRequest('Provide at least one BOQ point with description and quantity for AI material analysis.');

  const storeItems = await M('Item').find({
    plant,
    isActive: { $ne: false },
    type: { $ne: 'SERVICE' },
    isSerialTracked: { $ne: true },
  }).select('sku name uom type category').populate('uom', 'code').limit(400).lean();

  const catalogueSummary = storeItems.slice(0, 180).map(i => ({
    sku: i.sku,
    name: String(i.name || '').slice(0, 80),
    uom: i.uom?.code || '',
  }));

  const useCache = fetchImpl === fetch;
  const cacheKey = useCache ? digest([apiKey, candidateGroqModels()[0]]) : '';
  const cachedEntry = useCache ? workingModelCache.get(cacheKey) : null;
  let activeModel = cachedEntry && cachedEntry.expiresAt > Date.now() ? cachedEntry.model : null;

  const batches = [];
  const batchSize = 15;
  for (let i = 0; i < cleanPoints.length; i += batchSize) {
    batches.push(cleanPoints.slice(i, i + batchSize));
  }

  // Run batch 0 first to lock onto a confirmed working Groq model before dispatching remaining batches concurrently.
  const firstRes = await callGroqMaterials({
    pointsBatch: batches[0],
    catalogueSummary,
    apiKey,
    preferredModel: activeModel,
    fetchImpl,
  });
  activeModel = firstRes.model;
  if (useCache) workingModelCache.set(cacheKey, { model: activeModel, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });

  const batchOutputs = new Array(batches.length);
  batchOutputs[0] = normalizeMaterialSuggestions(firstRes.parsed, batches[0], storeItems);

  if (batches.length > 1) {
    let cursor = 1;
    const workers = Array.from({ length: Math.min(2, batches.length - 1) }, async () => {
      while (cursor < batches.length) {
        const idx = cursor++;
        const res = await callGroqMaterials({
          pointsBatch: batches[idx],
          catalogueSummary,
          apiKey,
          preferredModel: activeModel,
          fetchImpl,
        });
        activeModel = res.model;
        batchOutputs[idx] = normalizeMaterialSuggestions(res.parsed, batches[idx], storeItems);
      }
    });
    await Promise.all(workers);
  }

  return {
    available: true,
    model: activeModel,
    analyzedPoints: cleanPoints.length,
    suggestions: batchOutputs.flat(),
  };
}

async function createMaterialResolvers({ plant, actor, session }) {
  const uomCache = new Map();
  const createdUoms = [];
  async function resolveUom(rawCode) {
    const code = text(unit(rawCode), 'Material unit', 30);
    if (uomCache.has(code)) return uomCache.get(code);
    let u = await M('Uom').findOne({ code }).session(session);
    if (!u) {
      const meta = uomInfo(code);
      const [made] = await M('Uom').create([{ code, name: meta.name, decimals: meta.decimals, isActive: true, createdBy: actor._id }], { session });
      u = made;
      createdUoms.push(code);
    } else if (u.isActive === false) {
      u.isActive = true;
      u.updatedBy = actor._id;
      await u.save({ session });
      createdUoms.push(code);
    }
    uomCache.set(code, u);
    return u;
  }

  const itemCache = new Map();
  const createdItems = [];
  async function resolveMaterialItem({ itemId, name, uomCode }) {
    if (itemId && mongoose.isValidObjectId(String(itemId))) {
      const existing = await M('Item').findOne({ _id: itemId, plant, isActive: { $ne: false }, type: { $ne: 'SERVICE' }, isSerialTracked: { $ne: true } })
        .select('sku name uom').populate('uom', 'code isActive').session(session).lean();
      if (existing) {
        if (existing.uom?.isActive === false) await resolveUom(existing.uom.code);
        return { _id: existing._id, sku: existing.sku, name: existing.name, uomCode: existing.uom?.code || uomCode };
      }
    }
    const cleanName = text(name, 'Raw material name', 200);
    const u = await resolveUom(uomCode);
    const cacheKey = identity(cleanName) + '|' + u.code;
    if (itemCache.has(cacheKey)) return itemCache.get(cacheKey);

    const sku = rawMaterialSku(cleanName, u.code);
    const bySku = await M('Item').findOne({ sku, plant }).select('sku name uom type isActive isSerialTracked').populate('uom', 'code').session(session).lean();
    if (bySku && bySku.isActive !== false && bySku.type !== 'SERVICE' && !bySku.isSerialTracked) {
      const res = { _id: bySku._id, sku: bySku.sku, name: bySku.name, uomCode: bySku.uom?.code || u.code };
      itemCache.set(cacheKey, res);
      return res;
    }

    const globalOccupied = await M('Item').collection.findOne({ sku }, { projection: { _id: 1 }, ...(session ? { session } : {}) });
    const finalSku = globalOccupied ? ('NILS002-RM-' + digest([String(plant), cleanName, u.code, Date.now()]).slice(0, 20).toUpperCase()) : sku;
    const [made] = await M('Item').create([{
      plant,
      sku: finalSku,
      name: cleanName,
      description: cleanName,
      type: 'RAW',
      uom: u._id,
      isProduct: false,
      isSaleable: false,
      isManufactured: false,
      isSerialTracked: false,
      productStatus: 'DRAFT',
      isActive: true,
      category: 'National project material',
      createdBy: actor._id,
    }], { session });
    createdItems.push(made.sku);
    const res = { _id: made._id, sku: made.sku, name: made.name, uomCode: u.code };
    itemCache.set(cacheKey, res);
    return res;
  }

  return { resolveUom, resolveMaterialItem, createdUoms, createdItems };
}

/**
 * Atomically persists initial AI-generated raw material plans & execution modes
 * inside the same transaction as project creation (one-click import).
 */
export async function applyInitialMaterialPlans({ plant, project: p, plans, actor, session }) {
  if (!Array.isArray(plans) || !plans.length) {
    return { updatedPoints: 0, addedMaterials: 0, createdUoms: [], createdItems: [] };
  }
  const { resolveMaterialItem, createdUoms, createdItems } = await createMaterialResolvers({ plant, actor, session });
  const byCode = new Map();
  for (const pt of p.points || []) {
    const key = identity(pt.code);
    if (key && !byCode.has(key)) byCode.set(key, pt);
  }

  let updatedPoints = 0;
  let addedMaterials = 0;

  for (const plan of plans.slice(0, 120)) {
    if (!plan || typeof plan !== 'object') continue;
    const pt = (plan.pointId && mongoose.isValidObjectId(String(plan.pointId)) ? p.points.id(plan.pointId) : null)
      || byCode.get(identity(plan.code || plan.point));
    if (!pt) continue;

    let pointTouched = false;
    const rawMode = identity(plan.executionMode || plan.recommendedMode || '');
    if (['IN_HOUSE', 'SUBCONTRACT', 'MIXED'].includes(rawMode) && pt.executionMode !== rawMode) {
      pt.executionMode = rawMode;
      pointTouched = true;
    }
    if (typeof plan.preferredVendor === 'string' && plan.preferredVendor.trim()) {
      pt.preferredVendor = text(plan.preferredVendor, 'Preferred vendor', 180, false);
      pointTouched = true;
    }

    for (const mat of Array.isArray(plan.materials) ? plan.materials.slice(0, 12) : []) {
      const cleanName = String(mat?.name || '').replace(/\s+/g, ' ').trim();
      const rawUom = unit(mat?.uom || '');
      const rawQty = Number(String(mat?.quantity ?? '').replace(/,/g, ''));
      if (!cleanName || !rawUom || rawUom.length > 30 || !Number.isFinite(rawQty) || rawQty <= 0 || rawQty > 1e9) continue;
      const qty = Number(rawQty.toFixed(3));
      if (!(qty > 0)) continue;
      const basis = String(mat?.basis || 'AI raw material takeoff (on project import)').replace(/\s+/g, ' ').trim().slice(0, 500);
      const resolved = await resolveMaterialItem({ itemId: mat.itemId, name: cleanName, uomCode: rawUom });
      if (pt.materials.some(m => same(m.item, resolved._id))) continue;

      const reqKey = 'AI-INIT-' + digest([String(p._id), String(pt._id), String(resolved._id), qty]).slice(0, 24);
      pt.materials.push({ item: resolved._id, sku: resolved.sku, name: resolved.name, uom: resolved.uomCode, planned: qty, source: basis });
      await Event.create([{
        plant,
        project: p._id,
        point: pt._id,
        kind: 'MATERIAL_PLAN',
        status: 'APPROVED',
        requestKey: reqKey,
        createdBy: actor._id,
        decidedBy: actor._id,
        decidedAt: new Date(),
        description: `AI material takeoff applied on import: ${resolved.name} (${qty} ${resolved.uomCode})`,
        data: { item: resolved._id, sku: resolved.sku, name: resolved.name, uom: resolved.uomCode, planned: qty, source: basis, aiAssisted: true },
      }], { session });
      addedMaterials++;
      pointTouched = true;
    }
    if (pointTouched) updatedPoints++;
  }

  if (updatedPoints > 0) {
    await p.save({ session });
  }
  return { updatedPoints, addedMaterials, createdUoms, createdItems };
}

/**
 * Atomically applies reviewed raw material plans & execution modes to a National Project:
 * - Auto-creates / reactivates missing UOMs in Unit Master
 * - Auto-creates missing raw materials in National Item Master (type: RAW)
 * - Updates point executionMode / preferredVendor / subcontractBudget
 * - During TENDERING / AWARDED (or for approvers/admins), activates material takeoff directly;
 *   during live execution for non-approvers, queues PENDING MATERIAL_PLAN approval requests.
 */
export async function applyProjectMaterialPlans({ plant, projectId, plans, actor, session }) {
  if (!mongoose.isValidObjectId(String(projectId))) throw badRequest('Project is invalid.');
  const p = await Project.findOne({ _id: projectId, plant }).session(session);
  if (!p) throw notFound('Project not found in the working plant.');
  if (p.status === 'CLOSED') throw conflict('Closed project is locked.');

  const permit = key => actor.permissionSet?.has(key) || actor.permissionSet?.has('*');
  if (!permit('projects.update')) throw forbidden('Missing projects.update.');
  const isAdmin = permit('admin.update');
  const isProjectManager = isAdmin || same(p.manager, actor._id);
  const canAutoApprove = isAdmin || permit('projects.approve') || ['TENDERING', 'AWARDED'].includes(p.status);

  if (!Array.isArray(plans) || !plans.length || plans.length > 100) {
    throw badRequest('Provide 1 to 100 BOQ point material plans to apply.');
  }

  const { resolveMaterialItem, createdUoms, createdItems } = await createMaterialResolvers({ plant, actor, session });

  let updatedPoints = 0;
  let addedMaterials = 0;
  let pendingApprovals = 0;

  for (const plan of plans) {
    if (!plan?.pointId || !mongoose.isValidObjectId(String(plan.pointId))) throw badRequest('Invalid BOQ point in material plan.');
    const pt = p.points.id(plan.pointId);
    if (!pt) throw notFound('BOQ point not found.');
    if (!isProjectManager && !same(pt.manager, actor._id)) {
      throw forbidden('BOQ point ' + pt.code + ' is not assigned to you.');
    }

    let pointTouched = false;
    if (plan.executionMode) {
      const mode = identity(plan.executionMode);
      if (!['IN_HOUSE', 'SUBCONTRACT', 'MIXED'].includes(mode)) throw badRequest('Invalid execution mode for point ' + pt.code + '.');
      if (pt.executionMode !== mode) { pt.executionMode = mode; pointTouched = true; }
    }
    if (plan.preferredVendor !== undefined) {
      pt.preferredVendor = text(plan.preferredVendor || '', 'Preferred vendor', 180, false);
      pointTouched = true;
    }
    if (plan.subcontractBudget !== undefined && String(plan.subcontractBudget).trim() !== '') {
      pt.subcontractBudget = paise(plan.subcontractBudget, 'Subcontract budget', true);
      pointTouched = true;
    }

    for (const mat of Array.isArray(plan.materials) ? plan.materials : []) {
      const qty = number(mat.quantity, 'Material quantity');
      const basis = text(mat.basis || 'AI-assisted material takeoff', 'Takeoff basis', 500);
      const resolved = await resolveMaterialItem({ itemId: mat.itemId, name: mat.name, uomCode: mat.uom });
      if (pt.materials.some(m => same(m.item, resolved._id))) continue;

      const reqKey = 'AI-MAT-' + digest([String(p._id), String(pt._id), String(resolved._id), qty, Date.now(), Math.random()]).slice(0, 24);
      if (canAutoApprove) {
        pt.materials.push({ item: resolved._id, sku: resolved.sku, name: resolved.name, uom: resolved.uomCode, planned: qty, source: basis });
        await Event.create([{
          plant,
          project: p._id,
          point: pt._id,
          kind: 'MATERIAL_PLAN',
          status: 'APPROVED',
          requestKey: reqKey,
          createdBy: actor._id,
          decidedBy: actor._id,
          decidedAt: new Date(),
          description: `Material takeoff applied: ${resolved.name} (${qty} ${resolved.uomCode})`,
          data: { item: resolved._id, sku: resolved.sku, name: resolved.name, uom: resolved.uomCode, planned: qty, source: basis, aiAssisted: true },
        }], { session });
        addedMaterials++;
        pointTouched = true;
      } else {
        await Event.create([{
          plant,
          project: p._id,
          point: pt._id,
          kind: 'MATERIAL_PLAN',
          status: 'PENDING',
          requestKey: reqKey,
          createdBy: actor._id,
          description: `Material takeoff requested: ${resolved.name} (${qty} ${resolved.uomCode})`,
          data: { item: resolved._id, sku: resolved.sku, name: resolved.name, uom: resolved.uomCode, planned: qty, source: basis, aiAssisted: true },
        }], { session });
        pendingApprovals++;
        pointTouched = true;
      }
    }
    if (pointTouched) updatedPoints++;
  }

  p.version++;
  await p.save({ session });
  await recordAudit({
    action: 'UPDATE',
    module: 'projects',
    entityType: 'NationalProject',
    entityId: p._id,
    entityNumber: p.number,
    actor,
    message: `Applied material takeoff across ${updatedPoints} point(s): ${addedMaterials} approved, ${pendingApprovals} pending approval` +
      (createdUoms.length ? `, auto-created UOMs (${createdUoms.join(', ')})` : '') +
      (createdItems.length ? `, auto-created ${createdItems.length} raw material item(s)` : ''),
  }, session);

  return {
    project: p.toObject(),
    updatedPoints,
    addedMaterials,
    pendingApprovals,
    createdUoms,
    createdItems,
  };
}
