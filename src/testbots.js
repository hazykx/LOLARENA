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
    let have = entries.filter((e) => e.slot === role).length;   // včetně FILL hráčů přidělených na roli
    while (have < 2) {
      while (!isFree(`bot-${n}`)) n++;
      game.joinQueue(ensureBot(n, role), role);
      have++; added++; n++;
    }
  }
  return { added };
}

// Smaže boty a všechny zápasy s nimi. Skutečným hráčům vrátí elo a výhry/prohry z těchto zápasů.
function cleanup() {
  if (game.anyInGame(game.isBot)) throw userErr('Boti jsou právě v potvrzení hry nebo v draftu. Počkej, až skončí.');
  const removed = game.removeFromQueue(game.isBot);
  const matches = db.prepare(`SELECT DISTINCT m.* FROM matches m JOIN match_players p ON p.match_id = m.id
    WHERE p.user_id LIKE 'bot-%'`).all();

  db.transaction(() => {
    const undo = db.prepare('UPDATE users SET elo = elo - ?, wins = wins - ?, losses = losses - ? WHERE id = ?');
    for (const m of matches) {
      if (m.status === 'finished') {
        const real = db.prepare(`SELECT * FROM match_players WHERE match_id = ? AND user_id NOT LIKE 'bot-%'`).all(m.id);
        for (const p of real) {
          if (p.elo_after == null) continue;
          undo.run(p.elo_after - p.elo_before, p.win ? 1 : 0, p.win ? 0 : 1, p.user_id);
        }
      }
      db.prepare('DELETE FROM matches WHERE id = ?').run(m.id);
    }
    db.prepare(`DELETE FROM lol_accounts WHERE user_id LIKE 'bot-%'`).run();
    db.prepare(`DELETE FROM users WHERE id LIKE 'bot-%'`).run();
  })();

  for (const m of matches) {
    if (!['finished', 'cancelled'].includes(m.status)) bot.deleteMatchVoice(m.voice_json);
  }
  game.broadcastQueue();
  return { matches: matches.length, queue: removed };
}

module.exports = { fillQueue, cleanup };
