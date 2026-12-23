import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { chromium } from 'playwright-core'

const root = resolve(import.meta.dirname, '../frontend')
const chat = 'ChatView-VAnpY6qP.js'
// Intercept even worker fetches. The DSH reader only accepts a loopback host.
const base = 'http://127.0.0.1:38297'
const sessionId = '00000000-0000-4000-8000-000000000001'

function logFixture() {
  const records = [{ type: 'session', version: 4, id: sessionId }]
  for (const turn of [1, 2]) {
    const data = { turn, step: 1 }
    const usage = { inputTokens: 100, cacheReadTokens: 800, outputTokens: 100 * turn }
    records.push({ type: 'turn/start', time: turn * 10000, data }, { type: 'step/start', data },
      { type: 'assistant/message', data: { ...data, usage } }, { type: 'step/end', data },
      { type: 'turn/end', time: turn * 10000 + 5000, data: { ...data, reason: { kind: 'completed' } } })
  }
  return zstdCompressSync(records.map((row, i) => JSON.stringify({ ...row, seq: i - 1 })).join('\n'))
}
const browserPath = [
  process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => path && existsSync(path))

test('Bundled T3 composer supports local streaming, pause, completion and thread switch', async t => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1050, height: 480 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  // Use the installed React, active-run selector and ChatView import graph.
  // Replace only the live subscription for the in-memory fixture, never on disk.
  const html = readFileSync(join(root, 'index.html'), 'utf8')
  const preview = process.env.T3_TEST_SRC === '1'
  const importMap = html.match(/<script type="importmap">.*?<\/script>/)?.[0]
  const styles = html.match(/<link rel="stylesheet" href="\/assets\/local-speed\/meter\.css\?v=[a-f0-9]+" \/>/)?.[0]
  assert(importMap && styles)
  const versioned = new Set()
  const fixture = `<!doctype html><html class="dark"><head>
    ${importMap}
    <link rel="stylesheet" href="/assets/ownerWindow-BdcWbgDd.css">
    ${styles}</head><body>
    <div id="root"></div></body></html>`
  let downloads = 0
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== base) return route.abort()
    if (url.pathname === '/api/assets/test/session.v4.jsonl.zstd') {
      downloads++
      return route.fulfill({ contentType: 'application/octet-stream', body: logFixture() })
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: fixture })
    const file = join(root, decodeURIComponent(url.pathname))
    if (url.searchParams.has('v')) versioned.add(url.pathname.split('/').at(-1))
    if (preview && /^\/assets\/local-speed\/(meter\.css|(?:meter|stats|speed|round-index|dsh)\.js)$/.test(url.pathname)) {
      return route.fulfill({ path: join(root, '../src', url.pathname.split('/').at(-1)) })
    }
    if (!file.startsWith(root + sep) || !existsSync(file)) return route.abort()
    if (file.endsWith('ownerWindow-C16ireSR.js')) {
      return route.fulfill({ contentType: 'text/javascript', body:
        readFileSync(file, 'utf8') + '\nexport {gz as testPut, pz as testOriginalHint};' })
    }
    if (!file.endsWith(chat)) return route.fulfill({ path: file })
    let source = readFileSync(file, 'utf8')
    assert(source.includes('(0,$.jsx)(LocalTokenSpeed,{environmentId:a,threadId:y,cwd:ge}'))
    assert(source.includes('makeLocalMeter(Z,useSpeedThread,la,localSpeedChangedIndex,readLocalDsh)'))
    const probe = [
      'export {LocalTokenSpeed};',
      'const testRead = makeDshReader((...args) => globalThis.testQuery(...args), () => ({httpBaseUrl: location.origin}));',
      'export const TestMeter = makeLocalMeter(Z, ref => ref ? globalThis.states[ref.threadId] : null,la,localSpeedChangedIndex,testRead);',
    ].join('\n')
    await route.fulfill({ contentType: 'text/javascript', body: source + '\n' + probe })
  })
  await page.goto(base)
  const hints = await page.evaluate(async () => {
    const {testPut, testOriginalHint, localSpeedChangedIndex} = await import('/assets/ownerWindow-C16ireSR.js')
    const first = [{ id: 'before' }]
    const second = testPut(first, { id: 'before', value: 1 })
    const third = testPut(second, { id: 'new' })
    return [localSpeedChangedIndex(first, second), localSpeedChangedIndex(second, third),
      localSpeedChangedIndex(first, third), testOriginalHint(second, third)]
  })
  assert.deepEqual(hints, [0, 1, undefined, undefined])
  await page.evaluate(async chat => {
    const owner = await import('/assets/ownerWindow-C16ireSR.js')
    const h = owner.DH().createElement
    const root = owner.mR().createRoot(document.getElementById('root'))
    const { LocalTokenSpeed, TestMeter } = await import('/assets/' + chat)
    // Exercise the real hook on a draft without connecting to any backend.
    root.render(h(LocalTokenSpeed, { environmentId: 'fixture', threadId: null }))
    window.states = {}
    window.showSample = ({ id = 'one', tokens = 0, ms = 0, done = false, provider = false, tools = false }) => {
      const run = { id: 'r1', status: done ? 'completed' : 'running' }
      const item = { threadId: id, id: 'answer', runId: run.id, type: 'assistant_message',
        streaming: !done, status: run.status, text: ' hi'.repeat(tokens),
        startedAt: { epochMilliseconds: 1000 }, updatedAt: { epochMilliseconds: 1000 + ms } }
      const projection = { thread: { id }, runs: [run], turnItems: tokens ? [item] : [] }
      if (provider) {
        Object.assign(run, { startedAt: 500, completedAt: 5500, modelSelection: { model: 'GPT-6.3 Astra' } })
        const usage = { usageStatus: 'complete', usageScope: 'main_agent', outputTokens: 190, inputTokens: 25000,
          reasoningTokens: 73, cachedInputTokens: 20000, cacheCreationTokens: 50 }
        const attempt = { id: 'a', rootNodeId: 'n', runId: 'r1', providerThreadId: 'p' }
        const turn = { id: 't', runAttemptId: 'a', providerThreadId: 'p', nodeId: 'n', turnTokenUsage: usage, status: 'completed' }
        projection.runs.unshift({ ...run, id: 'old', startedAt: 0, completedAt: 1000 })
        projection.attempts = [attempt, { ...attempt, runId: 'old', id: 'a0' }]
        projection.providerTurns = [turn, { ...turn, id: 'oldTurn', runAttemptId: 'a0' }]
        projection.turnItems.unshift({ id: 'older', runId: 'old', type: 'assistant_message', status: 'completed',
          text: ' hi'.repeat(37), startedAt: 100, completedAt: 900 })
        projection.turnItems.push({ runId: 'r1', id: 'think', type: 'reasoning', startedAt: 680 })
        if (tools) {
          item.updatedAt = 2000
          projection.turnItems.push(
            { runId: 'r1', id: 'cmd', type: 'command_execution', startedAt: 2000, completedAt: 3500 },
            { runId: 'r1', id: 'ask', type: 'approval_request', startedAt: 2500, completedAt: 3000 },
            { ...item, id: 'answer2', startedAt: 4500, updatedAt: 5500, text: ' hi'.repeat(46) })
        }
      }
      window.states[id] = { projection }
      window.renderSample = () => root.render(h('div', { 'data-chat-composer-actions': 'right',
        className: 'relative flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2' },
        h('div', { 'data-chat-composer-controls': 'footer',
          className: 'relative flex min-w-0 flex-1 items-center justify-end gap-0.5' },
          h(TestMeter, { environmentId: 'fixture', threadId: id }),
          h('button', null, 'GPT · Ultra')),
        h('button', { style: { width: 32, height: 32 } }, '↑')))
      window.renderSample()
    }
  }, chat)
  const meter = page.locator('.t3-local-speed')
  const show = data => page.evaluate(data => window.showSample(data), data)
  const waitFor = (state, label) => page.locator('.t3-local-speed[data-speed="' + state + '"]')
    .filter({ hasText: label }).waitFor()
  const checkDetails = async (status, total) => {
    const lines = (await meter.getAttribute('title')).split('\n')
    const display = (await meter.locator('span').allTextContents()).join(' ')
    const speed = status + ' ' + display
    assert.deepEqual(lines.slice(0, 2), [speed, total])
    assert.equal(await meter.getAttribute('aria-label'), speed + '，' + total)
  }
  await waitFor('idle', '—')
  await show({})
  await waitFor('idle', '—')
  assert.match(await meter.getAttribute('title'), /^等待回复正文/)
  await show({ tokens: 1, ms: 80, done: true })
  await page.locator('.t3-local-speed[title^="正文不足 300 毫秒"]').waitFor()
  await show({ tokens: 100, ms: 1000 })
  await waitFor('live', '≈100.0')
  await show({ tokens: 299, ms: 2000 })
  await waitFor('live', '≈149.5')
  await checkDetails('实时解码速度', '正文已输出 299 tokens')
  // A direct child of a flex container has a blockified outer display type.
  assert.equal(await meter.evaluate(el => getComputedStyle(el).display), 'flex')
  const green = await meter.evaluate(el => getComputedStyle(el).color)
  for (const width of [980, 540, 360]) {
    await page.setViewportSize({ width, height: 480 })
    const rect = await meter.boundingBox()
    const button = await page.getByRole('button', { name: '↑', exact: true }).boundingBox()
    const model = await page.getByRole('button', { name: 'GPT · Ultra' }).boundingBox()
    assert(rect.width > 45 && rect.x >= 0 && rect.x + rect.width <= model.x)
    assert(model.x + model.width <= button.x && button.x + button.width <= width)
  }
  await page.setViewportSize({ width: 980, height: 480 })
  await waitFor('idle', '—')
  assert.match(await meter.getAttribute('title'), /^等待下一段正文\n正文已输出 299 tokens\n/)
  assert.doesNotMatch(await meter.getAttribute('title'), /tok\/s/)
  await show({ tokens: 320, ms: 3000, done: true })
  await waitFor('average', '≈106.7')
  await checkDetails('正文解码均速', '计速正文 320 tokens · 3.0s')
  assert.notEqual(await meter.evaluate(el => getComputedStyle(el).color), green)
  await show({ id: 'two' })
  await waitFor('idle', '—')
  await show({ id: 'two', tokens: 8, ms: 500 })
  await waitFor('live', '≈16.0')
  await show({ id: 'two', tokens: 114, ms: 3000, done: true })
  await waitFor('average', '≈38.0')
  await checkDetails('正文解码均速', '计速正文 114 tokens · 3.0s')
  await show({ id: 'two', tokens: 114, ms: 3000, done: true, provider: true })
  await waitFor('average', '≈39.0')
  await page.locator('[data-source="provider"]').waitFor()
  assert.match(await meter.getAttribute('title'), /^正文解码均速 ≈39.0 tok\/s\n计速正文 117 tokens · 3.0s\n首字延迟 ≈0.50s/)
  await show({ id: 'two', tokens: 114, ms: 3000, done: true, provider: true, tools: true })
  await waitFor('average', '≈80.0')
  await page.locator('[data-source="local"]').waitFor()
  assert.match(await meter.getAttribute('title'), /^正文解码均速 ≈80.0 tok\/s\n计速正文 160 tokens · 2.0s/)
  assert.equal(await meter.locator('small').innerText(), '首字 ≈0.50s')
  await meter.click()
  const panel = page.getByRole('dialog', { name: '生成统计' })
  const total = panel.getByText('25.19k tokens', { exact: true })
  await total.waitFor()
  assert.equal(await total.getAttribute('title'), '25,190 tokens')
  assert.equal(await panel.getByText('4.95k', { exact: true }).getAttribute('title'), '4,950 tokens')
  assert.equal(await panel.getByText('25k', { exact: true }).getAttribute('title'), '25,000 tokens')
  assert.equal(await panel.getByText('20k', { exact: true }).getAttribute('title'), '20,000 tokens')
  assert.match(await panel.innerText(), /80.0%/)
  assert.match(await panel.innerText(), /≈0.18s/)
  assert.match(await panel.innerText(), /≈0.50s/)
  assert.match(await panel.innerText(), /160 tokens \/ 2.0s/)
  if (process.env.T3_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.T3_TEST_SCREENSHOT })
  }
  await panel.getByRole('button', { name: '上一轮' }).click()
  await panel.getByText('≈146.3 tok/s', { exact: true }).waitFor()
  assert.match(await panel.innerText(), /上一轮用时/)
  await panel.getByRole('button', { name: '会话' }).click()
  await panel.getByText('≈98.9 tok/s', { exact: true }).waitFor()
  assert.equal(await panel.getByText('50.38k tokens').getAttribute('title'), '50,380 tokens')
  assert.match(await panel.innerText(), /计速 2 轮，完整用量 2 轮/)
  await page.setViewportSize({ width: 320, height: 390 })
  await page.waitForFunction(() => {
    const b = document.querySelector('.t3-stats-panel').getBoundingClientRect()
    return b.x >= 0 && b.y >= 0 && b.right <= innerWidth && b.bottom <= innerHeight
  })
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  await meter.focus()
  await page.keyboard.press('Enter')
  await total.waitFor()
  await panel.getByRole('button', { name: '关闭统计' }).click()
  await panel.waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    document.documentElement.classList.add('dark')
    const p = window.states.two.projection
    window.states.two = { projection: { ...p,
      providerTurns: p.providerTurns.map(t => t.id !== 'oldTurn' ? t :
        { ...t, turnTokenUsage: { usageStatus: 'unavailable' } }),
      turnItems: p.turnItems.map(t => t.id !== 'older' ? t : { ...t, startedAt: 0, completedAt: 1000 }),
    } }
    window.renderSample()
  })
  await page.setViewportSize({ width: 780, height: 550 })
  await meter.click()
  await panel.getByRole('button', { name: '上一轮' }).click()
  await panel.getByText('≈37.0 tok/s', { exact: true }).waitFor()
  await panel.getByRole('button', { name: '会话' }).click()
  await panel.getByText('≈65.7 tok/s', { exact: true }).waitFor()
  assert.match(await panel.innerText(), /计速 2 轮，完整用量 1 轮/)
  if (process.env.T3_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.T3_TEST_SCREENSHOT.replace('.png', '-dark.png') })
  }
  if (!preview) assert.deepEqual(versioned, new Set([chat, 'ownerWindow-C16ireSR.js', 'meter.css',
    'meter.js', 'speed.js', 'stats.js', 'round-index.js', 'dsh.js']))
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  await page.evaluate(id => {
    window.desktopBridge = { getHostEnvironmentId: async () => 'fixture' }
    window.reads = 0
    window.testQuery = async method => {
      if (method === 'assetsCreateUrl') return { relativeUrl: '/api/assets/test/session.v4.jsonl.zstd' }
      window.reads++
      return { contents: JSON.stringify({ record: {
        identity: { formatVersion: 4, cwd: 'C:/test', isSeeded: false, inheritedEventCount: 0 },
        rows: { turnBoundary: { val: { lastTurn: 2 } } },
      } }) }
    }
    const p = window.states.two.projection
    window.states.two = { projection: { ...p,
      runs: p.runs.map((r, i) => ({ ...r, startedAt: (i + 1) * 10000, completedAt: (i + 1) * 10000 + 5000 })),
      attempts: p.attempts.map(a => ({ ...a, providerInstanceId: 'acpRegistry_deepseekharness', nativeThreadId: id })),
      providerTurns: p.providerTurns.map((t, i) => ({ ...t, startedAt: (2 - i) * 10000, completedAt: (2 - i) * 10000 + 5000,
        nativeTurnRef: { driver: 'acpRegistry', nativeId: id + ':turn:' + (2 - i) },
        turnTokenUsage: { usageScope: 'main_agent', usageStatus: 'unavailable' } })),
      turnItems: p.turnItems.filter(t => t.type === 'assistant_message' && t.id !== 'answer2')
        .map(t => ({ ...t, startedAt: t.id === 'older' ? 14999 : 24999, completedAt: t.id === 'older' ? 15000 : 25000 })),
    } }
    window.renderSample()
  }, sessionId)
  await page.locator('.t3-local-speed[title^="正文不足 300 毫秒"]').waitFor()
  assert.equal(await page.evaluate(() => window.reads), 0)
  await meter.click()
  await panel.getByText('1.1k tokens', { exact: true }).waitFor()
  assert.match(await panel.innerText(), /正文不足 300 毫秒/)
  assert.match(await panel.innerText(), /DSH 本地记录补齐了 1 次模型调用/)
  await panel.getByRole('button', { name: '上一轮' }).click()
  await panel.getByText('1k tokens', { exact: true }).waitFor()
  await panel.getByRole('button', { name: '会话' }).click()
  await panel.getByText('2.1k tokens', { exact: true }).waitFor()
  assert.match(await panel.innerText(), /计速 0 轮，完整用量 2 轮/)
  assert.equal(await page.evaluate(() => window.reads), 1)
  assert.equal(downloads, 1)
  assert.deepEqual(errors, [])
})
