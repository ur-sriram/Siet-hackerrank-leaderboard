/* =============================================================================
 * SIET HackerRank Community Leaderboard - shared backend core
 * Runtime-agnostic: uses only Web-standard APIs (fetch, WebCrypto, TextEncoder).
 * Runs unchanged on Deno (Supabase Edge Functions), Cloudflare Workers and
 * Node 18+ (Vercel) - only the database adapter is provider specific.
 * ============================================================================= */

/* ------------------------------- config --------------------------------- */
export interface Config {
  accessCode: string;            // community access code (plain, initial value)
  accessCodeHash: string;        // preferred: pbkdf2$<iter>$<saltB64>$<hashB64>
  deleteAdminPassword: string;   // administrator deletion password (plain, initial value)
  deleteAdminPasswordHash: string;
  sessionSecret: string;
  allowedOrigins: string[];
  sessionTtlSeconds: number;
  syncToken: string;
}

export function readConfig(env: Record<string, string | undefined>): Config {
  const origins = (env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    accessCode: env.ACCESS_CODE || "",
    accessCodeHash: env.ACCESS_CODE_HASH || "",
    deleteAdminPassword: env.DELETE_ADMIN_PASSWORD || "",
    deleteAdminPasswordHash: env.DELETE_ADMIN_PASSWORD_HASH || "",
    sessionSecret: env.SESSION_SECRET || "",
    allowedOrigins: origins,
    sessionTtlSeconds: Number(env.SESSION_TTL_SECONDS || 60 * 60 * 12),
    syncToken: env.SYNC_TOKEN || "",
  };
}

/* ------------------------------- crypto --------------------------------- */
const enc = new TextEncoder();

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/+/g, "-").replace(///g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** PBKDF2-HMAC-SHA256, 210k iterations (OWASP recommendation for SHA-256). */
export async function pbkdf2(password: string, salt: Uint8Array, iterations: number, bits = 256): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bitsBuf = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as unknown as BufferSource, iterations, hash: "SHA-256" },
    key,
    bits,
  );
  return new Uint8Array(bitsBuf);
}

export async function hashSecret(plain: string, iterations = 210000): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(plain, salt, iterations);
  return "pbkdf2$" + iterations + "$" + b64urlEncode(salt) + "$" + b64urlEncode(hash);
}

/** Verify a plain secret against a stored hash string (or a plain fallback). */
export async function verifySecret(plain: string, storedHash: string, plainFallback: string): Promise<boolean> {
  if (storedHash && storedHash.startsWith("pbkdf2$")) {
    const parts = storedHash.split("$");
    const iterations = Number(parts[1]);
    const salt = b64urlDecode(parts[2]);
    const expected = b64urlDecode(parts[3]);
    const actual = await pbkdf2(plain, salt, iterations);
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
    return diff === 0;
  }
  if (plainFallback) {
    const a = enc.encode(plain);
    const b = enc.encode(plainFallback);
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }
  return false;
}

