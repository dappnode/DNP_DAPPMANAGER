import "mocha";
import { expect } from "chai";
import { ComposeBusyError, withComposeLock } from "../../src/composeLock.js";

const composePath = "/dnp_repo/geth.dnp.dappnode.eth/docker-compose.yml";

/** Operation that stays in progress until `finish` or `fail` are called */
function pendingOperation(): { fn: () => Promise<void>; finish: () => void; fail: (e: Error) => void } {
  let finish = (): void => {};
  let fail = (_e: Error): void => {};
  const promise = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { fn: () => promise, finish, fail };
}

async function getError(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "",
    (e) => e.message
  );
}

describe("withComposeLock", () => {
  it("Runs the operations of a compose file one by one, in order", async () => {
    const events: string[] = [];
    let running = 0;
    const operation = (id: number) => async (): Promise<number> => {
      expect(++running).to.equal(1, "another operation is running");
      events.push(`start ${id}`);
      await new Promise((r) => setTimeout(r, 5));
      events.push(`end ${id}`);
      running--;
      return id;
    };

    const results = await Promise.all([1, 2, 3, 4].map((id) => withComposeLock(composePath, operation(id))));

    expect(results).to.deep.equal([1, 2, 3, 4]);
    expect(events).to.deep.equal([1, 2, 3, 4].flatMap((id) => [`start ${id}`, `end ${id}`]));
  });

  it("Does not wait for the operations of another compose file", async () => {
    const pending = pendingOperation();
    const first = withComposeLock(composePath, pending.fn);

    expect(await withComposeLock("/other/docker-compose.yml", async () => "done")).to.equal("done");

    pending.finish();
    await first;
  });

  it("Runs the next operation if the one in progress fails, and each caller gets its own error", async () => {
    const pending = pendingOperation();
    const first = getError(withComposeLock(composePath, pending.fn));
    const second = withComposeLock(composePath, async () => "done");

    pending.fail(Error("first failed"));

    expect(await first).to.equal("first failed");
    expect(await second).to.equal("done");
  });

  it("Stops waiting after the time limit and leaves the lock to the operation in progress", async () => {
    const pending = pendingOperation();
    const first = withComposeLock(composePath, pending.fn);

    let hasRun = false;
    const run = async (): Promise<void> => {
      hasRun = true;
    };
    expect(await getError(withComposeLock(composePath, run, { maxWaitMs: 10 }))).to.include("still in progress");
    expect(hasRun).to.equal(false);

    // Still taken by the first operation
    expect(await getError(withComposeLock(composePath, run, { waitIfBusy: false }))).to.include("is in progress");
    const busyError = await withComposeLock(composePath, run, { waitIfBusy: false }).catch((e) => e);
    expect(busyError).to.be.instanceOf(ComposeBusyError);
    expect(hasRun).to.equal(false);

    pending.finish();
    await first;
    await withComposeLock(composePath, run, { waitIfBusy: false });
    expect(hasRun).to.equal(true);
  });

  it("Counts the time limit from the first wait, not from the last operation", async () => {
    const operation = (): Promise<void> => new Promise((r) => setTimeout(r, 100));
    const others = [1, 2, 3, 4].map(() => withComposeLock(composePath, operation));

    const start = Date.now();
    expect(await getError(withComposeLock(composePath, operation, { maxWaitMs: 150 }))).to.include("still in progress");
    expect(Date.now() - start).to.be.lessThan(350);

    await Promise.all(others);
  });
});
