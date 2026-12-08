// 桌面能力的规矩与设备路由 —— 不需要桌面，进 `npm test`
//
// desktop-policy.js 是「agent 能碰桌面上哪些东西」的全部答案，device.js 是「命令落到哪台设备」。
// 每一条对应一种真实的风险：从 Chrome 的 UIA 树里点钱包和 vcorp 侧栏、替用户点浏览器的
// 任务批准通知、一段文字被当成命令行开关、云端操作终端、拿别的会话的 ref 来点。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkDesktop, checkObserved, recordOf, filterWindows, checkSteps, cleanApps, appsToAsk, deskAutoFor, sensitivity, STEPS_MAX, isFileDialogTree,
} from '../extension/desktop-policy.js';
import { resolveTarget, routeHere, stampFrom, cleanDevice, capOf, browserIdentity, defaultDeviceName, cleanDeviceName, DEVICE_NAME_MAX } from '../extension/device.js';
import { DesktopSession, formatExitError, prepareBinaryEnv } from '../src/lib/desktop.js';
import { recheck } from '../native-host/host.js';
import { CLOUD_CMDS, checkCommand } from '../extension/cloud-policy.js';
import { extensionId, allowedOrigins, STORE_EXTENSION_ID } from '../src/lib/native-install.js';

const denied = (fn, code = 'DESKTOP_DENIED') => assert.throws(fn, (e) => e.code === code);

const node = (role, name, ref, extra = {}) => ({ role, name, ...(ref ? { ref_id: ref } : {}), ...extra });

// Chrome 主窗口：地址栏旁的钱包按钮、vcorp 侧栏的「断开并忘记这个服务器」都在树里
const chromeMain = recordOf({
  snapshot_id: 'schrome01', app: 'chrome.exe', window: { id: 'w-1', title: 'VCorp - Google Chrome' },
  tree: node('window', 'VCorp - Google Chrome', null, { children: [
    node('button', 'MetaMask', '@schrome01:e1'),
    node('button', '断开并忘记这个服务器', '@schrome01:e2'),
  ] }),
});

// 浏览器弹出的系统打开对话框：文件名框 1148、打开按钮 1
const fileDialog = recordOf({
  snapshot_id: 'sdialog01', app: 'chrome.exe', window: { id: 'w-2', title: '打开' },
  tree: node('dialog', '打开', null, { children: [
    node('textfield', '文件名(N):', '@sdialog01:e1', { native_id: { value: '1148' } }),
    node('button', '打开(O)', '@sdialog01:e2', { native_id: { value: '1' } }),
  ] }),
});

const notepad = recordOf({
  snapshot_id: 'snote01', app: 'notepad.exe', window: { id: 'w-3', title: '无标题 - 记事本' },
  tree: node('window', '记事本', null, { children: [
    node('textfield', '文本编辑器', '@snote01:e1'),
    node('button', '删除', '@snote01:e2'),
    node('button', '立即支付', '@snote01:e3'),
  ] }),
});

const recs = { schrome01: chromeMain, sdialog01: fileDialog, snote01: notepad };
const windows = {
  'w-1': { app: 'chrome.exe', title: 'VCorp - Google Chrome' },
  'w-2': { app: 'chrome.exe', title: '打开' },
  'w-3': { app: 'notepad.exe', title: '无标题 - 记事本' },
};
const ctx = (o = {}) => ({ channel: 'local', session: 'vc-test', lookup: (id) => recs[id] || null, windows: (id) => windows[id] || null, ...o });

test('浏览器主窗口整个不碰：快照、点它树里的按钮、按键都拒绝', () => {
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'chrome.exe' }, ctx()));
  denied(() => checkDesktop({ cmd: 'snapshot', window: 'w-1' }, ctx()));
  denied(() => checkDesktop({ cmd: 'click', ref: '@schrome01:e1' }, ctx()));
  denied(() => checkDesktop({ cmd: 'press', keys: 'ctrl+w', app: 'msedge' }, ctx()));
  // 拍回来的树不是文件对话框，整份作废
  denied(() => checkObserved(chromeMain));
});

