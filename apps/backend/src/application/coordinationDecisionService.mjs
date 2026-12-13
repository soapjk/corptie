import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";

export class CoordinationDecisionService extends AsyncCoordinationPort {
  constructor(options) { super(options); this.shadow=options.shadow; }
  async answer(sessionId,id,answers,source) {
    const admission=await this.prepareAnswer(sessionId,id,answers,source);
    if(admission.reused)return admission;
    return this.invoke({kind:"write",method:"coordinationDecisionAnswer"},
      [sessionId,id,answers,source,admission.questionRevision], () => this.shadow.ensure(admission.mainId));
  }
  recoverLegacy(mainId=null,after='') {
    return this.store.command("coordinationDecisionRecoverLegacyPage",[mainId,after]);
  }
}
installCoordinationMethods(CoordinationDecisionService,"decisions");
