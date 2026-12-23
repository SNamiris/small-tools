import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = dirname(fileURLToPath(import.meta.url))
const out = join(root, 'frontend')
const archive = join(process.env.LOCALAPPDATA, 'Programs', 't3code', 'resources', 'server.asar')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const chat = 'assets/ChatView-VAnpY6qP.js'
const owner = 'assets/ownerWindow-C16ireSR.js'
const expected = {
  [chat]: '4a36e95ab4e2130ce0a55445a0d559c6f62d2652a208271e0f01003ff017b669',
  'assets/PierreEntryIcon-CBgEP0BP.js': 'efade9b33e0d8c60c1b8dd7b74d8eb1a993db970c1d9081b885a4737df83e45a',
  [owner]: 'a93ba132454994fcf790c97264c20a5bb869f65d534e8d6b89cba8c4c80bfa95',
}

function patchOnce(text, match, replacement) {
  assert.equal(text.split(match).length, 2, 'Missing or ambiguous integration point: ' + match)
  return text.replace(match, () => replacement)
}

function integrate(text) {
  // In 0.1.17 the composer already tracks a (environment) and y (active thread).
  // ov subscribes to the full stream, unlike the quiet hook used by ChatView.
  const imports = [
    'import {ov as useSpeedThread} from "./PierreEntryIcon-CBgEP0BP.js";',
    'import {localSpeedChangedIndex,UO as speedQuery,Ga as speedRuntime,wj as speedMethods} from "./ownerWindow-C16ireSR.js";',
    'import {createMeter as makeLocalMeter} from "./local-speed/meter.js";',
    'import {createDshReader as makeDshReader} from "./local-speed/dsh.js";',
  ].join('\n')
  // Keep the footer's flexible, right-aligned controls host intact. Only this
  // instance of Zd sits beside send/voice. T3 also uses Zd in the resting UI.
  const controls = '(0,$.jsx)(`div`,{ref:Us,"data-chat-composer-controls":`footer`,'
    + '"data-chat-composer-footer-controls":`true`,className:Zl(`relative flex min-w-0 flex-1 items-center justify-end gap-0.5`),'
  assert(text.includes('oy.readFile({environmentId:a,input:{cwd:ge,relativePath:t.skill.path}})'))
  const meter = '(0,$.jsx)(LocalTokenSpeed,{environmentId:a,threadId:y,cwd:ge},JSON.stringify([a,y]))'
  const body = patchOnce(text, controls + 'children:Zd})',
    controls.replace('$.jsx', '$.jsxs') + 'children:[' + meter + ',Zd]})')
  // Use T3's environment query runtime without seeding its workspace file
  // cache with DSH metadata. Queries expire as soon as the reader detaches.
  return imports + '\n' + body + `
const localSpeedQueries = new Map()
const readLocalDsh = makeDshReader(async (method, environmentId, input, signal) => {
  if (!localSpeedQueries.has(method)) localSpeedQueries.set(method, speedQuery(speedRuntime, {
    label: 'local-speed:' + method, tag: speedMethods[method], staleTimeMs: 0, idleTtlMs: 0,
  }))
  const atom = localSpeedQueries.get(method)({environmentId, input})
  const result = await kc(tl, atom, {signal, refresh: true, reportFailure: false, reportDefect: false})
  return result._tag === 'Success' ? result.value : null
}, Dt)
const LocalTokenSpeed=makeLocalMeter(Z,useSpeedThread,la,localSpeedChangedIndex,readLocalDsh);
`
}

// T3 0.1.17 already records single-slot replacements in a private WeakMap
// (pz). Its consumers assume both slots exist, so keep appends separate.
function exposeChanges(source) {
  assert(source.includes('function pz(e,t){return fz.get(e)?.get(t)}'))
  const rows = patchOnce(source, '[...e,t]:hz(e,n,t)', 'localSpeedAppend(e,t):hz(e,n,t)')
  const items = patchOnce(rows, '[...e.turnItems,n]:hz(e.turnItems,o,n)',
    'localSpeedAppend(e.turnItems,n):hz(e.turnItems,o,n)')
  return items + `
var localSpeedParents;
function localSpeedAppend(before, item) {
  const next = [...before, item]
  localSpeedParents ??= new WeakMap()
  localSpeedParents.set(next, new WeakRef(before))
  return next
}
export function localSpeedChangedIndex(before, after) {
  if (before.length === after.length) return pz(before, after)
  if (localSpeedParents?.get(after)?.deref() === before) return before.length
}
`
}

