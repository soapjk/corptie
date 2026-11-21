import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";

export class CoordinationDecisionService extends AsyncCoordinationPort {
  constructor(options) { super(options); this.shadow=options.shadow; }
  async answer(sessionId,id,answers,source) {
    const admission=await this.prepareAnswer(sessionId,id,answers,source);
    if(admission.reused)return admission;
    await this.shadow.readyRecipient(admission.mainId);
    return this.store.command("coordinationDecisionAnswer",[sessionId,id,answers,source,admission.questionRevision]);
  }
  recoverLegacy(mainId=null,after='') {
    return this.store.command("coordinationDecisionRecoverLegacyPage",[mainId,after]);
  }
}
installCoordinationMethods(CoordinationDecisionService,"decisions");
