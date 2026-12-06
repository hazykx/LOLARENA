// Draft championů na webu – turnajový draft jako v klientu (tournament draft).
// Fáze: ready (oba kapitáni potvrdí připravenost) → draft (6 banů, 6 picků, 4 bany, 4 picky, strany se střídají)
// → roles (každý kapitán rozdělí svých 5 championů do rolí; soupeř to nevidí) → done (role se ukážou všem).
// Za celý tým banuje a vybírá kapitán. Jedna hra, bez fearless. Stav je v matches.champ_draft_json, přežije restart.
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const cdragon = require('./cdragon');

const B = 'BLUE';
const R = 'RED';
const SIDES = [B, R];
const STEPS = [
  ['ban', B], ['ban', R], ['ban', B], ['ban', R], ['ban', B], ['ban', R],
  ['pick', B], ['pick', R], ['pick', R], ['pick', B], ['pick', B], ['pick', R],
  ['ban', R], ['ban', B], ['ban', R], ['ban', B],
  ['pick', R], ['pick', B], ['pick', B], ['pick', R],
];
const ROLES = config.roles;

let io = null;
let CH = [];                       // [{ id, alias, name }]
const live = new Map();            // matchId → { st, timer, botTimer, voiceTimer }

const userErr = (msg) => Object.assign(new Error(msg), { status: 400 });
const isBot = (id) => String(id || '').startsWith('bot-');
const stepMs = () => config.timers.champPick * 1000;
const rolesMs = () => config.timers.champRoles * 1000;
const voiceMs = () => config.timers.voiceJoin * 1000;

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

// Stav z první verze (picky rovnou podle rolí, bez fáze ready/roles) převedeme na nový tvar
function normalize(st) {
  if (st.phase) return st;
  const oldMap = st.picks || { [B]: {}, [R]: {} };
  st.picks = { [B]: Object.values(oldMap[B] || {}).filter(Boolean), [R]: Object.values(oldMap[R] || {}).filter(Boolean) };
  st.roles = { [B]: { ...oldMap[B] }, [R]: { ...oldMap[R] } };
  st.ready = { [B]: true, [R]: true };
  st.phase = st.step >= STEPS.length ? 'done' : 'draft';
  st.submitted = { [B]: st.phase === 'done', [R]: st.phase === 'done' };
  delete st.target;
  return st;
}

function taken(st) {
  const s = new Set();
  for (const side of SIDES) {
    for (const c of st.bans[side]) if (c) s.add(c);
    for (const c of st.picks[side]) if (c) s.add(c);
  }
  return s;
}
const available = (st) => { const t = taken(st); return CH.filter((c) => !t.has(c.alias)); };
const turnOf = (st) => (st.phase === 'draft' && st.step < STEPS.length ? { type: STEPS[st.step][0], side: STEPS[st.step][1] } : null);
const sideOf = (st, userId) => (st.captains[B] === userId ? B : st.captains[R] === userId ? R : null);

// Co vidí web. Rozdělení do rolí vidí před koncem jen kapitán té strany (viewerSide), ostatní až po potvrzení obou.
function publicState(matchId, st, viewerSide) {
  if (!st) return null;
  const turn = turnOf(st);
  const timed = st.phase === 'draft' || st.phase === 'roles';
  const done = st.phase === 'done';
  return {
    matchId: Number(matchId), order: STEPS, phase: st.phase, step: st.step, done, turn,
    ready: st.ready, submitted: st.submitted,
    voice: st.voiceReq && st.phase === 'ready'
      ? { deadline: st.voiceReq.deadline, present: st.voiceReq.present, joined: st.voiceReq.joined, allJoined: !!st.voiceReq.allJoined } : null,
    voicePending: st.phase === 'ready' && voiceWaiting.has(Number(matchId)),
    deadline: timed ? st.deadline : null, duration: timed ? st.duration : null,
    hover: turn ? st.hover : null,
    bans: st.bans, picks: st.picks,
    roles: done ? st.roles : viewerSide ? { [viewerSide]: st.roles[viewerSide] } : {},
    captains: st.captains, serverNow: Date.now(),
  };
}

function rawState(matchId, m) {
  const id = Number(matchId);
  if (live.has(id)) return live.get(id).st;
  const json = m ? m.champ_draft_json : db.prepare('SELECT champ_draft_json FROM matches WHERE id = ?').pluck().get(id);
  return json ? normalize(JSON.parse(json)) : null;
}

// Stav pro diváka / hráče (viewerId = přihlášený uživatel); null = zápas draft championů nemá (starší zápasy)
function state(matchId, m, viewerId) {
  const st = rawState(matchId, m);
  if (!st) return null;
  return publicState(matchId, st, viewerId ? sideOf(st, viewerId) : null);
}

