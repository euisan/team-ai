import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CLAUDE_SESSION_REBIND_PATH, requestClaudeAdopt, requestClaudeRebind } from '../src/claude-session-control.js';
import { claudeProvider } from '../src/providers.js';
import { defaultConfig, issueClaudeSession, loadSessions, paths, saveConfig, saveCredentials } from '../src/storage.js';
import type { StoredSessionBinding, TeamAIConfig } from '../src/types.js';
import { startOnAnyPorts } from './server-ports.js';

const LEGACY = 'synthetic-legacy-session';
const GROUP = 'fixture';
const messages = [
  { role: 'user', content: 'A long conversation starts.' },
  { role: 'assistant', content: 'Answer one.' },
  { role: 'user', content: 'Follow-up question.' },
  { role: 'assistant', content: 'Answer two.' },
];
const compact = [...messages, { role: 'user', content: 'Summarize the conversation in <summary> tags.' }];
const compacted = [{ role: 'user', content: 'Summary of the conversation.' }, { role: 'assistant', content: 'Understood.' }];
const ledgerPath = () => join(dirname(paths().sessions), '.sessions-ledger.json');
const readLedger = () => readFile(ledgerPath(), 'utf8');

async function seedLegacy(group?: string): Promise<StoredSessionBinding> {
  await issueClaudeSession();
  const binding: StoredSessionBinding = {
    sessionId: LEGACY, provider: 'claude', accountId: 'a', credentialId: 'cred-a',
    actualAccountId: 'uuid-a', boundAt: Date.now(), ...(group === undefined ? {} : { group }),
  };
  await writeFile(paths().sessions, JSON.stringify({ [LEGACY]: binding }));
  await writeFile(ledgerPath(), JSON.stringify(group === undefined ? [LEGACY] : { [LEGACY]: { state: 'bound', group } }));
  return binding;
}

async function cli(...args: string[]) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--import', './test/isolation.ts', '--input-type=module',
    '--eval', `
      const [home, ...args] = process.argv.slice(1);
      process.env.TEAMAI_HOME = home;
      process.argv = [process.execPath, 'teamai', ...args];
      await import('./src/cli.ts');
    `,
    '--', process.env.TEAMAI_HOME!, ...args,
  ], { env, timeout: 10_000 });
}

async function rig(t: TestContext, beforeReply?: (res: ServerResponse) => Promise<void>, configure?: (config: TeamAIConfig) => void) {
  const accounts = ['a', 'b', 'c'];
  const config = defaultConfig();
  config.accounts = accounts.map((id) => ({ id, provider: 'claude', label: id, enabled: true, priority: null, credentialId: `cred-${id}`, createdAt: '' }));
  config.groups = { [GROUP]: ['a', 'b'] };
  configure?.(config);
  await saveConfig(config);
  await saveCredentials(Object.fromEntries(config.accounts.map(({ id, credentialId }) => [credentialId, {
    accountId: `uuid-${id}`, accessToken: `fake-${id}`, refreshToken: null, expiresAt: Date.now() + 3_600_000,
  }])));
  const hits: string[] = [];
  const exhausted = new Set<string>();
  const authFailures = new Set<string>();
  const upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const id = String(req.headers.authorization).replace(/^Bearer fake-/, '');
      hits.push(id);
      if (authFailures.has(id)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":{"type":"authentication_error","message":"Invalid token"}}');
        return;
      }
      if (exhausted.has(id)) {
        res.writeHead(429, { 'content-type': 'application/json', 'anthropic-ratelimit-unified-5h-status': 'rejected', 'retry-after': '60' });
        res.end('{"error":{"type":"rate_limit_error","message":"Usage limit reached"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'anthropic-ratelimit-unified-5h-utilization': id === 'a' ? '0.86' : '0.1' });
      if (id === 'a' && beforeReply) void beforeReply(res).then(() => res.end('}'));
      else res.end('{}');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const upstreamBase = claudeProvider.upstreamBase;
  claudeProvider.upstreamBase = `http://127.0.0.1:${address.port}`;
  t.after(() => { claudeProvider.upstreamBase = upstreamBase; });
  const server = await startOnAnyPorts(config);
  t.after(() => server.stop());
  const send = (sessionId: string, history = messages, account?: string, model = 'claude-sonnet-4-6') => fetch(`http://127.0.0.1:${server.ports.claude}/v1/messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.proxy.clientToken}`,
      'content-type': 'application/json',
      'x-claude-code-session-id': sessionId,
      ...(account === undefined ? {} : { 'x-teamai-account': account }),
    },
    body: JSON.stringify({ model, messages: history }),
  });
  const turn = async (...args: Parameters<typeof send>) => {
    const response = await send(...args);
    await response.text();
    return response.status;
  };
  return { config, exhausted, authFailures, hits, send, turn };
}

