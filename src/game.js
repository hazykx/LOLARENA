// Fronta → potvrzení hry (ACCEPT) → draft kapitánů → vytvoření zápasu
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const bot = require('./bot');
const streams = require('./streams');
const ranks = require('./ranks');
const bans = require('./bans');

const ROLES = config.roles;
let io = null;

const queue = [];                 // { userId, role, joinedAt, discord } – discord: připojil se přes Discord
const readyChecks = new Map();    // id -> ready check
const drafts = new Map();         // id -> draft
const userState = new Map();      // userId -> { type: 'ready' | 'draft', id }
const disconnectTimers = new Map();

const other = (t) => (t === 'A' ? 'B' : 'A');
const pickRandom = (arr) => arr[crypto.randomInt(arr.length)];
const userRoom = (id) => `user:${id}`;
const opposite = (side) => (side === 'BLUE' ? 'RED' : 'BLUE');
const isBot = (id) => String(id).startsWith('bot-');   // testovací boti (viz testbots.js)

const stmtUser = db.prepare('SELECT id, username, avatar, elo FROM users WHERE id = ?');
function pub(id) {
  return stmtUser.get(id) || { id, username: 'Neznámý', avatar: null, elo: config.elo.start };
}

// Soloq rank hlavního účtu: { tier, rank, lp }, { tier: null } = unranked, null = neznámý
const stmtMainRank = db.prepare('SELECT rank_json FROM lol_accounts WHERE user_id = ? AND is_main = 1');
function soloq(id) {
  const r = ranks.parse(stmtMainRank.get(id)?.rank_json);
  if (!r || r.error) return null;
  return r.solo ? { tier: r.solo.tier, rank: r.solo.rank, lp: r.solo.lp } : { tier: null };
}
// Ranky obnovíme už při potvrzení hry, ať jsou v draftu aktuální (boti nemají skutečné účty)
const freshRanks = (ids, waitMs) => Promise.all(ids.filter((id) => !isBot(id)).map((id) => ranks.ensureFresh(id, waitMs)));

function init(_io) { io = _io; }

function activeMatchId(userId) {
  const r = db.prepare(`SELECT m.id FROM matches m JOIN match_players p ON p.match_id = m.id
    WHERE p.user_id = ? AND m.status IN ('in_progress','awaiting_confirm','disputed') LIMIT 1`).get(userId);
  return r ? r.id : null;
}
function hasMainAccount(userId) {
  return !!db.prepare('SELECT 1 FROM lol_accounts WHERE user_id = ? AND is_main = 1 AND region = ?')
    .get(userId, config.mainRegion);
}

function getUserStatus(userId) {
  const q = queue.find((e) => e.userId === userId);
  const st = userState.get(userId);
  return {
    queue: q ? { role: q.role, joinedAt: q.joinedAt } : null,
    readyCheck: st?.type === 'ready' ? st.id : null,
    draft: st?.type === 'draft' ? st.id : null,
    activeMatch: activeMatchId(userId),
  };
}

// ───────────────────────── Fronta ─────────────────────────
const byJoin = (a, b) => a.joinedAt - b.joinedAt;

// Kdo se dřív připojí, ten hraje: z každé role první 2 hráči podle času připojení, ostatní čekají.
// Vrací Map(entry → role) – i když ještě není 10 hráčů (pro náhled ve frontě).
function plan(list) {
  const count = Object.fromEntries(ROLES.map((r) => [r, 0]));
  const slot = new Map();
  for (const e of [...list].sort(byJoin)) {
    if (count[e.role] < 2) { slot.set(e, e.role); count[e.role]++; }
  }
  return slot;
}

function queueSnapshot() {
  const slot = plan(queue);
  return {
    serverNow: Date.now(),
    entries: [...queue].sort(byJoin)
      .map((e) => ({ user: pub(e.userId), role: e.role, slot: slot.get(e) || null, joinedAt: e.joinedAt })),
    readyChecks: readyChecks.size,
    drafts: [...drafts.values()].filter((d) => d.phase !== 'done')
      .map((d) => ({ id: d.id, captains: [pub(d.captains.A), pub(d.captains.B)] })),
  };
}
function broadcastQueue() { io?.emit('queue_state', queueSnapshot()); bot.queueChanged(); }

