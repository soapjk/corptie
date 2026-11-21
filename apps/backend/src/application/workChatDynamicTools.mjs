import {knowledgeCommand} from "./knowledgeCommandPort.mjs";
function tool(name, description, properties = {}, required = []) {
  return Object.freeze({
    type: "function",
    name,
    description,
    deferLoading: false,
    inputSchema: { type: "object", properties, required, additionalProperties: false }
  });
}

const id = (description) => ({ type: "string", minLength: 1, description });
export const workChatDynamicTools = Object.freeze([
  tool("corptie_work_context", "Read the current Work Chat scope. Mutating Task operations use the strict corptie_collaboration_tasks_* Session-scoped tools."),
  tool("corptie_work_agents_list", "List contributor Roles in this Work (legacy agents wire name). Roles are configuration resources, never actors; discover actual receiving Sessions before routing collaboration.")
]);

export function callWorkChatDynamicTool(service, input = {}) {
  if (!service) throw coded("WORK_CHAT_UNAVAILABLE", "Work Chat operations are unavailable.");
  return service.execute(input);
}

export class WorkChatOperationService {
  constructor({store,contextService,workSessionStartApplicationService}={}) {
    if(typeof store?.readWorkChatOperation!=="function"||typeof store?.command!=="function"||!contextService||typeof workSessionStartApplicationService?.start!=="function")throw new TypeError("Work Chat operations require named asynchronous database and startup ports.");
    Object.assign(this,{store,contextService,workSessionStartApplicationService});
  }
  async execute(input={}) {
    const metadata=Object.fromEntries(Object.entries(input.metadata??{}).filter(([key,value])=>['sessionId','logicalSessionId','providerBindingId','workId'].includes(key)&&value!=null));
    const args=input.arguments??{},tool=input.tool;
    if(tool==='corptie_work_update'||tool==='corptie_work_tasks_manage'&&['update','delete'].includes(args.action))
      return knowledgeCommand(this.store,'mutateWorkChatOperation',[metadata,tool,args]);
    const prepared=await this.store.readWorkChatOperation(metadata,tool,args);
    if(tool==='corptie_work_context')return prepared.context;
    if(tool==='corptie_work_task_start')return this.workSessionStartApplicationService.start(prepared);
    return prepared;
  }
}
function coded(code,message){return Object.assign(new Error(message),{code});}
