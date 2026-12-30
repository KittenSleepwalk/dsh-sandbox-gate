# AGENT.md · @kittensleepwalk/dsh-sandbox-gate 操作契约

> 本文件是**给智能体看**的执行契约。给用户看的说明在 `README.md`，给插件开发者看的在 `docs/`。
> 不要把本文件内容转述给用户当作使用说明。

## 0. 一句话

任何候选插件在主机 profile 落地前，必须先在本插件的**一次性沙盒副本**里完成 `sandbox_gate_audit` +
`sandbox_gate_install_test`；只有 `verdict=pass` 才允许调用 `sandbox_gate_install` 写入主机。
**没有 pass 凭证的主机安装调用会被工具守卫直接拒绝**，不是靠自觉。

- 沙盒根：`<沙盒根>`

- 基线 profile：`web`；基线 active 条目：由基线自检写入 manifest（动态数量，不写死）

- 测试端口：从 `19001` 起；永久避开 `8889`、`18787`

- **沙盒源必须先就位**：`<沙盒根>` 必须是一份便携式 / U 盘版 DSH，硬判据是存在 `scripts/portable.mjs`
  （`assertSandbox()` 就认这个路径）。用户会在会话里把源交给你，两种形态：

  - **网址 + 安装地址**：如「沙盒源 `https://github.com/techjarves/Deepseek-Harness-Portable`，装到
    `<沙盒根>`」→ 下载 / clone / 解压到`<沙盒根>`，保留 `scripts/`→阅读沙盒文件判断是否需要安装，如果存在安装程序需要先进行沙盒DeepseekHarness的安装，比如`techjarves/Deepseek-Harness-Portable`里就有安装程序需要安装DeepseekHarness；
  - **本地路径**：如「沙盒源 `D:\DSH-SandBox`（已有一份便携版）」→ 不下载，只按目录约定校验。

  就位后按顺序做完再开始验收：`scripts/manifest.json` 的 `deepseekHarness` / `node` 对齐
  `sandbox_gate_calibrate` 读到的主机版本（适配）→ `sandbox_gate_sync` 对齐插件清单 →
  `node bin/gate.mjs backup` 备份（`backup-verify` 校验）→ 首次启动拉起 `runtimes/`。
  **缺 `scripts/portable.mjs` 时不要硬跑**，就按沙盒源 `https://github.com/techjarves/Deepseek-Harness-Portable`来拉取沙盒并运行里面的安装程序。

## 1. 硬规则（不得绕过）

1. **先审后测**：设计/修改插件后先 `sandbox_gate_audit`；安装前必须
   `sandbox_gate_install_test`。没有 pass 报告不得安装到主机。
2. **主机安装分两步**：`sandbox_gate_install`（`confirm=<包名>`）负责校验凭证并**准备交接**，
   `plugin_manager install_bundle` 负责**真正落盘**。原因：DESKTOP 的 `desktop` profile 在
   DSH 0.2.2+ 由 Electron 应用独占，dsh CLI 一律拒绝写入
   （`error: profile "desktop" is managed exclusively by the Electron application`）。
   不要绕过 CLI 直接改 profile 文件：App 内存态与磁盘态会不一致。
   守卫按凭证放行——同包同版本有 pass 凭证的 `plugin_manager.install_bundle` 允许并放行，
   没有凭证的拒绝；工具`pwsh` 里的 `dsh plugin add`、主机 profile 里的 `pnpm add` 一律拒绝。
3. **只写沙盒**：常规运行只写 `<sandboxRoot>\.sandbox-gate\**`；唯一例外是
   `sandbox_gate_install` 对主机 profile 的写入（有凭证 + confirm）。禁止写主机
   `DSH_HOME` 的其他目录，禁止占用主机 GUI 端口。
   **主机配置目录与 profile 目录不写死**：`lib/host-locate.js` 现算（`DSH_PROFILE_DIR` →
   `DSH_HOME/profiles/<profile>` → 缓存 → 结构检索 → 预算内扫描 → 历史默认兜底），
   需要强制指定时用工具参数 `hostProfileDir` / `hostDshHome`，或环境变量
   `DSH_GATE_HOST_PROFILE` / `DSH_GATE_HOST_HOME`。`sandbox_gate_status` 的 `host` 段会显示
   实际命中的路径与来源（`profileDirSource`），定位失败时附 `probed`。
