import { readHeader } from './headers';

/**
 * Web Bot Auth: signed agent requests (HTTP Message Signatures, RFC 9421, with the
 * IETF webbotauth drafts). An agent signs selected parts of each request with a private
 * key and names, in the Signature-Agent header, the HTTPS origin that publishes the
 * public keys at /.well-known/http-message-signatures-directory.
 *
 * This module is the pure part: it parses the three headers, picks the Web Bot Auth
 * signature, checks its time window and builds the exact byte string that was signed
 * (the "signature base"). It does no I/O and no cryptography, so it runs anywhere.
 * Fetching the key directory and checking the Ed25519 signature happen on the server
 * (@trafficpulse/classifier/server WebBotAuthVerifier), and the outcome reaches
 * classify() as meta.enrichment.signature.
 */

export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
export const KEY_DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';

/** Outcome of checking a signed request. */
export type SignatureStatus =
  /** The signature matches a current key from the agent's directory. */
  | 'verified'
  /** A key was found, but the signature does not match. */
  | 'invalid'
  /** Outside the created/expires window. */
  | 'expired'
  /** The directory has no current key with this keyid. */
  | 'unknown_key'
  /** The Signature-Agent origin is not a known agent, so its directory was not fetched. */
  | 'unlisted_agent'
  /** The headers could not be parsed, or a required part is missing. */
  | 'malformed'
  /** The signature covers a component the server cannot reconstruct. */
  | 'unsupported'
  /** A valid signature whose nonce was already seen inside its window: a replay (DEC-029). */
  | 'replayed'
  /** The directory could not be fetched or read. Says nothing about the agent. */
  | 'error';

export interface SignatureEvidence {
  status: SignatureStatus;
  /** Signature-Agent origin, e.g. "https://chatgpt.com". */
  agent?: string;
  keyid?: string;
  reason?: string;
}

/** A Web Bot Auth signature, ready for the cryptographic check. */
export interface PreparedSignature {
  label: string;
  /** Signature-Agent origin (https only). */
  agent: string;
  keyid: string;
  alg?: string;
  created?: number;
  expires?: number;
  nonce?: string;
  /** Covered component identifiers as they appear in Signature-Input. */
  components: string[];
  /** The signature base: the exact string the agent signed. */
  base: string;
  /** Signature bytes, base64. */
  signature: string;
}

export type PrepareResult =
  | { ok: true; sig: PreparedSignature }
  | { ok: false; status: 'not_signed' | 'malformed' | 'unsupported'; reason: string; agent?: string };

export interface SignedRequest {
  headers?: Record<string, string | string[] | undefined>;
  /** Host the visitor requested (the Host header, or the site's domain). */
  authority?: string;
  method?: string;
  path?: string;
  /** Id of the event this request belongs to (its idempotency key). A retry of the same event is not a replay. */
  eventId?: string;
}

