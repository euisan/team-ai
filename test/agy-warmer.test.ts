import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { createAgyWarmer } from '../src/agy-warm.js';
import { updateConfig, updateCredentials } from '../src/storage.js';
import { WARM_DELAY_AFTER_RESET_MS, WARM_GIVE_UP_MS, WARM_RETRY_MS, WINDOW_START_TOLERANCE_MS } from '../src/warm-schedule.js';
import { startOnAnyPorts } from './server-ports.js';

const NOW = Date.parse('2026-12-03T04:00:00Z');
const FIVE_HOURS = 5 * 60 * 60_000;
const SAMPLE_MS = 30_000;
const CONFIRM_MS = WINDOW_START_TOLERANCE_MS + 60_000;
const GEMINI = 'gemini-4-hydrogen-low';
const GEMINI_FALLBACK = 'gemini-4-neon-low';
const THIRD_PARTY = 'claude-sonnet-5-5-low';
const THIRD_PARTY_FALLBACK = 'claude-opus-5-5-low';
const MODEL_ROWS = [
  `${GEMINI_FALLBACK}\tGemini 4 Neon (Low)`,
  `${GEMINI}\tGemini 4 Hydrogen (Low)`,
  `${THIRD_PARTY_FALLBACK}\tClaude Opus 5.5 (Low)`,
  `${THIRD_PARTY}\tClaude Sonnet 5.5 (Low)`,
];

const fakeAgy = `#!${process.execPath}
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(process.env.TEAMAI_TEST_AGY_STATE, 'utf8'));
const args = process.argv.slice(2);
const emit = (value) => console.log(JSON.stringify(value));
fs.appendFileSync(process.env.TEAMAI_TEST_AGY_CALLS, JSON.stringify(args) + '\\n');
if (process.env.TEAMAI_PROXY_TOKEN) process.exit(9);
if (JSON.stringify(args) === '["models"]') {
  if (state.modelsFail) process.exit(1);
  console.log((state.modelRows ?? ${JSON.stringify(MODEL_ROWS)}).join('\\r\\n'));
} else if (JSON.stringify(args) === '["usage","--json"]') {
  if (state.read === 'fail') process.exit(1);
  if (state.read === 'hang') return setTimeout(() => {}, 15_000);
  const groups = Object.entries({ gemini: 'Gemini Models', '3p': 'Claude and GPT models' }).map(([id, name]) => {
    const window = state[id];
    const marker = process.env.TEAMAI_TEST_AGY_STATE + '-' + id;
    const openedReset = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) : 0;
    const reset = window.reset === null ? undefined : window.reset ?? (openedReset > state.now ? openedReset : state.now + ${FIVE_HOURS});
    return { name, buckets: [{ id: id + '-5h', window: '5h', remaining_fraction: window.remaining ?? 1,
      reset_time: typeof reset === 'number' ? new Date(reset).toISOString() : reset }] };
  });
  emit({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
} else {
  const id = {
    '${GEMINI}': 'gemini', '${GEMINI_FALLBACK}': 'gemini',
    '${THIRD_PARTY}': '3p', '${THIRD_PARTY_FALLBACK}': '3p',
  }[args[3]];
  if (!id || fs.readdirSync(process.cwd()).length || args[0] !== '-p' || args[1] !== 'Reply OK.') process.exit(8);
  if (state[id].warm === 'invalid-model') {
    console.error('Error: invalid model selection (--model "' + args[3] + '"): model is not recognized');
    process.exit(1);
  }
  if (state[id].warm === 'fail') process.exit(1);
  if (state[id].warm === 'hang') return setTimeout(() => {}, 15_000);
  if (state[id].warm !== 'no-effect') fs.writeFileSync(process.env.TEAMAI_TEST_AGY_STATE + '-' + id, String(state.now + ${FIVE_HOURS}));
  emit({ status: 'SUCCESS' });
}
`;

