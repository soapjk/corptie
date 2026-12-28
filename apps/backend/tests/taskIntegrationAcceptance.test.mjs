import { inspectGitWorkspace } from "../src/utils/gitWorktreeInventory.mjs";
import {drainChildEffects} from "./helpers/drainChildEffects.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { TaskIntegrationAcceptanceService } from "../src/application/taskIntegrationAcceptanceService.mjs";
import { deliveryMergeTarget, TaskWorktreeHierarchyService } from "../src/application/taskWorktreeHierarchyService.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { assertManagedArtifactGitOperation } from "../src/runtime/artifactManagedGitGate.mjs";
import { AsyncArtifactService } from "../src/application/asyncArtifactService.mjs";
import { ClientWorktreeManagementAPI } from "../src/application/clientWorktreeManagementAPI.mjs";
import { createWorktreeIntegrationServices } from "../src/application/worktreeIntegrationComposition.mjs";
import { WorktreeIntegrationJobService } from "../src/application/worktreeIntegrationJobService.mjs";
import { WorktreeAutoFollowService } from "../src/application/worktreeAutoFollowService.mjs";
import { createRepositoryWorktreeStatusReader } from "../src/application/repositoryWorktreeStatusReader.mjs";
import { WorktreeIntegrationGraph } from "../src/application/worktreeIntegrationGraph.mjs";
import { createRuntimeAgentWorkQueue } from "../src/runtime/runtimeAgentWorkQueue.mjs";
import { ChildTaskDeliveryService } from "../src/application/childTaskDeliveryService.mjs";
import { ChildTaskDeliveryRepository } from "../src/store/repositories/childTaskDeliveryRepository.mjs";
import { ChildDeliveryApprovalService } from "../src/application/childDeliveryApprovalService.mjs";

const exec = promisify(execFile);
const git = async (path, args) => (await exec("git", ["-C", path, ...args], {
  encoding: "utf8", timeout: 15000, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" }
})).stdout.trim();

test("delivery rejects a frozen owner, a shadow identity, a changed parent or a replaced binding before Git", async () => {
  const id = "session:worker";
  const owner = {logicalSessionId:id,workerSessionId:id,isCurrentWorker:true,historicalSessionId:"session:public",projectId:"work:one"};
  const hierarchy = new TaskWorktreeHierarchyService({store: {getSessionOwnership: async () => owner}, execGit: assert.fail});
  const scope = {rootWorkerSessionId:id, rootLogicalSessionId:id, expectedBindingRevision:3, expectedHierarchyRevision:7};
  const root = {task:{id, project_id:owner.projectId, legacy_session_id:"session:public", hierarchy_revision:7}, binding:{binding_revision:3}};
  hierarchy.resolveWorkerSessionDelivery = async () => root;
  assert.equal(await hierarchy.resolveScopedDelivery(scope), root);
  for (const change of [{rootLogicalSessionId:"session:shadow"}, {expectedBindingRevision:2}, {expectedHierarchyRevision:6}]) {
    await assert.rejects(hierarchy.resolveScopedDelivery({...scope, ...change}), {code:"TASK_HIERARCHY_CHANGED"});
  }
  owner.isCurrentWorker = false;
  await assert.rejects(hierarchy.resolveScopedDelivery(scope), {code:"TASK_HIERARCHY_CHANGED"});
  owner.isCurrentWorker = true;
  root.task.id = "session:other";
  await assert.rejects(hierarchy.resolveScopedDelivery(scope), {code:"TASK_HIERARCHY_CHANGED"});
});

