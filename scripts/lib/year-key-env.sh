# Sourced by the shell launchers (#1004).
#
# year_key_env <install_dir> <node_bin> <--config-dir DIR | --agent NAME>
#
# Prints the `export CLAUDE_CODE_OAUTH_TOKEN=... && ` launch prefix when the
# account of this launch has a switched-on one-year key, nothing otherwise. Put it
# AFTER any other token export, so the account's own key wins. The key is read by
# $(cat ...) inside the launched shell: it never lands in argv, `ps` or a log.
year_key_env() {
  local dir="$1" node="$2"
  shift 2
  # Nothing switched on (the normal case, and every fresh install): no node start.
  grep -q '"enabled": true' "$dir/store/claude-year-keys/index.json" 2>/dev/null || return 0
  if [ -z "$node" ] || [ ! -f "$dir/dist/web/claude-year-key.js" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') year-key-env.sh: WARN a one-year key is switched on but node or dist/ is missing -- launching with the normal sign-in" >> "$dir/store/channels-failures.log"
    return 0
  fi
  local raw line
  raw="$("$node" "$dir/scripts/claude-year-key-path.mjs" "$@" 3>&1 2>>"$dir/store/channels-failures.log" 1>&2 || true)"
  line="$(printf '%s\n' "$raw" | grep -m1 -E '^/.*\.token$' || true)"
  if [ -n "$line" ] && [ -s "$line" ]; then
    printf '%s' "export CLAUDE_CODE_OAUTH_TOKEN=\"\$(cat '$line')\" && "
  fi
  return 0
}
