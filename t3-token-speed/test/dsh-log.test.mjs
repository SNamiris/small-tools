import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync } from 'node:zlib'
import { createLogReader } from '../src/dsh-log.js'

const header = { type: 'session', version: 4, id: 'sample' }
const sample = { inputTokens: 4, outputTokens: 3, cacheReadTokens: 10, cacheWriteTokens: 2, totalTokens: 19 }
const event = (type, data, time) => ({ type, data, time })
function turn(turn, usages = [sample], kind = 'completed') {
  return [
    event('turn/start', { turn }, turn * 100),
    ...usages.flatMap((usage, i) => {
      const step = i + 1
      return [
        event('step/start', { turn, step }),
        event('assistant/message', { turn, step, usage, message: { text: '示例' } }),
        event('step/end', { turn, step }),
      ]
    }),
    event('turn/end', { turn, reason: { kind } }, turn * 100 + 50),
  ]
}
function encode(events, meta = header) {
  return Buffer.from([meta, ...events.map((e, seq) => ({ seq, ...e }))]
    .map(e => JSON.stringify(e)).join('\r\n'))
}
function read(events, meta, inherited = 0) {
  const reader = createLogReader(header.id, inherited)
  reader.push(zstdCompressSync(encode(events, meta)), true)
  return reader.result()
}

test('Streams concatenated frames and UTF-8 split across blocks, emitting only per-turn numbers', () => {
  const events = turn(1, [sample, { inputTokens: 6, outputTokens: 5 }])
  events.splice(4, 0, event('compaction/summary', { usage: sample }))
  const raw = encode([...events, event('session/end-seed', {}), ...turn(2)])
  const split = raw.indexOf('示') + 1
  const frames = Buffer.concat([zstdCompressSync(raw.subarray(0, split)), zstdCompressSync(raw.subarray(split))])
  const reader = createLogReader(header.id, 0)
  for (let i = 0; i < frames.length; i += 7) reader.push(frames.subarray(i, i + 7))
  assert.throws(() => reader.result())
  reader.push(new Uint8Array(), true)
  assert.deepEqual(reader.result(), [
    { turn: 1, steps: 2, startedAt: 100, completedAt: 150,
      usage: { inputTokens: 22, outputTokens: 8, cachedInputTokens: 10, cacheCreationTokens: 2 } },
    { turn: 2, steps: 1, startedAt: 200, completedAt: 250,
      usage: { inputTokens: 16, outputTokens: 3, cachedInputTokens: 10, cacheCreationTokens: 2 } },
  ])
})

test('Skips inherited history, including nested forks, without renumbering subsequent turns', () => {
  const meta = { ...header, isSeeded: true }
  const marker = event('session/end-seed', { inherited: true })
  const inherited = [...turn(1), marker, ...turn(2)]
  const events = [...inherited, marker, ...turn(3)]
  for (const count of [0, inherited.length]) {
    assert.deepEqual(read(events, meta, count).map(r => r.turn), [3])
  }
  assert.throws(() => read(turn(1), meta))
})

test('Never reports partial usage, failed turns, or the open tail of a live session', () => {
  const missing = turn(9)
  missing.splice(2, 1)
  const events = [
    ...turn(1, [sample], 'aborted'), ...turn(2, [sample], 'error'), ...turn(3, [], 'blocked'),
    ...turn(4, [sample, undefined]), ...turn(5, [{ ...sample, totalTokens: 3 }]),
    ...turn(6, [{ ...sample, cacheReadTokens: -1 }]), ...turn(7, [{ ...sample, inputTokens: 1.5 }]),
    ...turn(8, [{ ...sample, outputTokens: null }]), ...missing, ...turn(10), ...turn(11).slice(0, -1),
  ]
  assert.deepEqual(read(events).map(r => r.turn), [10])
})

test('Rejects incorrect session identity, duplicate messages, gaps and cross-turn attribution', () => {
  for (const meta of [{ ...header, id: 'other' }, { ...header, version: 3 }]) {
    assert.throws(() => read(turn(1), meta))
  }
  for (const change of [
    e => { e[2].data.turn = 2 },
    e => { e[2].data.step = 2 },
    e => { e[3].seq = 4 },
    e => e.splice(2, 0, e[2]),
    e => e.push(...turn(1)),
  ]) {
    const events = turn(1)
    change(events)
    assert.throws(() => read(events))
  }
})

test('Rejects oversized lines, broken frames and malformed JSON without quoting log text', () => {
  const raw = encode(turn(1))
  for (const frame of [
    zstdCompressSync(Buffer.concat([Buffer.alloc(8 * 1024 * 1024, 32), raw])),
    zstdCompressSync(raw).subarray(0, -8),
    zstdCompressSync(Buffer.from('invalid JSON')),
  ]) {
    const reader = createLogReader(header.id)
    assert.throws(() => reader.push(frame, true), { message: 'Invalid DSH session log' })
    assert.throws(() => reader.result())
  }
})

test('Caps the entire decoded stream at 96 MiB across many small frames', () => {
  const reader = createLogReader(header.id)
  reader.push(zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n')))
  const padding = zstdCompressSync(Buffer.alloc(1024 * 1024, 32))
  for (let seq = 0; seq < 95; seq++) {
    reader.push(padding)
    reader.push(zstdCompressSync(Buffer.from(JSON.stringify({ seq, type: 'noop' }) + '\n')))
  }
  assert.throws(() => reader.push(padding), /Invalid DSH session log/)
})
