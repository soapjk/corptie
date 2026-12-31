import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import { drainChildEffects } from "./helpers/drainChildEffects.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, readdir, mkdtemp, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { reconcileIntegrationMergeEffect } from "../src/runtime/integrationMergeRecovery.mjs";
import { deletionDirectoryIdentity } from "../src/runtime/taskDeletionRecovery.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import {
  conflictResolutionWritableRoots,
  isConflictResolutionWorkspace,
  upgradeConflictResolutionWritableRoots
} from "../src/runtime/conflictResolutionWorkspacePermissions.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { safePlanReason } from "../src/application/sessionCleanup.mjs";
import { createTaskDeletionBackgroundWork } from "../src/application/taskDeletionBackgroundWork.mjs";
import { createTaskWorktreeOperations } from "../src/application/taskWorktreeOperations.mjs";
import { ChildTaskDeliveryService } from "../src/application/childTaskDeliveryService.mjs";
import { ChildTaskReclamationService } from "../src/application/childTaskReclamationService.mjs";
import { ChildTaskDeliveryRepository } from "../src/store/repositories/childTaskDeliveryRepository.mjs";
import { ChildDeliveryApprovalService } from "../src/application/childDeliveryApprovalService.mjs";
import {
  createGitWorkspaceSnapshot,
  inspectGitWorkspace
} from "../src/utils/gitWorktreeInventory.mjs";

const execFileAsync = promisify(execFile);

async function deliveredChild(f) {
  const manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store),transitions:{}});
  const agent=f.store.createAgent({name:"Delivery",role:"independentContributor"});
  const project=f.store.createProject({name:"Delivery",workspaceId:f.store.getGitRepository(f.repositoryId).workspaceId});
  const parent=f.store.createWorkerSession({projectId:project.id,title:"Parent"});
  const parentPath=join(f.directory,"parent"),childPath=join(f.directory,"child");
  await git(["worktree","add","-b","delivery-parent",parentPath],f.repository);
  const child=f.store.createWorkerSession({projectId:project.id,title:"Child",parentWorkerSessionId:parent.id},{},{expectedParentResourceVersion:f.store.getWorkerSession(parent.id).ownership_revision});
  await git(["worktree","add","-b","delivery-child",childPath,"delivery-parent"],f.repository);
  await writeFile(join(childPath,"feature.js"),"export const delivered = true;\n");
  await git(["add","feature.js"],childPath);await git(["commit","-m","child code"],childPath);
  await git(["merge","--ff-only","delivery-child"],parentPath);
  f.store.upsertGitWorkspaceSnapshot(await createGitWorkspaceSnapshot(f.repository));
  const trees=await manager.store.listGitWorktrees(f.repositoryId);
  for(const [task,branch] of [[parent,"delivery-parent"],[child,"delivery-child"]]) {
    const tree=trees.find(tree=>tree.branchName===branch);
    f.store.db.run(`INSERT INTO session_delivery_worktrees (worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
      VALUES (?,?,?,'test:delivery','now','now')`,[task.id,f.repositoryId,tree.worktreeId]);
  }
  return {manager,agent,project,parent,child,parentPath,childPath};
}

test("single deletion resumes the original parent reclamation after a blocked process inspection", async t => {
  const f = await createFixture("manual-child-cleanup");
  t.after(() => f.close());
  const {manager,agent,project,parent,child,parentPath,childPath} = await deliveredChild(f);
  const store = manager.store, actor = {type:"user",id:"user:paired-device:phone"};
  const {worktree_id:worktreeId} = f.store.getWorkerSessionDeliveryBinding(child.id);
  f.store.db.run("UPDATE git_worktrees SET dedicated=1 WHERE worktree_id=?", [worktreeId]);
  f.store.upsertSession({id:child.id,projectId:project.id,workerSessionId:child.id,agentId:agent.agentId,
    title:child.title,sessionKind:"worker",provider:"test",status:"complete"});
  f.store.createLogicalSessionRoute({logicalSessionId:child.id,legacySessionId:child.id,projectId:project.id,
    providerId:"test",providerThreadId:"thread:child",providerSessionId:"native:child",sessionKind:"worker",
    repositoryId:f.repositoryId,worktreeId,boundCwd:childPath});
  const ops = createTaskWorktreeOperations({store,gitWorkspaces:manager,emitEvent(){},
    repositoryApplicationService:{requireRepository:async id=>{
      assert.equal(id,f.repositoryId);
      return {mainPath:f.repository};
    }}});
  const inspected = [];
  const deletion = new TaskDeletionService({store,canEraseSession:()=>true,
    backgroundProject:createTaskDeletionBackgroundWork({store,probe:async path=>{inspected.push(path);return [];}}),
    authorize:({actor,task})=>actor.type==="user" || actor.type==="child_delivery" && delivery.authorizesCleanup(task.id,actor.id),
    inspectWorktree:ops.inspectWorkerSessionWorktree,removeWorktree:ops.removeWorkerSessionDeletionWorktree,
    deleteSession:id=>f.store.deleteSession(id),handleArtifacts:async()=>({disposition:"retain"})});
  const delivery = new ChildTaskDeliveryService({store,gitWorkspaces:manager,jobs:{retireDeliveredJobs:async()=>{}},
    readChildArtifacts:input=>f.store.getChildArtifactReadPool().readChildArtifacts(input),
    artifactService:{childCleanup:{stage:async()=>{},drain:async()=>{}}},deletionService:deletion});
  const repo = new ChildTaskDeliveryRepository(f.store);
  const snapshot = await delivery.captureVersion(child.id,3);
  const op = repo.createFromApproval({operationId:"parent:reclaim"},snapshot,{type:"parent_session",id:parent.id});
  repo.advanceOperation(op,{state:"blocked",phase:"cleanup",errorCode:"TASK_BACKGROUND_INSPECTION_FAILED",
    progress:{...op.progress,executionStopped:true,codeDelivered:true,artifactsDelivered:true,
      deliveredGit:{headOid:snapshot.git.headOid},retryGeneration:2}});
  f.store.db.run(`INSERT INTO child_reclamation_receipts(worker_session_id,parent_worker_session_id,session_id,operation_id,phase)
    VALUES(?,?,?,?,'delivery')`,[child.id,parent.id,parent.id,op.operationId]);
  const target = {workerSessionId:child.id,logicalSessionId:child.id};
  const scope = {intent:"single",projectId:project.id};
  const preview = async (intent="single",verify=false) =>
    (await deletion.quick.handle("preview",{...scope,intent,verify,targets:[target]},actor)).items[0];
  const status = async id => (await deletion.quick.handle("status",id,actor)).items[0];
  const submit = async (requestId,stamp) => {
    await deletion.quick.handle("submit",{...scope,targets:[{...target,stamp}],requestId},actor);
    for (let i=0; i<500 && deletion.quick.pending.size; i++) await delay(10);
    return status(requestId);
  };
  assert.equal((await preview("batch")).reason,"RELATED_SESSIONS");
  const first = await preview();
  assert.equal(first.state,"eligible",JSON.stringify(first));
  assert.equal(repo.getOperation(op.operationId).state,"blocked");
  assert.equal((await submit("manual-first",first.stamp)).state,"pending");
  assert.equal((await preview()).reason,"RELATED_SESSIONS");
  assert.equal(repo.getOperation(op.operationId).state,"queued");
  assert.equal(repo.getOperation(op.operationId).progress.retryGeneration,3);
  // A late edit must not turn the delete into a new commit or delivery.
  const late = join(childPath,"late.js");
  await writeFile(late,"changes");
  await drainChildEffects(delivery);
  const failed = await status("manual-first");
  assert.equal(failed.reason,"CHILD_DELIVERY_NEEDS_COMMIT",JSON.stringify(failed));
  assert.equal(await readFile(late,"utf8"),"changes");
  assert.equal((await preview("single",true)).reason,"UNTRACKED_FILES");
  await rm(late);
  assert.equal((await submit("manual-stale",first.stamp)).reason,"CLEANUP_SCOPE_CHANGED");
  const next = await preview("single",true);
  assert.equal(next.state,"eligible",JSON.stringify(next));
  assert.equal((await submit("manual-next",next.stamp)).state,"pending");
  assert.equal((await submit("manual-next",next.stamp)).state,"pending");
  assert.equal(repo.getOperation(op.operationId).progress.retryGeneration,4);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n,0);
  await drainChildEffects(delivery);
  const final = repo.getOperation(op.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(final.actor.id,parent.id);
  assert.deepEqual(inspected,[snapshot.git.path]);
  assert.equal((await status("manual-next")).state,"pending");
  const purge = new ChildTaskReclamationService({store,resources:{reclaimDeletedWorkerSession:async()=>{}}});
  await purge.failed(child.id,"purge interrupted");
  assert.equal((await status("manual-next")).state,"attention");
  await purge.reclaim(child.id);
  assert.equal((await status("manual-next")).state,"deleted");
  assert.deepEqual(await status("manual-first"),failed);
  assert.equal(f.store.getWorkerSession(child.id),null);
  assert.ok(f.store.getWorkerSession(parent.id));
  await assert.rejects(lstat(childPath),{code:"ENOENT"});
  assert.equal(await readFile(join(parentPath,"feature.js"),"utf8"),"export const delivered = true;\n");
});

test("accepted automatic delivery removes the exact child Worktree and branch, with branch-only retry",async()=>{
  for(const interruptBranchCleanup of [false,true]) {
    const f=await createFixture("automatic-child-closeout");
    let occupant;
    try {
      const {manager,parent,child,parentPath,childPath} = await deliveredChild(f);
      if (!interruptBranchCleanup) {
        const relativePath = "packages/server-auth/node_modules/better-sqlite3/README.md";
        const dependency = join(childPath, "packages/server-auth/node_modules/better-sqlite3");
        await mkdir(dependency, { recursive: true });
        await writeFile(join(childPath, relativePath), "dependency documentation");
        const binding = f.store.getWorkerSessionDeliveryBinding(child.id);
        const releases = [];
        manager.onDirectCommitReleased = id => releases.push(id);
        await assert.rejects(manager.prepareChildDeliveryCommit({
          workerSessionId:child.id,parentWorkerSessionId:parent.id,repositoryId:f.repositoryId,worktreeId:binding.worktree_id,
          bindingRevision:binding.binding_revision,path:await realpath(childPath),revalidate:()=>{},verifyPromotion:async()=>false
        }), error => error.code === "GIT_ARTIFACT_POLICY_REJECTED" && error.message.includes(relativePath)
          && error.violations.some(v => v.path === relativePath && v.code === "GIT_MARKDOWN_PROMOTION_REQUIRED"));
        assert.deepEqual(releases, [f.repositoryId]);
        assert.equal(await readFile(join(childPath, relativePath), "utf8"), "dependency documentation");
        assert.equal((await gitOutput(["diff","--cached","--name-only"], childPath)).trim(), "");
        await rm(dependency, { recursive: true });
      }
      if (!interruptBranchCleanup) {
        const binding = f.store.getWorkerSessionDeliveryBinding(child.id);
        // The delivery service invokes Git directly, outside this fixture's git() environment.
        await git(["config", "user.name", "Corptie Tests"], f.repository);
        await git(["config", "user.email", "tests@corptie.local"], f.repository);
        await git(["mv","feature.js","renamed.js"],childPath);
        await manager.prepareChildDeliveryCommit({
          workerSessionId: child.id, parentWorkerSessionId: parent.id, repositoryId: f.repositoryId,
          worktreeId: binding.worktree_id, bindingRevision: binding.binding_revision,
          path: await realpath(childPath), reclaiming: true, revalidate() {}, prepareProtection() {}
        });
        await git(["merge","--ff-only","delivery-child"],parentPath);
        assert.equal(await readFile(join(parentPath,"renamed.js"),"utf8"),"export const delivered = true;\n");
      }
      const ops=createTaskWorktreeOperations({store:projectWorkspaceTestStore(f.store),gitWorkspaces:manager,repositoryApplicationService:{requireRepository:async()=>({mainPath:f.repository})},emitEvent(){}});
      let delivery;
      const deletion=new TaskDeletionService({store:projectWorkspaceTestStore(f.store),
        authorize:({actor,task})=>actor?.type==="child_delivery" && delivery.authorizesCleanup(task.id,actor.id),
        backgroundProject:createTaskDeletionBackgroundWork({store:manager.store}),
        inspectWorktree:ops.inspectWorkerSessionWorktree,removeWorktree:ops.removeWorkerSessionDeletionWorktree,
        deleteSession:async()=>assert.fail("no Sessions"),handleArtifacts:async()=>({disposition:"retain"})});
      delivery=new ChildTaskDeliveryService({store:projectWorkspaceTestStore(f.store),gitWorkspaces:manager,jobs:{
          async retireDeliveredJobs(operation) {
            const source = operation.snapshot.git;
            assert.deepEqual(f.store.listWorktreeIntegrationJobsForWorktree(source.repositoryId, source.worktreeId), []);
          }
        },
        readChildArtifacts:input=>f.store.getChildArtifactReadPool().readChildArtifacts(input),
        artifactService:{childCleanup:{stage:async operation=>assert.deepEqual(operation.snapshot.artifacts,[]),drain:async()=>{}}},deletionService:deletion});
      const completion=new ChildDeliveryApprovalService({store:projectWorkspaceTestStore(f.store)});completion.childDelivery=delivery;
      const run=manager.runGit.bind(manager);let interrupted=false;
      manager.runGit=async(path,args,...rest)=>{
        if(interruptBranchCleanup && args[0]==="update-ref" && args[1]==="-d" && !interrupted) {interrupted=true;throw new Error("temporary branch lock");}
        return run(path,args,...rest);
      };
      const mainBefore=(await gitOutput(["rev-parse","HEAD"],f.repository)).trim();
      if (!interruptBranchCleanup && ["darwin", "linux"].includes(process.platform)) {
        occupant = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"],
          {cwd:childPath,stdio:["ignore","pipe","ignore"]});
        await once(occupant.stdout, "data");
      }
      const receipt=await completion.issueMacOSIntent(child.id,{requestId:"automatic:accept",interactionId:"automatic:click",uiSurface:"child_delivery_confirmation",
        displayedWorkerSessionId:child.id,displayedWorkerSessionTitle:child.title},{type:"user",id:"user:local-macos"});
      const accepted=await completion.approveFromMacOS(child.id,{requestId:receipt.requestId,intentToken:receipt.intentToken,idempotencyKey:"automatic:complete"});
      const id=accepted.childDelivery.operationId;
      await drainChildEffects(delivery);
      if(interruptBranchCleanup) {
        assert.equal((await delivery.read(id)).state,"blocked");
        await delivery.retry(id);
        await drainChildEffects(delivery);
      }
      const result=await delivery.read(id);
      assert.equal(result.state,"completed",result.errorMessage);
      if (occupant) assert.ok(occupant.signalCode || occupant.exitCode !== null);
      assert.equal(f.store.getWorkerSession(child.id),null);assert.ok(f.store.getWorkerSession(parent.id));
      assert.equal(await manager.gitSucceeds(f.repository,["show-ref","--verify","refs/heads/delivery-child"]),false);
      assert.equal((await gitOutput(["rev-parse","HEAD"],f.repository)).trim(),mainBefore);
      assert.equal(await readFile(join(parentPath,interruptBranchCleanup ? "feature.js" : "renamed.js"),"utf8"),"export const delivered = true;\n");
    } finally {
      if (occupant && occupant.exitCode === null && occupant.signalCode === null) occupant.kill("SIGKILL");
      await f.store.close();
      await rm(f.directory,{recursive:true,force:true});
    }
  }
});

test("child deletion uses parent delivery and safely retries partial Git cleanup without touching parent or main", async () => {
  for (const mode of ["empty", "delivered", "force", "branch_retry", "changed", "locked", "shared"]) {
    const f = await createFixture(`child-delete-${mode}`);
    try {
      const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
      const agent = f.store.createAgent({ name: "Delete_worker", role: "independentContributor" });
      const project = f.store.createProject({ name: "Delete_children", workspaceId: f.store.getGitRepository(f.repositoryId).workspaceId,
        });
      const parent = f.store.createWorkerSession({ id: "session:parent", projectId: project.id, title: "Parent", mainAgentId: agent.agentId });
      const parentPath = join(f.directory, "parent");
      await git(["worktree", "add", "-b", "parent-development", parentPath], f.repository);
      await writeFile(join(parentPath, "parent.txt"), "parent feature\n");
      await git(["add", "parent.txt"], parentPath);
      await git(["commit", "-m", "parent feature"], parentPath);
      const child = f.store.createWorkerSession({ id: "session:child", projectId: project.id, title: "Child", parentWorkerSessionId: parent.id }, {},
        { expectedParentResourceVersion: f.store.getWorkerSession(parent.id).ownership_revision });
      const childPath = join(f.directory, "child");
      await git(["worktree", "add", "-b", "child-deletion", childPath, "parent-development"], f.repository);
      const base = (await gitOutput(["rev-parse", "HEAD"], childPath)).trim();
      if (["delivered", "force", "branch_retry"].includes(mode)) {
        await writeFile(join(childPath, "child.txt"), "child feature\n");
        await git(["add", "child.txt"], childPath);
        await git(["commit", "-m", "child feature"], childPath);
      }
      if (mode === "delivered") await git(["merge", "--ff-only", "child-deletion"], parentPath);
      if (mode === "force") await writeFile(join(childPath, "untracked.txt"), "discard explicitly\n");
      f.store.upsertGitWorkspaceSnapshot(await createGitWorkspaceSnapshot(f.repository));
      const trees = await manager.store.listGitWorktrees(f.repositoryId);
      const parentTree = trees.find(t => t.branchName === "parent-development"), childTree = trees.find(t => t.branchName === "child-deletion");
      for (const [task, tree, baseTree] of [[parent, parentTree, null], [child, childTree, parentTree]]) {
        f.store.db.run(`INSERT INTO session_delivery_worktrees
          (worker_session_id,repository_id,worktree_id,startup_operation_id,base_worktree_id,base_commit_oid,created_at,updated_at)
          VALUES (?,?,?,'test:startup',?,?,?,?)`, [task.id, f.repositoryId, tree.worktreeId, baseTree?.worktreeId ?? null,
          baseTree ? base : null, "now", "now"]);
      }
      const ops = createTaskWorktreeOperations({store:projectWorkspaceTestStore(f.store), gitWorkspaces: manager,
        repositoryApplicationService: { requireRepository: async () => ({ mainPath: f.repository }) }, emitEvent() {} });
      const deletion = new TaskDeletionService({ store: projectWorkspaceTestStore(f.store), authorize: ({ actor }) => actor?.type === "user",
        inspectWorktree: ops.inspectWorkerSessionWorktree, removeWorktree: ops.removeWorkerSessionDeletionWorktree,
        deleteSession: async () => assert.fail("No Sessions in this fixture"), handleArtifacts: async () => ({}) });
      const actor = { type: "user", id: "user:paired-device:fixture" };
      const plan = await deletion.review(child.id, actor);
      assert.equal(plan.risks.some(r => r.code === "NOT_DELIVERED_TO_PARENT"), ["force", "branch_retry"].includes(mode));
      assert.equal(plan.risks.some(r => r.code === "NOT_MERGED_INTO_MAIN"), false);
      const parentHead = (await gitOutput(["rev-parse", "HEAD"], parentPath)).trim();
      const mainHead = (await gitOutput(["rev-parse", "HEAD"], f.repository)).trim();
      const originalRun = manager.runGit.bind(manager);
      let injected = false;
      manager.runGit = async (path, args, ...rest) => {
        if (mode === "branch_retry" && args[0] === "update-ref" && args[1] === "-d" && !injected) {
          injected = true;
          throw Object.assign(new Error("simulated ref lock"), { code: "TEST_REF_LOCK" });
        }
        return originalRun(path, args, ...rest);
      };
      const originalInspect = deletion.inspectWorktree;
      deletion.inspectWorktree = () => assert.fail("must not repeat preflight after confirmation");
      if (mode === "changed") await git(["commit", "--allow-empty", "-m", "changed after preflight"], childPath);
      if (mode === "shared") f.store.db.run("UPDATE logical_sessions SET active_workspace_id=? WHERE logical_session_id=?",
        [childTree.worktreeId,parent.id]);
      if (mode === "locked") await git(["worktree", "lock", childPath], f.repository);
      const input = { selection:plan.selection, mode: plan.risks.length ? "force" : "safe", acknowledgeDataLoss: true,
        idempotencyKey: `delete-${mode}` };
      let accepted = await deletion.request(child.id, input, actor);
      await deletion.inFlight.get(accepted.operation.operationId);
      let result = (await deletion.getOperation(accepted.operation.operationId));
      assert.equal(result.input.actor.id, actor.id);
      if (mode === "branch_retry") {
        assert.equal(result.state, "failed");
        assert.equal(result.result.cleanup.worktreeRemoved, true);
        accepted = await deletion.request(child.id, { ...input, idempotencyKey: "retry-cleanup" }, actor);
        await deletion.inFlight.get(accepted.operation.operationId);
        result = (await deletion.getOperation(accepted.operation.operationId));
      }
      deletion.inspectWorktree = originalInspect;
      const failed = mode === "changed" || mode === "locked";
      if (failed) {
        assert.equal(result.state, "failed");
        assert.equal(result.errorCode,mode === "locked" ? "WORKTREE_LOCKED" : "NOT_DELIVERED_TO_PARENT");
        assert.ok(f.store.getWorkerSessionDeliveryBinding(child.id));
      } else {
        assert.equal(result.state, "succeeded", result.errorMessage);
        assert.equal(f.store.getWorkerSession(child.id), null);
        assert.equal(f.store.getWorkerSessionDeliveryBinding(child.id), null);
        assert.equal((await deletion.inspect(parent.id, actor)).blockers.some(b => b.code === "TASK_HAS_CHILDREN"), false);
      }
      const kept = failed || mode === "shared";
      assert.equal(await manager.gitSucceeds(f.repository, ["show-ref", "--verify", "refs/heads/child-deletion"]), kept);
      if (kept) assert.ok((await lstat(childPath)).isDirectory());
      assert.equal((await gitOutput(["rev-parse", "HEAD"], parentPath)).trim(), parentHead);
      assert.equal((await gitOutput(["rev-parse", "HEAD"], f.repository)).trim(), mainHead);
      assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);
    } finally { await f.close(); }
  }
});

