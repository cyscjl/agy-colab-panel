import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';
import {
  createAccountStore,
  decodeJwtEmail,
  deriveAccountLabel,
  escapeHtml,
  hasUsableAccountToken,
  readJsonSafe,
  writeJsonSafe,
} from './accounts.mjs';
import { getDevToolsPortFile, startNativeOverviewIntegration } from './native-overview.mjs';
import { inspectOverviewShortcuts, setOverviewShortcutsEnabled } from './overview-launcher.mjs';
import {
  DEFAULT_PROXY_BYPASS,
  createColabProxyFetcher,
  detectExternalNoTunProxy,
  inspectColabProxyState,
  isValidProxyBypass,
  isValidProxyUrl,
  maskProxyUrl,
  normalizeProxyBypass,
  normalizeProxyUrl,
  openColabWebSocket,
  probeProxyConnectivity,
  resolveEffectiveColabProxy,
} from './proxy.mjs';
import { DEFAULT_VERIFY_URL, detectLocalProxies } from './proxy-detect.mjs';
import { createPluginUpdater } from './updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, 'index.html');
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-colab-panel');

fs.mkdirSync(DATA_DIR, { recursive: true });

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const TOKEN_PATH = path.join(DATA_DIR, 'token.json');
const ACCOUNTS_PATH = path.join(DATA_DIR, 'accounts.json');
const BRIDGE_PATH = path.join(DATA_DIR, 'bridge.json');
const OVERVIEW_PREF_PATH = path.join(DATA_DIR, 'overview-embed.json');

function logSidecar(level, tag, message) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${String(level || 'info').toUpperCase()}] [${tag}] ${message}`;
  if (level === 'error' || level === 'warn') {
    console.error(line);
  } else {
    console.log(line);
  }
}

const COLAB_API_BASE = 'https://colaboratory.googleapis.com';
const COLAB_CCU_INFO_URL = 'https://colab.research.google.com/tun/m/ccu-info?authuser=0';
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_SCOPE = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/colaboratory',
].join(' ');

// ==================== 配置与 Token 持久化 ====================

const accountStore = createAccountStore({
  accountsPath: ACCOUNTS_PATH,
  tokenPath: TOKEN_PATH,
  defaultScope: OAUTH_SCOPE,
});

function parseClientSecretJson(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const section = rawObj.installed || rawObj.web || rawObj;
  if (!section.client_id) return null;
  return {
    client_id: String(section.client_id || '').trim(),
    client_secret: String(section.client_secret || '').trim(),
    quota_project_id: String(section.project_id || '').trim(),
  };
}

let configCache = { mtimeMs: -1, value: null };

function getConfigMtimeMs() {
  try {
    return fs.statSync(CONFIG_PATH).mtimeMs;
  } catch {
    return -1;
  }
}

function loadConfig() {
  const mtime = getConfigMtimeMs();
  if (configCache.value && mtime >= 0 && mtime === configCache.mtimeMs) {
    return { ...configCache.value };
  }
  const saved = readJsonSafe(CONFIG_PATH, {}) || {};
  const intervalRaw = Number(saved.interval_sec);
  const cfg = {
    client_id: saved.client_id || '',
    client_secret: saved.client_secret || '',
    quota_project_id: saved.quota_project_id || '',
    keep_alive_enabled: saved.keep_alive_enabled !== undefined ? Boolean(saved.keep_alive_enabled) : true,
    selected_spec_key: typeof saved.selected_spec_key === 'string' ? saved.selected_spec_key : '',
    interval_sec: Number.isFinite(intervalRaw) && intervalRaw >= 15 && intervalRaw <= 300 ? intervalRaw : 30,
    proxy_enabled: Boolean(saved.proxy_enabled),
    proxy_url: typeof saved.proxy_url === 'string' ? saved.proxy_url.trim() : '',
    proxy_bypass:
      typeof saved.proxy_bypass === 'string' && saved.proxy_bypass.trim()
        ? saved.proxy_bypass.trim()
        : DEFAULT_PROXY_BYPASS,
  };

  if (!cfg.client_id) {
    const candidates = [
      path.join(PLUGIN_ROOT, 'client_secret.json'),
      path.join(__dirname, 'client_secret.json'),
      path.join(DATA_DIR, 'client_secret.json'),
    ];
    for (const file of candidates) {
      const parsed = parseClientSecretJson(readJsonSafe(file));
      if (parsed && parsed.client_id) {
        cfg.client_id = parsed.client_id;
        cfg.client_secret = parsed.client_secret;
        if (!cfg.quota_project_id && parsed.quota_project_id) {
          cfg.quota_project_id = parsed.quota_project_id;
        }
        writeJsonSafe(CONFIG_PATH, cfg);
        break;
      }
    }
  }
  configCache = { mtimeMs: getConfigMtimeMs(), value: { ...cfg } };
  return cfg;
}

function saveConfig(partial) {
  const current = loadConfig();
  const nextIntervalRaw = partial.interval_sec !== undefined ? Number(partial.interval_sec) : current.interval_sec;
  const next = {
    client_id: partial.client_id !== undefined ? String(partial.client_id).trim() : current.client_id,
    client_secret: partial.client_secret !== undefined ? String(partial.client_secret).trim() : current.client_secret,
    quota_project_id:
      partial.quota_project_id !== undefined ? String(partial.quota_project_id).trim() : current.quota_project_id,
    keep_alive_enabled:
      partial.keep_alive_enabled !== undefined ? Boolean(partial.keep_alive_enabled) : current.keep_alive_enabled,
    selected_spec_key:
      partial.selected_spec_key !== undefined ? String(partial.selected_spec_key || '') : current.selected_spec_key,
    interval_sec:
      Number.isFinite(nextIntervalRaw) ? Math.max(15, Math.min(300, Math.round(nextIntervalRaw))) : current.interval_sec,
    proxy_enabled: partial.proxy_enabled !== undefined ? Boolean(partial.proxy_enabled) : current.proxy_enabled,
    proxy_url: partial.proxy_url !== undefined ? String(partial.proxy_url || '').trim() : current.proxy_url,
    proxy_bypass:
      partial.proxy_bypass !== undefined
        ? normalizeProxyBypass(String(partial.proxy_bypass || '')) || DEFAULT_PROXY_BYPASS
        : current.proxy_bypass,
  };
  writeJsonSafe(CONFIG_PATH, next);
  configCache = { mtimeMs: getConfigMtimeMs(), value: { ...next } };
  if (current.client_id && next.client_id && current.client_id !== next.client_id) {
    const clearedIds = clearGlobalBoundTokens();
    for (const id of clearedIds) {
      accountRuntimeMap.delete(id);
    }
  } else if (current.quota_project_id !== next.quota_project_id) {
    for (const rt of accountRuntimeMap.values()) {
      rt.lastPermOrAuthError = true;
    }
  }
  return next;
}

const {
  loadAccountsStore,
  saveAccountsStore,
  resolveAccount,
  upsertAccount,
  hydrateLegacyAccountEmail,
  clearAccountTokens,
  clearAllTokens,
  clearGlobalBoundTokens,
  setActiveAccount,
  getActiveAccount,
} = accountStore;

function getAccountOAuthConfig(acc, globalCfg = loadConfig()) {
  const useCustom = Boolean(acc?.client_id);
  return {
    client_id: useCustom ? acc.client_id : globalCfg.client_id,
    client_secret: useCustom ? (acc.client_secret || '') : globalCfg.client_secret,
    quota_project_id: acc?.quota_project_id || globalCfg.quota_project_id || '',
    is_custom_oauth: useCustom,
  };
}

function removeAccount(accountHint = null) {
  const res = accountStore.removeAccount(accountHint);
  if (res.removed) {
    accountRuntimeMap.delete(res.removed.id);
  }
  return res;
}

function loadToken(accountHint = null) {
  return resolveAccount(accountHint) || null;
}

function saveToken(tokenObj) {
  return upsertAccount(tokenObj, { setActive: true });
}

// 统一免 TUN 代理请求器（智能退让：优先复用 Powertools / 外部免 TUN -> 独立代理 -> 系统代理回退 -> 直连）
const proxyFetch = createColabProxyFetcher({ getConfig: loadConfig });

// ==================== 浏览器拉起与 OAuth 2.0 PKCE ====================

function openExternalUrl(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      const rundll = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
      child = spawn(rundll, ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
  } catch {}
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const authState = {
  status: 'idle', // idle | pending | error
  error: '',
  authUrl: '',
  server: null,
};

function stopPendingOAuthServer(targetServer = null) {
  const srv = targetServer || authState.server;
  if (!srv) return;
  if (!targetServer || authState.server === targetServer) {
    authState.server = null;
  }
  try {
    srv.close();
    srv.closeIdleConnections?.();
  } catch {}
}

async function fetchGoogleUserEmail(accessToken, idToken = '') {
  try {
    const res = await proxyFetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const info = await res.json().catch(() => null);
      if (info && typeof info.email === 'string' && info.email.trim()) {
        return info.email.trim().toLowerCase();
      }
    }
  } catch {}
  return decodeJwtEmail(idToken);
}

async function startOAuthFlow(options = {}) {
  const cfg = loadConfig();
  const oauthMode = String(options.oauth_mode || 'auto').trim().toLowerCase();
  const targetAccountId = String(options.account_id || options.account || '').trim();
  const existingAcc = targetAccountId ? resolveAccount(targetAccountId) : null;

  let oauthClientId = '';
  let oauthClientSecret = '';
  let oauthQuotaProjectId = typeof options.quota_project_id === 'string' ? options.quota_project_id.trim() : '';
  let saveCustomOAuth = false;
  let clearCustomOAuth = false;

  const rawSecretJson = typeof options.raw_secret_json === 'string' ? options.raw_secret_json.trim() : '';
  if (rawSecretJson) {
    let parsedRaw;
    try {
      parsedRaw = JSON.parse(rawSecretJson);
    } catch {
      throw new Error('client_secret.json 不是有效的 JSON，请粘贴完整文件内容。');
    }
    const parsedCred = parseClientSecretJson(parsedRaw);
    if (!parsedCred || !parsedCred.client_id) {
      throw new Error('client_secret.json 中未找到有效 client_id（请确认下载的是桌面应用 OAuth 凭证）。');
    }
    oauthClientId = parsedCred.client_id;
    oauthClientSecret = parsedCred.client_secret || '';
    if (!oauthQuotaProjectId && parsedCred.quota_project_id) {
      oauthQuotaProjectId = parsedCred.quota_project_id;
    }
    saveCustomOAuth = true;
  } else if (typeof options.client_id === 'string' && options.client_id.trim()) {
    oauthClientId = options.client_id.trim();
    oauthClientSecret = typeof options.client_secret === 'string' ? options.client_secret.trim() : '';
    saveCustomOAuth = true;
  } else if (oauthMode === 'custom') {
    throw new Error('请先导入或粘贴该账号独立的 client_secret.json，或切换为「复用默认 OAuth 凭证」。');
  } else if (oauthMode !== 'shared' && existingAcc?.client_id) {
    oauthClientId = existingAcc.client_id;
    oauthClientSecret = existingAcc.client_secret || '';
    if (!oauthQuotaProjectId && existingAcc.quota_project_id) {
      oauthQuotaProjectId = existingAcc.quota_project_id;
    }
    saveCustomOAuth = true;
  } else {
    oauthClientId = cfg.client_id;
    oauthClientSecret = cfg.client_secret;
    if (oauthMode === 'shared' && existingAcc?.client_id) {
      clearCustomOAuth = true;
    }
  }

  if (!oauthClientId) {
    throw new Error('请先导入 client_secret.json（或填写 Client ID / Client Secret）。');
  }

  const loginHint = typeof options.login_hint === 'string'
    ? options.login_hint.trim()
    : (existingAcc?.email || '');
  const customLabel = typeof options.label === 'string' ? options.label.trim() : '';
  const openBrowser = options.open_browser !== false;

  stopPendingOAuthServer();
  authState.status = 'pending';
  authState.error = '';

  const state = base64Url(crypto.randomBytes(20));
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());

  return await new Promise((resolve, reject) => {
    let boundRedirectUri = '';
    let callbackResultPromise = null;

    const sendHtml = (res, statusCode, html) => {
      if (res.writableEnded) return;
      res.writeHead(statusCode, {
        'Content-Type': 'text/html; charset=utf-8',
        Connection: 'close',
      });
      res.end(html);
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/callback') {
          if (!res.writableEnded) {
            res.writeHead(404, { Connection: 'close' });
            res.end('Not Found');
          }
          return;
        }

        // 幂等复用：防止浏览器重复请求/预取或 keep-alive 重试重复消费一次性 code 或访问已关闭端口
        if (callbackResultPromise) {
          const cached = await callbackResultPromise;
          sendHtml(res, cached.status, cached.html);
          return;
        }

        const errParam = reqUrl.searchParams.get('error');
        const retState = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');

        if (errParam) {
          authState.status = 'error';
          authState.error = `Google 拒绝授权: ${errParam}`;
          sendHtml(
            res,
            400,
            '<body style="background:#000;color:#f87171;font-family:sans-serif;padding:32px;text-align:center">' +
              '<h2>授权已取消</h2><p style="color:#8b8b94">可关闭此页面并返回 Antigravity。</p></body>'
          );
          stopPendingOAuthServer(server);
          notifyStateChanged();
          return;
        }

        if (!code || retState !== state) {
          authState.status = 'error';
          authState.error = 'OAuth 回调校验失败（state 不匹配）';
          sendHtml(
            res,
            400,
            '<body style="background:#000;color:#f87171;font-family:sans-serif;padding:32px;text-align:center">' +
              '<h2>回调校验失败</h2><p style="color:#8b8b94">请关闭页面后重新发起登录。</p></body>'
          );
          stopPendingOAuthServer(server);
          notifyStateChanged();
          return;
        }

        const liveAddr = server.address();
        const redirectUri =
          boundRedirectUri ||
          (liveAddr && typeof liveAddr === 'object' && liveAddr.port
            ? `http://127.0.0.1:${liveAddr.port}/callback`
            : '') ||
          (req.headers.host ? `http://${req.headers.host}/callback` : '');

        callbackResultPromise = (async () => {
          try {
            if (!redirectUri) {
              throw new Error('本地 OAuth 回调地址不可用，请关闭页面后重新发起登录。');
            }

            const form = new URLSearchParams({
              code,
              client_id: oauthClientId,
              redirect_uri: redirectUri,
              grant_type: 'authorization_code',
              code_verifier: codeVerifier,
            });
            if (oauthClientSecret) {
              form.set('client_secret', oauthClientSecret);
            }

            const tokenRes = await proxyFetch(OAUTH_TOKEN_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: form.toString(),
            });
            const tokenJson = await tokenRes.json();

            if (!tokenRes.ok || !tokenJson.access_token) {
              throw new Error(tokenJson.error_description || tokenJson.error || '换取访问令牌失败');
            }

            const grantedScope = String(tokenJson.scope || '').trim();
            const grantedList = grantedScope ? grantedScope.split(/\s+/) : [];
            if (grantedList.length > 0 && !grantedList.includes('https://www.googleapis.com/auth/colaboratory')) {
              throw new Error(
                '未授予 Colab API 权限范围（auth/colaboratory）。请先在 Google Cloud「数据访问 (Scopes)」中添加 https://www.googleapis.com/auth/colaboratory，重新登录并在网页授权页勾选 Colaboratory 权限复选框。'
              );
            }

            // 若全局尚未配置默认 OAuth 凭证，首次通过独立 JSON 授权成功后同步写入默认配置，方便后续复用
            if (saveCustomOAuth && !cfg.client_id) {
              saveConfig({
                client_id: oauthClientId,
                client_secret: oauthClientSecret,
                ...(oauthQuotaProjectId && !cfg.quota_project_id ? { quota_project_id: oauthQuotaProjectId } : {}),
              });
            }

            const email = (await fetchGoogleUserEmail(tokenJson.access_token, tokenJson.id_token)) || loginHint.toLowerCase();
            const accountId = email || `account-${Date.now()}`;
            const accPayload = {
              id: accountId,
              email,
              ...(customLabel ? { label: customLabel } : {}),
              access_token: tokenJson.access_token,
              refresh_token: tokenJson.refresh_token || '',
              token_type: tokenJson.token_type || 'Bearer',
              scope: grantedScope || OAUTH_SCOPE,
              expiry_date: Date.now() + Number(tokenJson.expires_in || 3600) * 1000 - 60_000,
            };
            if (saveCustomOAuth) {
              accPayload.client_id = oauthClientId;
              accPayload.client_secret = oauthClientSecret;
              if (oauthQuotaProjectId) accPayload.quota_project_id = oauthQuotaProjectId;
            } else if (clearCustomOAuth) {
              accPayload.client_id = '';
              accPayload.client_secret = '';
              if (options.quota_project_id !== undefined) accPayload.quota_project_id = oauthQuotaProjectId;
            } else if (oauthQuotaProjectId) {
              accPayload.quota_project_id = oauthQuotaProjectId;
            }

            const savedAcc = upsertAccount(accPayload, { setActive: true });
            const rt = getAccountRuntime(savedAcc.id);
            rt.lastPermOrAuthError = false;

            authState.status = 'idle';
            authState.error = '';
            authState.authUrl = '';

            logSidecar('info', 'oauth', `account authorized: ${savedAcc.label} (${savedAcc.email || savedAcc.id})`);
            notifyStateChanged();
            getOverviewPayload({ manual: true, accountId: savedAcc.id }).catch(() => {});

            return {
              status: 200,
              html:
                '<body style="background:#000;color:#f4f4f6;font-family:sans-serif;padding:40px;text-align:center">' +
                '<h2 style="color:#34d399;margin-bottom:8px">Google Colab 授权成功</h2>' +
                `<p style="color:#d4d4d8;margin-bottom:6px">${escapeHtml(email || savedAcc.label)}</p>` +
                '<p style="color:#8b8b94">现在可以关闭此标签页，返回 Antigravity 插件面板。</p></body>',
            };
          } catch (e) {
            authState.status = 'error';
            authState.error = String(e?.message || e);
            logSidecar('error', 'oauth', `authorization callback failed: ${authState.error}`);
            notifyStateChanged();
            return {
              status: 500,
              html: `<body style="background:#000;color:#f87171;font-family:sans-serif;padding:32px">授权失败: ${escapeHtml(authState.error)}</body>`,
            };
          }
        })();

        const result = await callbackResultPromise;
        sendHtml(res, result.status, result.html);
        setTimeout(() => stopPendingOAuthServer(server), 400).unref();
      } catch (e) {
        authState.status = 'error';
        authState.error = String(e?.message || e);
        logSidecar('error', 'oauth', `callback server error: ${authState.error}`);
        sendHtml(
          res,
          500,
          `<body style="background:#000;color:#f87171;font-family:sans-serif;padding:32px">授权失败: ${escapeHtml(authState.error)}</body>`
        );
        stopPendingOAuthServer(server);
        notifyStateChanged();
      }
    });

    server.on('error', (err) => {
      authState.status = 'error';
      authState.error = err.message;
      reject(err);
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object' || !addr.port) {
        const msg = '本地 OAuth 回调端口监听失败，请重试。';
        authState.status = 'error';
        authState.error = msg;
        stopPendingOAuthServer(server);
        reject(new Error(msg));
        return;
      }
      boundRedirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const params = new URLSearchParams({
        client_id: oauthClientId,
        redirect_uri: boundRedirectUri,
        response_type: 'code',
        scope: OAUTH_SCOPE,
        access_type: 'offline',
        prompt: 'select_account consent',
        include_granted_scopes: 'true',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      if (loginHint) {
        params.set('login_hint', loginHint);
      }
      const authUrl = `${OAUTH_AUTH_URL}?${params.toString()}`;
      authState.server = server;
      authState.authUrl = authUrl;
      if (openBrowser) {
        openExternalUrl(authUrl);
      }

      setTimeout(() => {
        if (authState.server === server) {
          stopPendingOAuthServer(server);
          if (authState.status === 'pending') {
            authState.status = 'idle';
            authState.authUrl = '';
            notifyStateChanged();
          }
        }
      }, 5 * 60_000).unref();

      resolve({ authUrl });
    });
  });
}

