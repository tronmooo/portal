// A gateway timeout right after a deploy ended Live E2E before it tested
// anything ("[gate-lock] read failed: 504", 03bdcfd9, 2026-11-29). The lock
// read/write is safe to repeat: a transient 502/503/504 is tried again; any
// other failure still fails at once.
import { describe, it, expect, vi } from "vitest";
import { preferenceLockIo, LOCK_IO_RETRY_MS } from "./smoke/fixture/gate-lock";

describe("lock I/O over the preferences API", () => {
  it("retries a transient 504, then reads the lock", async () => {
    vi.useFakeTimers();
    const answers = [{ ok: false, status: 504, data: null }, { ok: true, status: 200, data: { value: "held" } }];
    const call = vi.fn(async () => answers.shift()!);
    const p = preferenceLockIo(call as any).read();
    await vi.advanceTimersByTimeAsync(LOCK_IO_RETRY_MS[0]);
    await expect(p).resolves.toBe("held");
    expect(call).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
  it("a refusal that is not transient fails at once", async () => {
    const call = vi.fn(async () => ({ ok: false, status: 401, data: { error: "no" } }));
    await expect(preferenceLockIo(call as any).read()).rejects.toThrow(/401/);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
