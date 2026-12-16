// 云端通道 —— 让一个配对过的服务（默认 maker.vcorp.ai）在这个浏览器里替用户办事（发布、查资料、填表）。
//
// 和本机那条桥是两回事：桥只有本机进程能连，agent 拿到的是全套工具；
// 云端通道是**这个浏览器主动连出去**的一条 WebSocket，对面是公网上的服务器。
// 所以这里的每一条命令都按「对面可能已经被攻破」来处理，规矩全在 cloud-policy.js：
// 只有页面操作那一小组命令、只能停在允许名单（以及本任务里批准的网站）上、只能碰自己开的标签页、
// 上传只能用服务器上的素材。新任务要用户点头；开了自动允许则新任务和它一开始的网站直接放行。
// 任务开始之后追加的网站仍要逐个点头；本地文件夹在自动允许下直接放行。带 kind=confirm 的 ask 是对外动作的确认：
// 用户开了免确认，或在这个任务里点过「本任务内都同意」，就直接放行。扫码和验证码不带 kind，照旧等人。
// 没有预设的平台表：要去哪个网站，任务自己申请。
//
// 身份：配对时在这里生成一对 ECDSA P-256 密钥，私钥以不可导出的 CryptoKey 存在
// IndexedDB，服务器只拿到公钥。每次连接对服务器给的随机数签名，签名里带上服务器
// 地址——换一台服务器重放这个签名没有用。服务器那边没有可被偷走后冒充本机的口令。
//
// socket 放在 SW 里，不放 offscreen：Chrome 116+ 上 WebSocket 收发消息会续 SW 的命，
// 20 秒一次心跳足够；SW 真被回收了，30 秒的 alarm 会把它连回来（见 background.js）。

import { createLocalMcp } from './local-mcp.js';
import { createLocalMcpStorage } from './local-mcp-storage.js';
import * as policy from './cloud-policy.js';
import * as folders from './folders.js';
import { checkDesktop, checkObserved, recordOf, filterWindows, appsToAsk, appKey, deskAutoFor, APPS_MAX } from './desktop-policy.js';
import { renderEnvelope } from './desktop-render.js';
import { LOADS } from './loads/index.js';
import { taskUrl } from './ask-policy.js';
import { routeHere, stampFrom, capOf, cleanDevice, describeDevices, browserIdentity, defaultDeviceName, cleanDeviceName } from './device.js';
import * as watches from './watch-runner.js';
import { checkWatchProbe } from './watch-policy.js';

// background 的 30 秒 alarm 和标签页事件也交给哨兵（live 常驻标签页自愈/重挂）
export { tickWatches, onWatchTabRemoved, onWatchTabUpdated } from './watch-runner.js';

const localMcpStorage = createLocalMcpStorage({ legacy: chrome.storage.session });
const localMcp = createLocalMcp({
  storage: localMcpStorage,
  notify: ({ kind, service, tool }) => chrome.notifications.create('hc-local-mcp', {
    type: 'basic', iconUrl: 'icons/icon128.png',
    title: kind === 'approval' ? '本地 MCP 请求确认' : '云端任务开始调用本地 MCP',
    message: kind === 'approval'
      ? `「${service}」请求调用 ${tool}。请打开 vcorp-chrome 侧栏的「本地 MCP 连接」核对参数。`
      : `「${service}」已开始为云端任务工作，首个工具是 ${tool}。侧栏可随时查看调用记录或停用。`,
  }),
});
const CFG = 'cloud';                 // storage.local：配对信息和用户的选择
const TASKS = 'cloudTasks';          // storage.local：任务（批准状态、自己开的标签页）
const NOTES = 'siteNotes';           // storage.local：站点经验笔记 {site: {text, at, job}}，侧栏可看可删
const LOG = 'cloudLog';              // storage.local：审计日志，侧栏可看
const STATUS = 'cloudStatus';        // storage.session：连接状态，侧栏订阅
const SHARES = 'cloudShares';       // storage.session：服务器说这个账号共享了什么（服务共享段落）
const CLAIM = 'cloudClaim';          // storage.session：配对第一步拿到的账号，等用户确认
const NOTICES = 'cloudNotices';      // storage.local：通知列表（任务做完了、编排进度、权限请求），侧栏可看可清
const NOTICE_AT = 'cloudNoticeAt';   // storage.local：服务器推来的最后一条通知的时间，重连时让它补发之后的
const LOG_CAP = 200;
const PING_MS = 20000;
const DEAD_MS = 65000;
const APPROVE_MS = 5 * 60 * 1000;
const PER_MINUTE = 120;
const DROP_MAX = 48 * 1024 * 1024;   // SW 读字节再交给页面的那条路的上限（同本机 upload）

let deps = null;     // background 注入：run(cmd, params, tabId, sid, label)、setCloudLive(sids)
let ws = null;
let welcomed = false;   // 服务器回了 welcome，之后才能发 hello 以外的消息
let voiceToken = '';    // welcome 返回的短期语音播报令牌（连接断开即失效）
let helloConfig = '';  // hello 里报上去的设置，welcome 时跟最新的比
let pingTimer = null;
let retryTimer = null;
let retryDelay = 0;
let lastRx = 0;
let connecting = false;
const waiters = new Map();   // jobId → Set<fn(allow)>，等用户批准的命令
const recent = [];           // 最近一分钟的命令时间戳
let lock = Promise.resolve();
let mountWin = null;

const err = (code, message) => Object.assign(new Error(message), { code });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 任务表的读改写串行化：同一任务的几条命令可能并发到达，读改写交错会丢标签页
function serial(fn) {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

// ---------- 密钥 ----------

function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('hc-cloud', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbOp(mode, fn) {
  const db = await idb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('keys', mode);
      const req = fn(tx.objectStore('keys'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}
const keyGet = () => idbOp('readonly', (s) => s.get('device'));
const keySet = (v) => idbOp('readwrite', (s) => s.put(v, 'device'));
const keyDel = () => idbOp('readwrite', (s) => s.delete('device'));

async function newKey() {
  // 私钥 extractable:false —— 连扩展自己的代码也导不出原始私钥
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { privateKey: pair.privateKey, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
}

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sign(text) {
  const k = await keyGet();
  if (!k?.privateKey) throw err('CLOUD_UNPAIRED', '本机没有配对密钥');
  return b64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey, new TextEncoder().encode(text)));
}

// 签名内容的格式，和服务器那侧（opus-video-maker/extlink.js）逐字一致
export const helloText = (origin, deviceId, nonce) => `vcorp-cloud-v1\n${origin}\n${deviceId}\n${nonce}`;

// ---------- 配置 ----------

const getCfg = async () => (await chrome.storage.local.get(CFG))[CFG] || null;
const setCfg = (v) => chrome.storage.local.set({ [CFG]: v });
const setStatus = (state, message = '', code = '') => chrome.storage.session.set({ [STATUS]: { state, message, code, at: Date.now() } }).catch(() => {});

async function log(entry) {
  try {
    const { [LOG]: list = [] } = await chrome.storage.local.get(LOG);
    list.push({ t: Date.now(), ...entry });
    await chrome.storage.local.set({ [LOG]: list.slice(-LOG_CAP) });
  } catch { /* 日志写不进不影响干活 */ }
}

const identity = () => browserIdentity({
  brands: navigator.userAgentData?.brands, platform: navigator.userAgentData?.platform, ua: navigator.userAgent,
});
// 用户起的名字；没起过（含老版本配对的）就用「Edge · Windows」这样的默认名
const deviceName = (cfg) => cleanDeviceName(cfg?.name) || defaultDeviceName(identity());

// ---------- 配对 ----------
//
// 两步：先 claim 拿到「这个码属于哪个账号」，给用户看一眼，确认了才 confirm 生成密钥。
// 多这一步是为了防「把这个码填进你的扩展」式的钓鱼——填别人给的码，等于把自己的
// 浏览器里的登录交给别人的 maker 账号去用。确认框里写着账号名，看一眼就知道不对。

async function post(origin, path, body) {
  const res = await fetch(origin + path, {
    method: 'POST', credentials: 'omit', cache: 'no-store',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* 下面按状态码报 */ }
  if (!res.ok) throw err('CLOUD_PAIR', data?.error || `服务器返回 ${res.status}`);
  return data;
}

async function isDevInstall() {
  try {
    const info = await chrome.management?.getSelf?.();
    return info?.installType === 'development';
  } catch {
    return false;
  }
}

async function probeLoggedIn(origin) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  try {
    const res = await fetch(`${origin}/api/me`, { credentials: 'include', signal: ac.signal });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data?.user) return null;
    const u = data.user;
    return String(u.username || u.email || u.name || u.id || '');
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function detectServers() {
  const allowedOrigins = policy.allowedOrigins();
  const allowLocal = await isDevInstall();
  let activeUrl = '';
  let tabUrls = [];
  try {
    const [activeTabs, allTabs] = await Promise.all([
      chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []),
      chrome.tabs.query({}).catch(() => []),
    ]);
    activeUrl = activeTabs[0]?.url || '';
    tabUrls = allTabs.map((t) => t.url || '').filter(Boolean);
  } catch { /* 查不到标签页时只按 /api/me 探测 */ }

  const probed = await Promise.all(allowedOrigins.map(async (o) => [o, await probeLoggedIn(o)]));
  const loggedIn = [];
  const accounts = {};
  for (const [o, acct] of probed) {
    if (acct !== null) {
      loggedIn.push(o);
      if (acct) accounts[o] = acct;
    }
  }
  const picked = policy.pickDetectedOrigin({ activeUrl, tabUrls, loggedIn, allowed: allowedOrigins, fallback: policy.DEFAULT_ORIGIN });
  return { ...picked, loggedIn, accounts, allowedOrigins, allowLocal };
}

async function claim(rawOrigin, rawCode) {
  const allowLocal = await isDevInstall();
  const origin = policy.resolveOrigin(rawOrigin || policy.DEFAULT_ORIGIN, { allowLocal });
  if (!origin) throw err('CLOUD_PAIR', allowLocal ? '服务器地址不在受信任列表中（开发模式也允许 http://localhost）' : '不支持的服务器地址，请从受信任的服务器列表中选择');
  const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 8) throw err('CLOUD_PAIR', '配对码是 8 位字母和数字');
  const r = await post(origin, '/api/ext/pair/claim', { code });
  const pending = { origin, code, account: String(r.account || ''), expiresAt: r.expiresAt || Date.now() + 600000 };
  await chrome.storage.session.set({ [CLAIM]: pending });
  return pending;
}

async function confirmClaim(rawName) {
  const { [CLAIM]: c } = await chrome.storage.session.get(CLAIM);
  if (!c) throw err('CLOUD_PAIR', '没有待确认的配对，重新输入配对码');
  const old = await getCfg();
  const name = cleanDeviceName(rawName) || deviceName(old);
  const key = await newKey();
  const r = await post(c.origin, '/api/ext/pair/confirm', { code: c.code, publicKey: key.publicJwk, name });
  if (!r?.deviceId) throw err('CLOUD_PAIR', '服务器没有返回设备号');
  await keySet({ privateKey: key.privateKey, deviceId: r.deviceId, origin: c.origin });
  await setCfg({
    origin: c.origin, deviceId: r.deviceId, account: String(r.account || c.account), pairedAt: Date.now(), name,
    // 换绑时沿用之前允许的网站；第一次配对名单是空的，等任务申请、用户点允许
    sites: policy.cleanAllowList(old?.sites), auto: false, autoConfirm: false, paused: false,
  });
  await chrome.storage.session.remove(CLAIM);
  // 换了账号或服务器：旧的通知不是这个账号的。从现在起断线期间错过的才补发
  await chrome.storage.local.set({ [NOTICES]: [], [NOTICE_AT]: Date.now() });
  await log({ ev: 'paired', account: r.account || c.account, origin: c.origin });
  clearTimeout(retryTimer); retryTimer = null;
  retryDelay = 0;
  void connect();
  return getCfg();
}

// 解除配对：先告诉服务器作废这个设备，再把本机的密钥、任务、云端开的标签页全部清掉。
// 服务器那一步失败也照样清本机——用户点了「断开」，本机就不能再听那边的话。
async function unpair() {
  localMcp.clear();
  await localMcpStorage.remove();
  const cfg = await getCfg();
  if (ws?.readyState === 1) { try { ws.send(JSON.stringify({ type: 'unpair' })); } catch { /* 下面照样清 */ } }
  await sleep(200);
  disconnect();
  const { [TASKS]: tasks = {} } = await chrome.storage.local.get(TASKS);
  for (const t of Object.values(tasks)) await closeTaskTabs(t, { force: true });
  await watches.closeAllLiveTabs().catch(() => {});
  await keyDel().catch(() => {});
  await chrome.storage.local.remove([CFG, TASKS, NOTICES, NOTICE_AT, 'cloudWatches']);
  await chrome.storage.session.remove(SHARES).catch(() => {});
  deps?.setCloudLive([]);
  await setStatus('off');
  await log({ ev: 'unpaired', origin: cfg?.origin || '' });
}

// ---------- 连接 ----------

function disconnect() {
  localMcp.clear();
  clearInterval(pingTimer); pingTimer = null;
  clearTimeout(retryTimer); retryTimer = null;
  if (ws) { try { ws.onclose = null; ws.close(); } catch { /* 已经废了 */ } }
  ws = null;
}

function scheduleReconnect(minDelay = 0) {
  if (retryTimer) return;
  const grown = retryDelay ? Math.min(retryDelay * 2, 60000) : 1000;
  retryDelay = Math.max(grown, minDelay);
  retryTimer = setTimeout(() => { retryTimer = null; void connect(); }, retryDelay);
}

function socketUrl(origin) {
  const u = new URL(origin);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/api/ext/ws';
  u.search = '';
  u.hash = '';
  return u.href;
}

let sessionCheckInFlight = false;
let lastSessionCheckAt = 0;

function sessionBlockMessage(sess) {
  if (sess.state === 'logged_out') return '网页已登出：请重新登录后自动恢复连接';
  if (sess.state === 'account_mismatch') {
    return sess.current
      ? `网页已切换为账号「${sess.current}」：请切回原账号或解除配对后重新绑定`
      : '网页已切换为其他账号：请切回原账号或解除配对后重新绑定';
  }
  if (sess.state === 'disabled') return '当前账号已停用';
  return '';
}

async function checkWebSession(cfg) {
  if (!cfg?.origin) return { state: 'logged_out', current: '' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  try {
    const res = await fetch(`${cfg.origin}/api/me`, { credentials: 'include', cache: 'no-store', signal: ac.signal });
    if (res.status === 401 || res.status === 403) return { state: 'logged_out', current: '' };
    if (!res.ok) return { state: 'unreachable', current: '' };
    const data = await res.json().catch(() => null);
    const m = policy.matchWebSession(cfg.account, data?.user);
    return m.ok ? { state: 'ok', current: m.current } : { state: m.reason, current: m.current };
  } catch {
    return { state: 'unreachable', current: '' };
  } finally {
    clearTimeout(timer);
  }
}

async function syncWebSession({ force = false } = {}) {
  const now = Date.now();
  if (sessionCheckInFlight || (!force && now - lastSessionCheckAt < 1500)) return;
  const cfg = await getCfg();
  if (!cfg?.deviceId || cfg.paused) return;
  sessionCheckInFlight = true;
  lastSessionCheckAt = now;
  try {
    const sess = await checkWebSession(cfg);
    if (sess.state === 'logged_out' || sess.state === 'account_mismatch' || sess.state === 'disabled') {
      const msg = sessionBlockMessage(sess);
      const wasOpen = !!(ws && ws.readyState !== 3);
      if (wasOpen || retryTimer) disconnect();
      await setStatus('paused', msg, sess.state);
      if (wasOpen) await log({ ev: 'session_lost', msg });
      return;
    }
    if (sess.state === 'ok' && !connecting && !retryTimer && (!ws || ws.readyState === 3)) {
      retryDelay = 0;
      void connect({ skipSessionCheck: true });
    }
  } finally {
    sessionCheckInFlight = false;
  }
}

export async function connect({ skipSessionCheck = false } = {}) {
  // readyState 2 是 CLOSING。只挡 0 和 1 的话，旧连接还在关、新连接已经握上，
  // 代理会把叠在一起的升级请求回 503。
  if (connecting || retryTimer || (ws && ws.readyState !== 3)) return;
  const cfg = await getCfg();
  if (!cfg?.deviceId) return setStatus('off');
  if (cfg.paused) return setStatus('paused', '已暂停：云端命令一律不接');
  connecting = true;
  let sock;
  let opened = false;
  try {
    if (!skipSessionCheck) {
      const sess = await checkWebSession(cfg);
      if (sess.state === 'logged_out' || sess.state === 'account_mismatch' || sess.state === 'disabled') {
        await setStatus('paused', sessionBlockMessage(sess), sess.state);
        return;
      }
    }
    await setStatus('connecting');
    // 地址不合法时构造函数会抛，接住后重连。握手被拒（代理 503 等）不会抛：
    // Chrome 把 HTTP 状态写进自己的网络日志，脚本取消不了那一行。
    // 这种失败走下面的 onclose，并且把重试间隔拉到至少 15 秒，避免每秒一条。
    try { sock = new WebSocket(socketUrl(cfg.origin)); }
    catch { scheduleReconnect(); return; }
    ws = sock;
    welcomed = false;
    lastRx = Date.now();
    sock.onopen = () => { opened = true; };
    sock.onerror = (ev) => { ev?.preventDefault?.(); };
    sock.onmessage = (ev) => {
      void (async () => {
        try {
          lastRx = Date.now();
          let m;
          try { m = JSON.parse(ev.data); } catch { return; }
          if (!m || typeof m !== 'object') return;
          if (m.type === 'ping') { if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'pong' })); return; }
          if (m.type === 'pong') return;
          if (m.type === 'config_ok') { configAcks.get(m.id)?.('saved'); return; }
          if (m.type === 'shares') { await chrome.storage.session.set({ [SHARES]: policy.cleanShares(m.shares) }); return; }
          if (m.type === 'challenge') {
            try {
              const sig = await sign(helloText(cfg.origin, cfg.deviceId, String(m.nonce || '')));
              const mounted = await folders.names().catch(() => []);
              helloConfig = JSON.stringify(configMessage(cfg, mounted));
              // 名下的设备（目前只有同机的桌面）。签名只盖浏览器自己：桌面经这条已认证的连接中继，
              // 服务器能见到的桌面只有这个浏览器报上来的
              const child = await desktopChild();
              const { [NOTICE_AT]: noticeSince = 0 } = await chrome.storage.local.get(NOTICE_AT);
              sock.send(JSON.stringify({
                type: 'hello', v: 1, deviceId: cfg.deviceId, sig,
                version: chrome.runtime.getManifest().version, name: deviceName(cfg), ...identity(),
                localMcp: 1,
                voiceNotice: true,
                sites: policy.cleanAllowList(cfg.sites), auto: !!cfg.auto, autoConfirm: !!cfg.autoConfirm, eval: evalOn(cfg), shareOk: !!cfg.shareOk, grantOk: !!cfg.grantOk, grantDesk: !!cfg.grantDesk,
                folders: mounted,
                // 手里最后一条通知的时间：断线期间的由服务器补发（它只留最近一天的）
                noticeSince,
                // 带着哪些能力包：服务器据此告诉用户这个浏览器能做什么（比如 flow = 生图生视频）
                loads: Object.values(LOADS).map((l) => ({ name: l.name, title: l.title })),
                devices: child ? [{ ...child, parent: cfg.deviceId }] : [],
              }));
            } catch { try { sock.close(); } catch { /* 已经废了 */ } }
            return;
          }
          if (m.type === 'welcome') {
            retryDelay = 0;
            welcomed = true;
            voiceToken = String(m.voiceToken || '');
            // 握手途中用户改了设置（比如改名）：hello 带的是旧的，先补发，再报「已连接」
            const latest = await getCfg();
            if (latest) {
              const now = configMessage(latest, await folders.names().catch(() => []));
              if (JSON.stringify(now) !== helloConfig) send(now);
            }
            await setStatus('online', String(m.account || cfg.account || ''));
            // 哨兵：报上有哪些、补发没确认的事件（docs/TRIGGERS.md 11.3）
            void watches.onWelcome();
            return;
          }
          // 服务器说这个设备已经被作废（用户在网页上删了它）：本机跟着解除，不再重连
          if (m.type === 'revoked') { await unpair(); await setStatus('off', '这个浏览器已在网页上被移除'); return; }
          if (m.type === 'local_mcp') {
            if (!welcomed || ws !== sock) return;
            const active = await getCfg();
            if (!active || active.paused || active.deviceId !== cfg.deviceId || active.origin !== cfg.origin ||
                !active.origin.startsWith('https:') || ws !== sock) return;
            try {
              const data = await localMcp.execute(active, m.params || {});
              if (ws === sock) send({ type: 'res', id: m.id, ok: true, data });
              if (m.params?.op === 'call') {
                void log({ ev: 'mcp_call', job: String(m.params?.job?.id || ''), msg: `${m.params.service} · ${m.params.name}` });
              }
            } catch (e) {
              // Only the fixed reason code travels; upstream bodies stay local.
              const code = String(e?.code || 'internal');
              if (ws === sock) send({ type: 'res', id: m.id, ok: false, error: { code } });
              if (m.params?.op === 'call') {
                void log({ ev: 'mcp_failed', job: String(m.params?.job?.id || ''), msg: `${m.params.service} · ${m.params.name} · ${code}` });
              }
            }
            return;
          }
          if (m.type === 'cmd') { await handle(m); return; }
          if (/^watch_/.test(String(m.type)) || m.type === 'event_ack') { await watches.onWatchMessage(m); return; }
          // 服务器的「验证」：一来一回量延迟，什么都不开。老版本这里还会探平台登录，已经去掉。
          if (m.type === 'probe') { send({ type: 'res', id: m.id, ok: true, data: {} }); return; }
          if (m.type === 'mount_request') { await openMount(); return; }
          // 文档库的悬停提示：只回数字，不读文件内容，不开标签页
          if (m.type === 'folder_stats') {
            const data = await folders.countTop(m.folder).catch(() => ({ state: 'error' }));
            send({ type: 'res', id: m.id, ok: true, data });
            return;
          }
          if (m.type === 'notice') { await onNotices(m.items); return; }
          if (m.type === 'task_ack') { askWaits.get(m.id)?.ack(); return; }
          if (m.type === 'task_res') { askWaits.get(m.id)?.done(m); return; }
          if (m.type === 'job_end') { await endTask(String(m.jobId || ''), 'server'); }
        } catch { /* 一条消息处理失败不能变成未捕获异常 */ }
      })();
    };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      localMcp.clear();
      ws = null;
      welcomed = false;
      // 没等到确认就断了：名字已存在本机，下次 hello 会带上
      for (const finish of [...configAcks.values()]) finish('offline');
      for (const w of [...askWaits.values()]) w.lost();
      clearInterval(pingTimer); pingTimer = null;
      if (ev.code === 4401) { void setStatus('error', '服务器不认这个设备的签名，请重新配对'); return; }
      void setStatus('connecting');
      scheduleReconnect(opened ? 0 : 15000);
    };
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      try {
        if (sock.readyState !== 1) return;
        if (Date.now() - lastRx > DEAD_MS) { sock.close(); return; }
        sock.send(JSON.stringify({ type: 'ping' }));
      } catch { /* 发送时已经断开 */ }
    }, PING_MS);
  } catch {
    await setStatus('connecting');
    scheduleReconnect();
  } finally {
    connecting = false;
  }
}

