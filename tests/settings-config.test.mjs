import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Config, loadConfig, readConfigInput } from '../lib/config.js'
import { apply } from '../lib/index.js'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-gate-config-'))
const sandboxRoot = path.join(temp, 'sandbox')

// 1. Config 里的所有可编辑字段必须是 volatile；宿主才会把它们暴露给 configForms。
const resolved = Config({})
for (const key of ['sandboxRoot', 'hostDshHome', 'hostProfileDir', 'baselineProfile', 'offlineStageDir', 'portBase', 'forbiddenPorts', 'stabilitySec', 'restartCycles', 'bootTimeoutSec', 'bootSlowMs', 'maxRunsKept', 'excludePlugins']) {
  assert.equal(typeof resolved[key]?.get, 'function', `${key} must be a volatile field`)
}
for (const key of ['enabled', 'utilMax', 'memMaxPct', 'samples', 'intervalMs']) {
  assert.equal(typeof resolved.gpu?.[key]?.get, 'function', `gpu.${key} must be a volatile field`)
}
assert.equal(resolved.sandboxRoot.get(), Config({}).sandboxRoot.get())
const plain = readConfigInput({
  ...resolved,
  portBase: 21001,
  gpu: {
    ...resolved.gpu,
    utilMax: 55
  }
})
assert.equal(plain.portBase, 21001)
assert.equal(plain.gpu.utilMax, 55)
assert.ok(Array.isArray(plain.forbiddenPorts))

// 2. 端口覆盖规则：portBase 落入保留端口时寻找可用端口；保留列表非法值被过滤。
const avoid = loadConfig({ sandboxRoot, portBase: 19000, forbiddenPorts: [19000, 19001, 'bad', 70000] })
assert.equal(avoid.portBase, 19002)
assert.deepEqual(avoid.forbiddenPorts, [19000, 19001])
const keep = loadConfig({ sandboxRoot, portBase: 19000, forbiddenPorts: [19000] })
assert.equal(keep.portBase, 19001)

// 3. apply 注册 Config 命名空间旁的只读信息路由与工具，路由读取的是当前 volatile 配置。
let route = null
const toolNames = []
const fakeCtx = {
  tools: {
    register(definition) { toolNames.push(definition.name) },
    guard() { return () => {} }
  },
  skills: { register() {} },
  effect(fn) { return fn() },
  inject(names, callback) {
    if (names.includes('webServer')) {
      callback({
        effect(fn) { return fn() },
        webServer: {
          register(definition) { route = definition; return () => {} }
        }
      })
    }
  }
}
const hostConfig = Config({ sandboxRoot, portBase: 22999 })
apply(fakeCtx, hostConfig)
assert.ok(toolNames.includes('sandbox_gate_status'), 'tools registered')
assert.ok(route, 'settings route registered')
assert.equal(route.kind, 'prefix')
assert.equal(route.path, '/dsh-sandbox-gate/settings')
assert.equal(route.auth, 'required')

let status = 0
let body = ''
let headers = {}
const response = {
  writeHead(code, nextHeaders) {
    status = code
    headers = nextHeaders || {}
  },
  end(text) { body = text }
}
route.handler({ url: '/dsh-sandbox-gate/settings/meta', method: 'GET' }, response)
assert.equal(status, 200)
const meta = JSON.parse(body)
assert.equal(meta.ok, true)
assert.equal(meta.config.portBase, 22999)
assert.equal(meta.config.sandboxRoot, sandboxRoot)
assert.ok(!Object.prototype.hasOwnProperty.call(meta.config, 'sandboxRootRef'))

status = 0
route.handler({ url: '/dsh-sandbox-gate/settings/unknown', method: 'GET' }, response)
assert.equal(status, 404)

status = 0
body = ''
route.handler({ url: '/dsh-sandbox-gate/settings/ui-asset?name=logo-sigil-line', method: 'GET' }, response)
assert.equal(status, 200)
assert.equal(headers['Content-Type'], 'image/png')
assert.ok(body.length > 0)

status = 0
route.handler({ url: '/dsh-sandbox-gate/settings/ui-asset?name=missing', method: 'GET' }, response)
assert.equal(status, 404)

status = 0
body = ''
route.handler({ url: '/dsh-sandbox-gate/settings/ui-asset?name=emblem', method: 'GET' }, response)
assert.equal(status, 200)
assert.equal(headers['Content-Type'], 'image/png')
assert.ok(body.length > 100000)

fs.rmSync(temp, { recursive: true, force: true })
console.log('sandbox-gate settings config: PASS')
