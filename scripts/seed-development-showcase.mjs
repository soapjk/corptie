// Development-only fixtures. Only populate a directory we have just created.
// In particular, never import from a real workspace or update a running store.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { BUILTIN_ROLE_AVATAR_PREFIX } from "../apps/backend/src/domain/builtinRoleAvatar.mjs";
import { CollaborationCore } from "../apps/backend/src/collaboration/collaborationCore.mjs";
import { ensureAgentWorkDir } from "../apps/backend/src/runtime/agentWorkDir.mjs";
import { ensureDataRootLayout, resolveDataRootLayout } from "../apps/backend/src/runtime/dataRootLayout.mjs";
import { ensureRepositoryLocalState } from "../apps/backend/src/runtime/repositoryLocalStateDirectory.mjs";
import { CorptieStore } from "../apps/backend/src/store/corptieStore.mjs";
import { projectGitHandlers } from "../apps/backend/src/store/projectGitDomain.mjs";
import { createGitWorkspaceSnapshot } from "../apps/backend/src/utils/gitWorktreeInventory.mjs";
import { showcaseData } from "./showcase-data.mjs";
import { createShowcaseThread, showcaseMarker, showcaseName } from "../apps/backend/src/agent-provider/providers/developmentShowcaseProvider.mjs";

const sessionId = key => "session:showcase-" + key;
const iso = ms => new Date(ms).toISOString();

