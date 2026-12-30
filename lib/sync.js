import fs from 'node:fs'
import path from 'node:path'
import { readJson, writeJsonAtomic, junction, rmrf, runId, nowIso, exec, cleanEnv } from './util.js'
import { calibrate } from './host.js'
import { ensureCore } from './baseline.js'
import { syncLiveProfile, parityReport } from './parity.js'
import { copyCredentials, credentialsTarget } from './secrets.js'

/** 从核心 lockfile 提取 @deepseek-ai/dsh@<version> 的 integrity（取不到返回 null）。 */
export function coreIntegrity(coreDir, version) {
  const lock = path.join(coreDir, 'pnpm-lock.yaml')
  if (!fs.existsSync(lock)) return null
  try {
    const text = fs.readFileSync(lock, 'utf8')
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`['"]?@deepseek-ai/dsh@${escaped}['"]?\\s*:\\s*\\n\\s*resolution:\\s*\\{[^\\n]*integrity:\\s*(sha512-[A-Za-z0-9+/=]+)`)
    const m = text.match(re)
    return m ? m[1] : null
  } catch {
    return null
  }
}

async function nodeVersion(nodeExe) {
  if (!fs.existsSync(nodeExe)) return null
  try {
    const result = await exec(nodeExe, ['--version'], { timeout: 15000, env: cleanEnv() })
    return result.ok ? result.stdout.trim().replace(/^v/, '') : null
  } catch {
    return null
  }
}

function semverParts(v) {
  const m = String(v).match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' } : null
}

function cmpPre(a, b) {
  if (!a && !b) return 0
  if (!a) return 1
  if (!b) return -1
  const pa = a.split('.')
  const pb = b.split('.')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i]
    const y = pb[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) - Number(y)
    if (nx) return -1
    if (ny) return 1
    return x < y ? -1 : 1
  }
  return 0
}

function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] - b.nums[i]
  return cmpPre(a.pre, b.pre)
}

/** 简易 engines 判定：支持 `^` / `>=` / `>` / `<=` / `<` / `=`（含预发布版本号），`||` 取或。 */
export function enginesSatisfied(version, range) {
  const v = semverParts(version)
  if (!v) return true
  if (!range) return true
  for (const alt of String(range).split('||').map((s) => s.trim()).filter(Boolean)) {
    let ok = true
    for (const part of alt.split(/\s+/)) {
      const m = part.match(/^(>=|>|<=|<|\^|=)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/)
      if (!m) continue
      const target = semverParts(m[2])
      const op = m[1] || '='
      const c = cmp(v, target)
      if (op === '>=' && c < 0) ok = false
      else if (op === '>' && c <= 0) ok = false
      else if (op === '<=' && c > 0) ok = false
      else if (op === '<' && c >= 0) ok = false
      else if (op === '=' && c !== 0) ok = false
      else if (op === '^') {
        // npm caret：>0 主版本同主；0.x 同主次；0.0.x 同补丁；下界 >= target。
        const [maj, min, pat] = target.nums
        if (c < 0) ok = false
        else if (maj > 0 && v.nums[0] !== maj) ok = false
        else if (maj === 0 && min > 0 && (v.nums[0] !== 0 || v.nums[1] !== min)) ok = false
        else if (maj === 0 && min === 0 && (v.nums[0] !== 0 || v.nums[1] !== 0 || v.nums[2] !== pat)) ok = false
      }
    }
    if (ok) return true
  }
  return false
}

/** 对齐门禁读取的元数据：scripts/manifest.json 的 dsh 版本/integrity、install.json 的 dshVersion。 */
export async function alignRuntimeMetadata(config, version, coreDir, log = () => {}) {
  const warnings = []
  const manifestPath = path.join(config.sandboxRoot, 'scripts', 'manifest.json')
  const manifest = readJson(manifestPath, null)
  if (manifest && manifest.deepseekHarness) {
    if (manifest.deepseekHarness.version !== version) {
      const integrity = coreIntegrity(coreDir, version)
      const next = { version, integrity: integrity || manifest.deepseekHarness.integrity }
      if (!integrity) warnings.push(`核心 lockfile 中未找到 @deepseek-ai/dsh@${version} 的 integrity，保留旧 integrity 值`)
      manifest.deepseekHarness = { ...manifest.deepseekHarness, ...next }
      writeJsonAtomic(manifestPath, manifest)
      log(`scripts/manifest.json 已对齐 dsh ${version}`)
    }
  }
  const installPath = path.join(config.sandboxRoot, 'state', 'windows-x64', 'install.json')
  const install = readJson(installPath, null)
  if (install && install.dshVersion !== version) {
    writeJsonAtomic(installPath, { ...install, dshVersion: version })
    log(`install.json 已对齐 dsh ${version}`)
  }
  // node engines 检查（仅告警；实际启动以测试为准）
  try {
    const corePkg = readJson(path.join(coreDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), {})
    const engine = corePkg.engines && corePkg.engines.node
    const nodeExe = path.join(config.sandboxRoot, 'runtimes', 'windows-x64', 'node', 'node.exe')
    const nv = await nodeVersion(nodeExe)
    if (engine && nv && !enginesSatisfied(nv, engine)) {
      warnings.push(`沙盒 node v${nv} 不满足核心 engines.node ${engine}`)
    }
  } catch {
    /* ignore */
  }
  return warnings
}

