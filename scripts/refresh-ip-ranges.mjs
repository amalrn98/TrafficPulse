#!/usr/bin/env node
/**
 * CIDR Refresh Script
 *
 * Fetches current IP ranges from official vendor sources and updates
 * packages/classifier/data/ip-ranges.json.
 *
 * Usage: node scripts/refresh-ip-ranges.mjs
 *
 * Validation rules:
 *   - Each CIDR must be a valid IPv4 or IPv6 CIDR string.
 *   - Each vendor must have at least 1 CIDR.
 *   - Total CIDR count per vendor must not shrink by more than 50% in one refresh.
 */

import { readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_PATH = join(__dirname, '..', 'packages', 'classifier', 'data', 'ip-ranges.json');

const IPV4_CIDR = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\/([0-9]|[1-2][0-9]|3[0-2])$/;
const IPV6_CIDR = /^[0-9a-fA-F:]+\/([0-9]|[1-9][0-9]|1[01][0-9]|12[0-8])$/;

function isValidCidr(cidr) {
  return IPV4_CIDR.test(cidr) || IPV6_CIDR.test(cidr);
}

function validateCidrs(vendorName, cidrs, previousCount) {
  if (!Array.isArray(cidrs) || cidrs.length === 0) {
    throw new Error(`${vendorName}: CIDR list is empty or not an array`);
  }
  for (const cidr of cidrs) {
    if (!isValidCidr(cidr)) {
      throw new Error(`${vendorName}: invalid CIDR format: ${cidr}`);
    }
  }
  if (previousCount > 0 && cidrs.length < previousCount * 0.5) {
    throw new Error(
      `${vendorName}: CIDR count dropped from ${previousCount} to ${cidrs.length} (>50% reduction). Refusing update.`
    );
  }
}

const failures = [];

async function fetchJson(url, vendorName) {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) {
      console.error(`[error] ${vendorName}: HTTP ${resp.status} from ${url}`);
      failures.push(vendorName);
      return null;
    }
    return await resp.json();
  } catch (err) {
    console.error(`[error] ${vendorName}: fetch failed: ${err.message}`);
    failures.push(vendorName);
    return null;
  }
}

/**
 * Official range files per vendor. A vendor with more than one file keeps each file as a
 * named list under `lists` in the data file, and `cidrs` is the union of those lists.
 * A vendor with one file keeps only `cidrs`.
 */
const SOURCES = {
  OpenAI: [
    { name: 'GPTBot', url: 'https://openai.com/gptbot.json' },
    { name: 'OAI-SearchBot', url: 'https://openai.com/searchbot.json' },
    { name: 'ChatGPT-User', url: 'https://openai.com/chatgpt-user.json' },
  ],
  Anthropic: [{ name: 'Anthropic', url: 'https://claude.com/crawling/bots.json' }],
  Google: [{ name: 'Googlebot', url: 'https://developers.google.com/search/apis/ipranges/googlebot.json' }],
  Microsoft: [{ name: 'Bingbot', url: 'https://www.bing.com/toolbox/bingbot.json' }],
  Perplexity: [
    { name: 'PerplexityBot', url: 'https://www.perplexity.ai/perplexitybot.json' },
    { name: 'Perplexity-User', url: 'https://www.perplexity.ai/perplexity-user.json' },
  ],
};

function extractCidrs(data) {
  if (Array.isArray(data.prefixes)) return data.prefixes.map((p) => p.ipv4Prefix || p.ipv6Prefix).filter(Boolean);
  if (Array.isArray(data.cidrs)) return data.cidrs;
  return [];
}

const union = (lists) => [...new Set(Object.values(lists).flatMap((l) => l.cidrs))];

async function main() {
  const existing = JSON.parse(readFileSync(DATA_PATH, 'utf-8'));
  const fetchedAt = new Date().toISOString().slice(0, 10);
  let anyUpdated = false;

  for (const [vendorName, sources] of Object.entries(SOURCES)) {
    const vendor = existing.vendors[vendorName];
    const multi = sources.length > 1;
    const results = [];
    for (const src of sources) {
      const data = await fetchJson(src.url, `${vendorName}/${src.name}`);
      const cidrs = data ? extractCidrs(data) : [];
      if (cidrs.length === 0) continue;
      // A list's previous size, or the vendor's old single list when the lists do not exist yet.
      // A list with no earlier version has no size to shrink from. A vendor that so far had one file
      // (and no `lists`) uses that file's size for its first list only.
      const prev = vendor.lists ? vendor.lists[src.name]?.cidrs?.length || 0 : multi && src !== sources[0] ? 0 : vendor.cidrs?.length || 0;
      validateCidrs(`${vendorName}/${src.name}`, cidrs, prev);
      results.push({ src, cidrs });
    }
    if (results.length === 0) continue;

    if (multi) {
      vendor.lists = vendor.lists || {};
      for (const { src, cidrs } of results) {
        vendor.lists[src.name] = { sourceUrl: src.url, fetchedAt, cidrs };
        console.log(`[ok] ${vendorName}/${src.name}: ${cidrs.length} CIDRs`);
      }
      // Lists that did not refresh keep their old content, so the union never loses a list.
      vendor.cidrs = union(vendor.lists);
      vendor.fetchedAt = fetchedAt;
    } else {
      vendor.cidrs = results[0].cidrs;
      vendor.fetchedAt = fetchedAt;
      console.log(`[ok] ${vendorName}: ${vendor.cidrs.length} CIDRs`);
    }
    anyUpdated = true;
  }

  if (failures.length) {
    // Exit non-zero so the workflow fails visibly instead of leaving stale data unnoticed.
    console.error(`[error] Not refreshed: ${failures.join(', ')}`);
    if (anyUpdated) writeFileSync(DATA_PATH, JSON.stringify(existing, null, 2) + '\n', 'utf-8');
    process.exit(1);
  }

  if (anyUpdated) {
    writeFileSync(DATA_PATH, JSON.stringify(existing, null, 2) + '\n', 'utf-8');
    console.log(`[ok] Written to ${DATA_PATH}`);
  } else {
    console.log('[info] No updates applied.');
  }
}

main().catch(err => {
  console.error('[error]', err.message);
  process.exit(1);
});