async function freezeFixtureBases(f) {
  const tree=await git(f.mainPath,["rev-parse",`${f.baseHead}^{tree}`]);
  for(const child of f.children) f.store.db.run("UPDATE session_delivery_worktrees SET base_commit_oid=?,base_tree_oid=? WHERE worker_session_id=?",[f.baseHead,tree,child.id]);
}

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "corptie-integration-acceptance-")));
  const store = new CorptieStore({ dbPath: join(directory, "state.sqlite"), dataRoot: directory, configPath: join(directory, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const mainPath = join(directory, "main");
  await mkdir(mainPath);
  await git(mainPath, ["init", "-b", "main"]);
  await git(mainPath, ["config", "user.name", "Integration Fixture"]);
  await git(mainPath, ["config", "user.email", "integration@example.invalid"]);
  await git(mainPath, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(mainPath, "base.txt"), "base\n");
  await git(mainPath, ["add", "base.txt"]);
  await git(mainPath, ["commit", "-m", "Initial"]);
  const baseHead = await git(mainPath, ["rev-parse", "HEAD"]);
  const {repositoryId,worktreeId:mainWorktreeId} = await inspectGitWorkspace(mainPath);
  const commonDir = await git(mainPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  store.createWorkspace({ workspaceId: "workspace:integration", kind: "linkedLocal", ownership: "userManaged", rootPath: mainPath });
  const now = new Date().toISOString();
  store.db.run(`INSERT INTO git_repositories (repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at)
    VALUES (?,?,?,?,?)`, [repositoryId, "workspace:integration", commonDir, now, now]);
  store.db.run(`INSERT INTO git_worktrees
    (worktree_id,repository_id,path,canonical_path,availability,inventory_version,observed_at,branch_name,is_main)
    VALUES (?,?,?,?,?,?,?,?,1)`, [mainWorktreeId,repositoryId,mainPath,mainPath,"available","fixture:1",now,"main"]);
  const agent = store.createAgent({ name: "Integration", role: "independentContributor" });
  const project = store.createProject({ name: "Integration", workspaceId: "workspace:integration" });
  const parent = store.createWorkerSession({ projectId: project.id, title: "Parent"});
  const children = ["Child_one", "Child_two"].map(title => store.createWorkerSession({ projectId: project.id, title, parentWorkerSessionId: parent.id }, {}, {
    expectedParentResourceVersion: store.getWorkerSession(parent.id).ownership_revision
  }));
  const trees = new Map();
  for (const [index, task] of [parent, ...children].entries()) {
    const path = join(directory, `tree-${index}`), branchName = `delivery-${index}`;
    await git(mainPath, ["worktree", "add", "-b", branchName, path, baseHead]);
    const { worktreeId } = await inspectGitWorkspace(path);
    // Startup allocation proof is a separate tested boundary. This fixture binds
    // proven allocations directly so these tests exercise real Git freshness,
    // immutable acceptance storage, and operation direction without a Provider.
    store.db.run(`INSERT INTO session_delivery_worktrees
      (worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at) VALUES (?,?,?,?,?,?)`,
    [task.id, repositoryId, worktreeId, `startup:${index}`, now, now]);
    store.db.run(`INSERT INTO git_worktrees
      (worktree_id,repository_id,path,canonical_path,availability,inventory_version,observed_at,branch_name)
      VALUES (?,?,?,?,?,?,?,?)`, [worktreeId,repositoryId,path,path,"available","fixture:1",now,branchName]);
    trees.set(task.id, { worktreeId, repositoryId, path, canonicalPath: path,
      branchName, availability: "available", isMain: false, isDetached: false });
  }
  const resolve = workerSessionId => ({ task: store.getWorkerSession(workerSessionId), binding: store.getWorkerSessionDeliveryBinding(workerSessionId), inventory: trees.get(workerSessionId) });
  const acceptance = new TaskIntegrationAcceptanceService({ store:projectWorkspaceTestStore(store), execGit: git });
  acceptance.delivery.resolveWorkerSessionDelivery = resolve;
  const entities = new ProjectApplicationService({ store: projectWorkspaceTestStore(store) });
  entities.integrationAcceptance = acceptance;
  const hierarchy = new TaskWorktreeHierarchyService({ store:projectWorkspaceTestStore(store), execGit: git });
  hierarchy.resolveWorkerSessionDelivery = resolve;
  const parentTree = trees.get(parent.id);
  const scope = action => ({ version: 1, rootWorkerSessionId: parent.id, action,
    expectedHierarchyRevision: store.getWorkerSession(parent.id).hierarchy_revision, expectedBindingRevision: 1 });
  const inspect = async () => ({ repositoryId, worktrees: [
    { worktreeId: mainWorktreeId, path: mainPath, branchName: "main", isMain: true, headOid: await git(mainPath, ["rev-parse", "HEAD"]) },
    ...await Promise.all([...trees.values()].map(async tree => ({ ...tree, dirty: Boolean(await git(tree.path, ["status", "--porcelain"])), headOid: await git(tree.path, ["rev-parse", "HEAD"]) })))
  ] });
  const commit = async (task, name, contents = name) => {
    const path = trees.get(task.id).path;
    await writeFile(join(path, name), contents);
    await git(path, ["add", name]); await git(path, ["commit", "-m", `Change ${name}`]);
    return (await git(path, ["rev-parse", "HEAD"]));
  };
  const integrate = async () => {
    for (const child of children) await git(parentTree.path, ["merge", "--no-ff", "--no-edit", await git(trees.get(child.id).path, ["rev-parse", "HEAD"])]);
  };
  const capture = requestId => acceptance.captureSnapshot(parent.id, { requestId,
    expectedHierarchyRevision: store.getWorkerSession(parent.id).hierarchy_revision, expectedBindingRevision: 1 });
  return { store, repositoryId, mainWorktreeId, entities, parent, children, trees, mainPath, baseHead, parentTree, acceptance, hierarchy, scope, inspect, commit, integrate, capture };
}

function integrationJobs(f, { beforeMerge = null } = {}) {
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
  const inspect = async () => {
    const inspection = await f.inspect();
    const worktrees = await Promise.all(inspection.worktrees.map(async tree => {
      const statusSummary = await git(tree.path, ["status", "--porcelain=v1"]);
      const conflictFiles = (await git(tree.path, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
      return { ...tree, availability: "available", statusSummary, dirty: Boolean(statusSummary),
        operationState: await manager.integrationOperationState(tree.path), conflictFiles,
        changedFiles: [], isLocked: false, isPrunable: false, isDetached: false,
        aheadOfMain: tree.isMain ? 0 : 1, behindMain: 0, mergedIntoMain: false, sessions: [] };
    }));
    return { ...inspection, inventoryVersion: "fixture:1", mainWorktreeId: f.mainWorktreeId, mainPath: f.mainPath,
      mainHeadOid: worktrees.find(tree => tree.isMain).headOid, worktrees };
  };
  const unused = async () => assert.fail("Clean parent-scoped operations must not auto-commit, spawn Sessions, or alter protection policy");
  const observed = new Map();
  const jobs = new WorktreeIntegrationJobService({ onEvent: (_type, {job}) => {
    if (job) observed.set(job.id, job);
  }, store: projectWorkspaceTestStore(f.store), inspectRepository: inspect,
    inspectCommitProtection: unused, commitChanges: unused, inspectCommitPolicyFiles: unused,
    ignoreCommitPolicyFile: unused, deleteCommitPolicyFile: unused, convertCommitPolicyFileToArtifact: unused,
    allowCommitPolicyFileTracking: unused, recoverGitOperation: unused,
    mergeSource: async input => { if (beforeMerge) await beforeMerge(input); return manager.mergeIntegrationSource(input); },
    abortMerge: input => manager.abortIntegrationMerge(input),
    rebaseSource: input => manager.rebaseIntegrationSource(input),
    // Verify publication using the same checkout identities as the Store and Git inventory.
    inspectMainIntegrationCompletion: async input => {
      assert.equal(input.repositoryId,f.repositoryId);
      const target = (await inspect()).worktrees.find(tree => tree.worktreeId === input.targetWorktreeId);
      assert.ok(target);
      assert.equal(input.targetPath,target.path);
      assert.equal(await git(target.path,["symbolic-ref","--short","HEAD"]),input.branchName);
      assert.equal(await git(target.path,["rev-parse","HEAD"]),input.expectedTargetHead);
      assert.equal(await git(target.path,["status","--porcelain=v1"]),"");
      assert.equal(await manager.integrationOperationState(target.path),null);
      for(const head of input.requiredHeads) await git(target.path,["merge-base","--is-ancestor",head,"HEAD"]);
      return {mainWorktreeId:target.worktreeId,mainHead:input.expectedTargetHead,verifiedHeads:input.requiredHeads};
    },
    inspectSyncWorktree: async ({ item }) => (await inspect()).worktrees.find(tree => tree.worktreeId === item.worktreeId),
    prepareConflictResolution: unused, inspectConflictResolution: unused, launchConflictResolution: unused });
  jobs.observed = observed;
  jobs.hierarchy = f.hierarchy;
  jobs.integrationGraph.hierarchy = f.hierarchy;
  jobs.integrationGraph.acceptance = f.acceptance;
  return jobs;
}

async function startGraph(f, jobs, sources, targetWorktreeId = f.mainWorktreeId) {
  const options = { operationType: "integrate", sourceWorktreeIds: sources, targetWorktreeId };
  const candidate = await jobs.createCandidate(f.repositoryId, options);
  const job = await jobs.startCandidate(f.repositoryId, { ...options, candidateId: candidate.id,
    candidateFingerprint: candidate.planFingerprint, idempotencyKey: `graph:${candidate.id}` });
  return { candidate, job };
}

async function acceptWaitingParent(f) {
  const snapshot = await f.capture(`snapshot:graph-acceptance:${await git(f.parentTree.path, ["rev-parse", "HEAD"])}`);
  f.store.upsertSession({ id: "session:graph-verifier", title: "Verifier", provider: "provider:test", status: "complete", projectId: f.parent.project_id, workerSessionId: f.parent.id });
  await f.entities.recordAcceptanceAssessment(f.parent.id, { sourceSessionId: "session:graph-verifier", integrationSnapshotId: snapshot.snapshotId,
    results: [{ criterion: "Combined changes pass", verdict: "passed", evidence: [{ summary: "Exact integrated code verified", reference: `commit:${snapshot.parentHeadOid}` }] }] });
  return snapshot;
}

async function addStandalone(f, name) {
  const path = join(f.mainPath, "..", name);
  await git(f.mainPath, ["worktree", "add", "-b", name, path, f.baseHead]);
  const { worktreeId } = await inspectGitWorkspace(path);
  const now = new Date().toISOString();
  f.store.db.run(`INSERT INTO git_worktrees (worktree_id,repository_id,path,canonical_path,availability,inventory_version,observed_at,branch_name)
    VALUES (?,?,?,?,?,?,?,?)`, [worktreeId, f.repositoryId, path, path, "available", "fixture:1", now, name]);
  f.trees.set(name, { worktreeId, repositoryId: f.repositoryId, path, canonicalPath: path, branchName: name,
    availability: "available", isMain: false, isDetached: false });
  await f.commit({ id: name }, `${name}.txt`);
  return { path, worktreeId };
}

async function waitForTerminal(jobs, id, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const job = jobs.observed.get(id);
    if (["completed", "paused", "canceled"].includes(job?.status)
      && !jobs.activeJobs.has(id) && !jobs.dispatchSafetyChecks.has(id)) {
      // The completed event precedes the final retirement write. Keep the
      // fixture's database port open until that write has committed.
      if (job.status !== "completed" || !await jobs.store.getWorktreeIntegrationJob(id)) return job;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`Integration job ${id} did not settle`);
}

test("accepted child delivery uses a real scoped Git Job, never main or a sibling",{timeout:60000},async t=>{
  const f=await fixture(t),child=f.children[0],tree=f.trees.get(child.id),manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store)});
  const childHead=await f.commit(child,"delivered.js","export const delivered = true;\n");
  await f.commit(f.children[1],"sibling.js","export const pending = true;\n");
  const siblingHead=await git(f.trees.get(f.children[1].id).path,["rev-parse","HEAD"]);
  const jobs=integrationJobs(f);let cleanupCount=0;
  const service=new ChildTaskDeliveryService({store:projectWorkspaceTestStore(f.store),readChildArtifacts:input=>f.store.getChildArtifactReadPool().readChildArtifacts(input),gitWorkspaces:manager,jobs,artifactService:{childCleanup:{drain:async()=>{}}},deletionService:{
    requestAfterChildDelivery:async()=>{cleanupCount++;return {operation:{operationId:"delete:fixture"}};},
    resumeChildDeliveryDeletion:async()=>{},getOperation:()=>({state:"succeeded"})
  }});
  jobs.onEvent=(type,payload)=>service.onRuntimeEvent(type,payload);
  const completion=new ChildDeliveryApprovalService({store:projectWorkspaceTestStore(f.store)});completion.childDelivery=service;
  const receipt=await completion.issueMacOSIntent(child.id,{requestId:"real:child",interactionId:"real:click",uiSurface:"child_delivery_confirmation",
    displayedWorkerSessionId:child.id,displayedTaskTitle:child.title},{type:"user",id:"user:local-macos"});
  const result=await completion.approveFromMacOS(child.id,{requestId:receipt.requestId,intentToken:receipt.intentToken,idempotencyKey:"real:accept"});
  const id=result.childDelivery.operationId;
  for(let attempt=0;attempt<100;attempt++) {
    await drainChildEffects(service);
    await service.inFlight.get(id);
    const op=(await service.repository.getOperation(id));
    if(["completed","blocked"].includes(op.state)) break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  const op=(await service.repository.getOperation(id));
  assert.equal(op.state,"completed",op.errorMessage ?? JSON.stringify(op.progress));
  assert.equal(cleanupCount,1);
  await git(f.parentTree.path,["merge-base","--is-ancestor",childHead,"HEAD"]);
  assert.equal(await git(f.mainPath,["rev-parse","HEAD"]),f.baseHead);
  assert.equal(await git(f.trees.get(f.children[1].id).path,["rev-parse","HEAD"]),siblingHead);
  assert.equal(await git(tree.path,["rev-parse","HEAD"]),childHead);
});

test("self delivery commits a dirty child and merges into its parent ahead of a follow-up", {timeout:60000}, async t => {
  const f = await fixture(t), child = f.children[0], tree = f.trees.get(child.id);
  const store = projectWorkspaceTestStore(f.store), jobs = integrationJobs(f);
  const service = new ChildTaskDeliveryService({store,jobs,gitWorkspaces:new GitWorkspaceManager({store}),
    readChildArtifacts:input=>f.store.getChildArtifactReadPool().readChildArtifacts(input),
    artifactService:{verifyRepositoryPromotion:async()=>false},deletionService:{},prepareProtection:async()=>{}});
  jobs.authorizeShadowDelivery = async id => Boolean(await service.assertAuthority(id));
  jobs.onEvent = (type,payload)=>service.onRuntimeEvent(type,payload);
  const sessionId = child.id, logicalSessionId = sessionId;
  const agent = f.store.createAgent({name:"Followup",role:"independentContributor"});
  f.store.upsertSession({id:sessionId,title:"Worker",status:"complete",provider:"provider:test",
    sessionKind:"worker",projectId:child.project_id,workerSessionId:child.id,agentId:agent.agentId});
  const route = f.store.createLogicalSessionRoute({logicalSessionId,legacySessionId:sessionId,sessionKind:"worker",
    providerId:"provider:test",providerThreadId:"thread:worker",bindingId:"binding:worker",projectId:child.project_id,
    boundCwd:tree.path,worktreeId:tree.worktreeId,repositoryId:f.repositoryId,sessionName:"Worker"});
  const deliveryId = "mailbox:followup";
  f.store.createUserMessageDelivery({sessionId,binding:route.activeBinding,agentId:agent.agentId,
    messageId:"followup",deliveryId,text:"Continue later",source:{type:"mailbox_event",
      mailboxMessageId:deliveryId,sourceId:"next",coordinationPurpose:"child_instruction"}});
  const now = new Date().toISOString();
  f.store.records.sessionMailbox.insertMessage({messageId:deliveryId,recipientSessionId:logicalSessionId,sourceType:"background",
    sourceId:"next",body:"Continue",priority:50,intent:"action_required",createdAt:now,updatedAt:now,
    authorizationJson:JSON.stringify({ownerLogicalSessionId:logicalSessionId,sourceId:"next",purpose:"child_instruction"})});
  f.store.records.sessionMailbox.setOperation("followup",deliveryId);
  await writeFile(join(tree.path,"base.txt"),"updated\n");
  await writeFile(join(tree.path,"recovery.js"),"export const recovery = true;\n");
  const {operationId} = new ChildTaskDeliveryRepository(f.store).createFromApproval({operationId:"self:deliver"},
    {version:2,workerSessionId:child.id,parentWorkerSessionId:f.parent.id,projectId:child.project_id,sessionIds:[],git:null,artifacts:[]},
    {type:"child_session",id:logicalSessionId},"deliver_only");
  await service.wake(operationId);
  let op;
  for (let i=0;i<100;i++) {
    await drainChildEffects(service);
    op = await service.getOperation(operationId);
    if (["completed","blocked"].includes(op.state) || op.errorCode==="TASK_HIERARCHY_BUSY") break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(op.state,"completed",op.errorMessage ?? JSON.stringify(op.progress));
  assert.equal(await readFile(join(f.parentTree.path,"base.txt"),"utf8"),"updated\n");
  assert.equal(await readFile(join(f.parentTree.path,"recovery.js"),"utf8"),"export const recovery = true;\n");
  assert.equal(await git(tree.path,["status","--porcelain"]),"");
  assert.equal(await git(f.mainPath,["rev-parse","HEAD"]),f.baseHead);
  assert.equal(f.store.getMessageDelivery(deliveryId).status,"queued");
});

test("native delivery preparation commits only child code, and refuses unapproved documents",{timeout:60000},async t=>{
  const f=await fixture(t),child=f.children[0],tree=f.trees.get(child.id),manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store)});
  const parentHead=await git(f.parentTree.path,["rev-parse","HEAD"]);
  const service=new ChildTaskDeliveryService({store:projectWorkspaceTestStore(f.store),readChildArtifacts:input=>f.store.getChildArtifactReadPool().readChildArtifacts(input),gitWorkspaces:manager,jobs:{},artifactService:{verifyRepositoryPromotion:async()=>false},deletionService:{},prepareProtection:async()=>{}});
  await writeFile(join(tree.path,"uncommitted.js"),"export const prepared = true;\n");
  const snapshot=await service.prepareVersion(child.id);
  assert.notEqual(snapshot.git.headOid,f.baseHead);
  assert.equal(await git(tree.path,["status","--porcelain=v1"]),"");
  assert.equal(await git(f.parentTree.path,["rev-parse","HEAD"]),parentHead);
  assert.equal(await git(f.mainPath,["rev-parse","HEAD"]),f.baseHead);
  await writeFile(join(tree.path,"unapproved.md"),"Do not silently track\n");
  await assert.rejects(()=>service.prepareVersion(child.id),{code:"GIT_ARTIFACT_POLICY_REJECTED"});
  assert.equal(await git(tree.path,["rev-parse","HEAD"]),snapshot.git.headOid);
});

test("messages admitted behind an executing integration do not prevent its next step", { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const first = await addStandalone(f, "queued-first"), second = await addStandalone(f, "queued-second");
  const agent = f.store.createAgent({ name: "Queued_worker", role: "independentContributor" });
  const sessionId = "session:queued-worker";
  f.store.upsertSession({ id: sessionId, title: "Queued_worker", status: "complete", provider: "provider:test" });
  const route = f.store.createLogicalSessionRoute({ logicalSessionId: "logical:queued-worker", legacySessionId: sessionId,
    providerId: "provider:test", providerThreadId: "thread:queued-worker", bindingId: "binding:queued-worker",
    boundCwd: second.path, worktreeId: second.worktreeId, repositoryId: f.repositoryId, sessionName: "Queued_worker" });
  let delivered = false;
  const jobs = integrationJobs(f, { beforeMerge: async () => {
    if (delivered) return;
    delivered = true;
    f.store.createUserMessageDelivery({ deliveryId: "delivery:behind", messageId: "message:behind", sessionId,
      binding: route.activeBinding, agentId: agent.agentId, text: "arrived during merge" });
  } });
  const { job } = await startGraph(f, jobs, [first.worktreeId, second.worktreeId]);
  const result = await waitForTerminal(jobs, job.id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(f.store.getMessageDelivery("delivery:behind").status, "queued");
});

test("ordinary subset integration ignores an unrelated dirty parent and leaves unselected standalone sources untouched", async t => {
  const f = await fixture(t);
  const selected = await addStandalone(f, "selected"), unselected = await addStandalone(f, "unselected");
  await writeFile(join(f.parentTree.path, "unrelated-dirty.txt"), "Do not commit this\n");
  const jobs = integrationJobs(f);
  const { candidate, job } = await startGraph(f, jobs, [selected.worktreeId]);
  assert.equal(candidate.plan.blockingRisks.length, 0);
  assert.equal(candidate.plan.orchestration.groups.length, 0);
  assert.deepEqual(candidate.plan.items.map(item => item.worktreeId).sort(), [f.mainWorktreeId, selected.worktreeId].sort());
  const completed = await waitForTerminal(jobs, job.id);
  assert.equal(completed.status, "completed", completed.error);
  const names = await git(f.mainPath, ["ls-tree", "--name-only", "HEAD"]);
  assert.ok(names.includes("selected.txt"));
  assert.equal(names.includes("unselected.txt"), false);
  assert.equal(await git(unselected.path, ["status", "--porcelain"]), "");
  assert.ok((await git(f.parentTree.path, ["status", "--porcelain"])).includes("unrelated-dirty.txt"));
});

test("rollback can restore completed graph targets while source-only Worktrees remain protected", async t => {
  const f = await fixture(t);
  const child = f.children[0], tree = f.trees.get(child.id);
  const childHead = await f.commit(child, "child.txt");
  await git(f.parentTree.path, ["merge", "--no-ff", "--no-edit", childHead]);
  const parentResult = await git(f.parentTree.path, ["rev-parse", "HEAD"]);
  const parentItems = [{ ...f.parentTree, isMain: true, sourceHeadBefore: f.baseHead },
    { ...tree, sourceHeadBefore: childHead, mergeStatus: "completed", mergeMainHead: parentResult }];
  const job = f.store.createWorktreeIntegrationJob({ repositoryId: f.repositoryId, status: "running",
    planFingerprint: "rollback-scope", details: { plan: {
      mainWorktreeId: f.mainWorktreeId, mainPath: f.mainPath, mainHeadBefore: f.baseHead,
      reservedWorktreeIds: [f.mainWorktreeId, ...[...f.trees.values()].map(tree => tree.worktreeId)],
      writeWorktreeIds: [f.mainWorktreeId],
      items: [{ worktreeId: f.mainWorktreeId, path: f.mainPath, branchName: "main", sourceHeadBefore: f.baseHead, isMain: true },
        { ...f.parentTree, sourceHeadBefore: parentResult, mergeStatus: "conflict" }],
      orchestration: { version: 1, groups: [{ rootWorkerSessionId: f.parent.id,
        bindings: [f.parent, ...f.children].map(task => ({ workerSessionId: task.id,
          worktreeId: f.trees.get(task.id).worktreeId, parentWorkerSessionId: task.parent_logical_session_id ?? null })) }] }
    }, graphExecution: { phase: "steps", steps: [{ targetWorktreeId: f.parentTree.worktreeId, items: parentItems }] } } });
  assert.throws(() => f.store.assertStandaloneWorktreeMutation({ paths: [f.parentTree.path], jobId: job.id }),
    { code: "TASK_HIERARCHY_SCOPE_REQUIRED" });
  f.store.updateWorktreeIntegrationJob(job.id, { status: "cancellation_requested", phase: "rollback_running" });
  assert.doesNotThrow(() => f.store.assertStandaloneWorktreeMutation({ paths: [f.parentTree.path], jobId: job.id }));
  assert.throws(() => f.store.assertStandaloneWorktreeMutation({ paths: [tree.path], jobId: job.id }),
    { code: "TASK_HIERARCHY_SCOPE_REQUIRED" });
  f.store.updateWorktreeIntegrationJob(job.id, { status: "paused", phase: "rollback_review" });
  assert.throws(() => f.store.assertStandaloneWorktreeMutation({ paths: [f.parentTree.path], jobId: job.id }),
    { code: "TASK_HIERARCHY_SCOPE_REQUIRED" });
  assert.equal(await git(tree.path, ["rev-parse", "HEAD"]), childHead);
});

test("sync mutates only child while parent and main remain byte-identical", async t => {
  const f = await fixture(t), child = f.children[0], tree = f.trees.get(child.id);
  const parentHead = await f.commit(f.parent, "parent.txt");
  const childHead = await f.commit(child, "child.txt");
  const inspection = await f.inspect();
  const plan = await f.hierarchy.resolveOperationScope(f.repositoryId, {
    operationType: "sync", sourceWorktreeIds: [tree.worktreeId], targetWorktreeId: f.parentTree.worktreeId,
    taskScope: f.scope("sync_children")
  }, inspection);
  const job = f.store.createWorktreeIntegrationJob({ repositoryId: f.repositoryId, status: "running", planFingerprint: "fixture:sync", details: { plan } });
  assert.doesNotThrow(() => f.store.assertStandaloneWorktreeMutation({ paths: [tree.path], readPaths: [f.parentTree.path], jobId: job.id }));
  assert.throws(() => f.store.assertStandaloneWorktreeMutation({ paths: [f.parentTree.path], jobId: job.id }), { code: "TASK_HIERARCHY_SCOPE_REQUIRED" });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
  const result = await manager.rebaseIntegrationSource({ path: tree.path, expectedSourceHead: childHead,
    targetHead: parentHead, syncStrategy: plan.syncStrategy, jobId: job.id });
  assert.equal(result.rebased, true);
  await git(tree.path, ["merge-base", "--is-ancestor", parentHead, "HEAD"]);
  assert.equal(await git(f.parentTree.path, ["rev-parse", "HEAD"]), parentHead);
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), f.baseHead);
});

