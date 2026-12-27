import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createTaskDeletionBackgroundWork } from '../src/application/taskDeletionBackgroundWork.mjs';
import { ProcessSupervisor } from '../src/runIsolation/processSupervisor.mjs';
import { processDirectories, workspaceProcessOwner, workspaceProcessStart } from '../src/runtime/system/processes.mjs';
import { worktreeProcesses } from '../src/utils/worktreeProcesses.mjs';

const liveCheckout = { skip: !['darwin', 'linux'].includes(process.platform), timeout: 15000 };
const linuxOnly = { skip: process.platform !== 'linux' };

test('only an authorized checkout releases its sessions before the live scan', async () => {
  const calls = [];
  const service = createTaskDeletionBackgroundWork({
    store: { cancelWorkerSessionDeletionWakeups: async id => calls.push(['cancel', id]) },
    releaseSession: async (id, path) => calls.push(['release', id, path]),
    probe: async path => { calls.push(['scan', path]); return []; }
  });
  await assert.rejects(service.stopOccupants('/work', async () => { throw new Error('scope'); }, ['one']), /scope/);
  assert.deepEqual(calls, []);
  await service.cancelWakeups('task');
  await service.stopOccupants('/work', async () => {}, ['one', 'two']);
  assert.deepEqual(calls, [['cancel', 'task'], ['release', 'one', '/work'], ['release', 'two', '/work'], ['scan', '/work']]);
});

test('a vanished cwd entry does not block removal, but an inaccessible scan does', async () => {
  for (const denied of [false, true]) {
    let live = true;
    const service = createTaskDeletionBackgroundWork({
      processOwner: async () => false,
      probe: async () => {
        if (denied) throw Object.assign(new Error('denied'), {code:'TASK_BACKGROUND_INSPECTION_FAILED'});
        if (!live) return [];
        live = false;
        return [{pid: 123, path: '/work'}];
      },
      supervisor: { terminateOccupant: assert.fail }
    });
    const result = service.stopOccupants('/work', async () => {});
    if (denied) await assert.rejects(result, {code:'TASK_BACKGROUND_INSPECTION_FAILED'});
    else await result;
  }
});

test('the backend and its parent remain protected even inside the selected checkout', async () => {
  for (const pid of [process.pid, process.ppid]) {
    const service = createTaskDeletionBackgroundWork({
      probe: async () => [{ pid, path: '/work' }], readStart: assert.fail,
      supervisor: { terminateOccupant: assert.fail }
    });
    await assert.rejects(service.stopOccupants('/work', async () => {}), {code:'TASK_BACKGROUND_IDENTITY_UNPROVEN'});
  }
});

test('Linux skips inaccessible bystanders and exited processes but rechecks a selected PID directly', linuxOnly, async t => {
  const pid = process.pid + 100;
  const selected = '/proc/' + pid + '/cwd';
  const scan = t.mock.method(fs, 'readdir', async path => {
    assert.equal(path, '/proc');
    return ['self', 'net', process.pid, pid, pid+1, pid+2, pid+3].map(String);
  });
  const failures = new Map([
    ['/proc/' + (pid + 1) + '/cwd', 'EACCES'],
    ['/proc/' + (pid + 2) + '/cwd', 'EPERM'],
    ['/proc/' + (pid + 3) + '/cwd', 'ENOENT']
  ]);
  t.mock.method(fs, 'readlink', async path => {
    if (path === '/proc/' + process.pid + '/cwd') return '/backend';
    const code = failures.get(path);
    if (code) throw Object.assign(new Error(code), { code });
    assert.equal(path, selected);
    return '/work/sub';
  });
  const expected = [{ pid, path: '/work/sub' }];
  assert.deepEqual(await worktreeProcesses('/work'), expected);
  assert.deepEqual(await worktreeProcesses('/work', pid), expected);
  failures.set(selected, 'ESRCH');
  assert.deepEqual(await worktreeProcesses('/work', pid), []);
  assert.equal(scan.mock.callCount(), 1);
  failures.delete(selected);
  const service = createTaskDeletionBackgroundWork({
    processOwner: async () => true,
    readStart: async () => { failures.set(selected, 'EACCES'); return '123'; },
    supervisor: new ProcessSupervisor({ signal: assert.fail })
  });
  await assert.rejects(service.stopOccupants('/work', async () => {}), { code: 'TASK_BACKGROUND_INSPECTION_FAILED' });
  assert.equal(scan.mock.callCount(), 2);
});

