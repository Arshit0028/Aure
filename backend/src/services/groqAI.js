import { env } from '../config/env.js';

/**
 * Groq AI provider for Factory ERP Copilot and AI helpers (aiService.js).
 *
 *   apiKey   GROQ_API_KEY (read dynamically so tests and runtime restarts pick it up)
 *   model    GROQ_COPILOT_MODEL, default openai/gpt-oss-120b
 *
 * Uses Groq's OpenAI-compatible Chat Completions endpoint with native tool calling.
 * All calls run server-side; the key never leaves the backend. Tools in copilotTools.js
 * execute strictly under the asking user's permissions and plant scope (read-only).
 */

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const FALLBACK_MODELS = [
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-20b',
];

export const groqApiKey = () => (process.env.GROQ_API_KEY || env.groq?.apiKey || '').trim();
export const groqEnabled = () => Boolean(groqApiKey());
export const groqModel = () => (process.env.GROQ_COPILOT_MODEL || env.groq?.copilotModel || 'openai/gpt-oss-120b').trim();

function candidateModels() {
  const seen = new Set();
  const list = [];
  for (const m of [groqModel(), ...FALLBACK_MODELS]) {
    const clean = String(m || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
    }
  }
  return list;
}

function stripReasoning(text = '') {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
    .trim();
}

function isRetryableModelError(status, detail = '') {
  const d = String(detail || '').toLowerCase();
  if (status === 404) return true;
  if (status === 429) return true;
  if (status === 400 && /model|decommission|not found|not supported|tool_use_failed|failed_generation|does not support tools|reasoning_effort|reasoning_format|parallel_tool_calls/.test(d)) {
    return true;
  }
  return false;
}

async function callGroqChat({
  messages,
  tools = null,
  temperature = 0.1,
  jsonMode = false,
  maxTokens = 4096,
  fetchImpl = globalThis.fetch,
}) {
  const key = groqApiKey();
  if (!key) throw Object.assign(new Error('GROQ_API_KEY is not configured.'), { status: 503, expose: true });

  const models = candidateModels();
  let lastError = null;

  for (let i = 0; i < models.length; i += 1) {
    const model = models[i];
    const isGptOss = /^openai\/gpt-oss/i.test(model);
    const isQwen3 = /^qwen\/qwen3/i.test(model);
    const body = {
      model,
      messages,
      temperature,
      max_completion_tokens: maxTokens,
    };
    if (Array.isArray(tools) && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
      if (isGptOss) body.parallel_tool_calls = false;
    }
    if (jsonMode) {
      body.response_format = { type: 'json_object' };
    }
    if (isGptOss) {
      const effort = (process.env.GROQ_REASONING_EFFORT || 'low').trim().toLowerCase();
      body.reasoning_effort = ['low', 'medium', 'high'].includes(effort) ? effort : 'low';
      body.include_reasoning = false;
    } else if (isQwen3 && (jsonMode || (Array.isArray(tools) && tools.length > 0))) {
      body.reasoning_format = 'hidden';
    }

    const res = await fetchImpl(GROQ_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(45_000) : undefined,
    });

    if (res.ok) {
      const data = await res.json();
      const choice = data?.choices?.[0];
      return {
        message: choice?.message || { role: 'assistant', content: '' },
        finishReason: choice?.finish_reason || null,
        usage: data?.usage || null,
        model: data?.model || model,
      };
    }

    const rawText = await res.text().catch(() => '');
    let errMsg = rawText;
    try {
      const parsed = JSON.parse(rawText);
      errMsg = parsed?.error?.message || parsed?.message || rawText;
    } catch { /* plain text error body */ }

    lastError = Object.assign(
      new Error(`Groq AI request failed (${res.status}): ${String(errMsg || 'unknown error').slice(0, 260)}`),
      { status: res.status === 429 ? 429 : 502, expose: true, rawStatus: res.status, rawMessage: errMsg },
    );

    if (i < models.length - 1 && isRetryableModelError(res.status, errMsg)) {
      continue;
    }
    throw lastError;
  }

  throw lastError || new Error('Groq AI request failed.');
}

