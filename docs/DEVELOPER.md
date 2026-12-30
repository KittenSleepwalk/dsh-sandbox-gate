# 开发者文档 · @kittensleepwalk/dsh-sandbox-gate

> 本目录只放**给插件开发者**看的内容：架构、模块边界、数据格式、扩展点。
> 给用户看的在根目录 `README.md`；给智能体看的执行契约在根目录 `AGENT.md`。
> 三者不要互相复制。

## 1. 设计约束

1. **主机零写**：运行期只写 `<sandboxRoot>/.sandbox-gate/**`；唯一的例外是
   `sandbox_gate_install` 在拿到 pass 凭证 + `confirm` 后写主机 `desktop` profile。
2. **一次性副本**：候选只装进 `runs/<id>/root`。失败 = 丢弃副本 + 基线自检，不做“原地修复”。
3. **基线代际镜像**：`baseline/generations/<genId>/root` 构建时写入；候选永远不进基线。`baseline/manifest.json` 是指针，签名一致且指纹通过才复用，否则新建候选代→自检→原子切换并保留上一代；构建失败/自检失败只清理候选，active 与上一代不动。
4. **无模型观测**：沙盒内注入 canary 插件，把 loader 条目状态写盘；测试用文件判断，不消耗 LLM token。
5. **不自动重启**：外部杀进程只记录、停手，由用户四选一。
6. **不依赖主机 core**：`.sandbox-gate/core/<版本>` 单独安装与主机同版本的 `@deepseek-ai/dsh`；
   不走 `portable.mjs`（它会按自带 manifest 重装 0.1.7）。
7. **主机副本与沙盒解耦**：主机 `desktop` profile 里安装的是
   `%USERPROFILE%\.dsh\local-plugins\dsh-sandbox-gate` 的副本（link 到主机自己的目录），
   不是沙盒工作区里的源码目录。清理/重建沙盒不会影响主机加载本插件；升级时先改工作区、
   测试通过后再同步副本并让主机重载。
8. **live 沙盒 = 已同步环境，不是测试副本**：`data/dsh-home/profiles/web` 由
   `.sandbox-gate/tools/sync-live-profile.mjs` + `sandbox_gate_sync` 维护，包含主机所有可安装插件
   （本地插件用 `link:` 指向主机目录），**不装沙盒插件自身、不注入 canary**。
   `runtimes/windows-x64/dsh` 是指向 `.sandbox-gate/core/<host 版本>` 的 junction。
   测试仍然只操作 `runs/<id>/root`；live 环境只用于人眼查看和日常使用。

## 1.5 主机布局定位（为什么不写死路径）

DSH Desktop 允许把配置目录（`DSH_HOME`）挪到任意位置，profile 名也不保证叫 `desktop`，
所以本插件**任何地方都不写死** `~/.dsh/profiles/desktop`，统一走
`lib/host-locate.js → resolveHostLayout()`。解析顺序（先用 DSH 自己给的，再检索）：

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | `hostProfileDir` / `hostDshHome` 工具参数 | 用户或上层显式指定，最高优先级；值不合法会被跳过 |
| 2 | `DSH_GATE_HOST_PROFILE` / `DSH_GATE_HOST_HOME` | 本插件的覆盖变量 |
| 3 | `DSH_PROFILE_DIR` | DSH 注入给子进程的 profile 目录，最精确 |
| 4 | `DSH_HOME` + `DSH_PROFILE`（或 `profiles/` 下唯一项） | 环境变量存在时优先在此下找 |
| 5 | `host-inventory.json` 缓存 | 只是提示，**每次重新做结构校验**；DSH 再挪一次自动失效 |
| 6 | 结构检索 | 在候选根下找 `*/profiles/<name>/package.json`（允许中间多一层） |
| 7 | 预算内兜底扫描 | 1.5–2.5s、目录数上限、跳过系统/缓存目录；只在前面全失败时跑 |
| 8 | `~/.dsh/profiles/desktop` | 仅兜底，返回 `resolved:false`，不假装有效 |

