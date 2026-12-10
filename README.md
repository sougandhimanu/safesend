# SafeSend

**No one should have to read hate. SafeSend stops it before it's sent.**

SafeSend checks chat messages as people type and stops abusive or hateful ones: insults, swearing and threats, doxxing, and hate speech (racism, colorism, caste abuse, religious hate, insults about someone's region or tribe, sexism, homophobia and transphobia, ableism and mental-health insults, body shaming, ageism, insults about being poor, and fascism or extremism). Every flag says what was caught and why, in the sender's language.

Companies add it to their own chat apps. A hurtful message is blocked: it can't be sent, the sender sees why, and they can ask a moderator to review it. If the moderator approves, it's delivered.

- **Website and live demo:** https://sougandhimanu.github.io/safesend/
- **Docs for companies:** https://sougandhimanu.github.io/safesend/docs.html
- **How data is handled:** https://sougandhimanu.github.io/safesend/privacy.html

## Quick start

```
git clone https://github.com/sougandhimanu/safesend.git
cd safesend
npm install
cp .env.example .env     # then add your keys (see below); optional
npm start                # open http://localhost:8787/
npm run apps -- create "Acme Chat"   # with ADMIN_TOKEN set: keys for a company's app
```

`npm test` runs the word-list, server and partner API tests (no API key needed).

## How detection works

1. **Normaliser** (on device): undoes common disguises, such as spaced-out or repeated letters, numbers and symbols in place of letters, invisible characters, and look-alike letters from other alphabets.
2. **Word list** (on device, instant, free): swearing in about 40 languages plus hate terms tagged by category (`src/lexicon.js`). It matches whole words, so normal words that happen to contain a bad word aren't flagged.
   - Ordinary words that can also be used as insults are allowed when used normally. Slurs, insulting phrases and disguised versions are blocked.
3. **AI check** (optional, on your server): Claude judges messages the word list doesn't catch, in context and in any language, including transliterated and mixed text such as Hinglish. It catches coded hate, polite-sounding colorism or sexism, and sarcasm, treats dialects (African American English, Nigerian Pidgin, Singlish…) as normal speech, and writes a one-line reason in the sender's language.
4. **Personal details**: phone numbers, emails and street addresses are spotted on the device. Sharing them is fine; sharing them with a threat or harassment is flagged as doxxing.
5. **Server gate**: the server checks every message again before delivering it, so bypassing the app doesn't get abuse through.

## For companies: the partner API

Each company's app gets a **publishable key** (`pk_live_…`, for its app or web page), a **secret key** (`sk_live_…`, for its server, stored here only as a hash) and a **webhook secret**. Each app has its own sensitivity, always-allow words, privacy settings, review queue and stats.

```js
// In the app: checks as people type and turns Send off for blocked messages
import { SafeSend } from 'safesend';           // or the src/safesend.js URL on the website
const ss = await SafeSend.connect({ key: 'pk_live_…', endpoint: 'https://safesend.example.com' });
ss.attach({ input, sendButton, hint });

// On the company's server: the final check before delivery. This is where the AI check runs.
const r = await fetch('https://safesend.example.com/v1/check', {
  method: 'POST', headers: { Authorization: `Bearer ${SECRET_KEY}` },
  body: JSON.stringify({ text, final: true, userId, recipientId }),
}).then((res) => res.json());
if (!r.deliver) return reply(r);   // blocked: the app calls ss.showServerVerdict(r) to show why
deliver(text);
```

**AI costs:** the AI check runs once per message, on the final check. While people type, only the word list runs, on their device. Apps can turn on `liveAI` to also get AI checks while typing, at several AI calls per message. `/v1/stats` counts `aiChecks` per app.

| Endpoint | Key | What it does |
|---|---|---|
| `POST /v1/check` | pk, sk | `{text, final?, userId?, recipientId?, messageId?}` → `{action, flagged, score, labels, reason, support, personalInfo, deliver?, sender?, targeting?}` |
| `GET /v1/config` | pk, sk | Sensitivity and always-allow words for the browser client |
| `POST /v1/appeals`, `POST /v1/reports` | pk, sk | A sender asks for a review; someone reports a delivered message |
| `GET /v1/review`, `POST /v1/review/{appeals,reports,flags}/:id` | sk | The app's review queue |
| `GET/POST /v1/settings`, `POST /v1/allowlist` | sk | Sensitivity, `liveAI`, `storeText`, `retentionDays`, `failMode`, `webhookUrl`, `allowedOrigins`, `repeatThreshold` |
| `GET /v1/stats?days=30` | sk | Daily counts by action and category, check times, and how often blocks were wrong |
| `POST /v1/data/delete` | sk | Delete stored text by or about a user, or all of it |
| `/v1/admin/apps` | `ADMIN_TOKEN` | Create apps, rotate keys (use `npm run apps`) |

- **Final checks** (`final: true`, secret key only) run the AI check, say whether to `deliver`, count in stats (a retry counts once), send signed webhooks (`message.blocked`, `appeal.approved`, `report.created`, `user.repeated_abuse`, `user.targeting`…), and track repeat abuse by `userId`.
- **Privacy:** checked messages are never saved. `storeText: false` keeps no message text at all (appeals and reports then go only to the webhook). Reviewed items are deleted after `retentionDays`.
- **Dashboard:** companies sign in to `/review.html` with their secret key.
- **Publishable keys** work only from the app's `allowedOrigins` and are rate limited per visitor.

Full reference: [docs.html](docs.html).

## Demo server

`server/server.mjs` serves the website, the partner API above, and the demo chat's own API:

| Endpoint | What it does |
|---|---|
| `POST /api/messages` `{text}` | Checks the message and delivers it (`201`) or refuses it (`422` with `labels`, `term`, `reason`) |
| `GET /api/messages` | Delivered messages |
| `POST /api/moderate` `{text}` | Check only: `{score, labels, source, term?, reason?, language?}`, for the live check while typing |
| `POST /api/appeals` `{text}` | A blocked user asks a moderator to review their message |
| `POST /api/reports` `{messageId, reason}` | A user reports a delivered message |
| `GET /api/review`, `POST /api/review/{appeals,reports}/:id`, `POST /api/review/settings`, `POST /api/review/allowlist` | Moderators only (`MODERATOR_TOKEN`) |
| `GET /api/allowlist` | Words moderators marked "always allow" |
| `GET /api/health` | Whether the AI check is on, and the current sensitivity |

The word list runs first (free, instant); only messages it doesn't catch go to Claude, and results are cached. AI labels: `insult, profanity, harassment, threat, self_harm, sexual, racism, colorism, fascism, sexism, ableism, homophobia, casteism, religious_hate, regionalism, appearance, ageism, classism, other_hate, crisis`.

Settings go in `.env` (copy `.env.example`; `.env` is git-ignored and never sent to browsers):

| Setting | Meaning |
|---|---|
| `ANTHROPIC_API_KEY` | Turns on the AI check. Get one at https://platform.claude.com. Without it, the server uses the word list only. |
| `MODERATOR_TOKEN` | Password for the moderator page. Moderator review is off while it's empty. |
| `MODERATION_MODEL` | Default `claude-opus-5-5`. `claude-haiku-5-5` is much cheaper and faster per check. |
| `MODERATION_SENSITIVITY` | Starting sensitivity: `relaxed`, `balanced` (default) or `strict`. Moderators can change it later. |
| `MODERATION_FAIL` | If the AI check fails: `closed` (default) refuses delivery, `open` delivers. |
| `MODERATION_EFFORT`, `PORT` | AI effort (default `low`) and port (default `8787`). |
| `ADMIN_TOKEN` | Turns on the partner API's admin endpoints, for creating apps and keys with `npm run apps`. |

## Report, appeal and moderator review

- **Appeal:** after someone tries to send a blocked message, the chat offers "Not offensive? Ask for a review".
- **Report:** hover over a delivered message to report it (hate speech, harassment, threat, sexual, spam, other).
- **Review:** moderators sign in at `/review.html` with `MODERATOR_TOKEN`. Approving an appeal delivers the message; removing a report deletes the message from the chat.
- **Sensitivity:** moderators choose how sure the AI must be before blocking (Relaxed 0.7, Balanced 0.5, Strict 0.3). Users can't change it. Word-list matches are always blocked.
- **Always allow:** moderators can add real names or words that look like bad words (for example a surname), so the word list never blocks them.
- **Support, not blocking:** if someone writes about hurting themselves, the message is not blocked. They see a kind note with a helpline for their country (India, US, Canada, UK, Ireland, Australia, New Zealand) and a link to find one anywhere. Telling someone else to hurt themselves is still blocked.
- **Privacy:** server logs record only the category of a blocked message, never its text. Messages, appeals and reports are saved in `data/safesend.json` (git-ignored, never served) because moderators need to read them.

## Test across dialects and languages

`eval/samples.json` has 91 real-world messages: African American English, Indian English, Hinglish, Tamil-English, Telugu-English, Nigerian Pidgin, Singlish, Scots, Jamaican Patois, 15 other languages, threats with personal details, gaming banter, sarcasm and polite-sounding hate, people asking for help, discussion of hate (which must be allowed), coded hate and emoji.

```
npm run eval                              # word list only (free)
npm run eval:ai                           # word list + Claude (about 40 API calls)
npm run eval:ai -- --sensitivity strict
npm run eval:ai -- --save                 # writes eval/results.json, shown on docs.html
```

It reports over-blocking (normal speech blocked) and misses (harmful messages allowed). With the word list alone, it over-blocks 2 of 51 normal messages (both are people quoting hate) and misses 34 of 40 harmful ones written without slurs. That's why the AI check matters. Add your own users' languages and slang before launch.

## Planned improvements

### Culture and language
- Use different word lists for different countries, because a word can be friendly in one country and rude in another.
- Let each community decide how to handle reclaimed words.
- Have native speakers check the word lists and the translations of SafeSend's messages (English, Hindi, Spanish, French, Portuguese and Arabic today).

### Safety
- Check images, voice notes, GIFs and stickers, not just text.
- Work with child-safety experts on protecting children from grooming.

### Product
- Android and iOS SDKs, React Native and Flutter.
- Move storage from a JSON file to a database, to run many apps on more than one server.
- Learn from appeals, so the same mistake doesn't happen twice.

### Quality and launch
- Test with many more real messages in every language.
- Follow children's privacy laws for apps used by children.

## Honest limits

- **No filter catches everything in every language.** The word list is small and can't read context. The AI check is strong in widely used languages and weaker in rare ones and brand-new slang.
- **Mistakes happen** (quoted text, sarcasm, new slang, innocent words that look offensive when spelled out letter by letter). That's what appeal, report and moderator review are for.
- **It has to be built into the app.** A phone keyboard can't control another app's Send button (Android and iOS don't allow it), so SafeSend is built into the chat app, and the app's server makes the final check.
- **Quoting can look like abuse.** The word list can't tell someone quoting a slur they received from someone using it. Appeals and the always-allow list are there for that.
- **Not a child-safety system.** It reads text only and doesn't detect grooming.