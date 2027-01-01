# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`noticed Relationships` — a Manifest V3 browser extension that imports a user's **own first-degree
LinkedIn connections** into their [noticed](https://asknoticed.com) account. This repo is the extension
**client only**; the noticed backend it talks to (`/x/connect`, `/x/sync`, `/api/sync/runs`,
`/api/linkedin/import/extension`, the recipe endpoint) lives in the separate `noticedso/noticed` monorepo.

## Commands

```bash
npm ci                       # install (Node 22)
npm test                     # vitest — all tests use a mocked chrome.* (test/mocks/chrome.ts)
npx vitest run <pattern>     # a single file/test, e.g. `npx vitest run service-worker`
npx tsc --noEmit             # type-check (strict; no @types/chrome — see src/types/chrome.d.ts)
node build.mjs               # deterministic esbuild → ./dist (load unpacked in chrome://extensions)
node scripts/hash-artifact.mjs   # SHA-256 of the built dist (reproducibility proof)
```

Releasing is tag-driven (`git tag vX.Y.Z && git push origin vX.Y.Z`) — see `PUBLISHING.md`. CI
(`.github/workflows/ci.yml`) runs the tests + asserts two builds hash-identical.

## Architecture (the big picture)

**Source-agnostic by design.** The extension code does **not** hardcode which site to read or which
endpoints to hit. At pair time, noticed serves a JSON **"recipe"** (`targetOrigin`, `listPathTemplate`
with `{start}`/`{count}`, `paginationParams`, `csrfRule`, `fieldMap`, `pacing`, `excludeSources`) that is
stored in `chrome.storage` and drives a scan. This is config/data, never executable code. (`manifest.json`
declares LinkedIn and X/Twitter as host permissions **granted at install** (NT-300, v1.4.0); the toolbar
button asks again for any access the user withheld.)

**`src/service-worker.ts` is the brain.** It registers listeners (idempotently — re-binds when the test
harness swaps the global `chrome`):
- `onMessageExternal` — only from first-party pages (`asknoticed.com`, `www.asknoticed.com`, `*.noticed.so`;
  `accountOriginForSender`): `ping`, `pair`, `getOnboardingStatus`
  (store recipe+account, set the six-hourly sync check; it never requests permissions),
  `getCachedScan`, `syncConfirmed`, `syncFailed`, `retrySync`, and the page relay (NT-379, 1.6.0):
  `sessionAvailable`, `getRelayWork`, `relayDone`, `handoffBlocked`. Whichever first-party page pairs,
  the stored `noticedOrigin` is `https://asknoticed.com` (`ACCOUNT_ORIGIN`).
- **The service worker never fetches noticed (NT-379).** Failure reports queue in storage and a signed-in
  noticed page posts them (`getRelayWork` → `POST /api/connectors/scan-failure` → `relayDone`); a failed
  scan sets `needsRecipe` and the page re-pairs. A sync tab opens without a session check; a signed-out
  `/x/sync` page sends `handoffBlocked` and closes, which pauses sync tabs for 24 hours until a signed-in
  page sends `sessionAvailable`, the user pairs, or noticed.so's session cookie appears. The shared wire
  types live in `src/lib/page-relay-contract.ts`, copied byte-identical into the noticed repository. The
  `https://*.noticed.so/*` host permission stays in the manifest so no user sees a permission change;
  only `cookies.onChanged` uses it.
- `onMessage` (internal) — `getStatus`, `scanNow`, `setTestMode`. No UI sends these
  since the popup was removed; they remain the extension's internal control surface and tests drive scans
  through them. To cap scans in a dev build, run `chrome.storage.local.set({ testMode: true })` in the
  service-worker console (a worker's own `runtime.sendMessage` never reaches its `onMessage`).
- `action.onClicked` — the toolbar button (there is no popup): restores withheld site access, then
  focuses or opens noticed's `/connectors` page (`openConnectionPage`).
- `onAlarm` — every six hours, syncs each granted network that `scanDue` says is due: three days
  after its own last confirmed sync, and never within 24 hours of its last attempt. Then it may start the
  day's older-conversations session (below).
  **Passing failures retry by themselves (1.8.1).** Nothing starts offline (`navigator.onLine`): a requested scan waits in
  `scanQueue` without recording an attempt, and a running one waits for the connection. A scan ended by an unreachable
  network, a 5xx or the one-hour timeout stores `scanFailures[source].retryAt`, which `scanDue` honours: three days after
  the attempt, the normal cadence, if the network answered anything (`scanAnswer`); one day only for the first failure
  in a row that never got an answer. So retries never exceed the normal schedule. Opening Activity
  (`scanNow` from noticed) doesn't restart a failed LinkedIn sync either. `retryAt: null` (signed out, refused,
  another account, page limits, a Resync the network refused) still waits for the user. On LinkedIn a refused page (4xx, 999)
  ends the scan at the first answer (unless the CSRF cookie changed since) and an unusable one (5xx, not a list) at the third; only a page that never got
  an answer is repeated by the tick for the whole hour. Failures stored before 1.8.1 as
  `account_unavailable` or timed out can't be told apart, so an update gives each one normal scheduled attempt.

`runScan` composes the pure libs: `cookies.ts` (read the session cookie → CSRF header) → `fetch-engine.ts`
(`scanConnections`: paced, jittered, page-capped pagination; test mode caps to 2 requests) → `recipe.ts`
(`applyFieldMap` maps each page to `ScanConnection`s). It caches the result as `pendingScan` and opens
`noticedOrigin + /x/sync?ext_id=<chrome.runtime.id>` — the extension **never holds a noticed credential**;
the first-party noticed page POSTs the data with the user's session cookie, then `syncConfirmed` clears the
pending scan and stamps `lastScanAt`/`lastScanCount`.

**Pairing has no env-id dependency.** noticed's `/connectors` page pairs the extension it finds over
`externally_connectable` (`pair` with the account's recipes); the legacy `/x/connect?ext_id=` broker
still works for older flows.

**`lib/storage.ts`** is the single typed `chrome.storage.local` state (recipe, account, noticedOrigin,
pendingScan, lastScanAt, lastScanStartedAt, lastScanCount, needs, testMode). All other modules read/write
through `getState`/`setState`.

**LinkedIn conversation messages (1.7.0, NT-401).** The two-way probe (`runLinkedInMessageEventsPass`)
already fetches one page of each new or changed conversation. When the recipe's `messageEvents` names a
`sentAtPath`, `extractConversationMessageEvents` also reads when each message on that page was sent and by
which side, and the scan message carries them as `events` (never text, no extra request). The page also
says who wrote last, which the conversations list only guesses from the unread count, so the summary's
`direction` and `lastMessageAt` take the last message's own, and the verdict cache keeps both for scans
that reuse a cached verdict, so noticed keeps one row for that message. A scan carries at most the 20 most
recent messages of a conversation. Without a
`sentAtPath` the scan is unchanged.

**Older LinkedIn conversations (1.8.0, NT-405).** Off unless the recipe carries `messages.history`, which noticed
serves only to the people it chooses; without the block nothing changes, and removing it stops a session before its
next request. The rules live in `src/lib/linkedin-history.ts` (no chrome API) and `driveLinkedInHistory` runs them.
- **A session a day.** The six-hourly check starts one when LinkedIn's last sync is confirmed and nothing is running,
  due, pending or failed, and 24 hours after the last session's last request. It pages the conversations list (at most
  2 pages) and reads each 1:1 conversation's newest messages through the `messageEvents` page: time and side, never
  text. First-degree connections first, newest first, back to `sinceDays`.
- **Paid for by the connections list.** With the block, a sync reads that list only down to the first person noticed
  already has (`linkedinConnections`, updated when an upload is confirmed) and whole every two weeks. A session spends
  at most what that frees per day, never more than was saved so far, and never over 50 requests, every request counted.
  Once everything is read, or history is off, the list is read whole on every sync again.
- **Saved after every request.** `linkedinHistory` holds the list cursor, the queue and the open session. The
  `history-tick` alarm continues a session after a worker teardown for up to an hour; later, the next day's session
  continues from the saved position.
- **Any error stops it**: a pause of 1, 3, then 7 days, then off until the recipe's `resumeKey` changes. It never shows
  as a failed sync.
- **Delivery.** Messages and counts per session wait in `linkedinHistoryOutbox`; the next regular upload carries them
  (`messages`, `history.sessions`) and `syncConfirmed` drops what it carried, unless it says `messagesSaved: false`.
  It also carries `connectionsTotal` and the `memberHandles` its messages need. The outbox belongs to one noticed and
  one LinkedIn account.

**Incremental X DM history (1.6.2).** A complete `scanXMessageHistory` walk returns a `baseline`: its
metadata-only messages plus per-conversation high-water marks (Chat sequence ids, legacy entry ids, and a
legacy-timeline mark that never passes the walk's start). The service worker stores it as `xHistoryBaseline`,
bound to the noticed account (cleared when another account pairs). The next walk still lists the inbox and
requests, but pages each conversation only back to its mark, and returns baseline + new messages, so the
upload stays a full `messageHistory: { version: 1, complete: true }` history. noticed's ingest is idempotent
per message and only upgrades `had_reply`/`request_status` on resend, which is why the full set is still sent.
A baseline older than 30 days, or for another X account, is ignored and everything is read again.

**No popup (NT-300).** Status, retry and setup live on noticed's `/connectors` page, which polls
`getOnboardingStatus` and sends `retrySync`; the toolbar button opens it.

## Conventions & gotchas

- **chrome.* typing:** a minimal ambient `src/types/chrome.d.ts` (no `@types/chrome`). Add to it if you use
  a new `chrome.*` surface.
- **Dev-only UI** is gated by a build-time `__DEV__` flag (esbuild `define`). It's `true` only when built
  with `EXT_DEV=1 node build.mjs`; the published build has it `false` (the test-mode toggle is dev-only).
- **Reproducible build is load-bearing:** `build.mjs` must stay deterministic (sorted inputs, no
  timestamps/`Date.now`/random). Every release publishes the artifact hash; the uploaded Web Store zip must
  match it.
- **Tests** never touch a real browser: `test/setup.ts` installs `test/mocks/chrome.ts` per test and sets
  `globalThis.__DEV__ = true`. SW/handoff tests drive behavior by dispatching mock chrome events.
- **Only declare permissions you use** — an unused permission is an automatic Web Store rejection (e.g.
  `scripting` was removed for this reason). `chrome.tabs.create` needs no `tabs` permission.
- Keep `manifest.json` `version` and `package.json` `version` in sync, and tag `v<that version>`.