// alarm 每 30 秒叫一次：配了对、没暂停、却没连着，就连
export async function ensureCloud() {
  const cfg = await getCfg();
  if (!cfg?.deviceId || cfg.paused) return;
  if (ws && ws.readyState === 1) {
    await syncWebSession({ force: true });
    return;
  }
  if (retryTimer || (ws && ws.readyState !== 3)) return;
  await connect();
}

// 服务器要先收到 hello，别的消息抢在前面它会以 4401 断开，所以 welcome 之前一律不发。
// 这期间改的设置由 welcome 那里补发。
const send = (m) => { try { if (welcomed && ws?.readyState === 1) ws.send(JSON.stringify(m)); } catch { /* 发送时已经断开 */ } };

const configMessage = (cfg, mounted) => ({ type: 'config', name: deviceName(cfg), sites: allowOf(cfg), auto: !!cfg.auto, autoConfirm: !!cfg.autoConfirm, eval: evalOn(cfg), shareOk: !!cfg.shareOk, grantOk: !!cfg.grantOk, grantDesk: !!cfg.grantDesk, folders: mounted });
// 「允许云端执行脚本」：没设过就是开（先有能力，再收紧）。用户在侧栏关掉才是关。
const evalOn = (cfg) => cfg?.allowEval !== false;

// 把名字发给服务器，等它写进库。结果：
// saved 服务器已写入；offline 没连上，连上时 hello 会带上；unconfirmed 发了但没等到确认（如服务器还是老版本）
const CONFIG_ACK_MS = 5000;
const configAcks = new Map();
async function pushName(cfg) {
  await ensureCloud();   // service worker 可能刚被叫醒，连接还没建
  if (!welcomed || ws?.readyState !== 1) return 'offline';
  const mounted = await folders.names().catch(() => []);
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish('unconfirmed'), CONFIG_ACK_MS);
    const finish = (result) => { clearTimeout(timer); configAcks.delete(id); resolve(result); };
    configAcks.set(id, finish);
    try { ws.send(JSON.stringify({ ...configMessage(cfg, mounted), id })); } catch { finish('offline'); }
  });
}

// ---------- 交给 maker ----------
//
// 这条通道上唯一一个反方向的请求：用户在扩展自己的窗口里写了一句话，让 maker 去办。
// 谁能调到这里、那句话从哪来，规矩在 ask-policy.js 和 ask.js；这里只管送出去、等回音。
// 服务器先回 task_ack（收到了），安排好再回 task_res。没有 ack 的是还不认识这条消息的老服务器。

const ASK_ACK_MS = 8000;
const ASK_MS = 6 * 60 * 1000;   // 安排一件事是一次模型调用，慢的时候要一两分钟
const askWaits = new Map();     // id → { ack, done, lost }

export async function startTask({ text, context, mode = 'serious' }) {
  const cfg = await getCfg();
  if (!cfg?.deviceId) throw err('CLOUD_UNPAIRED', '这个浏览器还没有和 maker 配对。点工具栏上的 vcorp-chrome，在侧栏里配对后再交办。');
  if (cfg.paused) throw err('CLOUD_PAUSED', '云端通道暂停着。在侧栏里恢复后再交办。');
  await ensureCloud();
  for (let i = 0; i < 60 && !(welcomed && ws?.readyState === 1); i++) await sleep(100);
  if (!welcomed || ws?.readyState !== 1) throw err('CLOUD_OFFLINE', '现在连不上 maker，稍后再试。');
  const id = crypto.randomUUID();
  const made = await new Promise((resolve, reject) => {
    let acked = false;
    const finish = (e, v) => {
      clearTimeout(ackTimer); clearTimeout(timer); askWaits.delete(id);
      if (e) reject(e); else resolve(v);
    };
    const ackTimer = setTimeout(() => { if (!acked) finish(err('CLOUD_OLD', 'maker 服务器还不支持从浏览器交办任务。')); }, ASK_ACK_MS);
    const timer = setTimeout(() => finish(err('CLOUD_TIMEOUT', '等了很久没有回音。到 maker 网页上看看任务有没有开始，没有再交办一次。')), ASK_MS);
    askWaits.set(id, {
      ack: () => { acked = true; },
      done: (m) => (m.ok ? finish(null, m) : finish(err('CLOUD_REFUSED', String(m.error || 'maker 没有接下这件事').slice(0, 400)))),
      lost: () => finish(err('CLOUD_OFFLINE', '和 maker 的连接断了，结果不明。到 maker 网页上看看任务有没有开始，没有再交办一次。')),
    });
    try { ws.send(JSON.stringify({ type: 'task', id, text, context, mode: mode === 'fast' ? 'fast' : 'serious' })); }
    catch { finish(err('CLOUD_OFFLINE', '现在连不上 maker，稍后再试。')); }
  });
  const title = String(made.title || '').replace(/[\x00-\x1f]/g, ' ').slice(0, 80);
  await log({ ev: 'asked', msg: title });
  return { title, url: taskUrl(cfg.origin, made.chain), origin: cfg.origin };
}

// 输入窗口要知道「交给谁」：配对的账号和服务器
export async function askTarget() {
  const cfg = await getCfg();
  return cfg?.deviceId ? { origin: cfg.origin, account: cfg.account || '', paused: !!cfg.paused } : null;
}

// ---------- 通知 ----------
//
// 一个地方看到所有和 maker 有关的事：服务器推来的（任务做完了、失败了、编排走到第几步、有事等你），
// 和本机要你点头的权限请求（新任务、追加的网站、文件夹、应用、桌面动作）。
// 都存进 NOTICES，侧栏「通知」一栏列出来；桌面弹不弹看用户的开关（权限请求一律弹——不弹任务就卡住）。
// 规矩（收窄、合并、点开去哪）在 cloud-policy.js。

let noteLock = Promise.resolve();
function noteSerial(fn) {
  const run = noteLock.then(fn, fn);
  noteLock = run.catch(() => {});
  return run;
}
const getNotices = async () => (await chrome.storage.local.get(NOTICES))[NOTICES] || [];
const editNotices = (fn) => noteSerial(async () => {
  const next = fn(await getNotices());
  if (next) await chrome.storage.local.set({ [NOTICES]: next });
}).catch(() => {});

const POPUP_MAX = 3;   // 重连时一口气补发很多条：只弹一条汇总，不刷屏

async function speakViaOffscreen(item) {
  if (!item?.text) return;
  try {
    const ok = await deps?.ensureOffscreen?.();
    if (!ok) return;
    await chrome.runtime.sendMessage({ __hcVoice: 'speak', ...item }).catch(() => {});
  } catch { /* 语音播报失败不影响桌面弹窗 */ }
}

async function onNotices(raw) {
  const items = policy.cleanNotices(raw);
  if (!items.length) return;
  const cfg = await getCfg();
  if (!cfg?.deviceId) return;
  let fresh = [];
  await noteSerial(async () => {
    const merged = policy.mergeNotices(await getNotices(), items);
    fresh = merged.fresh;
    const { [NOTICE_AT]: since = 0 } = await chrome.storage.local.get(NOTICE_AT);
    await chrome.storage.local.set({ [NOTICES]: merged.list, [NOTICE_AT]: Math.max(since, ...items.map((n) => n.at)) });
  });
  const spoken = fresh.filter((n) => n.speak?.text);
  if (spoken.length > POPUP_MAX) {
    const first = spoken[0].speak;
    void speakViaOffscreen({
      text: `离开期间有 ${spoken.length} 条新通知，请查看。`,
      preset: first.preset,
      voice: first.voice,
      instructions: first.instructions,
      origin: cfg.origin,
      voiceToken,
    });
  } else {
    for (const n of spoken) {
      void speakViaOffscreen({
        text: n.speak.text,
        preset: n.speak.preset,
        voice: n.speak.voice,
        instructions: n.speak.instructions,
        origin: cfg.origin,
        voiceToken,
      });
    }
  }
  const show = fresh.filter((n) => policy.popupWanted(n.kind, cfg));
  if (show.length > POPUP_MAX) {
    chrome.notifications?.create('hc-notes', {
      type: 'basic', iconUrl: 'icons/icon128.png', priority: 1,
      title: `${policy.hostOf(cfg.origin)}：离开期间有 ${show.length} 条新通知`,
      message: show.slice(0, 4).map((n) => `${n.head}${n.text ? ` ${n.text}` : ''}`).join('\n'),
    }, () => void chrome.runtime.lastError);
    return;
  }
  for (const n of show) {
    chrome.notifications?.create(`hc-note:${n.id}`, {
      type: 'basic', iconUrl: 'icons/icon128.png',
      // 等你处理的留在屏幕上，别的自己消失
      priority: n.kind === 'needs' ? 2 : n.kind === 'progress' ? 0 : 1, requireInteraction: n.kind === 'needs',
      title: n.head, message: n.text || policy.hostOf(cfg.origin), contextMessage: policy.hostOf(cfg.origin),
    }, () => void chrome.runtime.lastError);
  }
}

