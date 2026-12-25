// Game parsing, move labels and accuracy. No DOM and no engine, so it also runs in Node.
// Engine scores are stored from White's point of view: {cp: 35}, {mate: 3}, {mate: -2}.
// A position that is already checkmate is {mate: 0, winner: 'w' | 'b'}.
import { Chess } from '../vendor/chessjs/chess.js';
import { CONFIG } from './config.js';

export const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
export const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

// glyph is standard chess notation; moves without one are printed plain.
export const CLASSES = {
  brilliant:  { label: 'Brilliant',  glyph: '!!', good: true },
  great:      { label: 'Great',      glyph: '!',  good: true },
  best:       { label: 'Best',       glyph: '',   good: true },
  excellent:  { label: 'Excellent',  glyph: '',   good: true },
  good:       { label: 'Good',       glyph: '',   good: true },
  book:       { label: 'Book',       glyph: '' },
  forced:     { label: 'Forced',     glyph: '' },
  inaccuracy: { label: 'Inaccuracy', glyph: '?!', bad: true },
  mistake:    { label: 'Mistake',    glyph: '?',  bad: true },
  blunder:    { label: 'Blunder',    glyph: '??', bad: true },
};

export const other = c => (c === 'w' ? 'b' : 'w');
export const sideName = c => (c === 'w' ? 'White' : 'Black');
export const bookKey = fen => fen.split(' ').slice(0, 4).join(' ');
export const uciMove = uci => ({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });

/** The score as the given player sees it: {cp}, {mate: n} (n > 0 means they mate), or {mate: 0, won}. */
export function moverScore(score, color) {
  const sign = color === 'w' ? 1 : -1;
  if (score.mate === 0) return { mate: 0, won: score.winner === color };
  if (score.mate !== undefined) return { mate: score.mate * sign };
  return { cp: score.cp * sign || 0 };
}

/** Chance of winning for `color`, 0 to 100. */
export function winPercent(score, color = 'w') {
  const s = moverScore(score, color);
  if (s.mate !== undefined) return (s.mate === 0 ? s.won : s.mate > 0) ? 100 : 0;
  return 50 + 50 * (2 / (1 + Math.exp(-CONFIG.WIN_K * s.cp)) - 1);
}

/** For display, always from White's side: +1.2, −0.4, M3, −M2. */
export function formatScore(score) {
  if (score.mate !== undefined) {
    if (score.mate === 0) return score.winner === 'w' ? '1–0' : '0–1';
    return `${score.mate < 0 ? '−' : ''}M${Math.abs(score.mate)}`;
  }
  const pawns = (Math.abs(score.cp) / 100).toFixed(1);
  if (pawns === '0.0') return '0.0';
  return (score.cp > 0 ? '+' : '−') + pawns;
}

function toMove(m) {
  return {
    san: m.san, uci: m.lan, before: m.before, after: m.after, color: m.color, piece: m.piece,
    captured: m.captured, promotion: m.promotion, from: m.from, to: m.to, flags: m.flags,
  };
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
  const moves = chess.history({ verbose: true }).map(m => ({ ...toMove(m), clock: clocks[m.after] }));
  return { headers, moves, startFen: moves[0]?.before ?? chess.fen() };
}

/** One move played from a position. Throws if it is not legal there. */
export function moveFromFen(fen, uci) {
  return toMove(new Chess(fen).move(uciMove(uci)));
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
  const target = chess.get(square);
  if (!target || target.color === chess.turn()) return 0;
  if (!chess.attackers(square, chess.turn()).length) return 0;
  const captures = chess.moves({ verbose: true }).filter(m => m.to === square && m.captured);
  if (!captures.length) return 0;
  captures.sort((a, b) => VALUE[a.piece] - VALUE[b.piece]);
  const m = captures[0];
  chess.move({ from: m.from, to: m.to, promotion: m.promotion });
  const gain = VALUE[m.captured] - captureGain(chess, square);
  chess.undo();
  return Math.max(0, gain);
}

export const piecesOf = (chess, color) => chess.board().flat().filter(p => p && p.color === color);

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
  return piecesOf(after, move.color).some(p => {
    if (p.type === 'p' || p.type === 'k') return false;
    if (captureGain(after, p.square) - won < 2) return false;
    if (p.square === move.to) return !before || captureGain(before, move.from) < 2;
    return before !== null && captureGain(before, p.square) < 2;
  });
}

