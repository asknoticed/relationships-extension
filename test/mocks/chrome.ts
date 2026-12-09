// A typed fake implementing the subset of the chrome.* extension APIs we use.
// No real browser APIs are touched; everything is in-memory and resettable.
import manifest from "../../manifest.json";

/**
 * Chrome reports a tab's `url`/`pendingUrl` only for hosts the extension has a
 * host permission for (it has no `tabs` permission). The fake does the same, so
 * no test can depend on seeing a noticed page's URL (NT-379).
 */
function urlVisible(url: string | undefined): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return manifest.host_permissions.some((pattern) => {
    const match = /^(\*|https?):\/\/([^/]+)\//.exec(pattern);
    if (!match) return false;
    const [, scheme, host] = match;
    if (scheme !== "*" && `${scheme}:` !== parsed.protocol) return false;
    if (host!.startsWith("*.")) {
      const bare = host!.slice(2);
      return parsed.hostname === bare || parsed.hostname.endsWith(`.${bare}`);
    }
    return parsed.hostname === host;
  });
}

type Listener<T extends unknown[]> = (...args: T) => void;

interface FakeEvent<T extends unknown[]> {
  addListener(listener: Listener<T>): void;
  removeListener(listener: Listener<T>): void;
  dispatch(...args: T): void;
  readonly listeners: ReadonlyArray<Listener<T>>;
}

function createEvent<T extends unknown[]>(): FakeEvent<T> {
  const listeners: Listener<T>[] = [];
  return {
    addListener(listener) {
      listeners.push(listener);
    },
    removeListener(listener) {
      const i = listeners.indexOf(listener);
      if (i >= 0) listeners.splice(i, 1);
    },
    dispatch(...args: T) {
      for (const l of [...listeners]) l(...args);
    },
    listeners,
  };
}

export interface ChromeMock {
  runtime: {
    id: string;
    sendMessage: (message: unknown) => Promise<unknown>;
    onMessage: FakeEvent<[unknown, unknown, (response?: unknown) => void]>;
    onMessageExternal: FakeEvent<[unknown, unknown, (response?: unknown) => void]>;
    onInstalled: FakeEvent<[{ reason: string; previousVersion?: string }]>;
    onStartup: FakeEvent<[]>;
  };
  storage: {
    local: {
      get: (keys?: string | string[] | null) => Promise<Record<string, unknown>>;
      set: (items: Record<string, unknown>) => Promise<void>;
      reset: () => void;
    };
  };
  alarms: {
    create: (name: string, alarmInfo?: { periodInMinutes?: number; when?: number }) => void;
    get: (name: string) => Promise<{ name: string; periodInMinutes?: number } | undefined>;
    clear: (name: string) => Promise<boolean>;
    onAlarm: FakeEvent<[{ name: string }]>;
  };
  cookies: {
    get: (details: { url: string; name: string }) => Promise<{ name: string; value: string } | null>;
    onChanged: FakeEvent<[{ removed: boolean; cookie: { name: string; domain: string }; cause: string }]>;
  };
  permissions: {
    request: (permissions: unknown) => Promise<boolean>;
    contains: (permissions: unknown) => Promise<boolean>;
    onAdded: FakeEvent<[{ origins?: string[]; permissions?: string[] }]>;
  };
  tabs: {
    create: (createProperties: { url?: string; active?: boolean }) => Promise<{ id: number; url?: string }>;
    get: (tabId: number) => Promise<{ id: number; url?: string; pendingUrl?: string }>;
    remove: (tabId: number) => Promise<void>;
    query: (queryInfo: { url?: string | string[] }) => Promise<Array<{ id?: number; windowId?: number; url?: string }>>;
    update: (tabId: number, updateProperties: { active?: boolean }) => Promise<{ id: number }>;
    onRemoved: FakeEvent<[number, unknown]>;
    onUpdated: FakeEvent<[number, { status?: string; url?: string }, unknown]>;
  };
  windows: {
    update: (windowId: number, updateInfo: { focused?: boolean }) => Promise<{ id: number }>;
  };
  action: {
    onClicked: FakeEvent<[{ id?: number; url?: string }]>;
  };
}

function createChromeMock(): ChromeMock {
  let store: Record<string, unknown> = {};

  const local = {
    async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
      if (keys == null) return { ...store };
      const names = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of names) {
        if (k in store) out[k] = store[k];
      }
      return out;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      Object.assign(store, items);
    },
    reset(): void {
      store = {};
    },
  };

  return {
    runtime: {
      id: "test-extension-id",
      async sendMessage(_message: unknown): Promise<unknown> {
        return undefined;
      },
      onMessage: createEvent(),
      onMessageExternal: createEvent(),
      onInstalled: createEvent(),
      onStartup: createEvent(),
    },
    storage: { local },
    alarms: (() => {
      const alarms = new Map<string, { name: string; periodInMinutes?: number }>();
      return {
        create(name: string, alarmInfo?: { periodInMinutes?: number; when?: number }): void {
          alarms.set(name, { name, periodInMinutes: alarmInfo?.periodInMinutes });
        },
        async get(name: string): Promise<{ name: string; periodInMinutes?: number } | undefined> {
          return alarms.get(name);
        },
        async clear(name: string): Promise<boolean> {
          return alarms.delete(name);
        },
        onAlarm: createEvent(),
      };
    })(),
    cookies: {
      async get(_details: { url: string; name: string }): Promise<{ name: string; value: string } | null> {
        return null;
      },
      onChanged: createEvent(),
    },
    permissions: {
      async request(_permissions: unknown): Promise<boolean> {
        return true;
      },
      async contains(_permissions: unknown): Promise<boolean> {
        return false;
      },
      onAdded: createEvent(),
    },
    tabs: (() => {
      const opened = new Map<number, string | undefined>();
      return {
      async create(createProperties: { url?: string; active?: boolean }): Promise<{ id: number; url?: string }> {
        opened.set(1, createProperties.url);
        return { id: 1, ...(urlVisible(createProperties.url) ? { url: createProperties.url } : {}) };
      },
      async get(tabId: number): Promise<{ id: number; url?: string }> {
        const url = opened.get(tabId);
        return { id: tabId, ...(urlVisible(url) ? { url } : {}) };
      },
      async remove(_tabId: number): Promise<void> {},
      async query(_queryInfo: { url?: string | string[] }): Promise<Array<{ id?: number; windowId?: number; url?: string }>> {
        return [];
      },
      async update(tabId: number, _updateProperties: { active?: boolean }): Promise<{ id: number }> {
        return { id: tabId };
      },
      onRemoved: createEvent<[number, unknown]>(),
      onUpdated: createEvent<[number, { status?: string; url?: string }, unknown]>(),
      };
    })(),
    windows: {
      async update(windowId: number, _updateInfo: { focused?: boolean }): Promise<{ id: number }> {
        return { id: windowId };
      },
    },
    action: {
      onClicked: createEvent(),
    },
  };
}

let current: ChromeMock | undefined;

export function installChromeMock(): ChromeMock {
  current = createChromeMock();
  (globalThis as unknown as { chrome?: ChromeMock }).chrome = current;
  return current;
}

export function resetChromeMock(): void {
  current?.storage.local.reset();
  delete (globalThis as unknown as { chrome?: ChromeMock }).chrome;
  current = undefined;
}
