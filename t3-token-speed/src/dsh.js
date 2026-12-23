import { timestamp } from './speed.js'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const valid = n => Number.isSafeInteger(n) && n >= 0

export function dshTarget(turn, attempt) {
  const ref = turn.nativeTurnRef
  if (attempt?.providerInstanceId !== 'acpRegistry_deepseekharness' || ref?.driver !== 'acpRegistry') return null
  const match = /^([^:]+):turn:([1-9]\d*)$/.exec(ref.nativeId)
  if (!match || !uuid.test(match[1]) || !valid(Number(match[2])) ||
      (attempt.nativeThreadId != null && attempt.nativeThreadId !== match[1])) return null
  const startedAt = timestamp(turn.startedAt), completedAt = timestamp(turn.completedAt)
  if (startedAt == null || completedAt == null || startedAt > completedAt) return null
  return { sessionId: match[1], turn: Number(match[2]), startedAt, completedAt }
}

// The projection's totals include earlier turns, and last.buckets describes
// just one model step. Only a closed, unseeded first turn can use totals.
export function singleTurn(record) {
  const { identity, rows } = record
  const boundary = rows?.turnBoundary, usage = rows?.tokenUsage
  const b = boundary?.val, last = usage?.val?.last, n = usage?.val?.totals
  if (identity?.formatVersion !== 4 || identity.isSeeded !== false || identity.inheritedEventCount !== 0 ||
      b?.lastTurn !== 1 || b.openTurnStartSeq !== null || b.lastStepBoundary?.kind !== 'end' ||
      !valid(boundary.seq) || boundary.seq !== usage?.seq || last?.turn !== 1 ||
      !valid(last.step) || !last.step || !n ||
      ![n.uncachedInputTokens, n.cacheReadTokens, n.cacheWriteTokens, n.outputTokens].every(valid)) return null
  const inputTokens = n.uncachedInputTokens + n.cacheReadTokens + n.cacheWriteTokens
  if (!valid(inputTokens + n.outputTokens) || !n.outputTokens) return null
  return { turn: 1, steps: last.step, usage: {
    inputTokens, outputTokens: n.outputTokens, cachedInputTokens: n.cacheReadTokens,
    cacheCreationTokens: n.cacheWriteTokens,
  } }
}

function readLog(url, sessionId, inheritedEventCount, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./dsh-worker.js', import.meta.url), { type: 'module' })
    function finish(rows) {
      worker.terminate()
      signal.removeEventListener('abort', abort)
      if (Array.isArray(rows)) resolve(rows)
      else reject(new Error('DSH history unavailable'))
    }
    const abort = () => finish(null)
    signal.addEventListener('abort', abort, { once: true })
    worker.onmessage = e => finish(e.data)
    worker.onerror = abort
    worker.postMessage({ url, sessionId, inheritedEventCount })
  })
}

// Use the desktop host's ordinary read-only RPCs, never a remote project's
// filesystem. Keep the raw projection and temporary download URL out of state.
export function createDshReader(query, connection) {
  return async ({ environmentId, threadId, cwd }, sessionId, signal, targets) => {
    if (!environmentId || !threadId || !uuid.test(sessionId) ||
        environmentId !== await globalThis.desktopBridge?.getHostEnvironmentId?.()) return []
    signal.throwIfAborted()
    const file = await query('projectsReadFile', environmentId, {
      cwd: cwd || '~', relativePath: '~/.dsh/storages/session_projcache/sessions/' + sessionId + '.json',
      allowMissing: true,
    }, signal)
    if (!file || file.exists === false || file.truncated || !file.contents) return []
    const { record } = JSON.parse(file.contents)
    const identity = record?.identity
    if (identity?.formatVersion !== 4 || !valid(identity.inheritedEventCount)) return []
    // The projection can still describe turn 1 just after turn 2 finishes.
    if (targets.every(target => target.turn === 1)) {
      const single = singleTurn(record)
      if (single) return [single]
    }

    // DSH v4 stores each workspace under a flattened directory name. Only
    // construct one fixed filename below .dsh, even for untrusted cwd strings.
    if (typeof identity.cwd !== 'string' || !identity.cwd) return []
    const folder = identity.cwd.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/-$/, '')
    const path = '~/.dsh/sessions/--' + folder + '--/' + sessionId + '/session.v4.jsonl.zstd'
    const base = new URL(connection(environmentId)?.httpBaseUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) ||
        !['https:', 'http:'].includes(base.protocol)) return []
    const asset = await query('assetsCreateUrl', environmentId, {
      resource: { _tag: 'media-file', threadId, path, disposition: 'attachment', hostOnly: true },
    }, signal)
    if (!asset?.relativeUrl) return []
    const url = new URL(asset.relativeUrl, base)
    if (url.origin !== base.origin || !url.pathname.startsWith('/api/assets/')) return []
    return readLog(url.href, sessionId, identity.inheritedEventCount, signal)
  }
}

function matchRow(rows, target) {
  const row = rows?.get(target.turn)
  if (!row) return
  // ACP synthesizes the ordinal. Check the actual wall-clock boundaries too
  // when reading multi-turn logs, especially after a resume or fork.
  if (row.startedAt == null) return row
  if (row.startedAt < target.completedAt && row.completedAt > target.startedAt &&
      Math.abs(row.startedAt - target.startedAt) <= 5000 &&
      Math.abs(row.completedAt - target.completedAt) <= 5000) return row
}

// One read per native session per pass. Retain numeric summaries for this
// composer only. A new turn or a previous miss causes a fresh lookup.
export async function resolveDsh(plans, cache, read, ref, signal) {
  const matches = new Map()
  const groups = Map.groupBy(plans.flatMap(p => p.targets), t => t.sessionId)
  for (const [id, targets] of groups) {
    signal.throwIfAborted()
    let rows = cache.get(id)
    if (!targets.every(t => matchRow(rows, t))) {
      try {
        const result = await read(ref, id, AbortSignal.any([signal, AbortSignal.timeout(10000)]), targets)
        signal.throwIfAborted()
        rows = new Map(result.map(row => [row.turn, row]))
        if (rows.size) cache.set(id, rows)
      } catch {
        signal.throwIfAborted()
      }
    }
    for (const target of targets) {
      const row = matchRow(rows, target)
      if (row) matches.set(target, row)
    }
  }
  return matches
}
