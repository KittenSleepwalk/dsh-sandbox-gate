import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureDir, readJson, writeJsonAtomic, writeTextAtomic, sha256File, sha256Text, hashTree, copyTree, junction, rmrf, exec, nowIso, runId, portableEnv } from './util.js'
import { sandboxNode, sandboxPnpmCli } from './config.js'
import { seedCredentialsInto, copyCredentials } from './secrets.js'
import { classifySpec, detectHostCore } from './host.js'

const ONLY_BUILT = [
  '@deepseek-ai/dsh-subprocess-local',
  'koffi',
  'node-pty',
  '@google/genai',
  'protobufjs',
  'esbuild',
]

/** 官方退役 bundle 的兜底名单（核心包读不到时使用；与 rc.4 official-bundles 一致） */
export const RETIRED_BUNDLES_FALLBACK = [
  '@deepseek-ai/dsh-experimental-schedule-bundle',
  '@deepseek-ai/dsh-experimental-agent-team-profile',
  '@deepseek-ai/dsh-personalized-recommendations',
  '@deepseek-ai/dsh-deepseek-chat-import',
]

export function fileUrl(p) {
  const normalized = path.resolve(p).replace(/\\/g, '/')
  const encoded = normalized
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/')
  return 'file:///' + encoded
}

export function pluginDirName(name) {
  return String(name).replace(/[^0-9A-Za-z._-]/g, '_')
}

/** 核心退役 bundle 名单：优先从已安装核心的 official-bundles 读取，读不到回退常量。 */
export async function retiredNamesForCore(coreDir) {
  const set = new Set(RETIRED_BUNDLES_FALLBACK)
  let dynamic = false
  if (coreDir) {
    const index = path.join(coreDir, 'node_modules', '@deepseek-ai', 'dsh-official-bundles', 'lib', 'index.js')
    if (fs.existsSync(index)) {
      try {
        const mod = await import(pathToFileURL(index).href)
        if (mod && mod.RETIRED_BUNDLES) {
          for (const name of mod.RETIRED_BUNDLES) set.add(name)
          dynamic = true
        }
      } catch {
        /* 读不到就用兜底常量 */
      }
    }
    // rc.4 起核心不再自带 cuа-bundle；旧核心保留。cua 迁移会改写 profile 文件，必须排除。
    const cua = path.join(coreDir, 'node_modules', '@deepseek-ai', 'dsh-cua-bundle')
    if (!fs.existsSync(cua)) set.add('@deepseek-ai/dsh-cua-bundle')
  }
  return { set, dynamic }
}

/** 读取同步后的 live 沙盒 profile，作为基线镜像的母本。 */
export function readSandboxInventory(paths, config) {
  const dir = paths.sandboxProfileDir(config.baselineProfile)
  const pkgPath = path.join(dir, 'package.json')
  const pkg = readJson(pkgPath, null)
  if (!pkg) return null
  const deps = Object.entries(pkg.dependencies || {}).map(([name, spec]) => {
    const dep = classifySpec(name, spec, dir)
    if (dep.kind === 'registry') {
      const installed = readJson(path.join(dir, 'node_modules', ...name.split('/'), 'package.json'), {})
      dep.installedVersion = installed.version || null
    } else if (dep.kind === 'github' || dep.kind === 'url') {
      dep.installedDir = path.join(dir, 'node_modules', ...name.split('/'))
    }
    return dep
  })
  const bundles = (((pkg.dsh || {}).profile || {}).bundles) || []
  return { dir, pkg, deps, bundles: [...bundles], excluded: [] }
}

function safeTreeHash(dir) {
  try {
    return hashTree(dir, { skip: ['node_modules', '.git', '.sandbox-gate'] })
  } catch {
    return 'unreadable'
  }
}

/**
 * 沙盒镜像签名：核心运行版本 + 已安装到的插件（含本地源码内容）+ bundles 顺序 + cordis.yml/pnpm-workspace.yaml。
 * 刻意不包含 cordis.patch.yml、sessions、storages、credentials（用户配置/数据变化不触发镜像重建）。
 */
