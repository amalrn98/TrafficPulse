// Latency of the in-process tree decision model (DEC-039): feature building and tree evaluation.
// Usage: node scripts/bench-decision-model.mjs [model.json]   (build the classifier first)
import { readFileSync } from 'fs';
import { performance } from 'perf_hooks';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { TreeModel, buildDecisionInput, getDefaultKnownFacts } from '../packages/classifier/dist/src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const path = process.argv[2] || resolve(__dirname, '../packages/classifier/tests/fixtures/tree-model.synthetic.json');
const model = new TreeModel(JSON.parse(readFileSync(path, 'utf8')));
const facts = getDefaultKnownFacts();

const samples = [
  { userAgent: 'Mozilla/5.0 (compatible; odd-client)', headers: { accept: '*/*' } },
  { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36', headers: { 'accept-language': 'en' } },
  { userAgent: 'python-requests/2.31', headers: {} },
];

function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

const N = 20000;
const build = [];
const evalT = [];
for (let i = 0; i < N + 1000; i++) {
  const meta = samples[i % samples.length];
  const t0 = performance.now();
  const input = buildDecisionInput(meta, facts);
  const t1 = performance.now();
  model.predict(input.features);
  const t2 = performance.now();
  if (i >= 1000) {
    build.push((t1 - t0) * 1000);
    evalT.push((t2 - t1) * 1000);
  }
}
console.log(`model ${model.name}: ${model.file.trees.length} trees, ${model.featureNames.length} features`);
console.log(`feature build  p50 ${pct(build, 50).toFixed(1)} µs  p95 ${pct(build, 95).toFixed(1)} µs`);
console.log(`tree evaluate  p50 ${pct(evalT, 50).toFixed(1)} µs  p95 ${pct(evalT, 95).toFixed(1)} µs`);
console.log(`node ${process.version}, ${process.platform}/${process.arch}`);
