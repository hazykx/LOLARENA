// Hodnocení výkonu 0–10 a bonus ela za výkon.
// Každý hráč se porovná se svým protějškem na stejné roli v soupeřově týmu (top s topem…), takže se
// support nikdy nesrovnává s ADC. 5 = stejně dobrý jako soupeř, 10 = ho úplně převálcoval.
// Bonus ela je přerozdělení uvnitř týmu (součet týmu se nemění): kdo hrál líp než průměr týmu, dostane víc.
const config = require('./config');

// Co se na roli sleduje a jakou vahou (součet 1). deaths = méně je lépe.
const WEIGHTS = {
  TOP: { damage: 0.3, cs: 0.25, deaths: 0.25, kp: 0.2 },
  JUNGLE: { kp: 0.35, deaths: 0.25, vision: 0.2, damage: 0.2 },
  MID: { damage: 0.35, kp: 0.25, cs: 0.2, deaths: 0.2 },
  ADC: { damage: 0.35, cs: 0.25, deaths: 0.25, kp: 0.15 },
  SUPPORT: { kp: 0.35, vision: 0.35, deaths: 0.3 },
};

const hasStats = (p) => p && p.kills != null && p.deaths != null && p.damage != null;

// Relativní rozdíl -1..1 (a lepší než b → kladné)
function rel(a, b, lowerIsBetter = false) {
  const m = Math.max(a, b);
  if (!m) return 0;
  return (lowerIsBetter ? b - a : a - b) / m;
}

// players: [{ user_id, team, role, kills, deaths, assists, cs, damage, vision }]
// Vrátí Map user_id → skóre 0–10 (1 desetinné místo), nebo null když chybí statistiky.
function scores(players) {
  if (players.length !== 10 || !players.every(hasStats)) return null;
  const teamKills = { BLUE: 0, RED: 0 };
  for (const p of players) teamKills[p.team] += p.kills || 0;
  const metric = (p) => ({
    damage: p.damage || 0,
    cs: p.cs || 0,
    deaths: p.deaths || 0,
    vision: p.vision || 0,
    kp: teamKills[p.team] ? ((p.kills || 0) + (p.assists || 0)) / teamKills[p.team] : 0,
  });
  const out = new Map();
  for (const p of players) {
    const opp = players.find((o) => o.team !== p.team && o.role === p.role);
    if (!opp) return null;
    const a = metric(p);
    const b = metric(opp);
    const w = WEIGHTS[p.role] || WEIGHTS.MID;
    let raw = 0;
    for (const [k, wt] of Object.entries(w)) raw += wt * rel(a[k], b[k], k === 'deaths');
    out.set(p.user_id, Math.round((5 + 5 * raw) * 10) / 10);
  }
  return out;
}

// Bonus ela pro hráče jednoho týmu: (skóre − průměr týmu) × váha, nejvýš ±cap, součet týmu 0.
function teamBonuses(teamScores) {
  const { perfWeight: weight, perfCap: cap } = config.elo;
  const ids = [...teamScores.keys()];
  const mean = ids.reduce((s, id) => s + teamScores.get(id), 0) / ids.length;
  const clamp = (x) => Math.max(-cap, Math.min(cap, x));
  let raw = ids.map((id) => clamp((teamScores.get(id) - mean) * weight));
  const shift = raw.reduce((s, x) => s + x, 0) / raw.length;   // po oříznutí znovu vycentrovat
  raw = raw.map((x) => clamp(x - shift));
  // zaokrouhlení metodou největšího zbytku, aby součet zůstal 0
  const base = raw.map((x) => Math.floor(x));
  let rest = -base.reduce((s, x) => s + x, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((p, q) => q[0] - p[0]);
  for (const [, i] of order) { if (rest <= 0) break; base[i]++; rest--; }
  return new Map(ids.map((id, i) => [id, clamp(base[i])]));
}

// Pro celý zápas: Map user_id → { score, bonus }, nebo null bez statistik
function matchPerf(players) {
  const sc = scores(players);
  if (!sc) return null;
  const out = new Map();
  for (const team of ['BLUE', 'RED']) {
    const ts = new Map(players.filter((p) => p.team === team).map((p) => [p.user_id, sc.get(p.user_id)]));
    for (const [id, bonus] of teamBonuses(ts)) out.set(id, { score: ts.get(id), bonus });
  }
  return out;
}

module.exports = { scores, matchPerf, WEIGHTS };
