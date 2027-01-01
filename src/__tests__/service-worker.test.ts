import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeMock } from "../../test/mocks/chrome";
import { RECIPE_PATH } from "../lib/recipe-source";
import * as sw from "../service-worker";
import { chatEvent } from "../lib/__tests__/fixtures/x-chat";

// The chrome mock is installed per-test by test/setup.ts (globalThis.chrome).
function getChrome(): ChromeMock {
  return (globalThis as unknown as { chrome: ChromeMock }).chrome;
}

const recipe = {
  source: "linkedin_extension",
  ingestPath: "/api/linkedin/import/extension",
  networkLabel: "LinkedIn",
  targetOrigin: "https://network.example.com",
  listPathTemplate: "/api/connections?start={start}&count={count}",
  paginationParams: { pageSize: 2 },
  pacing: { maxPagesPerSession: 5, minDelayMs: 10, maxDelayMs: 20 },
  csrfRule: { header: "x-token", cookie: "tok" },
  fieldMap: {
    elementsPath: "elements",
    firstName: "m.firstName",
    lastName: "m.lastName",
    profileUrl: "m.publicIdentifier",
    headline: "m.headline",
    connectedOn: "createdAt",
  },
  excludeSources: ["linkedin_export"],
};

const xRecipe = {
  ...recipe,
  source: "x",
  ingestPath: "/api/x/import/extension",
  networkLabel: "X",
  targetOrigin: "https://x.example.com",
};

// The finished payload for the (messages-free) LinkedIn fixture is
// pendingScans.linkedin_extension.payload.connections.
function pendingConns(stored: Record<string, unknown>): Array<Record<string, unknown>> {
  const ps = stored.pendingScans as
    | Record<string, { payload?: { connections?: Array<Record<string, unknown>> } }>
    | undefined;
  return ps?.linkedin_extension?.payload?.connections ?? [];
}

// In-flight checkpoint as runScan would initialize it (single connection phase).
function inProgress(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scanInProgress: true,
    scanSource: "linkedin_extension",
    scanPhaseIndex: 0,
    scanCursor: 0,
    scanItems: [],
    scanPhaseResults: { connLists: [], messages: [] },
    scanStartedAt: Date.now(),
    ...extra,
  };
}

const account = { id: "acct-1", displayName: "Test User" };

describe("source owner binding", () => {
  it("queues a terminal scan's failure report with its original timing for a signed-in page to deliver", async () => {
    const chrome = getChrome();
    sw.registerListeners();
    const accountId = "a4d15fea-9f45-4ed8-9115-dde4ec3cd97e";
    const startedAt = Date.now() - 20_000;
    const origin = "https://asknoticed.com";
    const report = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", report);
    await chrome.storage.local.set({
      recipe: { ...recipe, ownerAccountSource: { listPathTemplate: "/me", idPath: "id", usernamePath: "handle" } },
      account: { id: accountId }, noticedOrigin: origin, ...inProgress({ scanStartedAt: startedAt }),
    });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("provider unavailable"));
    await expect(sw.continueScan({ fetchImpl })).resolves.toMatchObject({ note: "source-account-failed" });
    chrome.alarms.onAlarm.dispatch({ name: "scan-failure-report" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The extension never posts it itself (NT-379).
    expect(report).not.toHaveBeenCalled();

    const work = await new Promise<any>((resolve) => chrome.runtime.onMessageExternal.dispatch(
      { type: "getRelayWork", accountId }, { origin }, resolve));
    expect(work.needsRecipe).toBe(true);
    expect(work.failureReports).toEqual([{ id: expect.any(String), accountId, source: "linkedin_extension", startedAt, failedAt: expect.any(Number), reason: "account_unavailable" }]);
    expect(work.failureReports[0].failedAt).toBeGreaterThan(startedAt);

    // An undelivered report stays; a delivered one is removed.
    const id = work.failureReports[0].id;
    await new Promise((resolve) => chrome.runtime.onMessageExternal.dispatch(
      { type: "relayDone", accountId, failureReportIds: [], failed: [{ id, status: 503 }] }, { origin }, resolve));
    expect(Object.keys((await chrome.storage.local.get(null)).failedScanReports as object)).toEqual(["linkedin_extension"]);
    await new Promise((resolve) => chrome.runtime.onMessageExternal.dispatch(
      { type: "relayDone", accountId, failureReportIds: [id] }, { origin }, resolve));
    expect((await chrome.storage.local.get(null)).failedScanReports).toEqual({});
  });
  it.each(["transport", "json", "session", "session-bound"])("terminates owner %s failures and records a recoverable error", async (mode) => {
    const chrome=getChrome(); sw.registerListeners();
    await chrome.storage.local.set({recipe:{...recipe,ownerAccountSource:{listPathTemplate:"/me",idPath:"id",usernamePath:"handle",...(mode.startsWith("session")?{sessionCookie:"session"}:{})}},account,...inProgress()});
    vi.spyOn(chrome.cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    let checks=0;
    if(mode.startsWith("session"))vi.mocked(chrome.cookies.get).mockImplementation(async({name})=>{if(name==="session" && (++checks>1 || mode==="session"))throw new Error("cookie service unavailable");return {name,value:"abc"};});
    const fetchImpl=vi.fn(async()=>{if(mode==="transport")throw new TypeError("offline");return new Response("invalid-json");});
    await expect(sw.continueScan({fetchImpl:fetchImpl as typeof fetch})).resolves.toMatchObject({ok:false,note:"source-account-failed"});
    expect(await chrome.storage.local.get(null)).toMatchObject({scanInProgress:false,scanFailures:{linkedin_extension:mode==="transport"?{message:expect.stringContaining("reach the network"),retryAt:expect.any(Number)}:{message:expect.stringContaining("verify"),retryAt:null}}});
  });
  const ownerAccountSource = { listPathTemplate: "/me", idPath: "me.id", usernamePath: "me.handle" };
  beforeEach(() => { sw.registerListeners(); });
  it("allows the exact local test origin only in a development build", () => {
    (globalThis as any).__DEV__ = false;
    expect(sw.accountOriginForSender("http://localhost:3011")).toBeNull();
    (globalThis as any).__DEV__ = true;
    expect(sw.accountOriginForSender("http://localhost:3011")).toBe("http://localhost:3011");
    expect(sw.accountOriginForSender("http://localhost:3012")).toBeNull();
    expect(sw.accountOriginForSender("http://localhost.evil.example:3011")).toBeNull();
  });
  it("captures the owner before scanning and attaches it to the completed payload", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({ recipe: { ...recipe, ownerAccountSource }, account,
      ...inProgress() });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchImpl = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/me")
      ? { me: { id: "urn:li:fsd_profile:ACoAA-owner", handle: "owner-handle" } }
      : { elements: [makeElement("jane")] }), { status: 200 }));
    await sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 });
    const stored = await chrome.storage.local.get(null);
    expect((stored.pendingScans as any)?.linkedin_extension?.payload?.ownerAccount)
      .toEqual({ memberId: "ACoAA-owner", username: "owner-handle" });
    expect(fetchImpl.mock.calls[0]?.[0]).toContain("/me");
  });
  const owner = { me: { id: "ACoAA-owner", handle: "owner-handle" } };
  const sessionRecipe = { ...recipe, ownerAccountSource: { ...ownerAccountSource, sessionCookie: "session" } };
  function sessionCookies(read: () => string) {
    vi.spyOn(getChrome().cookies, "get").mockImplementation(async ({ name }) => ({ name, value: name === "session" ? read() : "abc" }));
  }
  it("adopts a re-issued session cookie for the same owner and completes without storing the credential", async () => {
    const chrome = getChrome();
    let session = "PRIVATE-CREDENTIAL-ONE";
    await chrome.storage.local.set({ recipe: sessionRecipe, account, ...inProgress() });
    sessionCookies(() => session);
    let pages = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/me")) return new Response(JSON.stringify(owner), { status: 200 });
      // LinkedIn refreshes li_at on the first page after the browser wakes.
      if (++pages === 1) session = "PRIVATE-CREDENTIAL-TWO";
      return new Response(JSON.stringify({ elements: [makeElement("jane")] }), { status: 200 });
    });
    await sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 });
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanFailures ?? {}).toEqual({});
    expect(pendingConns(stored).length).toBeGreaterThan(0);
    expect((stored.pendingScans as any).linkedin_extension.payload.ownerAccount).toEqual({ memberId: "ACoAA-owner", username: "owner-handle" });
    expect(JSON.stringify(stored)).not.toContain("PRIVATE-CREDENTIAL");
  });
  it("adopts a session re-issued during the owner read of a fresh scan", async () => {
    const chrome = getChrome();
    let session = "one";
    await chrome.storage.local.set({ recipe: sessionRecipe, account, ...inProgress() });
    sessionCookies(() => session);
    let reads = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/me")) { if (++reads === 1) session = "two"; return new Response(JSON.stringify(owner), { status: 200 }); }
      return new Response(JSON.stringify({ elements: [makeElement("jane")] }), { status: 200 });
    });
    await sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 });
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanFailures ?? {}).toEqual({});
    expect(pendingConns(stored).length).toBeGreaterThan(0);
  });
  it("fails as an account switch when the re-issued session belongs to someone else", async () => {
    const chrome = getChrome();
    let session = "PRIVATE-CREDENTIAL-ONE";
    let switched = false;
    await chrome.storage.local.set({ recipe: sessionRecipe, account, ...inProgress() });
    sessionCookies(() => session);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/me")) return new Response(JSON.stringify(switched
        ? { me: { id: "ACoAA-other", handle: "other" } } : owner), { status: 200 });
      session = "PRIVATE-CREDENTIAL-TWO";
      switched = true;
      return new Response(JSON.stringify({ elements: [makeElement("jane")] }), { status: 200 });
    });
    await expect(sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 }))
      .resolves.toMatchObject({ ok: false, note: "source-account-failed" });
    const stored = await chrome.storage.local.get(null);
    expect(stored.pendingScans).toBeUndefined();
    expect(stored.scanInProgress).toBe(false);
    expect(stored.scanSourceSessionHash).toBeNull();
    expect(stored.scanFailures).toMatchObject({ linkedin_extension: { message: expect.stringContaining("account changed"), reason: "account_changed" } });
    expect(JSON.stringify(stored)).not.toContain("PRIVATE-CREDENTIAL");
  });
  it("stops a scan whose session keeps changing", async () => {
    const chrome = getChrome();
    let n = 0;
    await chrome.storage.local.set({ recipe: sessionRecipe, account, ...inProgress() });
    sessionCookies(() => `session-${n++}`);
    const fetchImpl = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/me")
      ? owner : { elements: [makeElement("jane")] }), { status: 200 }));
    await expect(sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 }))
      .resolves.toMatchObject({ ok: false, note: "source-account-failed" });
    expect((await chrome.storage.local.get(null)).scanFailures).toMatchObject({ linkedin_extension: { reason: "account_changed" } });
  });
  it.each([
    ["the same owner", owner, true],
    ["a different owner", { me: { id: "ACoAA-other", handle: "other" } }, false],
  ])("resumes a checkpoint across a re-issued session only for %s", async (_label, me, resumes) => {
    const chrome = getChrome();
    const scanOwnerAccount = { memberId: "ACoAA-owner", username: "owner-handle" };
    await chrome.storage.local.set({ recipe: sessionRecipe, account,
      ...inProgress({ scanOwnerAccount, scanSelfId: "ACoAA-owner", scanItems: [makeElement("prior")], scanSourceSessionHash: "f".repeat(64) }) });
    sessionCookies(() => "rotated");
    const fetchImpl = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/me")
      ? me : { elements: [makeElement("jane")] }), { status: 200 }));
    const result = await sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 });
    const stored = await chrome.storage.local.get(null);
    if (resumes) {
      expect(stored.scanFailures ?? {}).toEqual({});
      // The stored checkpoint item and the new page both reach the handoff.
      expect(pendingConns(stored)).toHaveLength(2);
    } else {
      expect(result).toMatchObject({ ok: false, note: "source-account-failed" });
      expect(pendingConns(stored)).toEqual([]);
      expect(stored.scanFailures).toMatchObject({ linkedin_extension: { reason: "account_changed" } });
    }
  });
  it("releases legacy session-change failures on update and keeps reasoned and other failures", async () => {
    const chrome = getChrome();
    const legacy = "The signed-in network account changed. Sign in to the original account and retry.";
    await chrome.storage.local.set({ scanFailures: {
      linkedin_extension: { message: legacy },
      x: { message: legacy, reason: "account_changed" },
      other: { message: "We couldn't finish this import. Try again." },
    } });
    chrome.runtime.onInstalled.dispatch({ reason: "update", previousVersion: "1.3.4" });
    await vi.waitFor(async () => expect((await chrome.storage.local.get(null)).scanFailures).toEqual({
      x: { message: legacy, reason: "account_changed" },
      other: { message: "We couldn't finish this import. Try again." },
    }));
  });
  it.each(["resume", "during scan"])("rejects a source-account switch %s without handing off mixed data", async (mode) => {
    const chrome = getChrome();
    const owner = { memberId: "ACoAA-owner", username: "owner-handle" };
    await chrome.storage.local.set({ recipe: { ...recipe, ownerAccountSource }, account,
      ...inProgress(mode === "resume" ? { scanOwnerAccount: owner, scanItems: [makeElement("prior")] } : {}) });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    let probes = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      const switched = mode === "resume" || ++probes > 1;
      return new Response(JSON.stringify(url.endsWith("/me")
        ? { me: { id: switched ? "ACoAA-other" : owner.memberId, handle: switched ? "other" : owner.username } }
        : { elements: [makeElement("jane")] }), { status: 200 });
    });
    await expect(sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 }))
      .resolves.toMatchObject({ ok: false, note: "source-account-failed" });
    const stored = await chrome.storage.local.get(null);
    expect(stored.pendingScans).toBeUndefined();
    expect(stored).toMatchObject({ scanInProgress: false, scanSource: null, scanItems: null,
      scanOwnerAccount: null, scanSourceSessionHash: null,
      scanFailures: { linkedin_extension: { message: expect.stringContaining("account changed") } } });
    expect(await sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch })).toMatchObject({ note: "not-in-progress" });
  });
  it.each(["unavailable", "unproven"])("terminates an %s owner binding without retaining an unsafe checkpoint", async (mode) => {
    const chrome = getChrome();
    await chrome.storage.local.set({ recipe: { ...recipe, ownerAccountSource }, account,
      ...inProgress(mode === "unproven" ? { scanItems: [makeElement("prior")] } : {}) });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(mode === "unavailable"
      ? {} : { me: { id: "ACoAA-owner", handle: "owner-handle" } }), { status: 200 }));
    expect(await sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch }))
      .toMatchObject({ ok: false, note: "source-account-failed" });
    const stored = await chrome.storage.local.get(null);
    expect(stored).toMatchObject({ scanInProgress: false, scanItems: null, scanPhaseResults: null });
    expect((stored.scanFailures as any).linkedin_extension.message).toMatch(/retry|new scan/i);
    expect((stored.scanFailures as any).linkedin_extension.resume).toBeUndefined();
    expect(stored.pendingScans).toBeUndefined();
  });
  it("lets the production plan continue queued work after an owner failure", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({ recipe: { ...recipe, ownerAccountSource },
      recipes: { linkedin_extension: { ...recipe, ownerAccountSource }, x: xRecipe }, account,
      noticedOrigin: "https://asknoticed.com", ...inProgress({ scanQueue: ["x"] }) });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/me")
      ? {} : { elements: [] }), { status: 200 })));
    chrome.alarms.onAlarm.dispatch({ name: "scan-tick" });
    await vi.waitFor(async () => {
      const stored = await chrome.storage.local.get(null);
      expect(stored.scanInProgress).toBe(false);
      expect(stored.scanQueue).toEqual([]);
      expect((stored.pendingScans as any)?.x).toBeDefined();
      expect((stored.pendingScans as any)?.linkedin_extension).toBeUndefined();
      expect((stored.scanFailures as any)?.linkedin_extension?.message).toMatch(/retry/i);
    });
  });
  it("does not clear a replacement account's scan when an old owner lookup fails", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({ recipe: { ...recipe, ownerAccountSource }, account, ...inProgress() });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    let release!: (response: Response) => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const oldScan = sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    const replacement = { id: "acct-2", displayName: "Replacement" };
    await chrome.storage.local.set({ account: replacement,
      ...inProgress({ scanAccountId: "id:acct-2", scanItems: [makeElement("replacement")] }) });
    release(new Response("{}", { status: 200 }));
    expect(await oldScan).toMatchObject({ ok: false, note: "superseded" });
    const stored = await chrome.storage.local.get(null);
    expect(stored).toMatchObject({ account: replacement, scanInProgress: true,
      scanAccountId: "id:acct-2", scanItems: [makeElement("replacement")] });
    expect(stored.scanFailures).toBeUndefined();
  });
});

function makeElement(id: string) {
  return {
    m: { publicIdentifier: id, firstName: id.toUpperCase(), lastName: "X", headline: "h" },
    createdAt: "2024-01-01",
  };
}

// dispatch an external message and capture the response synchronously / async
function dispatchExternal(message: unknown, sender: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    let resolved = false;
    getChrome().runtime.onMessageExternal.dispatch(message, sender, (r) => {
      resolved = true;
      resolve(r);
    });
    // If no listener called sendResponse, resolve undefined on next tick.
    queueMicrotask(() => {
      if (!resolved) setTimeout(() => !resolved && resolve(undefined), 30);
    });
  });
}

function dispatchInternal(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    getChrome().runtime.onMessage.dispatch(message, { id: "test-extension-id" }, (r) => resolve(r));
  });
}

const noticedSender = { origin: "https://app.noticed.so", url: "https://app.noticed.so/x/install" };
/** Where the extension opens noticed tabs, whichever first-party page paired (NT-379). */
const ACCOUNT_ORIGIN = "https://asknoticed.com";

async function pair() {
  const response = await dispatchExternal({ type: "pair", recipe, account }, noticedSender);
  // `pair` acknowledges before its automatic-scan check finishes by design.
  // Drain that fire-and-forget check while this test's Chrome mock is still
  // installed; otherwise it can resume against the next test's mock and leave
  // the module-level scan guard occupied. That race only surfaced reliably in
  // the tag-triggered release runner.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return response;
}

