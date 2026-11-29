import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { query } from '../db/client.js';
import { bearerFrom, checkPassword, currentUserId, hashPassword, issueToken, verifyToken, type UserRole } from '../auth/session.js';

const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

interface UserRow { id: string; username: string; name: string; email: string; language_pref: string; password_hash: string | null; role: string | null }
const normalizeRole = (role: string | null | undefined): UserRole => (role === 'operator' ? 'operator' : 'customer');
const publicUser = (u: UserRow) => ({ id: u.id, username: u.username, name: u.name, email: u.email, language: u.language_pref, role: normalizeRole(u.role) });

export async function userById(id: string): Promise<UserRow | null> {
  const r = await query<UserRow>(`SELECT id, username, name, email, language_pref, password_hash, role FROM travellers WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

/**
 * Optional non-production local-dev operator bootstrap.
 * Only activates when NODE_ENV !== 'production' AND both BOOKGUARD_DEV_OPERATOR_USERNAME
 * and BOOKGUARD_DEV_OPERATOR_PASSWORD (>= 6 chars) are explicitly set in the environment.
 * Never provides default/hardcoded credentials and never runs in production.
 */
export async function ensureDevOperatorAccount(): Promise<boolean> {
  if ((process.env.NODE_ENV || config.nodeEnv) === 'production') return false;
  const username = (process.env.BOOKGUARD_DEV_OPERATOR_USERNAME ?? '').trim();
  const password = process.env.BOOKGUARD_DEV_OPERATOR_PASSWORD ?? '';
  if (!username || !password) return false;
  if (!USERNAME_RE.test(username) || password.length < 6) {
    console.warn('[Auth] Ignoring invalid BOOKGUARD_DEV_OPERATOR_* settings (username must be 3-24 chars, password >= 6 chars).');
    return false;
  }
  const email = `${username.toLowerCase()}@operator.local`;
  const passwordHash = hashPassword(password);
  const existing = await query<{ id: string }>(
    'SELECT id FROM travellers WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1',
    [username, email]
  );
  if (existing.rows[0]) {
    await query(
      `UPDATE travellers SET username = $2, password_hash = $3, role = 'operator' WHERE id = $1`,
      [existing.rows[0].id, username, passwordHash]
    );
  } else {
    const id = `op_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    await query(
      `INSERT INTO travellers (id, name, email, phone, language_pref, username, password_hash, role)
       VALUES ($1, $2, $3, '+910000000000', 'en', $4, $5, 'operator')`,
      [id, `${username} (Operator)`, email, username, passwordHash]
    );
  }
  console.log(`[Auth] Bootstrapped non-production operator account: ${username}`);
  return true;
}

export default async function authRoutes(fastify: FastifyInstance) {
  fastify.post('/api/auth/register', async (req, reply) => {
    const b = (req.body ?? {}) as { username?: string; name?: string; email?: string; password?: string; language?: string };
    const username = (b.username ?? '').trim();
    const email = (b.email ?? '').trim();
    const name = (b.name ?? '').trim() || username;
    const errors: Record<string, string> = {};
    if (!USERNAME_RE.test(username)) errors.username = 'Username must be 3-24 letters, numbers or underscores.';
    if (!EMAIL_RE.test(email)) errors.email = 'Enter a valid email address.';
    if (typeof b.password !== 'string' || b.password.length < 6) errors.password = 'Password must be at least 6 characters.';
    if (name.length > 80) errors.name = 'Name is too long.';
    if (Object.keys(errors).length) return reply.status(400).send({ success: false, error: 'INVALID_REGISTRATION', errors });

    const taken = await query(`SELECT 1 FROM travellers WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1`, [username, email]);
    if (taken.rowCount > 0) {
      return reply.status(409).send({ success: false, error: 'ACCOUNT_EXISTS', errors: { username: 'That username or email is already registered.' } });
    }
    const id = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const lang = ['en', 'hi', 'kn'].includes(b.language ?? '') ? b.language! : 'en';
    await query(
      `INSERT INTO travellers (id, name, email, phone, language_pref, username, password_hash, role) VALUES ($1,$2,$3,$4,$5,$6,$7,'customer')`,
      [id, name, email, '+910000000000', lang, username, hashPassword(b.password as string)]
    );
    const user = (await userById(id))!;
    return reply.status(201).send({ success: true, token: issueToken(id, 'customer'), user: publicUser(user) });
  });

  fastify.post('/api/auth/login', async (req, reply) => {
    const b = (req.body ?? {}) as { username?: string; password?: string };
    const who = (b.username ?? '').trim();
    if (!who || typeof b.password !== 'string') {
      return reply.status(400).send({ success: false, error: 'INVALID_LOGIN', message: 'Enter your username and password.' });
    }
    const r = await query<UserRow>(
      `SELECT id, username, name, email, language_pref, password_hash, role FROM travellers
       WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1`, [who]);
    const u = r.rows[0];
    // Same message for "no such user" and "wrong password" so accounts cannot be probed.
    if (!u || !checkPassword(b.password, u.password_hash)) {
      return reply.status(401).send({ success: false, error: 'BAD_CREDENTIALS', message: 'Wrong username or password.' });
    }
    return reply.send({ success: true, token: issueToken(u.id, normalizeRole(u.role)), user: publicUser(u) });
  });

  fastify.get('/api/auth/me', async (req, reply) => {
    const uid = verifyToken(bearerFrom(req.headers.authorization)) ?? currentUserId();
    const u = uid ? await userById(uid) : null;
    if (!u) return reply.status(401).send({ success: false, error: 'NOT_AUTHENTICATED', message: 'Please log in.' });
    return reply.send({ success: true, user: publicUser(u) });
  });
}
