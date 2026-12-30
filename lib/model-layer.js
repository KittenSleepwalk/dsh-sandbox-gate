import fs from 'node:fs'
import path from 'node:path'
import { writeTextAtomic } from './util.js'

/**
 * 模型定义层（model layer）继承。
 *
 * 事实依据：主机 profile 的 cordis.patch.yml 里有两条「模型定义」条目
 *   - `llm-deepseek`（@deepseek-ai/dsh-llm-deepseek-api-key，含 models 目录与 retryPolicy）
 *   - `agent-default-model`（默认 provider/model/reasoningEffort）
 * 沙盒 profile 的 patch 由 baseline 生成、只注入 canary，因此这两条不会进沙盒；
 * 再叠加「缺凭据时模型发现返回空目录」，沙盒模型列表就会几乎为空。
 *
 * 本模块只搬运白名单内的条目，不继承 UI / MCP / 其它主机偏好配置，
 * 保持「沙盒只复用机器级能力，不复制主机交互偏好」的既有约定。
 */

/** 允许被继承的条目 id。 */
export const MODEL_ENTRY_IDS = ['llm-deepseek', 'agent-default-model']

/** 兼容按包名识别的写法（条目可能没有 id）。 */
export const MODEL_ENTRY_NAMES = ['@deepseek-ai/dsh-llm-deepseek-api-key', '@deepseek-ai/dsh-agent-default-model']

const TOP_ENTRY = /^-(?:\s|$)/

/**
 * 按顶层 `- ` 切分 cordis.patch.yml。返回 [{ id, name, text }]，text 不含尾部空行。
 * 只做行级切分，不解析 YAML（依赖尽量少，且必须原样保留主机写的字段顺序）。
 */
export function splitPatchEntries(text) {
  const lines = String(text || '').split(/\r?\n/)
  const groups = []
  let current = null
  for (const line of lines) {
    if (TOP_ENTRY.test(line)) {
      if (current) groups.push(current)
      current = [line]
    } else if (current) {
      current.push(line)
    }
  }
  if (current) groups.push(current)
  return groups
    .map((group) => {
      const body = group.join('\n').replace(/\s+$/u, '')
      const id = /^(?:-\s*)?id:\s*['"]?([A-Za-z0-9_.@/-]+)['"]?\s*$/m.exec(body)?.[1] || null
      const name = /^\s{2}name:\s*['"]?([^'"\n]+?)['"]?\s*$/m.exec(body)?.[1] || null
      return { id, name, text: body }
    })
    .filter((entry) => entry.text.trim().length > 0)
}

function isModelEntry(entry) {
  return MODEL_ENTRY_IDS.includes(entry.id) || (entry.name && MODEL_ENTRY_NAMES.includes(entry.name))
}

/** 从源 patch 文本里挑出模型定义条目。 */
export function pickModelEntries(text) {
  return splitPatchEntries(text).filter(isModelEntry)
}

/** 读取主机 patch，取模型定义条目；主机没有则返回空数组。 */
export function modelEntriesFromHost(config) {
  const source = path.join(config.hostProfileDir, 'cordis.patch.yml')
  if (!fs.existsSync(source)) return { source, entries: [] }
  return { source, entries: pickModelEntries(fs.readFileSync(source, 'utf8')) }
}

/** 目标 patch 是否已经带模型定义条目。 */
export function hasModelEntries(file) {
  if (!fs.existsSync(file)) return false
  const entries = splitPatchEntries(fs.readFileSync(file, 'utf8'))
  return MODEL_ENTRY_IDS.every((id) => entries.some((entry) => entry.id === id))
}

/**
 * 把模型定义条目写进目标 patch：
 * - 目标里同 id 的旧条目先移除（幂等，重复执行不会堆积）；
 * - 保留目标里其它条目（例如 canary、UI 覆盖）与文件头注释；
 * - 覆盖前备份 `.bak-<时间戳>`。
 */
export function applyModelLayer(targetFile, entries, options = {}) {
  const log = options.log || (() => {})
  if (!entries || !entries.length) {
    return { ok: false, error: '源 patch 里没有模型定义条目（llm-deepseek / agent-default-model）' }
  }
  const exists = fs.existsSync(targetFile)
  const raw = exists ? fs.readFileSync(targetFile, 'utf8') : ''
  const firstTop = raw.search(TOP_ENTRY) // 顶层条目起点之前的注释头保留
  const header = firstTop > 0 ? raw.slice(0, firstTop).replace(/\s+$/u, '') : ''
  const existing = splitPatchEntries(raw)
  const kept = existing.filter((entry) => !isModelEntry(entry))
  const replaced = existing.filter(isModelEntry).map((entry) => entry.id || entry.name)
  const added = entries.map((entry) => entry.id || entry.name)
  const body = [...kept.map((entry) => entry.text), ...entries.map((entry) => entry.text)].join('\n')
  const text = `${header ? header + '\n' : ''}${body}\n`
  let backup = null
  if (exists) {
    backup = `${targetFile}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    fs.copyFileSync(targetFile, backup)
  }
  writeTextAtomic(targetFile, text)
  log(`模型定义层已写入：${targetFile}（新增/覆盖 ${added.join(', ')}${replaced.length ? `；替换旧条目 ${replaced.join(', ')}` : ''}）`)
  return { ok: true, target: targetFile, added, replaced, backup, entries: added }
}

/**
 * 一次性把主机模型定义层拷进沙盒 profile（默认 live profile）。
 * options.source / options.target 均为单一路径，不引入更多行为开关。
 */
export function inheritModelLayer(paths, config, options = {}) {
  const log = options.log || (() => {})
  const source = path.resolve(options.source || path.join(config.hostProfileDir, 'cordis.patch.yml'))
  const target = paths.check(options.target || path.join(paths.sandboxProfileDir(config.baselineProfile), 'cordis.patch.yml'))
  if (!fs.existsSync(source)) return { ok: false, error: `源 patch 不存在：${source}`, source, target }
  const entries = pickModelEntries(fs.readFileSync(source, 'utf8'))
  if (options.dryRun) {
    return { ok: true, dryRun: true, source, target, entries: entries.map((entry) => entry.id || entry.name) }
  }
  const result = applyModelLayer(target, entries, { log })
  return { ...result, source }
}
