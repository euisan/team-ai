# Design: moving a pinned Claude session to another account

This study describes the relay at `main` commit `a2f9af0` on 2026-12-04. PR #59
shipped automatic cold-cache and shared-quota moves. PR #60 adds pin-intent
changes and an explicit target. The options below record the original proposal.

Today every Claude Code session stays on its first account for life (see
README, "Claude session pinning and resumption"). A long-running conversation
therefore lives on one account and stops when that account's 5-hour or weekly
window is spent. This document looks at two moments when the relay could move
a session to another account: after a compaction, and when the bound account
runs out of quota. It weighs what each move costs and proposes a staged design.

## 1. What the pin protects

What the code and history show:

- 640d290 introduced session affinity "so the upstream prompt cache — which
  is scoped per account — stays warm". df06d7e and 5ce23e9 give the same reason.
- #38 made the pin permanent and blocked every handover path. Its commit
  message also says it keeps a conversation's history from going to other
  accounts.
- The Messages API keeps no conversation state on the server. Captured on
  Claude Code 2.1.330 against a synthetic upstream, each request carries:
  - the full system prompt (3 blocks)
  - all tools
  - every message so far
  - three `cache_control` breakpoints with the default 5-minute TTL
- The relay already rewrites `Authorization` and `metadata.user_id.account_uuid`
  for whichever account it sends to (`claudeProvider.buildHeaders` /
  `rewriteBody` in `src/providers.ts`). Before #38, quota handover did happen,
  and conversations went on.

What actually breaks on a move:

| Item | Effect of sending the same conversation to another account |
|---|---|
| Message history | Unaffected; the client resends it. |
| Prompt cache | Lost. Caches are per organization, so the first request on the new account writes the whole context. |
| Thinking signatures | Documented as portable across platforms. Portability across organizations is not documented; it should be verified with two accounts and a tiny conversation. |
| Server-tool blocks (e.g. encrypted web-search results) | Unverified. They may be bound to the organization. |
| Data boundary | The conversation's content reaches another account's organization. This is a policy choice, not a technical one. |

So the pin is mostly a cost control. The cost appears only when the cache on
the old account is still warm.

## 2. Measurements

### 2.1 Compaction request shape

Setup:

- Claude Code 2.1.330 in print mode, with an isolated `CLAUDE_CONFIG_DIR` and
  `HOME` and a fake API key.
- A local fake upstream that recorded only the request structure: header names,
  beta flags, message count, block types and lengths, and hashes.
- Three compactions: manual `/compact` twice, and automatic compaction once,
  forced with `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` and a large reported
  `input_tokens`.

| Signal | Observation |
|---|---|
| Session id | Same header and metadata id before, during and after compaction. |
| Compaction request | Same model, tools and system as the previous turn, plus the whole history and one appended string user message asking for a `<summary>`. The instruction hash was identical for manual and automatic compaction. |
| `anthropic-beta` | `fallback-credit-2026-06-01` appeared on all 3 compaction requests and on none of the 9 other requests. It is undocumented, so treat it as a hint only. |
| Next request | `messages[0]` becomes the summary, and the message count drops (6–8 → 5). The first system block (74 chars, uncached) changes; the cached system blocks and the tools do not. |

The compaction request is built to read the existing cache, so it must stay on
the old account. The most robust signal is structural: the conversation's
first-message fingerprint changes and the message count drops.

### 2.2 Does compaction already drop the cache?

The figures come from this machine's Claude Code transcripts (usage numbers
only, four real compactions):

| Trigger | Context before | Context after | First request after: cache read | cache write |
|---|---|---|---|---|
| auto | 968,816 | 18,464 | 23,347 | 35,641 |
| manual | 995,954 | 26,080 | (no request recorded) | — |
| auto | 968,069 | 13,777 | 21,070 | 39,324 |
| auto | 966,756 | 16,402 | 21,070 | 48,012 |

Only the shared tools-and-system prefix (about 21–23k tokens) is read after a
compaction. The roughly 960k-token conversation cache is never used again.
Moving the session right after compaction therefore costs about 1.15 × 21k ≈
24k input-token equivalents, and nothing if the new account served the same
prefix within the TTL.

### 2.3 Idle time already drops the cache

The sample is 30 days of main-thread requests whose previous context exceeded
20k tokens. A request counts as cold when its cache read was below half of the
previous context.

