#!/usr/bin/env python3
"""Open-time store for the sidebar-inbox extension.

Records when each thread was opened (for Frequent) and last touched (opened or
un-settled, for the auto-settle idle clock), so every device using this node
shares the same state. Holds session IDs and timestamps only, never content.

It also tracks pull requests a thread follows, so the sidebar can settle the
thread when its PR merges. Candidates are found in the thread's own user and
assistant messages (never system prompts, which repeat the same links in every
thread), and PR status comes from the local `gh` login.

  GET  /state                    -> {"opens", "touched", "follows", "prs", "now"}
  POST /open     {"id"}          -> records an open (and a touch)
  POST /touch    {"id"}          -> records a touch only (un-settle)
  GET  /candidates?id=<session>  -> PRs linked in that thread, newest mention first
  POST /follow   {"id", "repo", "number"}
  POST /unfollow {"id"}
  POST /park     {"id", "until"?}  -> parks a thread, optionally until a time (ms)
  POST /unpark   {"id"}
  POST /settled  {"ids": [...]}   -> logs when threads were first seen settled
"""
import argparse
import calendar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlsplit

DAY = 86_400_000
OPEN_KEEP = 21 * DAY
TOUCH_KEEP = 90 * DAY
# Bouncing between two threads should not count as dozens of opens.
OPEN_GAP = 10 * 60_000
MAX_SESSIONS = 5000
MAX_BODY = 4096
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
PR_URL_RE = re.compile(r"https?://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)")
PR_TTL = 10 * 60_000
# Long enough to say "+N today" for any time zone, short enough to stay small.
SETTLE_LOG_KEEP = 2 * DAY
CANDIDATE_LIMIT = 8
SESSIONS_DB = Path(os.environ.get("TERM_LLM_SESSIONS_DB", Path.home() / ".local/share/term-llm/sessions.db"))
GH = shutil.which("gh") or next((p for p in ("/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh") if Path(p).exists()), None)
PR_LOCK = threading.Lock()
REFRESHING = set()

DATA_DIR = Path(os.environ.get("SIDEBAR_INBOX_DIR", Path.home() / ".local/share/term-llm/sidebar-inbox"))
STATE_FILE = DATA_DIR / "state.json"
LOCK = threading.Lock()


def now_ms():
    return int(time.time() * 1000)


def load():
    try:
        data = json.loads(STATE_FILE.read_text())
    except (OSError, ValueError):
        return {"opens": {}, "touched": {}, "follows": {}, "prs": {}, "parked": {}, "settled_log": {}}
    opens = data.get("opens") if isinstance(data.get("opens"), dict) else {}
    touched = data.get("touched") if isinstance(data.get("touched"), dict) else {}
    follows = data.get("follows") if isinstance(data.get("follows"), dict) else {}
    prs = data.get("prs") if isinstance(data.get("prs"), dict) else {}
    parked = data.get("parked") if isinstance(data.get("parked"), dict) else {}
    settled_log = data.get("settled_log") if isinstance(data.get("settled_log"), dict) else {}
    return {
        "opens": {k: [int(t) for t in v if isinstance(t, (int, float))] for k, v in opens.items()
                  if isinstance(k, str) and isinstance(v, list)},
        "touched": {k: int(v) for k, v in touched.items() if isinstance(k, str) and isinstance(v, (int, float))},
        "follows": {k: v for k, v in follows.items() if isinstance(k, str) and isinstance(v, dict)
                    and REPO_RE.match(str(v.get("repo", ""))) and isinstance(v.get("number"), int)},
        "prs": {k: v for k, v in prs.items() if isinstance(k, str) and isinstance(v, dict)},
        "parked": {k: {"at": int(v["at"]), "until": int(v["until"]) if isinstance(v.get("until"), (int, float)) else None}
                   for k, v in parked.items() if isinstance(k, str) and isinstance(v, dict)
                   and isinstance(v.get("at"), (int, float))},
        "settled_log": {k: int(v) for k, v in settled_log.items()
                        if isinstance(k, str) and isinstance(v, (int, float))},
    }


def prune(state, now):
    opens = {}
    for key, times in state["opens"].items():
        kept = sorted(t for t in times if now - t < OPEN_KEEP)
        if kept:
            opens[key] = kept
    touched = {k: v for k, v in state["touched"].items() if now - v < TOUCH_KEEP}
    if len(touched) > MAX_SESSIONS:
        touched = dict(sorted(touched.items(), key=lambda kv: kv[1])[-MAX_SESSIONS:])
        opens = {k: v for k, v in opens.items() if k in touched}
    follows = state.get("follows", {})
    keys = {pr_key(f["repo"], f["number"]) for f in follows.values()}
    prs = {k: v for k, v in state.get("prs", {}).items() if k in keys}
    # Parked threads can wait for months, so they are never aged out here.
    return {"opens": opens, "touched": touched, "follows": follows, "prs": prs,
            "parked": state.get("parked", {}),
            "settled_log": {k: v for k, v in state.get("settled_log", {}).items() if now - v < SETTLE_LOG_KEEP}}


