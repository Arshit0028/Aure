import Anthropic from '@anthropic-ai/sdk';
import { env, isAnthropicConfigured } from '../config/env.js';

/**
 * Claude for the ERP copilot and AI helpers (aiService.js).
 *
 *   model     ANTHROPIC_MODEL, default claude-opus-5-5
 *   effort    ANTHROPIC_EFFORT, default medium (low | medium | high | xhigh | max)
 *
 * Everything runs server-side; the key never reaches a browser. The copilot
 * gets read-only tools (copilotTools.js) that run under the asking user's own
 * permissions and plant scope — Claude reads company data only through them,
 * and never writes.
 *
 * Refusals: on models that take it, a declined request is re-run server-side
 * on Anthropic's recommended fallback model (`fallbacks: "default"`). A decline
 * that still stands comes back as a plain message, never as an error page.
 */

let client = null;
const claude = () => (client ||= new Anthropic({ apiKey: env.anthropic.apiKey, timeout: 120_000, maxRetries: 2 }));

export const claudeEnabled = () => isAnthropicConfigured();
export const claudeModel = () => env.anthropic.model;

/* Effort is accepted by the Claude 5 family; older models reject it. */
const takesEffort = (model) => /^claude-(opus|sonnet|haiku|fable|mythos)-5/.test(model);
/* Server-side fallbacks ("default" form) on these models (Claude API). */
const takesFallbacks = (model) => /^claude-(opus-5|opus-5-5|fable-5-1|sonnet-5-5)$/.test(model);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function outputConfig(model, extra = {}) {
  const effort = EFFORTS.includes(env.anthropic.effort) ? env.anthropic.effort : 'medium';
  const cfg = { ...(takesEffort(model) ? { effort } : {}), ...extra };
  return Object.keys(cfg).length ? cfg : undefined;
}

async function create(req) {
  if (takesFallbacks(req.model)) {
    return claude().beta.messages.create({ ...req, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  }
  return claude().messages.create(req);
}

const textOf = (res) => (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
const refusalText = (res) => `I can't help with that request${res.stop_details?.explanation ? ` (${res.stop_details.explanation})` : ''}. Try asking it differently, or about a specific document, report or person.`;

/**
 * After a mid-output fallback the content holds a `fallback` marker: only the
 * text before it, and everything after it, is sent back; tool calls before it
 * never ran and must not be echoed.
 */
export function echoable(content = []) {
  const last = content.map((b) => b.type).lastIndexOf('fallback');
  if (last < 0) return content;
  return [...content.slice(0, last).filter((b) => b.type === 'text'), ...content.slice(last + 1)];
}

/** One question, one answer — or JSON when a schema is given. */
export async function claudeRespond({ system, input, jsonSchema = null, maxTokens = 16000 }) {
  const model = claudeModel();
  const base = { model, max_tokens: maxTokens, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: input }] };
  let res;
  try {
    res = await create({ ...base, output_config: outputConfig(model, jsonSchema ? { format: { type: 'json_schema', schema: jsonSchema.schema } } : {}) });
  } catch (err) {
    /* A schema the structured-output validator does not take: ask for JSON in the prompt instead. */
    if (!(jsonSchema && err instanceof Anthropic.BadRequestError)) throw err;
    res = await create({ ...base, output_config: outputConfig(model), messages: [{ role: 'user', content: `${input}\n\nReply with one JSON object only, matching this JSON schema:\n${JSON.stringify(jsonSchema.schema)}` }] });
  }
  if (res.stop_reason === 'refusal') return jsonSchema ? { offline: false, data: null, refused: true, raw: '' } : { offline: false, answer: refusalText(res), refused: true };
  const text = textOf(res);
  if (jsonSchema) {
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    try { return { offline: false, data: JSON.parse(json), raw: text, model: res.model }; } catch { return { offline: false, data: null, raw: text, parseError: true, model: res.model }; }
  }
  return { offline: false, answer: text, usage: res.usage, model: res.model };
}

/**
 * The copilot's tool loop: Claude picks read-only tools, the server runs them
 * as the asking user, results go back as tool_result blocks, until Claude
 * answers or maxSteps rounds have run.
 */
export async function claudeCopilot({ system, history = [], question, tools, runTool, user, used, maxSteps = 6 }) {
  const model = claudeModel();
  const turns = history.slice(-6).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.text || '').slice(0, 4000) })).filter((m) => m.content);
  while (turns.length && turns[0].role !== 'user') turns.shift();
  const messages = [...turns, { role: 'user', content: question }];
  const claudeTools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));

  for (let step = 0; step < maxSteps; step += 1) {
    const res = await create({
      model, max_tokens: 16000,
      /* Stable prefix (tools + system) is cached; the question and its date ride in the messages. */
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      tools: claudeTools, messages, output_config: outputConfig(model),
    });
    if (res.stop_reason === 'refusal') return { offline: false, answer: refusalText(res), refused: true, tools: used, model: res.model };
    const content = echoable(res.content);
    messages.push({ role: 'assistant', content });
    if (res.stop_reason === 'pause_turn') continue;
    /* A reply cut off at max_tokens may hold a half-written tool call — never run it. */
    if (res.stop_reason === 'max_tokens') return { offline: false, answer: textOf({ content }) || 'The answer was cut off — ask a narrower question.', tools: used, model: res.model };
    const calls = content.filter((b) => b.type === 'tool_use');
    if (!calls.length) return { offline: false, answer: textOf({ content }), tools: used, usage: res.usage, model: res.model };
    /* Parallel calls run together; every result goes back in one user turn. */
    const results = await Promise.all(calls.map(async (call) => {
      const args = call.input && typeof call.input === 'object' ? call.input : {};
      const out = await runTool(call.name, args, user);
      used.push({ tool: call.name, args, ok: Boolean(out.ok), error: out.error || null });
      return out.ok
        ? { type: 'tool_result', tool_use_id: call.id, content: out.json }
        : { type: 'tool_result', tool_use_id: call.id, content: JSON.stringify({ error: out.error, candidates: out.candidates }), is_error: true };
    }));
    messages.push({ role: 'user', content: results });
  }
  return { offline: false, answer: 'That needed more look-ups than allowed in one question. Ask about one person, one report or one document at a time.', tools: used, model };
}

export default { claudeEnabled, claudeModel, claudeRespond, claudeCopilot };
