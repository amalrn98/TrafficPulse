import { test } from 'node:test';
import assert from 'node:assert';
import { generateKeyPairSync, sign, KeyObject } from 'crypto';
import { prepareWebBotAuth, checkSignatureWindow, httpsOrigin } from '../src/web-bot-auth';
import { WebBotAuthVerifier, DirectoryFetcher, jwkThumbprint } from '../src/server/web-bot-auth';
import { TrafficClassifier } from '../src/classifier';
import { REASON_CODES } from '../src/types';
import { KnownFacts, getDefaultKnownFacts } from '../src/facts/known-facts';
import { parseKnownFact } from '../src/facts/parse';

const NOW = 1_796_000_000; // seconds
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function keypair(): { pub: KeyObject; priv: KeyObject; x: string; kid: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  return { pub: publicKey, priv: privateKey, x, kid: jwkThumbprint(x) };
}

/** Signs like ChatGPT agent (plain string Signature-Agent) or Google-Agent (dictionary form). */
function signedHeaders(opts: { priv: KeyObject; kid: string; agent: string; host: string; dictLabel?: string; created?: number; expires?: number; tamperHost?: string; nonce?: string }) {
  const created = opts.created ?? NOW - 10;
  const expires = opts.expires ?? NOW + 300;
  const label = opts.dictLabel || 'sig1';
  const agentHeader = opts.dictLabel ? `${label}="${opts.agent}"` : `"${opts.agent}"`;
  const agentComponent = opts.dictLabel ? `"signature-agent";key="${label}"` : '"signature-agent"';
  const params = `("@authority" ${agentComponent});created=${created};expires=${expires};keyid="${opts.kid}";alg="ed25519";tag="web-bot-auth"${opts.nonce ? `;nonce="${opts.nonce}"` : ''}`;
  const base = [`"@authority": ${opts.tamperHost || opts.host}`, `${agentComponent}: "${opts.agent}"`, `"@signature-params": ${params}`].join('\n');
  const sig = sign(null, Buffer.from(base), opts.priv).toString('base64');
  return {
    host: opts.host,
    'signature-agent': agentHeader,
    'signature-input': `${label}=${params}`,
    signature: `${label}=:${sig}:`,
  };
}

function fakeFetch(directories: Record<string, unknown>, calls: string[] = []): DirectoryFetcher {
  return async (url) => {
    calls.push(url);
    const body = directories[url];
    if (body === undefined) return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    return { ok: true, status: 200, headers: { get: (n: string) => (n === 'cache-control' ? 'max-age=3600' : null) }, text: async () => JSON.stringify(body) };
  };
}

const CHATGPT_DIR = 'https://chatgpt.com/.well-known/http-message-signatures-directory';

test('prepareWebBotAuth builds the RFC 9421 signature base for both Signature-Agent forms', () => {
  const k = keypair();
  const plain = prepareWebBotAuth({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host: 'shop.example.com' }), authority: 'Shop.Example.com:443' });
  assert.ok(plain.ok);
  if (!plain.ok) return;
  assert.strictEqual(plain.sig.agent, 'https://chatgpt.com');
  assert.strictEqual(plain.sig.keyid, k.kid);
  assert.match(plain.sig.base, /^"@authority": shop\.example\.com\n"signature-agent": "https:\/\/chatgpt\.com"\n"@signature-params": \("@authority" "signature-agent"\);created=/);

  const dict = prepareWebBotAuth({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://agent.bot.goog', host: 'shop.example.com', dictLabel: 'g' }), authority: 'shop.example.com' });
  assert.ok(dict.ok);
  if (!dict.ok) return;
  assert.strictEqual(dict.sig.label, 'g');
  assert.strictEqual(dict.sig.agent, 'https://agent.bot.goog');
  assert.ok(dict.sig.base.includes('\n"signature-agent";key="g": "https://agent.bot.goog"\n'));
});

