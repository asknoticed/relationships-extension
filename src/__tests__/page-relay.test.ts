import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeMock } from "../../test/mocks/chrome";
import * as sw from "../service-worker";
import { HANDOFF_BLOCK_MS } from "../lib/page-relay-contract";

// NT-379: from 1.6.0 the extension never calls noticed itself. A signed-in
// asknoticed.com page does that work with its own session and hands results
// back over messaging, which needs no host permission.

const browser = () => (globalThis as unknown as { chrome: ChromeMock }).chrome;
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

const ACCOUNT_ID = "6f1c2b3a-0000-4000-8000-000000000001";
const account = { id: ACCOUNT_ID, displayName: "Test User" };
const ASK = "https://asknoticed.com";
const SYNC_URL = `${ASK}/x/sync?ext_id=test-extension-id&source=linkedin_extension`;

const recipe = {
  source: "linkedin_extension",
  ingestPath: "/api/linkedin/import/extension",
  networkLabel: "LinkedIn",
  targetOrigin: "https://network.example.com",
  listPathTemplate: "/api/connections?start={start}&count={count}",
  paginationParams: { pageSize: 2 },
  pacing: { maxPagesPerSession: 5, minDelayMs: 1, maxDelayMs: 2 },
  csrfRule: { header: "x-token", cookie: "tok" },
  fieldMap: {
    elementsPath: "elements",
    firstName: "m.firstName",
    lastName: "m.lastName",
    profileUrl: "m.publicIdentifier",
    headline: "m.headline",
  },
};

function page(origin = ASK, tabId = 7) {
  return { origin, url: `${origin}/connectors`, tab: { id: tabId } };
}

function send(message: unknown, sender: unknown = page()): Promise<any> {
  return new Promise((resolve) => {
    browser().runtime.onMessageExternal.dispatch(message, sender, resolve);
    setTimeout(() => resolve(undefined), 200);
  });
}

function pendingScan(id = "scan-1") {
  return {
    linkedin_extension: {
      id,
      source: "linkedin_extension",
      ingestPath: "/api/linkedin/import/extension",
      payload: { connections: [{ profileUrl: "a" }] },
      count: 1,
      accountKey: `id:${ACCOUNT_ID}`,
    },
  };
}

function failureReport(id: string, source = "linkedin_extension") {
  return { id, accountId: ACCOUNT_ID, origin: ASK, source, startedAt: 1_000, failedAt: 2_000, reason: "scan_timeout" };
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  fetchSpy = vi.fn(async () => {
    throw new Error("the extension must not call fetch here");
  });
  vi.stubGlobal("fetch", fetchSpy);
  sw.registerListenersForTest();
  await settle();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("account origin", () => {
  it("advertises the page relay capability", async () => {
    expect(await send({ type: "ping" })).toMatchObject({ ok: true, pageRelay: 1 });
  });

  it("uses asknoticed.com as the account origin in production, whichever noticed page paired", () => {
    (globalThis as any).__DEV__ = false;
    for (const origin of ["https://www.noticed.so", "https://app.noticed.so", "https://noticed.so", ASK, "https://www.asknoticed.com"]) {
      expect(sw.accountOriginForSender(origin), origin).toBe(ASK);
    }
    expect(sw.accountOriginForSender("http://localhost:3011")).toBeNull();
    expect(sw.accountOriginForSender("https://asknoticed.com.attacker.test")).toBeNull();
    (globalThis as any).__DEV__ = true;
    expect(sw.accountOriginForSender("http://localhost:3011")).toBe("http://localhost:3011");
  });

  it("stores asknoticed.com when a noticed.so page pairs", async () => {
    await send({ type: "pair", recipe, recipes: [recipe], account }, page("https://www.noticed.so"));
    await settle();
    expect((await browser().storage.local.get(null)).noticedOrigin).toBe(ASK);
  });

  it("moves a stored noticed.so origin and queued failure reports to asknoticed.com on update", async () => {
    await browser().storage.local.set({
      account,
      noticedOrigin: "https://www.noticed.so",
      failedScanReports: { linkedin_extension: { ...failureReport("r1"), origin: "https://www.noticed.so" } },
    });
    sw.registerListenersForTest();
    await settle();
    const state = await browser().storage.local.get(null);
    expect(state.noticedOrigin).toBe(ASK);
    expect((state.failedScanReports as any).linkedin_extension.origin).toBe(ASK);
  });

  it("moves the origin even when it finds a stale scan with no source on update", async () => {
    await browser().storage.local.set({
      account,
      noticedOrigin: "https://www.noticed.so",
      scanInProgress: true,
      scanStartedAt: Date.now() - 7 * 24 * 60 * 60 * 1000,
    });
    sw.registerListenersForTest();
    await settle();
    expect((await browser().storage.local.get(null)).noticedOrigin).toBe(ASK);
  });

  it("opens the toolbar's Connectors page on asknoticed.com", async () => {
    const create = vi.spyOn(browser().tabs, "create");
    await browser().storage.local.set({ noticedOrigin: "https://www.noticed.so" });
    browser().action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(create).toHaveBeenCalledWith({ url: `${ASK}/connectors` });
  });

  it("focuses the Connectors tab that recently asked for status instead of opening another", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK });
    await send({ type: "getOnboardingStatus" }, page(ASK, 42));
    const update = vi.spyOn(browser().tabs, "update");
    const create = vi.spyOn(browser().tabs, "create");
    vi.spyOn(browser().tabs, "get").mockResolvedValue({ id: 42, windowId: 3 } as any);
    browser().action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(update).toHaveBeenCalledWith(42, { active: true });
    expect(create).not.toHaveBeenCalled();
  });

  it("opens a new Connectors tab when the remembered one has closed", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK });
    await send({ type: "getOnboardingStatus" }, page(ASK, 42));
    vi.spyOn(browser().tabs, "get").mockRejectedValue(new Error("No tab with id: 42"));
    const create = vi.spyOn(browser().tabs, "create");
    browser().action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(create).toHaveBeenCalledWith({ url: `${ASK}/connectors` });
  });
});

