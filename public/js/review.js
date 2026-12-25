// Pure game-review logic: no DOM and no engine, so it can be tested in Node.
// Scores are always from White's point of view: {cp: 35} or {mate: 3} / {mate: -2}.
// A position that is already checkmate is {mate: 0, winner: 'w' | 'b'}.
import { Chess } from '../vendor/chessjs/chess.js';

export const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
export const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

export const CLASSES = {
  brilliant:  { label: 'Brilliant',  glyph: '!!', color: '#26c2a3', phrase: 'is brilliant' },
  great:      { label: 'Great',      glyph: '!',  color: '#6f9fd0', phrase: 'is a great move' },
  best:       { label: 'Best',       glyph: '★',  color: '#81b64c', phrase: 'is the best move' },
  excellent:  { label: 'Excellent',  glyph: '✓✓', color: '#81b64c', phrase: 'is excellent' },
  good:       { label: 'Good',       glyph: '✓',  color: '#95b776', phrase: 'is good' },
  book:       { label: 'Book',       glyph: 'B',  color: '#c19a72', phrase: 'is a book move' },
  forced:     { label: 'Forced',     glyph: '→',  color: '#97a09b', phrase: 'was the only legal move' },
  inaccuracy: { label: 'Inaccuracy', glyph: '?!', color: '#f0c15c', phrase: 'is an inaccuracy' },
  mistake:    { label: 'Mistake',    glyph: '?',  color: '#f09a53', phrase: 'is a mistake' },
  miss:       { label: 'Miss',       glyph: '✕',  color: '#ff8176', phrase: 'is a missed chance' },
  blunder:    { label: 'Blunder',    glyph: '??', color: '#f4534a', phrase: 'is a blunder' },
};
export const BAD = new Set(['mistake', 'miss', 'blunder']);

const other = c => (c === 'w' ? 'b' : 'w');
const side = c => (c === 'w' ? 'White' : 'Black');
const bookKey = fen => fen.split(' ').slice(0, 4).join(' ');
const uciMove = uci => ({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });

/** Chance of winning for `color`, 0..1 (Lichess's published win-percentage curve). */
export function winChance(score, color = 'w') {
  let white;
  if (score.mate !== undefined) {
    white = score.mate === 0 ? (score.winner === 'w' ? 1 : 0) : score.mate > 0 ? 1 : 0;
  } else {
    const cp = Math.max(-1000, Math.min(1000, score.cp));
    white = 1 / (1 + Math.exp(-0.00368208 * cp));
  }
  return color === 'w' ? white : 1 - white;
}

export function formatScore(score) {
  if (score.mate !== undefined) {
    if (score.mate === 0) return score.winner === 'w' ? '1-0' : '0-1';
    return `${score.mate < 0 ? '-' : ''}M${Math.abs(score.mate)}`;
  }
  const pawns = score.cp / 100;
  return (pawns > 0 ? '+' : '') + pawns.toFixed(1);
}

export function parseGame(pgn) {
  const chess = new Chess();
  chess.loadPgn(pgn);
  const headers = chess.getHeaders();
  const clocks = {};
  for (const { fen, comment } of chess.getComments()) {
    const m = /\[%clk ([\d:.]+)\]/.exec(comment ?? '');
    if (m) clocks[fen] = m[1].replace(/^0:/, '').replace(/\.\d+$/, '');
  }
  const moves = chess.history({ verbose: true }).map(m => ({
    san: m.san, uci: m.lan, before: m.before, after: m.after, color: m.color, piece: m.piece,
    captured: m.captured, promotion: m.promotion, from: m.from, to: m.to, clock: clocks[m.after],
  }));
  return { headers, moves, startFen: moves[0]?.before ?? chess.fen() };
}

/** Final result of a finished position, or null when the engine should look at it. */
export function terminalScore(fen) {
  const chess = new Chess(fen);
  if (chess.isCheckmate()) return { mate: 0, winner: other(chess.turn()) };
  if (chess.isStalemate() || chess.isInsufficientMaterial()) return { cp: 0 };
  return null;
}

/**
 * Material the side to move wins by capturing on `square`, assuming both sides keep
 * recapturing with their cheapest piece and may stop at any time. Uses legal moves, so
 * pinned pieces are handled.
 */
export function captureGain(chess, square) {
  const captures = chess.moves({ verbose: true }).filter(m => m.to === square && m.captured);
  if (!captures.length) return 0;
  captures.sort((a, b) => VALUE[a.piece] - VALUE[b.piece]);
  const m = captures[0];
  chess.move({ from: m.from, to: m.to, promotion: m.promotion });
  const gain = VALUE[m.captured] - captureGain(chess, square);
  chess.undo();
  return Math.max(0, gain);
}

const pieces = (chess, color) => chess.board().flat().filter(p => p && p.color === color);

