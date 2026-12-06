import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gzipSync } from 'zlib';
import { AsnDatabase, describeNetwork, RdnsVerifier, DnsResolver } from '../src/server';
import { KnownFacts } from '../src/facts/known-facts';

// Rows in iptoasn.com format: start, end, ASN, country, description
const FIXTURE_TSV = [
  '1.0.0.0\t1.0.0.255\t13335\tUS\tCLOUDFLARENET',
  '3.0.0.0\t3.127.255.255\t16509\tUS\tAMAZON-02',
  '24.0.0.0\t24.0.255.255\t7922\tUS\tCOMCAST-7922',
  '45.0.0.0\t45.0.0.255\t64496\tDE\tExample Hosting GmbH',
  '10.0.0.0\t10.255.255.255\t0\tNone\tNot routed',
  '2001:db8::\t2001:db8:ffff:ffff:ffff:ffff:ffff:ffff\t15169\tUS\tGOOGLE',
  'garbage line',
  '',
].join('\n');

test('AsnDatabase: IPv4 and IPv6 range lookup', () => {
  const db = AsnDatabase.fromTsv(FIXTURE_TSV);
  assert.strictEqual(db.size, 6);
  assert.strictEqual(db.lookup('3.5.6.7')?.asn, 16509);
  assert.strictEqual(db.lookup('24.0.10.1')?.org, 'COMCAST-7922');
  assert.strictEqual(db.lookup('::ffff:3.5.6.7')?.asn, 16509);
  assert.strictEqual(db.lookup('2001:db8::1')?.asn, 15169);
  assert.strictEqual(db.lookup('2.2.2.2'), undefined);
  assert.strictEqual(db.lookup('3.128.0.0'), undefined);
  assert.strictEqual(db.lookup('not-an-ip'), undefined);
});

test('AsnDatabase.loadFile reads .tsv.gz and returns null for a missing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-asn-'));
  const path = join(dir, 'ip2asn.tsv.gz');
  writeFileSync(path, gzipSync(FIXTURE_TSV));
  const db = AsnDatabase.loadFile(path);
  assert.ok(db);
  assert.strictEqual(db!.lookup('1.0.0.1')?.asn, 13335);
  assert.strictEqual(AsnDatabase.loadFile(join(dir, 'missing.tsv.gz')), null);
});

test('describeNetwork: datacenter, residential and unknown', () => {
  const db = AsnDatabase.fromTsv(FIXTURE_TSV);
  const aws = describeNetwork('3.1.1.1', db);
  assert.strictEqual(aws.networkType, 'datacenter');
  assert.strictEqual(aws.basis, 'hosting_asn_list');
  assert.strictEqual(aws.asn, 16509);

  const byName = describeNetwork('45.0.0.9', db);
  assert.strictEqual(byName.networkType, 'datacenter');
  assert.strictEqual(byName.basis, 'asn_name_keyword');

  assert.strictEqual(describeNetwork('24.0.0.5', db).networkType, 'residential_or_mobile');
  assert.strictEqual(describeNetwork('10.1.2.3', db).basis, 'not_routed');
  assert.strictEqual(describeNetwork('9.9.9.9', db).networkType, 'unknown');
  assert.strictEqual(describeNetwork('3.1.1.1', null).basis, 'no_asn_data');
  assert.strictEqual(describeNetwork(undefined, db).basis, 'invalid_ip');

  // Runtime facts can add hosting networks
  const facts = KnownFacts.defaults().merge({ hostingAsns: [{ asn: 7922, org: 'Comcast (test)', kind: 'vpn_proxy' }] });
  assert.strictEqual(describeNetwork('24.0.0.5', db, facts).networkType, 'vpn_proxy');
});

function fakeResolver(ptr: Record<string, string[] | Error>, forward: Record<string, string[]>, delayMs = 0): DnsResolver & { calls: number } {
  const wait = () => new Promise((r) => setTimeout(r, delayMs));
  const r = {
    calls: 0,
    async reverse(ip: string) {
      r.calls++;
      await wait();
      const v = ptr[ip];
      if (v instanceof Error) throw v;
      if (!v) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
      return v;
    },
    async resolve4(host: string) {
      await wait();
      const v = forward[host];
      if (!v) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
      return v;
    },
    async resolve6(host: string) {
      return this.resolve4(host);
    },
  };
  return r;
}