test("child conflict remains in parent for explicit recovery and does not advance main", async t => {
  const f = await fixture(t), child = f.children[0], tree = f.trees.get(child.id);
  const parentHead = await f.commit(f.parent, "base.txt", "parent version\n");
  const childHead = await f.commit(child, "base.txt", "child version\n");
  const plan = await f.hierarchy.resolveOperationScope(f.repositoryId, {
    operationType: "merge", sourceWorktreeIds: [tree.worktreeId], targetWorktreeId: f.parentTree.worktreeId,
    taskScope: f.scope("merge_children")
  }, await f.inspect());
  const job = f.store.createWorktreeIntegrationJob({ repositoryId: f.repositoryId, status: "running", planFingerprint: "fixture:conflict", details: { plan } });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
  await assert.rejects(() => manager.mergeIntegrationSource({ mainPath: f.parentTree.path,
    sourcePath: tree.path, sourceHead: childHead, expectedMainHead: parentHead, jobId: job.id }), { code: "MERGE_CONFLICT" });
  assert.equal(await git(f.parentTree.path, ["rev-parse", "MERGE_HEAD"]), childHead);
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), f.baseHead);
  assert.equal(await git(tree.path, ["rev-parse", "HEAD"]), childHead);
  await assert.rejects(() => manager.abortIntegrationMerge({ mainPath:f.parentTree.path,sourceHead:childHead,expectedMainHead:parentHead }),{code:"TASK_HIERARCHY_SCOPE_REQUIRED"});
  await manager.abortIntegrationMerge({ mainPath: f.parentTree.path, sourceHead: childHead, expectedMainHead: parentHead,jobId:job.id });
  assert.equal(await git(f.parentTree.path, ["rev-parse", "HEAD"]), parentHead);
});

test("final promotion policy rejects unmanaged Markdown and managed runtime content without mutating main", async t => {
  const f = await fixture(t), manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
  const head = await f.commit(f.parent, "unauthorized.md", "Unapproved artifact\n");
  await assert.rejects(() => manager.assertIntegrationTreePolicy(f.mainPath, head, f.baseHead), { code: "GIT_ARTIFACT_POLICY_REJECTED" });
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), f.baseHead);
  await mkdir(join(f.parentTree.path, ".corptie"));
  await writeFile(join(f.parentTree.path, ".corptie", "private.json"), "{}");
  await git(f.parentTree.path, ["add", "-f", ".corptie/private.json"]); await git(f.parentTree.path, ["commit", "-m", "Unsafe runtime content"]);
  const unsafeHead = await git(f.parentTree.path, ["rev-parse", "HEAD"]);
  await assert.rejects(() => manager.assertIntegrationTreePolicy(f.mainPath, unsafeHead, f.baseHead), { code: "GIT_ARTIFACT_POLICY_REJECTED" });
});