describe("sync tabs", () => {
  it("opens the sync tab on asknoticed.com directly, without checking a session itself", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan() });
    const create = vi.spyOn(browser().tabs, "create");
    sw.registerListenersForTest();
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith({ url: SYNC_URL, active: false }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps a tracked sync tab by id, since Chrome hides its URL", async () => {
    await browser().storage.local.set({
      account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: { linkedin_extension: 5 },
    });
    vi.spyOn(browser().tabs, "get").mockResolvedValue({ id: 5 });
    const create = vi.spyOn(browser().tabs, "create");
    sw.registerListenersForTest();
    await settle();
    expect(create).not.toHaveBeenCalled();
  });

  it("reopens a sync tab that was closed", async () => {
    await browser().storage.local.set({
      account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: { linkedin_extension: 5 },
    });
    vi.spyOn(browser().tabs, "get").mockRejectedValue(new Error("No tab with id: 5"));
    const create = vi.spyOn(browser().tabs, "create");
    sw.registerListenersForTest();
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith({ url: SYNC_URL, active: false }));
  });

  it("closes a blocked sync tab and waits for a session before opening another", async () => {
    await browser().storage.local.set({
      account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: { linkedin_extension: 5 }, syncTabId: 5,
    });
    vi.spyOn(browser().tabs, "get").mockResolvedValue({ id: 5 });
    const remove = vi.spyOn(browser().tabs, "remove");
    const create = vi.spyOn(browser().tabs, "create");

    expect(await send({ type: "handoffBlocked", source: "linkedin_extension", reason: "signed_out" }, { origin: ASK, url: SYNC_URL, tab: { id: 5 } }))
      .toEqual({ ok: true });
    expect(remove).toHaveBeenCalledWith(5);
    const state = await browser().storage.local.get(null);
    expect(state.needs).toBe("noticed-signin");
    expect(state.syncTabIds).toEqual({});

    // Alarms and restarts do not reopen it while blocked.
    browser().alarms.onAlarm.dispatch({ name: "scan" });
    sw.registerListenersForTest();
    await settle();
    expect(create).not.toHaveBeenCalled();

    // A signed-in page for another account changes nothing.
    expect(await send({ type: "sessionAvailable", accountId: "someone-else" })).toEqual({ ok: false, error: "account_mismatch" });
    await settle();
    expect(create).not.toHaveBeenCalled();

    // A signed-in page for this account retries the upload.
    expect(await send({ type: "sessionAvailable", accountId: ACCOUNT_ID })).toEqual({
      ok: true, pendingFailureReports: 0, pendingScans: ["linkedin_extension"], needsRecipe: false,
    });
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith({ url: SYNC_URL, active: false }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses an account switch from its own sync tab and waits instead (review P1)", async () => {
    await browser().storage.local.set({
      account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: { linkedin_extension: 5 }, syncTabId: 5,
    });
    const remove = vi.spyOn(browser().tabs, "remove");
    const other = { id: "6f1c2b3a-0000-4000-8000-0000000000ff", displayName: "Someone Else" };
    expect(await send({ type: "pair", recipe, recipes: [recipe], account: other }, { origin: ASK, url: SYNC_URL, tab: { id: 5 } }))
      .toEqual({ ok: false, error: "account_mismatch" });
    const state = await browser().storage.local.get(null) as any;
    expect(state.account.id).toBe(ACCOUNT_ID);
    expect(state.pendingScans).toHaveProperty("linkedin_extension");
    expect(state.handoffBlockedAt).toBeTypeOf("number");
    expect(state.syncTabIds).toEqual({});
    expect(remove).toHaveBeenCalledWith(5);
  });

  it("still switches accounts when the person pairs from Connectors", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: { linkedin_extension: 5 } });
    const other = { id: "6f1c2b3a-0000-4000-8000-0000000000ff", displayName: "Someone Else" };
    expect(await send({ type: "pair", recipe, recipes: [recipe], account: other }, page(ASK, 42))).toEqual({ ok: true });
    expect(((await browser().storage.local.get(null)) as any).account.id).toBe(other.id);
  });

  it("refuses an account switch from a /x/sync page it no longer tracks, such as one Chrome restored", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: {} });
    const other = { id: "6f1c2b3a-0000-4000-8000-0000000000ff", displayName: "Someone Else" };
    expect(await send({ type: "pair", recipe, recipes: [recipe], account: other }, { origin: ASK, url: SYNC_URL, tab: { id: 77 } }))
      .toEqual({ ok: false, error: "account_mismatch" });
    const state = await browser().storage.local.get(null) as any;
    expect(state.account.id).toBe(ACCOUNT_ID);
    expect(state.pendingScans).toHaveProperty("linkedin_extension");
  });

  it("lets only Connectors and Setup claim the toolbar's tab slot", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, connectorsTab: { id: 42, seenAt: 1 } });
    await send({ type: "getOnboardingStatus" }, { origin: ASK, url: `${ASK}/integrations`, tab: { id: 50 } });
    expect(((await browser().storage.local.get(null)) as any).connectorsTab.id).toBe(42);
    await send({ type: "getOnboardingStatus" }, { origin: ASK, url: `${ASK}/setup/connectors`, tab: { id: 51 } });
    expect(((await browser().storage.local.get(null)) as any).connectorsTab.id).toBe(51);
  });

  it("closes a blocked /x/sync tab it no longer tracks", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: {} });
    const remove = vi.spyOn(browser().tabs, "remove");
    expect(await send({ type: "handoffBlocked", source: "linkedin_extension", reason: "signed_out" }, { origin: ASK, url: SYNC_URL, tab: { id: 77 } }))
      .toEqual({ ok: true });
    expect(remove).toHaveBeenCalledWith(77);
  });

  it("accepts a blocked-handoff report only from a sync page", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan() });
    expect(await send({ type: "handoffBlocked", source: "linkedin_extension", reason: "signed_out" }, page(ASK, 42)))
      .toEqual({ ok: false });
    expect(((await browser().storage.local.get(null)) as any).handoffBlockedAt ?? null).toBeNull();
  });

  it("listens to no tab events, so ordinary browsing never wakes it", async () => {
    const added = vi.spyOn(browser().tabs.onUpdated, "addListener");
    const removed = vi.spyOn(browser().tabs.onRemoved, "addListener");
    sw.registerListenersForTest();
    expect(added).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
  });

  it("does not let its own sync tab claim the toolbar's Connectors slot", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, syncTabIds: { linkedin_extension: 5 }, connectorsTab: { id: 42, seenAt: 1 } });
    await send({ type: "getOnboardingStatus" }, { origin: ASK, url: SYNC_URL, tab: { id: 5 } });
    expect(((await browser().storage.local.get(null)) as any).connectorsTab).toEqual({ id: 42, seenAt: 1 });
  });

  it("forgets every tab id when the browser starts, since Chrome reuses them (review P2)", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, syncTabIds: { linkedin_extension: 5 }, syncTabId: 5, connectorsTab: { id: 6, seenAt: Date.now() } });
    browser().runtime.onStartup.dispatch();
    await settle();
    const state = await browser().storage.local.get(null) as any;
    expect(state.syncTabIds).toEqual({});
    expect(state.syncTabId).toBeNull();
    expect(state.connectorsTab).toBeNull();
  });

  it("a signed-in page reopens only a sync that waited on sign-in (review P3)", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan(), syncTabIds: { linkedin_extension: 5 } });
    vi.spyOn(browser().tabs, "get").mockRejectedValue(new Error("No tab with id: 5"));
    const create = vi.spyOn(browser().tabs, "create");
    await send({ type: "sessionAvailable", accountId: ACCOUNT_ID });
    await settle();
    expect(create).not.toHaveBeenCalled();
  });

  it("tries a blocked handoff again after a day", async () => {
    const blockedAt = Date.now() - HANDOFF_BLOCK_MS - 1;
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan(), handoffBlockedAt: blockedAt });
    const create = vi.spyOn(browser().tabs, "create");
    sw.registerListenersForTest();
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith({ url: SYNC_URL, active: false }));
  });

  it("lifts the block when the page pairs again", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan(), handoffBlockedAt: Date.now() });
    const create = vi.spyOn(browser().tabs, "create");
    sw.registerListenersForTest();
    await settle();
    expect(create).not.toHaveBeenCalled();
    await send({ type: "pair", recipe, recipes: [recipe], account });
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith({ url: SYNC_URL, active: false }));
  });

  it("ignores a blocked-handoff report from a page that is not first-party", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, pendingScans: pendingScan() });
    expect(await send({ type: "handoffBlocked", source: "linkedin_extension", reason: "signed_out" }, page("https://attacker.test"))).toBeUndefined();
    expect((await browser().storage.local.get(null)).handoffBlockedAt).toBeUndefined();
  });
});

