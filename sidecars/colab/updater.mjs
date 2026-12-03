import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 自动检查缓存 6 小时
const MANUAL_COOLDOWN_MS = 5_000; // 手动点击节流 5 秒
const MAX_ZIP_BYTES = 32 * 1024 * 1024; // 32 MiB

const TRUSTED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').filter(Boolean) : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length && pb.pre.length) return 1;
  if (pa.pre.length && !pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) > Number(y) ? 1 : -1;
    if (xn !== yn) return xn ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function parseRepoSlug(repoUrl) {
  try {
    const u = new URL(String(repoUrl || '').trim());
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null;
    const m = u.pathname.replace(/\.git$/i, '').match(/^\/([\w.-]+)\/([\w.-]+)\/?$/);
    if (!m) return null;
    return { owner: m[1], repo: m[2] };
  } catch {
    return null;
  }
}

function isTrustedUrl(rawUrl, repoSlug = null) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    const host = u.hostname.toLowerCase();
    if (!TRUSTED_HOSTS.has(host)) return false;
    if (repoSlug && host === 'github.com') {
      const prefix = `/${repoSlug.owner}/${repoSlug.repo}/`.toLowerCase();
      return u.pathname.toLowerCase().startsWith(prefix);
    }
    return true;
  } catch {
    return false;
  }
}

function readPluginManifest(pluginRoot) {
  try {
    const raw = fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8');
    const json = JSON.parse(raw);
    return {
      name: String(json.name || 'agy-colab-panel'),
      displayName: String(json.displayName || 'Colab 算力面板'),
      version: String(json.version || '1.0.0').trim(),
      repository: String(json.repository || 'https://github.com/cyscjl/agy-colab-panel').trim(),
    };
  } catch {
    return {
      name: 'agy-colab-panel',
      displayName: 'Colab 算力面板',
      version: '1.0.0',
      repository: 'https://github.com/cyscjl/agy-colab-panel',
    };
  }
}

async function readBufferWithLimit(res, maxBytes) {
  const cl = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error('更新包体积超出限制');
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error('更新包体积超出限制');
    return Buffer.from(ab);
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error('更新包体积超出限制');
      }
      chunks.push(buf);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks);
}

