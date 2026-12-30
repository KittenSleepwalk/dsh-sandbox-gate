import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import Schema from '@deepseek-ai/schemastery'
import { resolveHostLayout } from './host-locate.js'

/**
 * 默认沙盒根。
 *
 * 发布版不写死任何作者机器路径：默认落在用户目录下的 `DSH-SandBox`。
 * 需要固定位置时设环境变量 `DSH_GATE_SANDBOX_ROOT`，或给工具传 `sandboxRoot`。
 */
export const DEFAULT_SANDBOX_ROOT =
  process.env.DSH_GATE_SANDBOX_ROOT || path.join(os.homedir(), 'DSH-SandBox')

export const FORBIDDEN_PORTS = [8889, 18787]

const ENV_PORT_BASE = Number(process.env.DSH_GATE_PORT_BASE)
const DEFAULT_PORT_BASE =
  Number.isInteger(ENV_PORT_BASE) && ENV_PORT_BASE >= 1024 && ENV_PORT_BASE <= 65535
    ? ENV_PORT_BASE
    : 19001

// 模块加载只做廉价默认值（不扫描磁盘定位主机）；真正的解析结果由设置页的只读信息接口返回。
const PLUGIN_DEFAULTS = {
  sandboxRoot: DEFAULT_SANDBOX_ROOT,
  baselineProfile: 'web',
  portBase: DEFAULT_PORT_BASE,
  forbiddenPorts: [...FORBIDDEN_PORTS],
  coreVersion: '',
  stabilitySec: 60,
  restartCycles: 2,
  bootTimeoutSec: 180,
  bootSlowMs: 60000,
  maxRunsKept: 3,
  gpu: { enabled: true, utilMax: 40, memMaxPct: 65, samples: 3, intervalMs: 5000 },
  excludePlugins: [
    'dsh-tauri',
    'dsh-tauri-archive',
    'dsh-tauri-extension',
    'dsh-tauri-model',
    'dsh-tauri-notification',
    'dsh-tauri-remote',
    'dsh-tauri-rightclick',
    'dsh-tauri-ui',
    'dsh-taiwind',
  ],
}

function volatileField(schema, description, options = {}) {
  let field = schema.default(options.default).description(description).volatile()
  if (options.disabled) field = field.disabled()
  return field
}

/**
 * DSH 设置页读取的配置 schema。需要热更新（改完立即生效）的字段必须标 volatile：
 * 宿主只把 volatile 字段交给设置页，工具每次执行时也重新读取它们。
 */
export const Config = Schema.object({
  sandboxRoot: volatileField(
    Schema.string().min(1),
    '沙盒根目录；留空或清除覆盖时按 DSH_GATE_SANDBOX_ROOT / 用户目录自动定位',
    { default: PLUGIN_DEFAULTS.sandboxRoot },
  ),
  hostDshHome: volatileField(
    Schema.string(),
    '主机 DSH_HOME；留空时自动定位。相对路径会按当前工作目录解析',
    { default: '' },
  ),
  hostProfileDir: volatileField(
    Schema.string(),
    '主机 profile 目录；留空时自动定位',
    { default: '' },
  ),
  baselineProfile: volatileField(
    Schema.string().min(1).pattern(/\S/),
    '用于基线的 profile 名（只影响沙盒校验时的默认解析）',
    { default: PLUGIN_DEFAULTS.baselineProfile },
  ),
  offlineStageDir: volatileField(
    Schema.string(),
    '文件级安装的中转目录；留空时使用 DSH 安装根',
    { default: '' },
  ),
  portBase: volatileField(
    Schema.number().min(1024).max(65535).step(1),
    '沙盒 GUI 起始端口；不能落在禁用端口列表里',
    { default: PLUGIN_DEFAULTS.portBase },
  ),
  forbiddenPorts: volatileField(
    Schema.array(Schema.number().min(1).max(65535).step(1)),
    '保留端口列表（逗号或换行分隔）',
    { default: PLUGIN_DEFAULTS.forbiddenPorts },
  ),
  coreVersion: volatileField(
    Schema.string(),
    '期望的 DSH 核心版本；留空表示不指定，验证时读取实际安装版本',
    { default: PLUGIN_DEFAULTS.coreVersion || '', disabled: true },
  ),
  stabilitySec: volatileField(
    Schema.number().min(0).max(3600).step(1),
    '稳定性观察秒数',
    { default: PLUGIN_DEFAULTS.stabilitySec },
  ),
  restartCycles: volatileField(
    Schema.number().min(0).max(20).step(1),
    '冷重启次数',
    { default: PLUGIN_DEFAULTS.restartCycles },
  ),
  bootTimeoutSec: volatileField(
    Schema.number().min(1).max(1800).step(1),
    '单次启动超时秒数',
    { default: PLUGIN_DEFAULTS.bootTimeoutSec },
  ),
  bootSlowMs: volatileField(
    Schema.number().min(0).max(600000).step(100),
    '启动偏慢告警阈值（毫秒）',
    { default: PLUGIN_DEFAULTS.bootSlowMs },
  ),
  maxRunsKept: volatileField(
    Schema.number().min(1).max(100).step(1),
    '保留的校验运行记录数量',
    { default: PLUGIN_DEFAULTS.maxRunsKept },
  ),
  gpu: Schema.object({
    enabled: volatileField(
      Schema.boolean(),
      '无 GPU 卡或不想排队等卡时关闭',
      { default: PLUGIN_DEFAULTS.gpu.enabled },
    ),
    utilMax: volatileField(
      Schema.number().min(0).max(100).step(1),
      '平均 GPU 利用率低于此值才算空闲（%）',
      { default: PLUGIN_DEFAULTS.gpu.utilMax },
    ),
    memMaxPct: volatileField(
      Schema.number().min(0).max(100).step(1),
      '显存占用低于此值才算空闲（%）',
      { default: PLUGIN_DEFAULTS.gpu.memMaxPct },
    ),
    samples: volatileField(
      Schema.number().min(1).max(30).step(1),
      '连续采样次数',
      { default: PLUGIN_DEFAULTS.gpu.samples },
    ),
    intervalMs: volatileField(
      Schema.number().min(100).max(60000).step(100),
      '两次采样之间的间隔（毫秒）',
      { default: PLUGIN_DEFAULTS.gpu.intervalMs },
    ),
  }),
  excludePlugins: volatileField(
    Schema.array(Schema.string()),
    '沙盒内不参与验收的插件名（每行一个）',
    { default: PLUGIN_DEFAULTS.excludePlugins },
  ),
})

