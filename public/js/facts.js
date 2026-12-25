// Collects what code can verify about one move: engine lines, material, hanging pieces,
// checks, forks, pins and mate threats. Explanations are written only from these facts.
import { Chess } from '../vendor/chessjs/chess.js';
import { CONFIG } from './config.js';
import { CLASSES, NAME, VALUE, captureGain, lineToSan, moverScore, other, piecesOf, sideName, uciMove, winPercent } from './review.js';

const FILES = 'abcdefgh';
const DIRECTIONS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const round1 = x => Math.round(x * 10) / 10;

/** Pieces of `color` that cannot move off a line without exposing their own king. */
export function pinnedPieces(chess, color) {
  const king = chess.findPiece({ type: 'k', color })[0];
  if (!king) return [];
  const kf = FILES.indexOf(king[0]), kr = +king[1];
  const out = [];
  for (const [df, dr] of DIRECTIONS) {
    let candidate = null;
    for (let f = kf + df, r = kr + dr; f >= 0 && f < 8 && r >= 1 && r <= 8; f += df, r += dr) {
      const square = FILES[f] + r, piece = chess.get(square);
      if (!piece) continue;
      if (piece.color === color) {
        if (candidate) break;
        candidate = { square, type: piece.type };
        continue;
      }
      const slides = piece.type === 'q' || piece.type === (df && dr ? 'b' : 'r');
      if (candidate && slides) out.push({ ...candidate, piece: NAME[candidate.type], by: NAME[piece.type], bySquare: square });
      break;
    }
  }
  return out.filter(p => p.type !== 'p');
}

/** Pieces of `victim` the other side could capture and come out ahead. Null if it can't be asked (victim is in check). */
export function hangingPieces(fen, victim) {
  const chess = new Chess(fen);
  if (chess.turn() === victim) {
    try { chess.setTurn(other(victim)); } catch { return null; }
  }
  const out = [];
  for (const p of piecesOf(chess, victim)) {
    if (p.type === 'k') continue;
    const gain = captureGain(chess, p.square);
    if (gain < 1) continue;
    const captures = chess.moves({ verbose: true }).filter(m => m.to === p.square && m.captured)
      .sort((a, b) => VALUE[a.piece] - VALUE[b.piece]);
    out.push({ square: p.square, piece: NAME[p.type], gain, by: captures[0].san });
  }
  return out;
}

/** Valuable targets attacked at once by the piece that just moved to `square`. */
function forkTargets(chess, square) {
  const attacker = chess.get(square);
  if (!attacker || captureGain(chess, square) > 0) return []; // the forking piece can simply be taken
  const victim = other(attacker.color);
  const targets = piecesOf(chess, victim).filter(p =>
    p.type !== 'p' && chess.attackers(p.square, attacker.color).includes(square) &&
    (VALUE[p.type] > VALUE[attacker.type] || !chess.attackers(p.square, victim).length));
  return targets.length >= 2 ? targets.map(p => ({ piece: NAME[p.type], square: p.square })) : [];
}

function mateInOneThreat(chess, mover) {
  if (chess.inCheck()) return null;
  const copy = new Chess(chess.fen());
  try { copy.setTurn(mover); } catch { return null; }
  const mates = copy.moves().filter(san => san.endsWith('#'));
  // If a pawn mates by promoting, name the queen rather than an underpromotion.
  return mates.find(san => !san.includes('=') || san.includes('=Q')) ?? mates[0] ?? null;
}

/**
 * Everything verifiable about playing `uci` in `fen`. Throws if the move is illegal.
 * `recaptureOn` is the square the previous move captured on, if it did.
 */
export function describeMove(fen, uci, recaptureOn = null) {
  const chess = new Chess(fen);
  const mover = chess.turn(), them = other(mover);
  const hangingBefore = hangingPieces(fen, mover);
  const pinsBefore = new Set(pinnedPieces(chess, them).map(p => p.square));
  const m = chess.move(uciMove(uci));
  const mate = chess.isCheckmate();
  const d = {
    san: m.san, uci: m.lan, color: mover, piece: NAME[m.piece], from: m.from, to: m.to,
    captures: m.captured ? NAME[m.captured] : null,
    // Material won by the capture once the best recapture is counted (can be negative).
    captureNet: m.captured ? VALUE[m.captured] - captureGain(chess, m.to) : null,
    recapture: Boolean(m.captured && m.to === recaptureOn),
    check: chess.inCheck() && !mate, mate,
    castles: m.flags.includes('k') ? 'kingside' : m.flags.includes('q') ? 'queenside' : null,
    promotes: m.promotion ? NAME[m.promotion] : null,
    forks: [], pins: [], hangs: [], threatensMate: null,
  };
  if (mate) return d;
  d.forks = forkTargets(chess, m.to);
  d.pins = pinnedPieces(chess, them).filter(p => !pinsBefore.has(p.square) && p.square !== m.to);
  d.threatensMate = mateInOneThreat(chess, mover);
  // Own pieces that this move left capturable and that were safe before it.
  const wasHanging = sq => hangingBefore?.some(h => h.square === sq);
  d.hangs = (hangingPieces(chess.fen(), mover) ?? [])
    .filter(h => !wasHanging(h.square === m.to ? m.from : h.square))
    .map(h => ({ ...h, moved: h.square === m.to }));
  return d;
}