| Gap since the previous request | Pairs | Cold | Tokens re-written when cold |
|---|---|---|---|
| < 5 min | 49,767 | 13 (0.03%) | 3.0M |
| 5–60 min | 2,106 | 1,913 (91%) | 877M |
| > 60 min | 52 | 51 | 24.5M |

One-hour TTL writes are rare (1.4M tokens in total). When a user pauses for
more than five minutes, the cache is already gone, so a move at that point
costs nothing extra.

### 2.4 Cost of a move with a warm cache

The figures use API price ratios: read 0.1×, 5-minute write 1.25×, 1-hour
write 2×. How subscription quotas weigh cached tokens is not published; this
document assumes they follow the same ratios.

- Moving a warm N-token context costs about 1.15 N extra.
- At N = 900k that is about 1.0M token equivalents, or roughly 11–12 warm
  turns of input.
- This is the same cost that a single idle pause already causes.

## 3. Quota exhaustion today

Today, when the bound account is spent:

- If the account is cooling down or out of budget, `dispatchClaude` answers
  429 before sending anything.
- An upstream 429 classified as `quota` is passed through with its headers.
  Claude Code then shows its usage-limit notice and the session stops until
  the window resets, which can take days for the weekly window.

Codex handles the same case differently: `dispatch` adds the account to the
request's exclusions, tries the next one, and can spend a reset credit.

A transparent retry on another account is possible for Claude because:

- Usage-limit 429s arrive before the stream opens.
- The relay holds the whole request body.
- No response headers have been sent yet.

A failure after output has started cannot be replayed, and it is not a quota
signal: usage limits are decided when the request is admitted. Those failures
stay with Claude Code's own retry. For the user, the result is a slower turn,
because the new account prefills the context from scratch, instead of an error.

## 4. Options

All options share these rules:

- **Atomic rebind.** A rebind is a compare-and-swap inside `updateSessions`
  (only if the binding still names the old account). It updates `accountId`,
  `credentialId` and `actualAccountId`, and appends an entry to a new
  `rebinds[]` history.
- **Ledger.** The ledger entry stays `bound`.
- **Choosing the new account.** The new account comes from `pickClaudeInitial`
  with the old account excluded, so groups, exclusive routes and the Fable tier
  apply as they do today.
- **Never moved:**
  - sessions started with `--account` / `x-teamai-account` (needs a new
    `explicitAccount: true` binding field)
  - `/tc-acct` paths and warmup requests
  - busy, network, 5xx and auth failures
- **Setting.** A new `claudeRebind` setting takes `off`, `cold` or
  `cold+quota`. It defaults to `off` and is applied by `POST /reload`. `off`
  restores today's behaviour exactly.

### (a) Rebind only when the cache is already cold

**Triggers:**

- **After a compaction:** the first request after a compaction request whose
  main-conversation fingerprint (`messages[0]`) changed while its message count
  dropped.
- **After an idle gap:** no request for this session on the bound account
  within TTL + 1 min. The TTL is 5 min, or 60 min when the body carries
  `ttl: "1h"`. Idle time is tracked in memory, because `noteSessionSeen` is
  throttled to 10 minutes; after a restart the idle time is unknown and the
  session does not move.

**Hysteresis.** Move only when the current account is worse by a real margin:
its fuller 5h/7d window is at or above 80%, or it ranks at least one 10% step
behind the best account.

**Risk.** A false positive moves a warm session and costs 1.15 N. Requiring
both structural signals and comparing only the longest (main-thread)
fingerprint guards against it. Subagent requests start new fingerprints of
their own and must not trigger a move.

**Changes:**

- `src/providers.ts`: fingerprint and compaction hint, reusing the JSON parse
  the provider already does.
- `src/proxy.ts`: `dispatchClaude` computes the hint before resolving.
- `src/account-pool.ts`: `resolveOrBindClaudeSession` accepts the hint, or a
  new `rebindClaudeSession(sessionId, from, reason)` does the move.
- `src/types.ts`: the `StoredSessionBinding` type.
- `src/storage.ts`: `validateSessionBindings` accepts the new fields.

**Tests** (fake upstreams, counting requests per account):

- The compaction request goes to A and the next request to B.
- Before the TTL, requests go to A; after it, to B (fake clock).
- Busy, network, 5xx and `--account` sessions: B receives nothing.
- Concurrent first requests after compaction rebind once.
- The binding survives a restart.
- Every existing pin test passes unchanged with `claudeRebind: off`.

