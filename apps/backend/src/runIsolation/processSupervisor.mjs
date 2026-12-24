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

  async terminate(expected,{graceMilliseconds=2_000}={}) {
    const before=await this.reconcile(expected); if(before.status==="esrch")return {status:"esrch"};
    if(before.status!=="matchedRunning")return before;
    const signalTarget=expected.pgid===expected.pid?-expected.pgid:expected.pid;
    try{this.signal(signalTarget,"SIGTERM");}catch(error){if(error?.code==="ESRCH")return {status:"esrch"};if(error?.code==="EPERM")return {status:"indeterminate",evidenceHash:evidenceHash({code:error.code})};throw error;}
    const deadline=Date.now()+graceMilliseconds;
    while(Date.now()<deadline){const state=await this.reconcile(expected);if(state.status==="esrch")return {status:"matchedExited"};await new Promise(r=>setTimeout(r,20));}
    const again=await this.reconcile(expected);if(again.status!=="matchedRunning")return again;
    try{this.signal(signalTarget,"SIGKILL");}catch(error){if(error?.code!=="ESRCH")return {status:"indeterminate",evidenceHash:evidenceHash({code:error.code})};}
    const killed=await this.reconcile(expected);if(killed.status==="esrch")return {status:"matchedExited"};if(killed.status!=="matchedRunning")return killed;
    const killDeadline=Date.now()+graceMilliseconds;
    while(Date.now()<killDeadline){const state=await this.reconcile(expected);if(state.status==="esrch")return {status:"matchedExited"};if(state.status!=="matchedRunning")return state;await new Promise(r=>setTimeout(r,20));}
    return {status:"indeterminate",evidenceHash:evidenceHash({pid:expected.pid,phase:"post_sigkill_timeout"})};
  }
}

function sha256(value){return createHash("sha256").update(String(value),"utf8").digest("hex")}
