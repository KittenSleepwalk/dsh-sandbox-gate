<div align="center">

# dsh-sandbox-gate

> Version: `1.4.1`


**Mandatory sandbox verification before any plugin touches your host**

A safety plugin for DeepSeek Harness Desktop: **install any candidate plugin into a throwaway sandbox copy first — boot it, cold-restart it twice, check the session and the other plugins — and only let it land on the host once everything passes.**

<a href="https://github.com/KittenSleepwalk/dsh-sandbox-gate/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/KittenSleepwalk/dsh-sandbox-gate?style=flat-square"></a>
<a href="https://github.com/KittenSleepwalk/dsh-sandbox-gate/issues"><img alt="GitHub issues" src="https://img.shields.io/github/issues/KittenSleepwalk/dsh-sandbox-gate?style=flat-square"></a>
<a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-amber.svg?style=flat-square"></a>
<a href="https://github.com/KittenSleepwalk/dsh-sandbox-gate"><img alt="DSH >= 0.4.0-rc.1" src="https://img.shields.io/badge/DSH-%3E%3D0.4.0--rc.1-4d6bfe?style=flat-square"></a>
<img alt="Node >= 20" src="https://img.shields.io/badge/Node-%3E%3D20-339933?style=flat-square">

**English** · [简体中文](./README.zh-CN.md)

</div>

> [!WARNING]
> **Only verified on one machine — not guaranteed to be fully safe.**
>
> - It runs fine on the author's machine, and the plugin itself also passed the sandbox verification flow.
> - But it has **only been tried on that single machine** — never on a second machine, and never on other DSH versions.
> - This plugin creates and deletes throwaway sandbox copies on your machine, starts extra DSH processes, and registers an
>   **install guard** (it intercepts `pnpm add` / `dsh plugin add` / `plugin_manager install_bundle`).
>   Back up `~/.dsh` and your own plugin directories such as `D:\plugins` **before** installing.
>
> **It is the prerequisite for the other plugins in this series**: install this package first, and let every plugin after it go through its sandbox verification before it reaches the host. It does not take over automatically — after installing, you have to call `sandbox_gate_install_test` yourself.
>
> ```bash
> pnpm add github:KittenSleepwalk/dsh-sandbox-gate
> ```

---

## 🧭 What problem it solves

When you let an agent design or install a plugin for you, the most likely failure is not "it won't install", but:

- DSH won't come up after the install;
- it comes up, but a session is interrupted or corrupted;
- the new plugin takes other plugins down with it;
- the plugin wants the GPU, and you happen to be using the GPU too;
- you notice something is wrong and force-kill the process, and the agent quietly starts it again.

What this plugin does: **first copy the whole DSH sandbox, then install, cold-restart and run tests inside the copy; if the copy dies, just throw it away — not a single byte of the host profile is changed.**

The host (the DSH Desktop you are using) stays read-only the whole time; all the risk stays in the sandbox. If the sandbox dies, throw the copy away and start over.

---

## 🚀 Install

- **Package:** `@kittensleepwalk/dsh-sandbox-gate`
- **Version:** `1.4.1`
- **Display name:** 插件设计及安装的必须沙盒校验 (mandatory sandbox verification for plugin design and installation)
- **Sandbox directory:** `<sandbox-root>` — a portable DSH distribution **you supply yourself** (see the next section)
- **Bins:** `sandbox-gate`, `dshsandbox`

```bash
# 1) straight from GitHub (the repository root *is* the package root)
pnpm add github:KittenSleepwalk/dsh-sandbox-gate

# 2) or from a local tarball
pnpm pack    # produces kittensleepwalk-dsh-sandbox-gate-1.4.1.tgz
pnpm add ./kittensleepwalk-dsh-sandbox-gate-1.4.1.tgz
```

This package ships its own `cordis.patch.yml`: after installing, just add the package name
`@kittensleepwalk/dsh-sandbox-gate` to `dsh.profile.bundles` in your DSH profile — no hand-written
entry needed. Restart DSH to take effect.

