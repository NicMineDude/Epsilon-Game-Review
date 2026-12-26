// Runs the bundled Worker in Cloudflare's local runtime with a real D1 database, and stands in
// for Google, Turnstile, Anthropic and Mailgun so that no test touches the network.
import { execFileSync } from 'node:child_process';
import { createHmac, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';

export const ORIGIN = 'https://chess.test';
// Made-up values with recognisable shapes, so the tests can look for them leaking.
// Kept shorter than real keys, so the scan of the repository history does not flag this file.
export const SECRETS = {
  GOOGLE_CLIENT_SECRET: 'GOCSPX-test-0f3a9c',
  TURNSTILE_SECRET: '0x4AAAA-test-turnstile-secret-77',
  ANTHROPIC_KEY_SPECIAL: 'sk-ant-test-special-5c',
  ANTHROPIC_KEY_PAID: 'sk-ant-test-paid-9b',
  MAILGUN_API_KEY: 'key-test-mailgun-31aa02',
  ALERT_EMAIL: 'owner@example.test',
  STRIPE_SECRET_KEY: 'sk_test_made0up1',
  STRIPE_WEBHOOK_SECRET: 'whsec_made0up2',
};

export const HANG_FEN = '4k3/pp3ppp/5n2/8/8/8/PP3PPP/3RK3 b - - 0 1';
const ev = (cp, pv) => ({ lines: [{ score: { cp }, pv: pv.split(' ') }] });
export const INPUT = { fenBefore: HANG_FEN, uci: 'f6d5', cls: 'blunder', before: ev(200, 'e8e7 d1c1'), after: ev(800, 'd1d5 a7a6') };
export const GOOD = { headline: 'Nd5 loses the knight', why: 'White takes with Rxd5 and Black has nothing for the knight on d5. Ke7 kept the position together.', better_move: 'Ke7', how_to_improve: 'Check what can capture a piece on its new square.', line: ['Ke7', 'Rc1'] };

const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

export async function start() {
  execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', '.wrangler/bundle'], { stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const signIdToken = (claims, key = privateKey) => {
    const head = `${b64({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })}.${b64(claims)}`;
    return `${head}.${createSign('RSA-SHA256').update(head).sign(key).toString('base64url')}`;
  };

  const world = {
    turnstileOk: true,
    codes: new Map(),          // authorization code -> claims for the ID token
    forgeSignature: false,
    anthropicCalls: [],
    anthropic: () => world.answer(GOOD),
    mail: [],
    stripeCalls: [],
    stripeDown: false,
    subs: new Map(),           // Stripe customer ID -> that customer's subscriptions, newest first
    charges: new Map(),        // charge ID -> { customer }
    logs: [],
    answer: (value, usage = { input_tokens: 1000, output_tokens: 500 }) => Response.json({
      id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify(value) }], usage,
    }),
  };

  async function outbound(request) {
    const url = new URL(request.url);
    if (url.host === 'challenges.cloudflare.com') return Response.json({ success: world.turnstileOk });
    if (url.host === 'www.googleapis.com') return Response.json({ keys: [jwk] });
    if (url.host === 'oauth2.googleapis.com') {
      const form = new URLSearchParams(await request.text());
      const claims = world.codes.get(form.get('code'));
      world.codes.delete(form.get('code'));
      if (!claims || !form.get('code_verifier') || form.get('client_secret') !== SECRETS.GOOGLE_CLIENT_SECRET) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const key = world.forgeSignature ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey : privateKey;
      return Response.json({ access_token: 'at', token_type: 'Bearer', expires_in: 3600, id_token: signIdToken(claims, key) });
    }
    if (url.host === 'api.anthropic.com') {
      const body = await request.json();
      world.anthropicCalls.push({ key: request.headers.get('x-api-key') ?? request.headers.get('authorization')?.replace(/^Bearer /, ''), body });
      return world.anthropic(body);
    }
    if (url.host === 'api.mailgun.net') { world.mail.push(Object.fromEntries(new URLSearchParams(await request.text()))); return Response.json({ id: '1' }); }
    if (url.host === 'api.stripe.com') {
      const form = Object.fromEntries(new URLSearchParams(request.method === 'POST' ? await request.text() : ''));
      world.stripeCalls.push({ method: request.method, path: url.pathname + url.search, form, key: request.headers.get('authorization'), idem: request.headers.get('idempotency-key') });
      if (world.stripeDown) return Response.json({ error: { message: 'down' } }, { status: 500 });
      const path = url.pathname.replace('/v1', '');
      if (path === '/customers') return Response.json({ id: `cus_${(form['metadata[user_id]'] ?? 'x').replaceAll('-', '').slice(0, 14)}` });
      if (path === '/checkout/sessions') return Response.json({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
      if (path === '/billing_portal/sessions') return Response.json({ url: 'https://billing.stripe.com/p/session/test_1' });
      if (path === '/subscriptions' && request.method === 'GET') return Response.json({ data: world.subs.get(url.searchParams.get('customer')) ?? [] });
      if (path.startsWith('/subscriptions/') && request.method === 'DELETE') {
        for (const list of world.subs.values()) for (const s of list) if (s.id === path.split('/')[2]) s.status = 'canceled';
        if (world.alreadyCancelled) return Response.json({ error: { message: 'No such subscription' } }, { status: 404 });
        return Response.json({ id: path.split('/')[2], status: 'canceled' });
      }
      if (path.startsWith('/charges/')) return Response.json(world.charges.get(path.split('/')[2]) ?? {});
      return Response.json({ error: { message: 'unknown' } }, { status: 404 });
    }
    return new Response('unexpected outbound request', { status: 599 });
  }

  const mf = new Miniflare({
    modules: true,
    scriptPath: '.wrangler/bundle/index.js',
    // The newest date this test runtime supports; production runs a later one.
    compatibilityDate: '2026-07-01',
    d1Databases: { DB: randomUUID() },
    kvNamespaces: { CACHE: randomUUID() },
    bindings: { APP_ORIGIN: ORIGIN, CLAUDE: 'on', MAILGUN_DOMAIN: 'mail.test', GOOGLE_CLIENT_ID: 'client-id.test', TURNSTILE_SITE_KEY: '1x00000000000000000000AA', STRIPE_PRICE_ID: 'price_test_plan', ...SECRETS },
    outboundService: outbound,
    handleRuntimeStdio(stdout, stderr) { for (const s of [stdout, stderr]) s.on('data', d => world.logs.push(String(d))); },
  });
  const db = await mf.getD1Database('DB');
  const schema = ['0001_init.sql', '0002_billing.sql'].map(f => readFileSync(`migrations/${f}`, 'utf8')).join('\n').replace(/^--.*$/gm, '');
  for (const statement of schema.split(';').map(s => s.trim()).filter(Boolean)) await db.prepare(statement).run();

  /** One request to the Worker. `as` is what signIn() returned. */
  async function call(method, path, { as, body, headers = {}, origin = ORIGIN, csrf, country = 'CA' } = {}) {
    const h = { ...headers };
    if (method !== 'GET' && origin) h.origin = origin;
    if (as) { h.cookie = as.cookie; if (method !== 'GET') h['x-csrf-token'] = csrf ?? as.csrf; }
    if (body !== undefined) { h['content-type'] ??= 'application/json'; }
    const res = await mf.dispatchFetch(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual', cf: { country } });
    const text = await res.text();
    world.responses.push(text + JSON.stringify([...res.headers]));
    let data = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, data, headers: res.headers, setCookies: res.headers.getSetCookie() };
  }
  world.responses = [];

  /** The first half of sign-in: returns Google's URL and the flow cookie. */
  async function beginSignIn() {
    const res = await call('POST', '/api/auth/start', { body: { turnstile: 'token' } });
    if (res.status !== 200) return { res };
    const url = new URL(res.data.url);
    return { res, url, flowCookie: res.setCookies[0].split(';')[0] };
  }

  /** The whole sign-in, as the person with this Google ID and email. */
  async function signIn(sub, email, { patchClaims = {}, tamper } = {}) {
    // Tests sign in far more often than the per-minute limit allows; that limit has its own test.
    await db.prepare("DELETE FROM rate WHERE key LIKE 'signin:%'").run();
    const { url, flowCookie } = await beginSignIn();
    const code = randomUUID(), now = Math.floor(Date.now() / 1000);
    world.codes.set(code, { iss: 'https://accounts.google.com', aud: 'client-id.test', sub, email, email_verified: true, nonce: url.searchParams.get('nonce'), iat: now, exp: now + 600, ...patchClaims });
    let query = `code=${code}&state=${url.searchParams.get('state')}`, cookie = flowCookie;
    if (tamper) ({ query = query, cookie = cookie } = tamper({ query, cookie, code, url }));
    const res = await call('GET', `/api/auth/callback?${query}`, { headers: cookie ? { cookie } : {} });
    const session = res.setCookies.find(c => c.startsWith('__Host-session=') && !c.includes('Max-Age=0'));
    if (!session) return { res, signedIn: false };
    const who = { cookie: session.split(';')[0], rawCookie: session };
    who.csrf = (await call('GET', '/api/me', { as: who })).data.csrf;
    return { res, signedIn: true, ...who };
  }

  /** Delivers a Stripe webhook event, signed the way Stripe signs them unless told otherwise. */
  let eventCount = 0;
  async function stripeEvent(type, object, { id = `evt_${++eventCount}`, secret = SECRETS.STRIPE_WEBHOOK_SECRET, at = Math.floor(Date.now() / 1000), livemode = false, signature, as } = {}) {
    const body = JSON.stringify({ id, type, livemode, data: { object } });
    const sig = signature === null ? null : signature ?? `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;
    return call('POST', '/api/stripe/webhook', { body, origin: null, as, headers: sig === null ? {} : { 'stripe-signature': sig } });
  }
  /** What Stripe would report for a customer's subscription. */
  const setSub = (customer, patch) => {
    const now = Math.floor(Date.now() / 1000);
    const sub = { id: `sub_${customer.slice(4)}`, customer, status: 'active', cancel_at_period_end: false, current_period_start: now - 60, current_period_end: now + 30 * 86400, metadata: {}, ...patch };
    world.subs.set(customer, [sub]);
    return sub;
  };

  return { mf, db, world, call, beginSignIn, signIn, stripeEvent, setSub, stop: () => mf.dispose() };
}
