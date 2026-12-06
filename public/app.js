(() => {
  'use strict';

  const ROLE_LABEL = { TOP: 'Top', JUNGLE: 'Jungle', MID: 'Mid', ADC: 'ADC', SUPPORT: 'Support' };
  const STATUS = {
    in_progress: ['Probíhá', 'run'], awaiting_confirm: ['Čeká na potvrzení', 'warn'],
    disputed: ['Rozporováno', 'bad'], finished: ['Dohráno', 'ok'], cancelled: ['Zrušeno', 'off'],
  };

  // ─────────── ikony ───────────
  const svg = (inner) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
  // Ikony rolí z CommunityDragonu (přes /cdn s cache), barví se přes CSS masku
  const POSITION = { TOP: 'top', JUNGLE: 'jungle', MID: 'middle', ADC: 'bottom', SUPPORT: 'utility' };
  const RIOT_POSITION = { TOP: 'TOP', JUNGLE: 'JUNGLE', MIDDLE: 'MID', BOTTOM: 'ADC', UTILITY: 'SUPPORT' };
  const roleIcon = (r, cls = '') => `<span class="ri ${cls}" role="img" title="${ROLE_LABEL[r] || r}" aria-label="${ROLE_LABEL[r] || r}" style="--icon:url(/cdn/position/${POSITION[r] || 'top'}.svg)"></span>`;
  const IC = {
    crown: svg('<path d="M4.5 17.5h15M5.5 14.5 4.5 7.5l5 3.5L12 5.5l2.5 5.5 5-3.5-1 7z"/>'),
    copy: svg('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>'),
    out: svg('<path d="M14 4.5h3a2.5 2.5 0 0 1 2.5 2.5v10a2.5 2.5 0 0 1-2.5 2.5h-3M10 16l-4-4 4-4M6 12h9.5"/>'),
    send: svg('<path d="M5 12h13M13 6l6 6-6 6"/>'),
    flag: svg('<path d="M6.5 20V4.5M6.5 5.5h11l-2.5 4 2.5 4h-11"/>'),
    star: svg('<path d="M12 4.5l2.3 4.7 5.2.8-3.8 3.6.9 5.1-4.6-2.4-4.6 2.4.9-5.1L4.5 10l5.2-.8z"/>'),
    x: svg('<path d="M7 7l10 10M17 7 7 17"/>'),
    plus: svg('<path d="M12 6v12M6 12h12"/>'),
    check: svg('<path d="M5.5 12.5l4 4 9-9"/>'),
    voice: svg('<path d="M4.5 14v-2a7.5 7.5 0 0 1 15 0v2"/><rect x="3.5" y="13" width="4" height="6.5" rx="1.5"/><rect x="16.5" y="13" width="4" height="6.5" rx="1.5"/>'),
    upload: svg('<path d="M12 16V5M7 10l5-5 5 5M5 19h14"/>'),
    edit: svg('<path d="M14.5 5.5l4 4M4.5 19.5l1-4.5L15.5 5a1.4 1.4 0 0 1 2 0l1.5 1.5a1.4 1.4 0 0 1 0 2L9 18.5z"/>'),
    scout: svg('<circle cx="10.5" cy="10.5" r="5.5"/><path d="M15 15l4.5 4.5"/>'),
    ext: svg('<path d="M14 5h5v5M19 5l-8 8M17 14v4a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 5 18V8.5A1.5 1.5 0 0 1 6.5 7H10"/>'),
    cast: svg('<circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8"/>'),
  };

  // ─────────── streamy ───────────
  // Odkaz na živý stream (v lobby a v draftu)
  const liveLink = (st, label = 'Živě') => (st
    ? `<a class="live-link ${st.platform}" href="${esc(st.url)}" target="_blank" rel="noopener" title="${esc(`${st.name}: ${st.title || st.displayName}`)}"><i class="rec"></i>${esc(label)}</a>`
    : '');
  const viewers = (n) => (n == null ? '' : n >= 1000 ? `${fmtNum(n / 1000)} tis.` : String(n));

  // Championi: alias z replaye (např. MonkeyKing) → { id, name } z CommunityDragonu
  const normChamp = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  let CHAMPS = null;
  let CHAMP_LIST = [];      // podle jména, pro výběr v draftu championů
  let champsP = null;
  async function loadChampions() {
    try {
      const r = await fetch('/cdn/champions-v2.json');
      if (!r.ok) { champsP = null; return; }
      const list = await r.json();
      const m = new Map();
      for (const c of list) m.set(normChamp(c.alias), c);                       // alias z replaye má přednost
      for (const c of list) if (!m.has(normChamp(c.name))) m.set(normChamp(c.name), c);
      CHAMPS = m;
      CHAMP_LIST = list.slice().sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    } catch { champsP = null; /* bez ikon championů */ }
  }
  const ensureChamps = () => (champsP ||= loadChampions());
  const champ = (alias) => CHAMPS?.get(normChamp(alias)) || null;
  const champName = (alias) => champ(alias)?.name || alias || '';

  const S = {
    me: null, accounts: [], status: null, config: null, queue: null, timeOffset: 0, seen: null,
    ready: null, draft: null, draftId: null, chat: { all: [], team: [] }, chatTab: 'all', matchId: null,
  };
  const socket = io();
  const app = document.getElementById('app');

  // Bez menu „Uložit obrázek“ a bez přetahování obrázků
  const isImage = (el) => el instanceof Element && el.closest('img, .av, .champ, .ri');
  document.addEventListener('contextmenu', (e) => { if (isImage(e.target)) e.preventDefault(); });
  document.addEventListener('dragstart', (e) => { if (isImage(e.target)) e.preventDefault(); });

  // ─────────── helpery ───────────
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const now = () => Date.now() + S.timeOffset;
  const syncTime = (serverNow) => { if (serverNow) S.timeOffset = serverNow - Date.now(); };
  const fmtDur = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const fmtDate = (ts) => new Date(ts).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  const sideName = (s) => (s === 'BLUE' ? 'Blue' : 'Red');
  const sideChip = (s) => (s ? `<span class="chip-s ${s === 'BLUE' ? 'blue' : 'red'}">${sideName(s)}</span>` : '');
  // Trest od admina: pauza do času / ban
  const banText = (b) => (b.type === 'ban' ? 'Máš ban, do fronty se nedostaneš.' : `Máš pauzu od hraní do ${fmtDate(b.until)}.`) + (b.reason ? ` Důvod: ${b.reason}` : '');
  const ago = (ts) => {
    if (!ts) return 'nikdy';
    const sec = (Date.now() - ts) / 1000;
    if (sec < 90) return 'právě teď';
    if (sec < 3600) return `před ${Math.round(sec / 60)} min`;
    if (sec < 86400) return `před ${Math.round(sec / 3600)} h`;
    const d = Math.round(sec / 86400);
    return d === 1 ? 'včera' : `před ${d} dny`;
  };
  const statusChip = (s) => `<span class="chip-s ${STATUS[s]?.[1] || 'off'}">${STATUS[s]?.[0] || esc(s)}</span>`;
  const delta = (n) => `<span class="${n >= 0 ? 'plus' : 'minus'}">${n >= 0 ? '+' : '−'}${Math.abs(n)}</span>`;
  const profileHref = (id) => `#/profile/${encodeURIComponent(id)}`;
  const fmtNum = (n, d = 1) => (n == null || !Number.isFinite(n) ? '–' : n.toLocaleString('cs-CZ', { minimumFractionDigits: d, maximumFractionDigits: d }));
  // LoL rank z Riot API: { tier: 'DIAMOND', rank: 'I', lp, wins, losses }
  const APEX = ['MASTER', 'GRANDMASTER', 'CHALLENGER'];
  const TIER_NAME = (t) => t.charAt(0) + t.slice(1).toLowerCase();
  const rankTitle = (r) => `${r.tier}${APEX.includes(r.tier) ? '' : ` ${r.rank}`} – ${r.lp} LP`;
  const rankShort = (r) => `${TIER_NAME(r.tier)}${APEX.includes(r.tier) ? '' : ` ${r.rank}`}, ${r.lp} LP`;
  const rankRecord = (r) => `${r.wins}W – ${r.losses}L (${Math.round((r.wins / Math.max(1, r.wins + r.losses)) * 100)}%)`;
  const miniCrest = (tier) => `<img class="crest" src="/cdn/rank-mini/${tier ? tier.toLowerCase() : 'unranked'}.svg" width="16" height="16" alt="">`;
  const rankTag = (r) => {
    if (!r) return '';
    if (!r.tier) return `<span class="rk unranked">${miniCrest(null)}<b>Unranked</b></span>`;
    const short = { MASTER: 'M', GRANDMASTER: 'GM', CHALLENGER: 'C' }[r.tier] || `${r.tier[0]}${{ I: 1, II: 2, III: 3, IV: 4 }[r.rank] || ''}`;
    const long = `${TIER_NAME(r.tier)}${APEX.includes(r.tier) ? '' : ` ${r.rank}`}`;
    return `<span class="rk t-${r.tier.toLowerCase()}" title="Soloq: ${esc(rankShort(r))}">${miniCrest(r.tier)}<b class="long">${long}</b><b class="short">${short}</b><span class="lp">${r.lp} LP</span></span>`;
  };
  function rankBlock(acc) {
    const rk = acc?.rank;
    if (!rk || rk.error) return '';
    const r = rk.solo || rk.flex;
    const queue = rk.solo ? 'Solo/Duo' : 'Flex';
    const who = `${acc.game_name}#${acc.tag_line}`;
    if (!r) return `<div class="rank unranked" title="${esc(who)}">${miniCrest(null)}<div class="rank-txt"><b>UNRANKED</b><span>${esc(who)}</span></div></div>`;
    return `<div class="rank" title="${queue}, ${esc(who)}"><img class="emblem" src="/cdn/rank/${r.tier.toLowerCase()}.png" width="80" height="60" alt="${TIER_NAME(r.tier)}">
      <div class="rank-txt"><b>${rankTitle(r)}</b><span>${rankRecord(r)}${rk.solo ? '' : ' <span class="faint">Flex</span>'}</span></div></div>`;
  }

  // OP.GG: profil hráče a multisearch (předvyplnění až 5 Riot ID)
  const opggProfile = (a) => `https://op.gg/lol/summoners/${String(a.region || 'EUNE').toLowerCase()}/${encodeURIComponent(a.game_name)}-${encodeURIComponent(a.tag_line)}`;
  const opggMulti = (riotIds) => `https://op.gg/lol/multisearch/eune?summoners=${encodeURIComponent(riotIds.filter(Boolean).join(','))}`;

  const plural = (n, one, few, many) => (n === 1 ? one : n >= 2 && n <= 4 ? few : many);
  const fmtPct = (n) => (n == null || !Number.isFinite(n) ? '–' : `${Math.round(n * 100)} %`);

  function hue(seed) {
    let h = 2166136261;
    for (const c of String(seed || '?')) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    return ((h >>> 0) % 12) * 30;   // 12 rozlišitelných odstínů
  }
  function avatar(u, size = 28) {
    if (u?.avatar) return `<img class="av" src="${esc(u.avatar)}" width="${size}" height="${size}" alt="">`;
    const h = hue(u?.id || u?.username);
    return `<span class="av" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px;background:hsl(${h} 20% 21%);color:hsl(${h} 70% 82%)">${esc((u?.username || '?')[0].toUpperCase())}</span>`;
  }

  function champIcon(alias, size = 32) {
    const c = champ(alias);
    if (!c) return `<span class="champ ph" style="width:${size}px;height:${size}px">${esc((alias || '?')[0])}</span>`;
    return `<img class="champ" src="/cdn/champion/${c.id}.png" width="${size}" height="${size}" alt="${esc(c.name)}" title="${esc(c.name)}" loading="lazy">`;
  }

  // „5 minut“ / „1 minuty“ / „45 s“ (limit na připojení do voice)
  function voiceLimit() {
    const sec = S.config.timers.voiceJoin; const min = Math.round(sec / 60);
    return sec < 60 ? `${sec} s` : `${min} ${min === 1 ? 'minuty' : 'minut'}`;
  }
  function ring(deadline, total, size, stroke, fs) {
    const r = (size - stroke) / 2;
    const c = 2 * Math.PI * r;
    return `<div class="ring" style="width:${size}px;height:${size}px;--fs:${fs}px" data-deadline="${deadline}" data-total="${total}" data-c="${c}">
      <svg width="${size}" height="${size}"><circle class="track" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}"/>
      <circle class="bar" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}" stroke-dasharray="${c}" stroke-dashoffset="0"/></svg>
      <span class="num"></span></div>`;
  }

  async function api(url, opts = {}) {
    const o = { ...opts, headers: { ...(opts.headers || {}) } };
    if (o.body && !(o.body instanceof FormData)) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(o.body); }
    const r = await fetch(url, o);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Chyba serveru');
    return data;
  }
  function emit(ev, data) {
    return new Promise((res) => socket.emit(ev, data, (r) => { if (r?.error) toast(r.error, 'error'); res(r); }));
  }
  function toast(msg, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }
  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.18].forEach((t) => {
        const o = ctx.createOscillator(); const g = ctx.createGain();
        o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.15, ctx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.15);
        o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.16);
      });
    } catch { /* bez zvuku */ }
  }

  async function refreshMe() {
    const d = await api('/api/me');
    S.me = d.user; S.accounts = d.accounts || []; S.status = d.status || null;
    renderNav(); renderDock();
  }

  // ─────────── router ───────────
  function route() {
    const [name, id, sub] = location.hash.replace(/^#\/?/, '').split('/');
    return { name: name || 'home', id: id ? decodeURIComponent(id) : null, sub: sub || null };
  }
  function render() {
    const r = route();
    if (S.matchId && !(r.name === 'match' && r.id === String(S.matchId))) { emit('match_leave', { id: S.matchId }); S.matchId = null; }
    if (r.name !== 'draft') S.draftId = null;
    if (r.name !== 'home') S.seen = null;
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === r.name));
    window.scrollTo(0, 0);
    const views = { home: viewHome, draft: viewDraft, match: viewMatch, profile: viewProfile, leaderboard: viewLeaderboard, stats: viewStats, matches: viewMatches, admin: viewAdmin };
    closeScout();
    (views[r.name] || viewHome)(r.id, r.sub);
    renderDock();
  }
  window.addEventListener('hashchange', render);

  function renderNav() {
    $('#nav-admin').hidden = !S.me?.isAdmin;
    const el = $('#nav-user');
    if (!S.me) { el.innerHTML = '<a class="btn sm" href="/auth/discord">Přihlásit přes Discord</a>'; return; }
    el.innerHTML = `
      <a class="me-chip" href="${profileHref(S.me.id)}">${avatar(S.me, 32)}<span class="nm">${esc(S.me.username)}</span><span class="elo">${S.me.elo}</span></a>
      <button class="btn bare icon sm" id="logout" title="Odhlásit" aria-label="Odhlásit">${IC.out}</button>`;
    $('#logout').onclick = async () => { await api('/auth/logout', { method: 'POST' }); location.href = '/'; };
  }

  // Plovoucí lišta: fronta / draft / rozehraný zápas
  function myQueueEntry() { return S.me && S.queue?.entries.find((e) => e.user.id === S.me.id); }
  function renderDock() {
    const el = $('#dock');
    const r = route();
    const st = S.status;
    const mine = myQueueEntry();
    let html = '';
    if (st?.draft && !(r.name === 'draft' && r.id === st.draft)) {
      html = `<span class="pulse"></span><b>Draft běží</b><a class="btn sm" href="#/draft/${st.draft}">Otevřít</a>`;
    } else if (mine) {
      html = `<span class="pulse"></span>${roleIcon(mine.role)}<b>Hledám hru</b><span class="t" data-since="${mine.joinedAt}"></span>
        <button class="btn sm ghost" id="dock-leave">Zrušit</button>`;
    } else if (st?.activeMatch && !(r.name === 'match' && r.id === String(st.activeMatch))) {
      html = `<span class="pulse ok"></span><b>Zápas #${st.activeMatch}</b><a class="btn sm" href="#/match/${st.activeMatch}">Otevřít</a>`;
    }
    el.innerHTML = html ? `<div class="dock" role="status">${html}</div>` : '';
    const b = $('#dock-leave');
    if (b) b.onclick = () => emit('queue_leave').then(refreshMe);
    tick();
  }

  // ─────────── FRONTA ───────────
  // Trailer: video se načte až po kliknutí (preload none), do té doby jen náhled
  const TRAILER_V = 6;
  const trailerHTML = () => `<div class="trailer" id="trailer">
      <video preload="none" playsinline poster="/trailer-poster.jpg?v=${TRAILER_V}"><source src="/trailer.mp4?v=${TRAILER_V}" type="video/mp4"></video>
      <button class="trailer-play" aria-label="Přehrát trailer"><span>${svg('<path d="M8 5.5v13l10.5-6.5z"/>')}</span><small>1:09</small></button></div>`;
  function bindTrailer() {
    const box = $('#trailer');
    if (!box) return;
    const v = box.querySelector('video');
    box.querySelector('.trailer-play').onclick = () => { box.classList.add('on'); v.controls = true; v.play().catch(() => {}); };
  }

  function viewHome() {
    if (!S.me) {
      app.innerHTML = `
        <section class="hero">
          <div class="hero-txt">
            <h1>Inhouse 5v5</h1>
            <p>Fronta podle rolí, draft kapitánů a elo po každé hře.</p>
            <div class="hero-acts"><a class="btn lg" href="/auth/discord">Přihlásit přes Discord</a>
              <a class="btn lg ghost" href="https://discord.gg/MNEpHxCrMu" target="_blank" rel="noopener">Připojit se na Discord server</a></div>
            ${S.config?.devLogin ? '<form id="dev-login"><input class="input" name="name" placeholder="Testovací jméno" required><button class="btn ghost">Dev přihlášení</button></form>' : ''}
          </div>
          ${trailerHTML()}
        </section>
        <div class="q-head"><h2 class="muted">Právě ve frontě</h2><div class="meter" id="meter"></div></div>
        <div class="roles" id="roles"></div>`;
      const f = $('#dev-login');
      if (f) f.onsubmit = (e) => { e.preventDefault(); location.href = `/auth/dev?name=${encodeURIComponent(f.name.value)}`; };
      bindTrailer();
      renderQueue();
      return;
    }
    app.innerHTML = `
      <div class="q-head"><h1>Fronta</h1><div class="meter" id="meter"></div></div>
      <div id="note"></div>
      <div class="roles" id="roles"></div>
      <div class="live" id="live"></div>
      <section class="home-trailer"><h2>Jak INHOUSE funguje</h2>${trailerHTML()}</section>`;
    bindTrailer();
    renderQueue();
    loadLive();
  }

  function renderQueue() {
    const rolesEl = $('#roles');
    if (!rolesEl || !S.queue || !S.config) return;
    const q = S.queue;
    const roles = S.config.roles;
    // slot = hráč je mezi prvními 2 na roli; bez slotu čeká
    const by = Object.fromEntries(roles.map((r) => [r, q.entries.filter((e) => e.slot === r)]));
    const waitBy = Object.fromEntries(roles.map((r) => [r, q.entries.filter((e) => e.role === r && !e.slot)]));
    const mine = myQueueEntry();
    const interactive = !!S.me;
    const hasMain = S.accounts.some((a) => a.is_main);
    const busy = S.status?.draft || S.status?.readyCheck || S.status?.activeMatch;
    const filled = q.entries.filter((e) => e.slot).length;
    const seenNow = new Set();
    const joinBtn = (r) => {
      if (!interactive) return '';
      if (mine?.role === r) return '<button class="btn ghost" data-leave>Zrušit</button>';
      return `<button class="btn" data-join="${r}" ${!hasMain || !S.me.main_role || busy || S.me.ban ? 'disabled' : ''}>${mine ? 'Přepnout' : 'Hrát'}</button>`;
    };
    const waitList = (list, hint) => (list.length
      ? `<div class="wait" title="${hint}">${list.slice(0, 5).map((e) => avatar(e.user, 22)).join('')}<span>+${list.length}</span></div>`
      : '<div class="wait"></div>');

    $('#meter').innerHTML = `${Array.from({ length: 10 }, (_, i) => `<i class="${i < filled ? 'on' : ''}"></i>`).join('')}<b>${filled}/10</b>`;
    const note = $('#note');
    if (note) {
      const notes = [];
      if (interactive && S.me.ban) notes.push(`<div class="note bad"><span>${esc(banText(S.me.ban))}</span></div>`);
      if (interactive && !S.me.main_role) notes.push(`<div class="note"><span>Vyplň svou hlavní roli.</span><a class="btn sm" href="${profileHref(S.me.id)}/edit">Upravit profil</a></div>`);
      if (interactive && !hasMain) notes.push(`<div class="note"><span>Pro hraní si přidej EUNE účet.</span><a class="btn sm" href="${profileHref(S.me.id)}">Přidat účet</a></div>`);
      note.innerHTML = notes.join('');
    }

    rolesEl.innerHTML = roles.map((r) => {
      const list = by[r];
      const isMine = mine?.role === r;
      const slots = [0, 1].map((i) => {
        const e = list[i];
        if (!e) return `<div class="slot empty" aria-label="Volné místo">${IC.plus}</div>`;
        seenNow.add(e.user.id);
        const pop = S.seen && !S.seen.has(e.user.id) ? ' pop' : '';
        const me = S.me && e.user.id === S.me.id ? ' me' : '';
        return `<a class="slot${pop}${me}" href="${profileHref(e.user.id)}">${avatar(e.user, 28)}<span class="nm">${esc(e.user.username)}</span><span class="elo">${e.user.elo}</span></a>`;
      }).join('');
      return `<div class="role${isMine ? ' mine' : ''}${list.length >= 2 ? ' full' : ''}">
        <div class="role-top">${roleIcon(r)}<b>${ROLE_LABEL[r]}</b><span class="cnt">${list.length}/2</span></div>
        ${slots}${waitList(waitBy[r], 'Čekají na místo')}${joinBtn(r)}</div>`;
    }).join('');
    S.seen = seenNow;

    rolesEl.querySelectorAll('[data-join]').forEach((b) => { b.onclick = () => emit('queue_join', { role: b.dataset.join }).then(refreshMe); });
    rolesEl.querySelectorAll('[data-leave]').forEach((b) => { b.onclick = () => emit('queue_leave').then(refreshMe); });
  }

  async function loadLive() {
    const el = $('#live');
    if (!el) return;
    const drafts = S.queue?.drafts || [];
    let matches = { active: [] };
    try { matches = await api('/api/matches'); } catch { /* ignore */ }
    if (!$('#live')) return;
    const chips = [
      ...drafts.map((d) => `<a class="chip" href="#/draft/${d.id}"><span class="dot draft"></span>Draft: ${esc(d.captains[0].username)} vs ${esc(d.captains[1].username)}</a>`),
      ...matches.active.map((m) => `<a class="chip" href="#/match/${m.id}"><span class="dot"></span>Zápas #${m.id}</a>`),
    ];
    el.innerHTML = chips.length ? `<span class="lbl">Teď se hraje</span>${chips.join('')}` : '';
  }

  // ─────────── POTVRZENÍ HRY ───────────
  function renderReady() {
    const root = $('#modal-root');
    const rc = S.ready;
    if (!rc) { root.innerHTML = ''; document.title = 'INHOUSE'; return; }
    const total = S.config.timers.readyCheck * 1000;
    root.innerHTML = `<div class="overlay"><div class="ready" role="dialog" aria-modal="true" aria-label="Hra nalezena">
      ${roleIcon(rc.role, 'lg')}
      <h2>Hra nalezena</h2>
      ${ring(rc.deadline, total, 168, 8, 46)}
      <div class="pips" aria-label="Přijalo ${rc.accepted} z ${rc.total}">${Array.from({ length: rc.total }, (_, i) => `<span class="pip ${i < rc.accepted ? 'on' : ''}"></span>`).join('')}</div>
      ${rc.note ? `<p class="rc-note">${esc(rc.note)}</p>` : ''}
      ${rc.you ? '<p class="muted">Čekáme na ostatní</p>'
        : '<div class="actions"><button class="btn lg" id="rc-accept">Přijmout</button><button class="btn bare" id="rc-decline">Odmítnout</button></div>'}
    </div></div>`;
    document.title = '🔔 Hra nalezena – INHOUSE';
    const a = $('#rc-accept'); const d = $('#rc-decline');
    if (a) { a.onclick = () => emit('ready_respond', { id: rc.id, accept: true }); a.focus(); }
    if (d) d.onclick = () => emit('ready_respond', { id: rc.id, accept: false });
    tick();
  }

  // ─────────── DRAFT ───────────
  function viewDraft(id) {
    S.draftId = id; S.draft = null; S.chat = { all: [], team: [] };
    app.innerHTML = `<div class="draft">
      <section class="board" id="board"><div class="empty">Načítám draft…</div></section>
      <aside class="chat">
        <div class="seg" role="tablist"><button data-tab="all">Všichni</button><button data-tab="team">Tým</button></div>
        <div class="msgs" id="msgs"></div>
        <form class="send" id="send"><input class="input" name="text" maxlength="300" autocomplete="off" placeholder="Zpráva">
          <button class="btn icon" aria-label="Odeslat">${IC.send}</button></form>
      </aside></div>`;
    app.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { S.chatTab = b.dataset.tab; renderChat(); }; });
    $('#send').onsubmit = (e) => {
      e.preventDefault();
      const input = e.target.text;
      if (!input.value.trim()) return;
      emit('draft_chat', { id, channel: S.chatTab, text: input.value });
      input.value = '';
    };
    emit('draft_join', { id }).then((r) => {
      if (!r?.state) { $('#board').innerHTML = `<div class="empty">${esc(r?.error || 'Draft nenalezen.')}</div>`; return; }
      syncTime(r.state.serverNow);
      S.draft = r.state; S.chat = r.chat;
      renderDraft(); renderChat();
      if (r.state.matchId) location.hash = `#/match/${r.state.matchId}`;
    });
  }

  function myDraftTeam() {
    const d = S.draft;
    if (!d || !S.me) return null;
    if (d.teams.A.some((p) => p.userId === S.me.id)) return 'A';
    if (d.teams.B.some((p) => p.userId === S.me.id)) return 'B';
    return null;
  }

  function renderDraft() {
    const d = S.draft;
    const board = $('#board');
    if (!d || !board) return;
    const done = d.phase === 'done';
    const actor = d.captains[d.actor];
    const myTurn = !done && S.me && actor.id === S.me.id;
    const canPick = myTurn && d.phase === 'pick';
    const total = S.config.timers.draftPick * 1000;
    const sideVar = (t) => (d.side[t] ? `--side:var(--${d.side[t] === 'BLUE' ? 'blue' : 'red'})` : '');

    const cap = (t, pos) => {
      const c = d.captains[t];
      return `<div class="cap ${pos}${!done && d.actor === t ? ' turn' : ''}">${avatar(c, 52)}
        <div style="min-width:0">${plink(c)}<div class="cap-rank">${rankTag(c.soloq)}</div>
        <div class="tags">${d.side[t] ? sideChip(d.side[t]) : ''}${d.firstPicker === t ? '<span class="chip-s">1. pick</span>' : ''}${liveLink(d.live?.[c.id])}</div></div></div>`;
    };

    let phase;
    if (done) phase = 'Týmy jsou hotové';
    else if (myTurn) phase = { choice: 'Vyber si výhodu', side: 'Vyber stranu', pick: 'Vyber hráče' }[d.phase];
    else phase = { choice: `${actor.username} volí výhodu`, side: `${actor.username} volí stranu`, pick: `${actor.username} vybírá` }[d.phase];

    let opts = '';
    if (myTurn && d.phase === 'choice') {
      opts = `<div class="opts"><button class="opt" data-act="pick"><b>První pick</b><span>Soupeř si volí stranu</span></button>
        <button class="opt" data-act="side"><b>Strana</b><span>Soupeř má první pick</span></button></div>`;
    } else if (myTurn && d.phase === 'side') {
      opts = '<div class="opts"><button class="opt blue" data-act="BLUE"><b>Blue</b></button><button class="opt red" data-act="RED"><b>Red</b></button></div>';
    }

    // profil hráče v novém okně (draft zůstane otevřený)
    const plink = (u, cls = 'nm') => `<a class="${cls}" href="${profileHref(u.id)}" target="_blank" rel="noopener" title="Profil v novém okně">${esc(u.username)}</a>`;
    const slot = (p, t, pos) => (p
      ? `<div class="dslot ${pos}" style="${sideVar(t)}">${avatar(p.user, 36)}
        <div class="dn"><div class="l1">${plink(p.user)}${p.captain ? `<span class="crown" title="Kapitán">${IC.crown}</span>` : ''}</div><div class="l2">${rankTag(p.soloq)}</div></div>
        ${p.captain ? '' : liveLink(d.live?.[p.userId])}</div>`
      : `<div class="dslot ${pos} empty" style="${sideVar(t)}"></div>`);
    // Kandidát: jméno + inhouse elo, pod tím soloq rank; vpravo odkaz na profil v novém okně
    const cand = (u) => `<div class="cand${canPick ? ' can' : ''}">
      <button class="cand-pick" ${canPick ? `data-pick="${esc(u.id)}"` : 'disabled'} aria-label="Vybrat ${esc(u.username)}">${avatar(u, 36)}
        <span class="cn"><span class="l1"><span class="nm">${esc(u.username)}</span><span class="elo" title="Inhouse elo">${u.elo}</span></span>
        <span class="l2">${rankTag(u.soloq)}</span></span>${d.live?.[u.id] ? '<i class="rec" title="Streamuje"></i>' : ''}</button>
      <a class="cand-link" href="${profileHref(u.id)}" target="_blank" rel="noopener" title="Profil ${esc(u.username)} v novém okně" aria-label="Profil ${esc(u.username)} v novém okně">${IC.ext}</a></div>`;
    const rows = S.config.roles.map((r) => {
      const a = d.teams.A.find((p) => p.role === r);
      const b = d.teams.B.find((p) => p.role === r);
      const c = d.pool[r];
      return `<div class="drow${c ? ' open' : ''}">${slot(a, 'A', 'left')}
        <div class="mid">${c ? cand(c[0]) : '<span></span>'}${roleIcon(r)}${c ? cand(c[1]) : '<span></span>'}</div>
        ${slot(b, 'B', 'right')}</div>`;
    }).join('');

    board.innerHTML = `
      <div class="dhead">${cap('A', 'left')}
        <div class="dclock">${done ? `<div class="done-mark">${IC.check}</div>` : ring(d.deadline, total, 84, 6, 24)}</div>
        ${cap('B', 'right')}</div>
      <p class="phase${myTurn ? ' you' : ''}">${esc(phase)}${d.phase === 'pick' && !done ? ` <span class="faint">${d.round + 1}/${d.totalRounds}</span>` : ''}</p>
      ${opts}
      <div class="rows">${rows}</div>
      ${d.matchId ? `<div class="go"><a class="btn lg" href="#/match/${d.matchId}">Přejít na zápas</a></div>` : ''}`;

    board.querySelectorAll('[data-act]').forEach((b) => { b.onclick = () => emit('draft_action', { id: d.id, value: b.dataset.act }); });
    board.querySelectorAll('[data-pick]').forEach((b) => { b.onclick = () => emit('draft_action', { id: d.id, userId: b.dataset.pick }); });
    renderChatTabs();
    tick();
  }

  function renderChatTabs() {
    const team = myDraftTeam();
    const isPlayer = S.draft && S.me && S.draft.participants.includes(S.me.id);
    if (S.chatTab === 'team' && !team) S.chatTab = 'all';
    app.querySelectorAll('[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === S.chatTab);
      if (b.dataset.tab === 'team') b.disabled = !team;
    });
    const input = $('#send input');
    if (input) { input.disabled = !isPlayer; input.placeholder = isPlayer ? 'Zpráva' : 'Jen pro hráče'; }
  }

  function renderChat() {
    const box = $('#msgs');
    if (!box) return;
    renderChatTabs();
    const msgs = S.chatTab === 'team' ? S.chat.team : S.chat.all;
    let prev = null;
    box.innerHTML = msgs.length ? msgs.map((m) => {
      const me = S.me && m.user.id === S.me.id;
      const showWho = prev !== m.user.id;
      prev = m.user.id;
      return `<div class="msg${me ? ' me' : ''}">${showWho ? avatar(m.user, 22) : '<span style="width:22px;flex-shrink:0"></span>'}
        <div class="body">${showWho ? `<div class="who">${esc(m.user.username)}</div>` : ''}<div class="text">${esc(m.text)}</div></div></div>`;
    }).join('') : `<div class="empty">${S.chatTab === 'team' ? 'Vidí jen tvůj tým' : 'Napiš první zprávu'}</div>`;
    box.scrollTop = box.scrollHeight;
  }

  // ─────────── DRAFT CHAMPIONŮ (turnajový draft, za tým banuje a vybírá kapitán) ───────────
  // Fáze: ready (oba kapitáni Připraven) → draft (bany a picky) → roles (kapitáni rozdělí championy, soupeř nevidí) → done
  const cdPhase = (step) => (step < 6 ? '1. fáze banů' : step < 12 ? '1. fáze picků' : step < 16 ? '2. fáze banů' : '2. fáze picků');
  const sideVarOf = (side) => `var(--${side === 'BLUE' ? 'blue' : 'red'})`;
  const cdMySide = () => {
    const st = S.cd;
    if (!st || !S.me) return null;
    return st.captains.BLUE === S.me.id ? 'BLUE' : st.captains.RED === S.me.id ? 'RED' : null;
  };
  const cdMyTurn = () => !!(S.cd?.turn && cdMySide() === S.cd.turn.side);
  function cdTaken(st) {
    const t = new Set();
    for (const side of ['BLUE', 'RED']) for (const c of [...st.bans[side], ...st.picks[side]]) if (c) t.add(c);
    return t;
  }

  function mountChampDraft(st, players, keepScroll) {
    S.cd = st; S.cdPlayers = players;
    if (S.cdMatch !== st.matchId) { S.cdMatch = st.matchId; S.cdSearch = ''; }
    S.cdKeepScroll = keepScroll || 0;
    const box = $('#cd');
    if (!box) return;
    box.innerHTML = `<div class="cd-head" id="cd-head"></div>
      <div class="cd-bans" id="cd-bans"></div>
      <div class="cd-body">
        <div class="cd-team blue" id="cd-BLUE" style="--side:var(--blue)"></div>
        <div class="cd-center" id="cd-center"></div>
        <div class="cd-team red" id="cd-RED" style="--side:var(--red)"></div>
      </div>`;
    box.onclick = (e) => {
      const t = e.target.closest('[data-c], [data-lock], [data-ready], [data-assign], [data-submit], [data-unsubmit]');
      if (!t || t.disabled || t.getAttribute('aria-disabled') === 'true') return;
      const id = S.cd.matchId;
      if (t.dataset.c) cdHover(t.dataset.c);
      else if (t.hasAttribute('data-lock')) cdLock();
      else if (t.dataset.ready) emit('champ_action', { id, type: 'ready', value: t.dataset.ready === '1' });
      else if (t.dataset.assign) cdAssign(t.dataset.assign, t.dataset.champ);
      else if (t.hasAttribute('data-submit')) emit('champ_action', { id, type: 'submit' });
      else if (t.hasAttribute('data-unsubmit')) emit('champ_action', { id, type: 'unsubmit' });
    };
    renderChampDraft();
  }

  // Střed: výběr championů (mřížka se staví jednou, pak se jen přepínají třídy – hledání a posun zůstanou)
  function cdBuildGrid(center) {
    center.dataset.mode = 'draft';
    center.innerHTML = `<input class="input cd-q" id="cd-q" type="search" placeholder="Hledat championa" autocomplete="off" aria-label="Hledat championa" value="${esc(S.cdSearch || '')}">
      <div class="cg" id="cd-grid"><div class="empty">Načítám championy…</div></div>
      <div class="cd-lock" id="cd-lock"></div>`;
    const q = $('#cd-q');
    q.oninput = () => { S.cdSearch = q.value; cdFilter(); };
    q.onkeydown = (e) => {      // Enter = označit prvního volného championa z hledání
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = center.querySelector('.ct:not(.hide):not(.off)');
      if (first) cdHover(first.dataset.c);
    };
    const matchId = S.cd.matchId;
    ensureChamps().then(() => {
      const grid = $('#cd-grid');
      if (!grid || S.cd?.matchId !== matchId) return;
      grid.innerHTML = CHAMP_LIST.map((c) => `<button class="ct" data-c="${esc(c.alias)}" data-n="${esc(normChamp(c.name))}" title="${esc(c.name)}">
        <img src="/cdn/champion/${c.id}.png" width="56" height="56" alt="" loading="lazy"><span>${esc(c.name)}</span></button>`).join('')
        || '<div class="empty">Championy se nepodařilo načíst. Obnov stránku.</div>';
      cdFilter(); renderChampDraft();
      if (S.cdKeepScroll) { grid.scrollTop = S.cdKeepScroll; S.cdKeepScroll = 0; }
    });
  }

  function cdFilter() {
    const q = normChamp(S.cdSearch);
    $('#cd-grid')?.querySelectorAll('.ct').forEach((b) => b.classList.toggle('hide', !!q && !b.dataset.n.includes(q)));
  }

  function cdHover(alias) {
    const st = S.cd;
    if (!cdMyTurn() || cdTaken(st).has(alias)) return;
    st.hover = alias;
    renderChampDraft();
    emit('champ_action', { id: st.matchId, type: 'hover', champ: alias });
  }
  function cdLock() {
    const st = S.cd;
    if (!cdMyTurn() || !st.hover) return;
    const b = $('#cd-lock [data-lock]');
    if (b) b.disabled = true;
    emit('champ_action', { id: st.matchId, type: 'lock', champ: st.hover }).then((r) => {
      if (b) b.disabled = false;
      if (r?.error) return;
      S.cdSearch = '';            // další krok chce jiného championa
      const q = $('#cd-q');
      if (q) { q.value = ''; cdFilter(); }
    });
  }
  // Rozdělení do rolí: champion už přiřazený jinde se prohodí, klik na vybraného roli uvolní
  function cdAssign(role, champ) {
    const st = S.cd;
    const side = cdMySide();
    if (!side || st.phase !== 'roles' || st.submitted[side]) return;
    const roles = { ...(st.roles[side] || {}) };
    const value = roles[role] === champ ? null : champ;
    if (value == null) delete roles[role];
    else {
      const other = S.config.roles.find((r) => r !== role && roles[r] === champ);
      if (other) { if (roles[role]) roles[other] = roles[role]; else delete roles[other]; }
      roles[role] = champ;
    }
    st.roles = { ...st.roles, [side]: roles };
    renderChampDraft();
    emit('champ_action', { id: st.matchId, type: 'assign', role, champ: value });
  }

  function renderChampDraft() {
    const st = S.cd;
    if (!st || !$('#cd')) return;
    $('#cd').dataset.phase = st.phase;
    const players = S.cdPlayers || [];
    const turn = st.turn;
    const mine = cdMySide();
    const myTurn = cdMyTurn();
    const roles = S.config.roles;
    const pl = (side, role) => players.find((p) => p.team === side && p.role === role);
    const cap = (side) => players.find((p) => p.user_id === st.captains[side]);
    const crown = `<span class="crown" title="Kapitán">${IC.crown}</span>`;

    // ── hlavička
    let title;
    let sub = '';
    const vc = st.voice;                                   // povinný voice: { deadline, present, joined, done }
    const inVoice = (side, id) => !vc || id.startsWith('bot-') || vc.present[side].includes(id);
    const voiceCount = (side) => players.filter((p) => p.team === side && inVoice(side, p.user_id)).length;
    const voiceTimer = vc && !vc.allJoined;
    if (st.phase === 'ready') {
      title = 'Příprava na draft championů';
      sub = st.voicePending ? 'Zakládají se voice roomky…' : vc ? (voiceTimer ? 'Všichni do voice svého týmu, jinak se zápas zruší' : 'Kapitán dá Připraven, až je celý tým ve voice')
        : mine && !st.ready[mine] ? 'Až budeš připravený, dej Připraven' : 'Draft začne, až oba kapitáni dají Připraven';
    } else if (st.phase === 'draft') {
      if (myTurn) title = turn.type === 'ban' ? 'Zabanuj championa' : 'Vyber championa';
      else title = `${sideName(turn.side)} ${turn.type === 'ban' ? 'banuje' : 'vybírá'}`;
      sub = cdPhase(st.step);
    } else if (st.phase === 'roles') {
      title = mine && !st.submitted[mine] ? 'Rozděl championy do rolí' : 'Kapitáni rozdělují championy do rolí';
      sub = 'Výsledné role se ukážou, až je potvrdí oba kapitáni';
    } else title = 'Draft championů je hotový';
    const capChip = (side) => {
      if (st.phase === 'ready') {
        if (st.ready[side]) return '<span class="chip-s ok">Připraven</span>';
        return vc ? `<span class="chip-s off">Ve voice ${voiceCount(side)}/5</span>` : '<span class="chip-s off">Připravuje se</span>';
      }
      if (st.phase === 'roles') return st.submitted[side] ? '<span class="chip-s ok">Role potvrzeny</span>' : '<span class="chip-s off">Rozděluje role</span>';
      return '';
    };
    const active = (side) => (st.phase === 'draft' ? turn?.side === side
      : st.phase === 'ready' ? !st.ready[side] : st.phase === 'roles' ? !st.submitted[side] : false);
    const capBox = (side) => `<div class="cd-cap ${side.toLowerCase()}${active(side) ? ' turn' : ''}">
      <b>${sideName(side)}</b><span class="faint">Kapitán</span> <span class="nm">${esc(cap(side)?.username || '')}</span>
      <div class="cd-chip">${capChip(side)}</div></div>`;
    const timed = st.phase === 'draft' || st.phase === 'roles';
    $('#cd-head').innerHTML = `${capBox('BLUE')}
      <div class="cd-mid">${timed ? ring(st.deadline, st.duration, 68, 5, 21) : st.phase === 'done' ? `<div class="done-mark sm">${IC.check}</div>`
        : st.phase === 'ready' && voiceTimer ? ring(vc.deadline, S.config.timers.voiceJoin * 1000, 68, 5, 18) : ''}
        <p class="cd-title${turn ? ` ${turn.side.toLowerCase()}` : ''}${myTurn || (st.phase === 'roles' && mine && !st.submitted[mine]) || (st.phase === 'ready' && mine && !st.ready[mine]) ? ' you' : ''}">${esc(title)}</p>
        <p class="cd-sub">${esc(sub)}</p></div>
      ${capBox('RED')}`;

    // ── bany: 3 + 2 na stranu, u Red zrcadlově (první ban je u okraje jako v klientu)
    const banRow = (side) => {
      const list = st.bans[side];
      const cur = turn?.type === 'ban' && turn.side === side ? list.length : -1;
      const cell = (i) => {
        if (i === cur) return `<span class="cb cur" style="--side:${sideVarOf(side)}">${st.hover ? champIcon(st.hover, 44) : ''}</span>`;
        if (i >= list.length) return '<span class="cb"></span>';
        if (!list[i]) return '<span class="cb none" title="Bez banu"></span>';
        return `<span class="cb done" title="Ban: ${esc(champName(list[i]))}">${champIcon(list[i], 44)}</span>`;
      };
      return `<div class="cbs ${side.toLowerCase()}"><div class="grp">${[0, 1, 2].map(cell).join('')}</div><div class="grp">${[3, 4].map(cell).join('')}</div></div>`;
    };
    $('#cd-bans').innerHTML = `${banRow('BLUE')}<span class="cbs-lbl faint">Bany</span>${banRow('RED')}`;

    // ── týmy: v přípravě soupiska, pak picky v pořadí (role se ukážou až na konci)
    for (const side of ['BLUE', 'RED']) {
      let html;
      if (st.phase === 'ready') {
        html = roles.map((r) => {
          const p = pl(side, r);
          const on = p && inVoice(side, p.user_id);
          const vst = vc && p ? `<span class="vst${on ? ' on' : ''}">${on ? 've voice' : 'není ve voice'}</span>` : '';
          return `<div class="cs${vc && p && !on ? ' away' : ''}"><span class="cs-ic">${roleIcon(r)}</span><span class="cs-tx"><span class="cs-pl">${ROLE_LABEL[r]}${vst}</span>
            <span class="cs-ch"><span class="nm">${esc(p?.username || '')}</span>${p?.is_captain ? crown : ''}</span></span></div>`;
        }).join('');
      } else {
        const list = st.picks[side];
        const cur = turn?.type === 'pick' && turn.side === side ? list.length : -1;
        html = [0, 1, 2, 3, 4].map((i) => {
          const isCur = i === cur;
          const show = list[i] || (isCur ? st.hover : null);
          return `<div class="cs${isCur ? ' target' : ''}${isCur && st.hover ? ' hovering' : ''}">
            <span class="cs-ic">${show ? champIcon(show, 64) : `<span class="cs-n">${i + 1}</span>`}</span>
            <span class="cs-tx"><span class="cs-pl">${i + 1}. pick</span><span class="cs-ch">${show ? esc(champName(show)) : isCur ? 'Vybírá se' : ''}</span></span></div>`;
        }).join('');
        html += `<div class="cd-roster">${roles.map((r) => {
          const p = pl(side, r);
          return `<span class="rr">${roleIcon(r, 'xs')}<span class="nm">${esc(p?.username || '')}</span>${p?.is_captain ? crown : ''}</span>`;
        }).join('')}</div>`;
      }
      $(`#cd-${side}`).innerHTML = html;
    }

    // ── střed podle fáze
    const center = $('#cd-center');
    if (st.phase === 'draft') {
      if (center.dataset.mode !== 'draft') cdBuildGrid(center);
      const taken = cdTaken(st);
      const grid = $('#cd-grid');
      grid.style.setProperty('--side', sideVarOf(turn.side));
      grid.querySelectorAll('.ct').forEach((b) => {
        const off = taken.has(b.dataset.c);
        b.classList.toggle('off', off);
        b.classList.toggle('sel', st.hover === b.dataset.c);
        b.classList.toggle('can', myTurn && !off);
        b.setAttribute('aria-disabled', String(!myTurn || off));
      });
      const lock = $('#cd-lock');
      if (myTurn) {
        const ban = turn.type === 'ban';
        lock.innerHTML = `<button class="btn lg${ban ? ' ban' : ''}" data-lock ${st.hover ? '' : 'disabled'}>${st.hover
          ? `${ban ? 'Zabanovat' : 'Vybrat'} ${esc(champName(st.hover))}` : ban ? 'Vyber championa k banu' : 'Vyber championa'}</button>
          <p class="hint">${ban ? 'Když čas vyprší, zabanuje se označený champion. Bez označení ban propadne.'
            : 'Když čas vyprší, vybere se označený champion. Bez označení náhodný.'}</p>`;
      } else {
        lock.innerHTML = `<p class="hint">${mine ? 'Na řadě je soupeř.' : 'Bany a picky za celý tým dělá kapitán. Domluvte se ve voice.'}</p>`;
      }
    } else if (st.phase === 'ready') {
      center.dataset.mode = 'ready';
      const me = mine && st.ready[mine];
      const myTeam = mine || players.find((p) => S.me && p.user_id === S.me.id)?.team;
      const link = myTeam && S.cdVoiceLinks?.[myTeam]?.invite;
      const teamFull = !mine || !vc || voiceCount(mine) >= 5;
      const voiceBtn = vc && link && !inVoice(myTeam, S.me.id) ? `<a class="btn lg" href="${esc(link)}" target="_blank" rel="noopener">${IC.voice}Připojit se do voice</a>` : '';
      center.innerHTML = `<div class="cd-panel">
        ${vc ? `<p class="cd-lead">${voiceTimer ? `Než začne draft, musí být oba týmy ve svých voice roomkách. Pokud se někdo do ${voiceLimit()} nepřipojí, zápas se zruší a ostatní se vrátí do fronty.`
          : 'Všichni se připojili. Připraven jde dát, jen když je celý tým ve voice.'}</p>` : ''}
        ${voiceBtn}
        ${mine ? (me
          ? `<button class="btn lg ghost" data-ready="0">Ještě nejsem připraven</button><p class="hint">Čeká se na kapitána soupeře.</p>`
          : `<button class="btn lg" data-ready="1" ${teamFull && !st.voicePending ? '' : 'disabled'}>Připraven</button>
             ${teamFull ? '' : `<p class="hint">Připraven půjde dát, až bude celý tvůj tým ve voice (${voiceCount(mine)}/5).</p>`}`)
          : `<p class="hint">${vc && myTeam ? (inVoice(myTeam, S.me.id) ? 'Jsi ve voice. ' : 'Připoj se do voice svého týmu. ') : ''}Draft začne, až oba kapitáni dají Připraven.</p>`}</div>`;
    } else if (st.phase === 'roles') {
      center.dataset.mode = 'roles';
      if (mine) {
        const my = st.roles[mine] || {};
        const sent = st.submitted[mine];
        const picks = st.picks[mine].filter(Boolean);
        const complete = roles.every((r) => my[r]) && new Set(roles.map((r) => my[r])).size === roles.length;
        center.innerHTML = `<div class="cr${sent ? ' sent' : ''}" style="--side:${sideVarOf(mine)}">
          <p class="cd-lead">${sent ? 'Tvoje rozdělení je odeslané. Soupeř ho uvidí, až potvrdí i on.' : 'Ke každému hráči přiřaď championa. Soupeř tvoje rozdělení uvidí, až oba potvrdíte.'}</p>
          ${roles.map((r) => {
            const p = pl(mine, r);
            return `<div class="cr-row"><span class="cr-who">${roleIcon(r)}<span class="nm">${esc(p?.username || '')}</span></span>
              <div class="cr-opts">${picks.map((c) => {
                const on = my[r] === c;
                const used = !on && Object.values(my).includes(c);
                return `<button class="cr-ch${on ? ' on' : ''}${used ? ' used' : ''}" data-assign="${r}" data-champ="${esc(c)}" aria-pressed="${on}" ${sent ? 'aria-disabled="true"' : ''} title="${esc(champName(c))}">
                  ${champIcon(c, 44)}<span>${esc(champName(c))}</span></button>`;
              }).join('')}</div></div>`;
          }).join('')}
          <div class="cr-acts">${sent
            ? `<button class="btn lg ghost" data-unsubmit>Změnit</button><p class="hint">${st.submitted[mine === 'BLUE' ? 'RED' : 'BLUE'] ? '' : 'Čeká se na kapitána soupeře.'}</p>`
            : `<button class="btn lg" data-submit ${complete ? '' : 'disabled'}>Potvrdit role</button>
               <p class="hint">Když čas vyprší, nerozdělení championi se doplní v pořadí picků a role se potvrdí.</p>`}</div></div>`;
      } else {
        center.innerHTML = `<div class="cd-panel"><p class="cd-lead">Kapitáni teď rozdělují vybrané championy do rolí.
          Kdo hraje jakého championa, se ukáže, až oba rozdělení potvrdí.</p></div>`;
      }
    } else {
      center.dataset.mode = 'done';
      center.innerHTML = '';
    }
    tick();
  }

  // ─────────── ZÁPAS ───────────
  async function viewMatch(id, sub) {
    S.matchId = id;
    emit('match_join', { id });
    let data;
    try { data = await api(`/api/matches/${id}`); } catch (e) { app.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    if (S.matchId !== id) return;
    const { match: m, players, viewer: v } = data;
    const done = m.status === 'finished';
    const pending = m.pending;
    const statsOf = (p) => (done ? p : pending?.stats?.[p.user_id] || null);
    const cd = m.champDraft;
    const cdLive = !!(cd && !cd.done && m.status === 'in_progress');
    const drafted = (p) => (cd?.done ? cd.roles[p.team]?.[p.role] || null : null);

    const mp = (p, pos) => {
      if (!p) return `<div class="mp ${pos}"></div>`;
      const s = statsOf(p);
      const u = { id: p.user_id, username: p.username, avatar: p.avatar };
      const hasStats = s && s.kills != null;
      const dc = drafted(p);
      const meta = hasStats ? `${esc(champName(s.champion))} <span class="faint">${s.kills}/${s.deaths}/${s.assists}</span>`
        : dc ? `<span class="dc">${esc(champName(dc))}</span> <span class="faint">${esc(p.riot_id || '')}</span>` : esc(p.riot_id || '');
      const left = m.leftBy?.id === p.user_id;
      const end = (done || left) && p.elo_after != null ? `<span class="end">${delta(p.elo_after - p.elo_before)}</span>` : `<span class="end plain">${p.current_elo}</span>`;
      return `<a class="mp ${pos}" href="${profileHref(p.user_id)}">${hasStats && s.champion ? champIcon(s.champion, 40) : dc ? champIcon(dc, 40) : avatar(u, 38)}
        <div class="who"><div class="nm">${esc(p.username)}${p.is_captain ? `<span class="crown" title="Kapitán">${IC.crown}</span>` : ''}${left ? '<span class="chip-s bad left-tag">Opustil</span>' : ''}${p.stream ? `<i class="rec" title="Streamuje na ${esc(p.stream.name)}"></i>` : ''}</div><div class="meta">${meta}</div></div>${end}</a>`;
    };
    const rows = S.config.roles.map((r) => `<div class="mrow">${mp(players.find((p) => p.team === 'BLUE' && p.role === r), 'left')}
      <div class="mid">${roleIcon(r)}</div>${mp(players.find((p) => p.team === 'RED' && p.role === r), 'right')}</div>`).join('');
    // Bany z draftu championů pod týmy
    const bansStrip = () => {
      if (!cd?.done) return '';
      const side = (sd) => `<div class="bs ${sd.toLowerCase()}">${[0, 1, 2, 3, 4].map((i) => {
        const c = cd.bans[sd][i];
        return c ? `<span class="cb done sm" title="Ban: ${esc(champName(c))}">${champIcon(c, 30)}</span>` : '<span class="cb none sm" title="Bez banu"></span>';
      }).join('')}</div>`;
      return `<div class="bans-strip">${side('BLUE')}<span class="faint">Bany</span>${side('RED')}</div>`;
    };
    // Scoreboard: K/D/A – Damage – CS/min – Vision/min – KP%
    const duration = done ? m.duration : pending?.duration;
    const hasScore = duration > 0 && players.some((p) => statsOf(p)?.kills != null);
    const scoreboard = () => {
      const min = duration / 60;
      const all = players.map((p) => ({ p, s: statsOf(p) || {} }));
      const maxDmg = Math.max(1, ...all.map((x) => x.s.damage || 0));
      const winner = done ? m.winner : pending?.winner;
      // hodnocení výkonu 0–10 (proti hráči na stejné roli u soupeře) a MVP zápasu
      const pf = m.perf;
      const mvp = pf ? Object.entries(pf).sort((a, b) => b[1].score - a[1].score)[0][0] : null;
      const perfCell = (p) => {
        const x = pf?.[p.user_id];
        if (!x || x.score == null) return '<td class="num">–</td>';
        const cls = x.score >= 6.5 ? 'ok' : x.score <= 3.5 ? 'bad' : '';
        return `<td class="num perf ${cls}">${fmtNum(x.score, 1)}</td>`;
      };
      const eloCell = (p) => {
        const d = p.elo_after - p.elo_before;
        const b = pf?.[p.user_id]?.bonus;
        if (b == null) return `<td class="num elo">${delta(d)}</td>`;
        return `<td class="num elo" title="Za výsledek ${d - b > 0 ? '+' : ''}${d - b}, za výkon ${b > 0 ? '+' : ''}${b}">${delta(d)}
          ${b ? `<small class="pb ${b > 0 ? 'ok' : 'bad'}">${b > 0 ? '+' : ''}${b} výkon</small>` : ''}</td>`;
      };
      const team = (side) => {
        const list = S.config.roles.map((r) => all.find((x) => x.p.team === side && x.p.role === r)).filter(Boolean);
        const sum = (k) => list.reduce((a, x) => a + (x.s[k] || 0), 0);
        const tk = sum('kills');
        const res = winner === side ? '<span class="chip-s ok">Výhra</span>' : '<span class="chip-s off">Prohra</span>';
        const rowsHtml = list.map(({ p, s }) => {
          const u = { id: p.user_id, username: p.username, avatar: p.avatar };
          const elo = done && p.elo_after != null ? eloCell(p) : '';
          return `<tr class="${S.me && p.user_id === S.me.id ? 'me' : ''}">
            <td class="pl"><a class="who" href="${profileHref(p.user_id)}">${s.champion ? champIcon(s.champion, 36) : avatar(u, 36)}
              <div style="min-width:0"><div class="nm">${esc(p.username)}${p.is_captain ? ` <span class="crown" title="Kapitán">${IC.crown}</span>` : ''}${p.user_id === mvp ? ' <span class="chip-s mvp" title="Nejlepší hodnocení výkonu v zápase">MVP</span>' : ''}</div>
              <div class="meta">${roleIcon(p.role, 'xs')}${esc(champName(s.champion))}</div></div></a></td>
            <td class="num kda">${s.kills} <span class="faint">/</span> <span class="bad">${s.deaths}</span> <span class="faint">/</span> ${s.assists}</td>
            <td class="num"><div class="dmg"><span>${(s.damage || 0).toLocaleString('cs-CZ')}</span><span class="dbar"><i style="width:${Math.round(((s.damage || 0) / maxDmg) * 100)}%"></i></span></div></td>
            <td class="num" title="${s.cs} CS">${fmtNum(s.cs / min)}</td>
            <td class="num" title="Vision score ${s.vision}">${fmtNum(s.vision / min, 2)}</td>
            <td class="num">${fmtPct(tk ? (s.kills + s.assists) / tk : null)}</td>${pf ? perfCell(p) : ''}${elo}</tr>`;
        }).join('');
        return `<table class="sb ${side.toLowerCase()}">
          <colgroup><col><col class="c-kda"><col class="c-dmg"><col class="c-n"><col class="c-n"><col class="c-n">${pf ? '<col class="c-perf">' : ''}${done ? '<col class="c-elo">' : ''}</colgroup>
          <thead><tr><th class="pl"><div class="th-team"><span class="side">${sideName(side)}</span>${res}${v.myTeam === side ? '<span class="chip-s">Tvůj tým</span>' : ''}${opggLink(side)}
            <span class="faint tot" title="Kills / deaths / assists týmu">${tk} / ${sum('deaths')} / ${sum('assists')}</span></div></th>
            <th class="num">K / D / A</th><th class="num">Damage</th><th class="num">CS/min</th><th class="num">Vision/min</th><th class="num">KP</th>${pf ? '<th class="num" title="Hodnocení výkonu 0–10 proti hráči na stejné roli u soupeře (5 = stejně dobrý)">Výkon</th>' : ''}${done ? '<th class="num">Elo</th>' : ''}</tr></thead>
          <tbody>${rowsHtml}</tbody></table>`;
      };
      return `<div class="card sb-card">${team('BLUE')}${team('RED')}${bansStrip()}</div>`;
    };

    const teamOpgg = (side) => opggMulti(S.config.roles.map((r) => players.find((p) => p.team === side && p.role === r)?.riot_id));
    const opggLink = (side) => `<button class="opgg" data-scout="${side}" title="Scouting týmu ${sideName(side)}">${IC.scout}Scout</button>`;

    const th = (side, pos) => {
      let res = '';
      if (done) res = m.winner === side ? '<span class="chip-s ok">Výhra</span>' : '<span class="chip-s off">Prohra</span>';
      return `<div class="th ${side.toLowerCase()} ${pos}"><b>${sideName(side)}</b>${res}${v.myTeam === side ? '<span class="chip-s">Tvůj tým</span>' : ''}${opggLink(side)}</div>`;
    };

    let lobby = '';
    if (m.lobby) {
      const myVoice = m.voice && v.myTeam ? m.voice[v.myTeam] : null;
      let voice;
      if (myVoice) voice = `<a class="btn voice" href="${esc(myVoice.invite)}" target="_blank" rel="noopener">${IC.voice}Voice</a>`;
      else if (m.voice && v.isAdmin) voice = `<div class="field">${Object.entries(m.voice).map(([s, x]) => `<a class="btn sm ghost" href="${esc(x.invite)}" target="_blank" rel="noopener">${sideName(s)}</a>`).join('')}</div>`;
      else voice = '<div class="field off">Voice zatím není</div>';
      const host = m.lobbyHost;
      const meHost = host && S.me && host.id === S.me.id;
      const canReroll = host && m.status === 'in_progress' && (v.captainSide || v.isAdmin);
      const hostBox = host ? `<div class="lhost${meHost ? ' me' : ''}"><span class="lh-ic">${IC.flag}</span>
          <div class="lh-tx">${meHost
            ? '<b>Lobby zakládáš ty</b><span>V klientu vytvoř vlastní hru: Summoner\'s Rift, 5 na 5, Blind Pick, s názvem a heslem níže. Ostatní se připojí sami.</span>'
            : `<b>Lobby zakládá ${esc(host.username)}</b><span>Až ho založí, najdi hru v klientu podle názvu a připoj se s heslem.</span>`}</div>
          ${canReroll ? '<button class="btn sm ghost" id="lh-reroll">Vybrat jiného</button>' : ''}</div>` : '';
      lobby = `${hostBox}<div class="lobby">
        <div class="field"><div style="min-width:0"><small>Název hry</small><strong>${esc(m.lobby.name)}</strong></div>
          <button class="btn bare icon" data-copy="${esc(m.lobby.name)}" title="Kopírovat" aria-label="Kopírovat název">${IC.copy}</button></div>
        <div class="field"><div style="min-width:0"><small>Heslo</small><strong>${esc(m.lobby.password)}</strong></div>
          <button class="btn bare icon" data-copy="${esc(m.lobby.password)}" title="Kopírovat" aria-label="Kopírovat heslo">${IC.copy}</button></div>
        ${voice}</div>
        <div class="scout">${v.myTeam
          ? `<button class="btn" data-scout="${v.myTeam === 'BLUE' ? 'RED' : 'BLUE'}">${IC.scout}Scout soupeře</button>
             <button class="btn ghost" data-scout="${v.myTeam}">Můj tým</button>`
          : ['BLUE', 'RED'].map((s) => `<button class="btn ghost" data-scout="${s}">${IC.scout}Scout ${sideName(s)}</button>`).join('')}
          <span class="hint">${host ? (cd ? 'Typ hry Blind Pick, každý si vezme championa z draftu.' : '')
            : cd ? 'Lobby zakládá kapitán Blue týmu, typ hry Blind Pick. Každý si v něm vezme championa z draftu.' : 'Lobby zakládá kapitán Blue týmu.'}</span></div>`;
    }

    // Kdo z hráčů právě streamuje (jen během hry)
    const live = players.filter((p) => p.stream);
    const streamsRow = live.length ? `<div class="streams" aria-label="Živé streamy"><span class="lbl">${IC.cast}Živě</span>
      ${live.map((p) => `<a class="stream ${p.stream.platform}" href="${esc(p.stream.url)}" target="_blank" rel="noopener" title="${esc(p.stream.title || '')}">
        <i class="rec"></i><span class="nm">${esc(p.username)}</span><span class="pf">${esc(p.stream.name)}</span>${p.stream.viewers != null ? `<span class="vw">${viewers(p.stream.viewers)}</span>` : ''}${IC.ext}</a>`).join('')}</div>` : '';

    let status = '';
    if (m.status === 'awaiting_confirm' && pending) {
      const loser = players.find((p) => p.user_id === m.loserCaptain)?.username || 'kapitána soupeře';
      status = `<div class="card status-card"><div><h2>Vyhrál ${sideName(pending.winner)}</h2>
        <p>${v.canConfirm ? 'Podle nahraného replaye. Potvrď výsledek.' : `Čeká na potvrzení od ${esc(loser)}.`}</p></div>
        ${v.canConfirm ? '<div class="acts"><button class="btn danger" id="dispute">Rozporovat</button><button class="btn" id="confirm">Potvrdit</button></div>' : ''}</div>`;
    } else if (m.status === 'disputed') {
      status = `<div class="card status-card"><div><h2>Výsledek je rozporovaný</h2><p>Rozhodne admin, nebo nahraj správný replay.</p></div>
        ${v.isAdmin && pending ? `<div class="acts"><button class="btn" id="confirm">Potvrdit výhru ${sideName(pending.winner)}</button></div>` : ''}</div>`;
    } else if (m.status === 'cancelled') {
      const lp = m.leftBy && players.find((p) => p.user_id === m.leftBy.id);
      const why = m.leftBy && m.leaveForgiven ? `${esc(m.leftBy.username)} zápas opustil, admin mu to odpustil. Elo se nikomu nezměnilo.`
        : m.leftBy
        ? `${esc(m.leftBy.username)} zápas opustil${lp?.elo_after != null ? ` a přišel o ${lp.elo_before - lp.elo_after} elo` : ''}. Ostatním se elo nezměnilo.`
        : m.cancelAuto ? `Zrušen automaticky: ${esc(m.cancelReason)} Elo se nezměnilo. Kdo se připojil, vrátil se do fronty.`
          : m.cancelReason ? `Zrušen hlasováním hráčů: „${esc(m.cancelReason)}“. Elo se nezměnilo.` : 'Elo se nezměnilo.';
      status = `<div class="card status-card"><div><h2>Zápas byl zrušen</h2><p>${why}</p></div></div>`;
    }

    const hasBots = players.some((p) => p.user_id.startsWith('bot-'));
    const testRofl = v.isAdmin && hasBots && ['in_progress', 'disputed'].includes(m.status)
      ? `<div class="card status-card"><div><h2>Testovací replay</h2><p>Stáhni ho a nahraj níže.</p></div>
        <div class="acts"><button class="btn ghost" data-test-rofl="BLUE">Vyhrál Blue</button><button class="btn ghost" data-test-rofl="RED">Vyhrál Red</button></div></div>` : '';

    const upload = v.canUpload && !cdLive ? `<label class="drop" id="drop"><input type="file" accept=".rofl" id="rofl" hidden>${IC.upload}
      <b>Nahrát replay vítěze</b><span class="muted small">Soubor .rofl stáhneš v klientu v historii zápasů.</span></label><p class="hint" id="upload-status"></p>` : '';

    // Podle replaye hrál někdo jiného championa, než mu kapitán vybral v draftu
    const mism = m.champMismatch || [];
    const mismatchCard = mism.length ? `<div class="card status-card warn-card"><div><h2>Jiný champion než v draftu</h2>
      <p>${mism.map((x) => `<b>${esc(x.username)}</b> hrál ${esc(champName(x.played))} místo ${esc(champName(x.drafted))}.`).join('<br>')}</p>
      ${m.status === 'awaiting_confirm' ? '<p class="hint">Pokud to nebylo domluvené, kapitán soupeře může výsledek rozporovat.</p>' : ''}</div></div>` : '';

    // Hlasování hráčů o zrušení (rozehraný zápas před nahráním výsledku)
    const cv = m.cancelVote;
    let cancelCard = '';
    if (cv?.request) {
      cancelCard = `<div class="card status-card cancel-vote active"><div><h2>Návrh na zrušení zápasu</h2>
        <p class="cv-reason"><b>${esc(cv.request.byName)}</b>: „${esc(cv.request.reason)}“</p>
        <p class="hint">Zápas se zruší bez změny ela, až to potvrdí aspoň ${cv.need} hráči z každého týmu.</p>
        <div class="cv">${['BLUE', 'RED'].map((s) => `<span class="cv-team ${s.toLowerCase()}"><b>${sideName(s)}</b>
          ${Array.from({ length: cv.need }, (_, i) => `<i class="${i < cv[s] ? 'on' : ''}"></i>`).join('')}<small>${Math.min(cv[s], cv.need)}/${cv.need}</small></span>`).join('')}</div></div>
        <div class="acts">${cv.mine ? '<button class="btn ghost" id="cv-undo">Vzít hlas zpět</button>' : '<button class="btn danger" id="cv-vote">Souhlasím se zrušením</button>'}
          <button class="btn ghost" id="leave">Opustit zápas</button></div></div>`;
    } else if (cv) {
      cancelCard = `<div class="card status-card cancel-vote"><div><h2>Problém se zápasem?</h2>
        <p>Navrhni zrušení s důvodem, nebo zápas opusť. Kdo zápas opustí, přijde o elo jako za prohru a má pauzu od hraní.</p></div>
        <div class="acts"><button class="btn ghost" id="cv-propose">Zrušit zápas</button><button class="btn danger" id="leave">Opustit zápas</button></div></div>`;
    }

    // Admin: opravy zápasu (i dohraného) – vítěz, jiný replay, zrušení, smazání
    const fin = m.status === 'finished';
    const adminCard = v.isAdmin ? `<div class="card admin-edit"><div class="card-head"><h2>Úpravy zápasu</h2><span class="chip-s off">Admin</span></div>
        <div class="ae-row"><span class="ae-lbl">Vítěz</span>
          <div class="ae-acts">${['BLUE', 'RED'].map((s) => `<button class="btn sm ${fin && m.winner === s ? `cur ${s.toLowerCase()}` : 'ghost'}" data-winner="${s}" ${fin && m.winner === s ? 'disabled' : ''}>${sideName(s)}</button>`).join('')}</div>
          <span class="hint">${fin ? 'Statistiky zůstanou, změní se jen výsledek.' : 'Zápas skončí bez replaye.'}</span></div>
        <div class="ae-row"><span class="ae-lbl">Replay</span>
          <div class="ae-acts"><label class="btn sm ghost"><input type="file" accept=".rofl" id="ae-rofl" hidden>Nahrát jiný .rofl</label></div>
          <span class="hint">Přepíše vítěze i statistiky, bez potvrzení soupeřem.</span></div>
        ${m.status === 'cancelled' && m.leftBy && !m.leaveForgiven ? `<div class="ae-row"><span class="ae-lbl">Opuštění</span>
          <div class="ae-acts"><button class="btn sm ghost" id="ae-forgive">Odpustit ${esc(m.leftBy.username)}</button></div>
          <span class="hint">Vrátí mu elo a zruší pauzu za opuštění.</span></div>` : ''}
        <div class="ae-row"><span class="ae-lbl">Zápas</span>
          <div class="ae-acts">${m.status !== 'cancelled' ? '<button class="btn sm ghost" id="ae-cancel">Zrušit</button>' : ''}<button class="btn sm danger" id="ae-delete">Smazat</button></div>
          <span class="hint">Zrušený zůstane v historii bez vlivu na elo, smazaný zmizí úplně.</span></div>
        <p class="hint ae-note">Po každé úpravě se elo všech hráčů přepočítá podle opravené historie zápasů.</p></div>` : '';

    const meta = [fmtDate(m.created_at), m.duration ? fmtDur(m.duration * 1000) : ''].filter(Boolean).join(', ');
    const keepScroll = cdLive && S.cd?.matchId === cd.matchId ? $('#cd-grid')?.scrollTop : 0;
    const board = cdLive ? '<section class="cd" id="cd" aria-label="Draft championů"></section>'
      : hasScore ? scoreboard()
        : `<div class="vs"><div class="vs-head">${th('BLUE', 'left')}<span></span>${th('RED', 'right')}</div><div class="rows">${rows}</div>${bansStrip()}</div>`;
    app.innerHTML = `
      <div class="mhead"><h1>Zápas #${m.id}</h1>${statusChip(m.status)}<span class="faint small">${meta}</span><span class="sp"></span>
        </div>
      ${lobby}
      ${streamsRow}
      <div class="stack">
        ${status}
        ${mismatchCard}
        ${cdLive ? '' : testRofl}
        ${board}
        ${upload}
        ${cancelCard}
        ${adminCard}
      </div>`;

    S.cdVoiceLinks = m.voice;
    if (cdLive) mountChampDraft(cd, players, keepScroll);
    else if (S.cd?.matchId === Number(id)) S.cd = null;

    const sendVote = async (yes, reason) => {
      const r = await api(`/api/matches/${id}/cancel-vote`, { method: 'POST', body: { vote: yes, reason } });
      toast(r.cancelled ? 'Zápas zrušen' : yes ? 'Hlas pro zrušení zaznamenán' : 'Hlas vzat zpět', 'success');
      refreshMe(); viewMatch(id);
    };
    const vote = (yes) => async () => { try { await sendVote(yes); } catch (e) { toast(e.message, 'error'); } };
    if ($('#cv-vote')) $('#cv-vote').onclick = vote(true);
    if ($('#cv-undo')) $('#cv-undo').onclick = vote(false);
    if ($('#cv-propose')) $('#cv-propose').onclick = () => openDialog({
      title: 'Zrušit zápas',
      body: 'Napiš, proč se má zápas zrušit. Ostatní hráči uvidí důvod a hlasují. Zruší se, až to potvrdí aspoň 3 hráči z každého týmu, elo se nezmění.',
      input: { label: 'Důvod', placeholder: 'Např. hráč se nepřipojil do lobby' },
      confirmLabel: 'Navrhnout zrušení',
      onSubmit: (reason) => {
        if (!reason || reason.length < 3) throw new Error('Napiš důvod zrušení.');
        return sendVote(true, reason);
      },
    });
    const li = m.leaveInfo;
    if ($('#leave')) $('#leave').onclick = () => openDialog({
      title: 'Opustit zápas',
      body: `Zápas se zruší pro všechny. Ty přijdeš o <b>${li.penalty} elo</b> (jako za prohru) a budeš mít <b>${li.timeout} min pauzu</b> od hraní.
        Je to tvoje ${li.count}. opuštění za posledních 24 hodin${li.count < 3 ? ', další pauza bude delší' : ''}. Ostatním se elo nezmění.`,
      confirmLabel: `Opustit zápas (−${li.penalty} elo)`,
      danger: true,
      onSubmit: async () => {
        const r = await api(`/api/matches/${id}/leave`, { method: 'POST' });
        toast(`Opustil jsi zápas: −${r.penalty} elo a ${r.timeout} min pauza`, 'success');
        refreshMe(); viewMatch(id);
      },
    });

    app.querySelectorAll('[data-copy]').forEach((b) => {
      b.onclick = () => navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Zkopírováno', 'success'));
    });
    const act = (url, msg) => async () => {
      try { await api(url, { method: 'POST' }); toast(msg, 'success'); refreshMe(); viewMatch(id); } catch (e) { toast(e.message, 'error'); }
    };
    if ($('#confirm')) $('#confirm').onclick = act(`/api/matches/${id}/confirm`, 'Výsledek potvrzen');
    if ($('#lh-reroll')) $('#lh-reroll').onclick = async () => {
      if (!confirm(`Vylosovat místo ${m.lobbyHost.username} jiného hráče, který založí lobby?`)) return;
      try { const r = await api(`/api/matches/${id}/lobby-host`, { method: 'POST' }); toast(`Lobby teď zakládá ${r.username}`, 'success'); viewMatch(id); }
      catch (e) { toast(e.message, 'error'); }
    };
    if ($('#ae-forgive')) $('#ae-forgive').onclick = async () => {
      if (!confirm(`Odpustit ${m.leftBy.username} opuštění? Dostane elo zpátky a zruší se mu pauza za opuštění.`)) return;
      try { const r = await api(`/api/admin/matches/${id}/forgive-leave`, { method: 'POST' }); toast(r.pauseCleared ? 'Odpuštěno, elo vráceno a pauza zrušena' : 'Odpuštěno, elo vráceno', 'success'); refreshMe(); viewMatch(id); }
      catch (e) { toast(e.message, 'error'); }
    };
    if ($('#dispute')) $('#dispute').onclick = () => { if (confirm('Rozporovat výsledek? Rozhodne admin.')) act(`/api/matches/${id}/dispute`, 'Výsledek rozporován')(); };
    app.querySelectorAll('[data-winner]').forEach((b) => { b.onclick = async () => {
      if (!confirm(`Nastavit vítěze ${sideName(b.dataset.winner)}? Elo všech hráčů se přepočítá.`)) return;
      try { await api(`/api/admin/matches/${id}/winner`, { method: 'POST', body: { winner: b.dataset.winner } }); toast(`Vítěz: ${sideName(b.dataset.winner)}`, 'success'); refreshMe(); viewMatch(id); }
      catch (e) { toast(e.message, 'error'); }
    }; });
    if ($('#ae-rofl')) $('#ae-rofl').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file || !confirm(`Nahrát ${file.name} místo současného výsledku? Elo všech hráčů se přepočítá.`)) { e.target.value = ''; return; }
      const fd = new FormData(); fd.append('rofl', file);
      try { const r = await api(`/api/admin/matches/${id}/rofl`, { method: 'POST', body: fd }); toast(`Replay nahrán, vyhrál ${sideName(r.winner)}`, 'success'); refreshMe(); viewMatch(id); }
      catch (err) { e.target.value = ''; toast(err.message, 'error'); }
    };
    if ($('#ae-cancel')) $('#ae-cancel').onclick = () => {
      if (confirm(fin ? 'Zrušit dohraný zápas? Zůstane v historii, ale elo a statistiky z něj se vrátí.' : 'Zrušit zápas bez změny ela?')) act(`/api/matches/${id}/cancel`, 'Zápas zrušen')();
    };
    if ($('#ae-delete')) $('#ae-delete').onclick = async () => {
      if (!confirm(`Smazat zápas #${id} úplně, i se statistikami? Tohle nejde vrátit.`)) return;
      try { await api(`/api/admin/matches/${id}`, { method: 'DELETE' }); toast(`Zápas #${id} smazán`, 'success'); refreshMe(); location.hash = '#/matches'; }
      catch (e) { toast(e.message, 'error'); }
    };

    const teams = { BLUE: teamOpgg('BLUE'), RED: teamOpgg('RED') };
    app.querySelectorAll('[data-scout]').forEach((b) => { b.onclick = () => openScout(id, b.dataset.scout, teams); });
    if (sub === 'scout') openScout(id, v.myTeam === 'BLUE' ? 'RED' : 'BLUE', teams);

    app.querySelectorAll('[data-test-rofl]').forEach((b) => {
      b.onclick = () => download(`/api/admin/matches/${id}/test-rofl?winner=${b.dataset.testRofl}`, `test-zapas-${id}-${b.dataset.testRofl}.rofl`);
    });

    const drop = $('#drop');
    if (drop) {
      const send = async (file) => {
        if (!file) return;
        if (!file.name.toLowerCase().endsWith('.rofl')) { toast('Vyber soubor .rofl', 'error'); return; }
        const st = $('#upload-status');
        st.textContent = `Nahrávám ${file.name}…`;
        const fd = new FormData(); fd.append('rofl', file);
        try {
          const r = await api(`/api/matches/${id}/result`, { method: 'POST', body: fd });
          toast(`Replay nahrán, vyhrál ${sideName(r.winner)}`, 'success');
          viewMatch(id);
        } catch (e) { st.textContent = ''; toast(e.message, 'error'); }
      };
      $('#rofl').onchange = (e) => send(e.target.files[0]);
      drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
      drop.ondragleave = () => drop.classList.remove('over');
      drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); send(e.dataTransfer.files[0]); };
    }
  }

  // ─────────── PROFIL ───────────
  async function viewProfile(id, sub) {
    if (!id) { location.hash = S.me ? profileHref(S.me.id) : '#/'; return; }
    let d;
    try { d = await api(`/api/users/${encodeURIComponent(id)}`); } catch (e) { app.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    const u = d.user; const s = d.stats;
    const games = u.wins + u.losses;
    const wr = games ? Math.round((u.wins / games) * 100) : null;
    const a = d.agg;

    const accounts = d.accounts.map((a) => `<div class="acc${a.is_main ? ' main' : ''}">
        <span class="reg">${esc(a.region)}</span>
        <div class="acc-main"><div class="rid"><a class="opgg-acc" href="${esc(opggProfile(a))}" target="_blank" rel="noopener" title="Profil na OP.GG">${esc(a.game_name)}<span class="faint">#${esc(a.tag_line)}</span>${IC.ext}</a>${a.is_main ? ' <span class="chip-s">Hlavní</span>' : ''}</div>
          ${a.rank && !a.rank.error ? `<div class="acc-rank">${miniCrest((a.rank.solo || a.rank.flex)?.tier)}${(a.rank.solo || a.rank.flex) ? rankShort(a.rank.solo || a.rank.flex) : 'Unranked'}${!a.rank.solo && a.rank.flex ? ' <span class="faint">Flex</span>' : ''}</div>` : ''}
          ${a.rank?.error === 'notFound' ? '<div class="acc-rank bad">Riot ID nenalezeno</div>' : ''}</div>
        ${d.isMe ? `<span class="acts">${!a.is_main && a.region === 'EUNE' ? `<button class="btn bare icon sm" data-main="${a.id}" title="Nastavit jako hlavní" aria-label="Nastavit jako hlavní">${IC.star}</button>` : ''}
          <button class="btn bare icon sm" data-del="${a.id}" title="Odebrat" aria-label="Odebrat účet">${IC.x}</button></span>` : ''}
      </div>`).join('') || '<div class="empty">Žádné účty</div>';

    const adjRow = (a) => `<div class="hrow adj"><span class="bar"></span><span class="adj-ic">${IC.edit}</span>
        <div style="min-width:0"><div class="nm">${a.kind === 'set' ? 'Elo nastavil admin' : 'Úprava ela od admina'}</div>
        <div class="meta">${fmtDate(a.at)}${a.reason ? `, ${esc(a.reason)}` : ''}</div></div>
        <span class="kda"></span><span class="end">${a.elo_before != null ? delta(a.elo_after - a.elo_before) : ''}</span></div>`;
    const timeline = [...d.history.map((h) => ({ t: h.created_at, h })), ...(d.eloAdjustments || []).map((a) => ({ t: a.at, a }))]
      .sort((x, y) => y.t - x.t).slice(0, 20);
    const history = timeline.map(({ h, a }) => {
      if (a) return adjRow(a);
      const cls = h.status === 'finished' ? (h.win ? 'w' : 'l') : h.left_by && !h.leave_forgiven_at ? 'l' : '';
      const end = h.elo_after != null ? delta(h.elo_after - h.elo_before) : statusChip(h.status);
      return `<a class="hrow ${cls}" href="#/match/${h.id}"><span class="bar"></span>${h.champion ? champIcon(h.champion, 36) : roleIcon(h.role)}
        <div style="min-width:0"><div class="nm">${esc(h.champion ? champName(h.champion) : ROLE_LABEL[h.role])}${h.is_captain ? ` <span class="crown" title="Kapitán">${IC.crown}</span>` : ''}</div>
        <div class="meta">${roleIcon(h.role, 'xs')}#${h.id}, ${fmtDate(h.created_at)}${h.left_by ? (h.leave_forgiven_at ? ', opustil zápas (odpuštěno)' : ', opustil zápas') : ''}</div></div>
        <span class="kda">${h.kills != null ? `${h.kills}/${h.deaths}/${h.assists}` : ''}</span><span class="end">${end}</span></a>`;
    }).join('');

    const streamChips = (d.streams || []).map((x) => `<a class="pstream ${x.platform}${x.live ? ' on' : ''}" href="${esc(x.url)}" target="_blank" rel="noopener"
        title="${esc(x.live ? `${x.name} – živě: ${x.live.title}` : `${x.name}: ${x.displayName}`)}">${x.live ? '<i class="rec"></i>' : IC.cast}<span>${esc(x.displayName)}</span><small>${x.live ? 'Živě' : x.name}</small></a>`).join('');
    const pct = (w, g) => Math.round((w / g) * 100);
    const roles = d.roles.map((r) => `<div class="srow">${roleIcon(r.role)}<span>${ROLE_LABEL[r.role]}</span>
      <span class="v">${r.games}×</span><span class="wrbar"><i style="width:${pct(r.wins, r.games)}%"></i></span><span class="v" style="margin-left:0;width:36px;text-align:right">${pct(r.wins, r.games)} %</span></div>`).join('');
    const champs = d.champions.map((c) => `<div class="srow">${champIcon(c.champion, 26)}<span class="nm">${esc(champName(c.champion))}</span>
      <span class="v">${c.games}×</span><span class="wrbar"><i style="width:${pct(c.wins, c.games)}%"></i></span><span class="v" style="margin-left:0;width:36px;text-align:right">${pct(c.wins, c.games)} %</span></div>`).join('');

    app.innerHTML = `
      <div class="phead">${avatar(u, 72)}
        <div style="min-width:0"><div class="pname"><h1>${esc(u.username)}</h1>${d.isMe ? `<button class="btn ghost sm" id="edit-profile">${IC.edit}Upravit profil</button>` : ''}</div>
          <div class="proles">${u.main_role ? `<span class="prole" title="Hlavní role">${roleIcon(u.main_role)}${ROLE_LABEL[u.main_role]}</span>` : d.isMe ? '<button class="prole missing" data-edit>Vyplň hlavní roli</button>' : ''}
            ${u.secondary_role ? `<span class="prole sec" title="Vedlejší role">${roleIcon(u.secondary_role)}${ROLE_LABEL[u.secondary_role]}</span>` : ''}
            ${streamChips}
            <span class="muted small">${d.rank ? `${d.rank}. místo v žebříčku` : 'Zatím bez zápasu'}</span></div></div>
        <div class="phead-right">${rankBlock(d.accounts.find((x) => x.is_main) || d.accounts[0])}<div class="pelo"><b>${u.elo}</b><span>elo</span></div></div></div>
      <div class="strip">
        <div><b>${games}</b><span>Zápasy</span></div>
        <div><b>${wr != null ? `${wr} %` : '–'}</b><span><span class="ok">${u.wins}</span> ${plural(u.wins, 'výhra', 'výhry', 'výher')}, <span class="bad">${u.losses}</span> ${plural(u.losses, 'prohra', 'prohry', 'proher')}</span></div>
        <div><b>${a ? fmtNum(a.kda, 2) : '–'}</b><span>KDA${a ? `, Ø ${fmtNum(a.kills)} / ${fmtNum(a.deaths)} / ${fmtNum(a.assists)}` : ''}</span></div>
        <div><b>${a ? fmtNum(a.csm) : '–'}</b><span>CS/min</span></div>
        <div><b>${a ? fmtNum(a.dpm, 0) : '–'}</b><span>Damage/min</span></div>
        <div><b>${a ? fmtPct(a.kp) : '–'}</b><span>KP</span></div>
      </div>
      <div class="cols">
        <div class="card"><div class="card-head"><h2>Historie</h2></div>
          ${history ? `<div class="list">${history}</div>` : '<div class="empty">Zatím žádné zápasy</div>'}</div>
        <div class="side-col">
          <div class="card"><div class="card-head"><h2>Účty</h2><span class="faint small">${d.accounts.length}/3</span></div>
            ${accounts}
            ${d.isMe && d.accounts.length < 3 ? `<form class="addf" id="add-acc">
              <input class="input" name="gameName" placeholder="Jméno" required maxlength="16" aria-label="Riot jméno">
              <input class="input" name="tagLine" placeholder="Tag" required maxlength="6" aria-label="Tag">
              <select class="input" name="region" aria-label="Region">${S.config.regions.map((r) => `<option ${r === 'EUNE' ? 'selected' : ''}>${r}</option>`).join('')}</select>
              <button class="btn icon" aria-label="Přidat účet">${IC.plus}</button></form>` : ''}
            ${d.isMe && !d.accounts.some((a) => a.is_main) ? '<p class="hint">Hlavní účet musí být EUNE.</p>' : ''}
          </div>
          ${roles ? `<div class="card"><div class="card-head"><h2>Role</h2></div>${roles}</div>` : ''}
          ${champs ? `<div class="card"><div class="card-head"><h2>Champions</h2></div>${champs}</div>` : ''}
        </div>
      </div>`;

    const reload = async () => { await refreshMe(); viewProfile(id); };
    app.querySelectorAll('#edit-profile, [data-edit]').forEach((b) => { b.onclick = () => openEditProfile(id, d.streams); });
    if (sub === 'edit' && d.isMe) openEditProfile(id, d.streams);
    const f = $('#add-acc');
    if (f) f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/api/me/accounts', { method: 'POST', body: { gameName: f.gameName.value, tagLine: f.tagLine.value, region: f.region.value } });
        toast('Účet přidán', 'success'); reload();
      } catch (err) { toast(err.message, 'error'); }
    };
    app.querySelectorAll('[data-del]').forEach((b) => { b.onclick = async () => {
      if (!confirm('Odebrat účet?')) return;
      try { await api(`/api/me/accounts/${b.dataset.del}`, { method: 'DELETE' }); reload(); } catch (err) { toast(err.message, 'error'); }
    }; });
    app.querySelectorAll('[data-main]').forEach((b) => { b.onclick = async () => {
      try { await api(`/api/me/accounts/${b.dataset.main}/main`, { method: 'POST' }); reload(); } catch (err) { toast(err.message, 'error'); }
    }; });
  }

  // ─────────── ÚPRAVA PROFILU ───────────
  function openEditProfile(profileId, streams = []) {
    if (!S.me) return;
    const me = S.me;
    let main = me.main_role || null;
    let secondary = me.secondary_role || null;
    document.getElementById('edit-root')?.remove();     // nikdy dvě okna přes sebe
    const root = document.createElement('div');
    root.id = 'edit-root';
    document.body.appendChild(root);
    const close = () => {
      root.remove();
      if (/\/edit$/.test(location.hash)) history.replaceState(null, '', `#/profile/${encodeURIComponent(profileId)}`);
    };
    const pick = (field, sel, withNone) => `<div class="role-pick${withNone ? ' with-none' : ''}" data-field="${field}">
      ${S.config.roles.map((r) => `<button type="button" class="rp${sel === r ? ' on' : ''}" data-role="${r}" ${field === 'secondary' && r === main ? 'disabled' : ''}>${roleIcon(r)}<span>${ROLE_LABEL[r]}</span></button>`).join('')}
      ${withNone ? `<button type="button" class="rp${!sel ? ' on' : ''}" data-role="">${IC.x}<span>Žádná</span></button>` : ''}</div>`;
    const PF = { twitch: 'Twitch', kick: 'Kick' };
    const streamFld = () => {
      const on = Object.entries(S.config.streams || {}).filter(([, v]) => v).map(([p]) => p);
      if (!on.length) return '';
      return `<div class="fld"><span>Streamy <small class="faint">nepovinné</small></span><div class="edit-streams">
        ${on.map((p) => {
          const x = streams.find((y) => y.platform === p);
          return `<div class="srow stream-row ${p}"><span class="pf-dot"></span><span>${PF[p]}</span>
            ${x ? `<span class="v nm">${esc(x.displayName)}</span><button type="button" class="btn bare icon sm" data-unlink-m="${p}" title="Odpojit" aria-label="Odpojit ${PF[p]}">${IC.x}</button>`
              : `<a class="btn sm ghost v" href="/auth/${p}">Propojit</a>`}</div>`;
        }).join('')}</div><small class="hint">Když během inhousu vysíláš, ostatní uvidí v lobby odkaz na stream.</small></div>`;
    };
    const draw = (nickVal) => {
      root.innerHTML = `<div class="overlay" data-backdrop><form class="card edit-box" id="edit-form" novalidate>
        <div class="card-head"><h2>Upravit profil</h2><button type="button" class="btn bare icon sm" data-cancel aria-label="Zavřít">${IC.x}</button></div>
        <label class="fld"><span>Přezdívka</span>
          <input class="input" name="nickname" maxlength="20" autocomplete="off" placeholder="${esc(me.discord_name || me.username)}" value="${esc(nickVal)}">
          <small class="hint">Prázdné pole = jméno z Discordu (${esc(me.discord_name || me.username)})</small></label>
        <div class="fld"><span>Hlavní role <b class="req">*</b></span>${pick('main', main, false)}</div>
        <div class="fld"><span>Vedlejší role <small class="faint">nepovinné</small></span>${pick('secondary', secondary, true)}</div>
        ${streamFld()}
        <div class="btn-row end"><button type="button" class="btn ghost" data-cancel>Zrušit</button><button class="btn" type="submit">Uložit</button></div>
      </form></div>`;
      const form = root.querySelector('#edit-form');
      root.querySelector('[data-backdrop]').addEventListener('click', (e) => { if (e.target.hasAttribute('data-backdrop')) close(); });
      root.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = close; });
      root.querySelectorAll('[data-unlink-m]').forEach((b) => { b.onclick = async () => {
        const p = b.dataset.unlinkM;
        try {
          const r = await api(`/api/me/streams/${p}`, { method: 'DELETE' });
          streams = r.streams; toast(`${PF[p]} odpojen`, 'success'); draw(form.nickname.value);
          if (route().name === 'profile') viewProfile(profileId);
        } catch (err) { toast(err.message, 'error'); }
      }; });
      root.querySelectorAll('.role-pick').forEach((g) => g.querySelectorAll('.rp').forEach((b) => {
        b.onclick = () => {
          const val = b.dataset.role || null;
          if (g.dataset.field === 'main') { main = val; if (secondary === main) secondary = null; } else secondary = val;
          draw(form.nickname.value);
        };
      }));
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (!main) { toast('Vyber hlavní roli', 'error'); return; }
        try {
          await api('/api/me/profile', { method: 'POST', body: { nickname: form.nickname.value, mainRole: main, secondaryRole: secondary } });
          toast('Profil uložen', 'success');
          close();
          await refreshMe();
          if (route().name === 'profile') viewProfile(profileId);
        } catch (err) { toast(err.message, 'error'); }
      };
      form.nickname.focus();
    };
    draw(me.name_custom ? me.username : '');
  }

  // ─────────── SCOUTING ───────────
  let scout = null; // { matchId, side, data, timer, opgg }
  const wrClass = (wins, games) => { const w = games ? wins / games : 0; return games >= 3 && w >= 0.6 ? 'ok' : games >= 3 && w <= 0.4 ? 'bad' : ''; };
  const wrCell = (wins, games) => `<div class="sc-num"><b class="${wrClass(wins, games)}">${games ? Math.round((wins / games) * 100) : 0} %</b><span>${games} ${plural(games, 'hra', 'hry', 'her')}</span></div>`;
  const champRow = (c) => `<div class="sc-champ">${champIcon(c.champion, 30)}<span class="nm">${esc(champName(c.champion))}</span>${wrCell(c.wins, c.games)}</div>`;

  function closeScout() {
    if (!scout) return;
    clearTimeout(scout.timer);
    scout = null;
    $('#scout-root').innerHTML = '';
    document.body.style.overflow = '';
  }

  async function openScout(matchId, side, opgg) {
    if (!S.me) { toast('Pro scouting se přihlas', 'error'); return; }
    if (scout && scout.timer) clearTimeout(scout.timer);
    scout = { matchId, side, data: null, timer: null, opgg: opgg || scout?.opgg || {} };
    document.body.style.overflow = 'hidden';
    renderScout();
    await loadScout();
  }

  async function loadScout() {
    const cur = scout;
    if (!cur) return;
    try {
      const d = await api(`/api/matches/${cur.matchId}/scout?side=${cur.side}`);
      if (scout !== cur) return;
      cur.data = d;
      renderScout();
      // dokud se soloq zápasy načítají, obnovovat
      const loading = d.riotApi && d.players.some((p) => p.soloq && (p.soloq.pending == null || p.soloq.pending > 0) && !p.soloq.error);
      if (loading) cur.timer = setTimeout(loadScout, 4000);
    } catch (e) { toast(e.message, 'error'); closeScout(); }
  }

  function scoutCard(p, d) {
    const a = p.account;
    const rk = a?.rank && !a.rank.error ? a.rank : null;
    const r = rk?.solo || rk?.flex;
    const rankHtml = !d.riotApi || !rk ? ''
      : r ? `<div class="sc-rank"><img class="emblem" src="/cdn/rank/${r.tier.toLowerCase()}.png" width="48" height="36" alt="">
          <div><b>${TIER_NAME(r.tier)}${APEX.includes(r.tier) ? '' : ` ${r.rank}`}</b><span>${r.lp} LP${rk.solo ? '' : ', Flex'}</span></div></div>`
        : `<div class="sc-rank">${miniCrest(null)}<div><b class="muted">Unranked</b></div></div>`;

    let soloq;
    const sq = p.soloq;
    if (!d.riotApi) soloq = '<p class="sc-note">Bez Riot API klíče</p>';
    else if (!a) soloq = '<p class="sc-note">Hráč nemá účet</p>';
    else if (a.rank?.error === 'notFound') soloq = '<p class="sc-note">Riot ID nenalezeno</p>';
    else if (!sq) soloq = '<p class="sc-note">Načítám…</p>';
    else {
      const rows = sq.champions.map(champRow).join('');
      const progress = sq.pending == null ? 'Načítám…'
        : sq.pending > 0 ? `Načteno ${sq.total - sq.pending} z ${sq.total} her` : '';
      soloq = (rows || (sq.pending === 0 ? '<p class="sc-note">Žádné soloq hry v sezóně</p>' : ''))
        + (progress ? `<p class="sc-note${sq.pending == null ? '' : ' small'}">${progress}</p>` : '');
    }

    const inh = p.inhouse;
    const inhouse = inh.champions.length ? inh.champions.map(champRow).join('') : '<p class="sc-note">Na této roli zatím nehrál</p>';

    return `<div class="sc-card">
      <div class="sc-top">
        <a href="${profileHref(p.user.id)}" class="sc-who">${avatar(p.user, 64)}<span class="nm">${esc(p.user.username)}</span></a>
        ${a ? `<a class="sc-rid" href="${esc(opggProfile(a))}" target="_blank" rel="noopener" title="Profil na OP.GG">${esc(a.game_name)}<span class="faint">#${esc(a.tag_line)}</span>${IC.ext}</a>` : ''}
        <div class="sc-role">${roleIcon(p.role)}</div>
        ${rankHtml}
      </div>
      <div class="sc-sec"><span class="sc-label">Soloq champions</span>${soloq}</div>
      <div class="sc-sec"><span class="sc-label">Inhouse – ${ROLE_LABEL[p.role]}${inh.games ? ` <span class="faint">${inh.games} ${plural(inh.games, 'hra', 'hry', 'her')}, ${Math.round((inh.wins / inh.games) * 100)} %</span>` : ''}</span>${inhouse}</div>
    </div>`;
  }

  function renderScout() {
    if (!scout) return;
    const d = scout.data;
    const since = d ? new Date(d.since).toLocaleDateString('cs-CZ') : '';
    $('#scout-root').innerHTML = `<div class="overlay sc-overlay" data-close>
      <div class="sc-panel" role="dialog" aria-modal="true" aria-label="Scouting týmu ${sideName(scout.side)}">
        <div class="sc-head">
          <h2>Scouting</h2>
          <div class="seg sc-seg"><button class="${scout.side === 'BLUE' ? 'active' : ''}" data-side="BLUE">Blue</button><button class="${scout.side === 'RED' ? 'active' : ''}" data-side="RED">Red</button></div>
          ${d?.riotApi ? `<span class="faint small">Soloq od ${since}</span>` : ''}
          <span class="sp"></span>
          ${scout.opgg[scout.side] ? `<a class="opgg" href="${esc(scout.opgg[scout.side])}" target="_blank" rel="noopener">OP.GG${IC.ext}</a>` : ''}
          <button class="btn bare icon" data-close aria-label="Zavřít">${IC.x}</button>
        </div>
        <div class="sc-grid">${d ? d.players.map((p) => scoutCard(p, d)).join('') : '<div class="empty">Načítám…</div>'}</div>
      </div></div>`;
    const root = $('#scout-root');
    root.querySelectorAll('[data-close]').forEach((el) => {
      el.addEventListener('click', (e) => { if (e.target === el || el.tagName === 'BUTTON') closeScout(); });
    });
    root.querySelectorAll('[data-side]').forEach((b) => { b.onclick = () => openScout(scout.matchId, b.dataset.side); });
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && scout) closeScout(); });

  // ─────────── ADMIN ───────────
  async function download(url, name) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Stažení selhalo');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await r.blob());
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) { toast(e.message, 'error'); }
  }

  // Jednoduché okno: nadpis, text, volitelně pole pro text, potvrzovací tlačítko
  function openDialog({ title, body, input, confirmLabel, danger, onSubmit }) {
    document.getElementById('edit-root')?.remove();
    const root = document.createElement('div');
    root.id = 'edit-root';
    document.body.appendChild(root);
    const close = () => root.remove();
    root.innerHTML = `<div class="overlay" data-backdrop><form class="card edit-box" novalidate>
      <div class="card-head"><h2>${esc(title)}</h2><button type="button" class="btn bare icon sm" data-cancel aria-label="Zavřít">${IC.x}</button></div>
      ${body ? `<p class="dlg-body">${body}</p>` : ''}
      ${input ? `<label class="fld"><span>${esc(input.label)}</span><input class="input" name="val" maxlength="${input.max || 200}" autocomplete="off" placeholder="${esc(input.placeholder || '')}"></label>` : ''}
      <div class="btn-row end"><button type="button" class="btn ghost" data-cancel>Zpět</button><button class="btn${danger ? ' danger' : ''}" type="submit">${esc(confirmLabel)}</button></div>
    </form></div>`;
    const form = root.querySelector('form');
    root.querySelector('[data-backdrop]').addEventListener('click', (e) => { if (e.target.hasAttribute('data-backdrop')) close(); });
    root.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = close; });
    form.querySelector('input')?.focus();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const btn = form.querySelector('[type=submit]');
      btn.disabled = true;
      try { await onSubmit(form.val?.value.trim()); close(); } catch (err) { btn.disabled = false; toast(err.message, 'error'); }
    };
  }

  // ─────────── admin: hráči, pauzy a bany ───────────
  async function loadPlayers() {
    try { S.players = (await api('/api/admin/users')).users; } catch (e) { toast(e.message, 'error'); S.players = []; }
    renderPlayers();
  }
  function renderPlayers() {
    const list = $('#pl-list');
    if (!list || !S.players) return;
    const q = ($('#pl-q')?.value || '').trim().toLowerCase();
    const f = $('#pl-filter .active')?.dataset.f || 'all';
    const rows = S.players.filter((u) => (f === 'all' || (f === 'online' && u.online) || (f === 'ban' && u.ban))
      && (!q || [u.username, u.discord_name, u.riot_id].some((x) => x && x.toLowerCase().includes(q))));
    $('#pl-count').textContent = `${S.players.length} registrovaných, ${S.players.filter((u) => u.online).length} online`;
    if (!rows.length) { list.innerHTML = '<div class="empty">Nikdo neodpovídá filtru</div>'; return; }
    const activity = (u) => {
      const st = u.status || {};
      if (st.activeMatch) return `<a class="chip-s run" href="#/match/${st.activeMatch}">Hraje #${st.activeMatch}</a>`;
      if (st.draft) return '<span class="chip-s run">Draft</span>';
      if (st.readyCheck) return '<span class="chip-s run">Potvrzuje hru</span>';
      if (st.queue) return `<span class="chip-s">Fronta: ${ROLE_LABEL[st.queue.role]}</span>`;
      return u.online ? '<span class="pl-on">Online</span>' : `<span class="faint">${ago(u.last_seen)}</span>`;
    };
    const ban = (u) => (u.ban
      ? `<span class="chip-s ${u.ban.type === 'ban' ? 'bad' : 'warn'}" title="${esc(u.ban.reason || 'bez důvodu')}${u.ban.byName ? ` · ${esc(u.ban.byName)}` : ''}">${u.ban.type === 'ban' ? 'Ban' : `Pauza do ${fmtDate(u.ban.until)}`}</span>
         ${u.ban.reason ? `<small class="pl-why">${esc(u.ban.reason)}</small>` : ''}`
      : '<span class="faint">–</span>');
    const acts = (u) => {
      const elo = `<button class="btn sm ghost" data-elo="${esc(u.id)}">Elo</button>`;
      if (u.ban) return `${elo}<button class="btn sm ghost" data-unban="${esc(u.id)}">${u.ban.type === 'ban' ? 'Zrušit ban' : 'Zrušit pauzu'}</button>`;
      if (u.isAdmin) return `${elo}<span class="chip-s off">Admin</span>`;
      return `${elo}<button class="btn sm ghost" data-ban="${esc(u.id)}" data-type="pause">Pauza</button><button class="btn sm danger" data-ban="${esc(u.id)}" data-type="ban">Ban</button>`;
    };
    list.innerHTML = `<div class="prow head"><span>Hráč</span><span>Hlavní účet</span><span class="num">Elo</span><span>Aktivita</span><span>Trest</span><span></span></div>`
      + rows.map((u) => `<div class="prow${u.ban ? ' banned' : ''}">
        <a class="pl-who" href="${profileHref(u.id)}"><span class="pl-av${u.online ? ' on' : ''}">${avatar(u, 34)}</span>
          <span style="min-width:0"><b class="nm">${esc(u.username)}</b>${u.discord_name && u.discord_name !== u.username ? `<small>${esc(u.discord_name)}</small>` : ''}</span></a>
        <span class="pl-acc">${u.main_role ? roleIcon(u.main_role) : ''}<span class="nm">${u.riot_id ? esc(u.riot_id) : '<span class="faint">bez účtu</span>'}</span></span>
        <span class="num pl-elo">${u.elo}</span>
        <span>${activity(u)}</span>
        <span class="pl-ban${u.ban ? '' : ' none'}">${ban(u)}</span>
        <span class="pl-acts">${acts(u)}</span></div>`).join('');
    list.querySelectorAll('[data-ban]').forEach((b) => { b.onclick = () => openBan(S.players.find((u) => u.id === b.dataset.ban), b.dataset.type); });
    list.querySelectorAll('[data-elo]').forEach((b) => { b.onclick = () => openElo(S.players.find((u) => u.id === b.dataset.elo)); });
    list.querySelectorAll('[data-unban]').forEach((b) => { b.onclick = async () => {
      const u = S.players.find((x) => x.id === b.dataset.unban);
      const what = u.ban?.type === 'ban' ? 'ban' : 'pauzu';
      if (!confirm(`Zrušit ${what} hráči ${u.username}?`)) return;
      try { await api(`/api/admin/users/${encodeURIComponent(u.id)}/unban`, { method: 'POST' }); toast(u.ban?.type === 'ban' ? 'Ban zrušen' : 'Pauza zrušena', 'success'); loadPlayers(); }
      catch (e) { toast(e.message, 'error'); }
    }; });
  }
  // Okno s trestem: pauza (délka) nebo ban, důvod uvidí hráč
  function openBan(u, type = 'pause') {
    if (!u) return;
    const DUR = [[30, '30 min'], [60, '1 hodina'], [1440, '1 den'], [4320, '3 dny'], [10080, '7 dní'], [43200, '30 dní']];
    let minutes = 1440;
    document.getElementById('edit-root')?.remove();
    const root = document.createElement('div');
    root.id = 'edit-root';
    document.body.appendChild(root);
    const close = () => root.remove();
    const draw = (reason = '') => {
      root.innerHTML = `<div class="overlay" data-backdrop><form class="card edit-box" id="ban-form" novalidate>
        <div class="card-head"><h2>Trest pro ${esc(u.username)}</h2><button type="button" class="btn bare icon sm" data-cancel aria-label="Zavřít">${IC.x}</button></div>
        <div class="fld"><span>Typ</span><div class="seg ban-seg"><button type="button" data-t="pause" class="${type === 'pause' ? 'active' : ''}">Pauza</button><button type="button" data-t="ban" class="${type === 'ban' ? 'active' : ''}">Ban</button></div></div>
        ${type === 'pause' ? `<div class="fld"><span>Délka</span><div class="dur">${DUR.map(([m, l]) => `<button type="button" class="rp${m === minutes ? ' on' : ''}" data-m="${m}">${l}</button>`).join('')}</div>
          <small class="hint">Do ${fmtDate(Date.now() + minutes * 60000)}</small></div>` : ''}
        <label class="fld"><span>Důvod <small class="faint">nepovinné, hráč ho uvidí</small></span><input class="input" name="reason" maxlength="200" autocomplete="off" value="${esc(reason)}"></label>
        <p class="hint">${type === 'ban' ? 'Ban platí, dokud ho nezrušíš.' : 'Pauza skončí sama.'} Hráč hned vypadne z fronty a nepřidá se do ní ani přes Discord. Rozehraný zápas se nepřeruší.</p>
        <div class="btn-row end"><button type="button" class="btn ghost" data-cancel>Zrušit</button><button class="btn danger" type="submit">${type === 'ban' ? 'Dát ban' : 'Dát pauzu'}</button></div>
      </form></div>`;
      const form = root.querySelector('#ban-form');
      root.querySelector('[data-backdrop]').addEventListener('click', (e) => { if (e.target.hasAttribute('data-backdrop')) close(); });
      root.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = close; });
      root.querySelectorAll('[data-t]').forEach((b) => { b.onclick = () => { type = b.dataset.t; draw(form.reason.value); }; });
      root.querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => { minutes = Number(b.dataset.m); draw(form.reason.value); }; });
      form.onsubmit = async (e) => {
        e.preventDefault();
        try {
          await api(`/api/admin/users/${encodeURIComponent(u.id)}/ban`, { method: 'POST', body: { type, minutes, reason: form.reason.value } });
          toast(type === 'ban' ? `${u.username} má ban` : `${u.username} má pauzu`, 'success');
          close(); loadPlayers();
        } catch (err) { toast(err.message, 'error'); }
      };
    };
    draw();
  }

  // Okno Elo: přičíst/odečíst nebo nastavit (reset), odpuštění opuštění zápasu, historie ručních úprav
  async function openElo(u) {
    if (!u) return;
    document.getElementById('edit-root')?.remove();
    const root = document.createElement('div');
    root.id = 'edit-root';
    document.body.appendChild(root);
    let changed = false;
    const close = () => { root.remove(); if (changed) loadPlayers(); };
    let mode = 'delta';
    let info;
    const load = async () => { info = await api(`/api/admin/users/${encodeURIComponent(u.id)}/elo`); };
    try { await load(); } catch (e) { toast(e.message, 'error'); root.remove(); return; }
    const sign = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
    // co z hodnoty v poli vyjde: { ok, n, after }
    const calc = (val) => {
      const cur = info.user.elo;
      const n = Math.round(Number(val));
      const ok = String(val).trim() !== '' && Number.isFinite(n) && (mode === 'set' ? n >= 0 && n <= 5000 && n !== cur : n !== 0 && Math.abs(n) <= 2000);
      return { ok, n, after: ok ? (mode === 'set' ? n : Math.max(0, cur + n)) : null };
    };
    const nowHtml = (after) => `<b>${info.user.elo}</b>${after != null ? `<span class="elo-arrow">→</span><b class="elo-new">${after}</b>` : ''}`;
    const draw = (val = '', reason = '') => {
      const cur = info.user.elo;
      const { ok, after } = calc(val);
      const quick = mode === 'delta'
        ? [-25, -10, 10, 25].map((d) => `<button type="button" class="rp" data-q="${d}">${sign(d)}</button>`).join('')
        : `<button type="button" class="rp" data-q="${info.start}">Reset na ${info.start}</button>`;
      const leaves = info.leaves.map((l) => {
        const lost = l.elo_before != null && l.elo_after != null ? l.elo_before - l.elo_after : null;
        return `<div class="el-row"><a href="#/match/${l.id}" class="el-what">Zápas #${l.id}<small>${fmtDate(l.at)}</small></a>
          ${l.forgiven_at ? `<span class="chip-s ok" title="${esc(l.forgiven_by || '')}">Odpuštěno</span><span></span>`
            : `<span class="el-d bad">${lost != null ? sign(-lost) : ''}</span><button type="button" class="btn sm ghost" data-forgive="${l.id}">Odpustit</button>`}</div>`;
      }).join('');
      const adjs = info.adjustments.map((a) => `<div class="el-row"><span class="el-what">${a.kind === 'set' ? (a.amount === info.start ? 'Reset' : 'Nastaveno') : 'Úprava'}
          <small>${fmtDate(a.at)}${a.by_name ? `, ${esc(a.by_name)}` : ''}${a.reason ? `, „${esc(a.reason)}“` : ''}</small></span>
          <span class="el-d">${a.elo_before != null ? `${sign(a.elo_after - a.elo_before)}` : ''}<small>${a.elo_before ?? ''} → ${a.elo_after ?? ''}</small></span>
          <button type="button" class="btn sm ghost" data-revert="${a.id}">Vrátit</button></div>`).join('');
      const pause = info.ban && info.ban.type === 'pause' ? `<p class="hint">Má pauzu do ${fmtDate(info.ban.until)}.${info.ban.reason ? ` Důvod: ${esc(info.ban.reason)}` : ''}
          <button type="button" class="btn bare sm" data-unpause>Zrušit pauzu</button></p>` : '';
      root.innerHTML = `<div class="overlay" data-backdrop><form class="card edit-box elo-box" id="elo-form" novalidate>
        <div class="card-head"><h2>Elo hráče ${esc(info.user.username)}</h2><button type="button" class="btn bare icon sm" data-cancel aria-label="Zavřít">${IC.x}</button></div>
        <div class="elo-now">${nowHtml(after)}</div>
        <div class="fld"><span>Úprava</span><div class="seg"><button type="button" data-mode="delta" class="${mode === 'delta' ? 'active' : ''}">Přičíst / odečíst</button><button type="button" data-mode="set" class="${mode === 'set' ? 'active' : ''}">Nastavit</button></div></div>
        <label class="fld"><span>${mode === 'delta' ? 'Kolik elo (záporné číslo odečte)' : 'Nové elo'}</span>
          <input class="input" name="val" type="number" inputmode="numeric" step="1" ${mode === 'set' ? 'min="0"' : ''} value="${esc(val)}" placeholder="${mode === 'delta' ? 'např. 18 nebo -10' : String(cur)}" autocomplete="off"></label>
        <div class="dur elo-quick">${quick}</div>
        <label class="fld"><span>Důvod <small class="faint">nepovinné, hráč ho dostane do DM</small></span><input class="input" name="reason" maxlength="200" autocomplete="off" value="${esc(reason)}"></label>
        <p class="hint">Úprava se zapíše do historie ela, takže vydrží i přepočet po změně starého zápasu. Vrátit ji jde níž.</p>
        <div class="btn-row end"><button type="button" class="btn ghost" data-cancel>Zavřít</button><button class="btn" type="submit" id="elo-save" ${ok ? '' : 'disabled'}>Uložit</button></div>
        ${info.leaves.length ? `<div class="el-sec"><h3>Opuštění zápasů</h3>${pause}${leaves}
          <p class="hint">Odpustit = hráč dostane elo zpátky, zruší se mu pauza za opuštění a opuštění se nepočítá do dalších pauz.</p></div>` : pause ? `<div class="el-sec">${pause}</div>` : ''}
        ${adjs ? `<div class="el-sec"><h3>Ruční úpravy</h3>${adjs}</div>` : ''}
      </form></div>`;
      const form = root.querySelector('#elo-form');
      root.querySelector('[data-backdrop]').addEventListener('click', (e) => { if (e.target.hasAttribute('data-backdrop')) close(); });
      root.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = close; });
      root.querySelectorAll('[data-mode]').forEach((b) => { b.onclick = () => { mode = b.dataset.mode; draw('', form.reason.value); }; });
      root.querySelectorAll('[data-q]').forEach((b) => { b.onclick = () => draw(b.dataset.q, form.reason.value); });
      form.val.oninput = () => {
        const c = calc(form.val.value);
        root.querySelector('.elo-now').innerHTML = nowHtml(c.after);
        root.querySelector('#elo-save').disabled = !c.ok;
      };
      const after2 = async (fn, msg) => {
        try { await fn(); changed = true; toast(msg, 'success'); await load(); refreshMe(); draw('', ''); } catch (err) { toast(err.message, 'error'); }
      };
      root.querySelectorAll('[data-forgive]').forEach((b) => { b.onclick = () => {
        if (!confirm(`Odpustit ${info.user.username} opuštění zápasu #${b.dataset.forgive}? Dostane elo zpátky a zruší se mu pauza za opuštění.`)) return;
        after2(() => api(`/api/admin/matches/${b.dataset.forgive}/forgive-leave`, { method: 'POST' }), 'Opuštění odpuštěno');
      }; });
      root.querySelectorAll('[data-revert]').forEach((b) => { b.onclick = () => {
        if (!confirm('Vrátit tuto úpravu ela?')) return;
        after2(() => api(`/api/admin/elo-adjustments/${b.dataset.revert}`, { method: 'DELETE' }), 'Úprava vrácena');
      }; });
      root.querySelector('[data-unpause]')?.addEventListener('click', () => {
        after2(() => api(`/api/admin/users/${encodeURIComponent(u.id)}/unban`, { method: 'POST' }), 'Pauza zrušena');
      });
      form.onsubmit = (e) => {
        e.preventDefault();
        const c = calc(form.val.value);
        if (!c.ok) return;
        after2(() => api(`/api/admin/users/${encodeURIComponent(u.id)}/elo`, { method: 'POST', body: { mode, value: c.n, reason: form.reason.value } }),
          `Elo ${info.user.username}: ${cur} → ${c.after}`);
      };
    };
    draw();
    root.querySelector('[name=val]').focus();
  }

  function viewAdmin() {
    if (!S.me?.isAdmin) { app.innerHTML = '<div class="empty">Jen pro adminy</div>'; return; }
    app.innerHTML = `<h1 class="page-title">Admin</h1>
      <div class="card players-card">
        <div class="card-head"><h2>Hráči</h2><span class="faint small" id="pl-count"></span></div>
        <div class="pl-tools"><input class="input" id="pl-q" placeholder="Hledat jméno, Discord nebo Riot ID" autocomplete="off">
          <div class="seg" id="pl-filter"><button data-f="all" class="active">Všichni</button><button data-f="online">Online</button><button data-f="ban">S trestem</button></div></div>
        <div class="pl-list" id="pl-list"><div class="empty">Načítám…</div></div>
      </div>
      <div class="admin-grid">
        <div class="card">
          <div class="card-head"><h2>Test s boty</h2></div>
          <p class="muted">Připoj se do fronty a volná místa doplň boty. Boti hru přijmou a v draftu volí sami. Ty budeš kapitán.</p>
          <div class="btn-row"><button class="btn" id="bots-fill">Doplnit frontu boty</button>
            <button class="btn danger" id="bots-clean">Smazat testovací data</button></div>
          <p class="muted bots-one">Přidat jednoho bota na roli. Na plnou roli se zařadí do pořadí, takže jde zkusit víc hráčů na jedné roli.</p>
          <div class="btn-row">${S.config.roles.map((r) => `<button class="btn sm ghost" data-bot="${r}">${roleIcon(r, 'xs')}${ROLE_LABEL[r]}</button>`).join('')}</div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Riot API</h2>${S.config.riotApi ? '<span class="chip-s ok">Klíč nastavený</span>' : '<span class="chip-s bad">Klíč chybí</span>'}</div>
          <p class="muted">${S.config.riotApi ? 'Ranky hráčů se načítají a obnovují každých 30 minut.' : 'Bez proměnné RIOT_API_KEY se ranky hráčů nezobrazí.'}</p>
        </div>
        <div class="card">
          <div class="card-head"><h2>Kontrola replaye</h2></div>
          <label class="drop" id="chk-drop"><input type="file" accept=".rofl" id="chk-file" hidden>${IC.upload}
            <b>Nahraj libovolný .rofl</b><span class="muted small">Ukáže, co z něj web přečte. Nic se neuloží.</span></label>
          <p class="hint" id="chk-status"></p>
        </div>
      </div>
      <div id="chk-out"></div>`;

    loadPlayers();
    $('#pl-q').oninput = () => renderPlayers();
    $('#pl-filter').querySelectorAll('button').forEach((b) => { b.onclick = () => {
      $('#pl-filter').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b)); renderPlayers();
    }; });

    $('#bots-fill').onclick = async () => {
      try { const r = await api('/api/admin/bots/fill', { method: 'POST' }); toast(r.added ? `Přidáno botů: ${r.added}` : 'Fronta je už plná', 'success'); location.hash = '#/'; }
      catch (e) { toast(e.message, 'error'); }
    };
    app.querySelectorAll('[data-bot]').forEach((b) => { b.onclick = async () => {
      try {
        const r = await api('/api/admin/bots/add', { method: 'POST', body: { role: b.dataset.bot } });
        toast(r.started ? `${r.name} doplnil hru – začíná potvrzení` : r.waiting ? `${r.name}: ${ROLE_LABEL[r.role]}, ${r.waiting}. v pořadí` : `${r.name} je ve frontě na ${ROLE_LABEL[r.role]}`, 'success');
      } catch (e) { toast(e.message, 'error'); }
    }; });
    $('#bots-clean').onclick = async () => {
      if (!confirm('Smazat všechny boty a zápasy s nimi? Hráčům se vrátí elo z těchto zápasů.')) return;
      try { const r = await api('/api/admin/bots/cleanup', { method: 'POST' }); toast(`Smazáno zápasů: ${r.matches}`, 'success'); refreshMe(); }
      catch (e) { toast(e.message, 'error'); }
    };

    const drop = $('#chk-drop');
    const check = async (file) => {
      if (!file) return;
      $('#chk-status').textContent = `Čtu ${file.name}…`;
      $('#chk-out').innerHTML = '';
      const fd = new FormData(); fd.append('rofl', file);
      try {
        const r = await api('/api/admin/rofl-check', { method: 'POST', body: fd });
        const win = r.players.find((p) => p.win)?.team;
        $('#chk-status').textContent = '';
        $('#chk-out').innerHTML = `<div class="card chk">
          <div class="card-head"><h2>${win ? `Vyhrál ${sideName(win)}` : 'Vítěz nenalezen'}</h2>
            <span class="faint small">${esc(file.name)}, verze ${esc(r.gameVersion || '?')}, ${fmtDur(r.gameLength * 1000)}</span></div>
          <table class="tbl"><thead><tr><th>Strana</th><th>Hráč</th><th>Pozice</th><th>Champion</th><th class="num">KDA</th><th class="num">CS</th><th class="num">Dmg</th><th class="num">Vision</th></tr></thead><tbody>
          ${r.players.map((p) => `<tr><td>${sideChip(p.team)}</td><td>${esc(p.gameName)}<span class="faint">#${esc(p.tagLine)}</span>${p.win ? ' <span class="chip-s ok">Výhra</span>' : ''}</td>
            <td>${RIOT_POSITION[p.position] ? roleIcon(RIOT_POSITION[p.position]) : '<span class="faint">–</span>'}</td>
            <td><span class="cell-champ">${champIcon(p.champion, 26)}${esc(champName(p.champion))}</span></td><td class="num">${p.kills}/${p.deaths}/${p.assists}</td>
            <td class="num">${p.cs}</td><td class="num">${p.damage.toLocaleString('cs-CZ')}</td><td class="num">${p.vision}</td></tr>`).join('')}
          </tbody></table></div>`;
      } catch (e) { $('#chk-status').textContent = ''; toast(e.message, 'error'); }
    };
    $('#chk-file').onchange = (e) => check(e.target.files[0]);
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); check(e.dataTransfer.files[0]); };
  }

  // ─────────── ŽEBŘÍČEK / ZÁPASY ───────────
  async function viewLeaderboard() {
    const d = await api('/api/leaderboard');
    const rows = d.players.map((p, i) => {
      const wr = Math.round((p.wins / (p.wins + p.losses)) * 100);
      return `<a class="lrow" href="${profileHref(p.id)}"><span class="rank${i < 3 ? ' top' : ''}">${i + 1}</span>
        <span class="who">${avatar(p, 34)}<span class="nm">${esc(p.username)}</span></span>
        <span class="wl"><span class="ok">${p.wins}</span><span class="faint"> / </span><span class="bad">${p.losses}</span></span>
        <span class="wr"><span class="wrbar"><i style="width:${wr}%"></i></span>${wr} %</span>
        <span class="elo">${p.elo}</span></a>`;
    }).join('');
    app.innerHTML = `<h1 class="page-title">Žebříček</h1>
      <div class="card">${rows ? `<div class="list">${rows}</div>` : '<div class="empty">Zatím nikdo nedohrál zápas</div>'}</div>`;
  }

  // ─────────── STATISTIKY ───────────
  const STAT_COLS = [
    { key: 'games', label: 'Games', fmt: (n) => n },
    { key: 'winrate', label: 'Winrate', fmt: fmtPct },
    { key: 'kills', label: 'Kills', fmt: (n) => fmtNum(n) },
    { key: 'deaths', label: 'Deaths', fmt: (n) => fmtNum(n) },
    { key: 'assists', label: 'Assists', fmt: (n) => fmtNum(n) },
    { key: 'kda', label: 'KDA', fmt: (n) => fmtNum(n, 2) },
    { key: 'csm', label: 'CS', fmt: (n) => fmtNum(n) },
    { key: 'dpm', label: 'DPM', fmt: (n) => fmtNum(n, 0) },
    { key: 'vpm', label: 'Vision', fmt: (n) => fmtNum(n, 2) },
    { key: 'kp', label: 'KP', fmt: fmtPct },
  ];
  let statsSort = { key: 'games', dir: -1 };
  let statsRows = [];

  async function viewStats() {
    statsRows = (await api('/api/stats')).players;
    renderStats();
  }

  function renderStats() {
    const { key, dir } = statsSort;
    const val = (p) => (p[key] == null ? -Infinity : p[key]);
    const rows = [...statsRows].sort((x, y) => (val(x) - val(y)) * dir || y.games - x.games);
    app.innerHTML = `<div class="page-head"><h1>Statistiky</h1></div>
      <div class="card table-card">${rows.length ? `<table class="stbl">
        <colgroup><col class="c-pl">${STAT_COLS.map(() => '<col>').join('')}</colgroup>
        <thead><tr><th class="pl">Hráč</th>${STAT_COLS.map((c) => `<th class="num"><button class="sort${c.key === key ? ' on' : ''}" data-sort="${c.key}"><span class="arr" aria-hidden="true">${c.key === key ? (dir < 0 ? '↓' : '↑') : ''}</span>${c.label}</button></th>`).join('')}</tr></thead>
        <tbody>${rows.map((p) => `<tr class="${S.me && p.id === S.me.id ? 'me' : ''}">
          <td class="pl"><a class="who" href="${profileHref(p.id)}">${avatar(p, 28)}<span class="nm">${esc(p.username)}</span></a></td>
          ${STAT_COLS.map((c) => `<td class="num${c.key === key ? ' on' : ''}">${c.fmt(p[c.key])}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>` : '<div class="empty">Zatím žádné dohrané zápasy</div>'}</div>`;
    app.querySelectorAll('[data-sort]').forEach((b) => {
      b.onclick = () => {
        statsSort = statsSort.key === b.dataset.sort ? { key: b.dataset.sort, dir: -statsSort.dir } : { key: b.dataset.sort, dir: -1 };
        renderStats();
      };
    });
  }

  async function viewMatches() {
    const d = await api('/api/matches');
    const row = (m) => {
      const team = (s) => m.players.filter((p) => p.team === s).map((p) => avatar({ id: p.user_id, username: p.username, avatar: p.avatar }, 26)).join('');
      return `<a class="mlrow" href="#/match/${m.id}"><span class="rank">#${m.id}</span>
        <span class="teams"><span class="avs blue">${team('BLUE')}</span><span class="faint small">vs</span><span class="avs red">${team('RED')}</span>
        ${m.winner ? sideChip(m.winner) : ''}</span>
        ${statusChip(m.status)}<span class="when">${fmtDate(m.created_at)}</span></a>`;
    };
    app.innerHTML = `<h1 class="page-title">Zápasy</h1>
      ${d.active.length ? `<div class="card"><div class="list">${d.active.map(row).join('')}</div></div>` : ''}
      <h2 class="section-title">Dohrané</h2>
      <div class="card">${d.recent.length ? `<div class="list">${d.recent.map(row).join('')}</div>` : '<div class="empty">Zatím žádné zápasy</div>'}</div>`;
  }

  // ─────────── časovače ───────────
  function tick() {
    document.querySelectorAll('.ring[data-deadline]').forEach((el) => {
      const total = Number(el.dataset.total);
      const left = Math.max(0, Number(el.dataset.deadline) - now());
      const c = Number(el.dataset.c);
      el.querySelector('.bar').style.strokeDashoffset = String(c * (1 - Math.min(1, left / total)));
      el.querySelector('.num').textContent = total > 99000 ? fmtDur(left + 999) : String(Math.ceil(left / 1000));
      el.classList.toggle('urgent', left < 10000);
    });
    document.querySelectorAll('[data-since]').forEach((el) => { el.textContent = fmtDur(now() - Number(el.dataset.since)); });
  }
  setInterval(tick, 250);

  // ─────────── socket události ───────────
  socket.on('queue_state', (q) => {
    syncTime(q.serverNow);
    S.queue = q;
    if (route().name === 'home') { renderQueue(); loadLive(); }
    renderDock();
  });
  socket.on('ready_check', (rc) => {
    syncTime(rc.serverNow);
    const fresh = !S.ready || S.ready.id !== rc.id;
    S.ready = rc; renderReady();
    if (fresh) { beep(); refreshMe(); }
  });
  socket.on('ready_end', (r) => {
    S.ready = null; renderReady();
    if (r.message) toast(r.message, r.success ? 'success' : 'error');
    refreshMe();
  });
  socket.on('draft_start', ({ id }) => { refreshMe(); location.hash = `#/draft/${id}`; });
  socket.on('draft_state', (st) => {
    if (st.id !== S.draftId) return;
    syncTime(st.serverNow);
    S.draft = st; renderDraft();
  });
  socket.on('draft_chat', ({ id, message }) => {
    if (id !== S.draftId) return;
    (message.channel === 'team' ? S.chat.team : S.chat.all).push(message);
    renderChat();
  });
  socket.on('draft_team_chat', ({ id, messages }) => {
    if (id !== S.draftId) return;
    S.chat.team = messages.slice(); renderChat();
  });
  socket.on('draft_done', ({ id, matchId }) => {
    refreshMe();
    if (id === S.draftId) setTimeout(() => { if (S.draftId === id) location.hash = `#/match/${matchId}`; }, 2500);
  });
  socket.on('champ_state', (st) => {
    syncTime(st.serverNow);
    const viewing = !!$('#cd') && String(S.matchId) === String(st.matchId);
    const mySide = S.me && (st.captains.BLUE === S.me.id ? 'BLUE' : st.captains.RED === S.me.id ? 'RED' : null);
    // kapitánovi pípne, když na něm něco čeká (tah v draftu, rozdělení rolí); mimo stránku zápasu i oznámení
    let need = null;
    if (mySide && st.phase === 'draft' && st.turn?.side === mySide) need = [`${st.step}`, 'Jsi na řadě v draftu championů'];
    else if (mySide && st.phase === 'roles' && !st.submitted[mySide]) need = ['roles', 'Rozděl championy do rolí'];
    else if (mySide && st.phase === 'ready' && !st.ready[mySide]) need = ['ready', 'Draft championů čeká na tvoje Připraven'];
    if (need && S.cdBeep !== `${st.matchId}:${need[0]}`) {
      S.cdBeep = `${st.matchId}:${need[0]}`;
      if (need[0] !== 'ready') beep();
      if (!viewing) toast(`${need[1]}, zápas #${st.matchId}`, 'info');
    }
    if (!viewing || st.done) return;      // konec draftu přinese match_update
    S.cd = st;
    renderChampDraft();
  });
  socket.on('match_update', ({ id }) => { refreshMe(); if (String(id) === String(S.matchId)) viewMatch(String(id)); });
  socket.on('me_changed', async () => { await refreshMe(); if (route().name === 'home') render(); });
  socket.on('matches_changed', () => { if (route().name === 'home' && S.me) loadLive(); });
  socket.on('connect', () => {
    if (S.draftId) emit('draft_join', { id: S.draftId }).then((r) => { if (r?.state) { S.draft = r.state; S.chat = r.chat; renderDraft(); renderChat(); } });
    if (S.matchId) emit('match_join', { id: S.matchId });
  });

  // ─────────── start ───────────
  (async () => {
    const champs = ensureChamps();
    S.config = await api('/api/config');
    await refreshMe();
    await Promise.race([champs, new Promise((r) => setTimeout(r, 2500))]);
    const qs = new URLSearchParams(location.search);
    if (qs.get('error') === 'oauth') toast('Přihlášení přes Discord se nezdařilo', 'error');
    if (qs.get('linked')) toast(`${{ twitch: 'Twitch', kick: 'Kick' }[qs.get('linked')] || 'Stream'} propojen`, 'success');
    if (qs.get('link_error')) toast(qs.get('link_error'), 'error');
    if (qs.has('linked') || qs.has('link_error')) history.replaceState(null, '', `/${location.hash}`);
    if (S.status?.draft && route().name === 'home') location.hash = `#/draft/${S.status.draft}`;
    render();
  })();
})();
