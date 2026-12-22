import assert from "node:assert/strict";
import test from "node:test";
import { normalizeStoredItem } from "../src/store/storedTimelinePresentation.mjs";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { CHILD_TASK_RESULT_NOTICE_PREFIX } from "../src/utils/sessionEventPresentation.mjs";
import {
  automationTimelineItems,
} from "../src/utils/sessionEventPresentation.mjs";

test("the public receipt keeps the actual deadline, full literal instructions and action parameters without provider secrets", () => {
  const text = "只运行一次，06:05 起跳过。\n" + "keep line breaks\n".repeat(700) + "最后一行 **原文**";
  const payload = { detail: "raw ".repeat(2400), nested: { api_key: "credential" } };
  const task = {
    automationId: "task", name: "Reminder", timezone: "Asia/Shanghai",
    runAt: "2026-12-12T22:00:00.000Z", expiresAt: "2026-12-12T22:05:00.000Z", status: "active",
    policySpec: { misfire: "skip", executionOwner: "private-owner" }, maxRetries: 0, timeoutSeconds: 60,
    triggerSpec: { type: "at", at: "2026-12-12T22:00:00.000Z" }, leaseOwner: "private-owner",
    actions: [{ type: "queueSessionMessage", message: { type: "scheduled_session_message", text, payload } },
      { type: "notify", title: "Check", body: "password=credential" }]
  };
  const [item] = automationTimelineItems([{ eventId: "creation", type: "ScheduledSessionTaskCreated", payload: { task } }]);
  const message = publicClientMessage(item);
  const { plan, execution } = message.automationReceipt;
  assert.equal(execution, undefined);
  assert.equal(plan.message, text);
  assert.equal(plan.timezone, task.timezone);
  assert.equal(plan.runAt, task.runAt);
  assert.equal(plan.expiresAt, task.expiresAt);
  assert.equal(plan.misfire, "skip");
  assert.equal(plan.maxRetries, 0);
  assert.equal(plan.timeoutSeconds, 60);
  assert.deepEqual(plan.supplementalActions, [
    { type: "localNotification", title: "Check", text: "password=[REDACTED]" }
  ]);
  const original = JSON.parse(plan.original);
  assert.equal(original.expiresAt, task.expiresAt);
  assert.equal(original.message.payload.detail, payload.detail);
  assert.equal(original.message.payload.nested.api_key, "[REDACTED]");
  assert.equal(original.actions[1].title, "Check");
  assert.doesNotMatch(JSON.stringify(message), /credential|private-owner/);
  assert.equal(publicClientMessage({ ...item, type: "userMessage" }).automationReceipt, undefined);
});

test("receipts preserve indefinite notification-only schedules without synthesizing a trigger message", () => {
  const task = { automationId: "t", trigger: { type: "interval", intervalSeconds: 90 }, intervalSeconds: 90,
    message: { text: "Automation triggered" }, actions: [{ type: "notify", title: "Alert", body: "Actual notification" }] };
  const [item] = automationTimelineItems([{ eventId: "c", type: "ScheduledSessionTaskCreated", payload: { task } }]);
  const { plan } = publicClientMessage(item).automationReceipt;
  assert.equal(plan.message, null);
  assert.deepEqual(plan.supplementalActions, [
    { type: "localNotification", title: "Alert", text: "Actual notification" }
  ]);
  assert.equal(plan.expiresAt, null);
  assert.equal(JSON.parse(plan.original).expiresAt, null);
  assert.deepEqual(JSON.parse(plan.original).actions, task.actions);
  assert.doesNotMatch(JSON.stringify(item), /Automation triggered/);
});

test("receipt actions project display text only and never repeat the main message", () => {
  const task = { automationId: "actions", actions: [
    { type: "queueSessionMessage", message: { text: "Main" } },
    { type: "activateSession" },
    { type: "localNotification", title: "Check", body: "Line one\nLine two" },
    { type: "queueSessionMessage", message: { text: "Follow up", payload: { raw: "internal" } } }
  ] };
  const [item] = automationTimelineItems([{ eventId: "a", type: "ScheduledSessionTaskCreated", payload: { task } }]);
  const { plan } = publicClientMessage(item).automationReceipt;
  assert.equal(plan.message, "Main");
  assert.deepEqual(plan.supplementalActions, [
    { type: "activateSession" },
    { type: "localNotification", title: "Check", text: "Line one\nLine two" },
    { type: "queueSessionMessage", text: "Follow up" }
  ]);
  const legacy = structuredClone(item);
  delete legacy.automationReceipt.plan.supplementalActions;
  assert.deepEqual(publicClientMessage(legacy).automationReceipt.plan.supplementalActions, plan.supplementalActions);
  assert.equal(legacy.automationReceipt.plan.supplementalActions, undefined);
  legacy.automationReceipt.plan.original = "invalid archived JSON";
  assert.equal(publicClientMessage(legacy).automationReceipt.plan.message, "Main");
});

