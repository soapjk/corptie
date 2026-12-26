import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isValidEntityTitle } from "../../apps/backend/src/domain/entityTitlePolicy.mjs";
import { resolveDataRootLayout } from "../../apps/backend/src/runtime/dataRootLayout.mjs";
import { CorptieStore } from "../../apps/backend/src/store/corptieStore.mjs";
import { projectGitHandlers } from "../../apps/backend/src/store/projectGitDomain.mjs";
import { TimelineReadPool } from "../../apps/backend/src/store/timelineReadPool.mjs";
import { readTurnTokenReport } from "../../apps/backend/src/store/turnTokenReport.mjs";
import { ClientSessionAPI } from "../../apps/backend/tests/helpers/clientSessionTestAPI.mjs";
import { showcaseData } from "../showcase-data.mjs";
import { SessionBindingRepository } from "../../apps/backend/src/agent-provider/sessionBindingRepository.mjs";
import { createShowcaseProvider, showcaseLanguage, showcaseName, showcaseProviderId } from "../../apps/backend/src/agent-provider/providers/developmentShowcaseProvider.mjs";
import { coordinationProgressFor } from "../../apps/backend/src/application/coordinationProgressService.mjs";
import { CollaborationCore } from "../../apps/backend/src/collaboration/collaborationCore.mjs";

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
  assert.throws(() => seed(join(parent + ".fr", "data")), /dedicated Development/);
  assert.throws(() => seed(join(parent + ".en.en", "data")), /dedicated Development/);
  assert.equal(existsSync(root), false);
  await mkdir(root);
  assert.throws(() => seed(root), /Refusing to reuse/);
  assert.equal(existsSync(join(root, "development")), false);
  const link = join(base, "showcase-link");
  await symlink(parent, link, "dir");
  assert.throws(() => seed(join(link, "data")), /dedicated Development/);
});

test("both languages share the same demos without Chinese text leaking into the English edition", () => {
  const zh = showcaseData("zh");
  const en = showcaseData("en");
  assert.doesNotMatch(JSON.stringify(en), /\p{Script=Han}/u);
  assert.throws(() => showcaseData("fr"), /Expected zh or en/);
  const scenarios = edition => edition.projects.map(({ name, file, team, original, changed, tasks }) => ({
    name, file, team, original, changed,
    tasks: tasks.map(({ key, parent, bot, turns, plan }) => [key, parent, bot, turns.length, plan?.length])
  }));
  assert.deepEqual(scenarios(en), scenarios(zh));
});

test("both editions of one take keep their own projects, changes and client histories", async t => {
  const { parent } = await sandbox(t);
  await t.test("Chinese", () => exerciseTake(parent, "zh"));
  const english = parent + ".en";
  await mkdir(english);
  await t.test("English", () => exerciseTake(english, "en"));
  // A renamed English directory must never be opened as Chinese.
  const renamed = parent + "-copy";
  await rename(english, renamed);
  assert.throws(() => seed(join(renamed, "data")), /Refusing to reuse/);
  assert.match(seed(join(parent, "data")), /Reusing existing/);
});

