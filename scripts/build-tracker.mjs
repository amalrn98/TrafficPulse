import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(root, 'packages/tracker/src/index.ts');
const outFile = resolve(root, 'apps/dashboard/public/trafficpulse.js');

mkdirSync(dirname(outFile), { recursive: true });

await build({
  entryPoints: [entry],
  outfile: outFile,
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2018'],
  platform: 'browser',
  banner: {
    js: '/* TrafficPulse browser sensor. Built from packages/tracker/src/index.ts. */',
  },
});

const raw = readFileSync(outFile);
const gz = gzipSync(raw);
console.log(`Built ${outFile}: ${raw.length} bytes raw, ${gz.length} bytes gzipped`);
