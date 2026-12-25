// Turns one move's fact sheet into a written explanation with Claude, checks the answer
// against the facts, and falls back to a template when anything goes wrong.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { Chess } from '../public/vendor/chessjs/chess.js';
import { CLASSES, classifyMove, moveFromFen } from '../public/js/review.js';
import { collectFacts, factSheet } from '../public/js/facts.js';
import { templateExplanation } from '../public/js/template.js';
import { validateExplanation } from '../public/js/validate.js';

const MODEL = process.env.EXPLAIN_MODEL || 'claude-opus-5-6';
const EFFORT = process.env.EXPLAIN_EFFORT || 'low';
const ENABLED = process.env.EXPLAIN_LLM !== 'off';
const PROMPT_VERSION = 1;
const CACHE_FILE = path.resolve(process.env.EXPLAIN_CACHE || '.cache/explanations.json');
// Models that accept the server-side refusal fallback.
const HAS_FALLBACK = /^claude-(opus-5|sonnet-5-[56]|fable-5-[12])/.test(MODEL);

const SYSTEM = `You write the move explanations in a chess game review tool. The reader is a club player going through their own game, one move at a time, with the board in front of them.

Each request gives you a fact sheet for one move. Everything on it was computed by a chess engine and checked by code. Your job is to turn those facts into a short explanation that teaches.

Use only what the fact sheet says. The reader sees your text beside the engine's lines on a board, so a move, threat, piece placement or evaluation that is not on the sheet would contradict what is in front of them. If the sheet does not say why something works, say less rather than fill the gap. Write moves exactly as the sheet writes them (Nxe5, O-O, exd8=Q+) and mention no move that is not on it.

Write 2 to 4 short sentences in total across "why" and "how_to_improve", in plain language. Name pieces and squares. Talk about what happens on the board, not about the engine or its numbers: "Black simply takes the pawn on e4" rather than "the evaluation drops". Speak to the player as "you" only in how_to_improve; elsewhere say White or Black.

For an inaccuracy, mistake or blunder: say what the move allowed or missed and the concrete consequence, then name the better move and why it works. how_to_improve is one habit, phrased as something to do at the board, that would have caught this particular error.

For a good move: say the specific thing it achieves. If the sheet shows that a natural alternative fails, say what would have gone wrong with it. Leave better_move and how_to_improve null. No praise words.

Fields:
- headline: one plain clause that states the point, under 12 words, no full stop. Start with the move.
- why: the explanation.
- better_move: for a bad move, the first of the engine's top moves, copied exactly. Otherwise null.
- how_to_improve: for a bad move, the habit. Otherwise null.
- line: moves to show on the board, copied move for move from the start of one of the lines on the sheet (usually the better line for a bad move, or the played line for a good one), 2 to 6 moves. Null if no line adds anything.

Example of the register, for a different position: "Moving the knight to g5 left the e4 pawn undefended, and Black can simply take it. Re1 defends it and keeps the attack going." with the habit "Before moving a piece, check what it was protecting."`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'why', 'better_move', 'how_to_improve', 'line'],
  properties: {
    headline: { type: 'string' },
    why: { type: 'string' },
    better_move: { type: ['string', 'null'] },
    how_to_improve: { type: ['string', 'null'] },
    line: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
  },
};

class InputError extends Error {}
class ModelOutputError extends Error {}

// ------------------------------------------------------------------ input

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

function cleanEval(e, name) {
  if (!e || !Array.isArray(e.lines) || !e.lines.length) throw new InputError(`${name} has no engine lines`);
  return {
    lines: e.lines.slice(0, 5).map(l => {
      const s = l?.score ?? {};
      const score = Number.isInteger(s.mate) ? (s.mate === 0 ? { mate: 0, winner: s.winner === 'w' ? 'w' : 'b' } : { mate: s.mate })
        : Number.isFinite(s.cp) ? { cp: Math.round(s.cp) } : null;
      if (!score) throw new InputError(`${name} has a line without a score`);
      const pv = Array.isArray(l.pv) ? l.pv.slice(0, 12) : [];
      if (!pv.every(m => typeof m === 'string' && UCI.test(m))) throw new InputError(`${name} has a malformed move`);
      return { score, pv };
    }),
  };
}

/** Rebuilds the fact sheet on the server, so only computed text ever reaches the prompt. */
export function factsFromInput(input) {
  const { fenBefore, uci, cls } = input ?? {};
  if (typeof fenBefore !== 'string' || fenBefore.length > 100) throw new InputError('fenBefore is missing');
  if (typeof uci !== 'string' || !UCI.test(uci)) throw new InputError('uci is missing');
  if (!Object.hasOwn(CLASSES, cls)) throw new InputError('unknown label');
  let move;
  try {
    new Chess(fenBefore);
    move = moveFromFen(fenBefore, uci);
  } catch {
    throw new InputError('that move is not legal in that position');
  }
  const before = cleanEval(input.before, 'before'), after = cleanEval(input.after, 'after');
  try { moveFromFen(fenBefore, before.lines[0].pv[0] ?? ''); } catch { throw new InputError('the engine line does not fit the position'); }
  const inBook = input.inBook === true;
  const opening = typeof input.opening === 'string' ? input.opening.replace(/[^\p{L}\p{N} :',.\-]/gu, '').slice(0, 80) : '';
  const result = { ...classifyMove({ move, before, after, inBook }), cls };
  const prevCaptureOn = /^[a-h][1-8]$/.test(input.prevCaptureOn) ? input.prevCaptureOn : null;
  return collectFacts({ move, result, before, after, inBook, opening, prevCaptureOn });
}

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
  let content = `Fact sheet:\n\n${factSheet(facts)}`;
  if (rejected) content += `\n\nAn earlier answer was rejected by the checker for these reasons:\n${rejected.map(e => `- ${e}`).join('\n')}\nWrite it again so that every move, square and number comes from the fact sheet.`;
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
export { InputError };
