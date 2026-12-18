import fs from 'fs';
import http from 'http';
import path from 'path';
import readline from 'readline';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import dotenv from 'dotenv/config';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  migrateAuthState,
  useMultiFileAuthState,
  useSqliteAuthState,
} from '@whiskeysockets/baileys';

const LEARN_MODE = false; // true = only print what the script sees, send nothing
const args = process.argv.slice(2);

function getArgValue(flag) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) {
      const next = args[i + 1];
      return next && !next.startsWith('-') ? next : true;
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1) || true;
    }
  }
  return null;
}

function isEnvTrue(name) {
  const val = (process.env[name] || '').trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes';
}

const debugMode = Boolean(getArgValue('--debug')) || isEnvTrue('DEBUG_WA');
const freshSession = Boolean(getArgValue('--fresh')) || isEnvTrue('FRESH_SESSION');
const autoAfk = Boolean(getArgValue('--afk')) || isEnvTrue('AUTO_AFK');
const httpDisabled = isEnvTrue('DISABLE_HTTP');
const httpPort = Number(process.env.PORT) || 3000;
const pairArgValue = getArgValue('--pair') || getArgValue('--phone');
const envPairPhone = process.env.PAIR_PHONE ? process.env.PAIR_PHONE.replace(/\D/g, '') : '';
const pairPhone = typeof pairArgValue === 'string' ? pairArgValue.replace(/\D/g, '') : envPairPhone;
const pairRequested = Boolean(pairArgValue) || Boolean(pairPhone);

// ============ RAIDS (DM with the raid bot) ============
const RAID = {
  botName: 'guren 4',             // lowercase
  botNumber: '2349018686039',      // digits only, extra check; set null to skip
  buyCommand: '!buy z raid key',
  startCommand: '!raid solo z',
  cooldownMs: 15 * 60 * 1000,      // wait after a raid ends before buying the next key
  startDelayMs: 3 * 1000,          // wait after "Bought" before starting the raid
  noKeyWaitMs: 3 * 60 * 1000,      // warn if no "Bought" reply after buying
  leaveDelayMinMs: 5 * 1000,       // wait before leaving the raid group (random between)
  leaveDelayMaxMs: 10 * 1000,
  manualJoinWaitMs: 3 * 60 * 1000, // no link from the bot: how long to wait for you to join the room by hand
  maxWaitForGroupMs: 2 * 60 * 1000, // how long to wait to be let into the raid group before alerting
  maxRaidMs: 8 * 60 * 1000,        // SAFETY: leave the group this long after the raid started, whatever happens
  joinAlertMs: 60 * 1000,          // alert if the bot sent the raid link but I am still not in the raid group after this long
  recordAfterEndMs: 2 * 60 * 1000, // keep recording the bot's DMs this long after a raid ends
  minRaidMs: 30 * 1000,            // a second "ready" sooner than this is treated as a repeat, not the end
};

// ============ AUTO-FIGHT (inside the raid group) ============
const FIGHT = {
  enabled: true,                   // false = join, record and leave only, you fight yourself
  botNames: ['guren', 'larper','Kaiju No. Gba'],   // the raid group bot's display names (any of these), lowercase
  botNumber: '2348114036124',      // digits only, extra check; set null to skip
  playerName: 'mid',               // your character's name as it appears in the bot's messages
  openingCommands: ['!transform Golden boy', '!haki all', '!skill', '!power2'],
  attackCommand: '!raid attack Gold Rush + Golden Empire: Zenith Steel + Golden Emperor haki | weapon Xingtian Axe, Clock',
  advanceCommand: '!raid advance',
  bossCommands: ['!skill'],        // sent on the final floor, before the attack
  attacksPerFloor: 1,              // the game currently needs this many attacks to kill each monster (set 1 to go back to one)
  secondAttackWaitMs: 10 * 1000,   // if the monster is still alive and no new round card shows up after this long, attack again
  bossGapMs: 5 * 1000,             // boss floor: wait this long between !unleash, !skill and the final attack
  transformDelayMinMs: 5 * 1000,   // wait after joining before the first command
  transformDelayMaxMs: 9 * 1000,
  lateFirstAttackAfterMs: 30 * 1000, // same, but when I was let into the group late
  firstAttackAfterMs: 75 * 1000,   // floor 1 fallback: only if no round card showed up this long after transforming
  attackDelayMinMs: 2 * 1000,      // wait after a round prompt before attacking
  attackDelayMaxMs: 4.5 * 1000,
  advanceDelayMinMs: 2.5 * 1000,   // wait after "floor cleared" before advancing
  advanceDelayMaxMs: 5 * 1000,
  gapMinMs: 2.5 * 1000,            // gap between commands sent one after another
  gapMaxMs: 5 * 1000,
  watchdogMs: 30 * 1000,           // no reply from the bot this long after a command -> retry
  maxRetries: 2,                   // after this many retries, stop and alert
};

// ============ DEVIL FRUIT WATCH ============
const FRUIT = {
  pattern: /devil\s*fruit|\bno\s+mi\b|🍈/i, // what counts as a devil fruit, checked ONLY in the final Spoils message
  notifyMe: true,                        // also message yourself on WhatsApp when one shows up
};

const DATA_DIR = path.resolve(process.env.RAID_DATA_DIR || process.cwd());
const LOG_DIR = path.join(DATA_DIR, 'raid-logs');
const AUTH_SESSION_DIR = path.join(DATA_DIR, '.baileys_auth');
const AUTH_DB_PATH = path.join(DATA_DIR, 'baileys-auth.sqlite');
const STATE_FILE = path.join(DATA_DIR, 'raid-state.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

if (freshSession) {
  try {
    fs.rmSync(AUTH_SESSION_DIR, { recursive: true, force: true });
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      fs.rmSync(`${AUTH_DB_PATH}${suffix}`, { force: true });
    }
    console.log('[startup] Cleared saved Baileys session (--fresh / FRESH_SESSION).');
  } catch (err) {
    console.error('[startup] Could not clear session:', err.message);
  }
}

const stamp = () => new Date().toLocaleTimeString();
const rand = (a, b) => a + Math.random() * (b - a);
const short = (s) => s.replace(/\s+/g, ' ').slice(0, 200);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function writeLog(file, line) {
  try {
    fs.appendFileSync(path.join(LOG_DIR, file), `[${new Date().toLocaleString()}] ${line}\n`);
  } catch (err) {
    console.error('log write failed:', err.message);
  }
}

function jidUser(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const norm = jidNormalizedUser(jid);
  return norm.split('@')[0] || '';
}

function normalizePnJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  if (jid.endsWith('@c.us')) return `${jid.slice(0, -5)}@s.whatsapp.net`;
  return jidNormalizedUser(jid);
}

function toTimestampMs(ts) {
  if (!ts) return 0;
  const n = typeof ts === 'number' ? ts : (typeof ts.toNumber === 'function' ? ts.toNumber() : Number(ts));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? n : n * 1000;
}

function unwrapMessageContent(m) {
  let cur = m;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
    else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
    else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
    else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
    else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
    else if (cur.editedMessage?.message) cur = cur.editedMessage.message;
    else break;
  }
  return cur;
}

function extractMessageText(msg) {
  const m = unwrapMessageContent(msg && msg.message);
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  );
}

// ---------------- BAILEYS STATE ----------------
let sock = null;
let authClose = null;
let waState = 'STARTING';
let clientReady = false;
let sentReadyNotice = false;
let shuttingDown = false;
let fatalState = null;

let meJid = null;
let meUser = null;
let meLid = null;
let myLidUser = null;

