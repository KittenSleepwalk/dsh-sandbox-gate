/**
 * 基线代际镜像 / 强制同步的单元冒烟（不启动 DSH、不碰真实沙盒或主机）。
 * 运行：node test/gate-baseline.smoke.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { GatePaths } from '../lib/paths.js'
import {
  activateBaseline,
  ensurePnpmInCore,
  migrateLegacyBaseline,
  readSandboxInventory,
  retiredNamesForCore,
  sandboxSignature,
} from '../lib/baseline.js'
import { alignRuntimeMetadata, enginesSatisfied, syncRuntimeCore } from '../lib/sync.js'
import { sandboxPnpmCli } from '../lib/config.js'
import { readJson, writeJsonAtomic } from '../lib/util.js'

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

// ── 1. engines 版本判断 ──
check('enginesSatisfied semantics', () => {
  assert.equal(enginesSatisfied('0.3.0-rc.4', '>=0.3.0-rc.1'), true)
  assert.equal(enginesSatisfied('0.3.0-rc.4', '>=0.2.2-rc.1'), true)
  assert.equal(enginesSatisfied('0.3.0-rc.4', '^0.3.0-rc.1'), true)
  assert.equal(enginesSatisfied('0.3.0-rc.4', '^0.2.0'), false)
  assert.equal(enginesSatisfied('0.4.0', '>=0.3.0 <0.4.0'), false)
  assert.equal(enginesSatisfied('0.3.5', '^0.3.0'), true)
  assert.equal(enginesSatisfied('0.3.0-rc.4', '>=0.2.0 || >=0.3.0'), true)
})

// ── 2. 退役 bundle 名单（核心不存在时回退常量 + rc.4 cua）──
await checkAsync('retiredNamesForCore fallback', async () => {
  const { set, dynamic } = await retiredNamesForCore(path.join(os.tmpdir(), 'no-such-core-dir'))
  assert.equal(dynamic, false)
  for (const name of [
    '@deepseek-ai/dsh-experimental-schedule-bundle',
    '@deepseek-ai/dsh-experimental-agent-team-profile',
    '@deepseek-ai/dsh-personalized-recommendations',
    '@deepseek-ai/dsh-deepseek-chat-import',
    '@deepseek-ai/dsh-cua-bundle',
  ]) {
    assert.ok(set.has(name), `missing retired bundle ${name}`)
  }
})

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-baseline-'))
const config = {
  sandboxRoot: root,
  hostDshHome: path.join(root, 'host-home'),
  hostProfileDir: path.join(root, 'host-profile'),
  baselineProfile: 'web',
}
const paths = new GatePaths(config)
paths.ensureLayout()

// ── 3. 旧布局迁移 ──
check('migrateLegacyBaseline moves baseline/root to generations/<id>/root', () => {
  const legacyRoot = path.join(paths.baseline, 'root')
  const legacyProfile = path.join(legacyRoot, 'data', 'dsh-home', 'profiles', 'web')
  fs.mkdirSync(legacyProfile, { recursive: true })
  fs.writeFileSync(path.join(legacyProfile, 'package.json'), JSON.stringify({ name: 'legacy', dependencies: {} }))
  writeJsonAtomic(paths.baselineManifest, { profile: 'web', coreVersion: '0.2.2-rc.5', baselineRoot: legacyRoot, fingerprint: 'sha256:x' })

  const first = migrateLegacyBaseline(paths)
  assert.equal(first.ok, true)
  assert.equal(first.migrated, true)
  assert.ok(first.manifest.generationId.startsWith('legacy-'))
  assert.equal(first.manifest.schemaVersion, 2)
  assert.equal(first.manifest.status, 'active')
  assert.equal(fs.existsSync(legacyRoot), false, 'legacy root should be moved away')
  assert.ok(fs.existsSync(path.join(first.manifest.baselineRoot, 'data', 'dsh-home', 'profiles', 'web', 'package.json')))
  assert.equal(readJson(paths.baselineManifest).generationId, first.manifest.generationId)

  const second = migrateLegacyBaseline(paths)
  assert.equal(second.ok, true)
  assert.equal(second.migrated, false)
})

// ── 4. 激活候选代：原子指针、保留上一代、清理更早 ──
check('activateBaseline keeps active + previous and prunes older', () => {
  const mk = (id) => {
    const dir = paths.baselineGenerationDir(id)
    fs.mkdirSync(path.join(dir, 'root'), { recursive: true })
    const m = { profile: 'web', coreVersion: '0.3.0-rc.4', generationId: id, baselineRoot: path.join(dir, 'root'), status: 'candidate' }
    writeJsonAtomic(path.join(dir, 'manifest.json'), m)
    return m
  }
  const a = mk('gen-a')
  const b = mk('gen-b')
  const c = mk('gen-c')
  const act1 = activateBaseline(paths, a)
  assert.equal(act1.manifest.status, 'active')
  assert.equal(readJson(paths.baselineManifest).generationId, 'gen-a')

  const act2 = activateBaseline(paths, b)
  assert.equal(act2.manifest.previousGenerationId, 'gen-a')
  assert.equal(readJson(paths.baselineManifest).generationId, 'gen-b')
  assert.equal(readJson(path.join(paths.baselineGenerationDir('gen-a'), 'manifest.json')).status, 'previous')
  assert.equal(fs.existsSync(paths.baselineGenerationDir('gen-a')), true, 'previous generation must be kept')

  const act3 = activateBaseline(paths, c)
  assert.equal(act3.manifest.previousGenerationId, 'gen-b')
  assert.ok(act3.pruned.includes('gen-a'), 'older generation should be pruned')
  assert.equal(fs.existsSync(paths.baselineGenerationDir('gen-b')), true)
  assert.equal(fs.existsSync(paths.baselineGenerationDir('gen-c')), true)

  // maxGenerations=1 也不能清掉 active
  const d = mk('gen-d')
  const act4 = activateBaseline(paths, d, { maxGenerations: 1 })
  assert.equal(act4.manifest.generationId, 'gen-d')
  assert.equal(fs.existsSync(paths.baselineGenerationDir('gen-d')), true)
  assert.equal(fs.existsSync(paths.baselineGenerationDir('gen-c')), false)
})

// ── 5. 沙盒签名：core+插件+bundles；patch/sessions 变化不触发重建 ──
check('sandboxSignature ignores cordis.patch.yml and sessions but tracks bundles/deps', () => {
  const live = paths.sandboxProfileDir('web')
  fs.mkdirSync(path.join(live, 'node_modules', 'dep-a'), { recursive: true })
  fs.mkdirSync(path.join(root, 'runtimes', 'windows-x64', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'runtimes', 'windows-x64', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4' }),
  )
  fs.writeFileSync(
    path.join(live, 'node_modules', 'dep-a', 'package.json'),
    JSON.stringify({ name: 'dep-a', version: '1.0.0' }),
  )
  const pkg = { name: 'profile-web', dependencies: { 'dep-a': '^1.0.0' }, dsh: { profile: { bundles: ['bundles-a'] } } }
  fs.writeFileSync(path.join(live, 'package.json'), JSON.stringify(pkg))
  const sig1 = sandboxSignature(paths, config)
  assert.ok(sig1.startsWith('sha256:'))

  // 用户配置变化：不改变签名
  fs.writeFileSync(path.join(live, 'cordis.patch.yml'), 'plugins: {}\n')
  fs.mkdirSync(path.join(root, 'data', 'dsh-home', 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(root, 'data', 'dsh-home', 'sessions', 's.jsonl'), '{"x":1}\n')
  assert.equal(sandboxSignature(paths, config), sig1)

  // bundles 变化：改变签名
  pkg.dsh.profile.bundles.push('bundles-b')
  fs.writeFileSync(path.join(live, 'package.json'), JSON.stringify(pkg))
  const sig2 = sandboxSignature(paths, config)
  assert.notEqual(sig2, sig1)

  const inv = readSandboxInventory(paths, config)
  assert.equal(inv.deps.length, 1)
  assert.equal(inv.bundles.length, 2)
})

// ── 6. 元数据对齐 + runtime 核心切换（真实目录保留，不被删除）──
await checkAsync('alignRuntimeMetadata and syncRuntimeCore', async () => {
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'scripts', 'manifest.json'),
    JSON.stringify({ portableVersion: '1.0.4', deepseekHarness: { version: '0.2.2-rc.5', integrity: 'sha512-old' } }),
  )
  fs.mkdirSync(path.join(root, 'state', 'windows-x64'), { recursive: true })
  fs.writeFileSync(path.join(root, 'state', 'windows-x64', 'install.json'), JSON.stringify({ dshVersion: '0.2.2-rc.5' }))

  const coreDir = paths.coreDir('0.3.0-rc.4')
  fs.mkdirSync(path.join(coreDir, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  fs.writeFileSync(
    path.join(coreDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', engines: { node: '>=20' } }),
  )
  fs.writeFileSync(
    path.join(coreDir, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@deepseek-ai/dsh':\n        specifier: 0.3.0-rc.4\n        version: 0.3.0-rc.4\npackages:\n  '@deepseek-ai/dsh@0.3.0-rc.4':\n    resolution: {integrity: sha512-NEWINTEGRITY}\n",
  )

  const warnings = await alignRuntimeMetadata(config, '0.3.0-rc.4', coreDir)
  assert.ok(Array.isArray(warnings))
  const m = readJson(path.join(root, 'scripts', 'manifest.json'))
  assert.equal(m.deepseekHarness.version, '0.3.0-rc.4')
  assert.equal(m.deepseekHarness.integrity, 'sha512-NEWINTEGRITY')
  assert.equal(m.portableVersion, '1.0.4', 'unrelated fields must be preserved')
  assert.equal(readJson(path.join(root, 'state', 'windows-x64', 'install.json')).dshVersion, '0.3.0-rc.4')

  // 旧 runtime 是真实目录（旧版本）→ 切到新 junction，旧目录保留为 dsh.0.2.2-rc.5
  const oldRuntime = path.join(root, 'runtimes', 'windows-x64', 'dsh')
  fs.mkdirSync(path.join(oldRuntime, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  fs.writeFileSync(
    path.join(oldRuntime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }),
  )
  fs.writeFileSync(path.join(oldRuntime, 'marker.txt'), 'old')
  const res = await syncRuntimeCore(paths, config, '0.3.0-rc.4', coreDir)
  assert.equal(res.ok, true)
  assert.equal(res.changed, true)
  assert.equal(fs.lstatSync(oldRuntime).isSymbolicLink(), true, 'runtime dsh should become a junction')
  assert.equal(fs.realpathSync(oldRuntime).toLowerCase(), fs.realpathSync(coreDir).toLowerCase())
  const kept = path.join(root, 'runtimes', 'windows-x64', 'dsh.0.2.2-rc.5')
  assert.equal(fs.existsSync(path.join(kept, 'marker.txt')), true, 'old real runtime dir must be preserved')
  assert.equal(readJson(path.join(kept, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).version, '0.2.2-rc.5')

  // 再次同步：已是同一目标 → changed=false
  const res2 = await syncRuntimeCore(paths, config, '0.3.0-rc.4', coreDir)
  assert.equal(res2.ok, true)
  assert.equal(res2.changed, false)
})

// ── 7. 新核心不带 pnpm 时：find 旧 runtime 的 pnpm → 复制进核心 ──
await checkAsync('ensurePnpmInCore copies pnpm from preserved runtime when core lacks it', async () => {
  const kept = path.join(root, 'runtimes', 'windows-x64', 'dsh.0.2.2-rc.5')
  const pnpmSrc = path.join(kept, 'node_modules', 'pnpm')
  fs.mkdirSync(path.join(pnpmSrc, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(pnpmSrc, 'package.json'), JSON.stringify({ name: 'pnpm', version: '11.28.0' }))
  fs.writeFileSync(path.join(pnpmSrc, 'bin', 'pnpm.cjs'), '// fake pnpm')
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  const manifest = readJson(path.join(root, 'scripts', 'manifest.json'), {})
  manifest.pnpm = '11.28.0'
  fs.writeFileSync(path.join(root, 'scripts', 'manifest.json'), JSON.stringify(manifest))

  const coreDir = paths.coreDir('0.3.0-rc.4')
  assert.equal(fs.existsSync(path.join(coreDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')), false)
  // primary 不存在时，sandboxPnpmCli 应回退到保留 runtime 的 pnpm
  assert.equal(
    path.resolve(sandboxPnpmCli(config)).toLowerCase(),
    path.resolve(pnpmSrc, 'bin', 'pnpm.cjs').toLowerCase(),
  )
  const res = await ensurePnpmInCore(paths, config, coreDir)
  assert.equal(res.ok, true)
  assert.equal(res.version, '11.28.0')
  assert.equal(fs.existsSync(path.join(coreDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')), true)
  // 复制进核心后，primary 路径就是 core/dsh 指向的位置
  const primary = path.join(root, 'runtimes', 'windows-x64', 'dsh', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
  assert.equal(path.resolve(sandboxPnpmCli(config)).toLowerCase(), path.resolve(primary).toLowerCase())
  // 已存在时幂等
  const again = await ensurePnpmInCore(paths, config, coreDir)
  assert.equal(again.ok, true)
  assert.equal(again.version, '11.28.0')
})

console.log(JSON.stringify({ ok: true, passed }, null, 2))
