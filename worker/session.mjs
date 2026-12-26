// Sessions: a random token in a cookie, with only its hash in the database.
import { LIMITS } from './config.mjs';
import { HttpError, cookies, liveMode, randomToken, sameText, setCookie, sha256Hex } from './http.mjs';

// The __Host- prefix makes browsers refuse the cookie unless it is Secure and bound to this exact host.
export const SESSION_COOKIE = '__Host-session';

export async function createSession(env, userId) {
  const token = randomToken(), csrf = randomToken();
  const maxAge = LIMITS.sessionDays * 86400;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?1').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, csrf, expires_at) VALUES (?1, ?2, ?3, ?4)').bind(await sha256Hex(token), userId, csrf, Date.now() + maxAge * 1000),
  ]);
  return setCookie(SESSION_COOKIE, token, { maxAge, sameSite: 'Strict' });
}

export const clearSessionCookie = () => setCookie(SESSION_COOKIE, '', { maxAge: 0, sameSite: 'Strict' });

/** The signed-in person for this request, read fresh from the database every time, or null. */
export async function getSession(env, request) {
  const token = cookies(request)[SESSION_COOKIE];
  if (!token || token.length > 100) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT u.id, u.email, u.tier, u.stripe_customer_id, u.stripe_subscription_id, u.sub_status, u.period_start, u.period_end, u.cancel_at_period_end, u.sub_live, (SELECT MAX(paid_at) FROM payments p WHERE p.customer_id = u.stripe_customer_id AND p.refunded = 0 AND p.livemode = ?3) AS paid_at, s.csrf FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1 AND s.expires_at > ?2',
  ).bind(tokenHash, Date.now(), liveMode(env) ? 1 : 0).first();
  if (!row) return null;
  // A subscription from the other payment mode gives nothing here.
  const sameMode = row.sub_live === (liveMode(env) ? 1 : 0);
  const user = {
    id: row.id, email: row.email, tier: row.tier === 'paid' && !sameMode ? 'free' : row.tier,
    customerId: row.stripe_customer_id, subscriptionId: row.stripe_subscription_id, subStatus: sameMode ? row.sub_status : null,
    // When this person's latest payment arrived: their allowance is counted from then.
    paidAt: row.paid_at,
    periodStart: row.period_start, periodEnd: row.period_end, cancelAtPeriodEnd: row.cancel_at_period_end === 1,
  };
  return { user, csrf: row.csrf, tokenHash };
}

/** For requests that change something: a session, plus the token only our own page can read. */
export async function requireSession(env, request) {
  const session = await getSession(env, request);
  if (!session) throw new HttpError(401, 'signed_out');
  if (!sameText(request.headers.get('x-csrf-token') ?? '', session.csrf)) throw new HttpError(403, 'forbidden');
  return session;
}

export const endSession = (env, session) => env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?1').bind(session.tokenHash).run();
