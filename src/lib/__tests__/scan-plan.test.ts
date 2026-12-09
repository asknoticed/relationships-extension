import { describe, it, expect } from "vitest";
import { planPhases, intersectConnections, assembleScanPayload } from "../scan-plan";
import type { ScanRecipe } from "../storage";
import type { ScanConnection } from "../recipe";

const conn = (profileUrl: string, externalId?: string): ScanConnection => ({
  profileUrl,
  externalId: externalId ?? null,
  firstName: null,
  lastName: null,
  headline: null,
  connectedOn: null,
  pictureUrl: null,
});

const liRecipe = {
  source: "linkedin_extension",
  ingestPath: "/api/linkedin/import/extension",
  targetOrigin: "https://www.linkedin.com",
  listPathTemplate: "/conns?start={start}",
  paginationParams: { pageSize: 40 },
  pacing: { maxPagesPerSession: 250, minDelayMs: 0, maxDelayMs: 0 },
  csrfRule: { header: "csrf-token", cookie: "JSESSIONID" },
  fieldMap: { elementsPath: "elements", firstName: "f", lastName: "l", profileUrl: "p", headline: "h" },
  messages: {
    listPathTemplate: "/msgs",
    pageSize: 20,
    messageFieldMap: { elementsPath: "e", counterpartIdPath: "c", lastMessageAtPath: "t", lastSenderIdPath: "s" },
  },
} as ScanRecipe;

const xRecipe = {
  source: "x",
  ingestPath: "/api/x/import/extension",
  targetOrigin: "https://x.com",
  listPathTemplate: "/friends?cursor={cursor}",
  paginationParams: { pageSize: 200 },
  cursorPath: "next_cursor_str",
  pacing: { maxPagesPerSession: 100, minDelayMs: 0, maxDelayMs: 0 },
  csrfRule: { header: "x-csrf-token", cookie: "ct0" },
  fieldMap: { elementsPath: "users", firstName: "name", lastName: "", profileUrl: "screen_name", headline: "d", externalId: "id_str" },
  connectionLists: [
    { listPathTemplate: "/friends?cursor={cursor}", cursorPath: "next_cursor_str" },
    { listPathTemplate: "/followers?cursor={cursor}", cursorPath: "next_cursor_str" },
  ],
  intersectConnections: true,
  messages: {
    listPathTemplate: "/dm",
    pageSize: 50,
    selfIdPath: "user_id",
    excludeUnreplied: true,
    messageFieldMap: { elementsPath: "convos", counterpartIdPath: "cid", lastMessageAtPath: "t", lastSenderIdPath: "s", participantIdsPath: "ids" },
  },
} as ScanRecipe;

describe("planPhases", () => {
  it("LinkedIn: single connection list then messages", () => {
    const phases = planPhases(liRecipe);
    expect(phases.map((p) => p.kind)).toEqual(["connections", "messages"]);
    expect(phases[0]).toMatchObject({ kind: "connections", listPathTemplate: "/conns?start={start}" });
  });

  it("X: two follow lists (to intersect) then messages", () => {
    const phases = planPhases(xRecipe);
    expect(phases.map((p) => p.kind)).toEqual(["connections", "connections", "messages"]);
    expect(phases[0]).toMatchObject({ listPathTemplate: "/friends?cursor={cursor}" });
    expect(phases[1]).toMatchObject({ listPathTemplate: "/followers?cursor={cursor}" });
  });

  it("omits the messages phase when the recipe has none", () => {
    const r = { ...liRecipe, messages: undefined } as ScanRecipe;
    expect(planPhases(r).map((p) => p.kind)).toEqual(["connections"]);
  });
});

describe("intersectConnections", () => {
  it("keeps only ids present in ALL lists, keyed by externalId", () => {
    const following = [conn("alice", "1"), conn("bob", "2"), conn("carol", "3")];
    const followers = [conn("bob", "2"), conn("carol", "3"), conn("dave", "4")];
    const mutual = intersectConnections([following, followers]);
    expect(mutual.map((c) => c.externalId).sort()).toEqual(["2", "3"]);
  });

  it("falls back to profileUrl when there is no externalId (LinkedIn-shaped)", () => {
    const a = [conn("x"), conn("y")];
    const b = [conn("y"), conn("z")];
    expect(intersectConnections([a, b]).map((c) => c.profileUrl)).toEqual(["y"]);
  });
});

