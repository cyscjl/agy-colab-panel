# Colab 算力面板（Antigravity 2.0 原生插件窗口 & 概览面板）

基于 Antigravity 2.0 官方 UI Extension（Sidecar）规范编写，无需 Python、无需 `npm install`，直接复用 Antigravity 内置 Node.js 与 `sidecar_sdk`。默认支持在**原生插件窗口**零依赖完整使用（无需 `DevToolsActivePort`），同时提供**一键「概览嵌入」开关**、**免 TUN 独立代理（含外部智能退让）**、**4 分钟独立后台保活**、**内置 AI MCP 抢算力接管**以及**一键热更新**。

![Colab 算力面板界面预览](assets/preview.png)

## 核心功能

- **OAuth 2.0 (PKCE) 一次登录、多账号切换与 Token 自动续期**：
  - 安全对接 Google Colab API 与会话后端，一次授权即可获取订阅等级、精确剩余算力单元（CU）与运行中实例，Token 仅存于本机。
  - **多账号管理、独立 OAuth 与一键切换**：主面板以纵向账号卡片列表清晰展示全部账号与 `当前使用` 状态，支持为不同账号分别绑定独立 `client_secret.json` 或复用默认凭证（旧版 `token.json` 自动迁移至 `accounts.json`）；右侧「概览」顶部内置轻量下拉切号器与总 CU 汇总；4 分钟后台保活自动错峰巡检所有已登录账号实例，运行中实例统一跨账号展示并标明所属账号。
  - Google 签发的 OAuth 令牌与实例代理凭证均约 60 分钟失效；插件后台进程会自动用 `refresh_token` 换新令牌并在巡检时拉取最新代理凭证，避免 1 小时后因凭证过期导致监控、保活和抢算力中断（凭证轮换不会回收或重启云端实例）。
- **双模式原生界面（互不依赖第三方插件）**：
  - **原生插件窗口（零依赖）**：通过 Antigravity 右侧栏 **+ / ⋮ → Extensions → Colab 算力面板** 直接打开，不依赖 `DevToolsActivePort` 或 `agy-powertools`。提供清晰的剩余 CU 余额与消耗预估、RAM / GPU 显存与算力进度条、机房地区、运行时长与闲置倒计时、复制实例信息及一键释放。
  - **右侧「概览」嵌入（一键开关）**：面板内置 **概览嵌入** 拨动开关，可自动为 Antigravity 快捷方式写入或还原 `--remote-debugging-port=0` 启动参数（重启客户端后自动挂载到右侧「概览」底部）。内置**归属记录保护**：关闭时仅清理本插件修改过的快捷方式，外部（如 `agy-powertools` 或手动）已配置的参数保持原样，共存无冲突。
- **4 分钟独立后台保活 & 无干扰 WebSocket 心跳**：
  - Sidecar 后台每 4 分钟独立巡检一次，**关闭本插件窗口或右侧「概览」面板后仍持续生效**，保活开关状态自动持久化。
  - 对空闲（`idle`）Jupyter 内核静默发送轻量心跳（`_agy_keepalive = 1`，不写入历史），真正刷新 `last_activity` 以重置约 90 分钟闲置释放倒计时；对运行中（`busy`）内核仅发 `kernel_info_request` 探针，不干扰正在执行的训练任务。
- **自动低频排队抢算力**：
  - 支持所有可用 GPU / TPU / CPU 规格（`A100`、`H100`、`L4`、`T4`、`G4`、`V5E1`、`V6E1`、`CPU` 及标准/高内存）与自定义轮询间隔（15~300 秒，遇 429 自动退避），提供实时滚动日志与抢到算力后的声音提醒。
- **版本检测与一键热更新**：
  - 面板底部常驻 GitHub Release 检测与**一键热更新**（支持 SHA-256 校验、自动保留 `client_secret.json`，并在检测到未提交 Git 工作区时自动跳过覆盖保护）。
- **免 TUN 独立代理与外部智能退让**：
  - 移植零依赖 HTTP / HTTPS / SOCKS5 代理隧道引擎与 RFC 6455 WebSocket 代理隧道，覆盖 OAuth 续期、Colab API、CU 余额、实例资源监控、4 分钟内核 WebSocket 保活心跳及 GitHub 热更新，在设置页支持**一键自动检测**与**连通性测试**，保存后即时生效无需重启客户端。
  - **智能退让机制**：自动识别 `agy-powertools` 免 TUN（实时读取 `settings.json` 与进程标记）以及其他免 TUN 插件 / 启动器注入的进程代理环境变量（`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`）；检测到外部免 TUN 时自动退让不重复开启本插件独立代理并直接复用该代理；未检测到且未开启独立代理时自动回退操作系统代理，不可用再直连。