const contactNames = new Map();     // normalized jid -> lowercase display name
const groupMetaCache = new Map();   // group jid -> GroupMetadata
const recentMessages = new Map();   // `${remoteJid}:${id}` -> proto.IMessage

function rememberContactName(jid, name) {
  if (!jid || !name) return;
  const clean = String(name).trim().toLowerCase();
  if (!clean) return;
  contactNames.set(normalizePnJid(jid), clean);
}

function rememberOutgoingOrRecentMessage(msg) {
  const id = msg?.key?.id;
  const remoteJid = msg?.key?.remoteJid;
  if (!id || !remoteJid || !msg?.message) return;
  const key = `${remoteJid}:${id}`;
  recentMessages.set(key, msg.message);
  if (recentMessages.size > 500) {
    const oldest = recentMessages.keys().next().value;
    if (oldest !== undefined) recentMessages.delete(oldest);
  }
}

async function sendText(jid, text) {
  if (!sock || !clientReady) {
    throw new Error('WhatsApp socket is not connected');
  }
  const target = normalizePnJid(jid);
  const sent = await sock.sendMessage(target, { text });
  if (sent) rememberOutgoingOrRecentMessage(sent);
  return sent;
}

function isMyJid(jid) {
  if (!jid) return false;
  const user = jidUser(jid);
  if (!user) return false;
  return Boolean((meUser && user === meUser) || (myLidUser && user === myLidUser));
}

async function resolvePnForJid(jid) {
  if (!jid) return '';
  if (jid.endsWith('@s.whatsapp.net')) return jidUser(jid);
  if (jid.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
      if (pn) return jidUser(pn);
    } catch (err) {
      /* ignore */
    }
  }
  return '';
}

async function isBot(msg, botName, botNumber, label, quiet = false) {
  const push = (msg.pushName || '').toLowerCase();
  if (push && push.includes(botName)) return true;

  const remote = msg.key?.remoteJid || '';
  const remoteAlt = msg.key?.remoteJidAlt || '';
  if (botNumber) {
    if (jidUser(remote) === botNumber || jidUser(remoteAlt) === botNumber) return true;
    if (dmChatId && normalizePnJid(remote) === normalizePnJid(dmChatId)) return true;
  }

  const cached = contactNames.get(normalizePnJid(remote)) || contactNames.get(normalizePnJid(remoteAlt)) || '';
  if (cached && cached.includes(botName)) return true;

  if (botNumber) {
    const mappedPn = await resolvePnForJid(remote);
    if (mappedPn === botNumber) return true;
  }

  if (!quiet) console.log(`[${stamp()}] ${label}: text matched but sender "${push || cached || remote}" is not the bot, skipped`);
  return false;
}

// ---------------- ALERTS ----------------
async function alertMe(raidId, reason, halt = true) {
  const r = raids[raidId];
  if (halt && r && r.fight) r.fight.halted = true;
  const text = `⚠️ RAID ${raidId} NEEDS YOU: ${reason}`;
  console.log(`\n[${stamp()}] ${text}\n`);
  writeLog(`${raidId}.txt`, `*** ALERT: ${reason}`);
  writeLog('alerts.txt', `${raidId}: ${reason}`);
  if (process.stdout.isTTY) {
    let n = 0;
    const beep = setInterval(() => {
      process.stdout.write('\x07');
      if (++n >= 15) clearInterval(beep);
    }, 2000);
  }
  if (meJid && clientReady) {
    try {
      await sendText(meJid, text);
    } catch (err) {
      console.error(`[${stamp()}] could not message myself:`, err.message);
    }
  }
}

const seenFruit = new Set();
async function checkFruit(body, where, raidId) {
  if (!FRUIT.pattern.test(body)) return;
  const key = `${where}:${body}`;
  if (seenFruit.has(key)) return;
  seenFruit.add(key);
  // pull out just the fruit's name, e.g. "Titan found *Yomi Yomi no Mi* in the..." -> "Yomi Yomi no Mi"
  const named = body.match(/found\s+\*([^*\n]+)\*/i) || body.match(/\*([^*\n]*\bno\s+Mi)\*/i);
  const fruit = named ? named[1].trim() : null;
  const line = fruit
    ? `${fruit}${raidId ? ` (raid ${raidId})` : ''}`
    : `Devil fruit mentioned${raidId ? ` (raid ${raidId})` : ''}: ${short(body).slice(0, 150)}`;
  console.log(`\n[${stamp()}] 🍈🍈🍈 DEVIL FRUIT: ${line}\n`);
  writeLog('devil-fruits.txt', line);
  if (process.stdout.isTTY) {
    let n = 0;
    const beep = setInterval(() => {
      process.stdout.write('\x07');
      if (++n >= 30) clearInterval(beep);
    }, 1500);
  }
  if (FRUIT.notifyMe && meJid && clientReady) {
    try {
      await sendText(meJid, `🍈 DEVIL FRUIT: ${line}`);
    } catch (err) {
      console.error(`[${stamp()}] could not message myself:`, err.message);
    }
  }
}

// ---------------- RAIDS ----------------
const READY = /Raid\s+(R\d+)\s+is ready/i;
const STARTING = /Raid\s+(R\d+)\s+rolled[^\n]*is starting/i;
const QUEUED = /Raid\s+(R\d+)\s+rolled[^\n]*is queued/i; // all four raid rooms busy: wait for one to open
const LINK = /chat\.whatsapp\.com\/([A-Za-z0-9]+)/i;
const ROOM = /\bin \*([^*\n]+)\*/i; // "... is ready in *Raid Sky*"

const newFight = () => ({
  started: false,
  halted: false,
  finished: false,
  onBossFloor: false,
  bossName: null,
  progress: 0,
  retries: 0,
  lastCmds: [],
  total: 0,
  attackedFloors: new Set(),
  advancedFloors: new Set(),
  clearedFloors: new Set(),
  resultFloors: new Set(),   // floors where the bot showed my attack result
  attackSentAt: {},          // floor -> when I sent its attack
  reattacked: new Set(),
  lastAttackFloor: 0,
  startedAt: 0,
  lastBotMsgAt: 0,
  silentAlerted: false,
});
const newRaid = () => ({ readyCount: 0, firstReadyAt: 0, starting: false, ended: false, sawSpoils: false, leftGroup: false, leaveTimer: null, groupId: null, groupConfirmed: false, fight: newFight() });

const seenMsgs = new Set(); // message ids already handled
function rememberSeenMsg(mid) {
  if (!mid) return false;
  if (seenMsgs.has(mid)) return true;
  seenMsgs.add(mid);
  if (seenMsgs.size > 5000) {
    const oldest = seenMsgs.values().next().value;
    if (oldest !== undefined) seenMsgs.delete(oldest);
  }
  return false;
}
const raids = {};        // raidId -> state
const groupToRaid = {};  // raid group chat id -> raidId
let currentRaidId = null;
let dmRecordUntil = 0;
let dmChatId = RAID.botNumber ? `${RAID.botNumber}@s.whatsapp.net` : null;
let buyPending = false;
let buyTimer = null;
let afkEnabled = false;
let lastBoughtAt = 0;
let lastLaunchAt = 0;
let lastRaidReadyAt = 0;
let lastQueuedAt = 0;
let lastRaidEndedAt = 0;
try {
  const savedState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (Number.isFinite(savedState.lastRaidEndedAt)) lastRaidEndedAt = savedState.lastRaidEndedAt;
} catch (err) {
  // First run: the cooldown begins when AFK mode is enabled.
}
const UPDATE_NOTICE = /Bot updated|bot (is )?restarting/i;

function saveRaidEndTime() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ lastRaidEndedAt }, null, 2));
  } catch (err) {
    console.error(`[${stamp()}] could not save raid cooldown state:`, err.message);
  }
}

