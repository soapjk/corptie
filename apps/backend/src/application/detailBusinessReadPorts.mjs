import { pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../agent-provider/contracts.mjs";
import { detailBusinessDate as date } from "./detailBusinessDate.mjs";

const string = (value, limit = 2000) => typeof value === "string" ? value.slice(0, limit) : "";
const id = value => string(value, 512);
const integer = value => Number.isSafeInteger(value) ? value : null;
const ref = (resourceType, value) => ({ resourceType, id: id(value) });
const page = (items, hasMore = false) => ({ items, hasMore });
function safeReference(row) {
  const displayName = row.displayName === row.locator ? "" : string(row.displayName, 512);
  return { resource: ref("contextReference", row.referenceId), displayName,
    targetType: string(row.targetType, 64), status: string(row.status, 64), enabled: row.enabled === true,
    snapshotAt: date(row.snapshotAt), contentHash: string(row.contentHash, 64) };
}
function artifact(row, scope) {
  const references = (row.references ?? []).filter(value => !value.revokedAt
    && (value.sessionId || value.logicalSessionId)
    && (!value.sessionId || value.sessionId === scope.session.id)
    && (!value.logicalSessionId || value.logicalSessionId === scope.logicalSessionId));
  const pinned = references.find(value => value.versionPolicy === "fixed" && value.pinnedVersion)
    ?? references.find(value => value.pinnedVersion);
  const version = integer(pinned?.pinnedVersion ?? row.approvedVersion ?? row.currentVersion);
  const storedHash = row.versions?.find(value => value.version === version)?.contentHash;
  const contentHash = pinned?.pinnedHash ?? storedHash;
  const valid = (contentHash == null || typeof contentHash === "string" && /^[a-f0-9]{64}$/.test(contentHash))
    && (!storedHash || !pinned?.pinnedHash || storedHash === pinned.pinnedHash);
  // Ensure the selected grant survives the card's 20-reference bound.
  const visible = references.slice(0, 20);
  if (pinned && !visible.includes(pinned)) visible[visible.length - 1] = pinned;
  return { resource: ref("artifact", row.artifactId), title: string(row.title, 512), summary: string(row.summary),
    status: string(row.status, 64), visibility: string(row.visibility, 64), version,
    readAvailable: version !== null && valid && (!pinned || Boolean(pinned.referenceId)),
    ...(valid && contentHash ? { contentHash } : {}),
    sourceCreated: row.sourceSessionId === scope.session.id, referenced: references.length > 0,
    references: visible.map(value => ({ resource: ref("artifactReference", value.referenceId),
      required: value.required === true, versionPolicy: string(value.versionPolicy, 64),
      pinnedVersion: integer(value.pinnedVersion),
      pendingVersion: integer(value.pendingVersion),
      resourceVersion: integer(value.resourceVersion) })),
    audit: (row.audit ?? []).slice(0, 20).map(value => ({ id: id(value.auditId), action: string(value.action, 128), createdAt: date(value.createdAt) })) };
}
const durations = value => Object.fromEntries(Object.entries(value ?? {}).filter(([key, duration]) =>
  /^[A-Za-z0-9_.]{1,64}$/.test(key) && typeof duration === "number" && Number.isFinite(duration) && duration >= 0)
  .slice(0, 20).map(([key, duration]) => [key, String(duration)]));

/** Internal read ports, not a new wire schema or a second renderer. No loaders,
 * remote URLs, Artifact bodies, Provider events or arbitrary metadata escape. */
export function createDetailBusinessReadPorts({ databaseStore, references, artifacts, schedules, observability,
  providerRegistry, readWorktree, verificationBudgetService = null, localScheduleActor = { type: "user", id: "user:local-macos" } }) {
  const context = (scope, identity) => ({ kind: "local_user", actorId: identity.principalId
    ?? (identity.deviceId ? `client-device:${identity.deviceId}` : "local-user"), projectId: scope.project?.id });
  const binding = scope => ({ sessionId: scope.session.id, workerSessionId: scope.task?.id ?? null, projectId: scope.project?.id ?? null });
  const ports = {
    focusTasks: { dependencies: ["workerSession", "project", "sessionMetadata"], read: scope =>
      scope.session.sessionKind === "projectChat" && scope.project ? databaseStore.readDetailFocusWorkerSessions(binding(scope)) : page([]) },
    references: { dependencies: ["reference"], read: async scope => {
      const rows = await references.list(scope.session.id);
      return page(rows.slice(0, 20).map(safeReference), rows.length > 20);
    } },
    artifacts: { dependencies: ["artifact", "workerSession", "project"], read: async (scope, identity) => {
      if (!scope.project && !artifacts.listForSession) return page([]);
      const options = { limit: 21, offset: 0, currentProjectOnly: true, logicalSessionId: scope.logicalSessionId };
      const rows = (scope.task || scope.session.sessionKind === "worker" || !scope.project) && artifacts.listForSession ? await artifacts.listForSession(context(scope, identity), scope.session.id, scope.task?.id ?? null, options)
        : scope.task || scope.session.sessionKind === "worker" ? [] : await artifacts.list(context(scope, identity), options);
      return page(rows.slice(0, 20).map(row => artifact(row, scope)), rows.length > 20);
    } },
    // These authorities have mutation paths outside the state log. Until all
    // notifications are connected, explicit reads must not reuse cached facts.
    memories: { cacheable: false, dependencies: ["memory"], read: async scope => {
      const { items, hasMore } = await databaseStore.readDetailMemoryPage(binding(scope), null, 20, {});
      return page(items, hasMore);
    } },
    recalls: { cacheable: false, dependencies: ["memory", "recall"], read: scope => databaseStore.readDetailRecentRecalls(binding(scope)) },
    schedules: { dependencies: ["schedule"], read: async (scope, identity) => {
      const rows = await schedules.list({ logicalSessionId: scope.logicalSessionId, status: "active" }, identity.deviceId ? pairedDeviceActor(identity) : localScheduleActor);
      return page(rows.slice(0, 20).map(row => ({ resource: ref("automation", row.automationId), name: string(row.name, 512),
        scheduleType: string(row.scheduleType, 64), status: string(row.status, 64), runAt: date(row.runAt), nextRunAt: date(row.nextRunAt),
        scheduleTimezone: string(row.timezone, 128), resourceVersion: integer(row.resourceVersion) })), rows.length > 20);
    } },
    memoryHits: { cacheable: false, dependencies: ["memory", "recall"], read: scope => databaseStore.readDetailMemoryHits(binding(scope), null, 1) },
    provider: { cacheable: false, dependencies: ["provider", "sessionMetadata", "agent"], read: scope => {
      const descriptors = providerRegistry.descriptors();
      const current = descriptors.find(descriptor => descriptor.id === scope.session.external?.provider);
      return {
      currentProviderName: string(current?.displayName, 512), switching: scope.session.external?.providerSwitchInFlight === true,
      currentProviderId: id(scope.session.external?.provider), agentId: id(scope.session.agentId),
      model: string(scope.session.external?.currentModel, 512), reasoning: string(scope.session.external?.currentReasoningLevel, 128),
      hasMore: descriptors.length > 20,
      providers: descriptors.slice(0, 20).map(descriptor => ({ resource: ref("provider", descriptor.id),
        name: string(descriptor.displayName, 512), capabilities: Object.values(AGENT_PROVIDER_CAPABILITIES)
          .filter(capability => providerRegistry.supports(descriptor.id, capability)),
        available: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
          AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND].every(capability => providerRegistry.supports(descriptor.id, capability)) })) };
    } },
    turn: { cacheable: false, dependencies: ["turn"], read: async scope => {
      const value = await observability.latestSummary(scope.logicalSessionId, { kind: "local_user" });
      const verification=await verificationBudgetService?.snapshot(scope.logicalSessionId);
      if (!value) return verification?{verification}:null;
      if (value.identity?.logicalSessionId !== scope.logicalSessionId) throw Object.assign(new Error("Turn scope mismatch"), { status: 403 });
      return { ...(verification?{verification}:{}),resource: ref("turn", value.identity.turnExecutionId), wall: durations(value.wall),
        wallPartition: durations(value.wallPartition), inclusive: durations(value.inclusive), completeness: string(value.completeness?.state, 64) };
    } },
    worktree: { cacheable: false, dependencies: ["worktree", "workspace", "repository", "sessionMetadata"], read: async scope => {
      const value = await readWorktree(scope.logicalSessionId), tree = value.worktree;
      return { attached: value.attached === true, repository: ref("repository", value.repositoryId),
        hierarchy: tree?.hierarchy ?? null,
        blockedReason: string(value.blockedReason, 128), mainBranch: string(value.mainBranch, 512),
        workspace: tree ? ref("worktree", tree.worktreeId) : null,
        tree: tree ? { branchName: string(tree.branchName, 512), isMain: tree.isMain === true, dirty: typeof tree.dirty === "boolean" ? tree.dirty : null,
          availability: string(tree.availability, 64), aheadOfMain: integer(tree.aheadOfMain), behindMain: integer(tree.behindMain),
          changedFileCount: integer(tree.changedFileCount), operationState: string(tree.operationState, 64) } : null,
        autoFollow: { enabled: value.autoFollow?.enabled === true, status: string(value.autoFollow?.status, 64), reason: string(value.autoFollow?.reason, 128) },
        job: value.job ? { resource: ref("worktreeJob", value.job.id), status: string(value.job.status, 64), phase: string(value.job.phase, 64) } : null };
    } }
  };
  const bounds = (cursor, limit) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20
      || cursor != null && (typeof cursor !== "string" || !cursor.length || cursor.length > 512)) {
      throw Object.assign(new Error("Invalid page query"), { code: "DETAIL_CURSOR_INVALID", status: 409 });
    }
  };
  const offset = cursor => {
    if (cursor == null) return 0;
    if (!/^(0|[1-9][0-9]{0,8})$/.test(cursor)) throw Object.assign(new Error("Invalid page query"), { code: "DETAIL_CURSOR_INVALID", status: 409 });
    return Number(cursor);
  };
  ports.references.readPage = async (scope, _identity, cursor = null, limit = 20) => {
    bounds(cursor, limit); const start = offset(cursor), rows = await references.list(scope.session.id);
    const hasMore = start + limit < rows.length;
    return { items: rows.slice(start, start + limit).map(safeReference), hasMore, sourceCursor: hasMore ? String(start + limit) : null };
  };
  ports.artifacts.readPage = async (scope, identity, cursor = null, limit = 20) => {
    bounds(cursor, limit); const start = offset(cursor);
    if (!scope.project && !artifacts.listForSession) return { items: [], hasMore: false, sourceCursor: null };
    const options = { limit: limit + 1, offset: start, currentProjectOnly: true, logicalSessionId: scope.logicalSessionId };
    const rows = (scope.task || scope.session.sessionKind === "worker" || !scope.project) && artifacts.listForSession ? await artifacts.listForSession(context(scope, identity), scope.session.id, scope.task?.id ?? null, options)
      : scope.task || scope.session.sessionKind === "worker" ? [] : await artifacts.list(context(scope, identity), options);
    return { items: rows.slice(0, limit).map(row => artifact(row, scope)), hasMore: rows.length > limit,
      sourceCursor: rows.length > limit ? String(start + limit) : null };
  };
  ports.memories.readPage = (scope, _identity, cursor = undefined, limit = 20, options = {}) => {
    bounds(cursor, limit);
    return databaseStore.readDetailMemoryPage(binding(scope), cursor, limit, { fullContent: options.fullContent === true });
  };
  ports.memoryHits.readPage = (scope, _identity, cursor = null, limit = 1) => {
    bounds(cursor, limit);
    return databaseStore.readDetailMemoryHits(binding(scope), cursor, limit);
  };
  ports.schedules.readPage = async (scope, identity, cursor = null, limit = 20) => {
    bounds(cursor, limit); const start = offset(cursor);
    const rows = await schedules.list({ logicalSessionId: scope.logicalSessionId, status: "active" }, identity.deviceId ? pairedDeviceActor(identity) : localScheduleActor);
    const hasMore = start + limit < rows.length;
    return { items: rows.slice(start, start + limit).map(row => ({ resource: ref("automation", row.automationId), name: string(row.name, 512),
      scheduleType: string(row.scheduleType, 64), status: string(row.status, 64), runAt: date(row.runAt), nextRunAt: date(row.nextRunAt),
      scheduleTimezone: string(row.timezone, 128), resourceVersion: integer(row.resourceVersion) })),
      hasMore, sourceCursor: hasMore ? String(start + limit) : null };
  };
  return ports;
}
