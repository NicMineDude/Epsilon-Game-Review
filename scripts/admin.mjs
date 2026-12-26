#!/usr/bin/env node
// Owner commands, run from this folder with your Cloudflare login. There is no admin page.
//   npm run admin -- grant someone@example.com     give special status (works before they sign in)
//   npm run admin -- revoke someone@example.com    take it away
//   npm run admin -- list                          who has special status
//   npm run admin -- status                        this month's spending and the off switch
//   npm run admin -- claude off | on               stop or resume every Claude call at once
//   npm run admin -- tester add|remove <email>     who may subscribe while payments are in test mode
//   npm run admin -- tester list
// Add --local to act on the local development database instead of the live one.
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2).filter(a => a !== '--local');
const where = process.argv.includes('--local') ? '--local' : '--remote';
const [command, value, extra] = args;

function sql(statement) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'epsilon', where, '--json', '--command', statement], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(out)[0].results;
}
// Only a plain address ever reaches the SQL text, and quotes cannot appear in one.
function email(text) {
  const e = String(text ?? '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e) || e.length > 254) { console.error('That does not look like an email address.'); process.exit(1); }
  return e;
}
const usd = micro => `$${(micro / 1e6).toFixed(2)}`;
const month = new Date().toISOString().slice(0, 7);

switch (command) {
  case 'grant': {
    const e = email(value);
    sql(`INSERT OR IGNORE INTO grants (email, created_at) VALUES ('${e}', ${Date.now()}); UPDATE users SET tier = 'special' WHERE email = '${e}' AND tier = 'free';`);
    console.log(`${e} has special status. It applies now if they have an account, or when they first sign in.`);
    break;
  }
  case 'revoke': {
    const e = email(value);
    sql(`DELETE FROM grants WHERE email = '${e}'; UPDATE users SET tier = CASE WHEN sub_status IN ('active', 'trialing') THEN 'paid' ELSE 'free' END WHERE email = '${e}' AND tier = 'special';`);
    console.log(`${e} no longer has special status.`);
    // An account whose Google address has changed is not matched by email; it loses the status at its next sign-in.
    const left = sql("SELECT email FROM users WHERE tier = 'special' AND email NOT IN (SELECT email FROM grants)");
    if (left.length) console.log(`Still special without being on the list: ${left.map(r => r.email).join(', ')}. Run revoke on each.`);
    break;
  }
  case 'list': {
    const rows = sql("SELECT g.email, CASE WHEN u.id IS NULL THEN 'not signed in yet' ELSE u.tier END AS account FROM grants g LEFT JOIN users u ON u.email = g.email ORDER BY g.email");
    console.table(rows);
    break;
  }
  case 'status': {
    const [sw] = sql("SELECT value FROM settings WHERE key = 'claude'");
    console.log(`Claude calls: ${sw?.value === 'on' ? 'on' : 'OFF'}`);
    const rows = sql(`SELECT pool, COUNT(*) AS calls, COALESCE(SUM(cost_micro), 0) AS micro FROM calls WHERE month = '${month}' GROUP BY pool`);
    if (!rows.length) console.log(`No Claude calls in ${month}.`);
    for (const r of rows) console.log(`${r.pool}: ${r.calls} calls, ${usd(r.micro)} in ${month}`);
    const [stuck] = sql(`SELECT COUNT(*) AS n, COALESCE(SUM(cost_micro), 0) AS micro FROM calls WHERE state = 'reserved' AND created_at < ${Date.now() - 120_000}`);
    if (stuck.n) console.log(`${stuck.n} call(s) never finished and are counted at their worst-case cost (${usd(stuck.micro)}).`);
    const [paid] = sql("SELECT (SELECT COALESCE(SUM(funded_micro), 0) FROM payments WHERE refunded = 0) AS funded, (SELECT COALESCE(SUM(cost_micro), 0) FROM calls WHERE pool = 'paid') AS spent, (SELECT COUNT(*) FROM payments WHERE refunded = 0) AS invoices, (SELECT COUNT(*) FROM users WHERE sub_status IN ('active', 'trialing')) AS subs");
    console.log(`Subscriptions: ${paid.subs} active, ${paid.invoices} paid invoices. Paid pool: ${usd(paid.spent)} spent of ${usd(paid.funded)} funded, all time.`);
    const [users] = sql("SELECT COUNT(*) AS n, SUM(tier = 'special') AS special, SUM(tier = 'paid') AS paid FROM users");
    console.log(`Accounts: ${users.n} (${users.special ?? 0} special, ${users.paid ?? 0} paid)`);
    break;
  }
  case 'claude': {
    if (value !== 'on' && value !== 'off') { console.error('Use: claude on | claude off'); process.exit(1); }
    sql(`INSERT INTO settings (key, value) VALUES ('claude', '${value}') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
    console.log(`Claude calls are now ${value}. This takes effect on the next request.`);
    break;
  }
  case 'tester': {
    if (value === 'list') { const rows = sql('SELECT email FROM testers ORDER BY email'); console.log(rows.length ? rows.map(r => r.email).join('\n') : 'No testers.'); break; }
    if (value !== 'add' && value !== 'remove') { console.error('Use: tester add <email> | tester remove <email> | tester list'); process.exit(1); }
    const e = email(extra);
    sql(value === 'add' ? `INSERT OR IGNORE INTO testers (email) VALUES ('${e}')` : `DELETE FROM testers WHERE email = '${e}'`);
    console.log(value === 'add' ? `${e} may subscribe while payments are in test mode.` : `${e} is no longer a tester.`);
    break;
  }
  case 'clear-test-payments': {
    // Run once, just before payments are switched to live. Customers, subscriptions and payments made
    // in Stripe's test mode do not exist in live mode, so nothing of them may be left behind.
    const live = sql('SELECT (SELECT COUNT(*) FROM payments WHERE livemode = 1) + (SELECT COUNT(*) FROM users WHERE sub_live = 1) AS n')[0].n;
    if (live > 0) { console.error('Live payments or subscriptions already exist, so nothing was changed.'); process.exit(1); }
    const found = sql("SELECT (SELECT COUNT(*) FROM users WHERE stripe_customer_id IS NOT NULL) AS customers, (SELECT COUNT(*) FROM payments) AS payments, (SELECT COUNT(*) FROM stripe_events) AS events, (SELECT COUNT(*) FROM calls WHERE pool = 'paid') AS calls")[0];
    console.log(`Test data: ${found.customers} customer link(s), ${found.payments} payment(s), ${found.events} Stripe message(s), ${found.calls} explanation(s) charged to the paid pool.`);
    if (value !== '--yes') { console.log('Nothing was changed. Run again with --yes to clear it.'); break; }
    sql("UPDATE users SET tier = CASE WHEN tier = 'paid' THEN 'free' ELSE tier END, stripe_customer_id = NULL, stripe_subscription_id = NULL, sub_status = NULL, period_start = NULL, period_end = NULL, cancel_at_period_end = 0, sub_live = 0 WHERE stripe_customer_id IS NOT NULL OR tier = 'paid'");
    sql('DELETE FROM payments');
    sql('DELETE FROM stripe_events');
    // Test explanations were the owner's own, so they move to the owner's budget and stay on record.
    sql("UPDATE calls SET pool = 'special' WHERE pool = 'paid'");
    console.log('Cleared. Test explanations now count toward the special budget.');
    break;
  }
  default:
    console.log('Commands: grant <email> | revoke <email> | list | status | claude on|off | tester add|remove|list | clear-test-payments [--yes]   (add --local for the development database)');
}
