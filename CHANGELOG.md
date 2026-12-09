# Changelog

All notable changes to `agy-colab-panel` are documented in this file.

## [1.4.0] - 2026-12-09

### Added
- **多 Google Colab 账号管理、独立 OAuth 凭证与跨账号后台保活**（PR #2 by `@xiaojinlucky` 及后续增强）：
  - 新增向后兼容的 `accounts.json` 多账号持久化存储并镜像同步 `token.json`，旧版单账号用户升级时自动迁移且首次联网自动补全真实邮箱去重。
  - 支持**按账号独立配置 `client_secret.json` / `quota_project_id`**（也可一键复用默认 OAuth 凭证），支持随时取消授权（`POST /api/auth/cancel`）。
  - 按账号隔离运行态（Token 刷新互斥锁、CU 余额缓存、概览快照、实例指标缓存）；4 分钟后台保活循环按 400ms 错峰巡检所有已登录账号的运行中实例。
  - 统一跨账号实例视图：主面板与右侧「概览」面板均汇总展示全部已连接账号的运行中实例，并标注实例所属账号与定向续期/释放操作。
  - 内置 MCP 新增 `colab_accounts_switch` 工具，并为 `colab_panel_overview`、`colab_panel_specs`、`colab_sniper_start`、`colab_runtime_keepalive`、`colab_runtime_delete` 增加可选 `account` 参数（支持直接用非当前选中账号抢算力与管理实例）。
- **工程化校验、单元测试与 CI/CD 流水线**：
  - 新增零依赖 `scripts/check.mjs`（全量 `.mjs` 语法、HTML 内联脚本、动态注入脚本与清单一致性校验）和 `scripts/package-release.mjs`（构建 `agy-colab-panel.zip` 与 `SHA256SUMS.txt`）。
  - 新增基于 Node 内置 `node:test` 的 18 项单元测试套件（覆盖多账号存储/迁移/解析、独立 OAuth 持久化、回调幂等防护、概览嵌入兼容层、更新器、启动器、代理校验与 MCP 工具清单）。
  - 新增 GitHub Actions 跨平台 CI（`.github/workflows/ci.yml`）与标签自动发版 CD（`.github/workflows/release.yml`）。

### Changed & Fixed
- **重构双面板视觉与多账号交互体验**（`sidecars/colab/index.html`、`sidecars/colab/native-overview.mjs`）：
  - 对齐 Antigravity 2.0 原生中性暗/浅色极简风格，主面板升级为纵向账号卡片列表（带 `当前使用` / `独立 OAuth` 标识与内联添加账号抽屉），修复窄宽度下的横向溢出与裁剪问题。
  - 右侧「概览」嵌入卡片升级为紧凑监控 + 快捷抢算力布局：顶部常驻当前账号轻量下拉切换器与多账号总 CU 汇总，中部展示跨账号运行中实例与一键保活切换胶囊，底部保留紧凑抢算力控件，移除多余 OAuth 表单。
- **侧边栏与概览性能优化**：
  - 消除「概览」嵌入层 `MutationObserver` 的高频强制布局回流，改为热路径零布局退出与 `180ms` 防抖；Windows 快捷方式检测改为后台异步刷新与 10 分钟缓存，彻底解除打开侧边栏卡顿。
  - 主面板改为缓存快照秒开首屏、DOM 签名差分跳过无效重绘与自适应轮询；`accounts.json` / `config.json` 引入 `mtimeMs` 内存缓存，并增加上游概览请求并发去重与保活开关快速返回。
- **加固右侧「概览」嵌入兼容性与挂载安全**：
  - 过滤顶部标题栏与交互按钮容器，杜绝概览面板关闭时误挂载到窗口标题栏；补齐多策略语义锚点、HTTP/HTTPS 回环目标识别、热升级脚本版本校验、`contenteditable` 聊天输入框兼容与 CSS 变量回退。
  - 修复点击概览账号下拉按钮后因 `innerHTML` 重绘触发 `document` 冒泡误关闭的问题。
- **稳定性与边界修复**：
  - 修复 OAuth 本地 `/callback` 回调在重复请求或 keep-alive 连接复用下触发 `Cannot read properties of null (reading 'port')` 的问题，新增端口缓存与单次幂等复用锁。
  - 修复 Windows 并发写入 JSON 临时文件名冲突与 `EPERM`/`EBUSY` 偶发重命名失败问题；`mcp-server.mjs` 改为动态读取 `plugin.json` 版本号。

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
