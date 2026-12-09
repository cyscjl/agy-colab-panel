import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createAccountStore,
  decodeJwtEmail,
  deriveAccountLabel,
  escapeHtml,
  hasUsableAccountToken,
  normalizeAccountEntry,
  resolveAccountFromStore,
  writeJsonSafe,
} from '../sidecars/colab/accounts.mjs';

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-acc-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const storeApi = createAccountStore({
    accountsPath,
    tokenPath,
    defaultScope: 'openid https://www.googleapis.com/auth/userinfo.email',
  });
  return { dir, accountsPath, tokenPath, storeApi };
}

test('escapeHtml escapes all HTML special characters', () => {
  assert.equal(escapeHtml(`<script>"a" & 'b'</script>`), '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;');
  assert.equal(escapeHtml(null), '');
});

test('decodeJwtEmail extracts lowercase email from JWT payload', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ email: 'Alice.Test@Example.COM' })).toString('base64url');
  assert.equal(decodeJwtEmail(`${header}.${payload}.sig`), 'alice.test@example.com');
  assert.equal(decodeJwtEmail('invalid'), '');
});

test('deriveAccountLabel derives prefix from email', () => {
  assert.equal(deriveAccountLabel('Researcher@gmail.com'), 'researcher');
  assert.equal(deriveAccountLabel(''), 'Colab 账号');
});

test('writeJsonSafe handles rapid sequential writes cleanly without leftover tmp files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-write-test-'));
  try {
    const file = path.join(dir, 'state.json');
    for (let i = 0; i < 10; i++) {
      writeJsonSafe(file, { step: i });
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.step, 9);
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy token.json migrates automatically into accounts.json and hydrates email without duplicates', () => {
  const { dir, accountsPath, tokenPath, storeApi } = makeTempStore();
  try {
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        access_token: 'legacy-access',
        refresh_token: 'legacy-refresh',
        expiry_date: Date.now() + 3600_000,
      }),
      'utf8'
    );

    const migrated = storeApi.loadAccountsStore();
    assert.equal(migrated.accounts.length, 1);
    assert.equal(migrated.active_account_id, 'default');
    assert.equal(migrated.accounts[0].label, '默认账号');
    assert.equal(fs.existsSync(accountsPath), true);

    const hydrated = storeApi.hydrateLegacyAccountEmail('default', 'owner@gmail.com');
    assert.equal(hydrated.previousId, 'default');
    assert.equal(hydrated.account.id, 'owner@gmail.com');
    assert.equal(hydrated.account.email, 'owner@gmail.com');
    assert.equal(hydrated.account.label, 'owner');

    const reloaded = storeApi.loadAccountsStore();
    assert.equal(reloaded.accounts.length, 1);
    assert.equal(reloaded.active_account_id, 'owner@gmail.com');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveAccountFromStore supports exact, alias, trailing punctuation, local-part, and rejects ambiguous partials', () => {
  const store = {
    version: 1,
    active_account_id: 'alice@gmail.com',
    accounts: [
      normalizeAccountEntry({
        id: 'alice@gmail.com',
        email: 'alice@gmail.com',
        label: '主号',
        aliases: ['main', 'pro'],
        access_token: 'tok-a',
        refresh_token: 'ref-a',
      }),
      normalizeAccountEntry({
        id: 'bob.lab@example.com',
        email: 'bob.lab@example.com',
        label: '备用号',
        aliases: ['backup'],
        access_token: 'tok-b',
        refresh_token: 'ref-b',
      }),
      normalizeAccountEntry({
        id: 'bob.dev@example.com',
        email: 'bob.dev@example.com',
        label: '开发号',
        access_token: 'tok-c',
        refresh_token: 'ref-c',
      }),
    ],
  };

  assert.equal(resolveAccountFromStore(store, null)?.id, 'alice@gmail.com');
  assert.equal(resolveAccountFromStore(store, '主号。')?.id, 'alice@gmail.com');
  assert.equal(resolveAccountFromStore(store, 'BACKUP')?.id, 'bob.lab@example.com');
  assert.equal(resolveAccountFromStore(store, 'bob.dev')?.id, 'bob.dev@example.com');
  assert.equal(resolveAccountFromStore(store, '开发')?.id, 'bob.dev@example.com');
  // "bob" matches both bob.lab and bob.dev -> ambiguous -> null
  assert.equal(resolveAccountFromStore(store, 'bob'), null);
});

test('multi-account upsert, switch, remove, and legacy token.json mirror sync', () => {
  const { dir, tokenPath, storeApi } = makeTempStore();
  try {
    storeApi.upsertAccount({
      id: 'a@example.com',
      email: 'a@example.com',
      label: 'A',
      access_token: 'tok-a',
      refresh_token: 'ref-a',
      expiry_date: Date.now() + 60_000,
    });
    storeApi.upsertAccount({
      id: 'b@example.com',
      email: 'b@example.com',
      label: 'B',
      access_token: 'tok-b',
      refresh_token: 'ref-b',
      expiry_date: Date.now() + 60_000,
    });

    assert.equal(storeApi.getActiveAccount()?.id, 'b@example.com');
    assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).access_token, 'tok-b');

    storeApi.setActiveAccount('a');
    assert.equal(storeApi.getActiveAccount()?.id, 'a@example.com');
    assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).access_token, 'tok-a');

    const { removed, store } = storeApi.removeAccount('a@example.com');
    assert.equal(removed?.id, 'a@example.com');
    assert.equal(store.active_account_id, 'b@example.com');
    assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).access_token, 'tok-b');

    storeApi.clearAllTokens();
    assert.equal(hasUsableAccountToken(storeApi.getActiveAccount()), false);
    assert.equal(fs.existsSync(tokenPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('per-account custom OAuth credentials persist and survive clearGlobalBoundTokens', () => {
  const { dir, storeApi } = makeTempStore();
  try {
    storeApi.upsertAccount({
      id: 'shared@example.com',
      email: 'shared@example.com',
      label: 'Shared',
      access_token: 'tok-shared',
      refresh_token: 'ref-shared',
      expiry_date: Date.now() + 60_000,
    });
    storeApi.upsertAccount({
      id: 'custom@example.com',
      email: 'custom@example.com',
      label: 'Custom',
      client_id: 'custom-client-123.apps.googleusercontent.com',
      client_secret: 'GOCSPX-custom',
      quota_project_id: 'proj-custom',
      access_token: 'tok-custom',
      refresh_token: 'ref-custom',
      expiry_date: Date.now() + 60_000,
    });

    const cleared = storeApi.clearGlobalBoundTokens();
    assert.deepEqual(cleared, ['shared@example.com']);

    const sharedAcc = storeApi.resolveAccount('shared@example.com');
    const customAcc = storeApi.resolveAccount('custom@example.com');
    assert.equal(hasUsableAccountToken(sharedAcc), false);
    assert.equal(hasUsableAccountToken(customAcc), true);
    assert.equal(customAcc.client_id, 'custom-client-123.apps.googleusercontent.com');
    assert.equal(customAcc.client_secret, 'GOCSPX-custom');
    assert.equal(customAcc.quota_project_id, 'proj-custom');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
