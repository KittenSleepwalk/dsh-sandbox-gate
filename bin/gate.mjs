#!/usr/bin/env node
/**
 * dsh-sandbox-gate CLI —— 与插件工具共用同一套 lib，用于无模型、确定性的自测。
 *
 *   node bin/gate.mjs status
 *   node bin/gate.mjs calibrate [--force]
 *   node bin/gate.mjs sync [--dry-run]        （强制同步：主机核心+插件清单+基线镜像对账）
 *   node bin/gate.mjs backup
 *   node bin/gate.mjs baseline                （强制同步后对账基线镜像，自动新建代/保留上一代）
 *   node bin/gate.mjs audit --path <dir> | --spec <pkg>
 *   node bin/gate.mjs install-test --path <dir> [--restart-cycles 2] [--stability 60] [--gpu-wait 0]
 *   node bin/gate.mjs restart-test --run <id> [--cycles 1]
 *   node bin/gate.mjs rollback [--run <id>] [--no-self-check]
 *   node bin/gate.mjs interrupt --option continue|disallow_tool|suspend|stop [--run <id>]
 *   node bin/gate.mjs resume [--run <id>]
 *   node bin/gate.mjs logs [--run <id>] [--lines 80]
 *   node bin/gate.mjs self-check
 *   node bin/gate.mjs registration [--no-repair]
 */
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../lib/config.js'
import { GatePaths } from '../lib/paths.js'
import { calibrate, detectHostCore, hostSnapshot, countSessions } from '../lib/host.js'
import { verifyBackup, buildBackup } from '../lib/backup.js'
import { auditCandidate } from '../lib/audit.js'
import { verifyBaseline } from '../lib/baseline.js'
import { runInstallTest, runRestartTest, ensureBackup, baselineSelfCheck, writeReport } from '../lib/pipeline.js'
import { prepareSandbox } from '../lib/sync.js'
import { readInterrupt, writeInterrupt, clearInterrupt, readCheckpoint, INTERRUPT_OPTIONS, readReceipts } from '../lib/state.js'
import { evaluateInstallCall, guardSelfTest } from '../lib/guard.js'
import { hostInstall, previewHostInstall, listHostInstalls } from '../lib/host-install.js'
import { checkLocalRegistration, repairLocalRegistration } from '../lib/registration.js'
import { parityReport, syncLiveProfile } from '../lib/parity.js'
import { copyCredentials, credentialsMeta } from '../lib/secrets.js'
import { inheritModelLayer } from '../lib/model-layer.js'
import { loadRun, disposeRun, saveRun } from '../lib/run.js'
import { createRun } from '../lib/run.js'
import { sampleGpu } from '../lib/hardware.js'
import { readJson, nowIso, tailFile } from '../lib/util.js'

const argv = process.argv.slice(2)
const command = argv[0]
const flags = parseFlags(argv.slice(1))

function parseFlags(list) {
  const out = {}
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!item.startsWith('--')) continue
    const key = item.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    const next = list[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else {
      out[key] = next
      i++
    }
  }
  return out
}

const config = loadConfig({
  sandboxRoot: typeof flags.sandboxRoot === 'string' ? flags.sandboxRoot : undefined,
  hostProfileDir: typeof flags.hostProfileDir === 'string' ? flags.hostProfileDir : undefined,
  hostDshHome: typeof flags.hostDshHome === 'string' ? flags.hostDshHome : undefined,
})
const paths = new GatePaths(config).ensureLayout()

function print(value) {
  console.log(JSON.stringify(value, null, 2))
}

