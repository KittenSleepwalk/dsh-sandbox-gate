import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 定位主机 DeepSeek Harness 的 DSH_HOME 与 profile 目录。
 *
 * 背景：DSH Desktop 允许用户改配置目录（2026-12 起 profiles 不再固定在
 * `~/.dsh/profiles/<name>`），所以插件不能写死路径，也不能写死 profile 名。
 *
 * 解析顺序（先信任 DSH 自己告诉我们的，再退回结构检索）：
 *   1. 工具参数 / 插件配置显式给的 hostProfileDir / hostDshHome
 *   2. 本插件自己的环境变量 DSH_GATE_HOST_PROFILE / DSH_GATE_HOST_HOME
 *   3. DSH 注入给子进程的 DSH_PROFILE_DIR（最精确）
 *   4. DSH_HOME + DSH_PROFILE（或 profiles 下唯一的候选）
 *   5. 上次定位成功的缓存（host-inventory.json，必须重新通过结构校验）
 *   6. 结构检索：在若干候选根下找 `profiles/<name>/package.json`
 *   7. 预算内兜底扫描（1.5–2.5s、目录数上限，跳过系统/缓存目录）
 *   8. 最后才退回历史默认 `~/.dsh/profiles/desktop`（resolved=false）
 *
 * 校验一律看结构特征（profiles 目录的父级 + package.json + 运行时标记），
 * 不看目录名、不看某个配置文件名，因此 DSH 以后改名/挪目录仍能命中。
 */

/** profile 目录里常见的运行时/配置标记；只用来判断“这是不是一个真 profile”。 */
const PROFILE_HINTS = [
  'package.json',
  '.harness.pid',
  '.plugin-manager',
  'cordis.yml',
  'cordis.patch.yml',
  'pnpm-lock.yaml',
  'node_modules',
]

/** DSH_HOME 里常见的顶层目录；用于识别“这像不像一个 DSH 数据目录”。 */
const HOME_HINTS = ['profiles', 'sessions', 'storages', 'plugin-archives', 'logs']

const MAX_SCAN_ENTRIES = 400

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function safeReaddir(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true })
  } catch {
    return []
  }
}

/** 读 `.harness.pid`（内容形如 "29528\n8089"），取出端口号。 */
export function harnessPort(profileDir) {
  try {
    const raw = fs.readFileSync(path.join(profileDir, '.harness.pid'), 'utf8')
    const digits = raw.match(/\b(\d{2,5})\b/g) || []
    for (let i = digits.length - 1; i >= 0; i -= 1) {
      const n = Number(digits[i])
      if (n > 1024 && n < 65536) return n
    }
  } catch {
    /* 没有 .harness.pid */
  }
  return null
}

/**
 * 结构判定：目录是不是一个真实的 DSH profile。
 * 只看“形状”：有 package.json，且父目录叫 profiles（DSH 的固定契约），
 * 或者同时具备两个以上运行时标记（应对父目录被改名的情况）。
 */
export function looksLikeProfileDir(dir) {
  if (!dir || !isDir(dir)) return false
  if (!isFile(path.join(dir, 'package.json'))) return false
  const parentName = path.basename(path.dirname(path.resolve(dir))).toLowerCase()
  const hints = PROFILE_HINTS.filter((name) => fs.existsSync(path.join(dir, name))).length
  if (parentName === 'profiles') return hints >= 1
  return hints >= 2
}

/** 结构判定：目录是不是一个 DSH_HOME（内含 profiles/sessions 等）。 */
export function looksLikeDshHome(dir) {
  if (!dir || !isDir(dir)) return false
  return HOME_HINTS.some((name) => isDir(path.join(dir, name)))
}

/**
 * 找出 home 下的 profiles 目录。
 * 允许 DSH 改变中间层级：home/profiles、home/config/profiles、
 * home/<任何一层>/profiles 都接受，最多扫一层、有数量上限。
 */