test('prepareWebBotAuth rejects unsigned, untagged, non-https and malformed input', () => {
  assert.deepStrictEqual(prepareWebBotAuth({ headers: {} }), { ok: false, status: 'not_signed', reason: 'no_signature_headers' });
  const untagged = prepareWebBotAuth({ headers: { 'signature-input': 'a=("@authority");keyid="k"', signature: 'a=:AAAA:' }, authority: 'x.test' });
  assert.ok(!untagged.ok && untagged.status === 'not_signed');
  const http = prepareWebBotAuth({
    headers: { 'signature-agent': '"http://agent.test"', 'signature-input': 'a=("@authority" "signature-agent");keyid="k";expires=1;tag="web-bot-auth"', signature: 'a=:AAAA:' },
    authority: 'x.test',
  });
  assert.ok(!http.ok && http.reason === 'signature_agent_not_https');
  for (const bad of ['a=(', 'a=("@authority"', '=x', 'a=:not base64!:', 'a="unterminated']) {
    const r = prepareWebBotAuth({ headers: { 'signature-input': bad, signature: 'a=:AAAA:' }, authority: 'x.test' });
    assert.ok(!r.ok, bad);
  }
  const noAuthority = prepareWebBotAuth({
    headers: { 'signature-agent': '"https://agent.test"', 'signature-input': 'a=("signature-agent");keyid="k";expires=1;tag="web-bot-auth"', signature: 'a=:AAAA:' },
    authority: 'x.test',
  });
  assert.ok(!noAuthority.ok && noAuthority.reason === 'authority_not_covered');
  const unsupported = prepareWebBotAuth({
    headers: { 'signature-agent': '"https://agent.test"', 'signature-input': 'a=("@authority" "signature-agent" "@query");keyid="k";expires=1;tag="web-bot-auth"', signature: 'a=:AAAA:' },
    authority: 'x.test',
  });
  assert.ok(!unsupported.ok && unsupported.status === 'unsupported');
});

test('signature window and origin helpers', () => {
  assert.strictEqual(checkSignatureWindow({ created: NOW - 10, expires: NOW + 10 }, NOW), 'ok');
  assert.strictEqual(checkSignatureWindow({ created: NOW - 1000, expires: NOW - 500 }, NOW), 'expired');
  assert.strictEqual(checkSignatureWindow({ created: NOW + 500, expires: NOW + 1000 }, NOW), 'not_yet_valid');
  assert.strictEqual(checkSignatureWindow({ created: NOW, expires: NOW + 2 * 86400 }, NOW), 'too_long');
  assert.strictEqual(checkSignatureWindow({ created: NOW }, NOW), 'no_expiry');
  assert.strictEqual(httpsOrigin('https://ChatGPT.com/path'), 'https://chatgpt.com');
  assert.strictEqual(httpsOrigin('https://user:pw@agent.test'), undefined);
  assert.strictEqual(httpsOrigin('not a url'), undefined);
});

test('verifier: valid signature from a listed agent is verified; tampering and wrong keys fail', async () => {
  const k = keypair();
  const other = keypair();
  const calls: string[] = [];
  const v = new WebBotAuthVerifier({ fetch: fakeFetch({ [CHATGPT_DIR]: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: k.x }] } }, calls), now: () => NOW * 1000 });
  const host = 'shop.example.com';

  const ok = await v.verify({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host }), authority: host });
  assert.deepStrictEqual(ok, { agent: 'https://chatgpt.com', keyid: k.kid, status: 'verified', reason: 'no_nonce' });

  // Replayed on another site: @authority differs
  const replay = await v.verify({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host }), authority: 'other.example.com' });
  assert.strictEqual(replay?.status, 'invalid');

  // Signed with a key that is not in the directory, but claims a listed keyid
  const forged = await v.verify({ headers: signedHeaders({ priv: other.priv, kid: k.kid, agent: 'https://chatgpt.com', host }), authority: host });
  assert.strictEqual(forged?.status, 'invalid');

  const unknownKey = await v.verify({ headers: signedHeaders({ priv: other.priv, kid: other.kid, agent: 'https://chatgpt.com', host }), authority: host });
  assert.strictEqual(unknownKey?.status, 'unknown_key');

  const expired = await v.verify({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host, created: NOW - 1000, expires: NOW - 600 }), authority: host });
  assert.strictEqual(expired?.status, 'expired');

  // The directory was fetched once and cached
  assert.deepStrictEqual(calls, [CHATGPT_DIR]);

  assert.strictEqual(await v.verify({ headers: { host }, authority: host }), undefined);
});

test('verifier never fetches an unlisted Signature-Agent, and reports directory failures as error', async () => {
  const k = keypair();
  const calls: string[] = [];
  const v = new WebBotAuthVerifier({ fetch: fakeFetch({}, calls), now: () => NOW * 1000 });
  const unlisted = await v.verify({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://169.254.169.254', host: 'a.test' }), authority: 'a.test' });
  assert.strictEqual(unlisted?.status, 'unlisted_agent');
  assert.deepStrictEqual(calls, []);

  const down = await v.verify({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host: 'a.test' }), authority: 'a.test' });
  assert.deepStrictEqual(down, { agent: 'https://chatgpt.com', keyid: k.kid, status: 'error', reason: 'directory_http_404' });

  const throwing = new WebBotAuthVerifier({ fetch: async () => { throw new Error('boom'); }, now: () => NOW * 1000 });
  const r = await throwing.verify({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host: 'a.test' }), authority: 'a.test' });
  assert.strictEqual(r?.reason, 'directory_unreachable');
});

