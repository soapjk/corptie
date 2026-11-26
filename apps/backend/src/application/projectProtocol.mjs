// Translate only route segments and protocol fields. Entity IDs and user content are opaque.
export function projectRequestPath(path) {
  if (path === "/internal/work-chat/tool") return "/internal/project-chat/tool";
  if (/^\/sessions\/[^/]+\/project-worktrees(?:\/|$)/.test(path)) {
    return path.replace(/^(\/sessions\/[^/]+)\/project-worktrees/, "$1/repository-worktrees");
  }
  if (/^\/projects\/[^/]+\/(?:workspaces|development-service|works)(?:\/|$)/.test(path)) {
    return path.replace(/^\/projects\//, "/repositories/").replace(/^(\/repositories\/[^/]+)\/works(?=\/|$)/, "$1/projects");
  }
  return path.replace(/^(\/(?:client\/v1\/)?(?:resources\/)?)works(?=\/|$)/, "$1projects");
}

export function projectRequestFields(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  for (const [legacy, canonical] of [["workId", "projectId"], ["work_id", "project_id"],
    ["target_work_id", "target_project_id"], ["source_work_id", "source_project_id"],
    ["targetWorkId", "targetProjectId"], ["sourceWorkId", "sourceProjectId"], ["work", "project"]]) {
    if (!Object.hasOwn(value, legacy)) continue;
    if (Object.hasOwn(value, canonical) && value[canonical] !== value[legacy]) {
      throw Object.assign(new Error("Conflicting project fields."), { code: "INVALID_PROJECT_COMMAND", statusCode: 400 });
    }
    value[canonical] = value[legacy];
    delete value[legacy];
  }
  if (value.visibility === "work_private") value.visibility = "project_private";
  if (value.sessionKind === "workChat") value.sessionKind = "projectChat";
  for (const key of ["scope", "ownerType", "targetType", "artifactDisposition"]) {
    if (value[key] === "work") value[key] = "project";
  }
  return value;
}

export function projectRequestURL(url, response) {
  const path = url.pathname;
  const canonical = projectRequestPath(path);
  if (path !== canonical) {
    if (response) oldProjectRoutes.set(response, canonical.startsWith("/repositories/") || path.includes("/project-worktrees")
      ? "repository" : "project");
    url.pathname = canonical;
  }
  if (url.searchParams.has("workId") && !url.searchParams.has("projectId")) {
    url.searchParams.set("projectId", url.searchParams.get("workId"));
    url.searchParams.delete("workId");
  }
  return url;
}

const oldProjectRoutes = new WeakMap();


// Only traverse known protocol envelopes. Metadata and message bodies belong to their producers.
export function projectResponseFields(response, value) {
  const route = oldProjectRoutes.get(response);
  if (!route) return value;
  const containers = new Set(["project", "projects", "repository", "inventory", "artifacts", "artifact",
    "task", "tasks", "session", "sessions", "items", "latestRun", "result", "entity", "run", "runs", "entityResult", "discussionResult", "projectChat"]);
  const fields = new Map(Object.entries({ project: "work", projects: "works", projectId: "workId", project_id: "work_id",
    projectChat: "workChat", projectName: "workName", projectTitle: "workTitle", projectDescription: "workDescription",
    targetProjectId: "targetWorkId", sourceProjectId: "sourceWorkId", inventory: "project",
    ...(route === "repository" ? { repositoryId: "projectId", repository: "project" } : {}) }));
  function legacy(entity, container) {
    if (Array.isArray(entity)) return entity.map(item => legacy(item, container));
    if (!entity || typeof entity !== "object") return entity;
    const result = {};
    for (const [key, original] of Object.entries(entity)) {
      const oldKey = container === "inventory" && key === "repositoryId" ? key : fields.get(key) ?? key;
      let item = containers.has(key) ? legacy(original, key) : original;
      if (key === "kind" && typeof item === "string") item = item.replace(/^project_/, "work_").replace(/^open_project_discussion$/, "open_work_discussion");
      if (key === "sessionKind" && item === "projectChat") item = "workChat";
      if (key === "scope" && item === "project") item = "work";
      if (key === "visibility" && item === "project_private") item = "work_private";
      Object.defineProperty(result, oldKey, { value: item, enumerable: true, configurable: true });
    }
    return result;
  }
  return legacy(value);
}

const oldToolNames = new Map([
  ["corptie_work_context", "corptie_project_context"],
  ["corptie_work_agents_list", "corptie_project_agents_list"],
  ["corptie_platform_works_manage", "corptie_platform_projects_manage"]
]);

// Resolve aliases before the normal catalog, applied-domain, and authenticated Session checks.
export function projectToolInvocation(input, gateway) {
  const wrapped = input.tool === gateway;
  const name = wrapped ? input.arguments?.tool : input.tool;
  if (typeof name !== "string") return input;
  const tool = oldToolNames.get(name) ?? name;
  const args = wrapped ? input.arguments?.arguments : input.arguments;
  let fields = args;
  if (/^corptie_(platform_|context_|sessions_discover$|collaboration_)/.test(tool) && args
      && ["work_id", "target_work_id", "source_work_id"].some(key => Object.hasOwn(args, key))) {
    fields = projectRequestFields({ ...args });
  }
  if (tool === name && fields === args) return input;
  return wrapped ? { ...input, arguments: { ...input.arguments, tool, arguments: fields } }
    : { ...input, tool, arguments: fields };
}
