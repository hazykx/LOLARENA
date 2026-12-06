# LoL INHOUSE – web + Discord bot

Node.js aplikace (Express + Socket.IO + SQLite + discord.js). Web i bot běží v **jednom procesu**.

## Co umí
- **Přihlášení přes Discord** (OAuth2, scope `identify`)
- **Fronta** – hráč si vybere roli, ve frontě může být neomezeně lidí. Hraje vždy prvních 2 hráčů z každé role (podle času připojení), ostatní čekají.
- **Fronta přes Discord** – bot v textové roomce `queue` drží zprávu s aktuální frontou a tlačítky rolí (+ Odejít z fronty).
  Kdo se přidá přes Discord, zůstává ve frontě i bez otevřeného webu; hru přijme tlačítkem v DM. Bot v roomce potřebuje
  *View Channel*, *Send Messages*, *Embed Links* a *Read Message History*.
- **ACCEPT** – po nalezení 10 hráčů má každý 60 s na přijetí. Kdo odmítne / nestihne, vypadne z fronty a jeho místo hned dostane další v pořadí
  na stejné roli s novými 60 s; ostatním přijetí zůstává. Když náhrada není, všichni se vrací na své původní místo.
- **Upozornění ve frontě** – od 7 hráčů (`QUEUE_ALERT_AT`) pošle bot do roomky queue „Připoj se do queue, chybí 1 adc, 1 jng a 1 top“
  s tlačítky chybějících rolí. Zpráva se při změně fronty jen upraví a zmizí, když se hra najde nebo fronta klesne. Ping role
  `DISCORD_QUEUE_PING_ROLE_ID` (nebo `here`) nejvýš jednou za `QUEUE_ALERT_COOLDOWN_MINUTES` (10).
- **Draft** – náhodně se vybere role kapitánů (oba kapitáni jsou z ní), los určí, kdo začíná.
  - Kapitán 1 volí **A) první výběr hráče** (→ kapitán 2 volí stranu) nebo **B) stranu** (→ kapitán 2 vybírá prvního hráče).
  - 4 kola na přeskáčku: kapitán vybere hráče z role, druhý hráč téže role automaticky připadne soupeři.
  - 30 s na každou volbu, po vypršení se volí náhodně.
  - Chat **pro všechny** a **týmový chat**.
- **Draft championů** – po draftu hráčů na stránce zápasu. Turnajový draft jako v klientu (tournament draft), jedna hra, bez fearless.
  - **Příprava**: draft začne, až oba kapitáni dají **Připraven** (do té doby se dá vzít zpět).
  - **Povinný voice**: když bot založí voice roomky, kapitán může dát Připraven, jen když je **celý jeho tým právě v roomce týmu**
    (web ukazuje u každého hráče „ve voice“ / „není ve voice“). Když někdo odejde, Připraven jeho týmu se zruší.
    Kdo se do **3 minut** (`VOICE_JOIN_SECONDS`) od založení roomek ani jednou nepřipojí, kvůli tomu se zápas **automaticky zruší**
    (elo beze změny), roomky se smažou a hráči, kteří se připojili, se vrátí do fronty na začátek pořadí. Kdo se nepřipojil, do fronty se nevrací.
    Testovací boti se počítají jako připojení. Vypnutí: `REQUIRE_VOICE=false`. Bez bota (bez roomek) se voice nevyžaduje.
  - **Bany a picky**: 6 banů (B R B R B R), 6 picků (B R R B B R), 4 bany (R B R B), 4 picky (R B B R). Za celý tým banuje a vybírá **kapitán**.
    30 s na krok (`CHAMP_PICK_SECONDS`); po vypršení se zamkne označený champion, jinak ban propadne / pick je náhodný.
  - **Role**: po posledním picku každý kapitán přiřadí svých 5 championů hráčům a potvrdí. Soupeř jeho rozdělení nevidí,
    výsledek se ukáže všem až po potvrzení obou. 90 s (`CHAMP_ROLES_SECONDS`), po vypršení se nerozdělení championi doplní v pořadí picků.
  - Lobby v klientu je pak **Blind Pick** a každý si vezme championa z draftu. Výsledek jde nahrát až po dokončení draftu
    a když replay ukáže jiného championa, než byl v draftu, zápas to u hráče zobrazí.
