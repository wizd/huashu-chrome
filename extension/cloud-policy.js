// 云端通道的规矩 —— 远端（maker.vcorp.ai 这类服务）能让这个浏览器做什么，全写在这里。
//
// 这个文件是整条云端链路的安全边界，所以它是纯函数、不碰任何 chrome.* API，
// 能在 Node 里逐条测（test/cloud-policy.test.js）。
//
// 设计前提：**服务器会被攻破**。本机那条桥只有本机进程能连（verifyClient + token），
// 云端通道却是这个浏览器主动连出去的——对面要是被人拿下，下发的每一条命令都是敌意的。
// 所以安全不能靠「服务器不会乱发」，只能靠扩展这一侧拒绝：
//
//   1. 命令白名单：只有操作页面的那一小组。fetch / network / download / reload
//      一律没有——它们能读任意接口、带着 cookie 发请求、往磁盘写东西。
//      eval 例外（2026-11-14）：由用户在侧栏「允许云端执行脚本」开关控制，默认开。
//      先有能力、再收紧安全：它仍然只能跑在本任务自己的、停在允许网站上的标签页里，
//      结果出门前照样复查标签页有没有跳出白名单；但页面里的代码能做页面能做的一切
//      （读页面数据、以用户身份发请求），所以开关的说明要写清楚。
//   2. 域名白名单：云端开的标签页只能停在用户允许过的网站上（侧栏里的名单），
//      以及这个任务里用户点头的网站上，跳出去就屏蔽内容。扩展里没有预设的平台表。
//   3. 标签页隔离：云端只看得见、只碰得到它自己开的标签页，用户自己的页面一个都不行。
//   4. 文件来源：上传只能用配对服务器上的素材 URL，不收本机路径——否则一句
//      upload(path:"~/.ssh/id_rsa") 就能把私钥发到公开平台上。
//   5. 每个任务要用户点头，或用户主动开了自动允许。自动允许盖住新任务，以及通用
//      任务信封上一开始带着的网站；盖不住任务开始之后追加的网站和文件夹。有命令数上限。
//
// 站点申请（sites 命令）：每个任务（发布也好、「到兼职网站上帮我找个工作」也好）
// 都靠它说明要去哪些网站。没开自动允许时，新任务的第一份网站清单要用户点头；
// 任务开始之后每多一个站点都要再点一次头，自动允许管不到这次追加。
// 用户亲手点「允许」的网站进入允许名单（侧栏可逐个移除），以后的任务用到它们不再问；
// 自动允许只放行这一个任务，不往名单里加。一个任务新批的网站最多 SITES_MAX 个。

import { checkLoadParams, checkCallParams } from './load.js';
import { cleanApps } from './desktop-policy.js';

export const DEFAULT_ORIGIN = 'https://maker.vcorp.ai';
// 受信任的云端服务器白名单：防止商店版扩展被社工诱导连到任意第三方服务器。
export const ALLOWED_ORIGINS = [
  'https://maker.vcorp.ai',
  'https://maker.hseri.com',
];

// 远端能调的命令。tabs 的子动作另外管（见 checkCommand）。
export const CLOUD_CMDS = new Set([
  'tabs', 'navigate', 'snapshot', 'click', 'type', 'fill', 'select', 'key', 'scroll',
  'wait', 'read_text', 'query', 'read', 'screenshot', 'upload', 'act', 'ask', 'status', 'sites',
  // 本地文件夹：只读、按任务批准、扩展名白名单。读文件在 service worker 里做，
  // 选文件夹和重新授权只能发生在扩展自己的页面（见 folders.js 顶部的结论）。
  'folders', 'fs_list', 'fs_read', 'fs_write',
  // 能力包：只能按名字装扩展包里自带的包、按白名单调 action，payload 是纯数据（见 load.js）。
  // 这是云端拿到「有类型的站点能力」的唯一途径，eval 依旧没有。
  'load', 'call',
  // 桌面：经同机的原生宿主转给 agent-desktop。按任务批准应用（apps），规矩在 desktop-policy.js；
  // 用户没在侧栏里启用桌面能力时宿主根本连不上，这几条只会报「没有桌面设备」。
  'desktop', 'apps', 'devices',
  // 桌面完全模式：跑命令、读写文件。开关在用户本机，宿主每条现查；没开时这两条只会报 FULL_OFF
  'shell', 'file',
  // 取媒体字节：用户浏览器带着自己的登录取一段视频/音频/切片，原样传到配对服务器的一次性地址。
  // 不是 fetch：只 GET、只认本任务允许的网站、响应必须是媒体（mediaBody），JSON/HTML 一律不出门。
  // Cookie 由 Chrome 自己附在请求上，扩展不读它，也不会把它放进任何结果。
  'media_pull',
  // 站点经验笔记：这个浏览器上、这个网站怎么操作更快更稳，纯文本，存在扩展自己的存储里。
  // 只能读写本任务允许的网站；侧栏里用户能看、能删。不是代码，不会被执行。
  'notes',
  // 系统桌面通知：通过 Chrome 原生通知弹出提醒，不依赖桌面应用插件；url 必须在允许站点内。
  'notify',
]);

export const NOTIFY_MAX = 20;

// ---------- 站点申请 ----------

export const SITES_MAX = 20;

// 这些「后缀」底下是千千万万个别人的网站，批准了它等于批准了全部
const SHARED_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'com.hk', 'com.tw', 'org.tw', 'com.sg',
  'co.uk', 'org.uk', 'ac.uk', 'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'com.au', 'net.au', 'co.nz', 'com.br',
  'github.io', 'gitee.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'herokuapp.com',
  'blogspot.com', 'appspot.com', 'web.app', 'firebaseapp.com', 'azurewebsites.net', 'cloudfront.net',
]);

