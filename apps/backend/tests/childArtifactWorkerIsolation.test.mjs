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
    const first = pool.readChildArtifacts({ taskId: 'one' });
    assert.equal(pool.readChildArtifacts({ taskId: 'one' }), first, 'duplicate recovery must share a request');
    // Scheduling and request completion remain asynchronous even for a wedged reader.
    const results = await Promise.allSettled([first, pool.readChildArtifacts({ taskId: 'two' }),
      pool.readChildArtifacts({ taskId: 'three' })]);
    assert.ok(beats >= 3);
    assert.ok(results.every(result => result.status === 'rejected'));
    assert.ok(results.some(result => result.reason.code === 'TIMELINE_READ_OVERLOADED'));
    assert.ok(results.some(result => ['BACKGROUND_READ_TIMEOUT', 'TIMELINE_READ_QUEUE_TIMEOUT'].includes(result.reason.code)));
  } finally {
    clearInterval(timer);
    await pool.close();
  }
  await assert.rejects(pool.readChildArtifacts({ taskId: 'closed' }), { code: 'TIMELINE_READ_POOL_CLOSED' });
});
