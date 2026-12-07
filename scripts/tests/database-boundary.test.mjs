import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { auditDatabaseBoundary, scanDependencies } from "../check-database-boundary.mjs";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../check-database-boundary.mjs", import.meta.url));

async function fixture(t, files, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "corptie-db-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text);
  }
  const manifest = { version: 1, sourceRoots: ["src"], excludedRoots: [], mainEntrypoints: ["src/main.mjs"],
    databaseModules: ["src/nativeDatabase.mjs", "src/corptieStore.mjs"], workerEntrypoints: [], ...options };
  return { root, manifest };
}

test("direct node:sqlite access fails on an application entrypoint", async t => {
  const input = await fixture(t, { "src/main.mjs": `import { DatabaseSync } from "node:sqlite";` });
  const result = await auditDatabaseBoundary(input);
  assert.equal(result.passed, false);
  assert.ok(result.issues.some(issue => issue.code === "MAIN_THREAD_DATABASE_DEPENDENCY" && issue.target === "node:sqlite"));
});

test("indirect Store imports and reexports retain the complete main-thread dependency chain", async t => {
  const input = await fixture(t, {
    "src/main.mjs": `import { service } from './service.mjs';`,
    "src/service.mjs": `export { service } from './bridge.mjs';`,
    "src/bridge.mjs": `import { CorptieStore } from './corptieStore.mjs'; export const service = 1;`,
    "src/corptieStore.mjs": `import './nativeDatabase.mjs'; export class CorptieStore {}`,
    "src/nativeDatabase.mjs": `import {DatabaseSync} from 'node:sqlite';`
  });
  const result = await auditDatabaseBoundary(input);
  const edge = result.issues.find(issue => issue.file === "src/bridge.mjs" && issue.target === "src/corptieStore.mjs");
  assert.deepEqual(edge.chain, ["src/main.mjs", "src/service.mjs", "src/bridge.mjs"]);
});

test("a Worker-looking filename is not a database-thread exemption", async t => {
  const input = await fixture(t, {
    "src/main.mjs": `import './fakeDatabaseWorker.mjs';`,
    "src/fakeDatabaseWorker.mjs": `import {DatabaseSync} from 'node:sqlite';`
  });
  assert.equal((await auditDatabaseBoundary(input)).passed, false);
});

test("an explicitly declared real Worker can own SQLite while its launcher stays database-free", async t => {
  const input = await fixture(t, {
    "src/main.mjs": `import { Worker } from 'node:worker_threads'; new Worker(new URL('./database.mjs', import.meta.url));`,
    "src/database.mjs": `import { parentPort } from 'node:worker_threads'; import {DatabaseSync} from 'node:sqlite';`
  }, { workerEntrypoints: [{ path: "src/database.mjs", launchers: ["src/main.mjs"] }] });
  assert.deepEqual((await auditDatabaseBoundary(input)).issues, []);
});

test("declaring a module as a Worker cannot bless an ordinary synchronous import", async t => {
  const input = await fixture(t, {
    "src/main.mjs": `import './database.mjs';`,
    "src/database.mjs": `import { parentPort } from 'node:worker_threads'; import {DatabaseSync} from 'node:sqlite';`
  }, { workerEntrypoints: [{ path: "src/database.mjs", launchers: ["src/main.mjs"] }] });
  const result = await auditDatabaseBoundary(input);
  assert.ok(result.issues.some(issue => issue.code === "UNVERIFIED_WORKER_ENTRY"));
  assert.ok(result.issues.some(issue => issue.code === "MAIN_THREAD_DATABASE_DEPENDENCY"));
});

test("computed module loads and overridable Worker targets remain explicit review failures", async t => {
  const input = await fixture(t, {
    "src/main.mjs": `import {Worker} from 'node:worker_threads'; await import(process.env.DRIVER); new Worker(options.workerURL);`
  });
  const result = await auditDatabaseBoundary(input);
  assert.ok(result.issues.some(issue => issue.code === "COMPUTED_MODULE_LOAD_REQUIRES_REVIEW"));
  assert.ok(result.issues.some(issue => issue.code === "COMPUTED_WORKER_TARGET_REQUIRES_REVIEW"));
});

test("literal dynamic import and aliased createRequire cannot bypass the audit", async t => {
  const input = await fixture(t, {
    "src/main.mjs": `await import('./driver.mjs');`,
    "src/driver.mjs": `import {createRequire} from 'node:module'; const load = createRequire(import.meta.url); load('node:sqlite');`
  });
  const result = await auditDatabaseBoundary(input);
  assert.ok(result.issues.some(issue => issue.file === "src/driver.mjs" && issue.target === "node:sqlite"));
});

test("comments and string contents do not become fake dependency edges", () => {
  const result = scanDependencies(`
    // import {DatabaseSync} from 'node:sqlite';
    /* require('node:sqlite') */
    const text = "import('node:sqlite')";
    const pattern = /require\\('node:sqlite'\\)/;
    export const value = 'ordinary text';
  `);
  assert.deepEqual(result.imports, []);
  assert.deepEqual(result.unresolved, []);
});

test("the default production gate fails while --report remains a read-only inventory", async t => {
  const { root, manifest } = await fixture(t, { "src/main.mjs": `import 'node:sqlite';` });
  const path = join(root, "manifest.json");
  await writeFile(path, JSON.stringify(manifest));
  await assert.rejects(run(process.execPath, [script, "--root", root, "--manifest", path]),
    error => error.code === 1 && error.stdout.includes("MAIN_THREAD_DATABASE_DEPENDENCY"));
  const { stdout } = await run(process.execPath, [script, "--root", root, "--manifest", path, "--report", "--json"]);
  assert.equal(JSON.parse(stdout).passed, false);
});

test("reviewed computed imports stay confined to their approved standalone process", async t => {
  const loader = "export const load = path => import(path);";
  const files = {
    "src/main.mjs": "import './launch.mjs';",
    "src/launch.mjs": "import {execFile} from 'node:child_process'; execFile(process.execPath, [new URL('./entry.mjs', import.meta.url).pathname]);",
    "src/entry.mjs": "import './loader.mjs';",
    "src/loader.mjs": loader
  };
  const review = {entry:"src/entry.mjs", launcher:"src/launch.mjs", loader:"src/loader.mjs",
    sha256:createHash("sha256").update(loader).digest("hex")};
  const input = await fixture(t, files, {isolatedExternalLoaders:[review]});
  assert.equal((await auditDatabaseBoundary(input)).passed, true);
  await writeFile(join(input.root, "src/loader.mjs"), loader + " ");
  assert.ok((await auditDatabaseBoundary(input)).issues.some(issue => issue.code === "ISOLATED_LOADER_REVIEW_FAILED"));
  await writeFile(join(input.root, "src/loader.mjs"), loader);
  await writeFile(join(input.root, "src/main.mjs"), files["src/main.mjs"] + "import './loader.mjs';");
  assert.ok((await auditDatabaseBoundary(input)).issues.some(issue => issue.code === "ISOLATED_LOADER_REVIEW_FAILED"));
});


test("business contracts accept named reads and reject embedded SQL and raw store access", async () => {
  const { businessDatabaseAccess } = await import("../check-database-boundary.mjs");
  assert.deepEqual([...businessDatabaseAccess("store.records.executionChecklist.currentPlan(taskId)")], []);
  assert.deepEqual([...businessDatabaseAccess("store.db.run(statement)")], [1]);
  assert.deepEqual([...businessDatabaseAccess("const query = `SELECT id FROM tasks`;")], [1]);
});
