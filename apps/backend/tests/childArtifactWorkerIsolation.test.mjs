import { assertDeliveryGrants } from "../src/application/childArtifactSelection.mjs";
import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { ChildArtifactReadPool } from '../src/store/childArtifactReadPool.mjs';

test('blocked child recovery is bounded, rejects excess work and never falls back to synchronous SQL', async () => {
  const pool = new ChildArtifactReadPool({ dbPath: ':memory:', size: 1, maxQueueDepth: 1,
    requestTimeoutMs: 100, queueTimeoutMs: 100,
    createWorker: testWorkerAt(new URL('./fixtures/blockedDatabaseReadWorker.mjs', import.meta.url)) });
  let beats = 0;
  const timer = setInterval(() => beats++, 10);
  try {
    const first = pool.readChildArtifacts({ workerSessionId: 'one' });
    assert.equal(pool.readChildArtifacts({ workerSessionId: 'one' }), first, 'duplicate recovery must share a request');
    // Scheduling and request completion remain asynchronous even for a wedged reader.
    const results = await Promise.allSettled([first, pool.readChildArtifacts({ workerSessionId: 'two' }),
      pool.readChildArtifacts({ workerSessionId: 'three' })]);
    assert.ok(beats >= 3);
    assert.ok(results.every(result => result.status === 'rejected'));
    assert.ok(results.some(result => result.reason.code === 'TIMELINE_READ_OVERLOADED'));
    assert.ok(results.some(result => ['BACKGROUND_READ_TIMEOUT', 'TIMELINE_READ_QUEUE_TIMEOUT'].includes(result.reason.code)));
  } finally {
    clearInterval(timer);
    await pool.close();
  }
  await assert.rejects(pool.readChildArtifacts({ workerSessionId: 'closed' }), { code: 'TIMELINE_READ_POOL_CLOSED' });
});

test("a fixed child delivery cannot substitute a sibling, newer version or alternative grant", () => {
  const owner = { id: "session:worker", legacy_session_id: "session:run", project_id: "p" };
  const artifact = { artifactId: "artifact:a", scope: "session", boundSessionId: "session:other" };
  const active = { artifactId: artifact.artifactId, referenceId: "exact", projectId: "p",
    sessionId: "session:run", pinnedVersion: 1 };
  const pins = [{ version: 1, referenceIds: ["exact"] }];
  assertDeliveryGrants(owner, artifact, pins, [active]);
  for (const changes of [{ revokedAt: "now" }, { pinnedVersion: 2 }, { sessionId: owner.id },
    { projectId: "other" }, { artifactId: "artifact:b" }]) {
    assert.throws(() => assertDeliveryGrants(owner, artifact, pins,
      [{ ...active, ...changes }, { ...active, referenceId: "other" }]),
    { code: "CHILD_ARTIFACT_VERSION_UNAVAILABLE" });
  }
});
