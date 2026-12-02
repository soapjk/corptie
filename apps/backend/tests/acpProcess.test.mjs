import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { spawnAcpProcess } from "../src/adapters/acpProcess.mjs";

test("ACP shutdown releases a descendant even when it ignores SIGTERM", { skip: process.platform === "win32" }, async () => {
  const script = `
    const { spawn } = require('node:child_process');
    const cli = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"], {stdio:['ignore','pipe','ignore']});
    cli.stdout.once('data', () => console.log(cli.pid));
    setInterval(()=>{},1000);
  `;
  const handle = spawnAcpProcess(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
  try {
    const [data] = await once(handle.child.stdout, "data");
    const pid = Number(String(data).trim());
    assert.ok(pid > 1);
    await handle.stop();
    // Reaping is asynchronous in the OS, but no descendant may keep running.
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); }
      catch (error) { assert.equal(error.code, "ESRCH"); return; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("ACP descendant survived shutdown");
  } finally { await handle.stop(); }
});

for (const code of ["ESRCH", "EPERM"]) {
  test(`process-group reaping tolerates ${code} without rejecting close or crashing the host`,
    { skip: process.platform === "win32" }, async t => {
      const handle = spawnAcpProcess(process.execPath, ["-e", "console.log('ready'); setInterval(()=>{},1000)"],
        { stdio: ["pipe", "pipe", "ignore"] });
      await once(handle.child.stdout, "data");
      const kill = process.kill.bind(process);
      // Only the post-close SIGKILL reap races a reaped/reused PID; leave
      // SIGTERM real so the adapter actually exits.
      t.mock.method(process, "kill", (pid, signal) => {
        if (pid === -handle.child.pid && signal === "SIGKILL") throw Object.assign(new Error("gone"), { code });
        return kill(pid, signal);
      });
      const exited = once(handle.child, "close");
      await handle.stop();
      await exited;
      // A rejection here is an unhandled rejection that kills the backend.
      await handle.closed;
    });
}
