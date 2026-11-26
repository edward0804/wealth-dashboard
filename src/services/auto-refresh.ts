export type AutoRefreshReason =
  | "startup"
  | "resume"
  | "pageshow"
  | "focus"
  | "online"
  | "interval"
  | "retry"
  | "manual";

export interface AutoRefreshResult {
  ok: boolean;
  /** True for non-retryable auth/config failures (e.g. invalid pairing token). */
  fatal?: boolean;
  error?: string;
}

export interface AutoRefreshOptions {
  /** Minimum elapsed ms since last successful sync before resume/focus triggers a refresh. Default: 15_000 (15s). */
  minResumeIntervalMs?: number;
  /** Foreground periodic refresh interval in ms. Default: 300_000 (5 min). Set 0 to disable. */
  periodicIntervalMs?: number;
  /** Delay before one automatic retry after a transient wake-up failure. Default: 2_500 (2.5s). */
  retryDelayMs?: number;
  /** Maximum automatic retries per failure streak before waiting for next resume/online/manual event. Default: 1. */
  maxAutoRetries?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
  /** Whether the app currently has a live sync target (false in Demo Mode or unpaired PWA). */
  canSync: () => boolean;
  /** Whether the page/app is currently visible in foreground. */
  isVisible?: () => boolean;
  /** Whether network connectivity is available. */
  isOnline?: () => boolean;
  /** Executes the actual portfolio fetch & state update. */
  runSync: (reason: AutoRefreshReason) => Promise<AutoRefreshResult>;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface AutoRefreshController {
  trigger: (reason: AutoRefreshReason) => Promise<AutoRefreshResult | null>;
  markSynced: (timestampMs?: number) => void;
  reset: () => void;
  dispose: () => void;
  isSyncing: () => boolean;
  getLastSuccessAt: () => number | null;
  getGeneration: () => number;
}

export interface BrowserAutoRefreshBinding {
  dispose: () => void;
}

export interface BindBrowserAutoRefreshOptions {
  /** Optional hook invoked when returning to foreground (e.g. Service Worker update check). */
  onForeground?: () => void;
  /** Foreground periodic refresh interval in ms. Default: 300_000 (5 min). */
  periodicIntervalMs?: number;
}

export function formatShortSyncTime(raw: unknown): string {
  const s = String(raw || "").trim();
  if (!s) return "剛剛";
  // Convert ISO timestamps carrying explicit 'Z' or numeric UTC offset into local MM/DD HH:mm
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      const mo = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      const hr = String(d.getHours()).padStart(2, "0");
      const mi = String(d.getMinutes()).padStart(2, "0");
      return `${mo}/${day} ${hr}:${mi}`;
    }
  }
  const m = s.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (m) {
    return `${m[2]}/${m[3]} ${m[4]}:${m[5]}`;
  }
  return s.length > 16 ? s.slice(0, 16) : s;
}