describe("service worker", () => {
  it.each(["website", "popup"])("blocks a fresh LinkedIn scan within 24 hours from %s", async (entry) => {
    sw.registerListeners(); const chrome=getChrome(); const at=Date.now()-60_000;
    await chrome.storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com",lastScanBySource:{linkedin_extension:{at,count:2}}});
    vi.spyOn(chrome.permissions,"contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
    const response=entry==="website"?await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender):await dispatchInternal({type:"scanNow"});
    expect(response).toMatchObject({ok:false,error:"rate_limited",retryAt:new Date(at+86400000).toISOString()});
    expect(fetch).not.toHaveBeenCalled();
    expect((await chrome.storage.local.get(null)).scanInProgress).not.toBe(true);
  });
  it("scans another network while reporting the LinkedIn cooldown",async()=>{
    sw.registerListeners();const chrome=getChrome();const at=Date.now();
    await chrome.storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com",lastScanAttemptBySource:{linkedin_extension:at}});
    vi.spyOn(chrome.permissions,"contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    const fetch=vi.fn(async(url:string)=>({ok:true,status:200,json:async()=>url.includes(RECIPE_PATH)?{recipe,recipes:[recipe,xRecipe],account}:{elements:[]}}));vi.stubGlobal("fetch",fetch);
    expect(await dispatchInternal({type:"scanNow"})).toMatchObject({ok:true,status:"started"});
    await vi.waitFor(async()=>expect((await chrome.storage.local.get(null)).scanInProgress).toBe(false));
    const status=await dispatchInternal({type:"getStatus"}) as {sources:Array<{source:string;refreshAvailableAt:string|null}>};
    expect(status.sources.find(s=>s.source==="linkedin_extension")?.refreshAvailableAt).toBe(new Date(at+86400000).toISOString());
    expect(fetch.mock.calls.some(([url])=>url.startsWith(recipe.targetOrigin))).toBe(false);
    expect(fetch.mock.calls.some(([url])=>url.startsWith(xRecipe.targetOrigin))).toBe(true);
  });
  it("retains actionable recovery when a user retry is blocked by the daily limit",async()=>{
    sw.registerListeners();const chrome=getChrome();
    const original={message:"Previous failure"};
    await chrome.storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com",lastScanAttemptBySource:{linkedin_extension:Date.now()},scanFailures:{linkedin_extension:original},syncRecovery:{linkedin_extension:{status:"needs_attention",rescans:0,uploads:0}}});
    const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
    expect(await dispatchExternal({type:"retrySync",source:"linkedin_extension",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"rate_limited"});
    expect(await chrome.storage.local.get(null)).toMatchObject({scanFailures:{linkedin_extension:original},syncRecovery:{linkedin_extension:{status:"needs_attention"}}});
    expect(fetch).not.toHaveBeenCalled();
  });
  it("persists attempt throttling through worker restart and permits a fresh scan at the 24-hour boundary", async()=>{
    sw.registerListeners();const chrome=getChrome();const at=Date.now()-86400000+1;
    await chrome.storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com",lastScanAttemptBySource:{linkedin_extension:at}});
    const clock = vi.spyOn(Date,"now").mockReturnValue(at+86400000-1);
    try {
    vi.spyOn(chrome.permissions,"contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    vi.stubGlobal("fetch",vi.fn(async(url:string)=>({ok:true,status:200,json:async()=>url.includes(RECIPE_PATH)?{recipe,recipes:[recipe],account}:{elements:[]}})));
    const message={type:"scanNow",source:"linkedin_extension",accountId:account.id};
    expect(await dispatchExternal(message,noticedSender)).toMatchObject({ok:false,error:"rate_limited"});
    sw.registerListeners();
    vi.mocked(Date.now).mockReturnValue(at+86400000);
    expect(await dispatchExternal(message,noticedSender)).toMatchObject({ok:true,status:"started"});
    await vi.waitFor(async()=>expect((await chrome.storage.local.get(null)).scanInProgress).toBe(false));
    expect((await chrome.storage.local.get(null)).lastScanAttemptBySource).toEqual({linkedin_extension:at+86400000});
    } finally {
      await new Promise(resolve => setTimeout(resolve, 0));
      clock.mockRestore();
    }
  });
  it("queues X when access is granted from the toolbar while LinkedIn is still scanning", async () => {
    sw.registerListeners();
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe, x: xRecipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      ...inProgress({ scanItems: [{ id: "keep" }], scanQueue: [] }),
    });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    chrome.permissions.onAdded.dispatch({ origins: [xRecipe.targetOrigin + "/*"] });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(await chrome.storage.local.get(null)).toMatchObject({
      scanSource: "linkedin_extension",
      scanItems: [{ id: "keep" }],
      scanQueue: ["x"],
    });
  });
  it("queues the missing source of an overlapping popup plan without replacing the active checkpoint",async()=>{
    sw.registerListeners();const chrome=getChrome();
    await chrome.storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com",...inProgress({scanItems:[{id:"keep"}],scanQueue:[]})});
    vi.spyOn(chrome.permissions,"contains").mockResolvedValue(true);
    await dispatchInternal({type:"scanNow"});
    expect(await chrome.storage.local.get(null)).toMatchObject({scanSource:"linkedin_extension",scanItems:[{id:"keep"}],scanQueue:["x"]});
  });
  beforeEach(() => {
    // re-import side effects already ran at module load; listeners are registered
    // against the fresh per-test chrome mock via lazy registration.
    sw.registerListeners();
  });

  it("accepts a first-party scan request only for the paired account and acknowledges without a popup", async () => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com"});
    vi.spyOn(getChrome().permissions,"request");
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    vi.stubGlobal("fetch",vi.fn(async (url: string)=>({ok:true,status:200,json:async()=>String(url).includes(RECIPE_PATH)?{recipe,recipes:[recipe],account}:{elements:[]}})));
    const result=await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender);
    expect(result).toMatchObject({ok:true,status:"started"});
    await new Promise(resolve=>setTimeout(resolve,30));
    expect((await getChrome().storage.local.get(null)).account).toMatchObject(account);
    expect(getChrome().permissions.request).not.toHaveBeenCalled();
  });
  it("rejects another account's external scan without changing pairing or making requests", async () => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com"});
    const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
    expect(await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:"other"},noticedSender)).toMatchObject({ok:false,error:"account_mismatch"});
    expect(fetch).not.toHaveBeenCalled();
    expect((await getChrome().storage.local.get(null)).account).toMatchObject(account);
  });
  it("reports permission and sign-in requirements without prompting from a webpage", async () => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com"});
    vi.spyOn(getChrome().permissions,"request");
    const permissions=vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(false);
    const message={type:"scanNow",source:"linkedin_extension",accountId:account.id};
    expect(await dispatchExternal(message,noticedSender)).toMatchObject({ok:false,error:"permission_required"});
    permissions.mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockResolvedValue(null);
    expect(await dispatchExternal(message,noticedSender)).toMatchObject({ok:false,error:"network_signin_required"});
    expect(getChrome().permissions.request).not.toHaveBeenCalled();
  });
  it("advertises the daily X scan capability", async () => {
    expect(await dispatchExternal({type:"ping"},noticedSender)).toMatchObject({ok:true,websiteScan:1,linkedinDailyScan:1,xDailyScan:1});
  });
  it("starts an X scan from the website and records the attempt under the served X source", async () => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com"});
    vi.spyOn(getChrome().permissions,"request");
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    const fetch=vi.fn(async (url: string)=>({ok:true,status:200,json:async()=>String(url).includes(RECIPE_PATH)?{recipe,recipes:[recipe,xRecipe],account}:{elements:[]}}));
    vi.stubGlobal("fetch",fetch);
    const result=await dispatchExternal({type:"scanNow",source:"x_extension",accountId:account.id},noticedSender);
    expect(result).toMatchObject({ok:true,status:"started"});
    const state=await getChrome().storage.local.get(null);
    expect(state.lastScanAttemptBySource).toEqual({x:expect.any(Number)});
    expect(state.scanQueue).toEqual([]);
    await vi.waitFor(async()=>expect((await getChrome().storage.local.get(null)).scanInProgress).toBe(false));
    expect(fetch.mock.calls.some(([url])=>String(url).startsWith(recipe.targetOrigin))).toBe(false);
    expect(getChrome().permissions.request).not.toHaveBeenCalled();
  });
  it("holds website X scans to one a day, counted from the last attempt or sync", async () => {
    const at=Date.now()-60_000;
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com",lastScanAttemptBySource:{x:at}});
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
    expect(await dispatchExternal({type:"scanNow",source:"x_extension",accountId:account.id},noticedSender))
      .toEqual({ok:false,error:"rate_limited",retryAt:new Date(at+86400000).toISOString()});
    await getChrome().storage.local.set({lastScanAttemptBySource:{},lastScanBySource:{x_extension:{at,count:3}}});
    expect(await dispatchExternal({type:"scanNow",source:"x_extension",accountId:account.id},noticedSender))
      .toMatchObject({ok:false,error:"rate_limited"});
    expect(fetch).not.toHaveBeenCalled();
    expect((await getChrome().storage.local.get(null)).scanInProgress).not.toBe(true);
  });
  it("reports X signed out without recording an attempt, so the next open can still scan", async () => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com"});
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockResolvedValue(null);
    const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
    expect(await dispatchExternal({type:"scanNow",source:"x_extension",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"network_signin_required"});
    const state=await getChrome().storage.local.get(null);
    expect(state.lastScanAttemptBySource).toBeUndefined();
    expect(state.scanFailures).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reports X access the user withheld and X not paired", async () => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com"});
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(false);
    expect(await dispatchExternal({type:"scanNow",source:"x_extension",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"permission_required"});
    await getChrome().storage.local.set({recipes:{linkedin_extension:recipe}});
    expect(await dispatchExternal({type:"scanNow",source:"x_extension",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"not_connected"});
    expect(await dispatchExternal({type:"scanNow",source:"gmail",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"unsupported_source"});
  });
  it("reuses an active scan and rejects non-first-party senders", async () => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com",...inProgress({scanAccountId:"id:acct-1"})});
    const message={type:"scanNow",source:"linkedin_extension",accountId:account.id};
    expect(await dispatchExternal(message,noticedSender)).toMatchObject({ok:true,status:"already_running"});
    expect(await dispatchExternal(message,{origin:"https://evil.example"})).toBeUndefined();
  });

  it("reports retryable busy when only X is active instead of claiming LinkedIn is running", async()=>{
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com",...inProgress({scanSource:"x",scanQueue:[],scanAccountId:"id:acct-1"})});
    expect(await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"source_busy"});
    await getChrome().storage.local.set({scanQueue:["linkedin_extension"]});
    expect(await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender)).toMatchObject({ok:true,status:"already_running"});
  });
  it("does not mistake an unknown cookie probe for signed out",async()=>{
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe},account,noticedOrigin:"https://asknoticed.com"});
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockRejectedValue(new Error("transient cookie failure"));
    expect(await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"request_failed"});
  });
  it.each([false, true])("preserves an idle X queue when a website scan arrives (queue during probe: %s)", async (duringProbe) => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com",scanInProgress:false,scanSource:"linkedin_extension",scanQueue:duringProbe ? [] : ["x"]});
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockImplementationOnce(async()=>{
      if (duringProbe) await getChrome().storage.local.set({scanInProgress:false,scanQueue:["x"]});
      return {name:"tok",value:"abc"};
    }).mockResolvedValue({name:"tok",value:"abc"});
    vi.stubGlobal("fetch",vi.fn(async (url: string)=>({ok:true,status:200,json:async()=>String(url).includes(RECIPE_PATH)?{recipe,recipes:[recipe,xRecipe],account}:{elements:[]}})));
    const result=await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender);
    await new Promise(resolve=>setTimeout(resolve,30));
    expect(result).toMatchObject({ok:false,error:"source_busy"});
    expect((await getChrome().storage.local.get(null)).scanQueue).toEqual(["x"]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reuses LinkedIn queued between sources without changing the queue", async()=>{
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com",scanInProgress:false,scanQueue:["x","linkedin_extension"]});
    expect(await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender)).toMatchObject({ok:true,status:"already_running"});
    expect((await getChrome().storage.local.get(null)).scanQueue).toEqual(["x","linkedin_extension"]);
  });
  it("checks source admission atomically when X starts during the sign-in probe",async()=>{
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com"});
    vi.spyOn(getChrome().permissions,"contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockImplementation(async()=>{
      await getChrome().storage.local.set(inProgress({scanSource:"x",scanQueue:[],scanAccountId:"id:acct-1"}));
      return {name:"tok",value:"abc"};
    });
    expect(await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender)).toMatchObject({ok:false,error:"source_busy"});
    expect((await getChrome().storage.local.get(null)).scanSource).toBe("x");
  });
  it.each(["alarm", "permission"])("preserves a website-started scan when the %s starter resumes its permission probe", async (starter) => {
    await getChrome().storage.local.set({recipe,recipes:{linkedin_extension:recipe,x:xRecipe},account,noticedOrigin:"https://asknoticed.com"});
    let releaseProbe!: (granted: boolean)=>void;
    let probeSeen!: ()=>void;
    let releaseFetch!: ()=>void;
    const firstProbe=new Promise<boolean>(resolve=>{releaseProbe=resolve;});
    const probing=new Promise<void>(resolve=>{probeSeen=resolve;});
    const fetchGate=new Promise<void>(resolve=>{releaseFetch=resolve;});
    vi.spyOn(getChrome().permissions,"contains").mockImplementationOnce(()=>{probeSeen();return firstProbe;}).mockResolvedValue(true);
    vi.spyOn(getChrome().cookies,"get").mockResolvedValue({name:"tok",value:"abc"});
    vi.stubGlobal("fetch",vi.fn(async(url: string)=>{
      await fetchGate;
      return {ok:true,status:200,json:async()=>String(url).includes(RECIPE_PATH)?{recipe,recipes:[recipe,xRecipe],account}:{elements:[]}};
    }));
    if(starter==="alarm") getChrome().alarms.onAlarm.dispatch({name:"scan"});
    else getChrome().permissions.onAdded.dispatch({origins:[xRecipe.targetOrigin+"/*"]});
    try {
      await probing;
      expect(await dispatchExternal({type:"scanNow",source:"linkedin_extension",accountId:account.id},noticedSender)).toMatchObject({ok:true,status:"started"});
      const before=await getChrome().storage.local.get(null);
      releaseProbe(true);
      await new Promise(resolve=>setTimeout(resolve,20));
      expect(await getChrome().storage.local.get(null)).toMatchObject({scanInProgress:true,scanSource:before.scanSource,scanQueue:["x"],scanStartedAt:before.scanStartedAt});
    } finally {
      // Finish the gated fixture before the next test swaps the Chrome mock.
      releaseProbe(true);
      await getChrome().storage.local.set({scanInProgress:false,scanQueue:[]});
      releaseFetch();
      await new Promise(resolve=>setTimeout(resolve,30));
    }
  });
  it("1. external pair from allowed origin stores state + creates alarm, acks, and does NOT request permissions (no user gesture in the SW)", async () => {
    const chrome = getChrome();
    const createAlarm = vi.spyOn(chrome.alarms, "create");
    const reqPerms = vi.spyOn(chrome.permissions, "request");

    const res = await pair();
    expect(res).toMatchObject({ ok: true });

    const stored = await chrome.storage.local.get(null);
    expect(stored.recipe).toMatchObject({ targetOrigin: recipe.targetOrigin });
    expect(stored.account).toMatchObject({ id: "acct-1" });
    // A noticed.so page pairs, but tabs open on asknoticed.com (NT-379).
    expect(stored.noticedOrigin).toBe("https://asknoticed.com");

    expect(createAlarm).toHaveBeenCalledWith("scan", { periodInMinutes: 360 });
    // pair must always ack — requesting permission here would throw (no gesture)
    // and leave the connect page hanging. Permission is requested in the popup.
    expect(reqPerms).not.toHaveBeenCalled();
  });

  it("2. external message from non-noticed origin is ignored", async () => {
    const chrome = getChrome();
    const res = await dispatchExternal(
      { type: "pair", recipe, account },
      { origin: "https://evil.com", url: "https://evil.com/x" },
    );
    expect(res).toBeUndefined();
    const stored = await chrome.storage.local.get(null);
    expect(stored.recipe).toBeUndefined();
    expect(stored.account).toBeUndefined();
  });

  it("3. getStatus after pair returns account + recipe + needs null + nextScanAt null", async () => {
    await pair();
    const res = (await dispatchInternal({ type: "getStatus" })) as Record<string, unknown>;
    expect(res.account).toMatchObject({ id: "acct-1" });
    expect(res.recipe).toMatchObject({ targetOrigin: recipe.targetOrigin });
    expect(res.needs).toBeNull();
    expect(res.nextScanAt).toBeNull();
    expect(res.lastScanAt).toBeNull();
  });

  // Seed paired state WITHOUT the pair() message so its fire-and-forget
  // auto-scan can't race a granted permission into a real network fetch.
  async function seedPaired(): Promise<void> {
    await getChrome().storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account,
      noticedOrigin: "https://asknoticed.com",
    });
  }

  it("3b. getStatus reports per-source signedIn from a live cookie probe on granted sources", async () => {
    const chrome = getChrome();
    await seedPaired();
    // grant the host permission + a live session cookie for the network
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const cookieSpy = vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    const res = (await dispatchInternal({ type: "getStatus" })) as {
      sources: Array<{ source: string; granted: boolean; signedIn: boolean | null }>;
    };
    const src = res.sources.find((s) => s.source === "linkedin_extension")!;
    expect(src.granted).toBe(true);
    expect(src.signedIn).toBe(true);
    // probed the recipe's CSRF cookie at its target origin (mirrors the scanner)
    expect(cookieSpy).toHaveBeenCalledWith({ url: recipe.targetOrigin, name: "tok" });
  });

  it("3c. getStatus reports signedIn:false when logged out, and null (unprobed) when the source isn't granted", async () => {
    const chrome = getChrome();
    await seedPaired();
    // granted but logged out → the cookie is absent
    const containsSpy = vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue(null);
    let res = (await dispatchInternal({ type: "getStatus" })) as {
      sources: Array<{ source: string; granted: boolean; signedIn: boolean | null }>;
    };
    expect(res.sources.find((s) => s.source === "linkedin_extension")!.signedIn).toBe(false);

    // not granted → signedIn is null (unknown); the grant flow owns this state
    containsSpy.mockResolvedValue(false);
    res = (await dispatchInternal({ type: "getStatus" })) as {
      sources: Array<{ source: string; granted: boolean; signedIn: boolean | null }>;
    };
    const src = res.sources.find((s) => s.source === "linkedin_extension")!;
    expect(src.granted).toBe(false);
    expect(src.signedIn).toBeNull();
  });

  it("3d. getStatus reports signedIn:null (unknown) when the cookie probe itself fails — not a false 'signed out'", async () => {
    const chrome = getChrome();
    await seedPaired();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    // the probe throws (transient) → unknown, must NOT masquerade as logged-out
    vi.spyOn(chrome.cookies, "get").mockRejectedValue(new Error("cookies unavailable"));
    const res = (await dispatchInternal({ type: "getStatus" })) as {
      sources: Array<{ source: string; granted: boolean; signedIn: boolean | null }>;
    };
    const src = res.sources.find((s) => s.source === "linkedin_extension")!;
    expect(src.granted).toBe(true);
    expect(src.signedIn).toBeNull();
  });

  it("3e. exposes the same source status to an allowed noticed onboarding page", async () => {
    const chrome = getChrome();
    await seedPaired();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    const res = (await dispatchExternal(
      { type: "getOnboardingStatus" },
      noticedSender,
    )) as {
      sources: Array<{ source: string; granted: boolean; signedIn: boolean | null }>;
    };

    expect(res.sources).toEqual([
      expect.objectContaining({
        source: "linkedin_extension",
        granted: true,
        signedIn: true,
      }),
    ]);
    expect(JSON.stringify(res)).not.toContain("pendingScans");
    expect(JSON.stringify(res)).not.toContain("payload");
  });

  it("3f. re-pairing reopens a cached handoff without rescanning", async () => {
    const chrome = getChrome();
    const createTab = vi.spyOn(chrome.tabs, "create");
    const fetchSpy = vi.fn(async () => Response.json({ account }));
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: "/api/linkedin/import/extension",
          payload: { connections: [{ profileUrl: "in/cached" }] },
          count: 1,
        },
      },
    });

    const correlatedPath =
      "/api/linkedin/import/extension?run_id=11111111-1111-4111-8111-111111111111&connect_session_id=22222222-2222-4222-8222-222222222222";
    await dispatchExternal(
      {
        type: "pair",
        recipe: { ...recipe, ingestPath: correlatedPath },
        account,
      },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(createTab).toHaveBeenCalledWith({
      url: "https://asknoticed.com/x/sync?ext_id=test-extension-id&source=linkedin_extension",
      active: false,
    });
    // No session check of its own: the sync page handles sign-in (NT-379).
    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(stored.pendingScans).toMatchObject({
      linkedin_extension: { count: 1, ingestPath: correlatedPath },
    });
  });

  it("3g. re-pairing replaces a handoff tab that was closed", async () => {
    const chrome = getChrome();
    const createTab = vi.spyOn(chrome.tabs, "create");
    vi.spyOn(chrome.tabs, "get").mockRejectedValue(new Error("No tab with id: 99"));
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [] },
          count: 0,
        },
      },
      syncTabIds: { linkedin_extension: 99 },
    });

    await pair();

    expect(chrome.tabs.get).toHaveBeenCalledWith(99);
    expect(createTab).toHaveBeenCalledWith({
      url: "https://asknoticed.com/x/sync?ext_id=test-extension-id&source=linkedin_extension",
      active: false,
    });
    const stored = await chrome.storage.local.get(null);
    expect(stored.syncTabIds).toMatchObject({ linkedin_extension: 1 });
  });

  it("3h. pairing a different noticed account discards every account-bound scan and handoff", async () => {
    const chrome = getChrome();
    const removeTab = vi.spyOn(chrome.tabs, "remove");
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe, x: xRecipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [{ profileUrl: "account-a" }] },
          count: 1,
        },
      },
      scanInProgress: true,
      scanSource: "linkedin_extension",
      scanQueue: ["x"],
      scanPhaseIndex: 1,
      scanCursor: 20,
      scanItems: [{ profileUrl: "account-a" }],
      scanPhaseResults: { connLists: [[{ profileUrl: "account-a" }]], messages: [] },
      scanSelfId: "account-a-self",
      scanStartedAt: Date.now(),
      scanNeedsRecipeRefresh: false,
      syncTabId: 98,
      syncTabIds: { linkedin_extension: 99, x: 100 },
      lastScanStartedAt: Date.now(),
      lastScanAt: Date.now(),
      lastScanCount: 1,
      lastScanBySource: { linkedin_extension: { at: Date.now(), count: 1 } },
      hadReplyByConversation: { conversation: { at: Date.now(), had_reply: true } },
      xHistoryBaseline: { version: 1, ownerId: "10", completedAt: Date.now(), messages: {}, modern: {}, legacy: {}, inboxStatus: {}, accountKey: "id:acct-1" },
      needs: "noticed-signin",
    });

    await dispatchExternal(
      { type: "pair", recipe, recipes: [recipe, xRecipe], account: { id: "acct-2" } },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(removeTab).toHaveBeenCalledWith(98);
    expect(removeTab).toHaveBeenCalledWith(99);
    expect(removeTab).toHaveBeenCalledWith(100);
    const stored = await chrome.storage.local.get(null);
    expect(stored.account).toMatchObject({ id: "acct-2" });
    expect(stored.pendingScans).toEqual({});
    expect(stored.scanQueue).toEqual([]);
    expect(stored.scanInProgress).toBe(false);
    expect(stored.scanSource).toBeNull();
    expect(stored.syncTabId).toBeNull();
    expect(stored.syncTabIds).toEqual({});
    expect(stored.lastScanStartedAt).toBeNull();
    expect(stored.lastScanAt).toBeNull();
    expect(stored.lastScanCount).toBeNull();
    expect(stored.lastScanBySource).toEqual({});
    expect(stored.xHistoryBaseline).toBeNull();
    expect(stored.hadReplyByConversation).toEqual({});
    expect(stored.needs).toBeNull();
  });

  it("3i. an account switch cancels a network response that was already in flight", async () => {
    const chrome = getChrome();
    await seedPaired();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    let releaseFirstPage: () => void = () => {};
    let page = 0;
    const fetchImpl = vi.fn(async () => {
      page += 1;
      if (page === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstPage = resolve;
        });
        return { ok: true, json: async () => ({ elements: [makeElement("account-a")] }) } as Response;
      }
      return { ok: true, json: async () => ({ elements: [] }) } as Response;
    });

    const scan = sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await dispatchExternal(
      { type: "pair", recipe, account: { id: "acct-2" } },
      noticedSender,
    );
    releaseFirstPage();
    await scan;

    const stored = await chrome.storage.local.get(null);
    expect(stored.account).toMatchObject({ id: "acct-2" });
    expect(stored.pendingScans).toEqual({});
    expect(stored.scanInProgress).toBe(false);
    expect(stored.scanItems).toBeNull();
    expect(stored.scanPhaseResults).toBeNull();
  });

  it("3j. an account switch wins when finalization has already prepared its pending write", async () => {
    const chrome = getChrome();
    await seedPaired();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const originalSet = chrome.storage.local.set.bind(chrome.storage.local);
    let releaseFinalWrite: () => void = () => {};
    let finalWriteReached = false;
    const finalWriteGate = new Promise<void>((resolve) => {
      releaseFinalWrite = resolve;
    });
    vi.spyOn(chrome.storage.local, "set").mockImplementation(async (items) => {
      if (!finalWriteReached && items.pendingScans != null && items.scanInProgress === false) {
        finalWriteReached = true;
        await finalWriteGate;
      }
      await originalSet(items);
    });
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ elements: [] }),
    })) as unknown as typeof fetch;

    const scan = sw.runScan(undefined, {
      fetchImpl,
      sleep: async () => {},
      jitter: () => 0,
    });
    await vi.waitFor(() => expect(finalWriteReached).toBe(true));
    const nextPair = dispatchExternal(
      { type: "pair", recipe, account: { id: "acct-2" } },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    releaseFinalWrite();
    await Promise.all([scan, nextPair]);

    const stored = await chrome.storage.local.get(null);
    expect(stored.account).toMatchObject({ id: "acct-2" });
    expect(stored.pendingScans).toEqual({});
    expect(stored.scanInProgress).toBe(false);
  });

  it("3k. legacy account shapes discard cached data when normalized emails differ", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account: { email: "first@example.com" },
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [{ profileUrl: "account-a" }] },
          count: 1,
        },
      },
      syncTabIds: { linkedin_extension: 99 },
    });
    const removeTab = vi.spyOn(chrome.tabs, "remove");

    await dispatchExternal(
      {
        type: "pair",
        recipe,
        account: { email: " SECOND@example.com " },
      },
      noticedSender,
    );

    const stored = await chrome.storage.local.get(null);
    expect(stored.pendingScans).toEqual({});
    expect(stored.syncTabIds).toEqual({});
    expect(removeTab).toHaveBeenCalledWith(99);
  });

  it("3l. pairing discards orphaned cached data when its prior account is unknown", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account: null,
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [{ profileUrl: "unknown-owner" }] },
          count: 1,
        },
      },
      syncTabIds: { linkedin_extension: 99 },
    });

    await dispatchExternal(
      { type: "pair", recipe, account: { id: "acct-2" } },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const stored = await chrome.storage.local.get(null);
    expect(stored.pendingScans).toEqual({});
    expect(stored.syncTabIds).toEqual({});
  });

  it("3m. an email-owned pending scan survives the same account gaining a stable id", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account: { email: "same@example.com" },
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [{ profileUrl: "same-owner" }] },
          count: 1,
          accountKey: "email:same@example.com",
        },
      },
    });

    await dispatchExternal(
      {
        type: "pair",
        recipe,
        account: { id: "acct-1", email: " SAME@example.com " },
      },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const cached = await dispatchExternal(
      { type: "getCachedScan", source: "linkedin_extension", accountId: "acct-1" },
      noticedSender,
    );

    expect(cached).toMatchObject({
      payload: { connections: [{ profileUrl: "same-owner" }] },
    });
  });

  it("3n. an id-owned pending scan survives the same account falling back to legacy email", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account: { id: "acct-1", email: "same@example.com" },
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [{ profileUrl: "same-owner" }] },
          count: 1,
          accountKey: "id:acct-1",
        },
      },
    });

    await dispatchExternal(
      { type: "pair", recipe, account: { email: "same@example.com" } },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const cached = await dispatchExternal(
      { type: "getCachedScan", source: "linkedin_extension", accountId: "acct-1" },
      noticedSender,
    );

    expect(cached).toMatchObject({
      payload: null,
    });
  });

  it("3o. a proven same-account mixed-version pair rekeys an in-flight scan", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account: { id: "acct-1", email: "same@example.com" },
      noticedOrigin: "https://asknoticed.com",
      ...inProgress({ scanAccountId: "id:acct-1" }),
    });

    await dispatchExternal(
      { type: "pair", recipe, account: { email: " SAME@example.com " } },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress).toBe(true);
    expect(stored.scanAccountId).toBe("email:same@example.com");
  });

  it("4. scanNow with no cookie -> acks immediately, then continueScan sets needs network-signin (no fetch)", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue(null);
    const fetchSpy = vi.fn();
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    // Cause B: scanNow sets the scan state synchronously + acks {ok:true}, then
    // drives continueScan without blocking; a missing network session resolves in
    // the background (clears state, sets needs:network-signin), never fetching.
    const res = (await dispatchInternal({ type: "scanNow" })) as Record<string, unknown>;
    expect(res).toMatchObject({ ok: true });
    await settle();

    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(stored.needs).toBe("network-signin");
    expect(stored.scanInProgress ?? false).toBe(false);
  });

  it("5. runScan with cookie caches pendingScan + opens handoff tab", async () => {
    const chrome = getChrome();
    vi.stubGlobal("fetch", async () => Response.json({ account }));
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const tabSpy = vi.spyOn(chrome.tabs, "create");

    let call = 0;
    const fakeFetch = vi.fn(async () => {
      call += 1;
      const elements = call === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fakeFetch as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 123,
    });

    expect(res.ok).toBe(true);
    expect(res.count).toBe(2);

    const stored = await chrome.storage.local.get(null);
    const pending = pendingConns(stored);
    expect(pending).toHaveLength(2);
    expect(pending[0]).toMatchObject({ profileUrl: "a", firstName: "A" });
    expect(stored.needs).toBe("noticed-signin");

    // E7: the handoff tab opens in the BACKGROUND (active: false) so it never
    // steals focus, carries the source it scanned, and its id is persisted so
    // syncConfirmed can close it.
    expect(tabSpy).toHaveBeenCalledWith({
      url: `https://asknoticed.com/x/sync?ext_id=${getChrome().runtime.id}&source=linkedin_extension`,
      active: false,
    });
    expect(stored.syncTabId).toBe(1);
  });

  it("7. test mode caps the scan to exactly 2 page-fetches even when maxPagesPerSession is large", async () => {
    const chrome = getChrome();
    const bigRecipe = { ...recipe, pacing: { ...recipe.pacing, maxPagesPerSession: 60 } };
    await dispatchExternal({ type: "pair", recipe: bigRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    // enable test mode via the internal handler
    const toggled = (await dispatchInternal({ type: "setTestMode", value: true })) as Record<
      string,
      unknown
    >;
    expect(toggled).toMatchObject({ ok: true });

    const pageSize = bigRecipe.paginationParams.pageSize;
    const fakeFetch = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ elements: Array(pageSize).fill({ m: { publicIdentifier: "x" } }) }),
      } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fakeFetch as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
    });

    expect(res.ok).toBe(true);
    expect(fakeFetch).toHaveBeenCalledTimes(2);

    const status = (await dispatchInternal({ type: "getStatus" })) as Record<string, unknown>;
    expect(status.testMode).toBe(true);
  });

  it("8. without test mode, a full-page scan runs more than 2 pages up to the cap", async () => {
    const chrome = getChrome();
    const cappedRecipe = { ...recipe, pacing: { ...recipe.pacing, maxPagesPerSession: 3 } };
    await dispatchExternal({ type: "pair", recipe: cappedRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    const pageSize = cappedRecipe.paginationParams.pageSize;
    const fakeFetch = vi.fn(async () => {
      return {
        ok: true,
        json: async () => ({ elements: Array(pageSize).fill({ m: { publicIdentifier: "x" } }) }),
      } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fakeFetch as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
    });

    expect(res.ok).toBe(true);
    expect(fakeFetch.mock.calls.length).toBeGreaterThan(2);
  });

  it("9. automatic scans wait the full three-day cadence and run once it has elapsed", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    // The three-day alarm auto-scans every source whose host permission is granted.
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const fetchSpy = vi.fn(
      async () => ({ ok: true, json: async () => ({ elements: [] }) }) as Response,
    );
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    // A scan ran moments ago → pairing is itself throttled (shared with the alarm).
    await chrome.storage.local.set({ account, lastScanStartedAt: Date.now() });
    await pair();
    await settle();
    fetchSpy.mockClear(); // isolate the alarm from any pair-path activity

    // Two days is still inside the cadence, including reconnect-triggered scans.
    await chrome.storage.local.set({ lastScanStartedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 });
    chrome.alarms.onAlarm.dispatch({ name: "scan" });
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();

    // The last automatic scan was more than three days ago → run a fresh scan.
    fetchSpy.mockClear();
    await chrome.storage.local.set({ lastScanStartedAt: Date.now() - 4 * 24 * 60 * 60 * 1000 });
    chrome.alarms.onAlarm.dispatch({ name: "scan" });
    await settle();
    expect(fetchSpy).toHaveBeenCalled();
  });

  // A finished, source-shaped pending scan as finalizeScan would store it.
  function pending(payloadConns: Array<Record<string, unknown>>, count = payloadConns.length) {
    return {
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: "/api/linkedin/import/extension",
          payload: { source: "linkedin_extension", connections: payloadConns, messages: [] },
          count,
          accountKey: "id:acct-1",
        },
      },
    };
  }

  it("6. getCachedScan returns {ingestPath, payload}; syncConfirmed clears it + stamps lastScan", async () => {
    const chrome = getChrome();
    await pair();
    const conns = [{ profileUrl: "a", firstName: "A", lastName: null, headline: null, connectedOn: null }];
    await chrome.storage.local.set({ ...pending(conns), needs: null });

    const cached = (await dispatchExternal(
      { type: "getCachedScan", source: "linkedin_extension", accountId: "acct-1" },
      noticedSender,
    )) as Record<string, unknown>;
    expect(cached.accountId).toBe("acct-1");
    expect(cached.ingestPath).toBe("/api/linkedin/import/extension");
    expect((cached.payload as { connections: unknown }).connections).toEqual(conns);

    const confirmed = (await dispatchExternal(
      { type: "syncConfirmed", source: "linkedin_extension" },
      noticedSender,
    )) as Record<string, unknown>;
    expect(confirmed).toMatchObject({ ok: true });

    const stored = await chrome.storage.local.get(null);
    expect((stored.pendingScans as Record<string, unknown>).linkedin_extension ?? null).toBeNull();
    expect(stored.needs ?? null).toBeNull();
    expect(stored.lastScanAt).not.toBeNull();
    expect(stored.lastScanCount).toBe(1);
  });

  it("6a. getCachedScan fails closed without the current stable noticed account id", async () => {
    const chrome = getChrome();
    await pair();
    await chrome.storage.local.set({ ...pending([{ profileUrl: "private" }]), needs: null });

    const missingOwner = await dispatchExternal(
      { type: "getCachedScan", source: "linkedin_extension" },
      noticedSender,
    );
    const wrongOwner = await dispatchExternal(
      { type: "getCachedScan", source: "linkedin_extension", accountId: "acct-2" },
      noticedSender,
    );

    expect(missingOwner).toMatchObject({ ingestPath: null, payload: null });
    expect(wrongOwner).toMatchObject({ ingestPath: null, payload: null });
  });

  it("6b. syncConfirmed closes the background handoff tab and clears syncTabId (E7)", async () => {
    const chrome = getChrome();
    await pair();
    const removeSpy = vi.spyOn(chrome.tabs, "remove");
    await chrome.storage.local.set({ ...pending([{ profileUrl: "a" }]), needs: "noticed-signin", syncTabId: 42 });

    const confirmed = (await dispatchExternal({ type: "syncConfirmed", source: "linkedin_extension" }, noticedSender)) as Record<
      string,
      unknown
    >;
    expect(confirmed).toMatchObject({ ok: true });

    // closed the background tab by its stored id, then cleared the id
    expect(removeSpy).toHaveBeenCalledWith(42);
    const stored = await chrome.storage.local.get(null);
    expect(stored.syncTabId ?? null).toBeNull();
  });

  it("6c. syncConfirmed with no syncTabId does NOT call tabs.remove (no stored handoff tab)", async () => {
    const chrome = getChrome();
    await pair();
    const removeSpy = vi.spyOn(chrome.tabs, "remove");
    await chrome.storage.local.set({ ...pending([{ profileUrl: "a" }]), needs: "noticed-signin" });

    const confirmed = (await dispatchExternal({ type: "syncConfirmed", source: "linkedin_extension" }, noticedSender)) as Record<
      string,
      unknown
    >;
    expect(confirmed).toMatchObject({ ok: true });
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it("6d. syncConfirmed still acks when the handoff tab is already gone (tabs.remove rejects)", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.tabs, "remove").mockRejectedValue(new Error("No tab with id: 42"));
    await chrome.storage.local.set({ ...pending([{ profileUrl: "a" }]), needs: "noticed-signin", syncTabId: 42 });

    const confirmed = (await dispatchExternal({ type: "syncConfirmed", source: "linkedin_extension" }, noticedSender)) as Record<
      string,
      unknown
    >;
    // a rejected remove must not break confirmation
    expect(confirmed).toMatchObject({ ok: true });
    const stored = await chrome.storage.local.get(null);
    expect((stored.pendingScans as Record<string, unknown>).linkedin_extension ?? null).toBeNull();
    expect(stored.lastScanCount).toBe(1);
    expect(stored.syncTabId ?? null).toBeNull();
  });

  // ── Checkpoint + resume (E1/E3) ─────────────────────────────────────────────

  // A full page each time → 3 full pages then a short page (cap is 5 here).
  // The extension makes no noticed request (NT-379), so every call is a page.
  function makeFullThenShortFetch(fullPages: number) {
    let call = 0;
    return vi.fn(async (_url: string) => {
      call += 1;
      const elements =
        call <= fullPages
          ? [makeElement(`a${call}`), makeElement(`b${call}`)] // pageSize=2 → full
          : [makeElement(`z${call}`)]; // short → stop
      return { ok: true, json: async () => ({ elements }) } as Response;
    });
  }

  it("15. scanNow initializes scan state, arms the scan-tick alarm, then runs to completion", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const createAlarm = vi.spyOn(chrome.alarms, "create");
    const clearAlarm = vi.spyOn(chrome.alarms, "clear");
    (globalThis as unknown as { fetch: typeof fetch }).fetch =
      makeFullThenShortFetch(1) as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    const res = (await dispatchInternal({ type: "scanNow" })) as Record<string, unknown>;
    expect(res).toMatchObject({ ok: true });

    // armed a short keepalive tick alarm SYNCHRONOUSLY (before the ack, Cause B)
    expect(createAlarm).toHaveBeenCalledWith("scan-tick", { periodInMinutes: 0.5 });
    // the scan drives async after the ack — let it run to completion
    await settle();

    const stored = await chrome.storage.local.get(null);
    // finished → pendingScans set, scan state cleared, handoff state set
    expect(pendingConns(stored).length).toBe(3);
    expect(stored.scanInProgress ?? false).toBe(false);
    expect(stored.scanItems ?? null).toBeNull();
    expect(stored.scanCursor ?? null).toBeNull();
    expect(stored.needs).toBe("noticed-signin");
    // tick alarm cleared on finalize
    expect(clearAlarm).toHaveBeenCalledWith("scan-tick");
  });

  it("16. continueScan checkpoints partial progress to storage after each page", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    // Capture storage state right after the FIRST page is checkpointed by
    // making the SECOND fetch throw — partial progress must survive.
    let call = 0;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => {
      call += 1;
      if (call === 1)
        return { ok: true, json: async () => ({ elements: [makeElement("a"), makeElement("b")] }) } as Response;
      throw new Error("worker died mid-scan");
    }) as unknown as typeof fetch;

    // initialize scan state as scanNow would, then drive continueScan directly
    await chrome.storage.local.set(inProgress());
    await sw.continueScan({ sleep: async () => {}, jitter: () => 0, nowMs: () => 1000 }).catch(() => {});

    const stored = await chrome.storage.local.get(null);
    // page 1 was checkpointed before page 2 blew up
    expect((stored.scanItems as unknown[]).length).toBe(2);
    expect(stored.scanCursor).toBe(2); // next page to fetch
    expect(stored.scanInProgress).toBe(true); // not finalized
  });

  it("17. continueScan resumes from a checkpoint without lost/duplicated items", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    // Simulate a mid-scan checkpoint: 2 items already fetched, cursor at 2.
    const recovered = [
      { profileUrl: "a", firstName: "A", lastName: null, headline: null, connectedOn: null, pictureUrl: null },
      { profileUrl: "b", firstName: "B", lastName: null, headline: null, connectedOn: null, pictureUrl: null },
    ];
    await chrome.storage.local.set(inProgress({ scanCursor: 2, scanItems: recovered }));

    // Resume: the next fetch must be for start=2; one more full page, then short.
    const starts: number[] = [];
    let call = 0;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async (url: string) => {
      const m = /start=(\d+)/.exec(url);
      if (m) starts.push(Number(m[1]));
      call += 1;
      const elements = call === 1 ? [makeElement("c"), makeElement("d")] : [makeElement("e")];
      return { ok: true, json: async () => ({ elements }) } as Response;
    }) as unknown as typeof fetch;

    await sw.continueScan({ sleep: async () => {}, jitter: () => 0, nowMs: () => 9 });

    // resumed at the checkpoint cursor, never re-fetched start=0
    expect(starts[0]).toBe(2);
    expect(starts).not.toContain(0);

    const stored = await chrome.storage.local.get(null);
    const pending = pendingConns(stored) as Array<{ profileUrl: string }>;
    // 2 recovered + 3 new, in order, no dupes
    expect(pending.map((c) => c.profileUrl)).toEqual(["a", "b", "c", "d", "e"]);
    expect(stored.scanInProgress ?? false).toBe(false);
  });

  it("17b. resumes an intermediate-version checkpoint whose owner was stored as a raw account id", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    await chrome.storage.local.set(
      inProgress({
        scanAccountId: "acct-1",
        scanCursor: 0,
        scanItems: [],
      }),
    );
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ elements: [] }),
    })) as unknown as typeof fetch;

    await sw.continueScan({ sleep: async () => {}, jitter: () => 0 });

    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress ?? false).toBe(false);
    expect(stored.pendingScans).toMatchObject({ linkedin_extension: { count: 0 } });
  });

  it("17c. an account switch cannot be overwritten by an old scan checkpoint", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    await chrome.storage.local.set(inProgress({ scanAccountId: "id:acct-1" }));
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ elements: [makeElement("old-account")] }),
    })) as unknown as typeof fetch;

    const originalSet = chrome.storage.local.set.bind(chrome.storage.local);
    let releaseCheckpoint: () => void = () => {};
    let checkpointStarted: () => void = () => {};
    const checkpointGate = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    const sawCheckpoint = new Promise<void>((resolve) => {
      checkpointStarted = resolve;
    });
    vi.spyOn(chrome.storage.local, "set").mockImplementation(async (items) => {
      if (Array.isArray(items.scanItems) && items.scanItems.length > 0) {
        checkpointStarted();
        await checkpointGate;
      }
      await originalSet(items);
    });

    const scan = sw.continueScan({ sleep: async () => {}, jitter: () => 0 });
    await sawCheckpoint;
    const nextAccount = { id: "acct-2", displayName: "Other User" };
    const rePair = dispatchExternal(
      { type: "pair", recipe, account: nextAccount },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    releaseCheckpoint();
    await Promise.all([scan, rePair]);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const stored = await chrome.storage.local.get(null);
    expect(stored.account).toMatchObject({ id: "acct-2" });
    expect(stored.scanInProgress ?? false).toBe(false);
    expect(stored.scanItems ?? null).toBeNull();
    expect(stored.pendingScans ?? {}).toEqual({});
  });

  it("18. re-entrant continueScan returns early while one is already running in this SW instance", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    let inflight = 0;
    let maxConcurrent = 0;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => {
      inflight += 1;
      maxConcurrent = Math.max(maxConcurrent, inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight -= 1;
      return { ok: true, json: async () => ({ elements: [makeElement("a"), makeElement("b")] }) } as Response;
    }) as unknown as typeof fetch;

    // arm scan state, then fire two continueScan calls "simultaneously"
    await chrome.storage.local.set(inProgress());
    const a = sw.continueScan({ sleep: async () => {}, jitter: () => 0 });
    const b = sw.continueScan({ sleep: async () => {}, jitter: () => 0 });
    await Promise.all([a, b]);

    // the guard prevented overlapping page-fetches
    expect(maxConcurrent).toBe(1);
  });

  it("19. continueScan with no cookie -> needs network-signin and clears scan state", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue(null);
    const clearAlarm = vi.spyOn(chrome.alarms, "clear");
    await chrome.storage.local.set(inProgress());

    const res = await sw.continueScan({ sleep: async () => {}, jitter: () => 0 });
    expect(res.needs).toBe("network-signin");

    const stored = await chrome.storage.local.get(null);
    expect(stored.needs).toBe("network-signin");
    expect(stored.scanInProgress ?? false).toBe(false);
    expect(clearAlarm).toHaveBeenCalledWith("scan-tick");
  });

  it("20. scan-tick alarm resumes an in-progress, non-stale scan", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = makeFullThenShortFetch(1);
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    await chrome.storage.local.set(inProgress());
    chrome.alarms.onAlarm.dispatch({ name: "scan-tick" });
    await settle();

    expect(fetchSpy).toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress ?? false).toBe(false); // resumed → finished
    expect(stored.needs).toBe("noticed-signin");
  });

  it("21. scan-tick alarm drops a stale scan (older than the cutoff) instead of resuming", async () => {
    const chrome = getChrome();
    await pair();
    const fetchSpy = vi.fn();
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const clearAlarm = vi.spyOn(chrome.alarms, "clear");
    const settle = () => new Promise((r) => setTimeout(r, 25));

    // started > 1h ago → stale zombie
    await chrome.storage.local.set(
      inProgress({ scanCursor: 4, scanStartedAt: Date.now() - 2 * 60 * 60 * 1000 }),
    );
    chrome.alarms.onAlarm.dispatch({ name: "scan-tick" });
    await settle();

    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress ?? false).toBe(false); // dropped
    expect(clearAlarm).toHaveBeenCalledWith("scan-tick"); // tick disarmed
  });

  it("22. registerListeners re-arms the scan-tick alarm on startup for an in-progress non-stale scan", async () => {
    const chrome = getChrome();
    // simulate the SW being torn down mid-scan: state persisted, but a fresh
    // SW instance boots (registered flag reset via a brand-new chrome mock).
    await chrome.storage.local.set(inProgress({ scanCursor: 2 }));
    const createAlarm = vi.spyOn(chrome.alarms, "create");

    sw.registerListenersForTest(); // force re-registration against this chrome
    // startup re-arm is async (reads storage) — let it settle
    await new Promise((r) => setTimeout(r, 10));

    expect(createAlarm).toHaveBeenCalledWith("scan-tick", { periodInMinutes: 0.5 });
  });

  it("22b. a fresh install with no prior scan arms the alarm from now", async () => {
    const chrome = getChrome();
    const settle = () => new Promise((r) => setTimeout(r, 25));
    const createAlarm = vi.spyOn(chrome.alarms, "create");

    chrome.runtime.onInstalled.dispatch({ reason: "install" });
    await settle();

    expect(createAlarm).toHaveBeenCalledTimes(1);
    const [name, info] = createAlarm.mock.calls[0] as [string, { periodInMinutes?: number; when?: number }];
    expect(name).toBe("scan");
    expect(info.periodInMinutes).toBe(360);
    expect(info.when).toBeGreaterThan(Date.now());
  });

  it("22c. an old installation on a longer cadence is re-armed to check soon, so an overdue network catches up", async () => {
    const chrome = getChrome();
    const settle = () => new Promise((r) => setTimeout(r, 25));
    await chrome.storage.local.set({ lastScanAt: Date.now() - 5 * 24 * 60 * 60 * 1000 });
    chrome.alarms.create("scan", { periodInMinutes: 4320 });
    const createAlarm = vi.spyOn(chrome.alarms, "create");

    chrome.runtime.onInstalled.dispatch({ reason: "update", previousVersion: "1.3.0" });
    await settle();

    expect(createAlarm).toHaveBeenCalledTimes(1);
    const [name, info] = createAlarm.mock.calls[0] as [string, { periodInMinutes?: number; when?: number }];
    expect(name).toBe("scan");
    expect(info.periodInMinutes).toBe(360);
    expect(info.when).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("22d. a browser update that fires onInstalled again leaves an already-current alarm untouched", async () => {
    const chrome = getChrome();
    const settle = () => new Promise((r) => setTimeout(r, 25));
    chrome.alarms.create("scan", { periodInMinutes: 360 });
    const createAlarm = vi.spyOn(chrome.alarms, "create");

    chrome.runtime.onInstalled.dispatch({ reason: "chrome_update" });
    await settle();

    expect(createAlarm).not.toHaveBeenCalled();
  });

  it("23. getStatus exposes scanning + scannedCount while a scan is in progress (E2)", async () => {
    const chrome = getChrome();
    await pair();
    await chrome.storage.local.set(
      inProgress({
        scanCursor: 6,
        scanItems: [{ profileUrl: "a" }, { profileUrl: "b" }, { profileUrl: "c" }],
      }),
    );
    const res = (await dispatchInternal({ type: "getStatus" })) as Record<string, unknown>;
    expect(res.scanning).toBe(true);
    expect(res.scannedCount).toBe(3);
  });

  it.each(["x", "x_extension"])("counts %s history messages and pages instead of the checkpoint wrapper", async (source) => {
    const chrome = getChrome();
    await pair();
    await chrome.storage.local.set(inProgress({ scanSource: source, scanItems: [{
      version: 1, ownerId: "10", jobs: [], messages: { first: {}, second: {} },
      visited: ["page-a", "page-b", "page-c"], conversations: [], excluded: [],
    }] }));
    const res = (await dispatchInternal({ type: "getStatus" })) as Record<string, unknown>;
    expect(res.scannedCount).toBe(2);
    expect(res.scannedPages).toBe(3);
  });

  it("23b. getStatus reports scanning false + zero count when idle", async () => {
    await pair();
    const res = (await dispatchInternal({ type: "getStatus" })) as Record<string, unknown>;
    expect(res.scanning).toBe(false);
    expect(res.scannedCount).toBe(0);
  });

  // ── Reconcile from server history (E5) ──────────────────────────────────────

  // ── NT-66 auto-scan on pair + scan-twice fix (Cause B) ──────────────────────

  it("26. pair auto-scans every source whose host permission is already granted (reconnect needs no click)", async () => {
    const chrome = getChrome();
    // permission already granted + a valid network session BEFORE pairing
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = makeFullThenShortFetch(1);
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    await pair();
    await settle(); // let the fire-and-forget auto-scan run

    // the granted source was scanned with no manual click → a pending scan exists
    expect(fetchSpy).toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(pendingConns(stored).length).toBeGreaterThan(0);
    expect(stored.needs).toBe("noticed-signin");
  });

  it("26b. pair does NOT auto-scan when no host permission is granted (first-time user)", async () => {
    const chrome = getChrome();
    // contains defaults to false in the mock; cookies present but irrelevant
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = vi.fn();
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    await pair();
    await settle();

    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(stored.pendingScans ?? null).toBeNull();
  });

  it("26c. pair auto-scan respects the scan throttle — a recipe-refresh re-pair right after a scan does NOT re-scan (prevents the /x/sync → re-pair → scan loop)", async () => {
    const chrome = getChrome();
    // Host granted + a valid session, exactly as when the /x/sync handoff page
    // (SyncBroker) re-pairs after a finished scan to refresh the served recipe.
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    // A valid (empty) response so the buggy path fully scans rather than throwing
    // — the only signal we assert on is whether fetch was called at all.
    const fetchSpy = vi.fn(
      async () => ({ ok: true, json: async () => ({ elements: [] }) }) as Response,
    );
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    // A scan finalized moments ago (finalizeScan stamps lastScanStartedAt).
    await chrome.storage.local.set({ account, lastScanStartedAt: Date.now() });

    await pair(); // the SyncBroker recipe-refresh re-pair
    await settle();

    // Throttled just like the three-day alarm → no re-scan. Otherwise the re-pair
    // scans → finalizes → opens another /x/sync tab → re-pairs → scans …, an
    // unbounded loop that hammers LinkedIn/X (account-ban risk).
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("26d. pair preserves a pending payload and reopens its handoff without rescanning", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = vi.fn(async () => Response.json({ account }));
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const tabSpy = vi.spyOn(chrome.tabs, "create");
    const settle = () => new Promise((r) => setTimeout(r, 25));

    // Brave can leave the first-party handoff unconfirmed when that tab is
    // redirected away (the reported localhost OAuth callback is one example).
    // Older installs can have this pending payload without lastScanStartedAt.
    // A re-pair must preserve it, skip the network scan, and reopen the
    // first-party handoff so the cached upload can be retried.
    await chrome.storage.local.set({
      ...pending([{ profileUrl: "already-scanned" }]),
      account,
      lastScanStartedAt: null,
      needs: "noticed-signin",
    });

    await pair();
    await settle();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tabSpy).toHaveBeenCalledTimes(1);
    const stored = await chrome.storage.local.get(null);
    expect(pendingConns(stored)).toEqual([{ profileUrl: "already-scanned" }]);
  });

  it("27. scanNow sets scanInProgress + arms the tick SYNCHRONOUSLY and acks before the CSRF cookie round-trip (Cause B)", async () => {
    const chrome = getChrome();
    await pair();
    // freeze the scan at buildCsrfHeaders so we can observe the state set BEFORE it.
    let releaseCookie: () => void = () => {};
    vi.spyOn(chrome.cookies, "get").mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseCookie = () => resolve({ name: "tok", value: "abc" });
        }),
    );
    const createAlarm = vi.spyOn(chrome.alarms, "create");
    (globalThis as unknown as { fetch: typeof fetch }).fetch =
      makeFullThenShortFetch(1) as unknown as typeof fetch;

    const res = (await dispatchInternal({ type: "scanNow" })) as Record<string, unknown>;
    expect(res).toMatchObject({ ok: true });
    // armed synchronously — before the (still-pending) cookie read resolves
    expect(createAlarm).toHaveBeenCalledWith("scan-tick", { periodInMinutes: 0.5 });

    // a getStatus right after the ack already sees scanning:true (poller won't bail)
    const mid = (await dispatchInternal({ type: "getStatus" })) as Record<string, unknown>;
    expect(mid.scanning).toBe(true);
    expect(mid.scanningSource).toBe("linkedin_extension");

    // now let the frozen scan proceed to completion
    releaseCookie();
    await new Promise((r) => setTimeout(r, 25));
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress ?? false).toBe(false);
    expect(pendingConns(stored).length).toBeGreaterThan(0);
  });

  it("27b. scanNow persists remaining sources before the first source starts", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe, x: xRecipe },
      account,
      noticedOrigin: "https://asknoticed.com",
    });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    let releaseCookie: () => void = () => {};
    const cookieGate = new Promise<{ name: string; value: string }>((resolve) => {
      releaseCookie = () => resolve({ name: "tok", value: "abc" });
    });
    vi.spyOn(chrome.cookies, "get").mockReturnValue(cookieGate);
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ elements: [] }),
    })) as unknown as typeof fetch;

    await dispatchInternal({ type: "scanNow" });
    const started = await chrome.storage.local.get(null);
    releaseCookie();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    expect(started.scanSource).toBe("linkedin_extension");
    expect(started.scanQueue).toEqual(["x"]);
  });

  it("27c. startup drains a persisted remaining-source queue after the previous source finalized", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe, x: xRecipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [] },
          count: 0,
        },
      },
      scanInProgress: false,
      scanSource: null,
      scanQueue: ["x"],
    });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ elements: [] }),
    })) as unknown as typeof fetch;

    sw.registerListenersForTest();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    const stored = await chrome.storage.local.get(null);
    expect(stored.scanQueue).toEqual([]);
    expect(stored.pendingScans).toMatchObject({
      linkedin_extension: { count: 0 },
      x: { count: 0 },
    });
  });

  it("27d. a stale scan tick abandons the first source and drains the persisted queue", async () => {
    const chrome = getChrome();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe, x: xRecipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      ...inProgress({
        scanStartedAt: Date.now() - 2 * 60 * 60 * 1000,
        scanQueue: ["x"],
      }),
    });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ elements: [] }),
    })) as unknown as typeof fetch;

    chrome.alarms.onAlarm.dispatch({ name: "scan-tick" });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    const stored = await chrome.storage.local.get(null);
    expect(stored).toMatchObject({
      scanQueue: [],
      scanInProgress: false,
      pendingScans: { x: { count: 0 } },
    });
  });

  it("27e. startup abandons a stale first source and drains the persisted queue", async () => {
    const chrome = getChrome();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe, x: xRecipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      ...inProgress({
        scanStartedAt: Date.now() - 2 * 60 * 60 * 1000,
        scanQueue: ["x"],
      }),
    });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ elements: [] }),
    })) as unknown as typeof fetch;

    sw.registerListenersForTest();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    const stored = await chrome.storage.local.get(null);
    expect(stored.scanQueue).toEqual([]);
    expect(stored.pendingScans).toMatchObject({ x: { count: 0 } });
  });

  it("keeps the queued scan while a handoff is blocked and reopens it on a noticed.so sign-in", async () => {
    const chrome = getChrome();
    await settle();
    const origin = ACCOUNT_ORIGIN;
    await chrome.storage.local.set({
      account, noticedOrigin: origin, needs: "noticed-signin",
      ...pending([{ profileUrl: "queued" }]),
      handoffBlockedAt: Date.now(),
    });
    const createTab = vi.spyOn(chrome.tabs, "create");
    const session = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", session);

    sw.registerListenersForTest();
    await settle();
    chrome.alarms.onAlarm.dispatch({ name: "scan" });
    await settle();

    expect(createTab).not.toHaveBeenCalled();
    expect(pendingConns(await chrome.storage.local.get(null))).toEqual([{ profileUrl: "queued" }]);

    // Chrome still reports noticed.so session cookies (the manifest keeps that
    // host). The asknoticed.com sync page carries that session over.
    chrome.cookies.onChanged.dispatch({
      removed: false, cookie: { name: "__Secure-authjs.session-token", domain: "www.noticed.so" }, cause: "explicit",
    });
    await vi.waitFor(() => expect(createTab).toHaveBeenCalledExactlyOnceWith({
      url: origin + "/x/sync?ext_id=test-extension-id&source=linkedin_extension",
      active: false,
    }));
    expect(session).not.toHaveBeenCalled();
  });

  it("ignores session cookies on other hosts", async () => {
    const chrome = getChrome();
    await settle();
    await chrome.storage.local.set({
      account, noticedOrigin: ACCOUNT_ORIGIN, ...pending([{ profileUrl: "queued" }]), handoffBlockedAt: Date.now(),
    });
    const createTab = vi.spyOn(chrome.tabs, "create");
    sw.registerListenersForTest();
    await settle();
    chrome.cookies.onChanged.dispatch({
      removed: false, cookie: { name: "__Secure-authjs.session-token", domain: "noticed.so.attacker.test" }, cause: "explicit",
    });
    await settle();
    expect(createTab).not.toHaveBeenCalled();
  });

  it("queues a newly finished scan without opening a tab while a handoff is blocked", async () => {
    const chrome = getChrome();
    await pair();
    await chrome.storage.local.set({ handoffBlockedAt: Date.now() });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const createTab = vi.spyOn(chrome.tabs, "create");

    await expect(sw.runScan(undefined, {
      fetchImpl: async () => Response.json({ elements: [makeElement("queued")] }),
      sleep: async () => {},
    })).resolves.toMatchObject({ ok: true, count: 1 });

    expect(createTab).not.toHaveBeenCalled();
    expect(pendingConns(await chrome.storage.local.get(null))).toHaveLength(1);
  });

  it("hands off a fresh scan even if a previous failed broker is still open", async () => {
    const chrome = getChrome();
    await pair();
    const url = ACCOUNT_ORIGIN + "/x/sync?ext_id=test-extension-id&source=linkedin_extension";
    await chrome.storage.local.set({
      ...pending([{ profileUrl: "old" }]),
      syncTabId: 99,
      syncTabIds: { linkedin_extension: 99 },
    });
    vi.stubGlobal("fetch", async () => Response.json({ account }));
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    vi.spyOn(chrome.tabs, "get").mockResolvedValue({ id: 99, url });
    const createTab = vi.spyOn(chrome.tabs, "create");
    const removeTab = vi.spyOn(chrome.tabs, "remove");

    await expect(sw.runScan(undefined, {
      fetchImpl: async () => Response.json({ elements: [makeElement("fresh")] }),
      sleep: async () => {},
          })).resolves.toMatchObject({ ok: true, count: 1 });

    expect(createTab).toHaveBeenCalledExactlyOnceWith({ url, active: false });
    expect(removeTab).toHaveBeenCalledWith(99);
    expect(pendingConns(await chrome.storage.local.get(null))).toMatchObject([{ profileUrl: "fresh" }]);
  });

  it("27f. startup reopens a durable pending handoff when no tab was recorded", async () => {
    const chrome = getChrome();
    vi.stubGlobal("fetch", async () => Response.json({ account }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [] },
          count: 0,
        },
      },
      scanInProgress: false,
      scanQueue: [],
      syncTabIds: {},
    });
    const createTab = vi.spyOn(chrome.tabs, "create");

    sw.registerListenersForTest();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    expect(createTab).toHaveBeenCalledWith({
      url: "https://asknoticed.com/x/sync?ext_id=test-extension-id&source=linkedin_extension",
      active: false,
    });
    const stored = await chrome.storage.local.get(null);
    expect(stored.syncTabIds).toMatchObject({ linkedin_extension: 1 });
  });

  it("27g. startup and a simultaneous pair open only one durable handoff tab", async () => {
    const chrome = getChrome();
    vi.stubGlobal("fetch", async () => Response.json({ account }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await chrome.storage.local.set({
      recipe,
      recipes: { linkedin_extension: recipe },
      account,
      noticedOrigin: "https://asknoticed.com",
      pendingScans: {
        linkedin_extension: {
          source: "linkedin_extension",
          ingestPath: recipe.ingestPath,
          payload: { connections: [] },
          count: 0,
          accountKey: "id:acct-1",
        },
      },
      scanInProgress: false,
      scanQueue: [],
      syncTabIds: {},
    });
    let releaseCreate: () => void = () => {};
    let firstCreateStarted: () => void = () => {};
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const sawFirstCreate = new Promise<void>((resolve) => {
      firstCreateStarted = resolve;
    });
    const createTab = vi.spyOn(chrome.tabs, "create").mockImplementation(async (props) => {
      firstCreateStarted();
      await createGate;
      return { id: 1, url: props.url };
    });
    vi.spyOn(chrome.tabs, "get").mockResolvedValue({
      id: 1,
      url: "https://asknoticed.com/x/sync?ext_id=test-extension-id&source=linkedin_extension",
    });

    sw.registerListenersForTest();
    await sawFirstCreate;
    await dispatchExternal({ type: "pair", recipe, account }, noticedSender);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(createTab).toHaveBeenCalledTimes(1);
    releaseCreate();
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(createTab).toHaveBeenCalledTimes(1);
  });

  // ── NT-63 owner-profile pass (LinkedIn) + tweets pass (X) ────────────────────

  it("28. LinkedIn owner-profile pass fetches the recipe endpoints ({self} interpolated) and threads raw JSON as ownerProfile", async () => {
    const chrome = getChrome();
    const opRecipe = {
      ...recipe,
      ownerProfile: {
        selfIdSource: { listPathTemplate: "/voyager/api/me", idPath: "miniProfile.publicIdentifier" },
        endpoints: [{ key: "profileView", pathTemplate: "/voyager/api/identity/profiles/{self}/profileView" }],
      },
    };
    await dispatchExternal({ type: "pair", recipe: opRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    let connCall = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { publicIdentifier: "me-vanity" } }) } as Response;
      if (url.includes("/profileView"))
        return { ok: true, json: async () => ({ profile: { firstName: "Jane" } }) } as Response;
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);

    const stored = await chrome.storage.local.get(null);
    const payload = (stored.pendingScans as Record<string, { payload: Record<string, unknown> }>).linkedin_extension.payload;
    expect(payload.ownerProfile).toEqual({ profileView: { profile: { firstName: "Jane" } } });
    // {self} was interpolated with the id resolved from selfIdSource.idPath
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/profiles/me-vanity/profileView"),
      expect.anything(),
    );
    // connections still imported normally alongside the best-effort owner pass
    expect(pendingConns(stored).length).toBe(2);
  });

  it("28b. a failing owner-profile pass does NOT fail the connections import (best-effort)", async () => {
    const chrome = getChrome();
    const opRecipe = {
      ...recipe,
      ownerProfile: {
        selfIdSource: { listPathTemplate: "/voyager/api/me", idPath: "miniProfile.publicIdentifier" },
        endpoints: [{ key: "profileView", pathTemplate: "/voyager/api/identity/profiles/{self}/profileView" }],
      },
    };
    await dispatchExternal({ type: "pair", recipe: opRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    let connCall = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me")) throw new Error("me endpoint down");
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);
    const stored = await chrome.storage.local.get(null);
    const payload = (stored.pendingScans as Record<string, { payload: Record<string, unknown> }>).linkedin_extension.payload;
    expect(pendingConns(stored).length).toBe(2); // connections survived
    expect("ownerProfile" in payload).toBe(false); // failed pass → key omitted
  });

  // ── NT-99 follow-up: LinkedIn per-conversation had_reply probe ──────────────

  const liMessagesRecipe = {
    ...recipe,
    messages: {
      listPathTemplate: "/msg/conversations?self={self}",
      pageSize: 100,
      selfIdSource: { listPathTemplate: "/voyager/api/me", idPath: "miniProfile.entityUrn", extract: "([^:]+)$" },
      excludeUnreplied: false,
      messageFieldMap: {
        mode: "participantConversations",
        elementsPath: "data.messengerConversationsBySyncToken.elements",
        participantsPath: "conversationParticipants",
        participantSelfIdPath: "hostIdentityUrn",
        participantHandlePath: "participantType.member.profileUrl",
        lastActivityAtPath: "lastActivityAt",
        groupChatPath: "groupChat",
        unreadCountPath: "unreadCount",
        counterpartUrlPrefix: "",
      },
      messageEvents: {
        urlTemplate: "/msg/events?conversationUrn={conversationUrn}",
        conversationUrnPath: "entityUrn",
        elementsPath: "data.messengerMessagesByConversation.elements",
        senderIdPath: "sender.hostIdentityUrn",
        maxConversations: 150,
        jitterMinMs: 0,
        jitterMaxMs: 0,
      },
    },
  };
  const convo = (urn: string, handle: string, lastAt: number) => ({
    entityUrn: urn,
    groupChat: false,
    unreadCount: 0,
    lastActivityAt: lastAt,
    conversationParticipants: [
      { hostIdentityUrn: "urn:li:fsd_profile:ACoAACself", participantType: { member: { profileUrl: "https://www.linkedin.com/in/me" } } },
      { hostIdentityUrn: "urn:li:fsd_profile:ACoAAA" + handle, participantType: { member: { profileUrl: "https://www.linkedin.com/in/" + handle } } },
    ],
  });
  const conversationsPage = {
    data: {
      messengerConversationsBySyncToken: {
        elements: [
          convo("urn:li:msg_conversation:jane", "jane", 1750000900000),
          convo("urn:li:msg_conversation:bob", "bob", 1750000000000),
        ],
      },
    },
  };
  // `body` present on every event to prove the probe never reads message text.
  const evt = (senderUrn: string) => ({ sender: { hostIdentityUrn: senderUrn }, body: { text: "SECRET BODY" } });
  const eventsFor = (urn: string) => {
    const senders = urn.includes("jane")
      ? ["urn:li:fsd_profile:ACoAACself", "urn:li:fsd_profile:ACoAAAjane"] // two-way
      : ["urn:li:fsd_profile:ACoAACself"]; // bob: outbound only, unreplied
    return { data: { messengerMessagesByConversation: { elements: senders.map(evt) } } };
  };
  function messagesPayload(stored: Record<string, unknown>): Array<Record<string, unknown>> {
    const ps = stored.pendingScans as Record<string, { payload?: { messages?: Array<Record<string, unknown>> } }> | undefined;
    return ps?.linkedin_extension?.payload?.messages ?? [];
  }

  it("29-li. probes recent conversations for had_reply (two-way=true, one-way=false) and never captures message text", async () => {
    const chrome = getChrome();
    await dispatchExternal({ type: "pair", recipe: liMessagesRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    let connCall = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }) } as Response;
      if (url.includes("/msg/events")) {
        const urn = decodeURIComponent(url);
        return { ok: true, json: async () => eventsFor(urn) } as Response;
      }
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => conversationsPage } as Response;
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);

    const stored = await chrome.storage.local.get(null);
    const msgs = messagesPayload(stored);
    const byCp = Object.fromEntries(msgs.map((m) => [m.counterpartProfileUrl, m.had_reply]));
    expect(byCp["https://www.linkedin.com/in/jane"]).toBe(true);
    expect(byCp["https://www.linkedin.com/in/bob"]).toBe(false);
    // Connections still imported alongside the best-effort probe.
    expect(pendingConns(stored).length).toBe(2);
    // No message text ever leaves the extension.
    expect(JSON.stringify(stored.pendingScans)).not.toContain("SECRET");
  });

  it("29-li-events. with a sentAtPath the probe also sends each message's time and side, and no extra request (NT-401)", async () => {
    const chrome = getChrome();
    const timedRecipe = {
      ...liMessagesRecipe,
      messages: {
        ...liMessagesRecipe.messages,
        messageEvents: { ...liMessagesRecipe.messages.messageEvents, sentAtPath: "deliveredAt" },
      },
    };
    const timedEventsFor = (urn: string) => {
      const page = eventsFor(urn);
      const elements = page.data.messengerMessagesByConversation.elements
        .map((element, index) => ({ ...element, deliveredAt: 1750000000000 + index * 60_000 }));
      return { data: { messengerMessagesByConversation: { elements } } };
    };
    await dispatchExternal({ type: "pair", recipe: timedRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    let connCall = 0;
    const probed: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }) } as Response;
      if (url.includes("/msg/events")) {
        probed.push(decodeURIComponent(url));
        return { ok: true, json: async () => timedEventsFor(decodeURIComponent(url)) } as Response;
      }
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => conversationsPage } as Response;
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });
    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);
    const stored = await chrome.storage.local.get(null);
    const byCp = Object.fromEntries(messagesPayload(stored).map((m) => [m.counterpartProfileUrl, m]));
    expect(byCp["https://www.linkedin.com/in/jane"]).toMatchObject({
      had_reply: true,
      events: [
        { sentAt: new Date(1750000000000).toISOString(), direction: "sent" },
        { sentAt: new Date(1750000060000).toISOString(), direction: "received" },
      ],
    });
    expect(byCp["https://www.linkedin.com/in/bob"]).toMatchObject({
      had_reply: false,
      events: [{ sentAt: new Date(1750000000000).toISOString(), direction: "sent" }],
    });
    // The conversations list cannot say who wrote last (it guesses "sent" for a
    // read conversation); the page can, so the summary takes the last message's side.
    expect(byCp["https://www.linkedin.com/in/jane"]!.direction).toBe("received");
    expect(byCp["https://www.linkedin.com/in/bob"]!.direction).toBe("sent");
    expect((stored.hadReplyByConversation as Record<string, unknown>)["urn:li:msg_conversation:jane"])
      .toEqual({
        at: 1750000900000,
        had_reply: true,
        direction: "received",
        sentAt: new Date(1750000060000).toISOString(),
      });
    // The summary names the last message by its own sent time, not the conversation's
    // last-activity time, so noticed keeps one row for it across scans.
    expect(byCp["https://www.linkedin.com/in/jane"]!.lastMessageAt).toBe(new Date(1750000060000).toISOString());
    expect(JSON.stringify(stored.pendingScans)).not.toContain("SECRET");
    // Still one events request per conversation: the times come from the same page.
    expect(probed).toHaveLength(2);
  });

  it("29-li-events-c. two conversations with the same person send both conversations' messages (NT-401)", async () => {
    const chrome = getChrome();
    const timedRecipe = {
      ...liMessagesRecipe,
      messages: {
        ...liMessagesRecipe.messages,
        messageEvents: { ...liMessagesRecipe.messages.messageEvents, sentAtPath: "deliveredAt" },
      },
    };
    // A normal thread and an older second thread (an InMail, say) with jane.
    const twoThreads = {
      data: {
        messengerConversationsBySyncToken: {
          elements: [
            convo("urn:li:msg_conversation:jane-new", "jane", 1750000900000),
            convo("urn:li:msg_conversation:jane-old", "jane", 1740000000000),
          ],
        },
      },
    };
    const self = "urn:li:fsd_profile:ACoAACself";
    const jane = "urn:li:fsd_profile:ACoAAAjane";
    const pageFor = (urn: string) => ({
      data: {
        messengerMessagesByConversation: {
          elements: urn.includes("jane-new")
            ? [{ ...evt(self), deliveredAt: 1750000900000 }]
            : [{ ...evt(jane), deliveredAt: 1740000000000 }],
        },
      },
    });
    await dispatchExternal({ type: "pair", recipe: timedRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    let connCall = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: self } }) } as Response;
      if (url.includes("/msg/events"))
        return { ok: true, json: async () => pageFor(decodeURIComponent(url)) } as Response;
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => twoThreads } as Response;
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });
    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);
    const msgs = messagesPayload(await chrome.storage.local.get(null))
      .filter((m) => m.counterpartProfileUrl === "https://www.linkedin.com/in/jane");
    const sent = new Set(msgs.flatMap((m) => (m.events as Array<{ sentAt: string; direction: string }> | undefined) ?? [])
      .map((event) => `${event.sentAt}|${event.direction}`));
    expect(sent).toEqual(new Set([
      `${new Date(1740000000000).toISOString()}|received`,
      `${new Date(1750000900000).toISOString()}|sent`,
    ]));
    // One side wrote in each thread: between them it went both ways, and I wrote last.
    for (const m of msgs) expect(m).toMatchObject({ had_reply: true, direction: "sent" });
  });

  it("29-li-events-b. a conversation whose verdict comes from the cache sends no messages (NT-401)", async () => {
    const chrome = getChrome();
    const timedRecipe = {
      ...liMessagesRecipe,
      messages: {
        ...liMessagesRecipe.messages,
        messageEvents: { ...liMessagesRecipe.messages.messageEvents, sentAtPath: "deliveredAt" },
      },
    };
    await dispatchExternal({ type: "pair", recipe: timedRecipe, account }, noticedSender);
    await chrome.storage.local.set({
      hadReplyByConversation: {
        "urn:li:msg_conversation:jane": {
          at: 1750000900000,
          had_reply: true,
          direction: "received",
          sentAt: "2025-06-15T15:06:40.000Z",
        },
        "urn:li:msg_conversation:bob": { at: 1750000000000, had_reply: false },
      },
    });
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    let connCall = 0;
    let probes = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }) } as Response;
      if (url.includes("/msg/events")) {
        probes += 1;
        return { ok: true, json: async () => eventsFor(decodeURIComponent(url)) } as Response;
      }
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => conversationsPage } as Response;
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });
    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);
    expect(probes).toBe(0);
    const msgs = messagesPayload(await chrome.storage.local.get(null));
    expect(msgs.map((m) => m.had_reply).sort()).toEqual([false, true]);
    expect(msgs.every((m) => m.events === undefined)).toBe(true);
    // The side read on an earlier scan is kept; without one, the list's guess stands.
    const byCp = Object.fromEntries(msgs.map((m) => [m.counterpartProfileUrl, m]));
    expect(byCp["https://www.linkedin.com/in/jane"]!.direction).toBe("received");
    expect(byCp["https://www.linkedin.com/in/bob"]!.direction).toBe("sent");
    // And so is the last message's own time, so this scan names the same message.
    expect(byCp["https://www.linkedin.com/in/jane"]!.lastMessageAt).toBe("2025-06-15T15:06:40.000Z");
    expect(byCp["https://www.linkedin.com/in/bob"]!.lastMessageAt).toBe(new Date(1750000000000).toISOString());
  });

  it("29-li-b. a failing events probe degrades gracefully: had_reply omitted, messages + connections still import", async () => {
    const chrome = getChrome();
    await dispatchExternal({ type: "pair", recipe: liMessagesRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    let connCall = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }) } as Response;
      if (url.includes("/msg/events")) throw new Error("events endpoint down");
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => conversationsPage } as Response;
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);

    const stored = await chrome.storage.local.get(null);
    const msgs = messagesPayload(stored);
    expect(msgs.length).toBe(2); // conversations still captured (summary)
    for (const m of msgs) expect("had_reply" in m).toBe(false); // probe failed → omitted
    expect(pendingConns(stored).length).toBe(2);
  });

  it("29-li-c. Rest.li-encodes the urn VALUE while leaving the template's structural parens intact (the v1.2.5 HTTP-400 bug)", async () => {
    const chrome = getChrome();
    // The REAL served template: `variables=(conversationUrn:…)` — those OUTER
    // parens are Rest.li grammar and must stay literal. Only the substituted
    // value may be encoded. (This is why we can't just encode the whole URL.)
    const realTemplateRecipe = {
      ...liMessagesRecipe,
      messages: {
        ...liMessagesRecipe.messages,
        messageEvents: {
          ...liMessagesRecipe.messages.messageEvents,
          urlTemplate:
            "/msg/events/graphql?queryId=messengerMessages.abc123&variables=(conversationUrn:{conversationUrn})",
        },
      },
    };
    await dispatchExternal({ type: "pair", recipe: realTemplateRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    // The REAL urn shape from a live session: the id is itself parenthesised.
    // encodeURIComponent leaves ( and ) raw → Rest.li 400s on every probe.
    const realUrn = "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAAjane,2-N2Qw==)";
    const page = {
      data: {
        messengerConversationsBySyncToken: {
          elements: [{ ...convo("x", "jane", 1750000900000), entityUrn: realUrn }],
        },
      },
    };
    const probeUrls: string[] = [];
    const connCallRef = { n: 0 };
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }) } as Response;
      if (url.includes("/msg/events")) {
        probeUrls.push(url);
        return { ok: true, json: async () => eventsFor("jane") } as Response;
      }
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => page } as Response;
      connCallRef.n += 1;
      const elements = connCallRef.n === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });

    const res = await sw.runScan(undefined, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);

    expect(probeUrls.length).toBe(1);
    const url = probeUrls[0]!;
    // The template's structural Rest.li parens survive verbatim...
    expect(url).toContain("&variables=(conversationUrn:");
    expect(url.endsWith(")")).toBe(true);
    // ...and the VALUE between them carries no raw sub-delimiter — the bug.
    const value = url.slice(url.indexOf("(conversationUrn:") + "(conversationUrn:".length, -1);
    expect(value).not.toMatch(/[()]/);
    expect(value).toContain("%28");
    expect(value).toContain("%29");
    // The encoded value still round-trips to the exact urn the server sent us.
    expect(decodeURIComponent(value)).toBe(realUrn);
    // End-to-end: a correctly-encoded probe still yields the two-way verdict.
    const msgs = messagesPayload(await chrome.storage.local.get(null));
    expect(msgs[0]!.had_reply).toBe(true);
  });

  // Build a scan-scoped fetchImpl over a mutable conversations page + per-urn
  // events responder, so each scan's probe fetches can be counted independently.
  function liFetchImpl(
    page: () => unknown,
    events: (decodedUrl: string) => unknown,
    connCallRef: { n: number },
  ) {
    return vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }) } as Response;
      if (url.includes("/msg/events"))
        return { ok: true, json: async () => events(decodeURIComponent(url)) } as Response;
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => page() } as Response;
      connCallRef.n += 1;
      const elements = connCallRef.n === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });
  }
  const eventsFetchCount = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls.filter((c) => String(c[0]).includes("/msg/events")).length;

  it("29-li-c. re-scan with NO new activity probes zero conversations and re-attaches cached had_reply verdicts", async () => {
    const chrome = getChrome();
    await dispatchExternal({ type: "pair", recipe: liMessagesRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const deps = { sleep: async () => {}, jitter: () => 0, nowMs: () => 1 };

    // Scan 1: both conversations probed (empty cache).
    const conn1 = { n: 0 };
    const fetch1 = liFetchImpl(() => conversationsPage, eventsFor, conn1);
    expect((await sw.runScan(undefined, { ...deps, fetchImpl: fetch1 as unknown as typeof fetch })).ok).toBe(true);
    expect(eventsFetchCount(fetch1)).toBe(2);
    const stored1 = await chrome.storage.local.get(null);
    const cache = stored1.hadReplyByConversation as Record<string, { at: number; had_reply: boolean }>;
    expect(cache["urn:li:msg_conversation:jane"]).toMatchObject({ had_reply: true });
    expect(cache["urn:li:msg_conversation:bob"]).toMatchObject({ had_reply: false });

    // Scan 2: identical conversations page (no new activity) → ZERO events
    // fetches, but the payload still carries the cached verdicts (a one-way
    // conversation must not silently regress to legacy log-everything).
    const conn2 = { n: 0 };
    const fetch2 = liFetchImpl(() => conversationsPage, eventsFor, conn2);
    expect((await sw.runScan(undefined, { ...deps, fetchImpl: fetch2 as unknown as typeof fetch })).ok).toBe(true);
    expect(eventsFetchCount(fetch2)).toBe(0);
    const stored2 = await chrome.storage.local.get(null);
    const byCp = Object.fromEntries(messagesPayload(stored2).map((m) => [m.counterpartProfileUrl, m.had_reply]));
    expect(byCp["https://www.linkedin.com/in/jane"]).toBe(true);
    expect(byCp["https://www.linkedin.com/in/bob"]).toBe(false);
  });

  it("29-li-d. only a conversation with NEW activity is re-probed; its verdict updates, others come from cache", async () => {
    const chrome = getChrome();
    await dispatchExternal({ type: "pair", recipe: liMessagesRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const deps = { sleep: async () => {}, jitter: () => 0, nowMs: () => 1 };

    // Scan 1: jane two-way, bob one-way.
    const conn1 = { n: 0 };
    const fetch1 = liFetchImpl(() => conversationsPage, eventsFor, conn1);
    expect((await sw.runScan(undefined, { ...deps, fetchImpl: fetch1 as unknown as typeof fetch })).ok).toBe(true);

    // Scan 2: bob has NEW activity (he finally replied) — jane unchanged.
    const bumped = {
      data: {
        messengerConversationsBySyncToken: {
          elements: [
            convo("urn:li:msg_conversation:jane", "jane", 1750000900000),
            convo("urn:li:msg_conversation:bob", "bob", 1750009999000),
          ],
        },
      },
    };
    const bobNowTwoWay = (urn: string) =>
      urn.includes("bob")
        ? { data: { messengerMessagesByConversation: { elements: [evt("urn:li:fsd_profile:ACoAACself"), evt("urn:li:fsd_profile:ACoAAAbob")] } } }
        : eventsFor(urn);
    const conn2 = { n: 0 };
    const fetch2 = liFetchImpl(() => bumped, bobNowTwoWay, conn2);
    expect((await sw.runScan(undefined, { ...deps, fetchImpl: fetch2 as unknown as typeof fetch })).ok).toBe(true);

    // Only bob was re-probed; jane's verdict came from the cache.
    expect(eventsFetchCount(fetch2)).toBe(1);
    expect(String(fetch2.mock.calls.find((c) => String(c[0]).includes("/msg/events"))?.[0])).toContain("bob");
    const stored = await chrome.storage.local.get(null);
    const byCp = Object.fromEntries(messagesPayload(stored).map((m) => [m.counterpartProfileUrl, m.had_reply]));
    expect(byCp["https://www.linkedin.com/in/bob"]).toBe(true); // updated verdict
    expect(byCp["https://www.linkedin.com/in/jane"]).toBe(true); // cached
  });

  it("29-li-e. circuit breaker: 5 consecutive failed probes abort the pass; cached verdicts from prior scans still re-attach", async () => {
    const chrome = getChrome();
    await dispatchExternal({ type: "pair", recipe: liMessagesRecipe, account }, noticedSender);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const deps = { sleep: async () => {}, jitter: () => 0, nowMs: () => 1 };

    // Scan 1: healthy — jane (two-way) + bob (one-way) verdicts get cached.
    const conn1 = { n: 0 };
    const fetch1 = liFetchImpl(() => conversationsPage, eventsFor, conn1);
    expect((await sw.runScan(undefined, { ...deps, fetchImpl: fetch1 as unknown as typeof fetch })).ok).toBe(true);

    // Scan 2: 8 NEW conversations appear (all need probes — e.g. a queryId
    // rotation broke the events endpoint) + jane/bob unchanged. Every events
    // fetch now 500s: the breaker must stop the pass after 5 consecutive
    // failures instead of hammering all 8 (the v1.2.3 ban-risk fingerprint).
    const withNew = {
      data: {
        messengerConversationsBySyncToken: {
          elements: [
            ...Array.from({ length: 8 }, (_v, i) =>
              convo(`urn:li:msg_conversation:new${i}`, `new${i}`, 1750010000000 + i),
            ),
            convo("urn:li:msg_conversation:jane", "jane", 1750000900000),
            convo("urn:li:msg_conversation:bob", "bob", 1750000000000),
          ],
        },
      },
    };
    const conn2 = { n: 0 };
    const fetch2 = vi.fn(async (url: string) => {
      if (url.includes("/voyager/api/me"))
        return { ok: true, json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }) } as Response;
      if (url.includes("/msg/events"))
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      if (url.includes("/msg/conversations"))
        return { ok: true, json: async () => withNew } as Response;
      conn2.n += 1;
      const elements = conn2.n === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });
    expect((await sw.runScan(undefined, { ...deps, fetchImpl: fetch2 as unknown as typeof fetch })).ok).toBe(true);

    // Breaker tripped: exactly 5 events fetches, not 8.
    expect(eventsFetchCount(fetch2)).toBe(5);
    const stored = await chrome.storage.local.get(null);
    const byCp = Object.fromEntries(messagesPayload(stored).map((m) => [m.counterpartProfileUrl, m.had_reply]));
    // Cached verdicts still re-attach (the breaker never degrades known verdicts).
    expect(byCp["https://www.linkedin.com/in/jane"]).toBe(true);
    expect(byCp["https://www.linkedin.com/in/bob"]).toBe(false);
    // The new conversations degrade to absent (legacy server behavior).
    expect(byCp["https://www.linkedin.com/in/new0"]).toBeUndefined();
  });

  // ── NT-107: X records unreplied DMs (had_reply:false) instead of dropping them ──

  it("29-x. X DM pass emits EVERY conversation with had_reply (one-way=false, two-way=true), carried onto the X payload, never any text", async () => {
    const chrome = getChrome();
    const xDmRecipe = {
      source: "x",
      ingestPath: "/api/x/import/extension",
      networkLabel: "X",
      targetOrigin: "https://x.com",
      listPathTemplate: "/friends?cursor={cursor}",
      paginationParams: { pageSize: 2 },
      cursorPath: "next_cursor_str",
      pacing: { maxPagesPerSession: 5, minDelayMs: 0, maxDelayMs: 0 },
      csrfRule: { header: "x-csrf-token", cookie: "ct0" },
      fieldMap: { elementsPath: "users", firstName: "name", lastName: "", profileUrl: "screen_name", headline: "d", externalId: "id_str" },
      messages: {
        listPathTemplate: "/dm/inbox_initial_state.json",
        pageSize: 50,
        selfIdCookie: { name: "twid", pattern: "u=([0-9]+)" },
        // The server flips this to false (the recipe is served live) — unanswered
        // outreach is recorded, not dropped.
        excludeUnreplied: false,
        messageFieldMap: {
          mode: "dmEntries",
          entriesPath: "inbox_initial_state.entries",
          conversationIdPath: "message.conversation_id",
          senderIdPath: "message.message_data.sender_id",
          recipientIdPath: "message.message_data.recipient_id",
          timePath: "message.message_data.time",
        },
      },
    };
    await dispatchExternal({ type: "pair", recipe: xDmRecipe, account }, noticedSender);

    vi.spyOn(chrome.cookies, "get").mockImplementation(async ({ name }: { url: string; name: string }) => {
      if (name === "ct0") return { name, value: "csrf" };
      if (name === "twid") return { name, value: "u=555" };
      return null;
    });

    // `text` present on every DM event to prove the extractor never reads it.
    const dm = (conv: string, sender: string, recipient: string, time: number) => ({
      message: { conversation_id: conv, message_data: { sender_id: sender, recipient_id: recipient, time: String(time), text: "SECRET BODY" } },
    });
    let connCall = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/dm/inbox_initial_state"))
        return {
          ok: true,
          json: async () => ({
            inbox_initial_state: {
              entries: [
                dm("c1", "555", "100", 1750000000000), // outbound only → unreplied
                dm("c2", "200", "555", 1750000100000), // inbound only → never replied to
                dm("c3", "555", "300", 1750000200000), // two-way
                dm("c3", "300", "555", 1750000900000),
              ],
            },
          }),
        } as Response;
      connCall += 1;
      const users = connCall === 1 ? [{ id_str: "2", name: "Bob", screen_name: "bob", d: "" }] : [];
      return { ok: true, json: async () => ({ users, next_cursor_str: "0" }) } as Response;
    });

    const res = await sw.runScan("x", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);

    const stored = await chrome.storage.local.get(null);
    const payload = (stored.pendingScans as Record<string, { payload: Record<string, unknown> }>).x.payload;
    const msgs = payload.messages as Array<Record<string, unknown>>;
    // Nothing dropped: all three conversations reach the server.
    expect(msgs).toHaveLength(3);
    const byCp = Object.fromEntries(msgs.map((m) => [m.counterpartAccountId, m.had_reply]));
    expect(byCp["100"]).toBe(false); // unanswered outreach — recorded, scored ZERO server-side
    expect(byCp["200"]).toBe(false); // never replied to — recorded, scored ZERO
    expect(byCp["300"]).toBe(true); // a real exchange — scored
    // Metadata only: counterpart + timestamp + direction + verdict. Never text.
    for (const m of msgs)
      expect(Object.keys(m).sort()).toEqual(["counterpartAccountId", "direction", "had_reply", "lastMessageAt"]);
    expect(JSON.stringify(stored.pendingScans)).not.toContain("SECRET");
  });

  it("29. X tweets pass resolves self from the twid cookie, pages via max_id, and rides along as `mentions` (no text)", async () => {
    const chrome = getChrome();
    const xRecipe = {
      source: "x",
      ingestPath: "/api/x/import/extension",
      networkLabel: "X",
      targetOrigin: "https://x.com",
      listPathTemplate: "/friends?cursor={cursor}",
      paginationParams: { pageSize: 2 },
      cursorPath: "next_cursor_str",
      pacing: { maxPagesPerSession: 5, minDelayMs: 0, maxDelayMs: 0 },
      csrfRule: { header: "x-csrf-token", cookie: "ct0" },
      staticHeaders: { authorization: "Bearer x" },
      fieldMap: { elementsPath: "users", firstName: "name", lastName: "", profileUrl: "screen_name", headline: "d", externalId: "id_str" },
      connectionLists: [
        { listPathTemplate: "/friends?cursor={cursor}", cursorPath: "next_cursor_str" },
        { listPathTemplate: "/followers?cursor={cursor}", cursorPath: "next_cursor_str" },
      ],
      intersectConnections: true,
      tweets: {
        listPathTemplate: "/statuses/user_timeline.json?user_id={self}&count=2&max_id={cursor}",
        pageSize: 2,
        selfIdCookie: { name: "twid", pattern: "u=([0-9]+)" },
        maxPagesPerSession: 5,
        tweetFieldMap: {
          mode: "tweetEdges",
          tweetIdPath: "id_str",
          createdAtPath: "created_at",
          inReplyToUserIdPath: "in_reply_to_user_id_str",
          inReplyToScreenNamePath: "in_reply_to_screen_name",
          userMentionsPath: "entities.user_mentions",
          mentionIdPath: "id_str",
          mentionScreenNamePath: "screen_name",
          mentionNamePath: "name",
        },
      },
    };
    await dispatchExternal({ type: "pair", recipe: xRecipe, account }, noticedSender);

    vi.spyOn(chrome.cookies, "get").mockImplementation(async ({ name }: { url: string; name: string }) => {
      if (name === "ct0") return { name, value: "csrf" };
      if (name === "twid") return { name, value: "u=555" };
      return null;
    });

    const timelineUrls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/friends") || url.includes("/followers"))
        return { ok: true, json: async () => ({ users: [{ id_str: "2", name: "Bob", screen_name: "bob", d: "" }], next_cursor_str: "0" }) } as Response;
      if (url.includes("/user_timeline")) {
        timelineUrls.push(url);
        if (timelineUrls.length === 1)
          return {
            ok: true,
            json: async () => [
              { id_str: "20", created_at: "2026-06-20T10:30:00.000Z", full_text: "SECRET", in_reply_to_user_id_str: null, entities: { user_mentions: [{ id_str: "77", screen_name: "kate", name: "Kate" }] } },
              { id_str: "10", created_at: "2026-06-20T09:00:00.000Z", full_text: "SECRET", in_reply_to_user_id_str: "88", in_reply_to_screen_name: "leo", entities: { user_mentions: [] } },
            ],
          } as Response;
        return { ok: true, json: async () => [] } as Response; // short page → stop
      }
      return { ok: false } as Response;
    });

    const res = await sw.runScan("x", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      jitter: () => 0,
      nowMs: () => 1,
    });
    expect(res.ok).toBe(true);

    const stored = await chrome.storage.local.get(null);
    const payload = (stored.pendingScans as Record<string, { payload: Record<string, unknown> }>).x.payload;
    expect(payload.mentions).toEqual([
      { tweetId: "20", createdAt: "2026-06-20T10:30:00.000Z", isReply: false, mentionedUserId: "77", mentionedScreenName: "kate", mentionedName: "Kate" },
      { tweetId: "10", createdAt: "2026-06-20T09:00:00.000Z", isReply: true, inReplyToUserId: "88", inReplyToScreenName: "leo", mentionedUserId: "", mentionedScreenName: "", mentionedName: "" },
    ]);
    // self resolved from twid (u=555); page 2 paginated via max_id = min(id)-1 = 9
    expect(timelineUrls[0]).toContain("user_id=555");
    expect(timelineUrls[1]).toContain("max_id=9");
    expect(JSON.stringify(payload.mentions)).not.toContain("SECRET");
  });

  // ── Grant → scan via permissions.onAdded (popup dismissed by the prompt) ──────

  it("30. permissions.onAdded auto-scans the newly-granted source so grant → sync completes even when the prompt dismissed the popup (no scanNow)", async () => {
    const chrome = getChrome();
    await pair(); // first-time user: no host permission yet → pair does NOT auto-scan (26b)
    // The user approves "grant access": the network session is present and the
    // host permission now contains — but the popup that requested it was closed
    // by the permission prompt, so it never sent scanNow.
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const fetchSpy = makeFullThenShortFetch(1);
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    // Chrome fires onAdded on the grant regardless of the popup's fate.
    chrome.permissions.onAdded.dispatch({ origins: [recipe.targetOrigin + "/*"] });
    await settle();

    // the service worker (durable context) picked it up and ran the scan
    expect(fetchSpy).toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(pendingConns(stored).length).toBeGreaterThan(0);
    expect(stored.needs).toBe("noticed-signin");
  });

  it("31. permissions.onAdded ignores an origin that matches no paired source", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = vi.fn();
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    chrome.permissions.onAdded.dispatch({ origins: ["https://unrelated.example/*"] });
    await settle();

    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(stored.pendingScans ?? null).toBeNull();
  });

  it("32. permissions.onAdded does not start a second scan when one is already in progress (popup path already ran scanNow)", async () => {
    const chrome = getChrome();
    await pair();
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = makeFullThenShortFetch(1);
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 25));

    // A scan is already mid-flight (the popup survived and sent scanNow).
    await chrome.storage.local.set(inProgress());
    chrome.permissions.onAdded.dispatch({ origins: [recipe.targetOrigin + "/*"] });
    await settle();

    // onAdded must not clobber the in-flight checkpoint by re-initializing a scan.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // ── Recipes come only from pair (NT-379) ────────────────────────────────────
  //
  // 1.2.7–1.5.x refreshed the recipe from noticed at the start of each scan. The
  // extension no longer calls noticed: every noticed page that talks to it
  // pairs (Connectors, Setup, and /x/sync before each upload), so a scan runs on
  // a recipe at most one sync old, and a failed scan asks the next page to
  // re-pair (getRelayWork → needsRecipe).

  /** The recipe the extension has CACHED: messages, but no messageEvents probe. */
  function withoutProbe(r: typeof liMessagesRecipe) {
    const messages = { ...r.messages };
    delete (messages as { messageEvents?: unknown }).messageEvents;
    return { ...r, messages };
  }

  /**
   * A fetch stub that serves BOTH noticed (the recipe endpoint) and the target
   * site (connections / conversations / message events). `served` is the recipe
   * body noticed returns; pass a `{ ok:false }` status or a garbage body to
   * exercise the fallback.
   */
  function makeServerFetch(served: unknown, recipeStatus = 200) {
    let connCall = 0;
    return vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/api/linkedin/extension/recipe?handoff=1")) return Response.json({ account });
      if (u.includes(RECIPE_PATH)) {
        if (recipeStatus !== 200) return { ok: false, status: recipeStatus } as Response;
        return { ok: true, json: async () => served } as Response;
      }
      if (u.includes("/voyager/api/me"))
        return {
          ok: true,
          json: async () => ({ miniProfile: { entityUrn: "urn:li:fsd_profile:ACoAACself" } }),
        } as Response;
      if (u.includes("/msg/events"))
        return { ok: true, json: async () => eventsFor(decodeURIComponent(u)) } as Response;
      if (u.includes("/msg/conversations"))
        return { ok: true, json: async () => conversationsPage } as Response;
      connCall += 1;
      const elements = connCall === 1 ? [makeElement("a"), makeElement("b")] : [];
      return { ok: true, json: async () => ({ elements }) } as Response;
    });
  }

  const urlsOf = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls.map((c) => String(c[0]));
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it("33. a scan runs on the paired recipe without asking noticed, and the next pair's recipe drives the next scan", async () => {
    const chrome = getChrome();
    // Paired = the previous recipe: messages, but NO messageEvents probe.
    await dispatchExternal(
      { type: "pair", recipe: withoutProbe(liMessagesRecipe), account },
      noticedSender,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);

    const fetchSpy = makeServerFetch({ recipe: liMessagesRecipe, recipes: [liMessagesRecipe] });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;

    await sw.runScan("linkedin_extension", { fetchImpl: fetchSpy as unknown as typeof fetch, sleep: async () => {} });
    let urls = urlsOf(fetchSpy);
    expect(urls.some((u) => u.includes(RECIPE_PATH))).toBe(false);
    expect(urls.some((u) => u.includes("/msg/events"))).toBe(false);

    // noticed now serves the probe; the sync page re-pairs before uploading.
    await dispatchExternal({ type: "pair", recipe: liMessagesRecipe, account }, noticedSender);
    await settle();
    const nextFetch = makeServerFetch(null);
    await sw.runScan("linkedin_extension", { fetchImpl: nextFetch as unknown as typeof fetch, sleep: async () => {} });
    urls = urlsOf(nextFetch);
    expect(urls.some((u) => u.includes(RECIPE_PATH))).toBe(false);
    expect(urls.some((u) => u.includes("/msg/events"))).toBe(true);

    const stored = await chrome.storage.local.get(null);
    const byCp = Object.fromEntries(
      messagesPayload(stored).map((m) => [m.counterpartProfileUrl, m.had_reply]),
    );
    expect(byCp["https://www.linkedin.com/in/jane"]).toBe(true); // two-way
    expect(byCp["https://www.linkedin.com/in/bob"]).toBe(false); // one-way
    expect(pendingConns(stored).length).toBe(2);
    expect(JSON.stringify(stored.pendingScans)).not.toContain("SECRET");
  });

  it("35. a RESUMED scan does NOT re-fetch the recipe — it keeps the one it started with (no mid-scan swap)", async () => {
    const chrome = getChrome();
    await pair(); // cached = the plain connections recipe
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });

    // The server would hand out a DIFFERENT recipe — but a resume must not ask.
    const fetchSpy = makeServerFetch({ recipe: liMessagesRecipe, recipes: [liMessagesRecipe] });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;

    // A scan that already fetched a page → its start-of-scan refresh is DONE
    // (continueScan clears the flag before the first page), so the keepalive tick
    // resumes it from the checkpoint.
    await chrome.storage.local.set(
      inProgress({ scanCursor: 1 }),
    );
    chrome.alarms.onAlarm.dispatch({ name: "scan-tick" });
    await settle();

    const urls = urlsOf(fetchSpy);
    expect(urls.some((u) => u.endsWith(RECIPE_PATH))).toBe(false); // never re-fetched
    expect(urls.some((u) => u.includes("/msg/events"))).toBe(false); // never swapped in

    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress ?? false).toBe(false); // resumed → finished
    expect(stored.needs).toBe("noticed-signin");
    // the recipe it started with is still the stored one
    const recipes = stored.recipes as Record<string, { messages?: unknown }>;
    expect(recipes.linkedin_extension?.messages).toBeUndefined();
  });

  it("36. pair does NOT re-fetch the recipe it was just handed (no double-fetch) and runs exactly ONE scan (no loop)", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const tabSpy = vi.spyOn(chrome.tabs, "create");

    const fetchSpy = makeServerFetch({ recipe, recipes: [recipe] });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;

    await pair(); // the pair message already CARRIES the server's current recipes
    await settle();

    // The pair-triggered auto-scan must not re-fetch what it was just handed.
    expect(urlsOf(fetchSpy).filter((u) => u.endsWith(RECIPE_PATH))).toHaveLength(0);

    const stored = await chrome.storage.local.get(null);
    expect(pendingConns(stored).length).toBeGreaterThan(0); // it DID scan
    // Exactly one handoff tab → exactly one scan. A scan loop (scan → /x/sync →
    // re-pair → scan …) would open many.
    expect(tabSpy).toHaveBeenCalledTimes(1);
  });
});