test('浏览器弹出的文件对话框放行：先按窗口拍，认出控件组之后能填能点', () => {
  const pre = checkDesktop({ cmd: 'snapshot', window: 'w-2' }, ctx());
  assert.deepEqual(pre.argv.slice(0, 2), ['snapshot', '--window-id=w-2']);
  checkObserved(fileDialog);
  const t = checkDesktop({ cmd: 'set-value', ref: '@sdialog01:e1', value: 'C:\\a.png' }, ctx());
  assert.deepEqual(t.argv, ['set-value', '@sdialog01:e1', '--session=vc-test', '--', 'C:\\a.png']);
  assert.equal(checkDesktop({ cmd: 'click', ref: '@sdialog01:e2' }, ctx()).sensitive, null);
});

test('用户给的文字不会变成命令行开关', () => {
  const t = checkDesktop({ cmd: 'type', ref: '@snote01:e1', text: '--headed' }, ctx({ channel: 'cloud', apps: ['notepad'] }));
  assert.ok(!t.argv.slice(0, t.argv.indexOf('--')).includes('--headed'));
  assert.equal(t.argv.at(-1), '--headed');
  const f = checkDesktop({ cmd: 'find', app: 'notepad.exe', name: '--session=other' }, ctx());
  assert.ok(f.argv.includes('--name=--session=other'));
  assert.ok(f.argv.includes('--session=vc-test'));
  denied(() => checkDesktop({ cmd: 'press', app: 'notepad.exe', keys: '-h' }, ctx()));
  denied(() => checkDesktop({ cmd: 'press', app: 'notepad.exe', keys: 'ctrl+s --force' }, ctx()));
  denied(() => checkDesktop({ cmd: 'snapshot', window: 'w-1 --headed' }, ctx()));
});

test('ref 必须来自本会话拍过的快照，且是完整形式', () => {
  denied(() => checkDesktop({ cmd: 'click', ref: 'e2' }, ctx()));
  denied(() => checkDesktop({ cmd: 'click', ref: '@sother99:e1' }, ctx()));
  denied(() => checkDesktop({ cmd: 'snapshot', window: 'w-999' }, ctx()));
});

test('付款类目标识别为 pay，发送/删除识别为 sensitive', () => {
  assert.equal(checkDesktop({ cmd: 'click', ref: '@snote01:e3' }, ctx()).sensitive, 'pay');
  assert.equal(checkDesktop({ cmd: 'click', ref: '@snote01:e2' }, ctx()).sensitive, 'sensitive');
  assert.equal(checkDesktop({ cmd: 'get', ref: '@snote01:e3' }, ctx()).sensitive, null);
  assert.equal(sensitivity('Send'), 'sensitive');
  assert.equal(sensitivity('打开'), null);
});

test('浏览器发出的通知不能替用户点：任务批准和付款确认都在那里', () => {
  denied(() => checkDesktop({ cmd: 'notification-action', app: 'Google Chrome', index: 1, action: '允许' }, ctx()));
  denied(() => checkDesktop({ cmd: 'notification-action', app: 'vcorp-chrome', index: 1, action: '允许' }, ctx()));
  const ok = checkDesktop({ cmd: 'notification-action', app: 'Slack', index: 2, action: 'Reply' }, ctx());
  assert.deepEqual(ok.argv.slice(-2), ['--', 'Reply']);
});

test('密码管理器两条通道都不碰；终端、注册表只有云端不碰', () => {
  denied(() => checkDesktop({ cmd: 'snapshot', app: '1Password.exe' }, ctx()));
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'Bitwarden' }, ctx({ channel: 'cloud', apps: ['bitwarden'] })));
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'powershell.exe' }, ctx({ channel: 'cloud', apps: ['powershell'] })));
  denied(() => checkDesktop({ cmd: 'launch', app: 'regedit' }, ctx({ channel: 'cloud', apps: ['regedit'] })));
  assert.equal(checkDesktop({ cmd: 'snapshot', app: 'powershell.exe' }, ctx()).cmd, 'snapshot');
});