test("reviewed hierarchy Job merges both children into parent then synchronizes children without writing parent or main", async t => {
  const f = await fixture(t), jobs = integrationJobs(f);
  const heads = await Promise.all(f.children.map((child, index) => f.commit(child, `child-${index}.txt`)));
  const sourceWorktreeIds = f.children.map(child => f.trees.get(child.id).worktreeId);
  const plan = await jobs.preflight(f.repositoryId, { operationType: "batch_merge", sourceWorktreeIds,
    targetWorktreeId: f.parentTree.worktreeId, taskScope: f.scope("merge_children") });
  assert.deepEqual(plan.plan.writeWorktreeIds, [f.parentTree.worktreeId]);
  assert.ok(plan.plan.items.every(item => item.commitStatus === "not_needed"));
  await jobs.confirm(plan.id, { confirmed: true, planFingerprint: plan.planFingerprint });
  const merged = await waitForTerminal(jobs, plan.id);
  assert.equal(merged.status, "completed", JSON.stringify(merged));
  const parentHead = await git(f.parentTree.path, ["rev-parse", "HEAD"]);
  for (const head of heads) await git(f.parentTree.path, ["merge-base", "--is-ancestor", head, parentHead]);
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), f.baseHead);
  const sync = await jobs.preflight(f.repositoryId, { operationType: "one_way_sync", sourceWorktreeIds,
    targetWorktreeId: f.parentTree.worktreeId, taskScope: f.scope("sync_children") });
  assert.deepEqual(sync.plan.writeWorktreeIds, sourceWorktreeIds);
  await jobs.confirm(sync.id, { confirmed: true, planFingerprint: sync.planFingerprint });
  const synchronized = await waitForTerminal(jobs, sync.id);
  assert.equal(synchronized.status, "completed", JSON.stringify(synchronized));
  for (const child of f.children) await git(f.trees.get(child.id).path, ["merge-base", "--is-ancestor", parentHead, "HEAD"]);
  assert.equal(await git(f.parentTree.path, ["rev-parse", "HEAD"]), parentHead);
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), f.baseHead);
});

test("manual approval is exact-version, user-only, idempotent, never fabricates model evidence or advances main",async t=>{
  const f=await fixture(t); await freezeFixtureBases(f);
  await f.commit(f.children[0],"manual.txt"); await f.integrate();
  const user={type:"user",id:"user:local-macos"};
  const request={requestId:"manual-prepare-1",expectedHierarchyRevision:f.store.getWorkerSession(f.parent.id).hierarchy_revision,expectedBindingRevision:1};
  await assert.rejects(()=>f.acceptance.prepareUserApproval(f.parent.id,request,{type:"session",id:"session:agent"}),{code:"DIRECT_USER_INTENT_REQUIRED"});
  const intent=await f.acceptance.prepareUserApproval(f.parent.id,request,user);
  assert.equal((await f.acceptance.prepareUserApproval(f.parent.id,request,user)).confirmationToken,intent.confirmationToken);
  const input={requestId:"manual-confirm-1",snapshotId:intent.snapshotId,confirmationToken:intent.confirmationToken,acknowledgedAutomatedFailure:false};
  await assert.rejects(()=>f.acceptance.confirmUserApproval(f.parent.id,input,{type:"user",id:"user:device:other"}),{code:"USER_APPROVAL_INTENT_INVALID"});
  const before=f.store.getWorkerSession(f.parent.id);
  const results=await Promise.all([f.acceptance.confirmUserApproval(f.parent.id,input,user),f.acceptance.confirmUserApproval(f.parent.id,input,user)]);
  assert.equal(results[0].receiptId,results[1].receiptId);
  assert.equal(results[0].approvalSource,"manual_user"); assert.equal(results[0].testedHeadOid,null);
  assert.equal(results[0].canPromote,true);
  assert.equal(f.store.getWorkerSession(f.parent.id).acceptance_assessment_json,before.acceptance_assessment_json);
  assert.equal(f.store.getWorkerSession(f.parent.id).lifecycle_state,before.lifecycle_state);
  assert.equal(await git(f.mainPath,["rev-parse","HEAD"]),f.baseHead);
  await f.commit(f.parent,"changed-after-approval.txt");
  assert.equal((await f.acceptance.readStatus(f.parent.id)).state,"stale");
  assert.equal((await f.acceptance.readStatus(f.parent.id)).canPromote,true);
});

test("manual confirmation rejects a changed version, expired intent, revoked device and unacknowledged automated failure",async t=>{
  const f=await fixture(t); await freezeFixtureBases(f);
  await f.commit(f.children[0],"failure.txt"); await f.integrate();
  f.store.db.run("UPDATE logical_sessions SET acceptance_assessment_json=? WHERE logical_session_id=?",[JSON.stringify({status:"failed",results:[{verdict:"failed"}]}),f.parent.id]);
  const user={type:"user",id:"user:device:paired"};
  const intent=await f.acceptance.prepareUserApproval(f.parent.id,{requestId:"manual-failure-1",expectedHierarchyRevision:f.store.getWorkerSession(f.parent.id).hierarchy_revision,expectedBindingRevision:1},user);
  const input={requestId:"manual-failure-confirm",snapshotId:intent.snapshotId,confirmationToken:intent.confirmationToken};
  await assert.rejects(()=>f.acceptance.confirmUserApproval(f.parent.id,input,user),{code:"AUTOMATED_FAILURE_ACKNOWLEDGEMENT_REQUIRED"});
  await assert.rejects(()=>f.acceptance.confirmUserApproval(f.parent.id,{...input,acknowledgedAutomatedFailure:true},user,{revalidate:()=>{throw Object.assign(new Error("revoked"),{code:"DEVICE_REVOKED"});}}),{code:"DEVICE_REVOKED"});
  await f.commit(f.parent,"changed-before-confirm.txt");
  const historical=await f.acceptance.confirmUserApproval(f.parent.id,{...input,acknowledgedAutomatedFailure:true},user);
  assert.equal(historical.state,"stale");assert.equal(historical.canPromote,true);
  f.acceptance.now=()=>new Date("2099-01-01T00:00:00.000Z");
  await assert.rejects(()=>f.acceptance.confirmUserApproval(f.parent.id,{...input,requestId:"expired-new-request",acknowledgedAutomatedFailure:true},user),{code:"USER_APPROVAL_INTENT_EXPIRED"});
});

test("snapshots include pending children and remain immutable independent of Git capability", async t => {
  const f = await fixture(t);
  await f.commit(f.children[0], "one.txt"); await f.commit(f.children[1], "two.txt");
  const pending=await f.capture("snapshot:before-merge");
  assert.ok(pending.children.some(child=>!child.includedInParent));
  await f.integrate();
  const snapshot = await f.capture("snapshot:after-merge");
  assert.equal(snapshot.children.length, 2);
  assert.ok(snapshot.children.every(child => child.includedInParent));
  assert.deepEqual(await f.capture("snapshot:after-merge"), snapshot);
  assert.equal((await f.acceptance.readStatus(f.parent.id)).canPromote, true);
  assert.throws(() => f.store.db.run("UPDATE session_integration_snapshots SET scope_hash='forged' WHERE snapshot_id=?", [snapshot.snapshotId]), /IMMUTABLE/);
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), f.baseHead);
});

test("only bound-session evidence grants fresh acceptance and child changes invalidate it", async t => {
  const f = await fixture(t);
  await f.commit(f.children[0], "one.txt"); await f.commit(f.children[1], "two.txt"); await f.integrate();
  const snapshot = await f.capture("snapshot:acceptance");
  f.store.upsertSession({ id: f.parent.id, title: "Verifier", provider: "provider:test", status: "complete", projectId:f.parent.project_id, workerSessionId: f.parent.id });
  f.store.upsertSession({ id: f.children[0].id, title: "Child", provider: "provider:test", status: "complete", projectId:f.parent.project_id, workerSessionId: f.children[0].id });
  const input = { sourceSessionId: f.parent.id, integrationSnapshotId: snapshot.snapshotId,
    results: [{ criterion: "Combined changes pass", verdict: "passed", evidence: [{ summary: "Integration verification passed", reference: `commit:${snapshot.parentHeadOid}` }] }] };
  await assert.rejects(() => f.entities.recordAcceptanceAssessment(f.parent.id, { ...input, sourceSessionId: f.children[0].id }), { code: "ACCEPTANCE_SOURCE_MISMATCH" });
  await f.entities.recordAcceptanceAssessment(f.parent.id, input);
  const passed = await f.acceptance.readStatus(f.parent.id);
  assert.equal(passed.state, "passed"); assert.equal(passed.testedHeadOid, snapshot.parentHeadOid);
  assert.equal(f.store.getWorkerSession(f.parent.id).archived, 0);
  const job = f.store.createWorktreeIntegrationJob({ repositoryId: f.repositoryId, status: "running", planFingerprint: "fixture:promotion",
    details: { plan: { taskScope: { ...f.scope("promote_parent"), acceptanceReceiptId: passed.receiptId },
      reservedWorktreeIds: [f.mainWorktreeId, ...[...f.trees.values()].map(tree => tree.worktreeId)], writeWorktreeIds: [f.mainWorktreeId] } } });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
  const promoted = await manager.mergeIntegrationSource({ mainPath: f.mainPath, sourcePath: f.parentTree.path,
    sourceHead: passed.testedHeadOid, expectedMainHead: f.baseHead, mergeStrategy: "ff-only", jobId: job.id });
  assert.equal(promoted.mainHead, snapshot.parentHeadOid);
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), snapshot.parentHeadOid);
  f.store.updateWorktreeIntegrationJob(job.id, { status: "completed" });
  await f.commit(f.children[0], "later.txt");
  const unintegrated = await f.acceptance.readStatus(f.parent.id);
  assert.equal(unintegrated.canPromote, true);
  assert.equal(unintegrated.hasUnintegratedChildren, true);
  assert.equal((await f.acceptance.validateSnapshotForAssessment(f.store.getWorkerSession(f.parent.id),input)).snapshotId,snapshot.snapshotId);
  await f.commit(f.parent, "parent-later.txt");
  await f.integrate();
  assert.equal((await f.acceptance.readStatus(f.parent.id)).state, "stale");
});

test("parent publication includes only its current branch and leaves unmerged children untouched",async t=>{
  const f=await fixture(t);await freezeFixtureBases(f);
  const parentHead=await f.commit(f.parent,"parent-only.js"),child=f.children[0];
  const childHead=await f.commit(child,"unmerged-child.js");
  const jobs=integrationJobs(f),{job,candidate}=await startGraph(f,jobs,[f.parentTree.worktreeId]);
  assert.equal(candidate.plan.orchestration.groups[0].childWorktreeIds.length,0);
  assert.ok(!candidate.plan.orchestration.steps.some(step=>step.kind==="acceptance"));
  const result=await waitForTerminal(jobs,job.id);assert.equal(result.status,"completed",result.error);
  await git(f.mainPath,["merge-base","--is-ancestor",parentHead,"HEAD"]);
  assert.equal((await git(f.mainPath,["ls-tree","--name-only","HEAD"])).includes("unmerged-child.js"),false);
  assert.equal(await git(f.trees.get(child.id).path,["rev-parse","HEAD"]),childHead);
});

