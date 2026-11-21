import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

const database = new DatabaseSync(workerData.databasePath);
database.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
parentPort.postMessage({ locked: true });
parentPort.once("message", () => {
  database.exec("COMMIT");
  database.close();
  parentPort.close();
});
