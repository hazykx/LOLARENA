// Testovací boti pro adminy: doplní frontu, hru přijmou a v draftu volí sami (logika je v game.js).
const db = require('./db');
const config = require('./config');
const game = require('./game');
const bot = require('./bot');

const userErr = (msg) => Object.assign(new Error(msg), { status: 400 });

function ensureBot(n, role) {
  const id = `bot-${n}`;
  db.prepare(`INSERT INTO users (id, username, discord_name, avatar, created_at, main_role) VALUES (?, ?, ?, NULL, ?, ?)
    ON CONFLICT(id) DO UPDATE SET main_role = excluded.main_role`).run(id, `Bot ${n}`, `Bot ${n}`, Date.now(), role);
  if (!db.prepare('SELECT 1 FROM lol_accounts WHERE user_id = ?').get(id)) {
    db.prepare(`INSERT INTO lol_accounts (user_id, game_name, tag_line, region, is_main, created_at)
      VALUES (?, ?, 'BOT', 'EUNE', 1, ?)`).run(id, `TestBot${n}`, Date.now());
  }
  return id;
}

const isFree = (id) => {
  const s = game.getUserStatus(id);
  return !s.queue && !s.readyCheck && !s.draft && !s.activeMatch;
};

// Doplní volná místa ve frontě (do 2 hráčů na roli). Admin musí být sám ve frontě.
function fillQueue(adminId) {
  if (!game.isInQueue(adminId)) throw userErr('Nejdřív se připoj do fronty, boti doplní zbytek.');
  const entries = game.queueSnapshot().entries;
  let n = 1;
  let added = 0;
  for (const role of config.roles) {
    let have = entries.filter((e) => e.role === role).length;
    while (have < 2) {
      while (!isFree(`bot-${n}`)) n++;
      game.joinQueue(ensureBot(n, role), role);
      have++; added++; n++;
    }
  }
  return { added };
}

// Přidá jednoho bota na zvolenou roli – i když je plná, pak čeká v pořadí (test fronty s víc hráči na roli).
// Když boti zaplní všech 10 míst, hra začne i bez admina (boti ji odehrají sami, smaže ji „Smazat testovací data“).
function addBot(role) {
  if (!config.roles.includes(role)) throw userErr('Neznámá role.');
  let n = 1;
  while (!isFree(`bot-${n}`)) n++;
  const id = ensureBot(n, role);
  game.joinQueue(id, role);
  const entries = game.queueSnapshot().entries;
  const me = entries.find((e) => e.user.id === id);
  const waiting = me && !me.slot ? entries.filter((e) => e.role === role && !e.slot).findIndex((e) => e.user.id === id) + 1 : 0;
  return { name: `Bot ${n}`, role, waiting, started: !me };
}

// Smaže boty a všechny zápasy s nimi. Skutečným hráčům vrátí elo a výhry/prohry z těchto zápasů.
function cleanup() {
  if (game.anyInGame(game.isBot)) throw userErr('Boti jsou právě v potvrzení hry nebo v draftu. Počkej, až skončí.');
  const removed = game.removeFromQueue(game.isBot);
  const matches = db.prepare(`SELECT DISTINCT m.* FROM matches m JOIN match_players p ON p.match_id = m.id
    WHERE p.user_id LIKE 'bot-%'`).all();

  db.transaction(() => {
    for (const m of matches) db.prepare('DELETE FROM matches WHERE id = ?').run(m.id);
    db.prepare(`DELETE FROM lol_accounts WHERE user_id LIKE 'bot-%'`).run();
    db.prepare(`DELETE FROM users WHERE id LIKE 'bot-%'`).run();
  })();
  require('./results').recomputeElo();     // elo hráčů bez zápasů s boty

  for (const m of matches) {
    if (!['finished', 'cancelled'].includes(m.status)) bot.deleteMatchVoice(m.voice_json);
  }
  game.broadcastQueue();
  return { matches: matches.length, queue: removed };
}

module.exports = { fillQueue, addBot, cleanup };
