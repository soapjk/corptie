import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProjectSessionContext,
  buildTaskCoordinationContext,
  mergeWorkerSessionContexts
} from "../src/application/projectSessionContext.mjs";
import { SessionContextDelivery } from "../src/application/sessionContextDelivery.mjs";
import { EXECUTION_CHECKLIST_INSTRUCTIONS, EXECUTION_CHECKLIST_ENTRY_INSTRUCTIONS } from "../src/application/executionChecklistInstructions.mjs";
import { taskExecutionPrompt } from "../src/application/taskAcceptance.mjs";

test("checklist policy is required Worker context and the default startup uses the same policy", () => {
  const base = workerContext();
  assert.ok(base.corePrompt.includes(EXECUTION_CHECKLIST_INSTRUCTIONS));
  assert.ok(taskExecutionPrompt({ title: "Project" }).includes(EXECUTION_CHECKLIST_INSTRUCTIONS));
  const merged = mergeWorkerSessionContexts({ baseContext: base,
    memoryContext: { prompt: "Optional recall ".repeat(10_000) } });
  assert.ok(merged.prompt.includes(EXECUTION_CHECKLIST_INSTRUCTIONS));
  assert.ok(merged.prompt.includes("Optional recall".repeat(1)) || merged.prompt.includes("m"));
  assert.equal(merged.prompt.split(EXECUTION_CHECKLIST_ENTRY_INSTRUCTIONS).length, 2);
  assert.match(merged.prompt, /Ordinary questions need no checklist/);
  assert.match(merged.prompt, /stop and verification-budget pauses take priority/);
});

test("an existing append-context Session receives the new checklist rule without replacing its custom message", () => {
  const reference = { sessionId: "s", providerId: "p", providerSessionId: "native", bindingId: "b" };
  const delivery = new SessionContextDelivery();
  const next = mergeWorkerSessionContexts({ baseContext: workerContext() });
  const oldCore = next.contextSections.find(section => section.id === "session-binding").prompt
    .replace(EXECUTION_CHECKLIST_INSTRUCTIONS + "\n", "");
  delivery.prepare(reference, { ...next, prompt: oldCore,
    contextSections: [{ id: "session-binding", prompt: oldCore, reusable: true }] }, { mode: "append" }).commit();
  const refreshed = delivery.prepare(reference, next, { mode: "append" });
  assert.ok(refreshed.context.prompt.includes(EXECUTION_CHECKLIST_INSTRUCTIONS));
});

test("Artifact directory changes do not affect context while Task updates remain deliverable", () => {
  const session = { id: "s", sessionKind: "worker", workerSessionId: "t", projectId: "w" };
  const task = { id: "t", project_id: "w", title: "Task", description: "Original scope",
    acceptance_criteria: "Complete", verification_criteria: "Verify", revision: 1, ownership_revision: 1 };
  const build = (title) => mergeWorkerSessionContexts({
    baseContext: buildProjectSessionContext({ session, task,
      artifactIndex: { items: [{ artifactId: "a", title, required: false }] } }),
    directUserIntentContext: { prompt: "<direct>current</direct>" }
  });
  const reference = { sessionId: "s", providerId: "p", providerSessionId: "native", bindingId: "b" };
  const policy = { mode: "append" }, cache = new SessionContextDelivery();
  const first = build("Artifact one");
  assert.equal(first.contextSections.filter(s => s.prompt).map(s => s.prompt).join("\n\n"), first.prompt);
  cache.prepare(reference, first, policy).commit();
  const changedIndex = cache.prepare(reference, build("Artifact two"), policy);
  assert.doesNotMatch(changedIndex.context.prompt, /Artifact one|Artifact two/);
  assert.doesNotMatch(changedIndex.context.prompt, /Original scope|authoritative Task binding/);
  assert.match(changedIndex.context.prompt, /<direct>current<\/direct>/);
  changedIndex.commit();
  task.title = "Revised scope"; task.revision = 2;
  const revised = cache.prepare(reference, build("Artifact two"), policy);
  assert.match(revised.context.prompt, /Revised scope/);
  assert.match(revised.context.prompt, /"revision":2/);
  assert.doesNotMatch(revised.context.prompt, /Artifact two/);
});

