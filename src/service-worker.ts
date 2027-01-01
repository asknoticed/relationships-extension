import { bindSourceSession, readSourceOwner, assertSourceOwner, SourceAccountError, sourceAccountFailureMessage } from "./lib/source-owner";
import { WEBSITE_SCAN_CAPABILITIES, type ScanNowRequest, type ScanNowResponse, type ScanNowError } from "./lib/website-scan-contract";
import { scanXMessageHistory, type XHistoryCheckpoint } from "./lib/x-message-history";
import {
  HANDOFF_BLOCK_MS,
  HANDOFF_BLOCKED_REASONS,
  PAGE_RELAY_CAPABILITIES,
  type GetRelayWorkRequest,
  type GetRelayWorkResponse,
  type HandoffBlockedRequest,
  type RelayDoneRequest,
  type SessionAvailableRequest,
  type SessionAvailableResponse,
} from "./lib/page-relay-contract";
/**
 * The extension's brain. Stores per-source recipes + an account (from pairing
 * with a first-party noticed page), runs paced scans as the logged-in user
 * against each recipe's target site, and hands results to a noticed page that
 * POSTs them — the extension never holds a noticed credential and, from 1.6.0
 * (NT-379), never calls a noticed URL itself: its only network requests go to
 * each recipe's target site.
 *
 * No site specifics live here: everything site-shaped comes from the recipe at
 * runtime. A scan is a sequence of PHASES (one per connection list — one for
 * LinkedIn, two to intersect into mutual follows for X — then an optional 1:1
 * message-metadata pass). Multi-network: LinkedIn and X coexist (per-source
 * recipes, pending scans and last-sync stamps).
 *
 * Scan resilience (MV3): the service worker can be torn down mid-scan. The scan
 * is a CHECKPOINT-AND-RESUME stepper: progress (phase index, cursor, items,
 * completed-phase results) is persisted after every page, a short keepalive tick
 * alarm re-drives the stepper, and on SW startup an interrupted scan auto-resumes.
 */
import { buildCsrfHeaders } from "./lib/cookies";
import { applyFieldMap, getByPath } from "./lib/recipe";
import type { ScanConnection, ScanMessage } from "./lib/recipe";
import {
  extractMessages,
  extractTweetEdges,
  tweetsArrayOf,
  extractConversationEventTargets,
  computeHadReplyFromEvents,
  extractConversationMessageEvents,
  MAX_CONVERSATION_EVENTS,
  type ConversationMessageEvent,
  encodeRestliValue,
} from "./lib/message-extract";
import type { XTweetEdgeRow } from "./lib/message-extract";
import {
  appendReport,
  closeHistorySession,
  confirmConnections,
  connectionMembers,
  counterpartHandles,
  hasKnownConnection,
  HistoryError,
  historyConfig,
  historyReadiness,
  HISTORY_SESSION_IDLE_MS,
  newHistoryState,
  readsConnectionsFromTop,
  refreshHistoryState,
  runHistorySession,
  type LinkedInHistoryOutbox,
  type LinkedInHistoryState,
} from "./lib/linkedin-history";
import { planPhases, assembleScanPayload, type Phase, type ScanExtras } from "./lib/scan-plan";
import {
  DEFAULT_SOURCE,
  parseServedRecipes,
  requiredOrigins,
  sourceOf,
} from "./lib/recipe-source";
import { getState, setState } from "./lib/storage";
import type { Account, FailedScanReport, ScanFailureReason, ScanRecipe, PendingScan, State } from "./lib/storage";
declare const __DEV__: boolean;

const SCAN_ALARM = "scan";
// Each network syncs every three days. The alarm only checks which networks are
// due, so a sync that a closed browser, an account switch or LinkedIn's daily
// limit blocked runs within hours of becoming possible, not a whole period later.
const SCAN_PERIOD_MS = 3 * 24 * 60 * 60 * 1000;
const SCAN_CHECK_PERIOD_MINUTES = 6 * 60;
const SYNC_PATH = "/x/sync";
const HANDOFF_RETRY_ALARM = "handoff-retry";
// 1.5.x retried failure reports on this alarm. Signed-in pages relay them now;
// an alarm an older version armed fires once more and does nothing.
const SCAN_FAILURE_REPORT_ALARM = "scan-failure-report";

const SCAN_TICK_ALARM = "scan-tick";
const SCAN_TICK_PERIOD_MINUTES = 0.5;
// NT-405 — re-drives an open older-conversations session after a worker teardown.
const HISTORY_TICK_ALARM = "history-tick";
const SCAN_STALE_CUTOFF_MS = 60 * 60 * 1000; // 1h

/**
 * NT-99 — circuit breaker for the message-events probe: abort the whole pass
 * after this many CONSECUTIVE failed probe fetches (non-OK response or throw;
 * a success resets the count). A rotated/broken events endpoint (e.g. a stale
 * recipe queryId) would otherwise fire up to `maxConversations` sequential
 * failed requests per scan — the v1.2.3 ban-risk fingerprint. Aborted
 * conversations simply omit had_reply (legacy server behavior) and cached
 * verdicts are unaffected.
 */
const MAX_CONSECUTIVE_PROBE_FAILURES = 5;

// ── Messages ────────────────────────────────────────────────────────────────

type ExternalMessage =
  | { type: "ping" }
  | ScanNowRequest
  | { type: "pair"; recipe: ScanRecipe; recipes?: ScanRecipe[]; account: Account }
  | { type: "getOnboardingStatus" }
  | { type: "getCachedScan"; source?: string; accountId?: string }
  // `messagesSaved: false` (NT-405): connections landed, but the messages must be sent again.
  | { type: "syncConfirmed"; source?: string; accountId?: string; scanId?: string; messagesSaved?: boolean }
  | { type: "syncFailed"; source: string; accountId: string; scanId: string; reason: "temporary" | "history-incomplete" | "reconnect" | "failed" }
  | { type: "retrySync"; source: string; accountId: string }
  | SessionAvailableRequest
  | GetRelayWorkRequest
  | RelayDoneRequest
  | HandoffBlockedRequest;

type InternalMessage =
  | { type: "getStatus" }
  | { type: "scanNow"; source?: string }
  | { type: "setTestMode"; value: boolean };

// ── Origin allowlist ─────────────────────────────────────────────────────────

/**
 * noticed's web app moved to asknoticed.com (NT-340), and from 1.6.0 that is
 * the account origin whichever first-party page paired (NT-379): sync and
 * Connectors tabs open there. Pages on noticed.so may still message the
 * extension while cached copies remain; they map to asknoticed.com too.
 * `externally_connectable` is not a host permission, so none of this prompts.
 */
export const ACCOUNT_ORIGIN = "https://asknoticed.com";
const DEV_ACCOUNT_ORIGIN = "http://localhost:3011";
const ASKNOTICED_HOSTS = new Set(["asknoticed.com", "www.asknoticed.com"]);

/** The account origin for a message from a first-party page, or null for anyone else. */
export function accountOriginForSender(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (__DEV__ && url.origin === DEV_ACCOUNT_ORIGIN) return DEV_ACCOUNT_ORIGIN;
    if (url.protocol !== "https:" || url.port !== "") return null;
    if (ASKNOTICED_HOSTS.has(url.hostname) || /(^|\.)noticed\.so$/.test(url.hostname)) return ACCOUNT_ORIGIN;
  } catch {
    return null;
  }
  return null;
}

/** Is this the origin the extension opens noticed tabs on? */
export function isAccountOrigin(origin: string | null | undefined): origin is string {
  return origin === ACCOUNT_ORIGIN || (__DEV__ && origin === DEV_ACCOUNT_ORIGIN);
}

/**
 * 1.5.x stored www.noticed.so (or the noticed.so page that paired) as the
 * account origin. Rewrite it, and the origin queued failure reports carry, to
 * asknoticed.com once after the update. Idempotent.
 */
export async function migrateAccountOrigin(): Promise<void> {
  await withAccountStateMutation(async () => {
    const state = await getState();
    const patch: Partial<State> = {};
    if (state.noticedOrigin != null && !isAccountOrigin(state.noticedOrigin)) {
      patch.noticedOrigin = accountOriginForSender(state.noticedOrigin);
    }
    const reports = state.failedScanReports ?? {};
    if (Object.values(reports).some((report) => !isAccountOrigin(report.origin))) {
      patch.failedScanReports = Object.fromEntries(
        Object.entries(reports).flatMap(([source, report]) => {
          const origin = isAccountOrigin(report.origin) ? report.origin : accountOriginForSender(report.origin);
          return origin ? [[source, { ...report, origin }]] : [];
        }),
      );
    }
    if (Object.keys(patch).length > 0) await setState(patch);
  });
}

// ── Toolbar button ───────────────────────────────────────────────────────────

/** Where people manage the extension's accounts: noticed's Connectors page. */
export const CONNECT_PATH = "/connectors";
/**
 * The networks the extension reads. LinkedIn and X are granted at install
 * (users can still withhold either); the toolbar click asks again for any
 * access the user withheld.
 */
const SOURCE_ORIGINS = ["*://*.linkedin.com/*", "*://*.x.com/*", "*://*.twitter.com/*"];

/**
 * The toolbar button replaces the popup: it restores any site access the user
 * withheld (the click is the user gesture Chrome requires), then focuses the
 * Connectors tab or opens one on asknoticed.com. Without a host permission for
 * asknoticed.com Chrome hides that tab's URL, so the tab is tracked by id.
 */
export async function openConnectionPage(): Promise<void> {
  // Request first, before any other await, while the click still counts as a
  // gesture; it resolves without a prompt when access is already granted.
  const access = chrome.permissions.request({ origins: SOURCE_ORIGINS }).catch(() => false);
  const { noticedOrigin, connectorsTab } = await getState();
  const origin = isAccountOrigin(noticedOrigin) ? noticedOrigin : ACCOUNT_ORIGIN;
  await access;
  // The remembered tab is the last one Connectors polled from, or the one this
  // button opened. A closed one no longer resolves, so a new one opens.
  if (connectorsTab) {
    const open = await chrome.tabs.get(connectorsTab.id).catch(() => null);
    if (open?.id !== undefined) {
      await chrome.tabs.update(open.id, { active: true });
      if (open.windowId !== undefined) await chrome.windows.update(open.windowId, { focused: true });
      return;
    }
  }
  const tab = await chrome.tabs.create({ url: origin + CONNECT_PATH });
  if (tab?.id != null) await setState({ connectorsTab: { id: tab.id, seenAt: Date.now() } });
}

/** Pages whose tab the toolbar button focuses. */
const CONNECTORS_PATHS = new Set([CONNECT_PATH, "/setup/connectors"]);

/**
 * The sender page's path. Chrome reports a messaging page's URL without any
 * host permission, which tab ids alone cannot replace: Chrome reissues ids
 * when it restores a tab after a restart.
 */
function senderPath(sender: { url?: string }): string | null {
  if (!sender.url) return null;
  try {
    return new URL(sender.url).pathname.replace(/\/+$/, "") || "/";
  } catch {
    return null;
  }
}

function senderOrigin(sender: { origin?: string; url?: string }): string | null {
  if (sender.origin) return sender.origin;
  if (sender.url) {
    try {
      return new URL(sender.url).origin;
    } catch {
      return null;
    }
  }
  return null;
}

// ── Recipe registry ───────────────────────────────────────────────────────────

/** All paired recipes keyed by source (back-compat: fall back to the single recipe). */
function recipesOf(state: Partial<State>): Record<string, ScanRecipe> {
  if (state.recipes && Object.keys(state.recipes).length > 0) return state.recipes;
  if (state.recipe) return { [state.recipe.source ?? DEFAULT_SOURCE]: state.recipe };
  return {};
}

function recipeForSource(
  recipes: Record<string, ScanRecipe>,
  source: string,
): ScanRecipe | undefined {
  return recipes[source]
    ?? (source === "x" ? recipes.x_extension : undefined)
    ?? (source === "x_extension" ? recipes.x : undefined);
}

function sourceAliases(source: string): string[] {
  return source === "x" || source === "x_extension"
    ? ["x", "x_extension"]
    : [source];
}

/** Preserve cached payloads while rebinding their upload destination to the
 * newly paired run/session. The correlation lives in the served ingestPath. */
function rebindPendingIngestPaths(
  pendingScans: Record<string, PendingScan> | null | undefined,
  recipes: Record<string, ScanRecipe>,
  ownerKey?: string | null,
): Record<string, PendingScan> | null {
  if (!pendingScans) return null;
  return Object.fromEntries(
    Object.entries(pendingScans)
      // noticed withholds a network disconnected on Connectors; its waiting
      // upload would only be refused, so it is dropped.
      .filter(([, pending]) => recipeForSource(recipes, pending.source))
      .map(([key, pending]) => {
      const ingestPath = recipeForSource(recipes, pending.source)?.ingestPath;
      return [
        key,
        {
          ...pending,
          ...(ingestPath ? { ingestPath } : {}),
          ...(ownerKey !== undefined ? { accountKey: ownerKey } : {}),
        },
      ];
    }),
  );
}

type ServedRecipes = { recipe: ScanRecipe | null; recipes: Record<string, ScanRecipe> };

/**
 * A served recipe body, or none when it is malformed. noticed withholds a
 * network the person disconnected on Connectors; an explicit empty list means
 * every network is disconnected, so nothing should be scanned at all.
 */
function servedRecipes(body: unknown): ServedRecipes | null {
  const recipes = (body as { recipes?: unknown } | null)?.recipes;
  if (Array.isArray(recipes) && recipes.length === 0) return { recipe: null, recipes: {} };
  return parseServedRecipes(body);
}

/**
 * Does a just-granted host pattern (e.g. "https://www.linkedin.com/*" or the
 * broader optional "*://*.linkedin.com/*") cover a source's target origin? Host
 * suffix match, tolerant of a leading "*." wildcard — so a permissions.onAdded
 * event can be mapped back to the paired source it unlocks.
 */
export function grantCovers(pattern: string, targetOrigin: string): boolean {
  try {
    const host = new URL(targetOrigin).hostname;
    const patHost = /^[^:]+:\/\/([^/]+)/.exec(pattern)?.[1] ?? "";
    const bare = patHost.replace(/^\*\./, "").replace(/^\*/, "");
    if (!bare) return false;
    return host === bare || host.endsWith("." + bare);
  } catch {
    return false;
  }
}

/**
 * Is the owner currently signed in to a source's network? Read live from the
 * recipe's session cookie (LinkedIn's li_at), so noticed's connection page can
 * show "not signed in" without running a scan. LinkedIn also sets its CSRF
 * cookie for signed-out visitors, so that cookie is only the fallback for
 * recipes without a session cookie. Needs the source's host permission, so only
 * probe granted sources (others → null/unknown).
 *
 * Returns true/false for a definitive answer (cookie present / absent), or null
 * when the probe itself fails — so a transient cookies.get error surfaces as
 * "unknown" (a plain sync row) rather than a false "not signed
 * in" warning.
 */
async function isSignedIn(recipe: ScanRecipe): Promise<boolean | null> {
  try {
    const cookie = await chrome.cookies.get({
      url: recipe.targetOrigin,
      name: recipe.ownerAccountSource?.sessionCookie ?? recipe.csrfRule.cookie,
    });
    return Boolean(cookie && typeof cookie.value === "string" && cookie.value.trim() !== "");
  } catch {
    return null;
  }
}

/** Sources whose optional host permission the user has already granted. */
async function grantedSources(
  recipes: Record<string, ScanRecipe>,
): Promise<string[]> {
  const out: string[] = [];
  for (const [src, recipe] of Object.entries(recipes)) {
    try {
      const ok = await chrome.permissions.contains({ origins: requiredOrigins(recipe).map((origin) => origin + "/*") });
      if (ok) out.push(src);
    } catch {
      // ignore — treat as not granted
    }
  }
  return out;
}

// ── Scan ─────────────────────────────────────────────────────────────────────

export type RunScanDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  jitter?: () => number;
  nowMs?: () => number;
};