type Group = { reset?: string | number | null; remaining?: number; warm?: 'fail' | 'hang' | 'no-effect' | 'invalid-model' };
type State = { now: number; gemini: Group; '3p': Group; read?: 'fail' | 'hang'; modelRows?: string[]; modelsFail?: boolean };

async function fixture(t: TestContext, initial: Partial<State> = {}) {
  const home = process.env.TEAMAI_HOME!;
  const stateFile = join(home, 'agy-fixture.json');
  const callsFile = join(home, 'agy-calls.jsonl');
  const previousPath = process.env.PATH ?? '';
  const previousToken = process.env.TEAMAI_PROXY_TOKEN;
  process.env.PATH = `${home}${delimiter}${previousPath}`;
  process.env.TEAMAI_PROXY_TOKEN = 'synthetic-relay-token';
  process.env.TEAMAI_TEST_AGY_STATE = stateFile;
  process.env.TEAMAI_TEST_AGY_CALLS = callsFile;
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousToken === undefined) delete process.env.TEAMAI_PROXY_TOKEN;
    else process.env.TEAMAI_PROXY_TOKEN = previousToken;
    delete process.env.TEAMAI_TEST_AGY_STATE;
    delete process.env.TEAMAI_TEST_AGY_CALLS;
  });
  await writeFile(join(home, 'agy'), fakeAgy, { mode: 0o700 });
  await writeFile(callsFile, '');
  const state: State = { now: NOW, gemini: {}, '3p': { reset: NOW + 2 * 60 * 60_000 }, ...initial };
  const save = () => writeFile(stateFile, JSON.stringify(state));
  await save();
  const calls = async (): Promise<string[][]> => (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return { state, save, calls };
}

async function until<T>(read: () => T | Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  let value = await read();
  while (!matches(value) && Date.now() < deadline) {
    await delay(10);
    value = await read();
  }
  assert.ok(matches(value), `Timed out waiting for state: ${JSON.stringify(value)}`);
  return value;
}

async function harness(t: TestContext, initial: Partial<State> = {}, timeoutMs?: number) {
  const fake = await fixture(t, initial);
  const lines: string[] = [];
  const timers = new Map<{ unref(): void }, { at: number; run: () => void }>();
  const warmer = createAgyWarmer({
    timeoutMs,
    usageTimeoutMs: 500,
    trace: (line) => lines.push(line),
    nowFn: () => fake.state.now,
    setTimeoutFn: (run, ms) => {
      const timer = { unref() {} };
      timers.set(timer, { at: fake.state.now + ms, run });
      return timer;
    },
    clearTimeoutFn: (timer) => { timers.delete(timer as { unref(): void }); },
  });
  t.after(() => warmer.stop());
  const status = (i = 0) => warmer.getStatus().accounts[i]!;
  const waitFor = (name: string, i = 0) => until(() => status(i), (entry) => entry.status === name && entry.nextAt !== null);
  const tick = async (ms: number) => {
    fake.state.now += ms;
    await fake.save();
    for (const [timer, { at, run }] of timers) {
      if (at > fake.state.now) continue;
      timers.delete(timer);
      run();
    }
  };
  const prompts = async () => (await fake.calls()).filter((args) => args[0] === '-p').map((args) => args[3]);
  warmer.start();
  await until(() => warmer.getStatus().accounts, (entries) => entries.every((entry, i) =>
    entry.nextAt !== null || lines.includes(`agy #${i + 1}: no warm-up model available`)));
  return { ...fake, status, waitFor, tick, prompts, lines };
}

