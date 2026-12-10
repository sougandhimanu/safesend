import { variants } from './normalize.js';
import { createLexicon, stripAllowed, SUPPORT_TERMS } from './lexicon.js';
import { strings, pickLocale, directionOf } from './i18n.js';
import { decideAction, withDoxxing } from './policy.js';
import { detectPersonalInfo } from './personal-info.js';
import { httpProvider } from './providers.js';

/** Default blocked hint, in the sender's language. In English it names the category when it is a hate category. */
export function blockedMessage({ labels = [] } = {}, locale = 'en') {
  return strings(locale).blocked(labels);
}

/** Support matcher: someone writing about hurting themselves. Never blocks; the app should offer help. */
export const createSupportMatcher = () => createLexicon(SUPPORT_TERMS, { hate: null, disguised: null });

/** Why a verdict was flagged: the AI's own explanation, or the category's explanation plus the flagged word. */
export function explainVerdict({ labels = [], term = null, explanation = '' } = {}, locale = 'en') {
  if (explanation) return explanation;
  const s = strings(locale);
  const why = s.why[labels.find((l) => s.why[l]) ?? 'abuse'];
  return term ? `${s.flagged(term)} ${why}` : why;
}

/**
 * SafeSend: keeps a send button disabled while the text in an input is abusive or hateful. There is no
 * "send anyway": the sender sees why, and only a moderator can approve a blocked message.
 *
 *   const guard = new SafeSend({ provider, threshold: 0.5 });
 *   const detach = guard.attach({ input, sendButton, hint });
 *
 * Or, with a SafeSend API key, in one line:
 *   const guard = await SafeSend.connect({ key: 'pk_live_…', endpoint: 'https://your-safesend-server' });
 * One guard per message box: showServerVerdict() refers to the box it was last attached to.
 */
export class SafeSend {
  constructor({
    provider = null,          // async (text, {signal}) => {score, labels, explanation?, action?}
    lexicon = createLexicon(),// (variants) => matchedTerm | null
    threshold = 0.8,          // provider score at/above this blocks the message
    failMode = 'open',        // provider error/timeout: 'open' = allow, 'closed' = block
    timeoutMs = 1500,
    debounceMs = 150,
    disableWhilePending = false, // keep send disabled until the AI check returns
    locale = pickLocale(globalThis.navigator?.languages ?? globalThis.navigator?.language ?? 'en'),
    messages = {},            // { blocked, pending, personalInfo }: strings or (verdict) => string
    notifyPersonalInfo = true,// show a gentle note when someone shares a phone number, email or address
    onVerdict = null,         // ({blocked, flagged, action, reason, term, score, labels, support, personalInfo, text}) => void
    allow = [],               // words moderators marked "always allow", e.g. real names
    support = createSupportMatcher(), // (variants) => match | null; sets verdict.support, never blocks
  } = {}) {
    const s = strings(locale);
    messages = { blocked: (v) => blockedMessage(v, locale), pending: s.pending, personalInfo: s.personalInfo, ...messages };
    Object.assign(this, { provider, lexicon, threshold, failMode, timeoutMs, debounceMs, disableWhilePending, locale, messages, notifyPersonalInfo, onVerdict, allow, support });
    this.cache = new Map();
  }

  /**
   * Connect to a SafeSend server with a publishable key (pk_…). The server's settings (sensitivity,
   * always-allow words) are fetched once, so moderators can change them without an app release.
   * The publishable key can only check messages: keep your secret key (sk_…) on your own server.
   * While typing, only the word list runs (on the device, free). The AI check runs once, when your server makes
   * the final check; pass its result to showServerVerdict(). Apps with liveAI on also get AI checks while typing.
   */
  static async connect({ key, endpoint = '', ...options } = {}) {
    if (!key) throw new Error('SafeSend.connect needs a publishable key (pk_…)');
    const base = endpoint.replace(/\/$/, '');
    const headers = { Authorization: `Bearer ${key}` };
    const res = await fetch(`${base}/v1/config`, { headers });
    if (!res.ok) throw new Error(`SafeSend config: ${res.status}`);
    const config = await res.json();
    return new SafeSend({
      provider: config.ai ? httpProvider(`${base}/v1/check`, { headers }) : null,
      threshold: config.threshold,
      allow: config.allowlist,
      timeoutMs: 8000,
      debounceMs: 400,
      ...options,
    });
  }

