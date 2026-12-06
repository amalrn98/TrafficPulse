import { test } from 'node:test';
import assert from 'node:assert';
import {
  parseEdgeHeaders,
  parseEdgeFromRecord,
  edgeFromCloudflareCf,
  edgeToHeaders,
  fingerprintKey,
  normalizeFingerprint,
  normalizeTlsVersion,
  TrafficClassifier,
  KnownFacts,
  parseKnownFact,
  combineFactInputs,
  FORWARDED_VISITOR_HEADERS,
} from '../src';

const JA4 = 't13d1516h2_8daaf6152771_b0da82dd1658';
const JA3 = '771a3f0c6f1bd6a7c5e3d0d5e5f2c7aa';
const H2 = '1:65536;3:1000;4:6291456;6:262144|15663105|0|m,a,s,p';

test('parseEdgeHeaders reads valid values and drops invalid ones', () => {
  const headers: Record<string, string> = {
    'tp-edge': 'Fastly',
    'tp-ja4': JA4.toUpperCase(),
    'tp-ja3': JA3,
    'tp-h2': H2,
    'tp-tls-version': 'TLSv1.3',
    'tp-alpn': 'h2',
  };
  const e = parseEdgeHeaders((n) => headers[n]);
  assert.deepStrictEqual(e, { source: 'fastly', ja4: JA4, ja3: JA3, h2: H2, tlsVersion: '1.3', alpn: 'h2' });

  const bad = parseEdgeHeaders((n) => ({ 'tp-ja4': 'nonsense', 'tp-ja3': 'xyz', 'tp-h2': '<script>', 'tp-tls-version': '9.9' } as Record<string, string>)[n]);
  assert.strictEqual(bad, undefined);
});

test('parseEdgeHeaders ignores oversized values and unknown sources', () => {
  const e = parseEdgeHeaders((n) => ({ 'tp-edge': 'evil', 'tp-ja4': JA4, 'tp-h2': 'x'.repeat(500) } as Record<string, string>)[n]);
  assert.strictEqual(e?.source, 'other');
  assert.strictEqual(e?.ja4, JA4);
  assert.strictEqual(e?.h2, undefined);
});

test('parseEdgeFromRecord is case-insensitive and takes the first array value', () => {
  const e = parseEdgeFromRecord({ 'TP-JA4': [JA4, 'other'] as unknown as string[] });
  assert.strictEqual(e?.ja4, JA4);
  assert.strictEqual(parseEdgeFromRecord(undefined), undefined);
});

test('edgeFromCloudflareCf: version and protocol on every plan, fingerprints with Bot Management', () => {
  assert.deepStrictEqual(edgeFromCloudflareCf({ tlsVersion: 'TLSv1.3', httpProtocol: 'HTTP/2' }), { source: 'cloudflare', tlsVersion: '1.3', alpn: 'h2' });
  const full = edgeFromCloudflareCf({ tlsVersion: 'TLSv1.2', httpProtocol: 'HTTP/3', botManagement: { ja4: JA4, ja3Hash: JA3 } });
  assert.strictEqual(full?.ja4, JA4);
  assert.strictEqual(full?.ja3, JA3);
  assert.strictEqual(full?.alpn, 'h3');
  assert.strictEqual(edgeFromCloudflareCf(undefined), undefined);
  assert.strictEqual(edgeFromCloudflareCf({}), undefined);
});

test('edgeToHeaders round-trips through parseEdgeHeaders', () => {
  const e = { source: 'akamai' as const, ja4: JA4, h2: H2, tlsVersion: '1.2' as const, alpn: 'http/1.1' as const };
  const h = edgeToHeaders(e);
  assert.deepStrictEqual(parseEdgeHeaders((n) => h[n]), e);
  for (const name of Object.keys(h)) assert.ok((FORWARDED_VISITOR_HEADERS as readonly string[]).includes(name), `${name} is forwarded`);
});

test('fingerprintKey prefers JA4 and normalizers are strict', () => {
  assert.strictEqual(fingerprintKey({ source: 'other', ja4: JA4, ja3: JA3 }), JA4);
  assert.strictEqual(fingerprintKey({ source: 'other', ja3: JA3 }), JA3);
  assert.strictEqual(normalizeFingerprint(` ${JA4.toUpperCase()} `), JA4);
  assert.strictEqual(normalizeFingerprint('abc'), null);
  assert.strictEqual(normalizeTlsVersion('TLSv1.3'), '1.3');
  assert.strictEqual(normalizeTlsVersion('SSLv3'), undefined);
});

test('an approved tls_fingerprint fact labels a request, as inferred and below an IP range', () => {
  const parsed = parseKnownFact({ kind: 'tls_fingerprint', value: JA4.toUpperCase(), data: { actorType: 'automation_tool', actorName: 'Example HTTP client' }, source: 'review_queue' });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const facts = KnownFacts.defaults().merge(combineFactInputs([parsed.input]));
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
  const r = TrafficClassifier.classify({ userAgent: ua, enrichment: { edge: { source: 'fastly', ja4: JA4 } } }, facts);
  assert.strictEqual(r.actorType, 'automation_tool');
  assert.strictEqual(r.verificationStatus, 'inferred');
  assert.strictEqual(r.decidedBy, 'fast_path');
  assert.ok(r.evidence.some((x) => x.startsWith('approved_identifier:tls_fingerprint:')));

  const other = TrafficClassifier.classify({ userAgent: ua, enrichment: { edge: { source: 'fastly', ja4: 't13d1516h2_000000000000_000000000000' } } }, facts);
  assert.notStrictEqual(other.decidedBy, 'fast_path');

  const none = TrafficClassifier.classify({ userAgent: ua }, facts);
  assert.notStrictEqual(none.decidedBy, 'fast_path');
});

test('parseKnownFact rejects a bad tls_fingerprint value', () => {
  const r = parseKnownFact({ kind: 'tls_fingerprint', value: 'not-a-fingerprint', data: { actorType: 'ai_agent', actorName: 'X' } });
  assert.strictEqual(r.ok, false);
});