// 「zhipin.com」「https://www.zhipin.com/web/geek/job」→ 'zhipin.com'；不像一个公网站点就 null。
// www. 去掉：批准的是这个站点，含它的子域。IP、localhost、单段名、共享后缀一律不收。
export function normalizeSite(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  let h = u.hostname.replace(/\.$/, '');
  if (h.startsWith('www.')) h = h.slice(4);
  if (h.length > 253 || !h.includes('.')) return null;
  if (/^[\d.]+$/.test(h) || h.includes(':') || h.startsWith('[')) return null;
  if (!h.split('.').every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
  if (/^\d+$/.test(h.split('.').at(-1))) return null;
  if (SHARED_SUFFIXES.has(h) || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return null;
  return h;
}

// 一份申请清单 → 去重、合规、限量的站点；不合规的另列出来告诉 agent
export function cleanSites(list) {
  const ok = [];
  const bad = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const h = normalizeSite(raw);
    if (!h) { bad.push(String(raw).slice(0, 80)); continue; }
    if (!ok.includes(h)) ok.push(h);
  }
  return { sites: ok.slice(0, SITES_MAX), bad };
}

// act 里允许出现的步骤
const ACT_STEPS = new Set(['click', 'type', 'fill', 'select', 'key', 'scroll', 'wait', 'navigate', 'read', 'assert', 'if', 'repeat']);

// 命令额度，防失控循环把账号刷进风控。按网站分开算：一个平台卡死在循环里，只用完它自己的额度，
// 同一个任务里别的平台照常做（一次发十几个平台的任务就是这么用完的）。总数兜底。
export const TASK_CMD_CAP = 24000;       // 一个任务所有命令加起来
export const SITE_CMD_CAP = 5000;        // 一个任务里落在同一个网站上的命令
export const TASK_IDLE_MS = 3 * 3600e3;  // 批准过的任务闲置 3 小时作废，下次要重新点头
export const MEDIA_MAX = 2 * 1024 ** 3;  // 素材上限，与 maker 那侧的上传上限一致
// 页面取一份素材的硬上限：按 50KB/s 估（最低 5 分钟，封顶 15 分钟），留在服务器 20 分钟的媒体命令超时之内。
// 真正防卡死靠下方的 MEDIA_STALL_MS（停住才放弃，只要还在来字节就不杀）。
export const MEDIA_FETCH_MAX_MS = 15 * 60 * 1000;
export const mediaFetchMs = (size) => Math.min(Math.max(5 * 60 * 1000, Math.ceil(size / 1048576) * 20000), MEDIA_FETCH_MAX_MS);
// 取素材 / 往文件夹写素材：用户的跨国线路可能只有几十~百 KB/s，按速度估会误杀。
// 只在这么久一个字节都没来时放弃，总时长封顶 15 分钟（服务器的媒体命令超时是 20 分钟）。
export const MEDIA_STALL_MS = 60000;
export const MEDIA_WRITE_MAX_MS = 15 * 60 * 1000;

// 本地文件夹。数字和 opus-video-maker/extlink.js 的 PULL_MAX 必须一致：
// 扩展拒绝超限的文件，服务器拒绝超限的上传，两边对不齐就会一截一放。
export const FS_FILE_MAX = 100 * 1024 * 1024;    // 单个文件
export const FS_TASK_MAX = 256 * 1024 * 1024;    // 一个任务累计读走的字节
export const FS_LIST_MAX = 2000;                 // 一次列出的条目
export const FS_DEPTH_MAX = 8;
export const FS_FOLDERS_MAX = 8;                 // 一个浏览器最多挂这么多个；一个任务也最多批准这么多个
export const FS_EXTS = new Set([
  '.md', '.markdown', '.txt', '.pdf', '.docx', '.xlsx', '.pptx', '.csv', '.json', '.html', '.htm',
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.tbz2', '.xz', '.txz', '.7z', '.rar', '.zst',
]);
// 写进用户文件夹的文件：能读的文档、图片、常见压缩包（不含 .html/.htm，防双击执行脚本），加上音视频和字幕。
// 可执行文件、脚本、快捷方式、HTML、SVG 一律不写——它们放进用户的文件夹后，双击就能跑。
export const FS_WRITE_EXTS = new Set([
  ...[...FS_EXTS].filter((ext) => ext !== '.html' && ext !== '.htm'),
  '.mp4', '.mov', '.webm', '.mkv', '.m4v', '.m4a', '.mp3', '.wav', '.aac', '.flac', '.ogg', '.opus',
  '.srt', '.vtt', '.ass',
]);
const FS_SKIP = new Set(['node_modules', '__pycache__', '.git', '.venv']);

const err = (code, message) => Object.assign(new Error(message), { code });

// 配对的服务器地址：只收 https，开发时允许本机 http。路径、账号、端口外的东西一律不认。
export function normalizeOrigin(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password) return null;
  return u.origin;
}

export function isLocalOrigin(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return false; }
  return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

// 实际配对用的地址校验：必须落在受信任白名单（含当前包的 DEFAULT_ORIGIN）；
// 仅 unpacked 开发者模式（allowLocal=true）额外放行本机 localhost / 127.0.0.1 / [::1]。
export function allowedOrigins(allowed = ALLOWED_ORIGINS, fallback = DEFAULT_ORIGIN) {
  const out = [];
  for (const raw of [fallback, ...(allowed || [])]) {
    const o = normalizeOrigin(raw);
    if (o && !out.includes(o)) out.push(o);
  }
  return out;
}

export function resolveOrigin(raw, { allowLocal = false, allowed = ALLOWED_ORIGINS, fallback = DEFAULT_ORIGIN } = {}) {
  const o = normalizeOrigin(raw);
  if (!o) return null;
  if (allowLocal && isLocalOrigin(o)) return o;
  return allowedOrigins(allowed, fallback).includes(o) ? o : null;
}

// 自动识别用户当前使用的白名单服务：
// 1) 当前激活标签页命中的白名单服务
// 2) 唯一已登录的白名单服务
// 3) 多个已登录时，优先选已打开标签页里的那个，否则按白名单顺序取第一个
// 4) 都没登录但有打开的白名单标签页，选该标签页
// 5) 否则回退到 DEFAULT_ORIGIN
export function pickDetectedOrigin({ activeUrl = '', tabUrls = [], loggedIn = [], allowed = ALLOWED_ORIGINS, fallback = DEFAULT_ORIGIN } = {}) {
  const list = allowedOrigins(allowed, fallback);
  const allowSet = new Set(list);
  const originOf = (u) => {
    const o = normalizeOrigin(u);
    return o && allowSet.has(o) ? o : null;
  };
  const active = originOf(activeUrl);
  if (active) return { origin: active, reason: 'active-tab' };

  const signed = [];
  for (const u of loggedIn || []) {
    const o = originOf(u);
    if (o && !signed.includes(o)) signed.push(o);
  }
  const signedSet = new Set(signed);
  const openTabs = [];
  for (const u of tabUrls || []) {
    const o = originOf(u);
    if (o && !openTabs.includes(o)) openTabs.push(o);
  }

  if (signed.length === 1) return { origin: signed[0], reason: 'logged-in' };
  if (signed.length > 1) {
    const hit = openTabs.find((o) => signedSet.has(o));
    if (hit) return { origin: hit, reason: 'logged-in-tab' };
    return { origin: list.find((o) => signedSet.has(o)) || signed[0], reason: 'logged-in' };
  }
  if (openTabs.length) return { origin: openTabs[0], reason: 'open-tab' };
  return { origin: list[0] || DEFAULT_ORIGIN, reason: 'default' };
}

