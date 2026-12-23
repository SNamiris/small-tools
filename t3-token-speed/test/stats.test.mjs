import test from 'node:test'
import assert from 'node:assert/strict'
import { indexRounds, roundStats, sessionStats } from '../src/stats.js'
import { count, displaySpeed } from '../src/meter.js'

test('Token counts use decimal k/m/b and promote at rounding boundaries', () => {
  for (const [n, expected] of [
    [undefined, '—'], [null, '—'], [0, '0'], [999, '999'], [1000, '1k'],
    [1200, '1.2k'], [12345, '12.35k'], [999994, '999.99k'], [999995, '1m'],
    [1_000_000, '1m'], [40_575_052, '40.58m'], [999_995_000, '1b'],
    [1_000_000_000, '1b'], [2_340_000_000, '2.34b'],
  ]) assert.equal(count(n), expected)
  assert.match(displaySpeed(null, { live: true, rate: 38, tokens: 12345 }).title,
    /^实时解码速度 ≈38.0 tok\/s\n正文已输出 12.35k tokens\n/)
})

const run = {
  id: 'r', threadId: 'thread', status: 'completed', requestedAt: 100, workStartedAt: 900,
  startedAt: { epochMilliseconds: 1000 }, completedAt: new Date(6000).toISOString(),
}
const attempt = { id: 'a', rootNodeId: 'root', runId: 'r', providerThreadId: 'p', providerTurnId: 't' }
const usage = {
  usageStatus: 'complete', usageScope: 'main_agent', inputTokens: 400, cachedInputTokens: 320,
  outputTokens: 190, reasoningTokens: 78, hasSubagents: false, otherUsage: { outputTokens: 456 },
}
const turn = {
  id: 't', providerThreadId: 'p', nodeId: 'root', runAttemptId: 'a', model: 'test', status: 'completed',
  tokenUsage: { outputTokens: 432 }, turnTokenUsage: usage,
}
const item = { id: 'body', type: 'assistant_message', runId: 'r', providerTurnId: 't',
  text: ' hi'.repeat(112), startedAt: 2500, completedAt: 5700 }
const base = { thread: { id: 'thread' }, runs: [run], providerTurns: [turn], attempts: [attempt], turnItems: [item] }
function stats(patch = {}, focus = run, counter) {
  return roundStats(indexRounds({ ...base, ...patch }, focus).get('r'), 5000, counter)
}

test('Provider speed matches non-reasoning output with the body interval, excluding startup and tail', () => {
  const result = stats({ providerTurns: [turn, { ...turn, id: 'child', runAttemptId: null }] })
  assert.equal(result.wallRate, 38)
  assert.equal(result.rate, 35)
  assert.deepEqual(result.decode, { source: 'provider', ms: 3200, tokens: 112, samples: 1 })
  assert.equal(result.elapsed, 5000)
  assert.equal(result.textMs, 1500)
  assert.equal(result.usage.outputTokens, 190)
  assert.equal(result.usage.inputTokens, 400)
  assert.equal(result.segments, 1)
  const display = displaySpeed(result, { rate: 89, tokens: 267 })
  assert.equal(display.label, '≈35.0')
  assert.match(display.title, /^正文解码均速 ≈35.0 tok\/s\n计速正文 112 tokens · 3.2s\n首字延迟 ≈1.5s/)
})

test('Waits for both run completion and complete usage, supports late delivery', () => {
  const partial = { ...turn, turnTokenUsage: { ...usage, usageStatus: 'partial' } }
  const reading = { rate: 21, tokens: 103, live: true }
  const active = stats({}, { ...run, status: 'running', completedAt: null })
  assert.equal(active.rate, null)
  assert.equal(active.elapsed, 4000)
  assert.equal(displaySpeed(active, reading).label, '≈21.0')
  for (const invalid of [
    partial, { ...turn, status: 'interrupted' }, { ...turn, turnTokenUsage: null },
    { ...turn, promptDropped: true }, { ...turn, runAttemptId: null }, { ...turn, nodeId: 'child' },
    { ...turn, providerThreadId: 'other' }, { ...turn, turnTokenUsage: { ...usage, usageScope: 'all' } },
    { ...turn, turnTokenUsage: { ...usage, outputTokens: NaN } },
    { ...turn, turnTokenUsage: { ...usage, outputTokens: 0 } },
  ]) {
    const fallback = stats({ providerTurns: [invalid] })
    assert.equal(fallback.rate, null)
    assert.equal(displaySpeed(fallback, { ...reading, live: false }).label, '≈21.0')
  }
  assert.equal(stats({ providerTurns: [partial, turn] }).rate, 35)
  assert.equal(stats({}, { ...run, status: 'interrupted' }).rate, null)
  assert.equal(stats({}, { ...run, completedAt: 1050 }).rate, null)
})

