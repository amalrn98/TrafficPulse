import { ActorFamily } from './types';

// Imported statically so every bundler (Next.js, Workers, esbuild) includes the data.
// Reading it from disk at runtime failed inside bundled servers, which silently
// turned IP verification off.
import ipRangeData from '../data/ip-ranges.json';

/**
 * CIDR blocks and IP ranges for major crawler and AI organizations.
 * Data lives in packages/classifier/data/ip-ranges.json.
 * Refresh the data file with: node scripts/refresh-ip-ranges.mjs
 */
export interface ProviderRangeInfo {
  actorFamily: ActorFamily;
  organization: string;
  /** Every published range of the family: the union of the named lists, or the one list. */
  cidrs: string[];
  /** The named lists a family publishes separately (for example GPTBot, OAI-SearchBot, ChatGPT-User). */
  lists?: Record<string, { cidrs: string[]; source: string; lastUpdated: string }>;
  source: string;
  lastUpdated: string;
}

interface IpRangeDataFile {
  schemaVersion: string;
  vendors: Record<string, {
    actorFamily: string;
    organization: string;
    cidrs: string[];
    lists?: Record<string, { cidrs: string[]; sourceUrl: string; fetchedAt: string }>;
    sourceUrl: string;
    fetchedAt: string;
    notes?: string;
  }>;
}

function loadVerifiedNetworks(data: IpRangeDataFile): Record<string, ProviderRangeInfo> {
  const result: Record<string, ProviderRangeInfo> = {};
  for (const [key, vendor] of Object.entries(data.vendors || {})) {
    const lists = vendor.lists
      ? Object.fromEntries(Object.entries(vendor.lists).map(([name, l]) => [name, { cidrs: l.cidrs, source: l.sourceUrl, lastUpdated: l.fetchedAt }]))
      : undefined;
    result[key] = {
      actorFamily: vendor.actorFamily as ActorFamily,
      organization: vendor.organization,
      cidrs: vendor.cidrs,
      ...(lists ? { lists } : {}),
      source: vendor.sourceUrl,
      lastUpdated: vendor.fetchedAt,
    };
  }
  return result;
}

export const VERIFIED_NETWORKS: Record<string, ProviderRangeInfo> = loadVerifiedNetworks(ipRangeData as IpRangeDataFile);

/**
 * Parses an IPv4 string into a 32-bit unsigned integer.
 * Returns null if the format is invalid or out of range.
 */
