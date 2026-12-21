import { once } from 'node:events';
import { request } from 'node:http';
import { createInterface } from 'node:readline';

const port = Number(process.env.UNREAL_MCP_PORT ?? 8059);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('UNREAL_MCP_PORT must be a port number (1–65535)');
}
export const endpoint = `http://127.0.0.1:${port}/mcp`;
export const protocolVersion = '2025-11-25';
export const clientInfo = { name: 'unreal-mcp-proxy', version: '1.0.0' };
const expired = Symbol('expired session');

// UE streams progress when the client supplies a progressToken. The final
// event carries the JSON-RPC reply, sometimes after a long editor operation.
async function readEvents(response, id, notify) {
  let data = [];
  for await (const line of createInterface({ input: response, crlfDelay: Infinity })) {
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    if (line || !data.length) continue;
    const message = JSON.parse(data.join('\n'));
    data = [];
    if (message.method === 'notifications/progress') notify?.(message);
    if (message.id === id) return message;
  }
  throw new Error('UE 的进度流在返回结果前关闭');
}

async function exchange(message, session, { signal, notify, timeout = 8000 } = {}) {
  const headers = { Accept: 'application/json, text/event-stream' };
  if (session) {
    headers['Mcp-Session-Id'] = session.id;
    headers['Mcp-Protocol-Version'] = session.version;
  }
  const body = message && JSON.stringify(message);
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }

  // Direct loopback only. No OS proxy, redirects, stale pooled sockets or retries.
  const deadline = AbortSignal.timeout(timeout);
  const req = request(endpoint, {
    method: body ? 'POST' : 'DELETE', headers, agent: false,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  const connectTimer = setTimeout(() => req.destroy(new Error('连接超时')), 600);
  req.on('socket', socket => socket.once('connect', () => clearTimeout(connectTimer)));
  req.on('close', () => clearTimeout(connectTimer));
  const pending = once(req, 'response');
  req.end(body);
  const [response] = await pending;
  const status = response.statusCode;
  let reply;
  if (response.headers['content-type']?.startsWith('text/event-stream')) {
    reply = await readEvents(response, message.id, notify);
  } else {
    response.setEncoding('utf8');
    let text = '';
    for await (const chunk of response) text += chunk;
    // UE checks the session before dispatch. Other 404s may be application errors.
    if (session && status === 404 && !text) return expired;
    if (text) {
      try { reply = JSON.parse(text); }
      catch { throw new Error(`HTTP ${status}，UE 未返回 JSON`); }
    }
  }
  if (status >= 400 && !reply?.error) throw new Error(`HTTP ${status}`);
  if (message?.id === undefined) {
    if (reply?.error) throw new Error(reply.error.message);
    return;
  }
  if (reply?.jsonrpc !== '2.0' || reply.id !== message.id || (!reply.result && !reply.error)) {
    throw new Error('UE 返回的 JSON-RPC 响应无效');
  }
  return { reply, sessionId: response.headers['mcp-session-id'] };
}

async function connect(signal) {
  const { reply, sessionId } = await exchange({
    jsonrpc: '2.0', id: 0, method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo },
  }, null, { signal });
  if (reply.error) throw new Error(reply.error.message);
  if (reply.result.serverInfo?.name !== 'unreal-mcp' || !sessionId) {
    throw new Error('该端口未返回 Unreal MCP 会话，请检查 UE 的 MCP 端口');
  }
  const session = { id: sessionId, version: reply.result.protocolVersion };
  try {
    const status = await exchange({ jsonrpc: '2.0', method: 'notifications/initialized' }, session, { signal });
    if (status === expired) throw new Error('UE 在初始化期间关闭了会话');
    return session;
  } catch (error) {
    disconnect(session);
    throw error;
  }
}

function disconnect(session) {
  if (session) return exchange(null, session, { timeout: 800 }).catch(() => {});
}

// Serialize operations from this client. Never send a queued edit to another
// session: the replacement editor on the same port could own a different map.
let active;
let generation = 0;
let queue = Promise.resolve();

export function closeSession() {
  const previous = active;
  active = undefined;
  generation++;
  return disconnect(previous);
}

export function forward(message, signal, notify) {
  const original = generation;
  const next = queue.then(() => dispatch(message, signal, notify, original));
  queue = next.catch(() => {});
  return next;
}

async function dispatch(message, signal, notify, original) {
  const writePossible = message.method === 'tools/call' && message.params.name === 'call_tool';
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    if (writePossible && generation !== original) {
      throw new Error('UE 会话已更换，未执行此操作。请先确认当前工程，再重新调用');
    }
    if (!active) {
      try { active = await connect(signal); }
      catch (error) {
        generation++;
        throw error;
      }
    }
    signal.throwIfAborted();
    const session = active;
    const cancel = () => exchange({
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: message.id },
    }, session, { timeout: 800 }).catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    let result;
    try {
      result = await exchange(message, session, { signal, notify, timeout: 120_000 });
    } catch (error) {
      closeSession();
      if (writePossible && error.code !== 'ECONNREFUSED') {
        throw new Error(`${error.message}。执行结果未知，请先检查场景，代理未自动重发`);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    if (result !== expired) return result.reply;
    active = undefined;
    generation++;
  }
  throw new Error('UE 会话已失效，请稍后重试');
}