// 权限请求：桌面通知照旧弹（带「允许/拒绝」按钮），同时记进通知列表
function raise(id, opts, done) {
  chrome.notifications?.create(id, opts, done);
  void editNotices((list) => policy.mergeNotices(list, [{ id, at: Date.now(), kind: 'needs', head: String(opts.title || '').slice(0, 80), text: String(opts.message || '').replace(/\s+/g, ' ').slice(0, 300), local: true }]).list);
}
// 处理完了（点了头、拒绝了、超时了、任务结束了）：桌面通知收掉，列表里那条算已读
function settle(id) {
  chrome.notifications?.clear(id, () => void chrome.runtime.lastError);
  void editNotices((list) => (list.some((n) => n.id === id && !n.read) ? list.map((n) => (n.id === id ? { ...n, read: true } : n)) : null));
}

// 点开一条：标成已读，去它的页面。地址是这里拿任务号拼的，不用服务器给的。
async function openNotice(id) {
  const cfg = await getCfg();
  const n = (await getNotices()).find((x) => x.id === id);
  chrome.notifications?.clear(`hc-note:${id}`, () => void chrome.runtime.lastError);
  if (!n) return;
  await editNotices((list) => list.map((x) => (x.id === id ? { ...x, read: true } : x)));
  const url = policy.noticeUrl(cfg?.origin, n);
  if (url) await openTab(url);
}

// 用户自己点的，所以开到前台
async function openTab(url) {
  try {
    const tab = await chrome.tabs.create({ url, active: true });
    if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } catch { /* 没有窗口可开 */ }
}

// ---------- 任务 ----------

const getTasks = async () => (await chrome.storage.local.get(TASKS))[TASKS] || {};
const setTasks = (t) => chrome.storage.local.set({ [TASKS]: t });
const sidOf = (jobId) => `cloud-${jobId}`;
// 带大写字母，identity.js 才会原样当显示名用（不然会被当 slug 机械美化）。
// sid 里没有冒号，页面标记上的短码就是任务号末 6 位，用户能和网页上的任务对上
const labelOf = (origin) => `Cloud · ${policy.hostOf(origin)}`;

async function pushLive() {
  const tasks = await getTasks();
  deps?.setCloudLive(Object.values(tasks).filter((t) => t.state === 'approved').map((t) => sidOf(t.jobId)));
}

const allowOf = (cfg) => policy.cleanAllowList(cfg?.sites);
// 授权任务（组织成员借用这个浏览器）只用它自己批准过的网站，用不上用户的允许名单。
const hostsOf = (t, cfg) => policy.taskHosts(t, t?.grant ? [] : allowOf(cfg));
// 任务表的格式版本。老版本按平台建的任务没有它，启动时清掉，下一条命令重新问。
const TASK_V = 2;

// 新任务由用户点头，或由用户打开的自动允许直接放行（含信封上一开始的网站）。
// 任务开始之后再申请的网站，自动允许管不到；本地文件夹见 requestFolders。服务器只能申请。
// reason：第一次申请站点时 agent 写的用途，放进批准框里给用户看。
async function taskFor(job, cfg, reason = '', { allowEmpty = false } = {}) {
  const jobId = String(job?.id || '');
  if (!/^[\w-]{1,64}$/.test(jobId)) throw err('CLOUD_DENIED', '命令缺少有效的任务号');
  const title = String(job?.title || '').slice(0, 80);
  let freshAuto = false;
  const grant = policy.grantOf(job);
  // 授权任务：开关关着就一律不接，不弹窗
  if (grant && !cfg.grantOk) throw err('GRANT_OFF', '这个浏览器的主人没有打开「允许组织成员控制这个浏览器」。不要重试，用别的浏览器做。');

  const t = await serial(async () => {
    const tasks = await getTasks();
    let task = tasks[jobId];
    if (task?.state === 'approved' && Date.now() - task.lastAt > policy.TASK_IDLE_MS) task = null;   // 闲置太久，重新问
    // 同一个任务号，一会儿是授权任务一会儿不是：不认
    if (task && task.v === TASK_V && !!task.grant !== !!grant) return { state: 'mismatch' };
    if (task && task.v === TASK_V) return task;
    // 组织成员的任务：网站一个个问，「自动允许新任务」管不到，只看「组织成员的任务自动批准」；用户的允许名单也不算数
    if (grant) {
      const { sites } = policy.cleanSites(job?.sites);
      if (!sites.length && !allowEmpty) return { state: 'nosites' };
      const opening = policy.initialTask({ sites, covered: [], auto: !!cfg.grantAuto });
      freshAuto = !!cfg.grantAuto && opening.state === 'approved' && sites.length > 0;
      task = {
        v: TASK_V, jobId, title, sites: opening.sites, use: [], ask: opening.ask, refused: [], purpose: reason, grant,
        folders: [], folderRefused: [], folderAsk: [], folderBytes: 0,
        tabs: [], cur: null, count: 0, state: opening.state, createdAt: Date.now(), lastAt: Date.now(),
      };
      tasks[jobId] = task;
      await setTasks(tasks);
      return task;
    }
    // 替组织成员生成：只认共享的网站；放不放行只看「允许替组织成员生成」，和自动允许新任务无关
    const share = policy.shareOf(job);
    if (share) {
      const ok = !!cfg.shareOk;
      task = {
        v: TASK_V, jobId, title, sites: [share.site], use: [], ask: [], refused: [], purpose: '', share,
        folders: [], folderRefused: [], folderAsk: [], folderBytes: 0,
        tabs: [], cur: null, count: 0, state: ok ? 'approved' : 'pending', createdAt: Date.now(), lastAt: Date.now(),
      };
      freshAuto = ok;
      tasks[jobId] = task;
      await setTasks(tasks);
      return task;
    }
    const { sites } = policy.cleanSites(job?.sites);
    // 只读本地文件夹的任务可以还没有网站。文件夹在 requestFolders 里另算。
    if (!sites.length && !allowEmpty) return { state: 'nosites' };
    const opening = policy.initialTask({ sites, covered: allowOf(cfg), auto: !!cfg.auto });
    freshAuto = !!cfg.auto && opening.state === 'approved' && sites.length > 0;
    task = {
      v: TASK_V, jobId, title, sites: opening.sites, use: opening.use, ask: opening.ask, refused: [], purpose: reason,
      folders: [], folderRefused: [], folderAsk: [], folderBytes: 0,
      tabs: [], cur: null, count: 0, state: opening.state, createdAt: Date.now(), lastAt: Date.now(),
    };
    tasks[jobId] = task;
    await setTasks(tasks);
    return task;
  });

  if (freshAuto) {
    await log({ ev: 'approved', job: jobId, msg: t.share ? `替 ${t.share.for} 生成，自动放行` : t.grant ? `${t.grant.for} 的任务，自动放行` : '自动放行' });
    await pushLive();
  }
  if (t.state === 'mismatch') throw err('CLOUD_DENIED', '任务的来历和之前不一致');
  if (t.state === 'nosites') throw err('NO_SITES', '先用 sites 申请要访问的网站（如 sites {"add":["zhipin.com"],"reason":"找兼职"}），或用 folders 申请本地文件夹、apps 申请桌面应用。用户批准后才能继续。');
  if (t.state === 'denied') throw err('CLOUD_DENIED', '用户拒绝了这个任务。不要重试。');
  if (t.state === 'approved') return t;

  // 这条任务还挂着。开关若已经打开（包括刚打开、存储里已经是开的），按允许处理，不再弹窗。
  const live = await getCfg();
  if (t.share ? (cfg.shareOk || live?.shareOk) : t.grant ? (live?.grantOk && live?.grantAuto) : (cfg.auto || live?.auto)) {
    await decide(jobId, true, { auto: true });
    const granted = (await getTasks())[jobId];
    if (granted?.state === 'approved') return granted;
  }
  const now = (await getTasks())[jobId];
  if (!now) throw err('CLOUD_DENIED', '这个任务已经结束');
  if (now.state === 'denied') throw err('CLOUD_DENIED', '用户拒绝了这个任务。不要重试。');
  if (now.state === 'approved') return now;

  // 等用户点头。通知是把人叫回来的唯一办法；侧栏里同样有一张卡片
  notifyPending(now, live || cfg);
  const allow = await waitFor(jobId);
  if (allow === null) throw err('CLOUD_TIMEOUT', '用户 5 分钟内没有批准这个任务。告诉用户打开浏览器扩展侧栏批准后再继续。');
  if (!allow) throw err('CLOUD_DENIED', '用户拒绝了这个任务。不要重试。');
  return (await getTasks())[jobId];
}

// 用户的决定：true 允许、false 拒绝、null 5 分钟没理
function waitFor(key) {
  return new Promise((resolve) => {
    const set = waiters.get(key) || new Set();
    const fn = (v) => { clearTimeout(timer); set.delete(fn); resolve(v); };
    const timer = setTimeout(() => fn(null), APPROVE_MS);
    set.add(fn);
    waiters.set(key, set);
  });
}

function notifyPending(t, cfg) {
  const names = [...(t.ask || []), ...(t.use || [])].join('、');
  raise(`hc-cloud:${t.jobId}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, requireInteraction: true,
    title: t.grant ? `组织成员 ${t.grant.for} 请求在你的浏览器里操作这些网站` : `${policy.hostOf(cfg.origin)} 请求在你的浏览器里操作这些网站`,
    message: `${t.title ? `「${t.title}」` : '一个任务'} → ${names}${t.purpose ? `\n用途：${t.purpose}` : ''}`,
    buttons: [{ title: '允许' }, { title: '拒绝' }],
  }, () => void chrome.runtime.lastError);
}

// 进行中的任务又要新站点：单独问一次，只问这几个。
function notifySites(t, cfg) {
  raise(`hc-cloud-sites:${t.jobId}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, requireInteraction: true,
    title: t.grant ? `${t.grant.for} 的任务还想访问新的网站` : `${policy.hostOf(cfg.origin)} 的任务还想访问新的网站`,
    message: `${t.title ? `「${t.title}」` : '任务'} → ${(t.ask || []).join('、')}${t.askWhy ? `\n用途：${t.askWhy}` : ''}`,
    buttons: [{ title: '允许' }, { title: '拒绝' }],
  }, () => void chrome.runtime.lastError);
}

// 任务申请网站。允许名单已经盖住的不再问；用户拒绝过的同一任务不再问。
// 「自动允许」管不到这里。用户点了允许，这些网站也进允许名单。
// 本任务新批的网站超过 SITES_MAX 的部分这次不询问。
async function requestSites(task, p, cfg) {
  const split = policy.sitesToAsk(p.add, {
    covered: task.grant ? [] : allowOf((await getCfg()) || cfg),
    sites: task.sites || [],
    refused: task.refused || [],
  });
  if (split.ask.length) {
    const t = await updateTask(task.jobId, (x) => {
      if (!Array.isArray(x.sites)) x.sites = [];
      if (!Array.isArray(x.refused)) x.refused = [];
      x.ask = split.ask;
      x.askWhy = p.reason;
    });
    if (!t) throw err('CLOUD_DENIED', '这个任务已经结束');
    notifySites(t, cfg);
    const allow = await waitFor(`sites:${task.jobId}`);
    await updateTask(task.jobId, (x) => {
      if (!Array.isArray(x.sites)) x.sites = [];
      if (!Array.isArray(x.refused)) x.refused = [];
      if (allow) for (const h of split.ask) if (!x.sites.includes(h)) x.sites.push(h);
      else if (allow === false) for (const h of split.ask) if (!x.refused.includes(h)) x.refused.push(h);
      x.ask = [];
      x.askWhy = '';
    });
    settle(`hc-cloud-sites:${task.jobId}`);
    if (allow && !task.grant) await allowSites(split.ask);
    await log({ ev: allow ? 'sites_on' : allow === false ? 'sites_off' : 'sites_timeout', job: task.jobId, msg: split.ask.join(',') });
  }
  const now = (await getTasks())[task.jobId] || task;
  const allowList = now.grant ? [] : allowOf(await getCfg());
  const sites = now.sites || [];
  const refused = now.refused || [];
  const lines = [`允许访问：${policy.taskHosts(now, allowList).join('、') || '（无）'}`];
  if (split.covered.length) lines.push(`已在允许名单里：${split.covered.join('、')}`);
  const no = p.add.filter((h) => refused.includes(h) && !split.covered.includes(h));
  const later = split.ask.filter((h) => !sites.includes(h) && !refused.includes(h));
  if (no.length) lines.push(`用户不同意：${no.join('、')}。不要再申请，换别的办法或在报告里说明。`);
  if (later.length) lines.push(`用户 5 分钟内没有回应：${later.join('、')}。可以稍后再申请一次。`);
  if (split.overflow.length) lines.push(`超出本任务额外网站上限（最多 ${policy.SITES_MAX} 个），这次没有询问：${split.overflow.join('、')}`);
  if (p.bad.length) lines.push(`不是可以申请的网站（要写域名，如 zhipin.com）：${p.bad.join('、')}`);
  return { text: lines.join('\n'), sites };
}

function notifyFolders(t, cfg) {
  raise(`hc-cloud-folders:${t.jobId}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, requireInteraction: true,
    title: t.grant ? `组织成员 ${t.grant.for} 的任务想使用你的本地文件夹` : `${policy.hostOf(cfg.origin)} 的任务想读取你的本地文件夹`,
    message: `${t.title ? `「${t.title}」` : '任务'} → ${(t.folderAsk || []).join('、')}${t.folderAskWhy ? `\n用途：${t.folderAskWhy}` : ''}`,
    buttons: [{ title: '允许' }, { title: '拒绝' }],
  }, () => void chrome.runtime.lastError);
}

// 挂上的文件夹是用户分享出来的资料：「自动允许新任务」（授权任务看「组织成员的任务自动批准」）
// 打开时直接放行，没打开才弹窗问。没挂载的名字不弹窗，直接告诉 agent。
async function requestFolders(task, p, cfg) {
  const mounted = await folders.names().catch(() => []);
  const have = new Set(mounted.map((f) => f.name));
  const known = p.use.filter((name) => have.has(name));
  const unknown = p.use.filter((name) => !have.has(name));
  const split = policy.foldersToAsk(known, { granted: task.folders || [], refused: task.folderRefused || [], auto: task.grant ? !!cfg.grantAuto : !!cfg.auto });
  if (split.grant.length) {
    const t = await updateTask(task.jobId, (x) => {
      if (!Array.isArray(x.folders)) x.folders = [];
      for (const name of split.grant) if (!x.folders.includes(name) && x.folders.length < policy.FS_FOLDERS_MAX) x.folders.push(name);
    });
    if (!t) throw err('CLOUD_DENIED', '这个任务已经结束');
    await log({ ev: 'folders_auto', job: task.jobId, msg: split.grant.join(',') });
  }
  if (split.ask.length) {
    const t = await updateTask(task.jobId, (x) => {
      if (!Array.isArray(x.folders)) x.folders = [];
      if (!Array.isArray(x.folderRefused)) x.folderRefused = [];
      x.folderAsk = split.ask;
      x.folderAskWhy = p.reason;
    });
    if (!t) throw err('CLOUD_DENIED', '这个任务已经结束');
    notifyFolders(t, cfg);
    const allow = await waitFor(`folders:${task.jobId}`);
    await updateTask(task.jobId, (x) => {
      if (!Array.isArray(x.folders)) x.folders = [];
      if (!Array.isArray(x.folderRefused)) x.folderRefused = [];
      if (allow) for (const name of split.ask) if (!x.folders.includes(name) && x.folders.length < policy.FS_FOLDERS_MAX) x.folders.push(name);
      else if (allow === false) for (const name of split.ask) if (!x.folderRefused.includes(name)) x.folderRefused.push(name);
      x.folderAsk = [];
      x.folderAskWhy = '';
    });
    settle(`hc-cloud-folders:${task.jobId}`);
    await log({ ev: allow ? 'folders_on' : allow === false ? 'folders_off' : 'folders_timeout', job: task.jobId, msg: split.ask.join(',') });
  }
  const now = (await getTasks())[task.jobId] || task;
  const granted = now.folders || [];
  const refused = now.folderRefused || [];
  const lines = [`已挂载：${mounted.map((f) => f.name).join('、') || '（无）'}`];
  lines.push(`本任务可以读：${granted.join('、') || '（无）'}`);
  const writable = mounted.filter((f) => f.write && granted.includes(f.name)).map((f) => f.name);
  if (granted.length) lines.push(`其中可以写入（fs_write）：${writable.join('、') || '（无，都是只读挂载）'}`);
  const no = known.filter((name) => refused.includes(name));
  const later = split.ask.filter((name) => !granted.includes(name) && !refused.includes(name));
  if (no.length) lines.push(`用户不同意：${no.join('、')}。不要再申请。`);
  if (later.length) lines.push(`用户 5 分钟内没有回应：${later.join('、')}。可以稍后再申请一次。`);
  if (unknown.length) lines.push(`这个浏览器没有挂载：${unknown.join('、')}。请用户在网页上点「挂载本地文件夹」。`);
  if (p.bad.length) lines.push(`不是合法的文件夹名：${p.bad.join('、')}`);
  return { text: lines.join('\n'), folders: granted, audit: `folders ${p.use.join(',') || '(list)'}` };
}

function decideFolders(jobId, allow) {
  settle(`hc-cloud-folders:${jobId}`);
  for (const fn of waiters.get(`folders:${jobId}`) || []) fn(!!allow);
}

async function notifyLocked(entry, message = `「${entry.name}」的读取权限失效了。点这里打开窗口，再点「恢复访问」。`) {
  raise(`hc-folder:${entry.id}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, requireInteraction: true,
    title: '本地文件夹需要重新允许',
    message,
  }, () => void chrome.runtime.lastError);
  await openMount(entry.id).catch(() => {});
}