export type RunScanResult = { ok: boolean; needs?: string; count?: number; note?: string };

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function makeJitter(recipe: ScanRecipe): () => number {
  const { minDelayMs, maxDelayMs } = recipe.pacing;
  return () => minDelayMs + Math.random() * Math.max(0, maxDelayMs - minDelayMs);
}

/** An X cursor of "0"/"" (and any missing value) marks the end of a list. */
function normalizeCursor(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  if (s === "" || s === "0") return null;
  return s;
}

/** First cursor for a phase: an opaque token source starts at "-1" (X), else 0. */
function defaultStart(phase: Phase): number | string {
  return phase.kind === "connections" && phase.cursorPath ? "-1" : 0;
}

function substituteCursor(
  template: string,
  recipe: ScanRecipe,
  cursor: number | string,
  selfId = "",
): string {
  return recipe.targetOrigin +
    template
      .replaceAll("{start}", String(cursor))
      .replaceAll("{cursor}", String(cursor))
      .replaceAll("{count}", String(recipe.paginationParams.pageSize))
      .replaceAll("{self}", selfId);
}

/** Raw item count on a messages page (for short-page detection) — the entries
 *  array (dmEntries) or the conversation list (else), array or keyed object. */
function countMessageRaw(json: unknown, fieldMap: NonNullable<ScanRecipe["messages"]>["messageFieldMap"]): number {
  const path =
    "mode" in fieldMap && fieldMap.mode === "dmEntries"
      ? fieldMap.entriesPath
      : (fieldMap as { elementsPath: string }).elementsPath;
  const raw = getByPath(json, path);
  if (Array.isArray(raw)) return raw.length;
  if (raw && typeof raw === "object") return Object.keys(raw).length;
  return 0;
}

let scanRunning = false;
let accountStateMutation = Promise.resolve();
let handoffReconcile: Promise<void> | null = null;

class ScanSupersededError extends Error {}

function accountKey(account: Account | null | undefined): string | null {
  const id = typeof account?.id === "string" ? account.id.trim() : "";
  if (id) return `id:${id}`;
  const email = typeof account?.email === "string" ? account.email.trim().toLowerCase() : "";
  return email ? `email:${email}` : null;
}

function stableAccountId(account: Account | null | undefined): string | null {
  const id = typeof account?.id === "string" ? account.id.trim() : "";
  return id || null;
}

/** Normalize the raw-id owner written by an unshipped intermediate build. */
function normalizeAccountKey(value: string | null | undefined): string | null {
  const key = typeof value === "string" ? value.trim() : "";
  if (!key) return null;
  if (key.startsWith("id:") || key.startsWith("email:")) return key;
  return `id:${key}`;
}

function accountsMatch(
  prior: Account | null | undefined,
  next: Account | null | undefined,
): boolean {
  const priorId = typeof prior?.id === "string" ? prior.id.trim() : "";
  const nextId = typeof next?.id === "string" ? next.id.trim() : "";
  if (priorId && nextId) return priorId === nextId;
  const priorEmail = typeof prior?.email === "string" ? prior.email.trim().toLowerCase() : "";
  const nextEmail = typeof next?.email === "string" ? next.email.trim().toLowerCase() : "";
  return priorEmail !== "" && priorEmail === nextEmail;
}

function accountOwnsKey(account: Account | null | undefined, ownerKey: string | null): boolean {
  if (ownerKey == null) return true;
  const id = typeof account?.id === "string" ? account.id.trim() : "";
  if (id && ownerKey === `id:${id}`) return true;
  const email = typeof account?.email === "string" ? account.email.trim().toLowerCase() : "";
  return email !== "" && ownerKey === `email:${email}`;
}

function hasAccountBoundState(state: Partial<State>): boolean {
  return Object.keys(state.pendingScans ?? {}).length > 0
    || state.scanInProgress === true
    || (state.scanQueue?.length ?? 0) > 0
    || state.syncTabId != null
    || Object.keys(state.syncTabIds ?? {}).length > 0
    || state.lastScanAt != null
    || state.lastScanCount != null
    || state.lastScanStartedAt != null
    || Object.keys(state.lastScanBySource ?? {}).length > 0
    || Object.keys(state.hadReplyByConversation ?? {}).length > 0
    || state.xHistoryBaseline != null;
}

async function withAccountStateMutation<T>(action: () => Promise<T>): Promise<T> {
  const previous = accountStateMutation;
  let release: () => void = () => {};
  accountStateMutation = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await action();
  } finally {
    release();
  }
}

async function assertCurrentScan(source: string, accountId: string | null): Promise<void> {
  const current = await getState();
  if (
    !current.scanInProgress
    || current.scanSource !== source
    || (accountId != null && accountKey(current.account) !== accountId)
    || (current.scanAccountId != null && normalizeAccountKey(current.scanAccountId) !== accountId)
  ) {
    throw new ScanSupersededError();
  }
}

/** Check ownership and persist a checkpoint as one mutation relative to pair/finalize. */
async function updateCurrentScan(
  source: string,
  accountId: string | null,
  patch: Partial<State>,
): Promise<void> {
  await withAccountStateMutation(async () => {
    const current = await getState();
    if (
      !current.scanInProgress
      || current.scanSource !== source
      || (accountId != null && accountKey(current.account) !== accountId)
      || (current.scanAccountId != null
        && normalizeAccountKey(current.scanAccountId) !== accountId)
    ) {
      throw new ScanSupersededError();
    }
    await setState(patch);
  });
}

function clearedScanState(extra?: { needs?: "network-signin" }): Partial<State> {
  return {
    scanInProgress: false,
    scanSource: null,
    scanAccountId: null,
    scanPhaseIndex: null,
    scanCursor: null,
    scanItems: null,
    scanPhaseResults: null,
    scanSelfId: null, scanOwnerAccount: null, scanSourceSessionHash: null, scanAnswer: null,
    scanStartedAt: null,
    scanRetryCount: 0,
    scanRetryAt: null,
    ...(extra?.needs !== undefined ? { needs: extra.needs } : {}),
  };
}

function failedScanReport(state: Partial<State>, source: string, reason: ScanFailureReason): Partial<State> {
  const accountId = stableAccountId(state.account);
  const origin = state.noticedOrigin;
  const startedAt = state.scanStartedAt;
  const canonical = source === "x" ? "x_extension" : source;
  if (state.testMode || !accountId || !/^[a-f0-9-]{36}$/i.test(accountId)
    || !isAccountOrigin(origin) || !startedAt
    || (canonical !== "x_extension" && canonical !== "linkedin_extension")) return { needsRecipe: true };
  const report: FailedScanReport = {
    id: crypto.randomUUID(), accountId, origin, source: canonical,
    startedAt, failedAt: Math.max(startedAt, Date.now()), reason,
  };
  // A signed-in noticed page posts the report (getRelayWork) and re-pairs, so
  // a recipe that caused the failure is replaced before the next attempt.
  return { failedScanReports: { ...state.failedScanReports, [canonical]: report }, needsRecipe: true };
}

/** Failure reports for the paired account, without the origin a page doesn't need. */
function relayFailureReports(state: Partial<State>, accountId: string): GetRelayWorkResponse["failureReports"] {
  return Object.values(state.failedScanReports ?? {})
    .filter((report) => report.accountId === accountId)
    .map(({ origin: _origin, ...report }) => report);
}

async function clearCurrentScan(
  source: string,
  accountId: string | null,
  extra?: { needs?: "network-signin" },
): Promise<void> {
  const state = await getState();
  const signedOut = extra?.needs === "network-signin";
  const userStarted = Boolean(state.syncRecovery?.[source]);
  const failure = signedOut
    // Signed out midway, a scheduled scan that had read something also waits its
    // normal cadence; one that read nothing starts on the next sign-in.
    ? recipesOf(state)[source]?.messages?.xHistory || userStarted || state.scanAnswer
      ? historyFailureState(state, source, "Sign in to the network, then retry the scan.", undefined, undefined,
        source === DEFAULT_SOURCE && !userStarted) : {}
    // A refusal ends the user's Resync until they try again. A scheduled scan
    // comes back at its normal cadence, when noticed may serve a fixed recipe.
    : historyFailureState(state, source, SCAN_TIMEOUT_MESSAGE, undefined, undefined, !(userStarted && state.scanAnswer === "refused"));
  const reason: ScanFailureReason = signedOut ? "network_signin" : "scan_timeout";
  await updateCurrentScan(source, accountId, { ...clearedScanState(extra), ...failure, ...failedScanReport(state, source, reason) });
}

class HistoryFetchError extends Error {
  constructor(readonly status: number, readonly retryAfterMs = 0) { super("history_fetch_failed"); }
  get transient() { return this.status === 0 || this.status === 429 || this.status >= 500; }
}

const SCAN_TIMEOUT_MESSAGE = "History collection timed out. Retry the scan.";

/**
 * When the scheduled check may repeat a scan that a passing problem ended. One
 * the network answered at all waits its normal cadence, so retries never add up
 * to more requests than regular syncs. One that never reached it is tried the
 * next day, but only the first time in a row: a browser also reports a refused
 * sign-in (a redirect loop) as unreachable.
 */
function passingFailureState(state: Partial<State>, source: string): { retryAt: number; unreached: boolean } {
  const unreached = !state.scanAnswer;
  const wait = unreached && !state.unreachedSources?.[source] ? LINKEDIN_MIN_SCAN_INTERVAL_MS : SCAN_PERIOD_MS;
  return { retryAt: (state.lastScanAttemptBySource?.[source] ?? Date.now()) + wait, unreached };
}

const isServerError = (status: number): boolean => status >= 500 && status < 600;

/** The network would not serve a page (LinkedIn also answers 999). Asking again
 * right away cannot help, so the scan ends at the first one. */
class PageRefusedError extends Error {}

/** How often in a row a scan repeats a page the network answered unusably. */
const MAX_UNUSABLE_ANSWERS = 3;

function assertPageAnswered(response: Response, kind: string): void {
  if (response.ok) return;
  const message = `${kind} page fetch failed: ${response.status}`;
  throw isServerError(response.status) ? new Error(message) : new PageRefusedError(message);
}

/** Remember how the network last answered, so an ended scan can tell why. */
function recordAnswers(fetchImpl: typeof fetch, source: string, accountId: string | null): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    const answer = response.ok ? "ok" : isServerError(response.status) ? "error" : "refused";
    const state = await getState();
    if (state.scanAnswer !== answer) {
      await updateCurrentScan(source, accountId, {
        scanAnswer: answer, unreachedSources: { ...state.unreachedSources, [source]: false },
      }).catch(() => undefined);
    }
    return response;
  };
}

/** `passing`: nothing for the user to fix, so the scheduled check tries again. */
function historyFailureState(
  state: Partial<State>, source: string, message: string, recipe = recipesOf(state)[source], reason?: ScanFailureReason,
  passing = false, keepCheckpoint = true,
): Partial<State> {
  const checkpoint = keepCheckpoint ? state.scanItems?.[0] as XHistoryCheckpoint | undefined : undefined;
  const accountId = accountKey(state.account);
  const resume = checkpoint?.version === 1 && accountId && recipe && state.scanPhaseIndex != null && state.scanPhaseResults
    ? { accountId, recipe, phaseIndex: state.scanPhaseIndex, phaseResults: state.scanPhaseResults } : undefined;
  const retry = passing ? passingFailureState(state, source) : null;
  return {
    ...(retry?.unreached ? { unreachedSources: { ...state.unreachedSources, [source]: true } } : {}),
    ...(state.syncRecovery?.[source] ? { syncRecovery: { ...state.syncRecovery, [source]: { ...state.syncRecovery[source], status: "needs_attention", retryAt: undefined } } } : {}),
    scanFailures: { ...state.scanFailures, [source]: {
    message, retryAt: retry?.retryAt ?? null,
    ...(reason ? { reason } : {}), ...(checkpoint?.version === 1 ? { checkpoint } : {}),
    ...(resume ? { resume } : {}),
  } } };
}

function resetSourceFailure(state: Partial<State>, source: string): Partial<State> {
  const failures = { ...state.scanFailures };
  const recovery = { ...state.syncRecovery };
  for (const alias of sourceAliases(source)) {
    // The automatic retry replaces the user's Resync that a passing failure ended.
    if (failures[alias]?.retryAt != null) delete recovery[alias];
    delete failures[alias];
  }
  return { scanFailures: failures, syncRecovery: recovery, scanRetryCount: 0, scanRetryAt: null };
}

/** Restore the exact failed scan only for its noticed account and recipe.
 * The history reader separately verifies the signed-in X owner before fetching.
 * Changed recipes start fresh so saved phase indexes never address a new plan. */
function retrySourceState(state: Partial<State>, source: string): Partial<State> {
  const failure = state.scanFailures?.[source];
  const resume = failure?.resume;
  const checkpoint = failure?.checkpoint;
  const recipe = recipesOf(state)[source];
  if (checkpoint?.version !== 1 || !resume
    || resume.accountId !== accountKey(state.account)
    || JSON.stringify(resume.recipe) !== JSON.stringify(recipe)) return resetSourceFailure(state, source);
  return {
    ...resetSourceFailure(state, source),
    scanPhaseIndex: resume.phaseIndex,
    scanCursor: 0,
    scanItems: [checkpoint],
    scanPhaseResults: resume.phaseResults,
    scanSelfId: checkpoint.ownerId,
  };
}

function historyFailureMessage(error: unknown): string {
  if (error instanceof HistoryFetchError && [401, 403].includes(error.status)) return "Sign in to the network again, then retry the scan.";
  if (error instanceof HistoryFetchError && error.status === 429) return "The network limited this scan. Wait a few minutes, then retry.";
  const code = error instanceof Error ? error.message : "";
  if (code === "x_history_permission_required") return "Grant access in the extension, then retry the scan.";
  if (code === "x_history_account_changed") return "The signed-in network account changed. Sign in to the original account and retry.";
  if (code === "x_history_message_limit" || code === "x_history_page_limit") return "This history exceeds the browser scan limit. Contact contact@noticed.so for help.";
  return "We couldn't finish this import. Try again.";
}

function isOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}
function armScanTick(): void {
  chrome.alarms.create(SCAN_TICK_ALARM, { periodInMinutes: SCAN_TICK_PERIOD_MINUTES });
}
function clearScanTick(): void {
  void chrome.alarms.clear(SCAN_TICK_ALARM);
}
function isScanStale(startedAt: number | null | undefined, now: number): boolean {
  if (startedAt == null) return true;
  return now - startedAt > SCAN_STALE_CUTOFF_MS;
}

/**
 * Resolve the owner's own id for the messages pass (for direction). From a
 * cookie (X `twid` → `u=<id>`) or a pre-fetch (LinkedIn `/voyager/api/me`,
 * `extract`-trimmed to the bare id). Returns "" when neither is configured (the
 * `selfIdPath` case is resolved lazily from the first page).
 */
