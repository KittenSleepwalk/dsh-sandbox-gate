import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

// 用一个极小的 React 运行时驱动设置页组件：验证真实 client.js 的注册、
// 草稿编辑、校验、configForms mutate 操作与只读/错误状态，不依赖浏览器。
let hooks = []
let hookIndex = 0
let pendingRender = false
let activeEffects = []
let component = null
let tree = null
let fetchCalls = 0

function useState(initial) {
  const i = hookIndex++
  if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial
  const setter = (value) => {
    const next = typeof value === 'function' ? value(hooks[i]) : value
    if (!Object.is(next, hooks[i])) {
      hooks[i] = next
      pendingRender = true
    }
  }
  return [hooks[i], setter]
}

function useRef(initial) {
  const i = hookIndex++
  if (!(i in hooks)) hooks[i] = { current: initial }
  return hooks[i]
}

function useEffect(fn, deps) {
  const i = hookIndex++
  const prev = hooks[i]
  const changed =
    !prev ||
    !deps ||
    deps.length !== prev.deps.length ||
    deps.some((d, j) => !Object.is(d, prev.deps[j]))
  if (changed) activeEffects.push({ i, fn, deps })
}

const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useState,
  useRef,
  useEffect
}

function render() {
  let guard = 0
  do {
    pendingRender = false
    hookIndex = 0
    activeEffects = []
    tree = component({})
    for (const effect of activeEffects) {
      const prev = hooks[effect.i]
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const cleanup = effect.fn()
      hooks[effect.i] = { deps: effect.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
  } while (pendingRender && guard++ < 30)
  if (guard >= 30) throw new Error('render did not settle')
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  if (node.children) walk(node.children, visit)
}

function textOf(node) {
  let out = ''
  walk(node, (item) => {
    if (item.type === undefined) return
    for (const child of item.children || []) if (typeof child === 'string' || typeof child === 'number') out += String(child)
  })
  return out
}

function find(predicate) {
  const hits = []
  walk(tree, (node) => {
    if (node.type && predicate(node)) hits.push(node)
  })
  return hits
}

async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
  if (pendingRender) render()
}

function setPath(target, path, value) {
  let cur = target
  for (let i = 0; i < path.length - 1; i++) {
    if (!cur[path[i]] || typeof cur[path[i]] !== 'object') cur[path[i]] = {}
    cur = cur[path[i]]
  }
  cur[path[path.length - 1]] = value
}

// ---------- 真实 bundle + 假宿主 ----------
const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
let loaded = null
vm.runInNewContext(code, {
  window: { __ModuleLoader__: { load(module) { loaded = module } } },
  fetch: (...args) => globalThis.fetch(...args)
})
assert.equal(loaded.id, '@kittensleepwalk/dsh-sandbox-gate')

const mutations = []
let namespaces = ['sandbox-gate']
const listeners = new Set()
let snapshot = {
  status: 'ready',
  writable: true,
  revision: 4,
  value: {
    sandboxRoot: 'C:/Sandbox',
    hostDshHome: '',
    hostProfileDir: '',
    baselineProfile: 'web',
    offlineStageDir: '',
    portBase: 19001,
    forbiddenPorts: [19000, 19001],
    coreVersion: null,
    stabilitySec: 60,
    restartCycles: 2,
    bootTimeoutSec: 90,
    bootSlowMs: 45000,
    maxRunsKept: 12,
    gpu: { enabled: true, utilMax: 40, memMaxPct: 65, samples: 3, intervalMs: 5000 },
    excludePlugins: []
  },
  base: {
    sandboxRoot: 'C:/Sandbox',
    hostDshHome: '',
    baselineProfile: 'web',
    portBase: 19001,
    forbiddenPorts: [19000],
    gpu: { enabled: true, utilMax: 40, memMaxPct: 65, samples: 3, intervalMs: 5000 },
    excludePlugins: []
  },
  user: {
    hostDshHome: 'D:/CustomHome',
    portBase: 19001
  }
}
const form = {
  getSnapshot() { return snapshot },
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  mutate(ops, revision) {
    mutations.push({ ops, revision })
    for (const op of ops) {
      if (op.op === 'set') setPath(snapshot.user, op.path, op.value)
      else {
        let cur = snapshot.user
        for (let i = 0; i < op.path.length - 1; i++) cur = cur && cur[op.path[i]]
        if (cur && typeof cur === 'object') delete cur[op.path[op.path.length - 1]]
      }
    }
    snapshot = { ...snapshot, revision: snapshot.revision + 1 }
    for (const fn of listeners) fn()
    return Promise.resolve(true)
  }
}
const describeMirror = {
  getSnapshot() { return { status: 'ready', view: { namespaces: namespaces.map((ns) => ({ ns })) } } },
  subscribe() { return () => {} },
  ensure() {}
}
const registrations = []
const ctx = {
  effect(fn) { const cleanup = fn(); return cleanup },
  locale: { register() { return () => {} } },
  configForms: {
    get(ns) { assert.equal(ns, 'sandbox-gate'); return form },
    describe() { return describeMirror }
  },
  slots: {
    inject(_name, fn) { fn() },
    register(options, view) {
      registrations.push({ options, view })
      if (options.name === 'settings.section') component = view
      return () => {}
    }
  }
}

globalThis.fetch = () => {
  fetchCalls++
  return Promise.resolve({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify({
      ok: true,
      config: {
        sandboxRoot: 'C:/Sandbox',
        hostDshHome: 'C:/Users/demo/.dsh',
        hostProfileDir: 'C:/Users/demo/.dsh/profiles/master',
        hostProfileName: 'master',
        baselineProfile: 'web',
        coreVersion: '0.4.0-rc.1'
      }
    }))
  })
}
globalThis.document = {
  head: { appendChild() {} },
  getElementById() { return null },
  createElement() { return { id: '', textContent: '', parentNode: null } }
}

