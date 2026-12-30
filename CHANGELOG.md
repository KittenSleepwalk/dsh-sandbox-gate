# Changelog

Version history of `@kittensleepwalk/dsh-sandbox-gate`.

## v1.4.1 — DSH 0.4 适配

- 适配 DeepSeek Harness 0.4（`engines.dsh: >=0.4.0-rc.1`）：插件详情「设置」页通过 `settings.section` 与 `plugins.bundle.settings` 双槽位提供配置；`Config` 全部字段可热改，设置页只读运行时值通过 `/dsh-sandbox-gate/settings/meta` 读取，配置在每次守卫判定与工具调用时重新读取。
- 设置页支持 `forbiddenPorts` 自定义排除、GPU 阈值、沙箱路径等字段；新增 `GET /dsh-sandbox-gate/settings/ui-asset` 白名单静态资源与 `/asset/emblem` 个人徽记。
- 客户端设置导航图标替换为猫形火焰简徽，插件图标替换为带金色羽毛与黑猫边框的专属图标。
- `registerGuard` 支持函数型配置读取；新增设置页配置与客户端注册测试；保留设计版 1.3.7 的同步、注册、离线卸载与自测能力。
