import { describe, expect, it, vi } from "vitest";
import {
  RELOADED_VERSION_STORAGE_KEY,
  createAppUpdater,
  type StorageLike
} from "../src/services/app-updater";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    }
  };
}

describe("PWA OTA app self-updater", () => {
  it("detects a newer version.json build, preserves offline caches, updates SW, notifies UI, and reloads automatically", async () => {
    const storage = createMemoryStorage();
    const clearCaches = vi.fn(async () => {});
    const updateSw = vi.fn(async () => {});
    const onBeforeReload = vi.fn();
    const reloadPage = vi.fn();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ version: "new-build-999" })
    })) as unknown as typeof fetch;

    const updater = createAppUpdater({
      currentVersion: "old-build-111",
      reloadDelayMs: 0,
      now: () => 1_700_000_000_000,
      fetchFn: fetchMock,
      storage,
      clearCaches,
      updateServiceWorker: updateSw,
      onBeforeReload,
      reloadPage
    });

    const res = await updater.checkForUpdate(true);
    expect(res).toEqual({ status: "updating", remoteVersion: "new-build-999" });
    expect(fetchMock).toHaveBeenCalledWith(
      "./version.json?t=1700000000000",
      expect.objectContaining({ cache: "no-store" })
    );
    // Must NOT wipe offline caches before reload (prevents offline white screen)
    expect(clearCaches).not.toHaveBeenCalled();
    expect(updateSw).toHaveBeenCalledTimes(1);
    expect(onBeforeReload).toHaveBeenCalledWith("new-build-999");
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(storage.getItem(RELOADED_VERSION_STORAGE_KEY)).toBe("new-build-999");
  });

  it("prevents infinite reload loops if the same target version was already attempted in this session", async () => {
    const storage = createMemoryStorage();
    storage.setItem(RELOADED_VERSION_STORAGE_KEY, "new-build-999");
    const reloadPage = vi.fn();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: "new-build-999" })
    })) as unknown as typeof fetch;

    const updater = createAppUpdater({
      currentVersion: "old-build-111",
      reloadDelayMs: 0,
      fetchFn: fetchMock,
      storage,
      reloadPage
    });

    const res = await updater.checkForUpdate(true);
    expect(res).toEqual({ status: "loop-guarded", remoteVersion: "new-build-999" });
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("defers reload while user has a modal open and flushes automatically once closed", async () => {
    const storage = createMemoryStorage();
    let modalOpen = true;
    const reloadPage = vi.fn();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: "v2-fresh" })
    })) as unknown as typeof fetch;

    const updater = createAppUpdater({
      currentVersion: "v1-old",
      reloadDelayMs: 0,
      canReloadNow: () => !modalOpen,
      fetchFn: fetchMock,
      storage,
      clearCaches: async () => {},
      reloadPage
    });

    const deferred = await updater.checkForUpdate(true);
    expect(deferred).toEqual({ status: "deferred", remoteVersion: "v2-fresh" });
    expect(updater.getPendingVersion()).toBe("v2-fresh");
    expect(reloadPage).not.toHaveBeenCalled();

    // User closes modal -> pending update applies cleanly
    modalOpen = false;
    const applied = await updater.flushPendingUpdate();
    expect(applied).toEqual({ status: "updating", remoteVersion: "v2-fresh" });
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("returns up-to-date and clears previous reload marker when running version matches remote", async () => {
    const storage = createMemoryStorage();
    storage.setItem(RELOADED_VERSION_STORAGE_KEY, "v2-fresh");
    let nowMs = 10_000;
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: "v2-fresh" })
    })) as unknown as typeof fetch;

    const updater = createAppUpdater({
      currentVersion: "v2-fresh",
      minCheckIntervalMs: 30_000,
      now: () => nowMs,
      fetchFn: fetchMock,
      storage
    });

    const r1 = await updater.checkForUpdate();
    expect(r1).toEqual({ status: "up-to-date", remoteVersion: "v2-fresh" });
    expect(storage.getItem(RELOADED_VERSION_STORAGE_KEY)).toBeNull();

    // Within 30s throttle -> skipped
    nowMs += 10_000;
    const r2 = await updater.checkForUpdate();
    expect(r2).toEqual({ status: "skipped" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reloads once on Service Worker controllerchange upgrade and respects loop guard", async () => {
    const storage = createMemoryStorage();
    const reloadPage = vi.fn();
    const updater = createAppUpdater({
      currentVersion: "v1-old",
      reloadDelayMs: 0,
      storage,
      clearCaches: async () => {},
      reloadPage
    });

    const first = await updater.handleControllerChange();
    expect(first.status).toBe("updating");
    expect(reloadPage).toHaveBeenCalledTimes(1);

    // Second instance with same version in same session must not loop
    const updater2 = createAppUpdater({
      currentVersion: "v1-old",
      reloadDelayMs: 0,
      storage,
      clearCaches: async () => {},
      reloadPage
    });
    const second = await updater2.handleControllerChange();
    expect(second.status).toBe("loop-guarded");
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("aborts hung version.json fetches on timeout without locking inFlight and clears timers cleanly", async () => {
    let attempt = 0;
    let firstAborted = false;
    const clearedIds: unknown[] = [];

    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            firstAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ version: "v1-cur" })
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const updater = createAppUpdater({
      currentVersion: "v1-cur",
      fetchTimeoutMs: 25,
      fetchFn: fetchMock,
      storage: createMemoryStorage(),
      clearTimeoutFn: (id) => {
        clearedIds.push(id);
        clearTimeout(id);
      }
    });

    const r1 = await updater.checkForUpdate(true);
    expect(r1.status).toBe("error");
    expect(firstAborted).toBe(true);

    // Subsequent check must NOT be locked by the previous timed-out inFlight promise
    const r2 = await updater.checkForUpdate(true);
    expect(r2).toEqual({ status: "up-to-date", remoteVersion: "v1-cur" });
    expect(attempt).toBe(2);
    expect(clearedIds.length).toBeGreaterThan(0);
  });

  it("preserves queued pendingVersion on controllerchange and cleans stale sw-upgrade-from markers after boot", async () => {
    const storage = createMemoryStorage();
    let modalOpen = true;
    const reloadPage = vi.fn();

    const updater = createAppUpdater({
      currentVersion: "v1-old",
      reloadDelayMs: 0,
      canReloadNow: () => !modalOpen,
      fetchFn: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ version: "v2-fresh" })
      })) as unknown as typeof fetch,
      storage,
      reloadPage
    });

    const deferred = await updater.checkForUpdate(true);
    expect(deferred).toEqual({ status: "deferred", remoteVersion: "v2-fresh" });
    expect(updater.getPendingVersion()).toBe("v2-fresh");

    // SW controllerchange while modal is open must NOT clobber "v2-fresh" with "sw-upgrade-from:v1-old"
    const swRes = await updater.handleControllerChange();
    expect(swRes).toEqual({ status: "deferred", remoteVersion: "v2-fresh" });
    expect(updater.getPendingVersion()).toBe("v2-fresh");

    // Simulate booted v2-fresh instance cleaning up a leftover "sw-upgrade-from:v1-old" marker
    storage.setItem(RELOADED_VERSION_STORAGE_KEY, "sw-upgrade-from:v1-old");
    const bootedUpdater = createAppUpdater({
      currentVersion: "v2-fresh",
      fetchFn: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ version: "v2-fresh" })
      })) as unknown as typeof fetch,
      storage
    });
    const checkAfterBoot = await bootedUpdater.checkForUpdate(true);
    expect(checkAfterBoot).toEqual({ status: "up-to-date", remoteVersion: "v2-fresh" });
    expect(storage.getItem(RELOADED_VERSION_STORAGE_KEY)).toBeNull();
  });
});