test("condition labels use only known file tests and never expose script text or paths", () => {
  for (const [script, kind] of [
    ['test -f "/private/project files/verify1.done"', "verificationMarker"],
    ["test -f 'job.done'", "completionMarker"],
    ["test -f /tmp/ready", "fileExists"],
    ["test -f /tmp/verify1.done && echo matched", "custom"],
    ['test -f "$WORKDIR/verify.done"', "custom"],
    ["echo ok", "custom"]
  ]) {
    const task = { automationId: "watch", trigger: { type: "condition", condition: { script, checkIntervalSeconds: 8 } } };
    const [item] = automationTimelineItems([{ eventId: "c", type: "ScheduledSessionTaskCreated", payload: { task } }]);
    const message = publicClientMessage(item);
    const { original, ...display } = message.automationReceipt.plan;
    assert.equal(display.conditionKind, kind);
    assert.equal(message.automationConditionCheckIntervalSeconds, 8);
    assert.equal(JSON.parse(original).trigger.condition.script, script);
    assert.doesNotMatch(JSON.stringify(display), /private|verify|job\.done|\/tmp|WORKDIR|echo/);
    const legacy = structuredClone(item);
    delete legacy.automationReceipt.plan.conditionKind;
    assert.equal(publicClientMessage(legacy).automationReceipt.plan.conditionKind, kind);
    assert.equal(legacy.automationReceipt.plan.conditionKind, undefined);
    legacy.automationReceipt.plan.original = "not JSON";
    assert.equal(publicClientMessage(legacy).automationReceipt.plan.conditionKind, undefined);
  }
});

test("run receipts carry raw condition, stage, failure and retry information without routing metadata", () => {
  const task = { automationId: "t", name: "Watch", trigger: { type: "condition", condition: { script: "echo ok" } },
    message: { text: "Do this" } };
  const run = { runId: "r", status: "failed", errorCode: "DENIED", errorMessage: "First line\nSecond line",
    conditionResult: { state: "matched", message: "Actual trigger", stdout: "raw output", exitCode: 0 },
    providerSessionId: "private-routing", stages: [{ name: "routing", at: "start", status: "completed",
      details: { bindingId: "private-routing" } }], actionResults: [{ type: "notify", status: "requested" }] };
  const [item] = automationTimelineItems([{ eventId: "f", type: "ScheduledSessionRunFailed",
    payload: { task, run, willRetry: false, operation: { text: "private-routing" } } }]);
  const { execution, plan } = publicClientMessage(item).automationReceipt;
  assert.equal(execution.status, "failed");
  assert.equal(execution.triggerMessage, "Actual trigger");
  assert.equal(execution.errorMessage, run.errorMessage);
  assert.equal(JSON.parse(plan.original).trigger.condition.script, "echo ok");
  const record = JSON.parse(execution.original);
  assert.equal(record.willRetry, false);
  assert.deepEqual(record.conditionResult, run.conditionResult);
  assert.deepEqual(record.actionResults, run.actionResults);
  assert.equal(record.stages[0].name, "routing");
  assert.doesNotMatch(execution.original, /private-routing/);
});

test("expiry and observer errors get explicit receipts even when no run was allocated", () => {
  const task = { automationId: "t", status: "expired" };
  const [expired, observer] = automationTimelineItems([
    { eventId: "e", type: "ScheduledSessionTaskExpired", createdAt: "end", payload: { task } },
    { eventId: "o", type: "ScheduledSessionRunFailed", payload: { task: { ...task, status: "error" },
      errorCode: "CONDITION_SCRIPT_TIMEOUT", errorMessage: "timed out", willRetry: false } }
  ]).map(publicClientMessage);
  assert.equal(expired.automationReceipt.execution.status, "expired");
  assert.equal(expired.automationReceipt.execution.completedAt, "end");
  assert.equal(observer.automationReceipt.execution.status, "failed");
  assert.equal(observer.automationReceipt.execution.errorCode, "CONDITION_SCRIPT_TIMEOUT");
});

test("unnamed automation leaves localization to clients without changing an explicit Automation title", () => {
  const make = name => automationTimelineItems([{type: "ScheduledSessionTaskCreated", eventId: "e",
    payload: {task: {automationId: "task", ...(name === undefined ? {} : {name})}}}])[0];
  assert.equal(make(undefined).automationName, null);
  assert.equal(make("Automation").automationName, "Automation");
});

