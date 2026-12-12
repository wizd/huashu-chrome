import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalMcpStorage } from '../extension/local-mcp-storage.js';

const STORE = 'localMcpConnections';
const registry = {
  scope: '["https://maker.example","browser-1"]',
  entries: [{ id: 'wechat', name: '微信 MCP', url: 'https://local.example/mcp', key: 'private-api-key-marker' }],
};

function fixture() {
  let record;
  let previous;
  return {
    vault: {
      read: async () => structuredClone(record),
      write: async value => { record = structuredClone(value); },
      remove: async () => { record = undefined; },
    },
    legacy: {
      get: async () => ({ [STORE]: structuredClone(previous) }),
      set: value => { previous = structuredClone(value); },
      remove: async () => { previous = undefined; },
    },
    record: () => record,
  };
}

test('encrypted local settings survive new worker instances and contain no plaintext credential', async () => {
  const f = fixture();
  await createLocalMcpStorage(f).set({ [STORE]: registry });
  const record = f.record();
  assert.equal(record.key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', record.key));
  assert.ok(!Buffer.from(record.ciphertext).includes(registry.entries[0].key));
  assert.ok(!JSON.stringify(record).includes(registry.entries[0].key));
  assert.deepEqual(await createLocalMcpStorage(f).get(STORE), { [STORE]: registry });
  await createLocalMcpStorage(f).set({ [STORE]: { ...registry, entries: [] } });
  assert.notDeepEqual(f.record().iv, record.iv);
  assert.deepEqual((await createLocalMcpStorage(f).get(STORE))[STORE].entries, []);
});

test('legacy settings migrate only after the encrypted record is saved successfully', async () => {
  const f = fixture();
  f.legacy.set(registry);
  const fail = createLocalMcpStorage({
    ...f, vault: { ...f.vault, write: async () => { throw new Error('disk full'); } },
  });
  await assert.rejects(fail.get(STORE), /encrypted local MCP settings/);
  assert.deepEqual((await f.legacy.get(STORE))[STORE], registry);
  assert.equal(f.record(), undefined);
  assert.deepEqual((await createLocalMcpStorage(f).get(STORE))[STORE], registry);
  assert.equal((await f.legacy.get(STORE))[STORE], undefined);
});

test('tampering and failed updates preserve the existing encrypted record', async () => {
  const f = fixture();
  await createLocalMcpStorage(f).set({ [STORE]: registry });
  const original = structuredClone(f.record());
  await assert.rejects(createLocalMcpStorage({
    ...f, vault: { ...f.vault, write: async () => { throw new Error('disk full'); } },
  }).set({ [STORE]: { ...registry, entries: [] } }), /encrypted local MCP settings/);
  assert.deepEqual((await createLocalMcpStorage(f).get(STORE))[STORE], registry);
  new Uint8Array(f.record().ciphertext)[0] ^= 1;
  await assert.rejects(createLocalMcpStorage(f).get(STORE), /encrypted local MCP settings/);
  assert.ok(f.record(), 'Unreadable settings are not silently discarded.');
  await f.vault.write(original);
  assert.deepEqual((await createLocalMcpStorage(f).get(STORE))[STORE], registry);
});

test('unpairing removes encrypted settings and any legacy copy', async () => {
  const f = fixture();
  const storage = createLocalMcpStorage(f);
  await storage.set({ [STORE]: registry });
  f.legacy.set(registry);
  await storage.remove(STORE);
  assert.equal(f.record(), undefined);
  assert.equal((await f.legacy.get(STORE))[STORE], undefined);
  assert.equal((await createLocalMcpStorage(f).get(STORE))[STORE], undefined);
});