test('Merges continuations exactly once and refuses missing segments or incomplete retries', () => {
  const extra = { ...turn, id: 'next', turnTokenUsage: { ...usage, outputTokens: 20, reasoningTokens: undefined } }
  const result = stats({ providerTurns: [turn, extra, extra] })
  assert.equal(result.wallRate, 42)
  assert.equal(result.rate, null)
  assert.equal(result.usage.reasoningTokens, undefined)
  assert.equal(stats({ providerTurns: [turn, { ...extra, turnTokenUsage: null }] }).rate, null)
  const attempts = [attempt, { ...attempt, id: 'a2', providerTurnId: 'next' }]
  assert.equal(stats({ attempts }).rate, null)
  assert.equal(stats({ attempts, providerTurns: [turn, { ...extra, runAttemptId: 'a2' }] }).wallRate, 42)
})

test('First response and first text differ, waits and parallel tools count once', () => {
  const event = (id, type, startedAt, completedAt) => ({ id, runId: 'r', type, startedAt, completedAt })
  const result = stats({ nodes: [{ ...event('tool', '', 1600, 3000), kind: 'tool_call' }],
    turnItems: [
      item, event('think', 'reasoning', 1300, 1500),
      { ...item, delivery: 'async', startedAt: 1100 },
      { ...item, threadId: 'other', startedAt: 1050 },
      { ...item, providerTurnId: 'child', startedAt: 1150 },
      { ...event('cmd', 'command_execution', 1600, 3000), nodeId: 'tool' },
      event('file', 'file_search', 2000, 4500), event('wait', 'approval_request', 1800, 2200),
      event('ignored', 'system_notice', 1040, 1400),
    ] })
  assert.equal(result.firstMs, 300)
  assert.equal(result.textMs, 1500)
  assert.equal(result.toolCount, 2)
  assert.equal(result.toolMs, 2500)
  assert.equal(result.waitMs, 400)
  assert.equal(result.wallRate, 38)
  assert.equal(result.rate, null)
})

test('Session summaries weight only the sampled decode times, never elapsed time', () => {
  const one = stats()
  const two = stats({ turnItems: [{ ...item, startedAt: 1100, completedAt: 1900 }] }, { ...run, completedAt: 2000 })
  const three = stats({ turnItems: [], providerTurns: [] })
  const result = sessionStats([one, two, three, { status: 'failed' }])
  assert.equal(result.rounds, 3)
  assert.equal(result.covered, 2)
  assert.equal(result.elapsed, 11000)
  assert.equal(result.usage.outputTokens, 380)
  assert.equal(result.rate, 224 / 4)
  assert.equal(result.textMs, 800)
  assert.equal(sessionStats([]), null)
})

test('Adding tool time, approvals, post-tool waiting or trailing delays leaves decode speed unchanged', () => {
  const count = row => row.text.length / 3
  for (const gap of [1000, 30000, 360000]) {
    const turnItems = [
      { ...item, id: 'first', startedAt: 1300, completedAt: 2300, text: ' hi'.repeat(40) },
      { ...item, id: 'tool', type: 'dynamic_tool', startedAt: 2300, completedAt: 2300 + gap },
      { ...item, id: 'wait', type: 'user_input_request', startedAt: 2500, completedAt: 2500 + gap },
      { ...item, id: 'last', startedAt: 2600 + 2 * gap, completedAt: 4600 + 2 * gap, text: ' hi'.repeat(50) },
    ]
    const s = stats({ turnItems }, { ...run, completedAt: 5000 + 3 * gap }, count)
    assert.deepEqual(s.decode, { ms: 3000, tokens: 90, samples: 2, source: 'local' })
    assert.equal(s.rate, 30)
    assert.equal(s.usage.outputTokens, 190)
    assert.equal(s.toolMs + s.waitMs, gap + 200)
  }
})

test('Mixed sessions include only paired samples, keeping raw usage separate', () => {
  const local = stats({ providerTurns: [] }, run, () => 48)
  const total = sessionStats([local, stats()])
  assert.deepEqual(total.decode, { ms: 6400, tokens: 160, samples: 2, source: 'mixed' })
  assert.equal(total.rate, 25)
  assert.equal(total.covered, 1)
  assert.equal(total.speedSamples, 2)
})

