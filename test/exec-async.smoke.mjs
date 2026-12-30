/**
 * 异步执行回归测试：
 *  1) exec 运行子进程期间宿主事件循环必须保持可调度（不得阻塞）；
 *  2) 子进程超时后 exec 必须在有限时间内结算，不能永久挂起；
 *  3) cleanEnv/portableEnv 不得把宿主 DSH_* 环境变量带进沙盒子进程。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exec, cleanEnv, portableEnv } from '../lib/util.js'

// 1) 子进程跑 700ms，同时用 60ms 定时器统计事件循环是否仍在转。
let ticks = 0
const ticker = setInterval(() => { ticks += 1 }, 60)
const started = Date.now()
const slow = await exec(process.execPath, ['-e', 'setTimeout(() => console.log("child-done"), 700)'], {
  timeout: 10000,
  env: cleanEnv(),
})
clearInterval(ticker)
assert.equal(slow.ok, true, `slow exec failed: ${slow.error || slow.stderr}`)
assert.ok(slow.stdout.includes('child-done'), 'slow exec stdout missing')
assert.ok(ticks >= 3, `event loop blocked during exec: ticks=${ticks}`)
assert.ok(Date.now() - started >= 600, 'slow exec returned too early')

// 2) 超时：子进程睡 30s，exec 0.5s 后必须结算，且整次调用在兜底窗口内返回。
const timedOut = await exec(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeout: 500 })
assert.equal(timedOut.ok, false, 'timed out exec must fail')
assert.ok(String(timedOut.error || '').includes('执行超时'), `unexpected timeout error: ${timedOut.error}`)

// 3) 环境清洗：宿主 DSH_* 不得外泄；portableEnv 覆盖为沙盒路径。
process.env.DSH_SHOULD_NOT_LEAK = 'secret'
process.env.GATE_KEEP_ME = 'kept'
const cleaned = cleanEnv()
assert.equal(cleaned.DSH_SHOULD_NOT_LEAK, undefined, 'cleanEnv leaked DSH_*')
assert.ok(cleaned.GATE_KEEP_ME === 'kept', 'cleanEnv dropped unrelated env')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-env-'))
try {
  const env = portableEnv(root, { DSH_GATE_EXTRA: 'x' })
  assert.equal(env.DSH_SHOULD_NOT_LEAK, undefined, 'portableEnv leaked host DSH_*')
  assert.equal(env.DSH_HOME, path.join(root, 'data', 'dsh-home'), 'portableEnv DSH_HOME')
  assert.equal(env.USERPROFILE, path.join(root, 'data', 'portable-home'), 'portableEnv USERPROFILE')
  assert.equal(env.DSH_PORTABLE_NO_AUTO_UPDATE, '1', 'portableEnv auto-update off')
  assert.equal(env.DSH_GATE_EXTRA, 'x', 'portableEnv extra')
} finally {
  delete process.env.DSH_SHOULD_NOT_LEAK
  delete process.env.GATE_KEEP_ME
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(JSON.stringify({ ok: true, ticks, timeoutError: timedOut.error }, null, 2))
