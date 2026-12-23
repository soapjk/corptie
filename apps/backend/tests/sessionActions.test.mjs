import assert from "node:assert/strict";
import test from "node:test";

import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import {
  withResolvedSessionActions,
  withSessionActions
} from "../src/agent-provider/sessionActions.mjs";

const descriptor = {
  capabilities: [
    AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
    AGENT_PROVIDER_CAPABILITIES.CONVERSATION_INTERRUPT,
    AGENT_PROVIDER_CAPABILITIES.CONVERSATION_APPROVE,
    AGENT_PROVIDER_CAPABILITIES.MODEL_SWITCH
  ]
};

test("dynamic Session actions separate Provider support from current availability", () => {
  const session = withSessionActions({
    status: "running",
    canSend: false,
    sendUnavailableReason: "Connecting",
    capabilities: { canInterrupt: false, canSwitchModel: true }
  }, descriptor);

  assert.deepEqual(session.actions.send, {
    available: true,
    reason: null,
    retryable: false
  });
  assert.deepEqual(session.actions.interrupt, {
    available: false,
    reason: "NO_ACTIVE_TURN",
    retryable: true
  });
  assert.equal(session.actions.switchModel.available, true);
  assert.deepEqual(session.actions.switchWorkspace, {
    available: false,
    reason: "CAPABILITY_UNSUPPORTED",
    retryable: false
  });
});

test("a failed Session remains sendable only when its Provider supports binding recovery", () => {
  const failed = {
    status: "failed",
    canSend: false,
    sendUnavailableReason: "Provider Session failed",
    capabilities: { canSend: false }
  };
  const recoverable = withSessionActions(failed, {
    capabilities: [
      AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND,
      AGENT_PROVIDER_CAPABILITIES.SESSION_FAILED_BINDING_RECOVERY
    ]
  });
  const unavailable = withSessionActions(failed, descriptor);

  assert.equal(recoverable.actions.send.available, true);
  assert.equal(unavailable.actions.send.available, false);
  assert.equal(unavailable.actions.send.reason, "PROVIDER_UNAVAILABLE");
});

test("cancelled and canceled settle only the current Turn and remain sendable", () => {
  for (const status of ["cancelled", "canceled"]) {
    const interrupted = withSessionActions({
      status,
      canSend: false,
      capabilities: { canSend: false }
    }, descriptor);

    assert.equal(interrupted.actions.send.available, true);
    assert.equal(interrupted.actions.send.reason, null);
  }
});

test("approval becomes available only while the Session has a pending approval", () => {
  const idle = withSessionActions({ status: "complete", capabilities: {} }, descriptor);
  const blocked = withSessionActions({ status: "blocked", capabilities: {} }, descriptor);

  assert.equal(idle.actions.approve.available, false);
  assert.equal(idle.actions.approve.reason, "NO_PENDING_APPROVAL");
  assert.equal(blocked.actions.approve.available, true);
});

test("restart availability is driven only by the Provider capability", () => {
  const supported = withSessionActions({ status: "complete", capabilities: {} }, {
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_RESTART]
  });
  const unsupported = withSessionActions({ status: "complete", capabilities: {} }, descriptor);

  assert.equal(supported.actions.restart.available, true);
  assert.equal(unsupported.actions.restart.available, false);
  assert.equal(unsupported.actions.restart.reason, "CAPABILITY_UNSUPPORTED");
});

test("completed-turn branching stays available during a running source only when the Provider declares it", () => {
  const fork = AGENT_PROVIDER_CAPABILITIES.SESSION_FORK;
  const whileBusy = AGENT_PROVIDER_CAPABILITIES.SESSION_FORK_WHILE_BUSY;
  for (const status of ["running", "blocked"]) {
    const session = { sessionKind: "worker", status, archived: false };
    assert.equal(withSessionActions(session, { capabilities: [fork, whileBusy] }).actions.fork.available, true);
    assert.equal(withSessionActions(session, { capabilities: [fork] }).actions.fork.reason, "SESSION_BUSY");
  }
  assert.equal(withSessionActions({ sessionKind: "worker", status: "blocked", awaitingStartupBinding: true },
    { capabilities: [fork, whileBusy] }).actions.fork.reason, "SESSION_NOT_READY");
  assert.equal(withSessionActions({ sessionKind: "worker", status: "running", archived: true },
    { capabilities: [fork, whileBusy] }).actions.fork.reason, "SESSION_BUSY");
});

test("stored Session projections resolve Provider capabilities before reaching the client", () => {
  const registry = {
    resolveId: (identity) => identity === "codex-app-server" ? identity : null,
    decorateSession: (_providerId, session) => withSessionActions(session, {
      capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_RESTART]
    })
  };
  const projected = withResolvedSessionActions({
    id: "session:stored",
    status: "complete",
    external: { provider: "codex-app-server" }
  }, registry);
  const unknown = { id: "session:legacy", external: { provider: "retired-provider" } };

  assert.equal(projected.actions.restart.available, true);
  assert.strictEqual(withResolvedSessionActions(unknown, registry), unknown);
});

test("manual disconnect availability is driven only by the Provider capability", () => {
  const supported = withSessionActions({ status: "running", capabilities: {} }, {
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_DISCONNECT]
  });
  const unsupported = withSessionActions({ status: "running", capabilities: {} }, descriptor);

  assert.equal(supported.actions.disconnect.available, true);
  assert.equal(unsupported.actions.disconnect.available, false);
  assert.equal(unsupported.actions.disconnect.reason, "CAPABILITY_UNSUPPORTED");
});

test("coordination shadows do not advertise the user fork action", () => {
  const descriptor = { capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_FORK] };
  for (const shadow of [{ sessionPurpose: "coordinationShadow" }, { sessionPurpose: "temporaryProcessing" },
    { logicalSessionId: "session:shadow", workerSessionId: "session:owner" }]) {
    const session = { sessionKind: "worker", status: "idle", ...shadow };
    assert.equal(withSessionActions(session, descriptor).actions.fork.reason, "SESSION_KIND_UNSUPPORTED");
  }
});
