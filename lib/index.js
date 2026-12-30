/**
 * 插件设计及安装的必须沙盒校验（dsh-sandbox-gate）
 *
 * 沙盒内的测试/校验工具只操作 <sandboxRoot>/.sandbox-gate/**，不占用主机 GUI 端口；
 * 主机 profile 的写入只发生在 sandbox_gate_install / sandbox_gate_uninstall 两条显式路径，
 * 且必须先过凭证、confirm、备份与守卫。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config, loadConfig, readConfigInput, sandboxNode } from './config.js'
import { GatePaths } from './paths.js'
import { cachedInventory, calibrate, hostSnapshot, detectHostCore, countSessions } from './host.js'
import { buildBackup, verifyBackup } from './backup.js'
import { auditCandidate } from './audit.js'
import { sampleIdle, sampleGpu } from './hardware.js'
import { readJson, nowIso, tailFile, rmrf, ensureDir } from './util.js'
import { createRun, loadRun, disposeRun, saveRun } from './run.js'
import { readInterrupt, writeInterrupt, clearInterrupt, readCheckpoint, saveCheckpoint, INTERRUPT_OPTIONS, acquireLock, releaseLock } from './state.js'
import { runInstallTest, runRestartTest, ensureBackup, ensureBaseline, baselineSelfCheck, writeReport, failedItems } from './pipeline.js'
import { registerGuard, guardSelfTest } from './guard.js'
import { hostInstall, previewHostInstall, listHostInstalls } from './host-install.js'
import { parityReport, syncLiveProfile } from './parity.js'
import { sandboxSignature } from './baseline.js'
import { prepareSandbox } from './sync.js'
import { copyCredentials, credentialsMeta } from './secrets.js'
import { inheritModelLayer } from './model-layer.js'
import { readReceipts } from './state.js'
import { uninstallPlugin, planUninstall } from './uninstall.js'
import { checkLocalRegistration, repairLocalRegistration } from './registration.js'

export const name = 'sandbox-gate'
export { Config }
// tools 是 DSH 工具内核的必需服务；skills 用于注册卸载技能（缺失时工具仍可用）。
export const inject = ['tools', 'skills']

const SKILLS_ROOT = fileURLToPath(new URL('../skills/', import.meta.url))
const SETTINGS_UI_ASSET_DIR = fileURLToPath(new URL('../assets/ui/', import.meta.url))
const SETTINGS_UI_ASSETS = {
  'logo-sigil-line': 'logo-sigil-line.png',
  'logo-sigil-flame': 'logo-sigil-flame.png',
  'emblem': 'emblem.png',
}

const CONFIG_PROPS = {
  sandboxRoot: { type: 'string', description: '沙盒根目录（默认 DSH_GATE_SANDBOX_ROOT 或 ~/DSH-SandBox）' },
  hostProfileDir: {
    type: 'string',
    description: '主机 profile 目录（默认自动定位：DSH_PROFILE_DIR → DSH_HOME/profiles/<profile> → 结构检索；不写死路径）',
  },
  hostDshHome: { type: 'string', description: '主机 DSH_HOME（默认自动定位：DSH_HOME 环境变量 → 结构检索）' },
}

function effectiveConfig(patch = {}, args = {}) {
  const overrides = {
    ...readConfigInput(patch),
    ...(args.sandboxRoot ? { sandboxRoot: args.sandboxRoot } : {}),
    ...(args.hostProfileDir ? { hostProfileDir: args.hostProfileDir } : {}),
    ...(args.hostDshHome ? { hostDshHome: args.hostDshHome } : {}),
  }
  return loadConfig(overrides)
}

function cfg(patch = {}, args = {}) {
  const config = effectiveConfig(patch, args)
  return { config, paths: new GatePaths(config).ensureLayout() }
}

// DSH 核心 0.3 起，ctx.tools.register 硬性要求 output:{schema,render}，且 schema 只
// 支持 type/oneOf/properties/required/additionalProperties/items/enum/const。
// 本插件各工具返回结果结构不一（对象/数组/字符串/null），因此用覆盖全部 JSON 值的
// oneOf 联合；对象分支保留 additionalProperties 以兼容旧版内核。
const OUT = (description) => ({
  schema: {
    oneOf: [
      { type: 'object', additionalProperties: true },
      { type: 'array' },
      { type: 'string' },
      { type: 'number' },
      { type: 'boolean' },
      { type: 'null' },
    ],
  },
  render: (_args, result) => [
    {
      type: 'text',
      text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
    },
  ],
})

function tool(definition) {
  const execute = definition.execute
  return {
    ...definition,
    output: definition.output || OUT(),
    async execute(...args) {
      const result = await execute(...args)
      return toLossless(result)
    },
  }
}

// DSH 的工具结果必须是 lossless JSON：undefined / NaN / Infinity / 函数都不能出现。
function toLossless(value) {
  if (value === undefined) return null
  try {
    const text = JSON.stringify(value)
    return text === undefined ? null : JSON.parse(text)
  } catch {
    return { ok: false, error: 'tool output is not serializable' }
  }
}

export function apply(ctx, patchConfig = {}) {
  const register = () => {
    let tools = null
    try {
      tools = ctx.tools
    } catch {
      /* 未注入 tools 时不能直接取属性 */
    }
    tools = tools || ctx.reflect?.get?.('tools')
    if (!tools || typeof tools.register !== 'function') return false
    for (const def of buildTools(patchConfig)) tools.register(tool(def))
    // 工具层守卫：没有 install_test 凭证的主机安装调用会被直接拒绝。
    registerGuard(ctx, () => effectiveConfig(patchConfig), (line) => {
      try {
        console.error(line)
      } catch {
        /* ignore */
      }
    })
    registerSkills(ctx)
    registerSettingsApi(ctx, () => effectiveConfig(patchConfig))
    return true
  }
  if (!register() && typeof ctx.inject === 'function') {
    ctx.inject(['tools'], () => register())
  }
}