async function checkViaWebRedirect({ repoSlug, currentVersion, fetcher = fetch }) {
  const latestUrl = `https://github.com/${repoSlug.owner}/${repoSlug.repo}/releases/latest`;
  const headers = { 'User-Agent': `agy-colab-panel/${currentVersion}` };
  const res = await fetcher(latestUrl, {
    method: 'HEAD',
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  try { await res.body?.cancel?.(); } catch {}

  if (res.status === 404) {
    return { status: 'no-release', currentVersion };
  }
  const loc = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get('location') || '' : '';
  if (!loc) return null;

  const target = new URL(loc, latestUrl);
  const cleanPath = target.pathname.replace(/\/+$/, '');
  if (cleanPath.toLowerCase() === `/${repoSlug.owner}/${repoSlug.repo}/releases`.toLowerCase()) {
    return { status: 'no-release', currentVersion };
  }
  const tagMatch = cleanPath.match(/^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)$/);
  if (!tagMatch) return null;

  const tag = decodeURIComponent(tagMatch[3]);
  const cmp = compareSemver(tag, currentVersion);
  if (cmp === null) return null;

  const latestVersion = tag.replace(/^v/i, '');
  const releaseUrl = `https://github.com/${repoSlug.owner}/${repoSlug.repo}/releases/tag/${encodeURIComponent(tag)}`;
  if (cmp <= 0) {
    return {
      status: 'current',
      currentVersion,
      latestVersion,
      tag,
      releaseUrl,
      notes: '',
      downloadUrl: '',
      sha256: '',
      canInstall: false,
    };
  }

  const assetZipUrl = `https://github.com/${repoSlug.owner}/${repoSlug.repo}/releases/download/${encodeURIComponent(tag)}/agy-colab-panel.zip`;
  const tagZipUrl = `https://github.com/${repoSlug.owner}/${repoSlug.repo}/archive/refs/tags/${encodeURIComponent(tag)}.zip`;
  let downloadUrl = tagZipUrl;
  try {
    const probe = await fetcher(assetZipUrl, {
      method: 'HEAD',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
    });
    try { await probe.body?.cancel?.(); } catch {}
    if ([200, 301, 302, 303, 307, 308].includes(probe.status)) {
      downloadUrl = assetZipUrl;
    }
  } catch {}

  return {
    status: 'available',
    currentVersion,
    latestVersion,
    tag,
    releaseUrl,
    notes: '',
    downloadUrl,
    sha256: '',
    canInstall: true,
  };
}

function findPluginRootInExtracted(dir) {
  if (fs.existsSync(path.join(dir, 'plugin.json')) && fs.existsSync(path.join(dir, 'sidecars'))) {
    return dir;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sub = path.join(dir, entry.name);
    if (fs.existsSync(path.join(sub, 'plugin.json')) && fs.existsSync(path.join(sub, 'sidecars'))) {
      return sub;
    }
  }
  return null;
}

async function extractZipArchive(zipPath, extractDir) {
  if (process.platform === 'win32') {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath $env:AGY_UPD_ZIP -DestinationPath $env:AGY_UPD_DEST -Force',
      ],
      {
        env: { ...process.env, AGY_UPD_ZIP: zipPath, AGY_UPD_DEST: extractDir },
        windowsHide: true,
        timeout: 60_000,
      }
    );
    return;
  }
  try {
    await execFileAsync('unzip', ['-oq', zipPath, '-d', extractDir], { timeout: 60_000 });
  } catch {
    await execFileAsync('tar', ['-xf', zipPath, '-C', extractDir], { timeout: 60_000 });
  }
}

