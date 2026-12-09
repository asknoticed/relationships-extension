import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChromeMock } from "../../test/mocks/chrome";
import { isAccountOrigin, registerListenersForTest } from "../service-worker";

// noticed moved its web app to asknoticed.com (NT-340). From 1.6.0 that is
// also the extension's account origin (NT-379): it opens its sync and
// Connectors tabs there and never calls noticed itself.
afterEach(() => vi.restoreAllMocks());
const browser = () => (globalThis as unknown as { chrome: ChromeMock }).chrome;
const settle = () => new Promise((r) => setTimeout(r, 30));
beforeEach(async () => {
  registerListenersForTest();
  await settle();
});

function send(message: unknown, origin: string): Promise<unknown> {
  return new Promise((resolve) => {
    browser().runtime.onMessageExternal.dispatch(message, { origin, url: `${origin}/connectors` }, resolve);
    setTimeout(() => resolve(undefined), 100);
  });
}

it("answers asknoticed.com pages", async () => {
  expect(await send({ type: "ping" }, "https://asknoticed.com")).toBeTruthy();
  expect(await send({ type: "ping" }, "https://www.asknoticed.com")).toBeTruthy();
});

it("still ignores other sites, including look-alikes", async () => {
  for (const origin of ["https://attacker.test", "https://notasknoticed.com", "http://asknoticed.com", "https://asknoticed.com.attacker.test"]) {
    expect(await send({ type: "ping" }, origin), origin).toBeUndefined();
  }
});

it("pairs from asknoticed.com and keeps asknoticed.com as the account origin", async () => {
  const recipe = { source: "x", ingestPath: "/api/x/import/extension", networkLabel: "X", targetOrigin: "https://x.com", listPathTemplate: "/connections", paginationParams: { pageSize: 2 }, pacing: { maxPagesPerSession: 5, minDelayMs: 1, maxDelayMs: 2 }, csrfRule: { header: "x-token", cookie: "tok" }, fieldMap: { elementsPath: "elements", firstName: "first", lastName: "last", profileUrl: "url", headline: "headline" } };
  await send({ type: "pair", recipe, recipes: [recipe], account: { id: "a1" } }, "https://asknoticed.com");
  await settle();
  const state = (await browser().storage.local.get(null)) as { noticedOrigin?: string };
  expect(state.noticedOrigin).toBe("https://asknoticed.com");
  expect(isAccountOrigin(state.noticedOrigin)).toBe(true);
});