test('a legacy binding becomes auto on the running relay and moves after compaction', { timeout: 15_000 }, async (t) => {
  await seedLegacy();
  const r = await rig(t);
  const seed = await issueClaudeSession();
  assert.equal(await r.turn(seed, messages, 'b'), 200);
  assert.equal(await r.turn(LEGACY), 200);
  assert.match((await cli('sessions')).stdout, new RegExp(`${LEGACY}\\tlegacy\\ta`));
  const before = (await loadSessions())[LEGACY]!;
  const ledger = await readLedger();

  assert.match((await cli('rebind', 'claude', LEGACY, '--auto')).stdout, /pin intent is auto/);
  assert.deepEqual((await loadSessions())[LEGACY], { ...before, explicitAccount: false, ignoreAccountPin: true });
  assert.equal(await readLedger(), ledger);
  assert.match((await cli('sessions')).stdout, new RegExp(`${LEGACY}\\tauto\\ta`));
  assert.equal(await r.turn(LEGACY, compact), 200);
  assert.deepEqual(r.hits, ['b', 'a', 'a']);
  assert.equal(await r.turn(LEGACY, compacted), 200);
  assert.deepEqual(r.hits, ['b', 'a', 'a', 'b']);
  const binding = (await loadSessions())[LEGACY]!;
  assert.equal(binding.accountId, 'b');
  assert.deepEqual(binding.rebinds?.map(({ from, to, reason }) => ({ from, to, reason })), [{ from: 'a', to: 'b', reason: 'compaction' }]);
  assert.equal(await readLedger(), ledger);
});

test('enabling auto during compaction lets the stream finish on its account and reevaluates the next turn', { timeout: 15_000 }, async (t) => {
  await seedLegacy(GROUP);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const r = await rig(t, async (res) => {
    res.write('{');
    await hold;
  });
  const seed = await issueClaudeSession();
  assert.equal(await r.turn(seed, messages, 'b'), 200);
  const response = await r.send(LEGACY, compact);
  try {
    const reply = await requestClaudeRebind(r.config, LEGACY, { intent: 'auto' });
    assert.deepEqual(reply, { status: 200, body: { sessionId: LEGACY, intent: 'auto' } });
    assert.deepEqual(r.hits, ['b', 'a']);
    assert.equal((await loadSessions())[LEGACY]?.accountId, 'a');
  } finally { release(); }
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{}');
  assert.equal(await r.turn(LEGACY, compacted), 200);
  assert.deepEqual(r.hits, ['b', 'a', 'b']);
});

