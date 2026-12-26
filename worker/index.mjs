// The API behind chess.mlbakery.ca. Static files are served by Cloudflare without running this.
import { billingConfigured, billingOpenTo, checkout, portal, webhook } from './billing.mjs';
import { deleteAccount, finishSignIn, signInConfigured, signOut, startSignIn } from './auth.mjs';
import { LIMITS } from './config.mjs';
import { explainRoute } from './explain.mjs';
import { HttpError, clientIp, json } from './http.mjs';
import { claudeEnabled, ipKey, rateLimit, usage } from './limits.mjs';
import { getSession } from './session.mjs';

async function me(request, env, ctx) {
  await rateLimit(env, ctx, `other:${await ipKey(clientIp(request))}`, LIMITS.rate.otherPerIp);
  const session = await getSession(env, request);
  const base = { signInAvailable: signInConfigured(env), turnstileSiteKey: env.TURNSTILE_SITE_KEY ?? null };
  if (!session) return json({ ...base, signedIn: false });
  const { user } = session;
  return json({
    ...base, signedIn: true, email: user.email, tier: user.tier, csrf: session.csrf,
    billing: {
      available: await billingOpenTo(env, user, request), testMode: env.STRIPE_MODE !== 'live',
      price: LIMITS.plan.priceLabel, perPeriod: LIMITS.quota.paid.month, perDay: LIMITS.quota.paid.day,
    },
    subscription: user.subStatus && billingConfigured(env)
      ? { status: user.subStatus, periodEnd: user.periodEnd, cancelAtPeriodEnd: user.cancelAtPeriodEnd } : null,
    explanations: user.tier === 'free' ? null : { enabled: await claudeEnabled(env), ...(await usage(env, user)) },
  });
}

const ROUTES = {
  'GET /api/me': me,
  'POST /api/auth/start': startSignIn,
  'GET /api/auth/callback': finishSignIn,
  'POST /api/auth/signout': signOut,
  'POST /api/account/delete': deleteAccount,
  'POST /api/explain': explainRoute,
  'POST /api/billing/checkout': checkout,
  'POST /api/billing/portal': portal,
  'POST /api/stripe/webhook': webhook,
};

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(request) : json({ error: 'not_found' }, 404);
    const handler = ROUTES[`${request.method} ${pathname}`];
    if (!handler) return json({ error: 'not_found' }, 404);
    try {
      return await handler(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.code }, err.status);
      // Log the kind of error only. Messages can carry request details.
      console.error(`unhandled ${err?.name ?? 'error'} on ${pathname}`);
      return json({ error: 'server_error' }, 500);
    }
  },
};
