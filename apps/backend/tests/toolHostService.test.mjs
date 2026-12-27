import assert from "node:assert/strict";
import test from "node:test";

import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { CallbackAgentProvider } from "../src/agent-provider/callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import { HostToolCatalog, TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS } from "../src/application/hostToolCatalog.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { codexToolHostAttachment } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import {
  claudeToolHostAttachment,
  createClaudeAcpProvider
} from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { skillDynamicTools } from "../src/application/skillDynamicTools.mjs";
import { memoryDynamicTools } from "../src/application/memoryDynamicTools.mjs";
import { artifactDynamicTools } from "../src/application/artifactDynamicTools.mjs";
import { platformDynamicTools } from "../src/application/platformDynamicTools.mjs";
import { taskAcceptanceDynamicTools } from "../src/application/taskAcceptanceDynamicTools.mjs";
import { buildToolExposurePlan } from "../src/application/toolExposurePlan.mjs";
import { CLAUDE_TOOL_SCHEMA_CAPABILITIES } from "../src/agent-provider/providers/claudeAcpProvider.mjs";

test("coordination catalog distinguishes child dispatch, resource reads and independent task creation", async () => {
  const {collaborationDynamicTools}=await import("../src/collaboration/collaborationDynamicTools.mjs");
  const catalog=new HostToolCatalog([{id:"collaboration",tools:collaborationDynamicTools,execute:()=>null}]);
  assert.equal(catalog.entry("corptie_child_create").executionEffect,"coordination");
  assert.equal(catalog.entry("corptie_collaboration_tasks_list").executionEffect,"read");
  assert.equal(catalog.entry("corptie_collaboration_tasks_create").executionEffect,"write");
});

test("Claude tools/list never eagerly connects or exposes assigned MCP schemas", async () => {
  const catalog = new HostToolCatalog([{ id: "business", tools: [{ name: "business_read", inputSchema: { type: "object" } }], execute: () => "ok" }]);
  const plan = buildToolExposurePlan({ catalog, desiredDomains: ["business"], capabilities: CLAUDE_TOOL_SCHEMA_CAPABILITIES });
  const record = { logicalSessionId: "logical:one", providerBindingId: "binding:one", status: "applied",
    appliedVersion: "v1", desiredVersion: "v1", exposurePlan: plan,
    appliedCatalogVersion: catalog.snapshot().catalogVersion, desiredCatalogVersion: catalog.snapshot().catalogVersion };
  let connections = 0;
  const service = new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog, coordinator: {
    store: { getSessionToolCatalogMaterialization: () => record },
    observeGeneratedMcpToolsList: async () => record
  }, skillMcpGateway: { revision: () => "none", definitions: async () => { connections++; throw Error("must stay lazy"); } } });
  const result = await service.observeGeneratedMcpToolsList({ actorId: "agent:one",
    metadata: { logicalSessionId: "logical:one", providerBindingId: "binding:one" }, observationId: "one" });
  assert.deepEqual(result.tools.map(t => t.name).sort(), ["corptie_tool_call", "corptie_tool_catalog_search", "corptie_tool_domain_load"]);
  assert.equal(connections, 0);
});

test("discovery recovery is bounded, authorized and never turns catalog failure into no-match", async () => {
  let fail = false;
  const catalog = new HostToolCatalog([
    { id: "memory", tools: memoryDynamicTools, execute: () => null },
    { id: "platform", tools: platformDynamicTools, authorizeDiscover: () => false, execute: () => null }
  ]);
  const service = new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog, coordinator: {
    search: async () => { if (fail) throw Object.assign(new Error("offline"), { code: "CATALOG_OFFLINE" });
      return { domains: [], catalogVersion: "test" }; }
  } });
  const input = { actorId: "agent:one", metadata: { sessionId: "session:one", logicalSessionId: "logical:one", providerBindingId: "binding:one" },
    tool: "corptie_tool_catalog_search", arguments: { intent: "zzzzzz", domain_hint: "wrong" } };
  const result = await service.execute(input);
  assert.equal(result.search.outcome, "no_match");
  assert.equal(result.search.hintDisposition, "unrecognized");
  assert.equal(result.search.recovery.omitDomainHint, true);
  assert.doesNotMatch(result.search.capabilityMap, /platform:/);
  assert.match(result.search.capabilityMap, /memory:/);
  assert.ok(Buffer.byteLength(result.search.capabilityMap) <= 4096);
  fail = true;
  await assert.rejects(service.execute(input), { code: "CATALOG_OFFLINE" });
});

test("combined search ranks exact MCP names ahead of Host results and preserves whole contracts", async () => {
  const host = { domainId: "memory", recommendedTool: "corptie_memory_search", aliases: ["memory"], toolCount: 1,
    tools: [{ canonicalName: "corptie_memory_search", description: "look up target", inputSchema: { type: "object" } }] };
  const mcp = { domainId: "mcp:target", recommendedTool: "target", toolCount: 1,
    invocation: { expectedCatalogVersion: "mcp-version" },
    tools: [{ canonicalName: "target", inputSchema: { type: "object", properties: { id: { type: "string" } } } }] };
  const service = new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: new HostToolCatalog([]),
    coordinator: { search: async () => ({ domains: [host] }) },
    skillMcpGateway: { search: async () => ({ domains: [mcp] }) } });
  const result = await service.execute({ metadata: { logicalSessionId: "logical:one", providerBindingId: "binding:one" },
    tool: "corptie_tool_catalog_search", arguments: { intent: "target", domain_hint: "memory" } });
  assert.equal(result.domains[0].domainId, "mcp:target");
  assert.deepEqual(result.domains[0].tools[0].inputSchema, mcp.tools[0].inputSchema);
  assert.equal(result.domains[0].invocation.expectedCatalogVersion, "mcp-version");
});

