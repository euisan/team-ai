import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WARM_DELAY_AFTER_RESET_MS, WARM_RETRY_MAX_MS, WARM_RETRY_MS, WINDOW_START_TOLERANCE_MS, type WarmAccount } from './warm-schedule.js';
import { Warmer, type WarmSpec } from './warmer.js';

const run = promisify(execFile);
const WINDOW_MS = 5 * 60 * 60_000;
const SAMPLE_INTERVAL_MS = 30_000;
const SAMPLE_TOLERANCE_MS = 15_000;
const INVALID_MODEL = 'invalid model selection';
const GROUPS = [
  { id: 'gemini', label: 'Gemini Models', models: ['gemini-4-hydrogen-low', 'gemini-4-neon-low'] },
  { id: '3p', label: 'Claude and GPT models', models: ['claude-sonnet-5-5-low', 'claude-opus-5-5-low'] },
] as const;

type Bucket = { id?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown };
type QuotaGroup = { name?: unknown; buckets?: Array<Bucket | null> };
type UsageOutput = { status?: string; command?: { name?: string; data?: { groups?: Array<QuotaGroup | null> } } };
type Sample = { requestedAt: number; groups: Array<QuotaGroup | null>; error?: string };
type ResetSample = { requestedAt: number; resetsAt: number };
type Options = Pick<ConstructorParameters<typeof Warmer>[1], 'log' | 'trace' | 'nowFn' | 'setTimeoutFn' | 'clearTimeoutFn' | 'timeoutMs'> & { usageTimeoutMs?: number };

function quota(group: QuotaGroup | null | undefined, id: string, window: string, requestedAt: number) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const bucket = buckets.find((b) => b?.id === id && b.window === window);
  const fraction = bucket?.remaining_fraction;
  const reset = bucket?.reset_time;
  if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return null;
  const resetsAt = typeof reset === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(reset) ? Date.parse(reset) : NaN;
  // Some accounts report the Unix epoch for an unavailable quota bucket.
  return { usage: 1 - fraction, resetsAt: Number.isFinite(resetsAt) && resetsAt > requestedAt ? resetsAt : null };
}

