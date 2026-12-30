import { AsyncSessionMailboxService, AsyncSessionChannelService } from "./asyncCoordinationServices.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { requireSessionOwner } from "./clientSessionOwnershipCommands.mjs";

const valid = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f/\\]/.test(value);
function requireInput(ok) { if (!ok) throw deviceError("INVALID_COLLABORATION_QUERY", 400); }
const exact = (data, keys) => Object.keys(data).every(k => keys.includes(k));
const mailboxMessage = m => ({
  messageId:m.messageId, sourceType:m.sourceType, senderSessionId:m.senderSessionId, intent:m.intent, preview:m.preview,
  state:m.state, read:m.read, canHandle:m.canHandle, createdAt:m.createdAt, executionStatus:m.executionStatus,
  errorMessage:m.errorMessage, ...(typeof m.body === "string" && { body:m.body })
});

// This is the installed desktop user's inspector. Paired and relayed clients
// have no authority to drive the host inbox or act as another Session.
export async function localCollaboration({ api, authenticate, runtimeId, write, input, writable }) {
  const authorize = () => {
    const identity = authenticate();
    if (!identity?.desktopOwner || identity.cloudWorkspace || identity.pairedDevice || identity.sshWorkspace) {
      throw deviceError("LOCAL_USER_REQUIRED", 403);
    }
    return identity;
  };
  const actor = authorize();
  if (write && !writable) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
  requireInput(input && typeof input === "object" && !Array.isArray(input) && valid(input.owner));
  const store = api.messageStore ?? api.store;
  const id = input.owner;
  const scope = await api.inspector.readScope(runtimeId,actor);
  if ((scope.sessionId !== runtimeId && id !== runtimeId) || scope.logicalSessionId !== id) throw deviceError("SESSION_RESOURCE_BINDING_CHANGED",409);
  const owner = await requireSessionOwner(store,id);
  if (!owner.isCurrentResource || owner.archived || owner.historicalSessionId !== scope.sessionId || owner.routingVersion !== scope.routingVersion) {
    throw deviceError("SESSION_RESOURCE_BINDING_CHANGED",409);
  }
  authorize();
  const box = new AsyncSessionMailboxService({store});
  const channels = new AsyncSessionChannelService({store});
  const answer = data => {
    authorize();
    return { schemaVersion:1, logicalSessionId:id, ...data };
  };
  const { op, cursor, messageId } = input;
  const fields = (...keys) => requireInput(exact(input,["op","owner",...keys]));
  if (write) {
    if (op === "mailPause") {
      fields("paused","before");
      requireInput(typeof input.paused === "boolean" && input.before === !input.paused);
      return answer(await box.setPaused(id,input.paused,input.before));
    }
    fields("messageId","action");
    requireInput(op === "mailAction" && valid(messageId) && ["read","process","ignore"].includes(input.action));
    return answer({message:mailboxMessage(await box.mutate(id,messageId,input.action))});
  }
  if (op === "mailbox") {
    fields("filter","cursor","sourceType");
    requireInput(["pending","all","abnormal"].includes(input.filter));
    const {sourceType} = input;
    requireInput(sourceType === undefined || ["channel","automation","background","system"].includes(sourceType));
    const page = await box.rows(id,{filter:input.filter,...(sourceType && {sourceType}),beforeCursor:cursor,limit:30});
    return answer({ messages:page.messages.map(mailboxMessage), paused:page.paused, unread:page.unreadCount,
      pending:page.pendingCount, next:page.hasMore ? page.beforeCursor : null, writable });
  }
  if (op === "mailDetail") {
    fields("messageId");
    requireInput(valid(messageId));
    return answer({message:mailboxMessage(await box.get(id,messageId))});
  }
  if (op === "channels") {
    fields("cursor");
    requireInput(cursor === undefined || valid(cursor));
    const page = await channels.listChannels(id,{memberOnly:true,after:cursor,limit:30});
    return answer({ next:page.next, channels:page.channels.map(c => {
      if (![c.sessionAId,c.sessionBId].includes(id)) throw deviceError("CHANNEL_ACCESS_DENIED",403);
      return { channelId:c.channelId, peer:c.sessionAId === id ? c.sessionBId : c.sessionAId, status:c.status };
    }) });
  }
  fields("channelId","cursor");
  requireInput(op === "channelHistory" && valid(input.channelId));
  const c = await channels.getChannel(input.channelId);
  if (!c || ![c.sessionAId,c.sessionBId].includes(id)) throw deviceError("CHANNEL_ACCESS_DENIED",403);
  const page = await channels.listMessagePage(input.channelId,id,{beforeCursor:cursor,limit:20});
  return answer({ channelId:input.channelId, next:page.hasMore ? page.beforeCursor : null,
    messages:page.messages.map(m => ({ messageId:m.messageId, senderSessionId:m.senderSessionId,
      deliveryIntent:m.deliveryIntent, body:m.body, createdAt:m.createdAt, status:m.delivery?.status ?? null })) });
}

// The global reader is the installed desktop user. It cannot impersonate
// either participant to write a message or resolve a channel request.
export async function desktopCollaboration({api,authenticate,input}) {
  const authenticateDesktop = () => {
    const user = authenticate();
    if (!user?.desktopOwner || user.pairedDevice || user.sshWorkspace || user.cloudWorkspace)
      throw deviceError("LOCAL_USER_REQUIRED",403);
    return user;
  };
  const actor = authenticateDesktop();
  const store = api.messageStore ?? api.store;
  const send = data => {
    const fresh = authenticateDesktop();
    if (fresh.deviceId!==actor.deviceId || fresh.serverId!==actor.serverId) throw deviceError("DEVICE_AUTH_CHANGED",403);
    return {schemaVersion:1,...data};
  };
  requireInput(exact(input,["channelId","cursor"]));
  if (input.channelId === undefined) {
    requireInput(input.cursor===undefined);
    const overview = await store.query("readCollaborationOverview",[true]);
    const describe = row => ({name:row.name,status:row.status,description:(row.description ?? "").slice(0,2000)});
    return send({roles:overview.agents.filter(a=>a.status!=="inactive").map(a=>({...describe(a),roleId:a.agentId})),
      services:overview.services.map(s=>({...describe(s),serviceId:s.serviceId,roleId:s.roleId ?? null})),
      channels:overview.channels.map(({channelId,sessionAId,sessionBId,status,updatedAt})=>
        ({channelId,sessionAId,sessionBId,status,updatedAt})), limited:overview.channels.length>=500});
  }
  requireInput(valid(input.channelId) && (input.cursor===undefined || /^[1-9][0-9]{0,19}$/.test(input.cursor)));
  const channels = new AsyncSessionChannelService({store});
  const channel = await channels.getChannel(input.channelId);
  if (!channel || channel.channelId!==input.channelId) throw deviceError("CHANNEL_NOT_FOUND",404);
  const page = await channels.listMessagePage(channel.channelId,channel.sessionAId,{beforeCursor:input.cursor,limit:20});
  return send({channelId:channel.channelId,next:page.hasMore ? page.beforeCursor : null,
    messages:page.messages.map(m=>({messageId:m.messageId,senderSessionId:m.senderSessionId,deliveryIntent:m.deliveryIntent,
      body:m.body,createdAt:m.createdAt,status:m.delivery?.status ?? null}))});
}