export function parseIpv4(ip: string): number | null {
  const trimmed = ip.trim();
  const match = trimmed.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return null;

  const octets = [match[1], match[2], match[3], match[4]];
  for (const part of octets) {
    if (part.length > 1 && part.startsWith('0')) return null;
  }
  const nums = octets.map(Number);
  for (const octet of nums) {
    if (octet < 0 || octet > 255) return null;
  }

  return (((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0);
}

/**
 * Normalise and convert an IPv6 string into a 128-bit BigInt.
 * Supports IPv4-mapped addresses (::ffff:192.0.2.1) and standard shorthand.
 * Returns null if invalid.
 */
export function parseIpv6(ip: string): bigint | null {
  let cleaned = ip.trim().toLowerCase();

  // Remove zone index if present, for example fe80::1%eth0.
  const zoneIndex = cleaned.indexOf('%');
  if (zoneIndex !== -1) {
    cleaned = cleaned.substring(0, zoneIndex);
  }

  // Handle IPv4-mapped IPv6 addresses such as ::ffff:192.0.2.1.
  const v4Match = cleaned.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Match) {
    const v4Int = parseIpv4(v4Match[2]);
    if (v4Int === null) return null;
    const hi16 = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo16 = (v4Int & 0xffff).toString(16);
    cleaned = `${v4Match[1]}${hi16}:${lo16}`;
  }

  if (!/^[0-9a-f:]+$/.test(cleaned)) return null;

  const doubleColonCount = (cleaned.match(/::/g) || []).length;
  if (doubleColonCount > 1) return null;

  let parts: string[];
  if (doubleColonCount === 1) {
    const [left, right] = cleaned.split('::');
    const leftParts = left ? left.split(':') : [];
    const rightParts = right ? right.split(':') : [];
    const missing = 8 - (leftParts.length + rightParts.length);
    if (missing < 1) return null;
    const mid = new Array(missing).fill('0');
    parts = [...leftParts, ...mid, ...rightParts];
  } else {
    parts = cleaned.split(':');
  }

  if (parts.length !== 8) return null;

  let result = 0n;
  for (const part of parts) {
    if (part.length === 0 || part.length > 4) return null;
    const val = parseInt(part, 16);
    if (isNaN(val) || val < 0 || val > 0xffff) return null;
    result = (result << 16n) | BigInt(val);
  }

  return result;
}

function unwrapMappedIpv4(ip: string): string {
  const mapped = ip.trim().match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return mapped ? mapped[1] : ip.trim();
}

/**
 * Check whether an IP address falls within a CIDR network.
 */
export function isIpInCidr(ip: string, cidr: string): boolean {
  if (!ip || !cidr) return false;

  const parts = cidr.trim().split('/');
  if (parts.length > 2) return false;
  const [rawBaseIp, prefixStr] = parts;
  if (!rawBaseIp) return false;
  if (prefixStr !== undefined && !/^\d+$/.test(prefixStr)) return false;

  const ipTrimmed = ip.trim();
  const baseIsV4 = !rawBaseIp.includes(':');
  const ipIsV4 = !ipTrimmed.includes(':');

  // Match IPv4 and IPv4-mapped IPv6 addresses against IPv4 CIDRs.
  if (baseIsV4) {
    const effectiveIp = ipIsV4 ? ipTrimmed : unwrapMappedIpv4(ipTrimmed);
    if (effectiveIp.includes(':')) return false;
    const ipNum = parseIpv4(effectiveIp);
    const baseNum = parseIpv4(rawBaseIp);
    if (ipNum === null || baseNum === null) return false;

    const prefix = prefixStr !== undefined ? Number(prefixStr) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;

    if (prefix === 0) return true;
    const mask = (~0 << (32 - prefix)) >>> 0;
    return (ipNum & mask) === (baseNum & mask);
  }

  // Match IPv6 addresses against IPv6 CIDRs. Convert bare IPv4 only when CIDR is IPv4-mapped.
  let ipBig = ipIsV4 ? null : parseIpv6(ipTrimmed);
  const baseBig = parseIpv6(rawBaseIp);
  if (baseBig === null) return false;
  if (ipBig === null && ipIsV4) {
    const v4 = parseIpv4(ipTrimmed);
    if (v4 === null) return false;
    ipBig = (0xffffn << 32n) | BigInt(v4);
  }
  if (ipBig === null) return false;

  const prefix = prefixStr !== undefined ? Number(prefixStr) : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;

  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return (ipBig >> shift) === (baseBig >> shift);
}

/**
 * Check whether an IP address matches any CIDR in the list.
 */
export function matchIpToCidrs(ip: string, cidrs: string[]): { matches: boolean; matchedCidr?: string } {
  for (const cidr of cidrs) {
    if (isIpInCidr(ip, cidr)) {
      return { matches: true, matchedCidr: cidr };
    }
  }
  return { matches: false };
}

/**
 * Verifies if an IP belongs to the network ranges associated with an actor family.
 */
export function verifyIpOrigin(ip?: string, actorFamily?: ActorFamily): boolean {
  if (!ip || !actorFamily) return false;
  const info = VERIFIED_NETWORKS[actorFamily];
  if (!info) return false;

  return matchIpToCidrs(ip, info.cidrs).matches;
}

/**
 * Detailed IP verification with matched CIDR details.
 */
export function inspectIpOrigin(
  ip?: string,
  actorFamily?: ActorFamily
): { verified: boolean; matchedCidr?: string; actorFamily?: ActorFamily } {
  if (!ip || !actorFamily) return { verified: false };
  const info = VERIFIED_NETWORKS[actorFamily];
  if (!info) return { verified: false };

  const res = matchIpToCidrs(ip, info.cidrs);
  return {
    verified: res.matches,
    matchedCidr: res.matchedCidr,
    actorFamily,
  };
}
