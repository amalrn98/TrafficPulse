#!/usr/bin/env node
/**
 * ASN Database Refresh Script
 *
 * Downloads the iptoasn.com IP-to-ASN table (public domain, PDDL) used for
 * data centre vs residential IP detection. The file is about 7 MB gzipped and is not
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

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { dirname, resolve } from 'path';
import { gunzipSync } from 'zlib';

const SOURCE_URL = process.env.ASN_DB_URL || 'https://iptoasn.com/data/ip2asn-combined.tsv.gz';
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const TIMEOUT_MS = 60_000;
const MIN_ROWS = Number(process.env.ASN_DB_MIN_ROWS ?? 100000);
const outPath = resolve(process.argv[2] || process.env.ASN_DB_PATH || 'data/asn/ip2asn-combined.tsv.gz');

function countRows(gz) {
  const text = gunzipSync(gz).toString('utf8');
  let rows = 0;
  for (const line of text.split('\n')) {
    if (line && line.split('\t').length >= 3) rows++;
  }
  return rows;
}

async function readBounded(res, maxBytes) {
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new Error(`Download exceeds maximum allowed size of ${maxBytes} bytes`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Download exceeds maximum allowed size of ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function main() {
  if (!Number.isInteger(MIN_ROWS) || MIN_ROWS < 1) {
    throw new Error(`ASN_DB_MIN_ROWS must be a positive integer (received "${process.env.ASN_DB_MIN_ROWS}").`);
  }
  const parsedUrl = new URL(SOURCE_URL);
  const allowHttp = process.env.ASN_DB_ALLOW_HTTP === 'true';
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && allowHttp)) {
    throw new Error('ASN_DB_URL must use HTTPS (set ASN_DB_ALLOW_HTTP=true to allow HTTP for tests).');
  }

  console.log(`Downloading ${SOURCE_URL}`);
  const res = await fetch(SOURCE_URL, {
    headers: { 'User-Agent': 'TrafficPulse-ASN-Refresh/1.0' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const gz = await readBounded(res, MAX_DOWNLOAD_BYTES);

  const rows = countRows(gz);
  if (rows < MIN_ROWS) throw new Error(`Download has only ${rows} rows (expected at least ${MIN_ROWS}).`);

  if (existsSync(outPath)) {
    try {
      const previous = countRows(readFileSync(outPath));
      if (previous > 0 && rows < previous * 0.7) {
        throw new Error(`Row count dropped from ${previous} to ${rows}. Keeping the existing file.`);
      }
    } catch (err) {
      if (String(err.message).startsWith('Row count dropped')) throw err;
      // Existing file cannot be read, so replace it.
    }
  }

  mkdirSync(dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, gz);
    renameSync(tmp, outPath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors after write failure.
    }
    throw err;
  }
  console.log(`Wrote ${rows} rows to ${outPath}`);
}

main().catch((err) => {
  console.error(`ASN refresh failed: ${err.message}`);
  process.exit(1);
});