test("inspectGitWorkspace reads one atomic Git identity snapshot", async () => {
  const calls = [];
  const identity = await inspectGitWorkspace("/repo/worktree", {
    execFile: async (file, args, options) => {
      calls.push({ file, args, options });
      return {
        stdout: "/repo/worktree\n/repo/main/.git/worktrees/feature\n/repo/main/.git\n"
      };
    },
    realpath: async (value) => value
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "git");
  assert.deepEqual(calls[0].args, [
    "-C", "/repo/worktree", "rev-parse", "--path-format=absolute",
    "--show-toplevel", "--git-dir", "--git-common-dir"
  ]);
  assert.equal(identity.canonicalPath, "/repo/worktree");
  assert.equal(identity.gitDirCanonicalPath, "/repo/main/.git/worktrees/feature");
  assert.equal(identity.commonGitDirCanonicalPath, "/repo/main/.git");
});

test("createWorktree uses parameterized Git arguments, validates identity, and schedules a switch", async () => {
  const fixture = await createFixture("create");
  await mkdir(join(fixture.repository, ".corptie"));
  await writeFile(join(fixture.repository, ".corptie", "private.json"), "{}\n");
  await mkdir(join(fixture.repository, ".agents", "skills"), { recursive: true });
  await writeFile(join(fixture.repository, ".agents", "skills", "local.md"), "private skill\n");
  await writeFile(join(fixture.repository, "AGENTS.md"), "# Tracked instructions\n");
  await git(["add", "AGENTS.md"], fixture.repository);
  await git(["commit", "-m", "add tracked instructions"], fixture.repository);
  const switches = [];
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: {
      async switchWorkspace(input) {
        switches.push(input);
        return { status: "waitingForTurn", transition: { transitionId: "transition:one" } };
      }
    }
  });
  const target = join(fixture.directory, "feature worktree");

  try {
    const result = await manager.createWorktree({
      logicalSessionId: "logical:one",
      targetPath: target,
      branch: "feature/agent-created",
      baseRef: "HEAD",
      activeTurnId: "turn-active",
      switchAfterCreate: true
    });

    assert.equal(result.worktree.path, await realpath(target));
    assert.equal(result.worktree.branchName, "feature/agent-created");
    assert.equal(result.worktree.availability, "available");
    assert.equal(switches.length, 1);
    assert.equal(switches[0].targetWorktreeId, result.worktree.worktreeId);
    assert.equal(switches[0].activeTurnId, "turn-active");
    assert.equal(result.sharedAgentConfiguration, null);
    assert.equal((await lstat(join(target, ".corptie"))).isSymbolicLink(), false);
    assert.equal(await readFile(join(target, ".corptie/.gitignore"), "utf8"), "*\n");
    await assert.rejects(readFile(join(target, ".corptie/private.json")), { code: "ENOENT" });
    await assert.rejects(lstat(join(target, ".agents")), { code: "ENOENT" });
    assert.equal((await lstat(join(target, "AGENTS.md"))).isSymbolicLink(), false);
    assert.equal((await gitOutput(["status", "--short"], target)).trim(), "");
    const commonGitDir = (await gitOutput([
      "rev-parse", "--path-format=absolute", "--git-common-dir"
    ], target)).trim();
    const excludes = await readFile(join(commonGitDir, "info", "exclude"), "utf8");
    assert.doesNotMatch(excludes, /^\/\.agents$/mu);
    assert.doesNotMatch(excludes, /^\/\.corptie$/mu);
    const identity = await inspectGitWorkspace(target);
    assert.equal(identity.repositoryId, result.repositoryId);
  } finally {
    await fixture.close();
  }
});

test("createWorktree ignores unrelated stale inventory and registers only its new directory", async () => {
  const fixture = await createFixture("stale");
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(fixture.store) });
  const target = join(fixture.directory, "stale target");
  try {
    const result = await manager.createWorktree({ logicalSessionId: "logical:one", targetPath: target,
      branch: "feature/stale", inventoryVersion: "old-inventory", switchAfterCreate: false });
    assert.equal(result.worktree.branchName, "feature/stale");
    assert.equal((await inspectGitWorkspace(target)).repositoryId, fixture.repositoryId);
  } finally { await fixture.close(); }
});

test("createWorktree rejects a branch already checked out by another worktree", async () => {
  const fixture = await createFixture("branch-conflict");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });

  try {
    await assert.rejects(
      () => manager.createWorktree({
        logicalSessionId: "logical:one",
        targetPath: join(fixture.directory, "duplicate main"),
        branch: "main"
      }),
      /already checked out/
    );
  } finally {
    await fixture.close();
  }
});

test("a failed post-create transition preserves the worktree and retry does not duplicate it", async () => {
  const fixture = await createFixture("transition-retry");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: {
      async switchWorkspace() {
        throw new Error("simulated transition failure");
      }
    }
  });
  const target = join(fixture.directory, "preserved worktree");

  try {
    await assert.rejects(
      () => manager.createWorktree({
        logicalSessionId: "logical:one",
        targetPath: target,
        branch: "feature/preserved"
      }),
      /simulated transition failure/
    );
    const identity = await inspectGitWorkspace(target);
    assert.equal(
      (await manager.store.getGitWorktree(identity.worktreeId, identity.repositoryId))?.branchName,
      "feature/preserved"
    );

    await assert.rejects(
      () => manager.createWorktree({
        logicalSessionId: "logical:one",
        targetPath: target,
        branch: "feature/preserved"
      }),
      /already exists/
    );
  } finally {
    await fixture.close();
  }
});

test("session deletion plan commits a dirty bound worktree and merges it into main", async () => {
  const fixture = await createFixture("delete-merge", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.activeWorktree, "session-change.txt"), "made by the session\n");

  try {
    const plan = await manager.sessionDeletionPlan("logical:one");
    assert.equal(plan.requiresWorktreeMerge, true);
    assert.equal(plan.sourceBranch, "feature/session-worktree");
    assert.equal(plan.mainBranch, "main");
    assert.equal(plan.hasUncommittedChanges, true);

    const result = await manager.mergeSessionWorktreeIntoMain({
      logicalSessionId: "logical:one",
      commitMessage: "Save session worktree changes"
    });

    assert.equal(result.merged, true);
    assert.equal(result.committed, true);
    assert.equal(result.commitMessage, "Save session worktree changes");
    assert.equal(
      (await gitOutput(["log", "-1", "--pretty=%s"], fixture.activeWorktree)).trim(),
      "Save session worktree changes"
    );
    assert.equal(await readFile(join(fixture.repository, "session-change.txt"), "utf8"), "made by the session\n");
    assert.equal((await gitOutput(["status", "--porcelain"], fixture.repository)).trim(), "");
  } finally {
    await fixture.close();
  }
});

test("session deletion merge preserves unrelated target changes", async () => {
  const fixture = await createFixture("local-main-changes", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(fixture.store) });
  try {
    await writeFile(join(fixture.repository, "main-change.txt"), "keep me\n");
    await git(["add", "main-change.txt"], fixture.repository);
    await writeFile(join(fixture.repository, "untracked.txt"), "leave untracked\n");
    await writeFile(join(fixture.activeWorktree, "source-change.txt"), "source\n");
    const result = await manager.mergeSessionWorktreeIntoMain({
      logicalSessionId: "logical:one", commitMessage: "Include source changes"
    });
    assert.equal(result.merged, true);
    assert.equal(await gitOutput(["show", "HEAD:source-change.txt"], fixture.repository), "source\n");
    assert.equal(await gitOutput(["show", ":main-change.txt"], fixture.repository), "keep me\n");
    assert.match(await gitOutput(["status", "--porcelain"], fixture.repository), /\?\? untracked\.txt/);
    await assert.rejects(gitOutput(["show", "HEAD:main-change.txt"], fixture.repository));
  } finally {
    await fixture.close();
  }
});

test("one Git operation detector handles linked worktrees, operation markers and a leftover unmerged index", async () => {
  const f = await createFixture("git-operation-state", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
  try {
    const gitDir = (await gitOutput(["rev-parse", "--absolute-git-dir"], f.activeWorktree)).trim();
    await writeFile(join(f.repository, "untracked.txt"), "untracked\n");
    await writeFile(join(f.activeWorktree, "staged.txt"), "staged\n");
    await git(["add", "staged.txt"], f.activeWorktree);
    await git(["commit", "-m", "Feature changes"], f.activeWorktree);
    await writeFile(join(f.activeWorktree, "staged.txt"), "unstaged\n");
    assert.equal(await manager.integrationOperationState(f.repository), null);
    assert.equal(await manager.integrationOperationState(f.activeWorktree, gitDir), null);
    for (const [type, marker] of [["bisect", "BISECT_START"], ["sequencer", "sequencer/todo"],
      ["am", "rebase-apply/applying"], ["rebase", "rebase-merge/interactive"]]) {
      await mkdir(join(gitDir, marker, ".."), { recursive: true });
      await writeFile(join(gitDir, marker), "test");
      assert.equal(await manager.integrationOperationState(f.activeWorktree), type);
      assert.equal(await manager.integrationOperationState(f.repository), null);
      await rm(join(gitDir, marker.split("/")[0]), { recursive: true });
    }
    await writeFile(join(f.repository, "staged.txt"), "different main version\n");
    await git(["add", "staged.txt"], f.repository);
    await git(["commit", "-m", "Main changes"], f.repository);
    const featureHead = (await gitOutput(["rev-parse", "HEAD"], f.activeWorktree)).trim();
    await assert.rejects(git(["merge", featureHead], f.repository));
    assert.equal(await manager.integrationOperationState(f.repository), "merge");
    await git(["merge", "--quit"], f.repository);
    assert.equal(await manager.integrationOperationState(f.repository), "unmerged_index");
    assert.equal(await manager.integrationOperationState(f.activeWorktree), null);
  } finally {
    await f.close();
  }
});

test("uncommitted changes in the main worktree can be committed explicitly", async () => {
  const fixture = await createFixture("commit-main", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.repository, "main-change.txt"), "commit from manager\n");
  try {
    const project = await manager.repositoryStatus("logical:one");
    const main = project.worktrees.find((worktree) => worktree.isMain);
    const result = await manager.commitWorktreeChanges({
      logicalSessionId: "logical:one",
      sourceWorktreeId: main.worktreeId,
      commitMessage: "Commit main worktree changes"
    });
    assert.equal(result.committed, true);
    assert.equal(result.commitMessage, "Commit main worktree changes");
    assert.equal((await gitOutput(["status", "--porcelain"], fixture.repository)).trim(), "");
    assert.equal(
      (await gitOutput(["log", "-1", "--pretty=%s"], fixture.repository)).trim(),
      "Commit main worktree changes"
    );
  } finally {
    await fixture.close();
  }
});

test("single and batch cleanup use Git status, skip ignored files and never force removal", async t=>{
  const f=await createFixture("quick-cleanup",{activeFeatureWorktree:true});
  t.after(()=>f.close());
  const path=await realpath(f.activeWorktree);
  await writeFile(join(path,".gitignore"),"arbitrary output/\n*.node\n.env\n*.db\n");
  await git(["add",".gitignore"],path);
  await git(["commit","-m","project ignores"],path);
  await git(["merge","--ff-only","feature/session-worktree"],f.repository);
  await git(["config","status.showUntrackedFiles","no"],path);
  const {worktrees}=await createGitWorkspaceSnapshot(f.repository);
  const source=worktrees.find(tree=>!tree.isMain), main=worktrees.find(tree=>tree.isMain);
  const task={id:"session:safe",deletion_status:"deleting"};
  const target={workerSessionId:task.id,repositoryId:f.repositoryId,worktreeId:source.worktreeId,
    path,branchName:source.branchName,headOid:source.headOid,directoryIdentity:await deletionDirectoryIdentity(path)};
  const operation={operationId:"delete",workerSessionId:task.id,state:"running",input:{quickCleanup:true,mode:"safe",target,actor:{type:"user",id:"user:local-macos"}}};
  const manager=new GitWorkspaceManager({store:{
    getWorkerSession:()=>task,getWorkerSessionDeletionOperation:()=>operation,updateWorkerSessionDeletionOperation:()=>{},
    listLogicalSessionsByWorkspaceId:()=>[],getGitWorktree:id=>worktrees.find(tree=>tree.worktreeId===id),
    listGitWorktrees:()=>worktrees,getWorkerSessionDeliveryBinding:()=>({worker_session_id:task.id,worktree_id:source.worktreeId,repository_id:f.repositoryId}),
    readWorkerSessionWorktreeOccupancy:()=>({}),readSharedDeletionWorktree:()=>false,
    listSessionsByWorkerSession:()=>[],readDeletionChildWorkerSessions:()=>[],readFailedWorkerSessionDeletion:()=>null,
    listWorkerSessionDeletionBlockingAssociations:()=>({}),readWorkerSessionActiveStartup:()=>null,
    readWorkerSessionActiveExecutionSpace:()=>null,finalizeWorkerSessionDeletion:assert.fail,
    readWorkerSessionDeletionRecoveryScope:()=>({source,main,sessions:[]})
  }});
  const {inspectWorkerSessionWorktree}=createTaskWorktreeOperations({store:manager.store,gitWorkspaces:manager});
  const service=new TaskDeletionService({store:manager.store,authorize:()=>true,inspectWorktree:inspectWorkerSessionWorktree,
    removeWorktree:assert.fail,deleteSession:assert.fail,handleArtifacts:assert.fail});
  const preview=intent=>service.inspect(task.id,operation.input.actor,null,true,{item:{intent},preview:{}});
  manager.taskDeletionProcessProbe=async()=>[];
  const remove=()=>manager.removeWorktreeForRepository({repositoryId:f.repositoryId,workingDirectory:f.repository,
    sourceWorktreeId:source.worktreeId,taskDeletionOperationId:operation.operationId});
  await mkdir(join(path,".corptie"));
  await writeFile(join(path,".corptie",".gitignore"),"*\n");
  await writeFile(join(path,".corptie","cache"),"ignored");
  await writeFile(join(f.repository,".git","info","exclude"),"node_modules/\n");
  await mkdir(join(path,"node_modules","lib"),{recursive:true});
  await writeFile(join(path,"node_modules","lib","index.js"),"dependency");
  await mkdir(join(path,"arbitrary output"));
  await writeFile(join(path,"arbitrary output","anything"),"data");
  await writeFile(join(path,"native.node"),"binary");
  await writeFile(join(path,".env"),"local");
  await writeFile(join(path,"test.db"),"test data");
  operation.input.cleanupIntent="batch";
  const calls=[],run=manager.runGit.bind(manager);
  manager.runGit=async (cwd,args,...rest)=>{calls.push(args);return run(cwd,args,...rest);};
  assert.equal((await preview("batch")).status,"safe");
  assert.equal((await preview("single")).status,"safe");
  await writeFile(join(path,"feature.swift"),"// untracked");
  assert.equal((await preview("batch")).risks[0].code,"UNTRACKED_FILES");
  assert.equal((await preview("single")).risks[0].code,"UNTRACKED_FILES");
  await assert.rejects(remove(),{code:"UNCOMMITTED_CHANGES"});
  await git(["add","feature.swift"],path);
  assert.equal((await preview("single")).risks[0].code,"UNCOMMITTED_CHANGES");
  await assert.rejects(remove(),{code:"UNCOMMITTED_CHANGES"});
  await git(["commit","-m","feature"],path);
  assert.equal((await preview("single")).risks[0].code,"NOT_MERGED_INTO_MAIN");
  await assert.rejects(remove(),{code:"NOT_MERGED_INTO_MAIN"});
  await git(["merge","--ff-only",source.branchName],f.repository);
  const mergedHead=(await gitOutput(["rev-parse","HEAD"],path)).trim();
  assert.notEqual(target.headOid,mergedHead);
  assert.equal((await remove()).forced,false);
  assert.ok(calls.every(args=>!args.includes("--ignored") && !args.includes("--diff-filter=U")));
  assert.equal(await readFile(join(f.repository,"feature.swift"),"utf8"),"// untracked");
  assert.ok(calls.some(args=>args.join(" ")==="worktree remove "+path));
  assert.ok(calls.some(args=>args[0]==="update-ref" && args.at(-1)===mergedHead));
  assert.ok(calls.every(args=>!args.includes("--force") && !args.includes("-D")));
});

test("conflict cleanup follows the actual task branch as it advances, independently of main", async () => {
  const f = await createFixture("conflict-cleanup-target", { activeFeatureWorktree: true });
  try {
    const goalPath = join(f.directory, "goal");
    await git(["worktree", "add", "-b", "task/goal", goalPath], f.repository);
    await git(["commit", "--allow-empty", "-m", "resolution"], f.activeWorktree);
    const { worktrees } = await createGitWorkspaceSnapshot(f.repository);
    const source = worktrees.find(tree => tree.branchName === "feature/session-worktree");
    const goal = worktrees.find(tree => tree.branchName === "task/goal");
    const main = worktrees.find(tree => tree.isMain);
    const task = { id: "session:integration_conflicts:one", lifecycle_state: "completed", deletion_status: "deleting" };
    const actor = { type: "conflict_cleanup", id: "job" };
    const job = { status: "completed", details: {
      conflictAutomation: { workerSessionId: task.id, workspaceId: source.worktreeId, workspaceBranch: source.branchName },
      plan: { targetWorktreeId: goal.worktreeId, targetBranchName: goal.branchName }
    } };
    const operation = { workerSessionId: task.id, state: "running", operationId: "delete", input: { actor } };
    const store = {
      getWorkerSession: () => task, getWorkerSessionDeletionOperation: () => operation, updateWorkerSessionDeletionOperation: () => {},
      getWorktreeIntegrationJob: () => job, listLogicalSessionsByWorkspaceId: () => [],
      getGitWorktree: id => worktrees.find(tree => tree.worktreeId === id), listGitWorktrees: () => worktrees,
      getWorkerSessionDeliveryBinding: () => ({ worker_session_id: task.id, worktree_id: source.worktreeId, repository_id: f.repositoryId }),
      readWorkerSessionWorktreeOccupancy: () => ({}), readWorkerSessionDeletionRecoveryScope: () => ({ source, main, sessions: [] })
    };
    const manager = new GitWorkspaceManager({ store });
    manager.taskDeletionProcessProbe = async () => [];
    const { inspectWorkerSessionWorktree } = createTaskWorktreeOperations({ store, gitWorkspaces: manager });
    const inspect = conflictJob => inspectWorkerSessionWorktree(task.id, null, { task, sessions: [], conflictJob });
    const remove = () => manager.removeWorktreeForRepository({ workingDirectory: f.repository,
      repositoryId: f.repositoryId, sourceWorktreeId: source.worktreeId, taskDeletionOperationId: operation.operationId });
    const before = await inspect(job);
    assert.equal(before.worktree.mergedIntoMain, false);
    operation.input.target = { workerSessionId: task.id, repositoryId: f.repositoryId, worktreeId: source.worktreeId,
      branchName: source.branchName, path: before.worktree.path, headOid: before.worktree.headOid };
    await assert.rejects(remove(), { code: "CONFLICT_CLEANUP_WORKTREE_CHANGED" });
    await git(["merge", "--ff-only", source.branchName], goalPath);
    await git(["commit", "--allow-empty", "-m", "subsequent merge"], goalPath);
    const goalHead = await gitOutput(["rev-parse", "HEAD"], goalPath);
    assert.equal((await inspect()).worktree.mergedIntoMain, false);
    assert.equal((await inspect(job)).canReclaim, true);
    assert.equal((await inspect({ ...job, details: { ...job.details, plan: { targetWorktreeId: source.worktreeId } } })).blocker,
      "CONFLICT_CLEANUP_WORKTREE_CHANGED");
    await git(["commit", "--allow-empty", "-m", "new unmerged change"], f.activeWorktree);
    await assert.rejects(remove(), { code: "CONFLICT_CLEANUP_WORKTREE_CHANGED" });
    const changed = await inspect(job);
    assert.equal(changed.worktree.mergedIntoMain, false);
    await git(["merge", "--no-edit", source.branchName], goalPath);
    assert.notEqual(operation.input.target.headOid, changed.worktree.headOid);
    await writeFile(join(f.repository, ".git", "info", "exclude"), ".build/\n*.node\n");
    await mkdir(join(f.activeWorktree, ".build"));
    await writeFile(join(f.activeWorktree, ".build", "cache"), "ignored");
    await writeFile(join(f.activeWorktree, "corptie_native.node"), "ignored");
    const draft = join(f.activeWorktree, "pending.js");
    await writeFile(draft, "work in progress");
    await assert.rejects(remove(), {code:"CONFLICT_CLEANUP_WORKTREE_CHANGED"});
    assert.equal(await readFile(draft,"utf8"), "work in progress");
    await rm(draft);
    const result = await remove();
    assert.equal(result.removed, true);
    assert.equal(result.forced, false);
    assert.equal(result.branchDeleted, true);
    await git(["merge-base", "--is-ancestor", goalHead.trim(), "HEAD"], goalPath);
    await git(["merge-base", "--is-ancestor", changed.worktree.headOid, "HEAD"], goalPath);
  } finally {
    await f.close();
  }
});

