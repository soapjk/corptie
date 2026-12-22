import { startupReceiptWorkerId } from "../contracts/projectSessionStartupReceipt.mjs";
import { contractError, validateProjectCodeReceipt } from "./projectCodeContracts.mjs";

export class ProjectCodeSnapshotApplicationService {
  constructor(options = {}) {
    for (const field of ["store", "snapshotBuilder"]) {
      if (!options[field]) throw new TypeError(`ProjectCodeSnapshotApplicationService requires ${field}.`);
      this[field] = options[field];
    }
  }

  async createSnapshot(input = {}) {
    const context = await this.#context(input.logicalSessionId);
    const snapshot = await this.snapshotBuilder.build({
      startupReceipt: context.startupReceipt,
      binding: context.binding,
      sessionContext: context.sessionContext,
      sourceDeclarations: [],
      signal: input.signal
    });
    await validateProjectCodeReceipt(snapshot.receipt, "RepositorySourceSnapshotReceipt");
    await this.store.putProjectCodeReceipt({
      receiptId: snapshot.receipt.receiptId,
      receiptType: "RepositorySourceSnapshotReceipt",
      logicalSessionId: context.sessionContext.logicalSessionId,
      projectId: context.sessionContext.projectId,
      workerSessionId: context.sessionContext.workerSessionId,
      repositoryId: snapshot.receipt.repositoryId,
      worktreeId: snapshot.receipt.worktreeId,
      sourceFingerprint: snapshot.receipt.sourceFingerprint,
      receiptHash: snapshot.receipt.receiptHash,
      receipt: snapshot.receipt,
      createdAt: snapshot.receipt.createdAt
    });
    return Object.freeze({ receipt: snapshot.receipt, rejectedPaths: Object.freeze(snapshot.rejectedPaths) });
  }

  async #context(logicalSessionId) {
    const id = requiredText(logicalSessionId, "logicalSessionId");
    const { ownership, logical, session, task, startupReceipt } = await this.store.readProjectCodeContext(id);
    if (!logical?.activeBinding || !session || !task
      || startupReceipt.worktreeId !== logical.activeBinding.worktreeId
      || startupReceipt.canonicalWorktreePath !== logical.activeBinding.boundCwd
      || startupReceipt.projectId !== ownership.projectId
      || startupReceiptWorkerId(startupReceipt) !== ownership.workerSessionId) {
      throw contractError("STARTUP_BINDING_STALE", "Snapshot request does not match the active authoritative Worker Session route.");
    }
    return {
      startupReceipt,
      sessionContext: { projectId: ownership.projectId, workerSessionId: ownership.workerSessionId, logicalSessionId: id },
      binding: {
        repositoryId: startupReceipt.repositoryId,
        worktreeId: startupReceipt.worktreeId,
        canonicalWorktreePath: startupReceipt.canonicalWorktreePath,
        providerBindingId: startupReceipt.providerBindingId,
        bindingGeneration: startupReceipt.bindingGeneration,
        repositoryInventoryVersion: startupReceipt.repositoryInventoryVersion,
        workspaceResourceVersion: startupReceipt.workspaceResourceVersion,
        resourceVersion: startupReceipt.resourceVersion
      }
    };
  }
}

function requiredText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw contractError("STARTUP_BINDING_MISMATCH", `${field} is required.`, 400);
  return text;
}
