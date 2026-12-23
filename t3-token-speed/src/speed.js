// This is the full thread projection. T3's quiet projection omits streaming text.
export function currentRun(projection, activeRun) {
  return activeRun ?? projection?.runs?.findLast(r => r.status !== 'rolled_back' &&
    r.status !== 'queued' && !(r.status === 'cancelled' && r.startedAt == null))
}

export function latestReply(projection, activeRun) {
  const run = currentRun(projection, activeRun)
  const items = projection?.turnItems
  if (!run || !items) return null
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.runId !== run.id || item.type !== 'assistant_message' || item.status === 'cancelled' ||
        item.delivery === 'async' || item.textOmitted || typeof item.text !== 'string') continue
    if (item.threadId && item.threadId !== projection.thread?.id) continue
    return item
  }
  return null
}

export function timestamp(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : value?.epochMilliseconds ?? value
  return Number.isFinite(ms) ? ms : null
}

const WINDOW = 3000
export const MIN_SPAN = 300

// A batch whose tokens straddle a tool or a wait cannot be split reliably.
// Never shorten its duration while keeping all its tokens in the numerator.
export function overlapsPause(start, end, pauses) {
  return pauses?.some(([a, b]) => a < end && b > start) ?? false
}

// One instance per visible assistant message. Use the source timestamps of
// the chunks, so a UI render or a reconnect cannot create a burst of tokens.
export class SpeedSampler {
  constructor(counter) {
    this.counter = counter
    this.samples = []
  }

  read(item, now = Date.now(), resumeAt = null) {
    const live = item.streaming === true && item.status === 'running'
    const end = timestamp(item.completedAt) ?? timestamp(item.updatedAt) ?? (live ? now : null)
    const start = timestamp(item.startedAt)
    const tokens = this.counter.update(item.text)
    if (end == null) return { live, rate: null, tokens, elapsed: 0, partial: true, reason: 'missing' }
    const samples = this.samples
    if (samples.length && end < samples.at(-1).time) {
      samples.length = 0
      this.first = null
    }
    if (!samples.length && start !== null && start < end) {
      samples.push({ time: start, tokens: 0 })
    }
    const previous = samples.at(-1)
    if (previous?.time === end) previous.tokens = tokens
    else if (previous?.tokens !== tokens) samples.push({ time: end, tokens })
    this.first ??= samples[0]
    // Keep the point just before the window, including slow paragraph batches.
    while (samples.length > 2 && samples[1].time <= end - WINDOW) samples.shift()
    let base = live ? samples[0] : this.first
    // If a pause cuts the window, restart from the first observed sample after
    // it. No tokens from the gap are assigned to the following output.
    if (resumeAt != null && base.time < resumeAt) {
      base = samples.find(s => s.time >= resumeAt)
      if (!base) return { live, rate: null, tokens, elapsed: 0, partial: true, reason: 'overlap' }
    }
    const elapsed = end - base.time
    const delta = tokens - base.tokens
    const rate = elapsed >= MIN_SPAN && delta > 0 ? delta * 1000 / elapsed : null
    const reason = rate != null ? null :
      resumeAt != null && elapsed === 0 ? 'overlap' :
      live && (elapsed < MIN_SPAN || delta <= 0) ? 'warming' :
      start == null && elapsed === 0 ? 'missing' :
      start > end ? 'invalid' : elapsed < MIN_SPAN ? 'short' : 'noGrowth'
    return { live, rate, tokens, elapsed, partial: base.tokens > 0, reason }
  }
}
