import assert from 'node:assert/strict';
import test from 'node:test';
import { accountLines } from '../src/accounts-report.js';
import { stripAnsi } from '../src/columns.js';
import { externalDeviation, type ExternalWindow } from '../src/external-usage.js';
import { buildFrame } from '../src/frame.js';
import { formatPace, windowDeviation } from '../src/pacing.js';
import type { PersistedState, StoredAccount, TeamAIConfig } from '../src/types.js';

const DAY = 86_400_000; const MONTH = 30 * DAY;
const NOW = 1_800_000_000_000;

// Pace = used share minus the share of the window that has passed.
test("owner's examples: 15 of 30 days left is 50% elapsed — 50% used is 0, 0% is -50, 100% is +50", () => {
  const resetsAt = NOW + 15 * DAY;
  assert.equal(formatPace(windowDeviation(0.5, resetsAt, MONTH, NOW)), '0%p');
  assert.equal(formatPace(windowDeviation(0, resetsAt, MONTH, NOW)), '-50%p');
  assert.equal(formatPace(windowDeviation(1, resetsAt, MONTH, NOW)), '+50%p');
});

test('window boundaries: nothing elapsed is the usage itself, all but elapsed is usage minus 100', () => {
  assert.equal(formatPace(windowDeviation(0.3, NOW + MONTH, MONTH, NOW)), '+30%p');
  // A reset further away than one window is still a window that has not begun.
  assert.equal(formatPace(windowDeviation(0.3, NOW + 2 * MONTH, MONTH, NOW)), '+30%p');
  assert.equal(formatPace(windowDeviation(0.4, NOW + 1, MONTH, NOW)), '-60%p');
  assert.equal(formatPace(windowDeviation(1, NOW + 1, MONTH, NOW)), '0%p');
});

test('no information is n/a: no usage, no reset, or a reset that has already passed', () => {
  assert.equal(windowDeviation(null, NOW + DAY, MONTH, NOW), null);
  assert.equal(windowDeviation(undefined, NOW + DAY, MONTH, NOW), null);
  assert.equal(windowDeviation(0.5, null, MONTH, NOW), null);
  assert.equal(windowDeviation(0.5, NOW, MONTH, NOW), null);
  assert.equal(windowDeviation(0.5, NOW - DAY, MONTH, NOW), null);
  assert.equal(formatPace(null), 'n/a');
});

const win = (label: string, minutes: number | null, usedPercent: number | null, resetsAt: number | null): ExternalWindow => ({ label, minutes, usedPercent, resetsAt });

test('OpenCode Go and Command Code are paced on their 30-day window, whatever other windows say', () => {
  const windows = [win('5h', 300, 90, NOW + DAY / 24), win('wk', 10_080, 90, NOW + DAY), win('30d', 43_200, 50, NOW + 15 * DAY)];
  assert.equal(externalDeviation('opencodeGo', windows, NOW), 0);
  assert.equal(externalDeviation('commandCode', windows, NOW), 0);
  assert.equal(externalDeviation('commandCode', [win('30d', 43_200, 0, NOW + 15 * DAY)], NOW), -0.5);
  assert.equal(externalDeviation('opencodeGo', [win('30d', 43_200, 100, NOW + 15 * DAY)], NOW), 0.5);
});

test('a 30-day provider without a 30-day window is n/a, not paced on its week', () => {
  assert.equal(externalDeviation('opencodeGo', [win('wk', 10_080, 10, NOW + DAY)], NOW), null);
  assert.equal(externalDeviation('commandCode', [win('5h', 300, 10, NOW + 3_600_000)], NOW), null);
  assert.equal(externalDeviation('opencodeGo', [], NOW), null);
});

test("Orca's monthly window, sent without a length, still counts as the 30-day one", () => {
  assert.equal(externalDeviation('opencodeGo', [win('monthly', null, 50, NOW + 15 * DAY)], NOW), 0);
});

