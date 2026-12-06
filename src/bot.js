// Discord bot – fronta v textové roomce "queue", voice roomky pro týmy, pozvánky, DM notifikace.
// Když není nastaven DISCORD_BOT_TOKEN, všechny funkce jsou no-op a web funguje dál.
const config = require('./config');
const db = require('./db');

let client = null;
let ready = false;
let djs = null;
const D = () => djs || (djs = require('discord.js'));
const game = () => require('./game');     // game.js načítá bot.js, proto až při použití
const LABEL = { TOP: 'Top', JUNGLE: 'Jungle', MID: 'Mid', ADC: 'ADC', SUPPORT: 'Support' };

async function start() {
  if (!config.discord.botToken) {
    console.log('[bot] DISCORD_BOT_TOKEN není nastaven – bot je vypnutý (voice roomky se nevytvoří).');
    return;
  }
  D();
  // GuildVoiceStates: kdo je ve voice roomkách zápasů (není privilegovaný intent, v Developer Portalu se nic nezapíná)
  client = new djs.Client({ intents: [djs.GatewayIntentBits.Guilds, djs.GatewayIntentBits.GuildVoiceStates] });
  client.once(djs.Events.ClientReady, (c) => {
    ready = true;
    console.log(`[bot] Přihlášen jako ${c.user.tag}`);
    ensureEmojis().catch((e) => console.error('[bot] emoji rolí:', e.message))
      .finally(() => ensurePanel().catch((e) => console.error('[bot] fronta v Discordu:', e.message)));
    clearStaleAlert().catch(() => {});
    selfTestAlert().catch((e) => console.error('[bot] TEST upozornění selhal:', e.message));
    syncVoice();
  });
  client.on(djs.Events.VoiceStateUpdate, (before, after) => {
    const tracked = require('./champdraft').voiceChannels();
    for (const chId of new Set([before.channelId, after.channelId])) if (chId && tracked.has(chId)) reportVoice(chId, tracked.get(chId));
  });
  client.on(djs.Events.InteractionCreate, (i) => onInteraction(i).catch((e) => console.error('[bot] interakce:', e.message)));
  client.on('error', (e) => console.error('[bot]', e.message));
  await client.login(config.discord.botToken);
}

async function getGuild() {
  if (!ready || !config.discord.guildId) return null;
  return client.guilds.fetch(config.discord.guildId).catch(() => null);
}

async function dm(userId, text) {
  if (!ready || !config.discord.sendDMs || !/^\d+$/.test(userId)) return;   // dev-/bot- testovací účty přeskočit
  try {
    const u = await client.users.fetch(userId);
    await u.send(text);
  } catch { /* uživatel má zavřené DM */ }
}

async function announce(text) {
  if (!ready || !config.discord.announceChannelId) return;
  try {
    const ch = await client.channels.fetch(config.discord.announceChannelId);
    if (ch?.isTextBased()) await ch.send(text);
  } catch (e) { console.error('[bot] announce', e.message); }
}

// ───────────── fronta v textové roomce "queue" ─────────────
const linkRow = (label, url) => new (D().ActionRowBuilder)().addComponents(
  new djs.ButtonBuilder().setLabel(label).setStyle(djs.ButtonStyle.Link).setURL(url));