// 核对当前浏览器的网页登录态（/api/me 返回的 user）是否与已配对的账号一致：
// 未登录、账号已停用、或网页已切到其他账号时，一律不允许扩展继续连着旧账号。
export function matchWebSession(pairedAccount, meUser) {
  if (!meUser || typeof meUser !== 'object') return { ok: false, reason: 'logged_out', current: '' };
  const current = String(meUser.username || meUser.email || meUser.name || meUser.id || '').trim();
  if (meUser.disabled) return { ok: false, reason: 'disabled', current };
  const paired = String(pairedAccount || '').trim();
  if (!paired) return { ok: true, reason: 'ok', current };
  const ids = [meUser.username, meUser.id, meUser.email, meUser.name]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean);
  if (!ids.includes(paired.toLowerCase())) {
    return { ok: false, reason: 'account_mismatch', current };
  }
  return { ok: true, reason: 'ok', current };
}

// 侧栏顶部状态胶囊：本机桥未连接时，如果已配对云端，应直接反映云端真实状态
// （如网页已登出、账号不一致、连接中），而不是一律退回红灯「未连接」。
export function cloudPillState(cloud, lang = 'zh') {
  if (!cloud?.paired) return null;
  const zh = lang !== 'en';
  const state = String(cloud.state || 'off');
  const code = String(cloud.code || '');
  const msg = String(cloud.message || '');
  if (state === 'online') return { dot: 'ok', text: zh ? '已连接' : 'Connected', action: 'details' };
  if (state === 'connecting') return { dot: 'warn', text: zh ? '连接中…' : 'Connecting…', action: 'cloud' };
  if (state === 'paused') {
    if (code === 'logged_out' || msg.includes('网页已登出')) {
      return { dot: 'warn', text: zh ? '网页已登出' : 'Web signed out', action: 'login', origin: cloud.origin || '' };
    }
    if (code === 'account_mismatch' || msg.includes('切换为')) {
      return { dot: 'warn', text: zh ? '账号不一致' : 'Account mismatch', action: 'cloud', origin: cloud.origin || '' };
    }
    if (code === 'disabled' || msg.includes('已停用')) {
      return { dot: 'bad', text: zh ? '账号已停用' : 'Account disabled', action: 'cloud', origin: cloud.origin || '' };
    }
    return { dot: 'warn', text: zh ? '云端已暂停' : 'Cloud paused', action: 'cloud' };
  }
  if (state === 'error') return { dot: 'bad', text: zh ? '云端连接失败' : 'Cloud error', action: 'cloud' };
  return { dot: 'warn', text: zh ? '检查登录态…' : 'Checking session…', action: 'cloud' };
}

export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

export const hostMatches = (host, root) => host === root || host.endsWith('.' + root);

// 一条命令算在哪个网站上：落在任务网站里的，算进最短的那个根域（子域、登录跳转都归同一家）；
// 名单外的按主机名。没有主机名（空白页、不碰页面的命令）不算任何网站，只计总数。
export function cmdSite(host, roots) {
  if (!host) return '';
  let best = '';
  for (const r of roots || []) if (hostMatches(host, r) && (!best || r.length < best.length)) best = r;
  return best || host;
}

// 计数已经加上这一条之后再查：超了就拒。
export function cmdBudget(task, site) {
  if (task.count > TASK_CMD_CAP) return `一个任务最多 ${TASK_CMD_CAP} 条命令，已经用完`;
  if (site && (task.siteCount?.[site] || 0) > SITE_CMD_CAP) {
    return `这个任务在 ${site} 上最多 ${SITE_CMD_CAP} 条命令，已经用完。只是这个网站停了：在报告里写明，别的网站接着做`;
  }
  return '';
}

// 允许名单：用户点过「允许」的根域。读存储时也过一遍，坏数据不进白名单。
export function cleanAllowList(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const h = normalizeSite(raw);
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

// 一个任务实际能停的根域：允许名单，加上这个任务里批准过的网站。
export function taskHosts(task, allow = []) {
  return [...new Set([...cleanAllowList(allow), ...(task?.sites || [])])];
}

// 一份申请里，哪些还要问用户。
// covered 是允许名单：申请的站点被某个根域盖住（含子域）就不用问。
// 已经批准或拒绝过的不重复问。本任务新批的网站总数不超过 SITES_MAX，多出来的放 overflow。
export function sitesToAsk(add, { covered = [], sites = [], refused = [] } = {}) {
  const have = new Set(sites);
  const no = new Set(refused);
  const byList = [];
  const fresh = [];
  const seen = new Set();
  for (const h of Array.isArray(add) ? add : []) {
    if (typeof h !== 'string' || seen.has(h)) continue;
    seen.add(h);
    if (covered.some((root) => hostMatches(h, root))) { byList.push(h); continue; }
    if (have.has(h) || no.has(h)) continue;
    fresh.push(h);
  }
  const room = Math.max(0, SITES_MAX - sites.length);
  return { ask: fresh.slice(0, room), covered: byList, overflow: fresh.slice(room) };
}

// 一个页面地址在不在白名单里。about:blank 是新开标签页的出生地，放行；
// 其它非 http(s) 一律不行（chrome://、file://、data:、javascript: 都在这里被挡）。
export function urlAllowed(url, hosts) {
  if (url === 'about:blank' || url === '') return true;
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return hosts.some((root) => hostMatches(h, root));
}

// 显示名是用户自己起的，不是磁盘路径。不要斜杠，这样它才能当成本地目录名，也才能安全地报给服务器。
export function cleanFolderName(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 40 || s === '.' || s === '..') return null;
  if (/[\\/\x00-\x1f]/.test(s)) return null;
  return s;
}

export function cleanFolderNames(list) {
  const ok = [];
  const bad = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const name = cleanFolderName(raw);
    if (!name) { bad.push(String(raw).slice(0, 80)); continue; }
    if (!ok.includes(name)) ok.push(name);
  }
  return { names: ok.slice(0, FS_FOLDERS_MAX), bad };
}

// 已经允许、已经拒绝的不再问。空名单就是「先告诉我挂了哪些」，什么都不问。
// 挂载文件夹就是用户把它分享出来；打开「自动允许新任务」时，挂着的文件夹直接放行（grant），
// 和任务一开始的网站一样不再逐个问。没打开时照旧进 ask。
export function foldersToAsk(use, { granted = [], refused = [], auto = false } = {}) {
  const have = new Set(granted);
  const no = new Set(refused);
  const ask = [];
  const grant = [];
  const already = [];
  const denied = [];
  for (const name of Array.isArray(use) ? use : []) {
    if (typeof name !== 'string') continue;
    if (have.has(name)) { if (!already.includes(name)) already.push(name); continue; }
    if (no.has(name)) { if (!denied.includes(name)) denied.push(name); continue; }
    const to = auto ? grant : ask;
    if (!to.includes(name)) to.push(name);
  }
  return { ask, grant, already, refused: denied };
}

