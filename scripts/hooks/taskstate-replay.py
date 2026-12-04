#!/usr/bin/env python3
"""SessionStart hook: re-inject a sub-agent's in-flight TASK-STATE after an
in-place compact (or a resume/respawn), so the agent does NOT continue
amnesically -- worst case re-delegating work already in flight (#4).

Distinct from ledger-replay.py (that re-injects CHANNEL conversation turns for
the channel agents). This one targets sub-agent task-state, written by the
PreCompact agent-hook into store/agent-taskstate/<agent>.json.

The text goes up in numbered parts (--part N, one registered hook each), because
Claude Code shows only a preview of a hook output over 10,000 characters (#1055).
replay-verify.py marks the record consumed once every part is in the context;
until then the next start would replay it again.

Thin by design: the decision (source/consumed/TTL/empty) + the injection text
live in the dashboard (TS, unit-tested). This hook only carries source, prints
what the dashboard returns, then confirms consume. Never breaks session start
(always exit 0).
"""
import sys
import os
import json
import time
import urllib.request

# Agent identity comes from the ledger library -- ONE resolver for every hook
# (LEDGERCWD828: the cwd is mutable within a session, so this file's private
# cwd-based copy could re-attribute a session that merely cd-ed somewhere; the
# shared resolver anchors on the session's transcript_path instead).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402
import checkpoint_parts as cp  # noqa: E402

def _project_root():
    # scripts/hooks/ -> project root is two up.
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _web_port():
    # Config-driven dashboard port: WEB_PORT env, else .env, default 3420.
    port = os.environ.get("WEB_PORT")
    if not port:
        try:
            with open(os.path.join(_project_root(), ".env")) as f:
                for line in f:
                    if line.startswith("WEB_PORT="):
                        port = line.split("=", 1)[1].strip().strip('"')
                        break
        except Exception:
            pass
    return port or "3420"


API = "http://localhost:%s/api" % _web_port()


def _token():
    env = os.environ.get("MARVEEN_DASHBOARD_TOKEN", "").strip()
    if env:
        return env
    try:
        with open(os.path.join(_project_root(), "store", ".dashboard-token"), "r") as f:
            return f.read().strip()
    except Exception:
        return ""


def _main_agent_id():
    """MAIN_AGENT_ID from env, else .env, else the upstream default."""
    v = os.environ.get("MAIN_AGENT_ID")
    if v and v.strip():
        return v.strip()
    try:
        with open(os.path.join(_project_root(), ".env")) as f:
            for line in f:
                if line.startswith("MAIN_AGENT_ID="):
                    return line.split("=", 1)[1].strip().strip('"')
    except Exception:
        pass
    return "marveen"




def _req(method, path, token):
    req = urllib.request.Request(API + path, method=method)
    req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.load(r)


def main():
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):  # valid JSON that is no object: same path as unparseable input
            raise ValueError("hook payload is not a JSON object")
    except Exception:
        sys.exit(0)
    source = payload.get("source") or ""
    agent = ledger_lib.agent_id_from_payload(payload)
    if not agent:
        sys.exit(0)  # main agent / unknown -> not a sub-agent task-state target
    token = _token()
    if not token:
        sys.exit(0)

    part = cp.part_arg(sys.argv)
    started = time.time()

    # READ: ask the dashboard whether to replay (it applies source/consumed/TTL/empty).
    try:
        res = _req("GET", "/agent-taskstate/%s/replay?source=%s" % (agent, source), token)
    except Exception:
        sys.exit(0)  # dashboard unavailable -> no-op (fail-safe)
    inject = (res or {}).get("additionalContext")
    if not inject:
        sys.exit(0)  # nothing to replay

    session = payload.get("session_id")
    echo = cp.echoed_by_compact(agent, session, source, inject)
    folder = cp.state_dir("replay-pending")
    full_file = os.path.join(folder, "%s.txt" % agent)
    total = len(cp.split(inject))
    slots = 0
    if echo and part > 1:
        sys.exit(0)  # the parts are already there from the /compact output
    if part > 1 and part < total:
        try:
            slots = cp.registered_slots("taskstate-replay.py", payload.get("cwd") or "")
        except Exception:
            pass
    if part == 1:
        # Grow the registrations for next time; `slots` is what carries NOW.
        try:
            slots = cp.ensure_slots("taskstate-replay.py", total, payload.get("cwd") or "") or 0
        except Exception:
            pass
        # Written before printing: the full text and what the gate must find.
        try:
            os.makedirs(os.path.dirname(full_file), exist_ok=True)
            with open(full_file, "w", encoding="utf-8") as f:
                f.write(inject)
            copies = cp.copy_paths(agent, inject)
            for path, chunk in zip(copies, cp.split(inject, cp.FILE_MAX)):
                with open(path, "w", encoding="utf-8") as f:
                    f.write(chunk)
            cp.write_json(os.path.join(folder, "%s.json" % agent), {
                "session": session, "created": int(time.time()), "mode": "echo" if echo else "reload",
                "sha": cp.digest(inject), "total": total, "chars": len(inject),
                "file": full_file, "copies": copies})
        except Exception:
            pass  # the parts still go up

    # The files named in the head and tail are the ones the Read tool can take whole.
    names = ", ".join(cp.copy_paths(agent, inject))
    if echo:
        # The checkpoint stays in the conversation ONCE: a pointer, not a copy.
        text = ("=== TASK-FOLYTATAS (NEM uj feladat) ===\nA teljes ellenorzopont (%d resz) fentebb van, a "
                "/compact parancs kimeneteben: az az ervenyes allapot, onnan folytasd. Ha nem latod mind a %d "
                "reszt, olvasd be: %s" % (total, total, names))
    else:
        text = cp.render(inject, part, names, slots)
    if text is None:
        sys.exit(0)
    cp.wait_turn(part, started)
    # INJECT: emit the SessionStart additionalContext.
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": text,
        }
    }, ensure_ascii=False))
    sys.stdout.flush()

    sys.exit(0)


if __name__ == "__main__":
    main()
