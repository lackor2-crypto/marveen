#!/usr/bin/env bash
# land-pr.sh -- Land the current worktree's commits to main via a GitHub PR
# that the CI (.github/workflows/ci.yml) gates.
#
# MIERT (2026-09-03, Boss dontese "A", kartya 61a83b22):
# A teljes teszt-suite egy pre-push hookban ANTI-PATTERN -- a terhelt fejlesztoi/
# flotta-gepen a parhuzamos subprocessek miatt rendszertelenul bukott (30-34/435),
# holott a tartalom izolaltan 435/435 zold. A teljes suite helye a CI: tiszta,
# dedikalt ubuntu runneren, Node 20 ES 22, ~2 perc, flakyseg NELKUL.
#
# Ez a landolas UJ, HIVATALOS utja: nem direktben pusholunk a main-re, hanem
# felnyomunk egy branchet, PR-t nyitunk, MEGVARJUK amig a CI zold, es CSAK akkor
# merge-elunk. Igy egy rossz commit sosem kerul a main-re a teljes suite nelkul.
# A main-re a direkt push amugy sem menne at: a branch protection required
# checkje a `ci-passed`, es az enforce_admins be van kapcsolva.
#
# A lokalis pre-push kapu (install-test-gate-hook.sh) csak a KOZVETLEN main/master
# push-nal fut (tsc + syntax-check); a land-pr egy FEATURE branchet pushol, azt a
# kapu ATENGEDI. Ezert a gyors tipushiba-ellenorzest a land-pr MAGA futtatja le a
# branch push ELOTT -- a HEAD-rol nyitott IZOLALT worktree-ben, tehat pontosan azt
# meri, ami felmegy, nem a (esetleg piszkos) munkafat. A TELJES suite-ot a CI meri.
#
# Hasznalat (egy git worktree-bol, a landolando commitokkal a HEAD-en):
#   scripts/land-pr.sh "PR cim" ["PR leiras"]
#   scripts/land-pr.sh --branch <branch-nev> "PR cim" ["PR leiras"]
#   scripts/land-pr.sh --no-merge "PR cim"     # csak PR-t nyit, nem merge-el
#   (cd <worktree> && scripts/land-pr.sh "PR cim")   # alhejban: a merge utan a
#       worktree torlodik (#384), igy a hivo shell nem marad torolt mappaban
#
# Kornyezeti valtozok (opcionalis):
#   LAND_PR_CI_WAIT_MAX   -- meddig varjunk a CI-re, masodpercben (alap: 1800)
#   LAND_PR_EMPTY_GRACE   -- ures rollup tureshatara, masodpercben (alap: 120)
#   LAND_PR_KEEP_WORKTREE -- 1 = a sikeres merge utan NE torolje a tiszta worktree-t
#
# Kovetelmeny: `gh` CLI bejelentkezve a push-fiokkal (GITHUB_PUSH_ACCOUNT),
# `node` es telepitett node_modules, es az `origin` remote a valodi repora
# mutat. A script host-agnosztikus: a repot az origin-bol olvassa ki.
set -euo pipefail

BASE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CI_VERDICT="$BASE/scripts/lib/ci-verdict.mjs"
EMPTY_DIAG="$BASE/scripts/lib/empty-run-diagnosis.mjs"
CARD_REMINDER="$BASE/scripts/lib/card-reminder.mjs"

die() { echo "land-pr: HIBA -- $*" >&2; exit 1; }

# Az izolalt tipusellenorzo worktree takaritasa (a trap minden kilepesi uton fut).
TSC_TMP=""
cleanup() {
  if [ -n "$TSC_TMP" ]; then
    git worktree remove --force "$TSC_TMP/wt" >/dev/null 2>&1 || true
    rm -rf "$TSC_TMP"
    TSC_TMP=""
  fi
}
trap cleanup EXIT

# --- argumentumok --------------------------------------------------------------
BRANCH=""
DO_MERGE=1
TITLE=""
BODY=""
while [ $# -gt 0 ]; do
  case "$1" in
    # A `shift 2` hianyzo argumentummal `set -e` alatt NEMA kilepes lenne (exit 1,
    # semmilyen uzenet nelkul), ezert eloszor ellenorzunk.
    --branch)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || die "a --branch utan add meg a branch nevet is."
      BRANCH="$2"; shift 2 ;;
    --no-merge) DO_MERGE=0; shift ;;
    # A fejlec-kommentet az ELSO nem-komment sorig irjuk ki. Fix sorszammal
    # (`sed -n '2,33p'`) a sugo nemán csonkul, amint a fejlec egy sorral no.
    -h|--help) awk 'NR>1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) if [ -z "$TITLE" ]; then TITLE="$1"; elif [ -z "$BODY" ]; then BODY="$1"; fi; shift ;;
  esac
done
[ -n "$TITLE" ] || die "adj meg egy PR cimet. Pl: scripts/land-pr.sh \"fix(x): ...\""

# --- kornyezet ellenorzese -----------------------------------------------------
command -v gh >/dev/null 2>&1 || die "a 'gh' CLI nincs telepitve."
command -v node >/dev/null 2>&1 || die "a 'node' nincs telepitve -- a CI-allapot ertelmezesehez kell."
[ -f "$CI_VERDICT" ] || die "hianyzik a CI-verdikt parser: $CI_VERDICT"
[ -f "$EMPTY_DIAG" ] || die "hianyzik az ures-rollup diagnoszta: $EMPTY_DIAG"

