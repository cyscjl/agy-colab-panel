---
name: colab-sniper
description: Control the Colab 算力面板 (agy-colab-panel) GPU sniper queue, background keep-alive, CU balance overview, and runtime lifecycle directly from the AI via the agy-colab-panel-sniper MCP server. Use when the user asks to queue/snipe a Colab GPU (e.g. A100, L4, T4, TPU), check sniping progress, check CU balance/subscription, toggle or trigger runtime keep-alive, or release a Colab runtime.
---

# Colab 算力面板 AI 接管指南

`agy-colab-panel` 插件通过内置 MCP 服务 `agy-colab-panel-sniper` 将算力面板的核心能力暴露给 AI，且与右侧「概览」面板共享同一份实时队列、保活调度器与 OAuth 会话。

## 可用工具（MCP Server: `agy-colab-panel-sniper`）

- **`colab_panel_overview`**：查询所有已连接账号摘要、订阅等级、精确剩余 CU 余额、活跃实例（含 GPU/RAM/空闲时长）、可用规格、后台保活统计以及抢算力实时进度（支持可选 `account` 参数）。
- **`colab_accounts_switch`**：列出所有已配置 Colab 账号的实时余额摘要，或通过 `account`（邮箱或自定义别名）切换当前激活账号。
- **`colab_panel_specs`**：列出当前或指定账号可申请的 GPU / TPU / CPU 规格（支持可选 `account` 参数）。
- **`colab_sniper_start`**：启动后台排队抢算力（如 `accelerator: "A100"`, `shape: "HIGHMEM"`, `interval: 30`，支持可选 `account` 绑定目标账号）。启动后右侧面板会实时同步显示排队进度，抢到后自动停止。
- **`colab_sniper_status`**：查看排队次数、最近错误、抢到的实例信息与最新日志。
- **`colab_sniper_stop`**：停止当前排队任务。
- **`colab_runtime_keepalive`**：开启/关闭 4 分钟独立后台保活，或立即对全部或指定账号活跃实例执行一次含 Kernel WebSocket 心跳的保活续期。
- **`colab_runtime_delete`**：释放指定 Colab 实例（支持可选 `account` 参数）。

## 使用建议

1. 抢算力前可先调用 `colab_panel_overview` 或 `colab_panel_specs` 确认当前 CU 余额、已有实例与目标规格。
2. 抢到实例后，可配合 Google 官方 `colab` MCP（`list_runtimes` / `create_session` / `execute_code`）直接连接该实例运行训练任务。
3. 所有保活与抢算力日志均会同步落盘到 `~/.gemini/antigravity/sidecar_data/agy-colab-panel/colab/logs/sidecar.log`。
