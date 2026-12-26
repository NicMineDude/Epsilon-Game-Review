// Sign-in and the account panel. Accounts exist only on the hosted site; signed-out visitors
// and people running the site on their own computer never need any of this.
const $ = id => document.getElementById(id);
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(c => c != null && c !== false));
  return node;
}
const btn = (label, onClick, cls = '') => el('button', { type: 'button', className: cls, onclick: onClick }, label);

/** `me` is the server's description of this visitor, or null where there is no account service. */
export const account = { me: null, onChange: () => {} };
/** True when this account can ask for written explanations right now. */
export const canAskForWritten = () => Boolean(account.me?.signedIn && account.me.explanations?.enabled);

export async function loadAccount() {
  try {
    const res = await fetch('/api/me', { headers: { accept: 'application/json' } });
    const me = res.ok ? await res.json() : null;
    account.me = me && typeof me.signedIn === 'boolean' ? me : null;
  } catch {
    account.me = null;
  }
  render();
  return account.me;
}

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(account.me?.csrf ? { 'x-csrf-token': account.me.csrf } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

/** Asks the server for a written explanation. Returns null when this account does not get one. */
export async function askForWritten(body) {
  const { status, data } = await post('/api/explain', body);
  if (status === 401 || status === 403) { await loadAccount(); return null; }
  if (status !== 200 || !data) throw new Error(`status ${status}`);
  if (data.quota && account.me?.explanations) { Object.assign(account.me.explanations, data.quota); render(); }
  return data;
}

// ------------------------------------------------------------------ panel

let open = false, message = '', confirming = false, widget = null;
const day = ms => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

/** Sends the browser to one of Stripe's own pages. Card details are only ever typed there. */
async function goToStripe(path, host) {
  message = '';
  const { status, data } = await post(path);
  if (status === 200 && typeof data?.url === 'string' && data.url.startsWith(`https://${host}/`)) { location.href = data.url; return; }
  message = status === 429 ? 'Too many attempts. Wait a minute and try again.' : 'The payment page could not be opened. Try again.';
  render();
}

function planLines(me) {
  const x = me.explanations, sub = me.subscription, b = me.billing;
  const manage = () => btn('Manage or cancel subscription', () => goToStripe('/api/billing/portal', 'billing.stripe.com'));
  if (me.tier === 'paid' && x) {
    const left = `${Math.max(0, x.dayLimit - x.dayUsed)} left today, ${Math.max(0, x.monthLimit - x.monthUsed)} left in this billing period`;
    const when = !sub?.periodEnd ? '' : sub.cancelAtPeriodEnd ? `Your subscription ends on ${day(sub.periodEnd)} and will not renew.` : `Renews on ${day(sub.periodEnd)} at ${b.price}.`;
    return [
      el('p', { className: 'muted' }, x.enabled ? `Written explanations: ${left}.` : 'Written explanations are switched off at the moment.'),
      when && el('p', { className: 'muted' }, when),
      el('p', {}, manage()),
    ];
  }
  if (x) {
    return [el('p', { className: 'muted' }, x.enabled
      ? `Written explanations: ${Math.max(0, x.dayLimit - x.dayUsed)} left today, ${Math.max(0, x.monthLimit - x.monthUsed)} left this month.`
      : 'Written explanations are switched off at the moment.')];
  }
  if (sub?.status === 'past_due') {
    return [el('p', { className: 'note' }, 'Your last payment did not go through, so written explanations are paused. Update your card to bring them back.'), el('p', {}, manage())];
  }
  const lines = [el('p', { className: 'muted' }, 'Your account uses the built-in explanations.')];
  if (b?.available) {
    lines.push(
      el('p', {}, `Written explanations: ${b.price} for ${b.perPeriod} explanations per billing period, up to ${b.perDay} a day. Cancel at any time.`),
      b.testMode && el('p', { className: 'note' }, 'Payments are in test mode. No real money is taken.'),
      el('p', {}, btn('Subscribe', () => goToStripe('/api/billing/checkout', 'checkout.stripe.com'))),
      el('p', { className: 'muted' }, el('a', { href: 'terms.html' }, 'Terms and refunds'), ' · ', el('a', { href: 'privacy.html' }, 'Privacy')),
    );
  }
  return lines;
}

function loadTurnstile() {
  return new Promise((resolve, reject) => {
    if (window.turnstile) return resolve(window.turnstile);
    // Loaded only when someone chooses to sign in, so other visitors never contact a third party.
    const s = el('script', { src: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', async: true });
    s.onload = () => resolve(window.turnstile);
    s.onerror = () => reject(new Error('blocked'));
    document.head.append(s);
  });
}

async function beginSignIn(slot) {
  try {
    const turnstile = await loadTurnstile();
    widget = turnstile.render(slot, {
      sitekey: account.me.turnstileSiteKey,
      theme: 'dark',
      callback: async token => {
        const { status, data } = await post('/api/auth/start', { turnstile: token });
        if (status === 200 && data?.url) { location.href = data.url; return; }
        message = status === 429 ? 'Too many attempts. Wait a minute and try again.' : 'Sign-in could not be started. Try again.';
        render();
      },
      'error-callback': () => { message = 'The check that you are human did not load. Try again.'; render(); },
    });
  } catch {
    message = 'The sign-in check was blocked by the browser or the network.';
    render();
  }
}

function panelFor(me) {
  if (!me.signedIn) {
    const intro = [
      el('p', {}, 'Sign in with Google. The site keeps your Google account ID and email address, and nothing else.'),
      el('p', { className: 'muted' }, 'Analysis works the same without an account. Signing in matters only if your account includes written explanations.'),
    ];
    // After a failure the check is not started again by itself, or it would loop.
    if (message) return [...intro, el('p', { className: 'note' }, message), btn('Try again', () => { message = ''; render(); })];
    const slot = el('div', { className: 'turnstile-slot' });
    queueMicrotask(() => beginSignIn(slot));
    return [...intro, slot];
  }
  const subscribed = me.subscription && me.subscription.status !== 'canceled';
  return [
    el('p', { className: 'account-email' }, me.email),
    ...planLines(me),
    message && el('p', { className: 'note' }, message),
    confirming
      ? el('p', {}, subscribed ? 'Delete your account and everything stored about you? This also cancels your subscription now, with no refund for the time left. ' : 'Delete your account and everything stored about you? ',
        btn('Yes, delete it', async () => { const r = await post('/api/account/delete'); confirming = false; message = r.status === 200 ? '' : 'The account could not be deleted. Try again.'; open = r.status !== 200; await loadAccount(); account.onChange(); }, 'text-button'), ' ',
        btn('Cancel', () => { confirming = false; render(); }, 'text-button'))
      : el('p', {},
        btn('Sign out', async () => { await post('/api/auth/signout'); open = false; await loadAccount(); account.onChange(); }, 'text-button'), ' ',
        btn('Delete account', () => { confirming = true; render(); }, 'text-button')),
  ];
}

function render() {
  const box = $('account'), me = account.me;
  if (!box) return;
  box.hidden = !me || (!me.signedIn && !me.signInAvailable);
  if (box.hidden) return;
  const button = $('account-button'), panel = $('account-panel');
  button.textContent = me.signedIn ? 'Account' : 'Sign in';
  button.setAttribute('aria-expanded', String(open));
  panel.hidden = !open;
  if (widget !== null && window.turnstile) { try { window.turnstile.remove(widget); } catch { /* already gone */ } widget = null; }
  panel.replaceChildren(...(open ? panelFor(me).filter(Boolean) : []));
}

export function initAccount() {
  $('account-button').onclick = () => { open = !open; confirming = false; if (!open) message = ''; render(); };
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && open) { open = false; render(); } });
  document.addEventListener('click', e => { if (open && !e.composedPath().includes($('account'))) { open = false; render(); } });
  if (new URLSearchParams(location.search).get('signin') === 'failed') {
    message = 'Sign-in did not complete. Try again.';
    open = true;
    history.replaceState(null, '', location.pathname);
  }
  const paidFor = new URLSearchParams(location.search).get('checkout');
  if (paidFor) {
    history.replaceState(null, '', location.pathname);
    open = true;
    if (paidFor === 'done') {
      // Coming back from Stripe grants nothing. Access appears when Stripe confirms the payment to the server.
      message = 'Thank you. Your payment is being confirmed; written explanations appear here within a minute.';
      let tries = 0;
      const timer = setInterval(async () => {
        const me = await loadAccount();
        if (me?.tier === 'paid') { message = ''; render(); account.onChange(); }
        if (me?.tier === 'paid' || ++tries >= 15) clearInterval(timer);
      }, 4000);
    } else {
      message = 'Checkout was cancelled. Nothing was charged.';
    }
  }
  return loadAccount();
}
