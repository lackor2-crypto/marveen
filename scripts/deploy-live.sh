#!/usr/bin/env bash
# deploy-live.sh
#
# Closes the "landed code never reaches the running app" gap (kanban 3b92bbec).
#
# The fleet lands work to origin/main via PRs (scripts/land-pr.sh). But the
# dashboard runs from the checkout at PROJECT_ROOT (dist/index.js), and nothing
# pulled origin/main onto that disk or rebuilt dist/. On 2026-09-04 this meant a
# full day of merged work (#8, #9, #10/#169, #11, #207) sat in git while the
# service ran a build from 2026-09-03 04:27. Symptom was silent: git HEAD looked
# current, the app did not.
#
# This guard is the missing "deploy" step, run on a timer: fetch origin/main,
# and IF it advanced past what is materialized on disk (or dist/ is older than
# the sources, or node_modules is older than the lockfile), materialize the new
# tree, install dependencies, rebuild, and restart the dashboard through
# systemd -- then verify the app actually answers.
#
# Deliberately conservative, in the spirit of dashboard-health-guard.sh:
#   - Never touches the working tree if it has LOCAL edits to tracked files:
#     a hand-fix in the live checkout is work, not garbage, and must not be
#     clobbered by an automatic pull. It logs loudly and skips instead.
#   - Only ever fast-forwards to origin/main. It does not merge, rebase, force,
#     or move to any other ref.
#   - Installs dependencies when the lockfile moved, BEFORE building: `npm run
#     build` installs nothing, so a commit that adds a package used to go live
#     with that package missing from node_modules.
#   - Builds BEFORE restarting. A broken build leaves the old, working dist/ and
#     the running service untouched -- a bad commit cannot take the app down.
#   - Single-flight (flock): overlapping timer ticks, or a tick during a manual
#     deploy, wait out or skip rather than racing.
#   - "Zero" is two different things and it tells them apart: a fetch that FAILS
#     (offline, auth) is logged as "could not see upstream -- NOT up to date",
#     never as "nothing to deploy".
#   - Topology-agnostic: works whether PROJECT_ROOT is a normal checkout (fresh
#     install) or a bare repo that hosts .worktrees/ (this host's setup).
#   - Always exits 0 under the timer, so a transient hiccup does not park the
#     unit in `failed` and silence future deploys. Real failures are logged and
#     best-effort alerted, not swallowed by a dead unit.
#
# Kill switch: MARVEEN_AUTO_DEPLOY=0 disables it (the guard logs and exits 0).

set -uo pipefail