function completeHistoryRecipe() {
  const history = {
      initialPath: "https://api.x.com/initial", inboxPath: "/inbox", requestsPath: "/requests", conversationPath: "/conversation",
      legacyInitialPath: "/legacy", legacyInboxPath: "/legacy/{timeline}", legacyConversationPath: "/legacy/conversation/{conversation}",
    };
  const r = { ...xRecipe, targetOrigin: "https://x.com", pacing: { maxPagesPerSession: 1, minDelayMs: 0, maxDelayMs: 0 },
      messages: { listPathTemplate: "/legacy", pageSize: 1000, xHistory: history,
        selfIdCookie: { name: "twid", pattern: "u=([0-9]+)" },
        messageFieldMap: { mode: "dmEntries", entriesPath: "inbox_initial_state.entries", conversationIdPath: "message.conversation_id", senderIdPath: "message.message_data.sender_id", recipientIdPath: "message.message_data.recipient_id", timePath: "message.message_data.time" },
      },
    };
  return r;
}

describe("X history handoff", () => {
  async function prepareHistory() {
    const chrome = getChrome();
    sw.registerListeners();
    const r = completeHistoryRecipe();
    await chrome.storage.local.set({ recipe: r, recipes: { x: r }, account, noticedOrigin: "https://asknoticed.com",
      ...inProgress({ scanSource: "x", scanPhaseIndex: 1, scanSelfId: "10", scanPhaseResults: { connLists: [[]], messages: [] } }),
    });
    vi.spyOn(chrome.cookies, "get").mockImplementation(async ({ name }: { name: string }) => ({ name, value: name === "twid" ? "u=10" : "csrf" }));
    return chrome;
  }

  it.each(["upgrade", "pair"])("%s recovers cached history through fresh collection and confirmation", async (entry) => {
    const chrome = await prepareHistory();
    const r = completeHistoryRecipe();
    await chrome.storage.local.set({ scanInProgress: false, scanQueue: [], pendingScans: { x: {
      source: "x", ingestPath: r.ingestPath, payload: { mutuals: [], messages: [] }, count: 0, accountKey: "id:acct-1",
    } }, lastScanStartedAt: Date.now() });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const pages: Record<string, unknown> = {
      [RECIPE_PATH]: { recipe: r, recipes: [r], account },
      "/api/connections": { elements: [] },
      "/initial": { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } },
      "/requests": { data: { get_message_requests_page: { message_request_items: [], cursor: { __typename: "XChatGetMessageRequestsPageEndCursor", pull_finished: true } } } },
      "/legacy": { inbox_initial_state: { entries: [], conversations: {}, inbox_timelines: { trusted: { status: "AT_END" }, untrusted: { status: "AT_END" } } } },
    };
    globalThis.fetch = vi.fn(async input => {
      const path = new URL(String(input)).pathname;
      if (!pages[path]) throw new Error(`Unexpected ${path}`);
      return { ok:true, json:async () => pages[path] } as Response;
    });
    if (entry === "upgrade") chrome.runtime.onInstalled.dispatch({ reason:"update", previousVersion:"1.2.15" });
    else await dispatchExternal({type:"pair",recipe:r,recipes:[r],account},noticedSender);
    await vi.waitFor(async () => {
      chrome.alarms.onAlarm.dispatch({ name: "scan-tick" });
      const state = await chrome.storage.local.get(null);
      expect(state.pendingScans).toMatchObject({x:{payload:{messageHistory:{version:1,complete:true}}}});
    });
    const state = await chrome.storage.local.get(null) as any;
    expect(state.lastScanAt).toBeUndefined();
    await dispatchExternal({type:"syncConfirmed",source:"x",accountId:account.id,scanId:state.pendingScans.x.id},noticedSender);
    expect((await chrome.storage.local.get(null)).pendingScans).toEqual({});
    expect((await chrome.storage.local.get(null)).syncRecovery).toEqual({});
    expect((await chrome.storage.local.get(null)).lastScanAt).toBeTypeOf("number");
  });

  it("sends DM counterparts' public profiles with the finished scan", async () => {
    const chrome = await prepareHistory();
    const r = completeHistoryRecipe();
    const withUsers = { ...r, messages: { ...r.messages, xHistory: { ...r.messages.xHistory,
      userFieldMap: { accountId: "id_str", handle: "screen_name", name: "name", location: "location" } } } };
    await chrome.storage.local.set({ recipe: withUsers, recipes: { x: withUsers } });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const pages: Record<string, unknown> = {
      "/initial": { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } },
      "/requests": { data: { get_message_requests_page: { message_request_items: [], cursor: { __typename: "XChatGetMessageRequestsPageEndCursor", pull_finished: true } } } },
      "/legacy": { inbox_initial_state: { conversations: {}, inbox_timelines: { trusted: { status: "AT_END" }, untrusted: { status: "AT_END" } },
        users: { "20": { id_str: "20", screen_name: "bea", name: "Bea", location: "Porto" } },
        entries: [{ message: { id: "101", conversation_id: "10-20", message_data: { id: "101", sender_id: "20", time: "1787304720000" } } }] } },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (!pages[path]) throw new Error(`Unexpected ${path}`);
      return { ok: true, json: async () => pages[path] } as Response;
    });
    for (let i = 0; i < 10 && !(await chrome.storage.local.get(null) as any).pendingScans?.x; i++) {
      await sw.continueScan({ fetchImpl });
    }
    const state = await chrome.storage.local.get(null) as any;
    expect(state.pendingScans.x.payload.profiles).toEqual([{ accountId: "20", handle: "bea", name: "Bea", location: "Porto" }]);
    expect(state.pendingScans.x.payload.messages).toHaveLength(1);
  });

  it("a second X sync reads only DM pages newer than the last complete walk and uploads the full history", async () => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const endCursor = { __typename: "XChatGetInboxPageEndCursor" };
    const requests = { data: { get_message_requests_page: { message_request_items: [], cursor: { __typename: "XChatGetMessageRequestsPageEndCursor", pull_finished: true } } } };
    const legacy = { inbox_initial_state: { entries: [], conversations: {}, inbox_timelines: { trusted: { status: "AT_END" }, untrusted: { status: "AT_END" } } } };
    const item = (events: string[]) => ({ conversation_detail: { conversation_id: "10:20" }, latest_message_events: events,
      latest_conversation_key_change_events: [], has_more: true, is_deleted_by_viewer: false });
    async function sync(pages: Record<string, unknown>) {
      const seen: string[] = [];
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        seen.push(path);
        if (!pages[path]) throw new Error(`Unexpected ${path}`);
        return { ok: true, json: async () => pages[path] } as Response;
      });
      for (let i = 0; i < 20 && !(await chrome.storage.local.get(null) as any).pendingScans?.x; i++) {
        await sw.continueScan({ fetchImpl });
      }
      return { seen, state: await chrome.storage.local.get(null) as any };
    }

    const first = await sync({
      "/initial": { data: { get_initial_chat_page: { items: [item([chatEvent({ sequence: "100" })])], inboxCursor: endCursor } } },
      "/requests": requests, "/legacy": legacy,
      "/conversation": { data: { get_conversation_page: { encoded_message_events: [chatEvent({ sequence: "99", sender: "20" })], has_more: false } } },
    });
    expect(first.seen).toContain("/conversation");
    expect(first.state.pendingScans.x.payload.messages).toHaveLength(2);
    expect(first.state.xHistoryBaseline).toMatchObject({ accountKey: "id:acct-1", ownerId: "10", modern: { "10-20": "100" } });

    // The upload is confirmed and the next sync starts.
    await chrome.storage.local.set({ pendingScans: {},
      ...inProgress({ scanSource: "x", scanAccountId: "id:acct-1", scanPhaseIndex: 1, scanSelfId: "10", scanPhaseResults: { connLists: [[]], messages: [] } }) });
    const second = await sync({
      "/initial": { data: { get_initial_chat_page: { items: [item([chatEvent({ sequence: "101", sender: "20" }), chatEvent({ sequence: "100" })])], inboxCursor: endCursor } } },
      "/requests": requests, "/legacy": legacy,
    });
    expect(second.seen).not.toContain("/conversation");
    expect(second.state.pendingScans.x.payload).toMatchObject({ messageHistory: { version: 1, complete: true } });
    expect(second.state.pendingScans.x.payload.messages.map((m: { messageId: string }) => m.messageId).sort())
      .toEqual(["message-100", "message-101", "message-99"]);
    expect(second.state.xHistoryBaseline.modern).toEqual({ "10-20": "101" });
  });

  it("a malformed fresh history response persists retry guidance without an update diagnosis", async () => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const fetchImpl = vi.fn(async () => ({ ok:true, json:async () => ({ malformed:true }) }) as Response);
    expect(await sw.continueScan({fetchImpl})).toMatchObject({note:"history-failed"});
    const state = await chrome.storage.local.get(null) as any;
    expect(state.scanFailures.x.message).toMatch(/retry|try again/i);
    expect(state.scanFailures.x.message).not.toMatch(/update/i);
    expect(state.pendingScans?.x).toBeUndefined();
    expect(state.lastScanAt).toBeUndefined();
  });

  it("requires the Chat subdomain grant on existing installations before any history fetch", async () => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockImplementation(async (permission) =>
      (permission as { origins: string[] }).origins.every((o) => o === "https://x.com/*"));
    const status = await dispatchInternal({ type: "getStatus" });
    expect(status).toMatchObject({ sources: [{ granted: false, requiredOrigins: ["https://x.com", "https://api.x.com"] }] });
    const fetchImpl = vi.fn();
    const result = await sw.continueScan({ fetchImpl });
    expect(result).toMatchObject({ ok: false, note: "history-failed" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([{}, { initialPath: "https://[" }])("rejects malformed paired history before changing cached state: %j", async (overrides) => {
    const chrome = await prepareHistory();
    await chrome.storage.local.set({ scanInProgress: false, syncTabIds: { x: 17 } });
    const before = await chrome.storage.local.get(null);
    const removeTab = vi.spyOn(chrome.tabs, "remove");
    const createAlarm = vi.spyOn(chrome.alarms, "create");
    const r = completeHistoryRecipe();
    const xHistory = Object.keys(overrides).length === 0 ? {} : { ...r.messages.xHistory, ...overrides };
    const bad = { ...r, messages: { ...r.messages, xHistory } };
    const result = await dispatchExternal({ type: "pair", recipe: r, recipes: [r, bad], account: { id: "acct-other" } }, noticedSender);
    expect(result).toEqual({ ok: false, error: "invalid_recipe" });
    expect(await chrome.storage.local.get(null)).toEqual(before);
    expect(removeTab).not.toHaveBeenCalled();
    expect(createAlarm).not.toHaveBeenCalled();
    await expect(dispatchInternal({ type: "getStatus" })).resolves.toMatchObject({ account });
  });

  it("starts the upgraded reader when the user grants only the newly required API origin", async () => {
    const chrome = await prepareHistory();
    const r = completeHistoryRecipe();
    await chrome.storage.local.set({ scanInProgress: false });
    const granted = new Set(["https://x.com/*", "https://app.noticed.so/*"]);
    vi.spyOn(chrome.permissions, "contains").mockImplementation(async (permission) =>
      (permission as { origins: string[] }).origins.every((origin) => granted.has(origin)));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (!granted.has(url.origin + "/*")) throw new TypeError("Missing host permission");
      const json = url.pathname === RECIPE_PATH ? { recipe: r, recipes: [r] }
        : url.pathname === "/initial" ? { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }
        : { elements: [] };
      return { ok: true, json: async () => json } as Response;
    });
    granted.add("https://api.x.com/*");
    chrome.permissions.onAdded.dispatch({ origins: ["https://api.x.com/*"] });
    await vi.waitFor(async () => {
      const state = await chrome.storage.local.get(null);
      expect(state.scanItems).toMatchObject([{ version: 1, visited: [expect.stringContaining("https://api.x.com/")] }]);
    });
    expect(fetchSpy.mock.calls.some(([input]) => String(input).startsWith("https://api.x.com/"))).toBe(true);
  });

  it("stops a denied history scan, retains its metadata checkpoint and exposes a failure without alarm retries", async () => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }) })
      .mockResolvedValue({ ok: false, status: 403 });
    const deps = { fetchImpl, sleep: async () => {}, jitter: () => 0 };
    await sw.continueScan(deps);
    expect(await sw.continueScan(deps)).toMatchObject({ ok: false, note: "history-failed" });
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress).toBe(false);
    expect(stored.scanFailures).toMatchObject({ x: { message: expect.stringContaining("Sign in"), checkpoint: { version: 1, visited: [expect.any(String)] } } });
    expect(stored.pendingScans).toBeUndefined();
    const backgroundFetch = vi.spyOn(globalThis, "fetch");
    chrome.alarms.onAlarm.dispatch({ name: "scan-tick" });
    await new Promise((r) => setTimeout(r, 0));
    expect(backgroundFetch).not.toHaveBeenCalled();
    expect(await dispatchInternal({ type: "getStatus" })).toMatchObject({ scanning: false, sources: [{ failure: expect.stringContaining("Sign in") }] });
  });

  it.each(["runScan", "scanNow"])("%s resumes a failed history checkpoint instead of fetching completed pages again", async (entry) => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const first = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }) })
      .mockResolvedValue({ ok: false, status: 403 });
    await sw.continueScan({ fetchImpl: first, sleep: async () => {}, jitter: () => 0 });
    await sw.continueScan({ fetchImpl: first, sleep: async () => {}, jitter: () => 0 });
    const r = completeHistoryRecipe();
    const retriedPaths: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      retriedPaths.push(path);
      const json = path.includes("/recipe") ? { recipe: r, recipes: [r] }
        : path === "/requests" ? { data: { get_message_requests_page: { message_request_items: [], cursor: { __typename: "XChatGetMessageRequestsPageEndCursor", pull_finished: true } } } }
        : path === "/initial" ? { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }
        : { elements: [] };
      return { ok: true, json: async () => json } as Response;
    });
    if (entry === "runScan") await sw.runScan("x", { fetchImpl: globalThis.fetch, sleep: async () => {}, jitter: () => 0 });
    else await dispatchInternal({ type: "scanNow", source: "x" });
    await vi.waitFor(() => expect(retriedPaths.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(retriedPaths).toEqual(["/requests"]));
    await vi.waitFor(async () => expect((await chrome.storage.local.get(null)).scanItems).toMatchObject([{ visited: [expect.stringContaining("/initial"), expect.stringContaining("/requests")] }]));
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanFailures).toEqual({});
    expect(stored.scanPhaseResults).toEqual({ connLists: [[]], messages: [] });
  });

  it.each(["runScan", "scanNow"])("%s scans with a recipe re-paired after a failed history pass", async (entry) => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const first = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }) })
      .mockResolvedValue({ ok: false, status: 404 });
    await sw.continueScan({ fetchImpl: first });
    await sw.continueScan({ fetchImpl: first });
    // The failure asks the next signed-in page for a fresh recipe (NT-379) …
    expect((await chrome.storage.local.get(null)).needsRecipe).toBe(true);
    const previous = completeHistoryRecipe();
    const repaired = { ...previous, listPathTemplate: "/repaired-connections", messages: { ...previous.messages, xHistory: { ...previous.messages.xHistory, initialPath: "https://api.x.com/repaired-initial" } } };
    // … which pairs it with the repaired one.
    await dispatchExternal({ type: "pair", recipe: repaired, recipes: [repaired], account }, noticedSender);
    expect((await chrome.storage.local.get(null)).needsRecipe).toBe(false);
    const paths: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      const json = path === "/repaired-initial" ? { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }
        : { elements: [] };
      return { ok: true, json: async () => json } as Response;
    });
    if (entry === "runScan") await sw.runScan("x", { sleep: async () => {}, jitter: () => 0 });
    else await dispatchInternal({ type: "scanNow", source: "x" });
    await vi.waitFor(() => expect(paths).toContain("/repaired-initial"));
    expect(paths).not.toContain(RECIPE_PATH);
    expect(paths.indexOf("/repaired-connections")).toBeGreaterThanOrEqual(0);
    expect(paths.indexOf("/repaired-connections")).toBeLessThan(paths.indexOf("/repaired-initial"));
    expect(paths).not.toContain("/requests");
    const state = await chrome.storage.local.get(null);
    expect(state.recipes).toEqual({ x: repaired });
    expect(state.scanFailures).toEqual({});
  });

  it.each(["network", "server"])("bounds %s failures from the history owner source", async (failure) => {
    const chrome = await prepareHistory();
    const original = completeHistoryRecipe();
    const r = { ...original, messages: { ...original.messages, selfIdCookie: undefined, selfIdSource: { listPathTemplate: "/owner", idPath: "id" } } };
    await chrome.storage.local.set({ recipe: r, recipes: { x: r }, scanSelfId: "" });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    let now = Date.now();
    const fetchImpl = vi.fn(async () => {
      if (failure === "network") throw new TypeError("offline");
      return { ok: false, status: 503, headers: new Headers() } as Response;
    });
    const deps = { fetchImpl, nowMs: () => now };
    expect(await sw.continueScan(deps)).toMatchObject({ note: "history-retrying" });
    await sw.continueScan(deps);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 60_000;
    expect(await sw.continueScan(deps)).toMatchObject({ note: "history-retrying" });
    now += 120_000;
    expect(await sw.continueScan(deps)).toMatchObject({ note: "history-failed" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect((await chrome.storage.local.get(null)).scanInProgress).toBe(false);
  });

  it("retains a recovered source owner through a complete history handoff", async () => {
    const chrome = await prepareHistory();
    const original = completeHistoryRecipe();
    const r = { ...original, pacing: { ...original.pacing, maxPagesPerSession: 10 },
      messages: { ...original.messages, selfIdCookie: undefined, selfIdSource: { listPathTemplate: "/owner", idPath: "id" } } };
    await chrome.storage.local.set({ recipe: r, recipes: { x: r }, scanSelfId: "" });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    let ownerRequests = 0;
    let now = Date.now();
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path === "/owner") {
        ownerRequests++;
        return ownerRequests === 1 ? { ok: false, status: 503, headers: new Headers() } as Response
          : { ok: true, json: async () => ({ id: "10" }) } as Response;
      }
      const pages: Record<string, unknown> = {
        "/initial": { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } },
        "/requests": { data: { get_message_requests_page: { message_request_items: [], cursor: { __typename: "XChatGetMessageRequestsPageEndCursor", pull_finished: true } } } },
        "/legacy": { inbox_initial_state: { entries: [], conversations: {}, inbox_timelines: { trusted: { status: "AT_END" }, untrusted: { status: "AT_END" } } } },
      };
      if (!pages[path]) throw new Error(`Unexpected ${path}`);
      return { ok: true, json: async () => pages[path] } as Response;
    });
    const deps = { fetchImpl, nowMs: () => now, sleep: async () => {}, jitter: () => 0 };
    await sw.continueScan(deps);
    now += 60_000;
    await sw.continueScan(deps);
    const state = await chrome.storage.local.get(null);
    expect(state.pendingScans).toMatchObject({ x: { payload: { ownerAccountId: "10", messageHistory: { version: 1, complete: true } } } });
    expect(state.scanInProgress).toBe(false);
  });

  it("bounds transient retries and waits before retrying a server failure", async () => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    let now = Date.now();
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503, headers: new Headers() }) as Response);
    const deps = { fetchImpl, nowMs: () => now };
    expect(await sw.continueScan(deps)).toMatchObject({ note: "history-retrying" });
    await sw.continueScan(deps);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 60_000;
    expect(await sw.continueScan(deps)).toMatchObject({ note: "history-retrying" });
    now += 120_000;
    expect(await sw.continueScan(deps)).toMatchObject({ note: "history-failed" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect((await chrome.storage.local.get(null)).scanInProgress).toBe(false);
  });

  it.each(["noticed account", "recipe", "X account"])("does not reuse failed progress across a changed %s", async (changed) => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const first = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }) })
      .mockResolvedValue({ ok: false, status: 403 });
    await sw.continueScan({ fetchImpl: first });
    await sw.continueScan({ fetchImpl: first });
    if (changed === "noticed account") await chrome.storage.local.set({ account: { id: "acct-other", displayName: "Other" } });
    if (changed === "recipe") {
      const recipe = { ...completeHistoryRecipe(), listPathTemplate: "/changed-connections" };
      await chrome.storage.local.set({ recipe, recipes: { x: recipe } });
    }
    if (changed === "X account") vi.mocked(chrome.cookies.get).mockImplementation(async ({ name }) => ({ name, value: name === "twid" ? "u=11" : "csrf" }));
    const paths: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      return { ok: true, json: async () => path === "/initial"
        ? { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } }
        : { elements: [] } } as Response;
    });
    const result = await sw.runScan("x", { fetchImpl, sleep: async () => {}, jitter: () => 0 });
    if (changed === "X account") {
      expect(result).toMatchObject({ note: "history-failed" });
      expect(paths).toEqual([]);
      expect((await chrome.storage.local.get(null)).scanFailures).toMatchObject({ x: { message: expect.stringContaining("original account") } });
    } else {
      expect(paths[0]).toContain("connections");
      expect(paths).not.toContain("/requests");
    }
  });

  it("does not restart an actionable failed scan when the app pairs again", async () => {
    const chrome = await prepareHistory();
    const r = completeHistoryRecipe();
    await chrome.storage.local.set({ scanInProgress: false, scanFailures: { x: { message: "Retry required" } } });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, json: async () => ({ elements: [] }) } as Response);
    await dispatchExternal({ type: "pair", recipe: r, recipes: [r], account }, noticedSender);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await chrome.storage.local.get(null)).scanFailures).toMatchObject({ x: { message: "Retry required" } });
  });

  it("reports a scan cap with a supported contact path and keeps its checkpoint", async () => {
    const chrome = await prepareHistory();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const checkpoint = { version: 1, ownerId: "10", jobs: [{ kind: "initial" }], messages: {}, conversations: [], excluded: [],
      inboxStatus: {}, visited: Array.from({ length: 5_000 }, (_, i) => `page-${i}`) };
    await chrome.storage.local.set({ scanItems: [checkpoint] });
    const fetchImpl = vi.fn();
    expect(await sw.continueScan({ fetchImpl })).toMatchObject({ note: "history-failed" });
    const state = await chrome.storage.local.get(null);
    expect(state.scanFailures).toMatchObject({ x: { message: expect.stringContaining("contact@noticed.so"), checkpoint } });
    expect(JSON.stringify(state.scanFailures)).not.toContain("Import your archive");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(state.scanInProgress).toBe(false);
  });

  it("resumes a bounded history pass and only hands off after every source is exhausted", async () => {
    const chrome = getChrome();
    const r = completeHistoryRecipe();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    await chrome.storage.local.set({ recipe: r, recipes: { x: r }, account, noticedOrigin: "https://asknoticed.com",
      ...inProgress({ scanSource: "x", scanPhaseIndex: 1, scanSelfId: "10", scanPhaseResults: { connLists: [[]], messages: [] } }),
    });
    vi.spyOn(chrome.cookies, "get").mockImplementation(async ({ name }: { name: string }) => ({ name, value: name === "twid" ? "u=10" : "csrf" }));
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      const pages: Record<string, unknown> = {
        "/initial": { data: { get_initial_chat_page: { items: [], inboxCursor: { __typename: "XChatGetInboxPageEndCursor" } } } },
        "/requests": { data: { get_message_requests_page: { message_request_items: [], cursor: { __typename: "XChatGetMessageRequestsPageEndCursor", pull_finished: true } } } },
        "/legacy": { inbox_initial_state: { entries: [], conversations: {}, inbox_timelines: { trusted: { status: "AT_END" }, untrusted: { status: "AT_END" } } } },
      };
      if (!pages[path]) throw new Error(`Unexpected ${path}`);
      return { ok: true, json: async () => pages[path] } as Response;
    });
    const deps = { fetchImpl: fetchImpl as typeof fetch, sleep: async () => {}, jitter: () => 0 };
    expect(await sw.continueScan(deps)).toMatchObject({ note: "history-in-progress" });
    let state = await chrome.storage.local.get(null);
    expect((state.pendingScans as Record<string, unknown> | undefined)?.x).toBeUndefined();
    expect(state.scanInProgress).toBe(true);
    await sw.continueScan(deps);
    await sw.continueScan(deps);
    state = await chrome.storage.local.get(null);
    expect(state.pendingScans).toMatchObject({ x: { payload: { messageHistory: { version: 1, complete: true } } } });
    expect(state.scanInProgress).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe("network session detection", () => {
  beforeEach(() => { sw.registerListeners(); });
  // Scans these tests start run on their own; let each finish while this
  // test's Chrome mock is still installed (see pair()).
  afterEach(async () => {
    await vi.waitFor(async () => {
      const { scanInProgress } = await getChrome().storage.local.get("scanInProgress");
      expect(scanInProgress ?? false).toBe(false);
    }, { timeout: 4000, interval: 20 });
  });
  // LinkedIn sets its CSRF cookie (JSESSIONID) for signed-out visitors too; only
  // the recipe's session cookie (li_at) proves a signed-in account.
  const sessionRecipe = {
    ...recipe,
    ownerAccountSource: { listPathTemplate: "/me", idPath: "id", usernamePath: "handle", sessionCookie: "session" },
  };
  const cookieJar = (names: string[]) =>
    vi.spyOn(getChrome().cookies, "get").mockImplementation(async ({ name }) =>
      names.includes(name) ? { name, value: "v" } : null);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  const pairWithSession = async () => {
    const response = await dispatchExternal({ type: "pair", recipe: sessionRecipe, account }, noticedSender);
    await settle();
    return response;
  };

  it("reports signed out when only the CSRF cookie is present", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({ recipe: sessionRecipe, recipes: { linkedin_extension: sessionRecipe }, account });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    cookieJar(["tok"]);
    const res = (await dispatchInternal({ type: "getStatus" })) as {
      sources: Array<{ source: string; signedIn: boolean | null }>;
    };
    expect(res.sources.find((s) => s.source === "linkedin_extension")!.signedIn).toBe(false);
  });

  it("does not start or rate-limit a scan while the network is signed out", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    cookieJar(["tok"]);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await pairWithSession()).toMatchObject({ ok: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = await chrome.storage.local.get(null);
    expect(stored.scanInProgress ?? false).toBe(false);
    expect((stored.lastScanAttemptBySource as Record<string, number> | undefined)?.linkedin_extension).toBeUndefined();
  });

  it("starts the sync when the network's session cookie appears after pairing", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const jar = cookieJar(["tok"]);
    const fetchSpy = vi.fn(async (url: string) =>
      String(url).includes(RECIPE_PATH)
        ? ({ ok: false, status: 404 } as Response)
        : ({ ok: true, json: async () => ({ elements: [] }) } as Response));
    vi.stubGlobal("fetch", fetchSpy);
    await pairWithSession();
    expect(fetchSpy).not.toHaveBeenCalled();

    // An unrelated cookie, or the session cookie being removed, changes nothing.
    chrome.cookies.onChanged.dispatch({ removed: false, cookie: { name: "other", domain: ".network.example.com" }, cause: "explicit" });
    chrome.cookies.onChanged.dispatch({ removed: true, cookie: { name: "session", domain: ".network.example.com" }, cause: "explicit" });
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();

    jar.mockImplementation(async ({ name }) => ({ name, value: "v" }));
    chrome.cookies.onChanged.dispatch({ removed: false, cookie: { name: "session", domain: ".network.example.com" }, cause: "explicit" });
    await settle();
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("starts a never-synced network on sign-in even when another source just scanned", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const jar = cookieJar(["tok"]);
    const fetchSpy = vi.fn(async (url: string) =>
      String(url).includes(RECIPE_PATH)
        ? ({ ok: false, status: 404 } as Response)
        : ({ ok: true, json: async () => ({ elements: [] }) } as Response));
    vi.stubGlobal("fetch", fetchSpy);
    await pairWithSession();
    // Another source (X) scanned moments ago: the routine three-day throttle is active.
    await chrome.storage.local.set({ lastScanStartedAt: Date.now(), lastScanAttemptBySource: { x: Date.now() } });

    jar.mockImplementation(async ({ name }) => ({ name, value: "v" }));
    chrome.cookies.onChanged.dispatch({ removed: false, cookie: { name: "session", domain: ".network.example.com" }, cause: "explicit" });
    await settle();
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("applies the legacy global scan time as LinkedIn's cooldown only for installs without per-source attempts", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chrome.cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ elements: [] }) }) as Response));
    const base = { recipe, recipes: { linkedin_extension: recipe }, account, noticedOrigin: "https://asknoticed.com" };
    const scan = () => dispatchExternal({ type: "scanNow", source: "linkedin_extension", accountId: account.id }, noticedSender);

    await chrome.storage.local.set({ ...base, lastScanStartedAt: Date.now() });
    expect(await scan()).toMatchObject({ ok: false, error: "rate_limited" });

    await chrome.storage.local.set({ ...base, lastScanStartedAt: Date.now(), lastScanAttemptBySource: { x: Date.now() } });
    expect(await scan()).toMatchObject({ ok: true });
  });

  it("treats a network as never synced for a newly paired account despite another account's old attempt", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(true);
    const jar = cookieJar(["tok"]);
    const fetchSpy = vi.fn(async (url: string) =>
      String(url).includes(RECIPE_PATH)
        ? ({ ok: false, status: 404 } as Response)
        : ({ ok: true, json: async () => ({ elements: [] }) } as Response));
    vi.stubGlobal("fetch", fetchSpy);
    await pairWithSession();
    // A previous account tried LinkedIn two days ago (past the daily cooldown);
    // this account just scanned X.
    const twoDaysAgo = Date.now() - 2 * 86_400_000;
    await chrome.storage.local.set({
      lastScanStartedAt: Date.now(),
      lastScanAttemptBySource: { linkedin_extension: twoDaysAgo, x: Date.now() },
    });

    jar.mockImplementation(async ({ name }) => ({ name, value: "v" }));
    chrome.cookies.onChanged.dispatch({ removed: false, cookie: { name: "session", domain: ".network.example.com" }, cause: "explicit" });
    await settle();
    expect(fetchSpy).toHaveBeenCalled();
  });
});


