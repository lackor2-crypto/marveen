---
name: reggeli-napindito
description: Reggeli összefoglaló: email, naptár, plus Dream Engine top-of-message
---

Reggeli napindítót a CLAUDE.md formátum szerint. A beállított csatornára (chat_id: 0).

**FONTOS — Dream Engine override**: a napindító ELEJÉRE (még az email/naptár szekciók ELŐTT) tedd be a `{{INSTALL_DIR}}/DREAM.md` fájl tartalmából az 5 bucket-et — `💡 Skill-javaslatok`, `🧹 Memória-egészség`, `🎯 Top-3 holnapi javaslat`, `🌐 External opportunity`, `🛠 Skill-flotta health`. Ha a DREAM.md nem létezik vagy üres (pl. a Dream Engine valamiért nem futott le), kihagyod ezt a szekciót.

A `cat {{INSTALL_DIR}}/DREAM.md` parancs visszaadja a tartalmat, abból emeld ki a kulcs-szekciókat MarkdownV2-formátumra escape-elve.

**KRITIKUS -- a DREAM.md ELAVULT LEHET, ne másold vakon (2026-07-26, mérve).** A Dream Engine hajnali 2 körül ír, a napindító reggel megy ki. Ami közben megtörtént, arra a Top-3 javaslat HAMIS: a mért esetben a DREAM.md első két javaslata reggelre MÁR ELKÉSZÜLT, tehát javaslatként visszaadni azt jelentette volna, hogy kész munkát ajánlunk elvégzendőként. ELJÁRÁS: a Top-3 kiküldése ELŐTT minden tételre nézd meg a kész-állapotot (kanban-kártya státusza, hot memória, a ma reggel már elküldött üzenetek), és a teljesült tételeket CSERÉLD LE a valóban nyitott legfontosabbakra. Lásd `feedback_check_done_at_ideation`.

A többi szekció (email, naptár) maradnak a CLAUDE.md-ben leírt formátum szerint.

**Hírszekció alapból NINCS (a gazda döntése, 2026-11-30).** Se AI-hírek, se más hírek, és hírt keresni sem kell: csak fölösleges tokent fogyaszt. Kivétel: ha a gazda ezen a telepítésen kifejezetten kéri.

**Email szűrés -- NE listázz PR/CI/automata-értesítő emailt a napindítóban (tulajdonosi visszajelzésből, 2026-05-31).** A `search_emails` query-be tedd bele a kizárást: `-from:notifications@github.com -from:github.com -from:netlify.com -from:vercel.com` (és minden CI/deploy-bot). A PR-eket a flotta önállóan kezeli, a tulajdonoshoz csak kész eredmény megy -- a 📧 EMAIL szekcióba csak VALÓDI, ember-küldte / üzleti / pénzügyi levelek kerüljenek.

**A SAJÁT RENDSZEREINK TESZT-LEVELEI ÚGY NÉZNEK KI, MINT VALÓDI ÜGYFÉL-ESEMÉNYEK (2026-08-17, mérve).** A bot-kizárás a HARMADIK FELEK értesítőire készült (kód-tárhely, deploy-szolgáltató, CI). Van egy másik osztály, amit egyik szűrő sem fog meg: a SAJÁT terméked tranzakciós levelei, amiket néhány órája MI MAGUNK váltottunk ki egy teszttel. A postafiókban ezek életszerűek, mert azok is: valódi jelszó-visszaállító és valódi meghívó levelek, valódi időbélyeggel, a saját domainünkről. Aznap reggel négy ilyen ült a bejövőben egy hajnali végig-mérésből, és ha bekerülnek a napindítóba, a gazda új regisztrációt és jelszó-problémát lát ott, ahol csak a saját QA-nk nyoma van.
**ELJÁRÁS:** a levelek átnézésekor tedd fel a kérdést, hogy az adott levelet KIVÁLTOTTUK-E mi az elmúlt órákban (teszt-fiók, plus-címes cím, saját `noreply@` feladó a saját domainünkről, párban érkező meghívó és jelszó-levél). Ha igen, az nem hír, hanem melléktermék, és kimarad. A gyanú olcsón ellenőrizhető: a teszt-címeket és a mérés idejét a hozzá tartozó kanban-kártya tartalmazza. Rokon: `feedback_third_party_test_residue`.

**A FORMÁTUM: a MarkdownV2 itt kockázatos, és van rá bevált harmadik út.** Ez a műfaj (hosszú, több-szekciós, tele ponttal, kötőjellel, időponttal) többször elhalt kézi escape-eléssel. Ha KÉZZEL írod a szöveget a küldő hívásba, menj plain texttel, a szekciócímeket emoji és nagybetű adja. Ha mégis MarkdownV2 kell, GÉPI escape-et használj (minden foglalt karakter kivétel nélkül, a félkövért helyettesítő karakterpárból visszacserélve), és küldés előtt VALIDÁLJ: nulla escape-eletlen foglalt karakter, páros csillagszám. Részletek: `telegram-markdownv2-escape`.

**A DREAM.md "TÉNYADAT" SZEKCIÓI SEM MIND EGYFORMÁN TARTÓSAK (2026-08-22, mérve).** A fenti Dream-szabály úgy szól, hogy a Top-3-at újra kell mérni, a memória-egészség és a skill-flotta szekció viszont "változatlanul átvehető, azok tényadatok". Ez a mondat egy különbséget elfed: a mért ARÁNYOK (vektorizáltság, duplikátum-szám) tényleg állnak reggelig, de a DARABSZÁMOK közül azok, amiket A SAJÁT ÉJSZAKAI MUNKÁNK változtat, hajnalra elavulnak. Nálam a skill-szám: a Dream 227-et írt 02:07-kor, reggelre 229 volt, mert az éjjeli körök két skillt hoztak létre.
**ELJÁRÁS: minden olyan számot, amit mi magunk tudunk elmozdítani két óra alatt (skill-szám, kártya-szám, nyitott PR), a kiküldés előtt mérd újra egy paranccsal;** a külső mérésből jövő arányokat vedd át. Egy rossz szám a "tényadat" szekcióban rosszabb, mint egy hiányzó: az olvasó pont ott bízik benne, ahol nem ellenőrzi.