export function sandboxSignature(paths, config) {
  const liveDir = paths.sandboxProfileDir(config.baselineProfile)
  const pkg = readJson(path.join(liveDir, 'package.json'), null)
  if (!pkg) return null
  const runtimeDsh = path.join(config.sandboxRoot, 'runtimes', 'windows-x64', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const coreVersion = readJson(runtimeDsh, {}).version || ''
  const parts = ['core:' + coreVersion]
  const deps = Object.entries(pkg.dependencies || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (const [name, spec] of deps) {
    const dep = classifySpec(name, spec, liveDir)
    let detail = ''
    if (dep.kind === 'link' || dep.kind === 'file') {
      if (dep.target && fs.existsSync(dep.target)) {
        const st = fs.statSync(dep.target)
        detail = st.isDirectory() ? 'tree:' + safeTreeHash(dep.target) : 'file:' + sha256File(dep.target)
      } else {
        detail = 'missing'
      }
    } else if (dep.kind === 'github' || dep.kind === 'url') {
      if (fs.existsSync(path.join(dep.installedDir, 'package.json'))) detail = 'tree:' + safeTreeHash(dep.installedDir)
      else detail = 'spec:' + spec
    } else {
      const installed = readJson(path.join(liveDir, 'node_modules', ...name.split('/'), 'package.json'), {})
      detail = 'v:' + (installed.version || 'missing')
    }
    parts.push(`dep:${name}=${spec}:${detail}`)
  }
  const bundles = (((pkg.dsh || {}).profile || {}).bundles) || []
  parts.push('bundles:' + bundles.join(','))
  for (const f of ['cordis.yml', 'pnpm-workspace.yaml']) {
    const p = path.join(liveDir, f)
    if (fs.existsSync(p)) parts.push(f + ':' + sha256File(p))
  }
  return 'sha256:' + sha256Text(parts.join('|'))
}

/** 确保 gate 自己持有一份指定版本的 dsh 核心（不改 portable manifest）。 */
export async function ensureCore(paths, config, version, log = () => {}) {
  const dir = paths.coreDir(version)
  const pkgFile = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (fs.existsSync(pkgFile) && readJson(pkgFile, {}).version === version) {
    const pnpm = await ensurePnpmInCore(paths, config, dir, log)
    if (!pnpm.ok) return { ok: false, dir, error: pnpm.error, detail: pnpm }
    return { ok: true, dir, cached: true, pnpm }
  }
  ensureDir(dir)
  writeJsonAtomic(path.join(dir, 'package.json'), {
    name: 'sandbox-gate-core',
    private: true,
    dependencies: { '@deepseek-ai/dsh': version },
  })
  // autoInstallPeers 必须为 true：dsh-app-boot 等核心包把 @deepseek-ai/cordis-plugin-*
  // 声明成 peerDependency，关掉 peer 自动安装会得到一个跑不起来的核心
  // （实测 ERR_MODULE_NOT_FOUND: @deepseek-ai/cordis-plugin-group）。
  writeTextAtomic(
    path.join(dir, 'pnpm-workspace.yaml'),
    ['packages: []', 'nodeLinker: hoisted', 'autoInstallPeers: true', 'strictDepBuilds: false', 'onlyBuiltDependencies:', ...ONLY_BUILT.map((n) => `  - "${n}"`), ''].join('\n'),
  )
  const result = await runPnpm(config, dir, ['install', '--prod', '--no-frozen-lockfile'], log, 30 * 60 * 1000)
  if (!result.ok) return { ok: false, dir, error: '核心安装失败', log: result }
  const installed = readJson(pkgFile, {}).version
  if (installed !== version) return { ok: false, dir, version: installed, error: `核心版本不符：期望 ${version}，实际 ${installed}`, log: result }
  const pnpm = await ensurePnpmInCore(paths, config, dir, log)
  if (!pnpm.ok) return { ok: false, dir, error: pnpm.error, detail: pnpm }
  return { ok: true, dir, version: installed, cached: false, log: result, pnpm }
}

/**
 * 新版 DSH 核心（0.3.0-rc.4 起）不再把 pnpm 打进 node_modules，
 * 而便携版 bin/pnpm.cmd 与门禁的 runPnpm 都约定路径 `<runtime>/dsh/node_modules/pnpm/bin/pnpm.cjs`。
 * 因此由门禁给每个核心补一份 pnpm：优先从主机依赖目录/旧 runtime/旧核心复制，
 * 版本优先匹配 scripts/manifest.json 的 pnpm；都没有时用便携版自带的 npm 安装。
 */
export async function ensurePnpmInCore(paths, config, coreDir, log = () => {}) {
  const dest = path.join(coreDir, 'node_modules', 'pnpm')
  const entry = path.join(dest, 'bin', 'pnpm.cjs')
  if (fs.existsSync(entry)) return { ok: true, dir: dest, version: readJson(path.join(dest, 'package.json'), {}).version || null }
  const pinned = readJson(path.join(config.sandboxRoot, 'scripts', 'manifest.json'), {}).pnpm || null
  const candidates = []
  try {
    const hostCore = detectHostCore(config)
    if (hostCore?.asarPath) candidates.push(path.join(path.dirname(path.dirname(hostCore.asarPath)), 'pnpm'))
  } catch {
    /* ignore */
  }
  try {
    const rt = path.join(config.sandboxRoot, 'runtimes', 'windows-x64')
    for (const name of fs.readdirSync(rt)) {
      if (name.startsWith('dsh.')) candidates.push(path.join(rt, name, 'node_modules', 'pnpm'))
    }
  } catch {
    /* ignore */
  }
  try {
    for (const name of fs.readdirSync(paths.core)) {
      candidates.push(path.join(paths.core, name, 'node_modules', 'pnpm'))
    }
  } catch {
    /* ignore */
  }
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'dsh-tauri', 'dependencies', 'pnpm'))
  candidates.push(path.join(path.dirname(config.hostDshHome), '..', 'dependencies', 'pnpm'))

  const pick = (a, b) => {
    if (!a) return b
    if (!b) return a
    if (a.version === pinned && b.version !== pinned) return a
    if (b.version === pinned && a.version !== pinned) return b
    return compareVersions(b.version, a.version) > 0 ? b : a
  }
  let best = null
  for (const dir of candidates) {
    const pkg = readJson(path.join(dir, 'package.json'), null)
    if (!pkg?.version) continue
    if (!fs.existsSync(path.join(dir, 'bin', 'pnpm.cjs'))) continue
    best = pick(best, { dir, version: pkg.version })
  }
  if (best) {
    rmrf(dest)
    ensureDir(path.dirname(dest))
    copyTree(best.dir, dest)
    if (fs.existsSync(entry)) {
      log(`pnpm ${best.version} 已就位：${dest}（来源 ${best.dir}）`)
      return { ok: true, dir: dest, version: best.version, source: best.dir }
    }
  }
  const npmCli = path.join(config.sandboxRoot, 'runtimes', 'windows-x64', 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const node = sandboxNode(config)
  if (fs.existsSync(npmCli) && fs.existsSync(node)) {
    const spec = pinned ? `pnpm@${pinned}` : 'pnpm'
    log(`未找到可复制的本地 pnpm，改用 npm 安装 ${spec}`)
    const result = await exec(node, [npmCli, 'install', '--prefix', coreDir, '--no-save', '--ignore-scripts', spec], {
      cwd: coreDir,
      env: portableEnv(config.sandboxRoot),
      timeout: 15 * 60 * 1000,
    })
    if (result.ok && fs.existsSync(entry)) {
      const version = readJson(path.join(dest, 'package.json'), {}).version || null
      return { ok: true, dir: dest, version, source: 'npm' }
    }
    return { ok: false, dir: dest, error: '核心缺少 pnpm，npm 安装失败', log: result }
  }
  return { ok: false, dir: dest, error: '核心缺少 pnpm，且找不到可复制的本地 pnpm 或可用的 npm' }
}

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => (Number.isFinite(Number(x)) ? Number(x) : 0))
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => (Number.isFinite(Number(x)) ? Number(x) : 0))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}