test('a sliding reset sends one minimal request and confirms the opened window', async (t) => {
  const h = await harness(t, { '3p': { remaining: 0.5, reset: NOW + 2 * 60 * 60_000 } });
  assert.deepEqual(await h.calls(), [['models'], ['usage', '--json']], 'both groups share the first model and usage reads');
  await h.tick(SAMPLE_MS);
  const confirming = await h.waitFor('confirming');
  assert.equal(confirming.lastWarmedAt, null);
  assert.deepEqual(await h.prompts(), [GEMINI]);
  await h.tick(CONFIRM_MS);
  const confirmed = await h.waitFor('ok');
  assert.equal(confirmed.lastWarmedAt, new Date(NOW + SAMPLE_MS).toISOString());
  assert.equal(confirmed.nextAt, new Date(NOW + SAMPLE_MS + FIVE_HOURS + WARM_DELAY_AFTER_RESET_MS).toISOString());
  assert.deepEqual(await h.prompts(), [GEMINI]);
  assert.equal((await h.calls()).filter((args) => args[0] === 'usage').length, 3);

  await h.tick(FIVE_HOURS - CONFIRM_MS + WARM_DELAY_AFTER_RESET_MS);
  await until(h.status, (entry) => entry.nextAt === new Date(h.state.now + SAMPLE_MS).toISOString());
  assert.deepEqual(await h.prompts(), [GEMINI]);
  await h.tick(SAMPLE_MS);
  await h.waitFor('confirming');
  assert.deepEqual(await h.prompts(), [GEMINI, GEMINI]);
  assert.equal((await h.calls()).filter((args) => args[0] === 'models').length, 1);
});

test('each group falls back to its next listed model when the preferred ID is absent', async (t) => {
  const h = await harness(t, { '3p': { reset: null }, modelRows: [MODEL_ROWS[0]!, MODEL_ROWS[2]!] });
  await h.waitFor('confirming', 1);
  await h.tick(SAMPLE_MS);
  await h.waitFor('confirming');
  assert.deepEqual(await h.prompts(), [THIRD_PARTY_FALLBACK, GEMINI_FALLBACK]);
});

test('a group with no listed candidate logs the absence and never sends a prompt', async (t) => {
  const h = await harness(t, { '3p': { reset: null }, modelRows: [MODEL_ROWS[1]!, THIRD_PARTY] });
  assert.equal(h.status(1).nextAt, null);
  assert.ok(h.lines.includes('agy #2: no warm-up model available'));
  assert.ok(!h.lines.includes('agy #2: warm sent'));
  await h.tick(SAMPLE_MS);
  await h.waitFor('confirming');
  assert.deepEqual(await h.prompts(), [GEMINI]);
});

test('invalid model selection disables retries for that group even with a known reset', async (t) => {
  const h = await harness(t, { gemini: { reset: NOW + 2 * 60 * 60_000 }, '3p': { warm: 'invalid-model' } });
  await h.tick(SAMPLE_MS);
  const rejected = await until(() => h.status(1), (entry) => entry.status === 'error');
  assert.equal(rejected.error, 'invalid model selection');
  assert.equal(rejected.nextAt, null);
  assert.ok(h.lines.includes('agy #2: warm failed: invalid model selection'));
  await h.tick(WARM_RETRY_MS);
  await h.tick(WARM_GIVE_UP_MS);
  assert.deepEqual(await h.prompts(), [THIRD_PARTY]);
});

test('a failed model read backs off and retries discovery before sending', async (t) => {
  const h = await harness(t, { modelsFail: true, '3p': { reset: null } });
  assert.deepEqual(await h.calls(), [['models']]);
  assert.ok(h.lines.some((line) => line.includes('agy models failed')));
  h.state.modelsFail = false;
  await h.tick(WARM_RETRY_MS);
  await h.waitFor('confirming', 1);
  assert.deepEqual(await h.calls(), [
    ['models'], ['models'], ['usage', '--json'],
    ['-p', 'Reply OK.', '--model', THIRD_PARTY, '--output-format', 'json', '--disable-slash-commands'],
  ]);
});

test('a fixed reset at full quota and a partly used window both suppress prompts', async (t) => {
  const h = await harness(t, {
    gemini: { reset: NOW + FIVE_HOURS - 1_000 },
    '3p': { remaining: 0.999 },
  });
  await h.tick(SAMPLE_MS);
  await until(h.status, (entry) => entry.nextAt === new Date(NOW + FIVE_HOURS - 1_000 + WARM_DELAY_AFTER_RESET_MS).toISOString());
  assert.deepEqual(await h.prompts(), []);
});