  /**
   * Show the result of your server's final check (POST /v1/check with final: true) in the attached message box,
   * e.g. when the AI check blocked a message on send: the reason appears and Send stays off until the text changes.
   */
  showServerVerdict(result) { this._ui?.show(result); }

  _fromServer(r = {}) {
    const action = r.action ?? 'allow';
    return this._finish({
      flagged: action !== 'allow', action, labels: r.labels ?? [], term: r.term, score: r.score,
      reason: action === 'allow' ? null : r.source === 'lexicon' ? 'lexicon' : 'model',
      explanation: action === 'allow' ? '' : r.reason ?? '', support: Boolean(r.support),
    }, r.personalInfo ?? []);
  }

  /** Replace the "always allow" list (e.g. after moderators change it). */
  setAllow(words = []) { this.allow = words; this.cache.clear(); }

  _match(text) { return this.lexicon(variants(stripAllowed(text, this.allow))); }
  _needsSupport(text) { return Boolean(this.support?.(variants(text))); }

  // Fills in action/blocked from flagged, unless the server already decided.
  _finish({ flagged, labels = [], action, ...rest }, personalInfo) {
    labels = withDoxxing(labels, personalInfo);
    action ??= decideAction({ flagged });
    return { ...rest, flagged: action !== 'allow', labels, action, blocked: action === 'block', personalInfo };
  }

  _lexiconVerdict(term, text, support) {
    return this._finish({ flagged: true, reason: 'lexicon', term, labels: [this.lexicon.labelOf?.(term) ?? 'abuse'], support }, detectPersonalInfo(text));
  }

  /**
   * Check text. Resolves { blocked, flagged, action: 'allow'|'block', reason: 'lexicon'|'model'|'error'|null,
   * term?, score?, labels?, explanation?, support, personalInfo }.
   * `support` is true when the sender seems to be writing about hurting themselves: show help, don't block.
   */
  async check(text, { signal } = {}) {
    const clean = String(text ?? '');
    if (!clean.trim()) return { blocked: false, flagged: false, action: 'allow', reason: null, support: false, personalInfo: [] };
    if (this.cache.has(clean)) return this.cache.get(clean);
    const support = this._needsSupport(clean);

    const term = this._match(clean);
    if (term) return this._remember(clean, this._lexiconVerdict(term, clean, support));
    const personalInfo = detectPersonalInfo(clean);

    if (this.provider) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort);
      try {
        const r = await Promise.race([
          this.provider(clean, { signal: ctrl.signal }),
          new Promise((_, rej) => ctrl.signal.addEventListener('abort', () => rej(new Error('timeout')))),
        ]);
        const labels = r?.labels ?? [];
        const flagged = r?.action ? r.action !== 'allow' : (r?.score ?? 0) >= this.threshold;
        const verdict = this._finish({
          flagged, action: r?.action, reason: flagged ? 'model' : null, score: r?.score ?? 0, labels,
          explanation: flagged ? r?.explanation ?? '' : '', support: support || labels.includes('crisis'),
        }, r?.personalInfo ?? personalInfo);
        return this._remember(clean, verdict);
      } catch (e) {
        if (signal?.aborted) throw e; // superseded by newer keystroke; caller ignores
        const blocked = this.failMode === 'closed';
        return { blocked, flagged: blocked, action: blocked ? 'block' : 'allow', reason: 'error', error: String(e?.message ?? e), support, personalInfo }; // not cached
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    return this._remember(clean, { blocked: false, flagged: false, action: 'allow', reason: null, support, personalInfo });
  }

  _remember(text, verdict) {
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(text, verdict);
    return verdict;
  }

