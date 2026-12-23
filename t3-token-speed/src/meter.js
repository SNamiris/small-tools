import { currentRun, MIN_SPAN, SpeedSampler, timestamp } from './speed.js'
import { createRoundIndex, collectSession } from './round-index.js'
import { withDshUsage } from './stats.js'
import { resolveDsh } from './dsh.js'

const gauge = 'M2.8 18a10 10 0 1 1 18.4 0M12 14l5-6M3 18h18'
const number = new Intl.NumberFormat('zh-CN')
const units = [[1_000, 'k'], [1_000_000, 'm'], [1_000_000_000, 'b']]
export function count(n) {
  if (n == null) return '—'
  if (n < 1000) return String(n)
  for (const [scale, suffix] of units) {
    // Round integer counts in hundredths, promoting 1000k to 1m, etc.
    const value = Math.round(n / (scale / 100)) / 100
    if (value < 1000 || suffix === 'b') return value + suffix
  }
}
const seconds = ms => ms == null ? '—' : (ms / 1000).toFixed(ms < 1000 ? 2 : 1) + 's'
const approx = ms => ms == null ? '—' : '≈' + seconds(ms)
const rateLabel = n => n == null ? '—' : n > 0 && n < 0.05 ? '<0.1' : n.toFixed(1)
function duration(ms) {
  if (ms == null || ms < 60000) return seconds(ms)
  const s = Math.round(ms / 1000)
  return Math.floor(s / 60) + '分' + s % 60 + '秒'
}
function hitRate(u) {
  if (!u?.inputTokens || u.cachedInputTokens == null) return '—'
  const ratio = u.cachedInputTokens / u.inputTokens
  return ratio < 1 && ratio >= 0.9995 ? '>99.9%' : (100 * ratio).toFixed(1) + '%'
}

const reasons = {
  missing: '缺少正文起止时间', invalid: '正文时间戳异常',
  short: '正文不足 ' + MIN_SPAN + ' 毫秒', overlap: '正文与工具或等待重叠',
  parallel: '多段正文时间重叠', unfinished: '正文未完整结束',
  loading: '正在加载分词器', tokenizer: '本地分词器未能加载或计数',
  warming: '正在采集正文样本', noGrowth: '未检测到新增 token',
}

function pendingLabel(round) {
  if (round?.active && round.pending) return round.pending === 'wait' ? '等待审批或输入' : '正在执行工具'
}

function speedStatus(round, reading) {
  if (round?.decode) return '正文解码均速'
  if (reading?.error) return reasons.tokenizer
  if (reading?.paused) return pendingLabel(round) ?? '等待下一段正文'
  if (reading?.rate != null) {
    if (reading.live) return '实时解码速度'
    return reading.partial ? '已观测片段解码速度' : '单段解码均速'
  }
  if (pendingLabel(round)) return pendingLabel(round)
  const issue = reading?.reason ?? Object.keys(round?.skipped ?? {})[0]
  if (issue) return reasons[issue]
  return round && !round.active ? '本轮没有可计时的正文' : '等待回复正文'
}

function sampleNotes(stats) {
  const lines = []
  const entries = Object.entries(stats?.skipped ?? {}).filter(([key]) => key !== 'loading')
  if (entries.length && (stats.decode || entries.length > 1)) {
    lines.push('已跳过 ' + entries.map(([key, n]) => n + ' 段（' + reasons[key] + '）').join('、') + '。')
  }
  if (stats?.incompleteCount) lines.push(stats.incompleteCount + ' 条工具或等待记录计时不全，仅统计已知区间。')
  return lines
}

