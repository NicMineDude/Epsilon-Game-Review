import { Chessground } from '../vendor/chessground/chessground.min.js';
import { Chess } from '../vendor/chessjs/chess.js';
import { EnginePool } from './engine.js';
import { listGames, listMonths, monthFile, splitPgn } from './chesscom.js';
import { BAD, CLASSES, formatScore, lineToSan, parseGame, reviewGame, terminalScore, winChance } from './review.js';

const $ = id => document.getElementById(id);
const pool = new EnginePool();
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
};

/** Build an element. Text always goes in as text, so names from PGN files can't inject HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.filter(c => c !== null && c !== undefined && c !== false));
  return node;
}
const badge = (cls, small) => el('span', { class: `badge${small ? ' small' : ''}`, style: `background:${CLASSES[cls].color}`, 'aria-hidden': 'true' }, CLASSES[cls].glyph);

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

const isMe = name => me !== '' && name.toLowerCase() === me.toLowerCase();
const HOW = { checkmated: 'checkmate', resigned: 'resignation', timeout: 'time', abandoned: 'abandonment', repetition: 'repetition',
  stalemate: 'stalemate', agreed: 'agreement', insufficient: 'too few pieces', '50move': '50-move rule', timevsinsufficient: 'time, too few pieces' };

function gameRow(g) {
  const mine = isMe(g.white.name) ? 'w' : isMe(g.black.name) ? 'b' : null;
  let result = g.result, tone = 'drew';
  if (mine && /^[01]-/.test(g.result)) {
    const won = (g.result === '1-0') === (mine === 'w');
    [result, tone] = won ? ['Won', 'won'] : ['Lost', 'lost'];
  } else if (mine && g.result === '½-½') result = 'Draw';
  const label = p => `${p.name}${p.rating ? ` (${p.rating})` : ''}`;
  const who = mine ? `vs ${label(mine === 'w' ? g.black : g.white)}` : `${label(g.white)} vs ${label(g.black)}`;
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
    message($('games').children.length ? 'Pick a game to review.' : 'No standard chess games found for this account.');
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
        link("last month's", new Date(now.getFullYear(), now.getMonth() - 1, 1)), ' instead, then choose "Open a .pgn file" above.');
      $('pgn-box').open = true;
    }
  }
});
$('more').addEventListener('click', () => loadMore());

function openPgnText(text) {
  const games = splitPgn(text);
  if (!games.length) return message('Paste a PGN first.', true);
  me = $('username').value.trim() || me;
  if (games.length === 1) return openGame(games[0]);
  lookup++;
  months = [];
  $('more').hidden = true;
  $('games').replaceChildren(...games.map(gameRow));
  message(`Found ${games.length} games. Pick one to review.`);
}
$('pgn-form').addEventListener('submit', e => { e.preventDefault(); openPgnText($('pgn').value); });
$('pgn-file').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) openPgnText(await file.text());
});
$('depth').addEventListener('change', () => {
  store.set('depth', $('depth').value);
  if (s) openGame(s.entry);
});

// --------------------------------------------------------------- review page

let s = null;      // state of the open review
let ground = null; // the board

async function openGame(entry) {
  let game;
  try {
    game = parseGame(entry.pgn);
    if (!game.moves.length) throw new Error('no moves');
  } catch {
    showStart();
    return message("That game couldn't be read. Make sure you copied the whole PGN.", true);
  }
  s?.abort.abort();
  const state = s = {
    entry, game, evals: [], review: null, ply: 0, tab: 'report', retry: null, line: null, error: '',
    flipped: isMe(entry.black.name), mine: isMe(entry.white.name) ? 'w' : isMe(entry.black.name) ? 'b' : null,
    abort: new AbortController(),
  };
  $('start').hidden = true;
  $('review').hidden = false;
  window.scrollTo(0, 0);
  ground ??= Chessground($('board'), {
    animation: { duration: 180 }, draggable: { showGhost: true }, drawable: { enabled: true },
    movable: { free: false, color: undefined, showDests: true, events: { after: onRetryMove } },
  });
  ground.redrawAll(); // the board may have been hidden, so measure it again
  render();
  try {
    const book = await loadBook();
    await analyse(state);
    if (s !== state) return;
    state.review = reviewGame(game, state.evals, book);
  } catch (err) {
    if (s !== state || state.abort.signal.aborted) return;
    console.error(err);
    state.error = `The analysis stopped: ${err.message}`;
  }
  render();
}

async function analyse(state) {
  const { game, evals, abort } = state;
  const depth = +$('depth').value;
  const uci = game.moves.map(m => m.uci);
  const cacheKey = `eval1:${depth}:${game.startFen}:${uci.join('')}`;
  const cached = store.get(cacheKey);
  if (cached) { state.evals = JSON.parse(cached); return; }

  const fens = [game.startFen, ...game.moves.map(m => m.after)];
  const jobs = [], where = [];
  fens.forEach((fen, i) => {
    const score = terminalScore(fen);
    if (score) evals[i] = { lines: [{ score, pv: [] }] };
    else { jobs.push({ startFen: game.startFen, uciMoves: uci.slice(0, i), turn: fen.split(' ')[1] }); where.push(i); }
  });
  let done = 0;
  progress(0, jobs.length);
  await pool.run(jobs, { depth }, (j, result) => {
    evals[where[j]] = result;
    progress(++done, jobs.length);
    if (where[j] === state.ply) renderEval();
  }, abort.signal);

  const text = JSON.stringify(evals);
  if (!store.set(cacheKey, text)) {
    // Storage is full: drop old analyses and try once more.
    try { Object.keys(localStorage).filter(k => k.startsWith('eval')).forEach(k => localStorage.removeItem(k)); } catch { /* storage unavailable */ }
    store.set(cacheKey, text);
  }
}

