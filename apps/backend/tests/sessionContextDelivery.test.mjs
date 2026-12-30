import assert from "node:assert/strict";
import test from "node:test";
import { SessionContextDelivery } from "../src/application/sessionContextDelivery.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../src/agent-provider/contracts.mjs";
import { createCodexAcpProvider } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import { createClaudeAcpProvider } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { createOpenClackyProvider } from "../src/agent-provider/providers/openClackyProvider.mjs";
import { mapCodexProviderNotification, mapClaudeProviderEvent } from "../src/application/providerEventEnvelope.mjs";
import { mergeWorkerSessionContexts } from "../src/application/projectSessionContext.mjs";

const reference = { sessionId: "s", requestedSessionId: "s", logicalSessionId: "logical:s", bindingId: "b",
  providerSessionId: "thread:s", providerId: "provider", routingVersion: 1 };
const policy = { mode: "append", maxDeltaTurns: 32 };
function context({ artifact = "ARTIFACT_ONE", evidence = "CURRENT_USER_ONE", binding = "BINDING_RULE ".repeat(300) } = {}) {
  const contextSections = [
    { id: "session-binding", prompt: binding, reusable: true },
    { id: "artifact-index", prompt: artifact, reusable: true },
    { id: "evidence", prompt: evidence, reusable: false },
    { id: "memory-recall", prompt: "MEMORY_UNCHANGED", reusable: false }
  ];
  return { prompt: contextSections.filter(s => s.prompt).map(s => s.prompt).join("\n\n"), contextSections };
}

test("unchanged accepted sections are omitted while current evidence and memory still arrive", () => {
  const cache = new SessionContextDelivery();
  const first = cache.prepare(reference, context(), policy);
  assert.equal(first.context.contextDelivery.mode, "full");
  first.commit();
  const next = cache.prepare(reference, context({ evidence: "CURRENT_USER_TWO" }), policy);
  assert.doesNotMatch(next.context.prompt, /BINDING_RULE|ARTIFACT_ONE|CURRENT_USER_ONE/);
  assert.match(next.context.prompt, /CURRENT_USER_TWO/);
  assert.match(next.context.prompt, /MEMORY_UNCHANGED/);
  assert.ok(next.context.contextDelivery.savedUtf8Bytes > 3_000);
  assert.equal(next.context.contextSections, undefined);
  next.commit();
  const changed = cache.prepare(reference, context({ artifact: "ARTIFACT_TWO" }), policy);
  assert.match(changed.context.prompt, /ARTIFACT_TWO/);
  assert.match(changed.context.prompt, /supersede/);
  assert.doesNotMatch(changed.context.prompt, /BINDING_RULE|ARTIFACT_ONE/);
});

test("unacknowledged or failed sends never justify omitting context", () => {
  const cache = new SessionContextDelivery();
  const first = cache.prepare(reference, context(), policy);
  const pending = cache.prepare(reference, context(), policy);
  assert.equal(pending.context.contextDelivery.mode, "full");
  first.commit();
  pending.reject();
  assert.equal(cache.prepare(reference, context(), policy).context.contextDelivery.mode, "full");
});

test("binding changes, invalidation during dispatch, TTL and refresh cadence require a baseline", () => {
  let now = 0;
  const cache = new SessionContextDelivery({ clock: () => now, ttlMs: 50 });
  const first = cache.prepare(reference, context(), policy); first.commit();
  assert.equal(cache.prepare({ ...reference, bindingId: "new" }, context(), policy).context.contextDelivery.mode, "full");
  const inflight = cache.prepare(reference, context(), policy);
  cache.invalidate("logical:s"); inflight.commit();
  const reset = cache.prepare(reference, context(), { ...policy, maxDeltaTurns: 2 }); reset.commit();
  const delta = cache.prepare(reference, context(), { ...policy, maxDeltaTurns: 2 }); delta.commit();
  assert.equal(cache.prepare(reference, context(), { ...policy, maxDeltaTurns: 2 }).context.contextDelivery.mode, "full");
  now = 60;
  assert.equal(cache.prepare(reference, context(), policy).context.contextDelivery.mode, "full");
});

