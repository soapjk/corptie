import { installLatestMemoryHits } from "../src/store/migrations/latestMemoryHits.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MemorySkillRepository } from "../src/store/repositories/memorySkillRepository.mjs";

import { snapshotFields, versionTables } from "../src/store/memoryRecallVersions.mjs";

const schemaSql = `
  CREATE TABLE memory_recall_audit (
    id TEXT PRIMARY KEY, session_id TEXT, phase TEXT NOT NULL, mode TEXT NOT NULL,
    reason TEXT NOT NULL, scope_json TEXT NOT NULL DEFAULT '{}',
    candidate_ids_json TEXT NOT NULL DEFAULT '[]', selected_ids_json TEXT NOT NULL DEFAULT '[]',
    diagnostics_json TEXT NOT NULL DEFAULT '{}', injection_status TEXT,
    entry_set_id TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE memory_dispatch_snapshots(id TEXT PRIMARY KEY,manifest TEXT);
  ${versionTables("memory_versions", "memory_recall_audit_entries")}
`;

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(schemaSql);
  installLatestMemoryHits({ run: sql => db.exec(sql) });
  const entries = () => db.prepare("SELECT audit_id, memory_id, position, revision FROM memory_recall_audit_entries WHERE role='selected' ORDER BY audit_id, position").all();
  const audit = (id) => db.prepare("SELECT * FROM memory_recall_audit WHERE id = ?").get(id);
  const repo = new MemorySkillRepository({
    getDatabase: () => ({ run: (sql, params = []) => db.prepare(sql).run(...params) }),
    selectAll: (sql, args = []) => db.prepare(sql).all(...args),
    selectOne: (sql, args = []) => db.prepare(sql).get(...args),
    scheduleSave: () => {}
  });
  // Ordered fixtures bypass the repository because it always stamps the current
  // time; both rows of an audit land exactly as the write path would store them.
  const add = (session, time, ids, reason, status = "provider_accepted") => {
    const id = `recall:${session}:${time}:${reason}`;
    db.prepare(`INSERT INTO memory_recall_audit
      (id, session_id, phase, mode, reason, scope_json, candidate_ids_json, selected_ids_json,
       diagnostics_json, injection_status, created_at) VALUES (?, ?, 'turn', 'auto', ?, '{}', ?, ?, ?, ?, ?)`)
      .run(id, session, reason, JSON.stringify(ids), JSON.stringify(ids),
        JSON.stringify({ injection: { status }, candidateEntries: [{ id: "candidate" }] }), status, time);
    ids.forEach((memoryId, position) => {
      db.prepare("INSERT OR IGNORE INTO memory_versions VALUES(?,1,?,?)").run(memoryId, JSON.stringify(snapshotFields(expectedEntry(memoryId))),time);
      db.prepare("INSERT OR IGNORE INTO memory_recall_audit_entries VALUES(?,'selected',?,?,1)").run(id,memoryId,position);
    });
    return id;
  };
  return { db, repo, add, entries, audit };
}

function expectedEntry(memoryId) {
  return {
    id: memoryId, kind: "preference", content: `content ${memoryId}`, ownerType: "global",
    ownerId: "user:local", primaryTopic: "programming", snapshotAtRecall: true
  };
}

test("Memory Hit API keeps the latest accepted diagnostics across cursor boundaries", (t) => {
  const { repo, add } = fixture(t);
  add("s", "01", ["a", "b", "d"], "first");
  add("s", "02", ["a", "c"], "second");
  add("s", "02", ["a", "a"], "tie");
  add("s", "03", ["c", "e"], "rejected", "not_selected");
  add("other", "04", ["a"], "unrelated");
  const expected = [["a", "tie", "02"], ["c", "second", "02"], ["b", "first", "01"], ["d", "first", "01"]]
    .map(([memoryId, reason, lastHitAt]) => ({ memoryId, reason, lastHitAt, diagnostics: { selectedEntries: [expectedEntry(memoryId)] } }));
  assert.deepEqual(repo.listSessionMemoryHits("s"), expected);
  let cursor = null;
  for (const [i, item] of expected.entries()) {
    const page = repo.listSessionMemoryHitsPage("s", { cursor, limit: 1 });
    assert.deepEqual(page.items, [item]);
    assert.equal(page.hasMore, i < expected.length - 1);
    cursor = page.nextCursor;
    if (page.hasMore) assert.deepEqual(JSON.parse(Buffer.from(cursor, "base64url")), [item.lastHitAt, item.memoryId]);
    else assert.equal(cursor, null);
  }
});

test("Memory Hit ranking ignores accepted hits that a later rejected recall superseded", (t) => {
  const { repo, add } = fixture(t);
  add("s", "01", ["b", "d"], "accepted");
  add("s", "02", ["b"], "rejected", "not_selected");
  add("s", "03", ["d"], "accepted");
  // "b" keeps its accepted row even though it was recalled again later without
  // being injected: the status filter must run before ranking, not after.
  assert.deepEqual(repo.listSessionMemoryHits("s").map(hit => [hit.memoryId, hit.lastHitAt, hit.reason]),
    [["d", "03", "accepted"], ["b", "01", "accepted"]]);
});

