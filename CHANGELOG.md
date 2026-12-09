# Changelog

All notable changes to `agy-colab-panel` are documented in this file.

## [1.4.0] - 2026-12-09

### Added
- **多 Google Colab 账号管理、切换与跨账号后台保活**（PR #2 by `@xiaojinlucky`）：
  - 新增向后兼容的 `accounts.json` 多账号持久化存储并镜像同步 `token.json`，旧版单账号用户升级时自动迁移且首次联网自动补全真实邮箱去重。
  - 按账号隔离运行态（Token 刷新互斥锁、CU 余额缓存、概览快照、实例指标缓存）；4 分钟后台保活循环按 400ms 错峰巡检所有已登录账号的运行中实例。
  - 原生面板与右侧「概览」面板均新增多账号快速切换栏（显示别名、剩余 CU 与运行实例数）及设置页已连接账号管理列表（切换、重登、移除）。
  - 内置 MCP 新增 `colab_accounts_switch` 工具，并为 `colab_panel_overview`、`colab_panel_specs`、`colab_sniper_start`、`colab_runtime_keepalive`、`colab_runtime_delete` 增加可选 `account` 参数。
- **工程化校验、单元测试与 CI/CD 流水线**：
  - 新增零依赖 `scripts/check.mjs`（全量 `.mjs` 语法、HTML 内联脚本、动态注入脚本与清单一致性校验）和 `scripts/package-release.mjs`（构建 `agy-colab-panel.zip` 与 `SHA256SUMS.txt`）。
  - 新增基于 Node 内置 `node:test` 的单元测试套件（覆盖多账号存储/迁移/解析、概览嵌入兼容层、更新器、启动器、代理校验与 MCP 工具清单）。
  - 新增 GitHub Actions 跨平台 CI（`.github/workflows/ci.yml`）与标签自动发版 CD（`.github/workflows/release.yml`）。

### Changed & Fixed
- **加固右侧「概览」面板嵌入兼容性**（`sidecars/colab/native-overview.mjs`）：
  - 挂载锚点新增多策略语义回退（主 `data-testid` → 模糊 `overview` 面板属性 → ARIA `Overview/概览` 地标 → 同级概览区块），并以 `requestAnimationFrame` 合并 `MutationObserver` 回调避免高频扫描。
  - 扩展 CDP 回环目标识别（同时兼容 `http:` / `https:` 回环、扩展路径与标题匹配、支持 `ANTIGRAVITY_CDP_PORT` 环境变量），并在轮询中校验注入脚本版本以支持 Sidecar 热更新后自动升级注入 UI。
  - 升级快捷填入输入框逻辑：排除插件自身表单元素、仅匹配可见编辑器，并同时兼容 `<textarea>` 与 `contenteditable` 富文本输入框，失败自动降级剪贴板。
  - 为注入样式补齐 CSS 变量回退值，防止客户端主题变量调整导致样式异常。
- **统一 Antigravity 原生极简视觉风格**（`sidecars/colab/index.html`、`sidecars/colab/native-overview.mjs`）：
  - 原生插件窗口对齐 Antigravity 中性暗/浅色画布与卡片层级，将主按钮与开关调整为克制的单色体系，压缩空实例占位并默认折叠底部「运行机制与说明」。
  - 右侧「概览」嵌入卡片去除多层嵌套边框与虚线框，扁平化为与原生「概览 / 当前额度」一致的细分割线与紧凑控件布局。
- 修复 Windows 并发写入 JSON 临时文件名冲突与 `EPERM`/`EBUSY` 偶发重命名失败问题；修复设置页移除非当前激活账号时误清当前视图的问题；`mcp-server.mjs` 改为动态读取 `plugin.json` 版本号。

## [1.3.0] - 2026-12-03

### Added
- 新增免 TUN 独立代理（HTTP / HTTPS / SOCKS5 与 RFC 6455 WebSocket 隧道）与外部免 TUN 智能退让机制。
- 设置页新增「独立代理（免 TUN）」卡片，支持一键自动检测本地代理与直连连通性测试，即时生效无需重启。
- 在 `sidecar.json` 显式设置 `NODE_USE_ENV_PROXY=0`，加固 SOCKS5 代理兼容性。

## [1.2.0] - 2026-12-03

### Added
- 新增完整原生插件窗口（Aux Pane）与独立的右侧「概览」面板嵌入开关，双面板实时同步。
- 重构原生面板 UI、新增设置子视图、使用说明与抢算力成功后的乐观实例即时展示。

## [1.1.0] - 2026-11-30

### Added
- 新增 4 分钟独立后台保活循环、Sidecar 调试日志与内置 AI MCP 抢算力控制接口（PR #1 by `@Weifeng2Wu`）。
- 新增 GitHub Release 自动检查与一键热更新机制（`updater.mjs`）。

## [1.0.0] - 2026-11-26

### Added
- 首个正式版本发布：Google Colab OAuth 2.0 (PKCE) 登录、精确剩余 CU 余额与实例资源监控、自动排队抢算力。