describe("assembleScanPayload", () => {
  it("LinkedIn: { source, connections, messages } posted to the LinkedIn ingest path", () => {
    const conns = [conn("janedoe")];
    const msgs = [{ counterpartProfileUrl: "https://www.linkedin.com/in/janedoe", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "sent" as const }];
    const out = assembleScanPayload(liRecipe, [conns], msgs, "self-li");
    expect(out.ingestPath).toBe("/api/linkedin/import/extension");
    expect(out.payload).toEqual({ source: "linkedin_extension", connections: conns, messages: msgs });
    expect(out.count).toBe(1);
  });

  it("LinkedIn: threads the per-conversation had_reply flag through unchanged (NT-99 follow-up)", () => {
    const conns = [conn("janedoe")];
    const msgs = [
      { counterpartProfileUrl: "https://www.linkedin.com/in/jane", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "sent" as const, had_reply: true },
      { counterpartProfileUrl: "https://www.linkedin.com/in/bob", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "sent" as const, had_reply: false },
      { counterpartProfileUrl: "https://www.linkedin.com/in/carol", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "received" as const },
    ];
    const out = assembleScanPayload(liRecipe, [conns], msgs, "self-li");
    expect(out.payload.messages).toEqual(msgs);
  });

  it("X: intersects mutuals + maps to {mutuals, messages, ownerAccountId}", () => {
    const following = [conn("alice", "1"), conn("bob", "2")];
    const followers = [conn("bob", "2"), conn("dave", "4")];
    const msgs = [{ counterpartProfileUrl: "2", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "received" as const }];
    const out = assembleScanPayload(xRecipe, [following, followers], msgs, "owner-99");
    expect(out.ingestPath).toBe("/api/x/import/extension");
    expect(out.payload.source).toBe("x");
    expect(out.payload.ownerAccountId).toBe("owner-99");
    expect(out.payload.mutuals).toEqual([{ accountId: "2", handle: "bob" }]);
    expect(out.payload.messages).toEqual([{ counterpartAccountId: "2", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "received" }]);
    // mentions is always present (empty by default) so the X ingest shape is stable
    expect(out.payload.mentions).toEqual([]);
    expect(out.count).toBe(2); // 1 mutual + 1 message
  });

  it("X: preserves the complete-history payload for the legacy x_extension recipe alias", () => {
    const out = assembleScanPayload(
      { ...xRecipe, source: "x_extension" },
      [[conn("bob", "2")], [conn("bob", "2")]],
      [{ counterpartProfileUrl: "2", messageId: "m1", conversationId: "1-2", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "received" }],
      "owner-99",
      { messageHistory: { version: 1, complete: true } },
    );

    expect(out.payload).toMatchObject({
      source: "x_extension",
      ownerAccountId: "owner-99",
      mutuals: [{ accountId: "2", handle: "bob" }],
      messages: [{ counterpartAccountId: "2", messageId: "m1", conversationId: "1-2" }],
      messageHistory: { version: 1, complete: true },
    });
    expect(out.payload).not.toHaveProperty("connections");
  });

  it("X: carries had_reply through onto the re-mapped messages (NT-107), omitting it when absent", () => {
    const following = [conn("alice", "1"), conn("bob", "2")];
    const followers = [conn("bob", "2"), conn("dave", "4")];
    const msgs = [
      { counterpartProfileUrl: "2", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "received" as const, had_reply: true },
      { counterpartProfileUrl: "7", lastMessageAt: "2026-06-19T10:30:00.000Z", direction: "sent" as const, had_reply: false },
      { counterpartProfileUrl: "9", lastMessageAt: "2026-06-18T10:30:00.000Z", direction: "sent" as const }, // legacy: unknown
    ];
    const out = assembleScanPayload(xRecipe, [following, followers], msgs, "owner-99");
    expect(out.payload.messages).toEqual([
      { counterpartAccountId: "2", lastMessageAt: "2026-06-20T10:30:00.000Z", direction: "received", had_reply: true },
      { counterpartAccountId: "7", lastMessageAt: "2026-06-19T10:30:00.000Z", direction: "sent", had_reply: false },
      { counterpartAccountId: "9", lastMessageAt: "2026-06-18T10:30:00.000Z", direction: "sent" }, // ABSENT stays absent
    ]);
    // The unknown row must not carry an explicit `had_reply: undefined` — absence
    // is the wire signal the server reads as "legacy, score as today".
    const unknown = (out.payload.messages as Array<Record<string, unknown>>)[2]!;
    expect("had_reply" in unknown).toBe(false);
    // Unreplied DMs count as imported rows (they ARE recorded, just not scored).
    expect(out.count).toBe(4); // 1 mutual + 3 messages
  });

  // ── NT-63 side-pass extras (owner profile + tweet edges) ──────────────────────

  it("LinkedIn: threads ownerProfile raw JSON through when provided, omits the key otherwise", () => {
    const conns = [conn("janedoe")];
    const owner = { profileView: { profile: { firstName: "Jane" } } };
    const withOwner = assembleScanPayload(liRecipe, [conns], [], "self-li", { ownerProfile: owner });
    expect(withOwner.payload.ownerProfile).toEqual(owner);
    // no extras → the LinkedIn payload shape is unchanged (no ownerProfile key)
    const without = assembleScanPayload(liRecipe, [conns], [], "self-li");
    expect("ownerProfile" in without.payload).toBe(false);
  });

  it("X: includes owner tweet edges as `mentions`, without inflating the count", () => {
    const following = [conn("alice", "1"), conn("bob", "2")];
    const followers = [conn("bob", "2"), conn("dave", "4")];
    const edges = [
      { tweetId: "20", createdAt: "2026-06-20T10:30:00.000Z", isReply: false, mentionedUserId: "77", mentionedScreenName: "kate", mentionedName: "Kate" },
    ];
    const out = assembleScanPayload(xRecipe, [following, followers], [], "owner-99", { tweetEdges: edges });
    expect(out.payload.mentions).toEqual(edges);
    // mentions are supplementary edges — the "synced" count stays connections+messages
    expect(out.count).toBe(1); // 1 mutual (bob), 0 messages
  });
});

