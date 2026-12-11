import { describe, it, expect } from "vitest";
import { scanXMessageHistory, X_HISTORY_FULL_REFRESH_MS, type XHistoryBaseline } from "../x-message-history";
import { chatEvent } from "./fixtures/x-chat";

const config = {
  initialPath: "/initial", inboxPath: "/inbox", requestsPath: "/requests", conversationPath: "/conversation",
  legacyInitialPath: "/legacy", legacyInboxPath: "/legacy/{timeline}", legacyConversationPath: "/legacy/conversation/{conversation}",
  userFieldMap: { accountId: "id_str", handle: "screen_name", name: "name" },
};
const end = { __typename: "XChatGetInboxPageEndCursor", pull_finished: true };
const requestEnd = { __typename: "XChatGetMessageRequestsPageEndCursor", pull_finished: true };
const noRequests = { data: { get_message_requests_page: { message_request_items: [], cursor: requestEnd } } };
const item = (id: string, events: string[], more: boolean, deleted = false) => ({
  conversation_detail: { conversation_id: id }, latest_message_events: events,
  latest_conversation_key_change_events: [], has_more: more, is_deleted_by_viewer: deleted,
});
const inbox = (...items: unknown[]) => ({ data: { get_initial_chat_page: { items, inboxCursor: end } } });
const ev = (sequence: string, sender = "10", conversation = "10:20") =>
  chatEvent({ sequence, sender, conversation, time: String(1787304720000 + Number(sequence) * 1000) });
const legacyEvent = (id: string, sender: string) => ({ message: {
  id, conversation_id: "10-40", message_data: { id, sender_id: sender, time: String(1787000000000 + Number(id) * 1000) },
} });
const legacyEmpty = { inbox_initial_state: { entries: [], conversations: {}, inbox_timelines: {
  trusted: { status: "AT_END" }, untrusted: { status: "AT_END" },
} } };

type Page = unknown | ((url: URL) => unknown);
function transport(pages: Record<string, Page>, seen: string[]) {
  return async (path: string) => {
    const url = new URL(path, "https://x.com");
    seen.push(path);
    const page = pages[url.pathname];
    if (!page) throw new Error(`Unexpected request ${url.pathname}`);
    return typeof page === "function" ? (page as (url: URL) => unknown)(url) : page;
  };
}
const T0 = Date.parse("2026-12-01T00:00:00Z");
const base = { config, ownerId: "10", maxPages: 50, sleep: async () => {}, jitter: () => 0 };
const minSequence = (url: URL) => JSON.parse(url.searchParams.get("variables")!).min_local_sequence_id as string;

/** Current Chat: one long conversation with 20 replying, read fully on the first sync. */
async function firstModernSync() {
  const seen: string[] = [];
  const first = await scanXMessageHistory({ ...base, now: () => T0, fetchJson: transport({
    "/initial": inbox(item("10:20", [ev("100"), ev("99")], true)),
    "/requests": noRequests,
    "/legacy": legacyEmpty,
    "/conversation": (url: URL) => minSequence(url) === "99"
      ? { data: { get_conversation_page: { encoded_message_events: [ev("98", "20"), ev("97")], has_more: true } } }
      : { data: { get_conversation_page: { encoded_message_events: [ev("96", "20")], has_more: false } } },
  }, seen) });
  expect(first.complete).toBe(true);
  expect(seen.filter((p) => p.startsWith("/conversation"))).toHaveLength(2);
  return first;
}

