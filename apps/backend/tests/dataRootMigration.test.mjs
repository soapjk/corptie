import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArtifactService } from "../src/application/artifactService.mjs";
import { DataRootMigrationCoordinator } from "../src/runtime/dataRootMigrationCoordinator.mjs";
import { defaultCorptieDataRoot, resolveDataRootLayout } from "../src/runtime/dataRootLayout.mjs";
import { BackendRuntimeMaintenance } from "../src/application/backendRuntimeMaintenance.mjs";
import { windowsDataRoot } from "../src/runtime/windowsDataRoot.mjs";
import { selectedWorkspaceLayout } from "../src/runtime/windowsWorkspaceControl.mjs";
import { checkWindowsDataLinks } from "../src/runtime/dataRootDatabaseOperations.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture(options = {}) {
  const temp = await mkdtemp(join(os.tmpdir(), "corptie-data-root-"));
  const directory = options.windows ? await realpath(temp) : temp;
  const sourceRoot = join(directory, options.windows ? "backend" : "source");
  const selectorPath = join(options.windows ? sourceRoot : join(directory, "bootstrap"), "data-root.json");
  const store = new CorptieStore({
    dataRoot: sourceRoot,
    rootSelectionPath: selectorPath,
    manageProcessEnvironment: false
  });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:migration", name: "Migration", role: "independentContributor" });
  const project = store.createProject({
    id: "project:migration", name: "Migration"
  });
  store.upsertSession({
    id: "session:migration", title: "Migration", provider: "codex-app-server",
    status: "idle", sessionKind: "projectChat", projectId: project.id
  });
  const artifacts = new ArtifactService({ store });
  await artifacts.initialize();
  const artifact = await artifacts.create(
    { kind: "local_user", actorId: "local", projectId: project.id },
    { title: "Evidence", content: "content whose sha256 must survive migration" }
  );
  await Promise.all([
    writeFile(join(store.layout.logsDirectory, "backend.out.log"), "preserved log\n"),
    writeFile(join(store.layout.runtimeDirectory, "codex.json"), "{\"ready\":true}\n"),
    writeFile(join(store.layout.runtimeDirectory, "claude.json"), "{\"ready\":true}\n"),
    writeFile(join(store.layout.runtimeDirectory, "openclacky.json"), "{\"ready\":true}\n"),
    writeFile(join(store.layout.stateDirectory, "skill-cache.json"), "{\"ready\":true}\n")
  ]);
  const coordinator = new DataRootMigrationCoordinator({
    store,
    environment: "production",
    selectionPath: selectorPath,
    inspectBlockers: options.inspectBlockers,
    quiesce: options.quiesce,
    resume: options.resume
  });
  await coordinator.initialize();
  return { directory, sourceRoot, selectorPath, store, artifacts, artifact, coordinator };
}

test("default root and Development layout remain isolated", () => {
  assert.equal(defaultCorptieDataRoot({ homeDir: "/Users/example" }), "/Users/example/.corptie");
  const production = resolveDataRootLayout("/Users/example/.corptie", "production");
  const development = resolveDataRootLayout("/Users/example/.corptie", "development");
  assert.equal(production.databasePath, "/Users/example/.corptie/database/corptie.sqlite");
  assert.equal(development.databasePath, "/Users/example/.corptie/development/database/corptie.sqlite");
});

for (const failureStage of ["quiesce", "closeClaimWriter", "closeArtifactIndex"]) {
  test(`a partial pause failure at ${failureStage} resumes the original root and its database port`, async () => {
    let paused = false, resumes = 0;
    const injected = () => { throw Object.assign(new Error("pause fault"), { code: "DATA_ROOT_PAUSE_FAULT" }); };
    const f = await fixture({
      quiesce: async () => { paused = true; if (failureStage === "quiesce") injected(); },
      resume: async () => { paused = false; resumes++; }
    });
    const original = f.store[failureStage];
    if (failureStage !== "quiesce") f.store[failureStage] = injected;
    try {
      await assert.rejects(f.coordinator.migrate(join(f.directory, "target")), { code: "DATA_ROOT_PAUSE_FAULT" });
      assert.equal(paused, false);
      assert.equal(resumes, 1);
      assert.equal(f.store.migrationInProgress, false);
      assert.equal(f.store.db.writeBlocked, false);
      assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
    } finally {
      if (failureStage !== "quiesce") f.store[failureStage] = original;
      await f.store.close(); await rm(f.directory, { recursive: true, force: true });
    }
  });
}

