// Riot API (když je nastaven RIOT_API_KEY): ověření Riot ID, ranky a soloq zápasy.
// Všechna volání jdou přes limiter, aby web nepřekročil limity klíče.
const config = require('./config');

// Region účtu → platforma (League-v4) a regionální routování (Account-v1, Match-v5)
const PLATFORM = {
  EUNE: 'eun1', EUW: 'euw1', NA: 'na1', KR: 'kr', TR: 'tr1', RU: 'ru',
  BR: 'br1', LAN: 'la1', LAS: 'la2', OCE: 'oc1', JP: 'jp1',
};
const REGIONAL = {
  EUNE: 'europe', EUW: 'europe', TR: 'europe', RU: 'europe',
  NA: 'americas', BR: 'americas', LAN: 'americas', LAS: 'americas',
  KR: 'asia', JP: 'asia', OCE: 'sea',
};
// RIOT_API_BASE jen pro testy (napodobené API), jinak oficiální adresy
const host = (h) => (process.env.RIOT_API_BASE ? `${process.env.RIOT_API_BASE}/${h}` : `https://${h}.api.riotgames.com`);
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class RiotError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ───────── limiter ─────────
// Osobní/vývojový klíč: 20 požadavků za 1 s a 100 za 2 min. Lze změnit přes RIOT_RATE_LIMITS="20:1,100:120".
const WINDOWS = (process.env.RIOT_RATE_LIMITS || '20:1,100:120').split(',').map((w) => {
  const [n, s] = w.split(':').map(Number);
  return { limit: n, ms: s * 1000 };
});
const LONG = Math.max(...WINDOWS.map((w) => w.ms));
// Kolik místa v nejdelším okně nechat volného: hráč na webu (rank) > scouting > pozadí
const RESERVE = { interactive: 0, priority: 10, background: 40 };
const MARGIN = 150;   // rezerva na zpoždění sítě – Riot počítá podle času příjmu
// Každé volání má záznam s časem; po dokončení se čas posune na konec požadavku (konzervativně).
let calls = [];
let pausedUntil = 0;

function usage(now) {
  calls = calls.filter((c) => c.t > now - LONG - MARGIN);
  return WINDOWS.map((w) => calls.map((c) => c.t).filter((t) => t > now - w.ms - MARGIN).sort((a, b) => a - b));
}

async function acquire(kind = 'interactive') {
  for (;;) {
    const now = Date.now();
    const used = usage(now);
    let wait = pausedUntil > now ? pausedUntil - now : 0;
    if (!wait) {
      WINDOWS.forEach((w, i) => {
        const allowed = w.ms === LONG ? w.limit - (RESERVE[kind] || 0) : w.limit;
        if (used[i].length >= allowed) {
          const freeAt = used[i][Math.max(0, used[i].length - allowed)] + w.ms + MARGIN;
          wait = Math.max(wait, freeAt - now + 5);
        }
      });
    }
    if (!wait) { const c = { t: now }; calls.push(c); return c; }
    await sleep(Math.min(wait, 5000));
  }
}

// Kolik volání by teď prošlo s danou prioritou (pro rozhodování na pozadí)
function headroom(kind = 'background') {
  const now = Date.now();
  if (pausedUntil > now) return 0;
  const i = WINDOWS.findIndex((w) => w.ms === LONG);
  return WINDOWS[i].limit - (RESERVE[kind] || 0) - usage(now)[i].length;
}

async function riotGet(h, path, kind = 'interactive') {
  if (!config.riotApiKey) throw new RiotError(0, 'Chybí RIOT_API_KEY.');
  const slot = await acquire(kind);
  let r;
  try {
    r = await fetch(host(h) + path, {
      headers: { 'X-Riot-Token': config.riotApiKey },
      signal: AbortSignal.timeout(10000),
    });
  } finally {
    slot.t = Date.now();
  }
  if (r.status === 404) return null;
  if (r.status === 429) {
    const retry = Number(r.headers.get('retry-after')) || 10;
    pausedUntil = Date.now() + retry * 1000;
    throw new RiotError(429, `Riot API: překročen limit, pauza ${retry} s.`);
  }
  if (r.status === 401 || r.status === 403) throw new RiotError(r.status, 'Riot API klíč je neplatný nebo vypršel.');
  if (!r.ok) throw new RiotError(r.status, `Riot API vrátilo ${r.status}.`);
  return r.json();
}

// ───────── endpointy ─────────
// Account-v1 jde dotazovat přes kterýkoli regionální cluster, používáme europe
const accountByRiotId = (gameName, tagLine, kind) => riotGet('europe', `/riot/account/v1/accounts/by-riot-id/${enc(gameName)}/${enc(tagLine)}`, kind);

async function leagueEntries(region, puuid, kind) {
  const platform = PLATFORM[region];
  if (!platform) throw new RiotError(400, `Neznámý region ${region}.`);
  return (await riotGet(platform, `/lol/league/v4/entries/by-puuid/${enc(puuid)}`, kind)) || [];
}

// Match-v5: ID zápasů (max 100 na stránku) a detail zápasu
async function matchIds(region, puuid, { queue, startTime, start = 0, count = 100 }, kind) {
  const q = new URLSearchParams({ start, count });
  if (queue) q.set('queue', queue);
  if (startTime) q.set('startTime', Math.floor(startTime / 1000));
  return (await riotGet(REGIONAL[region] || 'europe', `/lol/match/v5/matches/by-puuid/${enc(puuid)}/ids?${q}`, kind)) || [];
}
const matchById = (region, matchId, kind) => riotGet(REGIONAL[region] || 'europe', `/lol/match/v5/matches/${enc(matchId)}`, kind);

// Ověření Riot ID při přidání účtu – chyby API přidání účtu nezablokují
async function lookupRiotId(gameName, tagLine) {
  if (!config.riotApiKey) return { skipped: true };
  try {
    const a = await accountByRiotId(gameName, tagLine);
    return a || { notFound: true }; // { puuid, gameName, tagLine }
  } catch (e) {
    console.warn('[riot] ověření přeskočeno:', e.message);
    return { skipped: true };
  }
}

module.exports = {
  PLATFORM, REGIONAL, RiotError, accountByRiotId, leagueEntries, matchIds, matchById, lookupRiotId, headroom,
};