test('Antigravity and Grok are paced on their weekly window', () => {
  const week = [win('5h', 300, 50, NOW + 3_600_000), win('wk', 10_080, 50, NOW + 3.5 * DAY)];
  assert.equal(externalDeviation('antigravity', week, NOW), 0);
  assert.equal(externalDeviation('grok', [win('30d', 43_200, 10, NOW + DAY), ...week], NOW), 0);
  assert.equal(externalDeviation('grok', [win('5h', 300, 50, NOW + 3_600_000)], NOW), null);
});

const account = (provider: 'claude' | 'codex', label: string): StoredAccount => ({ id: label, provider, label, enabled: true, priority: null, credentialId: `cred-${label}`, createdAt: '2026-01-01T00:00:00Z' });
const config: TeamAIConfig = { version: 1, proxy: { host: '127.0.0.1', claudePort: 3456, codexPort: 3457, clientToken: 't' }, switchThreshold: 0.98, maxConcurrentPerAccount: 3,
  accounts: [account('claude', 'alice@example.com'), account('claude', 'bare@example.com'), account('codex', 'carol@example.com')] };
const ok = (provider: string, groups: unknown[]) => ({ provider, status: 'ok', identity: null, measuredAt: NOW, lastOkAt: NOW, note: null, groups });
const state = (now: number): PersistedState => ({
  version: 1,
  accounts: {
    // Half the week gone, 80% used: +30.
    'cred-alice@example.com': { usage: 0.8, resetsAt: null, cooldownUntil: null, lastUsed: null, error: null, windows: { '5h': { usage: 0.1, resetsAt: now + 3_600_000 }, '7d': { usage: 0.8, resetsAt: now + 3.5 * DAY } } },
    'cred-bare@example.com': { usage: null, resetsAt: null, cooldownUntil: null, lastUsed: null, error: null, windows: {} },
    'cred-carol@example.com': { usage: 0.2, resetsAt: null, cooldownUntil: null, lastUsed: null, error: null, windows: { secondary: { usage: 0.2, resetsAt: now + 3.5 * DAY, minutes: 10_080 } } },
  },
  external: {
    opencodeGo: ok('opencodeGo', [{ name: 'OpenCode Go', windows: [win('5h', 300, 5, now + 3_600_000), win('30d', 43_200, 0, now + 15 * DAY)] }]),
    commandCode: ok('commandCode', [{ name: 'Command Code', windows: [win('5h', 300, 5, now + 3_600_000)] }]),
  },
} as unknown as PersistedState);

test('teamai accounts: every relayed account and every other agent group carries a pace column', () => {
  const lines = accountLines(config, state(NOW), undefined, NOW).map(stripAnsi);
  const line = (needle: string): string => lines.find((l) => l.includes(needle)) ?? assert.fail(`no line with ${needle}: ${lines.join('\n')}`);
  assert.match(line('alice@'), /80%.*\+30%p/);
  assert.match(line('bare@'), /unknown.*n\/a/);
  assert.match(line('carol@'), /20%.*-30%p/);
  assert.match(line('OpenCode Go'), /30d.*-50%p/);
  assert.match(line('Command Code'), /n\/a/);
  assert.equal(lines.length, 5);
});

test('teamai accounts keeps its leading columns, and a provider filter leaves the other agents out', () => {
  const lines = accountLines(config, state(NOW), 'claude', NOW).map(stripAnsi);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^claude {2}on {6}80% auto alice@example\.com/);
});

test('dashboard: other agents and accounts without a window show their pace or n/a in the pace column', () => {
  const now = Date.now();
  const lines = buildFrame(config, state(now), { width: 160, selectedId: 'cred-alice@example.com', mode: 'normal', message: '', sortByHeadroom: false }).map(stripAnsi);
  const row = (needle: string): string => lines.find((l) => l.includes(needle) && !l.startsWith('┌')) ?? assert.fail(`no row with ${needle}`);
  assert.match(row('OpenCode Go'), /-50%p/);
  assert.match(row('Command Code'), /n\/a/);
  assert.match(row('alice@'), /\+30%p/);
  assert.match(row('bare@'), /n\/a/);
});
