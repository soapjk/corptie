import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MemorySkillRepository } from "../src/store/repositories/memorySkillRepository.mjs";

function memoryHitFixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE memory_recall_audit(session_id, created_at, selected_ids_json, diagnostics_json, reason)");
  const insert = db.prepare("INSERT INTO memory_recall_audit VALUES (?, ?, ?, ?, ?)");
  const add = (session, time, ids, reason, status = "provider_accepted") =>
    insert.run(session, time, JSON.stringify(ids), JSON.stringify({ injection: { status }, reason }), reason);
  const repo = new MemorySkillRepository({ selectAll: (sql, args) => db.prepare(sql).all(...args) });
  return { add, repo };
}

test("Memory Hit API keeps the latest accepted diagnostics across cursor boundaries", (t) => {
  const { add, repo } = memoryHitFixture(t);
  add("s", "01", ["a", "b", "d"], "first");
  add("s", "02", ["a", "c"], "second");
  add("s", "02", ["a", "a"], "tie");
  add("s", "03", ["c", "e"], "rejected", "not_selected");
  add("other", "04", ["a"], "unrelated");
  const expected = [["a", "tie", "02"], ["c", "second", "02"], ["b", "first", "01"], ["d", "first", "01"]]
    .map(([memoryId, reason, lastHitAt]) => ({ memoryId, reason, lastHitAt, diagnostics: { injection: { status: "provider_accepted" }, reason } }));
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
  const { add, repo } = memoryHitFixture(t);
  add("s", "01", ["b", "d"], "accepted");
  add("s", "02", ["b"], "rejected", "not_selected");
  add("s", "03", ["d"], "accepted");
  // "b" keeps its accepted row even though it was recalled again later without
  // being injected: the status filter must run before ranking, not after.
  assert.deepEqual(repo.listSessionMemoryHits("s").map(hit => [hit.memoryId, hit.lastHitAt, hit.reason]),
    [["d", "03", "accepted"], ["b", "01", "accepted"]]);
});

test("Memory Hit pages keep the ordering of the full list for every page size", (t) => {
  const { add, repo } = memoryHitFixture(t);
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