async function resolveSelfId(
  recipe: ScanRecipe,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<string> {
  const m = recipe.messages;
  if (!m) return "";
  if (m.selfIdCookie) {
    try {
      const c = await chrome.cookies.get({ url: recipe.targetOrigin, name: m.selfIdCookie.name });
      const val = c?.value ? decodeURIComponent(c.value) : "";
      const match = val.match(new RegExp(m.selfIdCookie.pattern));
      if (match && match[1]) return match[1];
    } catch {
      // ignore — fall through
    }
  }
  if (m.selfIdSource) {
    const res = await fetchImpl(recipe.targetOrigin + m.selfIdSource.listPathTemplate, {
      credentials: "include",
      headers,
    });
    if (res.ok) {
      const json = await res.json();
      let v = String(getByPath(json, m.selfIdSource.idPath) ?? "");
      if (m.selfIdSource.extract) {
        const match = v.match(new RegExp(m.selfIdSource.extract));
        if (match && match[1]) v = match[1];
      }
      return v;
    }
  }
  return "";
}

/** Read the owner id from a cookie (X `twid` → `u=<id>`), regex group 1. */
async function resolveSelfIdFromCookie(
  targetOrigin: string,
  spec: { name: string; pattern: string },
): Promise<string> {
  try {
    const c = await chrome.cookies.get({ url: targetOrigin, name: spec.name });
    const val = c?.value ? decodeURIComponent(c.value) : "";
    const match = val.match(new RegExp(spec.pattern));
    if (match && match[1]) return match[1];
  } catch {
    // ignore — treat as unresolved
  }
  return "";
}

/**
 * NT-63 owner-profile pass (LinkedIn). Resolve the owner's own id, then GET each
 * recipe endpoint (with `{self}` interpolated) and collect its raw JSON keyed by
 * `endpoint.key`. The server maps the raw JSON — the extension stays
 * source-agnostic. Best-effort: any failure yields `undefined` (or a partial
 * object) and never blocks the connections import.
 */
async function runOwnerProfilePass(
  recipe: ScanRecipe,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown> | undefined> {
  const op = recipe.ownerProfile;
  if (!op) return undefined;

  const res = await fetchImpl(recipe.targetOrigin + op.selfIdSource.listPathTemplate, {
    credentials: "include",
    headers,
  });
  if (!res.ok) return undefined;
  const meJson = await res.json();
  let self = String(getByPath(meJson, op.selfIdSource.idPath) ?? "");
  if (op.selfIdSource.extract) {
    const match = self.match(new RegExp(op.selfIdSource.extract));
    if (match && match[1]) self = match[1];
  }
  if (!self) return undefined;

  const out: Record<string, unknown> = {};
  for (const ep of op.endpoints) {
    try {
      const r = await fetchImpl(recipe.targetOrigin + ep.pathTemplate.replaceAll("{self}", self), {
        credentials: "include",
        headers,
      });
      if (!r.ok) continue;
      out[ep.key] = await r.json();
    } catch {
      // best-effort per endpoint — skip a failing one
    }
  }
  return out;
}

/**
 * Twitter max_id backward pagination: the next page ends just before the oldest
 * id on this page (`min(id) - 1`). Returns null when no numeric id is present so
 * the paginator stops. Kept for user_timeline, which carries no cursor token.
 */
function nextMaxIdCursor(rawTweets: unknown[], tweetIdPath: string): string | null {
  let min: bigint | null = null;
  for (const tw of rawTweets) {
    try {
      const id = BigInt(String(getByPath(tw, tweetIdPath)));
      if (min === null || id < min) min = id;
    } catch {
      // non-numeric id — can't derive max_id from it
    }
  }
  return min === null ? null : (min - 1n).toString();
}

/**
 * NT-63 owner-tweets pass (X). Resolve the owner id (the `twid` cookie, as the
 * messages pass does), then page the owner's recent tweets into mention/reply
 * EDGE rows via `extractTweetEdges` — metadata only, never the tweet text.
 * Best-effort: any failure yields the rows gathered so far and never blocks the
 * connections import.
 */
async function runTweetsPass(
  recipe: ScanRecipe,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  selfId: string,
  sleep: (ms: number) => Promise<void>,
  jitter: () => number,
  maxPages: number,
): Promise<XTweetEdgeRow[]> {
  const t = recipe.tweets;
  if (!t) return [];
  let self = selfId;
  if (!self && t.selfIdCookie) self = await resolveSelfIdFromCookie(recipe.targetOrigin, t.selfIdCookie);
  if (!self) return [];

  const cap = Math.max(1, Math.min(maxPages, t.maxPagesPerSession ?? maxPages));
  const { scanConnections } = await import("./lib/fetch-engine");
  return scanConnections<XTweetEdgeRow>({
    fetchPage: async (cursor) => {
      const res = await fetchImpl(substituteCursor(t.listPathTemplate, recipe, cursor, self), {
        credentials: "include",
        headers,
      });
      if (!res.ok) throw new Error(`tweets page fetch failed: ${res.status}`);
      const json = await res.json();
      const raw = tweetsArrayOf(json, t.tweetFieldMap);
      const items = extractTweetEdges(json, t.tweetFieldMap);
      const nextCursor = t.cursorPath
        ? normalizeCursor(getByPath(json, t.cursorPath))
        : nextMaxIdCursor(raw, t.tweetFieldMap.tweetIdPath);
      return { items, rawCount: raw.length, nextCursor };
    },
    pageSize: t.pageSize,
    maxPages: cap,
    sleep,
    jitter,
    startAt: "", // first page: empty max_id → the latest tweets
  });
}

/**
 * NT-99 follow-up — the bounded per-conversation had_reply probe (LinkedIn).
 * The conversations summary carries no per-message senders, so we can't tell a
 * one-way DM from a real exchange. This pass does ONE conversations-list fetch to
 * learn which conversations exist, then — for up to `maxConversations` most-recent
 * ones — GETs the recipe's per-conversation events endpoint and reads only the
 * message SENDERS (never text) to compute had_reply = sawSelf && sawCounterpart.
 *
 * Ban-risk guardrails (v1.2.3 lesson): a hard conversation cap, a jittered delay
 * between probes, and NO retries — any per-conversation failure/over-cap
 * conversation simply omits had_reply (the server then keeps its legacy
 * log-everything behavior). Returns a map counterpartProfileUrl → had_reply for
 * the conversations it could determine. Best-effort: a total failure yields {}.
 *
 * DELTA-ONLY: verdicts are cached per conversation urn (`hadReplyByConversation`
 * in storage, stamped with the lastActivityAt they were computed at). A
 * conversation whose lastActivityAt is unchanged reuses its cached verdict with
 * NO fetch — so a re-scan only probes conversations that are new or have new
 * activity (a quiet inbox costs ~0 probe fetches). The cache is also
 * correctness-bearing: it keeps a previously-false (one-way) conversation
 * flagged on later scans instead of regressing to the server's legacy
 * log-everything path. A failed probe leaves no cache entry, so it is naturally
 * re-tried on the NEXT scan (never within one).
 */
/** What the probe learned about one conversation: the two-way flag and, when the
 *  recipe names a `sentAtPath`, the messages on the page it read (NT-401). */
type ConversationProbe = {
  had_reply: boolean;
  /** Who wrote the conversation's last message, as read from its page. The
   *  conversations list cannot say, so its summary only guesses. */
  direction?: "sent" | "received";
  /** When that last message was sent. The list's own time is the conversation's
   *  last activity, which need not be a message's, so the summary names the
   *  message by this instead and noticed keeps one row for it across scans. */
  lastMessageAt?: string;
  events?: ConversationMessageEvent[];
};
/**
 * One person can have two 1:1 conversations (a thread and an InMail, say), and
 * the scan reports per person. What their pages say is combined: the messages of
 * both, the side and time of the later last message, and two-way if either was or
 * the two together are. Without message times there is nothing to combine, and the
 * later-read conversation stands, as before.
 */
function combineProbes(a: ConversationProbe, b: ConversationProbe): ConversationProbe {
  if (!a.lastMessageAt && !b.lastMessageAt) return b;
  const byTime = new Map<string, ConversationMessageEvent>();
  for (const event of [...(a.events ?? []), ...(b.events ?? [])]) byTime.set(event.sentAt, event);
  const events = [...byTime.values()]
    .sort((x, y) => x.sentAt.localeCompare(y.sentAt))
    .slice(-MAX_CONVERSATION_EVENTS);
  const later = (b.lastMessageAt ?? "") > (a.lastMessageAt ?? "") ? b : a;
  const sides = new Set([a.direction, b.direction, ...events.map((event) => event.direction)]);
  return {
    had_reply: a.had_reply || b.had_reply || (sides.has("sent") && sides.has("received")),
    ...(later.direction ? { direction: later.direction } : {}),
    ...(later.lastMessageAt ? { lastMessageAt: later.lastMessageAt } : {}),
    ...(events.length > 0 ? { events } : {}),
  };
}

type ProbeCache = Record<
  string,
  { at: number; had_reply: boolean; direction?: "sent" | "received"; sentAt?: string }
>;

async function runLinkedInMessageEventsPass(
  recipe: ScanRecipe,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  selfId: string,
  sleep: (ms: number) => Promise<void>,
  assertCurrent?: () => Promise<void>,
  persistCache?: (cache: ProbeCache) => Promise<void>,
): Promise<Map<string, ConversationProbe>> {
  const out = new Map<string, ConversationProbe>();
  const record = (counterpart: string, probe: ConversationProbe): void => {
    const seen = out.get(counterpart);
    out.set(counterpart, seen ? combineProbes(seen, probe) : probe);
  };
  const m = recipe.messages;
  const me = m?.messageEvents;
  // No probe configured, or self unresolved (can't attribute senders) → omit all.
  if (!m || !me || !selfId) return out;
  const fieldMap = m.messageFieldMap;
  if (!("mode" in fieldMap) || fieldMap.mode !== "participantConversations") return out;
  await assertCurrent?.();

  // One conversations-list fetch to learn which conversations to probe.
  const listRes = await fetchImpl(substituteCursor(m.listPathTemplate, recipe, 0, selfId), {
    credentials: "include",
    headers,
  });
  if (!listRes.ok) return out;
  const listJson = await listRes.json();
  const targets = extractConversationEventTargets(listJson, fieldMap, me.conversationUrnPath, selfId)
    .sort((a, b) => b.lastActivityAtMs - a.lastActivityAtMs); // most-recent first

  // Split cached-and-unchanged (reuse the verdict, no fetch) from new/changed
  // (needs a probe). The cap bounds actual FETCHES, not cache reuse.
  const cache = (await getState()).hadReplyByConversation ?? {};
  const nextCache: ProbeCache = {};
  const needProbe: typeof targets = [];
  for (const t of targets) {
    const cached = cache[t.conversationUrn];
    if (cached && cached.at >= t.lastActivityAtMs) {
      record(t.counterpartProfileUrl, {
        had_reply: cached.had_reply,
        ...(cached.direction ? { direction: cached.direction } : {}),
        ...(cached.sentAt ? { lastMessageAt: cached.sentAt } : {}),
      });
      nextCache[t.conversationUrn] = cached;
    } else {
      needProbe.push(t);
    }
  }
  const probes = needProbe.slice(0, Math.max(0, me.maxConversations)); // hard cap

  const jitterMs = (): number =>
    me.jitterMinMs + Math.random() * Math.max(0, me.jitterMaxMs - me.jitterMinMs);

  let consecutiveFailures = 0;
  for (let i = 0; i < probes.length; i++) {
    if (i > 0) await sleep(jitterMs()); // paced between probes
    const t = probes[i]!;
    try {
      const url =
        recipe.targetOrigin +
        me.urlTemplate
          // Rest.li-safe, NOT encodeURIComponent: the urn contains parens, which
          // encodeURIComponent leaves literal → Rest.li reads them as a nested
          // object → HTTP 400 on every probe. See encodeRestliValue.
          .replaceAll("{conversationUrn}", encodeRestliValue(t.conversationUrn))
          .replaceAll("{self}", selfId);
      const res = await fetchImpl(url, { credentials: "include", headers });
      if (!res.ok) {
        // No retry — degrade to omitted (re-tried next scan). A streak of
        // failures means the endpoint itself is broken (rotated queryId):
        // trip the breaker instead of hammering every remaining conversation.
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_PROBE_FAILURES) break;
        continue;
      }
      consecutiveFailures = 0;
      const json = await res.json();
      const hr = computeHadReplyFromEvents(json, me, selfId);
      if (hr !== undefined) {
        // NT-401 — the same page also says when each message was sent, when the
        // recipe names where. A cached verdict (above) has no page to read.
        const events = extractConversationMessageEvents(json, me, selfId);
        const last = events.at(-1);
        record(t.counterpartProfileUrl, {
          had_reply: hr,
          ...(last ? { direction: last.direction, lastMessageAt: last.sentAt, events } : {}),
        });
        nextCache[t.conversationUrn] = {
          at: t.lastActivityAtMs,
          had_reply: hr,
          ...(last ? { direction: last.direction, sentAt: last.sentAt } : {}),
        };
      }
    } catch {
      // best-effort per conversation — a failure just omits had_reply, but a
      // streak (network-level, not just HTTP) also trips the breaker.
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_PROBE_FAILURES) break;
    }
  }
  // Persist the pruned cache (only conversations still in the summary list) so
  // the next scan is delta-only and the cache stays bounded.
  if (persistCache) await persistCache(nextCache);
  else {
    await assertCurrent?.();
    await setState({ hadReplyByConversation: nextCache });
  }
  return out;
}

/**
 * Resumable phase stepper. Reads the persisted checkpoint, walks the recipe's
 * phases (connection list(s) then messages), checkpoints to storage after EACH
 * page, and on completion finalizes (assembles + caches the per-source payload,
 * opens the handoff tab). Idempotent + re-entrant-safe.
 */