describe("failure reports", () => {
  it("never posts a failure report itself and hands it to a signed-in page", async () => {
    await browser().storage.local.set({
      account, noticedOrigin: ASK,
      failedScanReports: { linkedin_extension: failureReport("r1"), x_extension: failureReport("r2", "x_extension") },
    });
    browser().alarms.onAlarm.dispatch({ name: "scan-failure-report" });
    browser().alarms.onAlarm.dispatch({ name: "scan" });
    await send({ type: "getOnboardingStatus" });
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();

    const work = await send({ type: "getRelayWork", accountId: ACCOUNT_ID });
    expect(work.needsRecipe).toBe(false);
    expect(work.failureReports).toEqual([
      { id: "r1", accountId: ACCOUNT_ID, source: "linkedin_extension", startedAt: 1_000, failedAt: 2_000, reason: "scan_timeout" },
      { id: "r2", accountId: ACCOUNT_ID, source: "x_extension", startedAt: 1_000, failedAt: 2_000, reason: "scan_timeout" },
    ]);
    expect(await send({ type: "sessionAvailable", accountId: ACCOUNT_ID })).toMatchObject({ pendingFailureReports: 2 });
  });

  it("fails closed for another account", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, failedScanReports: { linkedin_extension: failureReport("r1") } });
    expect(await send({ type: "getRelayWork", accountId: "someone-else" })).toEqual({ failureReports: [], needsRecipe: false });
    expect(await send({ type: "getRelayWork" })).toEqual({ failureReports: [], needsRecipe: false });
  });

  it("deletes delivered reports and keeps the ones the page could not deliver", async () => {
    await browser().storage.local.set({
      account, noticedOrigin: ASK,
      failedScanReports: { linkedin_extension: failureReport("r1"), x_extension: failureReport("r2", "x_extension") },
    });
    expect(await send({ type: "relayDone", accountId: ACCOUNT_ID, failureReportIds: ["r1"], failed: [{ id: "r2", status: 401 }] }))
      .toEqual({ ok: true });
    expect((await browser().storage.local.get(null)).failedScanReports).toEqual({ x_extension: failureReport("r2", "x_extension") });

    // Not delivered twice.
    const work = await send({ type: "getRelayWork", accountId: ACCOUNT_ID });
    expect(work.failureReports.map((report: { id: string }) => report.id)).toEqual(["r2"]);
  });

  it("does not delete a newer report that replaced a delivered one", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, failedScanReports: { linkedin_extension: failureReport("r3") } });
    await send({ type: "relayDone", accountId: ACCOUNT_ID, failureReportIds: ["r1"] });
    expect((await browser().storage.local.get(null)).failedScanReports).toEqual({ linkedin_extension: failureReport("r3") });
  });

  it("refuses relayDone from another account", async () => {
    await browser().storage.local.set({ account, noticedOrigin: ASK, failedScanReports: { linkedin_extension: failureReport("r1") } });
    expect(await send({ type: "relayDone", accountId: "someone-else", failureReportIds: ["r1"] })).toEqual({ ok: false });
    expect((await browser().storage.local.get(null)).failedScanReports).toEqual({ linkedin_extension: failureReport("r1") });
  });
});

