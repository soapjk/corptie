import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { buildDirectUserMessageEvidence, readCurrentDirectUserEvidence } from "../src/application/directUserMessageEvidence.mjs";
import {
  authorizeDirectUserTaskCreation,
  directUserTaskCreationRejection,
  isDirectUserMessageSource,
  resolveDirectMessageSourceCategory,
  LOCAL_MESSAGE_SOURCES,
  REMOTE_MESSAGE_SOURCES,
  DIRECT_MESSAGE_SOURCES
} from "../src/application/directUserTaskCreationAuthorization.mjs";

test("direct user message sources categorize into local and remote tiers, excluding dsh", () => {
  assert.equal(resolveDirectMessageSourceCategory("desktop"), "local");
  assert.equal(resolveDirectMessageSourceCategory("macos"), "local");
  assert.equal(resolveDirectMessageSourceCategory("local"), "local");

  assert.equal(resolveDirectMessageSourceCategory("remote-client"), "remote");
  assert.equal(resolveDirectMessageSourceCategory("imgateway"), "remote");
  assert.equal(resolveDirectMessageSourceCategory("feishu"), "remote");
  assert.equal(resolveDirectMessageSourceCategory("remote"), "remote");

  assert.equal(resolveDirectMessageSourceCategory("dsh"), null);
  assert.equal(resolveDirectMessageSourceCategory("unknown"), null);
  assert.equal(resolveDirectMessageSourceCategory(""), null);
  assert.equal(resolveDirectMessageSourceCategory(null), null);

  assert.equal(isDirectUserMessageSource("desktop"), true);
  assert.equal(isDirectUserMessageSource("macos"), true);
  assert.equal(isDirectUserMessageSource("local"), true);
  assert.equal(isDirectUserMessageSource("remote-client"), true);
  assert.equal(isDirectUserMessageSource("imgateway"), true);
  assert.equal(isDirectUserMessageSource("feishu"), true);
  assert.equal(isDirectUserMessageSource("remote"), true);
  assert.equal(isDirectUserMessageSource("dsh"), false);
  assert.equal(DIRECT_MESSAGE_SOURCES.has("dsh"), false);
});

function activateTurn(store, reference, deliveryId) {
  const turnId = `turn:${deliveryId}`;
  const binding = { bindingId: "binding:one", routingVersion: 1, state: "active" };
  store.updateMessageDelivery(deliveryId, { status: "accepted", providerTurnId: turnId });
  store.upsertSessionTurn({ sessionId: reference.sessionId, ...binding,
    turnId, executionStatus: "running", startedAt: new Date().toISOString() });
  return { store, session: { id: reference.sessionId, external: { activeTurnId: turnId } },
    logical: { logicalSessionId: reference.logicalSessionId, legacySessionId: reference.sessionId,
      routingVersion: 1, activeBinding: binding } };
}

const VALID_DIRECT_SOURCES = [
  // Local clients
  "desktop",
  "macos",
  "local",
  // Remote clients
  "remote-client",
  "imgateway",
  "feishu",
  "remote"
];

