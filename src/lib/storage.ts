import type { XHistoryConfig, XHistoryCheckpoint, XHistoryBaseline } from "./x-message-history";
import type { ScanConnection, ScanMessage } from "./recipe";
import type { XProfile, XUserFieldMap } from "./x-profile";
import type { HistoryConfig, KnownConnections, LinkedInHistoryOutbox, LinkedInHistoryState } from "./linkedin-history";
import type { AnyMessageFieldMap, MessageEventsConfig, TweetEdgesFieldMap } from "./message-extract";

/** A "messages" pass appended after the connection pass(es). Metadata only. */
export type MessagesTarget = {
  xHistory?: XHistoryConfig;
  /** Supports `{self}` (owner id) + `{cursor}`/`{start}`/`{count}`. */
  listPathTemplate: string;
  pageSize: number;
  /** Path to the next-page cursor token. Absent → numeric offset pagination. */
  cursorPath?: string;
  /** Owner id from a cookie (X `twid` → `u=<id>`): read it, extract via pattern (group 1). */
  selfIdCookie?: { name: string; pattern: string };
  /** Or pre-fetch to learn the owner's own id; `extract` (regex group 1) trims a urn → bare id. */
  selfIdSource?: { listPathTemplate: string; idPath: string; extract?: string };
  /** Or the owner id is in the list response itself, at this path. */
  selfIdPath?: string;
  messageFieldMap: AnyMessageFieldMap;
  /** Drop conversations that are only un-replied first message(s) (X). */
  excludeUnreplied?: boolean;
  /**
   * NT-99 follow-up — optional bounded per-conversation message-events probe
   * (LinkedIn). When present, after the summary pass the extension probes the
   * most-recent conversations for a two-way `had_reply` flag. Absent on legacy
   * recipes / sources without it (loose by design — old recipes still parse).
   */
  messageEvents?: MessageEventsConfig;
  /** NT-405 — read older conversations, a few a day. Only for people noticed chooses. */
  history?: HistoryConfig;
};

/** Recipe shape the orchestrator needs. Site specifics live here, never in code. */
export type ScanRecipe = {
  /** Required source-owner observation when present, checked throughout the scan. */
  ownerAccountSource?: { listPathTemplate: string; idPath: string; usernamePath: string; sessionCookie?: string };
  /** Source discriminator + payload routing key (e.g. "linkedin_extension" | "x"). */
  source?: string;
  /** Human label for the popup (e.g. "LinkedIn", "X"). */
  networkLabel?: string;
  /** First-party endpoint the handoff POSTs this source's payload to. */
  ingestPath?: string;
  targetOrigin: string;
  listPathTemplate: string;
  paginationParams: { pageSize: number };
  /** Cursor-pagination path for the connection list (X). Absent → numeric offset. */
  cursorPath?: string;
  pacing: { maxPagesPerSession: number; minDelayMs: number; maxDelayMs: number };
  csrfRule: { header: string; cookie: string };
  /** Extra static headers merged onto every request (e.g. X's public bearer). */
  staticHeaders?: Record<string, string>;
  fieldMap: {
    elementsPath: string;
    firstName: string;
    lastName: string;
    profileUrl: string;
    headline: string;
    connectedOn?: string;
    pictureRootUrl?: string;
    pictureArtifactsPath?: string;
    /** A stable external id (X rest_id) when profileUrl is a handle. */
    externalId?: string;
    /** LinkedIn photo frame path (`profilePicture.frameType`). */
    frameType?: string;
  };
  /** X: paths to each user's public profile fields, read from the follow lists. */
  xUserFieldMap?: XUserFieldMap;
  /** Two+ lists to scan and INTERSECT into connections (X mutual follows). When
   *  present, these REPLACE the single top-level list. */
  connectionLists?: Array<{ listPathTemplate: string; cursorPath?: string }>;
  intersectConnections?: boolean;
  /** Optional second "messages" pass (1:1 DM metadata). */
  messages?: MessagesTarget;
  /**
   * Optional owner-profile pass (NT-63, LinkedIn): resolve the owner's own id,
   * then GET each endpoint and pass its raw JSON through as `ownerProfile`. The
   * server maps the raw JSON — the extension stays source-agnostic. Best-effort.
   */
  ownerProfile?: {
    selfIdSource: { listPathTemplate: string; idPath: string; extract?: string };
    endpoints: Array<{ key: string; pathTemplate: string }>;
  };
  /**
   * Optional owner-tweets pass (NT-63, X): scan the owner's recent tweets into
   * mention/reply EDGE rows (metadata only, never the text). Best-effort.
   */
  tweets?: {
    /** Supports `{self}` (owner id) + `{cursor}`/`{start}`/`{count}`. */
    listPathTemplate: string;
    pageSize: number;
    /** Path to a next-page cursor token; absent → derive max_id from the page. */
    cursorPath?: string;
    /** Owner id from a cookie (X `twid` → `u=<id>`): read it, extract via pattern. */
    selfIdCookie?: { name: string; pattern: string };
    /** Per-session page cap for this pass (falls back to the scan-wide cap). */
    maxPagesPerSession?: number;
    tweetFieldMap: TweetEdgesFieldMap;
  };
  /** Source values to hide from the sync history (recipe-driven, set at pair time). */
  excludeSources?: string[];
};