test('云端：没批准的应用不碰，不能用真实输入、截图、剪贴板读取、通知', () => {
  const cloud = ctx({ channel: 'cloud', apps: ['notepad'] });
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'Weixin.exe' }, cloud), 'APP_NOT_APPROVED');
  assert.equal(checkDesktop({ cmd: 'snapshot', app: 'Notepad.exe' }, cloud).app, 'Notepad.exe');
  denied(() => checkDesktop({ cmd: 'click', ref: '@snote01:e1', headed: true }, cloud));
  for (const cmd of ['screenshot', 'clipboard-get', 'list-notifications', 'focus-window']) {
    denied(() => checkDesktop({ cmd, app: 'notepad.exe' }, cloud));
  }
  denied(() => checkDesktop({ cmd: 'list-windows' }, cloud));
});

test('list-windows：云端看不到浏览器主窗口的标题，本机看得到但标成不可操作', () => {
  const list = [
    { id: 'w-1', app_name: 'chrome.exe', title: '网银 - Google Chrome' },
    { id: 'w-2', app_name: 'chrome.exe', title: '打开' },
    { id: 'w-3', app_name: 'notepad.exe', title: '记事本' },
    { id: 'w-4', app_name: 'powershell.exe', title: 'PS' },
  ];
  assert.deepEqual(filterWindows(list, 'cloud').map((w) => w.id), ['w-2', 'w-3']);
  const local = filterWindows(list, 'local');
  assert.equal(local.length, 4);
  assert.ok(local[0].blocked);
  assert.ok(!local[1].blocked && !local[3].blocked);
});

test('steps：非空、有上限、不嵌套、只认表里的命令', () => {
  denied(() => checkSteps([]));
  denied(() => checkSteps(Array.from({ length: STEPS_MAX + 1 }, () => ({ cmd: 'list-apps' }))));
  denied(() => checkSteps([{ cmd: 'list-apps', steps: [] }]));
  denied(() => checkSteps([{ cmd: 'rm' }]));
});

test('云端申请应用：浏览器和黑名单应用申请不了，重复的合并；开自动允许后免询问直接放行（已拒绝的除外）', () => {
  const { apps, bad } = cleanApps(['Weixin.exe', 'weixin', 'chrome', 'cmd.exe', 'Notepad']);
  assert.deepEqual(apps, ['weixin', 'notepad']);
  assert.deepEqual(bad, ['chrome', 'cmd.exe']);
  assert.deepEqual(appsToAsk(['weixin', 'notepad', 'excel'], { apps: ['weixin'], refused: ['excel'] }), { ask: ['notepad'], grant: [], covered: ['weixin'] });
  assert.deepEqual(appsToAsk(['weixin', 'notepad', 'excel'], { apps: ['weixin'], refused: ['excel'], auto: true }), { ask: [], grant: ['notepad'], covered: ['weixin'] });
});