test("combined search preserves an exact canonical alias returned by Host discovery", async () => {
  const domain = { domainId: "memory", recommendedTool: "canonical_lookup", toolCount: 1,
    tools: [{ canonicalName: "canonical_lookup", aliases: ["old_lookup"], inputSchema: { type: "object" } }] };
  const service = new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: new HostToolCatalog([]),
    coordinator: { search: async () => ({ domains: [domain] }) } });
  const result = await service.execute({ metadata: { logicalSessionId: "logical:one", providerBindingId: "binding:one" },
    tool: "corptie_tool_catalog_search", arguments: { intent: "old_lookup", domain_hint: "wrong" } });
  assert.equal(result.domains[0].recommendedTool, "canonical_lookup");
});

function preparedGenerationRecord() {
  return {
    logicalSessionId: "logical:prepared", providerBindingId: "binding:prepared",
    desiredVersion: "desired:prepared", desiredCatalogVersion: "catalog:prepared",
    exposurePlan: { exposurePlanHash: "plan:prepared" },
    resourceVersion: 3, status: "refreshing"
  };
}

test("prepared Session confirmation accepts only its exact applied generation and receipt", async (t) => {
  for (const initialStatus of ["applying", "applied"]) {
    await t.test(initialStatus, async () => {
      const expected = preparedGenerationRecord();
      const current = {
        ...expected, resourceVersion: 4, status: "applied",
        appliedVersion: expected.desiredVersion, appliedCatalogVersion: expected.desiredCatalogVersion,
        providerReceipt: { appliedExposurePlanHash: expected.exposurePlan.exposurePlanHash }
      };
      const service = new ToolHostService({ resolveInvocation: input => input,
        registry: new AgentProviderRegistry([]), catalog: new HostToolCatalog([]),
        coordinator: {
          store: { getSessionToolCatalogMaterialization: () => current },
          failPendingApplication: async () => assert.fail("confirmed generation must not fail")
        }
      });
      const prepared = { materialization: { status: initialStatus, record: expected } };
      const result = await service.confirmPreparedSession(prepared, { timeoutMs: 0 });
      assert.equal(result.materialization.status, "applied");
      assert.equal(result.materialization.record, current);
    });
  }
});

test("prepared confirmation rejects another desired, catalog, exposure or binding generation without failing it", async (t) => {
  const patches = [
    { desiredVersion: "desired:newer", appliedVersion: "desired:newer" },
    { desiredCatalogVersion: "catalog:newer", appliedCatalogVersion: "catalog:newer" },
    { exposurePlan: { exposurePlanHash: "plan:newer" } },
    { logicalSessionId: "logical:other" },
    { providerBindingId: "binding:other" }
  ];
  for (const patch of patches) {
    await t.test(Object.keys(patch)[0], async () => {
      const expected = preparedGenerationRecord();
      const current = {
        ...expected, status: "applied", appliedVersion: expected.desiredVersion,
        appliedCatalogVersion: expected.desiredCatalogVersion,
        providerReceipt: { appliedExposurePlanHash: expected.exposurePlan.exposurePlanHash },
        ...patch
      };
      const service = new ToolHostService({ resolveInvocation: input => input,
        registry: new AgentProviderRegistry([]), catalog: new HostToolCatalog([]),
        coordinator: {
          store: { getSessionToolCatalogMaterialization: () => current },
          failPendingApplication: async () => assert.fail("must not fail another generation")
        }
      });
      await assert.rejects(() => service.confirmPreparedSession({
        materialization: { status: "applied", record: expected }
      }, { timeoutMs: 0 }), { code: "PROVIDER_TOOL_OBSERVATION_STALE" });
    });
  }
});

test("prepared confirmation requires matching applied catalog and exposure proof and passes timeout CAS", async (t) => {
  for (const patch of [
    { status: "refreshing" },
    { appliedVersion: "desired:old" },
    { appliedCatalogVersion: "catalog:old" },
    { providerReceipt: null },
    { providerReceipt: { appliedExposurePlanHash: "plan:old" } }
  ]) {
    await t.test(JSON.stringify(patch), async () => {
      const expected = preparedGenerationRecord();
      const current = {
        ...expected, status: "applied", appliedVersion: expected.desiredVersion,
        appliedCatalogVersion: expected.desiredCatalogVersion,
        providerReceipt: { appliedExposurePlanHash: expected.exposurePlan.exposurePlanHash },
        ...patch
      };
      const failures = [];
      const service = new ToolHostService({ resolveInvocation: input => input,
        registry: new AgentProviderRegistry([]), catalog: new HostToolCatalog([]),
        coordinator: {
          store: { getSessionToolCatalogMaterialization: () => current },
          failPendingApplication: async (...args) => { failures.push(args); }
        }
      });
      await assert.rejects(() => service.confirmPreparedSession({
        materialization: { status: "applying", record: expected }
      }, { timeoutMs: 0 }), { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });
      assert.equal(failures.length, 1);
      assert.equal(failures[0][0], expected.logicalSessionId);
      assert.equal(failures[0][1], expected.providerBindingId);
      assert.equal(failures[0][4], expected);
    });
  }
});

test("bootstrap attachment reuses the strict gate plan instead of recalculating a create-phase generation", async () => {
  const catalog = new HostToolCatalog([]);
  const record = { ...preparedGenerationRecord(), desiredCatalogVersion: catalog.snapshot().catalogVersion };
  const materialization = {
    status: "applying", record, snapshot: catalog.snapshot(),
    plan: { ...record.exposurePlan, surface: "generated_authenticated_mcp", providerDefinitions: [] }
  };
  const attachments = [];
  const registry = new AgentProviderRegistry([
    provider("hosted", [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH], {
      attachTools: (attachment) => { attachments.push(attachment); return {}; }
    })
  ]);
  let current = record;
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry, catalog,
    coordinator: {
      store: { getSessionToolCatalogMaterialization: () => current },
      ensureApplied: async () => assert.fail("must reuse the refresh-phase plan")
    }
  });
  const context = {
    actorId: "agent:prepared", logicalSessionId: record.logicalSessionId,
    providerBindingId: record.providerBindingId, purpose: "session-bootstrap"
  };
  const prepared = await service.prepareSession("hosted", context, { preparedMaterialization: materialization });
  assert.equal(prepared.materialization.plan, materialization.plan);
  assert.equal(attachments[0].metadata.exposurePlanHash, record.exposurePlan.exposurePlanHash);
  current = { ...record, desiredVersion: "desired:newer", resourceVersion: 4 };
  await assert.rejects(() => service.prepareSession("hosted", context, {
    preparedMaterialization: materialization
  }), { code: "PROVIDER_TOOL_OBSERVATION_STALE" });
  assert.equal(attachments.length, 1);
});