async function exerciseTake(parent, language) {
  const root = join(parent, "data");
  const english = language === "en";
  const checkText = text => {
    assert.ok(typeof text === "string" && text.trim().length > 0);
    assert.equal(/\p{Script=Han}/u.test(text), !english, text);
  };
  seed(root);
  assert.equal(showcaseLanguage("development", root), language);
  assert.equal(showcaseLanguage("production", root), null);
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
      for (const field of [role.name, role.description, role.systemPrompt]) checkText(field);
      assert.ok(isValidEntityTitle(role.name));
      assert.ok(role.workDir.startsWith(join(root, "development", "runtimes") + "/"));
      assert.ok(existsSync(role.workDir));
    }
    const sessions = store.listSessions();
    const main = "session:showcase-favorites";
    assert.equal(sessions.length, 17);
    assert.equal(sessions[0].id, main);
    assert.equal(sessions[0].title, english ? "OfflineStarSync" : "离线星标同步");
    const owners = sessions.map(s => store.getSessionOwnership(s.id));
    assert.ok(owners.every(o => o.isCurrentResource && o.bindingId && o.providerSessionId && o.providerId === showcaseProviderId));
    assert.equal(new Set(owners.map(o => o.providerSessionId)).size, 17);
    const bindings = new SessionBindingRepository({ store });
    const core = new CollaborationCore(store);
    const provider = createShowcaseProvider({ store, language });
    for (const session of sessions) {
      assert.equal(core.getAgentForSession(session.id)?.agentId, session.agentId);
      assert.equal(session.external.currentModel, showcaseName(language));
      assert.equal((await provider.probeBinding(bindings.resolve(session.id))).ready, true);
    }
    const wrong = { ...bindings.resolve(main), bindingId: "binding:replaced" };
    await assert.rejects(provider.probeBinding(wrong), { code: "SESSION_BINDING_CHANGED" });
    await assert.rejects(provider.send(wrong, "test"), { code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent" });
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
    const messages = new Map();
    for (const session of sessions) {
      assert.ok(isValidEntityTitle(session.title), session.title);
      checkText(session.title);
      const { items } = await api.messages({ deviceId: "device:studio" }, session.id, new URLSearchParams());
      assert.equal(items[0].type, "userMessage");
      assert.equal(items.at(-1).type, "agentMessage");
      for (const item of items) {
        if (item.type === "userMessage" || item.type === "agentMessage") checkText(item.text);
        for (const step of item.executionPlan?.steps ?? []) checkText(step.text);
      }
      messages.set(session.id, items);
    }
    for (const project of projects) {
      checkText(project.description);
      const cwd = store.getWorkspace(project.workspaceId).canonicalRootPath;
      assert.equal(cwd, join(root, "projects", project.name));
      assert.equal(projectGitHandlers.getProjectGitBinding(store, project.id).branchName, "main");
      const memories = store.listMemoriesByOwner("project", project.id);
      assert.equal(memories.length, 2);
      for (const memory of memories) checkText(memory.content);
      const assigned = owners.filter(o => o.projectId === project.id);
      assert.ok(assigned.every(o => project.contributorAgentIds.includes(o.mainAgentId)));
      const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
      assert.equal(git("remote"), "");
      assert.equal(git("log", "-1", "--format=%ae").trim(), "demo@example.invalid");
      checkText(git("log", "-1", "--format=%s"));
      execFileSync(process.execPath, ["--test"], { cwd, stdio: "pipe" });
      const items = messages.get(project.id.replace("work:", "session:"));
      const plan = items.find(item => item.executionPlan)?.executionPlan;
      assert.ok(plan?.steps.length >= 2 && plan.steps.every(step => step.status === "completed"));
      const changes = items.find(item => item.changeSet)?.changeSet.changes;
      assert.deepEqual(changes.map(c => c.path), git("diff", "--name-only").trim().split("\n"));
      for (const change of changes) {
        assert.equal(change.diffPreview.trim(), git("diff", "--no-color", "--", change.path).trim());
        if (change.path.endsWith(".test.mjs")) checkText(change.diffPreview);
      }
    }
    const reportText = messages.get("session:showcase-chat-echo").at(-1).text;
    const chart = JSON.parse(reportText.split("```corptie-chart\n")[1].split("\n```")[0]);
    for (const field of [chart.title, chart.unit, ...chart.data.map(item => item.label)]) checkText(field);
    assert.deepEqual(chart.data.map(item => item.value), [240, 86, 24]);
    const progress = coordinationProgressFor(store);
    for (const child of owners.filter(o => o.parentLogicalSessionId === main)) {
      progress.adoptManualWorkerSession(child.id);
      const [batch] = store.records.coordinationProgress.relatedBatches(child.id);
      const snapshot = progress.refresh(batch.batch_id);
      const row = snapshot.items.find(item => item.workerSessionId === child.id);
      assert.equal(row.state, "idle", row.reason);
      assert.equal(row.reason, "");
      assert.equal(snapshot.counts.delivered, 0);
    }
    store.updateRole("agent:showcase-kai", { name: english ? "Kev" : "阿凯" });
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
    assert.equal(reopened.getRole("agent:showcase-kai").name, english ? "Kev" : "阿凯");
    assert.equal(reopened.listSessions().length, 17);
  } finally {
    await reopened.close();
  }
}

