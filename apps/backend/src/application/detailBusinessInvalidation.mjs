import { detailSessionMetadata as metadata } from "./detailSessionMetadata.mjs";

export const DETAIL_RESOURCE_TYPES = Object.freeze(["session", "sessionMetadata", "workerSession", "project", "artifact", "reference", "memory", "recall", "schedule", "provider", "agent", "turn", "worktree", "workspace", "repository"]);


/** Durable log routes store changes; supplementary events route their own
 * dependencies. Never retain Session rows or scan event/token payloads. */
export class DetailBusinessInvalidation {
  constructor(reader, invalidate, revision = null) {
    this.reader = reader;
    this.invalidate = invalidate;
    this.revision = revision;
    this.sessions = new Map();
  }
  observe(session) {
    if (this.sessions.has(session.id)) return;
    this.sessions.delete(session.id); this.sessions.set(session.id, metadata(session));
    while (this.sessions.size > 64) this.sessions.delete(this.sessions.keys().next().value);
  }
  clear() { this.sessions.clear(); }
  publishStateChanges() {
    this.pending = true;
    if (this.flight) return this.flight;
    const drain = async () => {
      try {
        while (this.pending) {
          this.pending = false;
          if (!this.reader?.readDetailInvalidations) { this.invalidate(); continue; }
          const page = await this.reader.readDetailInvalidations(this.revision);
          this.revision = page.revision;
          if (page.reset) { this.sessions.clear(); this.invalidate(); }
          else this.applyChanges(page.changes);
        }
      } catch {
        this.revision = null;
        this.sessions.clear();
        this.invalidate();
      }
    };
    this.flight = drain().finally(() => {
      this.flight = null;
      if (this.pending) return this.publishStateChanges();
    });
    return this.flight;
  }
  applyChanges(changes) {
    for (const change of changes) {
      const resourceType = change.entityType;
      if (resourceType === "session") {
        this.invalidate({ resourceType, sessionId: change.entityId });
        const {session, fingerprint} = change;
        if (this.sessions.get(change.entityId) !== fingerprint) {
          this.invalidate({ resourceType: "sessionMetadata", sessionId: change.entityId });
          // A Project focus list belongs to a different Session. Its navigation
          // availability depends on the Task's associated Session binding.
          if (session?.workerSessionId) this.invalidate({ resourceType: "workerSession", ...(session.projectId ? { projectId: session.projectId } : {}) });
          else if (!session) this.invalidate({ resourceType: "workerSession" });
          this.sessions.delete(change.entityId); this.sessions.set(change.entityId, fingerprint);
          while (this.sessions.size > 64) this.sessions.delete(this.sessions.keys().next().value);
        }
      } else if (resourceType === "workerSession") {
        const projectId = change.projectId;
        // Task deletion may no longer have a readable owner. In that case
        // invalidate Task-dependent ports, not unrelated heavy modules.
        this.invalidate({ resourceType, ...(projectId ? { projectId } : {}) });
      } else if (DETAIL_RESOURCE_TYPES.includes(resourceType)) {
        this.invalidate({ resourceType, ...(resourceType === "workerSession" ? { workerSessionId: change.entityId }
          : resourceType === "project" ? { projectId: change.entityId } : {}) });
      } else if (resourceType === "integrationRun") this.invalidate({ resourceType: "worktree" });
    }
  }
  publishEvent(type, payload, sessionId) {
    if (type === "WorkerSessionChanged") {
      const workerSessionId = payload?.workerSessionId ?? payload?.entity?.id;
      if (workerSessionId) this.invalidate({ resourceType: "workerSession", workerSessionId });
      return;
    }
    const resourceType = /^(ScheduledSession|Automation)/.test(type) ? "schedule"
      : /^Worktree/.test(type) ? "worktree" : /^GitRepository/.test(type) ? "repository"
      : /^Workspace/.test(type) ? "workspace" : /^Provider(Capabilities|Settings|State|Registry)Changed$/.test(type) ? "provider"
      : /^MemoryRecall/.test(type) ? "recall" : (/^Memory/.test(type) || type === "MessageMemorySourcesChanged") ? "memory"
      : /^(ContextReference|SessionContextReference)/.test(type) ? "reference"
      : /^Artifact/.test(type) ? "artifact" : /^(Turn|CodeTaskObservability|VerificationBudget)/.test(type) ? "turn" : null;
    if (resourceType) this.invalidate({ resourceType, ...(sessionId ? { sessionId } : {}) });
  }
}