## 内置 AI MCP 自动注入（`agy-colab-panel-sniper`）

插件通过内置 [mcp_config.json](mcp_config.json)、[mcp-server.mjs](sidecars/colab/mcp-server.mjs) 与配套 Skill [colab-sniper](skills/colab-sniper/SKILL.md)，自动向 Antigravity 对话注入 MCP 服务 `agy-colab-panel-sniper`（无需额外配置），通过本地 `bridge.json` 与面板共享同一份实时队列、保活调度器与 OAuth 会话：

| MCP 工具名 | 作用说明 |
| :--- | :--- |
| `colab_panel_overview` | 查询所有已连接账号摘要、订阅等级、精确剩余 CU 余额、活跃实例（含 RAM/GPU/空闲时长）、后台保活统计与抢算力进度（支持可选 `account` 参数） |
| `colab_accounts_switch` | 列出所有已配置 Colab 账号的实时余额摘要，或通过 `account`（邮箱或别名）切换当前激活账号 |
| `colab_panel_specs` | 列出当前或指定账号可申请的全部 GPU / TPU / CPU 规格（支持可选 `account` 参数） |
| `colab_sniper_start` | 启动后台排队抢算力（支持可选 `account` 绑定目标账号），与面板实时同步 |
| `colab_sniper_status` | 查看当前排队次数、最近错误、抢到的实例信息与最新日志 |
| `colab_sniper_stop` | 立即停止当前后台排队任务 |
| `colab_runtime_keepalive` | 开关 4 分钟后台保活，或立即对全部/指定账号活跃实例触发一次含 WebSocket 心跳的保活续期 |
| `colab_runtime_delete` | 一键释放指定账号或当前账号下的 Colab 运行时实例 |

### 推荐搭配 Google 官方 Colab MCP
建议同时搭配 Google 官方远程 MCP 服务使用：<a href="https://developers.google.com/colab/api/reference/mcp" target="_blank" rel="noopener noreferrer"><strong>MCP Reference: colaboratory.googleapis.com | Colab | Google for Developers</strong></a>（远程端点 `https://colaboratory.googleapis.com/mcp`）。
- **职责互补**：本插件（含内置 `agy-colab-panel-sniper` MCP）负责**查精确剩余 CU 余额、实时监控 RAM/VRAM、4 分钟后台保活、自动排队抢稀缺 GPU 以及一键释放**；官方 Colab MCP 则提供 `execute_code`、`create_session`、`list_runtimes` 等工具，让 AI 直接连上抢到的云端 GPU/TPU 实例运行 Python 代码。
- **凭证可复用**：两者底层对接同一个 `colaboratory.googleapis.com` 服务，下方配置的同一个 GCP 项目与 OAuth 权限范围两边可直接共用。

## 安装方式

### 方式一：下载 Release 压缩包（最简单）
前往 <a href="https://github.com/cyscjl/agy-colab-panel/releases/latest" target="_blank" rel="noopener noreferrer">Releases 页面</a> 下载 `agy-colab-panel.zip`，解压后将里面的 `agy-colab-panel` 文件夹复制到：
```text
%USERPROFILE%\.gemini\config\plugins\agy-colab-panel
```

### 方式二：Git 克隆
在 PowerShell 中执行：
```powershell
git clone https://github.com/cyscjl/agy-colab-panel.git "$env:USERPROFILE\.gemini\config\plugins\agy-colab-panel"
```

## 启用与打开
1. **重启 Antigravity**，让客户端扫描新插件目录与内置 MCP 服务。
2. 点击左侧栏 **Customizations → Installed**，确认 **Colab 算力面板**（`agy-colab-panel`）已开启。
3. 在对话窗口右侧栏通过 **+ / ⋮ → Extensions → Colab 算力面板** 直接打开完整插件窗口即可使用。
4. 如希望同时在对话右侧 **概览** 面板底部常驻显示，打开面板中的 **概览嵌入** 拨动开关（自动配置快捷方式启动参数，重启 Antigravity 后即自动挂载）。

## 首次 OAuth 凭证配置
> **说明**：订阅、实例、规格三个接口均属于同一个 **Colab API (`colaboratory.googleapis.com`)**，无需额外开通其他 Google Cloud API；若遇到 `Request had insufficient authentication scopes` 报错，是因为 OAuth 权限范围（Scopes）未添加或网页登录时漏勾了细分权限框，请严格按以下步骤配置：