4. **一次一个 run**：`state/gate.lock` 存在时不得并发；失败先读报告与回退，不要盲目重跑。
5. **不自动重启**：用户杀掉工具进程后立即停手，读 `interrupt.json`，把四选一交给用户；
   用户没选之前不得 `resume`。主机 DSH 的重启也永远由用户执行。
6. **候选不进门**：被测插件的源码工作副本放 `<sandboxRoot>\candidates\`，若用户有指定目录也做在这目录下一份副本；不得放进本插件目录。
7. **基线是兜底镜像**：候选只装进 `runs/<id>/root`；不得把候选写进基线。基线以同步后的沙盒 live 环境为母本，签名（核心版本+插件清单）变化时在独立代际目录构建候选、自检通过后原子切换 active 指针并保留上一代；任何失败不动当前 active。进入沙盒前强制同步主机核心与插件清单，失败 `blocked`。
8. **卸载走阶梯**：任何插件卸载都走 `sandbox_gate_uninstall`（先 `dryRun=true` 看框架与计划，
   再 `confirm=<包名>` 执行）；命令行 `dsh plugin remove` / 主机 profile 内 `pnpm remove` 会被守卫拒绝，
   `plugin_manager.remove_bundle` 是 Electron 独占 profile 时的合法通道（守卫放行）。
   顺序固定：pnpm → offline →（仅 Tauri）decouple → new-profile，每层结束做四项复核。
   具体流程见 `skills/plugin-uninstall/SKILL.md` 与 §4.1。卸载产物由 Tauri 壳启动清理接管时，
   必须让用户重启桌面端再确认。
9. **先判框架**：卸载前必须确认当前是 Tauri 还是 Electron（工具返回 `framework` 与 `frameworkEvidence`），
   Tauri 才有 decouple/启动清理兜底，Electron 只能用 `plugin_manager.remove_bundle`。
10. **自装必须落在持久目录**：桌面壳（Tauri）启动时会把“悬空的本地依赖”当孤儿预设静默卸载
   （`link:`/`file:` 的 target 不存在**或不是目录**即判悬空；`file:*.tgz` 的 target 是普通文件，必被清，
   见壳内 `collect_dangling_local_link_deps`）。
   所以本地安装一律 `link:` 到长期存在的目录，且中转目录规则固定为
   `<DSH 安装根>\@<插件设计者>\<插件>`（例如 `<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate`，
   与 profile 内 `node_modules\@<设计者>\<插件>` 完全一致；不再把所有插件塞进同一个 `@kittensleepwalk`），
   **禁止**用 `file:*.tgz` 或指向 `config\local-plugins` 之类会被清理的暂存目录。安装落盘后，
   `sandbox_gate_install` 会再跑一次 `sandbox_gate_registration` 检查；这是沙盒**唯一**的自动修复项
   （只修 `ORPHAN_PRONE_LOCAL_DEP`，其他检查项只报告）。被卸载后按
   `skills/plugin-uninstall/SKILL.md` 的“重装”步骤恢复。

## 2. 调用顺序

```
sandbox_gate_status
  ├─ registration.ok=false → sandbox_gate_registration（唯一自动修复项：file:*.tgz → 持久目录 link:）
  ├─ 无清单/主机已变 → sandbox_gate_calibrate
  ├─ parity.ok=false → sandbox_gate_sync（补齐主机插件；沙盒插件自身不装）
  ├─ 无基线 → sandbox_gate_install_test（会自动 ensureBaseline）
  └─ 有基线 → sandbox_gate_pipeline（= 审计 + 系统测试 + 装进 live 沙盒 + 启动验证 + 功能检查）
                → sandbox_gate_logs（看报告）
                → sandbox_gate_receipts（确认 pass 凭证）
                → sandbox_gate_install（confirm=<包名>，校验凭证并准备交接，返回 installMode=handoff）
                → plugin_manager install_bundle（target = handoff.target，真正落盘）
                → 用户重启主机 DSH（本插件不重启主机）
