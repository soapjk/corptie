import { processGroups, workspaceProcessOwner, workspaceProcessStart } from "../runtime/system/processes.mjs";
import { worktreeProcesses } from '../utils/worktreeProcesses.mjs';
import { ProcessSupervisor } from '../runIsolation/processSupervisor.mjs';
import { worktreeProcessDetails } from '../runtime/system/processDetails.mjs';
const error = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });

export function deletionProcessKey(owner) {
  return [owner.pid, owner.kernelStartTime, owner.executableHash].join("@");
}

export function createTaskDeletionBackgroundWork({ store, managedProcesses = async () => [], probe = worktreeProcesses,
  supervisor = new ProcessSupervisor(), processOwner = workspaceProcessOwner, readStart = workspaceProcessStart,
  describe = worktreeProcessDetails, groups = processGroups }) {
  async function identity(pid, runToken) {
    try { return await supervisor.identity(pid, { runToken }); }
    catch { return null; } // Keep details visible, but never authorize a signal.
  }
  async function occupant(pid) {
    if (!await processOwner(pid)) return null;
    const kernelStartTime = await readStart(pid);
    return kernelStartTime ? { pid, kernelStartTime } : null;
  }
  async function inspect(workerSessionId, path, { details = true, preview, byDirectory = false, individual = false } = {}) {
    let processes = await (preview ?? probe)(path);
    if (!processes.length) return { processes: [], owners: [], canStop: false };
    const managed = new Set(await managedProcesses(workerSessionId, path, false));
    processes = processes.filter(p => !managed.has(p.pid));
    if (!processes.length) return { processes, owners: [], canStop: false };
    if (preview) return { processes, owners: [], canStop: false };
    if (byDirectory) {
      const owners = [];
      for (const { pid } of processes) {
        const owner = await occupant(pid).catch(() => null);
        if (owner) owners.push(owner);
      }
      const ids = new Set(owners.map(owner => owner.pid));
      if (processes.some(p => !ids.has(p.pid))) {
        processes = (await probe(path)).filter(p => !managed.has(p.pid));
      }
      const processDetails = details ? await describe(processes) : [];
      const automations = details ? await store.readWorkerSessionDeletionAutomations(workerSessionId) : [];
      for (const detail of processDetails) {
        detail.canStop = ids.has(detail.pid);
        const owner = owners.find(row => row.pid === detail.pid);
        detail.purpose = automations.find(job => {
          const expected = job.processSpec?.expectedStartTime ?? job.processState?.lastObservation?.startedAt;
          return job.processSpec?.pid === detail.pid && owner && Math.abs(Date.parse(expected) - Date.parse(owner.kernelStartTime)) <= 1000;
        })?.name ?? null;
      }
      return { processes, processDetails, owners, canStop: processes.every(p => ids.has(p.pid)) };
    }
    // Direct user deletion only acts on individual PIDs in the selected checkout.
    // A process group may include other jobs whose cwd is outside this checkout.
    const processGroups = individual ? null : await groups();
    const owners = [];
    const ownerOf = p => owners.find(o => o.pid === p.pid || o.pgid && processGroups?.get(p.pid) === o.pgid);
    for (const automation of individual ? [] : await store.readWorkerSessionDeletionAutomations(workerSessionId)) {
      const spec = automation.processSpec;
      const expectedStart = spec?.expectedStartTime ?? automation.processState?.lastObservation?.startedAt;
      if (!spec?.pid || !expectedStart || !processes.some(p => p.pid === spec.pid)) continue;
      const observed = await identity(spec.pid, automation.automationId);
      if (!observed || Math.abs(Date.parse(observed.kernelStartTime) - Date.parse(expectedStart)) > 1000
        || !Number.isFinite(Date.parse(expectedStart))) continue;
      owners.push({ pid: observed.pid, pgid: processGroups.get(observed.pid) === observed.pid ? observed.pid : null,
        kernelStartTime: observed.kernelStartTime, executableHash: observed.executableRealpathHash, automationId: automation.automationId, purpose: automation.name ?? null });
    }
    // Recheck the same-user PID and cwd on both sides of the identity lookup.
    for (const candidate of processes) {
      if (ownerOf(candidate)) continue;
      if (!await processOwner(candidate.pid)) continue;
      const observed = await identity(candidate.pid, `task-deletion:${workerSessionId}`);
      if (observed?.pid !== candidate.pid || !observed.kernelStartTime || !observed.executableRealpathHash) continue;
      if (!await processOwner(candidate.pid) || !(await probe(path, candidate.pid)).some(p => p.pid === candidate.pid && p.path === candidate.path)) continue;
      owners.push({ pid: observed.pid, pgid: null, kernelStartTime: observed.kernelStartTime,
        executableHash: observed.executableRealpathHash, ownership: "user-worktree" });
    }
    if (processes.some(p => !ownerOf(p))) {
      // Resolve stale cwd entries only when they would otherwise block cleanup.
      processes = (await probe(path)).filter(p => !managed.has(p.pid));
    }
    const processDetails = details ? await describe(processes) : [];
    for (const detail of processDetails) {
      const owner = ownerOf(detail);
      detail.canStop = Boolean(owner);
      detail.purpose = owner?.purpose ?? null;
    }
    return { processes, processDetails, owners, canStop: processes.length > 0 && processes.every(ownerOf) };
  }
  return {
    inspect,
    releaseManaged: (workerSessionId, path) => managedProcesses(workerSessionId, path, true),
    // Explicit user consent covers current occupants of this exact dedicated
    // directory. A preview or an earlier failed pass can have a stale PID set.
    async stopOccupants(path, assertScope) {
      const present = async pid => (await probe(path, pid)).some(p => p.pid === pid);
      const inScope = async pid => {
        await assertScope();
        return await processOwner(pid) && await present(pid);
      };
      for (let pass = 0; pass < 3; pass++) {
        await assertScope();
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
    async stop(workerSessionId, path, selected, { individual = false } = {}) {
      const state = await inspect(workerSessionId, path, { details: false, individual });
      if (!state.processes.length) return;
      if (!state.canStop || (individual && !selected?.length) || selected && state.owners.some(o => !selected.includes(deletionProcessKey(o)))) {
        throw error('TASK_BACKGROUND_IDENTITY_UNPROVEN', '后台进程归属尚未确认，请等待退出后继续清理。');
      }
      for (const owner of state.owners) {
        if (owner.ownership === "user-worktree") {
          const present = (await probe(path, owner.pid)).some(p => p.pid === owner.pid);
          if (!present) continue;
          if (!await processOwner(owner.pid)) {
            if (!(await probe(path, owner.pid)).length) continue;
            throw error('TASK_BACKGROUND_IDENTITY_UNPROVEN', '后台进程归属已变化，目录已保留，请重新检查。');
          }
        }
        const result = await supervisor.terminate(owner);
        if (!['esrch', 'matchedExited'].includes(result.status)) throw error('TASK_BACKGROUND_STOP_INCOMPLETE', '后台工作尚未停止，目录已保留。');
      }
      if ((await probe(path)).length) throw error('TASK_BACKGROUND_STOP_INCOMPLETE', '仍有后台工作使用该目录，请等待退出。');
    },
    cancelWakeups(workerSessionId) { return store.cancelWorkerSessionDeletionWakeups(workerSessionId); }
  };
}