test("Task deletion status inspects only the known target Worktree without rebuilding inventory", async () => {
  const fixture = await createFixture("task-delete-targeted", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") },
    createSnapshot: async () => assert.fail("Task deletion must not rebuild the full Worktree inventory")
  });
  await writeFile(join(fixture.activeWorktree, "draft.txt"), "keep or delete\n");
  try {
    const project = await manager.workerSessionDeletionStatus("logical:one");
    assert.equal(project.worktrees.length, 1);
    assert.equal(project.worktrees[0].path, await realpath(fixture.activeWorktree));
    assert.equal(project.worktrees[0].dirty, true);
    assert.match(project.worktrees[0].statusSummary, /draft\.txt/);
  } finally {
    await fixture.close();
  }
});

test("project status distinguishes working, pending, and synchronized worktrees", async () => {
  const fixture = await createFixture("project-status", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") },
    inspectionCacheTtlMs: 0
  });
  try {
    let project = await manager.repositoryStatus("logical:one");
    let feature = project.worktrees.find((worktree) => !worktree.isMain);
    assert.equal(project.pendingWorktreeCount, 0);
    assert.equal(feature.state, "synced");
    assert.equal(feature.synchronizedWithMain, true);

    await writeFile(join(fixture.activeWorktree, "feature.txt"), "working\n");
    project = await manager.repositoryStatus("logical:one");
    feature = project.worktrees.find((worktree) => !worktree.isMain);
    assert.equal(project.pendingWorktreeCount, 1);
    assert.equal(feature.state, "working");
    assert.equal(feature.dirty, true);
    assert.equal(feature.synchronizedWithMain, false);

    await git(["add", "feature.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "feature work"], fixture.activeWorktree);
    project = await manager.repositoryStatus("logical:one");
    feature = project.worktrees.find((worktree) => !worktree.isMain);
    assert.equal(feature.state, "readyToMerge");
    assert.equal(feature.aheadOfMain, 1);
    assert.equal(feature.mergedIntoMain, false);
    assert.equal(feature.synchronizedWithMain, false);
  } finally {
    await fixture.close();
  }
});

test("project status can be inspected by repository path without an Agent Session", async () => {
  const fixture = await createFixture("project-status-without-session", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const project = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId);
    assert.equal(project.repositoryId, fixture.repositoryId);
    assert.equal(project.mainPath, await realpath(fixture.repository));
    assert.equal(project.worktrees.length, 2);
  } finally {
    await fixture.close();
  }
});

test("concurrent project inspections share a scan and the next request reads external edits", async () => {
  for (const clientCount of [1, 3, 5]) {
    const fixture = await createFixture(`single-flight-${clientCount}`, { activeFeatureWorktree: true });
    let snapshotCount = 0;
    let releaseSnapshot;
    const snapshotGate = new Promise((resolve) => { releaseSnapshot = resolve; });
    const manager = new GitWorkspaceManager({
      store: projectWorkspaceTestStore(fixture.store),
      transitions: { switchWorkspace: async () => assert.fail("must not switch") },
      inspectionCacheTtlMs: 1_000,
      createSnapshot: async (...args) => {
        snapshotCount += 1;
        await snapshotGate;
        return createGitWorkspaceSnapshot(...args);
      }
    });
    try {
      const requests = Array.from({ length: clientCount }, () => manager.repositoryStatusForPath(
        fixture.repository,
        fixture.repositoryId,
        { inspectionLevel: "management", reason: "concurrent_test" }
      ));
      releaseSnapshot();
      const results = await Promise.all(requests);
      assert.equal(snapshotCount, 1, `${clientCount} clients must share one scan`);
      assert.ok(results.every((result) => result === results[0]));
      await writeFile(join(fixture.repository, "external.txt"), "changed outside the app");
      const latest = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId, { inspectionLevel: "management" });
      assert.equal(latest.worktrees.find(tree => tree.isMain).dirty, true);
      assert.equal(snapshotCount, 2);
      assert.equal(manager.inspectionPerformanceSnapshot().singleFlightHits, clientCount - 1);
    } finally {
      await fixture.close();
    }
  }
});

test("a superseded inspection cannot overwrite a newer force-fresh cache entry", async () => {
  const fixture = await createFixture("inspection-cache-monotonic", { activeFeatureWorktree: true });
  let snapshotCount = 0;
  let signalFirstStarted;
  let releaseFirst;
  const firstStarted = new Promise((resolve) => { signalFirstStarted = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") },
    inspectionCacheTtlMs: 60_000,
    createSnapshot: async (...args) => {
      snapshotCount += 1;
      const sequence = snapshotCount;
      const snapshot = await createGitWorkspaceSnapshot(...args);
      if (sequence === 1) {
        signalFirstStarted();
        await firstGate;
      }
      return { ...snapshot, inventoryVersion: sequence === 1 ? "stale" : "fresh" };
    }
  });
  try {
    const staleRequest = manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId, {
      inspectionLevel: "management",
      reason: "stale_scan"
    });
    await firstStarted;
    const fresh = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId, {
      inspectionLevel: "management",
      reason: "forced_scan",
      forceFresh: true
    });
    assert.equal(fresh.inventoryVersion, "fresh");
    releaseFirst();
    assert.equal((await staleRequest).inventoryVersion, "stale");
    const cached = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId, {
      inspectionLevel: "management",
      reason: "cache_check"
    });
    assert.equal(cached.inventoryVersion, "fresh");
    assert.equal(snapshotCount, 3);
  } finally {
    releaseFirst();
    await fixture.close();
  }
});

test("commit and workspace switch invalidate only the affected repository inspection cache", async () => {
  const fixture = await createFixture("operation-invalidation", { activeFeatureWorktree: true });
  let snapshotCount = 0;
  let switchCount = 0;
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => { switchCount += 1; return { status: "switched" }; } },
    inspectionCacheTtlMs: 60_000,
    createSnapshot: async (...args) => {
      snapshotCount += 1;
      return createGitWorkspaceSnapshot(...args);
    }
  });
  const inspect = () => manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId, {
    inspectionLevel: "management",
    reason: "operation_invalidation_test"
  });
  try {
    const initial = await inspect();
    const feature = initial.worktrees.find((worktree) => !worktree.isMain);
    await inspect();
    assert.equal(snapshotCount, 2);
    await writeFile(join(fixture.activeWorktree, "invalidate.txt"), "changed\n");
    await manager.commitWorktreeChangesForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      sourceWorktreeId: feature.worktreeId,
      commitMessage: "Invalidate cached inspection"
    });
    await inspect();
    assert.equal(snapshotCount, 3);
    await manager.switchWorkspace({
      logicalSessionId: "logical:one",
      targetWorktreeId: feature.worktreeId
    });
    await inspect();
    assert.equal(snapshotCount, 4);
    assert.equal(switchCount, 1);
  } finally {
    await fixture.close();
  }
});

test("session inspection probes status only for main and the active Worktree", async () => {
  const fixture = await createFixture("session-level", { activeFeatureWorktree: true });
  const calls = [];
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") },
    execFile: async (file, args, options) => {
      assert.equal(args.includes("worktree") && args.includes("list"), false, "session status must not enumerate siblings");
      if (["status", "rev-list", "diff"].includes(args[2])) calls.push([args[1], ...args.slice(2)]);
      return execFileAsync(file, args, options);
    }
  });
  try {
    const active = await inspectGitWorkspace(fixture.activeWorktree);
    const result = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId, {
      inspectionLevel: "session",
      activeWorkspaceId: active.worktreeId,
      reason: "session_detail_test"
    });
    assert.equal(result.worktrees.length, 2);
    assert.deepEqual(new Set(calls.filter((call) => call[1] === "status").map((call) => call[0])),
      new Set([await realpath(fixture.repository), await realpath(fixture.activeWorktree)]));
  } finally {
    await fixture.close();
  }
});

test("integration inspection forwards cache freshness options to project status", async () => {
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore({}),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  const calls = [];
  manager.repositoryStatusForPath = async (...args) => {
    calls.push(args);
    return { repositoryId: "repository", worktrees: [] };
  };

  await manager.integrationInspectionForRepository("/repo", "repository", {
    forceFresh: true,
    reason: "integration_candidate_confirmation",
    cacheTtlMs: 0
  });

  assert.deepEqual(calls, [["/repo", "repository", {
    includeDiffStat: false,
    inspectionLevel: "integration",
    reason: "integration_candidate_confirmation",
    forceFresh: true,
    cacheTtlMs: 0
  }]]);
});

test("management inspection preserves list fields while avoiding deep per-Worktree Git probes", async () => {
  const fixture = await createFixture("management-inspection", { activeFeatureWorktree: true });
  const calls = [];
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") },
    execFile: async (file, args, options) => {
      calls.push(args.slice(2));
      return execFileAsync(file, args, options);
    }
  });
  try {
    await writeFile(join(fixture.activeWorktree, "working.txt"), "working\n");
    const summary = await manager.managementInspectionForRepository(
      fixture.repository,
      fixture.repositoryId
    );
    const summaryCalls = structuredClone(calls);
    await manager.managementInspectionForRepository(fixture.repository, fixture.repositoryId);
    assert.deepEqual(calls, summaryCalls, "the completed management snapshot serves a repeated page read");
    calls.length = 0;
    const deep = await manager.integrationInspectionForRepository(
      fixture.repository,
      fixture.repositoryId
    );

    const listFields = (inspection) => inspection.worktrees.map((worktree) => ({
      worktreeId: worktree.worktreeId,
      path: worktree.path,
      branchName: worktree.branchName,
      headOid: worktree.headOid,
      isMain: worktree.isMain,
      state: worktree.state,
      dirty: worktree.dirty,
      aheadOfMain: worktree.aheadOfMain,
      behindMain: worktree.behindMain,
      mergedIntoMain: worktree.mergedIntoMain,
      synchronizedWithMain: worktree.synchronizedWithMain,
      pendingIntegration: worktree.pendingIntegration,
      changedFiles: worktree.changedFiles,
      operationState: worktree.operationState,
      sessions: worktree.sessions
    }));
    assert.deepEqual(listFields(summary), listFields(deep));
    assert.deepEqual(
      summaryCalls.filter((args) => ["rev-list", "status"].includes(args[0])).map((args) => args[0]).sort(),
      ["rev-list", "status", "status"]
    );
    assert.equal(summaryCalls.some((args) => args[0] === "diff"), false);
    assert.equal(summaryCalls.some((args) => args[0] === "merge-base"), false);
    assert.equal(summaryCalls.filter((args) => args[0] === "rev-parse").length, 1);
    assert.equal(summaryCalls.filter((args) => args[0] === "worktree").length, 1);
    const operationChecks = (probes) => probes.filter(args => args[0] === "ls-files" && args[1] === "--unmerged");
    assert.equal(operationChecks(summaryCalls).length, summary.worktrees.length);
    assert.equal(operationChecks(calls).length, deep.worktrees.length);
  } finally {
    await fixture.close();
  }
});

test("project status excludes stale logical routes whose Sessions were deleted", async () => {
  const fixture = await createFixture("project-status-live-sessions");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const repository = fixture.store.getLogicalSession("logical:one");
    for (const name of ["live","deleted"]) {
      const id = `codex:${name}-thread`;
      fixture.store.upsertSession({id, title:name, provider:"codex-app-server", cwd:fixture.repository, status:"complete"});
      fixture.store.createLogicalSessionRoute({
        logicalSessionId: `logical:${name}`, legacySessionId:id, providerThreadId:`${name}-thread`,
        repositoryId:repository.repositoryId, worktreeId:repository.activeWorkspaceId, boundCwd:fixture.repository
      });
    }
    fixture.store.db.run("UPDATE sessions SET deleted_at='now' WHERE id='codex:deleted-thread'");

    const project = await manager.repositoryStatus("logical:one");
    const main = project.worktrees.find((worktree) => worktree.isMain);
    assert.deepEqual(main.sessions.map((session) => session.sessionId), ["codex:live-thread"]);
  } finally {
    await fixture.close();
  }
});

test("the primary worktree branch is not required to be named main", async () => {
  const fixture = await createFixture("custom-primary-branch", {
    activeFeatureWorktree: true,
    mainBranch: "dev_nau"
  });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const project = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId);
    assert.equal(project.mainBranch, "dev_nau");
    assert.equal(project.worktrees.length, 2);

    await writeFile(join(fixture.activeWorktree, "custom-primary.txt"), "custom primary\n");
    const merged = await manager.mergeWorktreeIntoMain({
      logicalSessionId: "logical:one",
      commitMessage: "Merge into custom primary branch"
    });
    assert.equal(merged.merged, true);
    assert.equal(await readFile(join(fixture.repository, "custom-primary.txt"), "utf8"), "custom primary\n");
  } finally {
    await fixture.close();
  }
});

test("project workspace changes can be committed without a logical Session id", async () => {
  const fixture = await createFixture("project-commit-without-session", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.activeWorktree, "project-api.txt"), "project owned\n");
  try {
    const status = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId);
    const feature = status.worktrees.find((worktree) => !worktree.isMain);
    const commit = await manager.commitWorktreeChangesForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      sourceWorktreeId: feature.worktreeId,
      commitMessage: "Commit through Project API"
    });
    assert.equal(commit.committed, true);
    assert.equal(commit.sourceWorktreeId, feature.worktreeId);
    assert.equal(
      (await gitOutput(["log", "-1", "--pretty=%s"], fixture.activeWorktree)).trim(),
      "Commit through Project API"
    );
  } finally {
    await fixture.close();
  }
});

test("project merge preserves conflict diagnostics and aborts the failed merge", async () => {
  const fixture = await createFixture("project-conflict", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.repository, "shared.txt"), "main\n");
  await git(["add", "shared.txt"], fixture.repository);
  await git(["commit", "-m", "Main version"], fixture.repository);
  await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
  await git(["add", "shared.txt"], fixture.activeWorktree);
  await git(["commit", "-m", "Feature version"], fixture.activeWorktree);

  try {
    const status = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId);
    const feature = status.worktrees.find((worktree) => !worktree.isMain);
    await assert.rejects(
      () => manager.mergeWorktreeIntoMainForRepository({
        repositoryId: fixture.repositoryId,
        workingDirectory: fixture.repository,
        sourceWorktreeId: feature.worktreeId,
        synchronizeSource: false
      }),
      (error) => {
        assert.match(error.message, /CONFLICT .*shared\.txt/);
        assert.match(error.message, /Automatic merge failed/);
        assert.match(`${String(error.stdout)}\n${String(error.stderr)}`, /CONFLICT .*shared\.txt/);
        return true;
      }
    );
    assert.equal((await gitOutput(["status", "--porcelain=v1"], fixture.repository)).trim(), "");
    await assert.rejects(async () => (await gitOutput(["rev-parse", "-q", "--verify", "MERGE_HEAD"], fixture.repository)));
  } finally {
    await fixture.close();
  }
});

test("Agent conflict delegation safely moves a task-owned merge into a dedicated Integration Worktree", async () => {
  const fixture = await createFixture("agent-conflict", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.repository, "shared.txt"), "main\n");
  await git(["add", "shared.txt"], fixture.repository);
  await git(["commit", "-m", "Main version"], fixture.repository);
  await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
  await git(["add", "shared.txt"], fixture.activeWorktree);
  await git(["commit", "-m", "Feature version"], fixture.activeWorktree);

  try {
    const mainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    await assert.rejects(
      () => manager.mergeIntegrationSource({
        mainPath: fixture.repository,
        sourceHead,
        expectedMainHead: mainHead,
        jobId: "worktree_integration:agent-conflict"
      }),
      (error) => error?.code === "MERGE_CONFLICT"
    );

    const workspace = await manager.prepareIntegrationConflictResolutionForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      sourceHead,
      expectedMainHead: mainHead,
      jobId: "worktree_integration:agent-conflict"
    });

    assert.match(workspace.branchName, /^integration\/worktree-integration-/);
    assert.equal(workspace.headOid, mainHead);
    assert.equal((await gitOutput(["status", "--porcelain=v1"], fixture.repository)).trim(), "");
    await assert.rejects(async () => (await gitOutput(["rev-parse", "-q", "--verify", "MERGE_HEAD"], fixture.repository)));
  } finally {
    await fixture.close();
  }
});

test("verified Agent resolution stays isolated until the backend promotes its Integration commit", async () => {
  const fixture = await createFixture("agent-resolution-promotion", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.repository, "shared.txt"), "main\n");
  await git(["add", "shared.txt"], fixture.repository);
  await git(["commit", "-m", "Main version"], fixture.repository);
  await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
  await git(["add", "shared.txt"], fixture.activeWorktree);
  await git(["commit", "-m", "Feature version"], fixture.activeWorktree);

  try {
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    await assert.rejects(
      () => manager.mergeIntegrationSource({
        mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:agent-resolution"
      }),
      { code: "MERGE_CONFLICT" }
    );
    const workspace = await manager.prepareIntegrationConflictResolutionForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      sourceHead,
      expectedMainHead,
      jobId: "job:agent-resolution"
    });

    await assert.rejects(async () => (await git(["merge", "--no-ff", "--no-edit", sourceHead], workspace.path)));
    const targetBranchName = (await gitOutput(["branch", "--show-current"], fixture.repository)).trim();
    await assert.rejects(manager.inspectIntegrationConflictResolutionForRepository({
      repositoryId: fixture.repositoryId, mainPath: fixture.repository, workspace,
      sourceHead, expectedMainHead, targetBranchName, remainingHeads: [expectedMainHead]
    }), { code: "UNRELATED_MERGE_IN_PROGRESS" });
    await writeFile(join(workspace.path, "shared.txt"), "main and feature\n");
    await git(["add", "shared.txt"], workspace.path);
    await git(["commit", "--no-edit"], workspace.path);

    assert.equal((await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim(), expectedMainHead);
    assert.equal((await gitOutput(["status", "--porcelain=v1"], fixture.repository)).trim(), "");
    const verified = await manager.inspectIntegrationConflictResolutionForRepository({
      repositoryId: fixture.repositoryId,
      mainPath: fixture.repository,
      workspace,
      sourceHead,
      expectedMainHead
    });
    assert.equal(verified.resolvedHead, (await gitOutput(["rev-parse", "HEAD"], workspace.path)).trim());

    await git(["commit", "--allow-empty", "-m", "Another target commit"], fixture.repository);
    const advanced = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const pending = { repositoryId: fixture.repositoryId, mainPath: fixture.repository, workspace,
      sourceHead, expectedMainHead, remainingHeads: [sourceHead], targetBranchName };
    const divergent = await manager.inspectIntegrationConflictResolutionForRepository(pending);
    assert.equal(divergent.needsTargetMerge, true);
    assert.equal(divergent.published, false);
    await git(["merge", "--no-edit", advanced], workspace.path);
    const ready = await manager.inspectIntegrationConflictResolutionForRepository(pending);
    assert.equal(ready.published, false);
    assert.deepEqual(ready.missingHeads, []);
    const promoted = await manager.mergeIntegrationSource({
      mainPath: fixture.repository,
      sourceHead: ready.resolvedHead,
      expectedMainHead: advanced,
      jobId: "job:agent-resolution"
    });
    assert.equal(promoted.merged, true);
    assert.equal(await readFile(join(fixture.repository, "shared.txt"), "utf8"), "main and feature\n");
    await git(["merge-base", "--is-ancestor", sourceHead, "HEAD"], fixture.repository);
    const delegated = { repositoryId: fixture.repositoryId, mainPath: fixture.repository, workspace,
      sourceHead, expectedMainHead, remainingHeads: [sourceHead],
      targetBranchName };
    await assert.rejects(manager.inspectIntegrationConflictResolutionForRepository({
      ...delegated, targetBranchName: "other"
    }), { code: "INTEGRATION_TARGET_CHANGED" });
    // A different unpublished tip cannot be acknowledged just because main
    // contains the original source commit.
    await git(["commit", "--allow-empty", "-m", "Undelivered change"], workspace.path);
    await assert.rejects(manager.inspectIntegrationConflictResolutionForRepository(delegated), { code: "MAIN_HEAD_CHANGED" });
  } finally {
    await fixture.close();
  }
});