test("explicit child publication includes that child and excludes unselected siblings",async t=>{
  const f=await fixture(t);await freezeFixtureBases(f);
  await f.commit(f.children[0],"selected-child.js");await f.commit(f.children[1],"pending-sibling.js");
  const jobs=integrationJobs(f),{job,candidate}=await startGraph(f,jobs,[f.trees.get(f.children[0].id).worktreeId]);
  assert.equal(candidate.plan.orchestration.addedWorktreeIds.length,1);
  const result=await waitForTerminal(jobs,job.id);assert.equal(result.status,"completed",result.error);
  const names=await git(f.mainPath,["ls-tree","--name-only","HEAD"]);
  assert.ok(names.includes("selected-child.js"));assert.ok(!names.includes("pending-sibling.js"));
  assert.ok(result.graphExecution.steps.every(step=>step.status==="completed"));
});

test("child conflict stays actionable across a normal child commit and resumes after manual resolution",async t=>{
  const f=await fixture(t),child=f.children[0],tree=f.trees.get(child.id);
  await f.commit(f.parent,"conflict.js","parent\n");await f.commit(child,"conflict.js","child\n");
  const jobs=integrationJobs(f),{job}=await startGraph(f,jobs,[tree.worktreeId]);
  const conflicted=await waitForTerminal(jobs,job.id);assert.equal(conflicted.phase,"conflict",conflicted.error);
  await writeFile(join(f.parentTree.path,"conflict.js"),"resolved\n");
  await git(f.parentTree.path,["add","conflict.js"]);await git(f.parentTree.path,["commit","--no-edit"]);
  await f.commit(child,"followup.js");
  await jobs.retry(job.id);
  const completed=await waitForTerminal(jobs,job.id);assert.equal(completed.status,"completed",completed.error);
  assert.equal(await git(f.mainPath,["show","HEAD:conflict.js"]),"resolved");
  assert.ok((await git(f.mainPath,["ls-tree","--name-only","HEAD"])).includes("followup.js"));
});

test("old reviewed versions refresh automatically before execution and Task hierarchy changes do not require a new confirmation",async t=>{
  const f=await fixture(t),child=f.children[0],tree=f.trees.get(child.id),jobs=integrationJobs(f);
  const plan=await jobs.preflight(f.repositoryId,{operationType:"batch_merge",sourceWorktreeIds:[tree.worktreeId],
    targetWorktreeId:f.parentTree.worktreeId,taskScope:f.scope("merge_children")});
  const head=await f.commit(child,"new-after-preview.js");
  f.store.createWorkerSession({projectId:f.parent.project_id,title:"Another_child",parentWorkerSessionId:f.parent.id});
  await jobs.confirm(plan.id,{confirmed:true,planFingerprint:plan.planFingerprint});
  const completed=await waitForTerminal(jobs,plan.id);assert.equal(completed.status,"completed",completed.error);
  await git(f.parentTree.path,["merge-base","--is-ancestor",head,"HEAD"]);
  assert.equal(await git(f.mainPath,["rev-parse","HEAD"]),f.baseHead);
});

test("canceling a real conflict preserves earlier merged child code and does not publish main",async t=>{
  const f=await fixture(t);await f.commit(f.parent,"shared.js","parent\n");
  // The integration graph orders siblings by Worktree ID, which depends on
  // the temp directory. Put the conflict second so a prior merge really exists.
  const [clean,conflict]=[...f.children].sort((a,b)=>f.trees.get(a.id).worktreeId.localeCompare(f.trees.get(b.id).worktreeId));
  const first=await f.commit(clean,"first-child.js");await f.commit(conflict,"shared.js","child\n");
  const jobs=integrationJobs(f),{job}=await startGraph(f,jobs,f.children.map(child=>f.trees.get(child.id).worktreeId));
  const paused=await waitForTerminal(jobs,job.id);assert.equal(paused.phase,"conflict",paused.error);
  await git(f.parentTree.path,["merge-base","--is-ancestor",first,"HEAD"]);
  await jobs.cancel(job.id);await waitForTerminal(jobs,job.id);
  await git(f.parentTree.path,["merge-base","--is-ancestor",first,"HEAD"]);
  assert.equal(await git(f.mainPath,["rev-parse","HEAD"]),f.baseHead);
});

test("unverified integration keeps the Session open and source authority scoped",async t=>{
  const f=await fixture(t);await f.commit(f.children[0],"pending.js");
  assert.equal(f.store.getWorkerSession(f.parent.id).archived, 0);
  const status=await f.acceptance.readStatus(f.parent.id);assert.equal(status.canPromote,true);
  assert.equal(status.state,"not_recorded");assert.equal(status.hasUnintegratedChildren,true);
  const ids=f.children.map(child=>f.trees.get(child.id).worktreeId),input={operationType:"merge",sourceWorktreeIds:ids,
    targetWorktreeId:f.parentTree.worktreeId,taskScope:{...f.scope("merge_children"),expectedHierarchyRevision:1}};
  await f.hierarchy.resolveOperationScope(f.repositoryId,input,await f.inspect());
  const inspection=await f.inspect();
  await assert.rejects(()=>f.hierarchy.resolveOperationScope(f.repositoryId,{...input,targetWorktreeId:f.mainWorktreeId},inspection),{code:"CHILD_TARGET_NOT_PARENT"});
});

for(const action of ["delete","ignore","artifact"]) test(`publication Markdown ${action} remains an actual document authorization boundary without an acceptance gate`,async t=>{
  const f=await fixture(t);await f.commit(f.parent,"policy.md","unapproved\n");
  const jobs=integrationJobs(f),manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store)});
  jobs.inspectCommitPolicyFiles=input=>manager.inspectIntegrationMarkdownFiles(input);
  jobs.deleteCommitPolicyFile=input=>manager.deleteIntegrationMarkdownFile(input);
  jobs.ignoreCommitPolicyFile=input=>manager.ignoreIntegrationMarkdownFile(input);
  jobs.convertCommitPolicyFileToArtifact=async input=>{await manager.readIntegrationMarkdownFile(input);await manager.deleteIntegrationMarkdownFile(input);return {artifactId:"artifact:policy"};};
  jobs.inspectCommitProtection=async()=>({protectedPaths:[],localSymlinkPaths:[],warningEnabled:false,requiresDecision:false});
  jobs.commitChanges=input=>manager.commitIntegrationChanges(input);
  const {job}=await startGraph(f,jobs,[f.parentTree.worktreeId]);
  const policy=await waitForTerminal(jobs,job.id);assert.equal(policy.phase,"awaiting_commit_policy_resolution",policy.error);
  await jobs.resolveCommitPolicy(job.id,{blockerId:policy.commitPolicyBlocker.id,version:policy.commitPolicyBlocker.version,
    decisions:[{path:"policy.md",action}]});
  const completed=await waitForTerminal(jobs,job.id);assert.equal(completed.status,"completed",completed.error);
  assert.ok(!(await git(f.mainPath,["ls-tree","--name-only","HEAD"])).includes("policy.md"));
});

test("new committed code after human approval is delivered under the same operation without rewriting original approval",async t=>{
  const f=await fixture(t),child=f.children[0],manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store)}),jobs=integrationJobs(f);
  let cleaned=0;
  const service=new ChildTaskDeliveryService({store:projectWorkspaceTestStore(f.store),readChildArtifacts:input=>f.store.getChildArtifactReadPool().readChildArtifacts(input),gitWorkspaces:manager,jobs,artifactService:{childCleanup:{drain:async()=>{}}},deletionService:{
    requestAfterChildDelivery:async()=>{cleaned++;return {operation:{operationId:"delete:late"}};},
    resumeChildDeliveryDeletion:async()=>{},getOperation:()=>({state:"succeeded"})}});
  jobs.onEvent=(type,payload)=>service.onRuntimeEvent(type,payload);
  const completion=new ChildDeliveryApprovalService({store:projectWorkspaceTestStore(f.store)});completion.childDelivery=service;
  const intent=await completion.issueMacOSIntent(child.id,{requestId:"approve-before-late",interactionId:"click-late",uiSurface:"child_delivery_confirmation",displayedWorkerSessionId:child.id,displayedTaskTitle:child.title},{type:"user",id:"user:local-macos"});
  const result=await completion.approveFromMacOS(child.id,{requestId:intent.requestId,intentToken:intent.intentToken,idempotencyKey:"approve-before-late"});
  const opId=result.childDelivery.operationId,approvalId=(await service.repository.getOperation(opId)).approvalOperationId;
  const original=JSON.stringify(f.store.getWorkerSessionCompletionOperation(approvalId));
  const latest=await f.commit(child,"after-approval.js");
  await service.wake(opId);
  for(let i=0;i<100;i++){await drainChildEffects(service);await service.inFlight.get(opId);if(["completed","blocked"].includes((await service.repository.getOperation(opId)).state))break;await new Promise(resolve=>setTimeout(resolve,20));}
  const final=(await service.repository.getOperation(opId));assert.equal(final.state,"completed",final.errorMessage ?? JSON.stringify(final.progress));assert.equal(cleaned,1);
  await git(f.parentTree.path,["merge-base","--is-ancestor",latest,"HEAD"]);
  assert.equal(JSON.stringify(f.store.getWorkerSessionCompletionOperation(approvalId)),original);
  assert.equal(final.snapshot.git.headOid,latest);
});

test("a historical grandchild publishes through each immediate parent and leaves unrelated siblings unmerged",async t=>{
  const f=await fixture(t),parent=f.children[0];
  const row=f.store.createWorkerSession({projectId:f.parent.project_id,title:"Grandchild"});
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[parent.id,row.id]);
  const grandchild=f.store.getWorkerSession(row.id);
  const path=join(f.mainPath,"..","grandchild"),branch="grandchild",now=new Date().toISOString();
  await git(f.mainPath,["worktree","add","-b",branch,path,await git(f.trees.get(parent.id).path,["rev-parse","HEAD"])]);
  const { worktreeId } = await inspectGitWorkspace(path);
  f.store.db.run(`INSERT INTO session_delivery_worktrees(worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at) VALUES (?,?,?,?,?,?)`,[grandchild.id,f.repositoryId,worktreeId,"startup:grandchild",now,now]);
  f.store.db.run(`INSERT INTO git_worktrees(worktree_id,repository_id,path,canonical_path,availability,inventory_version,observed_at,branch_name) VALUES (?,?,?,?,?,?,?,?)`,[worktreeId,f.repositoryId,path,path,"available","fixture:1",now,branch]);
  f.trees.set(grandchild.id,{worktreeId,repositoryId:f.repositoryId,path,canonicalPath:path,branchName:branch,availability:"available",isMain:false,isDetached:false});
  const head=await f.commit(grandchild,"grandchild.js");await f.commit(f.children[1],"sibling-pending.js");
  const jobs=integrationJobs(f),{job}=await startGraph(f,jobs,[worktreeId]);
  const completed=await waitForTerminal(jobs,job.id);assert.equal(completed.status,"completed",completed.error);
  for(const target of [f.trees.get(parent.id).path,f.parentTree.path,f.mainPath]) await git(target,["merge-base","--is-ancestor",head,"HEAD"]);
  assert.ok(!(await git(f.mainPath,["ls-tree","--name-only","HEAD"])).includes("sibling-pending.js"));
});