- **Zápas** – vygeneruje se název lobby + heslo, bot vytvoří 2 voice roomky (BLUE/RED), pošle hráčům odkazy do DM a zobrazí je i na webu.
  - **Zakladatel lobby**: web vylosuje jednoho hráče, který není kapitán (přednostně člověk, ne testovací bot). Ten ve hře založí vlastní hru
    s vygenerovaným názvem a heslem, ostatní se připojí. Na stránce zápasu i v DM je vidět, kdo to je. Když nereaguje,
    kapitán nebo admin vylosuje jiného (tlačítko **Vybrat jiného**).
- **Výsledek** – kapitán vítězného týmu nahraje `.rofl`. Web z něj přečte vítěze a statistiky (champion, KDA, CS, gold, damage, vision), zkontroluje, že hráči a strany sedí s draftem. Kapitán poraženého týmu výsledek **potvrdí** (nebo rozporuje → řeší admin). Pak se zapíšou statistiky, přepočítá elo (Elo, K=32, start 1000) a bot smaže voice roomky.
- **Bonus za výkon** – každý hráč dostane z replaye hodnocení 0–10 proti hráči na stejné roli u soupeře (váhy podle role: damage, CS,
  smrti, kill participation, vision). Elo týmu se podle něj přerozdělí: (hodnocení − průměr týmu) × `ELO_PERF_WEIGHT` (1), nejvýš ±`ELO_PERF_CAP` (4),
  součet týmu se nemění, vítěz vždy aspoň +1 a poražený aspoň −1. Platí pro zápasy vytvořené od zavedení (`elo_rules = 2`), starší a zápasy
  bez replaye se počítají jen podle výsledku. U zápasu je vidět hodnocení, MVP a rozpis ela.
- **Profil** – 1–3 LoL účty, hlavní musí být EUNE; rank z Riot API, statistiky, role, championi, historie.
- **Scouting** – u zápasu panel s 5 hráči týmu: rank, ranked winrate, top 5 soloq championů v sezóně (Match-v5,
  ukládá se postupně na pozadí kvůli limitům klíče) a top 5 inhouse championů na roli, kterou hráč v zápase hraje.
- **Streamy** – hráč si v profilu propojí Twitch a/nebo Kick (OAuth, ověří se, že kanál je jeho). Když během draftu nebo zápasu vysílá,
  v lobby se ukáže „Živě“ s odkazem na stream; na profilu je odkaz na kanál.
- **Zrušení zápasu** – během hry (před nahráním výsledku) může hráč navrhnout „Zrušit zápas“ s důvodem; ostatní pak hlasují
  a zápas se zruší bez změny ela, až pro to budou aspoň 3 hráči z každého týmu. Admin může zápas zrušit rovnou.
- **Opustit zápas** – hráč zápas opustí, zápas se zruší pro všechny a on přijde o elo, jako by prohrál (ostatním se nemění;
  do výher/proher se nepočítá). Navíc dostane pauzu od hraní podle počtu opuštění za posledních 24 hodin:
  1. → 5 min, 2. → 10 min, 3. a další → 30 min. Starší opuštění se nepočítají. Delší pauzu nebo ban od admina to nezkrátí.
- **Admin: úpravy zápasů** – i u dohraného zápasu jde změnit vítěze, nahrát jiný .rofl (přepíše statistiky), zápas zrušit
  (zůstane v historii bez vlivu na elo) nebo úplně smazat. Elo všech hráčů se pak přepočítá podle opravené historie.
- **Admin: hráči** – seznam všech registrovaných (online, aktivita, hlavní účet), pauza od hraní na čas nebo ban s důvodem.
  Hráč s trestem vypadne z fronty a nepřidá se do ní (web ani Discord); bot mu pošle DM.