test("conflict workspace writable roots permit merge and commit without exposing Worktree deletion metadata", async () => {
  const fixture = await createFixture("agent-resolution-metadata-permissions", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.repository, "shared.txt"), "main\n");
  await git(["add", "shared.txt"], fixture.repository);
  await git(["commit", "-m", "Main version"], fixture.repository);
  await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
  await git(["add", "shared.txt"], fixture.activeWorktree);
  await git(["commit", "-m", "Feature version"], fixture.activeWorktree);

  let commonGitDir = null;
  try {
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    const workspace = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      runId: "integration:metadata-permissions"
    });
    const identity = await inspectGitWorkspace(workspace.path);
    commonGitDir = identity.commonGitDirCanonicalPath;
    const writableRoots = await conflictResolutionWritableRoots({
      path: workspace.path,
      worktreeId: workspace.worktreeId
    });

    assert.equal(writableRoots.includes(identity.gitDirCanonicalPath), true);
    assert.equal(writableRoots.includes(commonGitDir), false);
    assert.equal(writableRoots.includes(join(commonGitDir, "worktrees")), false);
    assert.equal(writableRoots.includes(fixture.repository), false);
    const legacyPath = "/tmp/corptie-integration-worktree-integration-efd";
    assert.deepEqual(await upgradeConflictResolutionWritableRoots({
      path: legacyPath,
      worktreeId: workspace.worktreeId
    }, [legacyPath], async () => identity, async () => workspace.branchName), writableRoots);
    assert.equal(await isConflictResolutionWorkspace({
      path: legacyPath,
      worktreeId: workspace.worktreeId
    }, async () => identity, async () => workspace.branchName), true);
    assert.equal(await isConflictResolutionWorkspace({
      path: fixture.activeWorktree,
      worktreeId: identity.worktreeId
    }, async () => identity, async () => "integration/not-enough"), false);

    await execFileAsync("chmod", ["-R", "a-w", commonGitDir]);
    for (const root of writableRoots.slice(1)) {
      await execFileAsync("chmod", ["-R", "u+w", root]);
    }
    await assert.rejects(async () => (await git(["merge", "--no-ff", "--no-edit", sourceHead], workspace.path)));
    await writeFile(join(workspace.path, "shared.txt"), "main and feature\n");
    await git(["add", "shared.txt"], workspace.path);
    await git(["commit", "--no-edit"], workspace.path);
    await git(["merge-base", "--is-ancestor", sourceHead, "HEAD"], workspace.path);
    assert.equal((await gitOutput(["status", "--porcelain=v1"], workspace.path)).trim(), "");
  } finally {
    if (commonGitDir) await execFileAsync("chmod", ["-R", "u+w", commonGitDir]).catch(() => {});
    await fixture.close();
  }
});

test("Agent conflict delegation recognizes a source already merged after the recorded conflict", async () => {
  const fixture = await createFixture("externally-resolved-conflict", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.repository, "shared.txt"), "main\n");
  await git(["add", "shared.txt"], fixture.repository);
  await git(["commit", "-m", "Main version"], fixture.repository);
  await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
  await git(["add", "shared.txt"], fixture.activeWorktree);
  await git(["commit", "-m", "Feature version"], fixture.activeWorktree);

  try {
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    await assert.rejects(
      () => manager.mergeIntegrationSource({
        mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:external"
      }),
      (error) => error?.code === "MERGE_CONFLICT"
    );
    await git(["merge", "--abort"], fixture.repository);
    await git(["merge", "-s", "ours", "--no-edit", sourceHead], fixture.repository);

    const result = await manager.prepareIntegrationConflictResolutionForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      sourceHead,
      expectedMainHead,
      jobId: "job:external"
    });

    assert.equal(result.alreadyResolved, true);
    assert.equal(result.mainHead, (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim());
  } finally {
    await fixture.close();
  }
});

test("creates a dedicated Integration Worktree from the current main revision", async () => {
  const fixture = await createFixture("integration-worktree");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const mainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const created = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      runId: "integration:run-one"
    });
    assert.equal(created.branchName, "integration/run-one");
    assert.match(basename(created.path), /^int-[0-9a-f]{12}$/);
    assert.equal(created.headOid, mainHead);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], created.path)).trim(), mainHead);
    const status = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId);
    assert.equal(status.worktrees.some((worktree) => worktree.worktreeId === created.worktreeId), true);
  } finally {
    await fixture.close();
  }
});

test("Integration Worktree allocation suffixes an occupied branch and path without deleting either", async () => {
  const fixture = await createFixture("integration-worktree-occupied");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await git(["branch", "integration/run-one"], fixture.repository);
  try {
    const created = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      runId: "integration:run-one"
    });
    assert.equal(created.branchName, "integration/run-one-2");
    assert.equal(created.retryCount, 1);
    assert.equal(created.reused, false);
    await git(["show-ref", "--verify", "refs/heads/integration/run-one"], fixture.repository);
    await git(["show-ref", "--verify", "refs/heads/integration/run-one-2"], fixture.repository);
  } finally {
    await fixture.close();
  }
});

test("retry reuses an intact Integration Worktree while concurrent distinct tasks get unique identifiers", async () => {
  const fixture = await createFixture("integration-worktree-concurrent");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const first = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      runId: "integration:retryable"
    });
    const reused = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      runId: "integration:retryable"
    });
    assert.equal(reused.worktreeId, first.worktreeId);
    assert.equal(reused.reused, true);

    const [left, right] = await Promise.all([
      manager.createIntegrationWorktreeForRepository({
        repositoryId: fixture.repositoryId,
        workingDirectory: fixture.repository,
        runId: "integration:parallel-with-the-same-long-prefix-left"
      }),
      manager.createIntegrationWorktreeForRepository({
        repositoryId: fixture.repositoryId,
        workingDirectory: fixture.repository,
        runId: "integration:parallel-with-the-same-long-prefix-right"
      })
    ]);
    assert.notEqual(left.worktreeId, right.worktreeId);
    assert.notEqual(left.branchName, right.branchName);
    assert.notEqual(left.path, right.path);
    const again = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId, workingDirectory: fixture.repository,
      runId: "integration:parallel-with-the-same-long-prefix-right"
    });
    assert.equal(again.path, right.path);
  } finally {
    await fixture.close();
  }
});

test("one plan advances and reuses the same clean Integration Worktree for later conflicts", async () => {
  const fixture = await createFixture("integration-worktree-plan-reuse");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const first = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      runId: "integration:whole-plan"
    });
    await writeFile(join(fixture.repository, "main-advanced.txt"), "next merge\n");
    await git(["add", "main-advanced.txt"], fixture.repository);
    await git(["commit", "-m", "Advance main after first resolved conflict"], fixture.repository);
    const mainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();

    const reused = await manager.createIntegrationWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      runId: "integration:whole-plan"
    });

    assert.equal(reused.worktreeId, first.worktreeId);
    assert.equal(reused.path, first.path);
    assert.equal(reused.branchName, first.branchName);
    assert.equal(reused.headOid, mainHead);
    assert.equal(reused.reused, true);
  } finally {
    await fixture.close();
  }
});

test("ensures one deterministic Task Worktree and reuses it on retry", async () => {
  const fixture = await createFixture("task-worktree");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const directories = [];
    const options = {
      repositoryId: fixture.repositoryId, workingDirectory: fixture.repository, workerSessionId: "session:one",
      onDirectoryReady: path => directories.push({ path, contents: readdir(path) })
    };
    const created = await manager.ensureWorkerSessionWorktreeForRepository(options);
    const retried = await manager.ensureWorkerSessionWorktreeForRepository(options);
    assert.deepEqual(directories.map(entry => entry.path), [created.path]);
    assert.deepEqual(await directories[0].contents, []);

    assert.equal(created.branchName, "task/one");
    assert.equal(created.reused, false);
    assert.equal(retried.reused, true);
    assert.equal(retried.worktreeId, created.worktreeId);
    assert.equal(retried.path, created.path);
    const root = join(fixture.directory, `.corptie-worktrees-${fixture.repositoryId.split(":").at(-1)}`);
    assert.equal(created.path, await realpath(join(root, "one")));
    assert.equal((await gitOutput(["rev-parse", "HEAD"], created.path)).trim(), created.headOid);
    assert.equal((await gitOutput(["branch", "--show-current"], created.path)).trim(), "task/one");
  } finally {
    await fixture.close();
  }
});

test("child Worktree starts from the parent's current files without a Git effect claim; unrelated integration rules remain unchanged", async () => {
  const f=await createFixture("frozen-parent");
  const store=f.store;
  const manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(store),transitions:{switchWorkspace:async()=>assert.fail("must not switch")}});
  try {
    const agent=store.createAgent({name:"Worker",role:"independentContributor"});
    const project=store.createProject({name:"Parent_tree",workspaceId:store.getGitRepository(f.repositoryId).workspaceId});
    const parent=store.createWorkerSession({id:"session:parent",projectId:project.id,title:"Parent",mainAgentId:agent.agentId});
    const workspace=await manager.ensureWorkerSessionWorktreeForRepository({repositoryId:f.repositoryId,workerSessionId:parent.id,workingDirectory:f.repository});
    await writeFile(join(workspace.path,"parent.txt"),"parent\n");
    await git(["add","parent.txt"],workspace.path); await git(["commit","-m","parent feature"],workspace.path);
    const syncInput={repositoryId:f.repositoryId,sourceWorktreeId:workspace.worktreeId,workingDirectory:f.repository};
    await git(["config","user.name","Corptie Tests"],workspace.path);
    await git(["config","user.email","tests@corptie.local"],workspace.path);
    await git(["commit","--allow-empty","-m","main before hierarchy"],f.repository);
    assert.ok((await manager.synchronizeWorktreeWithMainForRepository(syncInput)).synchronized);
    const oid=(await gitOutput(["rev-parse","HEAD"],workspace.path)).trim();
    const tree=(await gitOutput(["rev-parse","HEAD^{tree}"],workspace.path)).trim();
    const now=new Date().toISOString();
    // Test seed for the output of the separately tested ready-receipt binding.
    store.db.run(`INSERT INTO session_delivery_worktrees (worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at) VALUES (?,?,?,'startup:parent',?,?)`,[parent.id,f.repositoryId,workspace.worktreeId,now,now]);
    const child=store.createWorkerSession({id:"session:child",projectId:project.id,title:"Child",parentWorkerSessionId:parent.id},{},{expectedParentResourceVersion:parent.ownership_revision});
    const base={version:1,kind:"parent",rootWorkerSessionId:parent.id,parentWorkerSessionId:parent.id,parentWorktreeId:workspace.worktreeId,parentBindingRevision:1,hierarchyRevision:2,baseCommitOid:oid,baseTreeOid:tree};
    store.db.run(`INSERT INTO project_session_startup_operations
      (startup_operation_id,project_id,worker_session_id,assignee_agent_id,provider_id,repository_id,source_session_id,idempotency_key,request_fingerprint,state,correlation_id,allocated_at,updated_at,worktree_base_context_json)
      VALUES ('startup:child',?,?,?,'test',?,'session:test','child','child','allocated','test',?,?,?)`,[project.id,child.id,agent.agentId,f.repositoryId,now,now,JSON.stringify(base)]);
    await git(["commit","--allow-empty","-m","main advanced"],f.repository);
    await git(["commit","--allow-empty","-m","parent advanced"],workspace.path);
    const mainHead=(await gitOutput(["rev-parse","HEAD"],f.repository)).trim();
    const currentParentHead=(await gitOutput(["rev-parse","HEAD"],workspace.path)).trim();
    const created=await manager.ensureWorkerSessionWorktreeForRepository({repositoryId:f.repositoryId,workerSessionId:child.id,workingDirectory:f.repository,baseContext:base});
    assert.equal(created.headOid,currentParentHead);
    assert.equal(await readFile(join(created.path,"parent.txt"),"utf8"),"parent\n");
    assert.notEqual(created.path,workspace.path);
    assert.equal((await gitOutput(["rev-parse","HEAD"],f.repository)).trim(),mainHead);
    await writeFile(join(workspace.path,"pending.txt"),"uncommitted parent change");
    await writeFile(join(workspace.path,"parent.txt"),"staged\n");
    await git(["add","parent.txt"],workspace.path);
    await writeFile(join(workspace.path,"parent.txt"),"working copy\n");
    await writeFile(join(workspace.path,".gitignore"),"ignored.tmp\n");
    await writeFile(join(workspace.path,"ignored.tmp"),"do not inherit");
    const child2=store.createWorkerSession({projectId:project.id,title:"Child_two",parentWorkerSessionId:parent.id},{},{expectedParentResourceVersion:store.getWorkerSession(parent.id).ownership_revision});
    const child3=store.createWorkerSession({projectId:project.id,title:"Child_three",parentWorkerSessionId:parent.id},{},{expectedParentResourceVersion:store.getWorkerSession(parent.id).ownership_revision});
    const [second,third]=await Promise.all([child2,child3].map(task=>manager.ensureWorkerSessionWorktreeForRepository({workerSessionId:task.id})));
    for(const next of [second,third]) {
      assert.equal(next.baseContext.baseCommitOid,await gitOutput(["rev-parse","HEAD"],workspace.path).then(s=>s.trim()));
      assert.equal(next.baseContext.kind,"parent");
      assert.equal(next.headOid,(await gitOutput(["rev-parse","HEAD"],next.path)).trim());
      assert.equal(await readFile(join(next.path,"parent.txt"),"utf8"),"working copy\n");
      assert.equal(await readFile(join(next.path,"pending.txt"),"utf8"),"uncommitted parent change");
      await assert.rejects(readFile(join(next.path,"ignored.tmp")),{code:"ENOENT"});
      assert.equal(store.getGitWorktree(next.worktreeId).availability,"available");
    }
    assert.notEqual(second.path,third.path);
    for (const child of [second, third]) assert.match(basename(child.path), /^ch-[0-9a-f]{12}$/);
    assert.equal((await gitOutput(["rev-parse","HEAD^"],workspace.path)).trim(),currentParentHead);
    assert.equal((await gitOutput(["status","--porcelain"],workspace.path)).trim(),"");
    assert.equal((await gitOutput(["show",":parent.txt"],workspace.path)).trim(),"working copy");
    assert.equal(store.getGitWorktree(workspace.worktreeId).availability,"available");
    assert.equal(await readFile(join(workspace.path,"pending.txt"),"utf8"),"uncommitted parent change");
    await assert.rejects(manager.mergeWorktreeIntoMainForRepository({repositoryId:f.repositoryId,sourceWorktreeId:workspace.worktreeId,workingDirectory:f.repository}),{code:"TASK_HIERARCHY_SCOPE_REQUIRED"});
    // Once children participate, all three standalone writes require an integration plan.
    const beforeSync = await gitOutput(["rev-parse","HEAD"],workspace.path);
    await assert.rejects(manager.synchronizeWorktreeWithMainForRepository(syncInput),{code:"TASK_HIERARCHY_SCOPE_REQUIRED"});
    assert.equal(await gitOutput(["rev-parse","HEAD"],workspace.path),beforeSync);
    await assert.rejects(manager.removeWorktreeForRepository({repositoryId:f.repositoryId,sourceWorktreeId:workspace.worktreeId,workingDirectory:f.repository}),{code:"TASK_HIERARCHY_SCOPE_REQUIRED"});
    assert.equal((await gitOutput(["rev-parse","HEAD"],f.repository)).trim(),mainHead);
  } finally { await f.close(); }
});

test("uses the shortest available UUID prefix for Task Worktrees and preserves ownership on retry", async () => {
  const fixture = await createFixture("task-worktree-short-uuid");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  const root = join(fixture.directory, `.corptie-worktrees-${fixture.repositoryId.split(":").at(-1)}`);
  try {
    const firstWorkerSessionId = "session:983714ea-d464-4023-b76f-e716d560e2cd";
    const secondWorkerSessionId = "session:983714eb-d464-4023-b76f-e716d560e2cd";
    const first = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: firstWorkerSessionId
    });
    const retried = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: firstWorkerSessionId
    });
    const second = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: secondWorkerSessionId
    });

    assert.equal(first.path, await realpath(join(root, "9837")));
    assert.equal(first.branchName, "task/9837");
    assert.equal(retried.worktreeId, first.worktreeId);
    assert.equal(retried.reused, true);
    assert.equal(second.path, await realpath(join(root, "98371")));
    assert.equal(second.branchName, "task/98371");
    assert.notEqual(second.worktreeId, first.worktreeId);
  } finally {
    await fixture.close();
  }
});

test("reuses an existing legacy full-UUID Task Worktree without renaming it", async () => {
  const fixture = await createFixture("task-worktree-legacy-uuid");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  const identifier = "983714ea-d464-4023-b76f-e716d560e2cd";
  const root = join(fixture.directory, `.corptie-worktrees-${fixture.repositoryId.split(":").at(-1)}`);
  const legacyPath = join(root, identifier);
  try {
    await git(["worktree", "add", "-b", `task/${identifier}`, legacyPath, "HEAD"], fixture.repository);

    const reused = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: `session:${identifier}`
    });

    assert.equal(reused.path, await realpath(legacyPath));
    assert.equal(reused.branchName, `task/${identifier}`);
    assert.equal(reused.reused, true);
  } finally {
    await fixture.close();
  }
});

test("an unborn repository starts its first Task in the main checkout without inventing a commit", async () => {
  const fixture = await createFixture("task-unborn", { initialCommit: false });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.repository, "untracked-project.txt"), "bootstrap project\n");
  try {
    const prepared = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: "session:bootstrap"
    });

    assert.equal(prepared.worktreeId, (await inspectGitWorkspace(fixture.repository)).worktreeId);
    assert.equal(prepared.path, await realpath(fixture.repository));
    assert.equal(prepared.branchName, "main");
    assert.equal(prepared.headOid, null);
    assert.equal(prepared.reused, true);
    assert.equal(prepared.workspaceMode, "unborn-main");
    assert.equal(await readFile(join(prepared.path, "untracked-project.txt"), "utf8"), "bootstrap project\n");
    assert.equal((await gitOutput(["worktree", "list", "--porcelain"], fixture.repository)).match(/^worktree /gm)?.length, 1);
    await assert.rejects(async () => (await gitOutput(["rev-parse", "--verify", "HEAD"], fixture.repository)));

    const project = await manager.repositoryStatusForPath(fixture.repository, fixture.repositoryId);
    assert.equal(project.mainHeadOid, null);
    assert.equal(project.worktrees.length, 1);
    assert.equal(project.worktrees[0].headOid, null);
    assert.equal(project.worktrees[0].state, "mainDirty");
  } finally {
    await fixture.close();
  }
});

test("creates Task Worktrees inside a missing managed non-nested root for paths with spaces and non-ASCII characters", async () => {
  const fixture = await createFixture("task-unicode", { repositoryName: "主项目 repo" });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  const root = join(fixture.directory, `.corptie-worktrees-${fixture.repositoryId.split(":").at(-1)}`);
  try {
    await assert.rejects(() => realpath(root), { code: "ENOENT" });
    const created = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: "session:路径 one"
    });

    assert.equal(created.path, await realpath(join(root, "one-0b60f425b4")));
    assert.equal(created.branchName, "task/one-0b60f425b4");
    assert.equal((await gitOutput(["rev-parse", "--show-toplevel"], created.path)).trim(), created.path);
    assert.equal((await gitOutput(["status", "--porcelain=v1"], created.path)).trim(), "");
  } finally {
    await fixture.close();
  }
});

test("allocates distinct Task Worktrees for names that normalize to the same readable suffix", async () => {
  const fixture = await createFixture("task-distinct");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const first = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: "session:duplicate name"
    });
    const second = await manager.ensureWorkerSessionWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workerSessionId: "session:duplicate-name"
    });

    assert.notEqual(first.path, second.path);
    assert.notEqual(first.branchName, second.branchName);
    assert.equal((await gitOutput(["branch", "--show-current"], first.path)).trim(), first.branchName);
    assert.equal((await gitOutput(["branch", "--show-current"], second.path)).trim(), second.branchName);
  } finally {
    await fixture.close();
  }
});