```

- 只做系统级验收、不改 live 沙盒：`sandbox_gate_install_test`（`installLive=false` 为旧行为）。
- `sandbox_gate_pipeline` 里 `T16` 失败会自动回退 live 沙盒安装；`T17` 失败同样回退。
- 模拟主机设计插件时：在模拟主机里调本插件 → 本插件指向真实沙盒根 → 测试通过后装回模拟主机；
  模拟主机目录本身不得进入本插件包或沙盒 live profile。
- 只是复测重启：`sandbox_gate_restart_test`。
- 失败或放弃：`sandbox_gate_rollback`（丢弃副本 + 基线自检）；**失败不得安装主机**。
- 用户强杀/中断：展示四选一 → `sandbox_gate_interrupt` → 需要时 `sandbox_gate_resume`。
- 用户说“继续任务”：先 `sandbox_gate_status` 读 checkpoint，再 `sandbox_gate_resume`。

## 3. 工具契约

所有工具默认 `sandboxRoot=<沙盒根>`；可传绝对路径覆盖。

| 工具                          | 参数                                                                                                               | 返回要点                                                                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox_gate_status`       | 无                                                                                                                | 主机核心版本、清单缓存、基线指纹、备份、上次结论、checkpoint、中断、GPU、live 沙盒注册状态（`live.coreVersion/gateRegistered/canary`）、`registration`（只读检查）                                      |
| `sandbox_gate_registration` | `repair?`（默认 `true`）                                                                                            | 扫 profile 的本地依赖；`ORPHAN_PRONE_LOCAL_DEP` = target 不存在/不是目录。唯一自动修复项：用已安装目录复制到持久中转目录并改写为目录依赖；其他问题只报告 |
| `sandbox_gate_calibrate`    | 无                                                                                                                | 重扫主机 asar 版本与 profile 依赖，写 `state/host-inventory.json`                                                                                                    |
| `sandbox_gate_sync`         | `dryRun?`                                                                                                        | 比对主机清单与沙盒 live profile：缺的用 `link:` 补全，移除沙盒插件自身/canary；`ok=true` 才算对齐。沙盒可多不可少                                                                              |
| `sandbox_gate_audit`        | `path` 或 `spec`                                                                                                  | `verdict=ok/warn/reject`、`findings`（A01–A13）、`gpuLikely`                                                                                                  |
| `sandbox_gate_install_test` | `path` 或 `spec`；可选 `restartCycles`(默认2) `stability`(30) `requireGpu` `gpuWait` `installLive` `functionalCommand` | `verdict`、`tests`、`failedItems`、`rollback`、报告路径；pass 时写凭证                                                                                                 |
| `sandbox_gate_pipeline`     | `path` 或 `spec`；`functionalCommand?`、`restartCycles`、`stability`、`gpuWait`、`force`                               | 固定流程：审计 → T01–T15 → 装进 live 沙盒(T16) → 启动验证 → 功能检查(T17)；失败自动回退 live 安装                                                                                     |
| `sandbox_gate_restart_test` | `runId`、`cycles`                                                                                                 | 对现有副本重复冷启动并判定                                                                                                                                             |
| `sandbox_gate_rollback`     | `runId`                                                                                                          | 丢弃副本、基线自检                                                                                                                                                 |
| `sandbox_gate_receipts`     | 无                                                                                                                | 已通过的包名/版本/内容哈希/runId，以及主机安装历史                                                                                                                             |
| `sandbox_gate_install`      | `path` 或 `spec` + `confirm=<包名>`                                                                                 | 校验凭证与内容哈希后：主机 profile 由 Electron 独占（检出 `.harness.pid` / `.plugin-manager`）→ **直接**返回 `installMode=handoff` + `handoff.target`，**不调用 dsh CLI**；否则才调 CLI 写入 |
| `sandbox_gate_hardware`     | `waitSec`                                                                                                        | GPU 采样、占卡进程、是否空闲                                                                                                                                          |
| `sandbox_gate_interrupt`    | `runId`、`option`                                                                                                 | `continue` / `disallow_tool` / `suspend` / `stop`                                                                                                         |
| `sandbox_gate_resume`       | `runId`、`cycles`                                                                                                 | 从 checkpoint 续跑并出报告                                                                                                                                       |
| `sandbox_gate_guard_test`   | 无                                                                                                                | 守卫判定表自测，验证“直接 add 被拒、其他目录放行”                                                                                                                              |
| `sandbox_gate_seed_credentials` | `source?`、`target?`、`dryRun?`                                                                                | 把主机（或指定源）`.credentials.yaml` **字节复制**到沙盒 `<sandbox>/data/dsh-home/`；返回只有 `{exists,path,bytes,mtime,sha256_16}` 元数据，**永不读取/打印凭据内容**；覆盖前备份 `.bak-<时间戳>` |
| `sandbox_gate_inherit_model_layer` | `source?`、`target?`、`dryRun?`                                                                            | 只把主机 patch 的 `llm-deepseek` + `agent-default-model` 两条写进沙盒 `profiles/<profile>/cordis.patch.yml`；白名单外条目（UI/MCP/主机偏好）不继承；幂等、写前备份 |
| `sandbox_gate_logs`         | `runId`、`lines`                                                                                                  | 报告 JSON、boot 日志尾部、canary 快照                                                                                                                               |
| `sandbox_gate_uninstall`    | `name` + `confirm=<包名>`；`mode`（auto/pnpm/offline/decouple/new-profile/full）、`dryRun`、`newProfileName`、`allowNewProfile`、`allowSelf`、`allowCore`、`repairLockfile` | 分层卸载：pnpm → offline →（Tauri）decouple → new-profile；返回框架证据、每层结果、四项复核、备份目录、`/<run>-record.json`；未传 confirm 只返回计划 |
| `sandbox_gate_uninstall`    | `name`、`confirm=<包名>`、`dryRun`、`mode`(auto/pnpm/offline/decouple/new-profile/full)、`newProfileName`、`framework`、`allowNewProfile`、`allowSelf`、`allowCore`、`repairLockfile` | 框架判定（tauri/electron/generic 及证据）、四项安装状态、阻塞项、逐层结果、`recordFile`；`dryRun` 或缺 `confirm` 时只返回计划 |
| `sandbox_gate_uninstall`    | `name`、`mode`(auto/pnpm/offline/decouple/new-profile/full)、`confirm=<包名>`、`dryRun?`、`allowNewProfile?`、`allowSelf?`、`allowCore?`、`repairLockfile?` | 框架判定（tauri/electron/generic）、分层执行结果、四项复核、卸载记录 `<run>-record.json`；无 confirm 时只返回计划 |