const esc = (s) => String(s).replace(/([\\*_~`|>#\[\]()-])/g, '\\$1');

// ───────────── emoji rolí (ikony z LoL klientu jako emoji aplikace bota) ─────────────
// Bot si je při startu sám nahraje mezi své emoji (Discord Developer Portal → Emojis), na serveru nic nepotřebuje.
const ICON = { TOP: 'top', JUNGLE: 'jungle', MID: 'middle', ADC: 'bottom', SUPPORT: 'utility' };
const EMO = {};                // role → { id, name }
const emo = (r) => (EMO[r] ? `<:${EMO[r].name}:${EMO[r].id}>` : '');

async function roleIconPng(role) {
  const sharp = require('sharp');
  const r = await require('./cdragon').get(`position/${ICON[role]}.svg`);
  const svg = r.body.toString('utf8').replace(/fill="#[0-9a-fA-F]{3,8}"/g, 'fill="#B9A3FA"');
  return sharp(Buffer.from(svg), { density: 600 })
    .resize(128, 128, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
}

async function ensureEmojis() {
  const mgr = client.application?.emojis;
  if (!mgr) return;
  const have = await mgr.fetch();
  for (const role of config.roles) {
    const name = `inh_${role.toLowerCase()}`;
    let e = [...have.values()].find((x) => x.name === name);
    if (!e) {
      try { e = await mgr.create({ attachment: await roleIconPng(role), name }); } catch (err) {
        console.error(`[bot] emoji ${name}:`, err.message);
        continue;
      }
    }
    EMO[role] = { id: e.id, name: e.name };
  }
  console.log(`[bot] emoji rolí: ${Object.keys(EMO).length}/${config.roles.length}`);
}

// ───────────── panel fronty (Discord Components V2) ─────────────
// Karta v barvě webu: počet hráčů, pod tím řádek pro každou roli s hráči a tlačítkem Hrát.
const who = (e) => (/^\d+$/.test(e.user.id) ? `<@${e.user.id}>` : esc(e.user.username));

function panelPayload() {
  const { ContainerBuilder, ButtonBuilder, ButtonStyle, SeparatorSpacingSize, MessageFlags } = D();
  const snap = game().queueSnapshot();
  const filled = snap.entries.filter((e) => e.slot).length;
  const card = new ContainerBuilder().setAccentColor(0xB9A3FA)
    .addTextDisplayComponents((t) => t.setContent(`## Fronta  ${filled}/10`))
    .addSeparatorComponents((sep) => sep.setSpacing(SeparatorSpacingSize.Small));
  for (const r of config.roles) {
    const playing = snap.entries.filter((e) => e.slot === r);
    const waiting = snap.entries.filter((e) => e.role === r && !e.slot);
    const full = playing.length >= 2;
    const names = playing.length ? playing.map(who).join('   ') : '-# volno';
    const wait = waiting.length ? `\n-# +${waiting.length} čeká v pořadí` : '';
    const btn = new ButtonBuilder().setCustomId(`q:join:${r}`)
      .setLabel(full ? 'Čekat' : 'Hrát').setStyle(full ? ButtonStyle.Secondary : ButtonStyle.Primary);
    card.addSectionComponents((sec) => sec
      .addTextDisplayComponents((t) => t.setContent(`${emo(r)} **${LABEL[r]}**  ${playing.length}/2\n${names}${wait}`))
      .setButtonAccessory(btn));
  }
  card.addSeparatorComponents((sep) => sep.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents((t) => t.setContent('-# Hrají první dva na každé roli, ostatní čekají v pořadí. Až se najde hra, přijde ti do DM tlačítko Přijmout.'))
    .addActionRowComponents((row) => row.addComponents(
      new ButtonBuilder().setCustomId('q:leave').setLabel('Odejít z fronty').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setLabel('Otevřít web').setStyle(ButtonStyle.Link).setURL(config.baseUrl),
    ));
  return { components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

// Roomka: DISCORD_QUEUE_CHANNEL_ID, jinak textová roomka "queue" (nebo první, která má "queue" v názvu)
async function queueChannel() {
  const guild = await getGuild();
  if (!guild) return null;
  if (config.discord.queueChannelId) return guild.channels.fetch(config.discord.queueChannelId).catch(() => null);
  // roomka se přejmenovává (queue-5⁄10), proto nejdřív ta, kde už panel je
  const saved = JSON.parse(db.getSetting('queue_panel') || 'null');
  if (saved?.channelId) {
    const ch = await guild.channels.fetch(saved.channelId).catch(() => null);
    if (ch) return ch;
  }
  const text = [...(await guild.channels.fetch()).values()].filter((c) => c?.type === djs.ChannelType.GuildText);
  return text.find((c) => c.name.toLowerCase() === 'queue') || text.find((c) => c.name.toLowerCase().includes('queue')) || null;
}

let panel = null;          // zpráva s frontou (upravuje se, neposílá se znovu)
async function ensurePanel() {
  const ch = await queueChannel();
  if (!ch) { console.log('[bot] Textová roomka "queue" nenalezena – fronta přes Discord je vypnutá.'); return; }
  const saved = JSON.parse(db.getSetting('queue_panel') || 'null');
  if (saved?.channelId === ch.id) panel = await ch.messages.fetch(saved.messageId).catch(() => null);
  if (panel && !panel.flags.has(djs.MessageFlags.IsComponentsV2)) {   // starý vzhled (embed) → smazat a poslat nový
    await panel.delete().catch(() => {});
    panel = null;
  }
  if (panel) await panel.edit(panelPayload());
  else {
    panel = await ch.send(panelPayload());
    db.setSetting('queue_panel', JSON.stringify({ channelId: ch.id, messageId: panel.id }));
  }
  console.log(`[bot] Fronta přes Discord: #${ch.name}`);
  // přejmenování podle počtu hráčů (queue-5⁄10) bylo zrušeno – vrátit roomce původní název
  if (/^queue-\d+⁄10$/.test(ch.name)) {
    ch.setName('queue').then(() => console.log('[bot] roomka fronty přejmenována zpět na #queue'))
      .catch((e) => console.error('[bot] přejmenování zpět:', e.message));
  }
}

// Změna fronty → upravit zprávu a upozornění (nejvýš jednou za 1,5 s kvůli limitům Discordu)
let panelTimer = null;
function queueChanged() {
  if (!ready || panelTimer) return;
  panelTimer = setTimeout(async () => {
    panelTimer = null;
    if (panel) {
      try {
        await panel.edit(panelPayload());
      } catch (e) {
        if (e.code === 10008) { panel = null; ensurePanel().catch(() => {}); } // zpráva smazaná → nová
        else console.error('[bot] fronta v Discordu:', e.message);
      }
    }
    updateAlert().catch((e) => console.error('[bot] upozornění fronty:', e.message));
  }, 1500);
}

// ───────────── upozornění „Připoj se do queue, chybí 1 adc, 1 jng a 1 top“ ─────────────
// Pošle se, když je ve frontě aspoň QUEUE_ALERT_AT (7) hráčů a hra ještě není plná. Při další změně se zpráva
// jen upraví (bez nového pingu), když se fronta naplní nebo vyprázdní, zpráva zmizí. Ping role nejdřív po cooldownu.
const SHORT = { TOP: 'top', JUNGLE: 'jng', MID: 'mid', ADC: 'adc', SUPPORT: 'supp' };
const joinCz = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} a ${a[a.length - 1]}`);

function missingRoles(snap) {
  return config.roles.map((r) => ({ role: r, n: 2 - snap.entries.filter((e) => e.slot === r).length })).filter((x) => x.n > 0);
}
function alertText(missing) {
  return `Připoj se do queue, chybí ${joinCz(missing.map((x) => `${x.n} ${SHORT[x.role]}`))}`;
}

let alertMsg = null;
let lastPingAt = 0;

async function alertChannel() {
  if (config.discord.queueAlertChannelId) return client.channels.fetch(config.discord.queueAlertChannelId).catch(() => null);
  return panel?.channel || queueChannel();
}

function alertPayload(missing, filled) {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = D();
  const row = new ActionRowBuilder().addComponents(
    ...missing.map((x) => {
      const b = new ButtonBuilder().setCustomId(`q:join:${x.role}`).setLabel(`Hrát ${LABEL[x.role]}`).setStyle(ButtonStyle.Success);
      return EMO[x.role] ? b.setEmoji({ id: EMO[x.role].id, name: EMO[x.role].name }) : b;
    }),
    new ButtonBuilder().setLabel('Otevřít web').setStyle(ButtonStyle.Link).setURL(config.baseUrl),
  );
  return { content: `🔔 **${alertText(missing)}** (${filled}/10)`, components: [row] };
}

async function removeAlert() {
  const m = alertMsg;
  alertMsg = null;
  db.setSetting('queue_alert', 'null');
  if (m) await m.delete().catch(() => {});
}

async function updateAlert() {
  const at = config.discord.queueAlertAt;
  const snap = game().queueSnapshot();
  const filled = snap.entries.filter((e) => e.slot).length;
  if (!at || filled < at || filled >= 10) { if (alertMsg) await removeAlert(); return; }
  const missing = missingRoles(snap);
  const payload = alertPayload(missing, filled);
  if (alertMsg) {
    if (alertMsg.content !== payload.content) {
      alertMsg = await alertMsg.edit({ ...payload, allowedMentions: { parse: [] } }).catch(() => null);
    }
    if (alertMsg) return;
  }
  const ch = await alertChannel();
  if (!ch?.isTextBased()) return;
  const role = config.discord.queuePingRoleId;                     // ID role, nebo "here"
  const ping = role && Date.now() - lastPingAt >= config.discord.queueAlertCooldown * 60000;
  if (ping) lastPingAt = Date.now();
  const here = role === 'here';
  alertMsg = await ch.send({
    ...payload,
    content: ping ? `${here ? '@here' : `<@&${role}>`} ${payload.content}` : payload.content,
    allowedMentions: !ping ? { parse: [] } : here ? { parse: ['everyone'] } : { roles: [role] },
  });
  db.setSetting('queue_alert', JSON.stringify({ channelId: ch.id, messageId: alertMsg.id }));
}

// Test upozornění: QUEUE_ALERT_TEST=<cokoli nového> → po startu jednou pošle ukázkové upozornění do roomky queue
// (s pingem), do logu zapíše práva bota a po 2 minutách zprávu smaže. Stejná hodnota se podruhé nespustí.
async function selfTestAlert() {
  const key = process.env.QUEUE_ALERT_TEST;
  if (!key || db.getSetting('queue_alert_test') === key) return;
  db.setSetting('queue_alert_test', key);
  const ch = await alertChannel();
  if (!ch?.isTextBased()) { console.log('[bot] TEST upozornění: roomka queue nenalezena'); return; }
  const P = djs.PermissionFlagsBits;
  const me = ch.guild.members.me || await ch.guild.members.fetchMe();
  const perms = ch.permissionsFor(me);
  const role = config.discord.queuePingRoleId;
  const here = role === 'here';
  let roleInfo = 'bez pingu';
  if (here) roleInfo = `@here, bot smí zmínit @here: ${perms.has(P.MentionEveryone)}`;
  else if (role) {
    const r = await ch.guild.roles.fetch(role).catch(() => null);
    roleInfo = r ? `role @${r.name}, zmínitelná všemi: ${r.mentionable}, bot smí zmínit všechny role: ${perms.has(P.MentionEveryone)}` : `role ${role} NENALEZENA`;
  }
  console.log(`[bot] TEST upozornění: #${ch.name}, bot vidí: ${perms.has(P.ViewChannel)}, píše: ${perms.has(P.SendMessages)}, ${roleInfo}`);
  const payload = alertPayload([{ role: 'TOP', n: 1 }, { role: 'JUNGLE', n: 1 }, { role: 'ADC', n: 1 }], 7);
  const m = await ch.send({
    ...payload,
    content: `${role ? (here ? '@here ' : `<@&${role}> `) : ''}${payload.content}\n-# 🧪 Test upozornění, fronta ve skutečnosti neběží. Zpráva za 2 minuty zmizí.`,
    allowedMentions: !role ? { parse: [] } : here ? { parse: ['everyone'] } : { roles: [role] },
  });
  console.log(`[bot] TEST upozornění odesláno, zmíněné role: ${[...m.mentions.roles.keys()].join(', ') || 'žádné'}, @here: ${m.mentions.everyone}`);
  setTimeout(() => m.delete().then(() => console.log('[bot] TEST upozornění smazáno')).catch(() => {}), 120000);
}

// Po restartu je fronta prázdná – staré upozornění smazat
async function clearStaleAlert() {
  const saved = JSON.parse(db.getSetting('queue_alert') || 'null');
  if (!saved) return;
  db.setSetting('queue_alert', 'null');
  const ch = await client.channels.fetch(saved.channelId).catch(() => null);
  const m = ch ? await ch.messages.fetch(saved.messageId).catch(() => null) : null;
  if (m) await m.delete().catch(() => {});
}

const eph = () => ({ flags: D().MessageFlags.Ephemeral });

async function onInteraction(i) {
  if (!i.isButton()) return;
  const [kind, action, arg] = i.customId.split(':');

  if (kind === 'q') {
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(i.user.id)) {
      return i.reply({ ...eph(), content: 'Nejdřív se jednou přihlas na webu přes Discord a v profilu si nastav hlavní EUNE účet a roli.',
        components: [linkRow('Otevřít web', config.baseUrl)] });
    }
    if (action === 'leave') {
      return i.reply({ ...eph(), content: game().leaveQueue(i.user.id) ? 'Odešel jsi z fronty.' : 'Ve frontě nejsi.' });
    }
    if (action === 'join') {
      try {
        game().joinQueue(i.user.id, arg, 'discord');
      } catch (e) {
        const profile = /profilu/.test(e.message);
        return i.reply({ ...eph(), content: e.message,
          components: profile ? [linkRow('Upravit profil', `${config.baseUrl}/#/profile/${i.user.id}/edit`)] : [] });
      }
      const entries = game().queueSnapshot().entries;
      const me = entries.find((e) => e.user.id === i.user.id);
      if (!me) return i.reply({ ...eph(), content: '🔔 Hra nalezena! Potvrzení ti přišlo do DM.' });
      const waitPos = entries.filter((e) => e.role === me.role && !e.slot).findIndex((e) => e.user.id === i.user.id) + 1;
      return i.reply({ ...eph(),
        content: `Jsi ve frontě na **${LABEL[me.role]}**${me.slot ? '' : ` (čekáš, ${waitPos}. na řadě)`}. Až se najde hra, přijde ti DM s tlačítkem Přijmout.` });
    }
  }

  // tlačítka v DM s potvrzením hry
  if (kind === 'rc') {
    try {
      game().respondReady(i.user.id, arg, action === 'accept');
    } catch (e) {
      readyMsgs.delete(i.user.id);
      return i.update({ content: `Hra nalezena – ${e.message}`, components: [] });
    }
    // když potvrzení tímhle skončilo, zprávu už upravil readyDone
    if (action === 'accept' && readyMsgs.has(i.user.id)) return i.update({ content: '✅ Přijato – čekáme na ostatní…', components: [] });
    return i.deferUpdate();
  }
}

// ───────────── potvrzení hry v DM ─────────────
const readyMsgs = new Map();     // userId → DM s tlačítky aktuálního potvrzení

async function notifyReadyCheck(userIds, rcId) {
  if (!ready || !config.discord.sendDMs) return;
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = D();
  await Promise.all(userIds.filter((id) => /^\d+$/.test(id)).map(async (id) => {
    try {
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`rc:accept:${rcId}`).setLabel('Přijmout').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`rc:decline:${rcId}`).setLabel('Odmítnout').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setLabel('Otevřít web').setStyle(ButtonStyle.Link).setURL(config.baseUrl),
      );
      const u = await client.users.fetch(id);
      const msg = await u.send({ content: `🔔 **Hra nalezena!** Máš ${config.timers.readyCheck} s na přijetí.`, components: [row] });
      readyMsgs.set(id, msg);
    } catch { /* uživatel má zavřené DM */ }
  }));
}