const accountRuntimeMap = new Map();

function getAccountRuntime(accountId) {
  const key = String(accountId || '').trim().toLowerCase() || 'default';
  let rt = accountRuntimeMap.get(key);
  if (!rt) {
    rt = {
      refreshInFlight: null,
      lastForcedRefreshAt: 0,
      lastPermOrAuthError: false,
      lastCcuInfo: null,
      lastOverviewSnapshot: null,
      runtimeMetricsCache: new Map(),
      lastSummary: null,
    };
    accountRuntimeMap.set(key, rt);
  }
  return rt;
}

async function getValidAccessToken(accountHintOrOpts = null, maybeOpts = {}) {
  let accountHint = accountHintOrOpts;
  let opts = maybeOpts;
  if (accountHintOrOpts && typeof accountHintOrOpts === 'object') {
    opts = accountHintOrOpts;
    accountHint = opts.accountId || opts.account || null;
  }
  const { forceRefresh = false, minRefreshGapMs = 10_000 } = opts || {};

  const token = resolveAccount(accountHint);
  if (!token || !token.access_token) return null;

  const rt = getAccountRuntime(token.id);
  const notExpired = Boolean(token.expiry_date && Date.now() < token.expiry_date);
  if (!forceRefresh && notExpired) {
    return token.access_token;
  }

  if (forceRefresh && notExpired && Date.now() - rt.lastForcedRefreshAt < minRefreshGapMs) {
    return token.access_token;
  }

  if (!token.refresh_token) {
    return notExpired ? token.access_token : null;
  }

  if (!rt.refreshInFlight) {
    rt.refreshInFlight = (async () => {
      const latest = resolveAccount(token.id);
      if (!latest || !latest.refresh_token) return latest?.access_token || null;
      if (forceRefresh) rt.lastForcedRefreshAt = Date.now();

      const oauthCfg = getAccountOAuthConfig(latest, loadConfig());
      if (!oauthCfg.client_id) {
        return notExpired ? latest.access_token : null;
      }
      const form = new URLSearchParams({
        client_id: oauthCfg.client_id,
        refresh_token: latest.refresh_token,
        grant_type: 'refresh_token',
      });
      if (oauthCfg.client_secret) {
        form.set('client_secret', oauthCfg.client_secret);
      }

      try {
        const res = await proxyFetch(OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          signal: AbortSignal.timeout(10_000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.access_token) {
          if (data.error === 'invalid_grant' || data.error === 'unauthorized_client') {
            clearAccountTokens(latest.id);
            rt.lastPermOrAuthError = true;
            return null;
          }
          return notExpired ? latest.access_token : null;
        }

        const updated = upsertAccount(
          {
            ...latest,
            access_token: data.access_token,
            refresh_token: data.refresh_token || latest.refresh_token,
            scope: data.scope || latest.scope || '',
            expiry_date: Date.now() + Number(data.expires_in || 3600) * 1000 - 60_000,
          },
          { setActive: false }
        );
        return updated?.access_token || data.access_token;
      } catch {
        return notExpired ? latest.access_token : null;
      }
    })().finally(() => {
      rt.refreshInFlight = null;
    });
  }

  return await rt.refreshInFlight;
}

// ==================== Colab REST API 客户端 ====================

async function colabRequest(method, apiPath, body = null, { allowRefreshRetry = true, accountId = null } = {}) {
  const acc = resolveAccount(accountId);
  if (!acc) {
    const err = new Error('尚未登录或凭证已过期，请先完成 Google OAuth 登录。');
    err.status = 401;
    throw err;
  }
  const accessToken = await getValidAccessToken(acc.id);
  if (!accessToken) {
    const err = new Error(`账号 ${acc.label || acc.email} 尚未登录或凭证已过期，请重新授权。`);
    err.status = 401;
    throw err;
  }

  const cfg = loadConfig();
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };
  const projId = acc.quota_project_id || cfg.quota_project_id;
  if (projId) {
    headers['X-Goog-User-Project'] = projId;
  }

  const res = await proxyFetch(`${COLAB_API_BASE}${apiPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if ((res.status === 401 || res.status === 403) && allowRefreshRetry) {
    const refreshedToken = await getValidAccessToken(acc.id, { forceRefresh: true, minRefreshGapMs: 4000 });
    if (refreshedToken && refreshedToken !== accessToken) {
      return await colabRequest(method, apiPath, body, { allowRefreshRetry: false, accountId: acc.id });
    }
  }

  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    const apiErr = json.error || {};
    const msg = apiErr.message || text || `HTTP ${res.status}`;
    const codeStr = apiErr.status || String(res.status);
    const err = new Error(`[${codeStr}] ${msg}`);
    err.status = res.status;
    throw err;
  }

  return json;
}

function normalizeSpec(item) {
  const inner = item.key || item.spec || item.runtimeSpec || item;
  return {
    variant: inner.variant || item.variant || 'DEFAULT',
    accelerator: inner.accelerator || item.accelerator || 'NONE',
    shape: inner.shape || item.shape || 'STANDARD',
    eligible: item.eligible !== undefined ? Boolean(item.eligible) : true,
  };
}

function formatShapeShort(shape) {
  const raw = String(shape || 'STANDARD').replace(/^SHAPE_/, '');
  return raw === 'HIGHMEM' ? '高内存' : raw === 'STANDARD' ? '标准' : raw;
}

let syncVersion = 1;
let syncBroadcastTimer = null;
const initialConfig = loadConfig();
let keepAliveEnabled = initialConfig.keep_alive_enabled;
let uiPrefs = {
  selected_spec_key: initialConfig.selected_spec_key || '',
  interval_sec: initialConfig.interval_sec || 30,
};
const KEEPALIVE_INTERVAL_MS = 4 * 60_000;
const keepAliveStats = {
  interval_ms: KEEPALIVE_INTERVAL_MS,
  runs: 0,
  last_run_at: '',
  last_ok_at: '',
  last_error: '',
  active_runtimes: 0,
};

async function fetchCcuInfo({ allowRefreshRetry = true, accountId = null } = {}) {
  const acc = resolveAccount(accountId);
  const rt = acc ? getAccountRuntime(acc.id) : null;
  const hasBalanceScope = String(acc?.scope || '').includes('userinfo.email');
  const accessToken = acc ? await getValidAccessToken(acc.id) : null;
  if (!acc || !accessToken) {
    return { ok: false, needs_reauth: true, has_scope: hasBalanceScope, error: '未登录' };
  }

  try {
    const res = await proxyFetch(COLAB_CCU_INFO_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'X-Colab-Client-Agent': 'colab-cli',
        'X-Colab-Tunnel': 'Google',
      },
      signal: AbortSignal.timeout(8000),
    });

    if ((res.status === 401 || res.status === 403) && allowRefreshRetry) {
      const refreshedToken = await getValidAccessToken(acc.id, { forceRefresh: true, minRefreshGapMs: 4000 });
      if (refreshedToken && refreshedToken !== accessToken) {
        return await fetchCcuInfo({ allowRefreshRetry: false, accountId: acc.id });
      }
    }

    const rawText = await res.text();
    if (!res.ok) {
      const needsReauth = res.status === 401 || res.status === 403 || !hasBalanceScope;
      return {
        ok: false,
        needs_reauth: needsReauth,
        has_scope: hasBalanceScope,
        status: res.status,
        error: hasBalanceScope ? `HTTP ${res.status}` : '当前授权缺少 userinfo.email 权限',
      };
    }

    const cleanText = rawText.replace(/^\)\]\}'\s*/, '');
    const json = JSON.parse(cleanText);
    const balanceRaw = json.currentBalance ?? json.paidComputeUnitsBalance ?? json.paidBalance;
    const balance = Number.isFinite(Number(balanceRaw)) ? Number(balanceRaw) : null;
    const hourlyRateRaw = json.consumptionRateHourly;
    const hourlyRate = Number.isFinite(Number(hourlyRateRaw)) ? Number(hourlyRateRaw) : null;
    const assignmentsCount = Number.isFinite(Number(json.assignmentsCount))
      ? Number(json.assignmentsCount)
      : null;

    const info = {
      ok: true,
      has_scope: true,
      needs_reauth: false,
      balance,
      hourly_rate: hourlyRate,
      assignments_count: assignmentsCount,
      fetched_at: new Date().toISOString(),
    };
    if (rt) rt.lastCcuInfo = info;
    return info;
  } catch (err) {
    if (rt?.lastCcuInfo && hasBalanceScope) {
      return { ...rt.lastCcuInfo, stale: true };
    }
    return {
      ok: false,
      needs_reauth: !hasBalanceScope,
      has_scope: hasBalanceScope,
      error: err.message || String(err),
    };
  }
}

async function touchKernelViaWebSocket(baseUrl, proxyToken, kernel) {
  if (!kernel?.id) return { ok: false, mode: 'unsupported' };
  const wsBase = baseUrl.replace(/^http/i, 'ws');
  const sessionId = crypto.randomUUID();
  const wsUrl = `${wsBase}/api/kernels/${encodeURIComponent(kernel.id)}/channels?session_id=${encodeURIComponent(sessionId)}`;
  const isIdle = kernel.execution_state === 'idle';
  const mode = isIdle ? 'execute_silent' : 'kernel_info';

  let socket = null;
  try {
    socket = await openColabWebSocket(wsUrl, {
      headers: {
        'X-Colab-Runtime-Proxy-Token': proxyToken,
      },
      timeoutMs: 5000,
      getConfig: loadConfig,
    });
  } catch (err) {
    return { ok: false, mode, error: err?.message || 'ws_init_failed' };
  }

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, mode, error: 'ws_timeout' }), 5000);

    const msgId = crypto.randomUUID();
    socket.addEventListener('open', () => {
      try {
        const msg = isIdle
          ? {
              header: {
                msg_id: msgId,
                session: sessionId,
                username: 'agy-colab-panel',
                date: new Date().toISOString(),
                msg_type: 'execute_request',
                version: '5.3',
              },
              parent_header: {},
              metadata: {},
              content: {
                code: '_agy_keepalive = 1',
                silent: true,
                store_history: false,
                user_expressions: {},
                allow_stdin: false,
                stop_on_error: false,
              },
              channel: 'shell',
            }
          : {
              header: {
                msg_id: msgId,
                session: sessionId,
                username: 'agy-colab-panel',
                date: new Date().toISOString(),
                msg_type: 'kernel_info_request',
                version: '5.3',
              },
              parent_header: {},
              metadata: {},
              content: {},
              channel: 'shell',
            };
        socket.send(JSON.stringify(msg));
      } catch (err) {
        finish({ ok: false, mode, error: err?.message || 'ws_send_failed' });
      }
    });

    socket.addEventListener('message', (event) => {
      try {
        const payload = JSON.parse(String(event.data || '{}'));
        if (payload?.parent_header?.msg_id === msgId && (payload.msg_type === 'execute_reply' || payload.msg_type === 'kernel_info_reply')) {
          finish({ ok: true, mode, status: payload?.content?.status || 'ok' });
        }
      } catch {}
    });

    socket.addEventListener('error', () => finish({ ok: false, mode, error: 'ws_error' }));
    socket.addEventListener('close', () => finish({ ok: false, mode, error: 'ws_closed' }));
  });
}

async function pingRuntimeKeepAlive(conn, runtimeName = '') {
  if (!conn?.url || !conn?.token) return null;
  const base = String(conn.url).replace(/\/$/, '');
  const headers = {
    'X-Colab-Runtime-Proxy-Token': conn.token,
    'Content-Type': 'application/json',
  };
  let wsResult = null;
  let kernelCount = 0;
  try {
    // 1. 获取现有 kernels，若无内核则自动启动一个保活 python3 内核
    let kernels = [];
    const kRes = await proxyFetch(`${base}/api/kernels`, {
      headers,
      signal: AbortSignal.timeout(7000),
    });
    if (kRes.ok) {
      kernels = await kRes.json().catch(() => []);
      if (!Array.isArray(kernels)) kernels = [];
      if (kernels.length === 0) {
        const created = await proxyFetch(`${base}/api/kernels`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'python3' }),
          signal: AbortSignal.timeout(8000),
        }).catch(() => null);
        if (created?.ok) {
          const k = await created.json().catch(() => null);
          if (k?.id) kernels = [k];
        }
      }
    }
    kernelCount = kernels.length;

    // 2. 触发代理层 HTTP 活跃请求（resources + sessions）
    await Promise.allSettled([
      proxyFetch(`${base}/api/colab/resources`, { headers, signal: AbortSignal.timeout(7000) }),
      proxyFetch(`${base}/api/sessions`, { headers, signal: AbortSignal.timeout(7000) }),
    ]);

    // 3. 通过 Kernel WebSocket 发送轻量心跳（优先选 idle 内核静默执行，busy 内核仅发 kernel_info 不干扰训练）
    const targetKernel = kernels.find((k) => k?.execution_state === 'idle') || kernels[0];
    if (targetKernel?.id) {
      wsResult = await touchKernelViaWebSocket(base, conn.token, targetKernel);
    }

    const stRes = await proxyFetch(`${base}/api/status`, {
      headers,
      signal: AbortSignal.timeout(7000),
    });
    const statusJson = stRes.ok ? await stRes.json().catch(() => null) : null;
    logSidecar(
      'info',
      'keepalive',
      `runtime=${runtimeName || base} kernels=${kernelCount} ws=${wsResult ? `${wsResult.mode}:${wsResult.ok ? 'ok' : wsResult.error}` : 'none'} last_activity=${statusJson?.last_activity || 'n/a'}`
    );
    return statusJson;
  } catch (err) {
    logSidecar('warn', 'keepalive', `runtime=${runtimeName || base} failed: ${err?.message || err}`);
  }
  return null;
}

async function enrichRuntimesWithStatus(runtimes = [], { triggerKeepAlive = false, accountId = null } = {}) {
  const acc = resolveAccount(accountId);
  const metricsCache = getAccountRuntime(acc?.id).runtimeMetricsCache;
  return await Promise.all(
    runtimes.map(async (rt) => {
      const key = rt?.name || '';
      const cached = metricsCache.get(key) || {};
      const conn = rt?.connectionInfo || {};
      let jupyterStatus = null;
      let resources = null;
      if (conn.url && conn.token) {
        const base = String(conn.url).replace(/\/$/, '');
        const headers = { 'X-Colab-Runtime-Proxy-Token': conn.token };
        const [stRes, resRes] = await Promise.allSettled([
          proxyFetch(`${base}/api/status`, { headers, signal: AbortSignal.timeout(8000) }),
          proxyFetch(`${base}/api/colab/resources`, { headers, signal: AbortSignal.timeout(8000) }),
        ]);
        if (stRes.status === 'fulfilled' && stRes.value.ok) {
          jupyterStatus = await stRes.value.json().catch(() => null);
        }
        if (resRes.status === 'fulfilled' && resRes.value.ok) {
          try {
            const rawText = await resRes.value.text();
            const cleanText = rawText.replace(/^\)\]\}'\s*/, '');
            resources = JSON.parse(cleanText);
          } catch {}
        }

        // 如果开启了自动保活且当前无活跃内核或空闲超过 4 分钟，主动触发一次保活续期
        const curStatus = jupyterStatus || cached.jupyterStatus;
        const lastActMs = curStatus?.last_activity ? new Date(curStatus.last_activity).getTime() : 0;
        const idleMs = lastActMs ? Date.now() - lastActMs : 0;
        if (triggerKeepAlive || (keepAliveEnabled && (!curStatus || curStatus.kernels === 0 || idleMs > 4 * 60000))) {
          const refreshedStatus = await pingRuntimeKeepAlive(conn, key);
          if (refreshedStatus) jupyterStatus = refreshedStatus;
        }
      }

      const finalStatus = jupyterStatus || cached.jupyterStatus || null;
      const finalResources = resources || cached.resources || null;
      if (key && (finalStatus || finalResources)) {
        metricsCache.set(key, {
          jupyterStatus: finalStatus,
          resources: finalResources,
          updatedAt: Date.now(),
        });
      }

      return {
        ...rt,
        ...(finalStatus ? { jupyterStatus: finalStatus } : {}),
        ...(finalResources ? { resources: finalResources } : {}),
        keepAliveEnabled,
      };
    })
  );
}

// ==================== 后台排队抢算力调度器 ====================

const queueState = {
  running: false,
  runId: 0,
  account_id: '',
  account_label: '',
  target: null,
  interval: 30,
  attempts: 0,
  status_text: '空闲',
  last_error: '',
  acquired_runtime: null,
  logs: [],
};

function pushLog(message, level = 'info') {
  const time = new Date().toTimeString().slice(0, 8);
  queueState.logs.unshift({ time, level, message });
  if (queueState.logs.length > 40) queueState.logs.length = 40;
  logSidecar(level, 'queue', message);
  notifyStateChanged();
}

function normalizeAcceleratorInput(raw) {
  const s = String(raw || 'NONE')
    .trim()
    .toUpperCase()
    .replace(/^ACCELERATOR_/, '')
    .replace(/^NVIDIA_/, '');
  if (!s || s === 'CPU' || s === 'NONE') return 'NONE';
  if (s === 'TPU') return 'V5E1';
  return s;
}

function normalizeShapeInput(raw) {
  const s = String(raw || 'SHAPE_STANDARD').trim().toUpperCase().replace(/^SHAPE_/, '');
  if (s === 'HIGHMEM' || s === 'HIGH_MEM' || s === 'HIGH' || s === '高内存') return 'SHAPE_HIGHMEM';
  return 'SHAPE_STANDARD';
}

function normalizeVariantInput(raw, accelerator) {
  const s = String(raw || '').trim().toUpperCase();
  if (s && s !== 'DEFAULT') {
    if (s === 'GPU' || s === 'TPU' || s === 'CPU') return `VARIANT_${s}`;
    return s;
  }
  if (!accelerator || accelerator === 'NONE') return 'VARIANT_CPU';
  if (/^(TPU|V\d)/i.test(accelerator)) return 'VARIANT_TPU';
  return 'VARIANT_GPU';
}

function startBackgroundKeepAliveLoop() {
  let running = false;
  async function tick(reason = 'timer') {
    if (running || !keepAliveEnabled) return;
    running = true;
    keepAliveStats.runs += 1;
    keepAliveStats.last_run_at = new Date().toISOString();
    try {
      const store = loadAccountsStore();
      if (store.accounts.length === 0) {
        keepAliveStats.active_runtimes = 0;
        return;
      }
      let totalRuntimes = 0;
      const tickErrors = [];
      for (let i = 0; i < store.accounts.length; i++) {
        const acc = store.accounts[i];
        if (i > 0) await sleep(400);
        const token = await getValidAccessToken(acc.id);
        if (!token) continue;
        try {
          const rtRes = await colabRequest('GET', '/v1beta/runtimes', null, { accountId: acc.id });
          const runtimes = rtRes.runtimes || [];
          totalRuntimes += runtimes.length;
          let enriched = [];
          if (runtimes.length > 0) {
            logSidecar('info', 'keepalive', `background tick (${reason}) account=${acc.label} checking ${runtimes.length} runtime(s)`);
            enriched = await enrichRuntimesWithStatus(runtimes, { triggerKeepAlive: true, accountId: acc.id });
          }
          const rtState = getAccountRuntime(acc.id);
          if (rtState.lastOverviewSnapshot) {
            rtState.lastOverviewSnapshot = {
              ...rtState.lastOverviewSnapshot,
              runtimes: enriched,
              keep_alive_enabled: keepAliveEnabled,
              keep_alive_stats: keepAliveStats,
            };
          }
          if (rtState.lastSummary) {
            rtState.lastSummary = {
              ...rtState.lastSummary,
              runtimes: enriched,
            };
          }
        } catch (accErr) {
          tickErrors.push(`${acc.label}: ${accErr?.message || accErr}`);
        }
      }
      keepAliveStats.active_runtimes = totalRuntimes;
      if (tickErrors.length === 0) {
        keepAliveStats.last_ok_at = new Date().toISOString();
        keepAliveStats.last_error = '';
      } else {
        keepAliveStats.last_error = tickErrors.join(' | ');
        logSidecar('warn', 'keepalive', `background tick (${reason}) error: ${keepAliveStats.last_error}`);
      }
      notifyStateChanged();
    } catch (err) {
      keepAliveStats.last_error = err?.message || String(err);
      logSidecar('warn', 'keepalive', `background tick (${reason}) error: ${keepAliveStats.last_error}`);
      notifyStateChanged();
    } finally {
      running = false;
    }
  }

  const startupTimer = setTimeout(() => {
    tick('startup').catch(() => {});
  }, 25_000);
  const intervalTimer = setInterval(() => {
    tick('interval').catch(() => {});
  }, KEEPALIVE_INTERVAL_MS);

  logSidecar('info', 'keepalive', `background keep-alive loop started (enabled=${keepAliveEnabled}, interval=${KEEPALIVE_INTERVAL_MS / 1000}s)`);
  return () => {
    clearTimeout(startupTimer);
    clearInterval(intervalTimer);
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitOperation(opName, runId, accountId, timeoutMs = 180_000) {
  const opPath = opName.startsWith('/') ? `/v1${opName}` : `/v1/${opName}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!queueState.running || queueState.runId !== runId) {
      return { cancelled: true };
    }
    const op = await colabRequest('GET', opPath, null, { accountId });
    if (op.done) return op;
    await sleep(2500);
  }
  throw new Error('等待机房分配超时');
}