test("Automation creation projects a user-facing card without internal event or run metadata", () => {
  const [item] = automationTimelineItems([{
    eventId: "event:create",
    sequence: 21,
    type: "ScheduledSessionTaskCreated",
    createdAt: "2026-08-24T00:56:04.649Z",
    source: { type: "scheduled_session_task", automationId: "scheduled_task:b2" },
    payload: { task: {
      automationId: "scheduled_task:b2",
      name: "Shadow exit monitor",
      status: "active",
      lastRunId: null,
      lastRunStatus: null,
      trigger: { type: "processExit", process: { pollIntervalSeconds: 5 } },
      scheduleType: "process",
      expiresAt: "2026-08-25T00:56:04.649Z",
      message: { type: "automation_event", text: "Inspect the stopped process." }
    } }
  }]);

  assert.equal(item.type, "automationEvent");
  assert.equal(item.presentationRole, "automation");
  assert.equal(item.automationId, "scheduled_task:b2");
  assert.equal(item.automationName, "Shadow exit monitor");
  assert.equal(item.automationTriggerType, "processExit");
  assert.equal(item.automationEventType, "ScheduledSessionTaskCreated");
  assert.equal(item.automationEventOccurredAt, "2026-08-24T00:56:04.649Z");
  assert.equal(item.automationProcessPollIntervalSeconds, 5);
  assert.equal(item.automationExpiresAt, "2026-08-25T00:56:04.649Z");
  assert.equal(item.automationRunId, null);
  assert.equal(item.automationEventSource, undefined);
  assert.equal(item.createdAt, "2026-08-24T00:56:04.649Z");
  assert.equal(JSON.stringify(item).includes("81987e95-5beb-4740-9326-6d072362b182"), false);
});

test("Automation queued cards carry stable run identity and state", () => {
  const [item] = automationTimelineItems([{
    eventId: "event:run",
    sequence: 22,
    type: "ScheduledSessionRunQueued",
    createdAt: "2026-08-24T01:56:05.000Z",
    source: { type: "scheduled_session_task", automationId: "scheduled_task:3662" },
    payload: {
      task: {
        automationId: "scheduled_task:3662", name: "One-hour review", trigger: { type: "after", delaySeconds: 3600 },
        scheduleType: "once", runAt: "2026-08-24T01:56:04.000Z", expiresAt: "2026-08-25T01:56:04.000Z"
      },
      run: { runId: "scheduled_run:one", triggerKind: "scheduled", status: "queued", queuedAt: "2026-08-24T01:56:04.500Z" }
    }
  }]);

  assert.equal(item.sourceType, "automation");
  assert.equal(item.automationRunId, "scheduled_run:one");
  assert.equal(item.id, "automation-run:scheduled_run:one");
  assert.equal(item.automationRunStatus, "queued");
  assert.equal(item.automationTriggerType, "after");
  assert.equal(item.automationEventOccurredAt, "2026-08-24T01:56:04.500Z");
  assert.notEqual(item.presentationRole, "collaboration");
});

test("unlinked legacy events only retain the existing created, due and queued cards", () => {
  const eventTypes = [
    "ScheduledSessionTaskCreated", "ScheduledSessionTaskDue", "ScheduledSessionRunQueued",
    "ScheduledSessionRunStarted", "ScheduledSessionRunCompleted", "ScheduledSessionRunFailed",
    "ScheduledSessionTaskCancelled", "ScheduledSessionTaskExpired", "ScheduledSessionRunMissed"
  ];
  const items = automationTimelineItems(eventTypes.map((type, index) => ({
    eventId: `event:${index}`, type, createdAt: "2026-08-24T00:00:00.000Z",
    payload: { task: { automationId: "scheduled_task:one", name: "One", message: { text: "Run it" } } }
  })));
  assert.deepEqual(items.map((item) => item.automationEventType), [
    "ScheduledSessionTaskCreated", "ScheduledSessionTaskDue", "ScheduledSessionRunQueued"
  ]);
});