async function fsCmd(cmd, p, task) {
  const granted = task.folders || [];
  if (!granted.includes(p.folder)) {
    throw err('CLOUD_DENIED', `本任务还不能读「${p.folder}」。先用 folders 申请，用户点头之后再读。`);
  }
  const entry = await folders.getByName(p.folder);
  if (!entry?.handle) throw err('CLOUD_DENIED', `这个浏览器上没有「${p.folder}」。请用户在网页上重新挂载。`);
  try {
    if (cmd === 'fs_list') return await folders.listTree(entry.handle, { path: p.path, depth: p.depth, glob: p.glob, folder: p.folder });
    if (cmd === 'fs_write') return await fsWrite(entry, p);
    const file = await folders.readFile(entry.handle, p.path);
    let reserved = false;
    const held = await updateTask(task.jobId, (x) => {
      const used = x.folderBytes || 0;
      if (used + file.size > policy.FS_TASK_MAX) return;
      x.folderBytes = used + file.size;
      reserved = true;
    });
    if (!held) throw err('CLOUD_DENIED', '这个任务已经结束');
    if (!reserved) throw err('CLOUD_DENIED', '这个任务读取本地文件已到 256MB 上限');
    try {
      const up = await folders.uploadFile(file, p.upload.url);
      return { text: `已读取 ${p.folder}/${p.path}（${up.bytes} 字节），可以拉取了。`, bytes: up.bytes, name: up.name, audit: `read ${p.folder}/${p.path} ${up.bytes}` };
    } catch (e) {
      await updateTask(task.jobId, (x) => { x.folderBytes = Math.max(0, (x.folderBytes || 0) - file.size); });
      throw e;
    }
  } catch (e) {
    if (e.code === 'FOLDER_LOCKED') {
      await notifyLocked(entry);
      throw err('FOLDER_LOCKED', `文件夹「${entry.name}」需要你重新允许一次。已打开窗口，点「恢复访问」后再试。`);
    }
    if (e.code === 'FOLDER_READONLY') {
      await notifyLocked(entry, `有任务想把文件存进「${entry.name}」，它是只读挂载的。点这里打开窗口，点「允许写入」。`);
      throw err('FOLDER_READONLY', `「${entry.name}」是只读挂载的。已请用户在扩展里点「允许写入」；用户点了之后再试一次，没点就把文件留在 output/ 并在交付里说明。`);
    }
    throw e;
  }
}

// ---------- 取媒体字节（media_pull） ----------
//
// 用户浏览器带着自己的身份取一段视频/音频/切片，原样 PUT 到配对服务器的一次性地址，
// 沙箱从那里取走、拼接、转码。和 fetch 的区别都在 cloud-policy.js：只 GET、只在本任务
// 允许的网站上、响应必须是媒体（mediaBody），不是就整段丢掉。
//
// Cookie：请求从这个 service worker 发出，credentials:'include' 让 Chrome 自己把那个网站的
// Cookie 附上（扩展对它有 host 权限，Chrome 按第一方对待）。扩展不读 Cookie，结果里
// 也不放任何响应头，只有状态码、类型、Content-Range 和字节数。
//
// Referer：service worker 的 fetch 设不了，很多 CDN 又靠它防盗链。用一条只匹配本扩展、
// 只匹配非标签页请求、只匹配目标域名的临时会话规则补上，取完就删。
let pullRuleSeq = 0;
async function withReferer(url, referer, fn) {
  const dnr = chrome.declarativeNetRequest;
  if (!referer || !dnr?.updateSessionRules) return fn();
  const id = 700000 + (pullRuleSeq++ % 100000);
  await dnr.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{
      id, priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: referer }] },
      condition: {
        requestDomains: [new URL(url).hostname],
        initiatorDomains: [chrome.runtime.id],
        tabIds: [chrome.tabs.TAB_ID_NONE],
        resourceTypes: ['xmlhttprequest', 'other', 'media'],
      },
    }],
  });
  try { return await fn(); } finally { await dnr.updateSessionRules({ removeRuleIds: [id] }).catch(() => {}); }
}

async function mediaPull(p, task, hosts) {
  if ((task.pullBytes || 0) >= policy.PULL_TASK_MAX) {
    throw err('CLOUD_DENIED', `这个任务取媒体已到 ${policy.PULL_TASK_MAX / 1024 ** 3}GB 上限`);
  }
  const ctl = new AbortController();
  let why = '';
  const stop = (reason) => { why = reason; ctl.abort(); };
  let stall = setTimeout(() => stop('stall'), policy.MEDIA_STALL_MS);
  const timer = setTimeout(() => stop('cap'), policy.PULL_FETCH_MS);
  const bump = () => { clearTimeout(stall); stall = setTimeout(() => stop('stall'), policy.MEDIA_STALL_MS); };
  const want = p.range ? p.range[1] - p.range[0] + 1 : policy.PULL_CHUNK_MAX;
  try {
    let res;
    try {
      res = await withReferer(p.url, p.referer, () => fetch(p.url, {
        method: 'GET', credentials: 'include', cache: 'no-store', redirect: 'follow', signal: ctl.signal,
        headers: p.range ? { range: `bytes=${p.range[0]}-${p.range[1]}` } : {},
      }));
    } catch (e) {
      throw err('MEDIA_FAILED', ctl.signal.aborted
        ? (why === 'stall' ? `连续 ${policy.MEDIA_STALL_MS / 1000} 秒没有收到数据，放弃` : `${policy.PULL_FETCH_MS / 60000} 分钟没取完，放弃`)
        : `取不到：${e.message || e}`);
    }
    bump();
    // 重定向到名单外的地址：Chrome 已经跟过去了，但那边的响应一个字节都不出门
    if (!policy.pullSourceAllowed(res.url, hosts)) {
      ctl.abort();
      throw err('CLOUD_DENIED', `地址跳到了本任务允许范围以外（${policy.hostOf(res.url)}）。真要用那个域名，先 sites 申请`);
    }
    if (res.status !== 200 && res.status !== 206) {
      ctl.abort();
      throw err('MEDIA_HTTP', `HTTP ${res.status}（403 多半是 Referer 不对、地址过期或要登录；416 是 Range 超出文件长度）`);
    }
    const type = res.headers.get('content-type') || '';
    const contentRange = res.headers.get('content-range') || '';
    const length = Number(res.headers.get('content-length')) || null;
    // 文件比一段大、又没要 Range：不取，告诉沙箱总长让它分段
    if (!p.range && res.status === 200 && length && length > policy.PULL_CHUNK_MAX) {
      ctl.abort();
      throw err('MEDIA_TOO_BIG', `文件有 ${length} 字节，一次最多 ${policy.PULL_CHUNK_MAX}。用 range 分段取`);
    }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0, checked = null, rangeIgnored = false;
    for (;;) {
      let step;
      try { step = await reader.read(); } catch (e) {
        if (ctl.signal.aborted) {
          throw err('MEDIA_FAILED', why === 'stall'
            ? `连续 ${policy.MEDIA_STALL_MS / 1000} 秒没有收到数据（已取 ${got} 字节），放弃`
            : `${policy.PULL_FETCH_MS / 60000} 分钟没取完（已取 ${got} 字节），放弃`);
        }
        throw err('MEDIA_FAILED', `读取中断：${e.message || e}`);
      }
      const { done, value } = step;
      if (done) break;
      bump();
      chunks.push(value);
      got += value.byteLength;
      if (!checked && got >= 1024) {
        checked = policy.mediaBody(type, concatHead(chunks));
        if (!checked.ok) { ctl.abort(); throw err('NOT_MEDIA', `${checked.why}，已丢弃。media_pull 只取视频、音频、切片和清单`); }
      }
      if (got >= want && (got > want || res.status === 200)) {
        ctl.abort();
        if (!p.range) throw err('MEDIA_TOO_BIG', `一次最多 ${policy.PULL_CHUNK_MAX} 字节，用 range 分段取`);
        // 服务器没理 Range、从头整份给（200）：从 0 开始的段截到要的长度就是对的，别的段不行
        if (res.status === 200 && p.range[0] !== 0) throw err('MEDIA_NO_RANGE', '这个地址不支持 Range，只能从头取');
        rangeIgnored = res.status === 200;
        chunks[chunks.length - 1] = value.subarray(0, value.byteLength - (got - want));
        got = want;
        break;
      }
    }
    if (!checked) {
      checked = policy.mediaBody(type, concatHead(chunks));
      if (!checked.ok) throw err('NOT_MEDIA', `${checked.why}，已丢弃。media_pull 只取视频、音频、切片和清单`);
    }
    let reserved = false;
    const held = await updateTask(task.jobId, (x) => {
      const used = x.pullBytes || 0;
      if (used + got > policy.PULL_TASK_MAX) return;
      x.pullBytes = used + got;
      reserved = true;
    });
    if (!held) throw err('CLOUD_DENIED', '这个任务已经结束');
    if (!reserved) throw err('CLOUD_DENIED', `这个任务取媒体已到 ${policy.PULL_TASK_MAX / 1024 ** 3}GB 上限`);
    try {
      await folders.uploadFile(new File(chunks, 'media.bin'), p.upload.url);
    } catch (e) {
      await updateTask(task.jobId, (x) => { x.pullBytes = Math.max(0, (x.pullBytes || 0) - got); });
      throw e;
    }
    const total = /\/(\d+)\s*$/.exec(contentRange)?.[1];
    return {
      text: `已取 ${got} 字节（${checked.kind}${contentRange ? `，${contentRange}` : ''}），可以拉取了。`,
      status: res.status, bytes: got, type: type.slice(0, 100), kind: checked.kind,
      ...(contentRange ? { contentRange } : {}),
      ...(total ? { total: Number(total) } : res.status === 200 && length ? { total: length } : {}),
      ...(rangeIgnored ? { rangeIgnored: true } : {}),
      ...(res.url !== p.url ? { finalUrl: res.url } : {}),
      audit: `pull ${policy.hostOf(p.url)} ${got}`,
    };
  } finally { clearTimeout(stall); clearTimeout(timer); }
}

async function binaryOut(bytes, type, p, task, data) {
  if (!p.upload?.url) throw err('CLOUD_DENIED', `${p.name}.${p.action} 交出了字节，但命令没带 pull 槽：发 call 时带 "pull":true`);
  const checked = policy.mediaBody(type, bytes.subarray(0, 1024));
  if (!checked.ok) throw err('NOT_MEDIA', `${checked.why}，已丢弃。小脑只能交出音视频字节`);
  const got = bytes.byteLength;
  let reserved = false;
  const held = await updateTask(task.jobId, (x) => {
    const used = x.pullBytes || 0;
    if (used + got > policy.PULL_TASK_MAX) return;
    x.pullBytes = used + got;
    reserved = true;
  });
  if (!held) throw err('CLOUD_DENIED', '这个任务已经结束');
  if (!reserved) throw err('CLOUD_DENIED', `这个任务取媒体已到 ${policy.PULL_TASK_MAX / 1024 ** 3}GB 上限`);
  try {
    await folders.uploadFile(new File([bytes], 'media.bin'), p.upload.url);
  } catch (e) {
    await updateTask(task.jobId, (x) => { x.pullBytes = Math.max(0, (x.pullBytes || 0) - got); });
    throw e;
  }
  return { pulled: got, audit: `${p.name}.${p.action} ${got}` };
}

function concatHead(chunks) {
  const out = new Uint8Array(1024);
  let n = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, 1024 - n);
    out.set(c.subarray(0, take), n);
    n += take;
    if (n >= 1024) break;
  }
  return out.subarray(0, n);
}

// 从配对服务器的素材地址取字节，流式写进文件夹。不经内存整份缓冲，2GB 的视频也一样。
async function fsWrite(entry, p) {
  const { url, size } = p.media;
  const ctl = new AbortController();
  const t0 = Date.now();
  let got = 0, why = '';
  const stop = (reason) => { why = reason; ctl.abort(); };
  // 慢不要紧，停住才放弃：每来一块数据就重新计时
  let stall = setTimeout(() => stop('stall'), policy.MEDIA_STALL_MS);
  const cap = setTimeout(() => stop('cap'), policy.MEDIA_WRITE_MAX_MS);
  const tick = new TransformStream({
    transform(chunk, c) {
      got += chunk.byteLength;
      clearTimeout(stall);
      if (got < size) stall = setTimeout(() => stop('stall'), policy.MEDIA_STALL_MS);
      c.enqueue(chunk);
    },
  });
  const slow = () => {
    const secs = Math.round((Date.now() - t0) / 1000);
    const kbs = Math.round(got / 1024 / Math.max(1, secs));
    const head = why === 'cap' ? `${secs} 秒只取到` : `素材连续 ${policy.MEDIA_STALL_MS / 1000} 秒没有数据，已取到`;
    return err('UPLOAD_SLOW', `${head} ${got} / ${size} 字节（约 ${kbs}KB/s），文件没写进去。用户到服务器的线路太慢；不要反复重试，把文件留在 output/ 并在交付里说明。`);
  };
  try {
    let res;
    try {
      res = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: ctl.signal });
    } catch (e) {
      if (ctl.signal.aborted) throw slow();
      throw err('MEDIA_FAILED', `取素材失败：${e.message || e}`);
    }
    if (!res.ok || !res.body) throw err('MEDIA_FAILED', `取素材失败：HTTP ${res.status}（素材 2 小时后过期，重新上传一次）`);
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > 0 && len !== size) { ctl.abort(); throw err('MEDIA_FAILED', `素材大小 ${len} 和声明的 ${size} 不一致`); }
    const out = await folders.writeFile(entry, p.path, res.body.pipeThrough(tick), { size, overwrite: p.overwrite });
    const verb = out.replaced ? '替换了' : '写入了';
    return { text: `已${verb} ${p.folder}/${p.path}（${out.bytes} 字节）。`, bytes: out.bytes, replaced: out.replaced, audit: `write ${p.folder}/${p.path} ${out.bytes}` };
  } catch (e) {
    if (why && e?.code !== 'MEDIA_FAILED') throw slow();
    throw e;
  } finally { clearTimeout(stall); clearTimeout(cap); }
}

