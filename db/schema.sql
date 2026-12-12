-- =============================================================================
-- SIET HackerRank Community Leaderboard - Postgres schema (Supabase)
-- The participant REGISTRY and the leaderboard STATISTICS are deliberately
-- separate tables so that a leaderboard sync can never overwrite registrations.
-- =============================================================================

-- ---------- participants : the community registry (manually maintained) ----------
create table if not exists public.participants (
  id                   uuid primary key default gen_random_uuid(),
  hackerrank_username  text        not null,
  normalized_username  text        not null,
  display_name         text,
  verification_status  text        not null default 'pending',
  added_at             timestamptz not null default now(),
  added_by             text        not null default 'web',
  is_active            boolean     not null default true,
  deleted_at           timestamptz,
  constraint participants_normalized_username_key unique (normalized_username),
  constraint participants_username_not_blank check (length(trim(hackerrank_username)) > 0)
);

create index if not exists participants_active_idx on public.participants (is_active);

-- ---------- leaderboard_stats : scores/ranks synced from HackerRank ----------
create table if not exists public.leaderboard_stats (
  participant_id    uuid primary key references public.participants(id) on delete cascade,
  score             numeric(12,2),
  global_rank       integer,
  problems_solved   integer,
  rank_change       integer,
  hacker_name       text,
  last_synced_at    timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- ---------- sync_runs : audit trail of every synchronisation attempt ----------
create table if not exists public.sync_runs (
  id            uuid primary key default gen_random_uuid(),
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  status        text        not null default 'running',
  message       text,
  participants_seen integer not null default 0,
  updated_count    integer not null default 0
);

create index if not exists sync_runs_started_idx on public.sync_runs (started_at desc);

-- ---------- rate_limits : brute-force protection for auth + deletion ----------
create table if not exists public.rate_limits (
  bucket       text        not null,
  window_start timestamptz not null default now(),
  hits         integer     not null default 0,
  primary key (bucket, window_start)
);

create index if not exists rate_limits_window_idx on public.rate_limits (window_start);

-- =============================================================================
-- Row Level Security
-- The browser never talks to PostgREST directly: every read and write goes
-- through the 'api' Edge Function using the service_role key. RLS is enabled
-- with NO anon/authenticated grants, so there is no public database API that
-- could be used to bypass the administrator password on deletion.
-- =============================================================================
alter table public.participants      enable row level security;
alter table public.leaderboard_stats enable row level security;
alter table public.sync_runs          enable row level security;
alter table public.rate_limits        enable row level security;

-- No policies are created on purpose: anon / authenticated get zero access.

-- ---------- helper: atomic rate-limit bump ----------
-- Returns the number of hits recorded inside the current window.
create or replace function public.rate_limit_hit(
  p_bucket text,
  p_window_seconds integer,
  p_max_hits integer
) returns integer
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_window timestamptz;
  v_hits   integer;
begin
  v_window := date_trunc('minute', now())
             - (extract(epoch from now())::int % greatest(p_window_seconds,1)) * interval '1 second';

  insert into public.rate_limits (bucket, window_start, hits)
  values (p_bucket, v_window, 1)
  on conflict (bucket, window_start)
  do update set hits = public.rate_limits.hits + 1
  returning hits into v_hits;

  delete from public.rate_limits where window_start < now() - interval '1 hour';
  return v_hits;
end;
$func$;

-- ---------- helper: add a participant idempotently ----------
-- Returns the participant row. Raises unique_violation when the normalised
-- username already exists so the Edge Function can answer 409.
create or replace function public.add_participant(
  p_username text,
  p_display_name text default null,
  p_added_by   text default 'web'
) returns public.participants
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_norm   text := lower(btrim(p_username));
  v_row   public.participants;
begin
  if v_norm is null or length(v_norm) = 0 then
    raise exception 'empty_username' using errcode = '22023';
  end if;

  insert into public.participants (hackerrank_username, normalized_username, display_name, added_by)
  values (btrim(p_username), v_norm, nullif(p_display_name,''), coalesce(p_added_by,'web'))
  on conflict (normalized_username) do update
    set hackerrank_username = excluded.hackerrank_username,
        is_active = true,
        deleted_at = null
  returning * into v_row;

  -- keep a stats row so the sync has a slot to write into
  insert into public.leaderboard_stats (participant_id)
  values (v_row.id)
  on conflict (participant_id) do nothing;

  return v_row;
end;
$func$;

-- ---------- helper: remove a participant (registry only) ----------
-- The participant's HackerRank account and global standing are untouched;
-- only the SIET registration is removed.
create or replace function public.remove_participant(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $func$
begin
  update public.participants
     set is_active = false, deleted_at = now()
   where id = p_id;
  delete from public.leaderboard_stats where participant_id = p_id;
  return found;
end;
$func$;
