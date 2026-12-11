#!/usr/bin/env bash
# split-dispatch.sh -- the issuing agent's helper for the parallel hand-out (#1057 / #1070).
#
# The caller is identified by the agent's OWN key (store/agent-keys/<agent>, mode 0600), never by a name in the
# request. Only the agent that is the current effective broker may hand work out; anyone else gets 403 and does the
# work alone.
#
# Usage:  echo '<json>' | bash scripts/split-dispatch.sh <agent>
#   json: {"card":"#1057","requestId":"<optional, [A-Za-z0-9_-]{1,64}>","continues":"<optional, an interrupted requestId>",
#          "parts":[{"title":"...","brief":"..."}, ...]}
#   Send the SAME requestId again to ask what happened: a finished hand-out is answered from the stored result and
#   nothing is sent twice. After an interruption continue with a NEW requestId plus "continues".
# Output: the server's JSON answer; the HTTP status is on the last line as "HTTP <code>". Exit 0 only on HTTP 200.
# Env: MARVEEN_API_BASE, MARVEEN_WEB_PORT (same as agent-msg.sh), MARVEEN_AGENT_KEY_FILE (default store/agent-keys/<agent>).
set -uo pipefail

BASE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT="${1:-}"
if [ -z "$AGENT" ]; then echo "usage: split-dispatch.sh <agent>   (JSON on stdin)" >&2; exit 2; fi
case "$AGENT" in *[!A-Za-z0-9._-]*|"") echo "FAIL invalid agent id" >&2; exit 2;; esac

PORT="${MARVEEN_WEB_PORT:-${WEB_PORT:-$(sed -n 's/^WEB_PORT=//p' "$BASE/.env" 2>/dev/null | head -1 | tr -d ' "'"'"''; true)}}"
PORT="${PORT:-3420}"
API_BASE="${MARVEEN_API_BASE:-http://localhost:${PORT}}"
API_BASE="${API_BASE%/}"
KEY_FILE="${MARVEEN_AGENT_KEY_FILE:-$BASE/store/agent-keys/$AGENT}"
if [ ! -r "$KEY_FILE" ]; then echo "FAIL no agent key at $KEY_FILE -- do the work yourself" >&2; exit 1; fi
KEY="$(tr -d '[:space:]' < "$KEY_FILE")"

BODY="$(cat)"
OUT="$(printf '%s' "$BODY" | curl -s -w '\nHTTP %{http_code}' -X POST "$API_BASE/api/context-broker/split-dispatch" \
  -H "Content-Type: application/json" -H @<(printf 'Authorization: Bearer %s\n' "$KEY") --data-binary @-)"
echo "$OUT"
case "$OUT" in *"HTTP 200") exit 0;; *) exit 1;; esac