export function createAutoRefreshController(opts: AutoRefreshOptions): AutoRefreshController {
  const minResumeIntervalMs = opts.minResumeIntervalMs ?? 15_000;
  const periodicIntervalMs = opts.periodicIntervalMs ?? 300_000;
  const retryDelayMs = opts.retryDelayMs ?? 2_500;
  const maxAutoRetries = opts.maxAutoRetries ?? 1;
  const now = opts.now ?? (() => Date.now());
  const isVisible = opts.isVisible ?? (() => true);
  const isOnline = opts.isOnline ?? (() => true);
  const setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn = opts.clearTimeoutFn ?? ((id) => clearTimeout(id));

  let inFlight: Promise<AutoRefreshResult> | null = null;
  let lastSuccessAt: number | null = null;
  let lastFailed = false;
  let consecutiveAutoRetries = 0;
  let pendingOnVisible = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let generation = 0;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer);
      retryTimer = null;
    }
  };

  const markSynced = (timestampMs?: number) => {
    generation += 1;
    inFlight = null;
    clearRetryTimer();
    lastSuccessAt = timestampMs ?? now();
    lastFailed = false;
    consecutiveAutoRetries = 0;
    pendingOnVisible = false;
  };

  const reset = () => {
    generation += 1;
    inFlight = null;
    clearRetryTimer();
    lastSuccessAt = null;
    lastFailed = false;
    consecutiveAutoRetries = 0;
    pendingOnVisible = false;
  };

  const dispose = () => {
    generation += 1;
    disposed = true;
    inFlight = null;
    clearRetryTimer();
  };

  const scheduleRetryIfEligible = (reason: AutoRefreshReason, fatal: boolean, runGen: number) => {
    if (
      disposed ||
      runGen !== generation ||
      reason === "manual" ||
      fatal ||
      retryDelayMs <= 0 ||
      consecutiveAutoRetries >= maxAutoRetries ||
      !isVisible() ||
      !isOnline()
    ) {
      return;
    }
    consecutiveAutoRetries += 1;
    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      if (!disposed && runGen === generation) {
        void trigger("retry");
      }
    }, retryDelayMs);
  };

  const shouldRun = (reason: AutoRefreshReason): boolean => {
    if (disposed) return false;
    if (reason === "manual") return true;
    if (!opts.canSync()) return false;

    const elapsed = lastSuccessAt === null ? Infinity : Math.max(0, now() - lastSuccessAt);

    if (reason === "startup") {
      return true;
    }

    if (reason === "retry") {
      return isVisible() && isOnline();
    }

    if (reason === "online") {
      if (!isVisible()) {
        pendingOnVisible = true;
        return false;
      }
      return lastFailed || lastSuccessAt === null || elapsed >= minResumeIntervalMs;
    }

    if (reason === "resume" || reason === "pageshow" || reason === "focus") {
      if (!isVisible()) return false;
      if (pendingOnVisible) {
        pendingOnVisible = false;
        return true;
      }
      return lastFailed || lastSuccessAt === null || elapsed >= minResumeIntervalMs;
    }

    if (reason === "interval") {
      if (periodicIntervalMs <= 0) return false;
      if (!isVisible() || !isOnline()) return false;
      return lastFailed || lastSuccessAt === null || elapsed >= periodicIntervalMs;
    }

    return false;
  };

  const trigger = async (reason: AutoRefreshReason): Promise<AutoRefreshResult | null> => {
    if (inFlight) {
      return inFlight;
    }
    if (!shouldRun(reason)) {
      return null;
    }

    clearRetryTimer();
    if (reason !== "retry") {
      consecutiveAutoRetries = 0;
    }

    const runGen = generation;
    let task: Promise<AutoRefreshResult> | null = null;
    task = (async (): Promise<AutoRefreshResult> => {
      try {
        const res = await opts.runSync(reason);
        if (disposed || runGen !== generation) {
          return { ok: false, error: "stale_sync_discarded" };
        }
        if (res && res.ok) {
          markSynced();
          return res;
        }
        const failRes: AutoRefreshResult = {
          ok: false,
          fatal: Boolean(res?.fatal),
          error: res?.error
        };
        lastFailed = true;
        scheduleRetryIfEligible(reason, Boolean(failRes.fatal), runGen);
        return failRes;
      } catch (err) {
        if (disposed || runGen !== generation) {
          return { ok: false, error: "stale_sync_discarded" };
        }
        const msg = err instanceof Error ? err.message : String(err || "Unknown sync error");
        lastFailed = true;
        scheduleRetryIfEligible(reason, false, runGen);
        return { ok: false, error: msg };
      } finally {
        if (inFlight === task) {
          inFlight = null;
        }
      }
    })();

    inFlight = task;
    return task;
  };

  return {
    trigger,
    markSynced,
    reset,
    dispose,
    isSyncing: () => inFlight !== null,
    getLastSuccessAt: () => lastSuccessAt,
    getGeneration: () => generation
  };
}

export function bindBrowserAutoRefresh(
  controller: AutoRefreshController,
  opts: BindBrowserAutoRefreshOptions = {}
): BrowserAutoRefreshBinding {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { dispose: () => {} };
  }

  const periodicIntervalMs = opts.periodicIntervalMs ?? 300_000;

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      opts.onForeground?.();
      void controller.trigger("resume");
    }
  };

  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      opts.onForeground?.();
      void controller.trigger("pageshow");
    }
  };

  const onFocus = () => {
    if (document.visibilityState === "visible") {
      void controller.trigger("focus");
    }
  };

  const onOnline = () => {
    void controller.trigger("online");
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("focus", onFocus);
  window.addEventListener("online", onOnline);

  const intervalId =
    periodicIntervalMs > 0
      ? window.setInterval(() => {
          void controller.trigger("interval");
        }, periodicIntervalMs)
      : null;

  return {
    dispose: () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
      controller.dispose();
    }
  };
}
