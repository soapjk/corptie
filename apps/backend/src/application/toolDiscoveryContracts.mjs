const DOMAIN_PROFILES = Object.freeze({
  interaction: profile(["corptie-ui","progress","interactive message","交互式消息","记录卡"], "corptie_interaction_describe"),
  "integration-registry": profile(
    ["mcp", "MCP registration", "register MCP", "install MCP", "skill registration", "install skill", "注册 MCP", "安装 MCP", "注册 Skill", "安装技能", "集成管理"],
    "corptie_integration_list"
  ),
  artifacts: profile(
    ["artifact", "artifacts", "artifact management", "project artifact", "stage file", "deliver local file", "暂存文件", "大文件交付", "交付本地文件", "产物", "工件", "文档"],
    "corptie_artifact_search"
  ),
  mailbox: profile(["mailbox", "inbox", "信箱", "收件箱", "外来消息", "领取消息"], "corptie_mailbox_list"),
  collaboration: profile(
    [
      "collaboration", "channel", "peer session", "peer message", "send message", "@session",
      "task collaboration", "create task", "task management", "tasks", "collaboration-tasks",
      "创建任务", "新建任务", "创建Task", "新建Task", "子任务", "协作", "频道", "会话协作", "发送消息", "发消息", "@会话名"
    ],
    "corptie_collaboration_channel_open"
  ),
  "task-acceptance": profile(
    ["session acceptance", "acceptance", "bound session", "session scope", "验收", "会话验收", "会话范围", "绑定会话"],
    "corptie_session_get_bound"
  ),
  "project-code": profile(
    ["project code", "code search", "source snapshot", "代码", "代码搜索", "源码快照"],
    "corptie_project_code_search"
  ),
  workspace: profile(
    ["workspace", "worktree", "repository workspace", "工作区", "工作树", "仓库"],
    "corptie_list_workspaces"
  ),
  memory: profile(
    ["memory", "remember", "recall", "记忆", "记住", "回忆"],
    "corptie_memory_search"
  ),
  skills: profile(
    ["skill", "skills", "agent skill", "技能", "能力包"],
    "corptie_skill_search"
  ),
  "execution-checklist": profile(["execution checklist", "checklist", "checklist mode", "todo", "清单", "清单模式", "任务清单", "执行清单", "待办"], "corptie_execution_checklist_manage"),
  "scheduled-tasks": profile(
    [
      "scheduled-tasks", "scheduled task", "scheduled tasks", "automation", "automations",
      "schedule", "reminder", "long-running task", "background task", "background process",
      "process exit", "process completion", "completion wakeup", "wait for process",
      "自动化", "计划任务", "定时任务", "提醒", "长任务", "后台任务", "后台进程",
      "进程退出", "任务完成唤醒"
    ],
    "corptie_automations_create"
  ),
  platform: profile(
    ["platform", "platform administration", "Corptie administration", "role", "roles", "role management", "agent management", "角色", "角色管理", "平台", "平台管理"],
    "corptie_platform_capabilities"
  ),
  "project-chat": profile(
    ["project chat", "project context", "project agents", "work chat", "项目对话", "项目上下文", "项目成员"],
    "corptie_project_context"
  ),
  "context-read": profile(
    ["context read", "cross project reference", "reference project", "read session", "跨项目参考", "跨会话参考", "读取资料", "参考资料"],
    "corptie_context_search"
  )
});

const COMPATIBILITY = Object.freeze({
  corptie_scheduled_tasks_manage: Object.freeze({
    status: "compatibility",
    recommendedAlternative: "Use the operation-specific corptie_automations_* canonical tool.",
    fieldMappings: Object.freeze({
      "schedule_type.once": "schedule_type.at",
      "missed_policy.coalesce_once": "missed_policy.fireOnce"
    }),
    resultNormalization: "Automation responses expose automationId."
  })
});

