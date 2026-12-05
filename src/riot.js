// Riot API (když je nastaven RIOT_API_KEY): ověření Riot ID a ranky hráčů.
const config = require('./config');

// Region účtu → platforma pro League-v4
const PLATFORM = {
  EUNE: 'eun1', EUW: 'euw1', NA: 'na1', KR: 'kr', TR: 'tr1', RU: 'ru',
  BR: 'br1', LAN: 'la1', LAS: 'la2', OCE: 'oc1', JP: 'jp1',
};
// RIOT_API_BASE jen pro testy (napodobené API), jinak oficiální adresy
const host = (h) => (process.env.RIOT_API_BASE ? `${process.env.RIOT_API_BASE}/${h}` : `https://${h}.api.riotgames.com`);
const enc = encodeURIComponent;

class RiotError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function riotGet(h, path) {
  const r = await fetch(host(h) + path, {
    headers: { 'X-Riot-Token': config.riotApiKey },
    signal: AbortSignal.timeout(8000),
  });
  if (r.status === 404) return null;
  if (r.status === 401 || r.status === 403) throw new RiotError(r.status, 'Riot API klíč je neplatný nebo vypršel.');
  if (r.status === 429) throw new RiotError(429, 'Riot API: překročen limit požadavků.');
  if (!r.ok) throw new RiotError(r.status, `Riot API vrátilo ${r.status}.`);
  return r.json();
}

// Account-v1 jde dotazovat přes kterýkoli regionální cluster, používáme europe
const accountByRiotId = (gameName, tagLine) => riotGet('europe', `/riot/account/v1/accounts/by-riot-id/${enc(gameName)}/${enc(tagLine)}`);

async function leagueEntries(region, puuid) {
  const platform = PLATFORM[region];
  if (!platform) throw new RiotError(400, `Neznámý region ${region}.`);
  return (await riotGet(platform, `/lol/league/v4/entries/by-puuid/${enc(puuid)}`)) || [];
}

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

module.exports = { PLATFORM, RiotError, accountByRiotId, leagueEntries, lookupRiotId };
