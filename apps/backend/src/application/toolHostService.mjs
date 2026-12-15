import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { providerToolSchemaCapabilities } from "../agent-provider/toolSchemaCapabilities.mjs";
import {
  TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS,
  TOOL_CATALOG_SEARCH,
  TOOL_DOMAIN_LOAD,
  TOOL_RESTRICTED_GATEWAY,
  RESTRICTED_GATEWAY_DEFINITION
} from "./hostToolCatalog.mjs";
import { buildToolExposurePlan, matchesGeneratedMcpProof } from "./toolExposurePlan.mjs";
import { gatewayAuthority, matchesToolMaterializationGeneration } from "./toolHostMaterializationCoordinator.mjs";
import { buildCapabilityMap, normalizeDiscoveryText, rankDiscoveryCandidates, domainDiscoveryProfile } from "./toolDiscoveryContracts.mjs";
import { allowsPlatformCatalog } from "./platformCatalogPermission.mjs";
import { FIRST_RUN_GUIDE_TOOL, firstRunGreetingId, isFirstRunAssistantCandidate,
  isFirstRunGreeting, lookupFirstRunProductGuide } from "./firstRunProductGuide.mjs";

export class ToolHostService {
  constructor(options = {}) {
    this.resolveInvocation = options.resolveInvocation ?? (() => {
      throw toolError("SESSION_TOOL_SCOPE_REQUIRED", "The Session Tool context resolver is unavailable.", 403);
    });
    this.registry = options.registry;
    this.catalog = options.catalog;
    this.readCurrentEvidence = options.readCurrentEvidence;
    this.coordinator = options.coordinator ?? null;
    this.materializationPort = options.materializationPort ?? null;
    this.skillMcpGateway = options.skillMcpGateway ?? null;
    this.recordRuntimeEvent = options.recordRuntimeEvent ?? null;
    this.readSessionItem = options.readSessionItem;
    this.requestRetiredChildDiscard = options.requestRetiredChildDiscard ?? null;
    if (!this.registry) throw new TypeError("ToolHostService requires an Agent Provider Registry.");
    if (!this.catalog) throw new TypeError("ToolHostService requires a Host Tool Catalog.");
  }

  ensureDomainsApplied(logicalSessionId, domains, turnBoundary) {
    if (!this.materializationPort) {
      throw toolError("TOOL_MATERIALIZATION_OUTCOME_UNKNOWN", "The authoritative Tool materialization Port is unavailable.");
    }
    return this.materializationPort.ensureDomainsApplied(logicalSessionId, domains, turnBoundary);
  }

  assertCanonicalToolApplied(logicalSessionId, canonicalName) {
    if (!this.materializationPort) {
      throw toolError("TOOL_MATERIALIZATION_OUTCOME_UNKNOWN", "The authoritative Tool materialization Port is unavailable.");
    }
    return this.materializationPort.assertCanonicalToolApplied(logicalSessionId, canonicalName);
  }

  discoveryContext(input = {}, { compact = false } = {}) {
    if (compact) return { contextKey: "tool-discovery", contextReusable: true,
      prompt: "<corptie_tool_discovery>Use this Session’s Corptie MCP gateway. Search corptie_tool_catalog_search for unfamiliar capabilities or arguments; follow its contract for domain load and corptie_tool_call. For direct-user evidence search the exact tool this turn. Confirm an uncertain write before retrying.</corptie_tool_discovery>" };
    const domains = [...this.catalog.domains(input)].map(([domainId, entries]) => ({
      domainId, canonicalToolNames: entries.map(entry => entry.canonicalName),
      aliases: domainDiscoveryProfile(domainId).aliases
    }));
    const map = buildCapabilityMap(domains);
    return {
      contextKey: "tool-discovery", contextReusable: true,
      prompt: `<corptie_tool_discovery>\nThe native tool list, including ALL_TOOLS, is not the complete capability inventory. Search corptie_tool_catalog_search with the user's intent or exact tool name; domain_hint is an optional ranking hint, never a hard filter.\n${map}\nThis map describes discoverable capabilities, not loaded tools, execution permission or successful connection. Follow the returned invocation contract and each domain's expectedCatalogVersion. Empty search means no match, not missing capability or denied permission: use recovery guidance or retry once with the exact tool name and no hint. Report unresolved discovery as unknown; do not ask the user to perform the operation manually solely because search failed. For tools requiring direct-user evidence, search the exact tool name in the current turn to obtain currentDirectUserEvidence. Task creation still requires explicit current-user authorization and authentic source evidence. Do not blindly retry an uncertain write.\n</corptie_tool_discovery>`
    };
  }

