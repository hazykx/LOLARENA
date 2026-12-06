// Nahrání výsledku (ROFL) → potvrzení poraženým kapitánem → statistiky + elo
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const bot = require('./bot');
const game = require('./game');
const { parseRofl } = require('./rofl');
const bans = require('./bans');
const perf = require('./perf');

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const opposite = (side) => (side === 'BLUE' ? 'RED' : 'BLUE');

const getMatch = (id) => db.prepare('SELECT * FROM matches WHERE id = ?').get(id);
const getPlayers = (id) => db.prepare('SELECT * FROM match_players WHERE match_id = ?').all(id);
const captainOf = (m, side) => (side === 'BLUE' ? m.blue_captain : m.red_captain);
const username = (id) => db.prepare('SELECT username FROM users WHERE id = ?').get(id)?.username || id;

function uploadResult(matchId, userId, buffer, isAdmin) {
  const m = getMatch(matchId);
  if (!m) throw httpErr(404, 'Zápas neexistuje.');
  if (!['in_progress', 'disputed'].includes(m.status)) throw httpErr(400, 'Výsledek tohoto zápasu už byl nahrán.');
  const capSide = m.blue_captain === userId ? 'BLUE' : m.red_captain === userId ? 'RED' : null;
  if (!capSide && !isAdmin) throw httpErr(403, 'Výsledek může nahrát jen kapitán.');
  if (!isAdmin && !require('./champdraft').isDone(matchId)) throw httpErr(400, 'Nejdřív dokončete draft championů.');
  const { winner, stats, duration, version, hash } = readRofl(matchId, buffer);
  if (!isAdmin && capSide !== winner) {
    throw httpErr(403, `Podle replaye vyhrál ${winner}. Výsledek nahrává kapitán vítězného týmu.`);
  }

  db.prepare(`UPDATE matches SET status = 'awaiting_confirm', pending_json = ?, rofl_hash = ?, reported_by = ? WHERE id = ?`)
    .run(JSON.stringify({ winner, duration, version, stats }), hash, userId, matchId);

  bot.dm(captainOf(m, opposite(winner)),
    `📥 Kapitán soupeře nahrál výsledek zápasu #${matchId} (vítěz ${winner}). Potvrď ho: ${config.baseUrl}/#/match/${matchId}`);
  game.emitMatchUpdate(matchId);
  return { winner };
}

// Přečte replay a ověří, že sedí na hráče a strany zápasu. Vrátí vítěze a statistiky podle user id.
function readRofl(matchId, buffer) {
  if (!buffer?.length) throw httpErr(400, 'Chybí soubor .rofl.');

  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  if (db.prepare('SELECT id FROM matches WHERE rofl_hash = ? AND id != ?').get(hash, matchId)) {
    throw httpErr(400, 'Tento replay už byl použit u jiného zápasu.');
  }

  let parsed;
  try { parsed = parseRofl(buffer); } catch (e) { throw httpErr(400, e.message); }

  // Spárovat hráče zápasu s hráči v replayi (přes PUUID nebo Riot ID kteréhokoli jejich účtu)
  const players = getPlayers(matchId);
  const accStmt = db.prepare('SELECT game_name, tag_line, puuid FROM lol_accounts WHERE user_id = ?');
  const used = new Set();
  const stats = {};
  const missing = [];
  for (const p of players) {
    const accs = accStmt.all(p.user_id);
    let found = -1;
    parsed.players.forEach((rp, i) => {
      if (found !== -1 || used.has(i)) return;
      const hit = accs.some((a) => (a.puuid && rp.puuid && a.puuid === rp.puuid)
        || (norm(rp.gameName) === norm(a.game_name) && (!rp.tagLine || norm(rp.tagLine) === norm(a.tag_line))));
      if (hit) found = i;
    });
    if (found === -1) { missing.push(username(p.user_id)); continue; }
    used.add(found);
    stats[p.user_id] = parsed.players[found];
  }
  if (missing.length) {
    throw httpErr(400, `V replayi chybí: ${missing.join(', ')}. Hráli na účtech, které mají v profilu?`);
  }
  const wrongSide = players.filter((p) => stats[p.user_id].team !== p.team);
  if (wrongSide.length) {
    throw httpErr(400, `Strany v replayi neodpovídají draftu (${wrongSide.map((p) => username(p.user_id)).join(', ')}).`);
  }
  const winners = new Set(Object.values(stats).filter((s) => s.win).map((s) => s.team));
  if (winners.size !== 1) throw httpErr(400, 'Z replaye nejde určit vítěze (hra byla nedohraná?).');
  return { winner: [...winners][0], stats, duration: parsed.gameLength, version: parsed.gameVersion, hash };
}

