import { logError } from "../../utils/errorDiagnostics.mjs";
import { ensureCorptieCodexRuntime as prepareCodexRuntime } from "../../runtime/corptieCodexRuntime.mjs";
import { ensureCorptieClaudeRuntime as prepareClaudeRuntime } from "../../runtime/corptieClaudeRuntime.mjs";
import { ensureCorptieOpenClackyRuntime as prepareOpenClackyRuntime } from "../../runtime/corptieOpenClackyRuntime.mjs";

// Provider-specific startup composition. Creating this runner performs no I/O;
// the host schedules it only after the listener and Store are ready.
export function createProviderStartupMaintenance({
  projectSessionStartupCoordinator, recoverSandboxTurns = async () => {}, projectToolsetInitializer,
  environmentName, bundledAgentMemoryPath, collaborationMcpServerPath,
  codexRuntime, openClackyManager,
  toolBootstrapBindingPreflight, setProviderRuntimeReadiness,
  codexResetForecastMonitor,
  resumeSessionRecoveryAttemptsAtStartup, deleteHistoricalUnusableTaskSessionsAtStartup,
  resumeSessionPreparationsAtStartup = async () => {},
  recoverPendingWorkspaceTransitions, reconcileMovedWorkspaceRoutes, sessionRuntimeReleaseService,
  ensureCorptieCodexRuntime = prepareCodexRuntime,
  ensureCorptieClaudeRuntime = prepareClaudeRuntime,
  ensureCorptieOpenClackyRuntime = prepareOpenClackyRuntime,
}) {
  async function runProviderStartupMaintenance(worktreeSource) {
    const recoveredInterruptedTaskStarts = await projectSessionStartupCoordinator.recoverInterruptedStarts();
    if (recoveredInterruptedTaskStarts > 0) {
      console.warn(`[task-start-recovery] ${JSON.stringify({ recoveredInterruptedTaskStarts })}`);
    }
    await recoverSandboxTurns();
    const recoveredProjectToolsets = await runContainedStartupOperation(
      "project-toolset-recovery",
      () => projectToolsetInitializer.recoverAll()
    );
    if (recoveredProjectToolsets?.length > 0) {
      console.warn(`[project-toolset-recovery] ${JSON.stringify({ recoveredOperations: recoveredProjectToolsets.length })}`);
    }
    await Promise.all([
      runContainedStartupOperation("codex-runtime", async () => {
        const runtime = await ensureCorptieCodexRuntime({
          environmentName,
          bundledMemoryPath: bundledAgentMemoryPath,
          collaborationMcpServerPath
        });
        await codexRuntime.initialize();
        console.log(`[agent-memory] ready shared=${runtime.sharedMemoryPath}`);
        if (runtime.rolloutPathRepair.repairedCount > 0) {
          console.warn(`[codex-runtime] repaired migrated rollout paths count=${runtime.rolloutPathRepair.repairedCount} backups=${runtime.rolloutPathRepair.backups.length}`);
        }
        console.log(`[codex-runtime] ready home=${runtime.codexHome} auth=${runtime.authAvailable ? "available" : "missing"} agents=${runtime.agentsAvailable ? "ready" : "missing"} mcp=${runtime.mcpAvailable ? "ready" : "missing"} skills=gateway`);
        setProviderRuntimeReadiness("codex-app-server", { state: "ready" });
        return runtime;
      }, "codex-app-server"),
      runContainedStartupOperation("claude-runtime", async () => {
        const runtime = await ensureCorptieClaudeRuntime({
          environmentName,
          bundledMemoryPath: bundledAgentMemoryPath
        });
        console.log(`[claude-runtime] ready home=${runtime.configDir} auth=${runtime.credentialsAvailable ? "available" : "missing"} memory=${runtime.memoryAvailable ? "ready" : "missing"} mcp=ready skills=gateway`);
        setProviderRuntimeReadiness("claude-sdk", { state: "ready" });
        return runtime;
      }, "claude-sdk"),
      runContainedStartupOperation("openclacky-runtime", async () => {
        await ensureCorptieOpenClackyRuntime({ environmentName });
        openClackyManager.start();
        setProviderRuntimeReadiness("openclacky", { state: "ready" });
      }, "openclacky")
    ]);
    const operations = [
      runContainedStartupOperation("tool-bootstrap-preflight", async () => {
        const toolBootstrapSummary = await toolBootstrapBindingPreflight.run();
        if (toolBootstrapSummary?.scanned > 0) {
          console.info(`[tool-bootstrap-preflight] ${JSON.stringify(toolBootstrapSummary)}`);
        }
      }),
      runContainedStartupOperation("codex-reset-monitor", async () => {
        codexResetForecastMonitor.start();
      }),
      runContainedStartupOperation("session-recovery", resumeSessionRecoveryAttemptsAtStartup),
      runContainedStartupOperation("session-preparation", resumeSessionPreparationsAtStartup),
      runContainedStartupOperation("replaced-session-cleanup", async () => {
        const deleted = await deleteHistoricalUnusableTaskSessionsAtStartup();
        if (deleted > 0) {
          console.warn(`[task-self-repair] startup deleted ${deleted} replaced unusable Session(s)`);
        }
      }),
      runContainedStartupOperation("workspace-transition-recovery", recoverPendingWorkspaceTransitions),
      runContainedStartupOperation("workspace-route-reconciliation", async () => reconcileMovedWorkspaceRoutes(
        typeof worktreeSource === "function" ? await worktreeSource() : worktreeSource,
        { verifyProviderIdle: true }
      ))
    ];
    await Promise.all(operations);
    // Historical runtime cleanup uses the same Provider transport as active
    // binding verification. Start it only after active Sessions are ready, and
    // let the release service enforce a small concurrency window.
    await runContainedStartupOperation("archived-session-runtime-release", async () => {
      const scheduled = sessionRuntimeReleaseService.reconcileArchivedSessions();
      if (scheduled > 0) console.info(`[session-runtime-release] scheduled archived=${scheduled}`);
    });
  }

  async function runContainedStartupOperation(name, operation, providerId = null) {
    try {
      return await operation();
    } catch (error) {
      logError("startup-maintenance.operation", error, { operation: name, providerId, stage: "initialize" });
      if (providerId) {
        setProviderRuntimeReadiness(providerId, {
          state: "not_ready",
          reasonCode: "PROVIDER_INITIALIZATION_FAILED",
          message: error?.message ?? "Provider initialization failed.",
          retryable: true
        });
      }
      console.warn(`[startup-maintenance] operation=${name} failed code=${error?.code ?? "unknown"} error=${error?.message ?? error}`);
      return undefined;
    }
  }
  return { runProviderStartupMaintenance };
}
