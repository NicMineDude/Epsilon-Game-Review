// Builds an explanation from the fact sheet alone. Used when no written explanation is
// available: no API key, the model failed, or its answer did not pass validation.
import { CLASSES } from './review.js';

const HABITS = {
  hung: 'Before you let go of a piece, look at every capture your opponent will have.',
  allowedMate: 'Before each move, look at the checks your opponent will have next.',
  missedMate: 'When your pieces are close to the enemy king, look at every check first.',
  missedCapture: 'Look at every capture you have before settling on a quieter move.',
  allowedFork: 'Watch for a single enemy piece that can attack two of yours at once.',
  missedFork: 'Look for moves that attack two things at once before choosing.',
  default: "Before committing, ask what your opponent's best reply would be.",
};

const list = xs => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** What a move achieves, as verb phrases: ["wins the rook on e1", "gives check"]. */
function effects(d) {
  const out = [];
  if (d.mate) return ['is checkmate'];
  if (d.captures) {
    out.push(d.recapture && d.captureNet >= 0 ? `takes back on ${d.to}`
      : d.captureNet > 0 ? `wins ${d.captureNet >= 3 || d.captures === 'pawn' ? `the ${d.captures}` : 'material'} on ${d.to}`
        : d.captureNet === 0 ? `trades on ${d.to}` : `takes the ${d.captures} on ${d.to}`);
  }
  if (d.promotes) out.push(`promotes to a ${d.promotes}`);
  if (d.forks.length) out.push(`attacks ${list(d.forks.map(t => `the ${t.piece} on ${t.square}`))} at once`);
  for (const p of d.pins) out.push(`pins the ${p.piece} on ${p.square}`);
  if (d.check) out.push('gives check');
  if (d.threatensMate) out.push(`threatens ${d.threatensMate}`);
  return out;
}

const pawns = n => `${Math.abs(n)} point${Math.abs(n) === 1 ? '' : 's'} of material`;

function badMove(f) {
  const { played: p, reply: r, best: b, side, opponent } = f;
  const hang = r && p.hangs.find(h => h.square === r.to && r.captures);
  let headline, consequence;

  if (f.mate.allowed) {
    headline = `${p.san} allows checkmate in ${f.mate.allowed}`;
    consequence = `After ${p.san}, ${opponent} can force checkmate in ${f.mate.allowed}${r ? `, starting with ${r.san}` : ''}.`;
  } else if (r?.captures && r.captureNet >= 1) {
    headline = hang?.moved ? `${p.san} puts the ${p.piece} where it can be taken`
      : hang ? `${p.san} leaves the ${r.captures} on ${r.to} unprotected`
        : `${p.san} lets ${opponent} win the ${r.captures} on ${r.to}`;
    consequence = `${opponent} can reply ${r.san}, which ${list(effects(r))}.`;
  } else if (r && effects(r).length) {
    headline = r.forks.length ? `${p.san} walks into a fork` : r.pins.length ? `${p.san} allows a pin` : `${p.san} gives ${opponent} a strong reply`;
    consequence = `${opponent} can reply ${r.san}, which ${list(effects(r))}.`;
  } else if (f.mate.missed) {
    headline = `${p.san} misses checkmate in ${f.mate.missed}`;
    consequence = `${side} had a forced checkmate in ${f.mate.missed} and ${p.san} lets it go.`;
  } else {
    headline = !f.isBest && b.captures && b.captureNet >= 1 ? `${p.san} misses a chance to win the ${b.captures} on ${b.to}`
      : !f.isBest && b.forks.length ? `${p.san} misses a fork` : `${p.san} hands ${opponent} the easier game`;
    consequence = r ? `${opponent}'s strongest reply is ${r.san}, and ${side}'s winning chances drop from ${Math.round(f.winBefore)}% to ${Math.round(f.winAfter)}%.` : '';
  }
  if (r && r.swing <= -1 && !f.mate.allowed) consequence += ` After ${r.line.slice(0, 3).join(' ')}, ${side} is ${pawns(r.swing)} down.`;

  let better = '';
  if (!f.isBest) {
    const does = effects(b);
    better = f.mate.missed ? `${b.san} forces checkmate in ${f.mate.missed}.`
      : does.length ? `${b.san} was the move: it ${list(does)}.`
        : b.win < 10 ? `${b.san} would have held out longer.`
          : `${b.san} was the move, keeping ${side}'s chances at ${Math.round(b.win)}%.`;
  }
  const habit = HABITS[f.tags[0]] ?? HABITS.default;
  return {
    headline, why: [consequence, better].filter(Boolean).join(' '),
    better_move: f.isBest ? null : b.san, how_to_improve: habit,
    line: f.isBest ? null : { from: 'before', moves: b.line },
  };
}

