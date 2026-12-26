import { createInterface } from 'node:readline';
import { callMaya, clientInfo, endpoint, protocolVersion } from './maya.mjs';
import catalog from './catalog.json' with { type: 'json' };

const { tools, resources } = catalog;
const versions = [protocolVersion, '2025-06-18', '2025-03-26', '2024-11-05'];
const pending = new Map();

function send(id, response) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...response }) + '\n');
}

function fail(id, code, message) {
  send(id, { error: { code, message } });
}

// Run one scene operation at a time, including while Maya waits for user approval.
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();
let generation = 0;

async function call(message, signal, queuedAt) {
  const { id } = message;
  try {
    if (signal.aborted) return;
    if (queuedAt !== generation && message.method === 'tools/call') {
      const tool = tools.find(item => item.name === message.params.name);
      if (tool.annotations?.destructiveHint) {
        const text = '前一个请求中断，已取消排队的编辑。请先检查当前 Maya 场景。';
        return send(id, { result: { isError: true, content: [{ type: 'text', text }] } });
      }
    }
    const reply = await callMaya(message, signal);
    if (!signal.aborted) send(id, reply);
  } catch (error) {
    generation++;
    if (signal.aborted) return;
    const text = error.code === 'ECONNREFUSED'
      ? `Maya MCP 未启动（${endpoint}）。打开 Maya 并确认启用 MCP 后，可在当前会话重试。`
      : `Maya MCP（${endpoint}）请求失败。\n${error.message}`;
    if (message.method === 'resources/read') return fail(id, -32000, text);
    send(id, { result: { isError: true, content: [{ type: 'text', text }] } });
  } finally {
    pending.delete(id);
  }
}

input.on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); }
  catch { return fail(null, -32700, 'Parse error'); }
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return fail(null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === 'notifications/cancelled') pending.get(params?.requestId)?.abort();
    return;
  }
  if (!(typeof id === 'string' || Number.isSafeInteger(id)) || pending.has(id)) {
    return fail(null, -32600, 'Invalid or duplicate request ID');
  }
  switch (method) {
    case 'initialize':
      return send(id, { result: {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : protocolVersion,
        capabilities: {
          tools: {}, resources: {},
          extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
        },
        serverInfo: clientInfo,
        instructions: 'Connects to the running Maya session on demand. Check the open scene before editing. If offline, start Maya, confirm MCP and retry here.',
      } });
    case 'ping':
      return send(id, { result: {} });
    case 'tools/list':
      return send(id, { result: { tools } });
    case 'resources/list':
      return send(id, { result: { resources } });
    case 'resources/templates/list':
      return send(id, { result: { resourceTemplates: [] } });
    case 'tools/call':
      if (!tools.some(tool => tool.name === params?.name)) {
        return fail(id, -32602, 'Unknown Maya MCP tool');
      }
      break;
    case 'resources/read':
      break;
    default:
      return fail(id, -32601, 'Method not found');
  }
  const controller = new AbortController();
  const queuedAt = generation;
  pending.set(id, controller);
  queue = queue.then(() => call(message, controller.signal, queuedAt));
});

input.on('close', () => {
  for (const controller of pending.values()) controller.abort();
});
