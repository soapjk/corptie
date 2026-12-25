import { canonicalJson } from "../contracts/projectSessionStartupReceipt.mjs";
import {isWorkspaceOutcomeUnknown,workspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { cp, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { createStartupTiming } from "../utils/startupTiming.mjs";
import { decodeProjectSessionStartCommand } from "../contracts/projectSessionStartCommand.mjs";

// Provider-neutral startup strategy for writable Tasks whose Workspace has no
// Git capability. The source Workspace is never used as the Provider cwd: a
// private, Corptie-owned copy is prepared first and becomes the ExecutionSpace.
export class ManagedSandboxStartupCoordinator {
  constructor(options = {}) {
    this.store = options.store;
    this.providerProjectSessionPort = options.providerProjectSessionPort;
    this.onChanged = options.onChanged ?? (() => {});
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.readRoot = typeof options.root === 'function' ? options.root : () => options.root;
    this.rootContext = new AsyncLocalStorage();
    this.inFlight = new Map();
    this.startingTasks = new Map();
    if (!this.store || !this.providerProjectSessionPort) {
      throw new TypeError("ManagedSandboxStartupCoordinator requires store and ProviderProjectSessionPort.");
    }
  }

  get root() {
    const value = this.rootContext.getStore() ?? this.readRoot();
    if (typeof value !== 'string' || !isAbsolute(value)) {
      throw coded('START_DATA_ROOT_UNAVAILABLE', 'Managed execution requires a resolved absolute data root.', 503);
    }
    return resolve(value);
  }

  async start(input = {}, authorization = {}) {
    const command = decodeProjectSessionStartCommand(input);
    const operationId = managedOperationId(command.workerSessionId, command.idempotencyKey);
    const running = this.inFlight.get(operationId);
    if (running) return running;
    const root = this.root;
    this.startingTasks.set(operationId, command.workerSessionId);
    const timing = createStartupTiming({ startupOperationId: operationId, workerSessionId: command.workerSessionId, providerId: authorization.providerId });
    const operation = this.rootContext.run(root, () => timing.measure("startup.total", span => this.#drive(operationId, command, authorization, span)))
      .finally(() => { this.inFlight.delete(operationId); this.startingTasks.delete(operationId); });
    this.inFlight.set(operationId, operation);
    return operation;
  }

  async cancelForWorkerSessionDeletion(workerSessionId) {
    const rows = await this.store.listWorkerSessionManagedSandboxStartups(workerSessionId);
    const ids = new Set([...rows.map(row => row.execution_space_id), ...[...this.startingTasks].filter(([, id]) => id === workerSessionId).map(([id]) => id)]);
    for (const id of ids) await this.inFlight.get(id)?.catch(() => {});
  }

  async cleanupForWorkerSessionDeletion(workerSessionId, operationId) {
    return this.rootContext.run(this.root, () => this.#cleanupForWorkerSessionDeletion(workerSessionId, operationId));
  }

  async #cleanupForWorkerSessionDeletion(workerSessionId, operationId) {
    for (const row of await this.#database("listWorkerSessionManagedSandboxResources", workerSessionId, operationId)) {
      const root = resolve(row.root_path);
      assertOwnedPath(this.root, root);
      await rm(root, { recursive: true, force: true });
      await this.#database("releaseManagedSandboxStartup", row.execution_space_id, workerSessionId, operationId);
    }
  }

  async #assertNotDeleting(workerSessionId) {
    const task = await this.store.getWorkerSession(workerSessionId);
    if (!task || task.deletion_status === "deleting") throw coded("START_CANCELLED_FOR_DELETION", "启动已因删除任务而中断。", 409);
  }

  async getReceipt(input) {return (await this.#database("readManagedSandboxReceipt",input));}
  async getSessionBinding(id) {return (await this.#database("readManagedSandboxSessionBinding",id));}
  async #drive(operationId, command, authorization, timing) {
    const task = (await this.store.getWorkerSession(command.workerSessionId));
    if (!task) throw coded("TASK_NOT_FOUND", "Task was not found.", 404);
    const sourcePath = await canonicalDirectory(authorization.workspaceRootPath);
    const workspaceId = required(authorization.workspaceId, "workspaceId");
    const fingerprint = digest(JSON.stringify({
      workerSessionId: command.workerSessionId,
      sourceSessionId: command.sourceSessionId,
      projectId: authorization.projectId,
      workspaceId,
      sourcePath,
      providerId: authorization.providerId,
      ...(command.serviceTier && { serviceTier: command.serviceTier }),
      ...(command.permissions && { permissions: command.permissions }),
      assigneeAgentId: command.assigneeAgentId,

      idempotencyKey: command.idempotencyKey,
      dispatchInitialTurn: command.dispatchInitialTurn !== false,
      initialPromptHash: command.initialPrompt ? digest(command.initialPrompt) : null
    }));
    let row = (await this.#allocate({ operationId, command, authorization, sourcePath, workspaceId, fingerprint }));
    if (row.request_fingerprint !== fingerprint) {
      throw coded("START_IDEMPOTENCY_CONFLICT", "Managed Sandbox startup key is associated with different input.", 409);
    }
    if (row.status === "ready") return this.#finishReady(row, true);

    const rootPath = resolve(row.root_path);
    assertOwnedPath(this.root, rootPath);
    let session = row.session_id ? (await this.store.getSession(row.session_id)) : null;
    try {
      (await this.#assertNotDeleting(command.workerSessionId));
      if (!session) {
        const create = span => this.providerProjectSessionPort.createSession({
          ...command, reservedSessionId: row.reserved_session_id, startupOperationId: operationId, startupTiming: span,
          ...(authorization.delegatedPermissions && { permissions: authorization.delegatedPermissions }),
          creationScene: authorization.creationScene,
          projectId: authorization.projectId, taskTitle: task.title, workspaceId, executionStrategy: "managedSandbox",
          workspace: { canonicalWorktreePath: rootPath, canonicalExecutionPath: rootPath },
          trustedContext: this.#trustedContext(row, rootPath)
        });
        let populationError;
        await this.#effect(operationId, "create-session", async () => {
          const remaining = await timing.measure("workspace.prepare-root", () =>
            this.#prepareRoot(sourcePath, rootPath, row.prepared_at));
          const [files, created] = await Promise.allSettled([
            timing.measure("workspace.populate", async () => {
              await copyEntries(sourcePath, rootPath, remaining);
              await this.#database("recordManagedSandboxPrepared", operationId);
            }),
            timing.measure("session.create", create)
          ]);
          if (created.status === "rejected") throw created.reason;
          session = created.value;
          // The outer failure path compensates this Session if population failed.
          if (files.status === "rejected") populationError = files.reason;
          return session;
        }, (value, effect) => populationError
          ? this.#database("settleManagedSandboxEffect", effect, {sessionId:value.id})
          : this.#database("recordManagedSandboxSessionBound", operationId, value.id, effect));
        if (populationError) throw populationError;
        const logical = (await this.store.getLogicalSessionByLegacySessionId(session?.id));
        if (!session?.id || !logical?.logicalSessionId
          || resolve(logical.activeBinding?.boundCwd ?? "") !== rootPath) {
          throw coded("START_SESSION_BIND_FAILED", "Managed Sandbox Session did not bind to its authoritative ExecutionSpace.", 409);
        }
        row = (await this.#row(operationId));
      }

      (await this.#assertNotDeleting(command.workerSessionId));
      const activationClaim=await this.#database('claimManagedSandboxEffect',operationId,'activate-session');
      let activation;
      try { activation=await timing.measure("session.activate", span => this.providerProjectSessionPort.activateSession({
        startupTiming: span,
        ...command,
        session,
        projectId: authorization.projectId,
        workspaceId,
        executionStrategy: "managedSandbox",
        workingDirectory: rootPath,
        startupOperationId: operationId,
        dispatchInitialTurn: false
      })); } catch(error) { if(isWorkspaceOutcomeUnknown(error))throw error;await this.#database('settleManagedSandboxEffect',activationClaim,{rejected:true,code:error.code});throw error; }
      (await this.#assertNotDeleting(command.workerSessionId));
      const logical = (await this.store.getLogicalSessionByLegacySessionId(session.id));
      const now = this.clock();
      const unsignedReceipt = {
        schemaVersion: 2,
        status: "ready",
        startupOperationId: operationId,
        executionSpaceId: operationId,
        executionStrategy: "managedSandbox",
        projectId: authorization.projectId,
        workerSessionId: command.workerSessionId,
        workspaceId,
        logicalSessionId: logical.logicalSessionId,
        canonicalWorkingDirectory: rootPath,
        providerBindingId: logical.activeBinding?.bindingId ?? null,
        providerResourceId: activation?.providerResourceId ?? logical.activeBinding?.providerSessionId ?? null,
        baseWorkspaceRevision: row.base_workspace_revision,
        toolContractHash: activation?.toolContractHash ?? null,
        instructionSourcesHash: activation?.instructionSourcesHash ?? null,
        initialTurnState: command.dispatchInitialTurn === false ? "deferred" : "pending",
        readyAt: now
      };
      const receipt = { ...unsignedReceipt, receiptHash: digest(canonicalJson(unsignedReceipt)) };
      try{await this.#database('commitManagedSandboxReady',operationId,command,receipt,session.id,activationClaim);}
      catch(error){throw workspaceOutcomeUnknown('Sandbox activation completed but ready commit is unconfirmed.',error);}
      await this.providerProjectSessionPort.sessionReady?.({ startupOperationId: operationId, session, providerBindingId: receipt.providerBindingId, workerSessionId: command.workerSessionId }).catch(error =>
        console.warn("[task-start] Tool attachment failed", error.code, error.message));
      this.onChanged("WorkerSessionChanged", { action: "startup-ready", entity: (await this.store.getWorkerSession(command.workerSessionId)) });
      return this.#finishReady(await this.#row(operationId), false);
    } catch (error) {
      if(isWorkspaceOutcomeUnknown(error))throw error;
      if(session?.id && (await this.#row(operationId))?.status!=='ready') {
        await this.#effect(operationId,'compensate-session',()=>this.providerProjectSessionPort.compensateSession({reservedSessionId:row.reserved_session_id,sessionId:session.id,startupOperationId:operationId,errorCode:error.code??'START_MANAGED_SANDBOX_FAILED'}),async (_,claim)=>(await this.#database('settleManagedSandboxEffect',claim,{compensated:true})));
      }
      await this.#database('recordManagedSandboxFailure',operationId,{code:error.code??'START_MANAGED_SANDBOX_FAILED',message:safeMessage(error)});
      throw error;
    }
  }

  async #finishReady(row, replay) {
    const view = await this.#view(row, replay);
    if (!["pending", "failed"].includes(view.turnDispatch.status)) return view;
    const id = row.execution_space_id;
    const intent = await this.#database("readManagedSandboxTurnPrompt", id);
    if (!intent) throw coded("START_INITIAL_TURN_INTENT_MISSING", "Sandbox startup message intent is missing.", 409);
    try {
      await this.providerProjectSessionPort.activateSession({ session: view.session, workerSessionId: row.worker_session_id,
        activationProof: view.receipt, startupOperationId: id, dispatchInitialTurn: true, initialPrompt: intent.prompt });
    } catch (error) {
      if (isWorkspaceOutcomeUnknown(error)) throw error;
      await this.#database("settleManagedSandboxTurn", id, "START_INITIAL_TURN_FAILED");
      error.startup = { ...view, turnDispatch: { status: "failed", errorCode: "START_INITIAL_TURN_FAILED" } };
      throw error;
    }
    await this.#database("settleManagedSandboxTurn", id, null);
    return { ...view, turnDispatch: { status: "accepted", errorCode: null } };
  }

  async recoverPendingTurns() {
    for (const {id} of await this.#database("listManagedSandboxPendingTurns")) {
      try { await this.#finishReady(await this.#row(id), true); }
      catch (error) { console.warn("[sandbox-initial-turn]", id, error.code); }
    }
  }

  async #allocate(input) {return (await this.#database("allocateManagedSandboxStartup",input));}
  async #prepareRoot(sourcePath, rootPath, preparedAt) {
    if (preparedAt && (await stat(rootPath).catch(error => {
      if (error.code !== "ENOENT") throw error;
    }))?.isDirectory()) return [];
    // A directory without a preparation receipt can be an interrupted partial copy.
    await rm(rootPath, { recursive: true, force: true });
    await mkdir(rootPath, { recursive: true });
    const entries = (await readdir(sourcePath, {withFileTypes:true})).filter(entry => entry.name !== ".git");
    // Providers may inspect workspace instructions and settings during thread creation.
    const bootstrap = new Set(["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", ".claude", ".codex", ".agents", ".mcp.json", ".openclacky"]);
    const early = entries.filter(entry => bootstrap.has(entry.name));
    const copyFirst = early.some(entry => entry.isSymbolicLink()) ? entries : early;
    await copyEntries(sourcePath, rootPath, copyFirst);
    return entries.filter(entry => !copyFirst.includes(entry));
  }

  #trustedContext(row, rootPath) {
    return {
      schemaVersion: 1,
      executionSpaceId: row.execution_space_id,
      executionStrategy: "managedSandbox",
      workspaceId: row.workspace_id,
      canonicalWorkingDirectory: rootPath,
      baseWorkspaceRevision: row.base_workspace_revision
    };
  }

  async #database(method,...args){return (await this.store[method]({root:this.root,now:this.clock()},...args));}
  async #effect(id,phase,perform,record){
    const claim=await this.#database('claimManagedSandboxEffect',id,phase);let value;
    try{value=await perform();}catch(error){if(isWorkspaceOutcomeUnknown(error))throw error;await this.#database('settleManagedSandboxEffect',claim,{rejected:true,code:error.code});throw error;}
    try{return await record(value,claim);}catch(error){throw workspaceOutcomeUnknown('Sandbox effect completed but its receipt is unconfirmed.',error);}
  }
  async #row(id) {return (await this.#database("readManagedSandboxStartup",id));}
  async #view(row,replay) {return (await this.#database("readManagedSandboxView",row,replay));}}

async function copyEntries(source, target, entries) {
  for (const {name} of entries) {
    await cp(join(source, name), join(target, name), {
      recursive: true, preserveTimestamps: true, verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE
    });
  }
}

function managedOperationId(workerSessionId, idempotencyKey) {
  return `execution-space:${digest(`${workerSessionId}\0${idempotencyKey}`).slice(0, 32)}`;
}

function digest(value) { return createHash("sha256").update(String(value)).digest("hex"); }
function required(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw coded("START_REFERENCE_INVALID", `${field} is required.`, 400);
  return text;
}
async function canonicalDirectory(path) {
  const canonical = await realpath(required(path, "workspaceRootPath"));
  if (!(await stat(canonical)).isDirectory()) throw coded("WORKSPACE_UNAVAILABLE", "Workspace is not a directory.", 409);
  return canonical;
}
function assertOwnedPath(root, path) {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!path.startsWith(prefix)) throw coded("EXECUTION_SPACE_PATH_INVALID", "Managed Sandbox path escaped its owned root.", 500);
}
function safeMessage(error) { return String(error?.message ?? error ?? "Managed Sandbox startup failed.").replace(/\s+/g, " ").slice(0, 1000); }
function coded(code, message, statusCode) { const error = new Error(message); error.code = code; error.statusCode = statusCode; return error; }
