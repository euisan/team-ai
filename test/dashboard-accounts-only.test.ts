import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureDashboard } from '../src/capture.js';
import { stripAnsi } from '../src/columns.js';
import { buildFrame } from '../src/frame.js';
import { loadConfig, loadState } from '../src/storage.js';
import type { PersistedState, StoredAccount, TeamAIConfig } from '../src/types.js';

// Synthetic accounts and a state.json that also carries legacy readings for
// non-relayed agents: the dashboard must draw only the relayed Claude and
// Codex account boxes, even when an older state file still has those fields.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const account = (provider: 'claude' | 'codex', label: string, enabled = true): StoredAccount => ({
  id: label, provider, label, enabled, priority: null, credentialId: `cred-${label}`, createdAt: '2026-01-01T00:00:00Z',
});
const config: TeamAIConfig = {
  version: 1,
  proxy: { host: '127.0.0.1', claudePort: 3456, codexPort: 3457, clientToken: 'synthetic-token' },
  switchThreshold: 0.98,
  maxConcurrentPerAccount: 16,
  accounts: [
    account('claude', 'claude-one@example.com'),
    account('claude', 'claude-two@example.com'),
    account('codex', 'codex-one@example.com'),
    account('codex', 'codex-two@example.com'),
  ],
};

function fakeState(now: number): Record<string, unknown> {
  const measured = (windows: Record<string, unknown>, usage: number | null = null) => ({
    usage, resetsAt: null, cooldownUntil: null, lastUsed: null, error: null,
    measuredAt: now - 60_000, windows,
  });
  return {
    version: 1,
    accounts: {
      'cred-claude-one@example.com': measured({ '5h': { usage: 0.2, resetsAt: now + 2 * HOUR }, '7d': { usage: 0.4, resetsAt: now + 3 * DAY }, '7d_oi': { usage: 0.1, resetsAt: now + 3 * DAY } }, 0.4),
      'cred-claude-two@example.com': measured({ '5h': { usage: 0.7, resetsAt: now + 2 * HOUR }, '7d': { usage: 0.8, resetsAt: now + 4 * DAY } }, 0.8),
      'cred-codex-one@example.com': measured({ primary: { usage: 0.3, resetsAt: now + 3 * HOUR, minutes: 300 }, secondary: { usage: 0.6, resetsAt: now + 5 * DAY, minutes: 10080 } }, 0.6),
      'cred-codex-two@example.com': measured({ primary: { usage: 0.1, resetsAt: now + 6 * DAY, minutes: 10080 } }, 0.1),
    },
    // A state file written by an older build can still contain these keys;
    // they must not bring back any box or row on the dashboard.
    external: {
      antigravity: { provider: 'antigravity', status: 'ok', identity: null, measuredAt: now, lastOkAt: now, note: null, groups: [{ name: 'Gemini 3 Pro', windows: [{ label: '5h', minutes: 300, usedPercent: 20, resetsAt: now + HOUR }, { label: 'wk', minutes: 10080, usedPercent: 55, resetsAt: now + 3 * DAY }] }] },
      opencodeGo: { provider: 'opencodeGo', status: 'ok', identity: null, measuredAt: now, lastOkAt: now, note: null, groups: [{ name: 'OpenCode Go', windows: [{ label: '30d', minutes: 43200, usedPercent: 33, resetsAt: now + 15 * DAY }] }] },
      grok: { provider: 'grok', status: 'ok', identity: null, measuredAt: now, lastOkAt: now, note: null, groups: [{ name: 'Grok', windows: [{ label: 'wk', minutes: 10080, usedPercent: 25, resetsAt: now + 3 * DAY }] }] },
    },
    events: [
      { at: now - 120_000, message: 'Claude POST /v1/messages → claude-one@example.com 200' },
      { at: now - 60_000, message: 'Codex POST /v1/responses → codex-one@example.com 200' },
    ],
  };
}

async function seed(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'teamai-accounts-only-'));
  await writeFile(join(root, 'config.json'), JSON.stringify(config));
  await writeFile(join(root, 'state.json'), JSON.stringify(fakeState(Date.now())));
  return root;
}

const EXTERNAL_TEXT = /Other agents|Antigravity|OpenCode|Grok|Command Code|Gemini|30d/i;

test('dashboard capture from a fake state file shows only Claude and Codex account boxes', async () => {
  const root = await seed();
  process.env.TEAMAI_HOME = root;
  try {
    const result = await captureDashboard({ level: 'none', width: 160 });
    const plain = stripAnsi(await readFile(result.text, 'utf8'));
    const lines = plain.trimEnd().split('\n');
    const boxes = lines.filter((line) => line.includes('┌─')).map((line) => line.replace(/^.*┌─ /, '').replace(/ ─.*$/, ''));
    assert.deepEqual(boxes, ['Claude accounts (2)', 'Codex accounts (2)']);
    for (const label of ['claude-one@example.com', 'claude-two@example.com', 'codex-one@example.com', 'codex-two@example.com']) assert.ok(plain.includes(label), `missing ${label}`);
    assert.doesNotMatch(plain, EXTERNAL_TEXT);
    assert.match(plain, /5h session.*7d.*7d Fable/);
    assert.match(plain, /claude-one@example\.com/);
    assert.match(plain, /codex-one@example\.com/);
    assert.match(plain, /Claude POST \/v1\/messages/);
    assert.match(plain, /Codex POST \/v1\/responses/);
    // The text and PNG pair is written as a capture.
    const png = await readFile(result.png);
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  } finally { delete process.env.TEAMAI_HOME; await rm(root, { recursive: true, force: true }); }
});

test('the narrow dashboard shows only the Claude and Codex section rules beside the fake state file', async () => {
  const root = await seed();
  process.env.TEAMAI_HOME = root;
  try {
    const loadedConfig = await loadConfig();
    const loadedState = await loadState();
    const lines = buildFrame(loadedConfig, loadedState, { width: 46, height: 30, selectedId: 'cred-claude-one@example.com', mode: 'normal', message: '', sortByHeadroom: false }).map(stripAnsi);
    const rules = lines.filter((line) => line.startsWith('─ '));
    assert.equal(rules.length, 3);
    assert.ok(rules[0]!.startsWith('─ Claude 2') && /5h +7d +F/.test(rules[0]!));
    assert.ok(rules[1]!.startsWith('─ Codex 2') && /5h +7d/.test(rules[1]!));
    assert.ok(rules[2]!.startsWith('─ Activity'));
    assert.ok(lines.some((line) => line.includes('claude-one')));
    assert.ok(lines.some((line) => line.includes('codex-one')));
    for (const line of lines) assert.doesNotMatch(line, EXTERNAL_TEXT);
  } finally { delete process.env.TEAMAI_HOME; await rm(root, { recursive: true, force: true }); }
});

test('the fake state object itself only has Claude and Codex account keys', () => {
  const state = fakeState(Date.now()) as unknown as PersistedState;
  assert.deepEqual(Object.keys(state.accounts).sort(), [
    'cred-claude-one@example.com', 'cred-claude-two@example.com', 'cred-codex-one@example.com', 'cred-codex-two@example.com',
  ].sort());
});
