import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

async function source(relativePath) {
  return readFile(`${repositoryRoot}/${relativePath}`, "utf8");
}

test("production backend launch agents are registered without daemon semantics", async () => {
  for (const relativePath of [
    "scripts/package-macos-installer.sh",
    "scripts/install-backend-production-launch-agent.sh",
  ]) {
    const contents = await source(relativePath);
    assert.match(contents, /<key>RunAtLoad<\/key>\s*\n\s*<false\/>/u, relativePath);
    assert.match(contents, /<key>KeepAlive<\/key>\s*\n\s*<false\/>/u, relativePath);
    assert.doesNotMatch(contents, /<key>KeepAlive<\/key>\s*\n\s*<true\/>/u, relativePath);
  }

  const standaloneInstaller = await source("scripts/install-backend-production-launch-agent.sh");
  assert.doesNotMatch(standaloneInstaller, /launchctl\s+kickstart/u);
  assert.match(standaloneInstaller, /CorptieMac will start it when the App opens/u);
});

test("production packaging uses SwiftPM's reported output directory", async () => {
  const contents = await source("scripts/package-macos-installer.sh");

  assert.match(contents, /swift build[\s\S]*--show-bin-path/u);
  assert.match(contents, /BUILD_BIN="\$\{BUILD_BIN_DIR\}\/CorptieMac"/u);
  assert.match(contents, /RESOURCE_BUNDLE="\$\{BUILD_BIN_DIR\}\/CorptieMac_CorptieMac\.bundle"/u);
  assert.doesNotMatch(contents, /\.build\/arm64-apple-macosx/u);
});

test("development launcher starts one detached App without a process guardian", async () => {
  const contents = await source("scripts/restart-macos-development.sh");
  const launcher = await source("scripts/macos-development-runtime.sh");

  assert.doesNotMatch(contents, /launchctl\s+submit/u);
  assert.doesNotMatch(contents, /launchctl\s+(?:bootstrap|kickstart)/u);
  assert.doesNotMatch(contents, /\btmux\b/u);
  assert.doesNotMatch(contents, /<key>(?:RunAtLoad|KeepAlive)<\/key>/u);
  assert.doesNotMatch(contents, /\bnohup\b/u);
  assert.doesNotMatch(contents, /\bopen -n -F/u);
  assert.match(contents, /corptie_launch_development_app "\$\{APP_BIN\}"/u);
  assert.match(contents, /pwd -P/u);
  assert.match(contents, /CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER=/u);
  assert.match(contents, /CORPTIE_DEVELOPMENT_BACKEND_LOG=/u);
  assert.match(launcher, /options=\(-n\)/u);
  assert.match(launcher, /export CORPTIE_DEVELOPMENT_APP_LOG=/u);
  assert.doesNotMatch(launcher, /--stdout|--stderr/u);
  assert.match(launcher, /\/usr\/bin\/open "\$\{options\[@\]\}" "\$\{app\}"/u);
  assert.doesNotMatch(launcher, /\/usr\/bin\/open .* -(?:b|F)\b/u);
  assert.doesNotMatch(contents, /osascript|exec "\$\{APP_BIN\}"/u);
});

test("development entry points share a signed app, owned backend and per-worktree preview", async () => {
  const restart = await source("scripts/restart-macos-development.sh");
  const foreground = await source("scripts/run-macos-development.sh");
  const dev = await source("scripts/run-development.sh");
  const backend = await source("scripts/start-backend-development.sh");

  assert.match(dev, /exec scripts\/run-macos-development\.sh/u);
  assert.doesNotMatch(dev, /start-backend-development|backend_is_ready/u);
  assert.match(foreground, /restart-macos-development\.sh" --reuse-build/u);
  assert.match(restart, /APP_BIN="\$\(corptie_package_development_app/u);
  assert.match(restart, /SHARED_PREVIEW_ROOT=.*shared-preview-data/u);
  assert.match(restart, /-f "\$\{SHARED_PREVIEW_ROOT\}\/\.preview-only"/u);
  assert.match(restart, /clone-development-preview-data\.mjs" clone "\$\{SHARED_PREVIEW_ROOT\}" "\$\{WORKTREE_RUNTIME_ROOT\}\/preview-data"/u);
  assert.match(restart, /clone-development-preview-data\.mjs" verify "\$\{WORKTREE_RUNTIME_ROOT\}\/preview-data"/u);
  assert.match(restart, /CORPTIE_DEVELOPMENT_PREVIEW_SESSION_ID=/u);
  assert.match(restart, /CORPTIE_DATA_ROOT="\$\{DEVELOPMENT_DATA_ROOT\}"/u);
  assert.match(restart, /CORPTIE_DATA_ROOT_SELECTION_PATH="\$\{WORKTREE_RUNTIME_ROOT\}\/data-root.json"/u);
  assert.match(backend, /corptie_use_development_node\s+exec "\$\{DEVELOPMENT_NODE\}" src\/server\.mjs/u);
  const { scripts } = JSON.parse(await source("apps/backend/package.json"));
  assert.equal(scripts.dev, "../../scripts/start-backend-development.sh");
});

test("macOS App starts without a modal welcome prompt and owns its backend", async () => {
  const contents = (await Promise.all([
    source("apps/macos/Sources/CopetsMac/CopetsMacApp.swift"),
    source("apps/macos/Sources/CopetsMac/Application/AppDelegate.swift"),
    source("apps/macos/Sources/CopetsMac/Application/BackendSupervisor.swift")
  ])).join("\n");

  assert.match(contents, /applicationDidFinishLaunching[\s\S]*ensureBackendStarted\(\)/u);
  assert.doesNotMatch(contents, /showWelcomePromptIfNeeded|corptie\.hasAcknowledgedWelcomeSetup/u);
  assert.doesNotMatch(contents, /Welcome to Corptie|Get Started/u);
  assert.match(contents, /startDevelopmentBackend[\s\S]*process\.executableURL = configuration\.launcherURL/u);
  assert.match(contents, /stopDevelopmentBackend[\s\S]*process\.terminate\(\)[\s\S]*process\.waitUntilExit\(\)/u);
  assert.match(contents, /ensureProductionBackendStarted[\s\S]*\["kickstart"/u);
  assert.match(contents, /applicationShouldTerminate[\s\S]*stopProductionBackend\(\)/u);
});