test('Linux rejects missing, unreadable or failed procfs scans instead of reporting no occupants', linuxOnly, async t => {
  const failed = { code: 'TASK_BACKGROUND_INSPECTION_FAILED', statusCode: 409 };
  const fail = code => async () => { throw Object.assign(new Error(code), { code }); };
  const scan = t.mock.method(fs, 'readdir', fail('ENOENT'));
  await assert.rejects(processDirectories(), failed);
  scan.mock.mockImplementation(async () => [String(process.pid)]);
  const cwd = t.mock.method(fs, 'readlink', fail('EACCES'));
  await assert.rejects(processDirectories(), failed);
  cwd.mock.mockImplementation(fail('EIO'));
  await assert.rejects(processDirectories(), error => error.code === failed.code && error.cause?.code === 'EIO');
  await assert.rejects(processDirectories(0), failed);
});

test('Linux checks effective UID and exact start ticks even for names containing parentheses', linuxOnly, async t => {
  const pid = process.pid + 100;
  const uid = process.getuid();
  const ticks = '9007199254740993';
  let status = 'Uid:\t' + (uid+1) + '\t' + uid + '\t0\t0\n';
  let stat = pid + ' (a ) b) S ' + '0 '.repeat(18) + ticks + ' 0\n';
  t.mock.method(fs, 'readFile', async path => {
    if (path === '/proc/' + pid + '/status') return status;
    assert.equal(path, '/proc/' + pid + '/stat');
    if (stat === null) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return stat;
  });
  assert.equal(await workspaceProcessOwner(pid), true);
  status = 'Uid:\t' + uid + '\t' + (uid+1) + '\t0\t0\n';
  assert.equal(await workspaceProcessOwner(pid), false);
  assert.equal(await workspaceProcessStart(pid), ticks);
  stat = pid + ' (worker) Z 0 0';
  assert.equal(await workspaceProcessStart(pid), null);
  stat = pid + ' (worker) S 0 0';
  await assert.rejects(workspaceProcessStart(pid), { code: 'TASK_BACKGROUND_INSPECTION_FAILED' });
  stat = null;
  assert.equal(await workspaceProcessStart(pid), null);
});

test('real detached legacy backend in an isolated directory can stop and release its workspace', liveCheckout, async () => {
  const { mkdtemp, rm, realpath } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'corptie-delete-orphan-')));
  let pid;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['-e',
      'const {spawn}=require("node:child_process"); const c=spawn(process.execPath,["-e","process.title=\\"node\\";setInterval(()=>{},1000)"],{cwd:process.argv[1],detached:true,stdio:"ignore"});console.log(c.pid);c.unref();',
      root]);
    pid = Number(stdout.trim());
    assert.ok(pid > 1);
    const service = createTaskDeletionBackgroundWork({});
    assert.ok((await worktreeProcesses(root)).some(row => row.pid === pid));
    await service.stopOccupants(root, async () => assert.equal(await realpath(root), root));
    assert.deepEqual(await worktreeProcesses(root), []);
    pid = null;
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    await rm(root, { recursive: true, force: true });
  }
});

test('automatic stop revalidates a live same-user child in the isolated worktree', liveCheckout, async () => {
  const { mkdtemp, rm, realpath } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'corptie-delete-live-')));
  const child = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
    const service = createTaskDeletionBackgroundWork({});
    assert.ok((await worktreeProcesses(root)).some(row => row.pid === child.pid));
    await service.stopOccupants(root, async () => assert.equal(await realpath(root), root));
    assert.deepEqual(await worktreeProcesses(root), []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  }
});