test("Memory Hit pages keep the ordering of the full list for every page size", (t) => {
  const { repo, add } = fixture(t);
  for (let i = 0; i < 7; i += 1) add("s", String(10 + i), [`m${i}`, `m${(i + 3) % 7}`], `r${i}`);
  const full = repo.listSessionMemoryHits("s").map(hit => hit.memoryId);
  for (const limit of [1, 2, 3, 20]) {
    const paged = [];
    let cursor = null;
    do {
      const page = repo.listSessionMemoryHitsPage("s", { cursor, limit });
      assert.ok(page.items.length <= limit);
      paged.push(...page.items.map(item => item.memoryId));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(paged, full);
  }
});

test("Recording a recall stores each snapshot once and keeps the audit body small", (t) => {
  const { repo, entries, audit } = fixture(t);
  const ids = ["m1", "m2", "m3"];
  const record = repo.createMemoryRecallAudit({
    id: "recall:new", sessionId: "s", phase: "turn", mode: "auto", reason: "fresh",
    scope: {}, candidateIds: ids, selectedIds: ids,
    diagnostics: {
      injection: { status: "provider_accepted" }, candidateEntries: [{ id: "m1" }],
      selectedEntries: ids.map(expectedEntry)
    }
  });
  assert.deepEqual(record.diagnostics.selectedEntries.map(entry => entry.id), ids);
  assert.deepEqual(entries().map(row => [row.memory_id, row.position]), [["m1", 0], ["m2", 1], ["m3", 2]]);
  const stored = JSON.parse(audit("recall:new").diagnostics_json);
  assert.equal(stored.selectedEntries, undefined);
  assert.equal(stored.candidateEntries, undefined);
  assert.equal(audit("recall:new").injection_status, "provider_accepted");
  // The list still rebuilds the snapshot array from the entries table.
  assert.deepEqual(
    repo.listMemoryRecallAudit({ sessionId: "s" }).map(row => row.diagnostics.selectedEntries.map(entry => entry.id)),
    [ids]);
  assert.deepEqual(repo.listSessionMemoryHits("s").map(hit => hit.memoryId), ids);
});

test("Updating the injection status keeps the column and the audit body in sync", (t) => {
  const { repo, audit } = fixture(t);
  repo.createMemoryRecallAudit({
    id: "recall:injection", sessionId: "s", phase: "turn", mode: "auto", reason: "pending",
    scope: {}, candidateIds: ["m1"], selectedIds: ["m1"],
    diagnostics: { selectedEntries: [expectedEntry("m1")] }
  });
  assert.equal(repo.listSessionMemoryHits("s").length, 0);
  assert.equal(repo.updateMemoryRecallAuditInjection("recall:injection", "provider_accepted"), true);
  assert.equal(audit("recall:injection").injection_status, "provider_accepted");
  assert.equal(JSON.parse(audit("recall:injection").diagnostics_json).injection.status, "provider_accepted");
  assert.deepEqual(repo.listSessionMemoryHits("s").map(hit => hit.memoryId), ["m1"]);
  assert.equal(repo.updateMemoryRecallAuditInjection("recall:injection", "provider_accepted"), false);
});

test("A recall with hundreds of snapshots is still a single write", (t) => {
  const { repo, entries } = fixture(t);
  const ids = Array.from({ length: 300 }, (_, index) => `bulk-${String(index).padStart(3, "0")}`);
  repo.createMemoryRecallAudit({
    id: "recall:bulk", sessionId: "s", phase: "applicable_preference", mode: "auto", reason: "bulk",
    scope: {}, candidateIds: ids, selectedIds: ids,
    diagnostics: { injection: { status: "provider_accepted" }, selectedEntries: ids.map(expectedEntry) }
  });
  assert.deepEqual(entries().map(row => [row.memory_id, row.position]),
    ids.map((id, position) => [id, position]));
  assert.equal(repo.listSessionMemoryHits("s").length, 300);
  const page = repo.listSessionMemoryHitsPage("s", { limit: 20 });
  assert.equal(page.items.length, 20);
  assert.equal(page.hasMore, true);
});

test("A recall recorded before snapshots existed still counts as a hit", (t) => {
  const { db, repo, add } = fixture(t);
  add("s", "01", ["legacy"], "old");
  db.prepare("UPDATE memory_recall_audit_entries SET revision = NULL WHERE audit_id = ?").run("recall:s:01:old");
  db.prepare("UPDATE memory_recall_audit SET diagnostics_json = '{\"injection\":{\"status\":\"provider_accepted\"}}' WHERE id = ?")
    .run("recall:s:01:old");
  // No snapshot: the presentation falls back to the current memory, so the hit
  // must survive with an empty diagnostics object instead of disappearing.
  assert.deepEqual(repo.listSessionMemoryHits("s"),
    [{ memoryId: "legacy", reason: "old", lastHitAt: "01", diagnostics: {} }]);
});

test("revoking or deleting the latest accepted hit restores its predecessor", t => {
  const {repo,add,db} = fixture(t);
  add("s","01",["a"],"first");
  const second = add("s","02",["a"],"second");
  repo.updateMemoryRecallAuditInjection(second,"rejected");
  assert.equal(repo.listSessionMemoryHits("s")[0].reason,"first");
  repo.updateMemoryRecallAuditInjection(second,"provider_accepted");
  assert.equal(repo.listSessionMemoryHits("s")[0].reason,"second");
  db.prepare("DELETE FROM memory_recall_audit WHERE id=?").run(second);
  assert.equal(repo.listSessionMemoryHits("s")[0].reason,"first");
});