// Hotovo = výsledek se smí nahrát (zápas bez draftu championů je taky „hotový“)
function isDone(matchId) {
  const st = rawState(matchId);
  return !st || st.phase === 'done';
}

// Championi podle rolí po dokončení draftu: { BLUE: { TOP: 'Ahri', … }, RED: {…} }, jinak null
function picksOf(matchId) {
  const st = rawState(matchId);
  return st?.phase === 'done' ? st.roles : null;
}

// Kapitánům posíláme stav s jejich rozdělením rolí, všem ostatním v místnosti zápasu bez něj
function emit(matchId, st) {
  const caps = SIDES.map((s) => st.captains[s]).filter((u) => u && !isBot(u));
  io?.to(`match:${matchId}`).except(caps.map((u) => `user:${u}`)).emit('champ_state', publicState(matchId, st, null));
  for (const side of SIDES) {
    const u = st.captains[side];
    if (u && !isBot(u)) io?.to(`user:${u}`).emit('champ_state', publicState(matchId, st, side));
  }
}

const save = (matchId, st) => { persist(matchId, st); emit(matchId, st); };

// Nový zápas: draft čeká, až oba kapitáni dají Připraven. Bez seznamu championů (CommunityDragon nedostupný)
// se draft nespustí a hráči si championy vyberou v klientu jako dřív.
async function start(matchId) {
  matchId = Number(matchId);
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!m || m.champ_draft_json || live.has(matchId)) return;
  try { await loadChamps(); } catch (e) { console.warn(`[champdraft] ${e.message}`); }
  if (!CH.length) { console.warn(`[champdraft] zápas #${matchId}: chybí seznam championů, draft na webu se nespustí`); return; }
  if (matchStatus(matchId) !== 'in_progress') return;
  const st = {
    phase: 'ready', ready: { [B]: false, [R]: false }, step: 0, deadline: 0, duration: 0, hover: null,
    bans: { [B]: [], [R]: [] }, picks: { [B]: [], [R]: [] }, roles: { [B]: {}, [R]: {} }, submitted: { [B]: false, [R]: false },
    captains: { [B]: m.blue_captain, [R]: m.red_captain }, history: [], createdAt: Date.now(),
  };
  live.set(matchId, { st, timer: null, botTimer: null, voiceTimer: null });
  const vj = db.prepare('SELECT voice_json FROM matches WHERE id = ?').pluck().get(matchId);
  if (vj) setVoice(matchId, JSON.parse(vj));   // roomky se založily dřív než draft
  else save(matchId, st);
  botReady(matchId);
}

// ─────────── voice: před draftem musí být celé týmy ve svých voice roomkách ───────────
// Do VOICE_JOIN_SECONDS (5 min) od založení roomek se musí každý hráč aspoň jednou připojit, jinak se zápas zruší
// a kdo se připojil, vrací se do fronty. Kapitán dá Připraven, až je celý jeho tým právě ve voice. Boti se počítají jako připojení.
const teamRows = (matchId) => db.prepare('SELECT user_id, team, role FROM match_players WHERE match_id = ?').all(matchId);
const username = (id) => db.prepare('SELECT username FROM users WHERE id = ?').pluck().get(id) || id;

// Mezi založením zápasu a vytvořením roomek (pár sekund) ještě nejde dát Připraven
const voiceWaiting = new Set();
function expectVoice(matchId, on = true) {
  matchId = Number(matchId);
  if (on && config.discord.requireVoice) { voiceWaiting.add(matchId); setTimeout(() => expectVoice(matchId, false), 60 * 1000).unref?.(); return; }
  if (!voiceWaiting.delete(matchId)) return;
  if (live.has(matchId)) { emit(matchId, live.get(matchId).st); botReady(matchId); }
}

function voiceMissing(matchId, st, side) {
  if (!st.voiceReq) return [];
  return teamRows(matchId).filter((p) => p.team === side && !isBot(p.user_id) && !st.voiceReq.present[side].includes(p.user_id))
    .map((p) => p.user_id);
}

