const triggerConditionalRules = Object.freeze([
  Object.freeze({
    if: { properties: { schedule_type: { enum: ["at", "once"] } }, required: ["schedule_type"] },
    then: { required: ["run_at"] }
  }),
  Object.freeze({
    if: { properties: { schedule_type: { const: "after" } }, required: ["schedule_type"] },
    then: { required: ["delay_seconds"] }
  }),
  Object.freeze({
    if: { properties: { schedule_type: { const: "interval" } }, required: ["schedule_type"] },
    then: { required: ["interval_seconds"] }
  }),
  Object.freeze({
    if: { properties: { schedule_type: { const: "condition" } }, required: ["schedule_type"] },
    then: { required: ["condition"] }
  }),
  Object.freeze({
    if: { properties: { schedule_type: { const: "processExit" } }, required: ["schedule_type"] },
    then: { required: ["process"] }
  })
]);

const expirationRule = { not: { required: ["expires_at", "expires_after_seconds"] } };
const createRequirements = {
  required: ["name", "schedule_type"],
  anyOf: [{ required: ["message"] }, { required: ["actions"] }]
};
const scheduledSessionTaskManageTool = Object.freeze({
    type: "function",
    name: "corptie_scheduled_tasks_manage",
    description: "Manage provider-neutral Corptie Automations（计划任务）for a Logical Session. For a non-interactive task expected to run longer than two minutes, start it as a background process, then create a processExit trigger for its PID or a read-only condition trigger so Automation wakes the Session instead of the model polling. processExit observes only and never starts or restarts the process. Create requires a concise name. Expiration is optional. Omit both expiration fields for indefinite intervals. Actor identity is injected by the Tool Host and permissions are rechecked before every run.",
    deferLoading: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["create", "get", "list", "update", "pause", "resume", "cancel", "run"], description: "Operation to perform on a 计划任务." },
        automation_id: { type: "string", minLength: 1, description: "Use automation_id from create or list. Required for all operations targeting one Automation." },
        logical_session_id: { type: "string", minLength: 1, description: "Optional target logical Session. Create defaults to the calling Agent's current logical Session. Never pass a Provider thread id." },
        name: { type: "string", minLength: 1, maxLength: 120 },
        message: {
          description: "Optional trigger message. When present, Automation queues exactly this message to the target Session when the trigger fires. Omit it when no Session message should be sent; do not duplicate it in actions.",
          oneOf: [
            { type: "string", minLength: 1 },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                text: { type: "string", minLength: 1 },
                type: { type: "string", minLength: 1 },
                payload: { type: "object", additionalProperties: true }
              },
              required: ["text"]
            }
          ]
        },
        schedule_type: { type: "string", enum: ["at", "after", "interval", "processExit", "condition", "once"], description: "Required for create. Use processExit after starting a known PID in the background; use condition for a read-only completion predicate. once is a compatibility alias for at." },
        run_at: { type: "string", description: "ISO-8601 first execution time. Required for once; optional for interval and condition." },
        delay_seconds: { type: "integer", minimum: 1, maximum: 31536000 },
        interval_seconds: { type: "integer", minimum: 1, description: "Fixed interval in seconds for interval tasks." },
        timezone: { type: "string" },
        expires_at: { type: ["string", "null"], description: "Optional ISO-8601 expiration time. On update, omit to keep the deadline or pass null to remove it. Mutually exclusive with expires_after_seconds." },
        expires_after_seconds: { type: "integer", minimum: 1, maximum: 315360000, description: "Optional seconds until expiration, measured from creation or update. Mutually exclusive with expires_at." },
        missed_policy: { type: "string", enum: ["skip", "fireOnce", "catchUp", "coalesce_once"] },
        actions: {
          type: "array", minItems: 1, maxItems: 15, description: "Optional supplemental effects. Message delivery is controlled only by the top-level message field.",
          items: {
            oneOf: [
              {
                type: "object", additionalProperties: false,
                properties: {
                  type: { const: "activateSession", description: "Activate the target Session without sending a message. Pass the top-level message when a Session Turn is required." }
                },
                required: ["type"]
              },
              {
                type: "object", additionalProperties: false,
                properties: {
                  type: { const: "localNotification" },
                  title: { type: "string" },
                  body: { type: "string", minLength: 1 }
                },
                required: ["type", "body"]
              }
            ]
          }
        },
        process: {
          type: "object", additionalProperties: false,
          properties: {
            pid: { type: "integer", minimum: 1, description: "PID of an already-running background process. Automation only observes this PID and never starts or restarts it." },
            poll_interval_seconds: { type: "integer", minimum: 1, maximum: 3600, description: "Seconds between host-side process checks; defaults to 5, so the model must not poll." },
            expected_start_time: { type: "string", description: "Optional ISO-8601 process start time used to reject PID reuse. Capture it when available before yielding the turn." }
          },
          required: ["pid"]
        },
        condition: {
          type: "object",
          additionalProperties: false,
          properties: {
            script: { type: "string", minLength: 1, description: "Read-only shell condition, for example test -f /absolute/path. Do not redirect, launch a process or mutate files. Exit 0 means satisfied; non-zero means keep polling. Remote checks are limited to /usr/bin/ssh with BatchMode=yes, a 1-60 second ConnectTimeout, and one quoted test -f/-e absolute path command." },
            check_interval_seconds: { type: "integer", minimum: 1, maximum: 86400, description: "Seconds between checks; defaults to 5." },
            timeout_seconds: { type: "integer", minimum: 1, maximum: 300, description: "Maximum duration of each check; defaults to 30." },
            working_directory: { type: "string", minLength: 1, description: "Optional absolute working directory." }
          },
          required: ["script"]
        },
        max_retries: { type: "integer", minimum: 0, maximum: 20 },
        max_concurrent_runs: { type: "integer", minimum: 1, maximum: 32 },
        max_catch_up_runs: { type: "integer", minimum: 1, maximum: 100 },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 86400 },
        backpressure_limit: { type: "integer", minimum: 1, maximum: 10000 },
        resource_version: { type: "integer", minimum: 1 },
        status: { type: "string", enum: ["active", "cancelled", "completed", "expired", "error"] }
      },
      required: ["action"],
      allOf: [{
        if: { properties: { action: { const: "create" } }, required: ["action"] },
        then: createRequirements
      }, {
        if: { properties: { action: { enum: ["get", "update", "pause", "resume", "cancel", "run"] } } },
        then: { required: ["automation_id"] }
      }, expirationRule, ...triggerConditionalRules]
    }
  });