export async function continueScan(deps: RunScanDeps = {}): Promise<RunScanResult> {
  if (scanRunning) return { ok: true, note: "already-running" };
  scanRunning = true;
  let lastRequestAnswered = false;
  let sentHeaders: Record<string, string> | null = null;
  let activeScan: { source: string; accountId: string | null; recipe: ScanRecipe } | undefined;
  try {
    let unguardedFetch = deps.fetchImpl ?? globalThis.fetch;
    let fetchImpl = unguardedFetch;
    const sleep = deps.sleep ?? realSleep;
    const now = deps.nowMs ?? (() => Date.now());

    let state = await getState();
    const { noticedOrigin, testMode, scanInProgress, scanSource } = state;
    if (!scanInProgress || !scanSource) return { ok: true, note: "not-in-progress" };
    // Scans use the last paired recipe. Every noticed page that talks to the
    // extension pairs (Connectors, Setup, and /x/sync before each upload), so
    // it is at most one sync old; a failure asks the next page to re-pair.
    const recipe = recipesOf(state)[scanSource];
    if (!recipe) {
      // A pair withheld this network (disconnected on Connectors) while it was
      // scanning: drop the scan without a failure instead of leaving it running.
      const scanAccountId = normalizeAccountKey(state.scanAccountId) ?? accountKey(state.account);
      await updateCurrentScan(scanSource, scanAccountId, clearedScanState());
      clearScanTick();
      return { ok: false, note: "source-withdrawn" };
    }
    const scanAccountId = normalizeAccountKey(state.scanAccountId) ?? accountKey(state.account);
    activeScan = { source: scanSource, accountId: scanAccountId, recipe };
    const recorded = recordAnswers(unguardedFetch, scanSource, scanAccountId);
    fetchImpl = unguardedFetch = async (input, init) => {
      lastRequestAnswered = false;
      const response = await recorded(input, init);
      lastRequestAnswered = true;
      return response;
    };
    const assertCurrent = () => assertCurrentScan(scanSource, scanAccountId);
    if (state.scanAccountId !== scanAccountId) {
      await updateCurrentScan(scanSource, scanAccountId, { scanAccountId });
    }

    if (isScanStale(state.scanStartedAt, now())) {
      await clearCurrentScan(scanSource, scanAccountId);
      clearScanTick();
      return { ok: false, note: "stale" };
    }
    // Nothing can be read without a connection: keep the scan where it is, and
    // the tick continues it once the computer is back online.
    if (isOffline()) return { ok: true, note: "offline" };

    const headers = await buildCsrfHeaders(recipe);
    if (!headers) {
      await clearCurrentScan(scanSource, scanAccountId, { needs: "network-signin" });
      clearScanTick();
      return { ok: false, needs: "network-signin" };
    }
    sentHeaders = headers;
    await assertCurrent();

    let ownerAccount: { memberId: string; username: string } | undefined;
    const boundSession = await bindSourceSession(recipe, state, unguardedFetch, {
      headers: () => headers!,
      owner: () => ownerAccount ?? state.scanOwnerAccount ?? undefined,
      onRotate: async (sessionHash) => {
        await updateCurrentScan(scanSource, scanAccountId, { scanSourceSessionHash: sessionHash });
      },
    });
    fetchImpl = boundSession.fetch;
    if (boundSession.sessionHash) {
      await updateCurrentScan(scanSource, scanAccountId, { scanSourceSessionHash: boundSession.sessionHash });
    }

    const jitter = deps.jitter ?? makeJitter(recipe);
    const { scanConnections } = await import("./lib/fetch-engine");
    const phases = planPhases(recipe);
    const effectiveMaxPages = testMode
      ? Math.min(2, recipe.pacing.maxPagesPerSession)
      : recipe.pacing.maxPagesPerSession;

    const results = state.scanPhaseResults ?? { connLists: [], messages: [] };
    let selfId = state.scanSelfId ?? "";
    if (recipe.ownerAccountSource) {
      ownerAccount = await readSourceOwner(recipe, headers, fetchImpl);
      await assertCurrent();
      if (state.scanOwnerAccount) assertSourceOwner(state.scanOwnerAccount, ownerAccount);
      else if ((state.scanItems?.length ?? 0) > 0 || (state.scanPhaseIndex ?? 0) > 0)
        throw new SourceAccountError("unproven");
      if (selfId && selfId !== ownerAccount.memberId) throw new SourceAccountError("changed");
      selfId = ownerAccount.memberId;
      await updateCurrentScan(scanSource, scanAccountId, { scanOwnerAccount: ownerAccount, scanSelfId: selfId });
    }
    let phaseIndex = state.scanPhaseIndex ?? 0;
    let resumeThisPhase = true; // only the FIRST phase iteration resumes from the checkpoint

    while (phaseIndex < phases.length) {
      const phase = phases[phaseIndex]!;
      const startAt = resumeThisPhase ? state.scanCursor ?? defaultStart(phase) : defaultStart(phase);
      const initialItems = resumeThisPhase ? (state.scanItems ?? []) : [];

      if (phase.kind === "messages") {
        const m = recipe.messages!;
        if (m.xHistory) {
          if ((state.scanRetryAt ?? 0) > now()) return { ok: false, note: "history-retrying" };
          try {
            if (!(await chrome.permissions.contains({ origins: requiredOrigins(recipe).map((origin) => origin + "/*") }))) throw new Error("x_history_permission_required");
            // Owner-source and history requests share the same bounded recovery.
            const fetchHistory: typeof fetch = async (input, init) => {
              const response = await fetchImpl(input, init).catch(() => { throw new HistoryFetchError(0); });
              if (!response.ok) {
                const retryAfter = response.headers?.get("retry-after");
                const delay = retryAfter ? (/^[0-9]+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now()) : 0;
                throw new HistoryFetchError(response.status, Number.isFinite(delay) ? Math.max(0, delay) : 0);
              }
              return response;
            };
            const resolveOwner = () => resolveSelfId(recipe, headers, fetchHistory);
            const ownerId = await resolveOwner();
            if (selfId && ownerId !== selfId) throw new Error("x_history_account_changed");
            selfId = ownerId;
            const history = await scanXMessageHistory({
              config: m.xHistory,
              ownerId,
              maxPages: effectiveMaxPages,
              checkpoint: initialItems[0] as XHistoryCheckpoint | undefined,
              // Only this noticed account's own last walk; the lib also checks the X owner and age.
              baseline: scanAccountId && state.xHistoryBaseline?.accountKey === scanAccountId ? state.xHistoryBaseline : undefined,
              now,
              sleep,
              jitter,
              fetchJson: async (path) => {
                await assertCurrent();
                if (await resolveOwner() !== ownerId) throw new Error("x_history_account_changed");
                const response = await fetchHistory(new URL(path, recipe.targetOrigin).href, {
                  credentials: "include", headers,
                });
                return response.json();
              },
              onPage: async (checkpoint) => {
                await updateCurrentScan(scanSource, scanAccountId, {
                  scanPhaseIndex: phaseIndex, scanCursor: 0, scanItems: [checkpoint], scanSelfId: ownerId, scanRetryCount: 0, scanRetryAt: null,
                });
              },
            });
            if (!history.complete) return { ok: true, note: "history-in-progress" };
            // The upload carries the full history either way, so the marks can
            // advance now; a failed upload loses nothing on the next sync.
            if (history.baseline && scanAccountId) {
              try {
                await updateCurrentScan(scanSource, scanAccountId, { xHistoryBaseline: { ...history.baseline, accountKey: scanAccountId } });
              } catch (error) {
                if (error instanceof ScanSupersededError) throw error;
                // Storage full: the next sync reads the whole history again.
                await setState({ xHistoryBaseline: null }).catch(() => undefined);
              }
            }
            results.messages = history.messages;
            results.messageHistory = { version: 1, complete: true };
            results.xProfiles = history.profiles;
          } catch (error) {
            if (error instanceof ScanSupersededError) throw error;
            const current = await getState();
            const retries = current.scanRetryCount ?? 0;
            if (error instanceof HistoryFetchError && error.transient && retries < 2) {
              await updateCurrentScan(scanSource, scanAccountId, {
                scanRetryCount: retries + 1,
                scanRetryAt: now() + Math.max(30_000 * (retries + 1), error.retryAfterMs),
              });
              return { ok: false, note: "history-retrying" };
            }
            await updateCurrentScan(scanSource, scanAccountId, {
              ...clearedScanState(), ...historyFailureState(current, scanSource, historyFailureMessage(error), recipe, undefined,
                error instanceof SourceAccountError ? error.passing
                  : error instanceof HistoryFetchError && (error.status === 0 || error.status >= 500)),
              ...failedScanReport(current, scanSource, "history_failed"),
            });
            clearScanTick();
            return { ok: false, note: "history-failed" };
          }
        } else {
          // Legacy messages resolve once for direction and {self} interpolation.
          if (!selfId) selfId = await resolveSelfId(recipe, headers, fetchImpl);
          const items = await scanConnections<ScanMessage>({
            fetchPage: async (cursor) => {
              const res = await fetchImpl(substituteCursor(m.listPathTemplate, recipe, cursor, selfId), {
                credentials: "include",
                headers,
              });
              assertPageAnswered(res, "messages");
              const json = await res.json();
              if (!selfId && m.selfIdPath) selfId = String(getByPath(json, m.selfIdPath) ?? "");
              const items = extractMessages(json, m.messageFieldMap, selfId, m.excludeUnreplied ?? false);
              const rawCount = countMessageRaw(json, m.messageFieldMap);
              const nextCursor = m.cursorPath ? normalizeCursor(getByPath(json, m.cursorPath)) : undefined;
              return { items, rawCount, nextCursor };
            },
            pageSize: m.pageSize,
            maxPages: effectiveMaxPages,
            sleep,
            jitter,
            startAt: resumeThisPhase ? (state.scanCursor ?? 0) : 0,
            initialItems: initialItems as ScanMessage[],
            onPage: async (its, nextCursor) => {
              await updateCurrentScan(scanSource, scanAccountId, {
                scanPhaseIndex: phaseIndex,
                scanCursor: nextCursor,
                scanItems: its,
                scanSelfId: selfId,
                scanRetryCount: 0,
              });
            },
          });
          results.messages = items;
        }
      } else {
        // NT-405 — while older conversations are being read, the list stops at
        // the first person noticed already has and is read whole every two weeks.
        const known = state.linkedinConnections;
        const scan = { accountKey: scanAccountId, ownerId: ownerAccount?.memberId ?? "", startedAt: state.scanStartedAt ?? now() };
        const fromTop = readsConnectionsFromTop(known, historyConfig(recipe.messages?.history), state.linkedinHistory, scan);
        let pages = 0;
        const items = await scanConnections<ScanConnection>({
          fetchPage: async (cursor) => {
            const res = await fetchImpl(substituteCursor(phase.listPathTemplate, recipe, cursor), {
              credentials: "include",
              headers,
            });
            assertPageAnswered(res, "scan");
            const json = await res.json();
            const items = applyFieldMap(json, recipe.fieldMap, recipe.xUserFieldMap);
            const raw = getByPath(json, recipe.fieldMap.elementsPath);
            const rawCount = Array.isArray(raw) ? raw.length : 0;
            const nextCursor = phase.cursorPath ? normalizeCursor(getByPath(json, phase.cursorPath)) : undefined;
            if (fromTop && hasKnownConnection(items, known)) return { items, rawCount, nextCursor: null };
            return { items, rawCount, nextCursor };
          },
          pageSize: recipe.paginationParams.pageSize,
          maxPages: effectiveMaxPages,
          sleep,
          jitter,
          startAt,
          initialItems: initialItems as ScanConnection[],
          onPage: async (its, nextCursor) => {
            pages = typeof nextCursor === "number" ? Math.ceil(nextCursor / recipe.paginationParams.pageSize) : 0;
            await updateCurrentScan(scanSource, scanAccountId, {
              scanPhaseIndex: phaseIndex,
              scanCursor: nextCursor,
              scanItems: its,
              scanSelfId: selfId,
              scanRetryCount: 0,
            });
          },
        });
        results.connLists.push(items);
        // A capped test scan says nothing about the whole list.
        if (!testMode && pages > 0) results.connectionsRead = { full: !fromTop, pages };
      }

      phaseIndex += 1;
      resumeThisPhase = false;
      await updateCurrentScan(scanSource, scanAccountId, {
        scanPhaseIndex: phaseIndex,
        scanCursor: null,
        scanItems: [],
        scanPhaseResults: results,
        scanSelfId: selfId,
        scanRetryCount: 0,
      });
    }

    // NT-99 follow-up — the bounded per-conversation had_reply probe (LinkedIn),
    // AFTER the message phase so a failure never aborts a completed scan. Merges
    // the two-way flag onto the summary rows by counterpart; unprobed/failed
    // conversations keep had_reply ABSENT (the server then keeps its legacy
    // log-everything behavior — presence-based back-compat).
    if (recipe.messages?.messageEvents && results.messages.length > 0) {
      const hadReplyByCounterpart = await runLinkedInMessageEventsPass(
        recipe,
        headers,
        fetchImpl,
        selfId,
        sleep,
        assertCurrent,
        (cache) => updateCurrentScan(scanSource, scanAccountId, {
          hadReplyByConversation: cache,
        }),
      ).catch(() => new Map<string, ConversationProbe>());
      if (hadReplyByCounterpart.size > 0) {
        results.messages = results.messages.map((msg) =>
          hadReplyByCounterpart.has(msg.counterpartProfileUrl)
            ? { ...msg, ...hadReplyByCounterpart.get(msg.counterpartProfileUrl) }
            : msg,
        );
      }
    }

    // NT-63 best-effort owner side-passes, AFTER the connection/message phases so
    // a failure here can never abort a completed connections scan. Each is wrapped
    // so a throw degrades to "no extra" rather than wedging the scan.
    const extras: ScanExtras = {
      messageHistory: results.messageHistory, ownerAccount, xProfiles: results.xProfiles, connectionsRead: results.connectionsRead,
    };
    await assertCurrent();
    if (recipe.ownerProfile) {
      extras.ownerProfile = await runOwnerProfilePass(recipe, headers, fetchImpl).catch(() => undefined);
      await assertCurrent();
    }
    if (recipe.tweets) {
      extras.tweetEdges = await runTweetsPass(
        recipe,
        headers,
        fetchImpl,
        selfId,
        sleep,
        jitter,
        effectiveMaxPages,
      ).catch(() => []);
      await assertCurrent();
    }

    await assertCurrent();
    if (ownerAccount) {
      assertSourceOwner(ownerAccount, await readSourceOwner(recipe, headers, fetchImpl));
      await assertCurrent();
    }
    return finalizeScan(
      recipe,
      results.connLists,
      results.messages,
      selfId,
      noticedOrigin ?? null,
      now(),
      extras,
      scanAccountId,
    );
  } catch (error) {
    if (error instanceof ScanSupersededError) return { ok: false, note: "superseded" };
    if (!(error instanceof SourceAccountError)) {
      // A target that refuses a page (4xx) or answers in a shape the recipe
      // can't map points at a stale recipe: the next signed-in noticed page
      // re-pairs with a fresh one.
      await setState({ needsRecipe: true }).catch(() => undefined);
    }
    // The scan tick repeats a page that never got an answer. One the network
    // refused ends the scan at once, and one it keeps answering unusably after a
    // few tries, so a scan never repeats the same request for its whole hour.
    // LinkedIn only: X's rate limit passes within the hour, and ending there
    // would lose the pages already read on every attempt.
    if (activeScan?.source === DEFAULT_SOURCE && !(error instanceof SourceAccountError) && (error instanceof PageRefusedError || lastRequestAnswered)) {
      const { source, accountId, recipe } = activeScan;
      const current = await getState();
      // The site may re-issue its CSRF cookie between two pages: the next tick
      // sends the new one, within the same few tries.
      const headers = await buildCsrfHeaders(recipe).catch(() => null);
      const refused = error instanceof PageRefusedError
        && (!headers || JSON.stringify(headers) === JSON.stringify(sentHeaders));
      const failed = (current.scanRetryCount ?? 0) + 1;
      try {
        if (!refused && failed < MAX_UNUSABLE_ANSWERS) {
          await updateCurrentScan(source, accountId, { scanRetryCount: failed });
          throw error;
        }
        const userStarted = Boolean(current.syncRecovery?.[source]);
        await updateCurrentScan(source, accountId, {
          ...clearedScanState(),
          ...historyFailureState(current, source, refused
            ? userStarted
              ? "The network refused this scan. Retry tomorrow."
              : "The network refused this scan. The next scheduled check tries again."
            : "The network had a problem. The next scheduled check tries again, or you can retry.",
          recipe, undefined, !(refused && userStarted), false),
          ...failedScanReport(current, source, "scan_timeout"),
        });
      } catch (failure) {
        if (failure instanceof ScanSupersededError) return { ok: false, note: "superseded" };
        throw failure;
      }
      clearScanTick();
      return { ok: false, note: refused ? "refused" : "unusable-answers" };
    }
    if (error instanceof SourceAccountError && activeScan) {
      const current = await getState();
      const message = sourceAccountFailureMessage(error);
      try {
        await updateCurrentScan(activeScan.source, activeScan.accountId, {
          ...clearedScanState(),
          ...historyFailureState(current, activeScan.source, message, activeScan.recipe, `account_${error.reason}`, error.passing, false),
          ...failedScanReport(current, activeScan.source, `account_${error.reason}`),
        });
      } catch (failure) {
        if (failure instanceof ScanSupersededError) return { ok: false, note: "superseded" };
        throw failure;
      }
      clearScanTick();
      return { ok: false, note: "source-account-failed" };
    }
    throw error;
  } finally {
    scanRunning = false;
  }
}

/**
 * NT-405 — what a sync adds for people whose older conversations are being
 * read: the messages found since the last upload, counts about each session,
 * and, when the connections list was read only from the top, its full size.
 * Without the recipe's history block this adds nothing.
 */
function withLinkedInHistory(
  state: Partial<State>, recipe: ScanRecipe, accountId: string | null,
  payload: Record<string, unknown>, extras: ScanExtras,
): Partial<PendingScan> {
  if (!accountId || sourceOf(recipe) !== DEFAULT_SOURCE) return {};
  const enabled = historyConfig(recipe.messages?.history) !== null;
  const connections = payload.connections as ScanConnection[];
  const ownerId = extras.ownerAccount?.memberId;
  const read = ownerId && extras.connectionsRead ? { ownerId, ...extras.connectionsRead } : undefined;
  const outbox = state.linkedinHistoryOutbox?.accountKey === accountId && state.linkedinHistoryOutbox.ownerId === ownerId
    ? state.linkedinHistoryOutbox : null;
  // Turned off since: what was already read is still delivered.
  if (!enabled && read?.full !== false && !outbox?.messages.length && !outbox?.sessions.length) return {};
  // A partial read only happens with a known list for this account and owner.
  const members = {
    ...(read?.full === false ? state.linkedinConnections?.members : {}),
    ...connectionMembers(connections),
  };
  const total = Math.max(connections.length, Object.keys(members).length);
  const messages = [...(payload.messages as ScanMessage[]), ...(outbox?.messages ?? [])];
  return {
    count: total,
    payload: {
      ...payload,
      messages,
      // Always sent: it also tells noticed that these rows are not repeated.
      connectionsTotal: total,
      memberHandles: counterpartHandles(messages, members),
      ...(outbox?.sessions.length ? { history: { sessions: outbox.sessions } } : {}),
    },
    ...(read ? { connectionsRead: read } : {}),
    ...(outbox ? { historySent: { ownerId: outbox.ownerId, messages: outbox.messages.length, lastSessionAt: outbox.sessions.at(-1)?.startedAt ?? 0 } } : {}),
  };
}

