import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

const database = new DatabaseSync(workerData.databasePath);
database.exec("BEGIN IMMEDIATE");
parentPort.postMessage({ locked: true });
parentPort.once("message", () => {
  database.exec("COMMIT");
  database.close();
  parentPort.postMessage({ released: true });
  parentPort.close();
});
