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
  client = new djs.Client({ intents: [djs.GatewayIntentBits.Guilds] });
  client.once(djs.Events.ClientReady, (c) => {
    ready = true;
    console.log(`[bot] Přihlášen jako ${c.user.tag}`);
    ensurePanel().catch((e) => console.error('[bot] fronta v Discordu:', e.message));
    clearStaleAlert().catch(() => {});
    selfTestAlert().catch((e) => console.error('[bot] TEST upozornění selhal:', e.message));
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

// Zpráva s aktuální frontou a tlačítky rolí
function panelPayload() {
  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = D();
  const snap = game().queueSnapshot();
  const filled = snap.entries.filter((e) => e.slot).length;
  const embed = new EmbedBuilder()
    .setColor(0xB9A3FA)
    .setTitle(`Fronta  ${filled}/10`)
    .setDescription('Vyber roli tlačítkem. Hrají první dva na každé roli, ostatní čekají.')
    .addFields(config.roles.map((r) => {
      const playing = snap.entries.filter((e) => e.slot === r);
      const waiting = snap.entries.filter((e) => e.role === r && !e.slot);
      const lines = playing.map((e) => esc(e.user.username));
      if (waiting.length) lines.push(`*+${waiting.length} čeká*`);
      return { name: `${LABEL[r]}  ${playing.length}/2`, value: lines.join('\n') || '–', inline: true };
    }))
    .setFooter({ text: 'Když se najde hra, přijde ti do DM tlačítko Přijmout.' })
    .setTimestamp();
  const roles = new ActionRowBuilder().addComponents(config.roles.map((r) => new ButtonBuilder()
    .setCustomId(`q:join:${r}`).setLabel(LABEL[r]).setStyle(ButtonStyle.Primary)));
  const rest = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('q:leave').setLabel('Odejít z fronty').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setLabel('Otevřít web').setStyle(ButtonStyle.Link).setURL(config.baseUrl),
  );
  return { embeds: [embed], components: [roles, rest] };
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
  if (panel) await panel.edit(panelPayload());
  else {
    panel = await ch.send(panelPayload());
    db.setSetting('queue_panel', JSON.stringify({ channelId: ch.id, messageId: panel.id }));
  }
  console.log(`[bot] Fronta přes Discord: #${ch.name}`);
  scheduleRename();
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
    scheduleRename();
  }, 1500);
}

// ───────────── název roomky podle fronty: queue-5⁄10 ─────────────
// Discord dovolí přejmenovat roomku jen 2× za 10 minut, takže změny hlídáme sami: když je volno, přejmenuje se
// hned, jinak až se limit uvolní – vždy na aktuální stav fronty. Textové roomky neumí velká písmena, mezery ani „/“
// (proto „⁄“, zlomková čára).
const RENAME_WINDOW = 10 * 60 * 1000;
const RENAME_MAX = 2;
let renames = [];            // časy posledních přejmenování
let renameTimer = null;
let renaming = false;
let lastName = null;         // název, který jsme naposledy nastavili (Discord ho může upravit)

function wantedName() {
  const tpl = config.discord.queueChannelName;
  if (!tpl) return null;
  const filled = game().queueSnapshot().entries.filter((e) => e.slot).length;
  return tpl.replace('{n}', filled);
}

function scheduleRename() {
  if (!ready || !panel?.channel || !config.discord.queueChannelName || renameTimer || renaming) return;
  if (wantedName() === lastName) return;
  const now = Date.now();
  renames = renames.filter((t) => now - t < RENAME_WINDOW);
  const wait = renames.length < RENAME_MAX ? 3000 : RENAME_WINDOW - (now - renames[0]) + 2000;
  renameTimer = setTimeout(doRename, wait);
}

async function doRename() {
  renameTimer = null;
  const ch = panel?.channel;
  const name = wantedName();
  if (!ch || !name || name === lastName) return;
  renaming = true;
  renames.push(Date.now());
  try {
    await ch.setName(name);
    lastName = name;
    console.log(`[bot] roomka fronty: #${ch.name}`);
  } catch (e) {
    console.error('[bot] přejmenování roomky fronty:', e.message);
    if (e.code === 50013) { renaming = false; return; }    // chybí právo Spravovat kanály – dál nezkoušet do další změny
  }
  renaming = false;
  scheduleRename();                                          // fronta se mezitím mohla změnit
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
    ...missing.map((x) => new ButtonBuilder().setCustomId(`q:join:${x.role}`).setLabel(`Hrát ${LABEL[x.role]}`).setStyle(ButtonStyle.Success)),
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
        `Voice: ${result[side].invite}`,
        `Scout soupeřů: <${config.baseUrl}/#/match/${match.id}/scout>`,
        `Detail: ${config.baseUrl}/#/match/${match.id}`,
      ].join('\n'));
    }
  }
  announce(`🎮 Zápas **#${match.id}** začíná – ${config.baseUrl}/#/match/${match.id}`);
  return result;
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

async function stop() {
  if (client) await client.destroy().catch(() => {});
}

module.exports = {
  start, stop, dm, announce, notifyReadyCheck, _alert: { missingRoles, alertText }, readyDone, queueChanged, createMatchVoice, deleteMatchVoice,
  // pro testy bez skutečného Discordu
  _test: { panelPayload, onInteraction, readyMsgs, selfTestAlert, wantedName, scheduleRename, renameState: () => ({ renames, lastName, timer: !!renameTimer }), fake(c) { client = c; ready = true; D(); }, setPanel(p) { panel = p; } },
};