test("Task allocation does not enumerate sibling paths to reject a configured nested root", async () => {
  const fixture = await createFixture("task-nested-root");
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(fixture.store),
    taskWorktreesRoot: join(fixture.repository, "nested-task-worktrees"),
    execFile: async (file, args, options) => {
      assert.equal(args.includes("worktree") && args.includes("list"), false);
      return execFileAsync(file, args, options);
    } });
  try {
    const created = await manager.ensureWorkerSessionWorktreeForRepository({ repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository, workerSessionId: "session:nested" });
    assert.equal(created.branchName, "task/nested");
    assert.equal((await inspectGitWorkspace(created.path)).repositoryId, fixture.repositoryId);
  } finally { await fixture.close(); }
});

test("reports an explicit error when the managed Worktree target is occupied", async () => {
  const fixture = await createFixture("task-conflict");
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  const root = join(fixture.directory, `.corptie-worktrees-${fixture.repositoryId.split(":").at(-1)}`);
  const occupied = join(root, "occupied");
  try {
    await mkdir(occupied, { recursive: true });
    await assert.rejects(
      () => manager.ensureWorkerSessionWorktreeForRepository({
        repositoryId: fixture.repositoryId,
        workingDirectory: fixture.repository,
        workerSessionId: "session:occupied"
      }),
      (error) => error?.message?.includes("worktree target path already exists:")
        && error.message.endsWith("/occupied")
    );
    await assert.rejects(async () => (await gitOutput(["show-ref", "--verify", "refs/heads/task/occupied"], fixture.repository)));
  } finally {
    await fixture.close();
  }
});

test("stage merge retains and synchronizes the source worktree", async () => {
  const fixture = await createFixture("stage-merge", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.activeWorktree, "stage.txt"), "stage\n");
  try {
    const result = await manager.mergeWorktreeIntoMain({
      logicalSessionId: "logical:one",
      commitMessage: "Stage worktree progress",
      synchronizeSource: true
    });
    assert.equal(result.merged, true);
    assert.equal(result.committed, true);
    assert.equal(result.sourceSynchronized, true);
    assert.equal(await readFile(join(fixture.repository, "stage.txt"), "utf8"), "stage\n");
    assert.equal(
      (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim(),
      (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim()
    );
    const project = await manager.repositoryStatus("logical:one");
    const feature = project.worktrees.find((worktree) => !worktree.isMain);
    assert.equal(feature.state, "synced");
    assert.equal(feature.synchronizedWithMain, true);
    assert.equal(project.pendingWorktreeCount, 0);
  } finally {
    await fixture.close();
  }
});

test("merge blocks a committed local Agent link that would loop in the main Worktree", async () => {
  const fixture = await createFixture("shared-link-merge", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  const mainToolsetPath = join(await realpath(fixture.repository), ".corptie");
  await symlink(mainToolsetPath, join(fixture.activeWorktree, ".corptie"));
  await git(["add", "--force", ".corptie"], fixture.activeWorktree);
  await git(["commit", "-m", "Accidentally track local toolset link"], fixture.activeWorktree);
  const mainHeadBefore = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();

  try {
    await assert.rejects(
      () => manager.mergeWorktreeIntoMain({ logicalSessionId: "logical:one" }),
      (error) => error?.code === "GIT_SHARED_AGENT_LINK_MERGE_BLOCKED"
    );
    assert.equal((await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim(), mainHeadBefore);
    await assert.rejects(() => lstat(mainToolsetPath), /ENOENT/);
  } finally {
    await fixture.close();
  }
});

test("a merged worktree can be synchronized with main as a separate operation", async () => {
  const fixture = await createFixture("separate-sync", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.activeWorktree, "separate.txt"), "separate\n");
  try {
    await manager.mergeWorktreeIntoMain({
      logicalSessionId: "logical:one",
      commitMessage: "Merge before separate sync",
      synchronizeSource: false
    });
    let project = await manager.repositoryStatus("logical:one");
    let feature = project.worktrees.find((worktree) => !worktree.isMain);
    assert.equal(feature.mergedIntoMain, true);
    assert.equal(feature.synchronizedWithMain, false);

    const result = await manager.synchronizeWorktreeWithMain({
      logicalSessionId: "logical:one",
      sourceWorktreeId: feature.worktreeId
    });
    assert.equal(result.synchronized, true);
    project = await manager.repositoryStatus("logical:one");
    feature = project.worktrees.find((worktree) => !worktree.isMain);
    assert.equal(feature.synchronizedWithMain, true);
  } finally {
    await fixture.close();
  }
});

test("repository cleanup releases only idle routes on the selected worktree and rechecks them before Git", async t => {
  const f = await createFixture("release-occupants", {activeFeatureWorktree:true});
  t.after(() => f.close());
  const path = await realpath(f.activeWorktree);
  const sourceWorktreeId = (await inspectGitWorkspace(path)).worktreeId;
  let busy = true, changed = false;
  const routes = [{logicalSessionId:"logical:one",legacySessionId:"session:one",archived:true}];
  const store = Object.create(projectWorkspaceTestStore(f.store), {
    listLogicalSessionsByWorkspaceId: {value: async id => id === sourceWorktreeId ? routes : []},
    getSession: {value: async id => ({id,archived:true,status:busy ? "running" : "complete"})}
  });
  const releases = [];
  const manager = new GitWorkspaceManager({store, stopWorktreeOccupants:async(root, check, ids) => {
    await check();
    assert.equal(root,path);
    releases.push(ids);
    if (changed) routes.push({logicalSessionId:"logical:new",legacySessionId:"session:new"});
  }});
  const remove = () => manager.removeMergedWorktree({logicalSessionId:"logical:one",sourceWorktreeId,
    safeOnly:true,deleteBranch:true,ignoreLogicalSessionIds:["logical:one"]});
  await assert.rejects(remove(),{code:"SESSION_BUSY"});
  busy = false;
  await writeFile(join(path,"work.swift"),"// pending");
  await assert.rejects(remove(),{code:"UNCOMMITTED_CHANGES"});
  assert.deepEqual(releases,[]);
  await rm(join(path,"work.swift"));
  changed = true;
  await assert.rejects(remove(),{code:"TASK_DELETE_SCOPE_INVALID"});
  assert.equal((await inspectGitWorkspace(path)).worktreeId,sourceWorktreeId);
  routes.pop();
  changed = false;
  assert.equal((await remove()).removed,true);
  assert.deepEqual(releases,[["session:one"],["session:one"]]);
});

test("completed merge removes the worktree and its merged branch", async () => {
  const fixture = await createFixture("complete", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  await writeFile(join(fixture.activeWorktree, "complete.txt"), "complete\n");
  try {
    const merge = await manager.mergeWorktreeIntoMain({
      logicalSessionId: "logical:one",
      commitMessage: "Complete worktree"
    });
    const removed = await manager.removeMergedWorktree({
      logicalSessionId: "logical:one",
      sourceWorktreeId: merge.sourceWorktreeId,
      ignoreLogicalSessionIds: ["logical:one"],
      deleteBranch: true
    });
    assert.equal(removed.removed, true);
    assert.equal(removed.branchDeleted, true);
    await assert.rejects(() => inspectGitWorkspace(fixture.activeWorktree));
    await assert.rejects(
      async () => (await gitOutput(["rev-parse", "--verify", "feature/session-worktree"], fixture.repository))
    );
  } finally {
    await fixture.close();
  }
});

test("explicit unmerged Worktree deletion needs no second content-loss confirmation", async () => {
  const fixture = await createFixture("force-delete", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.activeWorktree, "first.txt"), "first\n");
    await git(["add", "first.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "First unmerged change"], fixture.activeWorktree);
    await writeFile(join(fixture.activeWorktree, "second.txt"), "second\n");
    await git(["add", "second.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "Second unmerged change"], fixture.activeWorktree);
    const sourceWorktreeId = (await inspectGitWorkspace(fixture.activeWorktree)).worktreeId;

    const removed = await manager.removeMergedWorktree({
      logicalSessionId: "logical:one",
      sourceWorktreeId,
      ignoreLogicalSessionIds: ["logical:one"],
      deleteBranch: true
    });
    assert.equal(removed.removed, true);
    assert.equal(removed.forced, true);
    assert.equal(removed.discardedCommitCount, 2);
    await assert.rejects(() => inspectGitWorkspace(fixture.activeWorktree));
    await assert.rejects(
      async () => (await gitOutput(["rev-parse", "--verify", "feature/session-worktree"], fixture.repository))
    );
  } finally {
    await fixture.close();
  }
});

test("confirmed permanent deletion also discards uncommitted worktree changes", async () => {
  const fixture = await createFixture("force-delete-dirty", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.activeWorktree, "uncommitted.txt"), "discard me\n");
    const sourceWorktreeId = (await inspectGitWorkspace(fixture.activeWorktree)).worktreeId;
    const removed = await manager.removeMergedWorktree({
      logicalSessionId: "logical:one",
      sourceWorktreeId,
      ignoreLogicalSessionIds: ["logical:one"],
      deleteBranch: true
    });
    assert.equal(removed.forced, true);
    assert.equal(removed.discardedCommitCount, 0);
    await assert.rejects(() => inspectGitWorkspace(fixture.activeWorktree));
  } finally {
    await fixture.close();
  }
});

test("merged-worktree cleanup rechecks a Session reopened after the cleanup preview", async () => {
  const fixture = await createFixture("cleanup-reopened", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({store:projectWorkspaceTestStore(fixture.store), transitions:{ switchWorkspace:async () => assert.fail("must not switch") }});
  try {
    const sourceWorktreeId = (await inspectGitWorkspace(fixture.activeWorktree)).worktreeId;
    await assert.rejects(manager.removeMergedWorktree({
      logicalSessionId: "logical:one", sourceWorktreeId, ignoreLogicalSessionIds: ["logical:one"],
      requireArchivedSessions: true, deleteBranch: true, safeOnly: true
    }), {code:"WORKTREE_IN_USE"});
    assert.equal((await inspectGitWorkspace(fixture.activeWorktree)).worktreeId, sourceWorktreeId);
  } finally {
    await fixture.close();
  }
});

test("safe-only deletion blocks uncommitted changes even when force flags are supplied", async () => {
  const fixture = await createFixture("safe-delete-dirty", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.activeWorktree, "uncommitted.txt"), "keep me\n");
    const sourceWorktreeId = (await inspectGitWorkspace(fixture.activeWorktree)).worktreeId;
    await assert.rejects(
      () => manager.removeMergedWorktree({
        logicalSessionId: "logical:one",
        sourceWorktreeId,
        ignoreLogicalSessionIds: ["logical:one"],
        deleteBranch: true,
        safeOnly: true,
        forceDeleteUnmerged: true,
        acknowledgeIrrecoverable: true,
      }),
      (error) => error.code === "UNCOMMITTED_CHANGES" && /uncommitted changes/.test(error.message)
    );
    assert.match(await gitOutput(["status", "--porcelain"], fixture.activeWorktree), /uncommitted\.txt/);
  } finally {
    await fixture.close();
  }
});

test("a manually deleted worktree can be rebuilt from its surviving branch", async () => {
  const fixture = await createFixture("restore-missing", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.activeWorktree, "preserved.txt"), "preserved by branch\n");
    await git(["add", "preserved.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "Preserve branch content"], fixture.activeWorktree);
    const sibling = join(fixture.directory, "external-missing");
    await git(["worktree", "add", "-b", "external-missing", sibling, "HEAD"], fixture.repository);
    await rm(sibling, { recursive: true, force: true });
    await rm(fixture.activeWorktree, { recursive: true, force: true });

    const restored = await manager.restoreMissingWorktree({ logicalSessionId: "logical:one" });
    assert.equal(restored.restored.branchName, "feature/session-worktree");
    assert.ok((await gitOutput(["worktree", "list", "--porcelain"], fixture.repository)).includes(sibling));
    assert.equal(await readFile(join(fixture.activeWorktree, "preserved.txt"), "utf8"), "preserved by branch\n");
    const identity = await inspectGitWorkspace(fixture.activeWorktree);
    assert.equal(identity.worktreeId, restored.restored.worktreeId);
  } finally {
    await fixture.close();
  }
});

test("integration commit is traceable and a retry recognizes its persisted job marker", async () => {
  const fixture = await createFixture("integration-commit-marker", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.activeWorktree, "traceable.txt"), "traceable\n");
    const expectedHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    const expectedStatusSummary = (await gitOutput(["status", "--porcelain=v1"], fixture.activeWorktree)).trim();
    let protectionPrepared = false;
    const first = await manager.commitIntegrationChanges({
      path: fixture.activeWorktree,
      expectedHead,
      expectedStatusSummary,
      commitMessage: "Corptie: preserve changes in feature/session-worktree",
      prepare: async () => {
        protectionPrepared = true;
        await writeFile(join(fixture.activeWorktree, ".gitignore"), "/.corptie\n");
      },
      jobId: "job:traceable"
    });
    assert.equal(first.committed, true);
    assert.equal(protectionPrepared, true);
    assert.equal(
      (await gitOutput(["show", "--format=", "--name-only", "HEAD"], fixture.activeWorktree)).includes(".gitignore"),
      true
    );
    assert.match(
      await gitOutput(["show", "-s", "--format=%B", "HEAD"], fixture.activeWorktree),
      /Corptie-Integration-Job: job:traceable/
    );

    const recovered = await manager.commitIntegrationChanges({
      path: fixture.activeWorktree,
      expectedHead,
      expectedStatusSummary,
      commitMessage: "Corptie: preserve changes in feature/session-worktree",
      jobId: "job:traceable"
    });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.headOid, first.headOid);
  } finally {
    await fixture.close();
  }
});

test("integration retry removes only the exact legacy Artifact hook pollution signature", async () => {
  const fixture = await createFixture("integration-hook-pollution", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const baseHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    await mkdir(join(fixture.activeWorktree, "corptie-artifact-hooks"));
    await mkdir(join(fixture.activeWorktree, "info"));
    await writeFile(join(fixture.activeWorktree, "info", "exclude"), "/.corptie/\n");
    await git(["update-index", "--add", "--cacheinfo", `160000,${baseHead},corptie-artifact-hooks`], fixture.activeWorktree);
    await git(["add", "info/exclude"], fixture.activeWorktree);
    await git(["commit", "-m", "Corptie: preserve changes in task/test", "-m", "Corptie-Integration-Job: job:pollution"], fixture.activeWorktree);
    const pollutedHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();

    const result = await manager.commitIntegrationChanges({
      path: fixture.activeWorktree,
      expectedHead: baseHead,
      expectedStatusSummary: "",
      commitMessage: "Corptie: remove legacy Artifact hook pollution",
      jobId: "job:pollution"
    });

    assert.equal(result.committed, true);
    assert.equal(result.recovered, false);
    assert.equal(result.legacyHookPollutionRepaired, true);
    assert.notEqual(result.headOid, pollutedHead);
    assert.equal((await gitOutput(["ls-tree", "HEAD", "--", "corptie-artifact-hooks", "info/exclude"], fixture.activeWorktree)).trim(), "");
    assert.equal((await gitOutput(["diff", "--stat", baseHead, "HEAD"], fixture.activeWorktree)).trim(), "");
  } finally {
    await fixture.close();
  }
});

test("integration staging rejects an undeclared nested Git repository without changing the real index", async () => {
  const fixture = await createFixture("integration-candidate-index", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const nested = join(fixture.activeWorktree, "unexpected-nested-repository");
    await mkdir(nested);
    await git(["init", "-b", "main"], nested);
    await git(["commit", "--allow-empty", "-m", "nested"], nested);
    const expectedHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    const expectedStatusSummary = (await gitOutput(["status", "--porcelain=v1"], fixture.activeWorktree)).trim();
    const indexBefore = await gitOutput(["ls-files", "--stage"], fixture.activeWorktree);

    await assert.rejects(() => manager.commitIntegrationChanges({
      path: fixture.activeWorktree,
      expectedHead,
      expectedStatusSummary,
      commitMessage: "must not commit nested repository",
      jobId: "job:candidate-index"
    }), (error) => error.code === "INTEGRATION_STAGED_TREE_REJECTED"
      && error.violations.some((violation) => violation.code === "UNDECLARED_GITLINK"));

    assert.equal(await gitOutput(["ls-files", "--stage"], fixture.activeWorktree), indexBefore);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim(), expectedHead);
  } finally {
    await fixture.close();
  }
});

test("integration staging does not reject an unchanged historical unsafe symlink", async () => {
  const fixture = await createFixture("integration-historical-symlink", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const linkTarget = join(fixture.repository, ".venv");
    await symlink(linkTarget, join(fixture.activeWorktree, ".venv"));
    await git(["add", ".venv"], fixture.activeWorktree);
    await git(["commit", "-m", "historical local environment link"], fixture.activeWorktree);
    await writeFile(join(fixture.activeWorktree, "safe.txt"), "safe change\n");
    const expectedHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    const expectedStatusSummary = (await gitOutput(["status", "--porcelain=v1"], fixture.activeWorktree)).trim();

    const result = await manager.commitIntegrationChanges({
      path: fixture.activeWorktree,
      expectedHead,
      expectedStatusSummary,
      commitMessage: "commit unrelated safe change",
      jobId: "job:historical-symlink"
    });

    assert.equal(result.committed, true);
    assert.equal((await gitOutput(["show", "HEAD:.venv"], fixture.activeWorktree)).trim(), linkTarget);
    assert.equal((await gitOutput(["show", "HEAD:safe.txt"], fixture.activeWorktree)).trim(), "safe change");
  } finally {
    await fixture.close();
  }
});

test("Markdown decisions verify exact content before ignoring or deleting individual files", async () => {
  const fixture = await createFixture("integration-markdown-decisions", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await mkdir(join(fixture.activeWorktree, "docs"));
    await writeFile(join(fixture.activeWorktree, "docs", "keep.md"), "keep\n");
    await writeFile(join(fixture.activeWorktree, "docs", "remove.md"), "remove\n");
    const inspected = await manager.inspectIntegrationMarkdownFiles({
      path: fixture.activeWorktree,
      relativePaths: ["docs/keep.md", "docs/remove.md"]
    });
    const byPath = new Map(inspected.map((file) => [file.path, file]));

    await manager.ignoreIntegrationMarkdownFile({
      repositoryId: fixture.repositoryId,
      path: fixture.activeWorktree,
      relativePath: "docs/keep.md",
      expectedContentHash: byPath.get("docs/keep.md").contentHash
    });
    assert.equal(await readFile(join(fixture.activeWorktree, "docs", "keep.md"), "utf8"), "keep\n");
    assert.match(await readFile(join(fixture.activeWorktree, ".gitignore"), "utf8"), /^\/docs\/keep\.md$/m);
    assert.match(await gitOutput(["diff", "--cached", "--name-only"], fixture.activeWorktree), /^\.gitignore$/m);

    await manager.deleteIntegrationMarkdownFile({
      repositoryId: fixture.repositoryId,
      path: fixture.activeWorktree,
      relativePath: "docs/remove.md",
      expectedContentHash: byPath.get("docs/remove.md").contentHash
    });
    await assert.rejects(readFile(join(fixture.activeWorktree, "docs", "remove.md")), { code: "ENOENT" });
  } finally {
    await fixture.close();
  }
});

test("Markdown deletion requires a reviewed merge for tracked files and treats staged paths literally", async () => {
  const fixture = await createFixture("integration-markdown-delete", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(fixture.store) });
  const { activeWorktree: path, repositoryId } = fixture;
  try {
    await writeFile(join(path, "protected.md"), "keep\n");
    await git(["add", "protected.md"], path);
    await git(["commit", "-m", "Existing document"], path);
    await writeFile(join(path, "[x].md"), "remove\n");
    await writeFile(join(path, "x.md"), "preserve staged file\n");
    await git(["add", "--", ":(literal)[x].md", "x.md"], path);
    const [existing, staged] = await manager.inspectIntegrationMarkdownFiles({ path, relativePaths: ["protected.md", "[x].md"] });
    const input = file => ({ repositoryId, path, relativePath: file.path, expectedContentHash: file.contentHash });
    const denied = { code: "COMMIT_POLICY_FILE_TRACKED", statusCode: 409 };
    await assert.rejects(manager.deleteIntegrationMarkdownFile(input(existing)), denied);
    await assert.rejects(manager.ignoreIntegrationMarkdownFile(input(existing)), denied);
    assert.equal(await readFile(join(path, "protected.md"), "utf8"), "keep\n");
    await manager.deleteIntegrationMarkdownFile(input(staged));
    await assert.rejects(readFile(join(path, "[x].md")), { code: "ENOENT" });
    assert.equal((await gitOutput(["diff", "--cached", "--name-only"], path)).trim(), "x.md");
  } finally {
    await fixture.close();
  }
});

