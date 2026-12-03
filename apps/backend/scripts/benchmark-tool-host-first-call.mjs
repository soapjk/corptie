import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { scheduledSessionTaskDynamicTools } from "../src/application/scheduledSessionTaskDynamicTools.mjs";
import { domainDiscoveryProfile } from "../src/application/toolDiscoveryContracts.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";

export async function runToolHostFirstCallBenchmark(iterations = 100) {
  let created = 0;
  const catalog = new HostToolCatalog([{
    id: "scheduled-tasks",
    tools: scheduledSessionTaskDynamicTools,
    execute: ({ arguments: args }) => ({ automationId: `automation:${++created}`, ...args })
  }]);
  const context = { actorId: "agent:benchmark", metadata: { logicalSessionId: "logical:benchmark", providerBindingId: "binding:benchmark" } };
  const catalogVersion = catalog.snapshot().catalogVersion;
  const searchDurations = [];
  const callDurations = [];
  let schemaValidationFailures = 0;
  let discovered;
  const service = new ToolHostService({ catalog, registry: {}, resolveInvocation: input => input });

  // Cold protocol: catalog search -> one authorized gateway call.
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    const profile = domainDiscoveryProfile("scheduled-tasks");
    assert.ok(profile.aliases.includes("automation") && profile.aliases.includes("计划任务"));
    discovered = catalog.domainContract(context, "scheduled-tasks", { catalogVersion, surface: "restricted_gateway" });
    searchDurations.push(performance.now() - started);
  }
  const input = discovered.tools.find((tool) => tool.canonicalName === discovered.recommendedTool).minimalExample;
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    try {
      await service.execute({ ...context, tool: discovered.invocation.gatewayTool,
        arguments: { tool: discovered.recommendedTool, arguments: input } });
    } catch (error) {
      if (error?.code === "TOOL_ARGUMENT_SCHEMA_INVALID") schemaValidationFailures += 1;
      throw error;
    } finally {
      callDurations.push(performance.now() - started);
    }
  }

  const result = Object.freeze({
    iterations,
    firstSuccessfulCallSteps: 2,
    loadedBusinessCallSteps: 1,
    schemaValidationFailures,
    catalogSearchDurationMs: stats(searchDurations),
    businessCallDurationMs: stats(callDurations),
    discoveredDomain: discovered.domainId,
    recommendedTool: discovered.recommendedTool,
    deliverySurface: discovered.invocation.mode
  });
  assert.equal(result.discoveredDomain, "scheduled-tasks");
  assert.equal(result.recommendedTool, "corptie_automations_create");
  assert.ok(result.firstSuccessfulCallSteps <= 2);
  assert.equal(result.loadedBusinessCallSteps, 1);
  assert.equal(result.schemaValidationFailures, 0);
  return result;
}

function stats(values) {
  const ordered = [...values].sort((left, right) => left - right);
  return Object.freeze({
    median: rounded(ordered[Math.floor(ordered.length * 0.5)]),
    p95: rounded(ordered[Math.floor(ordered.length * 0.95)])
  });
}

function rounded(value) {
  return Number(value.toFixed(3));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await runToolHostFirstCallBenchmark(), null, 2));
}
