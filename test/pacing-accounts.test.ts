import assert from 'node:assert/strict';
import test from 'node:test';
import { accountLines } from '../src/accounts-report.js';
import { stripAnsi } from '../src/columns.js';
import { buildFrame } from '../src/frame.js';
import { formatPace, windowDeviation } from '../src/pacing.js';
import type { PersistedState, StoredAccount, TeamAIConfig } from '../src/types.js';

const DAY = 86_400_000; const WEEK = 7 * DAY;
const NOW = 1_800_000_000_000;

// Pace = used share minus the share of the window that has passed.
test('pace: half the week gone and 50% used is 0%p, 0% is -50%p, 100% is +50%p', () => {
  const resetsAt = NOW + 3.5 * DAY;
  assert.equal(formatPace(windowDeviation(0.5, resetsAt, WEEK, NOW)), '0%p');
  assert.equal(formatPace(windowDeviation(0, resetsAt, WEEK, NOW)), '-50%p');
  assert.equal(formatPace(windowDeviation(1, resetsAt, WEEK, NOW)), '+50%p');
});

test('window boundaries: nothing elapsed is the usage itself, all but elapsed is usage minus 100', () => {
  assert.equal(formatPace(windowDeviation(0.3, NOW + WEEK, WEEK, NOW)), '+30%p');
  // A reset further away than one window is still a window that has not begun.
  assert.equal(formatPace(windowDeviation(0.3, NOW + 2 * WEEK, WEEK, NOW)), '+30%p');
  assert.equal(formatPace(windowDeviation(0.4, NOW + 1, WEEK, NOW)), '-60%p');
  assert.equal(formatPace(windowDeviation(1, NOW + 1, WEEK, NOW)), '0%p');
});

test('no information is n/a: no usage, no reset, or a reset that has already passed', () => {
  assert.equal(windowDeviation(null, NOW + DAY, WEEK, NOW), null);
  assert.equal(windowDeviation(undefined, NOW + DAY, WEEK, NOW), null);
  assert.equal(windowDeviation(0.5, null, WEEK, NOW), null);
  assert.equal(windowDeviation(0.5, NOW, WEEK, NOW), null);
  assert.equal(windowDeviation(0.5, NOW - DAY, WEEK, NOW), null);
  assert.equal(formatPace(null), 'n/a');
});

const account = (provider: 'claude' | 'codex', label: string): StoredAccount => ({ id: label, provider, label, enabled: true, priority: null, credentialId: `cred-${label}`, createdAt: '2026-01-01T00:00:00Z' });
const config: TeamAIConfig = { version: 1, proxy: { host: '127.0.0.1', claudePort: 3456, codexPort: 3457, clientToken: 't' }, switchThreshold: 0.98, maxConcurrentPerAccount: 3,
  accounts: [account('claude', 'alice@example.com'), account('claude', 'bare@example.com'), account('codex', 'carol@example.com')] };
const state = (now: number): PersistedState => ({
  version: 1,
  accounts: {
    // Half the week gone, 80% used: +30.
    'cred-alice@example.com': { usage: 0.8, resetsAt: null, cooldownUntil: null, lastUsed: null, error: null, windows: { '5h': { usage: 0.1, resetsAt: now + 3_600_000 }, '7d': { usage: 0.8, resetsAt: now + 3.5 * DAY } } },
    'cred-bare@example.com': { usage: null, resetsAt: null, cooldownUntil: null, lastUsed: null, error: null, windows: {} },
    'cred-carol@example.com': { usage: 0.2, resetsAt: null, cooldownUntil: null, lastUsed: null, error: null, windows: { secondary: { usage: 0.2, resetsAt: now + 3.5 * DAY, minutes: 10_080 } } },
  },
});

test('teamai accounts: every relayed Claude and Codex account carries a pace column', () => {
  const lines = accountLines(config, state(NOW), undefined, NOW).map(stripAnsi);
  const line = (needle: string): string => lines.find((l) => l.includes(needle)) ?? assert.fail(`no line with ${needle}: ${lines.join('\n')}`);
  assert.match(line('alice@'), /80%.*\+30%p/);
  assert.match(line('bare@'), /unknown.*n\/a/);
  assert.match(line('carol@'), /20%.*-30%p/);
  assert.equal(lines.length, 3);
});

test('teamai accounts keeps its leading columns and a provider filter lists only that provider', () => {
  const lines = accountLines(config, state(NOW), 'claude', NOW).map(stripAnsi);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^claude {2}on {6}80% auto alice@example\.com/);
});

test('dashboard: Claude and Codex accounts without a weekly window show n/a in the pace column', () => {
  const now = Date.now();
  const lines = buildFrame(config, state(now), { width: 160, selectedId: 'cred-alice@example.com', mode: 'normal', message: '', sortByHeadroom: false }).map(stripAnsi);
  const row = (needle: string): string => lines.find((l) => l.includes(needle) && !l.startsWith('┌')) ?? assert.fail(`no row with ${needle}`);
  assert.match(row('alice@'), /\+30%p/);
  assert.match(row('bare@'), /n\/a/);
});