function progress(done, total) {
  $('progress-bar').value = total ? done / total : 1;
  $('progress-text').textContent = `Stockfish is checking your moves: ${done} of ${total}`;
}

function showStart() {
  s?.abort.abort();
  s = null;
  ground?.setAutoShapes([]); // nothing to draw on a hidden board
  $('review').hidden = true;
  $('start').hidden = false;
}
$('home').addEventListener('click', showStart);

const fenAt = ply => (ply === 0 ? s.game.startFen : s.game.moves[ply - 1].after);
const colorName = c => (c === 'w' ? 'White' : 'Black');

function badgeShape(square, cls) {
  const { color, glyph } = CLASSES[cls];
  return { orig: square, customSvg: { center: 'orig', html:
    `<g transform="translate(84 16)"><circle r="21" fill="${color}" stroke="#fff" stroke-width="3"/><text y="8" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="${glyph.length > 1 ? 20 : 25}" fill="#fff">${glyph}</text></g>` } };
}

function render() {
  if (!s) return;
  $('progress').hidden = Boolean(s.review || s.error);
  renderBoard();
  renderEval();
  renderPlayers();
  renderCoach();
  renderGraph();
  renderReport();
  renderMoves();
}

function renderBoard() {
  const move = s.review?.moves[s.ply - 1] ?? s.game.moves[s.ply - 1];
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
      if (s.retry.hint) shapes.push({ orig: move.bestUci.slice(0, 2), brush: 'green' });
    }
  } else if (move?.cls) {
    if (!move.isBest && !['book', 'forced'].includes(move.cls)) shapes.push({ orig: move.bestUci.slice(0, 2), dest: move.bestUci.slice(2, 4), brush: 'green' });
    shapes.push(badgeShape(move.to, move.cls));
  }
  const chess = new Chess(fen);
  ground.set({
    fen, lastMove: last || undefined, orientation: s.flipped ? 'black' : 'white', turnColor: chess.turn() === 'w' ? 'white' : 'black',
    check: chess.inCheck(), movable, viewOnly: false, selectable: { enabled: s.retry?.status === 'ask' },
  });
  ground.setAutoShapes(shapes);
}