test('classifier: a verified signature is a verified agent with vendor and mode, even with a plain Chrome UA', () => {
  const r = TrafficClassifier.classify({
    userAgent: CHROME,
    ip: '203.0.113.5',
    enrichment: { signature: { status: 'verified', agent: 'https://chatgpt.com', keyid: 'k' } },
  });
  assert.strictEqual(r.actorType, 'ai_agent');
  assert.strictEqual(r.actorName, 'ChatGPT agent');
  assert.strictEqual(r.actorFamily, 'OpenAI');
  assert.strictEqual(r.verificationStatus, 'verified');
  assert.strictEqual(r.decidedBy, 'fast_path');
  assert.strictEqual(r.vendorId, 'openai');
  assert.strictEqual(r.agentMode, 'browser_agent');
  assert.ok(r.reasonCodes.includes('SIGNED_AGENT_VERIFIED'));

  const google = TrafficClassifier.classify({ userAgent: CHROME, enrichment: { signature: { status: 'verified', agent: 'https://agent.bot.goog' } } });
  assert.strictEqual(google.actorName, 'Google-Agent');
  assert.strictEqual(google.vendorId, 'google');
});

test('classifier: failed or unlisted signatures count against a human label', () => {
  const headers = { 'accept-language': 'en-US', 'sec-ch-ua': '"Chromium";v="131"', accept: 'text/html' };
  const base = TrafficClassifier.classify({ userAgent: CHROME, headers });
  const failed = TrafficClassifier.classify({ userAgent: CHROME, headers, enrichment: { signature: { status: 'invalid', agent: 'https://chatgpt.com' } } });
  const unlisted = TrafficClassifier.classify({ userAgent: CHROME, headers, enrichment: { signature: { status: 'unlisted_agent', agent: 'https://agent.test' } } });
  const err = TrafficClassifier.classify({ userAgent: CHROME, headers, enrichment: { signature: { status: 'error', agent: 'https://chatgpt.com' } } });
  assert.ok((failed.scores?.human_browser ?? 0) < (base.scores?.human_browser ?? 0));
  assert.ok((unlisted.scores?.human_browser ?? 1) < (base.scores?.human_browser ?? 0));
  assert.ok(failed.evidence.some((e) => e.startsWith('signed_agent_failed:invalid')));
  assert.notStrictEqual(failed.verificationStatus, 'verified');
  // A directory outage is not evidence either way
  assert.deepStrictEqual(err.scores, base.scores);

  // Declared crawler with a failing signature is downgraded from claimed
  const declared = TrafficClassifier.classify({ userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot', enrichment: { signature: { status: 'invalid', agent: 'https://chatgpt.com' } } });
  assert.strictEqual(declared.verificationStatus, 'unverified');
  assert.ok(declared.reasonCodes.includes('SIGNED_AGENT_FAILED'));
});

test('signature agents can be added as known facts and the verifier then trusts them', async () => {
  const parsed = parseKnownFact({ kind: 'signature_agent', value: 'https://agent.example.org', data: { actorType: 'ai_agent', actorName: 'Example Agent', actorFamily: 'AutonomousAgent' } });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.ok(!parseKnownFact({ kind: 'signature_agent', value: 'http://agent.example.org', data: { actorType: 'ai_agent', actorName: 'X', actorFamily: 'AutonomousAgent' } }).ok);
  assert.ok(!parseKnownFact({ kind: 'signature_agent', value: 'https://agent.example.org/path', data: { actorType: 'ai_agent', actorName: 'X', actorFamily: 'AutonomousAgent' } }).ok);
  const facts: KnownFacts = getDefaultKnownFacts().merge(parsed.input);
  const k = keypair();
  const v = new WebBotAuthVerifier({ fetch: fakeFetch({ 'https://agent.example.org/.well-known/http-message-signatures-directory': { keys: [{ kty: 'OKP', crv: 'Ed25519', x: k.x }] } }), now: () => NOW * 1000 });
  const r = await v.verify({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://agent.example.org', host: 'a.test' }), authority: 'a.test' }, facts);
  assert.strictEqual(r?.status, 'verified');
  const c = TrafficClassifier.classify({ userAgent: CHROME, enrichment: { signature: r! } }, facts);
  assert.strictEqual(c.actorName, 'Example Agent');
  assert.strictEqual(c.verificationStatus, 'verified');
});

test('verifier: a nonce used twice inside its window is a replay; a retry of the same event is not', async () => {
  const k = keypair();
  let nowMs = NOW * 1000;
  const v = new WebBotAuthVerifier({ fetch: fakeFetch({ [CHATGPT_DIR]: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: k.x }] } }), now: () => nowMs, nonceCapacity: 3 });
  const host = 'shop.example.com';
  const req = (nonce?: string, eventId?: string, expires?: number) => ({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host, nonce, expires }), authority: host, eventId });

  assert.strictEqual((await v.verify(req('n1', 'e1')))?.status, 'verified');
  const again = await v.verify(req('n1', 'e2'));
  assert.strictEqual(again?.status, 'replayed');
  assert.strictEqual(again?.reason, 'nonce_reused');
  // The same event again (a middleware retry) is not a replay
  assert.strictEqual((await v.verify(req('n1', 'e1')))?.status, 'verified');
  // A different nonce is fine, and a request with no nonce is never tracked
  assert.strictEqual((await v.verify(req('n2', 'e3')))?.status, 'verified');
  assert.strictEqual((await v.verify(req(undefined, 'e4')))?.status, 'verified');
  assert.strictEqual((await v.verify(req(undefined, 'e5')))?.status, 'verified');

  // Capacity 3: n3 and n4 push n1 out, so n1 can be replayed again (the documented limit)
  assert.strictEqual((await v.verify(req('n3', 'e6')))?.status, 'verified');
  assert.strictEqual((await v.verify(req('n4', 'e7')))?.status, 'verified');
  assert.strictEqual((await v.verify(req('n1', 'e8')))?.status, 'verified');

  // Once the signature is past its window it is `expired`, whatever the table holds
  nowMs += 10 * 60 * 1000;
  const late = await v.verify(req('n4', 'e9', NOW + 300));
  assert.strictEqual(late?.status, 'expired');
});