function setAfkMode(enabled) {
  if (afkEnabled === enabled) {
    console.log(`[${stamp()}] AFK mode is already ${enabled ? 'ON' : 'OFF'}`);
    return;
  }
  afkEnabled = enabled;
  console.log(`[${stamp()}] AFK mode ${enabled ? 'ON' : 'OFF'}`);
  if (!enabled) {
    if (buyTimer) clearTimeout(buyTimer);
    buyTimer = null;
    buyPending = false;
    console.log(`[${stamp()}] automated actions paused; use "afk on" to resume`);
    return;
  }
  if (!lastRaidEndedAt) {
    lastRaidEndedAt = Date.now();
    saveRaidEndTime();
  }
  const current = currentRaidId && raids[currentRaidId];
  if (current && !current.ended) {
    console.log(`[${stamp()}] a raid is already in progress; the next cooldown starts when it ends`);
    return;
  }
  scheduleBuy();
}

function amInChat(meta) {
  if (!meta || !Array.isArray(meta.participants)) return false;
  return meta.participants.some((p) => {
    const candidates = [p.id, p.phoneNumber, p.lid].filter(Boolean);
    return candidates.some((jid) => isMyJid(jid));
  });
}

async function amInGroup(gid) {
  if (!sock || !clientReady) return false;
  try {
    const meta = await sock.groupMetadata(gid);
    if (meta) groupMetaCache.set(gid, meta);
    return amInChat(meta);
  } catch (err) {
    return false;
  }
}

// some raid groups only let you in after the bot approves you, a bit after the raid starts.
// wait until I am really in the group before sending anything
async function waitUntilInGroup(id, gid) {
  const r = raids[id];
  const t0 = Date.now();
  let warned = false;
  while (Date.now() - t0 < RAID.maxRaidMs) {
    if (r.ended || r.fight.halted) return false;
    if (!warned && Date.now() - t0 > RAID.joinAlertMs) {
      warned = true;
      alertMe(id, 'the invite was submitted but I am not in the raid group yet. It may need admin approval; I will keep checking and start fighting once admitted', false);
    }
    if (await amInGroup(gid)) return true;
    await sleep(3000);
  }
  return false;
}

async function setRaidGroup(id, gid, how) {
  const r = raids[id];
  if (!r || r.ended || r.groupConfirmed) return;
  r.groupId = gid;
  r.joinedAt = r.joinedAt || Date.now();
  groupToRaid[gid] = id;
  console.log(`[${stamp()}] raid ${id}: ${how} raid group ${gid}`);
  writeLog(`${id}.txt`, `--- ${how} raid group ${gid} ---`);
  if (how === 'joined (by hand)') {
    r.groupConfirmed = true;
    return startFight(id);
  }
  r.fight.lastBotMsgAt = 0;
  console.log(`[${stamp()}] raid ${id}: waiting for invite admission or manual join...`);
  writeLog(`${id}.txt`, '--- waiting for invite admission or manual join ---');
  const ok = await waitUntilInGroup(id, gid);
  if (r.groupConfirmed) return;
  if (!ok) {
    if (!r.ended && !r.fight.halted) alertMe(id, 'I could not confirm group membership. Check the raid and leave the group manually if you joined');
    return;
  }
  r.groupConfirmed = true;
  console.log(`[${stamp()}] raid ${id}: I am in the group now (${Math.round((Date.now() - r.joinedAt) / 1000)}s after the link)`);
  writeLog(`${id}.txt`, `--- in the group, ${Math.round((Date.now() - r.joinedAt) / 1000)}s after the link ---`);
  r.late = Date.now() - r.joinedAt > 15 * 1000;
  setTimeout(() => startFight(id), 2000 + Math.random() * 2000);
}

// the bot sent no invite link: wait until YOU join the room (from the community), then fight
async function findGroupByName(name) {
  if (!sock || !clientReady) return null;
  const want = name.trim().toLowerCase();
  const groups = await sock.groupFetchAllParticipating();
  for (const g of Object.values(groups || {})) {
    if (!g || !g.id) continue;
    groupMetaCache.set(g.id, g);
    if ((g.subject || '').trim().toLowerCase() !== want) continue;
    if (amInChat(g)) return g.id;
  }
  return null;
}

async function watchForManualJoin(id, room) {
  const r = raids[id];
  if (!r || !room) return;
  const startedAt = Date.now();
  while (afkEnabled && !r.ended && !r.groupConfirmed && !r.fight.started && Date.now() - startedAt < RAID.maxRaidMs) {
    try {
      const gid = await findGroupByName(room);
      if (gid) {
        if (r.groupConfirmed) return;
        r.late = Date.now() - r.firstReadyAt > 15 * 1000;
        await setRaidGroup(id, gid, 'joined (by hand)');
        return;
      }
    } catch (err) {
      /* socket busy, try again */
    }
    await sleep(5000);
  }
}

async function manualJoin(id, room) {
  const r = raids[id];
  if (!afkEnabled || !r || r.joining) return;
  r.joining = true;
  if (!r.failsafe) {
    r.failsafe = setTimeout(() => forceEnd(id, `this raid ran longer than ${Math.round(RAID.maxRaidMs / 60000)} minutes, something is wrong`), RAID.maxRaidMs);
  }
  alertMe(id, `the bot sent NO LINK for "${room}". JOIN "${room}" from the community now. I will start fighting as soon as you are in`, false);
  const t0 = Date.now();
  while (Date.now() - t0 < RAID.manualJoinWaitMs) {
    if (!afkEnabled || r.ended || r.fight.halted) return;
    try {
      const gid = await findGroupByName(room);
      if (gid) {
        console.log(`[${stamp()}] raid ${id}: you joined "${room}" (${Math.round((Date.now() - t0) / 1000)}s after the raid was ready)`);
        r.late = Date.now() - t0 > 15 * 1000;
        setRaidGroup(id, gid, 'joined (by hand)');
        return;
      }
    } catch (err) {
      /* socket busy, try again */
    }
    await sleep(5000);
  }
  if (!r.ended) alertMe(id, `I never saw you join "${room}". Fight it yourself and LEAVE THE GROUP within 15 minutes of finishing`);
}

async function joinRaidGroup(id, code) {
  let resolvedGid = null;
  try {
    const info = await sock.groupGetInviteInfo(code);
    if (info && info.id) {
      resolvedGid = info.id;
      groupMetaCache.set(info.id, info);
    }
  } catch (lookupErr) {
    console.error(`[${stamp()}] raid ${id}: could not resolve invite info: ${(lookupErr && (lookupErr.message || lookupErr.name)) || lookupErr}`);
  }
  try {
    const joinedGid = await sock.groupAcceptInvite(code);
    const gid = joinedGid || resolvedGid;
    if (!gid) throw new Error('WhatsApp returned no group ID for the invite');
    await setRaidGroup(id, gid, 'invite request submitted');
    return;
  } catch (err) {
    console.error(`[${stamp()}] raid ${id}: invite request failed: ${(err && (err.message || err.name)) || err}`);
    if (resolvedGid) {
      await setRaidGroup(id, resolvedGid, 'waiting after invite error');
      return;
    }
  }
  alertMe(id, 'could not submit the invite request or resolve the group. Join manually if needed; I will continue checking once the group is known');
}