describe("incremental X DM history", () => {
  it("leaves a baseline with each conversation's newest sequence after a complete walk", async () => {
    const first = await firstModernSync();
    expect(first.baseline).toMatchObject({ version: 1, ownerId: "10", completedAt: T0, modern: { "10-20": "100" }, legacy: {} });
    expect(Object.keys(first.baseline!.messages)).toHaveLength(5);
    expect(JSON.stringify(first.baseline)).not.toContain("private-");
  });

  it("reads no conversation pages on a second sync when the inbox summary reaches the mark", async () => {
    const first = await firstModernSync();
    const seen: string[] = [];
    const second = await scanXMessageHistory({ ...base, baseline: first.baseline, now: () => T0 + 3_600_000, fetchJson: transport({
      "/initial": inbox(item("10:20", [ev("101", "20"), ev("100")], true)),
      "/requests": noRequests,
      "/legacy": legacyEmpty,
    }, seen) });
    expect(second.complete).toBe(true);
    expect(seen.some((p) => p.startsWith("/conversation"))).toBe(false);
    // The upload is still the complete history: old messages plus the new one.
    expect(second.messages.map((m) => m.messageId).sort()).toEqual(
      ["message-100", "message-101", "message-96", "message-97", "message-98", "message-99"]);
    expect(second.messages.every((m) => m.had_reply && m.conversationId === "10-20")).toBe(true);
    expect(second.baseline!.modern["10-20"]).toBe("101");
  });

  it("pages a conversation back only to its mark, even when X says more is left", async () => {
    const first = await firstModernSync();
    const seen: string[] = [];
    const second = await scanXMessageHistory({ ...base, baseline: first.baseline, now: () => T0 + 3_600_000, fetchJson: transport({
      "/initial": inbox(item("10:20", [ev("106"), ev("105"), ev("104")], true)),
      "/requests": noRequests,
      "/legacy": legacyEmpty,
      "/conversation": (url: URL) => {
        expect(minSequence(url)).toBe("104");
        return { data: { get_conversation_page: { encoded_message_events: [ev("103", "20"), ev("102"), ev("101"), ev("100")], has_more: true } } };
      },
    }, seen) });
    expect(second.complete).toBe(true);
    expect(seen.filter((p) => p.startsWith("/conversation"))).toHaveLength(1);
    expect(second.messages).toHaveLength(11);
    expect(second.baseline!.modern["10-20"]).toBe("106");
  });

  it("reads a conversation that is new since the last walk from the start", async () => {
    const first = await firstModernSync();
    const seen: string[] = [];
    const second = await scanXMessageHistory({ ...base, baseline: first.baseline, now: () => T0 + 3_600_000, fetchJson: transport({
      "/initial": inbox(item("10:20", [ev("100")], true), item("10:30", [ev("7", "30", "10:30")], true)),
      "/requests": noRequests,
      "/legacy": legacyEmpty,
      "/conversation": (url: URL) => {
        expect(JSON.parse(url.searchParams.get("variables")!).conversation_id).toBe("10:30");
        return { data: { get_conversation_page: { encoded_message_events: [ev("6", "10", "10:30")], has_more: false } } };
      },
    }, seen) });
    expect(seen.filter((p) => p.startsWith("/conversation"))).toHaveLength(1);
    expect(second.messages.filter((m) => m.conversationId === "10-30")).toHaveLength(2);
    expect(second.messages.filter((m) => m.conversationId === "10-20")).toHaveLength(5);
  });

  it("drops a conversation the viewer deleted from the upload and the next baseline", async () => {
    const first = await firstModernSync();
    const second = await scanXMessageHistory({ ...base, baseline: first.baseline, now: () => T0 + 3_600_000, fetchJson: transport({
      "/initial": inbox(item("10:20", [ev("100")], true, true)),
      "/requests": noRequests,
      "/legacy": legacyEmpty,
    }, []) });
    expect(second.messages).toEqual([]);
    expect(second.baseline).toMatchObject({ messages: {}, modern: {} });
  });

  it("updates a request's status that X now shows in the inbox, and keeps a status it no longer lists", async () => {
    const seen: string[] = [];
    const first = await scanXMessageHistory({ ...base, now: () => T0, fetchJson: transport({
      "/initial": inbox(),
      "/requests": { data: { get_message_requests_page: { cursor: requestEnd, message_request_items: [
        { conversation_id: "10:30", latest_message_events: [ev("5", "30", "10:30")] },
        { conversation_id: "10:50", latest_message_events: [ev("8", "50", "10:50")] },
      ] } } },
      "/legacy": legacyEmpty,
      "/conversation": { data: { get_conversation_page: { encoded_message_events: [], has_more: false } } },
    }, seen) });
    expect(first.messages.map((m) => m.request_status)).toEqual(["pending", "pending"]);
    const second = await scanXMessageHistory({ ...base, baseline: first.baseline, now: () => T0 + 1000, fetchJson: transport({
      "/initial": inbox(item("10:30", [ev("6", "10", "10:30"), ev("5", "30", "10:30")], true)),
      "/requests": noRequests,
      "/legacy": legacyEmpty,
    }, seen) });
    const status = Object.fromEntries(second.messages.map((m) => [m.conversationId, m.request_status]));
    expect(status).toEqual({ "10-30": "inbox", "10-50": "pending" });
  });

  it("walks everything again when the baseline is a month old or belongs to another X account", async () => {
    const first = await firstModernSync();
    for (const [baseline, at] of [
      [first.baseline!, T0 + X_HISTORY_FULL_REFRESH_MS],
      [{ ...first.baseline!, ownerId: "11" } as XHistoryBaseline, T0 + 1000],
    ] as const) {
      const seen: string[] = [];
      const again = await scanXMessageHistory({ ...base, baseline, now: () => at, fetchJson: transport({
        "/initial": inbox(item("10:20", [ev("100"), ev("99")], true)),
        "/requests": noRequests,
        "/legacy": legacyEmpty,
        "/conversation": { data: { get_conversation_page: { encoded_message_events: [ev("98", "20")], has_more: false } } },
      }, seen) });
      expect(seen.filter((p) => p.startsWith("/conversation"))).toHaveLength(1);
      expect(again.messages).toHaveLength(3);
    }
  });

  it("keeps the marks when a second sync resumes from its checkpoint", async () => {
    const first = await firstModernSync();
    const pages = {
      "/initial": inbox(item("10:20", [ev("101", "20"), ev("100")], true)),
      "/requests": noRequests,
      "/legacy": legacyEmpty,
    };
    let checkpoint;
    const paused = await scanXMessageHistory({ ...base, maxPages: 1, baseline: first.baseline, now: () => T0 + 1000,
      fetchJson: transport(pages, []), onPage: async (c) => { checkpoint = c; } });
    expect(paused.complete).toBe(false);
    const seen: string[] = [];
    const resumed = await scanXMessageHistory({ ...base, checkpoint, now: () => T0 + 2000, fetchJson: transport(pages, seen) });
    expect(seen.some((p) => p.startsWith("/conversation"))).toBe(false);
    expect(resumed.messages).toHaveLength(6);
    expect(resumed.baseline!.modern["10-20"]).toBe("101");
  });
});

