---
name: plugin-uninstall
description: 当任务需要卸载 DSH 插件（"卸个插件"、"移除某个插件"、"插件坏了要清理"、"卸载后启动报错"）时使用；给出分层卸载流程与降级顺序，避免上下文变长后模型乱试命令。
---

# DSH 插件卸载

## 谁在用、先判断什么

卸载的第一步不是敲命令，而是**判断当前 DSH 由哪套桌面壳托管**：不同壳的 profile 权限与清理机制不同。

- Tauri 壳（数据目录 `%APPDATA%\dsh-tauri`，profile 依赖含 `dsh-tauri` / `dsh-taiwind`）：允许命令行 pnpm，且启动时有孤儿清理兜底。
- 官方 Electron 壳（`%APPDATA%\@deepseek-ai\dsh-desktop`，profile 目录有 `.harness.pid` / `.plugin-manager`）：profile 由应用独占，`dsh plugin remove` 会被拒绝，只能走 `plugin_manager.remove_bundle`。
- 通用 profile：没有桌面壳，pnpm 与离线两条路都能用。

`plugin_manager` / `sandbox_gate_uninstall` 会在返回里给出 `framework` 与 `frameworkEvidence`，以它为准，不要凭印象假设。

## 分层策略（从轻到重，任一层复核通过就停止）

### 1. pnpm 层（正常路径）

```bash
dsh plugin --profile <profile> remove <package>
```

等价于 Tauri 桌面壳提权后的 `remove_many` 第一步：走上游 plugin_manager 的 `removeBundle()`，内部只执行 `runPnpm(['remove', ...])`。成功条件不是退出码 0，而是**四项复核**全过：

1. `dependencies` / `devDependencies` / `optionalDependencies` 都不再引用；
2. `dsh.profile.bundles` 里没有该条目；
3. `<profile>/node_modules/<pkg>` 入口不存在（`lstat` 判，不能跟随链接）；
4. `cordis.patch.yml` / `cordis.yml` 里没有该包的 `id:` / `name:` / `remove:` 引用。

pnpm 在 Windows 上会把 junction 当普通目录，删除失败后可能留下悬空链接（discussion #9835、#13581）；因此退出码 0 之后仍要复核。

### 2. offline 层（文件级离线卸载）

命令参数：`mode=offline`（或 `auto` 在 pnpm 失败后自动进入）。不依赖 pnpm/网络，插件产物已损坏时也能移除，语义等同 Tauri 壳的 `uninstall_recovery`：

1. 备份 `package.json` / `cordis.patch.yml` / `cordis.yml` / `pnpm-lock.yaml` / `.npmrc` 到 `.sandbox-gate/backup/uninstall-<run>/`；
2. 从三处依赖节删条目；
3. 从 `dsh.profile.bundles` 删条目（对象形式的 `id`/`name` 也认）；
4. 剥 `cordis.patch.yml` 中该包的块（含 `insert:` 列表项）与 `remove:` 内联列表元素；
5. `lstat` 判入口：junction/symlink 用 `fs.rmSync(..., { recursive: false })` 删，不递归进源目录（递归会把源目录内容删掉，这是最危险的失败模式）；
6. 若 scoped 包删完留下空的 `@scope` 目录，一并清理；
7. 再跑一遍四项复核。

### 3. decouple 层（仅 Tauri，第二层兜底）

`mode=decouple`：把依赖 spec 改写成 `file:<hostDshHome>/plugin-archives/<name>-<version>.tgz`。Tauri 壳启动时的孤儿清理只保留“target 是目录”的本地依赖；target 是 tgz 文件或不存在都会被当孤儿提前移除。若启动清理未触发，tgz 仍是合法 npm spec，不会破坏启动。

这一步需要重启桌面端才生效，属于“交给 Tauri 安全检测清理”。

### 4. new-profile 层（最终兜底，需要用户切换档案）

`mode=new-profile` 且 `allowNewProfile=true`：克隆当前 profile 到 `<profile>-safe-<日期>`，保留除目标插件外的全部依赖与 bundles，`node_modules` 用 junction 复用原安装（不复制，省空间）。完成后必须让用户重启 DSH 并切换档案。

## 不可卸载与禁止项

- `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`：卸载会让核心起不来，永久拒绝。
- `@deepseek-ai/*` 其他包：要 `allowCore=true` 才继续。
- 配置 `excludePlugins` 里的桌面外壳插件（如 `dsh-tauri`、`dsh-taiwind`）：拒绝。
- 守卫自身 `@kittensleepwalk/dsh-sandbox-gate`：要 `allowSelf=true`。
- 命令行 `dsh plugin remove` / `pnpm remove` 会被主机守卫拒绝，必须用工具。

## 安全边界

- 先 `dryRun=true` 看框架、安装状态、计划与阻塞，再带 `confirm=<包名>` 执行；confirm 不等于包名会直接报错。
- 所有写动作都有备份；备份目录在报告里返回。
- `new-profile` 不删除旧 profile，可回退。
- 卸载完成不代表已生效：桌面端在跑时，重启后再确认一次。

## 失败模式速查

| 现象 | 含义 | 下一步 |
| --- | --- | --- |
| `managed exclusively by the Electron application` | profile 被官方壳独占 | 改用 `plugin_manager.remove_bundle` |
| pnpm 退出码 0 但仍有入口 | Windows junction 残留 | `mode=offline` 用 lstat 删链接 |
| offline 后 `cordis.patch.yml` 仍有引用 | 块格式不在预期（嵌套/行内注释） | 看 `record.json` 的 `patchRefs`，手工改并备份 |
| 入口删不掉（EPERM/EBUSY） | 进程占用或权限 | 关闭 DSH 后重试，或 `mode=new-profile` |
| 卸载后启动崩溃 | 卸载了被依赖的包 | 从备份恢复，或切回旧 profile |

## 卸载之后：怎么装回来

卸完要重装（或本来就只是升级）时，安装同样分两层，前置条件都是 `sandbox_gate_install_test` 的
pass 凭证 + `confirm=<包名>`：

1. **pnpm / plugin_manager**（`sandbox_gate_install`，默认 `mode:"auto"`）：Electron 独占 profile 时
   返回 `installMode=handoff`，照 `handoff.target` 调 `plugin_manager install_bundle`；pnpm pack 或
   `plugin add` 失败时工具会自动转文件级安装（结果 `autoFallback:true`），不用手动再调一次。
2. **文件级安装**（`sandbox_gate_install`，`mode:"offline"` + `path=<插件目录>`）：pnpm 装不上时用。
   典型拦路虎是供应链策略 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`（lockfile 里有未过最小发布龄的包，
   会挡住所有安装）。它不跑 pnpm：先把 `path` 复制到中转目录（默认
   `<DSH 安装根>\@<设计者>\<插件>`，如 `<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate`，
   `stage:false` 可关），再对副本写 profile `dependencies` +
   `dsh.profile.bundles` + `node_modules` junction + lockfile importer，先备份再写，写完复核。
   **不要**传设计工作区目录来“直接 link 源码”——源码目录只读，复制副本才是安装本体。

装完必须重启 DSH 才加载。中转副本要长期存在：桌面壳启动时会把目标目录缺失的 `link:`/`file:` 依赖
当成孤儿预设静默卸载（这正是「重装完又没了」的常见原因）。