test('桌面自动允许：本人与组织成员分开控制；开自动允许仍拦截密码管理器、终端、浏览器主窗口与付款', () => {
  const own = { jobId: 'j1' };
  const lent = { jobId: 'j2', grant: { id: 'g1', for: 'bob', desktop: true } };
  assert.equal(deskAutoFor(own, null), false);
  assert.equal(deskAutoFor(own, { deskAuto: false, grantOk: true, grantDesk: true, grantDeskAuto: true }), false);
  assert.equal(deskAutoFor(own, { deskAuto: true }), true);
  // 本人的 deskAuto / autoConfirm 不会顺带放行组织成员
  assert.equal(deskAutoFor(lent, { deskAuto: true, autoConfirm: true, grantOk: true, grantDesk: true, grantDeskAuto: false }), false);
  assert.equal(deskAutoFor(lent, { grantOk: false, grantDesk: true, grantDeskAuto: true }), false);
  assert.equal(deskAutoFor(lent, { grantOk: true, grantDesk: false, grantDeskAuto: true }), false);
  assert.equal(deskAutoFor(lent, { grantOk: true, grantDesk: true, grantDeskAuto: true }), true);

  // autoApps: true 免去 APP_NOT_APPROVED，但硬红线不变
  const cloudAuto = ctx({ channel: 'cloud', apps: [], refused: ['excel'], autoApps: true });
  assert.equal(checkDesktop({ cmd: 'snapshot', app: 'Weixin.exe' }, cloudAuto).app, 'Weixin.exe');
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'Excel.exe' }, cloudAuto), 'APP_NOT_APPROVED');
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'Bitwarden' }, cloudAuto), 'DESKTOP_DENIED');
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'powershell.exe' }, cloudAuto), 'DESKTOP_DENIED');
  denied(() => checkDesktop({ cmd: 'snapshot', app: 'chrome.exe' }, cloudAuto), 'DESKTOP_DENIED');
  assert.equal(checkDesktop({ cmd: 'click', ref: '@snote01:e3' }, cloudAuto).sensitive, 'pay');
  assert.equal(checkDesktop({ cmd: 'click', ref: '@snote01:e2' }, cloudAuto).sensitive, 'sensitive');
});

test('执行器：付款按钮拒绝；批处理里碰到发送/删除就停，后面的步骤不做', async () => {
  const calls = [];
  const fake = async (argv) => {
    calls.push(argv);
    if (argv[0] === 'list-windows') return { ok: true, data: [] };
    return { ok: true, data: { disposition: { delivery: 'delivered_verified', retry: 'unsafe' } } };
  };
  const s = new DesktopSession({ session: 'vc-test', bin: 'x', run: fake });
  s.remember(notepad);
  await assert.rejects(s.run({ cmd: 'click', ref: '@snote01:e3' }), (e) => e.code === 'PAY_REFUSED');
  const r = await s.run({ steps: [
    { cmd: 'type', ref: '@snote01:e1', text: 'hi' },
    { cmd: 'click', ref: '@snote01:e2' },
    { cmd: 'press', app: 'notepad.exe', keys: 'ctrl+s' },
  ] });
  assert.equal(r.stopped, true);
  assert.deepEqual(calls.map((a) => a[0]), ['type']);
});

test('原生宿主二审：扩展那侧漏了，真实输入、截图、陌生开关、别的会话照样过不去', () => {
  assert.equal(recheck(['list-windows', '--app=notepad', '--session=cloud-j1']), null);
  assert.equal(recheck(['type', '@snote01:e1', '--session=cloud-j1', '--', '--headed']), null);
  assert.equal(recheck(['press', 'ctrl+s', '--app=notepad', '--session=cloud-j1']), null);
  assert.match(recheck(['click', '@snote01:e1', '--headed', '--session=cloud-j1']), /白名单/);
  assert.match(recheck(['press', 'ctrl+s', '--force', '--app=x', '--session=cloud-j1']), /白名单/);
  assert.match(recheck(['screenshot', '--app=notepad', '--session=cloud-j1']), /云端不能用/);
  assert.match(recheck(['clipboard-get']), /云端不能用/);
  assert.match(recheck(['find', '--app=x', '--name=y', '--session=vc-local']), /session/);
  assert.match(recheck(['find', '--app=x', '--name=y']), /session/);
  assert.match(recheck(['find', '--app', 'x', '--session=cloud-j1']), /白名单/);
});

test('宿主清单只放行本扩展：扩展 id 由 manifest 的 key 算出', () => {
  // Chrome 文档里的算法：公钥 sha256 的前 32 个十六进制位映射到 a-p
  const id = extensionId(Buffer.from('test-key').toString('base64'));
  assert.match(id, /^[a-p]{32}$/);
  assert.equal(id, extensionId(Buffer.from('test-key').toString('base64')));
});