test('explicit account pins require force and --pin keeps the current account on quota', { timeout: 15_000 }, async (t) => {
  const r = await rig(t);
  const id = await issueClaudeSession(GROUP);
  assert.equal(await r.turn(id, messages, 'a'), 200);
  const before = (await loadSessions())[id]!;
  assert.equal(before.explicitAccount, true);
  const ledger = await readLedger();

  await assert.rejects(cli('rebind', 'claude', id, '--auto'), /use --auto --force.*409/);
  assert.deepEqual((await loadSessions())[id], before);
  assert.match((await cli('rebind', 'claude', id, '--auto', '--force')).stdout, /pin intent is auto/);
  r.exhausted.add('a');
  assert.equal(await r.turn(id, messages, 'a'), 200);
  assert.equal(await r.turn(id, messages, 'a'), 200);
  assert.deepEqual(r.hits, ['a', 'a', 'b', 'b']);
  const moved = (await loadSessions())[id]!;
  assert.equal(moved.accountId, 'b');

  assert.match((await cli('rebind', 'claude', id, '--pin')).stdout, /pin intent is pinned/);
  assert.match((await cli('sessions')).stdout, new RegExp(`${id}\\tpinned\\tb`));
  const { ignoreAccountPin, ...binding } = moved;
  assert.equal(ignoreAccountPin, true);
  assert.deepEqual((await loadSessions())[id], { ...binding, explicitAccount: true });
  assert.equal(await r.turn(id, messages, 'a'), 409);
  r.exhausted.add('b');
  assert.equal(await r.turn(id), 429);
  assert.deepEqual(r.hits, ['a', 'a', 'b', 'b', 'b']);
  assert.equal(await readLedger(), ledger);
});

test('rebind holds the shared file lock and preserves the legacy ledger', { timeout: 15_000 }, async (t) => {
  const original = await seedLegacy();
  const r = await rig(t);
  const ledger = await readLedger();
  assert.deepEqual(JSON.parse(ledger), [LEGACY]);
  await loadSessions(); // Wait for the startup retention pass before taking the lock.
  const storageCopy = '../src/storage.js?rebind-race';
  const other: typeof import('../src/storage.js') = await import(storageCopy);
  let entered!: () => void;
  let release!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const lastSeenAt = original.boundAt + 1;
  const update = other.updateSessions(async (bindings) => {
    bindings[LEGACY]!.lastSeenAt = lastSeenAt;
    entered();
    await hold;
  });
  await inside;
  const change = requestClaudeRebind(r.config, LEGACY, { intent: 'auto' });
  try {
    assert.equal(await Promise.race([change.then(() => 'reply received'), delay(100, 'lock still held')]), 'lock still held');
  } finally { release(); }
  assert.equal(await update, true);
  assert.equal((await change).status, 200);
  assert.deepEqual((await loadSessions())[LEGACY], { ...original, lastSeenAt, explicitAccount: false, ignoreAccountPin: true });
  assert.equal(await readLedger(), ledger);
});

test('control refuses invalid, unbound and unauthenticated requests and fails closed on ledger disagreement', async (t) => {
  const r = await rig(t);
  const change = (id: string, token = r.config.proxy.clientToken) => requestClaudeRebind({
    ...r.config, proxy: { ...r.config.proxy, clientToken: token },
  }, id, { intent: 'auto' });
  assert.equal((await change(LEGACY)).status, 404);
  const pending = await issueClaudeSession();
  assert.equal((await change(pending)).status, 409);
  assert.equal((await requestClaudeAdopt(r.config, LEGACY, 'a')).status, 201);
  const before = await readFile(paths().sessions, 'utf8');
  const ledger = await readLedger();
  assert.equal((await change(LEGACY, 'wrong-token')).status, 401);
  assert.equal((await change(LEGACY)).status, 409, 'adopted sessions require force too');
  assert.equal((await change('__proto__')).status, 400);
  assert.equal((await requestClaudeRebind(r.config, pending, { account: 'b' })).status, 409);
  for (const body of [
    'null',
    JSON.stringify({ sessionId: LEGACY, intent: 'unknown' }),
    JSON.stringify({ sessionId: LEGACY, intent: 'auto', force: 'false' }),
    JSON.stringify({ sessionId: LEGACY, intent: 'pinned', force: true }),
    JSON.stringify({ sessionId: LEGACY, account: 'b', intent: 'auto', force: true }),
    JSON.stringify({ sessionId: LEGACY, account: 'b', pin: 'true' }),
    JSON.stringify({ sessionId: LEGACY, intent: 'auto', pin: true }),
    JSON.stringify({ sessionId: LEGACY, account: ' ' }),
    'x'.repeat(5000),
  ]) {
    const response = await fetch(`http://127.0.0.1:${r.config.proxy.controlPort}${CLAUDE_SESSION_REBIND_PATH}`, {
      method: 'POST', headers: { authorization: `Bearer ${r.config.proxy.clientToken}` }, body,
    });
    assert.equal(response.status, body.length > 4096 ? 413 : 400);
    await response.text();
  }
  assert.equal(await readLedger(), ledger);
  assert.equal(await readFile(paths().sessions, 'utf8'), before);

  await writeFile(ledgerPath(), '{}');
  assert.equal((await requestClaudeRebind(r.config, LEGACY, { intent: 'auto', force: true })).status, 500);
  assert.equal((await requestClaudeRebind(r.config, LEGACY, { account: 'b', force: true })).status, 500);
  assert.equal(await readFile(paths().sessions, 'utf8'), before);
  assert.equal(await readLedger(), '{}');
});