test("Markdown Ignore residue can be committed as-is or replaced by exact-version Git tracking", async () => {
  const fixture = await createFixture("integration-markdown-residue", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await mkdir(join(fixture.activeWorktree, "docs"));
    await writeFile(join(fixture.activeWorktree, "docs", "recover.md"), "recover\n");
    const [file] = await manager.inspectIntegrationMarkdownFiles({
      path: fixture.activeWorktree,
      relativePaths: ["docs/recover.md"]
    });
    await manager.ignoreIntegrationMarkdownFile({
      repositoryId: fixture.repositoryId,
      path: fixture.activeWorktree,
      relativePath: file.path,
      expectedContentHash: file.contentHash
    });

    const kept = await manager.resolveIntegrationMarkdownResidue({
      repositoryId: fixture.repositoryId,
      path: fixture.activeWorktree,
      decisions: [{ relativePath: file.path, action: "keep_ignore" }]
    });
    assert.match(kept.statusSummary, /\.gitignore/u);

    const tracked = await manager.resolveIntegrationMarkdownResidue({
      repositoryId: fixture.repositoryId,
      path: fixture.activeWorktree,
      decisions: [{
        relativePath: file.path,
        action: "track",
        expectedContentHash: file.contentHash
      }]
    });
    assert.doesNotMatch(await readFile(join(fixture.activeWorktree, ".gitignore"), "utf8"), /recover\.md/u);
    assert.match(tracked.statusSummary, /docs\/recover\.md/u);
    assert.match(await gitOutput(["diff", "--cached", "--name-only"], fixture.activeWorktree), /docs\/recover\.md/u);
  } finally {
    await fixture.close();
  }
});

test("integration merge permits an untracked target file even when the source is already merged", async () => {
  const fixture = await createFixture("integration-postcondition-dirty", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    const mainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    await writeFile(join(fixture.repository, "residue.txt"), "left behind\n");
    const result=await manager.mergeIntegrationSource({mainPath:fixture.repository,sourceHead:mainHead,expectedMainHead:mainHead,jobId:"job:postcondition"});
    assert.equal(result.alreadyMerged,true);
    assert.equal(await readFile(join(fixture.repository,"residue.txt"),"utf8"),"left behind\n");
  } finally {
    await fixture.close();
  }
});

test("merge replaces an ignored Worktree link without touching the linked file", async () => {
  const f = await createFixture("ignored-merge-link", { activeFeatureWorktree: true });
  const store = projectWorkspaceTestStore(f.store);
  const manager = new GitWorkspaceManager({ store: {
    ...store,
    readGitArtifactPromotionReceipts: async (_root, path) => path === "AGENTS.md"
      ? [{ authorization_json: JSON.stringify({ path, eventId: "event:1", sessionId: "session:1", turnId: "turn:1" }) }]
      : []
  }, transitions: {} });
  try {
    const name = "AGENTS.md";
    const linkedFile = join(f.directory, "shared-instructions");
    await writeFile(linkedFile, "local instructions");
    await symlink(linkedFile, join(f.activeWorktree, name));
    await writeFile(join(f.repository, name), "tracked instructions");
    await git(["add", "-f", "--", name], f.repository);
    await git(["commit", "-m", "track instructions"], f.repository);
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], f.repository)).trim();
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], f.activeWorktree)).trim();
    const exclude = (await gitOutput(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], f.activeWorktree)).trim();
    await writeFile(exclude, "\n/AGENTS.md\n", { flag: "a" });
    const result = await manager.mergeIntegrationSource({
      mainPath: f.activeWorktree, sourceHead, expectedMainHead, jobId: "job:ignored-link"
    });
    assert.equal(result.merged, true);
    assert.ok((await lstat(join(f.activeWorktree, name))).isFile());
    assert.equal(await readFile(join(f.activeWorktree, name), "utf8"), "tracked instructions");
    assert.equal(await readFile(linkedFile, "utf8"), "local instructions");
  } finally { await f.close(); }
});

for (const [strategy,choice] of [["no-ff","source"],["ff-only","parent"],["no-ff","merged"]]) {
  test(`untracked merge compares content and resumes the reviewed source (${strategy}, ${choice})`, async () => {
    const f = await createFixture("untracked-merge-review", {activeFeatureWorktree:true});
    const manager = new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store),transitions:{}});
    try {
      for (const file of ["same.txt","different.txt"]) {
        await writeFile(join(f.activeWorktree,file),"incoming");
        await writeFile(join(f.repository,file),file === "same.txt" ? "incoming" : "parent");
      }
      await git(["add","same.txt","different.txt"],f.activeWorktree);
      await git(["commit","-m","add incoming files"],f.activeWorktree);
      const sourceHead=(await gitOutput(["rev-parse","HEAD"],f.activeWorktree)).trim();
      const expectedMainHead=(await gitOutput(["rev-parse","HEAD"],f.repository)).trim();
      const input={mainPath:f.repository,sourceHead,expectedMainHead,mergeStrategy:strategy,jobId:"job:collision"};
      const before=await gitOutput(["status","--porcelain"],f.repository);
      let fingerprint;
      await assert.rejects(manager.mergeIntegrationSource(input),error=>{
        fingerprint=error.collisionReview.fingerprint;
        assert.equal(error.code,"UNTRACKED_MERGE_DECISION_REQUIRED");
        assert.deepEqual(error.collisionReview.differentFiles,["different.txt"]);
        assert.equal(error.collisionReview.identicalCount,1);
        return true;
      });
      assert.equal(await gitOutput(["status","--porcelain"],f.repository),before);
      assert.equal(await readFile(join(f.repository,"different.txt"),"utf8"),"parent");
      const {readMergeText}=await import("../src/runtime/untrackedMergeDecision.mjs");
      assert.deepEqual(await readMergeText(manager,{targetPath:f.repository,source:sourceHead},"different.txt"),{parent:"parent",source:"incoming"});
      input.collisionDecision={fingerprint,files:[{path:"different.txt",choice,text:"combined"}]};
      await writeFile(join(f.repository,"different.txt"),"late edit");
      await assert.rejects(manager.mergeIntegrationSource(input),{code:"UNTRACKED_MERGE_DECISION_REQUIRED"});
      await writeFile(join(f.repository,"different.txt"),"parent");
      const result=await manager.mergeIntegrationSource(input);
      assert.ok(result.merged);
      assert.equal(await readFile(join(f.repository,"different.txt"),"utf8"),choice==="merged"?"combined":choice==="parent"?"parent":"incoming");
      if(choice!=="parent") assert.equal(await gitOutput(["show","stash@{0}^3:different.txt"],f.repository),"parent");
      assert.equal((await gitOutput(["status","--porcelain"],f.repository)).trim(),"");
    } finally { await f.close(); }
  });
}

test("untracked parent file at a target-only deletion stays untracked", async () => {
  const f = await createFixture("untracked-target-deletion", {activeFeatureWorktree:true});
  const manager = new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store),transitions:{}});
  try {
    await writeFile(join(f.repository,"local.txt"),"base");
    await git(["add","local.txt"],f.repository);
    await git(["commit","-m","common file"],f.repository);
    await git(["merge","--ff-only","main"],f.activeWorktree);
    await git(["rm","local.txt"],f.repository);
    await git(["commit","-m","remove file"],f.repository);
    await writeFile(join(f.repository,"local.txt"),"private parent version");
    await writeFile(join(f.activeWorktree,"incoming.txt"),"source");
    await git(["add","incoming.txt"],f.activeWorktree);
    await git(["commit","-m","unrelated incoming file"],f.activeWorktree);
    const sourceHead=(await gitOutput(["rev-parse","HEAD"],f.activeWorktree)).trim();
    const expectedMainHead=(await gitOutput(["rev-parse","HEAD"],f.repository)).trim();
    await manager.mergeIntegrationSource({mainPath:f.repository,sourceHead,expectedMainHead,jobId:"job:diverged"});
    assert.equal(await readFile(join(f.repository,"local.txt"),"utf8"),"private parent version");
    assert.match(await gitOutput(["status","--porcelain"],f.repository),/\?\? local.txt/);
  } finally { await f.close(); }
});

test("integration merge keeps conflicts in main and safely finishes them on retry", async () => {
  const fixture = await createFixture("integration-conflict-preserved", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.repository, "shared.txt"), "main\n");
    await git(["add", "shared.txt"], fixture.repository);
    await git(["commit", "-m", "main version"], fixture.repository);
    await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
    await git(["add", "shared.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "feature version"], fixture.activeWorktree);
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();

    await assert.rejects(
      () => manager.mergeIntegrationSource({
        mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:conflict"
      }),
      (error) => error.code === "MERGE_CONFLICT" && error.conflictFiles.includes("shared.txt")
    );
    assert.equal(
      (await gitOutput(["rev-parse", "--verify", "MERGE_HEAD"], fixture.repository)).trim(),
      sourceHead
    );
    assert.match((await gitOutput(["status", "--porcelain=v1"], fixture.repository)).trim(), /^AA shared\.txt$/);

    await writeFile(join(fixture.repository, "shared.txt"), "main and feature\n");
    await git(["add", "shared.txt"], fixture.repository);
    await writeFile(join(fixture.repository, "other.txt"), "private staged change");
    await git(["add", "other.txt"], fixture.repository);
    await assert.rejects(manager.mergeIntegrationSource({
      mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:conflict"
    }), { code: "INTEGRATION_RECOVERY_BLOCKED" });
    assert.equal(await gitOutput(["show", ":other.txt"], fixture.repository), "private staged change");
    await git(["restore", "--staged", "other.txt"], fixture.repository);
    const completed = await manager.mergeIntegrationSource({
      mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:conflict"
    });
    assert.equal(completed.recovered, true);
    assert.equal(await readFile(join(fixture.repository, "shared.txt"), "utf8"), "main and feature\n");
    await git(["merge-base", "--is-ancestor", sourceHead, "HEAD"], fixture.repository);
  } finally {
    await fixture.close();
  }
});

test("replanning aborts only the recorded task-owned integration merge and restores clean main", async () => {
  const fixture = await createFixture("integration-conflict-abort", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.repository, "shared.txt"), "main\n");
    await git(["add", "shared.txt"], fixture.repository);
    await git(["commit", "-m", "main version"], fixture.repository);
    await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
    await git(["add", "shared.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "feature version"], fixture.activeWorktree);
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();

    await writeFile(join(fixture.repository, "unrelated-untracked.txt"), "mine");
    await assert.rejects(
      () => manager.mergeIntegrationSource({
        mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:conflict-abort"
      }),
      { code: "MERGE_CONFLICT" }
    );
    const aborted = await manager.abortIntegrationMerge({
      mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:conflict-abort"
    });

    assert.equal(aborted.aborted, true);
    assert.equal(aborted.mainHead, expectedMainHead);
    await assert.rejects(async () => (await gitOutput(["rev-parse", "--verify", "MERGE_HEAD"], fixture.repository)));
    assert.equal((await gitOutput(["status", "--porcelain=v1"], fixture.repository)).trim(), "?? unrelated-untracked.txt");
    assert.equal((await manager.abortIntegrationMerge({ mainPath: fixture.repository, sourceHead, expectedMainHead,
      jobId: "job:conflict-abort" })).alreadyClean, true);
    await assert.rejects(() => manager.mergeIntegrationSource({ mainPath: fixture.repository,
      sourceHead, expectedMainHead, jobId: "job:conflict-abort" }), { code: "MERGE_CONFLICT" });
    await writeFile(join(fixture.repository, "shared.txt"), "manual resolution must survive\n");
    await assert.rejects(manager.abortIntegrationMerge({ mainPath: fixture.repository,
      sourceHead, expectedMainHead, jobId: "job:conflict-abort" }), { code: "INTEGRATION_CONFLICT_EDITS_PRESENT" });
    assert.equal(await readFile(join(fixture.repository, "shared.txt"), "utf8"), "manual resolution must survive\n");
  } finally {
    await fixture.close();
  }
});

test("stopping a job with no active merge preserves newer commits, the index and local files", async () => {
  const fixture = await createFixture("stop-retired-merge", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(fixture.store) });
  const path = fixture.repository;
  try {
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], path)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    await git(["commit", "--allow-empty", "-m", "New main commit"], path);
    await writeFile(join(path, "staged.txt"), "staged content\n");
    await git(["add", "staged.txt"], path);
    await writeFile(join(path, "staged.txt"), "unstaged content\n");
    await writeFile(join(path, "untracked.txt"), "untracked content\n");
    const input = { mainPath: path, sourceHead, expectedMainHead, jobId: "job:stop" };
    const status = await gitOutput(["status", "--porcelain=v1"], path);
    const head = (await gitOutput(["rev-parse", "HEAD"], path)).trim();
    await assert.rejects(manager.abortIntegrationMerge(input), { code: "MAIN_HEAD_CHANGED" });
    const result = await manager.abortIntegrationMerge({ ...input, preserveTargetChanges: true });
    assert.deepEqual(result, { aborted: false, mainHead: head });
    assert.equal(await gitOutput(["status", "--porcelain=v1"], path), status);
    assert.equal(await gitOutput(["show", ":staged.txt"], path), "staged content\n");
    assert.equal(await readFile(join(path, "staged.txt"), "utf8"), "unstaged content\n");
    assert.equal(await readFile(join(path, "untracked.txt"), "utf8"), "untracked content\n");
  } finally {
    await fixture.close();
  }
});

test("owned merge abort handles native index contention without removing locks or losing concurrent edits", async () => {
  for (const mode of ["released", "persistent", "edited", "head_changed", "other_lock"]) {
    const f = await createFixture(`abort-index-${mode}`, { activeFeatureWorktree: true });
    const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
    try {
      await writeFile(join(f.repository, "shared.txt"), "main\n");
      await git(["add", "shared.txt"], f.repository);
      await git(["commit", "-m", "main conflict"], f.repository);
      await writeFile(join(f.activeWorktree, "shared.txt"), "source\n");
      await git(["add", "shared.txt"], f.activeWorktree);
      await git(["commit", "-m", "source conflict"], f.activeWorktree);
      const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], f.repository)).trim();
      const sourceHead = (await gitOutput(["rev-parse", "HEAD"], f.activeWorktree)).trim();
      const input = { mainPath: f.repository, sourceHead, expectedMainHead, jobId: "job:abort-lock" };
      await assert.rejects(manager.mergeIntegrationSource(input), { code: "MERGE_CONFLICT" });
      const lock = join(f.repository, ".git", "index.lock");
      await writeFile(lock, "external-owner", { flag: "wx" });
      let attempts = 0, headChecks = 0;
      manager.execFile = async (command, args, options) => {
        const op = args.slice(2);
        if (op.join(" ") === "rev-parse --verify HEAD") headChecks++;
        if (op.join(" ") !== "merge --abort") return execFileAsync(command, args, options);
        attempts++;
        if (mode === "released" && attempts === 2) await rm(lock);
        if (mode === "other_lock") throw Object.assign(new Error("other lock"), {
          code: 128, stderr: `fatal: Unable to create '${f.repository}/.git/config.lock': File exists.`
        });
        try { return await execFileAsync(command, args, options); }
        catch (error) {
          if (mode === "edited") await writeFile(join(f.repository, "shared.txt"), "human resolution\n");
          if (mode === "head_changed") {
            await rm(lock);
            await git(["update-ref", "HEAD", sourceHead], f.repository);
          }
          throw error;
        }
      };
      if (mode === "released") {
        assert.equal((await manager.abortIntegrationMerge(input)).aborted, true);
        assert.equal(attempts, 2);
        assert.ok(headChecks >= 2);
        assert.equal((await gitOutput(["status", "--porcelain"], f.repository)).trim(), "");
      } else {
        const code = { persistent: "GIT_INDEX_LOCK_BUSY", edited: "INTEGRATION_CONFLICT_EDITS_PRESENT",
          head_changed: "MAIN_HEAD_CHANGED", other_lock: 128 }[mode];
        await assert.rejects(manager.abortIntegrationMerge(input), { code });
        assert.equal(attempts, mode === "persistent" ? 6 : 1);
        if (mode !== "head_changed") assert.equal(await readFile(lock, "utf8"), "external-owner");
        assert.equal((await gitOutput(["rev-parse", "MERGE_HEAD"], f.repository)).trim(), sourceHead);
        if (mode === "edited") assert.equal(await readFile(join(f.repository, "shared.txt"), "utf8"), "human resolution\n");
      }
    } finally { await f.close(); }
  }
});

test("Git operation recovery continues only the exact displayed operation and HEAD", async () => {
  const fixture = await createFixture("git-operation-recovery", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.repository, "shared.txt"), "main\n");
    await git(["add", "shared.txt"], fixture.repository);
    await git(["commit", "-m", "main version"], fixture.repository);
    await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
    await git(["add", "shared.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "feature version"], fixture.activeWorktree);
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    await assert.rejects(
      () => manager.mergeIntegrationSource({
        mainPath: fixture.repository, sourceHead, expectedMainHead, jobId: "job:recover"
      }),
      { code: "MERGE_CONFLICT" }
    );
    await writeFile(join(fixture.repository, "shared.txt"), "resolved\n");
    await git(["add", "shared.txt"], fixture.repository);

    const result = await manager.recoverGitOperation({
      path: fixture.repository,
      action: "continue",
      expectedOperation: "merge",
      expectedHead: expectedMainHead
    });

    assert.equal(result.operation, "merge");
    assert.equal(result.remainingOperation, null);
    await assert.rejects(
      () => manager.recoverGitOperation({
        path: fixture.repository,
        action: "abort",
        expectedOperation: "merge",
        expectedHead: result.headAfter
      }),
      { code: "GIT_OPERATION_NOT_FOUND" }
    );
  } finally {
    await fixture.close();
  }
});

test("one-way synchronization rebases only the source Worktree onto the frozen target head", async () => {
  const fixture = await createFixture("one-way-rebase", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.repository, "main.txt"), "main\n");
    await git(["add", "main.txt"], fixture.repository);
    await git(["commit", "-m", "main change"], fixture.repository);
    await writeFile(join(fixture.activeWorktree, "feature.txt"), "feature\n");
    await git(["add", "feature.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "feature change"], fixture.activeWorktree);
    const targetHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();

    const result = await manager.rebaseIntegrationSource({
      path: fixture.activeWorktree, targetHead, expectedSourceHead: sourceHead
    });

    assert.equal(result.rebased, true);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim(), targetHead);
    await git(["merge-base", "--is-ancestor", targetHead, "HEAD"], fixture.activeWorktree);
  } finally {
    await fixture.close();
  }
});

test("merging keeps the user's index and unstaged version outside the merge commit", async () => {
  const f = await createFixture("integration-staged-target", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({store: projectWorkspaceTestStore(f.store), transitions: {}});
  try {
    await writeFile(join(f.activeWorktree, "incoming.txt"), "feature");
    await git(["add", "incoming.txt"], f.activeWorktree);
    await git(["commit", "-m", "incoming"], f.activeWorktree);
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], f.activeWorktree)).trim();
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], f.repository)).trim();
    await writeFile(join(f.repository, "private.txt"), "staged");
    await git(["add", "private.txt"], f.repository);
    await writeFile(join(f.repository, "private.txt"), "unstaged");
    // Simulate a conflict job paused by the previous release after abort.
    await git(["stash", "push", "-m", "corptie-integration-job:legacy"], f.repository);
    await writeFile(join(f.repository, "untracked.txt"), "untracked");
    const input = {mainPath:f.repository, sourceHead, expectedMainHead, jobId:"job:legacy"};
    await manager.abortIntegrationMerge(input);
    await manager.abortIntegrationMerge(input);
    await manager.mergeIntegrationSource(input);
    assert.equal(await gitOutput(["ls-tree", "HEAD", "private.txt"], f.repository), "");
    assert.equal(await gitOutput(["show", ":private.txt"], f.repository), "staged");
    assert.equal(await readFile(join(f.repository, "private.txt"), "utf8"), "unstaged");
    assert.equal(await readFile(join(f.repository, "untracked.txt"), "utf8"), "untracked");
    await git(["merge-base", "--is-ancestor", sourceHead, "HEAD"], f.repository);
  } finally { await f.close(); }
});

test("multi-branch convergence uses an isolated Worktree then fast-forwards every selected branch", async () => {
  const fixture = await createFixture("convergence", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({
    store: projectWorkspaceTestStore(fixture.store),
    transitions: { switchWorkspace: async () => assert.fail("must not switch") }
  });
  try {
    await writeFile(join(fixture.repository, "main.txt"), "main\n");
    await git(["add", "main.txt"], fixture.repository);
    await git(["commit", "-m", "main change"], fixture.repository);
    await writeFile(join(fixture.activeWorktree, "feature.txt"), "feature\n");
    await git(["add", "feature.txt"], fixture.activeWorktree);
    await git(["commit", "-m", "feature change"], fixture.activeWorktree);
    const mainHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const featureHead = (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim();
    const workspace = await manager.createConvergenceWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      baseHead: mainHead,
      jobId: "job:test-convergence"
    });
    const merged = await manager.mergeIntegrationSource({
      mainPath: workspace.path,
      sourceHead: featureHead,
      expectedMainHead: mainHead,
      jobId: "job:test-convergence"
    });
    await manager.fastForwardIntegrationSource({
      path: fixture.repository, targetHead: merged.mainHead, expectedSourceHead: mainHead
    });
    await manager.fastForwardIntegrationSource({
      path: fixture.activeWorktree, targetHead: merged.mainHead, expectedSourceHead: featureHead
    });
    await manager.removeConvergenceWorktreeForRepository({
      repositoryId: fixture.repositoryId,
      workingDirectory: fixture.repository,
      workspace,
      expectedHead: merged.mainHead
    });

    assert.equal((await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim(), merged.mainHead);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim(), merged.mainHead);
    await assert.rejects(() => lstat(workspace.path));
  } finally {
    await fixture.close();
  }
});

