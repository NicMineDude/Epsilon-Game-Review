// Subscriptions through Stripe. Card details are entered on Stripe's own pages and never reach this
// Worker. Paid access is granted only here, from webhooks whose signature has been checked, and
// always from what Stripe itself reports when asked, never from the contents of the webhook.
import { LIMITS } from './config.mjs';
import { HttpError, clientIp, json, liveMode, requireSameOrigin, sameText } from './http.mjs';
import { ipKey, rateLimit } from './limits.mjs';
import { requireSession } from './session.mjs';

const ACTIVE = ['active', 'trialing'];
const CUSTOMER = /^cus_[A-Za-z0-9]{1,64}$/;

/** Payments work only when every setting is present and the key matches the mode the site is in. */
export function billingConfigured(env) {
  const key = env.STRIPE_SECRET_KEY ?? '';
  if (!key || !env.STRIPE_WEBHOOK_SECRET || !env.STRIPE_PRICE_ID) return false;
  // A live key is refused until the site is deliberately switched to live mode, and the reverse.
  return liveMode(env) ? /^(sk|rk)_live_/.test(key) : /^(sk|rk)_test_/.test(key);
}

/**
 * Subscriptions are sold in Canada only, going by where Cloudflare places the visitor.
 * While in test mode, only addresses the owner has listed may subscribe as well.
 */
export async function billingOpenTo(env, user, request) {
  if (!billingConfigured(env)) return false;
  if (request.cf?.country !== LIMITS.plan.country) return false;
  if (liveMode(env)) return true;
  return Boolean(await env.DB.prepare('SELECT 1 FROM testers WHERE email = ?1').bind(user.email).first());
}

