import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeMock } from "../../test/mocks/chrome";
import {
  closeHistorySession, historyAllowance, historyConfig, historyReadiness, newHistoryState, refreshHistoryState,
  type KnownConnections, type LinkedInHistoryOutbox, type LinkedInHistoryState,
} from "../lib/linkedin-history";
import * as sw from "../service-worker";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const SYNC_EVERY = 3 * DAY;
const SOURCE = "linkedin_extension";
const SELF = "ACoAAself";
const account = { id: "acct-1" };
const page = { origin: "https://asknoticed.com", url: "https://asknoticed.com/connectors" };

const history = {
  firstPageTemplate: "/older?self={self}&before={now}",
  nextPageTemplate: "/older?self={self}&cursor={cursor}",
  elementsPath: "older.elements",
  nextCursorPath: "older.next",
  degreePath: "member.distance",
  firstDegree: "DISTANCE_1",
  sinceDays: 1095,
  maxRequestsPerDay: 50,
  maxListPagesPerDay: 2,
  minDelayMs: 4_000,
  maxDelayMs: 12_000,
  fullConnectionsEveryDays: 14,
};
const PAGE_SIZE = 2;
const plainRecipe = {
  source: SOURCE,
  ingestPath: "/api/linkedin/import/extension",
  targetOrigin: "https://network.example.com",
  listPathTemplate: "/connections?start={start}&count={count}",
  paginationParams: { pageSize: PAGE_SIZE },
  pacing: { maxPagesPerSession: 100, minDelayMs: 0, maxDelayMs: 0 },
  csrfRule: { header: "x-token", cookie: "tok" },
  ownerAccountSource: { listPathTemplate: "/me", idPath: "id", usernamePath: "handle", sessionCookie: "session" },
  fieldMap: {
    elementsPath: "elements", firstName: "f", lastName: "l", profileUrl: "handle", headline: "h", externalId: "urn",
  },
  messages: {
    listPathTemplate: "/recent?self={self}",
    pageSize: 100,
    messageFieldMap: {
      mode: "participantConversations", elementsPath: "recent", participantsPath: "people",
      participantSelfIdPath: "id", participantHandlePath: "url", lastActivityAtPath: "at", groupChatPath: "group",
    },
    messageEvents: {
      urlTemplate: "/messages?c={conversationUrn}", conversationUrnPath: "urn", elementsPath: "messages",
      senderIdPath: "from", sentAtPath: "sentAt", maxConversations: 150, jitterMinMs: 0, jitterMaxMs: 0,
    },
  },
};
const recipe = { ...plainRecipe, messages: { ...plainRecipe.messages, history } };

const urnOf = (id: string) => `urn:li:fsd_profile:ACoAA${id}`;
const person = (id: string) => ({ f: id, l: "X", h: "", handle: id, urn: urnOf(id) });

type Chat = { id: string; at: number; first?: boolean; group?: boolean };

/** A fake LinkedIn that records every request. */
class Network {
  requests: Array<{ path: string; at: number }> = [];
  connections = Array.from({ length: 60 }, (_, i) => `p${i}`);
  older: Chat[] = [];
  perPage = 20;
  owner = SELF;
  respond?: (path: string) => Response | undefined | Promise<Response | undefined>;
  constructor(readonly clock: { now: number }) {}

  paths(prefix: string) { return this.requests.map((r) => r.path).filter((path) => path.startsWith(prefix)); }

  fetch = (async (input: string) => {
    const url = new URL(input);
    const path = url.pathname + url.search;
    this.requests.push({ path, at: this.clock.now });
    const special = await this.respond?.(path);
    if (special) return special;
    return new Response(JSON.stringify(this.body(url)));
  }) as unknown as typeof fetch;

  private body(url: URL): unknown {
    if (url.pathname === "/me") return { id: this.owner, handle: "me" };
    if (url.pathname === "/connections") {
      const start = Number(url.searchParams.get("start"));
      return { elements: this.connections.slice(start, start + PAGE_SIZE).map(person) };
    }
    if (url.pathname === "/recent") return { recent: [] };
    if (url.pathname === "/older") {
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const next = from + this.perPage;
      return { older: {
        elements: this.older.slice(from, next).map((chat) => ({
          urn: `urn:chat:${chat.id}`, at: chat.at, group: chat.group ?? false,
          people: [
            { id: SELF, url: "https://www.linkedin.com/in/me", member: { distance: "SELF" } },
            { id: urnOf(chat.id), url: `https://www.linkedin.com/in/ACoAA${chat.id}`,
              member: { distance: chat.first === false ? "DISTANCE_2" : "DISTANCE_1" } },
          ],
        })),
        ...(next < this.older.length ? { next: String(next) } : {}),
      } };
    }
    if (url.pathname === "/messages") {
      const id = url.searchParams.get("c")!.replace("urn:chat:", "");
      const at = this.older.find((chat) => chat.id === id)!.at;
      return { messages: [
        { from: SELF, sentAt: at - HOUR, body: "SECRET" },
        { from: urnOf(id), sentAt: at, body: "SECRET" },
      ] };
    }
    throw new Error(`unexpected ${url}`);
  }
}

