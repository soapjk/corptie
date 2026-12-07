import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { migrateArtifactMetadataIndex } from '../src/store/migrations/artifactTaxonomyMigrations.mjs';
import { NativeDatabase } from '../src/store/nativeDatabase.mjs';
import {CorptieStore} from '../src/store/corptieStore.mjs';

test('Artifact locator uses primary key and FTS rowid; durable coalescing keeps only metadata across restart',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'artifact-index-isolation-'));
  const options={dbPath:join(directory,'test.sqlite'),configPath:join(directory,'config.json')};
  let store=new CorptieStore(options);
  try {
    await store.initialize();
    const input={artifactId:'artifact:test',projectId:'work:test',title:'Before',body:'searchable body'};
    store.enqueueArtifactSearchDocument(input);
    store.enqueueArtifactSearchDocument({...input,title:'After',body:undefined});
    await store.close();
    store=new CorptieStore(options); await store.initialize();
    await store.flushArtifactIndex();
    const locator=store.selectOne('SELECT fts_rowid FROM artifact_search_rows WHERE artifact_id=?',[input.artifactId]);
    const document=store.selectOne('SELECT title,body FROM artifact_search_fts WHERE rowid=?',[locator.fts_rowid]);
    assert.deepEqual(document,{title:'After',body:''});
    assert.equal(store.selectOne('SELECT COUNT(*) AS n FROM artifact_index_jobs').n,0);
    assert.match(JSON.stringify(store.selectAll('EXPLAIN QUERY PLAN SELECT fts_rowid FROM artifact_search_rows WHERE artifact_id=?',[input.artifactId])),/SEARCH.*INDEX/);
    assert.match(JSON.stringify(store.selectAll('EXPLAIN QUERY PLAN SELECT body FROM artifact_search_fts WHERE rowid=?',[locator.fts_rowid])),/INDEX .*=/);
    assert.throws(()=>store.runInTransaction(()=>{store.enqueueArtifactSearchDocument({...input,title:'Rollback'});throw new Error('abort');}));
    await store.flushArtifactIndex();
    assert.equal(store.selectOne('SELECT title FROM artifact_search_fts WHERE rowid=?',[locator.fts_rowid]).title,'After');
  } finally {await store.close();await rm(directory,{recursive:true,force:true});}
});

test("artifact search returns visible matches while usage persistence is held", async () => {
  const {AsyncArtifactService} = await import("../src/application/asyncArtifactService.mjs");
  const gate = Promise.withResolvers();
  const result = { artifact:{artifactId:"one"}, version:{version:1} };
  const store = {
    query: async () => ({recordUsage:true, results:[result]}),
    command: async (method, [{args}]) => {
      assert.equal(method, "recordArtifactSearchUsage");
      assert.deepEqual(args[1], [{artifactId:"one",version:1}]);
      await gate.promise;
    }
  };
  const service = new AsyncArtifactService({store});
  try {
    assert.deepEqual(await service.search({sessionId:"one"}, "test"), {results:[result]});
    assert.equal(service.hostFlights.size, 1);
  } finally { gate.resolve(); await service.close(); }
});

test("legacy FTS rows keep metadata and locators when body indexing is retired", () => {
  const db = new NativeDatabase(":memory:");
  try {
    db.run(`CREATE VIRTUAL TABLE artifact_search_fts USING fts5(artifact_id UNINDEXED,project_id UNINDEXED,title,summary,kind,category_path,tags,aliases,keywords,body);
      CREATE TABLE artifact_index_jobs(body TEXT);
      INSERT INTO artifact_index_jobs VALUES ('old pending body');
      INSERT INTO artifact_search_fts(rowid,artifact_id,title,body) VALUES(75,'a','needle','bodyonly');`);
    for (let pass = 0; pass < 2; pass++) migrateArtifactMetadataIndex(db);
    assert.equal(db.get("SELECT rowid FROM artifact_search_fts WHERE artifact_search_fts MATCH 'needle'").rowid, 75);
    assert.equal(db.get("SELECT count(*) AS n FROM artifact_search_fts WHERE artifact_search_fts MATCH 'bodyonly'").n, 0);
    assert.equal(db.get("SELECT body FROM artifact_index_jobs").body, null);
  } finally { db.close(); }
});
