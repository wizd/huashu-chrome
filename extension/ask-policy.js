// 「交给 maker」的规矩 —— 纯函数，不碰 chrome.*，进 `npm test`
//
// 用户在网页上看到一条帖子、一件商品、一个视频，点一下（右键菜单、快捷键、帖子旁的 maker 图标），
// 写一句话，maker 就按这句话去办。这是配对通道上唯一一个「浏览器让云端开任务」的方向，
// 所以要防的是：**一个恶意网页替用户下命令**。防线只有一条，其余都是它的推论：
//
//   指令只从扩展自己的窗口（ask.html）来，网页碰不到那个窗口。
//
// - 网页（和跑在网页里的内容脚本）能给的只有「上下文」：链接、标题、作者、摘录。
//   上下文不是指令：这里把它裁成固定几个字段，服务器再裁一遍，并且原样标成「页面上的资料」。
// - 输入框不在页面里。它是一个独立的扩展窗口：页面的脚本进不去，盖不住它，也没法往里打字。
//   ask.html 不在 web_accessible_resources 里，网页既不能把它嵌进 iframe，也不能跳转过去。
// - 「发送」只认 ask.html 发来的消息（fromComposer），并且上下文按窗口里那个 id 从扩展自己的
//   存储里取，不从消息里取——内容脚本就算被页面利用，也发不出一条任务。
// - 页面里的图标只认真实的鼠标点击（isTrusted）；合成的 click 连输入窗口都打不开。
// - manifest 里没有 externally_connectable，网页不能直接给扩展发消息。

export const TEXT_MAX = 2000;
export const MAX_PROJECT_TARGETS = 5;
const URL_MAX = 1000;
const EXCERPT_MAX = 1500;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function httpUrl(v) {
  try {
    const u = new URL(String(v || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    u.username = '';
    u.password = '';
    return u.href.length <= URL_MAX ? u.href : '';
  } catch {
    return '';
  }
}

const line = (v, max) => (typeof v === 'string' ? v : '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const block = (v, max) => (typeof v === 'string' ? v : '').replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]+/g, ' ')
  .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

export const cleanText = (v) => block(v, TEXT_MAX);
export const cleanMode = (v) => (v === 'fast' ? 'fast' : 'serious');

export function cleanProjectIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const id = v.trim();
    if (!ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_PROJECT_TARGETS) break;
  }
  return out;
}

export function cleanProjects(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = line(item.name, 80);
    if (!ID_RE.test(id) || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      summary: line(item.summary, 200),
      aliases: Array.isArray(item.aliases) ? item.aliases.slice(0, 10).map((a) => line(a, 40)).filter(Boolean) : [],
      status: line(item.status, 32),
      activeChildren: Number.isFinite(item.activeChildren) ? Math.max(0, Math.floor(item.activeChildren)) : 0,
      totalChildren: Number.isFinite(item.totalChildren) ? Math.max(0, Math.floor(item.totalChildren)) : 0,
    });
    if (out.length >= 100) break;
  }
  return out;
}

// 输入历史：最近交办过的几句话，新的在前，不重复。只存在 ask.html 自己的 localStorage 里
// （扩展源，内容脚本读不到也写不进），点一下只是填进输入框，发送仍要用户自己按。
export const HISTORY_MAX = 3;
export function askHistory(raw) {
  const out = [];
  for (const v of Array.isArray(raw) ? raw : []) {
    const t = cleanText(v);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= HISTORY_MAX) break;
  }
  return out;
}
export const rememberAsk = (list, text) => askHistory([text, ...askHistory(list)]);

// 输入窗口的大小：用户调过就记住（storage.local，只是尺寸，读出来一律夹在合理范围内）
export const WIN_SIZE_KEY = 'askWinSize';
export const WIN_SIZE = { width: 560, height: 580 };
const clampSize = (v, min, max, dflt) => (Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : dflt);
export function cleanWinSize(raw) {
  return {
    width: clampSize(raw?.width, 420, 1600, WIN_SIZE.width),
    height: clampSize(raw?.height, 400, 1400, WIN_SIZE.height),
  };
}

// 不管是谁给的上下文（右键菜单、快捷键、内容脚本），都只留这几个字段
export function cleanContext(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const url = httpUrl(c.url);
  const page = httpUrl(c.page);
  return {
    url: url || page,
    page: url && page !== url ? page : '',
    media: httpUrl(c.media),
    title: line(c.title, 200),
    author: line(c.author, 80),
    excerpt: block(c.excerpt, EXCERPT_MAX),
  };
}

