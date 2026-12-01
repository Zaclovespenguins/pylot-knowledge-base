export interface DebouncedTrigger {
  /** Schedule `fn` to run after the delay, restarting the delay if already scheduled. */
  trigger(): void;
  /** Drop a scheduled run (a run already in progress is not affected). */
  cancel(): void;
  /** True while a run is scheduled but has not started. */
  pending(): boolean;
}

/**
 * Debounces an async job, e.g. the early memory-pipeline run after `remember`. Failures are
 * logged, never thrown, and the timer is unref'd so it never keeps the process alive.
 */
export function createDebouncedTrigger(fn: () => Promise<unknown>, ms: number): DebouncedTrigger {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const report = (err: unknown): void => {
    console.error('[knowledge-base] debounced run failed:', err);
  };

  const run = (): void => {
    timer = undefined;
    try {
      Promise.resolve(fn()).catch(report);
    } catch (err) {
      // `fn` threw synchronously instead of returning a rejected promise.
      report(err);
    }
  };

  const cancel = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  return {
    trigger() {
      cancel();
      timer = setTimeout(run, Math.max(0, ms));
      timer.unref?.();
    },
    cancel,
    pending: () => timer !== undefined,
  };
}