for (const type of VALID_DIRECT_SOURCES) {
  test(`persisted direct user evidence reaches Task authorization: ${type}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "corptie-user-evidence-"));
    const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
    await store.initialize();
    try {
      store.createAgent({ id: "agent:one", name: "Agent", role: "independentContributor" });
      store.upsertSession({ id: "session:one", title: "Evidence", agentId: "agent:one", provider: "provider:test", status: "complete" });
      const created = store.createUserMessageDelivery({
        deliveryId: "delivery:one", messageId: "message:one", sessionId: "session:one",
        binding: { bindingId: "binding:one", routingVersion: 1, providerId: "provider:test", providerSessionId: "thread:one" },
        agentId: "agent:one", source: { type },
        text: "<p>你来创建另外两个task，分别探索第2和第3排序</p>"
      });
      const reference = { sessionId: "session:one", logicalSessionId: "logical:one" };
      const context = { source: created.task.source };
      const evidence = buildDirectUserMessageEvidence(store, reference, context);
      assert.ok(evidence);
      const attributes = Object.fromEntries([...evidence.prompt.matchAll(/(\w+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
      const authorization = activateTurn(store, reference, created.delivery.deliveryId);
      assert.equal(attributes.logical_session_id, authorization.logical.logicalSessionId);
      assert.equal(attributes.turn_id, created.delivery.deliveryId);
      assert.equal(authorizeDirectUserTaskCreation(authorization).eventId, "user-message:message:one");
      const other = { ...authorization.logical.activeBinding, bindingId: "binding:other" };
      assert.throws(() => authorizeDirectUserTaskCreation({ ...authorization,
        logical: { ...authorization.logical, activeBinding: other } }), { code: "DIRECT_USER_MESSAGE_REQUIRED" });
      store.upsertSessionTurn({ sessionId: reference.sessionId, ...authorization.logical.activeBinding,
        turnId: authorization.session.external.activeTurnId, executionStatus: "completed" });
      assert.throws(() => authorizeDirectUserTaskCreation(authorization), { code: "DIRECT_USER_MESSAGE_REQUIRED" });
      assert.equal(buildDirectUserMessageEvidence(store, { ...reference, sessionId: "session:other" }, context), null);
      assert.equal(buildDirectUserMessageEvidence(store, reference, { source: { ...context.source, deliveryId: "delivery:other" } }), null);
      for (const source of [{ type: "collaboration" }, { type: "automation" }, { type, workerSessionId: "logical:peer" }, { type, automationId: "scheduled:one" }]) {
        assert.equal(buildDirectUserMessageEvidence(store, reference, { source: { ...context.source, ...source } }), null);
      }
      const event = store.getSessionEvent(attributes.event_id);
      for (const changes of [{ producer: "assistant" }, { surface: false }, { source: { type: "collaboration" } }, { payload: { ...event.payload, deliveryId: "missing" } }]) {
        const modifiedStore = { getSessionEvent: () => ({ ...event, ...changes }), getMessageDelivery: id => store.getMessageDelivery(id) };
        assert.equal(buildDirectUserMessageEvidence(modifiedStore, reference, context), null);
      }

    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("unauthorized sources including dsh are rejected from Task creation authorization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-user-evidence-invalid-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  try {
    store.createAgent({ id: "agent:one", name: "Agent", role: "independentContributor" });
    store.upsertSession({ id: "session:one", title: "Evidence", agentId: "agent:one", provider: "provider:test", status: "complete" });

    for (const invalidType of ["dsh", "external", "bot", "unknown", ""]) {
      const created = store.createUserMessageDelivery({
        deliveryId: `delivery:invalid:${invalidType || "empty"}`,
        messageId: `message:invalid:${invalidType || "empty"}`,
        sessionId: "session:one",
        binding: { bindingId: "binding:one", routingVersion: 1, providerId: "provider:test", providerSessionId: "thread:one" },
        agentId: "agent:one",
        source: { type: invalidType },
        text: "请创建一个新的 Task 来处理这个需求"
      });
      const reference = { sessionId: "session:one", logicalSessionId: "logical:one" };
      const context = { source: created.task.source };

      // buildDirectUserMessageEvidence must reject non-direct user message sources
      const evidence = buildDirectUserMessageEvidence(store, reference, context);
      assert.equal(evidence, null, `Evidence should be null for invalid source: ${invalidType}`);

      // directUserTaskCreationRejection returns DIRECT_USER_MESSAGE_REQUIRED
      const event = store.getSessionEvent(`user-message:${created.task.operationId}`);
      assert.ok(event);
      const rejection = directUserTaskCreationRejection(event);
      assert.deepEqual(rejection, {
        code: "DIRECT_USER_MESSAGE_REQUIRED",
        message: "Task creation evidence is not a direct user message."
      });

      // authorizeDirectUserTaskCreation throws DIRECT_USER_MESSAGE_REQUIRED (403)
      const authorization = activateTurn(store, reference, created.delivery.deliveryId);
      assert.throws(() => authorizeDirectUserTaskCreation(authorization), (err) => {
        assert.equal(err.code, "DIRECT_USER_MESSAGE_REQUIRED");
        assert.equal(err.statusCode, 403);
        return true;
      });
    }
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("on-demand evidence is restricted to the active binding, turn and direct message", async () => {
  const metadata = { sessionId: "s", logicalSessionId: "logical:s", providerBindingId: "b", turnId: "t" };
  const event = { eventId: "user-message:m", sessionId: "s", producer: "user", surface: true,
    type: "SessionUserMessageCreated", source: { type: "desktop" }, sequence: 3,
    payload: { deliveryId: "d", message: { id: "m" } } };
  const store = { getMessageDeliveryForProviderTurn: (s,b,t) => s === "s" && b === "b" && t === "t"
    ? { deliveryId: "d", messageId: "m" } : null, getSessionEvent: () => event };
  assert.equal((await readCurrentDirectUserEvidence(store, metadata)).user_message_event_id, event.eventId);
  assert.equal(await readCurrentDirectUserEvidence(store, { ...metadata, turnId: "old" }), null);
  event.source = { type: "collaboration" };
  assert.equal(await readCurrentDirectUserEvidence(store, metadata), null);
});