test('manual move by label keeps auto intent and routes the next request to the new account', { timeout: 15_000 }, async (t) => {
  const r = await rig(t, undefined, (config) => {
    config.accounts[0]!.priority = 0;
    config.accounts[1]!.label = 'second@example.test';
  });
  const id = await issueClaudeSession(GROUP);
  assert.equal(await r.turn(id), 200);
  const ledger = await readLedger();
  const before = (await loadSessions())[id]!;
  assert.equal(before.explicitAccount, false);

  assert.match((await cli('rebind', 'claude', id, '--to', 'second@example.test')).stdout, /moved to second@example\.test \(auto\)/);
  assert.deepEqual(r.hits, ['a'], 'moving the binding does not send a request');
  assert.equal(await r.turn(id), 200);
  assert.deepEqual(r.hits, ['a', 'b']);
  const binding = (await loadSessions())[id]!;
  assert.equal(binding.accountId, 'b');
  assert.equal(binding.credentialId, 'cred-b');
  assert.equal(binding.actualAccountId, 'uuid-b');
  assert.equal(binding.boundAt, before.boundAt);
  assert.equal(binding.group, GROUP);
  assert.equal(binding.explicitAccount, false);
  assert.deepEqual(binding.rebinds?.map(({ from, to, reason }) => ({ from, to, reason })), [{ from: 'a', to: 'b', reason: 'manual' }]);
  const repeated = await requestClaudeRebind(r.config, id, { account: 'b' });
  assert.deepEqual(repeated, { status: 200, body: { sessionId: id, account: 'second@example.test', intent: 'auto', moved: false } });
  assert.deepEqual((await loadSessions())[id], binding);
  assert.equal((await requestClaudeRebind(r.config, id, { account: 'a' })).body.intent, 'auto');
  assert.equal(await r.turn(id), 200);
  assert.deepEqual(r.hits, ['a', 'b', 'a']);
  assert.deepEqual((await loadSessions())[id]?.rebinds?.map(({ from, to, reason }) => ({ from, to, reason })), [
    { from: 'a', to: 'b', reason: 'manual' }, { from: 'b', to: 'a', reason: 'manual' },
  ]);
  assert.equal(await readLedger(), ledger);
});

test('manual move requires force for explicit pins, preserves legacy intent and supports --pin', { timeout: 15_000 }, async (t) => {
  await seedLegacy(GROUP);
  const r = await rig(t, undefined, (config) => { config.accounts[0]!.priority = 0; });
  const pinned = await issueClaudeSession(GROUP);
  const automatic = await issueClaudeSession(GROUP);
  assert.equal(await r.turn(pinned, messages, 'a'), 200);
  assert.equal(await r.turn(automatic), 200);
  const before = (await loadSessions())[pinned];
  const ledger = await readLedger();

  await assert.rejects(cli('rebind', 'claude', pinned, '--to', 'b'), /--force.*409/);
  assert.deepEqual((await loadSessions())[pinned], before);
  assert.match((await cli('rebind', 'claude', pinned, '--to', 'b', '--force')).stdout, /moved to b \(pinned\)/);
  assert.equal(await r.turn(pinned, messages, 'a'), 200, 'a running launcher can still send its original pin');
  assert.equal((await loadSessions())[pinned]?.explicitAccount, true);

  assert.equal((await requestClaudeRebind(r.config, LEGACY, { account: 'b' })).body.intent, 'legacy');
  assert.equal((await loadSessions())[LEGACY]?.explicitAccount, undefined);
  assert.equal(await r.turn(LEGACY), 200);
  assert.match((await cli('rebind', 'claude', automatic, '--to', 'b', '--pin')).stdout, /moved to b \(pinned\)/);
  assert.equal((await loadSessions())[automatic]?.explicitAccount, true);
  assert.equal(await r.turn(automatic), 200);
  assert.deepEqual(r.hits, ['a', 'a', 'b', 'b', 'b']);
  assert.equal(await readLedger(), ledger);
});