test('used windows with unknown resets back off while valid windows warm independently', async (t) => {
  const h = await harness(t, { gemini: { remaining: 0.999, reset: 0 }, '3p': {} });
  assert.ok(h.lines.some((line) => line.startsWith('agy #1: window unknown')));
  assert.equal(h.status().nextAt, new Date(NOW + WARM_RETRY_MS).toISOString());
  await h.tick(SAMPLE_MS);
  await h.waitFor('confirming', 1);
  h.state['3p'].reset = '1970-01-01T00:00:00Z';
  await h.tick(CONFIRM_MS);
  await until(() => h.status(1), (entry) => entry.nextAt === new Date(h.state.now + WARM_RETRY_MS).toISOString());
  assert.equal(h.status(1).status, 'confirming');
  assert.equal(h.status(1).lastWarmedAt, null);
  assert.ok(h.lines.some((line) => line.startsWith('agy #2: sent, unconfirmed')));
  assert.deepEqual(await h.prompts(), [THIRD_PARTY]);
  h.state['3p'].reset = NOW + FIVE_HOURS;
  await h.tick(WARM_RETRY_MS);
  await h.waitFor('ok', 1);
  assert.deepEqual(await h.prompts(), [THIRD_PARTY]);
});

for (const [kind, reset] of [
  ['epoch', 0],
  ['past', NOW - 60_000],
  ['missing', null],
  ['malformed', 'unparseable'],
] as const) {
  test(`zero usage probes once and confirms on increased usage with reset type ${kind}`, async (t) => {
    const h = await harness(t, { gemini: { reset: NOW + 2 * 60 * 60_000 }, '3p': { reset } });
    const confirming = await h.waitFor('confirming', 1);
    assert.equal(confirming.lastWarmedAt, null);
    assert.deepEqual(await h.prompts(), [THIRD_PARTY]);
    h.state['3p'].remaining = 0.999;
    await h.tick(CONFIRM_MS);
    const confirmed = await h.waitFor('ok', 1);
    assert.equal(confirmed.lastWarmedAt, new Date(NOW).toISOString());
    assert.equal(confirmed.nextAt, new Date(h.state.now + WARM_RETRY_MS).toISOString());
    assert.ok(h.lines.includes('agy #2: usage increased from 0% with reset unknown'));
    assert.ok(h.lines.includes('agy #2: window confirmed open'));
    assert.deepEqual(await h.prompts(), [THIRD_PARTY]);

    // A fresh zero reading with unknown reset still cannot trigger a second probe.
    h.state['3p'].remaining = 1;
    await h.tick(WARM_RETRY_MS);
    await until(() => h.status(1), (entry) => entry.nextAt === new Date(h.state.now + WARM_RETRY_MS).toISOString());
    assert.deepEqual(await h.prompts(), [THIRD_PARTY]);
  });
}

test('an unconfirmed unknown-reset probe doubles its read backoff and caps resends per group', async (t) => {
  const h = await harness(t, { gemini: { reset: 0 }, '3p': { reset: 0 } });
  await h.waitFor('confirming');
  await h.waitFor('confirming', 1);
  assert.deepEqual(await h.prompts(), [GEMINI, THIRD_PARTY]);

  let delayMs = CONFIRM_MS;
  for (const minutes of [10, 20, 40, 60, 60, 60, 60]) {
    await h.tick(delayMs);
    delayMs = minutes * 60_000;
    const nextAt = new Date(h.state.now + delayMs).toISOString();
    for (const group of [0, 1]) {
      const status = await until(() => h.status(group), (entry) => entry.nextAt === nextAt);
      assert.equal(status.status, 'confirming');
      assert.equal(status.lastWarmedAt, null);
    }
    assert.deepEqual(await h.prompts(), [GEMINI, THIRD_PARTY]);
  }
  assert.ok(h.lines.some((line) => line.startsWith('agy #2: sent, unconfirmed')));
  assert.ok(!h.lines.some((line) => line.includes('window confirmed open')));

  await h.tick(delayMs);
  const retryAt = new Date(h.state.now + WARM_RETRY_MS).toISOString();
  await until(() => h.status(0), (entry) => entry.nextAt === retryAt);
  await until(() => h.status(1), (entry) => entry.nextAt === retryAt);
  await h.tick(WARM_RETRY_MS);
  await h.waitFor('confirming');
  await h.waitFor('confirming', 1);
  assert.deepEqual(await h.prompts(), [GEMINI, THIRD_PARTY, GEMINI, THIRD_PARTY]);
});

