import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import test from "node:test";
import { ProviderSessionLifecycle } from "../src/application/providerSessionLifecycle.mjs";
import { WorkspaceRoutePreparationCache } from "../src/runtime/workspaceRoutePreparationCache.mjs";
import { assertWorkspaceRouteUsable } from "../src/runtime/workspaceRouteGuard.mjs";

function fixture(providerId = "codex-app-server") {
  const calls = [];
  const session = { id: "session:test", external: { cwd: "/tmp/lifecycle-test" } };
  const state = { session, logicalSession: null, worktree: null,
    checkpoint: { activeTurnId: null, lastCompletedTurnId: null } };
  const store = {
    async readSessionExecutionContext() { await Promise.resolve(); return structuredClone(state); },
    async readSessionTransitionContext() { await Promise.resolve(); return structuredClone(state); },
    async readSessionTurnChangesContext() { await Promise.resolve(); return { ...structuredClone(state), items: [],
      binding: state.logicalSession?.activeBinding ?? null, routeWorktree: state.worktree }; },
    settings: () => ({ codeDiff: { tool: "fixture-diff" } }),
    getSession() { assert.fail("lifecycle must only call named asynchronous snapshots"); },
    getGitWorktree() { assert.fail("lifecycle must not make separate synchronous reads"); }
  };
  const adapter = {
    async normalizePermissions(value) { assert.equal(this, adapter); calls.push("permissions"); return value; },
    async threadOptions() { assert.equal(this, adapter); calls.push("options"); return {}; },
    async ensureResumed(id) { assert.equal(this, adapter); calls.push(id); return { alreadyLoaded: true }; },
    async stabilizeRecovery() { assert.equal(this, adapter); return { stabilized: true }; },
    async ensureLogicalRoute() { assert.equal(this, adapter); return null; }
  };
  const lifecycle = new ProviderSessionLifecycle({
    store,
    adapters: { [providerId]: adapter },
    collaborationThreadOptionsForSession: () => ({}), workspaceTransitionManager: {},
    workspaceRoutePreparationCache: new WorkspaceRoutePreparationCache(),
    assertWorkspaceRouteUsable: input => assertWorkspaceRouteUsable({ ...input, realpath: async cwd => cwd }), prepareExternalDiff() {},
    launchDiffTool() {}, writeTurnPatch() {}, safeTurnFileChanges() {}, turnDiffFor() {},
    workspaceTransitionBlocksWork: logical => Boolean(logical?.transitionState), sessionHasActiveRun: value => value.status === "running"
  });
  const reference = { sessionId: session.id, providerId, providerSessionId: "thread:test" };
  return { lifecycle, reference, calls, adapter, state, store };
}

for (const providerId of ["codex-app-server", "claude-sdk", "test-provider"]) {
  test(`execution preparation retains the whole adapter and receiver: ${providerId}`, async () => {
    const { lifecycle, reference, calls } = fixture(providerId);
    const result = await lifecycle.prepareExecution(reference);
    assert.equal(result.prepared, true);
    assert.equal(result.threadAlreadyLoaded, true);
    assert.deepEqual(calls, ["permissions", "options", "thread:test"]);
  });
}

test("recovery stabilization resolves an adapter object", async () => {
  const { lifecycle, reference } = fixture();
  assert.deepEqual(await lifecycle.stabilizeRecoverySession(reference, {
    toolHost: { providerAttachment: {} }
  }), { stabilized: true });
});

test("restart reaches route-unavailable handling after adapter route lookup", async () => {
  const { lifecycle, reference } = fixture();
  await assert.rejects(lifecycle.restartSession(reference), { code: "SESSION_ROUTE_UNAVAILABLE" });
});

test("missing lifecycle operations remain explicit capability errors", async () => {
  const { lifecycle, reference, adapter } = fixture();
  delete adapter.ensureResumed;
  await assert.rejects(lifecycle.prepareExecution(reference), { code: "CAPABILITY_NOT_IMPLEMENTED" });
});