export async function runPnpm(config, cwd, args, log, timeout = 30 * 60 * 1000) {
  const node = sandboxNode(config)
  const pnpm = sandboxPnpmCli(config)
  if (!fs.existsSync(node)) return { ok: false, error: `缺少沙盒 node：${node}` }
  if (!fs.existsSync(pnpm)) return { ok: false, error: `缺少沙盒 pnpm：${pnpm}` }
  log(`pnpm ${args.join(' ')} (cwd=${cwd})`)
  const result = await exec(node, [pnpm, ...args], { cwd, env: portableEnv(config.sandboxRoot), timeout })
  if (!result.ok) log(`pnpm 失败：${(result.stderr || result.stdout || '').slice(-2000)}`)
  return result
}

/**
 * 构建一个新的基线代：以同步后的 live 沙盒为母本，在独立临时目录构建并自检前置校验；
 * 成功后整体 rename 进 baseline/generations/<genId>，不触碰当前 active 代与指针。
 */
export async function buildBaselineGeneration(paths, config, inventory, options = {}) {
  const log = options.log || (() => {})
  const version = inventory.host.coreVersion
  paths.ensureLayout()

  const core = await ensureCore(paths, config, version, log)
  if (!core.ok) return { ok: false, error: core.error || `核心 ${version} 安装失败`, detail: core }

  const source = readSandboxInventory(paths, config)
  if (!source) return { ok: false, error: '沙盒 live profile 不存在，无法构建基线镜像（先完成同步）' }

  const genId = options.generationId || runId('gen')
  const genDir = paths.baselineGenerationDir(genId)
  const tmp = paths.ensure(path.join(paths.gate, `baseline-build-${genId}`))
  const root = path.join(tmp, 'root')
  const { set: retired, dynamic: retiredDynamic } = await retiredNamesForCore(core.dir)
  try {
    buildSkeleton(paths, config, root, core.dir, log)
    const profileDir = path.join(root, 'data', 'dsh-home', 'profiles', config.baselineProfile)
    const profileResult = writeBaselineProfile(paths, config, inventory, profileDir, log, { source, coreDir: core.dir, retired })
    if (!profileResult.ok) throw new Error(profileResult.error)

    copySandboxSessionsAndStorage(paths, config, root, log)

    // 模型凭据：只做字节复制，不进 manifest 内容字段（只记字节数与哈希前缀）。
    const credentials = snapshotCredentials(paths, config, path.join(root, 'data', 'dsh-home'), log)
    if (!credentials.ok) log(`凭据未播种：${credentials.reason || credentials.error || '未知原因'}`)

    const install = await runPnpm(config, profileDir, ['install', '--prod', '--no-frozen-lockfile'], log, 45 * 60 * 1000)
    if (!install.ok) throw new Error('基线 profile 依赖安装失败：' + (install.stderr || '').slice(-3000))

    // 校验每个 bundle 是否真实可解析；缺失则单独补装。
    const missing = []
    for (const bundle of profileResult.bundles) {
      if (!resolveFromProfile(profileDir, bundle, core.dir)) missing.push(bundle)
    }
    if (missing.length) {
      log(`缺失 bundle：${missing.join(', ')}，尝试单独补装`)
      for (const name of missing) {
        const spec = profileResult.specs[name]
        const arg = spec && spec !== name ? `${name}@${spec}` : name
        await runPnpm(config, profileDir, ['add', arg, '--ignore-scripts'], log, 10 * 60 * 1000)
      }
    }
    const stillMissing = profileResult.bundles.filter((b) => !resolveFromProfile(profileDir, b, core.dir))
    if (stillMissing.length) {
      throw new Error(`基线 bundle 安装后仍不可解析：${stillMissing.join(', ')}`)
    }

    const manifest = {
      version: 2,
      schemaVersion: 2,
      generationId: genId,
      builtAt: nowIso(),
      coreVersion: version,
      coreDir: core.dir,
      sandboxRoot: config.sandboxRoot,
      baselineRoot: path.join(genDir, 'root'),
      profile: config.baselineProfile,
      plugins: profileResult.installable,
      bundles: profileResult.bundles,
      specs: profileResult.specs,
      excluded: inventory.excluded || [],
      excludedRetired: profileResult.excludedRetired,
      canary: profileResult.canary,
      sessions: profileResult.sessions,
      credentials: credentials.ok
        ? { seeded: true, bytes: credentials.target.bytes, sha256_16: credentials.target.sha256_16, at: nowIso() }
        : { seeded: false, reason: credentials.reason || credentials.error || null },
      expectedEntries: null,
      missingBundles: [],
      warnings: profileResult.warnings,
      fingerprint: null,
      sourceSignature: sandboxSignature(paths, config),
      retiredDynamic,
      previousGenerationId: null,
      status: 'candidate',
    }
    manifest.fingerprint = baselineFingerprint(profileDir, manifest)
    writeJsonAtomic(path.join(tmp, 'manifest.json'), manifest)

    if (fs.existsSync(genDir)) throw new Error(`基线代已存在：${genId}`)
    ensureDir(paths.baselineGenerations)
    fs.renameSync(tmp, genDir)
    log(`基线候选代完成：${genId}（${manifest.baselineRoot}）`)
    return { ok: true, cached: false, manifest, dir: manifest.baselineRoot, generationId: genId }
  } catch (error) {
    rmrf(tmp)
    return { ok: false, error: String(error.message || error), generationId: genId }
  }
}

