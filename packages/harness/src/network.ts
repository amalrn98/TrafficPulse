import { VERIFIED_NETWORKS, parseIpv4 } from '@trafficpulse/classifier';
import type { NetworkEvidence, RdnsEvidence } from '@trafficpulse/classifier';
import { HarnessCell } from './types';

/**
 * Network facts for one simulated event. The harness cannot send traffic from a
 * vendor's network, so it assigns an address and the matching server-side lookups
 * (ASN, reverse DNS) the ingestion server would have produced. Records built this way
 * are marked `ipSynthetic: true`.
 *
 * Addresses outside vendor ranges come from the documentation blocks (RFC 5737), so a
 * synthetic record can never be mistaken for a real visitor.
 */
export interface SimulatedNetwork {
  ip: string;
  network: NetworkEvidence;
  rdns?: RdnsEvidence;
}

const DATACENTER_BLOCK = '203.0.113.'; // TEST-NET-3
const RESIDENTIAL_BLOCK = '198.51.100.'; // TEST-NET-2

export function simulateNetwork(cell: HarnessCell, sequence: number): SimulatedNetwork {
  const host = (sequence % 250) + 1;
  let ip: string;
  let network: NetworkEvidence;

  switch (cell.ipSource) {
    case 'vendor_published': {
      const addr = addressInVendorRange(cell.label.family, sequence, cell.rangeList);
      if (!addr) throw new Error(`No bundled IPv4 range for ${cell.label.family} (cell ${cell.id})`);
      ip = addr;
      network = { networkType: 'datacenter', basis: 'simulated' };
      break;
    }
    case 'datacenter':
      ip = DATACENTER_BLOCK + host;
      network = { networkType: 'datacenter', asn: cell.asn, basis: 'simulated' };
      break;
    default:
      ip = RESIDENTIAL_BLOCK + host;
      network = { networkType: 'residential_or_mobile', basis: 'simulated' };
  }

  const rdns: RdnsEvidence | undefined = cell.rdnsHost ? { status: 'verified', hostname: cell.rdnsHost } : undefined;
  return { ip, network, rdns };
}

/**
 * Picks an address inside one of the vendor's published IPv4 ranges. With a list name it
 * uses that list, preferring a range no other list of the family contains, so the address
 * belongs to that list alone. Without one it uses the family's first list.
 */
export function addressInVendorRange(family: string, sequence: number, list?: string): string | undefined {
  for (const info of Object.values(VERIFIED_NETWORKS)) {
    if (info.actorFamily !== family) continue;
    const others = new Set<string>();
    let cidrs = info.cidrs;
    if (list) {
      const own = info.lists?.[list];
      if (!own) throw new Error(`No range list ${list} for ${family}`);
      cidrs = own.cidrs;
      for (const [name, l] of Object.entries(info.lists || {})) if (name !== list) l.cidrs.forEach((c) => others.add(c));
    } else if (info.lists) {
      cidrs = Object.values(info.lists)[0].cidrs;
    }
    const ordered = [...cidrs.filter((c) => !others.has(c)), ...cidrs.filter((c) => others.has(c))];
    for (const cidr of ordered) {
      const [base, bitsText] = cidr.split('/');
      const start = parseIpv4(base);
      const bits = Number(bitsText);
      if (start === null || !Number.isInteger(bits)) continue;
      const size = 2 ** (32 - bits);
      // Skip the network and broadcast addresses when the range is large enough.
      const offset = size > 2 ? 1 + (sequence % (size - 2)) : 0;
      return intToIpv4(start + offset);
    }
  }
  return undefined;
}

function intToIpv4(n: number): string {
  return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
}
