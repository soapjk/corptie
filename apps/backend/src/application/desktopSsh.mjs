import { deviceError } from "./clientDeviceAuthority.mjs";

function requireValue(value, code="SSH_INPUT_INVALID") {
  if (!value) throw deviceError(code,409);
}
const clean = value=>typeof value==="string" && value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
const uuid = value=>typeof value==="string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const connection = ({connectionId,hostIdentity,label,hostAlias})=>({connectionId,hostIdentity,label,hostAlias});

// Only the authenticated local desktop can reach this facade. Neither
// authentication references nor raw key material leave the service.
export async function desktopSsh(relay,input,revalidate) {
  const {repository,connections,upgrades,probes}=relay.ssh();
  const {op}=input;
  const state=()=>relay.authority.state;
  const local=state().serverId;
  const fields=(...names)=>requireValue(Object.keys(input).every(k=>k==="op" || names.includes(k)));
  if (op==="list") {
    fields();
    const [saved,aliases]=await Promise.all([repository.listConnections(),connections.listAliases()]);
    const routes=relay.list(local);
    return {kind:"list",aliases,connections:await Promise.all(saved.map(async row=>{
      const route=routes.find(r=>r.connectionId===row.connectionId && r.hostIdentity===row.hostIdentity);
      const job=await upgrades.currentOperation({connectionId:row.connectionId,expectedHostIdentity:row.hostIdentity},route?.hostId??null);
      return {...connection(row),hostId:route?.hostId,operationId:job?.operationId,active:job?.finished===false};
    }))};
  }
  if (["inspect","test","save"].includes(op)) {
    fields("source",...(op==="inspect"?[]:["target","fingerprint","confirmed"]),...(op==="save"?["label"]:[]));
    const source=input.source;
    requireValue(clean(source) && source.length<=4096);
    const command=/\s/.test(source);
    const options=command?{command:source}:{hostAlias:source};
    if (op==="inspect") {
      const review=command ? await connections.inspectCommand(source) : await connections.inspectAlias(source);
      requireValue(Object.values(review.target).every(clean));
      return {kind:"inspection",target:review.target,scanned:review.scanned,
        keys:review.keys.map(({algorithm,fingerprint})=>({algorithm,fingerprint}))};
    }
    requireValue(input.confirmed===true && clean(input.fingerprint) &&
      ["user","hostname","port"].every(key=>clean(input.target?.[key])));
    const args={...options,fingerprint:input.fingerprint,reviewedTarget:input.target};
    revalidate();
    if (op==="test") {
      const result=await connections.testConnection(args);
      return {kind:"tested",serviceDetected:result.serviceDetected===true};
    }
    requireValue(clean(input.label) && input.label.length<=200);
    const saved=await connections.register({...args,label:input.label,verifyConnection:"yes"});
    return {kind:"saved",connection:connection(saved)};
  }
  const {connectionId,hostIdentity,inspectionId,operationId}=input;
  const target=["connectionId","hostIdentity"];
  requireValue(typeof connectionId==="string" && connectionId.startsWith("ssh-connection:") &&
    uuid(connectionId.slice("ssh-connection:".length)) && /^ssh-host:[a-f0-9]{64}$/.test(hostIdentity));
  const row=await repository.connection(connectionId,{fresh:true});
  requireValue(row && row.hostIdentity===hostIdentity,"SSH_HOST_IDENTITY_CHANGED");
  const route=state().hostShares?.find(r=>r.deviceId===local && r.connectionId===connectionId);
  requireValue(!route || route.hostIdentity===hostIdentity,"SSH_HOST_IDENTITY_CHANGED");
  const host={connectionId,expectedHostIdentity:hostIdentity};
  const server=route?.hostId ?? null;
  if (!["status","check","watch"].includes(op)) {
    requireValue(input.confirmed===true);
    target.push("confirmed");
  }
  revalidate();
  if (op==="open" || op==="disconnect" || op==="remove") {
    fields(...target,...(op==="disconnect"?["hostId"]:[]));
    const job=await upgrades.currentOperation(host,server);
    requireValue(!job || job.finished,"SSH_CONNECTION_IN_USE");
    revalidate();
    if (op==="open") {
      const {hostId}=await relay.open({connectionId,deviceId:local,...(server && {hostId:server})});
      return {kind:"opened",hostId};
    }
    if (op==="disconnect") {
      requireValue(server && input.hostId===server,"SSH_HOST_IDENTITY_CHANGED");
      await relay.authority.change(next=>{
        revalidate();
        const own=next.hostShares?.find(r=>r.deviceId===local && r.hostId===server);
        requireValue(own && own.connectionId===connectionId && own.hostIdentity===hostIdentity &&
          own.principalId===route.principalId && own.key===route.key,"SSH_HOST_IDENTITY_CHANGED");
        next.hostShares=next.hostShares.filter(r=>r!==own);
      });
      return {kind:"disconnected"};
    }
    requireValue(![...state().hostShares??[],...state().pendingHostReleases??[]].some(r=>r.connectionId===connectionId),"SSH_CONNECTION_IN_USE");
    const result=await repository.removeConnection(connectionId);
    requireValue(!result.inUse,"SSH_CONNECTION_IN_USE");
    return {kind:"removed"};
  }
  if (op==="workspace") {
    fields(...target,"rootPath");
    requireValue(clean(input.rootPath) && input.rootPath.startsWith("/") && input.rootPath.length<=4096 &&
      !input.rootPath.split("/").includes(".."));
    const workspace=await repository.registerWorkspace({connectionId,rootPath:input.rootPath});
    const location=await repository.location(workspace.workspaceId);
    requireValue(location?.connectionId===connectionId && location.hostIdentity===hostIdentity,"SSH_HOST_IDENTITY_CHANGED");
    revalidate();
    const {observation}=await probes.inspect(workspace.workspaceId);
    return {kind:"workspace",workspaceId:workspace.workspaceId,rootPath:observation.rootPath,count:observation.worktrees.length};
  }
  if (op==="status" || op==="check") {
    fields(...target);
    const result=await upgrades.inspect(host,server,op==="status");
    return {kind:"backend",...result};
  }
  if (op==="start") {
    fields(...target,"inspectionId");
    requireValue(uuid(inspectionId));
    return {kind:"backend",...await upgrades.start(host,server,inspectionId)};
  }
  requireValue(uuid(operationId));
  if (op==="cancel") {
    fields(...target,"operationId");
    await upgrades.ready;
    revalidate();
    return {kind:"backend",operationId,...upgrades.cancel(host,operationId)};
  }
  requireValue(op==="upgrade" || op==="watch");
  fields(...target,"operationId",...(op==="upgrade"?["inspectionId"]:[]));
  // Only the observer is detached on timeout. Reopen with the exact operation
  // ID. Never re-dispatch an upgrade after an ambiguous network result.
  const signal=AbortSignal.timeout(4000);
  let progress;
  const report=packet=>{progress=packet;};
  if (op==="upgrade") requireValue(uuid(inspectionId));
  const result=op==="upgrade" ?
    await upgrades.run(host,server,inspectionId,operationId,"interruptPendingApprovals",report,signal) :
    await upgrades.watch(host,server,operationId,report,signal);
  return {kind:"backend",operationId,active:!result,...(result??progress??{state:"in_progress"})};
}
