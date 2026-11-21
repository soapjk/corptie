import { join, resolve } from "node:path";
import { runCodexStateOperation } from "./codexStateWorkerRunner.mjs";

export async function repairRelocatedCodexRolloutPaths(codexHome, options = {}) {
  if (typeof codexHome !== "string" || !codexHome.trim()) throw new TypeError("Codex runtime home is required.");
  const runtimeHome = resolve(codexHome.trim());
  const statePath = resolve(options.statePath ?? join(runtimeHome, "state_5.sqlite"));
  return runCodexStateOperation({operation:"repairRelocatedRollouts",runtimeHome,statePath});
}