# Melyik worktree-bol futunk? (a bare top-level nem jo -- ott nincs HEAD)
git rev-parse --show-toplevel >/dev/null 2>&1 \
  || die "ezt egy git worktree-bol futtasd (nem a bare repobol). Lasd scripts/agent-worktree.sh."

# A cel-repo az origin-bol (host-agnosztikus). FONTOS: a repo egy FORK, ezert a
# `gh` alapbol az UPSTREAM-re nyitna PR-t -- minden gh hivasnal explicit -R kell.
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
# Harom remote-sema: https://host/owner/repo(.git), git@host:owner/repo(.git),
# es ssh://git@host/owner/repo(.git). Az utolsonal a "ssh://<user@host>/" prefixet
# vagjuk le (a [^/]+ elnyeli a "git@host" reszt, mert abban nincs '/').
REPO="$(printf '%s' "$ORIGIN_URL" | sed -E 's#^(https?://[^/]+/|ssh://[^/]+/|git@[^:]+:)##; s#\.git$##')"
case "$REPO" in */*) : ;; *) die "nem sikerult a repot kiolvasni az origin-bol ('$ORIGIN_URL')." ;; esac

# A landolando commitok a HEAD-en. Ha a HEAD == origin/main, nincs mit landolni.
git fetch -q origin main || die "nem sikerult fetch-elni az origin/main-t."

# A CSUPASZ "origin/main" NEM egyertelmu ref. A git keresesi sorrendjeben a
# refs/heads/ ELOREBB van a refs/remotes/-nel, tehat ha valaki letrehoz egy
# `origin/main` nevu LOKALIS agat (elgepelt `git branch origin/main`, vagy egy
# `git fetch origin main:origin/main`), onnantol minden `origin/main` olvasas AZT
# a helyi agat latja a tavoli helyett -- es a git egy "warning: refname
# 'origin/main' is ambiguous." sort is a kimenet ELEJERE tesz. 2026-09-06-an ez
# allitotta meg a landolast: a `rev-list --count` valasza "warning: ...\n17" lett,
# amit a lenti szam-ellenorzes -- helyesen -- nem fogadott el szamnak.
# Ezert MINDENHOL a teljes refet olvassuk, es hangosan szolunk az arnyek-agrol.
MAIN_REF="refs/remotes/origin/main"
if git show-ref --verify --quiet refs/heads/origin/main; then
  echo "land-pr: FIGYELEM -- letezik egy 'origin/main' nevu LOKALIS ag" >&2
  echo "land-pr: (refs/heads/origin/main), ami elfedi a tavoli agat. Most a teljes" >&2
  echo "land-pr: refbol dolgozom ($MAIN_REF), de erdemes eltakaritani:" >&2
  echo "land-pr:   git branch -D origin/main" >&2
fi

# A "0" itt KET dolgot jelenthetne: tenyleg nincs mit landolni, vagy a git hivas
# elszallt. A kettot a kilepokod donti el, nem a szam.
set +e
AHEAD="$(git rev-list --count "$MAIN_REF"..HEAD 2>&1)"
ahead_rc=$?
set -e
[ "$ahead_rc" -eq 0 ] \
  || die "nem tudom megallapitani, hany commit-tal vagy elorebb az origin/main-nal -- a 'git rev-list' hibaval tert vissza (exit $ahead_rc): $AHEAD"
case "$AHEAD" in
  ''|*[!0-9]*) die "a 'git rev-list --count' valasza nem szam ('$AHEAD'), ezert nem tudom, van-e mit landolni." ;;
esac
[ "$AHEAD" -gt 0 ] || die "a HEAD nincs elorebb az origin/main-nal -- nincs mit landolni."

# Branch nev: ha nem adtak meg, generalunk egyet a HEAD-bol.
if [ -z "$BRANCH" ]; then
  CUR="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || echo '')"
  if [ -n "$CUR" ] && [ "$CUR" != "main" ] && [ "$CUR" != "master" ]; then
    BRANCH="$CUR"
  else
    BRANCH="land/$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
  fi
fi

echo "land-pr: branch='$BRANCH'  cim='$TITLE'  (HEAD $AHEAD commit-tal elorebb az origin/main-nal)" >&2

# #763: a felulet (web/) erintese eseten a landolas NEM "kesz": a kartya csak bongeszos vegigkattintas nyoma mellett mehet
# waiting-be (a szerver 409-cel vissza is utasitja). Hangos figyelmeztetes, hogy a landolas ne zarja le a munkat.
# #1010: under pipefail a producer piped into an early-quitting reader (grep -q, head) dies of SIGPIPE and the whole
# pipeline "fails". So the output is collected first, and the check reads it from a here-string.
CHANGED_FILES="$(git diff --name-only "$MAIN_REF"...HEAD 2>/dev/null || true)"
if grep -q '^web/' <<<"$CHANGED_FILES"; then
  echo "land-pr: ======================================================================" >&2
  echo "land-pr: FELULET: ez a landolas a web/ mappat erinti. Bongeszos vegigkattintas" >&2
  echo "land-pr: nelkul NINCS KESZ: kulon, ures web-only peldanyon, valodi bongeszoben" >&2
  echo "land-pr: (Playwright) kattints vegig, es irj kommentet a kartyara ('vegigkattintas':" >&2
  echo "land-pr: mit kattintottal, mit mertel, mit NEM probaltal). Enelkul a szerver nem" >&2
  echo "land-pr: engedi a kartyat a varakozoba." >&2
  echo "land-pr: ======================================================================" >&2
fi

# #766: uj kulso fuggoseg (Vault-azonosito) a diffben -> kell hozza varazslo-sor (SetupItem.vaultIds) vagy indokolt kivetel.
# A CI kapu (external-deps-gate.test.ts) ugyis megbukik; ez azert szol HANGOSAN, hogy ne a CI-n derulljon ki.
ADDED_SRC="$(git diff -U0 "$MAIN_REF"...HEAD -- src 2>/dev/null | grep -E '^\+' | grep -vE '^\+\+\+' || true)"
if grep -qE "getSecret\(['\"]|VAULT[A-Z0-9_]* *= *['\"]" <<<"$ADDED_SRC"; then
  echo "land-pr: ======================================================================" >&2
  echo "land-pr: KULSO FUGGOSEG: a diff uj Vault-azonositot hoz be. Kell hozza sor a" >&2
  echo "land-pr: Beallitasok varazslojaba (setup-wizard-registry.ts, vaultIds) es az" >&2
  echo "land-pr: Attekintes onellenorzesebe, vagy indokolt kivetel a" >&2
  echo "land-pr: governance/external-deps-exceptions.json-ban. Enelkul a CI megbukik." >&2
  echo "land-pr: ======================================================================" >&2
fi

# #823 (Boss TG 4151/4154): egy "fix" commit teszt nelkul nem landolhat. A javitas zara a regresszios teszt: ha a
# javitast valaki visszaalitja, a teszt bukik es a CI nem engedi be. A kapu a landolando commitokon megy vegig, es
# CSAK a "fix" kezdetu cimu commitot nezi: a commit sajat fajljai kozott kell egy *.test.* fajl.
# Kivetel (kimondott indokkal, a PR-leirasba kerul): LAND_PR_FIX_WITHOUT_TEST="miert nem tesztelheto".
NOTEST_FIXES=""
while IFS= read -r c; do
  [ -n "$c" ] || continue
  COMMIT_FILES="$(git show --name-only --format= "$c" 2>/dev/null || true)"
  if ! grep -q '\.test\.' <<<"$COMMIT_FILES"; then
    NOTEST_FIXES="$NOTEST_FIXES$(git show -s --format='  %h %s' "$c" | cut -c1-150)"$'\n'
  fi
done < <(git log --no-merges --format='%h' --grep='^fix' "$MAIN_REF"..HEAD 2>/dev/null)
if [ -n "$NOTEST_FIXES" ]; then
  if [ -n "${LAND_PR_FIX_WITHOUT_TEST:-}" ]; then
    echo "land-pr: figyelem: teszt nelkuli javitas, kimondott indokkal: $LAND_PR_FIX_WITHOUT_TEST" >&2
    BODY="${BODY:+$BODY

}Teszt nelkuli javitas, indok: $LAND_PR_FIX_WITHOUT_TEST"
  else
    echo "land-pr: ======================================================================" >&2
    echo "land-pr: TESZT NELKULI JAVITAS -- ezek a 'fix' commitok nem erintenek tesztfajlt:" >&2
    printf '%s' "$NOTEST_FIXES" >&2
    echo "land-pr: A javitas zara a regresszios teszt (ha visszaallitjak, bukjon). Irj" >&2
    echo "land-pr: hozza tesztet (src/__tests__/), commitold, futtasd ujra. Ha tenyleg nem" >&2
    echo "land-pr: tesztelheto: LAND_PR_FIX_WITHOUT_TEST=\"indok\" scripts/land-pr.sh ..." >&2
    echo "land-pr: ======================================================================" >&2
    die "teszt nelkuli 'fix' commit, ezert NEM pusholok."
  fi
fi

# --- 0. gyors lokalis tipusellenorzes a push ELOTT -----------------------------
# A pre-push kapu a feature-branch push-t atengedi (csak main/master push-nal fut),
# ezert a gyors, determinisztikus tipushiba-szurest ITT vegezzuk el: egy elgepelt
# tipus ne 2-3 perc CI utan deruljon ki, hanem meg push elott.
#
# IZOLALT WORKTREE-BEN futtatjuk, nem a munkafan. A munkafa piszkos lehet, es
# akkor a tsc MAST ellenorizne, mint ami felmegy -- mindket iranyba tevedhetne:
# egy meg nem commitolt javitas hamis zoldet, egy meg nem commitolt WIP-tores
# hamis pirosat adna. A HEAD-et ellenorizzuk, mert azt pusholjuk.
TSC_BIN="$BASE/node_modules/.bin/tsc"
[ -x "$TSC_BIN" ] \
  || die "hianyzik a TypeScript fordito ($TSC_BIN). A worktree-ben nincs telepitve a node_modules -- futtass 'npm ci'-t, vagy hasznald a scripts/agent-worktree.sh-t, ami symlinkeli."

echo "land-pr: gyors tipusellenorzes a HEAD-en, izolalt worktree-ben (tsc --noEmit)..." >&2
TSC_TMP="$(mktemp -d -t land-pr-tsc-XXXXXX)" || die "nem sikerult ideiglenes konyvtarat letrehozni a tipusellenorzeshez."
set +e
wt_err="$(git worktree add --detach -q "$TSC_TMP/wt" HEAD 2>&1)"
wt_rc=$?
set -e
[ "$wt_rc" -eq 0 ] || die "nem sikerult izolalt worktree-t nyitni a HEAD-re (exit $wt_rc): $wt_err"
ln -sfn "$BASE/node_modules" "$TSC_TMP/wt/node_modules"
set +e
# The tsc is a heavy job: it takes its turn on the machine-wide queue (card #683).
if [ -f "$BASE/scripts/heavy-job.sh" ]; then
  ( cd "$TSC_TMP/wt" && bash "$BASE/scripts/heavy-job.sh" land-tsc -- "$TSC_BIN" --noEmit )
else
  ( cd "$TSC_TMP/wt" && "$TSC_BIN" --noEmit )
fi
tsc_rc=$?
set -e
if [ "$tsc_rc" -ne 0 ]; then
  die "a HEAD tipusellenorzese nem futott le tisztan (tsc kilepokod $tsc_rc, a hibak fentebb), ezert NEM pusholok. Javitsd a tipushibakat, commitold, es futtasd ujra. A teljes suite-ot a CI meri."
fi
cleanup

# --- 0/b. hibajavitas regresszios teszt nelkul: SZOL, nem allit meg (kanban #839) ----
# A tulajdonos torvenye: minden hibajavitashoz teszt kell ugyanabban a commitban.
# Ez jelzes, nem kapu: van hiba, amit gepi teszt nem fog meg -- akkor a kartyan
# kell leirni, miert nincs teszt. A landolast ezert nem tagadjuk meg.
case "$TITLE" in
  fix*|Fix*|FIX*)
    set +e
    changed_tests="$(git diff --name-only "origin/main...HEAD" 2>/dev/null | grep -cE '(__tests__/|\.test\.|\.spec\.|(^|/)tests?/)')"
    set -e
    if [ "${changed_tests:-0}" -eq 0 ]; then
      echo "land-pr: FIGYELEM -- ez hibajavitas (\"fix\" cim), de a valtozasban NINCS teszt-fajl. A szabaly: hibajavitashoz regresszios teszt kell ugyanabban a commitban (javitas nelkul piros, javitassal zold). Ha a hibat gepi teszttel tenyleg nem lehet megfogni, ird le a kartyara, miert nincs teszt. A landolas megy tovabb." >&2
    fi
    ;;
esac

# --- 1. branch felnyomasa (a gyors pre-push kapu a main-push-nal futna, itt nem) ----
# `-u` NELKUL, szandekosan. A `-u` a JELENLEGI branch upstream-jet allitja at az
# eldobhato land-branchre. Ha a main-rol landolsz (a tipikus eset), a lokalis
# main ezutan az `origin/land/2026...`-ot koveti -- egy kesobbi `git pull` a
# main-en a mar TOROLT land-branchet huzna. Merve 2026-09-04-en a #14-nel:
#   branch.main.merge = refs/heads/land/20260904-212327-ffd4403
# A script sehol nem tamaszkodik a trackingre: minden git-refspec es minden gh
# hivas (-R) explicit.
PUSHED_SHA="$(git rev-parse HEAD)"
git push origin "HEAD:refs/heads/$BRANCH" || die "a branch push nem sikerult (lasd a fenti kimenetet)."

# --- 2. PR nyitasa (vagy meglevo ujrahasznalasa) -------------------------------
PR_URL="$(gh pr list -R "$REPO" --head "$BRANCH" --base main --state open --json url --jq '.[0].url' 2>/dev/null || true)"
if [ -z "$PR_URL" ]; then
  # A kimenetet NEM tesszuk egy az egyben a PR_URL-be: a gh figyelmeztetest is
  # irhat a stderr-re, es akkor a "PR_URL" egy hibauzenettel kezdodne.
  set +e
  create_out="$(gh pr create -R "$REPO" --base main --head "$BRANCH" --title "$TITLE" --body "${BODY:-$TITLE}" 2>&1)"
  create_rc=$?
  set -e
  [ "$create_rc" -eq 0 ] || die "a PR nyitasa nem sikerult (exit $create_rc): $create_out"
  PR_URL="$(printf '%s\n' "$create_out" | grep -Eo 'https://[^[:space:]]+/pull/[0-9]+' | tail -1)"
  [ -n "$PR_URL" ] || die "a PR nyitasa lefutott, de nem talaltam PR-URL-t a kimenetben: $create_out"
fi
echo "land-pr: PR -> $PR_URL" >&2

if [ "$DO_MERGE" -eq 0 ]; then
  echo "land-pr: --no-merge: a PR nyitva marad, a CI most fut. Merge kesobb: gh pr merge $PR_URL --squash" >&2
  exit 0
fi

# --- 3. CI bevarasa ------------------------------------------------------------
# A `gh pr checks --watch` megbizhatatlan: ha a checkek meg nem regisztraltak
# (nehany masodperc keses a PR-nyitas utan), "no checks reported"-tel azonnal
# elszall. Ezert a statusCheckRollup-ot POLL-ozzuk, ami determinisztikus.
#
# HAROM kulonbozo "nem zold" allapotot kell szetvalasztani, es EGYIKET SEM
# szabad a masik okaval magyarazni:
#   (a) meg nem regisztralt check  -> varunk (par masodperc keses a PR-nyitas utan)
#   (b) NINCS is CI                -> a repon ki van kapcsolva az Actions
#   (c) NEM LATOK ODA              -> a `gh` hivas maga hibazott (halozat, 401,
#                                     rate limit, hianyzo jogosultsag). Ez NEM
#                                     ugyanaz, mint (b)!
# A regi valtozat mindharmat egyetlen `|| echo 0`-ra kepezte, es (b) okat
# allitotta mindharomra. Most a KILEPOKOD donti el, nem a szam.
CI_WAIT_MAX="${LAND_PR_CI_WAIT_MAX:-1800}"
EMPTY_GRACE="${LAND_PR_EMPTY_GRACE:-120}"
GH_FAIL_MAX=4                   # ennyi EGYMAS UTANI gh-hiba utan feladjuk
POLL_INTERVAL=15

# A hatarido nem lehet rovidebb a CI sajat legrosszabb esetenel, kulonben egy
# lassu, de ZOLD CI-t dobnank el: ci.yml `test` = 15 perc, a ra kovetkezo
# `ci-passed` = 2 perc (sorosan), plusz a runner sorbanallasa. 1800s = 30 perc.
# (Ezt az osszefuggest a src/__tests__/landing-doctrine.test.ts orzi.)
echo "land-pr: varakozas a CI-re (tipikusan ~2-3 perc; hatarido $(( CI_WAIT_MAX / 60 )) perc)..." >&2
start="$(date +%s)"
deadline=$(( start + CI_WAIT_MAX ))

# A main KOTELEZO checkjei (branch protection). A rollup egy RESZHALMAZT is
# mutathat: merve 2026-09-18, PR #184 -- a 6 masodperces kulcs-minta check mar
# zold volt, a fo CI (es vele a kotelezo "ci-passed") meg nem is regisztralt, es
# a land-pr ezt "a CI zold"-nek olvasta. Ha a kotelezo lista lekerheto, a PASS
# csak akkor PASS, ha mind benne van a rollupban. Ha nem kerheto le (nincs jog,
# nincs vedelem), azt KIMONDJUK, es a regi viselkedes marad.
set +e
REQUIRED_CHECKS="$(gh api "repos/$REPO/branches/main/protection/required_status_checks" --jq '.contexts[]' 2>/dev/null)"
req_rc=$?
set -e
if [ "$req_rc" -ne 0 ] || [ -z "$REQUIRED_CHECKS" ]; then
  echo "land-pr: a main kotelezo checkjeit nem tudtam lekerdezni -- a CI-t a regisztralt checkekbol itelem meg." >&2
  REQUIRED_CHECKS=""
fi
ci_confirmed=0                  # 1, ha mar lattunk regisztralt futast
gh_fail_streak=0

while true; do
  set +e
  # A rollup MINDIG a PR aktualis fejere vonatkozik -- de egy MAR NYITOTT PR-nel
  # a push utan meg par masodpercig a REGI fej latszik, a regi, mar lefutott
  # (zold vagy piros) CI-vel. Merve 2026-09-18, PR #184: a land-pr ezt "a CI
  # zold"-nek olvasta, merge-elni probalt, es a GitHub utasitotta el, mert az uj
  # commit checkjei meg futottak. Ezert csak akkor hisszuk el a rollupot, ha a
  # fej MAR a most felnyomott commit.
  head_and_roll="$(gh pr view "$PR_URL" -R "$REPO" --json headRefOid,statusCheckRollup --jq '.headRefOid + "\n" + (.statusCheckRollup | tojson)' 2>&1)"
  roll_rc=$?
  set -e
  # #1010: no pipe here. `printf | head -n1` killed the whole landing with exit 141, silently, in the middle of the wait.
  { IFS= read -r pr_head; roll="$(cat)"; } <<<"$head_and_roll"

  if [ "$roll_rc" -ne 0 ]; then
    # (c) NEM LATOK ODA. Egy-ket atmeneti hiba belefer, tartos hiba nem.
    gh_fail_streak=$(( gh_fail_streak + 1 ))
    if [ "$gh_fail_streak" -ge "$GH_FAIL_MAX" ]; then
      die "a 'gh pr view' egymas utan ${gh_fail_streak}x hibaval tert vissza, ezert NEM tudom, zold-e a CI (ez nem azt jelenti, hogy piros). A PR nyitva marad: $PR_URL. A gh utolso hibauzenete: $head_and_roll"
    fi
    echo "land-pr: a 'gh pr view' hibat adott (${gh_fail_streak}/${GH_FAIL_MAX}), ujraprobalom -- $head_and_roll" >&2
    verdict="RETRY"
  elif [ "$pr_head" != "$PUSHED_SHA" ]; then
    # A GitHub meg a regi fejet mutatja: a rollup nem errol a commitrol szol.
    gh_fail_streak=0
    echo "land-pr: a PR feje meg nem a felnyomott commit (${pr_head:0:8} != ${PUSHED_SHA:0:8}), varok..." >&2
    verdict="RETRY"
  else
    gh_fail_streak=0
    set +e
    verdict="$(printf '%s' "$roll" | node "$CI_VERDICT" 2>&1)"
    verdict_rc=$?
    set -e
    [ "$verdict_rc" -eq 0 ] \
      || die "a CI-allapot valaszat nem sikerult ertelmezni (ci-verdict kilepokod $verdict_rc): $verdict. A PR nyitva marad: $PR_URL"
  fi

  case "$verdict" in
    RETRY) : ;;
    PASS)
      missing=""
      if [ -n "$REQUIRED_CHECKS" ]; then
        missing="$(REQ="$REQUIRED_CHECKS" node -e '
          const roll = JSON.parse(require("fs").readFileSync(0, "utf8") || "[]")
          const seen = new Set(roll.map((c) => c && (c.name || c.context)).filter(Boolean))
          process.stdout.write(process.env.REQ.split("\n").filter((r) => r && !seen.has(r)).join(", "))
        ' <<<"$roll")"
      fi
      if [ -n "$missing" ]; then
        # nem break: a hatarido-ellenorzes es a varakozas lent ugyanugy lefut
        ci_confirmed=1
        echo "land-pr: a regisztralt checkek zoldek, de a kotelezo meg nem jelent meg ($missing), varok..." >&2
      else
        echo "land-pr: a CI zold." >&2; break
      fi ;;
    FAIL) die "a CI NEM zold ezen a PR-en. A PR nyitva marad: $PR_URL -- javitsd a hibat es pushold ujra a branchet." ;;
    PENDING) ci_confirmed=1 ;;   # van regisztralt check -> biztos, hogy fut CI
    EMPTY)
      # Meg egy check sem regisztralt. A tureshatar utan a FORRASBOL nezzuk meg,
      # van-e egyaltalan futas -- de csak akkor hisszuk el a "nincs"-et, ha a
      # lekerdezes maga SIKERULT.
      if [ "$ci_confirmed" -eq 0 ] && [ "$(( $(date +%s) - start ))" -ge "$EMPTY_GRACE" ]; then
        set +e
        runs="$(gh run list -R "$REPO" --branch "$BRANCH" --limit 1 --json databaseId --jq 'length' 2>&1)"
        runs_rc=$?
        set -e
        if [ "$runs_rc" -ne 0 ]; then
          # (c), NEM (b): a hivas hibazott. Nem allitjuk, hogy nincs CI.
          die "a rollup ${EMPTY_GRACE}s utan is ures, es NEM tudom megallapitani, indult-e egyaltalan CI-futas: a 'gh run list' hibaval tert vissza (exit $runs_rc). Ez NEM azt jelenti, hogy nincs CI -- azt jelenti, hogy nem latok oda. A gh hibauzenete: $runs. A PR nyitva marad: $PR_URL"
        fi
        case "$runs" in
          ''|*[!0-9]*) die "a 'gh run list' valasza nem szam ('$runs'), ezert nem tudom eldonteni, indult-e CI-futas. A PR nyitva marad: $PR_URL" ;;
        esac
        if [ "$runs" -eq 0 ]; then
          # A nulla futas ONMAGABAN nem "Actions kikapcsolva". Egy UTKOZO PR-en
          # (a main moge maradt + azonos fajlok) a GitHub el sem inditja a
          # workflow-t -> ugyanaz az ures rollup. Ezert a PR merge-allapotabol
          # dontunk, mielott diagnosztizalnank. HAROM allapot, kulon-kulon.
          set +e
          mrg_json="$(gh pr view "$PR_URL" -R "$REPO" --json mergeable,mergeStateStatus 2>&1)"
          mrg_rc=$?
          set -e
          if [ "$mrg_rc" -ne 0 ]; then
            # (c) NEM LATOK ODA: a merge-allapotot sem tudom lekerdezni. Nem
            # diagnosztizalok se utkozest, se kikapcsolt Actions-t -- tovabb
            # pollozok, a lenti deadline zarja le.
            echo "land-pr: a rollup ures, es a PR merge-allapotat sem tudom lekerdezni ('gh pr view' exit $mrg_rc), ezert nem diagnosztizalok -- ujraprobalom. $mrg_json" >&2
          else
            set +e
            diag="$(printf '%s' "$mrg_json" | node "$EMPTY_DIAG" 2>&1)"
            diag_rc=$?
            set -e
            [ "$diag_rc" -eq 0 ] \
              || die "az ures-rollup diagnozist nem sikerult ertelmezni (empty-run-diagnosis kilepokod $diag_rc): $diag. A PR nyitva marad: $PR_URL"
            case "$diag" in
              CONFLICT)
                # (1) UTKOZO PR: a workflow ezert nem indult el, NEM azert, mert
                # nincs Actions. A teendo rebase, nem az Actions-kapcsolo.
                msg="${EMPTY_GRACE}s alatt egyetlen CI-futas sem indult el, mert a PR UTKOZIK a main-nel -- egy utkozo (a main moge maradt, azonos fajlokat erinto) PR-en a GitHub el sem inditja a workflow-t, ezert marad ures a rollup. "
                msg="${msg}Teendo: hozd naprakeszre es oldd fel az utkozest -- 'git fetch origin main && git rebase origin/main', oldd fel a konfliktusokat, majd 'git push --force-with-lease origin HEAD:$BRANCH'. Ezutan a CI magatol elindul (PR nyitva: $PR_URL)."
                die "$msg" ;;
              UNKNOWN)
                # (2) HARMADIK allapot: a GitHub meg szamolja a mergeable-t (push
                # utan par masodpercig UNKNOWN). NEM vesszuk tiszta-allapotnak --
                # tovabb pollozok; a lenti deadline zarja le, tehat nem vegtelen.
                echo "land-pr: a rollup ures, de a GitHub meg szamolja a PR merge-allapotat (UNKNOWN) -- varok es ujraprobalom." >&2 ;;
              ACTIONS_OFF)
                # (3) TISZTA PR ES nulla futas -> most mar BIZTOS: Actions kikapcsolva.
                msg="${EMPTY_GRACE}s alatt egyetlen CI-futas sem indult el ezen a branchen ($BRANCH), a PR nem utkozik, es a 'gh run list' SIKERES lekerdezese is nulla futast talalt. "
                msg="${msg}Ez azt jelenti, hogy a GitHub Actions ki van kapcsolva ezen a repon/fork-on -- a rollup ilyenkor orokre ures marad. "
                msg="${msg}Teendo: GitHub -> Settings -> Actions -> General -> 'Allow all actions and reusable workflows', majd pushold ujra a branchet (PR nyitva: $PR_URL). "
                msg="${msg}Vagy landolj kezzel, miutan lokalisan zold a teljes suite: 'npm test' -> 'gh pr merge $PR_URL --squash' (a remote branchet utana: git push origin --delete $BRANCH)." ;;
              *)
                die "ismeretlen ures-rollup diagnozis ('$diag'). A PR nyitva marad: $PR_URL" ;;
            esac
            [ "$diag" = "ACTIONS_OFF" ] && die "$msg"
          fi
        else
          ci_confirmed=1   # van futas, csak meg nem jelent meg a PR rollupjaban
        fi
      fi
      ;;
  esac

  if [ "$(date +%s)" -ge "$deadline" ]; then
    die "a CI a hatarido ($(( CI_WAIT_MAX / 60 )) perc) alatt nem fejezodott be. Ez NEM azt jelenti, hogy a CI piros -- csak azt, hogy meg nem vegzett. Nezd meg: $PR_URL (ha rendszeresen keves, emeld a LAND_PR_CI_WAIT_MAX erteket)."
  fi
  sleep "$POLL_INTERVAL"
done

# --- 4. merge zold CI utan -----------------------------------------------------
# A `--delete-branch` SZANDEKOSAN nincs itt. A gh a remote branch torlese utan a
# LOKALIS branchet is el akarja takaritani, es ahhoz atvalt az alap agra -- ha azt
# egy MASIK worktree tartja (a flottan ez a tipikus allapot), a lepes
#   failed to run git: fatal: 'main' is already used by worktree at ...
# hibaval bukik, MIUTAN a merge mar megtortent. Haromszor jelentett igy hamis
# kudarcot mergelt PR-nel (2026-09-06: PR #29, #31, #32). A remote branchet lentebb
# magunk toroljuk; a lokalis branch a worktree gazdajara tartozik.
set +e
merge_out="$(gh pr merge "$PR_URL" -R "$REPO" --squash 2>&1)"
merge_rc=$?
set -e

# A merge SIKERET nem a kilepokodbol talaljuk ki: MEGKERDEZZUK a forrast. A
# kilepokod egy kesobbi, lokalis lepesen is elbukhat, es akkor a szkript egy
# sikeres landolast jelentene kudarcnak.
set +e
pr_state="$(gh pr view "$PR_URL" -R "$REPO" --json state --jq '.state' 2>&1)"
state_rc=$?
set -e

# Csak a forrasbol visszaolvasott MERGED jogosit fel a worktree torlesere (6. lepes).
MERGED_CONFIRMED=0
[ "$state_rc" -eq 0 ] && [ "$pr_state" = "MERGED" ] && MERGED_CONFIRMED=1
if [ "$state_rc" -ne 0 ]; then
  # NEM LATOK ODA. Nem allitjuk sem azt, hogy sikerult, sem azt, hogy nem.
  [ "$merge_rc" -eq 0 ] || die "a 'gh pr merge' hibaval tert vissza (exit $merge_rc), es a PR allapotat sem tudom visszaolvasni, tehat NEM tudom, mergelodott-e. PR: $PR_URL -- a gh merge sajat uzenete: $merge_out -- a 'gh pr view' hibaja: $pr_state"
  echo "land-pr: a merge lefutott, de a PR allapotat nem tudtam visszaolvasni ($pr_state). Ellenorizd: $PR_URL" >&2
elif [ "$pr_state" != "MERGED" ]; then
  # Itt tenyleg nem tortent meg a merge. A gh SAJAT hibauzenetet adjuk vissza --
  # a korabbi "talan branch protection / jogosultsag" TALALGATAS volt, es pont
  # azt a szabalyt sertette meg, amit ez a szkript maskepp betart.
  die "a merge nem tortent meg -- a PR allapota: $pr_state. PR: $PR_URL -- a gh sajat hibauzenete: ${merge_out:-<a gh nem irt semmit>}"
elif [ "$merge_rc" -ne 0 ]; then
  # A MERGE MEGVAN (a forras szerint MERGED), csak a gh egy kesobbi, LOKALIS
  # lepese bukott el. Ez figyelmeztetes, nem kudarc.
  echo "land-pr: FIGYELEM -- a merge SIKERULT (a PR allapota MERGED), de a 'gh pr merge' hibaval tert vissza (exit $merge_rc). A gh sajat uzenete: $merge_out" >&2
fi

# A remote branch takaritasa. ELOSZOR megkerdezzuk, letezik-e meg: a GitHub
# "automatically delete head branches" beallitasa a merge-kor MAGA torli, es
# akkor a torles
#   ! [remote rejected] ... (cannot lock ref ...: unable to resolve reference ...)
# hibaval bukna -- egy hangos figyelmeztetes arrol, hogy a dolog RENDBEN van.
# (Merve a PR #33 landolasakor, ezzel a szkripttel.) A "nincs ott" es a "nem
# latok oda" itt is ket kulon eset: a ls-remote KILEPOKODJA donti el, nem a
# kimenet uressege.
set +e
ls_out="$(git ls-remote --heads origin "$BRANCH" 2>&1)"
ls_rc=$?
set -e
if [ "$ls_rc" -ne 0 ]; then
  echo "land-pr: nem tudtam megnezni, megvan-e meg a '$BRANCH' remote branch (exit $ls_rc): $ls_out -- nem nyulok hozza. A landolas ettol fuggetlenul megtortent." >&2
elif [ -z "$ls_out" ]; then
  : # A GitHub mar letorolte a merge-kor. Nincs mit tenni, es nincs mirol szolni.
else
  set +e
  del_out="$(git push origin --delete "$BRANCH" 2>&1)"
  del_rc=$?
  set -e
  if [ "$del_rc" -ne 0 ]; then
    # A CELT nezzuk, nem a kilepokodot: a GitHub torlese es a mienk versenyez
    # egymassal (a merge-kor indul, es a ls-remote meg lathatja a refet par
    # masodpercig). Ha a branch KOZBEN eltunt, a dolgunk el van vegezve --
    # errol nincs mit mondani. Merve a PR #34 landolasakor:
    #   error: unable to delete '...': remote ref does not exist
    set +e
    still="$(git ls-remote --heads origin "$BRANCH" 2>/dev/null)"
    still_rc=$?
    set -e
    if [ "$still_rc" -eq 0 ] && [ -z "$still" ]; then
      : # Mar nincs ott: a cel teljesult.
    else
      echo "land-pr: a '$BRANCH' remote branchet nem sikerult torolni (exit $del_rc): $del_out -- a landolast ez nem befolyasolja." >&2
    fi
  fi
fi

echo "land-pr: MERGE-ELVE. PR: $PR_URL" >&2

# --- 4b. emlekezteto: a landolt kartyat tedd at 'waiting'-be (2026-09-19) ------
# A kesz munka tobbszor in_progress-ben ragadt, mert az agens elfelejtette
# tovabb mozgatni. A commit/PR cime hordozza a kartya-referenciat (pl.
# "fix(#<id>): ..."); ha megtalaljuk es a kartya meg nem 'waiting'/'done',
# hangosan szolunk. Best-effort: SOHA nem bukik el ettol a merge (|| true, -m 5).
CARD_REF="$(printf '%s' "$TITLE" | grep -oiE '#[0-9a-f]{6,8}|#[0-9]+' | head -n1 | tr -d '#' || true)"
if [ -n "$CARD_REF" ]; then
  MAIN_ROOT="$(dirname "$(git rev-parse --git-common-dir 2>/dev/null || echo .)")"
  TOKF="$MAIN_ROOT/store/.dashboard-token"
  PORT="$(grep -oE '^WEB_PORT=.*' "$MAIN_ROOT/.env" 2>/dev/null | head -n1 | cut -d= -f2 | tr -d '[:space:]' || true)"
  [ -z "$PORT" ] && PORT=3420
  CARDS_JSON=""
  LOOKUP_ERR=""
  if [ ! -r "$TOKF" ]; then
    LOOKUP_ERR="nincs olvashato dashboard-token"
  else
    # MINDEN kartya, az archivaltakat is beleertve: a /api/kanban szandekosan
    # kihagyja az archivaltakat, es egy regen lezart kartyara hamisan riasztott.
    CARDS_JSON="$(curl -s -m 5 -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$TOKF")") "http://localhost:$PORT/api/kanban/card-ids" 2>/dev/null || true)"
    [ -z "$CARDS_JSON" ] && LOOKUP_ERR="a dashboard nem valaszolt a localhost:$PORT cimen"
  fi
  CARD_LINE="$(printf '%s' "$CARDS_JSON" | node "$CARD_REMINDER" "$TITLE" "$LOOKUP_ERR" 2>/dev/null || true)"
  [ -n "$CARD_LINE" ] && echo "$CARD_LINE" >&2
fi

# --- 5. lokalis main frissitese ------------------------------------------------
git fetch -q origin main && echo "land-pr: origin/main = $(git rev-parse --short "$MAIN_REF"). Frissitsd a lokalis checkoutod, ha kell." >&2
echo "land-pr: KESZ. Az elo peldanyra a scripts/deploy-live.sh viszi ki (idozitve fut)." >&2

# --- 6. a landolt worktree takaritasa (2026-09-25, kartya #384) -----------------
# Boss (TG 1454): "maskor ne hagyj ott az ilyeneket. ha keszen vagy akkor
# torlesnek automatikusnak kellene lennie. minden agentnel." Eddig a worktree a
# merge utan ott maradt, es az ebredeskori FELBEHAGYOTT WORKTREE-K blokk
# kerdezest irt elo a maradek torlesehez -- egy nap alatt negy landolt maradek
# gyult ossze egyetlen agensnel.
#
# CSAK akkor torlunk, ha biztosan nem veszik el semmi:
#   - a forras szerint MERGED a PR (ha az allapotot nem tudtuk visszaolvasni, nem),
#   - a HEAD ugyanaz, mint amit felnyomtunk (a CI-varas alatt nem jott uj commit),
#   - a munkafa tiszta (se modositott, se nem-kovetett fajl),
#   - egy agens-worktree-rol van szo (a worktree-gyoker alatt, nem a fo checkout).
# Barmelyik feltetel hianyaban NEM torlunk, es kimondjuk, miert. A lokalis
# branchet is toroljuk, ha a hegye a landolt commit: kulonben a kovetkezo
# `agent-worktree.sh <nev>` a regi, squash-elt agat huzna vissza a friss main
# helyett. Kikapcsolo: LAND_PR_KEEP_WORKTREE=1.
if [ "$MERGED_CONFIRMED" != "1" ]; then
  echo "land-pr: a worktree-t NEM toroltem: a PR MERGED allapotat nem tudtam visszaolvasni." >&2
elif [ "${LAND_PR_KEEP_WORKTREE:-0}" != "1" ]; then
  # The caller's pid lets the cleanup defer the removal while the caller's shell
  # still stands in the worktree (kanban #445).
  LAND_PR_CALLER_PID="$PPID" bash "$BASE/scripts/land-pr-worktree-cleanup.sh" "$PUSHED_SHA" || true
fi