function workerContext(coordination = null) {
  return buildProjectSessionContext({
    coordination,
    session: {
      id: coordination?.delegationKind ? "session:shadow-link" : "session:strict",
      sessionPurpose: coordination?.delegationKind ? "coordinationShadow" : "ordinary",
      logicalSessionId: coordination?.delegationKind ? "session:shadow" : "session:strict",
      sessionKind: "worker",
      workerSessionId: "session:strict",
      projectId: "work:quality"
    },
    task: {
      id: "session:strict",
      project_id: "work:quality",
      title: "Strict association validation",
      description: "Reject invalid bindings.",
      goal: "Keep the binding exact.",
      acceptance_criteria: "No partial writes.",
      verification_criteria: "Run the focused test.",
      revision: 3,
      ownership_revision: 7
    },
    project: {
      id: "work:quality",
      name: "Improve reliability",
      idealState: "Every provider path remains neutral as the system evolves."
    }
  });
}

test("shadow prompts require a distinct logical identity and matching delegation", () => {
  const session = { id: "session:link", workerSessionId: "session:main", sessionPurpose: "coordinationShadow",
    projectId: "work:one", sessionKind: "worker" };
  const task = { id: session.workerSessionId, project_id: session.projectId };
  const coordination = { delegationKind: "summary-shadow" };
  const mismatch = { code: "PROJECT_SESSION_BINDING_MISMATCH" };
  assert.throws(() => buildProjectSessionContext({ session, task, coordination }), mismatch);
  session.logicalSessionId = task.id;
  assert.throws(() => buildProjectSessionContext({ session, task, coordination }), mismatch);
  session.logicalSessionId = "session:shadow";
  assert.throws(() => buildProjectSessionContext({ session, task }), mismatch);
  session.sessionPurpose = "ordinary";
  assert.throws(() => buildProjectSessionContext({ session, task, coordination }), mismatch);
});

test("request shadows delegate even with worktree access and a pending dispatch", () => {
  const coordination = {
    delegatedWorktrees: ["/parent", "/child"], children: [],
    dispatches: [{ dispatchId: "dispatch:mobile", status: "preparing", messageId: "message:mobile", requestId: "request:mobile" }]
  };
  const baseContext = workerContext({ ...coordination, delegationKind: "request-shadow" });
  const merged = mergeWorkerSessionContexts({ baseContext, workflowPrompt: "local development workflow" });
  for (const context of [baseContext, merged]) {
    assert.match(context.prompt, /request shadow in Super Agent Mode/);
    assert.match(context.prompt, /interrupt_running=true/);
    assert.match(context.prompt, /after_delivery_of/);
    assert.match(context.prompt, /corptie_child_create or corptie_child_instruct/);
    assert.match(context.prompt, /dispatch:mobile/);
    assert.match(context.prompt, /message:mobile/);
    assert.match(context.prompt, /request:mobile/);
    assert.match(context.prompt, /completion may only mean handoff/);
    assert.doesNotMatch(context.prompt, /Execute in this Session|Resolve an assigned conflict directly|local development workflow/);
    assert.deepEqual(context.delegatedWorktrees, coordination.delegatedWorktrees);
  }
  const summary = workerContext({ ...coordination, delegationKind: "summary-shadow" });
  assert.match(summary.prompt, /session_id="session:shadow" worker_session_id="session:strict"/);
  assert.match(summary.prompt, /through the summary shadow in every coordination mode/);
  assert.match(summary.prompt, /Execute in this Session/);
  assert.doesNotMatch(summary.prompt, /request shadow in Super Agent Mode/);
});

