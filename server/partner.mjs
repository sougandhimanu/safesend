// The partner API: how other companies add SafeSend to their own apps. Each company ("app") gets:
//   a secret key (sk_live_…)       for its servers: every endpoint. Never put it in an app or web page.
//   a publishable key (pk_live_…)  for its app or web page: live checks while typing, config, appeals and reports.
//   a webhook secret (whsec_…)     to verify the events SafeSend sends to its server.
// Its own settings (sensitivity, always-allow words, privacy), review queue and usage stats.
// A flagged message is blocked: there is no "send anyway". The sender sees why and can ask a moderator to review it.
//
// Endpoints (Authorization: Bearer <key>):
//   GET  /v1/config                      pk|sk  settings the browser client needs
//   POST /v1/check {text, final?, userId?, recipientId?, messageId?}   pk|sk
//        -> {action: allow|block, flagged, score, labels, reason, term?, support, personalInfo, ...}
//        Live checks (while typing) use the word list only, unless the app turns on liveAI: the AI check costs
//        money, so by default it runs once per message, on the final check.
//        final: true (secret key only) = "this message is about to be delivered": runs the AI check, adds
//        deliver (true/false), counts in stats, sends webhooks, and tracks repeat abuse by userId.
//   POST /v1/appeals {text, userId?, messageId?}              pk|sk  sender asks for a blocked message to be reviewed
//   POST /v1/reports {text, messageId?, reason, userId?, reportedUserId?}  pk|sk  someone reports a delivered message
//   GET  /v1/review, POST /v1/review/{appeals|reports}/:id {decision}  sk
//   GET  /v1/settings, POST /v1/settings {...}, POST /v1/allowlist {add|remove}  sk
//   GET  /v1/stats?days=30                                    sk
//   POST /v1/data/delete {userId} | {all: true}               sk  delete stored message text
//   /v1/admin/apps …                                          ADMIN_TOKEN: create apps and rotate keys
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { json, readJson, textOf } from './http-util.mjs';
import { LABELS } from './classifier.mjs';
import { decideAction } from '../src/policy.js';

export const SENSITIVITY = { relaxed: 0.7, balanced: 0.5, strict: 0.3 };
export const REPORT_REASONS = ['hate', 'harassment', 'threat', 'sexual', 'spam', 'other'];
const QUEUE_LIMIT = 5000;
const DAY = 86_400_000;

export const DEFAULT_SETTINGS = {
  sensitivity: 'balanced', // how sure the AI must be before it blocks: relaxed, balanced or strict
  allowlist: [],
  storeText: true,       // false: SafeSend never keeps message text; appeals and reports go to your webhook only
  retentionDays: 30,     // reviewed appeals and reports are deleted after this many days
  failMode: 'open',      // if the AI check is down: open = allow (word list still applies), closed = block
  webhookUrl: '',
  allowedOrigins: [],    // web pages allowed to use the publishable key, e.g. ["https://chat.example.com"]; "*" = any
  repeatThreshold: 3,    // flagged messages in 24 hours from one user before a user.repeated_abuse event
  liveAI: false,         // true: also run the AI check while people type (several AI calls per message, not one)
  rateLimitPerMinute: 600,
};

const COUNTERS = ['requests', 'checks', 'aiChecks', 'sends', 'blocked', 'degraded', 'personalInfo'];
const emptyDay = () => ({ ...Object.fromEntries(COUNTERS.map((k) => [k, 0])), labels: {} });
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const newKey = (prefix, bytes = 24) => `${prefix}${randomBytes(bytes).toString('base64url')}`;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** Public view of an app (no key hashes, no webhook secret). */
const publicApp = (app) => ({ id: app.id, name: app.name, createdAt: app.createdAt, publishableKey: app.publishableKey, settings: publicSettings(app) });
const publicSettings = (app) => ({ ...app.settings, webhookSecret: app.webhookSecret ? `${app.webhookSecret.slice(0, 10)}…` : '' });

