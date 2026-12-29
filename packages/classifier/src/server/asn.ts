import { readFileSync, existsSync } from 'fs';
import { gunzipSync } from 'zlib';
import { parseIpv4, parseIpv6 } from '../ip-ranges';
import { KnownFacts, getDefaultKnownFacts } from '../facts/known-facts';
import { NetworkKind } from '../facts/types';

/**
 * Offline IP-to-ASN lookup.
 *
 * Data format: the iptoasn.com "ip2asn" TSV (public domain, PDDL), optionally gzipped:
 *   range_start <TAB> range_end <TAB> AS_number <TAB> country_code <TAB> AS_description
 * Download it with `node scripts/refresh-asn-db.mjs`. The file is not stored in git.
 */

export interface AsnRecord {
  asn: number;
  org: string;
  country: string;
}

export type NetworkType = 'datacenter' | 'vpn_proxy' | 'residential_or_mobile' | 'unknown';

export interface NetworkInfo {
  asn?: number;
  org?: string;
  country?: string;
  networkType: NetworkType;
  /** Why networkType was chosen, e.g. "hosting_asn_list" or "asn_name_keyword". */
  basis: 'hosting_asn_list' | 'asn_name_keyword' | 'asn_not_hosting' | 'no_asn_data' | 'not_routed' | 'invalid_ip';
}

/** AS names that indicate servers rather than home or mobile users. */
const HOSTING_NAME_PATTERN =
  /\b(hosting|host|cloud|clouds|server|servers|datacenter|data center|data-center|colo|colocation|vps|dedicated|compute|cdn\d*)\b/i;

export class AsnDatabase {
  private constructor(
    private readonly v4Start: Uint32Array,
    private readonly v4End: Uint32Array,
    private readonly v4Rec: Uint32Array,
    private readonly v6Start: bigint[],
    private readonly v6End: bigint[],
    private readonly v6Rec: Uint32Array,
    private readonly records: AsnRecord[],
    readonly loadedFrom: string
  ) {}

  get size(): number {
    return this.v4Start.length + this.v6Start.length;
  }

  /** Parses ip2asn TSV text. Lines that cannot be parsed are skipped. */
  static fromTsv(text: string, loadedFrom = 'inline'): AsnDatabase {
    const recordIndex = new Map<string, number>();
    const records: AsnRecord[] = [];
    const v4: Array<[number, number, number]> = [];
    const v6: Array<[bigint, bigint, number]> = [];

    let lineStart = 0;
    while (lineStart < text.length) {
      let lineEnd = text.indexOf('\n', lineStart);
      if (lineEnd === -1) lineEnd = text.length;
      const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
      lineStart = lineEnd + 1;
      if (!line || line.startsWith('#')) continue;

      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const asnStr = parts[2].trim();
      if (!/^\d+$/.test(asnStr)) continue;
      const asn = Number(asnStr);
      if (!Number.isSafeInteger(asn) || asn < 0) continue;
      const country = (parts[3] || '').trim();
      const org = (parts[4] || '').trim();

      const key = `${asn}\u0000${org}\u0000${country}`;
      let idx = recordIndex.get(key);
      if (idx === undefined) {
        idx = records.length;
        records.push({ asn, org, country });
        recordIndex.set(key, idx);
      }

      if (parts[0].includes(':')) {
        const s = parseIpv6(parts[0]);
        const e = parseIpv6(parts[1]);
        if (s !== null && e !== null && s <= e) v6.push([s, e, idx]);
      } else {
        const s = parseIpv4(parts[0]);
        const e = parseIpv4(parts[1]);
        if (s !== null && e !== null && s <= e) v4.push([s, e, idx]);
      }
    }

    v4.sort((a, b) => a[0] - b[0]);
    v6.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

    return new AsnDatabase(
      Uint32Array.from(v4, (r) => r[0]),
      Uint32Array.from(v4, (r) => r[1]),
      Uint32Array.from(v4, (r) => r[2]),
      v6.map((r) => r[0]),
      v6.map((r) => r[1]),
      Uint32Array.from(v6, (r) => r[2]),
      records,
      loadedFrom
    );
  }

  /** Load a .tsv or .tsv.gz file. Return null when the file is missing or unreadable. */
  static loadFile(path: string): AsnDatabase | null {
    if (!existsSync(path)) return null;
    try {
      const raw = readFileSync(path);
      const text = path.endsWith('.gz')
        ? gunzipSync(raw, { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8')
        : raw.toString('utf8');
      return AsnDatabase.fromTsv(text, path);
    } catch {
      return null;
    }
  }

  lookup(ip: string): AsnRecord | undefined {
    const trimmed = ip.trim();
    const mapped = trimmed.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
    const v4 = parseIpv4(mapped ? mapped[1] : trimmed);
    if (v4 !== null) {
      const i = upperBound(this.v4Start.length, (k) => this.v4Start[k] <= v4) - 1;
      if (i >= 0 && v4 <= this.v4End[i]) return this.records[this.v4Rec[i]];
      return undefined;
    }
    const v6 = parseIpv6(trimmed);
    if (v6 !== null) {
      const i = upperBound(this.v6Start.length, (k) => this.v6Start[k] <= v6) - 1;
      if (i >= 0 && v6 <= this.v6End[i]) return this.records[this.v6Rec[i]];
    }
    return undefined;
  }
}

/** Index of the first element for which pred is false (pred must be monotone). */
function upperBound(n: number, pred: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pred(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function kindToNetworkType(kind: NetworkKind): NetworkType {
  return kind === 'vpn_proxy' ? 'vpn_proxy' : 'datacenter';
}

/**
 * Describes the network an IP belongs to. Works without an ASN database too: it then
 * reports networkType "unknown", which the scorer treats as no evidence.
 */
export function describeNetwork(
  ip: string | undefined,
  db: AsnDatabase | null,
  facts: KnownFacts = getDefaultKnownFacts()
): NetworkInfo {
  if (!ip || (parseIpv4(ip) === null && parseIpv6(ip) === null)) {
    return { networkType: 'unknown', basis: 'invalid_ip' };
  }
  if (!db) return { networkType: 'unknown', basis: 'no_asn_data' };

  const rec = db.lookup(ip);
  if (!rec) return { networkType: 'unknown', basis: 'no_asn_data' };
  if (rec.asn === 0) return { networkType: 'unknown', basis: 'not_routed', country: rec.country || undefined };

  const base = { asn: rec.asn, org: rec.org || undefined, country: rec.country || undefined };
  const hosting = facts.hostingAsn(rec.asn);
  if (hosting) return { ...base, networkType: kindToNetworkType(hosting.kind), basis: 'hosting_asn_list' };
  if (HOSTING_NAME_PATTERN.test(rec.org)) return { ...base, networkType: 'datacenter', basis: 'asn_name_keyword' };
  return { ...base, networkType: 'residential_or_mobile', basis: 'asn_not_hosting' };
}