describe("per-source automatic sync schedule", () => {
  beforeEach(() => { sw.registerListeners(); });
  afterEach(async () => {
    await vi.waitFor(async () => {
      const { scanInProgress } = await getChrome().storage.local.get("scanInProgress");
      expect(scanInProgress ?? false).toBe(false);
    }, { timeout: 4000, interval: 20 });
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const base = { recipe, recipes: { linkedin_extension: recipe }, account, noticedOrigin: "https://asknoticed.com" };
  const scanFetch = () => {
    vi.spyOn(getChrome().permissions, "contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = vi.fn(async (url: string) =>
      String(url).includes(RECIPE_PATH)
        ? ({ ok: false, status: 404 } as Response)
        : ({ ok: true, json: async () => ({ elements: [] }) } as Response));
    vi.stubGlobal("fetch", fetchSpy);
    return () => fetchSpy.mock.calls.filter(([url]) => String(url).startsWith(recipe.targetOrigin)).length;
  };

  it("retries a LinkedIn sync an account switch dropped once its daily limit ends, although X just synced", async () => {
    const networkCalls = scanFetch();
    // The re-pair discarded the in-flight LinkedIn scan (no success recorded for
    // this account) but kept its attempt; X then synced and stamped the shared time.
    await getChrome().storage.local.set({
      ...base,
      lastScanStartedAt: Date.now() - HOUR,
      lastScanBySource: { x: { at: Date.now() - HOUR, count: 3 } },
      lastScanAttemptBySource: { linkedin_extension: Date.now() - DAY - HOUR, x: Date.now() - HOUR },
    });
    getChrome().alarms.onAlarm.dispatch({ name: "scan" });
    await settle();
    expect(networkCalls()).toBeGreaterThan(0);
  });

  it("does not retry LinkedIn inside its daily limit", async () => {
    const networkCalls = scanFetch();
    await getChrome().storage.local.set({
      ...base,
      lastScanStartedAt: Date.now() - 10 * DAY,
      lastScanBySource: {},
      lastScanAttemptBySource: { linkedin_extension: Date.now() - HOUR },
    });
    getChrome().alarms.onAlarm.dispatch({ name: "scan" });
    await settle();
    expect(networkCalls()).toBe(0);
  });

  it("does not rescan a network that synced within three days", async () => {
    const networkCalls = scanFetch();
    await getChrome().storage.local.set({
      ...base,
      lastScanStartedAt: Date.now() - 4 * DAY,
      lastScanBySource: { linkedin_extension: { at: Date.now() - 2 * DAY, count: 5 } },
      lastScanAttemptBySource: { linkedin_extension: Date.now() - 2 * DAY },
    });
    getChrome().alarms.onAlarm.dispatch({ name: "scan" });
    await settle();
    expect(networkCalls()).toBe(0);
  });

  it("rescans a network whose last sync is older than three days", async () => {
    const networkCalls = scanFetch();
    await getChrome().storage.local.set({
      ...base,
      lastScanStartedAt: Date.now() - HOUR,
      lastScanBySource: { linkedin_extension: { at: Date.now() - 4 * DAY, count: 5 }, x: { at: Date.now() - HOUR, count: 2 } },
      lastScanAttemptBySource: { linkedin_extension: Date.now() - 4 * DAY, x: Date.now() - HOUR },
    });
    getChrome().alarms.onAlarm.dispatch({ name: "scan" });
    await settle();
    expect(networkCalls()).toBeGreaterThan(0);
  });

  it("does not rescan on the handoff re-pair after a scan that ended unconfirmed within the day", async () => {
    const networkCalls = scanFetch();
    // The scan ended with no pending payload and no recorded failure (a
    // discarded or stale LinkedIn scan); /x/sync then re-pairs as it always does.
    await getChrome().storage.local.set({
      ...base,
      lastScanBySource: {},
      lastScanAttemptBySource: { linkedin_extension: Date.now() - HOUR },
    });
    await pair();
    await settle();
    expect(networkCalls()).toBe(0);
    expect((await getChrome().storage.local.get("scanInProgress")).scanInProgress ?? false).toBe(false);
  });

  it("does not rescan X on the handoff re-pair after an unconfirmed X attempt within the day", async () => {
    vi.spyOn(getChrome().permissions, "contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ elements: [] }) }) as Response);
    vi.stubGlobal("fetch", fetchSpy);
    await getChrome().storage.local.set({
      recipe: xRecipe, recipes: { x: xRecipe }, account, noticedOrigin: "https://asknoticed.com",
      lastScanBySource: {},
      lastScanAttemptBySource: { x: Date.now() - HOUR },
    });
    await dispatchExternal({ type: "pair", recipe: xRecipe, account }, noticedSender);
    await settle();
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).startsWith(xRecipe.targetOrigin))).toHaveLength(0);
  });

  it("reports when each network's next automatic sync is due", async () => {
    await getChrome().storage.local.set({
      ...base,
      recipes: { linkedin_extension: recipe, x: xRecipe },
      lastScanAt: Date.now() - HOUR,
      lastScanBySource: { x: { at: Date.now() - HOUR, count: 2 } },
      lastScanAttemptBySource: { linkedin_extension: Date.now() - 20 * HOUR, x: Date.now() - HOUR },
    });
    const status = (await dispatchInternal({ type: "getStatus" })) as { nextScanAt: number };
    // LinkedIn's daily minimum ends in 4 hours, well before X's three days.
    expect(status.nextScanAt).toBeGreaterThan(Date.now() + 3 * HOUR);
    expect(status.nextScanAt).toBeLessThan(Date.now() + 5 * HOUR);
  });

  it("checks the schedule every six hours so a missed or blocked sync is not deferred for days", async () => {
    const createAlarm = vi.spyOn(getChrome().alarms, "create");
    getChrome().alarms.create("scan", { periodInMinutes: 4320 });
    createAlarm.mockClear();
    getChrome().runtime.onInstalled.dispatch({ reason: "update", previousVersion: "1.3.0" });
    await settle();
    expect(createAlarm).toHaveBeenCalledWith("scan", expect.objectContaining({ periodInMinutes: 360 }));
  });
});

