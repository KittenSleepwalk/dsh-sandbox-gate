<div align="center">

# dsh-sandbox-gate

> 版本： `1.4.1`


**插件装进主机之前，必须先在一次性沙盒里过一遍**

一个给 DeepSeek Harness Desktop 用的安全插件：**任何新插件在装进你的主机之前，先在一份一次性的沙盒副本里装一遍、重启两遍、检查 session 和其他插件，全过了才允许落地。**

<a href="https://github.com/KittenSleepwalk/dsh-sandbox-gate/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/KittenSleepwalk/dsh-sandbox-gate?style=flat-square"></a>
<a href="https://github.com/KittenSleepwalk/dsh-sandbox-gate/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/KittenSleepwalk/dsh-sandbox-gate?style=flat-square"></a>
<a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-amber.svg?style=flat-square"></a>
<a href="https://github.com/KittenSleepwalk/dsh-sandbox-gate"><img alt="DSH >= 0.4.0-rc.1" src="https://img.shields.io/badge/DSH-%3E%3D0.4.0--rc.1-4d6bfe?style=flat-square"></a>
<img alt="Node >= 20" src="https://img.shields.io/badge/Node-%3E%3D20-339933?style=flat-square">

[English](./README.md) · **简体中文**

</div>

> [!WARNING]
> **只在一台机器上验证过，不保证完全安全。**
>
> - 在作者本机运行一切正常；本体也通过了沙盒验证流程。
> - 但**只试验了这一台机器**，没有在第二台机器、也没有在其它 DSH 版本上验证过。
> - 本插件会在你机器上创建/删除一次性沙盒副本、启动额外的 DSH 进程，并注册一个
>   **安装守卫**（会拦截 `pnpm add` / `dsh plugin add` / `plugin_manager install_bundle`）。
>   安装前请先备份 `~/.dsh` 与 `D:\plugins` 这类你自己放插件的目录。
>
> **它是本系列其它插件的前置**：建议第一个安装本包，之后所有插件先过它的沙盒验证，过了再进主机。它不会自动接管，需要你在装上后主动调用 `sandbox_gate_install_test`。
>
> ```bash
> pnpm add github:KittenSleepwalk/dsh-sandbox-gate
> ```

---

## 🧭 它解决什么问题

让 agent 帮你设计/安装插件时，最容易出的事不是“装不上”，而是：

- 装完 DSH 起不来；
- 起得来，但 session 被打断或写坏；
- 新插件把别的插件带崩；
- 插件要显卡，正好你也在用显卡；
- 你发现不对，强制结束了进程，agent 又偷偷把它拉起来。

这个插件的做法：**先复制一份完整的 DSH 沙盒，在副本里安装、冷重启、跑测试；副本崩了就直接丢掉，主机 profile 一个字节都不改。**

主机（你正在用的 DSH Desktop）始终是只读的；所有风险都留在沙盒里。沙盒崩了，丢掉副本重来即可。

---

## 🚀 安装

- 插件包：`@kittensleepwalk/dsh-sandbox-gate`
- 版本：`1.4.1`
- 显示名：插件设计及安装的必须沙盒校验
- 沙盒目录：`<沙盒根>` —— 里面必须是**你自己准备的一份便携式 DSH**（见下一节）
- 命令行：`sandbox-gate`、`dshsandbox`

```bash
# 方式一：直接从 GitHub 装（仓库根就是包根）
pnpm add github:KittenSleepwalk/dsh-sandbox-gate

# 方式二：本地 tarball
pnpm pack    # 产出 kittensleepwalk-dsh-sandbox-gate-1.4.1.tgz
pnpm add ./kittensleepwalk-dsh-sandbox-gate-1.4.1.tgz
```

本包自带 `cordis.patch.yml`，装好后把包名 `@kittensleepwalk/dsh-sandbox-gate`
加进 DSH profile 的 `dsh.profile.bundles` 即可，不需要手写 entry；重启 DSH 生效。

沙盒根不再写死盘符：默认取环境变量 `DSH_GATE_SANDBOX_ROOT`，否则 `~/DSH-SandBox`。
给工具传 `sandboxRoot` 参数、或设该环境变量，即可指到自己的沙盒目录。

