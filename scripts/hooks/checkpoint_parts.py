"""Shared pieces of the checkpoint hand-off (#1055).

Claude Code saves a hook output over 10,000 characters to a file and shows the
model only a short preview, so the checkpoint travels in numbered parts, one
registered hook per part. The same module serves the reload (SessionStart), the
compaction instructions (PreCompact), their check (PostCompact) and the gate
that lets work continue only once every part is there.
"""
import hashlib
import json
import os
import re
import time

# Characters of the text itself per part; with its frame a part stays under 8000.
CHUNK_MAX = 7500
# Hooks registered per event to start with (templates/settings.json.template).
# This is NOT a limit: ensure_slots() adds more as the checkpoint grows.
BASE_SLOTS = 8
# Always this many registered beyond what the last checkpoint needed.
SPARE_SLOTS = 8
# Parallel hooks land in the order they FINISH, so each part starts a bit later.
STAGGER_SECONDS = 0.5
# The Read tool refuses very large files, so the fallback copy is split too.
FILE_MAX = 30000
SLOT_SCRIPTS = ("taskstate-replay.py", "precompact-checkpoint.py")

PART_RE = re.compile(
    r"=== ELLENORZOPONT RESZ (\d+)/(\d+) \[([0-9a-f]{8})\] ===\n(.*?)\n=== RESZ \1/\2 VEGE ===",
    re.S)

# Source labels precompact-checkpoint.py puts in front of an item.
TAG_RE = re.compile(r"^\[[^\]]{0,40}\]\s*")


def project_root():
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def state_dir(name):
    return os.environ.get("MARVEEN_CHECKPOINT_DIR", "").strip() or os.path.join(project_root(), "store", name)


def part_arg(argv):
    """--part N, default 1 (the command registered before there were parts)."""
    if "--part" in argv:
        try:
            return max(1, int(argv[argv.index("--part") + 1]))
        except (IndexError, ValueError):
            return 1
    return 1


def digest(text):
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def split(text, size=CHUNK_MAX):
    """Contiguous slices: "".join(split(t)) == t, nothing lost or repeated."""
    return [text[i:i + size] for i in range(0, len(text), size)]


def settings_files(cwd=""):
    """Where this session's hooks can be registered."""
    config = os.environ.get("CLAUDE_CONFIG_DIR", "").strip() or os.path.join(os.path.expanduser("~"), ".claude")
    paths = [os.path.join(config, "settings.json")]
    if cwd:
        paths.append(os.path.join(cwd, ".claude", "settings.json"))
    return paths


def _slot_hooks(settings, script):
    """{part number: (group, hook)} for every registration of `script` -- THIS
    install's copy of it; another checkout's registrations are never touched."""
    own = os.path.join(os.path.dirname(os.path.abspath(__file__)), script)
    found = {}
    for groups in (settings.get("hooks") or {}).values():
        for group in groups:
            for hook in group.get("hooks") or []:
                command = hook.get("command") or ""
                if own in command:
                    m = re.search(r" --part (\d+)", command)
                    found[int(m.group(1)) if m else 1] = (group, hook)
    return found


def ensure_slots(script, needed, cwd=""):
    """Register `script` often enough for `needed` parts (plus spare ones).

    Returns how many parts the hooks registered BEFORE this call could carry,
    or None when no registration was found. A running session picks up the new
    entries from the next event on."""
    for path in settings_files(cwd):
        try:
            with open(path, encoding="utf-8") as f:
                settings = json.load(f)
        except Exception:
            continue
        found = _slot_hooks(settings, script)
        if 1 not in found:
            continue
        before = 0
        while before + 1 in found:
            before += 1
        want = needed + SPARE_SLOTS
        if needed > before or (needed > BASE_SLOTS and want > before):
            group, first = found[1]
            command = first["command"]
            for k in range(2, want + 1):
                if k in found:
                    continue
                if command.startswith("bash -c"):
                    new = command.replace(script + ";", "%s --part %d;" % (script, k))
                else:
                    new = "%s --part %d" % (command, k)
                if new == command:
                    return before
                group["hooks"].append(dict(first, command=new, timeout=20 + k))
            write_json(path, settings, indent=2)
        return before
    return None


