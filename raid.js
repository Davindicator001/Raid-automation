const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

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

const chromeArgValue = getArgValue('--chrome');
const isWindows = process.platform === 'win32';
const isTermux = Boolean(process.env.PREFIX && process.env.PREFIX.includes('com.termux')) || process.platform === 'android';
const chromeMode = Boolean(chromeArgValue) || !isWindows;
const debugMode = Boolean(getArgValue('--debug')) || isEnvTrue('DEBUG_CHROME');
const freshSession = Boolean(getArgValue('--fresh')) || isEnvTrue('FRESH_SESSION');
const autoAfk = Boolean(getArgValue('--afk')) || isEnvTrue('AUTO_AFK');
const httpDisabled = isEnvTrue('DISABLE_HTTP');
const httpPort = Number(process.env.PORT) || 3000;
const authTimeoutMs = Number(process.env.AUTH_TIMEOUT_MS) || 180000;
const noSingleProcess = Boolean(getArgValue('--no-single-process'));
const pairArgValue = getArgValue('--pair') || getArgValue('--phone');
const envPairPhone = process.env.PAIR_PHONE ? process.env.PAIR_PHONE.replace(/\D/g, '') : '';
const pairPhone = typeof pairArgValue === 'string' ? pairArgValue.replace(/\D/g, '') : envPairPhone;
const pairRequested = Boolean(pairArgValue) || Boolean(pairPhone);

function resolveChromeExecutable(inputPath) {
  const names = isWindows
    ? ['chrome.exe', 'msedge.exe', 'chromium.exe', 'headless_shell.exe']
    : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome', 'headless_shell'];

  const findInDir = (dir) => {
    const dirsToCheck = [dir, path.join(dir, 'bin')];
    for (const d of dirsToCheck) {
      for (const name of names) {
        const candidate = path.join(d, name);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch (err) {
          /* ignore */
        }
      }
    }
    return null;
  };

  if (typeof inputPath === 'string' && inputPath.trim()) {
    const resolved = path.resolve(inputPath.trim());
    if (!fs.existsSync(resolved)) {
      throw new Error(`Chromium path does not exist: ${resolved}`);
    }
    if (fs.statSync(resolved).isDirectory()) {
      const found = findInDir(resolved);
      if (!found) {
        throw new Error(`No Chromium executable (${names.join(', ')}) found inside directory: ${resolved}`);
      }
      return found;
    }
    return resolved;
  }

  if (process.env.CHROME_PATH) {
    return resolveChromeExecutable(process.env.CHROME_PATH);
  }

  const termuxPrefix = process.env.PREFIX && process.env.PREFIX.includes('com.termux') ? process.env.PREFIX : null;
  const candidates = [
    ...(termuxPrefix ? [
      path.join(termuxPrefix, 'bin', 'chromium'),
      path.join(termuxPrefix, 'bin', 'chromium-browser'),
      path.join(termuxPrefix, 'bin', 'headless_shell'),
    ] : []),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/lib/chromium/chromium',
    '/usr/lib/chromium-browser/chromium-browser',
    '/snap/bin/chromium',
    '/usr/local/bin/chromium',
    '/usr/local/bin/chromium-browser',
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch (err) {
      /* ignore */
    }
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const found = findInDir(dir);
    if (found) return found;
  }

  return null;
}

const chromePath = resolveChromeExecutable(typeof chromeArgValue === 'string' ? chromeArgValue : null);
if (chromeMode && !isWindows && !chromePath) {
  throw new Error(
    'Chromium was not found. On UserLAnd/Linux, install it (e.g. "sudo apt update && sudo apt install -y chromium") or pass "node raid.js --chrome /path/to/chromium".'
  );
}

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
  botNames: ['guren', 'larper'],   // the raid group bot's display names (any of these), lowercase
  botNumber: '2349064805926',      // digits only, extra check; set null to skip
  playerName: 'mid',             // your character's name as it appears in the bot's messages
  openingCommands: ['!transform Golden boy', '!haki all', '!skill', '!power2'],
  attackCommand: '!raid attack Gold Rush + Golden Empire: Zenith Steel + Golden Emperor haki | weapon Xingtian Axe, Clock',
  advanceCommand: '!raid advance',
  bossCommands: ['!skill'],  // sent on the final floor, before the attack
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

