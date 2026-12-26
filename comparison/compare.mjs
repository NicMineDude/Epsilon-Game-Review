// Runs the same fact sheets through several models and writes a blind side-by-side sheet.
//   node --env-file=.env comparison/compare.mjs
// Uses the prompt, answer format, token limit and checker the hosted site uses. Stops before
// a call that could take total spending past the ceiling.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { validateExplanation } from '../public/js/validate.js';
import { SCHEMA, SYSTEM, factsFromInput, promptFor } from '../server/prompt.mjs';
import { LIMITS, costMicro } from '../worker/config.mjs';

const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'];
const CEILING_MICRO = 6_000_000;
// The cap the comparison was run with; the site's own cap was lowered afterwards.
const MAX_TOKENS = 2000;
const here = p => new URL(p, import.meta.url).pathname;
if (!process.env.ANTHROPIC_API_KEY) { console.error('No ANTHROPIC_API_KEY. Put it in .env and run: node --env-file=.env comparison/compare.mjs'); process.exit(1); }

const positions = JSON.parse(readFileSync(here('./positions.json'), 'utf8'));
const client = new Anthropic({ timeout: 60_000, maxRetries: 0 });
const bytes = t => new TextEncoder().encode(t).byteLength;
let spent = 0, held = 0, stopped = false;

async function attempt(model, sheet, rejected) {
  const content = promptFor(sheet, rejected);
  const worst = costMicro(model, bytes(SYSTEM) + bytes(JSON.stringify(SCHEMA)) + bytes(content) + 500, MAX_TOKENS);
  if (spent + held + worst > CEILING_MICRO) { stopped = true; return { skipped: true }; }
  held += worst;
  const t0 = performance.now();
  try {
    const r = await client.messages.create({
      model, max_tokens: MAX_TOKENS, system: SYSTEM, messages: [{ role: 'user', content }],
      output_config: { effort: LIMITS.effort, format: { type: 'json_schema', schema: SCHEMA } },
    });
    const cost = costMicro(model, r.usage.input_tokens, r.usage.output_tokens);
    spent += cost;
    let value = null;
    if (r.stop_reason === 'end_turn') { try { value = JSON.parse(r.content.findLast(b => b.type === 'text')?.text); } catch { /* no answer */ } }
    return { ms: Math.round(performance.now() - t0), cost, input: r.usage.input_tokens, output: r.usage.output_tokens, stop: r.stop_reason, value };
  } catch (err) {
    // Status only: an error object can carry request details.
    return { ms: Math.round(performance.now() - t0), cost: 0, input: 0, output: 0, stop: `error ${err?.status ?? 'none'}`, value: null, apiError: true };
  } finally {
    held -= worst;
  }
}

async function explain(model, pos) {
  const facts = factsFromInput(pos.input, { strict: true });
  const attempts = [];
  let rejected = null;
  for (let i = 0; i < LIMITS.maxAttempts; i++) {
    const a = await attempt(model, pos.sheet, rejected);
    if (a.skipped) break;
    attempts.push(a);
    if (!a.value) { a.errors = [a.stop === 'end_turn' ? 'answer was not JSON' : `stopped: ${a.stop}`]; if (a.apiError) break; rejected = null; continue; }
    const checked = validateExplanation(facts, a.value);
    if (checked.ok) return { attempts, final: a.value };
    a.errors = rejected = checked.errors;
  }
  return { attempts, final: null };
}

const jobs = positions.flatMap(pos => MODELS.map(model => ({ pos, model })));
const results = [];
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < jobs.length && !stopped) {
    const { pos, model } = jobs[next++];
    results.push({ id: pos.id, model, ...(await explain(model, pos)) });
    if (results.length % 15 === 0) console.log(`${results.length}/${jobs.length} done, $${(spent / 1e6).toFixed(3)} spent`);
  }
}));

// ---------------------------------------------------------------- output
mkdirSync(here('./out/'), { recursive: true });
const letters = ['A', 'B', 'C'].sort(() => Math.random() - 0.5);
const key = Object.fromEntries(MODELS.map((m, i) => [m, letters[i]]));
writeFileSync(here('./out/key.json'), JSON.stringify(key, null, 1));
writeFileSync(here('./out/results.json'), JSON.stringify(results, null, 1));

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : 0; };
const avg = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const usd = micro => `$${(micro / 1e6).toFixed(4)}`;
const stats = MODELS.map(model => {
  const rs = results.filter(r => r.model === model && r.attempts.length);
  const cost = rs.map(r => r.attempts.reduce((a, x) => a + x.cost, 0)), ms = rs.map(r => r.attempts.reduce((a, x) => a + x.ms, 0));
  return {
    model, letter: key[model], done: rs.length,
    firstTry: rs.filter(r => r.final && r.attempts.length === 1).length,
    afterRetry: rs.filter(r => r.final && r.attempts.length === 2).length,
    failed: rs.filter(r => !r.final).length,
    rejectedAnswers: rs.reduce((a, r) => a + r.attempts.filter(x => x.errors).length, 0),
    cutOff: rs.reduce((a, r) => a + r.attempts.filter(x => x.stop === 'max_tokens').length, 0),
    avgCost: usd(avg(cost)), p95Cost: usd(pct(cost, 0.95)), avgSeconds: (avg(ms) / 1000).toFixed(1), p95Seconds: (pct(ms, 0.95) / 1000).toFixed(1),
    avgInput: Math.round(avg(rs.flatMap(r => r.attempts.map(x => x.input)))), avgOutput: Math.round(avg(rs.flatMap(r => r.attempts.map(x => x.output)))),
    maxOutput: Math.max(0, ...rs.flatMap(r => r.attempts.map(x => x.output))), total: usd(cost.reduce((a, b) => a + b, 0)),
  };
});
writeFileSync(here('./out/stats.json'), JSON.stringify({ spent: usd(spent), stoppedAtCeiling: stopped, stats }, null, 1));

const show = v => !v ? '_No valid answer after two attempts. The site would show its built-in wording._'
  : [`**${v.headline}**`, v.why, v.better_move && `Better: ${v.better_move}`, v.how_to_improve && `Habit: ${v.how_to_improve}`, v.line && `Line: ${(v.line.moves ?? v.line).join(' ')}`].filter(Boolean).join('  \n');
let md = '# Explanations side by side\n\nThe same engine facts went to three models, shown here as A, B and C. Which model is which is in `key.json`; decide what you like first.\n';
for (const pos of positions) {
  md += `\n---\n\n## ${pos.id}. ${pos.san} (${pos.cls}, ${pos.group})\n\n<details><summary>Engine facts sent to each model</summary>\n\n\`\`\`\n${pos.sheet}\n\`\`\`\n\n</details>\n`;
  for (const letter of ['A', 'B', 'C']) {
    const model = MODELS.find(m => key[m] === letter), r = results.find(x => x.id === pos.id && x.model === model);
    md += `\n### ${letter}\n\n${r ? show(r.final) : '_Not run: the spending ceiling was reached._'}\n`;
  }
}
writeFileSync(here('./out/blind.md'), md);
console.log(`\nSpent $${(spent / 1e6).toFixed(3)}${stopped ? ' (stopped at the ceiling)' : ''}`);
console.table(stats.map(({ model, ...s }) => ({ model, ...s })));
