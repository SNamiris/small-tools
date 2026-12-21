import { createInterface } from 'node:readline';
import { clientInfo, closeSession, endpoint, forward, protocolVersion } from './unreal.mjs';
import tools from './tools.json' with { type: 'json' };

// The four UE 5.9 Tool Search entry points are stable across projects.
// Actual toolset names and schemas always come from the running editor.
const versions = [protocolVersion, '2025-06-18', '2025-03-26', '2024-11-05'];
const pending = new Map();

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
function success(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function failure(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function run(message, controller) {
  const { id, method } = message;
  const { signal } = controller;
  try {
    if (signal.aborted) return;
    const reply = await forward(message, signal, send);
    if (!signal.aborted) send(reply);
  } catch (error) {
    if (signal.aborted) return;
    if (method === 'resources/list') return success(id, { resources: [] });
    const text = error.code === 'ECONNREFUSED'
      ? `Unreal Editor 未启动或未开启 MCP（${endpoint}）。打开目标工程后可在当前会话重试。`
      : `Unreal MCP（${endpoint}）请求失败。\n${error.message}`;
    if (method === 'tools/call') {
      success(id, { isError: true, content: [{ type: 'text', text }] });
    } else {
      failure(id, -32000, text);
    }
  } finally {
    pending.delete(id);
  }
}

function receive(line) {
  let message;
  try { message = JSON.parse(line); }
  catch { return failure(null, -32700, 'Parse error'); }
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return failure(null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === 'notifications/cancelled') pending.get(params?.requestId)?.abort();
    return;
  }
  if (!(typeof id === 'string' || Number.isSafeInteger(id)) || pending.has(id)) {
    return failure(null, -32600, 'Invalid or duplicate request ID');
  }
  switch (method) {
    case 'initialize':
      return success(id, {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: clientInfo,
        instructions: 'Connects to Unreal Editor on demand. Check the open project before making changes. If offline, open the target project and retry in this session.',
      });
    case 'ping':
      return success(id, {});
    case 'tools/list':
      return success(id, { tools });
    case 'resources/templates/list':
      return success(id, { resourceTemplates: [] });
    case 'tools/call':
      if (!tools.some(tool => tool.name === params?.name)) {
        return failure(id, -32602, 'Unknown Unreal MCP tool');
      }
      break;
    case 'resources/list':
    case 'resources/read':
      break;
    default:
      return failure(id, -32601, 'Method not found');
  }
  const controller = new AbortController();
  pending.set(id, controller);
  run(message, controller);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => { if (line.trim()) receive(line); });
input.on('close', () => {
  for (const controller of pending.values()) controller.abort();
  closeSession();
});
