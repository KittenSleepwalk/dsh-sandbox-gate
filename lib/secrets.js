import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureDir, nowIso } from './util.js'

/**
 * 凭据搬运：只做“源文件 → 沙盒内目标”的字节级复制。
 *
 * 设计约束（重要）：
 * - 本模块的任何返回值都不得包含凭据内容；只报字节数、sha256 前 16 位、备份路径。
 * - 目标路径必须经过 GatePaths.check：只能落在 sandboxRoot 内，且不得是主机 DSH home / 主机 profile。
 * - 不解析 YAML，不打印、不比较明文。schema 见 @deepseek-ai/dsh-credentials-local README：
 *   `version: 1` + `refs:`（环境变量名 → 值）+ `records:`（`<owner>/<id>` → kind api-key/grant）。
 */

export function credentialsSource(config) {
  return path.join(config.hostDshHome, '.credentials.yaml')
}

export function credentialsTarget(config) {
  return path.join(config.sandboxRoot, 'data', 'dsh-home', '.credentials.yaml')
}

export function credentialsTargetIn(paths) {
  return paths.check(path.join(paths.sandboxHome(), '.credentials.yaml'))
}

/** 只回元数据，永远不返回文件内容。 */
export function credentialsMeta(file) {
  if (!file || !fs.existsSync(file)) return { exists: false, path: file || null }
  const stat = fs.statSync(file)
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16)
  return { exists: true, path: file, bytes: stat.size, mtime: stat.mtime.toISOString(), sha256_16: hash }
}

/**
 * 把主机凭据文件复制进沙盒。覆盖前先备份目标（`.bak-<时间戳>`）。
 * options.source / options.target 可显式指定；两者都只接受路径字符串。
 */
export function copyCredentials(paths, config, options = {}) {
  const log = options.log || (() => {})
  const source = path.resolve(options.source || credentialsSource(config))
  const target = paths.check(options.target || credentialsTarget(config))
  if (source.toLowerCase() === target.toLowerCase()) {
    return { ok: false, error: '源与目标是同一个文件，拒绝复制', source, target }
  }
  if (!fs.existsSync(source)) {
    return { ok: false, error: `凭据源不存在：${source}`, source, target }
  }
  const src = credentialsMeta(source)
  if (!src.bytes) {
    return { ok: false, error: '凭据源为空文件，拒绝复制（会让沙盒丢失全部凭据）', source, target }
  }
  ensureDir(path.dirname(target))
  let backup = null
  const before = credentialsMeta(target)
  if (before.exists) {
    backup = `${target}.bak-${nowIso().replace(/[:.]/g, '-')}`
    fs.copyFileSync(target, backup)
  }
  fs.copyFileSync(source, target)
  const after = credentialsMeta(target)
  const ok = after.exists && after.bytes === src.bytes && after.sha256_16 === src.sha256_16
  log(`凭据已复制：${src.bytes} bytes，sha256:${src.sha256_16}（目标备份：${backup || '无'}）`)
  return {
    ok,
    source: { path: source, bytes: src.bytes, sha256_16: src.sha256_16, mtime: src.mtime },
    target: { path: target, bytes: after.bytes, sha256_16: after.sha256_16, mtime: after.mtime },
    backup,
    replaced: before.exists,
    note: '返回值只含元数据；凭据内容未读取进上下文。',
  }
}

/** 基线/运行副本：从主机 home 播种，缺失即跳过并告警，不阻塞其它步骤。 */
export function seedCredentialsInto(paths, config, homeDir, log = () => {}) {
  const source = credentialsSource(config)
  const target = paths.check(path.join(homeDir, '.credentials.yaml'))
  if (!fs.existsSync(source)) {
    return { ok: false, skipped: true, reason: `主机没有凭据文件：${source}`, target }
  }
  const result = copyCredentials(paths, config, { source, target, log })
  return result.ok ? { ...result, seeded: true } : { ...result, skipped: true }
}
