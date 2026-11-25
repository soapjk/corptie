import { SessionBindingRepository } from "../agent-provider/sessionBindingRepository.mjs";
import { coordinationScope } from "./sessionCollaborationScope.mjs";
import { SessionMailboxService } from "./sessionMailboxService.mjs";
import { CoordinationShadowDatabaseService as ShadowSessionService } from "../store/coordinationShadowDatabaseService.mjs";
import { TaskCoordinationDatabaseService as TaskCoordinationService } from "../store/taskCoordinationDatabaseService.mjs";
import { CoordinationTurnDatabaseService as CoordinationTurnService } from "../store/coordinationTurnDatabaseService.mjs";
import { enqueueCoordinationEffect } from "../store/coordinationEffects.mjs";

// The Worker owns only durable recovery. No Provider, planner, scheduler,
// external I/O, Session creation port or process-local queue is installed.
export function createStartupCoordinationRecovery(store) {
  const bindings = new SessionBindingRepository({ store });
  const mailbox = new SessionMailboxService({ store });
  const shadow = new ShadowSessionService({ store });
  const dispatch = new TaskCoordinationService({
    store, mailbox, shadow,
    collaboration: { coordinationScope: metadata => coordinationScope(store, metadata) }
  });
  return new CoordinationTurnService({
    store, dispatch, effect:(kind,input,identity)=>enqueueCoordinationEffect(store,kind,input,identity),
    resolveReference(sessionId) {
      const reference = bindings.resolve(sessionId);
      if (reference?.metadata?.session) return reference;
      throw Object.assign(new Error(`Session ${sessionId} was not found.`), { code: "SESSION_NOT_FOUND" });
    }
  });
}
