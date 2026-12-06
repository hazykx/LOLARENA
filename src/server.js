const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const { Server } = require('socket.io');

const config = require('./config');
const db = require('./db');
const bot = require('./bot');
const perf = require('./perf');
const champdraft = require('./champdraft');
const game = require('./game');
const results = require('./results');
const riot = require('./riot');
const SqliteStore = require('./session-store');
const testbots = require('./testbots');
const { buildTestRofl } = require('./testrofl');
const { parseRofl } = require('./rofl');
const cdragon = require('./cdragon');
const statsLib = require('./stats');
const ranks = require('./ranks');
const soloq = require('./soloq');
const streams = require('./streams');
const bans = require('./bans');

if (config.onRailway && !config.persistentStorage) {
  console.warn('⚠️  Běžíš na Railway bez volume – databáze se při každém redeployi SMAŽE. Připoj volume (např. /data).');
}

// SESSION_SECRET: z .env, jinak se jednou vygeneruje a uloží do DB (přežije redeploy, pokud je DB na volume)
function sessionSecret() {
  if (config.sessionSecret) return config.sessionSecret;
  let s = db.getSetting('session_secret');
  if (!s) { s = crypto.randomBytes(32).toString('hex'); db.setSetting('session_secret', s); }
  return s;
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);
game.init(io);
champdraft.init(io);
champdraft.resume();

app.set('trust proxy', 1);
app.get('/health', (req, res) => {
  try { db.prepare('SELECT 1').get(); res.json({ ok: true }); } catch { res.status(500).json({ ok: false }); }
});

const sessionMiddleware = session({
  store: new SqliteStore(db),
  secret: sessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 30 * 86400000, sameSite: 'lax', secure: config.baseUrl.startsWith('https') },
});
app.use(sessionMiddleware);
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get(/^\/cdn\/(.+)$/, cdragon.handler);   // ikony z CommunityDragonu (s cache)
io.engine.use(sessionMiddleware);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 150 * 1024 * 1024 } });
const isAdmin = (uid) => config.admins.includes(uid);
const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const getAccounts = (uid) => db.prepare(
  'SELECT id, game_name, tag_line, region, is_main, puuid IS NOT NULL AS verified, rank_json FROM lol_accounts WHERE user_id = ? ORDER BY is_main DESC, id',
).all(uid).map(({ rank_json: rj, ...a }) => ({ ...a, rank: ranks.parse(rj) }));

// Jméno z Discordu se při přihlášení aktualizuje; vlastní přezdívku hráče nepřepisuje.
function upsertUser(id, username, avatar) {
  db.prepare(`INSERT INTO users (id, username, discord_name, avatar, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET discord_name = excluded.discord_name, avatar = excluded.avatar,
      username = CASE WHEN users.name_custom = 1 THEN users.username ELSE excluded.username END`)
    .run(id, username, username, avatar, Date.now());
}

function auth(req, res, next) {
  const u = req.session.userId && getUser(req.session.userId);
  if (!u) return res.status(401).json({ error: 'Nejsi přihlášený.' });
  req.user = u;
  next();
}
// Chyby typu Error (nebo se status) jsou zprávy pro uživatele; ostatní (TypeError, SqliteError…) jsou chyby v kódu
function fail(res, e) {
  const userError = e.status || e.name === 'Error';
  if (!userError) console.error(e);
  if (res.headersSent) return;
  res.status(e.status || (userError ? 400 : 500)).json({ error: userError ? e.message : 'Chyba serveru.' });
}
const wrap = (fn) => (req, res) => {
  try {
    const out = fn(req, res);
    if (out && typeof out.then === 'function') {
      out.then((v) => !res.headersSent && res.json(v ?? { ok: true })).catch((e) => fail(res, e));
    } else if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e) {
    fail(res, e);
  }
};

// ─────────────── Discord OAuth ───────────────
app.get('/auth/discord', (req, res) => {
  if (!config.discord.clientId) return res.status(500).send('Chybí DISCORD_CLIENT_ID v .env');
  const state = crypto.randomBytes(16).toString('hex');
  req.session.oauthState = state;
  const p = new URLSearchParams({
    client_id: config.discord.clientId,
    redirect_uri: `${config.baseUrl}/auth/discord/callback`,
    response_type: 'code', scope: 'identify', state, prompt: 'none',
  });
  res.redirect(`https://discord.com/oauth2/authorize?${p}`);
});

