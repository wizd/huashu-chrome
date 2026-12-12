import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createLocalMcp, localMcpEndpoint } from '../extension/local-mcp.js';

const cfg = { origin: 'https://maker.example', deviceId: 'browser-1' };
const lease = 'a'.repeat(32);
const key = 'LOCAL-API-KEY-ONLY';
const tool = { name: 'read_notes', inputSchema: { type: 'object', properties: {} } };

function fixture(t, reply = () => undefined) {
  const values = {};
  const requests = [];
  const storage = {
    get: async name => structuredClone({ [name]: values[name] }),
    set: async data => Object.assign(values, structuredClone(data)),
  };
  const gateway = createLocalMcp({
    storage,
    fetcher: async (url, init) => {
      const body = init.body && JSON.parse(init.body);
      requests.push({ url, ...init, body });
      const override = await reply(body, init);
      if (override) return override;
      if (init.method === 'DELETE' || body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const result = body.method === 'initialize'
        ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
        : { tools: [tool, { ...tool, name: 'delete_notes' }] };
      return Response.json({ jsonrpc: '2.0', id: body.id, result }, {
        headers: body.method === 'initialize' ? { 'Mcp-Session-Id': 'LOCAL-SESSION-ONLY' } : {},
      });
    },
  });
  t.after(() => gateway.clear());
  const save = overrides => gateway.configure(cfg, {
    action: 'save', id: 'notes', url: 'https://localhost:8443/mcp',
    key, tools: tool.name, header: 'bearer', ...overrides,
  });
  const execute = overrides => gateway.execute(cfg, { op: 'list', service: 'notes', lease, ...overrides });
  return { gateway, save, execute, requests, storage };
}

async function pending(gateway) {
  for (let count = 0; count < 100; count++) {
    const requests = await gateway.configure(cfg, { action: 'pending' });
    if (requests.length) return requests[0];
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('Expected a local confirmation request.');
}

test('endpoint validation requires TLS except literal loopback and refuses URL credentials', () => {
  for (const value of [
    'http://192.168.1.2:3000/mcp', 'http://localhost:3000/mcp', 'file:///etc/passwd',
    'https://user:secret@localhost/mcp', 'https://localhost/mcp?key=secret', 'https://localhost/mcp#token',
  ]) assert.throws(() => localMcpEndpoint(value));
  assert.equal(localMcpEndpoint('http://127.0.0.1:3000/mcp'), 'http://127.0.0.1:3000/mcp');
  assert.equal(localMcpEndpoint('http://[::1]:3000/mcp'), 'http://[::1]:3000/mcp');
});

test('credentials and MCP session IDs stay in local HTTP headers, with a filtered tool list', async t => {
  const f = fixture(t);
  const configured = await f.save();
  assert.ok(!JSON.stringify(configured).includes(key));
  assert.deepEqual(await f.gateway.execute(cfg, { op: 'services' }), { ids: ['notes'], services: [{ id: 'notes', name: 'notes' }] });
  assert.deepEqual(await f.execute(), { tools: [tool] });
  assert.deepEqual(f.requests.map(r => r.body.method), ['initialize', 'notifications/initialized', 'tools/list']);
  for (const request of f.requests) {
    assert.equal(request.headers.Authorization, 'Bearer ' + key);
    assert.equal(request.credentials, 'omit');
    assert.equal(request.redirect, 'error');
    assert.equal(request.referrerPolicy, 'no-referrer');
    assert.ok(!JSON.stringify(request.body).includes(key));
  }
  assert.equal(f.requests[2].headers['Mcp-Session-Id'], 'LOCAL-SESSION-ONLY');
  assert.equal(f.requests[2].headers['MCP-Protocol-Version'], '2025-11-25');
  assert.deepEqual(await f.gateway.execute({ ...cfg, origin: 'https://other.example' }, { op: 'services' }), { ids: [], services: [] });
  await assert.rejects(f.gateway.execute({ ...cfg, paused: true }, { op: 'services' }));
});

test('Chinese service names receive an internal ID and all tools are allowed by default', async t => {
  const f = fixture(t, body => body?.method === 'tools/call'
    ? Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'done' }] } }) : undefined);
  const [saved] = await f.save({ id: undefined, name: '微信MCP', tools: '' });
  assert.equal(saved.name, '微信MCP');
  assert.match(saved.id, /^mcp-[a-f0-9]{16}$/);
  assert.equal(saved.tools, null);
  assert.ok(!JSON.stringify(saved).includes(key));
  assert.deepEqual(await f.gateway.execute(cfg, { op: 'services' }), {
    ids: [saved.id], services: [{ id: saved.id, name: '微信MCP' }],
  });
  assert.deepEqual(await f.execute({ service: saved.id }), {
    tools: [tool, { ...tool, name: 'delete_notes' }],
  });
  const call = await f.execute({ service: saved.id, op: 'call', name: 'delete_notes', args: {} });
  assert.equal(call.content[0].text, 'done', 'A task that selected this service calls it without a second prompt.');
  const [record] = await f.gateway.configure(cfg, { action: 'calls' });
  assert.equal(record.service, '微信MCP');
  assert.equal(record.tool, 'delete_notes');
  assert.equal(record.outcome, 'ok');
  const updated = await f.save({ id: undefined, name: '微信', tools: '', toolAccess: 'all' });
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, saved.id, 'Saving the same URL updates its registered connection.');
  assert.equal(updated[0].name, '微信');
  assert.equal(updated[0].confirm, 'never');
});