The sandbox root is no longer a hard-coded drive letter: it takes the `DSH_GATE_SANDBOX_ROOT`
environment variable, otherwise `~/DSH-SandBox`. Pass a `sandboxRoot` argument to the tools, or set
that environment variable, to point at your own sandbox directory.

Requirements: Node.js ≥ 20, DSH ≥ 0.4.0-rc.1. `<sandbox-root>` and `%USERPROFILE%` below are placeholders.

In DSH 0.4 the plugin also registers a **Sandbox Gate** page under the plugin's 设置 tab (and the
settings navigation when it is enabled). The page edits `sandboxRoot`, host/profile paths, port
ranges, GPU limits, startup timings, retry counts and the excluded-plugin list through DSH's
`configForms` service. Values saved there take precedence over environment variables and defaults;
clearing a field restores the inherited value. The page needs no desktop UI configuration file, so it
remains available when the old settings page is disabled.

> The execution contract for agents lives in `AGENT.md`; the implementation notes for plugin developers live in `docs/` (see `docs/DEVELOPER.md`). This file is for users only.

### Installing through the DSH Desktop plugin manager

Install through the plugin manager inside DSH Desktop (once). **First copy the plugin directory to a
durable host location, then install from there** — do not install the directory inside the sandbox
workspace directly, and do not install from a scratch/`local-plugins` staging directory:

```text
1. Copy <sandbox-root>\dsh-sandbox-gate
   to   <DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate
        (<DSH install root>\@<plugin designer>\<plugin> — same rule as the profile)
2. Plugin manager install target:
   link:<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate
```

That way the host loads its own copy and no longer depends on the sandbox directory; cleaning up or
rebuilding the sandbox later will not delete the host plugin along with it. The desktop shell treats a
`link:`/`file:` dependency whose target is missing **or is not a directory** as an orphaned preset and
silently uninstalls it on startup; `file:*.tgz` points at a regular file, so it is always removed. The
target must be a directory that outlives restarts.

`sandbox_gate_install` tries pnpm first (pack + `dsh plugin add`, or a `plugin_manager` handoff on an
Electron-owned profile). If pnpm's supply-chain policy blocks the install (the usual culprit is
`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` on some unrelated lockfile entry — which blocks *every*
install, not just this one), the tool **automatically falls back** to the file-level install and
returns `autoFallback: true`. You can also force it with `mode: "offline"`. Either way it first copies
the plugin into a staging directory (`<DSH install root>\@<designer>\<package>`, e.g.
`<DSH 安装根>\@kittensleepwalk\dsh-sandbox-gate`, override with
`offlineStageDir` / `DSH_GATE_STAGE_DIR`, or pass `stage: false`), then links **the copy** into the
profile — the design workspace is never linked directly. It mirrors what pnpm does for a `link:`
dependency (profile `dependencies`, `dsh.profile.bundles`, a `node_modules` junction and the lockfile
importer entry) without running pnpm or a network fetch.

After the install lands, `sandbox_gate_install` runs `sandbox_gate_registration`: if pnpm installed the
local plugin as `file:*.tgz` (which the desktop shell would delete on the next startup), it copies the
already-installed directory into the persistent staging root and rewrites the dependency as a
directory-type `link:`. This is the sandbox's **only** auto-repair item — only
`ORPHAN_PRONE_LOCAL_DEP` is fixed; every other check is report-only. You can also run
`sandbox_gate_registration` directly (`repair=false` to check without writing).

After installing, **restart DSH Desktop** and `sandbox_gate_*` appears in the toolbar.

> `%USERPROFILE%\.dsh` above is only the legacy default location. Newer DSH Desktop lets you move the
> config directory, so this plugin **hard-codes no host path**: it prefers the `DSH_PROFILE_DIR` /
> `DSH_HOME` that DSH injects, then falls back to a structural search
> (`profiles/<name>/package.json`), and only then to `~/.dsh`. The `host` block of
> `sandbox_gate_status` reports the resolved `profileDir` / `profileName` / `profileDirSource`; force a
> specific location with the `hostProfileDir` / `hostDshHome` tool arguments or the
> `DSH_GATE_HOST_PROFILE` / `DSH_GATE_HOST_HOME` environment variables. If the status still shows the
> old path right after a migration, re-run `sandbox_gate_calibrate` to refresh the cache.

