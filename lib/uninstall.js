/**
 * 插件卸载：pnpm 优先 → 离线文件级兜底 →（Tauri）解耦 → 新 profile 迁移。
 *
 * 设计依据（与 Tauri 桌面壳 apps/desktop/src-tauri/src/service/plugin 行为同构）：
 * - 上游 plugin-manager 的 removeBundle 只调用 pnpm remove，删除动作都在 pnpm 子进程里；
 * - pnpm 在 Windows 上可能把 junction 当普通目录、删除失败后留下悬空链接，
 *   因此子进程退出码 0 不等于“真的卸干净”，必须做四项复核；
 * - Tauri 壳的 remove_many 在 remove 之后核验，仍被引用则走 uninstall_recovery：
 *   重写 profile 清单、删 node_modules 入口、清 cordis.patch.yml 里的条目（含 insert 列表）；
 * - Tauri 壳启动时还会做孤儿清理：本地 link:/file: 依赖的 target 不是目录
 *   （不存在，或像 .tgz 一样是普通文件）就会被当孤儿移除；
 *   这是最后一道“解耦”手段（把依赖改写成指向 .tgz 文件即可被清除）。
 *
 * 本模块只碰主机 profile 的安装状态，不做任何全局安装/删除；
 * 所有写操作都有备份，且默认 dry-run（未传 confirm 时只返回计划）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sandboxNode, sandboxPnpmCli } from './config.js'
import { readJson, writeJsonAtomic, writeTextAtomic, nowIso, runId, ensureDir, rmrf, exec, junction, cleanEnv } from './util.js'

export const GATE_PACKAGE = '@kittensleepwalk/dsh-sandbox-gate'

/** 基座插件：卸载会让 DSH 整体起不来，任何模式都拒绝。 */
const PROTECTED_CORE = new Set(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies']
const MODES = ['auto', 'pnpm', 'offline', 'decouple', 'new-profile', 'full']

/** 把 `@scope/name@1.2.3`、`name@1.2.3`、`file:...`、路径归一成包名。 */
export function normalizePackageName(spec) {
  let raw = String(spec ?? '').trim().replace(/^['"]|['"]$/g, '')
  if (!raw) return ''
  if (raw.startsWith('file:')) raw = raw.slice('file:'.length)
  if (raw.startsWith('link:')) raw = raw.slice('link:'.length)
  const looksLikePath = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')
  if (looksLikePath) {
    const dir = path.resolve(raw)
    const pkg = readJson(path.join(dir, 'package.json'))
    if (pkg?.name) return String(pkg.name)
    // 目录不存在或没有清单时退回末段；scoped 包保留 @scope。
    const parts = dir.split(/[\\/]/).filter(Boolean)
    const last = parts.pop() || ''
    const parent = parts.pop() || ''
    return parent.startsWith('@') ? `${parent}/${last}` : last
  }
  if (/\.(?:tgz|tar\.gz)$/i.test(raw)) {
    const meta = readJson(`${raw}.json`)
    return meta?.packageName ? String(meta.packageName) : ''
  }
  if (raw.startsWith('@')) {
    const slash = raw.indexOf('/')
    const at = raw.lastIndexOf('@')
    return at > slash ? raw.slice(0, at) : raw
  }
  const at = raw.lastIndexOf('@')
  return at > 0 ? raw.slice(0, at) : raw
}

export function profileFiles(config) {
  const dir = path.resolve(config.hostProfileDir)
  return {
    dir,
    pkgFile: path.join(dir, 'package.json'),
    patchFile: path.join(dir, 'cordis.patch.yml'),
    configFile: path.join(dir, 'cordis.yml'),
    lockFile: path.join(dir, 'pnpm-lock.yaml'),
    npmrc: path.join(dir, '.npmrc'),
    nodeModulesDir: path.join(dir, 'node_modules'),
  }
}

function nodeModulesEntry(config, name) {
  return path.join(profileFiles(config).nodeModulesDir, ...String(name).split('/'))
}

function bundleName(entry) {
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object') return String(entry.id || entry.name || '')
  return ''
}

function profileBundles(pkg) {
  const bundles = pkg?.dsh?.profile?.bundles
  return Array.isArray(bundles) ? bundles : []
}

/** 统计 patch 文本里对该包的引用数（供四项复核用）。 */
export function countPatchRefs(text, name) {
  const { removed, rewritten } = stripPatchText(text, name)
  return removed + rewritten
}

/**
 * 精确剥离 cordis.patch.yml 里的插件条目：
 * - `- id: <name>` / `- name: <name>` 列表块（含其下所有字段）；
 * - `remove: [a, b]` 内联列表里的单元素；
 * - 清空后只剩头的 `- insert:`。
 * 只做文本级、按完整 token 匹配，不做前缀/scope 模糊匹配。
 */
export function stripPatchText(text, name) {
  const target = String(name || '')
  const lines = String(text ?? '').split(/\r?\n/)
  const same = (value) => {
    const cleaned = String(value ?? '')
      .trim()
      .replace(/\s+#.*$/, '')
      .replace(/^['"]|['"]$/g, '')
    return cleaned === target
  }

  const out = []
  let removed = 0
  let rewritten = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]

    // 1) 内联 remove 列表：remove: [a, b]
    const inline = line.match(/^(\s*(?:-\s*)?remove\s*:\s*)\[(.*)\]\s*$/)
    if (inline) {
      const items = inline[2]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const kept = items.filter((t) => !same(t))
      if (kept.length !== items.length) {
        rewritten += items.length - kept.length
        out.push(kept.length ? `${inline[1]}[${kept.join(', ')}]` : `${inline[1]}[]`)
        continue
      }
    }

    // 2) 列表项块：- id: <name> / - name: <name>
    const m = line.match(/^(\s*)-\s*(id|name)\s*:\s*(.+?)\s*$/)
    if (m && same(m[3])) {
      const indent = m[1].length
      removed += 1
      let j = i + 1
      while (j < lines.length) {
        const next = lines[j]
        if (!next.trim()) {
          j += 1
          continue
        }
        const nextIndent = next.match(/^\s*/)[0].length
        if (nextIndent < indent) break
        if (nextIndent === indent && /^\s*-\s+/.test(next)) break
        j += 1
      }
      i = j - 1
      continue
    }

    out.push(line)
  }

  // 3) 清掉已经没有子项的 `- insert:` 头
  let removedEmpty = 0
  const cleaned = []
  for (let i = 0; i < out.length; i += 1) {
    const line = out[i]
    const ins = line.match(/^(\s*)-\s*insert\s*:\s*$/)
    if (ins) {
      const indent = ins[1].length
      let hasItem = false
      for (let j = i + 1; j < out.length; j += 1) {
        const next = out[j]
        if (!next.trim()) continue
        const nextIndent = next.match(/^\s*/)[0].length
        if (nextIndent <= indent) break
        if (/^\s*-\s+/.test(next)) hasItem = true
        break
      }
      if (!hasItem) {
        removedEmpty += 1
        continue
      }
    }
    cleaned.push(line)
  }

  return { text: cleaned.join('\n'), removed, rewritten, removedEmpty }
}

/** 四项复核结果：依赖、bundles、node_modules、patch 引用。 */
export function isUnloaded(info) {
  if (!info) return false
  return !info.dep && !info.inBundles && !info.nodeModules && !info.patchRefs
}

/** 只读检查一个包在主机 profile 里的安装状态。 */
export function inspectPackage(config, spec) {
  const packageName = normalizePackageName(spec)
  const files = profileFiles(config)
  const pkg = readJson(files.pkgFile) || {}
  const deps = []
  for (const section of DEP_SECTIONS) {
    if (pkg[section] && Object.prototype.hasOwnProperty.call(pkg[section], packageName)) {
      deps.push({ section, spec: pkg[section][packageName] })
    }
  }
  const inBundles = profileBundles(pkg).some((b) => bundleName(b) === packageName)

  let nodeModules = null
  let nodeModulesKind = null
  const entry = nodeModulesEntry(config, packageName)
  try {
    const st = fs.lstatSync(entry)
    nodeModules = entry
    nodeModulesKind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file'
  } catch {
    /* 不存在 */
  }

  let patchRefs = 0
  for (const file of [files.patchFile, files.configFile]) {
    if (!fs.existsSync(file)) continue
    try {
      patchRefs += countPatchRefs(fs.readFileSync(file, 'utf8'), packageName)
    } catch {
      /* ignore */
    }
  }

  return {
    packageName,
    profileDir: files.dir,
    dep: deps[0] || null,
    deps,
    inBundles,
    nodeModules,
    nodeModulesKind,
    patchRefs,
    present: deps.length > 0 || inBundles || Boolean(nodeModules) || patchRefs > 0,
  }
}

/** 判断当前 DSH 由哪套桌面壳托管：tauri / electron / generic。 */
export function detectFramework(config) {
  const evidence = []
  const pkg = readJson(path.join(config.hostProfileDir, 'package.json')) || {}
  const names = DEP_SECTIONS.flatMap((s) => (pkg[s] ? Object.keys(pkg[s]) : []))
  const shellPlugins = names.filter((n) => /^dsh-tauri(?:-|$)/.test(n) || n === 'dsh-taiwind')
  if (shellPlugins.length) {
    evidence.push(`profile 依赖含 Tauri 桌面外壳插件：${shellPlugins.slice(0, 3).join('、')}`)
  }

  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  const tauriHome = path.join(appData, 'dsh-tauri')
  if (fs.existsSync(tauriHome)) evidence.push(`存在 Tauri 桌面数据目录：${tauriHome}`)

  const asar = process.env.DSH_CORE_ASAR || ''
  if (asar && /dsh-tauri/i.test(asar)) evidence.push(`核心 asar 来自 Tauri 壳：${asar}`)

  if (evidence.length) return { framework: 'tauri', evidence }

  const electronHome = path.join(appData, '@deepseek-ai', 'dsh-desktop')
  if (fs.existsSync(electronHome)) {
    evidence.push(`存在官方 Electron 桌面数据目录：${electronHome}`)
  }
  for (const marker of ['.harness.pid', '.plugin-manager']) {
    if (fs.existsSync(path.join(config.hostProfileDir, marker))) {
      evidence.push(`profile 由桌面应用独占（存在 ${marker}）`)
      break
    }
  }
  if (evidence.length) return { framework: 'electron', evidence }
  return { framework: 'generic', evidence: ['未发现 Tauri/Electron 桌面壳标记，按通用 profile 处理'] }
}

function coreVersionOf(config, paths) {
  const inventory = paths ? readJson(paths.hostInventory) : null
  return (
    config.coreVersion ||
    inventory?.host?.coreVersion ||
    inventory?.coreVersion ||
    readJson(paths?.baselineManifest)?.coreVersion ||
    null
  )
}

function nodeBinary(config) {
  const candidate = sandboxNode(config)
  if (fs.existsSync(candidate)) return candidate
  return process.execPath
}

function dshBinOf(config, paths) {
  const version = coreVersionOf(config, paths)
  const candidates = []
  if (paths && version) candidates.push(path.join(paths.coreDir(version), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  const home = process.env.DSH_CORE_DIR
  if (home) candidates.push(path.join(home, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  candidates.push(path.join(config.sandboxRoot, 'runtimes', 'windows-x64', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  return candidates.find((p) => fs.existsSync(p)) || null
}

function dshEnv(config) {
  const env = { ...cleanEnv() }
  env.DSH_HOME = config.hostDshHome
  env.DSH_PORTABLE_NO_AUTO_UPDATE = '1'
  env.NO_COLOR = '1'
  env.CI = '1'
  const nodeDir = path.dirname(nodeBinary(config))
  env.PATH = `${nodeDir}${path.delimiter}${env.PATH || ''}`
  return env
}

function tailText(text, lines = 40) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(-lines)
    .join('\n')
}

function writeRunLog(paths, runIdValue, suffix, content) {
  ensureDir(paths.logs)
  const file = path.join(paths.logs, `${runIdValue}-${suffix}.log`)
  fs.writeFileSync(file, content, 'utf8')
  return file
}

/**
 * 第一层：`dsh plugin --profile <p> remove <pkg>`（pnpm 转发）。
 * 成功定义：退出码 0 **且** 四项复核全部不再引用。
 */
export async function removeViaPnpm(config, paths, name, runLog) {
  const bin = dshBinOf(config, paths)
  if (!bin) {
    return { ok: false, reason: '找不到 dsh CLI（core 未缓存），pnpm 层不可用', log: null }
  }
  const result = await exec(nodeBinary(config), [bin, 'plugin', '--profile', config.hostProfileName, 'remove', name], {
    cwd: config.hostDshHome,
    env: dshEnv(config),
    timeout: 10 * 60 * 1000,
  })
  const text = [`$ dsh plugin --profile ${config.hostProfileName} remove ${name}`, result.stdout, result.stderr].join('\n')
  const logFile = writeRunLog(paths, runLog, 'pnpm', text)

  const info = inspectPackage(config, name)
  if (/managed exclusively by the Electron application/i.test(`${result.stdout}\n${result.stderr}`)) {
    return {
      ok: false,
      reason: '该 profile 由 Electron 桌面应用独占，命令行 remove 被拒绝；请走 plugin_manager.remove_bundle 或改用 mode=offline',
      log: logFile,
      unloaded: isUnloaded(info),
    }
  }
  return {
    ok: result.ok && isUnloaded(info),
    code: result.code,
    reason: result.ok
      ? isUnloaded(info)
        ? 'pnpm 卸载完成，四项复核通过'
        : `pnpm 报告成功但仍有残留：${residue(info)}`
      : `pnpm 失败（exit ${result.code ?? 'n/a'}）：${tailText(result.stderr || result.stdout, 12)}`,
    log: logFile,
    stdout: tailText(result.stdout, 20),
    stderr: tailText(result.stderr, 20),
    unloaded: isUnloaded(info),
    installed: info,
  }
}

function residue(info) {
  const parts = []
  if (info.dep) parts.push(`${info.dep.section} 仍引用 ${info.dep.spec}`)
  if (info.inBundles) parts.push('dsh.profile.bundles 仍有条目')
  if (info.nodeModules) parts.push(`node_modules 仍有入口（${info.nodeModulesKind}）`)
  if (info.patchRefs) parts.push(`cordis.patch.yml 仍有 ${info.patchRefs} 处引用`)
  return parts.join('；') || '未知残留'
}

export function backupProfileFiles(config, paths, runLog, files) {
  const backupDir = path.join(paths.backup, `uninstall-${runLog}`)
  ensureDir(backupDir)
  const copied = []
  for (const file of [files.pkgFile, files.patchFile, files.configFile, files.lockFile, files.npmrc]) {
    if (!fs.existsSync(file)) continue
    const dest = path.join(backupDir, path.basename(file))
    fs.copyFileSync(file, dest)
    copied.push(dest)
  }
  return { backupDir, copied }
}

/**
 * 第二层：离线文件级卸载（等价 Tauri 的 uninstall_recovery）。
 * 不依赖 pnpm/网络，插件产物已损坏时也能移除。
 */
export async function removeOffline(config, paths, name, runLog, options = {}) {
  const files = profileFiles(config)
  if (!fs.existsSync(files.pkgFile)) {
    return { ok: false, reason: `profile 缺少 package.json：${files.pkgFile}` }
  }
  const { backupDir } = backupProfileFiles(config, paths, runLog, files)

  const pkg = readJson(files.pkgFile) || {}
  const changes = { deps: [], bundles: 0, patchRemoved: 0, nodeModules: false }

  for (const section of DEP_SECTIONS) {
    if (pkg[section] && Object.prototype.hasOwnProperty.call(pkg[section], name)) {
      changes.deps.push(`${section}: ${pkg[section][name]}`)
      delete pkg[section][name]
    }
  }

  const bundles = profileBundles(pkg)
  const kept = bundles.filter((b) => bundleName(b) !== name)
  if (kept.length !== bundles.length) {
    changes.bundles = bundles.length - kept.length
    if (pkg.dsh?.profile) pkg.dsh.profile.bundles = kept
  }
  writeJsonAtomic(files.pkgFile, pkg)

  for (const file of [files.patchFile, files.configFile]) {
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    const stripped = stripPatchText(text, name)
    if (stripped.text !== text) {
      writeTextAtomic(file, stripped.text)
      changes.patchRemoved += stripped.removed + stripped.rewritten + stripped.removedEmpty
    }
  }

  const entry = nodeModulesEntry(config, name)
  if (fs.existsSync(entry) || isDanglingLink(entry)) {
    rmrf(entry)
    changes.nodeModules = true
    // 清掉空的 @scope 目录
    const parent = path.dirname(entry)
    if (name.startsWith('@') && fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
      rmrf(parent)
    }
  }

  let lockRepair = null
  if (options.repairLockfile === true) {
    lockRepair = await repairLockfile(config, files)
  }

  const info = inspectPackage(config, name)
  return {
    ok: isUnloaded(info),
    backupDir,
    changes,
    lockRepair,
    reason: isUnloaded(info) ? '离线卸载完成，四项复核通过' : `离线卸载后仍有残留：${residue(info)}`,
    installed: info,
  }
}

export function isDanglingLink(entry) {
  try {
    const st = fs.lstatSync(entry)
    if (!st.isSymbolicLink()) return false
    try {
      fs.statSync(entry)
      return false
    } catch {
      return true
    }
  } catch {
    return false
  }
}

async function repairLockfile(config, files) {
  const pnpmCli = sandboxPnpmCli(config)
  if (!fs.existsSync(pnpmCli)) return { ok: false, reason: '沙盒里没有 pnpm CLI（缺 runtimes/windows-x64/dsh/node_modules/pnpm）' }
  const result = await exec(nodeBinary(config), [pnpmCli, 'install', '--lockfile-only', '--offline', '--ignore-scripts'], {
    cwd: files.dir,
    env: dshEnv(config),
    timeout: 5 * 60 * 1000,
  })
  return { ok: result.ok, code: result.code, stderr: tailText(result.stderr, 8) }
}

/**
 * 第三层（仅 Tauri）：把依赖改写成 `file:<tgz>`。
 *
 * Tauri 桌面壳启动时的孤儿清理只认“target 是目录”的本地依赖；
 * target 一旦是普通文件（tgz），就判为无效本地目录并移除；
 * 若清理没有触发，tgz 本身仍是合法 npm spec，不会破坏启动。
 */
export async function decouple(config, paths, name, runLog) {
  const framework = detectFramework(config).framework
  if (framework !== 'tauri') {
    return { ok: false, reason: '解耦层只适用于 Tauri 桌面壳；当前不是 Tauri' }
  }
  const files = profileFiles(config)
  const pkg = readJson(files.pkgFile) || {}
  const section = DEP_SECTIONS.find((s) => pkg[s] && Object.prototype.hasOwnProperty.call(pkg[s], name))
  if (!section) {
    return { ok: false, reason: '依赖里已没有该包，无需解耦（可能已被前面的层移除）' }
  }

  const entry = nodeModulesEntry(config, name)
  let source = entry
  try {
    source = fs.realpathSync(entry)
  } catch {
    /* 用入口本身兜底 */
  }
  if (!fs.existsSync(source)) {
    return { ok: false, reason: `找不到可打包的插件目录：${source}` }
  }

  const pnpmCli = sandboxPnpmCli(config)
  if (!fs.existsSync(pnpmCli)) {
    return { ok: false, reason: '沙盒里没有 pnpm CLI，无法生成 tgz' }
  }
  const archives = ensureDir(path.join(config.hostDshHome, 'plugin-archives'))
  const before = new Set(fs.readdirSync(archives).filter((f) => f.endsWith('.tgz')))
  const packed = await exec(nodeBinary(config), [pnpmCli, 'pack', '--pack-destination', archives], {
    cwd: source,
    env: dshEnv(config),
    timeout: 5 * 60 * 1000,
  })
  if (!packed.ok) {
    return { ok: false, reason: `pnpm pack 失败（exit ${packed.code}）：${tailText(packed.stderr || packed.stdout, 10)}` }
  }
  const created = fs
    .readdirSync(archives)
    .filter((f) => f.endsWith('.tgz') && !before.has(f))
    .map((f) => ({ f, at: fs.statSync(path.join(archives, f)).mtimeMs }))
    .sort((a, b) => b.at - a.at)[0]
  if (!created) return { ok: false, reason: 'pnpm pack 没有产出新的 .tgz' }

  const tgz = path.join(archives, created.f)
  const spec = `file:${tgz.replace(/\\/g, '/')}`
  pkg[section][name] = spec
  writeJsonAtomic(files.pkgFile, pkg)
  return {
    ok: true,
    tgz,
    dependency: spec,
    pendingStartupCleanup: true,
    reason: '依赖已改写为 file:<tgz>：下次桌面端启动时，孤儿清理会把它当无效本地目录移除；若未触发，tgz 仍是合法 spec',
  }
}

/**
 * 第四层兜底：克隆一份新 profile（保留除目标插件外的全部插件），
 * 用 junction 复用原 node_modules，并明确要求用户切换档案。
 */
export async function cloneProfile(config, paths, name, args = {}) {
  const baseName = config.hostProfileName || 'desktop'
  const newName = String(args.newProfileName || '').trim() || `${baseName}-safe-${new Date().toISOString().slice(0, 10)}`
  if (!/^[A-Za-z0-9._-]+$/.test(newName)) {
    return { ok: false, reason: `新 profile 名不合法：${newName}（只允许字母/数字/._-）` }
  }
  const profilesRoot = path.join(config.hostDshHome, 'profiles')
  const dest = path.join(profilesRoot, newName)
  if (fs.existsSync(dest)) return { ok: false, reason: `目标 profile 已存在：${dest}` }

  const src = profileFiles(config)
  ensureDir(dest)
  const pkg = readJson(src.pkgFile) || {}
  for (const section of DEP_SECTIONS) {
    if (pkg[section] && Object.prototype.hasOwnProperty.call(pkg[section], name)) delete pkg[section][name]
  }
  const bundles = profileBundles(pkg).filter((b) => bundleName(b) !== name)
  if (pkg.dsh?.profile) pkg.dsh.profile.bundles = bundles
  writeJsonAtomic(path.join(dest, 'package.json'), pkg)

  for (const file of [src.patchFile, src.configFile]) {
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    writeTextAtomic(path.join(dest, path.basename(file)), stripPatchText(text, name).text)
  }
  for (const file of [src.npmrc, src.lockFile]) {
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dest, path.basename(file)))
  }
  try {
    junction(src.nodeModulesDir, path.join(dest, 'node_modules'))
  } catch (error) {
    return { ok: false, reason: `创建 node_modules junction 失败：${error.message || error}`, profileDir: dest }
  }
  return {
    ok: true,
    profileDir: dest,
    profileName: newName,
    requiresUserSwitch: true,
    reason: `已创建 ${newName}：清单/patch 去掉了 ${name}，node_modules 用 junction 复用原安装。需要用户重启 DSH 并切换到 ${newName}`,
  }
}

function blockersFor(info, config, args = {}) {
  const blockers = []
  const name = info.packageName
  if (!name) {
    blockers.push({ code: 'invalid-name', message: '包名解析失败；请传完整包名，如 @scope/dsh-xxx 或 dsh-xxx' })
    return blockers
  }
  if (name === GATE_PACKAGE && args.allowSelf !== true) {
    blockers.push({ code: 'self', message: '这是守卫插件自身：卸载前请先确认不会失去安装/卸载守卫，需显式 allowSelf=true' })
  }
  if (PROTECTED_CORE.has(name)) {
    blockers.push({ code: 'core-base', message: '这是 DSH 基座插件，卸载会让核心无法启动，永久拒绝' })
  }
  if (Array.isArray(config.excludePlugins) && config.excludePlugins.includes(name)) {
    blockers.push({ code: 'desktop-shell', message: '这是桌面外壳/其专属插件：卸载会破坏 DSH 启动，只能在桌面端升级，不接受卸载' })
  }
  if (name.startsWith('@deepseek-ai/') && args.allowCore !== true) {
    blockers.push({ code: 'core', message: '这是 @deepseek-ai 核心包：可能被基座引用，需显式 allowCore=true 才继续' })
  }
  return blockers
}

function notesFor(framework) {
  if (framework === 'tauri') {
    return [
      'Tauri 桌面壳：启动时会做孤儿清理，本地 link:/file: 的 target 不是目录就会被当孤儿移除；offline 层是同一语义的即时版。',
      'decouple 层把依赖改写成 file:<tgz>，让启动清理接管（第二层兜底），但需显式 mode=decouple。',
      'pnpm 在 Windows 上可能把 junction 当目录：remove 后务必看四项复核，必要时 offline 层用非递归 lstat 删链接。',
    ]
  }
  if (framework === 'electron') {
    return [
      '官方 Electron 桌面壳独占 profile：命令行 dsh plugin remove 会被拒绝，优先 plugin_manager.remove_bundle（UI 会走同一套包管理）。',
      'offline 层只改写文件、不跑 pnpm；Electron 正在运行时可能覆盖，最好先关闭应用或让用户重启。',
    ]
  }
  return ['通用 profile：pnpm 层与 offline 层都可直接用；没有桌面壳的启动清理可用。']
}

/** 只读计划：dry-run 与参数校验都走这里。 */
export function planUninstall(paths, config, args = {}) {
  const info = inspectPackage(config, args.name)
  const detected = detectFramework(config)
  const framework = ['tauri', 'electron', 'generic'].includes(args.framework) ? args.framework : detected.framework
  const mode = MODES.includes(args.mode) ? args.mode : 'auto'
  const blockers = blockersFor(info, config, args)
  const steps = []
  const wants = (m) => mode === m || mode === 'full'
  if (wants('auto') || wants('pnpm')) steps.push('pnpm remove（dsh plugin --profile <p> remove）')
  if (wants('auto') || wants('offline')) steps.push('offline（备份 → 改 package.json → 删 node_modules 入口 → 剥 cordis.patch.yml）')
  if (wants('decouple')) {
    steps.push(framework === 'tauri' ? 'decouple（依赖改写为 file:<tgz>，等启动清理）' : 'decouple（仅 Tauri，当前会跳过）')
  }
  if (wants('new-profile')) steps.push('new-profile（克隆 profile 并去掉目标插件，需用户切换档案）')

  return {
    ok: blockers.length === 0,
    dryRun: true,
    name: info.packageName,
    framework,
    frameworkEvidence: detected.evidence,
    mode,
    installed: info,
    unloaded: isUnloaded(info),
    blockers,
    steps,
    requiresConfirm: info.packageName,
    allowNewProfile: args.allowNewProfile === true,
    notes: notesFor(framework),
    instruction: '真正执行时把 confirm 设为包名；mode=auto 只跑 pnpm+offline，其余层需显式指定。',
  }
}

/**
 * 执行卸载。分层推进，任一层复核通过即停止。
 * 返回结构有界（日志只留尾部），便于直接作为工具输出。
 */
export async function uninstallPlugin(paths, config, args = {}) {
  const plan = planUninstall(paths, config, args)
  if (!plan.ok) return { ...plan, ok: false }
  const name = plan.name
  if (String(args.confirm || '') !== name) {
    return { ...plan, ok: false, error: `confirm 必须等于包名：${name}` }
  }

  const runLog = runId('uninstall')
  const layers = []
  let info = plan.installed

  const wantsPnpm = plan.mode === 'pnpm' || plan.mode === 'auto' || plan.mode === 'full'
  const wantsOffline = plan.mode === 'offline' || plan.mode === 'auto' || plan.mode === 'full'
  const wantsDecouple = plan.mode === 'decouple' || plan.mode === 'full'
  const wantsNewProfile = plan.mode === 'new-profile' || plan.mode === 'full'

  if (wantsPnpm) {
    const result = await removeViaPnpm(config, paths, name, runLog)
    layers.push({ layer: 'pnpm', ...result })
    info = inspectPackage(config, name)
  }
  if (wantsOffline && !isUnloaded(info)) {
    const result = await removeOffline(config, paths, name, runLog, { repairLockfile: args.repairLockfile === true })
    layers.push({ layer: 'offline', ...result })
    info = inspectPackage(config, name)
  }
  if (wantsDecouple && !isUnloaded(info)) {
    const result = await decouple(config, paths, name, runLog)
    layers.push({ layer: 'decouple', ...result })
    info = inspectPackage(config, name)
  }
  let newProfile = null
  if (wantsNewProfile && !isUnloaded(info)) {
    if (args.allowNewProfile !== true) {
      layers.push({ layer: 'new-profile', ok: false, reason: '迁移到新 profile 需要显式 allowNewProfile=true（会要求用户切换档案）' })
    } else {
      newProfile = await cloneProfile(config, paths, name, args)
      layers.push({ layer: 'new-profile', ...newProfile })
    }
  }

  const unloaded = isUnloaded(info)
  const record = {
    runId: runLog,
    at: nowIso(),
    name,
    framework: plan.framework,
    mode: plan.mode,
    unloaded,
    layers,
    installed: info,
    newProfile,
  }
  ensureDir(paths.logs)
  const recordFile = path.join(paths.logs, `${runLog}-record.json`)
  writeJsonAtomic(recordFile, record)

  return {
    ok: unloaded || Boolean(newProfile?.ok) || layers.some((l) => l.layer === 'decouple' && l.ok),
    name,
    framework: plan.framework,
    mode: plan.mode,
    unloaded,
    installed: info,
    layers,
    newProfile,
    recordFile,
    nextStep: nextStepFor(plan.framework, unloaded, layers),
  }
}

function nextStepFor(framework, unloaded, layers) {
  if (unloaded) return '已完成：四项复核均无引用。若桌面端仍在运行，重启后生效。'
  if (layers.some((l) => l.layer === 'decouple' && l.ok)) {
    return '解耦已就绪：关闭并重启桌面端，启动清理会移除该插件；重启后仍存在则用 mode=offline 或 new-profile。'
  }
  if (layers.some((l) => l.layer === 'new-profile' && l.ok)) {
    return '新 profile 已生成：请用户重启 DSH 并切换到新档案（旧 profile 保留，可回退）。'
  }
  if (framework === 'electron') {
    return 'pnpm/offline 都未能完全移除：请用 plugin_manager.remove_bundle（UI 卸载）作为下一层。'
  }
  return 'pnpm/offline 都未能完全移除：改用 mode=decouple（Tauri）或 mode=new-profile 迁移档案。'
}