/** 基线快照的凭据：优先复制沙盒 home 的现有凭据，缺失时从主机按字节播种。 */
function snapshotCredentials(paths, config, homeDir, log) {
  const sandboxCred = path.join(config.sandboxRoot, 'data', 'dsh-home', '.credentials.yaml')
  if (fs.existsSync(sandboxCred)) {
    return copyCredentials(paths, config, { source: sandboxCred, target: path.join(homeDir, '.credentials.yaml'), log })
  }
  return seedCredentialsInto(paths, config, homeDir, log)
}

/** 旧布局（baseline/root）迁移到代际布局；失败不改动任何 active 指针。 */
export function migrateLegacyBaseline(paths, log = () => {}) {
  paths.ensureLayout()
  if (!fs.existsSync(paths.baselineManifest)) return { ok: true, migrated: false }
  const manifest = readJson(paths.baselineManifest, null)
  if (!manifest) return { ok: false, error: '基线 manifest 损坏，无法迁移' }
  if (manifest.generationId && manifest.baselineRoot) return { ok: true, migrated: false, manifest }
  const legacyRoot = path.join(paths.baseline, 'root')
  if (!fs.existsSync(legacyRoot)) return { ok: true, migrated: false, manifest }
  const genId = 'legacy-' + nowIso().replace(/[:.]/g, '-')
  const genDir = paths.baselineGenerationDir(genId)
  let renamed = false
  try {
    ensureDir(paths.baselineGenerations)
    ensureDir(genDir)
    fs.renameSync(legacyRoot, path.join(genDir, 'root'))
    renamed = true
    const next = {
      ...manifest,
      schemaVersion: 2,
      generationId: genId,
      baselineRoot: path.join(genDir, 'root'),
      status: 'active',
      previousGenerationId: manifest.previousGenerationId || null,
    }
    writeJsonAtomic(path.join(genDir, 'manifest.json'), next)
    writeJsonAtomic(paths.baselineManifest, next)
    log(`基线旧布局已迁移为代际目录：${genId}`)
    return { ok: true, migrated: true, manifest: next }
  } catch (error) {
    if (renamed) {
      try {
        fs.renameSync(path.join(genDir, 'root'), legacyRoot)
        rmrf(genDir)
      } catch {
        /* 回滚失败保留现状供人工检查 */
      }
    }
    return { ok: false, error: '基线旧布局迁移失败：' + String(error.message || error) }
  }
}

