// Installation receipts describe only the mutation performed, never guess a
// Session's current enabled/disabled state or introduce Role assignment steps.
const registrationUsage = Object.freeze({
  sessionActivation: "unchanged",
  usageGuidance: "Role assignment is not a prerequisite. Inspect the current Session capabilities and runtime availability; this receipt does not indicate whether activation is needed. If disabled, the user can enable it in the native Session capability panel. Do not activate it through a tool."
});

const text = { type: "string", minLength: 1 };
const source = {
  sourceType: { type: "string", enum: ["local", "git", "url"] }, source: text
};
const mcp = {
  name: text,
  transport: { type: "string", enum: ["http", "streamable-http", "sse", "stdio"] },
  authentication: { type: "string", enum: ["bearer"], description: "Set bearer when declared by the manifest. Saves the endpoint for later credential setup without probing or prompting." },
  url: text, command: text, cwd: text,
  args: { type: "array", maxItems: 32, items: { type: "string" } },
  installRequestId: { type: "string", format: "uuid" }
};
function tool(name, description, properties, required = []) {
  return { name, type: "function", deferLoading: false, description,
    inputSchema: { type: "object", additionalProperties: false, properties, required } };
}
export const integrationRegistryDynamicTools = Object.freeze([
  tool("corptie_integration_list", "List registered MCP Servers and Skills in Corptie. Installation and Session activation are separate. Role assignment is not a prerequisite for use. Inspect the current Session capabilities before recommending activation; registration alone does not establish whether a resource is enabled or callable.", {}),
  tool("corptie_mcp_register", "Register and verify an independent MCP Server in Corptie when the user requests installation. Use http (or streamable-http) for Streamable HTTP. For stdio, command and cwd must be absolute paths. Protocol headers are negotiated automatically. Do not put secrets in tool arguments; credentialed installations use the native MCP management UI. Returns the saved Server and its observed tools. Leaves Session activation unchanged. Role assignment is not a prerequisite; inspect the current Session capabilities and runtime availability before suggesting any next step. Only if it is disabled, direct the user to the native Session capability panel; do not enable it through a tool or infer that activation is missing from this receipt. Reuse installRequestId for retries.", mcp, ["name", "transport"]),
  tool("corptie_skill_discover", "Inspect a local directory, Git repository or public HTTPS ZIP URL for installable Skill packages before registration. URL sources must not contain credentials or query tokens. Returns candidates and sourceSubpath; does not install a Skill or change Session activation.", source, ["sourceType", "source"]),
  tool("corptie_skill_install_preview", "Check the selected Skill source for existing installations before installing. Does not register, update, merge or change Session activation. An existing source requires an explicit update; manifest equality does not establish package version equality.", {
    ...source, sourceSubpath: { type: "string" }
  }, ["sourceType", "source"]),
  tool("corptie_skill_duplicates_list", "List same-source duplicate Skill registrations. Read-only; never merge or remove installations without explicit user confirmation.", {}),
  tool("corptie_skill_install_operation_get", "Inspect a persisted Skill installation operation. An interrupted or repair_required operation must not be retried under a new request ID to bypass recovery.", { operationId: text }, ["operationId"]),
  tool("corptie_skill_install_operation_recover", "Repair an interrupted Skill activation only on an explicit user recovery request. Restores the committed managed package across configured Provider runtimes; never downloads a new version or changes assignments. Requires idle Sessions.", { operationId: text }, ["operationId"]),
  tool("corptie_skill_update", "Update one exact registered Skill only when the user requests an update. Preserves its Skill ID and Agent assignments. Do not use as an automatic fallback from a duplicate installation error.", {
    skillId: text, ...source, name: text, description: { type: "string" }, sourceSubpath: { type: "string" }, requestId: text, async: { type: "boolean", description: "Return an operation receipt immediately; poll corptie_skill_install_operation_get for completion." }
  }, ["skillId"]),
  tool("corptie_skill_register", "Install a complete Skill package into Corptie-managed storage from a local directory, Git repository or public HTTPS ZIP URL when the user requests installation. Use sourceSubpath from discovery for multiple candidates. Prefer async=true for remote sources and reuse requestId on retry; query the returned operationId until terminal. Bundled MCP descriptors are handled by the existing Skill installer. Leaves Session activation unchanged. Role assignment is not a prerequisite; inspect the current Session capabilities before suggesting any next step. Only if it is disabled, direct the user to the native Session capability panel. This receipt does not establish current availability or grant permission to activate it.", {
    ...source, name: text, description: { type: "string" }, sourceSubpath: { type: "string" }, requestId: text, async: { type: "boolean" }
  }, ["sourceType", "source"])
]);