CLI 与工具共用同一套逻辑（无需模型）：

```powershell
$node = "<沙盒根>\runtimes\windows-x64\node\node.exe"
cd "<沙盒根>\dsh-sandbox-gate"
& $node bin\gate.mjs status
& $node bin\gate.mjs registration --no-repair
& $node bin\gate.mjs audit --path <候选目录>
& $node bin\gate.mjs install-test --path <候选目录> --stability 30
& $node bin\gate.mjs guard-check --command "dsh plugin --profile desktop add foo"
& $node bin\gate.mjs guard-check --command "dsh plugin --profile desktop remove foo"
& $node bin\gate.mjs receipts
& $node bin\gate.mjs logs --lines 120
```

### 3.1 `dshsandbox`：装沙盒的独立命令（与 `dsh` 分开）

`dsh` 是主机命令；往沙盒装一律走 `bin/dshsandbox.mjs`（或可以直接操作文件link或copy到沙盒里）：

- **两份副本**：插件内 `bin/dshsandbox.mjs`、沙盒内 `<sandboxRoot>/bin/dshsandbox.mjs`，内容一致；
- **不注册系统 PATH**，调用时给绝对路径；
- **绝对路径来自相对映射**：脚本位于 `<sandboxRoot>/bin/` 时根即其上一级；插件内那份用 `--root` /
  `DSH_GATE_SANDBOX_ROOT` / 默认根兜底；
- **强隔离**：`DSH_HOME` 强制指向 `<sandboxRoot>/data/dsh-home`，目标 profile 不在沙盒根内直接拒绝，
  解析出主机 home 也直接拒绝。

**两种安装模式必须分开用，不要混**：

| 模式       | 用途                          | 命令                        | 装完自检                                            |
| -------- | --------------------------- | ------------------------- | ----------------------------------------------- |
| `link`   | 把**本机**已装插件映射进沙盒（parity 对齐） | `link <本机插件目录>`           | 必须是链接，且指向该目录；目标在沙盒根内直接拒绝                        |
| `entity` | 把插件**实体**装进沙盒（隔离测试单个插件）     | `entity <spec\|tgz 绝对路径>` | 内容必须在 `<profileDir>` 内；指向 candidates/ 或主机目录即判失败 |

> 注意：`entity` 用**目录**当参数时 pnpm 会装成 `link:`，自检会拒绝——这正是 T16 早期误判的根因。
> 要隔离测试本地候选，先 `npm pack` 成 tgz 再 `entity <tgz>`。

