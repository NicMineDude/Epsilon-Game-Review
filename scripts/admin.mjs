#!/usr/bin/env node
// Owner commands, run from this folder with your Cloudflare login. There is no admin page.
//   npm run admin -- grant someone@example.com     give special status (works before they sign in)
//   npm run admin -- revoke someone@example.com    take it away
//   npm run admin -- list                          who has special status
//   npm run admin -- status                        this month's spending and the off switch
//   npm run admin -- claude off | on               stop or resume every Claude call at once
// Add --local to act on the local development database instead of the live one.
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2).filter(a => a !== '--local');
const where = process.argv.includes('--local') ? '--local' : '--remote';
const [command, value] = args;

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
    sql(`DELETE FROM grants WHERE email = '${e}'; UPDATE users SET tier = 'free' WHERE email = '${e}' AND tier = 'special';`);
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
  default:
    console.log('Commands: grant <email> | revoke <email> | list | status | claude on|off   (add --local for the development database)');
}