function attachRoute(fixture) {
  fixture.state.logicalSession = {
    logicalSessionId: "logical:test", legacySessionId: fixture.reference.sessionId,
    activeThreadId: fixture.reference.providerSessionId, routingVersion: 1,
    activeWorkspaceId: null, repositoryId: null,
    activeBinding: { bindingId: "binding:test", providerId: fixture.reference.providerId,
      providerThreadId: fixture.reference.providerSessionId, logicalSessionId: "logical:test",
      boundCwd: "/tmp/current-workspace", state: "active", routingVersion: 1 }
  };
  fixture.reference.logicalSessionId = "logical:test";
  fixture.reference.bindingId = "binding:test";
  fixture.reference.routingVersion = 1;
  return fixture;
}

for (const providerId of ["codex-app-server", "claude-sdk", "test-provider"]) {
  test(`execution awaits durable route and ignores stale reference metadata: ${providerId}`, async () => {
    const f = attachRoute(fixture(providerId));
    f.reference.metadata = { session: { ...f.state.session, status: "running", external: { cwd: "/tmp/stale" } } };
    f.adapter.normalizePermissions = async session => {
      assert.equal(session.external.cwd, "/tmp/current-workspace");
      return session;
    };
    f.adapter.ensureResumed = async (id, options) => {
      assert.equal(id, "thread:test");
      assert.equal(options.cwd, "/tmp/current-workspace");
      return {};
    };
    assert.equal((await f.lifecycle.prepareExecution(f.reference)).prepared, true);
  });

  test(`route changes during asynchronous options prevent resume: ${providerId}`, async () => {
    const f = attachRoute(fixture(providerId));
    f.adapter.threadOptions = async () => { f.state.logicalSession.routingVersion = 2; return {}; };
    f.adapter.ensureResumed = async () => assert.fail("must not resume a stale binding");
    await assert.rejects(f.lifecycle.prepareExecution(f.reference), { code: "STALE_WORKSPACE_ROUTE" });
  });
}

test("a transition beginning during preparation prevents Provider execution", async () => {
  const f = attachRoute(fixture());
  f.adapter.threadOptions = async () => { f.state.logicalSession.transitionState = "preparing"; return {}; };
  f.adapter.ensureResumed = async () => assert.fail("must honor newly committed transition barrier");
  await assert.rejects(f.lifecycle.prepareExecution(f.reference), { code: "SESSION_BUSY" });
});

test("provider session identity can differ from the stored route thread identity", async () => {
  const f = attachRoute(fixture("test-provider"));
  f.state.logicalSession.activeThreadId = "route-thread:one";
  f.state.logicalSession.activeBinding.providerThreadId = "route-thread:one";
  f.state.logicalSession.activeBinding.providerSessionId = f.reference.providerSessionId;
  f.adapter.ensureResumed = async id => { assert.equal(id, f.reference.providerSessionId); return {}; };
  assert.equal((await f.lifecycle.prepareExecution(f.reference)).providerSessionId, f.reference.providerSessionId);
});

test("read failure does not launch permission or Provider effects", async () => {
  const f = fixture();
  f.store.readSessionExecutionContext = async () => { throw Object.assign(new Error("read timed out"), { code: "STORE_READ_TIMEOUT" }); };
  await assert.rejects(f.lifecycle.prepareExecution(f.reference), { code: "STORE_READ_TIMEOUT" });
  assert.deepEqual(f.calls, []);
});

test("a removed logical route cannot be treated as an unbound legacy Session", async () => {
  const f = attachRoute(fixture());
  f.state.logicalSession = null;
  await assert.rejects(f.lifecycle.prepareExecution(f.reference), { code: "STALE_WORKSPACE_ROUTE" });
  assert.deepEqual(f.calls, []);
});