1. **启用 API**：前往 <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer">Google Cloud Console</a> 选择或<a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener noreferrer">新建一个项目</a>，直达 <a href="https://console.cloud.google.com/apis/library/colaboratory.googleapis.com" target="_blank" rel="noopener noreferrer"><strong>启用 Colab API（<code>colaboratory.googleapis.com</code>）</strong></a> 页面并点击 **启用（Enable）**（也可在 <a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noopener noreferrer">API 库</a> 中搜索 `colaboratory`）。
2. **配置 OAuth 授权页与测试用户**：打开 <a href="https://console.cloud.google.com/apis/credentials/consent" target="_blank" rel="noopener noreferrer"><strong>Google Auth Platform（品牌与授权配置）</strong></a> 完成初始化（用户类型选择 **外部 External**），随后在左侧 <a href="https://console.cloud.google.com/auth/audience" target="_blank" rel="noopener noreferrer"><strong>目标对象（Audience）</strong></a> 的 **测试用户（Test users）** 中添加你自己的 Google 邮箱。
3. **添加 OAuth 权限范围（Scopes）**：打开左侧 <a href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noopener noreferrer"><strong>数据访问（Data Access）</strong></a>，点击 **添加或移除范围（Add or remove scopes）**，在列表勾选或在底部 **手动添加范围（Manually add scopes）** 粘贴以下 3 项后点击 **添加 → 更新 → 保存**：
   ```text
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/colaboratory
   ```
4. **创建桌面端凭证**：打开 <a href="https://console.cloud.google.com/apis/credentials/oauthclient" target="_blank" rel="noopener noreferrer"><strong>创建 OAuth 客户端 ID</strong></a>（或在 <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">凭证页面</a> 点击「创建凭证 → OAuth 客户端 ID」），应用类型选择 **桌面应用（Desktop app）**，创建后点击 **下载 JSON**（即 `client_secret.json`）。
5. **导入配置并授权登录**：点击面板右上角 **⚙ 设置图标**（或未配置时的 **前往配置 OAuth 凭证** 按钮），粘贴下载的 `client_secret.json` 全文保存（或直接将文件命名为 `client_secret.json` 放进 `%USERPROFILE%\.gemini\config\plugins\agy-colab-panel\`），返回主面板点击 **使用 Google 账号登录**。
   - **关键提醒**：浏览器跳转至 Google 授权页（提示未验证应用点「继续」后），在 **「选择应用可以访问哪些内容」** 页面，**务必勾选「全选」或勾选 Colaboratory 资源权限复选框**后再点「继续」，否则颁发的 Token 会缺少 Colab 权限。

## 常见问题排查（FAQ）

### 1. 报错 `订阅 / 实例 / 规格: [PERMISSION_DENIED] Request had insufficient authentication scopes.`
该报错**不是**缺少其他 Google Cloud API，而是当前本地保存的 OAuth 访问令牌缺少 `https://www.googleapis.com/auth/colaboratory` 权限范围（常见原因：GCP「数据访问」未添加上述 Scope，或在浏览器 Google 授权页面漏勾了 Colaboratory 细分权限复选框）。解决步骤：
1. 确认已在当前 GCP 项目启用 <a href="https://console.cloud.google.com/apis/library/colaboratory.googleapis.com" target="_blank" rel="noopener noreferrer"><code>colaboratory.googleapis.com</code></a>，并在 <a href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noopener noreferrer"><strong>数据访问（Data Access）</strong></a> 中添加了 `https://www.googleapis.com/auth/colaboratory`、`https://www.googleapis.com/auth/userinfo.email`、`openid` 并保存。
2. 直接点击面板报错提示下方的 **重新授权** 按钮（或点右上角 **⚙ → 退出登录** 后重新登录），在网页弹出 **「选择 `<应用名>` 可以访问哪些内容」** 时，**确保勾选 Colaboratory 相关的权限复选框（或点全选）** 后再点击继续。（若网页未再次弹出权限勾选框，可前往 <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener noreferrer">Google 账号第三方应用管理</a> 移除你自建的 OAuth 应用后再重新授权。）
> **注**：如果你登录时已勾选了权限框，只是当时忘了在 GCP 开启 `colaboratory.googleapis.com` API，去网页开启 API 后切回 Antigravity 面板会自动刷新 `access_token` 并重试生效，无需重新登录。

### 2. Token 每小时自动刷新会导致正在运行的 Colab 实例断开吗？
不会。凭证轮换**不会回收或重启云端实例**，显存与正在跑的训练进程都会继续运行。本插件后台进程会自动换新 1 小时有效的 OAuth 令牌并在 4 分钟巡检时拉取最新实例代理凭证，确保监控、保活与抢算力不中断。需注意：
- 自建 GCP OAuth 应用若处于「测试（Testing）」状态，Google 颁发的 `refresh_token` 约 **7 天**后会过期，届时重新登录一次即可；
- 后台保活仅防止约 90 分钟闲置断开，Colab 单次最长运行上限（Free 约 12h / Pro 约 24h）及 CU 耗尽仍会触发回收。