function joinQueue(userId, role, source = 'web') {
  if (!ROLES.includes(role)) throw new Error('Neplatná role.');
  if (!hasMainAccount(userId)) throw new Error('Nejdřív si v profilu přidej hlavní EUNE účet.');
  if (!db.prepare('SELECT main_role FROM users WHERE id = ?').get(userId)?.main_role) {
    throw new Error('Nejdřív si v profilu vyplň hlavní roli.');
  }
  const ban = bans.get(userId);
  if (ban) throw new Error(bans.message(ban));
  const st = userState.get(userId);
  if (st) throw new Error(st.type === 'ready' ? 'Právě probíhá potvrzení hry.' : 'Právě jsi v draftu.');
  if (activeMatchId(userId)) throw new Error('Máš rozehraný zápas – nejdřív musí být potvrzen jeho výsledek.');

  const existing = queue.find((e) => e.userId === userId);
  if (existing) {
    if (source === 'discord') existing.discord = true;
    if (existing.role === role) return;
    existing.role = role;            // změna role = nové místo ve frontě
    existing.joinedAt = Date.now();
  } else {
    queue.push({ userId, role, joinedAt: Date.now(), discord: source === 'discord' });
  }
  tryMatch();
}

// Návrat hráčů do fronty po automatickém zrušení zápasu (s původním časem = předností)
function requeue(list) {
  for (const e of list) {
    if (!e.role || queue.some((q) => q.userId === e.userId) || userState.get(e.userId) || activeMatchId(e.userId)) continue;
    if (!hasMainAccount(e.userId) || bans.get(e.userId)) continue;
    queue.push({ userId: e.userId, role: e.role, joinedAt: e.joinedAt || Date.now(), discord: true });
    io?.to(userRoom(e.userId)).emit('me_changed');
  }
  tryMatch();
}

function leaveQueue(userId) {
  const i = queue.findIndex((e) => e.userId === userId);
  if (i === -1) return false;
  queue.splice(i, 1);
  broadcastQueue();
  return true;
}

function tryMatch() {
  for (;;) {
    const slot = plan(queue);
    if (slot.size < ROLES.length * 2) break;
    const entries = [];
    for (const [e, role] of slot) {
      queue.splice(queue.indexOf(e), 1);
      entries.push({ userId: e.userId, role, joinedAt: e.joinedAt, discord: e.discord });
    }
    startReadyCheck(entries);
  }
  broadcastQueue();
}

// Další v pořadí na danou roli (nejdřív připojený)
function nextInLine(role, skip) {
  return queue.filter((e) => !skip.has(e) && e.role === role).sort(byJoin)[0] || null;
}

// ───────────────────────── ACCEPT ─────────────────────────
function armReady(rc) {
  const ms = config.timers.readyCheck * 1000;
  clearTimeout(rc.timer);
  rc.deadline = Date.now() + ms;
  rc.timer = setTimeout(() => {
    const late = rc.entries.filter((e) => !rc.accepted.has(e.userId)).map((e) => e.userId);
    replaceOrCancel(rc, late);
  }, ms);
}

// Pozve hráče do potvrzení hry (Discord DM, boti přijmou sami)
function invite(rc, entries) {
  for (const e of entries) userState.set(e.userId, { type: 'ready', id: rc.id });
  freshRanks(entries.map((e) => e.userId), 0).catch(() => {});
  bot.notifyReadyCheck(entries.map((e) => e.userId), rc.id).catch(() => {});
  for (const e of entries) {
    if (isBot(e.userId)) {
      setTimeout(() => { try { respondReady(e.userId, rc.id, true); } catch { /* už neplatí */ } }, 800 + crypto.randomInt(2500));
    }
  }
}

// Konec potvrzení pro hráče: web i DM na Discordu
function endReady(userId, payload) {
  io.to(userRoom(userId)).emit('ready_end', payload);
  bot.readyDone(userId, payload);
}

function startReadyCheck(entries) {
  const rc = { id: crypto.randomUUID(), entries, accepted: new Set(), deadline: 0, note: null };
  readyChecks.set(rc.id, rc);
  armReady(rc);
  invite(rc, entries);
  emitReady(rc);
}

