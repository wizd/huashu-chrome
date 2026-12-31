import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// 模拟 chrome.debugger / chrome.storage / chrome.runtime，验证纯 CDP beforeunload 自动放行
const eventListeners = [];
const detachListeners = [];
const sentCommands = [];
let onPageEnable = null;

globalThis.chrome = {
  runtime: { getManifest: () => ({ name: 'vcorp-chrome' }) },
  storage: {
    local: { get: async () => ({ l2Disabled: false }) },
  },
  permissions: { onAdded: { addListener() {} } },
  debugger: {
    onEvent: { addListener: (fn) => eventListeners.push(fn) },
    onDetach: { addListener: (fn) => detachListeners.push(fn) },
    attach: async () => {},
    detach: async () => {},
    getTargets: async () => [],
    sendCommand: async ({ tabId }, method, params) => {
      sentCommands.push({ tabId, method, params });
      if (method === 'Page.enable' && onPageEnable) {
        onPageEnable(tabId);
      }
      return {};
    },
  },
};

const emitEvent = (tabId, method, params) => {
  for (const fn of eventListeners) fn({ tabId }, method, params);
};

const cdp = await import('../extension/cdp.js');

afterEach(async () => {
  sentCommands.length = 0;
  onPageEnable = null;
  await cdp.reapAll();
});

test('已 attach 时收到 beforeunload 弹窗，立即 CDP accept 且不记入 pendingDialog', async () => {
  await cdp.withL2(101, async () => {});
  sentCommands.length = 0;

  emitEvent(101, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });

  assert.equal(cdp.pendingDialog(101), null);
  assert.deepEqual(sentCommands, [
    { tabId: 101, method: 'Page.handleJavaScriptDialog', params: { accept: true } },
  ]);
});

test('未 attach 时 dismissBeforeUnload 按需探测到 Chrome 补发的 beforeunload 并自动放行', async () => {
  onPageEnable = (tabId) => {
    setTimeout(() => {
      emitEvent(tabId, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
    }, 10);
  };

  const dismissed = await cdp.dismissBeforeUnload(202, 300);

  assert.equal(dismissed, true);
  assert.equal(cdp.pendingDialog(202), null);
  assert.ok(
    sentCommands.some((c) => c.tabId === 202 && c.method === 'Page.handleJavaScriptDialog' && c.params?.accept === true),
    '应调用 Page.handleJavaScriptDialog({ accept: true })',
  );
});

test('非 beforeunload 弹窗（alert/confirm）绝不自动点掉，照旧记入 pendingDialog', async () => {
  onPageEnable = (tabId) => {
    setTimeout(() => {
      emitEvent(tabId, 'Page.javascriptDialogOpening', { type: 'confirm', message: '确认删除？' });
    }, 10);
  };

  const dismissed = await cdp.dismissBeforeUnload(303, 300);

  assert.equal(dismissed, false);
  assert.deepEqual(cdp.pendingDialog(303)?.type, 'confirm');
  assert.deepEqual(cdp.pendingDialog(303)?.message, '确认删除？');
  assert.equal(
    sentCommands.some((c) => c.method === 'Page.handleJavaScriptDialog'),
    false,
    '不应自动关闭 confirm 弹窗',
  );
});

test('无弹窗时 dismissBeforeUnload 返回 false 且不发 handleJavaScriptDialog', async () => {
  const dismissed = await cdp.dismissBeforeUnload(404, 60);

  assert.equal(dismissed, false);
  assert.equal(cdp.pendingDialog(404), null);
  assert.equal(
    sentCommands.some((c) => c.method === 'Page.handleJavaScriptDialog'),
    false,
  );
});