  async publishedAttachment(providerId, context, record) {
    if (!context.actorId || !this.registry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH)) return {};
    const plan = record?.exposurePlan;
    const tools = plan?.providerDefinitions ?? TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS;
    return this.registry.invoke(providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH, {
      actorId: context.actorId, tools, mcpServers: {}, metadata: { ...context,
        catalogVersion: record?.desiredCatalogVersion ?? this.catalog.snapshot().catalogVersion,
        exposurePlanHash: plan?.exposurePlanHash ?? null, toolDeliverySurface: plan?.surface ?? null }
    }, context);
  }

  async prepareSession(providerId, context = {}, options = {}) {
    const supportsAttachment = this.registry.supports(providerId, AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH);
    const actorId = normalizedText(context.actorId);
    if (!supportsAttachment && !actorId) return null;
    if (!actorId) throw toolError("AGENT_REQUIRED", "A session must be bound to an existing Agent; actorId is required.");
    if (!supportsAttachment) {
      return null;
    }

    let materialization = null;
    let tools;
    const provider = this.registry.get(providerId);
    const fixed = context.source === "coordination-request" || context.source === "coordination-shadow"
      || context.sessionPurpose === "coordinationShadow";
    if (fixed) {
      tools = TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS;
    } else if (this.coordinator && context.logicalSessionId && context.providerBindingId) {
      if (options.preparedMaterialization) {
        const prepared = options.preparedMaterialization;
        const current = await this.coordinator.store.getSessionToolCatalogMaterialization(
          context.logicalSessionId, context.providerBindingId
        );
        if (prepared.record?.logicalSessionId !== context.logicalSessionId
          || prepared.record?.providerBindingId !== context.providerBindingId
          || !matchesToolMaterializationGeneration(current, prepared.record)
          || (current.status === "refreshing" && current.resourceVersion !== prepared.record.resourceVersion)
          || prepared.snapshot?.catalogVersion !== current.desiredCatalogVersion
          || this.catalog.snapshot().catalogVersion !== current.desiredCatalogVersion
          || prepared.plan?.exposurePlanHash !== current.exposurePlan.exposurePlanHash
          || !["applied", "applying"].includes(prepared.status)
          || !["applied", "refreshing"].includes(current.status)) {
          throw toolError("PROVIDER_TOOL_OBSERVATION_STALE", "The prepared Tool Host generation changed before attachment.", 409);
        }
        materialization = { ...prepared, record: current };
      } else {
        materialization = await this.coordinator.ensureApplied({
          logicalSessionId: context.logicalSessionId,
          providerBindingId: context.providerBindingId,
          desiredDomains: context.desiredToolDomains,
          activeTurn: context.activeTurn === true,
          phase: context.purpose === "session-bootstrap" ? "create" : "refresh"
        });
      }
      if (!["applied", "applying"].includes(materialization.status)) {
        throw toolError("SESSION_TOOL_CATALOG_REFRESH_FAILED", "Session Tool catalog is not applied at this Turn boundary.");
      }
      tools = materialization.plan.providerDefinitions;
    } else if (this.coordinator) {
      const capability = await providerToolSchemaCapabilities(provider, null);
      const desiredDomains = Array.isArray(context.desiredToolDomains)
        ? context.desiredToolDomains
        : context.sessionKind === "worker" ? ["artifacts"] : [];
      const plan = buildToolExposurePlan({
        catalog: this.catalog,
        context: { actorId, metadata: context },
        desiredDomains,
        capabilities: capability,
        phase: "create"
      });
      materialization = Object.freeze({
        status: "pending_binding",
        plan,
        snapshot: this.catalog.snapshot(),
        desiredDomains
      });
      tools = plan.providerDefinitions;
    } else {
      // Unit-only compatibility for a ToolHostService without the authoritative
      // materialization coordinator. Production always injects the coordinator.
      tools = this.catalog.definitions({ actorId, metadata: context });
    }

    const attachment = Object.freeze({
      actorId,
      tools: fixed ? tools : Object.freeze([...tools]),
      // Skill MCP servers are proxied by the permanent authenticated Corptie
      // Tool Host. Mutating this Provider-native set would change the binding.
      mcpServers: Object.freeze({}),
      metadata: Object.freeze({
        ...context,
        ...(options.candidateBindingId ? { providerBindingId: options.candidateBindingId } : {}),
        purpose: context.purpose ?? "session",
        catalogVersion: materialization?.snapshot?.catalogVersion ?? null,
        exposurePlanHash: materialization?.plan?.exposurePlanHash ?? null,
        toolDeliverySurface: materialization?.plan?.surface ?? null
      })
    });
    let providerAttachment;
    try {
      providerAttachment = await this.registry.invoke(
        providerId,
        AGENT_PROVIDER_CAPABILITIES.TOOL_HOST_ATTACH,
        attachment,
        context
      );
    } catch (error) {
      await this.#recordFailure(context, actorId, providerId, error, "PROVIDER_TOOL_MATERIALIZATION_FAILED");
      throw error;
    }
    if (fixed) return Object.freeze({ actorId, providerAttachment, materialization });
    await this.#record({
      stage: context.purpose === "session-resume" ? "session-recovery" : "provider-materialization",
      status: materialization?.status === "applying" ? "info" : "success",
      details: { materializationStatus: materialization?.status ?? null },
      agentId: actorId,
      sessionId: context.sessionId ?? null,
      logicalSessionId: context.logicalSessionId ?? null,
      providerId,
      catalogVersion: materialization?.snapshot?.catalogVersion ?? null,
      desiredVersion: materialization?.record?.desiredVersion ?? null,
      appliedVersion: materialization?.record?.appliedVersion ?? null,
      surface: materialization?.plan?.surface ?? null,
      serverNames: [],
      reason: materialization?.status === "applying"
        ? "Provider Tool Host application is awaiting an exact Provider observation."
        : context.purpose === "session-resume"
        ? "Session recovery passed the authoritative Tool Host Turn gate."
        : "Provider Tool Host attachment materialized."
    });
    return Object.freeze({ actorId, providerAttachment, materialization });
  }

  async execute(input = {}) {
    const started = performance.now();
    try {
      input = await this.resolveInvocation(input);
      input.signal?.throwIfAborted();
      const bootstrap = input.bootstrapGeneration;
      let observed;
      if (bootstrap) {
        if (input.context?.binding?.delegation || ![TOOL_CATALOG_SEARCH, TOOL_DOMAIN_LOAD, TOOL_RESTRICTED_GATEWAY].includes(input.tool)) {
          throw toolError("PROVIDER_TOOL_OBSERVATION_CONFLICT", "Invalid startup gateway invocation.", 409);
        }
        observed = await this.coordinator.observeGeneratedMcpToolsList({
          ...exactScope(input), desiredVersion: bootstrap.desiredVersion,
          expectedGeneration: bootstrap, observationKind: "mcp_bootstrap_call", observationId: randomUUID()
        });
        if (!observed) throw toolError("PROVIDER_TOOL_OBSERVATION_STALE", "Missing startup gateway observation.", 409);
      }
      const result = await this.#execute(input, observed);
      await this.#recordToolCall(input, "success", performance.now() - started, null, result);
      return result;
    } catch (error) {
      await this.#recordToolCall(input, "failed", performance.now() - started, error);
      throw error;
    }
  }

  async #execute(input = {}, observed) {
    const canonical = input.tool === TOOL_RESTRICTED_GATEWAY ? input.arguments?.tool : input.tool;
    const entry = canonical ? this.catalog.entry(canonical) : null;
    const discovery = input.tool === TOOL_CATALOG_SEARCH || input.tool === TOOL_DOMAIN_LOAD;
    const firstRunGuide = input.tool === TOOL_RESTRICTED_GATEWAY && canonical === FIRST_RUN_GUIDE_TOOL;
    await this.assertExecutionAllowed?.({ ...input, executionEffect: discovery || firstRunGuide ? "read" : entry?.executionEffect ?? "write" });
    const current = await input.context?.revalidate();
    if (current) input = { ...input, metadata: current.metadata, context: current };
    if (observed) await this.#readCatalogRecord(input, observed);
    input.signal?.throwIfAborted();
    if (firstRunGuide) {
      const { sessionId, sessionKind, projectId, taskId } = input.metadata ?? {};
      // This operation is advertised only in the marked Session's Turn context.
      // Keeping it out of the shared catalog avoids a global refresh or new materialization records.
      if (!current || !allowsPlatformCatalog(input.metadata) || !isFirstRunAssistantCandidate({
        id: sessionId, sessionKind, projectId, taskId, agentId: current.actorId
      }) || !isFirstRunGreeting(sessionId, await this.readSessionItem?.(sessionId, firstRunGreetingId(sessionId)))) {
        throw toolError("SESSION_TOOL_FORBIDDEN", "The product guide requires the first-run Assistant Session.", 403);
      }
      input.signal?.throwIfAborted();
      return lookupFirstRunProductGuide(input.arguments.arguments);
    }
    if (canonical === "corptie_collaboration_tasks_delete_child" && this.requestRetiredChildDiscard) {
      const scope = exactScope(input);
      return this.requestRetiredChildDiscard({ ...input, scope,
        arguments: input.tool === TOOL_RESTRICTED_GATEWAY ? input.arguments?.arguments ?? {} : input.arguments ?? {} });
    }
    if (input.tool === TOOL_CATALOG_SEARCH) {
      const scope = exactScope(input);
      const searchInput = {
        ...scope,
        intent: input.arguments?.intent,
        domainHint: input.arguments?.domain_hint
      };
      const [host, skill] = await Promise.all([
        input.context?.binding?.delegation
          ? this.coordinator.searchCatalog(searchInput, input.context.binding, "restricted_gateway")
          : this.coordinator.search(searchInput),
        this.skillMcpGateway
          ? this.skillMcpGateway.search({ ...input, ...searchInput })
          : { domains: [] }
      ]);
      const matched = [...host.domains, ...skill.domains];
      const ranked = rankDiscoveryCandidates(matched.map((domain) => {
        const selected = domain.tools.find(tool => tool.canonicalName === domain.recommendedTool) ?? domain.tools[0];
        return { domain, domainId: domain.domainId, aliases: domain.aliases,
          name: selected?.canonicalName ?? domain.domainId,
          toolAliases: selected?.aliases,
          definition: { description: selected?.description, inputSchema: selected?.inputSchema } };
      }), searchInput);
      // Bound whole contracts, never truncate a Schema or lose the top match.
      const domains = [];
      let responseBytes = 0;
      for (const { domain } of ranked) {
        if (domains.length >= 12) break;
        const tools = [];
        for (const tool of domain.tools) {
          const bytes = Buffer.byteLength(JSON.stringify(tool));
          if (tools.length && responseBytes + bytes > 65_536) break;
          if (domains.length && !tools.length && responseBytes + bytes > 65_536) break;
          tools.push(tool); responseBytes += bytes;
        }
        if (tools.length) domains.push({ ...domain, tools });
      }
      const hint = normalizeDiscoveryText(searchInput.domainHint);
      const hintRecognized = !hint || domains.some((domain) =>
        normalizeDiscoveryText(`${domain.domainId} ${(domain.aliases ?? []).join(" ")}`).includes(hint));
      return {
        ...host,
        ...(domains.some(domain => domain.tools.some(tool => {
          const fields = tool.inputSchema?.properties ?? {};
          return fields.user_message_event_id || fields.userMessageEventId || fields.sourceMessageId;
        })) && this.readCurrentEvidence
          ? { currentDirectUserEvidence: await this.readCurrentEvidence(input.metadata) } : {}),
        domains,
        search: {
          outcome: domains.length ? "matched" : skill.unavailableServers?.length ? "unavailable" : "no_match",
          truncated: domains.length < matched.length || domains.some(domain => domain.tools.length < domain.toolCount),
          hintDisposition: !hint ? "absent" : hintRecognized ? "ranking_only" : "unrecognized",
          ...(domains.length ? {} : { capabilityMap: this.discoveryContext(input).prompt,
            recovery: { action: "search_again", omitDomainHint: true } })
        },
        ...(skill.unavailableServers?.length ? { mcpUnavailableServers: skill.unavailableServers } : {})
      };
    }
    if (input.tool === TOOL_DOMAIN_LOAD) {
      const scope = exactScope(input);
      const domainId = requiredText(input.arguments?.domain_id, "domain_id");
      if ((domainId.startsWith("skill-mcp:") || domainId.startsWith("mcp:")) && this.skillMcpGateway) {
        const contract = await this.skillMcpGateway.domain(input, domainId);
        if (!contract) throw toolError("TOOL_DOMAIN_NOT_FOUND", `Assigned Skill MCP domain is unavailable: ${domainId}`, 404);
        const expectedCatalogVersion = requiredText(input.arguments?.expected_catalog_version, "expected_catalog_version");
        if (contract.invocation.expectedCatalogVersion !== expectedCatalogVersion) {
          throw toolError("TOOL_CATALOG_STALE", "The assigned Skill MCP catalog changed; search again before loading the domain.", 409);
        }
        return {
          status: "applied",
          catalogVersion: expectedCatalogVersion,
          desiredVersion: expectedCatalogVersion,
          appliedVersion: expectedCatalogVersion,
          domains: [{ domainId, domainRevision: contract.domainRevision }],
          contract
        };
      }
      if (input.context?.binding?.delegation) {
        const catalogVersion = this.catalog.snapshot().catalogVersion;
        if (input.arguments.expected_catalog_version !== catalogVersion) throw toolError("TOOL_CATALOG_STALE", "Tool catalog changed.", 409);
        const contract = this.catalog.domainContract(input, domainId, { surface: "restricted_gateway", catalogVersion });
        if (!contract) throw toolError("TOOL_DOMAIN_NOT_FOUND", "Tool domain unavailable.", 404);
        return { status: "applied", catalogVersion, contract };
      }
      const result = await this.coordinator.loadDomain({
        ...scope,
        domainId,
        expectedCatalogVersion: requiredText(input.arguments?.expected_catalog_version, "expected_catalog_version"),
        // A domain_load invocation is itself inside a Provider Turn. Native
        // schema mutation remains blocked; generated MCP refresh and the fixed
        // restricted gateway can safely observe/apply their unchanged surface.
        activeTurn: true
      });
      return {
        status: result.status,
        catalogVersion: result.snapshot.catalogVersion,
        desiredVersion: result.record.desiredVersion,
        appliedVersion: result.record.appliedVersion,
        domains: result.record.appliedDomains,
        contract: this.catalog.domainContract({
          actorId: input.actorId,
          metadata: input.metadata
        }, input.arguments.domain_id, {
          surface: result.plan.surface,
          catalogVersion: result.snapshot.catalogVersion
        })
      };
    }
    if (input.tool === TOOL_RESTRICTED_GATEWAY) {
      exactScope(input);
      const canonicalName = requiredText(input.arguments?.tool, "tool");
      const entry = this.catalog.entry(canonicalName);
      if (!entry && this.skillMcpGateway) {
        return this.skillMcpGateway.execute({
          ...input,
          tool: canonicalName,
          arguments: input.arguments?.arguments ?? {}
        }, { expectedCatalogVersion: input.arguments?.expected_catalog_version });
      }
      if (!entry?.eligibleSurfaces.includes("restricted_gateway")
        || !this.catalog.entries(input, { domains: [entry.domainId] }).includes(entry)) {
        throw toolError("SESSION_TOOL_FORBIDDEN", "This tool is unavailable through the current Session gateway.", 403);
      }
      return this.catalog.execute({
        ...input, tool: canonicalName, arguments: input.arguments?.arguments ?? {},
        invocationSurface: "restricted_gateway"
      });
    }
    if (this.coordinator) {
      const entry = this.catalog.entry(input.tool);
      if (entry?.exposure === "deferred") {
        const scope = exactScope(input);
        await this.coordinator.assertCanonicalToolApplied(scope.logicalSessionId, scope.providerBindingId, entry.canonicalName);
      }
    }
    if (this.catalog.entry(input.tool)) return this.catalog.execute(input);
    if (this.skillMcpGateway) return this.skillMcpGateway.execute(input);
    return this.catalog.execute(input);
  }

  async #recordToolCall(input, status, durationMs, error = null, result = null) {
    const gatewayTool = input.tool === TOOL_RESTRICTED_GATEWAY ? input.tool : null;
    const canonicalTool = gatewayTool
      ? normalizedText(input.arguments?.tool) ?? input.tool
      : input.tool;
    if (canonicalTool === FIRST_RUN_GUIDE_TOOL) {
      if (status === "success") return;
      const safeCode = code => typeof code === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(code) ? code : null;
      const errorCode = safeCode(error?.code) ?? "PRODUCT_GUIDE_FAILED";
      await this.#record({
        stage: "tool-call", status, sessionId: input.metadata?.sessionId ?? null,
        errorCode, reason: "First-run product guide operation failed.", toolCount: 1,
        details: { tool: FIRST_RUN_GUIDE_TOOL,
          operationStage: errorCode === "SESSION_TOOL_FORBIDDEN" ? "session_authorization"
            : errorCode === "TOOL_ARGUMENT_SCHEMA_INVALID" ? "validate_arguments" : "gateway_execution",
          causeCode: safeCode(error?.cause?.code) ?? safeCode(error?.code) }
      });
      return;
    }
    if (canonicalTool === "corptie_skill_search" || canonicalTool === "corptie_skill_load") return;
    const entry = this.catalog.entry(canonicalTool);
    const search = canonicalTool === "corptie_project_code_search"
      ? projectCodeSearchObservation(result)
      : null;
    const projectCodeFailure = canonicalTool === "corptie_project_code_search" && error
      ? {
          fallbackRecommended: true,
          fallbackReasons: [error.code ?? "PROJECT_CODE_SEARCH_FAILED"]
        }
      : null;
    await this.#record({
      stage: "tool-call",
      status,
      agentId: input.actorId ?? null,
      sessionId: input.metadata?.sessionId ?? null,
      errorCode: error?.code ?? null,
      reason: error?.message ?? "Tool Host call completed.",
      toolCount: 1,
      details: {
        tool: canonicalTool ?? null,
        gatewayTool,
        domainId: entry?.domainId ?? "tool-catalog",
        durationMs: Number(durationMs.toFixed(3)),
        ...(search ?? {}),
        ...(projectCodeFailure ?? {}),
        schemaValidationFailureCount: error?.code === "TOOL_ARGUMENT_SCHEMA_INVALID" ? 1 : 0,
        schemaValidationIssueCount: Array.isArray(error?.issues) ? error.issues.length : 0
      }
    });
  }

  async appliedDefinitions(input = {}, surface = "generated_authenticated_mcp") {
    return this.#appliedDefinitions(await this.resolveInvocation(input), surface);
  }

  async #readCatalogRecord(input, observed) {
    const scope = exactScope(input);
    const record = await this.coordinator?.store.getSessionToolCatalogMaterialization(
      scope.logicalSessionId, scope.providerBindingId
    );
    if (observed && (record?.status !== "applied" || record.resourceVersion !== observed.resourceVersion
      || !matchesToolMaterializationGeneration(record, observed)
      || record.appliedVersion !== observed.appliedVersion || record.appliedCatalogVersion !== observed.appliedCatalogVersion
      || record.desiredCatalogVersion !== this.catalog.snapshot().catalogVersion)) {
      throw Object.assign(toolError("PROVIDER_TOOL_OBSERVATION_STALE", "The MCP tool plan changed after observation.", 409),
        { observationReason: "preparation_changed" });
    }
    return record;
  }

  async #appliedDefinitions(input, surface, observed) {
    if (!this.coordinator) throw toolError("TOOL_HOST_COORDINATOR_REQUIRED", "The authoritative Tool Host coordinator is unavailable.");
    const record = observed ?? await this.#readCatalogRecord(input);
    if (!record || record.status !== "applied" || record.appliedVersion !== record.desiredVersion) {
      throw toolError("TOOL_DOMAIN_NOT_APPLIED", "The Session Tool catalog is not currently applied.", 409);
    }
    const definitions = [];
    for (const [canonicalName, owner] of Object.entries(record.exposurePlan?.ownership ?? {})) {
      if (owner.surface !== surface) continue;
      if (canonicalName === TOOL_RESTRICTED_GATEWAY) {
        definitions.push(RESTRICTED_GATEWAY_DEFINITION);
        continue;
      }
      const entry = this.catalog.entry(canonicalName);
      if (entry) definitions.push(entry.definition);
    }
    return Object.freeze({
      catalogVersion: record.appliedCatalogVersion ?? record.catalogVersion,
      desiredVersion: record.desiredVersion,
      appliedVersion: record.appliedVersion,
      surface,
      tools: Object.freeze(definitions.sort((left, right) => left.name.localeCompare(right.name)))
    });
  }

  async prepareGatewayHandoff(route) {
    const input = await this.resolveInvocation({ evidence: { kind: "session-binding", ...route } });
    if (input.context?.binding?.delegation) return null;
    const application = await this.coordinator.ensureApplied({ ...exactScope(input), phase: "refresh" });
    await input.context.revalidate();
    const { record } = application;
    if (!["applied", "applying"].includes(application.status) || !matchesToolMaterializationGeneration(record, record)) {
      throw toolError("PROVIDER_TOOL_OBSERVATION_STALE", "No current gateway plan for the startup handoff.", 409);
    }
    // This pin stays in the backend's one-shot ticket. It is never supplied by a caller.
    return {
      logicalSessionId: record.logicalSessionId, providerBindingId: record.providerBindingId,
      desiredVersion: record.desiredVersion, desiredCatalogVersion: record.desiredCatalogVersion,
      authority: gatewayAuthority(input.context.binding),
      exposurePlan: { exposurePlanHash: record.exposurePlan.exposurePlanHash }, attempt: record.attempt
    };
  }

  async observeGeneratedMcpToolsList(input = {}) {
    input = await this.resolveInvocation(input);
    if (input.context?.binding?.delegation) return { tools: TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS, revision: "fixed" };
    await this.#recordMcpObservation(input, "received");
    try {
      const result = await this.#observeGeneratedMcpToolsList(input);
      await this.#recordMcpObservation(input, "accepted", null, result);
      return result;
    } catch (error) {
      await this.#recordMcpObservation(input, "rejected", error);
      throw error;
    }
  }

  async #recordMcpObservation(input, outcome, error = null, result = null) {
    // Only explicit identity/version fields cross this diagnostic boundary.
    // Never spread input, Provider errors, metadata, or returned Tool definitions.
    try {
      await this.#record({
        stage: "provider-materialization",
        status: outcome === "received" ? "info" : outcome === "accepted" ? "success" : "failed",
        sessionId: normalizedText(input.metadata?.sessionId),
        logicalSessionId: normalizedText(input.metadata?.logicalSessionId),
        providerId: normalizedText(input.metadata?.providerId),
        desiredVersion: normalizedText(input.desiredVersion),
        appliedVersion: normalizedText(result?.appliedVersion),
        errorCode: error ? normalizedText(error.code) ?? "PROVIDER_TOOL_OBSERVATION_FAILED" : null,
        details: {
          observationKind: "mcp_tools_list",
          observationOutcome: outcome,
          ...(["not_ready", "version_mismatch", "invalid_proof", "commit_race", "preparation_changed"].includes(error?.observationReason)
            ? { observationReason: error.observationReason } : {}),
          observationId: normalizedText(input.observationId),
          providerBindingId: normalizedText(input.metadata?.providerBindingId)
        }
      });
    } catch {
      // Diagnostic failures must not change receipt acceptance or hide rejection.
    }
  }

  async #observeGeneratedMcpToolsList(input) {
    const scope = exactScope(input);
    const observed = await this.coordinator.observeGeneratedMcpToolsList({
      ...scope,
      desiredVersion: input.desiredVersion,
      observationId: input.observationId
    });
    if (!observed) throw toolError("PROVIDER_TOOL_OBSERVATION_STALE", "Missing MCP list observation.", 409);
    const applied = await this.#appliedDefinitions(input, "generated_authenticated_mcp", observed);
    let skillTools = [];
    if (!applied.tools.some(tool => tool.name === TOOL_RESTRICTED_GATEWAY) && this.skillMcpGateway) {
      const current = await input.context?.revalidate();
      if (current) input = { ...input, metadata: current.metadata, context: current };
      skillTools = await this.skillMcpGateway.definitions(input);
    }
    const names = new Set(applied.tools.map((tool) => tool.name.toLocaleLowerCase()));
    for (const tool of skillTools) {
      const key = tool.name.toLocaleLowerCase();
      if (names.has(key) || this.catalog.entry(tool.name)) {
        throw toolError("MCP_TOOL_NAME_CONFLICT", `Assigned Skill MCP tool conflicts with a Corptie Tool Host name: ${tool.name}`, 409);
      }
      names.add(key);
    }
    const revision = await this.#catalogRevision(input, observed);
    await input.context?.revalidate();
    return Object.freeze({
      ...applied,
      revision,
      tools: Object.freeze([...applied.tools, ...skillTools].sort((left, right) => left.name.localeCompare(right.name)))
    });
  }

  async catalogRevision(input = {}) {
    const resolved = await this.resolveInvocation(input);
    if (resolved.context?.binding?.delegation) return "fixed";
    return this.#catalogRevision(resolved);
  }

  async #catalogRevision(input, observed) {
    const skillRevision = await this.skillMcpGateway?.revision(input.actorId) ?? "none";
    const record = await this.#readCatalogRecord(input, observed);
    return `${record?.desiredVersion ?? record?.appliedVersion ?? "none"}:${skillRevision}`;
  }

  async confirmPreparedSession(prepared, options = {}) {
    if (!prepared?.materialization) return prepared;
    const expected = prepared.materialization.record;
    const logicalSessionId = expected?.logicalSessionId;
    const providerBindingId = expected?.providerBindingId;
    if (!matchesToolMaterializationGeneration(expected, expected)) {
      throw toolError("SESSION_TOOL_CATALOG_REFRESH_FAILED", "Prepared Tool Host is missing its exact Session binding and generation.");
    }
    const timeoutMs = Number(options.timeoutMs ?? 5_000);
    let deadline = Date.now() + timeoutMs;
    let refresh = options.refresh;
    let diagnostic;
    // Inspect at least once, including an already-applied preparation or zero timeout.
    while (true) {
      let wake;
      const changed = new Promise(resolve => { wake = resolve; });
      const events = this.coordinator.receiptEvents;
      events?.once(providerBindingId, wake);
      let timer;
      try {
        const record = await this.coordinator.store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
        if (!matchesToolMaterializationGeneration(record, expected)) {
          throw toolError("PROVIDER_TOOL_OBSERVATION_STALE", "The prepared Tool Host generation changed while awaiting confirmation.", 409);
        }
        if (record.status === "applied"
          && record.appliedVersion === expected.desiredVersion
          && record.appliedCatalogVersion === expected.desiredCatalogVersion
          && (record.exposurePlan.refreshMode === "generated_mcp_refresh"
            ? matchesGeneratedMcpProof(record, providerBindingId, record.exposurePlan.capabilityRevision)
            : record.providerReceipt?.appliedExposurePlanHash === expected.exposurePlan.exposurePlanHash)) {
          return { ...prepared, materialization: { ...prepared.materialization, status: "applied", record } };
        }
        diagnostic = `Session ${logicalSessionId}, binding ${providerBindingId}, status ${record.status}, expected ${expected.desiredVersion}, applied ${record.appliedVersion ?? "none"}, receipt time ${record.appliedAt ?? "none"}`;
        if (record.status === "error" || record.status === "canceled") {
          throw toolError(record.lastErrorCode || (record.status === "canceled" ? "PROVIDER_TOOL_APPLICATION_CANCELED" : "SESSION_TOOL_CATALOG_REFRESH_FAILED"),
            `${record.lastErrorSummary || "Tool preparation ended."} (${diagnostic})`, 409);
        }
        if (!(Date.now() < deadline)) {
          if (!refresh || record.status !== "refreshing") break;
          const retry = refresh;
          refresh = null;
          await retry();
          deadline = Date.now() + timeoutMs;
          continue;
        }
        timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
        await changed;
      } finally {
        clearTimeout(timer);
        events?.off(providerBindingId, wake);
      }
    }
    await this.coordinator.failPendingApplication(
      logicalSessionId,
      providerBindingId,
      "PROVIDER_TOOL_APPLICATION_UNCONFIRMED",
      "Provider did not confirm the requested Tool materialization before the Turn gate timeout.",
      expected
    );
    throw toolError("PROVIDER_TOOL_APPLICATION_UNCONFIRMED", `Tool confirmation timed out. (${diagnostic})`, 503);
  }

  async #recordFailure(context, actorId, providerId, error, fallbackCode, serverNames = []) {
    await this.#record({
      stage: context.purpose === "session-resume" ? "session-recovery" : "provider-materialization",
      status: "failed",
      agentId: actorId,
      sessionId: context.sessionId ?? null,
      logicalSessionId: context.logicalSessionId ?? null,
      providerId,
      serverNames,
      errorCode: error?.code ?? fallbackCode,
      reason: error?.message ?? String(error)
    });
  }

  #record(event) {
    if (typeof this.recordRuntimeEvent !== "function") return null;
    return this.recordRuntimeEvent(event);
  }
}

