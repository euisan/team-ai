import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccountPool } from './account-pool.js';
import { resolveClaudeLaunchSelection } from './claude-account-pin.js';
import { secureEqual } from './proxy.js';
import { isLoopback } from './reset-credit-control.js';
import { adoptableSessionId, claudeSessionUuid, issueClaudeSession, registerClaudeSession, setClaudeSessionPinIntent } from './storage.js';
import type { ClaudeSessionPinIntent, TeamAIConfig } from './types.js';

export const CLAUDE_SESSION_PATH = '/claude/sessions';
export const CLAUDE_SESSION_REGISTER_PATH = '/claude/sessions/register';
export const CLAUDE_SESSION_ADOPT_PATH = '/claude/sessions/adopt';
export const CLAUDE_SESSION_REBIND_PATH = '/claude/sessions/rebind';
const SESSION_BODY_LIMIT = 4096;

export type RegisterReply = {
  sessionId?: string;
  group?: string;
  status?: 'registered' | 'pending' | 'already_bound';
  error?: string;
};
export type AdoptReply = { sessionId?: string; account?: string; status?: 'adopted' | 'already_bound'; error?: string };
type RebindRequest = { intent: ClaudeSessionPinIntent; force?: boolean } | { account: string; pin?: boolean; force?: boolean };
type RebindReply = { sessionId?: string; intent?: ClaudeSessionPinIntent | 'legacy'; account?: string; moved?: boolean; error?: string };

function send(res: ServerResponse, status: number, value: AdoptReply | RegisterReply | RebindReply): void { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); }

function allowSessionPost(req: IncomingMessage, res: ServerResponse, token: string): boolean {
  if (!isLoopback(req.socket.remoteAddress)) { req.resume(); send(res, 403, { error: 'local only' }); return false; }
  if (!secureEqual(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), token)) { req.resume(); send(res, 401, { error: 'Unauthorized' }); return false; }
  if (req.method !== 'POST') { req.resume(); send(res, 405, { error: 'Use POST' }); return false; }
  return true;
}

async function readSessionPost(req: IncomingMessage, res: ServerResponse, expected: string): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []; let size = 0;
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > SESSION_BODY_LIMIT) { send(res, 413, { error: 'Request body too large' }); req.resume(); return null; }
      chunks.push(chunk as Buffer);
    }
  } catch {
    if (!res.destroyed) send(res, 400, { error: 'Could not read request body' });
    return null;
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { send(res, 400, { error: `Body must be JSON: ${expected}` }); return null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) { send(res, 400, { error: 'Body must be a JSON object' }); return null; }
  return body as Record<string, unknown>;
}

// Registration of a conversation ID the launcher was given with --session-id
// (directly, or supplied by the launcher for a fork). Same gate as issuance:
// loopback, then the client token. The relay records the ID as pending, so the
// first request binds it through the ordinary dispatch rules — the account pool,
// an --account pin and group membership are unchanged by having named the ID.
// An ID that is already bound is reported with its recorded group and is not
// re-registered; dispatch then enforces that binding, as for a resume.
export async function handleClaudeSessionRegister(req: IncomingMessage, res: ServerResponse, pool: AccountPool | undefined, token: string, log: (message: string) => void = () => {}): Promise<boolean> {
  if (new URL(req.url || '/', 'http://localhost').pathname !== CLAUDE_SESSION_REGISTER_PATH) return false;
  if (!allowSessionPost(req, res, token)) return true;
  const body = await readSessionPost(req, res, '{"sessionId": "...", "group"?: "..."}');
  if (!body) return true;
  const sessionId = claudeSessionUuid(body.sessionId);
  if (!sessionId) { send(res, 400, { error: 'Invalid sessionId: --session-id requires a UUID' }); return true; }
  if (body.group !== undefined && (typeof body.group !== 'string' || !pool?.hasGroup(body.group))) { send(res, 400, { error: 'Unknown Claude group' }); return true; }
  const group = body.group as string | undefined;
  try {
    const outcome = await registerClaudeSession(sessionId, group);
    switch (outcome.status) {
      case 'already_bound':
        log(`Claude session ${sessionId} launched by explicit ID: already bound${outcome.group === undefined ? '' : ` to group ${outcome.group}`}`);
        send(res, 200, { sessionId, status: 'already_bound', ...(outcome.group === undefined ? {} : { group: outcome.group }) });
        return true;
      case 'pending':
        send(res, 200, { sessionId, status: 'pending', ...(outcome.group === undefined ? {} : { group: outcome.group }) });
        return true;
      default:
        if (outcome.group !== undefined) log(`Claude session ${sessionId} registered for group ${outcome.group}`);
        send(res, 201, { sessionId, status: 'registered', ...(outcome.group === undefined ? {} : { group: outcome.group }) });
        return true;
    }
  } catch {
    send(res, 500, { error: 'Claude session storage unavailable; refusing to launch with an unregistered ID' });
    return true;
  }
}

