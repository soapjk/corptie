import assert from "node:assert/strict";
import test from "node:test";
import { AsyncSessionChannelService } from "../src/application/asyncCoordinationServices.mjs";
import { createCollaborationConfirmationCommands } from "../src/collaboration/collaborationConfirmationCommands.mjs";

for (const failed of [false, true]) {
  test(`a reply stays on the visible card when creation ${failed ? "fails" : "commits"}`, async () => {
    const older = { requestId: "A", requestingSessionId: "logical", createdAt: "1", status: "pending" };
    const newer = { ...older, requestId: "B", createdAt: "2" };
    const creation = Promise.withResolvers();
    const displayed = Promise.withResolvers();
    const calls = [];
    const store = {
      query(method, args) {
        calls.push([method, args]);
        if (method.endsWith("ListPendingRequestRoutes")) return [older];
        if (method.endsWith("PreviewChannelRequest")) return {
          sessionId: "physical", requestingSessionId: "logical", createdAt: "2", item: {}
        };
        assert.equal(args[0], "B");
        return newer;
      },
      command(method, args) {
        calls.push([method, args]);
        if (method.endsWith("RequestChannel")) return creation.promise;
        assert.equal(args[0], "B");
        return { ...newer, status: "rejected" };
      }
    };
    const service = new AsyncSessionChannelService({ store, publishSessionItem: () => displayed.resolve() });
    await service.initializePendingRequests();
    const opening = service.requestChannel({ requestId: "B", requestingSessionId: "logical", idempotencyKey: "B" });
    opening.catch(() => {});
    await displayed.promise;
    const requestId = service.pendingRequestForSession("logical").requestId;
    assert.equal(requestId, "B");
    assert.equal(service.hasPendingRequestRoute("B"), true);
    const { resolveSessionChannelRequest } = createCollaborationConfirmationCommands({
      sessionChannelService: service, emitEvent() {}
    });
    const beforeReply = calls.length;
    const reply = resolveSessionChannelRequest(requestId, false);
    assert.equal(calls.length, beforeReply);
    if (failed) {
      creation.reject(new Error("creation failed"));
      await assert.rejects(reply, /creation failed/);
      assert.equal(calls.length, beforeReply);
    } else {
      creation.resolve(newer);
      assert.equal((await reply).status, "rejected");
    }
    await opening.catch(() => {});
    assert.equal(service.pendingRequestForSession("logical").requestId, "A");
  });
}

test("direct sends use one database command with no preview read and no pending route", async () => {
  let commands = 0;
  const service = new AsyncSessionChannelService({ store: {
    query() { assert.fail("unexpected preview query"); },
    command(method) {
      assert.equal(method, "sessionChannelRequestChannel");
      commands++;
      return { requestId: "resolved", status: "sent" };
    }
  }, publishSessionItem() { assert.fail("unexpected confirmation card"); } });
  await service.requestChannel({ requestingSessionId: "a", recipientSessionId: "b", idempotencyKey: "direct" });
  assert.equal(commands, 1);
  assert.equal(service.pendingRequestForSession("a"), null);
});
