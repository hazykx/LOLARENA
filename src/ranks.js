// Ranky LoL účtů z Riot API, uložené v DB. Obnovují se nejvýš jednou za 30 minut
// (osobní klíč má limit 100 požadavků za 2 minuty).
const db = require('./db');
const config = require('./config');
const riot = require('./riot');

const MAX_AGE = 30 * 60 * 1000;
const ERROR_RETRY = 5 * 60 * 1000;
const inflight = new Map();

const pick = (e) => (e ? { tier: e.tier, rank: e.rank, lp: e.leaguePoints, wins: e.wins, losses: e.losses } : null);

async function refresh(acc) {
  let puuid = acc.puuid;
  if (!puuid) {
    const a = await riot.accountByRiotId(acc.game_name, acc.tag_line);
    if (!a) {
      db.prepare('UPDATE lol_accounts SET rank_json = ?, rank_updated_at = ? WHERE id = ?')
        .run(JSON.stringify({ error: 'notFound' }), Date.now(), acc.id);
      return;
    }
    puuid = a.puuid;
    db.prepare('UPDATE lol_accounts SET puuid = ? WHERE id = ?').run(puuid, acc.id);
  }
  const entries = await riot.leagueEntries(acc.region, puuid);
  const rank = {
    solo: pick(entries.find((e) => e.queueType === 'RANKED_SOLO_5x5')),
    flex: pick(entries.find((e) => e.queueType === 'RANKED_FLEX_SR')),
  };
  db.prepare('UPDATE lol_accounts SET rank_json = ?, rank_updated_at = ? WHERE id = ?')
    .run(JSON.stringify(rank), Date.now(), acc.id);
}

function refreshOnce(acc) {
  if (!inflight.has(acc.id)) {
    inflight.set(acc.id, refresh(acc)
      .catch((e) => {
        console.warn(`[rank] ${acc.game_name}#${acc.tag_line}: ${e.message}`);
        // při chybě to zkusíme znovu za 5 minut, ne při každém zobrazení profilu
        db.prepare('UPDATE lol_accounts SET rank_updated_at = ? WHERE id = ?').run(Date.now() - MAX_AGE + ERROR_RETRY, acc.id);
      })
      .finally(() => inflight.delete(acc.id)));
  }
  return inflight.get(acc.id);
}

// Obnoví zastaralé ranky hráče; čeká nejvýš waitMs, pak vrátí to, co je v DB
async function ensureFresh(userId, waitMs = 3000) {
  if (!config.riotApiKey) return;
  const stale = db.prepare('SELECT * FROM lol_accounts WHERE user_id = ? AND (rank_updated_at IS NULL OR rank_updated_at < ?)')
    .all(userId, Date.now() - MAX_AGE);
  if (!stale.length) return;
  await Promise.race([Promise.all(stale.map(refreshOnce)), new Promise((r) => setTimeout(r, waitMs))]);
}

function parse(json) {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

module.exports = { ensureFresh, refreshOnce, parse };