const material = (chess, color) => piecesOf(chess, color).reduce((s, p) => s + (p.type === 'k' ? 0 : VALUE[p.type]), 0);

/** Net material `color` gains over a line (negative: loses), counting a final recapture if one is pending. */
export function materialSwing(fen, pv, color, limit = CONFIG.engine.lineLength) {
  const chess = new Chess(fen);
  const balance = () => material(chess, color) - material(chess, other(color));
  const start = balance();
  let last = null;
  for (const uci of pv.slice(0, limit)) {
    try { last = chess.move(uciMove(uci)); } catch { break; }
  }
  if (!last) return 0;
  const pending = captureGain(chess, last.to);
  return balance() - start + (chess.turn() === color ? pending : -pending);
}

export function gamePhase(fen, inBook) {
  if (inBook || +fen.split(' ')[5] <= 8) return 'opening';
  const chess = new Chess(fen);
  const heavy = c => piecesOf(chess, c).reduce((s, p) => s + ('nbrq'.includes(p.type) ? VALUE[p.type] : 0), 0);
  return heavy('w') + heavy('b') <= 26 ? 'endgame' : 'middlegame';
}

/**
 * The fact sheet for one move. `result` comes from classifyMove; `before` and `after`
 * are the engine evaluations (top lines, scores from White's side) around the move.
 */
export function collectFacts({ move, result, before, after, inBook = false, opening = '', prevCaptureOn = null }) {
  const color = move.color, L = CONFIG.engine.lineLength;
  const played = describeMove(move.before, move.uci, prevCaptureOn);
  const top = before.lines.slice(0, 3).filter(l => l.pv.length).map((l, n) => {
    const steps = lineToSan(move.before, l.pv, L);
    return {
      san: steps[0].san, uci: l.pv[0],
      eval: moverScore(l.score, color), win: round1(winPercent(l.score, color)),
      line: steps.map(s => s.san), swing: materialSwing(move.before, l.pv, color),
    };
  });
  const best = { ...top[0], ...describeMove(move.before, top[0].uci, prevCaptureOn) };
  const replyPv = after.lines[0].pv;
  const reply = replyPv.length ? {
    ...describeMove(move.after, replyPv[0], move.captured ? move.to : null),
    line: lineToSan(move.after, replyPv, L).map(s => s.san),
    swing: materialSwing(move.after, replyPv, color),
  } : null;

  const evalBefore = moverScore(before.lines[0].score, color);
  const evalAfter = moverScore(after.lines[0].score, color);
  const bad = Boolean(CLASSES[result.cls].bad);
  const mate = {
    allowed: evalAfter.mate < 0 && !(evalBefore.mate < 0) ? -evalAfter.mate : null,
    missed: evalBefore.mate > 0 && !(evalAfter.mate > 0) && !played.mate ? evalBefore.mate : null,
    keeps: evalAfter.mate > 0 ? evalAfter.mate : null,
  };

  const tags = [];
  if (bad) {
    if (mate.allowed) tags.push('allowedMate');
    if (mate.missed) tags.push('missedMate');
    const hung = reply?.captures && reply.captureNet >= 2;
    if (hung) tags.push('hung');
    else if (reply?.forks.length) tags.push('allowedFork');
    if (!result.isBest && !mate.missed) {
      if (best.captures && best.captureNet >= 2 && !(played.captures && played.to === best.to)) tags.push('missedCapture');
      else if (best.forks.length) tags.push('missedFork');
    }
  }

  return {
    fenBefore: move.before, fenAfter: move.after,
    side: sideName(color), opponent: sideName(other(color)), color,
    moveNumber: +move.before.split(' ')[5], phase: gamePhase(move.before, inBook),
    cls: result.cls, isBest: result.isBest, bad, inBook, opening,
    legalMoves: new Chess(move.before).moves().length,
    played, best, top, reply,
    playedRank: top.findIndex(l => l.uci === move.uci) + 1 || null,
    evalBefore, evalAfter,
    winBefore: round1(result.winBefore), winAfter: round1(result.winAfter), winLost: round1(result.loss),
    mate, tags,
  };
}

// ---------------------------------------------------------------- wording

export const moveLabel = f => `${f.moveNumber}${f.color === 'w' ? '.' : '...'}${f.played.san}`;

export function evalWords(s) {
  if (s.mate === 0) return s.won ? 'checkmate delivered' : 'checkmated';
  if (s.mate !== undefined) return s.mate > 0 ? `forced mate in ${s.mate}` : `gets mated in ${-s.mate}`;
  const pawns = (Math.abs(s.cp) / 100).toFixed(1);
  return pawns === '0.0' ? '0.0 (level)' : `${s.cp > 0 ? '+' : '-'}${pawns}`;
}