function renderEval() {
  if (!s) return;
  const score = s.evals[s.ply]?.lines[0].score ?? { cp: 0 };
  const known = Boolean(s.evals[s.ply]);
  const white = winChance(score);
  $('eval-white').style.height = `${Math.max(3, Math.min(97, white * 100))}%`;
  $('eval-bar').classList.toggle('flipped', s.flipped);
  $('eval-bar').setAttribute('aria-label', known ? `Evaluation ${formatScore(score)}` : 'Evaluation not ready');
  const text = $('eval-text');
  text.textContent = known ? formatScore(score).replace(/^[+-](?!M)/, '').replace(/^-M/, 'M') : '';
  const atBottom = (white >= 0.5) !== s.flipped; // the number sits on the winning side's end
  text.style.cssText = `${atBottom ? 'bottom' : 'top'}:4px;color:${white >= 0.5 ? '#14171a' : '#f1f1ea'}`;
}

function renderPlayers() {
  const strip = (node, c) => {
    const p = c === 'w' ? s.entry.white : s.entry.black;
    const clock = s.game.moves.slice(0, s.ply).findLast(m => m.color === c)?.clock;
    node.replaceChildren(
      el('span', {}, p.name, p.rating ? el('span', { class: 'muted' }, ` (${p.rating})`) : null),
      clock ? el('span', { class: 'clock' }, clock) : '');
  };
  strip($('top-player'), s.flipped ? 'w' : 'b');
  strip($('bottom-player'), s.flipped ? 'b' : 'w');
}

const btn = (label, onclick, primary) => el('button', { type: 'button', class: primary ? 'primary' : '', onclick }, label);

/** Next serious error after the current move: yours if we know who you are, otherwise anyone's. */
function nextError() {
  const i = s.review.moves.findIndex((m, n) => n >= s.ply && BAD.has(m.cls) && (!s.mine || m.color === s.mine));
  return i < 0 ? null : i + 1;
}

function renderCoach() {
  const box = $('coach');
  if (s.error) return box.replaceChildren(el('h2', {}, 'Analysis failed'), el('p', { class: 'error' }, s.error), btn('Try again', () => openGame(s.entry), true));
  if (!s.review) return box.replaceChildren(el('h2', {}, 'Analysing your game'), el('p', { class: 'muted' }, 'You can step through the moves while you wait.'));

  const move = s.review.moves[s.ply - 1];
  if (s.line) {
    return box.replaceChildren(
      el('h2', {}, 'Best line'),
      el('div', { class: 'line' }, ...s.line.steps.map((step, i) => el('button', { type: 'button', class: i === s.line.at ? 'on' : '', onclick: () => { s.line.at = i; render(); } }, step.san))),
      btn('Back to the game', () => { s.line = null; render(); }, true));
  }
  if (s.retry) return renderRetry(box, move);

  const next = nextError();
  const jump = next && btn(s.mine ? 'My next mistake' : 'Next mistake', () => goTo(next), !move || !BAD.has(move.cls));
  if (!move) {
    return box.replaceChildren(
      el('h2', {}, s.review.opening.replace(/^\S+ /, '') || 'Review ready'),
      el('p', {}, next ? 'Step through with the arrow keys, or go straight to the moves that mattered.' : 'No big mistakes here. Step through with the arrow keys.'),
      el('div', { class: 'row' }, jump));
  }
  const pv = s.evals[s.ply - 1].lines[0].pv;
  box.replaceChildren(
    el('h2', {}, badge(move.cls), `${move.san} ${CLASSES[move.cls].phrase}`, el('span', { class: 'score' }, formatScore(move.score))),
    el('p', {}, move.notes.join(' ')),
    el('div', { class: 'row' },
      move.loss >= 0.05 && !move.isBest && btn('Try again', () => { s.retry = { status: 'ask' }; render(); }, true),
      !move.isBest && move.cls !== 'book' && btn('Show best line', () => { s.line = { fen: move.before, steps: lineToSan(move.before, pv), at: 0 }; render(); }),
      jump));
}

