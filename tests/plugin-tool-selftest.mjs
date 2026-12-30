/**
 * 在“拟主机 dsh”的 Node 环境里模拟一次工具调用：
 * 验证工具注册、返回 JSON 可序列化、状态/同步/守卫三条链路可用。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

const sandboxRoot = process.env.GATE_SANDBOX_ROOT || path.join(os.homedir(), 'DSH-SandBox')
const tools = new Map()
const guards = []
const ctx = {
  tools: {
    register(def) {
      tools.set(def.name, def)
    },
    guard(fn) {
      guards.push(fn)
      return () => {}
    },
  },
  effect(fn) {
    fn()
  },
  reflect: { get: () => null },
  get: () => null,
  inject: () => {},
}

apply(ctx, { sandboxRoot })

assert.equal(tools.size, 19, `expected 19 tools, got ${tools.size}`)
assert.equal(guards.length, 1, 'install guard not registered')

// DSH 0.3 起 register 必须有 output:{schema,render}；schema 只允许内核支持的子集。
const ALLOWED_KEYS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
function checkSchema(node, where) {
  assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${where} must be a schema object`)
  for (const key of Object.keys(node)) assert.ok(ALLOWED_KEYS.has(key), `${where}.${key} is not in the supported schema subset`)
  if (Object.hasOwn(node, 'oneOf')) {
    assert.ok(!Object.hasOwn(node, 'type'), `${where} cannot declare both type and oneOf`)
    assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${where}.oneOf needs at least two branches`)
    node.oneOf.forEach((branch, index) => checkSchema(branch, `${where}.oneOf[${index}]`))
  }
  if (Object.hasOwn(node, 'type')) {
    assert.ok(typeof node.type === 'string', `${where}.type must be a single string (type arrays are unsupported)`)
  }
  if (node.properties) for (const [key, value] of Object.entries(node.properties)) checkSchema(value, `${where}.properties.${key}`)
  if (node.items) checkSchema(node.items, `${where}.items`)
}

function serialize(value, label) {
  const text = JSON.stringify(value)
  assert.equal(typeof text, 'string', `${label} not serializable`)
  return JSON.parse(text)
}

for (const [name, def] of tools) {
  assert.equal(typeof def.execute, 'function', `${name} missing execute`)
  assert.equal(typeof def.output?.render, 'function', `${name} missing render`)
  checkSchema(def.output?.schema, `${name}.output.schema`)
  checkSchema(def.parameters, `${name}.parameters`)
  const rendered = def.output.render({}, { ok: true })
  assert.ok(Array.isArray(rendered) && rendered[0]?.type === 'text', `${name} render not content array`)
}

// 凭据工具只做 dryRun：确保参数/返回结构可用，且不读取不打印凭据内容。
const creds = serialize(await tools.get('sandbox_gate_seed_credentials').execute({ sandboxRoot, dryRun: true }), 'seed_credentials')
assert.equal(creds.dryRun, true, 'seed_credentials dryRun flag missing')
assert.equal(typeof creds.source.exists, 'boolean', 'seed_credentials source meta missing')
assert.ok(creds.target.path.includes(path.sep), 'seed_credentials target path missing')
assert.equal(creds.source.content, undefined, 'seed_credentials must not return file content')

// 模型定义层：dryRun 只报条目 id，不写文件。
const layer = serialize(await tools.get('sandbox_gate_inherit_model_layer').execute({ sandboxRoot, dryRun: true }), 'model_layer')
assert.equal(layer.dryRun, true, 'model_layer dryRun flag missing')
assert.ok(Array.isArray(layer.entries), 'model_layer entries missing')
assert.ok(layer.entries.includes('llm-deepseek'), 'model_layer must pick llm-deepseek')

const status = serialize(await tools.get('sandbox_gate_status').execute({ sandboxRoot }), 'status')
// parity 依赖主机 profile 的外部状态（主机装了什么就跟着变），这里只保证字段结构可读；
// 真正的对齐用 sandbox_gate_sync，不把它当成代码回归的红线。
assert.equal(typeof status.parity.ok, 'boolean', 'status parity.ok missing')
assert.ok(status.parity.hostCount > 0, 'status parity.hostCount missing')
if (!status.parity.ok) console.warn(`[selftest] parity drift: missing=${status.parity.missing.length} extra=${status.parity.extra.length}`)

const sync = serialize(await tools.get('sandbox_gate_sync').execute({ sandboxRoot, dryRun: true }), 'sync')
assert.equal(sync.dryRun, true, 'sync dryRun flag missing')
assert.ok(Array.isArray(sync.parity.missing), 'sync plan missing list missing')

const guard = serialize(await tools.get('sandbox_gate_guard_test').execute({ sandboxRoot }), 'guard')
assert.equal(guard.ok, true, 'guard selftest failed')

console.log(JSON.stringify({ ok: true, tools: tools.size, guards: guards.length, liveCount: status.parity.liveCount, hostCount: status.parity.hostCount }, null, 2))