test('directory stop releases workers in three checkouts and leaves a similarly named sibling alone',
  liveCheckout, async t => {
    const { mkdtemp, mkdir, rm, realpath } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const root = await realpath(await mkdtemp(join(tmpdir(), 'corptie-cwd-stop-')));
    const targets = ['7151', '7152', '7153'].map(name => join(root, name));
    const children = [];
    t.after(async () => {
      for (const child of children) if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
      await rm(root, {recursive:true,force:true});
    });
    for (const cwd of [...targets.map(target => join(target, 'sub')), join(root, '71510')]) {
      await mkdir(cwd,{recursive:true});
      const child = spawn(process.execPath, ['-e','process.title="worker ) name";console.log("ready");setInterval(()=>{},1000)'],
        { cwd, stdio:['ignore','pipe','ignore'] });
      children.push(child);
      await once(child.stdout,'data');
    }
    const service = createTaskDeletionBackgroundWork({});
    for (const [i, target] of targets.entries()) {
      assert.deepEqual((await worktreeProcesses(target)).map(row => row.pid), [children[i].pid]);
      const exit = once(children[i], 'exit');
      await service.stopOccupants(target, async () => assert.equal(await realpath(target), target));
      await exit;
    }
    assert.equal(children.at(-1).exitCode, null);
    assert.equal(children.at(-1).signalCode, null);
  });

test('explicit directory stop covers changed occupants and late helpers without group or executable ownership', async () => {
  const signals = [];
  const live = new Map([[81001, "before"]]);
  const service = createTaskDeletionBackgroundWork({
    releaseSession: async () => { live.delete(81001); live.set(81002, "after"); },
    probe: async (_path, id) => [...live.keys()].filter(pid => !id || id === pid).map(pid => ({pid,path:"/work/sub"})),
    processOwner: async () => true, readStart: async pid => live.get(pid),
    supervisor: new ProcessSupervisor({observe:assert.fail, signal(pid, signal) {
      signals.push([pid, signal]);
      live.delete(pid);
      if (pid === 81002) live.set(81003, "late");
    }})
  });
  let checks = 0;
  await service.stopOccupants("/work", async () => { checks++; }, ["session"]);
  assert.deepEqual(signals, [[81002,"SIGTERM"],[81003,"SIGTERM"]]);
  assert.ok(checks >= 2);
});

test('directory stop rechecks PID and cwd before each signal and never escalates after movement', async () => {
  for (const scenario of ["moved", "reused", "leftAfterTerm", "ignoresTerm"]) {
    const signals = [];
    const supervisor = new ProcessSupervisor({ signal: (pid, signal) => signals.push([pid,signal]) });
    const result = await supervisor.terminateOccupant({pid:81004,kernelStartTime:"original"}, {
      graceMilliseconds:0,
      inScope: async () => scenario !== "moved" && !(scenario === "leftAfterTerm" && signals.length),
      readStart: async () => scenario === "reused" ? "new" : signals.length === 2 ? null : "original"
    });
    assert.equal(result.status, scenario === "reused" ? "pidReused" : scenario === "ignoresTerm" ? "matchedExited" : "leftWorkspace");
    assert.deepEqual(signals, scenario === "ignoresTerm" ? [[81004,"SIGTERM"],[81004,"SIGKILL"]]
      : scenario === "leftAfterTerm" ? [[81004,"SIGTERM"]] : []);
  }
});

test('an unverified start time, protected PID or replaced worktree never allows an occupant signal', async () => {
  for (const mode of ["unobserved","protected","replaced"]) {
    let checks=0;
    const service = createTaskDeletionBackgroundWork({
      store:{}, probe: async () => [{pid:81005, path:"/work"}],
      processOwner: async () => mode !== "protected", readStart: async () => mode === "unobserved" ? null : "start",
      supervisor: new ProcessSupervisor({ signal:assert.fail })
    });
    await assert.rejects(service.stopOccupants("/work", async () => {
      if (++checks > 1) throw Object.assign(new Error("changed"), {code:"TASK_DELETE_SCOPE_INVALID"});
    }), {code:mode === "replaced" ? "TASK_DELETE_SCOPE_INVALID" : "TASK_BACKGROUND_IDENTITY_UNPROVEN"});
  }
});