Do not install with the `dsh plugin --profile <host profile> add ...` command: the desktop host profile
(`desktop` by default) is managed exclusively by Electron and the CLI refuses — that is not a plugin
fault.

### The sandbox's own live environment

The sandbox is not only a copy generated on the fly for tests; its day-to-day profile has also been
synced into a full environment close to the host:

- profile: `<sandbox-root>\data\dsh-home\profiles\web`
- core: same version as the running host (`runtimes\windows-x64\dsh` points at `.sandbox-gate\core\<version>`, aligned automatically on sync)
- plugins: every installable host plugin (including local link plugins and the image-generation plugin), **without the sandbox plugin itself and without the injected canary**; missing ones are filled in, extras are only disabled in `dsh.profile.bundles` (dependencies are not uninstalled)
- start: run `windows.bat` directly, or `node scripts\portable.mjs -- --profile web --port 19071 --no-open`

The plugin list is maintained by `sandbox_gate_sync`: whatever the host has and the sandbox lacks is
filled in automatically with `link:`; extras the host lacks are disabled but not uninstalled; core version, plugin list and credentials (copied byte-for-byte from the host when missing) are force-synced together. Every plugin test/pipeline run force-syncs before starting the sandbox, and fails closed as `blocked` if sync or baseline self-check fails. It is normal that the
sandbox has no `sandbox_gate_*` tools — the sandbox plugin is only installed into the pseudo-host or
the host, never into the sandbox.

---

## 📦 The sandbox source: you must supply a portable DSH

This plugin does **not** ship a DSH runtime. The "sandbox" is a **portable / USB DSH distribution** living in
`<sandbox-root>`, and **you have to put one there yourself** — this plugin only drives it.

- Reference implementation (what this plugin is developed and tested against):
  **<https://github.com/techjarves/Deepseek-Harness-Portable>**
- Any equivalent portable DSH works, as long as the layout below holds.

Minimum layout inside `<sandbox-root>`:

```text
<sandbox-root>/
├─ scripts/portable.mjs     # required: assertSandbox() checks exactly this path
├─ scripts/manifest.json    # pins portableVersion / deepseekHarness / node
├─ windows.bat              # launcher (linux.sh / mac.sh on other platforms)
└─ runtimes/windows-x64/…   # node.exe + dsh + pnpm, created by the first launch
```

### After installing this plugin: hand the sandbox source to the agent

You do **not** prepare the sandbox by hand. **Start a DSH session and tell the agent where the sandbox source
is** — the agent performs the installation. The source comes in one of two forms:

**A. A URL plus the target directory — the agent installs it**

```text
The sandbox source is https://github.com/techjarves/Deepseek-Harness-Portable
Install it to: <sandbox-root>
```

The agent downloads / clones it into `<sandbox-root>` (or unzips a release over it), keeping `scripts/` intact.

**B. A local path pointing at a sandbox you already have**

```text
The sandbox source is local: D:\DSH-SandBox (already a portable DSH)
```

The agent skips the download and only verifies the layout above.

Either way, the agent then does the rest:

1. **Adapt the version pins.** `scripts/portable.mjs` installs whatever `scripts/manifest.json` says, and the
   upstream manifest may pin an older DSH (e.g. `0.1.7`). It points `deepseekHarness` / `node` at the DSH
   version you actually run, otherwise the sandbox validates against a different runtime than your host.
   The host version is read with `sandbox_gate_calibrate` (CLI: `node bin/gate.mjs calibrate`).
2. **Align the plugin list** so the sandbox mirrors the host: `sandbox_gate_sync`
   (CLI: `node bin/gate.mjs sync`) — missing host plugins are filled in automatically with `link:`.
3. **Back up** before the first launch (see the next section).
4. **Launch once** so `runtimes/` is populated: `windows.bat`, or
   `node scripts\portable.mjs -- --profile web --port 19071 --no-open`.

If `<sandbox-root>` has no `scripts/portable.mjs`, the plugin will **not** run — it reports that the directory
is not a portable DSH and asks for the source instead.

### Back up the portable distribution first