def pr_key(repo, number):
    return f"{repo}#{number}"


FAILED_CONCLUSIONS = {"FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"}
FAILED_STATES = {"FAILURE", "ERROR"}
PENDING_STATES = {"PENDING", "EXPECTED"}


def summarize_checks(rollup):
    """failing, running, passing, or None when the PR has no checks."""
    if not rollup:
        return None
    running = False
    for check in rollup:
        if check.get("__typename") == "StatusContext":
            state = check.get("state")
            if state in FAILED_STATES:
                return "failing"
            running = running or state in PENDING_STATES
        else:
            if check.get("conclusion") in FAILED_CONCLUSIONS:
                return "failing"
            running = running or check.get("status") != "COMPLETED"
    return "running" if running else "passing"


def summarize_review(decision, requests):
    if decision == "APPROVED":
        return "approved"
    if decision == "CHANGES_REQUESTED":
        return "changes"
    if decision == "REVIEW_REQUIRED" or requests:
        return "requested"
    return None


def fetch_pr(repo, number):
    """PR status, review and checks from gh, or None when gh is missing or fails."""
    if not GH:
        return None
    try:
        out = subprocess.run(
            [GH, "pr", "view", str(number), "-R", repo, "--json",
             "state,isDraft,mergedAt,title,url,reviewDecision,reviewRequests,statusCheckRollup"],
            capture_output=True, text=True, timeout=25, check=True,
        ).stdout
        data = json.loads(out)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    raw = str(data.get("state") or "OPEN").upper()
    state = "merged" if raw == "MERGED" else "closed" if raw == "CLOSED" else "draft" if data.get("isDraft") else "open"
    merged_at = None
    if data.get("mergedAt"):
        merged_at = calendar.timegm(time.strptime(data["mergedAt"], "%Y-%m-%dT%H:%M:%SZ")) * 1000
    live = state in ("open", "draft")
    return {"repo": repo, "number": number, "state": state, "merged_at": merged_at,
            "title": str(data.get("title") or "")[:200], "url": str(data.get("url") or ""),
            "checks": summarize_checks(data.get("statusCheckRollup") or []) if live else None,
            "review": summarize_review(data.get("reviewDecision"), data.get("reviewRequests") or []) if live else None,
            "checked_at": now_ms()}


def refresh_prs(keys):
    """Fetches stale PRs outside the state lock, then stores the results."""
    results = {}
    for key in keys:
        repo, number = key.rsplit("#", 1)
        info = fetch_pr(repo, int(number))
        if info:
            results[key] = info
    with LOCK:
        state = load()
        state["prs"].update(results)
        save(prune(state, now_ms()))
    with PR_LOCK:
        REFRESHING.difference_update(keys)


def refresh_stale(state, wait=False):
    now = now_ms()
    stale = []
    for follow in state["follows"].values():
        key = pr_key(follow["repo"], follow["number"])
        info = state["prs"].get(key)
        # A merged PR never changes back, so stop polling it.
        if info and (info.get("state") == "merged" or now - info.get("checked_at", 0) < PR_TTL):
            continue
        stale.append(key)
    with PR_LOCK:
        stale = [k for k in dict.fromkeys(stale) if k not in REFRESHING]
        REFRESHING.update(stale)
    if not stale:
        return
    if wait:
        refresh_prs(stale)
    else:
        threading.Thread(target=refresh_prs, args=(stale,), daemon=True).start()


def candidates(session_id):
    """PRs linked in a thread's user/assistant messages, newest mention first."""
    try:
        db = sqlite3.connect(f"file:{SESSIONS_DB}?mode=ro", uri=True, timeout=5)
        try:
            rows = db.execute(
                "SELECT text_content FROM messages WHERE session_id = ? AND role IN ('user', 'assistant') "
                "AND text_content LIKE '%github.com/%/pull/%' ORDER BY sequence DESC",
                (session_id,),
            ).fetchall()
        finally:
            db.close()
    except sqlite3.Error:
        return []
    found = []
    for (text,) in rows:
        for repo, number in reversed(PR_URL_RE.findall(text or "")):
            key = pr_key(repo, int(number))
            if key not in found:
                found.append(key)
    found = found[:CANDIDATE_LIMIT]
    with LOCK:
        cache = load()["prs"]
    out = []
    for key in found:
        repo, number = key.rsplit("#", 1)
        info = cache.get(key) or fetch_pr(repo, int(number)) or {
            "repo": repo, "number": int(number), "state": "unknown", "title": "",
            "url": f"https://github.com/{repo}/pull/{number}"}
        out.append(info)
    return out


