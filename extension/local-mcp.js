// Tool-only MCP client. Upstream endpoints and credentials come exclusively from
// the trusted extension side panel and use the extension's encrypted local vault.
const STORE = 'localMcpConnections';
const MAX_BYTES = 192 * 1024;
const TIMEOUT = 15_000;
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVICE = /^[a-z][a-z0-9_-]{0,31}$/;
const TOOL = /^[A-Za-z0-9_.-]{1,128}$/;
const LEASE = /^[a-f0-9]{32}$/;
const MAX_SESSIONS = 24;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const failure = () => new Error('Local MCP request failed or was denied.');
const missing = () => new Error('Local MCP connection is disabled or expired.');
const allowsTool = (entry, name) => typeof name === 'string' && TOOL.test(name) &&
  (entry.tools === null || (Array.isArray(entry.tools) && entry.tools.includes(name)));
const connectionView = ({ id, name, url, tools, header }) => ({ id, name: name || id, url, tools, header });

export function localMcpEndpoint(value) {
  const url = new URL(String(value));
  if (url.username || url.password || url.hash || url.search || url.href.length > 2048) {
    throw new Error('The MCP URL must omit credentials, query parameters and fragments.');
  }
  if (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Use HTTPS, or HTTP on literal loopback 127.0.0.1 or [::1].');
  }
  return url.href;
}