test('宿主清单同时放行开发者模式版和商店版：商店包没有 key，id 算不出来', () => {
  const id = extensionId(Buffer.from('test-key').toString('base64'));
  assert.deepEqual(allowedOrigins(id), [`chrome-extension://${id}/`, `chrome-extension://${STORE_EXTENSION_ID}/`]);
  assert.deepEqual(allowedOrigins(STORE_EXTENSION_ID), [`chrome-extension://${STORE_EXTENSION_ID}/`]);
  const extra = extensionId(Buffer.from('oem-key').toString('base64'));
  assert.deepEqual(allowedOrigins(id, [extra]), [
    `chrome-extension://${id}/`,
    `chrome-extension://${STORE_EXTENSION_ID}/`,
    `chrome-extension://${extra}/`,
  ]);
  assert.throws(() => allowedOrigins(id, ['not-valid-id']), /无效的扩展 ID/);
});

test('云端命令表：desktop / apps 可用，apps 申请过滤掉浏览器和终端，且全路径绕不过黑名单', () => {
  for (const cmd of ['desktop', 'apps', 'devices']) assert.ok(CLOUD_CMDS.has(cmd), cmd);
  const p = checkCommand('apps', { add: ['Weixin.exe', 'powershell', 'msedge', 'C:\\Windows\\System32\\cmd.exe', '/usr/bin/bash'], reason: '  回 消息 ' }, { hosts: [], origin: 'https://maker.vcorp.ai' });
  assert.deepEqual(p.add, ['weixin']);
  assert.deepEqual(p.bad, ['powershell', 'msedge', 'C:\\Windows\\System32\\cmd.exe', '/usr/bin/bash']);
  assert.equal(p.reason, '回 消息');

  // deskAuto 开启时也不能借完整路径绕过黑名单启动终端/解释器/密码管理器
  for (const badApp of ['C:\\Windows\\System32\\cmd.exe', '/System/Applications/Utilities/Terminal.app', 'Visual Studio Code', 'Passwords', 'python3']) {
    denied(() => checkDesktop({ cmd: 'launch', app: badApp }, ctx({ channel: 'cloud', autoApps: true, session: 'cloud-j1' })), 'DESKTOP_DENIED');
  }
  assert.ok(recheck(['launch', '--session=cloud-j1', '--', 'C:\\Windows\\System32\\cmd.exe']));
  assert.ok(recheck(['launch', '--session=cloud-j1', '--', 'powershell']));
  assert.ok(recheck(['launch', '--session=cloud-j1', '--', 'Google Chrome']));
  assert.ok(recheck(['snapshot', '--app=C:\\Windows\\System32\\cmd.exe', '--session=cloud-j1']));

  // 云端 press 禁止系统级快捷键
  for (const keys of ['win+r', 'cmd+space', 'alt+tab', 'ctrl+shift+esc', 'alt+f4']) {
    denied(() => checkDesktop({ cmd: 'press', app: 'notepad', keys }, ctx({ channel: 'cloud', apps: ['notepad'], session: 'cloud-j1' })), 'DESKTOP_DENIED');
  }
  // 未记录在快照里的 ref 编号禁止盲猜绕过敏感校验
  denied(() => checkDesktop({ cmd: 'click', ref: '@snote01:e999' }, ctx({ channel: 'cloud', apps: ['notepad'], session: 'cloud-j1' })), 'DESKTOP_DENIED');
  // 含网页 document 节点的树不能伪造系统文件对话框
  assert.equal(isFileDialogTree(node('window', 'x', null, { children: [
    node('document', 'page', null, { children: [
      node('textfield', 'f', '@s1:e1', { native_id: { value: '1148' } }),
      node('button', 'ok', '@s1:e2', { native_id: { value: '1' } }),
    ] }),
  ] })), false);
});

