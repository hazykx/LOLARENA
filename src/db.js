const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

const file = config.dbFile || path.join(__dirname, '..', 'data', 'inhouse.db');
fs.mkdirSync(path.dirname(file), { recursive: true });

const db = new Database(file);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,            -- Discord ID
  username    TEXT NOT NULL,
  avatar      TEXT,
  elo         INTEGER NOT NULL DEFAULT ${config.elo.start},
  wins        INTEGER NOT NULL DEFAULT 0,
  losses      INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lol_accounts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_name   TEXT NOT NULL,
  tag_line    TEXT NOT NULL,
  region      TEXT NOT NULL,
  puuid       TEXT,
  is_main     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_lol_account ON lol_accounts(lower(game_name), lower(tag_line), region);

CREATE TABLE IF NOT EXISTS matches (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  status         TEXT NOT NULL,             -- in_progress | awaiting_confirm | disputed | finished | cancelled
  lobby_name     TEXT,
  lobby_password TEXT,
  captain_role   TEXT,
  blue_captain   TEXT,
  red_captain    TEXT,
  winner         TEXT,                      -- BLUE | RED
  pending_json   TEXT,                      -- výsledek z ROFL čekající na potvrzení
  reported_by    TEXT,
  rofl_hash      TEXT,
  game_duration  INTEGER,
  voice_json     TEXT,
  draft_json     TEXT,
  created_at     INTEGER NOT NULL,
  finished_at    INTEGER
);

CREATE TABLE IF NOT EXISTS match_players (
  match_id    INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id),
  team        TEXT NOT NULL,                -- BLUE | RED
  role        TEXT NOT NULL,
  is_captain  INTEGER NOT NULL DEFAULT 0,
  pick_round  INTEGER,
  picked      INTEGER,                      -- 1 = vybraný kapitánem, 0 = "dostal" zbylého hráče
  champion    TEXT,
  kills       INTEGER, deaths INTEGER, assists INTEGER,
  cs          INTEGER, gold INTEGER, damage INTEGER, vision INTEGER,
  win         INTEGER,
  elo_before  INTEGER,
  elo_after   INTEGER,
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX IF NOT EXISTS ix_mp_user ON match_players(user_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  sid      TEXT PRIMARY KEY,
  sess     TEXT NOT NULL,
  expires  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sessions_expires ON sessions(expires);

-- propojené streamovací účty (ověřené přes OAuth)
CREATE TABLE IF NOT EXISTS stream_links (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL,              -- 'twitch' | 'kick'
  channel_id    TEXT NOT NULL,              -- Twitch user id / Kick broadcaster_user_id
  login         TEXT NOT NULL,              -- Twitch login / Kick slug (část adresy)
  display_name  TEXT,
  linked_at     INTEGER NOT NULL,
  PRIMARY KEY (user_id, platform)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_stream_channel ON stream_links(platform, channel_id);

-- Ruční úpravy ela od admina. Elo se počítá přehráním historie, úpravy jsou její součástí (v čase, kdy vznikly).
CREATE TABLE IF NOT EXISTS elo_adjustments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                -- 'delta' = přičíst/odečíst, 'set' = nastavit (i reset)
  amount      INTEGER NOT NULL,
  reason      TEXT,
  by          TEXT,
  at          INTEGER NOT NULL,
  elo_before  INTEGER,                      -- doplní přepočet ela
  elo_after   INTEGER
);
CREATE INDEX IF NOT EXISTS ix_elo_adj_user ON elo_adjustments(user_id);
`);

// Migrace: sloupce přidané v novějších verzích
const addColumn = (table, column, type) => {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
};
addColumn('lol_accounts', 'rank_json', 'TEXT');          // { solo, flex } z Riot API
addColumn('lol_accounts', 'rank_updated_at', 'INTEGER');
addColumn('users', 'discord_name', 'TEXT');                 // jméno z Discordu (username = zobrazované jméno)
addColumn('users', 'name_custom', 'INTEGER NOT NULL DEFAULT 0'); // 1 = hráč si nastavil vlastní přezdívku
addColumn('users', 'main_role', 'TEXT');                    // informativní, povinná pro frontu
addColumn('users', 'secondary_role', 'TEXT');
addColumn('match_players', 'is_fill', 'INTEGER NOT NULL DEFAULT 0'); // dříve FILL ve frontě (už se nepoužívá)
// tresty od adminů (pauza do času / ban natrvalo) a poslední aktivita
addColumn('users', 'ban_until', 'INTEGER');
addColumn('users', 'ban_permanent', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'ban_reason', 'TEXT');
addColumn('users', 'ban_by', 'TEXT');
addColumn('users', 'ban_at', 'INTEGER');
addColumn('users', 'last_seen', 'INTEGER');
// hlasy hráčů pro zrušení rozehraného zápasu (JSON pole user id)
addColumn('matches', 'cancel_votes', 'TEXT');
addColumn('matches', 'cancel_request', 'TEXT');   // návrh na zrušení: { by, reason, at }
addColumn('matches', 'left_by', 'TEXT');          // hráč, který zápas opustil (zrušeno, on přišel o elo)
addColumn('matches', 'champ_draft_json', 'TEXT'); // draft championů (bany a picky kapitánů)
addColumn('matches', 'elo_rules', 'INTEGER');       // 2 = elo i za výkon (zápasy od zavedení), jinak jen výsledek
addColumn('match_players', 'perf', 'REAL');         // hodnocení výkonu 0–10
addColumn('match_players', 'perf_bonus', 'INTEGER'); // bonus ela za výkon
addColumn('matches', 'lobby_host', 'TEXT');          // hráč (ne kapitán), který ve hře zakládá lobby
addColumn('matches', 'leave_forgiven_at', 'INTEGER');  // admin odpustil opuštění: elo se vrátí, do pauz se nepočítá
addColumn('matches', 'leave_forgiven_by', 'TEXT');
db.exec('UPDATE users SET discord_name = username WHERE discord_name IS NULL');

db.getSetting = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
db.setSetting = (key, value) => db.prepare(
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
).run(key, String(value));
db.file = file;

module.exports = db;
