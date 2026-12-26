// The prompt, the answer format and the input checks for written explanations.
// Shared by the local server and the Cloudflare Worker, so it uses nothing from Node.
import { Chess } from '../public/vendor/chessjs/chess.js';
import { CLASSES, classifyMove, moveFromFen } from '../public/js/review.js';
import { collectFacts } from '../public/js/facts.js';

// Part of every cache key: raise it whenever SYSTEM or SCHEMA changes.
export const PROMPT_VERSION = 1;

export const SYSTEM = `You write the move explanations in a chess game review tool. The reader is a club player going through their own game, one move at a time, with the board in front of them.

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

export const SCHEMA = {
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

export class InputError extends Error {}

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const TOP_KEYS = new Set(['fenBefore', 'uci', 'cls', 'inBook', 'opening', 'prevCaptureOn', 'before', 'after', 'retry']);

function cleanEval(e, name, strict) {
  if (!e || typeof e !== 'object' || !Array.isArray(e.lines) || !e.lines.length) throw new InputError(`${name} has no engine lines`);
  if (strict && e.lines.length > 5) throw new InputError(`${name} has too many lines`);
  return {
    lines: e.lines.slice(0, 5).map(l => {
      const s = l?.score ?? {};
      const score = Number.isInteger(s.mate) && Math.abs(s.mate) <= 500 ? (s.mate === 0 ? { mate: 0, winner: s.winner === 'w' ? 'w' : 'b' } : { mate: s.mate })
        : Number.isFinite(s.cp) && Math.abs(s.cp) <= 100000 ? { cp: Math.round(s.cp) } : null;
      if (!score) throw new InputError(`${name} has a line without a score`);
      if (strict && Array.isArray(l.pv) && l.pv.length > 40) throw new InputError(`${name} has a line that is too long`);
      const pv = Array.isArray(l.pv) ? l.pv.slice(0, 12) : [];
      if (!pv.every(m => typeof m === 'string' && UCI.test(m))) throw new InputError(`${name} has a malformed move`);
      return { score, pv };
    }),
  };
}

// Every move of every engine line must be legal when played out from its starting position.
function checkLines(fen, lines, name) {
  for (const { pv } of lines) {
    const chess = new Chess(fen);
    for (const uci of pv) {
      try { chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); } catch { throw new InputError(`${name} has a line that does not fit the position`); }
    }
  }
}

/**
 * Rebuilds the fact sheet from the request, so only text computed here ever reaches the prompt.
 * With strict set (the public Worker), unknown fields, free text and illegal engine lines are refused.
 */
export function factsFromInput(input, { strict = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('request is not an object');
  if (strict) for (const k of Object.keys(input)) if (!TOP_KEYS.has(k) || k === 'opening') throw new InputError('unexpected field');
  const { fenBefore, uci, cls } = input;
  if (typeof fenBefore !== 'string' || fenBefore.length > 100) throw new InputError('fenBefore is missing');
  if (typeof uci !== 'string' || !UCI.test(uci)) throw new InputError('uci is missing');
  if (typeof cls !== 'string' || !Object.hasOwn(CLASSES, cls)) throw new InputError('unknown label');
  let move, canonical;
  try {
    canonical = new Chess(fenBefore).fen();
    move = moveFromFen(fenBefore, uci);
  } catch {
    throw new InputError('that move is not legal in that position');
  }
  // Only the exact text chess.js would write for this position, so nothing can ride along in the FEN.
  if (strict && canonical !== fenBefore) throw new InputError('fenBefore is not in standard form');
  const before = cleanEval(input.before, 'before', strict), after = cleanEval(input.after, 'after', strict);
  try { moveFromFen(fenBefore, before.lines[0].pv[0] ?? ''); } catch { throw new InputError('the engine line does not fit the position'); }
  if (strict) { checkLines(fenBefore, before.lines, 'before'); checkLines(move.after, after.lines, 'after'); }
  if (strict && input.inBook !== undefined && typeof input.inBook !== 'boolean') throw new InputError('inBook must be true or false');
  const inBook = input.inBook === true;
  const opening = !strict && typeof input.opening === 'string' ? input.opening.replace(/[^\p{L}\p{N} :',.\-]/gu, '').slice(0, 80) : '';
  const result = { ...classifyMove({ move, before, after, inBook }), cls };
  if (strict && input.prevCaptureOn != null && !/^[a-h][1-8]$/.test(input.prevCaptureOn)) throw new InputError('prevCaptureOn is not a square');
  const prevCaptureOn = /^[a-h][1-8]$/.test(input.prevCaptureOn) ? input.prevCaptureOn : null;
  return collectFacts({ move, result, before, after, inBook, opening, prevCaptureOn });
}

/** The user message for one move, with the checker's complaints when an answer is being redone. */
export function promptFor(sheet, rejected) {
  let content = `Fact sheet:\n\n${sheet}`;
  if (rejected) content += `\n\nAn earlier answer was rejected by the checker for these reasons:\n${rejected.map(e => `- ${e}`).join('\n')}\nWrite it again so that every move, square and number comes from the fact sheet.`;
  return content;
}
