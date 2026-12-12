import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionAuthorizationResolver } from '../src/application/artifactAuthorization.mjs';
import { canManageArtifact, canReadArtifact } from '../src/domain/sessionAuthorization.mjs';

function fixture() {
  const logical = { logicalSessionId:'logical:one',legacySessionId:'s',projectId:'p',agentId:'a',
    sessionKind:'worker',lifecycleState:'in_progress',routingVersion:2,ownershipRevision:3,
    activeBinding:{bindingId:'binding',routingVersion:2} };
  const calls = [];
  const store = { getLogicalSession:()=>{ calls.push('logical'); return logical; },
    getSession:()=>{ calls.push('session'); return {id:'s',projectId:'p',agentId:'a',sessionKind:'worker',taskId:'historical'}; },
    getAgent:()=>{ calls.push('role'); return {agentId:'a'}; },
    getProject:()=>{ calls.push('project'); return {id:'p'}; },
    getTask:()=>{ throw new Error('canonical authorization must not read Task'); } };
  return {logical,calls,resolver:new SessionAuthorizationResolver({store})};
}

test('canonical Artifact authorization reuses identity reads and removes Task lookup', () => {
  const f=fixture();
  const scope=f.resolver.resolve({authenticatedLogicalSessionId:'logical:one',sessionId:'s',actorId:'a',providerBindingId:'binding'});
  assert.equal(scope.taskId,null);
  assert.equal(scope.canonicalOwnership,true);
  assert.deepEqual(f.calls,['logical','session','role','project']);
  const revision=scope.authorizationRevision;
  f.logical.ownershipRevision++;
  assert.notEqual(f.resolver.resolve({authenticatedLogicalSessionId:'logical:one'}).authorizationRevision,revision);
});

test('canonical Artifact authorization rejects stale routes and projection drift', () => {
  for (const change of [l=>l.activeBinding=null,l=>l.activeBinding.routingVersion=1,l=>l.projectId='other',l=>l.agentId='other']) {
    const f=fixture();change(f.logical);
    assert.throws(()=>f.resolver.resolve({authenticatedLogicalSessionId:'logical:one'}));
  }
});

test('Artifact access never crosses Project or private chat ownership', () => {
  const artifact={projectId:'p',scope:'session',boundSessionId:'s',status:'active'};
  const worker={kind:'worker',canonicalOwnership:true,projectId:'p',sessionId:'s',taskId:null};
  assert.equal(canManageArtifact(worker,artifact,{},()=>{}),true);
  assert.equal(canManageArtifact({...worker,sessionId:'other'},artifact,{},()=>{}),false);
  assert.equal(canManageArtifact(worker,{...artifact,scope:'task',boundTaskId:null},{},()=>{}),false);
  for (const kind of ['worker','projectChat','local_user','platform_admin'])
    assert.equal(canReadArtifact({kind,projectId:'other'},artifact,{}),false);
  assert.equal(canReadArtifact({kind:'assistantChat',sessionId:'other'},artifact,{}),false);
  assert.equal(canReadArtifact({kind:'assistantChat',sessionId:'s'},artifact,{}),true);
});