test("the desktop preparation and send endpoints append one local reply to the original timeline", async t => {
  const { base, parent } = await sandbox(t);
  const root = join(parent + ".en", "data");
  await mkdir(parent + ".en");
  seed(root);
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const server = spawn(process.execPath, ["src/server.mjs"], {
    cwd: new URL("../../apps/backend/", import.meta.url),
    env: { HOME: base, PATH: process.env.PATH, CORPTIE_HOME: root, CORPTIE_ENV: "development",
      CORPTIE_DATA_ROOT: root, CORPTIE_DATA_ROOT_SELECTION_PATH: join(base, "data-root.json"),
      CORPTIE_BACKEND_PORT: String(port), CORPTIE_ENABLE_MOCK_SESSIONS: "0" },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let diagnostics = "";
  server.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-2500); });
  try {
    async function request(path, body) {
      const response = await fetch("http://127.0.0.1:" + port + path, {
        method: body ? "POST" : "GET", body: body && JSON.stringify(body),
        headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000)
      });
      const result = await response.json();
      assert.ok(response.ok, path + " " + response.status + " " + JSON.stringify(result).slice(0, 350));
      return result;
    }
    async function until(read, done) {
      const end = Date.now() + 15000;
      let value;
      do {
        assert.equal(server.exitCode, null, diagnostics);
        value = await read();
        if (done(value)) return value;
        await delay(100);
      } while (Date.now() < end);
      throw new Error("Timed out waiting for " + read + " " + JSON.stringify(value)?.slice(-450));
    }
    await until(() => request("/health").catch(error => {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }), result => result?.storeReady && result.historyReadable);
    const { sessions } = await request("/sessions?limit=50");
    assert.equal(sessions.length, 17);
    const usage = await request("/sessions/session%3Ashowcase-favorites/usage");
    assert.equal(usage.route.providerId, showcaseProviderId);
    assert.equal(usage.accountLoadFailed, false);
    assert.equal(usage.accountFresh, false);
    for (const session of sessions) {
      assert.equal(session.external.provider, showcaseProviderId);
      assert.equal(session.actions.send.available, true, session.id);
      const path = "/sessions/" + encodeURIComponent(session.id);
      const start = await request(path + "/preparation", {});
      const prepared = start.preparation.state === "ready" ? start : await until(
        () => request(path + "/preparation"), r => !["queued", "verifying"].includes(r.preparation?.state));
      assert.equal(prepared.preparation.state, "ready", JSON.stringify(prepared));
    }
    for (const [key, text, expected] of [
      ["favorites", "Show the plan", "Merge revisions by photo ID"],
      ["favorites", "How do I test this?", "node --test favorites.test.mjs"],
      ["chat-echo", "Summary", "corptie-chart"],
      ["discussion-favorites", "Replay the test", "node --test favorites.test.mjs"]
    ]) {
      const path = "/sessions/" + encodeURIComponent("session:showcase-" + key);
      const read = async () => (await request(path + "/timeline/window")).items;
      const previous = new Set((await read()).map(item => item.id));
      await request(path + "/messages", { text, commandId: randomUUID() });
      const added = await until(async () => (await read()).filter(item => !previous.has(item.id)),
        items => items.some(item => item.type === "agentMessage" && item.status === "completed"));
      assert.deepEqual(added.filter(item => item.type === "userMessage").map(item => item.text), [text]);
      const replies = added.filter(item => item.type === "agentMessage");
      assert.equal(replies.length, 1);
      assert.match(replies[0].text, /Local Demo/);
      assert.ok(replies[0].text.includes(expected), replies[0].text);
    }
  } catch (error) {
    t.diagnostic(diagnostics);
    throw error;
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, "exit");
      server.kill("SIGTERM");
      await closed;
    }
  }
});