// 右键菜单：浏览器自己告诉我们点在了什么上（链接、图片、选中的字）。
// frameUrl 不用：iframe 里的广告不是用户在看的那一页。
export function menuContext(info = {}, tab = {}) {
  return cleanContext({
    url: info.linkUrl || '',
    page: tab.url || info.pageUrl || '',
    media: info.srcUrl || '',
    // 点在链接上时，页面的标题说的不是那个链接
    title: info.linkUrl ? '' : tab.title || '',
    excerpt: info.selectionText || '',
  });
}

// 「发送」只认输入窗口。sender.url 是浏览器填的，页面改不了。
export function fromComposer(sender, extId, composerUrl) {
  if (!sender || sender.id !== extId) return false;
  if (typeof sender.url !== 'string' || !composerUrl) return false;
  const bare = sender.url.split(/[?#]/)[0];
  return bare === composerUrl;
}

// 内容脚本发来的「打开输入窗口」：必须来自一个真实的标签页的顶层页面
export const fromPage = (sender, extId) => !!sender && sender.id === extId && !!sender.tab && sender.frameId === 0;

// 服务器回来的任务号只拿来拼自己那台服务器的地址，不当地址用
export function taskUrl(origin, chain) {
  return ID_RE.test(String(chain || '')) && origin ? `${origin}/#chain-${chain}` : '';
}

export function jobUrl(origin, job) {
  return ID_RE.test(String(job || '')) && origin ? `${origin}/advanced#${job}` : '';
}

// 能在上面交办的页面：普通网页。扩展页、chrome://、商店页不行。
export const askablePage = (url) => !!httpUrl(url);

// 输入窗口里给用户看的那一行：这句话是针对什么说的
export function describe(ctx) {
  const c = ctx || {};
  let host = '';
  try { host = new URL(c.url || c.page).hostname.replace(/^www\./, ''); } catch { /* 没有地址 */ }
  const what = c.author && c.title ? `${c.author}：${c.title}` : c.title || c.author || '';
  return { host, what, url: c.url || '', excerpt: c.excerpt || '', media: c.media || '' };
}

// ---------- 站点适配：常用网站上每一项旁边的 maker 图标 ----------
//
// 一条配置描述一个网站：哪种元素算「一项」、图标插在谁旁边、链接和文字从哪取。
// 只有选择器，没有代码——以后可以由服务器下发而不必发新版扩展。
// 选择器对不上时这个网站只是没有图标，右键菜单和快捷键照常能用。
//
//   hosts      这些域名（含子域名）上生效
//   rules      同一站点多种页面/卡片形态（可省略，直接把下列字段写在顶层）
//   item       一项的容器
//   anchor     图标插在这个元素旁边（在 item 里找，按顺序取第一个找到的）
//   up         从 anchor 往上走几层（默认 0）
//   row        为 true 时若目标父容器是纵向 flex-column，则继续往上找到横向容器，避免竖着叠在一起
//   insert     插法：before（默认，插在 anchor 前）/ after（插在 anchor 后）/ append（追加到 anchor 末尾）
//   variant    外观：inline（默认 20px 行内图标）/ row-end（靠右行内图标）/ yt-action（36px 圆按钮）/ rail（44px 侧边竖排圆按钮）
//   link       这一项自己的链接（a[href]），按顺序取第一个
//   linkRe     链接的 pathname 要满足的正则（排除头像、话题等别的链接）
//   keepQuery  命中 linkRe 后保留的查询参数名（如 YouTube /watch 的 ['v']）
//   pageLink   为 true 且 link 没找到时，用当前页面地址（按 linkRe/keepQuery 规整）
//   title / author / text  取文字的选择器（可缺）
export const SITES = [
  {
    name: 'x',
    hosts: ['x.com', 'twitter.com'],
    item: 'article[data-testid="tweet"]',
    anchor: ['[data-testid="caret"]', 'button[aria-label="Grok actions"]'],
    up: 2,
    row: true,
    link: ['a[href*="/status/"]:has(time)', 'a[href*="/status/"]'],
    linkRe: '^/[^/]+/status/\\d+',
    author: '[data-testid="User-Name"]',
    text: '[data-testid="tweetText"]',
  },
  {
    name: 'youtube',
    hosts: ['youtube.com'],
    rules: [
      {
        // 播放页主视频：操作栏（赞/分享/更多）里，「更多」前面
        item: 'ytd-watch-metadata',
        anchor: ['#actions ytd-menu-renderer #button-shape', '#actions ytd-menu-renderer yt-button-shape', '#actions ytd-menu-renderer'],
        row: true,
        variant: 'yt-action',
        pageLink: true,
        linkRe: '^/watch',
        keepQuery: ['v'],
        title: 'h1 yt-formatted-string, h1',
        author: 'ytd-video-owner-renderer #channel-name a, #owner #channel-name a, ytd-channel-name a',
        text: '#description-inline-expander, #snippet',
      },
      {
        // Shorts 播放器：右侧竖排操作栏末尾
        item: 'ytd-reel-video-renderer',
        anchor: ['#actions'],
        insert: 'append',
        variant: 'rail',
        pageLink: true,
        linkRe: '^/shorts/[A-Za-z0-9_-]+',
        title: 'yt-shorts-video-title-view-model h1, h2.title',
        author: 'yt-reel-channel-bar-view-model a, ytd-channel-name a',
      },
      {
        // 首页 / 订阅 / 播放页右侧推荐（新版 Lockup 卡片）：叠在 ⋮ 菜单槽下方，不遮挡标题文字
        item: 'yt-lockup-view-model',
        anchor: ['.ytLockupMetadataViewModelMenuButton'],
        insert: 'append',
        col: true,
        variant: 'yt-card',
        link: ['a.ytLockupMetadataViewModelTitle[href*="/watch"]', 'a[href*="/watch"]', 'a[href*="/shorts/"]'],
        linkRe: '^/(?:watch|shorts/[A-Za-z0-9_-]+)',
        keepQuery: ['v'],
        title: 'h3, a.ytLockupMetadataViewModelTitle',
        author: '.ytLockupMetadataViewModelMetadata a, .ytContentMetadataViewModelMetadataText',
      },
      {
        // 搜索结果 / 旧版视频卡片
        item: 'ytd-video-renderer, ytd-grid-video-renderer, ytd-compact-video-renderer',
        anchor: ['#menu ytd-menu-renderer', '#menu'],
        row: true,
        link: ['a#video-title[href*="/watch"]', 'a#thumbnail[href*="/watch"]', 'a[href*="/watch"]', 'a[href*="/shorts/"]'],
        linkRe: '^/(?:watch|shorts/[A-Za-z0-9_-]+)',
        keepQuery: ['v'],
        title: '#video-title',
        author: 'ytd-channel-name a, #channel-name a, #text.ytd-channel-name',
      },
    ],
  },
  {
    name: 'tiktok',
    hosts: ['tiktok.com'],
    rules: [
      {
        // 推荐流（For You）与视频详情页：右侧竖排互动栏末尾
        item: 'main',
        anchor: ['[class*="DivVerticalEngagement"]', '[class*="SectionActionBarContainer"]'],
        insert: 'append',
        variant: 'rail',
        pageLink: true,
        linkRe: '^/@[^/]+/video/\\d+',
        author: '[class*="DivCreatorUsername"] a, [data-e2e="browser-nickname"], [data-e2e="browse-username"], [data-e2e="video-author-uniqueid"]',
        text: '[data-e2e="browse-video-desc"], [data-e2e="video-desc"], [class*="DivDescriptionContentWrapper"]',
      },
      {
        // Explore / 个人主页 / 搜索网格卡片：作者行右侧
        item: '[data-e2e="explore-item"], [data-e2e="user-post-item"], [class*="DivItemContainerV2"]',
        anchor: ['[class*="DivPlayLine"]'],
        insert: 'append',
        variant: 'row-end',
        link: ['a[class*="AVideoContainer"][href*="/video/"]', 'a[href*="/video/"]'],
        linkRe: '^/@[^/]+/video/\\d+',
        author: '[class*="DivPlayLine"] a, a[href*="/@"]',
        text: 'a[class*="AVideoContainer"]',
      },
    ],
  },
];

export const siteRules = (site) => (Array.isArray(site?.rules) && site.rules.length ? site.rules : site?.item ? [site] : []);

const hostMatches = (host, base) => host === base || host.endsWith(`.${base}`);

export function siteFor(url, sites = SITES) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  return sites.find((s) => s.hosts.some((h) => hostMatches(host, h))) || null;
}

// registerContentScripts 用的 matches
export const siteMatches = (sites = SITES) => [...new Set(sites.flatMap((s) => s.hosts.flatMap((h) => [`*://${h}/*`, `*://*.${h}/*`])))];
