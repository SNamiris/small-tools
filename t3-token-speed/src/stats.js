import { timestamp, MIN_SPAN, overlapsPause } from './speed.js'
import { dshTarget } from './dsh.js'

const running = new Set(['starting', 'preparing', 'running', 'waiting'])
const tools = new Set(['tool_call', 'command_execution', 'dynamic_tool', 'web_search', 'file_search', 'file_change'])
const waits = new Set(['approval_request', 'user_input_request'])
const counts = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationTokens', 'reasoningTokens']
const valid = n => Number.isSafeInteger(n) && n >= 0
const sum = (list, key) => list.reduce((total, row) => total + row[key], 0)

// T3 normalizes cached input into inputTokens and reasoning into outputTokens.
// Never add those subsets again, or substitute the latest request's tokenUsage.
function combine(list) {
  if (!list.length) return null
  const usage = { hasSubagents: list.some(u => u.hasSubagents) }
  for (const key of counts) {
    if (list.every(u => valid(u[key]))) usage[key] = sum(list, key)
  }
  if (!valid(usage.outputTokens) || !valid(usage.inputTokens)) return null
  if (usage.cachedInputTokens > usage.inputTokens) delete usage.cachedInputTokens
  if (usage.reasoningTokens > usage.outputTokens) delete usage.reasoningTokens
  return usage
}

function nativeUsage(record) {
  const { run, attempts, turns } = record
  if (run.status !== 'completed' || !attempts.length || !turns.length || record.incomplete) return null
  const byAttempt = new Set(turns.map(t => t.runAttemptId))
  if (attempts.some(a => !byAttempt.has(a.id) || (a.providerTurnId &&
      !turns.some(t => t.runAttemptId === a.id && t.id === a.providerTurnId)))) return null
  const segments = [], targets = []
  for (const turn of turns) {
    const u = turn.turnTokenUsage
    if (turn.status !== 'completed' || turn.promptDropped || u?.localCommand ||
        (u && u.usageScope !== 'main_agent')) return null
    if (u?.usageStatus === 'complete') segments.push(u)
    else {
      const target = dshTarget(turn, attempts.find(a => a.id === turn.runAttemptId))
      if (!target || targets.some(t => t.sessionId === target.sessionId && t.turn === target.turn)) return null
      targets.push(target)
    }
  }
  if (targets.length) {
    // A continuation can span providers. Keep the entire round out of the
    // total until every missing segment has been accounted for.
    record.dsh = [{ segments, targets }]
    return null
  }
  const total = combine(segments)
  return total?.outputTokens > 0 ? total : null
}

// Make one pass over the loaded projection. No text, IDs or samples are persisted.
export function indexRounds(projection, current, withHistory = false) {
  const records = new Map()
  if (!current || !projection) return records
  for (const run of withHistory ? projection.runs : [current]) {
    if (run.id !== current.id && run.status !== 'completed') continue
    if (run.threadId && run.threadId !== projection.thread?.id) continue
    records.set(run.id, { run, attempts: [], turns: [], events: new Map(), replies: new Map(),
      first: null, firstText: null, otherOutput: false })
  }
  const attempts = new Map()
  for (const a of projection.attempts ?? []) {
    const rec = records.get(a.runId)
    if (!rec) continue
    rec.attempts.push(a)
    attempts.set(a.id, a)
  }
  // A continuation can generate several turns under one attempt. Native child
  // agents have no runAttemptId. A replacement event supersedes the old total.
  const linked = new Map()
  for (const turn of projection.providerTurns ?? []) {
    if (turn.runAttemptId != null && attempts.has(turn.runAttemptId)) linked.set(turn.id, turn)
  }
  const primary = new Map()
  for (const turn of linked.values()) {
    const a = attempts.get(turn.runAttemptId)
    const rec = records.get(a.runId)
    if (turn.nodeId !== a.rootNodeId || turn.providerThreadId !== a.providerThreadId) {
      rec.incomplete = true
      continue
    }
    primary.set(turn.id, rec)
    rec.turns.push(turn)
  }
  function addEvent(item, type) {
    const rec = records.get(item.runId)
    if (!rec || item.delivery === 'async' || item.status === 'rolled_back' ||
        (item.threadId && item.threadId !== projection.thread?.id)) return
    if (rec.turns.length && item.providerTurnId && primary.get(item.providerTurnId) !== rec) return
    if (item.toolNonExecutionKind) {
      rec.events.delete(item.nodeId ?? item.id)
      rec.otherOutput = true
      return
    }
    if (type === 'assistant_message') {
      if (item.textOmitted || item.status === 'cancelled') rec.otherOutput = true
      else if (item.text?.length) rec.replies.set(item.id, item)
    }
    if (type === 'proposed_plan' || type === 'subagent' || type === 'compaction' || item.deferredWork) {
      rec.otherOutput = true
    }
    const text = (type === 'assistant_message' && !item.textOmitted && item.text?.length > 0) ||
      (type === 'proposed_plan' && item.markdown?.length > 0)
    const tool = tools.has(type)
    const wait = waits.has(type)
    if (!text && !tool && !wait && type !== 'reasoning') return
    const start = timestamp(item.startedAt)
    const id = item.nodeId ?? item.id
    if (tool || wait) {
      const prior = rec.events.get(id)
      rec.events.set(id, {
        wait, start: start ?? prior?.start,
        end: timestamp(item.completedAt) ?? prior?.end,
        active: running.has(item.status),
      })
    }
    if (start == null || wait || item.status === 'cancelled') return
    if (rec.first === null || start < rec.first) rec.first = start
    if (text && (rec.firstText === null || start < rec.firstText)) rec.firstText = start
  }
  for (const node of projection.nodes ?? []) {
    if (node.kind === 'tool_call' || waits.has(node.kind)) addEvent(node, node.kind)
  }
  for (const item of projection.turnItems ?? []) addEvent(item, item.type)
  for (const rec of records.values()) rec.usage = nativeUsage(rec)
  return records
}