/**
 * 从 SKILL.md 读取 name/description/whenToUse 与正文（只支持本插件自带这一份）。
 * 不引入 yaml 依赖：frontmatter 是“键: 值”单行形式，读到正文前 `---` 为止。
 */
function readSkillFile(file) {
  const text = fs.readFileSync(file, 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!match) return { meta: {}, content: text }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
    if (!pair) continue
    meta[pair[1]] = pair[2].replace(/^["']|["']$/g, '').trim()
  }
  return { meta, content: text.slice(match[0].length) }
}

/**
 * 注册卸载技能：用 ctx.skills.register() 注册一个“运行时技能”（正文来自本插件 skills 目录）。
 * 不走 @deepseek-ai/dsh-skill-filesystem（pnpm 隔离布局下不可解析，且插件不保证能 import 核心包）；
 * skills 服务缺失或 SKILL.md 损坏时降级为“工具可用、技能不可见”，绝不阻断 apply。
 */
function registerSkills(ctx) {
  const register = () => {
    const skills = ctx.skills && typeof ctx.skills.register === 'function' ? ctx.skills : ctx.reflect?.get?.('skills')
    if (!skills || typeof skills.register !== 'function') return false
    const dir = path.join(SKILLS_ROOT, 'plugin-uninstall')
    const file = path.join(dir, 'SKILL.md')
    const { meta, content } = readSkillFile(file)
    const name = String(meta.name || 'plugin-uninstall')
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`SKILL.md 的 name 非法：${name}`)
    if (!meta.description) throw new Error('SKILL.md 缺少 description')
    const registration = {
      name,
      description: meta.description,
      ...(meta.whenToUse ? { whenToUse: meta.whenToUse } : {}),
      source: 'bundled',
      provider: 'dsh-sandbox-gate',
      resourceBase: { kind: 'directory', path: dir },
      path: file,
      content,
    }
    skills.register(registration)
    return true
  }
  try {
    if (register()) return true
  } catch (error) {
    try {
      console.error(`[sandbox-gate] 卸载 skill 注册失败：${error.message || error}`)
    } catch {
      /* ignore */
    }
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['skills'], () => {
        try {
          register()
        } catch (error) {
          try {
            console.error(`[sandbox-gate] 卸载 skill 注册失败：${error.message || error}`)
          } catch {
            /* ignore */
          }
        }
      })
    } catch {
      /* ignore */
    }
  }
  return false
}

/**
 * 设置页的只读信息接口。设置表单本身走宿主 configForms / plugin Config；
 * 这里只补充宿主解析后的实际路径、核心版本和档案探测结果。
 */