const DATA_DIR = path.resolve(process.env.RAID_DATA_DIR || __dirname);
const LOG_DIR = path.join(DATA_DIR, 'raid-logs');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
const STATE_FILE = path.join(DATA_DIR, 'raid-state.json');

const AUTH_DATA_DIR = path.join(DATA_DIR, '.wwebjs_auth');
const WEB_CACHE_DIR = path.join(DATA_DIR, '.wwebjs_cache');
const AUTH_SESSION_DIR = path.join(AUTH_DATA_DIR, 'session-gather');
if (freshSession) {
  try {
    fs.rmSync(AUTH_SESSION_DIR, { recursive: true, force: true });
    console.log('[startup] Cleared saved browser session (--fresh).');
  } catch (err) {
    console.error('[startup] Could not clear session:', err.message);
  }
}
if (!isWindows && fs.existsSync(path.join(AUTH_SESSION_DIR, 'Edge Wallet'))) {
  console.warn('[startup] Warning: .wwebjs_auth/session-gather contains a Windows Microsoft Edge profile. On Termux/Linux this can freeze Chromium; run with --fresh (and --pair <phone>) if it hangs.');
}
for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']) {
  try {
    fs.rmSync(path.join(AUTH_SESSION_DIR, lockName), { force: true });
  } catch (err) {
    /* ignore */
  }
}

const chromeBase = chromePath ? path.basename(chromePath).toLowerCase() : '';
const useHeadlessShell = chromeBase.includes('headless_shell') || chromeBase.includes('headless-shell');
const useSingleProcess = isTermux && !noSingleProcess;
const chromeArgs = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-accelerated-2d-canvas',
  ...(useSingleProcess ? ['--no-zygote', '--single-process'] : []),
  ...(!isTermux ? [
    '--renderer-process-limit=1',
    '--disable-site-isolation-trials',
    '--js-flags=--max-old-space-size=256',
    '--disk-cache-size=16777216',
    '--media-cache-size=1',
  ] : []),
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-translate',
  '--disable-default-apps',
  '--disable-component-update',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--mute-audio',
  '--metrics-recording-only',
  '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
];

