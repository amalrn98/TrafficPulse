import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { prisma } from './prisma';
import { logger } from './logger';
import { verifyAdminAuth } from './auth';
import { JwksKeySource, verifyJwt, KeySource } from './jwt';

/**
 * Access control for the dashboard API (DEC-042).
 *
 * Who can call:
 * - The ADMIN_API_KEY holder: role admin, every site. Unchanged from before. It is the break-glass key.
 * - An API token (`Authorization: Bearer tp_tok_...`): the role and sites it was created with.
 * - An SSO user: a signed JWT from an identity-aware proxy (Cloudflare Access, oauth2-proxy,
 *   Pomerium, ...), checked against the provider's JWKS, issuer and audience. The role comes
 *   from SSO_ROLE_MAP. A user who matches no rule gets SSO_DEFAULT_ROLE (default: no access).
 *
 * Roles, each including the one before:
 * - viewer: read analytics and the live stream.
 * - analyst: plus the review queue (read, decide, export), event exports and reading known facts.
 * - admin: plus sites, deleting data, known-fact changes, retention, tokens, alerts and the audit log.
 */

export type Role = 'viewer' | 'analyst' | 'admin';
export const ROLES: Role[] = ['viewer', 'analyst', 'admin'];

export type Permission =
  | 'analytics:read'
  | 'review:read'
  | 'review:decide'
  | 'review:export'
  | 'data:export'
  | 'facts:read'
  | 'facts:write'
  | 'sites:write'
  | 'data:delete'
  | 'retention:run'
  | 'tokens:manage'
  | 'alerts:manage'
  | 'audit:read';

const MIN_ROLE: Record<Permission, Role> = {
  'analytics:read': 'viewer',
  'review:read': 'analyst',
  'review:decide': 'analyst',
  'review:export': 'analyst',
  'data:export': 'analyst',
  'facts:read': 'analyst',
  'facts:write': 'admin',
  'sites:write': 'admin',
  'data:delete': 'admin',
  'retention:run': 'admin',
  'tokens:manage': 'admin',
  'alerts:manage': 'admin',
  'audit:read': 'admin',
};

export function roleAllows(role: Role, perm: Permission): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(MIN_ROLE[perm]);
}

export interface Principal {
  kind: 'admin_key' | 'token' | 'sso' | 'dev';
  /** Stable id for the audit log: 'admin_key', 'token:<id>', 'sso:<email>'. */
  id: string;
  role: Role;
  /** Sites this principal may see, or null for every site. */
  siteIds: string[] | null;
}

export type AccessResult = { ok: true; principal: Principal } | { ok: false; status: 401 | 403; error: string };