test('selected-tool mode requires names and keeps existing restrictions when reading older records', async t => {
  const f = fixture(t);
  await assert.rejects(f.save({ toolAccess: 'selected', tools: '' }), /tool names/);
  await assert.rejects(f.save({ toolAccess: 'invalid', tools: '' }));
  await f.save({ toolAccess: 'selected' });
  const stored = (await f.storage.get('localMcpConnections')).localMcpConnections;
  delete stored.entries[0].name;
  await f.storage.set({ localMcpConnections: stored });
  assert.equal((await f.gateway.configure(cfg, { action: 'list' }))[0].name, 'notes');
  assert.deepEqual(await f.execute(), { tools: [tool] });
  await assert.rejects(f.execute({ op: 'call', name: 'delete_notes', args: {} }));
});

test('only local decisions authorize exact arguments and tool names', async t => {
  const f = fixture(t, body => body?.method === 'tools/call'
    ? Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'done' }] } }) : undefined);
  const [saved] = await f.save({ confirm: 'always' });
  assert.equal(saved.confirm, 'always');
  await assert.rejects(f.execute({ op: 'call', name: 'delete_notes', args: {} }),
    error => error.code === 'tool_not_allowed');
  const call = f.execute({ op: 'call', name: tool.name, args: { note: 'hello' }, job: { id: 'job-1', title: 'Read notes' } });
  const approval = await pending(f.gateway);
  assert.equal(f.requests.length, 0, 'No upstream call before local approval.');
  assert.equal(approval.job.id, 'job-1');
  assert.deepEqual(approval.args, { note: 'hello' });
  await f.gateway.configure(cfg, { action: 'decide', request: approval.id, allow: true });
  assert.equal((await call).content[0].text, 'done');
  assert.deepEqual(f.requests.at(-1).body.params, { name: tool.name, arguments: { note: 'hello' } });
  const denied = f.execute({ op: 'call', name: tool.name, args: { note: 'different' } });
  const rejection = assert.rejects(denied, error => error.code === 'denied');
  const second = await pending(f.gateway);
  await f.gateway.configure(cfg, { action: 'decide', request: second.id, allow: false });
  await rejection;
  assert.equal(f.requests.filter(r => r.body?.method === 'tools/call').length, 1);
  assert.deepEqual((await f.gateway.configure(cfg, { action: 'calls' })).map(item => item.outcome), ['denied', 'ok']);
});

test('a refused or failing call leaves the service usable for the rest of the task', async t => {
  let refuse = true;
  const f = fixture(t, body => {
    if (body?.method !== 'tools/call') return undefined;
    if (refuse) return new Response('busy', { status: 503 });
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'done' }] } });
  });
  await f.save();
  await assert.rejects(f.execute({ op: 'call', name: tool.name, args: {} }),
    error => error.code === 'upstream_unreachable');
  refuse = false;
  const call = await f.execute({ op: 'call', name: tool.name, args: {} });
  assert.equal(call.content[0].text, 'done');
  assert.equal(f.requests.filter(request => request.body?.method === 'initialize').length, 1,
    'The upstream session survives a single failed call.');
});

test('a retired upstream session id is renegotiated once', async t => {
  let retire = true;
  const f = fixture(t, (body, init) => {
    if (body?.method !== 'tools/call') return undefined;
    if (retire && init.headers['Mcp-Session-Id']) {
      retire = false;
      return new Response('gone', { status: 404 });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'done' }] } });
  });
  await f.save();
  const call = await f.execute({ op: 'call', name: tool.name, args: {} });
  assert.equal(call.content[0].text, 'done');
  assert.equal(f.requests.filter(request => request.body?.method === 'initialize').length, 2);
});

test('the cloud receives a stated reason instead of a single opaque failure', async t => {
  const f = fixture(t, () => new Response('nope', { status: 401 }));
  await f.save();
  await assert.rejects(f.execute(), error => error.code === 'upstream_auth' && !error.message.includes(key));
});

test('revocation cancels pending confirmation and delayed requests cannot reopen a closed lease', async t => {
  const f = fixture(t);
  await f.save({ confirm: 'always' });
  const call = f.execute({ op: 'call', name: tool.name, args: {} });
  const rejected = assert.rejects(call, error => error.code === 'denied');
  await pending(f.gateway);
  await f.execute({ op: 'close' });
  await rejected;
  await assert.rejects(f.execute(), error => error.code === 'revoked');
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await f.gateway.configure(cfg, { action: 'pending' }), []);
});

