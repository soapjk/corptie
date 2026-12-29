import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { desktopRuntime, findOfficialComputerUseApp } from "../src/runtime/system/desktop.mjs";
import { computerUseEnginePreset, prepareBuiltinComputerUse,
  builtinComputerUseConfig } from "../src/application/computerUseEngine.mjs";
import { isBuiltinComputerUseConfig, isComputerUseMcpConfig } from "../src/application/computerUseGatewayPolicy.mjs";
import { prepareComputerUseBridge } from "../src/application/computerUseBridge.mjs";

const missing = () => { throw Object.assign(Error("missing"), { code: "ENOENT" }); };
const directory = { isDirectory: () => true };
const forbidden = () => { throw Error("unexpected engine fallback"); };

test("only an absent official app selects the independent engine", async () => {
  let independent = 0;
  const result = await computerUseEnginePreset({ platform: "darwin", dataDir: "/data",
    findOfficial: async () => ({ installed: false }), officialPreset: forbidden,
    independentPreset: async () => { independent++; return { runtime: { status: "dependencies_available" }, config: {} }; } });
  assert.equal(independent, 1);
  assert.equal(result.runtime.engine, "independent");
  assert.equal(result.runtime.officialAppInstalled, false);
});

test("installed but broken, uninitialized or unapproved official runtimes never downgrade", async () => {
  for (const status of ["missing_native_service", "missing_runtime", "invalid_signature", "missing_bridge", "needs_os_permissions"]) {
    const result = await computerUseEnginePreset({ platform: "darwin", dataDir: "/data",
      findOfficial: async () => ({ installed: true, appPath: "/Applications/Codex.app" }),
      officialPreset: async ({ discover }) => ({ runtime: await discover(), config: null }),
      discover: async options => { assert.equal(options.appPath, "/Applications/Codex.app"); return { status }; },
      independentPreset: forbidden });
    assert.equal(result.config, null);
    assert.equal(result.runtime.engine, "official");
    assert.equal(result.runtime.status, status);
  }
});

test("ambiguous discovery and unsupported platforms do not launch a fallback", async () => {
  const result = await computerUseEnginePreset({ platform: "darwin", findOfficial: async () => { throw Error("denied"); },
    officialPreset: forbidden, independentPreset: forbidden });
  assert.equal(result.runtime.status, "discovery_failed");
  assert.equal(result.config, null);
  const linux = await computerUseEnginePreset({ platform: "linux", findOfficial: forbidden,
    officialPreset: forbidden, independentPreset: forbidden });
  assert.equal(linux.runtime.status, "unsupported_platform");
  const windows = await computerUseEnginePreset({ platform: "win32", findOfficial: forbidden,
    desktop: { ...desktopRuntime("win32"), preset: async () => ({ config: null,
      runtime: { errorCode: "COMPUTER_USE_APP_MISSING", message: "Windows" } }) },
    officialPreset: forbidden, independentPreset: forbidden, discover: forbidden });
  assert.equal(windows.config, null);
  assert.equal(windows.runtime.errorCode, "COMPUTER_USE_APP_MISSING");
  assert.match(windows.runtime.message, /Windows/);
});

test("discovery prefers the compatible Codex bundle when classic ChatGPT also exists", async () => {
  const paths = new Set(["/Applications/ChatGPT.app", "/Applications/Codex.app",
    "/Applications/Codex.app/Contents/Resources/cua_node"]);
  const result = await findOfficialComputerUseApp({ home: "/user", fs: { stat: async path => paths.has(path) ? directory : missing() }, search: forbidden });
  assert.equal(result.appPath, "/Applications/Codex.app");
});

test("renamed official bundles remain official and filesystem denial is not absence", async () => {
  const result = await findOfficialComputerUseApp({ home: "/user",
    fs: { stat: async path => path === "/External/Project Desktop.app" ? directory : missing() },
    search: async () => ["relative.app", "/External/Project Desktop.app"] });
  assert.equal(result.appPath, "/External/Project Desktop.app");
  await assert.rejects(findOfficialComputerUseApp({ fs: { stat: async () => {
    throw Object.assign(Error("denied"), { code: "EACCES" }); } }, search: forbidden }), { code: "EACCES" });
});

