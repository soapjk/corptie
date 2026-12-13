import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ArtifactService } from '../src/application/artifactService.mjs';

test('migrated publication replays original fingerprint without Task reads or writes', () => {
  const contentHash=createHash('sha256').update('saved').digest('hex');
  const request={artifactId:'a',taskId:'old-task',expectedResourceVersion:4,expectedPinnedVersion:1,
    contentHash,mimeType:'text/markdown',summary:'summary',approvalStatus:'approved',referenceId:'ref'};
  const operation={legacy_task_id:'old-task',logical_session_id:'logical:one',project_id:'p',artifact_id:'a',
    reference_id:'ref',version:2,content_hash:contentHash,operation_status:'completed',
    request_fingerprint:createHash('sha256').update(JSON.stringify(request)).digest('hex')};
  const artifact={artifactId:'a',projectId:'p',boundSessionId:'s',scope:'session',visibility:'session_private',
    status:'active',resourceVersion:5,currentVersion:2,summary:'summary'};
  const reference={referenceId:'ref',artifactId:'a',sessionId:'s',projectId:'p',versionPolicy:'fixed',pinnedVersion:2};
  const version={artifactId:'a',version:2,contentHash,byteLength:5};
  const store={getProject:()=>({id:'p'}),getArtifact:()=>artifact,
    getArtifactAuthorizationRecords:(id,ref,number)=>{
      assert.deepEqual([id,ref,number],['a','ref',2]);
      return {artifact,reference,version};
    },
    getArtifactWorkerPublishOperation:()=>operation,
    listArtifactVersions:()=>[version],listArtifactReferences:()=>[reference],listArtifactAudit:()=>[],
    records:{artifact:{closingDelivery:()=>null}},
    getTask:()=>{throw new Error('unexpected Task read');},runInTransaction:()=>{throw new Error('unexpected write');}};
  const service=new ArtifactService({store});
  const input={logicalSessionId:'logical:one',sessionId:'s',idempotencyKey:'retry',content:'saved',
    expectedResourceVersion:4,expectedPinnedVersion:1,referenceId:'ref'};
  const context={kind:'local_user',projectId:'p'};
  const result=service.publishAndRepinDatabaseSteps(context,'a',input).next();
  assert.equal(result.done,true);
  assert.equal(result.value.idempotentReplay,true);
  assert.equal(result.value.referenceId,'ref');
  assert.equal(result.value.contentHash,contentHash);
  for (const patch of [{content:'different'},{referenceId:'other'},{expectedPinnedHash:contentHash}])
    assert.throws(()=>service.publishAndRepinDatabaseSteps(context,'a',{...input,...patch}).next(),
      {code:'ARTIFACT_IDEMPOTENCY_CONFLICT'});
});
