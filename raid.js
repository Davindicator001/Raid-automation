const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const LEARN_MODE = false; // true = only print what the script sees, send nothing
const chromeArg = process.argv.find((arg) => arg === '--chrome' || arg.startsWith('--chrome='));
const chromeMode = Boolean(chromeArg);
const explicitChromePath = chromeArg && chromeArg.startsWith('--chrome=') ? chromeArg.slice('--chrome='.length) : null;
const termuxPrefix = process.env.PREFIX && process.env.PREFIX.includes('com.termux') ? process.env.PREFIX : null;
const termuxChromePath = termuxPrefix && [
  path.join(termuxPrefix, 'bin', 'headless_shell'),
  path.join(termuxPrefix, 'bin', 'chromium'),
  path.join(termuxPrefix, 'bin', 'chromium-browser'),
].find((candidate) => fs.existsSync(candidate));
const chromePath = explicitChromePath || process.env.CHROME_PATH || termuxChromePath;

if (chromeMode && termuxPrefix && !chromePath) {
  throw new Error('Termux Chromium was not found. Install the Termux Chromium package or set CHROME_PATH.');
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

const LOG_DIR = path.join(__dirname, 'raid-logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const STATE_FILE = path.join(__dirname, 'raid-state.json');

const client = new Client({
  authStrategy: new LocalAuth({ clientId: 'gather' }), // same saved login as before, no new QR needed
  puppeteer: chromeMode
    ? {
      headless: true,
      ...(chromePath ? { executablePath: chromePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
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

function writeLog(file, line) {
  try {
    fs.appendFileSync(path.join(LOG_DIR, file), `[${new Date().toLocaleString()}] ${line}\n`);
  } catch (err) {
    console.error('log write failed:', err.message);
  }
}

async function isBot(msg, botName, botNumber, label, quiet = false) {
  const contact = await msg.getContact();
  const name = (contact.name || contact.pushname || '').toLowerCase();
  if (name.includes(botName)) return true;
  if (botNumber && contact.number === botNumber) return true;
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
  let n = 0;
  const beep = setInterval(() => {
    process.stdout.write('\x07');
    if (++n >= 15) clearInterval(beep);
  }, 2000);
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
  let n = 0;
  const beep = setInterval(() => {
    process.stdout.write('\x07');
    if (++n >= 30) clearInterval(beep);
  }, 1500);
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
const newRaid = () => ({ readyCount: 0, firstReadyAt: 0, starting: false, ended: false, groupId: null, fight: newFight() });

const seenMsgs = new Set(); // message ids already handled (live event or recovery poll)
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
  const me = client.info.wid;
  return (chat.participants || []).some((p) => p.id && (p.id._serialized === me._serialized || (me.user && p.id.user === me.user)));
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
  r.groupId = gid;
  r.joinedAt = Date.now();
  groupToRaid[gid] = id;
  console.log(`[${stamp()}] raid ${id}: ${how} raid group ${gid}`);
  writeLog(`${id}.txt`, `--- ${how} raid group ${gid} ---`);
  if (how === 'joined (by hand)') return startFight(id);
  r.fight.lastBotMsgAt = 0;
  console.log(`[${stamp()}] raid ${id}: waiting for invite admission or manual join...`);
  writeLog(`${id}.txt`, '--- waiting for invite admission or manual join ---');
  const ok = await waitUntilInGroup(id, gid);
  if (!ok) {
    if (!r.ended && !r.fight.halted) alertMe(id, 'I could not confirm group membership. Check the raid and leave the group manually if you joined');
    return;
  }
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
  while (afkEnabled && !r.ended && !r.fight.started && Date.now() - startedAt < RAID.maxRaidMs) {
    try {
      const gid = await findGroupByName(room);
      if (gid) {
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
  if (!r || !r.groupId) {
    alertMe(id, 'no raid group is known for this raid. Check whether you are still in it and LEAVE IT YOURSELF within 15 minutes');
    return;
  }
  try {
    const chat = await client.getChatById(r.groupId);
    await chat.leave();
    console.log(`[${stamp()}] raid ${id}: left the raid group`);
    writeLog(`${id}.txt`, '--- left the raid group ---');
    delete groupToRaid[r.groupId];
  } catch (err) {
    console.error(`[${stamp()}] raid ${id}: could not leave the raid group (try ${attempt}/5):`, err);
    if (attempt < 5) {
      setTimeout(() => leaveRaidGroup(id, attempt + 1), 15 * 1000);
      return;
    }
    delete groupToRaid[r.groupId];
    alertMe(id, `could not leave the raid group (${(err && (err.message || err.name)) || err}). LEAVE IT YOURSELF NOW, the 15 minute limit is running`);
  }
}

// the raid ended in a way the normal "ready twice" signal will never show (bot restarted, raid died, stuck):
// leave the group anyway and keep the loop going
function forceEnd(id, why) {
  const r = raids[id];
  if (!r || r.ended) return;
  r.ended = true;
  if (r.failsafe) clearTimeout(r.failsafe);
  lastRaidEndedAt = Date.now();
  saveRaidEndTime();
  dmRecordUntil = Date.now() + RAID.recordAfterEndMs;
  writeLog(`${id}.txt`, `--- ended by the script: ${why} ---`);
  alertMe(id, afkEnabled ? `${why}. Leaving the raid group now` : `${why}. AFK mode is off; leave the group manually if needed`);
  if (afkEnabled) setTimeout(() => leaveRaidGroup(id), 3000 + Math.random() * 3000);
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
  `(^|\\n)[^\\p{L}\\n]*${FIGHT.playerName}\\s+(has fallen|was defeated|has been defeated|is down|was knocked out|died)\\b|raid failed|party (was )?wiped|you have fallen`,
  'iu'
);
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
  if (new RegExp(`\\b${FIGHT.playerName}\\s+used\\b`, 'i').test(body)) {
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

  if (/RAID CLEARED/i.test(body)) {
    f.finished = true;
    console.log(`[${stamp()}] raid ${raidId}: cleared`);
    return;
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
  try {
    const c = await msg.getContact();
    const name = (c.name || c.pushname || '').toLowerCase();
    if (FIGHT.botNames.some((n) => name.includes(n))) return true;
    if (FIGHT.botNumber && c.number === FIGHT.botNumber) return true;
  } catch (err) {
    /* ignore */
  }
  return false;
}

// every message inside a raid group: record it, watch for devil fruits, and fight
async function handleRaidGroup(msg, groupId, recovered = false) {
  const raidId = groupToRaid[groupId];
  const body = (msg.body || '').trim();
  if (!body) return;
  const mid = msg.id && msg.id._serialized;
  if (mid) {
    if (seenMsgs.has(mid)) return;
    seenMsgs.add(mid);
  }
  const who = msg.fromMe ? 'ME' : (msg._data && msg._data.notifyName) || msg.author || 'unknown';
  writeLog(`${raidId}.txt`, `[GROUP]${recovered ? ' (read later)' : ''} ${who}: ${body}`);
  if (msg.fromMe) return;
  if (UPDATE_NOTICE.test(body) && raids[raidId] && !raids[raidId].ended) {
    forceEnd(raidId, 'the bot posted an update notice in the raid group, so the raid probably died');
    return;
  }
  if (/Spoils/i.test(body)) await checkFruit(body, 'raid spoils', raidId);

  const r = raids[raidId];
  if (!FIGHT.enabled || !r || r.ended) return;
  if (!(await isRaidBot(msg))) return;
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
    } else if (Date.now() - r.firstReadyAt < RAID.minRaidMs) {
      console.log(`[${stamp()}] raid ${id}: repeated ready message, ignored`);
    } else {
      // second "ready" message: the raid is over
      r.ended = true;
      if (r.failsafe) clearTimeout(r.failsafe);
      lastRaidEndedAt = Date.now();
      saveRaidEndTime();
      dmRecordUntil = Date.now() + RAID.recordAfterEndMs;
      console.log(`[${stamp()}] raid ${id}: finished`);
      writeLog(`${id}.txt`, '--- raid finished (bot repeated the ready message) ---');
      const wait = RAID.leaveDelayMinMs + Math.random() * (RAID.leaveDelayMaxMs - RAID.leaveDelayMinMs);
      if (afkEnabled) {
        console.log(`[${stamp()}] raid ${id}: leaving the raid group in ${Math.round(wait / 1000)}s`);
        setTimeout(() => leaveRaidGroup(id), wait);
      }
      scheduleBuy();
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
client.on('qr', (qr) => qrcode.generate(qr, { small: true }));
client.on('ready', async () => {
  console.log('Client ready. LEARN_MODE =', LEARN_MODE);
  const selfChatId = client.info && client.info.wid._serialized;
  if (!selfChatId) return;
  try {
    await client.sendMessage(selfChatId, 'Raid automation is ready. AFK mode is OFF. Send "afk on" or "afk off" in this chat to control it.');
  } catch (err) {
    console.error(`[${stamp()}] could not send ready message to myself:`, err.message);
  }
});

const commandLine = readline.createInterface({ input: process.stdin, output: process.stdout });
commandLine.on('line', (line) => {
  const command = line.trim().toLowerCase();
  if (command === 'afk on') setAfkMode(true);
  else if (command === 'afk off') setAfkMode(false);
  else if (command === 'afk') console.log(`AFK mode is ${afkEnabled ? 'ON' : 'OFF'}`);
  else if (command) console.log('Commands: afk on, afk off, afk');
});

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

client.initialize();
