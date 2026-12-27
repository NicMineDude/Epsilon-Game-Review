import { Chessground } from '../vendor/chessground/chessground.min.js';
import { Chess } from '../vendor/chessjs/chess.js';
import { CONFIG } from './config.js';
import { EnginePool } from './engine.js';
import { listGames, listMonths, monthFile, splitPgn } from './chesscom.js';
import { CLASSES, bookInfo, classifyMove, formatScore, gameAccuracy, lineToSan, parseGame, sanLineSteps, sideName, terminalScore, winPercent } from './review.js';
import { collectFacts } from './facts.js';
import { lessonsFor, templateExplanation } from './template.js';
import { account, askForWritten, canAskForWritten, initAccount } from './account.js';

const $ = id => document.getElementById(id);
const pool = new EnginePool();
const KEY_MOMENTS = new Set(CONFIG.keyMoments);
// Same values as the CSS variables; needed here for arrows and markers drawn on the board.
const QUALITY = { brilliant: '#26c2a3', great: '#5b93d0', inaccuracy: '#e0a92e', mistake: '#ee8a3a', blunder: '#f4534a', better: '#81b64c' };
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
};

/** Build an element. Text always goes in as text, so names from PGN files can't inject HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return node;
}
// Round badges, as on the board: every label has one.
const BADGE = { brilliant: '!!', great: '!', best: '★', excellent: '✓', good: '✓', book: 'B', forced: '→', inaccuracy: '?!', mistake: '?', blunder: '??' };
const BADGE_COLOR = { brilliant: '#26c2a3', great: '#5b93d0', best: '#81b64c', excellent: '#81b64c', good: '#95b776', book: '#c19a72', forced: '#97a09b', inaccuracy: '#e0a92e', mistake: '#ee8a3a', blunder: '#f4534a' };
const badge = (cls, small) => el('span', { class: `badge b-${cls}${small ? ' small' : ''}`, 'aria-hidden': 'true' }, BADGE[cls]);
const btn = (label, onclick, cls = '') => el('button', { type: 'button', class: cls, onclick }, label);

let bookPromise;
const loadBook = () => (bookPromise ??= fetch('data/openings.json').then(r => {
  if (!r.ok) throw new Error('Could not load the openings list.');
  return r.json();
}).catch(err => { bookPromise = undefined; throw err; }));

// ---------------------------------------------------------------- start page

let months = [];
let me = store.get('username') ?? '';
$('username').value = me;
$('depth').value = store.get('depth') ?? '15';
if (!$('depth').value) $('depth').value = '15';

function message(text, isError = false) {
  $('start-message').textContent = text;
  $('start-message').className = isError ? 'error' : 'muted';
}

function pgnError(text) {
  $('pgn-error').textContent = text;
  $('pgn-error').hidden = !text;
  if (text) $('pgn').setAttribute('aria-invalid', 'true');
  else $('pgn').removeAttribute('aria-invalid');
}

const isMe = name => me !== '' && name.toLowerCase() === me.toLowerCase();
const HOW = { checkmated: 'checkmate', resigned: 'resignation', timeout: 'time', abandoned: 'abandonment', repetition: 'repetition',
  stalemate: 'stalemate', agreed: 'agreement', insufficient: 'too few pieces', '50move': '50-move rule', timevsinsufficient: 'time, too few pieces' };
const playerLabel = p => `${p.name}${p.rating ? ` (${p.rating})` : ''}`;

function gameRow(g) {
  const mine = isMe(g.white.name) ? 'w' : isMe(g.black.name) ? 'b' : null;
  let result = g.result, tone = 'drew';
  if (mine && /^[01]-/.test(g.result)) {
    const won = (g.result === '1-0') === (mine === 'w');
    [result, tone] = won ? ['Won', 'won'] : ['Lost', 'lost'];
  } else if (mine && g.result === '½-½') result = 'Draw';
  const who = mine ? `vs ${playerLabel(mine === 'w' ? g.black : g.white)}` : `${playerLabel(g.white)} vs ${playerLabel(g.black)}`;
  const detail = [mine && `You were ${mine === 'w' ? 'White' : 'Black'}`, g.speed, HOW[g.how] && `by ${HOW[g.how]}`].filter(Boolean).join(', ');
  return el('li', {}, el('button', { class: 'game', type: 'button', onclick: () => openGame(g) },
    el('span', { class: `result ${tone}` }, result),
    el('span', {}, who, el('br'), el('span', { class: 'muted' }, detail)),
    el('span', { class: 'when' }, g.date ? g.date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '')));
}

let lookup = 0;
async function loadMore(id = lookup) {
  $('more').hidden = true;
  message('Loading games…');
  try {
    let added = 0;
    while (months.length && added < 10) {
      const games = await listGames(months[0]);
      if (id !== lookup) return;
      months.shift();
      $('games').append(...games.map(gameRow));
      added += games.length;
    }
    message($('games').children.length ? '' : 'No standard chess games found for this account.');
  } catch (err) {
    if (id !== lookup) return;
    message(err.message, true);
  }
  $('more').hidden = !months.length;
}

$('user-form').addEventListener('submit', async e => {
  e.preventDefault();
  const id = ++lookup;
  me = $('username').value.trim();
  store.set('username', me);
  months = [];
  $('games').replaceChildren();
  $('more').hidden = true;
  message('Looking up your games…');
  try {
    const found = await listMonths(me);
    if (id !== lookup) return;
    months = found;
    await loadMore(id);
  } catch (err) {
    if (id !== lookup) return;
    message(err.message, true);
    if (!/username|slow down/.test(err.message)) {
      const now = new Date();
      const link = (text, date) => el('a', { href: monthFile(me, date), target: '_blank', rel: 'noopener' }, text);
      $('start-message').append(' Download ', link("this month's games", now), ' or ',
        link("last month's", new Date(now.getFullYear(), now.getMonth() - 1, 1)), ' and open the file below.');
    }
  }
});
$('more').addEventListener('click', () => loadMore());

function openPgnText(text) {
  pgnError('');
  if (!text.trim()) return pgnError('Paste a PGN first.');
  const games = splitPgn(text);
  me = $('username').value.trim() || me;
  if (games.length === 1) {
    const problem = openGame(games[0]);
    if (problem) pgnError(problem);
    return;
  }
  lookup++;
  months = [];
  $('more').hidden = true;
  $('games').replaceChildren(...games.map(gameRow));
  message(`${games.length} games in this file.`);
  $('start-message').scrollIntoView({ block: 'nearest' });
}
$('pgn-form').addEventListener('submit', e => { e.preventDefault(); openPgnText($('pgn').value); });
$('pgn').addEventListener('input', () => pgnError(''));
$('pgn-file').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) openPgnText(await file.text());
});
$('depth').addEventListener('change', () => {
  store.set('depth', $('depth').value);
  if (s) openGame(s.entry);
});

// -------------------------------------------------------------- explanations

// One entry per position + move + label, so nothing is asked for twice.
const explanations = new Map();
const queue = [];
let running = 0;
// Three places this page can run: the hosted site (accounts, written explanations for accounts
// that include them), a local `npm start` server (written explanations for whoever runs it), or
// plain static files (built-in wording only).
const localHost = CONFIG.remoteExplanationHosts.includes(location.hostname);
let server = { state: 'static', model: '' };
let mode = 'static';
const serverReady = initAccount().then(async me => {
  if (me) { mode = 'hosted'; return; }
  if (!localHost) return;
  mode = 'local';
  server = await fetch('api/status').then(r => (r.ok ? r.json() : Promise.reject())).catch(() => ({ state: 'offline', model: '' }));
});

const explanationKey = m => `${m.before}|${m.uci}|${m.cls}`;
const localExplanation = (m, reason) => ({ ...templateExplanation(m.facts), source: 'template', reason });

async function fetchExplanation(m, retry) {
  await serverReady;
  const input = { fenBefore: m.before, uci: m.uci, cls: m.cls, inBook: m.facts.inBook, prevCaptureOn: m.prevCaptureOn ?? undefined, before: m.evalBefore, after: m.evalAfter };
  if (mode === 'hosted') {
    if (!canAskForWritten()) return localExplanation(m, 'static');
    try {
      const value = await askForWritten(input);
      if (!value) return localExplanation(m, 'static');
      if (typeof value.headline !== 'string' || typeof value.why !== 'string') throw new Error('unexpected answer');
      // Out of quota, over budget or switched off: stop asking for the rest of this visit.
      if (value.source === 'llm') server.state = 'ok';
      else if (['quota_day', 'quota_month', 'budget', 'off'].includes(value.reason)) {
        server.state = value.reason;
        if (account.me?.explanations) account.me.explanations.enabled = false;
      }
      return value;
    } catch {
      return localExplanation(m, 'llm_error');
    }
  }
  if (mode !== 'local') return localExplanation(m, 'static');
  try {
    const res = await fetch('api/explain', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...input, opening: m.facts.opening, retry }),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const value = await res.json();
    if (typeof value.headline !== 'string' || typeof value.why !== 'string') throw new Error('unexpected answer');
    if (value.source === 'llm') server.state = 'ok';
    else if (value.reason === 'no_credentials' || value.reason === 'off') server.state = value.reason;
    return value;
  } catch {
    if (server.state === 'unknown') server.state = 'offline';
    return localExplanation(m, 'offline');
  }
}

function pump() {
  while (running < 3 && queue.length) {
    const job = queue.shift();
    running++;
    job().finally(() => { running--; pump(); });
  }
}

/** Make sure this move has, or is getting, an explanation. */
function requestExplanation(m, { urgent = false, force = false } = {}) {
  const key = explanationKey(m);
  if (explanations.has(key) && !force) return;
  // Book moves, forced moves and checkmate are stated, not argued: no model needed.
  if (m.cls === 'book' || m.cls === 'forced' || m.facts.played.mate) {
    explanations.set(key, { value: localExplanation(m, 'label') });
    return;
  }
  const entry = { pending: true };
  explanations.set(key, entry);
  const job = async () => {
    entry.value = await fetchExplanation(m, force);
    entry.pending = false;
    if (s && s.moves[s.ply - 1] === m) { renderExplain(); renderBoard(); }
    if (s?.summary) renderSummary();
  };
  if (urgent) queue.unshift(job); else queue.push(job);
  pump();
}

