import { decodeChatEvent, type ChatEventMetadata } from "./x-chat-metadata";
import { toIso, type ScanMessage } from "./recipe";
import { extractXUser, type XProfile, type XUserFieldMap } from "./x-profile";

export type XHistoryConfig = {
  initialPath: string; inboxPath: string; requestsPath: string; conversationPath: string;
  legacyInitialPath: string; legacyInboxPath: string; legacyConversationPath: string;
  /** Paths into each user of a legacy page's `users` map. Absent: no profiles. */
  userFieldMap?: XUserFieldMap;
};
type Job = {
  kind: "initial" | "inbox" | "requests" | "conversation" | "legacyInitial" | "legacyInbox" | "legacyConversation";
  cursor?: Record<string, string | boolean> | string;
  conversation?: string;
  timeline?: "trusted" | "untrusted";
};
type Observation = { sequenceId?: string; legacyEventId?: string; legacy?: boolean; legacyMessageId?: string; messageId?: string; conversationId?: string; counterpart: string; time: string; direction: "sent" | "received" };
export type XHistoryCheckpoint = {
  version: 1;
  ownerId: string;
  jobs: Job[];
  messages: Record<string, Observation>;
  conversations: string[];
  excluded: string[];
  visited: string[];
  inboxStatus?: Record<string, "pending" | "inbox">;
  /** Public profiles seen in legacy `users` maps, by account id. Never the owner. */
  profiles?: Record<string, XProfile>;
  /** When this walk began (ms). Feeds the next baseline's legacy timeline mark. */
  startedAt?: number;
  /**
   * Marks from the last complete walk. Present only on an incremental walk:
   * pages at or below a mark were read then, so the walk stops there.
   */
  prior?: XHistoryMarks & { inboxStatus: Record<string, "pending" | "inbox"> };
  /** Newest ids read so far, starting from the prior marks. */
  marks?: XHistoryMarks;
};

/** High-water marks: the newest event a complete walk saw. */
type XHistoryMarks = {
  /** Current Chat: latest sequence id per conversation (`a-b`). */
  modern: Record<string, string>;
  /** Legacy DMs: latest entry id per conversation (`a-b`). */
  legacy: Record<string, string>;
  /** Legacy inbox timelines: every entry at or below this id was seen. */
  legacyTimeline?: string;
};

/**
 * What a complete walk leaves for the next sync: its metadata-only messages and
 * the marks to stop at. The next walk pages each conversation only back to its
 * mark and still returns the full history (baseline plus new), so the upload
 * stays a complete, idempotent history for noticed's ingest.
 */
export type XHistoryBaseline = XHistoryMarks & {
  version: 1;
  ownerId: string;
  completedAt: number;
  messages: Record<string, Observation>;
  inboxStatus: Record<string, "pending" | "inbox">;
};

/** A baseline older than this is ignored and the whole history is read again. */
export const X_HISTORY_FULL_REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
const X_EPOCH_MS = 1288834974657;
/** Clock-skew allowance between X's id generators and the walk's start. */
const LEGACY_TIMELINE_MARGIN_MS = 60 * 60 * 1000;

function maxId(a: string | undefined, b: string | undefined): string | undefined {
  if (!a || !/^\d+$/.test(a)) return b && /^\d+$/.test(b) ? b : undefined;
  if (!b || !/^\d+$/.test(b)) return a;
  return BigInt(a) >= BigInt(b) ? a : b;
}
/** True when `id` is a known id at or below `mark` (already read). */
function atOrBelow(id: string | undefined, mark: string | undefined): boolean {
  return !!id && !!mark && /^\d+$/.test(id) && /^\d+$/.test(mark) && BigInt(id) <= BigInt(mark);
}

