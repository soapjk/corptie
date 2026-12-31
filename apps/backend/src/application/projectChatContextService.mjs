export {PROJECT_CHAT_REPOSITORY_CHANGE_RULE} from "./projectChatContextContract.mjs";

export class ProjectChatContextService {
  constructor({store}={}) {
    if(typeof store?.readProjectChatContext!=="function")throw new TypeError("ProjectChatContextService requires the asynchronous database port.");
    this.store=store;
  }
  build(projectId, session = null, providerSwitch = null) {
    return this.store.readProjectChatContext(projectId, session?.id ?? session?.sessionId ?? null, providerSwitch);
  }
}
