import { nativeBusinessHash, validateNativeBusinessDocument, DETAIL_NATIVE_BUSINESS_PROFILE } from "./detailNativeBusinessContract.mjs";
import { presentTaskSummary } from "./taskSummaryContract.mjs";
import { eligibleNativeBusinessModules } from "./detailNativeBusinessEligibility.mjs";
export { NATIVE_BUSINESS_MODULES } from "./detailNativeBusinessEligibility.mjs";
export const nativeModuleKind = Object.freeze({ focusTasks: "focusTasks", references: "contextReferences", artifacts: "artifacts", memories: "memoryResources", memoryHits: "memoryHits", schedules: "schedules", provider: "provider", turn: "turnMetrics", worktree: "worktree" });
const card = (id, kind, data, actions = [], loadState = "ready", nextCursor = null) => ({ id, kind, version: 1, revision: nativeBusinessHash({ data, actions, loadState, nextCursor }), loadState, data, actions, nextCursor });
const nav = (operation, resourceType, id, title, extra = {}) => ({ id: `nav-${nativeBusinessHash({ operation, resourceType, id }).slice(0, 24)}`, kind: "navigation", operation, label: { fallback: title }, available: true, target: { resourceType, id }, ...extra });
const summary = task => {
  const value = presentTaskSummary(task), content = value?.content;
  return { state: value?.state ?? "pending", focus: content?.focus ?? "", progress: content?.progress ?? "", intervention: content?.intervention ?? "unknown", reason: content?.reason ?? "", nextAction: content?.nextAction ?? "", current: value?.state === "ready" && content?.basis?.taskRevision === task.revision };
};

export function nativeBusinessModuleCard(name, result, { editors = false, page = null, operations = [] } = {}) {
  // Failed modules never inspect untrusted partial data or retain commands.
  if (result?.state === "error") { result = { state: "error" }; page = null; operations = []; editors = false; }
  const source = result?.data, actions = [...operations]; let data;
  switch (name) {
  case "artifacts":
    data = { items: (source?.items ?? []).map(row => {
      const pin = row.references?.find(ref => ref.versionPolicy === "fixed" && ref.pinnedVersion === row.version)
        ?? row.references?.find(ref => ref.pinnedVersion === row.version);
      return { artifactId: row.resource.id, title: row.title, summary: row.summary, version: row.version,
        ...(pin ? { referenceId: pin.resource.id } : {}),
        ...(row.contentHash ? { contentHash: row.contentHash } : {}), readAvailable: row.readAvailable };
    }), hasMore: source?.hasMore === true };
    actions.push(...data.items.filter(row => row.readAvailable).map(row => ({ id: `content-${nativeBusinessHash(row.artifactId).slice(0, 24)}`, kind: "read", operation: "artifact.content", label: { fallback: "打开 Artifact" }, available: true,
      target: { resourceType: "artifact", id: row.artifactId }, expectedResourceRevision: String(row.version) }))); break;
  case "focusTasks":
    data = { items: (source?.items ?? []).map(row => ({ taskId: row.resource.id, title: row.title, sessionId: row.sessionTarget?.resourceType === "session" ? row.sessionTarget.id : null, summary: row.summary })), hasMore: source?.hasMore === true };
    actions.push(...data.items.filter(row => row.sessionId).map(row => nav("resource.open", "session", row.sessionId, "打开会话"))); break;
  case "references":
    data = { items: (source?.items ?? []).map(row => ({ referenceId: row.resource.id, title: row.displayName || "引用", targetType: row.targetType, status: row.status, enabled: row.enabled })), hasMore: source?.hasMore === true };
    actions.push(...data.items.filter(row => row.enabled && row.status === "available" && row.targetType === "webURL").map(row => nav("resource.open", "reference", row.referenceId, "打开引用"))); break;
  case "memories": case "memoryHits":
    data = { items: (source?.items ?? []).map(row => ({ memoryId: row.resource.id, kind: row.kind, content: row.content, unavailable: row.unavailable === true || Boolean(row.revokedAt), snapshotAtRecall: row.snapshotAtRecall === true, updatedAt: row.lastHitAt ?? row.updatedAt ?? null, resourceVersion: row.version ?? null })), hasMore: source?.hasMore === true }; break;
  case "schedules":
    data = { items: (source?.items ?? []).map(row => ({ scheduleId: row.resource.id, name: row.name, scheduleType: row.scheduleType, status: row.status, runAt: row.runAt, nextRunAt: row.nextRunAt, timezone: row.scheduleTimezone, resourceRevision: String(row.resourceVersion) })), hasMore: source?.hasMore === true };
    actions.push(...data.items.map(row => nav("resource.open", "schedule", row.scheduleId, "打开计划"))); break;
  case "provider":
    data = { providerId: source?.currentProviderId ?? "", name: source?.currentProviderName ?? "", model: source?.model ?? "", reasoning: source?.reasoning ?? "", switching: source?.switching === true, providers: (source?.providers ?? []).map(row => ({ providerId: row.resource.id, name: row.name, available: row.available })) };
    if (editors && data.providerId) actions.push(nav("editor.open", "provider", data.providerId, "管理 Provider")); break;
  case "worktree":
    data = { attached: source?.attached === true, worktreeId: source?.workspace?.id ?? null, mainBranch: source?.mainBranch ?? "", blockedReason: source?.blockedReason ?? "", tree: source?.tree ?? null, autoFollow: source?.autoFollow ?? { enabled: false, status: "", reason: "" }, job: source?.job ? { jobId: source.job.resource.id, status: source.job.status, phase: source.job.phase } : null };
    if (source?.hierarchy) data.hierarchy = source.hierarchy;
    if (editors && data.worktreeId) actions.push(nav("editor.open", "worktree", data.worktreeId, "管理 Worktree")); break;
  case "turn":
    data = { turnId: source?.resource?.id ?? null, completeness: source?.completeness ?? "", wall: source?.wall ?? {}, wallPartition: source?.wallPartition ?? {}, inclusive: source?.inclusive ?? {} };
    if(source?.verification){
      data.verification=source.verification;
      if(editors&&source.verification.available)actions.push({id:'verification-control',kind:'command',operation:'verification.control',label:{fallback:'管理验证预算'},available:true,target:{resourceType:'session',id:source.verification.sessionId},expectedResourceRevision:source.verification.revision});
    }
    break;
  default: throw new Error("DETAIL_BUSINESS_KIND_INVALID");
  }
  if (page) actions.push({ id: "page", kind: "read", operation: "detail.collection.page", label: { fallback: "加载更多" }, available: page.nextCursor !== null, target: { resourceType: "session", id: page.sessionId } });
  return card(`business-${name}`, nativeModuleKind[name], data, actions, result?.state === "error" ? "error" : result?.state === "empty" ? "empty" : "ready", page?.nextCursor ?? null);
}

