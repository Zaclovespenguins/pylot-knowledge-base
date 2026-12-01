import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDebouncedTrigger } from '../debounce.js';

describe('createDebouncedTrigger', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs once after the last of several quick triggers', async () => {
    const fn = vi.fn(async () => undefined);
    const debounced = createDebouncedTrigger(fn, 1000);

    debounced.trigger();
    await vi.advanceTimersByTimeAsync(600);
    debounced.trigger();
    await vi.advanceTimersByTimeAsync(600);
    debounced.trigger();
    expect(debounced.pending()).toBe(true);

    await vi.advanceTimersByTimeAsync(999);
    expect(fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(debounced.pending()).toBe(false);
  });

  it('can run again after a previous run fired', async () => {
    const fn = vi.fn(async () => undefined);
    const debounced = createDebouncedTrigger(fn, 100);

    debounced.trigger();
    await vi.advanceTimersByTimeAsync(100);
    debounced.trigger();
    await vi.advanceTimersByTimeAsync(100);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('cancel prevents the scheduled run', async () => {
    const fn = vi.fn(async () => undefined);
    const debounced = createDebouncedTrigger(fn, 1000);

    debounced.trigger();
    debounced.cancel();
    expect(debounced.pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fn).not.toHaveBeenCalled();
  });

  it('logs a rejected run instead of throwing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const debounced = createDebouncedTrigger(async () => {
      throw new Error('pipeline failed');
    }, 10);

    debounced.trigger();
    await vi.advanceTimersByTimeAsync(10);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[1])).toContain('pipeline failed');
  });

  it('logs a synchronous throw instead of throwing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const debounced = createDebouncedTrigger(() => {
      throw new Error('sync failure');
    }, 10);

    debounced.trigger();
    await vi.advanceTimersByTimeAsync(10);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('unrefs its timer so it never keeps the process alive', () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const debounced = createDebouncedTrigger(async () => undefined, 1000);

    debounced.trigger();
    const handle = setTimeoutSpy.mock.results[0]?.value as { hasRef(): boolean };
    expect(handle.hasRef()).toBe(false);
    debounced.cancel();
  });
});