async function leaveRaidGroup(id, attempt = 1) {
  if (!afkEnabled) return;
  const r = raids[id];
  if (!r || r.leftGroup) return;
  if (!r.groupId) {
    alertMe(id, 'no raid group is known for this raid. Check whether you are still in it and LEAVE IT YOURSELF within 15 minutes');
    return;
  }
  try {
    await sock.groupLeave(r.groupId);
    r.leftGroup = true;
    console.log(`[${stamp()}] raid ${id}: left the raid group`);
    writeLog(`${id}.txt`, '--- left the raid group ---');
    delete groupToRaid[r.groupId];
    groupMetaCache.delete(r.groupId);
  } catch (err) {
    console.error(`[${stamp()}] raid ${id}: could not leave the raid group (try ${attempt}/5):`, err);
    if (attempt < 5) {
      r.leaveTimer = setTimeout(() => leaveRaidGroup(id, attempt + 1), 15 * 1000);
      return;
    }
    delete groupToRaid[r.groupId];
    alertMe(id, `could not leave the raid group (${(err && (err.message || err.name)) || err}). LEAVE IT YOURSELF NOW, the 15 minute limit is running`);
  }
}

function scheduleLeaveGroup(id, waitMs) {
  const r = raids[id];
  if (!afkEnabled || !r || r.leftGroup) return;
  if (r.leaveTimer) clearTimeout(r.leaveTimer);
  console.log(`[${stamp()}] raid ${id}: leaving the raid group in ${Math.round(waitMs / 1000)}s`);
  r.leaveTimer = setTimeout(() => {
    r.leaveTimer = null;
    leaveRaidGroup(id);
  }, waitMs);
}

// normal raid ending protocol triggered when the boss dies
function endRaid(id, why = 'boss defeated') {
  const r = raids[id];
  if (!r || r.ended) return;
  r.ended = true;
  if (r.fight) r.fight.finished = true;
  if (r.failsafe) clearTimeout(r.failsafe);
  lastRaidEndedAt = Date.now();
  saveRaidEndTime();
  dmRecordUntil = Date.now() + RAID.recordAfterEndMs;
  console.log(`[${stamp()}] raid ${id}: finished (${why})`);
  writeLog(`${id}.txt`, `--- raid finished (${why}) ---`);
  // Wait a bit longer if Spoils haven't arrived yet so we still catch Devil Fruit drops.
  const wait = r.sawSpoils
    ? rand(RAID.leaveDelayMinMs, RAID.leaveDelayMaxMs)
    : Math.max(RAID.leaveDelayMaxMs, 12000);
  if (afkEnabled) scheduleLeaveGroup(id, wait);
  scheduleBuy();
}

// the raid ended abnormally (bot restarted, raid stuck):
// leave the group anyway and keep the loop going
function forceEnd(id, why) {
  const r = raids[id];
  if (!r || r.ended) return;
  r.ended = true;
  if (r.fight) r.fight.finished = true;
  if (r.failsafe) clearTimeout(r.failsafe);
  lastRaidEndedAt = Date.now();
  saveRaidEndTime();
  dmRecordUntil = Date.now() + RAID.recordAfterEndMs;
  writeLog(`${id}.txt`, `--- ended by the script: ${why} ---`);
  alertMe(id, afkEnabled ? `${why}. Leaving the raid group now` : `${why}. AFK mode is off; leave the group manually if needed`);
  if (afkEnabled) scheduleLeaveGroup(id, 3000 + Math.random() * 3000);
  scheduleBuy();
}

function scheduleBuy() {
  if (!afkEnabled || buyPending) return;
  buyPending = true;
  const remaining = Math.max(0, lastRaidEndedAt + RAID.cooldownMs - Date.now());
  console.log(`[${stamp()}] raid: buying a key in ${Math.ceil(remaining / 1000)}s`);
  buyTimer = setTimeout(async () => {
    buyTimer = null;
    if (!afkEnabled) {
      buyPending = false;
      return;
    }
    try {
      const sentAt = Date.now();
      await sendText(dmChatId, RAID.buyCommand);
      console.log(`[${stamp()}] raid: sent "${RAID.buyCommand}"`);
      setTimeout(() => {
        if (lastBoughtAt < sentAt) {
          console.log(`[${stamp()}] raid: no "Bought" reply after buying. Check the bot's reply, the loop is stopped.`);
        }
      }, RAID.noKeyWaitMs);
    } catch (err) {
      console.error(`[${stamp()}] raid: buy failed:`, err);
    } finally {
      buyPending = false;
    }
  }, remaining);
}

// ---------------- AUTO-FIGHT ----------------
const FAIL = new RegExp(
  `(^|\\n)[^\\p{L}\\n]*${escapeRegex(FIGHT.playerName)}\\s+(has fallen|was defeated|has been defeated|is down|was knocked out|died)\\b|raid failed|party (was )?wiped|you have fallen`,
  'iu'
);
const MY_USED = new RegExp(`\\b${escapeRegex(FIGHT.playerName)}\\s+used\\b`, 'i');
const NEEDS_ANSWER = /!block|!evade|!counter/i;
const KNOWN_STATIC = /cover your team|how this z raid fights|dominion raid/i;
const ROUND = /ROUND\s+(\d+)\s*[-–—]\s*YOUR ATTACK[\s\S]{0,300}?\bfloor\s+(\d+)\s*\/\s*(\d+)/i;

// send commands to the raid group one after another, then check the bot answered
function fightSend(raidId, cmds, firstDelayMs, watch = true, gapMs = null) {
  if (!afkEnabled) return;
  const r = raids[raidId];
  const f = r.fight;
  f.lastCmds = cmds;
  f.lastGap = gapMs;
  if (gapMs !== null && cmds.length > 1) return fightChain(raidId, cmds, firstDelayMs, gapMs, watch);
  const mark = f.progress;
  let delay = firstDelayMs;
  cmds.forEach((cmd) => {
    setTimeout(async () => {
      if (!afkEnabled || f.halted || r.ended) return;
      try {
        await sendText(r.groupId, cmd);
        console.log(`[${stamp()}] raid ${raidId}: sent "${cmd}"`);
        writeLog(`${raidId}.txt`, `[SCRIPT] ${cmd}`);
      } catch (err) {
        alertMe(raidId, `could not send "${cmd}": ${(err && (err.message || err.name)) || err}`);
      }
    }, delay);
    delay += gapMs !== null ? gapMs + rand(0, 400) : rand(FIGHT.gapMinMs, FIGHT.gapMaxMs);
  });
  if (watch) setTimeout(() => watchdog(raidId, mark), delay + FIGHT.watchdogMs);
}

// send commands strictly one after another: each one only after the previous was really sent,
// the bot answered it, and the gap has passed
async function fightChain(raidId, cmds, firstDelayMs, gapMs, watch) {
  const r = raids[raidId];
  const f = r.fight;
  await sleep(firstDelayMs);
  for (let i = 0; i < cmds.length; i++) {
    if (!afkEnabled || f.halted || r.ended || f.finished) return;
    const before = f.progress;
    try {
      await sendText(r.groupId, cmds[i]);
      console.log(`[${stamp()}] raid ${raidId}: sent "${cmds[i]}"`);
      writeLog(`${raidId}.txt`, `[SCRIPT] ${cmds[i]}`);
    } catch (err) {
      return alertMe(raidId, `could not send "${cmds[i]}": ${(err && (err.message || err.name)) || err}`);
    }
    if (i < cmds.length - 1) {
      const t0 = Date.now();
      while (f.progress === before && Date.now() - t0 < 15 * 1000 && afkEnabled && !f.halted && !r.ended) await sleep(300);
      await sleep(gapMs + rand(0, 800));
    }
  }
  if (watch) {
    const mark = f.progress;
    setTimeout(() => watchdog(raidId, mark), FIGHT.watchdogMs);
  }
}

