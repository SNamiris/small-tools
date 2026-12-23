import { indexRounds, roundStats, sessionStats } from './stats.js'
import { latestReply } from './speed.js'

// Only use a slot hint for the exact pair of snapshots that T3 linked.
// A page load, a missed render or a batch may replace arbitrary older rows.
function changes(before, after, hint, visit) {
  if (before === after) return
  const slot = hint?.(before, after)
  if (Number.isInteger(slot) && slot >= 0 && slot < after.length &&
      (before.length === after.length || (slot === before.length && after.length === slot + 1))) {
    visit(slot, before[slot], after[slot])
    return
  }
  for (let i = 0, n = Math.max(before.length, after.length); i < n; i++) {
    if (before[i] !== after[i]) visit(i, before[i], after[i])
  }
}

// Store references by position so corrections, removals and prepends all
// have the same semantics as a full projection, including the latest reply.
function groupIndex(key) {
  const groups = new Map()
  return {
    update(slot, old, next) {
      if (old && old[key] !== next?.[key]) {
        const bucket = groups.get(old[key])
        bucket?.delete(slot)
        if (bucket?.size === 0) groups.delete(old[key])
      }
      if (next?.[key] == null) return
      let bucket = groups.get(next[key])
      if (!bucket) groups.set(next[key], bucket = new Map())
      bucket.set(slot, next)
    },
    rows(id) {
      const bucket = groups.get(id)
      return bucket ? Array.from(bucket.keys()).sort((a, b) => a - b).map(slot => bucket.get(slot)) : []
    },
  }
}

const empty = []

// Timing ignores the contents of reasoning deltas. For visible messages
// retain the first non-empty transition, which establishes first response.
function textOnly(old, next) {
  if (!old || !next || next.id !== old.id || next.type !== old.type ||
      next.threadId !== old.threadId || next.providerTurnId !== old.providerTurnId ||
      next.startedAt !== old.startedAt || next.status !== old.status ||
      next.delivery !== old.delivery || next.toolNonExecutionKind !== old.toolNonExecutionKind) return false
  if (old.type === 'reasoning') return true
  if (old.type === 'proposed_plan') return !!old.markdown === !!next.markdown
  return old.type === 'assistant_message' && !old.textOmitted && !next.textOmitted && !!old.text && !!next.text
}

// One cache per mounted composer. A stream delta normally changes only
// the text of the latest item. Its tool intervals and first-text time stay put.
export function createRoundIndex(hint) {
  const groups = {
    attempts: groupIndex('runId'), providerTurns: groupIndex('runAttemptId'),
    nodes: groupIndex('runId'), turnItems: groupIndex('runId'),
  }
  const cache = new Map()
  let owners = new Map()
  let before = {}
  let completed = []
  let history = { runs: completed }
  let activeId

  function sync(p, active) {
    if (before === p && activeId === active?.id) return history
    activeId = active?.id
    const dirty = new Set()
    if (before.runs !== p.runs) {
      changes(before.runs ?? empty, p.runs, hint, (_, old, next) => {
        if (old) dirty.add(old.id)
        if (next) dirty.add(next.id)
      })
    }
    if (before.attempts !== p.attempts) {
      owners = new Map((p.attempts ?? empty).map(a => [a.id, a.runId]))
    }
    for (const field of Object.keys(groups)) {
      changes(before[field] ?? empty, p[field] ?? empty, hint, (slot, old, next) => {
        groups[field].update(slot, old, next)
        if (field === 'providerTurns') {
          if (old) dirty.add(owners.get(old.runAttemptId))
          if (next) dirty.add(owners.get(next.runAttemptId))
          return
        }
        if (field === 'turnItems' && active && old?.runId === active.id &&
            next?.runId === active.id && textOnly(old, next)) {
          const rec = cache.get(active.id)
          if (rec?.item === old) rec.item = next
          return
        }
        if (old) dirty.add(old.runId)
        if (next) dirty.add(next.runId)
      })
    }
    for (const id of dirty) cache.delete(id)
    // Keep session work and results across active-run updates and timer ticks.
    if (before.runs !== p.runs || [...dirty].some(id => id != null && id !== activeId)) {
      const done = p.runs.filter(r => r.status === 'completed' && (!r.threadId || r.threadId === p.thread?.id))
      if (done.length !== completed.length || done.some((r, i) => r !== completed[i] || dirty.has(r.id))) {
        completed = done
        history = { runs: done }
      }
    }
    before = p
    return history
  }

  function prepare(run) {
    if (!run) return null
    let cached = cache.get(run.id)
    if (!cached || cached.run !== run) {
      const attempts = groups.attempts.rows(run.id)
      const p = {
        thread: before.thread, attempts,
        providerTurns: attempts.flatMap(a => groups.providerTurns.rows(a.id)),
        nodes: groups.nodes.rows(run.id), turnItems: groups.turnItems.rows(run.id),
      }
      cached = { run, record: indexRounds(p, run).get(run.id), item: latestReply(p, run) }
      cache.set(run.id, cached)
    }
    return cached
  }
  function get(run, countText, clock) {
    const cached = prepare(run)
    if (!cached) return null
    if (!cached.stats || cached.countText !== countText ||
        (cached.stats.active && clock !== cached.clock)) {
      cached.stats = roundStats(cached.record, Date.now(), countText)
      cached.countText = countText
      cached.clock = clock
    }
    return cached.stats
  }
  return { sync, get, item: run => prepare(run)?.item, get history() { return history } }
}

// Only the session tab needs the full history. Yield between short batches
// on a cold cache, and abandon the job if the tab closes or history changes.
export function collectSession(index, history, countText, done) {
  if (history.summary && history.countText === countText) {
    done(history.summary)
    return
  }
  let timer
  const rows = []
  function step() {
    if (index.history !== history) return
    const deadline = performance.now() + 5
    while (rows.length < history.runs.length) {
      const stats = index.get(history.runs[rows.length], countText)
      if (!stats) return
      rows.push(stats)
      if (performance.now() >= deadline) {
        timer = setTimeout(step, 0)
        return
      }
    }
    history.summary = sessionStats(rows)
    history.countText = countText
    done(history.summary)
  }
  step()
  return () => clearTimeout(timer)
}