function readyPayload(rc, userId) {
  const e = rc.entries.find((x) => x.userId === userId);
  return {
    id: rc.id, deadline: rc.deadline, serverNow: Date.now(),
    total: rc.entries.length, accepted: rc.accepted.size,
    you: rc.accepted.has(userId), role: e?.role, note: rc.note,
  };
}
function emitReady(rc) {
  for (const e of rc.entries) io.to(userRoom(e.userId)).emit('ready_check', readyPayload(rc, e.userId));
}

function respondReady(userId, id, accept) {
  const rc = readyChecks.get(id);
  if (!rc || !rc.entries.some((e) => e.userId === userId)) throw new Error('Potvrzení hry už neplatí.');
  if (!accept) return replaceOrCancel(rc, [userId]);
  rc.accepted.add(userId);
  if (rc.accepted.size === rc.entries.length) {
    clearTimeout(rc.timer);
    readyChecks.delete(rc.id);
    for (const e of rc.entries) {
      userState.delete(e.userId);
      endReady(e.userId, { success: true });
    }
    startDraft(rc.entries);
    broadcastQueue();
  } else emitReady(rc);
}

// Kdo odmítl nebo nestihl přijmout, vypadává z fronty. Jeho místo dostane další v pořadí
// na stejnou roli a ostatním zůstává jejich přijetí. Když náhrada není, zbylí se vrací
// do fronty na svá původní místa.
function replaceOrCancel(rc, failedIds) {
  if (!readyChecks.has(rc.id) || !failedIds.length) return;
  const failed = rc.entries.filter((e) => failedIds.includes(e.userId));
  rc.entries = rc.entries.filter((e) => !failedIds.includes(e.userId));
  for (const f of failed) {
    userState.delete(f.userId);
    rc.accepted.delete(f.userId);
    endReady(f.userId, { success: false, message: 'Hru jsi nepřijal – byl jsi odebrán z fronty.' });
  }

  const taken = new Set();
  const subs = [];
  for (const f of failed) {
    const q = nextInLine(f.role, taken);
    if (!q) break;
    taken.add(q);
    subs.push({ userId: q.userId, role: f.role, joinedAt: q.joinedAt, discord: q.discord });
  }

  if (subs.length === failed.length) {
    for (const q of taken) queue.splice(queue.indexOf(q), 1);
    rc.entries.push(...subs);
    rc.note = failed.length === 1 ? 'Jeden hráč nepřijal, místo dostal další ve frontě.'
      : `${failed.length} hráči nepřijali, místa dostali další ve frontě.`;
    armReady(rc);                       // náhradník dostane celý čas na přijetí
    invite(rc, subs);
    emitReady(rc);
    broadcastQueue();
    return;
  }

  clearTimeout(rc.timer);
  readyChecks.delete(rc.id);
  for (const e of rc.entries) {
    userState.delete(e.userId);
    if (!queue.some((q) => q.userId === e.userId)) queue.push({ userId: e.userId, role: e.role, joinedAt: e.joinedAt, discord: e.discord });
    endReady(e.userId, { success: false, message: 'Někdo hru nepřijal a ve frontě není náhrada. Vracíš se na své původní místo.' });
  }
  tryMatch();
}