**Rollback.** Set `claudeRebind: off`; the session stays on its current
account. Older binaries still read the store, because
`validateSessionBindings` rebuilds each entry from known fields. Their next
write drops `rebinds` and `explicitAccount`, and that loss of the explicit flag
must be noted in the downgrade notes.

### (b) Rebind when the bound account runs out of quota

**Triggers:**

- The bound account is in quota cooldown or out of budget at resolve time.
- An upstream 429 classified `quota`.
- `model-quota` (only the Fable weekly window is spent) moves only a Fable
  request, and only if that is wanted (see the decisions in section 6).

**Behaviour:**

- Rebind with CAS and retry the same request on the new account within the
  same dispatch loop.
- Allow at most two moves per request.
- If every candidate is spent, answer 429 as today.
- If the new account rejects the conversation (for example a 400 on a
  server-tool block), restore the old binding and return the original error.

**Return to the original account.** There is no forced return, because a
return costs another 1.15 N. With (a) enabled, the next cold moment
re-evaluates the choice anyway.

**Changes:**

- The quota branches of `dispatchClaude`.
- The new rebind API in `account-pool.ts`.
- Activity and server-log lines (`rebind A→B (quota)`).

**Tests:**

- A answers 429 quota → the client gets exactly one 200, from B, and the next
  request goes to B.
- A and B both spent → 429.
- A failure after headers have been sent is not replayed.
- An `--account` session still gets A's 429.

**Rollback.** Same as (a).

### (c) Both, with explicit selection rules (recommended)

1. Ship (a) first. It removes most of the single-account problem for long
   conversations at almost no cache cost.
2. Offer (b) as an opt-in (`cold+quota`).
3. Reuse the existing ordering — priority, Fable tier, fuller window in 10%
   steps, in-flight count, then `routing.balance` (pacing or level) — instead
   of inventing a new one.
4. Apply hysteresis at cold moments, but none on quota exhaustion.
5. Optionally, before a quota move, spend a Claude reset credit on the bound
   account to keep its cache. Claude credits are manual-only today.

## 5. Compatibility

- **Ledger.** The ledger, the pending/bound states and the group checks are
  unchanged.
- **`teamai adopt claude`** still records an unbound session's first account.
  Adopting an already-bound session under another account stays refused. A
  separate admin command, `teamai rebind claude <session> --to <account>`, moves
  an existing binding under the session lock and records a `manual` history entry.
  The default preserves the current intent. `--pin` pins the target and an
  existing explicit pin requires `--force`.
- **Retention and group-edit refusal** read the binding's current account and
  need no change.
- **Docs.** README "Claude session pinning and resumption", AGENTS.md and the
  four translations must change from "pinned for life" to "moved only when the
  cache is cold (and, if enabled, on quota exhaustion)".

## 6. Open decisions

1. Is it acceptable for a conversation to reach another of the user's own
   accounts?
2. Should (a) be enabled, and should it be the default?
3. Should (b) be enabled? It costs about 1.15 × context per move, against
   waiting for the reset.
4. Should a moved session return to its original account? The recommendation
   is no forced return.
5. What hysteresis threshold should apply at cold moments?
6. Should a session move when only the Fable weekly window is spent?
7. Should a Claude reset credit be spent on the bound account before a quota
   move?
8. Should `--account` sessions stay pinned for life? The recommendation is yes.

### Account priority after binding

The picker uses priority to rank eligible targets. Cold moves weigh the shared
quota improvement against the current account, so a session can leave priority
`#0` for a lower-priority account. An explicit `--to` move lets an operator
choose when to move back and whether to pin the target. Possible automatic
policies include keeping the current priority `#0` account through cold
reevaluation while it has quota, or preferring an eligible `#0` account at a
cold reevaluation even when the shared quota improvement is below the current
threshold. A quota-triggered move still needs an eligible account with quota
and remains subject to the session group and exclusive route.

## 7. Limits of this study

- The compaction shape was captured from one Claude Code version, in print
  mode, with synthetic conversations. Interactive mode or later versions may
  word the instruction or set betas differently, so the structural signal is
  the primary one.
- The cache numbers come from one machine's transcripts.
- No real account received a request. Thinking-signature and server-tool
  portability across organizations remain to be verified.
