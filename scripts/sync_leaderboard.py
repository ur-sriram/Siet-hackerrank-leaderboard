#!/usr/bin/env python3
"""Synchronise the SIET community leaderboard from HackerRank.

Flow (mirrors the deployed architecture):

    HackerRank REST API
        -> this script (run by the GitHub Actions scheduled workflow)
        -> POST /api/sync on the serverless backend (authenticated with SYNC_TOKEN)
        -> participants/leaderboard_stats tables
        -> website

The participant registry is NEVER touched here: only rows that already exist in
the registry are updated, and a failed sync leaves the previous data in place.
"""
import json
import os
import random
import re
import sys
import time

try:
    import requests
except ImportError:
    print("requests is required: pip install requests", file=sys.stderr)
    raise SystemExit(2)

HR_BASE = os.environ.get("HR_BASE", "https://www.hackerrank.com")
CONTEST = os.environ.get("HR_CONTEST", "hackerrank-orchestrate-december26")
CHALLENGE = os.environ.get("HR_CHALLENGE", "are-the-campaigns-working")
API_URL = (os.environ.get("LEADERBOARD_API_URL") or "").rstrip("/")
SYNC_TOKEN = os.environ.get("SYNC_TOKEN") or ""
HR_EMAIL = os.environ.get("HR_EMAIL") or ""
HR_PASSWORD = os.environ.get("HR_PASSWORD") or ""
PAGE_LIMIT = int(os.environ.get("HR_PAGE_LIMIT", "100"))
MAX_PAGES = int(os.environ.get("HR_MAX_PAGES", "40"))
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def log(message):
    print("[sync] " + str(message), flush=True)


def new_session():
    session = requests.Session()
    session.headers.update({
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": HR_BASE + "/",
        "Origin": HR_BASE,
    })
    return session


def extract_csrf(html):
    patterns = [
        r"csrfToken%22:%22([^%]+)%22",
        r"csrfToken\"?:\"?\s*\"?([^\"\'<>\s,}]+)",
        r"name=[\"\']csrf_token[\"\']\s+value=[\"\']([^\"\']+)",
        r"csrf-token[\"\']?\s*[:=]\s*[\"\']([^\"\']+)",
    ]
    for pattern in patterns:
        match = re.search(pattern, html)
        if match:
            return match.group(1)
    return None


def login(session):
    """Authenticate against HackerRank and return True on success."""
    if not HR_EMAIL or not HR_PASSWORD:
        log("HR_EMAIL / HR_PASSWORD are not set - cannot authenticate.")
        return False

    response = session.get(HR_BASE + "/auth/login", timeout=45)
    if response.status_code != 200:
        log("Could not load the login page (HTTP " + str(response.status_code) + ").")
        return False

    token = extract_csrf(response.text)
    body = {
        "login": HR_EMAIL,
        "password": HR_PASSWORD,
        "remember_me": True,
        "fallback": True,
    }
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-CSRF-Token"] = token
        body["csrf_token"] = token

    response = session.post(
        HR_BASE + "/rest/auth/login", data=json.dumps(body), headers=headers, timeout=45
    )
    try:
        payload = response.json()
    except Exception:
        payload = {}

    if payload.get("status") is True:
        log("Authenticated to HackerRank as " + HR_EMAIL)
        return True

    errors = payload.get("errors") or ["unknown error"]
    log("HackerRank login failed: " + "; ".join(str(e) for e in errors))
    return False


def request_json(session, url, attempts=4):
    """GET with retry/backoff for 429, 5xx and network errors."""
    delay = 3
    for attempt in range(1, attempts + 1):
        try:
            response = session.get(url, timeout=45)
        except Exception as exc:
            log("network error on attempt " + str(attempt) + ": " + str(exc))
            time.sleep(delay)
            delay = min(delay * 2, 30)
            continue

        if response.status_code == 200:
            try:
                return response.json()
            except Exception:
                log("invalid JSON from " + url)
                return None

        if response.status_code in (429, 500, 502, 503, 504):
            wait = delay
            retry_after = response.headers.get("Retry-After")
            if retry_after:
                try:
                    wait = max(wait, int(retry_after))
                except ValueError:
                    pass
            log("HTTP " + str(response.status_code) + " on attempt " + str(attempt) +
                " - retrying in " + str(wait) + "s")
            time.sleep(wait)
            delay = min(delay * 2, 45)
            continue

        log("HTTP " + str(response.status_code) + " for " + url)
        return None
    return None


def candidate_endpoints():
    return [
        "/rest/contests/" + CONTEST + "/challenges/" + CHALLENGE + "/leaderboard",
        "/rest/contests/" + CONTEST + "/leaderboard/" + CHALLENGE,
        "/rest/contests/" + CONTEST + "/leaderboard",
    ]


