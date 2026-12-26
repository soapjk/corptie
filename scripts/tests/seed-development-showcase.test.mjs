import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveDataRootLayout } from "../../apps/backend/src/runtime/dataRootLayout.mjs";
import { CorptieStore } from "../../apps/backend/src/store/corptieStore.mjs";
import { projectGitHandlers } from "../../apps/backend/src/store/projectGitDomain.mjs";
import { TimelineReadPool } from "../../apps/backend/src/store/timelineReadPool.mjs";
import { readTurnTokenReport } from "../../apps/backend/src/store/turnTokenReport.mjs";
import { ClientSessionAPI } from "../../apps/backend/tests/helpers/clientSessionTestAPI.mjs";

const script = fileURLToPath(new URL("../seed-development-showcase.mjs", import.meta.url));

async function sandbox(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "corptie-demo-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const parent = join(base, "showcase-studio");
  await mkdir(parent);
  return { base, parent, root: join(parent, "data") };
}

function seed(root, environment = "development") {
  return execFileSync(process.execPath, [script, root], {
    encoding: "utf8", stdio: "pipe",
    env: { PATH: process.env.PATH, HOME: tmpdir(), CORPTIE_ENV: environment,
      CORPTIE_DB_PATH: join(root, "..", "other.sqlite"), GIT_DIR: join(root, "..", "other.git") }
  });
}

test("showcase rejects production, unrelated paths, symlinks and partial seeds without modifying them", async t => {
  const { base, parent, root } = await sandbox(t);
  assert.throws(() => seed(root, "production"), /dedicated Development/);
  assert.throws(() => seed(join(base, "data")), /dedicated Development/);
  assert.equal(existsSync(root), false);
  await mkdir(root);
  assert.throws(() => seed(root), /Refusing to reuse/);
  assert.equal(existsSync(join(root, "development")), false);
  const link = join(base, "showcase-link");
  await symlink(parent, link, "dir");
  assert.throws(() => seed(join(link, "data")), /dedicated Development/);
});

test("isolated, editable projects with reproducible diffs and real client history survive relaunch", async t => {
  const { parent, root } = await sandbox(t);
  seed(root);
  assert.equal(existsSync(join(parent, "other.sqlite")), false);
  assert.equal(existsSync(join(parent, "other.git")), false);
  assert.equal(existsSync(join(root, ".preview-only")), false);
  const { databasePath: dbPath, configPath } = resolveDataRootLayout(root, "development");
  const options = { dataRoot: root, dbPath, configPath, manageProcessEnvironment: false };
  const store = new CorptieStore(options);
  await store.initialize();
  let pool;
  try {
    const projects = store.listProjects();
    assert.deepEqual(projects.map(p => p.name).sort(), ["InkPad", "Luma", "TrailNotes"]);
    const roles = store.listRoles();
    assert.equal(roles.length, 6);
    assert.equal(new Set(roles.map(role => role.avatarPath)).size, 6);
    for (const role of roles) {
      assert.ok(role.workDir.startsWith(join(root, "development", "runtimes") + "/"));
      assert.ok(existsSync(role.workDir));
    }
    const sessions = store.listSessions();
    const main = "session:showcase-favorites";
    assert.equal(sessions.length, 17);
    assert.equal(sessions[0].id, main);
    const owners = sessions.map(s => store.getSessionOwnership(s.id));
    assert.ok(owners.every(o => o.isCurrentResource && !o.bindingId && !o.providerSessionId));
    assert.equal(owners.filter(o => o.sessionKind === "assistantChat").length, 6);
    assert.equal(owners.filter(o => o.sessionKind === "projectChat").length, 3);
    assert.equal(owners.filter(o => o.sessionKind === "worker").length, 8);
    assert.equal(owners.filter(o => o.parentLogicalSessionId === main).length, 2);
    const report = readTurnTokenReport(store, 7);
    assert.equal(report.buckets.flatMap(b => b.engines).reduce((n, e) => n + e.turns, 0), 18);

    pool = new TimelineReadPool({ dbPath, configPath, dataRoot: root, size: 1 });
    const api = new ClientSessionAPI({ store, readWindow: async (sessionId, opts) => {
      const provider = store.getSession(sessionId).external.provider;
      const result = await pool.readTimelineWindow({ sessionId, ...opts, provider });
      return { ...result.window, revision: result.timelineRevision };
    }, send: async () => {}, stop: async () => {}, actions: () => ({}) });
    const messages = async id => (await api.messages({ deviceId: "device:studio" }, id, new URLSearchParams())).items;
    for (const project of projects) {
      const cwd = store.getWorkspace(project.workspaceId).canonicalRootPath;
      assert.equal(cwd, join(root, "projects", project.name));
      assert.equal(projectGitHandlers.getProjectGitBinding(store, project.id).branchName, "main");
      assert.equal(store.listMemoriesByOwner("project", project.id).length, 2);
      const assigned = owners.filter(o => o.projectId === project.id);
      assert.ok(assigned.every(o => project.contributorAgentIds.includes(o.mainAgentId)));
      const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
      assert.equal(git("remote"), "");
      assert.equal(git("log", "-1", "--format=%ae").trim(), "demo@example.invalid");
      execFileSync(process.execPath, ["--test"], { cwd, stdio: "pipe" });
      const items = await messages(project.id.replace("work:", "session:"));
      const plan = items.find(item => item.executionPlan)?.executionPlan;
      assert.ok(plan?.steps.length >= 2 && plan.steps.every(step => step.status === "completed"));
      const changes = items.find(item => item.changeSet)?.changeSet.changes;
      assert.deepEqual(changes.map(c => c.path), git("diff", "--name-only").trim().split("\n"));
      for (const change of changes) {
        assert.equal(change.diffPreview.trim(), git("diff", "--no-color", "--", change.path).trim());
      }
      assert.equal(items.at(-1).type, "agentMessage");
    }
    assert.match((await messages("session:showcase-chat-echo")).at(-1).text, /corptie-chart/);
    store.updateRole("agent:showcase-kai", { name: "阿凯" });
  } finally {
    await pool?.close();
    await store.close();
  }

  const source = join(root, "projects", "Luma", "favorites.mjs");
  await appendFile(source, "\n// take 2\n");
  assert.match(seed(root), /Reusing existing/);
  assert.match(await readFile(source, "utf8"), /take 2/);
  const reopened = new CorptieStore(options);
  await reopened.initialize({ readOnly: true });
  try {
    assert.equal(reopened.getRole("agent:showcase-kai").name, "阿凯");
    assert.equal(reopened.listSessions().length, 17);
  } finally {
    await reopened.close();
  }
});