export type Account = {
  /** Stable noticed user id. Optional only for mixed-version server rollout. */
  id?: string;
  email?: string | null;
  displayName?: string;
  [key: string]: unknown;
};

export type Needs = "network-signin" | "noticed-signin" | null;

/** A finished, source-shaped scan awaiting the first-party POST. The payload is
 *  the EXACT body for `ingestPath`; the broker just posts it (no per-source logic). */
export type PendingScan = {
  /** Correlates acknowledgements to this exact upload. */
  id?: string;
  source: string;
  ingestPath: string;
  payload: Record<string, unknown>;
  count: number;
  /** Identity key of the noticed account that produced this payload. */
  accountKey?: string | null;
  /** NT-405 — how the connections list was read, applied once noticed confirms. */
  connectionsRead?: { ownerId: string; full: boolean; pages: number };
  /** NT-405 — how much of the history outbox this upload carries. */
  historySent?: { ownerId: string; messages: number; lastSessionAt: number };
};

export type SyncRecovery = {
  rescans: number;
  uploads: number;
  status: "retrying" | "needs_attention";
  retryAt?: number;
};

/** Why a scan ended without an upload; sent to noticed with the report. */
export type ScanFailureReason =
  | "account_changed"
  | "account_unavailable"
  | "account_unproven"
  | "network_signin"
  | "scan_timeout"
  | "history_failed";

export type FailedScanReport = {
  id: string;
  accountId: string;
  origin: string;
  source: "linkedin_extension" | "x_extension";
  startedAt: number;
  failedAt: number;
  reason?: ScanFailureReason;
};