test("removals are explicit and receipt storage stays bounded", () => {
  const cache = new SessionContextDelivery({ maxSessions: 1, maxBytes: 20_000 });
  const first = cache.prepare(reference, context(), policy); first.commit();
  const removed = cache.prepare(reference, context({ artifact: "" }), policy);
  assert.match(removed.context.prompt, /corptie_context_removed section="artifact-index"/);
  removed.commit();
  const other = cache.prepare({ ...reference, sessionId: "other", logicalSessionId: "other" }, context(), policy);
  other.commit();
  assert.equal(cache.entries.size, 1);
  assert.ok(cache.bytes <= 20_000);
  assert.equal(cache.prepare(reference, context(), policy).context.contextDelivery.mode, "full");
});

for (const kind of ["codex", "claude", "openclacky"]) {
  test(`${kind}: the shared send boundary applies reuse through the real adapter contract`, async () => {
    const captured = [];
    let reject = false;
    const send = async (_reference, _message, options) => {
      if (reject) throw new Error("Provider rejected context");
      captured.push(options.contextPrompt ?? options.sessionContext?.prompt ?? "");
      return { turnId: "turn:context", delivery: "accepted" };
    };
    const provider = kind === "codex"
      ? createCodexAcpProvider({ send }, { capabilities: [C.CONVERSATION_SEND] })
      : kind === "claude" ? createClaudeAcpProvider({ send }) : createOpenClackyProvider({ send });
    let active = { ...reference, providerId: provider.descriptor.id };
    let currentContext = context();
    let overBudget = false;
    const service = new SessionApplicationService({ registry: new AgentProviderRegistry([provider]),
      resolveSessionReference: () => active, resolveMessageContext: () => {
        if (overBudget) return mergeWorkerSessionContexts({ baseContext: { prompt: "x".repeat(40_000) } });
        return currentContext;
      } });
    service.ensureActiveBindingToolsReady = async () => ({ reference: active });
    await service.sendMessage("s", "first");
    await service.sendMessage("s", "next");
    assert.match(captured[0], /BINDING_RULE/);
    assert.doesNotMatch(captured[1], /BINDING_RULE/);
    reject = true;
    await assert.rejects(service.sendMessage("s", "fail"), /rejected/);
    reject = false;
    await service.sendMessage("s", "retry");
    assert.match(captured.at(-1), /BINDING_RULE/);
    for (const status of ["running", "failed", "cancelled"]) {
      service.observeSessionContextEvent({ event: { type: "execution.notice",
        payload: { item: { type: "contextCompaction", status } } }, binding: active });
      await service.sendMessage("s", "after " + status);
      assert.doesNotMatch(captured.at(-1), /BINDING_RULE/);
    }
    service.observeSessionContextEvent({ event: { type: "execution.notice",
      payload: { item: { type: "contextCompaction" } } }, binding: active });
    await service.sendMessage("s", "after compact");
    assert.match(captured.at(-1), /BINDING_RULE/);
    active = { ...active, bindingId: "replacement" };
    await service.sendMessage("s", "new binding");
    assert.match(captured.at(-1), /BINDING_RULE/);
    currentContext = mergeWorkerSessionContexts({
      baseContext: { prompt: "中".repeat(4_665) },
      requiredContexts: [{ contextKey: "preferences", prompt: "p".repeat(6_348) }],
      directUserIntentContext: { prompt: "CURRENT_USER_EVIDENCE" }
    });
    await service.sendMessage("s", "large complete user turn");
    assert.ok(Buffer.byteLength(captured.at(-1)) > 20_480);
    assert.match(captured.at(-1), /CURRENT_USER_EVIDENCE/);
    service.invalidateSessionContext("s");
    await service.sendMessage("s", "full baseline after reset");
    assert.ok(captured.at(-1).includes("中".repeat(4_665)));
    const count = captured.length;
    overBudget = true;
    await service.sendMessage("s", "large context must reach Provider");
    assert.equal(captured.length, count + 1);
    assert.ok(Buffer.byteLength(captured.at(-1)) > 32768);
    reject = true;
    await assert.rejects(service.sendMessage("s", "Provider owns input rejection"), /Provider rejected context/);
  });
}