test("every lifecycle event updates one run identity without duplicating instruction text", () => {
  const states = [["WorkerSessionDue", "pending"], ["RunQueued", "queued"], ["RunStarted", "running"],
    ["RunCompleted", "completed"], ["RunFailed", "failed"], ["RunCancelled", "cancelled"]];
  const items = states.map(([event, status], i) => automationTimelineItems([{
    eventId: `e:${i}`, type: `ScheduledSession${event}`, createdAt: `event:${i}`,
    payload: {task: {automationId: "task", name: "Keep name", message: {text: "private instruction"}},
      run: {runId: "run", status, createdAt: "original"}}
  }])[0]);
  assert.deepEqual(new Set(items.map(item => item.id)), new Set(["automation-run:run"]));
  assert.ok(items.every(item => item.text === "" && item.presentationText === "" && item.createdAt === "original"));
  assert.deepEqual(items.map(item => item.automationRunStatus), states.map(([, status]) => status));
  const [resolved] = automationTimelineItems([{eventId: "old", type: "ScheduledSessionRunQueued",
    payload: {task: {automationId: "task"}, run: {runId: "run", status: "queued"}}}],
    {resolveRun: () => ({runId: "run", status: "completed", createdAt: "original"})});
  assert.equal(resolved.automationRunStatus, "completed");
});

test("mailbox child results receive a read-only special-card projection on every Provider", () => {
  const text = `${CHILD_TASK_RESULT_NOTICE_PREFIX}请读取权威状态。\n${JSON.stringify([
    {dispatchId: "dispatch:one", targetWorkerSessionId: "task:one", status: "completed", resultExcerpt: "实现完成"},
    {dispatchId: "dispatch:two", status: "failed", errorMessage: "检查失败"}
  ])}`;
  for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
    const item = {id: "mailbox-event:one", type: "userMessage", text, presentationRole: null,
      rawMetadataJSON: JSON.stringify({sourceChannel: "mailbox_event", userMessageStatus: "processing"})};
    const original = structuredClone(item);
    const projected = normalizeStoredItem(item, provider);
    assert.equal(projected.presentationRole, "system_event");
    assert.equal(projected.systemEventKind, "child_task_result");
    assert.equal(projected.systemEventSource, "task_coordination");
    assert.match(projected.presentationText, /2 个子任务/);
    assert.match(projected.presentationText, /已完成/);
    assert.match(projected.presentationText, /执行失败/);
    assert.ok(!projected.presentationText.includes("dispatchId"));
    assert.ok(!projected.presentationText.includes("请读取权威状态"));
    assert.equal(projected.text, text);
    assert.deepEqual(item, original);
    assert.equal(normalizeStoredItem({...item, rawMetadataJSON: JSON.stringify({sourceChannel: "desktop"})}, provider).presentationRole, null);
    assert.equal(normalizeStoredItem({...item, presentationRole: "collaboration"}, provider).presentationRole, "collaboration");
  }
});

test("child report previews remain bounded and Unicode-safe; malformed reports stay special notices", () => {
  const item = {id: "mailbox-event:many", type: "userMessage", sourceChannel: "mailbox_event"};
  const reports = Array.from({length: 12}, (_, index) => ({dispatchId: `dispatch:${index}`, status: "completed",
    resultExcerpt: "A".repeat(239) + "👨‍👩‍👧‍👦".repeat(200)}));
  const projected = normalizeStoredItem({...item, text: `${CHILD_TASK_RESULT_NOTICE_PREFIX}\n${JSON.stringify(reports)}`});
  assert.match(projected.presentationText, /另有 4 个/);
  assert.ok(projected.presentationText.length < 3000);
  assert.ok(projected.presentationText.isWellFormed());
  const invalid = normalizeStoredItem({...item, text: `${CHILD_TASK_RESULT_NOTICE_PREFIX}\nnot json`});
  assert.equal(invalid.systemEventKind, "child_task_result");
  assert.ok(!invalid.presentationText.includes("not json"));
  assert.equal(normalizeStoredItem({...item, text: "ordinary mailbox message"}).presentationRole, undefined);
});

test("scheduled trigger messages use the Automation card without changing their execution payload", () => {
  const item = {id: "scheduled", type: "userMessage", text: "执行任务", status: "running", presentationRole: null,
    rawMetadataJSON: JSON.stringify({sourceChannel: "scheduled_session_task", messageOrigin: "scheduled_task",
      automationId: "automation:one", automationRunId: "run:one", automationName: "定时检查"})};
  const original = structuredClone(item);
  const projected = normalizeStoredItem(item, "claude-sdk");
  assert.equal(projected.presentationRole, "automation");
  assert.equal(projected.automationRunId, "run:one");
  assert.equal(projected.automationRunStatus, "running");
  assert.equal(projected.text, "执行任务");
  assert.deepEqual(item, original);
  assert.equal(normalizeStoredItem({...item, presentationRole: "automation", automationEventType: "existing"}).automationEventType, "existing");
});