// Recording a conversation that was already running before this relay issued
// IDs (after an upgrade, say) as first bound to an account the administrator
// names. Same gate as issuance: loopback, then the client token. The body
// names the conversation and the account; the relay takes the credential and
// the actual account id from its own pool, and neither is ever sent back.
export async function handleClaudeSessionAdopt(req: IncomingMessage, res: ServerResponse, pool: AccountPool | undefined, token: string, log: (message: string) => void = () => {}): Promise<boolean> {
  if (new URL(req.url || '/', 'http://localhost').pathname !== CLAUDE_SESSION_ADOPT_PATH) return false;
  if (!allowSessionPost(req, res, token)) return true;
  const body = await readSessionPost(req, res, '{"sessionId": "...", "account": "..."}');
  if (!body) return true;
  const sessionId = adoptableSessionId(body.sessionId);
  if (!sessionId) { send(res, 400, { error: 'Invalid sessionId: visible ASCII without commas, at most 256 characters, not a prototype property name' }); return true; }
  if (typeof body.account !== 'string' || !body.account.trim()) { send(res, 400, { error: 'Missing account: a Claude account label or id' }); return true; }
  if (!pool) { send(res, 404, { error: 'Account not found among Claude accounts' }); return true; }
  const result = await pool.adoptClaudeSession(sessionId, body.account.trim());
  const label = result.account?.label;
  switch (result.status) {
    case 'adopted':
      log(`Claude session ${sessionId} adopted: first account ${label}`);
      send(res, 201, { sessionId, account: label, status: 'adopted' }); return true;
    case 'already_bound': send(res, 200, { sessionId, account: label, status: 'already_bound' }); return true;
    case 'conflict': send(res, 409, { error: 'Session is already bound to another account; its binding is unchanged' }); return true;
    case 'pending': send(res, 409, { error: 'Session was issued by this relay and is still pending; its first request binds it' }); return true;
    case 'unknown_account': send(res, 404, { error: 'Account not found among Claude accounts' }); return true;
    case 'ambiguous_account': send(res, 400, { error: 'Several Claude accounts have that label; name the account by id' }); return true;
    case 'unusable_account': send(res, 400, { error: `Account cannot take the session: ${result.reason ?? 'unusable'}` }); return true;
    default: send(res, 500, { error: 'Claude session storage unavailable; nothing recorded' }); return true;
  }
}

// `teamai adopt claude`: the request to a running relay's control port.
export async function requestClaudeAdopt(config: TeamAIConfig, sessionId: string, account: string): Promise<{ status: number; body: AdoptReply }> {
  const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
  const response = await fetch(`http://${config.proxy.host}:${port}${CLAUDE_SESSION_ADOPT_PATH}`, {
    method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, account }), signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => ({})) as AdoptReply;
  return { status: response.status, body };
}

