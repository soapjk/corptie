export class ProjectNotFoundError extends Error {
  constructor(projectId) {
    super(`Project not found: ${projectId}`);
    this.name = "ProjectNotFoundError";
    this.code = "PROJECT_NOT_FOUND";
    this.statusCode = 404;
  }
}

export class TaskNotFoundError extends Error {
  constructor(workerSessionId) {
    super(`TaskSession not found: ${workerSessionId}`);
    this.name = "TaskNotFoundError";
    this.code = "TASK_NOT_FOUND";
    this.statusCode = 404;
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId) {
    super(`Session not found: ${sessionId}`);
    this.name = "SessionNotFoundError";
    this.code = "SESSION_NOT_FOUND";
    this.statusCode = 404;
  }
}

export class EntityCreationConflictError extends Error {
  constructor(entityType, id) {
    super(`${entityType} creation ID is already bound to different input: ${id}`);
    this.name = "EntityCreationConflictError";
    this.code = "ENTITY_CREATION_CONFLICT";
    this.statusCode = 409;
  }
}

export class DependencyCycleError extends Error {
  constructor(workerSessionId, targetWorkerSessionId) {
    super(
      `Dependency would create a cycle: ${workerSessionId} -> ${targetWorkerSessionId}`
    );
    this.name = "DependencyCycleError";
    this.code = "CYCLE_DETECTED";
    this.statusCode = 409;
  }
}