function registerSettingsApi(ctx, getConfig) {
  if (!ctx || typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        webCtx.effect(() => {
          const prefix = '/dsh-sandbox-gate/settings'
          const send = (res, status, body) => {
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
            res.end(JSON.stringify(body))
          }
          const handler = (req, res) => {
            try {
              const url = new URL(req.url || '/', 'http://127.0.0.1')
              const route = url.pathname.slice(prefix.length).replace(/\/+$/, '') || '/'
              if ((req.method || 'GET').toUpperCase() === 'GET' && route === '/ui-asset') {
                const name = url.searchParams.get('name') || ''
                if (!Object.prototype.hasOwnProperty.call(SETTINGS_UI_ASSETS, name)) {
                  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
                  res.end('not found')
                  return
                }
                let data
                try {
                  data = fs.readFileSync(path.join(SETTINGS_UI_ASSET_DIR, SETTINGS_UI_ASSETS[name]))
                } catch {
                  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
                  res.end('not found')
                  return
                }
                res.writeHead(200, {
                  'Content-Type': 'image/png',
                  'Content-Length': data.length,
                  'Cache-Control': 'public, max-age=86400, immutable',
                })
                res.end(data)
                return
              }
              if ((req.method || 'GET').toUpperCase() === 'GET' && (route === '/' || route === '/meta')) {
                const config = getConfig()
                return send(res, 200, {
                  ok: true,
                  config: {
                    sandboxRoot: config.sandboxRoot,
                    hostDshHome: config.hostDshHome,
                    hostProfileDir: config.hostProfileDir,
                    hostProfileName: config.hostProfileName,
                    hostProfileSource: config.hostProfileSource,
                    hostProfileResolved: config.hostProfileResolved,
                    hostProfileProbed: config.hostProfileProbed,
                    baselineProfile: config.baselineProfile,
                    offlineStageDir: config.offlineStageDir,
                    portBase: config.portBase,
                    forbiddenPorts: config.forbiddenPorts,
                    coreVersion: config.coreVersion,
                    stabilitySec: config.stabilitySec,
                    restartCycles: config.restartCycles,
                    bootTimeoutSec: config.bootTimeoutSec,
                    bootSlowMs: config.bootSlowMs,
                    maxRunsKept: config.maxRunsKept,
                    gpu: config.gpu,
                    excludePlugins: config.excludePlugins,
                  },
                })
              }
              return send(res, 404, { ok: false, error: `未知接口 ${req.method || 'GET'} ${route}` })
            } catch (error) {
              return send(res, 500, { ok: false, error: String((error && error.message) || error) })
            }
          }
          return webCtx.webServer.register({ kind: 'prefix', path: prefix, auth: 'required', handler })
        }, 'sandbox-gate: settings info api')
      } catch (error) {
        try {
          console.error(`[sandbox-gate] 注册设置页信息接口失败：${error.message || error}`)
        } catch {
          /* ignore */
        }
      }
    })
  } catch {
    /* 宿主没有 webServer 时设置页仍可读写 configForms，只是不显示解析结果 */
  }
}


