// Talks to the interview-practice server for login and access checks.
// Only a session token is kept on this PC. Provider API keys are not handled here.

export const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:5000').replace(/\/$/, '');

const SESSION_KEY = 'copilot_session';

export const loadSession = () => {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
  } catch {
    return null;
  }
};

export const saveSession = (session) => localStorage.setItem(SESSION_KEY, JSON.stringify(session));

export const clearSession = () => localStorage.removeItem(SESSION_KEY);

async function request(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  let response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    const err = new Error('Cannot reach the server. Check your internet connection and try again.');
    err.code = 'NETWORK';
    throw err;
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data.error || `Server error (${response.status}).`);
    err.status = response.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

export const login = (email, password) => request('/api/auth/login', {
  method: 'POST',
  body: { email, password },
});

export const fetchMe = (token) => request('/api/auth/me', { token });
