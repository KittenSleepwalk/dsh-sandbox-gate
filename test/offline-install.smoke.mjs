/**
 * 文件级安装冒烟测试：不碰真实 profile，用临时目录当 hostProfileDir 与插件目录。
 * 运行：node test/offline-install.smoke.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { installOffline, upsertLockfileImporter } from '../lib/offline-install.js'
import { offlineInstallHost, hostInstall } from '../lib/host-install.js'
import { inspectPackage, isUnloaded, uninstallPlugin } from '../lib/uninstall.js'
import { hashTree } from '../lib/util.js'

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-offline-install-'))
const profile = path.join(root, 'profiles', 'desktop')
const pluginDir = path.join(root, 'plugins', 'dsh-demo-plugin')
fs.mkdirSync(path.join(profile, 'node_modules'), { recursive: true })
fs.mkdirSync(pluginDir, { recursive: true })

fs.writeFileSync(
  path.join(profile, 'package.json'),
  JSON.stringify(
    {
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    },
    null,
    2,
  ),
)
fs.writeFileSync(
  path.join(profile, 'pnpm-lock.yaml'),
  ['lockfileVersion: \'9.0\'', '', 'importers:', '', '  .:', '    dependencies: {}', ''].join('\n'),
)
fs.writeFileSync(
  path.join(pluginDir, 'package.json'),
  JSON.stringify({ name: 'dsh-demo-plugin', version: '1.0.0', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
)
fs.writeFileSync(path.join(pluginDir, 'index.js'), 'export function apply() {}\n')
fs.mkdirSync(path.join(pluginDir, 'node_modules', 'junk'), { recursive: true })
fs.writeFileSync(path.join(pluginDir, 'node_modules', 'junk', 'x.js'), '// 不应被复制\n')

const config = {
  sandboxRoot: root,
  hostDshHome: path.join(root, 'dsh-home'),
  hostProfileDir: profile,
  hostProfileName: 'desktop',
  offlineStageDir: path.join(root, 'stage'),
}
const paths = { backup: path.join(root, 'backups'), logs: path.join(root, 'logs') }

check('lockfile 条目不认识的 YAML 返回 null', () => {
  assert.equal(upsertLockfileImporter('nonsense: true\n', { name: 'a', specifier: 'link:x', version: 'link:x' }), null)
})

const dry = installOffline(config, paths, { name: 'dsh-demo-plugin', targetDir: pluginDir, dryRun: true })
check('dryRun 只出计划不写主机', () => {
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.plan.length, 4)
  const pkg = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dependencies, {})
})

const result = installOffline(config, paths, { name: 'dsh-demo-plugin', targetDir: pluginDir })
check('安装后 dependencies 写入 link:spec', () => {
  assert.equal(result.ok, true)
  assert.equal(result.changes.dep, `link:${pluginDir.replace(/\\/g, '/')}`)
  const pkg = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies['dsh-demo-plugin'], `link:${pluginDir.replace(/\\/g, '/')}`)
})
check('安装后 bundles 补上包名', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dsh.profile.bundles, ['dsh-demo-plugin'])
})
check('node_modules 入口可解析到目标目录', () => {
  assert.equal(result.changes.nodeModules, 'created')
  assert.equal(fs.realpathSync(path.join(profile, 'node_modules', 'dsh-demo-plugin')).toLowerCase(), fs.realpathSync(pluginDir).toLowerCase())
})
check('lockfile importer 补上条目', () => {
  const text = fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8')
  assert.match(text, /dsh-demo-plugin:/)
  assert.match(text, /specifier: link:/)
  assert.match(text, /version: link:\.\.\/\.\.\/plugins\/dsh-demo-plugin/)
})
check('安装后 inspectPackage 判定为已安装', () => {
  const info = inspectPackage(config, 'dsh-demo-plugin')
  assert.ok(info.dep)
  assert.ok(info.inBundles)
  assert.ok(info.nodeModules)
})
check('重复安装是幂等的', () => {
  const again = installOffline(config, paths, { name: 'dsh-demo-plugin', targetDir: pluginDir })
  assert.equal(again.ok, true)
  assert.equal(again.changes.nodeModules, 'already-linked')
  assert.equal(again.changes.bundles, false)
  const pkg = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.equal(pkg.dsh.profile.bundles.filter((b) => b === 'dsh-demo-plugin').length, 1)
})
check('目标包名不一致时拒绝', () => {
  const bad = installOffline(config, paths, { name: 'other-plugin', targetDir: pluginDir })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /包名不一致/)
})
check('非 link/file spec 拒绝', () => {
  const bad = installOffline(config, paths, { name: 'dsh-demo-plugin', targetDir: pluginDir, spec: '1.2.3' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /只接受 link:\/file:/)
})
await checkAsync('安装结果能被离线卸载清干净', async () => {
  const removal = await uninstallPlugin(paths, config, { name: 'dsh-demo-plugin', confirm: 'dsh-demo-plugin', mode: 'offline' })
  assert.equal(removal.ok, true, `${removal.reason || removal.error} :: ${JSON.stringify(removal.installed || {})}`)
  assert.equal(isUnloaded(inspectPackage(config, 'dsh-demo-plugin')), true)
})

// 中转目录：设计目录只读，先复制本体再 link
const stagedResult = installOffline(config, paths, { name: 'dsh-demo-plugin', sourceDir: pluginDir })
const stageDir = path.join(config.offlineStageDir, 'dsh-demo-plugin')
check('sourceDir 安装时先复制到中转目录', () => {
  assert.equal(stagedResult.ok, true, stagedResult.error)
  assert.equal(stagedResult.staged.from, pluginDir)
  assert.equal(stagedResult.staged.dir, stageDir)
  assert.equal(fs.existsSync(path.join(stageDir, 'index.js')), true)
})
check('中转副本不包含 node_modules', () => {
  assert.equal(fs.existsSync(path.join(stageDir, 'node_modules')), false)
})
check('node_modules 入口解析到中转副本而不是设计目录', () => {
  const entry = path.join(profile, 'node_modules', 'dsh-demo-plugin')
  assert.equal(fs.realpathSync(entry).toLowerCase(), fs.realpathSync(stageDir).toLowerCase())
})
check('dependencies 写的是中转副本路径', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies['dsh-demo-plugin'], `link:${stageDir.replace(/\\/g, '/')}`)
})

await checkAsync('sourceDir + dryRun 不复制、只出计划', async () => {
  const cleaned = await uninstallPlugin(paths, config, { name: 'dsh-demo-plugin', confirm: 'dsh-demo-plugin', mode: 'offline' })
  assert.equal(cleaned.ok, true, cleaned.reason || cleaned.error)
  fs.rmSync(stageDir, { recursive: true, force: true })
  const plan = installOffline(config, paths, { name: 'dsh-demo-plugin', sourceDir: pluginDir, dryRun: true })
  assert.equal(plan.ok, true, plan.error)
  assert.equal(plan.staged.planned, true)
  assert.equal(plan.targetDir, stageDir)
  assert.equal(fs.existsSync(stageDir), false)
})

// 工具层：host-install 的 offline 分支（跳过 preview 的凭证闸，直接测落盘与记录）
const toolPaths = {
  ...paths,
  hostInstalls: path.join(root, 'state', 'host-installs.json'),
  gate: path.join(root, 'gate'),
}
const wired = offlineInstallHost(
  toolPaths,
  config,
  { path: pluginDir, confirm: 'dsh-demo-plugin', mode: 'offline' },
  { packageName: 'dsh-demo-plugin', version: '1.0.0', receipt: { runId: 'run-fixture' } },
)
check('host-install 的 offline 分支落盘并返回 installMode', () => {
  assert.equal(wired.ok, true, wired.error)
  assert.equal(wired.installMode, 'offline')
  assert.equal(wired.needsRestart, true)
  assert.ok(wired.restartHint)
  assert.equal(wired.staged.dir, stageDir)
})
check('host-install 的 offline 分支写入 host-installs 记录', () => {
  const data = JSON.parse(fs.readFileSync(toolPaths.hostInstalls, 'utf8'))
  const last = data.installs[data.installs.length - 1]
  assert.equal(last.packageName, 'dsh-demo-plugin')
  assert.equal(last.installMode, 'offline')
  assert.equal(last.receiptRun, 'run-fixture')
  assert.equal(last.stagedDir, stageDir)
  assert.equal(last.stagedFrom, pluginDir)
})

// mode=auto 的自动兜底：沙盒运行时不存在 → pnpm pack 必失败 → 自动转文件级安装
await checkAsync('mode=auto 时 pnpm 失败自动转文件级安装', async () => {
  await uninstallPlugin(paths, config, { name: 'dsh-demo-plugin', confirm: 'dsh-demo-plugin', mode: 'offline' })
  fs.rmSync(stageDir, { recursive: true, force: true })

  const autoPaths = {
    backup: paths.backup,
    logs: path.join(root, 'logs2'),
    gate: path.join(root, 'gate2'),
    receipts: path.join(root, 'state', 'receipts.json'),
    hostInstalls: toolPaths.hostInstalls,
  }
  fs.mkdirSync(autoPaths.logs, { recursive: true })
  fs.mkdirSync(autoPaths.gate, { recursive: true })
  fs.mkdirSync(path.dirname(autoPaths.receipts), { recursive: true })
  fs.writeFileSync(
    autoPaths.receipts,
    JSON.stringify({
      version: 1,
      receipts: [
        {
          packageName: 'dsh-demo-plugin',
          version: '1.0.0',
          verdict: 'pass',
          contentHash: hashTree(pluginDir, { skip: ['node_modules'] }),
          runId: 'run-auto',
        },
      ],
    }),
  )

  const auto = await hostInstall(autoPaths, config, { path: pluginDir, confirm: 'dsh-demo-plugin' })
  assert.equal(auto.ok, true, auto.error || auto.reason)
  assert.equal(auto.autoFallback, true)
  assert.equal(auto.installMode, 'offline')
  assert.equal(auto.pnpm.stage, 'pack')
  assert.equal(auto.staged.dir, stageDir)
  const data = JSON.parse(fs.readFileSync(toolPaths.hostInstalls, 'utf8'))
  // host-installs 记录新的在前
  assert.equal(data.installs[0].autoFallback, true)
  assert.equal(data.installs[0].packageName, 'dsh-demo-plugin')
})

console.log(`\n${passed} checks passed`)