test("generated MCP observation diagnostics report safe received/accepted/rejected identities only", async () => {
  const events = [];
  const catalog = new HostToolCatalog([]);
  const record = {
    ...preparedGenerationRecord(), status: "applied", appliedVersion: "desired:prepared",
    desiredCatalogVersion: catalog.snapshot().catalogVersion, appliedCatalogVersion: catalog.snapshot().catalogVersion,
    exposurePlan: { exposurePlanHash: "plan:prepared", ownership: {} }
  };
  let rejectObservation = false;
  let observations = 0;
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry([]), catalog,
    coordinator: {
      store: { getSessionToolCatalogMaterialization: () => record },
      observeGeneratedMcpToolsList: async () => {
        observations += 1;
        if (rejectObservation) throw Object.assign(new Error("SECRET provider error and env"), {
          code: "PROVIDER_TOOL_OBSERVATION_STALE", observationReason: "version_mismatch"
        });
        return record;
      }
    },
    recordRuntimeEvent: (event) => events.push(event)
  });
  const input = {
    desiredVersion: record.desiredVersion, observationId: "observation:prepared",
    metadata: {
      sessionId: "session:prepared", logicalSessionId: record.logicalSessionId,
      providerBindingId: record.providerBindingId, providerId: "hosted", prompt: "SECRET"
    },
    env: { KEY: "SECRET" }, definitions: [{ description: "SECRET" }]
  };
  await service.observeGeneratedMcpToolsList(input);
  rejectObservation = true;
  await assert.rejects(() => service.observeGeneratedMcpToolsList(input), { code: "PROVIDER_TOOL_OBSERVATION_STALE" });
  assert.equal(observations, 2);
  assert.deepEqual(events.map((event) => event.details.observationOutcome), ["received", "accepted", "received", "rejected"]);
  assert.equal(events[3].errorCode, "PROVIDER_TOOL_OBSERVATION_STALE");
  assert.equal(events[3].details.observationReason, "version_mismatch");
  assert.equal(events[1].appliedVersion, record.desiredVersion);
  for (const event of events) {
    assert.equal(event.logicalSessionId, record.logicalSessionId);
    assert.equal(event.details.providerBindingId, record.providerBindingId);
    assert.equal(event.details.observationId, input.observationId);
    assert.equal(event.desiredVersion, record.desiredVersion);
  }
  assert.equal(JSON.stringify(events).includes("SECRET"), false);
  service.recordRuntimeEvent = () => { throw new Error("diagnostics unavailable"); };
  rejectObservation = false;
  await service.observeGeneratedMcpToolsList(input);
});

function provider(id, capabilities, operations = {}) {
  return new CallbackAgentProvider({ id, displayName: id, transport: "fake", capabilities }, {
    listSessions: () => [],
    readSession: () => null,
    ...operations
  });
}

test("Tool Host attaches one product-owned catalog through a Provider capability", async () => {
  const calls = [];
  const catalog = new HostToolCatalog([{
    id: "workspace",
    tools: [{ name: "corptie_list_workspaces", inputSchema: { type: "object" } }],
    execute: (input) => ({ actorId: input.actorId })
  }]);
  const registry = new AgentProviderRegistry([
    provider("hosted", [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH], {
      attachTools(attachment) {
        calls.push(attachment);
        return { nativeTools: attachment.tools, identity: attachment.actorId };
      }
    })
  ]);
  const service = new ToolHostService({ resolveInvocation: input => input, registry, catalog });
  const prepared = await service.prepareSession("hosted", { actorId: "agent-one" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools[0].name, "corptie_list_workspaces");
  assert.equal(prepared.actorId, "agent-one");
  assert.equal(prepared.providerAttachment.identity, "agent-one");
});

test("domain_load returns the exact directly callable or restricted-gateway contract", async () => {
  const catalog = new HostToolCatalog([{
    id: "memory",
    tools: memoryDynamicTools,
    execute: () => ({})
  }]);
  const snapshot = catalog.snapshot();
  const appliedDomains = snapshot.domains.filter((domain) => domain.domainId === "memory");
  const registry = new AgentProviderRegistry([]);
  const coordinator = {
    loadDomain: async () => ({
      status: "applied",
      snapshot,
      plan: { surface: "restricted_gateway" },
      record: {
        desiredVersion: "desired:1",
        appliedVersion: "desired:1",
        appliedDomains
      }
    })
  };
  const service = new ToolHostService({ resolveInvocation: input => input, registry, catalog, coordinator });
  const result = await service.execute({
    actorId: "agent:memory",
    metadata: { logicalSessionId: "logical:memory", providerBindingId: "binding:memory" },
    tool: "corptie_tool_domain_load",
    arguments: { domain_id: "memory", expected_catalog_version: snapshot.catalogVersion }
  });
  assert.equal(result.contract.invocation.mode, "restricted_gateway");
  assert.equal(result.contract.invocation.expectedCatalogVersion, undefined);
  assert.equal(result.contract.tools[0].canonicalName, "corptie_memory_search");
  assert.ok(result.contract.tools[0].inputSchema);
  assert.ok(result.contract.tools[0].minimalExample);
});

test("restricted gateway accepts an older caller catalog version after the Session applies the current generation", async () => {
  const catalog = new HostToolCatalog([{
    id: "memory",
    domainId: "memory",
    tools: memoryDynamicTools,
    execute: () => ({ ok: true })
  }]);
  const currentCatalogVersion = catalog.snapshot().catalogVersion;
  const coordinator = {
    assertCanonicalToolApplied: () => ({
      owner: { surface: "restricted_gateway" },
      record: { appliedCatalogVersion: currentCatalogVersion }
    })
  };
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry([]), catalog, coordinator
  });

  const result = await service.execute({
    actorId: "agent:memory",
    metadata: {
      logicalSessionId: "logical:memory",
      providerBindingId: "binding:memory"
    },
    tool: "corptie_tool_call",
    arguments: {
      tool: "corptie_memory_get",
      arguments: { memory_id: "memory:one" },
      expected_catalog_version: "th2:previous"
    }
  });

  assert.deepEqual(result, { ok: true });
});