### 3. 开启「概览嵌入」会和 `agy-powertools` 等插件冲突吗？
不会。本插件支持不装 `agy-powertools` 独立使用；若同时安装了 `agy-powertools`，开启时会跳过已存在调试参数的快捷方式及 powertools 专用快捷方式，关闭时也**仅还原由本插件写入过的快捷方式**，不会误删外部配置。

### 4. 不开全局 TUN 也能获取 Colab 数据和保活吗？和 Powertools 等免 TUN 插件冲突吗？
可以，且互不冲突。本插件内置零依赖的 HTTP / HTTPS / SOCKS5 与 RFC 6455 WebSocket 代理隧道，按以下优先级自动路由：
1. **外部免 TUN 智能退让（最高优先级）**：若检测到 `agy-powertools` 已开启免 TUN（实时读取其 `settings.json` 与进程标记），或检测到其他免 TUN 插件 / 启动器向客户端注入了 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`，本插件会自动退让，不重复开启独立代理并直接复用该代理；
2. **本插件独立代理**：未检测到外部免 TUN 时，可在面板右上角 **⚙ 设置 → 独立代理（免 TUN）** 中点击 **自动检测** 与 **测试连通** 并开启，保存后即时生效无需重启 Antigravity；
3. **系统代理自动回退 → 直连**：上述均未开启时，会自动探测操作系统代理尝试转发，不可达或未开启则自动直连。

## 更新日志

完整版本记录见 [CHANGELOG.md](CHANGELOG.md)。

### v1.4.0
- **多 Google Colab 账号管理、独立 OAuth 凭证与跨账号后台保活**（PR #2 及增强）：支持 `accounts.json` 多账号存储与旧版 `token.json` 自动迁移，支持按账号独立配置 `client_secret.json`，主面板升级为纵向账号卡片列表，跨账号统一展示运行中实例并标明归属，4 分钟后台保活错峰巡检全部已登录账号；内置 MCP 新增 `colab_accounts_switch` 并支持跨账号直接指定非激活账号抢算力。
- **Antigravity 原生极简 UI 重构与性能优化**：统一暗/浅色中性视觉并适配窄屏宽度；右侧「概览」重构为「当前账号轻量下拉切换 + 多账号总 CU + 一键保活胶囊 + 跨账号实例 + 紧凑抢算力」；大幅优化侧边栏打开与概览渲染性能，消除高频回流与同步阻塞。
- **稳定性加固与工程化 CI/CD**：修复 OAuth 回调竞态、标题栏误挂载与 Windows 原子写文件冲突；新增全量语法/清单校验、18 项单元测试与 GitHub Actions 跨平台 CI / 自动发版打包工作流。

### v1.3.0
- **新增免 TUN 独立代理与外部智能退让**：移植零依赖 HTTP / HTTPS / SOCKS5 代理隧道引擎与 RFC 6455 WebSocket 保活隧道，覆盖 OAuth 续期、Colab API、CU 余额、实例资源监控、4 分钟内核 WebSocket 心跳与 GitHub 热更新。
- **支持一键自动检测与连通性测试**：设置页新增「独立代理（免 TUN）」卡片，自动探测系统代理、环境变量与常见本地代理端口（`7897` / `7890` / `10808` / `10809` / `1080` / `20171`），直连验证 `colaboratory.googleapis.com:443` 连通性与延迟，保存即生效无需重启。
- **智能退让与多插件兼容**：自动识别 `agy-powertools` 免 TUN 以及其他免 TUN 插件注入的进程代理环境变量，检测到即自动退让并直接复用，避免重复配置冲突；未开启时自动回退系统代理，不可用再直连。
- **加固 SOCKS5 兼容性**：在 `sidecar.json` 显式设置 `NODE_USE_ENV_PROXY=0`，避免外部注入 `socks5://` 代理环境变量时 Node.js 内置客户端报错。

## 调试日志
插件运行状态、4 分钟后台保活心跳、排队抢算力记录与 MCP 桥接日志均会实时写入 Sidecar 日志文件：
```text
%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-colab-panel\colab\logs\sidecar.log
```

## 协议与链接
- **开源协议**：<a href="LICENSE" target="_blank" rel="noopener noreferrer">MIT License</a>
- **友情链接**：
  - <a href="https://github.com/WhiteBr1ck/agy-powertools" target="_blank" rel="noopener noreferrer">Agy Powertools</a> - Antigravity 2.0 本地增强插件（上下文与用量统计、多账号切换、额度估算、免 TUN 代理、第三方模型子代理）
  - <a href="https://linux.do/" target="_blank" rel="noopener noreferrer">LINUX DO</a> - 新的理想型社区