```bash
node bin/gate.mjs backup          # snapshot scripts/ + .github/ + README → <sandbox-root>/backup/portable-<version>/
node bin/gate.mjs backup-verify   # sha256-check every snapshotted file
```

`backup` excludes `runtimes/`, `data/` and `packages/` (those are downloaded on the first run). The snapshot
lets you rebuild the sandbox entry points if GitHub is unreachable or upstream deletes the repository.
`backup/` is **not** shipped in the npm package — it stays on your machine.

> [!NOTE]
> The portable distribution is a **third-party project**: its code, licence and provenance are its own, not
> this plugin's. This plugin merely launches it and reads its state. Every backup records the upstream URL in
> `provenance.json` → `sourceUrl`.

---

## 🛠 How to use

You don't need to remember tool names; just ask normally:

- "help me design an XXX plugin, verify it in the sandbox first"
- "install this plugin into the sandbox and test it, install it on the host only if it passes"
- "the plugin design from last time was half done, continue the task"

The agent then executes in a fixed order: audit → sandbox install → two cold restarts → check
session / other plugins / whether the candidate is mounted / stability → once it passes, install into
the sandbox's own live plugin list and verify the boot again (T16) → run the functional check if a
functional command was given (T17) → hand you the receipt → only install on the host after you
confirm.

**Without a passing receipt, an agent that tries to install straight onto the host is blocked** — this
does not rely on its self-discipline.

---

## 🧹 Uninstalling plugins

Removal is a separate, layered path — not a bare `pnpm remove`. Ask normally:

- "uninstall plugin XXX"
- "plugin XXX broke the boot, clean it up"

The agent calls `sandbox_gate_uninstall`: it first reports which desktop shell hosts this DSH (Tauri or
Electron) and how the plugin is installed, then walks a ladder until four checks are clean
(dependency entries, `dsh.profile.bundles`, `node_modules` entry, `cordis.patch.yml` references):

| Layer | What it does | When to use |
|---|---|---|
| `pnpm` | `dsh plugin --profile <p> remove <pkg>`; exit 0 is not enough, the four checks decide | Normal case |
| `offline` | Back up, edit the profile manifest, drop the `node_modules` entry (`lstat`, no recursive delete of junctions), strip `cordis.patch.yml` blocks | pnpm failed or left residue |
| `decouple` | Rewrite the dependency to `file:<...>.tgz` so the Tauri shell's startup cleanup removes it | Tauri only, second fallback |
| `new-profile` | Clone the profile without the plugin, reuse `node_modules` via junction; you switch profiles | Last resort |

Every write is backed up under `.sandbox-gate/backup/uninstall-<run>/`, and a report is written to
`.sandbox-gate/logs/<run>-record.json`. Command-line `dsh plugin remove` / `pnpm remove` is blocked by the
host guard; `plugin_manager.remove_bundle` stays available because it is the only legal channel when the
Electron app owns the profile.

---

## 🧹 Uninstalling a plugin

Uninstalling goes through the same guard: shell-level `dsh plugin remove` / `pnpm remove` is rejected,
so the agent has to use `sandbox_gate_uninstall` (the `plugin-uninstall` skill documents the same flow).
Just ask normally:

- "uninstall the XXX plugin"
- "XXX is broken, remove it and reinstall"
- "removal failed, walk the fallback ladder"

The tool first detects the desktop shell (only Tauri has the file-level startup cleanup), then walks:

| Layer | What it does | When |
|---|---|---|
| pnpm | `dsh plugin --profile <p> remove <pkg>` | normal path; the four checks still run after exit code 0 |
| offline | backup → edit `package.json` / `bundles` → strip `cordis.patch.yml` → drop the `node_modules` entry | pnpm failed, artifacts corrupt, Windows junction leftovers |
| decouple | rewrite the dependency to `file:<tgz>` and let Tauri startup cleanup take over | Tauri only; offline also left residue |
| new-profile | clone the profile without the plugin; you switch profiles in the app | last resort; the old profile is kept for rollback |

Four checks: dependency sections, `dsh.profile.bundles`, `node_modules/<pkg>`, `cordis.patch.yml` refs.
Backups land in `.sandbox-gate/backup/uninstall-<run>/`; the run record is `.sandbox-gate/logs/<run>-record.json`.