// Bot založil roomky: { BLUE: { channelId }, RED: { channelId } }
function setVoice(matchId, voice) {
  matchId = Number(matchId);
  const d = live.get(matchId);
  if (!config.discord.requireVoice || !d || d.st.phase !== 'ready' || d.st.voiceReq || !voice?.BLUE?.channelId || !voice?.RED?.channelId) return;
  d.st.voiceReq = {
    channels: { [B]: voice.BLUE.channelId, [R]: voice.RED.channelId },
    deadline: Date.now() + voiceMs(), present: { [B]: [], [R]: [] }, joined: [],
  };
  voiceWaiting.delete(matchId);
  for (const s of SIDES) if (voiceMissing(matchId, d.st, s).length) d.st.ready[s] = false;   // Připraven dané před založením roomek neplatí
  armVoice(matchId);
  save(matchId, d.st);
  botReady(matchId);
}

function armVoice(matchId, minMs = 0) {
  const d = live.get(matchId);
  const vr = d?.st.voiceReq;
  if (!vr || vr.allJoined) return;
  vr.deadline = Math.max(vr.deadline, Date.now() + minMs);
  clearTimeout(d.voiceTimer);
  d.voiceTimer = setTimeout(() => voiceTimeout(matchId), vr.deadline - Date.now() + 300);
}

// Roomky sledovaných zápasů: channelId → { matchId, side } (pro bota)
function voiceChannels() {
  const out = new Map();
  for (const [matchId, d] of live) {
    const vr = d.st.voiceReq;
    if (d.st.phase === 'ready' && vr) for (const s of SIDES) out.set(vr.channels[s], { matchId, side: s });
  }
  return out;
}

// Kdo je právě v roomce týmu (Discord ID)
function voiceUpdate(matchId, side, userIds) {
  const d = live.get(Number(matchId));
  const vr = d?.st.voiceReq;
  if (!vr || d.st.phase !== 'ready') return;
  const team = new Set(teamRows(matchId).filter((p) => p.team === side).map((p) => p.user_id));
  const present = userIds.filter((id) => team.has(id));
  if (JSON.stringify(present) === JSON.stringify(vr.present[side])) return;
  vr.present[side] = present;
  for (const id of present) if (!vr.joined.includes(id)) vr.joined.push(id);
  if (d.st.ready[side] && voiceMissing(matchId, d.st, side).length) d.st.ready[side] = false;   // někdo odešel
  const everyone = teamRows(matchId).every((p) => isBot(p.user_id) || vr.joined.includes(p.user_id));
  if (everyone && !vr.allJoined) { vr.allJoined = true; clearTimeout(d.voiceTimer); }          // zrušení už nehrozí
  save(Number(matchId), d.st);
  botReady(Number(matchId));
}

// Uplynulo 5 minut: kdo se vůbec nepřipojil, kvůli tomu se zápas zruší
function voiceTimeout(matchId) {
  const d = alive(matchId);
  if (!d || d.st.phase !== 'ready' || !d.st.voiceReq) return;
  const vr = d.st.voiceReq;
  const players = teamRows(matchId);
  const missing = players.filter((p) => !isBot(p.user_id) && !vr.joined.includes(p.user_id));
  if (!missing.length) { vr.allJoined = true; save(matchId, d.st); return; }
  const names = missing.map((p) => username(p.user_id));
  const min = Math.round(voiceMs() / 60000);
  const limit = voiceMs() < 60000 ? `${voiceMs() / 1000} s` : `${min} ${min === 1 ? 'minuty' : 'minut'}`;
  const reason = `${names.join(', ')} ${missing.length === 1 ? 'se nepřipojil' : 'se nepřipojili'} do voice do ${limit}.`;
  stop(matchId);
  d.st.phase = 'cancelled';
  persist(matchId, d.st);
  const back = players.filter((p) => isBot(p.user_id) || vr.joined.includes(p.user_id));
  require('./results').autoCancel(matchId, reason, back.map((p) => p.user_id), missing.map((p) => p.user_id));
}

// Po restartu serveru: rozdělané drafty pokračují, běžící krok dostane nový celý čas
function resume() {
  const rows = db.prepare(`SELECT id, champ_draft_json FROM matches WHERE status = 'in_progress' AND champ_draft_json IS NOT NULL`).all();
  let any = false;
  for (const r of rows) {
    const st = normalize(JSON.parse(r.champ_draft_json));
    if (st.phase === 'done' || live.has(r.id)) continue;
    any = true;
    live.set(r.id, { st, timer: null, botTimer: null });
    if (st.phase === 'ready') { armVoice(r.id, 60 * 1000); botReady(r.id); }
    else if (st.phase === 'draft') armStep(r.id, stepMs());
    else armRoles(r.id, rolesMs());
  }
  if (any) loadChamps().catch(() => {});
}

function stop(matchId) {
  const d = live.get(Number(matchId));
  if (!d) return;
  clearTimeout(d.timer); clearTimeout(d.botTimer); clearTimeout(d.voiceTimer);
  live.delete(Number(matchId));
}

