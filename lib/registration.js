/**
 * 主机本地依赖的注册形态检查。
 *
 * 桌面壳（Tauri）启动时会清理“目标不是目录”的本地依赖：
 * `link:` / `file:` 的 target 不存在，或存在但是普通文件（典型：`file:*.tgz`），
 * 都会被当成孤儿预设从 profile manifest 里静默移除。插件随后在 UI 里消失，
 * 看起来像“没装成功”，实际是注册形态活不过下一次启动。
 *
 * 本模块只做这一项检查（ORPHAN_PRONE_LOCAL_DEP）；它也是沙盒里唯一的自动修复项：
 * 检测到问题时，用已安装的 node_modules 目录复制到持久中转目录，再改写为目录依赖。
 * 其他检查项（缺 bundle、patch 引用、node_modules 入口等）只报告，不在这里修。
 */
import fs from 'node:fs'
import path from 'node:path'
import { readJson, nowIso } from './util.js'
import { profileFiles } from './uninstall.js'
import { installOffline } from './offline-install.js'

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies']
const LOCAL_SPEC = /^(link|file):/i

function specTarget(profileDir, spec) {
  return path.resolve(profileDir, String(spec).slice('link:'.length))
}

/** 已安装的 node_modules 入口是否是一个可复制的包目录。 */
function installedSource(config, name) {
  const files = profileFiles(config)
  const entry = path.join(files.nodeModulesDir, ...String(name).split('/'))
  let dir
  try {
    dir = fs.realpathSync(entry)
  } catch {
    return null
  }
  try {
    if (!fs.statSync(dir).isDirectory()) return null
  } catch {
    return null
  }
  const pkg = readJson(path.join(dir, 'package.json'))
  if (pkg?.name !== name) return null
  return { dir, version: pkg.version || null }
}

/**
 * 只读检查：返回所有会被桌面壳启动清理的本地依赖。
 * 不写 profile，不启动进程。
 */
export function checkLocalRegistration(config) {
  const files = profileFiles(config)
  const pkg = readJson(files.pkgFile) || {}
  const issues = []
  for (const section of DEP_SECTIONS) {
    for (const [name, spec] of Object.entries(pkg[section] || {})) {
      if (!LOCAL_SPEC.test(String(spec))) continue
      const target = specTarget(files.dir, spec)
      let stat = null
      try {
        stat = fs.statSync(target)
      } catch {
        /* target 不存在 */
      }
      if (stat?.isDirectory()) continue
      const source = installedSource(config, name)
      issues.push({
        code: 'ORPHAN_PRONE_LOCAL_DEP',
        name,
        section,
        spec: String(spec),
        target,
        targetKind: stat ? 'file' : 'missing',
        reason: stat
          ? '依赖目标存在但不是目录（桌面壳启动会当孤儿预设静默卸载）'
          : '依赖目标不存在（桌面壳启动会当孤儿预设静默卸载）',
        recoverable: Boolean(source),
        sourceDir: source?.dir || null,
        installedVersion: source?.version || null,
      })
    }
  }
  return {
    ok: issues.length === 0,
    checkedAt: nowIso(),
    profileDir: files.dir,
    issues,
    repairable: issues.filter((i) => i.recoverable).length,
  }
}

/**
 * 修复唯一允许自动修复的注册问题：
 * 把已安装目录复制到持久中转目录，写回目录型依赖并重建 node_modules 入口。
 * 没有可复制来源的条目只记入 failed，不改 profile。
 */
export function repairLocalRegistration(config, paths, options = {}) {
  const before = checkLocalRegistration(config)
  const repaired = []
  const failed = []
  for (const issue of before.issues) {
    if (!issue.sourceDir) {
      failed.push({ ...issue, error: '找不到可复制的已安装目录，未自动修复' })
      continue
    }
    const result = installOffline(config, paths, {
      name: issue.name,
      sourceDir: issue.sourceDir,
      stageRoot: config.offlineStageDir || undefined,
      designer: options.designer,
      bundle: true,
    })
    if (result.ok) {
      repaired.push({
        name: issue.name,
        from: issue.spec,
        to: result.spec,
        targetDir: result.targetDir,
        stagedDir: result.staged?.dir || result.targetDir,
        sourceDir: issue.sourceDir,
        backupDir: result.backupDir || null,
      })
    } else {
      failed.push({ ...issue, error: result.error || result.reason || '文件级修复失败' })
    }
  }
  const after = checkLocalRegistration(config)
  return {
    ok: after.ok,
    changed: repaired.length > 0,
    before,
    after,
    repaired,
    failed,
  }
}