async function readReply(response, id) {
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!['application/json', 'text/event-stream'].includes(type) || !response.body) throw failure();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let buffer = '';
  const parse = data => {
    const msg = JSON.parse(data);
    if (msg?.jsonrpc !== '2.0' || msg.id !== id || msg.error || !object(msg.result)) throw failure();
    return msg.result;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      total += value?.byteLength || 0;
      if (total > MAX_BYTES) throw failure();
      buffer += decoder.decode(value, { stream: !done });
      if (type === 'application/json') {
        if (done) return parse(buffer);
        continue;
      }
      let split;
      while ((split = /\r\n\r\n|\n\n|\r\r/.exec(buffer))) {
        const frame = buffer.slice(0, split.index);
        buffer = buffer.slice(split.index + split[0].length);
        const payload = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, '')).join('\n');
        if (!payload) continue;
        const event = JSON.parse(payload);
        if (event.id === id) return parse(payload);
        // No sampling, elicitation, or other server-initiated requests.
        if (event.method && event.id !== undefined) throw failure();
      }
      if (done) throw failure();
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function createLocalMcp({ storage, fetcher = fetch, onApproval = () => {} }) {
  const sessions = new Map();
  const closed = new Map();
  let settings = Promise.resolve();
  let generation = 0;
  const approvals = new Map();
  const approve = (session, name, args) => new Promise(resolve => {
    const id = crypto.randomUUID();
    const signal = session.abort.signal;
    const finish = allowed => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
      approvals.delete(id);
      resolve(allowed);
    };
    const cancelled = () => finish(false);
    const timer = setTimeout(cancelled, 60_000);
    approvals.set(id, { view: { id, service: session.entry.name || session.entry.id, job: session.job, name, args }, finish });
    void Promise.resolve().then(onApproval).catch(() => {});
    signal.addEventListener('abort', cancelled, { once: true });
    if (signal.aborted) cancelled();
  });
  const scope = cfg => JSON.stringify([cfg.origin, cfg.deviceId]);
  const registry = async cfg => {
    const data = (await storage.get(STORE))[STORE];
    return data?.scope === scope(cfg) && Array.isArray(data.entries) ? data.entries : [];
  };
  const removeSession = (key, session) => {
    if (sessions.get(key) !== session) return;
    sessions.delete(key);
    clearTimeout(session.timer);
    session.abort.abort();
    if (session.id) void send(session, 'DELETE').catch(() => {});
  };
  const clear = () => {
    generation++;
    for (const [key, session] of sessions) removeSession(key, session);
  };
  async function configure(cfg, data) {
    if (!cfg?.deviceId) throw missing();
    const task = settings.then(async () => {
      const entries = await registry(cfg);
      if (data.action === 'pending') return [...approvals.values()].map(item => item.view);
      if (data.action === 'decide') {
        approvals.get(data.request)?.finish(data.allow === true);
        return [];
      }
      if (data.action === 'list') return entries.map(connectionView);
      let id = data.id;
      let connection;
      if (data.action === 'save') {
        const url = localMcpEndpoint(data.url);
        const name = String(data.name ?? data.id ?? '').trim();
        if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
          throw new Error('Enter a service name of 1–64 characters. Chinese names are supported.');
        }
        id ||= entries.find(item => item.url === url)?.id || 'mcp-' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
        if (data.toolAccess !== undefined && !['all', 'selected'].includes(data.toolAccess)) throw failure();
        const selected = data.toolAccess === 'selected' ||
          (data.toolAccess === undefined && String(data.tools || '').trim() !== '');
        const tools = selected ? [...new Set(String(data.tools || '').trim().split(/\s*,\s*/))] : null;
        if (tools && (tools.length > 64 || tools.some(name => !TOOL.test(name)))) {
          throw new Error('Enter the exact allowed tool names, separated by commas.');
        }
        const key = String(data.key || '');
        if (!/^[\x21-\x7e]{8,2048}$/.test(key)) throw new Error('Enter an API key of 8–2048 printable characters without spaces.');
        if (!['bearer', 'x-api-key'].includes(data.header)) throw failure();
        if (url.includes(key) || url.includes(encodeURIComponent(key))) throw failure();
        connection = { id, name, url, key, tools, header: data.header, revision: crypto.randomUUID() };
      } else if (data.action !== 'remove') {
        throw failure();
      }
      if (!SERVICE.test(id || '')) throw failure();
      const next = entries.filter(item => item.id !== id);
      if (connection) {
        if (next.length >= 8) throw new Error('At most eight local MCP connections are allowed.');
        next.push(connection);
      }
      generation++;
      for (const [key, session] of sessions) {
        if (session.entry.id === id) removeSession(key, session);
      }
      await storage.set({ [STORE]: { scope: scope(cfg), entries: next } });
      return next.map(connectionView);
    });
    settings = task.catch(() => {});
    return task;
  }

  async function send(session, method, rpcMethod, params, notification = false) {
    const { entry } = session;
    const requestId = crypto.randomUUID();
    const headers = { Accept: 'application/json, text/event-stream' };
    headers[entry.header === 'bearer' ? 'Authorization' : 'X-API-Key'] =
      entry.header === 'bearer' ? 'Bearer ' + entry.key : entry.key;
    if (session.id) headers['Mcp-Session-Id'] = session.id;
    if (session.version) headers['MCP-Protocol-Version'] = session.version;
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    const limit = AbortSignal.timeout(method === 'DELETE' ? 3000 : TIMEOUT);
    const response = await fetcher(entry.url, {
      method, headers, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: method === 'DELETE' ? limit : AbortSignal.any([limit, session.abort.signal, session.deadline]),
      ...(method === 'POST' ? { body: JSON.stringify({
        jsonrpc: '2.0', ...(notification ? {} : { id: requestId }), method: rpcMethod, ...(params ? { params } : {}),
      }) } : {}),
    });
    if (method === 'DELETE' || notification || !response.ok) {
      void response.body?.cancel().catch(() => {});
      if (method === 'DELETE' || (notification && response.status === 202)) return {};
      throw failure();
    }
    if (rpcMethod === 'initialize') {
      const id = response.headers.get('Mcp-Session-Id') || '';
      if (id && !/^[\x21-\x7e]{1,512}$/.test(id)) {
        void response.body?.cancel().catch(() => {});
        throw failure();
      }
      session.id = id;
    }
    return readReply(response, requestId);
  }

  async function execute(cfg, data) {
    if (!cfg?.deviceId || !cfg.origin?.startsWith('https:') || cfg.paused || !object(data)) throw failure();
    // Process revocation before asynchronous reads so a delayed request cannot
    // recreate a session after its close message has arrived.
    if (data.op === 'close') {
      if (!LEASE.test(data.lease || '') || !SERVICE.test(data.service || '')) throw failure();
      const key = data.lease + ':' + data.service;
      for (const [id, expires] of closed) if (expires <= Date.now()) closed.delete(id);
      if (closed.size < 4096) closed.set(key, Date.now() + 3 * 60 * 60_000);
      const session = sessions.get(key);
      if (session) removeSession(key, session);
      return {};
    }
    const epoch = generation;
    await settings;
    const entries = await registry(cfg);
    if (generation !== epoch) throw failure();
    if (data.op === 'services') return {
      ids: entries.map(({ id }) => id),
      services: entries.map(({ id, name }) => ({ id, name: name || id })),
    };
    if (!LEASE.test(data.lease || '') || !SERVICE.test(data.service || '')) throw failure();
    const key = data.lease + ':' + data.service;
    for (const [id, expires] of closed) if (expires <= Date.now()) closed.delete(id);
    if (closed.has(key) || closed.size >= 4096) throw failure();
    const current = sessions.get(key);
    if (data.op !== 'list' && data.op !== 'call') throw failure();
    const entry = entries.find(item => item.id === data.service);
    if (!entry || (data.op === 'call' && (!allowsTool(entry, data.name) || !object(data.args)))) throw missing();
    if (data.op === 'call' && new TextEncoder().encode(JSON.stringify(data.args)).length > 64 * 1024) throw failure();
    if (!current && sessions.size >= MAX_SESSIONS) throw failure();
    if (current && (current.inUse || current.entry.revision !== entry.revision || current.abort.signal.aborted)) throw failure();
    const session = current || {
      entry, abort: new AbortController(),
      job: { id: String(data.job?.id || '').slice(0, 80), title: String(data.job?.title || '').slice(0, 160) },
    };
    session.inUse = true;
    clearTimeout(session.timer);
    sessions.set(key, session);
    session.timer = setTimeout(() => removeSession(key, session), 10 * 60_000);
    try {
      if (data.op === 'call' && !await approve(session, data.name, data.args)) throw failure();
      if (session.abort.signal.aborted) throw failure();
      session.deadline = AbortSignal.timeout(25_000);
      if (!session.version) {
        const init = await send(session, 'POST', 'initialize', {
          protocolVersion: VERSIONS[0], capabilities: {}, clientInfo: { name: 'vcorp-chrome', version: '1.0.0' },
        });
        if (!VERSIONS.includes(init.protocolVersion) || !object(init.capabilities?.tools)) throw failure();
        session.version = init.protocolVersion;
        await send(session, 'POST', 'notifications/initialized', undefined, true);
      }
      // No arbitrary methods, headers, metadata, URLs or credential fields from the cloud.
      let result;
      if (data.op === 'list') {
        // Keep upstream cursors local and expose only registered tools.
        const tools = [];
        const seen = new Set();
        let cursor;
        for (let page = 0; page < 16; page++) {
          const list = await send(session, 'POST', 'tools/list', cursor ? { cursor } : undefined);
          if (!Array.isArray(list.tools)) throw failure();
          for (const tool of list.tools) {
            if (allowsTool(entry, tool?.name) && !seen.has(tool.name)) {
              seen.add(tool.name);
              tools.push(tool);
            }
          }
          cursor = list.nextCursor;
          if (cursor === undefined) break;
          if (typeof cursor !== 'string' || !cursor || cursor.length > 2048 || page === 15) throw failure();
        }
        result = { tools };
      } else {
        result = await send(session, 'POST', 'tools/call', { name: data.name, arguments: data.args });
      }
      if (session.abort.signal.aborted) throw failure();
      // Guard against accidental echo of the configured credential or raw session ID.
      const serialized = JSON.stringify(result);
      if (new TextEncoder().encode(serialized).length > MAX_BYTES || serialized.includes(entry.key) ||
          serialized.includes(JSON.stringify(entry.key).slice(1, -1)) ||
          (session.id && session.id.length >= 8 && serialized.includes(session.id))) throw failure();
      return result;
    } catch {
      if (sessions.get(key) === session) removeSession(key, session);
      throw failure();
    } finally {
      session.inUse = false;
    }
  }
  return { configure, execute, clear };
}
