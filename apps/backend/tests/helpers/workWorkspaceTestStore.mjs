import {taskWorktreeDomainHandlers} from '../../src/store/taskWorktreeDomain.mjs';
import {workWorkspaceDataHandlers} from '../../src/store/workWorkspaceDataCommands.mjs';
import {randomUUID} from 'node:crypto';
import {AsyncCorptieStore} from '../../src/store/asyncCorptieStore.mjs';

const ports=new WeakMap();
// Test fixture adaptation only: seeding/inspection may keep its synchronous
// connection, but application code exercises the actual central Worker port.
export function workWorkspaceTestStore(seed){
 if(seed instanceof AsyncCorptieStore)return seed;
 if(!seed?.dbPath||typeof seed.initialize!=='function')return workspaceGitFakePort(seed); // Unit fixtures use explicit in-memory command ports.
 if(ports.has(seed))return ports.get(seed);
 const store=new AsyncCorptieStore({dbPath:seed.dbPath,configPath:seed.configPath,dataRoot:seed.dataRoot,config:seed.config??{},readRuntimeConfiguration:()=>({config:seed.config??{},defaultProviderId:seed.testDefaultProviderId??null}),readConcurrency:1,startupTimeoutMs:10000});
 let initializing;
 const ready=()=>initializing??=store.initialize();
 const originalClose=seed.close.bind(seed);
 seed.close=async(...args)=>{await store.close();return originalClose(...args);};
 const port=new Proxy(store,{get(target,key){
  const value=Reflect.get(target,key,target);
  if(typeof value!=='function')return value;
  if(key==='close')return target.close.bind(target);
  return async(...args)=>{await ready();return value.apply(target,args);};
 }});
 ports.set(seed,port);return port;
}

// Git algorithm fixtures deliberately fake persistence; Worker/fault tests use
// real AsyncCorptieStore above. No production module imports this adapter.
function workspaceGitFakePort(seed){
 if(!seed)return seed;
 const effects=new Map(),release=new Map();
 seed.readGitRepositoryForPath??=async()=>null;
 seed.readGitMutationScope??=async(repositoryId,path)=>({repositoryId,path});
 seed.claimGitWorkspaceEffect??=async input=>{const claim={effectId:randomUUID(),claimId:randomUUID(),scope:input.scope};effects.set(claim.effectId,claim);return claim;};
 seed.settleGitWorkspaceEffect??=async(claim,result)=>{assertFakeClaim(effects,claim);effects.delete(claim.effectId);return result;};
 seed.readWorkspaceSnapshotBase??=async()=>null;
 if(seed.updateWorktreeIntegrationJob){
   seed.transitionWorktreeIntegrationJob??=async(expected,patch)=>{const current=seed.getWorktreeIntegrationJob(expected.id);if(JSON.stringify(current)!==JSON.stringify(expected))throw Object.assign(new Error('Integration fixture changed'),{code:'INTEGRATION_JOB_STATE_CHANGED'});return seed.updateWorktreeIntegrationJob(expected.id,patch);};
   seed.readUncertainWorktreeIntegrationEffect??=async()=>null;
   seed.holdWorktreeIntegrationOutcome??=async id=>workWorkspaceDataHandlers.holdWorktreeIntegrationOutcome(seed,id);
 }
 if(seed.selectAll&&seed.readTaskDeliveryParticipation)seed.readTaskHierarchyDecoration??=async id=>taskWorktreeDomainHandlers.readTaskHierarchyDecoration(seed,id);
 if(seed.updateWorktreeIntegrationJob){
   seed.assertTaskIntegrationGraphFresh??=async graph=>workWorkspaceDataHandlers.assertTaskIntegrationGraphFresh(seed,graph);
   seed.readTaskIntegrationGroupOrder??=async groups=>workWorkspaceDataHandlers.readTaskIntegrationGroupOrder(seed,groups);
 }
 seed.readWorktreeIntegrationAncestors??=async ids=>workWorkspaceDataHandlers.readWorktreeIntegrationAncestors(seed,ids);
 seed.assertTaskWorktreesIdle??=async(ids,includeQueued)=>{for(const id of ids)for(const route of seed.listLogicalSessionsByWorkspaceId?.(id)??[]){const session=seed.getSession(route.legacySessionId),blocker=seed.getSessionRuntimeBlocker?.(route.legacySessionId,{includeQueued});if(['running','blocked'].includes(session?.status)||blocker)throw Object.assign(new Error('Fixture Session still has runtime work.'),{code:'TASK_HIERARCHY_BUSY',busyContext:{worktreeId:id,sessionId:route.logicalSessionId??route.legacySessionId,sessionTitle:session?.title??null,...(blocker??{reason:'ACTIVE_TURN'})}});}};
 seed.claimArchivedSessionRuntimeRelease??=async(sessionId,reason)=>{const claim={allowed:true,sessionId,reason,claimId:randomUUID()};release.set(sessionId,claim);return claim;};
 seed.settleArchivedSessionRuntimeRelease??=async(claim,{outcome,reason})=>{if(release.get(claim.sessionId)?.claimId!==claim.claimId)throw new Error('Release claim changed');if(outcome==='completed')await seed.markSessionRuntimeReleased?.(claim.sessionId,reason);release.delete(claim.sessionId);return {outcome};};
 seed.prepareSessionRuntimeRestore??=async sessionId=>({sessionId});
 seed.settleSessionRuntimeRestore??=async(claim,outcome)=>{if(outcome==='completed')await seed.clearSessionRuntimeReleaseReceipt?.(claim.sessionId);return {outcome};};
 return seed;
}
function assertFakeClaim(effects,claim){if(effects.get(claim.effectId)?.claimId!==claim.claimId)throw new Error('Git fixture claim owner changed.');}