// Zápas mezitím zrušen nebo smazán → draft končí
function alive(matchId) {
  if (matchStatus(matchId) === 'in_progress') return live.get(matchId);
  stop(matchId);
  return null;
}

const botDelay = () => 1200 + crypto.randomInt(1500);

// ─────────── fáze ready ───────────
function botReady(matchId) {
  const d = live.get(matchId);
  if (!SIDES.some((s) => isBot(d.st.captains[s]) && !d.st.ready[s])) return;
  clearTimeout(d.botTimer);
  d.botTimer = setTimeout(() => {
    const dd = alive(matchId);
    if (!dd || dd.st.phase !== 'ready') return;
    if (voiceWaiting.has(matchId)) return;
    for (const s of SIDES) if (isBot(dd.st.captains[s]) && !voiceMissing(matchId, dd.st, s).length) dd.st.ready[s] = true;
    if (SIDES.every((s) => dd.st.ready[s])) beginDraft(matchId);
    else save(matchId, dd.st);
  }, botDelay());
}

function beginDraft(matchId) {
  const d = live.get(matchId);
  clearTimeout(d.voiceTimer);
  const { st } = d;
  st.phase = 'draft';
  st.step = 0;
  st.startedAt = Date.now();
  armStep(matchId, stepMs());
}

// ─────────── fáze draft (bany a picky) ───────────
function armStep(matchId, duration) {
  const d = live.get(matchId);
  const { st } = d;
  const turn = turnOf(st);
  st.hover = null;
  st.duration = duration;
  st.deadline = Date.now() + duration;
  save(matchId, st);
  clearTimeout(d.timer); clearTimeout(d.botTimer);
  d.timer = setTimeout(() => stepTimeout(matchId, st.step), duration + 300);
  if (isBot(st.captains[turn.side])) d.botTimer = setTimeout(() => botMove(matchId, st.step), botDelay());
}

function randomChamp(st) {
  const list = available(st);
  return list.length ? list[crypto.randomInt(list.length)].alias : null;
}

// Uplynul čas: ban bez championa = žádný ban, pick bez championa = náhodný champion
function stepTimeout(matchId, step) {
  const d = alive(matchId);
  if (!d || d.st.phase !== 'draft' || d.st.step !== step) return;
  const turn = turnOf(d.st);
  commit(matchId, d.st.hover || (turn.type === 'pick' ? randomChamp(d.st) : null), true);
}

function botMove(matchId, step) {
  const d = alive(matchId);
  if (!d || d.st.phase !== 'draft' || d.st.step !== step) return;
  commit(matchId, randomChamp(d.st), false);
}

function commit(matchId, champ, auto) {
  const { st } = live.get(matchId);
  const turn = turnOf(st);
  if (turn.type === 'ban') st.bans[turn.side].push(champ || null);
  else st.picks[turn.side].push(champ || null);
  st.history.push({ type: turn.type, side: turn.side, champ: champ || null, auto: !!auto, at: Date.now() });
  st.step++;
  if (st.step < STEPS.length) { armStep(matchId, stepMs()); return; }
  st.phase = 'roles';
  st.hover = null;
  armRoles(matchId, rolesMs());
}

// ─────────── fáze roles (kapitáni rozdělí championy hráčům) ───────────
function armRoles(matchId, duration) {
  const d = live.get(matchId);
  const { st } = d;
  st.duration = duration;
  st.deadline = Date.now() + duration;
  save(matchId, st);
  clearTimeout(d.timer); clearTimeout(d.botTimer);
  d.timer = setTimeout(() => rolesTimeout(matchId), duration + 300);
  if (SIDES.some((s) => isBot(st.captains[s]) && !st.submitted[s])) {
    d.botTimer = setTimeout(() => {
      const dd = alive(matchId);
      if (!dd || dd.st.phase !== 'roles') return;
      for (const s of SIDES) if (isBot(dd.st.captains[s])) { fillRoles(dd.st, s); dd.st.submitted[s] = true; }
      afterSubmit(matchId);
    }, botDelay());
  }
}

// Doplní nerozdělené championy do volných rolí v pořadí picků
function fillRoles(st, side) {
  const roles = st.roles[side];
  const used = new Set(Object.values(roles));
  const rest = st.picks[side].filter((c) => c && !used.has(c));
  for (const r of ROLES) if (!roles[r] && rest.length) roles[r] = rest.shift();
}