/**
 * 把宿主传入的配置（普通值 + schemastery volatile 引用）摊平成 loadConfig 能消费的普通对象。
 * volatile 字段在每次读取时取当前值，因此设置页改完无需重挂插件。
 */
export function readConfigInput(input) {
  if (!input || typeof input !== 'object') return {}
  const read = (value) => (value && typeof value.get === 'function' ? value.get() : value)
  const result = {}
  for (const key of Object.keys(input)) {
    const value = input[key]
    if (key === 'gpu' && value && typeof value === 'object' && !Array.isArray(value)) {
      const gpu = {}
      for (const gpuKey of Object.keys(value)) gpu[gpuKey] = read(value[gpuKey])
      result.gpu = gpu
    } else {
      result[key] = read(value)
    }
  }
  return result
}

export function loadConfig(overrides = {}) {
  const sandboxRoot = path.resolve(
    overrides.sandboxRoot ||
      process.env.DSH_GATE_SANDBOX_ROOT ||
      DEFAULT_SANDBOX_ROOT,
  )
  // 主机布局不写死：DSH 允许改配置目录，profile 名也可能不是 desktop。
  // 优先级与检索规则见 host-locate.js（显式覆盖 → DSH 环境 → 结构检索）。
  const hostLayout = resolveHostLayout({
    profileDir: overrides.hostProfileDir,
    dshHome: overrides.hostDshHome,
    sandboxRoot,
  })
  const hostDshHome = path.resolve(hostLayout.dshHome)
  const hostProfileDir = path.resolve(hostLayout.profileDir)
  const baselineProfile = overrides.baselineProfile || 'web'
  const rawPortBase = Number(overrides.portBase || process.env.DSH_GATE_PORT_BASE || 19001)
  const forbiddenPorts = [
    ...new Set(
      (overrides.forbiddenPorts !== undefined ? overrides.forbiddenPorts : FORBIDDEN_PORTS)
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0 && value < 65536),
    ),
  ]
  let portBase = Number.isInteger(rawPortBase) && rawPortBase >= 1024 && rawPortBase <= 65535 ? rawPortBase : 19001
  if (forbiddenPorts.includes(portBase)) {
    let candidate = 19001
    while (forbiddenPorts.includes(candidate) && candidate < 65535) candidate += 1
    portBase = candidate
  }
  const coreVersion = overrides.coreVersion || process.env.DSH_GATE_CORE_VERSION || null

  return {
    sandboxRoot,
    hostDshHome,
    hostProfileDir,
    // profile 名从真实目录反推，guard/host-install 不再假定 'desktop'
    hostProfileName: hostLayout.profileName,
    hostProfileSource: hostLayout.source,
    hostProfileResolved: hostLayout.resolved,
    hostProfileProbed: hostLayout.probed,
    baselineProfile,
    portBase,
    forbiddenPorts,
    coreVersion,
    // 文件级安装的中转目录：插件本体先复制到这里，再从副本 link 进 profile。
    // 设计工作区只读，绝不能被 node_modules 直接 link。
    // 默认是 DSH 安装根：DSH_HOME 形如 <root>\config 时取上一层 <root>；
    // 其他布局（如 ~/.dsh）就用 DSH_HOME 本身。
    // 子目录严格按 @<插件设计者>/<插件> 命名，和 profile 内部规则一致，
    // 不再出现 “所有插件都塞进 @kittensleepwalk” 的旧结构。
    offlineStageDir: path.resolve(
      overrides.offlineStageDir ||
        process.env.DSH_GATE_STAGE_DIR ||
        (path.basename(hostDshHome).toLowerCase() === 'config'
          ? path.dirname(hostDshHome)
          : hostDshHome),
    ),
    stabilitySec: Number(overrides.stabilitySec || 60),
    restartCycles: Number(overrides.restartCycles || 2),
    // 0.3.0-rc.4 起 Web 入口 URL 要等 loader 全部插件 settle 后才打印：
    // 实测约 26s，但首次冷启动/网络较慢时可能接近或超过 90s，所以启动等待放宽到 180s；
    // 真正的“启动即退出”仍由 exited 立即判失败。
    bootTimeoutSec: Number(overrides.bootTimeoutSec || 180),
  // 正常冷启动实测 26–32s（211 个插件），留出波动余量；60s 未就绪仍会被 T15 抓住。
  bootSlowMs: Number(overrides.bootSlowMs || 60000),
    maxRunsKept: Number(overrides.maxRunsKept || 3),
    gpu: {
      enabled: overrides.gpu?.enabled !== false,
      // “用户大概率空闲”：连续 samples 次采样都低于阈值。
      // 桌面常驻（浏览器/壁纸/DWM）本身就会占 5–8GB 显存、20–30% 利用率，
      // 所以阈值取“mean util ≤40% 且显存 ≤65%”，连续 3 次采样都满足才算空闲；
      // 游戏/大模型/出图这类真实重负载会稳定顶到 70%+ 或显存接近满。
      utilMax: overrides.gpu?.utilMax ?? 40,
      memMaxPct: overrides.gpu?.memMaxPct ?? 65,
      samples: overrides.gpu?.samples ?? 3,
      intervalMs: overrides.gpu?.intervalMs ?? 5000,
    },
    // 沙盒内允许安装的插件（排除主机桌面外壳）
    excludePlugins: overrides.excludePlugins || [
      'dsh-tauri',
      'dsh-tauri-archive',
      'dsh-tauri-extension',
      'dsh-tauri-model',
      'dsh-tauri-notification',
      'dsh-tauri-remote',
      'dsh-tauri-rightclick',
      'dsh-tauri-ui',
      'dsh-taiwind',
    ],
  }
}

