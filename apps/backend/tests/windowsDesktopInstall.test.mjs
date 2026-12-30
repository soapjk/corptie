import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { installDesktop, restoreDesktop } from "../scripts/install-windows-desktop.mjs";

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),"install-desktop-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const app=join(dir,"Program Files","Corptie");
  const host=join(dir,"ProgramData","CorptieSSHHost");
  const source=join(dir,"payload","host");
  const desktop=join(dir,"payload","app");
  await mkdir(dirname(app));
  await mkdir(host,{recursive:true});
  await writeFile(join(host,"user-state"),"preserve");
  const payload=async(version)=>{
    const build=randomUUID();
    for(const name of ["native","src","scripts","resources","node_modules","tools"])
      await mkdir(join(source,name),{recursive:true});
    await mkdir(join(desktop,"resources"),{recursive:true});
    await writeFile(join(source,"package.json"),JSON.stringify({version}));
    for(const name of ["node.exe","src/windows-desktop.mjs","package-lock.json","desktop-build"])
      await writeFile(join(source,name),build);
    for(const name of ["Corptie Desktop.exe","resources/app.asar","resources/desktop-build"])
      await writeFile(join(desktop,name),build);
    return build;
  };
  async function check(build) {
    for(const path of [join(host,"desktop-build"),join(app,"resources/desktop-build"),
      join(app,"Corptie Desktop.exe"),join(host,"src/windows-desktop.mjs")])
      assert.equal(await readFile(path,"utf8"),build);
    assert.equal(await readFile(join(host,"user-state"),"utf8"),"preserve");
    assert.ok(!(await readdir(host)).includes("desktop-install.json"));
  }
  return {host,app,source,desktop,payload,check,install:()=>installDesktop(source,app,host)};
}

test("full desktop setup and upgrades switch both payloads, preserving local state and the previous version",async t=>{
  const f=await fixture(t);
  const initial=await f.payload("0.5.4");
  await f.install();
  await f.check(initial);
  const next=await f.payload("0.10.0");
  await f.install();
  await f.check(next);
  const previous=(await readdir(dirname(f.app))).find(name=>name.startsWith("Corptie.previous-"));
  assert.equal(await readFile(join(dirname(f.app),previous,"resources/desktop-build"),"utf8"),initial);
  await f.payload("0.5.5");
  await assert.rejects(f.install(),/downgrade/);
  await f.check(next);
});

test("wrong or incomplete release payloads leave the currently installed version active",async t=>{
  const f=await fixture(t);
  const initial=await f.payload("1.0.0");
  await f.install();
  await f.payload("1.0.1");
  await writeFile(join(f.source,"desktop-build"),randomUUID());
  await assert.rejects(f.install(),/IDs differ/);
  await f.payload("1.0.1");
  await writeFile(join(f.desktop,"resources/app.asar"),"");
  await assert.rejects(f.install(),/Incomplete/);
  await f.payload("invalid");
  await assert.rejects(f.install(),/version/);
  await f.check(initial);
});

test("interrupted replacement and interrupted rollback can both be resumed without mixing versions", async t=>{
  const f=await fixture(t);
  const id=randomUUID();
  const previous=join(f.host,"previous-"+id), stage=join(f.host,"stage-"+id);
  await mkdir(previous);
  await mkdir(stage);
  await writeFile(join(previous,"package.json"),"old");
  await writeFile(join(f.host,"package.json"),"new");
  await writeFile(join(stage,"package-lock.json"),"new"); // already rolled back
  await writeFile(join(f.host,"package-lock.json"),"old");
  await mkdir(f.app+".previous-"+id);
  await writeFile(join(f.app+".previous-"+id,"marker"),"old");
  await mkdir(f.app+".stage-"+id);
  await rename(f.app+".stage-"+id,f.app);
  const original=[true,true,...Array(8).fill(false),true];
  const journal=join(f.host,"desktop-install.json");
  await writeFile(journal,JSON.stringify({id,original}));
  await restoreDesktop(f.app,f.host);
  await restoreDesktop(f.app,f.host);
  assert.equal(await readFile(join(f.app,"marker"),"utf8"),"old");
  assert.equal(await readFile(join(f.host,"package.json"),"utf8"),"old");
  assert.equal(await readFile(join(f.host,"package-lock.json"),"utf8"),"old");
  assert.equal(await readFile(join(stage,"package.json"),"utf8"),"new");
  assert.equal(await readFile(join(f.host,"user-state"),"utf8"),"preserve");
  await writeFile(journal,JSON.stringify({id:"../other",original}));
  await assert.rejects(restoreDesktop(f.app,f.host),/Invalid recovery/);
  assert.equal(await readFile(join(f.app,"marker"),"utf8"),"old");
});
