import test from 'node:test'
import assert from 'node:assert/strict'
import { createDshReader, resolveDsh, singleTurn } from '../src/dsh.js'
import { indexRounds, roundStats, sessionStats, withDshUsage } from '../src/stats.js'

const sessionId = '00000000-0000-4000-8000-000000000001'
const ref = { environmentId: 'local', threadId: 'test', cwd: 'C:/test' }
const signal = new AbortController().signal
const record = {
  identity: { formatVersion: 4, isSeeded: false, inheritedEventCount: 0, cwd: 'C:\\test' },
  rows: {
    turnBoundary: { seq: 42, val: { lastTurn: 1, openTurnStartSeq: null, lastStepBoundary: { kind: 'end' } } },
    tokenUsage: { seq: 42, val: { last: { turn: 1, step: 71, buckets: { outputTokens: 1927 } },
      totals: { uncachedInputTokens: 197408, cacheReadTokens: 9672448, cacheWriteTokens: 0, outputTokens: 65815 } } },
  },
}
const complete = { usageScope: 'main_agent', usageStatus: 'complete', inputTokens: 70, outputTokens: 2 }
function round(n, { attempt, turn, extra = [], status = 'completed' } = {}) {
  const run = { id: 'r' + n, status, startedAt: n * 30000, completedAt: n * 30000 + 10000 }
  const root = { id: 't', nodeId: 'root', providerThreadId: 'p', runAttemptId: 'a', status: 'completed',
    startedAt: run.startedAt, completedAt: run.completedAt,
    nativeTurnRef: { driver: 'acpRegistry', nativeId: sessionId + ':turn:' + n },
    turnTokenUsage: { usageScope: 'main_agent', usageStatus: 'unavailable' }, ...turn }
  const p = { attempts: [{ id: 'a', runId: run.id, rootNodeId: 'root', providerThreadId: 'p',
    nativeThreadId: sessionId, providerInstanceId: 'acpRegistry_deepseekharness', ...attempt }],
    providerTurns: [root, ...extra.map((patch, i) => ({ ...root, id: 'more' + i, ...patch }))],
    turnItems: [{ id: 'text', runId: run.id, type: 'assistant_message', text: 'A',
      startedAt: run.completedAt - 1, completedAt: run.completedAt }] }
  return roundStats(indexRounds(p, run).get(run.id))
}

test('Missing usage is resolved independently of the 300 ms speed filter and without counting the last step twice', async () => {
  const stats = round(1)
  const result = withDshUsage(stats, await resolveDsh(stats.dsh, new Map(), async () => [singleTurn(record)], ref, signal))
  assert.equal(result.usage.inputTokens + result.usage.outputTokens, 9935671)
  assert.equal(result.usage.cachedInputTokens, 9672448)
  assert.equal(result.usage.reasoningTokens, undefined)
  assert.equal(result.wallRate, 6581.5)
  assert.equal(result.dshSteps, 71)
  assert.equal(result.rate, null)
  assert.deepEqual(result.skipped, { short: 1 })
  assert.equal(stats.usage, null)
})

test('Only completed main DSH turns with matching identity and missing usage can request a read', () => {
  for (const patch of [
    { status: 'running' }, { attempt: { providerInstanceId: 'codex' } },
    { attempt: { nativeThreadId: 'other' } }, { turn: { status: 'cancelled' } },
    { turn: { nodeId: 'child' } }, { turn: { promptDropped: true } }, { turn: { completedAt: null } },
    { turn: { turnTokenUsage: complete } }, { turn: { turnTokenUsage: { usageScope: 'other' } } },
    { turn: { nativeTurnRef: { driver: 'acpRegistry', nativeId: '../../file:turn:1' } } },
    { extra: [{}] },
  ]) assert.equal(round(1, patch).dsh, undefined)
  const mixed = round(1, { extra: [{ turnTokenUsage: complete }] })
  assert.equal(withDshUsage(mixed, new Map()).usage, null)
  const found = new Map([[mixed.dsh[0].targets[0], singleTurn(record)]])
  assert.equal(withDshUsage(mixed, found).usage.outputTokens, 65817)
})

test('No cumulative counts for seeded, active, multi-turn, stale or invalid projections', () => {
  for (const mutate of [
    r => { r.identity.isSeeded = true }, r => { r.identity.inheritedEventCount = 5 },
    r => { r.rows.turnBoundary.val.openTurnStartSeq = 15 }, r => { r.rows.turnBoundary.val.lastTurn = 2 },
    r => { r.rows.tokenUsage.seq-- }, r => { r.rows.tokenUsage.val.last.turn = 2 },
    r => { r.rows.tokenUsage.val.totals.uncachedInputTokens = -1 },
  ]) {
    const fixture = structuredClone(record)
    mutate(fixture)
    assert.equal(singleTurn(fixture), null)
  }
})

