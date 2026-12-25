// A small pool of Stockfish workers. Each worker analyses one position at a time.
import { CONFIG } from './config.js';

const SCRIPT = new URL('../vendor/stockfish/stockfish-19-lite-single.js', import.meta.url);

class Engine {
  constructor() {
    this.worker = new Worker(SCRIPT);
    this.listener = null;
    this.failed = new Promise((_, reject) => {
      this.worker.onerror = e => reject(new Error(`Stockfish could not start${e.message ? `: ${e.message}` : ''}`));
    });
    this.failed.catch(() => {});
    this.worker.onmessage = e => this.listener?.(String(e.data));
    this.ready = this.ask(['uci'], l => l === 'uciok')
      .then(() => this.ask(['setoption name Hash value 32', 'isready'], l => l === 'readyok'));
    this.ready.catch(() => {});
  }

  ask(commands, isDone, onLine) {
    const answer = new Promise(resolve => {
      this.listener = line => {
        onLine?.(line);
        if (isDone(line)) resolve(line);
      };
      commands.forEach(c => this.worker.postMessage(c));
    });
    return Promise.race([answer, this.failed]);
  }

  async analyse({ startFen, uciMoves, turn }, { depth, multiPv = CONFIG.engine.multiPv, maxMs = 8000 }) {
    await this.ready;
    const found = [];
    const sign = turn === 'w' ? 1 : -1;
    const moves = uciMoves.length ? ` moves ${uciMoves.join(' ')}` : '';
    await this.ask([
      'ucinewgame', // forget earlier positions, so the same game always gets the same review
      `setoption name MultiPV value ${multiPv}`,
      `position fen ${startFen}${moves}`,
      `go depth ${depth} movetime ${maxMs}`,
    ], l => l.startsWith('bestmove'), line => {
      const m = /^info .*?\bdepth (\d+).*? multipv (\d+) score (cp|mate) (-?\d+) (?!lowerbound|upperbound).*? pv (.+)$/.exec(line);
      if (!m) return;
      found[m[2] - 1] = { depth: +m[1], score: { [m[3]]: +m[4] * sign || 0 }, pv: m[5].trim().split(' ').slice(0, 10) };
    });
    if (!found[0]) throw new Error('Stockfish returned no evaluation');
    return { lines: found.filter(Boolean).map(({ score, pv }) => ({ score, pv })) };
  }

  stop() { this.worker.postMessage('stop'); }
}

export class EnginePool {
  constructor(size = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1))) {
    this.size = size;
    this.engines = [];
    this.tails = [];
  }

  start() {
    while (this.engines.length < this.size) {
      this.engines.push(new Engine());
      this.tails.push(Promise.resolve());
    }
  }

  /** Runs jobs across all workers, in order. onResult(index, evaluation) fires as each lands. */
  async run(jobs, options, onResult, signal) {
    this.start();
    let next = 0;
    const stop = () => this.engines.forEach(e => e.stop());
    signal?.addEventListener('abort', stop, { once: true });
    const work = async engine => {
      while (next < jobs.length && !signal?.aborted) {
        const i = next++;
        const result = await engine.analyse(jobs[i], options);
        if (!signal?.aborted) onResult(i, result);
      }
    };
    try {
      await Promise.all(this.engines.map((engine, n) => {
        const mine = this.tails[n].then(() => work(engine));
        this.tails[n] = mine.catch(() => {}); // one run at a time per worker
        return mine;
      }));
    } catch (err) {
      // Start clean next time instead of reusing broken workers.
      this.engines.forEach(e => e.worker.terminate());
      this.engines = [];
      this.tails = [];
      throw err;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
    signal?.throwIfAborted();
  }
}