BASE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# #804: run from a linked worktree (.worktrees/<name>, where agents land their work), BASE is that throwaway checkout: no
# .env, a .git FILE -- so it used to "deploy" into the worktree itself (npm install + build there, a restart of a unit that
# does not exist) while the live install kept the old code, and it exited 0. The install is the MAIN checkout the
# worktree belongs to (the same resolution heavy-job.sh uses for its queue), so take that one.
if [ -f "$BASE/.git" ]; then
  common="$(git -C "$BASE" rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -n "$common" ]; then
    case "$common" in /*) ;; *) common="$BASE/$common" ;; esac
    main="$(cd "$common/.." 2>/dev/null && pwd)"
    [ -n "$main" ] && [ -d "$main/.git" ] && [ -f "$main/scripts/deploy-live.sh" ] && BASE="$main"
  fi
fi

# Read the install's own identity, never the author's (host-agnostic rule).
env_val() { sed -n "s/^$1=//p" "$BASE/.env" 2>/dev/null | tail -1 | tr -d '"'"'"'\r'; }

# PROJECT_ROOT is the checkout the SERVICE runs from. On this host that is the
# bare-repo top level; .env may point elsewhere on another install. Default to
# this script's repo root, which is correct for a normal checkout.
ROOT="${MARVEEN_PROJECT_ROOT:-$(env_val PROJECT_ROOT)}"
[ -n "$ROOT" ] && [ -d "$ROOT/.git" ] || ROOT="$BASE"
GIT_DIR="$ROOT/.git"

SERVICE_ID="${SERVICE_ID:-$(env_val SERVICE_ID)}"
[ -n "$SERVICE_ID" ] || SERVICE_ID="$(env_val MAIN_AGENT_ID)"
[ -n "$SERVICE_ID" ] || SERVICE_ID="marveen"

PORT="${WEB_PORT:-$(env_val WEB_PORT)}"
PORT="${PORT:-3420}"
URL="http://localhost:${PORT}/"
UNIT="${SERVICE_ID}-dashboard.service"

STATE_DIR="${MARVEEN_STORE:-$ROOT/store}"
LOG="$STATE_DIR/deploy.log"
SHA_FILE="$STATE_DIR/.deployed-sha"
LOCK="$STATE_DIR/deploy.lock"
BRANCH="main"
# Overridable only so the test suite can drive the health loop fast; production
# uses the defaults (20 tries x 2s = up to ~40s for a slow restart to answer).
HTTP_WAIT_TRIES="${MARVEEN_DEPLOY_HTTP_TRIES:-20}"
HTTP_WAIT_GAP="${MARVEEN_DEPLOY_HTTP_GAP:-2}"

mkdir -p "$STATE_DIR" 2>/dev/null || true
log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG" 2>/dev/null || true; }

# Best-effort alert on a real deploy failure: always logs, and tries to hand the
# message to the main agent via the local dashboard so it reaches the owner on
# their channel. Never fatal -- if the dashboard is down (the very case we might
# be alerting about), the log line is the durable record.
alert() {
  local msg="$1"
  log "ALERT: $msg"
  local token
  token="$(cat "$STATE_DIR/.dashboard-token" 2>/dev/null || true)"
  [ -n "$token" ] || return 0
  curl -s -o /dev/null --max-time 8 -X POST "http://localhost:${PORT}/api/messages" \
    -H "Content-Type: application/json" -H @<(printf 'Authorization: Bearer %s\n' "$token") \
    -d "$(printf '{"from":"%s","to":"%s","content":"[DEPLOY] %s"}' "$SERVICE_ID" "$SERVICE_ID" "$msg")" \
    2>/dev/null || true
}

if [ "${MARVEEN_AUTO_DEPLOY:-1}" = "0" ]; then
  log "MARVEEN_AUTO_DEPLOY=0 -- auto-deploy disabled, skipping."
  exit 0
fi

git_root() { git --git-dir="$GIT_DIR" --work-tree="$ROOT" -c core.bare=false "$@"; }

# Single-flight. If another deploy (or a manual one) holds the lock, skip this
# tick quietly -- the next tick will pick up any newer main.
exec 9>"$LOCK" 2>/dev/null || { log "cannot open lock $LOCK -- skipping"; exit 0; }
if ! flock -n 9; then
  log "another deploy holds the lock -- skipping this tick."
  exit 0
fi

# --- 1. See upstream. A failed fetch is NOT "up to date". -------------------
if ! git --git-dir="$GIT_DIR" fetch --quiet origin "$BRANCH" 2>>"$LOG"; then
  log "could not fetch origin/$BRANCH (offline/auth?) -- NOT deploying, and NOT assuming up to date."
  exit 0
fi

# The BARE name "origin/$BRANCH" is not an unambiguous ref: git searches
# refs/heads/ BEFORE refs/remotes/, so a local branch literally named
# "origin/main" (a mistyped `git branch origin/main`, or a
# `git fetch origin main:origin/main`) shadows the remote-tracking ref -- and the
# `2>/dev/null` here swallowed even the "refname is ambiguous" warning that would
# have said so. That happened on 2026-09-06: from 19:46 every tick finished OK in
# about a second, reporting "already current" while reading a 14-commit-old
# commit, so nothing that landed afterwards ever reached the live install. A
# green "Finished" on an unmeasured state is the failure this file exists to
# prevent, so read the full ref and say the shadow out loud.
MAIN_REF="refs/remotes/origin/$BRANCH"
if git --git-dir="$GIT_DIR" show-ref --verify --quiet "refs/heads/origin/$BRANCH"; then
  log "WARNING: a local branch named 'origin/$BRANCH' (refs/heads/origin/$BRANCH) shadows the remote-tracking ref. Deploying from $MAIN_REF. Clean it up with: git branch -D origin/$BRANCH"
fi
TARGET="$(git --git-dir="$GIT_DIR" rev-parse "$MAIN_REF" 2>/dev/null)"
if [ -z "$TARGET" ]; then
  log "$MAIN_REF did not resolve -- skipping."
  exit 0
fi
SHORT="$(git --git-dir="$GIT_DIR" rev-parse --short "$TARGET" 2>/dev/null)"

DEPLOYED="$(cat "$SHA_FILE" 2>/dev/null || true)"

# What is physically materialized on disk right now? (Diff the work tree against
# the target; empty means the files already are the target.)
# Pathspec is ':/' (repo root), NOT '.': '.' is relative to the shell's cwd, so
# running this script from a subdirectory of the work tree (e.g. an agent
# worktree under .worktrees/ that lives inside ROOT) would scope the diff to
# that subdir and see the rest of the tree as unchanged -- reporting an empty
# diff, poisoning the .deployed-sha baseline, and REFUSING on the next tick. The
# ':/' magic pathspec is anchored to the work-tree root regardless of cwd.
TREE_DIFF="$(git_root diff --name-only "$TARGET" -- :/ 2>/dev/null | head -1)"

# dist/ staleness: any tracked *.ts newer than dist/index.js means a rebuild is
# due even if the tree already matches (e.g. a materialize happened without a
# build, exactly the incident this guard was written for).
NEED_BUILD=0
if [ ! -f "$ROOT/dist/index.js" ]; then
  NEED_BUILD=1
elif [ -n "$(find "$ROOT/src" -name '*.ts' -newer "$ROOT/dist/index.js" -print -quit 2>/dev/null)" ]; then
  NEED_BUILD=1
fi

# Dependency staleness. `npm run build` does NOT install anything, so a commit
# that ADDS a dependency used to land, build and restart while the package was
# missing from node_modules -- the feature then 404'd/threw at runtime on the
# live install only, with a green deploy log. (Found while landing pdfjs-dist,
# kanban f7d423e7: the browser asked /vendor/pdfjs/... and got "not installed".)
#
# The measure is the INSTALLED state, not a recorded sha: npm writes
# node_modules/.package-lock.json on every successful install, mirroring what is
# actually on disk. If the lockfile is newer than that mirror (or the mirror is
# missing), the install did not happen yet -- and it STAYS true until an install
# succeeds, so a failed tick retries instead of being forgotten. Same idiom as
# the dist/ staleness check above.
#
# Only meaningful where there is a package.json at all; an install without one
# is not a thing, and we must not invent work for a repo that has no npm side.
deps_stale() {
  [ -f "$ROOT/package.json" ] || return 1
  [ -d "$ROOT/node_modules" ] || return 0
  [ -f "$ROOT/node_modules/.package-lock.json" ] || return 0
  [ -f "$ROOT/package-lock.json" ] || return 1
  [ "$ROOT/package-lock.json" -nt "$ROOT/node_modules/.package-lock.json" ] && return 0
  return 1
}
NEED_INSTALL=0
deps_stale && NEED_INSTALL=1

# --- Nothing to build or restart? -------------------------------------------
# If the disk already matches origin/main AND dist/ is fresh, the running app is
# current -- do not restart it. Just record the baseline sha (so a first run, or
# one after a manual deploy like this host's, does not churn on the next tick).
if [ -z "$TREE_DIFF" ] && [ "$NEED_BUILD" = "0" ] && [ "$NEED_INSTALL" = "0" ]; then
  if [ "$TARGET" != "$DEPLOYED" ]; then
    printf '%s\n' "$TARGET" > "$SHA_FILE" 2>/dev/null || true
    log "already current at $SHORT (disk matches origin/main, dist fresh) -- recorded baseline, no restart."
  fi
  exit 0
fi

# --- 2. Never clobber a local hand-edit of a TRACKED file. ------------------
# We compare the work tree against the LAST DEPLOYED sha (what we put there). If
# it differs from that by anything other than moving toward TARGET, someone
# edited the live checkout by hand -- stop and let a human sort it out.
#
# First run, or a lost/missing .deployed-sha: we have NO recorded baseline, so
# the STRAY check below has nothing to compare against and would materialize
# unconditionally -- silently dropping any hand-edit of a tracked file. But we
# must NOT simply refuse whenever the tree differs from origin/main either: a
# STALE install differs by definition, and refusing there is exactly the
# incident this guard exists to fix (a tree that is a clean materialization of
# an OLDER commit must still deploy). So distinguish stale from hand-edited:
# find the most recent commit (within the last 20 of origin/main) that the work
# tree is a CLEAN materialization of, and adopt it as the baseline. If the tree
# matches no known commit, it carries genuine local edits -> stop for a manual
# bootstrap rather than clobber them.
if [ -z "$DEPLOYED" ]; then
  BASELINE=""
  for c in $(git --git-dir="$GIT_DIR" rev-list --max-count=20 "origin/$BRANCH" 2>/dev/null); do
    if [ -z "$(git_root diff --name-only "$c" -- :/ 2>/dev/null | head -1)" ]; then
      BASELINE="$c"; break
    fi
  done
  if [ -n "$BASELINE" ]; then
    DEPLOYED="$BASELINE"
    log "no .deployed-sha -- work tree is a clean materialization of $(git --git-dir="$GIT_DIR" rev-parse --short "$BASELINE" 2>/dev/null), adopting it as baseline for the hand-edit check."
  else
    log "no .deployed-sha and the work tree is not a clean materialization of any of the last 20 origin/$BRANCH commits -- likely a hand-edited/bootstrap checkout, NOT auto-deploying. Land or revert by hand first."
    alert "Marveen deploy: nincs .deployed-sha es a fa egyetlen ismert commitnak sem tiszta materializacioja -- kezi bootstrap kell, nem deployolok. store/deploy.log."
    exit 0
  fi
fi

if [ -n "$DEPLOYED" ]; then
  LOCAL_EDITS="$(git_root diff --name-only "$DEPLOYED" -- :/ 2>/dev/null)"
  # Files that legitimately change between DEPLOYED and TARGET:
  FORWARD="$(git --git-dir="$GIT_DIR" diff --name-only "$DEPLOYED" "$TARGET" 2>/dev/null)"
  STRAY="$(comm -23 <(printf '%s\n' "$LOCAL_EDITS" | sort -u) <(printf '%s\n' "$FORWARD" | sort -u) | grep -v '^$' || true)"
  if [ -n "$STRAY" ]; then
    log "REFUSING to deploy: the live checkout has local edits to tracked files not part of $DEPLOYED..$SHORT:"
    printf '%s\n' "$STRAY" | while read -r f; do [ -n "$f" ] && log "    local-edit: $f"; done
    log "    -> commit/land or revert these by hand, then the next tick will deploy. (No auto-clobber.)"
    exit 0
  fi
fi

# --- 3. Materialize origin/main onto the live checkout. ---------------------
IS_BARE="$(git --git-dir="$GIT_DIR" config --get core.bare 2>/dev/null || echo false)"
log "deploying $DEPLOYED..$SHORT (bare=$IS_BARE, tree_diff=$([ -n "$TREE_DIFF" ] && echo yes || echo no), need_build=$NEED_BUILD, need_install=$NEED_INSTALL)"

if [ "$IS_BARE" = "true" ]; then
  # Bare top-level that hosts .worktrees/: flipping core.bare would evict the
  # worktree that sits on main. Instead materialize the tree in place with
  # plumbing -- read-tree -u --reset makes the work tree exactly match TARGET,
  # including deletions, and resets the index, without moving a symbolic HEAD.
  if ! git --git-dir="$GIT_DIR" --work-tree="$ROOT" read-tree -u --reset "$TARGET" 2>>"$LOG"; then
    log "read-tree materialize FAILED -- aborting before build/restart (old build stays live)."
    exit 0
  fi
else
  # Normal checkout (e.g. a fresh install): fast-forward hard to origin/main.
  if ! git --git-dir="$GIT_DIR" --work-tree="$ROOT" reset --hard "$TARGET" 2>>"$LOG"; then
    log "reset --hard FAILED -- aborting before build/restart (old build stays live)."
    exit 0
  fi
fi

# --- 4. Install dependencies BEFORE the build, if the lockfile moved. -------
# Re-measured AFTER materializing, because the new package-lock.json only exists
# on disk now. `npm install` (not `npm ci`) on purpose: ci wipes node_modules,
# and on a host whose agent worktrees symlink into it that is a much bigger
# hammer than the job needs. A failed install aborts BEFORE the build, so the
# previous working dist/ and the running service stay untouched.
INSTALL_CMD="${MARVEEN_DEPLOY_INSTALL_CMD:-npm install --no-audit --no-fund}"

# A node_modules/node_modules symlink that points back at node_modules itself
# is worktree-convenience debris (a `ln -s` onto an already-linked path nests
# the link INSIDE the target). npm then tries to rename it as an extraneous
# package and dies with ENOTDIR, and because the failed install aborts before
# the build, every 3-minute tick repeated the same failure (2026-09-28: 37
# failed ticks, 15:42-17:43, the live app stuck on the old build). Removing the
# self-loop is lossless; anything else under node_modules is left alone.
heal_node_modules_loop() {
  local nested="$ROOT/node_modules/node_modules"
  [ -L "$nested" ] || return 0
  [ "$(readlink -f "$nested" 2>/dev/null)" = "$(readlink -f "$ROOT/node_modules" 2>/dev/null)" ] || return 0
  if rm -f "$nested" 2>>"$LOG"; then
    log "removed self-referencing node_modules/node_modules symlink before the install."
  else
    log "could not remove the self-referencing node_modules/node_modules symlink -- the install will probably fail."
  fi
}

if deps_stale; then
  heal_node_modules_loop
  log "dependencies are stale (package-lock.json newer than node_modules) -- running: $INSTALL_CMD"
  if ! ( cd "$ROOT" && bash -c "$INSTALL_CMD" ) >>"$LOG" 2>&1; then
    log "DEPENDENCY INSTALL FAILED for $SHORT -- NOT building or restarting; the previous working dist/ stays live."
    alert "Marveen deploy: a fuggosegek telepitese elbukott a(z) $SHORT commitnal, a regi build fut tovabb. Nezd meg: store/deploy.log."
    exit 0
  fi
fi

# --- 5. Build BEFORE restart. A broken build must not take the app down. ----
# Build and restart commands are overridable so tests can exercise the git and
# decision logic without npm/systemd; the defaults are the real thing.
# The default build takes its turn on the heavy-job queue (card #683): a tsc
# build overlapping a full test run and browser runs froze the VM on 2026-10-17.
# A tree without scripts/heavy-job.sh yet (first deploy that brings it in) builds directly.
BUILD_CMD="${MARVEEN_DEPLOY_BUILD_CMD:-if [ -f scripts/heavy-job.sh ]; then bash scripts/heavy-job.sh deploy-build -- npm run build; else npm run build; fi}"
RESTART_CMD="${MARVEEN_DEPLOY_RESTART_CMD:-systemctl --user restart "$UNIT"}"
if ! ( cd "$ROOT" && bash -c "$BUILD_CMD" ) >>"$LOG" 2>&1; then
  log "BUILD FAILED for $SHORT -- NOT restarting; the previous working dist/ stays live."
  alert "Marveen deploy: build failed a(z) $SHORT commitnal, a regi build fut tovabb. Nezd meg: store/deploy.log."
  exit 0
fi

# Record the sha only after a successful build+materialize, so a failed tick
# retries next time instead of marking a half-deploy as done.
printf '%s\n' "$TARGET" > "$SHA_FILE" 2>/dev/null || true

# --- Shipped skills (#1021). A landed fix to a shipped skill reaches this
# install's copy here -- ONLY a copy nobody edited (see scripts/seed-refresh.sh).
# Never fatal: a refresh problem must not stop the deploy.
if [ -f "$ROOT/scripts/seed-refresh.sh" ]; then
  if seed_out="$(INSTALL_DIR="$ROOT" SEED_REFRESH_REF="$TARGET" bash "$ROOT/scripts/seed-refresh.sh" skills 2>&1)"; then
    [ -n "$seed_out" ] && log "skill refresh: $seed_out"
  else
    log "skill refresh FAILED (the deploy goes on): $seed_out"
  fi
fi

# --- 6. Restart through systemd (never a hand-rolled node process). ---------
if ! bash -c "$RESTART_CMD" 2>>"$LOG"; then
  log "restart FAILED for $SHORT ($RESTART_CMD)."
  alert "Marveen deploy: a $UNIT ujrainditasa nem sikerult ($SHORT). store/deploy.log."
  exit 0
fi

# --- 7. Verify the app actually came back. ----------------------------------
if [ "${MARVEEN_DEPLOY_SKIP_HEALTH:-0}" = "1" ]; then
  log "DEPLOYED $SHORT (health check skipped by MARVEEN_DEPLOY_SKIP_HEALTH)."
  exit 0
fi
ok=0
for i in $(seq 1 "$HTTP_WAIT_TRIES"); do
  # The assignment's exit status is curl's, so `|| code=000` fires exactly on a
  # curl failure -- and overwrites, rather than appends to, the "000" curl
  # already printed for a refused connection (the old `|| echo 000` produced
  # "000000", which is != "000", so ok=1 on the first tick and the health check
  # never actually verified: store/deploy.log said "HTTP 000000"). Only a real
  # HTTP answer counts as up: 2xx/3xx, plus 401/403 because a password-protected
  # dashboard answers with those.
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$URL" 2>/dev/null)" || code=000
  case "$code" in 2*|3*|401|403) ok=1; break;; esac
  sleep "$HTTP_WAIT_GAP"
done

if [ "$ok" = "1" ]; then
  log "DEPLOYED $SHORT live (HTTP $code, $UNIT restarted)."
else
  log "deployed $SHORT but the dashboard is NOT answering after restart -- dashboard-health-guard will keep trying."
  alert "Marveen deploy: $SHORT kikerult, de a dashboard nem valaszol az ujrainditas utan. store/deploy.log."
fi

exit 0