  /**
   * Attach to DOM elements. Disables the send button, blocks Enter/form-submit, and re-disables the button if
   * the host app tries to re-enable it while text is blocked. Returns a detach() function.
   */
  attach({ input, sendButton, hint = null, form = null }) {
    const getText = () => ('value' in input ? input.value : input.innerText);
    let blocked = false, pending = false, timer = null, ctrl = null, seq = 0, applying = false, verdict = null;
    const say = (m) => (typeof m === 'function' ? m(verdict ?? {}) : m);
    if (!input.hasAttribute('dir')) input.setAttribute('dir', 'auto'); // Arabic, Urdu and Hebrew read right to left
    if (hint) { hint.lang = this.locale; hint.dir = directionOf(this.locale); }

    const apply = () => {
      const shouldDisable = blocked || (pending && this.disableWhilePending);
      applying = true;
      sendButton.disabled = shouldDisable;
      sendButton.setAttribute('aria-disabled', String(shouldDisable));
      sendButton.dataset.safesend = blocked ? 'blocked' : pending ? 'pending' : 'ok';
      applying = false;
      if (hint) {
        hint.textContent = blocked ? say(this.messages.blocked)
          : pending && this.disableWhilePending ? say(this.messages.pending)
          : this.notifyPersonalInfo && verdict?.personalInfo?.length ? say(this.messages.personalInfo)
          : '';
        hint.dataset.safesend = sendButton.dataset.safesend;
        hint.setAttribute('role', 'status');
      }
    };
    const settle = (v, text) => {
      verdict = v; blocked = v.blocked; pending = false; apply();
      this.onVerdict?.({ ...v, text });
    };

    const run = async () => {
      const mine = ++seq;
      ctrl?.abort();
      ctrl = new AbortController();
      const text = getText();
      pending = true; apply();
      try {
        const v = await this.check(text, { signal: ctrl.signal });
        if (mine !== seq) return; // stale
        settle(v, text);
      } catch { /* superseded */ }
    };

    const schedule = () => {
      clearTimeout(timer);
      // Lexicon is instant: evaluate synchronously so the button never lags behind typing.
      const text = getText();
      const quick = text.trim() ? this._match(text) : null;
      const support = text.trim() ? this._needsSupport(text) : false;
      if (quick) { seq++; ctrl?.abort(); return settle(this._lexiconVerdict(quick, text, support), text); }
      if (!text.trim()) { seq++; ctrl?.abort(); return settle({ blocked: false, flagged: false, action: 'allow', reason: null, support: false, personalInfo: [] }, text); }
      if (this.cache.has(text)) { seq++; ctrl?.abort(); return settle(this.cache.get(text), text); } // e.g. a server verdict
      if (!this.provider) return settle({ blocked: false, flagged: false, action: 'allow', reason: null, support, personalInfo: detectPersonalInfo(text) }, text);
      blocked = false; verdict = null; pending = true; apply();
      timer = setTimeout(run, this.debounceMs);
    };

    const stopIfBlocked = (e) => {
      if (blocked || (pending && this.disableWhilePending)) { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    const onKey = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) stopIfBlocked(e); };

    // The server's final check blocked the message the sender just tried to send.
    this._ui = {
      show: (r) => {
        const text = getText();
        const v = this._remember(text, this._fromServer(r));
        seq++; ctrl?.abort(); clearTimeout(timer);
        settle(v, text);
      },
    };

    const mo = new MutationObserver(() => {
      if (applying) return;
      if ((blocked || (pending && this.disableWhilePending)) && !sendButton.disabled) apply();
    });
    mo.observe(sendButton, { attributes: true, attributeFilter: ['disabled'] });

    const f = form ?? input.form ?? sendButton.form;
    input.addEventListener('input', schedule);
    input.addEventListener('compositionend', schedule);
    input.addEventListener('keydown', onKey, true);
    sendButton.addEventListener('click', stopIfBlocked, true);
    f?.addEventListener('submit', stopIfBlocked, true);
    schedule();

    return () => {
      clearTimeout(timer); ctrl?.abort(); mo.disconnect();
      this._ui = null;
      input.removeEventListener('input', schedule);
      input.removeEventListener('compositionend', schedule);
      input.removeEventListener('keydown', onKey, true);
      sendButton.removeEventListener('click', stopIfBlocked, true);
      f?.removeEventListener('submit', stopIfBlocked, true);
      sendButton.disabled = false; sendButton.removeAttribute('aria-disabled'); delete sendButton.dataset.safesend;
      if (hint) { hint.textContent = ''; delete hint.dataset.safesend; }
    };
  }
}

export { createLexicon, stripAllowed, SEED_TERMS, HATE_TERMS, SUPPORT_TERMS } from './lexicon.js';
export { variants } from './normalize.js';
export { detectPersonalInfo } from './personal-info.js';
export { decideAction, withDoxxing } from './policy.js';
export { pickLocale, directionOf, strings, STRINGS } from './i18n.js';
export * from './providers.js';
