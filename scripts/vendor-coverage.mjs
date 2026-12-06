#!/usr/bin/env node
// Writes docs/VENDORS.md from the vendor registry in packages/classifier.
// Build the classifier first: npm run build -w @trafficpulse/classifier
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { renderVendorCoverage } = require(resolve(root, 'packages/classifier/dist/src/index.js'));
writeFileSync(resolve(root, 'docs/VENDORS.md'), renderVendorCoverage() + '\n');
console.log('Wrote docs/VENDORS.md');
