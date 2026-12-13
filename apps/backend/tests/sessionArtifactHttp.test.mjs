import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSessionArtifactHttp } from '../src/application/sessionArtifactHttp.mjs';

const owner = { logicalSessionId: 'logical:one', historicalSessionId: 'legacy-one', projectId: 'p' };
function harness(prefix = '') {
  const calls = [];
  const args = { request: { method: 'GET' }, response: {}, prefix,
    url: new URL(`http://local${prefix}/sessions/logical%3Aone/artifacts?limit=1&includeTotal=false`),
    actorId: 'user:one', writesAllowed: true, revalidate: () => calls.push('authorize'),
    service: { store: { getSessionOwnership: id => { calls.push(['owner',id]); return owner; },
      countArtifactsReferencedBySession: () => { throw new Error('unrequested count'); } },
    listForOwnedSession: (_context, resolved, page) => {
      assert.equal(resolved, owner); assert.deepEqual(page, { limit: 2, offset: 0 });
      return [{ artifactId:'a', versions:[{ version:2, storageKey:'/private/key' }],
        audit:[{ action:'created', details:{ idempotencyKey:'private' } }] },{ artifactId:'b' }];
    } }, sendJson: (_response, status, body) => { args.result = { status, body }; } };
  return { args, calls };
}
for (const prefix of ['', '/client/v1']) test(`session artifact paging uses one owner lookup and no total: ${prefix}`, async () => {
  const { args, calls } = harness(prefix);
  assert.equal(await handleSessionArtifactHttp(args), true);
  assert.equal(args.result.body.nextOffset, 1);
  assert.deepEqual(args.result.body.artifacts, [{ artifactId:'a', versions:[{ version:2 }], audit:[{ action:'created' }] }]);
  assert.equal(args.result.body.logicalSessionId, owner.logicalSessionId);
  assert.equal(Object.hasOwn(args.result.body,'totalCount'), false);
  assert.equal(calls.filter(Array.isArray).length, 1);
});
test('session publish retains resource/reference/idempotency identity and derives target from route', async () => {
  const { args } = harness('/client/v1');
  args.request.method = 'POST'; args.url = new URL('http://local/client/v1/sessions/logical%3Aone/artifacts/resource%3Aa/publish');
  const input = { referenceId:'ref:a',idempotencyKey:'request-1',content:'draft',expectedResourceVersion:4,
    expectedPinnedVersion:2,expectedPinnedHash:'a'.repeat(64) };
  args.readJson = () => input;
  args.service.publishAndRepin = (context,id,value) => {
    assert.equal(id,'resource:a'); assert.equal(context.actorId,'user:one');
    assert.deepEqual(value,{ ...input,logicalSessionId:'logical:one',sessionId:'legacy-one' });
    return { artifactId:id,referenceId:value.referenceId,idempotentReplay:true,
      artifact:{artifactId:id,boundSessionId:'legacy-one'},reference:{referenceId:value.referenceId,sessionId:'legacy-one'} };
  };
  await handleSessionArtifactHttp(args);
  assert.equal(args.result.status,201); assert.equal(args.result.body.idempotentReplay,true);
  assert.equal(args.result.body.reference.sessionId,'logical:one');
  assert.equal(args.result.body.artifact.boundSessionId,'logical:one');
  assert.equal(args.result.body.reference.referenceId,'ref:a');
});
test('read-only device cannot publish or resolve an owner', async () => {
  const { args, calls } = harness(); args.request.method='POST';args.writesAllowed=false;
  args.url=new URL('http://local/sessions/logical%3Aone/artifacts/a/publish');
  await assert.rejects(handleSessionArtifactHttp(args),{code:'DEVELOPMENT_PREVIEW_READ_ONLY'});
  assert.equal(calls.length,0);
});
test('body cannot select a different owner', async () => {
  const { args } = harness(); args.request.method='POST';
  args.url=new URL('http://local/sessions/logical%3Aone/artifacts/a/publish');
  args.readJson=()=>({referenceId:'ref:a',logicalSessionId:'logical:other'});
  await assert.rejects(handleSessionArtifactHttp(args),{code:'ARTIFACT_INVALID_INPUT'});
});
