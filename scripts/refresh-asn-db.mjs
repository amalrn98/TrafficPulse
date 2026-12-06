#!/usr/bin/env node
/**
 * ASN Database Refresh Script
 *
 * Downloads the iptoasn.com IP-to-ASN table (public domain, PDDL) used for
 * datacenter vs residential IP detection. The file is about 7 MB gzipped and is not
 * stored in git.
 *
 * Usage:
 *   node scripts/refresh-asn-db.mjs [output-path]
 *
 * Output path, in order of precedence: the argument, ASN_DB_PATH, then
 * data/asn/ip2asn-combined.tsv.gz in the current directory.
 *
 * Checks before replacing an existing file:
 *   - The download must be valid gzip and contain at least 100,000 rows.
 *   - Row count must not shrink by more than 30% compared with the existing file.
 * The new file is written to a temporary path and renamed, so readers never see a
 * partial file.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { gunzipSync } from 'zlib';

const SOURCE_URL = process.env.ASN_DB_URL || 'https://iptoasn.com/data/ip2asn-combined.tsv.gz';
const MIN_ROWS = Number(process.env.ASN_DB_MIN_ROWS || 100000);
const outPath = resolve(process.argv[2] || process.env.ASN_DB_PATH || 'data/asn/ip2asn-combined.tsv.gz');

function countRows(gz) {
  const text = gunzipSync(gz).toString('utf8');
  let rows = 0;
  for (const line of text.split('\n')) {
    if (line && line.split('\t').length >= 3) rows++;
  }
  return rows;
}

async function main() {
  console.log(`Downloading ${SOURCE_URL}`);
  const res = await fetch(SOURCE_URL, { headers: { 'User-Agent': 'TrafficPulse-ASN-Refresh/1.0' } });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const gz = Buffer.from(await res.arrayBuffer());

  const rows = countRows(gz);
  if (rows < MIN_ROWS) throw new Error(`Download has only ${rows} rows (expected at least ${MIN_ROWS})`);

  if (existsSync(outPath)) {
    try {
      const previous = countRows(readFileSync(outPath));
      if (previous > 0 && rows < previous * 0.7) {
        throw new Error(`Row count dropped from ${previous} to ${rows}; keeping the existing file`);
      }
    } catch (err) {
      if (String(err.message).startsWith('Row count dropped')) throw err;
      // Existing file unreadable: replace it.
    }
  }

  mkdirSync(dirname(outPath), { recursive: true });
  const tmp = `${outPath}.tmp`;
  writeFileSync(tmp, gz);
  renameSync(tmp, outPath);
  console.log(`Wrote ${rows} rows to ${outPath}`);
}

main().catch((err) => {
  console.error(`ASN refresh failed: ${err.message}`);
  process.exit(1);
});
