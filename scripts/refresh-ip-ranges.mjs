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

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { isIPv4, isIPv6 } from 'net';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_PATH = join(__dirname, '..', 'packages', 'classifier', 'data', 'ip-ranges.json');

function isValidCidr(cidr) {
  if (typeof cidr !== 'string') return false;
  const parts = cidr.split('/');
  if (parts.length !== 2 || !/^\d{1,3}$/.test(parts[1])) return false;
  const [ip, prefixRaw] = parts;
  const prefix = Number(prefixRaw);
  if (isIPv4(ip)) return prefix >= 0 && prefix <= 32;
  if (isIPv6(ip)) return prefix >= 0 && prefix <= 128;
  return false;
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
 * Official range files per vendor. If a vendor has more than one file, each file is stored as a
 * named list under `lists` in the data file, and `cidrs` is the union of those lists.
 * If a vendor has one file, only `cidrs` is stored.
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

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf-8');
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors after write failure.
    }
    throw err;
  }
}

async function main() {
  const existing = JSON.parse(readFileSync(DATA_PATH, 'utf-8'));
  const fetchedAt = new Date().toISOString().slice(0, 10);
  let anyUpdated = false;

  for (const [vendorName, sources] of Object.entries(SOURCES)) {
    const vendor = existing.vendors[vendorName] ?? (existing.vendors[vendorName] = { cidrs: [] });
    const multi = sources.length > 1;
    const results = [];
    for (const src of sources) {
      const data = await fetchJson(src.url, `${vendorName}/${src.name}`);
      const cidrs = data ? extractCidrs(data) : [];
      if (cidrs.length === 0) continue;
      // Use the previous size of the list, or the old single list size when lists do not exist yet.
      // Lists with no earlier version have no baseline to shrink from.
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
      // Lists that did not refresh keep their old content so the union never loses a list.
      vendor.cidrs = union(vendor.lists);
      vendor.fetchedAt = fetchedAt;
    } else {
      vendor.cidrs = results[0].cidrs;
      vendor.fetchedAt = fetchedAt;
      console.log(`[ok] ${vendorName}: ${vendor.cidrs.length} CIDRs`);
    }
    anyUpdated = true;
  }

  if (failures.length > 0) {
    // Abort the write so partial refreshes never overwrite the committed file.
    console.error(`[error] Not refreshed: ${failures.join(', ')}. Aborting write.`);
    process.exit(1);
  }

  if (anyUpdated) {
    writeAtomic(DATA_PATH, JSON.stringify(existing, null, 2) + '\n');
    console.log(`[ok] Written to ${DATA_PATH}`);
  } else {
    console.log('[info] No updates applied.');
  }
}

main().catch(err => {
  console.error('[error]', err.message);
  process.exit(1);
});
