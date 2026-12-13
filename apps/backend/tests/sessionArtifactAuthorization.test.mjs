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

test('the live resource binds the worker without granting access to Task artifacts', () => {
  const f=fixture();
  Object.assign(f.logical,{workResourceId:'historical',currentSessionId:'s'});
  const input={authenticatedLogicalSessionId:'logical:one',routingVersion:2};
  const resolved=f.resolver.resolve(input);
  assert.equal(resolved.taskId,null);
  assert.equal(resolved.sessionOwned,true);
  assert.equal(resolved.workResourceId,'historical');
  f.logical.activeBinding.permissionSnapshot={restricted:true};
  const changed=f.resolver.resolve(input);
  assert.notEqual(changed.permissionRevision,resolved.permissionRevision);
  assert.notEqual(changed.authorizationRevision,resolved.authorizationRevision);
  for (const patch of [{currentSessionId:'other'},{workResourceId:null},{workResourceId:'another'},
    {deletionStatus:'deleting'},{transitionState:'switching'},{archived:true},{deletedAt:'now'}]) {
    const previous={...f.logical};
    Object.assign(f.logical,patch);
    assert.throws(()=>f.resolver.resolve(input),{code:'ARTIFACT_SESSION_BINDING_INVALID'});
    for (const key of Object.keys(patch)) delete f.logical[key];
    Object.assign(f.logical,previous);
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
