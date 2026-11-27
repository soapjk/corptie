import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CorptieStore} from '../../src/store/corptieStore.mjs';
import {projectWorkspaceTestStore} from './projectWorkspaceTestStore.mjs';
export async function messageResourceTestStore(t,{directory=null,sessionId='session:one',logicalSessionId='logical:one'}={}){
  const owned=!directory;directory??=await mkdtemp(join(tmpdir(),'corptie-message-resource-worker-'));
  const seed=new CorptieStore({dbPath:join(directory,'resources.sqlite'),configPath:join(directory,'resources-config.json'),dataRoot:directory,manageProcessEnvironment:false});
  await seed.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
  seed.createSession({id:sessionId,sessionKind:'assistantChat',provider:'codex-app-server'});
  seed.createLogicalSessionRoute({logicalSessionId,legacySessionId:sessionId,providerId:'codex-app-server',providerThreadId:'resource-fixture',providerSessionId:sessionId,boundCwd:directory,sessionName:'Resource fixture'});
  let closed=false;
  const close=async()=>{if(closed)return;closed=true;await seed.close();if(owned)await rm(directory,{recursive:true,force:true});};
  t?.after(close);
  return {directory,seed,store:projectWorkspaceTestStore(seed),close,sessionId,logicalSessionId,
    setItem:(id,item)=>seed.upsertTimelineItemProjection(sessionId,{id,turnId:id,createdAt:'2026-11-13T06:00:00Z',...item,...(item.images?{rawMetadataJSON:JSON.stringify({images:item.images})}:{})})};
}
