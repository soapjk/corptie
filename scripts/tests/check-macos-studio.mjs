// Post-install smoke test through the same local endpoints as the Mac app.
// No screen access, chat writes, prompts or production-backend requests.
// --follow-codex only checks Studio's account projection and live model catalog.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const root = process.argv[2];
assert.equal(realpathSync(root), root);
assert.match(root, /^\/Volumes\/T9\/CorptieData\/Studio\/[0-9A-F-]{36}$/);
const deadline = Date.now() + 90_000;
let endpoint;
async function get(path, timeout = 8000) {
  const response = await fetch(endpoint + path, { redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const code = /^[A-Z_]{3,72}$/.test(body?.code) ? " " + body.code : "";
    assert.fail(path.split("?")[0] + " HTTP " + response.status + code);
  }
  return response.json();
}

let ready = false;
while (Date.now() < deadline) {
  let port;
  try { port = Number(readFileSync(join(root,"port"),"utf8").trim()); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  if (port) {
    assert.ok(Number.isInteger(port) && port > 1024 && port < 65536 && ![47321,47322].includes(port));
    endpoint = "http://127.0.0.1:" + port;
    try {
      const health = await get("/health");
      if (health.storeReady && health.historyReadable) {
        const listener = execFileSync("/usr/sbin/lsof", ["-nP","-tiTCP:" + port,"-sTCP:LISTEN"], {encoding:"utf8"}).trim();
        assert.match(listener, /^\d+$/);
        const cwd = execFileSync("/usr/sbin/lsof", ["-a","-p",listener,"-d","cwd","-Fn"], {encoding:"utf8"});
        assert.ok(cwd.split("\n").includes("n" + root + "/backend"), "Unexpected backend owner");
        ready = true;
        break;
      }
    } catch (e) { if (e.cause?.code !== "ECONNREFUSED") throw e; }
  }
  await delay(500);
}
assert.ok(ready, "Dedicated backend did not become ready");
if (process.argv.includes("--quota-only")) {
  await checkStudioQuota();
} else if (process.argv.includes("--follow-codex")) {
  await checkStudioAccount();
  await checkStudioQuota();
} else {
  await checkHistory();
}

async function checkHistory() {
  const db = new DatabaseSync(join(root,"showcase-studio/data/development/database/corptie.sqlite"), {readOnly:true});
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=4000");
    const { projects } = await get("/projects");
    const { agents } = await get("/agents");
    assert.equal(projects.length, 3);
    assert.equal(agents.length, 5);
    const active = (await get("/sessions?limit=100")).sessions;
    const archived = (await get("/sessions?limit=100&archived=true")).sessions;
    const sessions = [...active, ...archived];
    const stored = db.prepare("SELECT id,project_id,session_kind,archived FROM sessions WHERE deleted_at IS NULL").all();
    const parents = new Set(db.prepare("SELECT parent_logical_session_id id FROM logical_sessions WHERE legacy_session_id IS NOT NULL AND parent_logical_session_id IS NOT NULL").all().map(row => row.id));
    assert.deepEqual(sessions.map(s=>s.id).sort(), stored.map(s=>s.id).sort());
    assert.equal(archived.length,stored.filter(s=>s.archived).length);
    const count = db.prepare("SELECT count(*) n FROM session_items WHERE session_id=?");
    for (const project of projects) {
      const path = "/projects/" + encodeURIComponent(project.id) + "/session-hierarchy?includeArchived=true&limit=100";
      const workers = [];
      async function expand(parent) {
        const page = await get(path + (parent ? "&parentLogicalSessionId=" + encodeURIComponent(parent) : ""));
        assert.equal(page.hasMore,false);
        for (const row of page.workerSessions) {
          assert.ok(!workers.includes(row.logicalSessionId));
          workers.push(row.logicalSessionId);
          if (parents.has(row.logicalSessionId)) await expand(row.logicalSessionId);
        }
      }
      await expand(null);
      const inProject = stored.filter(row=>row.project_id === project.id);
      assert.deepEqual(workers.sort(), inProject.filter(row=>row.session_kind==="worker").map(row=>row.id).sort());
      let populated = 0;
      for (const row of inProject) {
        const result = await get("/sessions/" + encodeURIComponent(row.id) + "/timeline/window?limit=12");
        assert.ok(Array.isArray(result.items));
        if (count.get(row.id).n > 0) {
          assert.ok(result.items.length > 0, "Stored conversation has no visible history");
          populated++;
        }
      }
      console.log(project.name, {sessions:inProject.length, expandedTasks:workers.length,
        archived:inProject.filter(row=>row.archived).length, populated});
    }
    console.log({endpoint, BOT:agents.map(a=>a.name), active:active.length, archived:archived.length,
      timelineItems:db.prepare("SELECT count(*) n FROM session_items").get().n});
  } finally { db.close(); }
}

async function checkStudioAccount() {
  const data = join(root,"showcase-studio/data");
  const setup = JSON.parse(readFileSync(join(data,"first-run-setup.json"), "utf8"));
  assert.equal(setup.defaultProviderId, "codex-app-server");
  assert.equal(setup.providers["codex-app-server"].enabled, true);
  const view = await get("/providers/codex-app-server/accounts");
  assert.equal(view.accounts.length, 1);
  const account = view.accounts[0];
  assert.equal(account.id, view.selectedAccountId);
  assert.equal(account.state, "ready");
  assert.equal(account.canDelete || account.canReauthorize, false);
  assert.equal(account.credentialPath, "");
  assert.equal(dirname(account.runtimeDirectory), join(data, "development/runtimes/codex-accounts"));
  // Model discovery authenticates the connection but never sends a prompt.
  const { models, currentModel } = await get("/providers/codex-app-server/models?refresh=true", 40000);
  assert.ok(models.length > 0);
  assert.ok(realpathSync(account.runtimeDirectory) === account.runtimeDirectory);
  assert.ok(!existsSync(join(account.runtimeDirectory, "auth.json")));
  assert.ok(!existsSync(join(data, "development/runtimes/codex/auth.json")));
  console.log({ account: "managed by Corptie", models: models.length, currentModel, storedLogin: false });
}

async function checkStudioQuota() {
  // A restart retains the previous reading until the monitor's next tick.
  // This local endpoint only reads the snapshot, never triggers a model call.
  const until = Date.now() + 80_000;
  let usage = await get("/provider-model-usage?provider=codex-app-server");
  while (!usage.accountFresh && Date.now() < until) {
    await delay(2000);
    usage = await get("/provider-model-usage?provider=codex-app-server");
  }
  assert.equal(usage.accountFresh, true);
  assert.equal(usage.account?.available, true);
  assert.ok(usage.account.rateLimits || Object.keys(usage.account.rateLimitsByLimitId ?? {}).length);
  console.log({ quotaFresh: usage.accountFresh });
}