test("a child from a historical snapshot merges its full branch into the parent", async t => {
  const f = await fixture(t);
  const child = f.children[0];
  const source = f.trees.get(child.id);
  const snapshotCommit = await f.commit(child, "discarded.txt", "historical parent edit");
  const sourceHead = await f.commit(child, "delivered.js");
  const targetHead = await f.commit(f.parent, "parent-only.js");
  const manager = new GitWorkspaceManager({store: projectWorkspaceTestStore(f.store)});
  const plan = await f.hierarchy.resolveOperationScope(f.repositoryId, {
    operationType: "merge", sourceWorktreeIds: [source.worktreeId],
    targetWorktreeId: f.parentTree.worktreeId, taskScope: f.scope("merge_children")
  }, await f.inspect());
  const job = f.store.createWorktreeIntegrationJob({repositoryId: f.repositoryId,
    status: "running", planFingerprint: "historical-child", details: {plan}});
  await manager.mergeIntegrationSource({mainPath: f.parentTree.path, sourcePath: source.path,
    sourceHead, expectedMainHead: targetHead, snapshotBase: {baseCommitOid: snapshotCommit}, jobId: job.id});
  await git(f.parentTree.path, ["merge-base", "--is-ancestor", sourceHead, "HEAD"]);
  assert.equal(await git(f.parentTree.path, ["show", "HEAD:discarded.txt"]), "historical parent edit");
});

test("dirty merge source is committed on its own branch, and dirty target changes survive",async t=>{
  const f=await fixture(t),child=f.children[0],source=f.trees.get(child.id),manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store)});
  await writeFile(join(source.path,"unsaved.js"),"export const unsaved = true;\n");
  await writeFile(join(f.parentTree.path,"base.txt"),"local parent edit\n");
  const plan=await f.hierarchy.resolveOperationScope(f.repositoryId,{operationType:"merge",sourceWorktreeIds:[source.worktreeId],targetWorktreeId:f.parentTree.worktreeId,taskScope:f.scope("merge_children")},await f.inspect());
  const job=f.store.createWorktreeIntegrationJob({repositoryId:f.repositoryId,status:"running",planFingerprint:"dirty-snapshot",details:{plan}});
  const originalHead=await git(source.path,["rev-parse","HEAD"]);
  const commit=await manager.commitIntegrationChanges({path:source.path,expectedHead:originalHead,commitMessage:"Prepare child",jobId:job.id});
  assert.equal(await git(source.path,["rev-parse","HEAD^"]),originalHead);
  assert.equal(await git(source.path,["status","--porcelain"]),"");
  const merged=await manager.mergeIntegrationSource({mainPath:f.parentTree.path,sourcePath:source.path,sourceHead:commit.headOid,expectedMainHead:f.baseHead,jobId:job.id});
  assert.equal(merged.merged,true);assert.equal(await git(f.parentTree.path,["show","HEAD:unsaved.js"]),"export const unsaved = true;");
  assert.equal(await readFile(join(f.parentTree.path,"base.txt"),"utf8"),"local parent edit\n");
  assert.ok((await git(f.parentTree.path,["status","--porcelain=v1"])).includes("base.txt"));
});

test("one-click graph commits dirty children to their branches before any merge", async t => {
  const f = await fixture(t);
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
  const sources = f.children.map(child => f.trees.get(child.id));
  const before = await Promise.all(sources.map(async source => (await git(source.path, ["rev-parse", "HEAD"]))));
  for (const [index, source] of sources.entries()) await writeFile(join(source.path, `dirty-${index}.js`), `export const value = ${index};\n`);
  const jobs = integrationJobs(f, { beforeMerge: async () => {
    for (const source of sources) assert.equal(await git(source.path, ["status", "--porcelain=v1"]), "");
  } });
  jobs.inspectCommitProtection = async () => ({ privateFiles: [], localSymlinkPaths: [] });
  jobs.commitChanges = input => manager.commitIntegrationChanges(input);
  const { job } = await startGraph(f, jobs, sources.map(source => source.worktreeId));
  const result = await waitForTerminal(jobs, job.id, 60_000);
  assert.ok(["completed", "paused"].includes(result.status), JSON.stringify({status:result.status,phase:result.phase,error:result.error}));

  for (const [index, source] of sources.entries()) {
    const head = await git(source.path, ["rev-parse", "HEAD"]);
    assert.notEqual(head, before[index]);
    assert.equal(await git(source.path, ["status", "--porcelain=v1"]), "");
    assert.match(await git(source.path, ["show", "-s", "--format=%B", "HEAD"]), /Corptie-Integration-Job:/);
  }
});

async function projectIntegrationJobs(f) {
  const jobs = integrationJobs(f);
  const manager = new GitWorkspaceManager({ store: jobs.store });
  const binding = await jobs.store.registerProjectGitBinding({ projectId: f.parent.project_id, repositoryId: f.repositoryId,
    worktreeId: f.mainWorktreeId, branchName: "main", workspaceId: "workspace:integration" });
  jobs.inspectRepository = (id, options) => manager.integrationInspectionForRepository(f.mainPath, id, options);
  jobs.inspectMainIntegrationCompletion = input => manager.inspectMainIntegrationCompletion(input);
  return { jobs, manager, binding };
}

