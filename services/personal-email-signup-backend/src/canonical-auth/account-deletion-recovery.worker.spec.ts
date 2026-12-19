import { AccountDeletionRecoveryWorker } from "./account-deletion-recovery.worker";

describe("AccountDeletionRecoveryWorker", () => {
  it("does not query deletion operations while deletion is disabled", async () => {
    const deletion = { recoverPendingDeletions: jest.fn() };
    const config = { get: jest.fn().mockReturnValue(false) };
    const worker = new AccountDeletionRecoveryWorker(
      deletion as never,
      config as never,
    );
    await worker.recoverOnce();
    expect(deletion.recoverPendingDeletions).not.toHaveBeenCalled();
  });

  it("coalesces concurrent local polls and delegates to bounded SOC recovery", async () => {
    let release!: () => void;
    const deletion = {
      recoverPendingDeletions: jest.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      ),
    };
    const config = { get: jest.fn().mockReturnValue(true) };
    const worker = new AccountDeletionRecoveryWorker(
      deletion as never,
      config as never,
    );
    const first = worker.recoverOnce();
    await Promise.resolve();
    const overlapping = worker.recoverOnce();
    release();
    await Promise.all([first, overlapping]);
    expect(deletion.recoverPendingDeletions).toHaveBeenCalledTimes(1);
    expect(deletion.recoverPendingDeletions).toHaveBeenCalledWith(25);
  });

  it("drains the in-flight batch on shutdown and accepts no more polls", async () => {
    let release!: () => void;
    const recoverPendingDeletions = jest.fn(
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
    );
    const worker = new AccountDeletionRecoveryWorker(
      { recoverPendingDeletions } as never,
      { get: () => true } as never,
    );
    const batch = worker.recoverOnce();
    let closed = false;
    const shutdown = worker.onModuleDestroy().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    await Promise.all([batch, shutdown]);
    await worker.recoverOnce();
    expect(closed).toBe(true);
    expect(recoverPendingDeletions).toHaveBeenCalledTimes(1);
  });
});