test("restricted gateway calls a known authorized tool without loading a domain or searching", async () => {
  const catalog = new HostToolCatalog([{
    id: "memory", domainId: "memory", tools: memoryDynamicTools,
    authorize: ({ actorId }) => actorId === "agent:memory",
    execute: () => ({ ok: true })
  }]);
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry([]), catalog, coordinator: {}
  });
  const input = {
    actorId: "agent:memory",
    metadata: { logicalSessionId: "logical:memory", providerBindingId: "binding:memory" },
    tool: "corptie_tool_call",
    arguments: { tool: "corptie_memory_get", arguments: { memory_id: "memory:one" } }
  };
  assert.deepEqual(await service.execute(input), { ok: true });
  await assert.rejects(service.execute({ ...input, actorId: "agent:other" }), { code: "SESSION_TOOL_FORBIDDEN" });
});

test("fixed Tool Host bootstrap discovers and calls hot-assigned Skill MCP tools", async () => {
  const calls = [];
  const skillMcpGateway = {
    search: async () => ({
      catalogVersion: "skill-mcp:1:assigned",
      domains: [{
        domainId: "skill-mcp:investrace",
        invocation: {
          mode: "restricted_gateway",
          gatewayTool: "corptie_tool_call",
          expectedCatalogVersion: "skill-mcp:1:assigned"
        },
        tools: [{ canonicalName: "investrace_context", inputSchema: { type: "object" }, minimalExample: {} }]
      }]
    }),
    execute: async (input, options) => {
      calls.push({ input, options });
      return { content: [{ type: "text", text: "portfolio" }] };
    }
  };
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry([]),
    catalog: new HostToolCatalog([]),
    coordinator: {
      search: async () => ({ catalogVersion: "th2:host", domains: [], durationMs: 1 })
    },
    skillMcpGateway
  });
  const metadata = {
    logicalSessionId: "logical:investment",
    providerBindingId: "binding:investment",
    providerId: "codex-app-server"
  };
  const discovered = await service.execute({
    actorId: "agent:investment", metadata, tool: "corptie_tool_catalog_search",
    arguments: { intent: "investrace portfolio" }
  });
  assert.equal(discovered.domains[0].domainId, "skill-mcp:investrace");

  const result = await service.execute({
    actorId: "agent:investment", metadata, tool: "corptie_tool_call",
    arguments: {
      tool: "investrace_context", arguments: {}, expected_catalog_version: "skill-mcp:1:assigned"
    }
  });
  assert.equal(result.content[0].text, "portfolio");
  assert.equal(calls[0].input.tool, "investrace_context");
  assert.equal(calls[0].options, undefined);
});

test("Tool Host telemetry records business latency and aggregate schema failures without arguments", async () => {
  const events = [];
  const catalog = new HostToolCatalog([{
    id: "memory",
    tools: memoryDynamicTools,
    execute: () => ({ ok: true })
  }]);
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry([]),
    catalog,
    recordRuntimeEvent: (event) => events.push(event)
  });
  await service.execute({ tool: "corptie_memory_get", arguments: { memory_id: "memory:one" } });
  await assert.rejects(
    service.execute({ tool: "corptie_memory_get", arguments: { unexpected: true } }),
    { code: "TOOL_ARGUMENT_SCHEMA_INVALID" }
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].details.tool, "corptie_memory_get");
  assert.equal(events[0].details.schemaValidationFailureCount, 0);
  assert.ok(events[0].details.durationMs >= 0);
  assert.equal(events[1].details.schemaValidationFailureCount, 1);
  assert.ok(events[1].details.schemaValidationIssueCount >= 2);
  assert.equal(Object.hasOwn(events[0].details, "arguments"), false);
});

test("restricted gateway telemetry attributes project-code calls and fallback evidence to the canonical tool", async () => {
  const events = [];
  const catalog = new HostToolCatalog([{
    id: "project-code",
    tools: [{
      name: "corptie_project_code_search",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false
      }
    }],
    execute: () => ({
      search: {
        outcome: "NoResults",
        errorCode: null,
        totalMs: 3.25,
        layers: [{ layer: "L1", status: "degraded", degradedReason: "INDEX_WARMING" }]
      },
      results: []
    })
  }]);
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry([]),
    catalog,
    coordinator: {
      assertCanonicalToolApplied() {}
    },
    recordRuntimeEvent: (event) => events.push(event)
  });

  await service.execute({
    actorId: "agent:worker",
    metadata: {
      sessionId: "session:worker",
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker"
    },
    tool: "corptie_tool_call",
    arguments: {
      tool: "corptie_project_code_search",
      expected_catalog_version: catalog.snapshot().catalogVersion,
      arguments: { query: "symbol" }
    }
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].details.tool, "corptie_project_code_search");
  assert.equal(events[0].details.gatewayTool, "corptie_tool_call");
  assert.equal(events[0].details.domainId, "project-code");
  assert.equal(events[0].details.resultCount, 0);
  assert.equal(events[0].details.fallbackRecommended, true);
  assert.deepEqual(events[0].details.fallbackReasons, ["INDEX_WARMING"]);
});

