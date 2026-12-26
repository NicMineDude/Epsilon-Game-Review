// Turns one move's fact sheet into a written explanation with Claude, checks the answer
// against the facts, and falls back to a template when anything goes wrong.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { factSheet } from '../public/js/facts.js';
import { InputError, PROMPT_VERSION, SCHEMA, SYSTEM, factsFromInput, promptFor } from './prompt.mjs';
import { templateExplanation } from '../public/js/template.js';
import { validateExplanation } from '../public/js/validate.js';

const MODEL = process.env.EXPLAIN_MODEL || 'claude-opus-5-6';
const EFFORT = process.env.EXPLAIN_EFFORT || 'low';
const ENABLED = process.env.EXPLAIN_LLM !== 'off';
const CACHE_FILE = path.resolve(process.env.EXPLAIN_CACHE || '.cache/explanations.json');
// Models that accept the server-side refusal fallback.
const HAS_FALLBACK = /^claude-(opus-5|sonnet-5-[56]|fable-5-[12])/.test(MODEL);

class ModelOutputError extends Error {}

// ------------------------------------------------------------------ cache

let cache = null, saving = null;

async function loadCache() {
  if (cache) return cache;
  try { cache = JSON.parse(await readFile(CACHE_FILE, 'utf8')); } catch { cache = {}; }
  return cache;
}

function saveCache() {
  saving ??= new Promise(resolve => setTimeout(resolve, 500)).then(async () => {
    saving = null;
    await mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await writeFile(`${CACHE_FILE}.tmp`, JSON.stringify(cache));
    await rename(`${CACHE_FILE}.tmp`, CACHE_FILE);
  }).catch(err => console.error('Could not save the explanation cache:', err.message));
}

const keyFor = f => createHash('sha256')
  .update(JSON.stringify([PROMPT_VERSION, MODEL, f.fenBefore, f.played.uci, f.cls, f.best.uci, f.reply?.uci ?? '']))
  .digest('hex');

// ------------------------------------------------------------------ model

let client = null;
let credentialsMissingUntil = 0;
let lastState = ENABLED ? 'untested' : 'off';

async function askModel(facts, rejected) {
  client ??= new Anthropic({ timeout: 60_000 });
  const content = promptFor(factSheet(facts), rejected);
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: 'user', content }],
    output_config: { ...(EFFORT === 'none' ? {} : { effort: EFFORT }), format: { type: 'json_schema', schema: SCHEMA } },
    // If the model declines a request, let the API re-run it on a fallback model.
    ...(HAS_FALLBACK ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
  });
  // refusal, max_tokens and schema_enforcement_failed all mean there is no usable answer.
  if (response.stop_reason !== 'end_turn') throw new ModelOutputError(response.stop_reason ?? 'no stop reason');
  const text = response.content.findLast(b => b.type === 'text')?.text;
  try {
    return JSON.parse(text);
  } catch {
    throw new ModelOutputError('the answer was not JSON');
  }
}

const inFlight = new Map();
// Answers that fell back to the template, kept for a while so a reload doesn't pay for them again.
const failed = new Map();
let active = 0;
const waiting = [];
async function limited(fn) {
  if (active >= 4) await new Promise(resolve => waiting.push(resolve));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

async function write(facts) {
  const fallback = reason => ({ ...templateExplanation(facts), source: 'template', reason });
  if (!ENABLED) return fallback('off');
  if (Date.now() < credentialsMissingUntil) return fallback('no_credentials');
  try {
    let rejected = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const raw = await limited(() => askModel(facts, rejected));
      const checked = validateExplanation(facts, raw);
      lastState = 'ok';
      if (checked.ok) return { ...checked.value, source: 'llm' };
      rejected = checked.errors;
      console.warn(`Explanation for ${facts.played.san} rejected (attempt ${attempt + 1}): ${rejected.join(' ')}`);
    }
    return fallback('validation');
  } catch (err) {
    const noCredentials = err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError
      || (err instanceof Anthropic.AnthropicError && !(err instanceof Anthropic.APIError));
    if (noCredentials) {
      credentialsMissingUntil = Date.now() + 5 * 60_000;
      if (lastState !== 'no_credentials') console.warn(`No working Anthropic credentials (${err.message}). Using template explanations.`);
      lastState = 'no_credentials';
      return fallback('no_credentials');
    }
    lastState = 'error';
    if (err instanceof ModelOutputError) console.warn(`Model gave no usable answer for ${facts.played.san}: ${err.message}`);
    else if (err instanceof Anthropic.RateLimitError) console.warn('Rate limited by the API.');
    else if (err instanceof Anthropic.APIError) console.warn(`API error ${err.status}: ${err.message}`);
    else console.warn(`Explanation failed: ${err.message}`);
    return fallback('llm_error');
  }
}

/** The explanation for one move. Throws InputError for bad input; never throws for model trouble. */
export async function explain(input) {
  const facts = factsFromInput(input);
  // Book and forced moves are labelled, not explained: nothing for a model to add.
  if (facts.cls === 'book' || facts.cls === 'forced' || facts.played.mate) return { ...templateExplanation(facts), source: 'template', reason: 'label' };
  const key = keyFor(facts);
  const stored = (await loadCache())[key];
  if (stored) return { ...stored, cached: true };
  const earlier = failed.get(key);
  if (earlier && earlier.until > Date.now() && input.retry !== true) return earlier.result;
  if (inFlight.has(key)) return inFlight.get(key);
  const job = write(facts).then(result => {
    if (result.source === 'llm') { cache[key] = result; saveCache(); failed.delete(key); }
    else if (result.reason === 'validation' || result.reason === 'llm_error') failed.set(key, { result, until: Date.now() + 10 * 60_000 });
    return result;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

export const status = () => ({ model: MODEL, state: lastState });
export { InputError, factsFromInput };