/** Usable baseline for this owner, or undefined to walk everything. */
export function usableXHistoryBaseline(baseline: XHistoryBaseline | null | undefined, ownerId: string, now: number): XHistoryBaseline | undefined {
  if (!baseline || baseline.version !== 1 || baseline.ownerId !== ownerId) return undefined;
  if (!(now - baseline.completedAt < X_HISTORY_FULL_REFRESH_MS) || baseline.completedAt > now) return undefined;
  if (!baseline.messages || !baseline.modern || !baseline.legacy) return undefined;
  if (!Object.values(baseline.messages).every((m) => m.messageId && m.conversationId)) return undefined;
  return baseline;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("x_history_invalid_response");
  return value as Record<string, unknown>;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("x_history_invalid_response");
  return value;
}
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function counterpart(id: string, owner: string): string | null {
  const ids = id.split(/[:-]/);
  if (ids.length !== 2 || ids.some((i) => !/^\d+$/.test(i)) || !ids.includes(owner) || ids[0] === ids[1]) return null;
  return ids.find((i) => i !== owner) ?? null;
}
const settings = { inbox_conversation_limit: 100, inbox_conversation_event_limit: 5, conversation_event_limit: 200 };
function withQuery(path: string, name: string, value: string): string {
  const url = new URL(path, "https://recipe.invalid");
  url.searchParams.set(name, value);
  return /^[a-z][a-z0-9+.-]*:|^\/\//i.test(path)
    ? url.href : `${url.pathname}${url.search}${url.hash}`;
}
function requestPath(job: Job, config: XHistoryConfig): string {
  let path: string;
  let variables: Record<string, unknown>;
  switch (job.kind) {
    case "initial": path = config.initialPath; variables = { max_local_sequence_id: "0", query_settings: settings }; break;
    case "inbox": path = config.inboxPath; variables = { continue_cursor: job.cursor, query_settings: settings }; break;
    case "requests": path = config.requestsPath; variables = { cursor: job.cursor ?? { descending: true }, query_settings: settings }; break;
    case "conversation": path = config.conversationPath; variables = { conversation_id: job.conversation, min_local_sequence_id: job.cursor, min_conversation_key_version: "0", query_settings: settings }; break;
    case "legacyInitial": return config.legacyInitialPath;
    case "legacyInbox": return withQuery(config.legacyInboxPath.replace("{timeline}", job.timeline!), "max_id", String(job.cursor));
    case "legacyConversation": {
      const path = config.legacyConversationPath.replace("{conversation}", encodeURIComponent(job.conversation!));
      return job.cursor ? withQuery(path, "max_id", String(job.cursor)) : path;
    }
  }
  return withQuery(path, "variables", JSON.stringify(variables));
}
function nextInboxCursor(raw: unknown, requests = false): Record<string, string | boolean> | null {
  const cursor = object(raw);
  const prefix = requests ? "XChatGetMessageRequestsPage" : "XChatGetInboxPage";
  if (cursor.__typename === prefix + "EndCursor" && (!requests || cursor.pull_finished === true)) return null;
  if (cursor.__typename !== prefix + "ContinueCursor" || !text(cursor.cursor_id)) throw new Error("x_history_unknown_cursor");
  if (requests) {
    if (typeof cursor.descending !== "boolean") throw new Error("x_history_unknown_cursor");
    return { cursor_id: text(cursor.cursor_id), descending: cursor.descending };
  }
  if (!text(cursor.graph_snapshot_id)) throw new Error("x_history_unknown_cursor");
  return { cursor_id: text(cursor.cursor_id), graph_snapshot_id: text(cursor.graph_snapshot_id) };
}

/**
 * Walk both current Chat and legacy DM history. A bounded invocation checkpoints
 * after each page and yields with complete=false; the service worker resumes it
 * on its next tick. A page cap, malformed page, HTTP error or repeated cursor can
 * never produce a completed import. Only metadata enters the checkpoint.
 */
