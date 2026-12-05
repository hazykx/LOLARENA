// Streamy: propojení Twitch / Kick účtu přes OAuth (ověří, že kanál patří hráči)
// a kontrola, kdo právě vysílá (app token, bez přístupu k účtu hráče).
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');

const PLATFORMS = {
  twitch: { name: 'Twitch', cfg: config.twitch, url: (login) => `https://www.twitch.tv/${encodeURIComponent(login)}`, batch: 100 },
  kick: { name: 'Kick', cfg: config.kick, url: (slug) => `https://kick.com/${encodeURIComponent(slug)}`, batch: 50 },
};
const MAX_AGE = (Number(process.env.STREAM_CHECK_SECONDS) || 60) * 1000;   // jak často se ověřuje, kdo vysílá

const enabled = (p) => !!(PLATFORMS[p]?.cfg.clientId && PLATFORMS[p]?.cfg.clientSecret);
const available = () => Object.fromEntries(Object.keys(PLATFORMS).map((p) => [p, enabled(p)]));
const redirectUri = (p) => `${config.baseUrl}/auth/${p}/callback`;
const userErr = (msg) => Object.assign(new Error(msg), { status: 400 });

async function http(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* text */ }
  if (!res.ok) {
    const e = new Error(`${res.status} ${(typeof body === 'string' ? body : JSON.stringify(body)).slice(0, 200)}`);
    e.httpStatus = res.status;
    throw e;
  }
  return body;
}
const form = (o) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
  body: new URLSearchParams(o).toString(),
});
const b64url = (buf) => buf.toString('base64url');

// ───────────────────────── propojení (OAuth) ─────────────────────────
function authorizeUrl(p, session) {
  if (!enabled(p)) throw userErr('Tahle platforma zatím není nastavená.');
  const { cfg } = PLATFORMS[p];
  const state = b64url(crypto.randomBytes(18));
  session.streamOAuth = { platform: p, state, at: Date.now() };
  if (p === 'twitch') {
    return `${cfg.authBase}/oauth2/authorize?${new URLSearchParams({
      client_id: cfg.clientId, redirect_uri: redirectUri(p), response_type: 'code',
      scope: '', state, force_verify: 'true',
    })}`;
  }
  // Kick vyžaduje PKCE
  const verifier = b64url(crypto.randomBytes(32));
  session.streamOAuth.verifier = verifier;
  return `${cfg.authBase}/oauth/authorize?${new URLSearchParams({
    client_id: cfg.clientId, response_type: 'code', redirect_uri: redirectUri(p),
    scope: 'user:read channel:read', state,
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  })}`;
}