// Sweep an interval union. Parallel tools count once, and a request waiting
// for user input takes priority over the tool that opened it.
function breakdown(events, start, end, runActive) {
  const edges = []
  const pauses = []
  let toolCount = 0
  let incompleteCount = 0
  let pending = null
  for (const event of events.values()) {
    if (!event.wait) toolCount++
    const ongoing = runActive && event.active && event.end == null
    if (ongoing) pending = event.wait ? 'wait' : pending ?? 'tool'
    const until = ongoing ? end : event.end
    if (event.start == null || until == null || until < event.start) {
      incompleteCount++
      continue
    }
    const a = Math.max(start ?? event.start, event.start)
    const b = Math.min(end ?? until, until)
    if (b <= a) continue
    const kind = event.wait ? 1 : 0
    edges.push([a, kind, 1], [b, kind, -1])
  }
  const active = [0, 0]
  let toolMs = 0, waitMs = 0, last = start
  for (const [time, kind, delta] of edges.sort((a, b) => a[0] - b[0])) {
    if (time > last && (active[0] || active[1])) {
      const prior = pauses.at(-1)
      if (prior?.[1] === last) prior[1] = time
      else pauses.push([last, time])
    }
    if (active[1]) waitMs += time - last
    else if (active[0]) toolMs += time - last
    active[kind] += delta
    last = time
  }
  return { toolCount, toolMs, waitMs, incomplete: incompleteCount > 0, incompleteCount, pending, pauses }
}

// A T3 provider turn may comprise many model requests. The gaps between
// messages include prefill after every tool call, retries and other waits.
// Measure only independent, timed intervals with matching output counts.
function decodeStats(record, durations, countText, skipped) {
  const { usage, replies, run } = record
  if (run.status !== 'completed' || !replies.size) return null
  const skip = (reason, count = 1) => { skipped[reason] = (skipped[reason] ?? 0) + count }
  const spans = []
  const from = timestamp(run.startedAt), to = timestamp(run.completedAt)
  for (const item of replies.values()) {
    const start = timestamp(item.startedAt)
    const end = timestamp(item.completedAt) ?? timestamp(item.updatedAt)
    if (item.streaming || (item.status && item.status !== 'completed')) skip('unfinished')
    else if (start == null || end == null) skip('missing')
    else if (end < start || (from != null && start < from) || (to != null && end > to)) skip('invalid')
    else if (end - start < MIN_SPAN) skip('short')
    else if (overlapsPause(start, end, durations.pauses)) skip('overlap')
    else spans.push({ start, end, item })
  }
  if (!spans.length) return null
  spans.sort((a, b) => a.start - b.start)
  // Only reject the conflicting group, including nested overlaps. Never
  // divide the full provider count by the surviving subset of durations.
  const clean = []
  for (let i = 0; i < spans.length;) {
    let j = i + 1, until = spans[i].end
    while (j < spans.length && spans[j].start < until) {
      until = Math.max(until, spans[j].end)
      j++
    }
    if (j === i + 1) clean.push(spans[i])
    else skip('parallel', j - i)
    i = j
  }
  if (!clean.length) return null
  const matched = usage && !record.events.size && !record.otherOutput &&
    !usage.hasSubagents && clean.length === replies.size &&
    record.turns.every(turn => clean.some(s => s.item.providerTurnId === turn.id ||
      (!s.item.providerTurnId && record.turns.length === 1))) &&
    usage.reasoningTokens != null
  const reported = matched ? usage.outputTokens - (usage.reasoningTokens ?? 0) : 0
  if (reported > 0) {
    const ms = clean.reduce((n, s) => n + s.end - s.start, 0)
    return { ms, tokens: reported, source: 'provider', samples: clean.length }
  }
  if (!countText) {
    skip('loading', clean.length)
    return null
  }
  let tokens = 0, ms = 0, samples = 0
  for (const { item, start, end } of clean) {
    const n = countText(item)
    if (!valid(n) || n === 0) {
      skip('tokenizer')
      continue
    }
    tokens += n
    ms += end - start
    samples++
  }
  return samples ? { ms, tokens, source: 'local', samples } : null
}