export async function scanXMessageHistory(opts: {
  config: XHistoryConfig; ownerId: string; maxPages: number;
  fetchJson: (path: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>; jitter: () => number;
  checkpoint?: XHistoryCheckpoint;
  /** The last complete walk's result; with it only newer pages are read. */
  baseline?: XHistoryBaseline;
  now?: () => number;
  onPage?: (checkpoint: XHistoryCheckpoint) => Promise<void>;
}): Promise<{ complete: boolean; messages: ScanMessage[]; profiles: XProfile[]; baseline?: XHistoryBaseline }> {
  const now = opts.now ?? Date.now;
  if (!/^\d+$/.test(opts.ownerId)) throw new Error("x_history_owner_required");
  if (opts.checkpoint && (opts.checkpoint.version !== 1 || opts.checkpoint.ownerId !== opts.ownerId)) throw new Error("x_history_account_changed");
  // Old checkpoints already collapsed same-time messages; rescan instead of
  // claiming complete provider history from lossy timestamp-only observations.
  const reusable = opts.checkpoint && (opts.checkpoint.inboxStatus || !opts.checkpoint.visited.length) && Object.values(opts.checkpoint.messages).every((m) => m.messageId && m.conversationId);
  const baseline = reusable ? undefined : usableXHistoryBaseline(opts.baseline, opts.ownerId, now());
  const state: XHistoryCheckpoint = reusable ? structuredClone(opts.checkpoint!) : {
    version: 1, ownerId: opts.ownerId,
    jobs: [{ kind: "initial" }, { kind: "requests" }, { kind: "legacyInitial" }],
    messages: baseline ? structuredClone(baseline.messages) : {},
    conversations: [], excluded: [], visited: [], inboxStatus: {}, startedAt: now(),
    ...(baseline ? { prior: {
      modern: baseline.modern, legacy: baseline.legacy, inboxStatus: baseline.inboxStatus,
      ...(baseline.legacyTimeline ? { legacyTimeline: baseline.legacyTimeline } : {}),
    } } : {}),
    marks: { modern: { ...baseline?.modern }, legacy: { ...baseline?.legacy } },
  };
  const prior = state.prior;
  const marks = state.marks ??= { modern: {}, legacy: {} };
  const conversationKey = (id: string) => id.replace(":", "-");
  const inboxStatus = state.inboxStatus ??= {};
  const profiles = state.profiles ??= {};
  // Legacy pages carry each participant's public profile in a `users` map.
  const collectUsers = (raw: unknown, counterparts: Set<string>) => {
    const map = opts.config.userFieldMap;
    if (!map || !raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const user of Object.values(raw as Record<string, unknown>)) {
      const profile = extractXUser(user, map);
      if (!profile || !counterparts.has(profile.accountId)) continue;
      if (!profiles[profile.accountId] && Object.keys(profiles).length >= 10_000) continue;
      profiles[profile.accountId] = { ...profiles[profile.accountId], ...profile };
    }
  };
  const add = (id: string, sender: string, time: string, messageId: string, sequenceId?: string, legacyEventId?: string) => {
    const other = counterpart(id, opts.ownerId);
    if (!other || state.excluded.includes(other)) return;
    if (sender !== opts.ownerId && sender !== other) throw new Error("x_history_invalid_sender");
    const direction = sender === opts.ownerId ? "sent" : "received";
    if (!messageId || messageId.length > 128) throw new Error("x_history_missing_message_id");
    const conversationId = id.replace(":", "-");
    if (sequenceId) marks.modern[conversationId] = maxId(marks.modern[conversationId], sequenceId)!;
    if (legacyEventId && /^\d+$/.test(legacyEventId)) marks.legacy[conversationId] = maxId(marks.legacy[conversationId], legacyEventId)!;
    const key = JSON.stringify([conversationId, messageId]);
    const existing = state.messages[key];
    if (!existing || (sequenceId && (!existing.sequenceId || existing.time.endsWith(".000Z")))) {
      state.messages[key] = { counterpart: other, time, direction, messageId, conversationId, sequenceId, legacyEventId, legacy: !sequenceId };
    }
    if (Object.keys(state.messages).length > 10_000) throw new Error("x_history_message_limit");
  };
  const events = (raw: unknown, id: string): ChatEventMetadata[] => array(raw).map((value) => {
    if (typeof value !== "string") throw new Error("x_history_invalid_event");
    const event = decodeChatEvent(value);
    if (event.conversationId !== id) throw new Error("x_history_conversation_mismatch");
    if (event.kind === 1) add(id, event.senderId, event.occurredAt, event.messageId, event.sequenceId);
    return event;
  });
  const minimum = (entries: ChatEventMetadata[]): string => {
    if (!entries.length) throw new Error("x_history_missing_cursor");
    return entries.reduce((min, e) => BigInt(e.sequenceId) < BigInt(min) ? e.sequenceId : min, entries[0]!.sequenceId);
  };
  const enqueueConversation = (id: string, entries: ChatEventMetadata[], more: boolean) => {
    if (!more || !counterpart(id, opts.ownerId) || state.conversations.includes(id)) return;
    // Incremental: the summary's oldest message already reaches the mark, so
    // nothing between them is unread.
    const messages = entries.filter((e) => e.kind === 1);
    if (messages.length && atOrBelow(minimum(messages), prior?.modern[conversationKey(id)])) return;
    state.conversations.push(id);
    state.jobs.push({ kind: "conversation", conversation: id, cursor: entries.length ? minimum(entries) : "9223372036854775807" });
  };
  const legacyEntries = (page: Record<string, unknown>, timeline?: Job["timeline"]) => {
    // Only 1:1 counterparts on this page; group participants are never kept.
    const pageCounterparts = new Set<string>();
    for (const raw of Array.isArray(page.entries) ? page.entries : []) {
      const id = text((raw as { message?: { conversation_id?: unknown } } | null)?.message?.conversation_id);
      const other = counterpart(id, opts.ownerId);
      if (other) pageCounterparts.add(other);
    }
    for (const id of Object.keys(page.conversations && typeof page.conversations === "object" ? page.conversations : {})) {
      const other = counterpart(id, opts.ownerId);
      if (other) pageCounterparts.add(other);
    }
    collectUsers(page.users, pageCounterparts);
    for (const raw of array(page.entries ?? [])) {
      const entry = object(raw);
      if (!entry.message) continue;
      const message = object(entry.message), data = object(message.message_data);
      const id = text(message.conversation_id);
      const other = counterpart(id, opts.ownerId);
      if (!other) continue;
      if (timeline) inboxStatus[other] ??= timeline === "untrusted" ? "pending" : "inbox";
      const time = toIso(data.time);
      if (!time) throw new Error("x_history_invalid_time");
      add(id, text(data.sender_id), time, text(data.id) || text(message.id), undefined, text(message.id));
    }
    const conversations = object(page.conversations ?? {});
    for (const [id, raw] of Object.entries(conversations)) {
      const other = counterpart(id, opts.ownerId);
      const conversation = object(raw);
      if (!other || state.excluded.includes(other) || conversation.type !== "ONE_TO_ONE") continue;
      if (timeline) inboxStatus[other] ??= timeline === "untrusted" ? "pending" : "inbox";
      if (state.conversations.includes(id)) continue;
      const newest = maxId(text(conversation.max_entry_id), text(conversation.sort_event_id));
      if (atOrBelow(newest, prior?.legacy[conversationKey(id)])) continue;
      state.conversations.push(id);
      state.jobs.push({ kind: "legacyConversation", conversation: id });
    }
  };
  const legacyCursor = (page: Record<string, unknown>): string | null => {
    if (page.status === "AT_END") return null;
    if (page.status !== "HAS_MORE" || !/^\d+$/.test(text(page.min_entry_id))) throw new Error("x_history_unknown_cursor");
    return text(page.min_entry_id);
  };

  for (let pageNumber = 0; pageNumber < opts.maxPages && state.jobs.length; pageNumber++) {
    const job = state.jobs.shift()!;
    const path = requestPath(job, opts.config);
    if (state.visited.includes(path)) throw new Error("x_history_repeated_cursor");
    if (state.visited.length >= 5_000) throw new Error("x_history_page_limit");
    const raw = object(await opts.fetchJson(path));
    if (raw.errors !== undefined) throw new Error("x_history_api_error");
    switch (job.kind) {
      case "initial": case "inbox": {
        const data = object(object(raw.data)[job.kind === "initial" ? "get_initial_chat_page" : "get_inbox_page"]);
        for (const rawItem of array(data.items)) {
          const item = object(rawItem), id = text(object(item.conversation_detail).conversation_id);
          const other = counterpart(id, opts.ownerId);
          if (!other) continue;
          if (item.is_deleted_by_viewer === true) { state.excluded.push(other); continue; }
          inboxStatus[other] ??= "inbox";
          const entries = events(item.latest_message_events, id);
          // Key-change records may be the only events in an otherwise empty
          // summary. Their sequence still gives us a history cursor.
          entries.push(...events(item.latest_conversation_key_change_events ?? [], id));
          if (typeof item.has_more !== "boolean") throw new Error("x_history_missing_completion");
          enqueueConversation(id, entries, item.has_more);
        }
        const cursor = nextInboxCursor(data.inboxCursor);
        if (cursor) state.jobs.unshift({ kind: "inbox", cursor });
        break;
      }
      case "requests": {
        const data = object(object(raw.data).get_message_requests_page);
        for (const rawItem of array(data.message_request_items)) {
          const item = object(rawItem), id = text(item.conversation_id);
          const other = counterpart(id, opts.ownerId);
          if (!other) continue;
          inboxStatus[other] = "pending";
          const entries = events(item.latest_message_events ?? (item.encoded_message_create_event ? [item.encoded_message_create_event] : []), id);
          enqueueConversation(id, entries, true);
        }
        const cursor = nextInboxCursor(data.cursor, true);
        if (cursor) state.jobs.unshift({ kind: "requests", cursor });
        break;
      }
      case "conversation": {
        const data = object(object(raw.data).get_conversation_page);
        const entries = events(data.encoded_message_events, job.conversation!);
        if (typeof data.has_more !== "boolean") throw new Error("x_history_missing_completion");
        if (data.has_more) {
          const cursor = minimum(entries);
          if (BigInt(cursor) >= BigInt(String(job.cursor))) throw new Error("x_history_repeated_cursor");
          if (!atOrBelow(cursor, prior?.modern[conversationKey(job.conversation!)])) state.jobs.unshift({ ...job, cursor });
        }
        break;
      }
      case "legacyInitial": {
        const data = object(raw.inbox_initial_state);
        legacyEntries(data);
        const timelines = object(data.inbox_timelines);
        for (const timeline of ["trusted", "untrusted"] as const) {
          const cursor = legacyCursor(object(timelines[timeline]));
          if (cursor && !atOrBelow(cursor, prior?.legacyTimeline)) state.jobs.unshift({ kind: "legacyInbox", timeline, cursor });
        }
        break;
      }
      case "legacyInbox": case "legacyConversation": {
        const data = object(raw[job.kind === "legacyInbox" ? "inbox_timeline" : "conversation_timeline"]);
        legacyEntries(data, job.timeline);
        const cursor = legacyCursor(data);
        if (cursor) {
          if (job.cursor && BigInt(cursor) >= BigInt(String(job.cursor))) throw new Error("x_history_repeated_cursor");
          const mark = job.kind === "legacyInbox" ? prior?.legacyTimeline : prior?.legacy[conversationKey(job.conversation!)];
          if (!atOrBelow(cursor, mark)) state.jobs.unshift({ ...job, cursor });
        }
        break;
      }
    }
    state.visited.push(path);
    await opts.onPage?.(structuredClone(state));
    if (state.jobs.length) await opts.sleep(opts.jitter());
  }
  if (state.jobs.length) return { complete: false, messages: [], profiles: [] };
  // A conversation the viewer deleted drops out of the baseline (messages and
  // marks), so if it reappears it is read from the start.
  const kept = Object.fromEntries(Object.entries(state.messages).filter(([, m]) => !state.excluded.includes(m.counterpart)));
  const keptMarks = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).filter(([id]) => {
    const other = counterpart(id, opts.ownerId);
    return other && !state.excluded.includes(other);
  }));
  const next: XHistoryBaseline = {
    version: 1, ownerId: opts.ownerId, completedAt: now(),
    messages: structuredClone(kept), modern: keptMarks(marks.modern), legacy: keptMarks(marks.legacy), inboxStatus: {},
  };
  const newestLegacy = Object.values(next.legacy).reduce<string | undefined>((a, b) => maxId(a, b), undefined);
  // Every legacy entry created before this walk began was read; entries during
  // it may not have been, so the timeline mark never passes the walk's start.
  const startedAt = state.startedAt;
  if (newestLegacy && startedAt) {
    const floor = startedAt - LEGACY_TIMELINE_MARGIN_MS - X_EPOCH_MS;
    if (floor > 0) {
      const startId = (BigInt(floor) << 22n).toString();
      next.legacyTimeline = BigInt(startId) < BigInt(newestLegacy) ? startId : newestLegacy;
    }
  }
  const observed = Object.values(state.messages).filter((m) => !state.excluded.includes(m.counterpart));
  // X Chat can expose the client message ID separately from the sequence.
  // Bridge to the legacy envelope only on shared provider identity and compatible metadata.
  const legacyById = new Map<string, Observation | null>();
  for (const m of observed) {
    if (!m.legacy || !m.messageId || !/^\d+$/.test(m.messageId)) continue;
    for (const id of new Set([m.messageId, m.legacyEventId].filter(Boolean))) {
      const key = JSON.stringify([m.conversationId, id]);
      legacyById.set(key, legacyById.has(key) ? null : m);
    }
  }
  const modernBySequence = new Map<string, Observation | null>();
  for (const m of observed) {
    if (!m.sequenceId) continue;
    const key = JSON.stringify([m.conversationId, m.sequenceId]);
    modernBySequence.set(key, modernBySequence.has(key) ? null : m);
  }
  const aliases = new Set<Observation>();
  const matches = new Map<Observation, Observation[]>();
  for (const [key, modern] of modernBySequence) {
    const legacy = legacyById.get(key);
    if (!modern || !legacy || modern.direction !== legacy.direction ||
        modern.time.slice(0, 19) !== legacy.time.slice(0, 19)) continue;
    const group = matches.get(legacy) ?? [];
    group.push(modern);
    matches.set(legacy, group);
  }
  for (const [legacy, group] of matches) {
    if (group.length !== 1) continue;
    const modern = group[0]!;
    modern.legacyMessageId = legacy.messageId;
    if (modern.time.endsWith(".000Z")) modern.time = legacy.time;
    aliases.add(legacy);
  }
  const observations = observed.filter((m) => !aliases.has(m));
  const directions = new Map<string, Set<string>>();
  for (const m of observations) {
    const set = directions.get(m.counterpart) ?? new Set<string>();
    set.add(m.direction); directions.set(m.counterpart, set);
  }
  const counterparts = new Set(observations.map((m) => m.counterpart));
  for (const c of counterparts) {
    const status = inboxStatus[c] ?? prior?.inboxStatus[c];
    if (status) { inboxStatus[c] = status; next.inboxStatus[c] = status; }
  }
  return { complete: true, baseline: next, profiles: Object.values(profiles).filter((p) => counterparts.has(p.accountId)), messages: observations.map((m) => ({
    messageId: m.messageId, conversationId: m.conversationId,
    ...(m.legacyMessageId ? { legacyMessageId: m.legacyMessageId } : {}),
    counterpartProfileUrl: m.counterpart, lastMessageAt: m.time, direction: m.direction,
    had_reply: directions.get(m.counterpart)!.size === 2,
    ...(inboxStatus[m.counterpart] ? { request_status: inboxStatus[m.counterpart] } : {}),
  })) };
}
