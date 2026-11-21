export {WORK_CHAT_REPOSITORY_CHANGE_RULE} from "./workChatContextContract.mjs";

export class WorkChatContextService {
  constructor({store}={}) {
    if(typeof store?.readWorkChatContext!=="function")throw new TypeError("WorkChatContextService requires the asynchronous database port.");
    this.store=store;
  }
  build(workId,session=null) {
    return this.store.readWorkChatContext(workId,session?.id??session?.sessionId??null);
  }
}
