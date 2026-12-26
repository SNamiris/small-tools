import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { promisify } from 'node:util';

const port = Number(process.env.MAYA_MCP_PORT ?? 27210);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('MAYA_MCP_PORT must be a port number (1–65535)');
}
export const endpoint = `http://127.0.0.1:${port}/mcp`;
export const protocolVersion = '2025-11-25';
export const clientInfo = { name: 'maya-mcp-proxy', version: '1.0.0' };

async function getToken() {
  if (process.env.MAYA_MCP_TOKEN) return process.env.MAYA_MCP_TOKEN;
  const file = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'maya-mcp-proxy', `${port}.dpapi`);
  if (!file || !existsSync(file)) {
    throw new Error('请从 Maya 的 MCP 首选项复制 mcp.json 条目并运行 pair.ps1，或设置 MAYA_MCP_TOKEN。');
  }
  // Windows PowerShell must load its own modules, even when Node was started by pwsh.
  const env = { ...process.env, PSModulePath: undefined, MAYA_PAIR_FILE: file };
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $s=Get-Content -LiteralPath $env:MAYA_PAIR_FILE | ConvertTo-SecureString; [Net.NetworkCredential]::new('', $s).Password",
  ], { windowsHide: true, env });
  return stdout.trim();
}

async function exchange(message, connection, signal) {
  const body = JSON.stringify(message);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${connection.token}`,
  };
  if (connection.version) headers['Mcp-Protocol-Version'] = connection.version;
  const timeout = AbortSignal.timeout(message.method === 'tools/call' ? 120_000 : 8000);
  // Use a fresh loopback connection. Never redirect a request or use a system HTTP proxy.
  const req = request(endpoint, {
    method: 'POST', agent: false, headers, signal: AbortSignal.any([signal, timeout]),
  });
  const pending = once(req, 'response');
  req.end(body);
  const [response] = await pending;
  const status = response.statusCode;
  if (status < 200 || status >= 300) {
    response.resume();
    if (status === 401 || status === 403) {
      throw new Error(`HTTP ${status}，请核对 Maya 令牌。重新配对后再试。`);
    }
    throw new Error(`HTTP ${status}`);
  }
  if (message.id === undefined) {
    response.resume();
    return;
  }
  // Maya 2027.3 is stateless and returns a single JSON response for each request.
  const reply = await json(response);
  if (reply?.jsonrpc !== '2.0' || reply.id !== message.id || !('result' in reply || 'error' in reply)) {
    throw new Error('Maya 返回的 JSON-RPC 响应无效');
  }
  return reply;
}

async function connect(signal) {
  const connection = { token: await getToken() };
  const { result, error } = await exchange({
    jsonrpc: '2.0', id: 0, method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo },
  }, connection, signal);
  if (error) throw new Error(error.message);
  if (result.serverInfo?.name !== 'MCPServerMaya') {
    throw new Error('该端口未返回 Maya MCP 服务，请检查 Maya 首选项中的端口。');
  }
  connection.version = result.protocolVersion;
  await exchange({ jsonrpc: '2.0', method: 'notifications/initialized' }, connection, signal);
  return connection;
}

let active;
export async function callMaya(message, signal) {
  active ??= await connect(signal);
  try {
    return await exchange(message, active, signal);
  } catch (error) {
    active = undefined;
    // A disconnected editor may have already changed the scene.
    if (error.code === 'ECONNRESET' || error.name === 'AbortError') {
      throw new Error(`${error.message}。执行结果未知，请先检查场景，代理未重发。`);
    }
    throw error;
  }
}
