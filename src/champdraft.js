// Draft championů na webu – turnajový draft jako v klientu (tournament draft):
// 6 banů, 6 picků, 4 bany, 4 picky, strany se střídají. Za celý tým banuje a vybírá kapitán.
// Jedna hra, bez fearless. Stav je v matches.champ_draft_json, takže přežije restart serveru.
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const cdragon = require('./cdragon');

const B = 'BLUE';
const R = 'RED';
const STEPS = [
  ['ban', B], ['ban', R], ['ban', B], ['ban', R], ['ban', B], ['ban', R],
  ['pick', B], ['pick', R], ['pick', R], ['pick', B], ['pick', B], ['pick', R],
  ['ban', R], ['ban', B], ['ban', R], ['ban', B],
  ['pick', R], ['pick', B], ['pick', B], ['pick', R],
];
const FIRST_EXTRA = 10;            // s navíc na první ban, než se všichni načtou ze draftu hráčů
const ROLES = config.roles;

let io = null;
let CH = [];                       // [{ id, alias, name }]
const live = new Map();            // matchId → { st, timer, botTimer }

const userErr = (msg) => Object.assign(new Error(msg), { status: 400 });
const isBot = (id) => String(id || '').startsWith('bot-');
const ms = () => config.timers.champPick * 1000;

function init(_io) {
  io = _io;
  loadChamps().catch(() => {});
}

async function loadChamps() {
  const list = await cdragon.champions();
  if (list.length) CH = list;
  return CH;
}

const persist = (matchId, st) => db.prepare('UPDATE matches SET champ_draft_json = ? WHERE id = ?').run(JSON.stringify(st), matchId);
const matchStatus = (matchId) => db.prepare('SELECT status FROM matches WHERE id = ?').pluck().get(matchId);

function taken(st) {
  const s = new Set();
  for (const side of [B, R]) {
    for (const c of st.bans[side]) if (c) s.add(c);
    for (const c of Object.values(st.picks[side])) if (c) s.add(c);
  }
  return s;
}
const available = (st) => { const t = taken(st); return CH.filter((c) => !t.has(c.alias)); };
const firstEmpty = (st, side) => ROLES.find((r) => !st.picks[side][r]) || null;
const turnOf = (st) => (st.step < STEPS.length ? { type: STEPS[st.step][0], side: STEPS[st.step][1] } : null);

// Stav pro web: všichni (i diváci) vidí totéž, včetně toho, na kterém championovi kapitán právě drží kurzor
function publicState(matchId, st) {
  if (!st) return null;
  const turn = turnOf(st);
  return {
    matchId: Number(matchId), order: STEPS, step: st.step, done: !turn, turn,
    deadline: turn ? st.deadline : null, duration: turn ? st.duration : null,
    hover: turn ? st.hover : null, target: turn?.type === 'pick' ? st.target : null,
    bans: st.bans, picks: st.picks, captains: st.captains, serverNow: Date.now(),
  };
}

// Stav zápasu (běžící z paměti, jinak z DB); null = zápas draft championů nemá (starší zápasy)
function state(matchId, m) {
  const id = Number(matchId);
  if (live.has(id)) return publicState(id, live.get(id).st);
  const json = m ? m.champ_draft_json : db.prepare('SELECT champ_draft_json FROM matches WHERE id = ?').pluck().get(id);
  return json ? publicState(id, JSON.parse(json)) : null;
}

// Hotovo = výsledek se smí nahrát (zápas bez draftu championů je taky „hotový“)
function isDone(matchId) {
  const s = state(matchId);
  return !s || s.done;
}

// Pick championa podle draftu pro každého hráče: { BLUE: { TOP: 'Ahri', … }, RED: {…} }
function picksOf(matchId) {
  return state(matchId)?.picks || null;
}

function emit(matchId, st) {
  const payload = publicState(matchId, st);
  io?.to(`match:${matchId}`).emit('champ_state', payload);
  // kapitánům i mimo stránku zápasu, aby věděli, že jsou na řadě
  for (const uid of new Set(Object.values(st.captains))) if (!isBot(uid)) io?.to(`user:${uid}`).emit('champ_state', payload);
}

// Spustí draft championů pro nový zápas. Bez seznamu championů (CommunityDragon nedostupný) se draft nespustí
// a hráči si championy vyberou v klientu jako dřív.
async function start(matchId) {
  matchId = Number(matchId);
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!m || m.champ_draft_json || live.has(matchId)) return;
  try { await loadChamps(); } catch (e) { console.warn(`[champdraft] ${e.message}`); }
  if (!CH.length) { console.warn(`[champdraft] zápas #${matchId}: chybí seznam championů, draft na webu se nespustí`); return; }
  if (matchStatus(matchId) !== 'in_progress') return;
  const st = {
    step: 0, deadline: 0, duration: 0, hover: null, target: null,
    bans: { [B]: [], [R]: [] }, picks: { [B]: {}, [R]: {} },
    captains: { [B]: m.blue_captain, [R]: m.red_captain }, history: [], startedAt: Date.now(),
  };
  live.set(matchId, { st, timer: null, botTimer: null });
  arm(matchId, ms() + FIRST_EXTRA * 1000);
}

// Po restartu serveru: rozdělané drafty pokračují, aktuální krok dostane nový celý čas
function resume() {
  const rows = db.prepare(`SELECT id, champ_draft_json FROM matches WHERE status = 'in_progress' AND champ_draft_json IS NOT NULL`).all();
  for (const r of rows) {
    const st = JSON.parse(r.champ_draft_json);
    if (st.step >= STEPS.length || live.has(r.id)) continue;
    live.set(r.id, { st, timer: null, botTimer: null });
    arm(r.id, ms());
  }
  if (rows.length) loadChamps().catch(() => {});
}