test("a failed old-root resume keeps admission closed until restart", async () => {
  const f = await fixture({
    quiesce: async () => { throw new Error("partial pause"); },
    resume: async () => { throw new Error("database worker unavailable"); }
  });
  try {
    await assert.rejects(f.coordinator.migrate(join(f.directory, "target")), { code: "DATA_ROOT_RESUME_FAILED" });
    assert.equal(f.coordinator.status().restartRequired, true);
    assert.equal(f.coordinator.isMaintaining(), true);
    assert.equal(f.store.migrationInProgress, true);
    assert.equal(f.store.db.writeBlocked, true);
    assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
    await assert.rejects(f.coordinator.migrate(join(f.directory, "another")), { code: "DATA_ROOT_MIGRATION_IN_PROGRESS" });
    const nextBoot = new DataRootMigrationCoordinator({store:f.store, selectionPath:f.selectorPath});
    assert.equal((await nextBoot.initialize()).restartRequired, false);
    assert.equal(nextBoot.status().phase, "failed");
  } finally {
    f.store.setWritesBlocked(false);
    f.store.migrationInProgress = false;
    await f.store.close(); await rm(f.directory, { recursive: true, force: true });
  }
});

test("migration verifies a full copy, commits only the selector, and requires restart", async () => {
  let quiesced = 0;
  const f = await fixture({ quiesce: async () => { quiesced += 1; } });
  const targetRoot = join(f.directory, "target");
  try {
    const operation = await f.coordinator.migrate(targetRoot);
    assert.equal(operation.phase, "restartRequired");
    assert.equal(operation.restartRequired, true);
    assert.equal(operation.receipt.databaseIntegrity, "ok");
    assert.equal(operation.receipt.artifactCount, 1);
    assert.equal(quiesced, 1);
    assert.equal(f.store.settings().dataRoot, f.sourceRoot, "old process must never hot-rebind");
    assert.equal(f.store.db.writeBlocked, true);
    const selection = JSON.parse(await readFile(f.selectorPath, "utf8"));
    assert.equal(selection.dataRoot, targetRoot);
    assert.equal(selection.operationId, operation.operationId);
    for (const name of ["codex.json", "claude.json", "openclacky.json"]) {
      await access(join(targetRoot, "runtimes", name));
    }
    await access(join(targetRoot, "state", "skill-cache.json"));
    await access(join(f.sourceRoot, "database", "corptie.sqlite"));

    f.store.db.setWriteBlocked(false);
    await f.store.close();
    const restarted = new CorptieStore({
      rootSelectionPath: f.selectorPath,
      manageProcessEnvironment: false
    });
    await restarted.initialize();
    const recovered = new DataRootMigrationCoordinator({ store: restarted, selectionPath: f.selectorPath });
    const status = await recovered.initialize();
    assert.equal(restarted.settings().dataRoot, targetRoot);
    assert.equal(status.phase, "completed");
    assert.equal(status.operationId, operation.operationId);
    assert.equal(restarted.getProject("project:migration").name, "Migration");
    await restarted.close();
  } finally {
    f.store.db?.setWriteBlocked(false);
    await f.store.close().catch(() => {});
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("preflight blockers and occupied targets preserve the original authority", async () => {
  const f = await fixture({ inspectBlockers: () => [{ kind: "active_session_turns", count: 1 }] });
  try {
    await assert.rejects(() => f.coordinator.migrate(join(f.directory, "target")), {
      code: "DATA_ROOT_MIGRATION_BUSY"
    });
    assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
    assert.equal(f.store.db.writeBlocked, false);

    const occupied = join(f.directory, "occupied");
    await mkdir(occupied);
    await writeFile(join(occupied, "owned.txt"), "preserve");
    const cleanCoordinator = new DataRootMigrationCoordinator({ store: f.store, selectionPath: f.selectorPath });
    await cleanCoordinator.initialize();
    await assert.rejects(() => cleanCoordinator.migrate(occupied), { code: "DATA_ROOT_TARGET_NOT_EMPTY" });
    assert.equal(await readFile(join(occupied, "owned.txt"), "utf8"), "preserve");
    assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("source Artifact corruption fails preflight with a stable recoverable error before copying", async () => {
  let quiesced = 0;
  const f = await fixture({ quiesce: async () => { quiesced += 1; } });
  const targetRoot = join(f.directory, "target");
  try {
    const version = f.store.selectOne(
      "SELECT artifact_id, version, storage_key FROM artifact_versions WHERE artifact_id = ?",
      [f.artifact.artifactId]
    );
    await rm(join(f.store.layout.artifactsDirectory, version.storage_key));

    await assert.rejects(() => f.coordinator.migrate(targetRoot), (error) => {
      assert.equal(error.code, "DATA_ROOT_ARTIFACT_MISSING");
      assert.equal(error.message, "Artifact content referenced by the active database is missing.");
      assert.deepEqual(error.details, {
        artifactId: version.artifact_id,
        version: version.version,
        storageKey: version.storage_key
      });
      assert.doesNotMatch(error.message, /ENOENT|\/Volumes|\/Users/);
      return true;
    });

    assert.equal(f.coordinator.status().phase, "failed");
    assert.equal(f.coordinator.status().error.code, "DATA_ROOT_ARTIFACT_MISSING");
    assert.equal(quiesced, 0, "source integrity must be checked before persistent writers stop");
    assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
    await assert.rejects(() => access(targetRoot), { code: "ENOENT" });
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("interrupted pre-commit operations recover as failed without activating the target", async () => {
  const f = await fixture();
  try {
    const operationPath = `${f.selectorPath}.migration-operation.json`;
    await writeFile(operationPath, JSON.stringify({
      schemaVersion: 1,
      operationId: "data_root_migration:interrupted",
      generation: 7,
      phase: "copying",
      sourceDataRoot: f.sourceRoot,
      targetDataRoot: join(f.directory, "target"),
      history: []
    }));
    const recovered = new DataRootMigrationCoordinator({ store: f.store, selectionPath: f.selectorPath });
    const status = await recovered.initialize();
    assert.equal(status.phase, "failed");
    assert.equal(status.error.code, "DATA_ROOT_MIGRATION_INTERRUPTED");
    assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("every pre-commit crash phase preserves one active root and recovery is idempotent", async () => {
  const phases = ["preflight", "quiescing", "checkpointing", "copying", "verifying", "switching"];
  for (const phase of phases) {
    const f = await fixture();
    try {
      const operationPath = `${f.selectorPath}.migration-operation.json`;
      await writeFile(operationPath, JSON.stringify({
        schemaVersion: 1,
        operationId: `data_root_migration:crash:${phase}`,
        generation: 2,
        phase,
        sourceDataRoot: f.sourceRoot,
        targetDataRoot: join(f.directory, "target"),
        history: [{ phase, at: "2026-08-28T00:00:00.000Z" }]
      }));
      const first = new DataRootMigrationCoordinator({ store: f.store, selectionPath: f.selectorPath });
      assert.equal((await first.initialize()).phase, "failed", phase);
      const second = new DataRootMigrationCoordinator({ store: f.store, selectionPath: f.selectorPath });
      const repeated = await second.initialize();
      assert.equal(repeated.phase, "failed", phase);
      assert.equal(repeated.history.length, 2, `recovery must not repeat ${phase}`);
      assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
    } finally {
      await f.store.close();
      await rm(f.directory, { recursive: true, force: true });
    }
  }
});

test("restart handoff phases recover to completed exactly once after selector commit", async () => {
  for (const phase of ["restartRequired", "reconnecting"]) {
    const f = await fixture();
    try {
      const operationId = `data_root_migration:handoff:${phase}`;
      const targetRoot = join(f.directory, "target");
      await writeFile(f.selectorPath, JSON.stringify({
        dataRoot: targetRoot, generation: 3, operationId
      }));
      await writeFile(`${f.selectorPath}.migration-operation.json`, JSON.stringify({
        schemaVersion: 1,
        operationId,
        generation: 3,
        phase,
        sourceDataRoot: f.sourceRoot,
        targetDataRoot: targetRoot,
        history: [{ phase, at: "2026-08-28T00:00:00.000Z" }]
      }));
      const first = new DataRootMigrationCoordinator({ store: f.store, selectionPath: f.selectorPath });
      const completed = await first.initialize();
      assert.equal(completed.phase, "completed");
      const second = new DataRootMigrationCoordinator({ store: f.store, selectionPath: f.selectorPath });
      assert.equal((await second.initialize()).history.length, 2);
    } finally {
      await f.store.close();
      await rm(f.directory, { recursive: true, force: true });
    }
  }
});

test("a post-quiesce failure resumes old-root services without changing authority", async () => {
  const f = await fixture();
  let resumed = 0;
  try {
    const coordinator = new DataRootMigrationCoordinator({
      store: f.store,
      selectionPath: f.selectorPath,
      quiesce: async () => {},
      resume: async () => { resumed += 1; },
      migrateRoot: async () => {
        const error = new Error("injected copy failure");
        error.code = "DATA_ROOT_COPY_FAILED";
        throw error;
      }
    });
    await coordinator.initialize();
    await assert.rejects(() => coordinator.migrate(join(f.directory, "target")), {
      code: "DATA_ROOT_COPY_FAILED"
    });
    assert.equal(resumed, 1);
    assert.equal(f.store.migrationInProgress, false);
    assert.equal(f.store.db.writeBlocked, false);
    assert.equal(JSON.parse(await readFile(f.selectorPath, "utf8")).dataRoot, f.sourceRoot);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Store refuses direct hot rebinding and rejects unknown path fields", async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.store.updateSettings({ dataRoot: join(f.directory, "target") }), {
      code: "DATA_ROOT_MIGRATION_COORDINATOR_REQUIRED"
    });
    await assert.rejects(() => f.store.updateSettings({ logDir: "/tmp/logs" }), {
      code: "DEPRECATED_SETTINGS_PATH_FIELD"
    });
    await assert.rejects(() => f.store.updateSettings({ mysteryPath: "/tmp/value" }), {
      code: "UNKNOWN_SETTINGS_FIELD"
    });
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Windows migration binds one native choice, closes admission and resumes at the committed selector after a journal failure", async t => {
  const maintenance = new BackendRuntimeMaintenance();
  let busy = false, connectDuringInspection = false;
  const workspace = { busy: true };
  const cloudPeers = new Set();
  let bridge;
  const f = await fixture({windows:true, quiesce:async()=>{
    assert.equal(bridge.status().moving, true);
    assert.equal(bridge.status().phase, "quiescing");
    assert.throws(()=>maintenance.assertCanExecute(), {code:"BACKEND_MAINTENANCE"});
    await assert.rejects(bridge.command({action:"preview",path:f.directory}), {code:"DATA_ROOT_MIGRATION_IN_PROGRESS"});
  }});
  t.after(async()=>{
    f.store.setWritesBlocked(false);
    f.store.migrationInProgress = false;
    await f.store.close();
    await rm(f.directory,{recursive:true,force:true});
  });
  f.coordinator.requiresNativeSelection = true;
  await assert.rejects(f.coordinator.migrate(join(f.directory,"forged")),{code:"DATA_ROOT_LOCAL_REQUIRED"});
  bridge = windowsDataRoot({coordinator:f.coordinator,maintenance,workspace,cloudPeers,
    inspect:async()=>{
      if (connectDuringInspection) cloudPeers.add("phone");
      return busy ? [{kind:"running",count:1}] : [];
    }});
  assert.equal((await selectedWorkspaceLayout(f.directory)).dataRoot, f.sourceRoot);
  assert.equal((await bridge.command({action:"status"})).phase,"idle");
  await assert.rejects(bridge.command({action:"preview",path:f.sourceRoot}),{code:"DATA_ROOT_NESTED"});
  const preview = ()=>bridge.command({action:"preview",path:f.directory});
  const move = token=>bridge.command({action:"move",token,confirmed:true});
  const first = await preview();
  await mkdir(first.container,{mode:0o700});
  const second = await preview();
  await assert.rejects(move(first.token),{code:"TARGET_CHANGED"});
  await assert.rejects(bridge.command({action:"move",token:second.token}),{code:"TARGET_CHANGED"});
  await assert.rejects(move(second.token),{code:"DATA_ROOT_MIGRATION_BUSY"});
  workspace.busy = false;
  await assert.rejects(move(second.token),{code:"TARGET_CHANGED"});
  cloudPeers.add("phone");
  await assert.rejects(move((await preview()).token),{code:"DATA_ROOT_MIGRATION_BUSY"});
  cloudPeers.clear();
  connectDuringInspection = true;
  await assert.rejects(move((await preview()).token),{code:"DATA_ROOT_MIGRATION_BUSY"});
  assert.equal(maintenance.active,false);
  connectDuringInspection = false;
  cloudPeers.clear();
  busy = true;
  await assert.rejects(move((await preview()).token),{code:"DATA_ROOT_MIGRATION_BUSY"});
  assert.equal(maintenance.active,false);
  busy = false;
  const transition = f.coordinator.transition.bind(f.coordinator);
  f.coordinator.transition = async(phase,patch)=>{
    if(phase==="restartRequired")throw Object.assign(new Error("journal full"),{code:"ENOSPC"});
    return transition(phase,patch);
  };
  const receipt = await move((await preview()).token);
  assert.equal(receipt.phase,"restartRequired");
  assert.equal(receipt.restartRequired,true);
  assert.equal(receipt.target,first.target);
  assert.equal(f.store.db.writeBlocked,true);
  assert.equal(maintenance.active,true);
  assert.equal(bridge.status().moving,false);
  await assert.rejects(move(first.token),{code:"DATA_ROOT_MIGRATION_IN_PROGRESS"});
  assert.equal((await selectedWorkspaceLayout(f.directory)).dataRoot, first.target);
  assert.equal((await readFile(f.store.layout.databasePath)).length > 0,true);
  const restarted = new DataRootMigrationCoordinator({store:f.store,selectionPath:f.selectorPath});
  assert.equal((await restarted.initialize()).phase,"completed");
  assert.equal(restarted.status().operationId, receipt.operationId);
  await rename(first.target,first.target+"-offline");
  await assert.rejects(selectedWorkspaceLayout(f.directory), {code:"ENOENT"});
  await mkdir(first.target);
  await assert.rejects(selectedWorkspaceLayout(f.directory), {code:"DATA_ROOT_TARGET_CHANGED"});
  await rename(f.selectorPath,f.selectorPath+".lost");
  await assert.rejects(selectedWorkspaceLayout(f.directory), {code:"DATA_ROOT_SELECTION_MISSING"});
});

test("Windows preflight checks registered paths on the current schema and isolates similarly named directories", async t => {
  const f = await fixture();
  t.after(async()=>{await f.store.close();await rm(f.directory,{recursive:true,force:true});});
  const root = "C:/用户/Corptie";
  const schema = {prepare:sql=>({iterate:()=>f.store.selectAll(sql)})};
  checkWindowsDataLinks(schema,root);
  const sample = path=>({prepare:()=>({iterate:()=>[{path}]})});
  checkWindowsDataLinks(sample(root+"-other/skill"),root);
  checkWindowsDataLinks(sample("D:/用户/Corptie"),root);
  assert.throws(()=>checkWindowsDataLinks(sample("c:/用户/CORPTIE/worktrees/one"),root),
    {code:"DATA_ROOT_ATTACHED_PATHS"});
});

test("failure writing the initial migration journal keeps the current Windows root writable", async t => {
  const f=await fixture({windows:true});
  t.after(async()=>{await f.store.close();await rm(f.directory,{recursive:true,force:true});});
  const transition=f.coordinator.transition.bind(f.coordinator);
  f.coordinator.transition=async(phase,patch)=>{
    if(phase==="preflight")throw Error("disk full");
    return transition(phase,patch);
  };
  await assert.rejects(f.coordinator.migrate(join(f.directory,"other")),{code:"DATA_ROOT_MIGRATION_FAILED"});
  assert.equal(f.coordinator.isMaintaining(),false);
  assert.equal(f.store.db.writeBlocked,false);
  assert.equal((await selectedWorkspaceLayout(f.directory)).dataRoot,f.sourceRoot);
});
