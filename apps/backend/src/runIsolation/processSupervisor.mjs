import { createHash } from "node:crypto";
import { evidenceHash } from "./receiptContracts.mjs";
import { observeProcess, signalProcess } from "../runtime/system/processes.mjs";

export class ProcessSupervisor {
  constructor({ observe = observeProcess, signal = signalProcess, clock = () => new Date() } = {}) { this.observe=observe;this.signal=signal;this.clock=clock; }

  async identity(pid, { runToken, fencingToken, pgid = pid } = {}) {
    const observed=await this.observe(pid); if(!observed)return null;
    return { pid, kernelStartTime:observed.kernelStartTime, processGroupId:pgid, executableRealpathHash:sha256(observed.executableRealpath), runTokenHash:sha256(runToken), fencingToken };
  }

  async reconcile(expected) {
    const current=await this.observe(expected.pid);
    if(!current)return { status:"esrch",evidenceHash:evidenceHash({pid:expected.pid,status:"esrch"}) };
    const executableHash=sha256(current.executableRealpath);
    if(current.kernelStartTime!==expected.kernelStartTime)return {status:"pidReused",evidenceHash:evidenceHash(current)};
    if(executableHash!==expected.executableHash)return {status:"foreign",evidenceHash:evidenceHash(current)};
    return {status:"matchedRunning",evidenceHash:evidenceHash(current)};
  }

  async terminate(expected, { graceMilliseconds = 2_000 } = {}) {
    const target = expected.pgid === expected.pid ? -expected.pgid : expected.pid;
    return this.#terminate(target, () => this.reconcile(expected), graceMilliseconds);
  }

  // Directory consent never extends to a process group. Recheck occupancy
  // before both signals, then verify the PID still names the same process.
  async terminateOccupant({ pid, kernelStartTime }, { inScope, readStart, graceMilliseconds = 2_000 }) {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid || !kernelStartTime)
      return { status: "indeterminate" };
    return this.#terminate(pid, async signalling => {
      if (signalling && !await inScope(pid)) return { status: "leftWorkspace" };
      const current = await readStart(pid);
      if (!current) return { status: "esrch" };
      return { status: current === kernelStartTime ? "matchedRunning" : "pidReused" };
    }, graceMilliseconds);
  }

  async #terminate(signalTarget, reconcile, graceMilliseconds) {
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      const before = await reconcile(true);
      if (before.status !== "matchedRunning") return before;
      try {
        this.signal(signalTarget, signal);
      } catch (error) {
        if (error?.code === "ESRCH") return {status:"esrch"};
        if (signal === "SIGTERM" && error?.code !== "EPERM") throw error;
        return {status:"indeterminate", evidenceHash:evidenceHash({code:error.code})};
      }
      const deadline = Date.now() + graceMilliseconds;
      do {
        const state = await reconcile(false);
        if (state.status === "esrch") return {status:"matchedExited"};
        if (state.status !== "matchedRunning") return state;
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      } while (Date.now() < deadline);
    }
    return {status:"indeterminate", evidenceHash:evidenceHash({pid:Math.abs(signalTarget), phase:"post_sigkill_timeout"})};
  }
}

function sha256(value){return createHash("sha256").update(String(value),"utf8").digest("hex")}