async function agy(args: string[], { timeoutMs, signal }: WarmSpec, cwd?: string): Promise<string> {
  const env = { ...process.env };
  delete env.TEAMAI_PROXY_TOKEN;
  try {
    const { stdout } = await run('agy', args, { cwd, env, signal, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
    return stdout;
  } catch (error) {
    const failure = error as { killed?: boolean; signal?: string };
    if (!signal.aborted && failure.killed && failure.signal === 'SIGKILL') {
      throw Object.assign(new Error('agy timed out'), { code: 'ETIMEDOUT' });
    }
    throw error;
  }
}

async function warm(model: string, spec: WarmSpec): Promise<number | typeof INVALID_MODEL> {
  const cwd = await mkdtemp(join(tmpdir(), 'teamai-agy-warm-'));
  try {
    const output = await agy(['-p', 'Reply OK.', '--model', model, '--output-format', 'json', '--disable-slash-commands'], spec, cwd);
    return (JSON.parse(output) as UsageOutput | null)?.status === 'SUCCESS' ? 0 : 1;
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string };
    if (typeof failure.code === 'number') {
      if (/invalid model selection/i.test(`${failure.stderr}\n${failure.stdout}`)) return INVALID_MODEL;
      return failure.code;
    }
    throw error;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function createAgyWarmer(options: Options = {}): Warmer {
  const now = options.nowFn ?? Date.now;
  const groups = GROUPS.map((group) => ({
    ...group,
    account: { id: group.id, label: group.label } as WarmAccount & { id: string; label: string },
    model: undefined as string | undefined,
    modelError: null as string | null,
    candidate: null as ResetSample | null,
    readFailures: 0,
    unknownResetRetryAt: -Infinity,
    sentAt: null as number | null,
  }));
  let pending: { signal: AbortSignal; read: Promise<Sample> } | undefined;
  let modelsReadSignal: AbortSignal | undefined;

  async function readUsage(signal: AbortSignal): Promise<Sample> {
    const spec = { timeoutMs: options.usageTimeoutMs ?? 20_000, signal };
    let requestedAt = now();
    let command = 'models';
    try {
      // Share discovery between groups and keep the selection until the warmer restarts.
      if (modelsReadSignal !== signal) {
        const catalog = await agy(['models'], spec);
        if (signal.aborted) return { requestedAt, groups: [] };
        const ids = new Set<string>();
        for (const line of catalog.split(/\r?\n/)) {
          const [id, name] = line.split('\t');
          if (id && name) ids.add(id);
        }
        for (const group of groups) {
          group.model = group.models.find((id) => ids.has(id));
          group.modelError = group.model ? null : 'no warm-up model available';
        }
        modelsReadSignal = signal;
      }
      command = 'usage';
      requestedAt = now();
      const text = await agy(['usage', '--json'], spec);
      const result = JSON.parse(text) as UsageOutput | null;
      if (result?.status === 'SUCCESS' && result.command?.name === 'usage' && Array.isArray(result.command.data?.groups)) {
        return { requestedAt, groups: result.command.data.groups };
      }
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      const reason = failure.code === 'ENOENT' ? 'agy not found' : failure.code === 'ETIMEDOUT' ? `agy ${command} timed out` : `agy ${command} failed`;
      return { requestedAt, groups: [], error: reason };
    }
    return { requestedAt, groups: [], error: 'unrecognized agy usage response' };
  }

  const warmer: Warmer = new Warmer({ accounts: groups.map((group) => group.account) }, {
    ...options,
    providerId: 'agy',
    requireConfirmation: true,
    warmFn: async (account, spec) => {
      const group = groups.find((entry) => entry.account === account)!;
      if (!group.model) return { code: 1, reason: 'no warm-up model available' };
      // Reserve the attempt before spawning in case the prompt was sent but its exit failed.
      if (account.windows?.primary?.resetsAt === null) group.unknownResetRetryAt = now() + WINDOW_MS;
      group.sentAt = null;
      const result = await warm(group.model, spec);
      if (spec.signal.aborted) return 1;
      if (result === INVALID_MODEL) {
        // Clear eligibility so the scheduler leaves this group idle until discovery runs again.
        group.modelError = result;
        account.error = result;
        account.cooldownUntil = null;
        return { code: 1, reason: result, transient: false };
      }
      if (result === 0) group.sentAt = now();
      return result;
    },
    refreshUsage: async (account, signal) => {
      const group = groups.find((entry) => entry.account === account)!;
      if (pending?.signal !== signal) {
        const read = readUsage(signal).finally(() => { if (pending?.read === read) pending = undefined; });
        pending = { signal, read };
      }
      const sample = await pending.read;
      if (signal.aborted) return;
      if (modelsReadSignal === signal && group.modelError) {
        account.error = group.modelError;
        account.cooldownUntil = null;
        account.windows = {};
        return;
      }
      const { requestedAt } = sample;
      const row = sample.groups.find((entry) => entry?.name === group.label);
      const primary = quota(row, `${group.id}-5h`, '5h', requestedAt);
      const reset = primary?.resetsAt ?? null;
      const remainingMs = reset === null ? Infinity : reset - requestedAt;
      const confirming = group.sentAt !== null && requestedAt > group.sentAt && requestedAt < group.sentAt + WINDOW_MS;
      const usageIncreased = confirming && reset === null && primary != null && primary.usage > 0;
      const canProbe = !confirming && requestedAt >= group.unknownResetRetryAt && primary?.usage === 0;
      const unknown = reset === null ? !usageIncreased && !canProbe : remainingMs > WINDOW_MS + WINDOW_START_TOLERANCE_MS;
      if (!primary || unknown) {
        const delay = Math.min(WARM_RETRY_MAX_MS, WARM_RETRY_MS * 2 ** Math.min(group.readFailures++, 16));
        group.candidate = null;
        const reason = sample.error ?? 'window unknown';
        account.error = confirming && reset === null ? `sent, unconfirmed (${reason})` : reason;
        account.cooldownUntil = now() + delay;
        account.windows = {};
        return;
      }

      group.readFailures = 0;
      let open = reset !== null || usageIncreased;
      let recheckReset = reset;
      if (usageIncreased) {
        options.trace?.(`agy #${groups.indexOf(group) + 1}: usage increased from 0% with reset unknown`);
        // Give the scheduler a near-term recheck while agy has no reset to report.
        recheckReset = now() + WARM_RETRY_MS - WARM_DELAY_AFTER_RESET_MS;
      }
      if (reset !== null && primary.usage === 0 && remainingMs >= WINDOW_MS - WINDOW_START_TOLERANCE_MS) {
        // At full quota a just-opened window also reads about now + 5h. An
        // unopened window's reset moves with the clock; an open reset stays put.
        const previous = group.candidate;
        group.candidate = { requestedAt, resetsAt: reset };
        const elapsed = previous ? requestedAt - previous.requestedAt : 0;
        const moved = previous ? reset - previous.resetsAt : 0;
        if (elapsed < SAMPLE_INTERVAL_MS || (moved !== 0 && Math.abs(moved - elapsed) > SAMPLE_TOLERANCE_MS)) {
          account.error = 'checking window reset';
          account.cooldownUntil = now() + SAMPLE_INTERVAL_MS;
          return;
        }
        open = moved === 0;
      } else {
        group.candidate = null;
      }

      group.sentAt = null;
      const secondary = quota(row, `${group.id}-weekly`, 'weekly', requestedAt);
      account.windows = { primary: { usage: primary.usage, resetsAt: recheckReset, open }, ...(secondary?.resetsAt != null ? { secondary } : {}) };
      account.usageRequestedAt = requestedAt;
      account.error = null;
      account.cooldownUntil = null;
      warmer.onAccountChanged(account);
    },
  });
  return warmer;
}