/** 激活候选代：原子写 active 指针，旧 active 标 previous，只保留 active + previous。 */
export function activateBaseline(paths, candidate, options = {}) {
  const active = readJson(paths.baselineManifest, null)
  if (active && active.generationId && active.generationId !== candidate.generationId) {
    const oldFile = paths.baselineGenerationManifest(active.generationId)
    if (fs.existsSync(oldFile)) {
      const old = readJson(oldFile, active)
      writeJsonAtomic(oldFile, { ...old, status: 'previous' })
    }
    candidate.previousGenerationId = active.generationId
  } else if (!active) {
    candidate.previousGenerationId = candidate.previousGenerationId || null
  }
  candidate.status = 'active'
  writeJsonAtomic(paths.baselineGenerationManifest(candidate.generationId), candidate)
  writeJsonAtomic(paths.baselineManifest, candidate)
  // 保留不超过 maxGenerations（默认 2：active + previous）；active 永远保留，更早的旧代清理。
  const max = Math.max(1, options.maxGenerations || 2)
  const keep = new Set([candidate.generationId])
  if (max > 1 && candidate.previousGenerationId) keep.add(candidate.previousGenerationId)
  const pruned = pruneBaselineGenerations(paths, keep)
  return { manifest: candidate, pruned }
}

/** 清理 generations 下不在 keepIds 中的代目录（仅该目录内）。 */
export function pruneBaselineGenerations(paths, keepIds) {
  const removed = []
  if (!fs.existsSync(paths.baselineGenerations)) return removed
  for (const entry of fs.readdirSync(paths.baselineGenerations, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (keepIds.has(entry.name)) continue
    rmrf(path.join(paths.baselineGenerations, entry.name))
    removed.push(entry.name)
  }
  return removed
}

function buildSkeleton(paths, config, root, coreDir, log) {
  ensureDir(root)
  const nodeDir = path.join(config.sandboxRoot, 'runtimes', 'windows-x64', 'node')
  const binDir = path.join(config.sandboxRoot, 'runtimes', 'windows-x64', 'bin')
  const packagesDir = path.join(config.sandboxRoot, 'packages')
  junction(nodeDir, path.join(root, 'runtimes', 'windows-x64', 'node'))
  junction(coreDir, path.join(root, 'runtimes', 'windows-x64', 'dsh'))
  if (fs.existsSync(binDir)) junction(binDir, path.join(root, 'runtimes', 'windows-x64', 'bin'))
  if (fs.existsSync(packagesDir)) junction(packagesDir, path.join(root, 'packages'))
  const scripts = path.join(config.sandboxRoot, 'scripts')
  if (fs.existsSync(scripts)) copyTree(scripts, path.join(root, 'scripts'))
  for (const rel of ['data/agents-home', 'data/portable-home', 'temp', 'logs', 'data/dsh-home/profiles', 'data/dsh-home/storages']) {
    ensureDir(path.join(root, rel))
  }
  log('运行骨架完成（core/node/bin/packages 使用 junction）')
}

/**
 * 以同步后的沙盒 profile 为母本写基线 profile：本地插件复制到 .gate-plugins（目录或 tgz 文件），
 * registry 固定已装精确版本，退役/CUA bundle 从 dependencies 与 bundles 同时剔除。
 */
function writeBaselineProfile(paths, config, inventory, profileDir, log, options = {}) {
  ensureDir(profileDir)
  const source = options.source || readSandboxInventory(paths, config) || { dir: null, deps: inventory.deps || [], bundles: inventory.bundles || [] }
  const retired = options.retired || new Set(RETIRED_BUNDLES_FALLBACK)
  const srcProfile = source.dir || path.join(config.sandboxRoot, 'data', 'dsh-home', 'profiles', config.baselineProfile)
  for (const name of ['cordis.yml', 'pnpm-workspace.yaml']) {
    const src = path.join(srcProfile, name)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(profileDir, name))
  }
  if (!fs.existsSync(path.join(profileDir, 'cordis.yml'))) writeTextAtomic(path.join(profileDir, 'cordis.yml'), '[]\n')

  const deps = {}
  const specs = {}
  const warnings = []
  const localPlugins = []
  const installable = []
  const excludedRetired = []

  for (const dep of source.deps) {
    if (retired.has(dep.name)) {
      excludedRetired.push(dep.name)
      continue
    }
    const dirName = pluginDirName(dep.name)
    if (dep.kind === 'link' || dep.kind === 'file') {
      if (!dep.target || !fs.existsSync(dep.target)) {
        warnings.push({ name: dep.name, reason: 'local-target-missing', target: dep.target })
        continue
      }
      installable.push(dep.name)
      const st = fs.statSync(dep.target)
      if (st.isDirectory()) {
        const dest = path.join(profileDir, '.gate-plugins', dirName)
        copyTree(dep.target, dest, {
          filter: (from, entry) => !['node_modules', '.git', '.sandbox-gate'].includes(entry.name),
        })
        deps[dep.name] = `file:./.gate-plugins/${dirName}`
        localPlugins.push({ name: dep.name, src: dep.target, dest })
      } else {
        // tgz / 单文件包：复制到 .gate-plugins/files 下用 file: 引用
        const destDir = path.join(profileDir, '.gate-plugins', 'files')
        ensureDir(destDir)
        const destName = `${dirName}-${path.basename(dep.target)}`
        fs.copyFileSync(dep.target, path.join(destDir, destName))
        deps[dep.name] = `file:./.gate-plugins/files/${destName}`
        localPlugins.push({ name: dep.name, src: dep.target, dest: path.join(destDir, destName), note: 'file-copy' })
      }
      specs[dep.name] = deps[dep.name]
      continue
    }
    if (dep.kind === 'github' || dep.kind === 'url') {
      // GitHub/URL 可能不可达：优先复用沙盒已安装的那份（其次主机已安装的那份），离线可用。
      const candidates = [dep.installedDir, path.join(config.hostProfileDir, 'node_modules', ...dep.name.split('/'))].filter(Boolean)
      const installed = candidates.find((p) => fs.existsSync(path.join(p, 'package.json')))
      if (installed) {
        installable.push(dep.name)
        const dest = path.join(profileDir, '.gate-plugins', dirName)
        copyTree(installed, dest, {
          filter: (from, entry) => !['node_modules', '.git', '.sandbox-gate'].includes(entry.name),
        })
        deps[dep.name] = `file:./.gate-plugins/${dirName}`
        specs[dep.name] = deps[dep.name]
        localPlugins.push({ name: dep.name, src: installed, dest, note: 'installed-copy' })
        warnings.push({ name: dep.name, reason: 'git-source-copied-from-installed', spec: dep.spec })
        continue
      }
      installable.push(dep.name)
      deps[dep.name] = dep.spec
      specs[dep.name] = dep.spec
      continue
    }
    // registry：固定沙盒已装精确版本
    installable.push(dep.name)
    const spec = dep.installedVersion || (dep.spec && dep.spec !== '*' ? dep.spec : 'latest')
    deps[dep.name] = spec
    specs[dep.name] = spec
  }

  const sourceBundles = source.bundles || []
  const bundles = sourceBundles.filter((b) => !retired.has(b) && (installable.includes(b) || b.startsWith('@deepseek-ai/dsh-')))
  const excludedBundles = sourceBundles.filter((b) => retired.has(b) && !excludedRetired.includes(b))
  for (const name of excludedBundles) excludedRetired.push(name)
  for (const base of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']) {
    if (!retired.has(base) && !bundles.includes(base)) bundles.unshift(base)
  }

  const pkg = {
    name: 'sandbox-baseline-profile',
    private: true,
    type: 'module',
    dependencies: deps,
    dsh: { profile: { bundles } },
  }
  writeJsonAtomic(path.join(profileDir, 'package.json'), pkg)

  // pnpm 11：onlyBuiltDependencies 必须写在 workspace yaml
  const workspace = [
    'packages:',
    '  - .',
    'nodeLinker: hoisted',
    'autoInstallPeers: false',
    'strictDepBuilds: false',
    'onlyBuiltDependencies:',
    ...ONLY_BUILT.map((n) => `  - "${n}"`),
    '',
  ].join('\n')
  writeTextAtomic(path.join(profileDir, 'pnpm-workspace.yaml'), workspace)

  const canaryPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'canary', 'index.js')
  const canaryOut = '.sandbox-gate/canary-out'
  const canary = {
    id: 'sandbox-canary',
    path: fileUrl(canaryPath),
    outDir: canaryOut,
  }
  const patch = [
    '# 由 dsh-sandbox-gate 生成的基线 patch：只注入 canary，不继承主机 UI 配置。',
    '- insert:',
    '    - id: sandbox-canary',
    `      name: "${canary.path}"`,
    '      config:',
    `        outDir: "${canaryOut}"`,
    '',
  ].join('\n')
  writeTextAtomic(path.join(profileDir, 'cordis.patch.yml'), patch)

  // compatibility.json：能算就算，算不出留空数组，避免 loader 误判
  writeJsonAtomic(path.join(profileDir, 'compatibility.json'), {})

  log(`基线 profile：${installable.length} 个插件候选，${localPlugins.length} 个本地插件已复制`)
  return {
    ok: true,
    installable,
    bundles,
    specs,
    warnings,
    localPlugins,
    canary,
    sessions: { synced: false, reason: 'sandbox-already-has-session' },
    excludedRetired,
  }
}