test("prospective replacement bindings preserve the explicitly requested Tool domains", async () => {
  const attachments = [];
  const registry = new AgentProviderRegistry([
    provider("replacement", [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH], {
      attachTools(attachment) {
        attachments.push(attachment);
        return { attached: true };
      }
    })
  ]);
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry,
    coordinator: {},
    catalog: new HostToolCatalog([{
      id: "memory",
      tools: memoryDynamicTools,
      execute: () => ({})
    }])
  });

  const prepared = await service.prepareSession("replacement", {
    actorId: "agent:replacement",
    logicalSessionId: "logical:replacement",
    sessionKind: "legacy",
    desiredToolDomains: ["memory"]
  }, { candidateBindingId: "binding:candidate" });

  assert.equal(attachments[0].metadata.providerBindingId, "binding:candidate");
  assert.equal(prepared.materialization.status, "pending_binding");
  assert.deepEqual(prepared.materialization.desiredDomains, ["memory"]);
  assert.equal(attachments.length, 1);
  assert.ok(Array.isArray(attachments[0].tools));
});

test("Codex, Claude, OpenClacky and Antigravity receive the same provider-neutral Artifact contracts", async () => {
  const attachments = new Map();
  const providerIds = ["codex-app-server", "claude-sdk", "openclacky", "antigravity"];
  const registry = new AgentProviderRegistry(providerIds.map((id) => provider(
    id,
    [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH],
    { attachTools(attachment) { attachments.set(id, attachment); return { attached: true }; } }
  )));
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry,
    catalog: new HostToolCatalog([{
      id: "artifacts", tools: artifactDynamicTools,
      execute: () => ({})
    }], { requireSession: true })
  });
  for (const id of providerIds) await service.prepareSession(id, {
    actorId: "agent:artifact", sessionId: "session:artifact",
    projectId: "work:artifact", sessionKind: "worker"
  });
  const expected = artifactDynamicTools.map((tool) => tool.name);
  for (const id of providerIds) {
    assert.deepEqual(attachments.get(id).tools.map((tool) => tool.name), expected);
    for (const name of ["corptie_artifact_create", "corptie_artifact_publish_version"]) {
      const { properties } = attachments.get(id).tools.find(tool => tool.name === name).inputSchema;
      assert.equal(properties.idempotency_key.maxLength, 200);
      assert.equal(properties.source.properties.file_id.type, "string");
      assert.equal(properties.content, undefined);
      assert.equal(properties.content_encoding, undefined);
    }
  }
});

test("Artifact Host Tool authorization exposes provider-neutral scoped management and defers exact permission checks to the service", async () => {
  const catalog = new HostToolCatalog([{
    id: "artifacts", tools: artifactDynamicTools,
    execute: () => ({ ok: true })
  }], { requireSession: true });
  await assert.rejects(catalog.execute({ tool: "corptie_artifact_list" }), { code: "SESSION_TOOL_FORBIDDEN" });
  await assert.rejects(catalog.execute({ tool: "corptie_artifact_unregistered",
    metadata: { sessionId: "session:one", sessionKind: "projectChat" } }), { code: "HOST_TOOL_UNSUPPORTED" });
  const worker = {
    actorId: "agent:worker",
    metadata: {
      sessionKind: "worker", sessionId: "session:worker",
      projectId: "work:one", workerSessionId: "session:worker"
    }
  };
  assert.deepEqual(catalog.definitions(worker).map((tool) => tool.name), artifactDynamicTools.map((tool) => tool.name));
  assert.deepEqual(await catalog.execute({
    ...worker, tool: "corptie_artifact_create", arguments: { title: "Evidence", source: { type: "text", text: "body" } }
  }), { ok: true });
  assert.deepEqual(catalog.definitions({
    actorId: "agent:manager",
    metadata: { sessionKind: "projectChat", sessionId: "session:manager", projectId: "work:one" }
  }).map((tool) => tool.name), artifactDynamicTools.map((tool) => tool.name));
  assert.deepEqual(catalog.definitions({
    actorId: "agent:chat",
    metadata: { sessionKind: "assistantChat", sessionId: "session:chat" }
  }).map((tool) => tool.name), artifactDynamicTools.map((tool) => tool.name));
});

test("Tool Host carries immutable Session scope metadata into authorization and Provider attachment", async () => {
  const calls = [];
  const catalog = new HostToolCatalog([{
    id: "project-chat",
    tools: [{ name: "corptie_project_context" }],
    authorize: ({ metadata }) => metadata?.sessionKind === "projectChat" && metadata?.projectId === "work:1",
    execute: () => ({})
  }]);
  const registry = new AgentProviderRegistry([provider("hosted", [
    AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH,
    AGENT_PROVIDER_CAPABILITIES.SKILL_MCP_DEPENDENCIES
  ], {
    attachTools(attachment) { calls.push(attachment); return attachment; }
  })]);
  const service = new ToolHostService({ resolveInvocation: input => input, registry, catalog });
  const prepared = await service.prepareSession("hosted", {
    actorId: "assistant", sessionKind: "projectChat", projectId: "work:1"
  });
  assert.equal(prepared.providerAttachment.tools[0].name, "corptie_project_context");
  assert.equal(calls[0].metadata.projectId, "work:1");
  assert.ok(Object.isFrozen(calls[0].metadata));
});

test("Tool Host does not attach tools when a Provider does not declare support", async () => {
  const registry = new AgentProviderRegistry([provider("plain", [])]);
  const service = new ToolHostService({ resolveInvocation: input => input, registry, catalog: new HostToolCatalog() });
  assert.equal(await service.prepareSession("plain"), null);
});

test("Tool Host does not mutate an unsupported Provider for assigned Skill MCP dependencies", async () => {
  const registry = new AgentProviderRegistry([provider("plain", [])]);
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry,
    catalog: new HostToolCatalog(),
    skillMcpGateway: { revision: () => "assigned" }
  });
  assert.equal(await service.prepareSession("plain", { actorId: "agent-compound" }), null);
});

test("Tool Host needs only its permanent attachment capability to proxy Skill MCP", async () => {
  const events = [];
  const registry = new AgentProviderRegistry([provider("host-tools-only", [
    AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
  ], {
    attachTools: (attachment) => attachment
  })]);
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry,
    catalog: new HostToolCatalog(),
    skillMcpGateway: { revision: () => "assigned" },
    recordRuntimeEvent: (event) => events.push(event)
  });
  const prepared = await service.prepareSession("host-tools-only", {
    actorId: "agent:investor", sessionId: "session:1"
  });
  assert.deepEqual(prepared.providerAttachment.mcpServers, {});
  assert.equal(events[0].stage, "provider-materialization");
  assert.equal(events[0].status, "success");
});