export async function handleClaudeSessionRebind(req: IncomingMessage, res: ServerResponse, token: string, pool?: AccountPool): Promise<boolean> {
  if (new URL(req.url || '/', 'http://localhost').pathname !== CLAUDE_SESSION_REBIND_PATH) return false;
  if (!allowSessionPost(req, res, token)) return true;
  const body = await readSessionPost(req, res, '{"sessionId": "...", "intent": "auto" | "pinned"} or {"sessionId": "...", "account": "...", "pin"?: true}');
  if (!body) return true;
  const sessionId = adoptableSessionId(body.sessionId);
  if (!sessionId) { send(res, 400, { error: 'Invalid Claude session ID' }); return true; }
  const { account, intent, pin, force } = body;
  if (force !== undefined && typeof force !== 'boolean') { send(res, 400, { error: 'force must be a boolean' }); return true; }
  if (account !== undefined) {
    if (typeof account !== 'string' || !account.trim()) { send(res, 400, { error: 'Target must be a Claude account label or id' }); return true; }
    if (intent !== undefined || (pin !== undefined && typeof pin !== 'boolean')) {
      send(res, 400, { error: 'An account move takes an optional boolean pin, without an intent field' }); return true;
    }
    if (!pool) { send(res, 404, { error: 'Account not found among Claude accounts' }); return true; }
    try {
      const result = await pool.moveClaudeSession(sessionId, account.trim(), pin === true, force === true);
      switch (result.status) {
        case 'ok': send(res, 200, { sessionId, account: result.account, intent: result.intent, moved: result.moved }); break;
        case 'missing': send(res, 404, { error: 'No recorded binding for this Claude session' }); break;
        case 'pending': send(res, 409, { error: 'Claude session is still pending; its first request binds it' }); break;
        case 'force_required': send(res, 409, { error: 'Claude session is pinned; use --to <account> --force to move it' }); break;
        case 'unknown_account': send(res, 404, { error: 'Account not found among Claude accounts' }); break;
        case 'invalid_target': send(res, 400, { error: `Account cannot take the session: ${result.reason}` }); break;
      }
    } catch {
      send(res, 500, { error: 'Claude session storage unavailable; session could not be moved' });
    }
    return true;
  }
  if (pin !== undefined) { send(res, 400, { error: 'pin requires a target account' }); return true; }
  if (intent !== 'auto' && intent !== 'pinned') { send(res, 400, { error: 'Pin intent must be auto or pinned' }); return true; }
  if (force && intent !== 'auto') {
    send(res, 400, { error: 'force requires --auto or --to' }); return true;
  }
  try {
    const result = await setClaudeSessionPinIntent(sessionId, intent, force === true);
    switch (result) {
      case 'ok': send(res, 200, { sessionId, intent }); break;
      case 'missing': send(res, 404, { error: 'No recorded binding for this Claude session' }); break;
      case 'pending': send(res, 409, { error: 'Claude session is still pending; its first request binds it' }); break;
      case 'force_required': send(res, 409, { error: 'Claude session is pinned; use --auto --force to allow rebinding' }); break;
    }
  } catch {
    send(res, 500, { error: 'Claude session storage unavailable; pin intent could not be changed' });
  }
  return true;
}

export async function requestClaudeRebind(config: TeamAIConfig, sessionId: string, request: RebindRequest): Promise<{ status: number; body: RebindReply }> {
  const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
  const response = await fetch(`http://${config.proxy.host}:${port}${CLAUDE_SESSION_REBIND_PATH}`, {
    method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, ...request }), signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => ({})) as RebindReply;
  return { status: response.status, body };
}

export async function handleClaudeSessionControl(req: IncomingMessage, res: ServerResponse, token: string, pool?: AccountPool): Promise<boolean> {
  if (req.url !== CLAUDE_SESSION_PATH) return false;
  res.setHeader('content-type', 'application/json');
  if (!secureEqual(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), token)) {
    res.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' })); return true;
  }
  if (req.method !== 'POST') { res.writeHead(405).end(JSON.stringify({ error: 'Use POST' })); return true; }
  // A group narrows selection; the relay still generates the conversation ID.
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > SESSION_BODY_LIMIT) { req.resume(); res.writeHead(413).end(JSON.stringify({ error: 'Request body too large' })); return true; }
    chunks.push(chunk as Buffer);
  }
  let group: string | undefined;
  if (size) {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { group?: unknown };
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Body must be an object');
      if (body.group !== undefined) {
        if (typeof body.group !== 'string' || !pool?.hasGroup(body.group)) throw new Error('Unknown Claude group');
        group = body.group;
      }
    } catch (error) { res.writeHead(400).end(JSON.stringify({ error: (error as Error).message })); return true; }
  }
  try { const sessionId = await issueClaudeSession(group); res.writeHead(201).end(JSON.stringify({ sessionId, ...(group === undefined ? {} : { group }) })); }
  catch { res.writeHead(500).end(JSON.stringify({ error: 'Claude session storage unavailable; refusing new session' })); }
  return true;
}