test("restart passes the current checkpoint without preparing a source-binding attachment", async () => {
  const f = attachRoute(fixture());
  f.state.checkpoint = { activeTurnId: "turn:new", lastCompletedTurnId: "turn:complete" };
  f.lifecycle.collaborationThreadOptionsForSession = () => assert.fail("attachment prepared before target binding");
  f.lifecycle.workspaceTransitionManager = { async restartSession(input) {
    assert.equal(input.activeTurnId, "turn:new");
    assert.equal(input.lastCompletedTurnId, "turn:complete");
    assert.equal(input.logicalSessionId, "logical:test");
    return { status: "waitingForTurn", transition: {} };
  } };
  let emitted = false;
  f.lifecycle.emitEvent = async () => { await Promise.resolve(); emitted = true; };
  assert.equal((await f.lifecycle.restartSession(f.reference)).status, "waitingForTurn");
  assert.equal(emitted, true);
});

test("restart re-reads the committed route after adapter creation", async () => {
  const f = fixture();
  f.adapter.ensureLogicalRoute = async () => { attachRoute(f); return f.state.logicalSession; };
  f.lifecycle.workspaceTransitionManager = { async restartSession(input) { return { status: "completed", transition: input }; } };
  assert.equal((await f.lifecycle.restartSession(f.reference)).transition.logicalSessionId, "logical:test");
});

test("review awaits persisted changes and permits an explicitly resolved historical route", async () => {
  const f = attachRoute(fixture("claude-sdk"));
  const items = [{ id: "change:test" }];
  f.reference.providerSessionId = "thread:historical";
  f.store.readSessionTurnChangesContext = async () => ({ ...structuredClone(f.state), items, routeWorktree: null,
    binding: { logicalSessionId: "logical:test", providerThreadId: "thread:historical", state: "superseded",
      boundCwd: "/tmp/historical", routingVersion: 0 } });
  f.lifecycle.safeTurnFileChanges = (actual, cwd) => { assert.deepEqual(actual, items); assert.equal(cwd, "/tmp/historical"); return [{ path: "a.txt" }]; };
  f.lifecycle.turnDiffFor = () => "diff";
  f.lifecycle.prepareExternalDiff = async cwd => ({ cwd });
  f.lifecycle.launchDiffTool = async (tool, review) => { assert.equal(tool, "fixture-diff"); assert.equal(review.cwd, "/tmp/historical"); return tool; };
  const result = await f.lifecycle.manageTurnChanges(f.reference, "turn:test", "review");
  assert.equal(result.historical, true);
  assert.equal(result.routingVersion, 0);
});

test("undo refuses a route switched while preparing the patch", async () => {
  const f = attachRoute(fixture());
  f.lifecycle.safeTurnFileChanges = () => [{ path: "a.txt" }];
  f.lifecycle.turnDiffFor = () => "diff";
  f.lifecycle.writeTurnPatch = async () => {
    f.state.logicalSession.routingVersion = 2;
    return { patchPath: "/must-never-apply-this.patch" };
  };
  await assert.rejects(f.lifecycle.manageTurnChanges(f.reference, "turn:test", "undo"), { code: "STALE_WORKSPACE_ROUTE" });
});

test("undo never accepts a historical binding", async () => {
  const f = attachRoute(fixture());
  f.reference.providerSessionId = "thread:historical";
  f.lifecycle.writeTurnPatch = async () => assert.fail("must reject before creating a patch");
  await assert.rejects(f.lifecycle.manageTurnChanges(f.reference, "turn:test", "undo"), { code: "STALE_WORKSPACE_ROUTE" });
});