export function findProfilesDirs(home) {
  const found = []
  const push = (dir) => {
    if (!dir) return
    const abs = path.resolve(dir)
    if (found.includes(abs)) return
    if (isDir(abs)) found.push(abs)
  }
  if (!home) return found
  const root = path.resolve(home)
  if (!isDir(root)) return found
  push(path.join(root, 'profiles'))
  let count = 0
  for (const entry of safeReaddir(root)) {
    if (++count > MAX_SCAN_ENTRIES) break
    if (!entry.isDirectory()) continue
    // 常见的“多了中间层”形态
    push(path.join(root, entry.name, 'profiles'))
  }
  return found
}

/** 列出某个 profiles 目录下所有结构合法的 profile。 */
export function listProfiles(profilesDir) {
  const out = []
  for (const entry of safeReaddir(profilesDir)) {
    if (!entry.isDirectory()) continue
    const dir = path.join(profilesDir, entry.name)
    if (looksLikeProfileDir(dir)) out.push({ name: entry.name, dir, port: harnessPort(dir) })
  }
  return out
}

function uniq(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (!item) continue
    const key = String(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** 当前 GUI 端口，仅用于在多个 profile 之间挑“正在运行的那个”。 */
export function currentGuiPort() {
  const explicit = Number(process.env.DSH_GATE_HOST_PORT)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const url = String(process.env.DSH_WEB_URL || process.env.DSH_GATE_HOST_URL || '')
  const m = url.match(/^https?:\/\/[^:/]+:(\d+)/i)
  if (m) return Number(m[1])
  const port = Number(process.env.DSH_PORT || process.env.DSH_WEB_PORT)
  return Number.isFinite(port) && port > 0 ? port : null
}

/**
 * 在候选 home 列表里检索出最可信的 profile。
 * 打分：profile 名与 DSH_PROFILE 一致 +100，端口与当前 GUI 一致 +50，
 * 运行时标记数量越多越可信，最后用 package.json 的 mtime 做稳定排序。
 */
function searchProfile(homes, { profileName, guiPort }) {
  const scored = []
  const probed = []
  for (const home of homes) {
    const profilesDirs = findProfilesDirs(home)
    for (const profilesDir of profilesDirs) {
      const profiles = listProfiles(profilesDir)
      probed.push({ home, profilesDir, count: profiles.length })
      for (const profile of profiles) {
        let score = 0
        if (profileName && profile.name === profileName) score += 100
        if (guiPort && profile.port === guiPort) score += 50
        score += PROFILE_HINTS.filter((name) => fs.existsSync(path.join(profile.dir, name))).length
        let mtime = 0
        try {
          mtime = fs.statSync(path.join(profile.dir, 'package.json')).mtimeMs
        } catch {
          /* ignore */
        }
        scored.push({ ...profile, home, score, mtime })
      }
    }
  }
  scored.sort((a, b) => b.score - a.score || b.mtime - a.mtime)
  return { best: scored[0] || null, scored, probed }
}

function readEnvProfileName() {
  return process.env.DSH_PROFILE || process.env.DSH_PROFILE_NAME || null
}

/**
 * 之前定位成功过的位置（`.sandbox-gate/state/host-inventory.json` 里的 host.profileDir）。
 * 只是缓存提示：每次都要重新做结构校验，DSH 再挪一次目录时自动失效。
 */
function cachedProfileHint({ sandboxRoot, dshHome } = {}) {
  const roots = []
  if (sandboxRoot) roots.push(path.join(path.resolve(sandboxRoot), '.sandbox-gate', 'state', 'host-inventory.json'))
  if (dshHome) roots.push(path.join(path.resolve(dshHome), '.sandbox-gate', 'state', 'host-inventory.json'))
  for (const file of roots) {
    try {
      const host = JSON.parse(fs.readFileSync(file, 'utf8')).host || {}
      if (host.profileDir) return { file, dir: host.profileDir }
    } catch {
      /* 没有缓存或缓存坏了：忽略 */
    }
  }
  return null
}

/**
 * 兜底扫描：环境变量全缺席时，按结构在有限预算内找 `profiles/<name>/package.json`。
 * 只在前面所有办法都失败后才跑，带时间上限与目录数上限，避免拖慢工具调用。
 */
function boundedScan({ profileName, guiPort, deadlineMs = 2500, maxDirs = 6000 }) {
  const started = Date.now()
  const scored = []
  const seen = new Set()
  const skip = new Set([
    'node_modules', '.git', 'windows', 'winsxs', '$recycle.bin', 'system volume information',
    'appdata', 'program files', 'program files (x86)', 'programdata', 'onedrive', 'temp',
    'cache', 'caches', 'dist', 'build', 'coverage', '.cache',
  ])
  let dirs = 0
  const roots = []
  const home = os.homedir()
  if (home) roots.push({ dir: home, depth: 4 })
  for (const letter of 'CDEFGH') {
    if (fs.existsSync(`${letter}:\\`)) roots.push({ dir: `${letter}:\\`, depth: 4 })
  }
  const walk = (dir, depth) => {
    if (depth <= 0) return
    if (Date.now() - started > deadlineMs || dirs >= maxDirs) return
    dirs += 1
    for (const entry of safeReaddir(dir)) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      const key = full.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      // 命中点：<父目录>/profiles/<name>
      if (entry.name.toLowerCase() === 'profiles') {
        for (const profile of listProfiles(full)) {
          if (profileName && profile.name !== profileName) continue
          let score = 10
          if (profileName && profile.name === profileName) score += 100
          if (guiPort && profile.port === guiPort) score += 50
          scored.push({ ...profile, home: dir, score, mtime: 0 })
        }
        continue
      }
      if (skip.has(entry.name.toLowerCase())) continue
      walk(full, depth - 1)
    }
  }
  for (const root of roots) walk(root.dir, root.depth)
  scored.sort((a, b) => b.score - a.score)
  return { best: scored[0] || null, scored, probed: [], dirs, ms: Date.now() - started }
}

/**
 * 解析主机布局。永不抛错：找不到时返回 resolved=false 与已探测的候选，
 * 便于工具层给出可操作的报错，而不是笼统的“profile 不存在”。
 */
export function resolveHostLayout(overrides = {}) {
  const env = process.env
  const probed = []
  const explicitProfile = overrides.profileDir || overrides.hostProfileDir || null
  const explicitHome = overrides.dshHome || overrides.hostDshHome || null
  const envProfileName = readEnvProfileName()
  const guiPort = currentGuiPort()

  const accept = (dir, source) => {
    const abs = dir ? path.resolve(dir) : null
    const ok = Boolean(abs) && looksLikeProfileDir(abs)
    probed.push({ dir: abs, source, ok, reason: ok ? null : abs && isDir(abs) ? '缺少 package.json 或运行时标记' : '目录不存在' })
    return ok ? abs : null
  }

  // 1) 显式覆盖最高优先级（用户/工具参数明确指定时必须尊重）
  let profileDir = accept(explicitProfile, 'config:hostProfileDir')
  let source = 'config:hostProfileDir'
  let search = null

  // 1b) 只给了 hostDshHome 时，先在这个 home 里找，别被环境变量带跑
  if (!profileDir && explicitHome) {
    search = searchProfile([explicitHome], { profileName: envProfileName, guiPort })
    for (const entry of search.probed) probed.push({ dir: entry.profilesDir, source: 'search:config-home', ok: entry.count > 0, reason: `命中 ${entry.count} 个 profile` })
    if (search.best) {
      profileDir = search.best.dir
      source = 'search:config-home'
    }
    search = null
  }

  // 2) 本插件自己的环境变量
  if (!profileDir) {
    profileDir = accept(env.DSH_GATE_HOST_PROFILE, 'env:DSH_GATE_HOST_PROFILE')
    if (profileDir) source = 'env:DSH_GATE_HOST_PROFILE'
  }

  // 3) DSH 注入的 profile 目录（最精确）
  if (!profileDir) {
    profileDir = accept(env.DSH_PROFILE_DIR, 'env:DSH_PROFILE_DIR')
    if (profileDir) source = 'env:DSH_PROFILE_DIR'
  }

  // 4) DSH_HOME + 已知/推定 profile 名
  if (!profileDir && env.DSH_HOME) {
    for (const name of uniq([envProfileName, 'desktop'])) {
      const candidate = accept(path.join(env.DSH_HOME, 'profiles', name), `env:DSH_HOME+${name}`)
      if (candidate) {
        profileDir = candidate
        source = `env:DSH_HOME(${name})`
        break
      }
    }
    if (!profileDir) {
      // 不认死名字：DSH_HOME/profiles 下只有唯一 profile 时直接用
      for (const found of findProfilesDirs(env.DSH_HOME)) {
        const profiles = listProfiles(found)
        if (profiles.length === 1) {
          profileDir = profiles[0].dir
          source = 'env:DSH_HOME(唯一 profile)'
          break
        }
      }
    }
  }

  // 4b) 上次定位成功的缓存提示（必须重新通过结构校验，无效就丢掉）
  if (!profileDir) {
    const hint = cachedProfileHint({
      sandboxRoot: overrides.sandboxRoot || env.DSH_GATE_SANDBOX_ROOT,
      dshHome: explicitHome || env.DSH_HOME,
    })
    if (hint) {
      const accepted = accept(hint.dir, 'cache:host-inventory')
      if (accepted) {
        profileDir = accepted
        source = 'cache:host-inventory'
      }
    }
  }

  // 5) 结构检索
  if (!profileDir) {
    const homes = uniq([
      explicitHome,
      env.DSH_GATE_HOST_HOME,
      env.DSH_HOME,
      env.DSH_PROFILE_DIR ? path.dirname(path.dirname(env.DSH_PROFILE_DIR)) : null,
      path.join(os.homedir(), '.dsh'),
      process.env.APPDATA ? path.join(process.env.APPDATA, 'dsh-tauri') : null,
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'deepseek-harness') : null,
    ]).filter((home) => isDir(home))
    search = searchProfile(homes, { profileName: envProfileName, guiPort })
    for (const entry of search.probed) probed.push({ dir: entry.profilesDir, source: 'search:profiles', ok: entry.count > 0, reason: `命中 ${entry.count} 个 profile` })
    if (search.best) {
      profileDir = search.best.dir
      source = `search:${search.best.home}`
    }
  }

  // 5b) 兜底扫描：环境变量与缓存都缺席时，按结构在预算内找（1.5s / 3000 目录上限）
  if (!profileDir) {
    const scan = boundedScan({ profileName: envProfileName, guiPort })
    for (const entry of scan.probed) probed.push(entry)
    if (scan.best) {
      profileDir = scan.best.dir
      source = `scan:${scan.best.home}（${scan.dirs} 目录 / ${scan.ms}ms）`
      search = scan
    }
  }

  // 6) 历史默认值兜底（仅用于给出可读错误，不假装有效）
  const fallbackProfile = path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
  if (!profileDir) {
    profileDir = fallbackProfile
    source = 'fallback:default'
  }

  const resolved = looksLikeProfileDir(profileDir)
  const profilesParent = path.basename(path.dirname(profileDir)).toLowerCase() === 'profiles'
  const dshHome = explicitHome
    ? path.resolve(explicitHome)
    : profilesParent
      ? path.dirname(path.dirname(profileDir))
      : path.resolve(env.DSH_GATE_HOST_HOME || env.DSH_HOME || path.join(os.homedir(), '.dsh'))

  return {
    profileDir: path.resolve(profileDir),
    profileName: path.basename(profileDir) || 'desktop',
    dshHome,
    resolved,
    source,
    guiPort,
    // 已探测过的候选，供工具层在失败时展示“我找了哪些地方”
    probed: probed.filter((p) => p.dir),
    candidates: search ? search.scored.slice(0, 5) : [],
  }
}

/** 给 status 工具输出一行可读的来源说明。 */
export function describeHostLayout(layout) {
  if (!layout) return null
  return {
    profileDir: layout.profileDir,
    profileName: layout.profileName,
    dshHome: layout.dshHome,
    source: layout.source,
    resolved: layout.resolved,
    guiPort: layout.guiPort,
  }
}
