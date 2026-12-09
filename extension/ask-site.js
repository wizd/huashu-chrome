// 「交给 maker」：常用网站上每一项旁边的 maker 图标。
//
// 只注册在 ask-policy.js 的 SITES 那些域名上，配置（选择器）向 background 要。
// 这个脚本跑在网页里，所以它**只能请求打开输入窗口**：指令在扩展自己的窗口里写，
// 发送也只认那个窗口。图标只认真实的鼠标点击——页面脚本合成的 click 的 isTrusted 是 false。
(async () => {
  if (window.top !== window || globalThis.__hcAskSite) return;
  globalThis.__hcAskSite = true;

  const MARK = 'data-hc-ask';
  const iconSvg = (size) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true">
    <rect width="64" height="64" rx="14" fill="#ea580c"/>
    <path fill="#f6f4ef" stroke="#f6f4ef" stroke-width="3" stroke-linejoin="round" d="M19 15 L19 45 L26.5 38.2 L31.6 49.6 L37.2 47.1 L32.2 36 L42.4 35.4 Z"/>
    <path fill="#f6f4ef" d="M48 9 Q49 15.6 55.6 16.6 Q49 17.6 48 24.2 Q47 17.6 40.4 16.6 Q47 15.6 48 9 Z"/></svg>`;

  const VARIANTS = {
    inline: {
      host: 'display:inline-flex;align-items:center;justify-content:center;margin-right:8px;flex:none;vertical-align:middle;',
      btn: 'width:20px;height:20px;border-radius:5px;opacity:.82;',
      size: 18,
    },
    'row-end': {
      host: 'display:inline-flex;align-items:center;justify-content:center;margin-left:auto;padding-left:6px;flex:none;vertical-align:middle;',
      btn: 'width:20px;height:20px;border-radius:5px;opacity:.82;',
      size: 18,
    },
    'yt-card': {
      host: 'display:flex;align-items:center;justify-content:center;width:40px;height:28px;flex:none;',
      btn: 'width:22px;height:22px;border-radius:6px;opacity:.85;',
      size: 18,
    },
    'yt-action': {
      host: 'display:inline-flex;align-items:center;justify-content:center;margin-left:8px;flex:none;vertical-align:middle;',
      btn: 'width:36px;height:36px;border-radius:18px;background:rgba(128,128,128,.12);opacity:.92;',
      size: 20,
    },
    rail: {
      host: 'display:flex;flex-direction:column;align-items:center;justify-content:center;margin:6px 0;flex:none;',
      btn: 'width:44px;height:44px;border-radius:22px;background:rgba(128,128,128,.16);backdrop-filter:blur(4px);opacity:.94;',
      size: 22,
    },
  };

  const rulesOf = (s) => (Array.isArray(s?.rules) && s.rules.length ? s.rules : s?.item ? [s] : []);
  const hasRules = (s) => rulesOf(s).some((r) => r?.item && Array.isArray(r.anchor));

  let site = null;
  let enabled = false;
  let observing = false;

  async function ensureSite() {
    if (hasRules(site)) return site;
    try { site = (await chrome.runtime.sendMessage({ __hcAsk: 'site' }))?.site || null; } catch { site = null; }
    if (hasRules(site) && !observing) {
      observing = true;
      // 无限滚动：帖子/视频不断新增和回收，变了就再扫一遍（每帧最多一次）
      new MutationObserver(() => {
        if (!enabled || queued) return;
        queued = true;
        requestAnimationFrame(scan);
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
    return hasRules(site) ? site : null;
  }

  function makeButton(item, rule, tag) {
    const v = VARIANTS[rule.variant] || VARIANTS.inline;
    const host = document.createElement('div');
    host.setAttribute(MARK, tag);
    host.style.cssText = v.host;
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      button { all: unset; display: flex; align-items: center; justify-content: center; ${v.btn}
               cursor: pointer; transition: opacity .12s, transform .12s, background .12s; }
      button:hover, button:focus-visible { opacity: 1; transform: scale(1.1); }
    </style><button type="button" title="交给 maker" aria-label="交给 maker">${iconSvg(v.size)}</button>`;
    const btn = root.querySelector('button');
    // 不让这次点击落到帖子/视频卡片上（X 点帖子空白处会进详情页）
    for (const ev of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick']) btn.addEventListener(ev, (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (!e.isTrusted) return;
      let context = {};
      try { context = globalThis.__hcAskPick?.(rule, item) || {}; } catch { context = {}; }
      chrome.runtime.sendMessage({ __hcAsk: 'open', context }).catch(() => {});
    });
    return host;
  }

  function decorate(item, rule, tag) {
    if (item.querySelector(`[${MARK}="${tag}"]`)) return;
    let anchor = null;
    for (const sel of rule.anchor) {
      try { anchor = item.querySelector(sel); } catch { anchor = null; }
      if (anchor) break;
    }
    if (!anchor) return;
    for (let i = 0; i < (Number(rule.up) || 0) && anchor.parentElement && anchor.parentElement !== item; i++) {
      anchor = anchor.parentElement;
    }
    // 要求横向排布时，如果目标父容器是纵向 flex-column，就继续往上走出纵向包裹层，避免竖着叠成三角形
    if (rule.row && rule.insert !== 'append') {
      for (let i = 0; i < 4 && anchor.parentElement && anchor.parentElement !== item; i++) {
        const cs = getComputedStyle(anchor.parentElement);
        if (cs.display.includes('flex') && cs.flexDirection.startsWith('column')) anchor = anchor.parentElement;
        else break;
      }
    }
    const btn = makeButton(item, rule, tag);
    if (rule.insert === 'append') {
      if (rule.col) {
        anchor.style.display = 'flex';
        anchor.style.flexDirection = 'column';
        anchor.style.alignItems = 'center';
      }
      anchor.appendChild(btn);
    }
    else if (rule.insert === 'after') anchor.parentElement?.insertBefore(btn, anchor.nextSibling);
    else anchor.parentElement?.insertBefore(btn, anchor);
  }

  let queued = false;
  function scan() {
    queued = false;
    if (!enabled || !hasRules(site)) return;
    const rules = rulesOf(site);
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (!rule?.item || !Array.isArray(rule.anchor)) continue;
      let items = [];
      try { items = document.querySelectorAll(rule.item); } catch { continue; }
      const tag = `r${i}`;
      for (const item of items) decorate(item, rule, tag);
    }
  }

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local' || !('askIconDisabled' in changes)) return;
    enabled = !changes.askIconDisabled.newValue;
    if (!enabled) {
      document.querySelectorAll(`[${MARK}]`).forEach((el) => el.remove());
      return;
    }
    if (await ensureSite()) scan();
  });

  try { enabled = !(await chrome.storage.local.get('askIconDisabled')).askIconDisabled; } catch { return; }
  if (enabled && await ensureSite()) scan();
})();