test("inline review does not launch a tool and stale, incomplete or deauthorized reviews cannot apply patches", async () => {
  const f = attachRoute(fixture());
  const options = { inline:true, authorize(){} };
  f.lifecycle.launchDiffTool = () => assert.fail("unexpected launch");
  f.lifecycle.writeTurnPatch = () => assert.fail("unexpected write");
  f.lifecycle.safeTurnFileChanges = () => [{path:"a"},{path:"a"},{path:"b"}];
  f.lifecycle.turnDiffFor = () => "preview";
  const run = (op, context) => f.lifecycle.manageTurnChanges(f.reference,"turn:test",op,context);
  const { preview } = await run("review",options);
  assert.deepEqual(preview.paths,["a","b"]);
  assert.match(preview.changeRevision,/^[a-f0-9]{64}$/);
  const undo = { ...options, expectedChangeRevision:preview.changeRevision };
  await assert.rejects(run("undo",{...undo,authorize(){ throw Error("revoked"); }}), /revoked/);
  f.lifecycle.turnDiffFor = () => "changed";
  await assert.rejects(run("undo",undo),{code:"TURN_CHANGES_CHANGED"});
  f.lifecycle.turnDiffFor = () => "x".repeat(256001);
  const large = await run("review",options);
  assert.equal(large.preview.truncated,true);
  await assert.rejects(run("undo",{...options,expectedChangeRevision:large.preview.changeRevision}),{code:"TURN_CHANGES_CHANGED"});
});

test("inline undo refuses edits after review, deleted or replaced files and a superseded turn before making a patch",async t=>{
  const f=attachRoute(fixture());
  const dir=await mkdtemp(join(tmpdir(),"corptie-file-review-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  f.state.logicalSession.activeBinding.boundCwd=dir;
  f.state.undoAvailable=true;
  f.lifecycle.safeTurnFileChanges=()=>[{path:"file a"}];
  f.lifecycle.turnDiffFor=()=>"unchanged patch";
  f.lifecycle.writeTurnPatch=()=>assert.fail("never write or apply a stale patch");
  const run=(action,revision)=>f.lifecycle.manageTurnChanges(f.reference,"turn:test",action,
    {inline:true,authorize(){},expectedChangeRevision:revision});
  await writeFile(join(dir,"file a"),"reviewed");
  const {preview}=await run("review");
  assert.equal(preview.undoAvailable,true);
  await writeFile(join(dir,"file a"),"later edit");
  await assert.rejects(run("undo",preview.changeRevision),{code:"TURN_CHANGES_CHANGED"});
  const updated=await run("review");
  assert.notEqual(updated.preview.changeRevision,preview.changeRevision);
  await rm(join(dir,"file a"));
  await assert.rejects(run("undo",updated.preview.changeRevision),{code:"TURN_CHANGES_CHANGED"});
  const gone=await run("review");
  f.state.undoAvailable=false;
  await assert.rejects(run("undo",gone.preview.changeRevision),{code:"TURN_CHANGES_CHANGED"});
  assert.equal((await run("review")).preview.undoAvailable,false);
});

test("stale desktop comparison previews cannot prepare a copy or invoke an external program",async t=>{
  const f=attachRoute(fixture());
  const dir=await mkdtemp(join(tmpdir(),"desktop-comparison-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  f.state.logicalSession.activeBinding.boundCwd=dir;
  f.state.undoAvailable=true;
  f.lifecycle.safeTurnFileChanges=()=>[{path:"review.txt"}];
  f.lifecycle.turnDiffFor=()=>"recorded";
  f.lifecycle.prepareExternalDiff=()=>assert.fail("stale diff prepared");
  f.lifecycle.launchDiffTool=()=>assert.fail("stale diff launched");
  const run=options=>f.lifecycle.manageTurnChanges(f.reference,"turn:test","review",{inline:true,authorize(){},...options});
  await writeFile(join(dir,"review.txt"),"review");
  const {preview}=await run({});
  const comparison={localComparison:{tool:"vscode",fileIndex:0},expectedChangeRevision:preview.changeRevision};
  await assert.rejects(run({...comparison,authorize(){throw Error("revoked");}}),/revoked/);
  await writeFile(join(dir,"review.txt"),"a later unrelated edit");
  await assert.rejects(run(comparison),{code:"TURN_CHANGES_CHANGED"});
});