const EXAMPLE_OVERRIDES = Object.freeze({
  corptie_child_auto_reclaim_set: Object.freeze({ worker_session_id:"session:example",enabled:true,request_key:"setting:example" }),
  corptie_child_reclaim: Object.freeze({ worker_session_ids:["session:example"], request_key:"reclaim:example" }),
  corptie_child_create: Object.freeze({ items: [{ title: "Child_task", role_id: "agent:example", text: "Implement the scoped change.", idempotency_key: "child:example" }] }),
  corptie_collaboration_tasks_create: Object.freeze({
    title:"Independent_task",agent_id:"agent:example",idempotency_key:"session:example"
  }),
  corptie_artifact_stage: Object.freeze({ filename: "report.html" }),
  corptie_artifact_create: Object.freeze({
    title: "report.html", mime_type: "text/html", idempotency_key: "report-create",
    source: { type: "file", file_id: "staging:00000000-0000-4000-8000-000000000001.html" }
  }),
  corptie_artifact_publish_version: Object.freeze({
    artifact_id: "artifact:example", reference_id: "artifact_reference:example",
    expected_resource_version: 1, expected_pinned_version: 1, idempotency_key: "report-revision",
    source: { type: "file", file_id: "staging:00000000-0000-4000-8000-000000000002.html" }
  }),
  corptie_artifact_materialize: Object.freeze({
    artifact_id: "artifact:example", version: 1, path: "artifacts/example.md"
  }),
  corptie_automations_create: Object.freeze({
    name: "One-time reminder",
    schedule_type: "after",
    delay_seconds: 60,
    message: "Reminder triggered"
  }),
  corptie_scheduled_tasks_manage: Object.freeze({
    action: "create",
    name: "One-time reminder",
    schedule_type: "after",
    delay_seconds: 60,
    message: "Reminder triggered"
  })
});

const READ_OPERATIONS = /(?:^|_)(?:get|list|search|read|discover|describe|capabilities|context|load)(?:_|$)/;

// The catalog knows exactly the Domains that exist right now. A retired id is
// never translated here: a persisted materialization row is the Session's
// intent store (`desiredDomains()` unions it back in on every Turn), so a read
// path that accepted old ids would keep every rename alive forever. Renames are
// rewritten into the stored intent once, by
// `store/migrations/retiredToolDomainRepair.mjs`, before any Turn is dispatched.
export function domainDiscoveryProfile(domainId) {
  return DOMAIN_PROFILES[domainId] ?? profile([domainId], null);
}

export function toolDiscoveryContract(entry, domainProfile = domainDiscoveryProfile(entry.domainId)) {
  const schema = entry.definition.inputSchema ?? { type: "object", properties: {}, additionalProperties: false };
  const compatibility = COMPATIBILITY[entry.canonicalName] ?? null;
  return Object.freeze({
    canonicalName: entry.canonicalName,
    description: entry.definition.description ?? "",
    aliases: entry.aliases,
    recommended: entry.canonicalName === domainProfile.recommendedTool,
    stability: compatibility?.status ?? "canonical",
    compatibility,
    sideEffect: entry.executionEffect === "read" ? false : sideEffect(entry.canonicalName),
    inputSchema: schema,
    fieldDescriptions: fieldDescriptions(schema),
    constraints: Object.freeze({
      required: Object.freeze([...(schema.required ?? [])]),
      conditional: Object.freeze([...(schema.allOf ?? [])]),
      alternatives: Object.freeze([...(schema.oneOf ?? schema.anyOf ?? [])])
    }),
    minimalExample: EXAMPLE_OVERRIDES[entry.canonicalName] ?? exampleForSchema(schema)
  });
}

export function searchableDomainText(domainId) {
  const value = domainDiscoveryProfile(domainId);
  return `${domainId} ${value.aliases.join(" ")}`;
}

function profile(aliases, recommendedTool) {
  return Object.freeze({ aliases: Object.freeze([...new Set(aliases)]), recommendedTool });
}

// Discovery metadata is code-owned and shared by Host/MCP search and turn context.
// It is not an execution grant or a second tool registry.
const CAPABILITY_SUMMARIES = Object.freeze({
  collaboration: "创建会话、委派子会话和发送协作消息。",
  "task-acceptance": "读取当前会话范围、记录集成版本和验收证据。",
  "execution-checklist": "保存执行清单、更新事项进度；Markdown 勾选列表不会创建清单卡片。",
  "scheduled-tasks": "Automation：定时、提醒、监控进程退出；不是普通 Task。",
  artifacts: "用 stage 暂存本地文件，由文件 ID 创建产物或发布新版本。管理文档与安全物化。",
  workspace: "仓库、Workspace、Worktree；保留当前会话绑定。"
});