function renderRetry(box, move) {
  const r = s.retry;
  const quit = btn('Back to the game', () => { s.retry = null; render(); });
  const again = btn('Try another move', () => { s.retry = { status: 'ask' }; render(); }, true);
  if (r.status === 'ask') {
    return box.replaceChildren(el('h2', {}, `Find a better move for ${colorName(move.color)}`),
      el('p', {}, `${move.san} was played in the game. Make your move on the board.`),
      el('div', { class: 'row' }, !r.hint && btn('Hint', () => { r.hint = true; render(); }), quit));
  }
  if (r.status === 'checking') return box.replaceChildren(el('h2', {}, `Checking ${r.tried.san}…`));
  const [title, text] = {
    best: [`${r.tried.san} is the best move`, 'You found it.'],
    good: [`${r.tried.san} works too`, `The engine likes ${lineToSan(move.before, [move.bestUci])[0].san} a little more.`],
    wrong: [`${r.tried.san} isn't it`, 'It still gives away too much. Look for checks, captures and threats first.'],
    error: ['Could not check that move', 'Stockfish stopped. Try the move again.'],
  }[r.status];
  const solved = r.status === 'best' || r.status === 'good';
  if (solved) quit.className = 'primary';
  box.replaceChildren(el('h2', {}, title), el('p', {}, text), el('div', { class: 'row' }, !solved && again, quit));
}

async function onRetryMove(from, to) {
  const state = s, move = s?.review?.moves[s.ply - 1];
  if (!state?.retry || !move) return;
  const m = new Chess(move.before).move({ from, to, promotion: 'q' });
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
    const best = winChance(state.evals[state.ply - 1].lines[0].score, move.color);
    finish(best - winChance(score, move.color) < 0.05 ? 'good' : 'wrong');
  } catch (err) {
    if (!state.abort.signal.aborted) { console.error(err); finish('error'); }
  }
}

function renderGraph() {
  const box = $('graph');
  box.hidden = !s.review;
  if (!s.review) return;
  const n = s.game.moves.length;
  const x = i => (i / n) * 400, y = i => 72 - winChance(s.evals[i].lines[0].score) * 72;
  const points = s.evals.map((_, i) => `${x(i).toFixed(1)},${y(i).toFixed(1)}`).join(' ');
  const dots = s.review.moves.map((m, i) => (BAD.has(m.cls) || m.cls === 'brilliant' || m.cls === 'great') && (!s.mine || m.color === s.mine)
    ? `<line x1="${x(i + 1)}" x2="${x(i + 1)}" y1="${y(i + 1)}" y2="${y(i + 1)}" stroke="${CLASSES[m.cls].color}" stroke-width="8" stroke-linecap="round" vector-effect="non-scaling-stroke"/>` : '').join('');
  // Only numbers and fixed colours go into this markup.
  box.innerHTML = `<svg viewBox="0 0 400 72" preserveAspectRatio="none" role="img" aria-label="Who was winning after each move. Higher is better for White.">
    <polygon points="0,72 ${points} 400,72" fill="#e4e5dd"/><line x1="0" x2="400" y1="36" y2="36" stroke="#7d868a" vector-effect="non-scaling-stroke"/>
    <line x1="${x(s.ply)}" x2="${x(s.ply)}" y1="0" y2="72" stroke="#81b64c" stroke-width="2" vector-effect="non-scaling-stroke"/>${dots}</svg>`;
  box.firstChild.addEventListener('click', e => {
    const r = e.currentTarget.getBoundingClientRect();
    goTo(Math.round(((e.clientX - r.left) / r.width) * n));
  });
}

const LESSONS = {
  hung: n => `Pieces lost to a capture: ${n}. Before you move, check what your opponent can take.`,
  missedWin: n => `Chances to win material missed: ${n}. Look at every capture before choosing a move.`,
  allowedMate: n => `Forced checkmates allowed: ${n}. Check which checks your opponent has next.`,
  missedMate: n => `Forced checkmates missed: ${n}. When you're attacking, look at every check first.`,
  fork: n => `Double attacks allowed: ${n}. Watch for one enemy piece hitting two of yours.`,
};