function eloDelta(winners, losers) {
  const avg = (t) => t.reduce((s, p) => s + p.elo, 0) / t.length;
  const expected = 1 / (1 + 10 ** ((avg(losers) - avg(winners)) / 400));
  return Math.max(1, Math.round(config.elo.k * (1 - expected)));
}

// Zapíše statistiky hráčů (null = bez replaye) a označí zápas jako dohraný; elo se přepočítá zvlášť
function writeResult(m, winner, stats, duration) {
  const upP = db.prepare(`UPDATE match_players SET champion=?, kills=?, deaths=?, assists=?, cs=?, gold=?, damage=?, vision=?
    WHERE match_id=? AND user_id=?`);
  for (const p of getPlayers(m.id)) {
    const s = stats?.[p.user_id] || {};
    upP.run(s.champion || null, s.kills ?? null, s.deaths ?? null, s.assists ?? null, s.cs ?? null, s.gold ?? null,
      s.damage ?? null, s.vision ?? null, m.id, p.user_id);
  }
  db.prepare(`UPDATE matches SET status='finished', winner=?, game_duration=?, finished_at=COALESCE(finished_at, ?), pending_json=NULL,
    cancel_votes=NULL, left_by=NULL WHERE id=?`).run(winner, duration || null, Date.now(), m.id);
}