test('RdnsVerifier: forward-confirmed reverse DNS passes for a real Googlebot', async () => {
  const resolver = fakeResolver(
    { '66.249.66.1': ['crawl-66-249-66-1.googlebot.com'] },
    { 'crawl-66-249-66-1.googlebot.com': ['66.249.66.1'] }
  );
  const v = new RdnsVerifier({ resolver });
  const r = await v.verify('66.249.66.1', 'Googlebot');
  assert.strictEqual(r.status, 'verified');
  assert.strictEqual(r.hostname, 'crawl-66-249-66-1.googlebot.com');

  const again = await v.verify('66.249.66.1', 'Googlebot');
  assert.strictEqual(again.cached, true);
  assert.strictEqual(resolver.calls, 1);
});

test('RdnsVerifier: fails on wrong suffix, forward mismatch and missing PTR', async () => {
  const resolver = fakeResolver(
    {
      '1.1.1.1': ['fake.googlebot.com.attacker.net'],
      '2.2.2.2': ['crawl.googlebot.com'],
    },
    { 'crawl.googlebot.com': ['66.249.66.9'] }
  );
  const v = new RdnsVerifier({ resolver });
  assert.strictEqual((await v.verify('1.1.1.1', 'Googlebot')).reason, 'suffix_mismatch');
  assert.strictEqual((await v.verify('2.2.2.2', 'Googlebot')).reason, 'forward_mismatch');
  const none = await v.verify('3.3.3.3', 'Googlebot');
  assert.strictEqual(none.status, 'failed');
  assert.strictEqual(none.reason, 'no_ptr_record');
});

test('RdnsVerifier: not applicable for crawlers without published rDNS', async () => {
  const v = new RdnsVerifier({ resolver: fakeResolver({}, {}) });
  assert.strictEqual((await v.verify('1.2.3.4', 'GPTBot')).status, 'not_applicable');
  assert.strictEqual((await v.verify('nope', 'Googlebot')).reason, 'invalid_ip');
});

test('RdnsVerifier: timeouts and errors are reported and not cached', async () => {
  const slow = fakeResolver({ '66.249.66.1': ['crawl.googlebot.com'] }, { 'crawl.googlebot.com': ['66.249.66.1'] }, 100);
  const v = new RdnsVerifier({ resolver: slow, timeoutMs: 20 });
  const r = await v.verify('66.249.66.1', 'Googlebot');
  assert.strictEqual(r.status, 'error');
  assert.strictEqual(r.reason, 'timeout');

  const broken = fakeResolver({ '66.249.66.1': Object.assign(new Error('servfail'), { code: 'ESERVFAIL' }) }, {});
  const v2 = new RdnsVerifier({ resolver: broken });
  assert.strictEqual((await v2.verify('66.249.66.1', 'Googlebot')).reason, 'lookup_error');
  await v2.verify('66.249.66.1', 'Googlebot');
  assert.strictEqual(broken.calls, 2, 'errors must not be cached');
});

test('RdnsVerifier: failed results expire after the negative TTL', async () => {
  let now = 1_000_000;
  const resolver = fakeResolver({}, {});
  const v = new RdnsVerifier({ resolver, negativeTtlMs: 1000, now: () => now });
  await v.verify('5.5.5.5', 'Bingbot');
  await v.verify('5.5.5.5', 'Bingbot');
  assert.strictEqual(resolver.calls, 1);
  now += 1001;
  await v.verify('5.5.5.5', 'Bingbot');
  assert.strictEqual(resolver.calls, 2);
});

test('RdnsVerifier: concurrent lookups for one IP share a single query', async () => {
  const resolver = fakeResolver({ '66.249.66.1': ['crawl.googlebot.com'] }, { 'crawl.googlebot.com': ['66.249.66.1'] }, 10);
  const v = new RdnsVerifier({ resolver });
  const results = await Promise.all([1, 2, 3].map(() => v.verify('66.249.66.1', 'Googlebot')));
  assert.ok(results.every((r) => r.status === 'verified'));
  assert.strictEqual(resolver.calls, 1);
});

test('describeNetwork: networks seen in real-agent run 2 count as hosting', () => {
  const db = AsnDatabase.fromTsv(
    [
      '46.0.0.0\t46.0.0.255\t136907\tSG\tHWCLOUDS-AS-AP HUAWEI CLOUDS',
      '47.0.0.0\t47.0.0.255\t60068\tGB\tCDN77 _',
      '48.0.0.0\t48.0.0.255\t64500\tUS\tEXAMPLE-CDN77-NET',
      '49.0.0.0\t49.0.0.255\t64501\tUS\tExample Clouds Ltd',
    ].join('\n'),
  );
  assert.strictEqual(describeNetwork('46.0.0.1', db).networkType, 'datacenter');
  assert.strictEqual(describeNetwork('47.0.0.1', db).networkType, 'vpn_proxy');
  assert.strictEqual(describeNetwork('48.0.0.1', db).basis, 'asn_name_keyword');
  assert.strictEqual(describeNetwork('49.0.0.1', db).basis, 'asn_name_keyword');
});