function goodMove(f) {
  const { played: p, side } = f;
  const does = effects(p);
  const second = f.top.find(l => l.uci !== p.uci);
  const standing = f.winAfter >= 60 ? `keeps ${side} on top` : f.winAfter >= 40 ? 'keeps the game level' : `is ${side}'s most stubborn defence`;
  let headline = does.length ? `${p.san} ${does[0]}` : `${p.san} ${standing}`;
  const why = [];
  if (f.cls === 'brilliant') {
    headline = `${p.san} gives up material and it works`;
    why.push(`The sacrifice is sound: ${side}'s winning chances stay at ${Math.round(f.winAfter)}%.`);
  }
  if (does.length > 1 || (does.length && f.cls === 'brilliant')) why.push(`${p.san} ${list(does)}.`);
  if (f.mate.keeps) why.push(`${side} now has a forced checkmate in ${f.mate.keeps}.`);
  if (f.cls === 'great' && second) why.push(`It is the only move that holds: after ${second.san} instead, ${side}'s winning chances fall from ${Math.round(f.winBefore)}% to ${Math.round(second.win)}%.`);
  else if (!f.isBest) why.push(`${f.best.san} is marginally stronger, but the difference is small.`);
  if (!why.length) why.push(does.length ? `Nothing else in the position does as much for ${side}.` : `${p.san} ${standing}; nothing in the position offers ${side} more.`);
  const line = f.reply ? { from: 'before', moves: [p.san, ...f.reply.line.slice(0, 5)] } : null;
  return { headline, why: why.join(' '), better_move: null, how_to_improve: null, line };
}

export function templateExplanation(f) {
  if (f.played.mate) return { headline: `${f.played.san} is checkmate`, why: 'The king is in check and has no escape. The game is over.', better_move: null, how_to_improve: null, line: null };
  if (f.cls === 'book') return { headline: `${f.played.san} is a book move`, why: f.opening ? `This position belongs to the ${f.opening}.` : 'This is established opening theory.', better_move: null, how_to_improve: null, line: null };
  if (f.cls === 'forced') return { headline: `${f.played.san} was the only legal move`, why: `${f.side} had no other move in this position.`, better_move: null, how_to_improve: null, line: null };
  return CLASSES[f.cls].bad ? badMove(f) : goodMove(f);
}

// ---------------------------------------------------------------- lessons

const LESSONS = {
  hung: 'You left pieces where they could be taken. Before each move, look at every capture your opponent will have.',
  missedCapture: 'You passed up material that was there for the taking. Look at every capture you have before choosing a move.',
  allowedMate: "You walked into forced checkmates. Before each move, look at your opponent's checks.",
  missedMate: 'You had forced checkmates and missed them. Near the enemy king, look at every check first.',
  allowedFork: 'You allowed double attacks. Watch for one enemy piece that can hit two of yours.',
  missedFork: 'You missed double attacks of your own. Look for moves that attack two things at once.',
};

/** Recurring patterns for one player: only tags seen often enough, each with the moves that show it. */
export function lessonsFor(moves, color, { minCount, max }) {
  const byTag = {};
  moves.forEach((m, i) => {
    if (m.color !== color || !m.facts) return;
    for (const t of m.facts.tags) (byTag[t] ??= []).push(i + 1);
  });
  return Object.entries(byTag).filter(([, plies]) => plies.length >= minCount)
    .sort((a, b) => b[1].length - a[1].length).slice(0, max)
    .map(([tag, plies]) => ({ tag, text: LESSONS[tag], plies }));
}
