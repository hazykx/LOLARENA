// Tresty od adminů: pauza od hraní (do daného času) nebo ban (natrvalo).
// Hráč s trestem se nedostane do fronty – na webu ani přes Discord.
const db = require('./db');

const fmt = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit',
});
const MAX_MINUTES = 60 * 24 * 365;

// Z řádku users: { type: 'ban' | 'pause', until, reason, by, at } nebo null
function active(u) {
  if (!u) return null;
  const base = { reason: u.ban_reason || '', by: u.ban_by || null, at: u.ban_at || null };
  if (u.ban_permanent) return { type: 'ban', until: null, ...base };
  if (u.ban_until && u.ban_until > Date.now()) return { type: 'pause', until: u.ban_until, ...base };
  return null;
}

const get = (userId) => active(db.prepare(
  'SELECT ban_until, ban_permanent, ban_reason, ban_by, ban_at FROM users WHERE id = ?',
).get(userId));

function message(b) {
  const why = b.reason ? ` Důvod: ${b.reason}` : '';
  return b.type === 'ban' ? `Máš ban, do fronty se nedostaneš.${why}` : `Máš pauzu od hraní do ${fmt.format(b.until)}.${why}`;
}

function set(userId, { type, minutes, reason }, byId) {
  const now = Date.now();
  if (type === 'ban') {
    db.prepare('UPDATE users SET ban_permanent = 1, ban_until = NULL, ban_reason = ?, ban_by = ?, ban_at = ? WHERE id = ?')
      .run(reason || null, byId, now, userId);
  } else {
    const m = Math.round(Number(minutes));
    if (!(m >= 1 && m <= MAX_MINUTES)) throw new Error('Neplatná délka pauzy.');
    db.prepare('UPDATE users SET ban_permanent = 0, ban_until = ?, ban_reason = ?, ban_by = ?, ban_at = ? WHERE id = ?')
      .run(now + m * 60000, reason || null, byId, now, userId);
  }
  return get(userId);
}

// Automatická pauza (např. za opuštění zápasu). Nezkrátí delší pauzu ani ban od admina.
function extendPause(userId, minutes, reason) {
  const cur = get(userId);
  const until = Date.now() + minutes * 60000;
  if (cur && (cur.type === 'ban' || cur.until >= until)) return cur;
  db.prepare('UPDATE users SET ban_permanent = 0, ban_until = ?, ban_reason = ?, ban_by = NULL, ban_at = ? WHERE id = ?')
    .run(until, reason, Date.now(), userId);
  return get(userId);
}

function clear(userId) {
  db.prepare('UPDATE users SET ban_permanent = 0, ban_until = NULL, ban_reason = NULL, ban_by = NULL, ban_at = NULL WHERE id = ?').run(userId);
}

module.exports = { active, get, message, set, clear, extendPause };