// Elo a výhry/prohry všech hráčů znovu podle historie dohraných zápasů (v pořadí dohrání).
// Stejný výsledek jako postupné připisování, jen počítá i se zpětnými opravami a smazanými zápasy.
// Opuštěný zápas (zrušený, left_by): hráč, který odešel, přijde o elo jako za prohru, ostatním se nic nemění.
// U zápasů s elo_rules ≥ 2 se k výsledku přičte bonus za výkon (perf.js): přerozdělení v týmu, vítěz vždy aspoň +1,
// poražený vždy aspoň −1. Starší zápasy a zápasy bez replaye se počítají jen podle výsledku.
function recomputeElo() {
  db.transaction(() => {
    const elo = new Map();
    const rec = new Map();       // user → [wins, losses]
    const plStmt = db.prepare(`SELECT user_id, team, role, kills, deaths, assists, cs, damage, vision
      FROM match_players WHERE match_id = ?`);
    const upP = db.prepare('UPDATE match_players SET win=?, elo_before=?, elo_after=?, perf=?, perf_bonus=? WHERE match_id=? AND user_id=?');
    db.prepare(`UPDATE match_players SET win = NULL, elo_before = NULL, elo_after = NULL, perf = NULL, perf_bonus = NULL
      WHERE match_id IN (SELECT id FROM matches WHERE status != 'finished')`).run();
    const matches = db.prepare(`SELECT id, status, winner, left_by, elo_rules, finished_at FROM matches
      WHERE status = 'finished' OR (status = 'cancelled' AND left_by IS NOT NULL AND leave_forgiven_at IS NULL)`).all();
    // ruční úpravy od admina patří do historie v čase, kdy vznikly
    const adjs = db.prepare('SELECT id, user_id, kind, amount, at FROM elo_adjustments').all();
    const upA = db.prepare('UPDATE elo_adjustments SET elo_before = ?, elo_after = ? WHERE id = ?');
    const history = [...matches.map((m) => ({ ...m, t: m.finished_at || 0, o: 0 })), ...adjs.map((a) => ({ adj: a, t: a.at, o: 1, id: a.id }))]
      .sort((a, b) => a.t - b.t || a.o - b.o || a.id - b.id);
    for (const m of history) {
      if (m.adj) {
        const a = m.adj;
        const before = elo.get(a.user_id) ?? config.elo.start;
        const after = a.kind === 'set' ? Math.max(0, a.amount) : Math.max(0, before + a.amount);
        upA.run(before, after, a.id);
        elo.set(a.user_id, after);
        if (!rec.has(a.user_id)) rec.set(a.user_id, [0, 0]);
        continue;
      }
      const players = plStmt.all(m.id).map((p) => ({ ...p, elo: elo.get(p.user_id) ?? config.elo.start }));
      if (m.status === 'cancelled') {
        const leaver = players.find((p) => p.user_id === m.left_by);
        if (!leaver) continue;
        const d = eloDelta(players.filter((p) => p.team !== leaver.team), players.filter((p) => p.team === leaver.team));
        const after = Math.max(0, leaver.elo - d);
        upP.run(null, leaver.elo, after, null, null, m.id, leaver.user_id);
        elo.set(leaver.user_id, after);
        if (!rec.has(leaver.user_id)) rec.set(leaver.user_id, [0, 0]);   // do výher/proher se nepočítá
        continue;
      }
      const delta = eloDelta(players.filter((p) => p.team === m.winner), players.filter((p) => p.team !== m.winner));
      const pf = perf.matchPerf(players);                         // null = bez statistik z replaye
      const usePerf = pf && (m.elo_rules || 1) >= 2 && config.elo.perfCap > 0;
      for (const p of players) {
        const win = p.team === m.winner;
        const bonus = usePerf ? pf.get(p.user_id).bonus : 0;
        const change = win ? Math.max(1, delta + bonus) : Math.min(-1, -delta + bonus);
        const after = Math.max(0, p.elo + change);
        upP.run(win ? 1 : 0, p.elo, after, pf ? pf.get(p.user_id).score : null, usePerf ? bonus : null, m.id, p.user_id);
        elo.set(p.user_id, after);
        const r = rec.get(p.user_id) || [0, 0];
        r[win ? 0 : 1]++;
        rec.set(p.user_id, r);
      }
    }
    db.prepare('UPDATE users SET elo = ?, wins = 0, losses = 0').run(config.elo.start);
    const upU = db.prepare('UPDATE users SET elo = ?, wins = ?, losses = ? WHERE id = ?');
    for (const [uid, e] of elo) upU.run(e, rec.get(uid)[0], rec.get(uid)[1], uid);
  })();
}

function applyResult(m) {
  const pending = JSON.parse(m.pending_json);
  const { winner } = pending;
  db.transaction(() => writeResult(m, winner, pending.stats, pending.duration))();
  recomputeElo();
  bot.deleteMatchVoice(m.voice_json);
  bot.announce(`🏆 Zápas **#${m.id}** – vyhrál **${winner}**. ${config.baseUrl}/#/match/${m.id}`);
  game.emitMatchUpdate(m.id);
}

function confirmResult(matchId, userId, isAdmin) {
  const m = getMatch(matchId);
  if (!m) throw httpErr(404, 'Zápas neexistuje.');
  const allowed = isAdmin ? ['awaiting_confirm', 'disputed'] : ['awaiting_confirm'];
  if (!allowed.includes(m.status) || !m.pending_json) throw httpErr(400, 'Není co potvrzovat.');
  const { winner } = JSON.parse(m.pending_json);
  if (!isAdmin && userId !== captainOf(m, opposite(winner))) {
    throw httpErr(403, 'Výsledek potvrzuje kapitán poraženého týmu.');
  }
  applyResult(m);
}

