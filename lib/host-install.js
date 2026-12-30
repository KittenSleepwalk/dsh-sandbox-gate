import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sandboxNode, sandboxPnpmCli } from './config.js'
import { auditCandidate } from './audit.js'
import { findReceipt, appendHostInstall, readHostInstalls } from './state.js'
import { exec, sha256File, nowIso, ensureDir, runId, cleanEnv } from './util.js'
import { installOffline, stagingRel, DEFAULT_STAGE_DIR } from './offline-install.js'
import { repairLocalRegistration } from './registration.js'

/**
 * 主机安装：唯一允许写主机 profile 的路径。
 *
 * 前置条件（缺一不可）：
 *  1. 对应包/版本存在 install_test 产生的 verdict=pass 凭证；
 *  2. 本次安装 spec 与凭证一致（path 候选还要 contentHash 一致，防止测完又改）；
 *  3. 调用方显式传入 confirm，且值等于包名（给用户/agent 一次明确确认的机会）。
 *
 * 本函数不重启主机 DSH；安装完成后返回 needsRestart=true。
 *
 * Electron 管理的 desktop profile（DSH 0.2.2+）会拒绝 dsh CLI 写入：此时本函数不硬来，
 * 返回 installMode='handoff' + handoff.target，由 Electron 的 plugin_manager 落盘
 * （spec 候选交 name@version；path 候选交 .dsh/plugin-archives 里的 tarball）。
 */

/**
 * Electron 桌面版独占的 profile：dsh CLI 一律拒绝写入（managed exclusively），
 * 落盘只能交回 App 自己的 plugin_manager。在调 CLI 之前就判断，别去敲错的门。
 */
function isElectronOwnedProfile(profileDir) {
  return (
    fs.existsSync(path.join(profileDir, '.harness.pid')) ||
    fs.existsSync(path.join(profileDir, '.plugin-manager'))
  )
}

function readHostProfile(config) {
  const file = path.join(config.hostProfileDir, 'package.json')
  return { file, pkg: JSON.parse(fs.readFileSync(file, 'utf8')) }
}

export async function previewHostInstall(paths, config, args = {}) {
  if (!args.path && !args.spec) return { ok: false, error: '需要 path 或 spec' }
  const audit = await auditCandidate(paths, config, { path: args.path, spec: args.spec })
  if (!audit.dir) return { ok: false, error: '无法解析候选包目录', findings: audit.findings }
  const receipt = findReceipt(paths, { packageName: audit.name, version: audit.version })
  const hashOk = !args.path || !receipt?.contentHash || receipt.contentHash === audit.contentHash
  return {
    ok: Boolean(receipt && hashOk),
    packageName: audit.name,
    version: audit.version,
    contentHash: audit.contentHash,
    auditVerdict: audit.verdict,
    hasReceipt: Boolean(receipt),
    receipt: receipt
      ? { runId: receipt.runId, verdict: receipt.verdict, version: receipt.version, at: receipt.recordedAt }
      : null,
    contentUnchanged: hashOk,
    needsConfirm: audit.name,
    error: !receipt
      ? '没有 verdict=pass 凭证：先调用 sandbox_gate_install_test'
      : !hashOk
        ? '候选内容在测试后发生变化：必须重新 install_test'
        : null,
  }
}

