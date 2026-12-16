import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

export async function withSandbox(run) {
  const dataRoot = await mkdtemp(join(tmpdir(), "corptie-db-upgrade-"));
  try {
    return await run({
      dataRoot, dbPath: join(dataRoot, "db.sqlite"), configPath: join(dataRoot, "config.json")
    });
  } finally {
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function withDatabase(paths, readOnly, run) {
  const db = new DatabaseSync(paths.dbPath, { readOnly, enableForeignKeyConstraints: true });
  try {
    return run(db);
  } finally {
    db.close();
  }
}

// The production worker posts readiness before checkpointing. Wait for exit
// as well so inspection, the next open and cleanup never race that checkpoint.
export function runWorker(module, workerData) {
  return new Promise((resolve, reject) => {
    const { dataRoot, dbPath } = workerData.paths ?? workerData;
    const worker = new Worker(module, {
      workerData,
      stdout: true,
      env: {
        ...process.env, CORPTIE_HOME: dataRoot, CORPTIE_DATA_ROOT: dataRoot, CORPTIE_DB_PATH: dbPath,
        CORPTIE_DATA_ROOT_SELECTION_PATH: join(dataRoot, "selection.json")
      }
    });
    worker.stdout.resume();
    let result;
    worker.on("message", message => {
      if (typeof message?.ok === "boolean") result = message;
    });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (result?.error) reject(new Error(result.error.message));
      else if (code !== 0 || !result?.ok) reject(new Error(`${module} did not complete (exit ${code})`));
      else resolve(result);
    });
  });
}

export function migrate(backend, paths) {
  return runWorker(join(backend, "src/store/storeMigrationWorker.mjs"), { ...paths, operation: "migrate" });
}
