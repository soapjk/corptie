import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CodexProviderRuntime } from "../../src/agent-provider/bootstrap/codexProviderRuntime.mjs";

// Production ACP adapter and Codex CLI with a synthetic model endpoint.
// The executable wrapper confines all CLI descendants to loopback.
export async function codexAcpLoopback(root, home, port, model) {
  const wrapper = join(root, "fixture-codex");
  await writeFile(wrapper, `#!/bin/sh
exec /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:*"))' "$CORPTIE_PROBE_BINARY" "$@"
`, { mode: 0o700 });
  return new CodexProviderRuntime({ command: wrapper, env: {
    PATH: process.env.PATH, HOME: home, TMPDIR: root, CODEX_HOME: home, MODEL_PROVIDER: "loopback",
    CORPTIE_PROBE_BINARY: process.env.CORPTIE_PROBE_CODEX ?? "codex",
    CODEX_CONFIG: JSON.stringify({ model, model_provider: "loopback", model_providers: {
      loopback: { name: "Loopback", base_url: `http://127.0.0.1:${port}/v1`, wire_api: "responses", requires_openai_auth: false }
    } })
  } });
}