const chrome = () => (globalThis as unknown as { chrome: ChromeMock }).chrome;
const stored = () => chrome().storage.local.get(null) as Promise<Record<string, any>>;
const send = (message: unknown) => new Promise<any>((resolve) => chrome().runtime.onMessageExternal.dispatch(message, page, resolve));

let clock: { now: number };
let network: Network;

const deps = () => ({
  fetchImpl: network.fetch, sleep: async (ms: number) => { clock.now += ms; }, nowMs: () => clock.now,
});
const drive = (mayStart = true) => sw.driveLinkedInHistory({ ...deps(), mayStart });

async function sync() {
  const result = await sw.runScan(SOURCE, { ...deps(), jitter: () => 0 });
  expect(result.ok).toBe(true);
  const { pendingScans } = await stored();
  return pendingScans[SOURCE];
}
async function confirm() {
  const { pendingScans } = await stored();
  expect(await send({ type: "syncConfirmed", source: SOURCE, accountId: account.id, scanId: pendingScans[SOURCE].id })).toEqual({ ok: true });
}
/** Two confirmed syncs: one whole, one from the top. History may then start. */
async function ready() {
  await sync(); await confirm();
  clock.now += 3 * DAY;
  await sync(); await confirm();
  network.requests = [];
}

beforeEach(async () => {
  clock = { now: Date.UTC(2026, 11, 28) };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  network = new Network(clock);
  network.older = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, at: clock.now - (40 + i) * DAY }));
  sw.registerListenersForTest();
  vi.spyOn(chrome().cookies, "get").mockImplementation(async ({ name }) => ({ name, value: "v" }));
  vi.spyOn(chrome().permissions, "contains").mockResolvedValue(true);
  await chrome().storage.local.set({
    recipe, recipes: { [SOURCE]: recipe }, account, noticedOrigin: "https://asknoticed.com",
  });
});

const known = (connections: number, credit = 1_000): KnownConnections => ({
  accountKey: "a", ownerId: SELF, members: {}, fullAt: 0, fullPages: Math.ceil(connections / 40), credit,
});
const config = historyConfig(history)!;

describe("history rules", () => {
  it.each([[1_300, 8], [3_600, 23], [6_300, 41], [30_000, 50]])("a network of %i spends %i requests a day", (size, budget) => {
    expect(historyAllowance(known(size), config, SYNC_EVERY, 1)).toBe(budget);
  });

  it("never spends more than partial reads saved, and a small network waits for enough", () => {
    expect(historyAllowance(known(6_300, 10), config, SYNC_EVERY, 1)).toBe(10);
    expect(historyAllowance(known(6_300, 2), config, SYNC_EVERY, 1)).toBe(0);
    expect(historyAllowance(known(200), config, SYNC_EVERY, 1)).toBe(0);
    expect(historyAllowance(known(200), config, SYNC_EVERY, 4)).toBe(3);
  });

  it("the recipe can lower the limits but never raise them, and a malformed block turns history off", () => {
    expect(historyConfig({ ...history, maxRequestsPerDay: 500, maxListPagesPerDay: 9, minDelayMs: 1, maxDelayMs: 2 }))
      .toMatchObject({ maxRequestsPerDay: 50, maxListPagesPerDay: 2, minDelayMs: 4_000, maxDelayMs: 4_000 });
    expect(historyConfig(undefined)).toBeNull();
    expect(historyConfig({ ...history, nextPageTemplate: "/older" })).toBeNull();
    expect(historyConfig({ ...history, firstPageTemplate: "https://evil.example/x" })).toBeNull();
    expect(historyConfig({ ...history, sinceDays: "3" })).toBeNull();
  });

  it("pauses 1, 3 and 7 days, then turns off until the resume key changes; a clean session resets it", () => {
    let state: LinkedInHistoryState = newHistoryState("a", SELF, "k1");
    const session = { startedAt: 0, budget: 8, requests: 2, listPages: 1, conversations: 0 };
    for (const days of [1, 3, 7]) {
      state = closeHistorySession({ ...state, session }, 100, { error: "http_429" }).state;
      expect(state).toMatchObject({ off: false, pausedUntil: 100 + days * DAY, session: null });
    }
    expect(closeHistorySession({ ...state, session }, 100, "abandoned").state).toMatchObject({ failures: 3 });
    expect(closeHistorySession({ ...state, session }, 100, "completed").state).toMatchObject({ failures: 0, pausedUntil: null });
    const off = closeHistorySession({ ...state, session }, 100, { error: "http_429" });
    expect(off.state).toMatchObject({ off: true, pausedUntil: null });
    expect(off.report).toMatchObject({ off: true, error: "http_429" });
    expect(historyReadiness(off.state, known(6_300), config, SYNC_EVERY, 90 * DAY)).toBeNull();
    const on = refreshHistoryState(off.state, { ...config, resumeKey: "k2" });
    expect(historyReadiness(on, known(6_300), config, SYNC_EVERY, 90 * DAY)).toEqual({ action: "start", budget: 41 });
  });
});