def registered_slots(script, cwd=""):
    """How many consecutive parts of `script` are registered (0: none found)."""
    for path in settings_files(cwd):
        try:
            with open(path, encoding="utf-8") as f:
                found = _slot_hooks(json.load(f), script)
        except Exception:
            continue
        count = 0
        while count + 1 in found:
            count += 1
        if count:
            return count
    return 0


def wait_turn(part, started):
    """Land after the parts before this one."""
    delay = started + (part - 1) * STAGGER_SECONDS - time.time()
    if delay > 0:
        time.sleep(delay)


def render(text, part, full_file="", slots=0):
    """The framed part number `part` (1-based) of `text`, or None.

    `slots`: how many parts are registered right now (0: all of them)."""
    chunks = split(text)
    total = len(chunks)
    if part > total:
        return None
    head = ""
    if part == 1 and total > 1:
        head = ("Az ellenorzopont %d reszben erkezik. Csak akkor folytasd a munkat, ha mind a %d reszt "
                "latod; ha barmelyik hianyzik, olvasd be a teljes szoveget: %s\n" % (total, total, full_file))
    tail = ""
    if slots and part == slots and total > slots:
        tail = ("\nA %d-%d. resz meg nem jott meg ezzel a visszatoltessel. Olvasd be a TELJES szoveget: %s"
                % (slots + 1, total, full_file))
    return "%s=== ELLENORZOPONT RESZ %d/%d [%s] ===\n%s\n=== RESZ %d/%d VEGE ===%s" % (
        head, part, total, digest(text)[:8], chunks[part - 1], part, total, tail)


def verify(blocks, original, total):
    """Did the whole of `original` arrive in the given hook outputs?

    Success only if every part is there, in numbered order, and the parts joined
    equal the original character for character.
    Returns (success, in_order, missing_part_numbers)."""
    full_sha = digest(original)
    found, order = {}, []
    for block in blocks:
        for num, _of, short, body in PART_RE.findall(block):
            if short != full_sha[:8]:
                continue
            k = int(num)
            if k not in found:
                order.append(k)
            found[k] = body
    missing = [k for k in range(1, total + 1) if k not in found]
    in_order = order == sorted(order)
    success = not missing and in_order and "".join(found[k] for k in order) == original
    return success, in_order, missing


def write_json(path, value, indent=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=indent)
    os.replace(tmp, path)


def session_agent(transcript, root, main_agent):
    """Whose session this is, from where its transcript lives -- fixed for the
    whole session, unlike the cwd (a worktree there lost the checkpoint, #1055).
    None when the transcript does not belong to this install."""
    if not transcript:
        return None
    path = os.path.abspath(transcript)
    agents = os.path.join(root, "agents")
    if path.startswith(agents + os.sep):
        return path[len(agents) + 1:].split(os.sep)[0]
    flat = lambda p: re.sub(r"[^A-Za-z0-9]", "-", p)
    started = os.path.basename(os.path.dirname(path))  # the start directory, flattened
    if started == flat(root):
        return main_agent
    if started.startswith(flat(agents) + "-"):
        name = started[len(flat(agents)) + 1:]
        if os.path.isdir(os.path.join(agents, name)):
            return name
    return None


def snapshot_path(agent):
    return os.path.join(state_dir("precompact-snapshot"), "%s.snapshot.json" % agent)


