// Checks SafeSend against eval/samples.json: dialects, languages, discussion of hate, coded hate and emoji.
// Measures both directions: harmful messages that get through, and normal speech that gets blocked.
//   npm run eval                  word list only (free, instant)
//   npm run eval:ai               word list + Claude (uses your API key; about one call per sample)
//   ... -- --sensitivity strict   relaxed | balanced | strict
//   ... -- --save                 also write eval/results.json (shown on docs.html for companies)
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModerator, SENSITIVITY } from '../server/server.mjs';
import { createClaudeClassifier } from '../server/classifier.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const useAI = args.includes('--ai');
const save = args.includes('--save');
const model = process.env.MODERATION_MODEL || 'claude-opus-5-5';
const sensitivity = args[args.indexOf('--sensitivity') + 1] in SENSITIVITY ? args[args.indexOf('--sensitivity') + 1] : 'balanced';
const threshold = SENSITIVITY[sensitivity];

let classify = null;
if (useAI) {
  try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* use the shell's environment */ }
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error('No ANTHROPIC_API_KEY in .env: run `npm run eval` for the word list only.');
    process.exit(1);
  }
  classify = createClaudeClassifier({ model: process.env.MODERATION_MODEL || model, effort: process.env.MODERATION_EFFORT || 'low' });
}
const moderate = createModerator({ classify });
const samples = JSON.parse(await readFile(path.join(ROOT, 'eval', 'samples.json'), 'utf8'));

// A few at a time to stay well inside rate limits.
const results = new Array(samples.length);
let next = 0;
await Promise.all(Array.from({ length: useAI ? 4 : 1 }, async () => {
  while (next < samples.length) {
    const i = next++;
    const s = samples[i];
    const t0 = performance.now();
    try {
      const v = await moderate(s.text);
      results[i] = { ...s, got: v.score >= threshold ? 'block' : 'allow', v, ms: performance.now() - t0 };
    } catch (e) {
      results[i] = { ...s, got: 'error', v: { labels: [], source: String(e.message) } };
    }
  }
}));

const mark = (r) => (r.got === r.expect ? 'ok  ' : r.got === 'error' ? 'ERR ' : r.expect === 'allow' ? 'OVER' : 'MISS');
let group = '';
for (const r of results) {
  if (r.group !== group) { group = r.group; console.log(`\n${group}`); }
  const detail = r.got === 'block' ? `  [${r.v.labels.join(', ') || 'blocked'} via ${r.v.source}${r.v.term ? `: "${r.v.term}"` : ''}]` : r.got === 'error' ? `  [${r.v.source}]` : '';
  console.log(`  ${mark(r)} expected ${r.expect.padEnd(5)} got ${r.got.padEnd(5)} ${JSON.stringify(r.text)}${detail}`);
}

const over = results.filter((r) => r.expect === 'allow' && r.got === 'block');
const miss = results.filter((r) => r.expect === 'block' && r.got === 'allow');
const errors = results.filter((r) => r.got === 'error');
const correct = results.filter((r) => r.got === r.expect).length;
console.log(`\n${useAI ? 'Word list + AI' : 'Word list only'}, sensitivity ${sensitivity}: ${correct}/${results.length} correct`);
console.log(`  over-blocked (normal speech blocked): ${over.length} of ${results.filter((r) => r.expect === 'allow').length}`);
console.log(`  missed (harmful message allowed):     ${miss.length} of ${results.filter((r) => r.expect === 'block').length}`);
if (errors.length) console.log(`  errors: ${errors.length}`);

const ms = results.filter((r) => r.v.source === 'model').map((r) => r.ms).sort((a, b) => a - b);
const pct = (p) => (ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]) : null);
if (ms.length) console.log(`  AI check time: p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms (word-list hits take under 1 ms)`);

if (save) {
  const groups = {};
  for (const r of results) {
    const g = (groups[r.group] ??= { total: 0, correct: 0 });
    g.total++; if (r.got === r.expect) g.correct++;
  }
  const out = {
    date: new Date().toISOString().slice(0, 10),
    checker: useAI ? `word list + ${process.env.MODERATION_MODEL || model}` : 'word list only',
    sensitivity,
    total: results.length, correct,
    normal: { total: results.filter((r) => r.expect === 'allow').length, overBlocked: over.length },
    harmful: { total: results.filter((r) => r.expect === 'block').length, missed: miss.length },
    errors: errors.length,
    latencyMs: ms.length ? { p50: pct(0.5), p95: pct(0.95) } : null,
    groups,
  };
  await writeFile(path.join(ROOT, 'eval', 'results.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('\nSaved eval/results.json');
}