// ───────────────────────── DRAFT ─────────────────────────
// Fáze: choice (kapitán A volí "první pick" nebo "strana") → side → pick ×4 → done
function startDraft(entries) {
  const id = crypto.randomUUID();
  // Test s boty: admin, který hraje s boty, je vždy kapitán. Jinak se role kapitánů losuje.
  const testAdmin = entries.some((e) => isBot(e.userId))
    && entries.find((e) => !isBot(e.userId) && config.admins.includes(e.userId));
  const captainRole = testAdmin ? testAdmin.role : pickRandom(ROLES);
  const caps = entries.filter((e) => e.role === captainRole).map((e) => e.userId);
  if (crypto.randomInt(2)) caps.reverse();               // los, kdo začíná

  const pool = {};
  for (const r of ROLES) if (r !== captainRole) pool[r] = entries.filter((e) => e.role === r).map((e) => e.userId);

  const d = {
    id, createdAt: Date.now(), captainRole,
    captains: { A: caps[0], B: caps[1] },
    roles: Object.fromEntries(entries.map((e) => [e.userId, e.role])),
    pool,
    teams: {
      A: [{ userId: caps[0], role: captainRole, round: 0, captain: true }],
      B: [{ userId: caps[1], role: captainRole, round: 0, captain: true }],
    },
    side: { A: null, B: null },
    firstChoice: null, firstPicker: null,
    phase: 'choice', actor: 'A', round: 0,
    deadline: 0, timer: null, log: [],
    chat: { all: [], A: [], B: [] },
  };
  drafts.set(id, d);
  for (const e of entries) {
    userState.set(e.userId, { type: 'draft', id });
    io.in(userRoom(e.userId)).socketsJoin(`draft:${id}`);
  }
  io.in(userRoom(caps[0])).socketsJoin(`draft:${id}:A`);
  io.in(userRoom(caps[1])).socketsJoin(`draft:${id}:B`);

  log(d, `Kapitáni (${captainRole}): ${pub(caps[0]).username} a ${pub(caps[1]).username}. Los: začíná ${pub(caps[0]).username}.`);
  armTimer(d);
  // když ranky z Riot API dorazí až během draftu, pošleme nový stav
  freshRanks(entries.map((e) => e.userId), 20000)
    .then(() => { if (drafts.get(id) === d && d.phase !== 'done') emitDraft(d); })
    .catch(() => {});
  for (const e of entries) io.to(userRoom(e.userId)).emit('draft_start', { id });
  bot.announce(`⚔️ Draft začal! Kapitáni: **${pub(caps[0]).username}** vs **${pub(caps[1]).username}** – ${config.baseUrl}/#/draft/${id}`).catch(() => {});
}

function log(d, text) { d.log.push({ ts: Date.now(), text }); }
function teamOf(d, uid) {
  if (d.teams.A.some((p) => p.userId === uid)) return 'A';
  if (d.teams.B.some((p) => p.userId === uid)) return 'B';
  return null;
}

function publicDraft(d) {
  const mapTeam = (t) => d.teams[t].map((p) => ({ ...p, user: pub(p.userId), soloq: soloq(p.userId) }));
  return {
    id: d.id, phase: d.phase, actor: d.actor, round: d.round, totalRounds: ROLES.length - 1,
    captainRole: d.captainRole,
    captains: { A: { ...pub(d.captains.A), soloq: soloq(d.captains.A) }, B: { ...pub(d.captains.B), soloq: soloq(d.captains.B) } },
    side: d.side, firstChoice: d.firstChoice, firstPicker: d.firstPicker,
    teams: { A: mapTeam('A'), B: mapTeam('B') },
    pool: Object.fromEntries(Object.entries(d.pool).map(([r, ids]) => [r, ids.map((id) => ({ ...pub(id), soloq: soloq(id) }))])),
    participants: Object.keys(d.roles),
    live: Object.fromEntries(Object.keys(d.roles).map((uid) => [uid, streams.liveFor(uid)]).filter(([, s]) => s)),
    deadline: d.deadline, serverNow: Date.now(), log: d.log.slice(-30), matchId: d.matchId || null,
  };
}
function emitDraft(d) { io.to(`draft:${d.id}`).emit('draft_state', publicDraft(d)); }

function armTimer(d) {
  clearTimeout(d.timer);
  const ms = config.timers.draftPick * 1000;
  d.deadline = Date.now() + ms;
  d.timer = setTimeout(() => {
    try { autoAct(d); } catch (e) { console.error('[draft] auto', e); }
  }, ms);
  clearTimeout(d.botTimer);
  if (isBot(d.captains[d.actor])) {
    const actor = d.actor; const phase = d.phase; const round = d.round;
    d.botTimer = setTimeout(() => {
      if (d.phase === 'done' || d.actor !== actor || d.phase !== phase || d.round !== round) return;
      try { autoAct(d, false); } catch (e) { console.error('[draft] bot', e); }
    }, 1500 + crypto.randomInt(2000));
  }
}

function joinTeamRoom(d, uid, t) {
  io.in(userRoom(uid)).socketsJoin(`draft:${d.id}:${t}`);
  io.to(userRoom(uid)).emit('draft_team_chat', { id: d.id, messages: d.chat[t] });
}

