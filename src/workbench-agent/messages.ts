/**
 * A Munkapad-agent EMBER-NYELVU mondatai (kanban #336, 2. fazis).
 *
 * Egy helyen, mindket nyelven. Gepi kod (`no_provider`, `limit_critical`)
 * sosem kerul onmagaban a kepernyore: a vegpont a kodot ES a mondatot is
 * visszaadja, a felulet a mondatot mutatja.
 *
 * A szovegek itt allnak (nem a web/lang/*.js-ben), mert a szerver akkor is ki
 * tudja mondani oket, amikor meg nincs betoltott felulet -- pl. egy
 * streamelt valasz kozepen. A `web/lang/*.js` ugyanezeket a kulcsokat viszi,
 * hogy a felulet a SAJAT forditasat mutathassa, ha ismeri a kodot.
 */
export type Lang = 'hu' | 'en'

export interface Message { hu: string; en: string }

export const MESSAGES = {
  // --- a szolgaltato allapota ---------------------------------------------
  no_provider: {
    hu: 'Nincs bejelentkezett Claude-fiók. Jelentkezz be egy Claude-fiókkal a Fiókok oldalon — addig a Munkapad többi része működik, csak az asszisztens hallgat.',
    en: 'No Claude account is signed in. Sign in with a Claude account on the Accounts page — until then the rest of the Workbench works, only the assistant stays silent.',
  },
  // #455: a chosen GLM / DeepSeek / OpenRouter model whose key is missing is NOT
  // "no Claude account signed in" -- that sentence sends the owner to the wrong page.
  model_key_missing: {
    hu: 'A Munkapad chathez beállított modell ({model}) a(z) {provider} kulcsával fut, de ez a kulcs nincs megadva. Add meg a Fiókok oldalon, vagy válassz másik modellt a chat Beállítás gombjánál.',
    en: 'The model set for the Workbench chat ({model}) runs with the {provider} key, but that key is not set. Add it on the Accounts page, or pick another model with the chat\'s Settings button.',
  },
  model_provider_limited: {
    hu: 'A választott modell ({model}) szolgáltatója most keret-limitet jelzett. Próbáld újra később, vagy válassz másik modellt a chat Beállítás gombjánál.',
    en: 'The provider of the chosen model ({model}) reported a usage limit right now. Try again later, or pick another model with the chat\'s Settings button.',
  },
  ollama_unreachable: {
    hu: 'a helyi modell-szerver (Ollama) nem válaszol ezen a címen: {url} (hibaüzenet: {error}). Indítsd el az Ollamát, vagy írd át a címet a Beállítások oldalon az OLLAMA_URL sorban -- vagy válassz másik modellt a chat Beállítás gombjánál.',
    en: 'the local model server (Ollama) does not answer at {url} (error: {error}). Start Ollama, or change the address on the Settings page in the OLLAMA_URL row -- or pick another model with the chat\'s Settings button.',
  },
  provider_no_answer: {
    hu: 'A szolgáltató most nem adott használható választ. Próbáld újra pár perc múlva.',
    en: 'The provider gave no usable answer now. Try again in a few minutes.',
  },
  provider_failed: {
    hu: 'A szolgáltató hívása nem sikerült: {detail}',
    en: 'The provider call failed: {detail}',
  },
  max_rounds_reached: {
    hu: 'Ez a kérés sok lépést igényelt (pl. egy hosszú fájl végiglapozását), és elértem a lépés-keretet, mielőtt a végső választ meg tudtam volna fogalmazni. Kérdezz szűkebben (pl. egy adott szakaszra), vagy kérd meg, hogy csak a lényeget nézze -- akkor egy fordulóban belefér.',
    en: 'This request took many steps (for example paging through a long file) and I hit the step budget before I could write the final answer. Ask something narrower (e.g. one section), or ask for just the essentials, and it will fit in one turn.',
  },

  // --- allo, elo munkamenet (#434, C opcio) ---------------------------------
  live_resume_prompt: {
    hu: 'A Marveen újraindult (frissítés), és ez megszakította a munkádat. Folytasd a félbeszakadt munkát onnan, ahol abbamaradt; ha már kész volt, röviden írd meg az eredményt.',
    en: 'Marveen restarted (update) and that cut off your work. Continue the interrupted work from where it stopped; if it was already done, briefly report the result.',
  },
  // --- a keret visszateresekor a felbemaradt munka magatol folytatodik (Boss, 2026-11-17) ---
  limit_resume_scheduled: {
    hu: 'A keret elfogyott, a munka félbemaradt. Nem kell szólnod: amint visszatér a keret, ebben a beszélgetésben magamtól folytatom onnan, ahol abbamaradt.',
    en: 'The usage limit ran out and the work stopped half way. You do not need to say anything: as soon as the limit is back, I continue by myself in this conversation from where it stopped.',
  },
  limit_resume_prompt: {
    hu: 'A keret visszatért, és ez a munka a keret kifogyása miatt maradt félbe. Folytasd a félbemaradt munkát onnan, ahol abbamaradt, és vidd végig az egészet; ha már kész volt, röviden írd meg az eredményt.',
    en: 'The usage limit is back, and this work stopped because it ran out. Continue the interrupted work from where it stopped and carry it through to the end; if it was already done, briefly report the result.',
  },
  limit_resume_gave_up: {
    hu: 'A keret elfogyása miatt félbemaradt munkát nem tudtam magamtól folytatni ({why}). Írj egy sort, és onnan megyek tovább; amit addig csináltam, az a munkamappában és a beszélgetésben megvan.',
    en: 'I could not continue by myself the work that the usage limit cut off ({why}). Write a line and I go on from there; what I did so far is in the working folder and in this conversation.',
  },
  live_session_failed: {
    hu: 'A teljes értékű ügynök munkamenete megszakadt: {detail}. Írd újra az üzeneted -- a beszélgetés folytatódik.',
    en: 'The full agent session stopped: {detail}. Send your message again -- the conversation continues.',
  },

  live_limit_stopped: {
    hu: 'Most nem tudok válaszolni, mert elfogyott a keret. A szolgáltató üzenete: {detail}. Zárva lévő fiókok: {accounts}.',
    en: 'I cannot answer right now because the quota is used up. The provider said: {detail}. Closed accounts: {accounts}.',
  },

  // --- teljes erteku agent a kod-hidon (#433, B opcio) ---------------------
  code_bridge_handed_off: {
    hu: 'Átadtam a teljes értékű ügynöknek (feladat {id}). A válasza itt jelenik meg, amint kész. A részletes lépések a Kód-híd nézetben is látszanak.',
    en: 'Handed to the full agent (task {id}). Its answer appears here when ready. The detailed steps are also visible in the Code Bridge view.',
  },
  code_bridge_paused: {
    hu: 'Ennek a programozónak a kód-hídja le van állítva, ezért a feladat ({id}) sorban vár. Nem veszett el: a programozó Indítás gombja után indul (az Ügynökök oldalon, a kártyáján).',
    en: 'The code bridge of this programmer is stopped, so the task ({id}) is waiting in the queue. It is not lost: it starts after you press its Start button (on its card on the Agents page).',
  },
  code_bridge_paused_elsewhere: {
    hu: 'Ennek a programozónak a kód-hídja le van állítva, ezért nem vette át a kérdést.',
    en: 'The code bridge of this programmer is stopped, so it did not take the question.',
  },
  code_bridge_paused_fallback: {
    hu: 'Ennek a programozónak a kód-hídja le van állítva, ezért a kérdést azonnal elindítottam másik úton (fiók: {to}).',
    en: 'The code bridge of this programmer is stopped, so the question was started another way at once (account: {to}).',
  },
  code_bridge_queued: {
    hu: 'A feladat még nem indult el ({minutes} perce vár a kód-híd sorában). A kérdésed megvan, és amint a kód-híd felveszi, indul.',
    en: 'The task has not started yet (waiting {minutes} min in the code bridge queue). Your message is received and starts as soon as the code bridge picks it up.',
  },
  code_bridge_running: {
    hu: 'A teljes értékű ügynök most dolgozik a feladaton.',
    en: 'The full agent is working on the task now.',
  },
  code_bridge_done_empty: {
    hu: 'A teljes értékű ügynök befejezte, de nem adott vissza szöveges választ. Nézd meg a Kód-híd nézetet a részletekért.',
    en: 'The full agent finished but returned no text answer. Check the Code Bridge view for details.',
  },
  code_bridge_error: {
    hu: 'A teljes értékű ügynök hibába futott. Nézd meg a Kód-híd nézetet a részletekért, vagy próbáld újra.',
    en: 'The full agent hit an error. Check the Code Bridge view for details, or try again.',
  },
  code_bridge_error_detail: {
    hu: 'A teljes értékű ügynök hibára futott. A pontos ok: {detail}',
    en: 'The full agent hit an error. The exact reason: {detail}',
  },
  code_bridge_limit: {
    hu: 'A VS Code kódhíd fiókja elérte a keretét: {detail}',
    en: 'The VS Code code bridge account hit its usage limit: {detail}',
  },
  code_bridge_limit_fallback: {
    hu: 'A VS Code kódhíd (a Windows-oldali bejelentkezés) fiókjának kerete kifogyott. Most a(z) {to} fiókkal próbálom meg.',
    en: 'The quota of the account the VS Code code bridge (the Windows-side login) is signed in with ran out. I now try it with the {to} account.',
  },
  code_bridge_stalled_fallback: {
    hu: 'A VS Code kódhíd futása elakadt (időkorlát), a munkát a(z) {to} fiókkal folytatom.',
    en: 'The VS Code code bridge run stalled (time limit), I continue the work with the {to} account.',
  },
  code_bridge_updating: {
    hu: 'A VS Code kódhíd Claude Code programja elavult. Megnézem, tudom-e frissíteni a Windows gépen.',
    en: 'The VS Code code bridge Claude Code is out of date. I am checking whether I can update it on the Windows machine.',
  },
  code_bridge_outdated_fallback: {
    hu: 'A VS Code kódhíd Claude Code programja elavult, ezt a modellt nem ismeri (nem keretprobléma). A munkát a(z) {to} fiókkal folytatom.',
    en: 'The VS Code code bridge Claude Code is out of date and does not know this model (not a quota problem). I continue the work with the {to} account.',
  },
  code_bridge_login: {
    hu: 'A VS Code kódhíd Claude Code programja ki van jelentkezve (a belépése lejárt), ezért nem tudott elindulni. Teendő: a Windows gépen nyisd meg a VS Code-ban a Claude Code-ot, írd be: /login, és lépj be újra.',
    en: 'The VS Code code bridge Claude Code is signed out (its login expired), so it could not start. To fix: on the Windows machine open Claude Code in VS Code, type /login and sign in again.',
  },
  code_bridge_login_fallback: {
    hu: 'A VS Code kódhíd Claude Code programja ki van jelentkezve (a belépése lejárt), ez nem keretprobléma. A munkát a(z) {to} fiókkal végzem el. Hogy a kódhíd újra menjen: a Windows gépen a VS Code-ban a Claude Code-ba írd be: /login.',
    en: 'The VS Code code bridge Claude Code is signed out (its login expired), this is not a quota problem. I do the work with the {to} account. To get the bridge back: on the Windows machine type /login into Claude Code in VS Code.',
  },
  code_bridge_error_fallback: {
    hu: 'A VS Code kódhíd futása hibával állt le (nem keretprobléma), a munka viszont még nincs kész. A(z) {to} fiókkal folytatom.',
    en: 'The VS Code code bridge run stopped with an error (not a quota problem), but the work is not finished. I continue it with the {to} account.',
  },
  code_bridge_incomplete: {
    hu: 'A futás a teljes munka befejezése előtt megállt (csak egy rész készült el). Amint felszabadul egy dolgozó fiók, folytatom onnan, ahol abbamaradt.',
    en: 'The run stopped before the whole work was finished (only a part is done). As soon as a working account frees up, I continue from where it stopped.',
  },
  code_bridge_incomplete_fallback: {
    hu: 'A futás a teljes munka befejezése előtt megállt, a munkát a(z) {to} fiókkal folytatom, amíg az egész kész nincs.',
    en: 'The run stopped before the whole work was finished, I continue it with the {to} account until the whole task is done.',
  },
  live_account_switched: {
    hu: 'A(z) {from} fiók kerete kifogyott. Most a(z) {to} fiókkal próbálom meg.',
    en: 'The {from} account ran out of quota. I now try it with the {to} account.',
  },
  live_continue_note: {
    hu: 'Az egész munka még nincs kész, ezért folytatom.',
    en: 'The whole work is not finished yet, so I keep going.',
  },
  live_continue_prompt: {
    hu: 'Az előző fordulód nem zárta le a TELJES munkát (hiányzott a befejezés jele, vagy a szövegedben még hátralévő munka állt). Folytasd onnan, ahol abbamaradt (a munkakönyvtár állapotából látod, meddig jutott), ne kezdd elölről, és ne ígérd a folytatást, hanem csináld. Ne kérdezd meg, melyik résszel kezdd, és ne kérj engedélyt: döntsd el magad, és csináld végig az összeset.',
    en: 'Your previous turn did not close the WHOLE work (the completion marker was missing, or your text said work was still left). Continue from where it stopped (the working folder shows how far it got), do not start over, and do not promise to continue -- do it. Do not ask which part to start with and do not ask permission: decide yourself and do all of it.',
  },
  live_empty_turn: {
    hu: 'A munkamenet megszakadt (például frissítés miatt), és {tries} automatikus újrapróbálás után sem jött belőle szöveg vagy munka. Ami a beszélgetésben utoljára rögzítve van: {last} Írj egy sort, és onnan folytatom.',
    en: 'The session was cut off (for example by an update) and after {tries} automatic retries no text or work came out of it. What was last saved in this conversation: {last} Write a line and I continue from there.',
  },
  live_empty_last_none: {
    hu: 'még semmi.',
    en: 'nothing yet.',
  },
  live_empty_retry_note: {
    hu: 'A munkamenet üresen ért véget (valószínűleg megszakadt), ezért magától újra nekifut ({n}/{max}).',
    en: 'The session ended empty (it was probably cut off), so it runs again by itself ({n}/{max}).',
  },
  live_empty_retry_prompt: {
    hu: 'Az előző munkameneted megszakadt, és nem jött belőle válasz. Nézd meg a beszélgetés és a munkakönyvtár állapotát, és vagy folytasd a félbeszakadt munkát, vagy ha már kész volt, írd meg röviden és tényszerűen az eredményt: mi készült el, és milyen azonosítóval (commit, PR, kártya, fájl). Soha ne maradjon el a záró jelentés.',
    en: 'Your previous session was cut off and produced no answer. Check the state of the conversation and the working folder, then either continue the interrupted work or, if it was already done, report the result briefly and factually: what was done and with which identifier (commit, PR, card, file). The closing report must never be left out.',
  },
  live_resume_gave_up_old: {
    hu: 'A Marveen újraindulása (frissítés) megszakította a munkát, de az már több mint {hours} órája állt, ezért magától nem folytatom. Írj egy sort, és onnan megyek tovább.',
    en: 'A Marveen restart (update) cut the work off, but it was more than {hours} hours old, so I do not resume it by myself. Write a line and I go on from there.',
  },
  live_resume_gave_up_count: {
    hu: 'A munkát a Marveen újraindulása (frissítés) megszakította, és az automatikus folytatás {n} próbálkozás után kifogyott. Írj egy sort, és onnan megyek tovább; amit addig csináltam, az a munkamappában és a beszélgetésben megvan.',
    en: 'The work was cut off by a Marveen restart (update) and the automatic resume ran out after {n} attempts. Write a line and I go on from there; what I did so far is in the working folder and in this conversation.',
  },
  live_continue_stuck: {
    hu: 'Nem tudtam tovább haladni: a folytatás nem hozott új munkát, ezért megálltam. Írj egy sort, és onnan megyek tovább.',
    en: 'I could not make progress: the continuation brought no new work, so I stopped. Write a line and I go on from there.',
  },
  live_switch_continue: {
    hu: 'Az előző fiók kerete e válasz közben fogyott ki. Eddig ezt írta:\n---\n{partial}\n---\nFolytasd innen (a munkakönyvtár állapotából is látod, meddig jutott), ne kezdd elölről.',
    en: 'The previous account ran out of quota during this answer. So far it wrote:\n---\n{partial}\n---\nContinue from here (the working folder shows how far it got), do not start over.',
  },
  bridge_continue_note: {
    hu: 'Egy másik fiók már dolgozott ezen, de félbeszakadt. Nézd meg a munkakönyvtár állapotát (pl. git status), és onnan folytasd; ha már kész, röviden írd meg az eredményt.',
    en: 'Another account already worked on this but was cut off. Check the state of the working folder (e.g. git status) and continue from there; if it is already done, briefly report the result.',
  },
  bridge_continue_prompt: {
    hu: '{notice}\n\nFolytasd a félbeszakadt munkát onnan, ahol abbamaradt (a munkakönyvtár állapotából látod, meddig jutott); ha már kész volt, röviden írd meg az eredményt.',
    en: '{notice}\n\nContinue the interrupted work from where it stopped (the working folder shows how far it got); if it was already done, briefly report the result.',
  },
  code_bridge_cancelled: {
    hu: 'A feladat megszakadt, mielőtt a teljes értékű ügynök befejezte volna.',
    en: 'The task was cancelled before the full agent finished.',
  },
  code_bridge_timeout: {
    hu: 'A teljes értékű ügynök még dolgozik (feladat {id}). Amint végez, a válasza ide érkezik; addig az új üzeneteid sorba állnak, és utána mennek tovább.',
    en: 'The full agent is still working (task {id}). Its answer will arrive here as soon as it finishes; until then your new messages wait in the queue and go on afterwards.',
  },
  code_bridge_not_started: {
    hu: 'A kód-híd végrehajtója nem vette fel a kérdést.',
    en: 'The code bridge worker did not pick up the question.',
  },
  code_bridge_refused_fallback: {
    hu: 'A kód-híd nem tudta átvenni a kérdést ({detail}), ezért azonnal elindítottam másik úton (fiók: {to}).',
    en: 'The code bridge could not take the question ({detail}), so it was started another way at once (account: {to}).',
  },
  code_bridge_not_started_fallback: {
    hu: 'A kód-híd végrehajtója nem vette fel a kérdést, ezért azonnal elindítottam másik úton (fiók: {to}).',
    en: 'The code bridge worker did not pick up the question, so it was started another way at once (account: {to}).',
  },
  code_bridge_timeout_queued: {
    hu: 'A feladat még sorban áll, nem indult el (feladat {id}). Amint sorra kerül és elkészül, a válasz ide érkezik; addig az új üzeneteid is sorban állnak.',
    en: 'The task is still waiting in the queue and has not started (task {id}). Its answer will arrive here once it has run; until then your new messages wait in the queue too.',
  },
  code_bridge_lost: {
    hu: 'A feladatot nem találom többé a sorban. Próbáld újra elküldeni az üzenetet.',
    en: 'I can no longer find the task in the queue. Try sending the message again.',
  },
  code_bridge_enqueue_failed: {
    hu: 'Nem sikerült átadni a teljes értékű ügynöknek: {detail}',
    en: 'Could not hand the task to the full agent: {detail}',
  },
  code_bridge_no_worker: {
    hu: 'A teljes értékű mód be van kapcsolva, de most nincs bejelentkezett Claude Code worker, ezért a megszokott projekt-asszisztens válaszol. Ahhoz, hogy a chatben a teljes értékű ügynökkel beszélj, köss be egy workert a Kód-híd oldalon (Beállítások / Kód-híd): töltsd le az indítót, futtasd a gépeden, és jelentkezz be a Claude-fiókoddal.',
    en: 'Full mode is on, but there is no signed-in Claude Code worker right now, so the usual project assistant answers. To talk to the full agent in the chat, connect a worker on the Code Bridge page (Settings / Code Bridge): download the launcher, run it on your machine, and sign in with your Claude account.',
  },

  // --- a kozos 5 oras keret ------------------------------------------------
  limit_critical: {
    hu: 'A kereted kifogyott ({pct}%), ezért a Munkapad most nem indít új hívást. {reset}',
    en: 'Your quota is used up ({pct}%), so the Workbench starts no new call right now. {reset}',
  },
  limit_reset_known: {
    hu: 'A keret {when} körül áll vissza.',
    en: 'The limit comes back around {when}.',
  },
  limit_reset_unknown: {
    hu: 'Azt nem tudom, mikor áll vissza — a szolgáltató nem mondta meg.',
    en: 'I do not know when it comes back — the provider did not say.',
  },
  // #426: a fiokok kerete a SZOLGALTATONAL fogyott el (heti/5 oras). Ez MAS,
  // mint a kozos 5 oras kapu -- itt a fallback vegigment az osszes fiokon, es
  // mind elutasitott. Az uzenet NE a "kozos 5 oras keret 100%"-ot mondja
  // (Boss, 2026-09-27: "kulvara nem erdekel a 100%").
  all_accounts_limited: {
    hu: 'Most minden bejelentkezett fiók kerete kimerült a szolgáltatónál, ezért egyik sem tud válaszolni. Amint valamelyik visszaáll, próbáld újra — vagy válaszd ki a beállításnál, melyik fiókkal menjen.',
    en: 'Every signed-in account is out of quota at the provider right now, so none of them can answer. As soon as one comes back, try again — or pick which account to use in the settings.',
  },
  chosen_account_limited: {
    hu: 'A választott fiók ({account}) kerete most kimerült a szolgáltatónál. Válassz másik fiókot a beállításnál, vagy hagyd automatikuson, hogy magától egy élő fiókra váltson.',
    en: 'The chosen account ({account}) is out of quota at the provider right now. Pick another account in the settings, or leave it on automatic so it switches to a live account by itself.',
  },
  too_many_in_flight: {
    hu: 'Egyszerre túl sok Munkapad-hívás fut ({n}). Várd meg, amíg valamelyik befejeződik.',
    en: 'Too many Workbench calls are running at once ({n}). Wait until one of them finishes.',
  },
  usage_unknown: {
    hu: 'A közös keretről most nincs friss mérés — nem azt jelenti, hogy üres, hanem azt, hogy nem látok oda.',
    en: 'There is no fresh measurement of the shared limit right now — that does not mean it is empty, it means I cannot see it.',
  },
  usage_off_budget: {
    hu: 'ez a modell nem a Claude-előfizetés 5 órás keretéből fut',
    en: 'this model does not run on the Claude subscription 5-hour limit',
  },

  // --- keres / munkamenet --------------------------------------------------
  message_required: {
    hu: 'Írd le, mit szeretnél — üres üzenetre nem tudok válaszolni.',
    en: 'Write down what you want — I cannot answer an empty message.',
  },
  message_too_long: {
    hu: 'Ez az üzenet túl hosszú (legfeljebb {max} karakter). Bontsd több üzenetre.',
    en: 'This message is too long ({max} characters at most). Split it into several messages.',
  },
  work_item_not_found: {
    hu: 'Ez a munkadarab nem található (lehet, hogy közben törölték).',
    en: 'This work item was not found (it may have been deleted).',
  },
  session_not_found: {
    hu: 'Ez a beszélgetés nem található.',
    en: 'This conversation was not found.',
  },
  bad_json: {
    hu: 'A kérés nem értelmezhető.',
    en: 'The request could not be read.',
  },
  busy: {
    hu: 'Ehhez a munkadarabhoz már fut egy válasz. Várd meg, amíg befejeződik.',
    en: 'An answer is already running for this work item. Wait until it finishes.',
  },

  // #794 (Boss TG 3795): no trigger document linked and not marked "no document": the assistant does NOTHING else.
  trigger_missing: {
    hu: 'Bocsánat, de ennél a munkadarabnál a Kiváltó irat mappa üres, és nincs bejelölve a „nincs irat” sem, ezért addig nem csinálok semmit. Előbb ezt kell eldönteni: (1) keressük meg a kiváltó iratot, és tegyük a Kiváltó irat mappába hivatkozásként (a mappa ⋯ menüjében: „Fájl belinkelése ide…”), vagy (2) pipáld be a Kiváltó irat sor mellett a „nincs irat” négyzetet. Utána jöhet bármi, amit kérsz.',
    en: 'Sorry, but the Trigger document folder of this work item is empty and "no document" is not ticked, so I will not do anything until that is settled. First: (1) let us find the trigger document and link it into the Trigger document folder (in the folder\'s ⋯ menu: "Link a file here…"), or (2) tick the "no document" box next to the Trigger document row. After that, anything you ask can go ahead.',
  },

  // --- toolok / jovahagyas -------------------------------------------------
  tool_unknown: {
    hu: 'Ilyen eszköz nincs: {tool}. Az ágens csak az engedélyezett eszközöket használhatja.',
    en: 'There is no such tool: {tool}. The agent may only use the allowed tools.',
  },
  tool_needs_approval: {
    hu: 'Ehhez a lépéshez ({tool}) a jóváhagyásod kell. Felvettem a Jóváhagyások közé — ott tudod engedélyezni vagy elutasítani. Ha engedélyezed, magától lefut, és az eredményt ide írom.',
    en: 'This step ({tool}) needs your approval. I filed it under Approvals — you can allow or reject it there. If you allow it, it runs by itself and I post the result here.',
  },
  tool_blocked: {
    hu: 'Ezt a lépést ({tool}) a beállításaid nem engedik önállóan, és jóváhagyást sem kérhetek rá. Az Önállóság oldalon tudod feloldani.',
    en: 'Your settings do not allow this step ({tool}) on its own, and I cannot even ask for approval. You can unlock it on the Autonomy page.',
  },
  tool_approved_run_in_progress: {
    hu: 'Ez a jóváhagyott lépés ({tool}) már magától fut — nem indítom el még egyszer. Az eredményt ide írom.',
    en: 'This approved step ({tool}) is already running by itself — I will not start it a second time. I will post the result here.',
  },
  tool_ran_after_approval: {
    hu: 'Jóváhagyva, és lefutott: {tool}{target}.',
    en: 'Approved, and it ran: {tool}{target}.',
  },
  tool_failed_after_approval: {
    hu: 'Jóváhagyva, de nem sikerült lefuttatni ({tool}{target}): {detail}',
    en: 'Approved, but it could not run ({tool}{target}): {detail}',
  },
  tool_approval_rejected: {
    hu: 'Ezt a lépést ({tool}{target}) nem hagytad jóvá, ezért nem futott le.',
    en: 'You did not approve this step ({tool}{target}), so it did not run.',
  },
  tool_failed: {
    hu: 'Az eszköz ({tool}) nem futott le: {detail}',
    en: 'The tool ({tool}) did not run: {detail}',
  },

  // --- "nema nulla": nincs adat ≠ nincs semmi ------------------------------
  no_data_in_context: {
    hu: 'Erről most nincs adatom — nem azt mondom, hogy nincs ilyen, hanem azt, hogy nem látok oda.',
    en: 'I have no data on this right now — I am not saying there is none, I am saying I cannot see it.',
  },
} as const satisfies Record<string, Message>

export type MessageKey = keyof typeof MESSAGES

/** Egy mondat a keres nyelven, `{jelolo}` behelyettesitessel. */
export function msg(key: MessageKey, lang: Lang, params: Record<string, string | number> = {}): string {
  const raw = MESSAGES[key][lang]
  return raw.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m))
}

/** Mindket nyelven -- naplohoz es teszthez. */
export function bothLangs(key: MessageKey, params: Record<string, string | number> = {}): Message {
  return { hu: msg(key, 'hu', params), en: msg(key, 'en', params) }
}