for (const failure of ['fail', 'no-effect'] as const) {
  test(`a warm with ${failure} retries once then gives up for an hour`, async (t) => {
    const h = await harness(t, { gemini: { warm: failure } });
    const attempt = async (ms: number) => {
      await h.tick(ms);
      if (failure === 'no-effect') { await h.waitFor('confirming'); await h.tick(CONFIRM_MS); }
    };
    await attempt(SAMPLE_MS);
    await h.waitFor('error');
    assert.deepEqual(await h.prompts(), [GEMINI]);
    assert.equal(h.status().nextAt, new Date(h.state.now + WARM_RETRY_MS).toISOString());
    await attempt(WARM_RETRY_MS);
    await h.waitFor('gave-up');
    assert.equal(h.status().nextAt, new Date(h.state.now + WARM_GIVE_UP_MS).toISOString());
    assert.deepEqual(await h.prompts(), [GEMINI, GEMINI]);
  });
}

test('a warm timeout is transient and doubles the retry delay', async (t) => {
  const h = await harness(t, { gemini: { warm: 'hang' } }, 500);
  await h.tick(SAMPLE_MS);
  assert.equal((await h.waitFor('retrying')).error, 'timeout');
  assert.equal(h.status().nextAt, new Date(h.state.now + WARM_RETRY_MS).toISOString());
  await h.tick(WARM_RETRY_MS);
  await until(h.status, (entry) => entry.nextAt === new Date(h.state.now + 2 * WARM_RETRY_MS).toISOString());
  assert.deepEqual(await h.prompts(), [GEMINI, GEMINI]);
});

test('usage failure and timeout back off without sending a prompt', async (t) => {
  const h = await harness(t, { read: 'fail' });
  assert.ok(h.lines.some((line) => line.includes('agy usage failed')));
  assert.equal(h.status().nextAt, new Date(NOW + WARM_RETRY_MS).toISOString());
  h.state.read = 'hang';
  await h.tick(WARM_RETRY_MS);
  await until(h.status, (entry) => entry.nextAt === new Date(h.state.now + 2 * WARM_RETRY_MS).toISOString());
  assert.ok(h.lines.some((line) => line.includes('agy usage timed out')));
  assert.deepEqual(await h.prompts(), []);
});

test('a background relay starts the local warmer when configured', async (t) => {
  const fake = await fixture(t, { gemini: { remaining: 0.5 }, '3p': { remaining: 0.5 } });
  await updateConfig((config) => {
    config.warmup = { agy: true, claude: false, codex: false };
    config.externalUsage = { enabled: false };
    config.accounts = [{ id: 'fake', provider: 'codex', label: 'Test', credentialId: 'fake', enabled: false, priority: null, createdAt: new Date(NOW).toISOString() }];
  });
  await updateCredentials((credentials) => {
    credentials.fake = { accessToken: 'synthetic', refreshToken: null, expiresAt: Date.now() + FIVE_HOURS, accountId: 'fake' };
  });
  const foreground = await startOnAnyPorts();
  await foreground.stop();
  assert.deepEqual(await fake.calls(), []);
  const background = await startOnAnyPorts(undefined, { background: true, usageRefresh: false });
  try {
    assert.deepEqual(await until(fake.calls, (calls) => calls.length >= 2), [['models'], ['usage', '--json']]);
  } finally {
    await background.stop();
  }
});
