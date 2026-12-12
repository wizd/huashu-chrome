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
// A small closed set of reasons. The cloud sees the code, never an upstream
// body, header or URL, so a failing service cannot leak its own configuration.
const CODES = new Set([
  'denied', 'approval_timeout', 'not_configured', 'tool_not_allowed', 'busy', 'revoked',
  'too_large', 'upstream_auth', 'upstream_session', 'upstream_unreachable', 'upstream_timeout',
  'upstream_protocol', 'internal',
]);
const fail = (code, message) => Object.assign(new Error(message || 'Local MCP request failed.'), {
  code: CODES.has(code) ? code : 'internal',
});
const failure = () => fail('internal');
const missing = () => fail('not_configured', 'Local MCP connection is disabled or expired.');
// Connection-level problems invalidate the upstream session; a single refused or
// rejected call must not tear down a service for the rest of the task.
const FATAL = new Set(['revoked', 'upstream_auth', 'upstream_protocol', 'internal']);
const allowsTool = (entry, name) => typeof name === 'string' && TOOL.test(name) &&
  (entry.tools === null || (Array.isArray(entry.tools) && entry.tools.includes(name)));
const connectionView = ({ id, name, url, tools, header, confirm }) =>
  ({ id, name: name || id, url, tools, header, confirm: confirm === 'always' ? 'always' : 'never' });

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
  const bad = () => fail('upstream_protocol', 'The local MCP server returned a malformed reply.');
  if (!['application/json', 'text/event-stream'].includes(type) || !response.body) throw bad();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let buffer = '';
  const parse = data => {
    const msg = JSON.parse(data);
    if (msg?.jsonrpc !== '2.0' || msg.id !== id || msg.error || !object(msg.result)) throw bad();
    return msg.result;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      total += value?.byteLength || 0;
      if (total > MAX_BYTES) throw fail('too_large', 'The local MCP reply is too large to forward.');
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
        if (event.method && event.id !== undefined) throw bad();
      }
      if (done) throw bad();
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function createLocalMcp({ storage, fetcher = fetch, notify = () => {} }) {
  const sessions = new Map();
  const closed = new Map();
  let settings = Promise.resolve();
  let generation = 0;
  const approvals = new Map();
  // What the side panel shows the user after the fact: which task called which
  // tool on which service, and how it ended.
  const history = [];
  const record = entry => {
    history.unshift({ at: Date.now(), ...entry });
    history.length = Math.min(history.length, 50);
  };
  const preview = args => {
    const text = JSON.stringify(args ?? {});
    return text.length > 500 ? text.slice(0, 500) + '…' : text;
  };
  const approve = (session, name, args) => new Promise(resolve => {
    const id = crypto.randomUUID();
    const signal = session.abort.signal;
    const finish = outcome => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
      approvals.delete(id);
      resolve(outcome);
    };
    // Shorter than the cloud agent's own tool timeout, so an unanswered prompt
    // comes back as a stated reason instead of a timeout the agent cannot read.
    const timer = setTimeout(() => finish('approval_timeout'), 25_000);
    const cancelled = () => finish('denied');
    approvals.set(id, { view: { id, service: session.entry.name || session.entry.id, job: session.job, name, args }, finish });
    void Promise.resolve().then(() => notify({ kind: 'approval', service: session.entry.name || session.entry.id, tool: name }))
      .catch(() => {});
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
        approvals.get(data.request)?.finish(data.allow === true ? 'allowed' : 'denied');
        return [];
      }
      if (data.action === 'calls') return history.slice();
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
        if (data.confirm !== undefined && !['never', 'always'].includes(data.confirm)) throw failure();
        connection = {
          id, name, url, key, tools, header: data.header,
          confirm: data.confirm === 'always' ? 'always' : 'never',
          revision: crypto.randomUUID(),
        };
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
    let response;
    try {
      response = await fetcher(entry.url, {
        method, headers, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: method === 'DELETE' ? limit : AbortSignal.any([limit, session.abort.signal, session.deadline]),
        ...(method === 'POST' ? { body: JSON.stringify({
          jsonrpc: '2.0', ...(notification ? {} : { id: requestId }), method: rpcMethod, ...(params ? { params } : {}),
        }) } : {}),
      });
    } catch {
      if (session.abort.signal.aborted) throw fail('revoked', 'The local MCP connection was revoked.');
      if (limit.aborted || session.deadline?.aborted) throw fail('upstream_timeout', 'The local MCP server did not answer in time.');
      throw fail('upstream_unreachable', 'The browser could not reach the local MCP server.');
    }
    if (method === 'DELETE' || notification || !response.ok) {
      void response.body?.cancel().catch(() => {});
      if (method === 'DELETE' || (notification && response.status === 202)) return {};
      const status = response.status;
      if (status === 401 || status === 403) throw fail('upstream_auth', 'The local MCP server rejected the configured API key.');
      // Streamable HTTP: 404 retires the session id. The request was refused
      // before reaching a tool, so the caller may start a new session and retry.
      if (status === 404 && session.id) {
        session.id = '';
        session.version = '';
        throw fail('upstream_session', 'The local MCP session expired.');
      }
      if (status === 408 || status === 429 || status >= 500) {
        throw fail('upstream_unreachable', 'The local MCP server is not accepting requests.');
      }
      throw fail('upstream_protocol', 'The local MCP server refused the request.');
    }
    if (rpcMethod === 'initialize') {
      const id = response.headers.get('Mcp-Session-Id') || '';
      if (id && !/^[\x21-\x7e]{1,512}$/.test(id)) {
        void response.body?.cancel().catch(() => {});
        throw fail('upstream_protocol', 'The local MCP server returned an unusable session id.');
      }
      session.id = id;
    }
    return readReply(response, requestId);
  }

  // One attempt at the upstream service: open the MCP session if needed, then
  // run the single requested operation.
  async function run(session, entry, data, until) {
    session.deadline = AbortSignal.timeout(Math.max(1000, Math.min(20_000, until - Date.now())));
    if (!session.version) {
      const init = await send(session, 'POST', 'initialize', {
        protocolVersion: VERSIONS[0], capabilities: {}, clientInfo: { name: 'vcorp-chrome', version: '1.0.0' },
      });
      if (!VERSIONS.includes(init.protocolVersion) || !object(init.capabilities?.tools)) {
        throw fail('upstream_protocol', 'The local MCP server does not offer tools over this protocol version.');
      }
      session.version = init.protocolVersion;
      await send(session, 'POST', 'notifications/initialized', undefined, true);
    }
    // No arbitrary methods, headers, metadata, URLs or credential fields from the cloud.
    if (data.op !== 'list') return send(session, 'POST', 'tools/call', { name: data.name, arguments: data.args });
    // Keep upstream cursors local and expose only registered tools.
    const tools = [];
    const seen = new Set();
    let cursor;
    for (let page = 0; page < 16; page++) {
      const list = await send(session, 'POST', 'tools/list', cursor ? { cursor } : undefined);
      if (!Array.isArray(list.tools)) throw fail('upstream_protocol', 'The local MCP server returned no tool list.');
      for (const tool of list.tools) {
        if (allowsTool(entry, tool?.name) && !seen.has(tool.name)) {
          seen.add(tool.name);
          tools.push(tool);
        }
      }
      cursor = list.nextCursor;
      if (cursor === undefined) break;
      if (typeof cursor !== 'string' || !cursor || cursor.length > 2048 || page === 15) {
        throw fail('upstream_protocol', 'The local MCP server paginated its tool list without end.');
      }
    }
    return { tools };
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
    if (generation !== epoch) throw fail('revoked', 'The local MCP configuration changed during this request.');
    if (data.op === 'services') return {
      ids: entries.map(({ id }) => id),
      services: entries.map(({ id, name }) => ({ id, name: name || id })),
    };
    if (!LEASE.test(data.lease || '') || !SERVICE.test(data.service || '')) throw failure();
    const key = data.lease + ':' + data.service;
    for (const [id, expires] of closed) if (expires <= Date.now()) closed.delete(id);
    if (closed.has(key) || closed.size >= 4096) throw fail('revoked', 'This local MCP lease is closed.');
    const current = sessions.get(key);
    if (data.op !== 'list' && data.op !== 'call') throw failure();
    const entry = entries.find(item => item.id === data.service);
    if (!entry) throw missing();
    if (data.op === 'call' && (!allowsTool(entry, data.name) || !object(data.args))) {
      throw fail('tool_not_allowed', 'This tool is not on the allow list for this local MCP service.');
    }
    if (data.op === 'call' && new TextEncoder().encode(JSON.stringify(data.args)).length > 64 * 1024) {
      throw fail('too_large', 'The tool arguments are too large.');
    }
    if (!current && sessions.size >= MAX_SESSIONS) throw fail('busy', 'Too many local MCP sessions are open.');
    if (current && current.inUse) throw fail('busy', 'This local MCP service is already handling a call.');
    if (current && (current.entry.revision !== entry.revision || current.abort.signal.aborted)) {
      throw fail('revoked', 'This local MCP connection was changed or revoked.');
    }
    const session = current || {
      entry, abort: new AbortController(),
      job: { id: String(data.job?.id || '').slice(0, 80), title: String(data.job?.title || '').slice(0, 160) },
    };
    session.inUse = true;
    clearTimeout(session.timer);
    sessions.set(key, session);
    session.timer = setTimeout(() => removeSession(key, session), 10 * 60_000);
    // The whole hop stays inside the cloud gateway's own wait, so the agent
    // always receives a stated reason rather than its own client timeout.
    const until = Date.now() + 45_000;
    try {
      if (data.op === 'call') {
        // The task already names this service in its own settings. Ask again per
        // call only when the user asked this service to always confirm.
        if (entry.confirm === 'always') {
          const decision = await approve(session, data.name, data.args);
          if (decision !== 'allowed') {
            throw fail(decision, decision === 'denied'
              ? 'The user denied this local MCP call.'
              : 'No one answered the approval prompt in the browser in time.');
          }
        } else if (!session.announced) {
          session.announced = true;
          void Promise.resolve()
            .then(() => notify({ kind: 'call', service: entry.name || entry.id, tool: data.name, job: session.job }))
            .catch(() => {});
        }
      }
      if (session.abort.signal.aborted) throw fail('revoked', 'The local MCP connection was revoked.');
      const result = await run(session, entry, data, until).catch(error => {
        // A retired upstream session id is refused before it reaches a tool, so
        // one fresh attempt cannot repeat a side effect.
        if (error?.code !== 'upstream_session' || until - Date.now() < 5000) throw error;
        return run(session, entry, data, until);
      });
      if (session.abort.signal.aborted) throw fail('revoked', 'The local MCP connection was revoked.');
      // Guard against accidental echo of the configured credential or raw session ID.
      const serialized = JSON.stringify(result);
      if (new TextEncoder().encode(serialized).length > MAX_BYTES) {
        throw fail('too_large', 'The local MCP reply is too large to forward.');
      }
      if (serialized.includes(entry.key) ||
          serialized.includes(JSON.stringify(entry.key).slice(1, -1)) ||
          (session.id && session.id.length >= 8 && serialized.includes(session.id))) {
        throw fail('upstream_protocol', 'The local MCP reply echoed local credentials and was dropped.');
      }
      if (data.op === 'call') {
        record({ service: entry.name || entry.id, tool: data.name, job: session.job, args: preview(data.args), outcome: 'ok' });
      }
      return result;
    } catch (error) {
      const code = CODES.has(error?.code) ? error.code : 'internal';
      // Only connection-level trouble retires the session. A refused or failed
      // single call leaves the service usable for the rest of the task.
      if (FATAL.has(code) && sessions.get(key) === session) removeSession(key, session);
      if (data.op === 'call') {
        record({ service: entry.name || entry.id, tool: data.name, job: session.job, args: preview(data.args), outcome: code });
      }
      throw fail(code, error?.message);
    } finally {
      session.inUse = false;
    }
  }
  return { configure, execute, clear };
}
