#!/usr/bin/env node
// vcorp-chrome CLI
//   mcp      给 agent 用的 MCP server（stdio）。agent 配置里填的就是这条。
//   bridge   桥 daemon。正常不用手动跑，mcp 会自己拉起。
//   doctor   诊断：这类产品的头号支持成本就是「连不上」，把排查做成一条命令。
//   extension  打印扩展路径和加载步骤
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, HOME, AUDIT_FILE, LOG_FILE, readBridgeInfo } from './lib/paths.js';
import { VERSION } from './lib/version.js';
import { compat, compatNote } from '../extension/compat.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1]?.startsWith('--') ? true : argv[i + 1]) : d; };
const has = (k) => argv.includes(k);

switch (cmd) {
  case 'mcp': {
    const { startMcpServer } = await import('./mcp-server.js');
    // stdio 是 MCP 的传输通道，任何 console.log 都会污染协议流。全部日志走 stderr。
    await startMcpServer({ client: flag('--client', 'unknown') });
    break;
  }

  case 'bridge': {
    const { startBridge } = await import('./bridge.js');
    const extraExtIds = [];
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--allow-ext' && argv[i + 1]) extraExtIds.push(argv[++i]);
      else if (argv[i].startsWith('--allow-ext=')) extraExtIds.push(argv[i].slice('--allow-ext='.length));
    }
    startBridge({ port: Number(flag('--port', DEFAULT_PORT)), foreground: has('--foreground'), extraExtIds });
    break;
  }

  case 'bridge-secret': {
    const { bridgeSecret, rotateBridgeSecret } = await import('./lib/paths.js');
    const secret = has('--rotate') ? rotateBridgeSecret() : bridgeSecret();
    console.log(secret);
    break;
  }

  // 手动发一条命令，开发和排错时不用绕道 agent
  //   vcorp-chrome call snapshot
  //   vcorp-chrome call tabs '{"action":"new","url":"https://example.com"}'
  case 'call': {
    // learnings 是纯本地读写，不需要桥和浏览器
    if (argv[1] === 'learnings') {
      const { getLearnings, saveLearnings } = await import('./lib/learnings.js');
      const p = argv[2] ? JSON.parse(argv[2]) : {};
      console.log(p.save != null ? saveLearnings(p.domain, p.save) : getLearnings(p.domain));
      break;
    }
    const { BridgeClient } = await import('./lib/rpc.js');
    const c = new BridgeClient({ client: 'cli' });
    await c.connect();
    const params = argv[2] ? JSON.parse(argv[2]) : {};
    if (argv[1] === 'upload' && params.path) {
      const buf = fs.readFileSync(params.path);
      const ext = path.extname(params.path).toLowerCase();
      params.type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] || 'application/octet-stream';
      params.name = path.basename(params.path);
      params.base64 = buf.toString('base64');
      delete params.path;
    }
    try {
      const data = await c.call(argv[1], params, { tabId: params.tabId });
      // download 走浏览器原生下载，文件先落在 Chrome 的下载目录，再挪到 savePath。
      // 不做这一步，CLI 路径的 savePath 会被静默忽略——工具报成功，文件却不在承诺的位置。
      if (data?.path && params.savePath) {
        fs.mkdirSync(path.dirname(params.savePath), { recursive: true });
        fs.renameSync(data.path, params.savePath);
        console.log(`${Math.round((data.bytes || 0) / 1024)}KB → ${params.savePath}`);
        process.exit(0);
      }
      if (data?.base64) {
        const out = params.savePath || path.join(process.cwd(), `download-${Date.now()}`);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, Buffer.from(data.base64, 'base64'));
        console.log(`${Math.round(data.bytes / 1024)}KB ${data.ct} → ${out}`);
        process.exit(0);
      }
      // 截图不往终端里倒 base64——落盘并报路径
      if (data?.dataUrl) {
        const out = params.savePath || path.join(process.cwd(), `screenshot-${Date.now()}.png`);
        fs.writeFileSync(out, Buffer.from(data.dataUrl.split(',')[1], 'base64'));
        console.log(out);
        process.exit(0);
      }
      // stdout 是异步的：console.log 一个大字符串后立刻 process.exit，没写完的部分会被
      // 静默丢弃。167KB 的接口响应就是这样被截成 61KB 的，而且 JSON 只是"看起来"损坏，
      // 不会有任何报错。必须等写入回调再退。
      const text = typeof data === 'string' ? data : (data.text ?? JSON.stringify(data, null, 2));
      process.stdout.write(text + '\n', () => process.exit(0));
      break;
    } catch (e) {
      console.error(`[${e.code || 'INTERNAL'}] ${e.message}`);
      process.exit(1);
    }
  }

  case 'install': {
    const { install } = await import('./install.js');
    await install({ yes: !has('--dry-run'), only: flag('--only', null) });
    break;
  }

  case 'doctor':
    await doctor();
    break;

  // 云端任务够到桌面要经原生消息宿主；本机 MCP 的 desktop 工具不需要这一步
  case 'desktop': {
    const nat = await import('./lib/native-install.js');
    const sub = process.argv[3];
    if (sub === 'install') {
      const extraExtIds = [];
      for (let i = 4; i < process.argv.length; i++) {
        if (process.argv[i] === '--allow-ext' && process.argv[i + 1]) extraExtIds.push(process.argv[++i]);
        else if (process.argv[i].startsWith('--allow-ext=')) extraExtIds.push(process.argv[i].slice('--allow-ext='.length));
      }
      const r = nat.install({ extraExtIds });
      const ids = r.allowedOrigins.map((o) => o.replace(/^chrome-extension:\/\/|\/$/g, ''));
      console.log(`已登记原生消息宿主 ${nat.HOST_NAME}（允许扩展：${ids.join(', ')}）`);
      for (const p of r.placed) console.log(`  ✅ ${p}`);
      if (!r.placed.length) console.log('  ⚠️ 没找到已安装的 Chrome / Edge / Chromium 配置目录');
      console.log('\n回到扩展侧栏点「启用桌面能力」。');
      for (const l of (await nat.status()).lines) console.log(`  ${l}`);
    } else if (sub === 'uninstall') {
      const r = nat.uninstall();
      console.log(r.removed.length ? `已移除：\n  ${r.removed.join('\n  ')}` : '本来就没有登记。');
    } else if (sub === 'status') {
      const { fullMode } = await import('./lib/paths.js');
      for (const l of (await nat.status()).lines) console.log(`  ${l}`);
      console.log(`  完全模式：${fullMode() ? '开（云端任务可以跑命令、读写文件、用全部桌面命令）' : '关'}`);
    } else if (sub === 'full') {
      const { setFullMode, FULL_FILE } = await import('./lib/paths.js');
      const v = process.argv[4];
      if (v !== 'on' && v !== 'off') {
        console.log('用法：vcorp-chrome desktop full on | off');
        break;
      }
      if (setFullMode(v === 'on')) {
        console.log(`已打开桌面完全模式（${FULL_FILE}）。`);
        console.log('配对服务器上的任务现在可以在这台电脑上跑任意命令、读写任意文件、操作任何应用。');
        console.log('关掉：npx vcorp-chrome desktop full off');
      } else console.log('已关闭桌面完全模式。');
    } else {
      console.log('用法：vcorp-chrome desktop install | uninstall | status | full on|off');
    }
    break;
  }

  case 'extension':
    printExtension();
    // --reveal：在访达 / 资源管理器里选中扩展文件夹，用户拖进 chrome://extensions 就装好了。
    // 引导页故意不放本机路径（它每台机器都不一样，还常常躺在 npx 缓存里），
    // 「路径」这件事交给终端和文件管理器，页面只教手势。
    if (has('--reveal')) revealExtensionDir();
    break;

  case 'audit': {
    if (has('--stats')) { auditStats(Number(flag('--days', 7))); break; }
    const n = Number(flag('-n', 30));
    const lines = fs.existsSync(AUDIT_FILE) ? fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').slice(-n) : [];
    if (!lines.length) console.log('还没有审计记录。');
    for (const l of lines) {
      const e = JSON.parse(l);
      console.log(`${e.t.slice(11, 19)}  ${(e.ev + '        ').slice(0, 8)} ${e.cmd || ''} ${e.ok === false ? '✗ ' + (e.error || '') : ''}`);
    }
    break;
  }

  // HTTP 网关的地址和 token。桥要在跑（任一 agent 用过一次、或 bridge --foreground）
  case 'api': {
    const { apiToken, API_FILE } = await import('./lib/gateway.js');
    const info = readBridgeInfo();
    const base = `http://127.0.0.1:${info?.port || DEFAULT_PORT}/v1`;
    const token = apiToken();
    console.log(`地址   ${base}
token  ${token}
       （存在 ${API_FILE}，长期有效；删掉这个文件再重启桥就会换一个）
${info ? '' : '\n⚠️  桥现在没在跑：先 vcorp-chrome bridge，或让任一 agent 用一次浏览器工具。\n'}
  curl -H "Authorization: Bearer ${token}" ${base}/capabilities
  curl -H "Authorization: Bearer ${token}" -H "content-type: application/json" \\
       -d '{"capability":"image.generate","args":{"prompt":"a red apple","aspect":"1:1"}}' ${base}/jobs
  curl -H "Authorization: Bearer ${token}" "${base}/jobs/<id>?wait=120000"

flow2api 兼容（原来指向 flow2api 的客户端改 base URL + key 即可）：
  OpenAI   base_url ${base}   key 同上   模型见 ${base}/models（如 gemini-3.1-flash-image-square、veo-3.1-fast-8s-landscape、omni-1.2-flash-i2v-3s-landscape）
  Gemini   ${base.replace(/\/v1$/, '/v1beta')}/models/<model>:generateContent   x-goog-api-key 或 ?key= 填同一个 token
  不支持：2K/4K 放大、视频延长（extend）——请求会直接 400`);
    break;
  }

  default:
    console.log(`vcorp-chrome — 让任何 AI agent 操控你自己的 Chrome

  vcorp-chrome install        一键安装：自动配好所有 agent + 引导装扩展
  vcorp-chrome mcp            启动 MCP server（agent 配置里填这条，install 会自动写）
  vcorp-chrome doctor         诊断连接问题
  vcorp-chrome extension      打印扩展加载步骤
  vcorp-chrome audit [-n 30]  看最近的浏览器操作记录
  vcorp-chrome audit --stats [--days 7]   真实 agent 的用法统计：回合数、哪类调用最多、在哪儿浪费
  vcorp-chrome bridge --foreground   前台跑桥（调试用）
  vcorp-chrome api            HTTP 网关的地址和 token（把站点函数当 API 调）
  vcorp-chrome install --dry-run     只看会改哪些配置，不写
  vcorp-chrome desktop install|uninstall|status   让云端任务也能操作桌面应用（登记原生消息宿主）
  vcorp-chrome desktop full on|off   完全模式：云端任务能跑命令、读写文件、用全部桌面命令

配置目录 ${HOME}`);
}