- **Admin: elo hráčů** – u hráče tlačítko **Elo**: přičíst / odečíst, nastavit přesnou hodnotu nebo **reset** na startovní elo, s důvodem
  (hráč ho dostane do DM). Úprava se zapíše do historie ela (tabulka `elo_adjustments`), takže vydrží každý přepočet a jde ji vrátit.
  Hráč ji vidí v historii na profilu.
- **Admin: opuštění zápasu** – v okně Elo (nebo na stránce zápasu) jde opuštění **odpustit**: hráč dostane elo zpátky, zruší se mu
  automatická pauza za opuštění a opuštění se nepočítá do dalších pauz. Samotnou pauzu (i adminovi) zruší **Zrušit pauzu** v seznamu hráčů.
- **Žebříček** a **seznam zápasů**.

## Nastavení Discordu
1. https://discord.com/developers/applications → **New Application**
2. **OAuth2** → zkopíruj *Client ID* a *Client Secret* → přidej Redirect: `BASE_URL/auth/discord/callback`
   (lokálně `http://localhost:3000/auth/discord/callback`)
3. **Bot** → *Reset Token* → zkopíruj token.
4. Pozvi bota na server: OAuth2 → URL Generator → scope `bot`, oprávnění:
   **View Channels, Manage Channels, Manage Roles, Create Invite, Connect, Send Messages**.
5. V Discordu zapni *Nastavení → Rozšířené → Režim vývojáře* a zkopíruj ID serveru (a případně kategorie / kanálu).

## Spuštění
```bash
npm install
cp .env.example .env   # vyplň hodnoty
npm start              # http://localhost:3000
```
Potřebuješ Node.js 22. Databáze se vytvoří sama v `data/inhouse.db`.

## Test na ostrém webu (admin)
Admin (Discord ID v `ADMIN_DISCORD_IDS`) má v navigaci stránku **Admin**:
1. Připoj se do fronty na libovolnou roli.
2. Admin → **Doplnit frontu boty**. Boti hru přijmou a v draftu volí sami, ty jsi vždy kapitán.
3. U zápasu s boty stáhni **Testovací replay** (vyhrál Blue/Red) a nahraj ho jako normální replay. Pak výsledek potvrď.
4. Admin → **Smazat testovací data** – smaže boty i jejich zápasy a vrátí hráčům elo.

**Kontrola replaye** na stejné stránce přečte libovolný skutečný `.rofl` a ukáže hráče, strany a statistiky (nic neukládá).

## Testování bez 10 lidí (lokálně)
V `.env` nastav `DEV_LOGIN=true` (a třeba `PICK_SECONDS=15`), spusť server a v druhém terminálu:
```bash
node scripts/simulate.js        # 9 botů – ty se připoj na SUPPORT jako 10. hráč
node scripts/simulate.js 10     # 10 botů – celý flow proběhne sám
node scripts/make-test-rofl.js 1 RED   # falešný .rofl pro zápas #1 (vyhrál RED)
PASSIVE=1 node scripts/simulate.js 9   # boti v draftu nevolí – můžeš draftovat ručně
OFFSET=7 node scripts/simulate.js 3    # přidá jen Bot8–Bot10 (ADC, 2× SUPPORT)
```
Testovacího hráče přihlásíš přes `http://localhost:3000/auth/dev?name=Jmeno`.

## Nasazení na Railway
Aplikace nepotřebuje žádný konfigurační soubor – Railway pozná Node.js a spustí `npm start`.

1. **New Project → Deploy from GitHub repo** → vyber tento repozitář
   (poprvé tě Railway pošle nainstalovat GitHub aplikaci – povol jí přístup k repu).
2. **Volume (důležité!)** – na plátně projektu klikni pravým na službu → **Attach Volume** → Mount path `/data`.
   Bez volume se databáze (hráči, elo, zápasy) při každém redeployi smaže. Aplikace volume najde sama.
