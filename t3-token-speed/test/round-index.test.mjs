import test from 'node:test'
import assert from 'node:assert/strict'
import { createRoundIndex, collectSession } from '../src/round-index.js'
import { indexRounds, roundStats, sessionStats } from '../src/stats.js'

const run = (id, status = 'completed') => ({ id, threadId: 'chat', status, startedAt: 0, completedAt: 5000 })
const body = (id, runId, start = 500) => ({
  runId, id, threadId: 'chat', text: 'hello', type: 'assistant_message',
  status: 'completed', startedAt: start, completedAt: start + 1000,
})
const count = item => item.text.length
const summary = (index, history, counter = count) =>
  new Promise(done => collectSession(index, history, counter, done))

test('A stream replacement only visits its slot and reuses historical counts and timing', async () => {
  const n = 1000
  const active = run('live', 'running')
  const live = { ...body('answer', active.id), status: 'running', streaming: true, completedAt: null }
  const runs = [...Array.from({ length: n }, (_, i) => run('r' + i)), active]
  const items = [live, ...runs.slice(0, n).map(r => body(r.id, r.id))]
  let reads = 0, calls = 0
  const tracked = values => new Proxy(values, {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return target[key]
    },
  })
  const p = { thread: { id: 'chat' }, runs, turnItems: tracked(items) }
  const after = { ...p, turnItems: tracked([{ ...live, text: 'hello world' }, ...items.slice(1)]) }
  const index = createRoundIndex((a, b) => a === p.turnItems && b === after.turnItems ? 0 : undefined)
  const encoder = item => { calls++; return count(item) }
  const history = index.sync(p, active)
  const first = index.get(active, encoder, 0)
  assert.equal(calls, 0, 'current view must not tokenize historical messages')
  const totals = await summary(index, history, encoder)
  assert.equal(calls, n)
  reads = 0
  assert.equal(index.sync(after, active), history)
  assert.equal(index.item(active).text, 'hello world')
  assert.equal(index.get(active, encoder, 0), first)
  assert.equal(await summary(index, history, encoder), totals)
  assert.equal(reads, 2)
  assert.equal(calls, n)
})

test('Append, older edits, pagination, removal, new usage and rollback agree with a full rebuild', async () => {
  const index = createRoundIndex()
  const a = run('a'), b = run('b'), c = run('c')
  const first = body('a', a.id), second = body('b', b.id), third = body('c', c.id)
  let p = { thread: { id: 'chat' }, runs: [a, b], turnItems: [first, second] }
  async function update(patch) {
    p = { ...p, ...patch }
    const history = index.sync(p, null)
    const full = indexRounds(p, p.runs.at(-1), true)
    const baseline = [...full.values()].map(r => roundStats(r, 5000, count))
    for (const run of history.runs) {
      assert.deepEqual(index.get(run, count), baseline.find(r => r.id === run.id))
    }
    assert.deepEqual(await summary(index, history), sessionStats(baseline))
  }
  await update({})
  const prior = index.get(b, count)
  await update({ turnItems: [{ ...first, text: 'updated' }, second] })
  assert.equal(index.get(b, count), prior)
  await update({ runs: [c, a, b], turnItems: [third, first, second] })
  await update({ turnItems: [third, second, { ...first, text: 'other' }] })
  await update({ turnItems: [third, second] })
  await update({ turnItems: [third, second, first] })
  await update({ nodes: [{ runId: 'a', id: 't', kind: 'tool_call', startedAt: 1100, completedAt: 1700 }] })
  await update({ nodes: [], attempts: [{ id: 'try', runId: 'b', rootNodeId: 'x', providerThreadId: 'p' }] })
  const turn = { id: 'turn', runAttemptId: 'try', nodeId: 'x', providerThreadId: 'p', status: 'completed',
    turnTokenUsage: { usageScope: 'main_agent', usageStatus: 'complete', inputTokens: 300, outputTokens: 90, reasoningTokens: 10 } }
  await update({ providerTurns: [turn] })
  await update({ attempts: [{ ...p.attempts[0], runId: 'c' }] })
  await update({ providerTurns: [{ ...turn, turnTokenUsage: { usageStatus: 'partial' } }] })
  await update({ runs: [c, a, { ...b, status: 'rolled_back' }] })
  await update({ runs: [a], turnItems: [first], providerTurns: [], attempts: [] })
})

test('Completing a live round uses its latest text, including a batched correction', async () => {
  const index = createRoundIndex()
  const active = run('x', 'running')
  const entry = { ...body('first', 'x'), status: 'running', streaming: true }
  const p = { thread: {id: 'chat'}, runs: [active], turnItems: [entry] }
  const old = index.sync(p, active)
  index.get(active, count)
  const update = { ...entry, text: 'changed' }
  index.sync({ ...p, turnItems: [update] }, active)
  const closed = run('x')
  const current = index.sync({ ...p, runs: [closed], turnItems: [
    { ...update, text: 'corrected', status: 'completed', streaming: false }, body('second', 'x', 2500),
  ] })
  assert.notEqual(current, old)
  assert.equal(index.get(closed, count).decode.tokens, 14)
  assert.equal((await summary(index, current)).rate, 7)
})

test('A foreign run does not stall or contaminate a session summary', async () => {
  const index = createRoundIndex()
  const p = { thread: { id: 'chat' }, runs: [{ ...run('other'), threadId: 'child' }, run('x')],
    turnItems: [body('text', 'x')] }
  const result = await summary(index, index.sync(p))
  assert.equal(result.rounds, 1)
  assert.equal(result.rate, 5)
})

test('Reasoning deltas retain the active timing calculation but a corrected start invalidates it', () => {
  const index = createRoundIndex()
  const active = run('x', 'running')
  const item = { ...body('thinking', 'x'), type: 'reasoning', status: 'running' }
  function read(entry) {
    index.sync({ thread: { id: 'chat' }, runs, turnItems: [entry] }, active)
    return index.get(active, count, 1)
  }
  const runs = [active]
  const first = read(item)
  assert.equal(first, read({ ...item, text: 'more' }))
  assert.equal(read({ ...item, startedAt: 720 }).firstMs, 720)
})