function disputeResult(matchId, userId, isAdmin) {
  const m = getMatch(matchId);
  if (!m || m.status !== 'awaiting_confirm') throw httpErr(400, 'Výsledek nelze rozporovat.');
  const { winner } = JSON.parse(m.pending_json);
  if (!isAdmin && userId !== captainOf(m, opposite(winner))) throw httpErr(403, 'Rozporovat může jen kapitán poraženého týmu.');
  db.prepare(`UPDATE matches SET status = 'disputed' WHERE id = ?`).run(matchId);
  for (const a of config.admins) bot.dm(a, `⚠️ Výsledek zápasu #${matchId} byl rozporován: ${config.baseUrl}/#/match/${matchId}`);
  game.emitMatchUpdate(matchId);
}

function cancelMatch(matchId) {
  const m = getMatch(matchId);
  if (!m || m.status === 'cancelled') throw httpErr(400, 'Zápas nelze zrušit.');
  db.prepare(`UPDATE matches SET status = 'cancelled', finished_at = COALESCE(finished_at, ?), pending_json = NULL WHERE id = ?`)
    .run(Date.now(), matchId);
  if (m.status === 'finished') recomputeElo();      // vrátit elo z tohoto zápasu
  else bot.deleteMatchVoice(m.voice_json);
  game.emitMatchUpdate(matchId);
}

// Automatické zrušení (např. hráči se nepřipojili do voice): elo beze změny, kdo za nic nemůže, jde zpátky do fronty
// s předností (čas ve frontě = vznik zápasu)
function autoCancel(matchId, reason, backIds = [], missingIds = []) {
  const m = getMatch(matchId);
  if (!m || m.status !== 'in_progress') return false;
  db.prepare(`UPDATE matches SET status = 'cancelled', finished_at = ?, cancel_request = ? WHERE id = ?`)
    .run(Date.now(), JSON.stringify({ by: null, reason, auto: true, at: Date.now() }), matchId);
  bot.deleteMatchVoice(m.voice_json);
  const roles = new Map(getPlayers(matchId).map((p) => [p.user_id, p.role]));
  game.requeue(backIds.map((id) => ({ userId: id, role: roles.get(id), joinedAt: m.created_at })));
  for (const id of backIds) bot.dm(id, `❌ Zápas #${matchId} byl zrušen: ${reason} Vracíš se do fronty, jsi v pořadí mezi prvními.`);
  for (const id of missingIds) bot.dm(id, `❌ Zápas #${matchId} byl zrušen, protože ses včas nepřipojil do voice roomky týmu.`);
  bot.announce(`❌ Zápas **#${matchId}** zrušen – ${reason}`);
  game.emitMatchUpdate(matchId);
  return true;
}

// ───────────── admin: opravy zápasů (i dohraných) ─────────────
const LIVE = ['in_progress', 'awaiting_confirm', 'disputed'];
function adminMatch(matchId) {
  const m = getMatch(matchId);
  if (!m) throw httpErr(404, 'Zápas neexistuje.');
  return m;
}

// Jiný vítěz (bez replaye nechá statistiky, jaké jsou)
function adminSetWinner(matchId, winner) {
  if (!['BLUE', 'RED'].includes(winner)) throw httpErr(400, 'Vítěz musí být BLUE nebo RED.');
  const m = adminMatch(matchId);
  const pending = m.pending_json ? JSON.parse(m.pending_json) : null;
  db.transaction(() => {
    if (m.status === 'finished') db.prepare('UPDATE matches SET winner = ? WHERE id = ?').run(winner, m.id);
    else writeResult(m, winner, pending?.stats || null, pending?.duration || m.game_duration);
  })();
  recomputeElo();
  if (LIVE.includes(m.status)) bot.deleteMatchVoice(m.voice_json);
  game.emitMatchUpdate(m.id);
  return { winner };
}