def find_rows(payload):
    """Locate the list of participant rows inside an arbitrary JSON payload."""
    if isinstance(payload, list):
        return payload
    if not isinstance(payload, dict):
        return []
    for key in ("models", "leaderboard", "rows", "data", "users", "hackers",
                "results", "items", "total_rank", "rankings"):
        value = payload.get(key)
        if isinstance(value, list) and value:
            return value
        if isinstance(value, dict):
            nested = find_rows(value)
            if nested:
                return nested
    for value in payload.values():
        if isinstance(value, list) and value and isinstance(value[0], dict):
            return value
    return []


def pick(row, names):
    for name in names:
        if name in row and row[name] is not None:
            return row[name]
    return None


def normalise(rows):
    """Convert raw HackerRank rows into the app payload shape."""
    out = []
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        user = row.get("hacker") if isinstance(row.get("hacker"), dict) else row
        username = pick(user, ["username", "hacker_username", "handle", "user_name"])
        if not username and isinstance(user.get("user"), dict):
            username = pick(user["user"], ["username", "handle"])
        if not username:
            continue
        username = str(username).strip()
        if not username:
            continue
        key = username.lower()
        if key in seen:
            continue
        seen.add(key)

        score = pick(row, ["score", "points", "total_score", "hacker_score", "current_score"])
        rank = pick(row, ["rank", "position", "rank_index", "current_rank", "hacker_rank"])
        solved = pick(row, ["solved", "problems_solved", "no_of_questions_solved",
                             "solved_count", "num_solved"])

        def number(value):
            if value is None:
                return None
            try:
                return float(value)
            except (TypeError, ValueError):
                return None

        rank_number = number(rank)
        if rank_number is not None and rank_number <= 0:
            rank_number = None
        score_number = number(score)
        if score_number is not None and score_number < 0:
            score_number = None

        out.append({
            "username": username,
            "score": score_number,
            "rank": int(rank_number) if rank_number is not None else None,
            "problemsSolved": int(number(solved)) if number(solved) is not None else None,
            "displayName": pick(user, ["display_name", "name", "full_name"]),
        })
    return out


def fetch_leaderboard(session):
    """Fetch and merge every leaderboard page we can reach."""
    merged = {}
    for endpoint in candidate_endpoints():
        offset = 0
        pages = 0
        collected = 0
        while pages < MAX_PAGES:
            url = (HR_BASE + endpoint + "?offset=" + str(offset) + "&limit=" + str(PAGE_LIMIT))
            payload = request_json(session, url)
            if payload is None:
                break
            rows = find_rows(payload)
            if not rows:
                break
            for entry in normalise(rows):
                merged.setdefault(entry["username"].lower(), entry)
            collected += len(rows)
            pages += 1
            if len(rows) < PAGE_LIMIT:
                break
            offset += PAGE_LIMIT
            time.sleep(0.6 + random.random() * 0.4)
        if collected:
            log("fetched " + str(collected) + " raw rows from " + endpoint)
            return list(merged.values())
        log("no rows from " + endpoint)
    return []


def push(leaderboard, message):
    if not API_URL:
        log("LEADERBOARD_API_URL is not set - nothing to push to.")
        return False
    if not SYNC_TOKEN:
        log("SYNC_TOKEN is not set - refusing to push.")
        return False
    url = API_URL + "/api/sync"
    payload = {"leaderboard": leaderboard, "message": message}
    for attempt in range(1, 5):
        try:
            response = requests.post(
                url,
                json=payload,
                headers={"X-Sync-Token": SYNC_TOKEN, "Content-Type": "application/json"},
                timeout=60,
            )
        except Exception as exc:
            log("push network error: " + str(exc))
            time.sleep(3 * attempt)
            continue
        if response.status_code == 200:
            log("sync accepted: " + response.text[:200])
            return True
        log("push failed with HTTP " + str(response.status_code) + ": " + response.text[:200])
        time.sleep(3 * attempt)
    return False


def main():
    if not API_URL:
        log("LEADERBOARD_API_URL is not set.")
        return 1

    session = new_session()
    if not login(session):
        log("aborting: HackerRank authentication is required to read the leaderboard.")
        return 3

    leaderboard = fetch_leaderboard(session)
    if not leaderboard:
        log("no leaderboard data retrieved - previous data is left untouched.")
        return 4

    log("normalised " + str(len(leaderboard)) + " leaderboard entries")
    if not push(leaderboard, "Synced " + str(len(leaderboard)) + " entries"):
        log("could not deliver the sync - previous data is left untouched.")
        return 5
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