function buildOptimisticRuntime(acquired, fallbackSpec) {
  const raw = acquired && typeof acquired === 'object' ? acquired.runtime || acquired : {};
  const rawSpec = raw.runtimeSpec && typeof raw.runtimeSpec === 'object' ? raw.runtimeSpec : {};
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : `runtimes/initializing-${Date.now()}`;
  return {
    ...raw,
    name,
    runtimeSpec: {
      variant: rawSpec.variant || fallbackSpec?.variant || 'DEFAULT',
      accelerator: rawSpec.accelerator || fallbackSpec?.accelerator || 'NONE',
      shape: rawSpec.shape || fallbackSpec?.shape || 'STANDARD',
    },
    connectionInfo: raw.connectionInfo && typeof raw.connectionInfo === 'object' ? raw.connectionInfo : {},
    keepAliveEnabled,
  };
}

function upsertOptimisticRuntime(rt, accountId = null) {
  if (!rt?.name) return;
  const acc = resolveAccount(accountId);
  if (!acc) return;
  const accRt = getAccountRuntime(acc.id);
  if (!accRt.lastOverviewSnapshot) {
    accRt.lastOverviewSnapshot = {
      ok: true,
      account_id: acc.id,
      account_email: acc.email,
      account_label: acc.label,
      subscription: {},
      ccu_info: accRt.lastCcuInfo,
      runtimes: [rt],
      specs: [],
      errors: [],
      needs_reauth: false,
      perm_pending: false,
      fetched_at: new Date().toISOString(),
      keep_alive_enabled: keepAliveEnabled,
      keep_alive_stats: keepAliveStats,
      ui_prefs: uiPrefs,
    };
    return;
  }
  const existing = Array.isArray(accRt.lastOverviewSnapshot.runtimes) ? accRt.lastOverviewSnapshot.runtimes : [];
  const filtered = existing.filter((item) => item?.name !== rt.name && !String(item?.name || '').startsWith('runtimes/initializing-'));
  accRt.lastOverviewSnapshot = {
    ...accRt.lastOverviewSnapshot,
    runtimes: [rt, ...filtered],
  };
}

