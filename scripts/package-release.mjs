import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');

const INCLUDE_TOP_LEVEL = [
  'plugin.json',
  'mcp_config.json',
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'assets',
  'sidecars',
  'skills',
];

const EXCLUDE_BASENAMES = new Set([
  'client_secret.json',
  'token.json',
  'accounts.json',
  'config.json',
  'bridge.json',
  'overview-embed.json',
  'update-check.json',
  '.DS_Store',
  'Thumbs.db',
]);

function shouldCopy(srcPath) {
  const base = path.basename(srcPath);
  if (EXCLUDE_BASENAMES.has(base)) return false;
  if (base.endsWith('.log') || base.endsWith('.tmp') || base.endsWith('.zip')) return false;
  return true;
}

function collectFiles(dir, baseDir = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, baseDir, out);
    else if (entry.isFile()) out.push(path.relative(baseDir, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

function createZip(stagingDir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-ChildItem -LiteralPath $env:PKG_STAGE | Compress-Archive -DestinationPath $env:PKG_ZIP -Force',
      ],
      {
        env: { ...process.env, PKG_STAGE: stagingDir, PKG_ZIP: zipPath },
        stdio: 'pipe',
      }
    );
    return;
  }

  try {
    execFileSync('zip', ['-rq', zipPath, '.'], { cwd: stagingDir, stdio: 'pipe' });
  } catch {
    execFileSync(
      'python3',
      [
        '-c',
        'import os, sys, zipfile; root, out = sys.argv[1], sys.argv[2]\nwith zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:\n  for dp, _, fns in os.walk(root):\n    for fn in sorted(fns):\n      p = os.path.join(dp, fn)\n      zf.write(p, os.path.relpath(p, root))',
        stagingDir,
        zipPath,
      ],
      { stdio: 'pipe' }
    );
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-pkg-'));
const stagingDir = path.join(tmpRoot, 'stage');
fs.mkdirSync(stagingDir, { recursive: true });

try {
  for (const rel of INCLUDE_TOP_LEVEL) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(stagingDir, rel);
    fs.cpSync(src, dest, { recursive: true, filter: shouldCopy });
  }

  const packagedFiles = collectFiles(stagingDir);
  const required = ['plugin.json', 'mcp_config.json', 'sidecars/colab/main.mjs', 'sidecars/colab/sidecar.json'];
  for (const req of required) {
    if (!packagedFiles.includes(req)) {
      throw new Error(`Packaged archive is missing required file: ${req}`);
    }
  }

  const outDir = dryRun ? tmpRoot : path.join(ROOT, 'dist');
  const zipPath = path.join(outDir, 'agy-colab-panel.zip');
  createZip(stagingDir, zipPath);

  const zipBuf = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

  if (!dryRun) {
    fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), `${sha256}  agy-colab-panel.zip\n`, 'utf8');
  }

  console.log(
    `${dryRun ? '[dry-run] ' : ''}Packaged agy-colab-panel v${manifest.version}: ${packagedFiles.length} files, ${(zipBuf.length / 1024).toFixed(1)} KiB, sha256=${sha256}`
  );
  if (!dryRun) {
    console.log(`Output: ${path.relative(ROOT, zipPath)}`);
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
