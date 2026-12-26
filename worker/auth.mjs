// Google sign-in: the authorization code flow with PKCE, state and nonce, through oauth4webapi.
import * as oauth from 'oauth4webapi';
import { LIMITS } from './config.mjs';
import { HttpError, clientIp, cookies, json, randomToken, readJson, redirect, requireSameOrigin, sameText, setCookie } from './http.mjs';
import { billingConfigured, cancelAllFor } from './billing.mjs';
import { ipKey, rateLimit } from './limits.mjs';
import { clearSessionCookie, createSession, endSession, requireSession } from './session.mjs';

const GOOGLE = {
  issuer: 'https://accounts.google.com',
  authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_endpoint: 'https://oauth2.googleapis.com/token',
  jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
};
const FLOW_COOKIE = '__Host-signin';
const redirectUri = env => `${env.APP_ORIGIN}/api/auth/callback`;
export const signInConfigured = env => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.TURNSTILE_SECRET && env.TURNSTILE_SITE_KEY);

// The sign-in cookie is signed, so a callback only works for a sign-in that started here, after the challenge.
async function flowSignature(env, value) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`epsilon-signin-flow:${env.GOOGLE_CLIENT_SECRET}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
  return [...mac].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function passedTurnstile(env, token, ip) {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return false;
  const body = await res.json();
  return body.success === true;
}

/** Step 1: the page posts its Turnstile token and gets Google's address to go to. */
export async function startSignIn(request, env, ctx) {
  requireSameOrigin(request, env);
  if (!signInConfigured(env)) throw new HttpError(503, 'sign_in_unavailable');
  await rateLimit(env, ctx, `signin:${await ipKey(clientIp(request))}`, LIMITS.rate.signInPerIp);
  const body = await readJson(request, 4096);
  if (!(await passedTurnstile(env, body?.turnstile, clientIp(request)))) throw new HttpError(403, 'challenge_failed');

  const state = oauth.generateRandomState(), nonce = oauth.generateRandomNonce(), verifier = oauth.generateRandomCodeVerifier();
  const url = new URL(GOOGLE.authorization_endpoint);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(env),
    response_type: 'code',
    scope: 'openid email',
    state,
    nonce,
    code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
  }).toString();
  // Lax, not Strict: the browser must send this back when Google redirects to the callback.
  const flow = `${state}.${nonce}.${verifier}`;
  return json({ url: url.href }, 200, [setCookie(FLOW_COOKIE, `${flow}.${await flowSignature(env, flow)}`, { maxAge: 600, sameSite: 'Lax' })]);
}

/** Step 2: Google sends the browser back here with a one-time code. */
export async function finishSignIn(request, env, ctx) {
  const clearFlow = setCookie(FLOW_COOKIE, '', { maxAge: 0, sameSite: 'Lax' });
  const fail = () => redirect(`${env.APP_ORIGIN}/?signin=failed`, [clearFlow]);
  if (!signInConfigured(env)) return fail();
  await rateLimit(env, ctx, `signin:${await ipKey(clientIp(request))}`, LIMITS.rate.signInPerIp);
  const [state, nonce, verifier, signature] = (cookies(request)[FLOW_COOKIE] ?? '').split('.');
  if (!state || !nonce || !verifier || !signature) return fail();
  if (!sameText(signature, await flowSignature(env, `${state}.${nonce}.${verifier}`))) return fail();

  let claims;
  try {
    const client = { client_id: env.GOOGLE_CLIENT_ID };
    const params = oauth.validateAuthResponse(GOOGLE, client, new URL(request.url), state);
    const response = await oauth.authorizationCodeGrantRequest(GOOGLE, client, oauth.ClientSecretPost(env.GOOGLE_CLIENT_SECRET), params, redirectUri(env), verifier, { signal: AbortSignal.timeout(10_000) });
    const result = await oauth.processAuthorizationCodeResponse(GOOGLE, client, response, { expectedNonce: nonce, requireIdToken: true });
    // The token came straight from Google over TLS; checking its signature as well costs one request.
    await oauth.validateApplicationLevelSignature(GOOGLE, response, { signal: AbortSignal.timeout(10_000) });
    claims = oauth.getValidatedIdTokenClaims(result);
  } catch (err) {
    console.warn(`sign-in rejected: ${err?.code ?? err?.name ?? 'error'}`);
    return fail();
  }
  if (!claims?.sub || typeof claims.email !== 'string' || claims.email_verified !== true || claims.email.length > 254) return fail();

  const email = claims.email.toLowerCase();
  // The Google subject ID is the identity. The email is only refreshed, never used to find the account.
  await env.DB.prepare(
    'INSERT INTO users (id, google_sub, email, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (google_sub) DO UPDATE SET email = excluded.email',
  ).bind(crypto.randomUUID(), claims.sub, email, Date.now()).run();
  // Special status follows the owner's list for the address the account has now, in both directions.
  await env.DB.prepare("UPDATE users SET tier = CASE WHEN EXISTS (SELECT 1 FROM grants WHERE email = ?2) THEN 'special' WHEN sub_status IN ('active', 'trialing') THEN 'paid' ELSE 'free' END WHERE google_sub = ?1").bind(claims.sub, email).run();
  const user = await env.DB.prepare('SELECT id FROM users WHERE google_sub = ?1').bind(claims.sub).first();
  return redirect(`${env.APP_ORIGIN}/`, [clearFlow, await createSession(env, user.id)]);
}

export async function signOut(request, env) {
  requireSameOrigin(request, env);
  await endSession(env, await requireSession(env, request));
  return json({ ok: true }, 200, [clearSessionCookie()]);
}

/** Removes the account and everything tied to the person. Spending totals stay, with no name on them. */
export async function deleteAccount(request, env) {
  requireSameOrigin(request, env);
  const { user } = await requireSession(env, request);
  // A subscription must not go on charging someone who no longer has an account. If Stripe cannot
  // be told to stop, the account stays, and the person is told to try again.
  // Every subscription the customer has is ended, including one bought moments ago in another tab.
  if (user.customerId) {
    if (!billingConfigured(env)) throw new HttpError(503, 'cancel_failed');
    try { await cancelAllFor(env, user.customerId); } catch { throw new HttpError(502, 'cancel_failed'); }
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE calls SET user_id = NULL WHERE user_id = ?1').bind(user.id),
    env.DB.prepare('UPDATE payments SET customer_id = NULL WHERE customer_id = ?1').bind(user.customerId ?? ''),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?1').bind(user.id),
    env.DB.prepare('DELETE FROM grants WHERE email = ?1').bind(user.email),
    env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(user.id),
  ]);
  return json({ ok: true }, 200, [clearSessionCookie()]);
}