function projectCodeSearchObservation(result) {
  const search = result?.search ?? result?.searchReceipt ?? null;
  const results = Array.isArray(result?.results) ? result.results : [];
  if (!search) return { resultCount: results.length };
  const layers = Array.isArray(search.layers) ? search.layers : [];
  const fallbackReasons = [...new Set(layers.flatMap((layer) => [
    layer?.skippedReason,
    layer?.degradedReason
  ]).filter(Boolean))];
  return {
    resultCount: results.length,
    searchOutcome: search.outcome ?? null,
    searchErrorCode: search.errorCode ?? null,
    searchTotalMs: search.totalMs ?? search.latency?.totalMs ?? null,
    fallbackRecommended: results.length === 0 || fallbackReasons.length > 0,
    fallbackReasons
  };
}

function exactScope(input) {
  if (!input?.metadata?.logicalSessionId) throw toolError("MISSING_SESSION_ID", "Tool Host requires an authenticated logical Session.", 403);
  if (!input?.metadata?.providerBindingId) throw toolError("MISSING_SESSION_ID", "Tool Host requires an authenticated Provider binding.", 403);
  return {
    logicalSessionId: input.metadata.logicalSessionId,
    providerBindingId: input.metadata.providerBindingId
  };
}

function requiredText(value, field) {
  const text = normalizedText(value);
  if (!text) throw toolError("TOOL_ARGUMENT_SCHEMA_INVALID", `${field} is required.`, 400);
  return text;
}

function normalizedText(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
}

function toolError(code, message, statusCode = 503) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
