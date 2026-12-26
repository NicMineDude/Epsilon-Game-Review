// Builds the games the comparison positions come from: two well-known short games, plus
// club-style games played by a simple move chooser that grabs material and often overlooks replies.
import { writeFileSync } from 'node:fs';
import { Chess } from '../public/vendor/chessjs/chess.js';

let seed = 20261225;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

function choose(chess, care) {
  const moves = chess.moves({ verbose: true });
  let best = null, bestScore = -Infinity;
  for (const m of moves) {
    let score = rnd() * 1.5;
    if (m.captured) score += VALUE[m.captured] * 2;
    if (m.san.includes('#')) score += 100;
    if (m.san.includes('+')) score += 0.6;
    if (m.san.startsWith('O-O')) score += 1.5;
    if (m.promotion === 'q') score += 8;
    if ('nb'.includes(m.piece) && '18'.includes(m.from[1])) score += 0.8;      // develop
    if (m.piece === 'p' && 'de'.includes(m.from[0]) && '27'.includes(m.from[1])) score += 0.9;
    if (m.piece === 'k' && !m.san.startsWith('O-O') && chess.moveNumber() < 20) score -= 1.5;
    // A careful player sees when the moved piece can simply be taken.
    if (rnd() < care) {
      chess.move(m);
      const hit = chess.moves({ verbose: true }).filter(r => r.to === m.to);
      chess.undo();
      if (hit.length && !chess.isAttacked(m.to, chess.turn())) score -= VALUE[m.piece] * 2;
    }
    if (score > bestScore) { bestScore = score; best = m; }
  }
  return best;
}

function play(startFen, careW, careB, maxPlies) {
  const chess = startFen ? new Chess(startFen) : new Chess();
  while (!chess.isGameOver() && chess.history().length < maxPlies) chess.move(choose(chess, chess.turn() === 'w' ? careW : careB));
  const result = chess.isCheckmate() ? (chess.turn() === 'w' ? '0-1' : '1-0') : chess.isGameOver() ? '1/2-1/2' : '*';
  return { moves: chess.history(), result, startFen };
}

function pgn({ moves, result, startFen }, n, white, black) {
  const first = startFen ? new Chess(startFen) : new Chess();
  let text = '', num = first.moveNumber(), turn = first.turn();
  moves.forEach((san, i) => {
    if (turn === 'w') text += `${num}. ${san} `; else { text += i === 0 ? `${num}... ${san} ` : `${san} `; num++; }
    turn = turn === 'w' ? 'b' : 'w';
  });
  const tags = [['Event', `Comparison game ${n}`], ['White', white], ['Black', black], ['Result', result], ...(startFen ? [['SetUp', '1'], ['FEN', startFen]] : [])];
  return `${tags.map(([k, v]) => `[${k} "${v}"]`).join('\n')}\n\n${text}${result}\n`;
}

const fixed = [
  `[Event "Opera game"]\n[White "Anna"]\n[Black "Boris"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0\n`,
  `[Event "Shilling trap"]\n[White "Anna"]\n[Black "Boris"]\n[Result "0-1"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Nd4 4. Nxe5 Qg5 5. Nxf7 Qxg2 6. Rf1 Qxe4+ 7. Be2 Nf3# 0-1\n`,
];
const endgames = [
  '8/5pk1/6p1/8/3R4/6P1/5PK1/2r5 w - - 0 40',          // rook ending, equal pawns
  '8/8/4k3/8/3PK3/8/8/8 w - - 0 50',                     // king and pawn
  '6k1/5ppp/8/8/8/2B5/5PPP/6K1 w - - 0 35',              // extra bishop
  '8/pp3k2/2p5/8/8/2P2N2/PP3K2/8 b - - 0 38',            // knight up
  '4k3/R7/8/8/8/8/5r2/4K3 w - - 0 45',                   // rook v rook
];
const games = [...fixed];
for (let i = 0; i < 4; i++) games.push(pgn(play(null, 0.55 + 0.1 * i, 0.45 + 0.1 * i, 70), games.length + 1, 'Anna', 'Boris'));
for (const fen of endgames) games.push(pgn(play(fen, 0.8, 0.7, 40), games.length + 1, 'Anna', 'Boris'));
writeFileSync(new URL('./games.pgn', import.meta.url), games.join('\n'));
console.log(games.length, 'games,', games.map(g => g.split('\n\n')[1].split(' ').length).join('/'), 'tokens each');
