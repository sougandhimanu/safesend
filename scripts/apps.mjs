// Manage partner apps on a running SafeSend server (needs ADMIN_TOKEN in .env).
//   npm run apps -- create "Acme Chat"     new app: prints its keys once
//   npm run apps -- list                   apps and their last-30-day usage
//   npm run apps -- rotate app_…           new secret key (the old one stops working)
//   npm run apps -- delete app_…
// SAFESEND_URL picks the server (default http://localhost:<PORT or 8787>).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* use the shell's environment */ }
const base = (process.env.SAFESEND_URL || `http://localhost:${process.env.PORT || 8787}`).replace(/\/$/, '');
const token = process.env.ADMIN_TOKEN;
if (!token) { console.error('Set ADMIN_TOKEN in .env (and restart the server) first.'); process.exit(1); }

const [cmd, arg] = process.argv.slice(2);
const call = async (p, method = 'GET', body) => {
  let r;
  try {
    r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  } catch { console.error(`Can't reach ${base}. Is the server running (npm start)?`); process.exit(1); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(`Error ${r.status}: ${data.error ?? 'unknown'}`); process.exit(1); }
  return data;
};

if (cmd === 'create' && arg) {
  const { app, secretKey, webhookSecret } = await call('/v1/admin/apps', 'POST', { name: arg });
  console.log(`Created ${app.name} (${app.id}). Give these to the company. The secret key is shown only once.\n`);
  console.log(`  Secret key (their server only):    ${secretKey}`);
  console.log(`  Publishable key (app / web page):  ${app.publishableKey}`);
  console.log(`  Webhook signing secret:            ${webhookSecret}\n`);
  console.log(`Starts with "${app.settings.sensitivity}" sensitivity. They can change it at ${base}/review.html (sign in with the secret key).`);
} else if (cmd === 'list') {
  const { apps } = await call('/v1/admin/apps');
  if (!apps.length) console.log('No apps yet. Create one: npm run apps -- create "App name"');
  for (const a of apps) console.log(`${a.id}  ${a.name.padEnd(24)} ${a.settings.sensitivity.padEnd(8)} 30 days: ${a.totals.sends} sends, ${a.totals.blocked} blocked, ${a.totals.requests} API calls`);
} else if (cmd === 'rotate' && arg) {
  const { app, secretKey } = await call(`/v1/admin/apps/${arg}/rotate`, 'POST', {});
  console.log(`New secret key for ${app.name}: ${secretKey}\nThe old key no longer works.`);
} else if (cmd === 'delete' && arg) {
  await call(`/v1/admin/apps/${arg}`, 'DELETE');
  console.log(`Deleted ${arg}.`);
} else {
  console.log('Usage: npm run apps -- create "App name" | list | rotate <app id> | delete <app id>');
}
