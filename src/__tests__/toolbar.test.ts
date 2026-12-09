import { describe, expect, it, vi } from "vitest";
import type { ChromeMock } from "../../test/mocks/chrome";
import * as sw from "../service-worker";

function getChrome(): ChromeMock {
  return (globalThis as unknown as { chrome: ChromeMock }).chrome;
}

const SOURCE_ORIGINS = ["*://*.linkedin.com/*", "*://*.x.com/*", "*://*.twitter.com/*"];

/** Lets the click handler's promise chain finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("toolbar button", () => {
  it("asks for any withheld site access, then opens the connection page", async () => {
    const chrome = getChrome();
    const request = vi.spyOn(chrome.permissions, "request");
    const create = vi.spyOn(chrome.tabs, "create");
    sw.registerListeners();
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(request).toHaveBeenCalledWith({ origins: SOURCE_ORIGINS });
    expect(create).toHaveBeenCalledWith({ url: "https://asknoticed.com/connectors" });
  });

  it("focuses a connection page that is already open instead of opening another", async () => {
    const chrome = getChrome();
    // Chrome hides asknoticed.com tab URLs from the extension, so it tracks the
    // Connectors tab by id: here, the one it opened on a previous click.
    await chrome.storage.local.set({ connectorsTab: { id: 4, seenAt: Date.now() } });
    vi.spyOn(chrome.tabs, "get").mockResolvedValue({ id: 4, windowId: 2 } as { id: number });
    const update = vi.spyOn(chrome.tabs, "update");
    const focus = vi.spyOn(chrome.windows, "update");
    const create = vi.spyOn(chrome.tabs, "create");
    sw.registerListeners();
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(update).toHaveBeenCalledWith(4, { active: true });
    expect(focus).toHaveBeenCalledWith(2, { focused: true });
    expect(create).not.toHaveBeenCalled();
  });

  it("focuses the Connectors tab even after it sat in the background, since hidden tabs stop polling", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({ connectorsTab: { id: 4, seenAt: Date.now() - 60 * 60_000 } });
    vi.spyOn(chrome.tabs, "get").mockResolvedValue({ id: 4, windowId: 2 } as { id: number });
    const update = vi.spyOn(chrome.tabs, "update");
    const create = vi.spyOn(chrome.tabs, "create");
    sw.registerListeners();
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(update).toHaveBeenCalledWith(4, { active: true });
    expect(create).not.toHaveBeenCalled();
  });

  it("opens a new connection page once the remembered tab navigated somewhere else", async () => {
    const chrome = getChrome();
    await chrome.storage.local.set({ connectorsTab: { id: 4, seenAt: Date.now() } });
    vi.spyOn(chrome.tabs, "get").mockResolvedValue({ id: 4, windowId: 2 } as { id: number });
    const create = vi.spyOn(chrome.tabs, "create");
    sw.registerListeners();
    // Chrome reports the load but not the URL; Connectors re-registers itself
    // when it loads again, so any navigation forgets the tab.
    chrome.tabs.onUpdated.dispatch(4, { status: "loading" }, { id: 4 });
    await settle();
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(create).toHaveBeenCalledWith({ url: "https://asknoticed.com/connectors" });
    expect((await chrome.storage.local.get(null)).connectorsTab).toMatchObject({ id: 1 });
  });

  it("opens asknoticed.com whichever noticed page paired, and never another site", async () => {
    const chrome = getChrome();
    const create = vi.spyOn(chrome.tabs, "create");
    sw.registerListeners();
    await chrome.storage.local.set({ noticedOrigin: "https://app.noticed.so" });
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(create).toHaveBeenLastCalledWith({ url: "https://asknoticed.com/connectors" });

    await chrome.storage.local.set({ noticedOrigin: "https://evil.example", connectorsTab: null });
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(create).toHaveBeenLastCalledWith({ url: "https://asknoticed.com/connectors" });
  });

  it("opens the local web app in a development build paired from it", async () => {
    const chrome = getChrome();
    const create = vi.spyOn(chrome.tabs, "create");
    sw.registerListeners();
    await chrome.storage.local.set({ noticedOrigin: "http://localhost:3011" });
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(create).toHaveBeenLastCalledWith({ url: "http://localhost:3011/connectors" });
  });

  it("asks for access synchronously in the click, before anything else can end the gesture", () => {
    const chrome = getChrome();
    const request = vi.spyOn(chrome.permissions, "request");
    sw.registerListeners();
    chrome.action.onClicked.dispatch({ id: 9 });
    // No await: Chrome only honours permissions.request during the click's gesture.
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("still opens the page when the access prompt is dismissed", async () => {
    const chrome = getChrome();
    vi.spyOn(chrome.permissions, "request").mockRejectedValue(new Error("dismissed"));
    const create = vi.spyOn(chrome.tabs, "create");
    sw.registerListeners();
    chrome.action.onClicked.dispatch({ id: 9 });
    await settle();
    expect(create).toHaveBeenCalledWith({ url: "https://asknoticed.com/connectors" });
  });
});