export function createPluginUpdater({ pluginRoot, dataDir, fetcher = fetch }) {
  const cacheFile = path.join(dataDir, 'update-check.json');
  let checkInFlight = null;
  let installInFlight = null;
  let lastManualAt = 0;

  function loadCache() {
    try {
      if (!fs.existsSync(cacheFile)) return null;
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      return null;
    }
  }

  function saveCache(obj) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(obj, null, 2), 'utf8');
    } catch {}
  }

  function getInfo() {
    const manifest = readPluginManifest(pluginRoot);
    const repoSlug = parseRepoSlug(manifest.repository) || { owner: 'cyscjl', repo: 'agy-colab-panel' };
    const releasesUrl = `https://github.com/${repoSlug.owner}/${repoSlug.repo}/releases`;
    const cached = loadCache();
    let cachedResult = cached?.result || null;
    if (cachedResult?.latestVersion && compareSemver(manifest.version, cachedResult.latestVersion) >= 0) {
      cachedResult = { ...cachedResult, status: 'current', canInstall: false };
    }
    return {
      manifest,
      repoSlug,
      releasesUrl,
      checkedAt: cached?.checkedAt || 0,
      cachedResult,
    };
  }

  async function checkForUpdates({ manual = false } = {}) {
    const { manifest, repoSlug, releasesUrl, checkedAt, cachedResult } = getInfo();
    const currentVersion = manifest.version;
    const now = Date.now();

    if (!manual && cachedResult && checkedAt && now - checkedAt < CHECK_TTL_MS) {
      return { ok: true, ...cachedResult, currentVersion, releasesUrl, checkedAt, cached: true };
    }
    if (manual && cachedResult && lastManualAt && now - lastManualAt < MANUAL_COOLDOWN_MS) {
      return { ok: true, ...cachedResult, currentVersion, releasesUrl, checkedAt, cached: true };
    }
    if (checkInFlight) return await checkInFlight;

    checkInFlight = (async () => {
      if (manual) lastManualAt = Date.now();
      const apiUrl = `https://api.github.com/repos/${repoSlug.owner}/${repoSlug.repo}/releases/latest`;
      const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': `agy-colab-panel/${currentVersion}`,
      };

      let result = null;
      try {
        const res = await fetcher(apiUrl, {
          headers,
          signal: AbortSignal.timeout(10_000),
        });

        if (res.status === 404) {
          result = {
            status: 'no-release',
            currentVersion,
            latestVersion: currentVersion,
            releaseUrl: releasesUrl,
            notes: '',
            downloadUrl: '',
            sha256: '',
            canInstall: false,
          };
        } else if (res.status === 403 || res.status === 429) {
          try { await res.body?.cancel?.(); } catch {}
          const fallback = await checkViaWebRedirect({ repoSlug, currentVersion, fetcher }).catch(() => null);
          if (fallback) {
            result = fallback;
          } else {
            return {
              ok: false,
              status: 'rate-limited',
              currentVersion,
              releasesUrl,
              error: 'GitHub API 请求过于频繁，请稍后再试或直接打开 GitHub Releases 查看。',
            };
          }
        } else if (!res.ok) {
          try { await res.body?.cancel?.(); } catch {}
          throw new Error(`检查更新失败 (HTTP ${res.status})`);
        } else {
          const rel = await res.json();
          const tag = String(rel.tag_name || '').trim();
          const cmp = compareSemver(tag, currentVersion);
          if (rel.draft || rel.prerelease || cmp === null) {
            result = {
              status: 'no-release',
              currentVersion,
              latestVersion: currentVersion,
              releaseUrl: releasesUrl,
              notes: '',
              downloadUrl: '',
              sha256: '',
              canInstall: false,
            };
          } else {
            const latestVersion = tag.replace(/^v/i, '');
            const assets = Array.isArray(rel.assets) ? rel.assets : [];
            const zipAsset =
              assets.find((a) => a?.name === 'agy-colab-panel.zip' && a?.browser_download_url) ||
              assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.zip') && a?.browser_download_url);
            const fallbackTagZip = `https://github.com/${repoSlug.owner}/${repoSlug.repo}/archive/refs/tags/${encodeURIComponent(tag)}.zip`;
            const downloadUrl = zipAsset?.browser_download_url || fallbackTagZip;
            const shaMatch = String(zipAsset?.digest || '').match(/^sha256:([0-9a-f]{64})$/i);
            const sha256 = zipAsset && shaMatch ? shaMatch[1].toLowerCase() : '';
            const releaseUrl =
              (typeof rel.html_url === 'string' && isTrustedUrl(rel.html_url, repoSlug) ? rel.html_url : '') ||
              `https://github.com/${repoSlug.owner}/${repoSlug.repo}/releases/tag/${encodeURIComponent(tag)}`;

            result = {
              status: cmp > 0 ? 'available' : 'current',
              currentVersion,
              latestVersion,
              tag,
              publishedAt: rel.published_at || '',
              releaseUrl,
              notes: typeof rel.body === 'string' ? rel.body.trim().slice(0, 8000) : '',
              downloadUrl: cmp > 0 && isTrustedUrl(downloadUrl, repoSlug) ? downloadUrl : '',
              sha256,
              canInstall: cmp > 0 && isTrustedUrl(downloadUrl, repoSlug),
            };
          }
        }

        const ts = Date.now();
        saveCache({ checkedAt: ts, result });
        return { ok: true, ...result, currentVersion, releasesUrl, checkedAt: ts, cached: false };
      } catch (err) {
        const fallback = await checkViaWebRedirect({ repoSlug, currentVersion, fetcher }).catch(() => null);
        if (fallback) {
          const ts = Date.now();
          saveCache({ checkedAt: ts, result: fallback });
          return { ok: true, ...fallback, currentVersion, releasesUrl, checkedAt: ts, cached: false };
        }
        return {
          ok: false,
          status: 'error',
          currentVersion,
          releasesUrl,
          error: err?.message || '检查更新失败，请检查网络连接。',
        };
      }
    })().finally(() => {
      checkInFlight = null;
    });

    return await checkInFlight;
  }

  async function installUpdate() {
    if (installInFlight) return await installInFlight;

    installInFlight = (async () => {
      const checkRes = await checkForUpdates({ manual: false });
      if (!checkRes.ok) {
        return { ok: false, error: checkRes.error || '无法获取最新版本信息' };
      }
      if (checkRes.status !== 'available') {
        return { ok: true, alreadyCurrent: true, version: checkRes.currentVersion };
      }
      if (!checkRes.downloadUrl) {
        return { ok: false, error: '未找到可用的更新压缩包下载地址，请前往 GitHub Releases 手动下载。' };
      }

      const { repoSlug } = getInfo();
      if (!isTrustedUrl(checkRes.downloadUrl, repoSlug)) {
        return { ok: false, error: '更新包下载地址未通过安全校验' };
      }

      // 若当前目录是 Git 仓库，先检查是否存在未提交修改，防止误覆盖开发工作区
      if (fs.existsSync(path.join(pluginRoot, '.git'))) {
        try {
          const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
            cwd: pluginRoot,
            windowsHide: true,
            timeout: 8000,
          });
          if (stdout.trim()) {
            return {
              ok: false,
              error: '当前插件目录包含未提交的 Git 修改，已跳过自动覆盖；请先提交代码或使用 git pull 更新。',
            };
          }
        } catch {}
      }

      let tmpDir = null;
      try {
        const dlRes = await fetcher(checkRes.downloadUrl, {
          headers: { 'User-Agent': `agy-colab-panel/${checkRes.currentVersion}` },
          redirect: 'follow',
          signal: AbortSignal.timeout(90_000),
        });
        if (!dlRes.ok) {
          try { await dlRes.body?.cancel?.(); } catch {}
          throw new Error(`下载更新包失败 (HTTP ${dlRes.status})`);
        }
        if (dlRes.url && !isTrustedUrl(dlRes.url)) {
          try { await dlRes.body?.cancel?.(); } catch {}
          throw new Error('更新包重定向域名不受信任');
        }

        const buf = await readBufferWithLimit(dlRes, MAX_ZIP_BYTES);
        if (checkRes.sha256) {
          const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
          if (actualSha !== checkRes.sha256.toLowerCase()) {
            throw new Error('更新包 SHA-256 完整性校验未通过');
          }
        }

        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-upd-'));
        const zipPath = path.join(tmpDir, 'release.zip');
        const extractDir = path.join(tmpDir, 'extracted');
        fs.mkdirSync(extractDir, { recursive: true });
        fs.writeFileSync(zipPath, buf);

        await extractZipArchive(zipPath, extractDir);

        const extractedRoot = findPluginRootInExtracted(extractDir);
        if (!extractedRoot) {
          throw new Error('解压后的更新包结构无效（未找到 plugin.json）');
        }

        const nextManifest = readPluginManifest(extractedRoot);
        if (nextManifest.name !== 'agy-colab-panel') {
          throw new Error(`插件标识不匹配 (${nextManifest.name})`);
        }

        const entries = fs.readdirSync(extractedRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name === '.git' || entry.name === 'client_secret.json') continue;
          const src = path.join(extractedRoot, entry.name);
          const dest = path.join(pluginRoot, entry.name);
          fs.cpSync(src, dest, { recursive: true, force: true });
        }

        saveCache({
          checkedAt: Date.now(),
          result: {
            ...checkRes,
            status: 'current',
            currentVersion: checkRes.latestVersion,
            canInstall: false,
          },
        });

        setTimeout(() => {
          process.exit(0);
        }, 650).unref();

        return {
          ok: true,
          updated: true,
          version: checkRes.latestVersion,
          restarting: true,
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || '自动安装更新失败，请前往 GitHub Releases 手动下载覆盖。',
        };
      } finally {
        if (tmpDir) {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        }
      }
    })().finally(() => {
      installInFlight = null;
    });

    return await installInFlight;
  }

  return {
    getInfo,
    checkForUpdates,
    installUpdate,
  };
}
