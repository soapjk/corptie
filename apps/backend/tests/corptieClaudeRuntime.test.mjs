import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ensureCorptieClaudeRuntime } from "../src/runtime/corptieClaudeRuntime.mjs";

test("Claude runtime shares Agent memory without installing a Provider-native plugin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-claude-runtime-"));
  const bundledMemoryPath = join(directory, "source", "global-instructions.md");
  const sourceCredentialsPath = join(directory, "native-claude", ".credentials.json");
  await mkdir(join(directory, "source"), { recursive: true });
  await mkdir(join(directory, "native-claude"), { recursive: true });
  await writeFile(bundledMemoryPath, "# Shared memory\n\nEnvironment: {{CORPTIE_ENVIRONMENT}}\n", "utf8");
  await writeFile(sourceCredentialsPath, "{\"token\":\"test\"}\n", "utf8");

  try {
    const runtime = await ensureCorptieClaudeRuntime({
      homeDir: directory,
      environmentName: "development",
      bundledMemoryPath,
      sourceCredentialsPath
    });

    // Skills reach Claude through the Corptie gateway, so the retired plugin
    // mirror must not be recreated on startup.
    await assert.rejects(readFile(join(runtime.runtimeRoot, "corptie-plugin", "skills", "corptie-collaboration", "SKILL.md")), { code: "ENOENT" });
    assert.equal(runtime.memoryAvailable, true);
    assert.equal(runtime.credentialsCopied, false);
    await assert.rejects(readFile(runtime.credentialsPath), { code: "ENOENT" });
    assert.equal((await lstat(runtime.claudeMemoryPath)).isSymbolicLink(), true);
    assert.equal(await realpath(runtime.claudeMemoryPath), await realpath(runtime.sharedMemoryPath));
    assert.match(await readFile(runtime.claudeMemoryPath, "utf8"), /Environment: development/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Claude shares native gateway settings without importing native hooks or permissions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-claude-gateway-"));
  try {
    const bundled = join(directory, "bundled.md");
    const sourceSettingsPath = join(directory, "settings.json");
    await writeFile(bundled, "# Runtime {{CORPTIE_ENVIRONMENT}}\n");
    const native = { env: { ANTHROPIC_BASE_URL: "https://gateway.invalid", ANTHROPIC_MODEL: "gateway-model" },
      apiKeyHelper: "local-key-helper", model: "gateway-model", hooks: { Stop: [] }, permissions: { allow: ["Bash(*)"] } };
    await writeFile(sourceSettingsPath, JSON.stringify(native));
    const options = { homeDir: directory, environmentName: "development", sourceSettingsPath,
      bundledMemoryPath: bundled };
    const runtime = await ensureCorptieClaudeRuntime(options);
    const settings = JSON.parse(await readFile(runtime.settingsPath, "utf8"));
    assert.deepEqual(settings, { env: native.env, model: native.model, apiKeyHelper: native.apiKeyHelper });
    assert.equal((await lstat(runtime.settingsPath)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(sourceSettingsPath, "utf8")), native);
    settings.permissions = { deny: ["Bash(rm *)"] };
    await writeFile(runtime.settingsPath, JSON.stringify(settings));
    await writeFile(sourceSettingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://new.invalid" } }));
    await ensureCorptieClaudeRuntime(options);
    assert.deepEqual(JSON.parse(await readFile(runtime.settingsPath, "utf8")), {
      env: { ANTHROPIC_BASE_URL: "https://new.invalid" }, permissions: settings.permissions
    });
    assert.equal((await ensureCorptieClaudeRuntime(options)).connectionSettingsChanged, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("explicit gateway selection survives runtime preparation and OAuth selection removes gateway overrides", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-managed-connection-"));
  try {
    const bundled = join(directory, "bundled.md"), source = join(directory, "native-settings.json");
    await writeFile(bundled, "# Fixture {{CORPTIE_ENVIRONMENT}}");
    await writeFile(source, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://native.invalid" } }));
    const options = { homeDir: directory, environmentName: "development", sourceSettingsPath: source,
      bundledMemoryPath: bundled };
    const runtime = await ensureCorptieClaudeRuntime(options);
    const marker = join(runtime.configDir, ".corptie-source-managed");
    const owned = { env: { ANTHROPIC_BASE_URL: "https://chosen.invalid", ANTHROPIC_AUTH_TOKEN: "fixture-token", CORPTIE_KEEP: "yes" },
      model: "chosen-model", permissions: { deny: ["Bash(rm *)"] } };
    await writeFile(runtime.settingsPath, JSON.stringify(owned));
    await writeFile(marker, "connection");
    await ensureCorptieClaudeRuntime(options);
    assert.deepEqual(JSON.parse(await readFile(runtime.settingsPath, "utf8")), owned);
    await writeFile(marker, "");
    await ensureCorptieClaudeRuntime(options);
    assert.deepEqual(JSON.parse(await readFile(runtime.settingsPath, "utf8")), {
      env: { CORPTIE_KEEP: "yes" }, permissions: owned.permissions });
    assert.deepEqual(JSON.parse(await readFile(source, "utf8")), { env: { ANTHROPIC_BASE_URL: "https://native.invalid" } });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