"结构合格"的判定只看形状：目录里有 `package.json`，且父目录名为 `profiles`
（或同时具备 ≥2 个运行时标记，如 `.harness.pid`、`.plugin-manager`、`cordis.yml`、
`pnpm-lock.yaml`、`node_modules`）。**不看配置文件名、不看软件目录结构、不看 profile 名**，
因此 DSH 后续改名或换布局仍能命中；命中多个时按
「profile 名与 `DSH_PROFILE` 一致（+100）> 端口与当前 GUI 一致（+50）> 标记数量 > mtime」排序。

解析结果写进 `config`：`hostDshHome` / `hostProfileDir` / `hostProfileName` /
`hostProfileSource`（来源标记，如 `env:DSH_PROFILE_DIR`、`cache:host-inventory`、`scan:...`）/
`hostProfileResolved`。`sandbox_gate_status` 会原样展示，定位失败时附 `probed`（找过哪些地方）。

## 2. 模块图
```
lib/
├─ index.js        插件入口：注册 19 个工具 + tools.guard；所有返回值做 lossless JSON 归一化
├─ config.js       默认路径/端口/阈值；禁 8889、18787；GPU 阈值 util 40% / mem 65%
├─ host-locate.js  主机 DSH_HOME / profile 定位（环境变量 → 缓存 → 结构检索 → 预算内扫描）
├─ paths.js        GatePaths：所有路径必须落在 sandboxRoot 内；拒绝主机 DSH_HOME/profile
├─ host.js         从 core.asar 读主机 core 版本、profile 依赖/ bundles、主机指纹、端口占用
├─ backup.js       portable 原始文件备份 + SHA256SUMS 校验
├─ baseline.js     安装 core、生成基线 profile、复制 link/file 依赖、pnpm install、原子替换
├─ run.js          创建/销毁一次性 run 副本；迁移 node_modules/.modules.yaml 的 virtualStoreDir
├─ audit.js        A01–A13 静态审计（结构、路径、端口、进程、符号链接、id 冲突、GPU 提示）
├─ launch.js       启动/停止沙盒 dsh；解析 token URL；canary 读取；进程快照
├─ sessions.js     session 文件扫描、zstd 解压、事件数、损坏检测、前后对比
├─ hardware.js     nvidia-smi 采样与空闲判断
├─ state.js        lock / checkpoint / interrupt / receipts / host-installs
├─ pipeline.js     编排：基线、bootOnce、T01–T17、报告、回退、install/restart test
├─ live.js         live 沙盒安装（候选复制进 sandbox/candidates）、临时 canary 启动验证、功能命令
├─ guard.js        tools.guard 安装拦截；解析 shell / plugin_manager 安装意图；8 条自测
├─ parity.js       主机插件清单 ↔ live profile 比对；缺项 link: 补全；移除沙盒自身/canary
├─ host-install.js 凭证校验 + 调 dsh CLI / 交接 plugin_manager 写 desktop profile + 安装记录
├─ offline-install.js 文件级安装（pnpm 的 link: 等价物）：先复制到中转目录，再写 dependencies + bundles + junction + lockfile importer
├─ registration.js 本地依赖注册形态检查（ORPHAN_PRONE_LOCAL_DEP）与唯一自动修复：目录型 link: 重写
├─ uninstall.js     分层卸载（pnpm → offline → decouple → new-profile）与安装后复核
├─ util.js          进程/文件/哈希/原子写等基础工具
├─ secrets.js      凭据定位/元数据（不读内容）/字节复制到沙盒 + 覆盖前备份
└─ model-layer.js  模型定义层白名单继承（llm-deepseek / agent-default-model）

bin/gate.mjs       CLI：与工具共用 lib，用于无模型、确定性自测
canary/            沙盒内的只写盘观测插件（file: 依赖注入）
fixtures/          故障注入插件（crash-apply/crash-process/corrupt-session/half-session/
                   hang-apply/conflict-id/spawn-tool/host-write）
backup/            portable 原始文件备份（随插件分发）
```

## 3. 一次 install_test 的生命周期