test('Rejects burst replies, missing timings, overlapping tools and ambiguous outputs', () => {
  for (const patch of [{ completedAt: 2500 }, { completedAt: 2520 }, { completedAt: null },
    { startedAt: null }, { textOmitted: true }, { delivery: 'async' }, { streaming: true }]) {
    assert.equal(stats({ turnItems: [{ ...item, ...patch }] }, run, () => 90).rate, null)
  }
  const blocking = { ...item, type: 'command_execution', id: 'command', startedAt: 3200, completedAt: 5400 }
  assert.equal(stats({ turnItems: [item, blocking] }, run, () => 90).rate, null)
  assert.equal(stats({ turnItems: [item, { ...item, id: 'second' }] }, run, () => 90).rate, null)
  const withChildren = { ...turn, turnTokenUsage: { ...usage, hasSubagents: true } }
  assert.equal(stats({ providerTurns: [withChildren] }, run, () => 64).rate, 20)
  const unknown = { ...turn, turnTokenUsage: { ...usage, reasoningTokens: undefined } }
  assert.equal(stats({ providerTurns: [unknown] }, run, () => 64).decode.source, 'local')
})

test('Missing tool timing preserves clean text and only excludes known pause intervals', () => {
  const bad = { ...item, id: 'bad', type: 'command_execution', startedAt: null, completedAt: 2200 }
  const pause = { ...item, id: 'wait', type: 'approval_request', startedAt: 2000, completedAt: 2400 }
  const blocked = { ...item, id: 'blocked', startedAt: 1500, completedAt: 2200 }
  const s = stats({ turnItems: [bad, blocked, pause, item] }, run, () => 112)
  assert.equal(s.incompleteCount, 1)
  assert.equal(s.waitMs, 400)
  assert.equal(s.rate, 35)
  assert.equal(s.decode.source, 'local')
  assert.equal(s.skipped.overlap, 1)
  assert.match(displaySpeed(s).title, /1 条工具或等待记录计时不全/)
  const live = stats({ turnItems: [bad, item] }, { ...run, status: 'running' })
  assert.equal(displaySpeed(live, { rate: 20, live: true }).label, '≈20.0')
})

test('Isolates overlapping clusters and failed counts, including nested intervals', () => {
  const messages = [[1100, 2000], [1150, 1600], [1900, 2500], [2500, 3200], [3300, 4500], [5000, 5050]]
    .map(([startedAt, completedAt], i) => ({ ...item, id: String(i), startedAt, completedAt }))
  const s = stats({ turnItems: messages }, run, m => m.id === '3' ? NaN : 48)
  assert.deepEqual(s.decode, { samples: 1, tokens: 48, ms: 1200, source: 'local' })
  assert.equal(s.rate, 40)
  assert.deepEqual(s.skipped, { short: 1, parallel: 3, tokenizer: 1 })
  assert.match(displaySpeed(s).title, /3 段（多段正文时间重叠）/)
  assert.equal(s.usage.outputTokens, 190)
})

test('Stale active tool flags cannot block settled replies, known pauses survive missing run times', () => {
  const tool = { ...item, id: 'tool', type: 'command_execution', startedAt: 1100,
    completedAt: null, status: 'running' }
  const result = stats({ turnItems: [tool, item] }, run, () => 112)
  assert.equal(result.incompleteCount, 1)
  assert.equal(result.rate, 35)
  assert.equal(result.pending, null)
  const active = stats({ turnItems: [tool, item] }, { ...run, status: 'running' })
  assert.equal(active.pending, 'tool')
  assert.equal(active.toolMs, 3900)
  const missing = stats({ turnItems: [{ ...tool, completedAt: 5400 }, item] },
    { ...run, startedAt: null, completedAt: null }, () => 112)
  assert.equal(missing.rate, null)
  assert.equal(missing.skipped.overlap, 1)
})

test('Unavailable readings explain filtering, streaming and tokenizer states', () => {
  const status = list => displaySpeed(stats({ providerTurns: [], turnItems: list }, run, () => NaN)).status
  assert.match(status([]), /没有可计时的正文/)
  assert.match(status([{ ...item, completedAt: 2600 }]), /300 毫秒/)
  assert.match(status([{ ...item, startedAt: null }]), /缺少正文起止时间/)
  assert.match(status([item]), /分词器未能/)
  assert.match(status([item, { ...item, id: 'x' }]), /多段正文时间重叠/)
  assert.match(status([item, { ...item, id: 'x', type: 'command_execution' }]), /正文与工具或等待重叠/)
  assert.match(displaySpeed(stats()).status, /解码均速/)
  assert.match(displaySpeed(stats({providerTurns: []})).status, /正在加载分词器/)
  assert.match(displaySpeed(null, { reason: 'warming' }).status, /采集/)
  assert.match(displaySpeed({ active: true, pending: 'tool' }).status, /执行工具/)
  assert.match(displaySpeed({ active: true, pending: 'wait' }).status, /审批/)
  const prior = displaySpeed({ active: true, pending: 'tool' }, { rate: 33, live: false })
  assert.match(prior.title, /单段解码均速 ≈33.0 tok\/s\n正在执行工具/)
  assert.match(displaySpeed(null).status, /等待回复正文/)
})
