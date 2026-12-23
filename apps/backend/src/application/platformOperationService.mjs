import { artifactSource } from "./artifactDynamicTools.mjs";
import { roleToLegacyAgentWire } from "../store/repositories/roleRepository.mjs";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { allowsPlatformCatalog } from "./platformCatalogPermission.mjs";
import { stableJson } from "./platformConfirmationService.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";

const PLATFORM_OPERATIONS = Object.freeze({
  corptie_platform_agents_manage: ["list", "get", "create", "update", "delete"],
  corptie_platform_projects_manage: ["list", "get", "create", "update", "delete"],
  corptie_platform_worker_sessions_manage: ["list", "get", "create", "update", "delete", "dependencies", "add_dependency", "remove_dependency"],
  corptie_platform_sessions_manage: ["list", "get", "create", "interrupt", "resume", "disconnect", "rename", "archive", "pin", "delete", "clear", "restart", "respond_to_approval", "manage_turn_changes", "list_models", "read_account_usage", "read_session_usage", "switch_model", "switch_reasoning", "update_permissions"],
  corptie_platform_artifacts_manage: ["list", "get", "search", "stage", "create", "update_metadata", "publish", "reference", "revoke_reference", "acknowledge_reference", "change_visibility", "supersede", "revoke", "restore_artifact", "verify_integrity", "export", "backup", "restore"],
  corptie_platform_collaboration_manage: ["discover_sessions", "get_session", "create_worker_session", "start_worker"]
});

const PLATFORM_DOMAIN_COVERAGE = Object.freeze([
  { domain: "Agent", tool: "corptie_platform_agents_manage", boundary: "Store Agent resource service" },
  { domain: "Project", tool: "corptie_platform_projects_manage", boundary: "ProjectApplicationService" },
  { domain: "WorkerSession", tool: "corptie_platform_worker_sessions_manage", boundary: "ProjectApplicationService" },
  { domain: "Session", tool: "corptie_platform_sessions_manage", boundary: "SessionApplicationService / AgentProviderRegistry" },
  { domain: "Artifact", tool: "corptie_platform_artifacts_manage", boundary: "ArtifactService" },
  { domain: "Collaboration", tool: "corptie_platform_collaboration_manage", boundary: "CollaborationCore and shared Session lifecycle" },
  { domain: "Workspace", tool: "corptie_workspace_*", boundary: "provider-neutral project workspace service" },
  { domain: "Worktree", tool: "corptie_workspace_*", boundary: "provider-neutral project worktree service" },
  { domain: "Automation", tool: "corptie_scheduled_tasks_manage", boundary: "ScheduledSessionTaskService" },
  { domain: "Memory", tool: "corptie_memory_*", boundary: "MemoryOperationService" },
  { domain: "Skill", tool: "corptie_skill_*", boundary: "SkillRegistryService" },
  { domain: "Service", tool: null, boundary: "read-only service registry; mutation not exposed" },
  { domain: "Settings", tool: null, boundary: "local-user HTTP settings service; model mutation intentionally unavailable" }
]);

const MUTATIONS_REQUIRING_IDEMPOTENCY = new Set(["create", "publish", "reference", "create_worker_session", "start_worker"]);
const CONFIRMED_ARTIFACT_ACTIONS = new Set(["change_visibility", "supersede", "revoke", "revoke_reference", "acknowledge_reference", "export", "backup", "restore"]);

export class PlatformOperationService {
  constructor(options = {}) {
    Object.assign(this, {
      store: options.store, projectService: options.projectService, sessionService: options.sessionService,
      artifactService: options.artifactService,
      confirmationService: options.confirmationService,
      sessionRuntimeReleaseService: options.sessionRuntimeReleaseService ?? null,
      listSessions: options.listSessions ?? ((input) => options.sessionService.listSessions(input)),
      createSession: options.createSession, onEntityChanged: options.onEntityChanged ?? null,
      createWorkerSession: options.createWorkerSession,
      initializeProject: options.initializeProject,
      verifyCreatedProject: options.verifyCreatedProject,
      idFactory: options.idFactory ?? randomUUID, clock: options.clock ?? (() => new Date().toISOString())
    });
    if (!this.store || !this.projectService || !this.sessionService) throw new TypeError("PlatformOperationService requires store, projectService, and sessionService.");
    if (typeof this.createSession !== "function") throw new TypeError("PlatformOperationService requires createSession().");
    if (typeof this.createWorkerSession !== "function") throw new TypeError("PlatformOperationService requires createWorkerSession().");
    this.projectCreationTail = Promise.resolve();
  }

