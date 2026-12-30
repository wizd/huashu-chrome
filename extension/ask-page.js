// 「交给 maker」的输入窗口。用户的那句话只在这里写：这是扩展自己的页面，网页进不来。
// 上下文不在这里保管——窗口只拿着一个 id，background 凭它从自己的存储里取。

import { L, setupPage } from './i18n.js';
import { cleanMode, cleanProjectIds, MAX_PROJECT_TARGETS, askHistory, rememberAsk, cleanWinSize, WIN_SIZE_KEY } from './ask-policy.js';

await setupPage();

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') || '';
const call = (op, more = {}) => chrome.runtime.sendMessage({ __hcAsk: op, id, ...more });
const MODE_KEY = 'askMode';
const HISTORY_KEY = 'askHistory';   // 只存在本窗口的 localStorage（扩展源），见 ask-policy.js
const modeBtns = [...document.querySelectorAll('.mode-btn')];
let mode = 'serious';
let subject = '';
let projects = [];
let projectsState = 'idle'; // idle | loading | ready | unsupported | offline | error
let projectsRefreshing = false;
let projectsError = '';
let selectedIds = [];
let popOpen = false;

function setMode(next, persist = false) {
  mode = cleanMode(next);
  for (const btn of modeBtns) {
    const on = btn.dataset.mode === mode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  $('modeNote').textContent = mode === 'fast'
    ? L('快速模型 · 中等思考，更快响应', 'Fast model · medium effort, quicker response')
    : L('默认模型 · 深度思考，适合复杂任务', 'Default model · deep reasoning for complex tasks');
  if (persist) void chrome.storage?.local?.set({ [MODE_KEY]: mode }).catch(() => {});
}

function setControlsDisabled(disabled) {
  for (const btn of [...modeBtns, ...document.querySelectorAll('#history button')]) btn.disabled = disabled;
  $('targetTrigger').disabled = disabled;
  if (disabled) setPopOpen(false);
}

const projectById = (pid) => projects.find((p) => p.id === pid) || null;
const isBusyStatus = (st) => ['planning', 'rendering', 'running', 'queued'].includes(st);
const clipName = (s, max = 14) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function syncTargetUi() {
  const chosen = selectedIds.map(projectById).filter(Boolean);
  selectedIds = chosen.map((p) => p.id);
  const trigger = $('targetTrigger');
  trigger.classList.toggle('has-pm', chosen.length > 0);
  if (!chosen.length) {
    $('targetText').textContent = L('maker（新建任务）', 'maker (new task)');
    $('send').textContent = L('交给 maker', 'Hand to maker');
    $('modeRow').hidden = false;
    $('targetNote').hidden = true;
  } else if (chosen.length === 1) {
    const p = chosen[0];
    $('targetText').textContent = L(`项目经理：${p.name}`, `PM: ${p.name}`);
    $('send').textContent = L(`交给「${clipName(p.name)}」`, `Send to ${clipName(p.name, 18)}`);
    $('modeRow').hidden = true;
    $('targetNote').hidden = !isBusyStatus(p.status);
    $('targetNote').textContent = isBusyStatus(p.status)
      ? L('该项目经理正在运行，新指令将自动排入命令队列', 'This PM is running; the instruction will be queued automatically')
      : '';
  } else {
    $('targetText').textContent = L(`${chosen[0].name} 等 ${chosen.length} 位项目经理`, `${chosen[0].name} + ${chosen.length - 1} more PMs`);
    $('send').textContent = L(`交给 ${chosen.length} 位项目经理`, `Send to ${chosen.length} PMs`);
    $('modeRow').hidden = true;
    $('targetNote').hidden = false;
    $('targetNote').textContent = L(`将分别通知 ${chosen.length} 位项目经理各自处理`, `Will notify ${chosen.length} project managers separately`);
  }
}

function setPopOpen(open) {
  popOpen = !!open;
  $('targetPop').hidden = !popOpen;
  $('targetTrigger').setAttribute('aria-expanded', popOpen ? 'true' : 'false');
  if (popOpen) {
    renderTargetList();
    if (!$('targetSearch').hidden) $('targetSearch').focus();
    requestAnimationFrame(() => void fitWindow());
  }
}

function toggleProjectId(pid, checked) {
  const next = new Set(selectedIds);
  if (checked) {
    if (next.size >= MAX_PROJECT_TARGETS) return false;
    next.add(pid);
  } else {
    next.delete(pid);
  }
  selectedIds = cleanProjectIds([...next]);
  syncTargetUi();
  renderTargetList();
  return true;
}

function renderTargetList() {
  const list = $('targetList');
  const foot = $('targetFoot');
  const search = $('targetSearch');
  const showSearch = projects.length > 5;
  search.hidden = !showSearch;
  const q = showSearch ? search.value.trim().toLowerCase() : '';
  const nodes = [];

  // Default option: maker (new task)
  if (!q) {
    const def = document.createElement('div');
    def.className = `target-opt${selectedIds.length === 0 ? ' on' : ''}`;
    def.setAttribute('role', 'option');
    def.setAttribute('aria-selected', selectedIds.length === 0 ? 'true' : 'false');
    const body = document.createElement('div');
    body.className = 'target-opt-body';
    const top = document.createElement('div');
    top.className = 'target-opt-top';
    const name = document.createElement('span');
    name.className = 'target-opt-name';
    name.textContent = L('maker（新建任务）', 'maker (new task)');
    top.append(name);
    const desc = document.createElement('div');
    desc.className = 'target-opt-desc';
    desc.textContent = L('自动规划步骤并创建新的独立任务', 'Plan steps automatically and start a new task');
    body.append(top, desc);
    def.append(body);
    def.addEventListener('click', () => {
      selectedIds = [];
      syncTargetUi();
      setPopOpen(false);
      $('text').focus();
    });
    nodes.push(def);

    const sep = document.createElement('div');
    sep.className = 'target-sep';
    nodes.push(sep);
  }

  const filtered = q
    ? projects.filter((p) => p.name.toLowerCase().includes(q)
        || p.summary.toLowerCase().includes(q)
        || p.aliases.some((a) => a.toLowerCase().includes(q)))
    : projects;

  if (projectsState === 'loading' && !projects.length) {
    const empty = document.createElement('div');
    empty.className = 'target-empty';
    empty.textContent = L('正在读取项目经理列表…', 'Loading project managers…');
    nodes.push(empty);
  } else if (projectsState === 'unsupported' && !projects.length) {
    const empty = document.createElement('div');
    empty.className = 'target-empty';
    empty.textContent = L('当前服务器暂不支持按项目经理交办', 'This server does not support project manager routing yet');
    nodes.push(empty);
  } else if ((projectsState === 'error' || projectsState === 'offline') && !projects.length) {
    const empty = document.createElement('div');
    empty.className = 'target-empty';
    empty.textContent = projectsError || L('暂时连不上服务器，点右下角刷新重试', 'Could not reach server; click refresh to retry');
    nodes.push(empty);
  } else if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'target-empty';
    empty.textContent = q
      ? L('没有匹配的项目经理', 'No matching project managers')
      : L('暂无活跃项目经理，可直接交给 maker 新建任务', 'No active project managers yet');
    nodes.push(empty);
  } else {
    const atLimit = selectedIds.length >= MAX_PROJECT_TARGETS;
    for (const p of filtered) {
      const checked = selectedIds.includes(p.id);
      const row = document.createElement('div');
      row.className = `target-opt${checked ? ' on' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', checked ? 'true' : 'false');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.disabled = !checked && atLimit;
      cb.title = L(`勾选可同时交给多个项目经理（最多 ${MAX_PROJECT_TARGETS} 个）`, `Check to send to multiple PMs (up to ${MAX_PROJECT_TARGETS})`);
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        toggleProjectId(p.id, cb.checked);
      });

      const body = document.createElement('div');
      body.className = 'target-opt-body';
      const top = document.createElement('div');
      top.className = 'target-opt-top';
      const name = document.createElement('span');
      name.className = 'target-opt-name';
      name.textContent = p.name;
      name.title = p.name;
      const badge = document.createElement('span');
      const busy = isBusyStatus(p.status);
      badge.className = `target-opt-badge${busy ? ' busy' : ''}`;
      badge.textContent = busy ? L('运行中·将排队', 'Running · queues') : L('空闲', 'Idle');
      top.append(name, badge);
      body.append(top);
      if (p.summary) {
        const desc = document.createElement('div');
        desc.className = 'target-opt-desc';
        desc.textContent = p.summary;
        desc.title = p.summary;
        body.append(desc);
      }

      row.append(cb, body);
      row.addEventListener('click', () => {
        selectedIds = [p.id];
        syncTargetUi();
        setPopOpen(false);
        $('text').focus();
      });
      nodes.push(row);
    }
  }

  list.replaceChildren(...nodes);
  foot.hidden = false;
  const tip = document.createElement('span');
  if (projectsRefreshing) {
    tip.textContent = L('正在同步最新列表…', 'Syncing latest list…');
  } else if (projects.length > 0) {
    tip.textContent = selectedIds.length >= MAX_PROJECT_TARGETS
      ? L(`最多同时选择 ${MAX_PROJECT_TARGETS} 位项目经理`, `Up to ${MAX_PROJECT_TARGETS} project managers at once`)
      : L('点名称单选，勾选复选框可多选', 'Click a name for one PM, or check boxes for multiple');
  } else {
    tip.textContent = '';
  }
  const refBtn = document.createElement('button');
  refBtn.type = 'button';
  refBtn.className = 'target-refresh';
  refBtn.textContent = L('↻ 刷新', '↻ Refresh');
  refBtn.disabled = projectsRefreshing;
  refBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void loadProjects();
  });
  foot.replaceChildren(tip, refBtn);
}

async function loadProjects() {
  if (projectsRefreshing) return;
  projectsRefreshing = true;
  if (!projects.length) projectsState = 'loading';
  projectsError = '';
  if (popOpen) renderTargetList();
  try {
    const r = await call('projects').catch(() => null);
    if (!r?.ok) {
      if (!projects.length) {
        projectsState = 'error';
        projectsError = r?.error || '';
      }
    } else if (r.unsupported) {
      if (!projects.length) projectsState = 'unsupported';
    } else if (r.offline) {
      if (!projects.length) projectsState = 'offline';
    } else if (r.error) {
      if (!projects.length) {
        projectsState = 'error';
        projectsError = r.error;
      }
    } else {
      projects = Array.isArray(r.projects) ? r.projects : [];
      projectsState = 'ready';
    }
  } finally {
    projectsRefreshing = false;
  }
  syncTargetUi();
  if (popOpen) renderTargetList();
}

$('targetTrigger').addEventListener('click', () => {
  if ($('targetTrigger').disabled) return;
  const next = !popOpen;
  setPopOpen(next);
  if (next && (projectsState === 'idle' || projectsState === 'error' || projectsState === 'offline')) {
    void loadProjects();
  }
});
$('targetSearch').addEventListener('input', renderTargetList);
document.addEventListener('click', (e) => {
  if (popOpen && !$('targetWrap').contains(e.target)) setPopOpen(false);
});

for (const btn of modeBtns) {
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    setMode(btn.dataset.mode, true);
    $('text').focus();
  });
}
setMode('serious');
void chrome.storage?.local?.get(MODE_KEY).then((r) => {
  if (r && MODE_KEY in r) setMode(r[MODE_KEY]);
}).catch(() => {});

function readHistory() {
  try { return askHistory(JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')); } catch { return []; }
}

function writeHistory(list) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(askHistory(list))); } catch { /* 存不下就算了 */ }
}

function fillText(text) {
  const box = $('text');
  box.value = text;
  box.focus();
  box.setSelectionRange(text.length, text.length);
}

function renderHistory() {
  const list = readHistory();
  $('history').replaceChildren(...list.map((text) => {
    const row = document.createElement('div');
    row.className = 'hist-row';
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'hist';
    pick.textContent = text;
    pick.title = text;
    pick.addEventListener('click', () => fillText(text));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'hist-del';
    del.textContent = '×';
    del.title = L('从历史里删掉', 'Remove from history');
    del.addEventListener('click', () => {
      writeHistory(readHistory().filter((t) => t !== text));
      renderHistory();
      $('text').focus();
    });
    row.append(pick, del);
    return row;
  }));
  $('history').hidden = !list.length;
}

// 用户把输入框往下拉、或者内容放不下时，窗口跟着变高（不超过屏幕）；用户自己把窗口拖小不管
const mainEl = document.querySelector('main');
let fitting = false;
let fitAgain = false;
async function fitWindow() {
  if (fitting) { fitAgain = true; return; }
  const box = $('text');
  const want = parseFloat(box.style.height) || 0;
  const need = Math.ceil(Math.max(0, want - box.offsetHeight) + Math.max(0, mainEl.scrollHeight - mainEl.clientHeight));
  if (need < 1 || !chrome.windows) return;
  fitting = true;
  try {
    const win = await chrome.windows.getCurrent();
    const screenTop = screen.availTop ?? 0;
    const height = Math.min(win.height + need, screen.availHeight);
    if (win.state === 'normal' && height > win.height) {
      const top = Math.max(screenTop, Math.min(win.top, screenTop + screen.availHeight - height));
      await chrome.windows.update(win.id, { height, top });
    }
  } catch { /* 调不了尺寸就保持原样 */ }
  fitting = false;
  if (fitAgain) { fitAgain = false; requestAnimationFrame(() => void fitWindow()); }
}
new MutationObserver(() => void fitWindow()).observe($('text'), { attributes: true, attributeFilter: ['style'] });

// 记住窗口大小，下次按这个大小打开（最大化、最小化时不记）
let sizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(async () => {
    try {
      const win = await chrome.windows.getCurrent();
      if (win.state !== 'normal') return;
      await chrome.storage.local.set({ [WIN_SIZE_KEY]: cleanWinSize({ width: win.width, height: win.height }) });
    } catch { /* 记不住就用默认大小 */ }
  }, 400);
});

function say(text, kind = 'bad') {
  $('hint').hidden = !!text;
  $('msg').hidden = !text;
  $('msg').className = `msg ${kind}`;
  $('msg').textContent = text;
}

function blockWith(text) {
  say(text);
  $('text').disabled = true;
  setControlsDisabled(true);
  $('history').hidden = true;
  $('send').hidden = true;
  showClose();
}

function showClose(kind = '') {
  const btn = $('close');
  btn.className = kind;
  btn.hidden = false;
  btn.focus();
}

async function load() {
  const r = await call('ctx').catch(() => null);
  if (!r?.ok) return blockWith(r?.error || L('这个窗口过期了。关掉它，回到网页上重新点一次。', 'This window has expired. Close it and click again on the web page.'));
  const it = r.item || {};
  subject = it.what || it.host || '';
  if (subject) document.title = `${subject} · ${L('交给 maker', 'Hand to maker')}`;
  if (it.host || it.what || it.url) {
    $('item').hidden = false;
    $('host').textContent = it.host || '';
    $('what').textContent = it.what || '';
    $('what').hidden = !it.what;
    $('url').textContent = it.url || '';
    $('excerpt').textContent = it.excerpt || '';
    $('excerpt').hidden = !it.excerpt;
  }
  if (!r.target) return blockWith(L('这个浏览器还没有和 maker 配对。点工具栏上的 vcorp-chrome，在侧栏里配对后再交办。', 'This browser is not paired with maker yet. Click vcorp-chrome in the toolbar and pair in the side panel first.'));
  let host = '';
  try { host = new URL(r.target.origin).host; } catch { /* 没有地址 */ }
  $('who').textContent = [r.target.account, host].filter(Boolean).join(' · ');
  if (r.target.paused) return blockWith(L('云端通道暂停着。在侧栏里恢复后再交办。', 'The cloud link is paused. Resume it in the side panel first.'));
  if (Array.isArray(r.projects) && r.projects.length) {
    projects = r.projects;
    projectsState = 'ready';
  }
  syncTargetUi();
  void loadProjects();
  $('text').focus();
  requestAnimationFrame(() => void fitWindow());
}

let done = false;
async function send() {
  if (done || $('send').disabled) return;
  const text = $('text').value.trim();
  if (!text) return say(L('先写下要办的事', 'Write what you want done first'));
  const targets = cleanProjectIds(selectedIds);
  $('send').disabled = true;
  $('text').disabled = true;
  setControlsDisabled(true);
  say(targets.length
    ? L('正在交给项目经理…', 'Sending to project manager…')
    : L('正在安排，通常要十几秒到一分钟…', 'Setting it up; this usually takes 10 seconds to a minute…'), 'ok');
  const r = await call('send', { text, mode, projectIds: targets }).catch((e) => ({ ok: false, error: e.message }));
  if (!r?.ok) {
    $('send').disabled = false;
    $('text').disabled = false;
    setControlsDisabled(false);
    $('text').focus();
    return say(r?.error || L('没能交给 maker，稍后再试', 'Could not hand it to maker; try again later'));
  }
  done = true;
  writeHistory(rememberAsk(readHistory(), text));
  $('history').hidden = true;
  document.title = [L('已交给 maker', 'Handed to maker'), subject].filter(Boolean).join(' · ');
  $('send').hidden = true;
  const msg = $('msg');
  say('', 'ok');
  $('hint').hidden = true;
  msg.hidden = false;
  msg.className = 'msg ok';
  if (Array.isArray(r.results) && r.results.length) {
    const okItems = r.results.filter((x) => x.ok);
    const badItems = r.results.filter((x) => !x.ok);
    msg.textContent = '';
    if (okItems.length === 1 && !badItems.length) {
      const it = okItems[0];
      msg.append(L(
        `已交给项目经理「${it.name}」${it.queued ? '（已排入队列）' : ''}　`,
        `Handed to PM "${it.name}"${it.queued ? ' (queued)' : ''}  `,
      ));
      if (it.url) {
        const a = document.createElement('a');
        a.href = it.url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = L('打开项目', 'Open project');
        a.addEventListener('click', () => setTimeout(() => window.close(), 200));
        msg.append(a);
      }
    } else {
      msg.append(L(`已交给 ${okItems.length} 位项目经理：`, `Handed to ${okItems.length} PM(s): `));
      okItems.forEach((it, idx) => {
        if (idx > 0) msg.append(' · ');
        if (it.url) {
          const a = document.createElement('a');
          a.href = it.url;
          a.target = '_blank';
          a.rel = 'noopener';
          a.textContent = `${it.name}${it.queued ? L('(排队)', '(queued)') : ''}`;
          msg.append(a);
        } else {
          msg.append(it.name);
        }
      });
      if (badItems.length) {
        msg.append(L(`（${badItems.length} 个未送达）`, ` (${badItems.length} failed)`));
      }
    }
  } else {
    msg.textContent = L(`已交给 maker${r.title ? `：${r.title}` : ''}　`, `Handed to maker${r.title ? `: ${r.title}` : ''}  `);
    if (r.url) {
      const a = document.createElement('a');
      a.href = r.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = L('打开任务', 'Open task');
      a.addEventListener('click', () => setTimeout(() => window.close(), 200));
      msg.append(a);
    }
  }
  showClose('ok');
  setTimeout(() => window.close(), 8000);
}

$('send').addEventListener('click', send);
$('close').addEventListener('click', () => window.close());
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (popOpen) { setPopOpen(false); $('text').focus(); }
    else window.close();
  }
});

renderHistory();
void load();
