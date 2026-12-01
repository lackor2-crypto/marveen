#!/usr/bin/env python3
"""MINDEN CHAT-UZENETNEL kiirja a friss-telepites szabalyt.

Boss, 2026-08-23: "ezt tudja minden agent minden egyes uj parancsnal! [...]
amikor chatbe itt beirok valamit, azonnal ez legyen az elso amirol tudomast
szerez az agent!!!"

Miert hook, es miert nem eleg a CLAUDE.md meg a skill? Mert azok EGYSZER
kerulnek be a beszelgetes elejen, es egy hosszu munka soran elsullyednek. A
`UserPromptSubmit` hook kimenete MINDEN uzenetnel bekerul a kontextusba --
ez az egyetlen hely, ami a Boss keresenek szo szerint megfelel.

A szoveg szandekosan rovid: minden uzenetnel ott lesz.
"""
import hashlib
import json
import os
import sys
import tempfile
import time


def already_said_for_this_prompt():
    """#1044: the same rule is registered in more than one settings file (user level and project level), and every
    registration prints it: the model got the whole text twice per message. The first run of a prompt claims it
    (an exclusive marker file, so two parallel runs cannot both win); the others print nothing. A prompt that cannot
    be read (no stdin, no session) is never skipped: saying it twice is better than not at all."""
    try:
        data = json.loads(sys.stdin.read() or "{}")
    except Exception:
        return False
    if not isinstance(data, dict):  # a JSON list / number / string is no prompt: say the rule, never fail
        return False
    sid = str(data.get("session_id") or "")
    prompt = str(data.get("prompt") or "")
    if not sid:
        return False
    key = hashlib.sha1((sid + "\0" + prompt).encode("utf-8", "replace")).hexdigest()[:20]
    folder = os.path.join(tempfile.gettempdir(), "marveen-hook-once")
    try:
        os.makedirs(folder, exist_ok=True)
        now = time.time()
        for name in os.listdir(folder):  # old markers are not needed any more
            path = os.path.join(folder, name)
            try:
                if now - os.path.getmtime(path) > 3600:
                    os.unlink(path)
            except OSError:
                pass
        fd = os.open(os.path.join(folder, "fresh-install-" + key), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.close(fd)
        return False
    except FileExistsError:
        return True
    except OSError:
        return False


if already_said_for_this_prompt():
    sys.exit(0)

print("""[KOTELEZO SZABALY -- minden feladatnal]
FRISSEN TELEPITETT MARVEENBEN IS MUKODJON. Amit epitesz, egy uj telepitesen
(ures store/, ures adatbazis, a fejleszto adatai sehol) is vegig kell hogy
menjen a FELULETROL, terminal es API-hivas nelkul. Ha csak azert mukodik,
mert ezen a gepen mar ott van egy fajl vagy egy bejegyzes -- nincs kesz.
A NULLA KET DOLGOT JELENTHET: "meg nincs semmi" vagy "nem lattam oda".
Kulon kerdezd meg a forrast; a talalatok szamabol ne kovetkeztess. HIVATKOZAST
KOVESS: ha valami linkelt/hivatkozott (annex, belinkelt fajl, referencia,
DB-bejegyzes), SOHA ne vedd uresnek a fizikai mappa vagy a talalatszam alapjan --
kovesd a linket, nezd meg MIRE mutat es tenyleg megvan-e, es ugy vedd, mintha
ott lenne a mappaban. Nem-nulla mappa / van bejegyzes -> tilos azt mondani,
hogy ott nincs semmi. Es SOSE talalgasd a hiba okat -- a tenyleges
hibauzenetbol olvasd ki, vagy mondd meg, hogy nem tudod.
REJTETT KORLATOT SOHA: ha fejlesztest kernek, onmagadtol ne epits bele korlatot,
tiltast, meret- vagy hely-hatart. Ha szerinted nagyon fontos egy korlat, ELOBB jelezd
a tulajdonosnak, es csak az engedelyevel told be (a felulet mondja ki, mi a korlat).
GYOKEROK: hibajelzesnel ne csak a mutatott gombot javitsd: keresd meg, hol hasznalodik
maskeppen ugyanaz a fuggveny/szabaly/renderer, es a KOZOS okot javitsd egyszerre (R16).
REGRESSZIOS TESZT: hibajavitashoz teszt kell ugyanabban a commitban (javitas nelkul piros, javitassal zold);
ha gepi teszttel tenyleg nem foghato meg, a kartyara ird le, miert nincs (R40).
NE FAGYASZD LE A GEPET: lassu gepen is mukodjon; a fo szalon tilos a szinkron lemez-/CPU-munka (statSync/readFileSync ciklus, scryptSync),
sok fajlnal gyorsitotar/aszinkron; merd lassu lemezen (/api/perf/stalls) (R42).
ATHELYEZESKOR SOHA NEM TOROLSZ: csak masolsz, a forrast es a celnal levo fajlt sem torlod; azonos nev/tartalom eseten ALLJ MEG es szolj (R43).
IRATOT NEM KULDUNK A CSATORNAN: a tulajdonosnak nem csatolsz PDF-et/iratot/fajlt (a Letoltesekbe duplazodik); marad az eletfaban/projektben, ird meg, hol van; csak ha kifejezetten oda keri, es az eredeti akkor is a helyen marad (R44).
MUNKADARAB MAPPA: csak a Kontextus es a Teendo fajl lehet benne, sajat segedfajl (Jogi kontextus stb.) TILOS (R24).
A zaro 5+1 pontos onellenorzest ird is le a valaszodban (`fresh-install-usable` skill).""")

sys.exit(0)
