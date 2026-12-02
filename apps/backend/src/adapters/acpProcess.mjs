import { spawn, execFile } from "node:child_process";

// ACP adapters can own another CLI. Killing only the adapter leaves that CLI
// alive with its session writer lock. Own the process group, as T3 Code does.
export function spawnAcpProcess(command, args, options) {
  const group = process.platform !== "win32";
  const child = spawn(command, args, { ...options, detached: group });
  let stopping = false;
  let timer;
  let rejectClosed;
  // Process-group reaping is best-effort cleanup. By the time `close` fires
  // the OS has already reaped the group leader and its PID may be reused:
  // kill(-pid) then returns ESRCH (gone) or EPERM (group not ours/leader gone).
  // Neither means the shutdown failed -- above all it must never reject the
  // shared `closed` promise, because an unobserved rejection on that promise
  // takes down the whole backend (process.nextTick throw).
  const signal = value => {
    if (!child.pid) return;
    try { process.kill(group ? -child.pid : child.pid, value); }
    catch (error) {
      if (error.code === "ESRCH" || error.code === "EPERM") return;
      rejectClosed(Object.assign(error, { message: `ACP process group ${child.pid} ${value}: ${error.message}` }));
      child.kill(value);
    }
  };
  const stop = () => {
    if (stopping) return closed;
    stopping = true;
    if (group) {
      signal("SIGTERM");
      timer = setTimeout(() => signal("SIGKILL"), 1000);
      timer.unref();
    } else if (child.pid) {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => child.kill());
    }
    return closed;
  };
  const closed = new Promise((resolve, reject) => {
    rejectClosed = reject;
    child.once("close", () => {
      clearTimeout(timer);
      // The adapter may have exited before its CLI; reap the remaining group.
      if (group) signal("SIGKILL");
      stopping = true;
      resolve();
    });
  });
  // Some callers close a discovery connection without awaiting it. Preserve
  // rejection for callers awaiting cleanup without an unhandled rejection.
  void closed.catch(() => {});
  return { child, stop, closed };
}
