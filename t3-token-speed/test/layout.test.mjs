import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'

const root = resolve(import.meta.dirname, '../frontend')
const chat = 'ChatView-VAnpY6qP.js'
const base = 'https://offline.test'

// Reuse the actual built footer up to the voice/send group, including T3's
// width observer. Provide fixture data and avoid mounting a connected chat.
function footerFixture(source) {
  const start = source.indexOf('(0,$.jsxs)(`div`,{"data-chat-composer-actions":`right`')
  const end = source.indexOf('(0,$.jsxs)(dD,{compact:Wa,', start)
  assert(start >= 0 && end > start)
  return source + `
    const TestMeter = makeLocalMeter(Z, () => globalThis.sample, la);
    export function Footer({Zd, buttons, Wa}) {
      const {attachControls: Us} = Uk(null, true);
      const a = "test", y = "thread", ge = "fixture", LocalTokenSpeed = TestMeter;
      return ${source.slice(start, end)}buttons]});
    }
    export { Hk as measure };
  `
}

test('T3 footer keeps the meter directly left of the model picker across resizes', async t => {
  const executablePath = [
    process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(path => path && existsSync(path))
  const browser = await chromium.launch({ executablePath, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const html = `<!doctype html><link rel="stylesheet" href="/assets/ownerWindow-BdcWbgDd.css">
    <link rel="stylesheet" href="/assets/local-speed/meter.css"><div id="root" class="flex min-w-0"></div>`
  const body = footerFixture(readFileSync(join(root, 'assets', chat), 'utf8'))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== base) return route.abort()
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html })
    const file = join(root, decodeURIComponent(url.pathname))
    if (!file.startsWith(root + sep) || !existsSync(file)) return route.abort()
    if (file.endsWith(chat)) return route.fulfill({ contentType: 'text/javascript', body })
    return route.fulfill({ path: file })
  })
  await page.goto(base)
  await page.evaluate(async chat => {
    const owner = await import('/assets/ownerWindow-C16ireSR.js')
    const { n: Picker } = await import('/assets/ProviderModelPicker-0X4E_b08.js')
    const { Footer, measure } = await import('/assets/' + chat)
    const h = owner.DH().createElement
    const root = owner.mR().createRoot(document.getElementById('root'))
    window.sample = { projection: {
      thread: { id: 'thread' },
      runs: [{ id: 'r', status: 'completed', startedAt: 500, completedAt: 3000 }],
      turnItems: [{ runId: 'r', id: 'a', type: 'assistant_message', status: 'completed',
        startedAt: 1000, completedAt: 3000, text: ' hi'.repeat(240) }],
    } }
    window.measure = measure
    const Zd = h(Picker, { environmentId: null, activeInstanceId: 'test', isComposerOwned: true,
      model: 'GPT · Ultra · Long model name', instanceEntries: [], modelOptionsByInstance: new Map(),
      triggerClassName: 'min-w-13' })
    const buttons = h('div', { className: 'flex shrink-0 gap-2' },
      h('button', { className: 'size-8' }, 'Mic'), h('button', { className: 'size-8' }, 'Send'))
    // owner.dt provides T3's translation context for the real picker.
    const render = () => root.render(h(owner.dt, null, h(Footer, { Zd, buttons, Wa: innerWidth < 620 })))
    window.addEventListener('resize', render)
    render()
  }, chat)
  const meter = page.locator('.t3-local-speed[data-speed="average"]')
  const model = page.locator('[data-chat-provider-model-picker]')
  const latency = meter.locator('small')
  const panel = page.locator('.t3-stats-panel')
  await meter.waitFor()
  for (const width of [1000, 320, 1000]) {
    await page.setViewportSize({ width, height: 500 })
    await latency.waitFor({ state: width < 620 ? 'hidden' : 'visible' })
    const [speed, picker, mic, send] = await Promise.all([meter, model,
      page.getByRole('button', { name: 'Mic' }), page.getByRole('button', { name: 'Send' })]
      .map(button => button.boundingBox()))
    const gap = picker.x - speed.x - speed.width
    assert(speed.x >= 0 && speed.width > 45 && gap >= 0 && gap <= 8)
    assert(picker.width >= 50 && picker.x + picker.width <= mic.x && mic.x + mic.width <= send.x)
    assert(send.x + send.width <= width)
    const min = await meter.evaluate(el => window.measure(el.parentElement).minimumFixedWidth)
    assert(min >= speed.width + 50, 'T3 needs to reserve the meter width when collapsing other controls')
    await meter.click()
    await panel.waitFor()
    await model.click()
    await panel.waitFor({ state: 'hidden' })
    await page.locator('[data-chat-provider-model-picker][aria-expanded="true"]').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('[data-chat-provider-model-picker][aria-expanded="false"]').waitFor()
  }
  assert.deepEqual(errors, [])
})