function renderReport() {
  const box = $('report');
  if (!s.review) return box.replaceChildren(el('p', { class: 'muted' }, 'Your report appears here when the analysis finishes.'));
  const { accuracy, counts, tags } = s.review;
  const pct = v => (v === null ? '–' : v.toFixed(1));
  const cell = n => el('td', { class: n ? '' : 'zero' }, String(n ?? 0));
  const parts = [el('table', {},
    el('thead', {}, el('tr', {}, el('th', {}, ''), el('th', { scope: 'col' }, s.entry.white.name), el('th', {}, ''), el('th', { scope: 'col' }, s.entry.black.name))),
    el('tbody', {},
      el('tr', { class: 'accuracy' }, el('th', { scope: 'row' }, 'Accuracy'), el('td', {}, pct(accuracy.w)), el('td'), el('td', {}, pct(accuracy.b))),
      ...Object.keys(CLASSES).filter(c => c !== 'forced' || counts.w.forced || counts.b.forced).map(c =>
        el('tr', {}, el('th', { scope: 'row' }, CLASSES[c].label), cell(counts.w[c]), el('td', {}, badge(c, true)), cell(counts.b[c])))))];
  for (const c of s.mine ? [s.mine] : ['w', 'b']) {
    const found = Object.entries(tags[c]).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (found.length) parts.push(el('h3', {}, s.mine ? 'What to work on' : `What ${colorName(c)} can work on`), el('ul', {}, ...found.map(([t, n]) => el('li', {}, LESSONS[t](n)))));
  }
  box.replaceChildren(...parts);
}

function renderMoves() {
  const list = s.review?.moves ?? s.game.moves;
  const rows = [];
  const firstNo = +s.game.startFen.split(' ')[5];
  const offset = list[0].color === 'b' ? 1 : 0;
  list.forEach((m, i) => {
    if (m.color === 'w' || i === 0) rows.push(el('div', { class: 'pair' }, el('span', {}, `${firstNo + Math.floor((i + offset) / 2)}.`), m.color === 'b' ? el('span', {}, '…') : null));
    rows.at(-1).append(el('button', { type: 'button', class: `move${s.ply === i + 1 ? ' on' : ''}`, ...(m.cls && { title: CLASSES[m.cls].label }), onclick: () => goTo(i + 1) },
      m.cls ? badge(m.cls, true) : null, m.san));
  });
  $('moves').replaceChildren(...rows);
  for (const t of ['report', 'moves']) {
    $(t).hidden = s.tab !== t;
    $(`tab-${t}`).setAttribute('aria-selected', String(s.tab === t));
  }
  const on = $('moves').querySelector('.on');
  if (on && s.tab === 'moves') {
    // Scroll only the list, never the whole page.
    const scroller = $('moves').parentElement, a = on.getBoundingClientRect(), b = scroller.getBoundingClientRect();
    if (a.top < b.top || a.bottom > b.bottom) scroller.scrollTop += a.top - b.top - b.height / 2;
  }
}
for (const t of ['report', 'moves']) $(`tab-${t}`).addEventListener('click', () => { s.tab = t; renderMoves(); });

function goTo(ply) {
  s.ply = Math.max(0, Math.min(s.game.moves.length, ply));
  s.retry = s.line = null;
  if (s.ply > 0) s.tab = 'moves';
  render();
}

function act(what) {
  if (!s) return;
  if (what === 'flip') { s.flipped = !s.flipped; return render(); }
  if (s.line) {
    const last = s.line.steps.length - 1;
    s.line.at = { first: 0, prev: Math.max(-1, s.line.at - 1), next: Math.min(last, s.line.at + 1), last }[what];
    return render();
  }
  goTo({ first: 0, prev: s.ply - 1, next: s.ply + 1, last: s.game.moves.length }[what]);
}
document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => act(b.dataset.go)));
document.addEventListener('keydown', e => {
  if (!s || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  const what = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'first', ArrowDown: 'last', f: 'flip' }[e.key];
  if (what) { e.preventDefault(); act(what); }
});
