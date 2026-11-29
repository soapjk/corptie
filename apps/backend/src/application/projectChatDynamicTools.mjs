import {knowledgeCommand} from "./knowledgeCommandPort.mjs";
function tool(name, description, properties = {}, required = []) {
  return Object.freeze({
    type: "function",
    name,
    executionEffect: "read",
    description,
    deferLoading: false,
    inputSchema: { type: "object", properties, required, additionalProperties: false }
  });
}

const id = (description) => ({ type: "string", minLength: 1, description });
export const projectChatDynamicTools = Object.freeze([
  tool("corptie_project_context", "Read the current Project Chat scope. Mutating Task operations use the strict corptie_collaboration_tasks_* Session-scoped tools."),
  tool("corptie_project_agents_list", "List contributor Roles in this Project (legacy agents wire name). Roles are configuration resources, never actors; discover actual receiving Sessions before routing collaboration.")
]);

export function callProjectChatDynamicTool(service, input = {}) {
  if (!service) throw coded("PROJECT_CHAT_UNAVAILABLE", "Project Chat operations are unavailable.");
  return service.execute(input);
}

export class ProjectChatOperationService {
  constructor({store,contextService,projectSessionStartApplicationService}={}) {
    if(typeof store?.readProjectChatOperation!=="function"||typeof store?.command!=="function"||!contextService||typeof projectSessionStartApplicationService?.start!=="function")throw new TypeError("Project Chat operations require named asynchronous database and startup ports.");
    Object.assign(this,{store,contextService,projectSessionStartApplicationService});
  }
  async execute(input={}) {
    const metadata=Object.fromEntries(Object.entries(input.metadata??{}).filter(([key,value])=>['sessionId','logicalSessionId','providerBindingId','projectId'].includes(key)&&value!=null));
    const args=input.arguments??{},tool=input.tool;
    if(tool==='corptie_project_update'||tool==='corptie_project_tasks_manage'&&['update','delete'].includes(args.action))
      return knowledgeCommand(this.store,'mutateProjectChatOperation',[metadata,tool,args]);
    const prepared=await this.store.readProjectChatOperation(metadata,tool,args);
    if(tool==='corptie_project_context')return prepared.context;
    if(tool==='corptie_project_task_start')return this.projectSessionStartApplicationService.start(prepared);
    return prepared;
  }
}
function coded(code,message){return Object.assign(new Error(message),{code});}
