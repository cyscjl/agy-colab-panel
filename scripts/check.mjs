import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildInjectedScript } from '../sidecars/colab/native-overview.mjs';
import { parseSemver } from '../sidecars/colab/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const errors = [];

function assert(cond, message) {
  if (!cond) errors.push(message);
}

function readJson(relPath) {
  const fullPath = path.join(ROOT, relPath);
  if (!fs.existsSync(fullPath)) {
    errors.push(`Missing required file: ${relPath}`);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in ${relPath}: ${err.message}`);
    return null;
  }
}

function walkMjsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMjsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

// 1. Manifest & metadata consistency checks
const pluginManifest = readJson('plugin.json');
const rootPkg = readJson('package.json');
const sidecarPkg = readJson('sidecars/colab/package.json');
const sidecarManifest = readJson('sidecars/colab/sidecar.json');
const mcpConfig = readJson('mcp_config.json');

if (pluginManifest) {
  assert(pluginManifest.name === 'agy-colab-panel', `plugin.json name must be "agy-colab-panel", got "${pluginManifest.name}"`);
  assert(Boolean(parseSemver(pluginManifest.version)), `plugin.json version is not valid semver: "${pluginManifest.version}"`);
  assert(
    typeof pluginManifest.logo === 'string' && fs.existsSync(path.join(ROOT, pluginManifest.logo)),
    `plugin.json logo missing on disk: "${pluginManifest.logo}"`
  );
}

if (pluginManifest && sidecarPkg) {
  assert(
    sidecarPkg.version === pluginManifest.version,
    `Version mismatch: sidecars/colab/package.json (${sidecarPkg.version}) !== plugin.json (${pluginManifest.version})`
  );
  assert(sidecarPkg.type === 'module', 'sidecars/colab/package.json must set "type": "module"');
}

if (pluginManifest && rootPkg) {
  assert(
    rootPkg.version === pluginManifest.version,
    `Version mismatch: package.json (${rootPkg.version}) !== plugin.json (${pluginManifest.version})`
  );
}

if (sidecarManifest) {
  assert(sidecarManifest.command === 'node', 'sidecar.json command must be "node"');
  assert(Array.isArray(sidecarManifest.args) && sidecarManifest.args.length > 0, 'sidecar.json args must be non-empty');
  if (Array.isArray(sidecarManifest.args) && sidecarManifest.args[0]) {
    const entryPath = path.join(ROOT, 'sidecars/colab', sidecarManifest.args[0]);
    assert(fs.existsSync(entryPath), `sidecar.json entry script missing: ${sidecarManifest.args[0]}`);
  }
  assert(sidecarManifest.has_web_ui === true, 'sidecar.json has_web_ui must be true');
}

if (mcpConfig) {
  const srv = mcpConfig?.mcpServers?.['agy-colab-panel-sniper'];
  assert(Boolean(srv && srv.command === 'node'), 'mcp_config.json must define mcpServers.agy-colab-panel-sniper');
}

// 2. Skill frontmatter check
const skillPath = path.join(ROOT, 'skills/colab-sniper/SKILL.md');
if (!fs.existsSync(skillPath)) {
  errors.push('Missing required file: skills/colab-sniper/SKILL.md');
} else {
  const skillRaw = fs.readFileSync(skillPath, 'utf8');
  assert(/^---\r?\n[\s\S]*?\bname:\s*colab-sniper\b[\s\S]*?\bdescription:[\s\S]*?\r?\n---/.test(skillRaw), 'SKILL.md missing valid YAML frontmatter');
}

// 3. Syntax check all .mjs files with node --check
const mjsFiles = walkMjsFiles(ROOT);
assert(mjsFiles.length > 0, 'No .mjs files found to check');
for (const file of mjsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`Syntax error in ${path.relative(ROOT, file)}: ${err.stderr?.toString() || err.message}`);
  }
}

// 4. Validate inline <script> blocks in sidecars/colab/index.html
const indexHtmlPath = path.join(ROOT, 'sidecars/colab/index.html');
const html = fs.readFileSync(indexHtmlPath, 'utf8');
const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
assert(scriptMatches.length > 0, 'No inline <script> tags found in sidecars/colab/index.html');
scriptMatches.forEach((m, idx) => {
  const code = m[1];
  if (!code.trim()) return;
  try {
    new vm.Script(code, { filename: `sidecars/colab/index.html#script-${idx + 1}` });
  } catch (err) {
    errors.push(`Syntax error in index.html <script> #${idx + 1}: ${err.message}`);
  }
});

// 5. Validate dynamically generated native-overview injected script
try {
  const injected = buildInjectedScript('https://127.0.0.1:443');
  new vm.Script(injected, { filename: 'native-overview:injected.js' });
} catch (err) {
  errors.push(`Syntax error in native-overview injected script: ${err.message}`);
}

// 6. Guard against accidentally tracked secret/runtime files
const forbiddenFiles = ['client_secret.json', 'token.json', 'accounts.json', 'config.json', 'bridge.json'];
if (fs.existsSync(path.join(ROOT, '.git'))) {
  try {
    const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const rel of tracked) {
      const base = path.basename(rel).toLowerCase();
      if (forbiddenFiles.includes(base)) {
        errors.push(`Sensitive runtime file must not be tracked in git: ${rel}`);
      }
    }
  } catch {}
}

if (errors.length > 0) {
  console.error('Verification failed with the following error(s):');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `Check passed: ${mjsFiles.length} .mjs files, ${scriptMatches.length} HTML script block(s), injected overview script, and plugin manifests (v${pluginManifest.version}).`
);