/** Parses the signature headers and builds the signature base. Pure and synchronous. */
export function prepareWebBotAuth(req: SignedRequest): PrepareResult {
  const input = readHeader(req.headers, 'signature-input');
  const sigHeader = readHeader(req.headers, 'signature');
  const agentHeader = readHeader(req.headers, 'signature-agent');
  if (!input && !sigHeader) return { ok: false, status: 'not_signed', reason: 'no_signature_headers' };
  if (!input || !sigHeader) return { ok: false, status: 'malformed', reason: 'signature_or_input_missing' };

  const inputs = parseDictionary(input);
  const sigs = parseDictionary(sigHeader);
  if (!inputs || !sigs) return { ok: false, status: 'malformed', reason: 'unparsable_signature_headers' };

  // The Web Bot Auth signature is the one tagged "web-bot-auth".
  let label: string | undefined;
  for (const [k, m] of inputs) {
    if (m.innerList && m.params.get('tag')?.value === WEB_BOT_AUTH_TAG) {
      label = k;
      break;
    }
  }
  if (!label) return { ok: false, status: 'not_signed', reason: 'no_web_bot_auth_tag' };
  const params = inputs.get(label)!;
  const sigMember = sigs.get(label);
  if (!sigMember || sigMember.item?.type !== 'bytes') return { ok: false, status: 'malformed', reason: 'signature_missing_for_label' };

  const keyid = params.params.get('keyid');
  if (!keyid || keyid.type !== 'string' || !keyid.value) return { ok: false, status: 'malformed', reason: 'keyid_missing' };
  const created = intParam(params.params.get('created'));
  const expires = intParam(params.params.get('expires'));
  const alg = strParam(params.params.get('alg'));
  const nonce = strParam(params.params.get('nonce'));

  const components = params.innerList!;
  const componentIds = components.map((c) => c.raw);

  // Which Signature-Agent member names the agent: the one the signature covers by key,
  // else the one with the signature's label, else a plain string header.
  const agentDict = agentHeader ? parseDictionary(agentHeader) : null;
  const agentItem = agentHeader ? parseItem(agentHeader) : null;
  const coveredAgent = components.find((c) => c.name === 'signature-agent');
  let agentValue: string | undefined;
  const agentKey = coveredAgent ? strParam(coveredAgent.params.get('key')) : undefined;
  if (agentKey !== undefined) {
    const m = agentDict?.get(agentKey);
    if (m?.item?.type === 'string') agentValue = m.item.value as string;
  } else if (agentItem?.type === 'string') {
    agentValue = agentItem.value as string;
  } else if (agentDict) {
    const m = agentDict.get(label);
    if (m?.item?.type === 'string') agentValue = m.item.value as string;
  }
  if (!agentValue) return { ok: false, status: 'malformed', reason: 'signature_agent_missing' };
  const agent = httpsOrigin(agentValue);
  if (!agent) return { ok: false, status: 'malformed', reason: 'signature_agent_not_https' };
  if (!components.some((c) => c.name === '@authority')) return { ok: false, status: 'malformed', reason: 'authority_not_covered', agent };
  if (!coveredAgent) return { ok: false, status: 'malformed', reason: 'signature_agent_not_covered', agent };

  // Build the signature base, one line per covered component.
  const lines: string[] = [];
  for (const c of components) {
    let value: string | undefined;
    if (c.name === '@authority') {
      value = normalizeAuthority(req.authority);
    } else if (c.name === '@method') {
      value = req.method ? req.method.toUpperCase() : undefined;
    } else if (c.name.startsWith('@')) {
      return { ok: false, status: 'unsupported', reason: `component_${c.name}`, agent };
    } else if (c.name === 'signature-agent' && c.params.has('key')) {
      const m = agentDict?.get(strParam(c.params.get('key')) || '');
      value = m?.item ? serializeItem(m.item) : undefined;
    } else if (c.params.size > 0) {
      return { ok: false, status: 'unsupported', reason: `component_params_${c.name}`, agent };
    } else {
      const v = readHeader(req.headers, c.name);
      value = v === undefined || v === null || v === '' ? undefined : v.trim();
    }
    if (value === undefined) return { ok: false, status: 'malformed', reason: `component_missing_${c.name}`, agent };
    lines.push(`${c.raw}: ${value}`);
  }
  lines.push(`"@signature-params": ${params.rawValue}`);

  return {
    ok: true,
    sig: {
      label,
      agent,
      keyid: keyid.value as string,
      alg,
      created,
      expires,
      nonce,
      components: componentIds,
      base: lines.join('\n'),
      signature: sigMember.item.value as string,
    },
  };
}

/** Longest accepted signature lifetime. The drafts recommend at most 24 hours. */
export const MAX_SIGNATURE_LIFETIME_SEC = 24 * 60 * 60;

/** Check created and expires against atSec, allowing for clock skew. */
export function checkSignatureWindow(sig: Pick<PreparedSignature, 'created' | 'expires'>, atSec: number, skewSec = 60): 'ok' | 'expired' | 'not_yet_valid' | 'no_expiry' | 'too_long' {
  if (sig.expires === undefined) return 'no_expiry';
  if (sig.created !== undefined && sig.created >= sig.expires) return 'too_long';
  if (sig.created !== undefined && sig.created > atSec + skewSec) return 'not_yet_valid';
  if (sig.expires < atSec - skewSec) return 'expired';
  if (sig.created !== undefined && sig.expires - sig.created > MAX_SIGNATURE_LIFETIME_SEC) return 'too_long';
  if (sig.created === undefined && sig.expires - atSec > MAX_SIGNATURE_LIFETIME_SEC + skewSec) return 'too_long';
  return 'ok';
}

