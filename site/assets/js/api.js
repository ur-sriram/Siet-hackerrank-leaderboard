/* Thin API client. All state-changing calls are same-origin-credentialed; the API sets the session cookie. */

const CFG = window.SIET_CONFIG || { API_BASE: "" };
const BASE = (CFG.API_BASE || "").replace(/\/$/, "");

export class ApiError extends Error {
  constructor(message, status, code, extra) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code || null;
    Object.assign(this, extra || {});
  }
  get isAuth() { return this.status === 401; }
  get isRateLimited() { return this.status === 429; }
  get isDuplicate() { return this.status === 409; }
}

async function request(path, { method = "GET", body, signal, timeout = 20000 } = {}) {
  const url = BASE + path;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  if (signal) signal.addEventListener("abort", () => ctrl.abort(), { once: true });

  let res;
  try {
    res = await fetch(url, {
      method,
      credentials: "include",
      headers: body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === "AbortError") throw new ApiError("The request timed out. Please try again.", 0, "timeout");
    throw new ApiError("Network error — check your connection and try again.", 0, "network");
  }
  clearTimeout(timer);

  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }

  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `Request failed (${res.status})`;
    throw new ApiError(msg, res.status, data && data.code, data || {});
  }
  return data;
}

export const api = {
  /* ---------- auth ---------- */
  session: () => request("/api/auth/session"),
  login: (password) => request("/api/auth/login", { method: "POST", body: { password } }),
  logout: () => request("/api/auth/logout", { method: "POST" }),

  /* ---------- leaderboard ---------- */
  leaderboard: () => request("/api/leaderboard"),
  addParticipant: (username, addedBy) =>
    request("/api/participants", { method: "POST", body: { username, addedBy } }),
  deleteParticipant: (id, password) =>
    request(`/api/participants/${encodeURIComponent(id)}`, { method: "DELETE", body: { password } }),
  requestSync: () => request("/api/sync", { method: "POST" }),
};
