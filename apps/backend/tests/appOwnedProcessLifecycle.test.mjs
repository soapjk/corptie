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
  const detachedLauncher = await source("scripts/launch-development-detached.py");

  assert.doesNotMatch(contents, /launchctl\s+submit/u);
  assert.doesNotMatch(contents, /launchctl\s+(?:bootstrap|kickstart)/u);
  assert.doesNotMatch(contents, /\btmux\b/u);
  assert.doesNotMatch(contents, /<key>(?:RunAtLoad|KeepAlive)<\/key>/u);
  assert.doesNotMatch(contents, /\bnohup\b/u);
  assert.doesNotMatch(contents, /\bopen -n -F/u);
  assert.match(contents, /launch-development-detached\.py/u);
  assert.match(contents, /pwd -P/u);
  assert.match(contents, /CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER=/u);
  assert.match(contents, /CORPTIE_DEVELOPMENT_BACKEND_LOG=/u);
  assert.match(detachedLauncher, /os\.setsid\(\)/u);
  assert.match(detachedLauncher, /os\.execve\(executable, \[executable\], os\.environ\)/u);
  assert.doesNotMatch(detachedLauncher, /while|for\s+/u);
});

test("development launcher clones the shared read-only preview per Worktree", async () => {
  const restart = await source("scripts/restart-macos-development.sh");
  const foreground = await source("scripts/run-macos-development.sh");

  for (const contents of [restart, foreground]) {
    assert.match(contents, /SHARED_PREVIEW_ROOT=.*shared-preview-data/u);
    assert.match(contents, /-f "\$\{SHARED_PREVIEW_ROOT\}\/\.preview-only"/u);
    assert.match(contents, /clone-development-preview-data\.mjs" clone "\$\{SHARED_PREVIEW_ROOT\}" "\$\{WORKTREE_RUNTIME_ROOT\}\/preview-data"/u);
    assert.match(contents, /clone-development-preview-data\.mjs" verify "\$\{WORKTREE_RUNTIME_ROOT\}\/preview-data"/u);
    assert.match(contents, /CORPTIE_DEVELOPMENT_PREVIEW_SESSION_ID=/u);
  }
  assert.match(restart, /CORPTIE_DATA_ROOT="\$\{DEVELOPMENT_DATA_ROOT\}"/u);
  assert.match(foreground, /export CORPTIE_DATA_ROOT="\$\{WORKTREE_RUNTIME_ROOT\}\/preview-data"/u);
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
