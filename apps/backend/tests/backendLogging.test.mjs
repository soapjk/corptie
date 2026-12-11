import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, stat, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureBackendLogging, logSettings, suspendBackendLogging } from "../src/utils/backendLogging.mjs";

test("backend logging uses the configured directory and rotates bounded files", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-logging-"));
  configureBackendLogging(directory, { maxBytes: 100, backupCount: 2 });

  console.log("a".repeat(70));
  console.log("b".repeat(70));
  console.error("stderr-entry");
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(logSettings().directory, directory);
  assert.match(await readFile(join(directory, "backend.out.log.1"), "utf8"), /^a+/);
  assert.match(await readFile(join(directory, "backend.out.log"), "utf8"), /^b+/);
  assert.match(await readFile(join(directory, "backend.err.log"), "utf8"), /stderr-entry/);
  assert.ok((await stat(join(directory, "backend.out.log"))).size <= 100);
});

test("losing the directory during rotation keeps console and subsequent suspension usable", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-log-rotation-"));
  const moved = directory + "-moved";
  configureBackendLogging(directory, { maxBytes: 8 });
  await rename(directory, moved);
  try {
    console.warn("trigger rotation");
    console.warn("subsequent warning");
    await suspendBackendLogging();
  } finally {
    await rm(moved, { recursive: true, force: true });
  }
});
