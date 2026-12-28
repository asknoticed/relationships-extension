/**
 * Older LinkedIn conversations, a few a day (NT-405).
 *
 * A normal sync reads one page of recent conversations. For the people noticed
 * chooses, the recipe carries a `messages.history` block, and one small session
 * a day reads further back: it pages the conversations list and reads when each
 * message was sent and by which side. Never text.
 *
 * The requests are paid for by reading the connections list less often, so the
 * total stays at or below what a sync without the block sends. Any error stops
 * the session and pauses the next ones for longer each time.
 *
 * No chrome API here: the service worker injects fetching, storage and time.
 */
import {
  computeHadReplyFromEvents,
  encodeRestliValue,
  extractConversationMessageEvents,
  type MessageEventsConfig,
  type ParticipantConversationsFieldMap,
} from "./message-extract";
import { getByPath, type ScanConnection, type ScanMessage } from "./recipe";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Limits the recipe can lower but never raise. */
export const MAX_HISTORY_REQUESTS_PER_DAY = 50;
export const MAX_HISTORY_LIST_PAGES_PER_DAY = 2;
export const MIN_HISTORY_DELAY_MS = 4_000;
/** The smallest useful session: who is signed in, one list page, one conversation. */
const MIN_SESSION_REQUESTS = 3;
/** How long the next session waits after one, two and three errors in a row. A fourth turns it off. */
const PAUSE_DAYS = [1, 3, 7];
/** An interrupted session continues within this long of its last request, else it ends. */
export const HISTORY_SESSION_IDLE_MS = 60 * 60 * 1000;
/** This many conversations in a row without a usable message means the answer's shape changed. */
const MAX_UNREADABLE = 3;
/** A whole read this much smaller than the last known size was cut short. */
const SHORT_READ = 0.9;
/** Sessions kept for monitoring until an upload carries them. */
const MAX_SESSION_REPORTS = 60;

export type HistoryConfig = {
  /** First list page. `{self}` (owner id) and `{now}` (epoch ms). */
  firstPageTemplate: string;
  /** Later list pages. `{self}` and `{cursor}`. */
  nextPageTemplate: string;
  elementsPath: string;
  /** Path to the token for the next (older) page; absent at the end of the list. */
  nextCursorPath: string;
  /** Participant-relative path to the connection degree, and its first-degree value. */
  degreePath?: string;
  firstDegree?: string;
  sinceDays: number;
  maxRequestsPerDay: number;
  maxListPagesPerDay: number;
  minDelayMs: number;
  maxDelayMs: number;
  /** While history is being read, the whole connections list is read this often. */
  fullConnectionsEveryDays: number;
  /** Change this value to turn history back on after repeated errors turned it off. */
  resumeKey?: string;
};

export type HistoryTarget = {
  urn: string;
  counterpart: string;
  /** Last activity, epoch ms. */
  at: number;
  first: boolean;
};

/** Counts about one session. Never names, ids or text. */
export type HistorySessionReport = {
  startedAt: number;
  requests: number;
  listPages: number;
  conversations: number;
  /** Oldest message time reached so far. */
  oldest?: string;
  /** Short code of the error that ended it. */
  error?: string;
  /** History turned itself off after repeated errors. */
  off?: boolean;
  /** Every conversation within the limit has been read. */
  finished?: boolean;
};

export type LinkedInHistoryState = {
  version: 1;
  accountKey: string;
  ownerId: string;
  /** Token of the next list page; null before the first. */
  cursor: string | null;
  listDone: boolean;
  /** The day limit that ended the list, when it was not the end of the inbox. */
  stoppedAtDays?: number;
  finished: boolean;
  /** Oldest activity on the last list page: the next page must reach further back. */
  listOldest?: number;
  queue: HistoryTarget[];
  /** Conversations in a row that answered without one usable message. */
  unreadable?: HistoryTarget[];
  /** The open session. */
  session: { startedAt: number; budget: number; requests: number; listPages: number; conversations: number } | null;
  lastRequestAt: number | null;
  oldest?: string;
  failures: number;
  pausedUntil: number | null;
  off: boolean;
  resumeKey?: string;
};

