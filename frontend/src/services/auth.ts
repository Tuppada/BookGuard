/**
 * Prototype accounts. The login lives in sessionStorage, so every browser TAB is its own user:
 * log in as "alice" in one tab and "bob" in another to watch them compete for the same seat.
 */
export interface AuthUser { id: string; username: string; name: string; email: string; language?: string; role?: 'customer' | 'operator' }

const KEY = 'bg_auth';
const BASE_URL = import.meta.env.VITE_API_URL || '';

interface Stored { token: string; user: AuthUser }

function read(): Stored | null {
  try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { return null; }
}
export const getToken = (): string | null => read()?.token ?? null;
export const getStoredUser = (): AuthUser | null => read()?.user ?? null;
export function saveSession(token: string, user: AuthUser) {
  try { sessionStorage.setItem(KEY, JSON.stringify({ token, user })); } catch { /* private mode: login lasts until reload */ }
}
export function clearSession() {
  try { sessionStorage.removeItem(KEY); } catch { /* ignore */ }
}

/** Sends the login token with every call to our own API, so the backend knows who is booking. */
let installed = false;
export function installAuthFetch() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const token = getToken();
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const ours = url.startsWith('/api/') || (BASE_URL !== '' && url.startsWith(BASE_URL + '/api/'));
    if (!token || !ours) return original(input, init);
    const headers = new Headers(init?.headers ?? (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined));
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
    return original(input, { ...init, headers });
  };
}
installAuthFetch();

export interface AuthResult { ok: boolean; user?: AuthUser; token?: string; message?: string; fieldErrors?: Record<string, string> }

async function post(path: string, body: unknown): Promise<AuthResult> {
  try {
    const res = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) return { ok: true, user: data.user, token: data.token };
    return { ok: false, message: data.message, fieldErrors: data.errors };
  } catch {
    return { ok: false, message: 'Cannot reach the server. Is the backend running?' };
  }
}

export const registerAccount = (b: { username: string; name?: string; email: string; password: string; language?: string }) => post('/api/auth/register', b);
export const loginAccount = (b: { username: string; password: string }) => post('/api/auth/login', b);

/** Confirms a saved login is still valid (token not expired, user still exists). */
export async function verifySession(): Promise<AuthUser | null> {
  if (!getToken()) return null;
  try {
    const res = await fetch(`${BASE_URL}/api/auth/me`);
    const data = await res.json();
    return res.ok && data.success ? data.user : null;
  } catch {
    return getStoredUser(); // backend briefly unreachable: keep the local login rather than logging out
  }
}