/** Single-turn completion — or structured JSON when jsonSchema is provided. */
export async function groqRespond({
  system,
  input,
  jsonSchema = null,
  temperature = 0.2,
  maxTokens = 4096,
  fetchImpl = globalThis.fetch,
}) {
  const userContent = typeof input === 'string' ? input : JSON.stringify(input);
  const messages = [
    { role: 'system', content: system },
    {
      role: 'user',
      content: jsonSchema
        ? `${userContent}\n\nReply with a single valid JSON object only, matching this JSON schema:\n${JSON.stringify(jsonSchema.schema)}`
        : userContent,
    },
  ];
  const res = await callGroqChat({
    messages,
    temperature,
    jsonMode: Boolean(jsonSchema),
    maxTokens,
    fetchImpl,
  });
  const text = stripReasoning(res.message?.content || '');
  if (jsonSchema) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    const slice = start >= 0 && end >= start ? text.slice(start, end + 1) : text;
    try {
      return { offline: false, data: JSON.parse(slice), raw: text, model: res.model, usage: res.usage };
    } catch {
      return { offline: false, data: null, raw: text, parseError: true, model: res.model };
    }
  }
  return { offline: false, answer: text, usage: res.usage, model: res.model };
}

/**
 * Multi-step Copilot loop over live MongoDB tools (services/copilotTools.js).
 * Groq chooses read-only database tools; the server runs them under the asking
 * user's permissions & plant scope, returns tool results, and synthesizes a
 * concise grounded answer.
 */
export async function groqCopilot({
  system,
  history = [],
  question,
  tools = [],
  runTool,
  user,
  used = [],
  maxSteps = 6,
  fetchImpl = globalThis.fetch,
}) {
  const turns = history
    .slice(-6)
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.text || '').slice(0, 4000),
    }))
    .filter((m) => m.content);
  while (turns.length && turns[0].role !== 'user') turns.shift();

  const messages = [
    { role: 'system', content: system },
    ...turns,
    { role: 'user', content: question },
  ];

  const fnTools = tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters || { type: 'object', properties: {} },
    },
  }));

  let lastModel = groqModel();

  for (let step = 0; step < maxSteps; step += 1) {
    let res;
    try {
      res = await callGroqChat({
        messages,
        tools: fnTools.length ? fnTools : null,
        temperature: 0.25,
        fetchImpl,
      });
    } catch (err) {
      /* If tool calling fails after we already fetched database records, synthesize a plain answer from those records. */
      if (used.length > 0 && /tool_use_failed|failed_generation/i.test(String(err.rawMessage || err.message || ''))) {
        const synth = await callGroqChat({
          messages: [
            ...messages,
            { role: 'user', content: 'Answer the original question naturally and concisely using the live ERP data already fetched above, and include practical recommendations where helpful.' },
          ],
          tools: null,
          temperature: 0.35,
          fetchImpl,
        });
        return {
          offline: false,
          answer: stripReasoning(synth.message?.content || ''),
          tools: used,
          usage: synth.usage,
          model: synth.model,
        };
      }
      throw err;
    }

    lastModel = res.model || lastModel;
    const msg = res.message || {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (!calls.length) {
      return {
        offline: false,
        answer: stripReasoning(msg.content || ''),
        tools: used,
        usage: res.usage,
        model: lastModel,
      };
    }

    messages.push({
      role: 'assistant',
      content: msg.content || null,
      tool_calls: calls,
    });

    const results = await Promise.all(
      calls.map(async (call, idx) => {
        const name = call.function?.name || '';
        let args = {};
        if (typeof call.function?.arguments === 'string' && call.function.arguments.trim()) {
          try {
            args = JSON.parse(call.function.arguments);
          } catch {
            args = {};
          }
        } else if (call.function?.arguments && typeof call.function.arguments === 'object') {
          args = call.function.arguments;
        }
        const out = await runTool(name, args, user);
        used.push({ tool: name, args, ok: Boolean(out.ok), error: out.error || null });
        return {
          role: 'tool',
          tool_call_id: call.id || `call_${step}_${idx}`,
          name,
          content: out.ok
            ? out.json
            : JSON.stringify({ error: out.error, candidates: out.candidates }),
        };
      }),
    );

    messages.push(...results);
  }

  /* Final synthesis turn without tools so multi-step DB lookups still produce a complete answer. */
  const finalRes = await callGroqChat({
    messages: [
      ...messages,
      { role: 'user', content: 'Summarise your answer concisely using only the database tool results gathered above.' },
    ],
    tools: null,
    temperature: 0.1,
    fetchImpl,
  });

  return {
    offline: false,
    answer: stripReasoning(finalRes.message?.content || '') || 'That needed more look-ups than allowed in one question. Ask about one topic or document at a time.',
    tools: used,
    usage: finalRes.usage,
    model: finalRes.model || lastModel,
  };
}

export default { groqApiKey, groqEnabled, groqModel, groqRespond, groqCopilot };
