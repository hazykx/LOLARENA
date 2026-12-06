// Vyrobí FALEŠNÝ .rofl pro zápas – jen pro testování nahrávání výsledku.
const crypto = require('crypto');
const db = require('./db');

const CHAMPS = ['Ahri', 'Garen', 'LeeSin', 'Jinx', 'Thresh', 'Darius', 'Viego', 'Syndra', 'Kaisa', 'Nautilus'];
const rnd = (a, b) => String(a + crypto.randomInt(b - a));

function buildTestRofl(matchId, winner) {
  if (!['BLUE', 'RED'].includes(winner)) throw new Error('Vítěz musí být BLUE nebo RED.');
  const picks = require('./champdraft').picksOf(matchId);      // championi z draftu na webu, pokud byl
  const players = db.prepare(`SELECT p.team, p.role, a.game_name, a.tag_line FROM match_players p
    JOIN lol_accounts a ON a.user_id = p.user_id AND a.is_main = 1 WHERE p.match_id = ?`).all(matchId);
  if (players.length !== 10) throw new Error(`Zápas ${matchId} nemá 10 hráčů s hlavním účtem.`);

  const stats = players.map((p, i) => ({
    NAME: p.game_name, RIOT_ID_GAME_NAME: p.game_name, RIOT_ID_TAG_LINE: p.tag_line,
    TEAM: p.team === 'BLUE' ? '100' : '200', WIN: p.team === winner ? 'Win' : 'Fail',
    SKIN: picks?.[p.team]?.[p.role] || CHAMPS[i], TEAM_POSITION: p.role,
    CHAMPIONS_KILLED: rnd(0, 15), NUM_DEATHS: rnd(0, 10), ASSISTS: rnd(0, 20),
    MINIONS_KILLED: rnd(20, 250), NEUTRAL_MINIONS_KILLED: rnd(0, 40), GOLD_EARNED: rnd(6000, 16000),
    TOTAL_DAMAGE_DEALT_TO_CHAMPIONS: rnd(5000, 40000), VISION_SCORE: rnd(5, 80),
  }));
  const meta = Buffer.from(JSON.stringify({
    gameLength: 1800000 + crypto.randomInt(600000), gameVersion: 'TEST', lastGameChunkId: 1, lastKeyFrameId: 1,
    statsJson: JSON.stringify(stats),
  }), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(meta.length);
  // náhodná výplň, aby měl každý vygenerovaný soubor jiný hash
  return Buffer.concat([Buffer.from('RIOT\0\0'), Buffer.alloc(400), crypto.randomBytes(16), meta, len]);
}

module.exports = { buildTestRofl };