async function refreshAfterAcquire(optimisticRt, accountId = null) {
  const delays = [0, 3500, 6000];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await sleep(delays[i]);
    try {
      const ov = await getOverviewPayload({ manual: false, accountId });
      const list = Array.isArray(ov?.runtimes) ? ov.runtimes : [];
      const matched =
        list.find((r) => r?.name === optimisticRt.name) ||
        (list.length > 0 && String(optimisticRt.name).startsWith('runtimes/initializing-') ? list[0] : null);
      if (!matched && i < delays.length - 1) {
        // Google 列表接口偶发 1~2s 最终一致性延迟，先保底保留乐观实例并稍后重试
        upsertOptimisticRuntime(optimisticRt, accountId);
        notifyStateChanged();
        continue;
      }
      if (matched && (matched.resources || matched.jupyterStatus)) {
        return;
      }
    } catch {}
  }
}

async function runSniperLoop(spec, baseInterval, runId, accountId) {
  let currentInterval = baseInterval;
  const acc = resolveAccount(accountId);
  const accLabel = acc ? acc.label : '当前账号';
  const accelLabel = spec.accelerator === 'NONE' ? 'CPU' : spec.accelerator;
  const shapeLabel = formatShapeShort(spec.shape);
  pushLog(`[${accLabel}] 开始排队：${accelLabel} · ${shapeLabel}，间隔 ${baseInterval}s`);

  while (queueState.running && queueState.runId === runId) {
    queueState.attempts += 1;
    const attempt = queueState.attempts;
    queueState.status_text = `[${accLabel}] 第 ${attempt} 次尝试分配...`;
    notifyStateChanged();

    try {
      let op = await colabRequest(
        'POST',
        '/v1beta/runtimes',
        {
          runtimeSpec: {
            variant: spec.variant,
            accelerator: spec.accelerator,
            shape: spec.shape,
          },
        },
        { accountId }
      );

      if (op.name && !op.done) {
        queueState.status_text = `[${accLabel}] 第 ${attempt} 次：正在等待机房分配...`;
        notifyStateChanged();
        op = await waitOperation(op.name, runId, accountId);
        if (op.cancelled) return;
      }

      if (op.error) {
        const msg = op.error.message || '当前机房暂无空闲算力';
        queueState.last_error = msg;
        pushLog(`[${accLabel}] 第 ${attempt} 次未抢到：${msg}`, 'warn');
        currentInterval = baseInterval;
      } else {
        const acquired = op.response || op;
        const optimisticRt = buildOptimisticRuntime(acquired, spec);
        queueState.acquired_runtime = acquired;
        queueState.running = false;
        queueState.status_text = `[${accLabel}] 已成功抢到算力`;
        upsertOptimisticRuntime(optimisticRt, accountId);
        pushLog(`[${accLabel}] 第 ${attempt} 次成功分配：${accelLabel} (${shapeLabel})`, 'success');
        refreshAfterAcquire(optimisticRt, accountId).catch(() => {});
        return;
      }
    } catch (err) {
      const msg = String(err.message || err);
      queueState.last_error = msg;
      if (err.status === 401) {
        queueState.running = false;
        queueState.status_text = `[${accLabel}] 登录失效，已停止`;
        pushLog(`[${accLabel}] OAuth 凭证已失效，队列自动停止。`, 'error');
        return;
      }
      if (err.status === 429) {
        currentInterval = Math.min(currentInterval * 2, 180);
        pushLog(`[${accLabel}] 触发限流 (429)，退避至 ${currentInterval}s 后重试`, 'warn');
      } else {
        pushLog(`[${accLabel}] 第 ${attempt} 次失败：${msg}`, 'warn');
        currentInterval = baseInterval;
      }
    }

    for (let s = currentInterval; s > 0; s--) {
      if (!queueState.running || queueState.runId !== runId) return;
      queueState.status_text = `[${accLabel}] 等待下一次重试 (${s}s)`;
      notifyStateChanged();
      await sleep(1000);
    }
  }
}

// ==================== 共享状态、实时广播与业务处理器 ====================