test("sync rebase recovery checks original head, target and branch and never resumes automatically after restart", async () => {
  const fixture = await createFixture("sync-recovery", { activeFeatureWorktree: true });
  try {
    await writeFile(join(fixture.repository, "shared.txt"), "main\n");
    await git(["add", "."], fixture.repository);
    await git(["commit", "-m", "main"], fixture.repository);
    await writeFile(join(fixture.activeWorktree, "shared.txt"), "feature\n");
    await git(["add", "."], fixture.activeWorktree);
    await git(["commit", "-m", "feature"], fixture.activeWorktree);
    const identity = await inspectGitWorkspace(fixture.activeWorktree);
    const targetHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    const item = { ...identity, path: fixture.activeWorktree, branchName: "feature/session-worktree", mergeStatus: "running",
      sourceHeadBefore: (await gitOutput(["rev-parse", "HEAD"], fixture.activeWorktree)).trim() };
    const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(fixture.store) });
    await assert.rejects(manager.rebaseIntegrationSource({ path: item.path, targetHead, expectedSourceHead: item.sourceHeadBefore }), { code: "REBASE_CONFLICT" });
    await assert.rejects(manager.inspectSyncWorktree({ repositoryId: fixture.repositoryId, item, targetHead, allowResume: false }), { code: "SYNC_RECOVERY_REQUIRED" });
    await assert.rejects(manager.inspectSyncWorktree({ repositoryId: fixture.repositoryId, item: { ...item, sourceHeadBefore: targetHead }, targetHead }), { code: "GIT_OPERATION_IN_PROGRESS" });
    const inspected = await manager.inspectSyncWorktree({ repositoryId: fixture.repositoryId, item, targetHead });
    assert.equal(inspected.operationState, "rebase");
    assert.equal(inspected.branchName, item.branchName);
    const cancel = { repositoryId: fixture.repositoryId, item, targetHead };
    await assert.rejects(manager.abortSyncSource({ ...cancel, targetHead: item.sourceHeadBefore }), { code: "GIT_OPERATION_IN_PROGRESS" });
    await manager.abortSyncSource(cancel);
    await manager.abortSyncSource(cancel);
    assert.equal((await gitOutput(["symbolic-ref", "--short", "HEAD"], item.path)).trim(), item.branchName);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], item.path)).trim(), item.sourceHeadBefore);
    assert.equal(await manager.integrationOperationState(item.path), null);
    await assert.rejects(manager.rebaseIntegrationSource({ path: item.path, targetHead, expectedSourceHead: item.sourceHeadBefore }), { code: "REBASE_CONFLICT" });
    await writeFile(join(item.path, "shared.txt"), "main and feature\n");
    await git(["add", "shared.txt"], item.path);
    await git(["-c", "core.editor=true", "rebase", "--continue"], item.path);
    await assert.rejects(manager.rebaseIntegrationSource({ path: item.path, targetHead, expectedSourceHead: item.sourceHeadBefore }), { code: "WORKTREE_HEAD_CHANGED" });
    const recovered = await manager.rebaseIntegrationSource({ path: item.path, targetHead, expectedSourceHead: item.sourceHeadBefore, allowResolvedRebase: true });
    assert.equal(recovered.recovered, true);
    assert.equal(await readFile(join(item.path, "shared.txt"), "utf8"), "main and feature\n");
  } finally {
    await fixture.close();
  }
});

test("parallel sync inspects only each source and rebases independent branches onto a frozen target", async () => {
  const fixture = await createFixture("parallel-sync");
  try {
    const sources = [];
    for (let index = 0; index < 4; index++) {
      const path = join(fixture.directory, `parallel-${index}`);
      await git(["worktree", "add", "-b", `parallel/${index}`, path, "HEAD"], fixture.repository);
      await writeFile(join(path, `feature-${index}.txt`), `feature ${index}\n`);
      await git(["add", "."], path);
      await git(["commit", "-m", `feature ${index}`], path);
      const identity = await inspectGitWorkspace(path);
      sources.push({ ...identity, path, branchName: `parallel/${index}`, sourceHeadBefore: (await gitOutput(["rev-parse", "HEAD"], path)).trim(), mergeStatus: "pending" });
    }
    await writeFile(join(fixture.repository, "target.txt"), "target\n");
    await git(["add", "."], fixture.repository);
    await git(["commit", "-m", "target"], fixture.repository);
    const targetHead = (await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim();
    fixture.store.upsertGitWorkspaceSnapshot(await createGitWorkspaceSnapshot(fixture.repository));
    const commands = [];
    let releaseFirst;
    const secondFinished = new Promise(resolve => { releaseFirst = resolve; });
    const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(fixture.store), execFile: async (binary, args, options) => {
      commands.push(args);
      if (args[2] === "rebase" && args[1] === sources[0].path) {
        let timeout;
        try {
          await Promise.race([secondFinished,new Promise((_,reject) => {
            timeout=setTimeout(() => reject(new Error("Independent rebase blocked")),5000);
          })]);
        } finally { clearTimeout(timeout); }
      }
      const result = await execFileAsync(binary, args, options);
      if (args[2] === "rebase" && args[1] === sources[1].path) releaseFirst();
      return result;
    } });
    await Promise.all(sources.map(async item => {
      const inspected = await manager.inspectSyncWorktree({ repositoryId: fixture.repositoryId, item, targetHead });
      assert.equal(inspected.branchName, item.branchName);
      assert.equal(inspected.dirty, false);
      await manager.rebaseIntegrationSource({ path: item.path, targetHead, expectedSourceHead: item.sourceHeadBefore });
      await git(["merge-base", "--is-ancestor", targetHead, "HEAD"], item.path);
      assert.equal(await readFile(join(item.path, `feature-${sources.indexOf(item)}.txt`), "utf8"), `feature ${sources.indexOf(item)}\n`);
    }));
    assert.equal(commands.some(args => args.includes("worktree") && args.includes("list")), false);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], fixture.repository)).trim(), targetHead);
  } finally {
    await fixture.close();
  }
});

test("parent conflict resolution retains earlier child merges and completion requires actual main containment", async () => {
  const f = await createFixture("parent-target-continuation");
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
  try {
    await writeFile(join(f.repository, "shared.txt"), "base\n");
    await git(["add", "shared.txt"], f.repository);
    await git(["commit", "-m", "base"], f.repository);
    const base = (await gitOutput(["rev-parse", "HEAD"], f.repository)).trim();
    const parent = join(f.directory, "parent");
    await git(["worktree", "add", "-b", "parent", parent, base], f.repository);
    await writeFile(join(parent, "shared.txt"), "parent\n");
    await git(["commit", "-am", "parent edit"], parent);
    const children = [];
    for (let index = 1; index <= 3; index++) {
      const path = join(f.directory, `child-${index}`);
      await git(["worktree", "add", "-b", `child-${index}`, path, base], f.repository);
      const filename = index === 3 ? "shared.txt" : `child-${index}.txt`;
      await writeFile(join(path, filename), `child-${index}\n`);
      await git(["add", filename], path); await git(["commit", "-m", `child ${index}`], path);
      children.push((await gitOutput(["rev-parse", "HEAD"], path)).trim());
      if (index < 3) await git(["merge", "--no-edit", children.at(-1)], parent);
    }
    const targetHead = (await gitOutput(["rev-parse", "HEAD"], parent)).trim();
    await assert.rejects(git(["merge", "--no-edit", children[2]], parent));
    f.store.upsertGitWorkspaceSnapshot(await createGitWorkspaceSnapshot(f.repository));
    const parentIdentity = await inspectGitWorkspace(parent);
    const mainIdentity = await inspectGitWorkspace(f.repository);
    const input = { repositoryId: f.repositoryId, workingDirectory: parent, mainPath: parent,
      targetWorktreeId: parentIdentity.worktreeId, sourceHead: children[2], expectedMainHead: targetHead,
      jobId: "job:parent-target", targetBranchName:"parent", conflictFiles:["shared.txt"] };
    const legacy = {...input, expectedMainHead:base};
    await assert.rejects(manager.inspectLegacyConflict({...legacy, sourceHead:children[1]}),
      {code:"UNRELATED_MERGE_IN_PROGRESS"});
    await assert.rejects(manager.inspectLegacyConflict({...legacy, conflictFiles:["shared.txt","other.txt"]}),
      {code:"INTEGRATION_CONFLICT_EDITS_PRESENT"});
    const original = await readFile(join(parent,"shared.txt"));
    await writeFile(join(parent,"shared.txt"), "partially resolved\n");
    await assert.rejects(manager.inspectLegacyConflict(legacy), {code:"INTEGRATION_CONFLICT_EDITS_PRESENT"});
    assert.equal(await readFile(join(parent,"shared.txt"), "utf8"), "partially resolved\n");
    await writeFile(join(parent,"shared.txt"),original);
    input.expectedMainHead = await manager.inspectLegacyConflict(legacy);
    assert.equal(input.expectedMainHead,targetHead);
    input.recoveredConflictBaseline = true;
    await writeFile(join(parent,"local-notes.txt"),"keep\n");
    const workspace = await manager.prepareIntegrationConflictResolutionForRepository(input);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], workspace.path)).trim(), targetHead);
    assert.equal((await gitOutput(["status", "--porcelain=v1"], parent)).trim(), "?? local-notes.txt");
    for (const child of children.slice(0, 2)) await git(["merge-base", "--is-ancestor", child, "HEAD"], workspace.path);
    await assert.rejects(git(["merge", "--no-edit", children[2]], workspace.path));
    await writeFile(join(workspace.path, "shared.txt"), "parent and child-3\n");
    await git(["add", "shared.txt"], workspace.path); await git(["commit", "--no-edit"], workspace.path);
    const verified = await manager.inspectIntegrationConflictResolutionForRepository({ ...input, workspace });
    await assert.rejects(manager.inspectIntegrationConflictResolutionForRepository({ ...input,
      targetWorktreeId: mainIdentity.worktreeId, workspace }), { code: "INTEGRATION_TARGET_CHANGED" });
    await manager.mergeIntegrationSource({ mainPath: parent, sourceHead: verified.resolvedHead,
      expectedMainHead: targetHead, strictExpectedMain: true, mergeStrategy: "ff-only" });
    assert.equal(await readFile(join(parent,"local-notes.txt"),"utf8"),"keep\n");
    const completion = { repositoryId: f.repositoryId, targetWorktreeId: mainIdentity.worktreeId,
      targetPath: f.repository, branchName: "main", expectedTargetHead: base,
      requiredHeads: [...children, verified.resolvedHead] };
    await assert.rejects(manager.inspectMainIntegrationCompletion(completion), { code: "INTEGRATION_RESULT_MISSING" });
    await manager.mergeIntegrationSource({ mainPath: f.repository, sourceHead: verified.resolvedHead,
      expectedMainHead: base, strictExpectedMain: true, mergeStrategy: "ff-only" });
    const done = await manager.inspectMainIntegrationCompletion({ ...completion, expectedTargetHead: verified.resolvedHead });
    assert.equal(done.mainHead, verified.resolvedHead);
    assert.deepEqual(done.verifiedHeads, completion.requiredHeads);
    await writeFile(join(f.repository, "uncommitted.txt"), "unfinished\n");
    assert.equal((await manager.inspectMainIntegrationCompletion({...completion,expectedTargetHead:verified.resolvedHead})).mainHead,verified.resolvedHead);
    assert.equal(await readFile(join(f.repository,"uncommitted.txt"),"utf8"),"unfinished\n");
    await git(["add","uncommitted.txt"],f.repository);await git(["commit","-m","Normal main advance after integration"],f.repository);
    const advanced=await manager.inspectMainIntegrationCompletion({...completion,expectedTargetHead:verified.resolvedHead});
    assert.notEqual(advanced.mainHead,verified.resolvedHead);
    assert.deepEqual(advanced.verifiedHeads,completion.requiredHeads);
  } finally { await f.close(); }
});

test("Git failure keeps complete diagnostics beyond the old limit while removing credentials", async () => {
  const f = await createFixture("complete-git-diagnostic", { activeFeatureWorktree: true });
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
  try {
    await writeFile(join(f.activeWorktree, "feature.txt"), "feature\n");
    await git(["add", "feature.txt"], f.activeWorktree); await git(["commit", "-m", "feature"], f.activeWorktree);
    const sourceHead = (await gitOutput(["rev-parse", "HEAD"], f.activeWorktree)).trim();
    const expectedMainHead = (await gitOutput(["rev-parse", "HEAD"], f.repository)).trim();
    const runGit = manager.runGit.bind(manager);
    manager.runGit = async (path, args) => {
      if (args[0] !== "merge") return runGit(path, args);
      throw Object.assign(new Error("failed"), {
      stderr: "line\n".repeat(3_000) + "https://secret-token@example.com/repo\npassword=secret-value\nLAST_GIT_LINE"
    }); };
    await assert.rejects(manager.mergeIntegrationSource({ mainPath: f.repository, sourceHead, expectedMainHead }), error => {
      assert.match(error.message, /LAST_GIT_LINE/);
      assert.doesNotMatch(error.message, /secret-token|secret-value/);
      assert.ok(error.message.length > 10_000);
      return error.code === "MERGE_FAILED";
    });
  } finally { await f.close(); }
});

test("reconciles interrupted merges against a real branch, index, merge parents and dirty legacy files", async () => {
  const f = await createFixture("merge-recovery");
  try {
    const path = await realpath(f.repository);
    const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store) });
    const oid = async () => (await manager.gitOutput(path, ["rev-parse", "HEAD"])).trim();
    const expectedMainHead = await oid();
    await git(["checkout", "-b", "source"], path);
    await writeFile(join(path, "source.txt"), "source\n");
    await git(["add", "source.txt"], path);
    await git(["commit", "-m", "source"], path);
    const sourceHead = await oid();
    await git(["checkout", "main"], path);
    const jobId = "integration:recovery";
    // A stale SQL record left by an older backend cannot fence a Git write.
    f.store.enqueueEventOutbox({ outboxId: "obsolete-merge", topic: "project-workspace-effects",
      eventType: "git-command", createdAt: new Date().toISOString(), payload: {
        owner: "repository:" + f.repositoryId, kind: "git-command", scope: { repositoryId: f.repositoryId, path },
        localBranch: "refs/heads/main", outcome: "executing"
      } });
    await manager.runGit(path, ["config", "user.name", "Live Git Test"]);
    assert.deepEqual(f.store.selectAll("SELECT outbox_id FROM event_outbox WHERE event_type='git-command'")
      .map(row => row.outbox_id), ["obsolete-merge"]);
    const { worktreeId } = await inspectGitWorkspace(path);
    const inspect = () => reconcileIntegrationMergeEffect(manager, {
      jobId, repositoryId: f.repositoryId, mainPath: path, targetWorktreeId: worktreeId, branchName: "main", sourceHead, expectedMainHead
    });
    const merge = ["merge", "--no-commit", "--no-ff", sourceHead];
    assert.equal(await inspect(), "clean_baseline");
    await writeFile(join(path, "user-file"), "preserve");
    assert.equal(await inspect(), "clean_baseline");
    assert.equal(await readFile(join(path, "user-file"), "utf8"), "preserve");
    await git(merge, path);
    assert.equal(await inspect(), "merge_index");
    assert.equal(await oid(), expectedMainHead);
    await git(["commit", "--no-edit"], path);
    assert.equal(await inspect(), "merge_commit");
    assert.equal((await manager.gitOutput(path, ["show", "-s", "--format=%P", "HEAD"])).trim(), expectedMainHead + " " + sourceHead);
  } finally {
    await f.close();
  }
});

test("linked maintenance checkout is the Task base, session comparison, sync and merge destination", async () => {
  const f = await createFixture("project-target", { activeFeatureWorktree: true });
  try {
    const releasePath = join(f.directory, "release");
    await git(["config", "user.name", "Tests"], f.repository);
    await git(["config", "user.email", "tests@corptie.local"], f.repository);
    await git(["worktree", "add", "-b", "release/2", releasePath], f.repository);
    await git(["commit", "--allow-empty", "-m", "release only"], releasePath);
    const { worktrees } = await createGitWorkspaceSnapshot(f.repository);
    const physical = worktrees.find(row => row.isMain);
    const release = worktrees.find(row => row.branchName === "release/2");
    const feature = worktrees.find(row => row.branchName === "feature/session-worktree");
    const binding = { projectId: "work:release", repositoryId: f.repositoryId, worktreeId: release.worktreeId,
      branchName: release.branchName, revision: 1, status: "ready" };
    const store = {
      getWorkerSession: id => ({ id, project_id: binding.projectId }),
      getProjectGitBinding: () => binding,
      getWorktreeProjectId: id => id === feature.worktreeId || id === binding.worktreeId ? binding.projectId : null,
      listProjectGitBindings: () => [binding],
      getGitWorktree: id => worktrees.find(row => row.worktreeId === id),
      listGitWorktrees: () => worktrees,
      listLogicalSessionsByWorkspaceId: () => [],
      upsertGitWorkspaceSnapshot: () => {},
      getLogicalSession: logicalSessionId => ({ logicalSessionId, projectId: binding.projectId,
        repositoryId: f.repositoryId, activeWorkspaceId: feature.worktreeId,
        activeBinding: { worktreeId: feature.worktreeId, boundCwd: f.activeWorktree } })
    };
    const manager = new GitWorkspaceManager({ store, taskWorktreesRoot: join(f.directory, "tasks") });
    const taskInput = { repositoryId: f.repositoryId, workingDirectory: f.repository, workerSessionId: "session:short" };
    // A maintenance change after reservation must still fence the actual Git write.
    let reservedPath;
    await assert.rejects(manager.ensureWorkerSessionWorktreeForRepository({
      ...taskInput,
      onDirectoryReady(path) {
        reservedPath = path;
        binding.revision++;
      }
    }), /项目维护分支已变更/);
    assert.ok(reservedPath);
    await assert.rejects(lstat(reservedPath), { code: "ENOENT" });
    assert.equal(await gitOutput(["branch", "--list", "task/short"], f.repository), "");

    const created = await manager.ensureWorkerSessionWorktreeForRepository(taskInput);
    assert.equal(created.path, reservedPath);
    assert.equal(created.headOid, release.headOid);
    const status = await manager.repositoryStatus("logical:one");
    assert.equal(status.mainBranch, "release/2");
    assert.equal(status.mainWorktreeId, release.worktreeId);
    assert.equal(status.worktrees.find(row => row.worktreeId === feature.worktreeId).behindMain, 1);
    assert.equal(status.worktrees.find(row => row.worktreeId === release.worktreeId).isMain, false);
    assert.equal(status.worktrees.length, 2);
    const input = { logicalSessionId: "logical:one", sourceWorktreeId: feature.worktreeId,
      projectGitBinding: status.projectGitBinding };
    await manager.synchronizeWorktreeWithMain(input);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], f.activeWorktree)).trim(), release.headOid);
    await git(["commit", "--allow-empty", "-m", "task only"], f.activeWorktree);
    const checkout = async () => (await manager.workerSessionDeletionStatusForWorktree(f.repositoryId, feature.worktreeId))
      .worktrees[0];
    const selection = {intent:"completed",workspace:feature.worktreeId,repositoryId:f.repositoryId,projectGitBinding:{...binding}};
    const retained = worktree => safePlanReason({status:"safe",blockers:[],risks:[],artifacts:[],associatedSessionCount:1,
      inspection:{status:"available",repositoryId:f.repositoryId,worktree}},selection);
    const beforeMerge=await checkout();
    assert.equal(beforeMerge.mergedIntoMain,false);
    assert.equal(retained(beforeMerge),"WORKSPACE_CHANGED");
    const result = await manager.mergeWorktreeIntoMain(input);
    assert.equal(result.mainPath, await realpath(releasePath));
    const afterMerge=await checkout();
    assert.equal(afterMerge.mergedIntoMain,true);
    assert.equal(retained(afterMerge),null);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], f.repository)).trim(), physical.headOid);
    await assert.rejects(manager.removeWorktreeForRepository({ repositoryId: f.repositoryId,
      sourceWorktreeId: release.worktreeId, forceDeleteUnmerged: true, acknowledgeIrrecoverable: true }),
    { code: "PROJECT_MAINTENANCE_WORKTREE" });
    const draft = join(f.activeWorktree, "draft.txt");
    await writeFile(draft, "keep me");
    const dirty=await checkout();
    assert.equal(dirty.dirty,true);
    assert.equal(retained(dirty),"WORKSPACE_CHANGED");
    Object.assign(binding, { worktreeId: physical.worktreeId, branchName: physical.branchName, revision: 3 });
    await assert.rejects(manager.mergeWorktreeIntoMain(input), { code: "PROJECT_GIT_BINDING_CHANGED" });
    const updated = await manager.repositoryStatus("logical:one");
    assert.equal(updated.mainBranch, "main");
    assert.equal(updated.worktrees.find(row => row.worktreeId === feature.worktreeId).dirty, true);
    assert.equal((await checkout()).mergedIntoMain, false);
    assert.equal(await readFile(draft, "utf8"), "keep me");
  } finally {
    await f.close();
  }
});

