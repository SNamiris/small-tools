import { Decompress } from 'fzstd'

const limit = 96 * 1024 * 1024
const lineLimit = 8 * 1024 * 1024
const count = n => Number.isSafeInteger(n) && n >= 0
function check(ok) {
  if (!ok) throw new Error('Invalid DSH session log')
}

// DSH reports uncached input separately. Only assistant messages count toward
// the projection's tokenUsage totals, even if a compaction also has usage.
function addUsage(total, usage) {
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, totalTokens } = usage ?? {}
  if (![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every(count)) return false
  const input = inputTokens + cacheReadTokens + cacheWriteTokens
  if (totalTokens !== undefined && totalTokens !== input + outputTokens) return false
  total.inputTokens += input
  total.outputTokens += outputTokens
  total.cachedInputTokens += cacheReadTokens
  total.cacheCreationTokens += cacheWriteTokens
  return count(total.inputTokens + total.outputTokens)
}

export function createLogReader(sessionId, inheritedEventCount = 0) {
  check(sessionId && count(inheritedEventCount))
  const rows = []
  let seq = -1, waitingForSeed = false, lastTurn = 0
  let current, step, message, complete

  function event({ type, version, id, isSeeded, seq: index, time, data }) {
    if (seq === -1) {
      check(type === 'session' && version === 4 && id === sessionId)
      waitingForSeed = isSeeded && !inheritedEventCount
      seq = 0
      return
    }
    check(index === seq++ && type !== 'session')
    if (index < inheritedEventCount) return
    // A fork can itself contain earlier forks. Only inherited markers reset
    // history. Ordinary end-seed events also occur between normal turns.
    if (type === 'session/end-seed' && data?.inherited === true) {
      rows.length = lastTurn = 0
      waitingForSeed = false
      current = null
      return
    }
    if (waitingForSeed) return
    if (type === 'turn/start') {
      check(!current && count(data.turn) && data.turn > lastTurn && count(time))
      lastTurn = data.turn
      current = { turn: data.turn, startedAt: time, steps: 0,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0 } }
      step = 0
      complete = true
      return
    }
    if (type !== 'step/start' && type !== 'assistant/message' && type !== 'step/end' && type !== 'turn/end') return
    check(current && current.turn === data.turn)
    if (type === 'turn/end') {
      if (data.reason?.kind === 'completed' && complete && !step && current.steps &&
          count(time) && time >= current.startedAt) rows.push({ ...current, completedAt: time })
      current = null
    } else if (type === 'step/start') {
      check(!step && data.step === current.steps + 1)
      step = data.step
      message = false
    } else {
      check(step && data.step === step)
      if (type === 'assistant/message') {
        check(!message)
        message = true
        complete &&= addUsage(current.usage, data.usage)
      } else {
        complete &&= message
        current.steps++
        step = 0
      }
    }
  }

  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0, pending = '', lineBytes = 0, done = false
  const stream = new Decompress((block, final) => {
    bytes += block.length
    check(bytes <= limit)
    for (let offset = 0; offset < block.length;) {
      const newline = block.indexOf(10, offset)
      const end = newline < 0 ? block.length : newline
      lineBytes += end - offset
      check(lineBytes <= lineLimit)
      pending += decoder.decode(block.subarray(offset, end), { stream: newline < 0 })
      if (newline < 0) break
      event(JSON.parse(pending))
      lineBytes = 0
      pending = ''
      offset = end + 1
    }
    if (final) {
      if (lineBytes) event(JSON.parse(pending + decoder.decode()))
      pending = ''
      done = true
    }
  })

  return {
    push(chunk, final = false) {
      check(!done)
      // fzstd recurses across concatenated frames. Bound retained windows
      // even when the entire compressed session arrives in a single chunk.
      const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      try {
        for (let i = 0; i < data.length; i += 8192) stream.push(data.subarray(i, i + 8192))
        if (final) stream.push(new Uint8Array(), true)
      } catch {
        // JSON.parse errors may include fragments of the original conversation.
        throw new Error('Invalid DSH session log')
      }
    },
    result() {
      check(done && seq >= inheritedEventCount && !waitingForSeed)
      return rows
    },
  }
}