test("Host Tool Catalog dispatches by tool name without Provider knowledge", async () => {
  const catalog = new HostToolCatalog([{
    id: "collaboration",
    tools: [{
      name: "corptie_agents_discover",
      inputSchema: {
        type: "object", properties: { status: { type: "string" } },
        additionalProperties: false
      }
    }],
    execute: (input) => ({ actorId: input.actorId, arguments: input.arguments })
  }]);
  assert.deepEqual(await catalog.execute({
    actorId: "agent-one",
    tool: "corptie_agents_discover",
    arguments: { status: "available" }
  }), {
    actorId: "agent-one",
    arguments: { status: "available" }
  });
  await assert.rejects(
    () => catalog.execute({ tool: "unknown" }),
    (error) => error.code === "HOST_TOOL_UNSUPPORTED"
  );
});

test("Host Tool Catalog exposes contracts independently of resource operation authorization", async () => {
  const catalog = new HostToolCatalog([{
    id: "platform",
    tools: [{ name: "corptie_platform_agents_list" }],
    authorize: ({ actorId }) => actorId === "assistant",
    execute: () => ({ ok: true })
  }]);

  for (const sessionKind of ["assistantChat", "projectChat", "worker"]) {
    assert.deepEqual(catalog.definitions({ actorId: "ordinary-agent", metadata: { sessionKind } })
      .map((tool) => tool.name), ["corptie_platform_agents_list"]);
  }
  assert.deepEqual(catalog.definitions({ actorId: "assistant" }).map((tool) => tool.name), [
    "corptie_platform_agents_list"
  ]);
  await assert.rejects(
    () => catalog.execute({ actorId: "ordinary-agent", tool: "corptie_platform_agents_list" }),
    (error) => error.code === "SESSION_TOOL_FORBIDDEN"
  );
  assert.deepEqual(
    await catalog.execute({ actorId: "assistant", tool: "corptie_platform_agents_list" }),
    { ok: true }
  );
});

test("Codex Provider attaches the authenticated MCP without a second tool catalog", () => {
  const mapped = codexToolHostAttachment({
    actorId: "agent-one",
    tools: [{ name: "corptie_agents_discover" }]
  }, { developerInstructions: "Provider runtime instructions" });

  assert.equal(mapped.dynamicToolAgentId, "agent-one");
  assert.equal(mapped.dynamicTools, undefined);
  assert.equal(mapped.developerInstructions, "Provider runtime instructions");
});

test("Codex and Claude Provider adapters configure assigned Skill MCP dependencies", () => {
  const attachment = {
    actorId: "agent-compound",
    tools: [],
    mcpServers: {
      compound_tools: {
        type: "stdio",
        command: "node",
        args: ["/runtime/skills/compound/server.mjs"],
        cwd: "/runtime/skills/compound"
      }
    }
  };
  const codex = codexToolHostAttachment(attachment, {
    config: { mcp_servers: { corptie: { command: "corptie-mcp" } } }
  });
  assert.equal(codex.config.mcp_servers.compound_tools.command, "node");
  assert.equal(codex.config.mcp_servers.compound_tools.type, "stdio");
  assert.equal(codex.config.mcp_servers.corptie.command, "corptie-mcp");

  const claude = claudeToolHostAttachment(attachment, {
    mcpServers: { corptie: { type: "stdio", command: "corptie-mcp" } }
  });
  assert.equal(claude.mcpServers.compound_tools.type, "stdio");
  assert.equal(claude.mcpServers.compound_tools.cwd, "/runtime/skills/compound");
  assert.equal(claude.mcpServers.corptie.command, "corptie-mcp");
});

test("Tool Host keeps Provider-native MCP bindings stable for assigned Skill MCP dependencies", async () => {
  const calls = [];
  const registry = new AgentProviderRegistry([provider("hosted", [
    AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH,
    AGENT_PROVIDER_CAPABILITIES.SKILL_MCP_DEPENDENCIES
  ], {
    attachTools(attachment) { calls.push(attachment); return attachment; }
  })]);
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry,
    catalog: new HostToolCatalog(),
    skillMcpGateway: {
      revision: () => "assigned",
      definitions: async () => [{ name: "assigned_tool", inputSchema: { type: "object" } }]
    }
  });
  const prepared = await service.prepareSession("hosted", { actorId: "agent-compound" });
  assert.deepEqual(calls[0].mcpServers, {});
  assert.deepEqual(prepared.providerAttachment.mcpServers, {});
});

test("Claude Provider maps the common attachment to MCP, skills, and project settings", () => {
  const provider = createClaudeAcpProvider({}, { attachTools: () => ({}) });
  assert.ok(provider.descriptor.capabilities.includes(AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH));

  const mapped = claudeToolHostAttachment({
    actorId: "agent-claude",
    tools: [{ name: "corptie_agents_discover" }]
  }, {
    mcpServers: { corptie: { type: "stdio", command: "node" } },
    plugins: [{ type: "local", path: "/runtime/corptie-plugin", skipMcpDiscovery: true }],
    systemPrompt: { type: "preset", preset: "claude_code", append: "Stable Agent identity: agent-claude" }
  });

  assert.equal(mapped.actorId, "agent-claude");
  assert.equal(mapped.mcpServers.corptie.command, "node");
  // Skills are gateway operations, so the attachment must not carry a Provider plugin.
  assert.equal(mapped.plugins, undefined);
  assert.equal(mapped.skills, "all");
  assert.deepEqual(mapped.settingSources, ["user", "project", "local"]);
  assert.deepEqual(mapped.disallowedTools, ["EnterWorktree", "ExitWorktree"]);
  assert.match(mapped.systemPrompt.append, /agent-claude/);
});