test("integration distinguishes a selected external checkout from a missing one without excluding it from repository operations", async () => {
  const f = await createFixture("integration-scope", { activeFeatureWorktree: true });
  try {
    const { worktrees } = await createGitWorkspaceSnapshot(f.repository);
    const main = worktrees.find(tree => tree.isMain);
    const task = worktrees.find(tree => !tree.isMain);
    const binding = { projectId: "work:one", repositoryId: f.repositoryId, worktreeId: main.worktreeId,
      branchName: main.branchName, revision: 1, status: "ready" };
    const manager = new GitWorkspaceManager({ store: {
      listProjectGitBindings: () => [binding],
      getProjectGitBinding: () => binding,
      getWorktreeProjectId: id => worktrees.some(tree => tree.worktreeId === id) ? binding.projectId : null,
      listLogicalSessionsByWorkspaceId: () => []
    } });
    const externalPath = join(f.directory, "external");
    await git(["worktree", "add", "-b", "external", externalPath, "HEAD"], f.repository);
    const list = await manager.managementInspectionForRepository(f.repository, f.repositoryId);
    const external = list.worktrees.find(tree => tree.branchName === "external");
    assert.equal(external.availability, "available");
    assert.equal(external.projectGitBinding, undefined);
    assert.deepEqual(list.worktrees.find(tree => tree.worktreeId === task.worktreeId).projectGitBinding, binding);
    const inspect = worktreeIds => manager.integrationInspectionForRepository(f.repository, f.repositoryId,
      { projectId: binding.projectId, projectGitBinding: binding, worktreeIds });
    await assert.rejects(inspect([main.worktreeId, task.worktreeId, external.worktreeId]),
      { code: "PROJECT_GIT_SCOPE_MISMATCH", statusCode: 409 });
    const selected = await manager.integrationInspectionForRepository(f.repository, f.repositoryId, {
      projectId: binding.projectId, projectGitBinding: binding, integrationSourceIds: [external.worktreeId],
      worktreeIds: [main.worktreeId, task.worktreeId, external.worktreeId]
    });
    const unowned = selected.worktrees.find(tree => tree.worktreeId === external.worktreeId);
    assert.equal(unowned.branchName, "external");
    assert.equal(unowned.projectGitBinding, undefined);
    assert.equal(unowned.projectId, undefined);
    const project = await inspect([main.worktreeId, task.worktreeId, "worktree:gone"]);
    assert.deepEqual(new Set(project.worktrees.map(tree => tree.worktreeId)), new Set([main.worktreeId, task.worktreeId]));
    const unbound = await manager.integrationInspectionForRepository(f.repository, f.repositoryId,
      { worktreeIds: [external.worktreeId] });
    assert.ok(unbound.worktrees.some(tree => tree.worktreeId === external.worktreeId));
  } finally {
    await f.close();
  }
});

async function createFixture(label, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), `corptie-git-workspace-${label}-`));
  const repository = join(directory, options.repositoryName ?? "main repo");
  await mkdir(repository);
  await git(["init", "-b", options.mainBranch ?? "main"], repository);
  if (options.initialCommit !== false) {
    await git(["commit", "--allow-empty", "-m", "initial"], repository);
  }
  const activeWorktree = options.activeFeatureWorktree
    ? join(directory, "session worktree")
    : repository;
  if (options.activeFeatureWorktree) {
    await git(["worktree", "add", "-b", "feature/session-worktree", activeWorktree, "HEAD"], repository);
  }
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  const snapshot = await createGitWorkspaceSnapshot(repository);
  store.upsertGitWorkspaceSnapshot(snapshot);
  const identity = await inspectGitWorkspace(activeWorktree);
  store.createLogicalSessionRoute({
    logicalSessionId: "logical:one",
    providerThreadId: "thread-source",
    repositoryId: identity.repositoryId,
    worktreeId: identity.worktreeId,
    boundCwd: identity.canonicalPath
  });
  return {
    directory,
    repository,
    repositoryId: identity.repositoryId,
    activeWorktree,
    store,
    async close() {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
}

async function git(arguments_, cwd) {
  await execFileAsync("git", ["-C", cwd, ...arguments_], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Corptie Tests",
      GIT_AUTHOR_EMAIL: "tests@corptie.local",
      GIT_COMMITTER_NAME: "Corptie Tests",
      GIT_COMMITTER_EMAIL: "tests@corptie.local"
    }
  });
}

async function gitOutput(arguments_, cwd) {
  const result = await execFileAsync("git", ["-C", cwd, ...arguments_], { encoding: "utf8" });
  return result.stdout;
}


test("permanent deletion removes a Git-locked Worktree with uncommitted files",async()=>{
  const fixture=await createFixture("delete-locked",{activeFeatureWorktree:true});
  const manager=new GitWorkspaceManager({store:projectWorkspaceTestStore(fixture.store),transitions:{switchWorkspace:async()=>assert.fail("must not switch")}});
  try{
    await writeFile(join(fixture.activeWorktree,"draft.txt"),"discard");
    await git(["worktree","lock",fixture.activeWorktree],fixture.repository);
    const sourceWorktreeId=(await inspectGitWorkspace(fixture.activeWorktree)).worktreeId;
    const result=await manager.removeMergedWorktree({logicalSessionId:"logical:one",sourceWorktreeId,ignoreLogicalSessionIds:["logical:one"],deleteBranch:true,forceDeleteUnmerged:true,acknowledgeIrrecoverable:true});
    assert.equal(result.removed,true);
    await assert.rejects(()=>inspectGitWorkspace(fixture.activeWorktree));
    assert.ok(await gitOutput(["rev-parse","HEAD"],fixture.repository));
  }finally{await fixture.close();}
});

test("stale registration cleanup targets one missing Worktree and preserves branches and HEAD", async () => {
  const f = await createFixture("stale-registration");
  try {
    const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
    const paths = [join(await realpath(f.directory), "missing-one"), join(await realpath(f.directory), "missing-two")];
    for (const [index, path] of paths.entries()) await git(["worktree", "add", "-b", `retained-${index}`, path], f.repository);
    const first = await manager.managementInspectionForRepository(f.repository, f.repositoryId, { forceFresh: true });
    const originalID = first.worktrees.find(tree => tree.path === paths[0]).worktreeId;
    assert.equal(f.store.getGitWorktree(originalID), null, "inventory scans do not register external worktrees in SQLite");
    for (const path of paths) await rm(path, { recursive: true });
    const inspection = await manager.managementInspectionForRepository(f.repository, f.repositoryId, { forceFresh: true });
    const target = inspection.worktrees.find(tree => tree.path === paths[0]);
    assert.equal(target.worktreeId, originalID, "missing-directory inspection retains persisted binding identity");
    assert.equal(target.cleanupAction.available, true);
    const before = await gitOutput(["rev-parse", "HEAD"], f.repository);
    const result = await manager.removeStaleWorktreeRegistration({ repositoryId: f.repositoryId,
      workingDirectory: f.repository, sourceWorktreeId: target.worktreeId });
    assert.deepEqual(result, { removed: true, registrationOnly: true, branchDeleted: false });
    const listed = await gitOutput(["worktree", "list", "--porcelain"], f.repository);
    assert.equal(listed.includes(paths[0]), false);
    assert.equal(listed.includes(paths[1]), true);
    assert.equal(await gitOutput(["rev-parse", "HEAD"], f.repository), before);
    for (const index of [0, 1]) assert.equal(await manager.gitSucceeds(f.repository, ["show-ref", "--verify", `refs/heads/retained-${index}`]), true);
    await assert.rejects(manager.removeStaleWorktreeRegistration({ repositoryId: f.repositoryId,
      workingDirectory: f.repository, sourceWorktreeId: target.worktreeId }), { code: "WORKTREE_SCOPE_CHANGED" });
  } finally { await f.close(); }
});

test("stale cleanup refuses restored directories, symlinks, locks, bindings and unreferenced commits", async () => {
  for (const mode of ["restored", "symlink", "locked", "bound", "unreferenced", "wrong-repository"]) {
    const f = await createFixture(`stale-${mode}`, { activeFeatureWorktree: mode === "bound" });
    try {
      const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
      const path = mode === "bound" ? await realpath(f.activeWorktree) : join(await realpath(f.directory), "missing");
      if (mode !== "bound") await git(["worktree", "add", "--detach", path], f.repository);
      if (mode === "unreferenced") await git(["commit", "--allow-empty", "-m", "only in detached worktree"], path);
      if (mode === "locked") await git(["worktree", "lock", path], f.repository);
      const first = await manager.managementInspectionForRepository(f.repository, f.repositoryId, { forceFresh: true });
      const id = first.worktrees.find(tree => tree.path === path).worktreeId;
      await rm(path, { recursive: true });
      await manager.managementInspectionForRepository(f.repository, f.repositoryId, { forceFresh: true });
      if (mode === "restored") { await mkdir(path); await writeFile(join(path, "user-file"), "keep"); }
      if (mode === "symlink") await symlink(join(f.directory, "nonexistent"), path);
      await assert.rejects(manager.removeStaleWorktreeRegistration({ repositoryId: mode === "wrong-repository" ? "wrong" : f.repositoryId,
        workingDirectory: f.repository, sourceWorktreeId: id }), {
        code: mode === "bound" ? "WORKTREE_IN_USE" : mode === "unreferenced" ? "UNREFERENCED_WORKTREE_HEAD" : "WORKTREE_SCOPE_CHANGED"
      });
      assert.equal((await gitOutput(["worktree", "list", "--porcelain"], f.repository)).includes(path), true);
      if (mode === "restored") assert.equal(await readFile(join(path, "user-file"), "utf8"), "keep");
    } finally { await f.close(); }
  }
});

test("one Job retains its conflict Worktree across parent and main targets without losing results", async () => {
  const f = await createFixture("cross-target-conflict");
  const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
  try {
    const parentPath = join(await realpath(f.directory), "parent");
    await git(["worktree", "add", "-b", "parent-target", parentPath], f.repository);
    const first = await manager.createIntegrationWorktreeForRepository({ repositoryId: f.repositoryId,
      workingDirectory: parentPath, targetPath: parentPath, runId: "job:cross-target" });
    await writeFile(join(first.path, "resolved.js"), "export const resolved = true;\n");
    await git(["add", "resolved.js"], first.path);
    await git(["commit", "-m", "Resolve parent conflict"], first.path);
    const resolved = (await gitOutput(["rev-parse", "HEAD"], first.path)).trim();
    await git(["merge", "--ff-only", first.branchName], parentPath);
    const snapshot = await createGitWorkspaceSnapshot(f.repository);
    f.store.upsertGitWorkspaceSnapshot(snapshot);
    const parent = snapshot.worktrees.find(tree => tree.path === parentPath);
    const main = snapshot.worktrees.find(tree => tree.isMain);
    f.store.createWorktreeIntegrationJob({ id: "job:cross-target", repositoryId: f.repositoryId,
      planFingerprint: "fixture:cross-target", details: {
      audit: [{ event: "conflict_workspace_created", worktreeId: first.worktreeId,
        branchName: first.branchName, worktreePath: first.path }],
      plan: { reservedWorktreeIds: [parent.worktreeId, main.worktreeId] }
    } });
    const scopedBeforeReuse = await manager.operationSnapshot(f.repository);
    assert.equal(scopedBeforeReuse.worktrees.some(tree => tree.worktreeId === first.worktreeId), false);
    assert.equal(scopedBeforeReuse.worktrees.some(tree => tree.worktreeId === parent.worktreeId), false);
    const reused = await manager.createIntegrationWorktreeForRepository({ repositoryId: f.repositoryId,
      workingDirectory: f.repository, runId: "job:cross-target" });
    assert.equal(reused.worktreeId, first.worktreeId);
    assert.equal(reused.path, first.path);
    assert.equal(reused.branchName, first.branchName);
    assert.equal(reused.headOid, main.headOid);
    assert.equal((await gitOutput(["rev-parse", "HEAD"], parentPath)).trim(), resolved);
    assert.equal(await readFile(join(parentPath, "resolved.js"), "utf8"), "export const resolved = true;\n");
    await writeFile(join(first.path, "unfinished.js"), "keep\n");
    const sameTarget = await manager.createIntegrationWorktreeForRepository({ repositoryId: f.repositoryId,
      workingDirectory: f.repository, runId: "job:cross-target" });
    assert.equal(sameTarget.worktreeId, first.worktreeId);
    assert.equal(await readFile(join(first.path, "unfinished.js"), "utf8"), "keep\n");
    await git(["add", "unfinished.js"], first.path);
    await git(["commit", "-m", "Result not yet delivered"], first.path);
    const undelivered = (await gitOutput(["rev-parse", "HEAD"], first.path)).trim();
    await assert.rejects(manager.createIntegrationWorktreeForRepository({ repositoryId: f.repositoryId,
      workingDirectory: f.repository, runId: "job:cross-target" }), { code: "INTEGRATION_WORKSPACE_DIVERGED" });
    assert.equal((await gitOutput(["rev-parse", "HEAD"], first.path)).trim(), undelivered);
  } finally { await f.close(); }
});

test("commit policy review ignores nested repositories but still flags new Markdown files", async () => {
  const f = await createFixture("commit-policy-nested-repo");
  try {
    const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore(f.store), transitions: {} });
    // A leftover nested repository is collapsed by `git ls-files --others`
    // into a trailing-slash directory entry, which used to blow up the whole
    // review with COMMIT_POLICY_PATH_INVALID.
    const nested = join(f.repository, ".worktrees", "leftover");
    await mkdir(nested, { recursive: true });
    await git(["init", "-b", "nested"], nested);
    await git(["commit", "--allow-empty", "-m", "nested initial"], nested);
    await writeFile(join(nested, "README.md"), "nested docs\n");

    const untracked = await gitOutput(["ls-files", "--others", "--exclude-standard"], f.repository);
    assert.match(untracked.trim(), /\.worktrees\/leftover\/$/u, "git must report the nested repo as a directory entry");

    // A new Markdown file in the reviewed Worktree must still be surfaced.
    await writeFile(join(f.repository, "new-doc.md"), "new docs\n");

    const review = await manager.inspectWorktreeCommitPolicy({
      path: f.repository, repositoryId: f.repositoryId, verifyPromotion: async () => false
    });
    assert.deepEqual(review.violations, []);
    assert.ok(
      review.files.some(entry => entry.path === "new-doc.md" && entry.code === "GIT_MARKDOWN_PROMOTION_REQUIRED"),
      "the new Markdown file must still require a promotion decision"
    );
    assert.equal(review.files.some(entry => entry.path.includes(".worktrees")), false,
      "nested repository files must not be included in the reviewed Markdown set");
  } finally { await f.close(); }
});

test("two merges targeting main serialize and preserve both source commits", async () => {
  const f = await createFixture("two-target-writers");
  try {
    const manager = new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store)});
    const base = (await gitOutput(["rev-parse","HEAD"],f.repository)).trim();
    const sources = [];
    for (const name of ["left","right"]) {
      const path = join(f.directory,name);
      await git(["worktree","add","-b",name,path,base],f.repository);
      await writeFile(join(path,name),name);
      await git(["add",name],path);
      await git(["commit","-m",name],path);
      sources.push((await gitOutput(["rev-parse","HEAD"],path)).trim());
    }
    const results = await Promise.allSettled(sources.map(sourceHead=>manager.mergeIntegrationSource({
      mainPath:f.repository,sourceHead,expectedMainHead:base
    })));
    const pending = results.findIndex(result => result.status === "rejected");
    assert.equal(results.filter(result => result.status === "fulfilled").length,1);
    assert.equal(results[pending].reason.code,"MAIN_HEAD_CHANGED");
    const reviewed = (await gitOutput(["rev-parse","HEAD"],f.repository)).trim();
    await manager.mergeIntegrationSource({mainPath:f.repository,expectedMainHead:reviewed,sourceHead:sources[pending]});
    for(const head of sources) await git(["merge-base","--is-ancestor",head,"HEAD"],f.repository);
  } finally { await f.close(); }
});

test("standalone sync merges divergent main without moving main or stashing edits, and preserves Git conflict evidence", async t => {
  const f = await createFixture("standalone-diverged", { activeFeatureWorktree: true });
  t.after(() => f.close());
  const manager = new GitWorkspaceManager({store:projectWorkspaceTestStore(f.store)});
  const identity = await inspectGitWorkspace(f.activeWorktree);
  const input = {repositoryId:f.repositoryId,workingDirectory:f.repository,sourceWorktreeId:identity.worktreeId,expectedBranchName:"feature/session-worktree"};
  for (const checkout of [f.repository,f.activeWorktree]) {
    await git(["config","user.name","Test"],checkout);
    await git(["config","user.email","test@example.test"],checkout);
  }
  async function change(path, name, value) {
    await writeFile(join(path,name),value);
    await git(["add","--",name],path);
    await git(["commit","-m","Update " + name],path);
  }
  await change(f.activeWorktree,"feature.txt","feature");
  await change(f.repository,"incoming.txt","main");
  const head = (await gitOutput(["rev-parse","HEAD"],f.repository)).trim();
  await writeFile(join(f.repository,"pending.txt"),"main uncommitted");
  await writeFile(join(f.activeWorktree,"feature.txt"),"keep edit");
  await writeFile(join(f.activeWorktree,"incoming.txt"),"keep untracked collision");
  await assert.rejects(manager.synchronizeWorktreeWithMainForRepository({...input,expectedBranchName:"other"}),{code:"BRANCH_CHANGED"});
  await assert.rejects(manager.synchronizeWorktreeWithMainForRepository(input),{code:"GIT_SYNCHRONIZATION_FAILED"});
  assert.equal(await readFile(join(f.activeWorktree,"incoming.txt"),"utf8"),"keep untracked collision");
  await rm(join(f.activeWorktree,"incoming.txt"));
  assert.equal((await manager.synchronizeWorktreeWithMainForRepository(input)).synchronized,true);
  assert.equal(await readFile(join(f.activeWorktree,"feature.txt"),"utf8"),"keep edit");
  assert.equal(await readFile(join(f.repository,"pending.txt"),"utf8"),"main uncommitted");
  assert.equal((await gitOutput(["rev-parse","HEAD^2"],f.activeWorktree)).trim(),head);
  assert.equal((await gitOutput(["rev-parse","HEAD"],f.repository)).trim(),head);
  assert.equal((await manager.synchronizeWorktreeWithMainForRepository(input)).alreadySynchronized,true);
  await change(f.repository,"incoming.txt","conflicting main edit");
  await change(f.activeWorktree,"incoming.txt","conflicting feature edit");
  await assert.rejects(manager.synchronizeWorktreeWithMainForRepository(input),{code:"GIT_MERGE_CONFLICT",conflictFiles:["incoming.txt"]});
  assert.equal(await manager.integrationOperationState(f.activeWorktree),"merge");
  assert.equal(await readFile(join(f.activeWorktree,"feature.txt"),"utf8"),"keep edit");
  assert.equal((await gitOutput(["stash","list"],f.repository)).trim(),"");
});

test("failed checkout releases only the empty directory reserved by that attempt", async t => {
  const { createGitWorktree } = await import("../src/utils/createGitWorktree.mjs");
  const root = await mkdtemp(join(tmpdir(), "corptie-checkout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const targetPath = join(root, "task");
  const options = { targetPath, newBranch: "task", baseRef: "HEAD" };
  let calls = 0;
  const ready = () => { calls++; };
  const failure = new Error("checkout rejected");
  await assert.rejects(createGitWorktree(async () => { throw failure; }, root, options, ready), failure);
  await assert.rejects(lstat(targetPath), { code: "ENOENT" });
  await assert.rejects(createGitWorktree(async () => {
    await writeFile(join(targetPath, "keep"), "preserve");
    throw failure;
  }, root, options, ready), failure);
  await assert.rejects(createGitWorktree(assert.fail, root, options, ready), /already exists/);
  assert.equal(calls, 2);
  assert.equal(await readFile(join(targetPath, "keep"), "utf8"), "preserve");
});