test('manual move uses the recorded model to enforce exclusive routes and also enforces the session group', async (t) => {
  await seedLegacy();
  const r = await rig(t, undefined, (config) => {
    config.accounts[0]!.priority = 0;
    config.routes = { claude: [
      { name: 'sonnet-pool', match: 'claude-sonnet-*', mode: 'exclusive', accounts: ['a', 'b'] },
      { name: 'opus-pool', match: 'claude-opus-*', mode: 'exclusive', accounts: ['a', 'c'] },
    ] };
  });
  const id = await issueClaudeSession();
  const grouped = await issueClaudeSession(GROUP);
  assert.equal(await r.turn(id), 200);
  assert.equal(await r.turn(grouped, messages, undefined, 'claude-haiku-4-5'), 200);
  const before = await readFile(paths().sessions, 'utf8');
  const ledger = await readLedger();
  const move = (sessionId: string, account: string) => requestClaudeRebind(r.config, sessionId, { account });
  const denied = await move(id, 'c');
  assert.equal(denied.status, 400);
  assert.match(denied.body.error!, /exclusive route "sonnet-pool"/);
  assert.match((await move(grouped, 'c')).body.error!, /outside session group/);
  assert.match((await move(LEGACY, 'b')).body.error!, /exclusive route "opus-pool"/);
  assert.equal(await readFile(paths().sessions, 'utf8'), before);
  assert.equal(await readLedger(), ledger);

  assert.equal((await move(id, 'b')).status, 200);
  assert.equal(await r.turn(id), 200);
  const blocked = await r.send(id, messages, undefined, 'claude-opus-4-6');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('x-teamai-429-reason'), 'pinned_account_route_excluded');
  await blocked.text();
  assert.deepEqual(r.hits, ['a', 'a', 'b']);
  assert.equal((await loadSessions())[id]?.accountId, 'b');
  assert.equal(await readLedger(), ledger);
});

test('manual move rejects unhealthy, disabled and unknown targets without changing the binding', async (t) => {
  const r = await rig(t, undefined, (config) => {
    config.accounts[0]!.priority = 0;
    config.accounts.push({ id: 'disabled', provider: 'claude', label: 'disabled', enabled: false, priority: null, credentialId: 'cred-disabled', createdAt: '' });
  });
  const b = await issueClaudeSession();
  const c = await issueClaudeSession();
  assert.equal(await r.turn(b, messages, 'b'), 200);
  assert.equal(await r.turn(c, messages, 'c'), 200);
  r.authFailures.add('b');
  r.exhausted.add('c');
  assert.equal(await r.turn(b), 401);
  assert.equal(await r.turn(c), 429);
  const id = await issueClaudeSession();
  assert.equal(await r.turn(id), 200);
  const binding = (await loadSessions())[id];
  const ledger = await readLedger();
  for (const [target, status, reason] of [
    ['b', 400, 'account is in error'], ['c', 400, 'in cooldown'], ['disabled', 400, 'disabled'], ['missing', 404, 'not found'],
  ] as const) {
    const reply = await requestClaudeRebind(r.config, id, { account: target });
    assert.equal(reply.status, status);
    assert.match(reply.body.error!, new RegExp(reason));
  }
  assert.deepEqual((await loadSessions())[id], binding);
  assert.equal(await readLedger(), ledger);
  assert.equal(await r.turn(id), 200);
  assert.deepEqual(r.hits, ['b', 'c', 'b', 'c', 'a', 'a']);
});
