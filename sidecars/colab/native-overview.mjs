import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const INJECTED_SCRIPT_VERSION = '1.18.0';

export function getDevToolsPortFile() {
  if (process.env.ANTIGRAVITY_CDP_PORT_FILE) return process.env.ANTIGRAVITY_CDP_PORT_FILE;
  if (process.env.AGY_BROWSER_ACTIVE_PORT_FILE) return process.env.AGY_BROWSER_ACTIVE_PORT_FILE;
  const home = os.homedir();
  if (process.platform === 'win32') {
    return path.win32.join(process.env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  return path.posix.join(process.env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), 'Antigravity', 'DevToolsActivePort');
}

export function parseDevToolsPort(raw) {
  const firstLine = String(raw || '').split(/\r?\n/)[0]?.trim() || '';
  if (!/^\d{1,5}$/.test(firstLine)) return null;
  const port = Number(firstLine);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|\bAntigravity\b|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/i;
const HUB_TITLE_CONTAINS_RE = /\bAntigravity\b/i;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|chat(?:\/|$)|workspace(?:\/|$)|powertools|customizations|automations|plugins|skills|settings)(?:\/|$)/i;

export function isLoopbackPage(target) {
  try {
    const url = new URL(target.url);
    return (
      target.type === 'page' &&
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

export function isHubTarget(target) {
  if (!isLoopbackPage(target)) return false;
  try {
    const title = target.title || '';
    const pathname = new URL(target.url).pathname;
    return HUB_TITLE_RE.test(title) || HUB_TITLE_CONTAINS_RE.test(title) || HUB_PATH_RE.test(pathname);
  } catch {
    return false;
  }
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let sequence = 0;
    const listeners = new Set();
    const timeout = setTimeout(() => {
      try { socket.close(); } catch {}
      reject(new Error('CDP connect timeout'));
    }, 4000);

    const close = () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP closed'));
      }
      pending.clear();
    };

    socket.addEventListener('error', () => {
      clearTimeout(timeout);
      reject(new Error('CDP error'));
    });
    socket.addEventListener('close', close);
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      const p = pending.get(message.id);
      if (p) {
        clearTimeout(p.timer);
        pending.delete(message.id);
        if (message.error) p.reject(new Error(message.error.message));
        else p.resolve(message.result);
      } else {
        for (const listener of listeners) listener(message);
      }
    });
    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      resolve({
        socket,
        onEvent: (listener) => listeners.add(listener),
        send(method, params = {}) {
          if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP not open'));
          return new Promise((res, rej) => {
            const id = ++sequence;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} timeout`));
            }, 8000);
            pending.set(id, { resolve: res, reject: rej, timer });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
      });
    });
  });
}

export function buildInjectedScript(origin) {
  const version = INJECTED_SCRIPT_VERSION;
  return `(() => {
  if (location.origin !== ${JSON.stringify(origin)} || window !== window.top) return;
  if (globalThis.__colabOverviewPanel?.version === ${JSON.stringify(version)} && globalThis.__colabOverviewPanel?.active) return;
  globalThis.__colabOverviewPanel?.dispose?.();

  let seq = 0;
  const pending = new Map();
  globalThis.__colabPanelReceive = (id, reply) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (reply && reply.error) p.reject(new Error(reply.error));
    else p.resolve(reply);
  };

  function callHost(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.__colabPanelHost !== 'function') {
        reject(new Error('Colab Host 未连接'));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('请求超时'));
      }, 22000);
      pending.set(id, { resolve, reject, timer });
      try {
        globalThis.__colabPanelHost(JSON.stringify({ id, method, ...params }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
  }

  const STYLE_ID = 'colab-overview-panel-style';
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = \`
      @keyframes cb-spin { to { transform: rotate(360deg); } }
      @keyframes cb-pulse { 0%, 100% { box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.16); } 50% { box-shadow: 0 0 0 4px rgba(245, 158, 11, 0.28); } }
      .cb-ov-sec {
        --cb-border: var(--border, rgba(128, 128, 128, 0.26));
        --cb-fg: var(--foreground, inherit);
        --cb-muted: var(--muted-foreground, rgba(161, 161, 170, 0.9));
        --cb-bg: var(--background, #121216);
        --cb-primary: var(--primary, #3b82f6);
        --cb-primary-fg: var(--primary-foreground, #ffffff);
        --cb-secondary-fg: var(--secondary-foreground, var(--cb-fg));
        --cb-ring: var(--ring, var(--cb-primary));
        width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; overflow-x: hidden;
        padding: 4px; border-top: 1px solid var(--cb-border); display: flex; flex-direction: column; font-size: 12px; color: var(--cb-fg);
      }
      .cb-ov-toggle { display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; box-sizing: border-box; overflow: hidden; padding: 4px 6px 4px 8px; border: 0; border-radius: 8px; background: transparent; color: var(--cb-fg); font: inherit; text-align: left; cursor: pointer; outline: none; }
      .cb-ov-toggle:focus-visible { box-shadow: 0 0 0 1px var(--cb-ring); }
      .cb-ov-title { font-size: 12px; line-height: 16px; font-weight: 500; opacity: .55; flex-shrink: 0; user-select: none; transition: opacity 150ms ease; }
      .cb-ov-badge { font-size: 10px; line-height: 1; font-weight: 500; padding: 2px 6px; border-radius: 9999px; background: var(--cb-border); color: var(--cb-fg); opacity: .65; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 55%; transition: opacity 150ms ease; }
      .cb-ov-badge[data-tone=active] { background: color-mix(in srgb, var(--cb-primary) 18%, transparent); color: var(--cb-primary); opacity: .95; }
      .cb-ov-badge[data-tone=success] { background: rgba(34, 197, 94, 0.16); color: #4ade80; opacity: .95; }
      .cb-ov-badge[data-tone=warning] { background: rgba(245, 158, 11, 0.18); color: #fbbf24; opacity: .95; }
      .cb-ov-badge[data-tone=critical] { background: rgba(239, 68, 68, 0.18); color: #f87171; opacity: .95; }
      .cb-ov-chev { margin-left: auto; color: var(--cb-muted); opacity: 0; transform: rotate(0deg); transition: color 150ms ease, opacity 150ms ease, transform 150ms ease; flex-shrink: 0; display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; }
      .cb-ov-toggle[aria-expanded=true] .cb-ov-chev { transform: rotate(90deg); }
      .cb-ov-toggle:hover .cb-ov-title, .cb-ov-toggle:focus-visible .cb-ov-title,
      .cb-ov-toggle:hover .cb-ov-badge, .cb-ov-toggle:focus-visible .cb-ov-badge { opacity: 1; }
      .cb-ov-toggle:hover .cb-ov-chev, .cb-ov-toggle:focus-visible .cb-ov-chev { opacity: 1; color: var(--cb-secondary-fg); }

      .cb-ov-body { padding: 4px 8px 8px; display: flex; flex-direction: column; gap: 7px; min-width: 0; max-width: 100%; box-sizing: border-box; }
      .cb-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; max-width: 100%; }
      .cb-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
      .cb-muted { color: var(--cb-muted); font-size: 11px; }

      .cb-surface { border-radius: 7px; background: color-mix(in srgb, var(--cb-fg) 2.6%, transparent); border: 1px solid color-mix(in srgb, var(--cb-border) 68%, transparent); padding: 7px 8px; display: flex; flex-direction: column; gap: 6px; min-width: 0; max-width: 100%; box-sizing: border-box; }
      .cb-hero { display: flex; flex-direction: column; gap: 4px; padding: 1px 0 0; min-width: 0; max-width: 100%; }
      .cb-hero-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
      .cb-hero-id { display: flex; align-items: center; gap: 5px; min-width: 0; flex: 1 1 auto; }
      .cb-acc-trigger { appearance: none; display: inline-flex; align-items: center; gap: 3px; min-width: 0; max-width: 155px; height: 21px; padding: 0 5px; margin-left: -4px; border-radius: 5px; border: 1px solid transparent; background: transparent; color: var(--cb-fg); font: inherit; font-size: 11.5px; font-weight: 550; cursor: pointer; transition: background 120ms ease, border-color 120ms ease; }
      .cb-acc-trigger:hover, .cb-acc-trigger[aria-expanded=true] { background: color-mix(in srgb, var(--cb-fg) 7%, transparent); border-color: color-mix(in srgb, var(--cb-border) 75%, transparent); }
      .cb-acc-trigger-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cb-acc-trigger svg { width: 11px; height: 11px; flex-shrink: 0; color: var(--cb-muted); stroke: currentColor; fill: none; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; transition: transform 140ms ease; }
      .cb-acc-trigger[aria-expanded=true] svg { transform: rotate(180deg); }

      .cb-acc-menu { display: flex; flex-direction: column; gap: 2px; padding: 4px; border-radius: 7px; background: color-mix(in srgb, var(--cb-fg) 3.5%, transparent); border: 1px solid color-mix(in srgb, var(--cb-border) 78%, transparent); min-width: 0; max-width: 100%; box-sizing: border-box; }
      .cb-acc-opt { appearance: none; width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 6px; border: 0; border-radius: 5px; background: transparent; color: var(--cb-fg); font: inherit; font-size: 11px; text-align: left; cursor: pointer; min-width: 0; box-sizing: border-box; transition: background 110ms ease; }
      .cb-acc-opt:hover { background: color-mix(in srgb, var(--cb-fg) 8%, transparent); }
      .cb-acc-opt.active { background: color-mix(in srgb, var(--cb-primary) 13%, transparent); }
      .cb-acc-opt-left { display: flex; align-items: center; gap: 5px; min-width: 0; flex: 1 1 auto; }
      .cb-acc-opt-name { font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cb-acc-opt-right { display: inline-flex; align-items: center; gap: 5px; flex: none; font-variant-numeric: tabular-nums; font-size: 10.5px; color: var(--cb-muted); }
      .cb-acc-opt.active .cb-acc-opt-right { color: var(--cb-fg); }
      .cb-acc-check { color: var(--cb-primary); font-size: 11px; font-weight: 700; width: 10px; text-align: center; }
      .cb-acc-menu-foot { padding: 4px 6px 2px; border-top: 1px solid color-mix(in srgb, var(--cb-border) 50%, transparent); font-size: 10px; color: var(--cb-muted); line-height: 1.4; }

      .cb-metric-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; min-width: 0; }
      .cb-metric-sub { font-size: 10.5px; color: var(--cb-muted); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
      .cb-cu-val { display: inline-flex; align-items: baseline; gap: 4px; font-variant-numeric: tabular-nums; }
      .cb-cu-num { font-size: 18px; font-weight: 600; line-height: 1.1; letter-spacing: -0.025em; color: var(--cb-fg); }
      .cb-cu-num.warn { color: #fbbf24; }
      .cb-cu-unit { font-size: 10.5px; font-weight: 500; color: var(--cb-muted); }

      .cb-dot { width: 5.5px; height: 5.5px; border-radius: 50%; background: var(--cb-muted); flex-shrink: 0; }
      .cb-dot.online { background: #34d399; }
      .cb-dot.queuing { background: #f59e0b; animation: cb-pulse 1.6s ease-in-out infinite; }

      .cb-tier { display: inline-flex; align-items: center; height: 16px; padding: 0 5px; border-radius: 4px; border: 1px solid color-mix(in srgb, var(--cb-border) 85%, transparent); font-size: 9.5px; font-weight: 600; letter-spacing: 0.03em; background: color-mix(in srgb, var(--cb-fg) 5%, transparent); color: var(--cb-muted); white-space: nowrap; flex-shrink: 0; }
      .cb-tier[data-tone=pro] { background: rgba(245, 158, 11, 0.08); border-color: rgba(245, 158, 11, 0.22); color: #fbbf24; }
      .cb-tier[data-tone=proplus] { background: rgba(52, 211, 153, 0.08); border-color: rgba(52, 211, 153, 0.24); color: #4ade80; }

      .cb-chip { display: inline-flex; align-items: center; height: 17px; padding: 0 5px; border-radius: 4px; font-size: 10px; font-weight: 500; background: color-mix(in srgb, var(--cb-fg) 6%, transparent); color: var(--cb-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
      .cb-acc-chip { display: inline-flex; align-items: center; height: 17px; max-width: 116px; overflow: hidden; text-overflow: ellipsis; padding: 0 5px; border-radius: 999px; font-size: 9.5px; font-weight: 550; background: color-mix(in srgb, var(--cb-fg) 7%, transparent); border: 1px solid color-mix(in srgb, var(--cb-border) 85%, transparent); color: var(--cb-muted); white-space: nowrap; }
      .cb-acc-chip.active { background: rgba(59, 130, 246, 0.14); border-color: rgba(59, 130, 246, 0.28); color: #60a5fa; }

      .cb-ka-pill { appearance: none; display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 7px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--cb-border) 78%, transparent); background: color-mix(in srgb, var(--cb-fg) 3.5%, transparent); color: var(--cb-muted); font: inherit; font-size: 10px; font-weight: 500; cursor: pointer; white-space: nowrap; flex-shrink: 0; transition: background 120ms ease, border-color 120ms ease, color 120ms ease; }
      .cb-ka-pill:hover { background: color-mix(in srgb, var(--cb-fg) 8%, transparent); color: var(--cb-fg); }
      .cb-ka-pill[data-active=true] { background: rgba(52, 211, 153, 0.08); border-color: rgba(52, 211, 153, 0.22); color: #4ade80; }
      .cb-ka-pill[data-active=true]:hover { background: rgba(52, 211, 153, 0.14); }
      .cb-ka-dot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; opacity: 0.85; }

      .cb-icon-btn { appearance: none; width: 22px; height: 22px; border-radius: 5px; border: 1px solid transparent; background: transparent; color: var(--cb-muted); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; padding: 0; transition: background 120ms ease, color 120ms ease; }
      .cb-icon-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--cb-fg) 8%, transparent); color: var(--cb-fg); }
      .cb-icon-btn:disabled { opacity: 0.45; cursor: default; }
      .cb-icon-btn svg { width: 12.5px; height: 12.5px; stroke: currentColor; fill: none; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
      .cb-icon-btn.spinning svg { animation: cb-spin 0.85s linear infinite; }

      .cb-btn { height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid color-mix(in srgb, var(--cb-border) 85%, transparent); background: color-mix(in srgb, var(--cb-fg) 6%, transparent); color: var(--cb-fg); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; white-space: nowrap; box-sizing: border-box; transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease; }
      .cb-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--cb-fg) 11%, transparent); }
      .cb-btn:disabled { opacity: 0.48; cursor: default; }
      .cb-btn-sm { height: 20px; padding: 0 7px; font-size: 10.5px; }
      .cb-btn-primary { background: color-mix(in srgb, var(--cb-fg) 12%, transparent); color: var(--cb-fg); border-color: color-mix(in srgb, var(--cb-fg) 18%, transparent); font-weight: 550; }
      .cb-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--cb-fg) 19%, transparent); border-color: color-mix(in srgb, var(--cb-fg) 26%, transparent); }
      .cb-btn-danger { background: rgba(239, 68, 68, 0.12); color: #f87171; border-color: rgba(239, 68, 68, 0.24); }
      .cb-btn-danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.2); }

      .cb-section-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; padding-top: 7px; border-top: 1px solid color-mix(in srgb, var(--cb-border) 50%, transparent); font-size: 11px; color: var(--cb-muted); }
      .cb-rt-list { display: flex; flex-direction: column; gap: 6px; min-width: 0; }

      .cb-queue { display: flex; flex-direction: column; gap: 6px; padding-top: 7px; border-top: 1px solid color-mix(in srgb, var(--cb-border) 50%, transparent); min-width: 0; max-width: 100%; }
      .cb-select { width: 100%; min-width: 0; max-width: 100%; height: 26px; padding: 0 7px; border-radius: 6px; border: 1px solid color-mix(in srgb, var(--cb-border) 82%, transparent); background: color-mix(in srgb, var(--cb-fg) 3.5%, transparent); color: var(--cb-fg); font: inherit; font-size: 11px; outline: none; box-sizing: border-box; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition: border-color 140ms ease; }
      .cb-select:focus { border-color: color-mix(in srgb, var(--cb-fg) 30%, transparent); }
      .cb-select option { background: var(--cb-bg); color: var(--cb-fg); }
      .cb-queue-ctrl { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; min-width: 0; }
      .cb-interval { display: inline-flex; align-items: center; gap: 4px; height: 25px; padding: 0 7px; border-radius: 6px; border: 1px solid color-mix(in srgb, var(--cb-border) 82%, transparent); background: color-mix(in srgb, var(--cb-fg) 3.5%, transparent); font-size: 11px; color: var(--cb-muted); flex: none; }
      .cb-interval input { width: 28px; border: 0; background: transparent; color: var(--cb-fg); font: inherit; font-weight: 500; text-align: center; outline: none; font-variant-numeric: tabular-nums; }
      .cb-interval input::-webkit-inner-spin-button, .cb-interval input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
      .cb-queue-cta { flex: 1 1 92px; min-width: 0; height: 25px; }
      .cb-log-strip { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 7px; border-radius: 6px; background: color-mix(in srgb, var(--cb-fg) 3.5%, transparent); font-size: 10.5px; color: var(--cb-muted); font-variant-numeric: tabular-nums; }
      .cb-log-strip[data-level=success] { background: rgba(34, 197, 94, 0.11); color: #4ade80; }
      .cb-log-strip[data-level=warn] { background: rgba(245, 158, 11, 0.11); color: #fbbf24; }
      .cb-log-strip[data-level=error] { background: rgba(239, 68, 68, 0.11); color: #f87171; }

      .cb-meter-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); gap: 5px; font-variant-numeric: tabular-nums; min-width: 0; }
      .cb-meter { display: flex; flex-direction: column; gap: 4px; padding: 5px 7px; border-radius: 6px; background: color-mix(in srgb, var(--cb-fg) 3%, transparent); border: 1px solid color-mix(in srgb, var(--cb-border) 55%, transparent); min-width: 0; }
      .cb-meter-top { display: flex; align-items: center; justify-content: space-between; gap: 4px; font-size: 10.5px; }
      .cb-meter-val { color: var(--cb-fg); font-weight: 500; }
      .cb-meter-track { height: 2px; border-radius: 999px; background: color-mix(in srgb, var(--cb-fg) 10%, transparent); overflow: hidden; }
      .cb-meter-fill { height: 100%; border-radius: 999px; background: var(--cb-primary); transition: width 220ms ease; }
      .cb-meter[data-tone=warning] .cb-meter-fill { background: #f59e0b; }
      .cb-meter[data-tone=critical] .cb-meter-fill { background: #ef4444; }
      .cb-rt-meta { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 10.5px; color: var(--cb-muted); padding-top: 4px; border-top: 1px solid color-mix(in srgb, var(--cb-border) 50%, transparent); font-variant-numeric: tabular-nums; }

      .cb-err { padding: 6px 8px; border-radius: 6px; background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.22); color: #f87171; font-size: 11px; line-height: 1.45; word-break: break-word; }
      .cb-toast { font-size: 10px; font-weight: 500; color: #4ade80; background: rgba(52, 211, 153, 0.12); padding: 1px 6px; border-radius: 4px; white-space: nowrap; }
    \`;

  const STORAGE_OPEN_KEY = 'colab-overview-sec-open';
  const STORAGE_SPEC_KEY = 'colab-overview-selected-spec';
  const readOpen = () => {
    try { return localStorage.getItem(STORAGE_OPEN_KEY) !== '0'; } catch { return true; }
  };
  const writeOpen = (val) => {
    try { localStorage.setItem(STORAGE_OPEN_KEY, val ? '1' : '0'); } catch {}
  };

  const state = {
    open: readOpen(),
    accMenuOpen: false,
    loading: false,
    authenticated: false,
    hasClientId: false,
    loginState: 'idle',
    authUrl: '',
    error: '',
    needsReauth: false,
    permPending: false,
    permRetryCount: 0,
    toastMsg: '',
    subscription: {},
    ccuInfo: null,
    hasBalanceScope: false,
    runtimes: [],
    allRuntimes: [],
    specs: [],
    keepAliveEnabled: true,
    keepAliveStats: null,
    selectedSpecKey: (() => { try { return localStorage.getItem(STORAGE_SPEC_KEY) || ''; } catch { return ''; } })(),
    intervalSec: 30,
    queue: { running: false, attempts: 0, status_text: '空闲', logs: [] },
    wasQueueRunning: false,
    accounts: [],
    activeAccount: null,
  };

  let mountEl = null;
  let toastTimer = null;
  let queuePollTimer = null;
  let authPollTimer = null;
  let permRetryTimer = null;
  let lastFocusSyncAt = 0;
  let switchReqSeq = 0;

  function specKey(s) {
    return \`\${s.variant}|\${s.accelerator}|\${s.shape}\`;
  }

  function clearActiveOverviewState() {
    state.subscription = {};
    state.ccuInfo = null;
    state.runtimes = [];
    state.specs = [];
    state.needsReauth = false;
    state.permPending = false;
    state.error = '';
  }

  function applyOverviewPayload(ov, { syncAccounts = true } = {}) {
    if (!ov || typeof ov !== 'object') return false;
    if (syncAccounts) {
      if (Array.isArray(ov.accounts)) state.accounts = ov.accounts;
      if (ov.active_account !== undefined) state.activeAccount = ov.active_account || null;
      if (typeof ov.keep_alive_enabled === 'boolean') state.keepAliveEnabled = ov.keep_alive_enabled;
      if (ov.keep_alive_stats && typeof ov.keep_alive_stats === 'object') state.keepAliveStats = ov.keep_alive_stats;
    }
    const targetId = String(ov.account_id || '').trim().toLowerCase();
    const activeId = String(state.activeAccount?.id || '').trim().toLowerCase();
    if (targetId && activeId && targetId !== activeId) {
      return false;
    }
    const activeRow = Array.isArray(state.accounts)
      ? state.accounts.find((a) => a.id === activeId || a.active)
      : null;
    if (activeRow) {
      state.authenticated = Boolean(activeRow.authenticated);
      state.hasBalanceScope = Boolean(activeRow.has_balance_scope);
    }
    state.subscription = ov.subscription || {};
    state.ccuInfo = ov.ccu_info || null;
    state.runtimes = ov.runtimes || [];
    if (Array.isArray(ov.all_runtimes)) state.allRuntimes = ov.all_runtimes;
    state.specs = ov.specs || [];
    state.needsReauth = Boolean(ov.needs_reauth);
    state.permPending = Boolean(ov.perm_pending);
    const sorted = [...state.specs].sort((a, b) => (a.eligible === b.eligible ? 0 : a.eligible ? -1 : 1));
    if (!state.selectedSpecKey || !sorted.some((s) => specKey(s) === state.selectedSpecKey && s.eligible)) {
      const firstOk = sorted.find((s) => s.eligible);
      if (firstOk) {
        state.selectedSpecKey = specKey(firstOk);
        try { localStorage.setItem(STORAGE_SPEC_KEY, state.selectedSpecKey); } catch {}
      }
    }
    state.error = ov.errors && ov.errors.length ? ov.errors.join(' | ') : '';
    return true;
  }

  function formatCuCompact(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return '--';
    return num >= 100 ? num.toFixed(1) : num.toFixed(2);
  }

  function computeAccountsAggregate() {
    const list = Array.isArray(state.accounts) ? state.accounts : [];
    const activeId = state.activeAccount?.id || '';
    let totalBalance = 0;
    let knownBalanceCount = 0;
    for (const a of list) {
      if (a.id === activeId && state.ccuInfo?.ok && state.ccuInfo.balance != null) {
        totalBalance += Number(state.ccuInfo.balance);
        knownBalanceCount += 1;
      } else if (a.balance != null && Number.isFinite(Number(a.balance))) {
        totalBalance += Number(a.balance);
        knownBalanceCount += 1;
      }
    }
    return { count: list.length, totalBalance, knownBalanceCount };
  }

  function getDisplayRuntimes() {
    if (Array.isArray(state.allRuntimes) && state.allRuntimes.length > 0) {
      return state.allRuntimes;
    }
    const activeId = state.activeAccount?.id || '';
    const activeLabel = state.activeAccount?.label || state.activeAccount?.email || '';
    const activeEmail = state.activeAccount?.email || '';
    return (Array.isArray(state.runtimes) ? state.runtimes : []).map((rt) => ({
      ...rt,
      account_id: rt.account_id || activeId,
      account_label: rt.account_label || activeLabel,
      account_email: rt.account_email || activeEmail,
      account_active: rt.account_active !== undefined ? rt.account_active : true,
    }));
  }

  function showToast(msg) {
    state.toastMsg = msg;
    render();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toastMsg = '';
      render();
    }, 2400);
  }

  function playBeep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(990, ctx.currentTime + 0.16);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch {}
  }

  function formatTier(sub = {}) {
    const raw = String(sub.tier || sub.subscriptionTier || sub.plan || '').toUpperCase();
    if (raw.includes('PRO_PLUS') || raw.includes('PRO+')) return { label: 'PRO+', tone: 'proplus' };
    if (raw.includes('PRO')) return { label: 'PRO', tone: 'pro' };
    if (raw.includes('FREE')) return { label: 'FREE', tone: 'free' };
    return { label: raw || '已登录', tone: 'free' };
  }

  function formatTierCode(rawCode = '') {
    const raw = String(rawCode || '').toUpperCase();
    if (raw.includes('PRO_PLUS') || raw.includes('PRO+')) return { label: 'PRO+', tone: 'proplus' };
    if (raw.includes('PRO')) return { label: 'PRO', tone: 'pro' };
    if (raw.includes('FREE')) return { label: 'FREE', tone: 'free' };
    return { label: raw || '', tone: 'free' };
  }

  function formatShapeLabel(rawShape) {
    const s = String(rawShape || 'STANDARD').replace(/^SHAPE_/, '');
    return s === 'HIGHMEM' ? '高内存' : s === 'STANDARD' ? '标准' : s;
  }

  function parseRegionFromUrl(url = '') {
    const m = String(url).match(/\\.([a-z]+-[a-z]+\\d+)\\.prod\\.r\\.colab\\.dev/i);
    if (!m) return null;
    const code = m[1].toLowerCase();
    const map = {
      'asia-southeast1': '新加坡',
      'asia-east1': '台湾',
      'asia-northeast1': '东京',
      'asia-northeast3': '首尔',
      'asia-south1': '孟买',
      'us-central1': '美中',
      'us-west1': '美西',
      'us-west4': '美西',
      'us-east1': '美东',
      'us-east4': '美东',
      'europe-west1': '比利时',
      'europe-west4': '荷兰',
    };
    return { code, label: map[code] || code };
  }

  function formatDurationShort(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0m';
    const totalMin = Math.floor(ms / 60000);
    if (totalMin < 1) return '<1m';
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return h > 0 ? \`\${h}h \${m}m\` : \`\${m}m\`;
  }

  function formatClockTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }

  function formatGiB(bytes, digits = 1) {
    if (!Number.isFinite(bytes) || bytes < 0) return '-';
    const gib = bytes / (1024 ** 3);
    return gib >= 10 && digits === 1 ? gib.toFixed(0) : gib.toFixed(digits);
  }

  function toneForPct(pct) {
    if (!Number.isFinite(pct)) return 'ok';
    return pct >= 90 ? 'critical' : pct >= 75 ? 'warning' : 'ok';
  }

  // Google Colab 各规格参考算力消耗率 (CU/h) 与折算美元单价 ($9.99 / 100 CU ≈ $0.10 / CU)
  const USD_PER_CU = 0.0999;
  function estimateSpecRate(accelRaw, shapeRaw) {
    const accel = String(accelRaw || 'NONE').replace(/^ACCELERATOR_TYPE_/, '').toUpperCase();
    const shape = String(shapeRaw || 'STANDARD').replace(/^SHAPE_/, '').toUpperCase();
    const high = shape === 'HIGHMEM';
    const table = {
      NONE: high ? 0.11 : 0.07,
      CPU: high ? 0.11 : 0.07,
      T4: high ? 1.58 : 1.47,
      L4: high ? 2.45 : 2.32,
      G4: high ? 2.65 : 2.50,
      V100: high ? 5.36 : 5.05,
      A100: high ? 13.11 : 6.86,
      H100: high ? 16.50 : 15.30,
      V28: 1.76,
      V5E1: 1.61,
      V6E1: 2.10,
    };
    const cuPerHour = table[accel] ?? (high ? 2.0 : 1.5);
    const usdPerHour = cuPerHour * USD_PER_CU;
    return { cuPerHour, usdPerHour };
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function syncAll({ refreshOverview = true, silent = false, manual = false } = {}) {
    const seqBefore = switchReqSeq;
    if (!silent && refreshOverview) {
      state.loading = true;
      render();
    }
    try {
      const st = await callHost('status');
      if (seqBefore !== switchReqSeq) return;
      const prevLoginState = state.loginState;
      state.authenticated = Boolean(st.authenticated);
      state.hasBalanceScope = Boolean(st.has_balance_scope);
      state.hasClientId = Boolean(st.has_client_id);
      if (Array.isArray(st.accounts)) state.accounts = st.accounts;
      if (Array.isArray(st.all_runtimes)) state.allRuntimes = st.all_runtimes;
      if (st.active_account !== undefined) state.activeAccount = st.active_account || null;
      if (typeof st.keep_alive_enabled === 'boolean') state.keepAliveEnabled = st.keep_alive_enabled;
      if (st.keep_alive_stats && typeof st.keep_alive_stats === 'object') state.keepAliveStats = st.keep_alive_stats;
      state.loginState = st.login_state || 'idle';
      state.authUrl = st.auth_url || '';
      if (st.ui_prefs) {
        if (typeof st.ui_prefs.selected_spec_key === 'string' && st.ui_prefs.selected_spec_key) {
          state.selectedSpecKey = st.ui_prefs.selected_spec_key;
          try { localStorage.setItem(STORAGE_SPEC_KEY, state.selectedSpecKey); } catch {}
        }
        if (Number.isFinite(Number(st.ui_prefs.interval_sec))) {
          state.intervalSec = Math.max(15, Math.min(300, Number(st.ui_prefs.interval_sec)));
        }
      }
      if (st.login_error) state.error = st.login_error;

      const justFinishedAuth = prevLoginState === 'pending' && state.loginState === 'idle';
      if (state.authenticated) {
        if ((refreshOverview && state.loginState !== 'pending') || justFinishedAuth) {
          if (!silent && !state.loading) {
            state.loading = true;
            render();
          }
          const ov = await callHost('overview', { manual: Boolean(manual || justFinishedAuth) });
          if (seqBefore !== switchReqSeq) return;
          state.loading = false;
          if (ov.ok) {
            applyOverviewPayload(ov);
            if (manual && !silent && !state.error) {
              showToast('已同步');
            }
          } else if (ov.error) {
            state.error = ov.error;
          }
        }
        await pollQueueStatus({ silent: true });
      } else {
        clearActiveOverviewState();
        if (st.login_error) state.error = st.login_error;
        state.loading = false;
      }

      clearTimeout(permRetryTimer);
      if (state.authenticated && state.open && state.permPending && state.loginState !== 'pending' && state.permRetryCount < 6) {
        state.permRetryCount += 1;
        permRetryTimer = setTimeout(() => syncAll({ refreshOverview: true, silent: true }), 10000);
      } else if (!state.permPending) {
        state.permRetryCount = 0;
      }

      clearTimeout(authPollTimer);
      if (state.loginState === 'pending') {
        authPollTimer = setTimeout(() => syncAll({ refreshOverview: false, silent: true }), 1800);
      }
    } catch (e) {
      state.error = e.message || String(e);
    } finally {
      state.loading = false;
    }
    render();
  }

  async function pollQueueStatus({ silent = false } = {}) {
    try {
      const res = await callHost('queue.status');
      if (res && res.queue) {
        const q = res.queue;
        const prevRunning = state.wasQueueRunning;
        state.queue = q;
        clearTimeout(queuePollTimer);
        if (q.running) {
          state.wasQueueRunning = true;
          queuePollTimer = setTimeout(() => pollQueueStatus({ silent: false }), 1500);
        } else {
          if (prevRunning && q.acquired_runtime && q.target) {
            state.wasQueueRunning = false;
            playBeep();
            const label = q.target.accelerator === 'NONE' ? 'CPU' : q.target.accelerator;
            showToast(\`已抢到 \${label}!\`);
            syncAll({ refreshOverview: true, silent: true });
          } else {
            state.wasQueueRunning = false;
          }
        }
        if (!silent) render();
      }
    } catch {}
  }

  function isVisibleComposer(node) {
    if (!node || (mountEl && mountEl.contains(node))) return false;
    if (node.disabled || node.readOnly) return false;
    const style = window.getComputedStyle?.(node);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    const rect = node.getBoundingClientRect?.();
    return !rect || (rect.width > 0 && rect.height > 0);
  }

  function findChatComposer() {
    const selectors = [
      '[aria-label="Message input"]',
      '[data-agy-original-aria-label="Message input"]',
      '[data-testid*="composer"] [contenteditable="true"]',
      '[data-testid*="composer"] textarea',
      '[role="textbox"][aria-label*="message" i]',
      '[aria-label*="message" i][contenteditable="true"]',
      'textarea[placeholder*="Ask" i], textarea[placeholder*="Message" i], textarea[placeholder*="输入"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea',
    ];
    for (const sel of selectors) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const node of nodes) {
        if (isVisibleComposer(node)) return node;
      }
    }
    return null;
  }

  function insertTextToComposer(text) {
    const input = findChatComposer();
    if (input) {
      try {
        input.focus();
        if (input.isContentEditable || input.getAttribute('contenteditable') === 'true') {
          const sel = window.getSelection?.();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(input);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          const prefix = input.textContent && !input.textContent.endsWith('\\n') ? '\\n' : '';
          const payload = prefix + text;
          const inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, payload);
          if (!inserted) {
            input.textContent = (input.textContent || '') + payload;
            input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
          }
          showToast('已填入输入框');
          return;
        }
        const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const nextVal = input.value ? input.value + '\\n' + text : text;
        if (setter) setter.call(input, nextVal);
        else input.value = nextVal;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        showToast('已填入输入框');
        return;
      } catch {}
    }
    navigator.clipboard?.writeText(text).then(() => showToast('已复制到剪贴板'));
  }

  function computeBadge() {
    if (!state.hasClientId && state.accounts.length === 0) return { text: '待配置', tone: 'warning' };
    if (!state.authenticated && state.accounts.length === 0) return { text: state.loginState === 'pending' ? '授权中' : '未登录', tone: state.loginState === 'pending' ? 'active' : undefined };
    if (state.queue?.running) return { text: \`排队 #\${state.queue.attempts || 1}\`, tone: 'warning' };
    const displayRts = getDisplayRuntimes();
    const totalRts = displayRts.length > 0
      ? displayRts.length
      : state.accounts.reduce((acc, a) => acc + (Number(a.active_runtimes) || 0), 0);
    if (totalRts > 0) {
      const firstSpec = displayRts[0]?.runtimeSpec || {};
      const accel = firstSpec.accelerator && firstSpec.accelerator !== 'NONE'
        ? String(firstSpec.accelerator).replace(/^ACCELERATOR_TYPE_/, '')
        : 'CPU';
      return { text: totalRts === 1 ? accel : \`\${totalRts} 台 (\${accel})\`, tone: 'success' };
    }
    if (state.open) return { text: '' };
    const agg = computeAccountsAggregate();
    if (agg.count > 1) {
      if (agg.knownBalanceCount > 0) {
        return { text: \`\${agg.count}账号 · \${formatCuCompact(agg.totalBalance)} CU\`, tone: 'success' };
      }
      return { text: \`\${agg.count} 账号\`, tone: 'active' };
    }
    const tier = formatTier(state.subscription);
    const bal = state.ccuInfo?.ok && state.ccuInfo.balance != null ? Number(state.ccuInfo.balance) : null;
    const balPart = bal != null ? \` · \${formatCuCompact(bal)} CU\` : '';
    return {
      text: \`\${tier.label}\${balPart}\`,
      tone: tier.tone === 'proplus' ? 'success' : tier.tone === 'pro' ? 'active' : undefined,
    };
  }

  let lastRenderedSig = '';

  function renderKeepAlivePill() {
    const stats = state.keepAliveStats || {};
    const pings = Number(stats.ping_count || 0);
    const lastAt = stats.last_ping_at ? formatClockTime(stats.last_ping_at) : '';
    const detail = state.keepAliveEnabled
      ? \`每 4m 自动保活心跳\${pings > 0 ? \` · 累计 \${pings} 次\` : ''}\${lastAt ? \` (最近 \${lastAt})\` : ''}，点击关闭\`
      : '后台自动保活已关闭，点击开启';
    return \`
      <button type="button" class="cb-ka-pill" data-active="\${state.keepAliveEnabled ? 'true' : 'false'}" data-action="toggle-keepalive" title="\${escapeHtml(detail)}">
        <span class="cb-ka-dot"></span>
        <span>\${state.keepAliveEnabled ? '保活已开' : '保活已关'}</span>
      </button>
    \`;
  }

  function render() {
    if (!mountEl || !mountEl.isConnected) return;
    const activeTag = document.activeElement;
    if (activeTag && mountEl.contains(activeTag) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag.tagName)) {
      const badgeEl = mountEl.querySelector('[data-role="cb-badge"]');
      if (badgeEl) {
        const b = computeBadge();
        badgeEl.textContent = b.text;
        badgeEl.style.display = b.text ? '' : 'none';
        if (b.tone) badgeEl.setAttribute('data-tone', b.tone);
        else badgeEl.removeAttribute('data-tone');
      }
      const rb = mountEl.querySelector('[data-action="refresh"]');
      if (rb) {
        rb.disabled = Boolean(state.loading || !state.authenticated);
        rb.classList.toggle('spinning', Boolean(state.loading));
      }
      return;
    }

    const badge = computeBadge();
    const tier = formatTier(state.subscription);

    let bodyHtml = '';
    if (state.open) {
      const errHtml = state.error
        ? \`<div class="cb-err" style="display:flex;flex-direction:column;gap:5px;">
            <span>\${escapeHtml(state.error)}</span>
            \${state.authenticated && (state.needsReauth || state.loginState === 'pending') ? \`
              <div class="cb-row" style="justify-content:flex-end;gap:4px;">
                \${state.authUrl && state.loginState === 'pending' ? \`<button type="button" class="cb-btn cb-btn-sm" data-action="copy-auth-url">复制链接</button>\` : ''}
                <button type="button" class="cb-btn cb-btn-sm cb-btn-primary" data-action="login" \${state.loginState === 'pending' ? 'disabled' : ''}>
                  \${state.loginState === 'pending' ? '等待浏览器授权...' : '重新授权'}
                </button>
              </div>
            \` : ''}
          </div>\`
        : '';

      const accounts = Array.isArray(state.accounts) ? state.accounts : [];
      const multiAcc = accounts.length > 1;
      const activeId = state.activeAccount?.id || '';
      const activeLabel = state.activeAccount?.label || state.activeAccount?.email || '';
      const activeEmail = state.activeAccount?.email || '';
      const agg = computeAccountsAggregate();

      let cuHeroHtml = '';
      let primaryRightMeta = '';
      let extraSubMeta = '';
      if (state.authenticated) {
        const ccu = state.ccuInfo;
        const totalSummary = multiAcc && agg.knownBalanceCount > 0
          ? \`共 \${agg.count} 账号 · 总计 \${formatCuCompact(agg.totalBalance)} CU\`
          : multiAcc
            ? \`共 \${agg.count} 个账号\`
            : '';

        if (ccu?.ok && ccu.balance != null) {
          const bal = Number(ccu.balance);
          const balStr = formatCuCompact(bal);
          const rate = Number(ccu.hourly_rate || 0);
          const etaPart = rate > 0 && bal > 0 ? \` · 约 \${(bal / rate).toFixed(1)}h\` : '';
          const tip = \`剩余计算单元: \${bal.toFixed(2)} CU | 消耗速率: \${rate.toFixed(2)} CU/h\${etaPart}\${ccu.stale ? ' (缓存)' : ''}\`;
          cuHeroHtml = \`
            <span class="cb-cu-val" title="\${escapeHtml(tip)}">
              <span class="cb-cu-num \${bal < 10 ? 'warn' : ''}">\${escapeHtml(balStr)}</span>
              <span class="cb-cu-unit">CU</span>
            </span>
          \`;
          if (rate > 0) {
            primaryRightMeta = \`\${rate.toFixed(2)} CU/h\${etaPart}\`;
            extraSubMeta = totalSummary;
          } else {
            primaryRightMeta = totalSummary || '当前无消耗';
          }
        } else if (ccu?.needs_reauth || !state.hasBalanceScope) {
          cuHeroHtml = \`<span class="cb-muted" title="请前往侧边面板重新授权即可显示精确余额">需重登查余额</span>\`;
          primaryRightMeta = totalSummary;
        } else if (ccu?.error) {
          cuHeroHtml = \`<span class="cb-muted" title="\${escapeHtml(ccu.error)}">余额未返回</span>\`;
          primaryRightMeta = totalSummary;
        } else {
          cuHeroHtml = \`<span class="cb-cu-val"><span class="cb-cu-num">--</span><span class="cb-cu-unit">CU</span></span>\`;
          primaryRightMeta = totalSummary;
        }
      }

      const hasAnyAccount = state.authenticated || accounts.length > 0;
      const accIdentityHtml = hasAnyAccount
        ? \`<button type="button" class="cb-acc-trigger" data-action="toggle-acc-menu" aria-expanded="\${state.accMenuOpen ? 'true' : 'false'}" title="当前账号: \${escapeHtml(activeEmail || activeLabel)}（点击切换或查看账号）">
            <span class="cb-acc-trigger-label">\${escapeHtml(activeLabel || '切换账号')}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
          </button>\`
        : \`<span class="cb-muted">\${state.hasClientId ? '未登录 Colab' : '未配置 OAuth'}</span>\`;

      const menuAccounts = accounts.length > 0
        ? accounts
        : (state.activeAccount ? [{ ...state.activeAccount, active: true, authenticated: state.authenticated, tier: tier.label }] : []);

      const accMenuHtml = (hasAnyAccount && state.accMenuOpen)
        ? \`<div class="cb-acc-menu" role="listbox" aria-label="切换 Colab 账号">
            \${menuAccounts.map((acc) => {
              const isActive = Boolean(acc.active || (activeId && acc.id === activeId));
              const accTier = formatTierCode(acc.tier);
              const balVal = isActive && state.ccuInfo?.ok && state.ccuInfo.balance != null
                ? Number(state.ccuInfo.balance)
                : acc.balance;
              const balText = balVal != null && Number.isFinite(Number(balVal))
                ? \`\${formatCuCompact(balVal)} CU\`
                : (acc.authenticated ? '-- CU' : '需授权');
              const rtCount = Number(acc.active_runtimes || 0);
              const dotCls = acc.authenticated ? 'online' : '';
              return \`
                <button type="button" class="cb-acc-opt \${isActive ? 'active' : ''}" data-action="switch-account" data-account-id="\${escapeHtml(acc.id)}" title="\${escapeHtml(acc.email || acc.label || '')}">
                  <span class="cb-acc-opt-left">
                    <span class="cb-dot \${dotCls}"></span>
                    <span class="cb-acc-opt-name">\${escapeHtml(acc.label || acc.email || acc.id)}</span>
                    \${accTier.label ? \`<span class="cb-tier" data-tone="\${accTier.tone}">\${escapeHtml(accTier.label)}</span>\` : ''}
                    \${rtCount > 0 ? \`<span class="cb-chip">\${rtCount}台</span>\` : ''}
                  </span>
                  <span class="cb-acc-opt-right">
                    <span>\${escapeHtml(balText)}</span>
                    <span class="cb-acc-check">\${isActive ? '✓' : ''}</span>
                  </span>
                </button>
              \`;
            }).join('')}
            \${menuAccounts.length <= 1 ? '<div class="cb-acc-menu-foot">当前仅 1 个账号 · 可在侧边「Colab 算力面板」添加更多账号</div>' : ''}
          </div>\`
        : '';

      const heroRow = \`
        <div class="cb-hero">
          <div class="cb-hero-top">
            <div class="cb-hero-id">
              <span class="cb-dot \${state.queue?.running ? 'queuing' : state.authenticated ? 'online' : ''}"></span>
              \${accIdentityHtml}
              \${state.authenticated ? \`<span class="cb-tier" data-tone="\${tier.tone}">\${escapeHtml(tier.label)}</span>\` : ''}
            </div>
            <div style="display:flex;align-items:center;gap:4px;flex:none;">
              \${state.toastMsg ? \`<span class="cb-toast">\${escapeHtml(state.toastMsg)}</span>\` : ''}
              \${state.authenticated ? \`
                <button type="button" class="cb-icon-btn \${state.loading ? 'spinning' : ''}" data-action="refresh" title="刷新算力与实例状态" \${state.loading ? 'disabled' : ''}>
                  <svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
                </button>
              \` : (state.hasClientId && state.loginState !== 'pending' ? \`
                <button type="button" class="cb-btn cb-btn-sm cb-btn-primary" data-action="login">登录</button>
              \` : '')}
            </div>
          </div>
          \${accMenuHtml}
          \${state.authenticated ? \`
            <div class="cb-metric-row">
              \${cuHeroHtml}
              \${primaryRightMeta ? \`<span class="cb-metric-sub" title="\${escapeHtml(primaryRightMeta)}">\${escapeHtml(primaryRightMeta)}</span>\` : ''}
            </div>
            \${extraSubMeta ? \`<div class="cb-metric-sub">\${escapeHtml(extraSubMeta)}</div>\` : ''}
          \` : \`
            <div class="cb-muted" style="font-size:10.5px;line-height:1.45;">
              \${state.loginState === 'pending'
                ? '正在等待浏览器完成 Google 授权...'
                : '请前往侧边「Colab 算力面板」配置凭证、登录或管理多账号'}
            </div>
          \`}
          \${(state.loginState === 'pending') ? \`
            <div class="cb-row" style="font-size:10.5px;flex-wrap:wrap;gap:4px;justify-content:flex-end;">
              \${state.authUrl ? '<button type="button" class="cb-btn cb-btn-sm" data-action="copy-auth-url">复制链接</button>' : ''}
              <button type="button" class="cb-btn cb-btn-sm cb-btn-danger" data-action="cancel-auth">取消授权</button>
            </div>
          \` : ''}
        </div>
      \`;

      let rtSectionHtml = '';
      if (state.authenticated || accounts.length > 0) {
        const displayRuntimes = getDisplayRuntimes();
        if (displayRuntimes.length === 0) {
          rtSectionHtml = \`
            <div class="cb-section-bar">
              <span>\${multiAcc ? '全部账号暂无运行中实例' : '暂无运行中实例'}</span>
              \${renderKeepAlivePill()}
            </div>
          \`;
        } else {
          const rtCardsHtml = displayRuntimes.map((rt, idx) => {
            const spec = rt.runtimeSpec || {};
            const conn = rt.connectionInfo || {};
            const jst = rt.jupyterStatus || {};
            const res = rt.resources || {};
            const rawAccel = String(spec.accelerator || 'NONE').replace(/^ACCELERATOR_TYPE_/, '');
            const accel = rawAccel && rawAccel !== 'NONE' ? rawAccel : 'CPU';
            const shape = formatShapeLabel(spec.shape);
            const region = parseRegionFromUrl(conn.url);
            const shortId = String(rt.name || '').replace(/^runtimes\\//, '').slice(0, 12);
            const ownerId = rt.account_id || state.activeAccount?.id || '';
            const ownerLabel = rt.account_label || activeLabel || ownerId;
            const ownerEmail = rt.account_email || activeEmail || '';
            const ownerActive = Boolean(rt.account_active || (ownerId && ownerId === activeId));
            const ownerTierStr = rt.account_tier || tier.label;

            const now = Date.now();
            const startedMs = jst.started ? new Date(jst.started).getTime() : NaN;
            const lastActMs = jst.last_activity ? new Date(jst.last_activity).getTime() : NaN;
            const expireMs = conn.expireTime ? new Date(conn.expireTime).getTime() : NaN;

            const upMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : null;
            const idleMs = Number.isFinite(lastActMs) ? Math.max(0, now - lastActMs) : null;
            const maxLifeHours = ownerTierStr.includes('PRO') ? 24 : 12;
            const idleReleaseMs = idleMs != null ? Math.max(0, 90 * 60000 - idleMs) : null;
            const lifeReleaseMs = upMs != null ? Math.max(0, maxLifeHours * 3600000 - upMs) : null;
            const idleWarn = idleMs != null && idleMs >= 20 * 60000 && !(jst.kernels > 0 && jst.connections > 0);
            const kernels = Number(jst.kernels || 0);
            const conns = Number(jst.connections || 0);

            const memTotal = Number(res.memory?.totalBytes || 0);
            const memFree = Number(res.memory?.freeBytes || 0);
            const memUsed = memTotal > 0 ? Math.max(0, memTotal - memFree) : 0;
            const memPct = memTotal > 0 ? Math.min(100, Math.round((memUsed / memTotal) * 100)) : null;

            const gpu = Array.isArray(res.gpus) && res.gpus.length ? res.gpus[0] : null;
            const vramTotal = Number(gpu?.memoryTotalBytes || 0);
            const vramUsed = Number(gpu?.memoryUsedBytes || 0);
            const vramPct = vramTotal > 0 ? Math.min(100, Math.round((vramUsed / vramTotal) * 100)) : null;
            const gpuUtilRaw = typeof gpu?.gpuUtilization === 'number' ? gpu.gpuUtilization : null;
            const gpuUtilPct = gpuUtilRaw != null ? Math.min(100, Math.round(gpuUtilRaw <= 1 && gpuUtilRaw > 0 ? gpuUtilRaw * 100 : gpuUtilRaw)) : null;

            const disk = Array.isArray(res.disks) && res.disks.length ? res.disks[0]?.filesystem || res.disks[0] : null;
            const diskTotal = Number(disk?.totalBytes || 0);
            const diskUsed = Number(disk?.usedBytes || 0);
            const diskPct = diskTotal > 0 ? Math.min(100, Math.round((diskUsed / diskTotal) * 100)) : null;

            const meters = [];
            if (memPct != null) {
              const diskTip = diskTotal > 0 ? \` | 磁盘: \${formatGiB(diskUsed, 1)} / \${formatGiB(diskTotal, 0)} GB (\${diskPct}%)\` : '';
              meters.push(\`
                <div class="cb-meter" data-tone="\${toneForPct(memPct)}" title="系统内存 (RAM): \${formatGiB(memUsed, 2)} / \${formatGiB(memTotal, 1)} GB (\${memPct}%)\${escapeHtml(diskTip)}">
                  <div class="cb-meter-top">
                    <span class="cb-muted" style="font-size:10px;">RAM</span>
                    <span class="cb-meter-val">\${escapeHtml(formatGiB(memUsed, 1))}/\${escapeHtml(formatGiB(memTotal, 0))}G</span>
                  </div>
                  <div class="cb-meter-track"><div class="cb-meter-fill" style="width:\${memPct}%"></div></div>
                </div>
              \`);
            }
            if (gpu && vramPct != null) {
              const gpuName = gpu.name || accel;
              const utilLabel = gpuUtilPct != null ? \` · \${gpuUtilPct}%\` : '';
              const barPct = Math.max(vramPct, gpuUtilPct || 0);
              meters.push(\`
                <div class="cb-meter" data-tone="\${toneForPct(barPct)}" title="\${escapeHtml(gpuName)} 显存: \${formatGiB(vramUsed, 2)} / \${formatGiB(vramTotal, 1)} GB (\${vramPct}%) | 算力负载: \${gpuUtilPct ?? 0}%">
                  <div class="cb-meter-top">
                    <span class="cb-muted" style="font-size:10px;">GPU\${escapeHtml(utilLabel)}</span>
                    <span class="cb-meter-val">\${escapeHtml(formatGiB(vramUsed, 1))}/\${escapeHtml(formatGiB(vramTotal, 1))}G</span>
                  </div>
                  <div class="cb-meter-track"><div class="cb-meter-fill" style="width:\${barPct}%"></div></div>
                </div>
              \`);
            } else if (diskPct != null) {
              meters.push(\`
                <div class="cb-meter" data-tone="\${toneForPct(diskPct)}" title="磁盘占用: \${formatGiB(diskUsed, 2)} / \${formatGiB(diskTotal, 1)} GB (\${diskPct}%)">
                  <div class="cb-meter-top">
                    <span class="cb-muted" style="font-size:10px;">Disk</span>
                    <span class="cb-meter-val">\${escapeHtml(formatGiB(diskUsed, 1))}/\${escapeHtml(formatGiB(diskTotal, 0))}G</span>
                  </div>
                  <div class="cb-meter-track"><div class="cb-meter-fill" style="width:\${diskPct}%"></div></div>
                </div>
              \`);
            }

            const rate = estimateSpecRate(accel, spec.shape);
            const hoursRun = upMs != null ? upMs / 3600000 : null;
            const usedCu = hoursRun != null ? hoursRun * rate.cuPerHour : null;
            const usedUsd = hoursRun != null ? hoursRun * rate.usdPerHour : null;

            const timeBadges = [];
            if (upMs != null) {
              const startClock = formatClockTime(jst.started);
              const lifeTip = lifeReleaseMs != null ? \`，上限剩余约 \${formatDurationShort(lifeReleaseMs)} (最长 \${maxLifeHours}h)\` : '';
              timeBadges.push(\`<span title="启动于 \${escapeHtml(startClock)}\${escapeHtml(lifeTip)}">运行 \${escapeHtml(formatDurationShort(upMs))}</span>\`);
            }
            if (usedCu != null) {
              const cuStr = usedCu < 10 ? usedCu.toFixed(2) : usedCu.toFixed(1);
              const usdStr = usedUsd < 0.01 && usedUsd > 0 ? '<$0.01' : \`$\${usedUsd.toFixed(2)}\`;
              timeBadges.push(\`<span style="color:var(--cb-fg);font-weight:500;" title="参考消耗速率: ~\${rate.cuPerHour.toFixed(2)} CU/h ($\${rate.usdPerHour.toFixed(2)}/h)">~\${escapeHtml(cuStr)} CU (\${escapeHtml(usdStr)})</span>\`);
            } else {
              timeBadges.push(\`<span title="参考消耗速率">~\${rate.cuPerHour.toFixed(2)} CU/h ($\${rate.usdPerHour.toFixed(2)}/h)</span>\`);
            }
            if (idleReleaseMs != null) {
              const actClock = formatClockTime(jst.last_activity);
              const idleStyle = idleWarn ? 'color:#fbbf24;font-weight:500;' : '';
              timeBadges.push(\`<span style="\${idleStyle}" title="最后活跃 \${escapeHtml(actClock)}（已空闲 \${escapeHtml(formatDurationShort(idleMs))}，约 90m 自动释放）">闲置 ~\${escapeHtml(formatDurationShort(idleReleaseMs))}</span>\`);
            } else if (Number.isFinite(expireMs) && expireMs > now) {
              timeBadges.push(\`<span title="连接 Token 刷新时间 \${escapeHtml(formatClockTime(conn.expireTime))}">凭证 \${escapeHtml(formatDurationShort(expireMs - now))}</span>\`);
            }
            if (jst.started) {
              const kStyle = kernels > 0 ? 'color:#4ade80;' : '';
              timeBadges.push(\`<span style="\${kStyle}" title="Jupyter 活跃内核数: \${kernels}，连接数: \${conns}">内核 \${kernels}</span>\`);
            }

            return \`
              <div class="cb-surface">
                <div class="cb-row">
                  <div class="cb-left" style="font-weight:600;" title="所属账号: \${escapeHtml(ownerEmail || ownerLabel)} | 实例 ID: \${escapeHtml(shortId || rt.name || '-')} | 费率: ~\${rate.cuPerHour.toFixed(2)} CU/h">
                    <span class="cb-dot online"></span>
                    <span>\${escapeHtml(accel)}</span>
                    <span class="cb-chip">\${escapeHtml(shape)}</span>
                    \${ownerLabel ? \`<span class="cb-acc-chip \${ownerActive ? 'active' : ''}" title="所属账号: \${escapeHtml(ownerEmail || ownerLabel)}">\${escapeHtml(ownerLabel)}</span>\` : ''}
                    \${region ? \`<span class="cb-chip" title="机房区域: \${escapeHtml(region.code)}">\${escapeHtml(region.label)}</span>\` : ''}
                  </div>
                  <div style="display:flex;align-items:center;gap:4px;flex:none;">
                    <button type="button" class="cb-btn cb-btn-sm" data-action="keepalive-now" data-account-id="\${escapeHtml(ownerId)}" title="立即对该实例所属账号执行保活心跳并重置闲置倒计时">续期</button>
                    <button type="button" class="cb-btn cb-btn-sm cb-btn-danger" data-action="delete-rt" data-idx="\${idx}" data-account-id="\${escapeHtml(ownerId)}">释放</button>
                  </div>
                </div>
                \${meters.length ? \`<div class="cb-meter-grid">\${meters.join('')}</div>\` : ''}
                \${timeBadges.length ? \`<div class="cb-rt-meta">\${timeBadges.join('<span>·</span>')}</div>\` : ''}
              </div>
            \`;
          }).join('');

          rtSectionHtml = \`
            <div class="cb-section-bar">
              <span class="cb-left">
                <span>运行中实例</span>
                <span class="cb-chip">\${displayRuntimes.length} 台</span>
              </span>
              \${renderKeepAlivePill()}
            </div>
            <div class="cb-rt-list">\${rtCardsHtml}</div>
          \`;
        }
      }

      let queueHtml = '';
      if (state.authenticated) {
        const sortedSpecs = [...state.specs].sort((a, b) => {
          if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
          const aCpu = a.accelerator === 'NONE' ? 1 : 0;
          const bCpu = b.accelerator === 'NONE' ? 1 : 0;
          return aCpu - bCpu;
        });
        const optionsHtml = sortedSpecs.length
          ? sortedSpecs.map((s) => {
              const k = specKey(s);
              const rawAccel = String(s.accelerator || 'NONE').replace(/^ACCELERATOR_TYPE_/, '');
              const accel = rawAccel === 'NONE' ? 'CPU' : rawAccel;
              const rawShape = String(s.shape || 'STANDARD').replace(/^SHAPE_/, '');
              const shape = rawShape === 'HIGHMEM' ? '高内存' : rawShape === 'STANDARD' ? '标准' : rawShape;
              const rate = estimateSpecRate(accel, rawShape);
              const priceTag = \`~\${rate.cuPerHour.toFixed(1)} CU/h ($\${rate.usdPerHour.toFixed(2)}/h)\`;
              const disabled = !s.eligible ? 'disabled' : '';
              const selected = k === state.selectedSpecKey ? 'selected' : '';
              return \`<option value="\${escapeHtml(k)}" \${selected} \${disabled}>\${escapeHtml(accel)} (\${escapeHtml(shape)}) · \${escapeHtml(priceTag)}\${!s.eligible ? ' [无权限]' : ''}</option>\`;
            }).join('')
          : '<option value="">默认规格 (GPU / CPU)</option>';

        const q = state.queue || {};
        const lastLog = q.logs && q.logs.length ? q.logs[0] : null;
        const logLevel = q.running ? 'warn' : lastLog?.level || (q.acquired_runtime ? 'success' : 'info');
        const logSummary = q.running
          ? (q.status_text || '排队中...')
          : lastLog
            ? \`[\${lastLog.time}] \${String(lastLog.message || '').replace(/SHAPE_STANDARD/g, '标准').replace(/SHAPE_HIGHMEM/g, '高内存')}\`
            : (q.status_text || '');
        const queueTargetLabel = q.running && q.account_label ? q.account_label : activeLabel;

        queueHtml = \`
          <div class="cb-queue">
            \${(multiAcc || q.running) && queueTargetLabel ? \`
              <div class="cb-row" style="font-size:10.5px;">
                <span class="cb-muted">\${q.running ? '正在排队账号' : '抢算力目标账号'}</span>
                <span class="cb-chip">\${escapeHtml(queueTargetLabel)}</span>
              </div>
            \` : ''}
            <select class="cb-select" data-field="spec-select" \${q.running ? 'disabled' : ''}>
              \${optionsHtml}
            </select>
            <div class="cb-queue-ctrl">
              <label class="cb-interval" title="排队轮询间隔（15~300 秒）">
                <span>间隔</span>
                <input data-field="interval-sec" type="number" min="15" max="300" value="\${escapeHtml(state.intervalSec)}" \${q.running ? 'disabled' : ''} />
                <span>秒</span>
              </label>
              \${q.running
                ? \`<button type="button" class="cb-btn cb-btn-danger cb-queue-cta" data-action="stop-queue">停止排队</button>\`
                : \`<button type="button" class="cb-btn cb-btn-primary cb-queue-cta" data-action="start-queue">开始抢算力</button>\`
              }
            </div>
            \${(q.running || q.attempts > 0 || lastLog) ? \`
              <div class="cb-log-strip" data-level="\${escapeHtml(logLevel)}" title="\${escapeHtml(lastLog?.message || q.status_text || '')}">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">\${escapeHtml(logSummary)}</span>
                <span style="flex:none;">#\${escapeHtml(q.attempts || 0)}</span>
              </div>
            \` : ''}
          </div>
        \`;
      }

      bodyHtml = \`<div class="cb-ov-body">\${heroRow}\${errHtml}\${rtSectionHtml}\${queueHtml}</div>\`;
    }

    const nextHtml = \`
      <section data-testid="colab-overview-section" class="cb-ov-sec pt-ov-sec">
        <button type="button" class="cb-ov-toggle pt-ov-toggle" aria-expanded="\${state.open}" data-action="toggle-section">
          <span class="cb-ov-title pt-ov-title">Colab 算力</span>
          \${badge.text ? \`<span data-role="cb-badge" class="cb-ov-badge pt-ov-badge" \${badge.tone ? \`data-tone="\${badge.tone}"\` : ''}>\${escapeHtml(badge.text)}</span>\` : ''}
          <span class="cb-ov-chev pt-ov-chev" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
          </span>
        </button>
        \${bodyHtml}
      </section>
    \`;
    if (nextHtml === lastRenderedSig && mountEl.childElementCount > 0) {
      const rb = mountEl.querySelector('[data-action="refresh"]');
      if (rb) rb.disabled = Boolean(state.loading || !state.authenticated);
      return;
    }
    lastRenderedSig = nextHtml;
    mountEl.innerHTML = nextHtml;
  }

  function handleMountClick(e) {
    // 标记事件源自本组件内部，防止 render() 重建 innerHTML 后冒泡到 document 的 onDocClick 误判为外部点击
    e.__cbInsideMount = true;
    const btn = e.target.closest?.('[data-action]');
    if (!btn) {
      if (state.accMenuOpen && !e.target.closest?.('.cb-acc-menu')) {
        state.accMenuOpen = false;
        render();
      }
      return;
    }
    const action = btn.getAttribute('data-action');
    if (action !== 'toggle-acc-menu' && action !== 'switch-account' && state.accMenuOpen) {
      state.accMenuOpen = false;
    }
    if (action === 'toggle-section') {
      state.open = !state.open;
      writeOpen(state.open);
      render();
    } else if (action === 'toggle-acc-menu') {
      state.accMenuOpen = !state.accMenuOpen;
      render();
    } else if (action === 'switch-account') {
      const targetId = btn.getAttribute('data-account-id') || '';
      state.accMenuOpen = false;
      if (!targetId || targetId === state.activeAccount?.id) {
        render();
        return;
      }
      const reqId = ++switchReqSeq;
      const picked = (state.accounts || []).find((a) => a.id === targetId);
      if (picked) {
        state.activeAccount = { id: picked.id, email: picked.email, label: picked.label };
      }
      state.loading = true;
      state.error = '';
      render();
      callHost('accounts.switch', { account_id: targetId, refresh: true })
        .then((res) => {
          if (reqId !== switchReqSeq) return;
          state.loading = false;
          if (res?.ok === false) throw new Error(res.error || '切换账号失败');
          if (res?.ok) {
            applyOverviewPayload(res);
            showToast('已切换');
          } else {
            syncAll({ refreshOverview: true, silent: true });
          }
          render();
        })
        .catch((err) => {
          if (reqId !== switchReqSeq) return;
          state.loading = false;
          state.error = err.message || String(err);
          render();
        });
    } else if (action === 'refresh') {
      state.permRetryCount = 0;
      syncAll({ refreshOverview: true, silent: false, manual: true });
    } else if (action === 'toggle-keepalive') {
      const nextEnabled = !state.keepAliveEnabled;
      state.keepAliveEnabled = nextEnabled;
      render();
      callHost('runtime.keepalive', { enabled: nextEnabled, trigger: false })
        .then((res) => {
          if (res?.ok === false) throw new Error(res.error || '切换保活失败');
          if (typeof res?.keep_alive_enabled === 'boolean') state.keepAliveEnabled = res.keep_alive_enabled;
          if (res?.keep_alive_stats && typeof res.keep_alive_stats === 'object') state.keepAliveStats = res.keep_alive_stats;
          showToast(state.keepAliveEnabled ? '已开启保活' : '已关闭保活');
          render();
        })
        .catch((err) => {
          state.keepAliveEnabled = !nextEnabled;
          state.error = err.message || String(err);
          render();
        });
    } else if (action === 'keepalive-now') {
      const targetAccId = btn.getAttribute('data-account-id') || '';
      btn.disabled = true;
      callHost('runtime.keepalive', {
        enabled: true,
        trigger: true,
        ...(targetAccId ? { account_id: targetAccId } : {}),
      })
        .then((res) => {
          if (res?.runtimes && (!targetAccId || targetAccId === state.activeAccount?.id)) state.runtimes = res.runtimes;
          if (Array.isArray(res?.all_runtimes)) state.allRuntimes = res.all_runtimes;
          if (Array.isArray(res?.accounts)) state.accounts = res.accounts;
          if (typeof res?.keep_alive_enabled === 'boolean') state.keepAliveEnabled = res.keep_alive_enabled;
          if (res?.keep_alive_stats && typeof res.keep_alive_stats === 'object') state.keepAliveStats = res.keep_alive_stats;
          showToast('已续期保活');
          render();
        })
        .catch((err) => {
          state.error = err.message;
          render();
        })
        .finally(() => {
          btn.disabled = false;
        });
    } else if (action === 'cancel-auth') {
      callHost('auth.cancel').finally(() => {
        clearTimeout(authPollTimer);
        state.loginState = 'idle';
        state.authUrl = '';
        showToast('已取消授权');
        render();
      });
    } else if (action === 'login') {
      state.error = '';
      state.loginState = 'pending';
      render();
      callHost('auth.login', {
        account_id: state.activeAccount?.id || '',
        login_hint: state.activeAccount?.email || '',
      })
        .then((res) => {
          if (res.ok === false) throw new Error(res.error || '登录失败');
          if (res.auth_url) state.authUrl = res.auth_url;
          render();
          clearTimeout(authPollTimer);
          authPollTimer = setTimeout(() => syncAll({ refreshOverview: false, silent: true }), 1800);
        })
        .catch((err) => {
          state.loginState = 'idle';
          state.error = err.message;
          render();
        });
    } else if (action === 'copy-auth-url') {
      if (state.authUrl) {
        navigator.clipboard?.writeText(state.authUrl).then(() => showToast('已复制链接'));
      }
    } else if (action === 'delete-rt') {
      const idx = Number(btn.getAttribute('data-idx'));
      const rt = getDisplayRuntimes()[idx];
      if (!rt || !rt.name) return;
      const targetAccId = btn.getAttribute('data-account-id') || rt.account_id || state.activeAccount?.id || '';
      callHost('runtime.delete', {
        name: rt.name,
        ...(targetAccId ? { account_id: targetAccId } : {}),
      })
        .then((res) => {
          if (res.ok === false) throw new Error(res.error || '释放失败');
          showToast('已释放');
          syncAll({ refreshOverview: true });
        })
        .catch((err) => {
          state.error = err.message;
          render();
        });
    } else if (action === 'send-rt') {
      const idx = Number(btn.getAttribute('data-idx'));
      const rt = getDisplayRuntimes()[idx];
      if (!rt) return;
      const spec = rt.runtimeSpec || {};
      const conn = rt.connectionInfo || {};
      const accel = spec.accelerator && spec.accelerator !== 'NONE' ? spec.accelerator : 'CPU';
      const ownerInfo = rt.account_label
        ? \`\${rt.account_label}\${rt.account_email && rt.account_email !== rt.account_label ? \` (\${rt.account_email})\` : ''}\`
        : (rt.account_email || '');
      const summary = [
        '我已分配好一个 Google Colab 实例：',
        ownerInfo ? \`- 所属账号：\${ownerInfo}\` : null,
        \`- 实例名：\${rt.name || '未知'}\`,
        \`- 算力规格：\${accel} (\${spec.shape || 'STANDARD'} / \${spec.variant || 'DEFAULT'})\`,
        conn.url ? \`- 代理地址：\${conn.url}\` : null,
      ].filter(Boolean).join('\\n');
      insertTextToComposer(summary);
    } else if (action === 'start-queue') {
      const selKey = mountEl.querySelector('[data-field="spec-select"]')?.value || state.selectedSpecKey;
      const intervalVal = Number(mountEl.querySelector('[data-field="interval-sec"]')?.value || state.intervalSec || 30);
      state.selectedSpecKey = selKey;
      state.intervalSec = Math.max(15, Math.min(300, intervalVal));
      const target = state.specs.find((s) => specKey(s) === selKey) || { variant: 'DEFAULT', accelerator: 'NONE', shape: 'STANDARD' };
      state.error = '';
      callHost('queue.start', {
        variant: target.variant,
        accelerator: target.accelerator,
        shape: target.shape,
        interval: state.intervalSec,
        selected_spec_key: selKey,
        ...(state.activeAccount?.id ? { account_id: state.activeAccount.id } : {}),
      })
        .then((res) => {
          if (res.ok === false) throw new Error(res.error || '启动排队失败');
          state.wasQueueRunning = true;
          pollQueueStatus();
        })
        .catch((err) => {
          state.error = err.message;
          render();
        });
    } else if (action === 'stop-queue') {
      callHost('queue.stop').then(() => pollQueueStatus());
    }
  }

  function handleMountChange(e) {
    const el = e.target;
    if (!el) return;
    const field = el.getAttribute?.('data-field');
    if (field === 'spec-select') {
      state.selectedSpecKey = el.value;
      try { localStorage.setItem(STORAGE_SPEC_KEY, state.selectedSpecKey); } catch {}
      callHost('ui.prefs', { selected_spec_key: state.selectedSpecKey }).catch(() => {});
    } else if (field === 'interval-sec') {
      state.intervalSec = Math.max(15, Math.min(300, Number(el.value || 30)));
      callHost('ui.prefs', { interval_sec: state.intervalSec }).catch(() => {});
    }
  }

  function applySync(snap) {
    if (!snap || typeof snap !== 'object') return;
    const prevActiveId = state.activeAccount?.id || '';
    if (typeof snap.authenticated === 'boolean') state.authenticated = snap.authenticated;
    if (typeof snap.has_balance_scope === 'boolean') state.hasBalanceScope = snap.has_balance_scope;
    if (typeof snap.has_client_id === 'boolean') state.hasClientId = snap.has_client_id;
    if (Array.isArray(snap.accounts)) state.accounts = snap.accounts;
    if (Array.isArray(snap.all_runtimes)) state.allRuntimes = snap.all_runtimes;
    if (snap.active_account !== undefined) state.activeAccount = snap.active_account || null;
    const nextActiveId = state.activeAccount?.id || '';
    if (typeof snap.login_state === 'string') state.loginState = snap.login_state;
    if (typeof snap.auth_url === 'string') state.authUrl = snap.auth_url;
    if (typeof snap.keep_alive_enabled === 'boolean') state.keepAliveEnabled = snap.keep_alive_enabled;
    if (snap.keep_alive_stats && typeof snap.keep_alive_stats === 'object') state.keepAliveStats = snap.keep_alive_stats;
    if (snap.ui_prefs) {
      if (typeof snap.ui_prefs.selected_spec_key === 'string' && snap.ui_prefs.selected_spec_key) {
        state.selectedSpecKey = snap.ui_prefs.selected_spec_key;
        try { localStorage.setItem(STORAGE_SPEC_KEY, state.selectedSpecKey); } catch {}
      }
      if (Number.isFinite(Number(snap.ui_prefs.interval_sec))) {
        state.intervalSec = Math.max(15, Math.min(300, Number(snap.ui_prefs.interval_sec)));
      }
    }
    if (prevActiveId && nextActiveId && prevActiveId !== nextActiveId) {
      state.accMenuOpen = false;
    }
    const ovAccountId = String(snap.overview?.account_id || '').trim().toLowerCase();
    const ovMatchesActive = !ovAccountId || !nextActiveId || ovAccountId === nextActiveId.toLowerCase();
    if (snap.overview && state.authenticated && ovMatchesActive) {
      applyOverviewPayload(snap.overview, { syncAccounts: false });
    } else if (!state.authenticated || (prevActiveId && nextActiveId && prevActiveId !== nextActiveId)) {
      clearActiveOverviewState();
      if (!state.authenticated && snap.login_error) state.error = snap.login_error;
    }
    if (snap.queue) {
      const prevRunning = state.wasQueueRunning;
      state.queue = snap.queue;
      if (snap.queue.running) {
        state.wasQueueRunning = true;
      } else {
        if (prevRunning && snap.queue.acquired_runtime && snap.queue.target) {
          state.wasQueueRunning = false;
          playBeep();
          const label = snap.queue.target.accelerator === 'NONE' ? 'CPU' : snap.queue.target.accelerator;
          showToast(\`已抢到 \${label}!\`);
        } else {
          state.wasQueueRunning = false;
        }
      }
    }
    render();
  }

  let anchorStrategy = '';
  let mountScheduled = false;

  function isInteractiveOrToolbar(node) {
    if (!node || node.nodeType !== 1) return true;
    const tag = String(node.tagName || '').toUpperCase();
    if (['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'SVG', 'PATH', 'SPAN', 'LABEL', 'HEADER', 'NAV'].includes(tag)) {
      return true;
    }
    const role = String(node.getAttribute?.('role') || '').toLowerCase();
    if (['button', 'menuitem', 'tab', 'toolbar', 'menubar', 'banner', 'navigation'].includes(role)) {
      return true;
    }
    const tid = String(node.getAttribute?.('data-testid') || '').toLowerCase();
    if (/(?:toggle|button|btn|trigger|icon|tab|toolbar|titlebar|header)/.test(tid)) {
      return true;
    }
    if (node.closest?.('button, header, [role="toolbar"], [role="menubar"], [role="banner"]')) {
      return true;
    }
    return false;
  }

  function isValidVerticalPanelContainer(container) {
    if (!container || container.nodeType !== 1) return false;
    if (container === document.body || container === document.documentElement) return false;
    if (isInteractiveOrToolbar(container)) return false;
    const cs = window.getComputedStyle?.(container);
    if (cs) {
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      if ((cs.display === 'flex' || cs.display === 'inline-flex') && cs.flexDirection && cs.flexDirection.startsWith('row')) {
        return false;
      }
    }
    const rect = container.getBoundingClientRect?.();
    if (rect && (rect.width < 140 || rect.height < 80)) {
      return false;
    }
    return true;
  }

  let mountTimer = null;

  function findOverviewMountContainer() {
    const primary = document.querySelector('[data-testid="overview-panel"]');
    if (primary && !isInteractiveOrToolbar(primary)) {
      const container = primary.parentElement || primary;
      if (container && container !== document.body && !isInteractiveOrToolbar(container)) {
        return { container, strategy: 'testid:overview-panel' };
      }
      return { container: primary, strategy: 'testid:overview-panel-self' };
    }
    const siblingSection = document.querySelector('[data-testid$="-overview-section"]:not([data-testid="colab-overview-section"])');
    if (siblingSection?.parentElement?.parentElement && isValidVerticalPanelContainer(siblingSection.parentElement.parentElement)) {
      return { container: siblingSection.parentElement.parentElement, strategy: 'sibling:overview-section' };
    }
    const fallbackSelectors = [
      ['aside[aria-label*="Overview" i], [role="complementary"][aria-label*="Overview" i]', 'aria:overview-en'],
      ['aside[aria-label*="概览"], [role="complementary"][aria-label*="概览"]', 'aria:overview-zh'],
      ['aside[data-testid*="overview-panel"], section[data-testid*="overview-panel"]', 'testid:semantic-overview-panel'],
    ];
    for (const [sel, strategy] of fallbackSelectors) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const hit of nodes) {
        if (!hit || (mountEl && mountEl.contains(hit)) || isInteractiveOrToolbar(hit)) continue;
        if (isValidVerticalPanelContainer(hit)) {
          return { container: hit, strategy };
        }
      }
    }
    return { container: null, strategy: '' };
  }

  function ensureMounted() {
    mountScheduled = false;
    mountTimer = null;
    // 热路径快速退出：已正确挂载在 overview-panel 同级容器内时，零布局查询直接返回
    if (mountEl && mountEl.isConnected && mountEl.parentElement) {
      if (anchorStrategy === 'testid:overview-panel' && mountEl.parentElement.querySelector(':scope > [data-testid="overview-panel"]')) {
        return;
      }
      if (anchorStrategy === 'testid:overview-panel-self' && mountEl.parentElement.getAttribute?.('data-testid') === 'overview-panel') {
        return;
      }
    }
    const { container, strategy } = findOverviewMountContainer();
    if (!container) {
      anchorStrategy = '';
      if (mountEl && mountEl.isConnected) {
        mountEl.remove();
      }
      return;
    }
    anchorStrategy = strategy;
    if (!mountEl || !mountEl.isConnected || mountEl.parentElement !== container) {
      if (mountEl) mountEl.remove();
      mountEl = document.createElement('div');
      mountEl.setAttribute('data-colab-overview-mount', 'true');
      mountEl.className = 'block w-full min-w-0 max-w-full shrink-0 overflow-x-hidden';
      mountEl.style.minWidth = '0';
      mountEl.style.maxWidth = '100%';
      mountEl.addEventListener('click', handleMountClick);
      mountEl.addEventListener('change', handleMountChange);
      lastRenderedSig = '';
      container.appendChild(mountEl);
      render();
    }
  }

  function scheduleEnsureMounted() {
    if (mountScheduled) return;
    mountScheduled = true;
    mountTimer = setTimeout(ensureMounted, 180);
  }

  const observer = new MutationObserver((mutations) => {
    // 忽略本组件内部更新；且已正常挂载时仅在发生节点移除时才重新检查，彻底避免流式输出期间频繁扫描 DOM
    const alreadyMounted = Boolean(mountEl && mountEl.isConnected);
    let shouldCheck = false;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (mountEl && mountEl.contains(m.target)) continue;
      if (alreadyMounted) {
        if (m.removedNodes && m.removedNodes.length > 0) {
          shouldCheck = true;
          break;
        }
      } else if (m.addedNodes && m.addedNodes.length > 0) {
        shouldCheck = true;
        break;
      }
    }
    if (shouldCheck) scheduleEnsureMounted();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  ensureMounted();
  callHost('sync', { since: 0 })
    .then((snap) => {
      if (snap && snap.ok && !snap.unchanged) {
        applySync(snap);
        const ts = snap.overview?.fetched_at ? new Date(snap.overview.fetched_at).getTime() : 0;
        if (!ts || Date.now() - ts > 25_000) {
          syncAll({ refreshOverview: true, silent: true });
        }
      } else {
        syncAll({ refreshOverview: true });
      }
    })
    .catch(() => {
      syncAll({ refreshOverview: true });
    });

  function onWindowFocus() {
    if (document.visibilityState === 'hidden') return;
    if (state.authenticated && state.open && state.error && state.loginState !== 'pending' && Date.now() - lastFocusSyncAt > 4000) {
      lastFocusSyncAt = Date.now();
      state.permRetryCount = 0;
      syncAll({ refreshOverview: true, silent: true, manual: true });
    }
  }
  function onDocClick(e) {
    if (!state.accMenuOpen) return;
    if (e.__cbInsideMount) return;
    if (mountEl && (mountEl.contains(e.target) || (typeof e.composedPath === 'function' && e.composedPath().includes(mountEl)))) return;
    state.accMenuOpen = false;
    render();
  }
  function onDocKeyDown(e) {
    if (e.key === 'Escape' && state.accMenuOpen) {
      state.accMenuOpen = false;
      render();
    }
  }
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKeyDown);
  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('visibilitychange', onWindowFocus);

  const periodicTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    ensureMounted();
    if (state.authenticated && state.open && state.loginState !== 'pending') {
      syncAll({ refreshOverview: true, silent: true });
    }
  }, 60000);

  globalThis.__colabOverviewPanel = {
    version: ${JSON.stringify(version)},
    active: true,
    get mounted() { return Boolean(mountEl && mountEl.isConnected); },
    get anchorStrategy() { return anchorStrategy; },
    refresh: () => syncAll({ refreshOverview: true, manual: true }),
    applySync,
    dispose() {
      this.active = false;
      observer.disconnect();
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKeyDown);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onWindowFocus);
      clearTimeout(mountTimer);
      clearInterval(periodicTimer);
      clearTimeout(queuePollTimer);
      clearTimeout(authPollTimer);
      clearTimeout(permRetryTimer);
      clearTimeout(toastTimer);
      if (mountEl) {
        mountEl.remove();
        mountEl = null;
      }
    },
  };
})();`;
}

export function startNativeOverviewIntegration(handlers) {
  const portFile = getDevToolsPortFile();
  const clients = new Map();
  let polling = false;
  let stopped = false;

  async function attach(target) {
    const origin = new URL(target.url).origin;
    const client = await connectCdp(target.webSocketDebuggerUrl);
    const contexts = new Set();
    const tree = await client.send('Page.getFrameTree');
    const mainFrame = tree.frameTree?.frame?.id;

    clients.set(target.id, client);
    client.socket.addEventListener('close', () => {
      if (clients.get(target.id) === client) clients.delete(target.id);
    });

    client.onEvent(async (event) => {
      if (event.method === 'Runtime.executionContextCreated') {
        const ctx = event.params.context;
        if (ctx.origin === origin && ctx.auxData?.isDefault && ctx.auxData.frameId === mainFrame) {
          contexts.add(ctx.id);
        }
        return;
      }
      if (event.method === 'Runtime.executionContextDestroyed') {
        contexts.delete(event.params.executionContextId);
        return;
      }
      if (event.method === 'Runtime.executionContextsCleared') {
        contexts.clear();
        return;
      }
      if (event.method !== 'Runtime.bindingCalled' || event.params.name !== '__colabPanelHost') return;

      let req;
      try {
        req = JSON.parse(event.params.payload);
      } catch {
        return;
      }
      if (!Number.isInteger(req.id)) return;

      let reply;
      try {
        reply = await handlers.dispatch(req.method, req);
      } catch (err) {
        reply = { error: err.message || String(err) };
      }

      try {
        await client.send('Runtime.evaluate', {
          expression: `globalThis.__colabPanelReceive?.(${JSON.stringify(req.id)}, ${JSON.stringify(reply)})`,
          contextId: event.params.executionContextId,
        });
      } catch {}
    });

    await client.send('Runtime.enable');
    await client.send('Runtime.addBinding', { name: '__colabPanelHost' });

    const probeRes = await client.send('Runtime.evaluate', {
      expression: `Boolean(/Antigravity\\//i.test(navigator.userAgent||'')||globalThis.electronNative||globalThis.sshRemote||globalThis.createFileRoute||document.querySelector('[data-testid="overview-panel"],[data-testid*="overview"][data-testid*="panel"]'))`,
      returnByValue: true,
    });
    if (probeRes.result?.value === false) {
      client.socket.close();
      clients.delete(target.id);
      return;
    }

    const source = buildInjectedScript(origin);
    client.origin = origin;
    client.endpoint = target.webSocketDebuggerUrl;
    await client.send('Page.enable');
    const installed = await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
    client.scriptId = installed.identifier;
    await client.send('Runtime.evaluate', { expression: source });
  }

  async function poll() {
    if (stopped || polling) return;
    polling = true;
    try {
      const envPort = parseDevToolsPort(process.env.ANTIGRAVITY_CDP_PORT || '');
      let port = envPort;
      if (!port) {
        if (!fs.existsSync(portFile)) return;
        port = parseDevToolsPort(fs.readFileSync(portFile, 'utf8'));
      }
      if (!port) return;

      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return;
      const targets = await res.json();
      if (!Array.isArray(targets)) return;

      const hubs = targets.filter((t) => isHubTarget(t) || (isLoopbackPage(t) && clients.get(t.id)?.origin === new URL(t.url).origin));
      for (const target of hubs) {
        let client = clients.get(target.id);
        try {
          if (client && (client.origin !== new URL(target.url).origin || client.endpoint !== target.webSocketDebuggerUrl)) {
            client.socket.close();
            clients.delete(target.id);
            client = null;
          }
          if (!client) {
            await attach(target);
          } else {
            const check = await client.send('Runtime.evaluate', {
              expression: `Boolean(globalThis.__colabOverviewPanel?.active && globalThis.__colabOverviewPanel?.version === ${JSON.stringify(INJECTED_SCRIPT_VERSION)})`,
              returnByValue: true,
            });
            if (check.result?.value !== true) {
              await client.send('Runtime.evaluate', { expression: buildInjectedScript(client.origin) });
            }
          }
        } catch {
          clients.get(target.id)?.socket.close();
          clients.delete(target.id);
        }
      }

      const activeIds = new Set(hubs.map((t) => t.id));
      for (const [id, client] of clients) {
        if (!activeIds.has(id)) {
          client.socket.close();
          clients.delete(id);
        }
      }
    } catch {
      // Wait for next poll
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(poll, 8000);
  poll();

  async function stop() {
    stopped = true;
    clearInterval(timer);
    for (const client of clients.values()) {
      try {
        if (client.scriptId) {
          await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId });
        }
        await client.send('Runtime.evaluate', { expression: 'globalThis.__colabOverviewPanel?.dispose?.()' });
      } catch {}
      try { client.socket.close(); } catch {}
    }
    clients.clear();
  }

  stop.getHealth = () => ({
    portFound: Boolean(parseDevToolsPort(process.env.ANTIGRAVITY_CDP_PORT || '') || fs.existsSync(portFile)),
    attachedCount: clients.size,
  });

  stop.broadcastSync = (snapshot) => {
    if (stopped || clients.size === 0) return;
    const expr = `globalThis.__colabOverviewPanel?.applySync?.(${JSON.stringify(snapshot)})`;
    for (const client of clients.values()) {
      client.send('Runtime.evaluate', { expression: expr }).catch(() => {});
    }
  };

  return stop;
}
