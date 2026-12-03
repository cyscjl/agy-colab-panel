# Colab 算力面板（Antigravity 2.0 原生插件窗口 & 概览面板）

基于 Antigravity 2.0 官方 UI Extension（Sidecar）规范编写，无需 Python、无需 `npm install`，直接复用 Antigravity 内置 Node.js 与 `sidecar_sdk`。默认支持在**原生插件窗口**完整使用（无需 `DevToolsActivePort`），若客户端开启了远程调试端口也会自动同步嵌入右侧「概览」面板底部。

![Colab 算力面板界面预览](assets/preview.png)

## 功能
- **OAuth 2.0 (PKCE) 一次登录**：安全对接 Google Colab API 与会话后端，一次授权即可同时获取订阅等级、精确剩余算力单元（CU）及运行中实例，Token 自动续期且仅存于本机。
- **双模式原生界面**：
  - **原生插件窗口（零依赖）**：通过 Antigravity 右侧栏 **+ / ⋮ → Extensions → Colab 算力面板** 直接打开，不依赖 `DevToolsActivePort` 或第三方插件，支持完整查看剩余 CU 余额、RAM / GPU 显存与算力利用率、机房地区、运行时长与闲置倒计时、自动保活开关/手动续期、复制实例信息及一键释放。
  - **右侧「概览」自动嵌入（一键开关）**：插件窗口顶部自带 **概览嵌入** 一键开关，无需安装第三方插件即可自动为 Antigravity 快捷方式添加或清理 `--remote-debugging-port=0` 启动参数，重启客户端后即自动挂载在对话右侧「概览」卡片底部，两处共享同一后台状态。
- **自动低频排队抢算力与在线更新**：选择目标硬件配置与轮询间隔（默认 30 秒，遇 429 自动退避），支持实时排队日志、分配成功声音提醒以及一键检查与安装 GitHub Release 更新。

## 推荐搭配
建议搭配 Google 官方提供的远程 MCP 服务使用：<a href="https://developers.google.com/colab/api/reference/mcp" target="_blank" rel="noopener noreferrer"><strong>MCP Reference: colaboratory.googleapis.com | Colab | Google for Developers</strong></a>（远程端点 `https://colaboratory.googleapis.com/mcp`）。
- **职责互补**：本插件负责**可视化查看精确剩余 CU 余额、实时监控 RAM/VRAM 负载、自动保活防掉线、后台排队抢稀缺 GPU 以及任务结束后一键释放**；而官方 Colab MCP 则为对话中的 AI Agent 提供 `execute_code`、`create_session`、`list_runtimes` 等工具，让 Agent 直接连上面板分配好的云端 GPU/TPU 实例执行 Python 代码。
- **凭证可复用**：两者底层对接同一个 `colaboratory.googleapis.com` 服务（各自独立维护并自动刷新 OAuth Token），下方配置的同一个 GCP 项目与 OAuth 权限范围两边可直接共用。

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
1. **重启 Antigravity**，让客户端扫描新插件目录。
2. 点击左侧栏 **Customizations → Installed**，确认 **Colab 算力面板**（`agy-colab-panel`）已开启。
3. 在对话窗口右侧栏通过 **+ / ⋮ → Extensions → Colab 算力面板** 即可直接打开完整插件窗口使用；若想同时在右侧 **概览** 面板底部常驻显示，点击插件窗口顶部的 **概览嵌入** 开关（会自动为快捷方式配置调试参数，重启客户端后生效）。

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
5. **导入配置并授权登录**：在右侧面板点击右上角 **配置**，把下载的 `client_secret.json` 全文粘贴保存（或直接将文件命名为 `client_secret.json` 放进 `%USERPROFILE%\.gemini\config\plugins\agy-colab-panel\`），点击 **使用 Google 账号登录**。
   - **关键提醒**：浏览器跳转至 Google 授权页（提示未验证应用点「继续」后），在 **「选择应用可以访问哪些内容」** 页面，**务必勾选「全选」或勾选 Colaboratory 资源权限复选框**后再点「继续」，否则颁发的 Token 会缺少 Colab 权限。

## 常见问题排查（FAQ）

### 报错 `订阅 / 实例 / 规格: [PERMISSION_DENIED] Request had insufficient authentication scopes.`
该报错**不是**缺少其他 Google Cloud API，而是当前本地保存的 OAuth 访问令牌缺少 `https://www.googleapis.com/auth/colaboratory` 权限范围（常见原因：GCP「数据访问」未添加上述 Scope，或在浏览器 Google 授权页面漏勾了 Colaboratory 细分权限复选框）。解决步骤：
1. 确认已在当前 GCP 项目启用 <a href="https://console.cloud.google.com/apis/library/colaboratory.googleapis.com" target="_blank" rel="noopener noreferrer"><code>colaboratory.googleapis.com</code></a>，并在 <a href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noopener noreferrer"><strong>数据访问（Data Access）</strong></a> 中添加了 `https://www.googleapis.com/auth/colaboratory`、`https://www.googleapis.com/auth/userinfo.email`、`openid` 并保存。
2. 直接点击面板报错提示下方的 **重新授权** 按钮（或点右上角 **配置 → 退出** 后重新登录），在网页弹出 **「选择 `<应用名>` 可以访问哪些内容」** 时，**确保勾选 Colaboratory 相关的权限复选框（或点全选）** 后再点击继续。（若网页未再次弹出权限勾选框，可前往 <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener noreferrer">Google 账号第三方应用管理</a> 移除你自建的 OAuth 应用后再重新授权。）
> **注**：如果你登录时已勾选了权限框，只是当时忘了在 GCP 开启 `colaboratory.googleapis.com` API，去网页开启 API 后切回 Antigravity 面板会自动刷新 `access_token` 并重试生效，无需重新登录。

## 调试日志
如果插件未启动或报错，可查看 Antigravity 的 Sidecar 运行日志：
```text
%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-colab-panel\colab\logs\sidecar.log
```

## 协议与链接
- **开源协议**：<a href="LICENSE" target="_blank" rel="noopener noreferrer">MIT License</a>
- **友情链接**：<a href="https://linux.do/" target="_blank" rel="noopener noreferrer">LINUX DO</a> - 新的理想型社区