function resolveFromProfile(profileDir, name, coreDir) {
  if (fs.existsSync(path.join(profileDir, 'node_modules', name, 'package.json'))) return true
  // 核心自带的 bundle 从 pnpm 隔离布局解析：dsh 的真实路径兄弟目录里就是全部依赖。
  try {
    const realDsh = fs.realpathSync(path.join(coreDir, 'node_modules', '@deepseek-ai', 'dsh'))
    const coreNodeModules = path.dirname(path.dirname(realDsh))
    if (fs.existsSync(path.join(coreNodeModules, name, 'package.json'))) return true
  } catch {
    /* ignore */
  }
  return false
}

function copySandboxSessionsAndStorage(paths, config, root, log) {
  const dataSrc = path.join(config.sandboxRoot, 'data', 'dsh-home')
  for (const rel of ['sessions', 'storages']) {
    const src = path.join(dataSrc, rel)
    if (fs.existsSync(src)) {
      copyTree(src, path.join(root, 'data', 'dsh-home', rel))
      log(`复制沙盒 ${rel}`)
    }
  }
}

export function baselineFingerprint(profileDir, manifest) {
  const parts = []
  for (const name of ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'compatibility.json']) {
    const file = path.join(profileDir, name)
    if (fs.existsSync(file)) parts.push(name + ':' + sha256File(file))
  }
  const gatePlugins = path.join(profileDir, '.gate-plugins')
  if (fs.existsSync(gatePlugins)) parts.push('local:' + hashTree(gatePlugins, { skip: ['node_modules'] }))
  parts.push('core:' + (manifest.coreVersion || ''))
  return 'sha256:' + sha256Text(parts.join('|'))
}

export function verifyBaseline(paths) {
  if (!fs.existsSync(paths.baselineManifest)) return { ok: false, error: '基线未构建' }
  const manifest = readJson(paths.baselineManifest)
  if (!manifest || !manifest.baselineRoot) return { ok: false, error: '基线 manifest 损坏' }
  const profileDir = path.join(manifest.baselineRoot, 'data', 'dsh-home', 'profiles', manifest.profile)
  const fp = baselineFingerprint(profileDir, manifest)
  return { ok: fp === manifest.fingerprint, expected: manifest.fingerprint, actual: fp, manifest }
}