def load_snapshot(agent):
    try:
        with open(snapshot_path(agent), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def copy_paths(agent, text):
    """The files a too long (or missing) reload is read from, in order."""
    folder = state_dir("replay-pending")
    return [os.path.join(folder, "%s-%d.txt" % (agent, i)) for i in range(1, len(split(text, FILE_MAX)) + 1)]


# A manual /compact keeps the PreCompact output in the conversation; an auto one
# does not. Older than this, the saved text is not taken to be that output.
ECHO_MAX_AGE_SECONDS = 900


def echoed_by_compact(agent, session, source, text):
    """Is `text` already in the conversation, left there by the manual /compact?"""
    snap = load_snapshot(agent)
    return bool(snap and source == "compact" and snap.get("trigger") == "manual"
                and snap.get("session") == session and snap.get("replay") == text
                and time.time() - snap.get("ts", 0) < ECHO_MAX_AGE_SECONDS)


def one_line(text):
    return re.sub(r"\s+", " ", str(text or "")).strip()


def item_id(item):
    return digest(one_line(item))[:8]


def item_quote(item):
    """The opening words of the requirement itself, without the source label."""
    return TAG_RE.sub("", one_line(item))[:60].strip()


def _rules(constraints):
    return [
        "ELLENORZOPONT A TOMORITONEK (mentett, hiteles forras; a tomorites utani ellenor ugyanebbol dolgozik).",
        "Az osszefoglaloban KOTELEZO egy '## KIKOTESEK' szakasz, benne MINDEN alabbi kikoteshez pontosan egy sor:",
        'KIKOTES <azonosito> | "<a megadott idezet szo szerint>" | <mit kovetel; a benne levo MINDEN szam, '
        "utvonal es azonosito szo szerint>",
        "Ha barmelyik kikotes hianyzik, a tomorites sikertelennek szamit. Osszesen %d kikotes van." % len(constraints),
    ]


def _must_keep(constraints):
    """The numbered data lines the validator will look for, given up front."""
    lines = ["ADAT %s.%d = %s" % (item_id(i), n, t)
             for i in constraints for n, t in enumerate(exact_tokens(i), 1)]
    if lines:
        lines.insert(0, "A '## KIKOTESEK' szakaszban minden KIKOTES sor ALA masold be a hozza tartozo ADAT sorokat "
                        "betu szerint, egy adat egy sorba (ne vonj ossze, ne szamozd at, ne hagyj ki). Egyetlen "
                        "hianyzo, megvaltozott vagy felcserelt ADAT sor is sikertelen tomorites.")
    return lines


def compaction_rules(constraints):
    """What the summarizer must do with the checkpoint that follows in parts.

    Only ids and opening words: the full text is in the parts, and is there once."""
    lines = _rules(constraints)
    lines.extend('KIKOTES %s | idezet: "%s"' % (item_id(i), item_quote(i)) for i in constraints)
    lines.extend(_must_keep(constraints))
    lines.append("A teljes ellenorzopont a kovetkezo, szamozott reszekben van. Az automatikus es csapattars-"
                 "feladatok NEM a tulajdonos kikotesei: kulon '## AUTOMATIKUS' szakaszba valok.")
    return "\n".join(lines)


def compaction_instructions(constraints, automated, next_action):
    """What the summarizer gets when the reload text cannot be fetched: built
    from the saved record the validator checks against."""
    lines = _rules(constraints)
    for item in constraints:
        lines.append('\n--- KIKOTES %s | idezet: "%s" ---\n%s' % (item_id(item), item_quote(item), one_line(item)))
    lines.extend(_must_keep(constraints))
    lines.append("\n=== AUTOMATIKUS ES CSAPATTARS-FELADATOK (NEM a tulajdonos kikotese; kulon '## AUTOMATIKUS' "
                 "szakaszba, soha ne a kikotesek koze) ===")
    lines.extend("  - %s" % one_line(a) for a in automated)
    if not automated:
        lines.append("  (nincs)")
    if next_action:
        lines.append("\nKOVETKEZO AKCIO: %s" % one_line(next_action))
    return "\n".join(lines)


def _loose(text):
    return re.sub(r"\s+", " ", re.sub(r"[\"'`*„”“\\]", "", str(text or "").lower())).strip()


# Exact notations (#1055): a summary once dropped "T50-T58" and only the stray
# "50" gave it away. Everything below must come back as written, in the line of
# its own requirement.
DASHES = "‐‑‒–—―−"
_SPLIT = re.compile(r"[\s\"'`*„”“«»(){}\[\]<>|;!?=→…]+|,(?!\d)|(?<!\d),")
_SPACED_RANGE = re.compile(r"([A-Za-z]{0,6}\d[\d.:]*) ?- (?=[A-Za-z]{0,6}\d)|([A-Za-z]{0,6}\d[\d.:]*) -(?=[A-Za-z]{0,6}\d)")
_SUFFIX = re.compile(r"(?:-[a-záéíóöőúüű]+)+$")


def _exact_norm(text):
    """The one spelling both sides are compared in: markdown marks gone, every
    dash a hyphen, "T50 - T58" closed up, "150 000" written as "150000"."""
    t = re.sub(r"[`*\\]", "", str(text or ""))
    t = re.sub("[%s]" % DASHES, "-", t)
    t = _SPACED_RANGE.sub(lambda m: (m.group(1) or m.group(2)) + "-", t)
    return re.sub(r"(?<![\w.,])\d{1,3}(?:[   ]\d{3})+(?!\d)", lambda m: re.sub(r"\D", "", m.group(0)), t)


def _drop_list_numbers(text):
    """"1. Elso ... 2. Masodik": the counters of a numbered list are not data.
    Only a run counting up from 1 is one; a sentence ending in "8." stays."""
    found = list(re.finditer(r"(?<!\S)(\d{1,2})[.)](?= +[^\W\d_a-z])", text))
    drop, expect = [], 1
    for m in found:
        n = int(m.group(1))
        if n == 1:
            run, expect = [m], 2
        elif expect > 1 and n == expect:
            run.append(m)
            expect += 1
            drop.extend(x for x in run if x not in drop)
    for m in reversed(sorted(drop, key=lambda x: x.start())):
        text = text[:m.start()] + text[m.end():]
    return text


def exact_tokens(item):
    """The numbers, versions, ids, ranges, paths and names a requirement holds,
    in order, each once."""
    out = {}
    for chunk in _SPLIT.split(_exact_norm(_drop_list_numbers(TAG_RE.sub("", one_line(item))))):
        token = chunk.rstrip(".:,-/").lstrip(".,")
        if token.startswith("-") and not token.startswith("--"):
            token = token[1:]
        m = _SUFFIX.search(token)  # "v16-ban", "T50-triggerek": the Hungarian ending is not part of it
        if m and re.search(r"[\d_]", token[:m.start()]):
            token = token[:m.start()]
        if (re.search(r"\d|[A-Za-z]_[A-Za-z]|[a-z][A-Z]", token) or re.match(r"--[a-z]", token)
                or re.search(r"[A-Za-z0-9]\.(?:py|ts|js|json|md|sh|txt|yml|yaml|toml|env|log|jsonl)$", token)):
            out[token] = True
    return list(out)


def constraint_line(item, summary):
    """The summary's own line(s) for this requirement, "" when there is none."""
    lines = str(summary or "").splitlines()
    mark = re.compile(r"KIKOTES\W{0,4}%s" % item_id(item))
    for i, line in enumerate(lines):
        if mark.search(line):
            block = [line]
            for follow in lines[i + 1:]:
                if not follow.strip() or re.search(r"KIKOTES\W{0,4}[0-9a-f]{8}|^\s*#{1,6} ", follow):
                    break
                block.append(follow)
            return "\n".join(block)
    return ""


def _value(text):
    return _exact_norm(text).strip().strip("\"'„”“").rstrip(".,;:").strip().casefold()


def data_points(item, summary):
    """Each datum of the requirement, bound to its own numbered line
    "ADAT <requirement id>.<n> = <value>". A value that only turns up somewhere
    else does not count. Status: ok / hianyzik / megvaltozott / felcserelve."""
    tokens = exact_tokens(item)
    wanted = {_value(t) for t in tokens}
    said = {}
    mark = r"(?m)^\W{0,6}ADAT\W{0,4}%s\.(\d+)\W{0,4}=(.*)$" % item_id(item)
    for n, value in re.findall(mark, re.sub(r"[`*]", "", str(summary or ""))):
        said.setdefault(int(n), []).append(_value(value))
    points = []
    for n, token in enumerate(tokens, 1):
        got = said.get(n) or []
        wrong = [g for g in got if g != _value(token)]
        status = ("hianyzik" if not got else "ok" if not wrong
                  else "felcserelve" if wrong[0] in wanted else "megvaltozott")
        points.append({"n": n, "value": token, "got": wrong[0] if wrong else "", "status": status})
    return points


def check_constraint(item, summary):
    """Is this one requirement in the summary? Returns (ok, what_is_missing)."""
    why = []
    line = constraint_line(item, summary)
    if not line:
        why.append("nincs KIKOTES sor")
    if _loose(item_quote(item)) not in _loose(summary):
        why.append("nincs meg a szo szerinti idezet")
    bad = [p for p in data_points(item, summary) if p["status"] != "ok"]
    if bad:
        why.append("hibas adatpontok (%d): %s" % (len(bad), "; ".join(
            "%d. %s %s%s" % (p["n"], p["value"], p["status"], " (%s)" % p["got"] if p["got"] else "") for p in bad)))
    return not why, "; ".join(why)