test("Claude Provider preserves extra native tool restrictions while reserving Worktree routing for Corptie", () => {
  const mapped = claudeToolHostAttachment({
    actorId: "agent-claude",
    tools: [{ name: "corptie_create_worktree" }]
  }, {
    disallowedTools: ["WebSearch", "EnterWorktree"]
  });

  assert.deepEqual(mapped.disallowedTools, ["EnterWorktree", "ExitWorktree", "WebSearch"]);
});

test("Codex, Claude, and OpenClacky Provider sessions receive the same provider-neutral memory tool contract", async () => {
  const attachments = new Map();
  const providers = ["codex-contract", "claude-contract", "openclacky-contract"].map((id) => provider(
    id,
    [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH],
    {
      attachTools(attachment) {
        attachments.set(id, attachment);
        return { attached: true };
      }
    }
  ));
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry(providers),
    catalog: new HostToolCatalog([{
      id: "memory",
      tools: memoryDynamicTools,
      execute: () => ({})
    }])
  });
  await service.prepareSession("codex-contract", { actorId: "agent:1", sessionId: "session:1" });
  await service.prepareSession("claude-contract", { actorId: "agent:1", sessionId: "session:1" });
  await service.prepareSession("openclacky-contract", { actorId: "agent:1", sessionId: "session:1" });
  const expected = [
    "corptie_memory_search",
    "corptie_memory_get",
    "corptie_memory_list",
    "corptie_memory_remember",
    "corptie_memory_update",
    "corptie_memory_revoke"
  ];
  assert.deepEqual(attachments.get("codex-contract").tools.map((tool) => tool.name), expected);
  assert.deepEqual(attachments.get("claude-contract").tools.map((tool) => tool.name), expected);
  assert.deepEqual(attachments.get("openclacky-contract").tools.map((tool) => tool.name), expected);
  assert.deepEqual(
    attachments.get("claude-contract").tools.map((tool) => tool.inputSchema),
    attachments.get("codex-contract").tools.map((tool) => tool.inputSchema)
  );
});

test("Codex, Claude, and OpenClacky Tool Host attachments receive one platform-admin contract", async () => {
  const attachments = new Map();
  const providers = ["codex-platform", "claude-platform", "openclacky-platform"].map((id) => provider(id, [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH], {
    attachTools(attachment) { attachments.set(id, attachment); return { attached: true }; }
  }));
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry(providers),
    catalog: new HostToolCatalog([{ id: "platform", tools: platformDynamicTools, authorize: ({ actorId }) => actorId === "assistant", execute: () => ({}) }])
  });
  for (const id of ["codex-platform", "claude-platform", "openclacky-platform"]) {
    await service.prepareSession(id, { actorId: "assistant", sessionId: "provider:assistant", sessionKind: "assistantChat" });
  }
  const expected = platformDynamicTools.map((tool) => tool.name);
  for (const id of ["codex-platform", "claude-platform", "openclacky-platform"]) assert.deepEqual(attachments.get(id).tools.map((tool) => tool.name), expected);
});

test("Codex, Claude, OpenClacky and Antigravity receive one provider-neutral Task read and completion contract", async () => {
  const attachments = new Map();
  const ids = ["codex-completion", "claude-completion", "openclacky-completion"];
  const providers = ids.map((id) => provider(id, [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH], {
    attachTools(attachment) { attachments.set(id, attachment); return { attached: true }; }
  }));
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: new AgentProviderRegistry(providers),
    catalog: new HostToolCatalog([{
      id: "task-acceptance", tools: taskAcceptanceDynamicTools, execute: () => ({})
    }])
  });
  for (const id of ids) {
    await service.prepareSession(id, {
      actorId: "agent:worker", sessionId: "provider-session:worker",
      logicalSessionId: "session:worker", sessionKind: "worker",
      projectId: "work:one", workerSessionId: "session:worker"
    });
  }
  const expected = attachments.get(ids[0]).tools;
  assert.ok(expected.some((tool) => tool.name === "corptie_session_get_bound"));
  assert.ok(!expected.some((tool) => tool.name === "corptie_task_complete"));
  for (const id of ids.slice(1)) assert.deepEqual(attachments.get(id).tools, expected);
});

test("Session creation passes a prepared Tool Host attachment without knowing Provider mechanics", async () => {
  const calls = [];
  const capabilities = [
    AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
    AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
  ];
  const registry = new AgentProviderRegistry([provider("hosted", capabilities, {
    attachTools(attachment) {
      return { nativeIdentity: attachment.actorId };
    },
    createSession(input) {
      calls.push(input);
      return { id: "native-session", title: "Created" };
    }
  })]);
  const toolHostService = new ToolHostService({ resolveInvocation: input => input,
    registry,
    catalog: new HostToolCatalog([{
      id: "workspace",
      tools: [{ name: "corptie_list_workspaces" }],
      execute: () => ({})
    }])
  });
  const sessions = new SessionApplicationService({
    registry,
    toolHostService,
    resolveSessionReference: () => null
  });

  await sessions.createSession("hosted", { cwd: "/repo" }, { actorId: "agent-one" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolHost.actorId, "agent-one");
  assert.equal(calls[0].toolHost.providerAttachment.nativeIdentity, "agent-one");
});

test("Session creation requires an existing Agent actorId (no silent actor generation)", async () => {
  const registry = new AgentProviderRegistry([provider("hosted", [
    AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
    AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH
  ], {
    attachTools: (attachment) => ({ nativeIdentity: attachment.actorId }),
    createSession: () => ({ id: "native-session", title: "Created" })
  })]);
  const toolHostService = new ToolHostService({ resolveInvocation: input => input,
    registry,
    catalog: new HostToolCatalog([{ id: "workspace", tools: [{ name: "corptie_list_workspaces" }], execute: () => ({}) }])
  });
  const sessions = new SessionApplicationService({
    registry,
    toolHostService,
    resolveSessionReference: () => null
  });

  await assert.rejects(
    () => sessions.createSession("hosted", { cwd: "/repo" }),
    (error) => error.code === "AGENT_REQUIRED"
  );
});

test('catalog change signal exposes pending desired generation rather than hiding it behind applied version', async () => {
  const record = { desiredVersion: 'new', appliedVersion: 'old', status: 'refreshing' };
  const service = new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: {}, coordinator: {
    store: { getSessionToolCatalogMaterialization: () => record }
  } });
  assert.equal(await service.catalogRevision({ metadata: {
    logicalSessionId: 'logical:one', providerBindingId: 'binding:one'
  } }), 'new:none');
});