export function roundStats(record, now = Date.now(), countText) {
  if (!record) return null
  const { run, usage, first, firstText, turns } = record
  const active = running.has(run.status)
  const start = timestamp(run.startedAt)
  const end = active ? now : timestamp(run.completedAt)
  const elapsed = start != null && end != null && end >= start ? end - start : null
  const latency = time => start != null && time != null && time >= start &&
    (end == null || time <= end) ? time - start : null
  const durations = breakdown(record.events, start, end, active)
  const skipped = {}
  const decode = decodeStats(record, durations, countText, skipped)
  const rate = decode ? decode.tokens * 1000 / decode.ms : null
  const wallRate = usage && elapsed >= MIN_SPAN ? usage.outputTokens * 1000 / elapsed : null
  return {
    id: run.id, active, status: run.status, elapsed, rate, wallRate, decode, usage, segments: turns.length,
    model: turns.at(-1)?.model ?? run.modelSelection?.model, dsh: record.dsh,
    firstMs: latency(first), textMs: latency(firstText), skipped, ...durations,
  }
}

export function sessionStats(rounds) {
  const finished = rounds.filter(r => r.status === 'completed')
  if (!finished.length) return null
  const timed = finished.filter(r => r.elapsed != null)
  const measured = finished.flatMap(r => r.decode ? [r.decode] : [])
  const decode = measured.length ? {
    tokens: sum(measured, 'tokens'), ms: sum(measured, 'ms'), samples: sum(measured, 'samples'),
    source: measured.every(d => d.source === measured[0].source) ? measured[0].source : 'mixed',
  } : null
  const usage = combine(finished.flatMap(r => r.usage ? [r.usage] : []))
  const skipped = {}
  for (const round of finished) {
    for (const [reason, n] of Object.entries(round.skipped)) skipped[reason] = (skipped[reason] ?? 0) + n
  }
  const mean = key => {
    const samples = finished.filter(r => r[key] != null)
    return samples.length ? sum(samples, key) / samples.length : null
  }
  return {
    rounds: finished.length, segments: sum(finished, 'segments'),
    covered: finished.filter(r => r.usage).length, speedSamples: measured.length,
    elapsed: timed.length ? sum(timed, 'elapsed') : null,
    firstMs: mean('firstMs'), textMs: mean('textMs'),
    toolMs: sum(timed, 'toolMs'), waitMs: sum(timed, 'waitMs'),
    toolCount: sum(finished, 'toolCount'), incomplete: timed.length !== finished.length || timed.some(r => r.incomplete),
    decode, rate: decode ? decode.tokens * 1000 / decode.ms : null,
    usage, skipped, incompleteCount: sum(finished, 'incompleteCount'),
    dsh: finished.flatMap(r => r.dsh ?? []),
  }
}

// Enrich the open panel only. DSH output includes tools and potentially
// hidden reasoning, so it must never feed the visible-text speed sampler.
export function withDshUsage(stats, matches) {
  const usages = stats.usage ? [stats.usage] : []
  let added = 0, steps = 0
  for (const { segments, targets } of stats.dsh) {
    const rows = targets.map(target => matches.get(target))
    if (rows.some(row => !row)) continue
    const usage = combine([...segments, ...rows.map(row => row.usage)])
    if (!usage?.outputTokens) continue
    usages.push(usage)
    added++
    steps += sum(rows, 'steps')
  }
  const usage = combine(usages)
  return {
    ...stats, usage, dshSteps: steps, dshMissing: stats.dsh.length - added,
    ...(stats.rounds != null ? { covered: stats.covered + added } :
      { wallRate: usage && stats.elapsed >= MIN_SPAN ? usage.outputTokens * 1000 / stats.elapsed : null }),
  }
}