async function stripe(env, method, path, params, { idempotencyKey, tolerate = [] } = {}) {
  let res;
  try {
    res = await fetch(`https://api.stripe.com/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(params ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
      body: params ? new URLSearchParams(params) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    console.warn(`stripe ${method} did not answer`);
    throw new HttpError(502, 'payment_service');
  }
  if (tolerate.includes(res.status)) return null;
  if (!res.ok) {
    // The status is enough. Stripe's error text can repeat what was sent.
    console.warn(`stripe ${method} failed with status ${res.status}`);
    throw new HttpError(502, 'payment_service');
  }
  return res.json();
}

/** Starts a subscription: returns the address of Stripe's checkout page. Grants nothing by itself. */
export async function checkout(request, env, ctx) {
  requireSameOrigin(request, env);
  const { user } = await requireSession(env, request);
  await rateLimit(env, ctx, `billing:${await ipKey(clientIp(request))}`, LIMITS.rate.billingPerIp);
  if (!(await billingOpenTo(env, user, request))) throw new HttpError(503, 'billing_unavailable');
  if (user.tier !== 'free' || ACTIVE.includes(user.subStatus) || user.subStatus === 'past_due') throw new HttpError(409, 'already_included');
  // One Stripe customer per account, made before checkout. Two checkouts started at once then
  // belong to the same customer, so a second subscription is seen and cancelled instead of orphaned.
  let customerId = user.customerId;
  if (!customerId) {
    const made = await stripe(env, 'POST', '/customers', { email: user.email, 'metadata[user_id]': user.id }, { idempotencyKey: `customer-${user.id}` });
    if (typeof made?.id !== 'string' || !CUSTOMER.test(made.id)) throw new HttpError(502, 'payment_service');
    await env.DB.prepare('UPDATE users SET stripe_customer_id = ?1 WHERE id = ?2 AND stripe_customer_id IS NULL').bind(made.id, user.id).run();
    customerId = (await env.DB.prepare('SELECT stripe_customer_id AS c FROM users WHERE id = ?1').bind(user.id).first())?.c;
    if (!customerId) throw new HttpError(409, 'try_again');
  }
  const session = await stripe(env, 'POST', '/checkout/sessions', {
    mode: 'subscription',
    // Cards only (Apple Pay and Google Pay are cards): the payment is confirmed at once, never days later.
    'allowed_payment_method_types[0]': 'card',
    'line_items[0][price]': env.STRIPE_PRICE_ID,
    'line_items[0][quantity]': '1',
    client_reference_id: user.id,
    'subscription_data[metadata][user_id]': user.id,
    customer: customerId,
    // No sales tax is charged, whatever the Stripe account's default becomes.
    'automatic_tax[enabled]': 'false',
    success_url: `${env.APP_ORIGIN}/?checkout=done`,
    cancel_url: `${env.APP_ORIGIN}/?checkout=cancelled`,
  });
  if (typeof session.url !== 'string' || !session.url.startsWith('https://checkout.stripe.com/')) throw new HttpError(502, 'payment_service');
  return json({ url: session.url });
}

/** Stripe's own page for changing the card or cancelling. */
export async function portal(request, env, ctx) {
  requireSameOrigin(request, env);
  const { user } = await requireSession(env, request);
  await rateLimit(env, ctx, `billing:${await ipKey(clientIp(request))}`, LIMITS.rate.billingPerIp);
  if (!billingConfigured(env) || !user.customerId) throw new HttpError(404, 'no_subscription');
  const session = await stripe(env, 'POST', '/billing_portal/sessions', { customer: user.customerId, return_url: `${env.APP_ORIGIN}/` });
  if (typeof session.url !== 'string' || !session.url.startsWith('https://billing.stripe.com/')) throw new HttpError(502, 'payment_service');
  return json({ url: session.url });
}

/** Ends a subscription at Stripe at once. Used when an account is deleted, refunded or disputed. */
export async function cancelNow(env, subscriptionId) {
  // Stripe answers 400 or 404 for one that is already cancelled or gone, which is the result wanted.
  await stripe(env, 'DELETE', `/subscriptions/${encodeURIComponent(subscriptionId)}`, undefined, { tolerate: [400, 404] });
}

const stillBilling = s => s.status !== 'canceled' && s.status !== 'incomplete_expired';
async function subscriptionsOf(env, customerId) {
  const list = await stripe(env, 'GET', `/subscriptions?customer=${customerId}&status=all&limit=20`);
  return Array.isArray(list.data) ? list.data.filter(s => s.customer === customerId) : [];
}

/** Ends every subscription a customer has, so that nothing goes on charging them. */
export async function cancelAllFor(env, customerId) {
  if (typeof customerId !== 'string' || !CUSTOMER.test(customerId)) return;
  for (const s of (await subscriptionsOf(env, customerId)).filter(stillBilling)) await cancelNow(env, s.id);
}

/**
 * Brings one customer's account in line with what Stripe says right now. Because the state is
 * fetched fresh, events that arrive late, twice or in the wrong order all lead to the same result.
 */
export async function syncCustomer(env, customerId) {
  if (typeof customerId !== 'string' || !CUSTOMER.test(customerId)) return;
  let subs = await subscriptionsOf(env, customerId);
  const sub = subs.find(s => ACTIVE.includes(s.status)) ?? subs.find(s => s.status === 'past_due') ?? subs[0] ?? null;
  // One subscription per account. A second one, from two checkouts opened at once, is ended here.
  for (const extra of subs.filter(s => s !== sub && stillBilling(s))) { await cancelNow(env, extra.id); extra.status = 'canceled'; }

  let user = await env.DB.prepare('SELECT id FROM users WHERE stripe_customer_id = ?1').bind(customerId).first();
  if (!user) {
    // The subscription carries the account ID this Worker gave Stripe when checkout began.
    const userId = subs.map(s => s.metadata?.user_id).find(id => typeof id === 'string');
    if (!userId) return;
    await env.DB.prepare('UPDATE users SET stripe_customer_id = ?1 WHERE id = ?2 AND stripe_customer_id IS NULL').bind(customerId, userId).run();
    user = await env.DB.prepare('SELECT id FROM users WHERE stripe_customer_id = ?1').bind(customerId).first();
    if (!user) {
      // Started on this site, but the account is gone or belongs to another customer: stop the billing.
      for (const s of subs.filter(stillBilling)) await cancelNow(env, s.id);
      return;
    }
  }
  const seconds = name => { const v = sub?.[name] ?? sub?.items?.data?.[0]?.[name]; return Number.isFinite(v) ? v * 1000 : null; };
  // A cancellation is scheduled either way: older API versions set the flag, newer ones set a date.
  const ending = Boolean(sub?.cancel_at_period_end || Number.isFinite(sub?.cancel_at));
  const paid = sub && ACTIVE.includes(sub.status) ? 1 : 0;
  await env.DB.prepare(`
    UPDATE users SET stripe_subscription_id = ?2, sub_status = ?3, period_start = ?4, period_end = ?5, cancel_at_period_end = ?6, sub_live = ?8,
      tier = CASE WHEN tier = 'special' THEN 'special' WHEN ?7 = 1 THEN 'paid' ELSE 'free' END
    WHERE id = ?1`).bind(user.id, sub?.id ?? null, sub?.status ?? null, seconds('current_period_start'), ending ? seconds('cancel_at') ?? seconds('current_period_end') : seconds('current_period_end'), ending ? 1 : 0, paid, liveMode(env) ? 1 : 0).run();
  return sub;
}

/**
 * A refund or dispute takes back the money, so it takes back the funding and the access too.
 * Safe to run twice for the same charge: the payment is marked once, the rest only repeats.
 */
async function reverse(env, customerId, chargeId, invoiceId) {
  if (typeof customerId !== 'string' || !CUSTOMER.test(customerId) || typeof chargeId !== 'string') return;
  const target = typeof invoiceId === 'string'
    ? 'invoice_id = ?3'
    : 'invoice_id = (SELECT invoice_id FROM payments WHERE customer_id = ?1 AND refunded = 0 ORDER BY paid_at DESC LIMIT 1)';
  await env.DB.prepare(`UPDATE payments SET refunded = 1, reversed_by = ?2 WHERE customer_id = ?1 AND refunded = 0 AND ${target} AND NOT EXISTS (SELECT 1 FROM payments WHERE reversed_by = ?2)`)
    .bind(customerId, chargeId.slice(0, 100), ...(typeof invoiceId === 'string' ? [invoiceId] : [])).run();
  await cancelAllFor(env, customerId);
  await syncCustomer(env, customerId);
}

async function handle(env, event) {
  const o = event.data?.object ?? {};
  switch (event.type) {
    case 'checkout.session.completed':
      if (typeof o.client_reference_id === 'string' && typeof o.customer === 'string') {
        await env.DB.prepare('UPDATE users SET stripe_customer_id = ?1 WHERE id = ?2 AND stripe_customer_id IS NULL').bind(o.customer, o.client_reference_id).run();
      }
      return syncCustomer(env, o.customer);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'invoice.payment_failed':
      return syncCustomer(env, o.customer);
    case 'invoice.paid':
      if (typeof o.id === 'string' && typeof o.customer === 'string' && o.amount_paid > 0) {
        await env.DB.prepare('INSERT OR IGNORE INTO payments (invoice_id, customer_id, funded_micro, paid_at, livemode) VALUES (?1, ?2, ?3, ?4, ?5)').bind(o.id, o.customer, LIMITS.plan.fundedMicroPerPayment, Date.now(), liveMode(env) ? 1 : 0).run();
      }
      return syncCustomer(env, o.customer);
    case 'charge.refunded':
      return o.refunded === true ? reverse(env, o.customer, o.id, o.invoice) : undefined;
    case 'charge.dispute.created': {
      if (typeof o.charge !== 'string' || !/^(ch|py)_[A-Za-z0-9]{1,64}$/.test(o.charge)) return;
      const charge = await stripe(env, 'GET', `/charges/${o.charge}`);
      return reverse(env, charge.customer, o.charge, charge.invoice);
    }
    default:
  }
}

async function signatureOf(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
  return [...mac].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Stripe's messages. Anything without a valid, recent signature is refused before it is read. */
export async function webhook(request, env) {
  if (!billingConfigured(env)) throw new HttpError(404, 'not_found');
  if (+(request.headers.get('content-length') ?? 0) > 512 * 1024) throw new HttpError(413, 'too_large');
  const body = await request.text();
  if (body.length > 512 * 1024) throw new HttpError(413, 'too_large');

  const parts = (request.headers.get('stripe-signature') ?? '').split(',').map(p => p.trim().split('='));
  const stamp = parts.find(([k]) => k === 't')?.[1] ?? '';
  const given = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!/^\d{1,12}$/.test(stamp) || !given.length || Math.abs(Date.now() / 1000 - +stamp) > 300) throw new HttpError(400, 'bad_signature');
  const expected = await signatureOf(env.STRIPE_WEBHOOK_SECRET, `${stamp}.${body}`);
  if (!given.some(v => sameText(v, expected))) throw new HttpError(400, 'bad_signature');

  let event;
  try { event = JSON.parse(body); } catch { throw new HttpError(400, 'bad_json'); }
  if (typeof event?.id !== 'string' || event.id.length > 255 || typeof event.type !== 'string') throw new HttpError(400, 'bad_event');
  // A test-mode event must never change a live site, nor the reverse.
  if (event.livemode !== liveMode(env)) return json({ ok: true, ignored: 'mode' });

  // An event is recorded only once it has been handled, so one that fails is always handled on
  // Stripe's retry. Handling is safe to repeat, which covers two deliveries arriving together.
  if (await env.DB.prepare('SELECT 1 FROM stripe_events WHERE id = ?1').bind(event.id).first()) return json({ ok: true, duplicate: true });
  try {
    await handle(env, event);
  } catch (err) {
    console.warn(`webhook ${event.type.slice(0, 60)} failed: ${err instanceof HttpError ? err.code : err?.name ?? 'error'}`);
    throw new HttpError(500, 'try_again');
  }
  await env.DB.prepare('INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?1, ?2, ?3)').bind(event.id, event.type.slice(0, 100), Date.now()).run();
  return json({ ok: true });
}