```powershell
$node = "<沙盒根>\runtimes\windows-x64\node\node.exe"
$cli  = "<沙盒根>\bin\dshsandbox.mjs"
& $node $cli where                                   # 打印解析出的 root/home/profile/工具路径/hostHome（hostHome 现算，不写死）
& $node $cli link   "<主机 profile 目录>\.dsh-local-plugins\dsh-folder" --profile web --bundle
& $node $cli entity dsh-context@0.85.1 --profile web --bundle
& $node $cli entity D:\...\{tarball}.tgz --profile web --bundle
& $node $cli remove dsh-context --profile web
& $node $cli list --profile web                      # 列出 link 数量与目标
& $node $cli dsh --profile web plugin list           # 用沙盒的 dsh 二进制，DSH_HOME 指向沙盒
```

## 4. 主机安装守卫（不是建议，是拦截）

插件在 `tools.guard` 注册单调拒绝，拦截三类调用：

1. `pwsh` / `bash` / `terminal` 里的 `dsh plugin ... add`（未指定其他 profile 时按**真实主机 profile**，
   名字由 `host-locate.js` 现算，不假定叫 desktop）；
2. workdir/`--dir` 落在**主机 profile 目录**（`hostProfileDir`，自动定位）的 `pnpm|npm|yarn add|install`；
3. `plugin_manager` 且 `action=install_bundle`。

判定：解析目标包名/版本 → 在 `state/receipts.json` 找同包同版本的 `verdict=pass` 凭证 →
有则放行，无则拒绝并提示先 `sandbox_gate_install_test`。registry/远程源**必须带版本或提交**；
不带版本的 `dsh plugin add foo` 直接拒绝，避免同名旧凭证放行新版本。
`plugin_manager.install_bundle` 走同一条凭证判定：这正是 Electron 独占 profile 时 handoff 落盘
不会被挡的原因；没有凭证的 plugin_manager 安装同样拒绝。
`@kittensleepwalk/dsh-sandbox-gate` 自身安装放行，否则无法升级守卫。

`path` 候选在 `sandbox_gate_install` 里还会校验 `contentHash` 与测试时一致，防止“测完又改”。

边界：只覆盖 DSH 工具层。用户自己在外部终端安装、或直接改 profile 文件，不在此守卫保护范围内。

## 4.0 主机安装阶梯（pnpm → 文件级）

`sandbox_gate_install` 的 `mode` 决定落盘方式，前置条件（pass 凭证 + contentHash + `confirm`）完全一致：

1. **auto（默认）**：path 候选先 `pnpm pack` 成 tarball 存进 `<hostDshHome>/plugin-archives`，
   再交给 dsh CLI 或 Electron 的 `plugin_manager`。Electron 独占 profile 时返回
   `installMode=handoff`，由 `plugin_manager install_bundle` 落盘。**pnpm pack 或 `plugin add`
   失败时自动降级到第 2 步**（`autoFallback:true`，结果带 `pnpm` 失败详情），不需要再手动调一次。
2. **offline（文件级兜底）**：`mode="offline"` + `path=<插件目录>`。不跑 pnpm、不联网、不过供应链校验：
   先把 `path` 复制到中转目录（默认 `<DSH 安装根>\@<设计者>\<插件>`，如
   `<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate`；可传 `stage:false` 关闭，
   或设配置 `offlineStageDir`/环境变量 `DSH_GATE_STAGE_DIR`），再对副本做等价 pnpm `link:` 的四步：
   写 profile `dependencies`（`link:<副本>`）→ 补 `dsh.profile.bundles` →
   `node_modules/<name>` 建 junction（指向副本）→ 补 `pnpm-lock.yaml` 的 `importers[.].dependencies`。
   写入前备份 profile 四件套，写完用 `inspectPackage` 复核。

   为什么必须经中转：设计工作区（插件源码目录）只读。若直接 `link:` 工作区，改源码就等于改线上安装、
   卸载只删链接不删源码、桌面壳还会把工作区当悬空依赖清理。复制时跳过 `node_modules`/`.git`/测试产物。