function draftJoin(socket, userId, id) {
  const d = drafts.get(id);
  if (!d) return { error: 'Draft neexistuje nebo už skončil.' };
  socket.join(`draft:${id}`);
  const t = userId ? teamOf(d, userId) : null;
  if (t) socket.join(`draft:${id}:${t}`);
  return { state: publicDraft(d), chat: { all: d.chat.all, team: t ? d.chat[t] : [] } };
}

function draftAction(userId, id, action) {
  const d = drafts.get(id);
  if (!d || d.phase === 'done') throw new Error('Draft už skončil.');
  if (d.captains[d.actor] !== userId) throw new Error('Teď nejsi na tahu.');
  applyAction(d, action || {}, false);
}

function autoAct(d, auto = true) {
  if (d.phase === 'done') return;
  if (d.phase === 'choice') return applyAction(d, { value: pickRandom(['pick', 'side']) }, auto);
  if (d.phase === 'side') return applyAction(d, { value: pickRandom(['BLUE', 'RED']) }, auto);
  return applyAction(d, { userId: pickRandom(Object.values(d.pool).flat()) }, auto);
}

function applyAction(d, action, auto) {
  const name = pub(d.captains[d.actor]).username;
  const sfx = auto ? ' (automaticky – vypršel čas)' : '';

  if (d.phase === 'choice') {
    if (!['pick', 'side'].includes(action.value)) throw new Error('Neplatná volba.');
    d.firstChoice = action.value;
    if (action.value === 'pick') {
      d.firstPicker = d.actor;
      log(d, `${name} si zvolil PRVNÍ VÝBĚR HRÁČE${sfx}. Soupeř volí stranu.`);
      d.actor = other(d.actor);
    } else {
      d.firstPicker = other(d.actor);
      log(d, `${name} si zvolil VÝBĚR STRANY${sfx}. Soupeř bude vybírat prvního hráče.`);
    }
    d.phase = 'side';
  } else if (d.phase === 'side') {
    if (!['BLUE', 'RED'].includes(action.value)) throw new Error('Neplatná strana.');
    d.side[d.actor] = action.value;
    d.side[other(d.actor)] = opposite(action.value);
    log(d, `${name} hraje na ${action.value}${sfx}.`);
    d.phase = 'pick';
    d.actor = d.firstPicker;
  } else if (d.phase === 'pick') {
    const target = action.userId;
    const role = Object.keys(d.pool).find((r) => d.pool[r].includes(target));
    if (!role) throw new Error('Tento hráč už není k výběru.');
    const rest = d.pool[role].find((x) => x !== target);
    d.round += 1;
    d.teams[d.actor].push({ userId: target, role, round: d.round, picked: true });
    d.teams[other(d.actor)].push({ userId: rest, role, round: d.round, picked: false });
    delete d.pool[role];
    joinTeamRoom(d, target, d.actor);
    joinTeamRoom(d, rest, other(d.actor));
    log(d, `${name} vybral ${pub(target).username} (${role})${sfx} → ${pub(rest).username} jde k soupeři.`);
    if (Object.keys(d.pool).length === 0) return finishDraft(d);
    d.actor = other(d.actor);
  }
  armTimer(d);
  emitDraft(d);
}

function draftChat(userId, id, channel, text) {
  const d = drafts.get(id);
  if (!d) throw new Error('Draft neexistuje.');
  if (!d.roles[userId]) throw new Error('Chatovat mohou jen hráči této hry.');
  text = String(text || '').trim().slice(0, 300);
  if (!text) return;
  let room = `draft:${id}`;
  let key = 'all';
  if (channel === 'team') {
    const t = teamOf(d, userId);
    if (!t) throw new Error('Ještě nejsi v žádném týmu.');
    room += `:${t}`;
    key = t;
  }
  const u = pub(userId);
  const message = { id: crypto.randomUUID(), channel: key === 'all' ? 'all' : 'team',
    user: { id: u.id, username: u.username, avatar: u.avatar }, text, ts: Date.now() };
  d.chat[key].push(message);
  if (d.chat[key].length > 200) d.chat[key].shift();
  io.to(room).emit('draft_chat', { id, message });
}

