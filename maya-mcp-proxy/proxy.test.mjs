import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { json } from 'node:stream/consumers';
import test from 'node:test';

const protocolVersion = '2025-11-25';
const token = 'maya-test-token';
const versionTool = 'get_version_information_maya';

function startProxy(t, port) {
  const child = spawn(process.execPath, ['proxy.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: { ...process.env, MAYA_MCP_PORT: String(port), MAYA_MCP_TOKEN: token },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2000);
    const [code] = await exit;
    clearTimeout(timer);
    assert.equal(code, 0, 'proxy should exit when stdin closes');
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 0;
  function send(method, params, id) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  }
  async function request(method, params) {
    const id = ++nextId;
    send(method, params, id);
    const { value, done } = await replies.next();
    assert.ok(!done, 'proxy exited before replying to ' + method);
    const reply = JSON.parse(value);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  return { request, send };
}

test('one stdio session survives Maya startup, failed authentication and a lost edit reply', {
  timeout: 15000,
}, async t => {
  const structuredContent = { api_version: '20270300', maya_version: '2027' };
  const version = {
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
  const methods = [];
  const edits = [];
  let authorized = false;
  const server = createServer(async (req, res) => {
    const { id, method, params } = await json(req);
    methods.push(method);
    if (req.method !== 'POST' || req.url !== '/mcp') return res.writeHead(400).end();
    if (!authorized || req.headers.authorization !== 'Bearer ' + token) {
      return res.writeHead(401).end();
    }
    const reply = result => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    if (method === 'initialize') {
      return reply({
        protocolVersion, serverInfo: { name: 'MCPServerMaya', version: '2027.3' },
        capabilities: { tools: {} },
      });
    }
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    if (method === 'resources/read') {
      return reply({ contents: [{ uri: params.uri, text: '<html>viewer</html>' }] });
    }
    if (method !== 'tools/call') return res.writeHead(400).end();
    if (params.name === versionTool) return reply(version);
    edits.push(params);
    res.destroy(); // Maya applied the edit, but the connection dropped before the reply.
  });
  const listen = async port => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  };
  await listen(0);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = server.address().port;
  const { request, send } = startProxy(t, port);
  const readVersion = () => request('tools/call', { name: versionTool, arguments: {} });
  const init = await request('initialize', {
    protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1.0' },
  });
  assert.equal(init.protocolVersion, protocolVersion);
  send('notifications/initialized');
  assert.deepEqual(await request('ping'), {});
  const { tools } = await request('tools/list');
  assert.ok(tools.some(tool => tool.name === versionTool));
  assert.ok(tools.some(tool => tool.name === 'undo_maya'));
  const viewer = tools.find(tool => tool.name === 'propose_python_code_maya')._meta.ui;
  const { resources } = await request('resources/list');
  assert.equal(resources[0].uri, viewer.resourceUri);
  assert.deepEqual(tools.find(tool => tool.name === 'execute_python_code_maya')._meta.ui.visibility, ['app']);
  assert.deepEqual(methods, [], 'Maya should only be contacted on a tool call');

  server.close();
  await once(server, 'close');
  const offline = await readVersion();
  assert.equal(offline.isError, true);
  assert.match(offline.content[0].text, /未启动/);
  await listen(port);
  const denied = await readVersion();
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /401|授权|令牌|token/i);

  authorized = true;
  methods.length = 0;
  assert.deepEqual(await readVersion(), version);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call']);
  const resource = await request('resources/read', { uri: viewer.resourceUri });
  assert.equal(resource.contents[0].text, '<html>viewer</html>');

  const edit = { name: 'undo_maya', arguments: {} };
  const [dropped, queued] = await Promise.all([
    request('tools/call', edit),
    request('tools/call', { name: 'redo_maya', arguments: {} }),
  ]);
  assert.equal(dropped.isError, true);
  assert.equal(queued.isError, true);
  assert.match(queued.content[0].text, /排队/);
  assert.deepEqual(await readVersion(), version);
  assert.deepEqual(edits, [edit], 'never replay a scene edit when the reply was lost');
});