const exports = loaded.factory((id) => {
  if (id !== 'react') throw new Error('unexpected require: ' + id)
  return fakeReact
})
assert.equal(Array.from(exports.inject).join(','), 'slots,locale,configForms')
exports.apply(ctx)
assert.ok(component, 'settings.section component registered')
assert.equal(registrations.filter((r) => r.options.name === 'settings.section').length, 1)
assert.equal(registrations.filter((r) => r.options.name === 'settings.section.icon').length, 1)
const iconRegistration = registrations.find((r) => r.options.name === 'settings.section.icon')
const iconTree = iconRegistration.view({})
assert.equal(iconTree.type, 'span')
assert.match(iconTree.children[0].props.style.WebkitMaskImage, /\/dsh-sandbox-gate\/settings\/ui-asset\?name=logo-sigil-line/)
assert.match(iconTree.children[1].props.style.WebkitMaskImage, /\/dsh-sandbox-gate\/settings\/ui-asset\?name=logo-sigil-flame/)
assert.equal(iconTree.children[1].props.style.backgroundColor, '#F47910')
const bundleRegistration = registrations.find((r) => r.options.name === 'plugins.bundle.settings')
assert.ok(bundleRegistration, 'plugins.bundle.settings component registered')
assert.equal(bundleRegistration.options.id, 'sandbox-gate-bundle-settings')
assert.equal(bundleRegistration.view, component, 'bundle 与旧设置页复用同一个组件')
assert.equal(bundleRegistration.view({ subject: { kind: 'bundle', pkg: { name: '@other/plugin' } } }), null, '其他包详情页不应渲染沙箱设置')
assert.equal(bundleRegistration.view({ subject: { kind: 'row', pkg: { name: '@kittensleepwalk/dsh-sandbox-gate' }, row: { id: 'x' } } }), null, '单行详情页不渲染整页设置')