const manageProperties = scheduledSessionTaskManageTool.inputSchema.properties;
const automationIdProperty = manageProperties.automation_id;
const automationToolActions = Object.freeze({
  corptie_automations_create: "create",
  corptie_automations_list: "list",
  corptie_automations_get: "get",
  corptie_automations_update: "update",
  corptie_automations_pause: "pause",
  corptie_automations_resume: "resume",
  corptie_automations_cancel: "cancel",
  corptie_automations_run_now: "run"
});
const automationActionTools = [
  ["corptie_automations_get", "get", "Get one authorized Automation by automation_id with Run stages, action results, routing data, and audit history."],
  ["corptie_automations_pause", "pause", "Pause an authorized Automation."],
  ["corptie_automations_resume", "resume", "Resume an authorized Automation that is in an error state."],
  ["corptie_automations_cancel", "cancel", "Cancel an authorized Automation while preserving its audit history."],
  ["corptie_automations_run_now", "run", "Run an authorized Automation immediately."]
].map(([name, action, description]) => Object.freeze({
  type: "function",
  name,
  description,
  ...(action === "get" && { executionEffect: "read" }),
  deferLoading: false,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { automation_id: automationIdProperty },
    required: ["automation_id"]
  }
}));

export const scheduledSessionTaskDynamicTools = Object.freeze([
  scheduledSessionTaskManageTool,
  Object.freeze({
    type: "function",
    name: "corptie_automations_create",
    description: "Create a provider-neutral Corptie Automation for this authenticated logical Session. Pass message only when the trigger must send a Session message; omit it otherwise. actions contains only supplemental activation or local-notification effects. For long non-interactive work, start the command in the background and use processExit or condition to wake the Session without model polling. processExit never starts or restarts the process; identify it with pid and, when available, expected_start_time. Expiration is optional. Omit both expiration fields unless a deadline is requested. An interval then repeats indefinitely. A one-time trigger still runs only once.",
    deferLoading: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: Object.fromEntries(Object.entries(manageProperties).filter(([name]) => ![
        "action", "automation_id", "status"
      ].includes(name))),
      required: createRequirements.required,
      allOf: [{ anyOf: createRequirements.anyOf }, expirationRule]
    }
  }),
  Object.freeze({
    type: "function",
    name: "corptie_automations_list",
    executionEffect: "read",
    description: "List Automations for this authenticated logical Session by default, optionally filtering by status.",
    deferLoading: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        logical_session_id: manageProperties.logical_session_id,
        status: manageProperties.status
      }
    }
  }),
  Object.freeze({
    type: "function",
    name: "corptie_automations_update",
    description: "Update mutable fields of an authorized Automation using its current resource_version.",
    deferLoading: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        automation_id: automationIdProperty,
        ...Object.fromEntries(Object.entries(manageProperties).filter(([name]) => ![
          "action", "automation_id", "logical_session_id", "schedule_type", "delay_seconds", "status"
        ].includes(name)))
      },
      required: ["automation_id", "resource_version"],
      allOf: [expirationRule]
    }
  }),
  ...automationActionTools
]);

