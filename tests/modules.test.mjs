import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  injectDebugArg,
  patchDesktopEntry,
  removeDebugArg,
  unpatchDesktopEntry,
} from '../sidecars/colab/overview-launcher.mjs';
import {
  isValidProxyBypass,
  isValidProxyUrl,
  maskProxyUrl,
  normalizeProxyBypass,
  normalizeProxyUrl,
} from '../sidecars/colab/proxy.mjs';
import { compareSemver, parseSemver } from '../sidecars/colab/updater.mjs';
import { extractChangelogSection } from '../scripts/extract-changelog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('updater semver parsing and comparison', () => {
  assert.deepEqual(parseSemver('v1.4.0'), { major: 1, minor: 4, patch: 0, pre: [] });
  assert.equal(parseSemver('invalid'), null);
  assert.equal(compareSemver('1.4.0', '1.3.0'), 1);
  assert.equal(compareSemver('v1.4.0', '1.4.0'), 0);
  assert.equal(compareSemver('1.4.0-beta.1', '1.4.0'), -1);
  assert.equal(compareSemver('1.4.0-beta.2', '1.4.0-beta.1'), 1);
});

test('overview-launcher debug flag injection and desktop entry patching are reversible', () => {
  assert.equal(injectDebugArg(''), '--remote-debugging-port=0');
  assert.equal(injectDebugArg('--foo'), '--foo --remote-debugging-port=0');
  assert.equal(injectDebugArg('--remote-debugging-port=9222'), '--remote-debugging-port=9222');
  assert.equal(removeDebugArg('--foo --remote-debugging-port=0 --bar'), '--foo --bar');

  const desktop = '[Desktop Entry]\nName=Antigravity\nExec=/usr/bin/antigravity %F\n';
  const patched = patchDesktopEntry(desktop);
  assert.equal(patched.changed, true);
  assert.ok(patched.content.includes('--remote-debugging-port=0'));

  const unpatched = unpatchDesktopEntry(patched.content);
  assert.equal(unpatched.changed, true);
  assert.equal(unpatched.content, desktop);
});

test('proxy URL validation, normalization, masking, and bypass rules', () => {
  assert.equal(isValidProxyUrl('http://127.0.0.1:7897'), true);
  assert.equal(isValidProxyUrl('socks5://user:secret@127.0.0.1:1080'), true);
  assert.equal(isValidProxyUrl('ftp://127.0.0.1:21'), false);
  assert.equal(normalizeProxyUrl(' http://127.0.0.1:7890/ '), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), null);
  assert.equal(maskProxyUrl('http://alice:supersecret@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');

  assert.equal(isValidProxyBypass('localhost,127.0.0.1,::1'), true);
  const bypass = normalizeProxyBypass(' localhost ; 127.0.0.1 , example.local , localhost ');
  assert.ok(bypass.includes('localhost'));
  assert.ok(bypass.includes('127.0.0.1'));
  assert.ok(bypass.includes('::1'));
  assert.ok(bypass.includes('example.local'));
});

test('mcp-server exposes all 8 expected tools including multi-account switch', () => {
  const src = fs.readFileSync(path.join(ROOT, 'sidecars/colab/mcp-server.mjs'), 'utf8');
  const expectedTools = [
    'colab_panel_overview',
    'colab_accounts_switch',
    'colab_panel_specs',
    'colab_sniper_start',
    'colab_sniper_stop',
    'colab_sniper_status',
    'colab_runtime_keepalive',
    'colab_runtime_delete',
  ];
  for (const tool of expectedTools) {
    assert.ok(src.includes(`name: '${tool}'`), `Expected MCP tool "${tool}" to be defined`);
  }
});

test('extractChangelogSection extracts matching version notes from CHANGELOG.md', () => {
  const md = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  const section = extractChangelogSection(md, `v${manifest.version}`);
  assert.ok(section.length > 20, `Expected non-empty changelog section for v${manifest.version}`);
  assert.ok(!section.includes('## [1.3.0]'), 'Extracted section must not bleed into previous version');
});

test('OAuth callback server caches bound redirect URI and deduplicates repeated callbacks', () => {
  const src = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  assert.ok(src.includes('boundRedirectUri'), 'Expected boundRedirectUri closure cache in startOAuthFlow');
  assert.ok(src.includes('callbackResultPromise'), 'Expected callbackResultPromise idempotency guard');
  assert.ok(!/const addr = server\.address\(\);\s*const redirectUri = `http:\/\/127\.0\.0\.1:\$\{addr\.port\}/.test(src));
});