```
acquireLock
→ cachedInventory（无则 calibrate）
→ ensureBackup
→ auditCandidate（reject 直接返回；warn 需 force）
→ needsGpu? gpuGate
→ ensureBaseline（构建/校验指纹；首次启动记录 baselineActive 与 baselineNoise）
→ hostSnapshot(before)
→ createRun：复制 data/scripts，junction runtimes/bin/packages，relocateVirtualStores
→ stageCandidate：复制候选 → pnpm add --ignore-scripts → 按需写入 profile bundles
→ bootOnce × (1 + restartCycles)
→ aggregateTests（T02/T05/T06/T03/T04/T15…）
→ [installLive] 候选复制进 <sandbox>/candidates → pnpm add 到 live profile
→ [installLive] verifyLiveBoot（临时 canary patch + --patch 启动，30s 内等候选 active）
→ [installLive] functionalCommand → T17
→ [installLive 失败] rollbackLiveInstall（pnpm remove + 恢复 profile 备份）
→ disposeRun
→ baselineSelfCheck（T09）
→ hostSnapshot(after)（T08）
→ T10 冲突 / T14 备份 / T11 GPU
→ writeReport + writeReceipt(pass)
→ releaseLock
```

失败路径同样 `disposeRun` + `baselineSelfCheck`；异常中断保留 run 与 checkpoint，供 resume。

## 3.5 主机安装的三层落盘

`host-install.js` 先过凭证/`contentHash`/`confirm` 三道闸，再按 `mode` 落盘：

1. **CLI**：非独占 profile 直接 `dsh plugin --profile <p> add <tgz|spec>`；`link:` 结果视为失败。
   `mode:"auto"` 下 `pnpm pack` 或 `plugin add` 失败会**自动转第 3 步**（`autoFallback:true`，
   结果附 `pnpm:{stage,exitCode,stderrTail}`；`host-installs.json` 同步记 `autoFallback`）。
2. **handoff**：Electron 独占 profile（存在 `.harness.pid` 或 `.plugin-manager`）不敲 CLI，
   返回 `installMode=handoff`，由 `plugin_manager install_bundle` 落盘；失败时返回 `fallback` 提示改走 offline。
3. **offline**：`lib/offline-install.js`。设计工作区只读，先 `stagePlugin()` 把插件目录复制到中转目录
   （默认 `<DSH 安装根>\@<设计者>\<插件>`，即 `<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate`
   这种与 profile 完全一致的结构；`config.offlineStageDir` / `DSH_GATE_STAGE_DIR` 可改，
   `args.stage === false` 关闭），再对**副本**做等价 pnpm `link:` 的四件事，先备份 profile 四件套：

   ```text
   dependencies[name] = link:<stageDir>
   dsh.profile.bundles += name              （仅当目标包声明 dsh.bundle）
   node_modules/<name> = junction(stageDir)
   pnpm-lock.yaml → importers[.].dependencies[name] = { specifier, version: link:<相对副本路径> }
   ```

   复制时跳过 `node_modules`、`.git`、`.sandbox-gate`、`_upload`、`gen`、`images`；源目录与中转目录
   互相包含时直接拒绝。`installOffline` 的结果带 `staged: { from, dir }`，`host-installs.json` 同步记录
   `stagedFrom` / `stagedDir`。

   lockfile 用行级编辑（`upsertLockfileImporter`），按包名排序插入；结构不认识就跳过并告警。
   写完后用 `inspectPackage`（与卸载共用）复核 dep/bundle/node_modules 三项。

   **中转站规则（2026-12-13 起）**：中转根 = DSH 安装根（`DSH_HOME` 形如 `<root>\config`
   时取上一层 `<root>`；其他布局直接用 `DSH_HOME` 本身），
   子目录必须与 profile 内部规则一致：`@<插件设计者>\<插件>`（无 scope 包名要求显式
   `designer`；未给时按包名平铺仅是旧调用兼容）。早期"所有插件平铺进
   `<DSH 安装根>\@kittensleepwalk`"的做法已废弃——它让无 scope 的包（如 `dsh-our-free-model`）
   被打上错误的设计者、也让 `pnpm` 的相对路径解析反复出问题。旧目录下的副本只是历史遗留，
   现行安装/迁移一律写 `<root>\@<designer>\<pkg>`；`stagingRel()` 负责该映射（无 scope 包名需显式
   `designer`）。当前主机已按新规则迁移：5 个 `@kittensleepwalk/*` 与 `@ebony-vinyl/dsh-our-free-model`
   都落在 `<DSH 安装根>\@<scope>\<pkg>` 并用 junction 链进 profile。

