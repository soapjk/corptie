import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChatResourceService} from '../src/application/chatResourceService.mjs';
import {MemoryExtractionScheduler} from '../src/application/memoryExtractionScheduler.mjs';
import {AsyncMemoryTopicService} from '../src/application/asyncMemoryTopicService.mjs';
import {createPersistentRuntimeLifecycle} from '../src/application/persistentRuntimeLifecycle.mjs';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const PNG=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0]);

test('Chat resource pause drains accepted nested file work and rejects new imports until resume',async t=>{
 const root=await mkdtemp(join(tmpdir(),'corptie-chat-drain-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const service=new ChatResourceService({environmentRoot:root});await service.initialize();
 const source={sessionId:'source'},target={sessionId:'target'};
 const image=await service.importImageData(source,PNG,'image.png');
 const entered=deferred(),release=deferred(),read=service.readImage.bind(service);
 Object.defineProperty(service,'readImage',{value:async(...args)=>{entered.resolve();await release.promise;return read(...args);}});
 const copying=service.copyForkMetadata({images:[image]},source,target);
 await entered.promise;let paused=false;
 const pausing=service.pause().then(()=>{paused=true;});
 await Promise.resolve();assert.equal(paused,false);
 await assert.rejects(service.importImageData(target,PNG,'new.png'),{code:'CHAT_RESOURCE_PAUSED'});
 release.resolve();const copied=await copying;await pausing;
 assert.deepEqual(await readFile(join(root,copied.images[0].managedPath)),PNG);
 assert.equal(service.lifecycleFlights.size,0);
 await service.resume();await service.importImageData(target,PNG,'resumed.png');
 await service.close();await assert.rejects(service.removeUnsentImage(target,copied.images[0].managedPath),{code:'CHAT_RESOURCE_CLOSED'});
});

test('memory extraction pause drains its active job and resumes pending jobs after a failed migration',async()=>{
 const jobs=new Map(),entered=deferred(),release=deferred(),second=deferred();let available=true,reads=0;
 const assertOpen=()=>{assert.equal(available,true,'No database call may escape the pause barrier.');reads++;};
 const store={getSession:async id=>{assertOpen();return {id};},enqueueMemoryExtraction:async id=>{assertOpen();jobs.set(id,{session_id:id,reason:'session_end',updated_at:id});},
  nextMemoryExtractionJob:async()=>{assertOpen();return jobs.values().next().value??null;},
  finishMemoryExtractionJob:async id=>{assertOpen();jobs.delete(id);if(id==='second')second.resolve();},
  nextMemoryExtractionWakeAt:async()=>{assertOpen();return jobs.size?new Date().toISOString():null;},
  resumeBlockedMemoryExtractionJobs:async()=>{assertOpen();}};
 const scheduler=new MemoryExtractionScheduler({store,extractor:{extractPageFromSession:async id=>{if(id==='first'){entered.resolve();await release.promise;}return {hasMore:false,nextSequence:1};}}});
 try{
  await scheduler.request('first');scheduler.timer?.ref();await entered.promise;await scheduler.request('second');
  let paused=false;const pausing=scheduler.pause().then(()=>{paused=true;});await Promise.resolve();assert.equal(paused,false);
  release.resolve();await pausing;assert.equal(jobs.has('second'),true);
  available=false;const count=reads;scheduler.wakeForCommittedMessage();await scheduler.request('ignored');await Promise.resolve();assert.equal(reads,count);
  available=true;await scheduler.resume();scheduler.timer?.ref();await second.promise;assert.equal(jobs.size,0);
 }finally{available=true;release.resolve();await scheduler.close();}
});

test('topic pause waits for admission and model flights while retaining pending work for resume',async()=>{
 const admitted=deferred(),admissionRelease=deferred(),modelEntered=deferred(),modelRelease=deferred();
 let first=true,profile=null,version=0,reservation,models=0;
 const session={id:'topic:session'};
 const store={query(){},readMemoryTopicSnapshot:async()=>{if(first){first=false;admitted.resolve();await admissionRelease.promise;}return {session,scopeProof:'scope',profile,profileHash:String(version),idle:true,project:null,taskTitle:''};},
  command:async(method,[{args:[input]}])=>{if(method==='reserveMemoryTopicRequest'){reservation=input.requestId;return true;}
   assert.equal(method,'commitMemoryTopicProfile');assert.equal(input.requestId,reservation);assert.equal(input.expectedProfileHash,String(version));profile=input.profile;version++;return {profileHash:String(version)};}};
 const topics=new AsyncMemoryTopicService({store,classify:async()=>{models++;modelEntered.resolve();await modelRelease.promise;return {topics:['programming'],contexts:['development'],keywords:['retained']};}});
 try{
  const admission=topics.requestUpdate(session,'Please implement the retained request');await admitted.promise;
  let paused=false;const pausing=topics.pause().then(()=>{paused=true;});await Promise.resolve();assert.equal(paused,false);
  admissionRelease.resolve();await admission;await pausing;
  await topics.flushPending(session.id);assert.equal(models,0);
  await topics.resume();await modelEntered.promise;
  let modelDrained=false;const again=topics.pause().then(()=>{modelDrained=true;});await Promise.resolve();assert.equal(modelDrained,false);
  modelRelease.resolve();await again;assert.deepEqual(profile.keywords,['retained']);assert.equal(topics.inFlight.size,0);
  await topics.resume();await topics.close();assert.equal(topics.pending.size,0);
 }finally{admissionRelease.resolve();modelRelease.resolve();await topics.close();}
});

test('persistent runtime suspends the database only after every host resource pause has drained',async()=>{
 const entered=deferred(),release=deferred(),calls=[];
 const lifecycle=createPersistentRuntimeLifecycle({
  turnObservability:{flush(){},close(){}},runtimeActivity:{stopTimers(){},closeTimelinePublisher(){},waitForMaintenance:async()=>{}},
  stateSyncPublisher:{cancelPendingPublish(){}},scheduledSessionTaskService:{stop(){}},getResetForecastMonitor:()=>null,
  openClackyManager:{stop:async()=>{}},feishuGateway:{close:async()=>{}},codexRuntime:{close:async()=>{}},claudeManager:{close:async()=>{}},
  pauseDomainEffects:async()=>calls.push('effects'),
  chatResourceService:{pause:async()=>{entered.resolve();await release.promise;calls.push('files');}},
  memoryExtractionScheduler:{pause:async()=>calls.push('extraction')},memoryTopicService:{pause:async()=>calls.push('topics')},
  closeTimelineReadPool:async()=>calls.push('timeline'),domainStore:{suspend:async()=>calls.push('database')}});
 const pausing=lifecycle.quiescePersistentRuntime();await entered.promise;
 assert.equal(calls.includes('database'),false);release.resolve();await pausing;
 assert.ok(calls.indexOf('files')<calls.indexOf('database'));assert.ok(calls.indexOf('extraction')<calls.indexOf('database'));assert.ok(calls.indexOf('topics')<calls.indexOf('database'));
});

test('interval refresh coalesces messages while sends read the last completed topic', async () => {
  const session = { id: 'topic-interval' };
  let reads = 0, profile = { topics: ['programming'], contexts: ['development'], keywords: ['prior'] };
  const classified = deferred(), release = deferred();
  const store = { query() {}, async readMemoryTopicSnapshot() {
    reads++;
    return { session, scopeProof: 'scope', profile, profileHash: 'version', idle: true };
  }, async command(method, [{ args: [input] }]) {
    if (method === 'reserveMemoryTopicRequest') return true;
    profile = input.profile;
    return { profileHash: 'version' };
  } };
  const topics = new AsyncMemoryTopicService({ store, classify: async ({ message }) => {
    classified.resolve(message);
    await release.promise;
    return { topics: ['programming'], contexts: ['development'], keywords: ['updated'] };
  } });
  try {
    topics.rememberProfile(session.id, profile);
    topics.noteMessage(session, 'first message');
    topics.noteMessage(session, 'second message');
    assert.equal(reads, 0);
    topics.refreshChangedSessions();
    assert.equal(await classified.promise, 'first message\nsecond message');
    assert.deepEqual(topics.cachedProfile(session.id).keywords, ['prior']);
    const job = topics.pending.get(session.id);
    release.resolve();
    await job.completion;
    assert.deepEqual(topics.cachedProfile(session.id).keywords, ['updated']);
    const before = reads;
    topics.refreshChangedSessions();
    assert.equal(reads, before);
  } finally { release.resolve(); await topics.close(); }
});
