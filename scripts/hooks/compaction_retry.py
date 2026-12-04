#!/usr/bin/env python3
"""At most ONE automatic re-compaction per compaction event (#1055).

A PostCompact hook cannot reject a summary, so the repair is one more /compact,
sent by the dashboard once the agent is idle. This file holds only the rule
(owner's decision, 2026-12-04):

  failed, nothing open          -> "retry"    (status pending)
  failed, pending, manual       -> "give-up"  (this was the retry: report, stop)
  failed, pending, auto         -> "retry"    (a new event; it gets its own one)
  passed                        -> state cleared

An open request expires after PENDING_TTL: the dashboard stops trying at 30
minutes, so an older "pending" was never run (lost on restart, deadline).

A retry is always a manual /compact, so its result can never ask for another:
there is no cycle. After "give-up" the next event starts clean.
"""
import json
import os
import time


PENDING_TTL = 40 * 60


def decide(state, failed, trigger, now=None):
    """(new_state, action). Pure."""
    state = state or {}
    now = time.time() if now is None else now
    pending = state.get("status") == "pending" and now - state.get("ts", now) < PENDING_TTL
    if not failed:
        return {}, "cleared" if pending else "none"
    if pending and trigger != "auto":
        return {}, "give-up"
    return {"status": "pending"}, "retry"


def _path(directory, agent):
    return os.path.join(directory, "compaction-retry-%s.json" % agent)


def forget(directory, agent):
    """The request never reached the dashboard: nothing is open."""
    try:
        os.remove(_path(directory, agent))
    except OSError:
        pass


def advance(directory, agent, failed, trigger):
    """Apply one check result to the agent's stored state and return the action.
    A state that cannot be stored never asks for a retry: it could loop."""
    path = _path(directory, agent)
    try:
        with open(path, encoding="utf-8") as fh:
            state = json.load(fh)
        if not isinstance(state, dict):
            raise ValueError("not an object")
    except FileNotFoundError:
        state = {}
    except (OSError, ValueError):
        state = {"status": "pending"}  # unreadable: assume one is already open
    new, action = decide(state, failed, trigger)
    try:
        if new:
            os.makedirs(directory, exist_ok=True)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(dict(new, ts=int(time.time())), fh)
            os.replace(tmp, path)
        elif os.path.exists(path):
            os.remove(path)
    except OSError:
        return "unsaved" if failed else action
    return action