// Read only the bundled web app, never Electron main/preload or local user data.
function bundledClient() {
  const fd = openSync(archive, 'r')
  try {
    function read(start, length) {
      const buf = Buffer.alloc(length)
      assert.equal(readSync(fd, buf, 0, length, start), length, 'Incomplete ASAR')
      return buf
    }
    const prefix = read(0, 16)
    const base = 8 + prefix.readUInt32LE(4)
    const tree = JSON.parse(read(16, prefix.readUInt32LE(12)))
    function unpack(file) {
      assert(file.offset !== undefined && !file.link && !file.unpacked)
      const bytes = read(base + Number(file.offset), file.size)
      assert.equal(hash(bytes), file.integrity.hash, 'Bundled file checksum mismatch')
      return bytes
    }
    const version = JSON.parse(unpack(tree.files['package.json'])).version
    assert.equal(version, '0.1.17', 'T3 changed. Check the frontend integration before rebuilding.')
    const result = new Map()
    function walk(folder, path = '') {
      for (const [key, entry] of Object.entries(folder.files)) {
        assert(!/[\\/:]/.test(key) && key !== '.' && key !== '..')
        if (entry.files) walk(entry, path + key + '/')
        else result.set(path + key, unpack(entry))
      }
    }
    walk(tree.files.apps.files.server.files.dist.files.client)
    for (const [file, digest] of Object.entries(expected)) {
      assert.equal(hash(result.get(file)), digest, 'Incompatible T3 client: ' + file)
    }
    console.log('Verified bundled T3', version, result.size, 'files')
    return result
  } finally {
    closeSync(fd)
  }
}

const files = bundledClient()
files.set(owner, Buffer.from(exposeChanges(files.get(owner).toString())))
files.set(chat, Buffer.from(integrate(files.get(chat).toString())))
const local = 'assets/local-speed/'
const components = ['meter.css', 'meter.js', 'speed.js', 'stats.js', 'round-index.js', 'dsh.js']
for (const filename of components) {
  files.set(local + filename, readFileSync(join(root, 'src', filename)))
}
// T3 serves all local builds at the same origin. Version our resources before
// Vite loads the first module so a reload cannot reuse an older meter.
const versioned = path => '/' + path + '?v=' + hash(files.get(path)).slice(0, 16)
// Module workers do not inherit the page's import map.
const zstd = join(root, 'node_modules', 'fzstd')
files.set(local + 'fzstd.js', readFileSync(join(zstd, 'esm/index.mjs')))
files.set(local + 'fzstd-LICENSE', readFileSync(join(zstd, 'LICENSE')))
for (const [filename, spec, dependency] of [
  ['dsh-log.js', 'fzstd', 'fzstd.js'],
  ['dsh-worker.js', './dsh-log.js', 'dsh-log.js'],
  ['dsh.js', './dsh-worker.js', 'dsh-worker.js'],
]) {
  const source = readFileSync(join(root, 'src', filename), 'utf8')
  files.set(local + filename, Buffer.from(patchOnce(source, "'" + spec + "'", "'" + versioned(local + dependency) + "'")))
}
const imports = Object.fromEntries([chat, owner, ...components.filter(f => f.endsWith('.js')).map(f => local + f)]
  .map(path => ['/' + path, versioned(path)]))
const head = [
  '<head>',
  '    <script type="importmap">' + JSON.stringify({ imports }) + '</script>',
  '    <link rel="stylesheet" href="' + versioned(local + 'meter.css') + '" />',
].join('\n')
files.set('index.html', Buffer.from(patchOnce(files.get('index.html').toString(), '<head>', head)))

// Only ship the selected encoding and its static ES module dependencies.
const pkg = join(root, 'node_modules', 'gpt-tokenizer')
function copyModule(path) {
  assert(!path.startsWith('..') && !posix.isAbsolute(path) && !path.includes('\\'))
  const name = local + 'tokenizer/' + path
  if (files.has(name)) return
  const data = readFileSync(join(pkg, 'esm', path))
  files.set(name, data)
  for (const match of data.toString().matchAll(/^import\s+(?:[^\n]*?\sfrom\s+)?["']([^"']+)["']/gm)) {
    assert(match[1].startsWith('.'), 'Unexpected external module: ' + match[1])
    copyModule(posix.join(posix.dirname(path), match[1]))
  }
}
copyModule('encoding/o200k_base.js')
files.set(local + 'tokenizer/LICENSE', readFileSync(join(pkg, 'LICENSE')))

// Never overwrite a hand-edited frontend. Publish index.html last for T3's watcher.
const manifest = join(root, 'build-manifest.json')
const prior = existsSync(manifest) ? JSON.parse(readFileSync(manifest)) : {}
const next = {}
const changes = []
for (const [file, data] of files) {
  const target = join(out, file)
  for (let path = target; path !== root; path = dirname(path)) {
    if (existsSync(path)) assert(!lstatSync(path).isSymbolicLink(), 'Unexpected link: ' + path)
  }
  next[file] = hash(data)
  if (existsSync(target)) {
    const current = hash(readFileSync(target))
    if (current === next[file]) continue
    assert.equal(current, prior[file], 'Locally modified file: ' + file)
  }
  if (file !== 'index.html') changes.push(file)
  else changes.push(null)
}
if (changes.length) {
  for (const name of [...changes.filter(Boolean), 'index.html']) {
    const target = join(out, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, files.get(name))
    assert.equal(hash(readFileSync(target)), next[name])
  }
  writeFileSync(manifest, JSON.stringify(next, null, 2) + '\n')
}
console.log('Custom frontend:', out, '(' + files.size + ' files, ' + changes.length + ' changed)')
