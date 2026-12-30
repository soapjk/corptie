import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function withStore(run) {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-feishu-test-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  try {
    await store.initialize();
    await run(store, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function createBot(store, profile) {
  return store.createFeishuBot({
    id: randomUUID(),
    name: profile,
    profile,
    enabled: false
  });
}

function createBinding(store, bot, suffix) {
  const codeHash = createHash("sha256").update(`code-${suffix}`).digest("hex");
  store.replaceFeishuPairingCode({
    id: randomUUID(),
    botId: bot.id,
    codeHash,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  });
  return store.consumeFeishuPairingCode(codeHash, {
    id: randomUUID(),
    botId: bot.id,
    openId: `ou_${suffix}`,
    chatId: `oc_${suffix}`
  });
}

test("pairing codes are single-use and persist the trusted chat", async () => {
  await withStore(async (store) => {
    const bot = createBot(store, "pairing-test");
    const binding = createBinding(store, bot, "owner");
    assert.equal(binding.openId, "ou_owner");
    assert.equal(binding.chatId, "oc_owner");

    const codeHash = createHash("sha256").update("code-owner").digest("hex");
    assert.equal(store.consumeFeishuPairingCode(codeHash, {
      id: randomUUID(),
      botId: bot.id,
      openId: "ou_other"
    }), null);
  });
});

test("multiple bots may subscribe to one session", async () => {
  await withStore(async (store) => {
    const firstBot = createBot(store, "first-bot");
    const secondBot = createBot(store, "second-bot");
    const firstBinding = createBinding(store, firstBot, "first");
    const secondBinding = createBinding(store, secondBot, "second");

    store.assignFeishuSession({
      id: randomUUID(),
      botId: firstBot.id,
      bindingId: firstBinding.id,
      sessionId: "pty:shared",
      assignedAt: new Date().toISOString()
    });

    store.assignFeishuSession({
      id: randomUUID(),
      botId: secondBot.id,
      bindingId: secondBinding.id,
      sessionId: "pty:shared",
      assignedAt: new Date().toISOString()
    });
    assert.equal(store.listFeishuAssignments().length, 2);
  });
});

test("Feishu delivery bootstrap skips old replies but preserves later receipts across restart", async () => {
  await withStore(async (store, directory) => {
    const bot = createBot(store, "delivery-bot");
    const binding = createBinding(store, bot, "delivery");
    const assignment = store.assignFeishuSession({
      id: randomUUID(), botId: bot.id, bindingId: binding.id,
      sessionId: "pty:delivery", assignedAt: new Date().toISOString()
    });
    assert.deepEqual([...store.initializeFeishuDelivery(assignment.id, ["historical-final"])], ["historical-final"]);
    assert.deepEqual([...store.initializeFeishuDelivery(assignment.id, ["historical-final", "later-unsent"])], ["historical-final"]);
    store.markFeishuItemDelivered(assignment.id, "later-sent");
    const reopened = new CorptieStore({
      dbPath: join(directory, "corptie.sqlite"),
      configPath: join(directory, "config.json")
    });
    await reopened.initialize();
    assert.deepEqual(
      [...reopened.initializeFeishuDelivery(assignment.id, ["historical-final", "later-sent", "later-unsent"])].sort(),
      ["historical-final", "later-sent"]
    );
    store.releaseFeishuSession(bot.id);
    assert.deepEqual([...reopened.initializeFeishuDelivery(assignment.id, ["later-sent"])], []);
  });
});

test("switching a bot releases its previous session", async () => {
  await withStore(async (store) => {
    const bot = createBot(store, "switching-bot");
    const binding = createBinding(store, bot, "switching");
    store.assignFeishuSession({
      id: randomUUID(),
      botId: bot.id,
      bindingId: binding.id,
      sessionId: "pty:first",
      assignedAt: new Date().toISOString()
    });
    store.assignFeishuSession({
      id: randomUUID(),
      botId: bot.id,
      bindingId: binding.id,
      sessionId: "pty:second",
      assignedAt: new Date().toISOString()
    });

    assert.equal(store.getFeishuAssignmentForSession("pty:first"), null);
    assert.equal(store.getFeishuAssignmentForBot(bot.id).sessionId, "pty:second");
  });
});

test("session events use a durable per-session cursor", async () => {
  await withStore(async (store) => {
    const first = store.appendSessionEvent({
      eventId: randomUUID(),
      sessionId: "codex:thread",
      type: "SessionRunStarted",
      source: { type: "desktop" },
      payload: {},
      createdAt: new Date().toISOString()
    });
    const second = store.appendSessionEvent({
      eventId: randomUUID(),
      sessionId: "codex:thread",
      type: "SessionRunCompleted",
      source: { type: "agent" },
      payload: {},
      createdAt: new Date().toISOString()
    });

    assert.equal(first.sequence, 1);
    assert.equal(second.sequence, 2);
    assert.deepEqual(store.listSessionEvents("codex:thread", 1).map((event) => event.sequence), [2]);
  });
});

test("gateway trusted workspaces are normalized and persisted", async () => {
  await withStore(async (store) => {
    await store.updateSettings({
      gateway: { trustedWorkspaces: [" /tmp/project-a ", "/tmp/project-a", "/tmp/project-b"] },
      newSessionDefaults: { sandbox: "danger-full-access", approvalPolicy: "never" }
    });
    assert.deepEqual(store.settings().gateway.trustedWorkspaces, ["/tmp/project-a", "/tmp/project-b"]);
    assert.deepEqual(store.settings().newSessionDefaults, {
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      codexModel: null,
      codexReasoningLevel: null,
      claudeModel: null
    });
  });
});

test("deprecated independent log directory is rejected instead of silently ignored", async () => {
  await withStore(async (store, directory) => {
    const logDir = join(directory, "external-logs");
    await assert.rejects(
      () => store.updateSettings({ logDir }),
      { code: "DEPRECATED_SETTINGS_PATH_FIELD" }
    );
    assert.equal(store.logDirectory(), join(store.layout.environmentRoot, "logs"));
  });
});

test("removing the legacy session constraint preserves assignment ids and delivery receipts", async () => {
  const { feishuSchemaSql, migrateSharedFeishuAssignments } = await import("../src/store/migrations/feishuSchemaSql.mjs");
  const { NativeDatabase } = await import("../src/store/nativeDatabase.mjs");
  const db = new NativeDatabase(":memory:");
  try {
    db.run(feishuSchemaSql.replace("session_id TEXT NOT NULL,", "session_id TEXT NOT NULL UNIQUE,"));
    db.run("PRAGMA foreign_keys=OFF");
    db.run("INSERT INTO feishu_session_assignments VALUES ('assignment','bot','binding','session','now',7,1)");
    db.run("INSERT INTO feishu_delivered_items VALUES ('assignment','message','now')");
    db.run("PRAGMA foreign_keys=ON");
    migrateSharedFeishuAssignments(db);
    assert.equal(db.get("SELECT assignment_id FROM feishu_delivered_items").assignment_id,"assignment");
    assert.equal(db.get("SELECT last_event_sequence FROM feishu_session_assignments").last_event_sequence,7);
    assert.equal(db.get("PRAGMA foreign_keys").foreign_keys,1);
    db.run("DELETE FROM feishu_session_assignments");
    assert.equal(db.get("SELECT count(*) AS n FROM feishu_delivered_items").n,0);
  } finally { db.close(); }
});

test("desktop unbind targets only the confirmed bot, binding version and assignment", async () => {
  await withStore(async store => {
    const bot = createBot(store, "guarded");
    const binding = createBinding(store, bot, "guarded");
    const expected = { botId: bot.id, verifiedAt: binding.verifiedAt, assignmentId: null };
    for (const mismatch of [{botId:"changed"}, {verifiedAt:"old"}, {assignmentId:"stale"}]) {
      assert.throws(() => store.revokeFeishuBinding(binding.id, {...expected, ...mismatch}), {code:"TARGET_CHANGED"});
      assert.equal(store.listFeishuBindings(bot.id).length, 1);
    }
    store.revokeFeishuBinding(binding.id, expected);
    assert.equal(store.listFeishuBindings(bot.id).length, 0);
    assert.throws(() => store.revokeFeishuBinding(binding.id, expected), {code:"TARGET_CHANGED"});
  });
});