// Jiný replay: přepíše statistiky, vítěze i délku hry; zápas je hned dohraný (bez potvrzení)
function adminReplaceRofl(matchId, buffer) {
  const m = adminMatch(matchId);
  const r = readRofl(m.id, buffer);
  db.transaction(() => {
    writeResult(m, r.winner, r.stats, r.duration);
    db.prepare('UPDATE matches SET rofl_hash = ? WHERE id = ?').run(r.hash, m.id);
  })();
  recomputeElo();
  if (LIVE.includes(m.status)) bot.deleteMatchVoice(m.voice_json);
  game.emitMatchUpdate(m.id);
  return { winner: r.winner };
}

// Smazat zápas úplně (i se statistikami); elo se přepočítá bez něj
function adminDeleteMatch(matchId) {
  const m = adminMatch(matchId);
  db.prepare('DELETE FROM matches WHERE id = ?').run(m.id);
  if (m.status === 'finished') recomputeElo();
  if (LIVE.includes(m.status)) bot.deleteMatchVoice(m.voice_json);
  game.emitMatchUpdate(m.id);
  return { ok: true };
}

// Hlasování hráčů o zrušení zápasu: první hráč navrhne zrušení s důvodem, teprve pak hlasují ostatní.
// Zápas se zruší, až pro to bude aspoň 3 z každého týmu. Jen rozehraný zápas před nahráním výsledku.
// Testovací boti hlasují spolu s člověkem.
const CANCEL_NEED = 3;
function cancelVoteState(m, uid) {
  if (!m || m.status !== 'in_progress') return null;
  const req = m.cancel_request ? JSON.parse(m.cancel_request) : null;
  const votes = new Set(JSON.parse(m.cancel_votes || '[]'));
  const out = { request: req ? { ...req, byName: username(req.by) } : null, BLUE: 0, RED: 0, need: CANCEL_NEED, mine: votes.has(uid) };
  for (const p of db.prepare('SELECT user_id, team FROM match_players WHERE match_id = ?').all(m.id)) {
    if (votes.has(p.user_id)) out[p.team]++;
  }
  return out;
}

function voteCancel(matchId, userId, vote, reasonRaw) {
  const m = getMatch(matchId);
  if (!m || m.status !== 'in_progress') throw httpErr(400, 'Zrušit jde jen rozehraný zápas před nahráním výsledku.');
  const players = db.prepare('SELECT user_id FROM match_players WHERE match_id = ?').all(matchId).map((p) => p.user_id);
  if (!players.includes(userId)) throw httpErr(403, 'Hlasovat můžou jen hráči zápasu.');
  let req = m.cancel_request ? JSON.parse(m.cancel_request) : null;
  const votes = new Set(JSON.parse(m.cancel_votes || '[]'));
  if (vote) {
    if (!req) {
      const reason = String(reasonRaw || '').trim().replace(/\s+/g, ' ').slice(0, 200);
      if (reason.length < 3) throw httpErr(400, 'Napiš důvod zrušení.');
      req = { by: userId, reason, at: Date.now() };
      for (const p of players) {
        if (p !== userId) bot.dm(p, `🗳️ ${username(userId)} navrhuje zrušit zápas #${matchId}: „${reason}“. Hlasuj: ${config.baseUrl}/#/match/${matchId}`);
      }
    }
    votes.add(userId);
    for (const p of players) if (game.isBot(p)) votes.add(p);
  } else {
    votes.delete(userId);
    if (![...votes].some((v) => !game.isBot(v))) { votes.clear(); req = null; }   // nikdo nehlasuje → návrh padá
  }
  db.prepare('UPDATE matches SET cancel_votes = ?, cancel_request = ? WHERE id = ?')
    .run(JSON.stringify([...votes]), req ? JSON.stringify(req) : null, matchId);
  const st = cancelVoteState({ ...m, cancel_votes: JSON.stringify([...votes]), cancel_request: req ? JSON.stringify(req) : null }, userId);
  if (st.BLUE >= CANCEL_NEED && st.RED >= CANCEL_NEED) {
    cancelMatch(matchId);
    return { cancelled: true };
  }
  game.emitMatchUpdate(matchId);
  return { cancelled: false, votes: st };
}

