import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("remote Feishu reconciliation stays outside the backend readiness path", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  const listenIndex = source.indexOf('server.listen(port, "127.0.0.1"');
  const scheduleIndex = source.indexOf("scheduleBackendStartupMaintenance({", listenIndex);
  const startup = await readFile(new URL("../src/application/backendStartupMaintenance.mjs", import.meta.url), "utf8");

  assert.notEqual(listenIndex, -1, "production server must declare its loopback listener");
  assert.notEqual(scheduleIndex, -1, "Feishu gateway must still initialize after startup");
  assert.equal(
    source.slice(0, listenIndex).includes("await feishuGateway.initialize()"),
    false,
    "remote Feishu initialization must never block server.listen"
  );
  assert.match(startup, /trackStartupMaintenance\(yieldTurn\(\)\.then\(\(\) => \{[\s\S]*feishuGateway\.initialize\(\)/);
  assert.ok(scheduleIndex > listenIndex, "Feishu initialization must be scheduled after the listener opens");
});

test("Provider initialization and recovery stay outside the backend readiness path", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  const startupIndex = source.indexOf("await dataLocation.resolveDataPath()");
  const listenIndex = source.indexOf('server.listen(port, "127.0.0.1"');
  const readinessPath = source.slice(listenIndex, source.indexOf("function startBackendRuntime()", listenIndex));
  const providerOperations = [
    "await ensureCorptieCodexRuntime",
    "await ensureCorptieClaudeRuntime",
    "await ensureCorptieOpenClackyRuntime",
    "openClackyManager.start()",
    "codexResetForecastMonitor.start()",
    "await resumeSessionRecoveryAttemptsAtStartup()",
    "await deleteHistoricalUnusableTaskSessionsAtStartup()",
    "await sessionProviderSwitchCoordinator.completeProviderSwitch",
    "await runtime.manager.recoverWorkspaceTransition",
    "await reconcileMovedWorkspaceRoutes",
    "tickAgentWorkQueue().catch",
    "scheduledSessionTaskService.start()"
  ];

  assert.notEqual(startupIndex, -1, "production startup must initialize the Store");
  assert.notEqual(listenIndex, -1, "production server must declare its loopback listener");
  for (const operation of providerOperations) {
    assert.equal(
      readinessPath.includes(operation),
      false,
      `${operation} must not delay core Backend readiness`
    );
  }

  const maintenanceIndex = source.indexOf("scheduleBackendStartupMaintenance({", listenIndex);
  assert.ok(maintenanceIndex > listenIndex, "Provider maintenance must be scheduled after the listener boundary");
  assert.match(source, /const \{ runProviderStartupMaintenance \} = createProviderStartupMaintenance\(/);
  const maintenance = await readFile(new URL("../src/agent-provider/bootstrap/providerStartupMaintenance.mjs", import.meta.url), "utf8");
  const startup = await readFile(new URL("../src/application/backendStartupMaintenance.mjs", import.meta.url), "utf8");
  assert.match(startup, /trackStartupMaintenance\(runProviderStartupMaintenance/);
  for (const operation of [
    "ensureCorptieCodexRuntime",
    "ensureCorptieClaudeRuntime",
    "ensureCorptieOpenClackyRuntime",
    "resumeSessionRecoveryAttemptsAtStartup",
    "recoverPendingWorkspaceTransitions",
    "reconcileMovedWorkspaceRoutes",
  ]) {
    assert.ok(maintenance.includes(operation), `${operation} must remain scheduled as background maintenance`);
  }
  assert.doesNotMatch(maintenance, /toolBootstrapBindingPreflight/);
  assert.doesNotMatch(
    source,
    /repairBrokenTaskSessionsAtStartup|selfRepairTaskSession/,
    "startup and message delivery must never replace a Session binding implicitly"
  );
  const activity = await readFile(new URL("../src/application/backendRuntimeActivity.mjs", import.meta.url), "utf8");
  assert.match(source, /runtimeActivity\.trackMaintenance\(promise\)/);
  assert.doesNotMatch(
    activity,
    /promise\.finally\(/,
    "startup task tracking must not create an unhandled rejected finally Promise"
  );
  assert.doesNotMatch(source, /createProviderStartupPreflights/);
  assert.doesNotMatch(maintenance, /emptyCodexBindingPreflight|startup-empty-binding-recovery|listEmptyActiveProviderBindings/,
    "startup must not scan or recreate unprompted threads");
  // A retired Tool Domain id is rewritten in the stored intent at startup. It is
  // never translated on the read path: the persisted materialization row is
  // unioned back into the desired set on every Turn, so a read-time alias would
  // keep every rename alive in the catalog forever.
  const recovery = await readFile(new URL("../src/store/startupExecutionRepair.mjs", import.meta.url), "utf8");
  assert.match(
    recovery,
    /repairRetiredToolDomainIds\(\{/,
    "startup must rewrite retired Tool Domain ids before any Turn is dispatched"
  );
  for (const module of ["toolDiscoveryContracts", "toolHostMaterializationCoordinator", "sessionToolBindingProjection"]) {
    const moduleSource = await readFile(new URL(`../src/application/${module}.mjs`, import.meta.url), "utf8");
    assert.doesNotMatch(
      moduleSource,
      /"work-chat"|"work-item-acceptance"/,
      `${module} must not carry a legacy Tool Domain alias`
    );
  }
});

test("SQLite migration cannot block the fixed-cost transport event loop", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  const listenIndex = source.indexOf('server.listen(port, "127.0.0.1"');
  const ownershipIndex = source.indexOf("await BackendDataRootOwnership.acquire(", listenIndex);
  const migrationIndex = source.indexOf("await migrateStoreOffMainThread(", listenIndex);
  const mainStoreOpenIndex = source.indexOf(
    "await domainStore.initialize({ dbPath: dataLocation.dbPath",
    migrationIndex
  );
  const readyIndex = source.indexOf("backendStoreReady = true", mainStoreOpenIndex);

  assert.ok(listenIndex >= 0);
  assert.ok(ownershipIndex > listenIndex, "Data Root ownership resolves after the fixed-cost listener opens");
  assert.ok(migrationIndex > ownershipIndex, "only the owning Backend may migrate or open the production Store");
  assert.ok(migrationIndex > listenIndex, "the loopback listener must open before schema migration");
  assert.ok(mainStoreOpenIndex > migrationIndex, "the main Store must open only after the Worker releases SQLite");
  assert.ok(readyIndex > mainStoreOpenIndex, "Store-backed APIs must remain gated until the main connection opens");
  assert.match(source.slice(migrationIndex, mainStoreOpenIndex), /dbPath: dataLocation\.dbPath/);
});

test("memory extraction starts only after the main Store connection is ready", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  const mainStoreOpenIndex = source.indexOf(
    "await domainStore.initialize({ dbPath: dataLocation.dbPath"
  );
  const schedulerStartIndex = source.indexOf("memoryExtractionScheduler.start()", mainStoreOpenIndex);
  const readyIndex = source.indexOf("backendStoreReady = true", mainStoreOpenIndex);
  const runtimeStartIndex = source.indexOf("startBackendRuntime();", readyIndex);

  assert.ok(mainStoreOpenIndex >= 0, "the main Store connection must be opened during startup");
  assert.ok(schedulerStartIndex > mainStoreOpenIndex,
    "the memory scheduler must not query SQLite before the main Store connection opens");
  assert.equal(source.match(/memoryExtractionScheduler\.start\(\)/g)?.length, 1,
    "the memory scheduler must have one runtime-owned startup call");
  assert.ok(runtimeStartIndex > readyIndex,
    "the runtime containing the memory scheduler must start only after Store readiness");
  assert.equal(source.slice(0, mainStoreOpenIndex).includes("memoryExtractionScheduler.start()"), false);
});

test("full-database query planner optimization is absent from application startup", async () => {
  const [serverSource, workerSource] = await Promise.all([
    readFile(new URL("../src/server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/store/storeMigrationWorker.mjs", import.meta.url), "utf8")
  ]);

  assert.equal(
    serverSource.includes("optimizeStoreOffMainThread"),
    false,
    "opening the App must not launch a competing query-planner writer"
  );
  assert.equal(
    workerSource.includes("PRAGMA optimize=0x10002"),
    false,
    "explicit optimization must not force an all-table scan"
  );
});

test("startup settles durable nonterminal work before runtime queue draining", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  const listenIndex = source.indexOf('server.listen(port, "127.0.0.1"');
  const scheduleIndex = source.indexOf("scheduleBackendStartupMaintenance({", listenIndex);
  const startup = await readFile(new URL("../src/application/backendStartupMaintenance.mjs", import.meta.url), "utf8");
  const reconcileIndex = source.indexOf("const reconciled = await reconcileStartupQueue(", listenIndex);
  const readyIndex = source.indexOf("backendStoreReady = true", reconcileIndex);
  const runtimeStartIndex = source.indexOf("startBackendRuntime();", readyIndex);
  const providerMaintenanceIndex = startup.indexOf("trackStartupMaintenance(runProviderStartupMaintenance");
  const firstQueueTickIndex = source.indexOf("runtimeActivity.startQueueTimer();", reconcileIndex);
  const queueSource = await readFile(new URL("../src/runtime/runtimeAgentWorkQueue.mjs", import.meta.url), "utf8");
  const tickDefinitionIndex = queueSource.indexOf("async function tickAgentWorkQueue(");
  assert.ok(tickDefinitionIndex >= 0);
  assert.match(source, /createRuntimeAgentWorkQueue\(\{/);
  const tickDefinition = queueSource.slice(tickDefinitionIndex);

  assert.ok(scheduleIndex > listenIndex && reconcileIndex >= 0, "restart reconciliation must not delay the listener");
  assert.ok(readyIndex > reconcileIndex && runtimeStartIndex > readyIndex,
    "recovery must commit before message admission and runtime queue draining");
  assert.ok(providerMaintenanceIndex >= 0 && firstQueueTickIndex > reconcileIndex && firstQueueTickIndex < readyIndex);
  // The guarded block gained a startup-stage line, so the window has to cover
  // it; the invariant is unchanged: the reconcile runs inside
  // `if (!developmentPreview)` and never in preview.
  assert.match(source.slice(reconcileIndex - 140, reconcileIndex), /if \(!developmentPreview\)[\s\S]*$/,
    "preview must never run the recovery writer");
  assert.match(source.slice(reconcileIndex, runtimeStartIndex), /catch \(error\)[\s\S]*BackendStartupRecoveryFailed[\s\S]*if \(startupExecutionRecovered\)/,
    "a failed recovery must keep admission closed");
  assert.match(startup, /await recoverStartupExecutionOffMainThread\(/);
  assert.doesNotMatch(startup, /store\.runInTransaction|coordinationTurns\.recover/);
  assert.match(tickDefinition, /queuedBySession\.keys\(\).*watchedSessions/);
  assert.equal(
    tickDefinition.includes("listSessionIdsWithUnsettledAgentWork"),
    false,
    "durable unsettled rows must not reconstruct the process-local queue"
  );
  assert.equal(
    source.slice(listenIndex).includes("collaborationCore.recoverInterruptedDeliveries()"),
    false,
    "startup must not revive interrupted collaboration deliveries"
  );
});

test("Session collection reads are bounded and publish an explicit continuation contract", async () => {
  const [server, store, sessionReads, collection, router] = await Promise.all([
    readFile(new URL("../src/server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/store/corptieStore.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/store/repositories/sessionReadRepository.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/application/sessionCollectionHttpApi.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/application/backendHttpRouter.mjs", import.meta.url), "utf8")
  ]);
  assert.match(server, /routeBackendHttpRequest\(/);
  assert.match(router, /if \(handleSessionCollectionHttpRequest\(/);
  const sessionsRoute = collection.slice(
    collection.indexOf('if (request.method === "GET" && url.pathname === "/sessions")'),
    collection.indexOf('if (request.method === "POST" && url.pathname === "/sessions")')
  );
  const projection = await readFile(new URL("../src/store/clientControlPlaneDatabase.mjs", import.meta.url), "utf8");
  const snapshot = projection.slice(
    projection.indexOf("function controlPlaneSnapshot()"),
    projection.indexOf("function presentControlPlaneSession(")
  );
  const readiness = await readFile(new URL("../src/application/backendStoreReadiness.mjs", import.meta.url), "utf8");
  assert.match(server, /initializeBackendStoreReadiness\(/);
  assert.match(readiness, /snapshot: readControlPlaneSnapshotEnvelope, changes: readControlPlaneChanges, revision: stateRevision/);

  assert.match(sessionsRoute, /limit/);
  assert.match(sessionsRoute, /nextCursor/);
  assert.match(sessionsRoute, /hasMore/);
  assert.match(sessionsRoute, /sessionId/);
  assert.match(store, /listSessionPage\(options = \{\}\)/);
  assert.match(store, /return this\.sessionReadRepository\.listSessionPage\(options\)/);
  const page = sessionReads.slice(
    sessionReads.indexOf("  listSessionPage("),
    sessionReads.indexOf("\n  getSession(")
  );
  assert.match(page, /LIMIT \?/);
  assert.match(page, /limit \+ 1/);
  assert.match(snapshot, /listLatestSessionMessageTimes\(residentSessionIds\)/);
  assert.match(snapshot, /listSessionMessageCursors\(residentSessionIds\)/);
  assert.match(snapshot, /listSessionTimelineRevisions\(residentSessionIds\)/);
});

test("startup migrations run in place without creating full database backups", async () => {
  const store = await readFile(new URL("../src/store/corptieStore.mjs", import.meta.url), "utf8");
  const initialize = store.slice(
    store.indexOf("async initialize(options = {})"),
    store.indexOf("\n  reconcileInterruptedSessionExecutionAtStartup(")
  );

  assert.match(initialize, /performMigrations !== false\)[\s\S]*this\.migrate\([^)]*\)/);
  assert.doesNotMatch(initialize, /backup\(/);
  assert.doesNotMatch(initialize, /MigrationBackup/);
  assert.doesNotMatch(store, /pre-task-domain-v1\.backup/);
  assert.doesNotMatch(store, /pre-sqlite-performance-v1\.backup/);
  assert.doesNotMatch(store, /pre-canonical-unread-v2\.backup/);
});

test("coordination is installed before admission without an HTTP snapshot or client connection", async () => {
  const [server, http] = await Promise.all([
    readFile(new URL("../src/server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/application/stateSyncHttpApi.mjs", import.meta.url), "utf8")
  ]);
  assert.doesNotMatch(server + http, /firstScreenMaintenance|onSnapshotReady/);
  const recovery = server.indexOf("await recoverCoordinationAtStartup();");
  const install = server.indexOf("await startCoordinationEffects();", recovery);
  const success = server.indexOf("startupExecutionRecovered = true;", recovery);
  const ready = server.indexOf("backendStoreReady = true;");
  assert.ok(recovery > 0 && install > recovery && success > install && ready > success);
  const setup = server.slice(server.indexOf("function startCoordinationEffects()"), server.indexOf("async function drainCoordinationEffects()"));
  assert.match(setup, /if \(developmentPreview \|\| coordinationEffects\) return coordinationStart;/);
  assert.match(setup, /await handleCommittedProviderTerminalLifecycle\.recover\(\);[\s\S]*await dispatcher\.start\(\);[\s\S]*handleCommittedProviderTerminalLifecycle\.start\(\)/);
  assert.match(server.slice(install, success), /scheduledSessionTaskService\.start\(\);[\s\S]*runtimeActivity\.startQueueTimer\(\)/);
  const runtime = server.slice(server.indexOf("function startBackendRuntime()"), server.indexOf("const { runProviderStartupMaintenance }"));
  assert.match(runtime, /if \(developmentPreview\) \{[^}]*return;[^}]*\}/);
  for (const operation of [
    "runtimeFollowups.start()", "replayPendingProductEvents()", "restoreTurnExecutionProbes()",
    "historyFollowups.start()", "startKnowledgeEffects()", "memoryExtractionScheduler.start()",
    "taskSummaryService.start()", "worktreeAutoFollowService.start()", "scheduleBackendStartupMaintenance({"
  ]) assert.ok(runtime.includes(operation), operation);
  assert.match(server, /resumeDomainEffects: async \(\) => \{ await resumeKnowledgeEffects\(\); await startCoordinationEffects\(\); \}/);
});

test("slow Provider history uses a separate serial queue from runtime events", async () => {
  const server = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  assert.match(server, /runtimeFollowups\.run\(\(\) => service\?\.onRuntimeEvent\(type, runtimePayload\)\)/);
  assert.match(server, /historyFollowups\.run\(async \(\) => \{\s*const \{ items \} = await agentProviderRegistry\.invoke/);
});

test("heavy receipt pruning stays off domain writers and the startup path", async () => {
  const [workerSource, migrationWorkerSource, serverSource] = await Promise.all([
    readFile(new URL("../src/store/storeDomainWorker.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/store/storeMigrationWorker.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/server.mjs", import.meta.url), "utf8")
  ]);

  // Synchronous pruning would occupy a domain writer during startup.
  assert.doesNotMatch(workerSource, /pruneStoreWriteReceipts\s*\(/,
    "receipt pruning must never execute inside a domain writer");
  // The detached migration/repair Worker owns an independent connection and runs
  // only after readiness, so its long DELETE cannot contend with the handshake.
  assert.match(migrationWorkerSource, /pruneStoreWriteReceipts\(store\)/,
    "the detached repair Worker must own receipt pruning after readiness");
  const repairBranch = migrationWorkerSource.slice(
    migrationWorkerSource.indexOf('workerData.operation === "repair"'),
    migrationWorkerSource.indexOf("} else {", migrationWorkerSource.indexOf('workerData.operation === "repair"'))
  );
  const pruneIndex = repairBranch.indexOf("pruneStoreWriteReceipts");
  const repairIndex = repairBranch.indexOf("repairDuplicateCoordinationSummaries(store)");
  assert.ok(pruneIndex >= 0 && repairIndex > pruneIndex,
    "pruning must complete before the repair Worker reports success");

  // The detached cleanup must be launched only after storeReady is published.
  const storeReadyIndex = serverSource.indexOf("backendStoreReady = true");
  const repairLaunchIndex = serverSource.indexOf("repairCoordinationSummariesOffMainThread(", storeReadyIndex);
  assert.ok(storeReadyIndex >= 0 && repairLaunchIndex > storeReadyIndex,
    "detached repair/pruning must start only after storeReady, never on the startup path");
  assert.equal(
    serverSource.slice(0, storeReadyIndex).includes("repairCoordinationSummariesOffMainThread("),
    false,
    "post-startup cleanup must not be launched before readiness"
  );
});

test("unhandled rejections cannot kill the backend during slow startup writes", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  const guardIndex = source.indexOf('process.on("unhandledRejection"');
  const firstAwait = source.indexOf("await dataLocation.resolveDataPath()");

  assert.notEqual(guardIndex, -1, "backend must install an unhandledRejection guard");
  assert.notEqual(firstAwait, -1, "backend startup fixture changed");
  assert.ok(guardIndex < firstAwait, "the guard must be registered before the first top-level await");
  assert.match(
    source.slice(guardIndex),
    /process\.on\("unhandledRejection", reason => \{\s*logError\("backend\.unhandledRejection", reason\);\s*\}\);/,
    "the guard must log through the shared error diagnostics, not swallow silently"
  );
});