3. **Doména** – služba → *Settings → Networking → Generate Domain*. Adresu webu (`BASE_URL`) si aplikace vezme sama.
4. **Variables** – služba → *Variables* → přidej:

   | Proměnná | Povinná | Hodnota |
   |---|---|---|
   | `DISCORD_CLIENT_ID` | ano | z Discord Developer Portalu |
   | `DISCORD_CLIENT_SECRET` | ano | z Discord Developer Portalu |
   | `DISCORD_BOT_TOKEN` | pro voice roomky | token bota |
   | `DISCORD_GUILD_ID` | pro voice roomky | ID serveru |
   | `ADMIN_DISCORD_IDS` | doporučeno | tvoje Discord ID (víc oddělit čárkou) |
   | `RIOT_API_KEY` | pro ranky v profilu | osobní klíč z developer.riotgames.com |
   | `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | pro Twitch | aplikace z dev.twitch.tv/console |
   | `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET` | pro Kick | aplikace z kick.com/settings/developer |
   | `DISCORD_VOICE_CATEGORY_ID`, `DISCORD_ANNOUNCE_CHANNEL_ID`, `DISCORD_QUEUE_CHANNEL_ID` | ne | viz `.env.example` |

   `BASE_URL`, `PORT`, `SESSION_SECRET` a `DB_FILE` **nevyplňuj**. `DEV_LOGIN` na produkci nezapínej.
5. **Discord redirect** – v Developer Portalu → OAuth2 → Redirects přidej
   `https://<tvoje-domena>.up.railway.app/auth/discord/callback`.
6. **Streamy (volitelné)** – Twitch: dev.twitch.tv/console → *Register Your Application*, OAuth Redirect URL
   `https://<tvoje-domena>.up.railway.app/auth/twitch/callback`, kategorie *Website Integration*, typ klienta *Confidential*.
   Kick: kick.com/settings/developer → *Create App*, Redirect URL `https://<tvoje-domena>.up.railway.app/auth/kick/callback`,
   scopes *Read user information* a *Read channel information*. Bez těchto proměnných se propojení streamů na webu neukazuje.
7. (doporučeno) *Settings → Deploy → Healthcheck Path* = `/health`. Počet replik nech na **1**.

Každý push do `main` spustí nový deploy. Při redeployi se vyprázdní fronta a zruší rozběhnutý draft;
hráči zůstávají přihlášení a dokončené zápasy i elo zůstávají v databázi.

Logy najdeš ve službě → *Deployments → View Logs*. Když tam uvidíš „Běžíš na Railway bez volume“, chybí krok 2.

## Nasazení na vlastní server
- Nastav `BASE_URL=https://tvoje-domena.cz` a `DEV_LOGIN=false`.
- Za reverse proxy (nginx/Caddy) povol WebSockety.
- Spouštěj přes `pm2 start src/server.js --name inhouse` nebo systemd.

## Omezení (MVP)
- Fronta, accept a rozběhnuté drafty hráčů jsou v paměti – restart/redeploy je zruší (dokončené zápasy, elo a přihlášení zůstávají v DB).
  Draft championů restart přežije, aktuální krok dostane nový čas.
- Běží jen jako 1 instance (fronta je v paměti procesu).
- ROFL parser podporuje starý i nový formát replaye, ale je otestovaný na syntetickém souboru – ověř ho na reálném replayi z vaší custom hry.

## Struktura
```
src/server.js    HTTP API, Discord OAuth, Socket.IO
src/game.js      fronta, accept, draft, chat
src/champdraft.js  draft championů (bany a picky kapitánů)
src/results.js   nahrání ROFL, potvrzení, elo
src/rofl.js      parser .rofl
src/bans.js      pauzy a bany od adminů
src/bot.js       Discord bot (fronta v roomce queue, voice roomky, DM s přijetím hry, oznámení)
src/streams.js   Twitch/Kick propojení a kontrola, kdo vysílá
src/db.js        SQLite schéma
src/session-store.js  přihlášení uložená v SQLite
public/          frontend (HTML/CSS/JS bez buildu)
scripts/         testovací nástroje
```