function resolveChromeUserAgent(execPath) {
  if (process.env.CHROME_UA && process.env.CHROME_UA.trim()) {
    return process.env.CHROME_UA.trim();
  }
  let chromeVersion = '145.0.0.0';
  if (execPath) {
    try {
      const out = execFileSync(execPath, ['--version'], { timeout: 5000, encoding: 'utf8' });
      const match = out.match(/(\d+\.\d+\.\d+\.\d+)/);
      if (match) chromeVersion = match[1];
    } catch (err) {
      /* fallback to default modern Chrome version */
    }
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

const chromeUserAgent = chromeMode ? resolveChromeUserAgent(chromePath) : null;

const client = new Client({
  authStrategy: new LocalAuth({ clientId: 'gather', dataPath: AUTH_DATA_DIR }),
  webVersionCache: { type: 'local', path: WEB_CACHE_DIR },
  authTimeoutMs, // allow slower cloud/mobile/Termux startups without timing out
  ...(chromeMode ? {
    userAgent: chromeUserAgent,
  } : {}),
  ...(pairPhone ? {
    pairWithPhoneNumber: {
      phoneNumber: pairPhone,
      showNotification: true,
      intervalMs: 180000,
    },
  } : {}),
  puppeteer: chromeMode
    ? {
      headless: useHeadlessShell ? 'shell' : true,
      ...(chromePath ? { executablePath: chromePath } : {}),
      ...(debugMode ? { dumpio: true } : {}),
      protocolTimeout: Math.max(authTimeoutMs, 180000),
      timeout: 120000,
      args: chromeArgs,
    }
    : {
      headless: false,
      executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      args: ['--no-sandbox'],
    },
});

const stamp = () => new Date().toLocaleTimeString();
const rand = (a, b) => a + Math.random() * (b - a);
const short = (s) => s.replace(/\s+/g, ' ').slice(0, 200);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function writeLog(file, line) {
  try {
    fs.appendFileSync(path.join(LOG_DIR, file), `[${new Date().toLocaleString()}] ${line}\n`);
  } catch (err) {
    console.error('log write failed:', err.message);
  }
}

async function isBot(msg, botName, botNumber, label, quiet = false) {
  const nn = ((msg._data && msg._data.notifyName) || '').toLowerCase();
  if (nn && nn.includes(botName)) return true;
  if (botNumber && (msg.from === `${botNumber}@c.us` || (dmChatId && msg.from === dmChatId))) return true;
  let name = nn;
  try {
    const contact = await msg.getContact();
    name = (contact.name || contact.pushname || nn || '').toLowerCase();
    if (name.includes(botName)) return true;
    if (botNumber && (contact.number === botNumber || (contact.id && contact.id.user === botNumber))) return true;
  } catch (err) {
    /* fallback to notifyName */
  }
  if (!quiet) console.log(`[${stamp()}] ${label}: text matched but sender "${name}" is not the bot, skipped`);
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
  if (client.info) {
    try {
      await client.sendMessage(client.info.wid._serialized, text);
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
  if (FRUIT.notifyMe && client.info) {
    try {
      await client.sendMessage(client.info.wid._serialized, `🍈 DEVIL FRUIT: ${line}`);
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

let myLidUser = null;
const seenMsgs = new Set(); // message ids already handled (live event or recovery poll)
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
let dmChatId = RAID.botNumber ? `${RAID.botNumber}@c.us` : null;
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

function amInChat(chat) {
  const me = client.info && client.info.wid;
  if (!me) return false;
  return (chat.participants || []).some((p) => p.id && (
    p.id._serialized === me._serialized ||
    (me.user && p.id.user === me.user) ||
    (myLidUser && p.id.user === myLidUser)
  ));
}

async function amInGroup(gid) {
  try {
    return amInChat(await client.getChatById(gid));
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
    await new Promise((res) => setTimeout(res, 3000));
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
  const want = name.trim().toLowerCase();
  const chats = await client.getChats();
  for (const c of chats) {
    if (!c.isGroup || (c.name || '').trim().toLowerCase() !== want) continue;
    if (amInChat(c)) return c.id._serialized;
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
      /* page busy, try again */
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
      /* page busy, try again */
    }
    await new Promise((res) => setTimeout(res, 5000));
  }
  if (!r.ended) alertMe(id, `I never saw you join "${room}". Fight it yourself and LEAVE THE GROUP within 15 minutes of finishing`);
}

async function joinRaidGroup(id, code) {
  try {
    const result = await client.pupPage.evaluate(async (inviteCode) => {
      const inviteInfo = await window.require('WAWebGroupQueryJob').queryGroupInvite(inviteCode);
      let inviteJob = window.require('WAWebGroupInviteJob');
      if (!inviteJob) {
        const inviteLoader = window.require('WAWebGroupInviteLinkDrawerLoadable');
        if (!inviteLoader || typeof inviteLoader.requireBundle !== 'function') {
          throw new Error('WhatsApp invite bundle loader is unavailable');
        }
        await inviteLoader.requireBundle();
        inviteJob = window.require('WAWebGroupInviteJob');
      }
      if (!inviteJob || typeof inviteJob.joinGroupViaInvite !== 'function') {
        throw new Error('WhatsApp invite join method is unavailable after loading its bundle');
      }
      const response = await inviteJob.joinGroupViaInvite(inviteCode, inviteInfo.membershipApprovalMode);
      const groupId = inviteInfo.id && (inviteInfo.id._serialized || inviteInfo.id.$1);
      const joinedId = response && response.gid && (response.gid._serialized || response.gid.$1);
      return joinedId || groupId;
    }, code);
    if (!result) throw new Error('WhatsApp returned no group ID for the invite');
    await setRaidGroup(id, result, 'invite request submitted');
    return;
  } catch (err) {
    console.error(`[${stamp()}] raid ${id}: invite request failed: ${(err && (err.message || err.name)) || err}`);
    try {
      const info = await client.getInviteInfo(code);
      const gid = info && info.id && (typeof info.id === 'string' ? info.id : info.id._serialized || info.id.$1);
      if (gid) {
        await setRaidGroup(id, gid, 'waiting after invite error');
        return;
      }
    } catch (lookupErr) {
      console.error(`[${stamp()}] raid ${id}: could not resolve invite group: ${(lookupErr && (lookupErr.message || lookupErr.name)) || lookupErr}`);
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
    const chat = await client.getChatById(r.groupId);
    await chat.leave();
    r.leftGroup = true;
    console.log(`[${stamp()}] raid ${id}: left the raid group`);
    writeLog(`${id}.txt`, '--- left the raid group ---');
    delete groupToRaid[r.groupId];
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
      await client.sendMessage(dmChatId, RAID.buyCommand);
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
        await client.sendMessage(r.groupId, cmd);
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

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// send commands strictly one after another: each one only after the previous was really sent,
// the bot answered it, and the gap has passed (a slow page can no longer bunch them together)
async function fightChain(raidId, cmds, firstDelayMs, gapMs, watch) {
  const r = raids[raidId];
  const f = r.fight;
  await sleep(firstDelayMs);
  for (let i = 0; i < cmds.length; i++) {
    if (!afkEnabled || f.halted || r.ended || f.finished) return;
    const before = f.progress;
    try {
      await client.sendMessage(r.groupId, cmds[i]);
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
  // the first messages after joining often don't decrypt, so floor 1 also attacks on a timer
  setTimeout(() => {
    if (f.halted || f.finished || r.ended || f.attackedFloors.has('1:1') || f.sawRound) return;
    f.attackedFloors.add('1:1');
    f.attackSentAt['1:1'] = Date.now();
    f.lastAttackFloor = '1:1';
    console.log(`[${stamp()}] raid ${raidId}: floor 1: attacking (timer, no prompt seen)`);
    fightSend(raidId, [FIGHT.attackCommand], 0);
  }, first + (r.late ? FIGHT.lateFirstAttackAfterMs : FIGHT.firstAttackAfterMs));
  pollGroup(raidId);
}

// if the live feed misses the bot's messages, read the group's recent messages instead
function pollGroup(raidId) {
  const r = raids[raidId];
  const f = r.fight;
  const timer = setInterval(async () => {
    if (f.halted || f.finished || r.ended) return clearInterval(timer);
    const quiet = Date.now() - (f.lastBotMsgAt || f.startedAt);
    if (quiet < 15 * 1000) return;
    try {
      const chat = await client.getChatById(r.groupId);
      const msgs = await chat.fetchMessages({ limit: 15 });
      for (const m of msgs) {
        if (m.fromMe) continue;
        if ((m.timestamp || 0) * 1000 < (r.joinedAt || 0) - 5000) continue;
        await handleRaidGroup(m, r.groupId, true);
      }
    } catch (err) {
      /* ignore, try again next time */
    }
    if (!f.lastBotMsgAt && !f.silentAlerted && Date.now() - f.startedAt > 60 * 1000) {
      f.silentAlerted = true;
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
  const nn = ((msg._data && msg._data.notifyName) || '').toLowerCase();
  if (FIGHT.botNames.some((n) => nn.includes(n))) return true;
  if (FIGHT.botNumber && msg.author && msg.author.startsWith(`${FIGHT.botNumber}@`)) return true;
  try {
    const c = await msg.getContact();
    const name = (c.name || c.pushname || '').toLowerCase();
    if (FIGHT.botNames.some((n) => name.includes(n))) return true;
    if (FIGHT.botNumber && (c.number === FIGHT.botNumber || (c.id && c.id.user === FIGHT.botNumber))) return true;
  } catch (err) {
    /* ignore */
  }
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
async function handleRaidGroup(msg, groupId, recovered = false) {
  const raidId = groupToRaid[groupId];
  const body = (msg.body || '').trim();
  if (!body) return;
  const mid = msg.id && msg.id._serialized;
  if (rememberSeenMsg(mid)) return;
  const who = msg.fromMe ? 'ME' : (msg._data && msg._data.notifyName) || msg.author || 'unknown';
  writeLog(`${raidId}.txt`, `[GROUP]${recovered ? ' (read later)' : ''} ${who}: ${body}`);
  if (msg.fromMe) return;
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
async function handleRaid(msg, chat) {
  if (msg.fromMe) return;
  const body = msg.body || '';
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

  dmChatId = chat.id._serialized;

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
      // Raid end is now detected when the boss dies in the raid group.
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
        await client.sendMessage(dmChatId, RAID.startCommand);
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

async function isSelfChatId(chatId) {
  const selfId = client.info && client.info.wid && client.info.wid._serialized;
  if (!selfId || !chatId) return false;
  if (chatId === selfId) return true;
  const selfUser = selfId.split('@')[0];
  const chatUser = chatId.split('@')[0];
  if (selfUser === chatUser && /^\d+$/.test(selfUser)) return true;
  try {
    const [selfAliases, chatAliases] = await client.getContactLidAndPhone([selfId, chatId]);
    const selfIds = new Set([selfId, selfAliases && selfAliases.lid, selfAliases && selfAliases.pn].filter(Boolean));
    return [chatId, chatAliases && chatAliases.lid, chatAliases && chatAliases.pn]
      .filter(Boolean)
      .some((id) => selfIds.has(id));
  } catch (err) {
    return false;
  }
}

// ---------------- WIRING ----------------
const bootStartedAt = Date.now();
let pairingActive = Boolean(pairPhone);
let awaitingPairPhone = false;
let pairingHintShown = false;
let lastLoadPct = -1;
let waState = 'STARTING';
let clientReady = false;
let shuttingDown = false;
let fatalState = null;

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
  stopStartupWatch();
  if (buyTimer) clearTimeout(buyTimer);
  if (currentRaidId && raids[currentRaidId] && raids[currentRaidId].leaveTimer) {
    clearTimeout(raids[currentRaidId].leaveTimer);
  }
  saveRaidEndTime();
  if (healthServer) {
    await new Promise((resolve) => healthServer.close(resolve));
  }
  try {
    await Promise.race([
      client.destroy(),
      new Promise((resolve) => setTimeout(resolve, 10000)),
    ]);
  } catch (err) {
    /* ignore */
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

async function startPairingWithPhone(rawInput) {
  const digits = String(rawInput || '').replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    console.log(`[${stamp()}] Invalid phone number "${rawInput}". Enter digits with country code (e.g. 2348012345678).`);
    return;
  }
  pairingActive = true;
  awaitingPairPhone = false;
  console.log(`[${stamp()}] Requesting WhatsApp pairing code for +${digits}...`);
  try {
    await client.requestPairingCode(digits, true, 180000);
  } catch (err) {
    pairingActive = false;
    console.error(`[${stamp()}] Failed to request pairing code:`, err && err.message ? err.message : err);
  }
}

client.on('loading_screen', (percent, message) => {
  const pct = Number(percent) || 0;
  if (pct !== lastLoadPct && (pct === 0 || pct === 100 || pct - lastLoadPct >= 20)) {
    lastLoadPct = pct;
    console.log(`[${stamp()}] Loading WhatsApp Web: ${pct}%${message ? ` (${message})` : ''}`);
  }
});

client.on('code', (code) => {
  sawAuthPrompt = true;
  waState = 'AWAITING_PAIR_CODE';
  const clean = String(code || '').trim();
  const formatted = clean.length === 8 ? `${clean.slice(0, 4)} ${clean.slice(4)}` : clean;
  console.log(`\n[${stamp()}] ========================================`);
  console.log(`[${stamp()}] WHATSAPP PAIRING CODE: ${formatted}`);
  console.log(`[${stamp()}] On your phone: WhatsApp -> Linked Devices -> Link a Device -> Link with phone number instead`);
  console.log(`[${stamp()}] Tip: Keep Termux awake (Split Screen or Termux wake-lock) while WhatsApp says "Logging in..."`);
  console.log(`[${stamp()}] ========================================\n`);
});

client.on('qr', (qr) => {
  sawAuthPrompt = true;
  waState = 'AWAITING_QR';
  if (pairingActive) return;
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
});

client.on('authenticated', () => {
  pairingActive = false;
  awaitingPairPhone = false;
  waState = 'AUTHENTICATED';
  console.log(`[${stamp()}] WhatsApp authenticated, finishing startup...`);
});

client.on('auth_failure', (msg) => {
  waState = 'AUTH_FAILURE';
  console.error(`[${stamp()}] Authentication failed: ${msg}`);
  fatalExit(`auth_failure: ${msg}`);
});

client.on('disconnected', (reason) => {
  waState = `DISCONNECTED:${reason}`;
  console.error(`[${stamp()}] WhatsApp disconnected: ${reason}`);
  fatalExit(`disconnected: ${reason}`);
});

client.on('change_state', (state) => {
  waState = state;
  console.log(`[${stamp()}] WhatsApp state: ${state}`);
});

client.on('ready', async () => {
  if (typeof stopStartupWatch === 'function') stopStartupWatch();
  clientReady = true;
  waState = 'READY';
  const bootSecs = ((Date.now() - bootStartedAt) / 1000).toFixed(1);
  console.log(`[${stamp()}] Client ready in ${bootSecs}s. LEARN_MODE = ${LEARN_MODE}`);
  if (autoAfk && !afkEnabled) {
    setAfkMode(true);
  }
  const selfChatId = client.info && client.info.wid && client.info.wid._serialized;
  if (!selfChatId) return;
  try {
    const [aliases] = await client.getContactLidAndPhone([selfChatId]);
    if (aliases && aliases.lid) myLidUser = aliases.lid.split('@')[0];
  } catch (err) {
    /* ignore */
  }
  try {
    await client.sendMessage(
      selfChatId,
      `Raid automation is ready. AFK mode is ${afkEnabled ? 'ON (AUTO_AFK)' : 'OFF'}. Send "afk on" or "afk off" in this chat to control it.`
    );
  } catch (err) {
    console.error(`[${stamp()}] could not send ready message to myself:`, err.message);
  }
});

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

client.on('message_create', async (msg) => {
  try {
    const remoteRaw = (msg.id && msg.id.remote) || (msg.fromMe ? msg.to : msg.from);
    const remote = typeof remoteRaw === 'string' ? remoteRaw : (remoteRaw && remoteRaw._serialized) || '';
    const isGroup = remote.endsWith('@g.us');

    if (LEARN_MODE) {
      const chat = await msg.getChat();
      console.log({ chat: chat.name, isGroup: chat.isGroup, author: msg.author, fromMe: msg.fromMe, text: msg.body });
      return;
    }

    if (isGroup) {
      if (!groupToRaid[remote]) return; // not a raid group: ignore without touching the page
      await handleRaidGroup(msg, remote);
      return;
    }

    const command = (msg.body || '').trim().toLowerCase();
    if ((command === 'afk on' || command === 'afk off') && await isSelfChatId(msg.fromMe ? (msg.to || remote) : (msg.from || remote))) {
      const enabled = command === 'afk on';
      setAfkMode(enabled);
      const commandChatId = msg.fromMe ? (msg.to || remote) : remote;
      await client.sendMessage(commandChatId, `AFK mode is now ${enabled ? 'ON' : 'OFF'}.`);
      return;
    }

    if (msg.fromMe) return;
    const body = msg.body || '';
    const relevant = STARTING.test(body) || QUEUED.test(body) || READY.test(body) || /bought/i.test(body) || recordingNow();
    if (!relevant) return;
    const chat = await msg.getChat();
    await handleRaid(msg, chat);
  } catch (err) {
    console.log('Handler error (ignored):', err.message);
  }
});

process.on('unhandledRejection', (err) => {
  console.error(`[${stamp()}] Unhandled error:`, err && err.message ? err.message : err);
});

let sawBrowser = false;
let sawAuthPrompt = false;
let lastStartupLogAt = Date.now();
let pageDebugHooked = false;
const startupDiagnostics = [];

function recordStartupDiag(entry) {
  startupDiagnostics.push(`[${stamp()}] ${entry}`);
  if (startupDiagnostics.length > 15) startupDiagnostics.shift();
}

function getMemSummary() {
  try {
    const curRaw = fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim();
    const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    const curMb = Math.round(Number(curRaw) / (1024 * 1024));
    const maxMb = maxRaw === 'max' ? 'unlim' : `${Math.round(Number(maxRaw) / (1024 * 1024))}MB`;
    return `cgroup=${curMb}/${maxMb}`;
  } catch (err) {
    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const freeMb = Math.round(os.freemem() / (1024 * 1024));
    return `rss=${rssMb}MB, free=${freeMb}MB`;
  }
}

async function inspectStartupPage() {
  if (!client.pupPage || client.pupPage.isClosed()) return null;
  try {
    return await Promise.race([
      client.pupPage.evaluate(() => ({
        url: location.href,
        readyState: document.readyState,
        title: document.title || '',
        hasDebug: typeof window.Debug !== 'undefined',
        debugVersion: window.Debug ? window.Debug.VERSION || null : null,
        text: ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      })),
      new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
  } catch (err) {
    return { evalError: err && err.message ? err.message : String(err) };
  }
}

const startupWatch = setInterval(async () => {
  if (clientReady || shuttingDown) return;
  if (!sawBrowser && client.pupPage) {
    sawBrowser = true;
    console.log(`[${stamp()}] Browser launched (${((Date.now() - bootStartedAt) / 1000).toFixed(1)}s), loading WhatsApp Web...`);
    if (!pageDebugHooked) {
      pageDebugHooked = true;
      client.pupPage.on('crash', () => console.error(`[${stamp()}] Browser tab crashed! Try --no-single-process if on Termux.`));
      client.pupPage.on('close', () => console.error(`[${stamp()}] Browser tab closed.`));
      client.pupPage.on('domcontentloaded', () => recordStartupDiag(`domcontentloaded (${client.pupPage.url()})`));
      client.pupPage.on('load', () => recordStartupDiag(`load (${client.pupPage.url()})`));
      client.pupPage.on('pageerror', (e) => {
        recordStartupDiag(`pageerror: ${e.message}`);
        if (debugMode) console.error(`[${stamp()}] [PAGE ERROR]`, e.message);
      });
      client.pupPage.on('console', (m) => {
        if (m.type() === 'error') {
          recordStartupDiag(`console.error: ${m.text().slice(0, 200)}`);
          if (debugMode) console.error(`[${stamp()}] [BROWSER CONSOLE]`, m.text());
        }
      });
      client.pupPage.on('requestfailed', (req) => {
        const failure = req.failure();
        recordStartupDiag(`requestfailed (${req.resourceType()}): ${req.url().slice(0, 120)} -> ${failure ? failure.errorText : 'unknown'}`);
      });
      client.pupPage.on('response', (res) => {
        if (res.status() >= 400) {
          recordStartupDiag(`http ${res.status()}: ${res.url().slice(0, 120)}`);
        }
      });
      if (client.pupBrowser) {
        client.pupBrowser.on('disconnected', () => {
          console.error(`[${stamp()}] Chromium browser disconnected.`);
          if (!shuttingDown) {
            setTimeout(() => fatalExit('chromium browser disconnected'), 2000);
          }
        });
      }
    }
  }
  if (!sawAuthPrompt && Date.now() - lastStartupLogAt >= 15000) {
    lastStartupLogAt = Date.now();
    const elapsed = Math.round((Date.now() - bootStartedAt) / 1000);
    let urlInfo = '';
    try {
      if (client.pupPage && !client.pupPage.isClosed()) urlInfo = ` (url: ${client.pupPage.url()})`;
    } catch (err) {
      /* ignore */
    }
    let diagSummary = '';
    if (elapsed >= 45 && sawBrowser) {
      const snap = await inspectStartupPage();
      if (snap && !snap.evalError) {
        diagSummary = ` [readyState=${snap.readyState}, debug=${snap.hasDebug ? (snap.debugVersion || 'no-version') : 'none'}${snap.title ? `, title="${snap.title.slice(0, 60)}"` : ''}]`;
      }
    }
    console.log(`[${stamp()}] Still starting (${elapsed}s elapsed, stage: ${sawBrowser ? 'waiting for WhatsApp Web' : 'launching Chromium'}, ${getMemSummary()})${urlInfo}${diagSummary}...`);
  }
}, 2000);

function stopStartupWatch() {
  clearInterval(startupWatch);
}

console.log(`[${stamp()}] Starting raid bot (mode: ${chromeMode ? (isTermux ? 'termux headless chrome' : 'headless chrome') : 'desktop edge'}${chromePath ? `, path: ${chromePath}` : ''}${chromeUserAgent ? `, ua: ${chromeUserAgent}` : ''}${useSingleProcess ? ', single-process' : ''})...`);
client.initialize().catch(async (err) => {
  stopStartupWatch();
  const msg = err && err.message ? err.message : String(err);
  console.error(`[${stamp()}] Failed to start WhatsApp client:`, msg);
  const snap = await inspectStartupPage();
  if (snap) {
    console.error(`[${stamp()}] Startup page snapshot:`, JSON.stringify(snap));
  }
  if (startupDiagnostics.length) {
    console.error(`[${stamp()}] Recent startup browser diagnostics:\n  ${startupDiagnostics.join('\n  ')}`);
  }
  if (chromeMode) {
    console.error('Troubleshooting:');
    console.error('  1. Verify Chromium path: node raid.js --chrome /path/to/chromium');
    console.error('  2. Kill leftover Chromium processes (e.g. killall -9 chromium chromium-browser headless_shell)');
    console.error('  3. If you copied .wwebjs_auth from Windows or it is stuck, try: node raid.js --chrome --fresh --pair <phone>');
    console.error('  4. Run with --debug to print Chromium console/stderr logs.');
  }
  await shutdown('initialize_failed', 1);
});
