/**
 * 卸载工具冒烟测试：不碰真实 profile，用临时目录当 hostProfileDir。
 * 运行：node test/uninstall.smoke.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import {
  GATE_PACKAGE,
  normalizePackageName,
  inspectPackage,
  isUnloaded,
  detectFramework,
  stripPatchText,
  planUninstall,
  uninstallPlugin,
} from '../lib/uninstall.js'
import { parseUninstallCommand, guardSelfTest } from '../lib/guard.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok ${label}`)
}

const checkAsync = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok ${label}`)
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-uninstall-'))
const profile = path.join(root, 'profiles', 'desktop')
fs.mkdirSync(profile, { recursive: true })

const pkg = {
  name: 'dsh-profile-desktop',
  private: true,
  dependencies: {
    'dsh-tauri': 'link:D:/C盘/Software/DSH Tauri/resources/node_modules/dsh-tauri',
    'dsh-demo-plugin': '^1.0.0',
    '@scope/keep-me': '^2.0.0',
  },
  dsh: { profile: { bundles: ['dsh-tauri', 'dsh-demo-plugin', '@scope/keep-me'] } },
}
fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify(pkg, null, 2))

const patch = [
  'plugins:',
  '  - insert:',
  '      - id: dsh-demo-plugin',
  '        name: dsh-demo-plugin',
  '        config:',
  '          level: 1',
  '      - id: keep-me',
  '        name: "@scope/keep-me"',
  '  - remove: [dsh-demo-plugin, keep-me]',
  '',
].join('\n')
fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), patch)
fs.mkdirSync(path.join(profile, 'node_modules', 'dsh-demo-plugin'), { recursive: true })

const config = {
  sandboxRoot: root,
  hostDshHome: path.join(root, 'dsh-home'),
  hostProfileDir: profile,
  hostProfileName: 'desktop',
  excludePlugins: ['dsh-tauri', 'dsh-taiwind'],
  coreVersion: null,
}
fs.mkdirSync(path.join(root, '.sandbox-gate', 'logs'), { recursive: true })
fs.mkdirSync(path.join(root, '.sandbox-gate', 'backup'), { recursive: true })
const { GatePaths } = await import('../lib/paths.js')
const paths = new GatePaths(config)

console.log('uninstall smoke')

check('包名归一：scoped/version/link 路径', () => {
  assert.equal(normalizePackageName('@scope/x@1.2.3'), '@scope/x')
  assert.equal(normalizePackageName('dsh-x@1.0.0'), 'dsh-x')
  assert.equal(normalizePackageName('link:D:/plugins/dsh-x'), 'dsh-x')
})

check('stripPatchText 删 id 块、保留其他块', () => {
  const { text, removed } = stripPatchText(patch, 'dsh-demo-plugin')
  assert.equal(removed, 1)
  assert.ok(!text.includes('id: dsh-demo-plugin'))
  assert.ok(text.includes('id: keep-me'))
})

check('stripPatchText 内联 remove 列表只删目标项', () => {
  const { text, rewritten } = stripPatchText('- remove: [dsh-demo-plugin, keep-me]\n', 'dsh-demo-plugin')
  assert.equal(rewritten, 1)
  assert.ok(text.includes('[keep-me]'))
})

check('stripPatchText 单元素列表删后清空 insert 头', () => {
  const one = ['plugins:', '  - insert:', '      - id: only-me', '        name: only-me', ''].join('\n')
  const { text, removed, removedEmpty } = stripPatchText(one, 'only-me')
  assert.equal(removed, 1)
  assert.equal(removedEmpty, 1)
  assert.ok(!text.includes('insert'))
})

check('stripPatchText 不误删前缀相近的包', () => {
  const { text, removed } = stripPatchText('- id: dsh-demo-plugin-extra\n', 'dsh-demo-plugin')
  assert.equal(removed, 0)
  assert.ok(text.includes('dsh-demo-plugin-extra'))
})

check('inspectPackage 四项状态', () => {
  const info = inspectPackage(config, 'dsh-demo-plugin')
  assert.equal(info.dep.section, 'dependencies')
  assert.ok(info.inBundles)
  assert.ok(info.nodeModules)
  assert.equal(info.patchRefs, 2) // id 块 + 内联 remove 列表
  assert.equal(isUnloaded(info), false)
})

check('detectFramework 识别 tauri', () => {
  const fw = detectFramework(config)
  assert.equal(fw.framework, 'tauri')
  assert.ok(fw.evidence.length > 0)
})

check('planUninstall 阻塞桌面外壳', () => {
  const plan = planUninstall(paths, config, { name: 'dsh-tauri' })
  assert.equal(plan.ok, false)
  assert.ok(plan.blockers.some((b) => b.code === 'desktop-shell'))
})

check('planUninstall 阻塞守卫自身（除非 allowSelf）', () => {
  assert.equal(planUninstall(paths, config, { name: GATE_PACKAGE }).ok, false)
  assert.equal(planUninstall(paths, config, { name: GATE_PACKAGE, allowSelf: true }).ok, true)
})

check('planUninstall 永久阻塞 dsh-base', () => {
  const plan = planUninstall(paths, config, { name: '@deepseek-ai/dsh-base', allowCore: true })
  assert.equal(plan.ok, false)
  assert.ok(plan.blockers.some((b) => b.code === 'core-base'))
})

check('parseUninstallCommand 识别 dsh plugin remove', () => {
  const intent = parseUninstallCommand('dsh plugin --profile desktop remove dsh-demo-plugin', {}, config)
  assert.equal(intent?.via, 'dsh-plugin-remove')
  assert.equal(intent.spec, 'dsh-demo-plugin')
})

check('parseUninstallCommand 不把 add dsh-remove 当卸载', () => {
  assert.equal(parseUninstallCommand('dsh plugin --profile desktop add dsh-remove@1.0.0', {}, config), null)
})

check('parseUninstallCommand 识别主机 profile 内 pnpm remove', () => {
  const intent = parseUninstallCommand('pnpm remove dsh-demo-plugin', { workdir: profile }, config)
  assert.equal(intent?.via, 'pnpm-remove')
})

check('parseUninstallCommand 其他 profile 放行', () => {
  assert.equal(parseUninstallCommand('dsh plugin --profile other remove x', {}, config), null)
})

check('guardSelfTest 全过', () => {
  const cases = guardSelfTest()
  const failed = cases.filter((c) => !c.ok)
  assert.equal(failed.length, 0, JSON.stringify(failed, null, 2))
})

await checkAsync('confirm 必须等于包名', async () => {
  const result = await uninstallPlugin(paths, config, { name: 'dsh-demo-plugin', confirm: 'wrong' })
  assert.equal(result.ok, false)
})

// auto 模式：pnpm 层不可用（没有 dsh CLI）→ offline 层生效
const exec = await uninstallPlugin(paths, config, { name: 'dsh-demo-plugin', confirm: 'dsh-demo-plugin' })
check('auto 模式 offline 兜底后四项复核通过', () => {
  assert.equal(exec.unloaded, true)
  assert.ok(exec.layers.some((l) => l.layer === 'offline' && l.ok))
  const info = inspectPackage(config, 'dsh-demo-plugin')
  assert.equal(isUnloaded(info), true)
})

check('卸载不误伤其他包', () => {
  const after = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.ok(after.dependencies['@scope/keep-me'])
  assert.ok(after.dependencies['dsh-tauri'])
  assert.ok(!after.dependencies['dsh-demo-plugin'])
  const text = fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8')
  assert.ok(text.includes('@scope/keep-me'))
  assert.ok(!text.includes('dsh-demo-plugin'))
})

check('offline 备份了原文件', () => {
  const backupRoot = path.join(root, '.sandbox-gate', 'backup')
  const dirs = fs.readdirSync(backupRoot).filter((d) => d.startsWith('uninstall-'))
  assert.ok(dirs.length >= 1)
  assert.ok(fs.existsSync(path.join(backupRoot, dirs[0], 'package.json')))
})

await checkAsync('插件入口 inject 含 tools/skills', async () => {
  const mod = await import('../lib/index.js')
  assert.deepEqual(mod.inject, ['tools', 'skills'])
})

console.log(`\n${passed} checks passed (framework=tauri)`)
fs.rmSync(root, { recursive: true, force: true })
