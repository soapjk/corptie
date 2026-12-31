// A one-way, local history import for a new Studio installation. Never run
// migrations or instantiate a CorptieStore on the source database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const [sourceRoot, install, ...selection] = process.argv.slice(2);
const projects = selection.slice(0, 3);
const bots = selection.slice(3);
assert.equal(process.env.CORPTIE_ENV, "development");
assert.equal(selection.length, 8);
assert.equal(new Set(selection).size, 8);
assert.ok(projects.every(id => /^work:[a-f0-9-]+$/.test(id)));
assert.ok(bots.every(id => /^agent:[a-f0-9-]+$/.test(id)));
assert.equal(realpathSync(sourceRoot), sourceRoot);
assert.equal(realpathSync(install), install);
assert.ok(!install.startsWith(sourceRoot + sep) && !sourceRoot.startsWith(install + sep));
const dataRoot = join(install, "showcase-studio", "data");
assert.equal(process.env.CORPTIE_DATA_ROOT, dataRoot);
assert.equal(process.env.CORPTIE_HOME, dataRoot);
assert.ok(!existsSync(dataRoot));
const load = path => import(pathToFileURL(join(install, "backend", "src", path)));
const { CorptieStore } = await load("store/corptieStore.mjs");
const { CollaborationCore } = await load("collaboration/collaborationCore.mjs");
const { ensureDataRootLayout, resolveDataRootLayout } = await load("runtime/dataRootLayout.mjs");
const { ensureAgentWorkDir } = await load("runtime/agentWorkDir.mjs");
const { saveAgentAvatar, saveProjectAvatar } = await load("runtime/agentAvatar.mjs");
const { defaultRoleAvatarReference } = await load("domain/builtinRoleAvatar.mjs");
const { createGitWorkspaceSnapshot } = await load("utils/gitWorktreeInventory.mjs");
const { ensureRepositoryLocalState } = await load("runtime/repositoryLocalStateDirectory.mjs");
const { projectGitHandlers } = await load("store/projectGitDomain.mjs");
const { createShowcaseThread, showcaseMarker, showcaseName } = await load("agent-provider/providers/developmentShowcaseProvider.mjs");
const { EXPECTED_SCHEMA_VERSION } = await load("store/schemaVersion.mjs");
const sourcePath = join(sourceRoot, "database", "corptie.sqlite");
assert.equal(realpathSync(sourcePath), sourcePath);
const source = new DatabaseSync(sourcePath, { readOnly: true });
source.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=4000; BEGIN DEFERRED");
assert.equal(source.prepare("PRAGMA user_version").get().user_version, EXPECTED_SCHEMA_VERSION);
const layout = resolveDataRootLayout(dataRoot, "development");
const options = { corptieHome: dataRoot, environmentName: "development" };
const one = (sql, ...params) => source.prepare(sql).get(...params);
const sourceProjects = projects.map(id => one("SELECT id,name,description,profile,avatar_path FROM projects WHERE id=? AND status='active'", id));
const sourceRoles = bots.map(id => one("SELECT agent_id,name,description,system_prompt,avatar_path FROM agents WHERE agent_id=? AND status='available'", id));
assert.ok(sourceProjects.every(Boolean) && sourceRoles.every(Boolean), "Project or BOT unavailable");
const logical = source.prepare(`
  SELECT l.logical_session_id AS owner,l.legacy_session_id AS original,l.project_id AS project,
    l.role_id AS role,l.title,l.parent_logical_session_id AS parent,l.session_kind AS kind,
    l.archived,l.pinned,l.created_at,l.updated_at,l.lifecycle_state,l.creation_state,l.creation_error_code,
    l.deletion_status,l.execution_status,s.summary,s.sort_order,s.sort_at,s.deleted_at AS erased,s.id AS physical
  FROM logical_sessions l LEFT JOIN sessions s ON l.legacy_session_id=s.id
  WHERE l.project_id IN (?,?,?) AND l.deleted_at IS NULL AND l.deletion_status IS NOT 'deleted'
  ORDER BY l.parent_logical_session_id IS NOT NULL, l.created_at`).all(...projects);