// Vymění kód za token, zjistí kanál a token hned zase zruší (nic dalšího od hráče nepotřebujeme).
async function channelFromCode(p, code, verifier) {
  const { cfg } = PLATFORMS[p];
  if (p === 'twitch') {
    const tok = await http(`${cfg.authBase}/oauth2/token`, form({
      client_id: cfg.clientId, client_secret: cfg.clientSecret, code,
      grant_type: 'authorization_code', redirect_uri: redirectUri(p),
    }));
    try {
      const r = await http(`${cfg.apiBase}/helix/users`, {
        headers: { Authorization: `Bearer ${tok.access_token}`, 'Client-Id': cfg.clientId },
      });
      const u = r.data?.[0];
      if (!u) throw new Error('Twitch nevrátil účet.');
      return { id: String(u.id), login: u.login, display: u.display_name || u.login };
    } finally {
      http(`${cfg.authBase}/oauth2/revoke`, form({ client_id: cfg.clientId, token: tok.access_token })).catch(() => {});
    }
  }
  const tok = await http(`${cfg.authBase}/oauth/token`, form({
    grant_type: 'authorization_code', client_id: cfg.clientId, client_secret: cfg.clientSecret,
    redirect_uri: redirectUri(p), code_verifier: verifier, code,
  }));
  try {
    const headers = { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' };
    const ch = (await http(`${cfg.apiBase}/public/v1/channels`, { headers })).data?.[0];
    if (!ch?.slug) throw new Error('Kick nevrátil kanál.');
    const user = await http(`${cfg.apiBase}/public/v1/users`, { headers }).then((r) => r.data?.[0]).catch(() => null);
    return { id: String(ch.broadcaster_user_id), login: ch.slug, display: user?.name || ch.slug };
  } finally {
    const q = new URLSearchParams({ token: tok.access_token, token_hint_type: 'access_token' });
    http(`${cfg.authBase}/oauth/revoke?${q}`, form({})).catch(() => {});
  }
}

async function finishLink(p, session, query, userId) {
  const st = session.streamOAuth;
  delete session.streamOAuth;
  if (!PLATFORMS[p] || !st || st.platform !== p || st.state !== query.state || Date.now() - st.at > 10 * 60 * 1000) {
    throw userErr('Propojení vypršelo, zkus to znovu.');
  }
  if (query.error || !query.code) throw userErr('Propojení bylo zrušeno.');

  let ch;
  try {
    ch = await channelFromCode(p, String(query.code), st.verifier);
  } catch (e) {
    console.error(`[streams] ${p} OAuth:`, e.message);
    throw userErr(`${PLATFORMS[p].name} propojení se nepovedlo.`);
  }
  const owner = db.prepare('SELECT user_id FROM stream_links WHERE platform = ? AND channel_id = ?').get(p, ch.id);
  if (owner && owner.user_id !== userId) throw userErr(`Tenhle ${PLATFORMS[p].name} kanál už má propojený jiný hráč.`);
  db.prepare(`INSERT INTO stream_links (user_id, platform, channel_id, login, display_name, linked_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, platform) DO UPDATE SET channel_id = excluded.channel_id, login = excluded.login,
      display_name = excluded.display_name, linked_at = excluded.linked_at`)
    .run(userId, p, ch.id, ch.login, ch.display, Date.now());
  refresh([userId], 0).catch(() => {});
  return ch;
}

function unlink(userId, p) {
  return db.prepare('DELETE FROM stream_links WHERE user_id = ? AND platform = ?').run(userId, p).changes > 0;
}

// ───────────────────────── kdo vysílá ─────────────────────────
const appTokens = {};
async function appToken(p, force = false) {
  const t = appTokens[p];
  if (!force && t && t.exp > Date.now() + 60000) return t.token;
  const { cfg } = PLATFORMS[p];
  const url = p === 'twitch' ? `${cfg.authBase}/oauth2/token` : `${cfg.authBase}/oauth/token`;
  const r = await http(url, form({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'client_credentials' }));
  appTokens[p] = { token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 };
  return r.access_token;
}
async function apiGet(p, url) {
  const { cfg } = PLATFORMS[p];
  const headers = (tok) => (p === 'twitch'
    ? { Authorization: `Bearer ${tok}`, 'Client-Id': cfg.clientId }
    : { Authorization: `Bearer ${tok}`, Accept: 'application/json' });
  try {
    return await http(url, { headers: headers(await appToken(p)) });
  } catch (e) {
    if (e.httpStatus !== 401) throw e;
    return http(url, { headers: headers(await appToken(p, true)) });     // token vypršel
  }
}

const live = new Map();       // "platform:channelId" → { live, title, viewers, startedAt, checkedAt }
const inflight = new Map();   // "platform:channelId" → Promise
const key = (p, id) => `${p}:${id}`;
const renameStmt = db.prepare('UPDATE stream_links SET login = ? WHERE platform = ? AND channel_id = ? AND login != ?');

async function check(p, ids) {
  const { cfg, batch } = PLATFORMS[p];
  for (let i = 0; i < ids.length; i += batch) {
    const chunk = ids.slice(i, i + batch);
    const found = new Map();
    if (p === 'twitch') {
      const q = new URLSearchParams([['first', '100'], ...chunk.map((id) => ['user_id', id])]);
      const r = await apiGet(p, `${cfg.apiBase}/helix/streams?${q}`);
      for (const s of r.data || []) {
        if (s.type !== 'live') continue;
        found.set(String(s.user_id), { title: s.title, viewers: s.viewer_count, startedAt: s.started_at });
        if (s.user_login) renameStmt.run(s.user_login, p, String(s.user_id), s.user_login);
      }
    } else {
      const q = new URLSearchParams(chunk.map((id) => ['broadcaster_user_id', id]));
      const r = await apiGet(p, `${cfg.apiBase}/public/v1/channels?${q}`);
      for (const c of r.data || []) {
        if (c.slug) renameStmt.run(c.slug, p, String(c.broadcaster_user_id), c.slug);
        if (!c.stream?.is_live) continue;
        found.set(String(c.broadcaster_user_id), { title: c.stream_title, viewers: c.stream.viewer_count, startedAt: c.stream.start_time });
      }
    }
    const now = Date.now();
    for (const id of chunk) live.set(key(p, id), { live: found.has(id), ...(found.get(id) || {}), checkedAt: now });
  }
}

function linksOf(userIds) {
  if (!userIds.length) return [];
  return db.prepare(`SELECT * FROM stream_links WHERE user_id IN (${userIds.map(() => '?').join(',')})`).all(...userIds);
}

// Obnoví stav vysílání pro hráče, kterým je údaj starší než maxAge. Vrátí hráče, u kterých se stav změnil.
async function refresh(userIds, maxAge = MAX_AGE) {
  const rows = linksOf([...new Set(userIds)]).filter((l) => enabled(l.platform));
  const before = new Map(rows.map((l) => [l.user_id, liveFor(l.user_id)?.url || null]));
  const waits = [];
  const todo = { twitch: [], kick: [] };
  for (const l of rows) {
    const k = key(l.platform, l.channel_id);
    if (inflight.has(k)) { waits.push(inflight.get(k)); continue; }
    const cur = live.get(k);
    if (!cur || Date.now() - cur.checkedAt >= maxAge) todo[l.platform].push(l.channel_id);
  }
  for (const [p, ids] of Object.entries(todo)) {
    if (!ids.length) continue;
    const uniq = [...new Set(ids)];
    const job = check(p, uniq)
      .catch((e) => console.error(`[streams] ${p}:`, e.message))
      .finally(() => { for (const id of uniq) inflight.delete(key(p, id)); });
    for (const id of uniq) inflight.set(key(p, id), job);
    waits.push(job);
  }
  await Promise.all(waits);
  return rows.map((l) => l.user_id).filter((uid, i, a) => a.indexOf(uid) === i && (liveFor(uid)?.url || null) !== before.get(uid));
}

// Počká na obnovení nejvýš `waitMs` – stránka se kvůli pomalému API nezasekne.
async function ensureFresh(userIds, waitMs = 2500) {
  await Promise.race([refresh(userIds).catch(() => {}), new Promise((r) => setTimeout(r, waitMs))]);
}

function describe(l) {
  const st = live.get(key(l.platform, l.channel_id));
  const P = PLATFORMS[l.platform];
  return {
    platform: l.platform, name: P.name, login: l.login, displayName: l.display_name || l.login,
    url: P.url(l.login),
    live: enabled(l.platform) && st?.live ? { title: st.title || '', viewers: st.viewers ?? null, startedAt: st.startedAt || null } : null,
  };
}

// Všechny propojené kanály hráče (pro profil)
function linksFor(userId) {
  return linksOf([userId]).sort((a, b) => a.platform.localeCompare(b.platform)).map(describe);
}
// Stream, na kterém hráč právě vysílá (pro lobby a draft), jinak null
function liveFor(userId) {
  const s = linksOf([userId]).map(describe).find((x) => x.live);
  return s ? { platform: s.platform, name: s.name, url: s.url, displayName: s.displayName, ...s.live } : null;
}

// Pravidelně kontroluje hráče, kteří jsou právě v draftu nebo v rozehraném zápase.
let loopTimer = null;
function start({ activeUserIds, onChange }) {
  if (!enabled('twitch') && !enabled('kick')) return;
  const tick = async () => {
    try {
      const ids = activeUserIds();
      if (ids.length) {
        const changed = await refresh(ids, MAX_AGE - 5000);
        if (changed.length) onChange(changed);
      }
    } catch (e) {
      console.error('[streams] loop:', e.message);
    }
    loopTimer = setTimeout(tick, MAX_AGE);
  };
  loopTimer = setTimeout(tick, 5000);
  console.log(`[streams] kontrola vysílání: ${Object.entries(available()).filter(([, v]) => v).map(([k]) => k).join(', ')}`);
}
function stop() { clearTimeout(loopTimer); }

module.exports = {
  PLATFORMS, enabled, available, authorizeUrl, finishLink, unlink,
  refresh, ensureFresh, linksFor, liveFor, start, stop,
};