// Kolik elo by hráč ztratil, kdyby zápas prohrál (= trest za opuštění)
function leavePenalty(matchId, userId) {
  const eloOf = db.prepare('SELECT elo FROM users WHERE id = ?');
  const players = getPlayers(matchId).map((p) => ({ ...p, elo: eloOf.get(p.user_id)?.elo ?? config.elo.start }));
  const me = players.find((p) => p.user_id === userId);
  if (!me) return null;
  return eloDelta(players.filter((p) => p.team !== me.team), players.filter((p) => p.team === me.team));
}

// Opuštění zápasu: elo jako za prohru (do výher/proher se nepočítá) + pauza podle počtu opuštění za posledních 24 hodin
// (1. → 5 min, 2. → 10 min, 3. a další → 30 min). Starší opuštění se nepočítají, po 24 h má hráč čistý stůl.
const LEAVE_TIMEOUTS = [5, 10, 30];
const LEAVE_WINDOW = 24 * 3600 * 1000;
const recentLeaves = (userId) => db.prepare(`SELECT COUNT(*) AS n FROM matches
  WHERE left_by = ? AND status = 'cancelled' AND leave_forgiven_at IS NULL AND finished_at > ?`).get(userId, Date.now() - LEAVE_WINDOW).n;
function leaveInfo(matchId, userId) {
  const count = recentLeaves(userId) + 1;
  return { penalty: leavePenalty(matchId, userId), count, timeout: LEAVE_TIMEOUTS[Math.min(count, LEAVE_TIMEOUTS.length) - 1] };
}

// Hráč opustí zápas: zápas se zruší pro všechny, on přijde o elo jako za prohru a dostane pauzu
function leaveMatch(matchId, userId) {
  const m = getMatch(matchId);
  if (!m || m.status !== 'in_progress') throw httpErr(400, 'Opustit jde jen rozehraný zápas před nahráním výsledku.');
  const players = getPlayers(matchId).map((p) => p.user_id);
  if (!players.includes(userId)) throw httpErr(403, 'Nejsi hráč tohoto zápasu.');
  const info = leaveInfo(matchId, userId);
  db.prepare(`UPDATE matches SET status = 'cancelled', left_by = ?, finished_at = ?, pending_json = NULL WHERE id = ?`)
    .run(userId, Date.now(), matchId);
  recomputeElo();
  bans.extendPause(userId, info.timeout, `Opustil jsi zápas (${info.count}. za posledních 24 h).`);
  game.kick(userId);
  bot.deleteMatchVoice(m.voice_json);
  for (const p of players) {
    if (p !== userId) bot.dm(p, `🚪 ${username(userId)} opustil zápas #${matchId}, zápas je zrušený. Elo se ti nemění. Můžeš se vrátit do fronty: ${config.baseUrl}`);
  }
  game.emitMatchUpdate(matchId);
  return info;
}

