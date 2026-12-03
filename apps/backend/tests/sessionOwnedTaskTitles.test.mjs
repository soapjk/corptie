import assert from "node:assert/strict";
import test from "node:test";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { migrateSessionOwnedTaskTitles } from "../src/store/migrations/sessionOwnedTaskTitles.mjs";
import { reserveStartupSession, failReservedSession } from "../src/store/startupSessionIdentity.mjs";
import { SessionBindingRepository } from "../src/agent-provider/sessionBindingRepository.mjs";

test("migration replays linked summary renames only on the current Worker", t => {
  const db = new NativeDatabase(":memory:");
  t.after(() => db.close());
  db.run(`CREATE TABLE tasks(id TEXT PRIMARY KEY,current_session_id TEXT,title TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,task_id TEXT,title TEXT,deleted_at TEXT);
    CREATE TABLE task_summary_versions(task_id TEXT,generation INTEGER,content_json TEXT);
    CREATE TABLE execution_spaces(id TEXT); CREATE TABLE project_session_startup_operations(id TEXT);
    INSERT INTO tasks VALUES('t','current','C'),('manual','s','different'),('pending',NULL,'draft');
    INSERT INTO sessions VALUES('current','t','A',NULL),('old','t','history',NULL),('s','manual','manual',NULL);`);
  for (const [generation, from, to] of [[1,'A','B'],[2,'B','C']]) {
    db.run('INSERT INTO task_summary_versions VALUES (?,?,?)',['t',generation,
      JSON.stringify({basis:{sessionID:'current'},titleChange:{from,to}})]);
  }
  migrateSessionOwnedTaskTitles({db,selectAll:(sql,params)=>db.all(sql,params)});
  assert.deepEqual(db.all('SELECT title FROM sessions ORDER BY id').map(row=>row.title),['C','history','manual']);
  assert.ok(!db.all('PRAGMA table_info(tasks)').some(row=>row.name==='title'));
  assert.equal(db.get("SELECT title FROM task_presentation WHERE id='pending'").title,'draft');
});

for (const providerId of ['codex-app-server','claude-sdk']) {
  test(providerId + " reserves one non-executable Session before workspace preparation", () => {
    let session;
    const store = {
      selectOne: () => session, db: {run() {}}, getAgent: () => ({name:'Agent'}),
      listSessionTitleIdentities: () => [], createSession(value) { session={...value,id:'stable',awaitingStartupBinding:true}; return session; },
      getSession: () => session, getLogicalSession: () => null, getLogicalSessionByLegacySessionId: () => null
    };
    const input={task:{id:'task:1',title:'TaskName'},projectId:'project:1',agentId:'agent:1',providerId};
    assert.equal(reserveStartupSession(store,input),'stable');
    assert.equal(session.title,'TaskName');
    assert.equal(new SessionBindingRepository({store}).resolve('stable'),null);
    failReservedSession(store,'stable','workspace failed');
    assert.equal(reserveStartupSession(store,input),'stable');
  });
}