export async function callIntegrationRegistryDynamicTool({ mcpRegistryService, skillRegistryService, onChanged }, input) {
  if (!input.metadata?.sessionId || !input.actorId) {
    throw Object.assign(new Error("Registration tools require an authenticated Session."), { code: "SESSION_AUTHENTICATION_REQUIRED" });
  }
  const definition = integrationRegistryDynamicTools.find((entry) => entry.name === input.tool);
  if (!definition) throw Object.assign(new Error("Unsupported registration tool."), { code: "HOST_TOOL_UNSUPPORTED" });
  const args = input.arguments ?? {};
  const schema = definition.inputSchema;
  if (!args || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).some((key) => !Object.hasOwn(schema.properties, key))
    || schema.required.some((key) => typeof args[key] !== "string" || !args[key].trim())
    || (args.sourceType != null && !["local", "git", "url"].includes(args.sourceType))
    || (args.authentication != null && args.authentication !== "bearer")
    || (args.async != null && typeof args.async !== "boolean")) {
    throw Object.assign(new Error("Invalid registration arguments; secrets must be configured through the native UI."), { code: "INVALID_INPUT" });
  }
  switch (input.tool) {
    case "corptie_integration_list":
      return { servers: await mcpRegistryService.list(), skills: await skillRegistryService.list() };
    case "corptie_mcp_register": {
      const server = await mcpRegistryService.register({ ...args,
        transport: args.transport === "streamable-http" ? "http" : args.transport });
      if (!server.idempotentReplay) onChanged?.("McpServerChanged", { action: "created", entity: server });
      return { server, ...registrationUsage,
        ...(server.lastCheckStatus === "authentication_required" ? {
          installationStatus: "authentication_required",
          nextAction: "请根据独立的 Skill 安装回执报告其状态。MCP 端点已保存，待填写凭证。稍后可前往「MCP 管理 → 对应服务 → 填写凭证」，提交后继续验证，无需重装。不要在聊天中索取 Key。工具列表尚未验证。"
        } : {}) };
    }
    case "corptie_skill_discover":
      return skillRegistryService.discover({ ...args, assist: false });
    case "corptie_skill_install_preview":
      return skillRegistryService.previewInstall(args);
    case "corptie_skill_duplicates_list":
      return skillRegistryService.duplicates();
    case "corptie_skill_install_operation_get":
      return await skillRegistryService.installationOperation(args.operationId);
    case "corptie_skill_install_operation_recover": {
      const operation = await skillRegistryService.recoverInstallation(args.operationId);
      onChanged?.("SkillChanged", { action: "recovered", entity: { skillId: operation.skillId } });
      return { operation };
    }
    case "corptie_skill_update": {
      const { skillId, ...changes } = args;
      if (args.async === true) return { operation: await skillRegistryService.submitInstallation({ ...changes, assist: false }, {
        skillId, onCompleted: (skill) => onChanged?.("SkillChanged", { action: "updated", entity: skill })
      }), assignmentsPreserved: true };
      const skill = await skillRegistryService.update(skillId, { ...changes, assist: false });
      if (!skill.idempotentReplay) onChanged?.("SkillChanged", { action: "updated", entity: skill });
      return { skill, assignmentsPreserved: true };
    }
    case "corptie_skill_register": {
      if (args.async === true) return { operation: await skillRegistryService.submitInstallation({ ...args, assist: false }, {
        onCompleted: (skill) => onChanged?.("SkillChanged", { action: "created", entity: skill })
      }), ...registrationUsage };
      const skill = await skillRegistryService.register({ ...args, assist: false });
      if (!skill.idempotentReplay) onChanged?.("SkillChanged", { action: "created", entity: skill });
      return { skill, ...registrationUsage };
    }
  }
}
