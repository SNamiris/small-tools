import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';

const protocolVersion = '2025-11-25';
const toolNames = ['call_tool', 'describe_tools', 'describe_toolsets', 'list_toolsets'];

function startProxy(t, port) {
  const child = spawn(process.execPath, ['proxy.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: { ...process.env, UNREAL_MCP_PORT: String(port) },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2000);
    const [code] = await exit;
    clearTimeout(timer);
    assert.equal(code, 0, 'proxy should exit cleanly after closing stdin');
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const progress = [];
  let nextId = 0;
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  async function request(method, params = {}) {
    const id = ++nextId;
    send({ id, method, params });
    let reply;
    do {
      const { done, value } = await lines.next();
      assert.ok(!done, 'proxy exited before replying to ' + method);
      reply = JSON.parse(value);
      if (reply.method === 'notifications/progress') progress.push(reply.params);
    } while (reply.method === 'notifications/progress');
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    return reply;
  }
  return { request, send, progress };
}

test('one stdio session survives UE startup, restart and a dropped write response', {
  timeout: 15000,
}, async t => {
  const calls = [];
  let online = false;
  let expireAtHandshake = false;
  let session;
  let generation = 0;
  let writes = 0;
  const rpcError = { code: -32602, message: 'Unknown tool name' };
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end();
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    const token = req.headers['mcp-session-id'];
    calls.push({ method, params, token, version: req.headers['mcp-protocol-version'] });
    if (req.method !== 'POST' || req.url !== '/mcp') return res.writeHead(400).end();
    if (!online) return res.writeHead(503).end();
    const reply = (payload, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
    };
    if (method === 'initialize') {
      session = 'session-' + ++generation;
      res.setHeader('Mcp-Session-Id', session);
      return reply({ result: {
        protocolVersion, serverInfo: { name: 'unreal-mcp', version: '5.9.0' },
        capabilities: { tools: {}, resources: {} },
      } });
    }
    if (!token || token !== session) return res.writeHead(404).end();
    if (method === 'notifications/initialized') {
      if (expireAtHandshake) return res.writeHead(404).end();
      return res.writeHead(202).end();
    }
    if (method === 'ping') return reply({ result: {} });
    if (method === 'tools/list') return reply({ result: { tools: toolNames.map(name => ({
      name, inputSchema: { type: 'object', properties: {} },
    })) } });
    if (method === 'resources/list') return reply({ result: { resources: [{ uri: 'ue://example' }] } });
    if (method === 'tools/call' && params._meta?.progressToken) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(':\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress",');
      res.write('"params":{"progressToken":"p","progress":1}}\r\n\r\n');
      return res.end('data: ' + JSON.stringify({
        jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '完成' }] },
      }) + '\r\n\r\n');
    }
    if (method === 'tools/call' && params.name === 'list_toolsets') {
      return reply({ result: { content: [{ type: 'text', text: session }] } });
    }
    if (method === 'tools/call' && params.name === 'call_tool') {
      ++writes;
      return res.destroy(); // The editor applied the change before losing the connection.
    }
    reply({ error: rpcError }, 400);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const port = server.address().port;
  const { request, send, progress } = startProxy(t, port);
  const list = () => request('tools/call', { name: 'list_toolsets', arguments: {} });
  const edit = () => request('tools/call', {
    name: 'call_tool', arguments: { tool_name: 'CreateActor', arguments: { name: '测试' } },
  });
  const init = await request('initialize', {
    protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1.0' },
  });
  assert.equal(init.result.protocolVersion, protocolVersion);
  send({ method: 'notifications/initialized' });
  assert.deepEqual((await request('ping')).result, {});
  const { tools } = (await request('tools/list')).result;
  assert.deepEqual(tools.map(tool => tool.name).sort(), toolNames);
  assert.equal(calls.length, 0, 'startup must not contact UE');
  assert.equal((await list()).result.isError, true);
  assert.deepEqual((await request('resources/list')).result.resources, []);
  server.close();
  await once(server, 'close');
  const offline = await list();
  assert.equal(offline.result.isError, true);
  assert.match(offline.result.content[0].text, /未启动/);
  assert.deepEqual((await request('ping')).result, {});

  online = true;
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  calls.length = 0;
  assert.equal((await list()).result.content[0].text, 'session-1');
  assert.equal(calls[0].method, 'initialize');
  assert.equal(calls[0].params.protocolVersion, protocolVersion);
  assert.equal(calls[0].token, undefined);
  assert.equal(calls[1].method, 'notifications/initialized');
  for (const call of calls.slice(1)) {
    assert.equal(call.token, session);
    assert.equal(call.version, protocolVersion);
  }
  session = undefined; // Simulate a restarted editor rejecting the old session with 404.
  assert.equal((await list()).result.content[0].text, 'session-2');
  assert.equal((await request('resources/list')).result.resources[0].uri, 'ue://example');
  const streamed = await request('tools/call', {
    name: 'describe_tools', arguments: { tool_names: ['list_toolsets'] }, _meta: { progressToken: 'p' },
  });
  assert.equal(streamed.result.content[0].text, '完成');
  assert.deepEqual(progress, [{ progressToken: 'p', progress: 1 }]);
  const invalid = await request('tools/call', {
    name: 'describe_tools', arguments: { tool_names: ['DoesNotExist'] },
  });
  assert.deepEqual(invalid.error, rpcError);
  session = undefined;
  const blocked = await Promise.all([edit(), edit()]);
  assert.ok(blocked.every(reply => reply.result.isError));
  assert.equal(writes, 0, 'queued writes must not cross a project switch');
  expireAtHandshake = true;
  calls.length = 0;
  assert.equal((await edit()).result.isError, true);
  assert.deepEqual(calls.map(c => c.method), ['initialize', 'notifications/initialized']);
  expireAtHandshake = false;
  const write = await edit();
  assert.equal(write.result.isError, true);
  assert.match((await list()).result.content[0].text, /^session-/);
  assert.equal(writes, 1, 'never replay a tool call after losing its response');
});
