require('dotenv').config({ quiet: true });
const path = require('path');

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
const port = Number(process.env.PORT) || 3000;

// Railway tyto proměnné nastavuje sám: doménu po "Generate Domain", cestu po připojení volume.
const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN;
const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH;

module.exports = {
  port,
  baseUrl: (process.env.BASE_URL || (railwayDomain ? `https://${railwayDomain}` : `http://localhost:${port}`)).replace(/\/$/, ''),
  sessionSecret: process.env.SESSION_SECRET || '',   // prázdné = vygeneruje se a uloží do DB
  dbFile: process.env.DB_FILE || (volumePath ? path.join(volumePath, 'inhouse.db') : ''),
  onRailway: !!(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID),
  persistentStorage: !!(process.env.DB_FILE || volumePath),

  discord: {
    clientId: process.env.DISCORD_CLIENT_ID || '',
    clientSecret: process.env.DISCORD_CLIENT_SECRET || '',
    botToken: process.env.DISCORD_BOT_TOKEN || '',
    guildId: process.env.DISCORD_GUILD_ID || '',
    voiceCategoryId: process.env.DISCORD_VOICE_CATEGORY_ID || '',
    announceChannelId: process.env.DISCORD_ANNOUNCE_CHANNEL_ID || '',
    queueChannelId: process.env.DISCORD_QUEUE_CHANNEL_ID || '',   // jinak textová roomka "queue"
    requireVoice: process.env.REQUIRE_VOICE !== 'false',          // před draftem championů musí být týmy ve voice roomkách
    // upozornění „Připoj se do queue, chybí …“, když je ve frontě aspoň QUEUE_ALERT_AT hráčů (0 = vypnuto)
    queueAlertAt: process.env.QUEUE_ALERT_AT != null ? Number(process.env.QUEUE_ALERT_AT) : 7,
    queueAlertChannelId: process.env.DISCORD_QUEUE_ALERT_CHANNEL_ID || '',   // jinak roomka s frontou
    queuePingRoleId: process.env.DISCORD_QUEUE_PING_ROLE_ID || '',           // ID role, která se pingne, nebo "here"
    queueAlertCooldown: Number(process.env.QUEUE_ALERT_COOLDOWN_MINUTES) || 10,  // nový ping nejdřív po N minutách
    privateVoice: process.env.PRIVATE_VOICE !== 'false',
    sendDMs: process.env.SEND_DMS !== 'false',
  },

  riotApiKey: process.env.RIOT_API_KEY || '',

  // Streamy: aplikace z dev.twitch.tv/console a kick.com/settings/developer
  twitch: {
    clientId: process.env.TWITCH_CLIENT_ID || '',
    clientSecret: process.env.TWITCH_CLIENT_SECRET || '',
    authBase: process.env.TWITCH_AUTH_BASE || 'https://id.twitch.tv',
    apiBase: process.env.TWITCH_API_BASE || 'https://api.twitch.tv',
  },
  kick: {
    clientId: process.env.KICK_CLIENT_ID || '',
    clientSecret: process.env.KICK_CLIENT_SECRET || '',
    authBase: process.env.KICK_AUTH_BASE || 'https://id.kick.com',
    apiBase: process.env.KICK_API_BASE || 'https://api.kick.com',
  },
  admins: list(process.env.ADMIN_DISCORD_IDS),
  devLogin: process.env.DEV_LOGIN === 'true',

  timers: {
    readyCheck: Number(process.env.READY_SECONDS) || 60,
    draftPick: Number(process.env.PICK_SECONDS) || 30,
    champPick: Number(process.env.CHAMP_PICK_SECONDS) || 30,   // draft championů: čas na jeden ban / pick
    champRoles: Number(process.env.CHAMP_ROLES_SECONDS) || 90,  // draft championů: rozdělení championů do rolí
    voiceJoin: Number(process.env.VOICE_JOIN_SECONDS) || 300,   // na připojení celého týmu do voice před draftem championů
    disconnectGrace: Number(process.env.DISCONNECT_GRACE_SECONDS) || 60,
  },

  elo: {
    start: 1000,
    k: Number(process.env.ELO_K) || 32,
    // bonus za výkon: (hodnocení − průměr týmu) × váha, nejvýš ±cap; 0 = vypnuto. Platí pro zápasy s elo_rules ≥ 2.
    perfWeight: process.env.ELO_PERF_WEIGHT != null ? Number(process.env.ELO_PERF_WEIGHT) : 1,
    perfCap: process.env.ELO_PERF_CAP != null ? Number(process.env.ELO_PERF_CAP) : 4,
    rules: 2,   // pravidla pro nově vytvořené zápasy (1 = jen výsledek, 2 = výsledek + výkon)
  },

  roles: ['TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT'],
  regions: ['EUNE', 'EUW', 'NA', 'KR', 'TR', 'RU', 'BR', 'LAN', 'LAS', 'OCE', 'JP'],
  mainRegion: 'EUNE',
};