function randomPassword(n = 6) {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: n }, () => abc[crypto.randomInt(abc.length)]).join('');
}

// Kdo ve hře založí lobby: náhodný hráč, který není kapitán (přednostně člověk, ne testovací bot)
function pickLobbyHost(matchId, exclude = []) {
  const rows = db.prepare('SELECT user_id FROM match_players WHERE match_id = ? AND is_captain = 0').all(matchId)
    .map((r) => r.user_id).filter((id) => !exclude.includes(id));
  const humans = rows.filter((id) => !isBot(id));
  const pool = humans.length ? humans : rows;
  return pool.length ? pool[crypto.randomInt(pool.length)] : null;
}

// Kapitán nebo admin: vylosovat jiného zakladatele lobby (třeba když ten první nereaguje)
function rerollLobbyHost(matchId, byId, isAdminUser) {
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!m || m.status !== 'in_progress') throw Object.assign(new Error('Zápas už neběží.'), { status: 400 });
  if (!isAdminUser && byId !== m.blue_captain && byId !== m.red_captain) throw Object.assign(new Error('Jiného zakladatele lobby vybírá kapitán.'), { status: 403 });
  const host = pickLobbyHost(matchId, m.lobby_host ? [m.lobby_host] : []);
  if (!host) throw Object.assign(new Error('Není koho jiného vybrat.'), { status: 400 });
  db.prepare('UPDATE matches SET lobby_host = ? WHERE id = ?').run(host, matchId);
  const name = (id) => db.prepare('SELECT username FROM users WHERE id = ?').pluck().get(id) || id;
  bot.dm(host, bot.lobbyHostText({ ...m, lobby_host: host }, true) + `\n(Vybral tě ${name(byId)} místo ${m.lobby_host ? name(m.lobby_host) : 'původního hráče'}.)`);
  emitMatchUpdate(matchId);
  return { host, username: name(host) };
}

