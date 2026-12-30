import fs from 'node:fs'
import path from 'node:path'
import {
  copyTree,
  ensureDir,
  junction,
  nowIso,
  readJson,
  rmrf,
  runId,
  writeJsonAtomic,
  writeTextAtomic,
} from './util.js'
import { backupProfileFiles, inspectPackage, isDanglingLink, profileFiles } from './uninstall.js'

/**
 * 文件级安装（pnpm 失败时的兜底）。
 *
 * 等价 pnpm 对 `link:` 依赖做的事，不跑 pnpm、不联网、不碰供应链校验：
 *   1. profile/package.json 的 dependencies 写入 `link:<绝对目录>`；
 *   2. 插件声明 `dsh.bundle` 时，把包名追加到 `dsh.profile.bundles`；
 *   3. `node_modules/<name>` 建 junction 指向目标目录；
 *   4. `pnpm-lock.yaml` 的 importers[.].dependencies 补一条（有 lockfile 才补，
 *      下次 pnpm install 会据此对齐；缺这条 pnpm 可能报 lockfile 过期）。
 *
 * 只写主机 profile 的这四处，先做备份；任何一步失败都返回可读的失败原因与已完成步骤。
 */

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies']

/**
 * 中转目录默认值：插件本体先复制到这里，再从副本 link 进 profile。
 *
 * 规则：中转根 = DSH 安装根（config.offlineStageDir），子目录是
 * `@<插件设计者>/<插件>`，与 profile 内部 node_modules 布局一致。
 * `DSH_HOME` 形如 `<root>\config` 时安装根取 `<root>`；其他布局（如 `~/.dsh`）
 * 就是 `DSH_HOME` 本身。无 scope 且没有 designer 时按包名平铺，仅兼容旧调用。
 * 这里不再兜底写死作者机器路径；解析顺序见 resolveStageRoot()。
 */
export const DEFAULT_STAGE_DIR = process.env.DSH_GATE_STAGE_DIR || null

/** 与 config.offlineStageDir 相同的规则：<root>\config → <root>，否则 DSH_HOME 本身。 */
function defaultStageRoot(hostDshHome) {
  if (!hostDshHome) return ''
  const home = path.resolve(hostDshHome)
  return path.basename(home).toLowerCase() === 'config' ? path.dirname(home) : home
}

function resolveStageRoot(config, args) {
  const root =
    args.stageRoot ||
    config?.offlineStageDir ||
    DEFAULT_STAGE_DIR ||
    defaultStageRoot(config?.hostDshHome)
  return root ? path.resolve(root) : ''
}

/**
 * 中转目录内的相对路径。
 *
 * - 带 scope 的包名：@scope/pkg → @scope/pkg
 * - 无 scope 的包名：必须显式给 designer（插件设计者），否则按包名平铺（仅兼容旧调用）
 */
export function stagingRel(name, designer) {
  const parts = String(name).split('/')
  if (parts.length === 2 && parts[0].startsWith('@')) return parts
  const scope = designer ? '@' + String(designer).replace(/^@/, '') : ''
  return scope ? [scope, parts[0]] : parts
}

/** 复制到中转目录时跳过的条目：依赖、版本库、测试产物，以及沙盒自己的运行数据。 */
const STAGE_SKIP = new Set(['node_modules', '.git', '.sandbox-gate', '_upload', 'gen', 'images'])

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * 把插件目录复制到中转目录（默认 <DSH 安装根>/@<设计者>/<插件>），返回副本目录。
 *
 * 设计工作区（插件源码目录）只读：绝不能把 `node_modules/<name>` 直接 link 到那里，
 * 否则改源码 = 改线上安装、卸载时也只删链接不删源码、桌面壳还会把工作区当悬空依赖处理。
 * 统一先复制成“插件本体副本”，再从副本 link。
 */