const first = logical.find(row => row.project === projects[0] && row.kind === "projectChat" && row.original)
  ?? logical.find(row => row.original && !row.archived);
assert.ok(first);
const ids = new Map(logical.map(row => [row.owner, row === first ? "session:showcase-favorites" : "session:" + randomUUID()]));
const bound = logical.filter(row => row.original);
const live = one(`SELECT count(*) n FROM sessions WHERE project_id IN (?,?,?) AND deleted_at IS NULL`, ...projects);
assert.equal(live.n, bound.length);
assert.equal(new Set(bound.map(row => row.original)).size, bound.length);
for (const row of logical) {
  assert.ok(bots.includes(row.role) && (!row.parent || ids.has(row.parent)), "Selection omits a required BOT or parent");
  assert.ok(!row.erased && row.physical === row.original);
  assert.ok(row.original || row.kind === "worker");
}

// New, independent repositories. No gitdir, remote, hook, submodule or
// worktree pointer from a production checkout is ever opened for execution.
async function createProject(store, record) {
  const id = "work:" + randomUUID();
  assert.ok(/^[a-zA-Z0-9_-]+$/.test(record.name));
  const root = join(dataRoot, "projects", record.name);
  mkdirSync(root, { mode: 0o700 });
  const git = (...args) => execFileSync("/usr/bin/git", args,
    { cwd: root, stdio: "pipe", env: { PATH: "/usr/bin:/bin", HOME: join(install,"home"), GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Corptie Studio", "-c", "user.email=studio@example.invalid", "commit", "--allow-empty", "-qm", "Studio");
  const state = await ensureRepositoryLocalState(root, { scope: "projectShared" });
  const snapshot = await createGitWorkspaceSnapshot(root);
  const main = snapshot.worktrees.find(tree => tree.isMain && tree.canonicalPath === root && tree.availability === "available");
  assert.ok(main && main.branchName === "main");
  store.upsertGitWorkspaceSnapshot(snapshot);
  const repositoryId = snapshot.repository.id;
  const { workspaceId } = store.getGitRepository(repositoryId);
  const avatar = localAvatar(record.avatar_path);
  const avatarPath = avatar ? await saveProjectAvatar(id, avatar, options) : null;
  store.createProject({ id, workspaceId, name: record.name, profile: record.profile, description: record.description ?? "",
    ...(avatarPath && { avatarPath }) });
  projectGitHandlers.registerProjectGitBinding(store, { projectId: id, workspaceId, repositoryId,
    worktreeId: main.worktreeId, branchName: "main" });
  store.setRuntimeState("project-local-state:" + id, state);
  return { id, workspace: { repositoryId, worktreeId: main.worktreeId, boundCwd: root } };
}

function safeFile(base, path) {
  if (!path || !path.startsWith(base + sep) || resolve(path) !== path) return false;
  try { return lstatSync(path).isFile() && realpathSync(path) === path; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
function localAvatar(path) {
  return safeFile(join(sourceRoot, "avatars"), path) ? path : null;
}

async function reserve() {
  mkdirSync(dirname(dataRoot), { mode: 0o700 });
  mkdirSync(dataRoot, { mode: 0o700 });
  mkdirSync(join(dataRoot,"projects"), { mode: 0o700 });
  await ensureDataRootLayout(layout);
  const store = new CorptieStore({ dataRoot, dbPath: layout.databasePath, configPath: layout.configPath, manageProcessEnvironment: false });
  const roles = new Map(), targets = new Map();
  try {
    await store.initialize();
    for (const record of sourceRoles) {
      const id = "agent:" + randomUUID();
      const workDir = await ensureAgentWorkDir({ agentId: id }, options);
      const file = localAvatar(record.avatar_path);
      const avatarPath = file ? await saveAgentAvatar(id, file, options)
        : record.avatar_path?.startsWith("corptie-role-avatar://") ? record.avatar_path : defaultRoleAvatarReference(record.agent_id);
      const role = store.createRole({ id, name: record.name, description: record.description ?? "",
        systemPrompt: record.system_prompt ?? "", workDir, avatarPath });
      roles.set(record.agent_id, role);
    }
    for (const record of sourceProjects.toReversed()) targets.set(record.id, await createProject(store, record));
    const core = new CollaborationCore(store);
    store.runInTransaction(() => {
      for (const row of logical) {
        const id = ids.get(row.owner), project = targets.get(row.project), bot = roles.get(row.role);
        const scope = { title: row.title, projectId: project.id, sessionKind: row.kind,
          agentId: bot.roleId, parentLogicalSessionId: ids.get(row.parent) ?? null };
        if (!row.original) {
          // Directory-only records have no transcript or executable thread.
          // Preserve the row without any old creation/deletion job or retry.
          store.db.run(`INSERT INTO logical_sessions(logical_session_id,project_id,session_kind,title,
            role_id,parent_logical_session_id,creation_state,creation_error_code,deletion_status,
            lifecycle_state,archived,pinned,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [id,project.id,row.kind,row.title,bot.roleId,scope.parentLogicalSessionId,row.creation_state,
              row.creation_error_code,row.deletion_status,row.lifecycle_state,row.archived,row.pinned,row.created_at,row.updated_at]);
          continue;
        }
        // This route can only speak to the in-process history player. Real
        // conversations must start with a new, separately configured provider.
        const route = createShowcaseThread(store, { sessionId: id, language: "zh",
          replies: { summary: "这里保留的是展示副本的历史记录。需要实际执行时，请使用已配置的模型新建会话。" } });
        row.binding = route.bindingId;
        const { providerId, providerSessionId } = route;
        store.createOwnedSession({ logicalSessionId: id, ...scope, providerId });
        core.bindSession({ agentId: bot.roleId, sessionId: id });
        store.upsertSession({ id, ...scope, agentName: bot.name, provider: providerId, status: "complete",
          cwd: project.workspace.boundCwd, currentModel: showcaseName("zh"),
          external: { provider: providerId, sessionId: providerSessionId, threadId: providerSessionId },
          summary: row.summary ?? "", sortOrder: row.sort_order, createdAt: row.created_at, updatedAt: row.updated_at });
        store.createLogicalSessionRoute({ logicalSessionId: id, legacySessionId: id, ...scope,
          ...route, ...project.workspace, createdAt: row.created_at });
        row.targetProject = project.id;
      }
    });
  } finally { await store.close(); }
}

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const segment = id => id.replace(/[^a-zA-Z0-9._-]+/g, "_");
const mediaStats = { copied: 0, unavailable: 0 };
const pinnedImage = source.prepare("SELECT v.storage_key, v.byte_length FROM artifact_versions v " +
  "JOIN artifacts a ON a.artifact_id=v.artifact_id JOIN artifact_references r ON r.artifact_id=a.artifact_id " +
  "WHERE a.status='active' AND a.project_id=? AND r.project_id=a.project_id AND r.session_id IN (?,?) " +
  "AND v.artifact_id=? AND v.version=? AND r.reference_id=? AND r.revoked_at IS NULL " +
  "AND r.pinned_version=v.version AND v.mime_type LIKE 'image/%'");

function imageCopy(row, image) {
  const id = ids.get(row.owner);
  const folder = row.kind === "worker" ? "tasks/" + segment(id) : "projects/" + segment(row.targetProject);
  const target = "chat-resources/" + folder + "/" + segment(id) + "/images/";
  let file;
  if (image.referenceId || image.artifactId) {
    const pin = pinnedImage.get(row.project, row.owner, row.original, image.artifactId ?? null,
      image.version ?? null, image.referenceId ?? null);
    if (!pin?.storage_key) return;
    const base = join(sourceRoot, "artifacts");
    file = join(base, pin.storage_key);
    if (!safeFile(base, file) || lstatSync(file).size !== pin.byte_length) return;
  } else {
    const relative = image.managedPath;
    if (typeof relative !== "string" || relative.split("/").some(part => !part || part === ".." || part === ".")) return;
    const parts = relative.split("/");
    if (parts[0] !== "chat-resources" || !["tasks","projects","sessions"].includes(parts[1])) return;
    const ownerIndex = parts[1] === "sessions" ? 2 : 3;
    if (![segment(row.owner),segment(row.original)].includes(parts[ownerIndex]) || parts[ownerIndex + 1] !== "images") return;
    file = join(sourceRoot, relative);
    if (!safeFile(join(sourceRoot, "chat-resources"), file)) return;
  }
  if (lstatSync(file).size > 20 * 1024 * 1024) return;
  const bytes = readFileSync(file), digest = sha(bytes);
  if (image.contentHash && image.contentHash !== digest) return;
  if (image.referenceId && image.contentHash !== digest) return;
  const ext = extname(image.fileName || file).toLowerCase();
  if (!/^\.(jpe?g|png|gif|heic|heif|webp)$/.test(ext)) return;
  const managedPath = target + digest + ext;
  const destination = join(layout.environmentRoot, managedPath);
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  if (!existsSync(destination)) writeFileSync(destination, bytes, { flag: "wx", mode: 0o600 });
  return { managedPath, fileName: basename(image.fileName || file), mimeType: image.mimeType,
    byteLength: bytes.length, width: image.width, height: image.height, originalPath: null };
}

// Import the UI projection only. Native request bodies, approval buttons,
// mailbox grants, delivery receipts, and queued work do not belong in Studio.
function displayMetadata(row, item) {
  if (!item.raw_metadata_json) return null;
  let raw;
  try { raw = JSON.parse(item.raw_metadata_json); } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  const view = {};
  for (const key of ["durationMs","exitCode","name","toolName","language","summary","command","output","plan","steps"]) {
    if (typeof raw[key] === "string" || typeof raw[key] === "number") view[key] = raw[key];
  }
  if (Array.isArray(raw.images)) {
    view.images = [];
    for (const image of raw.images) {
      const copy = image && imageCopy(row, image);
      if (copy) { mediaStats.copied++; view.images.push(copy); }
      else mediaStats.unavailable++;
    }
  }
  return Object.keys(view).length ? JSON.stringify(view) : null;
}

function importHistory() {
  const target = new DatabaseSync(layout.databasePath);
  const readItems = source.prepare("SELECT i.* FROM session_items i WHERE i.session_id=? AND " +
    "NOT EXISTS (SELECT 1 FROM deleted_user_messages d WHERE d.session_id=i.session_id AND d.message_id=i.id) ORDER BY i.rowid");
  const readTurns = source.prepare("SELECT * FROM session_turns WHERE session_id=? ORDER BY started_at");
  const insertItem = target.prepare("INSERT INTO session_items (session_id,logical_session_id,id,turn_id,turn_status," +
    "type,title,text,raw_metadata_json,binding_id,presentation_role,presentation_text,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const insertTurn = target.prepare("INSERT INTO session_turns (session_id,binding_id,routing_version,turn_id," +
    "execution_status,final_item_id,started_at,ended_at,updated_at) VALUES (?,?,1,?,?,?,?,?,?)");
  const count = target.prepare("SELECT count(*) n FROM session_items WHERE session_id=?");
  const interactive = new Set(["choice","approval","userInput","collaborationConfirmation"]);
  const inactive = state => ["failed","cancelled"].includes(state) ? state : "completed";
  try {
    target.exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; BEGIN IMMEDIATE");
    for (const row of bound) {
      const id = ids.get(row.owner);
      const turns = new Map(), types = new Map();
      function turnID(item) {
        const key = JSON.stringify([item.binding_id, item.turn_id]);
        if (!turns.has(key)) turns.set(key, "studio-" + randomUUID());
        return turns.get(key);
      }
      for (const turn of readTurns.iterate(row.original)) {
        insertTurn.run(id,row.binding,turnID(turn),inactive(turn.execution_status),turn.final_item_id,
          turn.started_at,turn.ended_at ?? turn.updated_at,turn.updated_at);
      }
      row.copied = 0;
      for (const item of readItems.iterate(row.original)) {
        const type = interactive.has(item.type) ? "system" : item.type;
        const visibleText = item.presentation_text?.trim() ? item.presentation_text : item.text;
        const status = type === "userMessage" ? "consumed" : inactive(item.status);
        insertItem.run(id,id,item.id,turnID(item),inactive(item.turn_status),type,item.title,visibleText,
          displayMetadata(row, item),row.binding,item.presentation_role,item.presentation_text,status,item.created_at);
        row.copied++;
        types.set(type, (types.get(type) ?? 0) + 1);
      }
      assert.equal(count.get(id).n, row.copied);
      row.messages = (types.get("userMessage") ?? 0) + (types.get("agentMessage") ?? 0);
      target.prepare("UPDATE sessions SET archived=?,pinned=?,created_at=?,updated_at=?,sort_at=?,sort_order=? WHERE id=?")
        .run(row.archived,row.pinned,row.created_at,row.updated_at,row.sort_at,row.sort_order,id);
      target.prepare("UPDATE logical_sessions SET archived=?,pinned=?,created_at=?,updated_at=?,lifecycle_state=?," +
        "execution_status=?,auto_title_enabled=0 WHERE logical_session_id=?")
        .run(row.archived,row.pinned,row.created_at,row.updated_at,row.lifecycle_state,
          row.execution_status === "idle" ? "idle" : inactive(row.execution_status),id);
    }
    target.exec("COMMIT");
    const total = table => target.prepare("SELECT count(*) n FROM " + table).get().n;
    assert.equal(total("projects"), projects.length);
    assert.equal(total("agents"), bots.length);
    assert.equal(total("logical_sessions"), logical.length);
    assert.equal(total("sessions"), bound.length);
    assert.equal(total("provider_thread_bindings"), bound.length);
    for (const table of ["session_message_queues","session_automations","session_collaboration_channels",
      "scheduled_session_runs","agent_operations","session_deletion_operations","session_capability_grants"]) {
      assert.equal(total(table), 0, table);
    }
    for (const [table,column] of [["workspaces","canonical_root_path"],["git_worktrees","canonical_path"],
      ["agents","work_dir"],["provider_thread_bindings","bound_cwd"]]) {
      for (const {path} of target.prepare("SELECT " + column + " AS path FROM " + table).iterate()) {
        assert.ok(path && realpathSync(path).startsWith(dataRoot + sep), table + " has an external path");
      }
    }
    for (const ref of target.prepare("SELECT provider_id,provider_session_id FROM provider_thread_bindings").iterate()) {
      assert.equal(ref.provider_id,"showcase-local");
      assert.ok(!one("SELECT 1 FROM provider_thread_bindings WHERE provider_session_id=?",ref.provider_session_id));
    }
    assert.equal(target.prepare("PRAGMA foreign_key_check").get(), undefined);
    assert.equal(target.prepare("PRAGMA quick_check").get().quick_check, "ok");
    target.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { target.close(); }
}

try {
  await reserve();
  importHistory();
  console.log("Imported", sourceProjects.map(project => {
    const rows = logical.filter(row => row.project === project.id);
    return { project: project.name, records: rows.length, conversations: rows.filter(row=>row.original).length,
      archived: rows.filter(row=>row.archived).length, items: rows.reduce((n,row)=>n+(row.copied ?? 0),0),
      messages: rows.reduce((n,row)=>n+(row.messages ?? 0),0) };
  }), "BOT", bots.length, "images", mediaStats);
  mkdirSync(join(dataRoot,showcaseMarker("zh")), { mode: 0o700 });
} finally {
  source.close();
}