describe("recipe freshness", () => {
  it("asks the next page for a fresh recipe after a scan fails, and pairing clears the request", async () => {
    await send({ type: "pair", recipe, recipes: [recipe], account });
    await settle();
    await browser().storage.local.set({
      scanInProgress: true, scanSource: "linkedin_extension", scanAccountId: `id:${ACCOUNT_ID}`,
      scanPhaseIndex: 0, scanCursor: 0, scanItems: [], scanPhaseResults: { connLists: [], messages: [] },
      scanStartedAt: Date.now(),
    });
    vi.spyOn(browser().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    await expect(sw.continueScan({
      fetchImpl: async () => new Response("gone", { status: 404 }),
      sleep: async () => {},
    })).resolves.toMatchObject({ note: "refused" });
    expect((await send({ type: "getRelayWork", accountId: ACCOUNT_ID })).needsRecipe).toBe(true);

    await send({ type: "pair", recipe, recipes: [recipe], account });
    await settle();
    expect((await send({ type: "getRelayWork", accountId: ACCOUNT_ID })).needsRecipe).toBe(false);
  });

  it("scans with the paired recipe and never fetches one from noticed", async () => {
    const targets: string[] = [];
    await send({ type: "pair", recipe, recipes: [recipe], account });
    await settle();
    vi.spyOn(browser().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    await expect(sw.runScan("linkedin_extension", {
      fetchImpl: (async (url: string) => {
        targets.push(url);
        return Response.json({ elements: [] });
      }) as unknown as typeof fetch,
      sleep: async () => {},
    })).resolves.toMatchObject({ ok: true });
    expect(targets.length).toBeGreaterThan(0);
    for (const url of targets) expect(new URL(url).origin).toBe(recipe.targetOrigin);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("no noticed requests", () => {
  it("makes no request outside the recipe's target over a full cycle", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push(url);
      return Response.json({ elements: [] });
    }));
    vi.spyOn(browser().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    vi.spyOn(browser().permissions, "contains").mockResolvedValue(true);

    // Pair from each first-party host, scan, fail, relay, and wake on every trigger.
    await send({ type: "pair", recipe, recipes: [recipe], account }, page("https://www.noticed.so"));
    await send({ type: "pair", recipe, recipes: [recipe], account });
    await settle(100);
    await browser().storage.local.set({ failedScanReports: { linkedin_extension: failureReport("r1") }, lastScanAttemptBySource: {} });
    for (const name of ["scan", "scan-failure-report", "handoff-retry", "scan-tick"]) browser().alarms.onAlarm.dispatch({ name });
    browser().cookies.onChanged.dispatch({ removed: false, cookie: { name: "__Secure-authjs.session-token", domain: "www.noticed.so" }, cause: "explicit" });
    browser().cookies.onChanged.dispatch({ removed: false, cookie: { name: "__Secure-authjs.session-token", domain: "asknoticed.com" }, cause: "explicit" });
    await send({ type: "getOnboardingStatus" });
    await send({ type: "sessionAvailable", accountId: ACCOUNT_ID });
    await send({ type: "getRelayWork", accountId: ACCOUNT_ID });
    await send({ type: "handoffBlocked", source: "linkedin_extension", reason: "signed_out" }, { origin: ASK, url: SYNC_URL, tab: { id: 5 } });
    browser().runtime.onMessage.dispatch({ type: "getStatus" }, {}, () => {});
    browser().runtime.onMessage.dispatch({ type: "getSyncHistory" }, {}, () => {});
    browser().runtime.onInstalled.dispatch({ reason: "update", previousVersion: "1.5.0" });
    sw.registerListenersForTest();
    await settle(200);

    expect(seen.length).toBeGreaterThan(0); // the scan really ran
    for (const url of seen) expect(new URL(url).origin, url).toBe(recipe.targetOrigin);
  });
});