export function stagePlugin(config, args = {}) {
  const name = String(args.name || '')
  const sourceDir = args.sourceDir ? path.resolve(args.sourceDir) : ''
  if (!name || !sourceDir) return { ok: false, error: '需要 name 与 sourceDir' }
  if (!fs.existsSync(path.join(sourceDir, 'package.json'))) {
    return { ok: false, error: `源目录不像一个包（缺 package.json）：${sourceDir}` }
  }
  const sourcePkg = readJson(path.join(sourceDir, 'package.json'))
  if (sourcePkg?.name !== name) {
    return {
      ok: false,
      error: `源目录包名不一致：要装 ${name}，目录里是 ${sourcePkg?.name || '<未知>'}`,
    }
  }

  const stageRoot = resolveStageRoot(config, args)
  if (!stageRoot) {
    return { ok: false, error: '需要中转目录：给 stageRoot / config.offlineStageDir / DSH_GATE_STAGE_DIR' }
  }
  // 子目录与 profile 规则一致：@<设计者>/<插件>
  const dest = path.join(stageRoot, ...stagingRel(name, args.designer))
  if (dest.toLowerCase() === sourceDir.toLowerCase()) {
    return { ok: false, error: `源目录就是中转目录本身，不能复制自己：${sourceDir}` }
  }
  if (isInside(sourceDir, dest) || isInside(dest, sourceDir)) {
    return {
      ok: false,
      error: `源目录与中转目录互相包含（${sourceDir} ↔ ${dest}），请把中转目录放在工作区之外`,
    }
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true })
  if (fs.existsSync(dest) || isDanglingLink(dest)) rmrf(dest) // rmrf 不跟随 reparse point
  ensureDir(dest)
  copyTree(sourceDir, dest, { filter: (from, entry) => !STAGE_SKIP.has(entry.name) })

  const stagedPkg = readJson(path.join(dest, 'package.json'))
  if (stagedPkg?.name !== name) {
    return { ok: false, error: `复制后校验失败：副本里 package.json 不是 ${name}`, dest }
  }
  return { ok: true, dest, from: sourceDir, name, version: stagedPkg?.version || null }
}

function posixSpec(targetDir) {
  return `link:${path.resolve(targetDir).replace(/\\/g, '/')}`
}

function lockVersion(profileDir, targetDir) {
  return `link:${path.relative(profileDir, path.resolve(targetDir)).replace(/\\/g, '/')}`
}

function entryPath(files, name) {
  return path.join(files.nodeModulesDir, ...String(name).split('/'))
}

function pointsTo(entry, targetDir) {
  try {
    return fs.realpathSync(entry).toLowerCase() === fs.realpathSync(targetDir).toLowerCase()
  } catch {
    return false
  }
}

/**
 * 在 lockfile 的 importers['.'].dependencies 里新增/替换一条 link 依赖。
 * 只做行级文本编辑，保持文件其余部分原样；结构不认识时返回 null 交给调用方告警。
 */
export function upsertLockfileImporter(text, { name, specifier, version }) {
  const lines = text.split('\n')
  const quoted = name.startsWith('@') ? `'${name}'` : name
  const block = [`      ${quoted}:`, `        specifier: ${specifier}`, `        version: ${version}`]
  let inImporters = false
  let dotIndent = -1
  let importerEnd = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!inImporters) {
      if (/^importers:\s*$/.test(line)) inImporters = true
      continue
    }
    if (/^\S/.test(line) && !/^importers:/.test(line)) break
    const dot = /^(\s+)\.:\s*$/.exec(line)
    if (dot) {
      dotIndent = dot[1].length
      continue
    }
    if (dotIndent < 0) continue
    // importer 块结束：下一个不为空且缩进 <= "." 行的行
    const indent = /^(\s*)/.exec(line)?.[1].length ?? 0
    if (line.trim() !== '' && indent <= dotIndent) {
      importerEnd = i
      break
    }
    // 内联空依赖表：dependencies: {}
    const inline = /^(\s+)dependencies:\s*\{\}\s*$/.exec(line)
    if (inline) {
      lines.splice(i, 1, `${inline[1]}dependencies:`)
      lines.splice(i + 1, 0, ...block)
      return lines.join('\n')
    }
    const deps = /^(\s+)dependencies:\s*$/.exec(line)
    if (deps && deps[1].length > dotIndent) {
      const depsIndent = deps[1].length
      // 已有同名条目则就地替换三行；否则按包名排序插入（与 pnpm 写出的顺序一致）
      let insertAt = -1
      for (let j = i + 1; j < lines.length; j += 1) {
        const rawIndent = /^(\s*)/.exec(lines[j])?.[1].length ?? 0
        if (lines[j].trim() === '') continue
        if (rawIndent <= depsIndent) {
          if (insertAt < 0) insertAt = j
          break
        }
        const key = /^(\s+)(?:'([^']+)'|([^:\s]+)):\s*$/.exec(lines[j])
        if (!key || key[1].length !== depsIndent + 2) continue
        const keyName = key[2] || key[3]
        if (keyName === name) {
          lines.splice(j, 3, ...block)
          return lines.join('\n')
        }
        if (insertAt < 0 && keyName > name) insertAt = j
      }
      lines.splice(insertAt < 0 ? i + 1 : insertAt, 0, ...block)
      return lines.join('\n')
    }
  }
  // importer 里没有 dependencies 段：在 "." 块末尾补一段
  if (dotIndent >= 0 && importerEnd > 0) {
    const pad = ' '.repeat(dotIndent + 2)
    lines.splice(importerEnd, 0, `${pad}dependencies:`, ...block)
    return lines.join('\n')
  }
  return null
}