export async function callScheduledSessionTaskDynamicTool(service, input = {}) {
  const rawArgs = input.arguments ?? {};
  const args = {
    ...rawArgs,
    action: automationToolActions[input.tool] ?? rawArgs.action,
    logical_session_id: rawArgs.logical_session_id ?? input.metadata?.logicalSessionId
  };
  const actor = { type: "session", id: input.metadata?.logicalSessionId, providerBindingId: input.metadata?.providerBindingId };
  switch (args.action) {
    case "create": return service.create(toTaskInput(args), actor);
    case "get": return service.get(required(args.automation_id, "automation_id"), actor);
    case "list": return { tasks: await service.list({ logicalSessionId: args.logical_session_id, status: args.status }, actor) };
    case "update": return service.update(required(args.automation_id, "automation_id"), toTaskPatch(args), actor);
    case "pause": return service.pause(required(args.automation_id, "automation_id"), actor);
    case "resume": return service.resume(required(args.automation_id, "automation_id"), actor);
    case "cancel": return service.cancel(required(args.automation_id, "automation_id"), actor);
    case "run": return service.runNow(required(args.automation_id, "automation_id"), actor);
    default: {
      const error = new Error(`Unsupported 计划任务 action: ${args.action}`);
      error.code = "INVALID_ACTION";
      throw error;
    }
  }
}

function toTaskInput(args) {
  required(args.name, "name");
  return {
    name: args.name,
    logicalSessionId: args.logical_session_id,
    ...(Object.hasOwn(args, "message") ? { message: args.message } : {}),
    scheduleType: args.schedule_type,
    runAt: args.run_at,
    delaySeconds: args.delay_seconds,
    intervalSeconds: args.interval_seconds,
    timezone: args.timezone,
    expiresAt: args.expires_at,
    expiresAfterSeconds: args.expires_after_seconds,
    missedPolicy: args.misfire_policy ?? args.missed_policy,
    actions: args.actions,
    process: toProcess(args.process),
    condition: toCondition(args.condition),
    maxRetries: args.max_retries,
    maxConcurrentRuns: args.max_concurrent_runs,
    maxCatchUpRuns: args.max_catch_up_runs,
    timeoutSeconds: args.timeout_seconds,
    backpressureLimit: args.backpressure_limit
  };
}

function toProcess(process) {
  if (process == null) return undefined;
  return {
    pid: process.pid,
    pollIntervalSeconds: process.poll_interval_seconds,
    expectedStartTime: process.expected_start_time
  };
}

function toTaskPatch(args) {
  const mappings = {
    message: "message",
    name: "name",
    actions: "actions",
    process: "process",
    run_at: "runAt",
    interval_seconds: "intervalSeconds",
    timezone: "timezone",
    expires_at: "expiresAt",
    expires_after_seconds: "expiresAfterSeconds",
    missed_policy: "missedPolicy",
    misfire_policy: "missedPolicy",
    condition: "condition",
    max_retries: "maxRetries",
    max_concurrent_runs: "maxConcurrentRuns",
    max_catch_up_runs: "maxCatchUpRuns",
    timeout_seconds: "timeoutSeconds",
    backpressure_limit: "backpressureLimit",
    resource_version: "resourceVersion"
  };
  const patch = Object.fromEntries(Object.entries(mappings)
    .filter(([source]) => Object.hasOwn(args, source))
    .map(([source, target]) => [target, args[source]]));
  if (Object.hasOwn(patch, "condition")) patch.condition = toCondition(patch.condition);
  if (Object.hasOwn(patch, "process")) patch.process = toProcess(patch.process);
  return patch;
}

function toCondition(condition) {
  if (condition == null) return undefined;
  return {
    script: condition.script,
    checkIntervalSeconds: condition.check_interval_seconds,
    timeoutSeconds: condition.timeout_seconds,
    workingDirectory: condition.working_directory
  };
}

function required(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text) return text;
  const error = new TypeError(`${field} is required.`);
  error.code = "INVALID_INPUT";
  throw error;
}
