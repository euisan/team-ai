// The lines `teamai accounts` prints: every relayed account (Claude, Codex),
// each with its pace — used share minus the share of its weekly window that
// has passed — or "n/a" when that is not known. Reads only what the relay
// already saved in state.json; no credential is touched.
import { formatPace, pacingDeviation } from './pacing.js';
import type { PersistedState, ProviderId, TeamAIConfig } from './types.js';

export function accountLines(config: TeamAIConfig, state: PersistedState, filter: ProviderId | undefined, now: number): string[] {
  const lines: string[] = [];
  for (const a of config.accounts.filter((x) => !filter || x.provider === filter)) {
    const saved = state.accounts[a.credentialId];
    const usage = saved?.usage == null ? 'unknown' : `${Math.round(saved.usage * 100)}%`;
    const pace = formatPace(pacingDeviation(saved?.windows || {}, false, now));
    lines.push(`${a.provider.padEnd(7)} ${a.enabled ? 'on ' : 'off'} ${usage.padStart(7)} ${a.priority === null ? 'auto' : `#${a.priority}`} ${a.label}  pace ${pace}`);
  }
  return lines;
}