回归：`node test/offline-install.smoke.mjs`（19 项，含中转复制、排除 node_modules、指向副本、
幂等与「装完能被离线卸载清干净」）、`node test/registration.smoke.mjs`（注册检查、tgz 修复、
不可修复项不写 profile）、
`node test/lockfile-roundtrip.mjs`（对着真实 profile 的 lockfile 做删-加往返，要求逐字节一致）。

## 3.6 注册检查（唯一自动修复项）

`lib/registration.js` 只查一件事：profile 的 `dependencies` / `devDependencies` /
`optionalDependencies` 里，`link:` / `file:` 的 target 是否存在且为目录。

- 不存在或不是目录（典型：`file:*.tgz`，target 是普通文件）→ `ORPHAN_PRONE_LOCAL_DEP`。
  桌面壳下次启动会把它当孤儿预设，从依赖和 `dsh.profile.bundles` 里静默移除。
- 可修复时，`repairLocalRegistration()` 用已安装的 `node_modules/<name>` 目录复制到持久中转目录，
  再调 `installOffline()` 写成目录型 `link:`；没有可复制来源的只记 `failed`，不改 profile。
- 这是沙盒**唯一**的自动修复项。`sandbox_gate_status` 只读展示；`sandbox_gate_registration`
  默认修复、`repair=false` 只检查；`hostInstall` 成功落盘后自动跑一次。其他检查项（缺 bundle、
  patch 引用、node_modules 入口等）只报告。

## 4. 判定语义

- `pass`：`REQUIRED = [T01,T02,T03,T04,T05,T06,T08,T09,T15]` 全部非 fail；
  `installLive=true` 时再加 `T16`（装进 live 后启动仍 active；失败自动回退 live 安装）。
- `T17` 只在提供 `functionalCommand` 时参与；失败同样回退 live 安装并判 fail。
- 单个测试状态为 `pass | fail | warn | skip`；`warn` 不阻断，`skip` 不计入必需项。
- `T06` 有 warmup：canary active 达到基线 90% 后才开始计时；心跳阈值 8s，canary 自身 2s 写盘。
- `T15` 用 `bootMs` 判断，默认 40s；半成品插件 apply 阻塞会在这里暴露。
- `T04` 的噪声白名单：`EBUSY ntuser.dat`、`hmr`；其余 `Error:|FAILED|failed to activate|ENOENT|EACCES` 记为新增错误。
- 外部杀进程：只把生命周期 ≥6s 的子进程消失当作“用户杀了工具”，短暂 pnpm/git 子进程忽略。
- 主机注册检查不参与 T01–T17 的 pass 判定；它只回答“这个本地依赖能不能活过下一次桌面壳启动”。

## 5. 数据格式

`state/gate.json`（最近一次）：

```json
{ "status": "pass|fail|interrupted", "runId": "...", "verdict": "pass|fail",
  "candidate": {"name":"...","version":"..."}, "finishedAt": "ISO",
  "tests": {"T01":{"status":"pass","detail":"..."}}, "failedItems": [] }
```

`state/receipts.json`：数组，元素
`{verdict,packageName,version,spec,kind,contentHash,runId,coreVersion,recordedAt}`。

`state/interrupt.json`：`{reason,stage,runId,candidate,toolProcess:{pid,command,livedMs},options}`。

`evidence/<runId>/report.json`：完整 `tests`、`failedItems`、`hostBefore/After`、`audit`、`baseline`。

## 6. 守卫的接入点

`registerGuard(ctx, config, log)` 调 `ctx.tools.guard(fn)`。`fn(execution)` 返回 `undefined` 放行，
返回字符串即拒绝（字符串会原样给模型看）。`execution` 含 `name`、`arguments`。
新增拦截面时：

1. 在 `extractInstallIntent` 增加工具名/参数解析；
2. 在 `guardSelfTest` 增加“应拒绝”和“应放行”各一条；
3. 跑 `node bin/gate.mjs guard-selftest`，8/8→N/N；
4. 不改变既有拒绝顺序（self-add 放行必须保留）。

