import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountPool } from '../src/account-pool.js';
import { providers } from '../src/providers.js';
import { defaultConfig, loadConfig, loadState, saveConfig, saveState } from '../src/storage.js';
import type { OAuthCredential, PersistedState, StoredAccount } from '../src/types.js';

// The workspace's bridge scripts (teamai_state.py, called by agent-usage-check)
// read config.json and state.json directly. These fields are their contract:
// changing a name, dropping a key, or nesting a window differently would make
// Claude and Codex usage look unmeasured there.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.now();

const stored = (provider: 'claude' | 'codex', id: string): StoredAccount => ({
  id, provider, label: `${id}@example.com`, enabled: true, priority: null,
  credentialId: `${provider}:${id}`, createdAt: '2026-01-01T00:00:00Z',
});
const credential = (id: string): OAuthCredential => ({
  accessToken: `synthetic-${id}`, refreshToken: null, expiresAt: now + DAY, accountId: id,
});

test('state.json keeps the Claude and Codex fields read by teamai_state.py and agent-usage-check', async () => {
  const claude = stored('claude', 'claude-one');
  const codex = stored('codex', 'codex-one');
  const seeded: PersistedState = {
    version: 1,
    accounts: {
      [claude.credentialId]: {
        usage: 0.5,
        resetsAt: now + 2 * HOUR,
        windows: {
          '5h': { usage: 0.4, resetsAt: now + 2 * HOUR },
          '7d': { usage: 0.5, resetsAt: now + 3 * DAY },
          '7d_oi': { usage: 0.2, resetsAt: now + 3 * DAY },
        },
        measuredAt: now - 60_000,
        lastUsed: now - 30_000,
        cooldownUntil: now + 10 * 60_000,
        cooldownReason: 'quota',
        cooldownAt: now - 60_000,
        error: null,
      },
      [codex.credentialId]: {
        usage: 0.75,
        resetsAt: now + 4 * HOUR,
        windows: {
          primary: { usage: 0.3, resetsAt: now + 4 * HOUR, minutes: 300 },
          secondary: { usage: 0.75, resetsAt: now + 4 * DAY, minutes: 10080 },
        },
        measuredAt: now - 120_000,
        lastUsed: now - 90_000,
        cooldownUntil: null,
        error: null,
      },
    },
  };
  const credentials = { [claude.credentialId]: credential(claude.id), [codex.credentialId]: credential(codex.id) };
  const pools = [
    new AccountPool(providers.claude, [claude], credentials, seeded),
    new AccountPool(providers.codex, [codex], credentials, seeded),
  ];
  const exported: PersistedState = { version: 1, accounts: {} };
  for (const pool of pools) pool.exportState(exported);
  await saveState(exported);
  const loaded = await loadState();
  const raw = JSON.parse(JSON.stringify(loaded)) as { accounts: Record<string, Record<string, unknown>> };

  const claudeSaved = raw.accounts[claude.credentialId]!;
  assert.equal(typeof claudeSaved.usage, 'number');
  assert.equal(typeof claudeSaved.resetsAt, 'number');
  assert.equal(typeof claudeSaved.measuredAt, 'number');
  assert.equal(typeof claudeSaved.lastUsed, 'number');
  assert.equal(typeof claudeSaved.cooldownUntil, 'number');
  assert.equal(typeof claudeSaved.error, 'object'); // null is preserved as an explicit key
  assert.ok(Object.hasOwn(claudeSaved, 'error'));
  const claudeWindows = claudeSaved.windows as Record<string, { usage: number | null; resetsAt: number | null }>;
  assert.deepEqual(Object.keys(claudeWindows).sort(), ['5h', '7d', '7d_oi']);
  for (const key of ['5h', '7d', '7d_oi']) {
    assert.equal(typeof claudeWindows[key]!.usage, 'number', `${key} usage`);
    assert.equal(typeof claudeWindows[key]!.resetsAt, 'number', `${key} resetsAt`);
  }

  const codexSaved = raw.accounts[codex.credentialId]!;
  assert.equal(typeof codexSaved.usage, 'number');
  assert.equal(typeof codexSaved.resetsAt, 'number');
  assert.equal(typeof codexSaved.measuredAt, 'number');
  assert.equal(typeof codexSaved.lastUsed, 'number');
  assert.ok(Object.hasOwn(codexSaved, 'cooldownUntil'));
  assert.ok(Object.hasOwn(codexSaved, 'error'));
  const codexWindows = codexSaved.windows as Record<string, { usage: number | null; resetsAt: number | null; minutes?: number | null }>;
  assert.deepEqual(Object.keys(codexWindows).sort(), ['primary', 'secondary']);
  assert.equal(codexWindows.primary!.minutes, 300);
  assert.equal(codexWindows.secondary!.minutes, 10080);
  for (const key of ['primary', 'secondary']) {
    assert.equal(typeof codexWindows[key]!.usage, 'number', `${key} usage`);
    assert.equal(typeof codexWindows[key]!.resetsAt, 'number', `${key} resetsAt`);
  }
});

test('config.json keeps the account fields teamai_state.py matches against state.json', async () => {
  const config = defaultConfig();
  config.accounts = [stored('claude', 'claude-one'), stored('codex', 'codex-one')];
  config.accounts[0]!.priority = 2;
  config.accounts[1]!.enabled = false;
  await saveConfig(config);
  const loaded = await loadConfig();
  assert.equal(loaded.accounts.length, 2);
  for (const account of loaded.accounts) {
    assert.equal(typeof account.id, 'string');
    assert.ok(account.provider === 'claude' || account.provider === 'codex');
    assert.equal(typeof account.label, 'string');
    assert.equal(typeof account.enabled, 'boolean');
    assert.ok(account.priority === null || typeof account.priority === 'number');
    assert.equal(typeof account.credentialId, 'string');
  }
  assert.equal(loaded.accounts[0]!.priority, 2);
  assert.equal(loaded.accounts[1]!.enabled, false);
});