render()
await flush()
assert.ok(find((n) => n.props.id === 'ksg-portBase').length === 1, 'port field rendered')
assert.ok(find((n) => n.props.id === 'ksg-hostDshHome').length === 1, 'override field rendered')
assert.ok(find((n) => n.props.id === 'ksg-gpu-utilMax').length === 1, 'nested gpu field rendered')
assert.ok(find((n) => n.props.id === 'ksg-forbiddenPorts').length === 1, 'array field rendered')
assert.ok(fetchCalls >= 1)

// 修改端口、清空已覆盖的主机 DSH_HOME、覆盖空端口列表、修改 GPU 嵌套字段。
find((n) => n.props.id === 'ksg-portBase')[0].props.onChange({ target: { value: '19051' } })
render()
find((n) => n.props.id === 'ksg-hostDshHome')[0].props.onChange({ target: { value: '' } })
render()
find((n) => n.props.id === 'ksg-forbiddenPorts')[0].props.onChange({ target: { value: '' } })
render()
find((n) => n.props.id === 'ksg-gpu-utilMax')[0].props.onChange({ target: { value: '55' } })
render()

const saveButton = find((n) => n.type === 'button' && textOf(n).includes('保存')).at(-1)
assert.ok(saveButton, 'save button present')
assert.ok(saveButton.props.onClick, 'save button clickable')
saveButton.props.onClick()
await flush()

assert.equal(mutations.length, 1)
assert.equal(mutations[0].revision, 4)
const savedOps = Array.from(mutations[0].ops).map((op) => JSON.parse(JSON.stringify(op))).sort((a, b) => JSON.stringify(a.path).localeCompare(JSON.stringify(b.path)))
assert.equal(JSON.stringify(savedOps), JSON.stringify([
  { op: 'set', path: ['forbiddenPorts'], value: [] },
  { op: 'set', path: ['gpu', 'utilMax'], value: 55 },
  { op: 'unset', path: ['hostDshHome'] },
  { op: 'set', path: ['portBase'], value: 19051 }
]))

// 校验失败：非法端口不能产生 mutate。
find((n) => n.props.id === 'ksg-portBase')[0].props.onChange({ target: { value: '80' } })
render()
const saveAgain = find((n) => n.type === 'button' && textOf(n).includes('保存')).at(-1)
saveAgain.props.onClick()
await flush()
assert.equal(mutations.length, 1, 'invalid port must not save')
assert.ok(find((n) => n.props.role === 'alert'), 'validation error rendered')

// 只读状态：不展示可编辑输入，也禁止保存。
snapshot = { ...snapshot, writable: false }
for (const fn of listeners) fn()
render()
const readonlyInputs = find((n) => n.type === 'input' && n.props.id && n.props.id.startsWith('ksg-'))
assert.ok(readonlyInputs.every((n) => n.props.disabled === true), 'read-only form disables inputs')

// 嵌入插件详情页时显示紧凑页头与徽记，但保留保存/放弃操作。
snapshot = { ...snapshot, writable: true }
for (const fn of listeners) fn()
const standaloneSection = component
component = (props) => standaloneSection({ ...props, subject: { kind: 'bundle', pkg: { name: '@kittensleepwalk/dsh-sandbox-gate' } } })
render()
await flush()
assert.equal(find((n) => n.type === 'h1').length, 0, 'embedded settings content must not repeat the plugin title')
assert.equal(find((n) => n.type === 'h2' && textOf(n) === '沙箱校验').length, 1, 'embedded settings shows a compact title')
assert.ok(find((n) => n.type === 'span' && n.props.role === 'img' && n.props['aria-label'] === '我的徽记').length === 1, 'embedded settings shows my emblem')
assert.ok(find((n) => n.type === 'img' && n.props.src === '/dsh-sandbox-gate/settings/ui-asset?name=emblem').length === 1, 'emblem uses the plugin ui-asset route')
assert.ok(find((n) => n.type === 'button' && textOf(n).includes('保存')).length > 0, 'embedded settings keeps its save action')
assert.ok(find((n) => n.type === 'button' && textOf(n).includes('放弃更改')).length > 0, 'embedded settings keeps discard action')

console.log('sandbox-gate client settings: PASS')
