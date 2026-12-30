import { randomUUID } from "node:crypto";
import { cp, link, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Only these application payloads move. Account, SSH and user data are not
// installation payloads. Keep rollback paths on the corresponding volume.
const files=["package.json","package-lock.json","native","src","scripts","resources",
  "node_modules","node.exe","tools","desktop-build"];
const guid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

async function exists(path) {
  try {
    const info=await lstat(path);
    if(info.isSymbolicLink())throw Error("Unexpected link in the installation path.");
    return true;
  } catch(error) {
    if(error.code==="ENOENT")return false;
    throw error;
  }
}
async function version(folder) {
  const {version}=JSON.parse(await readFile(join(folder,"package.json"),"utf8"));
  if(typeof version!=="string" || !/^\d+\.\d+\.\d+$/.test(version) || !version.split(".").map(Number).every(Number.isSafeInteger))throw Error("Invalid desktop release version.");
  return version.split(".").map(Number);
}
async function verify(app,host) {
  const build=await readFile(join(host,"desktop-build"),"utf8");
  if(!guid.test(build) || build!==await readFile(join(app,"resources","desktop-build"),"utf8"))
    throw Error("Desktop and service build IDs differ.");
  for(const path of [join(app,"resources","app.asar"),join(app,"Corptie Desktop.exe"),
    join(host,"src","windows-desktop.mjs"),join(host,"node.exe")]) {
    const info=await lstat(path);
    if(!info.isFile() || !info.size)throw Error("Incomplete desktop installation.");
  }
}

function paths(app,host,id) {
  if(typeof id!=="string" || !guid.test(id))throw Error("Invalid recovery record.");
  const stage=join(host,"stage-"+id), backup=join(host,"previous-"+id);
  return {stage,backup,appStage:app+".stage-"+id,appBackup:app+".previous-"+id};
}
function entries(app,host,p) {
  return [...files.map(name=>[join(host,name),join(p.stage,name),join(p.backup,name)]),
    [app,p.appStage,p.appBackup]];
}

export async function restoreDesktop(app,host) {
  const journal=join(host,"desktop-install.json");
  if(!await exists(journal))return;
  const {id,original}=JSON.parse(await readFile(journal,"utf8"));
  if(!Array.isArray(original) || original.length!==files.length+1 ||
    original.some(v=>typeof v!=="boolean"))throw Error("Invalid recovery inventory.");
  const parts=entries(app,host,paths(app,host,id));
  // Moving a new payload back to staging makes recovery itself restartable.
  for(let i=parts.length-1;i>=0;i--) {
    const [active,stage,backup]=parts[i];
    const saved=await exists(backup);
    if(original[i] && !saved) {
      if(!await exists(active) || !await exists(stage))throw Error("Previous installation missing.");
      continue;
    }
    if(await exists(active)) {
      if(await exists(stage))throw Error("Installation changed during recovery.");
      await rename(active,stage);
    }
    if(saved)await rename(backup,active);
  }
  await unlink(journal);
}

export async function installDesktop(source,app,host) {
  await restoreDesktop(app,host);
  const incoming=join(dirname(source),"app");
  await verify(incoming,source);
  if(await exists(app) && !await exists(join(app,"resources","desktop-build")))
    throw Error("The destination is not a Corptie installation.");
  const next=await version(source);
  if(await exists(join(host,"package.json"))) {
    const old=await version(host);
    const differing=next.findIndex((part,i)=>part!==old[i]);
    if(differing>=0 && next[differing]<old[differing])throw Error("Cannot downgrade Corptie.");
  }
  const id=randomUUID(), p=paths(app,host,id);
  await mkdir(p.stage);
  await mkdir(p.backup);
  const copy={recursive:true,force:false,errorOnExist:true};
  await cp(incoming,p.appStage,copy);
  for(const name of files)await cp(join(source,name),join(p.stage,name),copy);
  await verify(p.appStage,p.stage);
  if(next.join(".")!==(await version(p.stage)).join("."))throw Error("Staged desktop version changed.");
  const journal=join(host,"desktop-install.json");
  const parts=entries(app,host,p);
  const original=await Promise.all(parts.map(([active])=>exists(active)));
  await writeFile(journal+"."+id,JSON.stringify({id,original}),{flag:"wx",flush:true});
  // An exclusive journal protects the recovery record even if a second
  // installer reaches this point. Both paths are on the same NTFS volume.
  await link(journal+"."+id,journal);
  await unlink(journal+"."+id);
  try {
    for(let i=0;i<parts.length;i++) {
      const [active,stage,backup]=parts[i];
      if(original[i])await rename(active,backup);
      await rename(stage,active);
    }
    await verify(app,host);
    await unlink(journal);
  } catch(error) {
    await restoreDesktop(app,host);
    throw error;
  }
}

if(process.argv[2]==="--install-desktop") {
  if(process.platform!=="win32" || process.arch!=="x64" || !process.env.ProgramFiles || !process.env.ProgramData)
    throw Error("Use the Windows x64 installer.");
  await installDesktop(dirname(dirname(fileURLToPath(import.meta.url))),
    join(process.env.ProgramFiles,"Corptie"),join(process.env.ProgramData,"CorptieSSHHost"));
}