export async function hmacSign(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return b64urlEncode(new Uint8Array(sig));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* --------------------------- session tokens ------------------------------ */
export interface SessionPayload {
  uid: string;
  iat: number;
  exp: number;
  v: number;
}

export async function issueSession(secret: string, ttlSeconds: number): Promise<{ token: string; payload: SessionPayload }> {
  const payload: SessionPayload = {
    uid: "community",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    v: 1,
  };
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await hmacSign(body, secret);
  return { token: body + "." + sig, payload };
}

export async function verifySession(token: string, secret: string): Promise<SessionPayload | null> {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const body = parts[0];
  const sig = parts[1];
  const expected = await hmacSign(body, secret);
  if (!timingSafeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as SessionPayload;
    if (!payload || typeof payload.exp !== "number") return null;
    if (payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/* ------------------------------ validation ------------------------------ */
/** HackerRank handles: letters, digits, underscore, hyphen. 2..60 chars. */
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,59}$/;

export function normalizeUsername(raw: string): string {
  return String(raw || "").trim().toLowerCase();
}

export function validateUsername(raw: string): { ok: boolean; value?: string; error?: string } {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { ok: false, error: "Enter a HackerRank username." };
  if (trimmed.length > 60) return { ok: false, error: "Username is too long (max 60 characters)." };
  if (!USERNAME_RE.test(trimmed)) {
    return {
      ok: false,
      error: "That does not look like a HackerRank username. Use letters, numbers, _ or - only.",
    };
  }
  return { ok: true, value: trimmed };
}

/* ------------------------------- database ------------------------------- */
export interface ParticipantRow {
  id: string;
  hackerrank_username: string;
  normalized_username: string;
  display_name: string | null;
  verification_status: "pending" | "verified" | "invalid";
  added_at: string;
  added_by: string;
  is_active: boolean;
}

export interface StatsRow {
  participant_id: string;
  score: number | null;
  global_rank: number | null;
  problems_solved: number | null;
  rank_change: number | null;
  hacker_name: string | null;
  last_synced_at: string;
}

export interface SyncSnapshot {
  score: number | null;
  rank: number | null;
  problemsSolved: number | null;
  displayName: string | null;
}

export interface Database {
  listParticipants(): Promise<ParticipantRow[]>;
  addParticipant(username: string, displayName: string | null, addedBy: string, verificationStatus: string): Promise<ParticipantRow>;
  removeParticipant(id: string): Promise<boolean>;
  getStats(): Promise<Map<string, StatsRow>>;
  applySync(snapshot: Map<string, SyncSnapshot>, seen: number): Promise<number>;
  rateLimitHit(bucket: string, windowSeconds: number, maxHits: number): Promise<number>;
  recordSyncRun(status: "running" | "success" | "failed", message: string, seen: number, updated: number): Promise<void>;
  lastSync(): Promise<{ at: string | null; status: string }>;
}

export class DuplicateParticipantError extends Error {
  constructor() {
    super("That participant is already on the leaderboard.");
    this.name = "DuplicateParticipantError";
  }
}

/* --------------------------------- http --------------------------------- */
export function corsHeaders(req: Request, cfg: Config): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const allowed = cfg.allowedOrigins.length === 0
    ? (origin || "*")
    : (cfg.allowedOrigins.indexOf(origin) !== -1 ? origin : cfg.allowedOrigins[0]);
  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With, X-Sync-Token",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin",
  };
  if (allowed !== "*") headers["Access-Control-Allow-Credentials"] = "true";
  return headers;
}

export function json(req: Request, cfg: Config, status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(req, cfg),
      ...(extraHeaders || {}),
    },
  });
}

export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.get("cookie");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function sessionCookie(token: string, maxAgeSeconds: number, crossSite: boolean): string {
  const parts = [
    "siet_session=" + encodeURIComponent(token),
    "Path=/",
    "HttpOnly",
    "Max-Age=" + maxAgeSeconds,
    "SameSite=" + (crossSite ? "None" : "Lax"),
  ];
  if (crossSite) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(crossSite: boolean): string {
  return sessionCookie("", 0, crossSite);
}

/** Reject cross-site state-changing requests (basic CSRF defence). */
export function isSameOrigin(req: Request, cfg: Config): boolean {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return true;
  const origin = req.headers.get("origin");
  if (!origin) {
    // No Origin header (e.g. same-origin fetch, or a non-browser client).
    // Custom header check below still applies to browsers.
    return true;
  }
  if (cfg.allowedOrigins.length === 0) return true;
  return cfg.allowedOrigins.indexOf(origin) !== -1;
}

/* --------------------------- client identification ---------------------- */
export function clientKey(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  const ip = (req as any).cf?.connectingIp || (req as any).ip;
  if (ip) return String(ip);
  const ua = req.headers.get("user-agent") || "unknown";
  return "ua:" + ua.slice(0, 48);
}