/** What history reads and has not yet uploaded. The next sync carries it. */
export type LinkedInHistoryOutbox = {
  accountKey: string;
  /** The LinkedIn account the messages were read from. */
  ownerId: string;
  messages: ScanMessage[];
  sessions: HistorySessionReport[];
};

/** The connections noticed already has, so a sync can stop at the first known person. */
export type KnownConnections = {
  accountKey: string;
  ownerId: string;
  /** Member id → public handle. */
  members: Record<string, string>;
  fullAt: number;
  fullPages: number;
  /** Requests saved by partial reads and not yet spent on history. */
  credit: number;
};

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const path = (value: unknown): value is string => text(value) && value.startsWith("/") && !value.startsWith("//");

/**
 * The history block, or null when it is absent or malformed. A bad block only
 * turns history off; the rest of the recipe still works.
 */
export function historyConfig(value: unknown): HistoryConfig | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!path(raw.firstPageTemplate) || !path(raw.nextPageTemplate) || !raw.nextPageTemplate.includes("{cursor}")) return null;
  if (!text(raw.elementsPath) || !text(raw.nextCursorPath)) return null;
  if (!positive(raw.sinceDays) || !positive(raw.maxRequestsPerDay) || !positive(raw.maxListPagesPerDay)
    || !positive(raw.minDelayMs) || !positive(raw.maxDelayMs) || !positive(raw.fullConnectionsEveryDays)) return null;
  const minDelayMs = Math.max(MIN_HISTORY_DELAY_MS, raw.minDelayMs);
  return {
    ...(raw as unknown as HistoryConfig),
    maxRequestsPerDay: Math.min(MAX_HISTORY_REQUESTS_PER_DAY, Math.floor(raw.maxRequestsPerDay)),
    maxListPagesPerDay: Math.min(MAX_HISTORY_LIST_PAGES_PER_DAY, Math.floor(raw.maxListPagesPerDay)),
    minDelayMs,
    maxDelayMs: Math.max(minDelayMs, raw.maxDelayMs),
  };
}

export function newHistoryState(accountKey: string, ownerId: string, resumeKey?: string): LinkedInHistoryState {
  return {
    version: 1, accountKey, ownerId, cursor: null, listDone: false, finished: false, queue: [],
    session: null, lastRequestAt: null, failures: 0, pausedUntil: null, off: false,
    ...(resumeKey ? { resumeKey } : {}),
  };
}

/** Apply what a new recipe can change: turning history back on, or a longer reach. */
export function refreshHistoryState(state: LinkedInHistoryState, config: HistoryConfig): LinkedInHistoryState {
  let next = state;
  if (config.resumeKey !== next.resumeKey) {
    next = { ...next, resumeKey: config.resumeKey, off: false, failures: 0, pausedUntil: null };
  }
  if (next.stoppedAtDays !== undefined && config.sinceDays > next.stoppedAtDays) {
    next = { ...next, stoppedAtDays: undefined, listDone: false, finished: false };
  }
  return next;
}

// ── Connections: read less often, so history has requests to spend ───────────

/** The bare member id at the end of `urn:li:fsd_profile:ACoAA…`. */
function memberIdOf(connection: Pick<ScanConnection, "externalId">): string {
  return (connection.externalId ?? "").split(":").pop()!.trim();
}

/** Whether this sync may stop at the first person noticed already has. */
export function readsConnectionsFromTop(
  known: KnownConnections | null | undefined,
  config: HistoryConfig | null,
  history: LinkedInHistoryState | null | undefined,
  scan: { accountKey: string | null; ownerId: string; startedAt: number },
): known is KnownConnections {
  if (!config || !known || !scan.accountKey || !scan.ownerId) return false;
  if (known.accountKey !== scan.accountKey || known.ownerId !== scan.ownerId) return false;
  // Finished or turned off: back to the whole list on every sync.
  if (history?.accountKey === scan.accountKey) {
    const current = refreshHistoryState(history, config);
    if (current.finished || current.off) return false;
  }
  return Object.keys(known.members).length > 0
    && scan.startedAt - known.fullAt < config.fullConnectionsEveryDays * DAY_MS;
}