async function doctor() {
  const ok = (s) => console.log(`  ✅ ${s}`);
  const bad = (s, fix) => { console.log(`  ❌ ${s}`); if (fix) console.log(`     → ${fix}`); };

  console.log('\nvcorp-chrome 体检\n');

  console.log('配置目录');
  fs.existsSync(HOME) ? ok(HOME) : bad(`${HOME} 不存在`, '跑一次 `npx vcorp-chrome mcp` 会自动创建');

  console.log('\n桥');
  // 桥没跑时以前直接放弃探测，打一句「不用管」然后接着「扩展 ✅」——新机器上
  // 装完扩展跑 doctor 看到的就是这个假绿，引导页承诺的「扩展在线」永远看不到。
  // 桥本来就是谁先用谁拉起的，doctor 自己拉一个再探，才探得到真相。
  const { ensureBridgeUp, probe } = await import('./lib/bridge-up.js');
  const up = await ensureBridgeUp({ onNote: (s) => console.log(`  ·  ${s}`) });
  const { alive, info } = up;
  if (!alive) {
    bad(`桥拉不起来：${up.failure.reason}`);
    for (const l of up.failure.lines) console.log(`     ${l}`);
  }
  if (alive) {
    ok(`pid ${info.pid} · 端口 ${info.port} · 起于 ${info.startedAt ? new Date(info.startedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '?'}`);
    {
      const r = await probe(info);
      r.ok ? ok(`握手正常${r.extensionOnline ? ` · Chrome 扩展在线 (v${r.extensionVersion})` : ''}`) : bad('握手失败：' + r.error);
      if (r.extensionVersion) {
        const level = compat({ ext: r.extensionVersion, cli: VERSION, extProtocol: r.extensionProtocol });
        if (level === 'protocol' || level === 'ext-old' || level === 'cli-old') bad(compatNote(level, { ext: r.extensionVersion, cli: VERSION }));
        else if (level === 'patch') ok(`扩展 v${r.extensionVersion} / 本地端 v${VERSION}：只差补丁号，互相兼容`);
      }
      // 多个 Chrome 实例连着不再是故障（桥按实例路由），但必须说出来：
      // 「命令为什么跑到另一个窗口去了」只有这一处看得见。
      if ((r.extensions || []).length > 1) {
        console.log(`  ℹ️  ${r.extensions.length} 个 Chrome 实例连着桥：`);
        for (const e of r.extensions) {
          console.log(`       ${e.primary ? '→' : ' '} Chrome ${e.chrome} · 扩展 ${e.version}${e.headless ? ' · headless' : ''}${e.primary ? '（命令走这个）' : ''}`);
        }
        if (r.extensions.some((e) => e.headless)) {
          console.log('       headless 那个多半是某次抓取留下的孤儿进程，可以 kill 掉');
        }
      }
      if (r.ok && !r.extensionOnline) {
        // 话术和 popup、mcp-server 的 hint 一致：首选动作是弹窗里的「重连」。
        // 「去浏览器点开任意页面」对半开连接是错的——半开时 offscreen 自认为在线，
        // 不会因为你开了个页面就重连；「去 chrome://extensions」则把人引向重装。
        bad('Chrome 扩展这会儿没连着桥',
          '点浏览器工具栏的 vcorp-chrome 图标 → 「重连」，几秒后再跑一次 doctor（插件没消失，只是连接断了）。'
          + '图标都没有？Chrome 没开、扩展没装或被停用——按下面「扩展」一栏的目录去装。');
      }
    }
  }

  console.log('\n扩展');
  const mf = path.join(ROOT, 'extension', 'manifest.json');
  fs.existsSync(mf)
    ? ok(`${path.join(ROOT, 'extension')}${alive ? '' : ''}（这只说明文件在；Chrome 是否从这里加载了，看上面「扩展在线」那行）`)
    : bad('扩展目录缺失', '重装 vcorp-chrome');
  // bridge.log 里最近一次断连：用户体感的「插件消失」到底是什么时候、断了多久
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-400);
    let lastDown = null, lastUp = null;
    for (const l of lines) {
      if (l.includes('扩展断开')) lastDown = l.slice(1, 9);
      else if (l.includes('扩展已连接')) lastUp = l.slice(1, 9);
    }
    if (lastDown) console.log(`  ·  最近一次断开 ${lastDown}${lastUp ? `，最近一次连上 ${lastUp}` : '，之后没再连上'}（bridge.log，只有时分秒）`);
  } catch { /* 没日志就没日志 */ }

  console.log('\n桌面');
  {
    const { findBinary, runAgentDesktop } = await import('./lib/desktop.js');
    const bin = findBinary();
    const t0 = Date.now();
    const env = await runAgentDesktop(['list-apps'], { bin, timeoutMs: 15000 });
    if (env.ok) ok(`agent-desktop 可用 · ${(env.data?.apps || []).length} 个应用 · ${Date.now() - t0}ms（${bin}）`);
    else if (env.error?.code === 'PERM_DENIED') bad(`agent-desktop 没有辅助功能权限：${env.error.message}`, env.error.suggestion);
    else bad(`desktop 工具用不了：[${env.error?.code}] ${env.error?.message}`,
      '在 vcorp-chrome 的安装目录里补装 agent-desktop（npm i agent-desktop@1.3.1），或设 AGENT_DESKTOP_BIN 指到它的可执行文件');
  }

  // 经验库里 agent 记下的「vcorp-chrome 的 X 不生效」——产品 bug 住在经验库里，
  // 没有这一栏就永远回不到开发者手上（screenshot 的 savePath 就是这么躺了一周的）
  try {
    const { LEARNINGS_DIR } = await import('./lib/learnings.js');
    const hits = [];
    for (const f of fs.readdirSync(LEARNINGS_DIR)) {
      if (!f.endsWith('.md')) continue;
      for (const line of fs.readFileSync(path.join(LEARNINGS_DIR, f), 'utf8').split('\n')) {
        if (/vcorp-chrome/.test(line) && /不生效|无效|没实现|不工作|静默|bug|坏了|绕过|绕法/i.test(line)) hits.push(`${f}: ${line.trim().slice(0, 110)}`);
        if (hits.length >= 6) break;
      }
    }
    if (hits.length) {
      console.log('\n经验库里记着的产品问题（agent 写的，值得看一眼）');
      for (const h of hits) console.log(`  ·  ${h}`);
    }
  } catch { /* 没有经验目录 */ }

  console.log('\n日志');
  console.log(`  桥日志   ${LOG_FILE}`);
  console.log(`  操作审计 ${AUDIT_FILE}   （vcorp-chrome audit 查看）`);
  console.log('');
}