  emitEntityChanged(type, entity, action) { this.onEntityChanged?.(type, { action, entity }); return entity; }
  capabilities() { return { operations: Object.entries(PLATFORM_OPERATIONS).map(([tool, actions]) => ({ tool, actions: [...actions] })), domains: PLATFORM_DOMAIN_COVERAGE }; }
  canAccess({ metadata } = {}) {
    return allowsPlatformCatalog(metadata);
  }

  async execute(input = {}) {
    if (input.tool === "corptie_platform_projects_manage" && input.arguments?.action === "create") {
      const operation = this.projectCreationTail.then(() => this.executeOperation(input));
      this.projectCreationTail = operation.catch(() => {});
      return operation;
    }
    return this.executeOperation(input);
  }

  async executeOperation(input = {}) {
    const binding = await this.store.readPlatformAdminSession({ sessionId: input.sessionId });
    const args = plainObject(input.arguments ?? {}, "arguments");
    if (input.tool === "corptie_platform_capabilities") assertKnown(args, []);
    const action = input.tool === "corptie_platform_capabilities" ? "list" : required(args.action, "action");
    if (["corptie_platform_collaboration_manage", "corptie_platform_sessions_manage"].includes(input.tool)
        && !PLATFORM_OPERATIONS[input.tool].includes(action)) {
      throw unsupported(input.tool, action);
    }
    const requestDigest = digest({ tool: input.tool, action, args });
    const idempotencyKey = optional(args.idempotency_key);
    if (["corptie_platform_artifacts_manage", "corptie_platform_collaboration_manage"].includes(input.tool)
      && MUTATIONS_REQUIRING_IDEMPOTENCY.has(action) && !idempotencyKey) {
      throw coded("IDEMPOTENCY_KEY_REQUIRED", `idempotency_key is required for platform ${action}.`);
    }
    if (idempotencyKey) {
      const prior = await this.store.readPlatformOperationReceipt(binding.actorSessionId, idempotencyKey);
      if (prior) {
        if (prior.request_digest !== requestDigest) throw coded("IDEMPOTENCY_CONFLICT", "idempotency_key is already bound to different platform input.");
        const receipt = JSON.parse(prior.result_json);
        if (input.tool === "corptie_platform_projects_manage" && action === "create") {
          if (typeof this.verifyCreatedProject !== "function") throw coded("PROJECT_INITIALIZATION_UNAVAILABLE", "Project creation receipt verification is unavailable.");
          await this.verifyCreatedProject(receipt.result);
        }
        return { ...receipt, idempotentReplay: true };
      }
    }
    let result;
    if (input.tool === "corptie_platform_projects_manage" && action === "create") {
      return this.#projects(args, async value => {
        // Initialization can await filesystem/Provider work. Recheck the exact
        // Session grant before committing its receipt, including revocation.
        await this.store.readPlatformAdminSession({ sessionId: input.sessionId });
        return this.recordOperation(input, binding, args, requestDigest, idempotencyKey, value);
      });
    }
    switch (input.tool) {
      case "corptie_platform_capabilities": result = this.capabilities(); break;
      case "corptie_platform_agents_manage": result = await this.#roles(args); break;
      case "corptie_platform_projects_manage": result = await this.#projects(args); break;
      case "corptie_platform_worker_sessions_manage": result = await this.#workerSessions(args, binding); break;
      case "corptie_platform_sessions_manage": result = await this.#sessions(args, binding); break;
      case "corptie_platform_artifacts_manage": result = await this.#artifacts(args, binding, input.tool); break;
      case "corptie_platform_collaboration_manage": result = await this.#collaboration(args, binding); break;
      default: throw coded("HOST_TOOL_UNSUPPORTED", `Unsupported Corptie platform tool: ${input.tool}`);
    }
    return this.recordOperation(input, binding, args, requestDigest, idempotencyKey, result);
  }

  async recordOperation(input, binding, args, requestDigest, idempotencyKey, result) {
    const action = input.tool === "corptie_platform_capabilities" ? "list" : args.action;
    const target = receiptTarget(input.tool, args, result);
    const receipt = { ok: true, operation: `${input.tool}.${action}`, actorSessionId: binding.actorSessionId, target, auditId: `platform_operation:${this.idFactory()}`, idempotencyKey, idempotentReplay: false, result };
    await this.store.writePlatformOperationReceipt({actorId: input.actorId, sessionId: input.sessionId,
      receipt, tool:input.tool, action, requestDigest, now:this.clock()});
    return receipt;
  }

  async #roles(args) {
    assertKnown(args, ["action", "agent_id", "name", "description", "system_prompt", "capabilities", "skill_ids", "work_dir", "avatar_path", "idempotency_key"]);
    switch (required(args.action, "action")) {
      case "list": return (await this.store.listRoles()).map(roleToLegacyAgentWire);
      case "get": return found(roleToLegacyAgentWire(await this.store.getRole(required(args.agent_id, "agent_id"))), "AGENT_NOT_FOUND");
      case "create": return this.emitEntityChanged("AgentChanged", roleToLegacyAgentWire(await this.store.createRoleWithRegistrySkills({ name: validateEntityName(required(args.name, "name"), "name", "Role"), description: args.description ?? "", systemPrompt: args.system_prompt ?? "", capabilities: array(args.capabilities), workDir: optional(args.work_dir), avatarPath: optional(args.avatar_path) }, array(args.skill_ids))), "created");
      case "update": {
        if (args.name !== undefined) validateEntityName(args.name, "name", "Role");
        return this.emitEntityChanged("AgentChanged", found(roleToLegacyAgentWire(await this.store.updateRoleWithRegistrySkills(required(args.agent_id, "agent_id"), compact({ name: args.name, description: args.description, systemPrompt: args.system_prompt, capabilities: args.capabilities, workDir: args.work_dir, avatarPath: args.avatar_path }), Array.isArray(args.skill_ids) ? args.skill_ids : null)), "AGENT_NOT_FOUND"), "updated");
      }
      case "delete": { const agentId = required(args.agent_id, "agent_id"); found(await this.store.getAgent(agentId), "AGENT_NOT_FOUND"); await this.store.deleteRole(agentId); this.emitEntityChanged("AgentChanged", { agentId }, "deleted"); return { deleted: true }; }
      default: throw unsupported("Role", args.action);
    }
  }

  async #projects(args, commit) {
    assertKnown(args, ["action", "project_id", "name", "patch", "directory", "git", "maintenance", "agent_id", "provider_id", "idempotency_key"]);
    switch (required(args.action, "action")) {
      case "list": return this.projectService.listProjects();
      case "get": return this.projectService.getProject(required(args.project_id, "project_id"));
      case "create": {
        if (typeof this.initializeProject !== "function") throw coded("PROJECT_INITIALIZATION_UNAVAILABLE", "Complete Project initialization is unavailable; metadata-only creation is forbidden.");
        if (!optional(args.idempotency_key)) throw coded("IDEMPOTENCY_KEY_REQUIRED", "idempotency_key is required for Project creation.");
        if (args.maintenance && !["local","create","remote"].includes(args.maintenance.mode))
          throw coded("INVALID_BRANCH","Publishing requires explicit confirmation from a user client.");
        return this.initializeProject({
          project: { ...plainObject(args.patch ?? {}, "patch"), name: args.name },
          maintenance:args.maintenance,
          directory: args.directory, git: args.git, agentId: args.agent_id, providerId: args.provider_id
        }, { commit });
      }
      case "update": {
        if (args.patch?.name !== undefined) validateEntityName(args.patch.name, "name", "Project");
        return this.projectService.updateProject(required(args.project_id, "project_id"), args.patch ?? {});
      }
      case "delete": await this.projectService.deleteProject(required(args.project_id, "project_id")); return { deleted: true };
      default: throw unsupported("Project", args.action);
    }
  }

  async #workerSessions(args, binding) {
    assertKnown(args, ["action", "worker_session_id", "target_worker_session_id", "project_id", "title", "agent_id", "provider_id", "dependency_type", "patch",
      "logical_session_id", "user_message_event_id", "user_message_sequence", "turn_id", "idempotency_key"]);
    switch (required(args.action, "action")) {
      case "list": return args.project_id ? this.projectService.listWorkerSessionsByProject(args.project_id) : this.projectService.listWorkerSessions();
      case "get": return this.projectService.getWorkerSession(required(args.worker_session_id, "worker_session_id"));
      case "create": {
        const title = validateEntityName(args.title, "title", "Task");
        const authorization = await this.#authorizeWorkerSessionCreation(args, binding);
        const created = await this.createWorkerSession({
          taskInput: {
            ...(args.patch ?? {}),
            projectId: required(args.project_id, "project_id"),
            title,
            mainAgentId: required(args.agent_id, "agent_id")
          },
          providerId: optional(args.provider_id),
          sourceSessionId: binding.logicalSessionId ?? binding.actorSessionId,
          creationContextMessageId: authorization.eventId,
          idempotencyKey: required(args.idempotency_key, "idempotency_key")
        });
        return { ...created.task, session: created.session, start: created.start };
      }
      case "update": {
        if (args.patch?.title !== undefined) validateEntityName(args.patch.title, "title", "Task");
        return this.projectService.updateWorkerSession(required(args.worker_session_id, "worker_session_id"), args.patch ?? {});
      }
      case "delete": await this.projectService.deleteWorkerSession(required(args.worker_session_id, "worker_session_id")); return { deleted: true };
      case "dependencies": return this.projectService.listDependencies(required(args.worker_session_id, "worker_session_id"));
      case "add_dependency": return this.projectService.addDependency(required(args.worker_session_id, "worker_session_id"), required(args.target_worker_session_id, "target_worker_session_id"), args.dependency_type ?? "depends_on");
      case "remove_dependency": await this.projectService.removeDependency(required(args.worker_session_id, "worker_session_id"), required(args.target_worker_session_id, "target_worker_session_id")); return { removed: true };
      default: throw unsupported("WorkerSession", args.action);
    }
  }

  async #sessions(args, binding) {
    assertKnown(args, ["action", "session_id", "agent_id", "provider_id", "worker_session_id", "resource_version", "title", "prompt", "archived", "pinned", "include_archived", "approval", "turn_id", "change_action", "model_id", "reasoning_level", "permissions", "idempotency_key"]);
    const context = {
      source: "platform-session",
      actorId: binding.actorSessionId,
      actorSessionId: binding.actorSessionId,
      idempotencyKey: optional(args.idempotency_key)
    };
    switch (required(args.action, "action")) {
      case "list": { const active = await this.listSessions({ archived: false }); if (args.include_archived !== true) return active; const archived = await this.listSessions({ archived: true }); return [...new Map([...active, ...archived].map((item) => [item.id, item])).values()]; }
      case "get": return this.#storedSession(required(args.session_id, "session_id"));
      case "create": return this.createSession({
        agentId: required(args.agent_id, "agent_id"),
        providerId: required(args.provider_id, "provider_id"),
        workerSessionId: optional(args.worker_session_id),

        title: args.title ?? undefined,
        prompt: optional(args.prompt),
        sourceSessionId: binding.logicalSessionId ?? binding.actorSessionId,
        idempotencyKey: optional(args.idempotency_key)
      });
      case "interrupt": return this.sessionService.interrupt(required(args.session_id, "session_id"), context);
      case "resume": return this.sessionService.resumeSession(required(args.session_id, "session_id"), context);
      case "disconnect": return this.sessionService.disconnectSession(required(args.session_id, "session_id"), context);
      case "rename": return this.sessionService.renameSession(required(args.session_id, "session_id"), args.title, context);
      case "archive": {
        const sessionId = required(args.session_id, "session_id");
        const archived = args.archived !== false;
        const session = found(await this.store.archiveSession(sessionId, archived), "SESSION_NOT_FOUND");
        if (archived) void this.sessionRuntimeReleaseService?.request(session.id, "manual-archive");
        else if (this.sessionRuntimeReleaseService) await this.sessionRuntimeReleaseService.restore(session.id);
        return session;
      }
      case "pin": return found(await this.store.pinSession(required(args.session_id, "session_id"), args.pinned !== false), "SESSION_NOT_FOUND");
      case "delete": return this.sessionService.deleteSession(required(args.session_id, "session_id"), context);
      case "clear": return this.sessionService.clearConversation(required(args.session_id, "session_id"), context);
      case "restart": return this.sessionService.restartSession(required(args.session_id, "session_id"), context);
      case "respond_to_approval": return this.sessionService.respondToApproval(required(args.session_id, "session_id"), args.approval ?? {}, context);
      case "manage_turn_changes": return this.sessionService.manageTurnChanges(required(args.session_id, "session_id"), required(args.turn_id, "turn_id"), required(args.change_action, "change_action"), context);
      case "list_models": return this.sessionService.listModelsForSession(required(args.session_id, "session_id"), context);
      case "read_account_usage": return (await this.#storedUsage(required(args.session_id, "session_id"))).account;
      case "read_session_usage": return (await this.#storedUsage(required(args.session_id, "session_id"))).context;
      case "switch_model": return this.sessionService.switchModel(required(args.session_id, "session_id"), required(args.model_id, "model_id"), context);
      case "switch_reasoning": return this.sessionService.switchReasoning(required(args.session_id, "session_id"), required(args.reasoning_level, "reasoning_level"), context);
      case "update_permissions": return this.sessionService.updatePermissions(required(args.session_id, "session_id"), args.permissions ?? {}, context);
      default: throw unsupported("Session", args.action);
    }
  }

  async #artifacts(args, binding, tool) {
    assertKnown(args, ["action", "project_id", "artifact_id", "reference_id", "title", "summary", "source", "filename", "query", "limit", "offset", "version", "visibility", "scope", "kind", "category_path", "tags", "aliases", "keywords", "kinds", "category_prefix", "bound_session_id", "repository_locator", "mime_type", "approval_status", "session_id", "relation", "required", "version_policy", "reason", "source_path", "destination_path", "confirmation_id", "confirmed_repository_write", "confirmed_overwrite", "include_revoked", "idempotency_key"]);
    if (!this.artifactService) throw coded("PLATFORM_ARTIFACTS_UNAVAILABLE", "Artifact platform service is unavailable.");
    const projectId = required(args.project_id, "project_id");
    const context = { kind: "platform_admin", actorId: binding.actorSessionId, sessionId: binding.actorSessionId, projectId };
    const action = required(args.action, "action");
    if (args.source_path !== undefined && action !== "restore") throw coded("UNKNOWN_FIELD", "Only restore accepts source_path.");
    if (CONFIRMED_ARTIFACT_ACTIONS.has(action) || (action === "create" && args.visibility === "repository_tracked")) {
      if (!this.confirmationService) throw coded("PLATFORM_CONFIRMATION_UNAVAILABLE", "Server confirmation service is unavailable.");
      await this.confirmationService.consume({ confirmationId: args.confirmation_id, actorSessionId: binding.actorSessionId, tool, arguments: args });
    }
    switch (action) {
      case "list": return { artifacts: await this.artifactService.list(context, { includeRevoked: args.include_revoked }) };
      case "get": return this.artifactService.get(context, required(args.artifact_id, "artifact_id"), { version: args.version, offset: args.offset, limit: args.limit });
      case "search": return this.artifactService.search(context, required(args.query, "query"), { limit: args.limit, scope: args.scope, kinds: args.kinds, categoryPrefix: args.category_prefix, tags: args.tags });
      case "create": return this.artifactService.create(context, artifactCreateInput(args, args.visibility === "repository_tracked"));
      case "update_metadata": return this.artifactService.updateMetadata(context, required(args.artifact_id, "artifact_id"), { title: args.title, summary: args.summary, kind: args.kind, categoryPath: args.category_path, tags: args.tags, aliases: args.aliases, keywords: args.keywords });
      case "stage": return this.artifactService.stageFile(context, required(args.filename, "filename"));
      case "publish": return this.artifactService.publishVersion(context, required(args.artifact_id, "artifact_id"), { ...artifactSource(args), idempotencyKey: args.idempotency_key, summary: args.summary, mimeType: args.mime_type, approvalStatus: args.approval_status });
      case "reference": return this.artifactService.createReference(context, required(args.artifact_id, "artifact_id"), { sessionId: args.session_id, relation: args.relation, required: args.required, versionPolicy: args.version_policy, version: args.version });
      case "revoke_reference": return this.artifactService.revokeReference(context, required(args.reference_id, "reference_id"), required(args.reason, "reason"));
      case "acknowledge_reference": return this.artifactService.acknowledgePendingReference(context, required(args.reference_id, "reference_id"));
      case "change_visibility": return this.artifactService.changeVisibility(context, required(args.artifact_id, "artifact_id"), required(args.visibility, "visibility"), { confirmed: true });
      case "supersede": return this.artifactService.supersede(context, required(args.artifact_id, "artifact_id"));
      case "revoke": return this.artifactService.revokeArtifact(context, required(args.artifact_id, "artifact_id"), required(args.reason, "reason"));
      case "restore_artifact": return this.artifactService.restoreArtifact(context, required(args.artifact_id, "artifact_id"));
      case "verify_integrity": { const artifact = await this.store.getArtifact(required(args.artifact_id, "artifact_id")); if (!artifact || artifact.projectId !== projectId) throw coded("ARTIFACT_NOT_FOUND", "Artifact not found in the selected Project."); return this.artifactService.verifyIntegrity(artifact.artifactId); }
      case "export": assertAbsolute(args.destination_path, "destination_path"); return this.artifactService.exportArtifact(context, required(args.artifact_id, "artifact_id"), { version: args.version, destinationPath: args.destination_path, confirmed: true, confirmedRepositoryWrite: args.confirmed_repository_write === true, confirmedOverwrite: args.confirmed_overwrite === true });
      case "backup": assertAbsolute(args.destination_path, "destination_path"); return this.artifactService.backupProject(context, { destinationPath: args.destination_path, confirmed: true });
      case "restore": assertAbsolute(args.source_path, "source_path"); return this.artifactService.restoreProject(context, { sourcePath: args.source_path, confirmed: true });
      default: throw unsupported("Artifact", action);
    }
  }

  async #collaboration(args, binding) {
    assertKnown(args, ["action", "session_id", "project_id", "agent_id", "worker_session_id", "resource_version", "title", "priority", "provider_id",
      "logical_session_id", "user_message_event_id", "user_message_sequence", "turn_id", "idempotency_key"]);
    switch (required(args.action, "action")) {
      case "discover_sessions": return { sessions: await this.store.listPlatformSessionDescriptors(args.project_id ?? null, args.agent_id ?? null) };
      case "get_session": return found(await this.store.getPlatformSessionDescriptor(required(args.session_id, "session_id")), "SESSION_NOT_FOUND");
      case "create_worker_session": {
        if (Object.hasOwn(args, "acceptance_criteria")) {
          throw coded("INVALID_INPUT", "Task definition fields have been removed.", 400);
        }
        const authorization = await this.#authorizeWorkerSessionCreation(args, binding);
        const projectId = required(args.project_id, "project_id");
        found(await this.store.getProject(projectId), "PROJECT_NOT_FOUND");
        const agentId = required(args.agent_id, "agent_id");
        found(await this.store.getAgent(agentId), "AGENT_NOT_FOUND");
        const created = await this.createWorkerSession({
          taskInput: {
            projectId,
            title: required(args.title, "title"),
            priority: args.priority ?? "medium",
            mainAgentId: agentId
          },
          providerId: optional(args.provider_id),
          sourceSessionId: binding.logicalSessionId ?? binding.actorSessionId,
          creationContextMessageId: authorization.eventId,
          idempotencyKey: required(args.idempotency_key, "idempotency_key")
        });
        return { ...created.task, session: created.session, start: created.start };
      }
      case "start_worker": {
        return this.createSession({
          agentId: required(args.agent_id, "agent_id"),
          providerId: required(args.provider_id, "provider_id"),
          workerSessionId: required(args.worker_session_id, "worker_session_id"),

          title: optional(args.title),
          prompt: null,
          sourceSessionId: binding.logicalSessionId ?? binding.actorSessionId,
          idempotencyKey: required(args.idempotency_key, "idempotency_key")
        });
      }
      default: throw unsupported("Collaboration", args.action);
    }
  }

  #authorizeWorkerSessionCreation(args, binding) {
    return this.store.authorizePlatformWorkerSessionCreation({
      providerSessionId: binding.actorSessionId,
      expectedLogicalSessionId: binding.logicalSessionId ?? binding.actorSessionId,
      logicalSessionId: args.logical_session_id,
      userMessageEventId: args.user_message_event_id,
      userMessageSequence: args.user_message_sequence,
      turnId: args.turn_id
    });
  }

  #storedSession(id) { return this.store.readPlatformStoredSession(id); }
  #storedUsage(id) { return this.store.readPlatformStoredUsage(id); }
}