/** Did this move deliberately give up a piece (not just a pawn)? */
export function isSacrifice(move) {
  const after = new Chess(move.after);
  const won = move.captured ? VALUE[move.captured] : 0;
  let before = null;
  try {
    before = new Chess(move.before);
    before.setTurn(other(move.color));
  } catch {
    before = null; // in check: cannot ask what was hanging before
  }
  return pieces(after, move.color).some(p => {
    if (p.type === 'p' || p.type === 'k') return false;
    if (captureGain(after, p.square) - won < 2) return false;
    if (p.square === move.to) return !before || captureGain(before, move.from) < 2;
    return before !== null && captureGain(before, p.square) < 2;
  });
}

/** Squares of valuable targets attacked at once by the piece that just moved to `square`. */
function forkTargets(fen, square) {
  const chess = new Chess(fen);
  const attacker = chess.get(square);
  if (!attacker) return [];
  if (captureGain(chess, square) > 0) return []; // the forking piece can simply be taken
  const victim = other(attacker.color);
  const targets = pieces(chess, victim).filter(p =>
    p.type !== 'p' && chess.attackers(p.square, attacker.color).includes(square) &&
    (VALUE[p.type] > VALUE[attacker.type] || !chess.attackers(p.square, victim).length));
  return targets.length >= 2 ? targets : [];
}

export function playUci(fen, uci) {
  const chess = new Chess(fen);
  const m = chess.move(uciMove(uci));
  return { san: m.san, after: m.after, captured: m.captured, piece: m.piece, from: m.from, to: m.to, color: m.color };
}

export function lineToSan(fen, pv, limit = 8) {
  const chess = new Chess(fen);
  const out = [];
  for (const uci of pv.slice(0, limit)) {
    try {
      const m = chess.move(uciMove(uci));
      out.push({ san: m.san, fen: m.after, from: m.from, to: m.to });
    } catch { break; }
  }
  return out;
}

function classify(move, i, ctx) {
  const { evals, book, stillBook, prev } = ctx;
  const here = evals[i], next = evals[i + 1];
  const [top, second] = here.lines;
  const bestUci = top.pv[0];
  const isBest = move.uci === bestUci || (next.lines[0].score.mate === 0);
  const wpBest = winChance(top.score, move.color);
  const wpAfter = isBest ? wpBest : winChance(next.lines[0].score, move.color);
  const loss = Math.max(0, wpBest - wpAfter);
  const done = cls => ({ cls, loss, isBest, bestUci });

  if (stillBook && bookKey(move.after) in book && loss < 0.1) return done('book');
  if (new Chess(move.before).moves().length === 1) return done('forced');

  if (isBest || loss < 0.02) {
    const wpSecond = second ? winChance(second.score, move.color) : wpBest;
    if (wpAfter >= 0.5 && wpSecond < 0.95 && next.lines[0].score.mate !== 0 && isSacrifice(move)) return done('brilliant');
    if (isBest) {
      const start = new Chess(move.before);
      const obvious = (move.captured && (captureGain(start, move.to) > 0 || prev?.to === move.to)) || start.inCheck() || next.lines[0].score.mate === 0;
      if (second && wpBest - wpSecond >= 0.15 && wpBest >= 0.45 && !obvious) return done('great');
      return done('best');
    }
    return done('excellent');
  }
  if (loss < 0.05) return done('good');
  if (loss < 0.1) return done('inaccuracy');
  // The opponent just slipped and we let them off, without ending up worse ourselves.
  if (prev && prev.loss >= 0.1 && wpAfter >= 0.4) return done('miss');
  return done(loss < 0.2 ? 'mistake' : 'blunder');
}