// ---------- 设备 ----------

const devs = [
  { id: 'browser-a', kind: 'browser', name: '家里 Chrome', online: true },
  { id: 'browser-b', kind: 'browser', name: '公司 Chrome', online: false },
  { id: 'desktop-m_1', kind: 'desktop', name: '家里电脑', machine: 'm_1', parent: 'browser-a', online: true },
];

test('设备路由：指定的必须在名单里、类型对、在线；不指定时同类唯一才落', () => {
  assert.equal(resolveTarget(devs, { cap: 'browser' }).id, 'browser-a');
  assert.equal(resolveTarget(devs, { cap: 'desktop' }).id, 'desktop-m_1');
  denied(() => resolveTarget(devs, { cap: 'browser', want: 'browser-b' }), 'DEVICE_OFFLINE');
  denied(() => resolveTarget(devs, { cap: 'browser', want: 'desktop-m_1' }), 'NO_DEVICE');
  denied(() => resolveTarget(devs, { cap: 'browser', want: 'phone-x' }), 'DEVICE_NOT_IN_JOB');
  const two = devs.map((d) => ({ ...d, online: true }));
  assert.throws(() => resolveTarget(two, { cap: 'browser' }), (e) => e.code === 'AMBIGUOUS_DEVICE' && e.details.candidates.length === 2);
});

test('中继只替自己名下的设备转发；老消息归自己', () => {
  const self = devs[0];
  const children = [devs[2]];
  assert.equal(routeHere({ cmd: 'click' }, { self, children }).device.id, 'browser-a');
  assert.equal(routeHere({ cmd: 'desktop', cap: 'desktop' }, { self, children }).relay, true);
  denied(() => routeHere({ cmd: 'click', to: { device: 'browser-b' } }, { self, children }), 'DEVICE_NOT_HERE');
  denied(() => routeHere({ cmd: 'click', to: { device: 'desktop-m_1' } }, { self, children }), 'NO_DEVICE');
  assert.equal(capOf({ cap: 'weird' }), 'browser');
});

test('来源由执行方盖章，payload 里自带的 from 被覆盖；坏设备记录被丢弃', () => {
  const out = stampFrom({ ok: true, from: { device: 'browser-b' } }, devs[2]);
  assert.deepEqual(out.from, { device: 'desktop-m_1', kind: 'desktop', machine: 'm_1' });
  assert.equal(cleanDevice({ id: 'a b', kind: 'browser' }), null);
  assert.equal(cleanDevice({ id: 'x', kind: 'toaster' }), null);
});