describe("connections list", () => {
  it("is read whole first, then only down to the first known person, and whole again after two weeks", async () => {
    const first = await sync();
    expect(first.payload.connections).toHaveLength(60);
    expect(first.payload.connectionsTotal).toBe(60);
    const whole = network.paths("/connections").length;
    await confirm();

    network.requests = [];
    network.connections.unshift("new1", "new2", "new3");
    clock.now += 3 * DAY;
    const second = await sync();
    expect(network.paths("/connections")).toHaveLength(2);
    expect(second.payload.connections.map((c: { externalId: string }) => c.externalId)).toEqual(
      ["new1", "new2", "new3", "p0"].map(urnOf));
    // The size noticed shows stays the whole network's.
    expect(second.payload.connectionsTotal).toBe(63);
    expect(second.count).toBe(63);
    await confirm();
    expect((await stored()).linkedinConnections.credit).toBe(whole - 2);

    network.requests = [];
    clock.now += 14 * DAY;
    await sync();
    expect(network.paths("/connections").length).toBeGreaterThanOrEqual(31);
  });

  it("people from an upload noticed never confirmed are read again", async () => {
    await sync(); await confirm();
    clock.now += 3 * DAY;
    network.connections.unshift("new1", "new2");
    await sync();
    clock.now += 3 * DAY;
    const again = await sync();
    expect(again.payload.connections.map((c: { externalId: string }) => c.externalId)).toContain(urnOf("new1"));
  });

  it("a whole read LinkedIn cut short forgets nobody and is tried again", async () => {
    await ready();
    const before = (await stored()).linkedinConnections;
    clock.now += 14 * DAY;
    const all = network.connections;
    network.connections = all.slice(0, 5);
    await sync(); await confirm();
    expect((await stored()).linkedinConnections).toMatchObject({ fullAt: before.fullAt, fullPages: before.fullPages, members: before.members });
    network.connections = all;
    network.requests = [];
    clock.now += 3 * DAY;
    expect((await sync()).payload.connections).toHaveLength(60);
  });

  it("names the whole size when the block is removed after a partial read", async () => {
    await ready();
    const state = await stored();
    clock.now += 3 * DAY;
    // The scan stops after its connections; a pair without the block lands; it resumes.
    await sw.runScan(SOURCE, { ...deps(), jitter: () => 0, fetchImpl: (async (input: string) => {
      const path = new URL(input).pathname;
      if (path === "/recent") throw new TypeError("stopped");
      return network.fetch(input);
    }) as unknown as typeof fetch }).catch(() => undefined);
    await chrome().storage.local.set({ recipe: plainRecipe, recipes: { [SOURCE]: plainRecipe } });
    await sw.continueScan({ ...deps(), jitter: () => 0 });
    const upload = (await stored()).pendingScans[SOURCE];
    expect(upload.payload.connections).toHaveLength(2);
    expect(upload.payload.connectionsTotal).toBe(Object.keys(state.linkedinConnections.members).length);
  });

  it("sends a renamed person's current handle", async () => {
    await ready();
    await drive();
    network.respond = (path) => path.startsWith("/connections?start=0")
      ? new Response(JSON.stringify({ elements: [{ ...person("p0"), handle: "renamed" }, person("p1")] })) : undefined;
    clock.now += 3 * DAY;
    expect((await sync()).payload.memberHandles).toMatchObject({ ACoAAp0: "renamed", ACoAAp1: "p1" });
  });

  it("is read whole on every sync once history is finished or turned off", async () => {
    await ready();
    const { linkedinConnections } = await stored();
    for (const end of [{ finished: true }, { off: true }]) {
      await chrome().storage.local.set({
        linkedinHistory: { ...newHistoryState(linkedinConnections.accountKey, SELF), ...end },
      });
      network.requests = [];
      const result = await sync();
      expect(result.payload.connections).toHaveLength(60);
    }
  });
});