test("automatic follow waits only for execution, then syncs alongside a paused Markdown review", async t => {
  const f = await fixture(t);
  const tree = await addStandalone(f, "follow");
  const agent = f.store.createAgent({ name: "Follow" });
  const projectId = f.parent.project_id;
  const owner = "logical:follow", shadow = "logical:shadow";
  const routes = new Map();
  for (const id of [owner, shadow]) {
    f.store.createOwnedSession({ logicalSessionId: id, projectId, sessionKind: "worker",
      title: id, agentId: agent.agentId, providerId: "test" });
    f.store.upsertSession({ ...f.store.getSession(id), status: "complete" });
    routes.set(id, f.store.createLogicalSessionRoute({ logicalSessionId: id, legacySessionId: id,
      sessionKind: "worker", projectId, bindingId: "b:" + id, providerThreadId: id, providerId: "test",
      providerSessionId: id, worktreeId: tree.worktreeId, repositoryId: f.repositoryId, boundCwd: tree.path }));
  }
  const now = new Date().toISOString();
  f.store.db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES (?,?,?,'ready','{}',?,?)`, [owner, owner, shadow, now, now]);
  const { jobs, manager, binding } = await projectIntegrationJobs(f);
  const store = jobs.store;
  jobs.inspectSyncWorktree = input => manager.inspectSyncWorktree(input);
  jobs.rebaseSource = input => manager.rebaseIntegrationSource(input);
  const addMain = async name => {
    await writeFile(join(f.mainPath, name), name);
    await git(f.mainPath, ["add", name]);
    await git(f.mainPath, ["commit", "-m", name]);
    manager.invalidateInspectionCache(f.repositoryId, "test_main_advanced");
    return git(f.mainPath, ["rev-parse", "HEAD"]);
  };
  const target = await addMain("main-first.txt");
  const manual = f.store.createWorktreeIntegrationJob({ repositoryId: f.repositoryId,
    status: "paused", phase: "awaiting_commit_policy_resolution", planFingerprint: "review",
    details: { plan: { operationType: "merge", projectGitBinding: binding, mainWorktreeId: f.mainWorktreeId,
      items: [tree, f.parentTree] }, commitPolicyBlocker: { worktreeId: f.parentTree.worktreeId, files: [{ path: "plan.md" }] } } });
  for (const id of ["receipt", "queued"]) {
    f.store.createUserMessageDelivery({ sessionId: shadow, messageId: id, deliveryId: "delivery:" + id,
      binding: routes.get(shadow).activeBinding, agentId: agent.agentId, text: "Review",
      source: { type: "mailbox_event", coordinationPurpose: "shadow_report" } });
  }
  f.store.claimAgentTask("receipt");
  f.store.updateMessageDelivery("delivery:receipt", { status: "failed", lastError: "PROVIDER_RECEIPT_MISSING" });
  f.store.db.run(`UPDATE agent_operations SET execution_evidence_json=?
    WHERE operation_id='receipt'`, [JSON.stringify({ restartRecovery: { state: "awaiting_provider_receipt" } })]);
  const turn = executionStatus => f.store.upsertSessionTurn({ sessionId: shadow, bindingId: "b:" + shadow,
    routingVersion: 1, turnId: "shadow:turn", executionStatus });
  const reader = createRepositoryWorktreeStatusReader({ store, gitWorkspaces: manager,
    requireSessionReference: async id => ({ sessionId: id, logicalSessionId: id, metadata: { session: await store.getSession(id) } }) });
  const follow = new WorktreeAutoFollowService({ store, jobs,
    readDetail: id => reader.worktreeDetail(id, { forAutoFollow: true }),
    readHead: path => git(path, ["rev-parse", "HEAD"]) });
  jobs.authorizeAutomaticFollow = job => follow.authorizes(job);
  await follow.set(owner, { enabled: true, expectedWorktreeId: tree.worktreeId });
  turn("running");
  await follow.tick();
  assert.equal((await follow.state(tree.worktreeId)).reason, "SESSION_BUSY");
  assert.equal(jobs.observed.size, 0);
  turn("blocked");
  const sync = async head => {
    await follow.tick();
    const state = await follow.state(tree.worktreeId);
    assert.ok(state.jobId, JSON.stringify(state));
    const result = await waitForTerminal(jobs, state.jobId);
    assert.equal(result.status, "completed", result.error);
    await git(tree.path, ["merge-base", "--is-ancestor", head, "HEAD"]);
    assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), head);
    assert.deepEqual(f.store.getWorktreeIntegrationJob(manual.id), manual);
    assert.equal(f.store.getAgentTask("receipt").status, "running");
    assert.equal(f.store.getMessageDelivery("delivery:queued").status, "queued");
  };
  await sync(target);
  turn("completed");
  // The target can advance again before the next poll sees the first success.
  await sync(await addMain("main-second.txt"));
  await follow.tick();
  assert.equal((await follow.state(tree.worktreeId)).status, "aligned");
});

test("Markdown ownership follows the source Session or an explicitly reviewed project, never a sibling project", async t => {
  const f = await fixture(t);
  const { jobs: { store }, binding } = await projectIntegrationJobs(f);
  const other = await addStandalone(f, "other");
  const workspace = f.store.createWorkspace({ kind: "linkedLocal", ownership: "userManaged", rootPath: other.path });
  const sibling = f.store.createProject({ name: "Other", workspaceId: workspace.workspaceId });
  await store.registerProjectGitBinding({ projectId: sibling.id, repositoryId: f.repositoryId,
    worktreeId: other.worktreeId, branchName: "other", workspaceId: workspace.workspaceId });
  const external = await addStandalone(f, "external");
  const job = f.store.createWorktreeIntegrationJob({ repositoryId: f.repositoryId, status: "paused",
    phase: "awaiting_commit_policy_resolution", planFingerprint: "fixture:policy", details: {} });
  const read = (worktreeId, { selected = true, target = binding, associations = [] } = {}) => {
    const plan = { repositoryId: f.repositoryId, projectGitBinding: target, items: [{ worktreeId, associations }],
      orchestration: { mainWorktreeId: binding.worktreeId, requestedWorktreeIds: selected ? [worktreeId] : [] } };
    f.store.updateWorktreeIntegrationJob(job.id, { details: { plan, commitPolicyBlocker: { worktreeId } } });
    return store.readCommitPolicyArtifactBinding(job.id, worktreeId);
  };
  const projectOwner = { projectId: binding.projectId, workerSessionId: null, sessionId: null };
  assert.deepEqual(await read(external.worktreeId), projectOwner);
  assert.deepEqual(await read(f.parentTree.worktreeId, { selected: false }), projectOwner);
  const ambiguous = { code: "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS", statusCode: 409 };
  await assert.rejects(read(external.worktreeId, { selected: false }), ambiguous);
  await assert.rejects(read(external.worktreeId, { target: null }), ambiguous);
  await assert.rejects(read(other.worktreeId), ambiguous);
  await assert.rejects(read(external.worktreeId, { target: { ...binding, revision: binding.revision + 1 } }),
    { code: "PROJECT_GIT_BINDING_CHANGED" });
  f.store.upsertSession({ id: f.parent.id, title: "Parent", provider: "provider:test", status: "complete",
    sessionKind: "worker", projectId: binding.projectId, workerSessionId: f.parent.id });
  const associations = [{ workerSessionId: f.parent.id, sessionId: f.parent.id }];
  assert.deepEqual(await read(f.parentTree.worktreeId, { associations }),
    { projectId: binding.projectId, workerSessionId: f.parent.id, sessionId: f.parent.id });
  await assert.rejects(read(other.worktreeId, { associations }), ambiguous);
});

for (const { stage, action, bound = true, operation = "integrate" } of [
  { stage: "worktree_commit", action: "artifact" },
  { stage: "merge_source", action: "artifact" },
  { stage: "worktree_commit", action: "delete" },
  { stage: "merge_source", action: "delete" },
  { stage: "merge_source", action: "delete", bound: false },
  { stage: "merge_source", action: "delete", bound: false, operation: "batch_merge" }
]) {
  test(`paired Markdown ${action} on an explicit source at ${stage} (${operation}, bound target: ${bound})`, async t => {
    const f = await fixture(t);
    const source = await addStandalone(f, "external");
    const name = "TWO_APP_MIGRATION_PLAN.md";
    const contents = "# Migration\n";
    const decisions = [{ path: name, action }];
    if (stage === "merge_source") await f.commit({ id: "external" }, name, contents);
    else {
      await writeFile(join(source.path, name), contents);
      if (action === "artifact") {
        await writeFile(join(source.path, "approved.md"), "exact version\n");
        decisions.push({ path: "approved.md", action: "track" });
      } else {
        await git(source.path, ["add", "--", name]);
        await writeFile(join(source.path, "pending.txt"), "keep this change\n");
      }
    }
    const sourceHead = await git(source.path, ["rev-parse", "HEAD"]);
    const store = projectWorkspaceTestStore(f.store);
    const binding = bound ? await store.registerProjectGitBinding({ projectId: f.parent.project_id, repositoryId: f.repositoryId,
      worktreeId: f.mainWorktreeId, branchName: "main", workspaceId: "workspace:integration" }) : null;
    const artifactService = new AsyncArtifactService({ store, contentRoot: join(f.mainPath, "..", "artifacts") });
    await artifactService.initialize({ performMaintenance: false });
    const gitWorkspaces = new GitWorkspaceManager({ store, ensureCommitGate: (path, args) =>
      assertManagedArtifactGitOperation(path, args, { verifyPromotion: fixed => artifactService.verifyRepositoryPromotion(fixed) }) });
    const observed = new Map();
    const { worktreeIntegrationJobService: jobs } = createWorktreeIntegrationServices({
      store, gitWorkspaces, artifactService,
      gitCommitProtection: { inspect: async () => ({ protectedPaths: [], localSymlinkPaths: [] }), resolve: async () => null },
      emitEvent: (_, { job }) => { if (job) observed.set(job.id, job); }
    });
    jobs.observed = observed;
    const api = new ClientWorktreeManagementAPI({ worktrees: jobs });
    try {
      const options = { operationType: operation, sourceWorktreeIds: [source.worktreeId], targetWorktreeId: f.mainWorktreeId };
      const candidate = await jobs.createCandidate(f.repositoryId, options);
      const job = await jobs.startCandidate(f.repositoryId, { candidateId: candidate.id, operationType: candidate.operationType,
        sourceWorktreeIds: candidate.sourceWorktreeIds, targetWorktreeId: candidate.targetWorktreeId,
        candidateFingerprint: candidate.planFingerprint, idempotencyKey: `policy:${candidate.id}` });
      const paused = await waitForTerminal(jobs, job.id);
      assert.equal(paused.phase, "awaiting_commit_policy_resolution", paused.error);
      const blocker = paused.commitPolicyBlocker;
      assert.equal(blocker.resumeStage, stage);
      assert.equal(blocker.worktreeId, source.worktreeId);
      const submit = () => api.jobAction(job.id, "commit-policy-decisions", {
        blockerId: blocker.id, version: blocker.version, decisions
      });
      if (!bound) {
        // A failed conversion must leave the same reviewed deletion available.
        await assert.rejects(api.jobAction(job.id, "commit-policy-decisions", {
          blockerId: blocker.id, version: blocker.version, decisions: [{ path: name, action: "artifact" }]
        }), { code: "COMMIT_POLICY_ARTIFACT_OWNER_AMBIGUOUS", statusCode: 409 });
        assert.equal(await readFile(join(source.path, name), "utf8"), contents);
      }
      if (stage === "merge_source" && bound) {
        const file = blocker.files.find(entry => entry.path === name);
        await assert.rejects(gitWorkspaces.deleteIntegrationMarkdownFile({
          repositoryId: f.repositoryId, jobId: job.id, blockerId: blocker.id,
          decisionId: `${job.id}:${blocker.id}:${blocker.version + 1}:${name}:delete`,
          path: source.path, relativePath: name, expectedContentHash: file.contentHash
        }), { code: "COMMIT_POLICY_FILE_TRACKED", statusCode: 409 });
        await git(source.path, ["branch", "-m", "different"]);
        await assert.rejects(submit(), { code: "WORKTREE_HEAD_CHANGED" });
        assert.equal(f.store.selectAll("SELECT * FROM artifacts").length, 0);
        assert.equal(await readFile(join(source.path, name), "utf8"), contents);
        await git(source.path, ["branch", "-m", "external"]);
        const extra = join(source.path, "unrelated.txt");
        await writeFile(extra, "unreviewed\n");
        await assert.rejects(submit(), { code: "WORKTREE_CHANGES_CHANGED", statusCode: 409 });
        assert.equal(f.store.selectAll("SELECT * FROM artifacts").length, 0);
        assert.equal(await readFile(extra, "utf8"), "unreviewed\n");
        assert.equal(await readFile(join(source.path, name), "utf8"), contents);
        await rm(extra);
      }
      const response = await submit();
      assert.equal(response.job.id, job.id);
      const completed = await waitForTerminal(jobs, job.id);
      assert.equal(completed.status, "completed", completed.error);
      const resolved = completed.audit.filter(event => event.event === "commit_policy_file_resolved");
      assert.equal(resolved.length, decisions.length);
      const decision = resolved.find(event => event.path === name);
      assert.equal(decision.action, action);
      assert.equal(await store.getWorktreeProjectId(source.worktreeId), null);
      await assert.rejects(readFile(join(source.path, name)), { code: "ENOENT" });
      assert.equal(await git(source.path, ["status", "--porcelain"]), "");
      assert.equal(await git(f.mainPath, ["ls-tree", "--name-only", "HEAD", name]), "");
      assert.equal(await git(f.mainPath, ["show", "HEAD:external.txt"]), "external.txt");
      if (action === "delete") {
        assert.equal(decision.artifactId, null);
        assert.equal(f.store.selectAll("SELECT * FROM artifacts").length, 0);
        assert.equal(f.store.selectAll("SELECT * FROM artifact_repository_promotions").length, 0);
        if (stage === "merge_source") {
          assert.equal(await git(source.path, ["diff", "--name-status", sourceHead, "HEAD"]), `D\t${name}`);
        } else assert.equal(await git(f.mainPath, ["show", "HEAD:pending.txt"]), "keep this change");
        return;
      }
      const artifact = f.store.getArtifact(decision.artifactId);
      assert.equal(artifact.projectId, binding.projectId);
      assert.equal(artifact.visibility, "project_private");
      assert.equal(artifact.boundSessionId, null);
      const version = f.store.getArtifactVersion(artifact.artifactId, artifact.currentVersion);
      assert.equal((await artifactService.readVersionBytes(version)).toString(), contents);
      if (stage === "worktree_commit") {
        assert.equal(await git(f.mainPath, ["show", "HEAD:approved.md"]), "exact version");
        const tracked = f.store.getArtifact(resolved.find(event => event.action === "track").artifactId);
        assert.equal(tracked.projectId, binding.projectId);
        assert.equal(f.store.selectAll("SELECT * FROM artifact_repository_promotions WHERE artifact_id=?", [tracked.artifactId]).length, 2);
      }
    } finally {
      await artifactService.close();
    }
  });
}

test("one click merges selected unbound checkouts into project main without adopting them", async t => {
  const f = await fixture(t);
  const external = await addStandalone(f, "external");
  const dirty = await addStandalone(f, "dirty");
  const excluded = await addStandalone(f, "excluded");
  await writeFile(join(dirty.path, "draft.txt"), "pending\n");
  const { jobs, manager, binding } = await projectIntegrationJobs(f);
  jobs.inspectCommitProtection = async () => ({ privateFiles: [], localSymlinkPaths: [] });
  jobs.commitChanges = input => manager.commitIntegrationChanges(input);
  const sources = [external, dirty];
  const { candidate, job } = await startGraph(f, jobs, sources.map(tree => tree.worktreeId));
  assert.deepEqual(candidate.plan.projectGitBinding, binding);
  assert.equal(candidate.plan.items.find(item => item.worktreeId === dirty.worktreeId).commitStatus, "pending");
  const result = await waitForTerminal(jobs, job.id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.completionEvidence.mainWorktreeId, f.mainWorktreeId);
  for (const tree of sources) {
    const head = await git(tree.path, ["rev-parse", "HEAD"]);
    await git(f.mainPath, ["merge-base", "--is-ancestor", head, "HEAD"]);
    assert.equal(await jobs.store.getWorktreeProjectId(tree.worktreeId), null);
  }
  assert.equal(await git(f.mainPath, ["show", "HEAD:draft.txt"]), "pending");
  const skipped = await git(excluded.path, ["rev-parse", "HEAD"]);
  await assert.rejects(git(f.mainPath, ["merge-base", "--is-ancestor", skipped, "HEAD"]));
});

for (const mode of ["direct", "continue", "interrupted", "stalled"]) test("one click delegates all remaining conflicts to one Session: " + mode, { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const direct = mode === "direct";
  const parentHead = direct ? await f.commit(f.parent, "ready.txt") : await f.commit(f.parent, "base.txt", "parent\n");
  const sources = [{ ...f.parentTree, head: parentHead }];
  for (const name of direct ? ["one", "two"] : ["two"]) {
    const tree = await addStandalone(f, name);
    sources.push({ ...tree, head: await f.commit({ id: name }, "base.txt", name + "\n") });
  }
  await writeFile(join(f.mainPath, "base.txt"), "main\n");
  await git(f.mainPath, ["commit", "-am", "Diverge main"]);
  const { jobs, manager } = await projectIntegrationJobs(f);
  jobs.prepareConflictResolution = input => manager.prepareIntegrationConflictResolutionForRepository({
    ...input, workingDirectory: input.mainPath
  });
  jobs.inspectConflictResolution = input => manager.inspectIntegrationConflictResolutionForRepository(input);

  // Stub the Agent turn while exercising the real Git and job persistence paths.
  const sessionId = "session:resolve";
  const turns = [];
  jobs.launchConflictResolution = async ({ workspace, remainingSources, continuation }) => {
    const instructionId = "resolve:" + turns.length;
    turns.push({ workspace, remainingSources, continuation, instructionId });
    return { sessionId, workerSessionId: "session:worker-resolve", instructionId };
  };
  jobs.store = Object.create(jobs.store, {
    getSession: { value: id => ({ id, status: "complete" }) },
    listAgentTasksForSession: { value: (_, options) => options?.statuses ? [] : turns.map(({ instructionId }) => ({
      operationId: instructionId, status: "completed", targetTurnId: instructionId, source: { deliveryId: instructionId }
    })) },
    getMessageDelivery: { value: () => ({ bindingId: "binding:resolve" }) },
    getSessionTurn: { value: () => ({ execution_status: "completed" }) }
  });
  jobs.reclaimConflictWorkerSession = async completed => {
    assert.equal(completed.details.completionEvidence.mainHead, await git(f.mainPath, ["rev-parse", "HEAD"]));
    return { operationId: "cleanup:resolve" };
  };
  const { candidate, job } = await startGraph(f, jobs, sources.map(tree => tree.worktreeId));
  assert.deepEqual(candidate.plan.orchestration.steps.map(step => step.kind), ["merge"]);
  const first = await waitForTerminal(jobs, job.id);
  assert.equal(first.phase, "conflict", first.error);
  // A released branch (including an already merged Task) can be busy again.
  jobs.hierarchy.assertIdle = async ids => assert.deepEqual([...ids], [f.mainWorktreeId]);
  await jobs.resolveConflictWithAgent(job.id);
  const later = await f.commit(f.parent, "later.txt");
  const resolutions = [];
  const pending = sources.slice(-2).map(source => source.head);
  for (let round = 0; round < (direct ? 1 : 2); round++) {
    // Observe persisted events only. Calling jobs.get here could itself trigger a resume.
    await t.waitFor(() => {
      const current = jobs.observed.get(job.id);
      assert.equal(turns.length, round + 1);
      assert.equal(current.phase, "conflict_resolution_running", current.error);
      assert.equal(current.dispatchSafety?.verifiedRevision, current.dispatchRevision);
      assert.equal(current.dispatchSafety.safeWorktrees.find(tree => tree.worktreeId === f.mainWorktreeId)?.statusSummary, "");
    }, { timeout: 15000 });
    const { workspace, remainingSources, continuation } = turns[round];
    assert.equal(workspace.path, turns[0].workspace.path);
    assert.equal(workspace.headOid, await git(f.mainPath, ["rev-parse", "HEAD"]));
    assert.equal(Boolean(continuation), round > 0);
    assert.deepEqual(remainingSources.map(source => source.commitHead ?? source.sourceHeadBefore).sort(), [...pending].sort());
    for (const source of remainingSources) {
      if (mode === "stalled") break;
      const head = source.commitHead ?? source.sourceHeadBefore;
      if (mode === "interrupted" && round === 1) {
        assert.equal(await git(workspace.path, ["rev-parse", "MERGE_HEAD"]), head);
      } else {
        await assert.rejects(git(workspace.path, ["merge", "--no-ff", "--no-edit", head]));
      }
      await writeFile(join(workspace.path, "base.txt"), "resolved " + resolutions.length + "\n");
      await git(workspace.path, ["add", "base.txt"]);
      await git(workspace.path, ["commit", "--no-edit"]);
      resolutions.push(await git(workspace.path, ["rev-parse", "HEAD"]));
      pending.splice(pending.indexOf(head), 1);
      if (!direct) break;
    }
    if (direct) await git(f.mainPath, ["merge", "--ff-only", resolutions.at(-1)]);
    if (mode === "interrupted" && round === 0) {
      await assert.rejects(git(workspace.path, ["merge", "--no-ff", "--no-edit", pending[0]]));
    }
    const [resumed] = await jobs.reconcileConflictResolutionSession(sessionId);
    assert.equal(resumed.phase, "conflict_resolution_resume_queued", resumed.error);
  }
  const result = await waitForTerminal(jobs, job.id);
  assert.equal(turns.length, direct ? 1 : 2);
  if (mode === "stalled") {
    assert.equal(result.status, "paused");
    assert.equal(result.conflictResolution.failureCode, "RESOLUTION_SOURCE_MISSING");
    assert.ok(!result.conflictAutomation.cleanup);
    assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), turns[0].workspace.headOid);
    return;
  }
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.conflictAutomation.status, "completed");
  assert.deepEqual([...result.conflictAutomation.completedWorktreeIds].sort(), sources.map(tree => tree.worktreeId).sort());
  assert.equal(result.conflictAutomation.cleanup?.operationId, "cleanup:resolve");
  assert.equal(result.audit.filter(entry => entry.event === "conflict_resolution_verified").length, 1);
  assert.equal(result.audit.filter(entry => entry.event === "conflict_remaining_requested").length, direct ? 0 : 1);
  assert.equal(result.audit.some(entry => entry.event === "retry_requested"), false);
  assert.equal(result.completionEvidence.mainHead, await git(f.mainPath, ["rev-parse", "HEAD"]));
  if (direct) assert.equal(result.completionEvidence.mainHead, resolutions.at(-1));
  await assert.rejects(git(f.mainPath, ["merge-base", "--is-ancestor", later, "HEAD"]));
  await git(f.mainPath, ["merge-base", "--is-ancestor", resolutions[0], "HEAD"]);
  for (const head of [...sources.map(source => source.head), resolutions.at(-1)]) {
    assert.ok(result.completionEvidence.verifiedHeads.includes(head));
    await git(f.mainPath, ["merge-base", "--is-ancestor", head, "HEAD"]);
  }
  assert.equal(await git(f.mainPath, ["status", "--porcelain=v1"]), "");
});

test("graph step changes retain the plan Session and workspace and completion settles automation", async t => {
  const f = await fixture(t);
  await f.commit(f.children[0], "retained-session.js");
  let jobID;
  const checkedTargets = new Set();
  const jobs = integrationJobs(f, { beforeMerge: async input => {
    const automation = f.store.getWorktreeIntegrationJob(jobID).details.conflictAutomation;
    assert.equal(automation.sessionId, "session:plan");
    assert.equal(automation.workspaceId, "worktree:plan");
    assert.equal(automation.workspacePath, "/plan-fixed");
    checkedTargets.add(input.mainPath);
  } });
  const options = { operationType: "integrate", sourceWorktreeIds: [f.trees.get(f.children[0].id).worktreeId], targetWorktreeId: f.mainWorktreeId };
  const candidate = await jobs.createCandidate(f.repositoryId, options);
  const job = await jobs.startCandidate(f.repositoryId, { ...options,
    candidateId: candidate.id, candidateFingerprint: candidate.planFingerprint, idempotencyKey: `retained:${candidate.id}` });
  jobID = job.id;
  const stored = f.store.getWorktreeIntegrationJob(jobID);
  f.store.updateWorktreeIntegrationJob(jobID, { details: { ...stored.details, conflictAutomation: {
    status: "running", sessionId: "session:plan", workspaceId: "worktree:plan", workspacePath: "/plan-fixed"
  } } });
  const result = await waitForTerminal(jobs, jobID);
  assert.equal(result.status, "completed", result.error);
  assert.ok(checkedTargets.size >= 2);
  assert.equal(result.conflictAutomation.sessionId, "session:plan");
  assert.equal(result.conflictAutomation.workspaceId, "worktree:plan");
  assert.equal(result.conflictAutomation.status, "completed");
});

test("one-click merge delivers to the selected parent and leaves main untouched", async t => {
  const f = await fixture(t);
  const source = f.trees.get(f.children[0].id);
  const head = await f.commit(f.children[0], "selected-parent.js");
  const jobs = integrationJobs(f);
  const { candidate, job } = await startGraph(f, jobs, [source.worktreeId], f.parentTree.worktreeId);
  assert.deepEqual(candidate.plan.orchestration.steps.map(step => step.targetWorktreeId), [f.parentTree.worktreeId]);
  const result = await waitForTerminal(jobs, job.id);
  assert.equal(result.status, "completed", result.error);
  await git(f.parentTree.path, ["merge-base", "--is-ancestor", head, "HEAD"]);
  assert.equal(await git(f.mainPath, ["rev-parse", "HEAD"]), f.baseHead);
});

test("reclamation merge skips child queue and hierarchy rereads across job phases", async () => {
  const checked = [];
  const hierarchy = new TaskWorktreeHierarchyService({store:{
    assertWorkerSessionWorktreesIdle:async ids=>checked.push(ids)
  }});
  const plan = {operationType:"merge", taskScope:{action:"merge_children"},
    targetWorktreeId:"parent",sourceWorktreeIds:["child"]};
  await deliveryMergeTarget.run({target:"parent",stoppedSource:"child"},async()=>{
    const scope=await hierarchy.resolveOperationScope("repo",plan,{worktrees:[]});
    assert.deepEqual(scope.reservedWorktreeIds,["child","parent"]);
    await hierarchy.assertOperationFresh(plan,"job");
    await hierarchy.assertIdle(["child","parent","sibling"],true);
  });
  assert.deepEqual(checked,[["sibling"]]);
});