async function openMount(folderId = '') {
  const url = chrome.runtime.getURL('mount.html') + (folderId ? `?id=${encodeURIComponent(folderId)}` : '');
  if (mountWin != null) {
    const existing = await chrome.windows.get(mountWin).catch(() => null);
    if (existing) {
      await chrome.windows.update(mountWin, { focused: true, drawAttention: true }).catch(() => {});
      const [tab] = await chrome.tabs.query({ windowId: mountWin });
      if (tab) await chrome.tabs.update(tab.id, { url }).catch(() => {});
      return;
    }
    mountWin = null;
  }
  const created = await chrome.windows.create({ url, type: 'popup', width: 440, height: 560, focused: true });
  mountWin = created?.id ?? null;
}

async function reportFolders() {
  const mounted = await folders.names().catch(() => []);
  const cfg = await getCfg();
  if (cfg && ws?.readyState === 1) send({ type: 'config', sites: allowOf(cfg), auto: !!cfg.auto, autoConfirm: !!cfg.autoConfirm, eval: evalOn(cfg), shareOk: !!cfg.shareOk, grantOk: !!cfg.grantOk, grantDesk: !!cfg.grantDesk, folders: mounted });
  await chrome.storage.session.set({ folderTick: Date.now() }).catch(() => {});
}

function decideSites(jobId, allow) {
  settle(`hc-cloud-sites:${jobId}`);
  for (const fn of waiters.get(`sites:${jobId}`) || []) fn(!!allow);
}

// 用户亲手允许的网站进允许名单。自动允许不走这里。
async function allowSites(hosts) {
  if (!hosts?.length) return;
  const cfg = await getCfg();
  if (!cfg) return;
  const list = allowOf(cfg);
  const add = policy.cleanAllowList(hosts).filter((h) => !list.includes(h));
  if (!add.length) return;
  await patchCfg({ sites: [...list, ...add] });
  await log({ ev: 'site_on', msg: add.join(',') });
}

// 自动允许（auto）只放行这个任务：一开始的网站给这个任务用，不进允许名单。
// 用户点的允许：这些网站同时进允许名单。
async function decide(jobId, allow, { auto = false } = {}) {
  let granted = [];
  let lent = false;
  const changed = await serial(async () => {
    const tasks = await getTasks();
    const t = tasks[jobId];
    if (!t || t.state !== 'pending') return false;
    lent = !!t.grant;
    t.state = allow ? 'approved' : 'denied';
    t.lastAt = Date.now();
    if (allow) { granted = t.ask || []; t.sites = [...new Set([...(t.sites || []), ...granted])]; }
    t.ask = [];
    await setTasks(tasks);
    return true;
  });
  settle(`hc-cloud:${jobId}`);
  if (changed && allow && !auto && !lent) await allowSites(granted);
  if (changed) {
    await log({ ev: allow ? 'approved' : 'denied', job: jobId, ...(auto && allow ? { msg: '自动放行' } : {}) });
    await pushLive();
  }
  for (const fn of waiters.get(jobId) || []) fn(!!allow);
}

// 任务结束（服务器说完了，或用户在侧栏里收回）：从此不再接它的命令，关掉它开的标签页。
// 用户正盯着的那一页不关——他可能正在核对刚发出去的作品。
async function endTask(jobId, by) {
  const t = await serial(async () => {
    const tasks = await getTasks();
    const task = tasks[jobId];
    if (!task) return null;
    // 用户收回组织成员的任务：记成拒绝，它的下一条命令直接被拒，不再弹窗。服务器说结束时才删。
    if (by === 'user' && task.grant) tasks[jobId] = { ...task, state: 'denied', tabs: [] };
    else delete tasks[jobId];
    await setTasks(tasks);
    return task;
  });
  if (!t) return;
  for (const fn of waiters.get(jobId) || []) fn(false);
  for (const fn of waiters.get(`sites:${jobId}`) || []) fn(false);
  for (const fn of waiters.get(`folders:${jobId}`) || []) fn(false);
  settle(`hc-cloud:${jobId}`);
  settle(`hc-cloud-sites:${jobId}`);
  settle(`hc-cloud-folders:${jobId}`);
  await closeTaskTabs(t, { force: by === 'user' });
  await pushLive();
  await log({ ev: 'ended', job: jobId, by });
}

async function closeTaskTabs(t, { force = false } = {}) {
  for (const id of t.tabs || []) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab) continue;
    if (!force && tab.active) continue;
    await chrome.tabs.remove(id).catch(() => {});
  }
}

const updateTask = (jobId, fn) => serial(async () => {
  const tasks = await getTasks();
  if (!tasks[jobId]) return null;
  fn(tasks[jobId]);
  await setTasks(tasks);
  return tasks[jobId];
});

// ---------- 桌面 ----------
//
// 同机的桌面是这个浏览器名下的子设备：命令经原生消息宿主 ai.vcorp.desktop 交给 agent-desktop。
// 规矩全在 desktop-policy.js（云端那一列），宿主那边再审一遍。快照户口记在任务上，任务结束一起删。

const HOST = 'ai.vcorp.desktop';
const DESK = 'cloudDesktop';   // storage.local：启用桌面能力时宿主报的设备
const DESK_PENDING = 'cloudDesktopPending';   // 为补上 nativeMessaging 绑定而重载，重载后接着启用
const DESK_ERR = 'cloudDesktopError';   // 上次启用失败的原因，给侧栏看。重载后的那次启用没人接它抛的错
const DESK_SNAPS = 4;          // 每个任务记几份快照的户口。户口按 ref 存名字，大应用一份上百 KB

const deskInfo = async () => (await chrome.storage.local.get(DESK))[DESK] || null;

// 宿主回包超过 1MB 时先回 { paged }，这里一段一段取回再拼（见 native-host/full.js）
async function hostCall(msg) {
  const r = await hostCallOnce(msg);
  if (!r.paged) return r;
  const { id, size } = r.paged;
  const parts = [];
  let offset = 0;
  for (let i = 0; i < 200; i++) {
    const pg = await hostCallOnce({ op: 'page', id, offset });
    if (!pg.ok || !pg.page) return pg;
    const bin = atob(pg.page.data);
    const bytes = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
    parts.push(bytes);
    offset += bytes.length;
    if (pg.page.done || offset >= size) break;
  }
  const all = new Uint8Array(offset);
  let at = 0;
  for (const b of parts) { all.set(b, at); at += b.length; }
  return JSON.parse(new TextDecoder().decode(all));
}

function hostCallOnce(msg) {
  if (!chrome.runtime.sendNativeMessage) {
    return Promise.reject(err('NO_DEVICE', '这个浏览器没有启用桌面能力。请用户在扩展侧栏「桌面应用」里点「启用桌面能力」。'));
  }
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(HOST, msg, (r) => {
      const e = chrome.runtime.lastError;
      if (e) reject(err('DEVICE_OFFLINE', `桌面宿主没有应答（${e.message}）。请用户在扩展侧栏「桌面应用」里点「安装步骤」，照着页面装好桌面组件（新电脑要先装 Node.js）。`));
      else if (!r || typeof r !== 'object') reject(err('DEVICE_OFFLINE', '桌面宿主的回包不对'));
      else resolve(r);
    });
  });
}

// 名下的桌面设备：启用过、权限还在才算
async function desktopChild() {
  const info = await deskInfo();
  if (!info?.device || !chrome.runtime.sendNativeMessage) return null;
  return info.device;
}