// The conversation ID a launcher was asked to use, and whether it forks.
// Parsed only before `--`: after it, words belong to the prompt and are left to
// Claude Code. --session-id must be a UUID, which is also what Claude Code
// itself requires; anything else is refused before the relay is asked.
export function parseClaudeSessionFlags(args: string[]): { sessionId?: string; fork: boolean } {
  let sessionId: string | undefined;
  let fork = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg === '--fork-session') { fork = true; continue; }
    if (arg !== '--session-id' && !arg.startsWith('--session-id=')) continue;
    if (sessionId !== undefined) throw new Error('--session-id may be supplied only once');
    const value = arg === '--session-id' ? args[++i] : arg.slice('--session-id='.length);
    if (!value || value.startsWith('-')) throw new Error('--session-id requires a UUID');
    const id = claudeSessionUuid(value);
    if (id === null) throw new Error(`Invalid --session-id "${value}": Claude Code requires a UUID`);
    sessionId = id;
  }
  return { sessionId, fork };
}

// Ask the relay to record a caller-named conversation ID as pending, so its
// first request can bind it through the ordinary dispatch rules.
async function requestClaudeSessionRegister(config: TeamAIConfig, sessionId: string, group?: string): Promise<RegisterReply> {
  const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
  const response = await fetch(`http://${config.proxy.host}:${port}${CLAUDE_SESSION_REGISTER_PATH}`, {
    method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(group === undefined ? { sessionId } : { sessionId, group }), signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => ({})) as RegisterReply;
  if (!response.ok) {
    const reason = body.error ?? (response.status === 404 ? 'the relay does not offer this endpoint; update and restart it' : 'registration refused');
    throw new Error(`Cannot register Claude session ${sessionId} (control ${response.status}): ${reason}`);
  }
  return body;
}

export async function prepareClaudeArgs(input: string[], config: TeamAIConfig): Promise<string[]> {
  const { args, group, resume } = await resolveClaudeLaunchSelection(input, config);
  const chosen = parseClaudeSessionFlags(args);
  // A resumed or continued conversation reuses its recorded ID, so it needs no
  // registration; that path is unchanged. Claude Code refuses a named ID here
  // unless the launch forks, and refusing before registering keeps the ledger
  // free of an ID that never started.
  if (resume && !chosen.fork) {
    if (chosen.sessionId !== undefined) throw new Error('--session-id with --resume or --continue also needs --fork-session; Claude Code forks to a new conversation ID');
    return [...args];
  }
  // A caller-named ID is registered under that exact ID and passed through
  // untouched. The relay never rewrites it, and an ID that is already bound
  // keeps its binding: its first request is served on that account, never
  // rebound, exactly as a resume is.
  if (chosen.sessionId !== undefined) {
    const reply = await requestClaudeSessionRegister(config, chosen.sessionId, group);
    // An already-bound conversation keeps its recorded group; dispatch enforces
    // it, as it does for a resume. Anything else must echo the group the
    // launcher asked for, or the launch would silently escape it.
    if (reply.status !== 'already_bound' && group !== undefined && reply.group !== group) throw new Error('Relay did not confirm the session group; update/restart the relay before launching a grouped session');
    return [...args];
  }
  // No ID named: a new conversation, or a fork whose ID Claude Code would
  // otherwise invent on its own, invisible to the relay. The relay issues one
  // here and it is passed ahead of the client's arguments, so both cases bind
  // like any new session.
  const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
  const response = await fetch(`http://${config.proxy.host}:${port}${CLAUDE_SESSION_PATH}`, {
    method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}`, 'content-type': 'application/json' }, body: JSON.stringify(group === undefined ? {} : { group }), signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Cannot register new Claude session (control ${response.status}); check session storage and update/restart the relay if needed`);
  const body = await response.json() as { sessionId?: unknown; group?: unknown };
  if (typeof body.sessionId !== 'string' || claudeSessionUuid(body.sessionId) === null) throw new Error('Relay returned an invalid Claude session ID');
  if (group !== undefined && body.group !== group) throw new Error('Relay did not confirm the session group; update/restart the relay before launching a grouped session');
  return ['--session-id', body.sessionId, ...args];
}
