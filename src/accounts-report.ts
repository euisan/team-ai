// The lines `teamai accounts` prints: every relayed account (Claude, Codex),
// then, unless one provider was asked for, every usage group of the other
// agents the dashboard shows (Antigravity, OpenCode Go, Grok, Command Code),
// each with its pace — used share minus the share of its window that has
// passed — or "n/a" when that is not known. Reads only what the relay
// already saved in state.json; no credential is touched.
import { EXTERNAL_PROVIDERS, NAMES, externalDeviation } from './external-usage.js';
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
  if (filter) return lines;
  for (const provider of EXTERNAL_PROVIDERS) {
    const external = state.external?.[provider]; if (!external) continue;
    const groups = external.groups.length ? external.groups : [{ name: NAMES[provider], windows: [] }];
    for (const group of groups) {
      const name = group.name === NAMES[provider] ? group.name : `${NAMES[provider]} / ${group.name}`;
      // The window the pace is read against is the one shown beside it.
      const deviation = externalDeviation(provider, group.windows, now);
      const paced = deviation === null ? null : group.windows.find((w) => externalDeviation(provider, [w], now) !== null);
      const used = paced?.usedPercent == null ? 'unknown' : `${Math.round(paced.usedPercent)}%`;
      lines.push(`${'agent'.padEnd(7)} ${external.status.padEnd(3)} ${used.padStart(7)} (${paced ? paced.label : '-'}) ${name}  pace ${formatPace(deviation)}`);
    }
  }
  return lines;
}