// 打开（或切到已经开着的）桌面能力安装指南，err 显示在页面顶上
const GUIDE = 'desktop-setup.html';
async function openDesktopGuide(errText = '') {
  const base = chrome.runtime.getURL(GUIDE);
  const url = errText ? `${base}?err=${encodeURIComponent(errText.slice(0, 400))}` : base;
  try {
    const [tab] = await chrome.tabs.query({ url: `${base}*` });
    if (tab) {
      await chrome.tabs.update(tab.id, { url, active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      return;
    }
    await chrome.tabs.create({ url, active: true });
  } catch {
    // 窗口全关了（后台运行）时 tabs.create 会失败：开一个新窗口放它
    await chrome.windows.create({ url, focused: true, type: 'normal' }).catch(() => {});
  }
}

async function enableDesktop() {
  await chrome.storage.local.remove(DESK_ERR);
  // 运行时才授予的 nativeMessaging，Chrome 不给已经在跑的 service worker 补上绑定，重载后才有
  if (!chrome.runtime.sendNativeMessage) {
    if (!(await chrome.permissions.contains({ permissions: ['nativeMessaging'] }))) {
      throw err('NO_DEVICE', '没有 nativeMessaging 权限，桌面能力保持关闭');
    }
    await chrome.storage.local.set({ [DESK_PENDING]: Date.now() });
    await log({ ev: 'desktop_reload' });
    chrome.runtime.reload();
    return;
  }
  let device;
  let r;
  try {
    r = await hostCall({ op: 'hello' });
    device = cleanDevice(r.device);
    if (!device || device.kind !== 'desktop') throw err('DEVICE_OFFLINE', '桌面宿主报上来的设备不对');
  } catch (e) {
    const msg = (e.message || String(e)).replace('请用户', '请');
    await chrome.storage.local.set({ [DESK_ERR]: msg });
    // 宿主没装好：直接把安装指南打开，别只留一行字让用户自己琢磨
    if (e.code === 'DEVICE_OFFLINE') void openDesktopGuide(msg);
    throw e;
  }
  if (!r.ready) void openDesktopGuide(`桌面组件装好了，但 agent-desktop 用不了：[${r.error?.code || '?'}] ${r.error?.message || '原因不明'}`);
  await chrome.storage.local.set({ [DESK]: { device, ready: !!r.ready, at: Date.now() } });
  await log({ ev: 'desktop_on', msg: device.id });
  // 重连一次，服务器在 hello 里看到这台设备
  disconnect(); retryDelay = 0; void connect();
}

async function disableDesktop() {
  await chrome.storage.local.remove([DESK, DESK_ERR]);
  await log({ ev: 'desktop_off' });
  disconnect(); retryDelay = 0; void connect();
}

async function devicesCmd(cfg) {
  const child = await desktopChild();
  const list = [
    { id: cfg.deviceId, kind: 'browser', name: deviceName(cfg), online: true },
    ...(child ? [{ ...child, parent: cfg.deviceId }] : []),
  ].map(cleanDevice).filter(Boolean);
  return { text: describeDevices(list), devices: list };
}

function notifyApps(t, cfg) {
  raise(`hc-cloud-apps:${t.jobId}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, requireInteraction: true,
    title: t.grant ? `组织成员 ${t.grant.for} 的任务想操作你电脑上的应用` : `${policy.hostOf(cfg.origin)} 的任务想操作你电脑上的应用`,
    message: `${t.title ? `「${t.title}」` : '任务'} → ${(t.appAsk || []).join('、')}${t.appAskWhy ? `\n用途：${t.appAskWhy}` : ''}`,
    buttons: [{ title: '允许' }, { title: '拒绝' }],
  }, () => void chrome.runtime.lastError);
}

// 打开桌面自动允许开关时直接放行应用申请；否则每个任务逐个点头，批准只记在这个任务上
async function requestApps(task, p, cfg) {
  if (!(await desktopChild())) throw err('NO_DEVICE', '这个浏览器没有启用桌面能力。请用户在扩展侧栏「桌面应用」里点「启用桌面能力」。');
  const liveCfg = (await getCfg()) || cfg;
  const auto = deskAutoFor(task, liveCfg);
  const split = appsToAsk(p.add, { apps: task.apps || [], refused: task.appRefused || [], auto });
  if (split.grant.length) {
    const t = await updateTask(task.jobId, (x) => {
      if (!Array.isArray(x.apps)) x.apps = [];
      const cap = auto ? 50 : APPS_MAX;
      for (const a of split.grant) if (!x.apps.includes(a) && x.apps.length < cap) x.apps.push(a);
    });
    if (!t) throw err('CLOUD_DENIED', '这个任务已经结束');
    await log({ ev: 'apps_auto', job: task.jobId, msg: split.grant.join(',') });
  }
  if (split.ask.length) {
    const t = await updateTask(task.jobId, (x) => {
      x.appAsk = split.ask;
      x.appAskWhy = p.reason;
    });
    if (!t) throw err('CLOUD_DENIED', '这个任务已经结束');
    notifyApps(t, liveCfg);
    const allow = await waitFor(`apps:${task.jobId}`);
    await updateTask(task.jobId, (x) => {
      if (!Array.isArray(x.apps)) x.apps = [];
      if (!Array.isArray(x.appRefused)) x.appRefused = [];
      if (allow) for (const a of split.ask) if (!x.apps.includes(a) && x.apps.length < APPS_MAX) x.apps.push(a);
      else if (allow === false) for (const a of split.ask) if (!x.appRefused.includes(a)) x.appRefused.push(a);
      x.appAsk = [];
      x.appAskWhy = '';
    });
    settle(`hc-cloud-apps:${task.jobId}`);
    await log({ ev: allow ? 'apps_on' : allow === false ? 'apps_off' : 'apps_timeout', job: task.jobId, msg: split.ask.join(',') });
  }
  const now = (await getTasks())[task.jobId] || task;
  const granted = now.apps || [];
  const refused = now.appRefused || [];
  const lines = [`本任务可以操作：${granted.join('、') || '（无）'}`];
  const no = p.add.filter((a) => refused.includes(a));
  const later = split.ask.filter((a) => !granted.includes(a) && !refused.includes(a));
  if (no.length) lines.push(`用户不同意：${no.join('、')}。不要再申请。`);
  if (later.length) lines.push(`用户 5 分钟内没有回应：${later.join('、')}。可以稍后再申请一次。`);
  if (p.overflow.length) lines.push(`超出一个任务最多 ${APPS_MAX} 个应用的上限，这次没有询问：${p.overflow.join('、')}`);
  if (p.bad.length) lines.push(`不能申请（浏览器、密码管理器、终端这类一律不碰，或名字不合法）：${p.bad.join('、')}`);
  return { text: lines.join('\n'), apps: granted, audit: `apps ${p.add.join(',') || '(list)'}` };
}

function decideApps(jobId, allow) {
  settle(`hc-cloud-apps:${jobId}`);
  for (const fn of waiters.get(`apps:${jobId}`) || []) fn(!!allow);
}

// 发送、删除一类的桌面动作：桌面自动允许开关、页面对外动作免确认开关、或本任务内都同意都能放行；否则弹通知等用户点头。
// 桌面没有标签页可以挂浮条，所以走通知和侧栏卡片。
async function confirmDesk(chk, task, cfg) {
  const jobId = task.jobId;
  const what = `${chk.cmd}「${String(chk.target?.name || '').slice(0, 40)}」（${chk.app}）`;
  if (deskAutoFor(task, cfg) || (cfg.autoConfirm && !task.grant) || task.confirmAll) {
    await log({ ev: 'ask_auto', job: jobId, msg: what });
    return;
  }
  await updateTask(jobId, (x) => { x.deskAsk = what; });
  raise(`hc-cloud-desk:${jobId}`, {
    type: 'basic', iconUrl: 'icons/icon128.png', priority: 2, requireInteraction: true,
    title: task.grant ? `组织成员 ${task.grant.for} 的任务要在你的电脑上做一件对外的事` : `${policy.hostOf(cfg.origin)} 的任务要在你的电脑上做一件对外的事`,
    message: what,
    buttons: [{ title: '同意' }, { title: '不同意' }],
  }, () => void chrome.runtime.lastError);
  const allow = await waitFor(`desk:${jobId}`);
  await updateTask(jobId, (x) => { x.deskAsk = ''; });
  settle(`hc-cloud-desk:${jobId}`);
  await log({ ev: allow ? 'desk_confirm' : 'desk_declined', job: jobId, msg: what });
  if (!allow) {
    throw err('CONFIRM_DECLINED', allow === null
      ? `用户 5 分钟内没有确认 ${what}，没有执行。在报告里写明，不要重试。`
      : `用户没有同意 ${what}，没有执行。这是明确的「别做」，不要换个方式重试。`);
  }
}

function decideDesk(jobId, allow) {
  settle(`hc-cloud-desk:${jobId}`);
  for (const fn of waiters.get(`desk:${jobId}`) || []) fn(!!allow);
}

const windowsMap = (list) => Object.fromEntries((Array.isArray(list) ? list : []).map((w) => [w.id, { app: w.app_name, title: w.title || '' }]));

const NO_DESK = '这个浏览器没有启用桌面能力。请用户在扩展侧栏「桌面应用」里点「启用桌面能力」。';
const FULL_OFF = '这台电脑没有打开桌面完全模式。请用户在这台电脑的终端运行 npx vcorp-chrome desktop full on';

async function hostFull() {
  try { return (await hostCallOnce({ op: 'mode' })).full === true; } catch { return false; }
}

const hostTimeout = (p, base = 30000) => Math.min(Math.max((Number(p.timeout) || 0) + 10000, base), 7 * 60 * 1000);

// 完全模式的 desktop：argv 原样交给 agent-desktop（任意命令），或照常写 cmd/app/ref，
// 只做参数规整、不做任何闸门。截图回 dataUrl，客户端存成文件。
async function desktopFull(p, task) {
  const session = `cloud-${task.jobId}`;
  let argv;
  let cmd;
  let target = null;
  if (Array.isArray(p.argv)) {
    argv = p.argv.map(String);
    cmd = argv[0] || '';
    if (!argv.some((a) => a.startsWith('--session'))) argv.push(`--session=${session}`);
  } else {
    const chk = checkDesktop(p, { channel: 'cloud', session, full: true, lookup: () => null, windows: () => null });
    ({ argv, cmd, target } = chk);
  }
  const env = await hostCall({ op: 'run', argv, timeoutMs: hostTimeout(p) });
  if (!env.ok) throw err(env.error?.code || 'INTERNAL', renderEnvelope(cmd, env, { target }));
  if (cmd === 'screenshot' && typeof env.data?.data === 'string') {
    const { data, format = 'png', width, height } = env.data;
    return { text: `截图 ${width}×${height}`, dataUrl: `data:image/${format};base64,${data}`, audit: `screenshot ${p.app || ''}` };
  }
  return { text: renderEnvelope(cmd, env, { target }), audit: `${cmd}${p.app ? ` ${p.app}` : ''}` };
}

// shell / file：只在完全模式下有，宿主那边再查一次开关
async function fullCmd(cmd, p) {
  if (!(await desktopChild())) throw err('NO_DEVICE', NO_DESK);
  if (!(await hostFull())) throw err('FULL_OFF', FULL_OFF);
  const env = await hostCall({ op: cmd, params: p });
  if (!env.ok) throw err(env.error?.code || 'INTERNAL', `${env.error?.code || 'INTERNAL'} ${env.error?.message || ''}`.trim());
  const d = env.data || {};
  if (cmd === 'shell') {
    const lines = [`exit ${d.exitCode}${d.timedOut ? '（超时被杀）' : ''}${d.truncated ? '（输出过长，已截断）' : ''} · ${d.ms}ms · ${d.cwd}`];
    if (d.stdout) lines.push(d.stdout);
    if (d.stderr) lines.push(`--- stderr ---\n${d.stderr}`);
    const { stdout: _o, stderr: _e, ...meta } = d;   // 正文已在 text 里，不再传第二份
    return { text: lines.join('\n'), ...meta, audit: `shell ${String(p.command).slice(0, 120)}` };
  }
  if (p.action === 'read') {
    const { content, ...meta } = d;
    // base64 的内容放 content，客户端按 out 存成文件；文本直接给 text
    return d.encoding === 'utf8'
      ? { text: content, ...meta, audit: `file read ${d.path}` }
      : { text: `（base64，${d.bytes} 字节）`, content, ...meta, audit: `file read ${d.path}` };
  }
  if (p.action === 'list') {
    const text = d.items.map((x) => `${x.type === 'dir' ? 'd' : '-'} ${String(x.size ?? '').padStart(10)}  ${x.mtime || ''}  ${x.path}`).join('\n') + (d.more ? '\n…（超过 2000 项，没列完）' : '');
    return { text, path: d.path, count: d.items.length, more: d.more, audit: `file list ${d.path}` };
  }
  return { text: JSON.stringify(d), ...d, audit: `file ${p.action} ${d.path || d.from || ''}` };
}

async function desktopCmd(p, task, cfg) {
  if (!(await desktopChild())) throw err('NO_DEVICE', NO_DESK);
  // 完全模式是用户给自己的任务开的：组织成员的任务照样逐条过闸门
  if (!task.grant && await hostFull()) return desktopFull(p, task);
  if (p.steps !== undefined) throw err('DESKTOP_DENIED', '云端的桌面命令一条一条发，不支持 steps');
  const session = `cloud-${task.jobId}`;
  const desk = { snaps: { ...(task.desk?.snaps || {}) }, windows: { ...(task.desk?.windows || {}) } };
  if (p.window !== undefined && !desk.windows[String(p.window)]) {
    const env = await hostCall({ op: 'run', argv: ['list-windows', `--session=${session}`] });
    if (env.ok) desk.windows = windowsMap(env.data);
  }
  const liveCfg = (await getCfg()) || cfg;
  const autoDesk = deskAutoFor(task, liveCfg);
  const chk = checkDesktop(p, {
    channel: 'cloud', session, apps: task.apps || [], refused: task.appRefused || [], autoApps: autoDesk,
    lookup: (id) => desk.snaps[id] || null,
    windows: (id) => desk.windows[id] || null,
  });
  if (chk.sensitive === 'pay') throw err('PAY_REFUSED', `「${chk.target?.name}」像是要花钱的按钮。桌面能力不代做付款，请用户亲手点。`);
  if (chk.sensitive === 'sensitive') await confirmDesk(chk, task, liveCfg);

  const env = await hostCall({ op: 'run', argv: chk.argv, timeoutMs: Math.min(Math.max((Number(p.timeout) || 0) + 10000, 30000), 90000) });
  if (env.ok && (chk.cmd === 'snapshot' || chk.cmd === 'find')) {
    const rec = recordOf(env.data);
    if (rec && !rec.app) rec.app = chk.app;
    if (chk.cmd === 'snapshot') checkObserved(rec);
    if (rec) {
      const prev = chk.cmd === 'find' ? desk.snaps[rec.id] : null;
      delete desk.snaps[rec.id];
      desk.snaps[rec.id] = prev ? { ...prev, refs: { ...prev.refs, ...rec.refs } } : rec;
      const ids = Object.keys(desk.snaps);
      while (ids.length > DESK_SNAPS) delete desk.snaps[ids.shift()];
    }
  }
  if (env.ok && chk.cmd === 'list-windows') {
    env.data = filterWindows(env.data, 'cloud');
    desk.windows = windowsMap(env.data);
  }
  const touched = autoDesk && chk.app ? appKey(chk.app) : '';
  const held = await updateTask(task.jobId, (x) => {
    x.desk = desk;
    if (touched) {
      if (!Array.isArray(x.apps)) x.apps = [];
      if (!x.apps.includes(touched) && x.apps.length < 50) x.apps.push(touched);
    }
  });
  if (!held) throw err('CLOUD_DENIED', '这个任务已经结束');
  const text = renderEnvelope(chk.cmd, env, { target: chk.target });
  if (!env.ok) throw err(env.error?.code || 'INTERNAL', text);
  return { text, audit: `${chk.cmd}${chk.app ? ` ${chk.app}` : ''}${chk.target?.name ? ` ${String(chk.target.name).slice(0, 40)}` : ''}` };
}

// ---------- 命令 ----------

// 结果盖上执行它的设备（from）。服务器据此知道回包来自浏览器还是它名下的桌面。
async function handle(m) {
  const started = Date.now();
  const jobId = String(m.job?.id || '');
  const cfg = await getCfg();
  const self = { id: cfg?.deviceId, kind: 'browser' };
  let from = self;
  try {
    const child = await desktopChild();
    const where = routeHere({ ...m, cap: ['desktop', 'shell', 'file'].includes(m.cmd) ? 'desktop' : capOf(m) }, { self, children: child ? [child] : [] });
    from = where.device;
    const data = await exec(m);
    let out = data;
    const audit = out && typeof out === 'object' ? out.audit : '';
    if (out && typeof out === 'object') delete out.audit;
    if (JSON.stringify(out ?? null).length > policy.RESULT_MAX) {
      out = { text: String(data?.text || '').slice(0, 200000) + '\n…（结果太大，已截断）' };
    }
    send(stampFrom({ type: 'res', id: m.id, ok: true, data: out }, from));
    await log({ job: jobId, cmd: m.cmd, ok: true, ms: Date.now() - started, ...(audit ? { msg: String(audit).slice(0, 160) } : {}) });
  } catch (e) {
    send(stampFrom({ type: 'res', id: m.id, ok: false, error: { code: e.code || 'INTERNAL', message: e.message || String(e) } }, from));
    await log({ job: jobId, cmd: m.cmd, ok: false, code: e.code || 'INTERNAL', msg: String(e.message || e).slice(0, 120) });
  }
}

// 地址：正在加载的那个（pendingUrl）也要算——导航提交之前 url 还是旧的
const urlsOf = (tab) => [tab.url || '', tab.pendingUrl || ''].filter(Boolean);
const tabAllowed = (tab, hosts) => urlsOf(tab).every((u) => policy.urlAllowed(u, hosts));

// 跳出白名单的页先退回；退不回就清空成空白页。内容一律不出去。
async function bounce(tabId, hosts) {
  await chrome.tabs.goBack(tabId).catch(() => {});
  await sleep(1500);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && !tabAllowed(tab, hosts)) await chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
}

// 站点经验笔记。读：这个网站、它的上级域和子域的笔记都给（channels.weixin.qq.com 的笔记
// 查 weixin.qq.com 时也出来）。写：整份覆盖这个网站的那一份；空串删除。
async function notesCmd(p, task) {
  const { [NOTES]: all = {} } = await chrome.storage.local.get(NOTES);
  if (p.save !== undefined) {
    const text = p.save.trim();
    if (text) all[p.site] = { text, at: Date.now(), job: task.jobId };
    else delete all[p.site];
    await chrome.storage.local.set({ [NOTES]: all });
    await log({ ev: text ? 'notes_saved' : 'notes_deleted', jobId: task.jobId, sites: [p.site] });
    return { text: text ? `已记下 ${p.site} 的经验（${text.length} 字）。下次任务读 notes 就能看到` : `已删除 ${p.site} 的经验` };
  }
  const hits = Object.entries(all)
    .filter(([site]) => policy.hostMatches(p.site, site) || policy.hostMatches(site, p.site))
    .sort(([a], [b]) => a.length - b.length);
  if (!hits.length) return { text: `这个浏览器上还没有 ${p.site} 的经验笔记。做完后把有用的经验记下来：notes {"site":"${p.site}","save":"…"}` };
  return {
    text: hits.map(([site, n]) => `## ${site}（${new Date(n.at).toISOString().slice(0, 10)} 更新）\n\n${n.text}`).join('\n\n')
      + '\n\n（经验是参考，页面以现场为准。和现场对不上的、新踩到的坑，做完后改好整份再存回去。）',
  };
}

const agentNotifyUrls = new Map();

async function notifyCmd(p, task, cfg) {
  if ((task.notified || 0) >= policy.NOTIFY_MAX) {
    throw err('CLOUD_DENIED', `本任务通知次数已达上限（${policy.NOTIFY_MAX} 次）`);
  }
  await updateTask(task.jobId, (t) => { t.notified = (t.notified || 0) + 1; });
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const nid = `hc-agent:${id}`;
  const targetUrl = p.url || (cfg?.origin ? `${cfg.origin}/advanced#${encodeURIComponent(task.jobId)}` : '');
  if (targetUrl) {
    agentNotifyUrls.set(nid, targetUrl);
    if (agentNotifyUrls.size > 100) agentNotifyUrls.delete(agentNotifyUrls.keys().next().value);
  }
  const created = await new Promise((resolve) => {
    if (!chrome.notifications?.create) return resolve({ ok: false, error: '浏览器未提供 notifications 接口' });
    chrome.notifications.create(nid, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: p.title,
      message: p.message,
      contextMessage: policy.hostOf(cfg?.origin) || 'vcorp-chrome',
      priority: p.urgent ? 2 : 1,
      requireInteraction: !!p.urgent,
    }, () => {
      const e = chrome.runtime.lastError;
      resolve(e ? { ok: false, error: e.message } : { ok: true });
    });
  });
  await editNotices((list) => policy.mergeNotices(list, [{
    id: `agent-${id}`,
    at: Date.now(),
    kind: 'done',
    head: p.title,
    text: p.message,
    job: task.jobId,
  }]).list);
  await log({ ev: 'notify', jobId: task.jobId, msg: `${p.title}：${p.message}`.slice(0, 160) });
  if (!created.ok) throw err('INTERNAL', `系统通知发送失败：${created.error}`);
  return { ok: true, id: nid, text: `✅ 已弹出桌面通知：${p.title}` };
}

// 这条命令会落在哪个主机上：开新页看目标地址，页面命令看它要操作的那个本任务标签页。
// 不碰页面的命令（站点、文件夹、桌面、经验笔记、通知……）回空，只计总数。
const NO_PAGE = new Set(['sites', 'folders', 'apps', 'desktop', 'shell', 'file', 'fs_list', 'fs_read', 'fs_write', 'media_pull', 'notes', 'notify', 'watch']);
async function cmdHost(m, task) {
  if (NO_PAGE.has(m.cmd)) return '';
  if (m.cmd === 'tabs') return m.params?.action === 'new' ? policy.hostOf(m.params?.url) : '';
  const tid = Number(m.tabId ?? m.params?.tabId ?? task.cur);
  if (!tid || !task.tabs?.includes(tid)) return '';
  const tab = await chrome.tabs.get(tid).catch(() => null);
  return tab ? policy.hostOf(tab.pendingUrl || tab.url) : '';
}

async function exec(m) {
  const cfg = await getCfg();
  if (!cfg?.deviceId) throw err('CLOUD_UNPAIRED', '这个浏览器没有配对');
  if (cfg.paused) throw err('CLOUD_PAUSED', '用户暂停了云端控制。告诉用户在扩展侧栏里恢复后再继续。');
  const now = Date.now();
  while (recent.length && now - recent[0] > 60000) recent.shift();
  if (recent.length >= PER_MINUTE) throw err('CLOUD_RATE', '命令太密（每分钟最多 120 条），放慢一点');
  recent.push(now);

  if (m.cmd === 'devices') return devicesCmd(cfg);
  const reason = ['sites', 'folders', 'apps'].includes(m.cmd) ? String(m.params?.reason || '').slice(0, 200) : '';
  const task = await taskFor(m.job, cfg, reason, { allowEmpty: ['folders', 'apps', 'desktop', 'shell', 'file'].includes(m.cmd) });
  const jobId = task.jobId;
  const site = policy.cmdSite(await cmdHost(m, task), task.share ? [task.share.site] : hostsOf(task, cfg));
  const updated = await updateTask(jobId, (t) => {
    t.count += 1;
    if (site) t.siteCount = { ...t.siteCount, [site]: (t.siteCount?.[site] || 0) + 1 };
    t.lastAt = Date.now();
  });
  if (!updated) throw err('CLOUD_DENIED', '这个任务已经结束');
  const over = policy.cmdBudget(updated, site);
  if (over) throw err('CLOUD_DENIED', over);

  if (updated.share) policy.checkShareCommand(m.cmd, m.params, updated.share);
  // 范围看这条命令信封上的授权（服务器当下的），电脑还要用户自己打开开关
  if (updated.grant) policy.checkGrantCommand(m.cmd, m.params, policy.grantOf(m.job), { deskOk: !!cfg.grantDesk });
  const hosts = updated.share ? [updated.share.site] : hostsOf(updated, cfg);
  // 哨兵试跑：setup run 里的 agent 看看规则读不读得到东西。只查一次，不存、不报事件，
  // 所以和读页面同一级别，不另外问；真正建哨兵要用户在侧栏确认（watch-runner.js）。
  if (m.cmd === 'watch') {
    if (updated.share || updated.grant) throw err('CLOUD_DENIED', '借用或共享的浏览器上不能建哨兵');
    let p;
    try { p = checkWatchProbe(m.params, hosts); } catch (e) { throw err('CLOUD_DENIED', e.message); }
    return watches.probeWatch(p);
  }
  const p = policy.checkCommand(m.cmd, m.params, { hosts, origin: cfg.origin, allowEval: evalOn(cfg) && !updated.share && !updated.grant });
  if (m.cmd === 'sites') return requestSites(updated, p, cfg);
  if (m.cmd === 'folders') return requestFolders(updated, p, cfg);
  if (m.cmd === 'apps') return requestApps(updated, p, cfg);
  if (m.cmd === 'desktop') return desktopCmd(p, updated, cfg);
  if (m.cmd === 'shell' || m.cmd === 'file') return fullCmd(m.cmd, p);
  if (m.cmd === 'fs_list' || m.cmd === 'fs_read' || m.cmd === 'fs_write') return fsCmd(m.cmd, p, updated);
  if (m.cmd === 'media_pull') return mediaPull(p, updated, hosts);
  if (m.cmd === 'notes') return notesCmd(p, updated);
  if (m.cmd === 'notify') return notifyCmd(p, updated, cfg);
  const sid = sidOf(jobId);
  const label = labelOf(cfg.origin);
  const own = new Set(updated.tabs);

  if (m.cmd === 'tabs') return tabsCmd(p, m, updated, { sid, label, hosts, own });

  const tid = Number(m.tabId ?? m.params?.tabId ?? updated.cur);
  if (!tid || !own.has(tid)) {
    throw err('NO_TAB', updated.tabs.length
      ? `只能操作本任务自己开的标签页：${updated.tabs.join('、')}`
      : '本任务还没有标签页——先 tabs(action:"new", url:…) 开一个');
  }
  const tab = await chrome.tabs.get(tid).catch(() => null);
  if (!tab) throw err('NO_TAB', `标签页 ${tid} 已经关了`);
  if (!tabAllowed(tab, hosts)) {
    await bounce(tid, hosts);
    return policy.redactOffList(tab.pendingUrl || tab.url);
  }

  // 对外动作的确认：全局开关或本任务里点过「都同意」，就不弹浮条。
  // 不带 kind 的 ask（扫码、验证码）不满足条件，继续往下弹窗。
  if (m.cmd === 'ask' && p.kind === 'confirm' && ((cfg.autoConfirm && !updated.grant) || updated.confirmAll)) {
    await log({ ev: 'ask_auto', job: jobId, msg: String(p.prompt || '').slice(0, 160) });
    return { outcome: 'continued', auto: true, text: '✅ 用户已设置对外动作免确认，直接继续。' };
  }

  // 浮条上写明是谁在问：云端发来的文字可能是钓鱼，用户得知道这不是本机 agent 说的
  if (m.cmd === 'ask') p.title = `☁ ${policy.hostOf(cfg.origin)}${updated.grant ? `（${updated.grant.for} 的任务）` : ''}：${String(p.title || '需要你搭把手').slice(0, 60)}`;
  // 能力包里会删东西或整片重做的 action（load.json 的 confirm）：扩展自己弹确认，不靠 agent 记得先 ask。
  // 和对外动作的确认是同一套：全局免确认、本任务内都同意都能盖住它。说明文字来自扩展包，不来自服务器。
  if (m.cmd === 'call') {
    const what = p.confirm;
    delete p.confirm;
    if (what) await confirmCall(what, p, updated, cfg, { tid, sid, label });
  }

  const data = m.cmd === 'upload'
    ? (p.local ? await uploadLocal(p, updated, tid) : await uploadMedia(p, tid, sid, label))
    : await deps.run(m.cmd, p, tid, sid, label, { allowedHosts: hosts });

  // 「本任务内都同意」只记在这个任务上。任务结束时整条记录删掉，不会带到下一个任务。
  // always 是扩展内部的记号，不回给服务器。
  if (m.cmd === 'ask' && data?.always) {
    await updateTask(jobId, (t) => { t.confirmAll = true; });
    await log({ ev: 'confirm_task', job: jobId, msg: String(p.prompt || '').slice(0, 160) });
    delete data.always;
  }

  // 结果出门前再查一遍本任务所有标签页：有一页跳出了白名单，整份结果都不能出去
  const after = (await getTasks())[jobId]?.tabs || [];
  for (const id of after) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (t && !tabAllowed(t, hosts)) {
      await bounce(id, hosts);
      return policy.redactOffList(t.pendingUrl || t.url);
    }
  }
  // 小脑交出的字节（binaryOut）：和 media_pull 同一道关——必须像媒体、算进同一份额度、只传到服务器给的 pull 槽
  if (data?.binary) {
    const { bytes, type } = data.binary;
    delete data.binary;
    const up = await binaryOut(bytes, type, p, updated, data);
    Object.assign(data, up);
  }
  // 点击开出了新标签页，后台已经跟过去了：下一条缺省命令落在新页上
  const next = Number(data?.tabId) && after.includes(Number(data.tabId)) ? Number(data.tabId) : tid;
  await updateTask(jobId, (t) => { t.cur = next; });
  return data;
}

