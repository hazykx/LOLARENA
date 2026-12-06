// Ikony championů a rolí z CommunityDragonu (https://raw.communitydragon.org).
// Web je stáhne sám, uloží na disk (volume) a posílá je ze své domény:
// rychlejší, funguje i při výpadku CommunityDragonu a IP adresy hráčů nejdou třetí straně.
const fs = require('fs');
const sharp = require('sharp');
const path = require('path');
const db = require('./db');

const ORIGIN = process.env.CDRAGON_BASE || 'https://raw.communitydragon.org/latest/plugins';
const GAME_DATA = `${ORIGIN}/rcp-be-lol-game-data/global/default/v1`;
const STATIC_ROOT = `${ORIGIN}/rcp-fe-lol-static-assets/global/default`;
const STATIC = `${STATIC_ROOT}/svg`;
const TIERS = ['iron', 'bronze', 'silver', 'gold', 'platinum', 'emerald', 'diamond', 'master', 'grandmaster', 'challenger'];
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
  if ((m = key.match(/^rank\/([a-z]+)\.png$/)) && TIERS.includes(m[1])) {
    return { url: `${STATIC_ROOT}/ranked-emblem/emblem-${m[1]}.png`, type: 'image/png', ttl: 30 * DAY, transform: cropEmblem };
  }
  if ((m = key.match(/^rank-mini\/([a-z]+)\.svg$/)) && (TIERS.includes(m[1]) || m[1] === 'unranked')) {
    return { url: `${STATIC_ROOT}/ranked-mini-crests/${m[1]}.svg`, type: 'image/svg+xml', ttl: 30 * DAY };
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

// Emblémy ranků jsou 1280×720 (některé 2560×1440) a emblém je jen malý uprostřed.
// Všechny tiery mají střed na stejném místě, takže stačí jeden výřez (28 % × 38 %, střed 47 %) –
// vyšší tiery zůstanou větší jako v klientu. Výsledek zmenšíme na 240×180.
async function cropEmblem(buf) {
  const img = sharp(buf);
  const { width, height } = await img.metadata();
  const w = Math.round(width * 0.28);
  const h = Math.round(height * 0.38);
  return img.extract({ left: Math.round(width / 2 - w / 2), top: Math.round(height * 0.47 - h / 2), width: w, height: h })
    .resize({ width: 240 }).png({ compressionLevel: 9 }).toBuffer();
}

const inflight = new Map();

async function download(key, src) {
  const r = await fetch(src.url, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`CommunityDragon vrátil ${r.status}`);
  let buf = Buffer.from(await r.arrayBuffer());
  if (src.transform) buf = await src.transform(buf);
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

// Seznam championů pro draft na serveru: [{ id, alias, name }], v paměti na hodinu
let champCache = null;
async function champions() {
  if (champCache && Date.now() - champCache.at < 3600 * 1000) return champCache.list;
  try {
    const r = await get('champions-v2.json');
    const list = JSON.parse(r.body.toString('utf8'));
    if (list.length) champCache = { at: Date.now(), list };
  } catch (e) {
    if (!champCache) throw e;
    console.warn(`[cdragon] seznam championů: ${e.message}`);
  }
  return champCache?.list || [];
}

module.exports = { handler, champions, get };
