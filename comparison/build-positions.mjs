// Analyses the comparison games with the same Stockfish build and the same labelling code as
// the site, then picks about 40 moves spread over blunders, mistakes, good moves, openings and endgames.
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { CONFIG } from '../public/js/config.js';
import { bookInfo, classifyMove, parseGame, terminalScore } from '../public/js/review.js';
import { collectFacts, factSheet } from '../public/js/facts.js';
import { factsFromInput } from '../server/prompt.mjs';

const here = p => new URL(p, import.meta.url).pathname;
// The engine file is CommonJS, so it runs from a folder outside this ES-module package.
const dir = here('../node_modules/.cache/stockfish/');
mkdirSync(dir, { recursive: true });
for (const f of ['stockfish-19-lite-single.js', 'stockfish-19-lite-single.wasm']) cpSync(here(`../public/vendor/stockfish/${f}`), dir + f);
writeFileSync(dir + 'package.json', '{"type":"commonjs"}');

const engine = spawn(process.execPath, [dir + 'stockfish-19-lite-single.js'], { stdio: ['pipe', 'pipe', 'ignore'] });
let listener = null;
createInterface({ input: engine.stdout }).on('line', l => listener?.(l));
const ask = (commands, isDone, onLine) => new Promise(resolve => {
  listener = line => { onLine?.(line); if (isDone(line)) resolve(line); };
  for (const c of commands) engine.stdin.write(c + '\n');
});
await ask(['uci'], l => l === 'uciok');
await ask(['setoption name Hash value 32', 'isready'], l => l === 'readyok');

// Same commands and parsing as public/js/engine.js.
async function analyse(startFen, uciMoves, turn, depth = 15) {
  const found = [], sign = turn === 'w' ? 1 : -1;
  await ask(['ucinewgame', `setoption name MultiPV value ${CONFIG.engine.multiPv}`, `position fen ${startFen}${uciMoves.length ? ` moves ${uciMoves.join(' ')}` : ''}`, `go depth ${depth} movetime 8000`],
    l => l.startsWith('bestmove'), line => {
      const m = /^info .*?\bdepth (\d+).*? multipv (\d+) score (cp|mate) (-?\d+) (?!lowerbound|upperbound).*? pv (.+)$/.exec(line);
      if (m) found[m[2] - 1] = { score: { [m[3]]: +m[4] * sign || 0 }, pv: m[5].trim().split(' ').slice(0, 10) };
    });
  if (!found[0]) throw new Error('no evaluation');
  return { lines: found.filter(Boolean) };
}

const book = JSON.parse(readFileSync(here('../public/data/openings.json'), 'utf8'));
const all = [];
for (const [g, pgn] of readFileSync(here('./games.pgn'), 'utf8').split(/\n(?=\[Event )/).entries()) {
  const game = parseGame(pgn), uci = game.moves.map(m => m.uci), info = bookInfo(game, book);
  const fens = [game.startFen, ...game.moves.map(m => m.after)], evals = [];
  for (const [i, fen] of fens.entries()) {
    const score = terminalScore(fen);
    evals[i] = score ? { lines: [{ score, pv: [] }] } : await analyse(game.startFen, uci.slice(0, i), fen.split(' ')[1]);
  }
  game.moves.forEach((move, i) => {
    const before = evals[i], after = evals[i + 1], prev = game.moves[i - 1];
    const result = classifyMove({ move, before, after, inBook: info[i].inBook, prev });
    const prevCaptureOn = prev?.captured ? prev.to : null;
    const facts = collectFacts({ move, result, before, after, inBook: info[i].inBook, opening: info[i].opening, prevCaptureOn });
    const pieces = move.before.split(' ')[0].replace(/[^a-zA-Z]/g, '').length;
    all.push({ game: g + 1, ply: i + 1, san: move.san, cls: result.cls, phase: facts.phase, pieces, mate: Boolean(facts.played.mate),
      input: { fenBefore: move.before, uci: move.uci, cls: result.cls, inBook: info[i].inBook, ...(prevCaptureOn ? { prevCaptureOn } : {}), before, after } });
  });
  console.log(`game ${g + 1}: ${game.moves.length} moves`);
}
engine.stdin.write('quit\n');

// Only moves the hosted site would send to a model: not book, forced or mating moves, and valid under its strict checks.
const usable = all.filter(m => !['book', 'forced'].includes(m.cls) && !m.mate && (() => { try { factsFromInput(m.input, { strict: true }); return true; } catch { return false; } })());
const picked = [], take = (label, n, test) => {
  const pool = usable.filter(m => !picked.includes(m) && test(m));
  // Spread the picks across games instead of taking the first few.
  for (let i = 0; i < n && pool.length; i++) { const m = pool.splice(Math.floor(i * 7919 % pool.length), 1)[0]; picked.push(Object.assign(m, { group: label })); }
};
const good = new Set(['best', 'excellent', 'good', 'great', 'brilliant']);
take('opening', 6, m => m.phase === 'opening');
take('endgame', 7, m => m.pieces <= 10);
take('blunder', 8, m => m.cls === 'blunder');
take('mistake', 7, m => m.cls === 'mistake');
take('inaccuracy', 4, m => m.cls === 'inaccuracy');
take('good move', 8, m => good.has(m.cls));
const out = picked.map((m, i) => ({ id: i + 1, group: m.group, game: m.game, ply: m.ply, san: m.san, cls: m.cls, input: m.input, sheet: factSheet(factsFromInput(m.input, { strict: true })) }));
writeFileSync(here('./positions.json'), JSON.stringify(out, null, 1));
const tally = xs => Object.entries(xs.reduce((a, x) => (a[x] = (a[x] || 0) + 1, a), {})).map(([k, v]) => `${k} ${v}`).join(', ');
console.log(`${all.length} moves analysed, ${usable.length} usable, ${out.length} picked`);
console.log('by group:', tally(out.map(m => m.group))); console.log('by label:', tally(out.map(m => m.cls)));
console.log('sheet length: avg', Math.round(out.reduce((a, m) => a + m.sheet.length, 0) / out.length), 'max', Math.max(...out.map(m => m.sheet.length)));
