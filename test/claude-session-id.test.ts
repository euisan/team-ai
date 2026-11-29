import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { handleClaudeSessionRegister, prepareClaudeArgs, CLAUDE_SESSION_REGISTER_PATH } from '../src/claude-session-control.js';
import { claudeProvider } from '../src/providers.js';
import { defaultConfig, loadSessions, paths, saveConfig, saveCredentials, saveState } from '../src/storage.js';
import { startOnAnyPorts } from './server-ports.js';

const CALLER_ID = '3f1c0a92-7b64-4e18-9a1d-2c5e8f47b0d3';
const SECOND_ID = '6a2b4c8e-1d35-4f70-8b9c-0e7a5d3c1f26';

// A real relay with two Claude accounts ('a' first by priority, then 'b') and a
// fake upstream that records which account's credential carried each request.
async function rig(t: test.TestContext, groups?: Record<string, string[]>) {
  const hits: string[] = [];
  const upstream = createServer((req, res) => {
    hits.push(String(req.headers.authorization));
    req.resume(); req.once('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address(); assert(address && typeof address !== 'string');
  const previous = claudeProvider.upstreamBase; claudeProvider.upstreamBase = `http://127.0.0.1:${address.port}`;
  const config = Object.assign(defaultConfig(), groups === undefined ? {} : { groups });
  config.accounts = ['a', 'b'].map((id, index) => ({ id, provider: 'claude', label: `${id}@example.test`, enabled: true, priority: index + 1, credentialId: id, createdAt: '' }));
  await saveConfig(config);
  await saveCredentials(Object.fromEntries(config.accounts.map((a) => [a.id, { accountId: a.id, accessToken: `fake-${a.id}`, refreshToken: null, expiresAt: Date.now() + 86_400_000 }])));
  const server = await startOnAnyPorts(config);
  t.after(async () => { await server.stop(); claudeProvider.upstreamBase = previous; upstream.closeAllConnections(); upstream.close(); });
  // A conversation request exactly as Claude Code sends it: the ID travels as
  // the header the client derived from --session-id. The launcher's
  // x-teamai-group and x-teamai-account headers ride along when it made a
  // selection, as runClient does.
  const send = async (id: string, extra: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${config.proxy.claudePort}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}`, 'x-claude-code-session-id': id, 'content-type': 'application/json', ...extra }, body: JSON.stringify({ model: 'claude-sonnet', messages: [{ role: 'user', content: 'synthetic' }] }) });
    await response.text(); return response.status;
  };
  const register = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${config.proxy.clientToken}`, 'content-type': 'application/json' }) =>
    fetch(`http://127.0.0.1:${config.proxy.controlPort}${CLAUDE_SESSION_REGISTER_PATH}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { config, send, register, hits };
}

test('a caller-named --session-id is registered and passed through unchanged', async (t) => {
  const r = await rig(t);
  const args = await prepareClaudeArgs(['--session-id', CALLER_ID, '--print', 'synthetic'], r.config);
  assert.deepEqual(args, ['--session-id', CALLER_ID, '--print', 'synthetic']);
  assert.equal(await r.send(CALLER_ID), 200);
  assert.deepEqual(r.hits, ['Bearer fake-a']);
  assert.equal((await loadSessions())[CALLER_ID]!.accountId, 'a');
});

test('the = form of --session-id and its position among the client arguments are preserved', async (t) => {
  const r = await rig(t);
  assert.deepEqual(await prepareClaudeArgs([`--session-id=${CALLER_ID}`], r.config), [`--session-id=${CALLER_ID}`]);
  assert.deepEqual(await prepareClaudeArgs(['--print', '--session-id', CALLER_ID], r.config), ['--print', '--session-id', CALLER_ID]);
  assert.equal(await r.send(CALLER_ID), 200);
});

test('a --session-id that is not a UUID is refused before the relay is asked', async (t) => {
  const r = await rig(t);
  for (const bad of ['not-a-uuid', '3f1c0a92-7b64-4e18-9a1d-2c5e8f47b0d', '', '  ']) {
    await assert.rejects(prepareClaudeArgs(['--session-id', bad], r.config), /--session-id|UUID|requires/i);
  }
  await assert.rejects(prepareClaudeArgs(['--session-id'], r.config), /--session-id requires a UUID/);
  await assert.rejects(prepareClaudeArgs(['--session-id', CALLER_ID, '--session-id', SECOND_ID], r.config), /only once/);
  // Nothing was recorded for a refused ID, so a request that names it stays
  // unregistered rather than binding on a malformed launch.
  assert.equal(await r.send(CALLER_ID), 409);
  assert.deepEqual(r.hits, []);
});

test('an ID already bound to an account keeps that account when it is launched again', async (t) => {
  const r = await rig(t);
  // First launch binds the caller's ID to the first account.
  await prepareClaudeArgs(['--session-id', CALLER_ID], r.config);
  assert.equal(await r.send(CALLER_ID), 200);
  assert.deepEqual(r.hits, ['Bearer fake-a']);
  // The first account is now out of the running for anything new; a second
  // launch of the same ID must still be served by its bound account, not
  // rebound to 'b'.
  await saveState({ version: 1, accounts: { a: { usage: 1, resetsAt: Date.now() + 3600_000, cooldownUntil: Date.now() + 3600_000, cooldownReason: 'quota', lastUsed: null, error: null } } });
  const again = await prepareClaudeArgs(['--session-id', CALLER_ID], r.config);
  assert.deepEqual(again, ['--session-id', CALLER_ID]);
  const binding = (await loadSessions())[CALLER_ID]!;
  assert.equal(binding.accountId, 'a');
  assert.equal(binding.credentialId, 'a');
});

test('a repeated launch of the same named ID records one binding, never a second', async (t) => {
  const r = await rig(t);
  await prepareClaudeArgs(['--session-id', CALLER_ID], r.config);
  await prepareClaudeArgs(['--session-id', CALLER_ID], r.config);
  const ledger = JSON.parse(await readFile(join(dirname(paths().sessions), '.sessions-ledger.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(ledger), [CALLER_ID]);
  assert.equal(ledger[CALLER_ID], 'pending');
  assert.equal(await r.send(CALLER_ID), 200);
  assert.deepEqual(r.hits, ['Bearer fake-a']);
});

test('--session-id with --account keeps the pinned account as its first account', async (t) => {
  const r = await rig(t);
  const args = await prepareClaudeArgs(['--session-id', CALLER_ID, '--account', 'b'], r.config);
  assert.ok(!args.includes('--account'), 'the TeamAI-only flag is consumed before Claude runs');
  // runClient passes the pin as x-teamai-account; registration changed nothing
  // about how that pin reaches the pool.
  assert.equal(await r.send(CALLER_ID, { 'x-teamai-account': 'b' }), 200);
  assert.deepEqual(r.hits, ['Bearer fake-b']);
  assert.equal((await loadSessions())[CALLER_ID]!.accountId, 'b');
});

test('--session-id with --group registers the group and selects only its members', async (t) => {
  const r = await rig(t, { workers: ['b@example.test'] });
  const args = await prepareClaudeArgs(['--session-id', CALLER_ID, '--group', 'workers'], r.config);
  assert.ok(!args.includes('--group'));
  assert.equal(await r.send(CALLER_ID), 200);
  assert.deepEqual(r.hits, ['Bearer fake-b']);
  const session = (await loadSessions())[CALLER_ID]!;
  assert.equal(session.group, 'workers');
  assert.equal(session.accountId, 'b');
});

test('a fork with a caller-named ID registers that new ID, not the resumed one', async (t) => {
  const r = await rig(t);
  const args = await prepareClaudeArgs(['--resume', SECOND_ID, '--fork-session', '--session-id', CALLER_ID], r.config);
  assert.deepEqual(args, ['--resume', SECOND_ID, '--fork-session', '--session-id', CALLER_ID]);
  // Only the forked ID is registered; the resumed ID is a different
  // conversation and would have to have been bound already.
  assert.deepEqual(Object.keys(await loadSessions()), []);
  assert.equal(await r.send(CALLER_ID), 200);
  assert.equal(await r.send(SECOND_ID), 409);
  assert.deepEqual(r.hits, ['Bearer fake-a']);
});

test('a fork without a named ID is issued one so its new conversation can bind', async (t) => {
  const r = await rig(t);
  const existing = '11111111-2222-4333-8444-555555555555';
  const forked = await prepareClaudeArgs(['--resume', existing, '--fork-session'], r.config);
  assert.equal(forked[0], '--session-id');
  const issued = forked[1]!;
  assert.notEqual(issued, existing);
  assert.deepEqual(forked.slice(2), ['--resume', existing, '--fork-session']);
  assert.equal(await r.send(issued), 200);
  assert.equal(await r.send(existing), 409);
  assert.deepEqual(r.hits, ['Bearer fake-a']);
});

test('--session-id alongside resume is refused unless the launch forks, and records nothing', async (t) => {
  const r = await rig(t);
  for (const args of [['--resume', SECOND_ID, '--session-id', CALLER_ID], ['--continue', '--session-id', CALLER_ID], ['-r', SECOND_ID, '--session-id', CALLER_ID]]) {
    await assert.rejects(prepareClaudeArgs(args, r.config), /--fork-session/);
  }
  assert.deepEqual(Object.keys(await loadSessions()), []);
  assert.equal(await r.send(CALLER_ID), 409);
});

test('resume, continue and an argument-less launch keep their previous behaviour', async (t) => {
  const r = await rig(t);
  for (const args of [['--resume', 'unknown'], ['--resume=unknown'], ['--continue'], ['-r', 'unknown'], ['-c'], ['-runknown'], ['-pc'], ['-cr']]) {
    assert.deepEqual(await prepareClaudeArgs(args, r.config), args, 'a resume pass-through is unchanged');
  }
  // A launch that names no session is still a new conversation: the relay
  // issues the ID, exactly as before.
  const fresh = await prepareClaudeArgs([], r.config);
  assert.equal(fresh[0], '--session-id');
  assert.match(fresh[1]!, /^[0-9a-f-]{36}$/);
  const printed = await prepareClaudeArgs(['--print', 'synthetic'], r.config);
  assert.equal(printed[0], '--session-id');
  assert.deepEqual(printed.slice(2), ['--print', 'synthetic']);
  assert.deepEqual(Object.keys(await loadSessions()), []);
  assert.equal(await r.send(fresh[1]!), 200);
  assert.equal(await r.send(printed[1]!), 200);
  assert.deepEqual(r.hits, ['Bearer fake-a', 'Bearer fake-a']);
});

test('a flag-looking word after -- belongs to the prompt and is not read as --session-id', async (t) => {
  const r = await rig(t);
  const args = await prepareClaudeArgs(['--print', '--', '--session-id', 'not-a-uuid'], r.config);
  assert.equal(args[0], '--session-id');
  assert.deepEqual(args.slice(2), ['--print', '--', '--session-id', 'not-a-uuid']);
});

test('registration over the control port is loopback- and token-gated and validates its body', async (t) => {
  const r = await rig(t);
  const denied = await r.register({ sessionId: CALLER_ID }, {}); await denied.text(); assert.equal(denied.status, 401);
  const forged = await r.register({ sessionId: CALLER_ID }, { authorization: 'Bearer forged' }); await forged.text(); assert.equal(forged.status, 401);
  for (const [body, status] of [[{ sessionId: 'not-a-uuid' }, 400], [{}, 400], [{ sessionId: CALLER_ID, group: 'missing' }, 400], [null, 400], ['x', 400]] as const) {
    const response = await r.register(body); await response.text(); assert.equal(response.status, status, JSON.stringify(body));
  }
  const created = await r.register({ sessionId: CALLER_ID }); assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { sessionId: CALLER_ID, status: 'registered' });
  const repeated = await r.register({ sessionId: CALLER_ID }); assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), { sessionId: CALLER_ID, status: 'pending' });
  assert.equal(await r.send(CALLER_ID), 200);
  const bound = await r.register({ sessionId: CALLER_ID }); assert.equal(bound.status, 200);
  assert.deepEqual(await bound.json(), { sessionId: CALLER_ID, status: 'already_bound' });
  assert.equal((await loadSessions())[CALLER_ID]!.accountId, 'a');
});

test('a bound named ID keeps its binding and its group, and another group cannot take it over', async (t) => {
  const r = await rig(t, { first: ['a'], second: ['b'] });
  await prepareClaudeArgs(['--session-id', CALLER_ID, '--group', 'first'], r.config);
  assert.equal(await r.send(CALLER_ID), 200);
  const binding = (await loadSessions())[CALLER_ID]!;
  assert.equal(binding.group, 'first'); assert.equal(binding.accountId, 'a');
  // Registering the same ID under another group is reported as already bound:
  // registration never rewrites the binding, so the recorded group is what
  // dispatch enforces, exactly as for a resume.
  const again = await r.register({ sessionId: CALLER_ID, group: 'second' }); assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { sessionId: CALLER_ID, status: 'already_bound', group: 'first' });
  const unchanged = (await loadSessions())[CALLER_ID]!;
  assert.equal(unchanged.group, 'first'); assert.equal(unchanged.accountId, 'a');
  // Launching under the other group still runs; dispatch refuses the request
  // because the session's recorded group is 'first', not 'second'.
  await prepareClaudeArgs(['--session-id', CALLER_ID, '--group', 'second'], r.config);
  assert.equal(await r.send(CALLER_ID, { 'x-teamai-group': 'second' }), 409);
  assert.deepEqual(r.hits, ['Bearer fake-a']);
  assert.equal((await loadSessions())[CALLER_ID]!.group, 'first');
});

test('registration refuses a non-UUID and a non-POST without writing any ledger entry', async (t) => {
  const r = await rig(t);
  const never = await r.register({ sessionId: 'chosen-by-the-client' }); assert.equal(never.status, 400); await never.text();
  const wrongMethod = await fetch(`http://127.0.0.1:${r.config.proxy.controlPort}${CLAUDE_SESSION_REGISTER_PATH}`, { headers: { authorization: `Bearer ${r.config.proxy.clientToken}` } });
  await wrongMethod.text(); assert.equal(wrongMethod.status, 405);
  assert.equal(await r.send('chosen-by-the-client'), 409);
  assert.deepEqual(r.hits, []);
});

test('the register handler answers its own path only', async () => {
  let handled = true;
  const server = createServer(async (req, res) => { handled = await handleClaudeSessionRegister(req, res, undefined, 'synthetic'); if (!handled) res.writeHead(404).end(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address(); assert(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/claude/sessions`, { method: 'POST', headers: { authorization: 'Bearer synthetic' }, body: '{}' });
    await response.text(); assert.equal(response.status, 404); assert.equal(handled, false);
  } finally { server.closeAllConnections(); server.close(); }
});