/** Return the origin of an https URL, or undefined. */
export function httpsOrigin(value: string): string | undefined {
  try {
    const u = new URL(value.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

/** Return lowercase host without the default port 443. */
export function normalizeAuthority(host: string | undefined): string | undefined {
  if (!host) return undefined;
  const h = host.trim().toLowerCase();
  if (!h) return undefined;
  return h.endsWith(':443') ? h.slice(0, -4) : h;
}

// -------------------------------------------------------------------------
// Structured Field Values (RFC 8941), the subset used by these headers
// -------------------------------------------------------------------------

type BareItem =
  | { type: 'string'; value: string }
  | { type: 'token'; value: string }
  | { type: 'integer'; value: number }
  | { type: 'bytes'; value: string }
  | { type: 'boolean'; value: boolean };

interface Component {
  name: string;
  params: Map<string, BareItem>;
  /** Raw component text, for example "signature-agent";key="g". */
  raw: string;
}

interface DictMember {
  item?: BareItem;
  innerList?: Component[];
  params: Map<string, BareItem>;
  /** Raw member value (inner list and parameters), for @signature-params. */
  rawValue: string;
}

const KEY_RE = /[a-z*][a-z0-9_\-.*]*/y;
const NUM_RE = /-?\d{1,15}(?![.\d])/y;
const TOK_RE = /[A-Za-z*][A-Za-z0-9!#$%&'*+\-.^_`|~:/]*/y;
const MAX_HEADER_LENGTH = 8192;

class Parser {
  i = 0;
  constructor(readonly s: string) {}
  peek(): string {
    return this.s[this.i] ?? '';
  }
  ows(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.i++;
  }
  sp(): void {
    while (this.peek() === ' ') this.i++;
  }
  key(): string {
    KEY_RE.lastIndex = this.i;
    const m = KEY_RE.exec(this.s);
    if (!m) throw new Error('key');
    this.i = KEY_RE.lastIndex;
    return m[0];
  }
  bareItem(): BareItem {
    const c = this.peek();
    if (c === '"') {
      this.i++;
      let out = '';
      for (;;) {
        const ch = this.s[this.i++];
        if (ch === undefined) throw new Error('string');
        if (ch === '\\') {
          const n = this.s[this.i++];
          if (n !== '"' && n !== '\\') throw new Error('escape');
          out += n;
        } else if (ch === '"') {
          return { type: 'string', value: out };
        } else {
          const code = ch.charCodeAt(0);
          if (code < 0x20 || code > 0x7e) throw new Error('string char');
          out += ch;
        }
      }
    }
    if (c === ':') {
      const end = this.s.indexOf(':', this.i + 1);
      if (end < 0) throw new Error('bytes');
      const v = this.s.slice(this.i + 1, end);
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(v)) throw new Error('bytes');
      this.i = end + 1;
      return { type: 'bytes', value: v };
    }
    if (c === '?') {
      const v = this.s[this.i + 1];
      if (v !== '0' && v !== '1') throw new Error('boolean');
      this.i += 2;
      return { type: 'boolean', value: v === '1' };
    }
    NUM_RE.lastIndex = this.i;
    const num = NUM_RE.exec(this.s);
    if (num) {
      this.i = NUM_RE.lastIndex;
      return { type: 'integer', value: Number(num[0]) };
    }
    TOK_RE.lastIndex = this.i;
    const tok = TOK_RE.exec(this.s);
    if (tok) {
      this.i = TOK_RE.lastIndex;
      return { type: 'token', value: tok[0] };
    }
    throw new Error('item');
  }
  params(): Map<string, BareItem> {
    const out = new Map<string, BareItem>();
    let count = 0;
    while (this.peek() === ';') {
      if (++count > MAX_DICT_MEMBERS) throw new Error('params');
      this.i++;
      this.sp();
      const k = this.key();
      let v: BareItem = { type: 'boolean', value: true };
      if (this.peek() === '=') {
        this.i++;
        v = this.bareItem();
      }
      out.set(k, v);
    }
    return out;
  }
  innerList(): Component[] {
    if (this.peek() !== '(') throw new Error('inner list');
    this.i++;
    const out: Component[] = [];
    for (;;) {
      this.sp();
      if (this.peek() === ')') {
        this.i++;
        return out;
      }
      const start = this.i;
      const item = this.bareItem();
      if (item.type !== 'string') throw new Error('component');
      const params = this.params();
      out.push({ name: item.value, params, raw: this.s.slice(start, this.i) });
      const n = this.peek();
      if (n !== ' ' && n !== ')') throw new Error('inner list');
    }
  }
}

const MAX_DICT_MEMBERS = 16;

function parseDictionary(value: string): Map<string, DictMember> | null {
  if (value.length > MAX_HEADER_LENGTH) return null;
  const p = new Parser(value.trim());
  const out = new Map<string, DictMember>();
  let members = 0;
  try {
    if (!p.s) return null;
    for (;;) {
      if (++members > MAX_DICT_MEMBERS) return null;
      const k = p.key();
      let member: DictMember;
      if (p.peek() === '=') {
        p.i++;
        const start = p.i;
        if (p.peek() === '(') {
          const innerList = p.innerList();
          const params = p.params();
          member = { innerList, params, rawValue: p.s.slice(start, p.i) };
        } else {
          const item = p.bareItem();
          const params = p.params();
          member = { item, params, rawValue: p.s.slice(start, p.i) };
        }
      } else {
        const params = p.params();
        member = { item: { type: 'boolean', value: true }, params, rawValue: '' };
      }
      out.set(k, member);
      p.ows();
      if (p.i >= p.s.length) return out;
      if (p.peek() !== ',') return null;
      p.i++;
      p.ows();
      if (p.i >= p.s.length) return null;
    }
  } catch {
    return null;
  }
}

function parseItem(value: string): BareItem | null {
  const p = new Parser(value.trim());
  try {
    const item = p.bareItem();
    p.params();
    return p.i === p.s.length ? item : null;
  } catch {
    return null;
  }
}

function serializeItem(item: BareItem): string {
  switch (item.type) {
    case 'string':
      return `"${item.value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    case 'bytes':
      return `:${item.value}:`;
    case 'boolean':
      return item.value ? '?1' : '?0';
    default:
      return String(item.value);
  }
}

function intParam(v: BareItem | undefined): number | undefined {
  return v?.type === 'integer' ? v.value : undefined;
}

function strParam(v: BareItem | undefined): string | undefined {
  return v?.type === 'string' ? v.value : undefined;
}
