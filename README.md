# Epsilon Game Review

Free chess.com game reviews on your own computer. Stockfish runs inside your browser, so there is nothing
to install, no account and no fee. Your analysis never leaves your machine; the only outside request is to
chess.com's public API to fetch your games.

## Start it

```bash
python3 -m http.server 8000 --bind 127.0.0.1 --directory public
```

Then open http://localhost:8000. (Opening `index.html` directly won't work; browsers block the engine that way.)

## How moves are judged

Stockfish scores the position before and after each move, and the score becomes a chance of winning.
The move's label depends on how much of that chance it gave away:

| Label | Chance of winning lost |
| --- | --- |
| Best | none (the engine's first choice) |
| Excellent | under 2% |
| Good | 2–5% |
| Inaccuracy | 5–10% |
| Mistake | 10–20% |
| Blunder | 20% or more |

Special labels: **Brilliant** (a sound piece sacrifice), **Great** (the only good move), **Miss** (the opponent
slipped and you let them off), **Book** (known opening), **Forced** (only legal move).

chess.com's exact formulas are private, so labels and accuracy will be close to theirs but not identical.
Accuracy uses Lichess's published formula.

## Code

- `public/js/review.js`: move labels, accuracy and explanations
- `public/js/engine.js`: runs several Stockfish workers at once
- `public/js/chesscom.js`: fetches games, reads PGN files
- `public/js/app.js`: the page itself
- `node --test` runs the tests

## Credits

[Stockfish.js](https://github.com/nmrugg/stockfish.js) 19 lite (GPL-3.0),
[chessground](https://github.com/lichess-org/chessground) 9 (GPL-3.0),
[chess.js](https://github.com/jhlywa/chess.js) (BSD-2-Clause),
[chess-openings](https://github.com/lichess-org/chess-openings) (CC0).
If you publish this site, the GPL parts mean you must share its source code too.
