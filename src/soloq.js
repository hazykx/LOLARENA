// Soloq zápasy hráčů (Match-v5, fronta 420) ukládané do DB pro scouting.
// Osobní klíč zvládne ~100 požadavků za 2 min, takže zápasy doplňujeme postupně:
// hráči otevření ve scoutingu mají přednost, ostatní hlavní účty se doplňují na pozadí.
const db = require('./db');
const config = require('./config');
const riot = require('./riot');

db.exec(`
CREATE TABLE IF NOT EXISTS soloq_games (
  puuid       TEXT NOT NULL,
  match_id    TEXT NOT NULL,
  champion    TEXT,           -- NULL = zápas se nepočítá (remake, nenalezen)
  position    TEXT,
  win         INTEGER,
  game_start  INTEGER,
  PRIMARY KEY (puuid, match_id)
);
CREATE INDEX IF NOT EXISTS ix_soloq_puuid ON soloq_games(puuid, game_start);
`);

const QUEUE = 420;                                                     // Ranked Solo/Duo
const SEASON_START = Date.parse(process.env.SOLOQ_SINCE || '2026-01-08T00:00:00Z');
const IDS_TTL = 10 * 60 * 1000;          // seznam ID při scoutingu obnovit nejdřív po 10 min
const BG_IDS_TTL = 6 * 60 * 60 * 1000;   // na pozadí po 6 h
const PRIORITY_FOR = 15 * 60 * 1000;     // jak dlouho má scoutovaný hráč přednost
const MAX_IDS = 1000;

const state = new Map(); // puuid → { puuid, region, pending: [], total, checkedAt, priorityUntil, retryAt, error }
function get(puuid, region) {
  let s = state.get(puuid);
  if (!s) { s = { puuid, region, pending: [], total: null, checkedAt: 0, priorityUntil: 0, retryAt: 0, error: null }; state.set(puuid, s); }
  if (region) s.region = region;
  return s;
}

const insert = db.prepare(`INSERT OR IGNORE INTO soloq_games (puuid, match_id, champion, position, win, game_start)
  VALUES (?, ?, ?, ?, ?, ?)`);

async function refreshIds(s, kind) {
  const ids = [];
  for (let start = 0; start < MAX_IDS; start += 100) {
    const page = await riot.matchIds(s.region, s.puuid, { queue: QUEUE, startTime: SEASON_START, start, count: 100 }, kind);
    ids.push(...page);
    if (page.length < 100) break;
  }
  const have = new Set(db.prepare('SELECT match_id FROM soloq_games WHERE puuid = ?').all(s.puuid).map((r) => r.match_id));
  s.pending = ids.filter((id) => !have.has(id)); // nejnovější první
  s.total = ids.length;
  s.checkedAt = Date.now();
  s.error = null;
}

async function fetchOne(s, kind) {
  const id = s.pending[0];
  const m = await riot.matchById(s.region, id, kind);
  s.pending.shift();
  if (!m?.info) { insert.run(s.puuid, id, null, null, null, null); return; }
  const start = m.info.gameStartTimestamp || m.info.gameCreation || null;
  // jeden zápas může obsahovat víc našich hráčů – uložíme ho všem
  const tracked = new Set(db.prepare('SELECT puuid FROM lol_accounts WHERE puuid IS NOT NULL').all().map((r) => r.puuid));
  let mine = false;
  for (const p of m.info.participants || []) {
    if (!tracked.has(p.puuid)) continue;
    const counts = !p.gameEndedInEarlySurrender;   // remaky se nepočítají
    insert.run(p.puuid, id, counts ? p.championName : null, p.teamPosition || null, p.win ? 1 : 0, start);
    if (p.puuid === s.puuid) mine = true;
    else { const o = state.get(p.puuid); if (o) o.pending = o.pending.filter((x) => x !== id); }
  }
  if (!mine) insert.run(s.puuid, id, null, null, null, start);
}

// Jeden krok práce = jeden požadavek na Riot API. Vrací false, když není co dělat.
let rr = 0;
async function step() {
  if (!config.riotApiKey) return false;
  const now = Date.now();
  const ready = (s) => s.retryAt <= now && s.region;

  // 1) hráči ve scoutingu – střídavě, ať se načítají rovnoměrně
  const prio = [...state.values()].filter((s) => s.priorityUntil > now && ready(s));
  if (prio.length) {
    const needIds = prio.find((s) => !s.checkedAt || now - s.checkedAt > IDS_TTL);
    if (needIds) return run(needIds, () => refreshIds(needIds, 'priority'));
    const withWork = prio.filter((s) => s.pending.length);
    if (withWork.length) {
      const s = withWork[rr++ % withWork.length];
      return run(s, () => fetchOne(s, 'priority'));
    }
  }

  // 2) ostatní hlavní účty na pozadí – jen když zbývá rezerva v limitu
  if (riot.headroom('background') <= 0) return false;
  const accounts = db.prepare('SELECT puuid, region FROM lol_accounts WHERE is_main = 1 AND puuid IS NOT NULL').all();
  for (const a of accounts) {
    const s = get(a.puuid, a.region);
    if (ready(s) && (!s.checkedAt || now - s.checkedAt > BG_IDS_TTL)) return run(s, () => refreshIds(s, 'background'));
  }
  for (const a of accounts) {
    const s = get(a.puuid, a.region);
    if (ready(s) && s.pending.length) return run(s, () => fetchOne(s, 'background'));
  }
  return false;
}

async function run(s, fn) {
  try {
    await fn();
  } catch (e) {
    s.error = e.message;
    s.retryAt = Date.now() + (e.status === 429 ? 15000 : 60000);
    if (e.status !== 429) console.warn(`[soloq] ${s.puuid.slice(0, 8)}…: ${e.message}`);
  }
  return true;
}

let running = false;
async function loop() {
  if (running) return;
  running = true;
  try {
    while (await step()) { /* další krok */ }
  } catch (e) {
    console.error('[soloq]', e);
  } finally {
    running = false;
  }
}

function start() {
  if (!config.riotApiKey) return;
  setTimeout(loop, 10000).unref();
  setInterval(loop, 30000).unref();
}

// Hráči otevření ve scoutingu dostanou přednost
function prioritize(accounts) {
  const until = Date.now() + PRIORITY_FOR;
  for (const a of accounts) if (a.puuid) get(a.puuid, a.region).priorityUntil = until;
  loop();
}

function topChampions(puuid, limit = 5) {
  return db.prepare(`SELECT champion, COUNT(*) AS games, SUM(win) AS wins FROM soloq_games
    WHERE puuid = ? AND champion IS NOT NULL AND game_start >= ?
    GROUP BY champion ORDER BY games DESC, wins DESC LIMIT ?`).all(puuid, SEASON_START, limit);
}

function status(puuid) {
  const s = state.get(puuid);
  const loaded = db.prepare(`SELECT COUNT(*) AS n FROM soloq_games
    WHERE puuid = ? AND champion IS NOT NULL AND game_start >= ?`).get(puuid, SEASON_START).n;
  return {
    loaded,
    total: s?.total ?? null,                         // kolik soloq her v sezóně Riot hlásí
    pending: s?.checkedAt ? s.pending.length : null, // null = ještě nevíme
    error: s?.error || null,
  };
}

module.exports = { start, prioritize, topChampions, status, SEASON_START };