function validateSettings(body, current) {
  const next = { ...current };
  const fail = (error) => ({ error });
  if ('sensitivity' in body) { if (!SENSITIVITY[body.sensitivity]) return fail(`sensitivity must be one of: ${Object.keys(SENSITIVITY).join(', ')}`); next.sensitivity = body.sensitivity; }
  if ('storeText' in body) { if (typeof body.storeText !== 'boolean') return fail('storeText must be true or false'); next.storeText = body.storeText; }
  if ('liveAI' in body) { if (typeof body.liveAI !== 'boolean') return fail('liveAI must be true or false'); next.liveAI = body.liveAI; }
  if ('retentionDays' in body) { const n = Number(body.retentionDays); if (!Number.isInteger(n) || n < 1 || n > 365) return fail('retentionDays must be a whole number from 1 to 365'); next.retentionDays = n; }
  if ('failMode' in body) { if (!['open', 'closed'].includes(body.failMode)) return fail('failMode must be open or closed'); next.failMode = body.failMode; }
  if ('repeatThreshold' in body) { const n = Number(body.repeatThreshold); if (!Number.isInteger(n) || n < 2 || n > 50) return fail('repeatThreshold must be a whole number from 2 to 50'); next.repeatThreshold = n; }
  if ('webhookUrl' in body) {
    const u = String(body.webhookUrl ?? '').trim();
    if (u) {
      let url;
      try { url = new URL(u); } catch { return fail('webhookUrl must be a URL'); }
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return fail('webhookUrl must use https (http is allowed only for localhost)');
    }
    next.webhookUrl = u;
  }
  if ('allowedOrigins' in body) {
    const list = body.allowedOrigins;
    if (!Array.isArray(list) || list.length > 20) return fail('allowedOrigins must be a list of up to 20 origins');
    const clean = [];
    for (const o of list) {
      if (o === '*') { clean.push('*'); continue; }
      try { const u = new URL(o); if (u.origin === 'null') throw 0; clean.push(u.origin); } catch { return fail(`not an origin: ${o} (use e.g. https://chat.example.com)`); }
    }
    next.allowedOrigins = [...new Set(clean)];
  }
  return { settings: next };
}

/**
 * Returns { handle(req, res, url) } for /v1/* requests.
 * moderate(text, {allow}) => {score, labels, source, term?, reason?, language?, support, personalInfo}
 */