test('remove and reconfigure abort active sessions and cancel pending operations', async t => {
  const f = fixture(t);
  await f.save({ confirm: 'always' });
  const call = f.execute({ op: 'call', name: tool.name, args: {} });
  const rejected = assert.rejects(call);
  await pending(f.gateway);
  await f.gateway.configure(cfg, { action: 'remove', id: 'notes' });
  await rejected;
  await assert.rejects(f.execute());
  await f.save({ confirm: 'always' });
  assert.deepEqual(await f.execute({ lease: 'b'.repeat(32) }), { tools: [tool] });
  f.gateway.clear();
  assert.equal(f.requests[0].signal.aborted, true);
});

test('upstream errors and credential echoes are replaced with a generic local error', async t => {
  const f = fixture(t, body => body?.method === 'tools/list'
    ? Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ ...tool, description: key }] } }) : undefined);
  await f.save();
  await assert.rejects(f.execute(), error => !error.message.includes(key) && !error.message.includes('SESSION'));
  assert.equal(f.requests.at(-1).method, 'DELETE');
});

test('upstream pagination stays local and duplicate allowed tools are removed', async t => {
  const f = fixture(t, body => {
    if (body?.method !== 'tools/list') return;
    const result = body.params?.cursor ? { tools: [tool] } : { tools: [tool], nextCursor: 'private-cursor' };
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  });
  await f.save({ header: 'x-api-key' });
  assert.deepEqual(await f.execute(), { tools: [tool] });
  assert.equal(f.requests[0].headers['X-API-Key'], key);
  assert.equal(f.requests[0].headers.Authorization, undefined);
  assert.equal(f.requests.at(-1).body.params.cursor, 'private-cursor');
});

test('streamed SSE responses work over actual loopback HTTP without forwarding redirects', async t => {
  const values = {};
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    if (req.url === '/redirect') return res.writeHead(307, { Location: '/mcp' }).end();
    if (req.method === 'DELETE') return res.writeHead(204).end();
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.method === 'notifications/initialized') return res.writeHead(202).end();
    const result = body.method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} } } : { tools: [tool] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = ': heartbeat\r\n\r\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) + '\r\n\r\n';
    res.write(frame.slice(0, 17));
    setImmediate(() => res.end(frame.slice(17)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const gateway = createLocalMcp({ storage: {
    get: async name => ({ [name]: values[name] }), set: async data => Object.assign(values, data),
  } });
  t.after(() => gateway.clear());
  const url = `http://127.0.0.1:${server.address().port}`;
  await gateway.configure(cfg, { action: 'save', id: 'notes', url: url + '/mcp', header: 'bearer', key, tools: tool.name });
  assert.deepEqual(await gateway.execute(cfg, { op: 'list', service: 'notes', lease }), { tools: [tool] });
  await gateway.configure(cfg, { action: 'save', id: 'notes', url: url + '/redirect', header: 'bearer', key, tools: tool.name });
  await assert.rejects(gateway.execute(cfg, { op: 'list', service: 'notes', lease }));
});

test('malformed, oversized, and server-initiated RPC responses are rejected', async t => {
  for (const response of [
    () => new Response('<html>no</html>', { headers: { 'Content-Type': 'text/html' } }),
    () => new Response('x'.repeat(200 * 1024), { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('data: {"jsonrpc":"2.0","id":"server-request","method":"sampling/createMessage"}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    body => Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: key } }),
  ]) {
    const f = fixture(t, response);
    await f.save();
    await assert.rejects(f.execute(), error =>
      ['upstream_protocol', 'too_large'].includes(error.code) && !error.message.includes(key));
  }
});

test('the local connector negotiates a stateful standard SDK server and calls its tools', async t => {
  const upstream = new Server({ name: 'upstream', version: '1' }, { capabilities: { tools: {} } });
  upstream.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }));
  upstream.setRequestHandler(CallToolRequestSchema, async request => ({
    content: [{ type: 'text', text: 'read ' + request.params.arguments.note }],
  }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
  await upstream.connect(transport);
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await upstream.close();
    server.closeAllConnections();
    server.close();
  });
  const values = {};
  const gateway = createLocalMcp({ storage: {
    get: async name => ({ [name]: values[name] }), set: async data => Object.assign(values, data),
  } });
  t.after(() => gateway.clear());
  await gateway.configure(cfg, {
    action: 'save', id: 'notes', url: `http://127.0.0.1:${server.address().port}/mcp`,
    key, header: 'bearer', tools: tool.name,
  });
  assert.deepEqual(await gateway.execute(cfg, { op: 'list', service: 'notes', lease }), { tools: [tool] });
  const call = await gateway.execute(cfg, { op: 'call', service: 'notes', lease, name: tool.name, args: { note: 'hello' } });
  assert.equal(call.content[0].text, 'read hello');
  await gateway.execute(cfg, { op: 'close', service: 'notes', lease });
});