/** Plain-language reasons, checked against the actual position. */
function explain(move, r, evals, i, prev) {
  const me = side(move.color), them = side(other(move.color));
  const notes = [], tags = [];
  const next = evals[i + 1].lines[0], top = evals[i].lines[0];
  const mateFor = (s, c) => s.mate !== undefined && s.mate !== 0 && (s.mate > 0) === (c === 'w');

  if (move.san.endsWith('#')) return { notes: ['Checkmate. Game over!'], tags };

  if (r.loss >= 0.05) {
    if (mateFor(next.score, other(move.color)) && !mateFor(top.score, other(move.color))) {
      const reply = next.pv[0] && playUci(move.after, next.pv[0]).san;
      notes.push(`This lets ${them} force checkmate in ${Math.abs(next.score.mate)}${reply ? `, starting with ${reply}` : ''}.`);
      tags.push('allowedMate');
    } else if (next.pv[0]) {
      const reply = playUci(move.after, next.pv[0]);
      const gain = reply.captured ? captureGain(new Chess(move.after), reply.to) - (move.captured ? VALUE[move.captured] : 0) : 0;
      const fork = forkTargets(reply.after, reply.to);
      if (gain >= 1) {
        notes.push(gain >= VALUE[reply.captured]
          ? `${them} can win the ${NAME[reply.captured]} on ${reply.to} with ${reply.san}.`
          : `${them} can win material with ${reply.san}.`);
        if (gain >= 2) tags.push('hung');
      } else if (fork.length) {
        notes.push(`It allows ${reply.san}, attacking the ${fork.map(p => NAME[p.type]).join(' and the ')} at the same time.`);
        tags.push('fork');
      } else {
        notes.push(`${them}'s strongest reply is ${reply.san}.`);
      }
    }
    if (!r.isBest) {
      const best = playUci(move.before, r.bestUci);
      const gain = best.captured ? captureGain(new Chess(move.before), best.to) : 0;
      const fork = forkTargets(best.after, best.to);
      if (mateFor(top.score, move.color) && !mateFor(next.score, move.color)) {
        notes.push(`${me} had a forced checkmate in ${Math.abs(top.score.mate)}, starting with ${best.san}.`);
        tags.push('missedMate');
      } else if (gain >= 1) {
        notes.push(`${best.san} was better: it wins ${gain >= VALUE[best.captured] ? `the ${NAME[best.captured]} on ${best.to}` : 'material'}.`);
        if (gain >= 2) tags.push('missedWin');
      } else if (fork.length) {
        notes.push(`${best.san} was better: it attacks the ${fork.map(p => NAME[p.type]).join(' and the ')} at the same time.`);
        tags.push('missedWin');
      } else {
        notes.push(`${best.san} was better.`);
      }
    }
    return { notes, tags };
  }

  const gain = move.captured ? captureGain(new Chess(move.before), move.to) : 0;
  const fork = forkTargets(move.after, move.to);
  if (r.cls === 'book') notes.push(r.opening ? `This is a known opening: ${r.opening}.` : 'A well-known opening move.');
  else if (r.cls === 'brilliant') notes.push('It gives up material, but the engine agrees it works.');
  else if (r.cls === 'great') notes.push('Every other move was clearly worse here.');
  if (move.captured && prev?.captured && prev.to === move.to) notes.push(`It takes back on ${move.to}.`);
  else if (gain >= VALUE[move.captured]) notes.push(`It wins the ${NAME[move.captured]} on ${move.to}.`);
  else if (fork.length) notes.push(`It attacks the ${fork.map(p => NAME[p.type]).join(' and the ')} at the same time.`);
  if (mateFor(next.score, move.color)) notes.push(`${me} can now force checkmate in ${Math.abs(next.score.mate)}.`);
  if (!r.isBest && !['book', 'forced', 'brilliant'].includes(r.cls)) notes.push(`The engine slightly prefers ${playUci(move.before, r.bestUci).san}.`);
  if (!notes.length && r.cls !== 'forced') notes.push('Stockfish would play this too.');
  return { notes, tags };
}

const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Lichess's published accuracy formulas. */
export function moveAccuracy(loss) {
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-4.354 * loss) - 3.1669 + 1));
}

function gameAccuracy(moves, evals) {
  const wins = evals.map(e => winChance(e.lines[0].score) * 100);
  const size = Math.max(2, Math.min(8, Math.floor(moves.length / 10)));
  const out = { w: null, b: null };
  const weights = moves.map((_, i) => {
    const start = Math.max(0, i + 2 - size);
    const win = wins.slice(start, start + size);
    const avg = mean(win);
    return Math.max(0.5, Math.min(12, Math.sqrt(mean(win.map(x => (x - avg) ** 2)))));
  });
  for (const c of ['w', 'b']) {
    const idx = moves.map((m, i) => i).filter(i => moves[i].color === c);
    if (!idx.length) continue;
    const total = idx.reduce((s, i) => s + weights[i], 0);
    const weighted = idx.reduce((s, i) => s + moves[i].accuracy * weights[i], 0) / total;
    const harmonic = idx.length / idx.reduce((s, i) => s + 1 / Math.max(1, moves[i].accuracy), 0);
    out[c] = (weighted + harmonic) / 2;
  }
  return out;
}

/** Combine parsed moves with one engine evaluation per position (moves.length + 1 of them). */
export function reviewGame(game, evals, book) {
  let stillBook = true, opening = '';
  const moves = [];
  game.moves.forEach((move, i) => {
    const r = classify(move, i, { evals, book, stillBook, prev: moves[i - 1] });
    const key = bookKey(move.after);
    stillBook = stillBook && key in book;
    if (stillBook && book[key]) opening = book[key];
    r.opening = opening.replace(/^\S+ /, '');
    moves.push({ ...move, ...r, ...explain(move, r, evals, i, moves[i - 1]), accuracy: moveAccuracy(r.loss), score: evals[i + 1].lines[0].score });
  });
  const counts = { w: {}, b: {} };
  const tags = { w: {}, b: {} };
  for (const m of moves) {
    counts[m.color][m.cls] = (counts[m.color][m.cls] ?? 0) + 1;
    for (const t of m.tags) tags[m.color][t] = (tags[m.color][t] ?? 0) + 1;
  }
  return { moves, counts, tags, opening, accuracy: gameAccuracy(moves, evals) };
}
