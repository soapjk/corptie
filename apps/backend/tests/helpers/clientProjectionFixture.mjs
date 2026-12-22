import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CorptieStore} from '../../src/store/corptieStore.mjs';
import {projectWorkspaceTestStore} from './projectWorkspaceTestStore.mjs';
import {StateSyncService} from '../../src/application/stateSyncService.mjs';
export const clientStatePorts=seed=>{
 const store=projectWorkspaceTestStore(seed);
 return {revision:()=>store.readClientStateRevision(),snapshot:()=>store.readClientControlPlaneSnapshot({}),changes:after=>store.readClientControlPlaneChanges(after,{})};
};
export const clientStateForTest=seed=>new StateSyncService(clientStatePorts(seed));
export async function clientProjectionFixture(t){
 const directory=await mkdtemp(join(tmpdir(),'corptie-client-projection-'));
 const seed=new CorptieStore({dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory});
 await seed.initialize();const store=projectWorkspaceTestStore(seed);
 t.after(async()=>{await seed.close();await rm(directory,{recursive:true,force:true});});
 const agent=seed.createAgent({id:'agent:projection',name:'Projection',role:'independentContributor'});
 const project=seed.createProject({id:'work:projection',name:'Projection',contributorAgentIds:[agent.agentId]});
 const task=seed.createWorkerSession({id:'session:projection',projectId:project.id,title:'Projection',mainAgentId:agent.agentId});
 const addSession=(id='session:projection',options={})=>{
  const sessionKind = options.sessionKind ?? 'worker';
  const workerSessionId = sessionKind === 'worker' ? id : null;
  const logicalSessionId = workerSessionId ?? `logical:${id}`;
  const projectId = sessionKind === 'assistantChat' ? null : project.id;
  if (workerSessionId && workerSessionId !== task.id) {
    seed.createWorkerSession({id:workerSessionId, projectId:project.id, title:'Projection', mainAgentId:agent.agentId});
  }
  seed.createSession({id,title:id,sessionKind,provider:'provider:test',projectId,workerSessionId,agentId:agent.agentId,status:'complete',...options});
  seed.createLogicalSessionRoute({logicalSessionId,sessionKind,projectId,legacySessionId:id,providerThreadId:`native:${id}`,providerSessionId:`native:${id}`,providerId:options.provider ?? 'provider:test',boundCwd:directory,sessionName:id.replaceAll(':','_')});
  return seed.getSession(id);
 };
 return {seed,store,agent,project,task,addSession,directory,sync:clientStateForTest(seed)};
}