/** Persist the finished scan, hand off, and tear down the keepalive tick. */
async function finalizeScan(
  recipe: ScanRecipe,
  connLists: ScanConnection[][],
  messages: ScanMessage[],
  selfId: string,
  noticedOrigin: string | null,
  startedAt: number,
  extras: ScanExtras = {},
  scanAccountId: string | null = null,
): Promise<RunScanResult> {
  const source = sourceOf(recipe);
  const { ingestPath, payload, count } = assembleScanPayload(recipe, connLists, messages, selfId, extras);
  const result = await withAccountStateMutation(async () => {
    const state = await getState();
    if (
      !state.scanInProgress
      || state.scanSource !== source
      || (scanAccountId != null && accountKey(state.account) !== scanAccountId)
      || (state.scanAccountId != null
        && normalizeAccountKey(state.scanAccountId) !== scanAccountId)
    ) {
      return { ok: false, note: "superseded" };
    }

    clearScanTick();
    const sent = state.scanStartedAt == null ? payload : { ...payload, chromeScanStartedAt: state.scanStartedAt };
    const pending: PendingScan = {
      id: crypto.randomUUID(),
      source,
      ingestPath,
      payload: sent,
      count,
      accountKey: scanAccountId,
      ...withLinkedInHistory(state, recipe, scanAccountId, sent, extras),
    };
    const pendingScans = { ...(state.pendingScans ?? {}), [source]: pending };
    const cleared = {
      scanInProgress: false,
      scanSource: null,
      scanAccountId: null,
      scanPhaseIndex: null,
      scanCursor: null,
      scanItems: null,
      scanPhaseResults: null,
      scanSelfId: null, scanOwnerAccount: null, scanSourceSessionHash: null, scanAnswer: null,
      scanStartedAt: null,
    } as const;

    // A broker already at the sync URL may have failed an earlier upload.
    // Invalidate its tab ID when replacing its payload so the new scan can run.
    const syncTabIds = { ...state.syncTabIds };
    const oldTabId = syncTabIds[source];
    delete syncTabIds[source];
    await setState({
      pendingScans,
      syncTabIds,
      ...(oldTabId != null && oldTabId === state.syncTabId ? { syncTabId: null } : {}),
      needs: noticedOrigin ? "noticed-signin" : null,
      lastScanStartedAt: startedAt,
      ...cleared,
    });
    // The extension opened this tab for the payload just replaced. Chrome hides
    // its URL (no host permission for noticed), so it is closed by id.
    if (noticedOrigin && oldTabId != null) await chrome.tabs.remove(oldTabId).catch(() => undefined);
    return noticedOrigin ? { ok: true, count } : { ok: true, count, note: "no-handoff-origin" };
  });
  if (result.ok && noticedOrigin) await reconcilePendingHandoffs(noticedOrigin);
  return result;
}

/**
 * Kick off a scan for ONE source from scratch: build csrf headers up front (so a
 * missing network session fails fast), initialize the phase checkpoint, arm the
 * keepalive tick, then drive continueScan() to completion.
 */
export async function runScan(source?: string, deps: RunScanDeps = {}): Promise<RunScanResult> {
  const state = await getState();
  const recipes = recipesOf(state);
  const src = source ?? state.recipe?.source ?? Object.keys(recipes)[0] ?? DEFAULT_SOURCE;
  const recipe = recipes[src];
  if (!recipe) return { ok: false };

  const headers = await buildCsrfHeaders(recipe);
  if (!headers) {
    await setState({ needs: "network-signin" });
    return { ok: false, needs: "network-signin" };
  }

  const now = deps.nowMs ?? (() => Date.now());
  const expectedAccountKey = accountKey(state.account);
  const started = await withAccountStateMutation(async () => {
    const current = await getState();
    if (accountKey(current.account) !== expectedAccountKey || !recipesOf(current)[src]) return false;
    await setState({
      scanInProgress: true,
      scanSource: src,
      scanAccountId: expectedAccountKey,
      scanPhaseIndex: 0,
      scanCursor: null,
      scanItems: [],
      scanPhaseResults: { connLists: [], messages: [] },
      scanSelfId: null, scanOwnerAccount: null, scanSourceSessionHash: null, scanAnswer: null,
      scanStartedAt: now(),
      needs: null,
      ...retrySourceState(current, src),
    });
    return true;
  });
  if (!started) return { ok: false, note: "superseded" };
  armScanTick();
  return continueScan(deps);
}

const LINKEDIN_MIN_SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Networks held to one user-started scan a day everywhere. */
const DAILY_LIMITED_SOURCES: readonly string[] = ["linkedin_extension"];
/** A website request (noticed's Activity page on open) also holds X to once a
 * day; the Connectors retry keeps its existing X behaviour. */
const WEBSITE_DAILY_LIMITED_SOURCES: readonly string[] = ["linkedin_extension", "x", "x_extension"];

/** Rate admission is inside the same lock as checkpoint/queue initialization. */
function scanCooldown(state: Partial<State>, source: string) {
  return scanCooldownFor(state, source);
}

function scanCooldownFor(
  state: Partial<State>,
  source: string,
  limited: readonly string[] = DAILY_LIMITED_SOURCES,
): Extract<ScanNowResponse, { error: "rate_limited" }> | null {
  if (!limited.includes(source)) return null;
  const aliases = sourceAliases(source);
  const last = Math.max(...aliases.map(alias => state.lastScanAttemptBySource?.[alias] ?? 0),
    ...aliases.map(alias => state.lastScanBySource?.[alias]?.at ?? 0),
    // Old installations did not persist per-source attempts. Once the map
    // exists, another source's scan says nothing about this one.
    state.lastScanAttemptBySource == null ? state.lastScanStartedAt ?? 0 : 0);
  const retryAt = last + LINKEDIN_MIN_SCAN_INTERVAL_MS;
  return last > 0 && Date.now() < retryAt
    ? { ok: false, error: "rate_limited", retryAt: new Date(retryAt).toISOString() } : null;
}

async function initializeScanPlan(
  sources: string[],
  options: {
    accountId?: string;
    queueIfBusy?: boolean;
    beforeStart?: () => Promise<ScanNowError | undefined>;
    dailyLimited?: readonly string[];
  } = {},
): Promise<ScanNowResponse> {
  const scanCooldown = (state: Partial<State>, source: string) =>
    scanCooldownFor(state, source, options.dailyLimited);
  return withAccountStateMutation(async () => {
    let state = await getState();
    if (options.accountId && state.account?.id !== options.accountId)
      return { ok: false, error: "account_mismatch" } as const;
    const admission = async (): Promise<ScanNowResponse | null> => {
      if (!state.scanInProgress && !state.scanQueue?.length) return null;
      const owed = new Set([...(state.scanQueue ?? []), ...(state.scanInProgress ? [state.scanSource ?? ""] : [])]);
      const missing = [...new Set(sources)].filter(source => !owed.has(source) && recipesOf(state)[source]);
      if (missing.length === 0) return { ok: true, status: "already_running" };
      if (!options.queueIfBusy) return { ok: false, error: "source_busy" };
      // Keep all newly requested eligible sources, even if one is cooling down.
      const eligible = missing.filter(source => !scanCooldown(state, source));
      if (eligible.length) await setState({ scanQueue: [...(state.scanQueue ?? []), ...eligible] });
      return { ok: true, status: "already_running" };
    };
    const current = await admission();
    if (current) return current;
    const list = [...new Set(sources)].filter(source => recipesOf(state)[source]);
    const eligible = list.filter(source => !scanCooldown(state, source));
    const first = eligible[0];
    if (!first) return list[0] ? scanCooldown(state, list[0])! : { ok: false, error: "not_connected" };
    const error = await options.beforeStart?.();
    if (error) return { ok: false, error } as const;
    state = await getState();
    if (options.accountId && state.account?.id !== options.accountId)
      return { ok: false, error: "account_mismatch" } as const;
    const latest = await admission();
    if (latest) return latest;
    const cooldown = scanCooldown(state, first);
    if (cooldown) return cooldown;
    // Offline: wait in the queue, so the attempt isn't spent on nothing.
    if (isOffline()) {
      await setState({ scanQueue: eligible });
      armScanTick();
      return { ok: true, status: "started" } as const;
    }
    await setState({
      scanInProgress: true, scanSource: first, scanQueue: eligible.slice(1),
      scanAccountId: accountKey(state.account), scanPhaseIndex: 0, scanCursor: null,
      scanItems: [], scanPhaseResults: { connLists: [], messages: [] },
      scanSelfId: null, scanOwnerAccount: null, scanSourceSessionHash: null, scanAnswer: null,
      scanStartedAt: Date.now(),
      lastScanAttemptBySource: { ...state.lastScanAttemptBySource, [first]: Date.now() },
      needs: null, ...retrySourceState(state, first),
    });
    armScanTick();
    return { ok: true, status: "started" } as const;
  });
}

async function drainScanQueue(): Promise<void> {
  for (;;) {
    if (isOffline()) {
      // The tick starts the queue once the computer is back online.
      if ((await getState()).scanQueue?.length) armScanTick();
      return;
    }
    const next = await withAccountStateMutation(async () => {
      const state = await getState();
      if (state.scanInProgress) return null;
      const [candidate, ...rest] = state.scanQueue ?? [];
      if (!candidate) {
        if (state.scanQueue != null) await setState({ scanQueue: [] });
        return null;
      }
      const recipes = recipesOf(state);
      const cooldown = scanCooldown(state, candidate);
      if (!recipes[candidate] || cooldown) {
        await setState({ scanQueue: rest,
          ...(cooldown && state.syncRecovery?.[candidate] ? {
            syncRecovery: { ...state.syncRecovery, [candidate]: { ...state.syncRecovery[candidate]!, status: "needs_attention", retryAt: undefined } },
            scanFailures: { ...state.scanFailures, [candidate]: { message: `Refresh available after ${cooldown.retryAt}` } },
          } : {}),
        });
        return "skip" as const;
      }
      await setState({
        scanInProgress: true,
        scanSource: candidate,
        lastScanAttemptBySource: { ...state.lastScanAttemptBySource, [candidate]: Date.now() },
        scanQueue: rest,
        scanAccountId: accountKey(state.account),
        scanPhaseIndex: 0,
        scanCursor: null,
        scanItems: [],
        scanPhaseResults: { connLists: [], messages: [] },
        scanSelfId: null, scanOwnerAccount: null, scanSourceSessionHash: null, scanAnswer: null,
        scanStartedAt: Date.now(),
        needs: null,
        ...retrySourceState(state, candidate),
      });
      armScanTick();
      return candidate;
    });
    if (next == null) return;
    if (next === "skip") continue;
    const result = await continueScan();
    if (result.note === "already-running") return;
  }
}

async function continueScanPlan(): Promise<void> {
  const result = await continueScan();
  if (result.note === "already-running") return;
  await drainScanQueue();
}

/**
 * Auto-scan every granted source that scanDue says is due. The SHARED path for
 * the scheduled check AND auto-scan-on-pair (NT-66) — a single implementation so
 * the two can never drift.
 *
 * The per-source schedule is load-bearing for the pair path: the /x/sync
 * handoff page (SyncBroker) re-pairs after EVERY finished scan to refresh the
 * served recipe. A finished scan is pending or just confirmed, and any attempt
 * waits a day, so that re-pair never rescans. Without these guards it would
 * re-run a full scan, which
 * finalizes → opens another /x/sync tab → re-pairs → scans …, an unbounded loop
 * that continuously hammers LinkedIn/X (account-ban risk). A user gesture
 * uses the shorter shared daily minimum instead.
 */
/** Whether a network is due for its automatic sync. Each network keeps its own
 * three-day cadence from its last confirmed sync for this account, so one
 * network's sync never postpones another's. Any attempt — confirmed or not —
 * waits out the shared daily minimum, so an unconfirmed scan (for example one
 * an account switch discarded) is retried the next day rather than in a loop. */
function scanDue(state: Partial<State>, source: string): boolean {
  const at = nextScanDueAt(state, source);
  return at == null || Date.now() >= at;
}

/** When scanDue next becomes true for a source; null when it has no history. */
function nextScanDueAt(state: Partial<State>, source: string): number | null {
  // Old installations recorded only the shared start time.
  const legacy = state.lastScanBySource == null && state.lastScanAttemptBySource == null ? state.lastScanStartedAt : null;
  const synced = state.lastScanBySource?.[source]?.at;
  const attempted = state.lastScanAttemptBySource?.[source];
  const due = [
    legacy == null ? null : legacy + SCAN_PERIOD_MS,
    synced == null ? null : synced + SCAN_PERIOD_MS,
    attempted == null ? null : attempted + LINKEDIN_MIN_SCAN_INTERVAL_MS,
    ...sourceAliases(source).map((alias) => state.scanFailures?.[alias]?.retryAt),
  ].filter((at): at is number => at != null);
  return due.length ? Math.max(...due) : null;
}

/** Granted networks whose automatic sync is due and can run now. */
async function dueAutoScanSources(state: Partial<State>): Promise<string[]> {
  const targets: string[] = [];
  const recipes = recipesOf(state);
  for (const src of await grantedSources(recipes)) {
    const aliases = sourceAliases(src);
    // A signed-out network cannot be scanned. Attempting it anyway would record
    // a failure and start LinkedIn's daily cooldown; signing in starts the scan
    // instead (cookies.onChanged).
    if ((await isSignedIn(recipes[src]!)) === false) continue;
    // A failure the user has to fix requires a user retry (or a fresh permission
    // grant). Re-pairing and scheduled scans must not restart the failed
    // checkpoint. One that passes by itself is tried again when scanDue says so.
    const failures = aliases.flatMap((alias) => state.scanFailures?.[alias] ?? []);
    if (failures.some(({ retryAt }) => retryAt == null)) continue;
    if (!failures.length && aliases.some((alias) => state.syncRecovery?.[alias])) continue;
    // A pending payload means this source already scanned and its first-party
    // handoff has not confirmed yet. Re-scanning it cannot help: it only replaces
    // the pending payload and opens another handoff tab. This state guard is
    // stronger than the timestamp throttle and also covers legacy installs where
    // lastScanStartedAt was never persisted.
    if (aliases.some((alias) => state.pendingScans?.[alias])) continue;
    if (!scanDue(state, src)) continue;
    targets.push(src);
  }
  return targets;
}

async function autoScanGrantedSources(): Promise<void> {
  // Starting offline would only record an attempt that postpones the next one.
  if (isOffline()) return;
  const state = await getState();
  if (state.scanInProgress || (state.scanQueue?.length ?? 0) > 0) return;
  const targets = await dueAutoScanSources(state);
  if (targets.length === 0) return;
  const admission = await initializeScanPlan(targets, { queueIfBusy: true });
  if (admission.ok && admission.status === "started") await continueScanPlan();
}

// ── Older LinkedIn conversations (NT-405) ───────────────────────────────────

/** Once noticed has an upload: drop what it carried and note the connections it now has. */
async function confirmLinkedInHistory(state: Partial<State>, pending: PendingScan, confirmedAt: number, messagesSaved: boolean): Promise<void> {
  const accountId = pending.accountKey ?? null;
  const { historySent, connectionsRead } = pending;
  const outbox = state.linkedinHistoryOutbox;
  if (messagesSaved && historySent && outbox && outbox.accountKey === accountId && outbox.ownerId === historySent.ownerId) {
    await setState({ linkedinHistoryOutbox: {
      ...outbox,
      messages: outbox.messages.slice(historySent.messages),
      sessions: outbox.sessions.filter((session) => session.startedAt > historySent.lastSessionAt),
    } });
  }
  if (!connectionsRead || !accountId) return;
  const known = confirmConnections(
    state.linkedinConnections, { accountKey: accountId, ...connectionsRead },
    pending.payload.connections as ScanConnection[], confirmedAt,
    state.lastScanBySource?.[DEFAULT_SOURCE]?.count,
  );
  // Storage full: the next sync reads the whole list again.
  await setState({ linkedinConnections: known })
    .catch(() => setState({ linkedinConnections: null })).catch(() => undefined);
}

