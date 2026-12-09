import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_MANIFEST_PATH = path.resolve(__dirname, '..', '..', 'plugin.json');

function readPluginVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_PATH, 'utf8'));
    if (typeof raw?.version === 'string' && raw.version.trim()) {
      return raw.version.trim();
    }
  } catch {}
  return '1.4.0';
}

const SERVER_VERSION = readPluginVersion();

const BRIDGE_CANDIDATES = [
  process.env.AGY_COLAB_BRIDGE_PATH,
  path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-colab-panel', 'colab', 'data', 'bridge.json'),
  path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-colab-panel', 'bridge.json'),
].filter(Boolean);

function loadBridge() {
  for (const filePath of BRIDGE_CANDIDATES) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && parsed.url) {
          return { ...parsed, filePath };
        }
      }
    } catch {}
  }
  return null;
}

async function callSidecar(endpoint, body = {}) {
  const bridge = loadBridge();
  if (!bridge) {
    throw new Error(
      'Colab 算力面板 Sidecar 尚未写入 bridge.json，请确认 agy-colab-panel 插件已启用且已重载。'
    );
  }
  const url = `${String(bridge.url).replace(/\/$/, '')}${endpoint}`;
  const headers = { 'Content-Type': 'application/json' };
  if (bridge.token) {
    headers['x-sidecar-token'] = bridge.token;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(25_000),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(json?.error || `Sidecar HTTP ${res.status}`);
  }
  return json;
}

const TOOLS = [
  {
    name: 'colab_panel_overview',
    description:
      '获取 Colab 算力面板完整概览：所有已连接账号摘要、订阅等级、精确剩余 CU 余额、当前活跃实例（含 RAM/GPU/空闲状态）、可用算力规格、后台保活状态及排队抢算力实时进度。',
    inputSchema: {
      type: 'object',
      properties: {
        manual: {
          type: 'boolean',
          description: '是否强制刷新 OAuth Token 与最新状态，默认 true。',
        },
        account: {
          type: 'string',
          description: '可选：目标账号邮箱或自定义别名，留空则使用当前激活账号。',
        },
      },
    },
  },
  {
    name: 'colab_accounts_switch',
    description: '列出所有已配置 Colab 账号的实时 CU 余额摘要，或切换当前激活账号。',
    inputSchema: {
      type: 'object',
      properties: {
        account: {
          type: 'string',
          description: '可选：要切换到的账号邮箱或自定义别名；留空则仅列出所有账号状态。',
        },
      },
    },
  },
  {
    name: 'colab_panel_specs',
    description: '列出当前或指定 Colab 账号可申请的所有 GPU / TPU / CPU 算力规格（variant, accelerator, shape）。',
    inputSchema: {
      type: 'object',
      properties: {
        account: {
          type: 'string',
          description: '可选：目标账号邮箱或别名，留空则使用当前激活账号。',
        },
      },
    },
  },
  {
    name: 'colab_sniper_start',
    description:
      '启动 Colab 算力面板的后台排队抢算力任务（与右侧「概览」面板实时同步，抢到后自动停止）。支持简写如 A100、L4、T4、V100、H100、TPU、CPU。',
    inputSchema: {
      type: 'object',
      properties: {
        accelerator: {
          type: 'string',
          description: '目标加速器，例如 A100 / L4 / T4 / H100 / G4 / V5E1 / V6E1 / NONE。',
        },
        shape: {
          type: 'string',
          description: '内存规格：SHAPE_STANDARD（标准）或 SHAPE_HIGHMEM（高内存），也兼容 STANDARD / HIGHMEM，默认 SHAPE_STANDARD。',
          enum: ['SHAPE_STANDARD', 'SHAPE_HIGHMEM', 'STANDARD', 'HIGHMEM'],
        },
        variant: {
          type: 'string',
          description: '运行时变体，如 VARIANT_GPU / VARIANT_TPU / VARIANT_CPU，留空时自动根据 accelerator 推断。',
        },
        interval: {
          type: 'number',
          description: '重试间隔秒数（15~300），默认 30 秒。',
        },
        account: {
          type: 'string',
          description: '可选：绑定执行抢算力的账号邮箱或别名，留空则使用当前激活账号。',
        },
      },
      required: ['accelerator'],
    },
  },
  {
    name: 'colab_sniper_stop',
    description: '立即停止当前正在运行的后台排队抢算力任务。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'colab_sniper_status',
    description: '查询当前排队抢算力任务的实时状态、已尝试次数、最近错误、已抢到的实例信息以及最近日志。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'colab_runtime_keepalive',
    description: '开启/关闭后台自动保活，或立即对全部或指定账号活跃 Colab 实例执行一次保活续期（含 Kernel WebSocket 轻量心跳）。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: {
          type: 'boolean',
          description: '可选：设置是否开启后台 4 分钟定时自动保活。',
        },
        trigger: {
          type: 'boolean',
          description: '是否立即触发一次保活请求，默认 true。',
        },
        account: {
          type: 'string',
          description: '可选：指定单个账号邮箱或别名，留空则遍历所有已登录账号。',
        },
      },
    },
  },
  {
    name: 'colab_runtime_delete',
    description: '释放/删除指定的 Colab 运行时实例。',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '实例名称，如 runtimes/xxx 或 xxx。',
        },
        account: {
          type: 'string',
          description: '可选：实例所属账号邮箱或别名，留空则使用当前激活账号。',
        },
      },
      required: ['name'],
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'colab_panel_overview':
      return await callSidecar('/api/ai/overview', {
        manual: args.manual !== false,
        ...(args.account ? { account: args.account } : {}),
      });
    case 'colab_accounts_switch':
      if (args.account) {
        return await callSidecar('/api/ai/accounts/switch', { account: args.account, refresh: true });
      }
      return await callSidecar('/api/ai/accounts/list', {});
    case 'colab_panel_specs':
      return await callSidecar('/api/ai/specs', args.account ? { account: args.account } : {});
    case 'colab_sniper_start':
      return await callSidecar('/api/ai/queue/start', {
        accelerator: args.accelerator,
        shape: args.shape || 'STANDARD',
        variant: args.variant || 'DEFAULT',
        interval: args.interval || 30,
        ...(args.account ? { account: args.account } : {}),
      });
    case 'colab_sniper_stop':
      return await callSidecar('/api/ai/queue/stop', {});
    case 'colab_sniper_status':
      return await callSidecar('/api/ai/queue/status', {});
    case 'colab_runtime_keepalive':
      return await callSidecar('/api/ai/runtime/keepalive', {
        ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
        trigger: args.trigger !== false,
        ...(args.account ? { account: args.account } : {}),
      });
    case 'colab_runtime_delete':
      return await callSidecar('/api/ai/runtime/delete', {
        name: args.name,
        ...(args.account ? { account: args.account } : {}),
      });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: '2.0', id, error: { code, message } });
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  try {
    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'agy-colab-panel-sniper',
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: result?.ok === false,
        });
      } catch (err) {
        sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2) }],
          isError: true,
        });
      }
      return;
    }

    if (id !== undefined && id !== null) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (id !== undefined && id !== null) {
      sendError(id, -32603, err?.message || String(err));
    }
  }
});