export function assertSandbox(config) {
  if (!fs.existsSync(config.sandboxRoot)) {
    throw new Error(`沙盒根不存在：${config.sandboxRoot}`)
  }
  const portable = path.join(config.sandboxRoot, 'scripts', 'portable.mjs')
  if (!fs.existsSync(portable)) {
    throw new Error(`目录不像 Deepseek Harness SandBox（缺少 scripts/portable.mjs）：${config.sandboxRoot}`)
  }
  return true
}

export function sandboxDshBin(config) {
  return path.join(
    config.sandboxRoot,
    'runtimes',
    'windows-x64',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'lib',
    'bin.js',
  )
}

export function sandboxNode(config) {
  return path.join(config.sandboxRoot, 'runtimes', 'windows-x64', 'node', 'node.exe')
}

export function sandboxPnpmCli(config) {
  const primary = path.join(
    config.sandboxRoot,
    'runtimes',
    'windows-x64',
    'dsh',
    'node_modules',
    'pnpm',
    'bin',
    'pnpm.cjs',
  )
  if (fs.existsSync(primary)) return primary
  // 新版核心可能不含 pnpm（如 0.3.0-rc.4）；退回到保留的旧 runtime 或门禁核心目录里的 pnpm。
  const candidates = []
  const rt = path.join(config.sandboxRoot, 'runtimes', 'windows-x64')
  const gateCore = path.join(config.sandboxRoot, '.sandbox-gate', 'core')
  try {
    for (const name of fs.readdirSync(rt)) {
      if (name.startsWith('dsh.')) candidates.push(path.join(rt, name, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'))
    }
  } catch {
    /* ignore */
  }
  try {
    for (const name of fs.readdirSync(gateCore)) candidates.push(path.join(gateCore, name, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'))
  } catch {
    /* ignore */
  }
  return candidates.find((p) => fs.existsSync(p)) || primary
}