/** 把沙盒 runtime 的 dsh junction 对齐到 gate 持有的主机同版本核心（不删真实目录）。 */
export async function syncRuntimeCore(paths, config, version, coreDir, log = () => {}) {
  const runtimeDir = path.join(config.sandboxRoot, 'runtimes', 'windows-x64')
  const link = path.join(runtimeDir, 'dsh')
  const resolved = path.resolve(coreDir)
  let catalogLink = null
  try {
    catalogLink = fs.realpathSync(link)
  } catch {
    catalogLink = null
  }
  let targetReal = resolved
  try {
    targetReal = fs.realpathSync(resolved)
  } catch {
    /* core 尚未安装时由调用方先 ensureCore */
  }
  const warnings = []
  if (catalogLink && path.resolve(catalogLink).toLowerCase() === path.resolve(targetReal).toLowerCase()) {
    warnings.push(...(await alignRuntimeMetadata(config, version, resolved, log)))
    return { ok: true, changed: false, target: resolved, warnings }
  }
  fs.mkdirSync(runtimeDir, { recursive: true })
  const id = runId('rt')
  const tmp = path.join(runtimeDir, `.dsh-next-${id}`)
  const prev = path.join(runtimeDir, `.dsh-prev-${id}`)
  junction(resolved, tmp)
  let moved = false
  try {
    if (fs.existsSync(link) || isLink(link)) {
      fs.renameSync(link, prev)
      moved = true
    }
    fs.renameSync(tmp, link)
  } catch (error) {
    try {
      if (fs.existsSync(tmp)) rmrf(tmp)
      if (moved && !fs.existsSync(link) && fs.existsSync(prev)) fs.renameSync(prev, link)
    } catch {
      /* best effort rollback */
    }
    return { ok: false, error: '切换沙盒 runtime 核心失败：' + String(error.message || error) }
  }
  if (moved) {
    try {
      const st = fs.lstatSync(prev)
      if (st.isSymbolicLink()) {
        fs.unlinkSync(prev)
      } else {
        // 真实目录：保留为 dsh.<版本>，绝不删除
        const ver = readJson(path.join(prev, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), {}).version || id
        const keep = path.join(runtimeDir, `dsh.${ver}`)
        if (!fs.existsSync(keep)) fs.renameSync(prev, keep)
        else log(`旧 runtime 真实目录保留在 ${prev}`)
      }
    } catch (error) {
      warnings.push('清理旧 runtime 链接失败：' + String(error.message || error))
    }
  }
  warnings.push(...(await alignRuntimeMetadata(config, version, resolved, log)))
  log(`沙盒 runtime dsh -> ${resolved}`)
  return { ok: true, changed: true, target: resolved, warnings }
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 进入沙盒前的强制同步：重新校准主机 → 对齐核心 → 对齐 runtime → 同步 live profile（补缺 + 禁用 extra + 清 canary/旧 override）
 * → 凭据缺失时按字节播种 → 自动对账基线镜像。任一步失败返回 ok:false（调用方应 blocked，不启动沙盒）。
 */
export async function prepareSandbox(paths, config, options = {}) {
  const log = options.log || (() => {})
  const owner = options.owner || 'sync'
  paths.ensureLayout()
  let locked = false
  if (!options.lockHeld) {
    const { acquireLock, releaseLock } = await import('./state.js')
    const got = acquireLock(paths, owner)
    if (!got.ok) return { ok: false, stage: 'lock', blockedReason: `门禁锁被占用（${got.owner || '未知'}）`, lock: got }
    locked = true
  }
  try {
    const inventory = calibrate(paths, config)
    const version = inventory.host.coreVersion
    const core = await ensureCore(paths, config, version, log)
    if (!core.ok) return { ok: false, stage: 'core', inventory, blockedReason: core.error || `核心 ${version} 安装失败`, core }
    const runtime = await syncRuntimeCore(paths, config, version, core.dir, log)
    if (!runtime.ok) return { ok: false, stage: 'runtime', inventory, core, blockedReason: runtime.error }

    const profile = await syncLiveProfile(paths, config, { inventory, log })
    if (!profile.ok) return { ok: false, stage: 'profile', inventory, core, runtime, profile, blockedReason: 'live profile 同步后仍不一致', parity: profile.parity }

    // 凭据缺失时按字节播种（不覆盖已有凭据，不打印内容）。
    let credentials = { ok: true, skipped: true, reason: 'already-present' }
    if (!fs.existsSync(credentialsTarget(config))) {
      credentials = copyCredentials(paths, config, { log })
      if (!credentials.ok) log(`凭据未播种：${credentials.error || '未知原因'}`)
    }

    const { ensureBaseline } = await import('./pipeline.js')
    const baseline = await ensureBaseline(paths, config, inventory, { log })
    if (!baseline.ok) return { ok: false, stage: 'baseline', inventory, core, runtime, profile, credentials, baseline, blockedReason: baseline.error || '基线镜像对账失败' }

    // 同步完成后再次确认 parity（含 extraEnabled/canary）。
    const parity = parityReport(paths, config, inventory)
    if (!parity.ok) return { ok: false, stage: 'verify', inventory, core, runtime, profile, baseline, parity, blockedReason: '同步后 parity 校验未通过' }
    return { ok: true, at: nowIso(), inventory, core, runtime, profile, credentials, baseline, parity }
  } catch (error) {
    return { ok: false, stage: 'exception', blockedReason: String(error.message || error) }
  } finally {
    if (locked) {
      const { releaseLock } = await import('./state.js')
      releaseLock(paths, owner)
    }
  }
}
