# Claude Code's own auto-compaction window (--autocompact) for the shell launch
# paths. It is the only ceiling that can act mid-turn: everything the dashboard
# does needs an idle agent. Probed, never assumed: an unknown flag would stop
# the agent from starting at all.
#
# Usage: AUTOCOMPACT_FLAG="$(autocompact_flag "$INSTALL_DIR" "$CLAUDE" [fallback])"
# Without a fallback it mirrors src/config.ts: unset => 250000, empty or 0 => no
# flag, otherwise clamped to 100000-1000000. With one (the two watchdogs, whose
# handling is deliberately unchanged): unset or empty => the fallback, no clamp.
# Prints "--autocompact <n> " (trailing space) or nothing; always returns 0.
autocompact_flag() {
  local env_file="$1/.env" bin="$2" fallback="${3:-}" tokens=250000 line help
  line="$(grep -E '^AUTOCOMPACT_TOKENS=' "$env_file" 2>/dev/null | tail -1)" || true
  [ -n "$line" ] && tokens="$(printf '%s' "${line#*=}" | tr -d '"'"'"' \r')"
  if [ -n "$fallback" ] && { [ -z "$line" ] || [ -z "$tokens" ]; }; then tokens="$fallback"; fi
  case "$tokens" in ''|*[!0-9]*) return 0 ;; esac
  [ "$tokens" -gt 0 ] || return 0
  if [ -z "$fallback" ]; then
    [ "$tokens" -lt 100000 ] && tokens=100000
    [ "$tokens" -gt 1000000 ] && tokens=1000000
  fi
  help="$("$bin" --help 2>/dev/null)" || true
  case "$help" in *--autocompact*) printf -- '--autocompact %s ' "$tokens" ;; esac
  return 0
}