function formatTierCode(sub = {}) {
  const raw = String(sub.tier || sub.subscriptionTier || sub.plan || '').toUpperCase();
  if (raw.includes('PRO_PLUS') || raw.includes('PRO+')) return 'PRO+';
  if (raw.includes('PRO')) return 'PRO';
  if (raw.includes('FREE')) return 'FREE';
  return raw || '';
}

function buildAccountsSummary(store = loadAccountsStore()) {
  const activeId = store.active_account_id;
  return store.accounts.map((acc) => {
    const rt = getAccountRuntime(acc.id);
    const snap = rt.lastOverviewSnapshot;
    const sum = rt.lastSummary;
    const ccu = sum?.ccu_info || snap?.ccu_info || rt.lastCcuInfo || null;
    const sub = sum?.subscription || snap?.subscription || {};
    const runtimes = sum?.runtimes ?? snap?.runtimes ?? [];
    const usable = hasUsableAccountToken(acc);
    const firstRtSpec = Array.isArray(runtimes) && runtimes.length > 0 ? runtimes[0]?.runtimeSpec || {} : null;
    const rawAccel = firstRtSpec ? String(firstRtSpec.accelerator || 'NONE').replace(/^ACCELERATOR_TYPE_/, '') : '';
    const primaryAccel = firstRtSpec ? (rawAccel && rawAccel !== 'NONE' ? rawAccel : 'CPU') : '';
    return {
      id: acc.id,
      email: acc.email,
      label: acc.label || deriveAccountLabel(acc.email),
      active: acc.id === activeId,
      authenticated: usable,
      has_balance_scope: String(acc.scope || '').includes('userinfo.email'),
      has_custom_oauth: Boolean(acc.client_id),
      client_id_preview: acc.client_id ? `${acc.client_id.slice(0, 14)}...` : '',
      quota_project_id: acc.quota_project_id || '',
      tier: formatTierCode(sub),
      subscription_tier: sub.subscriptionTier || sub.tier || sub.plan || '',
      balance: ccu?.ok && ccu.balance != null ? Number(ccu.balance) : null,
      hourly_rate: ccu?.ok && ccu.hourly_rate != null ? Number(ccu.hourly_rate) : null,
      assignments_count: ccu?.ok && ccu.assignments_count != null ? Number(ccu.assignments_count) : null,
      active_runtimes: Array.isArray(runtimes) ? runtimes.length : 0,
      primary_accel: primaryAccel,
      needs_reauth: Boolean(sum?.needs_reauth ?? snap?.needs_reauth ?? !usable),
      error: sum?.error || '',
      fetched_at: sum?.fetched_at || snap?.fetched_at || '',
    };
  });
}

function buildAllAccountsRuntimes(store = loadAccountsStore()) {
  const activeId = store.active_account_id;
  const ordered = [...store.accounts].sort((a, b) => {
    if (a.id === activeId) return -1;
    if (b.id === activeId) return 1;
    return 0;
  });
  const list = [];
  for (const acc of ordered) {
    const rt = getAccountRuntime(acc.id);
    const snap = rt.lastOverviewSnapshot;
    const sum = rt.lastSummary;
    const sub = sum?.subscription || snap?.subscription || {};
    const tierCode = formatTierCode(sub);
    const rts = Array.isArray(sum?.runtimes)
      ? sum.runtimes
      : Array.isArray(snap?.runtimes)
        ? snap.runtimes
        : [];
    const label = acc.label || deriveAccountLabel(acc.email);
    for (const item of rts) {
      if (!item || typeof item !== 'object') continue;
      list.push({
        ...item,
        account_id: acc.id,
        account_label: label,
        account_email: acc.email || '',
        account_active: acc.id === activeId,
        account_tier: tierCode,
      });
    }
  }
  return list;
}

function buildActiveAccountMeta(store = loadAccountsStore()) {
  const active = getActiveAccount(store);
  if (!active) return null;
  return {
    id: active.id,
    email: active.email,
    label: active.label || deriveAccountLabel(active.email),
  };
}

function buildSyncSnapshot() {
  const cfg = loadConfig();
  const store = loadAccountsStore();
  const active = getActiveAccount(store);
  const rt = active ? getAccountRuntime(active.id) : null;
  const hasUsableToken = hasUsableAccountToken(active);
  return {
    ok: true,
    version: syncVersion,
    authenticated: hasUsableToken,
    has_balance_scope: String(active?.scope || '').includes('userinfo.email'),
    has_client_id: Boolean(cfg.client_id),
    client_id_preview: cfg.client_id ? `${cfg.client_id.slice(0, 14)}...` : '',
    quota_project_id: cfg.quota_project_id,
    active_account: buildActiveAccountMeta(store),
    accounts: buildAccountsSummary(store),
    all_runtimes: buildAllAccountsRuntimes(store),
    login_state: authState.status,
    login_error: authState.error,
    auth_url: authState.status === 'pending' ? authState.authUrl : '',
    keep_alive_enabled: keepAliveEnabled,
    keep_alive_stats: keepAliveStats,
    overview: rt?.lastOverviewSnapshot || null,
    queue: queueState,
    ui_prefs: uiPrefs,
  };
}

function notifyStateChanged() {
  syncVersion += 1;
  if (syncBroadcastTimer) return;
  syncBroadcastTimer = setTimeout(() => {
    syncBroadcastTimer = null;
    try {
      stopNativeOverview?.broadcastSync?.(buildSyncSnapshot());
    } catch {}
  }, 60);
  syncBroadcastTimer.unref?.();
}

async function getStatusPayload() {
  const cfg = loadConfig();
  const store = loadAccountsStore();
  const active = getActiveAccount(store);
  const token = active ? await getValidAccessToken(active.id) : null;
  return {
    ok: true,
    authenticated: Boolean(token),
    has_balance_scope: String(active?.scope || '').includes('userinfo.email'),
    has_client_id: Boolean(cfg.client_id),
    client_id_preview: cfg.client_id ? `${cfg.client_id.slice(0, 14)}...` : '',
    quota_project_id: cfg.quota_project_id,
    active_account: buildActiveAccountMeta(store),
    accounts: buildAccountsSummary(store),
    all_runtimes: buildAllAccountsRuntimes(store),
    login_state: authState.status,
    login_error: authState.error,
    auth_url: authState.status === 'pending' ? authState.authUrl : '',
    keep_alive_enabled: keepAliveEnabled,
    keep_alive_stats: keepAliveStats,
    ui_prefs: uiPrefs,
    sync_version: syncVersion,
  };
}

async function fetchAccountSummaryOnly(acc) {
  if (!acc) return;
  const rt = getAccountRuntime(acc.id);
  const token = await getValidAccessToken(acc.id);
  if (!token) {
    rt.lastSummary = {
      subscription: {},
      ccu_info: { ok: false, needs_reauth: true, error: '未登录' },
      runtimes: [],
      needs_reauth: true,
      error: '尚未登录或凭证已过期',
      fetched_at: new Date().toISOString(),
    };
    return;
  }

  const [subRes, rtRes, ccuRes] = await Promise.allSettled([
    colabRequest('GET', '/v1beta/subscription', null, { accountId: acc.id }),
    colabRequest('GET', '/v1beta/runtimes', null, { accountId: acc.id }),
    fetchCcuInfo({ accountId: acc.id }),
  ]);

  const errors = [];
  const subscription = subRes.status === 'fulfilled' ? subRes.value : (errors.push(subRes.reason?.message || '订阅查询失败'), {});
  const rawRuntimes = rtRes.status === 'fulfilled' ? rtRes.value.runtimes || [] : (errors.push(rtRes.reason?.message || '实例查询失败'), []);
  const runtimes = rawRuntimes.length > 0
    ? await enrichRuntimesWithStatus(rawRuntimes, { accountId: acc.id })
    : [];
  const ccuInfo = ccuRes.status === 'fulfilled' ? ccuRes.value : { ok: false, error: ccuRes.reason?.message || '查询余额失败' };
  const needsReauth = errors.some((e) => /insufficient authentication scopes|401/i.test(e));

  rt.lastSummary = {
    subscription,
    ccu_info: ccuInfo,
    runtimes,
    needs_reauth: needsReauth,
    error: errors.join(' | '),
    fetched_at: new Date().toISOString(),
  };

  if (rt.lastOverviewSnapshot) {
    const prevMap = new Map(
      (Array.isArray(rt.lastOverviewSnapshot.runtimes) ? rt.lastOverviewSnapshot.runtimes : [])
        .filter((item) => item?.name)
        .map((item) => [item.name, item])
    );
    const mergedRuntimes = runtimes.map((item) => {
      const prevItem = prevMap.get(item?.name);
      const cached = item?.name ? rt.runtimeMetricsCache.get(item.name) : null;
      return {
        ...item,
        jupyterStatus: item.jupyterStatus || prevItem?.jupyterStatus || cached?.jupyterStatus || null,
        resources: item.resources || prevItem?.resources || cached?.resources || null,
      };
    });
    rt.lastOverviewSnapshot = {
      ...rt.lastOverviewSnapshot,
      subscription,
      ccu_info: ccuInfo,
      runtimes: mergedRuntimes,
      fetched_at: rt.lastSummary.fetched_at,
    };
  }
}

let summarySweepInFlight = null;

async function refreshOtherAccountSummaries(excludeId, { force = false } = {}) {
  if (summarySweepInFlight) return await summarySweepInFlight;
  summarySweepInFlight = (async () => {
    const store = loadAccountsStore();
    const others = store.accounts.filter((a) => a.id !== excludeId);
    for (let i = 0; i < others.length; i++) {
      const acc = others[i];
      const rt = getAccountRuntime(acc.id);
      const lastTs = rt.lastSummary?.fetched_at ? new Date(rt.lastSummary.fetched_at).getTime() : 0;
      const stale = !lastTs || Date.now() - lastTs > 45_000;
      if (!force && !stale) continue;
      if (i > 0) await sleep(250);
      await fetchAccountSummaryOnly(acc).catch(() => {});
    }
    notifyStateChanged();
  })().finally(() => {
    summarySweepInFlight = null;
  });
  return await summarySweepInFlight;
}

const overviewInFlight = new Map();