function artifactCreateInput(args, confirmedRepositoryTracked) { return { title: args.title, summary: args.summary, ...artifactSource(args), idempotencyKey: args.idempotency_key, visibility: args.visibility, scope: args.scope, kind: args.kind, categoryPath: args.category_path, tags: args.tags, aliases: args.aliases, keywords: args.keywords, boundSessionId: args.bound_session_id, repositoryLocator: args.repository_locator, confirmedRepositoryTracked, mimeType: args.mime_type, approvalStatus: args.approval_status }; }
function receiptTarget(tool, args, result) {
  const type = tool.includes("artifacts") ? "Artifact" : tool.includes("collaboration") ? "Collaboration" : tool.includes("worker_sessions") ? "WorkerSession" : tool.includes("sessions") ? "Session" : tool.includes("projects") ? "Project" : tool.includes("agents") ? "Agent" : "Platform";
  const createdId = result?.artifact?.artifactId ?? result?.artifactId ?? result?.task?.id
    ?? result?.confirmation?.confirmationId ?? result?.agentId ?? result?.id ?? null;
  const requestedId = type === "Artifact"
    ? (args.artifact_id ?? args.reference_id ?? args.project_id)
    : type === "Session" ? args.session_id
      : type === "WorkerSession" ? args.worker_session_id
        : type === "Project" ? args.project_id
          : type === "Agent" ? args.agent_id
            : (args.session_id ?? args.worker_session_id ?? args.project_id);
  const version = result?.ownershipRevision ?? result?.ownership_revision ?? result?.resourceVersion ?? result?.resource_version ?? result?.version?.version ?? null;
  return { type, id: createdId ?? requestedId ?? null, version };
}
function digest(value) { return createHash("sha256").update(stableJson(value)).digest("hex"); }
function required(value, field) { const text = typeof value === "string" ? value.trim() : ""; if (!text) throw coded("INVALID_INPUT", `${field} is required.`); return text; }
function optional(value) { const text = typeof value === "string" ? value.trim() : ""; return text || null; }
function array(value) { return Array.isArray(value) ? value : []; }
function compact(value) { return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)); }
function plainObject(value, field) { if (!value || typeof value !== "object" || Array.isArray(value)) throw coded("INVALID_INPUT", `${field} must be an object.`); return value; }
function assertKnown(input, fields) { const allowed = new Set(fields); const unknown = Object.keys(input).find((key) => !allowed.has(key)); if (unknown) { const error = coded("UNKNOWN_FIELD", `Unknown field: ${unknown}`); error.field = unknown; throw error; } }
function assertAbsolute(value, field) { const path = required(value, field); if (!isAbsolute(path)) throw coded("INVALID_PATH", `${field} must be an absolute local path.`); return path; }
function found(value, code) { if (value) return value; throw coded(code, code.replaceAll("_", " ").toLowerCase()); }
function unsupported(domain, action) { return coded("INVALID_ACTION", `Unsupported ${domain} action: ${action}`); }
function coded(code, message) { const error = new Error(message); error.code = code; return error; }