// Potvrzení pro hráče skončilo → tlačítka z DM pryč
function readyDone(userId, payload) {
  const msg = readyMsgs.get(userId);
  if (!msg) return;
  readyMsgs.delete(userId);
  const text = payload.success ? `✅ **Všichni přijali** – draft začíná: ${config.baseUrl}` : `❌ ${payload.message}`;
  msg.edit({ content: text, components: [] }).catch(() => {});
}

// teams = { BLUE: [discordId...], RED: [...] }
async function createMatchVoice(match, teams) {
  const guild = await getGuild();
  if (!guild) return null;
  const { ChannelType, PermissionFlagsBits: P } = djs;
  const result = {};

  for (const side of ['BLUE', 'RED']) {
    const overwrites = [];
    if (config.discord.privateVoice) {
      overwrites.push({ id: guild.roles.everyone.id, deny: [P.Connect] });
      overwrites.push({ id: client.user.id, allow: [P.ViewChannel, P.Connect, P.ManageChannels, P.CreateInstantInvite] });
      for (const uid of teams[side]) {
        const member = /^\d+$/.test(uid) ? await guild.members.fetch(uid).catch(() => null) : null;
        if (member) overwrites.push({ id: uid, allow: [P.ViewChannel, P.Connect, P.Speak] });
      }
    }
    const channel = await guild.channels.create({
      name: `#${match.id} ${side === 'BLUE' ? '🔵 Blue' : '🔴 Red'}`,
      type: ChannelType.GuildVoice,
      parent: config.discord.voiceCategoryId || undefined,
      permissionOverwrites: overwrites,
    });
    const invite = await channel.createInvite({ maxAge: 6 * 3600, maxUses: 0, unique: true });
    result[side] = { channelId: channel.id, invite: invite.url };
  }

  for (const side of ['BLUE', 'RED']) {
    for (const uid of teams[side]) {
      dm(uid, [
        `🎮 **Zápas #${match.id} je připraven** – hraješ za **${side}**`,
        `Lobby: \`${match.lobby_name}\`  ·  Heslo: \`${match.lobby_password}\``,
        lobbyHostText(match, match.lobby_host === uid),
        `Voice: ${result[side].invite}`,
        `Scout soupeřů: <${config.baseUrl}/#/match/${match.id}/scout>`,
        `Detail: ${config.baseUrl}/#/match/${match.id}`,
      ].join('\n'));
    }
  }
  announce(`🎮 Zápas **#${match.id}** začíná – ${config.baseUrl}/#/match/${match.id}`);
  return result;
}

