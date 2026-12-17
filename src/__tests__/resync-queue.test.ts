import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChromeMock } from "../../test/mocks/chrome";
import { registerListenersForTest } from "../service-worker";

// A Resync is never refused because another network is syncing: it waits its
// turn in the scan queue. A Resync also brings along any other network whose
// automatic sync is due, so one click never leaves the other network behind.

afterEach(() => vi.restoreAllMocks());
const browser = () => (globalThis as unknown as { chrome: ChromeMock }).chrome;
const base = {
  ingestPath: "/api/import/extension",
  listPathTemplate: "/connections?start={start}&count={count}",
  paginationParams: { pageSize: 2 },
  pacing: { maxPagesPerSession: 5, minDelayMs: 1, maxDelayMs: 2 },
  csrfRule: { header: "x-token", cookie: "tok" },
  fieldMap: { elementsPath: "elements", firstName: "first", lastName: "last", profileUrl: "url", headline: "headline" },
};
const linkedin = { ...base, source: "linkedin_extension", networkLabel: "LinkedIn", targetOrigin: "https://linkedin.example.com" };
const x = { ...base, source: "x", networkLabel: "X", targetOrigin: "https://x.example.com" };
const account = { id: "a1" };
const sender = { origin: "https://asknoticed.com" };
const DAY = 86_400_000;

async function send(message: unknown): Promise<any> {
  return new Promise(resolve => {
    browser().runtime.onMessageExternal.dispatch(message, sender, resolve);
    setTimeout(() => resolve(undefined), 100);
  });
}
const settle = () => new Promise(r => setTimeout(r, 30));

/** LinkedIn is mid-scan; both networks are granted and signed in. */
async function seedLinkedInScanning(extra: Record<string, unknown> = {}) {
  await browser().storage.local.set({
    account, recipe: linkedin, recipes: { linkedin_extension: linkedin, x },
    noticedOrigin: "https://asknoticed.com",
    scanInProgress: true, scanSource: "linkedin_extension", scanAccountId: "id:a1",
    scanPhaseIndex: 0, scanCursor: 4, scanItems: [{ keep: true }],
    scanPhaseResults: { connLists: [], messages: [] }, scanStartedAt: Date.now(),
    lastScanAttemptBySource: { linkedin_extension: Date.now() },
    ...extra,
  });
}

beforeEach(async () => {
  registerListenersForTest();
  await settle();
  vi.spyOn(browser().permissions, "contains").mockResolvedValue(true);
  vi.spyOn(browser().cookies, "get").mockResolvedValue({ name: "tok", value: "abc" });
});

it("queues an X Resync behind a running LinkedIn scan instead of refusing it", async () => {
  await seedLinkedInScanning({ lastScanBySource: { x: { at: Date.now() - 2 * DAY, count: 2 } } });
  expect(await send({ type: "retrySync", source: "x", accountId: "a1" })).toMatchObject({ ok: true });
  await settle();
  const state = await browser().storage.local.get(null) as any;
  expect(state.scanQueue).toEqual(["x"]);
  // The running LinkedIn scan keeps its checkpoint.
  expect(state).toMatchObject({ scanInProgress: true, scanSource: "linkedin_extension", scanCursor: 4, scanItems: [{ keep: true }] });
});

it("reports a queued network in the live status", async () => {
  await seedLinkedInScanning({ scanQueue: ["x"] });
  const status = await send({ type: "getOnboardingStatus" });
  const row = (status.sources as Array<{ source: string; queued: boolean }>);
  expect(row.find(s => s.source === "x")?.queued).toBe(true);
  expect(row.find(s => s.source === "linkedin_extension")?.queued).toBe(false);
});

it("treats a Resync of the network already scanning as accepted, without touching it", async () => {
  await seedLinkedInScanning({ lastScanAttemptBySource: {} });
  expect(await send({ type: "retrySync", source: "linkedin_extension", accountId: "a1" })).toMatchObject({ ok: true });
  const state = await browser().storage.local.get(null) as any;
  expect(state.scanQueue ?? []).toEqual([]);
  expect(state).toMatchObject({ scanSource: "linkedin_extension", scanCursor: 4 });
});

it("a LinkedIn Resync also queues X when X's automatic sync is due", async () => {
  await browser().storage.local.set({
    account, recipe: linkedin, recipes: { linkedin_extension: linkedin, x },
    noticedOrigin: "https://asknoticed.com",
    // X last synced five weeks ago: due. LinkedIn is the one requested.
    lastScanBySource: { x: { at: Date.now() - 35 * DAY, count: 2 }, linkedin_extension: { at: Date.now() - 4 * DAY, count: 3000 } },
    lastScanAttemptBySource: { x: Date.now() - 35 * DAY, linkedin_extension: Date.now() - 4 * DAY },
    // Hold the scan at its first step so the queue stays observable.
    scanInProgress: true, scanSource: "elsewhere", scanAccountId: "id:a1", scanStartedAt: Date.now(),
  });
  expect(await send({ type: "retrySync", source: "linkedin_extension", accountId: "a1" })).toMatchObject({ ok: true });
  expect(((await browser().storage.local.get(null)) as any).scanQueue).toEqual(["linkedin_extension", "x"]);
});

it.each([
  ["synced recently", { lastScanBySource: { x: { at: Date.now() - DAY, count: 2 } } }, false],
  ["is waiting on an upload", { pendingScans: { x: { source: "x", ingestPath: base.ingestPath, payload: {}, count: 0, accountKey: "id:a1", id: "s" } } }, false],
  ["is signed out", {}, true],
] as const)("does not bring along X when it %s", async (_label, extra, signedOut) => {
  await seedLinkedInScanning({ scanSource: "elsewhere", lastScanAttemptBySource: {}, ...extra });
  if (signedOut) vi.spyOn(browser().cookies, "get").mockImplementation(async (query: { url: string }) =>
    query.url === x.targetOrigin ? null : { name: "tok", value: "abc" });
  expect(await send({ type: "retrySync", source: "linkedin_extension", accountId: "a1" })).toMatchObject({ ok: true });
  expect(((await browser().storage.local.get(null)) as any).scanQueue).toEqual(["linkedin_extension"]);
});

it("runs the queued X scan once LinkedIn finishes", async () => {
  await seedLinkedInScanning({ scanQueue: ["x"] });
  const fetcher = vi.fn(async (url: string) => Response.json({ elements: [] , url }));
  vi.stubGlobal("fetch", fetcher);
  // Finish LinkedIn: the scan tick continues it to the end, then drains the queue.
  browser().alarms.onAlarm.dispatch({ name: "scan-tick" });
  await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).startsWith(x.targetOrigin))).toBe(true), { timeout: 3000 });
});
