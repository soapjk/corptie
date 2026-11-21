import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";
export class ExecutionChecklistContinuationService extends AsyncCoordinationPort {
  constructor(options){super(options);Object.assign(this,{checklists:options.checklists,coordinator:options.coordinator,budget:options.budget,readOnly:options.readOnly??false});this.repository=options.checklists.repository;}
}
installCoordinationMethods(ExecutionChecklistContinuationService,"continuations");