/**
 * What waits for the next upload from this LinkedIn account. Another account's
 * leftovers are dropped: its history starts over if it signs in again, so it
 * reads them again then.
 */
function outboxFor(state: Partial<State>, { accountKey, ownerId }: LinkedInHistoryState): LinkedInHistoryOutbox {
  const outbox = state.linkedinHistoryOutbox;
  return outbox?.accountKey === accountKey && outbox.ownerId === ownerId
    ? outbox : { accountKey, ownerId, messages: [], sessions: [] };
}

/** The session must stop now, without counting as a LinkedIn error. */
class HistoryYield extends Error {}

/**
 * Everything a session needs, or null when history must not run: the recipe
 * has no history block, a sync is running, due or not cleanly confirmed, or
 * LinkedIn access is missing.
 */
async function historyContext(state: Partial<State>) {
  const recipe = recipesOf(state)[DEFAULT_SOURCE];
  const config = historyConfig(recipe?.messages?.history);
  const events = recipe?.messages?.messageEvents;
  const fieldMap = recipe?.messages?.messageFieldMap;
  const accountId = accountKey(state.account);
  const known = state.linkedinConnections;
  if (!recipe?.ownerAccountSource || !config || !events?.sentAtPath || !accountId) return null;
  if (!fieldMap || !("mode" in fieldMap) || fieldMap.mode !== "participantConversations") return null;
  if (!known || known.accountKey !== accountId || state.testMode) return null;
  if (state.scanInProgress || state.scanQueue?.length) return null;
  if (state.scanFailures?.[DEFAULT_SOURCE] || state.syncRecovery?.[DEFAULT_SOURCE] || state.pendingScans?.[DEFAULT_SOURCE]) return null;
  // The last sync that was tried must be the one noticed confirmed: LinkedIn
  // may have refused a later one without a stored failure.
  const confirmed = state.lastScanBySource?.[DEFAULT_SOURCE]?.at;
  if (!confirmed || (state.lastScanAttemptBySource?.[DEFAULT_SOURCE] ?? 0) > confirmed || scanDue(state, DEFAULT_SOURCE)) return null;
  if (!(await grantedSources({ [DEFAULT_SOURCE]: recipe })).length) return null;
  return { recipe, config, events, fieldMap, accountId, known };
}

let historyRunning = false;

/**
 * Start, continue or end the day's session. Only the six-hourly check starts
 * one; the tick continues one the worker was torn down under.
 */
export async function driveLinkedInHistory(
  deps: Pick<RunScanDeps, "fetchImpl" | "sleep" | "nowMs"> & { mayStart?: boolean; random?: () => number } = {},
): Promise<void> {
  if (historyRunning) return;
  historyRunning = true;
  const now = deps.nowMs ?? (() => Date.now());
  try {
    let state = await getState();
    let context = await historyContext(state);
    let history = state.linkedinHistory ?? null;

    const save = (next: LinkedInHistoryState, found?: ScanMessage) => withAccountStateMutation(async () => {
      const current = await getState();
      if (accountKey(current.account) !== next.accountKey) throw new HistoryYield();
      const outbox = outboxFor(current, next);
      await setState({
        linkedinHistory: next,
        ...(found ? { linkedinHistoryOutbox: { ...outbox, messages: [...outbox.messages, found] } } : {}),
      });
      history = next;
    });
    const close = (outcome: Parameters<typeof closeHistorySession>[2]) => withAccountStateMutation(async () => {
      const current = await getState();
      if (!current.linkedinHistory || accountKey(current.account) !== current.linkedinHistory.accountKey) return;
      const closed = closeHistorySession(current.linkedinHistory, now(), outcome);
      const outbox = outboxFor(current, closed.state);
      await setState({
        linkedinHistory: closed.state,
        ...(closed.report ? { linkedinHistoryOutbox: { ...outbox, sessions: appendReport(outbox.sessions, closed.report) } } : {}),
      });
      history = closed.state;
      void chrome.alarms.clear(HISTORY_TICK_ALARM);
    });

    if (!context) {
      // Paused by a sync, the session continues once it is confirmed. Without
      // the recipe's block, or an hour later, it is over.
      const enabled = historyConfig(recipesOf(state)[DEFAULT_SOURCE]?.messages?.history);
      const idle = now() - (history?.lastRequestAt ?? history?.session?.startedAt ?? 0);
      if (!history?.session) void chrome.alarms.clear(HISTORY_TICK_ALARM);
      else if (!enabled || idle >= HISTORY_SESSION_IDLE_MS || idle < 0) await close("abandoned");
      return;
    }
    const { recipe, config, events, fieldMap, accountId, known } = context;
    if (history && (history.accountKey !== accountId || history.ownerId !== known.ownerId)) history = null;
    if (history) history = refreshHistoryState(history, config);

    let ready = historyReadiness(history, known, config, SCAN_PERIOD_MS, now());
    if (ready?.action === "close") {
      await close("abandoned");
      ready = historyReadiness(history, known, config, SCAN_PERIOD_MS, now());
    }
    if (!ready || ready.action === "close" || (ready.action === "start" && !deps.mayStart)) {
      if (!history?.session) void chrome.alarms.clear(HISTORY_TICK_ALARM);
      return;
    }
    if (isOffline()) return;
    const signedIn = await isSignedIn(recipe);
    const headers = signedIn === false ? null : await buildCsrfHeaders(recipe);
    if (!headers) {
      if (history?.session) await close({ error: "signed_out" });
      return;
    }
    if (ready.action === "start") {
      const budget = ready.budget;
      await withAccountStateMutation(async () => {
        const current = await getState();
        if (accountKey(current.account) !== accountId || current.linkedinConnections?.accountKey !== accountId) throw new HistoryYield();
        history = {
          ...(history ?? newHistoryState(accountId, known.ownerId, config.resumeKey)),
          session: { startedAt: now(), budget, requests: 0, listPages: 0, conversations: 0 },
        };
        // Spent up front, so an interrupted session can never spend it twice.
        await setState({
          linkedinHistory: history,
          linkedinConnections: { ...current.linkedinConnections, credit: current.linkedinConnections.credit - budget },
        });
      });
      chrome.alarms.create(HISTORY_TICK_ALARM, { periodInMinutes: SCAN_TICK_PERIOD_MINUTES });
    }

    const assertAllowed = async () => {
      state = await getState();
      context = await historyContext(state);
      if (!context || context.accountId !== accountId || isOffline()) throw new HistoryYield();
    };
    try {
      const open = history!;
      if (open.session!.requests >= open.session!.budget) {
        await close("completed");
        return;
      }
      // Without a rotation handler a re-issued session cookie stops the run.
      // The tick then proves the owner again, inside the session's budget.
      const bound = await bindSourceSession(recipe, {}, deps.fetchImpl ?? globalThis.fetch);
      const { minDelayMs, maxDelayMs } = config;
      await (deps.sleep ?? realSleep)(minDelayMs + (deps.random ?? Math.random)() * (maxDelayMs - minDelayMs));
      await assertAllowed();
      await save({ ...open, lastRequestAt: now(), session: { ...open.session!, requests: open.session!.requests + 1 } });
      const owner = await readSourceOwner(recipe, headers, bound.fetch);
      if (owner.memberId !== known.ownerId) {
        await close("abandoned");
        return;
      }
      await runHistorySession({
        config, events, fieldMap, state: history!, assertAllowed, save, now,
        sleep: deps.sleep ?? realSleep,
        random: deps.random,
        fetchJson: async (path) => {
          const response = await bound.fetch(recipe.targetOrigin + path, { credentials: "include", headers }).catch((error) => {
            if (error instanceof SourceAccountError) throw error;
            throw new HistoryError("network");
          });
          if (!response.ok) throw new HistoryError(`http_${response.status}`);
          return response.json().catch(() => { throw new HistoryError("json"); });
        },
      });
      await close("completed");
    } catch (error) {
      if (error instanceof HistoryYield) return;
      if (error instanceof SourceAccountError && error.reason === "changed") return;
      await close({ error: error instanceof HistoryError ? error.code
        : error instanceof SourceAccountError ? `account_${error.reason}` : "unexpected" });
    }
  } catch (error) {
    if (!(error instanceof HistoryYield)) throw error;
  } finally {
    historyRunning = false;
  }
}

function isIncompleteX(pending: PendingScan): boolean {
  if (pending.source !== "x" && pending.source !== "x_extension") return false;
  const history = pending.payload.messageHistory as { version?: number; complete?: boolean } | undefined;
  const messages = pending.payload.messages;
  return history?.version !== 1 || history.complete !== true || !Array.isArray(messages)
    || !messages.every(m => m && typeof m.messageId === "string" && m.messageId.trim()
      && typeof m.conversationId === "string" && /^\d+[-:]\d+$/.test(m.conversationId));
}

async function queueUserRetry(source: string, accountId: string): Promise<{ ok: boolean; error?: "rate_limited"; retryAt?: string }> {
  return withAccountStateMutation(async () => {
    const state = await getState();
    const recipes = recipesOf(state);
    const recipe = recipeForSource(recipes, source);
    if (stableAccountId(state.account) !== accountId || !recipe) return { ok: false };
    const scanSource = sourceOf(recipe);
    const aliases = (source === "x" || source === "x_extension" ? ["x", "x_extension"] : [source])
      .filter(candidate => recipeForSource(recipes, candidate) === recipe);
    const busy = state.scanInProgress === true;
    // The network is already scanning: the user's request is already met.
    if (busy && sourceAliases(state.scanSource ?? "").some(alias => aliases.includes(alias))) return { ok: true };
    const cooldown = scanCooldown(state, scanSource);
    if (cooldown) return cooldown;
    // Another network's automatic sync that is due runs right after this one,
    // so one Resync never leaves the other network behind.
    const companions = (await dueAutoScanSources(state)).filter(candidate =>
      !sourceAliases(candidate).some(alias => aliases.includes(alias)) && !scanCooldown(state, candidate));
    const recovery = { ...state.syncRecovery };
    const pending = { ...state.pendingScans };
    const tabIds = { ...state.syncTabIds };
    // A running scan owns the checkpoint fields; the queued retry restores its
    // own when it starts.
    const retryState = busy ? resetSourceFailure(state, scanSource) : retrySourceState(state, scanSource);
    const scanFailures = { ...retryState.scanFailures };
    const closingTabs = new Set<number>();
    for (const alias of aliases) {
      delete recovery[alias];
      delete pending[alias];
      delete scanFailures[alias];
      if (tabIds[alias] != null) closingTabs.add(tabIds[alias]);
      delete tabIds[alias];
    }
    recovery[scanSource] = { rescans: 0, uploads: 0, status: "retrying" };
    const { scanRetryCount: _count, scanRetryAt: _at, ...sourceRetry } = retryState;
    await setState({ ...(busy ? sourceRetry : retryState), scanFailures, syncRecovery: recovery, pendingScans: pending, syncTabIds: tabIds,
      ...(state.syncTabId != null && closingTabs.has(state.syncTabId) ? { syncTabId: null } : {}),
      scanQueue: [...new Set([...(state.scanQueue ?? []).filter(candidate => !aliases.includes(candidate)), scanSource, ...companions])] });
    for (const tabId of closingTabs) await chrome.tabs.remove(tabId).catch(() => {});
    return { ok: true };
  });
}

async function recoverFailedUpload(message: {
  source: string; accountId: string; scanId: string;
  reason: "temporary" | "history-incomplete" | "reconnect" | "failed";
}): Promise<{ ok: boolean; recovery?: "retrying" | "needs_attention" }> {
  const result = await withAccountStateMutation(async () => {
    const state = await getState();
    const source = message.source;
    const pending = state.pendingScans?.[source];
    if (!pending || stableAccountId(state.account) !== message.accountId
      || !accountOwnsKey(state.account, pending.accountKey ?? null) || pending.id !== message.scanId) return { ok: false };
    const recipe = recipeForSource(recipesOf(state), source);
    const recipeSource = recipe ? sourceOf(recipe) : source;
    const previous = state.syncRecovery?.[source] ?? state.syncRecovery?.[recipeSource] ?? { rescans: 0, uploads: 0, status: "retrying" as const };
    if (previous.status === "needs_attention" || (previous.retryAt ?? 0) > Date.now()) {
      return { ok: true, recovery: previous.status };
    }
    const rescan = message.reason === "history-incomplete" && previous.rescans < 1 && Boolean(recipe);
    const retry = message.reason === "temporary" && previous.uploads < 2;
    const status = rescan || retry ? "retrying" as const : "needs_attention" as const;
    const retryAt = retry ? Date.now() + 30_000 * (previous.uploads + 1) : undefined;
    const recovery = { rescans: previous.rescans + Number(rescan), uploads: previous.uploads + Number(retry), status, retryAt };
    const pendingScans = { ...state.pendingScans };
    if (rescan) delete pendingScans[source];
    const tabIds = { ...state.syncTabIds };
    const tabId = tabIds[source] ?? (Object.keys(tabIds).length === 0 && Object.keys(state.pendingScans ?? {}).length === 1 ? state.syncTabId : null);
    delete tabIds[source];
    const scanFailures = { ...state.scanFailures };
    if (status === "needs_attention") scanFailures[source] = { message: message.reason === "reconnect"
      ? "Sign in to the network, then try again."
      : "We couldn't finish this import. Try again." };
    const syncRecovery = { ...state.syncRecovery };
    // The replacement scan and its status must use the paired recipe's key.
    // Move the budget too, so switching aliases cannot grant another rescan.
    if (rescan) {
      delete syncRecovery[source];
      delete scanFailures[source];
    }
    syncRecovery[rescan ? recipeSource : source] = recovery;
    await setState({ pendingScans, syncRecovery,
      scanFailures, syncTabIds: tabIds, ...(tabId === state.syncTabId ? { syncTabId: null } : {}),
      needs: null,
      ...(rescan ? { scanQueue: [...new Set([...(state.scanQueue ?? []).filter(candidate => candidate !== source), recipeSource])] } : {}) });
    if (retryAt) chrome.alarms.create(HANDOFF_RETRY_ALARM, { when: retryAt });
    if (tabId != null) await chrome.tabs.remove(tabId).catch(() => {});
    return { ok: true, recovery: status };
  });
  if (result.ok) void drainScanQueue();
  return result;
}

/**
 * Before 1.8.1 a passing failure (no internet, a computer asleep) waited for a
 * manual retry like any other. Give those a date, a normal sync period after
 * their attempt, so the scheduled check picks them up.
 */
async function scheduleLegacyPassingFailures(): Promise<void> {
  await withAccountStateMutation(async () => {
    const state = await getState();
    const scanFailures = { ...state.scanFailures };
    let changed = false;
    for (const [source, failure] of Object.entries(scanFailures)) {
      if (failure.retryAt !== undefined) continue;
      if (failure.reason !== "account_unavailable" && failure.message !== SCAN_TIMEOUT_MESSAGE) continue;
      scanFailures[source] = { ...failure, retryAt: (state.lastScanAttemptBySource?.[source] ?? Date.now()) + SCAN_PERIOD_MS };
      changed = true;
    }
    if (changed) await setState({ scanFailures });
  });
}

/**
 * Before 1.3.5 a re-issued session cookie (LinkedIn refreshes `li_at` for the
 * same account) ended a scan as an account switch that only a manual retry
 * cleared. Those failures carry no reason code; release them so the next
 * check scans again. Failures that prove a real switch carry a reason and stay.
 */
export async function releaseLegacySessionFailures(): Promise<void> {
  const legacy = sourceAccountFailureMessage(new SourceAccountError("changed"));
  await withAccountStateMutation(async () => {
    const { scanFailures } = await getState();
    const stuck = Object.entries(scanFailures ?? {})
      .filter(([, failure]) => failure.message === legacy && !failure.reason && !failure.checkpoint && !failure.resume)
      .map(([source]) => source);
    if (stuck.length === 0) return;
    const remaining = { ...scanFailures };
    for (const source of stuck) delete remaining[source];
    await setState({ scanFailures: remaining });
  });
}