test("retired deletion calls stage user confirmation through the fixed gateway without catalog exposure", async () => {
  const calls = [];
  const host = new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: { entry: () => null, execute() { assert.fail("must not execute retired tool"); } },
    requestRetiredChildDiscard: async input => { calls.push(input); return { accepted: false, requiresUserConfirmation: true }; } });
  const metadata = { logicalSessionId: "logical:parent", providerBindingId: "binding:parent" };
  for (const input of [
    { tool: "corptie_collaboration_worker_sessions_delete_child", arguments: { child_worker_session_id: "task:child" } },
    { tool: "corptie_tool_call", arguments: { tool: "corptie_collaboration_worker_sessions_delete_child", arguments: { child_worker_session_id: "task:child" } } }
  ]) {
    const result = await host.execute({ ...input, actorId: "agent:parent", metadata });
    assert.equal(result.requiresUserConfirmation, true);
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[1].arguments.child_worker_session_id, "task:child");
  assert.equal(calls[1].scope.providerBindingId, "binding:parent");
});

test("a delayed tool receipt can complete the same preparation after one refresh", async () => {
  const expected = preparedGenerationRecord();
  let record = { ...expected, status: "refreshing" };
  let refreshes = 0;
  const service = new ToolHostService({
    registry: new AgentProviderRegistry([]), catalog: new HostToolCatalog([]),
    resolveInvocation: input => input,
    coordinator: { store: { getSessionToolCatalogMaterialization: () => record } }
  });
  const prepared = { materialization: { record: expected } };
  const result = await service.confirmPreparedSession(prepared, {
    timeoutMs: 0,
    refresh() {
      refreshes++;
      record = { ...record, status: "applied", appliedVersion: expected.desiredVersion,
        appliedCatalogVersion: expected.desiredCatalogVersion,
        providerReceipt: { appliedExposurePlanHash: expected.exposurePlan.exposurePlanHash } };
    }
  });
  assert.equal(refreshes, 1);
  assert.equal(result.materialization.status, "applied");
  for (const status of ["error", "canceled"]) {
    record = { ...expected, status, lastErrorCode: "TEST_TERMINAL" };
    await assert.rejects(service.confirmPreparedSession(prepared, {
      timeoutMs: 0, refresh: () => assert.fail("terminal records cannot be retried")
    }), { code: "TEST_TERMINAL" });
  }
});

test("a committed receipt during the first store read wakes the gate without polling", async () => {
  const { EventEmitter } = await import("node:events");
  const receiptEvents = new EventEmitter();
  const expected = preparedGenerationRecord();
  let reads = 0;
  const service = new ToolHostService({
    registry: new AgentProviderRegistry([]), catalog: new HostToolCatalog([]),
    coordinator: { receiptEvents, store: {
      getSessionToolCatalogMaterialization() {
        if (++reads === 1) {
          receiptEvents.emit(expected.providerBindingId);
          return { ...expected, status: "refreshing" };
        }
        return { ...expected, status: "applied", appliedVersion: expected.desiredVersion,
          appliedCatalogVersion: expected.desiredCatalogVersion,
          providerReceipt: { appliedExposurePlanHash: expected.exposurePlan.exposurePlanHash } };
      }
    } }
  });
  await service.confirmPreparedSession({ materialization: { record: expected } });
  assert.equal(reads, 2);
  assert.equal(receiptEvents.listenerCount(expected.providerBindingId), 0);
});

test("request and summary Sessions attach the same fixed gateway without materialization IO", async () => {
  const registry = new AgentProviderRegistry([
    provider("hosted", [AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH], {
      attachTools: attachment => attachment.tools
    })
  ]);
  const service = new ToolHostService({
    registry, catalog: new HostToolCatalog([]), coordinator: {},
    resolveInvocation: input => ({ ...input, context: { binding: { delegation: { executionPolicy: "delegated-session" } } } })
  });
  for (const source of ["coordination-request", "coordination-shadow"]) {
    const attached = await service.prepareSession("hosted", { actorId: "role", source });
    assert.equal(attached.providerAttachment, TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS);
  }
  assert.equal(service.prepareGatewayHandoff, undefined);
  assert.equal((await service.observeGeneratedMcpToolsList()).tools, TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS);
  assert.equal(await service.catalogRevision(), "fixed");
});

test("Skill reads preserve direct and gateway outcomes without recording tool-call events", async () => {
  const failure = new Error("Skill unavailable");
  let rejectSkill = false;
  const events = [];
  const host = new ToolHostService({
    resolveInvocation: input => input,
    registry: {},
    catalog: new HostToolCatalog([{
      id: "skills", tools: skillDynamicTools,
      execute: input => {
        if (rejectSkill) throw failure;
        return input.tool;
      }
    }, { id: "other", tools: [{ name: "other_read", inputSchema: { type: "object" } }], execute: () => "ok" }]),
    recordRuntimeEvent: event => events.push(event)
  });
  const metadata = { logicalSessionId: "logical:one", providerBindingId: "binding:one" };
  for (const [tool, args] of [["corptie_skill_search", { intent: "find" }], ["corptie_skill_load", { skill_id: "example" }]]) {
    for (const input of [{ tool, arguments: args }, { tool: "corptie_tool_call", arguments: { tool, arguments: args } }]) {
      rejectSkill = false;
      assert.equal(await host.execute({ ...input, metadata }), tool);
      rejectSkill = true;
      await assert.rejects(host.execute({ ...input, metadata }), error => error === failure);
    }
  }
  assert.deepEqual(events, []);
  assert.equal(await host.execute({ tool: "other_read", metadata }), "ok");
  assert.deepEqual(events.map(event => event.details.tool), ["other_read"]);
});