/**
 * 文件级安装主流程。
 * @param config 主机定位后的配置（hostProfileDir / hostDshHome）
 * @param paths 沙盒路径（只用于备份目录与日志）
 * @param args {name, targetDir?, sourceDir?, stageRoot?, designer?, spec?, bundle?, dryRun?}
 *   - 给 sourceDir：先复制到中转目录，再从副本 link（推荐，设计目录永远只读）
 *   - 只给 targetDir：直接 link 该目录（调用方必须保证它不是设计工作区）
 */
export function installOffline(config, paths, args = {}) {
  const name = String(args.name || '')
  let targetDir = args.targetDir ? path.resolve(args.targetDir) : ''
  if (!name) return { ok: false, mode: 'offline', error: '需要 name' }

  let staged = null
  if (args.sourceDir) {
    if (args.dryRun) {
      // dryRun 不复制：只算中转路径，出计划
      const stageRoot = resolveStageRoot(config, args)
      const planned = path.join(stageRoot, ...stagingRel(name, args.designer))
      targetDir = planned
      staged = { from: path.resolve(args.sourceDir), dir: planned, version: null, planned: true }
    } else {
      const stage = stagePlugin(config, {
        name,
        sourceDir: args.sourceDir,
        stageRoot: args.stageRoot,
        designer: args.designer,
      })
      if (!stage.ok) {
        return { ok: false, mode: 'offline', error: `复制到中转目录失败：${stage.error}` }
      }
      targetDir = stage.dest
      staged = { from: stage.from, dir: stage.dest, version: stage.version }
    }
  } else if (!targetDir) {
    return { ok: false, mode: 'offline', error: '需要 targetDir，或给 sourceDir 由工具复制到中转目录' }
  }

  const files = profileFiles(config)
  if (!fs.existsSync(files.pkgFile)) {
    return { ok: false, mode: 'offline', error: `profile 缺少 package.json：${files.pkgFile}` }
  }
  let targetPkg = null
  if (!staged?.planned) {
    if (!fs.existsSync(path.join(targetDir, 'package.json'))) {
      return { ok: false, mode: 'offline', error: `目标目录不像一个包（缺 package.json）：${targetDir}` }
    }
    targetPkg = readJson(path.join(targetDir, 'package.json'))
    if (targetPkg?.name !== name) {
      return {
        ok: false,
        mode: 'offline',
        error: `目标包名不一致：profile 要装 ${name}，目录里是 ${targetPkg?.name || '<未知>'}`,
      }
    }
  } else {
    // dryRun 计划：源目录已校验过包名（stagePlugin 的等价检查）
    const srcPkg = readJson(path.join(path.resolve(args.sourceDir), 'package.json'))
    if (srcPkg?.name !== name) {
      return {
        ok: false,
        mode: 'offline',
        error: `源目录包名不一致：要装 ${name}，目录里是 ${srcPkg?.name || '<未知>'}`,
      }
    }
    targetPkg = srcPkg
  }

  const spec = String(args.spec || posixSpec(targetDir))
  if (!/^(link|file):/.test(spec)) {
    return { ok: false, mode: 'offline', error: `文件级安装只接受 link:/file: 目录依赖（收到 ${spec}）` }
  }

  const pkg = readJson(files.pkgFile) || {}
  const changes = { dep: null, depSection: null, bundles: false, nodeModules: false, lockfile: null }
  const warnings = []
  const wantsBundle = args.bundle !== false && Boolean(targetPkg?.dsh?.bundle)
  const before = {
    spec: DEP_SECTIONS.map((section) => pkg[section]?.[name]).find(Boolean) || null,
    bundles: Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.length : 0,
  }

  if (args.dryRun) {
    return {
      ok: true,
      mode: 'offline',
      dryRun: true,
      packageName: name,
      spec,
      targetDir,
      staged,
      bundle: wantsBundle,
      plan: [
        `dependencies["${name}"] = ${spec}`,
        wantsBundle ? 'dsh.profile.bundles += ' + name : '不动 dsh.profile.bundles',
        `node_modules/${name} → junction ${targetDir}`,
        fs.existsSync(files.lockFile) ? 'pnpm-lock.yaml 补 importers[.].dependencies 条目' : '无 lockfile：跳过',
      ],
      currentlyInstalled: inspectPackage(config, name),
    }
  }

  const runLog = `${nowIso().replace(/[:.]/g, '-')}-${runId('offline-install')}`
  const { backupDir } = backupProfileFiles(config, paths, runLog, files)

  // 1) dependencies + bundles
  const section = DEP_SECTIONS.find((s) => pkg[s]?.[name] !== undefined) || 'dependencies'
  pkg[section] = pkg[section] || {}
  pkg[section][name] = spec
  changes.dep = spec
  changes.depSection = section
  if (wantsBundle) {
    const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
    if (!bundles.some((entry) => (typeof entry === 'string' ? entry : entry?.name) === name)) {
      pkg.dsh = pkg.dsh || {}
      pkg.dsh.profile = pkg.dsh.profile || {}
      pkg.dsh.profile.bundles = [...bundles, name]
      changes.bundles = true
    }
  }
  writeJsonAtomic(files.pkgFile, pkg)

  // 2) node_modules junction
  const entry = entryPath(files, name)
  ensureDir(path.dirname(entry))
  if (fs.existsSync(entry) || isDanglingLink(entry)) {
    if (pointsTo(entry, targetDir)) {
      changes.nodeModules = 'already-linked'
    } else {
      rmrf(entry)
      junction(targetDir, entry)
      changes.nodeModules = 'replaced'
    }
  } else {
    junction(targetDir, entry)
    changes.nodeModules = 'created'
  }
  if (!pointsTo(entry, targetDir)) {
    return {
      ok: false,
      mode: 'offline',
      error: `node_modules 入口建好了但解析不到目标目录：${entry}`,
      targetDir,
      staged,
      backupDir,
      changes,
      warnings,
    }
  }

  // 3) lockfile
  if (fs.existsSync(files.lockFile)) {
    const text = fs.readFileSync(files.lockFile, 'utf8')
    const next = upsertLockfileImporter(text, {
      name,
      specifier: spec,
      version: lockVersion(files.dir, targetDir),
    })
    if (next === null) {
      warnings.push('lockfile 结构不认识，未补 importers 条目；下次 pnpm install 会重算')
    } else if (next !== text) {
      writeTextAtomic(files.lockFile, next)
      changes.lockfile = 'updated'
    } else {
      changes.lockfile = 'unchanged'
    }
  } else {
    warnings.push('profile 没有 pnpm-lock.yaml，跳过 lockfile')
  }

  const installed = inspectPackage(config, name)
  const ok = Boolean(installed.dep && installed.nodeModules)
  if (!ok) warnings.push('安装后复核未通过：依赖或 node_modules 入口缺失')
  return {
    ok,
    mode: 'offline',
    packageName: name,
    version: targetPkg?.version || null,
    spec,
    targetDir,
    staged,
    backupDir,
    changes,
    before,
    installed,
    warnings,
    reason: ok
      ? '文件级安装完成（未跑 pnpm）；重启 DSH 后生效'
      : '文件级安装后复核未通过，见 installed 字段',
  }
}
