// Only the extension origin can access this IndexedDB. Credentials are encrypted
// with a non-exportable Web Crypto key. Nothing here uses Chrome Sync or the cloud.
const STORE = 'localMcpConnections';
const AAD = new TextEncoder().encode('vcorp-chrome/local-mcp/v1');
const storageError = () => new Error('Could not read or save encrypted local MCP settings.');

function vaultRecord(mode, value) {
  return new Promise((resolve, reject) => {
    let failed = false;
    const fail = () => { failed = true; reject(storageError()); };
    const request = indexedDB.open('hc-local-mcp', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('vault');
    request.onerror = request.onblocked = fail;
    request.onsuccess = () => {
      const db = request.result;
      if (failed) { db.close(); return; }
      db.onversionchange = () => db.close();
      try {
        const tx = db.transaction('vault', mode);
        const store = tx.objectStore('vault');
        const operation = mode === 'readonly' ? store.get(STORE)
          : value === undefined ? store.delete(STORE) : store.put(value, STORE);
        tx.oncomplete = () => { db.close(); resolve(operation.result); };
        tx.onerror = tx.onabort = () => { db.close(); fail(); };
      } catch { db.close(); fail(); }
    };
  });
}

const browserVault = {
  read: () => vaultRecord('readonly'),
  write: record => vaultRecord('readwrite', record),
  remove: () => vaultRecord('readwrite'),
};

export function createLocalMcpStorage({ legacy, vault = browserVault } = {}) {
  let pending = Promise.resolve();
  const serialize = operation => {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  };
  async function save(value) {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: AAD }, key,
      new TextEncoder().encode(JSON.stringify(value)),
    );
    // Store the key and ciphertext in one transaction so a failed save cannot
    // replace one without the other. Each update gets its own key and nonce.
    await vault.write({ version: 1, key, iv, ciphertext });
  }
  return {
    get: () => serialize(async () => {
      try {
        const record = await vault.read();
        if (record) {
          if (record.version !== 1 || record.key?.extractable !== false) throw storageError();
          const plaintext = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: record.iv, additionalData: AAD }, record.key, record.ciphertext,
          );
          await legacy?.remove(STORE);
          return { [STORE]: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) };
        }
        const previous = (await legacy?.get(STORE))?.[STORE];
        if (previous !== undefined) {
          await save(previous);
          await legacy.remove(STORE);
        }
        return { [STORE]: previous };
      } catch { throw storageError(); }
    }),
    set: data => serialize(async () => {
      try {
        if (!data || data[STORE] === undefined) throw storageError();
        await save(data[STORE]);
        await legacy?.remove(STORE);
      } catch { throw storageError(); }
    }),
    remove: () => serialize(async () => {
      try {
        // If deleting the old copy fails, keep the durable copy until the user
        // can retry, instead of allowing a later read to restore revoked data.
        await legacy?.remove(STORE);
        await vault.remove();
      } catch { throw storageError(); }
    }),
  };
}