function stop(matchId) {
  const d = live.get(Number(matchId));
  if (!d) return;
  clearTimeout(d.timer); clearTimeout(d.botTimer);
  live.delete(Number(matchId));
}

// Nastaví časovač pro aktuální krok
function arm(matchId, duration) {
  const d = live.get(matchId);
  const { st } = d;
  const turn = turnOf(st);
  st.hover = null;
  st.duration = duration;
  st.deadline = Date.now() + duration;
  st.target = turn.type === 'pick' ? firstEmpty(st, turn.side) : null;
  persist(matchId, st);
  emit(matchId, st);
  clearTimeout(d.timer); clearTimeout(d.botTimer);
  d.timer = setTimeout(() => timeout(matchId, st.step), duration + 300);
  if (isBot(st.captains[turn.side])) {
    d.botTimer = setTimeout(() => botMove(matchId, st.step), 1200 + crypto.randomInt(1500));
  }
}

// Zápas mezitím zrušen nebo smazán → draft končí
function alive(matchId) {
  if (matchStatus(matchId) === 'in_progress') return live.get(matchId);
  stop(matchId);
  return null;
}

function randomChamp(st) {
  const list = available(st);
  return list.length ? list[crypto.randomInt(list.length)].alias : null;
}

// Uplynul čas: ban bez championa = žádný ban, pick bez championa = náhodný champion
function timeout(matchId, step) {
  const d = alive(matchId);
  if (!d || d.st.step !== step) return;
  const { st } = d;
  const turn = turnOf(st);
  const champ = st.hover || (turn.type === 'pick' ? randomChamp(st) : null);
  commit(matchId, champ, true);
}

function botMove(matchId, step) {
  const d = alive(matchId);
  if (!d || d.st.step !== step) return;
  commit(matchId, randomChamp(d.st), false);
}

// Zamkne championa v aktuálním kroku a posune draft dál
function commit(matchId, champ, auto) {
  const d = live.get(matchId);
  const { st } = d;
  const turn = turnOf(st);
  if (turn.type === 'ban') st.bans[turn.side].push(champ || null);
  else {
    const role = st.target && !st.picks[turn.side][st.target] ? st.target : firstEmpty(st, turn.side);
    st.picks[turn.side][role] = champ || null;
  }
  st.history.push({ type: turn.type, side: turn.side, champ: champ || null, auto: !!auto, at: Date.now() });
  st.step++;
  if (st.step < STEPS.length) { arm(matchId, ms()); return; }
  finish(matchId);
}

function finish(matchId) {
  const d = live.get(matchId);
  const { st } = d;
  clearTimeout(d.timer); clearTimeout(d.botTimer);
  st.hover = null; st.target = null; st.finishedAt = Date.now();
  persist(matchId, st);
  live.delete(matchId);
  emit(matchId, st);
  require('./game').emitMatchUpdate(matchId);
}

const champByAlias = (alias) => CH.find((c) => c.alias === alias);

// Akce kapitána: hover (ukáže championa), target (komu je pick), lock (zamknout), swap (prohodit picky dvou rolí)
function action(userId, matchId, a = {}) {
  matchId = Number(matchId);
  const d = live.get(matchId);
  if (!d) throw userErr(state(matchId)?.done ? 'Draft championů už skončil.' : 'Draft championů neběží.');
  if (!alive(matchId)) throw userErr('Zápas už neběží.');
  const { st } = d;
  const mySide = st.captains[B] === userId ? B : st.captains[R] === userId ? R : null;
  if (!mySide) throw userErr('Championy draftuje jen kapitán týmu.');
  const turn = turnOf(st);

  if (a.type === 'swap') {
    const [x, y] = [a.a, a.b];
    if (!ROLES.includes(x) || !ROLES.includes(y) || x === y) throw userErr('Neplatná výměna.');
    const p = st.picks[mySide];
    if (!p[x] && !p[y]) throw userErr('Není co prohodit.');
    [p[x], p[y]] = [p[y], p[x]];
    for (const r of [x, y]) if (!p[r]) delete p[r];
    if (turn.type === 'pick' && turn.side === mySide && p[st.target]) st.target = firstEmpty(st, mySide);
    persist(matchId, st); emit(matchId, st);
    return { ok: true };
  }

  if (turn.side !== mySide) throw userErr('Teď je na řadě soupeř.');

  if (a.type === 'target') {
    if (turn.type !== 'pick') throw userErr('Teď se banuje.');
    if (!ROLES.includes(a.role) || st.picks[mySide][a.role]) throw userErr('Tahle role už championa má.');
    st.target = a.role;
    persist(matchId, st); emit(matchId, st);
    return { ok: true };
  }

  if (a.type === 'hover' || a.type === 'lock') {
    let champ = a.champ ?? st.hover;
    if (a.type === 'hover' && a.champ == null) { st.hover = null; emit(matchId, st); return { ok: true }; }
    if (!champ) throw userErr(turn.type === 'ban' ? 'Vyber championa k banu.' : 'Vyber championa.');
    if (!champByAlias(champ)) throw userErr('Neznámý champion.');
    if (taken(st).has(champ)) throw userErr(`${champByAlias(champ).name} už je zabanovaný nebo vybraný.`);
    if (a.type === 'hover') {
      st.hover = champ;
      emit(matchId, st);                 // hover se neukládá, po restartu se vybírá znovu
      return { ok: true };
    }
    commit(matchId, champ, false);
    return { ok: true };
  }
  throw userErr('Neznámá akce.');
}

module.exports = { init, start, resume, stop, state, isDone, picksOf, action, STEPS };
