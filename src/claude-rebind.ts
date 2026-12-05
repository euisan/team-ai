import { createHash } from 'node:crypto';
import type { TeamAIConfig } from './types.js';

export interface ClaudeRebindSettings { idle: boolean; compaction: boolean; onLimit: boolean }

// `cold` is the pre-split switch for both cache-cold moves. `cold: false` still
// turns idle and compaction moves off together; `cold: true` is not an opt-in
// to idle moves, which have their own `idle` flag (default off).
export function claudeRebindSettings(config: Pick<TeamAIConfig, 'claudeRebind'>): ClaudeRebindSettings {
  const value = config.claudeRebind;
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
    throw new Error('claudeRebind must be an object');
  }
  for (const key of ['cold', 'idle', 'compaction', 'onLimit'] as const) {
    if (value?.[key] !== undefined && typeof value[key] !== 'boolean') throw new Error(`claudeRebind.${key} must be true or false`);
  }
  const cold = value?.cold !== false;
  return { idle: cold && (value?.idle ?? false), compaction: cold && (value?.compaction ?? true), onLimit: value?.onLimit ?? true };
}

// Some subscription rejections carry only a message. Generic rate limits can
// be temporary throttling and are handled by the normal retry logic.
export function claudeUsageLimit(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { error?: { type?: string; message?: unknown } } | null;
    const error = parsed?.error;
    return error?.type === 'rate_limit_error' && typeof error.message === 'string'
      && /\busage limit\b|\bhit your limit\b/i.test(error.message);
  } catch { return false; }
}

export interface ClaudeCacheRequest {
  fingerprint: string;
  messages: number;
  compact: boolean;
  ttlMs: number;
}

export function claudeCacheRequest(body: unknown, beta: string | string[] | undefined): ClaudeCacheRequest | undefined {
  const request = body as { messages?: unknown; system?: unknown; tools?: unknown } | null;
  const messages = request?.messages;
  if (!Array.isArray(messages) || !messages.length) return;
  const first = messages[0] as { role?: unknown; content?: unknown } | null;
  if (first?.role !== 'user' || (typeof first.content !== 'string' && !Array.isArray(first.content))) return;
  const last = messages.at(-1) as { role?: unknown; content?: unknown } | null;
  const compact = last?.role === 'user' && typeof last.content === 'string'
    && (/\b(?:summari[sz]e|summary)\b/i.test(last.content) && last.content.includes('<summary>')
      || String(beta ?? '').split(',').some((value) => value.trim() === 'fallback-credit-2026-06-01'));
  // Cache markers can shift between messages as the conversation grows. They
  // carry a lifetime, but don't identify the content at the start of the turn.
  const fingerprint = createHash('sha256').update(JSON.stringify(first.content, (key, value: unknown) => key === 'cache_control' ? undefined : value)).digest('hex');
  const longTtl = (blocks: unknown): boolean => Array.isArray(blocks)
    && blocks.some((block: { cache_control?: { ttl?: string } } | null) => block?.cache_control?.ttl === '1h');
  const hour = longTtl([body]) || longTtl(request?.system) || longTtl(request?.tools)
    || messages.some((message: { content?: unknown } | null) => longTtl(message?.content));
  return { fingerprint, messages: messages.length, compact, ttlMs: (hour ? 61 : 6) * 60_000 };
}