---

## 🎛 When you are asked to pick one of four

If you force-kill the test process, the agent stops, tells you what it was testing at that moment, and
lets you choose:

| Option | Meaning |
|---|---|
| Continue the tool test | You know the tool is legitimate, so keep going; the agent recovers and retests automatically |
| Disallow the current tool | The tool itself is legitimate, but you don't want it to run; the approach changes, and that tool is not restarted |
| Suspend the tool test | Leave it stopped until the GPU is free or you manually say continue; the agent may poll, but it will not start on its own |
| Stop the plugin design entirely | Stop this design and keep the breakpoint; the host is unaffected. Say "continue the task" later to resume |

Whichever you pick, the agent **will not automatically restart** the process you just killed.

---

## 🧪 Test items

The bar is that every required item below must not fail:

| ID | Check |
|---|---|
| T01 | The sandbox boots, HTTP works, the canary heartbeat is present |
| T02 | Two consecutive cold restarts both come up |
| T03 | Session files are intact, the event count does not drop, there is no new corruption |
| T04 | None of the baseline plugins (count recorded by baseline self-check) gains a new failure |
| T05 | The candidate plugin is really mounted and active |
| T06 | Through the stability window the heartbeat never stops and the process does not exit |
| T08 | Host profile hashes and the GUI process are unchanged |
| T09 | After rollback the baseline can still boot |
| T15 | Startup latency stays under 40 seconds (catches a half-finished plugin that hangs) |
| T16 | After being installed into the sandbox's own live plugin list, a cold start still comes up and the candidate is active (automatic rollback on failure) |
| T17 | When a functional command was provided, the functional self-check passes |

Also participating, by scenario: T07 session smoke test (needs a real model, skipped by default), T10
conflict, T11 GPU gating, T12 external force-kill, T13 resume, T14 raw backup verification.

The host's local-dependency registration shape has a separate check,
`sandbox_gate_registration` (not part of T01–T17): it catches dependencies whose target is not a
directory (typically `file:*.tgz`) and repairs that one finding automatically. It is the sandbox's only
auto-repair item.

---

## 📁 Where reports and backups live

- Per-test report: `<sandbox-root>\.sandbox-gate\evidence\<runId>\report.md`
- Host install record: `...\.sandbox-gate\state\host-installs.json`
- Passing receipts: `...\.sandbox-gate\state\receipts.json`
- Original portable files backup (insurance against GitHub going away or the repo being deleted): `backup\portable-1.0.4\` inside the plugin directory

---

## ❓ FAQ

**Q: Will it slow down or affect the DSH I'm using?**

It does not modify the host profile; tests use their own ports (starting at 19001), permanently
avoiding 8889 and 18787. Tests do consume CPU and memory, and GPU plugins also occupy the GPU.

**Q: What if I don't want it to use the GPU?**

It samples before testing a GPU plugin and refuses to start while the GPU is busy by default. You can
also pick "Suspend the tool test" or "Disallow the current tool" among the four options.

**Q: Do I need to repair the sandbox if it dies?**

No. The copy is throwaway and a failure is discarded automatically; the baseline is read-only, and the
next run copies from the baseline again.

**Q: Can every install be forced through the sandbox?**

Installations initiated by the agent are intercepted by the guard; but **one-click installs from the
plugin marketplace, and commands you type yourself in an external terminal, are not covered by this
guard** — that is a known boundary.

**Q: Is a restart required after installing?**

Yes. The tools and the guard load when DSH starts; without a restart they do not take effect.

---

## 🚧 Boundaries

- It only covers the DSH tool layer, not an operating-system-level sandbox; sandbox processes still run with your user privileges.
- `T03` only does file-level session integrity checking, not semantic conversation verification.
- `dsh-tauri*` / `dsh-taiwind` contain host absolute paths and are excluded from the sandbox by default; they only count as "must not be fewer than the host" exclusions.
- GPU gating is only decided before a test starts; the GPU is still occupied during the test.

---

## 📄 License

[MIT](./LICENSE) © 2026 KittenSleepwalk
