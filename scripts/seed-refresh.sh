#!/usr/bin/env bash
# seed-refresh.sh -- update a shipped skill/task copy ONLY while it is provably
# untouched.
#
# Sourced by update.sh (run_seed_refresh) and run by deploy-live.sh:
#   bash scripts/seed-refresh.sh skills
#
# The problem it solves: seeding is skip-if-exists, so a fix to a file we ship
# reaches new installs only. That is how a broken recipe survived on every
# existing machine (the kanban-audit task called sqlite3/jq, absent on a stock
# Linux box, so two of its steps died silently four times a day). --reseed-fleet
# fixes it, but somebody has to run it.
#
# The safety rule, and the only reason this is allowed to write at all: a file is
# refreshed ONLY if its current bytes match SOME version we ourselves shipped.
# Then the operator demonstrably never edited it, and the worst case of a wrong
# call is that a modified file stays old -- which --reseed-fleet still handles by
# hand. An edited file is never overwritten behind the operator's back.
#
# "Some version we shipped" is the history of that path in this checkout, not
# just the current one: a machine carrying an untouched copy from two releases
# ago is just as entitled to the fix.
#
# Skills and scheduled tasks are TEMPLATED at seed time, so a historical blob is
# compared in RENDERED form, with this install's own values (#1021: skills used
# to be compared verbatim, so every skill that names the owner was permanently
# classified "modified" and never refreshed). A verbatim match counts too: older
# installers copied skills without rendering. If the operator renamed the bot
# after seeding, nothing matches and we leave the file alone -- conservative in
# the safe direction.
#
# NOT touched here: the operator's own skills/tasks (they have no seed source, so
# the loop never visits them) and CLAUDE.md (its refresh stays behind the
# explicit --regen-claudemd flag, because that file is the operator's text).
#
# SEED_REFRESH_REF: the commit whose history counts as "shipped" (default HEAD).
# The deploy passes its target, because a bare install's HEAD can lag behind.

# Render a template stream the same way the seeder does. Keep in sync with the
# sed blocks in the seeding loops of update.sh and in install-linux.sh.
render_seed_template() {
  # {{PROJECT_ROOT}} is the node seeder's alias for {{INSTALL_DIR}}
  # (substituteTemplatePlaceholders) -- without it here, any shipped task using
  # that form (ledger-live-drain does) hash-mismatches every rendered historical
  # version and is permanently classified "touched", so it never refreshes.
  sed -e "s/{{MAIN_AGENT_ID}}/${MAIN_AGENT_ID:-}/g" \
      -e "s/{{BOT_NAME}}/${BOT_NAME:-}/g" \
      -e "s/{{OWNER_NAME}}/${OWNER_NAME:-}/g" \
      -e "s|{{INSTALL_DIR}}|${INSTALL_DIR}|g" \
      -e "s|{{PROJECT_ROOT}}|${INSTALL_DIR}|g" \
      -e "s/{{WEB_PORT}}/${WEB_PORT:-3420}/g"
}

# True (0) iff every identity placeholder used by $1 has a value on this install.
# Rendering with an empty value would write "ask  before deleting" into a skill.
seed_render_ready() {
  for _ph in MAIN_AGENT_ID BOT_NAME OWNER_NAME; do
    if grep -q "{{$_ph}}" "$1" 2>/dev/null; then
      eval "_val=\"\${$_ph:-}\""
      [ -n "$_val" ] || return 1
    fi
  done
  return 0
}

# True (0) iff $1 (an installed file) is byte-identical to ANY historical version
# of $2 (a repo-relative path), verbatim or -- when $3 = "template" -- rendered.
# Compared as git blob ids, with one batched lookup: this runs inside the deploy,
# so a process per revision per file is too slow.
seed_copy_is_untouched() {
  installed="$1"; rel="$2"; mode="${3:-verbatim}"
  [ -f "$installed" ] || return 1
  cur="$(git -C "$INSTALL_DIR" hash-object --no-filters "$installed" 2>/dev/null)"
  [ -n "$cur" ] || return 1
  # Newest first, capped: a file we shipped 25+ revisions ago and never fixed
  # since is not worth the extra git calls.
  blobs="$(git -C "$INSTALL_DIR" log --format="%H:$rel" -n 25 "${SEED_REFRESH_REF:-HEAD}" -- "$rel" 2>/dev/null |
    git -C "$INSTALL_DIR" cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null |
    awk '$2 == "blob" {print $1}')"
  for blob in $blobs; do
    [ "$cur" = "$blob" ] && return 0
  done
  [ "$mode" = "template" ] || return 1
  for blob in $blobs; do
    # A version without a placeholder renders to itself: already compared above.
    git -C "$INSTALL_DIR" cat-file blob "$blob" 2>/dev/null | grep '{{' >/dev/null || continue
    candidate="$(git -C "$INSTALL_DIR" cat-file blob "$blob" | render_seed_template | git -C "$INSTALL_DIR" hash-object --stdin)"
    [ "$cur" = "$candidate" ] && return 0
  done
  return 1
}

