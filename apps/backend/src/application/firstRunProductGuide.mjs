import backendPackage from "../../package.json" with { type: "json" };
import { isPlatformAssistant } from "../utils/platformAssistantIdentity.mjs";

export const FIRST_RUN_GUIDE_TOOL = "corptie_product_guide_get";
export const FIRST_RUN_GREETING_SOURCE = "first-run-introduction";

export function firstRunGreetingId(sessionId) {
  return `first-run:introduction:v1:${sessionId}`;
}

export function isFirstRunAssistantCandidate(session) {
  return session?.sessionKind === "assistantChat" && Boolean(session.id)
    && !session.projectId && !session.taskId && isPlatformAssistant(session.agentId);
}

export function isFirstRunGreeting(sessionId, item) {
  return item?.id === firstRunGreetingId(sessionId) && item.type === "agentMessage"
    && item.source === FIRST_RUN_GREETING_SOURCE && item.bindingId == null;
}

export function firstRunGuideInstructions(hasGateway) {
  return [
    "For Corptie onboarding, give the next action in one or two sentences in the user's language. Ask for only the next required input. Offer to create a project from a repository URL, a folder on the Corptie host, or a goal for a new project. After creation, direct the user to the project discussion. Use the existing authorized operation when the user asks you to act and its inputs are ready. Report success only from its receipt. Expand the steps when asked.",
    hasGateway
      ? `For an unfamiliar product workflow, client-specific steps, or a capability limit, call ${FIRST_RUN_GUIDE_TOOL} through corptie_tool_call. Arguments: topic (first_steps, create_project, start_development), language (zh-Hans or en), optional client (macOS or iPad) and clientVersion. Pass only those fields, never the user's message or path. Reuse matching guidance already available in the turn. If there are no verified steps for the client's version, give the common next action or ask which client/version the user is using.`
      : "For client-specific steps, use only confirmed product facts and ask for the client details if needed."
  ].join(" ");
}

const topics = Object.freeze({
  first_steps: {
    "zh-Hans": "把仓库地址、Corptie 所在电脑的文件夹路径或你想做的事发给助理。",
    en: "Send the assistant a repository URL, a folder path on the Corptie host, or what you want to build."
  },
  create_project: {
    "zh-Hans": "已有文件夹可直接绑定。克隆仓库需要仓库地址和本机目标目录。从零开始需要选一个新目录。创建项目至少要有一个参与者。",
    en: "Bind an existing folder, or provide a repository URL and a new local destination to clone. For a new project from scratch, choose a new folder. Project creation needs at least one contributor."
  },
  start_development: {
    "zh-Hans": "打开项目讨论，告诉助理你想实现什么。想单独跟进一项工作时，可以明确要求创建任务。",
    en: "Open the project discussion and tell the assistant what you want to build. Ask to create a task when you want to track a piece of work separately."
  }
});

const clientSteps = Object.freeze({
  macOS: {
    "zh-Hans": "在新建会话页打开「选择项目」，选择「新建项目」，填写名称并选择工作区和参与者。",
    en: "On the new conversation screen, open the project picker and choose New Project. Enter a name and select a workspace and a contributor."
  },
  iPad: {
    "zh-Hans": "「新增项目」表单需要名称和至少一个参与者。要绑定文件夹或克隆仓库，可以把地址发给默认助理，由连接的 Mac 上的 Corptie 处理。",
    en: "The new project form asks for a name and at least one contributor. To bind a folder or clone a repository, send the address to the default assistant for Corptie on the connected Mac to handle."
  }
});

export function lookupFirstRunProductGuide(args) {
  const { topic, language, client, clientVersion } = args ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).some(key => !["topic", "language", "client", "clientVersion"].includes(key))
    || typeof topic !== "string" || !Object.hasOwn(topics, topic) || !["zh-Hans", "en"].includes(language)
    || (client !== undefined && (typeof client !== "string" || !Object.hasOwn(clientSteps, client)))
    || (clientVersion !== undefined && (!client || typeof clientVersion !== "string"
      || !/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][a-zA-Z0-9.-]{1,32})?$/.test(clientVersion)))) {
    throw Object.assign(new Error("Product guide arguments do not match the supported topic, language or client format."), {
      code: "TOOL_ARGUMENT_SCHEMA_INVALID", statusCode: 400, stage: "validate_arguments"
    });
  }

  const needsClientDetails = topic === "create_project" && client != null && clientVersion !== backendPackage.version;
  return {
    status: needsClientDetails ? "client_details_required" : "found",
    ...(needsClientDetails && { reasonCode: clientVersion ? "CLIENT_VERSION_NOT_COVERED" : "CLIENT_VERSION_REQUIRED" }),
    topic, guideRevision: 1, release: backendPackage.version, nextStep: topics[topic][language],
    ...(topic === "create_project" && {
      operationRef: { tool: "corptie_platform_projects_manage", action: "create" },
      requiredInputs: { bind: ["name", "contributorAgentIds", "directory.path"],
        clone: ["name", "contributorAgentIds", "directory.path", "git.url"],
        empty: ["name", "contributorAgentIds", "directory.path"] }
    }),
    ...(topic === "create_project" && client && !needsClientDetails && { clientSteps: clientSteps[client][language] })
  };
}