要求：Node.js ≥ 20，DSH ≥ 0.4.0-rc.1。下文的 `<沙盒根>`、`%USERPROFILE%` 是占位符。

在 DSH 0.4 中，插件还会在插件详情的“设置”页注册“沙箱校验”页面（旧设置导航仍启用时也会出现在其中）。页面通过 DSH 的 `configForms` 服务编辑 `sandboxRoot`、主机档案路径、端口范围、GPU 阈值、启动超时、重启次数与排除插件列表。页面中保存的值优先于环境变量与默认值；清除字段后恢复继承值。页面不读取桌面端旧 UI 配置文件，因此旧设置页停用后仍可使用。

> 给智能体看的执行契约在 `AGENT.md`，给插件开发者看的实现在 `docs/`（见 `docs/DEVELOPER.md`）。本文件只面向使用者。

### 通过 DSH Desktop 的插件管理器安装

在 DSH Desktop 里通过插件管理器安装（只需一次）。**先把插件目录复制到主机的持久位置，再从那里安装**，不要直接装沙盒工作区里的目录，也不要从 `local-plugins` 这类临时/暂存目录装：

```text
1. 复制 <沙盒根>\dsh-sandbox-gate
   到   <DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate
        （<DSH 安装根>\@<插件设计者>\<插件>，与 profile 内部规则一致）
2. 插件管理器安装目标填：
   link:<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate
```

这样主机加载的是主机自己的副本，不依赖沙盒目录；以后清理或重建沙盒，不会把主机插件一起删掉。桌面壳会把「target 不存在**或不是目录**的 `link:`/`file:` 依赖」当成孤儿预设，在启动时静默卸载；`file:*.tgz` 的 target 是普通文件，因此必被清掉。目标必须是能活过重启的目录。

`sandbox_gate_install` 先走 pnpm（pack + `dsh plugin add`，Electron 独占 profile 则交给
`plugin_manager`）。如果被 pnpm 供应链策略挡住（lockfile 里某个包未过最小发布龄，报
`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`，会挡住**所有**安装而不只是这一个），工具会**自动降级**
到文件级安装，结果带 `autoFallback: true`；也可以手动指定 `mode: "offline"` 强制走这条。它会先等价 pnpm 对 `link:` 依赖做的事
（写 profile `dependencies`、补 `dsh.profile.bundles`、建 `node_modules` junction、补 lockfile importer），
不跑 pnpm、不联网。安装前会先把插件目录复制到中转目录
（默认 `<DSH 安装根>\@<设计者>\<插件>`，如 `<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate`，
可用 `offlineStageDir` / `DSH_GATE_STAGE_DIR` 改，
或传 `stage: false` 关闭），再 link **副本**——设计工作区永远不被直接 link。

安装落盘后，`sandbox_gate_install` 会再跑一次 `sandbox_gate_registration`：如果 pnpm 把本地插件装成了
`file:*.tgz`（桌面壳下次启动会把它当孤儿删掉），就自动把已安装目录复制到持久中转目录并改写为目录型
`link:`。这是沙盒**唯一**的自动修复项，只修 `ORPHAN_PRONE_LOCAL_DEP`；其他检查项只报告、不自动改。
也可以单独跑 `sandbox_gate_registration`（`repair=false` 只检查）。

装完**重启 DSH Desktop**，工具栏里会出现 `sandbox_gate_*`。

> 上面的 `%USERPROFILE%\.dsh` 只是旧版 DSH 的默认位置。新版 DSH Desktop 允许改配置目录，
> 本插件**不写死任何主机路径**：优先读 DSH 注入的 `DSH_PROFILE_DIR` / `DSH_HOME`，读不到再做结构检索
> （找 `profiles/<名字>/package.json`），最后才退回 `~/.dsh`。`sandbox_gate_status` 的 `host` 段会显示
> 实际命中的 `profileDir` / `profileName` / `profileDirSource`；需要强制指定时用工具参数
> `hostProfileDir` / `hostDshHome`，或环境变量 `DSH_GATE_HOST_PROFILE` / `DSH_GATE_HOST_HOME`。
> 迁移过配置目录后第一次调用如果仍显示旧路径，重跑 `sandbox_gate_calibrate` 刷新缓存即可。

不要用 `dsh plugin --profile <主机 profile> add ...` 命令安装：桌面端的主机 profile（默认叫 `desktop`）由 Electron 独占管理，CLI 会拒绝，这不是插件故障。

