import { workspaceProcessOwner, workspaceProcessStart } from "../runtime/system/processes.mjs";
import { worktreeProcesses } from '../utils/worktreeProcesses.mjs';
import { ProcessSupervisor } from '../runIsolation/processSupervisor.mjs';
const error = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });

export function createTaskDeletionBackgroundWork({ store, releaseSession, probe = worktreeProcesses,
  supervisor = new ProcessSupervisor(), processOwner = workspaceProcessOwner, readStart = workspaceProcessStart }) {
  async function occupant(pid) {
    if (!await processOwner(pid)) return null;
    const kernelStartTime = await readStart(pid);
    return kernelStartTime ? { pid, kernelStartTime } : null;
  }
  return {
    // Only a committed, exclusive checkout removal authorizes releasing live occupants.
    // Never trust a PID from a preview or signal a whole process group.
    async stopOccupants(path, assertScope, sessionIds = []) {
      await assertScope();
      for (const id of sessionIds) {
        try { await releaseSession?.(id, path); }
        catch (error) {
          if (!["SESSION_NOT_FOUND", "AGENT_PROVIDER_NOT_FOUND"].includes(error.code)) throw error;
        }
      }
      const present = async pid => (await probe(path, pid)).some(p => p.pid === pid);
      const inScope = async pid => {
        await assertScope();
        return await processOwner(pid) && await present(pid);
      };
      for (let pass = 0; pass < 3; pass++) {
        const processes = await probe(path);
        if (!processes.length) return;
        for (const { pid } of processes) {
          const current = await occupant(pid).catch(() => null);
          if (!current) {
            if (!await present(pid)) continue;
            throw error("TASK_BACKGROUND_IDENTITY_UNPROVEN", `无法核对进程 ${pid} 的启动时间或停止权限，已保留工作区。`);
          }
          const result = await supervisor.terminateOccupant(current, { inScope, readStart });
          if (!["esrch", "matchedExited", "leftWorkspace"].includes(result.status) && await present(pid))
            throw error("TASK_BACKGROUND_STOP_INCOMPLETE", `进程 ${pid} 已变化或未能退出，已保留工作区。`);
        }
      }
      if ((await probe(path)).length) throw error("TASK_BACKGROUND_STOP_INCOMPLETE", "仍有进程进入工作区，已保留目录。");
    },
    cancelWakeups(workerSessionId) { return store.cancelWorkerSessionDeletionWakeups(workerSessionId); }
  };
}