async function main() {
  if (flags.forceBaseline || flags.forceCalibrate || (flags.force && (command === 'baseline' || command === 'sync'))) {
    throw new Error('--force-baseline / --force-calibrate（及 baseline/sync 的 --force）已移除：进入沙盒前强制同步，基线镜像按沙盒签名自动新建代并保留上一代')
  }
  switch (command) {
    case 'status': {
      const inventory = readJson(paths.hostInventory)
      const baseline = readJson(paths.baselineManifest)
      const gate = readJson(paths.gateFile)
      const backup = verifyBackup(paths)
      const core = detectHostCore(config)
      print({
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
          probed: config.hostProfileResolved === false ? config.hostProfileProbed : undefined,
        },
        sandbox: {
          coreVersion: inventory?.sandbox?.coreVersion ?? null,
          installedCore: fs.existsSync(paths.coreDir(core.version || config.coreVersion)),
          sessions: countSessions(path.join(config.sandboxRoot, 'data', 'dsh-home')),
          baseline: baseline
            ? { fingerprint: baseline.fingerprint, coreVersion: baseline.coreVersion, plugins: baseline.plugins?.length, bundles: baseline.bundles?.length, baselineActive: baseline.baselineActive?.length, builtAt: baseline.builtAt }
            : null,
        },
        backup: { ok: backup.ok, dir: backup.dir, files: backup.files, error: backup.error },
        inventory: inventory ? { at: inventory.calibratedAt, installable: inventory.installableCount ?? inventory.deps?.length, excluded: inventory.excludedCount ?? inventory.excluded?.length } : null,
        parity: inventory ? parityReport(paths, config, inventory) : null,
        lastRun: gate,
        checkpoint: readCheckpoint(paths),
        interrupt: readInterrupt(paths),
        interruptOptions: INTERRUPT_OPTIONS,
        registration: checkLocalRegistration(config),
        hostSnapshot: await hostSnapshot(config),
      })
      return
    }
    case 'registration': {
      const check = checkLocalRegistration(config)
      if (flags.noRepair || flags.repair === false) {
        print(check)
        return
      }
      print(repairLocalRegistration(config, paths))
      return
    }
    case 'calibrate': {
      print(calibrate(paths, config, { force: Boolean(flags.force) }))
      return
    }
    case 'sync': {
      const dryRun = flags.dryRun === true || flags['dry-run'] === true
      const log = (m) => console.error(String(m))
      print(dryRun ? await syncLiveProfile(paths, config, { dryRun: true, log }) : await prepareSandbox(paths, config, { owner: 'sync', log }))
      return
    }
    case 'seed-credentials': {
      const source = path.resolve(flags.source || path.join(config.hostDshHome, '.credentials.yaml'))
      const target = paths.check(flags.target || path.join(config.sandboxRoot, 'data', 'dsh-home', '.credentials.yaml'))
      if (flags.dryRun === true || flags['dry-run'] === true) {
        print({ ok: true, dryRun: true, source: credentialsMeta(source), target: credentialsMeta(target) })
        return
      }
      print(copyCredentials(paths, config, { source, target, log: (line) => console.error(String(line)) }))
      return
    }
    case 'model-layer': {
      print(
        inheritModelLayer(paths, config, {
          source: typeof flags.source === 'string' ? flags.source : undefined,
          target: typeof flags.target === 'string' ? flags.target : undefined,
          dryRun: flags.dryRun === true || flags['dry-run'] === true,
          log: (line) => console.error(String(line)),
        }),
      )
      return
    }
    case 'backup': {
      print(ensureBackup(paths, config))
      return
    }
    case 'backup-verify': {
      // 校验 <sandboxRoot>/backup/portable-* 里每个文件的 sha256（backup.js 生成的说明一直引用它）
      const report = verifyBackup(paths)
      print(report)
      if (!report.ok) process.exitCode = 1
      return
    }
    case 'baseline': {
      if (flags.force || flags.forceBaseline || flags.forceCalibrate) {
        throw new Error('--force/--force-baseline/--force-calibrate 已移除：基线镜像自动对账（沙盒签名变化才新建代并保留上一代）')
      }
      const prepared = await prepareSandbox(paths, config, { owner: 'baseline', log: (m) => console.error(String(m)) })
      print({ ...prepared, verify: verifyBaseline(paths) })
      return
    }
    case 'audit': {
      if (!flags.path && !flags.spec) throw new Error('需要 --path 或 --spec')
      print(await auditCandidate(paths, config, { path: flags.path, spec: flags.spec }))
      return
    }
    case 'install-test': {
      if (!flags.path && !flags.spec) throw new Error('需要 --path 或 --spec')
      const result = await runInstallTest(paths, config, {
        path: flags.path,
        spec: flags.spec,
        restartCycles: flags.restartCycles !== undefined ? Number(flags.restartCycles) : undefined,
        stabilitySec: flags.stability !== undefined ? Number(flags.stability) : undefined,
        gpuWaitSec: flags.gpuWait !== undefined ? Number(flags.gpuWait) : 0,
        requireGpu: Boolean(flags.gpu),
        force: Boolean(flags.force),
        installLive: Boolean(flags.installLive),
        functionalCommand: flags.functionalCommand || flags.functional,
        log: (m) => console.error(`[gate] ${m}`),
      })
      print(result)
      return
    }
    case 'pipeline': {
      if (!flags.path && !flags.spec) throw new Error('需要 --path 或 --spec')
      const result = await runInstallTest(paths, config, {
        path: flags.path,
        spec: flags.spec,
        restartCycles: flags.restartCycles !== undefined ? Number(flags.restartCycles) : undefined,
        stabilitySec: flags.stability !== undefined ? Number(flags.stability) : undefined,
        gpuWaitSec: flags.gpuWait !== undefined ? Number(flags.gpuWait) : 0,
        requireGpu: Boolean(flags.gpu),
        force: Boolean(flags.force),
        installLive: flags.installLive !== false,
        functionalCommand: flags.functionalCommand || flags.functional,
        log: (m) => console.error(`[gate] ${m}`),
      })
      print(result)
      return
    }
    case 'restart-test': {
      print(await runRestartTest(paths, config, { runId: flags.run, cycles: flags.cycles ? Number(flags.cycles) : 1 }))
      return
    }
    case 'rollback': {
      const run = flags.run ? loadRun(paths, flags.run) : null
      const out = { ok: true, rolledBack: false, runId: run?.runId || null }
      if (run && run.stage !== 'disposed') {
        disposeRun(paths, run)
        run.stage = 'disposed'
        saveRun(paths, run)
        out.rolledBack = true
      }
      clearInterrupt(paths)
      if (flags.noSelfCheck !== true) {
        const manifest = readJson(paths.baselineManifest)
        if (manifest) {
          const check = await baselineSelfCheck(paths, config, manifest)
          out.selfCheck = check.test
          out.ok = check.test.status === 'pass'
        } else {
          out.ok = false
          out.selfCheck = { status: 'fail', detail: '尚无基线' }
        }
      }
      print(out)
      return
    }
    case 'hardware': {
      print(await sampleGpu())
      return
    }
    case 'self-check': {
      const manifest = readJson(paths.baselineManifest)
      if (!manifest) throw new Error('尚无基线，先运行 baseline')
      const check = await baselineSelfCheck(paths, config, manifest)
      print(check)
      return
    }
    case 'interrupt': {
      const option = flags.option
      if (!INTERRUPT_OPTIONS.some((o) => o.id === option)) throw new Error('option 必须是 ' + INTERRUPT_OPTIONS.map((o) => o.id).join('/'))
      const pending = readInterrupt(paths) || {}
      const record = { ...pending, option, decidedAt: nowIso(), reason: flags.reason || null }
      if (option === 'continue') {
        const runId = flags.run || pending.runId || readCheckpoint(paths)?.runId
        if (!runId) throw new Error('没有可续跑的副本（interrupt/checkpoint 都没有 runId）')
        clearInterrupt(paths)
        print({ ok: true, option, resume: await runRestartTest(paths, config, { runId, cycles: 1 }) })
        return
      }
      if (option === 'stop' || option === 'suspend' || option === 'disallow_tool') {
        writeInterrupt(paths, { ...record, stage: option === 'stop' ? 'stopped' : option === 'suspend' ? 'suspended' : 'disallowed' })
        print({ ok: true, option, record })
        return
      }
      return
    }
    case 'resume': {
      const cp = readCheckpoint(paths)
      const id = flags.run || cp?.runId
      if (!id) throw new Error('没有可续跑的断点')
      const run = loadRun(paths, id)
      if (!run || run.stage === 'disposed') throw new Error('副本已回退，需要重新安装测试')
      print({ ok: true, resume: await runRestartTest(paths, config, { runId: id, cycles: flags.cycles ? Number(flags.cycles) : 1 }) })
      return
    }
    case 'guard-check': {
      const command = flags.command || flags.cmd
      if (!command) throw new Error('需要 --command "<shell 命令>"')
      const execution = {
        name: flags.tool || 'pwsh',
        arguments: { command, workdir: flags.workdir || config.hostProfileDir },
      }
      print({ execution, decision: evaluateInstallCall(execution, config) || 'allow' })
      return
    }
    case 'guard-selftest': {
      const cases = guardSelfTest()
      print({ ok: cases.every((c) => c.ok), cases })
      return
    }
    case 'receipts': {
      print({
        receipts: readReceipts(paths),
        hostInstalls: listHostInstalls(paths),
      })
      return
    }
    case 'host-install': {
      const args = {
        path: flags.path,
        spec: flags.spec,
        confirm: flags.confirm === true ? undefined : flags.confirm,
      }
      print(flags.confirm ? await hostInstall(paths, config, args) : { preview: await previewHostInstall(paths, config, args), hint: '传 --confirm <包名> 才会真正写入主机' })
      return
    }
    case 'logs': {
      const gate = readJson(paths.gateFile)
      const id = flags.run || gate?.lastRunId
      if (!id) throw new Error('没有历史 run')
      const dir = paths.evidenceDir(id)
      const report = readJson(path.join(dir, 'report.json'))
      const ev = report?.evidenceDir || dir
      const logs = fs.existsSync(ev) ? fs.readdirSync(ev).filter((f) => f.startsWith('boot-')).sort() : []
      print({
        runId: id,
        report,
        bootLog: logs.length ? tailFile(path.join(ev, logs[logs.length - 1]), Number(flags.lines || 80)) : null,
        canary: readJson(path.join(paths.runRoot(id), '.sandbox-gate', 'canary-out', 'status.json')),
      })
      return
    }
    case 'clean': {
      const keep = Number(flags.keep || config.maxRunsKept)
      const dirs = fs.existsSync(paths.runs)
        ? fs.readdirSync(paths.runs).map((n) => ({ n, m: fs.statSync(path.join(paths.runs, n)).mtimeMs })).sort((a, b) => b.m - a.m)
        : []
      const removed = []
      for (const d of dirs.slice(keep)) removed.push(d.n)
      print({ removed, kept: dirs.slice(0, keep).map((d) => d.n) })
      return
    }
    default:
      console.error(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 20).join('\n'))
      process.exitCode = 2
  }
}

main().catch((error) => {
  console.error('[gate] ERROR', error?.stack || error)
  process.exitCode = 1
})
