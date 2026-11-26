declare const __APP_BUILD_VERSION__: string | undefined;

export const APP_BUILD_VERSION: string =
  typeof __APP_BUILD_VERSION__ !== "undefined" && __APP_BUILD_VERSION__
    ? __APP_BUILD_VERSION__
    : "dev";

export const RELOADED_VERSION_STORAGE_KEY = "wealth_pwa_reloaded_version_v1";
export const DEFAULT_UPDATER_FETCH_TIMEOUT_MS = 15_000;

export type AppUpdateStatus =
  | "skipped"
  | "up-to-date"
  | "updating"
  | "deferred"
  | "loop-guarded"
  | "error";

export interface AppUpdateCheckResult {
  status: AppUpdateStatus;
  remoteVersion?: string;
  error?: string;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

export interface AppUpdaterOptions {
  currentVersion?: string;
  versionUrl?: string;
  minCheckIntervalMs?: number;
  reloadDelayMs?: number;
  cleanupTimeoutMs?: number;
  fetchTimeoutMs?: number;
  now?: () => number;
  canCheck?: () => boolean;
  canReloadNow?: () => boolean;
  fetchFn?: typeof fetch;
  storage?: StorageLike | null;
  /** @deprecated Pre-reload cache clearing is intentionally disabled to prevent offline white-screen; SW activate cleans stale caches. */
  clearCaches?: () => Promise<void>;
  updateServiceWorker?: () => Promise<void>;
  onBeforeReload?: (nextVersion: string) => void;
  reloadPage?: () => void;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface AppUpdaterController {
  checkForUpdate: (force?: boolean) => Promise<AppUpdateCheckResult>;
  handleControllerChange: () => Promise<AppUpdateCheckResult>;
  flushPendingUpdate: () => Promise<AppUpdateCheckResult | null>;
  getPendingVersion: () => string | null;
}

function getDefaultSessionStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function safeGet(storage: StorageLike | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(storage: StorageLike | null, key: string, value: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage quota/private mode errors
  }
}

function safeRemove(storage: StorageLike | null, key: string): void {
  if (!storage || !storage.removeItem) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage restrictions
  }
}

function withTimeout(
  promise: Promise<unknown>,
  ms: number,
  setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
  clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void
): Promise<void> {
  if (ms <= 0) return promise.then(() => undefined, () => undefined);
  return new Promise((resolve) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (!settled) {
        settled = true;
        if (timerId !== null) {
          clearTimeoutFn(timerId);
          timerId = null;
        }
        resolve();
      }
    };
    timerId = setTimeoutFn(() => {
      timerId = null;
      finish();
    }, ms);
    promise.then(finish, finish);
  });
}