describe("incremental legacy X DM history", () => {
  const users = { "40": { id_str: "40", screen_name: "dee", name: "Dee" } };
  async function firstLegacySync() {
    const seen: string[] = [];
    const first = await scanXMessageHistory({ ...base, now: () => T0, fetchJson: transport({
      "/initial": inbox(),
      "/requests": noRequests,
      "/legacy": { inbox_initial_state: { entries: [], conversations: {}, users, inbox_timelines: {
        trusted: { status: "HAS_MORE", min_entry_id: "300" }, untrusted: { status: "AT_END" },
      } } },
      "/legacy/trusted": { inbox_timeline: { status: "AT_END", users, entries: [legacyEvent("200", "10")],
        conversations: { "10-40": { type: "ONE_TO_ONE", max_entry_id: "200", sort_event_id: "200" } } } },
      "/legacy/conversation/10-40": (url: URL) => ({ conversation_timeline: url.searchParams.has("max_id")
        ? { status: "AT_END", entries: [legacyEvent("150", "40")] }
        : { status: "HAS_MORE", min_entry_id: "200", entries: [legacyEvent("200", "10")] } }),
    }, seen) });
    expect(first.complete).toBe(true);
    expect(seen.filter((p) => p.startsWith("/legacy/conversation"))).toHaveLength(2);
    return first;
  }

  it("records each legacy conversation's newest entry and a timeline mark", async () => {
    const first = await firstLegacySync();
    expect(first.baseline).toMatchObject({ legacy: { "10-40": "200" }, legacyTimeline: "200" });
  });

  it("skips unchanged legacy conversations and timeline pages below the mark", async () => {
    const first = await firstLegacySync();
    const seen: string[] = [];
    const second = await scanXMessageHistory({ ...base, baseline: first.baseline, now: () => T0 + 1000, fetchJson: transport({
      "/initial": inbox(),
      "/requests": noRequests,
      "/legacy": { inbox_initial_state: { entries: [], users,
        conversations: { "10-40": { type: "ONE_TO_ONE", max_entry_id: "200", sort_event_id: "200" } },
        inbox_timelines: { trusted: { status: "HAS_MORE", min_entry_id: "180" }, untrusted: { status: "AT_END" } } } },
    }, seen) });
    expect(seen).toEqual([expect.stringMatching(/^\/initial/), expect.stringMatching(/^\/requests/), "/legacy"]);
    expect(second.messages.map((m) => m.messageId).sort()).toEqual(["150", "200"]);
    expect(second.messages.every((m) => m.had_reply)).toBe(true);
    // Profiles still come from the users map on the pages this sync read.
    expect(second.profiles).toEqual([{ accountId: "40", handle: "dee", name: "Dee" }]);
  });

  it("reads a changed legacy conversation only back to its mark", async () => {
    const first = await firstLegacySync();
    const seen: string[] = [];
    const second = await scanXMessageHistory({ ...base, baseline: first.baseline, now: () => T0 + 1000, fetchJson: transport({
      "/initial": inbox(),
      "/requests": noRequests,
      "/legacy": { inbox_initial_state: { entries: [legacyEvent("260", "40")],
        conversations: { "10-40": { type: "ONE_TO_ONE", max_entry_id: "260", sort_event_id: "260" } },
        inbox_timelines: { trusted: { status: "AT_END" }, untrusted: { status: "AT_END" } } } },
      "/legacy/conversation/10-40": (url: URL) => {
        expect(url.searchParams.has("max_id")).toBe(false);
        return { conversation_timeline: { status: "HAS_MORE", min_entry_id: "190", entries: [legacyEvent("260", "40"), legacyEvent("230", "10")] } };
      },
    }, seen) });
    expect(seen.filter((p) => p.startsWith("/legacy/conversation"))).toHaveLength(1);
    expect(second.messages.map((m) => m.messageId).sort()).toEqual(["150", "200", "230", "260"]);
    expect(second.baseline!.legacy["10-40"]).toBe("260");
  });

  it("never sets the timeline mark past the walk's start for real X ids", async () => {
    // Snowflake for 2026-12-10T12:00:00Z; the walk started a day earlier.
    const id = ((BigInt(Date.parse("2026-12-10T12:00:00Z")) - 1288834974657n) << 22n).toString();
    const result = await scanXMessageHistory({ ...base, now: () => Date.parse("2026-12-09T12:00:00Z"), fetchJson: transport({
      "/initial": inbox(), "/requests": noRequests,
      "/legacy": { inbox_initial_state: { conversations: {}, inbox_timelines: { trusted: { status: "AT_END" }, untrusted: { status: "AT_END" } },
        entries: [{ message: { id, conversation_id: "10-40", message_data: { id, sender_id: "40", time: "1787000000000" } } }] } },
    }, []) });
    const mark = BigInt(result.baseline!.legacyTimeline!);
    expect(mark < BigInt(id)).toBe(true);
    expect(Number(mark >> 22n) + 1288834974657).toBe(Date.parse("2026-12-09T11:00:00Z"));
  });
});
