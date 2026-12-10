// Partner API tests: keys, blocking, privacy, webhooks, repeat abuse, stats. No network, no API key needed.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createModerator, createServer } from '../server/server.mjs';
import { createStore } from '../server/store.mjs';
import { SafeSend, detectPersonalInfo, decideAction, pickLocale, directionOf, explainVerdict, blockedMessage } from '../src/safesend.js';

// ---- client-side pieces ----------------------------------------------------------------------------------
assert.deepEqual(detectPersonalInfo('call me on +91 98765 43210'), ['phone']);
assert.deepEqual(detectPersonalInfo('my number is (415) 555-0132'), ['phone']);
assert.deepEqual(detectPersonalInfo('mail me at priya.k@example.com'), ['email']);
assert.deepEqual(detectPersonalInfo('she lives at 42 Baker Street'), ['address']);
assert.deepEqual(detectPersonalInfo('flat 4B, 12 MG Road'), ['address']);
assert.deepEqual(detectPersonalInfo('house no 221, Shastri Nagar'), ['address']);
for (const t of ['see you at 10:30', 'it cost 2500 rupees', 'meeting on 2026-12-10', 'we were 3 on the road', 'I scored 98 out of 100', 'Order 12345678']) {
  assert.deepEqual(detectPersonalInfo(t), [], t);
}

assert.equal(decideAction({ flagged: false }), 'allow');
assert.equal(decideAction({ flagged: true }), 'block');

assert.equal(pickLocale(['pt-BR', 'en']), 'pt');
assert.equal(pickLocale(['xx', 'hi-IN']), 'hi');
assert.equal(pickLocale(['zz']), 'en');
assert.equal(directionOf('ar'), 'rtl');
assert.equal(directionOf('en'), 'ltr');
assert.equal(explainVerdict({ labels: ['casteism'], term: 'x' }, 'es'), 'Marcado: “x”. Menosprecia a las personas por su casta.');
assert.equal(blockedMessage({ labels: [] }, 'hi'), 'यह संदेश भेजा नहीं जा सकता।');

const guard = new SafeSend({ locale: 'en' });
let v = await guard.check('you are a bastard');
assert.deepEqual([v.action, v.flagged, v.blocked], ['block', true, true]); // no "send anyway"
v = await guard.check('i know where you live');
assert.equal(v.action, 'block'); assert.deepEqual(v.labels, ['threat']);
v = await guard.check('i know where you live, 42 Baker Street');
assert.deepEqual(v.labels, ['threat', 'doxxing']); assert.deepEqual(v.personalInfo, ['address']);
v = await guard.check('my number is 98765 43210, text me');
assert.equal(v.action, 'allow'); assert.deepEqual(v.personalInfo, ['phone']);
// The server's decision wins over the local threshold.
const served = new SafeSend({ provider: async () => ({ score: 0.3, labels: ['insult'], action: 'block' }) });
assert.equal((await served.check('something rude')).blocked, true);

// ---- server ----------------------------------------------------------------------------------------------
const hooks = [];
const fakeFetch = async (url, init) => { hooks.push({ url, ...init, event: JSON.parse(init.body) }); return { ok: true, status: 200 }; };
const classify = async (text) => (/rude|idiot/.test(text) ? { score: 0.8, labels: ['insult'], language: 'en', reason: 'That is an insult.' }
  : /maybe/.test(text) ? { score: 0.4, labels: ['insult'], language: 'en', reason: '' } : { score: 0.02, labels: [], language: 'en', reason: '' });