### 沙盒自己的 live 环境

沙盒不只是测试时临时生成副本，它的日常 profile 也已经同步成和主机相近的完整环境：

- profile：`<沙盒根>\data\dsh-home\profiles\web`
- 核心：与主机运行版本一致（`runtimes\windows-x64\dsh` 指向 `.sandbox-gate\core\<版本>`，同步时自动对齐）
- 插件：主机所有可安装插件（含本地 link 插件和生图插件），**不装沙盒插件自身、不注入 canary**；缺失的自动补全，多出的只从 `dsh.profile.bundles` 禁用、不卸载依赖
- 启动：直接跑 `windows.bat`，或 `node scripts\portable.mjs -- --profile web --port 19071 --no-open`

插件清单由 `sandbox_gate_sync` 维护：主机有、沙盒没有的会自动用 `link:` 补上；主机没有、沙盒多出的禁用不卸载；核心版本、插件清单与凭据（缺失时从主机按字节复制）一并强制同步。任何插件测试/流程在启动沙盒前都会先强制同步，同步或基线自检失败即 `blocked`，不会启动沙盒。沙盒里没有 `sandbox_gate_*` 工具是正常的——沙盒插件只装进拟主机或主机，不装进沙盒。

---

## 📦 沙盒源：便携版 DSH 需要你自己准备

**本插件不打包 DSH 运行时。** 所谓「沙盒」就是放在 `<沙盒根>` 里的一份**便携式 / U 盘版 DSH 发行包**，
**必须由你自己放进去**——本插件只负责驱动它。

- 参考实现（本插件就是在它上面开发与验证的）：
  **<https://github.com/techjarves/Deepseek-Harness-Portable>**
- 任意一款 U 盘便携式 DSH 都可以，只要满足下面的目录约定。

`<沙盒根>` 里至少要长这样：

```text
<沙盒根>/
├─ scripts/portable.mjs     # 必需：assertSandbox() 就认这个路径
├─ scripts/manifest.json    # 钉住 portableVersion / deepseekHarness / node
├─ windows.bat              # 启动器（Linux / macOS 用 linux.sh / mac.sh）
└─ runtimes/windows-x64/…   # node.exe + dsh + pnpm，首次启动时下载生成
```

### 装上本插件之后：把沙盒源交给智能体

**你不用自己手工准备沙盒。开一段 DSH 会话，把沙盒源地址告诉智能体，由它来装。** 源有两种形态：

**A. 给网址（同时指定安装地址）—— 由智能体安装**

```text
沙盒源：https://github.com/techjarves/Deepseek-Harness-Portable
安装到：<沙盒根>
```

智能体会把它下载 / clone 到 `<沙盒根>`（或把 release 解压覆盖进去），并保留 `scripts/`。

**B. 给本地路径 —— 直接指定已有的沙盒**

```text
沙盒源：本地 D:\DSH-SandBox（已经是一份便携版 DSH）
```

智能体不下载，只按上面的目录约定校验一遍。

无论哪种，接下来由智能体完成：

1. **做版本适配。** `scripts/portable.mjs` 装的是 `scripts/manifest.json` 里写死的那个 DSH，而上游
   manifest 可能钉着旧版本（例如 `0.1.7`）。把 `deepseekHarness` / `node` 改成你实际在用的 DSH 版本，
   否则沙盒验的是另一个运行时，结论不可信。主机版本用 `sandbox_gate_calibrate`
   （CLI：`node bin/gate.mjs calibrate`）读。
2. **对齐插件清单**，让沙盒跟上主机：`sandbox_gate_sync`（CLI：`node bin/gate.mjs sync`）——
   主机有、沙盒缺的会自动用 `link:` 补上。
3. **先备份**，再首次启动（见下一节）。
4. **跑一次**，把 `runtimes/` 拉起来：`windows.bat`，或
   `node scripts\portable.mjs -- --profile web --port 19071 --no-open`。

如果 `<沙盒根>` 里没有 `scripts/portable.mjs`，插件**不会硬跑**：它会明确报「这个目录不是便携版 DSH」，
并回来向你要沙盒源。

### 先备份这份便携版

