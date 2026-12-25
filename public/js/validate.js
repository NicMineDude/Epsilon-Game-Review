// Checks a written explanation against the fact sheet. Anything the facts don't support
// (a move, a piece on a square, an evaluation, a mate count) makes it fail.
import { Chess } from '../vendor/chessjs/chess.js';
import { CLASSES, NAME } from './review.js';

const SAN = /\b(?:[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=[QRBN])?|[a-h][18]=[QRBN]|O-O-O|O-O|0-0-0|0-0)[+#]?/g;
const BANNED = /engine prefers|inaccurate because|worsen(?:s|ed)? your position|look for better moves|great move!|well played/i;
const norm = san => san.replace(/[+#!?]/g, '').replace(/0/g, 'O');
const isStr = x => typeof x === 'string' && x.trim().length > 0;

/** Every move and every piece placement that occurs in the supplied lines. */
function vocabulary(f) {
  const sans = new Set(), placements = new Set();
  const walk = (fen, moves) => {
    const chess = new Chess(fen);
    const snap = () => chess.board().flat().forEach(p => p && placements.add(`${NAME[p.type]} ${p.square}`));
    snap();
    for (const san of moves) {
      try { chess.move(san); } catch { break; }
      sans.add(norm(san));
      snap();
    }
  };
  for (const l of f.top) walk(f.fenBefore, l.line);
  walk(f.fenBefore, [f.played.san, ...(f.reply?.line ?? [])]);
  for (const d of [f.played, f.best, f.reply]) if (d?.threatensMate) sans.add(norm(d.threatensMate));
  for (const d of [f.played, f.best, f.reply]) for (const h of d?.hangs ?? []) sans.add(norm(h.by));
  return { sans, placements };
}

const startsWith = (full, part) => part.length <= full.length && part.every((m, i) => norm(m) === norm(full[i]));

/** Returns { ok, errors, value }. `value.line` becomes { from: 'before' | 'after', moves }. */
export function validateExplanation(f, raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['The answer was not a JSON object.'] };
  const { headline, why, better_move = null, how_to_improve = null, line = null } = raw;
  if (!isStr(headline) || !isStr(why)) return { ok: false, errors: ['"headline" and "why" must be non-empty strings.'] };
  if (better_move !== null && !isStr(better_move)) errors.push('"better_move" must be a move or null.');
  if (how_to_improve !== null && !isStr(how_to_improve)) errors.push('"how_to_improve" must be a string or null.');
  if (line !== null && !(Array.isArray(line) && line.length && line.length <= 10 && line.every(isStr))) errors.push('"line" must be a list of moves or null.');
  if (errors.length) return { ok: false, errors };

  const { sans, placements } = vocabulary(f);
  const text = [headline, why, how_to_improve ?? ''].join(' ');
  const bad = CLASSES[f.cls].bad;

  for (const san of new Set(text.match(SAN) ?? [])) {
    if (!sans.has(norm(san))) errors.push(`The move ${san} is not in the supplied facts.`);
  }
  for (const [, piece, square] of text.matchAll(/\b(pawn|knight|bishop|rook|queen|king) (?:on|at) ([a-h][1-8])\b/gi)) {
    if (!placements.has(`${piece.toLowerCase()} ${square}`)) errors.push(`The facts never show a ${piece.toLowerCase()} on ${square}.`);
  }
  const mates = new Set([f.mate.allowed, f.mate.missed, f.mate.keeps, ...[f.evalBefore, f.evalAfter, ...f.top.map(l => l.eval)].map(s => Math.abs(s.mate ?? 0))].filter(Boolean));
  for (const [, n] of text.matchAll(/\b(?:mate|checkmate) in (\d+)/gi)) {
    if (!mates.has(+n)) errors.push(`The facts contain no mate in ${n}.`);
  }
  const evals = new Set([f.evalBefore, f.evalAfter, ...f.top.map(l => l.eval)].filter(s => s.cp !== undefined).map(s => (Math.abs(s.cp) / 100).toFixed(1)));
  for (const [, n] of text.matchAll(/[+\-−]\s?(\d+\.\d)\b/g)) {
    if (!evals.has(n)) errors.push(`The evaluation ${n} is not in the supplied facts.`);
  }
  const percents = new Set([f.winBefore, f.winAfter, f.winLost, ...f.top.map(l => l.win)].flatMap(x => [Math.round(x), Math.floor(x), Math.ceil(x)]));
  for (const [, n] of text.matchAll(/\b(\d+(?:\.\d)?)\s?%/g)) {
    if (!percents.has(Math.round(+n))) errors.push(`The percentage ${n}% is not in the supplied facts.`);
  }
  if (BANNED.test(text)) errors.push('It uses a generic phrase that is not allowed; say the concrete thing instead.');
  const sentences = [why, how_to_improve ?? ''].join(' ').split(/[.!?]+(?:\s|$)/).filter(s => s.trim()).length;
  if (sentences > 5 || text.length > 700) errors.push('It is too long: 2 to 4 short sentences in total.');

  let better = null;
  if (better_move !== null) {
    const match = f.top.find(l => norm(l.san) === norm(better_move));
    if (!match) errors.push(`better_move ${better_move} is not one of the engine's top moves.`);
    else if (match.uci === f.played.uci) errors.push('better_move is the move that was played.');
    else better = match.san;
  }
  if (bad && !f.isBest && !better && !errors.length) errors.push('A bad move needs better_move.');
  if (CLASSES[f.cls].good && f.isBest && better_move !== null) errors.push('The played move was the best one, so better_move must be null.');
  if (!bad && how_to_improve !== null) errors.push('how_to_improve is only for inaccuracies, mistakes and blunders; use null.');

  let shown = null;
  if (line !== null) {
    const fromBefore = [...f.top.map(l => l.line), [f.played.san, ...(f.reply?.line ?? [])]].find(l => startsWith(l, line));
    const fromAfter = f.reply && startsWith(f.reply.line, line) ? f.reply.line : null;
    if (fromBefore) shown = { from: 'before', moves: fromBefore.slice(0, line.length) };
    else if (fromAfter) shown = { from: 'after', moves: fromAfter.slice(0, line.length) };
    else errors.push('"line" must copy the start of one of the supplied lines, move for move.');
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, errors, value: { headline: headline.trim().replace(/\.$/, ''), why: why.trim(), better_move: better, how_to_improve: how_to_improve?.trim() ?? null, line: shown } };
}