export function createAppUpdater(opts: AppUpdaterOptions = {}): AppUpdaterController {
  const currentVersion = opts.currentVersion ?? APP_BUILD_VERSION;
  const versionUrl = opts.versionUrl ?? "./version.json";
  const minCheckIntervalMs = opts.minCheckIntervalMs ?? 30_000;
  const reloadDelayMs = opts.reloadDelayMs ?? 350;
  const cleanupTimeoutMs = opts.cleanupTimeoutMs ?? 1_200;
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_UPDATER_FETCH_TIMEOUT_MS;
  const now = opts.now ?? (() => Date.now());
  const canCheck = opts.canCheck ?? (() => true);
  const canReloadNow = opts.canReloadNow ?? (() => true);
  const fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
  const storage = opts.storage !== undefined ? opts.storage : getDefaultSessionStorage();
  const updateServiceWorker = opts.updateServiceWorker ?? (async () => {});
  const reloadPage =
    opts.reloadPage ??
    (() => {
      if (typeof window !== "undefined" && window.location) {
        window.location.reload();
      }
    });
  const setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn = opts.clearTimeoutFn ?? ((id) => clearTimeout(id));

  let inFlight: Promise<AppUpdateCheckResult> | null = null;
  let lastCheckedAt: number | null = null;
  let pendingVersion: string | null = null;
  let reloading = false;

  const clearResolvedUpgradeMarker = () => {
    const marker = safeGet(storage, RELOADED_VERSION_STORAGE_KEY);
    if (!marker) return;
    if (
      marker === currentVersion ||
      (marker.startsWith("sw-upgrade-from:") && marker !== `sw-upgrade-from:${currentVersion}`)
    ) {
      safeRemove(storage, RELOADED_VERSION_STORAGE_KEY);
    }
  };

  const applyReload = async (targetVersion: string): Promise<AppUpdateCheckResult> => {
    if (reloading) {
      return { status: "updating", remoteVersion: targetVersion };
    }
    const lastAttempted = safeGet(storage, RELOADED_VERSION_STORAGE_KEY);
    if (lastAttempted === targetVersion) {
      pendingVersion = null;
      return { status: "loop-guarded", remoteVersion: targetVersion };
    }
    if (!canReloadNow()) {
      pendingVersion = targetVersion;
      return { status: "deferred", remoteVersion: targetVersion };
    }

    reloading = true;
    pendingVersion = null;
    safeSet(storage, RELOADED_VERSION_STORAGE_KEY, targetVersion);
    opts.onBeforeReload?.(targetVersion);

    // Do NOT delete offline shell caches before reload — let the updated SW's activate handler replace old caches
    await withTimeout(
      Promise.resolve().then(() => updateServiceWorker()),
      cleanupTimeoutMs,
      setTimeoutFn,
      clearTimeoutFn
    );

    if (reloadDelayMs > 0) {
      setTimeoutFn(() => {
        reloadPage();
      }, reloadDelayMs);
    } else {
      reloadPage();
    }

    return { status: "updating", remoteVersion: targetVersion };
  };

  const checkForUpdate = async (force = false): Promise<AppUpdateCheckResult> => {
    if (reloading) {
      return { status: "updating", remoteVersion: pendingVersion || undefined };
    }
    if (!canCheck() || !currentVersion || currentVersion === "dev") {
      return { status: "skipped" };
    }

    if (pendingVersion && canReloadNow()) {
      return applyReload(pendingVersion);
    }

    const currentTs = now();
    if (!force && lastCheckedAt !== null && currentTs - lastCheckedAt < minCheckIntervalMs) {
      return { status: "skipped" };
    }

    if (inFlight) {
      return inFlight;
    }

    lastCheckedAt = currentTs;
    const task = (async (): Promise<AppUpdateCheckResult> => {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      try {
        const sep = versionUrl.includes("?") ? "&" : "?";
        const fetchAndParse = async (): Promise<{ resp: Response; data: { version?: unknown } | null }> => {
          const resp = await fetchFn(`${versionUrl}${sep}t=${currentTs}`, {
            cache: "no-store",
            credentials: "same-origin",
            signal: controller ? controller.signal : undefined
          });
          if (!resp.ok) {
            return { resp, data: null };
          }
          const data = (await resp.json()) as { version?: unknown };
          return { resp, data };
        };

        const { resp, data } = await (fetchTimeoutMs > 0
          ? new Promise<{ resp: Response; data: { version?: unknown } | null }>((resolve, reject) => {
              timerId = setTimeoutFn(() => {
                timerId = null;
                controller?.abort();
                reject(new Error("版本檢查連線逾時"));
              }, fetchTimeoutMs);
              fetchAndParse().then(resolve, reject);
            })
          : fetchAndParse());

        if (!resp.ok) {
          return { status: "error", error: `HTTP ${resp.status}` };
        }
        const remoteVersion = typeof data?.version === "string" ? data.version.trim() : "";
        if (!remoteVersion) {
          return { status: "error", error: "Missing version field" };
        }
        if (remoteVersion === currentVersion) {
          clearResolvedUpgradeMarker();
          return { status: "up-to-date", remoteVersion };
        }
        return await applyReload(remoteVersion);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err || "Unknown error");
        return { status: "error", error: msg };
      } finally {
        if (timerId !== null) {
          clearTimeoutFn(timerId);
          timerId = null;
        }
        inFlight = null;
      }
    })();

    inFlight = task;
    return task;
  };

  const handleControllerChange = async (): Promise<AppUpdateCheckResult> => {
    if (!canCheck() || reloading) {
      return { status: "skipped" };
    }
    // Never overwrite an already-queued concrete remoteVersion with a generic SW tag
    if (pendingVersion) {
      return canReloadNow()
        ? applyReload(pendingVersion)
        : { status: "deferred", remoteVersion: pendingVersion };
    }
    const targetTag = `sw-upgrade-from:${currentVersion}`;
    return applyReload(targetTag);
  };

  const flushPendingUpdate = async (): Promise<AppUpdateCheckResult | null> => {
    if (!pendingVersion || reloading || !canReloadNow()) return null;
    return applyReload(pendingVersion);
  };

  return {
    checkForUpdate,
    handleControllerChange,
    flushPendingUpdate,
    getPendingVersion: () => pendingVersion
  };
}