// --------------------------------------------------------------- review page

let s = null;      // state of the open review
let ground = null; // the board

function readableParseError(err) {
  const illegal = /Invalid move in PGN: (\S+)/.exec(err.message);
  if (illegal && /^(?:[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|O-O(?:-O)?)[+#]?$/.test(illegal[1])) return `The move ${illegal[1]} isn't legal where it appears. The PGN may be cut off or edited.`;
  if (err.message === 'no moves') return 'There are no moves in this PGN.';
  return "This can't be read as a PGN. Copy the whole game, from the first [Event …] line to the result.";
}

/** Opens a game. Returns a message if it can't be read, otherwise nothing. */
function openGame(entry) {
  let game;
  try {
    game = parseGame(entry.pgn);
    if (!game.moves.length) throw new Error('no moves');
  } catch (err) {
    return readableParseError(err);
  }
  s?.abort.abort();
  const state = s = {
    entry, game, evals: [], moves: [], book: [], summary: null, ply: 0, retry: null, line: null, error: '', progress: [0, 0],
    flipped: isMe(entry.black.name), mine: isMe(entry.white.name) ? 'w' : isMe(entry.black.name) ? 'b' : null,
    abort: new AbortController(),
  };
  $('start').hidden = true;
  $('review').hidden = false;
  $('flip').hidden = false;
  $('game-title').textContent = `${playerLabel(entry.white)} – ${playerLabel(entry.black)}, ${entry.result.replace('-', '–')}`;
  window.scrollTo(0, 0);
  ground ??= Chessground($('board'), {
    animation: { enabled: !reducedMotion.matches, duration: 120 },
    draggable: { showGhost: false },
    drawable: {
      enabled: true,
      brushes: Object.fromEntries(Object.entries(QUALITY).map(([key, color]) => [key, { key, color, opacity: 0.85, lineWidth: 9 }])),
    },
    movable: { free: false, color: undefined, showDests: true, events: { after: onRetryMove } },
  });
  ground.redrawAll(); // the board may have been hidden, so measure it again
  render();
  run(state);
}

async function run(state) {
  try {
    state.book = bookInfo(state.game, await loadBook());
    await analyse(state);
    if (s !== state) return;
    const { moves } = state;
    const counts = { w: {}, b: {} };
    for (const m of moves) counts[m.color][m.cls] = (counts[m.color][m.cls] ?? 0) + 1;
    const lessons = c => lessonsFor(moves, c, { minCount: CONFIG.lessonMinCount, max: CONFIG.maxLessons });
    state.summary = { accuracy: gameAccuracy(moves, state.evals), counts, lessons: { w: lessons('w'), b: lessons('b') } };
  } catch (err) {
    if (s !== state || state.abort.signal.aborted) return;
    console.error(err);
    state.error = err.message;
  }
  render();
}

/** Label move i as soon as the positions either side of it have been evaluated. */
function reviewMove(state, i) {
  const move = state.game.moves[i];
  if (!move || state.moves[i] || !state.evals[i] || !state.evals[i + 1]) return;
  const before = state.evals[i], after = state.evals[i + 1];
  const { inBook, opening } = state.book[i];
  const result = classifyMove({ move, before, after, inBook, prev: state.game.moves[i - 1] });
  const prev = state.game.moves[i - 1];
  const prevCaptureOn = prev?.captured ? prev.to : null;
  const facts = collectFacts({ move, result, before, after, inBook, opening, prevCaptureOn });
  const reviewed = state.moves[i] = { ...move, ...result, facts, prevCaptureOn, evalBefore: before, evalAfter: after, score: after.lines[0].score };
  if (KEY_MOMENTS.has(reviewed.cls)) requestExplanation(reviewed);
}

let renderQueued = false;
function renderSoon() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

async function analyse(state) {
  const { game, evals, abort } = state;
  const depth = +$('depth').value;
  const uci = game.moves.map(m => m.uci);
  const cacheKey = `eval3:${depth}:${game.startFen}:${uci.join('')}`;
  const cached = store.get(cacheKey);
  if (cached) {
    state.evals = JSON.parse(cached);
    game.moves.forEach((_, i) => reviewMove(state, i));
    return;
  }

  const fens = [game.startFen, ...game.moves.map(m => m.after)];
  const jobs = [], where = [];
  fens.forEach((fen, i) => {
    const score = terminalScore(fen);
    if (score) evals[i] = { lines: [{ score, pv: [] }] };
    else { jobs.push({ startFen: game.startFen, uciMoves: uci.slice(0, i), turn: fen.split(' ')[1] }); where.push(i); }
  });
  state.progress = [0, jobs.length];
  renderSoon();
  await pool.run(jobs, { depth }, (j, result) => {
    const i = where[j];
    evals[i] = result;
    state.progress[0]++;
    reviewMove(state, i - 1);
    reviewMove(state, i);
    renderSoon();
  }, abort.signal);

  const text = JSON.stringify(evals);
  if (!store.set(cacheKey, text)) {
    // Storage is full: drop old analyses and try once more.
    try { Object.keys(localStorage).filter(k => k.startsWith('eval')).forEach(k => localStorage.removeItem(k)); } catch { /* storage unavailable */ }
    store.set(cacheKey, text);
  }
}

function showStart() {
  s?.abort.abort();
  s = null;
  ground?.setAutoShapes([]); // nothing to draw on a hidden board
  $('review').hidden = true;
  $('flip').hidden = true;
  $('game-title').textContent = '';
  $('start').hidden = false;
}
$('home').addEventListener('click', showStart);

// The board on the start page: Morphy's queen sacrifice from the Opera Game, 1858. Decoration only.
const heroGround = Chessground($('hero-board'), {
  fen: '4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16', viewOnly: true, coordinates: false,
  drawable: { enabled: false, brushes: { brilliant: { key: 'brilliant', color: QUALITY.brilliant, opacity: 0.85, lineWidth: 9 } } },
});
heroGround.setAutoShapes([{ orig: 'b3', dest: 'b8', brush: 'brilliant' }, marker('b8', 'brilliant')]);
new ResizeObserver(() => heroGround.redrawAll()).observe($('hero-board'));
$('flip').addEventListener('click', () => { if (s) { s.flipped = !s.flipped; render(); } });

const fenAt = ply => (ply === 0 ? s.game.startFen : s.game.moves[ply - 1].after);
const moveNo = (m, i) => `${+s.game.startFen.split(' ')[5] + Math.floor((i + (s.game.moves[0].color === 'b' ? 1 : 0)) / 2)}${m.color === 'w' ? '.' : '…'}`;
const withGlyph = m => m.san + (m.cls ? CLASSES[m.cls].glyph : '');
const tone = m => (m.cls && CLASSES[m.cls].glyph ? `q-${m.cls}` : '');

function marker(square, cls) {
  const glyph = BADGE[cls];
  // Only fixed colours and fixed glyphs go into this markup.
  return { orig: square, customSvg: { center: 'orig', html:
    `<g transform="translate(83 17)"><circle r="16" fill="${BADGE_COLOR[cls]}" stroke="#fff" stroke-width="2.5"/><text y="6.5" text-anchor="middle" font-family="Libre Franklin,Arial,sans-serif" font-weight="700" font-size="${glyph.length > 1 ? 17 : 20}" fill="#fff" stroke="#000" stroke-opacity=".4" stroke-width="2" paint-order="stroke">${glyph}</text></g>` } };
}

function render() {
  if (!s) return;
  renderStatus();
  renderBoard();
  renderEval();
  renderPlayers();
  renderExplain();
  renderGraph();
  renderMoves();
  renderSummary();
}

function renderStatus() {
  const [done, total] = s.progress;
  const analysing = !s.summary && !s.error;
  $('progress').hidden = !analysing;
  $('progress-bar').style.width = `${total ? (done / total) * 100 : 0}%`;
  $('status-text').textContent = analysing ? (total ? `Analysing: ${done} of ${total} positions` : 'Starting the engine…')
    : s.ply ? `Move ${Math.ceil(s.ply / 2)} of ${Math.ceil(s.game.moves.length / 2)}` : 'Start position';
}

function renderBoard() {
  const move = s.moves[s.ply - 1] ?? s.game.moves[s.ply - 1];
  let fen = fenAt(s.ply), last = move && [move.from, move.to], shapes = [], movable = { color: undefined, dests: new Map() };
  if (s.line) {
    const step = s.line.steps[s.line.at];
    fen = step ? step.fen : s.line.fen;
    last = step && [step.from, step.to];
  } else if (s.retry) {
    fen = s.retry.tried?.after ?? move.before;
    last = s.retry.tried && [s.retry.tried.from, s.retry.tried.to];
    if (s.retry.status === 'ask') {
      const dests = new Map();
      for (const m of new Chess(fen).moves({ verbose: true })) dests.set(m.from, [...(dests.get(m.from) ?? []), m.to]);
      movable = { color: move.color === 'w' ? 'white' : 'black', dests };
      if (s.retry.hint) shapes.push({ orig: move.bestUci.slice(0, 2), brush: 'better' });
    }
  } else if (move?.cls) {
    if (CLASSES[move.cls].bad && !move.isBest) {
      shapes.push({ orig: move.from, dest: move.to, brush: move.cls });
      shapes.push({ orig: move.bestUci.slice(0, 2), dest: move.bestUci.slice(2, 4), brush: 'better' });
    }
    shapes.push(marker(move.to, move.cls));
  }
  const chess = new Chess(fen);
  ground.set({
    fen, lastMove: last || undefined, orientation: s.flipped ? 'black' : 'white', turnColor: chess.turn() === 'w' ? 'white' : 'black',
    check: chess.inCheck(), movable, selectable: { enabled: s.retry?.status === 'ask' },
  });
  ground.setAutoShapes(shapes);
}

function renderEval() {
  const known = s.evals[s.ply];
  const score = known?.lines[0].score ?? { cp: 0 };
  const white = winPercent(score);
  $('eval-white').style.height = `${Math.max(2, Math.min(98, white))}%`;
  $('eval-bar').classList.toggle('flipped', s.flipped);
  $('eval-bar').setAttribute('aria-label', known ? `Evaluation ${formatScore(score)}, from White's side` : 'Evaluation not ready');
  const text = $('eval-text');
  text.textContent = known ? formatScore(score).replace(/^[+−-](?!M)/, '').replace(/^[−-]M/, 'M') : '';
  text.classList.toggle('at-bottom', (white >= 50) !== s.flipped);
  text.classList.toggle('on-light', white >= 50);
}

function renderPlayers() {
  const strip = (node, c) => {
    const p = c === 'w' ? s.entry.white : s.entry.black;
    const clock = s.game.moves.slice(0, s.ply).findLast(m => m.color === c)?.clock;
    node.dataset.side = c; // the stylesheet gives each side its own chip and clock face
    node.replaceChildren(
      el('span', {}, p.name, p.rating ? el('span', { class: 'rating' }, ` ${p.rating}`) : null),
      clock ? el('span', { class: 'clock' }, clock) : '');
  };
  strip($('top-player'), s.flipped ? 'w' : 'b');
  strip($('bottom-player'), s.flipped ? 'b' : 'w');
}

const keyPlies = () => s.moves.map((m, i) => (m && KEY_MOMENTS.has(m.cls) ? i + 1 : 0)).filter(Boolean);
const nextKey = () => keyPlies().find(p => p > s.ply) ?? null;

function showLine(title, fen, steps) {
  if (!steps.length) return;
  s.line = { title, fen, steps, at: 0 };
  s.retry = null;
  render();
}

function renderExplain() {
  const box = $('explain');
  const show = (...nodes) => box.replaceChildren(...nodes.flat().filter(Boolean));
  if (s.error) {
    return show(el('h2', {}, 'The analysis stopped'), el('p', {}, `Stockfish reported a problem: ${s.error}`),
      el('div', { class: 'actions' }, btn('Start again', () => openGame(s.entry), 'primary')));
  }
  if (s.line) {
    return show(el('h2', {}, s.line.title),
      el('div', { class: 'line' }, s.line.steps.map((step, i) => el('button', { type: 'button', class: i === s.line.at ? 'on' : '', 'aria-current': i === s.line.at ? 'step' : undefined, onclick: () => { s.line.at = i; render(); } }, step.san))),
      el('p', { class: 'muted' }, 'Step through with the arrow keys.'),
      el('div', { class: 'actions' }, btn('Return to the game', () => { s.line = null; render(); }, 'primary')));
  }
  const i = s.ply - 1, move = s.moves[i], plain = s.game.moves[i];
  if (s.retry) return renderRetry(show, move);

  if (!plain) {
    const keys = keyPlies().length;
    const opening = s.book.findLast(b => b.inBook && b.opening)?.opening;
    return show(el('h2', {}, opening || 'Start position'),
      el('p', {}, s.summary ? (keys ? `${keys} key moment${keys === 1 ? '' : 's'} in this game. Step through with the arrow keys, or go from one key moment to the next.` : 'No key moments: neither side made a serious error. Step through with the arrow keys.')
        : 'The engine is checking each position. Moves are marked as they are checked, and you can step through the game meanwhile.'));
  }
  const label = `${moveNo(plain, i)}${plain.color === 'w' ? ' ' : ''}`;
  if (!move) return show(el('h2', {}, `${label}${plain.san}`), el('p', { class: 'muted' }, 'Not checked yet.'));

  requestExplanation(move, { urgent: true });
  const entry = explanations.get(explanationKey(move));
  const x = entry.value;
  const bad = CLASSES[move.cls].bad, f = move.facts;
  const meta = el('p', { class: 'meta' },
    `${label}${move.san}`, el('b', { class: tone(move) }, CLASSES[move.cls].glyph), ' · ',
    el('b', { class: tone(move) }, CLASSES[move.cls].label), ' · ',
    `${formatScore(move.evalBefore.lines[0].score)} → ${formatScore(move.score)}`);

  const betterSteps = !move.isBest && sanLineSteps(move.before, x?.line?.from === 'before' && x.line.moves[0] !== move.san ? x.line.moves : f.best.line);
  const playedSteps = sanLineSteps(move.before, [move.san, ...(f.reply?.line ?? [])]);
  const shownSteps = x?.line && (x.line.from === 'after' ? sanLineSteps(move.after, x.line.moves) : x.line.moves[0] === move.san ? sanLineSteps(move.before, x.line.moves) : null);
  const actions = el('div', { class: 'actions' },
    bad && !move.isBest && btn('Try again', () => { s.retry = { status: 'ask' }; render(); }, 'primary'),
    betterSteps && move.cls !== 'book' && btn('Better line', () => showLine(`Better: ${f.best.san}`, move.before, betterSteps)),
    bad ? playedSteps.length > 1 && btn('What it allowed', () => showLine(`After ${move.san}`, move.before, playedSteps))
      : (shownSteps?.length > 1 || playedSteps.length > 1) && move.cls !== 'book' && btn('Show line', () => (x?.line?.from === 'after' ? showLine(`After ${move.san}`, move.after, shownSteps) : showLine(`After ${move.san}`, move.before, shownSteps ?? playedSteps))));

  if (!x) {
    // Engine results are known already; the wording is still on its way.
    return show(el('h2', {}, badge(move.cls), `${move.san} ${bad ? `is ${move.cls === 'inaccuracy' ? 'an' : 'a'} ${move.cls}` : `is ${CLASSES[move.cls].label.toLowerCase()}`}`), meta,
      el('p', { class: 'muted' }, bad && !move.isBest ? `The engine's choice was ${f.best.san}. Writing the explanation…` : 'Writing the explanation…'), actions);
  }
  const failed = x.source === 'template' && ['llm_error', 'validation', 'offline'].includes(x.reason) && server.state !== 'offline';
  show(el('h2', {}, badge(move.cls), x.headline), meta, el('p', {}, x.why),
    x.how_to_improve && el('p', { class: 'habit' }, x.how_to_improve), actions,
    failed && el('p', { class: 'note' }, 'A written explanation could not be produced for this move, so this one is assembled from the engine’s facts. ',
      btn('Try once more', () => { requestExplanation(move, { urgent: true, force: true }); renderExplain(); }, 'text-button')));
}

function renderRetry(show, move) {
  const r = s.retry;
  const quit = cls => btn('Return to the game', () => { s.retry = null; render(); }, cls);
  if (r.status === 'ask') {
    return show(el('h2', {}, `Find a better move for ${sideName(move.color)}`),
      el('p', {}, `${move.san} was played here. Make a move on the board.`),
      el('div', { class: 'actions' }, !r.hint && btn('Show which piece', () => { r.hint = true; render(); }), quit()));
  }
  if (r.status === 'checking') return show(el('h2', {}, `Checking ${r.tried.san}…`));
  const again = btn('Try another move', () => { s.retry = { status: 'ask' }; render(); }, 'primary');
  const [title, text] = {
    best: [`${r.tried.san} is the engine's first choice`, 'That is the move.'],
    good: [`${r.tried.san} is good enough`, `It is within a hair of ${move.facts.best.san}, the engine's first choice.`],
    wrong: [`${r.tried.san} is not it`, 'It still gives too much away. Look at checks, captures and threats first.'],
    error: ['That move could not be checked', 'The engine stopped. Try the move again.'],
  }[r.status];
  const solved = r.status === 'best' || r.status === 'good';
  show(el('h2', {}, title), el('p', {}, text), el('div', { class: 'actions' }, !solved && again, quit(solved ? 'primary' : '')));
}

async function onRetryMove(from, to) {
  const state = s, move = s?.moves[s.ply - 1];
  if (!state?.retry || !move) return;
  const pawn = new Chess(move.before).get(from)?.type === 'p' && /[18]$/.test(to);
  const promotion = pawn ? (move.bestUci.startsWith(from + to) && move.bestUci[4]) || 'q' : undefined;
  const m = new Chess(move.before).move({ from, to, promotion });
  const attempt = state.retry = { status: 'checking', tried: { san: m.san, after: m.after, from, to } };
  const finish = status => {
    if (s !== state || state.retry !== attempt) return;
    attempt.status = status;
    render();
  };
  if (m.lan === move.bestUci || m.san.endsWith('#')) return finish('best');
  render();
  let score = terminalScore(m.after);
  try {
    if (!score) {
      const uciMoves = [...state.game.moves.slice(0, state.ply - 1).map(x => x.uci), m.lan];
      await pool.run([{ startFen: state.game.startFen, uciMoves, turn: m.after.split(' ')[1] }],
        { depth: +$('depth').value, multiPv: 1 }, (_, r) => { score = r.lines[0].score; }, state.abort.signal);
    }
    finish(move.winBefore - winPercent(score, move.color) < CONFIG.retryAcceptWithin ? 'good' : 'wrong');
  } catch (err) {
    if (!state.abort.signal.aborted) { console.error(err); finish('error'); }
  }
}

function renderGraph() {
  const box = $('graph');
  const n = s.game.moves.length, H = 72;
  const x = i => (i / n) * 400, y = i => H - (winPercent(s.evals[i].lines[0].score) / 100) * H;
  let known = 0;
  while (known <= n && s.evals[known]) known++;
  const points = Array.from({ length: known }, (_, i) => `${x(i).toFixed(1)},${y(i).toFixed(1)}`).join(' ');
  const dots = s.moves.map((m, i) => (m && KEY_MOMENTS.has(m.cls) && s.evals[i + 1]
    ? `<line x1="${x(i + 1)}" x2="${x(i + 1)}" y1="${y(i + 1)}" y2="${y(i + 1)}" stroke="${QUALITY[m.cls]}" stroke-width="7" stroke-linecap="round" vector-effect="non-scaling-stroke"/>` : '')).join('');
  // Only numbers and fixed colours go into this markup.
  box.innerHTML = `<svg viewBox="0 0 400 ${H}" preserveAspectRatio="none" role="img" aria-label="Evaluation through the game. The light area is White's share; click to jump to a move.">
    <rect width="400" height="${H}" fill="#121110"/>
    ${known ? `<polygon points="0,${H} ${points} ${x(known - 1).toFixed(1)},${H}" fill="#f1eee2"/>` : ''}
    <line x1="0" x2="400" y1="${H / 2}" y2="${H / 2}" stroke="#7d796f" stroke-opacity=".8" vector-effect="non-scaling-stroke"/>
    ${dots}<line x1="${x(s.ply)}" x2="${x(s.ply)}" y1="0" y2="${H}" stroke="#81b64c" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
  box.firstChild.addEventListener('click', e => {
    const r = e.currentTarget.getBoundingClientRect();
    goTo(Math.round(((e.clientX - r.left) / r.width) * n));
  });
}

function renderMoves() {
  const rows = [];
  s.game.moves.forEach((plain, i) => {
    const m = s.moves[i];
    if (plain.color === 'w' || i === 0) rows.push(el('div', { class: 'pair' }, el('span', {}, moveNo(plain, i).replace('…', '.')), plain.color === 'b' ? el('span', {}, '…') : null));
    rows.at(-1).append(el('button', {
      type: 'button', class: `move ${m ? tone(m) : 'pending'}${s.ply === i + 1 ? ' on' : ''}`,
      title: m ? CLASSES[m.cls].label : undefined, 'aria-current': s.ply === i + 1 ? 'true' : undefined, onclick: () => goTo(i + 1),
    }, m ? badge(m.cls, true) : null, plain.san));
  });
  const tab = s.tab ?? (s.summary && s.ply === 0 ? 'summary' : 'moves');
  for (const name of ['summary', 'moves']) {
    $(name).hidden = tab !== name;
    $(`tab-${name}`).setAttribute('aria-selected', String(tab === name));
  }
  const box = $('moves');
  const top = box.parentElement.scrollTop;
  box.replaceChildren(...rows);
  box.parentElement.scrollTop = top;
  const on = box.querySelector('.on');
  if (on) {
    // Scroll only the list, never the whole page.
    const a = on.getBoundingClientRect();
    const frame = box.parentElement, b = frame.getBoundingClientRect();
    if (a.top < b.top || a.bottom > b.bottom) frame.scrollTop += a.top - b.top - b.height / 2;
  }
}

function renderSummary() {
  const box = $('summary');
  if (!s.summary) return box.replaceChildren();
  const { accuracy, counts, lessons } = s.summary;
  const cell = n => el('td', { class: n ? '' : 'zero' }, String(n ?? 0));
  const rows = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'blunder'];
  const table = el('table', {},
    el('thead', {}, el('tr', {}, el('th', {}, ''), el('th', { scope: 'col' }, s.entry.white.name), el('th', {}, ''), el('th', { scope: 'col' }, s.entry.black.name))),
    el('tbody', {},
      el('tr', { class: 'accuracy' }, el('th', { scope: 'row' }, 'Accuracy'), ...['w', 'b'].flatMap((c, i) => [i ? el('td', {}, '') : null, el('td', {}, accuracy[c] === null ? '–' : accuracy[c].toFixed(1))])),
      rows.map(c => el('tr', {}, el('th', { scope: 'row' }, CLASSES[c].label), cell(counts.w[c]), el('td', {}, badge(c, true)), cell(counts.b[c])))));

  const lessonList = c => (lessons[c].length
    ? el('ol', {}, lessons[c].map(l => el('li', {}, l.text, el('br'), l.plies.map(p => {
      const m = s.moves[p - 1];
      return btn(`${moveNo(m, p - 1)}${m.color === 'w' ? ' ' : ''}${withGlyph(m)}`, () => { goTo(p); }, `text-button ${tone(m)}`);
    }))))
    : el('p', { class: 'muted' }, 'No error repeated itself in this game, so there is no pattern to report.'));
  const name = c => (c === 'w' ? s.entry.white.name : s.entry.black.name);
  const lessonNodes = s.mine ? [lessonList(s.mine)] : ['w', 'b'].flatMap(c => [el('h3', {}, name(c)), lessonList(c)]);

  const sources = s.moves.map(m => explanations.get(explanationKey(m))?.value).filter(v => v && v.reason !== 'label');
  const written = sources.some(v => v.source === 'llm');
  const facts = "assembled from the engine's facts";
  const stopped = mode !== 'hosted' ? null : {
    quota_day: `You have used today's written explanations, so the rest are ${facts}.`,
    quota_month: `You have used this month's written explanations, so the rest are ${facts}.`,
    budget: `Written explanations have reached this month's limit for the site, so the rest are ${facts}.`,
    off: `Written explanations are switched off at the moment, so these are ${facts}.`,
  }[server.state];
  const note = stopped ?? (written ? `Explanations are written by ${server.model || 'a language model'} from the engine's verified facts, and checked against them.`
    : server.state === 'offline' ? `Explanations are ${facts}. Start the site with npm start to get written ones.`
      : mode === 'local' && ['no_credentials', 'off'].includes(server.state) ? `Explanations are ${facts}. Written ones need an Anthropic API key; see the README.`
        : `Explanations are ${facts}.`);
  box.replaceChildren(table, el('h3', {}, s.mine ? 'What to work on' : 'Lessons from this game'), ...lessonNodes, note && el('p', { class: 'note' }, note));
}

function goTo(ply) {
  s.ply = Math.max(0, Math.min(s.game.moves.length, ply));
  s.retry = s.line = null;
  s.tab = s.ply > 0 ? 'moves' : null;
  render();
}

function act(what) {
  if (!s) return;
  if (s.line && what !== 'key') {
    const last = s.line.steps.length - 1;
    s.line.at = { first: 0, prev: Math.max(-1, s.line.at - 1), next: Math.min(last, s.line.at + 1), last }[what];
    return render();
  }
  if (what === 'key') {
    const next = nextKey();
    return next ? goTo(next) : undefined;
  }
  goTo({ first: 0, prev: s.ply - 1, next: s.ply + 1, last: s.game.moves.length }[what]);
}
for (const name of ['summary', 'moves']) $(`tab-${name}`).addEventListener('click', () => { if (s) { s.tab = name; renderMoves(); } });
document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => act(b.dataset.go)));
document.addEventListener('keydown', e => {
  if (!s || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  const what = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'first', ArrowDown: 'last', n: 'key' }[e.key];
  if (what) { e.preventDefault(); act(what); }
  else if (e.key === 'f') { s.flipped = !s.flipped; render(); }
});

// For checking the page from a test or the console.
window.epsilon = { state: () => s, explanation: m => explanations.get(explanationKey(m))?.value };