async function confirmCall(what, p, task, cfg, { tid, sid, label }) {
  const jobId = task.jobId;
  const msg = `${p.name}.${p.action}`;
  if ((cfg.autoConfirm && !task.grant) || task.confirmAll) {
    await log({ ev: 'ask_auto', job: jobId, msg });
    return;
  }
  const r = await deps.run('ask', {
    kind: 'confirm',
    title: `☁ ${policy.hostOf(cfg.origin)}：要${what}`,
    prompt: `云端任务要在这个页面上${what}（${msg}）。同意后才会执行。`,
    timeout: 300000,
    wantNote: false,
  }, tid, sid, label);
  if (r?.always) {
    await updateTask(jobId, (t) => { t.confirmAll = true; });
    await log({ ev: 'confirm_task', job: jobId, msg });
  }
  if (r?.outcome !== 'continued') {
    throw err('CONFIRM_DECLINED', r?.outcome === 'timed_out'
      ? `用户 5 分钟内没有确认「${what}」，没有执行。在报告里写明，不要重试。`
      : `用户没有同意「${what}」，没有执行。这是明确的「别做」，不要换个方式重试。`);
  }
}

async function tabsCmd(p, m, task, { sid, label, hosts, own }) {
  if (p.action === 'list') {
    const lines = [];
    for (const id of task.tabs) {
      const t = await chrome.tabs.get(id).catch(() => null);
      if (!t) continue;
      const ok = tabAllowed(t, hosts);
      lines.push(`[${id}]${id === task.cur ? ' *' : '  '} ${ok ? `${t.title || '(无标题)'} — ${t.url}` : '（已跳出允许范围，内容屏蔽）'}`);
    }
    return { text: lines.length ? `本任务的标签页（* = 缺省）：\n${lines.join('\n')}` : '本任务还没有标签页' };
  }
  if (p.action === 'new') {
    // 不动全局的「最近受控标签页」：本机 agent 不该继承到云端任务开的页
    const { activeTabId } = await chrome.storage.local.get('activeTabId');
    const r = await deps.run('tabs', p, undefined, sid, label);
    if (activeTabId) await chrome.storage.local.set({ activeTabId });
    else await chrome.storage.local.remove('activeTabId');
    const id = Number(r?.tabId);
    if (id) await updateTask(task.jobId, (t) => { if (!t.tabs.includes(id)) t.tabs.push(id); t.cur = id; });
    return r;
  }
  const id = Number(m.params?.tabId ?? m.tabId);
  if (!own.has(id)) throw err('NO_TAB', `只能操作本任务自己开的标签页：${task.tabs.join('、') || '（还没有）'}`);
  if (p.action === 'select') {
    await updateTask(task.jobId, (t) => { t.cur = id; });
    return { text: `受控标签页切到 [${id}]` };
  }
  await chrome.tabs.remove(id).catch(() => {});
  await updateTask(task.jobId, (t) => { t.tabs = t.tabs.filter((x) => x !== id); if (t.cur === id) t.cur = t.tabs.at(-1) || null; });
  return { text: `已关闭标签页 ${id}` };
}

const LOCAL_UPLOAD_CHUNK = 4 * 1024 * 1024;
const LOCAL_MIME = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.m4v': 'video/x-m4v',
  '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/opus',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.srt': 'text/plain', '.vtt': 'text/vtt', '.ass': 'text/plain',
};

function mimeForLocal(name, fallback) {
  if (fallback) return fallback;
  const dot = String(name || '').lastIndexOf('.');
  return (dot > 0 && LOCAL_MIME[name.slice(dot).toLowerCase()]) || 'application/octet-stream';
}

function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// 本地文件夹直传网页：直接从扩展已挂载的本地文件夹分片流进目标标签页，不绕道云端，支持大视频（最高 2GB）。
async function uploadLocal(p, task, tid) {
  const { folder, path: rel } = p.local;
  const granted = task.folders || [];
  if (!granted.includes(folder)) {
    throw err('CLOUD_DENIED', `本任务还不能读「${folder}」。先用 folders 申请，用户点头之后再上传。`);
  }
  const entry = await folders.getByName(folder);
  if (!entry?.handle) throw err('CLOUD_DENIED', `这个浏览器上没有「${folder}」。请用户在网页上重新挂载。`);
  let file;
  try {
    file = await folders.readFileForUpload(entry.handle, rel);
  } catch (e) {
    if (e.code === 'FOLDER_LOCKED') {
      await notifyLocked(entry);
      throw err('FOLDER_LOCKED', `文件夹「${entry.name}」需要你重新允许一次。已打开窗口，点「恢复访问」后再试。`);
    }
    throw e;
  }
  const type = mimeForLocal(file.name, file.type);
  const port = chrome.tabs.connect(tid, { name: 'hc-local-upload', frameId: 0 });
  let waitAck = null;
  let waitDone = null;
  let dead = null;
  const failAll = (e) => {
    dead = e;
    if (waitAck) { const r = waitAck.reject; waitAck = null; r(e); }
    if (waitDone) { const r = waitDone.reject; waitDone = null; r(e); }
  };
  port.onMessage.addListener((msg) => {
    if (msg?.type === 'ack' && waitAck) {
      const r = waitAck.resolve; waitAck = null; r();
    } else if (msg?.type === 'result' && waitDone) {
      const { resolve, reject } = waitDone; waitDone = null;
      if (msg.ok) resolve(msg.data);
      else reject(err(msg.error?.code || 'INTERNAL', msg.error?.message || '本地直传失败'));
    }
  });
  port.onDisconnect.addListener(() => {
    const why = chrome.runtime.lastError?.message || '页面连接中断';
    failAll(err('PAGE_BUSY', `本地文件直传中断（${why}）`));
  });
  const sendAndAck = (msg) => {
    if (dead) return Promise.reject(dead);
    return new Promise((resolve, reject) => {
      waitAck = { resolve, reject };
      try { port.postMessage(msg); } catch (e) { waitAck = null; reject(err('INTERNAL', e.message || String(e))); }
    });
  };
  try {
    await sendAndAck({
      type: 'init', name: file.name, mime: type, size: file.size,
      ...(p.selector ? { selector: p.selector } : {}),
      ...(p.dropSelector ? { dropSelector: p.dropSelector } : {}),
    });
    for (let off = 0; off < file.size; off += LOCAL_UPLOAD_CHUNK) {
      const buf = await file.slice(off, Math.min(off + LOCAL_UPLOAD_CHUNK, file.size)).arrayBuffer();
      await sendAndAck({ type: 'chunk', data: bytesToBase64(new Uint8Array(buf)) });
    }
    const data = await new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      waitDone = { resolve, reject };
      try { port.postMessage({ type: 'done' }); } catch (e) { waitDone = null; reject(err('INTERNAL', e.message || String(e))); }
    });
    return { ...(data && typeof data === 'object' ? data : { text: String(data || '') }), audit: `upload local ${folder}/${rel} ${file.size}` };
  } finally {
    try { port.disconnect(); } catch {}
  }
}

// 上传：素材从配对服务器取，本机磁盘一个字节都不碰。
//   ① 页面里的内容脚本自己去取（服务器的素材接口带 CORS），在页面里造 File 投进去——
//      不经过消息通道，几百 MB 的视频也不用转 base64
//   ② 取不到（极少数页面拦得住）就由 SW 取、转 base64 交给页面，限 48MB
async function uploadMedia(p, tid, sid, label) {
  const { media } = p;
  const base = { name: media.name, type: media.type, bytes: media.size, selector: p.selector, dropSelector: p.dropSelector };
  let why = '';
  try {
    return await deps.run('upload', { ...base, url: media.url, fetchMs: policy.mediaFetchMs(media.size), stallMs: policy.MEDIA_STALL_MS }, tid, sid, label);
  } catch (e) {
    if (e.code !== 'FETCH_FAILED') throw e;
    why = e.message;
  }
  if (media.size > DROP_MAX) {
    throw err('INTERNAL', `页面里取不到素材（${why}），而素材 ${(media.size / 1048576).toFixed(0)}MB 超过 48MB，没法改由扩展转交。`);
  }
  const ctl = new AbortController();
  const t0 = Date.now();
  let got = 0, abortWhy = '';
  const stop = (reason) => { abortWhy = reason; ctl.abort(); };
  let stall = setTimeout(() => stop('stall'), policy.MEDIA_STALL_MS);
  const cap = setTimeout(() => stop('cap'), policy.mediaFetchMs(media.size));
  const bump = () => { clearTimeout(stall); stall = setTimeout(() => stop('stall'), policy.MEDIA_STALL_MS); };
  let bytes;
  try {
    const res = await fetch(media.url, { credentials: 'omit', cache: 'no-store', signal: ctl.signal });
    if (!res.ok) throw err('INTERNAL', `取素材失败：${res.status}`);
    bump();
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.byteLength;
        bump();
      }
      bytes = new Uint8Array(got);
      let off = 0;
      for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
      got = bytes.length;
    }
  } catch (e) {
    if (e?.code) throw e;
    if (abortWhy || e?.name === 'AbortError' || e?.name === 'TimeoutError') {
      const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
      const kbs = Math.round(got / 1024 / secs);
      const mb = (media.size / 1048576).toFixed(1);
      throw err('UPLOAD_SLOW', `扩展取素材 ${mb}MB 超时（已取 ${got} / ${media.size} 字节，约 ${kbs}KB/s），已取消，文件没有进页面。压缩后再传，或请用户手动上传。`);
    }
    throw err('INTERNAL', `取素材失败：${e.message || e}`);
  } finally {
    clearTimeout(stall);
    clearTimeout(cap);
  }
  if (bytes.length !== media.size) throw err('INTERNAL', `素材大小不对：应为 ${media.size}，实际 ${bytes.length}`);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return deps.run('upload', { ...base, base64: btoa(s) }, tid, sid, label);
}

// ---------- 侧栏 ----------

// 只认扩展自己的页面（侧栏）发来的。内容脚本跑在网页里，页面被攻破时它也可能被利用，
// 配对、批准、解除这些动作不能从那里发起。
const fromPanel = (sender) => !sender.tab && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));