/** Engine moves (UCI) as steps the board can show. Stops at the first illegal one. */
export function lineToSan(fen, pv, limit = CONFIG.engine.lineLength) {
  const chess = new Chess(fen);
  const out = [];
  for (const uci of pv.slice(0, limit)) {
    try {
      const m = chess.move(uciMove(uci));
      out.push({ san: m.san, uci: m.lan, fen: m.after, from: m.from, to: m.to });
    } catch { break; }
  }
  return out;
}

/** The same, starting from moves written in SAN. */
export function sanLineSteps(fen, sans) {
  const chess = new Chess(fen);
  const out = [];
  for (const san of sans) {
    try {
      const m = chess.move(san);
      out.push({ san: m.san, uci: m.lan, fen: m.after, from: m.from, to: m.to });
    } catch { break; }
  }
  return out;
}

/**
 * Label one move. `before` and `after` are the engine's evaluations of the positions
 * either side of it; `prev` is the move played just before, if any.
 */
export function classifyMove({ move, before, after, inBook = false, prev = null }) {
  const [top, second] = before.lines;
  const bestUci = top.pv[0];
  const delivered = after.lines[0].score.mate === 0; // the move itself is checkmate
  const isBest = move.uci === bestUci || delivered;
  const sBefore = moverScore(top.score, move.color);
  const sAfter = moverScore(after.lines[0].score, move.color);
  const winBefore = winPercent(top.score, move.color);
  const winAfter = isBest ? winBefore : winPercent(after.lines[0].score, move.color);
  const loss = Math.max(0, winBefore - winAfter);
  const done = (cls, mateEvent = null) => ({ cls, loss, isBest, bestUci, winBefore, winAfter, mateEvent });
  const { lossThresholds: t, mate, great, brilliant } = CONFIG;

  if (inBook && loss < CONFIG.bookMaxLoss) return done('book');
  if (new Chess(move.before).moves().length === 1) return done('forced');

  if (!isBest) {
    const hadMate = sBefore.mate > 0, getsMated = sAfter.mate < 0, wasGettingMated = sBefore.mate < 0;
    if (getsMated && !wasGettingMated) {
      const cp = hadMate ? Infinity : sBefore.cp;
      const cls = cp < mate.allowedMate.inaccuracyBelow ? 'inaccuracy' : cp < mate.allowedMate.mistakeBelow ? 'mistake' : 'blunder';
      return done(cls, 'allowed');
    }
    if (hadMate && !(sAfter.mate > 0)) {
      const cp = sAfter.cp;
      const cls = cp > mate.lostMate.inaccuracyAbove ? 'inaccuracy' : cp > mate.lostMate.mistakeAbove ? 'mistake' : 'blunder';
      return done(cls, 'lost');
    }
    if (hadMate) return done('excellent');        // still mating, perhaps a move slower
    if (wasGettingMated) return done('good');     // lost either way
  }

  if (isBest || loss < CONFIG.excellentBelow) {
    const winSecond = second ? winPercent(second.score, move.color) : winBefore;
    if (winAfter >= brilliant.minWinAfter && winSecond < brilliant.secondChoiceBelow && !delivered && isSacrifice(move)) return done('brilliant');
    if (isBest) {
      const start = new Chess(move.before);
      const obvious = (move.captured && (captureGain(start, move.to) > 0 || prev?.to === move.to)) || start.inCheck() || delivered;
      if (second && winBefore - winSecond >= great.secondChoiceWorseBy && winBefore >= great.minWinAfter && !obvious) return done('great');
      return done('best');
    }
    return done('excellent');
  }
  if (loss < t.inaccuracy) return done('good');
  if (loss < t.mistake) return done('inaccuracy');
  return done(loss < t.blunder ? 'mistake' : 'blunder');
}

/** Which moves are still known opening theory, and the opening's name so far. */
export function bookInfo(game, book) {
  let inBook = true, opening = '';
  return game.moves.map(move => {
    const key = bookKey(move.after);
    inBook = inBook && key in book;
    if (inBook && book[key]) opening = book[key].replace(/^\S+ /, '');
    return { inBook, opening };
  });
}

const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Lichess's published accuracy formula. `loss` is in win% points. */
export function moveAccuracy(loss) {
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669 + 1));
}

export function gameAccuracy(moves, evals) {
  const wins = evals.map(e => winPercent(e.lines[0].score));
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
    const weighted = idx.reduce((s, i) => s + moveAccuracy(moves[i].loss) * weights[i], 0) / total;
    const harmonic = idx.length / idx.reduce((s, i) => s + 1 / Math.max(1, moveAccuracy(moves[i].loss)), 0);
    out[c] = (weighted + harmonic) / 2;
  }
  return out;
}
