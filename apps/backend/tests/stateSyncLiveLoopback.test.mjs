import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { handleStateSyncHttpRequest } from "../src/application/stateSyncHttpApi.mjs";
import { createStateSyncPublisher } from "../src/application/stateSyncPublisher.mjs";

test("two independent loopback clients receive terminal before blocked catch-up finishes", { timeout: 5000 }, async t => {
  const gate = Promise.withResolvers();
  const publisher = createStateSyncPublisher({ invalidateDevices() {} });
  const server = createServer((request, response) => {
    handleStateSyncHttpRequest({
      request, response, url: new URL(request.url, "http://127.0.0.1"),
      stateSyncService: { changesAfter: () => gate.promise },
      ...publisher
    });
  });
  t.after(() => { gate.resolve({ revision: 2, baseRevision: 1 }); server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const connect = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/state/events?after=1`);
    assert.equal(response.status, 200);
    return response.body.getReader();
  };
  const readers = await Promise.all([connect(), connect()]);
  const route = { sessionId: "session", bindingId: "binding", routingVersion: 1 };
  publisher.publishLiveTerminal(route, { ...route, turnId: "A", type: "turn.completed" });
  const frames = await Promise.all(readers.map(async reader => new TextDecoder().decode((await reader.read()).value)));
  assert.ok(frames.every(frame => frame.startsWith("event: session-terminal\n")));
  const payloads = frames.map(frame => JSON.parse(frame.split("\n")[1].slice(6)));
  assert.notEqual(payloads[0].subscriptionId, payloads[1].subscriptionId);
  assert.ok(payloads.every(frame => frame.turnId === "A" && frame.status === "completed"));
  gate.resolve({ revision: 2, baseRevision: 1 });
  await Promise.all(readers.map(reader => reader.cancel()));
});
