import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, stat, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureBackendLogging, logSettings, suspendBackendLogging, guardStandardStreams, Worker, recordFatalError } from "../src/utils/backendLogging.mjs";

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

test("worker diagnostics stay in rotating logs and a full inherited descriptor is nonfatal", async () => {
  const {EventEmitter, once} = await import("node:events");
  const stream = new EventEmitter();
  guardStandardStreams([stream]);
  stream.emit("error", Object.assign(new Error("disk full"), {code:"ENOSPC"}));
  const directory = await mkdtemp(join(os.tmpdir(),"corptie-worker-log-"));
  try {
    configureBackendLogging(directory);
    recordFatalError(Object.assign(new Error("x".repeat(20000)), {code:"FAKE"}), "test");
    const crash = await readFile(join(directory,"last-backend-crash.log"),"utf8");
    assert.equal(JSON.parse(crash).code,"FAKE");
    assert.ok(crash.length < 17000);
    const worker = new Worker('console.warn("[sqlite-slow] worker")', { eval: true });
    assert.deepEqual(await once(worker,"exit"), [0]);
    await suspendBackendLogging();
    assert.match(await readFile(join(directory,"backend.err.log"),"utf8"), /sqlite-slow/);
  } finally { await rm(directory,{recursive:true,force:true}); }
});