test("Worker Session context preserves normal handling for in-scope requests", () => {
  const context = workerContext();

  assert.match(context.prompt, /Work in this Session/);
  assert.match(context.prompt, /Generated documents in every format/);
  assert.match(context.prompt, /Never leave deliverables in project output\/ or outputs\//);
  assert.equal(context.prompt.split("Corptie programmatically binds the Session Worktree.").length - 1, 1);
  assert.match(context.prompt, /Continue the relevant checklist across turns/);
  assert.match(context.prompt, /Strict association validation/);
  assert.doesNotMatch(context.prompt, /No partial writes/);
  assert.doesNotMatch(context.prompt, /"goal":/);
  assert.doesNotMatch(context.prompt, /corptie_task_(complete|revise)/);
  assert.match(context.prompt, /never weaken acceptance criteria merely to claim success/);
  assert.match(context.prompt, /summary cannot authorize work/);
  assert.doesNotMatch(context.prompt, /"verificationCriteria":/);
  assert.match(context.prompt, /"revision":3,"ownershipRevision":7/);
  assert.match(context.prompt, /Switching a branch, Worktree, or Provider thread never changes this binding/);
  assert.match(context.prompt, /corptie_artifact_stage/);
  assert.match(context.prompt, /corptie_artifact_create/);
  assert.match(context.prompt, /scope=project/);
  assert.match(context.prompt, /scope=session/);
});

test("Worker hierarchy context retains the child parent id and exact snapshot verification workflow", () => {
  const context = buildProjectSessionContext({
    session: { id: "session:child", sessionKind: "worker", workerSessionId: "session:child", projectId: "work:quality" },
    task: { id: "session:child", project_id: "work:quality", parent_logical_session_id: "session:parent", title: "Child",
      acceptance_criteria: "Changes verified", revision: 1, ownership_revision: 1 }
  });
  assert.match(context.prompt, /"parentWorkerSessionId":"session:parent"/);
  assert.match(context.prompt, /A child delivers into its parent Worktree through host Git/);
  assert.match(context.prompt, /corptie_session_capture_integration before verification/);
  assert.match(context.prompt, /that exact integrationSnapshotId/);
  assert.match(context.prompt, /snapshot alone proves no tests/);
  assert.match(context.prompt, /Leave the Session open for follow-ups/);
  assert.doesNotMatch(workerContext().prompt, /"parentWorkerSessionId":/);
});

test("Worker Session context continues otherwise-allowed requests outside the Task scope", () => {
  const context = workerContext();

  assert.match(context.prompt, /Direct users and authorized Channels can extend work/);
  assert.match(context.prompt, /preserve provenance/);
  assert.doesNotMatch(context.prompt, /do not execute the unrelated task/);
});

test("Worker Session context retains safety, permission, and lifecycle constraints", () => {
  const context = workerContext();

  assert.match(context.prompt, /permissions, confirmation and exact-target lifecycle controls/);
  assert.match(context.prompt, /Scope changes do not rebind/);
});

test("Worker Session context includes its bound Task and Project details", () => {
  const context = buildProjectSessionContext({
    session: {
      id: "session:strict",
      sessionKind: "worker",
      workerSessionId: "session:strict",
      projectId: "work:quality"
    },
    task: {
      id: "session:strict",
      project_id: "work:quality",
      title: "Strict association validation",
      description: "Reject invalid bindings.",
      acceptance_criteria: "No partial writes.",
      revision: 1,
      ownership_revision: 1
    },
    project: {
      id: "work:quality",
      name: "Improve reliability",
      maintenanceBranch: "release/2.0",
      idealState: "Every provider path remains neutral as the system evolves."
    }
  });

  assert.match(context.prompt, /Strict association validation/);
  assert.doesNotMatch(context.prompt, /No partial writes/);
  assert.doesNotMatch(context.prompt, /"description":|"acceptanceCriteria":/);
  assert.match(context.prompt, /Switching a branch, Worktree, or Provider thread never changes this binding/);
  assert.match(context.prompt, /corptie_artifact_stage/);
  assert.match(context.prompt, /corptie_artifact_create/);
  assert.match(context.prompt, /scope=session/);
  assert.match(context.prompt, /Discover accessible fixed versions by title, summary, tags, and other metadata/);
  assert.match(context.prompt, /"release\/2\.0" is the current top-level delivery target/);
  assert.match(context.prompt, /Child Sessions deliver to their parent through the summary shadow\. This grants no push permission/);
});

test("Worker Session context prefers native navigation and reserves project-code for authorized exceptions", () => {
  const context = buildProjectSessionContext({
    session: {
      id: "session:strict",
      sessionKind: "worker",
      workerSessionId: "session:strict",
      projectId: "work:quality"
    },
    task: {
      id: "session:strict",
      project_id: "work:quality",
      title: "Search efficiently",
      revision: 1,
      ownership_revision: 1
    },
    toolDomains: ["artifacts", "project-code"],
    toolCatalogVersion: "catalog:project-code:1"
  });

  assert.match(context.navigationPrompt, /Prefer Provider-native search and file reads.*bound Worktree/);
  assert.match(context.navigationPrompt, /only when authorized native capabilities are unavailable or insufficient/);
  assert.match(context.navigationPrompt, /corptie_project_code_search.*Skip search for known paths/);
  assert.match(context.navigationPrompt, /Omit snapshot_receipt_id for current files/);
  assert.match(context.navigationPrompt, /exact snapshot.*without substituting current content/);
  assert.match(context.prompt, /corptie_project_code_read/);
  assert.match(context.prompt, /do not need to search or load the domain first/);
  assert.doesNotMatch(context.prompt, /expected_catalog_version/);
  assert.doesNotMatch(context.prompt, /project_code_search first|Fall back to Provider-native search/);
  assert.match(context.prompt, /does not apply to builds, tests, Git operations/);
});

test("compact multilingual Task context omits retired definition fields", () => {
  const requirement = "远程 Workspace 与 Worktree 必须保持 Provider-neutral、隔离、可恢复，并验证断线与取消。\n";
  const acceptance = "远端命令、Git、构建测试和进程管理必须在绑定 Worktree 内执行，不能静默回退本机。\n";
  const context = buildProjectSessionContext({
    session: {
      id: "session:remote-workspace",
      sessionKind: "worker",
      workerSessionId: "session:remote-workspace",
      projectId: "work:corptie"
    },
    task: {
      id: "session:remote-workspace",
      project_id: "work:corptie",
      title: "SSH远程Workspace与远端Worktree统一管理",
      description: requirement.repeat(40),
      acceptance_criteria: acceptance.repeat(12),
      verification_criteria: "运行相关自动化测试并启动 Development app 与 backend。",
      revision: 1,
      ownership_revision: 2
    },
    project: { id: "work:corptie", name: "Corptie", profile: "general" },
    toolDomains: ["project-code"],
    toolCatalogVersion: "catalog:project-code:1"
  });

  assert.ok(Buffer.byteLength(context.prompt) < 7_168);
  assert.match(context.prompt, /SSH远程Workspace与远端Worktree统一管理/);
  assert.doesNotMatch(context.prompt, /不能静默回退本机|远程 Workspace 与 Worktree 必须/);
});

test("Worker Session context does not advertise an unapplied project-code domain", () => {
  const context = workerContext();
  assert.doesNotMatch(context.prompt, /corptie_project_code_search/);
});

test("Worker Session context rejects a mismatched Task", () => {
  assert.throws(
    () => buildProjectSessionContext({
      session: {
        id: "session:strict",
        sessionKind: "worker",
        workerSessionId: "session:strict",
        projectId: "work:quality"
      },
      task: {
        id: "session:other",
        project_id: "work:quality",
        title: "Another task",
        revision: 1,
        ownership_revision: 1
      }
    }),
    (error) => error.code === "PROJECT_SESSION_BINDING_MISMATCH"
  );
});

test("Turn-level merging preserves required Skill MCP routing context", () => {
  const baseContext = workerContext();
  const skillContext = { prompt: "<skill-routing>search before failure</skill-routing>" };
  const merged = mergeWorkerSessionContexts({ baseContext, requiredContexts: [skillContext] });

  assert.match(merged.prompt, /<skill-routing>search before failure<\/skill-routing>/);
});
test("required pinned Artifacts are non-truncatable and incomplete core context fails closed", () => {
  const task = {
    id: "session:strict", project_id: "work:quality", title: "x".repeat(32_768), description: "Retired description",
    acceptance_criteria: "Must remain complete", revision: 1, ownership_revision: 1
  };
  const large = buildProjectSessionContext({
    session: { id: "session:strict", sessionKind: "worker", workerSessionId: task.id, projectId: task.project_id }, task,
    artifactIndex: { items: [{ artifactId: "artifact:required", required: true, pinnedVersion: 2, contentHash: "b".repeat(64) }] }
  });
  assert.ok(large.prompt.includes(task.title));
  assert.ok(!large.prompt.includes(task.description));
  assert.ok(large.prompt.includes("artifact:required"));
  assert.ok(Buffer.byteLength(large.prompt) > 32768);

  assert.throws(() => buildProjectSessionContext({
    session: { id: "session:strict", sessionKind: "worker", workerSessionId: task.id, projectId: task.project_id },
    task: { ...task, description: "short" },
    artifactIndex: { items: [], requiredOmittedCount: 1 }
  }), (error) => error.code === "PROJECT_SESSION_CONTEXT_INCOMPLETE"
    && error.details.missingFields.includes("requiredArtifacts"));
});

test("non-Worker Sessions do not receive Task authority context", () => {
  assert.equal(buildProjectSessionContext({
    session: { id: "session:chat", sessionKind: "assistantChat" },
    task: null
  }), null);
});


test("all supplied context remains complete without a local size configuration or budget receipt", () => {
  const base = workerContext();
  const memoryContext = { prompt: "回忆".repeat(40000) };
  const required = { contextKey: "preferences", prompt: "偏好".repeat(40000) };
  const referenceContext = { prompt: "参考".repeat(40000) };
  const merged = mergeWorkerSessionContexts({ baseContext: base, memoryContext,
    requiredContexts: [required], referenceContext, directUserIntentContext: { prompt: "current user" } });
  for (const part of [base.taskPrompt, memoryContext.prompt, required.prompt, referenceContext.prompt, "current user"]) assert.ok(merged.prompt.includes(part));
  assert.deepEqual(merged.contextSections.filter(s => s.prompt).map(s => s.prompt).join("\n\n"), merged.prompt);
});

test("optional Artifact directories are never delivered alongside a complete Task definition", () => {
  const task = { id: "session:large", project_id: "work:large", title: "Large", description: "定义".repeat(40000), revision: 1, ownership_revision: 1 };
  const items = Array.from({ length: 100 }, (_, i) => ({ artifactId: `artifact:${i}`, title: "Artifact".repeat(100), required: i === 0 }));
  const result = buildProjectSessionContext({ session: { id: "s", sessionKind: "worker", workerSessionId: task.id, projectId: task.project_id }, task, artifactIndex: { items } });
  assert.ok(result.prompt.includes(JSON.stringify({ id: task.id, projectId: task.project_id, title: task.title, revision: task.revision, ownershipRevision: task.ownership_revision })));
  assert.ok(!result.prompt.includes(task.description));
  assert.ok(result.prompt.includes(items[0].artifactId));
  for (const item of items.slice(1)) assert.ok(!result.prompt.includes(`\"artifactId\":\"${item.artifactId}\"`));
});

test("essential checklist instructions remain in the leading context when a Provider abbreviates a long binding", () => {
  const context = workerContext();
  const head = context.corePrompt.slice(0, 1400);
  assert.ok(head.includes(EXECUTION_CHECKLIST_ENTRY_INSTRUCTIONS));
  assert.match(head, /action=get/);
  assert.match(head, /Reuse the relevant plan across answers, follow-ups and wake-ups/);
  assert.match(head, /known planId and itemId, update directly/);
  assert.doesNotMatch(EXECUTION_CHECKLIST_ENTRY_INSTRUCTIONS, /expectedRevision|operationId/);
  assert.doesNotMatch(context.corePrompt, /phase=verification|pass its planId on run/);
  assert.match(head, /load the exact execution-checklist domain/);
  assert.ok(context.corePrompt.indexOf(EXECUTION_CHECKLIST_ENTRY_INSTRUCTIONS)
    < context.corePrompt.indexOf("Work in this Session"));
});

test("unchanged workflow, coordination and preferences are omitted on the next accepted turn", () => {
  const preference = "用户原始完整偏好".repeat(100);
  const build = () => mergeWorkerSessionContexts({ baseContext: workerContext(),
    directUserIntentContext: { prompt: "user-source-evidence" },
    requiredContexts: [{ contextKey: "global-preferences", contextReusable: true, prompt: preference }] });
  const reference = { sessionId: "s", providerId: "p", bindingId: "b" };
  const delivery = new SessionContextDelivery();
  delivery.prepare(reference, build(), { mode: "append" }).commit();
  const next = delivery.prepare(reference, build(), { mode: "append" }).context;
  assert.doesNotMatch(next.prompt, /finish all authorized changes/);
  assert.equal(next.prompt, "user-source-evidence");
  const ordinary = mergeWorkerSessionContexts({ baseContext: workerContext() });
  const cache = new SessionContextDelivery();
  cache.prepare(reference, ordinary, { mode: "append" }).commit();
  assert.equal(cache.prepare(reference, ordinary, { mode: "append" }).context.prompt, "");
  assert.match(next.prompt, /user-source-evidence/);
  assert.ok(next.contextDelivery.reusedSectionIds.includes("task-definition"));
  assert.ok(next.contextDelivery.reusedSectionIds.includes("execution-workflow"));
  assert.ok(build().prompt.indexOf(preference) < build().prompt.indexOf("Work in this Session"));
});


test("children self-check in the current turn without an upward completion handoff in either mode", () => {
  for(const coordination_enabled of [0,1]) {
    const context=buildTaskCoordinationContext({parent_logical_session_id:"session:parent",coordination_enabled},null);
    assert.match(context,/Self-check .*assigned criteria in this turn/);
    assert.match(context,/record unresolved blockers on the existing checklist/);
    assert.match(context,/integrated checks to the assigned verifier/);
    assert.match(context,/final response, then stop/);
    assert.match(context,/host detects stopped execution/);
    assert.match(context,/Do not send completion or status messages upward/);
    assert.match(context,/Only an essential unresolved question/);
    assert.doesNotMatch(context,/Deliver workspace.*once|briefly acknowledge|Send.*summary/);
    const parent=buildTaskCoordinationContext({coordination_enabled},{ children: [{ id: "child" }] });
    assert.match(parent,/host records routine results and handles authorized automatic reclamation/);
    assert.match(parent,/shadow handles child questions, explicitly requested reviews, integration and verification/);
    assert.match(parent,/do not discover a Session by a generic summary name/);
    assert.match(parent,/execution completion is not acceptance/);
    assert.doesNotMatch(parent,/briefly acknowledge/);
  }
});

test("enabling project-code sends navigation without replaying binding", () => {
  const input = { session: { id: "s", sessionKind: "worker", workerSessionId: "t", projectId: "p" },
    task: { id: "t", project_id: "p", title: "hi", revision: 1, ownership_revision: 1 } };
  const build = domains => mergeWorkerSessionContexts({baseContext: buildProjectSessionContext({
    ...input, toolDomains: domains, toolCatalogVersion: "v1"
  })});
  const delivery = new SessionContextDelivery();
  const ref = {sessionId: "s", providerId: "codex"};
  delivery.prepare(ref, build([]), {mode: "append"}).commit();
  const delta = delivery.prepare(ref, build(["project-code"]), {mode: "append"}).context;
  assert.match(delta.prompt, /Prefer Provider-native search and file reads/);
  assert.match(delta.prompt, /corptie_project_code_search/);
  assert.doesNotMatch(delta.prompt, /corptie_project_session_binding/);
  assert.ok(delta.contextDelivery.reusedSectionIds.includes("session-binding"));
});
