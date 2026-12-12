/* =============================================================================
 * API router - provider agnostic. Mounted at /api on any serverless runtime.
 * ========================================================================== */
import {
  Config, Database, DuplicateParticipantError, ParticipantRow, StatsRow,
  corsHeaders, json, parseCookies, sessionCookie, clearSessionCookie,
  issueSession, verifySession, validateUsername, normalizeUsername,
  isSameOrigin, clientKey, verifySecret, timingSafeEqual,
} from "./core.ts";
import { hackerExists } from "./hr.ts";

export const SESSION_COOKIE = "siet_session";

function routeOf(req: Request): string {
  const url = new URL(req.url);
  let p = url.pathname;
  const idx = p.indexOf("/api");
  if (idx !== -1) p = p.slice(idx + 4);
  if (!p.startsWith("/")) p = "/" + p;
  return p.replace(/\/+$/, "") || "/";
}

async function readJson(req: Request): Promise<any> {
  try {
    const text = await req.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function crossSiteNeeded(req: Request, cfg: Config): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  if (cfg.allowedOrigins.length === 0) return false;
  return cfg.allowedOrigins.indexOf(origin) === -1;
}

async function currentSession(req: Request, cfg: Config): Promise<any> {
  const cookies = parseCookies(req);
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const token = cookies[SESSION_COOKIE] || bearer;
  if (!token) return null;
  return verifySession(token, cfg.sessionSecret);
}

export async function handleRequest(req: Request, cfg: Config, db: Database): Promise<Response> {
  const route = routeOf(req);
  const method = req.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req, cfg) });
  }

  if (!isSameOrigin(req, cfg)) {
    return json(req, cfg, 403, { error: "Cross-origin request rejected." });
  }

  /* ------------------------------ routes ------------------------------- */
  try {
    /* ---- POST /auth/login ---- */
    if (route === "/auth/login" && method === "POST") {
      const body = await readJson(req);
      if (body === null) return json(req, cfg, 400, { error: "Invalid JSON body." });
      const password = String(body.password || "");
      if (!password) return json(req, cfg, 400, { error: "Password is required." });

      const key = "login:" + clientKey(req);
      const hits = await db.rateLimitHit(key, 300, 12);
      if (hits > 12) {
        return json(req, cfg, 429, {
          error: "Too many attempts. Please wait a few minutes and try again.",
          code: "rate_limited",
        });
      }

      const ok = await verifySecret(password, cfg.accessCodeHash, cfg.accessCode);
      if (!ok) {
        return json(req, cfg, 401, { error: "Incorrect access code.", code: "invalid_credentials" });
      }

      const session = await issueSession(cfg.sessionSecret, cfg.sessionTtlSeconds);
      const cross = crossSiteNeeded(req, cfg);
      return json(
        req, cfg, 200,
        { ok: true, token: session.token, expiresAt: session.payload.exp * 1000 },
        { "Set-Cookie": sessionCookie(session.token, cfg.sessionTtlSeconds, cross) },
      );
    }

    /* ---- POST /auth/logout ---- */
    if (route === "/auth/logout" && method === "POST") {
      const cross = crossSiteNeeded(req, cfg);
      return json(req, cfg, 200, { ok: true }, { "Set-Cookie": clearSessionCookie(cross) });
    }

    /* ---- GET /auth/session ---- */
    if (route === "/auth/session" && method === "GET") {
      const session = await currentSession(req, cfg);
      if (!session) {
        return json(req, cfg, 401, { authenticated: false, code: "session_expired" });
      }
      return json(req, cfg, 200, {
        authenticated: true,
        expiresAt: session.exp * 1000,
      });
    }

    /* ---- GET /leaderboard ---- */
    if (route === "/leaderboard" && method === "GET") {
      const session = await currentSession(req, cfg);
      if (!session) {
        return json(req, cfg, 401, { error: "Authentication required.", code: "session_expired" });
      }
      const [participants, stats, last] = await Promise.all([
        db.listParticipants(),
        db.getStats(),
        db.lastSync(),
      ]);
      const rows = participants.map((p: ParticipantRow) => {
        const s = stats.get(p.id);
        return {
          id: p.id,
          username: p.hackerrank_username,
          displayName: p.display_name || p.hackerrank_username,
          score: s ? s.score : null,
          rank: s ? s.global_rank : null,
          problemsSolved: s ? s.problems_solved : null,
          rankChange: s ? s.rank_change : null,
          verificationStatus: p.verification_status,
          addedAt: p.added_at,
          addedBy: p.added_by,
          lastSyncedAt: s ? s.last_synced_at : null,
        };
      });
      return json(req, cfg, 200, {
        participants: rows,
        meta: {
          lastSyncedAt: last.at,
          syncStatus: last.status,
          total: rows.length,
        },
      });
    }

    /* ---- POST /participants ---- */
    if (route === "/participants" && method === "POST") {
      const session = await currentSession(req, cfg);
      if (!session) {
        return json(req, cfg, 401, { error: "Authentication required.", code: "session_expired" });
      }
      const body = await readJson(req);
      if (body === null) return json(req, cfg, 400, { error: "Invalid JSON body." });

      const raw = String(body.username || "");
      const check = validateUsername(raw);
      if (!check.ok) {
        return json(req, cfg, 400, { error: check.error, code: "invalid_username" });
      }
      const username = check.value as string;
      const normalized = normalizeUsername(username);

      // Best-effort existence check against the public HackerRank profile API.
      // If HackerRank cannot be reached we do NOT invent data: the participant is
      // stored as "pending" until the next successful sync verifies them.
      let verificationStatus = "pending";
      let displayName: string | null = null;
      try {
        const probe = await hackerExists(username);
        if (probe.exists) {
          verificationStatus = "verified";
          displayName = probe.displayName || null;
        } else if (probe.checked) {
          return json(req, cfg, 404, {
            error: "No HackerRank account found with that username.",
            code: "username_not_found",
          });
        }
      } catch {
        /* network failure -> keep pending */
      }

      try {
        const row = await db.addParticipant(
          username,
          displayName,
          String(body.addedBy || "web"),
          verificationStatus,
        );
        return json(req, cfg, 201, { participant: row, verificationStatus: row.verification_status });
      } catch (err) {
        if (err instanceof DuplicateParticipantError) {
          return json(req, cfg, 409, {
            error: "@" + username + " is already on the leaderboard.",
            code: "duplicate_participant",
          });
        }
        console.error("add participant failed", err);
        return json(req, cfg, 500, {
          error: "Could not save the participant. Please try again in a moment.",
          code: "database_error",
        });
      }
    }

    /* ---- DELETE /participants/:id ---- */
    if (route.indexOf("/participants/") === 0 && method === "DELETE") {
      const session = await currentSession(req, cfg);
      if (!session) {
        return json(req, cfg, 401, { error: "Authentication required.", code: "session_expired" });
      }
      const id = decodeURIComponent(route.slice("/participants/".length));
      const body = await readJson(req);
      if (body === null) return json(req, cfg, 400, { error: "Invalid JSON body." });
      const password = String(body.password || "");
      if (!password) {
        return json(req, cfg, 400, { error: "Administrator password is required.", code: "admin_password_required" });
      }

      const key = "delete:" + clientKey(req);
      const hits = await db.rateLimitHit(key, 300, 8);
      if (hits > 8) {
        return json(req, cfg, 429, {
          error: "Too many deletion attempts. Please wait a few minutes.",
          code: "rate_limited",
        });
      }

      const ok = await verifySecret(
        password,
        cfg.deleteAdminPasswordHash,
        cfg.deleteAdminPassword,
      );
      if (!ok) {
        return json(req, cfg, 401, {
          error: "Incorrect administrator password.",
          code: "invalid_admin_password",
        });
      }

      try {
        const removed = await db.removeParticipant(id);
        if (!removed) {
          return json(req, cfg, 404, { error: "Participant not found.", code: "not_found" });
        }
        return json(req, cfg, 200, { ok: true });
      } catch (err) {
        console.error("remove participant failed", err);
        return json(req, cfg, 500, { error: "Could not delete the participant.", code: "database_error" });
      }
    }

    /* ---- POST /sync (called by the GitHub Actions workflow) ---- */
    if (route === "/sync" && method === "POST") {
      const token = req.headers.get("x-sync-token") || "";
      if (!cfg.syncToken || !timingSafeEqual(token, cfg.syncToken)) {
        return json(req, cfg, 401, { error: "Invalid sync token.", code: "invalid_sync_token" });
      }
      const body = await readJson(req);
      if (body === null) return json(req, cfg, 400, { error: "Invalid JSON body." });
      const entries = Array.isArray(body.leaderboard) ? body.leaderboard : [];
      if (entries.length > 20000) {
        return json(req, cfg, 413, { error: "Payload too large." });
      }

      const snapshot = new Map();
      for (const e of entries) {
        const u = normalizeUsername(String(e.username || ""));
        if (!u) continue;
        snapshot.set(u, {
          score: e.score === null || e.score === undefined ? null : Number(e.score),
          rank: e.rank === null || e.rank === undefined ? null : Number(e.rank),
          problemsSolved: e.problemsSolved === null || e.problemsSolved === undefined
            ? null : Number(e.problemsSolved),
          displayName: e.displayName ? String(e.displayName) : null,
        });
      }

      try {
        const updated = await db.applySync(snapshot, snapshot.size);
        await db.recordSyncRun(
          "success",
          String(body.message || "Synchronised " + snapshot.size + " leaderboard rows"),
          snapshot.size,
          updated,
        );
        return json(req, cfg, 200, { ok: true, updated, seen: snapshot.size });
      } catch (err) {
        console.error("sync failed", err);
        try {
          await db.recordSyncRun("failed", String((err && (err as Error).message) || err), snapshot.size, 0);
        } catch { /* ignore */ }
        return json(req, cfg, 500, { error: "Sync failed.", code: "sync_failed" });
      }
    }

    return json(req, cfg, 404, { error: "Not found." });
  } catch (err) {
    console.error("unhandled error", err);
    return json(req, cfg, 500, { error: "Internal server error.", code: "internal_error" });
  }
}
