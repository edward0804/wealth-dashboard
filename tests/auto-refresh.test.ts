import { describe, expect, it, vi } from "vitest";
import {
  bindBrowserAutoRefresh,
  createAutoRefreshController,
  formatShortSyncTime,
  type AutoRefreshReason,
  type AutoRefreshResult
} from "../src/services/auto-refresh";

describe("auto-refresh lifecycle controller", () => {
  it("runs startup sync immediately and throttles rapid resume/focus triggers within cooldown", async () => {
    let nowMs = 1_000_000;
    const calls: AutoRefreshReason[] = [];
    const ctrl = createAutoRefreshController({
      minResumeIntervalMs: 15_000,
      now: () => nowMs,
      canSync: () => true,
      runSync: async (reason) => {
        calls.push(reason);
        return { ok: true };
      }
    });

    await ctrl.trigger("startup");
    expect(calls).toEqual(["startup"]);

    // 5 seconds later: resume and focus should skip within 15s cooldown
    nowMs += 5_000;
    expect(await ctrl.trigger("resume")).toBeNull();
    expect(await ctrl.trigger("focus")).toBeNull();
    expect(calls).toEqual(["startup"]);

    // 15 seconds after startup: resume triggers fresh sync
    nowMs += 10_000;
    await ctrl.trigger("resume");
    expect(calls).toEqual(["startup", "resume"]);
  });

  it("deduplicates concurrent visibilitychange + focus events into a single in-flight request", async () => {
    let resolveSync!: (res: AutoRefreshResult) => void;
    const runSync = vi.fn(
      () =>
        new Promise<AutoRefreshResult>((resolve) => {
          resolveSync = resolve;
        })
    );

    const ctrl = createAutoRefreshController({
      canSync: () => true,
      runSync
    });

    const p1 = ctrl.trigger("resume");
    const p2 = ctrl.trigger("focus");
    const p3 = ctrl.trigger("pageshow");
    expect(ctrl.isSyncing()).toBe(true);
    expect(runSync).toHaveBeenCalledTimes(1);

    resolveSync({ ok: true });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1?.ok).toBe(true);
    expect(r2?.ok).toBe(true);
    expect(r3?.ok).toBe(true);
    expect(ctrl.isSyncing()).toBe(false);
  });

  it("retries once automatically on transient wake-up failure and stops on fatal auth error", async () => {
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    let attempt = 0;
    const ctrl = createAutoRefreshController({
      retryDelayMs: 2_500,
      maxAutoRetries: 1,
      canSync: () => true,
      setTimeoutFn: (fn, ms) => {
        scheduled.push({ fn, ms });
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      runSync: async () => {
        attempt += 1;
        if (attempt === 1) return { ok: false, fatal: false, error: "Load failed" };
        return { ok: true };
      }
    });

    const first = await ctrl.trigger("startup");
    expect(first?.ok).toBe(false);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(2_500);

    // Fire the scheduled retry
    scheduled[0].fn();
    await Promise.resolve();
    await Promise.resolve();
    expect(attempt).toBe(2);
    expect(ctrl.getLastSuccessAt()).not.toBeNull();

    // Fatal auth error must NOT schedule retry
    const fatalScheduled: number[] = [];
    const fatalCtrl = createAutoRefreshController({
      retryDelayMs: 2_500,
      canSync: () => true,
      setTimeoutFn: (_fn, ms) => {
        fatalScheduled.push(ms);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      runSync: async () => ({ ok: false, fatal: true, error: "Unauthorized" })
    });
    await fatalCtrl.trigger("startup");
    expect(fatalScheduled).toHaveLength(0);
  });

  it("defers online recovery until page becomes visible and supports foreground periodic refresh", async () => {
    let nowMs = 100_000;
    let visible = false;
    let online = true;
    const calls: AutoRefreshReason[] = [];

    const ctrl = createAutoRefreshController({
      minResumeIntervalMs: 15_000,
      periodicIntervalMs: 300_000,
      now: () => nowMs,
      canSync: () => true,
      isVisible: () => visible,
      isOnline: () => online,
      runSync: async (reason) => {
        calls.push(reason);
        return { ok: true };
      }
    });

    // Startup succeeded while visible
    visible = true;
    await ctrl.trigger("startup");
    expect(calls).toEqual(["startup"]);

    // Backgrounded: interval must NOT fire
    visible = false;
    nowMs += 400_000;
    expect(await ctrl.trigger("interval")).toBeNull();

    // Reconnected while hidden -> queues pendingOnVisible
    nowMs += 1_000;
    expect(await ctrl.trigger("online")).toBeNull();

    // Even if we markSynced right before, once visible resumes after online event it syncs
    visible = true;
    await ctrl.trigger("resume");
    expect(calls).toEqual(["startup", "resume"]);

    // Periodic refresh runs when visible + elapsed >= 5 min
    nowMs += 300_000;
    await ctrl.trigger("interval");
    expect(calls).toEqual(["startup", "resume", "interval"]);

    // Offline skips periodic refresh
    online = false;
    nowMs += 300_000;
    expect(await ctrl.trigger("interval")).toBeNull();
  });

  it("always allows manual sync regardless of cooldown and respects markSynced()", async () => {
    let nowMs = 50_000;
    const calls: AutoRefreshReason[] = [];
    const ctrl = createAutoRefreshController({
      minResumeIntervalMs: 15_000,
      now: () => nowMs,
      canSync: () => true,
      runSync: async (reason) => {
        calls.push(reason);
        return { ok: true };
      }
    });

    // Simulate a recent trade write marking data fresh
    ctrl.markSynced(nowMs);
    nowMs += 3_000;
    expect(await ctrl.trigger("focus")).toBeNull();

    // Manual button click bypasses cooldown
    await ctrl.trigger("manual");
    expect(calls).toEqual(["manual"]);
  });

  it("formats Apps Script and ISO timestamps into concise mobile-friendly MM/DD HH:mm strings", () => {
    expect(formatShortSyncTime("2026-11-26 23:42:15")).toBe("11/26 23:42");
    expect(formatShortSyncTime("")).toBe("剛剛");

    const utcStr = "2026-11-26T01:05:33Z";
    const localDate = new Date(utcStr);
    const expectedLocal = `${String(localDate.getMonth() + 1).padStart(2, "0")}/${String(localDate.getDate()).padStart(2, "0")} ${String(localDate.getHours()).padStart(2, "0")}:${String(localDate.getMinutes()).padStart(2, "0")}`;
    expect(formatShortSyncTime(utcStr)).toBe(expectedLocal);

    const offsetStr = "2026-11-26T09:05:33+08:00";
    const offsetDate = new Date(offsetStr);
    const expectedOffsetLocal = `${String(offsetDate.getMonth() + 1).padStart(2, "0")}/${String(offsetDate.getDate()).padStart(2, "0")} ${String(offsetDate.getHours()).padStart(2, "0")}:${String(offsetDate.getMinutes()).padStart(2, "0")}`;
    expect(formatShortSyncTime(offsetStr)).toBe(expectedOffsetLocal);
  });

  it("discards stale in-flight sync results when reset() or markSynced() advances generation", async () => {
    let nowMs = 100_000;
    let resolveFirst!: (res: AutoRefreshResult) => void;
    let callCount = 0;
    const scheduledRetries: number[] = [];

    const ctrl = createAutoRefreshController({
      now: () => nowMs,
      canSync: () => true,
      retryDelayMs: 2_500,
      setTimeoutFn: (_fn, ms) => {
        scheduledRetries.push(ms);
        return scheduledRetries.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      runSync: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<AutoRefreshResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({ ok: true });
      }
    });

    const gen0 = ctrl.getGeneration();
    const firstPromise = ctrl.trigger("interval");
    expect(ctrl.isSyncing()).toBe(true);

    // User submits a trade write mid-flight -> markSynced advances generation & records write time
    nowMs = 101_000;
    ctrl.markSynced(101_000);
    expect(ctrl.getGeneration()).toBeGreaterThan(gen0);
    expect(ctrl.getLastSuccessAt()).toBe(101_000);

    // Stale sync finishes later at nowMs = 105_000 -> MUST NOT overwrite lastSuccessAt or schedule retry
    nowMs = 105_000;
    resolveFirst({ ok: true });
    const staleResult = await firstPromise;
    expect(staleResult?.ok).toBe(false);
    expect(ctrl.getLastSuccessAt()).toBe(101_000);
    expect(scheduledRetries).toHaveLength(0);

    // Now test reset() mid-flight on a failing stale sync -> must NOT schedule retry or keep lastSuccessAt
    let resolveFail!: (res: AutoRefreshResult) => void;
    const ctrl2 = createAutoRefreshController({
      now: () => nowMs,
      canSync: () => true,
      retryDelayMs: 2_500,
      setTimeoutFn: (_fn, ms) => {
        scheduledRetries.push(ms);
        return scheduledRetries.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
      runSync: () =>
        new Promise<AutoRefreshResult>((resolve) => {
          resolveFail = resolve;
        })
    });
    const pFail = ctrl2.trigger("startup");
    ctrl2.reset();
    expect(ctrl2.isSyncing()).toBe(false);
    resolveFail({ ok: false, error: "old workbook error" });
    await pFail;
    expect(ctrl2.getLastSuccessAt()).toBeNull();
    expect(scheduledRetries).toHaveLength(0);
  });

  it("clears invalidated inFlight in markSynced() so an immediate manual trigger launches a fresh sync", async () => {
    let nowMs = 200_000;
    let resolveFirst!: (res: AutoRefreshResult) => void;
    let resolveSecond!: (res: AutoRefreshResult) => void;
    const reasons: AutoRefreshReason[] = [];

    const ctrl = createAutoRefreshController({
      now: () => nowMs,
      canSync: () => true,
      runSync: (reason) => {
        reasons.push(reason);
        if (reasons.length === 1) {
          return new Promise<AutoRefreshResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return new Promise<AutoRefreshResult>((resolve) => {
          resolveSecond = resolve;
        });
      }
    });

    // 1. Slow background sync starts
    const p1 = ctrl.trigger("interval");
    expect(ctrl.isSyncing()).toBe(true);
    expect(reasons).toEqual(["interval"]);

    // 2. Write or pairing succeeds mid-flight and calls markSynced()
    nowMs = 201_000;
    ctrl.markSynced(201_000);
    expect(ctrl.isSyncing()).toBe(false);
    expect(ctrl.getLastSuccessAt()).toBe(201_000);

    // 3. User immediately hits manual refresh while p1 is STILL pending
    const p2 = ctrl.trigger("manual");
    expect(p2).not.toBe(p1);
    expect(reasons).toEqual(["interval", "manual"]);
    expect(ctrl.isSyncing()).toBe(true);

    // 4. Stale p1 finally settles -> discarded, and MUST NOT clear p2's inFlight
    nowMs = 203_000;
    resolveFirst({ ok: true });
    const res1 = await p1;
    expect(res1).toEqual({ ok: false, error: "stale_sync_discarded" });
    expect(ctrl.isSyncing()).toBe(true);
    expect(ctrl.getLastSuccessAt()).toBe(201_000);

    // 5. Fresh p2 succeeds and updates lastSuccessAt cleanly
    nowMs = 205_000;
    resolveSecond({ ok: true });
    const res2 = await p2;
    expect(res2).toEqual({ ok: true });
    expect(ctrl.isSyncing()).toBe(false);
    expect(ctrl.getLastSuccessAt()).toBe(205_000);
  });

  it("binds visibilitychange, persisted pageshow, focus, online, and interval listeners cleanly", async () => {
    const docListeners = new Map<string, Set<(ev: unknown) => void>>();
    const winListeners = new Map<string, Set<(ev: unknown) => void>>();
    const timerRef: { cb: (() => void) | null } = { cb: null };
    let clearedIntervalId: unknown = null;

    const fakeDoc = {
      visibilityState: "visible",
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      }
    };
    const fakeWin = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        winListeners.get(type)?.delete(fn);
      },
      setInterval: (fn: () => void) => {
        timerRef.cb = fn;
        return 42;
      },
      clearInterval: (id: unknown) => {
        clearedIntervalId = id;
      }
    };

    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("window", fakeWin);

    try {
      let nowMs = 1_000;
      const calls: AutoRefreshReason[] = [];
      let fgHooks = 0;
      const ctrl = createAutoRefreshController({
        minResumeIntervalMs: 15_000,
        periodicIntervalMs: 300_000,
        now: () => nowMs,
        canSync: () => true,
        isVisible: () => fakeDoc.visibilityState === "visible",
        runSync: async (reason) => {
          calls.push(reason);
          return { ok: true };
        }
      });

      const binding = bindBrowserAutoRefresh(ctrl, {
        periodicIntervalMs: 300_000,
        onForeground: () => {
          fgHooks += 1;
        }
      });

      // Cold start
      await ctrl.trigger("startup");

      // Non-persisted pageshow must NOT trigger
      nowMs += 20_000;
      winListeners.get("pageshow")?.forEach((fn) => fn({ persisted: false }));
      await Promise.resolve();
      expect(calls).toEqual(["startup"]);

      // Persisted pageshow (bfcache restore) DOES trigger + runs onForeground hook
      winListeners.get("pageshow")?.forEach((fn) => fn({ persisted: true }));
      await Promise.resolve();
      expect(calls).toEqual(["startup", "pageshow"]);
      expect(fgHooks).toBe(1);

      // visibilitychange to visible after cooldown triggers resume + onForeground hook
      nowMs += 20_000;
      docListeners.get("visibilitychange")?.forEach((fn) => fn({}));
      await Promise.resolve();
      expect(calls).toEqual(["startup", "pageshow", "resume"]);
      expect(fgHooks).toBe(2);

      // focus after cooldown triggers focus sync
      nowMs += 20_000;
      winListeners.get("focus")?.forEach((fn) => fn({}));
      await Promise.resolve();
      expect(calls).toEqual(["startup", "pageshow", "resume", "focus"]);

      // Periodic interval triggers after 5 min
      nowMs += 300_000;
      timerRef.cb?.();
      await Promise.resolve();
      expect(calls).toEqual(["startup", "pageshow", "resume", "focus", "interval"]);

      binding.dispose();
      expect(clearedIntervalId).toBe(42);
      expect(docListeners.get("visibilitychange")?.size).toBe(0);
      expect(winListeners.get("pageshow")?.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