describe("networks withheld after a Connectors disconnect", () => {
  beforeEach(() => { sw.registerListeners(); });
  afterEach(async () => {
    await vi.waitFor(async () => {
      const { scanInProgress } = await getChrome().storage.local.get("scanInProgress");
      expect(scanInProgress ?? false).toBe(false);
    }, { timeout: 4000, interval: 20 });
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

  it("pairs with no networks when noticed withholds both, and then never scans", async () => {
    vi.spyOn(getChrome().permissions, "contains").mockResolvedValue(true);
    vi.spyOn(getChrome().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    const fetchSpy = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ elements: [] }) }) as Response);
    vi.stubGlobal("fetch", fetchSpy);
    await getChrome().storage.local.set({ recipe, recipes: { linkedin_extension: recipe }, account });
    const reply = await dispatchExternal({ type: "pair", recipe: null, recipes: [], account }, noticedSender);
    await settle();
    expect(reply).toMatchObject({ ok: true });
    const stored = await getChrome().storage.local.get(null);
    expect(stored.recipes).toEqual({});
    expect(stored.recipe ?? null).toBeNull();
    getChrome().alarms.onAlarm.dispatch({ name: "scan" });
    await settle();
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).startsWith(recipe.targetOrigin))).toHaveLength(0);
  });

  it("drops a scan whose network a re-pair withheld while it was scanning", async () => {
    vi.spyOn(getChrome().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    await getChrome().storage.local.set({
      recipe, recipes: { linkedin_extension: recipe }, account, noticedOrigin: "https://asknoticed.com",
      ...inProgress({ scanAccountId: "id:acct-1" }),
    });
    await dispatchExternal({ type: "pair", recipe: null, recipes: [], account }, noticedSender);
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ elements: [] }) }) as Response);
    const result = await sw.continueScan({ fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, jitter: () => 0 });
    expect(result).toMatchObject({ ok: false, note: "source-withdrawn" });
    expect(fetchImpl).not.toHaveBeenCalled();
    const stored = await getChrome().storage.local.get(null);
    expect(stored).toMatchObject({ scanInProgress: false, recipes: {} });
    expect((stored.scanFailures as Record<string, unknown> | undefined)?.linkedin_extension).toBeUndefined();
  });
});

describe("pending uploads for withheld networks", () => {
  beforeEach(() => { sw.registerListeners(); });

  it("drops a waiting upload whose network noticed no longer serves", async () => {
    await getChrome().storage.local.set({
      recipe, recipes: { linkedin_extension: recipe, x: xRecipe }, account,
      pendingScans: {
        x: { id: "p-x", source: "x", ingestPath: "/api/x/import/extension", payload: {}, count: 1, accountKey: "id:acct-1" },
        linkedin_extension: { id: "p-li", source: "linkedin_extension", ingestPath: "/api/linkedin/import/extension", payload: {}, count: 2, accountKey: "id:acct-1" },
      },
      lastScanStartedAt: Date.now(),
    });
    await dispatchExternal({ type: "pair", recipe, recipes: [recipe], account }, noticedSender);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const { pendingScans } = await getChrome().storage.local.get("pendingScans");
    expect(Object.keys(pendingScans as Record<string, unknown>)).toEqual(["linkedin_extension"]);
  });
});