export const TOKEN_PREFIX = 'tp_tok_';

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function newToken(): string {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

export function canSeeSite(p: Principal, siteId: string | undefined | null): boolean {
  if (!siteId) return p.siteIds === null;
  return p.siteIds === null || p.siteIds.includes(siteId);
}

// ---------------------------------------------------------------- SSO configuration

export interface SsoConfig {
  header: string;
  issuer: string;
  audience: string;
  keys: KeySource;
  emailClaim: string;
  groupsClaim: string;
  rules: Array<{ type: 'email' | 'domain' | 'group'; value: string; role: Role }>;
  defaultRole?: Role;
  allowedOrigins: string[];
}

/** Parses SSO_ROLE_MAP: comma-separated `email:a@b.com=admin`, `domain:b.com=viewer`, `group:tp-analysts=analyst`. */
export function parseRoleMap(v: string | undefined): SsoConfig['rules'] {
  const rules: SsoConfig['rules'] = [];
  for (const raw of (v || '').split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const m = /^(email|domain|group):(.+)=(viewer|analyst|admin)$/.exec(item);
    if (!m) {
      logger.error('Ignoring an SSO_ROLE_MAP entry; expected email:|domain:|group:<value>=<role>', { entry: item });
      continue;
    }
    const value = m[1] === 'group' ? m[2].trim() : m[2].trim().toLowerCase();
    rules.push({ type: m[1] as 'email' | 'domain' | 'group', value, role: m[3] as Role });
  }
  return rules;
}

export function ssoFromEnv(env: NodeJS.ProcessEnv = process.env, keys?: KeySource): SsoConfig | undefined {
  const jwks = env.SSO_JWKS_URL;
  if (!jwks) return undefined;
  if (!env.SSO_ISSUER || !env.SSO_AUDIENCE) {
    logger.error('SSO is off: SSO_ISSUER and SSO_AUDIENCE are required with SSO_JWKS_URL');
    return undefined;
  }
  if (!/^https:\/\//.test(jwks) && env.NODE_ENV === 'production') {
    logger.error('SSO is off: SSO_JWKS_URL must use https');
    return undefined;
  }
  const def = env.SSO_DEFAULT_ROLE?.trim();
  return {
    header: (env.SSO_JWT_HEADER || 'cf-access-jwt-assertion').toLowerCase(),
    issuer: env.SSO_ISSUER,
    audience: env.SSO_AUDIENCE,
    keys: keys ?? new JwksKeySource(jwks),
    emailClaim: env.SSO_EMAIL_CLAIM || 'email',
    groupsClaim: env.SSO_GROUPS_CLAIM || 'groups',
    rules: parseRoleMap(env.SSO_ROLE_MAP),
    defaultRole: def && (ROLES as string[]).includes(def) ? (def as Role) : undefined,
    allowedOrigins: (env.SSO_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

const g = globalThis as unknown as { __tpSso?: SsoConfig | null };
export function getSso(): SsoConfig | undefined {
  if (g.__tpSso === undefined) g.__tpSso = ssoFromEnv() ?? null;
  return g.__tpSso ?? undefined;
}
/** For tests. */
export function setSso(c: SsoConfig | undefined | null): void {
  g.__tpSso = c === undefined ? undefined : c;
}

export function roleForSso(cfg: SsoConfig, email: string, groups: string[]): Role | undefined {
  const e = email.toLowerCase();
  const domain = e.includes('@') ? e.slice(e.lastIndexOf('@') + 1) : '';
  let best: Role | undefined;
  for (const r of cfg.rules) {
    const hit = (r.type === 'email' && r.value === e) || (r.type === 'domain' && r.value === domain) || (r.type === 'group' && groups.includes(r.value));
    if (hit && (!best || ROLES.indexOf(r.role) > ROLES.indexOf(best))) best = r.role;
  }
  return best ?? cfg.defaultRole;
}

/**
 * A proxy adds the SSO header to every request the browser sends with its session cookie,
 * including requests another site makes the browser send. A change made with SSO must therefore
 * come from the dashboard's own origin.
 */
function sameOrigin(req: Request, cfg: SsoConfig): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return req.headers.get('sec-fetch-site') === 'same-origin';
  if (cfg.allowedOrigins.includes(origin)) return true;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false;
    const reqUrl = new URL(req.url);
    if (parsedOrigin.origin === reqUrl.origin) return true;
    const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const expectedProto =
      forwardedProto === 'https' || forwardedProto === 'http'
        ? `${forwardedProto}:`
        : reqUrl.protocol;
    const host = req.headers.get('host');
    return !!host && parsedOrigin.protocol === expectedProto && parsedOrigin.host === host;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- authorisation

async function tokenPrincipal(token: string): Promise<Principal | 'invalid'> {
  const row = await prisma.apiToken.findUnique({ where: { tokenHash: hashToken(token) } });
  const now = new Date();
  if (!row || row.revokedAt || (row.expiresAt && row.expiresAt < now)) return 'invalid';
  if (!(ROLES as string[]).includes(row.role)) return 'invalid';
  // Update lastUsedAt at most once a minute per token.
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 60_000) {
    prisma.apiToken.update({ where: { id: row.id }, data: { lastUsedAt: now } }).catch((err) => {
      logger.warn('Failed to update API token lastUsedAt', { tokenId: row.id, error: err instanceof Error ? err.message : String(err) });
    });
  }
  let siteIds: string[] | null = null;
  if (row.siteIds) {
    try {
      const parsed = JSON.parse(row.siteIds);
      siteIds = Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
    } catch {
      siteIds = [];
    }
  }
  return { kind: 'token', id: `token:${row.id}`, role: row.role as Role, siteIds };
}

async function ssoPrincipal(req: Request, cfg: SsoConfig): Promise<Principal | { error: string } | undefined> {
  let raw = req.headers.get(cfg.header) || '';
  if (cfg.header === 'authorization') raw = raw.startsWith('Bearer ') ? raw.slice(7).trim() : '';
  if (!raw) return undefined;
  try {
    const claims = await verifyJwt(raw, cfg.keys, { issuer: cfg.issuer, audience: cfg.audience });
    const email = typeof claims[cfg.emailClaim] === 'string' ? (claims[cfg.emailClaim] as string) : '';
    const groupsRaw = claims[cfg.groupsClaim];
    const groups = Array.isArray(groupsRaw) ? groupsRaw.filter((x): x is string => typeof x === 'string') : [];
    if (!email) return { error: 'SSO token has no email claim' };
    const role = roleForSso(cfg, email, groups);
    if (!role) return { error: `No dashboard role for ${email}` };
    return { kind: 'sso', id: `sso:${email.toLowerCase()}`, role, siteIds: null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'SSO token rejected' };
  }
}

/**
 * Finds who is calling and checks one permission (and a site, when given).
 * Order: ADMIN_API_KEY, then an API token, then SSO.
 */
export async function authorize(req: Request, perm: Permission, opts: { siteId?: string | null } = {}): Promise<AccessResult> {
  const principal = await identify(req);
  if ('error' in principal) return { ok: false, status: 401, error: principal.error };
  if (!roleAllows(principal.role, perm)) return { ok: false, status: 403, error: `Forbidden: the ${principal.role} role cannot do ${perm}` };
  if (opts.siteId !== undefined && opts.siteId !== null && !canSeeSite(principal, opts.siteId)) {
    return { ok: false, status: 403, error: 'Forbidden: no access to this site' };
  }
  if (principal.kind === 'sso' && req.method !== 'GET' && req.method !== 'HEAD') {
    const cfg = getSso();
    if (cfg && !sameOrigin(req, cfg)) return { ok: false, status: 403, error: 'Forbidden: changes made with SSO must come from the dashboard origin' };
  }
  return { ok: true, principal };
}

export async function identify(req: Request): Promise<Principal | { error: string }> {
  const authHeader = req.headers.get('authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const xAdmin = (req.headers.get('x-admin-key') || '').trim();
  const sso = getSso();
  const hasAdminKey = !!process.env.ADMIN_API_KEY;
  const adminPrincipal = (): Principal =>
    hasAdminKey ? { kind: 'admin_key', id: 'admin_key', role: 'admin', siteIds: null } : { kind: 'dev', id: 'dev', role: 'admin', siteIds: null };

  // The dashboard sends whatever was typed into its key box as X-Admin-Key, so a token may come either way.
  const tokenValue = bearer.startsWith(TOKEN_PREFIX) ? bearer : xAdmin.startsWith(TOKEN_PREFIX) ? xAdmin : '';
  if (tokenValue) {
    const p = await tokenPrincipal(tokenValue);
    return p === 'invalid' ? { error: 'Unauthorized: invalid, expired or revoked token' } : p;
  }

  if (bearer || xAdmin) {
    const admin = verifyAdminAuth(req);
    if (admin.authorized) return adminPrincipal();
    // A bearer value that is not the admin key may be an SSO token sent in Authorization.
    if (!(sso && sso.header === 'authorization' && bearer && !xAdmin)) return { error: admin.error || 'Unauthorized' };
  } else if (!sso) {
    // No credentials and no SSO: development without ADMIN_API_KEY is open. Anything else is refused.
    const admin = verifyAdminAuth(req);
    return admin.authorized ? adminPrincipal() : { error: admin.error || 'Unauthorized' };
  }

  const p = await ssoPrincipal(req, sso!);
  if (!p) return { error: 'Unauthorized: no SSO token and no admin key or API token' };
  if ('error' in p) return { error: `Unauthorized: ${p.error}` };
  return p;
}

export function denied(r: Extract<AccessResult, { ok: false }>) {
  return NextResponse.json({ error: r.status === 401 ? 'Unauthorized' : 'Forbidden', message: r.error }, { status: r.status });
}

// ---------------------------------------------------------------- audit log

export async function audit(p: Principal, action: string, target?: string | null, detail?: Record<string, unknown>): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: { actor: p.id, role: p.role, action, target: target ?? null, detail: detail ? JSON.stringify(detail).slice(0, 4000) : null },
    });
  } catch (err) {
    logger.warn('Audit log write failed', { action, error: err instanceof Error ? err.message : String(err) });
  }
}