export async function hostInstall(paths, config, args = {}) {
  const preview = await previewHostInstall(paths, config, args)
  if (!preview.ok) return { ok: false, ...preview }
  if (args.confirm !== preview.packageName) {
    return {
      ok: false,
      error: `必须确认安装：confirm 应等于包名 ${preview.packageName}（当前：${args.confirm ?? '未提供'}）`,
      preview,
    }
  }

  // 安装成功后只补一项检查：本地依赖必须指向目录，否则桌面壳下次启动会当孤儿清掉。
  // 这是沙盒唯一的自动修复项；其他检查失败不在这里掩盖。
  const finalize = (result) => {
    if (result?.ok !== true || result?.installed === false) return result
    try {
      return { ...result, registration: repairLocalRegistration(config, paths) }
    } catch (error) {
      return {
        ...result,
        registration: { ok: false, changed: false, error: String(error?.message || error) },
      }
    }
  }

  // 文件级安装：pnpm / Electron plugin_manager 都失败时的兜底。
  // 与卸载的 offline 层对称：不跑 pnpm、不联网、不碰供应链校验，直接改 profile 四处。
  if (args.mode === 'offline') return finalize(offlineInstallHost(paths, config, args, preview))

  // mode=auto 的兜底：pnpm（pack 或 plugin add）没成功时，自动转文件级安装，
  // 语义等同再次调用 mode="offline"——复制到中转目录再 link，不再需要用户/agent 手动二次调用。
  const offlineAfter = (detail) => {
    const res = offlineInstallHost(paths, config, { ...args, mode: 'offline', autoFallback: true }, preview)
    return finalize({
      ...res,
      autoFallback: true,
      pnpm: detail,
      reason: res.ok
        ? `pnpm 未成功（${detail.stage}），已自动转文件级安装：插件本体复制到中转目录后 link，重启 DSH 后生效`
        : `pnpm 未成功（${detail.stage}），文件级安装也失败：${res.error || res.reason}`,
    })
  }

  const { file: profileFile, pkg: beforePkg } = readHostProfile(config)
  const beforeHash = sha256File(profileFile)

  // 用户要求“完整安装，不用 link 安装”：本地目录先用 pnpm pack 打成 tarball，
  // 再把 tarball 装进主机 profile。tarball 会复制到主机 .dsh/plugin-archives 留档，
  // 这样 node_modules 里是真实包内容，删掉候选源码目录也不影响已安装插件。
  let spec
  let tarball = null
  if (args.path) {
    const src = path.resolve(args.path)
    const tmp = path.join(paths.gate, 'tmp', `pack-${runId()}`)
    ensureDir(tmp)
    const packed = await exec(sandboxNode(config), [sandboxPnpmCli(config), 'pack', '--pack-destination', tmp], {
      cwd: src,
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 5 * 60 * 1000,
    })
    if (!packed.ok) {
      if (args.path) {
        return offlineAfter({ stage: 'pack', exitCode: packed.code, stderrTail: packed.stderr.slice(-2000) })
      }
      return { ok: false, error: `pnpm pack 失败（exit=${packed.code}）：${packed.stderr.slice(-2000)}` }
    }
    const name = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'))
    if (!name) return { ok: false, error: 'pnpm pack 未产出 .tgz' }
    const archiveDir = path.join(config.hostDshHome, 'plugin-archives')
    ensureDir(archiveDir)
    tarball = path.join(archiveDir, name)
    fs.copyFileSync(path.join(tmp, name), tarball)
    // 存档旁写一份元数据：Electron 的 plugin_manager 只能拿到 tarball 路径，
    // 守卫据此把路径还原成“包名+版本+内容哈希”，与 install_test 凭证对上。
    fs.writeFileSync(
      `${tarball}.json`,
      JSON.stringify(
        {
          packageName: preview.packageName,
          version: preview.version,
          contentHash: preview.contentHash,
          sha256: sha256File(tarball),
          receiptRunId: preview.receipt?.runId,
          recordedAt: nowIso(),
        },
        null,
        2,
      ),
    )
    spec = tarball
  } else {
    spec = String(args.spec)
  }

  const coreVersion =
    config.coreVersion ||
    fs.existsSync(paths.hostInventory) && JSON.parse(fs.readFileSync(paths.hostInventory, 'utf8'))?.host?.coreVersion ||
    fs.existsSync(paths.baselineManifest) && JSON.parse(fs.readFileSync(paths.baselineManifest, 'utf8'))?.coreVersion
  if (!coreVersion) return { ok: false, error: '无法确定主机核心版本：先运行 sandbox_gate_calibrate' }
  const dshBin = path.join(
    paths.coreDir(coreVersion),
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'lib',
    'bin.js',
  )
  if (!fs.existsSync(dshBin)) {
    return { ok: false, error: `沙盒核心 ${coreVersion} 未安装，无法调用 dsh CLI：${dshBin}` }
  }

  const env = {
    ...cleanEnv(),
    DSH_HOME: config.hostDshHome,
    DSH_PORTABLE_NO_AUTO_UPDATE: '1',
    NO_COLOR: '1',
  }
  ensureDir(paths.logs)
  const logPath = path.join(paths.logs, `host-install-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)

  // 交接给 Electron 的 plugin_manager：CLI 写不了这个 profile，别硬敲。
  //   - spec 候选：交 name@version，守卫按包名+版本查 pass 凭证；
  //   - path 候选：交 .dsh/plugin-archives 里的 tarball，守卫读同名 .json 元数据
  //     还原出包名/版本/内容哈希，再对上凭证。
  const buildHandoff = (reasonText, stderrTail = '') => {
    fs.writeFileSync(logPath, `[handoff] ${reasonText}\n${stderrTail}`.trimEnd() + '\n', 'utf8')
    const handoffTarget = tarball || String(args.spec)
    const handoffEntry = {
      packageName: preview.packageName,
      version: preview.version,
      spec,
      tarball,
      confirm: args.confirm,
      ok: false,
      status: 'handoff',
      exitCode: null,
      beforeHash,
      afterHash: beforeHash,
      installedSpec: null,
      logPath,
      needsRestart: false,
      receiptRun: preview.receipt?.runId || null,
      handoffTarget,
      startedAt: nowIso(),
    }
    appendHostInstall(paths, handoffEntry)
    return {
      ok: true,
      installed: false,
      prepared: true,
      packageName: preview.packageName,
      version: preview.version,
      installMode: 'handoff',
      installTarget: handoffTarget,
      handoff: {
        tool: 'plugin_manager',
        action: 'install_bundle',
        target: handoffTarget,
      },
      profileChanged: false,
      needsRestart: false,
      reason: reasonText,
      nextStep: `调用 plugin_manager { action: "install_bundle", target: "${handoffTarget}" } 完成落盘；守卫按 ${preview.packageName}@${preview.version} 的 pass 凭证放行，装完由用户重启 DSH`,
      fallback: args.path
        ? {
            mode: 'offline',
            how: `plugin_manager 失败时（例如供应链策略拦 pnpm），重新调用 sandbox_gate_install，mode="offline", path="${args.path}", confirm="${preview.packageName}"`,
          }
        : null,
      logPath,
      stderrTail,
      receipt: preview.receipt,
    }
  }

  // 先判断再敲门：Electron 独占的 profile 直接交接，不产生那次注定失败的 CLI 调用。
  if (isElectronOwnedProfile(config.hostProfileDir)) {
    return buildHandoff(
      'desktop profile 由 Electron 应用独占（检出 .harness.pid / .plugin-manager），未调用 dsh CLI',
    )
  }

  const result = await exec(
    sandboxNode(config),
    [dshBin, 'plugin', '--profile', config.hostProfileName || path.basename(config.hostProfileDir), 'add', spec],
    { cwd: config.hostDshHome, env, timeout: 15 * 60 * 1000 },
  )
  fs.writeFileSync(logPath, `${result.stdout}\n${result.stderr}`, 'utf8')

  // 兜底：CLI 自己也可能报这个错（例如 profile 刚被 App 接管），同样转交接。
  if (/managed exclusively by the Electron application/i.test(`${result.stdout}\n${result.stderr}`)) {
    return buildHandoff(
      'desktop profile 由 Electron 应用独占，dsh CLI 拒绝写入（managed exclusively by the Electron application）',
      result.stderr.slice(-2000),
    )
  }

  const afterHash = sha256File(profileFile)
  let afterPkg = null
  try {
    afterPkg = JSON.parse(fs.readFileSync(profileFile, 'utf8'))
  } catch {
    /* ignore */
  }
  const deps = afterPkg ? { ...(afterPkg.dependencies || {}), ...(afterPkg.devDependencies || {}) } : {}
  const installedSpec = deps[preview.packageName] || null
  const isLink = Boolean(installedSpec && String(installedSpec).startsWith('link:'))
  const ok = result.ok && !isLink

  if (!ok && args.path) {
    return offlineAfter({
      stage: 'add',
      exitCode: result.code,
      installedSpec,
      logPath,
      stderrTail: result.stderr.slice(-2000),
    })
  }

  const entry = {
    packageName: preview.packageName,
    version: preview.version,
    spec,
    tarball,
    confirm: args.confirm,
    ok,
    exitCode: result.code,
    beforeHash,
    afterHash,
    installedSpec,
    logPath,
    needsRestart: ok,
    receiptRun: preview.receipt?.runId || null,
    startedAt: nowIso(),
  }
  appendHostInstall(paths, entry)

  return finalize({
    ok,
    installed: ok,
    packageName: preview.packageName,
    version: preview.version,
    installedSpec,
    installMode: isLink ? 'link' : tarball ? 'tarball' : 'spec',
    tarball,
    profileChanged: beforeHash !== afterHash,
    needsRestart: ok,
    restartHint: ok
      ? '主机 DSH 需要重启后才会加载新插件；本工具不会重启主机。重启前请让用户确认。'
      : null,
    logPath,
    exitCode: result.code,
    error: isLink ? `安装结果是 link（${installedSpec}），不符合“完整安装”要求` : null,
    stderrTail: result.stderr.slice(-4000),
    receipt: preview.receipt,
  })
}

/**
 * 文件级安装入口：把 args.path（或 `link:<dir>` 形式的 spec）落成 profile 依赖 + junction。
 * 凭证与 confirm 校验沿用 hostInstall 的前置检查，这里只负责落盘形式。
 */
export function offlineInstallHost(paths, config, args, preview) {
  const localDir = args.path
    ? path.resolve(args.path)
    : typeof args.spec === 'string' && /^link:/.test(args.spec)
      ? path.resolve(String(args.spec).slice('link:'.length))
      : null
  if (!localDir) {
    return {
      ok: false,
      error: '文件级安装需要 path（本地目录）或 link:<目录> 形式的 spec；registry 包必须先 unpack 到目录',
      preview,
    }
  }

  const warnings = []
  const lower = localDir.toLowerCase()
  if (lower.includes('local-plugins') || lower.startsWith(os.tmpdir().toLowerCase())) {
    warnings.push(
      `目标目录像暂存位置（${localDir}）：桌面壳启动时会把悬空的 link 依赖当孤儿预设清掉，务必改到持久目录`,
    )
  }

  // 设计工作区只读：默认先复制到中转目录（config.offlineStageDir），再从副本 link。
  // stage:false 只用于“源目录本身就是持久副本”的场景。
  const stage = args.stage !== false
  const stageRoot = path.resolve(config.offlineStageDir || DEFAULT_STAGE_DIR)
  const plannedStageDir = path.join(stageRoot, ...stagingRel(preview.packageName, args.designer))
  const dryRun = args.dryRun === true
  const result = installOffline(config, paths, {
    name: preview.packageName,
    // dryRun 不复制：用预计算的中转路径出计划
    targetDir: stage ? (dryRun ? plannedStageDir : null) : localDir,
    sourceDir: stage && !dryRun ? localDir : null,
    designer: args.designer || null,
    spec: stage ? undefined : `link:${localDir.replace(/\\/g, '/')}`,
    dryRun,
  })
  if (dryRun) return { ...result, stagedFrom: stage ? localDir : null, preview }

  const targetDir = result.targetDir || localDir
  appendHostInstall(paths, {
    packageName: preview.packageName,
    version: preview.version,
    spec: result.spec,
    tarball: null,
    confirm: args.confirm,
    ok: result.ok,
    exitCode: null,
    beforeHash: null,
    afterHash: null,
    installedSpec: result.changes?.dep || null,
    logPath: null,
    needsRestart: result.ok,
    receiptRun: preview.receipt?.runId || null,
    startedAt: nowIso(),
    installMode: 'offline',
    stagedFrom: result.staged?.from || null,
    stagedDir: result.staged?.dir || null,
    autoFallback: args.autoFallback === true,
  })

  return {
    ...result,
    packageName: preview.packageName,
    version: preview.version,
    installMode: 'offline',
    staged: result.staged || null,
    profileChanged: result.ok,
    needsRestart: result.ok,
    restartHint: result.ok
      ? '文件级安装已落盘，但主机 DSH 需要重启后才会加载；重启前请让用户确认。'
      : null,
    warnings: [...warnings, ...(result.warnings || [])],
    receipt: preview.receipt,
  }
}

export function listHostInstalls(paths) {
  return readHostInstalls(paths)
}