function buildTools(patch = {}) {
  return [
    {
      name: 'sandbox_gate_status',
      description:
        '查看沙盒校验环境状态：主机核心版本、插件盘点缓存、基线指纹、备份完整性、最近一次测试结论、待处理的用户中断、GPU 占用，以及主机本地依赖的注册形态（会被桌面壳启动清理的 link:/file: 依赖）。只读，不启动进程。',
      parameters: { type: 'object', properties: { ...CONFIG_PROPS }, additionalProperties: false },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const inventory = readJson(paths.hostInventory)
        const baseline = readJson(paths.baselineManifest)
        const gate = readJson(paths.gateFile)
        const checkpoint = readCheckpoint(paths)
        const interrupt = readInterrupt(paths)
        const backup = verifyBackup(paths)
        const core = detectHostCore(config)
        const liveProfile = path.join(config.sandboxRoot, 'data', 'dsh-home', 'profiles', config.baselineProfile)
        const livePkg = readJson(path.join(liveProfile, 'package.json')) || {}
        const liveCanary = readJson(path.join(config.sandboxRoot, 'data', 'dsh-home', 'canary-out', 'status.json'))
        const liveCore = readJson(
          path.join(path.dirname(path.dirname(sandboxNode(config))), 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
        )
        const parity = inventory ? parityReport(paths, config, inventory) : null
        const coreVersion = core.version || config.coreVersion
        const liveSig = sandboxSignature(paths, config)
        return {
          sandboxRoot: config.sandboxRoot,
          host: {
            coreVersion: core.version,
            source: core.source,
            profileDir: config.hostProfileDir,
            profileName: config.hostProfileName,
            profileDirSource: config.hostProfileSource,
            profileResolved: config.hostProfileResolved !== false,
            dshHome: config.hostDshHome,
            profileHash: inventory?.host?.profileHash ?? null,
            // 定位失败时把探测过的候选一起返回，便于直接看出该改哪个环境变量
            probed: config.hostProfileResolved === false ? config.hostProfileProbed : undefined,
          },
          sandbox: {
            coreVersion: inventory?.sandbox?.coreVersion ?? null,
            installedCore: coreVersion ? fs.existsSync(paths.coreDir(coreVersion)) : false,
            sessions: countSessions(path.join(config.sandboxRoot, 'data', 'dsh-home')),
            baseline: baseline
              ? {
                  fingerprint: baseline.fingerprint,
                  coreVersion: baseline.coreVersion,
                  plugins: baseline.plugins?.length ?? 0,
                  bundles: baseline.bundles?.length ?? 0,
                  baselineActive: baseline.baselineActive?.length ?? null,
                  builtAt: baseline.builtAt,
                  generationId: baseline.generationId ?? null,
                  previousGenerationId: baseline.previousGenerationId ?? null,
                  status: baseline.status ?? null,
                  excludedRetired: baseline.excludedRetired ?? [],
                  signatureStale: Boolean(baseline.generationId && liveSig && baseline.sourceSignature !== liveSig),
                }
              : null,
          },
          live: {
            profile: liveProfile,
            coreVersion: liveCore?.version ?? null,
            gateRegistered: Boolean(livePkg.dependencies?.['@kittensleepwalk/dsh-sandbox-gate']),
            pluginCount: Object.keys(livePkg.dependencies ?? {}).length,
            canary: liveCanary
              ? {
                  active: liveCanary.counts?.active ?? null,
                  failed: liveCanary.counts?.failed ?? null,
                  total: liveCanary.counts?.total ?? null,
                  updatedAt: liveCanary.updatedAt ?? null,
                  fresh: Boolean(liveCanary.updatedAt && Date.now() - Date.parse(liveCanary.updatedAt) < 15000),
                }
              : null,
            runtimeCoreVersion: liveCore?.version ?? null,
          },
          parity: parity
            ? {
                ok: parity.ok,
                hostCount: parity.hostCount,
                liveCount: parity.liveCount,
                missing: parity.missing,
                extra: parity.extra,
                gateInstalled: parity.gateInstalled,
                canaryInjected: parity.canaryInjected,
                extraEnabled: parity.extraEnabled ?? [],
                extraDisabled: parity.extraDisabled ?? [],
              }
            : null,
          backup: { ok: backup.ok, dir: backup.dir, files: backup.files, error: backup.error },
          inventory: inventory
            ? { at: inventory.calibratedAt, installable: inventory.installableCount ?? inventory.deps?.length, excluded: inventory.excludedCount ?? inventory.excluded?.length }
            : null,
          lastRun: gate || null,
          checkpoint,
          interrupt,
          interruptOptions: INTERRUPT_OPTIONS,
          registration: checkLocalRegistration(config),
          hostSnapshot: await hostSnapshot(config),
        }
      },
    },
    {
      name: 'sandbox_gate_registration',
      description:
        '检查主机 profile 的本地依赖注册形态：桌面壳启动时会把目标不是目录的 link:/file: 依赖当孤儿预设静默卸载（典型：file:*.tgz），导致“重装完重启又没了”。这是沙盒里唯一的自动修复项；检测到该问题时会用已安装目录复制到持久中转目录并改写为目录依赖，其他问题只报告、不修复。默认 repair=true；repair=false 时只检查。',
      parameters: {
        type: 'object',
        properties: {
          repair: {
            type: 'boolean',
            description: '检测到孤儿形态依赖时自动修复（默认 true）；false = 只检查不写主机',
          },
          ...CONFIG_PROPS,
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const check = checkLocalRegistration(config)
        if (args.repair === false) return check
        return repairLocalRegistration(config, paths)
      },
    },
    {
      name: 'sandbox_gate_calibrate',
      description:
        '校准主机 DeepSeek Harness Desktop 的核心版本与插件列表，写入 .sandbox-gate/host-inventory.json 缓存；后续工具直接复用，避免每次花 token 重扫。不修改主机。',
      parameters: { type: 'object', properties: { force: { type: 'boolean' }, ...CONFIG_PROPS }, additionalProperties: false },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const result = calibrate(paths, config)
        return {
          ok: true,
          host: result.host,
          installable: result.deps.length,
          excluded: result.excluded.map((e) => ({ name: e.name, reason: e.reason })),
          bundles: result.bundles.length,
          cachedAt: result.calibratedAt,
        }
      },
    },
    {
      name: 'sandbox_gate_audit',
      description:
        '静态审计一个待安装插件（本地目录或 npm 包名）：entry/bundle/patch 结构、dsh 引擎版本、主机绝对路径、端口占用、进程退出、符号链接、entry id 冲突。返回 ok/warn/reject，不安装、不启动沙盒。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, spec: { type: 'string' }, ...CONFIG_PROPS },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        if (!args.path && !args.spec) return { ok: false, error: '需要 path 或 spec' }
        const audit = await auditCandidate(paths, config, { path: args.path, spec: args.spec })
        return {
          verdict: audit.verdict,
          name: audit.name,
          version: audit.version,
          findings: audit.findings,
          summary: audit.summary,
        }
      },
    },
    {
      name: 'sandbox_gate_install_test',
      description:
        '核心工具：进入沙盒前强制同步主机核心与插件清单（缺失补全、extra 只禁用不卸载、canary 清理），并自动对账基线镜像（只在沙盒变化时新建代，保留上一代）；同步失败直接 blocked 不启动沙盒。随后把候选插件装进一次性沙盒副本并做完整测试（启动、2 次冷重启、session 完整性、其他插件是否崩、候选是否挂载、稳定性、主机隔离、回退后基线可用）。任何失败只影响副本，测试后副本被丢弃，主机零改动。GPU 忙时会拒绝启动。耗时数分钟。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '本地插件目录（绝对路径）' },
          spec: { type: 'string', description: 'npm 包名 / git / 文件 spec' },
          restartCycles: { type: 'number' },
          stabilitySec: { type: 'number' },
          gpuWaitSec: { type: 'number', description: 'GPU 忙时最多等待秒数，0 表示不等待直接拒绝' },
          force: { type: 'boolean', description: '审计 warn/reject 仍继续（危险，仅用户明确要求）' },
          allowInstallScripts: { type: 'boolean' },
          installLive: {
            type: 'boolean',
            description: '测试通过后把候选装进 live 沙盒插件列表（保留），并启动 live 沙盒验证候选 active；失败会回滚 live 安装',
          },
          functionalCommand: {
            type: 'string',
            description: 'live 启动后执行的功能检查命令（cwd=沙盒根），退出码 0 视为功能通过；用于 T17',
          },
          ...CONFIG_PROPS,
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        return runInstallTest(paths, config, args)
      },
    },
    {
      name: 'sandbox_gate_pipeline',
      description:
        '沙盒插件设计/安装的固定流程：每步进入沙盒前强制同步主机核心与插件清单并自动对账基线镜像（失败 blocked），① 静态审计 ② 装进一次性副本做系统级测试（启动、冷重启、session、其他插件、稳定性、启动时延）③ 通过后装进 live 沙盒列表并启动验证 ④ 跑功能检查命令。任何一步失败都回退，不碰主机。测试沙盒插件本身时，由拟主机 dsh 调这个工具；装到主机后由主机 dsh 调同一个流程。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '本地插件目录（绝对路径）' },
          spec: { type: 'string', description: 'npm 包名 / git / 文件 spec' },
          functionalCommand: { type: 'string', description: '功能检查命令；不传则只做系统级测试' },
          installLive: { type: 'boolean', description: '默认 true；false 时只做一次性副本测试，不改 live 沙盒列表' },
          restartCycles: { type: 'number' },
          stabilitySec: { type: 'number' },
          gpuWaitSec: { type: 'number' },
          force: { type: 'boolean' },
          ...CONFIG_PROPS,
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        return runInstallTest(paths, config, { ...args, installLive: args.installLive !== false })
      },
    },
    {
      name: 'sandbox_gate_restart_test',
      description: '对已安装候选的一次性运行副本再做冷重启测试（不重新安装）；执行前同样强制同步核心与插件清单并对账基线镜像，同步失败 blocked。验证重启后 session 与其他插件是否仍正常。',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' }, cycles: { type: 'number' }, ...CONFIG_PROPS },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        return runRestartTest(paths, config, args)
      },
    },
    {
      name: 'sandbox_gate_rollback',
      description: '回退：丢弃候选的一次性运行副本（rm -rf），恢复只能从只读基线重新复制；随后启动一次基线自检，证明沙盒仍然可用。主机不受影响。',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' }, selfCheck: { type: 'boolean' }, ...CONFIG_PROPS },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const run = args.runId ? loadRun(paths, args.runId) : latestRun(paths)
        const result = { ok: true, rolledBack: false, runId: run?.runId || null }
        if (run && run.stage !== 'disposed') {
          disposeRun(paths, run)
          run.stage = 'disposed'
          saveRun(paths, run)
          result.rolledBack = true
        }
        clearInterrupt(paths)
        if (args.selfCheck !== false) {
          const manifest = readJson(paths.baselineManifest)
          if (manifest) {
            const check = await baselineSelfCheck(paths, config, manifest)
            result.selfCheck = check.test
            result.ok = check.test.status === 'pass'
          } else {
            result.ok = false
            result.selfCheck = { status: 'fail', detail: '尚无基线，需先 sandbox_gate_calibrate + install_test 生成基线' }
          }
        }
        return result
      },
    },
    {
      name: 'sandbox_gate_hardware',
      description:
        '采样本机 GPU（nvidia-smi）与占卡进程，判断是否适合跑需要显卡的插件测试；可选等待直到空闲。用户正在用显卡时不要强行测试。',
      parameters: { type: 'object', properties: { waitSec: { type: 'number' }, ...CONFIG_PROPS }, additionalProperties: false },
      async execute(args = {}) {
        const { config } = cfg(patch, args)
        const immediate = await sampleGpu(config.gpu)
        if (args.waitSec > 0 && !(await sampleIdle(config.gpu)).idle) {
          const started = Date.now()
          while ((Date.now() - started) / 1000 < args.waitSec) {
            await new Promise((r) => setTimeout(r, 15000))
            const s = await sampleIdle(config.gpu)
            if (s.idle) return { idle: true, waitedSec: Math.round((Date.now() - started) / 1000), sample: s }
          }
        }
        return { idle: immediate.idle, sample: immediate }
      },
    },
    {
      name: 'sandbox_gate_interrupt',
      description:
        '用户强杀/退出沙盒进程后处理：绝不自动重启。option=continue 继续工具测试（用户确认工具合法）；disallow_tool 不允许当前工具使用（用户确认合法但拒绝）；suspend 挂起直到用户手动或轮询恢复；stop 彻底停止本次插件设计（保留断点，之后说“继续任务”可续）。',
      parameters: {
        type: 'object',
        properties: {
          option: { type: 'string', enum: ['continue', 'disallow_tool', 'suspend', 'stop'] },
          runId: { type: 'string' },
          reason: { type: 'string' },
          ...CONFIG_PROPS,
        },
        required: ['option'],
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const run = args.runId ? loadRun(paths, args.runId) : latestRun(paths)
        const pending = readInterrupt(paths)
        const record = { ...(pending || {}), option: args.option, decidedAt: nowIso(), reason: args.reason || null }
        if (args.option === 'continue') {
          clearInterrupt(paths)
          if (!run) return { ok: false, error: '没有可续跑的副本' }
          const resumed = await runRestartTest(paths, config, { runId: run.runId, cycles: 1 })
          return { ok: resumed.status === 'pass', option: 'continue', resume: resumed }
        }
        if (args.option === 'disallow_tool') {
          writeInterrupt(paths, { ...record, stage: 'disallowed' })
          return { ok: true, option: 'disallow_tool', detail: '已记录：当前工具被用户判定为不允许使用，请更换设计方案，不要重启该工具' }
        }
        if (args.option === 'suspend') {
          writeInterrupt(paths, { ...record, stage: 'suspended' })
          return { ok: true, option: 'suspend', detail: '已挂起；用户手动或 agent 轮询硬件空闲后再调用 sandbox_gate_resume' }
        }
        if (args.option === 'stop') {
          writeInterrupt(paths, { ...record, stage: 'stopped' })
          if (run && run.stage !== 'disposed') {
            // 停止设计但保留副本与断点，便于“继续任务”
            const checkpoint = readCheckpoint(paths)
            saveCheckpoint(paths, { ...(checkpoint || {}), runId: run.runId, stage: 'stopped', stoppedAt: nowIso(), candidate: run.candidate })
          }
          return { ok: true, option: 'stop', detail: '已彻底停止本次插件设计；沙盒副本保留，主机不受影响。用户说“继续任务”时调用 sandbox_gate_resume' }
        }
        return { ok: false, error: 'unknown option' }
      },
    },
    {
      name: 'sandbox_gate_resume',
      description: '从断点继续插件设计（用户说“继续任务”时）：读取 checkpoint / 未丢弃副本，重新做重启与完整性测试；若副本已被回退，则提示重新安装。',
      parameters: { type: 'object', properties: { runId: { type: 'string' }, cycles: { type: 'number' }, ...CONFIG_PROPS }, additionalProperties: false },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const checkpoint = readCheckpoint(paths)
        const runId = args.runId || checkpoint?.runId
        if (!runId) return { ok: false, error: '没有可续跑的断点' }
        const run = loadRun(paths, runId)
        if (!run || run.stage === 'disposed') {
          return { ok: false, error: '副本已被回退，需要重新调用 sandbox_gate_install_test 安装测试' }
        }
        const result = await runRestartTest(paths, config, { runId, cycles: args.cycles ?? 1 })
        return { ok: result.status === 'pass', resume: result }
      },
    },
    {
      name: 'sandbox_gate_install',
      description:
        '通过沙盒校验后，把候选插件安装到主机 Desktop profile。`mode:"auto"`（默认）先走 pnpm：本地目录 `pnpm pack` 后用 dsh CLI `plugin add` 装 tarball；Electron 独占 profile 返回 handoff 交给 plugin_manager。**pnpm pack / plugin add 失败时自动转文件级安装**（结果里 autoFallback=true，附 pnpm 失败详情）。`mode:"offline"` 直接走文件级：先把插件目录复制到中转目录（默认 `<DSH 安装根>\\@<插件设计者>\\<插件>`；`DSH_HOME` 形如 `<root>\\config` 时安装根就是 `<root>`，其他布局取 `DSH_HOME` 本身；可用 stage:false 关），再从副本写 profile dependencies + node_modules junction + dsh.profile.bundles + lockfile importer——设计工作区永远只读，不会被 node_modules 直接引用。硬性前置：install_test 必须已产出同包同版本的 verdict=pass 凭证，且 path 候选内容未再改动。必须传 confirm=<包名> 作为明确确认。只改主机 profile，不重启主机；返回 needsRestart=true 后由用户决定何时重启。没有凭证时本工具会拒绝，不会安装。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '本地插件目录（绝对路径）' },
          spec: { type: 'string', description: 'npm 包名 / git / 文件 spec' },
          mode: {
            type: 'string',
            enum: ['auto', 'offline'],
            description: 'auto（默认）= pnpm / Electron plugin_manager；offline = 文件级安装兜底',
          },
          dryRun: { type: 'boolean', description: 'mode="offline" 时只返回安装计划，不写主机' },
          stage: {
            type: 'boolean',
            description:
              'mode="offline" 时先把插件目录复制到中转目录再 link（默认 true）。仅当 path 本身就是持久副本时可设 false',
          },
          designer: {
            type: 'string',
            description:
              '无 scope 包名时的插件设计者（写入中转目录 @<designer>/<包名>）；带 scope 的包名不需要',
          },
          confirm: { type: 'string', description: '必须等于包名，表示确认写入主机' },
          ...CONFIG_PROPS,
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        if (!args.confirm) return { ok: false, preview: await previewHostInstall(paths, config, args) }
        return hostInstall(paths, config, args)
      },
    },
    {
      name: 'sandbox_gate_receipts',
      description:
        '查看 install_test 产出的通过凭证（包名/版本/内容哈希/runId）与主机安装记录。agent 在调用 sandbox_gate_install 前可用它确认凭证是否存在；只读。',
      parameters: { type: 'object', properties: { ...CONFIG_PROPS }, additionalProperties: false },
      async execute(args = {}) {
        const { paths } = cfg(patch, args)
        return {
          receipts: readReceipts(paths).map((r) => ({
            packageName: r.packageName,
            version: r.version,
            verdict: r.verdict,
            contentHash: r.contentHash,
            runId: r.runId,
            at: r.recordedAt,
          })),
          hostInstalls: listHostInstalls(paths),
        }
      },
    },
    {
      name: 'sandbox_gate_guard_test',
      description:
        '自测主机安装守卫的判定表（shell 直接 add、主机 profile pnpm add、plugin_manager install_bundle 应被拒绝；其他目录/其他 profile/本插件自身应放行）。不执行安装、不写主机。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const cases = guardSelfTest()
        return { ok: cases.every((c) => c.ok), cases }
      },
    },
    {
      name: 'sandbox_gate_sync',
      description:
        '强制同步沙盒与主机：重新校准主机核心与插件清单，把所有插件对齐到主机（缺的补全、沙盒插件自身移除、canary 清理、extra 插件只从 dsh.profile.bundles 禁用不卸载依赖）；把沙盒 runtime 的 dsh 对齐到主机同版本核心；并把 scripts/manifest.json、install.json 的版本对齐。随后自动对账基线镜像：只有沙盒签名变化时才新建基线代（独立目录→候选自检→原子切换→保留上一代）。同步或自检失败返回 ok:false 且旧 active 镜像不动。dryRun=true 只返回同步计划，不写文件、不安装、不构建基线。只改沙盒，不写主机。',
      parameters: {
        type: 'object',
        properties: { dryRun: { type: 'boolean', description: '只比对并返回计划，不写文件、不安装' }, ...CONFIG_PROPS },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const log = (line) => console.error(String(line))
        if (args.dryRun === true) {
          return syncLiveProfile(paths, config, { dryRun: true, log })
        }
        return prepareSandbox(paths, config, { owner: 'sync', log })
      },
    },
    {
      name: 'sandbox_gate_seed_credentials',
      description:
        '把本机 DSH 的模型凭据文件（<hostDshHome>/.credentials.yaml）复制进沙盒 home（<sandboxRoot>/data/dsh-home/），让沙盒内模型列表与主机一致（缺少凭据时 dsh-llm-deepseek 的模型发现返回空目录）。只做字节复制：不解析、不打印、不返回凭据内容；返回值仅含字节数与 sha256 前 16 位。覆盖前先备份目标。dryRun=true 只看两侧元数据。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '凭据源文件（默认 <hostDshHome>/.credentials.yaml）' },
          target: {
            type: 'string',
            description: '沙盒内目标（默认 <sandboxRoot>/data/dsh-home/.credentials.yaml；必须落在沙盒目录内，不能指向主机 home/profile）',
          },
          dryRun: { type: 'boolean', description: '只返回源/目标元数据，不复制' },
          ...CONFIG_PROPS,
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        const source = path.resolve(args.source || path.join(config.hostDshHome, '.credentials.yaml'))
        const target = paths.check(args.target || path.join(config.sandboxRoot, 'data', 'dsh-home', '.credentials.yaml'))
        if (args.dryRun === true) {
          return { ok: true, dryRun: true, source: credentialsMeta(source), target: credentialsMeta(target) }
        }
        return copyCredentials(paths, config, { source, target, log: (line) => console.error(String(line)) })
      },
    },
    {
      name: 'sandbox_gate_inherit_model_layer',
      description:
        '把主机 profile 里的模型定义层（只含 id=llm-deepseek 与 id=agent-default-model 两条）写进沙盒 profile 的 cordis.patch.yml：让沙盒的模型目录/默认模型与主机一致。白名单之外的条目（UI 覆盖、MCP、其它主机偏好）一律不继承。幂等，覆盖前备份目标。参数只有源与目标；dryRun=true 只返回将被写入的条目 id。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '源 patch（默认 <hostProfileDir>/cordis.patch.yml）' },
          target: { type: 'string', description: '沙盒内目标 patch（默认 <sandboxRoot>/data/dsh-home/profiles/<profile>/cordis.patch.yml）' },
          dryRun: { type: 'boolean', description: '只返回将被写入的条目 id，不写文件' },
          ...CONFIG_PROPS,
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        return inheritModelLayer(paths, config, {
          source: args.source,
          target: args.target,
          dryRun: args.dryRun === true,
          log: (line) => console.error(String(line)),
        })
      },
    },
    {
      name: 'sandbox_gate_logs',
      description: '读取最近一次（或指定 run）的校验报告、启动日志尾部、canary 快照，用于定位是哪一项测试失败。',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' }, lines: { type: 'number' }, ...CONFIG_PROPS },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { paths } = cfg(patch, args)
        const gate = readJson(paths.gateFile)
        const runId = args.runId || gate?.lastRunId
        if (!runId) return { ok: false, error: '没有历史 run' }
        const dir = paths.evidenceDir(runId)
        const report = readJson(path.join(dir, 'report.json'))
        const evidenceDir = report?.evidenceDir || dir
        const bootLogs = fs.existsSync(evidenceDir)
          ? fs.readdirSync(evidenceDir).filter((f) => f.startsWith('boot-')).sort()
          : []
        const latest = bootLogs.length ? path.join(evidenceDir, bootLogs[bootLogs.length - 1]) : null
        return {
          runId,
          report,
          reportMd: path.join(dir, 'report.md'),
          bootLog: latest ? tailFile(latest, args.lines || 80) : null,
          canary: readJson(path.join(paths.runRoot(runId), '.sandbox-gate', 'canary-out', 'status.json')),
        }
      },
    },
    {
      name: 'sandbox_gate_uninstall',
      description:
        '卸载主机 profile 里的插件，按阶梯递进：① pnpm（dsh plugin remove）② 离线文件级（备份 → 改 package.json → 删 node_modules 入口 → 剥 cordis.patch.yml）③ 仅 Tauri：解耦（依赖改写成 file:<tgz>，交给桌面端启动清理）④ 新 profile 迁移（保留其余插件，需用户切换档案）。每层结束都做四项复核（依赖/bundles/node_modules/patch 引用）。不传 confirm 或 dryRun=true 时只返回框架判定、安装状态与计划，不改任何文件。命令行 dsh plugin remove / pnpm remove 会被守卫拒绝，卸载统一走这个工具。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要卸载的插件包名，如 @scope/dsh-xxx 或 dsh-xxx（可带 @version，会被归一）' },
          mode: {
            type: 'string',
            enum: ['auto', 'pnpm', 'offline', 'decouple', 'new-profile', 'full'],
            description:
              'auto=pnpm 失败后自动走 offline（默认）；pnpm/offline 只跑该层；decouple 仅 Tauri，把依赖改写为 file:<tgz> 等启动清理；new-profile 克隆档案；full=逐层推进到复核通过',
          },
          confirm: { type: 'string', description: '必须等于包名，表示确认改动主机 profile；缺省时只 dry-run' },
          dryRun: { type: 'boolean', description: '只返回计划，不写文件' },
          newProfileName: { type: 'string', description: 'new-profile 模式的新档案名（默认 <当前档案>-safe-<日期>）' },
          framework: {
            type: 'string',
            enum: ['auto', 'tauri', 'electron', 'generic'],
            description: '覆盖框架检测结果（默认 auto：按 profile 依赖与桌面数据目录判定）',
          },
          allowNewProfile: { type: 'boolean', description: '允许创建新 profile（会要求用户切换档案）' },
          allowSelf: { type: 'boolean', description: '允许卸载守卫插件自身' },
          allowCore: { type: 'boolean', description: '允许卸载 @deepseek-ai/* 核心包（基座永久拒绝）' },
          repairLockfile: { type: 'boolean', description: 'offline 层之后用 pnpm 离线重建 lockfile（默认不改）' },
          ...CONFIG_PROPS,
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        const { config, paths } = cfg(patch, args)
        if (args.dryRun === true || !args.confirm) return planUninstall(paths, config, args)
        return uninstallPlugin(paths, config, args)
      },
    },
  ]
}

function latestRun(paths) {
  if (!fs.existsSync(paths.runs)) return null
  const dirs = fs
    .readdirSync(paths.runs)
    .map((name) => ({ name, at: fs.statSync(path.join(paths.runs, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
  for (const d of dirs) {
    const run = loadRun(paths, d.name)
    if (run) return run
  }
  return null
}