export function createPartnerApi({
  store,
  moderate,
  aiConfigured = false,
  adminToken = '',
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  log = console,
  trustProxy = process.env.TRUST_PROXY === '1', // behind a proxy (nginx, a load balancer): use X-Forwarded-For
}) {
  const { data } = store;
  data.apps ??= [];
  // Known settings only: anything else saved by an earlier version (e.g. mode) is dropped.
  for (const app of data.apps) {
    app.settings = Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, app.settings?.[k] ?? DEFAULT_SETTINGS[k]]));
    delete app.flags;
  }
  const bySecret = () => new Map(data.apps.map((a) => [a.secretHash, a]));
  const byPublishable = () => new Map(data.apps.map((a) => [a.publishableKey, a]));
  let secretIndex = bySecret(), publishableIndex = byPublishable();
  const reindex = () => { secretIndex = bySecret(); publishableIndex = byPublishable(); };

  // In memory only (not saved): recent latencies, rate-limit windows, and repeat-abuse counters keyed by hashed ids.
  const latencies = new Map();   // appId -> number[] (last 1000)
  const windows = new Map();     // key -> {start, count}
  const strikes = new Map();     // key -> timestamps of flagged messages in the last 24 hours
  const seenFinal = new Map();   // hash of app + user + text -> time: a retried message isn't counted twice

  // ---- helpers -------------------------------------------------------------------------------------------
  const digest = (s) => createHash('sha256').update(String(s)).digest();
  const isAdmin = (req) => Boolean(adminToken) && timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${adminToken}`));

  function authenticate(req) {
    const m = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization ?? ''));
    if (!m) return null;
    if (m[1].startsWith('sk_')) { const app = secretIndex.get(sha(m[1])); return app && { app, kind: 'secret' }; }
    if (m[1].startsWith('pk_')) { const app = publishableIndex.get(m[1]); return app && { app, kind: 'publishable' }; }
    return null;
  }

  function limited(key, perMinute) {
    const t = now();
    let w = windows.get(key);
    if (!w || t - w.start >= 60_000) { w = { start: t, count: 0 }; windows.set(key, w); }
    if (windows.size > 50_000) for (const [k, v] of windows) if (t - v.start >= 60_000) windows.delete(k);
    return ++w.count > perMinute ? Math.ceil((w.start + 60_000 - t) / 1000) : 0;
  }

  function usage(app) {
    const day = dayOf(now());
    app.usage ??= {};
    app.usage[day] ??= emptyDay();
    const days = Object.keys(app.usage);
    if (days.length > 90) for (const d of days.sort().slice(0, days.length - 90)) delete app.usage[d];
    return app.usage[day];
  }

  function recordLatency(app, ms) {
    const list = latencies.get(app.id) ?? [];
    list.push(ms);
    if (list.length > 1000) list.shift();
    latencies.set(app.id, list);
  }

  // Counts flagged messages per key in a sliding 24-hour window; returns the count (including this one if add).
  function strike(key, add = true) {
    const t = now();
    const list = (strikes.get(key) ?? []).filter((x) => t - x < DAY);
    if (add) list.push(t);
    strikes.set(key, list);
    if (strikes.size > 100_000) for (const [k, v] of strikes) if (!v.some((x) => t - x < DAY)) strikes.delete(k);
    return list.length;
  }

  /** Signed webhook: header SafeSend-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">. */
  function emit(app, type, payload) {
    const url = app.settings.webhookUrl;
    if (!url) return Promise.resolve(false);
    const event = { id: newKey('evt_', 12), type, createdAt: new Date(now()).toISOString(), app: app.id, data: payload };
    const body = JSON.stringify(event);
    const t = Math.floor(now() / 1000);
    const signature = `t=${t},v1=${createHmac('sha256', app.webhookSecret).update(`${t}.${body}`).digest('hex')}`;
    const send = async (attempt) => {
      try {
        const r = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'SafeSend-Signature': signature, 'SafeSend-Event': type }, body, signal: AbortSignal.timeout(5000) });
        if (r.ok) return true;
        throw new Error(`status ${r.status}`);
      } catch (e) {
        if (attempt >= 3) { log.error?.(`webhook ${type} for ${app.id} failed: ${e.message}`); return false; }
        await new Promise((r) => setTimeout(r, 500 * 4 ** attempt));
        return send(attempt + 1);
      }
    };
    return send(0);
  }

  function enqueue(app, list, item) {
    app.nextId ??= 1;
    app[list] ??= [];
    const entry = { id: app.nextId++, ...item, at: new Date(now()).toISOString() };
    app[list].push(entry);
    if (app[list].length > QUEUE_LIMIT) app[list].shift();
    return entry;
  }

  // Deletes reviewed items past the retention period, and anything older than 90 days.
  function purge(app) {
    const t = now();
    const keep = (x) => {
      const age = t - Date.parse(x.reviewedAt ?? x.at);
      return age < 90 * DAY && !(x.reviewedAt && age > app.settings.retentionDays * DAY);
    };
    for (const list of ['appeals', 'reports']) if (app[list]) app[list] = app[list].filter(keep);
  }

  function createApp(name) {
    const secretKey = newKey('sk_live_');
    const app = {
      id: newKey('app_', 9), name, createdAt: new Date(now()).toISOString(),
      secretHash: sha(secretKey), publishableKey: newKey('pk_live_', 18), webhookSecret: newKey('whsec_'),
      settings: { ...DEFAULT_SETTINGS }, appeals: [], reports: [], usage: {}, nextId: 1,
    };
    data.apps.push(app);
    reindex();
    store.save();
    return { app: publicApp(app), secretKey, webhookSecret: app.webhookSecret };
  }

  // True the first time this user sends this text in 10 minutes; a retry is the same message.
  function firstFinal(app, userId, text) {
    const t = now();
    const key = sha(`${app.id}\u0000${userId ?? ''}\u0000${text}`);
    const fresh = !(t - (seenFinal.get(key) ?? -Infinity) < 10 * 60_000);
    seenFinal.set(key, t);
    if (seenFinal.size > 100_000) for (const [k, v] of seenFinal) if (t - v >= 10 * 60_000) seenFinal.delete(k);
    return fresh;
  }

  // ---- the check -----------------------------------------------------------------------------------------
  async function check(app, kind, body) {
    const t0 = performance.now();
    const day = usage(app);
    day.checks++;
    const final = kind === 'secret' && body.final === true;
    const text = String(body.text);
    // The AI check costs money: once per message, on the final check, unless the app wants it while typing too.
    const ai = final || app.settings.liveAI;
    let v, degraded = false, error;
    try {
      v = await moderate(text, { allow: app.settings.allowlist, ai });
      if (v.source === 'model' && !v.cached) day.aiChecks++;
    } catch (e) {
      // The word list ran first and found nothing, so only the AI check is missing.
      degraded = true; error = 'AI check unavailable';
      v = { score: app.settings.failMode === 'closed' ? 1 : 0, labels: [], source: 'unchecked', support: false, personalInfo: [] };
      day.degraded++;
      log.error?.(`AI check failed for ${app.id}: ${e.message}`);
    }
    const flagged = v.score >= SENSITIVITY[app.settings.sensitivity];
    const action = decideAction({ flagged, labels: v.labels }, app.settings);
    recordLatency(app, performance.now() - t0);
    const out = {
      action, flagged: action !== 'allow', score: v.score, labels: v.labels, source: v.source,
      ...(v.term ? { term: v.term } : {}), reason: flagged ? v.reason ?? '' : '', ...(v.language ? { language: v.language } : {}),
      support: Boolean(v.support), personalInfo: v.personalInfo ?? [],
      ...(degraded ? { degraded, error } : {}),
    };
    if (!final) return out;

    // The message is about to be delivered: only if it isn't blocked.
    out.deliver = action === 'allow';

    // Count each message once, even if the sender tries to send it again.
    const fresh = firstFinal(app, body.userId, text);
    if (fresh) {
      day.sends++;
      if (out.personalInfo.length) day.personalInfo++;
      if (out.flagged) {
        day.blocked++;
        for (const l of out.labels) day.labels[l] = (day.labels[l] ?? 0) + 1;
      }
    }

    const ids = { userId: body.userId ?? null, recipientId: body.recipientId ?? null, messageId: body.messageId ?? null, conversationId: body.conversationId ?? null };
    if (out.flagged && body.userId != null) {
      const sender = `${app.id}:${sha(body.userId)}`;
      const count = strike(sender, fresh);
      out.sender = { flaggedLast24h: count };
      if (fresh && count === app.settings.repeatThreshold) emit(app, 'user.repeated_abuse', { ...ids, flaggedLast24h: count, labels: out.labels });
      if (body.recipientId != null) {
        const pair = strike(`${sender}>${sha(body.recipientId)}`, fresh);
        out.targeting = pair >= 3;
        if (fresh && pair === 3) emit(app, 'user.targeting', { ...ids, flaggedLast24h: pair, labels: out.labels });
      }
    }
    if (action === 'block' && fresh) emit(app, 'message.blocked', { ...ids, text, labels: out.labels, score: out.score, source: out.source });
    if (out.support && fresh) emit(app, 'message.support', { ...ids, labels: out.labels });
    store.save();
    return out;
  }

  // ---- stats ---------------------------------------------------------------------------------------------
  function stats(app, days) {
    const t = now();
    const list = [];
    const totals = emptyDay();
    for (let i = days - 1; i >= 0; i--) {
      const date = dayOf(t - i * DAY);
      const d = { ...emptyDay(), ...app.usage?.[date] };
      list.push({ date, ...d });
      for (const k of Object.keys(totals)) if (k !== 'labels') totals[k] += d[k] ?? 0;
      for (const [l, n] of Object.entries(d.labels ?? {})) totals.labels[l] = (totals.labels[l] ?? 0) + n;
    }
    const lat = [...(latencies.get(app.id) ?? [])].sort((a, b) => a - b);
    const pct = (p) => (lat.length ? Math.round(lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]) : null);
    const count = (list, field, values) => Object.fromEntries(values.map((s) => [s, (app[list] ?? []).filter((x) => x[field] === s).length]));
    const appeals = count('appeals', 'status', ['pending', 'approved', 'rejected']);
    return {
      days: list, totals,
      latencyMs: { p50: pct(0.5), p95: pct(0.95), samples: lat.length },
      appeals, reports: count('reports', 'status', ['open', 'removed', 'dismissed']),
      // Share of reviewed appeals where moderators said the filter was wrong.
      wrongBlockRate: appeals.approved + appeals.rejected ? appeals.approved / (appeals.approved + appeals.rejected) : null,
    };
  }

  // ---- routing -------------------------------------------------------------------------------------------
  const BROWSER_PATHS = new Set(['/v1/config', '/v1/check', '/v1/appeals', '/v1/reports']);

  async function handle(req, res, url) {
    const origin = req.headers.origin;
    const browserPath = BROWSER_PATHS.has(url.pathname);
    // Preflight: allowed here; the real request is then checked against the app's allowed origins.
    if (req.method === 'OPTIONS') {
      if (!browserPath || !origin) return json(res, 404, { error: 'not found' });
      res.writeHead(204, { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600', Vary: 'Origin' });
      return res.end();
    }

    if (url.pathname.startsWith('/v1/admin/')) return admin(req, res, url);

    const auth = authenticate(req);
    if (!auth) return json(res, 401, { error: 'missing or unknown API key (Authorization: Bearer sk_… or pk_…)' });
    const { app, kind } = auth;

    // Publishable keys are for apps and web pages: only the browser endpoints, only from allowed origins.
    let cors = {};
    if (kind === 'publishable') {
      if (!browserPath) return json(res, 403, { error: 'this endpoint needs your secret key (sk_…), from your server' });
      if (origin) {
        const ok = app.settings.allowedOrigins.includes('*') || app.settings.allowedOrigins.includes(origin);
        if (!ok) return json(res, 403, { error: `origin ${origin} is not in this app's allowedOrigins` });
        cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
      }
    }
    const reply = (status, body) => json(res, status, body, cors);
    const ip = (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress;
    const wait = kind === 'secret' ? limited(`sk:${app.id}`, app.settings.rateLimitPerMinute) : limited(`pk:${app.id}:${ip}`, 60);
    if (wait) { res.setHeader('Retry-After', String(wait)); return reply(429, { error: 'rate limited', retryAfterSeconds: wait }); }
    usage(app).requests++;

    const p = url.pathname;
    if (p === '/v1/config' && req.method === 'GET') {
      const s = app.settings;
      // ai: whether the browser client should ask for AI checks while typing.
      return reply(200, { app: app.name, ai: aiConfigured && s.liveAI, aiOnSend: aiConfigured, sensitivity: s.sensitivity, threshold: SENSITIVITY[s.sensitivity], allowlist: s.allowlist });
    }

    if (p === '/v1/check' && req.method === 'POST') {
      const body = await readJson(req, res, cors); if (!body) return;
      const text = textOf(body, res, cors); if (typeof text !== 'string') return;
      if (!text.trim()) return reply(200, { action: 'allow', flagged: false, score: 0, labels: [], support: false, personalInfo: [] });
      return reply(200, await check(app, kind, { ...body, text }));
    }

    if (p === '/v1/appeals' && req.method === 'POST') {
      const body = await readJson(req, res, cors); if (!body) return;
      const text = textOf(body, res, cors); if (typeof text !== 'string') return;
      if (!text.trim()) return reply(400, { error: 'empty message' });
      if (!app.settings.storeText && !app.settings.webhookUrl) return reply(409, { error: 'storeText is off and there is no webhookUrl, so no one could review this appeal' });
      let labels = [];
      try { labels = (await moderate(text, { allow: app.settings.allowlist, ai: false })).labels; } catch { /* a person reviews it anyway */ }
      const ids = { userId: body.userId ?? null, messageId: body.messageId ?? null, conversationId: body.conversationId ?? null };
      const appeal = app.settings.storeText ? enqueue(app, 'appeals', { text, labels, status: 'pending', ...ids }) : null;
      emit(app, 'appeal.created', { ...(appeal ? { appealId: appeal.id } : {}), ...ids, text, labels });
      store.save();
      return reply(201, { appeal: appeal ? { id: appeal.id, status: appeal.status } : { status: 'forwarded' } });
    }

    if (p === '/v1/reports' && req.method === 'POST') {
      const body = await readJson(req, res, cors); if (!body) return;
      const text = textOf(body, res, cors); if (typeof text !== 'string') return;
      if (!text.trim()) return reply(400, { error: 'send the reported message as text' });
      if (!app.settings.storeText && !app.settings.webhookUrl) return reply(409, { error: 'storeText is off and there is no webhookUrl, so no one could review this report' });
      const reason = REPORT_REASONS.includes(body.reason) ? body.reason : 'other';
      const ids = { userId: body.userId ?? null, reportedUserId: body.reportedUserId ?? null, messageId: body.messageId ?? null, conversationId: body.conversationId ?? null };
      const report = app.settings.storeText ? enqueue(app, 'reports', { text, reason, status: 'open', ...ids }) : null;
      emit(app, 'report.created', { ...(report ? { reportId: report.id } : {}), ...ids, text, reason });
      store.save();
      return reply(201, { report: report ? { id: report.id, status: report.status } : { status: 'forwarded' } });
    }

    // Everything below needs the secret key.
    if (p === '/v1/review' && req.method === 'GET') {
      purge(app);
      return reply(200, { appeals: [...(app.appeals ?? [])].reverse(), reports: [...(app.reports ?? [])].reverse(), settings: publicSettings(app), app: app.name });
    }
    const m = p.match(/^\/v1\/review\/(appeals|reports)\/(\d+)$/);
    if (m && req.method === 'POST') {
      const body = await readJson(req, res); if (!body) return;
      const item = (app[m[1]] ?? []).find((x) => x.id === Number(m[2]));
      if (!item) return reply(404, { error: 'not found' });
      const decisions = m[1] === 'appeals' ? { approve: 'approved', reject: 'rejected' } : { remove: 'removed', dismiss: 'dismissed' };
      const status = decisions[body.decision];
      if (!status) return reply(400, { error: `decision must be one of: ${Object.keys(decisions).join(', ')}` });
      if (item.status !== status) {
        item.status = status;
        item.reviewedAt = new Date(now()).toISOString();
        // Approved appeal: the app delivers the message. Removed report: the app takes the message down.
        emit(app, `${m[1].slice(0, -1)}.${status}`, { id: item.id, text: item.text, labels: item.labels, reason: item.reason, userId: item.userId ?? null, reportedUserId: item.reportedUserId ?? null, messageId: item.messageId ?? null, conversationId: item.conversationId ?? null });
        store.save();
      }
      return reply(200, { item });
    }

    if (p === '/v1/settings' && req.method === 'GET') return reply(200, { settings: publicSettings(app) });
    if (p === '/v1/settings' && req.method === 'POST') {
      const body = await readJson(req, res); if (!body) return;
      const { settings, error } = validateSettings(body, app.settings);
      if (error) return reply(400, { error });
      app.settings = settings;
      let webhookSecret;
      if (body.rotateWebhookSecret === true) webhookSecret = app.webhookSecret = newKey('whsec_');
      store.save();
      return reply(200, { settings: publicSettings(app), ...(webhookSecret ? { webhookSecret } : {}) });
    }
    if (p === '/v1/allowlist' && req.method === 'POST') {
      const body = await readJson(req, res); if (!body) return;
      const word = String(body.add ?? body.remove ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
      if (!word || word.length > 40) return reply(400, { error: 'send {"add": "word"} or {"remove": "word"} (1-40 characters)' });
      let list = app.settings.allowlist;
      if (body.add != null && !list.includes(word)) {
        if (list.length >= 500) return reply(400, { error: 'the always-allow list is full (500 words)' });
        list = [...list, word].sort();
      }
      if (body.remove != null) list = list.filter((w) => w !== word);
      app.settings.allowlist = list;
      store.save();
      return reply(200, { words: list });
    }

    if (p === '/v1/stats' && req.method === 'GET') {
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 30));
      return reply(200, stats(app, days));
    }

    if (p === '/v1/data/delete' && req.method === 'POST') {
      const body = await readJson(req, res); if (!body) return;
      if (body.all !== true && body.userId == null) return reply(400, { error: 'send {"userId": "…"} or {"all": true}' });
      let deleted = 0;
      for (const list of ['appeals', 'reports']) {
        const before = (app[list] ?? []).length;
        app[list] = body.all === true ? [] : (app[list] ?? []).filter((x) => x.userId !== body.userId && x.reportedUserId !== body.userId);
        deleted += before - app[list].length;
      }
      store.save();
      return reply(200, { deleted });
    }

    return reply(404, { error: 'not found' });
  }

  async function admin(req, res, url) {
    if (!adminToken) return json(res, 503, { error: 'admin API is off: set ADMIN_TOKEN on the server' });
    if (!isAdmin(req)) return json(res, 401, { error: 'wrong admin token' });
    if (url.pathname === '/v1/admin/apps' && req.method === 'GET') {
      return json(res, 200, { apps: data.apps.map((a) => ({ ...publicApp(a), totals: stats(a, 30).totals })) });
    }
    if (url.pathname === '/v1/admin/apps' && req.method === 'POST') {
      const body = await readJson(req, res); if (!body) return;
      const name = String(body.name ?? '').trim();
      if (!name || name.length > 80) return json(res, 400, { error: 'send {"name": "Your app"} (1-80 characters)' });
      return json(res, 201, createApp(name));
    }
    const m = url.pathname.match(/^\/v1\/admin\/apps\/(app_[\w-]+)(\/rotate)?$/);
    const app = m && data.apps.find((a) => a.id === m[1]);
    if (!app) return json(res, 404, { error: 'not found' });
    if (m[2] && req.method === 'POST') {
      const secretKey = newKey('sk_live_');
      app.secretHash = sha(secretKey);
      reindex();
      store.save();
      return json(res, 200, { app: publicApp(app), secretKey });
    }
    if (!m[2] && req.method === 'DELETE') {
      data.apps = data.apps.filter((a) => a !== app);
      reindex();
      store.save();
      return json(res, 200, { deleted: app.id });
    }
    return json(res, 404, { error: 'not found' });
  }

  return { handle, createApp, emit };
}