/** Business data only. No nodes, templates, layout options or renderer hints. */
export function coordinationSettingAction(taskId) {
  return { id: "task-coordination-setting", kind: "command", operation: "task.coordination.update",
    label: { fallback: "Super Agent 模式" }, available: true, target: { resourceType: "task", id: taskId } };
}

export function projectNativeBusinessDocument(scope, results, generation, { editors = false, pages = {}, operations = {}, moduleCards = {} } = {}) {
  const cards = [card("session-info", "sessionInfo", { sessionId: scope.logicalSessionId, projectName: scope.project?.name ?? "" })];
  if (scope.session.sessionKind === "assistantChat" && scope.session.summary?.trim()) cards.push(card("session-summary", "chatSummary", { text: scope.session.summary }));
  if (scope.session.sessionKind === "projectChat" && scope.project) cards.push(card("project-overview", "projectOverview", { projectId: scope.project.id, name: scope.project.name ?? "", description: scope.project.description ?? "" }));
  if (scope.session.sessionKind === "worker" && scope.task) {
    const task = scope.task, data = { taskId: task.id, title: task.title ?? "", status: task.lifecycle_state ?? "",    resourceRevision: String(task.revision), summary: summary(task) };
    data.parentTaskId = task.parent_task_id ?? null;
    data.coordinationEnabled = task.coordination_enabled === 1;
    data.coordinationExecution = task.coordinationExecution ?? null;
    data.coordinationDispatches = task.coordinationDispatches ?? [];
    data.parentSessionId = scope.parentSessionId ?? null;
    if (scope.taskHierarchy) data.hierarchy = scope.taskHierarchy;
    const actions = editors ? [nav("editor.open", "task", task.id, "编辑 Task", { expectedResourceRevision: data.resourceRevision })] : [];
    // Keep legacy uncertain commands recoverable without blocking a new explicit
    // user action after the desktop updateTask wiring was repaired.
    if (editors) actions.push(coordinationSettingAction(task.id));
    if (editors && data.coordinationExecution?.requests?.length) actions.push({ id: "task-request-control", kind: "command", operation: "task.request.control",
      label: { fallback: "管理请求" }, available: true, target: { resourceType: "task", id: task.id }, expectedResourceRevision: String(task.resource_version) });
    if (editors && data.coordinationExecution?.shadow?.canRecover) actions.push({ id: "task-shadow-recover", kind: "command", operation: "task.shadow.recover",
      label: { fallback: "恢复汇总" }, available: true, target: { resourceType: "task", id: task.id }, expectedResourceRevision: String(task.resource_version) });
    if (scope.parentSessionId) actions.push(nav("resource.open", "session", scope.parentSessionId, "打开父任务"));
    cards.push(card("task-information", "taskInfo", data, actions));
    if(task.coordinationProgress) cards.push({id:"coordination-progress",kind:"coordinationProgress",version:1,
      revision:String(task.coordinationProgress.revision),loadState:"ready",data:task.coordinationProgress,actions:[],nextCursor:null});
  }
  for (const name of eligibleNativeBusinessModules(scope)) {
    if (name === "worktree" && results[name]?.state !== "error" && results[name]?.data?.attached === false) continue;
    cards.push(moduleCards[name] ?? nativeBusinessModuleCard(name, results[name], { editors, page: pages[name], operations: operations[name] ?? [] }));
  }
  return nativeBusinessEnvelope(scope.logicalSessionId, generation, cards);
}
export function nativeBusinessEnvelope(sessionId, generation, cards) {
  return validateNativeBusinessDocument({ protocolVersion: 1, catalog: DETAIL_NATIVE_BUSINESS_PROFILE, documentId: `detail:${sessionId}`, sessionId, generation, revision: nativeBusinessHash(cards.map(card => [card.id, card.revision])), cards, order: cards.map(card => card.id) });
}