test('verifier: a forged signature never records its nonce, and tracking can be turned off', async () => {
  const k = keypair();
  const other = keypair();
  const dir = { [CHATGPT_DIR]: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: k.x }] } };
  const v = new WebBotAuthVerifier({ fetch: fakeFetch(dir), now: () => NOW * 1000 });
  const host = 'shop.example.com';
  const forged = { headers: signedHeaders({ priv: other.priv, kid: k.kid, agent: 'https://chatgpt.com', host, nonce: 'x1' }), authority: host };
  assert.strictEqual((await v.verify(forged))?.status, 'invalid');
  const real = { headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host, nonce: 'x1' }), authority: host };
  assert.strictEqual((await v.verify(real))?.status, 'verified');

  const off = new WebBotAuthVerifier({ fetch: fakeFetch(dir), now: () => NOW * 1000, nonceCapacity: 0 });
  assert.strictEqual((await off.verify(real))?.status, 'verified');
  assert.strictEqual((await off.verify(real))?.status, 'verified');
});

test('classifier: a replayed signature counts as a failed signature, not a verified agent', () => {
  const r = TrafficClassifier.classify({
    userAgent: CHROME,
    headers: { 'sec-fetch-mode': 'navigate' },
    enrichment: { signature: { status: 'replayed', agent: 'https://chatgpt.com', reason: 'nonce_reused' } },
  });
  assert.ok(r.reasonCodes.includes(REASON_CODES.SIGNED_AGENT_FAILED));
  assert.notStrictEqual(r.verificationStatus, 'verified');
});

test('verifier: an injected nonce store decides replays, and a store that fails fails closed', async () => {
  const k = keypair();
  const seen: string[] = [];
  const store = {
    async claim(key: string, _expires: number, eventId: string | undefined) {
      seen.push(`${key.split('\n').pop()}:${eventId}`);
      return seen.length === 1 ? ('new' as const) : ('replay' as const);
    },
  };
  const dir = { [CHATGPT_DIR]: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: k.x }] } };
  const host = 'shop.example.com';
  const req = (nonce: string, eventId: string) => ({ headers: signedHeaders({ priv: k.priv, kid: k.kid, agent: 'https://chatgpt.com', host, nonce }), authority: host, eventId });
  const v = new WebBotAuthVerifier({ fetch: fakeFetch(dir), now: () => NOW * 1000, nonceStore: store });
  assert.strictEqual((await v.verify(req('s1', 'e1')))?.status, 'verified');
  assert.strictEqual((await v.verify(req('s1', 'e2')))?.status, 'replayed');
  assert.deepStrictEqual(seen, ['s1:e1', 's1:e2']);

  const broken = new WebBotAuthVerifier({ fetch: fakeFetch(dir), now: () => NOW * 1000, nonceStore: { claim: async () => { throw new Error('down'); } } });
  const errResult = await broken.verify(req('s2', 'e3'));
  assert.strictEqual(errResult?.status, 'error');
  assert.strictEqual(errResult?.reason, 'nonce_store_error');
});