function finishDraft(d) {
  clearTimeout(d.timer);
  d.phase = 'done';
  const teamOfSide = (side) => (d.side.A === side ? 'A' : 'B');

  const create = db.transaction(() => {
    const info = db.prepare(`INSERT INTO matches (status, captain_role, blue_captain, red_captain, draft_json, created_at, elo_rules)
      VALUES ('in_progress', ?, ?, ?, ?, ?, ${Number(config.elo.rules)})`).run(
      d.captainRole, d.captains[teamOfSide('BLUE')], d.captains[teamOfSide('RED')],
      JSON.stringify({ log: d.log, firstChoice: d.firstChoice, firstPickerSide: d.side[d.firstPicker] }), Date.now(),
    );
    const matchId = Number(info.lastInsertRowid);
    db.prepare('UPDATE matches SET lobby_name = ?, lobby_password = ? WHERE id = ?')
      .run(`INHOUSE ${matchId}`, randomPassword(), matchId);
    const ins = db.prepare(`INSERT INTO match_players (match_id, user_id, team, role, is_captain, pick_round, picked)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const t of ['A', 'B']) {
      for (const p of d.teams[t]) ins.run(matchId, p.userId, d.side[t], p.role, p.captain ? 1 : 0, p.round, p.picked ? 1 : 0);
    }
    db.prepare('UPDATE matches SET lobby_host = ? WHERE id = ?').run(pickLobbyHost(matchId), matchId);
    return matchId;
  });
  const matchId = create();
  d.matchId = matchId;
  log(d, `Draft dokončen – zápas #${matchId} vytvořen.`);
  // hned navazuje draft championů (bany a picky kapitánů)
  require('./champdraft').start(matchId).catch((e) => console.error('[champdraft] start', e.message));

  for (const uid of Object.keys(d.roles)) userState.delete(uid);
  emitDraft(d);
  io.to(`draft:${d.id}`).emit('draft_done', { id: d.id, matchId });
  setTimeout(() => drafts.delete(d.id), 10 * 60 * 1000);
  broadcastQueue();
  io.emit('matches_changed');

  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  const teams = {
    BLUE: d.teams[teamOfSide('BLUE')].map((p) => p.userId),
    RED: d.teams[teamOfSide('RED')].map((p) => p.userId),
  };
  const cd = require('./champdraft');
  if (bot.voiceReady?.()) cd.expectVoice(matchId);
  bot.createMatchVoice(m, teams)
    .then((voice) => {
      if (!voice) return cd.expectVoice(matchId, false);
      db.prepare('UPDATE matches SET voice_json = ? WHERE id = ?').run(JSON.stringify(voice), matchId);
      require('./champdraft').setVoice(matchId, voice);   // od teď běží 5 minut na připojení do voice
      bot.syncVoice();
      emitMatchUpdate(matchId);
    })
    .catch((e) => { cd.expectVoice(matchId, false); console.error('[bot] voice', e.message); });
}

function emitMatchUpdate(matchId) {
  io?.to(`match:${matchId}`).emit('match_update', { id: Number(matchId) });
  io?.emit('matches_changed');
}

// ─────────────── připojení / odpojení socketů ───────────────
function onConnect(socket, userId) {
  const t = disconnectTimers.get(userId);
  if (t) { clearTimeout(t); disconnectTimers.delete(userId); }
  const st = userState.get(userId);
  if (st?.type === 'ready') {
    const rc = readyChecks.get(st.id);
    if (rc) socket.emit('ready_check', readyPayload(rc, userId));
  }
  if (st?.type === 'draft') socket.join(`draft:${st.id}`);
}

async function onDisconnect(userId) {
  if ((await io.in(userRoom(userId)).fetchSockets()).length) return;
  // kdo se připojil přes Discord, zůstává ve frontě i bez otevřeného webu (hru přijme v DM)
  if (!queue.some((e) => e.userId === userId && !e.discord)) return;
  const t = setTimeout(async () => {
    disconnectTimers.delete(userId);
    const e = queue.find((q) => q.userId === userId);
    if (e && !e.discord && !(await io.in(userRoom(userId)).fetchSockets()).length && leaveQueue(userId)) {
      console.log(`[queue] ${userId} odebrán z fronty (odpojen)`);
    }
  }, config.timers.disconnectGrace * 1000);
  disconnectTimers.set(userId, t);
}

// Trest od admina: pryč z fronty, rozběhnuté potvrzení hry = odmítnutí. Draft ani rozehraný zápas se nepřeruší.
function kick(userId) {
  leaveQueue(userId);
  const st = userState.get(userId);
  if (st?.type === 'ready') { const rc = readyChecks.get(st.id); if (rc) replaceOrCancel(rc, [userId]); }
  io?.to(userRoom(userId)).emit('me_changed');
}

const emitMeChanged = (userId) => io?.to(userRoom(userId)).emit('me_changed');

// Kdo má otevřený web (socket v místnosti user:<id>)
function onlineUserIds() {
  const out = new Set();
  for (const room of io?.sockets.adapter.rooms.keys() || []) if (room.startsWith('user:')) out.add(room.slice(5));
  return out;
}

// Streamy: kdo je teď v draftu (kontrola vysílání) + nový stav draftu, když někdo začne/přestane vysílat
const draftUserIds = () => [...drafts.values()].filter((d) => d.phase !== 'done').flatMap((d) => Object.keys(d.roles));
function refreshDrafts(userIds) {
  for (const d of drafts.values()) {
    if (d.phase !== 'done' && userIds.some((u) => d.roles[u])) emitDraft(d);
  }
}

// pro testovací boty
function removeFromQueue(pred) {
  let n = 0;
  for (let i = queue.length - 1; i >= 0; i--) if (pred(queue[i].userId)) { queue.splice(i, 1); n++; }
  if (n) broadcastQueue();
  return n;
}
const anyInGame = (pred) => [...userState.keys()].some(pred);

module.exports = {
  requeue,
  init, joinQueue, leaveQueue, queueSnapshot, broadcastQueue, getUserStatus,
  respondReady, draftJoin, draftAction, draftChat, emitMatchUpdate, emitMeChanged, rerollLobbyHost, onConnect, onDisconnect,
  userRoom, isInQueue: (uid) => queue.some((e) => e.userId === uid),
  isBot, removeFromQueue, anyInGame, draftUserIds, refreshDrafts, kick, onlineUserIds,
};