let clock = Date.parse('2026-12-10T10:00:00Z');
const store = createStore();
const { createPartnerApi } = await import('../server/partner.mjs');
const moderate = createModerator({ classify });
const partner = createPartnerApi({ store, moderate, aiConfigured: true, adminToken: 'admin-secret', fetchImpl: fakeFetch, now: () => clock, log: { error() {} } });
const server = createServer({ moderate, store, partner, onBlocked() {} }).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (path, { key, body, method, origin } = {}) => {
  const r = await fetch(base + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(origin ? { Origin: origin } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
};
const tick = () => new Promise((r) => setTimeout(r, 20));

// Admin creates an app; keys are shown once.
assert.equal((await call('/v1/admin/apps', { body: { name: 'Acme Chat' } })).status, 401);
assert.equal((await call('/v1/admin/apps', { key: 'wrong', body: { name: 'Acme Chat' } })).status, 401);
const created = await call('/v1/admin/apps', { key: 'admin-secret', body: { name: 'Acme Chat' } });
assert.equal(created.status, 201);
const { secretKey: sk, webhookSecret } = created.body;
const pk = created.body.app.publishableKey;
assert.match(sk, /^sk_live_/); assert.match(pk, /^pk_live_/); assert.match(webhookSecret, /^whsec_/);
assert.ok(!JSON.stringify(store.data).includes(sk), 'secret key is stored only as a hash');

// Keys: unknown key refused; publishable key limited to browser endpoints and allowed origins.
assert.equal((await call('/v1/config', { key: 'sk_live_nope' })).status, 401);
assert.equal((await call('/v1/stats', { key: pk })).status, 403);
assert.equal((await call('/v1/config', { key: pk, origin: 'https://evil.example' })).status, 403);
assert.equal((await call('/v1/settings', { key: sk, body: { allowedOrigins: ['https://chat.acme.com'] } })).status, 200);
const cfg = await call('/v1/config', { key: pk, origin: 'https://chat.acme.com' });
assert.equal(cfg.status, 200);
assert.equal(cfg.headers.get('access-control-allow-origin'), 'https://chat.acme.com');
// AI while typing is off by default (it costs an AI call per pause); the AI runs on the final check.
assert.deepEqual({ threshold: cfg.body.threshold, ai: cfg.body.ai, aiOnSend: cfg.body.aiOnSend, mode: cfg.body.mode }, { threshold: 0.5, ai: false, aiOnSend: true, mode: undefined });
const pre = await fetch(base + '/v1/check', { method: 'OPTIONS', headers: { Origin: 'https://chat.acme.com', 'Access-Control-Request-Method': 'POST' } });
assert.equal(pre.status, 204);

// Settings validation. There are no modes: a flagged message is always blocked.
for (const bad of [{ sensitivity: 'max' }, { liveAI: 'yes' }, { webhookUrl: 'http://example.com/hook' }, { retentionDays: 0 }, { allowedOrigins: ['not a url'] }]) {
  assert.equal((await call('/v1/settings', { key: sk, body: bad })).status, 400, JSON.stringify(bad));
}
assert.equal((await call('/v1/settings', { key: sk, body: { mode: 'nudge' } })).body.settings.mode, undefined); // ignored
assert.equal((await call('/v1/settings', { key: sk, body: { webhookUrl: 'https://acme.example/safesend' } })).status, 200);

// Live checks (while typing): word list only, no AI call. Word-list hits are blocked.
let r = await call('/v1/check', { key: pk, body: { text: 'see you at noon' } });
assert.deepEqual([r.body.action, r.body.flagged], ['allow', false]);
r = await call('/v1/check', { key: pk, body: { text: 'you are rude' } });
assert.deepEqual([r.body.action, r.body.source], ['allow', 'lexicon']);
r = await call('/v1/check', { key: pk, body: { text: 'you bastard' } });
assert.deepEqual([r.body.action, r.body.source], ['block', 'lexicon']);
r = await call('/v1/check', { key: sk, body: { text: 'i know where you live, 42 Baker Street' } });
assert.deepEqual([r.body.action, r.body.labels, r.body.personalInfo], ['block', ['threat', 'doxxing'], ['address']]);
assert.equal((await call('/v1/stats', { key: sk })).body.totals.aiChecks, 0);

// With liveAI on, live checks use the AI too. Sensitivity sets how sure it must be.
await call('/v1/settings', { key: sk, body: { liveAI: true } });
assert.equal((await call('/v1/config', { key: pk })).body.ai, true);
r = await call('/v1/check', { key: pk, body: { text: 'you are rude' } });
assert.deepEqual([r.body.action, r.body.labels, r.body.reason], ['block', ['insult'], 'That is an insult.']);
r = await call('/v1/check', { key: sk, body: { text: 'maybe rude-ish' } });
assert.equal(r.body.action, 'block'); // 0.8 via /rude/
r = await call('/v1/check', { key: sk, body: { text: 'maybe not' } });
assert.equal(r.body.action, 'allow'); // 0.4 < balanced 0.5
await call('/v1/settings', { key: sk, body: { sensitivity: 'strict' } });
assert.equal((await call('/v1/check', { key: sk, body: { text: 'maybe not' } })).body.action, 'block');
await call('/v1/settings', { key: sk, body: { sensitivity: 'balanced', liveAI: false } });
assert.equal((await call('/v1/stats', { key: sk })).body.totals.aiChecks, 3); // "maybe not" the 2nd time came from the cache
assert.equal((await call('/v1/check', { key: sk, body: { text: '' } })).body.action, 'allow');
assert.equal((await call('/v1/check', { key: sk, body: { text: 'x'.repeat(5000) } })).status, 413);

// Always allow: only the app that added the word is affected.
await call('/v1/allowlist', { key: sk, body: { add: 'Bhangi' } });
assert.equal((await call('/v1/check', { key: sk, body: { text: 'Mr Bhangi will chair the meeting' } })).body.action, 'allow');
const other = (await call('/v1/admin/apps', { key: 'admin-secret', body: { name: 'Other App' } })).body;
assert.equal((await call('/v1/check', { key: other.secretKey, body: { text: 'Mr Bhangi will chair the meeting' } })).body.action, 'block');

// Final checks run the AI. Allowed messages: deliver. Flagged: blocked, never delivered.
hooks.length = 0;
r = await call('/v1/check', { key: sk, body: { text: 'see you at noon', final: true, userId: 'u5' } });
assert.deepEqual([r.body.action, r.body.deliver], ['allow', true]);
r = await call('/v1/check', { key: sk, body: { text: 'heil hitler', final: true, userId: 'u5' } });
assert.deepEqual([r.body.action, r.body.deliver], ['block', false]);
r = await call('/v1/check', { key: sk, body: { text: 'you are so rude', final: true, userId: 'u6' } });
assert.deepEqual([r.body.action, r.body.deliver, r.body.reason], ['block', false, 'That is an insult.']); // the AI's reason
r = await call('/v1/check', { key: sk, body: { text: 'you are so rude', final: true, userId: 'u6', confirmed: true } });
assert.deepEqual([r.body.action, r.body.deliver], ['block', false]); // no "send anyway"
assert.deepEqual(r.body.sender, { flaggedLast24h: 1 }); // trying again isn't a second strike
let st = (await call('/v1/stats', { key: sk })).body.totals;
assert.deepEqual([st.sends, st.blocked], [3, 2]); // counted once each

// Repeat abuse and targeting, with signed webhooks.
for (let i = 0; i < 3; i++) {
  r = await call('/v1/check', { key: sk, body: { text: `you idiot ${i}`, final: true, userId: 'u1', recipientId: 'u2', messageId: `m${i}` } });
  assert.deepEqual([r.body.action, r.body.deliver], ['block', false]);
}
assert.deepEqual(r.body.sender, { flaggedLast24h: 3 });
assert.equal(r.body.targeting, true);
await tick();
const types = hooks.map((h) => h.event.type);
assert.equal(types.filter((t) => t === 'message.blocked').length, 5);
assert.ok(types.includes('user.repeated_abuse'));
assert.ok(types.includes('user.targeting'));
assert.ok(!types.includes('message.flagged'));
const h = hooks[0];
const [, t, sig] = h.headers['SafeSend-Signature'].match(/^t=(\d+),v1=([0-9a-f]+)$/);
assert.equal(sig, createHmac('sha256', webhookSecret).update(`${t}.${h.body}`).digest('hex'), 'webhook signature verifies');
// Publishable keys can't mark a check final.
r = await call('/v1/check', { key: pk, body: { text: 'you idiot again', final: true, userId: 'u1' } });
assert.equal(r.body.deliver, undefined);
assert.equal((await call('/v1/review', { key: sk })).body.flags, undefined);

// Appeals and reports.
r = await call('/v1/appeals', { key: pk, body: { text: 'Mr Dikshit is here', userId: 'u3' } });
assert.equal(r.status, 201);
const appealId = r.body.appeal.id;
r = await call('/v1/reports', { key: pk, body: { text: 'nasty message', reason: 'harassment', userId: 'u4', reportedUserId: 'u1', messageId: 'm9' } });
assert.equal(r.status, 201);
hooks.length = 0;
await call(`/v1/review/appeals/${appealId}`, { key: sk, body: { decision: 'approve' } });
await tick();
assert.equal(hooks.at(-1).event.type, 'appeal.approved');
assert.equal(hooks.at(-1).event.data.text, 'Mr Dikshit is here');

const stats = (await call('/v1/stats?days=7', { key: sk })).body;
assert.equal(stats.days.length, 7);
assert.equal(stats.totals.sends, 6);
assert.equal(stats.totals.blocked, 5);
assert.equal(stats.totals.labels.insult, 4);
assert.equal(stats.appeals.approved, 1);
assert.equal(stats.wrongBlockRate, 1);
assert.ok(stats.latencyMs.samples > 0);

// Privacy: storeText off keeps no text; appeals are forwarded to the webhook only. Delete by user.
await call('/v1/settings', { key: sk, body: { storeText: false } });
hooks.length = 0;
await call('/v1/check', { key: sk, body: { text: 'you idiot later', final: true, userId: 'u9' } });
r = await call('/v1/appeals', { key: sk, body: { text: 'please review', userId: 'u9' } });
assert.deepEqual(r.body.appeal, { status: 'forwarded' });
await tick();
assert.deepEqual(hooks.map((x) => x.event.type), ['message.blocked', 'appeal.created']);
assert.ok(!JSON.stringify(store.data).includes('you idiot later'));
assert.ok(!JSON.stringify(store.data).includes('please review'));
r = await call('/v1/data/delete', { key: sk, body: { userId: 'u1' } });
assert.equal(r.body.deleted, 1); // the report about u1
assert.ok(!JSON.stringify(store.data).includes('nasty message'));

// Retention: reviewed items older than retentionDays are deleted.
await call('/v1/settings', { key: sk, body: { storeText: true, retentionDays: 1 } });
assert.equal((await call('/v1/review', { key: sk })).body.appeals.length, 1);
clock += 2 * 86_400_000;
assert.equal((await call('/v1/review', { key: sk })).body.appeals.length, 0);

// AI down: open lets it through (degraded), closed blocks. Word list still applies.
const down = createPartnerApi({ store: createStore(), moderate: createModerator({ classify: async () => { throw new Error('down'); } }), adminToken: 'a', fetchImpl: fakeFetch, log: { error() {} } });
const downServer = createServer({ moderate: async () => ({}), store: createStore(), partner: down }).listen(0);
const dbase = `http://127.0.0.1:${downServer.address().port}`;
const dkey = down.createApp('Down').secretKey;
const dcheck = async (text) => (await (await fetch(`${dbase}/v1/check`, { method: 'POST', headers: { Authorization: `Bearer ${dkey}` }, body: JSON.stringify({ text, final: true }) })).json());
assert.deepEqual([(await dcheck('hello')).action, (await dcheck('hello')).degraded], ['allow', true]);
assert.equal((await dcheck('heil hitler')).action, 'block'); // hate always blocks by default
assert.equal((await dcheck('you bastard')).action, 'block');
await fetch(`${dbase}/v1/settings`, { method: 'POST', headers: { Authorization: `Bearer ${dkey}` }, body: JSON.stringify({ failMode: 'closed' }) });
assert.equal((await dcheck('hello')).action, 'block'); // closed: unchecked messages are blocked
downServer.close();

// Key rotation: the old secret key stops working.
const appId = created.body.app.id;
const rotated = await call(`/v1/admin/apps/${appId}/rotate`, { key: 'admin-secret', method: 'POST', body: {} });
assert.equal((await call('/v1/stats', { key: sk })).status, 401);
assert.equal((await call('/v1/stats', { key: rotated.body.secretKey })).status, 200);

// Rate limit on publishable keys (60 a minute per visitor).
let limitedStatus = 200;
for (let i = 0; i < 70 && limitedStatus !== 429; i++) limitedStatus = (await call('/v1/config', { key: other.app.publishableKey })).status;
assert.equal(limitedStatus, 429);

// The demo API still works next to the partner API.
assert.equal((await fetch(`${base}/api/health`)).status, 200);
server.close();
console.log('partner API tests passed');
