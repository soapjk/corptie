import assert from "node:assert/strict";
import test from "node:test";
import { waitForProviderAcknowledgement } from "../src/application/providerDispatchDeadline.mjs";

test("dispatch timeout expires without claiming that an in-flight send was rejected", async () => {
  await assert.rejects(
    waitForProviderAcknowledgement(new Promise(() => {}), 20),
    error => error.code === "PROVIDER_DISPATCH_TIMEOUT" && error.dispatchState === undefined && error.outcome === "unknown"
  );
});

test("dispatch timeout does not fire for a fast operation", async () => {
  assert.equal(await waitForProviderAcknowledgement(Promise.resolve("ok")), "ok");
});

test("the default receipt window accommodates a 2757 ms first Provider event", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const receipt = Promise.withResolvers();
  const result = waitForProviderAcknowledgement(receipt.promise);
  t.mock.timers.tick(2757);
  receipt.resolve("acknowledged");
  assert.equal(await result, "acknowledged");
});
