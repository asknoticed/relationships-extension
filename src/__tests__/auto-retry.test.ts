import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeMock } from "../../test/mocks/chrome";
import * as sw from "../service-worker";

const chromeMock = () => (globalThis as unknown as { chrome: ChromeMock }).chrome;
const SOURCE = "linkedin_extension";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const account = { id: "a4d15fea-9f45-4ed8-9115-dde4ec3cd97e" };
const recipe = {
  source: SOURCE, ingestPath: "/import", networkLabel: "LinkedIn", targetOrigin: "https://network.example.com",
  listPathTemplate: "/connections?start={start}&count={count}", paginationParams: { pageSize: 2 },
  pacing: { maxPagesPerSession: 5, minDelayMs: 0, maxDelayMs: 1 }, csrfRule: { header: "x-token", cookie: "tok" },
  ownerAccountSource: { listPathTemplate: "/me", idPath: "id", usernamePath: "handle" },
  fieldMap: { elementsPath: "elements", firstName: "f", lastName: "l", profileUrl: "p", headline: "h", connectedOn: "c" },
  excludeSources: [],
};
const X_MESSAGE = "History collection timed out. Retry the scan.";

let online: boolean;
let answer: (path: string, call: number) => Response | Promise<Response>;
let requests: string[];

const ok = (path: string) => Response.json(path === "/me" ? { id: "member-1", handle: "me" } : { elements: [] });
const state = () => chromeMock().storage.local.get(null) as Promise<any>;
const failure = async () => (await state()).scanFailures?.[SOURCE];
/** The six-hourly check, until everything it started has settled. */
async function scheduledCheck(): Promise<void> {
  chromeMock().alarms.onAlarm.dispatch({ name: "scan" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await vi.waitFor(async () => expect((await state()).scanInProgress ?? false).toBe(false), { timeout: 3000 });
}
const store = (extra: Record<string, unknown> = {}) => chromeMock().storage.local.set({
  recipe, recipes: { [SOURCE]: recipe }, account, noticedOrigin: "https://asknoticed.com",
  lastScanBySource: {}, lastScanAttemptBySource: {}, ...extra,
});
const attemptedAgo = (ms: number) => ({ lastScanAttemptBySource: { [SOURCE]: Date.now() - ms } });

describe("scheduled retry after a passing failure", () => {
  beforeEach(() => {
    online = true;
    requests = [];
    answer = ok;
    vi.stubGlobal("navigator", { get onLine() { return online; } });
    vi.spyOn(chromeMock().permissions, "contains").mockResolvedValue(true);
    vi.spyOn(chromeMock().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const path = String(input).slice(recipe.targetOrigin.length);
      requests.push(path);
      return answer(path, requests.length);
    }));
    sw.registerListeners();
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("starts nothing offline, records no attempt, and syncs at the next check online", async () => {
    await store();
    online = false;
    await scheduledCheck();
    expect(requests).toEqual([]);
    expect((await state()).lastScanAttemptBySource).toEqual({});
    online = true;
    await scheduledCheck();
    expect((await state()).pendingScans?.[SOURCE]).toBeTruthy();
  });

  it("holds a running scan while offline and continues it once online", async () => {
    await store({
      scanInProgress: true, scanSource: SOURCE, scanPhaseIndex: 0, scanCursor: 0, scanItems: [],
      scanPhaseResults: { connLists: [], messages: [] }, scanStartedAt: Date.now(),
    });
    online = false;
    await expect(sw.continueScan()).resolves.toMatchObject({ note: "offline" });
    expect(requests).toEqual([]);
    expect(await state()).toMatchObject({ scanInProgress: true });
    expect(await failure()).toBeUndefined();
    online = true;
    await sw.continueScan();
    expect((await state()).pendingScans?.[SOURCE]).toBeTruthy();
  });

  it("tries again once the day is over, and only once a day", async () => {
    await store();
    answer = () => { throw new TypeError("Failed to fetch"); };
    await scheduledCheck();
    expect(requests).toHaveLength(1);
    const attempt = (await state()).lastScanAttemptBySource[SOURCE];
    expect((await failure()).retryAt).toBe(attempt + DAY);
    // Every other six-hourly check that day stays quiet.
    for (let check = 0; check < 3; check += 1) await scheduledCheck();
    expect(requests).toHaveLength(1);

    await chromeMock().storage.local.set({
      scanFailures: { [SOURCE]: { ...(await failure()), retryAt: Date.now() - HOUR } }, ...attemptedAgo(DAY + HOUR),
    });
    answer = ok;
    await scheduledCheck();
    expect(await failure()).toBeUndefined();
    expect((await state()).pendingScans?.[SOURCE]).toBeTruthy();
  });

  it("waits the normal three days when the failed sync had already read LinkedIn", async () => {
    await store();
    let owners = 0;
    answer = (path) => {
      if (path === "/me" && ++owners > 1) throw new TypeError("Failed to fetch");
      return ok(path);
    };
    await scheduledCheck();
    const { lastScanAttemptBySource } = await state();
    expect((await failure()).retryAt).toBe(lastScanAttemptBySource[SOURCE] + 3 * DAY);
    const sent = requests.length;
    await chromeMock().storage.local.set(attemptedAgo(DAY + HOUR));
    await scheduledCheck();
    expect(requests).toHaveLength(sent);
  });

  it.each([[503, true], [401, false], [429, false], [999, false]])("after HTTP %i, retries by itself: %s", async (status, retries) => {
    await store();
    answer = () => (status === 999 ? { ok: false, status } as Response : new Response("", { status }));
    await scheduledCheck();
    expect(typeof (await failure()).retryAt === "number").toBe(retries);
    if (retries) return;
    await chromeMock().storage.local.set(attemptedAgo(30 * DAY));
    await scheduledCheck();
    expect(requests).toHaveLength(1);
  });

  it("waits three days after a second sync in a row that never got an answer", async () => {
    await store({ unreachedSources: { [SOURCE]: true } });
    answer = () => { throw new TypeError("Failed to fetch"); };
    await scheduledCheck();
    expect((await failure()).retryAt).toBe((await state()).lastScanAttemptBySource[SOURCE] + 3 * DAY);
  });

  it("forgets earlier unanswered syncs once the network answers", async () => {
    await store({ unreachedSources: { [SOURCE]: true } });
    await scheduledCheck();
    expect((await state()).unreachedSources).toEqual({ [SOURCE]: false });
  });

  /** A scan whose list page keeps failing, run by as many ticks as an hour has. */
  const anHourOf = async (list: () => Response, resync = false) => {
    const attempt = Date.now() - 2 * HOUR;
    await store({
      lastScanAttemptBySource: { [SOURCE]: attempt },
      ...(resync ? { syncRecovery: { [SOURCE]: { rescans: 0, uploads: 0, status: "retrying" } } } : {}),
      scanInProgress: true, scanSource: SOURCE, scanPhaseIndex: 0, scanCursor: 0, scanItems: [],
      scanPhaseResults: { connLists: [], messages: [] }, scanStartedAt: Date.now(),
    });
    answer = (path) => (path === "/me" ? ok(path) : list());
    for (let tick = 0; tick < 120; tick += 1) await sw.continueScan().catch(() => undefined);
    return attempt;
  };
  const lists = () => requests.filter((path) => path !== "/me").length;

  it.each([429, 403, 404, 999])("asks for a page LinkedIn refused with %i only once, then waits three days", async (status) => {
    const attempt = await anHourOf(() => ({ ok: false, status }) as Response);
    expect(lists()).toBe(1);
    expect((await failure()).retryAt).toBe(attempt + 3 * DAY);
    const sent = requests.length;
    await chromeMock().storage.local.set(attemptedAgo(DAY + HOUR));
    await scheduledCheck();
    expect(requests).toHaveLength(sent);
  });

  it.each([
    ["a server error", () => new Response("", { status: 503 })],
    ["an answer that isn't a list", () => new Response("<html>")],
  ])("asks three times at most after %s, then waits three days", async (_, list) => {
    const attempt = await anHourOf(list, true);
    expect(lists()).toBe(3);
    expect((await failure()).retryAt).toBe(attempt + 3 * DAY);
  });

  it("recovers when a page fails twice and then answers, and starts counting again on the next page", async () => {
    const full = Response.json.bind(null, { elements: [{ p: "a" }, { p: "b" }] });
    const answers = [
      () => new Response("", { status: 503 }), () => new Response("", { status: 503 }), () => full(),
      () => new Response("", { status: 503 }), () => new Response("", { status: 503 }), () => Response.json({ elements: [] }),
    ];
    await anHourOf(() => answers.shift()!());
    expect(answers).toHaveLength(0);
    expect(await failure()).toBeUndefined();
    expect((await state()).pendingScans?.[SOURCE]).toBeTruthy();
  });

  it("keeps trying through a dropped connection, which never reaches LinkedIn", async () => {
    await anHourOf(() => { throw new TypeError("Failed to fetch"); });
    expect(await state()).toMatchObject({ scanInProgress: true });
    answer = ok;
    await sw.continueScan();
    expect((await state()).pendingScans?.[SOURCE]).toBeTruthy();
  });

  it("continues when LinkedIn re-issued its CSRF cookie between pages, at most twice", async () => {
    let token = 0;
    vi.mocked(chromeMock().cookies.get).mockImplementation(async ({ name }) => ({ name, value: `t${token}` }));
    const refuseOnce = [() => { token += 1; return new Response("", { status: 403 }); }];
    await anHourOf(() => refuseOnce.pop()?.() ?? Response.json({ elements: [] }), true);
    expect(lists()).toBe(2);
    expect((await state()).pendingScans?.[SOURCE]).toBeTruthy();

    requests = [];
    await chromeMock().storage.local.set({ pendingScans: {} });
    await anHourOf(() => { token += 1; return new Response("", { status: 403 }); });
    expect(lists()).toBe(3);
  });

  it("keeps an X list scan and its pages through X's rate limit", async () => {
    const xRecipe = { ...recipe, source: "x", networkLabel: "X" };
    let limited = true;
    answer = (path) => path === "/me" ? ok(path) : path.includes("start=0") ? Response.json({ elements: [{ p: "a" }, { p: "b" }] })
      : limited ? new Response("", { status: 429 }) : Response.json({ elements: [] });
    await store({
      recipe: xRecipe, recipes: { x: xRecipe }, scanInProgress: true, scanSource: "x", scanPhaseIndex: 0, scanCursor: 0,
      scanItems: [], scanPhaseResults: { connLists: [], messages: [] }, scanStartedAt: Date.now(),
    });
    for (let tick = 0; tick < 10; tick += 1) await sw.continueScan().catch(() => undefined);
    expect(await state()).toMatchObject({ scanInProgress: true, scanCursor: 2 });
    limited = false;
    await sw.continueScan();
    expect((await state()).pendingScans?.x).toBeTruthy();
  });

  it("leaves a Resync that LinkedIn refused to the user for good", async () => {
    await anHourOf(() => new Response("", { status: 429 }), true);
    expect(lists()).toBe(1);
    expect((await failure()).retryAt).toBeNull();
    const sent = requests.length;
    await chromeMock().storage.local.set(attemptedAgo(30 * DAY));
    await scheduledCheck();
    expect(requests).toHaveLength(sent);
  });

  it("waits three days when a scan that had read pages stays offline past its hour", async () => {
    const attempt = Date.now() - 2 * HOUR;
    await store({
      lastScanAttemptBySource: { [SOURCE]: attempt }, scanAnswer: "ok",
      scanInProgress: true, scanSource: SOURCE, scanPhaseIndex: 0, scanCursor: 2, scanItems: [{}],
      scanPhaseResults: { connLists: [], messages: [] }, scanStartedAt: attempt,
    });
    online = false;
    chromeMock().alarms.onAlarm.dispatch({ name: "scan-tick" });
    await vi.waitFor(async () => expect((await failure())?.retryAt).toBe(attempt + 3 * DAY));
  });

  it("keeps a Resync pressed offline in the queue, without spending its daily limit", async () => {
    await store({ scanFailures: { [SOURCE]: { message: "x", retryAt: null } } });
    online = false;
    const answered = await new Promise<any>((resolve) => chromeMock().runtime.onMessageExternal.dispatch(
      { type: "retrySync", source: SOURCE, accountId: account.id }, { origin: "https://asknoticed.com" }, resolve));
    expect(answered).toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await state()).toMatchObject({ scanQueue: [SOURCE], lastScanAttemptBySource: {} });
    expect((await state()).scanInProgress ?? false).toBe(false);
    online = true;
    chromeMock().alarms.onAlarm.dispatch({ name: "scan-tick" });
    await vi.waitFor(async () => expect((await state()).pendingScans?.[SOURCE]).toBeTruthy());
  });

  it.each([["refused", null], ["dated", 2 * DAY]])("opening Activity does not restart a %s LinkedIn failure", async (_, wait) => {
    await store({
      ...attemptedAgo(2 * DAY), scanFailures: { [SOURCE]: { message: "x", retryAt: wait === null ? null : Date.now() + wait } },
    });
    const reply = await new Promise<any>((resolve) => chromeMock().runtime.onMessageExternal.dispatch(
      { type: "scanNow", source: SOURCE, accountId: account.id }, { origin: "https://asknoticed.com" }, resolve));
    expect(reply).toEqual({ ok: false, error: "request_failed" });
    expect(requests).toEqual([]);
    expect(await failure()).toBeTruthy();
  });

  it("waits three days when LinkedIn is signed out midway through a scheduled scan", async () => {
    const attempt = Date.now() - HOUR;
    await store({
      lastScanAttemptBySource: { [SOURCE]: attempt }, scanAnswer: "ok",
      scanInProgress: true, scanSource: SOURCE, scanPhaseIndex: 0, scanCursor: 2, scanItems: [{}],
      scanPhaseResults: { connLists: [], messages: [] }, scanStartedAt: Date.now(),
    });
    vi.mocked(chromeMock().cookies.get).mockResolvedValue(null);
    await expect(sw.continueScan()).resolves.toMatchObject({ needs: "network-signin" });
    expect((await failure()).retryAt).toBe(attempt + 3 * DAY);
  });

  it("honours the retry date on installs that never recorded attempts", async () => {
    await store({
      lastScanBySource: null, lastScanAttemptBySource: null, lastScanStartedAt: Date.now() - 4 * DAY,
      scanFailures: { [SOURCE]: { message: "x", retryAt: Date.now() + DAY } },
    });
    await scheduledCheck();
    expect(requests).toEqual([]);
  });

  it("reports the retry date as the next sync", async () => {
    const retryAt = Date.now() + 2 * DAY;
    await store({ ...attemptedAgo(DAY), scanFailures: { [SOURCE]: { message: "x", retryAt } } });
    const status = await new Promise<any>((resolve) => chromeMock().runtime.onMessage.dispatch({ type: "getStatus" }, {}, resolve));
    expect((status.status ?? status).nextScanAt).toBe(retryAt);
  });

  it("retries a Resync that a passing problem ended, and forgets the Resync", async () => {
    await store({
      ...attemptedAgo(DAY + HOUR),
      scanFailures: { [SOURCE]: { message: X_MESSAGE, retryAt: Date.now() - HOUR } },
      syncRecovery: { [SOURCE]: { rescans: 0, uploads: 0, status: "needs_attention" } },
    });
    await scheduledCheck();
    expect(await state()).toMatchObject({ scanFailures: {}, syncRecovery: {} });
    expect((await state()).pendingScans?.[SOURCE]).toBeTruthy();
  });

  it("never beats the daily limit, whatever the stored retry date", async () => {
    await store({ ...attemptedAgo(HOUR), scanFailures: { [SOURCE]: { message: "x", retryAt: 0 } } });
    await scheduledCheck();
    expect(requests).toEqual([]);
  });

  it("gives failures stuck before 1.8.1 a normal sync date, and leaves real ones alone", async () => {
    const at = Date.now() - HOUR;
    const changed = { message: "changed", reason: "account_changed" };
    await store({
      lastScanAttemptBySource: { [SOURCE]: at, x: at },
      scanFailures: {
        [SOURCE]: { message: "We couldn't verify", reason: "account_unavailable" }, x: { message: X_MESSAGE }, other: changed,
        refused: { message: "We couldn't verify", reason: "account_unavailable", retryAt: null },
      },
    });
    chromeMock().runtime.onInstalled.dispatch({ reason: "update", previousVersion: "1.8.0" });
    await vi.waitFor(async () => expect((await failure()).retryAt).toBe(at + 3 * DAY));
    const { scanFailures } = await state();
    expect(scanFailures.x.retryAt).toBe(at + 3 * DAY);
    expect(scanFailures.other).toEqual(changed);
    expect(scanFailures.refused.retryAt).toBeNull();
    expect(requests).toEqual([]);
  });
});