export function displaySpeed(round, reading) {
  const decode = round?.decode
  const native = decode?.source === 'provider'
  const rate = decode ? round.rate : reading?.rate
  const live = !decode && reading?.live && rate != null
  const label = (rate != null ? '≈' : '') + rateLabel(rate)
  const status = speedStatus(round, reading)
  const lines = [rate == null ? status : status + ' ' + label + ' tok/s']
  if (decode) lines.push('计速正文 ' + count(decode.tokens) + ' tokens · ' + duration(decode.ms))
  else if (reading?.tokens != null) {
    lines.push((reading.live ? '正文已输出 ' : '正文总量 ') + count(reading.tokens) + ' tokens')
  }
  if (round?.textMs != null) lines.push('首字延迟 ' + approx(round.textMs))
  if (rate != null && !live && pendingLabel(round)) lines.push(pendingLabel(round))
  const explanation = (native ? '采用上报输出扣除已知推理量。' : '按本地 o200k_base 分词。') +
    '仅按正文输出区间估速，排除工具和段间等待。'
  return {
    native, label, live, status, rate, aria: lines.join('，'),
    title: [...lines, ...sampleNotes(round), explanation, '点击查看用时和用量'].join('\n'),
  }
}

export function createMeter(React, useThread, getActiveRun, changedIndex, readDsh) {
  const { createElement: h, useEffect, useLayoutEffect, useMemo, useRef, useState } = React
  // Cache only a count keyed by each immutable completed message. Opening the
  // session pane again doesn't require tokenizing the entire history again.
  const totals = new WeakMap()
  function useTokenizer(needed) {
    const [encoder, setEncoder] = useState(null)
    useEffect(() => {
      if (!needed || encoder) return
      let cancelled = false
      import('./tokenizer/encoding/o200k_base.js').then(api => {
        if (cancelled) return
        const options = { disallowedSpecial: new Set() }
        setEncoder({
          create: () => api.createIncrementalCounter(options),
          count(item) {
            if (totals.has(item)) return totals.get(item)
            try {
              const tokens = api.countTokens(item.text, options)
              totals.set(item, tokens)
              return tokens
            } catch { return NaN }
          },
        })
      }, () => { if (!cancelled) setEncoder({ error: true, count: () => NaN }) })
      return () => { cancelled = true }
    }, [needed, encoder])
    return encoder
  }

  function useReading(item, round, encoder) {
    const [reading, setReading] = useState(null)
    const sampler = useRef(null)
    const start = timestamp(item?.startedAt)
    const end = timestamp(item?.completedAt) ?? timestamp(item?.updatedAt)
    const resumeAt = round?.pauses?.findLast(([a, b]) => (end == null || a < end) &&
      (start == null || b > start))?.[1]
    useEffect(() => {
      if (!item || !encoder) {
        sampler.current = null
        return
      }
      try {
        if (sampler.current?.id !== item.id) {
          sampler.current = { id: item.id, meter: new SpeedSampler(encoder.create()) }
        }
        const value = { ...sampler.current.meter.read(item, Date.now(), resumeAt), id: item.id }
        setReading(value)
        if (value.live) {
          const timer = setTimeout(() => setReading({ ...value, rate: null, paused: true }), 4000)
          return () => clearTimeout(timer)
        }
        sampler.current = null
      } catch {
        setReading({ id: item.id, error: true })
      }
    }, [item, resumeAt, encoder])
    if (!item) return null
    if (encoder?.error) return { error: true }
    if (!encoder) return { reason: 'loading' }
    return reading?.id === item.id ? reading : null
  }

  function row(label, value, note) {
    return h('div', { className: 't3-stat-row', title: note },
      h('dt', null, label), h('dd', null, value))
  }

  function tokenValue(n, suffix = '', prefix = '') {
    const label = prefix + count(n) + suffix
    if (n == null || n < 1000) return label
    return h('span', { title: prefix + number.format(n) + ' tokens' }, label)
  }

  function Timing({ stats, view }) {
    const session = view === 'session'
    const { elapsed, toolMs, waitMs, incomplete } = stats
    const modelMs = elapsed == null || incomplete ? null : Math.max(0, elapsed - toolMs - waitMs)
    const average = session ? '平均' : ''
    return h('section', { className: 't3-stat-section' },
      h('div', { className: 't3-stat-heading' },
        h('strong', null, session ? '累计用时' : view === 'previous' ? '上一轮用时' : '本轮用时'),
        h('strong', { title: stats.wallRate == null ? undefined :
          '含工具和等待的整轮均速 ' + rateLabel(stats.wallRate) + ' tok/s' }, duration(elapsed))),
      modelMs != null && elapsed > 0 && h('div', { className: 't3-stat-bar', 'aria-hidden': true },
        h('i', { style: { flexGrow: modelMs } }), h('i', { style: { flexGrow: toolMs } }),
        h('i', { style: { flexGrow: waitMs } })),
      h('dl', { className: 't3-stat-times' },
        row('模型估时', modelMs != null ? '≈' + duration(modelMs) : '—', '总用时扣除工具与交互等待，包含网络等开销'),
        row('工具 ' + stats.toolCount + ' 次', incomplete && !toolMs ? '—' : duration(toolMs), '并行工具按实际重叠区间合并'),
        row('交互等待', incomplete && !waitMs ? '—' : duration(waitMs), '等待审批或补充信息的时间')),
      h('dl', { className: 't3-stat-pairs' },
        row(average + '首响应', approx(stats.firstMs), '从本轮启动到首次正文、思考或工具事件'),
        row(average + '首字', approx(stats.textMs), '从本轮启动到首条正文开始，按事件时间估算')))
  }

  function Usage({ usage }) {
    const u = usage
    const uncached = u.inputTokens - u.cachedInputTokens - u.cacheCreationTokens
    return h('section', { className: 't3-stat-section' },
      h('div', { className: 't3-stat-heading' }, h('strong', null, '主代理用量'),
        h('strong', null, tokenValue(u.inputTokens + u.outputTokens, ' tokens'))),
      h('dl', { className: 't3-stat-pairs' },
        row('输入', tokenValue(u.inputTokens), '输入已包含缓存部分'),
        row('输出', tokenValue(u.outputTokens), '输出已包含上报的推理用量'),
        row('缓存读取', tokenValue(u.cachedInputTokens)), row('命中率', hitRate(u), '缓存读取 ÷ 输入总量'),
        row('缓存写入', tokenValue(u.cacheCreationTokens)), row('其中推理', tokenValue(u.reasoningTokens)),
        uncached >= 0 && row('未缓存输入', tokenValue(uncached), '输入合计扣除缓存读取和写入')))
  }

  function Body({ stats, view, reading, display }) {
    const session = view === 'session'
    if (!stats) return h('p', { className: 't3-stat-note' },
      session ? (stats === undefined ? '正在汇总已载入的轮次…' : '尚无已完成的轮次。') : '发送消息后开始统计。')
    const decode = stats.decode
    const caption = session ? stats.rounds + ' 轮 · ' + stats.segments + ' 个调用段' :
      [stats.model, stats.segments ? stats.segments + ' 个调用段' : null].filter(Boolean).join(' · ')
    const speed = decode ? '≈' + rateLabel(stats.rate) : display?.label ?? '—'
    const speedName = session && decode ? '会话解码均速' : display?.status ?? speedStatus(stats)
    const notes = sampleNotes(stats)
    if (pendingLabel(stats) && display?.rate != null && !display.live) {
      notes.push(pendingLabel(stats) + '，保留上一段正文的速度。')
    }
    if (session) notes.push('已载入 ' + stats.rounds + ' 轮，计速 ' + stats.speedSamples +
      ' 轮，完整用量 ' + stats.covered + ' 轮。')
    if (stats.dshLoading) notes.push('正在读取本机 DSH 用量…')
    if (stats.dshSteps) notes.push('DSH 本地记录补齐了 ' + stats.dshSteps + ' 次模型调用的用量。')
    if (stats.dshMissing) notes.push((session ? stats.dshMissing + ' 轮' : '本轮') + '缺少可核对的 DSH 用量。')
    if (decode) notes.push(decode.source === 'provider' ? '上报输出已扣除已知推理量。' :
      decode.source === 'mixed' ? '合并上报和本地分词样本。' : '计速正文按本地分词估算。')
    notes.push('仅按正文输出区间估速，跳过工具和等待。完整用量另计。')
    return h(React.Fragment, null,
      h('div', { className: 't3-stat-caption', title: caption }, caption),
      h('dl', { className: 't3-stat-summary' },
        row(speedName, speed === '—' ? speed : speed + ' tok/s'),
        decode ? row('计速正文 · ' + decode.samples + ' 段',
          tokenValue(decode.tokens, ' tokens / ' + duration(decode.ms))) :
          reading?.tokens != null && row('最近一条正文', tokenValue(reading.tokens, ' tokens', '≈'))),
      h(Timing, { stats, view }),
      stats.usage && h(Usage, { usage: stats.usage }),
      h('p', { className: 't3-stat-note' }, notes.join('')))
  }

  // The native popover stays above T3's clipped composer and handles Escape
  // and outside clicks without document-wide keyboard or pointer handlers.
  function usePlacement(button, panel, open) {
    useLayoutEffect(() => {
      const trigger = button.current
      const parent = trigger.closest('[data-chat-composer-actions]') ?? trigger.parentElement
      const resize = () => {
        trigger.dataset.narrow = String(parent.clientWidth < 580)
      }
      resize()
      const observer = new ResizeObserver(resize)
      observer.observe(parent)
      return () => observer.disconnect()
    }, [])
    useLayoutEffect(() => {
      if (!open) return
      const el = panel.current
      const win = el.ownerDocument.defaultView
      function place() {
        const rect = button.current.getBoundingClientRect()
        const space = rect.top >= win.innerHeight / 2 ? rect.top : win.innerHeight - rect.bottom
        el.style.maxHeight = Math.max(80, space - 20) + 'px'
        el.style.left = Math.max(10, Math.min(rect.right - el.offsetWidth,
          win.innerWidth - el.offsetWidth - 10)) + 'px'
        el.style.top = (rect.top >= win.innerHeight / 2 ? rect.top - el.offsetHeight - 8 : rect.bottom + 8) + 'px'
        el.style.visibility = 'visible'
      }
      place()
      const observer = new ResizeObserver(place)
      observer.observe(el)
      observer.observe(button.current.parentElement)
      win.addEventListener('resize', place)
      return () => {
        observer.disconnect()
        win.removeEventListener('resize', place)
        el.style.visibility = 'hidden'
      }
    }, [open])
  }

  function useSession(index, history, countText, enabled) {
    const [result, setResult] = useState(null)
    useEffect(() => {
      if (!enabled || !history?.runs.length || !countText) return
      return collectSession(index, history, countText, stats => setResult({ history, countText, stats }))
    }, [index, history, countText, enabled])
    if (!history?.runs.length) return null
    if (result?.history === history && result.countText === countText) return result.stats
  }

  function useDsh(stats, ref, cwd) {
    const cache = useMemo(() => new Map(), [ref])
    const [result, setResult] = useState(null)
    const plans = readDsh && ref && stats?.dsh?.length ? stats.dsh : null
    useEffect(() => {
      if (!plans) return
      const controller = new AbortController()
      const { signal } = controller
      resolveDsh(plans, cache, readDsh, { ...ref, cwd }, signal).then(matches => {
        if (!signal.aborted) setResult({ plans, matches })
      }, () => {
        if (!signal.aborted) setResult({ plans, matches: new Map() })
      })
      return () => controller.abort()
    }, [plans, cache, ref, cwd])
    return useMemo(() => {
      if (!plans) return stats
      return result?.plans === plans ? withDshUsage(stats, result.matches) : { ...stats, dshLoading: true }
    }, [stats, plans, result])
  }

  return function TokenSpeed({ environmentId, threadId, cwd }) {
    const ref = useMemo(() => threadId ? { environmentId, threadId } : null, [environmentId, threadId])
    const projection = useThread(ref)?.projection
    const index = useMemo(() => createRoundIndex(changedIndex), [ref])
    const active = useMemo(() => projection && getActiveRun(projection), [projection?.runs])
    const run = useMemo(() => currentRun(projection, active), [projection?.runs, active])
    const history = projection && index.sync(projection, active)
    const item = index.item(run)
    const button = useRef(null), panel = useRef(null)
    const id = React.useId()
    const [open, setOpen] = useState(false)
    const [view, setView] = useState('current')
    const [clock, tick] = useState(0)
    useLayoutEffect(() => {
      const el = panel.current
      // toggle events can coalesce if Escape and Enter occur in the same frame.
      function before(event) {
        setOpen(event.newState === 'open')
        if (event.newState === 'open') tick(n => n + 1)
        if (event.newState === 'closed') setView('current')
      }
      el.addEventListener('beforetoggle', before)
      return () => el.removeEventListener('beforetoggle', before)
    }, [])
    usePlacement(button, panel, open)
    const encoder = useTokenizer(!!item || open)
    const round = index.get(run, encoder?.count, clock)
    // Don't reintroduce a rejected interval via the live sampler once settled.
    const reading = useReading(round?.status === 'completed' ? null : item, round, encoder)
    const waiting = round?.active && round.textMs == null && round.elapsed != null
    const ticking = waiting || (open && round?.active)
    useEffect(() => {
      if (!ticking) return
      const timer = setInterval(() => tick(n => n + 1), 1000)
      return () => clearInterval(timer)
    }, [ticking])
    const display = displaySpeed(round, reading)
    const latency = waiting ? '等首字 ' + duration(round.elapsed) :
      round?.textMs != null ? '首字 ' + approx(round.textMs) : null
    const previous = open && history?.runs.findLast(s => s.id !== run?.id)
    const activeView = view === 'previous' && !previous ? 'current' : view
    const session = useSession(index, history, encoder?.count, open && activeView === 'session')
    const selected = activeView === 'session' ? session : activeView === 'previous'
      ? index.get(previous, encoder?.count) : round
    const stats = useDsh(open ? selected : null, ref, cwd)
    function selector(key, label) {
      return h('button', { type: 'button', 'aria-pressed': activeView === key, onClick: () => setView(key) }, label)
    }
    return h(React.Fragment, null,
      h('button', {
        type: 'button', ref: button, popoverTarget: id, 'aria-haspopup': 'dialog', 'aria-expanded': open,
        'data-resting-controls-separator': 'true',
        className: 't3-local-speed text-muted-foreground',
        'data-speed': display.live ? 'live' : display.rate != null ? 'average' : 'idle',
        'data-source': display.native ? 'provider' : 'local',
        title: display.title, 'aria-label': display.aria, dir: 'ltr',
      },
      latency && h('small', { className: 't3-speed-latency' }, latency),
      h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true },
        h('path', { d: gauge }), h('circle', { cx: 12, cy: 14, r: 1, fill: 'currentColor' })),
      h('span', null, display.label), h('span', { className: 't3-speed-unit' }, 'tok/s')),
      h('div', {
        id, ref: panel, popover: 'auto', className: 't3-stats-panel', role: 'dialog',
        'aria-label': '生成统计',
      }, open && h(React.Fragment, null,
        h('div', { className: 't3-stat-toolbar' },
          h('div', { role: 'group', 'aria-label': '统计范围' },
            selector('current', '本轮'), previous && selector('previous', '上一轮'), selector('session', '会话')),
          h('button', { type: 'button', 'aria-label': '关闭统计', onClick: () => panel.current.hidePopover() }, '×')),
        h(Body, { stats, view: activeView, reading: activeView === 'current' ? reading : null,
          display: activeView === 'current' ? display : null }))))
  }
}