test("native compaction notifications reach the shared invalidation boundary", () => {
  const notification = mapCodexProviderNotification({ binding: reference,
    message: { method: "thread/compacted", params: { threadId: "thread:s" } } });
  assert.equal(notification.type, "context.compacted");
  const item = mapCodexProviderNotification({ binding: reference,
    message: { method: "item/completed", params: { threadId: "thread:s", item: { id: "compact", type: "contextCompaction" } } } });
  assert.equal(item.type, "context.compacted");
  const claude = mapClaudeProviderEvent({ binding: reference,
    event: { type: "execution.notice", item: { id: "compact", type: "contextCompaction" } } });
  assert.equal(claude.payload.item.type, "contextCompaction");
});

test("delta update markers are not constrained by a local byte threshold", () => {
  const cache = new SessionContextDelivery();
  const source = context({ binding: "binding" });
  cache.prepare(reference, source, policy).commit();
  const changed = context({ binding: "binding", artifact: "ARTIFACT_TWO" });
  const result = cache.prepare(reference, changed, policy);
  assert.match(result.context.prompt, /ARTIFACT_TWO/);
  assert.equal(result.context.contextDelivery.mode, "delta");
});

test("ordinary Codex follow-up reaches startTurn with zero application context", async () => {
  const { createCodexTurnDispatcher } = await import("../src/adapters/codexTurnDispatcher.mjs");
  const requests = [];
  const dispatcher = createCodexTurnDispatcher({
    resolvePreparedWorkspaceRoute: () => null,
    store: { readSessionExecutionContext: () => ({ session: {}, logicalSession: { activeBinding: reference, routingVersion: 1 } }), clearActiveChoicePrompt() {} },
    bumpChoiceGeneration() {}, ensureCodexSessionPermissions: session => session,
    collaborationThreadOptionsForSession: () => ({}),
    codexRuntime: { ensureThreadResumed() {}, startTurn(threadId, message, options) {
      requests.push({ threadId, message, options });
      return { turn: { id: "t" + requests.length } };
    } }
  });
  const cache = new SessionContextDelivery();
  const baseline = mergeWorkerSessionContexts({ baseContext: { prompt: "Stable task instructions" } });
  for (const message of ["hi", "继续", "继续"]) {
    const receipt = cache.prepare(reference, baseline, policy);
    await dispatcher.sendCodexProviderMessage(reference, message, { sessionContext: receipt.context });
    receipt.commit();
  }
  assert.ok(requests[0].options.additionalContext["corptie-session-context"].value);
  for (const request of requests.slice(1)) {
    assert.equal(request.threadId, reference.providerSessionId);
    assert.equal(request.message, "继续");
    assert.equal(request.options.additionalContext, undefined);
  }
});

test("standalone memory audit can finish after Provider acceptance, in stage then settle order", async () => {
  const gate = Promise.withResolvers(), settled = Promise.withResolvers();
  const steps = [];
  const provider = createClaudeAcpProvider({ send: async () => {
    steps.push("send");
    return {turnId:"audit-turn", delivery:"accepted"};
  }});
  const active = {...reference, providerId:provider.descriptor.id};
  const service = new SessionApplicationService({
    registry: new AgentProviderRegistry([provider]), resolveSessionReference: () => active,
    resolveMessageContext: (_reference, {dispatchAuditRecords}) => {
      dispatchAuditRecords.push({id:"audit", phase:"recall", diagnostics:{}});
      return context();
    },
    standaloneMemoryAudit: {
      stage: async () => { await gate.promise; steps.push("stage"); },
      settle: (_id, ids, status) => { steps.push(status); settled.resolve(ids); }
    }
  });
  service.ensureActiveBindingToolsReady = async () => ({reference:active});
  try {
    assert.equal((await service.sendMessage("s", "test")).turnId, "audit-turn");
    assert.deepEqual(steps, ["send"]);
  } finally { gate.resolve(); }
  assert.deepEqual(await settled.promise, ["audit"]);
  assert.deepEqual(steps, ["send", "stage", "provider_accepted"]);
});