const points = n => `${Math.abs(n)} point${Math.abs(n) === 1 ? '' : 's'} of material`;

/** Verified statements about a described move, as plain sentences. */
function statements(d, who) {
  const out = [];
  if (d.mate) out.push(`${d.san} is checkmate.`);
  if (d.castles) out.push(`${d.san} castles ${d.castles}.`);
  if (d.promotes) out.push(`${d.san} promotes the pawn to a ${d.promotes}.`);
  if (d.captures) {
    const tail = d.captureNet > 0 ? `${who} comes out ${points(d.captureNet)} ahead on that square`
      : d.captureNet === 0 ? 'it is an even exchange on that square once the recapture is counted'
        : `counting that square alone, ${who} would be ${points(d.captureNet)} down if the piece is taken back (the line shows what actually happens)`;
    out.push(`${d.san} ${d.recapture ? 'takes back, capturing' : 'captures'} the ${d.captures} on ${d.to}; ${tail}.`);
  }
  if (d.check) out.push(`${d.san} gives check.`);
  if (d.forks.length) out.push(`After ${d.san}, the ${d.piece} on ${d.to} attacks ${d.forks.map(t => `the ${t.piece} on ${t.square}`).join(' and ')} at the same time, and it cannot be captured for free.`);
  for (const p of d.pins) out.push(`${d.san} pins the ${p.piece} on ${p.square} to its king (pinned by the ${p.by} on ${p.bySquare}).`);
  if (d.threatensMate) out.push(`After ${d.san}, ${who} threatens checkmate in one with ${d.threatensMate}.`);
  for (const h of d.hangs) {
    out.push(h.moved
      ? `After ${d.san}, the ${h.piece} on ${h.square} can be captured by ${h.by}, winning ${points(h.gain)}.`
      : `After ${d.san}, the ${h.piece} on ${h.square} is no longer safe: ${h.by} wins ${points(h.gain)}. It was safe before the move.`);
  }
  return out;
}

const swingWords = (n, who) => (n === 0 ? `material stays level for ${who}` : `${who} ends up ${points(n)} ${n > 0 ? 'ahead' : 'behind'} compared with the position before the line`);

/** The facts as text for the language model. Everything in it was computed, nothing guessed. */
export function factSheet(f) {
  const lines = [];
  const add = (...xs) => lines.push(...xs);
  add(`Move played: ${moveLabel(f)} by ${f.side}. The ${f.played.piece} goes from ${f.played.from} to ${f.played.to}. Game phase: ${f.phase}.`);
  add(`Label: ${CLASSES[f.cls].label.toLowerCase()}. ${f.side}'s winning chances went from ${f.winBefore}% to ${f.winAfter}%${f.winLost >= 0.1 ? ` (${f.winLost} points lost)` : ''}.`);
  add(`Evaluation from ${f.side}'s point of view: ${evalWords(f.evalBefore)} before the move, ${evalWords(f.evalAfter)} after it.`);
  if (f.opening) add(`Opening: ${f.opening}.`);
  add(`${f.side} had ${f.legalMoves} legal move${f.legalMoves === 1 ? '' : 's'}.`);
  add('', `What ${f.played.san} does:`);
  const own = statements(f.played, f.side);
  add(...(own.length ? own : ['No capture, check, fork, pin or direct threat.']).map(s => `- ${s}`));
  if (f.mate.allowed) add(`- After ${f.played.san}, ${f.opponent} has a forced checkmate in ${f.mate.allowed}.`);
  if (f.mate.missed) add(`- Before the move ${f.side} had a forced checkmate in ${f.mate.missed}, starting with ${f.best.san}. After ${f.played.san} it is gone.`);
  if (f.mate.keeps) add(`- After ${f.played.san}, ${f.side} has a forced checkmate in ${f.mate.keeps}.`);

  if (f.reply) {
    add('', `${f.opponent}'s best reply to ${f.played.san}: ${f.reply.san}. Line: ${f.played.san} ${f.reply.line.join(' ')}`);
    add(...statements(f.reply, f.opponent).map(s => `- ${s}`));
    add(`- Over this line, ${swingWords(f.reply.swing, f.side)}.`);
  }

  add('', `The engine's top moves for ${f.side} in the position before ${f.played.san}:`);
  f.top.forEach((l, n) => {
    add(`${n + 1}. ${l.san}${l.uci === f.played.uci ? ' (the move played)' : ''}: ${evalWords(l.eval)}, winning chances ${l.win}%. Line: ${l.line.join(' ')}`);
    if (n === 0 && !f.isBest) add(...statements(f.best, f.side).map(s => `   - ${s}`));
    add(`   - Over this line, ${swingWords(l.swing, f.side)}.`);
  });
  if (!f.playedRank) add(`${f.played.san} is not among these.`);
  return lines.join('\n');
}