async function recoverObsoleteHistory(): Promise<void> {
  const state = await getState();
  for (const pending of Object.values(state.pendingScans ?? {})) {
    if (!isIncompleteX(pending) || !accountOwnsKey(state.account, pending.accountKey ?? null)) continue;
    const accountId = stableAccountId(state.account);
    if (!accountId) continue;
    // Bind legacy data before recovery; the failure transition verifies it again.
    const id = await withAccountStateMutation(async () => {
      const current = await getState();
      const item = current.pendingScans?.[pending.source];
      if (stableAccountId(current.account) !== accountId || !item || !isIncompleteX(item)) return null;
      item.id ??= crypto.randomUUID();
      await setState({ pendingScans: { ...current.pendingScans, [pending.source]: item } });
      return item.id;
    });
    if (id) await recoverFailedUpload({ source: pending.source, accountId, scanId: id, reason: "history-incomplete" });
  }
}

function syncHandoffUrl(origin: string, source: string): string {
  return `${origin}${SYNC_PATH}?ext_id=${chrome.runtime.id}&source=${encodeURIComponent(source)}`;
}

/** A blocked handoff waits for a session signal, but never for more than a day. */
function handoffBlocked(state: Partial<State>, now = Date.now()): boolean {
  return state.handoffBlockedAt != null && now - state.handoffBlockedAt < HANDOFF_BLOCK_MS;
}

/**
 * Open a hidden sync tab for each pending scan that has none. The extension
 * no longer checks the noticed session itself: the /x/sync page handles a
 * missing session (it tries the domain handoff once, then reports
 * handoffBlocked), and after a blocked handoff no tab opens until a signed-in
 * page or a pair says a session exists, or a day passes.
 */
async function reconcilePendingHandoffs(origin: string): Promise<void> {
  if (!isAccountOrigin(origin)) return;
  await withAccountStateMutation(async () => {
    const state = await getState();
    if (state.noticedOrigin !== origin || handoffBlocked(state)) return;
    const tabIds = { ...(state.syncTabIds ?? {}) };
    for (const pending of Object.values(state.pendingScans ?? {})) {
      const recovery = state.syncRecovery?.[pending.source];
      if (recovery?.status === "needs_attention") continue;
      if (recovery?.retryAt && recovery.retryAt > Date.now()) {
        chrome.alarms.create(HANDOFF_RETRY_ALARM, { when: recovery.retryAt });
        continue;
      }
      if (!accountOwnsKey(state.account, pending.accountKey ?? null)) continue;
      // Chrome hides the URL of a tab on asknoticed.com (no host permission),
      // so a tab the extension opened for this upload counts while it exists.
      const existingTabId = tabIds[pending.source];
      if (existingTabId != null && await chrome.tabs.get(existingTabId).catch(() => null)) continue;

      pending.id = crypto.randomUUID();
      await setState({ pendingScans: { ...state.pendingScans, [pending.source]: pending } });
      const tab = await chrome.tabs.create({ url: syncHandoffUrl(origin, pending.source), active: false }).catch(() => null);
      if (tab?.id != null) {
        tabIds[pending.source] = tab.id;
        await setState({ syncTabIds: tabIds, syncTabId: tab.id });
      }
    }
  });
}

async function openPendingHandoffs(origin: string): Promise<void> {
  if (handoffReconcile) return handoffReconcile;
  const reconcile = recoverObsoleteHistory().then(() => reconcilePendingHandoffs(origin));
  handoffReconcile = reconcile;
  try {
    await reconcile;
  } finally {
    if (handoffReconcile === reconcile) handoffReconcile = null;
  }
}

async function buildStatus(): Promise<Record<string, unknown>> {
  const state = await getState();
  const recipes = recipesOf(state);
  const granted = await grantedSources(recipes);
  const lastBy = state.lastScanBySource ?? {};
  const sources = await Promise.all(
    Object.values(recipes).map(async (recipe) => {
      const source = sourceOf(recipe);
      const aliases = source === "x" || source === "x_extension" ? ["x", "x_extension"] : [source];
      const pendingSource = aliases.find((candidate) => state.pendingScans?.[candidate]);
      const recoverySource = aliases.find((candidate) => state.syncRecovery?.[candidate]);
      const failureSource = aliases.find((candidate) => state.scanFailures?.[candidate]);
      const lastSource = aliases.find((candidate) => lastBy[candidate]);
      const isGranted = granted.includes(source);
      return {
        source,
        networkLabel: recipe.networkLabel ?? source,
        targetOrigin: recipe.targetOrigin,
        requiredOrigins: requiredOrigins(recipe),
        failure: failureSource ? state.scanFailures?.[failureSource]?.message ?? null : null,
        recovery: recoverySource ? state.syncRecovery?.[recoverySource]?.status ?? null : null,
        granted: isGranted,
        signedIn: isGranted ? await isSignedIn(recipe) : null,
        pending: pendingSource != null,
        queued: aliases.some((candidate) => state.scanQueue?.includes(candidate) ?? false),
        refreshAvailableAt: scanCooldown(state, source)?.retryAt ?? null,
        lastScanAt: lastSource ? lastBy[lastSource]?.at ?? null : null,
        lastScanCount: lastSource ? lastBy[lastSource]?.count ?? null : null,
      };
    }),
  );
  const lastScanAt = state.lastScanAt ?? null;
  const checkpoint = state.scanItems?.[0] as Partial<XHistoryCheckpoint> | undefined;
  // History stores one checkpoint, not a list of scanned messages.
  const history = sourceAliases(state.scanSource ?? "").includes("x") && checkpoint?.version === 1
    && checkpoint.messages && typeof checkpoint.messages === "object"
    && !Array.isArray(checkpoint.messages) ? checkpoint : null;
  return {
    account: state.account ?? null,
    recipe: state.recipe ?? null,
    sources,
    // The earliest automatic sync any network is waiting for.
    nextScanAt: Object.keys(recipesOf(state))
      .map((source) => nextScanDueAt(state, source))
      .reduce<number | null>((min, at) => (at == null ? min : min == null ? at : Math.min(min, at)), null),
    lastScanAt,
    lastScanCount: state.lastScanCount ?? null,
    needs: state.needs ?? null,
    testMode: state.testMode ?? false,
    scanning: state.scanInProgress === true,
    scanningSource: state.scanSource ?? null,
    scannedCount: history ? Object.keys(history.messages!).length : state.scanItems?.length ?? 0,
    scannedPages: history ? (Array.isArray(history.visited) ? history.visited.length : 0) : undefined,
  };
}

// ── Handlers ──────────────────────────────────────────────────────────────────

async function handleExternal(
  message: ExternalMessage,
  origin: string,
  sendResponse: (response?: unknown) => void,
  tabId?: number,
  path: string | null = null,
): Promise<void> {
  switch (message.type) {
    case "ping":
      sendResponse({ ok: true, syncRecovery: 1, xHistory: 1, ...WEBSITE_SCAN_CAPABILITIES, ...PAGE_RELAY_CAPABILITIES });
      return;
    case "scanNow": {
      try {
        const state = await getState();
        if (!message.accountId || state.account?.id !== message.accountId) {
          sendResponse({ok:false,error:"account_mismatch"}); return;
        }
        if (message.source !== "linkedin_extension" && message.source !== "x_extension") {
          sendResponse({ok:false,error:"unsupported_source"}); return;
        }
        // noticed names X "x_extension"; its served recipe may be keyed "x".
        const recipe = recipeForSource(recipesOf(state), message.source);
        if (!recipe) { sendResponse({ok:false,error:"not_connected"}); return; }
        const scanSource = sourceOf(recipe);
        const result = await initializeScanPlan([scanSource], {
          accountId: message.accountId,
          dailyLimited: WEBSITE_DAILY_LIMITED_SOURCES,
          // Signed out stops here, before any attempt is recorded, so the page
          // can stay quiet for people who do not use the network.
          beforeStart: async () => {
            // noticed sends this by itself when Activity opens, so a failed
            // LinkedIn sync still waits for its retry date or a Resync.
            const failure = (await getState()).scanFailures?.[scanSource];
            if (scanSource === DEFAULT_SOURCE && failure && (failure.retryAt == null || Date.now() < failure.retryAt))
              return "request_failed";
            if (!(await grantedSources({ [scanSource]: recipe })).includes(scanSource))
              return "permission_required";
            const signedIn = await isSignedIn(recipe);
            return signedIn === true ? undefined : signedIn === false ? "network_signin_required" : "request_failed";
          },
        });
        sendResponse(result);
        if (result.ok && result.status === "started") void continueScanPlan();
      } catch {
        sendResponse({ ok: false, error: "request_failed" } satisfies ScanNowResponse);
      }
      return;
    }
    case "pair": {
      // Store the per-source recipes + account and arm the six-hourly sync check. Host
      // access is granted at install; if the user withheld it, the toolbar
      // button's click requests it again (openConnectionPage), never this message.
      // Pairing and refresh use the same atomic validation. Reject a malformed
      // served recipe before changing the account, cache, alarms, or handoff tabs.
      const parsed = servedRecipes(message);
      if (!parsed) {
        sendResponse({ ok: false, error: "invalid_recipe" });
        return;
      }
      const { recipe, recipes } = parsed;
      const paired = await withAccountStateMutation(async (): Promise<{ refused: number | null } | { tabs: Set<number> }> => {
        const prior = await getState();
        // During a mixed-version rollout an older noticed instance may omit id.
        // Preserve account-bound data only when id or normalized email proves
        // this is the same user; ambiguity is handled conservatively as a switch.
        const accountChanged = prior.account != null
          ? !accountsMatch(prior.account, message.account)
          : hasAccountBoundState(prior);
        // The hidden sync tab the extension opened landed in another noticed
        // account. 1.5.x checked the session before opening it; 1.6.0 cannot,
        // so it refuses the switch here and waits, as for a signed-out tab.
        // Switching accounts stays a choice made on Connectors or Setup.
        const fromSyncTab = path === SYNC_PATH || (tabId != null
          && (prior.syncTabId === tabId || Object.values(prior.syncTabIds ?? {}).includes(tabId)));
        if (accountChanged && prior.account != null && fromSyncTab) {
          const syncTabIds = Object.fromEntries(
            Object.entries(prior.syncTabIds ?? {}).filter(([, id]) => id !== tabId),
          );
          await setState({
            handoffBlockedAt: Date.now(),
            needs: "noticed-signin",
            syncTabIds,
            ...(prior.syncTabId === tabId ? { syncTabId: null } : {}),
          });
          return { refused: tabId ?? null };
        }
        const nextAccountKey = accountKey(message.account);
        const tabs = accountChanged
          ? new Set([
              ...(prior.syncTabId == null ? [] : [prior.syncTabId]),
              ...Object.values(prior.syncTabIds ?? {}),
            ])
          : new Set<number>();
        await setState({
          recipe,
          recipes,
          account: message.account,
          noticedOrigin: origin,
          // A page with a session just paired: a blocked upload may try again,
          // and the recipe it brought is fresh.
          handoffBlockedAt: null,
          needsRecipe: false,
          pendingScans: accountChanged
            ? {}
            : rebindPendingIngestPaths(prior.pendingScans, recipes, nextAccountKey),
          ...(!accountChanged && prior.scanInProgress
            ? { scanAccountId: nextAccountKey }
            : {}),
          ...(accountChanged
            ? {
                lastScanBySource: {},
                lastScanAt: null,
                lastScanCount: null,
                lastScanStartedAt: null,
                hadReplyByConversation: {},
                xHistoryBaseline: null,
                linkedinHistory: null,
                linkedinHistoryOutbox: null,
                linkedinConnections: null,
                scanFailures: {},
                failedScanReports: {},
                syncRecovery: {},
                scanRetryCount: 0,
                scanRetryAt: null,
                needs: null,
                scanInProgress: false,
                scanSource: null,
                scanQueue: [],
                scanAccountId: null,
                scanPhaseIndex: null,
                scanCursor: null,
                scanItems: null,
                scanPhaseResults: null,
                scanSelfId: null, scanOwnerAccount: null, scanSourceSessionHash: null, scanAnswer: null,
                scanStartedAt: null,
                syncTabId: null,
                syncTabIds: {},
              }
            : {}),
        });
        return { tabs };
      });
      if ("refused" in paired) {
        if (paired.refused != null) await chrome.tabs.remove(paired.refused).catch(() => undefined);
        sendResponse({ ok: false, error: "account_mismatch" });
        return;
      }
      for (const tabId of paired.tabs) {
        try {
          await chrome.tabs.remove(tabId);
        } catch {
          // The old account's handoff tab may already be gone.
        }
      }
      chrome.alarms.create(SCAN_ALARM, { periodInMinutes: SCAN_CHECK_PERIOD_MINUTES });
      sendResponse({ ok: true });
      // NT-66 auto-scan on pair: import the already-granted sources immediately so
      // a reconnect syncs with no manual click. This TRULY mirrors the scheduled
      // alarm path — including its per-source schedule — via the shared helper, so the
      // /x/sync recipe-refresh re-pair (SyncBroker) can't re-trigger a scan loop.
      // Users who withheld host access are scanned once they grant it from the
      // toolbar button, via permissions.onAdded. Fire-and-forget so the connect
      // page's ack isn't blocked on the scan.
      void autoScanGrantedSources();
      void openPendingHandoffs(origin);
      return;
    }
    case "getOnboardingStatus": {
      // Connectors (and Setup) poll this, so the asking tab is the one the
      // toolbar button should focus. Never a sync tab, which closes itself, or
      // another page that polls status. Without a sender URL, the tab id rules.
      if (tabId != null && (path == null || CONNECTORS_PATHS.has(path))) {
        const { syncTabIds, syncTabId } = await getState();
        const isSyncTab = syncTabId === tabId || Object.values(syncTabIds ?? {}).includes(tabId);
        if (!isSyncTab) await setState({ connectorsTab: { id: tabId, seenAt: Date.now() } });
      }
      sendResponse(await buildStatus());
      return;
    }
    case "sessionAvailable": {
      // A signed-in noticed page for the paired account: an upload blocked on
      // sign-in can try again now.
      const state = await getState();
      const accountId = stableAccountId(state.account);
      if (!accountId || typeof message.accountId !== "string" || message.accountId.trim() !== accountId) {
        sendResponse({ ok: false, error: "account_mismatch" } satisfies SessionAvailableResponse);
        return;
      }
      // Only a sync that waited on sign-in reopens here. Any other pending
      // upload is retried by alarms, as before, so a page load never reopens a
      // tab the person closed.
      const wasBlocked = state.handoffBlockedAt != null;
      if (wasBlocked) {
        await withAccountStateMutation(() => setState({ handoffBlockedAt: null }));
      }
      sendResponse({
        ok: true,
        pendingFailureReports: relayFailureReports(state, accountId).length,
        pendingScans: Object.values(state.pendingScans ?? {})
          .filter((pending) => accountOwnsKey(state.account, pending.accountKey ?? null))
          .map((pending) => pending.source),
        needsRecipe: state.needsRecipe === true,
      } satisfies SessionAvailableResponse);
      if (wasBlocked && state.noticedOrigin) void openPendingHandoffs(state.noticedOrigin);
      return;
    }
    case "getRelayWork": {
      // Same account check as getCachedScan, failing closed.
      const state = await getState();
      const accountId = stableAccountId(state.account);
      const matches = accountId != null && typeof message.accountId === "string" && message.accountId.trim() === accountId;
      sendResponse({
        failureReports: matches ? relayFailureReports(state, accountId) : [],
        needsRecipe: matches && state.needsRecipe === true,
      } satisfies GetRelayWorkResponse);
      return;
    }
    case "relayDone": {
      // Delete what noticed accepted. Reports the page could not deliver stay
      // queued for the next signed-in page, as 1.5.x kept them for a retry.
      const delivered = new Set(Array.isArray(message.failureReportIds) ? message.failureReportIds : []);
      const ok = await withAccountStateMutation(async () => {
        const state = await getState();
        const accountId = stableAccountId(state.account);
        if (!accountId || message.accountId !== accountId) return false;
        const reports = { ...state.failedScanReports };
        let changed = false;
        for (const [source, report] of Object.entries(reports)) {
          if (report.accountId === accountId && delivered.has(report.id)) {
            delete reports[source];
            changed = true;
          }
        }
        if (changed) await setState({ failedScanReports: reports });
        return true;
      });
      sendResponse({ ok });
      return;
    }
    case "handoffBlocked": {
      // The hidden sync tab could not upload (signed out everywhere, or a
      // different account). Close it and wait for a session signal rather than
      // reopening hidden tabs in a loop.
      const fromSyncPage = path === SYNC_PATH || (path == null && tabId != null);
      if (!HANDOFF_BLOCKED_REASONS.includes(message.reason) || !fromSyncPage) {
        sendResponse({ ok: false });
        return;
      }
      const closing = await withAccountStateMutation(async () => {
        const state = await getState();
        const source = typeof message.source === "string" ? message.source : "";
        const tabIds = { ...(state.syncTabIds ?? {}) };
        const tabs = new Set<number>();
        for (const alias of source ? sourceAliases(source) : []) {
          if (tabIds[alias] != null) tabs.add(tabIds[alias]!);
          delete tabIds[alias];
        }
        if (tabId != null && (path === SYNC_PATH || Object.values(state.syncTabIds ?? {}).includes(tabId) || state.syncTabId === tabId)) {
          tabs.add(tabId);
          for (const [key, id] of Object.entries(tabIds)) if (id === tabId) delete tabIds[key];
        }
        await setState({
          handoffBlockedAt: Date.now(),
          needs: "noticed-signin",
          syncTabIds: tabIds,
          ...(state.syncTabId != null && tabs.has(state.syncTabId) ? { syncTabId: null } : {}),
        });
        return tabs;
      });
      for (const id of closing) await chrome.tabs.remove(id).catch(() => undefined);
      sendResponse({ ok: true });
      return;
    }
    case "getCachedScan": {
      await recoverObsoleteHistory();
      const cached = await withAccountStateMutation(async () => {
        const state = await getState();
        const requestedAccountId =
          typeof message.accountId === "string" ? message.accountId.trim() : "";
        const currentAccountId = stableAccountId(state.account);
        const requestedOwnerKey = requestedAccountId
          ? `id:${requestedAccountId}`
          : null;
        const src = message.source;
        const pending = src
          ? state.pendingScans?.[src]
          : Object.values(state.pendingScans ?? {})[0];
        const recoveryRecipe = src ? recipeForSource(recipesOf(state), src) : undefined;
        const recoverySource = src && state.syncRecovery?.[src] ? src : recoveryRecipe ? sourceOf(recoveryRecipe) : src;
        if (!pending && requestedAccountId === currentAccountId && recoverySource && state.syncRecovery?.[recoverySource]) {
          return { accountId: currentAccountId, source: recoverySource, recovery: state.scanFailures?.[recoverySource] ? "needs_attention" : state.syncRecovery[recoverySource].status };
        }
        if (
          !pending
          || !currentAccountId
          || currentAccountId !== requestedAccountId
          || normalizeAccountKey(pending.accountKey) !== requestedOwnerKey
        ) {
          return null;
        }
        if (!pending.id) {
          pending.id = crypto.randomUUID();
          await setState({ pendingScans: { ...state.pendingScans, [pending.source]: pending } });
        }
        return {
          scanId: pending.id,
          source: pending.source,
          accountId: currentAccountId,
          ingestPath: pending.ingestPath,
          payload: pending.payload,
        };
      });
      if (!cached) {
        sendResponse({ ingestPath: null, payload: null });
        return;
      }
      sendResponse(cached);
      return;
    }
    case "syncFailed": {
      const result = await recoverFailedUpload(message);
      sendResponse(result);
      return;
    }
    case "retrySync": {
      const result = await queueUserRetry(message.source, message.accountId);
      sendResponse(result);
      if (result.ok) void drainScanQueue();
      return;
    }
    case "syncConfirmed": {
      const confirmed = await withAccountStateMutation(async () => {
        const state = await getState();
        const src = message.source ?? Object.keys(state.pendingScans ?? {})[0];
        const pending = src ? state.pendingScans?.[src] : undefined;
        if (!src || !pending || !accountOwnsKey(state.account, pending.accountKey ?? null)) {
          return null;
        }
        if ((message.scanId !== undefined && pending.id !== message.scanId)
          || (message.accountId !== undefined && stableAccountId(state.account) !== message.accountId)) return null;
        const aliases = src === "x" || src === "x_extension" ? ["x", "x_extension"] : [src];
        const syncRecovery = { ...state.syncRecovery };
        const scanFailures = { ...state.scanFailures };
        const pendingScans = { ...(state.pendingScans ?? {}) };
        const syncTabIds = { ...(state.syncTabIds ?? {}) };
        for (const alias of aliases) {
          delete syncRecovery[alias];
          delete scanFailures[alias];
          delete pendingScans[alias];
          delete syncTabIds[alias];
        }
        const count = pending.count;
        const confirmedAt = Date.now();
        const lastScanBySource = {
          ...(state.lastScanBySource ?? {}),
          [src]: { at: confirmedAt, count },
        };
        const tabId = aliases.map((alias) => state.syncTabIds?.[alias]).find((id) => id != null) ?? state.syncTabId;
        await setState({
          pendingScans,
          syncRecovery,
          scanFailures,
          lastScanBySource,
          needs: null,
          lastScanAt: confirmedAt,
          lastScanCount: count,
          syncTabId: null,
          syncTabIds,
        });
        await confirmLinkedInHistory(state, pending, confirmedAt, message.messagesSaved !== false);
        return { tabId };
      });
      if (confirmed?.tabId != null) await chrome.tabs.remove(confirmed.tabId).catch(() => {});
      sendResponse({ ok: confirmed !== null });
      return;
    }
  }
}