test('浏览器实例自报种类和系统，默认名字由它们拼成，用户起的名字只做清洗', () => {
  const winChrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  const brands = (...names) => names.map((brand) => ({ brand, version: '140' }));
  assert.deepEqual(browserIdentity({ brands: brands('Chromium', 'Google Chrome', 'Not=A?Brand'), platform: 'Windows', ua: winChrome }), { browser: 'chrome', platform: 'windows' });
  assert.deepEqual(browserIdentity({ brands: brands('Chromium', 'Microsoft Edge'), platform: 'macOS' }), { browser: 'edge', platform: 'macos' });
  assert.deepEqual(browserIdentity({ brands: brands('Chromium', 'Brave'), platform: 'Linux' }), { browser: 'brave', platform: 'linux' });
  assert.deepEqual(browserIdentity({ brands: brands('Chromium'), platform: 'Chrome OS' }), { browser: 'chromium', platform: 'chromeos' });
  // 没有 userAgentData 的老浏览器只能看 UA；Edge 的 UA 里同时有 Chrome/ 和 Edg/
  assert.deepEqual(browserIdentity({ ua: `${winChrome} Edg/140.0.0.0` }), { browser: 'edge', platform: 'windows' });
  assert.deepEqual(browserIdentity({ ua: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/140.0.0.0' }), { browser: 'chrome', platform: 'chromeos' });
  assert.deepEqual(browserIdentity({}), { browser: 'chromium', platform: '' });

  assert.equal(defaultDeviceName({ browser: 'edge', platform: 'windows' }), 'Edge · Windows');
  assert.equal(defaultDeviceName({ browser: 'nope', platform: '' }), 'Chromium');
  assert.equal(cleanDeviceName('  公司\n的  Edge\u0000 '), '公司 的 Edge');
  assert.equal(cleanDeviceName('x'.repeat(100)).length, DEVICE_NAME_MAX);
  assert.equal(cleanDeviceName(null), '');
});

test('formatExitError 区分缺 VC++ 运行库（0xC0000135）与其它非 JSON 退出', () => {
  const bin = 'C:\\app\\bin\\agent-desktop-win32-x64.exe';
  for (const code of [3221225781, -1073741515]) {
    const d = formatExitError({ code, signal: null, line: '', errText: '', bin, platform: 'win32' });
    assert.equal(d.code, 'DESKTOP_UNAVAILABLE');
    assert.equal(d.delivery, 'not_delivered');
    assert.match(d.message, /0xC0000135/);
    assert.match(d.message, /Visual C\+\+/);
    assert.ok(d.message.includes(bin));
  }
  const crash = formatExitError({ code: 3221225477, signal: null, line: '', errText: '', bin, platform: 'win32' });
  assert.equal(crash.code, 'INTERNAL');
  assert.match(crash.message, /无输出/);
  assert.match(crash.message, /0xC0000005/);
  assert.ok(crash.message.includes(bin));

  const sig = formatExitError({ code: null, signal: 'SIGKILL', line: '', errText: 'killed', bin: '/tmp/ad', platform: 'darwin' });
  assert.equal(sig.code, 'INTERNAL');
  assert.match(sig.message, /killed/);
  assert.match(sig.message, /信号 SIGKILL/);
  assert.ok(sig.message.includes('/tmp/ad'));
});

test('prepareBinaryEnv 在 macOS 上自动注入 helper 路径，不覆盖已有设置', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcorp-ad-'));
  try {
    const bin = path.join(dir, 'agent-desktop-darwin-arm64');
    const bundled = path.join(dir, 'agent-desktop-macos-helper-darwin-arm64');
    const plain = path.join(dir, 'agent-desktop-macos-helper');
    fs.writeFileSync(bin, '');
    fs.writeFileSync(plain, '');

    const base = { PATH: '/usr/bin' };
    // 只有平铺名时用平铺名
    const e1 = prepareBinaryEnv(bin, { platform: 'darwin', arch: 'arm64', env: base });
    assert.equal(e1.AGENT_DESKTOP_MACOS_HELPER_PATH, plain);
    assert.equal(base.AGENT_DESKTOP_MACOS_HELPER_PATH, undefined);

    // 带平台后缀的 bundled 优先（npm 12 未跑 postinstall 时只有这个）
    fs.writeFileSync(bundled, '');
    const e2 = prepareBinaryEnv(bin, { platform: 'darwin', arch: 'arm64', env: base });
    assert.equal(e2.AGENT_DESKTOP_MACOS_HELPER_PATH, bundled);

    // 用户显式设过的不覆盖
    const custom = { AGENT_DESKTOP_MACOS_HELPER_PATH: '/custom/helper' };
    const e3 = prepareBinaryEnv(bin, { platform: 'darwin', arch: 'arm64', env: custom });
    assert.equal(e3.AGENT_DESKTOP_MACOS_HELPER_PATH, '/custom/helper');

    // PATH 裸名和 Windows 原样返回
    assert.equal(prepareBinaryEnv('agent-desktop', { platform: 'darwin', arch: 'arm64', env: base }), base);
    assert.equal(prepareBinaryEnv(bin, { platform: 'win32', arch: 'x64', env: base }), base);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