function watchdog(raidId, mark) {
  const r = raids[raidId];
  const f = r && r.fight;
  if (!afkEnabled || !f || f.halted || f.finished || r.ended) return;
  if (f.progress !== mark) return; // the bot answered
  if (f.retries < FIGHT.maxRetries) {
    f.retries++;
    console.log(`[${stamp()}] raid ${raidId}: no reply from the raid bot, retrying (${f.retries}/${FIGHT.maxRetries})`);
    fightSend(raidId, f.lastCmds.slice(-1), 1000, true, null);
  } else {
    alertMe(raidId, 'the raid bot stopped replying to my commands');
  }
}

function startFight(raidId) {
  const r = raids[raidId];
  const f = r.fight;
  if (!afkEnabled || !FIGHT.enabled || f.started) return;
  f.started = true;
  f.startedAt = Date.now();
  const first = r.late ? rand(1500, 3000) : rand(FIGHT.transformDelayMinMs, FIGHT.transformDelayMaxMs);
  console.log(`[${stamp()}] raid ${raidId}: fighting automatically, first command in ${Math.round(first / 1000)}s`);
  fightSend(raidId, FIGHT.openingCommands, first, false);
  // fallback timer in case the floor 1 round card is missed or delayed
  setTimeout(() => {
    if (f.halted || f.finished || r.ended || f.attackedFloors.has('1:1') || f.sawRound) return;
    f.attackedFloors.add('1:1');
    f.attackSentAt['1:1'] = Date.now();
    f.lastAttackFloor = '1:1';
    console.log(`[${stamp()}] raid ${raidId}: floor 1: attacking (timer, no prompt seen)`);
    fightSend(raidId, [FIGHT.attackCommand], 0);
  }, first + (r.late ? FIGHT.lateFirstAttackAfterMs : FIGHT.firstAttackAfterMs));
  watchSilentGroup(raidId);
}

// alert if the raid bot stays completely silent for 60s after joining
function watchSilentGroup(raidId) {
  const r = raids[raidId];
  const f = r.fight;
  const timer = setInterval(() => {
    if (f.halted || f.finished || r.ended || f.lastBotMsgAt) return clearInterval(timer);
    if (!f.silentAlerted && Date.now() - f.startedAt > 60 * 1000) {
      f.silentAlerted = true;
      clearInterval(timer);
      alertMe(raidId, 'I cannot see any messages from the raid bot in the group. Fight it yourself and LEAVE THE GROUP within 15 minutes of finishing');
    }
  }, 6000);
}

function onFightMessage(raidId, body) {
  const r = raids[raidId];
  const f = r.fight;
  if (f.halted || f.finished) return;
  f.progress++;
  f.retries = 0;
  f.lastBotMsgAt = Date.now();
  if (MY_USED.test(body)) {
    f.resultFloors.add(f.lastAttackFloor);
    // monster still alive after my attack: make sure the next attack goes out even if no new round card arrives
    const hp = body.match(/(\d[\d,]*)\s*\/\s*[\d,]+\s*HP left/i);
    const [fl, rd] = String(f.lastAttackFloor).split(':').map(Number);
    if (hp && Number(hp[1].replace(/,/g, '')) > 0 && !/defeated/i.test(body) && rd < FIGHT.attacksPerFloor) {
      const nextKey = `${fl}:${rd + 1}`;
      setTimeout(() => {
        if (f.halted || f.finished || r.ended || f.attackedFloors.has(nextKey) || f.clearedFloors.has(fl)) return;
        f.attackedFloors.add(nextKey);
        f.attackSentAt[nextKey] = Date.now();
        f.lastAttackFloor = nextKey;
        console.log(`[${stamp()}] raid ${raidId}: floor ${fl}: monster still alive, attack ${rd + 1}/${FIGHT.attacksPerFloor} (no round card seen)`);
        fightSend(raidId, [FIGHT.attackCommand], 0);
      }, FIGHT.secondAttackWaitMs);
    }
  }

  if (FAIL.test(body)) return alertMe(raidId, `this looks like a failure: ${short(body)}`);
  if (NEEDS_ANSWER.test(body) && !KNOWN_STATIC.test(body)) {
    return alertMe(raidId, `the bot may be asking for an answer: ${short(body)}`);
  }

  if (/doors are closing|round 1 opens in a moment/i.test(body)) return; // not open yet, wait for the round card

  const round = body.match(ROUND);
  if (round) {
    f.sawRound = true;
    const rd = Number(round[1]);
    const floor = Number(round[2]);
    const total = Number(round[3]);
    f.total = total;
    if (rd > FIGHT.attacksPerFloor) return alertMe(raidId, `round ${rd} on floor ${floor}: a monster survived ${FIGHT.attacksPerFloor} attacks`);
    const key = `${floor}:${rd}`;
    if (f.attackedFloors.has(key)) {
      // I already sent this floor's attack, but the bot never showed a result: send it once more
      const sentAgo = Date.now() - (f.attackSentAt[key] || 0);
      if (!f.resultFloors.has(key) && !f.reattacked.has(key) && sentAgo > 8000) {
        f.reattacked.add(key);
        console.log(`[${stamp()}] raid ${raidId}: floor ${floor} round ${rd}: no result for my attack, attacking again`);
        fightSend(raidId, [FIGHT.attackCommand], rand(FIGHT.attackDelayMinMs, FIGHT.attackDelayMaxMs));
      }
      return;
    }
    f.attackedFloors.add(key);
    f.attackSentAt[key] = Date.now();
    f.lastAttackFloor = key;
    const boss = floor === total && rd === 1;
    console.log(`[${stamp()}] raid ${raidId}: floor ${floor}/${total} round ${rd}: attacking${boss ? ' (boss floor: unleash + skill first)' : ''}`);
    const cmds = boss ? [...FIGHT.bossCommands, FIGHT.attackCommand] : [FIGHT.attackCommand];
    fightSend(raidId, cmds, rand(FIGHT.attackDelayMinMs, FIGHT.attackDelayMaxMs), true, boss ? FIGHT.bossGapMs : null);
    return;
  }

  const cleared = body.match(/Floor\s+(\d+)\s+cleared/i);
  if (cleared) f.clearedFloors.add(Number(cleared[1]));
  if (cleared && /!raid advance/i.test(body)) {
    const floor = Number(cleared[1]);
    if (f.advancedFloors.has(floor)) return;
    f.advancedFloors.add(floor);
    console.log(`[${stamp()}] raid ${raidId}: floor ${floor} cleared, advancing`);
    fightSend(raidId, [FIGHT.advanceCommand], rand(FIGHT.advanceDelayMinMs, FIGHT.advanceDelayMaxMs));
  }
}

async function isRaidBot(msg) {
  const push = (msg.pushName || '').toLowerCase();
  if (push && FIGHT.botNames.some((n) => push.includes(n))) return true;

  const sender = msg.key?.participant || msg.participant || msg.key?.remoteJid || '';
  const senderAlt = msg.key?.participantAlt || '';
  if (FIGHT.botNumber) {
    if (jidUser(sender) === FIGHT.botNumber || jidUser(senderAlt) === FIGHT.botNumber) return true;
    const mappedPn = await resolvePnForJid(sender);
    if (mappedPn === FIGHT.botNumber) return true;
  }

  const cached = contactNames.get(normalizePnJid(sender)) || contactNames.get(normalizePnJid(senderAlt)) || '';
  if (cached && FIGHT.botNames.some((n) => cached.includes(n))) return true;
  return false;
}

