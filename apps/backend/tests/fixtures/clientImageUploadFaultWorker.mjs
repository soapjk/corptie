import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

if (isMainThread || !parentPort) throw new Error("Fixture requires a Worker.");
const database = new DatabaseSync(workerData.dbPath);
try {
  const { deviceId, uploadId } = workerData;
  if (workerData.operation === "createLegacySchema") {
    database.exec(`CREATE TABLE client_image_uploads (
      device_id TEXT NOT NULL,upload_id TEXT NOT NULL,session_id TEXT NOT NULL,file_name TEXT NOT NULL,
      byte_length INTEGER NOT NULL,sha256 TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(device_id,upload_id));
      CREATE TABLE client_image_chunks (device_id TEXT NOT NULL,upload_id TEXT NOT NULL,offset INTEGER NOT NULL,
      data BLOB NOT NULL,PRIMARY KEY(device_id,upload_id,offset))`);
    const data = Buffer.from("legacy image");
    database.prepare("INSERT INTO client_image_uploads VALUES (?,?,?,?,?,?,?)").run(deviceId, uploadId, "session:upload",
      "legacy.png", data.length, createHash("sha256").update(data).digest("hex"), Date.now() + 86400000);
    database.prepare("INSERT INTO client_image_chunks VALUES (?,?,?,?)").run(deviceId, uploadId, 0, data);
  } else if (workerData.operation === "expire") {
    database.prepare("UPDATE client_image_uploads SET expires_at=0 WHERE device_id=? AND upload_id=?").run(deviceId, uploadId);
  } else if (workerData.operation === "changeGeneration") {
    database.prepare("UPDATE client_image_uploads SET generation='fixture-new-generation' WHERE device_id=? AND upload_id=?").run(deviceId, uploadId);
  } else if (workerData.operation === "abortAppend") {
    database.exec("CREATE TRIGGER image_fixture_failure AFTER INSERT ON client_image_chunks BEGIN SELECT RAISE(ABORT,'injected append failure'); END");
  } else if (workerData.operation === "rollbackAppend") {
    database.exec("CREATE TRIGGER image_fixture_failure AFTER INSERT ON client_image_chunks BEGIN SELECT RAISE(ROLLBACK,'injected automatic rollback'); END");
  } else if (workerData.operation === "clearFailure") {
    database.exec("DROP TRIGGER image_fixture_failure");
  } else if (workerData.operation === "corrupt") {
    database.prepare("UPDATE client_image_chunks SET data=zeroblob(length(data)) WHERE device_id=? AND upload_id=? AND offset=0").run(deviceId, uploadId);
  } else if (workerData.operation !== "inspect") {
    throw new Error("Unknown fixture operation.");
  }
  const chunks = database.prepare("SELECT COUNT(*) AS n FROM client_image_chunks WHERE device_id=? AND upload_id=?").get(deviceId, uploadId).n;
  const row = database.prepare("SELECT * FROM client_image_uploads WHERE device_id=? AND upload_id=?").get(deviceId, uploadId) ?? null;
  parentPort.postMessage({ ok: true, chunks, row });
} catch (error) { parentPort.postMessage({ ok: false, error: error.message }); }
finally { database.close(); parentPort.close(); }
