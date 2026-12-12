// 「交给 maker」的输入窗口。用户的那句话只在这里写：这是扩展自己的页面，网页进不来。
// 上下文不在这里保管——窗口只拿着一个 id，background 凭它从自己的存储里取。

import { L, setupPage } from './i18n.js';
import { cleanMode, askHistory, rememberAsk, cleanWinSize, WIN_SIZE_KEY } from './ask-policy.js';

await setupPage();

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id') || '';
const call = (op, more = {}) => chrome.runtime.sendMessage({ __hcAsk: op, id, ...more });
const MODE_KEY = 'askMode';
const HISTORY_KEY = 'askHistory';   // 只存在本窗口的 localStorage（扩展源），见 ask-policy.js
const modeBtns = [...document.querySelectorAll('.mode-btn')];
let mode = 'serious';
let subject = '';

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
}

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
  $('text').focus();
  requestAnimationFrame(() => void fitWindow());
}

let done = false;
async function send() {
  if (done || $('send').disabled) return;
  const text = $('text').value.trim();
  if (!text) return say(L('先写下要办的事', 'Write what you want done first'));
  $('send').disabled = true;
  $('text').disabled = true;
  setControlsDisabled(true);
  say(L('正在安排，通常要十几秒到一分钟…', 'Setting it up; this usually takes 10 seconds to a minute…'), 'ok');
  const r = await call('send', { text, mode }).catch((e) => ({ ok: false, error: e.message }));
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
  showClose('ok');
  setTimeout(() => window.close(), 8000);
}

$('send').addEventListener('click', send);
$('close').addEventListener('click', () => window.close());
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.close(); });

renderHistory();
void load();
