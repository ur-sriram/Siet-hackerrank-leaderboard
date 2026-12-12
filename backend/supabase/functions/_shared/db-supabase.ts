/* Supabase / PostgREST implementation of the Database interface.
 * Runs with the service_role key on the server only - the key is never sent
 * to the browser and no anon/authenticated grants exist on these tables. */
import {
  Database, DuplicateParticipantError, ParticipantRow, StatsRow, SyncSnapshot,
} from "./core.ts";

export interface SupabaseOptions {
  url: string;
  serviceKey: string;
}

function restUrl(opts: SupabaseOptions, path: string): string {
  return opts.url.replace(/\/+$/, "") + "/rest/v1/" + path;
}

async function rpc<T>(opts: SupabaseOptions, fn: string, body: unknown): Promise<T> {
  const res = await fetch(restUrl(opts, "rpc/" + fn), {
    method: "POST",
    headers: {
      apikey: opts.serviceKey,
      Authorization: "Bearer " + opts.serviceKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error("rpc " + fn + " failed (" + res.status + "): " + text.slice(0, 300));
  }
  return (await res.json()) as T;
}

export function createSupabaseDatabase(opts: SupabaseOptions): Database {
  const headers = {
    apikey: opts.serviceKey,
    Authorization: "Bearer " + opts.serviceKey,
    "Content-Type": "application/json",
  };

  async function select<T>(path: string): Promise<T[]> {
    const res = await fetch(restUrl(opts, path), { headers });
    if (!res.ok) {
      throw new Error("select " + path + " failed (" + res.status + ")");
    }
    return (await res.json()) as T[];
  }

  return {
    async listParticipants(): Promise<ParticipantRow[]> {
      const rows = await select<ParticipantRow[]>(
        "participants?is_active=eq.true&select=*&order=added_at.asc",
      );
      return rows || [];
    },

    async addParticipant(
      username: string,
      displayName: string | null,
      addedBy: string,
      verificationStatus = "pending",
    ): Promise<ParticipantRow> {
      const rows = await rpc<ParticipantRow[]>("add_participant", {
        p_username: username,
        p_display_name: displayName,
        p_added_by: addedBy,
      });
      if (!rows || rows.length === 0) {
        throw new Error("add_participant returned no row");
      }
      const row = rows[0];
      if (verificationStatus && row.verification_status !== verificationStatus) {
        await fetch(restUrl(opts, "participants?id=eq." + row.id), {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=representation" },
          body: JSON.stringify({ verification_status: verificationStatus }),
        });
        row.verification_status = verificationStatus as any;
      }
      return row;
    },

    async removeParticipant(id: string): Promise<boolean> {
      const res = await rpc<boolean>("remove_participant", { p_id: id });
      return res === true || res === "true";
    },

    async getStats(): Promise<Map<string, StatsRow>> {
      const rows = await select<StatsRow[]>("leaderboard_stats?select=*");
      const map = new Map<string, StatsRow>();
      for (const r of rows || []) map.set(r.participant_id, r);
      return map;
    },

    async applySync(snapshot: Map<string, SyncSnapshot>, seen: number): Promise<number> {
      const participants = await this.listParticipants();
      const previous = await this.getStats();

      const statsPayload: any[] = [];
      const verifyPayload: any[] = [];

      for (const p of participants) {
        const snap = snapshot.get(p.normalized_username);
        if (!snap) {
          // No fresh data for this participant: keep the last known good values.
          continue;
        }
        const prev = previous.get(p.id);
        const prevRank = prev ? prev.global_rank : null;
        const rankChange = prevRank !== null && snap.rank !== null ? prevRank - snap.rank : null;

        statsPayload.push({
          participant_id: p.id,
          score: snap.score,
          global_rank: snap.rank,
          problems_solved: snap.problemsSolved,
          rank_change: rankChange,
          hacker_name: snap.displayName,
          last_synced_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        verifyPayload.push({
          id: p.id,
          verification_status: "verified",
          display_name: snap.displayName || p.display_name,
        });
      }

      if (statsPayload.length > 0) {
        const res = await fetch(restUrl(opts, "leaderboard_stats"), {
          method: "POST",
          headers: { ...headers, Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify(statsPayload),
        });
        if (!res.ok) {
          const text = await res.text();
          throw new Error("stats upsert failed (" + res.status + "): " + text.slice(0, 300));
        }
      }

      if (verifyPayload.length > 0) {
        // Patch each participant so that a sync can never overwrite the
        // registration itself - only the verification flag and display name.
        for (const v of verifyPayload) {
          await fetch(restUrl(opts, "participants?id=eq." + v.id), {
            method: "PATCH",
            headers: { ...headers, Prefer: "return=minimal" },
            body: JSON.stringify({
              verification_status: v.verification_status,
              display_name: v.display_name,
            }),
          });
        }
      }

      return statsPayload.length;
    },

    async rateLimitHit(bucket: string, windowSeconds: number, maxHits: number): Promise<number> {
      const hits = await rpc<number>("rate_limit_hit", {
        p_bucket: bucket,
        p_window_seconds: windowSeconds,
        p_max_hits: maxHits,
      });
      return Number(hits || 0);
    },

    async recordSyncRun(
      status: "running" | "success" | "failed",
      message: string,
      seen: number,
      updated: number,
    ): Promise<void> {
      await fetch(restUrl(opts, "sync_runs"), {
        method: "POST",
        headers: { ...headers, Prefer: "return=minimal" },
        body: JSON.stringify({
          status,
          message: String(message).slice(0, 500),
          participants_seen: seen,
          updated_count: updated,
          finished_at: new Date().toISOString(),
        }),
      });
    },

    async lastSync(): Promise<{ at: string | null; status: string }> {
      const rows = await select<any[]>(
        "sync_runs?select=started_at,status&order=started_at.desc&limit=1",
      );
      if (!rows || rows.length === 0) return { at: null, status: "never" };
      const success = await select<any[]>(
        "sync_runs?status=eq.success&select=started_at&order=started_at.desc&limit=1",
      );
      const at = success && success.length ? success[0].started_at : rows[0].started_at;
      return { at: at || null, status: rows[0].status || "unknown" };
    },
  };
}
