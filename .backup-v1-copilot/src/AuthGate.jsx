import React, { useEffect, useState } from 'react';
import { loadSession, saveSession, clearSession, login, fetchMe } from './services/auth';
import { SERVER_KEY, fetchServerProviders } from './services/serverAi';

// How often the app asks the server whether this user is still allowed in.
const ACCESS_CHECK_MS = 30000;

// The copilot UI treats a provider as usable when it has a saved key. The
// server holds the real keys, so mark each provider the admin has enabled with
// a placeholder. Providers the admin has not enabled are not listed.
const syncServerProviders = async (token) => {
  try {
    const providers = await fetchServerProviders(token);
    const keys = {};
    providers.forEach((p) => { keys[p.id] = SERVER_KEY; });
    localStorage.setItem('interview_keys', JSON.stringify(keys));
  } catch {
    // Keep whatever was saved; the next check tries again.
  }
};

// Shows a login screen until the user signs in. Everything inside the gate is
// the existing copilot UI, rendered unchanged once the user is signed in.
export default function AuthGate({ children }) {
  const [session, setSession] = useState(() => loadSession());
  const [checking, setChecking] = useState(() => !!loadSession()?.token);
  const [notice, setNotice] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Re-check access on start and then every 30 seconds. Only a definite "no"
  // from the server locks the app. A network error keeps the current session.
  useEffect(() => {
    if (!session?.token) return undefined;
    let cancelled = false;

    const lockOut = (message) => {
      clearSession();
      setSession(null);
      setChecking(false);
      setNotice(message);
    };

    const check = async () => {
      try {
        await fetchMe(session.token);
        await syncServerProviders(session.token);
        if (!cancelled) setChecking(false);
      } catch (err) {
        if (cancelled) return;
        if (err.status === 403) lockOut('Your access has been disabled by the admin.');
        else if (err.status === 401) lockOut('Your session expired. Please sign in again.');
        else setChecking(false);
      }
    };

    check();
    const timer = setInterval(check, ACCESS_CHECK_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [session?.token]);

  const onSubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await login(email.trim(), password);
      const next = { token: result.token, user: result.user };
      saveSession(next);
      await syncServerProviders(result.token);
      setPassword('');
      setChecking(false);
      setSession(next);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (session?.token) {
    if (checking) {
      return (
        <div className="app-container auth-screen">
          <div className="auth-title">Checking access…</div>
        </div>
      );
    }
    return children;
  }

  return (
    <div className="app-container auth-screen">
      <div className="auth-title">Interview Copilot</div>
      <div className="auth-subtitle">Sign in to continue</div>

      <form className="auth-form" onSubmit={onSubmit} autoComplete="on">
        <input
          type="email"
          name="email"
          autoComplete="username"
          placeholder="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          spellCheck={false}
          required
        />
        <input
          type="password"
          name="password"
          autoComplete="current-password"
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
        <button type="submit" className="auth-submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>

      {error && <div className="auth-error">{error}</div>}
      {notice && <div className="auth-notice">{notice}</div>}
    </div>
  );
}
