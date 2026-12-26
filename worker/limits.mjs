// Rate limits, quotas and budgets. Everything is counted in D1, where one statement is atomic.
import { LIMITS } from './config.mjs';
import { HttpError, liveMode, sha256Hex } from './http.mjs';

export const dayOf = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
export const monthOf = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);

/** Counts one request against a per-minute limit and refuses it when the limit is passed. */
export async function rateLimit(env, ctx, key, perMinute) {
  const window = Math.floor(Date.now() / 60_000);
  const row = await env.DB.prepare(
    'INSERT INTO rate (key, window, count) VALUES (?1, ?2, 1) ON CONFLICT (key, window) DO UPDATE SET count = count + 1 RETURNING count',
  ).bind(key, window).first();
  // Old windows are of no use; clear them now and then.
  if (Math.random() < 0.02) ctx.waitUntil(env.DB.prepare('DELETE FROM rate WHERE window < ?1').bind(window - 2).run());
  if (row.count > perMinute) throw new HttpError(429, 'rate_limited');
}

/** IP addresses are only ever stored hashed, and only for a couple of minutes. */
export const ipKey = async ip => `ip:${(await sha256Hex(`epsilon-rate:${ip}`)).slice(0, 32)}`;

export async function claudeEnabled(env) {
  if (env.CLAUDE !== 'on') return false;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'claude'").first();
  return row?.value === 'on';
}

/**
 * When this person's current allowance began. For a subscriber that is the moment their latest
 * payment arrived, so a new allowance starts only once a renewal has actually been paid.
 * For everyone else it is the start of the calendar month.
 */
export const periodStart = (user, now = Date.now()) =>
  user.tier === 'paid' ? (Number.isInteger(user.paidAt) ? user.paidAt : 0) : Date.parse(`${monthOf(now)}-01T00:00:00Z`);

export async function usage(env, user, now = Date.now()) {
  const q = LIMITS.quota[user.tier];
  if (!q) return null;
  const row = await env.DB.prepare(
    'SELECT (SELECT COUNT(*) FROM calls WHERE user_id = ?1 AND day = ?2) AS day, (SELECT COUNT(*) FROM calls WHERE user_id = ?1 AND created_at >= ?3) AS month',
  ).bind(user.id, dayOf(now), periodStart(user, now)).first();
  return { dayUsed: row.day, dayLimit: q.day, monthUsed: row.month, monthLimit: q.month };
}

/**
 * Reserves one Claude call: checks the person's daily and monthly quota and the pool's budget,
 * and records the most the call could cost, all in one statement. The special pool's budget is a
 * monthly ceiling; the paid pool's is everything paid invoices have funded, less everything spent. Two requests can never
 * both take the last place, because the database runs the statement for one of them first.
 * Returns the call's ID, or the name of the limit that was reached.
 */
export async function reserve(env, user, maxCostMicro, now = Date.now()) {
  const pool = user.tier, q = LIMITS.quota[pool], cap = LIMITS.budgetMicro[pool];
  const budget = pool === 'paid'
    ? "(SELECT COALESCE(SUM(cost_micro), 0) FROM calls WHERE pool = 'paid') + ?6 <= (SELECT COALESCE(SUM(funded_micro), 0) FROM payments WHERE refunded = 0 AND livemode = ?12) + ?10"
    : '(SELECT COALESCE(SUM(cost_micro), 0) FROM calls WHERE pool = ?3 AND month = ?5) + ?6 <= ?10';
  if (!q || !Number.isInteger(maxCostMicro) || maxCostMicro <= 0) return { refused: 'tier' };
  // A subscriber with no payment on record has nothing to spend, whatever Stripe says about their status.
  if (pool === 'paid' && !Number.isInteger(user.paidAt)) return { refused: 'budget' };
  const id = crypto.randomUUID(), day = dayOf(now), month = monthOf(now);
  const res = await env.DB.prepare(`
    INSERT INTO calls (id, user_id, pool, day, month, cost_micro, state, created_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'reserved', ?7
    WHERE (SELECT COUNT(*) FROM calls WHERE user_id = ?2 AND day = ?4) < ?8
      AND (SELECT COUNT(*) FROM calls WHERE user_id = ?2 AND created_at >= ?11) < ?9
      AND ${budget}
      AND (SELECT tier FROM users WHERE id = ?2) = ?3
  `).bind(id, user.id, pool, day, month, maxCostMicro, now, q.day, q.month, pool === 'paid' ? 0 : cap, periodStart(user, now), ...(pool === 'paid' ? [liveMode(env) ? 1 : 0] : [])).run();
  if (res.meta.changes === 1) return { id, pool, month };
  const u = await usage(env, user, now);
  if (u.dayUsed >= u.dayLimit) return { refused: 'quota_day' };
  if (u.monthUsed >= u.monthLimit) return { refused: 'quota_month' };
  return { refused: 'budget' };
}

/** Replaces the reserved maximum with what the call really cost. */
export const settle = (env, call, costMicro, state = 'done') =>
  env.DB.prepare('UPDATE calls SET cost_micro = ?2, state = ?3 WHERE id = ?1').bind(call.id, costMicro, state).run();

/** Gives the place back when no request reached the model, so nothing was billed. */
export const release = (env, call) => env.DB.prepare("DELETE FROM calls WHERE id = ?1 AND state = 'reserved'").bind(call.id).run();

export async function poolSpend(env, pool, month = monthOf()) {
  const row = await env.DB.prepare('SELECT COALESCE(SUM(cost_micro), 0) AS spent, COUNT(*) AS calls FROM calls WHERE pool = ?1 AND month = ?2').bind(pool, month).first();
  // Only the special pool has a monthly ceiling to warn about.
  return { spentMicro: row.spent, calls: row.calls, capMicro: pool === 'special' ? LIMITS.budgetMicro.special : 0 };
}

/** The warning levels newly passed, each claimed so that it is sent once a month. */
export async function newWarnings(env, pool, month) {
  const { spentMicro, capMicro } = await poolSpend(env, pool, month);
  const due = [];
  for (const level of LIMITS.warnAtPercent) {
    if (capMicro > 0 && spentMicro * 100 >= capMicro * level) {
      const res = await env.DB.prepare('INSERT OR IGNORE INTO notices (pool, month, level) VALUES (?1, ?2, ?3)').bind(pool, month, level).run();
      if (res.meta.changes === 1) due.push(level);
    }
  }
  return { due, spentMicro, capMicro };
}