async function getOverviewPayload({ manual = false, accountId = null } = {}) {
  const store = loadAccountsStore();
  let acc = resolveAccount(accountId, store);
  if (!acc) {
    return {
      ok: true,
      account_id: '',
      account_email: '',
      account_label: '',
      active_account: null,
      accounts: [],
      all_runtimes: [],
      subscription: {},
      ccu_info: { ok: false, needs_reauth: true, has_scope: false, error: '未登录' },
      runtimes: [],
      specs: [],
      errors: ['尚未登录或凭证已过期，请先完成 Google OAuth 登录。'],
      needs_reauth: false,
      perm_pending: false,
      fetched_at: new Date().toISOString(),
      keep_alive_enabled: keepAliveEnabled,
      keep_alive_stats: keepAliveStats,
      ui_prefs: uiPrefs,
      sync_version: syncVersion,
    };
  }

  const inflightKey = acc.id;
  if (!manual && overviewInFlight.has(inflightKey)) {
    return await overviewInFlight.get(inflightKey);
  }

  const task = (async () => {
    let rt = getAccountRuntime(acc.id);
    if (rt.lastPermOrAuthError || manual) {
      await getValidAccessToken(acc.id, {
        forceRefresh: rt.lastPermOrAuthError,
        minRefreshGapMs: manual ? 1500 : 12_000,
      });
    }

    // 旧版单账号 token.json 迁移条目首次联网时自动补全真实邮箱并去重升级，避免后续重登产生幽灵 default 账号
    if (!acc.email) {
      const validTok = await getValidAccessToken(acc.id).catch(() => null);
      if (validTok) {
        const resolvedEmail = await fetchGoogleUserEmail(validTok).catch(() => '');
        if (resolvedEmail) {
          const upgraded = hydrateLegacyAccountEmail(acc.id, resolvedEmail);
          if (upgraded?.account) {
            if (upgraded.previousId && upgraded.previousId !== upgraded.account.id) {
              const oldRt = accountRuntimeMap.get(upgraded.previousId);
              if (oldRt && !accountRuntimeMap.has(upgraded.account.id)) {
                accountRuntimeMap.set(upgraded.account.id, oldRt);
              }
              accountRuntimeMap.delete(upgraded.previousId);
            }
            acc = upgraded.account;
            rt = getAccountRuntime(acc.id);
          }
        }
      }
    }

    const [subRes, rtRes, specRes, ccuRes] = await Promise.allSettled([
      colabRequest('GET', '/v1beta/subscription', null, { accountId: acc.id }),
      colabRequest('GET', '/v1beta/runtimes', null, { accountId: acc.id }),
      colabRequest('GET', '/v1beta/runtimespecs', null, { accountId: acc.id }),
      fetchCcuInfo({ accountId: acc.id }),
    ]);

    const errors = [];
    const rawReasons = [];
    const subscription =
      subRes.status === 'fulfilled'
        ? subRes.value
        : (rawReasons.push(subRes.reason), errors.push(`订阅: ${subRes.reason.message}`), {});
    const rawRuntimes =
      rtRes.status === 'fulfilled'
        ? rtRes.value.runtimes || []
        : (rawReasons.push(rtRes.reason), errors.push(`实例: ${rtRes.reason.message}`), []);
    const runtimes = await enrichRuntimesWithStatus(rawRuntimes, { accountId: acc.id });
    const specs =
      specRes.status === 'fulfilled'
        ? (specRes.value.runtimeSpecs || specRes.value.specs || []).map(normalizeSpec)
        : (rawReasons.push(specRes.reason), errors.push(`规格: ${specRes.reason.message}`), []);
    const ccuInfo =
      ccuRes.status === 'fulfilled'
        ? ccuRes.value
        : { ok: false, error: ccuRes.reason?.message || '查询余额失败' };

    const hasPermError =
      rawReasons.some((r) => r?.status === 401 || r?.status === 403) ||
      errors.some((e) => /PERMISSION_DENIED|UNAUTHENTICATED/i.test(e));
    rt.lastPermOrAuthError = hasPermError;

    const needsScopeReauth = errors.some((e) => /insufficient authentication scopes/i.test(e));
    const needsApiEnable = errors.some((e) => /has not been used in project|it is disabled/i.test(e));

    let finalErrors = errors;
    if (needsScopeReauth) {
      finalErrors = [
        '[PERMISSION_DENIED] 当前凭证缺少 Colab OAuth 权限范围 (auth/colaboratory)。若刚在 GCP「数据访问 (Scopes)」补加了范围，请直接点下方「重新授权」生效（并在网页勾选 Colaboratory 复选框）。',
      ];
    } else if (needsApiEnable) {
      finalErrors = [
        '[PERMISSION_DENIED] 当前 GCP 项目尚未启用 Colab API (colaboratory.googleapis.com)，或刚开启正在生效（约需 10~30 秒，面板会自动刷新重试，无需重新登录）。',
      ];
    }

    const fetchedAt = new Date().toISOString();
    const payload = {
      ok: true,
      account_id: acc.id,
      account_email: acc.email,
      account_label: acc.label || deriveAccountLabel(acc.email),
      subscription,
      ccu_info: ccuInfo,
      runtimes,
      specs,
      errors: finalErrors,
      needs_reauth: needsScopeReauth,
      perm_pending: hasPermError && !needsScopeReauth,
      fetched_at: fetchedAt,
      keep_alive_enabled: keepAliveEnabled,
      keep_alive_stats: keepAliveStats,
      ui_prefs: uiPrefs,
    };
    rt.lastOverviewSnapshot = payload;
    rt.lastSummary = {
      subscription,
      ccu_info: ccuInfo,
      runtimes,
      needs_reauth: needsScopeReauth,
      error: finalErrors.join(' | '),
      fetched_at: fetchedAt,
    };

    if (manual) {
      await refreshOtherAccountSummaries(acc.id, { force: true });
    } else {
      refreshOtherAccountSummaries(acc.id, { force: false }).catch(() => {});
    }

    const freshStore = loadAccountsStore();
    notifyStateChanged();
    return {
      ...payload,
      active_account: buildActiveAccountMeta(freshStore),
      accounts: buildAccountsSummary(freshStore),
      all_runtimes: buildAllAccountsRuntimes(freshStore),
      sync_version: syncVersion,
    };
  })().finally(() => {
    if (overviewInFlight.get(inflightKey) === task) {
      overviewInFlight.delete(inflightKey);
    }
  });

  overviewInFlight.set(inflightKey, task);
  return await task;
}

// ==================== 共享业务处理器（原生窗口 + 概览嵌入共用） ====================

