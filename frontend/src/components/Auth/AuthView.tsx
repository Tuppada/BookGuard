import React, { useState } from 'react';
import { AuthUser, loginAccount, registerAccount, saveSession } from '../../services/auth';

interface Props {
  onAuthed: (user: AuthUser) => void;
}

const field: React.CSSProperties = {
  width: '100%', background: 'rgba(15,23,42,0.85)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 10,
  padding: '11px 14px', color: '#f8fafc', fontSize: '0.95rem', outline: 'none'
};
const label: React.CSSProperties = { display: 'block', color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, margin: '14px 0 6px' };

/** Login / register screen. Each browser tab keeps its own login, so two tabs can be two different travellers. */
export const AuthView: React.FC<Props> = ({ onAuthed }) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setFieldErrors({});
    const result = mode === 'login'
      ? await loginAccount({ username, password })
      : await registerAccount({ username, name, email, password });
    setBusy(false);
    if (result.ok && result.user && result.token) {
      if (mode === 'register') {
        setPassword('');
        setMode('login');
        setNotice('Account created! Please log in with your username and password.');
      } else {
        saveSession(result.token, result.user);
        onAuthed(result.user);
      }
    } else {
      setFieldErrors(result.fieldErrors ?? {});
      setError(result.message ?? (result.fieldErrors ? '' : 'Something went wrong. Please try again.'));
    }
  };

  const err = (k: string) => fieldErrors[k] && <div role="alert" style={{ color: '#fca5a5', fontSize: '0.78rem', marginTop: 4 }}>{fieldErrors[k]}</div>;
  const tab = (m: 'login' | 'register', text: string) => (
    <button type="button" onClick={() => { setMode(m); setError(''); setNotice(''); setFieldErrors({}); }} aria-pressed={mode === m}
      style={{ flex: 1, padding: '10px 0', border: 'none', borderRadius: 9, cursor: 'pointer', fontWeight: 800, fontSize: '0.92rem',
        background: mode === m ? 'linear-gradient(135deg, #0ea5e9, #2563eb)' : 'transparent', color: mode === m ? '#fff' : '#94a3b8' }}>
      {text}
    </button>
  );

  return (
    <div data-testid="auth-view" style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
      <div style={{ width: '100%', maxWidth: 440 }}>
        <div style={{ textAlign: 'center', marginBottom: 18 }}>
          <div style={{ fontSize: '2rem', fontWeight: 900, color: '#f8fafc' }}>🛡️ BookGuard</div>
          <div style={{ color: '#94a3b8', fontSize: '0.88rem' }}>Zero Oversold Guarantee · log in to book</div>
        </div>

        <form onSubmit={submit} style={{ background: '#0b1220', border: '1px solid rgba(56,189,248,0.3)', borderRadius: 18, padding: '22px 24px', boxShadow: '0 20px 50px rgba(0,0,0,0.5)' }}>
          <div style={{ display: 'flex', gap: 6, background: 'rgba(15,23,42,0.9)', borderRadius: 11, padding: 4 }}>
            {tab('login', 'Login')}
            {tab('register', 'Register')}
          </div>

          <label style={label} htmlFor="auth-username">{mode === 'login' ? 'Username or email' : 'Username'}</label>
          <input id="auth-username" style={field} value={username} onChange={e => setUsername(e.target.value)} autoComplete="username" required />
          {err('username')}

          {mode === 'register' && (
            <>
              <label style={label} htmlFor="auth-name">Full name</label>
              <input id="auth-name" style={field} value={name} onChange={e => setName(e.target.value)} autoComplete="name" placeholder="Shown on tickets" />
              {err('name')}
              <label style={label} htmlFor="auth-email">Email</label>
              <input id="auth-email" type="email" style={field} value={email} onChange={e => setEmail(e.target.value)} autoComplete="email" required />
              {err('email')}
            </>
          )}

          <label style={label} htmlFor="auth-password">Password</label>
          <input id="auth-password" type="password" style={field} value={password} onChange={e => setPassword(e.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'register' ? 6 : undefined} />
          {err('password')}

          {notice && <div role="status" style={{ color: '#6ee7b7', background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: 8, padding: '8px 12px', fontSize: '0.84rem', marginTop: 12 }}>{notice}</div>}
          {error && <div role="alert" style={{ color: '#fca5a5', fontSize: '0.85rem', marginTop: 12 }}>{error}</div>}

          <button type="submit" disabled={busy} className="btn btn-primary" style={{ width: '100%', marginTop: 18, justifyContent: 'center', padding: '12px 0' }}>
            {busy ? 'Please wait…' : mode === 'login' ? 'Login' : 'Create account'}
          </button>
        </form>

        <div style={{ marginTop: 16, padding: '14px 16px', borderRadius: 14, background: 'rgba(14,165,233,0.07)', border: '1px solid rgba(56,189,248,0.22)', color: '#cbd5e1', fontSize: '0.82rem', lineHeight: 1.5 }}>
          <div><b style={{ color: '#38bdf8' }}>🇮🇳 Currently supporting domestic travel across India.</b></div>
          <div style={{ marginTop: 4 }}>BookGuard&apos;s current prototype focuses on Indian destinations, with international travel support planned for future expansion.</div>
        </div>
      </div>
    </div>
  );
};