app.get('/auth/discord/callback', async (req, res) => {
  const { code, state } = req.query;
  if (!code || !state || state !== req.session.oauthState) return res.redirect('/?error=oauth');
  delete req.session.oauthState;
  try {
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.discord.clientId, client_secret: config.discord.clientSecret,
        grant_type: 'authorization_code', code: String(code),
        redirect_uri: `${config.baseUrl}/auth/discord/callback`,
      }),
    });
    if (!tokenRes.ok) throw new Error(`token ${tokenRes.status}`);
    const token = await tokenRes.json();
    const meRes = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${token.access_token}` } });
    if (!meRes.ok) throw new Error(`users/@me ${meRes.status}`);
    const du = await meRes.json();
    const avatar = du.avatar ? `https://cdn.discordapp.com/avatars/${du.id}/${du.avatar}.png?size=128` : null;
    upsertUser(du.id, du.global_name || du.username, avatar);
    req.session.userId = du.id;
    res.redirect('/');
  } catch (e) {
    console.error('[oauth]', e.message);
    res.redirect('/?error=oauth');
  }
});

// Testovací přihlášení bez Discordu (jen když DEV_LOGIN=true)
if (config.devLogin) {
  app.get('/auth/dev', (req, res) => {
    const name = String(req.query.name || '').replace(/[^\w-]/g, '').slice(0, 16);
    if (name.length < 2) return res.status(400).send('Zadej ?name=');
    const id = `dev-${name.toLowerCase()}`;
    upsertUser(id, name, null);
    const devRole = config.roles.includes(String(req.query.role).toUpperCase()) ? String(req.query.role).toUpperCase() : 'MID';
    db.prepare('UPDATE users SET main_role = COALESCE(main_role, ?) WHERE id = ?').run(req.query.role === 'none' ? null : devRole, id);
    if (!db.prepare('SELECT 1 FROM lol_accounts WHERE user_id = ?').get(id)) {
      db.prepare(`INSERT INTO lol_accounts (user_id, game_name, tag_line, region, is_main, created_at)
        VALUES (?, ?, 'DEV', 'EUNE', 1, ?)`).run(id, name, Date.now());
    }
    req.session.userId = id;
    res.redirect('/');
  });
}

