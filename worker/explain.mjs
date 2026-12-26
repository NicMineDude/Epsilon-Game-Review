// The one route that can spend money: a written explanation for one move.
import Anthropic from '@anthropic-ai/sdk';
import { factSheet } from '../public/js/facts.js';
import { templateExplanation } from '../public/js/template.js';
import { validateExplanation } from '../public/js/validate.js';
import { InputError, PROMPT_VERSION, SCHEMA, SYSTEM, factsFromInput, promptFor } from '../server/prompt.mjs';
import { LIMITS, costMicro } from './config.mjs';
import { HttpError, clientIp, json, readJson, requireSameOrigin, sha256Hex } from './http.mjs';
import { claudeEnabled, ipKey, rateLimit, release, reserve, settle, usage } from './limits.mjs';
import { warnIfDue } from './notify.mjs';
import { requireSession } from './session.mjs';

const KEY_FOR_POOL = { special: 'ANTHROPIC_KEY_SPECIAL', paid: 'ANTHROPIC_KEY_PAID' };
const HAS_FALLBACK = /^claude-(opus-5|sonnet-5-[56]|fable-5-[12])/.test(LIMITS.model);
const bytes = text => new TextEncoder().encode(text).byteLength;
// A token is at least one byte, so byte counts are a ceiling on input tokens.
const FIXED_INPUT_BYTES = bytes(SYSTEM) + bytes(JSON.stringify(SCHEMA)) + 2000;

/** The most one call could cost: every attempt at full length, at the dearest price it could run at. */
function maxCostFor(sheet) {
  // A fallback model can cost more than the chosen one, so reserve at the dearest price.
  const perAttempt = costMicro('dearest', FIXED_INPUT_BYTES + bytes(sheet), LIMITS.maxOutputTokens);
  return perAttempt * LIMITS.maxAttempts;
}

async function ask(client, sheet, rejected) {
  const response = await client.beta.messages.create({
    model: LIMITS.model,
    max_tokens: LIMITS.maxOutputTokens,
    system: SYSTEM,
    messages: [{ role: 'user', content: promptFor(sheet, rejected) }],
    output_config: { effort: LIMITS.effort, format: { type: 'json_schema', schema: SCHEMA } },
    // If the model declines a request, let the API re-run it on a fallback model.
    ...(HAS_FALLBACK ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
  });
  // A reply without a usage count cannot be priced, so it is handled as a call with no answer.
  if (!Number.isInteger(response?.usage?.input_tokens) || !Number.isInteger(response.usage.output_tokens)) throw new Error('unreadable reply');
  // A model that is not in the price table is charged at the dearest price, never the cheapest.
  const cost = costMicro(response.model, response.usage.input_tokens, response.usage.output_tokens);
  let value = null;
  if (response.stop_reason === 'end_turn') {
    try { value = JSON.parse(response.content.findLast(b => b.type === 'text')?.text); } catch { /* treated as no answer */ }
  }
  return { value, cost };
}

/** Runs the attempts. Returns the answer (or null) and what was certainly or possibly spent. */
async function write(env, pool, facts, sheet, reservedMicro) {
  const client = new Anthropic({ apiKey: env[KEY_FOR_POOL[pool]], timeout: LIMITS.timeoutMs, maxRetries: 0 });
  let spent = 0, rejected = null;
  for (let attempt = 0; attempt < LIMITS.maxAttempts; attempt++) {
    let answer;
    try {
      answer = await ask(client, sheet, rejected);
    } catch (err) {
      // Never log the error itself: it can carry request details. A status code is enough.
      const refusedByApi = err instanceof Anthropic.APIError && err.status >= 400;
      console.warn(`claude call failed: ${refusedByApi ? `status ${err.status}` : 'no response'}`);
      // An error status means that attempt was not billed. No response at all means it may have been.
      return { value: null, spent: refusedByApi ? spent : reservedMicro, reason: 'llm_error', sure: refusedByApi };
    }
    spent += answer.cost;
    if (!answer.value) return { value: null, spent, reason: 'llm_error', sure: true };
    const checked = validateExplanation(facts, answer.value);
    if (checked.ok) return { value: checked.value, spent, sure: true };
    rejected = checked.errors;
  }
  return { value: null, spent, reason: 'validation', sure: true };
}

export async function explainRoute(request, env, ctx) {
  // 1. Who is asking. Nothing below runs for a signed-out or free account.
  requireSameOrigin(request, env);
  const { user } = await requireSession(env, request);
  if (user.tier !== 'special' && user.tier !== 'paid') throw new HttpError(403, 'not_included');

  // 2. Rate limits count every request, cached or not.
  await rateLimit(env, ctx, `explain:${await ipKey(clientIp(request))}`, LIMITS.rate.explainPerIp);
  await rateLimit(env, ctx, `explain:user:${user.id}`, LIMITS.rate.explainPerAccount);

  // 3. The request is chess data only. The position and every line are replayed here.
  let facts;
  try {
    facts = factsFromInput(await readJson(request, LIMITS.maxBodyBytes), { strict: true });
  } catch (err) {
    if (err instanceof InputError) throw new HttpError(400, 'bad_input');
    throw err;
  }
  const template = reason => ({ ...templateExplanation(facts), source: 'template', reason });
  if (facts.cls === 'book' || facts.cls === 'forced' || facts.played.mate) return json(template('label'));

  // 4. The cache key covers every fact, so made-up engine numbers only ever poison their own entry.
  const sheet = factSheet(facts);
  const cacheKey = `x:${await sha256Hex(JSON.stringify([PROMPT_VERSION, LIMITS.model, LIMITS.effort, LIMITS.maxOutputTokens, sheet, facts]))}`;
  const stored = await env.CACHE.get(cacheKey, 'json');
  if (stored) return json({ ...stored, source: 'llm', cached: true });

  // 5. The off switch, then the quota and the budget, reserved before any call is made.
  if (!(await claudeEnabled(env)) || !env[KEY_FOR_POOL[user.tier]]) return json(template('off'));
  const reservedMicro = maxCostFor(sheet);
  const call = await reserve(env, user, reservedMicro);
  if (call.refused) return json({ ...template(call.refused), quota: await usage(env, user) });

  // The call and its bookkeeping run to the end even if the visitor closes the page meanwhile,
  // so a reservation is never left behind at its worst-case cost.
  const work = (async () => {
    let result;
    try {
      result = await write(env, call.pool, facts, sheet, reservedMicro);
    } catch {
      result = { value: null, spent: reservedMicro, reason: 'llm_error', sure: false };
    }
    // 6. Correct the reservation. A call that never reached the model gives its place back.
    if (result.spent === 0 && result.sure) await release(env, call);
    else await settle(env, call, result.spent, result.value ? 'done' : 'failed');
    await warnIfDue(env, call.pool, call.month);
    return result;
  })();
  ctx.waitUntil(work.catch(() => {}));
  const result = await work;

  const quota = await usage(env, user);
  if (!result.value) return json({ ...template(result.reason), quota });
  ctx.waitUntil(env.CACHE.put(cacheKey, JSON.stringify(result.value)));
  return json({ ...result.value, source: 'llm', quota });
}
