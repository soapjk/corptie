import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AsyncCoordinationPort, installCoordinationMethods } from "./asyncCoordinationServices.mjs";

const execute = promisify(execFile);
const fail = (code, statusCode = 409) => { throw Object.assign(new Error(code), { code, statusCode }); };
export const VERIFICATION_LIMITATION = "仅约束统一验证入口；Provider 原生 Shell 和其他执行通道仍可绕过预算。";
const dataContext = context => ({ metadata: context?.metadata, binding: context?.binding });

// Process lifetime and live Tool Host authorization remain on the host. Every
// budget decision, including final admission after cwd resolution, is atomic
// in the central writer. No database connection or callback crosses this port.
export class VerificationBudgetService extends AsyncCoordinationPort {
  constructor({ store, workingDirectory, interrupt = async () => {}, run = execute, readOnly = false }) {
    super({ store });
    Object.assign(this, { workingDirectory, interrupt, run, readOnly });
    this.active = new Map();
  }
  writable() { if (this.readOnly) fail("DEVELOPMENT_PREVIEW_READ_ONLY", 403); }
  cancelSession(sessionId) {
    for (const entry of this.active.values()) if (entry.sessionId === sessionId) entry.controller.abort();
  }
  async recover(){
    let after="",processed=0;
    do{const page=await this.store.command("verificationBudgetRecover",[{after}]);processed+=page.processed;after=page.nextCursor;}while(after);
    return processed;
  }
  cancelProcess(instructionId) { this.active.get(instructionId)?.controller.abort(); }
  current(context) { return this.store.query("verificationBudgetCurrent", [dataContext(context)]); }
  inspect(context, input = {}) { return this.store.query("verificationBudgetInspect", [dataContext(context), input]); }
  async execute(context, input) {
    this.writable();
    if (input.developmentComplete !== true) fail("DEVELOPMENT_NOT_FINISHED");
    const commands = input.commands, timeoutSeconds = input.timeoutSeconds ?? 120;
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) fail("VERIFICATION_TIMEOUT_INVALID", 400);
    if (!Array.isArray(commands) || !commands.length || commands.length > 20) fail("VERIFICATION_COMMANDS_INVALID", 400);
    for (const command of commands) {
      if (!command || typeof command.file !== "string" || !command.file.trim() || !Array.isArray(command.args)
        || command.args.some(arg => typeof arg !== "string" || arg.length > 16000)) fail("VERIFICATION_COMMANDS_INVALID", 400);
    }
    const executionId = input.executionId;
    if (typeof executionId !== "string" || !executionId.trim() || executionId.length > 512) fail("VERIFICATION_ID_INVALID", 400);
    const scope = await this.current(dataContext(context));
    const cwd = await this.workingDirectory(scope.executorSessionId);
    // The capability/credential owner is live host state and cannot be replaced
    // by a stale boolean in a database request.
    const revalidated = await context.revalidate();
    let receipt;
    try {
      receipt = await this.store.command("admitVerificationExecution", [{ context: dataContext(revalidated),
        expected: { operationId: scope.operationId, executorSessionId: scope.executorSessionId,
          instructionId: scope.instructionId }, executionId }]);
    } catch (error) {
      if (error.code === "VERIFICATION_BUDGET_EXHAUSTED") await this.notifyPaused(scope, { interrupt: true });
      throw error;
    }
    if (!receipt.launch) return { ...receipt, admission: receipt.budget.admission,
      instruction: "这是原执行的回执，不会重新运行；验证输出沿用原工具结果。" };
    console.info("[verification.start]", JSON.stringify({ executionId, taskId: scope.executorTaskId, sessionId: scope.executorSessionId, cwd }));
    const controller = new AbortController();
    this.active.set(scope.instructionId, { controller, sessionId: scope.executorSessionId });
    const results = [];
    try {
      // An unknown write result here must not launch a process. The durable
      // reservation remains charged and startup recovery marks it unknown.
      await this.finish(scope.instructionId, executionId, "running");
      try { await context.revalidate(); }
      catch (error) {
        // This guard ran before launching any command. Record that known
        // non-execution without refunding an uncertain process result.
        await this.finish(scope.instructionId, executionId, "not_started");
        throw error;
      }
      for (const command of commands) {
        if (controller.signal.aborted) break;
        try {
          const result = await this.run(command.file, command.args, { cwd, signal: controller.signal,
            timeout: timeoutSeconds * 1000, maxBuffer: 1024 * 1024, encoding: "utf8" });
          results.push({ ok: true, stdout: result.stdout, stderr: result.stderr });
        } catch (error) {
          results.push({ ok: false, exitCode: Number.isInteger(error.code) ? error.code : null,
            reason: String(error.code ?? "EXECUTION_FAILED"), stdout: error.stdout ?? "", stderr: error.stderr ?? "" });
        }
      }
      const passed = results.length === commands.length && results.every(result => result.ok);
      const notStarted = results.length === commands.length && results.every(result => !result.ok && ["ENOENT", "EACCES"].includes(result.reason));
      const budget = await this.finish(scope.instructionId, executionId, passed ? "passed" : notStarted ? "not_started" : "failed");
      if (budget.enabled && !passed && !notStarted && budget.used >= budget.limit) await this.notifyPaused(scope);
      const finalBudget = await this.read(scope.instructionId);
      return { executionId, results, budget: finalBudget, admission: finalBudget.admission,
        instruction: finalBudget.admission.reason === "paused_budget"
          ? "验证预算已用完，暂停本会话的后续验证，等待用户追加次数；不要使用其他通道绕过。" : null };
    } finally { this.active.delete(scope.instructionId); }
  }
  async executeInterruptEffect(input) {
    const current = await this.store.query("readVerificationInterruptAuthority", [input]);
    if (!current) return;
    await this.interrupt(current.sessionId, current);
  }
}
installCoordinationMethods(VerificationBudgetService, "budget");