it("includes history completion evidence only when the history reader completed", () => {
  const complete = assembleScanPayload(xRecipe, [], [], "10", { messageHistory: { version: 1, complete: true } });
  expect(complete.payload.messageHistory).toEqual({ version: 1, complete: true });
  expect(assembleScanPayload(xRecipe, [], [], "10").payload.messageHistory).toBeUndefined();
});

it("carries the observed source owner without confusing it with the noticed account", () => {
  const ownerAccount = { memberId: "ACoAA-owner", username: "owner-handle" };
  const out = assembleScanPayload(liRecipe, [], [], ownerAccount.memberId, { ownerAccount });
  expect(out.payload.ownerAccount).toEqual(ownerAccount);
});

describe("X profiles in the payload", () => {
  it("sends one public profile per mutual and DM counterpart, merged", () => {
    const bob: ScanConnection = { ...conn("bob", "2"), firstName: "Bob", headline: "Builder", xProfile: { location: "Lisbon", followersCount: 5 } };
    const out = assembleScanPayload({ ...xRecipe, xUserFieldMap: { accountId: "id_str" } }, [[bob], [bob]], [], "owner-99", {
      xProfiles: [{ accountId: "2", profileImageUrl: "https://pbs.twimg.com/b.jpg" }, { accountId: "7", handle: "cat", name: "Cat" }],
    });
    expect(out.payload.profiles).toEqual([
      { accountId: "2", handle: "bob", name: "Bob", description: "Builder", location: "Lisbon", followersCount: 5, profileImageUrl: "https://pbs.twimg.com/b.jpg" },
      { accountId: "7", handle: "cat", name: "Cat" },
    ]);
    expect(out.count).toBe(1);
  });

  it("sends a mutual's cleared bio as empty, so noticed clears it", () => {
    const bob: ScanConnection = { ...conn("bob", "2"), firstName: "Bob", xProfile: { description: "", location: "" } };
    const out = assembleScanPayload({ ...xRecipe, xUserFieldMap: { accountId: "id_str" } }, [[bob], [bob]], [], "owner-99", {});
    expect(out.payload.profiles).toEqual([{ accountId: "2", handle: "bob", name: "Bob", description: "", location: "" }]);
  });

  it("leaves profiles out of LinkedIn payloads", () => {
    const out = assembleScanPayload(liRecipe, [[conn("jane")]], [], "self", { xProfiles: [{ accountId: "7" }] });
    expect(out.payload).not.toHaveProperty("profiles");
  });

  it("sends no follow-list profiles under a recipe that does not map them", () => {
    const bob: ScanConnection = { ...conn("bob", "2"), firstName: "Bob" };
    const out = assembleScanPayload(xRecipe, [[bob], [bob]], [], "owner-99", { xProfiles: [{ accountId: "7", name: "Cat" }] });
    expect(out.payload.profiles).toEqual([{ accountId: "7", name: "Cat" }]);
  });

  it("caps profiles, keeping DM counterparts first", () => {
    const many = Array.from({ length: 20_001 }, (_, i) => ({ ...conn(`h${i}`, String(i + 100)), firstName: "N" }));
    const out = assembleScanPayload({ ...xRecipe, xUserFieldMap: { accountId: "id_str" } }, [many, many], [], "owner-99", {
      xProfiles: [{ accountId: "7", name: "Cat" }],
    });
    const profiles = out.payload.profiles as Array<{ accountId: string }>;
    expect(profiles).toHaveLength(20_000);
    expect(profiles[0]!.accountId).toBe("7");
  });
});

