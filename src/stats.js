// Statistiky hráčů z dohraných zápasů.
// Ukládá se: kills, deaths, assists, cs, damage (do championů), vision a délka hry (z replaye).
// Počítá se: KDA, CS/min, damage/min, vision/min a KP% (podíl na killech týmu).
const db = require('./db');

// Jen dohrané zápasy, u kterých máme statistiky z replaye i délku hry
const BASE = `
  WITH mp AS (
    SELECT p.user_id, p.win, p.kills, p.deaths, p.assists, p.cs, p.damage, p.vision, m.game_duration,
      SUM(p.kills) OVER (PARTITION BY p.match_id, p.team) AS team_kills
    FROM match_players p JOIN matches m ON m.id = p.match_id
    WHERE m.status = 'finished' AND p.kills IS NOT NULL AND m.game_duration > 0
  )
  SELECT u.id, u.username, u.avatar, u.elo,
    COUNT(*) AS games, SUM(mp.win) AS wins,
    SUM(mp.kills) AS k, SUM(mp.deaths) AS d, SUM(mp.assists) AS a,
    SUM(mp.cs) AS cs, SUM(mp.damage) AS dmg, SUM(mp.vision) AS vis,
    SUM(mp.game_duration) AS secs, SUM(mp.team_kills) AS team_kills
  FROM mp JOIN users u ON u.id = mp.user_id`;

function derive(r) {
  const min = r.secs / 60;
  return {
    id: r.id, username: r.username, avatar: r.avatar, elo: r.elo,
    games: r.games,
    wins: r.wins,
    losses: r.games - r.wins,
    winrate: r.wins / r.games,
    kills: r.k / r.games,          // průměr na hru
    deaths: r.d / r.games,
    assists: r.a / r.games,
    kda: (r.k + r.a) / Math.max(1, r.d),
    csm: r.cs / min,               // za minutu – vážené celkovým časem
    dpm: r.dmg / min,
    vpm: r.vis / min,
    kp: r.team_kills ? (r.k + r.a) / r.team_kills : null,
  };
}

function allPlayerStats() {
  return db.prepare(`${BASE} GROUP BY u.id ORDER BY games DESC, wins DESC`).all().map(derive);
}

function playerStats(userId) {
  const r = db.prepare(`${BASE} WHERE u.id = ? GROUP BY u.id`).get(userId);
  return r ? derive(r) : null;
}

module.exports = { allPlayerStats, playerStats };