export function normalizeDiscoveryText(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function parseDiscoveryIntent(intent) {
  const text = normalizeDiscoveryText(intent);
  const excludesAutomation = /(?:非|不要|不是|不需要)\s*(?:定时|计划|自动化)|\b(?:not|non)\s+(?:scheduled|automation)/u.test(text);
  const positive = text.replace(/(?:非|不要|不是|不需要)\s*(?:定时任务|计划任务|定时|计划|自动化)|\b(?:not|non)\s+(?:scheduled\s+tasks?|automation)/gu, " ");
  const automation = !excludesAutomation && /automation|scheduled|remind|schedule|process exit|进程.*(?:退出|结束)|提醒|定时|计划任务|自动化/u.test(positive);
  const create = /\b(?:create|new)\b|创建|新建/u.test(text);
  const task = /worker[-_ ]?sessions?|tasks?|任务|任务会话/u.test(text);
  const checklist = /\b(?:checklists?|todo|to do)\b|清单|待办/u.test(text);
  const channel = /channel|send message|发消息|发送.*消息|会话.*消息/u.test(text);
  const role = /\broles?\b|角色|agent management|管理.*agent|agent.*(?:管理|配置)/u.test(text);
  const stopwords = new Set(["the", "for", "with", "and", "current", "call", "tool", "in", "to", "a", "an", "of"]);
  return { text, terms: [...new Set(positive.split(/\s+/u).filter((term) => term.length > 1 && !stopwords.has(term)))],
    excludesAutomation, operation: channel ? "channel" : automation ? "automation" : checklist ? "checklist" : create && task ? "task-create" : role ? "role-management" : null };
}

export function rankDiscoveryCandidates(candidates, { intent = "", domainHint = "" } = {}) {
  const query = parseDiscoveryIntent(intent);
  const hint = normalizeDiscoveryText(domainHint);
  const ranked = candidates.map((candidate) => {
    const { name, definition = {}, domainId, aliases = [], preferred = false } = candidate;
    const normalizedName = normalizeDiscoveryText(name);
    const domainText = normalizeDiscoveryText(`${domainId} ${aliases.join(" ")}`);
    const parameters = Object.entries(definition.inputSchema?.properties ?? {})
      .map(([key, property]) => `${key} ${property.description ?? ""}`).join(" ");
    const haystack = normalizeDiscoveryText(`${name} ${definition.description ?? ""} ${parameters} ${domainText}`);
    const exact = Boolean(query.text && normalizedName === query.text);
    const aliasExact = query.text && (candidate.toolAliases ?? []).some((alias) => normalizeDiscoveryText(alias) === query.text);
    let score = exact ? 10_000 : aliasExact ? 5_000 : query.terms.filter((term) => haystack.includes(term)).length;
    if (!exact && aliases.some((alias) => {
      const text = normalizeDiscoveryText(alias);
      return text && query.text.includes(text);
    })) score += 1;
    if (!exact && !aliasExact) {
      if (name === "corptie_artifact_stage"
        && /暂存文件|大文件交付|交付本地文件|stage (?:a )?file|deliver (?:a )?local file/iu.test(intent)) score += 100;
      const childIntent = /子任务|child tasks?|subtasks?/iu.test(intent);
      if (childIntent && name === "corptie_child_deliver" && /交付|deliver/iu.test(intent)) score += 125;
      if (childIntent && name === "corptie_child_reclaim" && /回收|reclaim/iu.test(intent)) score += 125;
      if (childIntent && name === "corptie_child_instruct" && /指令|追加|instruct/iu.test(intent)) score += 125;
      if (query.operation === "checklist" && name === "corptie_execution_checklist_manage") score += 100;
      if (query.operation === "task-create" && name === "corptie_collaboration_tasks_create") score += 100;
      if (query.operation === "task-create" && name === "corptie_child_create"
        && /(?:child|subtask|子任务|批量|多个|[2-9二三四五六七八九十]\s*个)/iu.test(String(intent))) score += 120;
      if (query.operation === "channel" && name === "corptie_collaboration_channel_open") score += 100;
      if (query.operation === "automation" && name === "corptie_automations_create") score += 100;
      if (query.operation === "role-management" && name === "corptie_platform_agents_manage") score += 100;
      if ((query.excludesAutomation || query.operation === "task-create") && domainId === "scheduled-tasks") score = 0;
    }
    const hintMatched = Boolean(hint && (domainText.includes(hint) || normalizeDiscoveryText(domainId) === hint));
    // A hint can rank relevant tools, never hide an exact name or create relevance.
    if (score > 0 || !query.text) score += (hintMatched ? 0.5 : 0) + (preferred ? 0.25 : 0);
    return { ...candidate, score, exact, aliasExact: Boolean(aliasExact), hintMatched };
  }).filter(({ score }) => !query.text || score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return ranked.some(candidate => candidate.exact || candidate.aliasExact)
    ? ranked.filter(candidate => candidate.exact || candidate.aliasExact) : ranked;
}

export function buildCapabilityMap(domainDescriptors = []) {
  const lines = [];
  let bytes = 0;
  for (const domain of [...domainDescriptors].sort((a, b) => a.domainId.localeCompare(b.domainId))) {
    const summary = domain.domainId === "collaboration" && domain.canonicalToolNames
      && !domain.canonicalToolNames.includes("corptie_collaboration_tasks_create")
      ? "会话 Channel 通信；当前目录未声明 Task 创建入口。"
      : CAPABILITY_SUMMARIES[domain.domainId] ?? (domain.aliases ?? []).slice(0, 3).join(" / ");
    const line = `${domain.domainId}: ${summary}`.replace(/[\u0000-\u001f\u007f<>]/g, " ");
    const size = Buffer.byteLength(line + "\n");
    if (bytes + size > 3_000) break;
    lines.push(line);
    bytes += size;
  }
  return lines.join("\n");
}

function sideEffect(name) {
  return !READ_OPERATIONS.test(name.replace(/^corptie_/, ""));
}

function fieldDescriptions(schema) {
  return Object.freeze(Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, property]) => [
    name,
    property.description ?? `${name.replaceAll("_", " ")} input.`
  ])));
}

