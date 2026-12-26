// Small helpers shared by the API routes.
export class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const API_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};

export function json(body, status = 200, headers = []) {
  const h = new Headers(API_HEADERS);
  for (const [k, v] of headers) h.append(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function redirect(location, headers = []) {
  const h = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  for (const [k, v] of headers) h.append(k, v);
  return new Response(null, { status: 302, headers: h });
}

export function cookies(request) {
  const out = {};
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** A cookie only this exact host can read back, never sent over plain HTTP and hidden from scripts. */
export const setCookie = (name, value, { maxAge, sameSite }) =>
  ['set-cookie', `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}`];

/** Requests that change something must come from our own pages. */
export function requireSameOrigin(request, env) {
  if (request.headers.get('origin') !== env.APP_ORIGIN) throw new HttpError(403, 'forbidden');
}

/** Reads a JSON body, refusing anything over the limit before it is parsed. */
export async function readJson(request, limit) {
  if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) throw new HttpError(415, 'json_only');
  if (+(request.headers.get('content-length') ?? 0) > limit) throw new HttpError(413, 'too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, 'bad_request');
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new HttpError(413, 'too_large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new HttpError(400, 'bad_json'); }
}

const b64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
export const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Compares two strings without stopping at the first difference. */
export function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Whether payments are real. Anything recorded in the other mode is ignored. */
export const liveMode = env => env.STRIPE_MODE === 'live';

export const clientIp = request => request.headers.get('cf-connecting-ip') ?? 'unknown';