async function handleInternal(
  message: InternalMessage,
  sendResponse: (response?: unknown) => void,
): Promise<void> {
  switch (message.type) {
    case "getStatus": {
      sendResponse(await buildStatus());
      return;
    }
    case "scanNow": {
      // Scan the named source, or every source whose host permission is granted.
      const state = await getState();
      const recipes = recipesOf(state);
      const targets = message.source ? [message.source] : await grantedSources(recipes);
      const list = targets.length > 0 ? targets : [state.recipe?.source ?? DEFAULT_SOURCE];
      // Cause B (scan-twice): set the in-flight scan state + arm the keepalive tick
      // SYNCHRONOUSLY — before the CSRF cookie round-trip in runScan — and ack
      // immediately, so the first getStatus after this ack already reads
      // scanning:true and its poller doesn't bail to idle while the scan runs.
      await withAccountStateMutation(async () => {
        const current = await getState();
        const syncRecovery = { ...current.syncRecovery };
        for (const source of list) delete syncRecovery[source];
        await setState({ syncRecovery });
      });
      const admission = await initializeScanPlan(list, { queueIfBusy: true });
      const started = admission.ok && admission.status === "started";
      sendResponse(admission);

      // Drive the scan(s) WITHOUT blocking the ack. continueScan picks up the state
      // set above (and self-clears + sets needs:network-signin on a missing session);
      // any remaining sources scan sequentially after it.
      if (started) void continueScanPlan();
      return;
    }
    case "setTestMode": {
      await setState({ testMode: message.value });
      sendResponse({ ok: true });
      return;
    }
  }
}

// ── Registration ──────────────────────────────────────────────────────────────

let registered = false;
let lastChrome: unknown;

export function registerListeners(): void {
  if (typeof chrome === "undefined") return;
  if (registered && lastChrome === chrome) return;
  registered = true;
  lastChrome = chrome;

  // Reconcile the named alarm on install/update. `onInstalled` also fires on
  // every BROWSER update (not just extension updates); recreating the alarm
  // unconditionally would keep resetting its countdown. Only (re)arm when no
  // alarm exists yet, or when its cadence doesn't match the shipped
  // SCAN_CHECK_PERIOD_MINUTES (e.g. an older release's three-day alarm).
  // Chrome hides noticed tab URLs from the extension, so its tabs are tracked
  // by id. Ids are unique within a browser session, so a closed tab's id just
  // stops resolving; they are reused across sessions, so every remembered id
  // is forgotten at startup. No tab events are watched: they would wake the
  // worker on all browsing.
  chrome.runtime.onStartup.addListener(() => {
    void withAccountStateMutation(() => setState({ syncTabIds: {}, syncTabId: null, connectorsTab: null }))
      .catch(() => undefined);
  });

  chrome.runtime.onInstalled.addListener(() => {
    void (async () => {
      await recoverObsoleteHistory();
      await releaseLegacySessionFailures();
      await scheduleLegacyPassingFailures();
      const existing = await chrome.alarms.get(SCAN_ALARM);
      if (existing && existing.periodInMinutes === SCAN_CHECK_PERIOD_MINUTES) return;
      // Check soon: a network that is already overdue catches up now instead of
      // waiting another period; one that is not due is left alone by scanDue.
      chrome.alarms.create(SCAN_ALARM, { when: Date.now() + 60_000, periodInMinutes: SCAN_CHECK_PERIOD_MINUTES });
    })();
  });

  chrome.action.onClicked.addListener(() => {
    void openConnectionPage().catch(() => undefined);
  });

  chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
    const origin = accountOriginForSender(senderOrigin(sender));
    if (!origin) return;
    const tabId = (sender as { tab?: { id?: number } }).tab?.id;
    void handleExternal(
      message as ExternalMessage,
      origin,
      sendResponse,
      typeof tabId === "number" ? tabId : undefined,
      senderPath(sender as { url?: string }),
    );
    return true;
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    void handleInternal(message as InternalMessage, sendResponse);
    return true;
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SCAN_TICK_ALARM) {
      void (async () => {
        const { scanInProgress, scanStartedAt, scanSource, scanAccountId, account } = await getState();
        if (!scanInProgress) {
          if (!isOffline()) clearScanTick();
          await drainScanQueue();
          return;
        }
        if (isScanStale(scanStartedAt, Date.now())) {
          if (!scanSource) return;
          const ownerKey = normalizeAccountKey(scanAccountId) ?? accountKey(account);
          try {
            await clearCurrentScan(scanSource, ownerKey);
          } catch (error) {
            if (error instanceof ScanSupersededError) return;
            throw error;
          }
          clearScanTick();
          await drainScanQueue();
          return;
        }
        await continueScanPlan();
      })();
      return;
    }
    if (alarm.name === HISTORY_TICK_ALARM) {
      void driveLinkedInHistory();
      return;
    }
    if (alarm.name === SCAN_FAILURE_REPORT_ALARM) return;
    if (alarm.name === HANDOFF_RETRY_ALARM || alarm.name === SCAN_ALARM) {
      void getState().then(async ({ noticedOrigin }) => {
        if (noticedOrigin) await openPendingHandoffs(noticedOrigin);
      });
    }
    if (alarm.name !== SCAN_ALARM) return;
    void autoScanGrantedSources().then(() => driveLinkedInHistory({ mayStart: true }));
  });

  // Signing in to a network after pairing starts its sync, as the connection
  // page promises. A network that never synced for this account starts directly:
  // the routine three-day schedule covers rescans, not a first sync another
  // source's scan just stamped. Its daily cooldown, failure and pending guards
  // still apply. Later session-cookie refreshes go through the throttled path,
  // so they cannot loop scans.
  chrome.cookies.onChanged.addListener(({ removed, cookie }) => {
    if (removed) return;
    void (async () => {
      const state = await getState();
      if (!state.account) return;
      const domain = cookie.domain.replace(/^\./, "");
      if (/^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/.test(cookie.name)) {
        // Chrome reports noticed.so session cookies only (the host the manifest
        // still lists), never asknoticed.com's: signed-in pages announce those
        // with sessionAvailable. A noticed.so session is enough, because the
        // asknoticed.com sync page carries it over with the domain handoff.
        if (/(^|\.)noticed\.so$/.test(domain) && isAccountOrigin(state.noticedOrigin)) {
          if (state.handoffBlockedAt != null) {
            await withAccountStateMutation(() => setState({ handoffBlockedAt: null }));
          }
          await handoffReconcile;
          await openPendingHandoffs(state.noticedOrigin);
        }
        return;
      }
      const sources = Object.entries(recipesOf(state))
        .filter(([, recipe]) => {
          const host = new URL(recipe.targetOrigin).hostname;
          return recipe.ownerAccountSource?.sessionCookie === cookie.name
            && (host === domain || host.endsWith(`.${domain}`));
        })
        .map(([source]) => source);
      if (sources.length === 0) return;
      const firstSync = sources.filter((source) => {
        const aliases = sourceAliases(source);
        // lastScanBySource resets when the paired account changes; attempts don't.
        // scanDue still applies the daily minimum after any attempt, so repeated
        // session-cookie refreshes cannot restart a sync that keeps ending unconfirmed.
        return !state.lastScanBySource?.[source] && scanDue(state, source)
          && !aliases.some((alias) => state.scanFailures?.[alias] || state.syncRecovery?.[alias] || state.pendingScans?.[alias]);
      });
      if (firstSync.length === 0) {
        await autoScanGrantedSources();
        return;
      }
      if (!(await grantedSources(recipesOf(state))).some((source) => firstSync.includes(source))) return;
      const admission = await initializeScanPlan(firstSync, { queueIfBusy: true });
      if (admission.ok && admission.status === "started") await continueScanPlan();
    })();
  });

  // Grant → scan. When the user grants withheld access (from the toolbar
  // button), nothing else would sync until the next scheduled check. The service
  // worker is the durable context: scan the newly-granted source(s) here so a
  // grant always completes a sync. A grant during another source's scan (X
  // granted while LinkedIn scans) is queued behind it: initializeScanPlan with
  // queueIfBusy never replaces an in-progress checkpoint.
  chrome.permissions.onAdded.addListener((perms) => {
    const added = perms?.origins ?? [];
    if (added.length === 0) return;
    void (async () => {
      const state = await getState();
      const recipes = recipesOf(state);
      const granted = await grantedSources(recipes);
      const targets = Object.entries(recipes)
        .filter(([source, r]) => granted.includes(source) && requiredOrigins(r).some((origin) => added.some((o) => grantCovers(o, origin))))
        .map(([src]) => src);
      // The persisted queue survives worker teardown between sources.
      const admission = await initializeScanPlan(targets, { queueIfBusy: true });
      if (admission.ok && admission.status === "started") await continueScanPlan();
    })();
  });

  void (async () => {
    const {
      scanInProgress,
      scanStartedAt,
      scanSource,
      scanAccountId,
      account,
      scanQueue,
      linkedinHistory,
    } = await getState();
    if (linkedinHistory?.session) chrome.alarms.create(HISTORY_TICK_ALARM, { periodInMinutes: SCAN_TICK_PERIOD_MINUTES });
    if (!scanInProgress) {
      if ((scanQueue?.length ?? 0) > 0) await drainScanQueue();
    } else if (isScanStale(scanStartedAt, Date.now())) {
      if (!scanSource) return;
      const ownerKey = normalizeAccountKey(scanAccountId) ?? accountKey(account);
      try {
        await clearCurrentScan(scanSource, ownerKey);
      } catch (error) {
        if (error instanceof ScanSupersededError) return;
        throw error;
      }
      clearScanTick();
      await drainScanQueue();
    } else {
      armScanTick();
    }
  })();

  // An update from 1.5.x stored noticed.so; sync tabs open on asknoticed.com.
  // Independent of scan recovery above, which can return early. A failure here
  // is retried by the next pair or the next service-worker start.
  void (async () => {
    await migrateAccountOrigin();
    const { noticedOrigin } = await getState();
    if (noticedOrigin) await openPendingHandoffs(noticedOrigin);
  })().catch(() => undefined);
}

/** Test-only: force re-registration against the current `chrome` mock. */
export function registerListenersForTest(): void {
  registered = false;
  lastChrome = undefined;
  registerListeners();
}

// Auto-register at module load (the service worker entrypoint).
registerListeners();