app.post('/auth/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

// Propojení Twitch / Kick (hráč musí být přihlášený; po návratu skončí na svém profilu)
for (const p of Object.keys(streams.PLATFORMS)) {
  app.get(`/auth/${p}`, (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    try {
      res.redirect(streams.authorizeUrl(p, req.session));
    } catch (e) {
      res.redirect(`/?link_error=${encodeURIComponent(e.message)}#/profile/${encodeURIComponent(req.session.userId)}/edit`);
    }
  });
  app.get(`/auth/${p}/callback`, async (req, res) => {
    const uid = req.session.userId;
    if (!uid) return res.redirect('/');
    const back = `#/profile/${encodeURIComponent(uid)}/edit`;   // zpátky do okna Upravit profil
    try {
      await streams.finishLink(p, req.session, req.query, uid);
      res.redirect(`/?linked=${p}${back}`);
    } catch (e) {
      res.redirect(`/?link_error=${encodeURIComponent(e.status ? e.message : 'Propojení se nepovedlo.')}${back}`);
    }
  });
}

// ─────────────── API ───────────────
app.get('/api/config', (req, res) => res.json({
  roles: config.roles, regions: config.regions, mainRegion: config.mainRegion,
  devLogin: config.devLogin, timers: config.timers, riotApi: !!config.riotApiKey, perfCap: config.elo.perfCap,
  streams: streams.available(),
}));

app.get('/api/me', (req, res) => {
  const u = req.session.userId && getUser(req.session.userId);
  if (!u) return res.json({ user: null });
  db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(Date.now(), u.id);
  res.json({ user: { ...u, isAdmin: isAdmin(u.id), ban: bans.active(u) }, accounts: getAccounts(u.id), status: game.getUserStatus(u.id) });
});

// Úprava profilu: přezdívka (prázdná = jméno z Discordu), hlavní role (povinná) a vedlejší role
app.post('/api/me/profile', auth, wrap((req) => {
  const b = req.body || {};
  const nickname = String(b.nickname ?? '').trim().replace(/\s+/g, ' ');
  const main = String(b.mainRole || '').toUpperCase();
  const secondary = b.secondaryRole ? String(b.secondaryRole).toUpperCase() : null;
  if (!config.roles.includes(main)) throw new Error('Vyber hlavní roli.');
  if (secondary && !config.roles.includes(secondary)) throw new Error('Neplatná vedlejší role.');
  if (secondary === main) throw new Error('Vedlejší role musí být jiná než hlavní.');

  let username = req.user.discord_name || req.user.username;
  let custom = 0;
  if (nickname && nickname !== req.user.discord_name) {
    if (!/^[\p{L}\p{N} _.\-]{2,20}$/u.test(nickname)) throw new Error('Přezdívka musí mít 2–20 znaků (písmena, číslice, mezera, _ . -).');
    // ani přezdívka, ani Discord jméno jiného hráče (aby se nikdo nevydával za někoho jiného)
    const taken = db.prepare('SELECT 1 FROM users WHERE (lower(username) = lower(?) OR lower(discord_name) = lower(?)) AND id != ?')
      .get(nickname, nickname, req.user.id);
    if (taken) throw new Error('Tuhle přezdívku už má jiný hráč.');
    username = nickname;
    custom = 1;
  }
  db.prepare('UPDATE users SET username = ?, name_custom = ?, main_role = ?, secondary_role = ? WHERE id = ?')
    .run(username, custom, main, secondary, req.user.id);
  game.broadcastQueue();   // nové jméno hned ve frontě
  return { user: getUser(req.user.id) };
}));

app.post('/api/me/accounts', auth, wrap(async (req) => {
  let { gameName, tagLine, region } = req.body || {};
  gameName = String(gameName || '').trim();
  tagLine = String(tagLine || '').trim().replace(/^#/, '');
  region = String(region || '').toUpperCase();
  if (gameName.length < 3 || gameName.length > 16) throw new Error('Jméno (Riot ID) musí mít 3–16 znaků.');
  if (!/^[\p{L}\p{N}]{2,5}$/u.test(tagLine)) throw new Error('Tag musí mít 2–5 písmen/číslic (např. EUNE).');
  if (!config.regions.includes(region)) throw new Error('Neplatný region.');
  const accounts = getAccounts(req.user.id);
  if (accounts.length >= 3) throw new Error('Můžeš mít maximálně 3 účty.');

  const lookup = await riot.lookupRiotId(gameName, tagLine);
  if (lookup.notFound) throw new Error(`Účet ${gameName}#${tagLine} neexistuje.`);
  if (lookup.gameName) { gameName = lookup.gameName; tagLine = lookup.tagLine; }

  const makeMain = region === config.mainRegion && !accounts.some((a) => a.is_main) ? 1 : 0;
  try {
    db.prepare(`INSERT INTO lol_accounts (user_id, game_name, tag_line, region, puuid, is_main, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(req.user.id, gameName, tagLine, region, lookup.puuid || null, makeMain, Date.now());
    ranks.ensureFresh(req.user.id, 0);   // rank nového účtu načíst na pozadí
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new Error('Tento účet už je přidaný (u tebe nebo u jiného hráče).');
    throw e;
  }
  return { accounts: getAccounts(req.user.id) };
}));

app.delete('/api/me/accounts/:id', auth, wrap((req) => {
  const acc = db.prepare('SELECT * FROM lol_accounts WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!acc) throw new Error('Účet nenalezen.');
  if (acc.is_main && game.getUserStatus(req.user.id).activeMatch) throw new Error('Hlavní účet nejde odebrat během zápasu.');
  db.prepare('DELETE FROM lol_accounts WHERE id = ?').run(acc.id);
  if (acc.is_main) {
    const next = db.prepare('SELECT id FROM lol_accounts WHERE user_id = ? AND region = ? ORDER BY id LIMIT 1')
      .get(req.user.id, config.mainRegion);
    if (next) db.prepare('UPDATE lol_accounts SET is_main = 1 WHERE id = ?').run(next.id);
    else game.leaveQueue(req.user.id);
  }
  return { accounts: getAccounts(req.user.id) };
}));

app.post('/api/me/accounts/:id/main', auth, wrap((req) => {
  const acc = db.prepare('SELECT * FROM lol_accounts WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!acc) throw new Error('Účet nenalezen.');
  if (acc.region !== config.mainRegion) throw new Error(`Hlavní účet musí být ${config.mainRegion}.`);
  db.transaction(() => {
    db.prepare('UPDATE lol_accounts SET is_main = 0 WHERE user_id = ?').run(req.user.id);
    db.prepare('UPDATE lol_accounts SET is_main = 1 WHERE id = ?').run(acc.id);
  })();
  return { accounts: getAccounts(req.user.id) };
}));

app.delete('/api/me/streams/:platform', auth, wrap((req) => {
  if (!streams.PLATFORMS[req.params.platform]) throw new Error('Neznámá platforma.');
  streams.unlink(req.user.id, req.params.platform);
  return { streams: streams.linksFor(req.user.id) };
}));

app.get('/api/users/:id', wrap(async (req) => {
  const u = getUser(req.params.id);
  if (!u) throw Object.assign(new Error('Hráč neexistuje.'), { status: 404 });
  // rank z Riot API a stav streamu (obojí max ~3 s, jinak z cache)
  await Promise.all([ranks.ensureFresh(u.id), streams.ensureFresh([u.id])]);
  const stats = db.prepare(`SELECT COUNT(*) games, SUM(p.win) wins, SUM(p.kills) kills, SUM(p.deaths) deaths,
      SUM(p.assists) assists, AVG(p.cs) cs, AVG(p.damage) damage, AVG(p.vision) vision
    FROM match_players p JOIN matches m ON m.id = p.match_id WHERE p.user_id = ? AND m.status = 'finished'`).get(u.id);
  const roles = db.prepare(`SELECT p.role, COUNT(*) games, SUM(p.win) wins FROM match_players p JOIN matches m ON m.id = p.match_id
    WHERE p.user_id = ? AND m.status = 'finished' GROUP BY p.role ORDER BY games DESC`).all(u.id);
  const champions = db.prepare(`SELECT p.champion, COUNT(*) games, SUM(p.win) wins FROM match_players p JOIN matches m ON m.id = p.match_id
    WHERE p.user_id = ? AND m.status = 'finished' AND p.champion IS NOT NULL GROUP BY p.champion ORDER BY games DESC LIMIT 5`).all(u.id);
  const history = db.prepare(`SELECT m.id, m.status, m.winner, m.created_at, m.game_duration, p.team, p.role, p.is_captain,
      p.champion, p.kills, p.deaths, p.assists, p.cs, p.win, p.elo_before, p.elo_after
    , m.left_by, m.leave_forgiven_at FROM match_players p JOIN matches m ON m.id = p.match_id
    WHERE p.user_id = ? AND (m.status != 'cancelled' OR m.left_by = p.user_id)
    ORDER BY m.id DESC LIMIT 20`).all(u.id);
  const rank = db.prepare('SELECT COUNT(*) + 1 r FROM users WHERE elo > ? AND wins + losses > 0').get(u.elo).r;
  const isMe = req.session.userId === u.id;
  return {
    user: { id: u.id, username: u.username, avatar: u.avatar, elo: u.elo, wins: u.wins, losses: u.losses, created_at: u.created_at,
      main_role: u.main_role, secondary_role: u.secondary_role },
    rank: u.wins + u.losses > 0 ? rank : null,
    accounts: getAccounts(u.id), stats, agg: statsLib.playerStats(u.id), roles, champions, history, isMe,
    eloAdjustments: db.prepare(`SELECT id, kind, amount, reason, at, elo_before, elo_after FROM elo_adjustments
      WHERE user_id = ? ORDER BY at DESC LIMIT 20`).all(u.id),
    streams: streams.linksFor(u.id),
  };
}));

app.get('/api/stats', wrap(() => ({ players: statsLib.allPlayerStats() })));

app.get('/api/leaderboard', wrap(() => ({
  players: db.prepare(`SELECT id, username, avatar, elo, wins, losses FROM users WHERE wins + losses > 0
    ORDER BY elo DESC, wins DESC LIMIT 200`).all(),
})));

function matchSummary(m) {
  const players = db.prepare(`SELECT p.user_id, p.team, p.role, p.is_captain, u.username, u.avatar
    FROM match_players p JOIN users u ON u.id = p.user_id WHERE p.match_id = ?`).all(m.id);
  return { id: m.id, status: m.status, winner: m.winner, created_at: m.created_at, finished_at: m.finished_at, players };
}
app.get('/api/matches', wrap(() => ({
  active: db.prepare(`SELECT * FROM matches WHERE status IN ('in_progress','awaiting_confirm','disputed') ORDER BY id DESC`).all().map(matchSummary),
  recent: db.prepare(`SELECT * FROM matches WHERE status IN ('finished','cancelled') ORDER BY id DESC LIMIT 30`).all().map(matchSummary),
})));

// Hodnocení výkonu 0–10 a bonus ela: u dohraného zápasu uložené, u nahraného (nepotvrzeného) replaye spočítané
function matchPerfFor(m, players, pending) {
  if (m.status === 'finished') {
    if (!players.some((p) => p.perf != null)) return null;
    return Object.fromEntries(players.map((p) => [p.user_id, { score: p.perf, bonus: p.perf_bonus }]));
  }
  if (!pending?.stats) return null;
  const pf = perf.matchPerf(players.map((p) => ({ ...pending.stats[p.user_id], user_id: p.user_id, team: p.team, role: p.role })));
  if (!pf) return null;
  const projected = (m.elo_rules || 1) >= 2 && config.elo.perfCap > 0;
  return Object.fromEntries([...pf].map(([id, x]) => [id, { score: x.score, bonus: projected ? x.bonus : null }]));
}

// Hráči, kteří podle replaye hráli jiného championa, než jim kapitán vybral v draftu
function champMismatch(m, players, pending) {
  const picks = champdraft.picksOf(m.id);
  if (!picks) return [];
  const norm = (c) => String(c || '').toLowerCase();
  const out = [];
  for (const p of players) {
    const drafted = picks[p.team]?.[p.role];
    const played = m.status === 'finished' ? p.champion : pending?.stats?.[p.user_id]?.champion;
    if (drafted && played && norm(drafted) !== norm(played)) out.push({ userId: p.user_id, username: p.username, drafted, played });
  }
  return out;
}

app.get('/api/matches/:id', wrap(async (req) => {
  const m = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
  if (!m) throw Object.assign(new Error('Zápas neexistuje.'), { status: 404 });
  const uid = req.session.userId;
  const admin = uid && isAdmin(uid);
  const players = db.prepare(`SELECT p.*, u.username, u.avatar, u.elo AS current_elo,
      (SELECT game_name || '#' || tag_line FROM lol_accounts a WHERE a.user_id = p.user_id AND a.is_main = 1) AS riot_id
    FROM match_players p JOIN users u ON u.id = p.user_id WHERE p.match_id = ?
    ORDER BY CASE p.role WHEN 'TOP' THEN 1 WHEN 'JUNGLE' THEN 2 WHEN 'MID' THEN 3 WHEN 'ADC' THEN 4 ELSE 5 END`).all(m.id);
  const me = players.find((p) => p.user_id === uid);
  const myTeam = me?.team || null;
  const captainSide = m.blue_captain === uid ? 'BLUE' : m.red_captain === uid ? 'RED' : null;
  const pending = m.pending_json ? JSON.parse(m.pending_json) : null;
  const loserCaptain = pending ? (pending.winner === 'BLUE' ? m.red_captain : m.blue_captain) : null;
  const voice = m.voice_json ? JSON.parse(m.voice_json) : null;
  const live = !['finished', 'cancelled'].includes(m.status);
  const draft = m.draft_json ? JSON.parse(m.draft_json) : null;
  if (m.status === 'in_progress') {     // v lobby ukážeme, kdo právě streamuje
    await streams.ensureFresh(players.map((p) => p.user_id), 2000);
    for (const p of players) p.stream = streams.liveFor(p.user_id);
  }

  return {
    match: {
      id: m.id, status: m.status, winner: m.winner, captainRole: m.captain_role,
      blueCaptain: m.blue_captain, redCaptain: m.red_captain,
      created_at: m.created_at, finished_at: m.finished_at, duration: m.game_duration,
      lobby: (me || admin) && live ? { name: m.lobby_name, password: m.lobby_password } : null,
      lobbyHost: m.lobby_host ? { id: m.lobby_host, username: players.find((p) => p.user_id === m.lobby_host)?.username || m.lobby_host } : null,
      voice: live && voice ? (admin ? voice : myTeam ? { [myTeam]: voice[myTeam] } : null) : null,
      pending: pending && (me || admin) ? { winner: pending.winner, duration: pending.duration, stats: pending.stats } : null,
      reportedBy: m.reported_by, loserCaptain, draftLog: draft?.log || [],
      cancelVote: me ? results.cancelVoteState(m, uid) : null,
      cancelReason: m.status === 'cancelled' && m.cancel_request ? JSON.parse(m.cancel_request).reason : null,
      cancelAuto: m.status === 'cancelled' && m.cancel_request ? !!JSON.parse(m.cancel_request).auto : false,
      leftBy: m.left_by ? { id: m.left_by, username: players.find((p) => p.user_id === m.left_by)?.username || m.left_by } : null,
      leaveForgiven: !!m.leave_forgiven_at,
      leaveInfo: me && m.status === 'in_progress' ? results.leaveInfo(m.id, uid) : null,
      champDraft: champdraft.state(m.id, m, uid),
      champMismatch: champMismatch(m, players, pending),
      eloRules: m.elo_rules || 1,
      perf: matchPerfFor(m, players, pending),
    },
    players,
    viewer: {
      isParticipant: !!me, myTeam, captainSide, isAdmin: !!admin,
      canUpload: ['in_progress', 'disputed'].includes(m.status) && ((!!captainSide && champdraft.isDone(m.id)) || !!admin),
      canConfirm: m.status === 'awaiting_confirm' && (uid === loserCaptain || !!admin),
    },
  };
}));

// Scouting: 5 hráčů jednoho týmu – rank, top 5 soloq championů, top 5 inhouse championů na roli v tomto zápase
app.get('/api/matches/:id/scout', auth, wrap(async (req) => {
  const m = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
  if (!m) throw Object.assign(new Error('Zápas neexistuje.'), { status: 404 });
  const side = req.query.side === 'RED' ? 'RED' : 'BLUE';
  const players = db.prepare(`SELECT p.user_id, p.role, u.username, u.avatar FROM match_players p
    JOIN users u ON u.id = p.user_id WHERE p.match_id = ? AND p.team = ?`).all(m.id, side)
    .sort((a, b) => config.roles.indexOf(a.role) - config.roles.indexOf(b.role));

  await Promise.all(players.map((p) => ranks.ensureFresh(p.user_id, 2500)));   // rank + PUUID

  const mainAcc = db.prepare('SELECT * FROM lol_accounts WHERE user_id = ? ORDER BY is_main DESC, id LIMIT 1');
  const inhChamps = db.prepare(`SELECT p.champion, COUNT(*) AS games, SUM(p.win) AS wins FROM match_players p
    JOIN matches m ON m.id = p.match_id WHERE p.user_id = ? AND p.role = ? AND m.status = 'finished' AND p.champion IS NOT NULL
    GROUP BY p.champion ORDER BY games DESC, wins DESC LIMIT 5`);
  const inhTotal = db.prepare(`SELECT COUNT(*) AS games, COALESCE(SUM(p.win), 0) AS wins FROM match_players p
    JOIN matches m ON m.id = p.match_id WHERE p.user_id = ? AND p.role = ? AND m.status = 'finished'`);

  const out = players.map((p) => {
    const acc = mainAcc.get(p.user_id);
    return {
      user: { id: p.user_id, username: p.username, avatar: p.avatar },
      role: p.role,
      account: acc ? { game_name: acc.game_name, tag_line: acc.tag_line, region: acc.region, rank: ranks.parse(acc.rank_json) } : null,
      soloq: acc?.puuid ? { champions: soloq.topChampions(acc.puuid), ...soloq.status(acc.puuid) } : null,
      inhouse: { ...inhTotal.get(p.user_id, p.role), champions: inhChamps.all(p.user_id, p.role) },
    };
  });
  soloq.prioritize(players.map((p) => mainAcc.get(p.user_id)).filter((a) => a?.puuid));
  return { side, riotApi: !!config.riotApiKey, since: soloq.SEASON_START, players: out };
}));

app.post('/api/matches/:id/result', auth, upload.single('rofl'), wrap((req) => (
  results.uploadResult(Number(req.params.id), req.user.id, req.file?.buffer, isAdmin(req.user.id))
)));
app.post('/api/matches/:id/confirm', auth, wrap((req) => results.confirmResult(Number(req.params.id), req.user.id, isAdmin(req.user.id))));
app.post('/api/matches/:id/dispute', auth, wrap((req) => results.disputeResult(Number(req.params.id), req.user.id, isAdmin(req.user.id))));
app.post('/api/matches/:id/cancel-vote', auth, wrap((req) => (
  results.voteCancel(Number(req.params.id), req.user.id, req.body?.vote !== false, req.body?.reason)
)));
app.post('/api/matches/:id/lobby-host', auth, wrap((req) => game.rerollLobbyHost(Number(req.params.id), req.user.id, isAdmin(req.user.id))));
app.post('/api/matches/:id/leave', auth, wrap((req) => results.leaveMatch(Number(req.params.id), req.user.id)));
app.post('/api/matches/:id/cancel', auth, wrap((req) => {
  if (!isAdmin(req.user.id)) throw Object.assign(new Error('Jen pro adminy.'), { status: 403 });
  return results.cancelMatch(Number(req.params.id));
}));

// ─────────────── Admin: opravy zápasů (i dohraných) ───────────────
const adminGuard = (req) => { if (!isAdmin(req.user.id)) throw Object.assign(new Error('Jen pro adminy.'), { status: 403 }); };
app.post('/api/admin/matches/:id/winner', auth, wrap((req) => {
  adminGuard(req);
  return results.adminSetWinner(Number(req.params.id), String(req.body?.winner || '').toUpperCase());
}));
app.post('/api/admin/matches/:id/rofl', auth, upload.single('rofl'), wrap((req) => {
  adminGuard(req);
  return results.adminReplaceRofl(Number(req.params.id), req.file?.buffer);
}));
app.delete('/api/admin/matches/:id', auth, wrap((req) => {
  adminGuard(req);
  return results.adminDeleteMatch(Number(req.params.id));
}));

// ─────────────── Admin: testování ───────────────
function adminOnly(req, res, next) {
  if (!isAdmin(req.user.id)) return res.status(403).json({ error: 'Jen pro adminy.' });
  next();
}
// ─────────────── Admin: hráči, pauzy a bany ───────────────
app.get('/api/admin/users', auth, adminOnly, wrap(() => {
  const online = game.onlineUserIds();
  const rows = db.prepare(`SELECT u.id, u.username, u.discord_name, u.avatar, u.elo, u.wins, u.losses, u.created_at, u.last_seen,
      u.main_role, u.ban_until, u.ban_permanent, u.ban_reason, u.ban_by, u.ban_at,
      (SELECT b.username FROM users b WHERE b.id = u.ban_by) AS ban_by_name,
      (SELECT game_name || '#' || tag_line FROM lol_accounts a WHERE a.user_id = u.id AND a.is_main = 1) AS riot_id
    FROM users u WHERE u.id NOT LIKE 'bot-%'`).all();
  return {
    users: rows.map((u) => ({
      id: u.id, username: u.username, discord_name: u.discord_name, avatar: u.avatar, elo: u.elo, wins: u.wins, losses: u.losses,
      created_at: u.created_at, last_seen: u.last_seen, main_role: u.main_role, riot_id: u.riot_id,
      online: online.has(u.id), status: game.getUserStatus(u.id), isAdmin: isAdmin(u.id),
      ban: bans.active(u) && { ...bans.active(u), byName: u.ban_by_name },
    })).sort((a, b) => (b.online - a.online) || ((b.last_seen || b.created_at) - (a.last_seen || a.created_at))),
  };
}));
app.post('/api/admin/users/:id/ban', auth, adminOnly, wrap((req) => {
  const u = getUser(req.params.id);
  if (!u) throw Object.assign(new Error('Hráč neexistuje.'), { status: 404 });
  if (isAdmin(u.id)) throw new Error('Adminovi trest dát nejde.');
  const type = req.body?.type === 'ban' ? 'ban' : 'pause';
  const reason = String(req.body?.reason || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  const ban = bans.set(u.id, { type, minutes: req.body?.minutes, reason }, req.user.id);
  game.kick(u.id);
  bot.dm(u.id, `⛔ ${bans.message(ban)}`);
  return { ban };
}));
app.post('/api/admin/users/:id/unban', auth, adminOnly, wrap((req) => {
  const u = getUser(req.params.id);
  if (!u) throw Object.assign(new Error('Hráč neexistuje.'), { status: 404 });
  if (!bans.active(u)) return { ok: true };
  bans.clear(u.id);
  io.to(game.userRoom(u.id)).emit('me_changed');
  bot.dm(u.id, '✅ Trest ti byl zrušen, můžeš zase hrát.');
  return { ok: true };
}));

// Elo hráče: přehled, ruční úprava / reset, vrácení úpravy, odpuštění opuštění zápasu
app.get('/api/admin/users/:id/elo', auth, adminOnly, wrap((req) => results.adminEloInfo(req.params.id)));
app.post('/api/admin/users/:id/elo', auth, adminOnly, wrap((req) => results.adminAdjustElo(req.params.id, req.body || {}, req.user.id)));
app.delete('/api/admin/elo-adjustments/:id', auth, adminOnly, wrap((req) => results.adminRevertElo(Number(req.params.id))));
app.post('/api/admin/matches/:id/forgive-leave', auth, adminOnly, wrap((req) => results.adminForgiveLeave(Number(req.params.id), req.user.id)));

app.post('/api/admin/bots/fill', auth, adminOnly, wrap((req) => testbots.fillQueue(req.user.id)));
app.post('/api/admin/bots/add', auth, adminOnly, wrap((req) => testbots.addBot(String(req.body?.role || ''))));
app.post('/api/admin/bots/cleanup', auth, adminOnly, wrap(() => testbots.cleanup()));
app.get('/api/admin/matches/:id/test-rofl', auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const winner = String(req.query.winner || '').toUpperCase();
  const hasBots = db.prepare(`SELECT 1 FROM match_players WHERE match_id = ? AND user_id LIKE 'bot-%'`).get(id);
  if (!hasBots) return res.status(400).json({ error: 'Testovací replay jde jen pro zápasy s boty.' });
  try {
    const buf = buildTestRofl(id, winner);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="test-zapas-${id}-${winner}.rofl"`);
    res.send(buf);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/admin/rofl-check', auth, adminOnly, upload.single('rofl'), wrap((req) => {
  if (!req.file?.buffer?.length) throw new Error('Chybí soubor .rofl.');
  const r = parseRofl(req.file.buffer);
  return { ...r, sizeMB: Math.round((req.file.size / 1048576) * 10) / 10 };
}));

app.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Soubor je moc velký.' });
  console.error(err);
  res.status(500).json({ error: 'Chyba serveru.' });
});

// ─────────────── Socket.IO ───────────────
io.on('connection', (socket) => {
  const uid = socket.request.session?.userId;
  const user = uid && getUser(uid);
  if (user) {
    socket.join(game.userRoom(uid));
    game.onConnect(socket, uid);
    db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(Date.now(), uid);
  }
  socket.emit('queue_state', game.queueSnapshot());

  const handle = (event, fn, needAuth = true) => socket.on(event, (data, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    if (needAuth && !user) return cb({ error: 'Nejsi přihlášený.' });
    try { cb(fn(data || {}) || { ok: true }); } catch (e) { cb({ error: e.message }); }
  });

  handle('queue_join', ({ role }) => game.joinQueue(uid, role));
  handle('queue_leave', () => { game.leaveQueue(uid); });
  handle('ready_respond', ({ id, accept }) => { game.respondReady(uid, id, !!accept); });
  handle('draft_join', ({ id }) => game.draftJoin(socket, uid, String(id)), false);
  handle('draft_action', ({ id, ...action }) => { game.draftAction(uid, String(id), action); });
  handle('draft_chat', ({ id, channel, text }) => { game.draftChat(uid, String(id), channel, text); });
  handle('match_join', ({ id }) => { socket.join(`match:${Number(id)}`); }, false);
  handle('champ_action', ({ id, ...a }) => champdraft.action(uid, id, a));
  handle('match_leave', ({ id }) => { socket.leave(`match:${Number(id)}`); }, false);

  socket.on('disconnect', () => { if (user) game.onDisconnect(uid); });
});

server.listen(config.port, () => {
  console.log(`INHOUSE běží na ${config.baseUrl} (port ${config.port})${config.devLogin ? ' – DEV_LOGIN zapnutý' : ''}`);
  console.log(`Databáze: ${db.file}`);
});
bot.start().catch((e) => console.error('[bot] start selhal:', e.message));
soloq.start();
streams.start({
  activeUserIds: () => [...game.draftUserIds(), ...db.prepare(`SELECT p.user_id FROM match_players p
    JOIN matches m ON m.id = p.match_id WHERE m.status = 'in_progress'`).pluck().all()],
  onChange: (ids) => {
    game.refreshDrafts(ids);
    const q = db.prepare(`SELECT DISTINCT p.match_id FROM match_players p JOIN matches m ON m.id = p.match_id
      WHERE m.status = 'in_progress' AND p.user_id IN (${ids.map(() => '?').join(',')})`);
    for (const id of q.pluck().all(...ids)) game.emitMatchUpdate(id);
  },
});

// Railway při redeployi posílá SIGTERM – zavřeme spojení a databázi čistě
let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} – vypínám…`);
  streams.stop();
  io.close();
  server.close();
  bot.stop().finally(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
