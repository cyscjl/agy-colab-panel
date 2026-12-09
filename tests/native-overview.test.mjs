import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  INJECTED_SCRIPT_VERSION,
  buildInjectedScript,
  isHubTarget,
  isLoopbackPage,
  parseDevToolsPort,
} from '../sidecars/colab/native-overview.mjs';

test('parseDevToolsPort parses valid port files and rejects invalid lines', () => {
  assert.equal(parseDevToolsPort('9222\n/devtools/browser/abc'), 9222);
  assert.equal(parseDevToolsPort('51234\r\n/devtools/browser/xyz\r\n'), 51234);
  assert.equal(parseDevToolsPort('0\n'), null);
  assert.equal(parseDevToolsPort('70000\n'), null);
  assert.equal(parseDevToolsPort('not-a-port'), null);
  assert.equal(parseDevToolsPort(''), null);
});

test('isLoopbackPage accepts https and http loopback pages only', () => {
  assert.equal(isLoopbackPage({ type: 'page', url: 'https://127.0.0.1:42000/c/123' }), true);
  assert.equal(isLoopbackPage({ type: 'page', url: 'http://localhost:3000/workspace' }), true);
  assert.equal(isLoopbackPage({ type: 'page', url: 'https://[::1]:8443/c/abc' }), true);
  assert.equal(isLoopbackPage({ type: 'page', url: 'https://example.com/c/123' }), false);
  assert.equal(isLoopbackPage({ type: 'background_page', url: 'https://127.0.0.1:42000/' }), false);
});

test('isHubTarget matches Antigravity titles and evolving routes while excluding unrelated pages', () => {
  assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:9999/c/abc-123', title: 'Workspace' }), true);
  assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:9999/plugins', title: 'Extensions' }), true);
  assert.equal(isHubTarget({ type: 'page', url: 'http://localhost:9999/', title: 'Antigravity - My Project' }), true);
  assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:9999/', title: 'foo - Antigravity (SSH: box)' }), true);
  assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:9999/devtools', title: 'DevTools' }), false);
  assert.equal(isHubTarget({ type: 'page', url: 'https://github.com/cyscjl/agy-colab-panel', title: 'Antigravity' }), false);
});

test('buildInjectedScript emits valid JavaScript with resilient mount, composer, and CSS fallbacks', () => {
  const source = buildInjectedScript('https://127.0.0.1:443');
  assert.doesNotThrow(() => new vm.Script(source, { filename: 'native-overview-test.js' }));
  assert.match(source, new RegExp(INJECTED_SCRIPT_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(source.includes('findOverviewMountContainer'));
  assert.ok(source.includes('isValidVerticalPanelContainer'));
  assert.ok(source.includes('isInteractiveOrToolbar'));
  assert.ok(source.includes('findChatComposer'));
  assert.ok(source.includes('contenteditable'));
  assert.ok(source.includes('--cb-border: var(--border,'));
  assert.ok(source.includes('scheduleEnsureMounted'));
  assert.ok(source.includes('toggle-acc-menu'));
  assert.ok(source.includes('__cbInsideMount'));
  assert.ok(source.includes('toggle-keepalive'));
  assert.ok(source.includes('data-action="start-queue"'));
  assert.ok(!source.includes('data-action="save-config"'));
});