// 相对路径。'' 是文件夹根；不合法返回 null（和根区分开）。
// 不收绝对路径、反斜杠、.. 和控制字符——服务器被攻破时这是唯一一道路径闸。
export function normalizeRelPath(raw) {
  const s = String(raw ?? '');
  // 冒号挡掉 Windows 盘符（C:/...）和 NTFS 流。句柄只能按名字往下走，盘符在这里没有意义。
  if (s.includes('\\') || s.includes(':') || /[\x00-\x1f]/.test(s) || s.startsWith('/')) return null;
  const parts = s.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  return parts.join('/');
}

export const skipEntry = (name) => !name || name.startsWith('.') || FS_SKIP.has(name);

export function fileAllowed(name) {
  const base = String(name || '').split('/').pop();
  if (!base || base.startsWith('.')) return false;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  return FS_EXTS.has(base.slice(dot).toLowerCase());
}

export function localUploadAllowed(name) {
  const base = String(name || '').split('/').pop();
  if (!base || base.startsWith('.')) return false;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  return FS_WRITE_EXTS.has(base.slice(dot).toLowerCase());
}

export function writeAllowed(name) {
  const base = String(name || '').split('/').pop();
  if (!base || base.startsWith('.') || base.length > 160) return false;
  if (/[<>:"|?*\x00-\x1f]/.test(base) || /[. ]$/.test(base)) return false;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  return FS_WRITE_EXTS.has(base.slice(dot).toLowerCase());
}

// 只支持 *（一段里）和 **（跨目录）。不解释 shell，不接收 ..；合并连续通配并限制数量防 ReDoS。
export function matchGlob(rel, glob) {
  const g = String(glob || '').trim();
  if (!g) return true;
  const s = g.replace(/\\/g, '/').replace(/\*{3,}/g, '**').replace(/(?:\*\*\/){2,}/g, '**/');
  let re = '';
  let wild = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '*' && s[i + 1] === '*') {
      if (++wild > 6) return false;
      if (s[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
      else { re += '.*'; i += 1; }
    } else if (s[i] === '*') {
      if (++wild > 6) return false;
      re += '[^/]*';
    } else if (s[i] === '?') re += '[^/]';
    else re += s[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(rel);
}

// 文件字节只能上传到配对服务器的一次性地址。和 mediaAllowed 同一条理由：
// 不然服务器会让扩展把用户的文件 PUT 到攻击者的主机上。
export function pullUrlAllowed(url, origin) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.origin === origin && /^\/api\/ext\/pull\/[A-Za-z0-9_-]{16,64}$/.test(u.pathname)
    && !u.username && !u.password && !u.search && !u.hash;
}

// ---------- 取媒体字节（media_pull） ----------

// 一次最多取这么多：和服务器的 PULL_MAX 一致。更大的文件由沙箱按 Range 分段取。
export const PULL_CHUNK_MAX = 32 * 1024 * 1024;
// 一个任务累计取走的媒体字节。2 小时的 1080p 也就几 GB，再多就是失控循环。
export const PULL_TASK_MAX = 8 * 1024 ** 3;
export const PULL_FETCH_MS = 10 * 60 * 1000;

// 只收 http(s)、不带账号密码、在本任务允许的网站上的地址。about:blank 在这里没有意义。
export function pullSourceAllowed(url, hosts) {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  return urlAllowed(url, hosts);
}

// 响应是不是媒体。这是 media_pull 和 fetch 的分界线：服务器被攻破时，
// 它会想借用户的登录读私信、订单、个人资料接口——那些都是 JSON/HTML/protobuf。
// head 是响应体开头的字节（最多 1KB）。清单（m3u8/mpd/ism）是文本，按内容认；
// 其余必须是二进制：类型不是文本/接口类，开头也不像 JSON、HTML。
const TEXTY_TYPE = /json|html|javascript|ecmascript|protobuf|grpc|x-www-form|graphql|text\/(?!plain)|\+xml|\/xml/i;
export function mediaBody(contentType, head) {
  const bytes = head instanceof Uint8Array ? head : new Uint8Array(head || []);
  let text = '';
  for (let i = 0; i < Math.min(bytes.length, 1024); i++) text += String.fromCharCode(bytes[i]);
  const lead = text.replace(/^(?:\uFEFF|\xEF\xBB\xBF)/, '').trimStart();
  if (lead.startsWith('#EXTM3U')) return { ok: true, kind: 'hls' };
  if (/^<\?xml[^>]*>\s*(?:<!--[\s\S]*?-->\s*)*<MPD[\s>]/.test(lead) || lead.startsWith('<MPD')) return { ok: true, kind: 'dash' };
  if (/^<\?xml[^>]*>\s*<SmoothStreamingMedia[\s>]/.test(lead) || lead.startsWith('<SmoothStreamingMedia')) return { ok: true, kind: 'ism' };
  // 接口和网页是可打印文本；密钥、切片是随机字节，开头碰巧是 { 也不算
  const sample = bytes.subarray(0, Math.min(bytes.length, 256));
  let printable = 0;
  for (const c of sample) if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c >= 0xC2) printable++;
  const texty = sample.length > 0 && printable / sample.length > 0.9;
  if (texty && (/^[\[{<]/.test(lead) || /^\)\]\}'/.test(lead))) return { ok: false, why: '响应像接口数据或网页，不是媒体' };
  const ct = String(contentType || '').toLowerCase();
  if (TEXTY_TYPE.test(ct)) return { ok: false, why: `响应类型是 ${ct.slice(0, 60)}，不是媒体` };
  if (/^text\/plain/.test(ct) && /^[\x09\x0a\x0d\x20-\x7e]*$/.test(text.slice(0, 256))) {
    return { ok: false, why: '响应是纯文本，不是媒体' };
  }
  return { ok: true, kind: 'binary' };
}

// 素材地址必须指回配对的那台服务器的素材接口——扩展只从那里取文件
export function mediaAllowed(url, origin) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.origin === origin && u.pathname.startsWith('/api/ext/media/') && !u.username && !u.password;
}

// 一条新任务开场时的批准状态。sites 是信封上一开始的网站清单（已清洗），covered 是允许名单。
// 名单里已有的放进 use，只给用户看；名单外的放进 ask，点「允许」才写进名单。
// 有网站的任务没开自动允许就要用户点头，哪怕网站全在名单里：每个任务都要一次同意。
// auto 打开：直接 approved，名单外的网站只给这个任务（写入 sites，不进名单），
// 也不要留在 ask，否则紧接着的 sites 命令会把同一份清单再问一遍。
// auto 盖不住任务开始之后追加的网站（sitesToAsk）和文件夹（foldersToAsk）。
// 没有网站的任务本来就是 approved（只能申请文件夹，文件夹仍另批）。
export function initialTask({ sites = [], covered = [], auto = false } = {}) {
  const list = Array.isArray(sites) ? sites.slice() : [];
  const use = list.filter((h) => covered.some((root) => hostMatches(h, root)));
  const fresh = list.filter((h) => !use.includes(h));
  if (!list.length) return { state: 'approved', sites: [], ask: [], use: [] };
  return auto
    ? { state: 'approved', sites: fresh, ask: [], use }
    : { state: 'pending', sites: [], ask: fresh, use };
}

// act 剧本静态检查：每一步都要是允许的动作，导航目标都要在白名单里。
// 嵌套（if/repeat）一起查——不查的话，危险步骤藏一层就能混过去。
function checkSteps(steps, hosts, depth = 0) {
  if (!Array.isArray(steps)) throw err('CLOUD_DENIED', 'act 的 steps 必须是数组');
  if (depth > 3) throw err('CLOUD_DENIED', 'act 嵌套太深');
  for (const st of steps) {
    if (!st || typeof st !== 'object') throw err('CLOUD_DENIED', 'act 的步骤必须是对象');
    if (!ACT_STEPS.has(st.do)) throw err('CLOUD_DENIED', `云端任务的 act 里不能用 ${JSON.stringify(st.do)}`);
    if (st.do === 'navigate' && st.url !== undefined && !urlAllowed(st.url, hosts)) {
      throw err('CLOUD_DENIED', `不在本任务允许的网站上：${hostOf(st.url) || st.url}`);
    }
    if (st.do === 'if') { checkSteps(st.then || [], hosts, depth + 1); checkSteps(st.else || [], hosts, depth + 1); }
    if (st.do === 'repeat') checkSteps(st.steps || [], hosts, depth + 1);
  }
}

// 审一条云端命令。返回清洗过的参数（只留安全的字段、补上强制值），不合规直接抛。
// tabId 不在这里管——它由 cloud.js 按「这个任务自己开过哪些页」单独核对。
// 云端 eval 一次最多带这么长的代码
export const EVAL_MAX = 200000;

// 一个网站的经验笔记最长这么多字：够写清流程和坑，又不会撑爆模型的上下文
export const NOTES_MAX = 8000;

// 共享任务：配对的服务器替组织里的另一个人用这个浏览器生成（opus-video-maker 的共享 Flow）。
// 信封上带 share:{app, for}。它只能在共享的那个网站上做生成要用的那几种动作——不读本机文件、
// 不碰桌面、不跑脚本、不申请别的网站，用户「允许替组织成员生成」的开关也只放行这种任务。
export const SHARE_SITES = ['flow.google.com'];
const SHARE_CMDS = new Set(['tabs', 'navigate', 'snapshot', 'screenshot', 'click', 'fill', 'type', 'key', 'scroll', 'read_text', 'query', 'load', 'call', 'upload']);
const SHARE_PACKS = { 'flow.google.com': 'flow' };

// 信封 → { app, for, site } 或 null（不是共享任务）。是共享任务但不合规矩就抛 CLOUD_DENIED。
export function shareOf(job) {
  if (!job?.share) return null;
  const s = job.share;
  const app = String(s.app || '').slice(0, 64);
  const who = String(s.for || '').slice(0, 40);
  const { sites } = cleanSites(job.sites);
  if (!app || !who || sites.length !== 1 || !SHARE_SITES.includes(sites[0])) {
    throw err('CLOUD_DENIED', '共享任务只能用一个共享的网站');
  }
  return { app, for: who, site: sites[0] };
}

// 服务器推来的「这个账号共享了什么」，只用来显示：字段收窄、截短，最多 20 条。
export function cleanShares(v) {
  if (!Array.isArray(v)) return [];
  const str = (x, n) => String(x ?? '').slice(0, n);
  const int = (x) => (Number.isInteger(x) && x >= 0 ? x : null);
  return v.slice(0, 20).filter((a) => a && typeof a === 'object').map((a) => ({
    id: str(a.id, 64), title: str(a.title, 60) || '共享',
    caps: (Array.isArray(a.caps) ? a.caps : []).slice(0, 8).map((c) => str(c, 40)),
    enabled: a.enabled !== false,
    orgs: (Array.isArray(a.orgs) ? a.orgs : []).slice(0, 20).map((o) => str(o, 40)),
    usedToday: int(a.usedToday) ?? 0, dailyMax: int(a.dailyMax),
    hours: Array.isArray(a.hours) && a.hours.length === 2 && a.hours.every((h) => int(h) != null && h <= 24) ? [a.hours[0], a.hours[1]] : null,
    here: a.here !== false,
  }));
}

// 授权任务：组织里的另一个人的任务，借用户授权给他的这个浏览器做事（opus-video-maker 的共享浏览器）。
// 信封上带 grant:{id, for}。它和用户自己的任务一样操作网页，以及这个浏览器挂载的本地共享文件夹
// （就像共享者自己在自己的浏览器里操作一样，所涉及的共享目录指的就是这台浏览器的本地数据）。
// 放不放行只看「允许组织成员控制这个浏览器」和「组织成员的任务自动批准」两个开关；
// 批准的网站不进用户自己的允许名单，也用不上那份名单；碰不到命令行、任意文件、通知和手机；
// 不能改写这个浏览器的经验笔记（那是用户自己的任务要读的）。
// 电脑（desktop、apps）要两边都同意：服务器上的授权勾了「电脑」（信封 grant.desktop），用户在扩展里
// 也打开了「允许组织成员操作这台电脑」。应用照样每个任务逐个由用户批准；桌面完全模式对它不生效；
// 剪贴板和通知不用批准应用就能读写，对授权任务一律不开放。
const GRANT_BLOCKED = new Set(['desktop', 'apps', 'shell', 'file', 'phone', 'notify']);
const GRANT_DESK = new Set(['desktop', 'apps']);
const GRANT_DESK_BLOCKED = new Set(['clipboard-get', 'clipboard-set', 'list-notifications', 'notification-action']);

// 信封 → { id, for, desktop } 或 null（不是授权任务）。
export function grantOf(job) {
  if (!job?.grant) return null;
  const id = String(job.grant.id || '').slice(0, 64);
  const who = String(job.grant.for || '').slice(0, 40);
  if (!id || !who) throw err('CLOUD_DENIED', '授权任务要说明是谁的');
  return { id, for: who, desktop: job.grant.desktop === true };
}

// grant：这条命令信封上的授权（服务器当下的范围）；deskOk：用户打开了「允许组织成员操作这台电脑」。
export function checkGrantCommand(cmd, params, grant = null, { deskOk = false } = {}) {
  if (GRANT_DESK.has(cmd)) {
    if (!grant?.desktop) throw err('GRANT_SCOPE', `这是组织成员借用的浏览器，主人只授权了网页，不能用 ${cmd}`);
    if (!deskOk) throw err('GRANT_OFF', '这台电脑的主人没有在扩展里打开「允许组织成员操作这台电脑」。不要重试，只做网页上的事。');
    if (cmd === 'desktop' && (Array.isArray(params?.argv) || GRANT_DESK_BLOCKED.has(String(params?.cmd || '')))) {
      throw err('GRANT_SCOPE', `借用的电脑上不能用 desktop ${Array.isArray(params?.argv) ? 'argv' : params.cmd}：剪贴板、通知和原样命令不开放`);
    }
    return;
  }
  if (GRANT_BLOCKED.has(cmd)) throw err('GRANT_SCOPE', `这是组织成员借用的浏览器，不能用 ${cmd}：命令行、文件、通知和手机不开放`);
  if (cmd === 'notes' && params?.save !== undefined) throw err('GRANT_SCOPE', '借用的浏览器上只能读经验笔记，不能改写');
}

// 共享任务的一条命令：不在名单上的一律拒绝；能力包只能是那个网站的；开标签页只能开在那个网站。
export function checkShareCommand(cmd, params, share) {
  if (!SHARE_CMDS.has(cmd)) throw err('CLOUD_DENIED', `替别人生成的任务不能用 ${cmd}`);
  const p = params && typeof params === 'object' ? params : {};
  if ((cmd === 'load' || cmd === 'call') && p.name !== SHARE_PACKS[share.site]) throw err('CLOUD_DENIED', '替别人生成的任务只能用这个网站自己的能力包');
  if (cmd === 'tabs' && p.action !== 'new') throw err('CLOUD_DENIED', '替别人生成的任务只能新开标签页');
  if ((cmd === 'tabs' || cmd === 'navigate') && !urlAllowed(p.url, [share.site])) throw err('CLOUD_DENIED', `不在共享的网站上：${hostOf(p.url) || p.url}`);
}

export function checkCommand(cmd, params, { hosts, origin, allowEval = false }) {
  if (cmd === 'eval') {
    if (!allowEval) throw err('CLOUD_DENIED', '用户在扩展侧栏关掉了「允许云端执行脚本」，eval 用不了；改用 snapshot / click / fill');
    const src = String(params?.expr ?? params?.code ?? '');
    if (!src.trim()) throw err('CLOUD_DENIED', 'eval 需要 expr：一段 JS 表达式或语句');
    if (src.length > EVAL_MAX) throw err('CLOUD_DENIED', `eval 的代码超过 ${EVAL_MAX} 字符`);
    const maxLength = Math.min(Math.max(Number(params?.maxLength) || 20000, 1000), 400000);
    return { expr: src, maxLength };
  }
  if (!CLOUD_CMDS.has(cmd)) throw err('CLOUD_DENIED', `云端任务不能调用 ${cmd}`);
  const p = { ...(params && typeof params === 'object' ? params : {}) };
  delete p.tabId;   // tabId 只能出现在信封上，由 cloud.js 核对归属

  switch (cmd) {
    case 'tabs': {
      if (p.action == null || p.action === '') throw err('BAD_PARAMS', 'tabs 需要 action（new / list / select / close）');
      if (!['new', 'list', 'select', 'close'].includes(p.action)) throw err('CLOUD_DENIED', `tabs 不支持 ${p.action}`);
      if (p.action === 'new' && p.url !== undefined && !urlAllowed(p.url, hosts)) {
        throw err('CLOUD_DENIED', `不在本任务允许的网站上：${hostOf(p.url) || p.url}`);
      }
      p.focus = false;   // 后台干活，不抢用户的视线
      return p;
    }
    case 'navigate': {
      if (p.url !== undefined) {
        if (!urlAllowed(p.url, hosts)) throw err('CLOUD_DENIED', `不在本任务允许的网站上：${hostOf(p.url) || p.url}`);
      } else if (!['back', 'forward', 'reload'].includes(p.action || 'reload')) {
        throw err('CLOUD_DENIED', `navigate 不支持 ${p.action}`);
      }
      return p;
    }
    case 'act': {
      checkSteps(p.steps, hosts);
      // 批处理不代做提交/支付/删除——发布按钮也在其列，必须单独 click 一次，
      // 那一下有自己的效果证据，审计日志里也独立可查
      p.allowSensitive = false;
      return p;
    }
    case 'upload': {
      // 允许两种来源：
      //   1. local: { folder, path } — 从本浏览器已挂载且本任务已批准的本地文件夹直传网页，不绕道云端；
      //   2. media: { url, name, type, size } — 配对服务器上的素材 URL。
      // 本机任意磁盘 path / base64 是本机那条路的参数，云端一个都不收。
      if (p.local !== undefined) {
        if (!p.local || typeof p.local !== 'object') throw err('CLOUD_DENIED', 'upload.local 必须是 { folder, path }');
        const folder = cleanFolderName(p.local.folder);
        if (!folder) throw err('CLOUD_DENIED', 'upload.local 要给 folder：文件夹的显示名');
        const rel = normalizeRelPath(p.local.path ?? '');
        if (!rel) throw err('CLOUD_DENIED', 'upload.local 要给文件的 path');
        if (rel.split('/').some(skipEntry)) throw err('CLOUD_DENIED', `不上传隐藏目录里的文件：${rel}`);
        const base = rel.split('/').pop();
        if (!localUploadAllowed(base)) throw err('CLOUD_DENIED', `不上传这种本地文件：${base}`);
        return {
          local: { folder, path: rel },
          ...(typeof p.selector === 'string' ? { selector: p.selector } : {}),
          ...(typeof p.dropSelector === 'string' ? { dropSelector: p.dropSelector } : {}),
        };
      }
      const m = p.media;
      if (!m || typeof m !== 'object' || !mediaAllowed(m.url, origin)) {
        throw err('CLOUD_DENIED', 'upload 只能用配对服务器上的素材（media.url）或已挂载的本地文件夹（local）');
      }
      const size = Number(m.size);
      if (!Number.isFinite(size) || size <= 0 || size > MEDIA_MAX) throw err('CLOUD_DENIED', '素材大小不对');
      const name = String(m.name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120);
      if (!name || name.startsWith('.')) throw err('CLOUD_DENIED', '素材文件名不对');
      return {
        media: { url: m.url, name, type: String(m.type || 'application/octet-stream').slice(0, 80), size },
        ...(typeof p.selector === 'string' ? { selector: p.selector } : {}),
        ...(typeof p.dropSelector === 'string' ? { dropSelector: p.dropSelector } : {}),
      };
    }
    case 'wait': {
      const hasFor = p.for !== undefined && p.for !== null && p.for !== '';
      if (!hasFor && p.ms !== undefined) {
        const ms = Number(p.ms);
        if (!Number.isFinite(ms) || ms < 0) throw err('BAD_PARAMS', 'wait 的 ms 必须是非负数字（毫秒）');
        return { ms: Math.min(Math.round(ms), 30000) };
      }
      if (!['selector', 'text', 'idle'].includes(p.for)) {
        throw err('BAD_PARAMS', `wait 需要 for（"selector" | "text" | "idle"，其中 selector/text 需传 value）或 ms（毫秒数，上限 30000），收到：${JSON.stringify(p.for)}`);
      }
      if ((p.for === 'selector' || p.for === 'text') && (typeof p.value !== 'string' || !p.value)) {
        throw err('BAD_PARAMS', `wait for="${p.for}" 需要非空字符串 value`);
      }
      return { for: p.for, ...(p.value !== undefined ? { value: p.value } : {}), ...(p.timeout !== undefined ? { timeout: p.timeout } : {}) };
    }
    case 'screenshot':
      delete p.focus;    // 只走 CDP 截后台页；退回老路要切前台，那会截到用户正在看的东西
      return p;
    case 'ask':
      p.timeout = Math.min(Math.max(Number(p.timeout) || 300000, 5000), 600000);
      // 只有对外动作的确认可以被免确认开关跳过。别的值（含没写）一律当成人必须在场：
      // 扫码、验证码、滑块不能因为用户开了开关就被静默放行。
      if (p.kind !== 'confirm') delete p.kind;
      return p;
    case 'sites': {
      const { sites, bad } = cleanSites(p.add);
      if (!sites.length && !bad.length) throw err('CLOUD_DENIED', 'sites 要给 add：要访问的网站，如 ["zhipin.com"]');
      return { add: sites, bad, reason: String(p.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
    }
    case 'apps': {
      // add 可以是空的：那是在问「本任务能操作哪些应用」
      const { apps, bad, overflow } = cleanApps(p.add);
      return { add: apps, bad, overflow, reason: String(p.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
    }
    // desktop 的参数要对着本任务的应用和快照户口审，在 cloud.js 里过 checkDesktop
    case 'desktop':
      return p;
    case 'devices':
      return {};
    // 原样交给宿主，由完全模式开关决定能不能跑
    case 'shell':
      if (typeof p.command !== 'string' || !p.command.trim()) throw err('CLOUD_DENIED', 'shell 要给 command');
      return p;
    case 'file':
      if (typeof p.path !== 'string' || !p.path.trim()) throw err('CLOUD_DENIED', 'file 要给 path');
      return p;
    case 'folders': {
      // use 可以是空的：那是在问「这个浏览器挂了哪些」，不是在申请。
      const { names, bad } = cleanFolderNames(p.use);
      return { use: names, bad, reason: String(p.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
    }
    case 'fs_list': {
      const folder = cleanFolderName(p.folder);
      if (!folder) throw err('CLOUD_DENIED', 'fs_list 要给 folder：文件夹的显示名');
      const rel = normalizeRelPath(p.path ?? '');
      if (rel === null) throw err('CLOUD_DENIED', 'path 不合法');
      if (rel && rel.split('/').some(skipEntry)) throw err('CLOUD_DENIED', `不列出隐藏目录：${rel}`);
      const depth = Math.min(FS_DEPTH_MAX, Math.max(1, Math.floor(Number(p.depth) || 3)));
      let glob = '';
      if (p.glob !== undefined && p.glob !== '') {
        glob = String(p.glob).trim().slice(0, 200);
        if (!glob || glob.includes('..') || /[\x00-\x1f\\]/.test(glob)) throw err('CLOUD_DENIED', 'glob 不合法');
      }
      return { folder, path: rel, depth, ...(glob ? { glob } : {}) };
    }
    case 'fs_read': {
      const folder = cleanFolderName(p.folder);
      if (!folder) throw err('CLOUD_DENIED', 'fs_read 要给 folder：文件夹的显示名');
      const rel = normalizeRelPath(p.path ?? '');
      if (!rel) throw err('CLOUD_DENIED', 'fs_read 要给文件的 path');
      if (rel.split('/').some(skipEntry)) throw err('CLOUD_DENIED', `不读取隐藏目录里的文件：${rel}`);
      const base = rel.split('/').pop();
      if (skipEntry(base) || !fileAllowed(base)) throw err('CLOUD_DENIED', `不读取这种文件：${base}`);
      if (!pullUrlAllowed(p.upload?.url, origin)) throw err('CLOUD_DENIED', 'fs_read 只能把文件传到配对服务器的 /api/ext/pull/');
      return { folder, path: rel, upload: { url: p.upload.url } };
    }
    case 'fs_write': {
      // 字节从配对服务器的素材接口取，写进用户允许写入的文件夹。能不能写由 folders.js 按挂载时的勾选再查。
      const folder = cleanFolderName(p.folder);
      if (!folder) throw err('CLOUD_DENIED', 'fs_write 要给 folder：文件夹的显示名');
      const rel = normalizeRelPath(p.path ?? '');
      if (!rel) throw err('CLOUD_DENIED', 'fs_write 要给文件的 path');
      if (rel.split('/').some(skipEntry)) throw err('CLOUD_DENIED', `不写进隐藏目录：${rel}`);
      const base = rel.split('/').pop();
      if (!writeAllowed(base)) throw err('CLOUD_DENIED', `不写这种文件：${base}`);
      if (!mediaAllowed(p.media?.url, origin)) throw err('CLOUD_DENIED', 'fs_write 只能写配对服务器上的素材（media.url）');
      const size = Number(p.media.size);
      if (!Number.isInteger(size) || size <= 0 || size > MEDIA_MAX) throw err('CLOUD_DENIED', '素材大小不对');
      return { folder, path: rel, media: { url: p.media.url, size }, overwrite: p.overwrite === true };
    }
    case 'notes': {
      const site = normalizeSite(p.site);
      if (!site) throw err('CLOUD_DENIED', 'notes 要给 site：网站域名，如 "creator.xiaohongshu.com"');
      const allowed = p.save !== undefined
        ? hosts.some((root) => hostMatches(site, root))
        : hosts.some((root) => hostMatches(site, root) || hostMatches(root, site));
      if (!allowed) {
        throw err('CLOUD_DENIED', `只能读写本任务允许的网站的笔记：${site}。先用 sites 申请`);
      }
      if (p.save === undefined) return { site };
      if (typeof p.save !== 'string') throw err('CLOUD_DENIED', 'notes 的 save 是整份笔记的文本（覆盖旧的）；空字符串表示删除');
      if (p.save.length > NOTES_MAX) throw err('CLOUD_DENIED', `笔记超过 ${NOTES_MAX} 字：删掉过时的、合并重复的再存`);
      return { site, save: p.save };
    }
    case 'notify': {
      const title = String(p.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const message = String(p.message ?? p.body ?? '').replace(/\r?\n/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, 300);
      if (!title && !message) throw err('CLOUD_DENIED', 'notify 至少要给 title 或 message');
      let url = '';
      if (p.url !== undefined && p.url !== '') {
        const rawUrl = String(p.url).trim();
        if (!urlAllowed(rawUrl, hosts)) throw err('CLOUD_DENIED', `notify 的 url 不在本任务允许的网站上：${hostOf(rawUrl) || rawUrl}`);
        url = rawUrl.slice(0, 2000);
      }
      return {
        title: title || '任务通知',
        message: message || title,
        ...(url ? { url } : {}),
        urgent: p.urgent === true || p.requireInteraction === true,
      };
    }
    case 'media_pull': {
      // 只 GET 一个地址，最多带 Range 和 Referer。别的头、方法、请求体一个都不收。
      const url = String(p.url || '');
      if (url.length > 8192 || !pullSourceAllowed(url, hosts)) {
        throw err('CLOUD_DENIED', `media_pull 只能取本任务允许的网站上的地址：${hostOf(url) || url.slice(0, 80)}。CDN 域名也要先用 sites 申请`);
      }
      let referer;
      if (p.referer !== undefined && p.referer !== '') {
        referer = String(p.referer);
        if (referer.length > 2048 || !pullSourceAllowed(referer, hosts)) throw err('CLOUD_DENIED', 'referer 必须是本任务允许的网站上的地址');
      }
      let range;
      if (p.range !== undefined) {
        const [a, b] = Array.isArray(p.range) ? p.range : [p.range?.start, p.range?.end];
        if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a || b - a + 1 > PULL_CHUNK_MAX) {
          throw err('CLOUD_DENIED', `range 要给 [起, 止]（含两端），一段最多 ${PULL_CHUNK_MAX} 字节`);
        }
        range = [a, b];
      }
      if (!pullUrlAllowed(p.upload?.url, origin)) throw err('CLOUD_DENIED', 'media_pull 只能把字节传到配对服务器的 /api/ext/pull/');
      return { url, ...(referer ? { referer } : {}), ...(range ? { range } : {}), upload: { url: p.upload.url } };
    }
    case 'load':
    case 'call': {
      // 能力包的 hosts 由 background.js 对着标签页再核一遍；这里管名字、action 和 payload
      try {
        if (cmd === 'load') return { ...checkLoadParams(p), ...(p.reload === true ? { reload: true } : {}) };
        // confirm 由注册表算出来，服务器传的同名字段在这里就被丢掉了
        const { name, action, payload, timeout, confirm } = checkCallParams(p);
        // 声明了 binaryOut 的小脑交出的字节，只能传到配对服务器给的一次性 pull 槽
        if (p.upload !== undefined && !pullUrlAllowed(p.upload?.url, origin)) throw err('CLOUD_DENIED', 'call 只能把字节传到配对服务器的 /api/ext/pull/');
        return { name, action, payload, timeout, confirm, ...(p.upload ? { upload: { url: p.upload.url } } : {}) };
      } catch (e) {
        throw err('CLOUD_DENIED', e.message);
      }
    }
    default:
      return p;
  }
}

// 命令执行完、结果发回服务器之前，标签页若已经跳出白名单（点了个外链、被重定向），
// 结果里那一页的内容不能出去。只留一句说明。
export function redactOffList(url) {
  return {
    text: `⛔ 标签页跳到了本任务允许范围以外的地址（${hostOf(url) || '非网页地址'}），`
      + '内容已屏蔽，标签页已退回。回到允许的网站继续，或用 ask 请用户处理。',
    offList: true,
  };
}

// 结果瘦身：截图以外的大块数据不往回传。上限防止一份异常大的快照把通道堵死。
export const RESULT_MAX = 3 * 1024 * 1024;

// ---------- 通知 ----------
//
// 服务器推来的「你的任务怎么样了」：做完了、失败了、编排走到第几步、有事等你。只用来显示和弹桌面通知，
// 所以和 cleanShares 一样：字段收窄、截短。服务器给的地址一概不用——点开去哪一页，
// 由这里拿任务号拼在配对的那台服务器上（noticeUrl）。
export const NOTICE_KINDS = ['done', 'failed', 'needs', 'progress'];
export const NOTICES_MAX = 100;   // 侧栏里留多少条
const NOTICE_BATCH = 50;          // 一条消息最多带多少条

const oneLine = (v, max) => String(v ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const refOf = (v) => (/^[A-Za-z0-9_-]{1,64}$/.test(String(v ?? '')) ? String(v) : '');

export function cleanNotices(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const n of v.slice(0, NOTICE_BATCH)) {
    if (!n || typeof n !== 'object' || !NOTICE_KINDS.includes(n.kind)) continue;
    const id = String(n.id ?? '');
    const head = oneLine(n.head, 80);
    if (!/^[\w:.-]{1,120}$/.test(id) || !Number.isFinite(n.at) || n.at <= 0 || !head) continue;
    const item = { id, at: n.at, kind: n.kind, head, text: oneLine(n.text, 300) };
    if (refOf(n.job)) item.job = refOf(n.job);
    if (refOf(n.chain)) item.chain = refOf(n.chain);
    if (n.speak && typeof n.speak === 'object' && typeof n.speak.text === 'string' && n.speak.text.trim()) {
      const text = oneLine(n.speak.text, 160);
      if (text) {
        item.speak = {
          text,
          preset: oneLine(n.speak.preset || 'sweet_female', 32) || 'sweet_female',
          voice: oneLine(n.speak.voice || 'default', 64) || 'default',
          instructions: oneLine(n.speak.instructions || '', 200),
        };
      }
    }
    out.push(item);
  }
  return out;
}

// 新来的并进已有的：同一个 id 是同一件事的新说法（编排做完了 → 汇报写好了），替换并重新算未读。
// 一模一样又送来一遍的（重连时服务器补发）不算新的。返回 { list（新的在前）, fresh（这次真正新的） }。
export function mergeNotices(list, items, cap = NOTICES_MAX) {
  const have = new Map((Array.isArray(list) ? list : []).map((n) => [n.id, n]));
  const fresh = [];
  for (const n of items) {
    const old = have.get(n.id);
    if (old && old.at === n.at && old.head === n.head && old.text === n.text) continue;
    have.set(n.id, { ...n, read: false });
    fresh.push(n);
  }
  return { list: [...have.values()].sort((a, b) => b.at - a.at).slice(0, cap), fresh };
}

// 点一条通知去哪：编排的页面，或者任务自己的页面。本机的权限请求（local）没有地址，在侧栏里处理。
export function noticeUrl(origin, n) {
  if (!origin || !n || n.local) return '';
  if (refOf(n.chain)) return `${origin}/#chain-${refOf(n.chain)}`;
  if (refOf(n.job)) return `${origin}/advanced#${refOf(n.job)}`;
  return '';
}

// 要不要弹到桌面上：总开关默认开；「进度」可以单独关掉，只留做完、失败和等你处理的
export function popupWanted(kind, cfg) {
  if (cfg?.notify === false) return false;
  return kind !== 'progress' || cfg?.notifyProgress !== false;
}
