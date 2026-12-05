// Ikony championů a rolí z CommunityDragonu (https://raw.communitydragon.org).
// Web je stáhne sám, uloží na disk (volume) a posílá je ze své domény:
// rychlejší, funguje i při výpadku CommunityDragonu a IP adresy hráčů nejdou třetí straně.
const fs = require('fs');
const path = require('path');
const db = require('./db');

const ORIGIN = process.env.CDRAGON_BASE || 'https://raw.communitydragon.org/latest/plugins';
const GAME_DATA = `${ORIGIN}/rcp-be-lol-game-data/global/default/v1`;
const STATIC = `${ORIGIN}/rcp-fe-lol-static-assets/global/default/svg`;
const CACHE_DIR = path.join(path.dirname(db.file), 'cdragon-cache');
const DAY = 86400;
const POSITIONS = ['top', 'jungle', 'middle', 'bottom', 'utility'];

fs.mkdirSync(CACHE_DIR, { recursive: true });

// Povolené soubory: klíč v URL /cdn/… → zdroj, typ, jak dlouho platí cache
function resolve(key) {
  let m;
  if (key === 'champions-v2.json') {
    return { url: `${GAME_DATA}/champion-summary.json`, type: 'application/json', ttl: DAY, transform: compactChampions };
  }
  if ((m = key.match(/^champion\/(\d{1,4})\.png$/))) {
    return { url: `${GAME_DATA}/champion-icons/${m[1]}.png`, type: 'image/png', ttl: 3 * DAY };
  }
  if ((m = key.match(/^position\/([a-z]+)\.svg$/)) && POSITIONS.includes(m[1])) {
    return { url: `${STATIC}/position-${m[1]}.svg`, type: 'image/svg+xml', ttl: 30 * DAY };
  }
  return null;
}

// champion-summary.json obsahuje i varianty z herních módů (např. Jade_Garen, id 60086) se stejným
// jménem a starými ikonami – necháme jen běžné championy a pošleme jen to, co web potřebuje
function compactChampions(buf) {
  const list = JSON.parse(buf.toString('utf8'));
  const out = list
    .filter((c) => c.id > 0 && c.id < 10000 && !String(c.alias).includes('_'))
    .map((c) => ({ id: c.id, alias: c.alias, name: c.name }));
  return Buffer.from(JSON.stringify(out));
}

const inflight = new Map();

async function download(key, src) {
  const r = await fetch(src.url, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`CommunityDragon vrátil ${r.status}`);
  let buf = Buffer.from(await r.arrayBuffer());
  if (src.transform) buf = src.transform(buf);
  const file = path.join(CACHE_DIR, key.replace(/\//g, '__'));
  await fs.promises.writeFile(`${file}.tmp`, buf);
  await fs.promises.rename(`${file}.tmp`, file);
  return buf;
}

async function get(key) {
  const src = resolve(key);
  if (!src) return null;
  const file = path.join(CACHE_DIR, key.replace(/\//g, '__'));
  let stat = null;
  try { stat = await fs.promises.stat(file); } catch { /* ještě není v cache */ }
  const fresh = stat && (Date.now() - stat.mtimeMs) / 1000 < src.ttl;
  if (fresh) return { body: await fs.promises.readFile(file), type: src.type, ttl: src.ttl };

  if (!inflight.has(key)) {
    inflight.set(key, download(key, src).finally(() => inflight.delete(key)));
  }
  try {
    return { body: await inflight.get(key), type: src.type, ttl: src.ttl };
  } catch (e) {
    if (stat) return { body: await fs.promises.readFile(file), type: src.type, ttl: 3600 }; // starší kopie je lepší než nic
    throw e;
  }
}

function handler(req, res) {
  const key = String(req.params[0] || '');
  get(key).then((r) => {
    if (!r) return res.status(404).end();
    res.set({
      'Content-Type': r.type,
      'Cache-Control': `public, max-age=${Math.min(r.ttl, DAY)}`,
      'X-Content-Type-Options': 'nosniff',
      // SVG z cizího zdroje nesmí na naší doméně spouštět skripty
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    });
    res.send(r.body);
  }).catch((e) => {
    console.warn(`[cdragon] ${key}: ${e.message}`);
    res.status(502).end();
  });
}

module.exports = { handler };
