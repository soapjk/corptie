import { acceptsChecklistEvent } from "../domain/coordinationEventInterests.mjs";
import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";
export class ExecutionChecklistContinuationService extends AsyncCoordinationPort {
  onTurnSettled(entry) { return this.onRuntimeEvent("turn.settled", entry); }

  async onRuntimeEvent(type, payload) {
    if (this.readOnly || type !== "turn.settled" && !acceptsChecklistEvent(type, payload)) return;
    for (;;) {
      const changes = await this.prepareEvent(type, payload);
      if (!changes.updates.length && !changes.wake.length) return;
      if (await this.applyEvent(changes)) return;
    }
  }

  constructor(options){super(options);Object.assign(this,{checklists:options.checklists,coordinator:options.coordinator,budget:options.budget,readOnly:options.readOnly??false});this.repository=options.checklists.repository;}
}
installCoordinationMethods(ExecutionChecklistContinuationService,"continuations");
