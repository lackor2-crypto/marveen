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

# Characters of the text itself per part; with its frame a part stays under 8000.
CHUNK_MAX = 7500
# Registered hooks per event (templates/settings.json.template). A longer text is
# NOT cut: the last part names the file holding all of it, and the gate keeps
# work stopped until that file was read.
SLOTS = 8
# Parallel hooks land in the order they FINISH, so each part starts a bit later.
STAGGER_SECONDS = 0.7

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


def render(text, part, full_file=""):
    """The framed part number `part` (1-based) of `text`, or None."""
    chunks = split(text)
    total = len(chunks)
    if part > total or part > SLOTS:
        return None
    head = ""
    if part == 1 and total > 1:
        head = ("Az ellenorzopont %d reszben erkezik. Csak akkor folytasd a munkat, ha mind a %d reszt "
                "latod; ha barmelyik hianyzik, olvasd be a teljes szoveget: %s\n" % (total, total, full_file))
    tail = ""
    if part == SLOTS and total > SLOTS:
        tail = ("\nA %d-%d. resz NEM fert bele a reszekbe. Olvasd be a TELJES szoveget: %s"
                % (SLOTS + 1, total, full_file))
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


def write_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False)
    os.replace(tmp, path)


def one_line(text):
    return re.sub(r"\s+", " ", str(text or "")).strip()


def item_id(item):
    return digest(one_line(item))[:8]


def item_quote(item):
    """The opening words of the requirement itself, without the source label."""
    return TAG_RE.sub("", one_line(item))[:60].strip()


def compaction_instructions(constraints, automated, next_action):
    """What the summarizer gets: the saved checkpoint the validator checks against."""
    lines = [
        "ELLENORZOPONT A TOMORITONEK (mentett, hiteles forras; a tomorites utani ellenor ugyanebbol dolgozik).",
        "Az osszefoglaloban KOTELEZO egy '## KIKOTESEK' szakasz, benne MINDEN alabbi kikoteshez pontosan egy sor:",
        'KIKOTES <azonosito> | "<a megadott idezet szo szerint>" | <mit kovetel; a benne levo MINDEN szam, '
        "utvonal es azonosito szo szerint>",
        "Ha barmelyik kikotes hianyzik, a tomorites sikertelennek szamit. Osszesen %d kikotes van." % len(constraints),
    ]
    for item in constraints:
        lines.append('\n--- KIKOTES %s | idezet: "%s" ---\n%s' % (item_id(item), item_quote(item), one_line(item)))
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


def check_constraint(item, summary):
    """Is this one requirement in the summary? Returns (ok, what_is_missing)."""
    why = []
    if item_id(item) not in summary:
        why.append("nincs KIKOTES sor")
    if _loose(item_quote(item)) not in _loose(summary):
        why.append("nincs meg a szo szerinti idezet")
    lost = []
    # Digit groups one by one; "150 000" and "150000" are the same value.
    for number in dict.fromkeys(re.findall(r"\d+(?:[.,]\d+)*", TAG_RE.sub("", one_line(item)))):
        digits = re.sub(r"[.,]", "", number)
        if not re.search(r"(?<!\d)%s(?!\d)" % r"[ .,_]?".join(digits), summary):
            lost.append(number)
    if lost:
        why.append("hianyzo szamok: %s" % ", ".join(lost[:8]))
    return not why, "; ".join(why)
