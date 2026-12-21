import { strict as assert } from "node:assert";
import { eventBus } from "../../src/eventBus.js";

describe("eventBus", () => {
  it("logs a rejection without a reason and still calls the next listener", async () => {
    const original = console.error;
    const errors: unknown[][] = [];
    let called = false;
    try {
      console.error = (...args) => errors.push(args);
      eventBus.requestPackages.on(() => Promise.reject());
      eventBus.requestPackages.on(() => {
        called = true;
      });
      eventBus.requestPackages.emit();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(called, true);
      assert.deepEqual(errors, [["Error on event 'requestPackages'", undefined]]);
    } finally {
      console.error = original;
    }
  });
});
