import { createHash } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import { artifactSuggestedFilename } from "../application/artifactService.mjs";
import { databaseArtifactContent } from "../application/artifactContentDescriptor.mjs";
import { resolveArtifactVersionStorageKey } from "../application/artifactStorageLayout.mjs";
import { runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

const stepsFor = Object.freeze({ create: "createDatabaseSteps", publishVersion: "publishVersionDatabaseSteps", publishAndRepin: "publishAndRepinDatabaseSteps", transferOwnership: "transferOwnershipDatabaseSteps", relocateRetired: "relocateRetiredDatabaseSteps" });

export function createArtifactContentDomain(store, service, authority) {
  const handlers = {};
  for (const [suffix, action] of [["Create", "create"], ["StorageMigration", "storageMigration"], ["Visibility", "changeVisibility"], ["Patch", "patch"], ["Publish", "publishVersion"], ["PublishAndRepin", "publishAndRepin"], ["Ownership", "transferOwnership"], ["RetiredRelocation", "relocateRetired"]]) {
    const method = `prepareArtifact${suffix}`;
    handlers[method] = request => runKnowledgeCommand(store, method, request, input => prepare(action, input));
  }
  handlers.commitArtifactMutation = request => runKnowledgeCommand(store, "commitArtifactMutation", request, id => commit(id));
  handlers.readArtifactMutation = id => {
    if (!store.selectOne("SELECT 1 FROM sqlite_master WHERE name='artifact_mutation_plans'")) return null;
    return present(store.selectOne("SELECT * FROM artifact_mutation_plans WHERE operation_id=?", [id]));
  };
  return handlers;

  function initialize() {
    store.db.run(`CREATE TABLE IF NOT EXISTS artifact_mutation_plans(operation_id TEXT PRIMARY KEY, action TEXT NOT NULL,
      request_hash TEXT NOT NULL, request_json TEXT NOT NULL, file_json TEXT, status TEXT NOT NULL,
      result_json TEXT, created_at TEXT NOT NULL);`);
    store.db.run(`CREATE TABLE IF NOT EXISTS artifact_stage_receipts(
      stage_key TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES artifact_mutation_plans(operation_id) ON DELETE CASCADE)`);
  }
  function generator(action, request) {
    let counter = 0;
    const original = service.idFactory;
    service.idFactory = () => digest(`${request.mutationId}:${counter++}`);
    const input = { ...request.input, ...(request.content ? { content: databaseArtifactContent(request.content) } : {}) };
    const context = authority(request.context);
    let steps;
    try {
      if (action === "storageMigration") {
        steps = service.migrateVersionDatabaseSteps(request.artifactId, input.version);
      } else if (action === "relocateRetired") {
        const membership = store.selectOne(`SELECT 1 FROM child_artifact_lifecycle l
          JOIN logical_sessions t ON t.logical_session_id=l.retired_worker_session_id AND t.session_kind='worker' WHERE l.artifact_id = ?
          AND t.logical_session_id = ? AND t.deletion_status = 'deleted'`, [request.artifactId, input.childWorkerSessionId]);
        if (!membership) fail("ARTIFACT_RELOCATION_FORBIDDEN");
        steps = service.relocateRetiredDatabaseSteps(request.artifactId, input.childWorkerSessionId);
      } else if (action === "changeVisibility") {
        steps = service.changeVisibilityDatabaseSteps(context, request.artifactId, input.visibility, { confirmed: input.confirmed });
      } else if (action === "patch") {
        const checked = service.patchPlanDatabase(context, request.artifactId, request.patch);
        if (checked.replay) steps = (function* () { return checked.replay; })();
        else {
          const publication = service.publishVersionDatabaseSteps(context, request.artifactId, input,
            (version, hash, referenceId) => {
              request.patchResult = service.commitPatchDatabase(context, request.artifactId, request.patch, version, hash, referenceId);
            });
          steps = (function* () { yield* publication; return request.patchResult; })();
        }
      } else steps = action === "create" ? service[stepsFor[action]](context, input)
        : service[stepsFor[action]](context, request.artifactId, input);
      return { steps, first: steps.next(), restore: () => { service.idFactory = original; } };
    } catch (error) { service.idFactory = original; throw error; }
  }
  function prepare(action, request) {
    initialize();
    if (typeof request.mutationId !== "string" || request.mutationId.length > 200) fail("ARTIFACT_OPERATION_INVALID");
    if (request.stageKey) {
      const receipt = store.selectOne(`SELECT p.* FROM artifact_stage_receipts s JOIN artifact_mutation_plans p
        ON p.operation_id=s.operation_id WHERE s.stage_key=?`, [request.stageKey]);
      if (receipt) {
        const original = JSON.parse(receipt.request_json);
        if (action !== receipt.action || request.artifactId !== original.artifactId ||
            JSON.stringify(request.input) !== JSON.stringify(original.input) ||
            (request.content && request.content.contentHash !== original.content.contentHash)) fail("ARTIFACT_IDEMPOTENCY_CONFLICT");
        const plan = present(receipt);
        plan.result = service.replayStageDatabase(authority(request.context), plan.result, original.content);
        plan.stageHash = original.content.contentHash;
        return plan;
      }
      if (!request.content) fail("ARTIFACT_STAGE_MISSING");
    }
    const requestHash = digest(JSON.stringify({ action, request }));
    const previous = store.selectOne("SELECT * FROM artifact_mutation_plans WHERE operation_id=?", [request.mutationId]);
    if (previous) {
      if (previous.request_hash !== requestHash) fail("ARTIFACT_IDEMPOTENCY_CONFLICT");
      return present(previous);
    }
    const run = generator(action, request);
    try {
      const files = [];
      let outcome = run.first;
      while (!outcome.done && outcome.value.kind !== "commit") {
        const step = outcome.value;
        if (!["content", "copy"].includes(step.kind)) fail("ARTIFACT_PHASE_INVALID");
        const spec = fileSpec(step);
        const file = allocateFile(request, spec, files.length);
        files.push(file);
        // Single-content commands immediately commit after this yield. Copy
        // commands enumerate their files then yield an explicit commit fence.
        if (step.kind === "content") break;
        outcome = run.steps.next(file);
      }
      store.db.run(`INSERT INTO artifact_mutation_plans
        (operation_id, action, request_hash, request_json, file_json, status, result_json, created_at) VALUES(?,?,?,?,?,?,?,?)`, [request.mutationId, action,
        requestHash, JSON.stringify(request), JSON.stringify(files), outcome.done ? "completed" : "prepared",
        outcome.done ? JSON.stringify(outcome.value ?? null) : null, new Date().toISOString()]);
      if (request.stageKey && outcome.done) recordStage(request);
      return present(store.selectOne("SELECT * FROM artifact_mutation_plans WHERE operation_id=?", [request.mutationId]));
    } finally { try { run.steps.return(); } finally { run.restore(); } }
  }
  function recordStage(request) {
    store.db.run("INSERT INTO artifact_stage_receipts(stage_key,operation_id) VALUES(?,?)", [request.stageKey, request.mutationId]);
  }
  function commit(id) {
    const row = store.selectOne("SELECT * FROM artifact_mutation_plans WHERE operation_id=?", [id]);
    if (!row) fail("ARTIFACT_OPERATION_NOT_FOUND");
    if (row.status === "completed") return JSON.parse(row.result_json);
    if (row.status !== "prepared") fail("ARTIFACT_OPERATION_CLOSED");
    const request = JSON.parse(row.request_json), files = JSON.parse(row.file_json);
    if (request.stageKey) recordStage(request);
    const run = generator(row.action, request);
    try {
      let outcome = run.first, index = 0;
      while (!outcome.done) {
        const step = outcome.value;
        if (step.kind === "rollback") throw step.error;
        if (step.kind === "commit") {
          if (index !== files.length) fail("ARTIFACT_RESOURCE_VERSION_CONFLICT");
          outcome = run.steps.next(); continue;
        }
        if (step.kind === "retire") {
          const version = step.version;
          store.db.run("INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,worker_session_id,bytes) VALUES(?,?,?)",
            [version.storageKey, step.sourceWorkerSessionId ?? "artifact-retired", version.byteLength]);
          outcome = run.steps.next(); continue;
        }
        const spec = fileSpec(step), file = files[index++];
        if (file?.authorityStamp != null && file.authorityStamp !== spec.authorityStamp) fail("ARTIFACT_SESSION_BINDING_INVALID");
        if (!file || spec.artifactId !== file.artifactId || spec.version !== file.version || spec.hash !== file.hash
          || spec.byteLength !== file.byteLength || (spec.sourceStorageKey ?? null) !== (file.sourceStorageKey ?? null)
          || JSON.stringify(spec.pinCheck ?? null) !== JSON.stringify(file.pinCheck ?? null)) fail("ARTIFACT_RESOURCE_VERSION_CONFLICT");
        const operation = store.selectOne("SELECT * FROM artifact_content_operations WHERE operation_id=?", [file.operationId]);
        if (!operation || !["prepared", "file_committed"].includes(operation.status)) fail("ARTIFACT_OPERATION_CLOSED");
        store.updateArtifactContentOperation(file.operationId, "file_committed");
        outcome = run.steps.next(file);
      }
      store.db.run("UPDATE artifact_mutation_plans SET status='completed',result_json=? WHERE operation_id=?",
        [JSON.stringify(outcome.value ?? null), id]);
      return outcome.value;
    } finally { try { run.steps.return(); } finally { run.restore(); } }
  }
  function fileSpec(step) {
    if (step.kind === "copy") {
      const [artifact, version, title] = step.args;
      return { artifact, artifactId: artifact.artifactId, version: version.version, hash: version.contentHash,
        byteLength: version.byteLength, mime: version.mimeType, title, sourceStorageKey: version.storageKey };
    }
    if (step.kind !== "content") fail("ARTIFACT_PHASE_INVALID");
    const [artifactId, version, buffer, title, mime, suppliedOwnership, pinCheck = null] = step.args;
    return { artifact: suppliedOwnership ?? store.getArtifact(artifactId), artifactId, version,
      hash: buffer.contentHash, byteLength: buffer.byteLength, title, mime, pinCheck, authorityStamp: step.authorityStamp };
  }
  function allocateFile(request, spec, index) {
    const { artifact, artifactId, version, title, mime, hash, byteLength, sourceStorageKey } = spec;
    const name = artifactSuggestedFilename(title, mime), extension = extname(name);
    const filename = `${basename(name, extension)}_${digest(`${request.mutationId}:${index}`).slice(0, 16)}${extension}`;
    const storageKey = resolveArtifactVersionStorageKey(store, artifact, version, filename), root = store.layout.artifactsDirectory;
    const file = { operationId: `artifact_content_operation:${request.mutationId}:${index}`, artifactId, version,
      hash, byteLength, storageKey, sourceStorageKey: sourceStorageKey ?? null, pinCheck: spec.pinCheck ?? null,
      ...(spec.authorityStamp && { authorityStamp: spec.authorityStamp }),
      finalPath: join(root, storageKey), tempPath: join(root, "tmp", `${digest(`${request.mutationId}:${index}`)}.tmp`) };
    store.createArtifactContentOperation({ ...file, contentHash: hash, createdAt: new Date().toISOString() });
    return file;
  }

}
function present(row) { return row ? { mutationId: row.operation_id, status: row.status,
  files: row.file_json ? JSON.parse(row.file_json) : [], result: row.result_json ? JSON.parse(row.result_json) : null } : null; }
function digest(value) { return createHash("sha256").update(value).digest("hex"); }
function fail(code) { throw Object.assign(new Error(code), { code, statusCode: 409 }); }