const apiHandlers = {
  async sync(data = {}) {
    const since = Number(data?.since);
    if (Number.isInteger(since) && since === syncVersion) {
      return { ok: true, unchanged: true, version: syncVersion };
    }
    return buildSyncSnapshot();
  },
  async 'ui.prefs'(data = {}) {
    const patch = {};
    if (typeof data.selected_spec_key === 'string') {
      uiPrefs.selected_spec_key = data.selected_spec_key;
      patch.selected_spec_key = uiPrefs.selected_spec_key;
    }
    if (data.interval_sec !== undefined) {
      const iv = Math.max(15, Math.min(300, Math.round(Number(data.interval_sec) || 30)));
      uiPrefs.interval_sec = iv;
      patch.interval_sec = iv;
    }
    if (Object.keys(patch).length > 0) {
      saveConfig(patch);
      notifyStateChanged();
    }
    return { ok: true, ui_prefs: uiPrefs, sync_version: syncVersion };
  },
  async status() {
    return await getStatusPayload();
  },
  async 'config.save'(data = {}) {
    if (data.raw_secret_json && String(data.raw_secret_json).trim()) {
      let rawObj;
      try {
        rawObj = JSON.parse(String(data.raw_secret_json));
      } catch {
        return {
          ok: false,
          error: 'JSON 格式无效，请粘贴从 Google Cloud 下载的桌面端 client_secret.json 全文。',
        };
      }
      const parsed = parseClientSecretJson(rawObj);
      if (!parsed || !parsed.client_id) {
        return {
          ok: false,
          error: '无法识别该 JSON，请粘贴从 Google Cloud 下载的桌面端 client_secret.json 全文。',
        };
      }
      const next = saveConfig({
        client_id: parsed.client_id,
        client_secret: parsed.client_secret,
        quota_project_id: data.quota_project_id || parsed.quota_project_id,
      });
      notifyStateChanged();
      return { ok: true, quota_project_id: next.quota_project_id, has_client_id: true };
    }
    const next = saveConfig({
      client_id: data.client_id || undefined,
      client_secret: data.client_secret || undefined,
      quota_project_id: data.quota_project_id !== undefined ? data.quota_project_id : undefined,
    });
    notifyStateChanged();
    return { ok: true, quota_project_id: next.quota_project_id, has_client_id: Boolean(next.client_id) };
  },
  async 'auth.login'(data = {}) {
    try {
      const { authUrl } = await startOAuthFlow(data || {});
      notifyStateChanged();
      return { ok: true, status: 'pending', auth_url: authUrl };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  },
  async 'auth.cancel'() {
    stopPendingOAuthServer();
    authState.status = 'idle';
    authState.error = '';
    authState.authUrl = '';
    notifyStateChanged();
    return { ok: true };
  },
  async 'auth.logout'(data = {}) {
    const rawHint = data?.account_id || data?.account || null;
    const explicitHint = String(rawHint || '').trim();
    const { removed, store } = removeAccount(explicitHint || null);
    if (explicitHint && !removed) {
      return { ok: false, error: `未找到目标账号: ${explicitHint}` };
    }
    if (removed && queueState.running && queueState.account_id === removed.id) {
      queueState.running = false;
      queueState.runId += 1;
      queueState.status_text = `[${removed.label}] 账号已退出`;
    }
    if (store.accounts.length === 0) {
      stopPendingOAuthServer();
    }
    notifyStateChanged();
    return { ok: true, removed: removed ? removed.id : null, active_account: buildActiveAccountMeta(store), accounts: buildAccountsSummary(store) };
  },
  async 'accounts.list'(data = {}) {
    const store = loadAccountsStore();
    if (data?.refresh === true) {
      for (let i = 0; i < store.accounts.length; i++) {
        if (i > 0) await sleep(200);
        await fetchAccountSummaryOnly(store.accounts[i]).catch(() => {});
      }
      notifyStateChanged();
    }
    const fresh = loadAccountsStore();
    return { ok: true, active_account: buildActiveAccountMeta(fresh), accounts: buildAccountsSummary(fresh) };
  },
  async 'accounts.switch'(data = {}) {
    const hint = String(data?.account_id || data?.account || '').trim();
    if (!hint) {
      return { ok: false, error: '请指定目标账号' };
    }
    const switched = setActiveAccount(hint);
    if (!switched) {
      return { ok: false, error: `未找到目标账号: ${hint}` };
    }
    notifyStateChanged();
    if (data?.refresh !== false) {
      return await getOverviewPayload({ manual: Boolean(data?.manual), accountId: switched.id });
    }
    const store = loadAccountsStore();
    return {
      ok: true,
      active_account: buildActiveAccountMeta(store),
      accounts: buildAccountsSummary(store),
      sync_version: syncVersion,
    };
  },
  async 'accounts.remove'(data = {}) {
    return await apiHandlers['auth.logout'](data);
  },
  async 'accounts.label'(data = {}) {
    const hint = data?.account_id || data?.account || '';
    const newLabel = String(data?.label || '').trim();
    if (!newLabel) return { ok: false, error: '账号别名不能为空' };
    const store = loadAccountsStore();
    const target = resolveAccount(hint, store);
    if (!target) return { ok: false, error: `未找到目标账号: ${hint}` };
    upsertAccount({ ...target, label: newLabel }, { setActive: false });
    notifyStateChanged();
    const fresh = loadAccountsStore();
    return { ok: true, active_account: buildActiveAccountMeta(fresh), accounts: buildAccountsSummary(fresh) };
  },
  async overview(data = {}) {
    try {
      const hint = data?.account || data?.account_id || null;
      return await getOverviewPayload({ manual: Boolean(data?.manual), accountId: hint });
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  },
  async 'runtime.keepalive'(data = {}) {
    try {
      if (typeof data.enabled === 'boolean') {
        keepAliveEnabled = data.enabled;
        saveConfig({ keep_alive_enabled: keepAliveEnabled });
        logSidecar('info', 'keepalive', `keepAliveEnabled updated to ${keepAliveEnabled}`);
      }
      const hint = data?.account || data?.account_id || null;
      const store = loadAccountsStore();
      const targetList = hint
        ? [resolveAccount(hint, store)].filter(Boolean)
        : store.accounts;
      if (hint && targetList.length === 0) {
        return { ok: false, error: `未找到目标账号: ${hint}` };
      }
      if (data.trigger === false && !hint) {
        const activeAcc = getActiveAccount(store);
        const activeRuntimes = activeAcc ? (getAccountRuntime(activeAcc.id)?.lastOverviewSnapshot?.runtimes || []) : [];
        notifyStateChanged();
        return {
          ok: true,
          keep_alive_enabled: keepAliveEnabled,
          keep_alive_stats: keepAliveStats,
          runtimes: activeRuntimes,
          all_runtimes: buildAllAccountsRuntimes(store),
          accounts: buildAccountsSummary(store),
          sync_version: syncVersion,
        };
      }
      const shouldPing = data.trigger === true || (data.trigger !== false && keepAliveEnabled);
      const activeAcc = getActiveAccount(store);
      let activeRuntimes = [];
      let totalRuntimes = 0;
      for (const acc of targetList) {
        const tok = await getValidAccessToken(acc.id);
        if (!tok) continue;
        const rtRes = await colabRequest('GET', '/v1beta/runtimes', null, { accountId: acc.id }).catch(() => ({ runtimes: [] }));
        const enriched = await enrichRuntimesWithStatus(rtRes.runtimes || [], { triggerKeepAlive: shouldPing, accountId: acc.id });
        totalRuntimes += enriched.length;
        const accRt = getAccountRuntime(acc.id);
        if (accRt.lastOverviewSnapshot) {
          accRt.lastOverviewSnapshot = {
            ...accRt.lastOverviewSnapshot,
            runtimes: enriched,
            keep_alive_enabled: keepAliveEnabled,
            keep_alive_stats: keepAliveStats,
          };
        }
        if (accRt.lastSummary) {
          accRt.lastSummary = { ...accRt.lastSummary, runtimes: enriched };
        }
        if ((hint && targetList.length === 1) || acc.id === activeAcc?.id) {
          activeRuntimes = enriched;
        }
      }
      if (!hint) {
        keepAliveStats.active_runtimes = totalRuntimes;
      }
      notifyStateChanged();
      return {
        ok: true,
        keep_alive_enabled: keepAliveEnabled,
        keep_alive_stats: keepAliveStats,
        runtimes: activeRuntimes,
        all_runtimes: buildAllAccountsRuntimes(),
        accounts: buildAccountsSummary(),
        sync_version: syncVersion,
      };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  },
  async 'runtime.delete'(data = {}) {
    try {
      const raw = String(data.name || '').trim();
      if (!raw) return { ok: false, error: '缺少实例名称' };
      const hint = data?.account || data?.account_id || null;
      const acc = resolveAccount(hint);
      if (!acc) return { ok: false, error: hint ? `未找到目标账号: ${hint}` : '尚未登录 Google 账号' };
      const name = raw.startsWith('runtimes/') ? raw : `runtimes/${raw}`;
      await colabRequest('DELETE', `/v1beta/${name}`, null, { accountId: acc.id });
      logSidecar('info', 'runtime', `deleted runtime ${name} on account ${acc.label}`);
      const accRt = getAccountRuntime(acc.id);
      if (accRt.lastOverviewSnapshot && Array.isArray(accRt.lastOverviewSnapshot.runtimes)) {
        accRt.lastOverviewSnapshot = {
          ...accRt.lastOverviewSnapshot,
          runtimes: accRt.lastOverviewSnapshot.runtimes.filter((rt) => rt?.name !== name),
        };
      }
      if (accRt.lastSummary && Array.isArray(accRt.lastSummary.runtimes)) {
        accRt.lastSummary = {
          ...accRt.lastSummary,
          runtimes: accRt.lastSummary.runtimes.filter((rt) => rt?.name !== name),
        };
      }
      notifyStateChanged();
      return { ok: true, account: acc.email, deleted: name, sync_version: syncVersion };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  },
  async 'queue.start'(data = {}) {
    const hint = data?.account || data?.account_id || null;
    const acc = resolveAccount(hint);
    if (!acc) return { ok: false, error: hint ? `未找到目标账号: ${hint}` : '请先登录 Google 账号' };
    const token = await getValidAccessToken(acc.id);
    if (!token) return { ok: false, error: `账号 ${acc.label || acc.email} 尚未登录或凭证已过期` };
    const interval = Math.max(15, Math.min(300, Number(data.interval || 30)));
    const accelerator = normalizeAcceleratorInput(data.accelerator);
    const spec = {
      variant: normalizeVariantInput(data.variant, accelerator),
      accelerator,
      shape: normalizeShapeInput(data.shape),
    };
    uiPrefs.interval_sec = interval;
    if (data.selected_spec_key && typeof data.selected_spec_key === 'string') {
      uiPrefs.selected_spec_key = data.selected_spec_key;
    }
    saveConfig({ selected_spec_key: uiPrefs.selected_spec_key, interval_sec: uiPrefs.interval_sec });
    queueState.runId += 1;
    const runId = queueState.runId;
    queueState.running = true;
    queueState.account_id = acc.id;
    queueState.account_label = acc.label || deriveAccountLabel(acc.email);
    queueState.target = spec;
    queueState.interval = interval;
    queueState.attempts = 0;
    queueState.last_error = '';
    queueState.acquired_runtime = null;
    queueState.status_text = `[${queueState.account_label}] 准备排队...`;
    notifyStateChanged();
    runSniperLoop(spec, interval, runId, acc.id).catch((e) => {
      pushLog(`[${queueState.account_label}] 队列异常退出：${e.message}`, 'error');
      queueState.running = false;
      notifyStateChanged();
    });
    return { ok: true, queue: queueState, sync_version: syncVersion };
  },
  async 'queue.stop'() {
    if (queueState.running) {
      queueState.running = false;
      queueState.runId += 1;
      queueState.status_text = '已手动停止';
      pushLog('已手动停止排队。', 'info');
    }
    notifyStateChanged();
    return { ok: true, queue: queueState, sync_version: syncVersion };
  },
  async 'queue.status'() {
    return { ok: true, queue: queueState };
  },
  async 'proxy.status'() {
    const proxy = await inspectColabProxyState({ config: loadConfig() });
    return { ok: true, proxy };
  },
  async 'proxy.save'(data = {}) {
    const current = loadConfig();
    const external = detectExternalNoTunProxy();
    let nextUrl = current.proxy_url;
    if (data.proxy_url !== undefined) {
      const rawUrl = String(data.proxy_url || '').trim();
      if (rawUrl && current.proxy_url && rawUrl === maskProxyUrl(current.proxy_url)) {
        nextUrl = current.proxy_url;
      } else {
        if (!isValidProxyUrl(rawUrl)) {
          return {
            ok: false,
            error: '代理地址格式无效，请使用 http://、https:// 或 socks5:// 开头（如 http://127.0.0.1:7890）。',
          };
        }
        nextUrl = rawUrl ? normalizeProxyUrl(rawUrl) || '' : '';
      }
    }

    let nextBypass = current.proxy_bypass;
    if (data.proxy_bypass !== undefined) {
      const rawBypass = String(data.proxy_bypass || '').trim();
      if (rawBypass && !isValidProxyBypass(rawBypass)) {
        return { ok: false, error: '直连白名单（NO_PROXY）包含非法字符或超长。' };
      }
      nextBypass = normalizeProxyBypass(rawBypass) || DEFAULT_PROXY_BYPASS;
    }

    let nextEnabled = data.proxy_enabled !== undefined ? Boolean(data.proxy_enabled) : current.proxy_enabled;
    let backoffNotice = '';
    if (external.detected && nextEnabled) {
      // 智能退让：检测到外部（Powertools 或其他插件）已开启免 TUN，不重复开启本插件独立代理
      nextEnabled = false;
      const srcLabel = external.source === 'powertools' ? 'Agy Powertools' : '外部插件或环境变量';
      backoffNotice = `检测到 ${srcLabel} 已开启免 TUN（${external.displayUrl}），本插件已自动智能退让并复用该代理，不会重复开启。`;
    } else if (nextEnabled && !nextUrl) {
      return {
        ok: false,
        error: '启用独立代理前请先填写代理地址，或点击「自动检测」识别本机代理端口。',
      };
    }

    saveConfig({
      proxy_enabled: nextEnabled,
      proxy_url: nextUrl,
      proxy_bypass: nextBypass,
    });
    const proxy = await inspectColabProxyState({ config: loadConfig() });
    logSidecar(
      'info',
      'proxy',
      `config updated: mode=${proxy.effective_mode} backedOff=${proxy.backed_off} url=${proxy.effective_display_url || 'direct'}`
    );
    notifyStateChanged();
    return {
      ok: true,
      backed_off: proxy.backed_off,
      message: backoffNotice || (proxy.effective_mode === 'self' ? `已启用独立代理 (${proxy.effective_display_url})` : '代理设置已保存'),
      proxy,
    };
  },
  async 'proxy.detect'() {
    const detected = await detectLocalProxies({ verifyUrl: DEFAULT_VERIFY_URL, timeoutMs: 4500 });
    const proxy = await inspectColabProxyState({ config: loadConfig() });
    return {
      ok: true,
      candidates: detected.candidates || [],
      recommended: detected.recommended || null,
      proxy,
    };
  },
  async 'proxy.test'(data = {}) {
    const current = loadConfig();
    let testUrl = '';
    if (typeof data.proxy_url === 'string' && data.proxy_url.trim()) {
      const raw = data.proxy_url.trim();
      testUrl = current.proxy_url && raw === maskProxyUrl(current.proxy_url) ? current.proxy_url : raw;
    } else {
      const resolved = resolveEffectiveColabProxy({ config: current });
      testUrl = resolved.proxyUrl;
      if (!testUrl) {
        const state = await inspectColabProxyState({ config: current });
        testUrl = state.effective_display_url;
      }
    }
    if (!testUrl) {
      return { ok: false, error: '当前未填写代理地址且未检测到活动代理，请先填写或点击「自动检测」。' };
    }
    const res = await probeProxyConnectivity(testUrl, {
      targetHost: 'colaboratory.googleapis.com',
      targetPort: 443,
      timeoutMs: 4500,
    });
    return { ...res, target: 'colaboratory.googleapis.com:443' };
  },
  async dispatch(method, payload) {
    const fn = this[method];
    if (typeof fn !== 'function') throw new Error(`未知方法: ${method}`);
    return await fn.call(this, payload);
  },
};

// 可选：当用户开启概览嵌入且客户端暴露 DevToolsActivePort 时，同步挂载右侧「概览」面板底部
function loadOverviewPref() {
  const raw = readJsonSafe(OVERVIEW_PREF_PATH, null);
  return {
    enabled: raw?.enabled !== false,
    patchedBySelf: Array.isArray(raw?.patchedBySelf)
      ? raw.patchedBySelf.filter((p) => typeof p === 'string' && p.trim())
      : [],
  };
}

function saveOverviewPref(pref) {
  const dedupMap = new Map();
  for (const p of Array.isArray(pref.patchedBySelf) ? pref.patchedBySelf : []) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const key = process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    dedupMap.set(key, path.resolve(p));
  }
  const normalized = {
    enabled: Boolean(pref.enabled),
    patchedBySelf: [...dedupMap.values()],
  };
  writeJsonSafe(OVERVIEW_PREF_PATH, normalized);
  return normalized;
}

let overviewPref = loadOverviewPref();
let overviewEmbedEnabled = overviewPref.enabled;
let stopNativeOverview = null;
let shortcutInspectCache = { at: 0, value: null };
let shortcutInspectInFlight = null;
let overviewToggleInFlight = null;

function refreshShortcutInspectBackground() {
  if (shortcutInspectInFlight) return shortcutInspectInFlight;
  shortcutInspectInFlight = inspectOverviewShortcuts()
    .then((value) => {
      shortcutInspectCache = { at: Date.now(), value };
      return value;
    })
    .catch(() => shortcutInspectCache.value)
    .finally(() => {
      shortcutInspectInFlight = null;
    });
  return shortcutInspectInFlight;
}

function ensureOverviewState() {
  if (overviewEmbedEnabled && !stopNativeOverview) {
    stopNativeOverview = startNativeOverviewIntegration(apiHandlers);
  }
}

async function stopOverviewIfRunning() {
  if (!stopNativeOverview) return;
  const stopper = stopNativeOverview;
  stopNativeOverview = null;
  await stopper().catch(() => {});
}

async function getOverviewEmbedStatus({ forceInspect = false } = {}) {
  const now = Date.now();
  const stale = !shortcutInspectCache.value || now - shortcutInspectCache.at > 10 * 60_000;
  if (forceInspect) {
    await refreshShortcutInspectBackground();
  } else if (stale) {
    // 非阻塞后台探测快捷方式，避免打开侧边栏时被 PowerShell COM 阻塞 1~3 秒
    void refreshShortcutInspectBackground();
  }
  const sc = shortcutInspectCache.value || {
    ok: true,
    supported: process.platform === 'win32' || process.platform === 'linux',
    platform: process.platform,
    shortcutCount: overviewPref.patchedPaths?.length || 0,
    patchedCount: overviewPref.patchedPaths?.length || 0,
  };
  const health = stopNativeOverview?.getHealth
    ? stopNativeOverview.getHealth()
    : { portFound: fs.existsSync(getDevToolsPortFile()), attachedCount: 0 };
  const portFound = Boolean(health.portFound);
  const attachedCount = Number(health.attachedCount || 0);
  const shortcutPatched = Number(sc.patchedCount || 0) > 0;

  let mode = 'off';
  if (overviewEmbedEnabled && portFound) mode = 'active';
  else if (overviewEmbedEnabled && !portFound && shortcutPatched) mode = 'pending_restart';

  return {
    ok: true,
    enabled: overviewEmbedEnabled,
    mode,
    portFound,
    attachedCount,
    supported: Boolean(sc.supported),
    platform: sc.platform || process.platform,
    shortcutCount: Number(sc.shortcutCount || 0),
    patchedCount: Number(sc.patchedCount || 0),
    shortcutPatched,
    manualCommand: sc.manualCommand || '',
  };
}

ensureOverviewState();
const stopBackgroundKeepAlive = startBackgroundKeepAliveLoop();
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    stopBackgroundKeepAlive();
    await stopOverviewIfRunning();
    process.exit(0);
  });
}