// Kdo zakládá lobby (řádek do DM)
function lobbyHostText(match, isHost) {
  if (!match.lobby_host) return 'Lobby zakládá kapitán Blue týmu.';
  if (isHost) {
    return `🏁 **Lobby zakládáš ty.** V klientu vytvoř vlastní hru: Summoner's Rift, 5 na 5, Blind Pick, název \`${match.lobby_name}\`, heslo \`${match.lobby_password}\`.`;
  }
  const name = db.prepare('SELECT username FROM users WHERE id = ?').pluck().get(match.lobby_host) || match.lobby_host;
  return `Lobby zakládá **${name}**, připoj se do něj podle názvu a hesla.`;
}

async function deleteMatchVoice(voiceJson) {
  if (!voiceJson || !ready) return;
  let voice;
  try { voice = JSON.parse(voiceJson); } catch { return; }
  for (const side of Object.keys(voice)) {
    try {
      const ch = await client.channels.fetch(voice[side].channelId);
      await ch?.delete('Zápas ukončen');
    } catch (e) { console.error('[bot] delete voice', e.message); }
  }
}

// ───────────── voice roomky zápasů: kdo je připojený (pro povinný voice před draftem championů) ─────────────
function reportVoice(channelId, { matchId, side }) {
  const guild = client.guilds.cache.get(config.discord.guildId) || client.channels.cache.get(channelId)?.guild;
  if (!guild) return;                      // bez serveru v cache nic neměnit (jinak by se všem zrušila přítomnost)
  const ids = [...guild.voiceStates.cache.values()].filter((s) => s.channelId === channelId).map((s) => s.id);
  require('./champdraft').voiceUpdate(matchId, side, ids);
}
function syncVoice() {
  if (!ready) return;
  for (const [chId, x] of require('./champdraft').voiceChannels()) reportVoice(chId, x);
}

async function stop() {
  if (client) await client.destroy().catch(() => {});
}

module.exports = {
  start, stop, dm, announce, lobbyHostText, voiceReady: () => ready && !!config.discord.guildId, notifyReadyCheck, syncVoice, _alert: { missingRoles, alertText }, readyDone, queueChanged, createMatchVoice, deleteMatchVoice,
  // pro testy bez skutečného Discordu
  _test: { panelPayload, onInteraction, readyMsgs, selfTestAlert, ensureEmojis, ensurePanel, setEmoji(r, e) { EMO[r] = e; }, fake(c) { client = c; ready = true; D(); }, setPanel(p) { panel = p; } },
};
