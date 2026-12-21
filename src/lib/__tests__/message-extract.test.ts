import { describe, it, expect, vi } from "vitest";
import {
  extractDmEntries,
  extractParticipantConversations,
  extractMessages,
  extractTweetEdges,
  computeHadReplyFromEvents,
  extractConversationMessageEvents,
  extractConversationEventTargets,
  encodeRestliValue,
  type DmEntriesFieldMap,
  type ParticipantConversationsFieldMap,
  type TweetEdgesFieldMap,
} from "../message-extract";

// ── X DM entries (mirrors /i/api/1.1/dm/inbox_initial_state.json) ─────────────
const xFieldMap: DmEntriesFieldMap = {
  mode: "dmEntries",
  entriesPath: "inbox_initial_state.entries",
  conversationIdPath: "message.conversation_id",
  senderIdPath: "message.message_data.sender_id",
  recipientIdPath: "message.message_data.recipient_id",
  timePath: "message.message_data.time",
};
function xEntry(conv: string, sender: string, recipient: string, time: number) {
  // message_data deliberately also has `text` to prove we never read it.
  return { message: { conversation_id: conv, message_data: { sender_id: sender, recipient_id: recipient, time: String(time), text: "SECRET BODY" } } };
}

describe("extractDmEntries (X)", () => {
  const SELF = "999";

  it("groups by conversation, takes the LAST message, derives counterpart + direction", () => {
    const page = {
      inbox_initial_state: {
        entries: [
          xEntry("c1", "100", "999", 1750000000000), // received (older)
          xEntry("c1", "999", "100", 1750000900000), // sent (newer → last)
          xEntry("c2", "200", "999", 1750000500000), // received only
          xEntry("c2", "999", "200", 1750000800000), // sent → c2 also two-way, last sent
        ],
      },
    };
    const out = extractDmEntries(page, xFieldMap, SELF, false).sort((a, b) =>
      a.counterpartProfileUrl.localeCompare(b.counterpartProfileUrl),
    );
    expect(out).toEqual([
      { counterpartProfileUrl: "100", lastMessageAt: "2025-06-15T15:21:40.000Z", direction: "sent", had_reply: true },
      { counterpartProfileUrl: "200", lastMessageAt: "2025-06-15T15:20:00.000Z", direction: "sent", had_reply: true },
    ]);
  });

  it("never returns message text", () => {
    const page = { inbox_initial_state: { entries: [xEntry("c1", "100", "999", 1750000000000), xEntry("c1", "999", "100", 1750000900000)] } };
    const out = extractDmEntries(page, xFieldMap, SELF, false);
    for (const m of out) expect(Object.keys(m).sort()).toEqual(["counterpartProfileUrl", "direction", "had_reply", "lastMessageAt"]);
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("excludeUnreplied drops one-sided conversations (never replied, either direction)", () => {
    const page = {
      inbox_initial_state: {
        entries: [
          xEntry("c1", "999", "100", 1750000000000), // only self sent → drop
          xEntry("c2", "200", "999", 1750000000000), // only counterpart sent → drop
          xEntry("c3", "999", "300", 1750000000000), // two-way → keep
          xEntry("c3", "300", "999", 1750000900000),
        ],
      },
    };
    const out = extractDmEntries(page, xFieldMap, SELF, true);
    expect(out.map((m) => m.counterpartProfileUrl)).toEqual(["300"]);
  });

  it("derives counterpart correctly whether self is sender or recipient", () => {
    const page = { inbox_initial_state: { entries: [xEntry("c1", "999", "100", 1)] } };
    expect(extractDmEntries(page, xFieldMap, SELF, false)[0]!.counterpartProfileUrl).toBe("100");
    const page2 = { inbox_initial_state: { entries: [xEntry("c1", "100", "999", 1)] } };
    expect(extractDmEntries(page2, xFieldMap, SELF, false)[0]!.counterpartProfileUrl).toBe("100");
  });
});

// ── NT-107: unreplied X DMs are RECORDED (had_reply:false), not dropped ───────
// Unanswered outreach is real relationship signal — the extension must EMIT the
// verdict instead of silently dropping the conversation. Contract with the
// server: had_reply true = two-way (scored), false = one-way (recorded + shown
// on the timeline, scored ZERO), ABSENT = unknown (legacy).
describe("extractDmEntries had_reply (NT-107)", () => {
  const SELF = "999";
  const page = {
    inbox_initial_state: {
      entries: [
        xEntry("c1", "999", "100", 1750000000000), // OUTBOUND only → unreplied
        xEntry("c2", "200", "999", 1750000100000), // INBOUND only → never replied to
        xEntry("c3", "999", "300", 1750000200000), // two-way
        xEntry("c3", "300", "999", 1750000900000),
      ],
    },
  };
  const byCounterpart = (excludeUnreplied: boolean) =>
    Object.fromEntries(
      extractDmEntries(page, xFieldMap, SELF, excludeUnreplied).map((m) => [
        m.counterpartProfileUrl,
        m.had_reply,
      ]),
    );

  it("excludeUnreplied:false — an outbound-only conversation IS emitted with had_reply:false", () => {
    expect(byCounterpart(false)["100"]).toBe(false);
  });

  it("excludeUnreplied:false — an inbound-only (never-replied-to) conversation IS emitted with had_reply:false", () => {
    expect(byCounterpart(false)["200"]).toBe(false);
  });

  it("excludeUnreplied:false — a two-way conversation is emitted with had_reply:true", () => {
    expect(byCounterpart(false)["300"]).toBe(true);
  });

  it("excludeUnreplied:false — EVERY conversation is emitted (nothing is silently dropped)", () => {
    expect(extractDmEntries(page, xFieldMap, SELF, false)).toHaveLength(3);
  });

  it("excludeUnreplied:true — legacy drop preserved, and the surviving two-way rows still carry had_reply:true", () => {
    // An OLD server recipe must behave exactly as before: never-replied dropped.
    // The verdict rides along anyway (always true here, by construction) so the
    // server gets it either way.
    expect(byCounterpart(true)).toEqual({ "300": true });
  });

  it("never emits message text on the new one-way path either", () => {
    const out = extractDmEntries(page, xFieldMap, SELF, false);
    for (const m of out)
      expect(Object.keys(m).sort()).toEqual(["counterpartProfileUrl", "direction", "had_reply", "lastMessageAt"]);
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("extractMessages dispatch carries had_reply through the dmEntries mode", () => {
    const out = extractMessages(page, xFieldMap, SELF, false);
    expect(out.find((m) => m.counterpartProfileUrl === "100")!.had_reply).toBe(false);
    expect(out.find((m) => m.counterpartProfileUrl === "300")!.had_reply).toBe(true);
  });
});

// ── LinkedIn participant conversations (mirrors messengerConversations) ───────
const liFieldMap: ParticipantConversationsFieldMap = {
  mode: "participantConversations",
  elementsPath: "data.messengerConversationsBySyncToken.elements",
  participantsPath: "conversationParticipants",
  participantSelfIdPath: "hostIdentityUrn",
  participantHandlePath: "participantType.member.profileUrl",
  lastActivityAtPath: "lastActivityAt",
  groupChatPath: "groupChat",
  unreadCountPath: "unreadCount",
};
function liConv(opts: { selfUrn: string; otherUrn: string; otherHandle: string; lastAt: number; groupChat?: boolean; unread?: number }) {
  return {
    groupChat: opts.groupChat ?? false,
    unreadCount: opts.unread ?? 0,
    lastActivityAt: opts.lastAt,
    conversationParticipants: [
      { hostIdentityUrn: opts.selfUrn, participantType: { member: { profileUrl: "https://www.linkedin.com/in/me" } } },
      { hostIdentityUrn: opts.otherUrn, participantType: { member: { profileUrl: opts.otherHandle } } },
    ],
  };
}

describe("extractParticipantConversations (LinkedIn)", () => {
  const SELF = "ACoAACself";
  const els = (arr: unknown[]) => ({ data: { messengerConversationsBySyncToken: { elements: arr } } });

  it("counterpart = the non-self participant; recency from lastActivityAt", () => {
    const page = els([
      liConv({ selfUrn: "urn:li:fsd_profile:ACoAACself", otherUrn: "urn:li:fsd_profile:ACoAAAjane", otherHandle: "https://www.linkedin.com/in/jane", lastAt: 1750000900000, unread: 0 }),
    ]);
    expect(extractParticipantConversations(page, liFieldMap, SELF)).toEqual([
      { counterpartProfileUrl: "https://www.linkedin.com/in/jane", lastMessageAt: "2025-06-15T15:21:40.000Z", direction: "sent" },
    ]);
  });

  it("direction heuristic: unread>0 ⇒ received, else sent", () => {
    const page = els([
      liConv({ selfUrn: "urn:li:fsd_profile:ACoAACself", otherUrn: "urn:li:fsd_profile:ACoAAAbob", otherHandle: "in/bob", lastAt: 1750000000000, unread: 2 }),
    ]);
    expect(extractParticipantConversations(page, liFieldMap, SELF)[0]!.direction).toBe("received");
  });

  it("skips group chats (1:1 only)", () => {
    const page = els([
      liConv({ selfUrn: "urn:li:fsd_profile:ACoAACself", otherUrn: "urn:li:fsd_profile:ACoAAAg", otherHandle: "in/g", lastAt: 1, groupChat: true }),
    ]);
    expect(extractParticipantConversations(page, liFieldMap, SELF)).toHaveLength(0);
  });
});

// ── X owner-timeline tweet edges (NT-63; mirrors statuses/user_timeline.json) ──
const tweetFieldMap: TweetEdgesFieldMap = {
  mode: "tweetEdges",
  tweetIdPath: "id_str",
  createdAtPath: "created_at",
  inReplyToUserIdPath: "in_reply_to_user_id_str",
  inReplyToScreenNamePath: "in_reply_to_screen_name",
  userMentionsPath: "entities.user_mentions",
  mentionIdPath: "id_str",
  mentionScreenNamePath: "screen_name",
  mentionNamePath: "name",
};
function tweet(opts: {
  id: string;
  createdAt: string;
  inReplyToUserId?: string;
  inReplyToScreenName?: string;
  mentions?: Array<{ id: string; screen: string; name: string }>;
}) {
  // full_text deliberately present to prove the extractor never reads the body.
  return {
    id_str: opts.id,
    created_at: opts.createdAt,
    full_text: "SECRET TWEET BODY",
    in_reply_to_user_id_str: opts.inReplyToUserId ?? null,
    in_reply_to_screen_name: opts.inReplyToScreenName ?? null,
    entities: {
      user_mentions: (opts.mentions ?? []).map((m) => ({ id_str: m.id, screen_name: m.screen, name: m.name })),
    },
  };
}

describe("extractTweetEdges (X)", () => {
  it("emits one edge per @-mention (isReply=false) and never the tweet text", () => {
    const page = [
      tweet({
        id: "1",
        createdAt: "2026-06-20T10:30:00.000Z",
        mentions: [
          { id: "100", screen: "alice", name: "Alice" },
          { id: "200", screen: "bob", name: "Bob" },
        ],
      }),
    ];
    const out = extractTweetEdges(page, tweetFieldMap);
    expect(out).toEqual([
      { tweetId: "1", createdAt: "2026-06-20T10:30:00.000Z", isReply: false, mentionedUserId: "100", mentionedScreenName: "alice", mentionedName: "Alice" },
      { tweetId: "1", createdAt: "2026-06-20T10:30:00.000Z", isReply: false, mentionedUserId: "200", mentionedScreenName: "bob", mentionedName: "Bob" },
    ]);
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("adds a reply-marker row (isReply=true, empty mention fields) for a reply tweet", () => {
    const page = [
      tweet({
        id: "2",
        createdAt: "2026-06-20T11:00:00.000Z",
        inReplyToUserId: "300",
        inReplyToScreenName: "carol",
        mentions: [{ id: "300", screen: "carol", name: "Carol" }],
      }),
    ];
    const out = extractTweetEdges(page, tweetFieldMap);
    expect(out).toHaveLength(2);
    expect(out).toContainEqual({ tweetId: "2", createdAt: "2026-06-20T11:00:00.000Z", isReply: false, mentionedUserId: "300", mentionedScreenName: "carol", mentionedName: "Carol" });
    expect(out).toContainEqual({ tweetId: "2", createdAt: "2026-06-20T11:00:00.000Z", isReply: true, inReplyToUserId: "300", inReplyToScreenName: "carol", mentionedUserId: "", mentionedScreenName: "", mentionedName: "" });
  });

  it("a reply with no mentions still yields exactly the reply-marker", () => {
    const page = [tweet({ id: "3", createdAt: "2026-06-20T12:00:00.000Z", inReplyToUserId: "400", inReplyToScreenName: "dave" })];
    expect(extractTweetEdges(page, tweetFieldMap)).toEqual([
      { tweetId: "3", createdAt: "2026-06-20T12:00:00.000Z", isReply: true, inReplyToUserId: "400", inReplyToScreenName: "dave", mentionedUserId: "", mentionedScreenName: "", mentionedName: "" },
    ]);
  });

  it("skips tweets missing id or created_at, and non-reply tweets with no mentions", () => {
    const page = [
      { id_str: "", created_at: "2026-06-20T10:30:00.000Z" }, // no id
      { id_str: "5", created_at: "" }, // no timestamp
      tweet({ id: "6", createdAt: "2026-06-20T10:30:00.000Z" }), // no mentions, not a reply
    ];
    expect(extractTweetEdges(page, tweetFieldMap)).toEqual([]);
  });

  it("reads the tweets array at tweetsPath when the page is not a bare array", () => {
    const nested = { data: { tweets: [tweet({ id: "7", createdAt: "2026-06-20T10:30:00.000Z", mentions: [{ id: "700", screen: "erin", name: "Erin" }] })] } };
    expect(extractTweetEdges(nested, { ...tweetFieldMap, tweetsPath: "data.tweets" })).toEqual([
      { tweetId: "7", createdAt: "2026-06-20T10:30:00.000Z", isReply: false, mentionedUserId: "700", mentionedScreenName: "erin", mentionedName: "Erin" },
    ]);
  });
});

describe("extractMessages dispatch", () => {
  it("routes by mode", () => {
    const x = { inbox_initial_state: { entries: [xEntry("c1", "100", "999", 1), xEntry("c1", "999", "100", 2)] } };
    expect(extractMessages(x, xFieldMap, "999", false)).toHaveLength(1);
    const li = { data: { messengerConversationsBySyncToken: { elements: [liConv({ selfUrn: "urn:li:fsd_profile:ACoAACself", otherUrn: "urn:li:fsd_profile:ACoAAAj", otherHandle: "in/j", lastAt: 1750000000000 })] } } };
    expect(extractMessages(li, liFieldMap, "ACoAACself", false)).toHaveLength(1);
  });
});

// ── NT-99 follow-up: per-conversation had_reply probe (LinkedIn) ──────────────
// The conversations summary carries no per-message senders, so a bounded probe
// fetches a per-conversation events page. computeHadReplyFromEvents reads ONLY
// the message SENDERS (never the text) and returns had_reply = sawSelf &&
// sawCounterpart, or undefined when it can't tell.
const eventsCfg = {
  elementsPath: "data.messengerMessagesByConversation.elements",
  senderIdPath: "sender.hostIdentityUrn",
};
function ev(senderUrn: string) {
  // `body` deliberately present to prove the probe never reads message text.
  return { sender: { hostIdentityUrn: senderUrn }, body: { text: "SECRET BODY" } };
}
const eventsPage = (senders: string[]) => ({
  data: { messengerMessagesByConversation: { elements: senders.map(ev) } },
});

describe("computeHadReplyFromEvents (LinkedIn per-conversation probe)", () => {
  const SELF = "ACoAACself";

  it("true when the conversation went BOTH ways (self AND counterpart sent)", () => {
    const page = eventsPage(["urn:li:fsd_profile:ACoAACself", "urn:li:fsd_profile:ACoAAAjane"]);
    expect(computeHadReplyFromEvents(page, eventsCfg, SELF)).toBe(true);
  });

  it("false when only self sent (outbound, unreplied)", () => {
    const page = eventsPage(["urn:li:fsd_profile:ACoAACself", "urn:li:fsd_profile:ACoAACself"]);
    expect(computeHadReplyFromEvents(page, eventsCfg, SELF)).toBe(false);
  });

  it("false when only the counterpart sent (inbound, never replied)", () => {
    const page = eventsPage(["urn:li:fsd_profile:ACoAAAjane", "urn:li:fsd_profile:ACoAAAjane"]);
    expect(computeHadReplyFromEvents(page, eventsCfg, SELF)).toBe(false);
  });

  it("undefined when the events array is empty or the path is missing (can't tell → omit)", () => {
    expect(computeHadReplyFromEvents(eventsPage([]), eventsCfg, SELF)).toBeUndefined();
    expect(computeHadReplyFromEvents({}, eventsCfg, SELF)).toBeUndefined();
  });

  it("undefined when selfId is unresolved (empty) — never guesses had_reply", () => {
    const page = eventsPage(["urn:li:fsd_profile:ACoAACself", "urn:li:fsd_profile:ACoAAAjane"]);
    expect(computeHadReplyFromEvents(page, eventsCfg, "")).toBeUndefined();
  });

  it("never reads the message body/text (senders only)", () => {
    const page = eventsPage(["urn:li:fsd_profile:ACoAACself", "urn:li:fsd_profile:ACoAAAjane"]);
    const out = computeHadReplyFromEvents(page, eventsCfg, SELF);
    expect(typeof out).toBe("boolean");
    // The function returns a scalar boolean — no text can leak by construction.
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });
});

describe("extractConversationEventTargets (LinkedIn)", () => {
  const SELF = "ACoAACself";
  const conv = (opts: { urn: string; otherHandle: string; lastAt: number; groupChat?: boolean }) => ({
    entityUrn: opts.urn,
    groupChat: opts.groupChat ?? false,
    lastActivityAt: opts.lastAt,
    conversationParticipants: [
      { hostIdentityUrn: "urn:li:fsd_profile:ACoAACself", participantType: { member: { profileUrl: "https://www.linkedin.com/in/me" } } },
      { hostIdentityUrn: "urn:li:fsd_profile:ACoAAAother", participantType: { member: { profileUrl: opts.otherHandle } } },
    ],
  });
  const page = (arr: unknown[]) => ({ data: { messengerConversationsBySyncToken: { elements: arr } } });

  it("returns one target per 1:1 conversation with urn + counterpart + recency (prefix applied)", () => {
    const out = extractConversationEventTargets(
      page([
        conv({ urn: "urn:li:msg_conversation:(x,c1)", otherHandle: "https://www.linkedin.com/in/jane", lastAt: 1750000900000 }),
        conv({ urn: "urn:li:msg_conversation:(x,c2)", otherHandle: "https://www.linkedin.com/in/bob", lastAt: 1750000000000 }),
      ]),
      liFieldMap,
      "entityUrn",
      SELF,
    );
    expect(out).toEqual([
      { conversationUrn: "urn:li:msg_conversation:(x,c1)", counterpartProfileUrl: "https://www.linkedin.com/in/jane", lastActivityAtMs: 1750000900000 },
      { conversationUrn: "urn:li:msg_conversation:(x,c2)", counterpartProfileUrl: "https://www.linkedin.com/in/bob", lastActivityAtMs: 1750000000000 },
    ]);
  });

  it("skips group chats and conversations missing an urn or counterpart", () => {
    const out = extractConversationEventTargets(
      page([
        conv({ urn: "urn:li:msg_conversation:(x,g)", otherHandle: "in/g", lastAt: 1, groupChat: true }),
        { entityUrn: "", lastActivityAt: 2, conversationParticipants: [] }, // no urn / no counterpart
        conv({ urn: "urn:li:msg_conversation:(x,ok)", otherHandle: "in/ok", lastAt: 3 }),
      ]),
      liFieldMap,
      "entityUrn",
      SELF,
    );
    expect(out.map((t) => t.conversationUrn)).toEqual(["urn:li:msg_conversation:(x,ok)"]);
  });
});

// ── Rest.li-safe URL encoding (the v1.2.5 HTTP-400 bug) ──────────────────────
describe("encodeRestliValue", () => {
  // The real shape sniffed from a live session (fact 4 of the 2026-07-13 calibration).
  const REAL_URN =
    "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAABc123XYZ,2-N2QwMTIzNDU2Nzg5YWJjZGVm==)";

  it("escapes the Rest.li sub-delimiters that encodeURIComponent leaves raw", () => {
    const out = encodeRestliValue(REAL_URN);
    // The bug: encodeURIComponent leaves ( and ) literal → Rest.li parses the
    // value as a nested object → HTTP 400. Measured live: this is the fix.
    expect(out).not.toMatch(/[()]/);
    expect(out).toContain("%28"); // (
    expect(out).toContain("%29"); // )
    expect(out).toContain("%3A"); // :
    expect(out).toContain("%2C"); // ,
    expect(out).toContain("%3D"); // =
    expect(out).toBe(
      "urn%3Ali%3Amsg_conversation%3A%28urn%3Ali%3Afsd_profile%3AACoAABc123XYZ%2C2-N2QwMTIzNDU2Nzg5YWJjZGVm%3D%3D%29",
    );
  });

  it("also escapes the other characters encodeURIComponent leaves ( ! ' * )", () => {
    expect(encodeRestliValue("a!b'c*d")).toBe("a%21b%27c%2Ad");
  });

  it("does not double-encode: a literal % survives one round-trip", () => {
    // encodeURIComponent already escapes a literal `%` to `%25`; we must not
    // re-escape the `%` of our OWN escapes.
    expect(encodeRestliValue("100%(x)")).toBe("100%25%28x%29");
    expect(decodeURIComponent(encodeRestliValue("100%(x)"))).toBe("100%(x)");
  });

  it("round-trips the real urn exactly", () => {
    expect(decodeURIComponent(encodeRestliValue(REAL_URN))).toBe(REAL_URN);
  });
});

// ── NT-401: the same events page also says when each message was sent ─────────
// With a recipe-served `sentAtPath`, the probe keeps each message's time and
// side (never its text) so noticed can store the conversation's recent messages.
describe("extractConversationMessageEvents (NT-401)", () => {
  const SELF = "ACoAACself";
  const cfg = { ...eventsCfg, sentAtPath: "deliveredAt" };
  const timed = (senderUrn: string, deliveredAt: unknown) => ({ ...ev(senderUrn), deliveredAt });
  const page = (elements: unknown[]) => ({ data: { messengerMessagesByConversation: { elements } } });
  const self = "urn:li:fsd_profile:ACoAACself";
  const jane = "urn:li:fsd_profile:ACoAAAjane";

  it("returns each message's time and side, oldest first", () => {
    const events = extractConversationMessageEvents(
      page([timed(self, 1757947458642), timed(jane, 1757788200000), timed(self, 1757667600000)]),
      cfg,
      SELF,
    );
    expect(events).toEqual([
      { sentAt: "2025-09-12T09:00:00.000Z", direction: "sent" },
      { sentAt: "2025-09-13T18:30:00.000Z", direction: "received" },
      { sentAt: "2025-09-15T14:44:18.642Z", direction: "sent" },
    ]);
  });

  it("accepts a time given as an ISO string or a numeric string", () => {
    expect(extractConversationMessageEvents(page([timed(jane, "2025-09-13T18:30:00.000Z")]), cfg, SELF))
      .toEqual([{ sentAt: "2025-09-13T18:30:00.000Z", direction: "received" }]);
    expect(extractConversationMessageEvents(page([timed(jane, "1757788200000")]), cfg, SELF))
      .toEqual([{ sentAt: "2025-09-13T18:30:00.000Z", direction: "received" }]);
  });

  it("skips a time no LinkedIn message can have, such as epoch seconds read as milliseconds", () => {
    const events = extractConversationMessageEvents(
      page([timed(jane, 1757788200), timed(jane, "1999-12-31T00:00:00Z"), timed(jane, 1757788200000000)]),
      cfg,
      SELF,
    );
    expect(events).toEqual([]);
  });

  it("keeps a message newer than a slow device clock", () => {
    vi.useFakeTimers({ now: Date.UTC(2025, 8, 10) });
    try {
      expect(extractConversationMessageEvents(page([timed(jane, 1757788200000)]), cfg, SELF))
        .toEqual([{ sentAt: "2025-09-13T18:30:00.000Z", direction: "received" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a message with no sender or no usable time", () => {
    const events = extractConversationMessageEvents(
      page([timed("", 1757788200000), timed(jane, null), timed(jane, "soon"), timed(jane, -5), timed(self, 1757667600000)]),
      cfg,
      SELF,
    );
    expect(events).toEqual([{ sentAt: "2025-09-12T09:00:00.000Z", direction: "sent" }]);
  });

  it("returns nothing without a sentAtPath, an owner id or an events array", () => {
    const elements = [timed(self, 1757667600000)];
    expect(extractConversationMessageEvents(page(elements), eventsCfg, SELF)).toEqual([]);
    expect(extractConversationMessageEvents(page(elements), cfg, "")).toEqual([]);
    expect(extractConversationMessageEvents({}, cfg, SELF)).toEqual([]);
  });

  it("keeps the 20 most recent messages of a longer page", () => {
    const elements = Array.from({ length: 45 }, (_, index) => timed(index % 2 ? jane : self, 1757667600000 + index * 60_000));
    const events = extractConversationMessageEvents(page(elements), cfg, SELF);
    expect(events).toHaveLength(20);
    expect(events[0]!.sentAt).toBe(new Date(1757667600000 + 25 * 60_000).toISOString());
    expect(events.at(-1)!.sentAt).toBe(new Date(1757667600000 + 44 * 60_000).toISOString());
  });

  it("carries nothing but the time and the side", () => {
    const events = extractConversationMessageEvents(page([timed(jane, 1757788200000)]), cfg, SELF);
    expect(Object.keys(events[0]!).sort()).toEqual(["direction", "sentAt"]);
    expect(JSON.stringify(events)).not.toContain("SECRET");
  });
});