// ==================== 原生 Sidecar 插件窗口路由 ====================

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'console.cloud.google.com',
  'myaccount.google.com',
  'developers.google.com',
  'colab.research.google.com',
]);

const updater = createPluginUpdater({ pluginRoot: PLUGIN_ROOT, dataDir: DATA_DIR, fetcher: proxyFetch });
const app = new SidecarApp();

app.page('/', () => fs.readFileSync(INDEX_HTML_PATH, 'utf8'));

app.api('/api/panel/status', async () => {
  const info = updater.getInfo();
  const embed = await getOverviewEmbedStatus();
  const auth = await getStatusPayload();
  const proxy = await inspectColabProxyState({ config: loadConfig() });
  return {
    ok: true,
    name: info.manifest.displayName,
    version: info.manifest.version,
    repository: info.manifest.repository,
    releasesUrl: info.releasesUrl,
    checkedAt: info.checkedAt,
    cachedUpdate: info.cachedResult,
    portFound: embed.portFound,
    attachedCount: embed.attachedCount,
    overviewEmbed: embed,
    proxy,
    mcpBridge: {
      ready: fs.existsSync(BRIDGE_PATH),
      serverName: 'agy-colab-panel-sniper',
      toolsCount: 8,
    },
    authenticated: Boolean(auth.authenticated),
  };
});

app.api('/api/overview-embed/status', async (data = {}) => {
  return await getOverviewEmbedStatus({ forceInspect: Boolean(data?.force) });
});

app.api('/api/overview-embed/toggle', async (data = {}) => {
  if (overviewToggleInFlight) return await overviewToggleInFlight;
  overviewToggleInFlight = (async () => {
    const nextEnabled = Boolean(data?.enabled);
    overviewEmbedEnabled = nextEnabled;

    let scRes;
    try {
      scRes = nextEnabled
        ? await setOverviewShortcutsEnabled(true)
        : await setOverviewShortcutsEnabled(false, { onlyPaths: overviewPref.patchedBySelf });
    } catch (err) {
      scRes = {
        ok: false,
        supported: true,
        shortcutCount: 0,
        patchedCount: 0,
        changedCount: 0,
        changedPaths: [],
        error: err?.message || String(err),
      };
    }

    if (nextEnabled) {
      overviewPref = saveOverviewPref({
        enabled: true,
        patchedBySelf: [...overviewPref.patchedBySelf, ...(scRes?.changedPaths || [])],
      });
      ensureOverviewState();
    } else {
      const cleanedKeys = new Set(
        (scRes?.changedPaths || []).map((p) =>
          process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)
        )
      );
      const remaining = overviewPref.patchedBySelf.filter((p) => {
        const key = process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
        return !cleanedKeys.has(key) && fs.existsSync(p);
      });
      overviewPref = saveOverviewPref({
        enabled: false,
        patchedBySelf: scRes?.ok === false ? overviewPref.patchedBySelf : remaining,
      });
      await stopOverviewIfRunning();
    }

    shortcutInspectCache = { at: 0, value: null };
    const status = await getOverviewEmbedStatus({ forceInspect: true });

    let message = '';
    if (nextEnabled) {
      if (scRes && scRes.ok === false && scRes.error) {
        message = scRes.error;
      } else if (status.portFound) {
        message =
          scRes.changedCount > 0
            ? `已开启概览嵌入，并为 ${scRes.changedCount} 个快捷方式写入启动参数。`
            : '已开启概览嵌入，右侧「概览」面板已自动挂载。';
      } else if (status.shortcutPatched) {
        message = `已为 ${status.patchedCount}/${status.shortcutCount} 个 Antigravity 快捷方式添加调试参数，重启客户端后右侧「概览」即生效。`;
      } else if (status.manualCommand) {
        message = `请使用命令启动客户端以启用概览嵌入：${status.manualCommand}`;
      } else {
        message = '未找到 Antigravity 快捷方式，请手动在快捷方式目标末尾添加 --remote-debugging-port=0 后重启客户端。';
      }
    } else {
      if (scRes && scRes.ok === false && scRes.error) {
        message = `已关闭概览嵌入（快捷方式清理失败：${scRes.error}）`;
      } else if (scRes.changedCount > 0) {
        message = `已关闭概览嵌入，并还原了本插件修改过的 ${scRes.changedCount} 个快捷方式。`;
      } else if (status.shortcutPatched) {
        message = '已关闭概览嵌入（快捷方式调试参数为外部配置，已保持原样未改动）。';
      } else {
        message = '已关闭概览嵌入，本插件窗口可继续独立使用。';
      }
    }

    return {
      ok: true,
      ...status,
      changedCount: Number(scRes?.changedCount || 0),
      message,
    };
  })().finally(() => {
    overviewToggleInFlight = null;
  });

  return await overviewToggleInFlight;
});

app.api('/api/sync', async (data = {}) => await apiHandlers.sync(data));
app.api('/api/ui/prefs', async (data = {}) => await apiHandlers['ui.prefs'](data));
app.api('/api/status', async () => await apiHandlers.status());
app.api('/api/config/save', async (data = {}) => await apiHandlers['config.save'](data));
app.api('/api/auth/login', async (data = {}) => await apiHandlers['auth.login'](data));
app.api('/api/auth/cancel', async () => await apiHandlers['auth.cancel']());
app.api('/api/auth/logout', async (data = {}) => await apiHandlers['auth.logout'](data));
app.api('/api/accounts/list', async () => await apiHandlers['accounts.list']());
app.api('/api/accounts/switch', async (data = {}) => await apiHandlers['accounts.switch'](data));
app.api('/api/accounts/remove', async (data = {}) => await apiHandlers['accounts.remove'](data));
app.api('/api/accounts/label', async (data = {}) => await apiHandlers['accounts.label'](data));
app.api('/api/overview', async (data = {}) => await apiHandlers.overview(data));
app.api('/api/runtime/keepalive', async (data = {}) => await apiHandlers['runtime.keepalive'](data));
app.api('/api/runtime/delete', async (data = {}) => await apiHandlers['runtime.delete'](data));
app.api('/api/queue/start', async (data = {}) => await apiHandlers['queue.start'](data));
app.api('/api/queue/stop', async () => await apiHandlers['queue.stop']());
app.api('/api/queue/status', async () => await apiHandlers['queue.status']());
app.api('/api/proxy/status', async () => await apiHandlers['proxy.status']());
app.api('/api/proxy/save', async (data = {}) => await apiHandlers['proxy.save'](data));
app.api('/api/proxy/detect', async () => await apiHandlers['proxy.detect']());
app.api('/api/proxy/test', async (data = {}) => await apiHandlers['proxy.test'](data));

app.api('/api/update/check', async (data = {}) => {
  return await updater.checkForUpdates({ manual: Boolean(data?.manual) });
});

app.api('/api/update/install', async () => {
  return await updater.installUpdate();
});

app.api('/api/open-url', async (data = {}) => {
  const raw = String(data?.url || '').trim();
  const { repoSlug } = updater.getInfo();
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') {
      return { ok: false, error: '仅允许打开 HTTPS 链接' };
    }
    const host = u.hostname.toLowerCase();
    const prefix = `/${repoSlug.owner}/${repoSlug.repo}`.toLowerCase();
    if (
      (host === 'github.com' && u.pathname.toLowerCase().startsWith(prefix)) ||
      ALLOWED_EXTERNAL_HOSTS.has(host)
    ) {
      openExternalUrl(u.toString());
      return { ok: true };
    }
  } catch {}
  return { ok: false, error: '仅允许打开插件官方 GitHub 或 Google Cloud 配置页面' };
});

// ==================== AI 接管与抢算力 HTTP 控制接口 ====================

app.api('/api/ai/status', async () => {
  const auth = await apiHandlers.status();
  return {
    ...auth,
    keep_alive_enabled: keepAliveEnabled,
    keep_alive_stats: keepAliveStats,
    queue: queueState,
  };
});

app.api('/api/ai/overview', async (data = {}) => {
  const hint = data?.account || data?.account_id || null;
  const overview = await apiHandlers.overview({ manual: data?.manual !== false, account: hint });
  return {
    ...overview,
    keep_alive_stats: keepAliveStats,
    queue: queueState,
  };
});

app.api('/api/ai/accounts/list', async (data = {}) => {
  const store = loadAccountsStore();
  const missingSummary = store.accounts.some((acc) => {
    if (!hasUsableAccountToken(acc)) return false;
    const rt = getAccountRuntime(acc.id);
    return !rt.lastSummary && !rt.lastOverviewSnapshot;
  });
  return await apiHandlers['accounts.list']({
    refresh: data?.refresh === true || (data?.refresh !== false && missingSummary),
  });
});
app.api('/api/ai/accounts/switch', async (data = {}) => await apiHandlers['accounts.switch'](data));

app.api('/api/ai/specs', async (data = {}) => {
  try {
    const hint = data?.account || data?.account_id || null;
    const acc = resolveAccount(hint);
    if (!acc) return { ok: false, error: hint ? `未找到目标账号: ${hint}` : '尚未登录 Google 账号' };
    const specRes = await colabRequest('GET', '/v1beta/runtimespecs', null, { accountId: acc.id });
    const specs = (specRes.runtimeSpecs || specRes.specs || []).map(normalizeSpec);
    return { ok: true, account: acc.email, account_label: acc.label, specs };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

app.api('/api/ai/queue/start', async (data = {}) => {
  logSidecar('info', 'ai-api', `queue.start requested: ${JSON.stringify(data)}`);
  return await apiHandlers['queue.start'](data);
});

app.api('/api/ai/queue/stop', async () => {
  logSidecar('info', 'ai-api', 'queue.stop requested');
  return await apiHandlers['queue.stop']();
});

app.api('/api/ai/queue/status', async () => {
  return await apiHandlers['queue.status']();
});

app.api('/api/ai/runtime/keepalive', async (data = {}) => {
  logSidecar('info', 'ai-api', `runtime.keepalive requested: ${JSON.stringify(data)}`);
  return await apiHandlers['runtime.keepalive'](data);
});

app.api('/api/ai/runtime/delete', async (data = {}) => {
  logSidecar('info', 'ai-api', `runtime.delete requested: ${JSON.stringify(data)}`);
  return await apiHandlers['runtime.delete'](data);
});

app.run().then((server) => {
  inspectColabProxyState({ config: loadConfig() })
    .then((p) => {
      logSidecar(
        'info',
        'proxy',
        `startup routing: mode=${p.effective_mode} backedOff=${p.backed_off} (${p.backoff_source || 'none'}) url=${p.effective_display_url || 'direct'}`
      );
    })
    .catch(() => {});
  const actualPort = server?.address?.()?.port || Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  if (actualPort) {
    try {
      writeJsonSafe(BRIDGE_PATH, {
        url: `http://127.0.0.1:${actualPort}`,
        token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      });
      logSidecar('info', 'bridge', `AI control bridge ready on http://127.0.0.1:${actualPort} (${BRIDGE_PATH})`);
    } catch (err) {
      logSidecar('warn', 'bridge', `failed to write bridge.json: ${err?.message || err}`);
    }
  }
});