// 真实 agent 的用法统计。v0.8 规划就说该固化，每次评审都得重写一遍脚本。
// 口径：排除 test/cli 类客户端，按命令计数、算相邻二元组、算命令之间的空档
// （≈模型回合）。「同一件事的 eval 次数有没有少、snapshot→snapshot 有没有少」
// 是感知层改动唯一的验收方式——执行变快在这里毫无意义。
function auditStats(days) {
  if (!fs.existsSync(AUDIT_FILE)) return console.log('还没有审计记录。');
  const since = Date.now() - days * 86400000;
  const rows = [];
  for (const l of fs.readFileSync(AUDIT_FILE, 'utf8').split('\n')) {
    if (!l) continue;
    try { const r = JSON.parse(l); if (Date.parse(r.t) >= since) rows.push(r); } catch { /* 坏行跳过 */ }
  }
  const isReal = (c) => c && !/^(test|cli|doctor|probe|dbg|smoke|live|stamp|agent-|old-|stayer|reloader|cleanup|c$)/.test(c);
  // cmd/res 按出现顺序配对，不按 id 建全局表：id 是「连接序号:消息号」，
  // 桥每重启一次序号就从 1 重数，全局表会让上周的 res 配到这周的 cmd 上
  const cmds = [];
  const res = new Map();
  const open = new Map();
  for (const r of rows) {
    if (r.ev === 'cmd') { if (isReal(r.client)) { cmds.push(r); open.set(r.id, r); } }
    else if (r.ev === 'res' && open.has(r.id)) { res.set(open.get(r.id), r); open.delete(r.id); }
  }
  if (!cmds.length) return console.log(`最近 ${days} 天没有真实 agent 的调用记录。`);

  const count = new Map();
  for (const r of cmds) count.set(r.cmd, (count.get(r.cmd) || 0) + 1);
  const bySid = new Map();
  for (const r of cmds) { if (!bySid.has(r.sid)) bySid.set(r.sid, []); bySid.get(r.sid).push(r); }
  const bigrams = new Map();
  const gaps = [];
  for (const list of bySid.values()) {
    list.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      const k = `${a.cmd}→${b.cmd}`;
      bigrams.set(k, (bigrams.get(k) || 0) + 1);
      const g = (Date.parse(b.t) - Date.parse(a.t) - (res.get(a)?.ms || 0)) / 1000;
      if (g > 0 && g < 600) gaps.push(g);
    }
  }
  gaps.sort((a, b) => a - b);
  const pct = (p) => gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))].toFixed(1) : '-';
  const ms = new Map();
  let bytes = 0, bytesN = 0;
  for (const r of cmds) {
    const rr = res.get(r);
    if (!rr) continue;
    if (rr.ms !== undefined) { if (!ms.has(r.cmd)) ms.set(r.cmd, []); ms.get(r.cmd).push(rr.ms); }
    if (rr.bytes !== undefined) { bytes += rr.bytes; bytesN++; }
  }
  const med = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const writes = ['click', 'type', 'select', 'fill', 'key', 'navigate'].reduce((n, c) => n + (count.get(c) || 0), 0);
  const act = count.get('act') || 0;
  const evalN = count.get('eval') || 0;

  console.log(`\n最近 ${days} 天 · 真实 agent ${cmds.length} 次调用 · ${bySid.size} 个会话\n`);
  console.log('命令分布（次数 · 占比 · 执行中位 ms）');
  for (const [c, n] of [...count.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${c.padEnd(12)} ${String(n).padStart(5)}  ${(100 * n / cmds.length).toFixed(1).padStart(5)}%  ${ms.has(c) ? String(med(ms.get(c))).padStart(6) : '     -'}`);
  }
  console.log(`\n回合空档（命令之间，≈模型回合）中位 ${pct(0.5)}s · p90 ${pct(0.9)}s · n=${gaps.length}`);
  console.log(`act 占写操作 ${act}/${act + writes}（${act + writes ? (100 * act / (act + writes)).toFixed(1) : 0}%）· eval ${evalN} 次（${(100 * evalN / cmds.length).toFixed(1)}%）`);
  if (bytesN) console.log(`回执体积 平均 ${Math.round(bytes / bytesN / 1024)}KB（${bytesN} 条有记录）`);
  console.log('\n相邻二元组 Top 10（连着出现＝前一个没回答问题）');
  for (const [k, n] of [...bigrams.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${k.padEnd(24)} ${n}`);
  const errs = new Map();
  for (const r of cmds) { const rr = res.get(r); if (rr && rr.ok === false) { const k = `${r.cmd} ${rr.error || ''}`; errs.set(k, (errs.get(k) || 0) + 1); } }
  if (errs.size) {
    console.log('\n错误 Top 8');
    for (const [k, n] of [...errs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${k.padEnd(28)} ${n}`);
  }
  // 1.3 起写操作回执带效果类别：none（真没反应）该越来越少，request-only 是以前会被误判的那批
  const eff = new Map();
  for (const r of cmds) { const e = res.get(r)?.effect; if (e) eff.set(e, (eff.get(e) || 0) + 1); }
  if (eff.size) {
    console.log('\n写操作效果（1.3 起记录）');
    for (const [k, n] of [...eff.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(18)} ${n}`);
  }
  const lrn = cmds.filter((r) => r.cmd === 'learnings');
  if (lrn.length) {
    const adopt = lrn.filter((r) => r.params?.adopt).length, save = lrn.filter((r) => r.params?.save).length;
    console.log(`\nlearnings ${lrn.length} 次 · 写回 ${save} · 剧本入库 ${adopt}`);
  }
  console.log('');
}

function printExtension() {
  const dir = path.join(ROOT, 'extension');
  console.log(`
装扩展：手动加载（这一版还没有自己的商店页）

  1. Chrome 打开  chrome://extensions ，右上角打开「开发者模式」
  2. 把这个文件夹拖到那一页上（或点「加载已解压的扩展程序」选中它）：

     ${dir}

     加 --reveal 会直接在访达 / 资源管理器里选中它，拖过去就行。

装好后扩展会自动连桥。跑 npx vcorp-chrome doctor 应该看到「Chrome 扩展在线」
`);
}

function revealExtensionDir() {
  const dir = path.join(ROOT, 'extension');
  try {
    if (process.platform === 'darwin') spawn('open', ['-R', dir], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'win32') spawn('explorer', ['/select,' + dir], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [path.dirname(dir)], { detached: true, stdio: 'ignore' }).unref();
  } catch { /* 打不开就算了，路径已经印在上面 */ }
}