// ───────────── admin: elo hráčů a odpuštění opuštění ─────────────
const AUTO_LEAVE_PAUSE = /^Opustil jsi zápas/;
function adminAdjustElo(userId, { mode, value, reason }, byId) {
  const u = db.prepare('SELECT id, elo FROM users WHERE id = ?').get(userId);
  if (!u) throw httpErr(404, 'Hráč neexistuje.');
  const v = Math.round(Number(value));
  const kind = mode === 'set' ? 'set' : 'delta';
  if (!Number.isFinite(v)) throw httpErr(400, 'Zadej číslo.');
  if (kind === 'set' && !(v >= 0 && v <= 5000)) throw httpErr(400, 'Elo musí být mezi 0 a 5000.');
  if (kind === 'delta' && (!v || Math.abs(v) > 2000)) throw httpErr(400, 'Změna musí být nenulová a nejvýš ±2000.');
  if (kind === 'set' && v === u.elo) throw httpErr(400, `Hráč už má ${v} elo.`);
  const why = String(reason || '').trim().replace(/\s+/g, ' ').slice(0, 200) || null;
  const id = db.prepare('INSERT INTO elo_adjustments (user_id, kind, amount, reason, by, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, kind, v, why, byId, Date.now()).lastInsertRowid;
  recomputeElo();
  const a = db.prepare('SELECT * FROM elo_adjustments WHERE id = ?').get(id);
  bot.dm(userId, `📊 Admin ti upravil elo: ${a.elo_before} → ${a.elo_after}.${why ? ` Důvod: ${why}` : ''}`);
  game.emitMeChanged?.(userId);
  return a;
}

function adminRevertElo(adjId) {
  const a = db.prepare('SELECT * FROM elo_adjustments WHERE id = ?').get(adjId);
  if (!a) throw httpErr(404, 'Úprava neexistuje.');
  db.prepare('DELETE FROM elo_adjustments WHERE id = ?').run(adjId);
  recomputeElo();
  game.emitMeChanged?.(a.user_id);
  return { ok: true, userId: a.user_id };
}

// Opuštění zápasu bylo neoprávněné: elo se vrátí, do dalších pauz se nepočítá a automatická pauza za opuštění se zruší
function adminForgiveLeave(matchId, byId) {
  const m = getMatch(matchId);
  if (!m || m.status !== 'cancelled' || !m.left_by) throw httpErr(400, 'Tento zápas nikdo neopustil.');
  if (m.leave_forgiven_at) throw httpErr(400, 'Opuštění už je odpuštěné.');
  db.prepare('UPDATE matches SET leave_forgiven_at = ?, leave_forgiven_by = ? WHERE id = ?').run(Date.now(), byId, matchId);
  recomputeElo();
  const b = bans.get(m.left_by);
  const pauseCleared = !!(b && b.type === 'pause' && !b.by && AUTO_LEAVE_PAUSE.test(b.reason || ''));
  if (pauseCleared) bans.clear(m.left_by);
  bot.dm(m.left_by, `✅ Admin ti odpustil opuštění zápasu #${matchId}: elo máš zpátky${pauseCleared ? ' a pauza je zrušená' : ''}.`);
  game.emitMeChanged?.(m.left_by);
  game.emitMatchUpdate(matchId);
  return { ok: true, pauseCleared };
}

// Přehled pro okno „Elo“ v adminu
function adminEloInfo(userId) {
  const u = db.prepare('SELECT id, username, elo FROM users WHERE id = ?').get(userId);
  if (!u) throw httpErr(404, 'Hráč neexistuje.');
  const adjustments = db.prepare(`SELECT a.id, a.kind, a.amount, a.reason, a.at, a.elo_before, a.elo_after,
      (SELECT username FROM users b WHERE b.id = a.by) AS by_name
    FROM elo_adjustments a WHERE a.user_id = ? ORDER BY a.at DESC LIMIT 30`).all(userId);
  const leaves = db.prepare(`SELECT m.id, m.finished_at AS at, m.leave_forgiven_at AS forgiven_at, p.elo_before, p.elo_after,
      (SELECT username FROM users b WHERE b.id = m.leave_forgiven_by) AS forgiven_by
    FROM matches m JOIN match_players p ON p.match_id = m.id AND p.user_id = m.left_by
    WHERE m.left_by = ? AND m.status = 'cancelled' ORDER BY m.finished_at DESC LIMIT 20`).all(userId);
  return { user: u, start: config.elo.start, adjustments, leaves, ban: bans.get(userId) };
}

module.exports = {
  adminAdjustElo, adminRevertElo, adminForgiveLeave, adminEloInfo,
  autoCancel,
  uploadResult, confirmResult, disputeResult, cancelMatch, voteCancel, cancelVoteState, leaveMatch, leavePenalty, leaveInfo,
  adminSetWinner, adminReplaceRofl, adminDeleteMatch, recomputeElo,
};