def set_follow(session_id, repo=None, number=None):
    with LOCK:
        state = prune(load(), now_ms())
        if repo:
            state["follows"][session_id] = {"repo": repo, "number": number}
        else:
            state["follows"].pop(session_id, None)
        save(prune(state, now_ms()))
    if repo:
        # Check right away so the chip shows real status.
        with LOCK:
            fresh = load()
        refresh_stale(fresh, wait=True)
    return snapshot()


def set_parked(session_id, until=None, park=True):
    with LOCK:
        now = now_ms()
        state = prune(load(), now)
        if park:
            state["parked"][session_id] = {"at": now, "until": until}
        else:
            state["parked"].pop(session_id, None)
            # Coming back off the shelf restarts the idle clock.
            state["touched"][session_id] = now
        save(prune(state, now))
        return {**state, "now": now}


def log_settled(ids):
    with LOCK:
        now = now_ms()
        state = prune(load(), now)
        for session_id in ids:
            # Several devices may report the same settle; the first time wins.
            state["settled_log"].setdefault(session_id, now)
        save(prune(state, now))
        return {**state, "now": now}


def save(state):
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=DATA_DIR, prefix=".state-", suffix=".json")
    with os.fdopen(fd, "w") as handle:
        json.dump(state, handle, separators=(",", ":"))
    os.replace(tmp, STATE_FILE)


def record(session_id, kind):
    with LOCK:
        now = now_ms()
        state = prune(load(), now)
        if kind == "open":
            times = state["opens"].setdefault(session_id, [])
            if not times or now - times[-1] >= OPEN_GAP:
                times.append(now)
        state["touched"][session_id] = now
        state = prune(state, now)
        save(state)
        return {**state, "now": now}


def snapshot():
    with LOCK:
        now = now_ms()
        state = prune(load(), now)
    refresh_stale(state)
    return {**state, "now": now}


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def route(self):
        return urlsplit(self.path).path.rstrip("/").rsplit("/", 1)[-1]

    def do_GET(self):
        name = self.route()
        if name in ("", "health", "sidebar-inbox"):
            self.reply(200, {"ok": True})
        elif name == "state":
            self.reply(200, snapshot())
        elif name == "candidates":
            session_id = (parse_qs(urlsplit(self.path).query).get("id") or [""])[0]
            if not ID_RE.match(session_id):
                self.reply(400, {"error": "invalid id"})
                return
            self.reply(200, {"candidates": candidates(session_id)})
        else:
            self.reply(404, {"error": "not found"})

    def do_POST(self):
        name = self.route()
        if name not in ("open", "touch", "follow", "unfollow", "park", "unpark", "settled"):
            self.reply(404, {"error": "not found"})
            return
        # A JSON content type keeps plain cross-site form posts out.
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            self.reply(415, {"error": "expected application/json"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            self.reply(413, {"error": "body too large"})
            return
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            self.reply(400, {"error": "invalid JSON"})
            return
        if name == "settled":
            ids = payload.get("ids") if isinstance(payload, dict) else None
            if not isinstance(ids, list) or len(ids) > 500 or not all(isinstance(i, str) and ID_RE.match(i) for i in ids):
                self.reply(400, {"error": "invalid ids"})
                return
            self.reply(200, log_settled(ids))
            return
        session_id = payload.get("id") if isinstance(payload, dict) else None
        if not isinstance(session_id, str) or not ID_RE.match(session_id):
            self.reply(400, {"error": "invalid id"})
            return
        if name == "follow":
            repo, number = payload.get("repo"), payload.get("number")
            if not isinstance(repo, str) or not REPO_RE.match(repo) or not isinstance(number, int) or number <= 0:
                self.reply(400, {"error": "invalid pull request"})
                return
            self.reply(200, set_follow(session_id, repo, number))
        elif name == "unfollow":
            self.reply(200, set_follow(session_id))
        elif name == "park":
            until = payload.get("until")
            if until is not None and (not isinstance(until, int) or isinstance(until, bool) or until <= 0):
                self.reply(400, {"error": "invalid until"})
                return
            self.reply(200, set_parked(session_id, until))
        elif name == "unpark":
            self.reply(200, set_parked(session_id, park=False))
        else:
            self.reply(200, record(session_id, name))

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
