import assert from "node:assert/strict";
import test from "node:test";
import { withSessionReadiness } from "../src/application/sessionReadiness.mjs";
import { sessionActionAvailability } from "../src/agent-provider/sessionActions.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";

const sendable = {
  id: "session:one",
  status: "complete",
  actions: { send: { available: true, reason: null, retryable: false } },
  capabilities: { canSend: true }
};

test("a frozen Session cannot queue a message, even with an active binding", () => {
  for (const deleting of [true, false]) {
    const view = withSessionReadiness({ ...sendable, deleting }, {
      logicalSession: { deleting: !deleting, activeBinding: {state:"active"} },
      bindingRuntime: {state:"verifying", retryable:true}
    });
    assert.equal(view.readiness, "not_ready");
    assert.equal(view.canSend, false);
    assert.equal(view.capabilities.canSend, false);
    assert.deepEqual(view.actions.send, { available:false, reason:"SESSION_NOT_AVAILABLE", retryable:false });
  }
});

test("Session readiness is independent from execution status", () => {
  const descriptor = {
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  };
  const running = withSessionReadiness({
    ...sendable,
    status: "running",
    canSend: false,
    capabilities: { canSend: false },
    actions: {
      send: sessionActionAvailability("send", {
        status: "running",
        canSend: false,
        capabilities: { canSend: false }
      }, descriptor)
    }
  }, {
    logicalSession: { activeBinding: { bindingId: "binding:one" } },
    requireActiveBinding: true,
    providerRuntime: { state: "ready" }
  });
  assert.equal(running.readiness, "ready");
  assert.equal(running.actions.send.available, true);
});

test("an interrupted Session remains reusable when no separate readiness boundary blocks it", () => {
  const descriptor = {
    capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
  };
  const availability = sessionActionAvailability("send", {
    status: "cancelled",
    capabilities: { canSend: false }
  }, descriptor);
  assert.equal(availability.available, true);
});

test("provider preparation and tool confirmation do not disable the composer for a live route", () => {
  const initializing = withSessionReadiness(sendable, {
    logicalSession: { activeBinding: { bindingId: "binding:one" } },
    requireActiveBinding: true,
    providerRuntime: { state: "not_ready", reasonCode: "PROVIDER_INITIALIZING", message: "Preparing" }
  });
  assert.equal(initializing.readiness, "ready");
  assert.equal(initializing.activityStatus, "Preparing");
  assert.equal(initializing.actions.send.available, true);

  const toolFailure = withSessionReadiness(sendable, {
    logicalSession: { activeBinding: { bindingId: "binding:one" } },
    requireActiveBinding: true,
    providerRuntime: { state: "ready" },
    toolMaterialization: {
      status: "error",
      desiredVersion: "v5",
      appliedVersion: "v4",
      desiredCatalogVersion: "catalog:5",
      appliedCatalogVersion: "catalog:4",
      lastErrorCode: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED",
      lastErrorSummary: "Tool schema was not confirmed."
    }
  });
  assert.equal(toolFailure.readiness, "ready");
  assert.equal(toolFailure.activityStatus, "Tool schema was not confirmed.");
});

test("tool recovery keeps ordinary messages available on a live binding", () => {
  for (const code of ["PROVIDER_TOOL_RECOVERY_REQUIRED", "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"]) {
    const session = withSessionReadiness(sendable, {
      logicalSession: { activeBinding: { bindingId: "binding:one" } },
      toolMaterialization: { status: "error", lastErrorCode: code, exposurePlan: { surface: "restricted_gateway" } }
    });
    assert.equal(session.readiness, "ready");
    assert.equal(session.actions.send.available, true);
  }
});

test("compatible stale Tool guidance does not block Session readiness", () => {
  const compatible = withSessionReadiness(sendable, {
    logicalSession: { activeBinding: { bindingId: "binding:one" } },
    requireActiveBinding: true,
    providerRuntime: { state: "ready" },
    toolMaterialization: {
      status: "applied",
      desiredVersion: "contract:1",
      appliedVersion: "contract:1",
      desiredCatalogVersion: "catalog:guidance:2",
      appliedCatalogVersion: "catalog:guidance:1",
      exposurePlan: { definitionFreshness: "stale_compatible" }
    }
  });
  assert.equal(compatible.readiness, "ready");
  assert.equal(compatible.actions.send.available, true);
});

test("generated MCP materialization awaiting its first Turn remains sendable", () => {
  for (const toolMaterialization of [
    {
      status: "stale",
      desiredVersion: "contract:next",
      appliedVersion: null,
      exposurePlan: {
        surface: "generated_authenticated_mcp",
        refreshMode: "create"
      }
    },
    {
      status: "stale",
      desiredVersion: "contract:next",
      appliedVersion: null,
      exposurePlan: { refreshMode: "generated_mcp_refresh" }
    },
    {
      status: "refreshing",
      desiredVersion: "contract:next",
      appliedVersion: null,
      exposurePlan: { refreshMode: "generated_mcp_refresh" },
      providerReceipt: { status: "awaiting_provider_observation" }
    },
    {
      status: "error",
      desiredVersion: "contract:next",
      appliedVersion: null,
      exposurePlan: { refreshMode: "generated_mcp_refresh" },
      lastErrorCode: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"
    }
  ]) {
    const session = withSessionReadiness(sendable, {
      logicalSession: { activeBinding: { bindingId: "binding:one" } },
      requireActiveBinding: true,
      providerRuntime: { state: "ready" },
      toolMaterialization
    });
    assert.equal(session.readiness, "ready");
    assert.equal(session.actions.send.available, true);
  }
});

test("an unverified live binding accepts a message and displays the execution wait", () => {
  const session = withSessionReadiness(sendable, {
    logicalSession: { activeBinding: { bindingId: "binding:empty" } },
    requireActiveBinding: true,
    providerRuntime: { state: "ready" },
    bindingRuntime: {
      state: "not_ready",
      reasonCode: "BINDING_RUNTIME_VERIFYING",
      message: "Verifying empty Provider binding.",
      retryable: true
    }
  });

  assert.equal(session.readiness, "ready");
  assert.equal(session.actions.send.available, true);
  assert.match(session.activityStatus, /Verifying/);
});

test("accepting messages during a transition still requires a writable live destination", () => {
  const logicalSession = { transitionState: "forking", activeBinding: { bindingId: "b", state: "active" } };
  assert.equal(withSessionReadiness(sendable, {logicalSession}).canSend, true);
  const temporarilyOffline={...sendable,actions:{send:{available:false,reason:"PROVIDER_UNAVAILABLE",retryable:true}}};
  assert.equal(withSessionReadiness(temporarilyOffline, {logicalSession}).actions.send.available, true);
  assert.equal(withSessionReadiness(sendable, {logicalSession,readOnly:true}).canSend, false);
  assert.equal(withSessionReadiness({...sendable,archived:true}, {logicalSession}).canSend, false);
  assert.equal(withSessionReadiness(sendable, {logicalSession:{...logicalSession,activeBinding:null},requireActiveBinding:true}).canSend, false);
});

test("recovering bindings admit durable messages while explaining the execution wait", () => {
  const value = withSessionReadiness(sendable, {
    logicalSession: { transitionState: "sessionRecovery", activeBinding: { bindingId: "b" } }
  });
  assert.equal(value.readiness, "ready");
  assert.equal(value.actions.send.available, true);
  assert.match(value.activityStatus, /历史上下文/);
});