// Čas vypršel: kdo neodeslal, tomu se odešle jeho rozdělení doplněné o zbytek v pořadí picků
function rolesTimeout(matchId) {
  const d = alive(matchId);
  if (!d || d.st.phase !== 'roles') return;
  for (const s of SIDES) if (!d.st.submitted[s]) { fillRoles(d.st, s); d.st.submitted[s] = true; d.st.history.push({ type: 'roles', side: s, auto: true, at: Date.now() }); }
  afterSubmit(matchId);
}

function afterSubmit(matchId) {
  const { st } = live.get(matchId);
  if (SIDES.every((s) => st.submitted[s])) finish(matchId);
  else save(matchId, st);
}

function finish(matchId) {
  const d = live.get(matchId);
  const { st } = d;
  clearTimeout(d.timer); clearTimeout(d.botTimer);
  st.phase = 'done'; st.hover = null; st.finishedAt = Date.now();
  persist(matchId, st);
  live.delete(matchId);
  emit(matchId, st);
  require('./game').emitMatchUpdate(matchId);
}

const champByAlias = (alias) => CH.find((c) => c.alias === alias);

// Akce kapitána podle fáze:
//   ready  { type: 'ready', value }
//   draft  { type: 'hover' | 'lock', champ }
//   roles  { type: 'assign', role, champ } (champ null = uvolnit), { type: 'submit' }, { type: 'unsubmit' }
function action(userId, matchId, a = {}) {
  matchId = Number(matchId);
  const d = live.get(matchId);
  if (!d) throw userErr(rawState(matchId)?.phase === 'done' ? 'Draft championů už skončil.' : 'Draft championů neběží.');
  if (!alive(matchId)) throw userErr('Zápas už neběží.');
  const { st } = d;
  const mySide = sideOf(st, userId);
  if (!mySide) throw userErr('Championy draftuje jen kapitán týmu.');

  if (a.type === 'ready') {
    if (st.phase !== 'ready') throw userErr('Draft už začal.');
    if (a.value !== false) {
      if (voiceWaiting.has(matchId)) throw userErr('Ještě se zakládají voice roomky, zkus to za pár sekund.');
      const missing = voiceMissing(matchId, st, mySide);
      if (missing.length) throw userErr(`Nejdřív musí být celý tým ve voice. Chybí: ${missing.map(username).join(', ')}.`);
    }
    st.ready[mySide] = a.value !== false;
    if (SIDES.every((s) => st.ready[s])) beginDraft(matchId);
    else save(matchId, st);
    return { ok: true };
  }

  if (a.type === 'hover' || a.type === 'lock') {
    if (st.phase !== 'draft') throw userErr(st.phase === 'ready' ? 'Draft ještě nezačal.' : 'Bany a picky už skončily.');
    const turn = turnOf(st);
    if (turn.side !== mySide) throw userErr('Teď je na řadě soupeř.');
    if (a.type === 'hover' && a.champ == null) { st.hover = null; emit(matchId, st); return { ok: true }; }
    const champ = a.champ ?? st.hover;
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

  if (['assign', 'submit', 'unsubmit'].includes(a.type)) {
    if (st.phase !== 'roles') throw userErr('Role se rozdělují až po posledním picku.');
    const roles = st.roles[mySide];
    if (a.type === 'unsubmit') { st.submitted[mySide] = false; save(matchId, st); return { ok: true }; }
    if (st.submitted[mySide]) throw userErr('Role už jsi odeslal. Pro změnu klikni na Změnit.');
    if (a.type === 'assign') {
      if (!ROLES.includes(a.role)) throw userErr('Neznámá role.');
      if (a.champ == null) { delete roles[a.role]; save(matchId, st); return { ok: true }; }
      if (!st.picks[mySide].includes(a.champ)) throw userErr('Tohoto championa tvůj tým nevybral.');
      const prev = roles[a.role];
      const other = ROLES.find((r) => r !== a.role && roles[r] === a.champ);
      roles[a.role] = a.champ;
      if (other) { if (prev) roles[other] = prev; else delete roles[other]; }   // champion už měl jinou roli → prohodit
      save(matchId, st);
      return { ok: true };
    }
    // submit
    const assigned = ROLES.map((r) => roles[r]);
    const picks = st.picks[mySide].filter(Boolean);
    if (assigned.some((c) => !c) || new Set(assigned).size !== ROLES.length || !picks.every((c) => assigned.includes(c))) {
      throw userErr('Přiřaď championa ke každé roli.');
    }
    st.submitted[mySide] = true;
    afterSubmit(matchId);
    return { ok: true };
  }
  throw userErr('Neznámá akce.');
}

module.exports = {
  expectVoice, init, start, resume, stop, state, isDone, picksOf, action, setVoice, voiceChannels, voiceUpdate, STEPS };