```bash
node bin/gate.mjs backup          # 快照 scripts/ + .github/ + README → <沙盒根>/backup/portable-<版本>/
node bin/gate.mjs backup-verify   # 逐个校验快照文件的 sha256
```

`backup` **不含** `runtimes/`、`data/`、`packages/`（这些是首次运行时才下载的）。快照的意义是：
GitHub 不可达、或上游删库时，你仍然能重建沙盒的入口与脚本。`backup/` **不进 npm 包**，只留在你本机。

> [!NOTE]
> 这份便携版是**第三方项目**：它的代码、许可证与来源都属于它自己，不属于本插件。本插件只负责启动它、
> 读取它的状态。每次备份都会把上游地址记进 `provenance.json` 的 `sourceUrl`。

---

## 🛠 怎么用

你不需要记工具名，正常提要求即可：

- 「帮我设计一个 XXX 插件，先在沙盒里验证」
- 「把这个插件装进沙盒测一下，通过了再装主机」
- 「上次那个插件设计到一半，继续任务」

agent 会按固定顺序执行：审计 → 沙盒安装 → 两次冷重启 → 检查 session / 其他插件 / 候选是否挂载 / 稳定性 → 通过后安装进沙盒自己的 live 插件列表并再启动验证（T16）→ 有功能命令时跑功能检查（T17）→ 给你凭证 → 经你确认才装主机。

**没有通过凭证时，agent 直接往主机装会被拦截**，这不是靠它自觉。

---

## 🧹 卸载插件

卸载也走同一道守卫：命令行 `dsh plugin remove` / `pnpm remove` 会被拒绝，agent 只能用
`sandbox_gate_uninstall`（或技能 `plugin-uninstall` 指导的同一套流程）。你可以直接说：

- 「把 XXX 插件卸了」
- 「XXX 插件坏了，先卸掉再重装」
- 「卸载失败了，按兜底阶梯往下走」

工具先判断当前桌面壳（Tauri 才有文件级启动清理兜底），再按阶梯推进：

| 层 | 做什么 | 什么时候用 |
|---|---|---|
| pnpm | `dsh plugin --profile <p> remove <pkg>` | 正常路径；退出码 0 后仍要做四项复核 |
| offline | 备份 → 改 `package.json` / `bundles` → 剥 `cordis.patch.yml` → 删 `node_modules` 入口 | pnpm 失败、插件产物已损坏、Windows junction 残留 |
| decouple | 依赖改写成 `file:<tgz>`，交给 Tauri 启动清理 | 仅 Tauri；offline 也没卸干净时 |
| new-profile | 克隆档案、保留其余插件，需切换档案 | 最后兜底，旧档案保留可回退 |

四项复核：依赖节、`dsh.profile.bundles`、`node_modules/<pkg>`、`cordis.patch.yml` 引用。
备份在 `.sandbox-gate/backup/uninstall-<run>/`，过程记录在 `.sandbox-gate/logs/<run>-record.json`。

---

## 🧹 卸载插件

卸载也走守卫：命令行 `dsh plugin remove` / `pnpm remove` 会被拒绝，agent 必须用
`sandbox_gate_uninstall`（技能 `plugin-uninstall` 里是同一套流程）。正常提要求即可：

- 「把 XXX 插件卸了」
- 「XXX 坏了，删掉重装」
- 「卸载失败了，按兜底阶梯走」

工具先判当前桌面壳（只有 Tauri 有文件级启动清理），再按阶梯走：

| 层 | 做什么 | 何时用 |
|---|---|---|
| pnpm | `dsh plugin --profile <p> remove <pkg>` | 正常路径；退出码 0 之后仍做四项复核 |
| offline | 备份 → 改 `package.json` / `bundles` → 剥 `cordis.patch.yml` → 删 `node_modules` 入口 | pnpm 失败、插件产物已损坏、Windows junction 残留 |
| decouple | 依赖改写成 `file:<tgz>`，交给 Tauri 启动清理 | 仅 Tauri；offline 之后仍有残留 |
| new-profile | 克隆一份不含该插件的档案，需你在应用里切换 | 最后兜底；旧档案保留可回退 |

四项复核：依赖节、`dsh.profile.bundles`、`node_modules/<pkg>`、`cordis.patch.yml` 引用。
备份在 `.sandbox-gate/backup/uninstall-<run>/`，运行记录在 `.sandbox-gate/logs/<run>-record.json`。