## 7. 扩展测试项

1. 在 `pipeline.js` 的 `bootOnce` 或 `aggregateTests` 产出 `{status, detail}`；
2. 若要阻断，加入 `REQUIRED` 与 `ID_NAMES`；
3. 用 fixtures 造一个能稳定触发失败的插件；
4. 同时更新 `AGENT.md` 的测试表与用户 `README.md` 的测试表；
5. 回归跑一遍 `install-test`（至少 crash-process / corrupt-session / hang-apply 三个）。

## 8. 调试

```powershell
$node = "<沙盒根>\runtimes\windows-x64\node\node.exe"
cd "<沙盒根>\dsh-sandbox-gate"

& $node bin\gate.mjs status
& $node bin\gate.mjs baseline
& $node bin\gate.mjs self-check
& $node bin\gate.mjs logs --lines 150
& $node bin\gate.mjs guard-selftest
```

- 基线启动失败：先看 `baseline/manifest.json` 的 `warnings` 与 `boot-*.log`。
- pnpm 虚拟商店错误：检查 run 副本里的 `node_modules/.modules.yaml` 的 `virtualStoreDir` 是否指向本 run。
- 候选装不上：检查 `runs/<id>/.sandbox-gate/install.log`。
- 主机安装被拒：看 `state/receipts.json` 是否有同包同版本 pass；`path` 候选还要 contentHash 一致。

## 9. 内核兼容（DSH 0.3 起）

DSH `@deepseek-ai/dsh-tools` 0.3 把工具定义收紧成“必须声明输出形状”，不满足的插件会**整插件
不激活**（报 `tool "<name>" must declare output { schema, render, presentationMeta? }`）：

1. `ctx.tools.register` 的每个定义都必须有 `output: { schema, render }`；`schema` 是**原始 JSON Schema**，
   不是 `defineTool` 的 author-spec（两者约定不同，混用会报 `parameters.type must be a value schema object`）。
2. 支持的 schema 子集只有 `type/oneOf/properties/required/additionalProperties/items/enum/const`
   加注解 `description/title/default/examples`；`type` 必须是**单个字符串**（不支持 type 数组），
   `oneOf` 至少两个分支且不能与 `type` 并存。
3. 本插件的 `OUT()`（`lib/index.js:54`）用覆盖全部 JSON 值的 `oneOf` 联合，兼容对象/数组/字符串/
   数字/布尔/null 六类返回值；`execute` 结果先过 `toLossless` 再交回内核。
4. 回归命令（需要能装 npm 包的环境）：

   ```powershell
   $d = "$env:TEMP\dsh-tools-probe"; mkdir $d -Force; cd $d
   '{"name":"probe","private":true,"type":"module"}' | Set-Content package.json
   & "D:\C盘\Software\nodejs\node.exe" "D:\C盘\Software\nodejs\node_modules\npm\bin\npm-cli.js" i @deepseek-ai/dsh-tools@0.3.0-rc.1
   # 用 assertSupportedJsonSchema 校验 lib/index.js 的 OUT() 与每个工具的 parameters
   ```

5. 桌面壳（Tauri）启动时会把“悬空的本地链接依赖”当孤儿预设静默卸载（`link:`/`file:` 目标目录
   不存在即判悬空，壳内函数 `collect_dangling_local_link_deps`）。本插件自装必须 `link:` 到长期
   存在的目录（规则：`<DSH 安装根>\@<插件设计者>\<插件>`，如
   `<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate`），禁止 `file:*.tgz` 或
   指向 `config\local-plugins` 等暂存目录，否则下次启动会被静默卸载。

## 10. 已知取舍

- 不修改 DSH loader/CLI，因此无法拦截插件市场一键安装与外部终端；守卫只覆盖工具层。
- `dsh-tauri*` 需要主机绝对路径与 Electron 环境，默认排除，不纳入 parity。
- 构建脚本默认不执行，只对 `onlyBuiltDependencies` 白名单放行；需要原生构建的插件会审计 warn。
- 沙盒与主机共用同一块磁盘和用户权限，不是 OS 级隔离；它的价值是“可丢弃 + 不改主机”。
- `T07` 需要真实模型，未纳入必需项。
