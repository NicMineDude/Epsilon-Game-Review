// Rebuilds public/data/openings.json from the lichess-org/chess-openings TSV files.
// Usage: node tools/build-openings.mjs <folder containing a.tsv .. e.tsv>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chess } from '../public/vendor/chessjs/chess.js';

const key = fen => fen.split(' ').slice(0, 4).join(' ');
const named = {};
const passing = new Set();
for (const letter of 'abcde') {
  const rows = readFileSync(join(process.argv[2], `${letter}.tsv`), 'utf8').trim().split('\n').slice(1);
  for (const row of rows) {
    const [eco, name, pgn] = row.split('\t');
    const chess = new Chess();
    for (const san of pgn.split(/\s+/).filter(t => !/^\d+\.+$/.test(t))) {
      chess.move(san);
      passing.add(key(chess.fen()));
    }
    named[key(chess.fen())] = `${eco} ${name}`;
  }
}
// Positions passed through on the way to a named opening are still "book", just unnamed.
for (const k of passing) named[k] ??= '';
const out = new URL('../public/data/openings.json', import.meta.url);
writeFileSync(out, JSON.stringify(named));
console.log(`${Object.keys(named).length} book positions`);