# Refresh one seeded directory tree. $1 = repo source dir (relative), $2 = target
# root, $3 = verbatim|template.
refresh_untouched_seeds() {
  src_rel="$1"; target_root="$2"; mode="${3:-verbatim}"
  [ -d "$INSTALL_DIR/$src_rel" ] || return 0
  [ -d "$target_root" ] || return 0
  for d in "$INSTALL_DIR/$src_rel"/*/; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    [ -d "$target_root/$name" ] || continue     # not seeded here -> not ours to add
    while IFS= read -r -d '' f; do
      sub="${f#"$d"}"
      installed="$target_root/$name/$sub"
      [ -f "$installed" ] || continue           # never add files to an existing dir
      rel="$src_rel/$name/$sub"
      render=0
      if [ "$mode" = "template" ] && grep -q '{{[A-Z_]*}}' "$f" 2>/dev/null; then
        seed_render_ready "$f" || continue
        render=1
      fi
      # Already identical to what we would write -> not an update. Without this
      # the run is not idempotent: it would rewrite the same bytes and report a
      # refresh on every single update, which is exactly the kind of constant
      # signal that stops being read.
      if [ "$render" = "1" ]; then
        render_seed_template <"$f" | cmp -s - "$installed" && continue
      else
        cmp -s "$f" "$installed" && continue
      fi
      if seed_copy_is_untouched "$installed" "$rel" "$mode"; then
        # Written THROUGH the installed file, so its mode (executable bit) stays.
        if [ "$render" = "1" ]; then
          if render_seed_template <"$f" >"$installed.seedtmp"; then
            cat "$installed.seedtmp" >"$installed"
          fi
          rm -f "$installed.seedtmp"
        else
          cat "$f" >"$installed"
        fi
        SEED_REFRESH_UPDATED=$((SEED_REFRESH_UPDATED + 1))
        echo "    + $name/$sub"
      else
        SEED_REFRESH_KEPT=$((SEED_REFRESH_KEPT + 1))
      fi
    done < <(find "$d" -type f -print0)
  done
  return 0
}

# $1 = "all" (default, update.sh) or "skills" (the deploy: shipped skills only).
run_seed_refresh() {
  _scope="${1:-all}"
  # Self-initialising counters: the function must not depend on a caller having
  # set them, or it dies under `set -u` the moment it is called from anywhere
  # else (a test harness found exactly that).
  SEED_REFRESH_UPDATED="${SEED_REFRESH_UPDATED:-0}"
  SEED_REFRESH_KEPT="${SEED_REFRESH_KEPT:-0}"
  # .env values feed the template rendering.
  if [ -f "$INSTALL_DIR/.env" ]; then
    MAIN_AGENT_ID="${MAIN_AGENT_ID:-$(sed -n 's/^MAIN_AGENT_ID=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    BOT_NAME="${BOT_NAME:-$(sed -n 's/^BOT_NAME=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    OWNER_NAME="${OWNER_NAME:-$(sed -n 's/^OWNER_NAME=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    WEB_PORT="${WEB_PORT:-$(sed -n 's/^WEB_PORT=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
  fi
  refresh_untouched_seeds "seed-skills" "$HOME/.claude/skills" "template"
  # Without MAIN_AGENT_ID a rendered task comparison would be meaningless.
  if [ "$_scope" = "all" ] && [ -n "${MAIN_AGENT_ID:-}" ]; then
    refresh_untouched_seeds "seed-scheduled-tasks" "$HOME/.claude/scheduled-tasks" "template"
    # SEEDREFRESH826: the TOP-LEVEL scheduled-tasks/ dir (dream-engine,
    # memoria-heartbeat, reggeli-napindito, ledger-live-drain) was seeded by
    # ensureDefaultScheduledTasks but never refreshed -- a one-shot seed, so
    # every shipped fix reached new installs only. Measured on the reference
    # host: 5/5 live seeded copies had drifted. Same untouched-only rule.
    refresh_untouched_seeds "scheduled-tasks" "$HOME/.claude/scheduled-tasks" "template"
  fi
  if [ "$SEED_REFRESH_UPDATED" -gt 0 ]; then
    echo -e "  ${GREEN:-}✓${NC:-} Szallitott skill/feladat frissitve: ${SEED_REFRESH_UPDATED} (erintetlen masolat); megtartva: ${SEED_REFRESH_KEPT} (helyben modositott)"
  fi
  return 0
}

SEED_REFRESH_UPDATED="${SEED_REFRESH_UPDATED:-0}"
SEED_REFRESH_KEPT="${SEED_REFRESH_KEPT:-0}"

# Run directly (not sourced): the install is the checkout this script sits in.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -u
  INSTALL_DIR="${INSTALL_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
  run_seed_refresh "${1:-all}"
fi