---

## 🎛 你被问到四选一的时候

如果你强制结束了测试进程，agent 会停下来，告诉你当时在测什么，然后让你选：

| 选项 | 含义 |
|---|---|
| 继续工具测试 | 你知道这个工具是合法的，继续跑；由 agent 自动恢复并重测 |
| 不允许当前工具使用 | 工具本身合法，但你不想让它跑；换方案，不重启该工具 |
| 挂起工具测试 | 先停着，等显卡空闲或你手动说继续；agent 可以轮询，但不会自动开跑 |
| 彻底停止插件设计 | 停止本次设计，保留断点；主机不受影响。之后说「继续任务」可接续 |

无论选哪个，agent 都**不会自动重启**你刚杀掉的进程。

---

## 🧪 测试项目

通过标准是下面这些必需项全部不失败：

| 编号 | 检查 |
|---|---|
| T01 | 沙盒能启动，HTTP 正常，canary 心跳在 |
| T02 | 连续两次冷重启都能起来 |
| T03 | session 文件完整、事件数不减少、没有新的损坏 |
| T04 | 原有基线插件（数量由基线自检记录）没有新增失败 |
| T05 | 候选插件确实挂载并 active |
| T06 | 稳定运行期内心跳不断、进程不退出 |
| T08 | 主机 profile 哈希与 GUI 进程未被改动 |
| T09 | 回退后基线仍然能启动 |
| T15 | 启动时延不超过 40 秒（防半成品卡死） |
| T16 | 装进沙盒自己的 live 插件列表后，冷启动仍能起来且候选 active（失败自动回退） |
| T17 | 提供了功能命令时，功能自检通过 |

按场景参与的还有：T07 会话冒烟（需要真实模型，默认跳过）、T10 冲突、T11 显卡门控、T12 外部强杀、T13 续跑、T14 原始备份校验。

主机的本地依赖注册形态另由 `sandbox_gate_registration` 检查（不属于 T01–T17）：它专门抓“target 不是目录”
（典型是 `file:*.tgz`）的依赖，检出后自动修复；这是沙盒唯一的自动修复项。

---

## 📁 报告和备份在哪

- 每次测试的报告：`<沙盒根>\.sandbox-gate\evidence\<runId>\report.md`
- 主机安装记录：`...\.sandbox-gate\state\host-installs.json`
- 通过凭证：`...\.sandbox-gate\state\receipts.json`
- 便携版原始文件备份（防 GitHub 失联/删库）：插件目录下 `backup\portable-1.0.4\`

---

## ❓ 常见问题

**Q：会不会拖慢或影响我正在用的 DSH？**

不会改主机 profile；测试用独立端口（19001 起），永久避开 8889 和 18787。测试会占 CPU/内存，显卡插件还会占显卡。

**Q：我不想让它用显卡怎么办？**

测试显卡插件前会采样；忙的时候默认拒绝启动。你也可以在四选一里选「挂起工具测试」或「不允许当前工具使用」。

**Q：沙盒崩了要修吗？**

不用。副本是一次性的，失败自动丢弃。基线镜像是兜底：以同步后的沙盒 live 环境为母本，只有沙盒签名（核心版本+插件清单）变化且候选镜像自检通过时，才在独立目录构建新代并原子切换 active 指针，同时保留上一代；任何失败都不会覆盖当前 active 镜像。

**Q：能保证所有安装都走沙盒吗？**

agent 发起的安装会被守卫拦截；但**插件市场的一键安装、以及你自己在外部终端手敲的命令不受此守卫约束**，这是已知边界。

**Q：装完必须重启吗？**

是。工具和守卫在 DSH 启动时加载；不重启不会生效。

---

## 🚧 边界

- 只覆盖 DSH 工具层，不是操作系统级沙盒；沙盒进程仍以你的用户权限运行。
- `T03` 只做 session 文件级完整性检查，不做语义级对话验证。
- `dsh-tauri*` / `dsh-taiwind` 含主机绝对路径，默认不纳入沙盒，只作为“必须比主机多”的排除项。
- 显卡门控只在测试启动前判断，测试期间仍会占用显卡。

---

## 📄 License

[MIT](./LICENSE) © 2026 KittenSleepwalk