async function openNewRoot(dataRoot) {
  const take = dataRoot && /^showcase-[a-z0-9-]{1,32}(\.en)?$/.exec(basename(dirname(dataRoot)));
  if (process.env.CORPTIE_ENV !== "development" || !take || !isAbsolute(dataRoot)
      || basename(dataRoot) !== "data"
      || join(await realpath(dirname(dataRoot)), "data") !== dataRoot) {
    throw new Error("Expected a dedicated Development showcase-<name>[.en]/data path.");
  }
  const layout = resolveDataRootLayout(dataRoot, "development");
  const language = take[1] ? "en" : "zh";
  const marker = join(dataRoot, showcaseMarker(language));
  try {
    await mkdir(dataRoot, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (!(await lstat(dataRoot)).isDirectory() || !existsSync(marker) || !(await lstat(marker)).isDirectory()
        || existsSync(join(dataRoot, ".preview-only")) || !existsSync(layout.databasePath)
        || await realpath(layout.databasePath) !== layout.databasePath || !(await lstat(layout.databasePath)).isFile()) {
      throw new Error("Refusing to reuse an incomplete or mismatched showcase. Choose another DEMO name.");
    }
    return null;
  }
  await ensureDataRootLayout(layout);
  return { layout, marker, language };
}

async function createSampleRepository(root, spec) {
  await mkdir(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const source = spec.file + ".mjs";
  const tests = spec.file + ".test.mjs";
  const testCase = (name, input, expected) =>
    '\ntest(' + JSON.stringify(name) + ', () => {\n  assert.deepEqual(' + spec.file + '(' +
    input.replaceAll("\n", "\n  ") + '), ' + expected + ');\n});\n';
  const baseline = 'import assert from "node:assert/strict";\nimport test from "node:test";\n' +
    'import { ' + spec.file + ' } from "./' + source + '";\n' + testCase(spec.commit, ...spec.baseline);

  git("init", "-q", "-b", "main");
  git("config", "--local", "user.name", "Corptie Demo");
  git("config", "--local", "user.email", "demo@example.invalid");
  await writeFile(join(root, source), spec.original);
  await writeFile(join(root, tests), baseline);
  git("add", "--", source, tests);
  git("commit", "-qm", spec.commit);
  await writeFile(join(root, source), spec.changed);
  await writeFile(join(root, tests), baseline + testCase(spec.check, spec.example, spec.expected));
  return [source, tests].map(path => ({
    path, kind: "modify", diffPreview: git("diff", "--no-color", "--", path), diffTruncated: false
  }));
}

async function createProject(store, root, spec, roles) {
  const changes = await createSampleRepository(root, spec);
  const localState = await ensureRepositoryLocalState(root, { scope: "projectShared" });
  const snapshot = await createGitWorkspaceSnapshot(root);
  const tree = snapshot.worktrees.find(row => row.isMain && row.availability === "available");
  if (tree?.branchName !== "main" || tree.canonicalPath !== root) throw new Error("Invalid showcase repository");
  store.upsertGitWorkspaceSnapshot(snapshot);
  const repositoryId = snapshot.repository.id;
  const { workspaceId } = store.getGitRepository(repositoryId);
  const project = store.createProject({
    id: "work:showcase-" + spec.file, name: spec.name, description: spec.description, profile: "software",
    workspaceId, contributorAgentIds: spec.team.map(key => roles[key].roleId)
  });
  projectGitHandlers.registerProjectGitBinding(store, {
    projectId: project.id, workspaceId, repositoryId, worktreeId: tree.worktreeId, branchName: tree.branchName
  });
  store.setRuntimeState("project-local-state:" + project.id, localState);
  for (const content of spec.memories) {
    store.createMemory({ ownerType: "project", ownerId: project.id, kind: "fact", content,
      tags: [spec.name], primaryTopic: "work_project", appliesTo: ["project"] });
  }
  return { projectId: project.id, changes,
    workspace: { repositoryId, worktreeId: tree.worktreeId, boundCwd: root },
    test: spec.check + "\n\n`node --test " + spec.file + ".test.mjs`" };
}

function processItems(turnId, plan, changes, updatedAt, labels) {
  const steps = plan.map((text, ordinal) => ({
    stepId: turnId + "-step-" + ordinal, ordinal, text, status: "completed"
  }));
  return [
    { type: "executionPlan", title: labels.plan, text: labels.progress + " " + steps.length + "/" + steps.length,
      rawMetadataJSON: JSON.stringify({ executionPlan: {
        schemaVersion: 1, planId: turnId + "-plan", revision: 1, lifecycle: "completed", updatedAt, steps
      } }) },
    { type: "fileChange", title: labels.files, text: changes.map(change => change.path).join(", "),
      rawMetadataJSON: JSON.stringify({ changeSet: { schemaVersion: 1, truncated: false, changes } }) }
  ];
}

function createHistory(store, core, roles, spec, endedMs, sortOrder, labels, language) {
  const { key, title, bot, turns, sessionKind, projectId = null, parent, plan, changes } = spec;
  const role = roles[bot];
  const id = sessionId(key);
  const parentLogicalSessionId = parent ? sessionId(parent) : null;
  const scope = { sessionKind, title, agentId: role.roleId, projectId, parentLogicalSessionId };
  const route = createShowcaseThread(store, { sessionId: id, language, replies: {
    summary: spec.recap ?? turns.at(-1)[1],
    plan: plan?.map((step, i) => (i + 1) + ". " + step).join("\n"),
    test: spec.test
  } });
  const { providerId, bindingId, providerSessionId } = route;
  const workspace = spec.workspace ?? { boundCwd: role.workDir };
  store.createOwnedSession({ logicalSessionId: id, ...scope, providerId });
  // Message admission checks the same active Role binding as a new chat.
  core.bindSession({ agentId: role.roleId, sessionId: id });
  store.upsertSession({ id, ...scope, agentName: role.name, provider: providerId, status: "complete",
    cwd: workspace.boundCwd, currentModel: showcaseName(language), capabilities: { canSend: true },
    external: { provider: providerId, sessionId: providerSessionId, threadId: providerSessionId },
    summary: turns.at(-1)[1].split("\n")[0], updatedAt: iso(endedMs), sortOrder });
  store.createLogicalSessionRoute({ logicalSessionId: id, legacySessionId: id, ...scope, ...route, ...workspace });
  for (const [index, [question, answer]] of turns.entries()) {
    const turnId = "turn:showcase-" + key + "-" + index;
    const last = index === turns.length - 1;
    const end = endedMs - (turns.length - index - 1) * 90_000;
    const items = [
      { type: "userMessage", title: labels.user, text: question },
      ...(plan && last ? processItems(turnId, plan, changes, iso(end - 2000), labels) : []),
      { type: "agentMessage", title: role.name, text: answer, presentationRole: "final_answer" }
    ].map((item, i, all) => ({
      ...item, id: turnId + "-item-" + i, turnId, bindingId, status: "completed", turnStatus: "completed",
      createdAt: iso(end - (all.length - i - 1) * 2000)
    }));
    const input = 450 + question.length * 9;
    const output = answer.length * 2;
    store.upsertSessionTurn({ sessionId: id, bindingId, turnId, routingVersion: 1, providerId,
      executionStatus: "completed", startedAt: items[0].createdAt, endedAt: iso(end),
      finalItemId: items.at(-1).id, turnUsage: { input, output, total: input + output } });
    for (const item of items) {
      store.appendSessionEvent({
        eventId: "event:" + item.id, sessionId: id, createdAt: item.createdAt,
        type: item.type === "userMessage" ? "user/message"
          : item.type === "agentMessage" ? "assistant.message.completed" : "timeline.item.updated",
        source: { type: "development-showcase" }, payload: { item }
      });
      store.upsertTimelineItemProjection(id, item);
    }
  }
}

async function seed(dataRoot) {
  const fresh = await openNewRoot(dataRoot);
  if (!fresh) {
    console.log("Reusing existing showcase:", dataRoot);
    return;
  }
  const { layout, marker, language } = fresh;
  const { bots, projects, conversations, labels } = showcaseData(language);
  // Do not allow a calling shell's Git index, object database or identity to
  // point the sample repositories at another checkout.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) delete process.env[key];
  }
  process.env.CORPTIE_HOME = process.env.CORPTIE_DATA_ROOT = dataRoot;
  const store = new CorptieStore({ dataRoot, dbPath: layout.databasePath, configPath: layout.configPath,
    manageProcessEnvironment: false });
  try {
    await store.initialize();
    const roles = {};
    for (const [key, [name, description, avatar, systemPrompt]] of Object.entries(bots)) {
      const id = "agent:showcase-" + key;
      const workDir = await ensureAgentWorkDir({ agentId: id }, { corptieHome: dataRoot, environmentName: "development" });
      roles[key] = store.createRole({ id, name, description, systemPrompt, workDir,
        avatarPath: BUILTIN_ROLE_AVATAR_PREFIX + avatar });
    }

    const histories = conversations.map(([bot, title, question, answer]) => ({
      key: "chat-" + bot, bot, title, turns: [[question, answer]], sessionKind: "assistantChat"
    }));
    const projectsRoot = join(dataRoot, "projects");
    await mkdir(projectsRoot);
    for (const spec of projects.toReversed()) {
      const project = await createProject(store, join(projectsRoot, spec.name), spec, roles);
      const [title, question, answer] = spec.discussion;
      histories.push({ key: "discussion-" + spec.file, bot: spec.team[0], title, turns: [[question, answer]],
        sessionKind: "projectChat", ...project });
      for (const task of spec.tasks) histories.push({ ...task, ...project, sessionKind: "worker" });
    }
    const now = Date.now();
    const core = new CollaborationCore(store);
    store.runInTransaction(() => {
      for (const [i, history] of histories.entries()) {
        const age = history.key === "favorites" ? 1 : history.parent ? 2 : (histories.length - i) * 480;
        createHistory(store, core, roles, history, now - age * 60_000, age, labels, language);
      }
    });
    console.log("Prepared", language, "showcase with", projects.length, "projects,", Object.keys(roles).length,
      "roles and", histories.length, "sessions in", dataRoot);
  } finally {
    await store.close();
  }
  await mkdir(marker);
}

await seed(process.argv[2]);
