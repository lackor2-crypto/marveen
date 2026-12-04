#!/usr/bin/env python3
"""Fingerprints of text the machine typed into an agent's terminal (#1055).

In the transcript such text is indistinguishable from the owner typing, so every
script that uses `tmux send-keys -l` records it here, and the PreCompact
checkpoint keeps it out of the owner's requirements. Same file and hash as
src/web/injected-prompts.ts. Only a hash is stored, never the text.

Usage from a shell script:  injected_prompts.py "<the text about to be typed>"
"""
import hashlib
import json
import os
import re
import sys
import time


def default_path():
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.environ.get("MARVEEN_INJECTED_PROMPTS") or os.path.join(root, "store", "injected-prompts.jsonl")


def fingerprint(text):
    return hashlib.sha1(re.sub(r"\s+", "", text or "").encode("utf-8")).hexdigest()


def record(text, path=None):
    """Best effort: bookkeeping must never stop a delivery."""
    if not (text or "").strip() or text.startswith("/"):
        return
    path = path or default_path()
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": int(time.time() * 1000), "fp": fingerprint(text)}) + "\n")
    except OSError:
        pass


def load(path=None):
    out = set()
    try:
        with open(path or default_path(), encoding="utf-8") as f:
            for line in f:
                try:
                    out.add(json.loads(line)["fp"])
                except Exception:
                    continue
    except OSError:
        pass
    return out


if __name__ == "__main__":
    record(sys.argv[1] if len(sys.argv) > 1 else sys.stdin.read())