function exampleForSchema(schema, propertyName = null) {
  if (schema?.const !== undefined) return schema.const;
  if (Array.isArray(schema?.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Array.isArray(schema?.oneOf) && schema.oneOf.length > 0) return exampleForSchema(schema.oneOf[0], propertyName);
  if (Array.isArray(schema?.anyOf) && schema.anyOf.length > 0) return exampleForSchema(schema.anyOf[0], propertyName);
  const type = Array.isArray(schema?.type) ? schema.type.find((value) => value !== "null") : schema?.type;
  if (type === "object" || schema?.properties) {
    const result = {};
    addRequired(result, schema);
    const minimumProperties = Math.max(0, schema.minProperties ?? 0);
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      if (Object.keys(result).length >= minimumProperties) break;
      if (!Object.hasOwn(result, name)) result[name] = exampleForSchema(property, name);
    }
    for (const rule of schema.allOf ?? []) applyRule(result, rule, schema);
    return result;
  }
  if (type === "array") {
    return Array.from({ length: Math.max(1, schema.minItems ?? 0) }, () => exampleForSchema(schema.items ?? {}));
  }
  if (type === "integer" || type === "number") return Math.max(schema.minimum ?? 1, 1);
  if (type === "boolean") return true;
  const value = exampleString(propertyName, schema);
  return value.padEnd(schema.minLength ?? 0, "x").slice(0, schema.maxLength ?? Infinity);
}

function addRequired(target, schema, parent) {
  for (const name of schema.required ?? []) {
    if (!Object.hasOwn(target, name)) target[name] = exampleForSchema({ ...parent?.properties?.[name], ...schema.properties?.[name] }, name);
  }
}

function applyRule(target, rule, parent) {
  if (rule.if) {
    const selected = matchesSimple(target, rule.if) ? rule.then : rule.else;
    if (!selected) return;
    addRequired(target, selected, parent);
    const branch = selected.oneOf?.[0] ?? selected.anyOf?.[0];
    if (branch) addRequired(target, branch, parent);
    return;
  }
  const branch = rule.oneOf?.[0] ?? rule.anyOf?.[0];
  if (branch) addRequired(target, branch, parent);
  addRequired(target, rule, parent);
}

function matchesSimple(value, schema) {
  for (const name of schema.required ?? []) if (!Object.hasOwn(value, name)) return false;
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(value, name)) continue;
    if (property.const !== undefined && value[name] !== property.const) return false;
    if (property.enum && !property.enum.includes(value[name])) return false;
  }
  return true;
}

function exampleString(name, schema) {
  if (schema?.pattern === "^[a-f0-9]{64}$" || name?.includes("hash")) return "0".repeat(64);
  if (schema?.pattern?.includes("artifact_reference") || name === "reference_id") return "artifact_reference:example";
  if (schema?.pattern?.includes("artifact") || name === "artifact_id") return "artifact:example";
  if (name?.endsWith("worker_session_id") || name === "workerSessionId" || name === "targetWorkerSessionId") return "session:example";
  if (name?.includes("session_id") || name === "logicalSessionId") return "session:example";
  if (name === "projectId") return "project:example";
  if (name === "memory_id") return "memory:example";
  if (name === "automation_id") return "automation:example";
  if (name === "run_at" || name === "expires_at") return "2099-01-01T00:00:00.000Z";
  if (name === "idempotency_key" || name === "idempotencyKey") return "example-operation-1";
  if (name === "title") return "Example title";
  if (name === "name") return "Example name";
  if (name === "content") return "Example content";
  if (name === "reason") return "Example reason";
  if (name === "criterion") return "Example acceptance criterion";
  if (name === "summary") return "Reproducible verification passed";
  if (name === "reference") return "npm test";
  return "example";
}