/** The list is newest first, so everyone after a known person is known too. */
export function hasKnownConnection(connections: ScanConnection[], known: KnownConnections): boolean {
  return connections.some((connection) => {
    const id = memberIdOf(connection);
    return id !== "" && Object.hasOwn(known.members, id);
  });
}

export function connectionMembers(connections: ScanConnection[]): Record<string, string> {
  const members: Record<string, string> = {};
  for (const connection of connections) {
    const id = memberIdOf(connection);
    if (id) members[id] = connection.profileUrl;
  }
  return members;
}

/** The handles a partial upload would otherwise lack: noticed links a message by member id through them. */
export function counterpartHandles(
  messages: ScanMessage[], members: Record<string, string>,
): Record<string, string> {
  const handles: Record<string, string> = {};
  for (const message of messages) {
    const id = message.counterpartProfileUrl.split(/[?#]/)[0]!.replace(/\/+$/, "").split("/").pop() ?? "";
    if (id && Object.hasOwn(members, id)) handles[id] = members[id]!;
  }
  return handles;
}

/**
 * Requests a session starting now may send: what re-reading the connections
 * list every two weeks instead of every sync frees per day, never more than
 * was really saved, and never more than the daily maximum. A small network
 * frees less than a useful session needs, so it waits until it has enough.
 */
export function historyAllowance(
  known: KnownConnections, config: HistoryConfig, syncEveryMs: number, daysSinceLast: number,
): number {
  const perSync = 1 / (syncEveryMs / DAY_MS);
  const rate = known.fullPages * (perSync - 1 / config.fullConnectionsEveryDays) - perSync;
  const daily = rate >= MIN_SESSION_REQUESTS ? rate : Math.min(MIN_SESSION_REQUESTS, rate * daysSinceLast);
  const allowed = Math.floor(Math.min(daily, known.credit, config.maxRequestsPerDay));
  return allowed >= MIN_SESSION_REQUESTS ? allowed : 0;
}

/** What noticed has confirmed after an upload: a full read replaces the list, a partial one adds to it. */
export function confirmConnections(
  prior: KnownConnections | null | undefined,
  read: { accountKey: string; ownerId: string; full: boolean; pages: number },
  connections: ScanConnection[],
  confirmedAt: number,
  /** The network's size at the previous sync, when there was one. */
  expected = 0,
): KnownConnections | null {
  const { accountKey, ownerId, full, pages } = read;
  const same = prior?.accountKey === accountKey && prior.ownerId === ownerId ? prior : null;
  const members = connectionMembers(connections);
  // LinkedIn can end the list early. Such a read counts as neither whole nor a
  // reason to forget people, so the next sync that is due a whole read does it.
  if (full && connections.length < expected * SHORT_READ) {
    return same && { ...same, members: { ...same.members, ...members } };
  }
  if (full) {
    return { accountKey, ownerId, members, fullAt: confirmedAt, fullPages: pages, credit: same?.credit ?? 0 };
  }
  if (!same) return null;
  return {
    ...same,
    members: { ...same.members, ...members },
    credit: same.credit + Math.max(0, same.fullPages - pages),
  };
}

// ── A session ────────────────────────────────────────────────────────────────

/** An error that ends the session and pauses the next. `code` carries no data. */
export class HistoryError extends Error {
  constructor(readonly code: string) { super(code); }
}

function counterpartOf(
  element: unknown, fieldMap: ParticipantConversationsFieldMap, config: HistoryConfig, ownerId: string,
): { handle: string; first: boolean } | null {
  const participants = getByPath(element, fieldMap.participantsPath);
  if (!Array.isArray(participants)) return null;
  for (const participant of participants) {
    if (String(getByPath(participant, fieldMap.participantSelfIdPath) ?? "").includes(ownerId)) continue;
    const handle = String(getByPath(participant, fieldMap.participantHandlePath) ?? "");
    if (handle === "") continue;
    return {
      handle: (fieldMap.counterpartUrlPrefix ?? "") + handle,
      first: config.degreePath !== undefined && getByPath(participant, config.degreePath) === config.firstDegree,
    };
  }
  return null;
}

/** One list page → the 1:1 conversations on it within the limit, and where to go next. */
function readListPage(
  json: unknown, state: LinkedInHistoryState, config: HistoryConfig, fieldMap: ParticipantConversationsFieldMap,
  since: number, urnPath: string,
): Pick<LinkedInHistoryState, "cursor" | "listDone" | "listOldest" | "stoppedAtDays" | "queue"> {
  const elements = getByPath(json, config.elementsPath);
  if (!Array.isArray(elements)) throw new HistoryError("list_shape");
  const queued = new Set(state.queue.map((target) => target.urn));
  const queue = [...state.queue];
  let reachedLimit = false;
  let usable = 0;
  let listOldest = Infinity;
  for (const element of elements) {
    const at = Number(getByPath(element, fieldMap.lastActivityAtPath));
    const urn = getByPath(element, urnPath);
    if (!Number.isFinite(at) || at <= 0 || !text(urn)) continue;
    usable += 1;
    listOldest = Math.min(listOldest, at);
    if (at < since) { reachedLimit = true; continue; }
    if (fieldMap.groupChatPath && getByPath(element, fieldMap.groupChatPath) === true) continue; // 1:1 only
    const counterpart = counterpartOf(element, fieldMap, config, state.ownerId);
    if (!counterpart || queued.has(urn)) continue;
    queued.add(urn);
    queue.push({ urn, counterpart: counterpart.handle, at, first: counterpart.first });
  }
  // A page of conversations none of which can be read means the shape changed.
  if (elements.length > 0 && usable === 0) throw new HistoryError("list_shape");
  // An expired token can answer with the first page again.
  if (usable > 0 && state.listOldest !== undefined && listOldest >= state.listOldest) throw new HistoryError("list_loop");
  // Keep this page's own token, so a longer limit later can continue from here.
  if (reachedLimit) return { cursor: state.cursor, listDone: true, stoppedAtDays: config.sinceDays, queue };
  const next = getByPath(json, config.nextCursorPath);
  if (elements.length === 0 || !text(next)) return { cursor: state.cursor, listDone: true, queue };
  return { cursor: next, listDone: false, listOldest, queue };
}

export type HistorySessionDeps = {
  config: HistoryConfig;
  events: MessageEventsConfig;
  fieldMap: ParticipantConversationsFieldMap;
  state: LinkedInHistoryState;
  /** GET a target-relative path as JSON. Throws HistoryError on any failure. */
  fetchJson: (path: string) => Promise<unknown>;
  /** Throws when the session must stop without counting as an error. */
  assertAllowed: () => Promise<void>;
  /** Persist progress, with the messages the last request found. */
  save: (state: LinkedInHistoryState, found?: ScanMessage) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  random?: () => number;
  now: () => number;
};

/**
 * Run the open session until its requests, its list pages or the history run
 * out. Newest first and first-degree connections first: people further out are
 * read only when the day's list pages leave nobody closer. Every request is
 * counted before it is sent, and progress is saved after each one, so an
 * interrupted session never exceeds its budget and continues where it was.
 */
export async function runHistorySession(deps: HistorySessionDeps): Promise<LinkedInHistoryState> {
  const { config, events, fieldMap, save, now } = deps;
  const random = deps.random ?? Math.random;
  let state = deps.state;
  for (;;) {
    const session = state.session!;
    const listAllowed = !state.listDone && session.listPages < config.maxListPagesPerDay;
    const target = state.queue.find((candidate) => candidate.first) ?? (listAllowed ? undefined : state.queue[0]);
    if (!target && state.listDone) {
      state = { ...state, finished: true };
      await save(state);
      return state;
    }
    if ((!target && !listAllowed) || session.requests >= session.budget) return state;

    await deps.sleep(config.minDelayMs + random() * (config.maxDelayMs - config.minDelayMs));
    await deps.assertAllowed();
    state = {
      ...state,
      lastRequestAt: now(),
      session: { ...session, requests: session.requests + 1, listPages: session.listPages + (target ? 0 : 1) },
    };
    await save(state);

    const since = now() - config.sinceDays * DAY_MS;
    if (!target) {
      const template = state.cursor === null ? config.firstPageTemplate : config.nextPageTemplate;
      const json = await deps.fetchJson(template
        .replaceAll("{self}", state.ownerId)
        .replaceAll("{now}", String(now()))
        .replaceAll("{cursor}", encodeRestliValue(state.cursor ?? "")));
      state = { ...state, ...readListPage(json, state, config, fieldMap, since, events.conversationUrnPath) };
      await save(state);
      continue;
    }

    const json = await deps.fetchJson(events.urlTemplate
      .replaceAll("{conversationUrn}", encodeRestliValue(target.urn))
      .replaceAll("{self}", state.ownerId));
    if (!Array.isArray(getByPath(json, events.elementsPath))) throw new HistoryError("messages_shape");
    const hadReply = computeHadReplyFromEvents(json, events, state.ownerId);
    const queue = state.queue.filter((candidate) => candidate !== target);
    const read = extractConversationMessageEvents(json, events, state.ownerId);
    // One odd conversation is skipped. Several in a row go back to the end of
    // the queue and stop the session, so nobody is marked read by mistake.
    const unreadable = read.length === 0 ? [...(state.unreadable ?? []), target] : [];
    if (unreadable.length >= MAX_UNREADABLE) {
      state = { ...state, queue: [...queue, ...unreadable], unreadable: [] };
      await save(state);
      throw new HistoryError("messages_shape");
    }
    const messages = read.filter((message) => Date.parse(message.sentAt) >= since);
    const last = messages.at(-1);
    const oldest = messages[0]?.sentAt;
    state = {
      ...state,
      queue,
      unreadable,
      session: { ...state.session!, conversations: state.session!.conversations + 1 },
      ...(oldest && (!state.oldest || oldest < state.oldest) ? { oldest } : {}),
    };
    await save(state, last && {
      counterpartProfileUrl: target.counterpart,
      lastMessageAt: last.sentAt,
      direction: last.direction,
      ...(hadReply !== undefined ? { had_reply: hadReply } : {}),
      events: messages,
    });
  }
}

/**
 * Close the open session and describe it in counts. Only a session that ran to
 * its end clears earlier errors; an abandoned one leaves them as they were.
 */
export function closeHistorySession(
  state: LinkedInHistoryState, now: number, outcome: "completed" | "abandoned" | { error: string },
): { state: LinkedInHistoryState; report: HistorySessionReport | null } {
  const session = state.session;
  if (!session) return { state, report: null };
  const error = typeof outcome === "object" ? outcome.error : undefined;
  const failures = error ? state.failures + 1 : outcome === "completed" ? 0 : state.failures;
  const pauseDays = PAUSE_DAYS[failures - 1];
  const off = error !== undefined && pauseDays === undefined;
  const { budget: _budget, ...counts } = session;
  return {
    state: {
      ...state, session: null, failures, off,
      pausedUntil: error && pauseDays !== undefined ? now + pauseDays * DAY_MS : null,
    },
    report: {
      ...counts,
      ...(state.oldest ? { oldest: state.oldest } : {}),
      ...(error ? { error } : {}),
      ...(off ? { off } : {}),
      ...(state.finished ? { finished: true } : {}),
    },
  };
}

export function appendReport(sessions: HistorySessionReport[], report: HistorySessionReport): HistorySessionReport[] {
  return [...sessions, report].slice(-MAX_SESSION_REPORTS);
}

export type HistoryReadiness = { action: "resume" } | { action: "close" } | { action: "start"; budget: number } | null;

/** What to do with history now. The caller has checked the sync itself is clean and idle. */
export function historyReadiness(
  state: LinkedInHistoryState | null, known: KnownConnections, config: HistoryConfig, syncEveryMs: number, now: number,
): HistoryReadiness {
  if (state?.session) {
    const idle = now - (state.lastRequestAt ?? state.session.startedAt);
    return { action: idle >= 0 && idle < HISTORY_SESSION_IDLE_MS ? "resume" : "close" };
  }
  if (state && (state.off || state.finished || (state.pausedUntil ?? 0) > now)) return null;
  // A full day after the last request, not after the last start: no 24 hours
  // ever hold more than one session.
  const since = state?.lastRequestAt == null ? null : now - state.lastRequestAt;
  if (since !== null && since < DAY_MS) return null;
  const daysSinceLast = (since ?? now - known.fullAt) / DAY_MS;
  const budget = historyAllowance(known, config, syncEveryMs, daysSinceLast);
  return budget > 0 ? { action: "start", budget } : null;
}
