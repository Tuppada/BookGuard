import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';

/**
 * Signed, expiring HMAC-SHA256 session tokens (`Authorization: Bearer <token>`).
 *
 * Security rules:
 * - No hardcoded production secret fallback: when NODE_ENV=production, AUTH_SECRET must be
 *   explicitly configured (>= 32 chars, not a known placeholder) or startup fails safely.
 * - In non-production (development/test), an explicit AUTH_SECRET is used when configured;
 *   otherwise a cryptographically random per-process ephemeral secret is generated in memory
 *   so tokens cannot be forged with a static repository string.
 */

export type UserRole = 'customer' | 'operator';

export interface SessionPrincipal {
  userId: string;
  role: UserRole;
}

export class AuthConfigurationError extends Error {
  readonly code = 'AUTH_CONFIGURATION_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigurationError';
  }
}

const TTL_MS = 12 * 60 * 60 * 1000;
const MIN_PRODUCTION_SECRET_LENGTH = 32;
const DISALLOWED_PRODUCTION_SECRETS = new Set([
  'bookguard-prototype-secret-change-me',
  'changeme',
  'change-me',
  'secret',
  'default',
  'test-secret',
  'development-secret'
]);

let ephemeralDevSecret: string | null = null;
let warnedEphemeralSecret = false;

function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Validates authentication configuration for the current environment.
 * Fails safely in production if AUTH_SECRET is missing, too short, or a placeholder.
 */
export function assertAuthConfig(): void {
  getAuthSecret();
}

function getAuthSecret(): string {
  const configured = process.env.AUTH_SECRET?.trim() ?? '';
  if (isProductionEnv()) {
    if (!configured) {
      throw new AuthConfigurationError('AUTH_SECRET environment variable is required when NODE_ENV=production');
    }
    if (configured.length < MIN_PRODUCTION_SECRET_LENGTH) {
      throw new AuthConfigurationError(
        `AUTH_SECRET must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters when NODE_ENV=production`
      );
    }
    if (DISALLOWED_PRODUCTION_SECRETS.has(configured.toLowerCase())) {
      throw new AuthConfigurationError('AUTH_SECRET cannot use an insecure placeholder value in production');
    }
    return configured;
  }

  if (configured.length > 0) {
    return configured;
  }

  if (!ephemeralDevSecret) {
    ephemeralDevSecret = crypto.randomBytes(32).toString('hex');
    if (!warnedEphemeralSecret && !process.env.NODE_TEST_CONTEXT) {
      warnedEphemeralSecret = true;
      console.warn('[Auth] AUTH_SECRET is not set; using an ephemeral per-process secret for non-production mode.');
    }
  }
  return ephemeralDevSecret;
}

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sign = (payload: string) => crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('base64url');

export function issueToken(userId: string, role: UserRole = 'customer'): string {
  if (!userId || typeof userId !== 'string') {
    throw new Error('Cannot issue token without a valid userId');
  }
  const normalizedRole: UserRole = role === 'operator' ? 'operator' : 'customer';
  const payload = b64(JSON.stringify({ uid: userId, role: normalizedRole, exp: Date.now() + TTL_MS }));
  return `${payload}.${sign(payload)}`;
}

export function verifySessionToken(token: string | undefined | null): SessionPrincipal | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  let expected: string;
  try {
    expected = sign(payload);
  } catch {
    return null;
  }
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const { uid, role, exp } = parsed as { uid?: unknown; role?: unknown; exp?: unknown };
    if (typeof uid !== 'string' || uid.trim() === '' || typeof exp !== 'number' || exp <= Date.now()) {
      return null;
    }
    if (role !== undefined && role !== 'customer' && role !== 'operator') {
      return null;
    }
    return { userId: uid, role: role === 'operator' ? 'operator' : 'customer' };
  } catch {
    return null;
  }
}

export function verifyToken(token: string | undefined | null): string | null {
  return verifySessionToken(token)?.userId ?? null;
}

export function bearerFrom(header: string | undefined): string | null {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

// ---- password hashing (scrypt) ----
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

export function checkPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// ---- per-request session context ----
const als = new AsyncLocalStorage<SessionPrincipal | null>();

export const runWithSession = <T>(principal: SessionPrincipal | null, fn: () => T): T => als.run(principal, fn);

export const runWithUser = <T>(userId: string | null, fn: () => T): T =>
  als.run(userId ? { userId, role: 'customer' } : null, fn);

export const currentUser = (): SessionPrincipal | null => als.getStore() ?? null;

export const currentUserId = (): string | null => als.getStore()?.userId ?? null;
