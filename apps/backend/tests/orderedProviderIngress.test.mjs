import test from "node:test";
import assert from "node:assert/strict";
import { OrderedProviderIngress } from "../src/application/orderedProviderIngress.mjs";

test("physical Session events retain order across asynchronous binding reads and capture input at admission", async () => {
  const ingress = new OrderedProviderIngress();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const first = ingress.run("binding:a", { value: 1 }, async input => {
    calls.push(input.value); await gate; calls.push("first committed");
  });
  const input = { value: 2 };
  const second = ingress.run("binding:a", input, value => calls.push(value.value));
  input.value = 999;
  await ingress.run("binding:b", { value: 3 }, value => calls.push(value.value));
  assert.deepEqual(calls, [1, 3]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(calls, [1, 3, "first committed", 2]);
  await ingress.close();
  assert.equal(ingress.pending, 0);
  assert.equal(ingress.bytes, 0);
  assert.equal(ingress.tails.size, 0);
});

test("queue overload is a definite refusal and cannot execute later with another Session event", async () => {
  const ingress = new OrderedProviderIngress({ maximumPending: 1, maximumBytes: 64 });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = ingress.run("a", {}, () => gate);
  await assert.rejects(ingress.run("b", {}, () => assert.fail("refused input executed")),
    { code: "PROVIDER_INGRESS_QUEUE_FULL", outcome: "not_submitted" });
  release(); await first;
  await assert.rejects(ingress.run("b", { text: "x".repeat(64) }, () => assert.fail("oversized input executed")),
    { code: "PROVIDER_INGRESS_QUEUE_FULL" });
  assert.equal(await ingress.run("b", {}, () => "new event"), "new event");
  await ingress.close();
  await assert.rejects(ingress.run("a", {}, () => assert.fail("closed queue executed")), { code: "PROVIDER_INGRESS_CLOSED" });
});

test("a retained terminal follows its session even after exhausting the ingress reserve", async () => {
  const ingress = new OrderedProviderIngress({ maximumPending: 1 });
  const gate = Promise.withResolvers(), order = [];
  const jobs = [ingress.run("a", {}, () => gate.promise)];
  for (let i=0; i<16; i++) jobs.push(ingress.run("a", {}, () => order.push(i), true));
  jobs.push(ingress.run("a", {}, () => assert.fail("raw frame was retained"), true, () => order.push("end")));
  assert.deepEqual(order, []);
  gate.resolve();
  await Promise.all(jobs);
  assert.deepEqual(order, [...Array.from({length:16}, (_,i) => i), "end"]);
  await ingress.close();
  assert.equal(ingress.pending,0);
  assert.equal(ingress.bytes,0);
});

test("failure remains observable and does not retain the per-Session queue", async () => {
  const ingress = new OrderedProviderIngress();
  const failure = Object.assign(new Error("write outcome unknown"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const first = ingress.run("a", {}, () => { throw failure; });
  const later = ingress.run("a", {}, () => "later independent event");
  await assert.rejects(first, error => error === failure);
  assert.equal(await later, "later independent event");
  await ingress.close();
  assert.equal(ingress.pending, 0);
  assert.equal(ingress.tails.size, 0);
});