export type State = {
  syncRecovery?: Record<string, SyncRecovery> | null;
  /** Back-compat single recipe (the LinkedIn one). New code reads `recipes`. */
  recipe: ScanRecipe | null;
  /** Per-source recipes, keyed by `recipe.source` (NT-45 multi-network). */
  recipes?: Record<string, ScanRecipe> | null;
  account: Account | null;
  noticedOrigin: string | null;
  /** Per-source finished scans awaiting handoff, keyed by source. */
  pendingScans?: Record<string, PendingScan> | null;
  /** Per-source last confirmed sync, keyed by source. */
  lastScanBySource?: Record<string, { at: number; count: number }> | null;
  lastScanAt: number | null;
  lastScanCount: number | null;
  /** When the most recent automatic scan hit the network — drives the once-per-period throttle. */
  lastScanStartedAt: number | null;
  /** Provider scan attempts survive worker restarts and noticed re-pairing. */
  lastScanAttemptBySource?: Record<string, number> | null;
  /**
   * NT-99 follow-up — per-conversation had_reply verdict cache, keyed by
   * conversation urn: `{ at: lastActivityAt(ms) when probed, had_reply }`. Makes
   * the message-events probe DELTA-ONLY: a conversation whose lastActivityAt is
   * unchanged reuses its cached verdict with NO fetch (a re-scan of a quiet inbox
   * probes ~0 conversations); new activity (at > cached.at) re-probes. Also
   * correctness-bearing: without it a previously-false (one-way) conversation
   * skipped on the next scan would lose its flag and regress to the server's
   * legacy log-everything path. Pruned each pass to conversations still in the
   * summary list, so it stays bounded by the list size.
   */
  hadReplyByConversation?: Record<
    string,
    { at: number; had_reply: boolean; direction?: "sent" | "received"; sentAt?: string }
  > | null;
  /**
   * The last complete X DM walk (metadata only) and its per-conversation marks,
   * bound to the noticed account that produced it. The next X sync reads only
   * pages newer than the marks and still uploads the full history.
   */
  xHistoryBaseline?: (XHistoryBaseline & { accountKey: string }) | null;
  /** NT-405 — how far back the older LinkedIn conversations have been read. */
  linkedinHistory?: LinkedInHistoryState | null;
  linkedinHistoryOutbox?: LinkedInHistoryOutbox | null;
  linkedinConnections?: KnownConnections | null;
  needs: Needs;
  testMode?: boolean;
  // ── Checkpoint-and-resume scan state (MV3 resilience) ─────────────────────
  /** A scan is mid-flight (set at scanNow, cleared on finalize/abort). */
  scanInProgress?: boolean;
  /** The source of the single in-flight scan. */
  scanSource?: string | null;
  /** Sources still owed by the current user-triggered or automatic scan plan. */
  scanQueue?: string[] | null;
  /** noticed account that owns the current in-flight scan. */
  scanAccountId?: string | null;
  /** Index into the source's phase plan (connection list(s) then messages). */
  scanPhaseIndex?: number | null;
  /** The cursor of the next page to fetch (resume point) — a numeric offset, or
   *  an opaque token string for cursor-paginated sources (X). */
  scanCursor?: number | string | null;
  /** Items accumulated so far for the CURRENT phase. */
  scanItems?: unknown[] | null;
  /** Completed-phase outputs: one ScanConnection[] per connection list + messages. */
  scanPhaseResults?: { connLists: ScanConnection[][]; messages: ScanMessage[]; connectionsRead?: { full: boolean; pages: number }; messageHistory?: { version: 1; complete: true }; xProfiles?: XProfile[] } | null;
  /** The owner's own id resolved for the messages pass (direction). */
  scanSelfId?: string | null;
  scanSourceSessionHash?: string | null;
  scanOwnerAccount?: { memberId: string; username: string } | null;
  /** When the current scan began — drives the stale-zombie guard. */
  scanStartedAt?: number | null;
  /**
   * A scan failed in a way a stale recipe could explain (NT-379). The extension
   * no longer fetches recipes itself, so the next signed-in noticed page that
   * relays re-pairs it; `pair` clears the flag.
   */
  needsRecipe?: boolean | null;
  /** How the network last answered the running scan; absent until it does. */
  scanAnswer?: "ok" | "error" | "refused" | null;
  /** Networks whose last failed scan never got an answer (retry cadence). */
  unreachedSources?: Record<string, boolean> | null;
  /** Actionable failures and metadata-only checkpoints, scoped to this account. */
  scanFailures?: Record<string, {
    message: string;
    /** Absent on failures recorded before 1.3.5. */
    reason?: ScanFailureReason;
    /** When the scheduled check tries again by itself; null when only the user
     * can retry. Absent on failures recorded before 1.8.1. */
    retryAt?: number | null;
    checkpoint?: XHistoryCheckpoint;
    resume?: {
      accountId: string;
      recipe: ScanRecipe;
      phaseIndex: number;
      phaseResults: NonNullable<State["scanPhaseResults"]>;
    };
  }> | null;
  failedScanReports?: Record<string, FailedScanReport>;
  scanRetryCount?: number | null;
  scanRetryAt?: number | null;
  /**
   * The id of the background handoff tab opened at finalize (the /x/sync page).
   * Closed on syncConfirmed so the silent background tab doesn't linger.
   */
  syncTabId?: number | null;
  /** Per-source handoff tabs. Kept alongside syncTabId for older installs. */
  syncTabIds?: Record<string, number> | null;
  /**
   * When a hidden sync tab reported that it could not upload (signed out or
   * another account). No sync tab reopens until a signed-in page or a pair says
   * a session exists, or HANDOFF_BLOCK_MS passes.
   */
  handoffBlockedAt?: number | null;
  /**
   * The noticed Connectors tab, learned from the tab the extension opened and
   * from status requests the page sends. Chrome hides the URL of tabs on hosts
   * the extension has no permission for, so the toolbar tracks it by id.
   */
  connectorsTab?: { id: number; seenAt: number } | null;
};

const KEYS: (keyof State)[] = [
  "syncRecovery",
  "recipe",
  "recipes",
  "account",
  "noticedOrigin",
  "pendingScans",
  "lastScanBySource",
  "lastScanAt",
  "lastScanCount",
  "lastScanStartedAt",
  "lastScanAttemptBySource",
  "hadReplyByConversation",
  "xHistoryBaseline",
  "linkedinHistory",
  "linkedinHistoryOutbox",
  "linkedinConnections",
  "needs",
  "testMode",
  "scanInProgress",
  "scanSource",
  "scanQueue",
  "scanAccountId",
  "scanPhaseIndex",
  "scanCursor",
  "scanItems",
  "scanPhaseResults",
  "scanSelfId",
  "scanOwnerAccount",
  "scanSourceSessionHash",
  "scanStartedAt",
  "needsRecipe",
  "scanFailures",
  "scanAnswer",
  "unreachedSources",
  "failedScanReports",
  "scanRetryCount",
  "scanRetryAt",
  "syncTabId",
  "syncTabIds",
  "handoffBlockedAt",
  "connectorsTab",
];

/** Typed read of the full stored state (any unset key is simply absent). */
export async function getState(): Promise<Partial<State>> {
  const raw = await chrome.storage.local.get(KEYS as string[]);
  return raw as Partial<State>;
}

/** Typed partial write. */
export async function setState(patch: Partial<State>): Promise<void> {
  await chrome.storage.local.set(patch as Record<string, unknown>);
}