describe("a session", () => {
  it("reads older chats within its budget, paced, and the next sync delivers them without text", async () => {
    await ready();
    await drive();
    const state = await stored();
    const report = (state.linkedinHistoryOutbox as LinkedInHistoryOutbox).sessions[0]!;
    // 60 people is 31 pages: 31 × (1/3 − 1/14) − 1/3 = 7 a day.
    expect(network.requests).toHaveLength(7);
    expect(report).toMatchObject({ requests: 7, listPages: 1, conversations: 5 });
    expect(network.requests.filter((r) => r.path === "/me")).toHaveLength(1);
    const gaps = network.requests.slice(1).map((r, i) => r.at - network.requests[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(4_000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(12_000);

    clock.now += 3 * DAY;
    const upload = await sync();
    expect(upload.payload.messages).toHaveLength(5);
    expect(upload.payload.messages[0]).toEqual({
      counterpartProfileUrl: "https://www.linkedin.com/in/ACoAAp0",
      lastMessageAt: new Date(network.older[0]!.at).toISOString(),
      direction: "received",
      had_reply: true,
      events: [
        { sentAt: new Date(network.older[0]!.at - HOUR).toISOString(), direction: "sent" },
        { sentAt: new Date(network.older[0]!.at).toISOString(), direction: "received" },
      ],
    });
    expect(upload.payload.memberHandles).toMatchObject({ ACoAAp0: "p0" });
    expect(upload.payload.history.sessions).toEqual([report]);
    expect(JSON.stringify(await stored())).not.toContain("SECRET");
    await confirm();
    expect((await stored()).linkedinHistoryOutbox).toMatchObject({ messages: [], sessions: [] });
  });

  it("runs once a day and continues from the saved position", async () => {
    await ready();
    await drive();
    clock.now += 23 * HOUR;
    await drive();
    expect(network.requests).toHaveLength(7);
    clock.now += 2 * HOUR;
    await drive();
    const read = network.paths("/messages");
    expect(new Set(read).size).toBe(read.length);
    expect(read[5]).toContain("p5");
    // The list is not read again while chats from it are waiting.
    expect(network.paths("/older")).toHaveLength(1);
  });

  it("closed midway: resumes within the hour inside the same budget, else goes on the next day", async () => {
    await ready();
    // A torn-down worker is a promise that never settles; a new module instance takes over.
    vi.resetModules();
    const old = await import("../service-worker");
    void old.driveLinkedInHistory({ ...deps(), mayStart: true,
      fetchImpl: ((input: string) => network.requests.length >= 4 ? new Promise(() => {}) : network.fetch(input)) as typeof fetch });
    await vi.waitFor(async () => expect((await stored()).linkedinHistory.session.requests).toBe(5));
    vi.resetModules();
    const fresh = await import("../service-worker");
    clock.now += 60_000;
    await fresh.driveLinkedInHistory(deps());
    let state = await stored();
    expect(state.linkedinHistory.session).toBeNull();
    // The abandoned request was counted although it never got an answer.
    expect(state.linkedinHistoryOutbox.sessions[0].requests).toBe(7);
    expect(network.requests).toHaveLength(6);

    // The next day: closed again, and reopened a day later.
    clock.now += 25 * HOUR;
    await chrome().storage.local.set({ linkedinHistory: { ...state.linkedinHistory,
      session: { startedAt: clock.now, budget: 7, requests: 2, listPages: 0, conversations: 0 }, lastRequestAt: clock.now } });
    clock.now += 25 * HOUR;
    await fresh.driveLinkedInHistory({ ...deps(), mayStart: true });
    state = await stored();
    expect(state.linkedinHistoryOutbox.sessions).toHaveLength(3);
    const read = network.paths("/messages");
    expect(new Set(read).size).toBe(read.length);
  });

  it.each([
    ["http_429", () => new Response("", { status: 429 })],
    ["json", () => new Response("<html>")],
    ["messages_shape", () => new Response("{}")],
    ["network", () => { throw new TypeError("offline"); }],
  ])("stops at the first LinkedIn error (%s) and pauses a day", async (code, answer) => {
    await ready();
    network.respond = (path) => path.startsWith("/messages") ? answer() : undefined;
    await drive();
    expect(network.paths("/messages")).toHaveLength(1);
    const state = await stored();
    expect(state.linkedinHistory).toMatchObject({ failures: 1, session: null, pausedUntil: clock.now + DAY });
    expect(state.linkedinHistoryOutbox.sessions[0].error).toBe(code);
    // The regular sync is untouched: no failure shown, no retry.
    expect(state.scanFailures?.[SOURCE]).toBeUndefined();
    network.respond = undefined;
    network.requests = [];
    await drive();
    expect(network.requests).toHaveLength(0);
  });

  it("reads first-degree chats first, skips groups, and stops at three years", async () => {
    const at = (days: number) => clock.now - days * DAY;
    network.older = [
      { id: "far", at: at(40), first: false }, { id: "group", at: at(41), group: true }, { id: "near", at: at(42) },
      { id: "ancient", at: at(1_200) }, { id: "never", at: at(1_300) },
    ];
    network.perPage = 4;
    await ready();
    await drive();
    expect(network.paths("/messages").map((path) => path.split("chat:")[1] ?? path.split("chat%3A")[1])).toEqual(["near", "far"]);
    expect(network.paths("/older")).toHaveLength(1);
    expect((await stored()).linkedinHistory.finished).toBe(true);
  });

  it("treats several chats in a row without a usable message as a changed answer, and keeps them", async () => {
    await ready();
    network.respond = (path) => path.startsWith("/messages")
      ? new Response(JSON.stringify({ messages: [{ from: SELF, movedSentAt: 1 }] })) : undefined;
    await drive();
    const { linkedinHistory, linkedinHistoryOutbox } = await stored();
    expect(network.paths("/messages")).toHaveLength(3);
    expect(linkedinHistoryOutbox.sessions[0].error).toBe("messages_shape");
    expect(linkedinHistory.queue).toHaveLength(20);
  });

  it("one unreadable chat is skipped", async () => {
    await ready();
    network.respond = (path) => path.startsWith("/messages") && path.endsWith("p0")
      ? new Response(JSON.stringify({ messages: [] })) : undefined;
    await drive();
    const { linkedinHistoryOutbox } = await stored();
    expect(linkedinHistoryOutbox.sessions[0].error).toBeUndefined();
    expect(linkedinHistoryOutbox.messages).toHaveLength(4);
  });

  it("stops when an old list token answers with a page that goes no further back", async () => {
    network.older = network.older.map((chat) => ({ ...chat, group: true }));
    await ready();
    const first = network.older.slice(0, 20);
    network.respond = (path) => {
      if (!path.includes("cursor=")) return undefined;
      return new Response(JSON.stringify({ older: { next: "again", elements: first.map((chat) => ({
        urn: `urn:chat:${chat.id}`, at: chat.at, group: true, people: [] })) } }));
    };
    await drive();
    expect((await stored()).linkedinHistoryOutbox.sessions[0].error).toBe("list_loop");
  });

  it("keeps the messages for the next sync when noticed could not save them", async () => {
    await ready();
    await drive();
    clock.now += 3 * DAY;
    const upload = await sync();
    await send({ type: "syncConfirmed", source: SOURCE, accountId: account.id, scanId: upload.id, messagesSaved: false });
    expect((await stored()).linkedinHistoryOutbox.messages).toHaveLength(5);
    clock.now += 3 * DAY;
    expect((await sync()).payload.messages).toHaveLength(5);
  });

  it("delivers what was already read after the block is removed", async () => {
    await ready();
    await drive();
    await chrome().storage.local.set({ recipe: plainRecipe, recipes: { [SOURCE]: plainRecipe } });
    clock.now += 3 * DAY;
    expect((await sync()).payload.messages).toHaveLength(5);
    await confirm();
    clock.now += 3 * DAY;
    expect((await sync()).payload).not.toHaveProperty("history");
  });

  it("never uploads one LinkedIn account's chats under another", async () => {
    await ready();
    await drive();
    network.owner = "ACoAAother";
    clock.now += 3 * DAY;
    const upload = await sync();
    expect(upload.payload.ownerAccount.memberId).toBe("ACoAAother");
    expect(upload.payload.messages).toHaveLength(0);
    expect(upload.payload.connections).toHaveLength(60);
  });

  it("does not start after a sync LinkedIn refused, even with no stored failure", async () => {
    await ready();
    await chrome().storage.local.set({ lastScanAttemptBySource: { [SOURCE]: clock.now + 1_000 } });
    clock.now += HOUR;
    await drive();
    expect(network.requests).toHaveLength(0);
  });

  it("sends nothing to another LinkedIn account beyond asking who is signed in", async () => {
    await ready();
    network.owner = "ACoAAother";
    await drive();
    expect(network.requests.map((r) => r.path)).toEqual(["/me"]);
  });

  it("does not start while a sync is due, pending or failed, or when LinkedIn is signed out", async () => {
    await ready();
    const base = await stored();
    for (const block of [
      { pendingScans: { [SOURCE]: { source: SOURCE } } }, { scanFailures: { [SOURCE]: { message: "x" } } },
      { scanInProgress: true }, { lastScanBySource: { [SOURCE]: { at: clock.now - 4 * DAY, count: 1 } } },
    ]) {
      await chrome().storage.local.set(block);
      await drive();
      await chrome().storage.local.set({ pendingScans: {}, scanFailures: {}, scanInProgress: false, lastScanBySource: base.lastScanBySource });
    }
    vi.mocked(chrome().cookies.get).mockResolvedValue(null);
    await drive();
    expect(network.requests).toHaveLength(0);
  });

  it("stops when the recipe no longer carries the block", async () => {
    await ready();
    let count = 0;
    network.respond = async (path) => {
      if (path.startsWith("/messages") && ++count === 2) {
        await chrome().storage.local.set({ recipe: plainRecipe, recipes: { [SOURCE]: plainRecipe } });
      }
      return undefined;
    };
    await drive();
    expect(count).toBe(2);
    await drive(false);
    expect((await stored()).linkedinHistory.session).toBeNull();
  });

  it("pairing another noticed account drops everything history kept", async () => {
    await ready();
    await drive();
    await send({ type: "pair", recipe, recipes: [recipe], account: { id: "acct-2" } });
    expect(await stored()).toMatchObject({ linkedinHistory: null, linkedinHistoryOutbox: null, linkedinConnections: null });
    // Pairing also starts the new account's first sync; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

it("over 14 days sends no more requests than syncs without the block, and at most 50 history requests a day", async () => {
  network.connections = Array.from({ length: 200 }, (_, i) => `p${i}`);
  network.older = Array.from({ length: 600 }, (_, i) => ({ id: `q${i}`, at: clock.now - (40 + i) * DAY }));
  await chrome().storage.local.set({ recipe: plainRecipe, recipes: { [SOURCE]: plainRecipe } });
  await sync(); await confirm();
  const perSync = network.requests.length;
  await chrome().storage.local.set({ recipe, recipes: { [SOURCE]: recipe } });
  clock.now += 3 * DAY;
  await sync(); await confirm();
  network.requests = [];
  for (let day = 1; day <= 15; day++) {
    clock.now += DAY;
    if (day % 3 === 0) { await sync(); await confirm(); }
    const before = network.requests.length;
    await drive();
    expect(network.requests.length - before).toBeLessThanOrEqual(50);
  }
  const read = network.paths("/older").length + network.paths("/messages").length;
  expect(read).toBeGreaterThan(200);
  expect(network.requests.length).toBeLessThanOrEqual(5 * perSync);
});

it("people without the block send exactly the same requests, uploads and stored data as before", async () => {
  await chrome().storage.local.set({ recipe: plainRecipe, recipes: { [SOURCE]: plainRecipe } });
  const runs: string[][] = [];
  for (let i = 0; i < 2; i++) {
    network.requests = [];
    const upload = await sync();
    expect(Object.keys(upload.payload).sort()).toEqual(["chromeScanStartedAt", "connections", "messages", "ownerAccount", "source"]);
    expect(upload).not.toHaveProperty("connectionsRead");
    await confirm();
    await drive();
    runs.push(network.requests.map((r) => r.path));
    clock.now += 3 * DAY;
  }
  expect(runs[0]).toEqual(runs[1]);
  expect(runs[0]!.filter((path) => path.startsWith("/connections"))).toHaveLength(31);
  expect(runs[0]!.some((path) => path.startsWith("/older"))).toBe(false);
  const state = await stored();
  for (const key of ["linkedinHistory", "linkedinHistoryOutbox", "linkedinConnections"]) expect(state[key] ?? null).toBeNull();
});
