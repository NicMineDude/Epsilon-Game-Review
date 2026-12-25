import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../public/vendor/chessjs/chess.js';
import { captureGain, isSacrifice, moveAccuracy, parseGame, reviewGame, terminalScore, winChance, formatScore } from '../public/js/review.js';
import { splitPgn } from '../public/js/chesscom.js';

const ev = (cp, best, secondCp = cp) => ({ lines: [{ score: { cp }, pv: [best] }, { score: { cp: secondCp }, pv: ['a2a3'] }] });

test('win chance is symmetric and handles mates', () => {
  assert.equal(winChance({ cp: 0 }), 0.5);
  assert.ok(Math.abs(winChance({ cp: 200 }, 'w') + winChance({ cp: 200 }, 'b') - 1) < 1e-9);
  assert.equal(winChance({ mate: -2 }, 'b'), 1);
  assert.equal(winChance({ mate: 0, winner: 'b' }, 'w'), 0);
  assert.equal(formatScore({ mate: -2 }), '-M2');
});

test('accuracy goes from 100 down to 0', () => {
  assert.equal(moveAccuracy(0), 100);
  assert.equal(moveAccuracy(1), 0);
});

test('captureGain sees free, defended and pinned pieces', () => {
  assert.equal(captureGain(new Chess('4k3/8/8/3n4/8/8/8/3RK3 w - - 0 1'), 'd5'), 3);
  assert.equal(captureGain(new Chess('4k3/8/4p3/3n4/8/8/8/3RK3 w - - 0 1'), 'd5'), 0);
  // the e6 pawn "defends" d5 but is pinned to its king by the e-file rook
  assert.equal(captureGain(new Chess('4k3/8/4p3/3n4/8/8/4R3/3RK3 w - - 0 1'), 'd5'), 3);
});

test('an equal trade is not a sacrifice, a piece given away is', () => {
  const move = (fen, m) => new Chess(fen).move(m);
  assert.equal(isSacrifice(move('4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 1', 'Nxd5')), false);
  assert.equal(isSacrifice(move('4k3/5p2/8/8/2B5/8/8/4K3 w - - 0 1', 'Bxf7+')), true);
});

test("fool's mate: blunder, reason and checkmate are recognised", () => {
  const game = parseGame('1. f3 e5 2. g4 Qh4#');
  const evals = [ev(30, 'e2e4'), ev(-60, 'e7e5'), ev(-70, 'e2e4'),
    { lines: [{ score: { mate: -1 }, pv: ['d8h4'] }, { score: { cp: 0 }, pv: ['a7a6'] }] },
    { lines: [{ score: terminalScore(game.moves[3].after), pv: [] }] }];
  const r = reviewGame(game, evals, {});
  assert.equal(r.moves[2].cls, 'blunder');
  assert.match(r.moves[2].notes[0], /Black force checkmate in 1, starting with Qh4#/);
  assert.equal(r.moves[3].isBest, true);
  assert.ok(r.accuracy.b > r.accuracy.w);
});

test('letting the opponent off is a miss, and the free piece is named', () => {
  // Black hangs the knight on d5; White ignores it.
  const game = parseGame('[SetUp "1"]\n[FEN "4k3/pp3ppp/5n2/8/8/8/PP3PPP/3RK3 b - - 0 1"]\n\n1... Nd5 2. a3 a6');
  const evals = [ev(200, 'e8e7'), ev(800, 'd1d5', 200), ev(200, 'd5f6'), ev(200, 'a3a4')];
  const r = reviewGame(game, evals, {});
  assert.equal(r.moves[0].cls, 'blunder');
  assert.match(r.moves[0].notes[0], /win the knight on d5 with Rxd5/);
  assert.equal(r.moves[1].cls, 'miss');
  assert.deepEqual(r.tags.w, { missedWin: 1 });
});

test('clocks are read and multi-game files are split', () => {
  const a = '[Event "A"]\n[White "x"]\n[Result "1/2-1/2"]\n\n1. e4 {[%clk 0:09:58.1]} 1... e5 {[%clk 0:09:50]} 1/2-1/2';
  assert.equal(parseGame(a).moves[0].clock, '09:58');
  const games = splitPgn(`${a}\r\n\r\n${a}\n`);
  assert.equal(games.length, 2);
  assert.equal(games[1].result, '½-½');
});
