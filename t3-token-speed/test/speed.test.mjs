import test from 'node:test'
import assert from 'node:assert/strict'
import { createIncrementalCounter, countTokens } from 'gpt-tokenizer/encoding/o200k_base'
import { latestReply, SpeedSampler } from '../src/speed.js'

const run = { id: 'run', status: 'running' }
const item = { type: 'assistant_message', id: 'message', threadId: 'here', runId: run.id,
  status: 'running', streaming: true, text: 'Hello', startedAt: { epochMilliseconds: 1000 } }
const projection = { thread: { id: 'here' }, runs: [run], turnItems: [item] }
const done = { status: 'completed', streaming: false }
const makeSampler = () => new SpeedSampler(createIncrementalCounter({ disallowedSpecial: new Set() }))
const chunk = (n, end, extra) => ({ ...item, text: ' hi'.repeat(n), updatedAt: end, ...extra })

test('Ignores other threads, non-answer items, omitted bodies and duplicate message records', () => {
  const other = ['tool_call', 'user_message', 'reasoning'].map(type => ({ ...item, type }))
  const p = { ...projection, messages: [{ text: 'duplicate' }], turnItems: [
    item, ...other, { ...item, threadId: 'child' }, { ...item, delivery: 'async' },
    { ...item, textOmitted: true }, { ...item, status: 'cancelled' },
  ] }
  assert.equal(latestReply(p, run), item)
  assert.equal(latestReply(p, { id: 'next' }), null)
  assert.equal(latestReply(null), null)
})

test('Skips rolled back and queued turns when idle', () => {
  const runs = [run, { id: 'old', status: 'rolled_back' }, { id: 'pending', status: 'queued' }]
  const p = { ...projection, runs, turnItems: runs.map(r => ({ ...item, runId: r.id })) }
  assert.equal(latestReply(p, null)?.runId, run.id)
})

test('Uses timestamps of the newest 3 s of text, then average for one reply', () => {
  const s = makeSampler()
  assert.equal(s.read(chunk(20, 2000)).rate, 20)
  assert.equal(s.read(chunk(50, 3000)).rate, 25)
  assert.equal(s.read(chunk(80, 4000)).rate, 80 / 3)
  assert.equal(s.read(chunk(110, 5000)).rate, 30)
  assert.equal(s.read(chunk(140, 6000, { ...done, completedAt: new Date(6000).toISOString() })).rate, 28)
})

test('Short or instantaneous final replies never produce a spurious high rate', () => {
  assert.equal(makeSampler().read(chunk(105, 1100, done)).rate, null)
  assert.equal(makeSampler().read(chunk(10, 1000, done)).rate, null)
  assert.equal(makeSampler().read(chunk(55, 6500, done)).rate, 10)
  assert.equal(makeSampler().read(chunk(5, 1500, { ...done, startedAt: null })).rate, null)
})

test('Handles deliveries with identical timestamps and time moving backwards', () => {
  const s = makeSampler()
  const read = (count, time, extra) => s.read(chunk(count, time, { ...extra, startedAt: null }))
  assert.equal(read(10, 2000).rate, null)
  assert.equal(read(22, 2600).rate, 20)
  assert.equal(read(34, 2600).rate, 40)
  assert.equal(read(4, 300).rate, null)
  assert.equal(read(15, 1400, done).rate, 10)
})

test('A stream spanning a tool wait warms up again without counting the interrupted batch', () => {
  const s = makeSampler()
  assert.equal(s.read(chunk(30, 2000)).rate, 30)
  assert.equal(s.read(chunk(50, 15000), 15000, 14000).rate, null)
  assert.equal(s.read(chunk(70, 16000), 16000, 14000).rate, 20)
  assert.equal(s.read(chunk(90, 17000, done), 17000, 14000).rate, 20)
})

test('Incremental tokenizer handles CJK, code, literal special tokens and corrections', () => {
  const s = makeSampler()
  const text = '给 T3 加实时词速 👋🏾\n\nconst x = "<|endoftext|>"\n' + '你好 world! '.repeat(50)
  const options = { disallowedSpecial: new Set() }
  const samples = [1, 9, 27, 40, 41, 57, 220, 150, 290, text.length]
  for (const [i, length] of samples.entries()) {
    const partial = text.slice(0, length)
    const result = s.read({ ...item, text: partial, updatedAt: 1500 + i * 450 })
    assert.equal(result.tokens, countTokens(partial, options))
  }
})
