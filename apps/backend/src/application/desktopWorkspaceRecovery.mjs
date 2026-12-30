import { randomUUID } from "node:crypto";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { requireSessionOwner } from "./clientSessionOwnershipCommands.mjs";
import { recoverSessionWorkspace } from "./sessionWorkspaceRecovery.mjs";

function changed() { throw deviceError("SESSION_RESOURCE_BINDING_CHANGED",409); }

function viewOf(status, supportsSwitch) {
  const orphaned = status.orphaned === true;
  return {
    orphaned, originalBranchName:orphaned ? status.originalBranchName ?? null : null,
    originalPath:orphaned ? status.originalPath ?? null : null,
    canRebuild:orphaned && status.canRebuild === true && (status.recoveryKind === "agentWorkspace" || supportsSwitch),
    worktrees:orphaned && supportsSwitch ? status.worktrees
      .filter(row=>row.availability==="available")
      .map(({worktreeId,path,branchName,isMain})=>({worktreeId,path,branchName:branchName ?? null,isMain:!!isMain})) : []
  };
}

// A preview authorizes no mutation. Pin the displayed choices to the actual
// owner, route, device and resource, then consume the choice once.
export function desktopWorkspaceRecovery(ports) {
  const reviews = new Map();
  const active = new Set();
  return async ({api,authenticate,runtimeId,input,write,writable}) => {
    const authorize = () => {
      const user = authenticate();
      if (!user?.desktopOwner || user.pairedDevice || user.sshWorkspace || user.cloudWorkspace)
        throw deviceError("LOCAL_USER_REQUIRED",403);
      return user;
    };
    const actor = authorize();
    const checkActor = () => {
      const user = authorize();
      if (actor.deviceId!==user.deviceId || actor.serverId!==user.serverId) changed();
    };
    if (!writable) throw deviceError("CAPABILITY_UNAVAILABLE",403);
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key=>!(write ? ["owner","token","action","targetWorktreeId","confirmed"] : ["owner"]).includes(key)))
      throw deviceError("INVALID_INPUT",400);
    const {owner,token,action,targetWorktreeId} = input;
    const store = api.messageStore ?? api.store;
    const current = async () => {
      const scope = await api.inspector.readScope(runtimeId,actor);
      const row = await requireSessionOwner(store,owner);
      checkActor();
      if (!row.isCurrentResource || row.archived || row.deletionStatus ||
          scope.session?.sessionPurpose==="temporaryProcessing" || scope.session?.sessionPurpose==="coordinationShadow" ||
          scope.logicalSessionId!==owner || scope.sessionId!==row.historicalSessionId || scope.routingVersion!==row.routingVersion ||
          row.creationState!=="ready" || row.transitionState || !row.bindingId ||
          row.bindingRoutingVersion!==row.routingVersion ||
          (runtimeId!==owner && row.historicalSessionId!==runtimeId)) changed();
      return row;
    };
    const row = await current();
    const id = row.historicalSessionId;
    const proof = r => JSON.stringify([owner,r.historicalSessionId,r.bindingId,r.projectId,r.activeWorkspaceId,
      r.providerId,r.routingVersion,r.ownershipRevision,actor.deviceId,actor.serverId,runtimeId]);
    const validate = async () => { if (proof(await current())!==proof(row)) changed(); };
    const address = {schemaVersion:1, logicalSessionId:owner, sessionId:id, routingVersion:row.routingVersion};
    if (active.has(owner)) throw deviceError("WORKSPACE_RECOVERY_BUSY",409);
    if (write) {
      if (input.confirmed!==true || typeof token!=="string" ||
          !(action==="switch" && typeof targetWorktreeId==="string" ||
            action==="rebuild" && targetWorktreeId===undefined)) throw deviceError("INVALID_INPUT",400);
      const review = reviews.get(token);
      if (!review || review.expires<Date.now() || review.route!==proof(row)) changed();
      reviews.delete(token);
      active.add(owner);
      try {
        const status = await ports.sessionWorkspaceRecoveryStatus(id);
        const view = viewOf(status,ports.supportsSwitch(row.providerId));
        if (!view.orphaned || review.snapshot!==JSON.stringify(view) ||
            !(action==="rebuild" ? view.canRebuild : view.worktrees.some(t=>t.worktreeId===targetWorktreeId)))
          changed();
        await validate();
        for (const [key,entry] of reviews) if (entry.owner===owner) reviews.delete(key);
        const result = await recoverSessionWorkspace(ports,id,status,{action,targetWorktreeId},validate);
        checkActor();
        if ((result.transition ?? result).status==="waitingForTurn") return {...address,outcome:"waiting"};
        const after = await requireSessionOwner(store,owner);
        const target = action==="switch" ? targetWorktreeId : result.restored?.worktreeId;
        if (!after.isCurrentResource || after.archived || after.deletionStatus || after.projectId!==row.projectId ||
            (target && after.activeWorkspaceId!==target) ||
            (await ports.sessionWorkspaceRecoveryStatus(after.historicalSessionId)).orphaned)
          throw deviceError("WORKSPACE_RECOVERY_UNCERTAIN",409);
        checkActor();
        return {...address,outcome:"recovered"};
      } finally { active.delete(owner); }
    }
    const status = await ports.sessionWorkspaceRecoveryStatus(id);
    const view = viewOf(status,ports.supportsSwitch(row.providerId));
    await validate();
    if (active.has(owner)) throw deviceError("WORKSPACE_RECOVERY_BUSY",409);
    if (!view.canRebuild && !view.worktrees.length) return {...address,...view,token:null};
    const key = randomUUID();
    for (const [k,r] of reviews) if (r.expires<=Date.now()) reviews.delete(k);
    if (reviews.size>=128) reviews.delete(reviews.keys().next().value);
    reviews.set(key,{owner,route:proof(row),snapshot:JSON.stringify(view),expires:Date.now()+300000});
    return {...address,...view,token:key};
  };
}
