import { createdAtFromOrNow } from "../../utils/timestamps.mjs";

// Shared connection and transaction ownership remain with Store.
export class AssociationAuditRepository {
  constructor({ getDatabase, selectAll, runInTransaction, listProjects, getWorkspace, getAgent, listWorkerSessions, getProject }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.runInTransaction = runInTransaction;
    this.listProjects = listProjects;
    this.getWorkspace = getWorkspace;
    this.getAgent = getAgent;
    this.listWorkerSessions = listWorkerSessions;
    this.getProject = getProject;
  }

  get db() { return this.getDatabase(); }

  auditProjectWorkerSessionAssociations() {
    const auditedAt = createdAtFromOrNow();
    this.runInTransaction(() => {
      this.db.run("DELETE FROM project_session_association_audit WHERE status = 'unresolved'");

      for (const project of this.listProjects()) {
        if (!this.getWorkspace(project.workspaceId)) {
          this.recordAssociationAudit({
            entityType: "project", entityId: project.id, field: "workspaceId",
            receivedValue: project.workspaceId, status: "unresolved",
            reason: "workspace_not_found", auditedAt
          });
        }
        if (project.contributorAgentIds.length === 0) {
          this.recordAssociationAudit({
            entityType: "project", entityId: project.id, field: "contributorAgentIds",
            receivedValue: null, status: "unresolved",
            reason: "contributor_required", auditedAt
          });
        }
        for (const agentId of project.contributorAgentIds) {
          const agent = this.getAgent(agentId);
          if (!agent || agent.status !== "available") {
            this.recordAssociationAudit({
              entityType: "project", entityId: project.id, field: "contributorAgentIds",
              receivedValue: agentId, status: "unresolved",
              reason: !agent ? "agent_not_found" : "agent_not_assignable", auditedAt
            });
          }
        }
      }

      for (const task of this.listWorkerSessions()) {
        const project = this.getProject(task.project_id);
        if (!project) {
          this.recordAssociationAudit({
            entityType: "workerSession", entityId: task.id, field: "projectId",
            receivedValue: task.project_id, status: "unresolved",
            reason: "project_not_found", auditedAt
          });
          continue;
        }
        if (task.role_id && !project.contributorAgentIds.includes(task.role_id)) {
          this.recordAssociationAudit({
            entityType: "workerSession", entityId: task.id, field: "mainAgentId",
            receivedValue: task.role_id, status: "unresolved",
            reason: "agent_outside_project_scope", auditedAt
          });
        }
      }
    });
    return this.listProjectWorkerSessionAssociationAudit();
  }

  recordAssociationAudit(input) {
    const receivedValue = input.receivedValue == null
      ? null
      : typeof input.receivedValue === "string" ? input.receivedValue : JSON.stringify(input.receivedValue);
    const auditId = [input.entityType, input.entityId, input.field, receivedValue ?? "<null>"].join("|");
    this.db.run(
      `INSERT INTO project_session_association_audit (
         audit_id, entity_type, entity_id, field, received_value, status, reason,
         migrated_value, first_audited_at, last_audited_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(audit_id) DO UPDATE SET
         status=excluded.status,
         reason=excluded.reason,
         migrated_value=excluded.migrated_value,
         last_audited_at=excluded.last_audited_at`,
      [
        auditId, input.entityType, input.entityId, input.field, receivedValue,
        input.status, input.reason, input.migratedValue ?? null, input.auditedAt, input.auditedAt
      ]
    );
  }

  listProjectWorkerSessionAssociationAudit(options = {}) {
    const rows = options.status
      ? this.selectAll(
        `SELECT * FROM project_session_association_audit WHERE status = ?
         ORDER BY entity_type, entity_id, field, received_value`,
        [options.status]
      )
      : this.selectAll(
        `SELECT * FROM project_session_association_audit
         ORDER BY status, entity_type, entity_id, field, received_value`
      );
    return rows.map((row) => ({
      auditId: row.audit_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      field: row.field,
      receivedValue: row.received_value,
      status: row.status,
      reason: row.reason,
      migratedValue: row.migrated_value,
      firstAuditedAt: row.first_audited_at,
      lastAuditedAt: row.last_audited_at
    }));
  }
}
