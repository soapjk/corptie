import { SessionBindingRepository } from "../agent-provider/sessionBindingRepository.mjs";
import { CollaborationRoleDirectory } from "../collaboration/collaborationRoleDirectory.mjs";
import { coordinationScope } from "./sessionCollaborationScope.mjs";
import { SessionMailboxService } from "./sessionMailboxService.mjs";
import { ShadowSessionService } from "./shadowSessionService.mjs";
import { TaskCoordinationService } from "./taskCoordinationService.mjs";
import { CoordinationTurnService } from "./coordinationTurnService.mjs";

// The Worker owns only durable recovery. No Provider, planner, scheduler,
// external I/O, Session creation port or process-local queue is installed.
export function createStartupCoordinationRecovery(store) {
  const bindings = new SessionBindingRepository({ store });
  const roles = new CollaborationRoleDirectory({ store });
  const mailbox = new SessionMailboxService({ store });
  const shadow = new ShadowSessionService({ store });
  const dispatch = new TaskCoordinationService({
    store, mailbox, shadow,
    collaboration: { coordinationScope: (metadata, actorId) => coordinationScope(store, roles, metadata, actorId) }
  });
  return new CoordinationTurnService({
    store, dispatch,
    resolveReference(sessionId) {
      const reference = bindings.resolve(sessionId);
      if (reference?.metadata?.session) return reference;
      throw Object.assign(new Error(`Session ${sessionId} was not found.`), { code: "SESSION_NOT_FOUND" });
    }
  });
}