function updateBossTracking(f, body) {
  if (/the final enemy is the boss/i.test(body)) f.onBossFloor = true;
  const bossJoin = body.match(/👑\s*#\d+\s+([^\n]+?)\s+joins the fight/i);
  if (bossJoin) {
    f.onBossFloor = true;
    f.bossName = bossJoin[1].trim();
  }
  const round = body.match(ROUND);
  if (round && Number(round[2]) === Number(round[3])) {
    f.onBossFloor = true;
    const bossCard = body.match(/👑\s*\*#\d+\s+([^*\n]+)\*/);
    if (bossCard) f.bossName = bossCard[1].trim();
  }
}

function isBossDefeated(raidId, f, body) {
  const raidClearedMatch = body.match(/RAID CLEARED\s*-\s*(R\d+)/i);
  if (raidClearedMatch) {
    return raidClearedMatch[1].toUpperCase() === String(raidId).toUpperCase();
  }
  if (/RAID CLEARED/i.test(body) && f.onBossFloor) return true;
  const roomClear = /\bThe room is clear\b/i.test(body);
  const bossDefeated = f.bossName
    ? new RegExp(`💀\\s*#\\d+\\s+${escapeRegex(f.bossName)}\\s+defeated\\b`, 'i').test(body)
    : /👑[^\n]*\bdefeated\b/i.test(body);
  if (f.onBossFloor && (roomClear || bossDefeated)) return true;
  if (roomClear && MY_USED.test(body)) return true;
  return false;
}

// every message inside a raid group: record it, watch for devil fruits, and fight
async function handleRaidGroup(msg, groupId, body) {
  const raidId = groupToRaid[groupId];
  if (!body) return;
  const mid = msg.key?.id;
  if (rememberSeenMsg(mid)) return;
  const fromMe = Boolean(msg.key?.fromMe);
  const who = fromMe ? 'ME' : (msg.pushName || jidUser(msg.key?.participant) || 'unknown');
  writeLog(`${raidId}.txt`, `[GROUP] ${who}: ${body}`);
  if (fromMe) return;
  if (UPDATE_NOTICE.test(body) && raids[raidId] && !raids[raidId].ended) {
    forceEnd(raidId, 'the bot posted an update notice in the raid group, so the raid probably died');
    return;
  }

  const r = raids[raidId];
  const clearedMatch = body.match(/RAID CLEARED\s*-\s*(R\d+)/i);
  const forOtherRaid = Boolean(clearedMatch && raidId && clearedMatch[1].toUpperCase() !== String(raidId).toUpperCase());
  if (/Spoils/i.test(body) && !forOtherRaid) {
    await checkFruit(body, 'raid spoils', raidId);
    if (r) {
      r.sawSpoils = true;
      if (r.ended && r.leaveTimer && afkEnabled && !r.leftGroup) {
        scheduleLeaveGroup(raidId, rand(3000, 5000));
      }
    }
  }

  if (!r || r.ended) return;
  if (!(await isRaidBot(msg))) return;
  updateBossTracking(r.fight, body);
  if (isBossDefeated(raidId, r.fight, body)) {
    endRaid(raidId, 'boss defeated');
    return;
  }
  if (!FIGHT.enabled) return;
  if (!r.fight.started) {
    r.fight.lastBotMsgAt = Date.now(); // the bot is talking, so I am in the group
    return;
  }
  onFightMessage(raidId, body);
}

// ---------------- DM WITH THE RAID BOT ----------------
async function handleRaid(msg, remote, body) {
  if (msg.key?.fromMe) return;
  const t = body.toLowerCase();

  const starting = body.match(STARTING);
  const queued = body.match(QUEUED);
  const ready = body.match(READY);
  const bought = t.includes('bought') && t.includes('z raid key');
  const current = currentRaidId && raids[currentRaidId];
  const recording = Date.now() < dmRecordUntil || (current && !current.ended);
  const relevant = starting || queued || ready || bought;
  if (!relevant && !recording) return;
  if (!(await isBot(msg, RAID.botName, RAID.botNumber, 'raid', !relevant))) return;

  dmChatId = normalizePnJid(remote);

  if (starting || ready || queued) {
    const id = (starting || ready || queued)[1];
    currentRaidId = id;
    raids[id] = raids[id] || newRaid();
  }
  if (recording || starting || ready || queued) {
    writeLog(`${currentRaidId || 'no-raid'}.txt`, `[DM] ${body.trim()}`);
  }
  if (UPDATE_NOTICE.test(body) && current && !current.ended && current.groupId) {
    forceEnd(currentRaidId, 'the bot posted an update notice in the middle of the raid, so the raid probably died');
    return;
  }

  if (queued) {
    lastQueuedAt = Date.now();
    console.log(`[${stamp()}] raid ${queued[1]}: queued, all raid rooms are busy. Waiting for a room to open`);
    return;
  }

  if (starting) {
    const id = starting[1];
    raids[id].starting = true;
    console.log(`[${stamp()}] raid ${id}: started`);
    // no "ready" message with a link came: ask for a manual join
    const startRoom = body.match(ROOM);
    setTimeout(() => {
      const rr = raids[id];
      if (afkEnabled && rr && !rr.joining && !rr.groupId && !rr.ended) manualJoin(id, startRoom ? startRoom[1] : 'the raid room');
    }, 6000);
    return;
  }

  if (ready) {
    const id = ready[1];
    const r = raids[id];
    if (r.ended) return;
    if (r.readyCount === 0) {
      // first "ready" message: join the raid group
      r.readyCount = 1;
      r.firstReadyAt = Date.now();
      lastRaidReadyAt = Date.now();
      if (afkEnabled) r.failsafe = setTimeout(() => forceEnd(id, `this raid ran longer than ${Math.round(RAID.maxRaidMs / 60000)} minutes, something is wrong`), RAID.maxRaidMs);
      console.log(`[${stamp()}] raid ${id}: ready (waiting for it to finish)`);
      const link = body.match(LINK);
      const room = body.match(ROOM);
      if (!afkEnabled) {
        console.log(`[${stamp()}] raid ${id}: AFK mode is off; not joining automatically`);
      } else if (link) {
        r.joining = true;
        if (room) watchForManualJoin(id, room[1]);
        joinRaidGroup(id, link[1]);
      } else {
        console.log(`[${stamp()}] raid ${id}: no invite link in the message`);
        manualJoin(id, room ? room[1] : 'the raid room');
      }
    } else {
      console.log(`[${stamp()}] raid ${id}: repeated ready message, ignored`);
    }
    return;
  }

  if (bought) {
    if (Date.now() - lastLaunchAt < 60 * 1000) return; // ignore repeats
    lastLaunchAt = Date.now();
    lastBoughtAt = Date.now();
    console.log(`[${stamp()}] raid: key bought, starting in ${RAID.startDelayMs / 1000}s`);
    setTimeout(async () => {
      if (!afkEnabled) return;
      try {
        await sendText(dmChatId, RAID.startCommand);
        console.log(`[${stamp()}] raid: sent "${RAID.startCommand}"`);
      } catch (err) {
        console.error(`[${stamp()}] raid: start failed:`, err);
      }
    }, RAID.startDelayMs);
  }
}

function recordingNow() {
  const cur = currentRaidId && raids[currentRaidId];
  return Date.now() < dmRecordUntil || (cur && !cur.ended);
}

async function isSelfChatId(chatId, altChatId = '') {
  if (isMyJid(chatId) || isMyJid(altChatId)) return true;
  const pn = await resolvePnForJid(chatId);
  return Boolean(pn && meUser && pn === meUser);
}

// ---------------- HEALTH & LIFECYCLE ----------------
const bootStartedAt = Date.now();
let pairingActive = Boolean(pairPhone);
let pairingCodeRequested = false;
let awaitingPairPhone = false;
let pairingHintShown = false;

let healthServer = null;
if (!httpDisabled) {
  healthServer = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/health' || reqPath === '/healthz' || reqPath === '/') {
      const healthy = !fatalState;
      const payload = {
        ok: healthy,
        state: waState,
        ready: clientReady,
        afkEnabled,
        currentRaidId,
        uptimeSeconds: Math.round(process.uptime()),
      };
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  healthServer.on('error', (err) => {
    console.error(`[${stamp()}] Health HTTP server error:`, err.message);
  });
  healthServer.listen(httpPort, '0.0.0.0', () => {
    console.log(`[${stamp()}] Health server listening on http://0.0.0.0:${httpPort}/health`);
  });
}

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[${stamp()}] Shutting down (${signal})...`);
  if (buyTimer) clearTimeout(buyTimer);
  if (currentRaidId && raids[currentRaidId] && raids[currentRaidId].leaveTimer) {
    clearTimeout(raids[currentRaidId].leaveTimer);
  }
  saveRaidEndTime();
  if (healthServer) {
    await new Promise((resolve) => healthServer.close(resolve));
  }
  if (sock) {
    try {
      await Promise.race([
        sock.destroy(),
        sleep(5000),
      ]);
    } catch (err) {
      /* ignore */
    }
  }
  if (authClose) {
    try {
      authClose();
    } catch (err) {
      /* ignore */
    }
    authClose = null;
  }
  process.exit(exitCode);
}

function fatalExit(reason) {
  if (shuttingDown) return;
  fatalState = reason;
  clientReady = false;
  console.error(`[${stamp()}] Fatal state (${reason}); exiting so supervisor can restart.`);
  shutdown(reason, 1);
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('unhandledRejection', (err) => {
  console.error(`[${stamp()}] Unhandled error:`, err && err.message ? err.message : err);
});

async function startPairingWithPhone(rawInput) {
  const digits = String(rawInput || '').replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    console.log(`[${stamp()}] Invalid phone number "${rawInput}". Enter digits with country code (e.g. 2348012345678).`);
    return;
  }
  if (!sock) {
    console.log(`[${stamp()}] Socket not ready yet; wait a moment and try again.`);
    return;
  }
  pairingActive = true;
  pairingCodeRequested = true;
  awaitingPairPhone = false;
  console.log(`[${stamp()}] Requesting WhatsApp pairing code for +${digits}...`);
  try {
    const code = await sock.requestPairingCode(digits);
    const clean = String(code || '').trim();
    const formatted = clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
    console.log(`\n[${stamp()}] ========================================`);
    console.log(`[${stamp()}] WHATSAPP PAIRING CODE: ${formatted}`);
    console.log(`[${stamp()}] On your phone: WhatsApp -> Linked Devices -> Link a Device -> Link with phone number instead`);
    console.log(`[${stamp()}] ========================================\n`);
  } catch (err) {
    pairingActive = false;
    pairingCodeRequested = false;
    console.error(`[${stamp()}] Failed to request pairing code:`, err && err.message ? err.message : err);
  }
}

if (process.stdin && !process.stdin.destroyed) {
  const commandLine = readline.createInterface({ input: process.stdin, output: process.stdout });
  commandLine.on('error', () => { /* ignore stdin errors in non-interactive containers */ });
  commandLine.on('line', (line) => {
    const raw = line.trim();
    const command = raw.toLowerCase();
    if (!raw) return;
    if (command.startsWith('pair ')) {
      startPairingWithPhone(raw.slice(5));
    } else if (awaitingPairPhone && /^\+?\d[\d\s-]{6,}$/.test(raw)) {
      startPairingWithPhone(raw);
    } else if (command === 'afk on') setAfkMode(true);
    else if (command === 'afk off') setAfkMode(false);
    else if (command === 'afk') console.log(`AFK mode is ${afkEnabled ? 'ON' : 'OFF'}`);
    else console.log('Commands: afk on, afk off, afk, pair <phoneNumber>');
  });
}

async function pruneLegacyMessageSecrets(dirPath) {
  let removed = 0;
  const dir = await fs.promises.opendir(dirPath);
  try {
    for await (const entry of dir) {
      if (!entry.isFile() || !entry.name.startsWith('message-secret-')) continue;
      await fs.promises.unlink(path.join(dirPath, entry.name)).catch((err) => {
        if (err && err.code !== 'ENOENT') throw err;
      });
      removed++;
    }
  } finally {
    // opendir closes automatically when exhausted, ignore if already closed
    await dir.close().catch(() => {});
  }
  return removed;
}

function withoutMessageSecrets(keys) {
  return {
    ...keys,
    async get(type, ids) {
      if (type === 'message-secret') return {};
      return keys.get(type, ids);
    },
    async set(data) {
      if (!data || !('message-secret' in data)) return keys.set(data);
      const filtered = { ...data };
      delete filtered['message-secret'];
      if (Object.keys(filtered).length === 0) return;
      return keys.set(filtered);
    },
    list: keys.list
      ? async function* (type) {
          if (type === 'message-secret') return;
          yield* keys.list(type);
        }
      : undefined,
    listIds: keys.listIds
      ? async function* (type) {
          if (type === 'message-secret') return;
          yield* keys.listIds(type);
        }
      : undefined,
  };
}

function fileExists(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function openAuthState() {
  const legacyDirExists = fileExists(AUTH_SESSION_DIR);
  const sqliteExists = fileExists(AUTH_DB_PATH);

  if (legacyDirExists && !sqliteExists) {
    // Reclaim inodes before SQLite creates its DB file (helps when /data hit 100% IUse%).
    console.log(`[${stamp()}] Legacy multi-file auth folder detected; pruning message-secret-* files before migrating to SQLite...`);
    const pruned = await pruneLegacyMessageSecrets(AUTH_SESSION_DIR);
    if (pruned > 0) {
      console.log(`[${stamp()}] Pruned ${pruned} legacy message-secret file(s) from ${AUTH_SESSION_DIR}.`);
    }

    const hasLegacyCreds =
      fileExists(path.join(AUTH_SESSION_DIR, 'creds.json')) ||
      fileExists(path.join(AUTH_SESSION_DIR, 'creds.json.bak'));

    if (hasLegacyCreds) {
      console.log(`[${stamp()}] Migrating Baileys auth state from ${AUTH_SESSION_DIR} to ${AUTH_DB_PATH}...`);
      const legacy = await useMultiFileAuthState(AUTH_SESSION_DIR);
      const sqlite = await useSqliteAuthState({ dbPath: AUTH_DB_PATH });
      authClose = sqlite.close;
      const migration = await migrateAuthState({
        from: legacy.state,
        to: sqlite.state,
        batchSize: 100,
        skipExisting: true,
        verify: true,
      });
      if (migration.creds.copied) {
        await sqlite.saveCreds();
      }
      const totalCopied = Object.values(migration.counts).reduce((sum, n) => sum + (n || 0), 0);
      if (migration.verified && migration.warnings.length === 0) {
        await fs.promises.rm(AUTH_SESSION_DIR, { recursive: true, force: true });
        console.log(`[${stamp()}] Migrated ${totalCopied} auth record(s) to SQLite and removed legacy ${AUTH_SESSION_DIR}.`);
      } else {
        console.warn(
          `[${stamp()}] Auth migration completed with ${migration.warnings.length} warning(s) (verified=${migration.verified}); keeping ${AUTH_SESSION_DIR} as backup.`
        );
        for (const w of migration.warnings.slice(0, 10)) {
          console.warn(`[${stamp()}]   migration warning: ${w}`);
        }
      }
      return {
        state: { ...sqlite.state, keys: withoutMessageSecrets(sqlite.state.keys) },
        saveCreds: sqlite.saveCreds,
      };
    }

    console.log(`[${stamp()}] No creds.json found in ${AUTH_SESSION_DIR}; starting fresh SQLite auth store.`);
  } else if (legacyDirExists && sqliteExists) {
    console.log(`[${stamp()}] Using SQLite auth store at ${AUTH_DB_PATH} (legacy ${AUTH_SESSION_DIR} still present and ignored).`);
  }

  const sqlite = await useSqliteAuthState({ dbPath: AUTH_DB_PATH });
  authClose = sqlite.close;
  return {
    state: { ...sqlite.state, keys: withoutMessageSecrets(sqlite.state.keys) },
    saveCreds: sqlite.saveCreds,
  };
}

async function startBot() {
  console.log(`[${stamp()}] Starting raid bot (Baileys WebSocket, dataDir: ${DATA_DIR}, authDb: ${path.basename(AUTH_DB_PATH)})...`);
  const { state, saveCreds } = await openAuthState();

  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
    console.log(`[${stamp()}] Using WA Web protocol v${version.join('.')}`);
  } catch (err) {
    console.warn(`[${stamp()}] Could not fetch latest WA Web version, using Baileys default:`, err.message);
  }

  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    autoConnect: false,
    browser: Browsers.ubuntu('Chrome'),
    logger: pino({ level: debugMode ? 'info' : 'silent' }),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => {
      if (!key?.remoteJid || !key?.id) return undefined;
      return recentMessages.get(`${key.remoteJid}:${key.id}`);
    },
    cachedGroupMetadata: async (jid) => groupMetaCache.get(jid),
  });

  sock.ev.on('creds.update', () => {
    Promise.resolve()
      .then(() => saveCreds())
      .catch((err) => {
        console.error(`[${stamp()}] Failed to save WhatsApp creds:`, err && err.message ? err.message : err);
      });
  });

  sock.ev.on('contacts.upsert', (contacts) => {
    for (const c of contacts || []) {
      rememberContactName(c.id, c.name || c.notify || c.verifiedName);
    }
  });

  sock.ev.on('contacts.update', (contacts) => {
    for (const c of contacts || []) {
      rememberContactName(c.id, c.name || c.notify || c.verifiedName);
    }
  });

  sock.ev.on('groups.upsert', (groups) => {
    for (const g of groups || []) {
      if (g && g.id) groupMetaCache.set(g.id, g);
    }
  });

  sock.ev.on('groups.update', (updates) => {
    for (const u of updates || []) {
      if (u && u.id && groupMetaCache.has(u.id)) {
        groupMetaCache.set(u.id, { ...groupMetaCache.get(u.id), ...u });
      }
    }
  });

  sock.ev.on('group-participants.update', async ({ id }) => {
    if (!id || !clientReady) return;
    try {
      const meta = await sock.groupMetadata(id);
      if (meta) groupMetaCache.set(id, meta);
    } catch (err) {
      /* ignore */
    }
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      if (!sock.authState.creds.registered) {
        if (pairPhone && !pairingCodeRequested) {
          waState = 'AWAITING_PAIR_CODE';
          await startPairingWithPhone(pairPhone);
          return;
        }
        if (pairingActive) return;
        waState = 'AWAITING_QR';
        if (pairRequested && !pairPhone) {
          if (!awaitingPairPhone) {
            awaitingPairPhone = true;
            console.log(`\n[${stamp()}] Pairing mode ready. Enter your WhatsApp phone number with country code (e.g. 2348012345678) and press Enter:`);
          }
          return;
        }
        qrcode.generate(qr, { small: true });
        if (!pairingHintShown) {
          pairingHintShown = true;
          console.log(`[${stamp()}] Tip: To link with a pairing code instead of QR, type "pair <phoneNumber>" or set PAIR_PHONE=<phoneNumber> in your environment.`);
        }
      }
    }

    if (connection === 'connecting') {
      waState = 'CONNECTING';
      console.log(`[${stamp()}] Connecting to WhatsApp...`);
    } else if (connection === 'open') {
      clientReady = true;
      waState = 'READY';
      pairingActive = false;
      pairingCodeRequested = false;
      awaitingPairPhone = false;

      meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
      meUser = meJid ? jidUser(meJid) : null;
      meLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null;
      myLidUser = meLid ? jidUser(meLid) : null;

      const bootSecs = ((Date.now() - bootStartedAt) / 1000).toFixed(1);
      console.log(`[${stamp()}] WhatsApp connected in ${bootSecs}s as ${meJid || 'unknown'}. LEARN_MODE = ${LEARN_MODE}`);

      if (!sentReadyNotice) {
        sentReadyNotice = true;
        if (autoAfk && !afkEnabled) {
          setAfkMode(true);
        }
        if (meJid) {
          try {
            await sendText(
              meJid,
              `Raid automation is ready (Baileys). AFK mode is ${afkEnabled ? 'ON (AUTO_AFK)' : 'OFF'}. Send "afk on" or "afk off" in this chat to control it.`
            );
          } catch (err) {
            console.error(`[${stamp()}] could not send ready message to myself:`, err.message);
          }
        }
      }
    } else if (connection === 'close') {
      clientReady = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      waState = `DISCONNECTED:${statusCode || 'unknown'}`;
      console.error(`[${stamp()}] WhatsApp connection closed (status: ${statusCode || 'unknown'}): ${lastDisconnect?.error?.message || 'unknown'}`);
      if (statusCode === DisconnectReason.restartRequired) {
        pairingCodeRequested = false;
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages || []) {
      try {
        if (!msg || !msg.key) continue;
        rememberOutgoingOrRecentMessage(msg);

        const remote = msg.key.remoteJid || '';
        if (!remote || remote === 'status@broadcast') continue;

        const msgTs = toTimestampMs(msg.messageTimestamp);
        if (msgTs && msgTs < bootStartedAt - 30000) continue;

        if (msg.pushName) {
          const whoJid = msg.key.participant || remote;
          rememberContactName(whoJid, msg.pushName);
        }

        const body = extractMessageText(msg).trim();
        const isGroup = remote.endsWith('@g.us');

        if (LEARN_MODE) {
          console.log({ remote, isGroup, participant: msg.key.participant, fromMe: msg.key.fromMe, pushName: msg.pushName, text: body });
          continue;
        }

        if (isGroup) {
          if (!groupToRaid[remote]) continue; // not a raid group: ignore
          await handleRaidGroup(msg, remote, body);
          continue;
        }

        const command = body.toLowerCase();
        const remoteAlt = msg.key.remoteJidAlt || '';
        if ((command === 'afk on' || command === 'afk off') && await isSelfChatId(remote, remoteAlt)) {
          if (rememberSeenMsg(`cmd:${msg.key.id}`)) continue;
          const enabled = command === 'afk on';
          setAfkMode(enabled);
          await sendText(remote, `AFK mode is now ${enabled ? 'ON' : 'OFF'}.`);
          continue;
        }

        if (msg.key.fromMe) continue;
        const relevant = STARTING.test(body) || QUEUED.test(body) || READY.test(body) || /bought/i.test(body) || recordingNow();
        if (!relevant) continue;
        await handleRaid(msg, remote, body);
      } catch (err) {
        console.log('Handler error (ignored):', err.message);
      }
    }
  });

  try {
    await sock.connect();
  } catch (err) {
    const statusCode = err?.output?.statusCode;
    const msg = err && err.message ? err.message : String(err);
    console.error(`[${stamp()}] WhatsApp socket stopped (status: ${statusCode || 'unknown'}):`, msg);
    if (statusCode === DisconnectReason.loggedOut) {
      console.error(`[${stamp()}] Session logged out. Set FRESH_SESSION=true (or run with --fresh) to re-link.`);
    }
    fatalExit(`socket_closed:${statusCode || msg}`);
  }
}

startBot().catch((err) => {
  console.error(`[${stamp()}] Failed to start bot:`, err && err.message ? err.message : err);
  shutdown('startup_error', 1);
});
