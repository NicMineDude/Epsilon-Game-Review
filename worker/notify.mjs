// Emails the owner when a spending pool passes a warning level. Sent through Mailgun.
import { newWarnings } from './limits.mjs';

const usd = micro => `$${(micro / 1e6).toFixed(2)}`;

export async function warnIfDue(env, pool, month) {
  const { due, spentMicro, capMicro } = await newWarnings(env, pool, month);
  if (!due.length) return;
  const level = Math.max(...due);
  console.log(`budget warning: ${pool} pool passed ${level}% in ${month}`);
  if (!env.MAILGUN_API_KEY || !env.MAILGUN_DOMAIN || !env.ALERT_EMAIL) return;
  const form = new URLSearchParams({
    from: `Epsilon Game Review <alerts@${env.MAILGUN_DOMAIN}>`,
    to: env.ALERT_EMAIL,
    subject: `Epsilon: ${pool} explanations have used ${level}% of this month's budget`,
    text: `The ${pool} pool has spent ${usd(spentMicro)} of its ${usd(capMicro)} limit for ${month}.\n\nWritten explanations for this pool stop when the limit is reached. To stop them now, run: npm run admin -- claude off`,
  });
  try {
    const res = await fetch(`${env.MAILGUN_BASE || 'https://api.mailgun.net'}/v3/${env.MAILGUN_DOMAIN}/messages`, {
      method: 'POST',
      headers: { authorization: `Basic ${btoa(`api:${env.MAILGUN_API_KEY}`)}` },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.warn(`budget warning email failed with status ${res.status}`);
  } catch {
    console.warn('budget warning email could not be sent');
  }
}
