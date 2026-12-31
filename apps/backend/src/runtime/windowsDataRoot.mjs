import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute,join,relative,sep } from "node:path";
import { protectDirectory } from "./system/files.mjs";
import { captureHostRoots } from "./windowsHostDirectories.mjs";

function reject(code) {
  throw Object.assign(new Error(code),{code});
}
function inside(root,path) {
  const offset=relative(root,path);
  return !isAbsolute(offset) && offset!==".." && !offset.startsWith(".."+sep);
}
async function missing(path) {
  try {await lstat(path);}
  catch(error){if(error.code==="ENOENT")return;throw error;}
  reject("DATA_ROOT_TARGET_NOT_EMPTY");
}

// Only the child process IPC serves this operation. No device, relay or
// provider route can select a destination or authorize a migration.
export function windowsDataRoot({coordinator,maintenance,inspect,workspace,cloudPeers}) {
  let pending, moving=false;
  const blocked = () => workspace?.busy || cloudPeers.size > 0;
  const source=()=>coordinator.store.layout.dataRoot;
  function status() {
    const row=coordinator.status();
    return {
      source:source(), phase:row?.phase ?? "idle", moving, restartRequired:!!row?.restartRequired,
      operationId:row?.operationId ?? null, target:row?.targetDataRoot ?? null,
      error:row?.error?.code ?? null
    };
  }
  async function examine(path) {
    const [parent]=await captureHostRoots([path]);
    const container=join(parent.path,"CorptieData");
    const target=join(container,"Data");
    if(inside(source(),container) || inside(container,source()))reject("DATA_ROOT_NESTED");
    await missing(target);
    return {parent,container,target};
  }
  async function command(input) {
    if(input.action==="status")return status();
    if(moving || coordinator.isMaintaining())reject("DATA_ROOT_MIGRATION_IN_PROGRESS");
    if(input.action==="preview") {
      pending=undefined;
      const selected=await examine(input.path);
      const token=randomUUID();
      pending={...selected,token,source:source(),expires:Date.now()+300000};
      return {token,source:pending.source,target:selected.target,container:selected.container};
    }
    if(input.action!=="move" || input.confirmed!==true || !pending || pending.token!==input.token ||
        pending.source!==source() || pending.expires<=Date.now())reject("TARGET_CHANGED");
    const selected=pending;
    pending=undefined;
    moving=true;
    try {
      if(blocked())reject("DATA_ROOT_MIGRATION_BUSY");
      const {parent,target,container}=await examine(selected.parent.path);
      if(parent.identity!==selected.parent.identity || target!==selected.target)reject("TARGET_CHANGED");
      // The desktop has just created or verified this private NTFS container.
      const [secure]=await captureHostRoots([container]);
      const guard=protectDirectory(container);
      try {
        await maintenance.withLocalMaintenance(selected.token,inspect,async()=>{
          if(blocked())reject("DATA_ROOT_MIGRATION_BUSY");
          const [current]=await captureHostRoots([container]);
          if(current.identity!==secure.identity)reject("TARGET_CHANGED");
          await missing(target);
          await coordinator.migrate(target, {windowsIdentity:async path=>{
            const [root]=await captureHostRoots([path]);
            return root.identity;
          }});
        },()=>coordinator.isMaintaining());
      } finally {guard?.close();}
    } finally {moving=false;}
    return status();
  }
  return {command,status,busy:()=>moving || coordinator.isMaintaining()};
}