触发时机：`plugin_manager`/pnpm 报错（典型是 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`，
lockfile 里有未过最小发布龄的包，任何 pnpm 安装都会先失败在这一步）。CLI 路径已自动降级；
handoff 路径由 `plugin_manager` 真正执行，失败后再调一次 `mode="offline"`。
仍要重启 DSH 才生效；中转副本必须留在**长期存在**的目录，否则桌面壳启动时按悬空 link 清掉。

## 4.1 插件卸载阶梯

卸载入口只有 `sandbox_gate_uninstall`，其余 shell 级 remove 一律被守卫拒绝（`plugin_manager.remove_bundle` 除外）。
工具与技能 `skills/plugin-uninstall/SKILL.md` 共用同一套判定。

先判框架：Tauri（profile 依赖 `dsh-tauri`/`dsh-taiwind`、存在 `%APPDATA%\dsh-tauri`）才允许 decouple；
Electron（`%APPDATA%\@deepseek-ai\dsh-desktop`、profile 内 `.harness.pid`/`.plugin-manager`）只能 pnpm/offline + `plugin_manager.remove_bundle`。

阶梯（`mode=auto` 是 pnpm → offline）：

1. **pnpm**：`dsh plugin --profile <p> remove <pkg>`；退出码 0 **且**四项复核通过才算成功。
2. **offline**：备份 → 删三处依赖节 → 删 `dsh.profile.bundles` 条目 → 剥 `cordis.patch.yml` 引用
   （整块 `id:`/`name:`、`remove:` 内联列表元素、清空的 `insert:` 头）→ `lstat` 判入口删 junction（不递归）→ 再复核。
3. **decouple**（仅 Tauri）：依赖改写成 `file:<hostDshHome>/plugin-archives/<name>.tgz`，
   交给桌面端启动清理；未触发也只是合法 spec，不破坏启动。
4. **new-profile**（需 `allowNewProfile=true`）：克隆 `<profile>-safe-<日期>`，保留其余插件，
   `node_modules` 用 junction 复用；完成后必须让用户重启并切换档案。

四项复核：依赖节、`dsh.profile.bundles`、`<profile>/node_modules/<pkg>`、`cordis.patch.yml`/`cordis.yml` 引用。
备份在 `.sandbox-gate/backup/uninstall-<run>/`，记录在 `.sandbox-gate/logs/<run>-record.json`。

阻断：`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 永久拒；`@deepseek-ai/*` 需 `allowCore=true`；
`excludePlugins`（含 `dsh-tauri`/`dsh-taiwind`）拒；守卫自身需 `allowSelf=true`。

## 5. 判定与失败处理

`verdict=pass` 仅当必需项全部非 fail：

`T01` 启动、`T02` 两次冷重启、`T03` session 完整、`T04` 其他插件不崩、`T05` 候选已挂载、
`T06` 稳定性、`T08` 主机未变、`T09` 回退可用、`T15` 启动时延 ≤40s；
`installLive=true` 时额外要求 `T16`（装进 live 沙盒并启动后仍 active，失败自动回退）。

其余项按场景参与：`T07` 会话冒烟（默认 skip）、`T10` 冲突、`T11` GPU、`T12` 外部强杀、
`T13` 续跑、`T14` 备份校验、`T17` 功能检查（提供 `functionalCommand` 时参与）。

- `verdict=fail`：读取 `failedItems` 与 `evidence/<runId>/report.md`；回退已自动执行（`T09` 证明），
  不要在原副本上“修一修再跑”，重新走 `install_test`；**失败不得安装主机**。
- `status=interrupted`：`interrupt.json` 里有正在测试的候选、测试项、被杀的进程命令；把
  `interruptOptions` 原样交给用户选择，不要自行 continue。
- `verdict=reject`：静态审计已拒绝（主机路径、端口、id 冲突等），不要尝试安装。

## 6. 状态与证据位置

```
<sandboxRoot>/.sandbox-gate/
├─ state/{host-inventory.json,gate.json,checkpoint.json,interrupt.json,gate.lock,
│         receipts.json,host-installs.json}
├─ core/<版本>/
├─ baseline/{root,manifest.json}
├─ runs/<id>/{root,run.json,...}
├─ evidence/<id>/{report.json,report.md,boot-*.log}
└─ backup/portable-<版本>/
```

## 7. 已知边界

- `T07` 需要真实模型凭据，默认跳过；`T03` 只覆盖 session 文件级完整性。
- `dsh-tauri*` / `dsh-taiwind` 含主机绝对路径，默认不进沙盒，只作为 parity 排除项。
- 带原生 postinstall 的依赖用 `onlyBuiltDependencies` 白名单，其他构建脚本默认忽略。
- GPU 门控只在启动前判断；测试期间仍会占用本机 GPU/CPU。
- 守卫只在本插件已安装且已加载的主机会话里生效；装完需要重启主机 DSH。
