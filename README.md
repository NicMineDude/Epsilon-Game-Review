# Epsilon Game Review

Review your chess.com games on your own computer. Stockfish runs in your browser and labels every move;
each key move gets a short explanation of why it was good or bad and what to do instead.

## Start it

```bash
npm install
npm start
```

Then open http://localhost:8000. Needs Node 20.6 or newer.

## The public site

The site at chess.mlbakery.ca is the `public/` folder served as static files by Cloudflare. It runs no
server code: Stockfish runs in the visitor's browser and explanations use the built-in wording.
Security headers are in [public/_headers](public/_headers) and the Cloudflare settings in
[wrangler.jsonc](wrangler.jsonc). To publish:

```bash
npx wrangler deploy
```

## Accounts and written explanations on the hosted site

The hosted site has a small API (a Cloudflare Worker in `worker/`) for Google sign-in and for
written explanations. Signed-out visitors and free accounts never reach Claude; they get the
built-in wording. Accounts the owner marks as special get written explanations, within limits.

- `worker/config.mjs` holds every limit: the model, quotas, the monthly budget and rate limits.
- `migrations/` is the D1 schema. `public/_headers` is the security policy for the pages.
- Secrets are Worker secrets (`npx wrangler secret put NAME`); the list is in `wrangler.jsonc`.
  None of them belongs in this repository.

Owner commands (they use your Cloudflare login):

```bash
npm run admin -- grant someone@example.com
```

```bash
npm run admin -- status
```

```bash
npm run admin -- claude off
```

`revoke`, `list` and `claude on` work the same way. Add `--local` to act on the development database.

To run it locally, copy `.dev.vars.example` to `.dev.vars`, then:

```bash
npx wrangler d1 migrations apply epsilon --local
```

```bash
npx wrangler dev --local-upstream localhost:8787 --upstream-protocol http
```

`npm test` runs the unit tests and the Worker's security tests. The Worker tests run the real
bundle in Cloudflare's local runtime with a real D1 database, and stand in for Google,
Turnstile, Anthropic and Mailgun, so they need no accounts and spend nothing.

## Written explanations (local only, optional)

Without any setup, explanations are assembled from the engine's facts by a template. To have Claude write
them instead, give the server credentials and restart it:

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

A key can also go in a `.env` file in this folder (it is git-ignored):

```
ANTHROPIC_API_KEY=...
```

API usage is billed to your Anthropic Console account. Settings, all environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `EXPLAIN_MODEL` | `claude-opus-5-6` | Model that writes explanations. `claude-haiku-5-5` is far cheaper. |
| `EXPLAIN_EFFORT` | `low` | How hard the model thinks (`low` to `max`, or `none` to leave it unset). |
| `EXPLAIN_LLM` | on | Set to `off` to use templates only. |
| `PORT` | `8000` | Port the site is served on. |

The key stays on the server; the browser never sees it. Only chess positions and engine lines are sent to
the model, never names. Each explanation is cached in `.cache/explanations.json` by position and move, so
it is paid for once.

## How a move gets its label

Stockfish scores the position before and after each move. The score becomes a chance of winning:

    win% = 50 + 50 * (2 / (1 + exp(-0.00368208 * centipawns)) - 1)

and the label depends on how many points of that chance the move gave away:

| Label | Win% lost |
| --- | --- |
| Best | none (the engine's first choice) |
| Excellent | under 2 |
| Good | 2 to 5 |
| Inaccuracy ?! | 5 to 10 |
| Mistake ? | 10 to 20 |
| Blunder ?? | 20 or more |

Mate scores are judged separately: letting a forced mate slip, or walking into one, is labelled by how
much was still left or how lost the position already was. **Great !** is a best move where the second
choice is much worse; **Brilliant !!** is a sound piece sacrifice. Book and forced moves are labelled as
such. Every threshold is in [public/js/config.js](public/js/config.js).

chess.com's own formulas are private, so labels and accuracy will be close to theirs, not identical.

## How explanations are kept honest

1. Code collects the facts for a move ([public/js/facts.js](public/js/facts.js)): the engine's top three
   moves and lines, the opponent's best reply, material won or lost, pieces left hanging, checks, forks,
   pins and mate threats.
2. The server sends only those facts to the model and asks for JSON: headline, why, better move, habit, line.
3. The answer is checked ([public/js/validate.js](public/js/validate.js)): every move it names must be in
   the facts, every "piece on square" must occur in the supplied lines, every evaluation, percentage and
   mate count must match, and the line must copy an engine line.
4. If it fails, the model gets one more try with the reasons. If that fails too, the template is shown.

## Code

- `server/index.mjs`, `server/explain.mjs`: the server, the model call, validation, caching
- `public/js/review.js`: parsing, labels, accuracy
- `public/js/facts.js`, `template.js`, `validate.js`: facts, fallback wording, checks
- `public/js/engine.js`: several Stockfish workers at once
- `public/js/app.js`, `public/css/style.css`: the page
- `npm test` runs the unit tests

## Credits

[Stockfish.js](https://github.com/nmrugg/stockfish.js) 19 lite (GPL-3.0),
[chessground](https://github.com/lichess-org/chessground) 9 (GPL-3.0),
[chess.js](https://github.com/jhlywa/chess.js) (BSD-2-Clause),
[chess-openings](https://github.com/lichess-org/chess-openings) (CC0),
[Libre Franklin](https://github.com/impallari/Libre-Franklin) (OFL-1.1).
If you publish this site, the GPL parts mean you must share its source code too.