test("builtin configuration keeps the shared desktop lifecycle and refuses unavailable official engines", async () => {
  const config = builtinComputerUseConfig("/data");
  assert.equal(isBuiltinComputerUseConfig(config), true);
  assert.equal(isComputerUseMcpConfig({ ...config, type: "http" }), false);
  await assert.rejects(prepareBuiltinComputerUse(config, { preset: async () => ({
    runtime: { engine: "official", errorCode: "COMPUTER_USE_NATIVE_SERVICE_MISSING", message: "not ready" }, config: null
  }), prepareOfficial: forbidden }), { code: "COMPUTER_USE_NATIVE_SERVICE_MISSING" });
});

test("official preparation uses the selected bundle and the Session working directory", async () => {
  const config = { ...builtinComputerUseConfig("/data"), cwd: "/data/session" };
  let actual;
  await prepareBuiltinComputerUse(config, {
    preset: async () => ({ runtime: { engine: "official", appPath: "/Applications/Codex.app" }, config: { command: "/official/node" } }),
    prepareOfficial: async (selected, options) => { actual = { selected, options }; return selected; }
  });
  assert.equal(actual.selected.cwd, "/data/session");
  assert.equal(actual.options.runtime.appPath, "/Applications/Codex.app");
});

test("independent preparation has private state without an official account or API key", async t => {
  const root = await mkdtemp(join(tmpdir(), "independent-prepare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await prepareBuiltinComputerUse({ ...builtinComputerUseConfig(root), cwd: join(root, "session") }, {
    preset: async () => ({ runtime: { engine: "independent" }, config: {
      command: "/corptie/node", args: ["/corptie/desktop.mjs"], env: { CORPTIE_COMPUTER_USE_HELPER_PATH: "/corptie/helper" }
    } })
  });
  assert.ok(result.stateRoot.startsWith(join(root, "session", "instance-")));
  for (const key of ["CODEX_HOME", "OPENAI_API_KEY", "NODE_OPTIONS"]) assert.equal(Object.hasOwn(result.env, key), false);
});

for (const [app, executable] of [
  ["ChatGPT.app", "codex-cli/CodexCLI.app/Contents/MacOS/codex"],
  ["Codex.app", "codex"]
]) test(`official broker and native service use the same bundled CLI in ${app}`, async t => {
  const root = await mkdtemp(join(tmpdir(), "official-selected-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appPath = join(root, "Application Folder", app);
  const host = join(appPath, "Contents/Resources", executable);
  await mkdir(dirname(host), { recursive: true });
  await writeFile(host, "signed binary fixture");
  const result = await prepareComputerUseBridge({ cwd: root }, {
    runtime: { status: "dependencies_available", paths: { appPath, nodeModuleDirs: "/signed/modules",
      nodePath: "/signed/node", nodeReplPath: "/signed/repl", serviceAppPath: "/signed/service.app" } },
    buildEnvironment: ({ env }) => ({ ...env, CODEX_CLI_PATH: "/unrelated/codex",
      NODE_REPL_TRUSTED_SERVICES: '{"sky":"@oai/sky/service"}' })
  });
  const config = JSON.parse(await readFile(join(result.stateRoot, "config.json"), "utf8"));
  assert.equal(config.codexPath, host);
  const native = JSON.parse(await readFile(config.cuaReplConfigPath, "utf8")).mcpServers.cua_repl;
  assert.equal(native.env.CODEX_CLI_PATH, host);
  assert.equal(native.env.SKY_CUA_SERVICE_PATH, "/signed/service.app");
  assert.equal(native.env.CODEX_HOME, undefined);
  assert.equal(result.env.CODEX_CLI_PATH, undefined);
});