test('Groups native sessions, reuses completed turns, retries misses and rejects stale timestamps', async () => {
  const cache = new Map()
  const history = sessionStats([round(1), round(2), round(3, { turn: { turnTokenUsage: complete } })])
  let calls = 0
  const read = async () => {
    calls++
    return [1, 2].map(n => ({ ...singleTurn(record), turn: n, startedAt: 30000 * n,
      completedAt: 30000 * n + (calls === 1 && n === 2 ? 30000 : 10000) }))
  }
  const load = async () => withDshUsage(history, await resolveDsh(history.dsh, cache, read, ref, signal))
  assert.equal((await load()).covered, 2)
  assert.equal(calls, 1)
  const full = await load()
  assert.equal(full.covered, 3)
  assert.equal(full.usage.outputTokens, 65815 * 2 + 2)
  assert.equal((await load()).dshSteps, 142)
  assert.equal(calls, 2)
  const missing = await resolveDsh(history.dsh, new Map(), async () => { throw new Error() }, ref, signal)
  assert.equal(withDshUsage(history, missing).covered, 1)
  const cancel = new AbortController()
  const late = async () => { cancel.abort(); return [singleTurn(record)] }
  const empty = new Map()
  await assert.rejects(resolveDsh(history.dsh, empty, late, ref, cancel.signal), { name: 'AbortError' })
  assert.equal(empty.size, 0)
})

test('Reader only requests validated host-local files and rejects redirected or remote history URLs', async t => {
  globalThis.desktopBridge = { getHostEnvironmentId: async () => 'local' }
  t.after(() => { delete globalThis.desktopBridge })
  const calls = []
  const query = async (method, environmentId, input) => {
    calls.push([method, environmentId, input])
    if (method === 'assetsCreateUrl') return { relativeUrl: 'https://elsewhere.invalid/api/assets/download' }
    return { contents: JSON.stringify({ record: { ...record, identity: { ...record.identity, isSeeded: true } } }) }
  }
  const read = createDshReader(query, () => ({ httpBaseUrl: 'http://127.0.0.1:1' }))
  assert.deepEqual(await read({ ...ref, environmentId: 'remote' }, sessionId, signal, [{ turn: 1 }]), [])
  assert.deepEqual(await read(ref, '../x', signal, [{ turn: 1 }]), [])
  assert.equal(calls.length, 0)
  assert.deepEqual(await read(ref, sessionId, signal, [{ turn: 1 }]), [])
  assert.equal(calls.length, 2)
  assert.equal(calls[0][2].relativePath, '~/.dsh/storages/session_projcache/sessions/' + sessionId + '.json')
  assert.equal(calls[1][2].resource.path, '~/.dsh/sessions/--C-test--/' + sessionId + '/session.v4.jsonl.zstd')
  assert.equal(calls[1][2].resource.hostOnly, true)
})

test('A newer turn bypasses a stale first-turn projection and requests the full log', async t => {
  globalThis.desktopBridge = { getHostEnvironmentId: async () => 'local' }
  t.after(() => { delete globalThis.desktopBridge })
  const methods = []
  const read = createDshReader(async method => {
    methods.push(method)
    return method === 'projectsReadFile' ? { contents: JSON.stringify({ record }) } : null
  }, () => ({ httpBaseUrl: 'http://127.0.0.1:1' }))
  const cache = new Map()
  assert.equal((await resolveDsh(round(1).dsh, cache, read, ref, signal)).size, 1)
  assert.deepEqual(methods, ['projectsReadFile'])
  assert.equal((await resolveDsh(round(2).dsh, cache, read, ref, signal)).size, 0)
  assert.deepEqual(methods, ['projectsReadFile', 'projectsReadFile', 'assetsCreateUrl'])
})

test('Nearby but non-overlapping timestamps cannot match a reused ACP ordinal', async () => {
  const stats = round(1, { turn: { startedAt: 3000, completedAt: 5000 } })
  const read = async () => [{ ...singleTurn(record), startedAt: 0, completedAt: 2000 }]
  const found = await resolveDsh(stats.dsh, new Map(), read, ref, signal)
  assert.equal(found.size, 0)
})
