import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("Store compatibility accessors share one live data-location owner", async () => {
  const store = new CorptieStore({ dbPath: "/fixture/data/corptie.sqlite", configPath: "/fixture/data/config.json", manageProcessEnvironment: false });
  await store.resolveDataPath();
  assert.equal(store.dataRoot, "/fixture/data");
  assert.equal(store.dataDir, "/fixture/data");
  assert.equal(store.dataLocation.dbPath, store.dbPath);
  assert.equal(Object.hasOwn(store, "dbPath"), false);
  assert.equal(Object.hasOwn(store.dataLocation, "db"), false);
  store.config = { gateway: { trustedWorkspaces: ["/workspace"] } };
  assert.equal(store.config, store.dataLocation.config);
  assert.deepEqual(store.settings().gateway.trustedWorkspaces, ["/workspace"]);
  store.dataLocation.config = { codeDiff: { tool: "filemerge" } };
  assert.deepEqual(store.codeDiffSettings(), { tool: "filemerge" });
  store.configPath = "/fixture/replaced/config.json";
  assert.equal(store.dataLocation.configPath, store.configPath);
  assert.equal(store.db, null);
});

test("a missing or malformed selected root cannot fall back or create a fresh database", async t => {
  const {StoreDataLocation} = await import("../src/store/storeDataLocation.mjs");
  const {mkdtemp,writeFile,rm,stat} = await import("node:fs/promises");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(),"root-selector-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const selection = join(dir,"selection.json"), dataRoot = join(dir,"missing");
  const create = () => new StoreDataLocation({rootSelectionPath:selection,manageProcessEnvironment:false});
  for (const invalid of ["{","{}",JSON.stringify({dataRoot:"relative"})]) {
    await writeFile(selection,invalid);
    assert.throws(create);
  }
  await writeFile(selection,JSON.stringify({dataRoot}));
  await assert.rejects(create().resolveDataPath(),{code:"ENOENT"});
  await assert.rejects(stat(dataRoot),{code:"ENOENT"});
});
