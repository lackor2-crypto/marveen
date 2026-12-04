#!/usr/bin/env python3
"""PreToolUse / Stop hook: work goes on only after the WHOLE checkpoint came back.

taskstate-replay.py sends the reload in numbered parts and leaves a note of what
it sent. Here the transcript is checked for every part. All there in order, and joined
they equal the original character for character: the record is marked used and
the note removed. Otherwise: tool calls are refused until the full text file has been read.
Fails open on any error of its own -- it must never lock a session up (#1055).
"""
import json
import os
import re
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import checkpoint_parts as cp  # noqa: E402
import ledger_lib  # noqa: E402

TAIL_BYTES = 6 * 1024 * 1024
NOTE_TTL_SECONDS = 3600
ANSI = re.compile(r"\x1b\[[0-9;]*m")


def echo_blocks(row):
    """The PreCompact output a manual /compact left in the conversation: the
    terminal's colour codes removed, and also with its "<" escaping undone."""
    content = (row.get("message") or {}).get("content")
    if row.get("type") != "user" or not isinstance(content, str):
        return []
    if not content.startswith("<local-command-stdout>") or "PreCompact [" not in content:
        return []
    clean = ANSI.sub("", content)
    return [clean]


def hook_blocks(transcript, unescape=False):
    """The checkpoint texts in the context since the last compaction."""
    blocks = []
    with open(transcript, "rb") as f:
        f.seek(0, os.SEEK_END)
        f.seek(max(0, f.tell() - TAIL_BYTES))
        data = f.read().decode("utf-8", errors="replace")
    for line in data.split("\n"):
        if '"compact_boundary"' in line:
            blocks = []
        if "ELLENORZOPONT RESZ" not in line:
            continue
        try:
            row = json.loads(line)
            att = row.get("attachment") or {}
            for block in echo_blocks(row):
                blocks.append(block.replace("&lt;", "<") if unescape else block)
        except Exception:
            continue
        if att.get("type") != "hook_additional_context":
            continue
        content = att.get("content")
        blocks.extend(content if isinstance(content, list) else [str(content)])
    return [b for b in blocks if isinstance(b, str)]


def consume(agent):
    port = os.environ.get("WEB_PORT") or "3420"
    token = os.environ.get("MARVEEN_DASHBOARD_TOKEN", "").strip()
    try:
        if not token:
            with open(os.path.join(cp.project_root(), "store", ".dashboard-token")) as f:
                token = f.read().strip()
        req = urllib.request.Request("http://localhost:%s/api/agent-taskstate/%s/consume" % (port, agent),
                                     data=b"{}", method="POST")
        req.add_header("Authorization", "Bearer " + token)
        urllib.request.urlopen(req, timeout=4).read()
    except Exception:
        pass  # worst case the record is replayed once more


def log_check(agent, note, how, in_order, missing):
    try:
        with open(os.path.join(cp.state_dir("replay-pending"), "verify.log"), "a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": int(time.time()), "agent": agent, "parts": note.get("total"),
                                "chars": note.get("chars"), "how": how, "success": how != "failed",
                                "inOrder": in_order, "missing": missing}) + "\n")
    except Exception:
        pass


def finish(note_path, agent, note, how, in_order):
    log_check(agent, note, how, in_order, [])
    try:
        os.remove(note_path)
    except Exception:
        pass
    consume(agent)


def main():
    payload = json.load(sys.stdin)
    if payload.get("agent_id"):
        return 0  # a subagent's call: the reload belongs to the main session
    agent = ledger_lib.agent_id_from_payload(payload)
    if not agent:
        return 0
    note_path = os.path.join(cp.state_dir("replay-pending"), "%s.json" % agent)
    if not os.path.exists(note_path):
        return 0
    with open(note_path, encoding="utf-8") as f:
        note = json.load(f)
    if note.get("session") != payload.get("session_id"):
        return 0
    if time.time() - note.get("created", 0) > NOTE_TTL_SECONDS:
        os.remove(note_path)
        return 0
    with open(note["file"], encoding="utf-8", newline="") as f:
        original = f.read()
    transcript = payload.get("transcript_path") or ""
    complete, in_order, missing = cp.verify(hook_blocks(transcript), original, note["total"])
    if not complete:
        complete = cp.verify(hook_blocks(transcript, unescape=True), original, note["total"])[0]
    if complete:
        finish(note_path, agent, note, "echo" if note.get("mode") == "echo" else "parts", in_order)
        return 0
    if payload.get("hook_event_name") != "PreToolUse":
        return 0
    tool = payload.get("tool_name") or ""
    args = payload.get("tool_input") or {}
    copies = note.get("copies") or [note["file"]]
    if tool == "Read" and args.get("file_path") in copies:
        if not args.get("offset") and not args.get("limit"):
            read = sorted(set(note.get("read") or []) | {args["file_path"]})
            if len(read) == len(copies):
                finish(note_path, agent, note, "file", in_order)
            else:
                cp.write_json(note_path, dict(note, read=read))
        return 0
    if tool == "ToolSearch" or tool.endswith("__reply"):
        return 0
    if not note.get("failureLogged"):
        log_check(agent, note, "failed", in_order, missing)
        note = dict(note, failureLogged=True)
        cp.write_json(note_path, note)
    sys.stderr.write(
        "Az ellenorzopont NEM jott vissza teljesen (hianyzo reszek: %s a %d-bol). Elobb olvasd be egeszben "
        "a Read eszkozzel, offset es limit nelkul, MINDEGYIK fajlt: %s\n"
        % (", ".join(map(str, missing)) or ("rossz sorrend" if not in_order else "a szoveg elter"),
           note["total"], ", ".join(p for p in copies if p not in (note.get("read") or []))))
    return 2


if __name__ == "__main__":
    try:
        code = main()
    except Exception:
        code = 0
    sys.exit(code)
