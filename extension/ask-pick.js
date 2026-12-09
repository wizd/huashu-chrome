// 「交给 maker」：从页面上认出「这一项」——它的链接、作者、文字。
//
// 普通脚本（不是模块），跑在页面的隔离世界里：站点图标的内容脚本（ask-site.js）和快捷键
// （background 用 executeScript 注入）共用这一份。它读到的全是页面的东西，只当上下文用；
// 出了页面还要过 ask-policy.js 的 cleanContext，再过服务器那一遍。
(() => {
  if (globalThis.__hcAskPick) return;

  const abs = (h) => { try { return new URL(h, location.href).href; } catch { return ''; } };
  const textOf = (el, max) => String(el?.innerText || '').trim().slice(0, max);
  const rulesOf = (site) => (Array.isArray(site?.rules) && site.rules.length ? site.rules : site?.item ? [site] : []);

  function matchUrl(href, re, keepQuery) {
    if (!href) return '';
    if (!re) return href;
    let u;
    try { u = new URL(href); } catch { return ''; }
    const m = u.pathname.match(re);
    if (!m) return '';
    if (Array.isArray(keepQuery) && keepQuery.length) {
      const qs = new URLSearchParams();
      for (const k of keepQuery) {
        const v = u.searchParams.get(k);
        if (v) qs.set(k, v);
      }
      const q = qs.toString();
      if (m[0] === '/watch' && !q) return '';
      return u.origin + m[0] + (q ? `?${q}` : '');
    }
    return u.origin + m[0];
  }

  // 按站点配置取：item 是配置里说的「一项」
  function fromSite(rule, item) {
    let url = '';
    let re = null;
    try { re = rule.linkRe ? new RegExp(rule.linkRe) : null; } catch { re = null; }
    for (const sel of rule.link || []) {
      let links = [];
      try { links = [...item.querySelectorAll(sel)]; } catch { links = []; }
      for (const a of links) {
        const matched = matchUrl(abs(a.getAttribute('href')), re, rule.keepQuery);
        if (matched) { url = matched; break; }
      }
      if (url) break;
    }
    if (!url && rule.pageLink) {
      url = matchUrl(location.href, re, rule.keepQuery);
    }
    const q = (sel) => { try { return sel ? item.querySelector(sel) : null; } catch { return null; } };
    return {
      url,
      title: textOf(q(rule.title), 200),
      author: textOf(q(rule.author), 200).split('\n').slice(0, 2).join(' '),
      excerpt: textOf(q(rule.text), 1500),
    };
  }

  function depthOf(el) {
    let d = 0;
    for (let n = el; n; n = n.parentElement) d++;
    return d;
  }

  function matchRule(site, target) {
    let best = null;
    let bestDepth = -1;
    for (const rule of rulesOf(site)) {
      if (!rule?.item) continue;
      let item = null;
      try { item = target.closest(rule.item); } catch { item = null; }
      if (!item) continue;
      const d = depthOf(item);
      if (d > bestDepth) { best = { rule, item }; bestDepth = d; }
    }
    return best;
  }

  // 不认识的网站：鼠标指着链接就是那个链接；否则往上找一张「有很多同样的兄弟、里面带链接」的卡片
  function generic(el) {
    const media = el.closest('img, video');
    const out = { media: media ? abs(media.currentSrc || media.src || '') : '' };
    const a = el.closest('a[href]');
    if (a) return { ...out, url: abs(a.getAttribute('href')), title: textOf(a, 200) || a.getAttribute('title') || a.querySelector('img')?.alt || '' };
    for (let n = el, i = 0; n && n !== document.body && i < 10; n = n.parentElement, i++) {
      const p = n.parentElement;
      if (!p || [...p.children].filter((c) => c.tagName === n.tagName).length < 3) continue;
      const links = [...n.querySelectorAll('a[href]')].filter((l) => /^https?:/.test(abs(l.getAttribute('href'))));
      if (!links.length) continue;
      const main = links.reduce((best, l) => (textOf(l, 400).length > textOf(best, 400).length ? l : best), links[0]);
      return { ...out, url: abs(main.getAttribute('href')), title: textOf(main, 200), excerpt: textOf(n, 1500) };
    }
    return out;
  }

  // el 不给就用鼠标正指着的元素。什么都没指着（或认不出）时只有页面本身。
  globalThis.__hcAskPick = (site, el) => {
    const target = el || [...document.querySelectorAll(':hover')].pop() || null;
    const selected = String(globalThis.getSelection?.() || '').trim().slice(0, 1500);
    let picked = {};
    if (target) {
      const m = site ? matchRule(site, target) : null;
      picked = m ? fromSite(m.rule, m.item) : generic(target);
    }
    return { ...picked, page: location.href, excerpt: selected || picked.excerpt || '' };
  };
})();
