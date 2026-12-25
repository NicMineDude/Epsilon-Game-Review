// chess.com's free, public, read-only API. No account or key needed.
const API = 'https://api.chess.com/pub/player/';

async function get(url) {
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("chess.com didn't let this page load your games.");
  }
  if (res.status === 404) throw new Error("chess.com doesn't know that username. Check the spelling.");
  if (res.status === 429) throw new Error('chess.com is asking us to slow down. Wait a minute and try again.');
  if (!res.ok) throw new Error(`chess.com answered with an error (${res.status}).`);
  return res.json();
}

/** Address of a month's games as one .pgn file, for downloading by hand. */
export function monthFile(username, date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${API}${encodeURIComponent(username.toLowerCase())}/games/${date.getFullYear()}/${month}/pgn`;
}

/** Month URLs, newest first. */
export async function listMonths(username) {
  const { archives } = await get(`${API}${encodeURIComponent(username.toLowerCase())}/games/archives`);
  return archives.reverse();
}

const DRAWS = new Set(['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient']);

/** One month's standard-chess games, newest first. */
export async function listGames(monthUrl) {
  if (!monthUrl.startsWith(API)) throw new Error('Unexpected address from chess.com.');
  const { games } = await get(monthUrl);
  return games.filter(g => g.rules === 'chess' && g.pgn).reverse().map(g => ({
    id: g.url,
    pgn: g.pgn,
    white: { name: g.white.username, rating: g.white.rating },
    black: { name: g.black.username, rating: g.black.rating },
    result: g.white.result === 'win' ? '1-0' : g.black.result === 'win' ? '0-1' : '½-½',
    how: g.white.result === 'win' ? g.black.result : g.black.result === 'win' ? g.white.result : DRAWS.has(g.white.result) ? g.white.result : '',
    speed: g.time_class,
    date: new Date(g.end_time * 1000),
  }));
}

/** Split pasted text or a downloaded .pgn file (which may hold many games). */
export function splitPgn(text) {
  const parts = text.replace(/\r/g, '').trim().split(/\n\s*\n(?=\[Event )/).filter(p => p.trim());
  return parts.map((pgn, i) => {
    const h = Object.fromEntries([...pgn.matchAll(/^\[(\w+) "(.*)"\]/gm)].map(m => [m[1], m[2]]));
    const [y, mo, d] = (h.UTCDate ?? h.Date ?? '').split('.').map(Number);
    return {
      id: h.Link || `pgn:${i}`,
      pgn,
      white: { name: h.White ?? 'White', rating: h.WhiteElo },
      black: { name: h.Black ?? 'Black', rating: h.BlackElo },
      result: (h.Result ?? '*').replace('1/2-1/2', '½-½'),
      how: '',
      speed: '',
      date: y && mo && d ? new Date(y, mo - 1, d) : null,
    };
  });
}