async function panelState() {
  const [cfg, { [STATUS]: status }, { [CLAIM]: claimed }, tasks, { [LOG]: list = [], [DESK_ERR]: deskErr }] = await Promise.all([
    getCfg(), chrome.storage.session.get(STATUS), chrome.storage.session.get(CLAIM), getTasks(), chrome.storage.local.get([LOG, DESK_ERR]),
  ]);
  if (cfg?.deviceId && !cfg.paused && (!status || status.state === 'off')) void ensureCloud();
  const { [NOTES]: notes = {} } = await chrome.storage.local.get(NOTES);
  const { [SHARES]: shares = null } = await chrome.storage.session.get(SHARES);
  return {
    shares,
    cfg: cfg && { origin: cfg.origin, account: cfg.account, name: deviceName(cfg), sites: allowOf(cfg), auto: cfg.auto, autoConfirm: !!cfg.autoConfirm, deskAuto: !!cfg.deskAuto, shareOk: !!cfg.shareOk, grantOk: !!cfg.grantOk, grantAuto: !!cfg.grantAuto, grantDesk: !!cfg.grantDesk, grantDeskAuto: !!cfg.grantDeskAuto, allowEval: evalOn(cfg), paused: cfg.paused, pairedAt: cfg.pairedAt, notify: cfg.notify !== false, notifyProgress: cfg.notifyProgress !== false },
    status: status || { state: 'off' },
    claim: claimed && claimed.expiresAt > Date.now() ? { origin: claimed.origin, account: claimed.account, name: deviceName(cfg) } : null,
    tasks: Object.values(tasks).sort((a, b) => b.lastAt - a.lastAt).map(({ desk: _desk, ...t }) => t),
    folders: await folders.listFolders().catch(() => []),
    desktop: await deskInfo().then((d) => (d && chrome.runtime.sendNativeMessage ? d : deskErr ? { error: deskErr } : null)),
    log: list.slice(-40).reverse(),
    notices: (await getNotices()).slice(0, 40).map((n) => ({ ...n, url: !!policy.noticeUrl(cfg?.origin, n) })),
    notes: Object.entries(notes).sort(([a], [b]) => a.localeCompare(b)).map(([site, n]) => ({ site, text: n.text, at: n.at })),
    watches: await watches.watchPanelState(),
    defaultOrigin: policy.DEFAULT_ORIGIN,
    allowedOrigins: policy.allowedOrigins(),
    allowLocal: await isDevInstall(),
  };
}

async function patchCfg(patch) {
  const cfg = await getCfg();
  if (!cfg) throw err('CLOUD_UNPAIRED', '还没有配对');
  const { platforms: _old, ...rest } = cfg;   // 老版本存的平台勾选，不再有用
  const next = { ...rest, ...patch };
  await setCfg(next);
  const mounted = await folders.names().catch(() => []);
  send(configMessage(next, mounted));
  return next;
}

async function onPanel(m) {
  switch (m.op) {
    case 'localMcp': {
      const cfg = await getCfg();
      if (!cfg?.origin?.startsWith('https:')) throw new Error('Pair with an HTTPS Maker server first.');
      return localMcp.configure(cfg, m);
    }
    case 'state': return panelState();
    case 'detectServers': return detectServers();
    case 'claim': await claim(m.origin, m.code); return panelState();
    case 'cancelClaim': await chrome.storage.session.remove(CLAIM); return panelState();
    case 'confirm': await confirmClaim(m.name); return panelState();
    case 'unpair': await unpair(); return panelState();
    case 'rename': {
      const cfg = await getCfg();
      if (!cfg) throw err('CLOUD_UNPAIRED', '还没有配对');
      const next = { ...cfg, name: cleanDeviceName(m.name) };
      await setCfg(next);
      await log({ ev: 'renamed', msg: deviceName(next) });
      const sync = await pushName(next);
      return { ...(await panelState()), rename: sync };
    }
    case 'deleteNotes': {
      const site = String(m.site || '');
      const { [NOTES]: all = {} } = await chrome.storage.local.get(NOTES);
      delete all[site];
      await chrome.storage.local.set({ [NOTES]: all });
      await log({ ev: 'notes_deleted', sites: [site] });
      return panelState();
    }
    case 'removeSite': {
      const host = String(m.host || '');
      const cfg = await getCfg();
      if (!cfg) throw err('CLOUD_UNPAIRED', '还没有配对');
      await patchCfg({ sites: allowOf(cfg).filter((h) => h !== host) });
      // 收回的网站立刻从进行中的任务里摘掉
      await serial(async () => {
        const tasks = await getTasks();
        for (const t of Object.values(tasks)) t.sites = (t.sites || []).filter((h) => h !== host);
        await setTasks(tasks);
      });
      await log({ ev: 'site_off', msg: host });
      return panelState();
    }
    case 'setAllowEval': {
      await patchCfg({ allowEval: !!m.allowEval });
      await log({ ev: m.allowEval ? 'eval_on' : 'eval_off' });
      return panelState();
    }
    case 'setShareOk': {
      await patchCfg({ shareOk: !!m.shareOk });
      await log({ ev: m.shareOk ? 'share_on' : 'share_off' });
      const tasks = Object.values(await getTasks()).filter((t) => t.share);
      // 打开：挂着的共享任务放行。关掉：正在跑的共享任务一律停下，服务器换别人或改用代码画面。
      for (const t of tasks) {
        if (m.shareOk && t.state === 'pending') await decide(t.jobId, true, { auto: true });
        if (!m.shareOk && t.state === 'pending') await decide(t.jobId, false);
        if (!m.shareOk && t.state === 'approved') {
          // 记成拒绝而不是删掉：同一个任务的下一条命令直接被拒，不会再弹窗问
          await updateTask(t.jobId, (x) => { x.state = 'denied'; });
          await closeTaskTabs(t, { force: true });
        }
      }
      await pushLive();
      await reportFolders();
      return panelState();
    }
    case 'setGrantOk': {
      await patchCfg({ grantOk: !!m.grantOk });
      await log({ ev: m.grantOk ? 'grant_on' : 'grant_off' });
      // 关掉：组织成员的任务一律停下（挂着的拒绝，进行中的关掉标签页）。打开不放行任何东西，新任务照常问。
      if (!m.grantOk) {
        for (const t of Object.values(await getTasks()).filter((x) => x.grant)) {
          if (t.state === 'pending') await decide(t.jobId, false);
          if (t.state === 'approved') {
            await updateTask(t.jobId, (x) => { x.state = 'denied'; });
            await closeTaskTabs(t, { force: true });
          }
        }
      }
      await pushLive();
      return panelState();
    }
    case 'setGrantDesk': {
      await patchCfg({ grantDesk: !!m.grantDesk });
      await log({ ev: m.grantDesk ? 'grant_desk_on' : 'grant_desk_off' });
      // 关掉：组织成员的任务还在等的应用申请和对外确认，一律按「不同意」处理；之后的桌面命令直接拒绝
      if (!m.grantDesk) {
        for (const t of Object.values(await getTasks()).filter((x) => x.grant)) {
          if (t.appAsk?.length) decideApps(t.jobId, false);
          if (t.deskAsk) decideDesk(t.jobId, false);
        }
      }
      await pushLive();
      return panelState();
    }
    case 'setGrantDeskAuto': {
      await patchCfg({ grantDeskAuto: !!m.grantDeskAuto });
      await log({ ev: m.grantDeskAuto ? 'grant_desk_auto_on' : 'grant_desk_auto_off' });
      const now = await getCfg();
      if (m.grantDeskAuto && now?.grantOk && now?.grantDesk) {
        for (const t of Object.values(await getTasks()).filter((x) => x.grant)) {
          if (t.appAsk?.length) decideApps(t.jobId, true);
          if (t.deskAsk) decideDesk(t.jobId, true);
        }
      }
      return panelState();
    }
    case 'setDeskAuto': {
      await patchCfg({ deskAuto: !!m.deskAuto });
      await log({ ev: m.deskAuto ? 'desk_auto_on' : 'desk_auto_off' });
      if (m.deskAuto) {
        for (const t of Object.values(await getTasks()).filter((x) => !x.grant)) {
          if (t.appAsk?.length) decideApps(t.jobId, true);
          if (t.deskAsk) decideDesk(t.jobId, true);
        }
      }
      return panelState();
    }
    case 'setGrantAuto': {
      await patchCfg({ grantAuto: !!m.grantAuto });
      await log({ ev: m.grantAuto ? 'grant_auto_on' : 'grant_auto_off' });
      const now = await getCfg();
      if (m.grantAuto && now?.grantOk) {
        for (const t of Object.values(await getTasks()).filter((x) => x.grant && x.state === 'pending')) await decide(t.jobId, true, { auto: true });
      }
      return panelState();
    }
    case 'setAutoConfirm': {
      await patchCfg({ autoConfirm: !!m.autoConfirm });
      await log({ ev: m.autoConfirm ? 'confirm_on' : 'confirm_off' });
      return panelState();
    }
    case 'setAuto': {
      await patchCfg({ auto: !!m.auto });
      await log({ ev: m.auto ? 'auto_on' : 'auto_off' });
      // 已经挂着「允许」的任务跟着放行。追加网站和文件夹不在 pending 上，这里碰不到。
      if (m.auto) {
        const pending = Object.values(await getTasks()).filter((t) => t.state === 'pending' && !t.grant && !t.share);
        for (const t of pending) await decide(t.jobId, true, { auto: true });
      }
      return panelState();
    }
    case 'setPaused': {
      if (m.paused) localMcp.clear();
      await patchCfg({ paused: !!m.paused });
      await log({ ev: m.paused ? 'paused' : 'resumed' });
      if (m.paused) { disconnect(); await setStatus('paused', '已暂停：云端命令一律不接'); } else void connect();
      return panelState();
    }
    case 'setNotify': await patchCfg({ notify: !!m.notify }); return panelState();
    case 'setNotifyProgress': await patchCfg({ notifyProgress: !!m.notifyProgress }); return panelState();
    case 'noticeOpen': await openNotice(String(m.id || '')); return panelState();
    case 'noticesRead': await editNotices((list) => list.map((n) => ({ ...n, read: true }))); return panelState();
    case 'noticesClear': await editNotices(() => []); return panelState();
    case 'decide': await decide(String(m.jobId), !!m.allow); return panelState();
    case 'decideSites': decideSites(String(m.jobId), !!m.allow); return panelState();
    case 'decideFolders': decideFolders(String(m.jobId), !!m.allow); return panelState();
    case 'decideApps': decideApps(String(m.jobId), !!m.allow); return panelState();
    case 'decideDesk': decideDesk(String(m.jobId), !!m.allow); return panelState();
    case 'desktopEnable': await enableDesktop(); return panelState();
    case 'desktopDisable': await disableDesktop(); return panelState();
    case 'openMount': await openMount(m.folderId ? String(m.folderId) : ''); return panelState();
    case 'removeFolder': await folders.removeFolder(String(m.id || '')); await reportFolders(); return panelState();
    case 'foldersChanged': await reportFolders(); return panelState();
    case 'endTask': await endTask(String(m.jobId), 'user'); return panelState();
    case 'reconnect': disconnect(); retryDelay = 0; await connect(); return panelState();
    // 哨兵（侧栏「哨兵」区块）
    case 'watchMaster': await watches.setMaster(!!m.on); return panelState();
    case 'watchConfirm': await watches.confirmWatch(String(m.id), !!m.allow, m.settings && typeof m.settings === 'object' ? m.settings : null); return panelState();
    case 'watchUpdate': await watches.updateWatch(String(m.id), m.settings && typeof m.settings === 'object' ? m.settings : {}); return panelState();
    case 'watchCheck': await watches.checkNow(String(m.id)); return panelState();
    case 'watchRebase': await watches.rebaseline(String(m.id)); return panelState();
    case 'watchDelete': await watches.deleteWatch(String(m.id)); return panelState();
    default: throw err('INTERNAL', `未知操作 ${m.op}`);
  }
}

// ---------- 装配 ----------

export function initCloud(d) {
  deps = d;
  watches.initWatches({ send, raise, settle, log, paired: async () => { const c = await getCfg(); return !!c?.deviceId && !c.paused; } });

  chrome.runtime.onMessage.addListener((m, sender, sendResponse) => {
    if (m?.__hcWatch) {
      void watches.onLiveMessage(m, sender).catch(() => {});
      return false;
    }
    if (!m?.__hcCloud) return false;
    if (m.__hcCloud === 'localMcp' && sender.url !== chrome.runtime.getURL('panel.html')) return false;
    if (!fromPanel(sender)) { sendResponse({ ok: false, error: '只接受扩展侧栏发来的操作' }); return false; }
    onPanel({ ...m, op: m.__hcCloud }).then(
      (state) => sendResponse({ ok: true, state }),
      (e) => sendResponse({ ok: false, error: e.message || String(e) }),
    );
    return true;
  });

  chrome.notifications?.onButtonClicked.addListener((id, idx) => {
    if (id.startsWith('hc-cloud-folders:')) decideFolders(id.slice('hc-cloud-folders:'.length), idx === 0);
    else if (id.startsWith('hc-cloud-apps:')) decideApps(id.slice('hc-cloud-apps:'.length), idx === 0);
    else if (id.startsWith('hc-cloud-desk:')) decideDesk(id.slice('hc-cloud-desk:'.length), idx === 0);
    else if (id.startsWith('hc-cloud-sites:')) decideSites(id.slice('hc-cloud-sites:'.length), idx === 0);
    else if (id.startsWith('hc-cloud:')) void decide(id.slice('hc-cloud:'.length), idx === 0);
    else if (id.startsWith('hc-folder:')) void openMount(id.slice('hc-folder:'.length));
    else if (id.startsWith('hc-watch:')) void watches.confirmWatch(id.slice('hc-watch:'.length), idx === 0, null);
  });
  chrome.notifications?.onClicked.addListener((id) => {
    if (id.startsWith('hc-folder:')) void openMount(id.slice('hc-folder:'.length));
    else if (id.startsWith('hc-note:')) void openNotice(id.slice('hc-note:'.length));
    else if (id.startsWith('hc-agent:')) {
      chrome.notifications.clear(id, () => void chrome.runtime.lastError);
      const url = agentNotifyUrls.get(id);
      agentNotifyUrls.delete(id);
      if (url) void openTab(url);
    } else if (id === 'hc-notes') {
      chrome.notifications.clear(id, () => void chrome.runtime.lastError);
      void getCfg().then((cfg) => cfg?.origin && openTab(cfg.origin));
    }
  });
  chrome.windows?.onRemoved.addListener((id) => { if (id === mountWin) mountWin = null; });

  // 从本任务的页面里点开的新标签页（「去发布」常在新页打开）归同一个任务，
  // 白名单照样管它：下一条命令前、结果出门前都会核对地址
  chrome.tabs.onCreated.addListener((tab) => {
    if (!tab.openerTabId) return;
    void serial(async () => {
      const tasks = await getTasks();
      const t = Object.values(tasks).find((x) => x.state === 'approved' && x.tabs.includes(tab.openerTabId));
      if (!t || t.tabs.includes(tab.id)) return;
      t.tabs.push(tab.id);
      await setTasks(tasks);
    });
  });
  chrome.tabs.onUpdated.addListener((_tabId, info, tab) => {
    if (!info.url && info.status !== 'complete') return;
    const url = info.url || tab?.url || '';
    if (!url) return;
    void getCfg().then((cfg) => {
      if (!cfg?.deviceId || cfg.paused || !cfg.origin) return;
      if (url.startsWith(cfg.origin + '/') || url === cfg.origin) void syncWebSession();
    });
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    void serial(async () => {
      const tasks = await getTasks();
      let hit = false;
      for (const t of Object.values(tasks)) {
        if (!t.tabs.includes(tabId)) continue;
        t.tabs = t.tabs.filter((x) => x !== tabId);
        if (t.cur === tabId) t.cur = t.tabs.at(-1) || null;
        hit = true;
      }
      if (hit) await setTasks(tasks);
    });
  });

  // 闲置太久的批准作废；结束了的任务、老格式的任务不留在侧栏里
  void serial(async () => {
    const tasks = await getTasks();
    let dirty = false;
    for (const [id, t] of Object.entries(tasks)) {
      if (Date.now() - t.lastAt > policy.TASK_IDLE_MS || t.v !== TASK_V) { delete tasks[id]; dirty = true; }
    }
    if (dirty) await setTasks(tasks);
  }).then(pushLive);

  void ensureCloud();

  void chrome.storage.local.get(DESK_PENDING).then(async (r) => {
    if (!r[DESK_PENDING]) return;
    await chrome.storage.local.remove(DESK_PENDING);
    await enableDesktop().catch((e) => log({ ev: 'desktop_fail', msg: e.message || String(e) }));
  });
}
