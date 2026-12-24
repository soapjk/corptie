// Use the real backend, Store workers and scheduler. Delegate just the Git and
// Provider startup boundary to the parent fixture's isolated receipt writer.
import { ProjectSessionStartApplicationService } from "../../src/application/projectSessionStartApplicationService.mjs";
import { AgentProviderRegistry } from "../../src/agent-provider/agentProviderRegistry.mjs";
import { randomUUID } from "node:crypto";

if (!process.send || process.env.CORPTIE_ENV !== "development" || !process.env.CORPTIE_DATA_ROOT_SELECTION_PATH) {
  throw new Error("Isolated development backend required");
}
ProjectSessionStartApplicationService.prototype.start = function (command) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const receive = response => {
      if (response.id !== id) return;
      process.off("message", receive);
      if (response.error) reject(new Error(response.error));
      else resolve(response.proof);
    };
    process.on("message", receive);
    process.send({ id, command });
  });
};
AgentProviderRegistry.prototype.invoke = async function () {
  throw Object.assign(new Error("Offline fixture"), { code: "TEST_PROVIDER_OFFLINE" });
};
await import("../../src/server.mjs");
